"""ETF allocator: profile weights, trend and market trims, one ETF per index, whole units."""
import math, time
from fastapi.testclient import TestClient
from app import allocate
from app.main import app
from app.universe import BROAD, MIDSM, SECTOR, FACTOR, INTL, COMMOD, DEBT

c = TestClient(app)


def etf(sym, cat, index, sig="BUY", score=70, vol=0.15, price=100.0, traded=5e8, thin=False, role="satellite"):
    return {"symbol": sym + ".NS", "name": sym, "category": cat, "index": index, "role": role, "price": price, "score": score,
            "volatility": vol, "avg_traded_value": traded, "thin": thin, "signals": {"medium": {"signal": sig, "score": score}}}


def rows(**over):
    r = {"N50A": etf("N50A", BROAD, "Nifty 50"), "N50B": etf("N50B", BROAD, "Nifty 50", traded=1e8, score=90),
         "NEXT": etf("NEXT", BROAD, "Nifty Next 50", score=60), "MID": etf("MID", MIDSM, "Nifty Midcap 150"),
         "IT": etf("IT", SECTOR, "Nifty IT", score=80), "BANK": etf("BANK", SECTOR, "Nifty Bank", score=75),
         "QUAL": etf("QUAL", FACTOR, "Quality 30", score=72), "FMCG": etf("FMCG", SECTOR, "Nifty FMCG", score=30),
         "NDQ": etf("NDQ", INTL, "NASDAQ 100"), "GOLD": etf("GOLD", COMMOD, "Gold", vol=0.10), "SILV": etf("SILV", COMMOD, "Silver", vol=0.30),
         "LIQ": etf("LIQ", DEBT, "Overnight", vol=0.001, price=1000.0, role="cash")}
    for k, v in over.items():
        r[k] = {**r[k], **v}
    return list(r.values())


def by(plan):
    return {p["symbol"].replace(".NS", ""): p for p in plan["rows"]}


def test_profiles_sum_to_one():
    for p in allocate.PROFILES.values():
        assert math.isclose(sum(p["weights"].values()), 1) and set(p["weights"]) == set(allocate.SLEEVES)


def test_all_uptrends_give_the_profile_weights():
    plan = allocate.build(rows(), 1_000_000, "balanced", {"ok": True, "text": "fine"})
    b = by(plan)
    assert "N50B" not in b and "FMCG" not in b               # same index: the liquid one wins; weakest tilt is left out
    assert math.isclose(sum(p["weight"] for p in plan["rows"]), 1) and plan["parked"] == 0
    assert {s["key"]: round(s["weight"], 6) for s in plan["sleeves"]} == allocate.PROFILES["balanced"]["weights"]
    assert math.isclose(b["GOLD"]["weight"] / b["SILV"]["weight"], 3)      # inverse volatility: 10% vs 30%
    for p in plan["rows"]:
        assert 0 <= p["qty"] - math.floor(p["amount"] / p["price"] + 1e-9) <= 1 and math.isclose(p["value"], p["qty"] * p["price"])
    assert math.isclose(plan["invested"] + plan["leftover"], 1_000_000) and plan["leftover"] < 100       # under the cheapest unit


def test_weak_trends_and_a_weak_market_move_money_to_cash():
    calm = by(allocate.build(rows(), 1_000_000, "balanced", {"ok": True}))
    plan = allocate.build(rows(MID={"signals": {"medium": {"signal": "SELL", "score": 20}}}), 1_000_000, "balanced", {"ok": False, "gap": -0.04})
    b = by(plan)
    assert math.isclose(b["MID"]["weight"], 0.15 * allocate.TREND["SELL"] * allocate.MARKET_WEAK)
    assert math.isclose(b["N50A"]["weight"], calm["N50A"]["weight"] * allocate.MARKET_WEAK)
    assert math.isclose(b["GOLD"]["weight"], calm["GOLD"]["weight"]) and math.isclose(b["NDQ"]["weight"], calm["NDQ"]["weight"])
    assert b["LIQ"]["weight"] > calm["LIQ"]["weight"] and math.isclose(b["LIQ"]["weight"], 0.05 + plan["parked"])
    assert math.isclose(sum(p["weight"] for p in plan["rows"]), 1) and plan["market_weak"] and "4.0% below" in plan["notes"][0]
    core_sell = by(allocate.build(rows(N50A={"signals": {"medium": {"signal": "SELL", "score": 20}}}), 1e6, "balanced", None))
    assert math.isclose(core_sell["N50A"]["weight"] / core_sell["N50A"]["normal"], allocate.CORE_TREND["SELL"])      # the core is trimmed gently


