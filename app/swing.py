"""Swing lab: three daily-candle setups for Indian stocks, position sizing, and a "Time Machine" that replays each
setup on past prices and tries hard NOT to flatter it.

How the replay stays honest:
- a signal is known only at the close, so the trade is entered at the NEXT day's open;
- if one candle touches both the stop and the target, the stop is assumed to have been hit first;
- a gap below the stop exits at the (worse) open, not at the stop price;
- every trade pays Indian delivery charges plus slippage (see COST_BUY / COST_SELL);
- the result is compared with entering on random days in the same kind of uptrend, with identical exits;
- the confidence range resamples whole calendar months, because trades taken in the same month rise and fall together.

Everything is a plain rule you can read and change. It is research input, not advice."""
from __future__ import annotations
import math, zlib
import numpy as np
import pandas as pd

from .analysis import atr, rsi, sma

STOP_ATR = 2.0          # stop-loss = entry - 2 x ATR(14), the stock's typical daily range
MAX_WEIGHT = 0.20       # never put more than 20% of capital in one stock
MIN_BARS = 220          # the 200-day average needs about a year of candles
MIN_TRADES = 30         # fewer trades than this cannot separate skill from luck
BASELINE_PER_STOCK = 60 # random uptrend entries drawn per stock and strategy

# Delivery (CNC) equity charges on NSE, as a fraction of traded value. Rates change: check your broker's contract note.
STT, EXCHANGE, SEBI, STAMP_BUY, GST, SLIPPAGE = 0.001, 0.0000297, 0.000001, 0.00015, 0.18, 0.0005
COST_BUY = STT + (EXCHANGE + SEBI) * (1 + GST) + STAMP_BUY + SLIPPAGE
COST_SELL = STT + (EXCHANGE + SEBI) * (1 + GST) + SLIPPAGE
COST = COST_BUY + COST_SELL          # about 0.32% per round trip

STRATEGIES = {
    "breakout": {"name": "Breakout", "rr": 2.0, "hold": 20,
                 "rule": "Closes above the highest high of the previous 50 days for the first time, on volume at least 1.5x its "
                         "20-day average, while above the 200-day average."},
    "pullback": {"name": "Pullback in an uptrend", "rr": 2.0, "hold": 15,
                 "rule": "Uptrend (price above the 200-day average, 50-day above 200-day). The day's low dips to the 20-day "
                         "average, and the stock closes up on the day, above its open and above the 50-day average."},
    "oversold": {"name": "Oversold bounce", "rr": 1.5, "hold": 10,
                 "rule": "RSI(14) was below 35 yesterday and the stock closes up today, while still above the 200-day average."},
}


def describe() -> dict:
    return {k: {**s, "stop_atr": STOP_ATR, "exit": f"Stop {STOP_ATR:g}x ATR below entry, target {s['rr']:g}x that risk above it, "
                                                    f"or the close after {s['hold']} trading days, whichever comes first."}
            for k, s in STRATEGIES.items()}


def costs() -> dict:
    return {"buy": COST_BUY, "sell": COST_SELL, "round_trip": COST, "slippage_per_side": SLIPPAGE,
            "text": f"Each trade pays STT, exchange and SEBI charges, GST on those, stamp duty and {SLIPPAGE * 100:.2f}% slippage "
                    f"a side: about {COST * 100:.2f}% per round trip. Brokerage, demat (DP) charges and capital-gains tax are not included."}


# ------------------------------------------------------------------ signals
def _arrays(df: pd.DataFrame) -> dict:
    c = df["Close"]
    col = lambda k: df[k].fillna(c).to_numpy(float)     # Yahoo sometimes has a close but no open/high/low
    s20, s50, s200 = sma(c, 20), sma(c, 50), sma(c, 200)
    a = {"o": col("Open"), "h": col("High"), "l": col("Low"), "c": c.to_numpy(float), "v": df["Volume"].fillna(0).to_numpy(float),
         "atr": atr(pd.DataFrame({"High": col("High"), "Low": col("Low"), "Close": c}, index=df.index)).to_numpy(float),
         "s20": s20.to_numpy(float), "s50": s50.to_numpy(float), "s200": s200.to_numpy(float), "rsi": rsi(c).to_numpy(float),
         "hh": df["High"].rolling(50).max().shift(1).to_numpy(float), "vavg": df["Volume"].rolling(20).mean().shift(1).to_numpy(float)}
    a["up"] = a["c"] > a["s200"]                         # False until the 200-day average exists (NaN compares False)
    return a


