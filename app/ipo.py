"""IPO desk: open, upcoming and recently listed Indian IPOs (Mainboard and SME), with a rule-based "apply or skip"
view for listing gains and the profit per lot if you are allotted.

Data: the IPO Guru API (https://www.ipoguru.in/ipo-gmp-details-developer-api). Set IPO_API_KEY (free key from their
developer portal). The free plan allows 10 requests a day and 1 a minute, so the whole calendar is read in one call and
cached for hours. Without a key, or in demo mode, the page shows clearly labelled sample issues.

What the numbers are, and are not:
- GMP (grey market premium) is an unofficial, unregulated quote for the shares before they list. It moves a lot and is
  sometimes simply wrong. "Estimated listing price" is issue price + GMP: arithmetic, not a forecast.
- The verdict is about listing gains only. Whether the company is worth owning for years needs its prospectus (RHP).
- An application is not an allotment: in an oversubscribed issue most retail applicants get nothing."""
from __future__ import annotations
import os, time, threading
from datetime import date, datetime, timedelta, timezone
from statistics import median

from . import data
from .swing import STT, EXCHANGE, SEBI, GST

API = "https://www.ipoguru.in/api/v2"
SITE = "https://www.ipoguru.in/"
TTL = 3 * 3600              # the free plan allows 10 calls a day: a 3-hour cache uses at most 8
MIN_REFRESH = 15 * 60       # "Refresh" inside this window is served from the cache, to protect the daily quota
DETAIL_TTL = 3 * 3600
IST = timezone(timedelta(hours=5, minutes=30))

# Selling allotted shares on listing day (delivery): no buy-side charges on an allotment, brokerage is zero at most
# discount brokers. Rates change: check your contract note.
SELL_COST = STT + (EXCHANGE + SEBI) * (1 + GST)
DP_CHARGE = 16.0            # demat (DP) charge per sell, roughly, including GST
STCG = 0.20                 # short-term capital gains tax on listed shares sold within a year (cess extra)

APPLY_GMP = {"Mainboard": 0.15, "SME": 0.20}    # premium needed for an APPLY; SME issues are riskier, so the bar is higher
OK_GMP, THIN_GMP = 0.08, 0.02                   # below OK the cushion is small; below THIN there is effectively none
HOT_SUB, WEAK_SUB = 20.0, 1.5                   # overall subscription (times) that counts as strong / weak demand
STALE_DAYS = 3

_lock = threading.Lock()
_mem: dict = {}
remote = None               # optional (load, save) pair set by main.py: keeps the calendar in Supabase across cold starts


class IpoError(Exception):
    pass


def key() -> str:
    return (os.environ.get("IPO_API_KEY") or os.environ.get("IPOGURU_API_KEY") or "").strip()   # second name: the old one


def source() -> tuple[str, str]:
    """("live" | "sample", why)."""
    if data.mode() == "demo":
        return "sample", "the app is running in demo mode"
    if not key():
        return "sample", "no IPO_API_KEY is set"
    return "live", ""


def today() -> date:
    return datetime.now(IST).date()


def _num(x):
    try:
        v = float(str(x).replace(",", "").replace("%", "").strip())
        return v if v == v and abs(v) != float("inf") else None
    except (TypeError, ValueError):
        return None


def _day(x) -> date | None:
    try:
        return date.fromisoformat(str(x)[:10])
    except ValueError:
        return None


# ---------------------------------------------------------------- source: IPO Guru
def _get(path: str, **params) -> tuple[dict, dict]:
    import requests
    try:
        r = requests.get(f"{API}{path}", params=params, headers={"X-API-KEY": key(), "Accept": "application/json"}, timeout=20)
    except requests.RequestException as e:
        raise IpoError(f"Could not reach the IPO data service ({type(e).__name__}).")
    try:
        j = r.json()
    except ValueError:
        j = {}
    if r.status_code != 200 or not j.get("success", True):
        code = j.get("error") or r.status_code
        msg = {"invalid_key": "The IPO_API_KEY is wrong or has been paused. Check it in the IPO Guru developer portal.",
               "missing_key": "No IPO_API_KEY was sent.",
               "rate_limited": "The IPO data service allows one request a minute on the free plan. Try again in a minute.",
               "daily_quota_reached": f"Today's IPO data quota is used up{' (resets ' + str(j['resets_at']) + ')' if j.get('resets_at') else ''}."}.get(code)
        raise IpoError(msg or f"IPO data service error {r.status_code}: {j.get('message') or r.reason}")
    return j, {"remaining": _num(r.headers.get("X-RateLimit-Remaining")), "plan": j.get("plan") or r.headers.get("X-Plan")}


