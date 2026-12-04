"""IPO desk: verdict rules, profit per lot, the API-row parser, caching and the endpoints (sample data: no network)."""
from datetime import date
import pytest
from fastapi.testclient import TestClient
from app import ipo
from app.main import app

c = TestClient(app)
NOW = date(2026, 12, 4)


def issue(**kw):
    base = {"slug": "x-ipo", "name": "X", "board": "Mainboard", "status": "open", "dates_tba": False, "open_date": "2026-12-03",
            "close_date": "2026-12-07", "allotment_date": "2026-12-08", "listing_date": "2026-12-10", "price": 100.0, "lot_size": 100.0,
            "gmp": 20.0, "gmp_updated": "2026-12-04T05:00:00Z", "subscription": 5.0, "listing_price": None, "listing_gain": None,
            "cmp": None, "current_gain": None}
    return {**base, **kw}


def test_verdict_rules():
    v = lambda **kw: ipo.verdict(issue(**kw), NOW)["verdict"]
    assert v() == "APPLY"                                             # 20% premium
    assert v(gmp=10) == "MAYBE" and v(gmp=10, subscription=40) == "APPLY"
    assert v(gmp=5) == "AVOID" and v(gmp=5, subscription=40) == "MAYBE"
    assert v(gmp=1, subscription=90) == "AVOID" and v(gmp=-5) == "AVOID"
    assert v(gmp=None) == "WAIT" and v(dates_tba=True, price=None) == "WAIT"
    assert v(close_date="2026-12-04", subscription=0.6) == "MAYBE"    # good premium, nobody bidding on the last day
    assert v(gmp=10, close_date="2026-12-04", subscription=0.6) == "AVOID"
    assert v(subscription=0.6) == "APPLY"                             # early in the window a thin book means nothing
    assert v(gmp_updated="2026-11-25T05:00:00Z") == "MAYBE"           # stale quote
    assert v(board="SME", gmp=17) == "MAYBE" and v(board="SME", gmp=22) == "APPLY"
    assert ipo.verdict(issue(board="SME"), NOW)["confidence"] == "Low" and ipo.verdict(issue(), NOW)["confidence"] == "Medium"


def test_lot_profit_and_scenarios():
    p = ipo.lot_profit(100, 100, 120)
    assert p["invested"] == 10000 and p["gross"] == 2000 and 0 < p["costs"] < 40
    assert p["net"] == pytest.approx(2000 - p["costs"]) and p["after_tax"] == pytest.approx(p["net"] * 0.8)
    loss = ipo.lot_profit(100, 100, 90)
    assert loss["net"] < -1000 and loss["after_tax"] == loss["net"]   # no tax on a loss
    a = ipo.analyse(issue(), NOW)
    assert a["days_to_close"] == 3 and a["plan"]["listing"] == 120 and [round(s["listing"]) for s in a["scenarios"]] == [120, 110, 100, 90]
    done = ipo.analyse(issue(status="listed", gmp=None, listing_price=130.0, listing_gain=0.3), NOW)
    assert done["verdict"] is None and done["plan"]["gross"] == 3000 and done["scenarios"] is None
    assert ipo.analyse(issue(status="closed"), NOW)["verdict"] is None