def _prev(x: np.ndarray) -> np.ndarray:
    return np.r_[np.nan, x[:-1]]


def signals(a: dict) -> dict:
    """Boolean array per strategy: True on the day whose CLOSE completes the setup. Uses nothing after that close."""
    c, pc = a["c"], _prev(a["c"])
    return {
        "breakout": a["up"] & (c > a["hh"]) & ~(pc > _prev(a["hh"])) & (a["v"] > 1.5 * a["vavg"]),
        "pullback": a["up"] & (a["s50"] > a["s200"]) & (a["l"] <= a["s20"]) & (c > a["s50"]) & (c > pc) & (c > a["o"]),
        "oversold": a["up"] & (_prev(a["rsi"]) < 35) & (c > pc),
    }


def plan(entry: float, atr_now: float, rr: float) -> dict | None:
    risk = STOP_ATR * atr_now
    if not (entry > 0 and risk > 0 and entry - risk > 0):
        return None
    return {"entry": entry, "stop": entry - risk, "target": entry + rr * risk, "risk_per_share": risk, "atr": atr_now}


def scan(df: pd.DataFrame) -> list[dict]:
    """Setups completed by the latest candle. Levels use the last close as a stand-in for tomorrow's open."""
    if df is None or len(df) < MIN_BARS:
        return []
    a = _arrays(df)
    sig, out = signals(a), []
    for key, st in STRATEGIES.items():
        if not sig[key][-1]:
            continue
        p = plan(float(a["c"][-1]), float(a["atr"][-1]), st["rr"])
        if p:
            out.append({"strategy": key, "strategy_name": st["name"], "rr": st["rr"], "hold": st["hold"], "rsi": float(a["rsi"][-1]),
                        "volume_x": float(a["v"][-1] / a["vavg"][-1]) if a["vavg"][-1] > 0 else None, **p})
    return out


def position_size(capital: float, risk_pct: float, entry: float, stop: float, max_weight: float = MAX_WEIGHT) -> dict:
    """Shares to buy so that hitting the stop loses `risk_pct`% of capital, capped at `max_weight` of capital in one stock."""
    per_share = entry - stop
    if not (capital > 0 and risk_pct > 0 and entry > 0 and per_share > 0):
        return {"qty": 0, "value": 0.0, "risk": 0.0, "capped": False}
    by_risk = math.floor(capital * risk_pct / 100 / per_share)
    by_cap = math.floor(capital * max_weight / entry)
    qty = max(0, min(by_risk, by_cap))
    return {"qty": qty, "value": qty * entry, "risk": qty * per_share, "capped": by_cap < by_risk}


def market(bench: pd.DataFrame) -> dict:
    """Is the Nifty above its 200-day average? Below it, long swing trades have historically had the wind against them."""
    c = bench["Close"]
    if len(c) < 200:
        return {"ok": None, "text": "Not enough Nifty history for the 200-day check."}
    price, avg = float(c.iloc[-1]), float(c.iloc[-200:].mean())
    above = price >= avg
    return {"ok": above, "price": price, "sma200": avg, "gap": price / avg - 1, "as_of": c.index[-1].strftime("%Y-%m-%d"),
            "text": (f"Nifty 50 is {abs(price / avg - 1) * 100:.1f}% above its 200-day average: the market trend supports swing buying."
                     if above else
                     f"Nifty 50 is {abs(price / avg - 1) * 100:.1f}% below its 200-day average: a weak phase for swing buying. "
                     "Breakouts fail more often and stops get hit more. Trade smaller or stand aside.")}


# ------------------------------------------------------------------ Time Machine (replay on past candles)
def _simulate(a: dict, i: int, rr: float, hold: int):
    """Signal at the close of day i -> buy at the open of day i+1. Returns (entry index, exit index, net return, R, why),
    or None when there is no next candle, the levels are invalid, or the trade would still be open at the end of the data."""
    o, h, l, c = a["o"], a["h"], a["l"], a["c"]
    n, e = len(c), i + 1
    if e >= n:
        return None
    p = plan(float(o[e]), float(a["atr"][i]), rr)
    if not p:
        return None
    entry, stop, target = p["entry"], p["stop"], p["target"]
    last = e + hold - 1
    if last >= n:
        return None                                     # still open today: not a finished trade, so not counted
    px, why, j = None, "time", last
    for j in range(e, last + 1):
        if j > e and o[j] <= stop:
            px, why = float(o[j]), "stop"               # gapped down through the stop: filled at the open, worse than the stop
        elif l[j] <= stop:
            px, why = stop, "stop"                      # stop is checked before the target on purpose
        elif h[j] >= target:
            px, why = target, "target"
        if px is not None:
            break
    if px is None:
        px = float(c[last])
    ret = px * (1 - COST_SELL) / (entry * (1 + COST_BUY)) - 1
    return e, j, ret, ret / (p["risk_per_share"] / entry), why