def normalise(x: dict) -> dict:
    """One row of GET /ipos -> the flat shape the rest of the app uses. Percentages become fractions (0.12 = 12%)."""
    g = x.get("gmp") or {}
    price = _num(x.get("issue_price")) or _num(x.get("price_max"))
    gmp = _num(g.get("price"))
    status = "listed" if x.get("is_listed") else {"open": "open", "closed": "closed"}.get(str(x.get("status") or "").lower(), "upcoming")
    lg, cg = _num(x.get("listing_gain_percent")), _num(x.get("current_gain_percent"))
    return {"slug": x.get("slug"), "name": x.get("display_name") or x.get("name") or x.get("slug"),
            "board": "SME" if str(x.get("type") or "").lower() == "sme" else "Mainboard",
            "sector": x.get("sector"), "industry": x.get("industry"), "status": status,
            "dates_tba": bool(x.get("dates_tba")) or not x.get("open_date"),
            "open_date": x.get("open_date"), "close_date": x.get("close_date"),
            "allotment_date": x.get("allotment_date"), "listing_date": x.get("listing_date"),
            "price_min": _num(x.get("price_min")), "price_max": _num(x.get("price_max")), "price": price,
            "issue_size": _num(x.get("issue_size")), "lot_size": _num(x.get("lot_size")),
            "min_investment": _num(x.get("min_investment")) or (price * _num(x.get("lot_size")) if price and _num(x.get("lot_size")) else None),
            "gmp": gmp, "gmp_pct": gmp / price if (gmp is not None and price) else None,
            "gmp_updated": g.get("updated_at"), "gmp_updated_label": g.get("updated_at_label"),
            "subscription": _num(x.get("subscription_total")),
            "listing_price": _num(x.get("listing_price")), "listing_gain": lg / 100 if lg is not None else None,
            "cmp": _num(x.get("cmp")), "current_gain": cg / 100 if cg is not None else None,
            "url": x.get("web_url") or SITE}


def _fetch() -> dict:
    j, meta = _get("/ipos")              # default window: issues opened in the last 3 months, plus everything upcoming
    return {"rows": [normalise(x) for x in j.get("data") or [] if x.get("slug")], "fetched_at": time.time(), **meta}


def _stored(max_age: float | None):
    """Newest saved copy of the calendar (memory, disk, then Supabase), or None. max_age=None accepts any age."""
    def fresh(v):
        return v and (max_age is None or time.time() - v["fetched_at"] < max_age)
    for load in (lambda: _mem.get("list"), lambda: data.cache_get("ipo_list", 30 * 86400), lambda: remote[0]() if remote else None):
        try:
            v = load()
        except Exception:
            v = None
        if fresh(v):
            _mem["list"] = v
            return v
    return None


def load(refresh: bool = False) -> dict:
    """The IPO calendar: {"rows", "fetched_at", "remaining", "plan", "source", "reason", "stale"}."""
    src, why = source()
    if src == "sample":
        return {"rows": sample_rows(), "fetched_at": time.time(), "remaining": None, "plan": None, "source": src, "reason": why, "stale": None}
    with _lock:
        hit = _stored(MIN_REFRESH if refresh else TTL)
        if hit:
            return {**hit, "source": src, "reason": "", "stale": None}
        try:
            val = _fetch()
        except IpoError as e:
            old = _stored(None)          # an old calendar with a warning beats an error page
            if old:
                return {**old, "source": src, "reason": "", "stale": str(e)}
            raise
        _mem["list"] = val
        data.cache_put("ipo_list", val)
        if remote:
            try:
                remote[1](val)
            except Exception:
                pass
        return {**val, "source": src, "reason": "", "stale": None}


