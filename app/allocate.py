"""ETF allocator: split a sum of money across ETFs, the way the Swing lab sizes a stock position from your capital.

The rules, in the order they are applied:
1. A profile (conservative / balanced / aggressive) sets a normal weight for six sleeves: core index, mid and small cap,
   sector and factor tilts, international, gold and silver, and cash.
2. Inside a sleeve, ETFs tracking the same index count once (the most liquid one is used), thinly traded ETFs are passed
   over when a liquid one exists, and the ones with the strongest momentum score are picked.
3. The picks share the sleeve by inverse volatility, so the jumpier ETF gets the smaller slice.
4. Each pick is then scaled by its own medium-term trend signal (BUY full weight, HOLD less, SELL least; the core sleeve
   is trimmed more gently because a broad index is not something to time hard), and Indian equity is trimmed further
   while the Nifty is below its 200-day average.
5. Whatever those trims hold back is parked in the cash ETF, to be moved in as trends turn up.
6. Weights become whole units at the last price. Rupees lost to rounding down buy one more unit of whichever pick is
   furthest below its amount; what still cannot buy a unit is reported as left over.

With your own list of ETFs (`symbols`), step 2 is skipped: every ETF you chose is used, the profile's weights are rescaled
over the sleeves your list covers, and if the list has no cash ETF nothing is parked: the whole amount is split across
your ETFs, with weaker trends getting the smaller share.

Everything is a plain rule you can read and change. It is research input, not advice."""
from __future__ import annotations
import math

from .universe import BROAD, MIDSM, SECTOR, FACTOR, INTL, COMMOD, DEBT

# key -> (name, ETF categories it draws from, how many ETFs to hold, counts as Indian equity)
SLEEVES = {
    "core": ("Core index (large cap)", (BROAD,), 2, True),
    "midsmall": ("Mid and small cap", (MIDSM,), 1, True),
    "tilts": ("Sector and factor tilts", (SECTOR, FACTOR), 3, True),
    "intl": ("International", (INTL,), 1, False),
    "gold": ("Gold and silver", (COMMOD,), 2, False),
    "cash": ("Cash parking", (DEBT,), 1, False),
}
PROFILES = {
    "conservative": {"name": "Conservative", "text": "Smaller swings: more gold and cash, little mid/small cap.",
                     "weights": {"core": .40, "midsmall": .05, "tilts": .05, "intl": .10, "gold": .20, "cash": .20}},
    "balanced": {"name": "Balanced", "text": "A core index holding with measured tilts and a gold cushion.",
                 "weights": {"core": .40, "midsmall": .15, "tilts": .15, "intl": .10, "gold": .15, "cash": .05}},
    "aggressive": {"name": "Aggressive", "text": "Growth first: more mid/small cap and tilts, no planned cash. Expect deep falls.",
                   "weights": {"core": .35, "midsmall": .25, "tilts": .20, "intl": .10, "gold": .10, "cash": .0}},
}
TREND = {"BUY": 1.0, "HOLD": 0.75, "SELL": 0.4}         # share of its normal weight an ETF gets for each medium-term signal
CORE_TREND = {"BUY": 1.0, "HOLD": 0.9, "SELL": 0.7}     # the core index is trimmed gently: it is the long-term anchor
MARKET_WEAK = 0.8       # Indian equity sleeves keep 80% of their weight while the Nifty is below its 200-day average
DEFAULT_VOL, MIN_VOL = 0.20, 0.02
DUST = 0.0005           # weights under 0.05% are rounding noise


def describe() -> dict:
    return {k: {"name": p["name"], "text": p["text"]} for k, p in PROFILES.items()}


def _sleeve_of(row: dict) -> str:
    for key, (_, cats, _, _) in SLEEVES.items():
        if row.get("category") in cats:
            return key
    return {"cash": "cash", "core": "core"}.get(row.get("role"), "tilts")       # a custom etfs.csv may use its own categories