def backtest_stock(df: pd.DataFrame, sym: str = "") -> dict:
    """Replay every strategy on one stock. Per strategy: the finished trades (one position at a time) and a baseline of
    random uptrend-day entries managed with exactly the same stop, target and time limit."""
    a = _arrays(df)
    sig, idx, out = signals(a), df.index, {}
    eligible = np.flatnonzero(a["up"] & (a["atr"] > 0))
    for key, st in STRATEGIES.items():
        trades, free = [], 0
        for i in np.flatnonzero(sig[key]):
            if i < free:
                continue                                # already in a trade on this stock
            t = _simulate(a, int(i), st["rr"], st["hold"])
            if t:
                trades.append((idx[t[0]], idx[t[1]], t[2], t[3], t[4]))
                free = t[1]
        rng = np.random.default_rng(zlib.crc32(f"{sym}|{key}".encode()))
        picks = rng.choice(eligible, min(len(eligible), BASELINE_PER_STOCK), replace=False) if len(eligible) else []
        base = [(idx[t[0]], t[2]) for t in (_simulate(a, int(i), st["rr"], st["hold"]) for i in picks) if t]
        out[key] = {"trades": trades, "baseline": base}
    return out


def _month(ts) -> int:
    return ts.year * 12 + ts.month


def _ranges(ret, mon, bret, bmon, n_boot: int = 2000):
    """95% ranges for the average trade and for its edge over the random baseline, resampling whole calendar months
    (trades in the same month are not independent, so resampling single trades would make the range too narrow)."""
    months = np.unique(np.r_[mon, bmon])
    m = len(months)
    si, bi = np.searchsorted(months, mon), np.searchsorted(months, bmon)
    s_sum, s_n = np.bincount(si, ret, m), np.bincount(si, minlength=m)
    b_sum, b_n = np.bincount(bi, bret, m), np.bincount(bi, minlength=m)
    pick = np.random.default_rng(7).integers(0, m, (n_boot, m))
    sn, bn = s_n[pick].sum(1), b_n[pick].sum(1)
    with np.errstate(invalid="ignore", divide="ignore"):
        mean = s_sum[pick].sum(1) / sn
        edge = mean - b_sum[pick].sum(1) / bn
    q = lambda x: [float(v) for v in np.percentile(x[np.isfinite(x)], [2.5, 97.5])] if np.isfinite(x).any() else None
    return q(mean), q(edge)


def _block(ret: np.ndarray) -> dict:
    if not len(ret):
        return {"n": 0, "win_rate": None, "avg": None}
    return {"n": int(len(ret)), "win_rate": float((ret > 0).mean()), "avg": float(ret.mean())}


def _verdict(s: dict) -> dict:
    if s["n"] < MIN_TRADES:
        return {"level": "few", "label": "Too few trades",
                "text": f"Only {s['n']} finished trades. Fewer than {MIN_TRADES} cannot separate skill from luck: try a larger universe."}
    avg, edge, ci, eci, old, new = s["avg"], s["edge"], s["avg_range"], s["edge_range"], s["older"], s["recent"]
    if avg <= 0 or edge is None or edge <= 0:
        why = "it lost money on the average trade after costs" if avg <= 0 else "it did no better than buying on random days in an uptrend"
        return {"level": "none", "label": "No edge found",
                "text": f"On this data {why}. Do not trade it. A plain Nifty index fund is the better use of this money."}
    doubts = []
    if not ci or ci[0] <= 0:
        doubts.append("the likely range for the average trade includes zero")
    if not eci or eci[0] <= 0:
        doubts.append("its lead over random entries could be chance")
    for name, half in (("older", old), ("recent", new)):
        if half["avg"] is None or half["avg"] <= 0:
            doubts.append(f"the {name} half of the period did not make money")
    if doubts:
        return {"level": "weak", "label": "Inconclusive",
                "text": "Positive on average and ahead of random entries, but " + "; ".join(doubts) + ". This could be luck."}
    return {"level": "some", "label": "Some evidence of edge",
            "text": "After costs the average trade made money, the whole likely range is above zero, it beat random entries in the "
                    "same uptrends, and both the older and the recent half were positive. That is evidence, not proof: "
                    "paper-trade it for 1-2 months before risking real money."}