def detail(slug: str) -> dict:
    """Category-wise subscription (retail, NII, QIB) and the exchange symbol for one issue. Costs one API request, so
    it is fetched only when asked for and kept for a few hours."""
    if source()[0] == "sample":
        r = next((r for r in sample_rows() if r["slug"] == slug), None)
        if not r:
            raise IpoError("No such IPO.")
        s = r["subscription"]
        return {"slug": slug, "retail": round(s * 0.45, 2) if s else None, "nii": round(s * 1.1, 2) if s else None,
                "qib": round(s * 1.6, 2) if s else None, "total": s, "applications": None, "updated_label": None, "nse_symbol": None}
    ck = f"ipo_detail_{slug}"
    hit = _mem.get(ck) or data.cache_get(ck, DETAIL_TTL)
    if hit and time.time() - hit["fetched_at"] < DETAIL_TTL:
        return hit
    j, _ = _get(f"/ipos/{slug}")
    d = j.get("data") or {}
    s, issue = d.get("subscription_summary") or {}, d.get("issue") or {}
    out = {"slug": slug, "retail": _num(s.get("retail")), "nii": _num(s.get("nii")), "qib": _num(s.get("qib")), "total": _num(s.get("total")),
           "applications": _num(s.get("applications")), "updated_label": s.get("updated_at_label"),
           "nse_symbol": issue.get("nse_symbol"), "fetched_at": time.time()}
    _mem[ck] = out
    data.cache_put(ck, out)
    return out


# ---------------------------------------------------------------- analysis
def lot_profit(price: float, lot: float, listing: float) -> dict:
    """Profit on one lot allotted at `price` and sold at `listing` on listing day."""
    invested, value = price * lot, listing * lot
    gross = value - invested
    costs = value * SELL_COST + DP_CHARGE
    net = gross - costs
    return {"listing": listing, "invested": invested, "gross": gross, "costs": costs, "net": net,
            "after_tax": net - max(net, 0) * STCG, "return": net / invested if invested else None}


def verdict(r: dict, now: date) -> dict:
    """APPLY / MAYBE / AVOID / WAIT for an issue that can still be applied for, judged on listing gains only."""
    price, gmp, sub, board = r["price"], r["gmp"], r["subscription"], r["board"]
    reasons: list = []
    if price is None or r["dates_tba"]:
        return {"verdict": "WAIT", "confidence": "Low", "reasons": [["neu", "Dates and price band are not announced yet, so there is nothing to judge."]]}
    if gmp is None:
        return {"verdict": "WAIT", "confidence": "Low", "reasons": [["neu", "No grey-market quote yet. Look again once bidding opens."]]}
    gp = gmp / price
    close = _day(r["close_date"])
    bidding_over = r["status"] == "open" and close is not None and close <= now      # last day: the book is nearly final
    hot = sub is not None and sub >= HOT_SUB
    weak = bidding_over and sub is not None and sub < WEAK_SUB
    upd = _day(r["gmp_updated"])
    stale = upd is not None and (now - upd).days > STALE_DAYS
    bar = APPLY_GMP[board]

    if gp <= THIN_GMP:
        v = "AVOID"
        reasons.append(["neg", f"Grey market premium is {gp * 100:.1f}%: no cushion. A flat or weak listing is the grey market's own guess."
                        if gmp > 0 else "Grey market premium is zero or negative: the grey market expects it to list at or below the issue price."])
    elif gp < OK_GMP:
        v = "MAYBE" if hot else "AVOID"
        reasons.append(["neg", f"Premium of {gp * 100:.1f}% is thin: a small move in sentiment or a weak market on listing day wipes it out."])
    elif gp < bar:
        v = "APPLY" if hot else "AVOID" if weak else "MAYBE"
        reasons.append(["neu", f"Premium of {gp * 100:.1f}% is moderate: a gain is likely but not large (APPLY needs {bar * 100:.0f}% for a {board} issue, or strong demand)."])
    else:
        v = "MAYBE" if (weak or stale) else "APPLY"
        reasons.append(["pos", f"Premium of {gp * 100:.1f}% leaves a real cushion over the issue price."])

    if sub is None:
        reasons.append(["neu", "No subscription figures yet." if r["status"] == "upcoming" else "No subscription figure in the data."])
    elif hot:
        reasons.append(["pos", f"Subscribed {sub:.1f} times overall: strong demand, which also means few applicants get shares."])
    elif weak:
        reasons.append(["neg", f"Only {sub:.2f} times subscribed on the last day: weak demand usually means a weak listing."])
    elif bidding_over:
        reasons.append(["neu", f"Subscribed {sub:.1f} times on the last day: fully covered, not a rush."])
    else:
        reasons.append(["neu", f"Subscribed {sub:.2f} times so far. Most bids arrive on the last day, so early figures say little."])
    if stale:
        reasons.append(["neg", f"The grey-market quote is {(now - upd).days} days old: treat it as unknown until it updates."])
    if board == "SME":
        reasons.append(["neg", "SME issue: a much larger minimum application, shares trade in lots, few buyers after listing, and "
                               "grey-market quotes are easier to push around. The bar for APPLY is higher."])
    if r["status"] == "upcoming":
        reasons.append(["neu", "Bidding has not opened. Pre-open premiums often change sharply: decide on the last day of bidding."])
    conf = "Low" if (r["status"] == "upcoming" or stale or sub is None or board == "SME") else "Medium"
    return {"verdict": v, "confidence": conf, "reasons": reasons}