def _pick(rows: list[dict], n: int) -> list[dict]:
    """One ETF per index (the most liquid), liquid ones before thin ones, strongest momentum first."""
    by_index: dict = {}
    for r in rows:
        k = r.get("index") or r["symbol"]
        if k not in by_index or (r.get("avg_traded_value") or 0) > (by_index[k].get("avg_traded_value") or 0):
            by_index[k] = r
    cands = list(by_index.values())
    cands = [r for r in cands if not r.get("thin")] or cands
    return sorted(cands, key=lambda r: (-(r["score"] if r.get("score") is not None else -1), r["symbol"]))[:n]


def build(rows: list[dict], capital: float, profile: str = "balanced", market: dict | None = None,
          symbols: list[str] | None = None) -> dict:
    """rows: ETF screener rows (main.etf_row). Returns the picks with weight, rupees and units, plus the sleeve totals.
    `symbols` restricts the split to the ETFs the user chose (all of them are used); None lets the rules pick."""
    profile = profile if profile in PROFILES else "balanced"
    base = PROFILES[profile]["weights"]
    custom, missing = symbols is not None, []
    if custom:
        have = {r["symbol"] for r in rows if (r.get("price") or 0) > 0}
        missing = [s for s in dict.fromkeys(symbols) if s not in have]
        rows = [r for r in rows if r["symbol"] in set(symbols)]
    weak = bool(market) and market.get("ok") is False
    grouped: dict = {k: [] for k in SLEEVES}
    for r in rows:
        if (r.get("price") or 0) > 0:
            grouped[_sleeve_of(r)].append(r)
    if custom:                                              # the profile's weights, rescaled over the sleeves the list covers
        live = {k: base[k] for k in SLEEVES if grouped[k]}
        tot = sum(live.values())
        base = {k: ((live[k] / tot) if tot else 1 / len(live)) if k in live else 0.0 for k in SLEEVES}
    picks, held_back = [], 0.0
    for key, (name, _, n, indian) in SLEEVES.items():
        chosen = sorted(grouped[key], key=lambda r: (-(r["score"] if r.get("score") is not None else -1), r["symbol"])) if custom \
            else _pick(grouped[key], n)
        if not chosen:
            held_back += base[key]
            continue
        inv = [1 / max(r.get("volatility") or DEFAULT_VOL, MIN_VOL) for r in chosen]
        mkt = MARKET_WEAK if (weak and indian) else 1.0
        for r, iv in zip(chosen, inv):
            sig = r["signals"]["medium"]["signal"]
            f = 1.0 if key == "cash" else (CORE_TREND if key == "core" else TREND).get(sig, TREND["HOLD"])
            normal = base[key] * iv / sum(inv)
            w = normal * f * mkt
            held_back += normal - w
            if key == "cash":
                why = "Overnight-rate ETF: the planned cash share."
            else:
                why = f"Momentum {r['score']:.0f}/100, " if r.get("score") is not None else ""
                why += f"{sig} trend: " + ("full weight" if f == 1 else f"{f * 100:.0f}% of its normal weight")
                if mkt < 1:
                    why += f", then cut by {(1 - mkt) * 100:.0f}% while the Nifty is below its 200-day average"
                why += "."
                if len(chosen) > 1 and r.get("volatility"):
                    why += f" Volatility {r['volatility'] * 100:.0f}% a year sets its share of the sleeve."
            picks.append({"symbol": r["symbol"], "name": r["name"], "sleeve": key, "sleeve_name": name, "index": r.get("index"),
                          "price": r["price"], "signal": sig, "score": r.get("score"), "volatility": r.get("volatility"),
                          "thin": bool(r.get("thin")), "normal": normal, "weight": w, "why": why})
    cash = next((p for p in picks if p["sleeve"] == "cash"), None)
    parked = held_back if held_back > DUST else 0.0
    spread = custom and not cash and parked > 0 and bool(picks)
    if spread:                                              # no cash ETF on the user's list: split everything across the list
        tot = sum(p["weight"] for p in picks)
        for p in picks:
            p["weight"] /= tot
        parked = 0.0
    if cash and parked:
        cash["weight"] += parked
        cash["why"] = (f"{cash['why']} " if cash["normal"] > DUST else "Overnight-rate ETF. ") + \
            f"Includes {parked * 100:.0f}% of your money held back from sleeves in a weak trend: move it in as they recover."
    picks = [p for p in picks if p["weight"] > DUST]
    invested = 0.0
    for p in picks:
        p["amount"] = capital * p["weight"]
        p["qty"] = int(math.floor(p["amount"] / p["price"] + 1e-9)) if capital > 0 else 0
        p["value"] = p["qty"] * p["price"]
        invested += p["value"]
    budget = capital * sum(p["weight"] for p in picks)      # rounding down leaves rupees idle: spend them one unit at a
    for _ in range(10000):                                  # time on whichever pick is furthest below its amount
        short = [p for p in picks if p["price"] <= budget - invested + 1e-9]
        if not short:
            break
        p = max(short, key=lambda p: p["amount"] - p["value"])
        p["qty"], p["value"], invested = p["qty"] + 1, p["value"] + p["price"], invested + p["price"]
    sleeves = [{"key": k, "name": s[0], "base": base[k], "weight": sum(p["weight"] for p in picks if p["sleeve"] == k),
                "etfs": sum(1 for p in picks if p["sleeve"] == k)} for k, s in SLEEVES.items()]
    notes = []
    if market and market.get("gap") is not None:
        gap = f"Nifty 50 is {abs(market['gap']) * 100:.1f}% {'below' if weak else 'above'} its 200-day average"
        notes.append(f"{gap}: a weak phase, so core, mid/small-cap and sector ETFs each get {MARKET_WEAK * 100:.0f}% of their weight "
                     "for now." if weak else f"{gap}: the market trend is up, so Indian equity ETFs keep their full weight.")
    if parked:
        notes.append(f"{parked * 100:.0f}% of the money is held back from ETFs whose trend is weak" +
                     (f" and parked in {cash['symbol'].replace('.NS', '')}. Shift it into those ETFs in stages as their signals improve."
                      if cash else ". There is no cash ETF in your list, so keep that part in the bank for now."))
    if spread:
        notes.append("Your list has no cash ETF, so nothing is held back: ETFs in a weaker trend get a smaller share and the "
                     "difference goes to the rest of your list. Add LIQUIDBEES to the list if you would rather park it.")
    if missing:
        notes.append("Left out, no price data: " + ", ".join(s.replace(".NS", "") for s in missing) + ".")
    twins: dict = {}
    for p in picks:
        if p["index"]:
            twins.setdefault(p["index"], []).append(p["symbol"].replace(".NS", ""))
    notes += [f"{' and '.join(v)} track the same index ({k}): holding both adds no diversification, so one is enough."
              for k, v in twins.items() if len(v) > 1]
    notes += ["Expense ratio and tracking error are not in this data: compare them on the fund factsheets before you buy." if custom else
              "Where several ETFs track the same index, the most heavily traded one is used. Expense ratio and tracking error are "
              "not in this data: compare them on the fund factsheets before you buy.",
              "Do not put a lump sum in on one day. Buying in three or four parts over a few weeks averages out a bad entry, and "
              "rebalancing back to these weights once or twice a year is enough.",
              "Use limit orders near the indicative NAV (iNAV): an ETF's market price can drift from the value of what it holds."]
    return {"capital": capital, "profile": profile, "custom": custom, "missing": missing, "profiles": describe(), "market_weak": weak, "rows": picks, "sleeves": sleeves,
            "invested": invested, "leftover": max(capital - invested, 0.0), "parked": parked, "unplaced": 0.0 if cash else parked,
            "notes": notes}