def summarize(per_stock: dict) -> dict:
    """per_stock: {symbol: backtest_stock(...)} -> per-strategy statistics, baseline comparison, ranges and a plain verdict."""
    out, first, last = {}, None, None
    for key, st in STRATEGIES.items():
        trades = sorted(((s, *t) for s, r in per_stock.items() for t in r[key]["trades"]), key=lambda t: t[1])
        base = [b for r in per_stock.values() for b in r[key]["baseline"]]
        ret = np.array([t[3] for t in trades], float)
        rmult = np.array([t[4] for t in trades], float)
        bret = np.array([b[1] for b in base], float)
        s = {"key": key, **describe()[key], **_block(ret), "baseline": _block(bret)}
        s["edge"] = (s["avg"] - s["baseline"]["avg"]) if (s["n"] and s["baseline"]["n"]) else None
        s["avg_range"] = s["edge_range"] = None
        s["older"], s["recent"], s["years"], s["last_trades"], s["exits"] = _block(ret[:0]), _block(ret[:0]), [], [], {}
        if s["n"]:
            t_in = pd.DatetimeIndex([t[1] for t in trades])
            first = t_in[0] if first is None else min(first, t_in[0])
            last = t_in[-1] if last is None else max(last, t_in[-1])
            wins, losses = ret[ret > 0], ret[ret <= 0]
            days = np.array([np.busday_count(t[1].date(), t[2].date()) + 1 for t in trades])
            s.update(median=float(np.median(ret)), avg_win=float(wins.mean()) if len(wins) else None,
                     avg_loss=float(losses.mean()) if len(losses) else None, expectancy_r=float(rmult.mean()),
                     profit_factor=float(wins.sum() / -losses.sum()) if len(losses) and losses.sum() < 0 else None,
                     avg_days=float(days.mean()), stocks=len({t[0] for t in trades}),
                     exits={w: int(sum(1 for t in trades if t[5] == w)) for w in ("target", "stop", "time")})
            if s["baseline"]["n"]:
                s["avg_range"], s["edge_range"] = _ranges(ret, np.array([_month(t) for t in t_in]), bret, np.array([_month(b[0]) for b in base]))
            mid = t_in[0] + (t_in[-1] - t_in[0]) / 2          # halfway through the calendar period, not the trade count
            older = np.asarray(t_in <= mid)
            fmt = lambda d: d.strftime("%Y-%m-%d")
            s["older"] = {**_block(ret[older]), "from": fmt(t_in[0]), "to": fmt(mid)}
            s["recent"] = {**_block(ret[~older]), "from": fmt(mid), "to": fmt(t_in[-1])}
            s["years"] = [{"year": int(y), **_block(ret[np.asarray(t_in.year == y)])} for y in sorted(set(t_in.year))]
            s["last_trades"] = [{"symbol": t[0], "in": fmt(t[1]), "out": fmt(t[2]), "ret": float(t[3]), "r": float(t[4]), "why": t[5]}
                                for t in trades[-12:]][::-1]
        s["verdict"] = _verdict(s)
        out[key] = s
    return {"strategies": out, "stocks": len(per_stock), "costs": costs(),
            "period": {"from": first.strftime("%Y-%m-%d"), "to": last.strftime("%Y-%m-%d")} if first is not None else None,
            "caveats": ["Survivorship bias: this replays today's index members. Companies that fell out of the index (often after "
                        "crashing) are missing, so real results would have been worse.",
                        "Each trade is counted on its own, one unit at a time. A real account cannot take every signal at once, and "
                        "signals bunch together in the same weeks, so your results will swing more than the average suggests.",
                        costs()["text"],
                        "Prices are adjusted for splits and dividends, and daily candles cannot show the order of moves inside a day; "
                        "that is why a candle touching both stop and target is counted as a loss.",
                        "The rules were not tuned on this data, but a rule that worked in the past can simply stop working."]}