def analyse(r: dict, now: date | None = None) -> dict:
    """Add the plan (profit per lot at the grey-market price, what-if scenarios) and, while it can still be applied
    for, the verdict."""
    now = now or today()
    out = dict(r)
    price, lot, gmp = r["price"], r["lot_size"], r["gmp"]
    close, listing = _day(r["close_date"]), _day(r["listing_date"])
    out["days_to_close"] = (close - now).days if (close and r["status"] == "open") else None
    out["days_to_listing"] = (listing - now).days if (listing and r["status"] in ("open", "closed", "upcoming")) else None
    out["plan"] = out["scenarios"] = out["verdict"] = None
    if r["status"] == "listed":
        if price and lot and r["listing_price"]:
            out["plan"] = lot_profit(price, lot, r["listing_price"])     # what one lot actually made at the listing-day open
        return out
    if price and lot and gmp is not None:
        out["plan"] = lot_profit(price, lot, price + gmp)
        out["scenarios"] = [{"label": l, **lot_profit(price, lot, p)} for l, p in (
            ("Lists at the grey-market price", price + gmp), ("Half the premium", price + gmp / 2),
            ("Flat: lists at the issue price", price), ("Lists 10% below the issue price", price * 0.9))]
    if r["status"] in ("open", "upcoming"):
        out.update(verdict(r, now))
    return out


def track_record(rows: list[dict]) -> dict:
    """How the issues that listed in the data window actually did on listing day: the base rate to hold a premium against."""
    def block(rs):
        g = [r["listing_gain"] for r in rs if r["listing_gain"] is not None]
        if not g:
            return {"n": 0}
        c = [r["current_gain"] for r in rs if r["current_gain"] is not None]
        return {"n": len(g), "positive": sum(x > 0 for x in g) / len(g), "median": median(g), "best": max(g), "worst": min(g),
                "above_10": sum(x >= 0.10 for x in g) / len(g), "below_issue_now": sum(x < 0 for x in c) / len(c) if c else None}
    listed = [r for r in rows if r["status"] == "listed"]
    return {"all": block(listed), "Mainboard": block([r for r in listed if r["board"] == "Mainboard"]),
            "SME": block([r for r in listed if r["board"] == "SME"])}


NOTES = [
    "GMP (grey market premium) is an unofficial, unregulated quote. It can change within hours, and is sometimes simply wrong. "
    "“Estimated listing price” is issue price + GMP: arithmetic, not a forecast.",
    "Profit per lot is what one allotted lot makes if it is sold at that price on listing day, after STT, exchange and SEBI "
    "charges, GST and a demat charge of about ₹16. Brokerage is taken as zero. Tax: listing-day gains are short-term capital "
    "gains, taxed at 20% plus cess.",
    "Applying is not the same as being allotted. In an oversubscribed Mainboard issue retail allotment is a lottery of one lot "
    "each, so the chance is roughly 1 ÷ retail subscription. Your money is only blocked (ASBA), not spent, until allotment.",
    "The verdict is about listing gains only. Whether the business is worth holding needs its prospectus: read the risk "
    "factors, the use of the money and how much of the issue is promoters selling (OFS).",
]


def board(refresh: bool = False) -> dict:
    """Everything the IPO page shows."""
    raw = load(refresh)
    now = today()
    rows = [analyse(r, now) for r in raw["rows"]]
    far = "9999-12-31"
    order = {"open": lambda r: r["close_date"] or far, "upcoming": lambda r: r["open_date"] or far,
             "closed": lambda r: r["listing_date"] or far}
    groups = {k: sorted((r for r in rows if r["status"] == k), key=f) for k, f in order.items()}
    groups["listed"] = sorted((r for r in rows if r["status"] == "listed"), key=lambda r: r["listing_date"] or "", reverse=True)
    return {"source": raw["source"], "reason": raw["reason"], "stale": raw["stale"], "plan": raw["plan"], "remaining": raw["remaining"],
            "fetched_at": datetime.fromtimestamp(raw["fetched_at"], IST).strftime("%d %b %Y, %I:%M %p IST"),
            "today": now.isoformat(), **groups, "track": track_record(rows), "notes": NOTES,
            "rules": {"apply_gmp": APPLY_GMP, "ok_gmp": OK_GMP, "thin_gmp": THIN_GMP, "hot_sub": HOT_SUB, "weak_sub": WEAK_SUB,
                      "stcg": STCG, "sell_cost": SELL_COST, "dp_charge": DP_CHARGE},
            "credit": {"text": "IPO Guru", "url": SITE}}