def test_normalise_reads_the_documented_api_row():
    r = ipo.normalise({"slug": "varmora-granito-ipo", "name": "Varmora Granito", "type": "Mainboard", "status": "Open", "is_listed": False,
                       "open_date": "2026-09-22", "close_date": "2026-09-24", "price_band": "140-148", "price_min": 140, "price_max": 148,
                       "issue_price": "148", "issue_size": "708.02", "lot_size": 101, "min_investment": 14948,
                       "gmp": {"price": "7.5", "percentage": "5.07", "updated_at": "2026-09-22T07:06:09.000000Z", "updated_at_label": "22 Sep 2026, 12:36 PM IST"},
                       "subscription_total": "0.07", "listing_price": None, "listing_gain_percent": None, "cmp": None, "web_url": "https://www.ipoguru.in/ipo/varmora-granito-ipo"})
    assert r["status"] == "open" and r["price"] == 148 and r["gmp"] == 7.5 and r["gmp_pct"] == pytest.approx(7.5 / 148)
    assert r["subscription"] == 0.07 and r["issue_size"] == 708.02 and r["min_investment"] == 14948 and not r["dates_tba"]
    listed = ipo.normalise({"slug": "s", "type": "SME", "status": "Closed", "is_listed": True, "open_date": "2026-08-24", "issue_price": "138",
                            "lot_size": 100, "gmp": {"price": "0"}, "listing_price": "124", "listing_gain_percent": -10.14, "cmp": "126.46", "current_gain_percent": -8.36})
    assert listed["status"] == "listed" and listed["board"] == "SME" and listed["gmp"] == 0 and listed["listing_gain"] == pytest.approx(-0.1014)
    tba = ipo.normalise({"slug": "t", "type": "Mainboard", "status": "Upcoming", "dates_tba": True, "gmp": {"price": None}})
    assert tba["status"] == "upcoming" and tba["dates_tba"] and tba["price"] is None and tba["gmp"] is None and tba["gmp_pct"] is None


def test_track_record():
    rows = [issue(status="listed", listing_gain=g, current_gain=g - .05) for g in (.3, .1, -.1, .02)] + [issue()]
    t = ipo.track_record(rows)
    assert t["all"]["n"] == 4 and t["all"]["positive"] == .75 and t["all"]["median"] == pytest.approx(.06) and t["SME"] == {"n": 0}


def test_ipo_endpoints_sample():
    d = c.get("/api/ipo").json()
    assert d["source"] == "sample" and d["open"] and d["upcoming"] and d["closed"] and d["listed"] and d["track"]["all"]["n"]
    assert all(r["verdict"] in ("APPLY", "MAYBE", "AVOID", "WAIT") and r["reasons"] for r in d["open"] + d["upcoming"])
    assert all(r["verdict"] is None for r in d["closed"] + d["listed"])
    assert [r["close_date"] for r in d["open"]] == sorted(r["close_date"] for r in d["open"])
    x = c.get("/api/ipo/" + d["open"][0]["slug"]).json()
    assert x["retail"] is not None and c.get("/api/ipo/nope").status_code == 502


def test_live_calendar_is_cached_and_survives_an_outage(monkeypatch):
    calls = []
    def fetch():
        calls.append(1)
        if len(calls) > 1:
            raise ipo.IpoError("Today's IPO data quota is used up.")
        return {"rows": ipo.sample_rows()[:3], "fetched_at": ipo.time.time(), "remaining": 9, "plan": "free"}
    monkeypatch.setattr(ipo, "source", lambda: ("live", ""))
    monkeypatch.setattr(ipo, "_fetch", fetch)
    monkeypatch.setattr(ipo, "_mem", {})
    ipo.data.cache_put("ipo_list", None)
    assert len(ipo.load()["rows"]) == 3 and ipo.load()["remaining"] == 9 and len(calls) == 1      # second call: cache
    assert ipo.load(refresh=True)["stale"] is None and len(calls) == 1                              # refresh inside 15 minutes: cache
    ipo._mem["list"]["fetched_at"] -= ipo.TTL + 1                                                    # expired -> refetch fails -> old copy + warning
    ipo.data.cache_put("ipo_list", ipo._mem["list"])
    out = ipo.load()
    assert len(calls) == 2 and len(out["rows"]) == 3 and "quota" in out["stale"]
    monkeypatch.setattr(ipo, "_mem", {})
    ipo.data.cache_put("ipo_list", None)
    with pytest.raises(ipo.IpoError):
        ipo.load()                                                                                   # nothing saved and the source is down