def test_edge_cases():
    agg = allocate.build(rows(), 500_000, "aggressive", None)
    assert "LIQ" not in by(agg)                                   # no planned cash and nothing held back
    no_cash = allocate.build([r for r in rows(IT={"signals": {"medium": {"signal": "SELL", "score": 80}}}) if r["category"] != DEBT], 500_000, "aggressive", None)
    assert no_cash["unplaced"] > 0 and no_cash["leftover"] >= 500_000 * no_cash["unplaced"] - 1e-6      # held-back money is not spent
    thin = by(allocate.build(rows(MID={"thin": True}), 500_000, "balanced", None))
    assert "MID" in thin and thin["MID"]["thin"]                  # a thin ETF is still used when the sleeve has nothing else
    assert allocate.build(rows(), 500_000, "nonsense", None)["profile"] == "balanced"
    zero = allocate.build(rows(), 0, "balanced", None)
    assert zero["invested"] == 0 and all(p["qty"] == 0 for p in zero["rows"])
    small = by(allocate.build(rows(), 5000, "balanced", None))
    assert small["LIQ"]["qty"] == 0 and small["N50A"]["qty"] > 0 and sum(p["value"] for p in small.values()) <= 5000   # a cash unit costs more than its slice
    assert allocate.build([], 500_000)["rows"] == []


def test_allocate_endpoint():
    t0 = time.time()
    while True:
        d = c.get("/api/etfs/allocate?capital=300000&profile=conservative").json()
        if not d["progress"]["running"]:
            break
        assert time.time() - t0 < 90
        time.sleep(0.2)
    p = d["plan"]
    assert p["profile"] == "conservative" and p["capital"] == 300000 and len(p["rows"]) >= 6
    assert math.isclose(sum(r["weight"] for r in p["rows"]), 1, abs_tol=1e-6) and 0 < p["invested"] <= 300000
    assert {r["sleeve"] for r in p["rows"]} <= set(allocate.SLEEVES) and any(r["symbol"] == "LIQUIDBEES.NS" for r in p["rows"])
    twice = c.get("/api/etfs/allocate?capital=600000&profile=conservative").json()["plan"]
    assert [r["symbol"] for r in twice["rows"]] == [r["symbol"] for r in p["rows"]] and twice["invested"] > p["invested"]
    assert c.get("/api/etfs/allocate?capital=-5").status_code == 422


def test_own_list_is_split_in_full():
    mine = ["N50A.NS", "N50B.NS", "IT.NS", "FMCG.NS", "GOLD.NS", "NOPE.NS"]
    sell = {"signals": {"medium": {"signal": "SELL", "score": 30}}}
    plan = allocate.build(rows(FMCG=sell), 1_000_000, "balanced", {"ok": True, "gap": 0.05}, mine)
    b = by(plan)
    assert set(b) == {"N50A", "N50B", "IT", "FMCG", "GOLD"} and plan["custom"] and plan["missing"] == ["NOPE.NS"]   # every chosen ETF is used
    assert math.isclose(sum(p["weight"] for p in plan["rows"]), 1) and plan["parked"] == 0 and plan["leftover"] < 100
    assert b["FMCG"]["weight"] < b["IT"]["weight"] * 0.5                    # the SELL trend gets the smaller share
    w = allocate.PROFILES["balanced"]["weights"]                              # core : tilts : gold keep the profile's proportions
    assert math.isclose(next(s for s in plan["sleeves"] if s["key"] == "core")["base"], w["core"] / (w["core"] + w["tilts"] + w["gold"]))
    assert any("same index" in n for n in plan["notes"]) and any("no cash ETF" in n for n in plan["notes"])
    with_cash = allocate.build(rows(FMCG=sell), 1_000_000, "balanced", None, mine + ["LIQ.NS"])
    assert with_cash["parked"] > 0 and by(with_cash)["LIQ"]["weight"] > with_cash["parked"]      # held-back money goes to the chosen cash ETF
    one = allocate.build(rows(), 100_000, "aggressive", None, ["LIQ.NS"])
    assert math.isclose(by(one)["LIQ"]["weight"], 1)                          # a sleeve the profile gives 0% still gets the money
    assert allocate.build(rows(), 100_000, "balanced", None, ["NOPE.NS"])["rows"] == []


def test_allocate_endpoint_with_own_list():
    p = c.get("/api/etfs/allocate?capital=200000&symbols=GOLDBEES,ITBEES.NS,NIFTYBEES").json()["plan"]
    assert p["custom"] and {r["symbol"] for r in p["rows"]} == {"GOLDBEES.NS", "ITBEES.NS", "NIFTYBEES.NS"}
    assert math.isclose(sum(r["weight"] for r in p["rows"]), 1, abs_tol=1e-6) and 0 < p["invested"] <= 200000
    assert not c.get("/api/etfs/allocate?capital=200000").json()["plan"]["custom"]