# ---------------------------------------------------------------- sample data (demo mode, or no API key)
def sample_rows() -> list[dict]:
    """Made-up issues with dates placed around today, so every section of the page has something in it."""
    t = today()
    d = lambda n: (t + timedelta(days=n)).isoformat()
    stamp = lambda n: (datetime.now(timezone.utc) + timedelta(days=n)).isoformat()

    def row(slug, name, typ, sector, status, o, band, lot, size, gmp=None, sub=None, upd=0, listing=None, cmp=None, tba=False):
        lo, hi = band or (None, None)
        x = {"slug": f"sample-{slug}-ipo", "name": f"Sample {name}", "type": typ, "sector": sector, "industry": None,
             "status": {"listed": "Closed"}.get(status, status.capitalize()), "is_listed": status == "listed", "dates_tba": tba,
             "open_date": None if tba else d(o), "close_date": None if tba else d(o + 2), "allotment_date": None if tba else d(o + 3),
             "listing_date": None if tba else d(o + 5), "price_min": lo, "price_max": hi, "issue_price": hi if status in ("closed", "listed") else None,
             "issue_size": size, "lot_size": lot, "subscription_total": sub, "web_url": SITE,
             "gmp": {"price": gmp, "updated_at": stamp(upd) if gmp is not None else None,
                     "updated_at_label": (datetime.now(IST) + timedelta(days=upd)).strftime("%d %b %Y, %I:%M %p IST") if gmp is not None else None},
             "listing_price": listing, "listing_gain_percent": round((listing / hi - 1) * 100, 2) if listing else None,
             "cmp": cmp, "current_gain_percent": round((cmp / hi - 1) * 100, 2) if cmp else None}
        return normalise(x)

    return [
        row("solar-modules", "Solar Modules", "Mainboard", "Capital Goods", "open", -2, (410, 432), 34, 2150.0, 96, 38.4),
        row("retail-finance", "Retail Finance", "Mainboard", "Financial Services", "open", -1, (118, 124), 120, 890.5, 6, 0.84),
        row("precision-tools", "Precision Tools", "SME", "Capital Goods", "open", 0, (88, 93), 1200, 42.6, 21, 3.1),
        row("cloud-kitchens", "Cloud Kitchens", "Mainboard", "Consumer Services", "upcoming", 3, (265, 279), 53, 1320.0, 31),
        row("agri-inputs", "Agri Inputs", "Mainboard", "Chemicals", "upcoming", 6, (72, 76), 196, 510.0, 1, None, -5),
        row("data-centres", "Data Centres", "Mainboard", "Information Technology", "upcoming", 0, None, None, None, None, tba=True),
        row("hospital-chain", "Hospital Chain", "Mainboard", "Healthcare", "closed", -4, (560, 590), 25, 3050.0, 142, 71.2),
        row("packaging-films", "Packaging Films", "SME", "Capital Goods", "closed", -3, (61, 64), 2000, 28.9, -2, 1.3),
        row("ev-components", "EV Components", "Mainboard", "Automobile", "listed", -9, (310, 326), 46, 1780.0, None, 44.0, 0, 398.0, 371.5),
        row("specialty-foods", "Specialty Foods", "Mainboard", "FMCG", "listed", -16, (190, 200), 75, 640.0, None, 12.5, 0, 207.0, 188.4),
        row("logistics-park", "Logistics Park", "Mainboard", "Services", "listed", -24, (131, 138), 108, 582.8, None, 5.2, 0, 124.0, 126.5),
        row("defence-electronics", "Defence Electronics", "Mainboard", "Capital Goods", "listed", -33, (720, 754), 19, 2400.0, None, 96.0, 0, 1010.0, 1122.0),
        row("textile-exports", "Textile Exports", "SME", "Textiles", "listed", -41, (52, 55), 2000, 19.4, None, 2.1, 0, 51.0, 38.2),
        row("fintech-payments", "Fintech Payments", "Mainboard", "Financial Services", "listed", -55, (402, 423), 35, 2950.0, None, 18.7, 0, 441.0, 405.0),
        row("lab-diagnostics", "Lab Diagnostics", "SME", "Healthcare", "listed", -62, (98, 103), 1200, 55.0, None, 130.0, 0, 195.7, 164.0),
    ]
