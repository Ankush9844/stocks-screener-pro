"""Trade plan for one stock: indicator readings, plain-English remarks, and entry / stop-loss / target levels.

The levels are not a new strategy. They are the three Swing lab setups (app/swing.py) applied to this one stock, so the
Time Machine's verdict on each setup is the evidence for (or against) the plan shown here:
- a setup completed by the latest candle is "active": buy at the next open, levels from the last close;
- a setup the stock is close to is "waiting": the trigger is spelled out and the levels are an estimate at that trigger;
- a setup whose conditions are not in place is "off", with the reason.
Long only: delivery trades cannot be sold short. For someone who already owns the stock there is a trailing stop.

Everything is a plain rule you can read and change. It is research input, not advice."""
from __future__ import annotations
from datetime import date, timedelta
import numpy as np
import pandas as pd

from . import swing
from .analysis import atr, macd

NEAR_TRIGGER = 0.03     # within 3% of the 50-day high counts as "near a breakout"
STRETCHED_ATR = 2.0     # more than 2 ATR above the 20-day average: chasing
TRAIL_DAYS, TRAIL_ATR = 22, 3.0     # trailing stop for holders: highest high of 22 days minus 3 x ATR ("chandelier exit")
PIVOT, LOOKBACK, MAX_LEVELS = 5, 250, 3   # swing highs/lows: 5 candles either side, past year, nearest 3 each way
EARNINGS_DAYS = 21      # warn when results fall inside the next three weeks
VERDICT_NET = 3         # of 7 voting indicators: Buy when buys outnumber sells by 3 or more, Sell when the reverse
MARKET_RR, MARKET_HOLD = 2.0, 20    # a buy with no setup behind it: target 2x the risk, 20 trading days


def _n(x: float) -> str:
    return f"{x:,.2f}"


def _p(x: float, signed: bool = True) -> str:
    return f"{x * 100:+.1f}%" if signed else f"{abs(x) * 100:.1f}%"


def adx(df: pd.DataFrame, n: int = 14):
    """Trend strength (0-100) with the +DI / -DI direction lines. Below 20: no trend. Above 25: trending."""
    h, l = df["High"], df["Low"]
    up, dn = h.diff(), -l.diff()
    plus, minus = up.where((up > dn) & (up > 0), 0.0), dn.where((dn > up) & (dn > 0), 0.0)
    w = lambda s: s.ewm(alpha=1 / n, adjust=False).mean()
    tr = atr(df, n).replace(0, np.nan)
    pdi, mdi = 100 * w(plus) / tr, 100 * w(minus) / tr
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    return w(dx.fillna(0)), pdi, mdi


def supertrend(h, l, c, atr_, mult: float = 3.0) -> tuple[int, float | None]:
    """Direction (+1 up, -1 down) and the line's level on the last candle. Same rule as the chart's Supertrend."""
    fu = fl = None
    d = 1
    for i in range(len(c)):
        if not np.isfinite(atr_[i]):
            continue
        mid, pc = (h[i] + l[i]) / 2, c[i - 1] if i else c[i]
        bu, bl = mid + mult * atr_[i], mid - mult * atr_[i]
        fu = bu if (fu is None or bu < fu or pc > fu) else fu
        fl = bl if (fl is None or bl > fl or pc < fl) else fl
        d = 1 if c[i] > fu else -1 if c[i] < fl else d
    return d, (fl if d > 0 else fu)


def key_levels(h, l, price: float, atr_now: float) -> dict:
    """Support and resistance from the past year's swing highs and lows. Turning points within one ATR (or 1%) of each
    other are merged into one level; `touches` is how many turning points made it. The last 5 candles are left out
    because a swing point is only known once 5 later candles have failed to exceed it."""
    n, pts = len(h), []
    for i in range(max(PIVOT, n - LOOKBACK), n - PIVOT):
        if h[i] == h[i - PIVOT:i + PIVOT + 1].max():
            pts.append(float(h[i]))
        if l[i] == l[i - PIVOT:i + PIVOT + 1].min():
            pts.append(float(l[i]))
    pts.sort()
    tol, groups = max(atr_now, 0.01 * price), []
    for p in pts:
        if groups and p - groups[-1][0] <= tol:
            groups[-1].append(p)
        else:
            groups.append([p])
    lv = [{"price": float(np.mean(g)), "touches": len(g)} for g in groups]
    return {"support": sorted((x for x in lv if x["price"] < price), key=lambda x: -x["price"])[:MAX_LEVELS],
            "resistance": sorted((x for x in lv if x["price"] > price), key=lambda x: x["price"])[:MAX_LEVELS]}


def _scenario(key: str, status: str, trigger: str, entry: float | None = None, atr_now: float | None = None, price: float | None = None) -> dict:
    st = swing.STRATEGIES[key]
    out = {"key": key, "name": st["name"], "status": status, "trigger": trigger, "rule": st["rule"], "rr": st["rr"], "hold": st["hold"]}
    p = swing.plan(entry, atr_now, st["rr"]) if entry and atr_now else None
    if p:
        out.update(entry=p["entry"], stop=p["stop"], target=p["target"], risk_per_share=p["risk_per_share"],
                   stop_pct=p["stop"] / p["entry"] - 1, target_pct=p["target"] / p["entry"] - 1, from_price=p["entry"] / price - 1)
    elif status != "off":
        out.update(status="off", trigger="The stop would fall at or below zero: the stock's daily range is too large for this rule.")
    return out


def build(df: pd.DataFrame, market: dict | None = None, signals: dict | None = None, next_earnings: str | None = None) -> dict:
    """df: daily candles. market: swing.market(...) for the Nifty. signals: the stock page's long/medium/short signals.
    next_earnings: 'YYYY-MM-DD' or None. Returns the plan without position sizes (those depend on the reader's capital)."""
    if df is None or len(df) < swing.MIN_BARS:
        return {"available": False, "reason": f"A trade plan needs about a year of daily candles ({swing.MIN_BARS}); this ticker has {0 if df is None else len(df)}."}
    a = swing._arrays(df)
    h, l, c, v = a["h"], a["l"], a["c"], a["v"]
    price, atr_now, s20, s50, s200, r = (float(a[k][-1]) for k in ("c", "atr", "s20", "s50", "s200", "rsi"))
    if not (price > 0 and atr_now > 0 and np.isfinite(s200)):
        return {"available": False, "reason": "Not enough clean price data to work out the levels."}
    tidy = pd.DataFrame({"High": h, "Low": l, "Close": c}, index=df.index)
    up, strong, down = price > s200, price > s200 and s50 > s200, price < s200 and s50 < s200
    trend = "up" if strong else "down" if down else "mixed"
    stretch = (price - s20) / atr_now
    vavg = float(a["vavg"][-1]) if np.isfinite(a["vavg"][-1]) else 0.0
    vol_x = float(v[-1] / vavg) if vavg > 0 else None
    hh50 = float(h[-50:].max())
    sig = swing.signals(a)
    lv = key_levels(h, l, price, atr_now)

    # ---- scenarios: the three Swing lab setups as they stand for this stock today
    need_up = f"Needs the price above its 200-day average ({_n(s200)}) first. It is {_p(price / s200 - 1)} from it."
    sc = []
    if sig["breakout"][-1]:
        sc.append(_scenario("breakout", "active", f"Completed on the latest candle: a close above the 50-day high on {vol_x:.1f}x normal volume. Buy at the next open.", price, atr_now, price))
    elif not up:
        sc.append(_scenario("breakout", "off", need_up))
    elif vavg <= 0:
        sc.append(_scenario("breakout", "off", "No volume data for this ticker, so a breakout cannot be confirmed."))
    else:
        sc.append(_scenario("breakout", "waiting", f"A close above {_n(hh50)} (the 50-day high, {_p(hh50 / price - 1)} from the price) on volume of at least 1.5x "
                                                   "the 20-day average. Buy at the next open.", hh50, atr_now, price))
    if sig["pullback"][-1]:
        sc.append(_scenario("pullback", "active", "Completed on the latest candle: the low touched the 20-day average and the stock closed up, above its open and the 50-day average. Buy at the next open.", price, atr_now, price))
    elif not strong:
        sc.append(_scenario("pullback", "off", need_up if not up else f"Needs the 50-day average ({_n(s50)}) back above the 200-day average ({_n(s200)}): the uptrend is not confirmed."))
    else:
        sc.append(_scenario("pullback", "waiting", f"The day's low touches the 20-day average (now {_n(s20)}) and the stock closes up on the day, above its open and "
                                                   f"above the 50-day average ({_n(s50)}). Buy at the next open.", min(price, s20), atr_now, price))
    if sig["oversold"][-1]:
        sc.append(_scenario("oversold", "active", "Completed on the latest candle: RSI was below 35 yesterday and the stock closed up. Buy at the next open.", price, atr_now, price))
    elif not up:
        sc.append(_scenario("oversold", "off", need_up))
    elif r < 35:
        sc.append(_scenario("oversold", "waiting", f"RSI is {r:.0f}, below 35: an up close on the next candle completes the setup. Buy at the open after that.", price, atr_now, price))
    else:
        sc.append(_scenario("oversold", "off", f"RSI is {r:.0f}. The setup needs it below 35 first, which takes a sharp dip."))
    for s in sc:
        block = next((x["price"] for x in lv["resistance"] if "entry" in s and s["entry"] * 1.005 < x["price"] < s["target"]), None)
        s["note"] = f"Resistance near {_n(block)} sits before the target: expect a pause there." if block else None
    live = [s for s in sc if s["status"] == "active"]
    waiting = sorted((s for s in sc if s["status"] == "waiting"), key=lambda s: abs(s["from_price"]))
    primary = (live or waiting or [None])[0]

    # ---- stance: one line on what to do now
    if live:
        stance = {"level": "go", "label": "Setup active", "text": f"{' and '.join(s['name'] for s in live)} completed on the latest candle. The plan below "
                  "is for buying at the next open. Check the Time Machine in Swing lab first: trade a setup only if it showed some evidence of edge."}
    elif down:
        stance = {"level": "avoid", "label": "Stand aside", "text": f"Downtrend: the price and the 50-day average are both below the 200-day average ({_n(s200)}). "
                  "None of the setups buys here. There is no plan until it closes back above that average."}
    elif not up:
        stance = {"level": "avoid", "label": "Stand aside", "text": f"The price has slipped below its 200-day average ({_n(s200)}), so the uptrend is in doubt. "
                  "No setup buys below that line: wait for a close back above it."}
    elif not strong:
        stance = {"level": "wait", "label": "Wait", "text": f"Recovery attempt: the price is back above the 200-day average but the 50-day ({_n(s50)}) is still below it. "
                  "Only a breakout or an oversold bounce can trigger here, and both are less reliable until the averages turn up."}
    elif stretch > STRETCHED_ATR or r > 70:
        stance = {"level": "wait", "label": "Wait: do not chase", "text": f"Uptrend, but stretched: {stretch:.1f} ATR above the 20-day average with RSI {r:.0f}. "
                  f"Buying now means a far stop or a poor reward. Let it come back toward {_n(s20)} or break out cleanly."}
    elif hh50 / price - 1 <= NEAR_TRIGGER:
        stance = {"level": "watch", "label": "Watch: near breakout", "text": f"Uptrend, and only {_p(hh50 / price - 1, False)} below its 50-day high of {_n(hh50)}. "
                  "A close above it on strong volume is the trigger. Until then there is nothing to do."}
    else:
        stance = {"level": "wait", "label": "Wait for a trigger", "text": "Uptrend, but no setup has completed. The levels below are where a trade would start; "
                  "most days the right action is to wait."}

    # ---- for someone who already owns it
    trail = float(h[-TRAIL_DAYS:].max()) - TRAIL_ATR * atr_now
    how = f"the highest high of the last {TRAIL_DAYS} days minus {TRAIL_ATR:g}x ATR"
    if not up:
        holder = {"level": "exit", "trail": trail, "text": f"The price is below its 200-day average ({_n(s200)}): the trend rule (backtested lower on the stock page) is out of the stock here. "
                  "If you hold it as a trade, the reason for the trade is gone. A long-term holding is a different decision: read the long-term signal."}
    elif price < trail:
        holder = {"level": "exit", "trail": trail, "text": f"The price closed below the trailing stop at {_n(trail)} ({how}). For a swing trade that is the exit."}
    else:
        holder = {"level": "hold", "trail": trail, "text": f"Hold while it stays above the trailing stop at {_n(trail)} ({_p(trail / price - 1)}): {how}. Move it up as the stock "
                  f"rises, never down. A close below the 200-day average ({_n(s200)}) ends the uptrend."}

    # ---- indicator readings
    _, _, hist = macd(pd.Series(c))
    m, mp = float(hist.iloc[-1]), float(hist.iloc[-2])
    ax, pdi, mdi = (float(x.iloc[-1]) for x in adx(tidy))
    st_dir, st_line = supertrend(h, l, c, atr(tidy, 10).to_numpy(float))
    hi52 = float(h[-252:].max())
    ind = [
        {"name": "Trend (50 / 200-day)", "value": {"up": "Up", "down": "Down", "mixed": "Mixed"}[trend], "tone": {"up": "pos", "down": "neg", "mixed": "neu"}[trend],
         "note": f"Price {_p(price / s200 - 1)} vs the 200-day average ({_n(s200)}); 50-day {'above' if s50 > s200 else 'below'} 200-day."},
        {"name": "Distance from 20-day avg", "value": f"{stretch:+.1f} ATR", "tone": "neg" if stretch > STRETCHED_ATR else "neu",
         "note": "Stretched: a pullback toward the average is likely before the next leg." if stretch > STRETCHED_ATR
                 else "Below its short-term average: a pullback is under way." if stretch < 0
                 else "Close to its short-term average: not stretched." if stretch < 1 else "Above its short-term average, not yet stretched."},
        {"name": "RSI (14)", "value": f"{r:.0f}", "tone": "neg" if r > 70 else "pos" if r >= 50 else "neu",
         "note": "Overbought: a poor moment to start a trade." if r > 70 else "Momentum on the buyers' side." if r >= 50
                 else "Soft momentum." if r >= 35 else "Oversold: bounce candidates only in an uptrend."},
        {"name": "MACD (12, 26, 9)", "value": "Bullish" if m > 0 else "Bearish", "tone": "pos" if (m > 0 and m >= mp) else "neg" if (m < 0 and m <= mp) else "neu",
         "note": "Just crossed above its signal line." if mp < 0 <= m else "Just crossed below its signal line." if mp > 0 >= m
                 else "Above the signal line and rising." if (m > 0 and m > mp) else "Above the signal line but fading." if m > 0
                 else "Below the signal line and falling." if m < mp else "Below the signal line but improving."},
        {"name": "ADX (14)", "value": f"{ax:.0f}", "tone": ("pos" if pdi > mdi else "neg") if ax >= 25 else "neu",
         "note": f"Strong {'up' if pdi > mdi else 'down'}trend." if ax >= 25 else "No clear trend: breakouts fail more often in a sideways market." if ax < 20
                 else "A trend may be forming."},
        {"name": "Supertrend (10, 3)", "value": "Up" if st_dir > 0 else "Down", "tone": "pos" if st_dir > 0 else "neg",
         "note": f"Line at {_n(st_line)} ({_p(st_line / price - 1)}): {'a close below it flips the trend down' if st_dir > 0 else 'a close above it flips the trend up'}."
                 if st_line else "Not enough data."},
        {"name": "Volume", "value": f"{vol_x:.1f}x avg" if vol_x is not None else "n/a",
         "tone": "neu" if vol_x is None or vol_x < 1.5 else "pos" if c[-1] >= c[-2] else "neg",
         "note": "No volume data." if vol_x is None else "Ordinary volume: no sign of big buyers or sellers." if vol_x < 1.5
                 else "Heavy volume on an up day: buyers in force." if c[-1] >= c[-2] else "Heavy volume on a down day: sellers in force."},
        {"name": "ATR (14)", "value": f"{_n(atr_now)} ({_p(atr_now / price, False)})", "tone": "neg" if atr_now / price > 0.04 else "neu",
         "note": f"Typical daily range. A {swing.STOP_ATR:g}x ATR stop is {_p(swing.STOP_ATR * atr_now / price, False)} wide"
                 + (": a jumpy stock, so the position must be small." if atr_now / price > 0.04 else ".")},
        {"name": "52-week high", "value": _p(price / hi52 - 1), "tone": "pos" if price / hi52 - 1 > -0.05 else "neu",
         "note": f"High of {_n(hi52)}. " + ("Near its high: strength, and little overhead supply." if price / hi52 - 1 > -0.05 else "Sellers who bought higher may be waiting on the way up.")},
    ]

    # ---- decision guide: which indicator, which setting, which number, for entry, stop-loss and exit
    it = lambda ind, setting, now, rule, state: {"ind": ind, "setting": setting, "now": now, "rule": rule, "state": state}
    yn = lambda ok: "ok" if ok else "no"
    entry = [
        it("SMA", "200", f"price {_n(price)} vs {_n(s200)}", "Price above the 200-day average. Below it, do not buy.", yn(up)),
        it("SMA", "50 and 200", f"{_n(s50)} vs {_n(s200)}", "50-day average above the 200-day average: the uptrend is established.", yn(s50 > s200)),
        it("Supertrend", "10, 3", f"{'up' if st_dir > 0 else 'down'}, line {_n(st_line)}" if st_line else "n/a", "Line below the price (green).", yn(st_dir > 0)),
        it("RSI", "14", f"{r:.0f}", "Between 40 and 70. Above 70 the move is late: wait for a dip. Below 40 momentum is against you.", yn(40 <= r <= 70)),
        it("MACD", "12, 26, 9", f"histogram {m:+.2f}", "Histogram above zero, or below zero but rising for a pullback entry.", yn(m > 0 or m > mp)),
        it("ADX", "14", f"{ax:.0f} (+DI {pdi:.0f}, -DI {mdi:.0f})", "Above 20 with +DI above -DI: a trend is in force and it points up.", yn(ax >= 20 and pdi > mdi)),
        it("SMA + ATR", "20 and 14", f"{stretch:+.1f} ATR from the 20-day average ({_n(s20)})", f"No more than {STRETCHED_ATR:g} ATR above the 20-day average. Further than that is chasing.", yn(stretch <= STRETCHED_ATR)),
        it("Volume", "20-day average", f"{vol_x:.1f}x" if vol_x is not None else "n/a", "At least 1.5x on the day of a breakout. A pullback entry does not need it.",
           "info" if vol_x is None else "ok" if vol_x >= 1.5 else "warn"),
    ]
    met, of = sum(x["state"] == "ok" for x in entry[:-1]), len(entry) - 1
    e0, sup = (primary or {}).get("entry") or price, (lv["support"] or [None])[0]
    stop0 = e0 - swing.STOP_ATR * atr_now
    stops = [
        it("ATR", "14", f"ATR {_n(atr_now)}", f"Stop-loss = entry {_n(e0)} minus {swing.STOP_ATR:g} x ATR = {_n(stop0)} ({_p(stop0 / e0 - 1)}). This is the stop the plan and the Time Machine use.", "ok"),
        it("Supertrend", "10, 3", _n(st_line) if st_line and st_dir > 0 else "n/a", "Alternative: exit on a close below the Supertrend line. It rises with the stock, so it also works as a trailing stop."
           if st_dir > 0 else "Supertrend is down, so it gives no stop for a long trade.", "info"),
        it("Support", f"swing lows, {PIVOT} candles each side", _n(sup["price"]) if sup else "none below", "A stop belongs below the nearest support, not above it. " +
           ("The ATR stop is below it." if sup and stop0 < sup["price"] else "The ATR stop sits above this support: expect it to be tested, or use a smaller position with the stop just under the support."
            if sup else "No swing low below the price in the past year."), "info" if not sup else "ok" if stop0 < sup["price"] else "warn"),
    ]
    rr, hold = (primary or {}).get("rr") or 2.0, (primary or {}).get("hold") or 20
    exits = [
        it("ATR", "14", _n(e0 + rr * (e0 - stop0)), f"Target = entry plus {rr:g} x the stop distance ({_p(rr * (e0 - stop0) / e0)}). Sell there.", "info"),
        it("Time", f"{hold} trading days", "-", f"Not at stop or target after {hold} trading days: sell at the close. The setup has gone stale.", "info"),
        it("Chandelier", f"{TRAIL_DAYS}, {TRAIL_ATR:g}", _n(trail), f"Trailing stop: highest high of {TRAIL_DAYS} days minus {TRAIL_ATR:g} x ATR. Exit on a close below it; raise it, never lower it.",
           "warn" if price < trail else "ok"),
        it("Supertrend", "10, 3", f"{'up' if st_dir > 0 else 'down'}", "Flips to down (line above the price): exit.", "warn" if st_dir < 0 else "ok"),
        it("RSI", "14", f"{r:.0f}", "Above 75: the move is stretched. Tighten the stop to the trailing level instead of adding.", "warn" if r > 75 else "ok"),
        it("MACD", "12, 26, 9", f"histogram {m:+.2f}", "Crosses below its signal line (histogram turns negative): momentum has turned. Tighten the stop.", "warn" if (mp > 0 >= m) else "ok"),
        it("SMA", "200", _n(s200), "A close below the 200-day average ends the uptrend: exit whatever else says.", "warn" if not up else "ok"),
    ]
    guide = {"entry": entry, "stop": stops, "exit": exits, "met": met, "of": of,
             "chart": [{"k": "vol", "p": {}}, {"k": "sma", "p": {"n": 20}}, {"k": "sma", "p": {"n": 50}}, {"k": "sma", "p": {"n": 200}}, {"k": "supertrend", "p": {"n": 10, "k": 3}},
                       {"k": "rsi", "p": {"n": 14}}, {"k": "macd", "p": {"f": 12, "s": 26, "g": 9}}, {"k": "adx", "p": {"n": 14}}]}
    # ---- verdict: seven indicators each vote buy / sell / neutral on the latest daily candle
    def vt(ind, setting, now, v, yes, no, flat=""):
        return {"ind": ind, "setting": setting, "now": now, "vote": "buy" if v > 0 else "sell" if v < 0 else "neutral", "why": yes if v > 0 else no if v < 0 else flat}
    votes = [
        vt("SMA", "200", f"price {_n(price)} vs {_n(s200)}", 1 if up else -1, "Price is above its 200-day average: the long-term trend is up.",
           "Price is below its 200-day average: the long-term trend is down."),
        vt("SMA", "50 vs 200", f"{_n(s50)} vs {_n(s200)}", 1 if s50 > s200 else -1, "The 50-day average is above the 200-day: the uptrend is established.",
           "The 50-day average is below the 200-day: no established uptrend."),
        vt("SMA", "20", f"price {_n(price)} vs {_n(s20)}", 1 if price > s20 else -1, "Price is above its 20-day average: the last few weeks point up.",
           "Price is below its 20-day average: the last few weeks point down."),
        vt("RSI", "14", f"{r:.0f}", 1 if 50 <= r <= 70 else -1 if 30 <= r < 50 else 0, "Between 50 and 70: buyers have the momentum and it is not overheated.",
           "Between 30 and 50: sellers have the momentum.", "Above 70: overheated, too late to buy and too early to sell." if r > 70 else "Below 30: sold off hard, a bounce is as likely as a further fall."),
        vt("MACD", "12, 26, 9", f"histogram {m:+.2f}", 1 if m > 0 else -1, "MACD is above its signal line: momentum is rising.", "MACD is below its signal line: momentum is falling."),
        vt("ADX", "14", f"{ax:.0f} (+DI {pdi:.0f}, -DI {mdi:.0f})", 0 if ax < 20 else 1 if pdi > mdi else -1, "Above 20 with +DI on top: a real trend, pointing up.",
           "Above 20 with -DI on top: a real trend, pointing down.", "Below 20: the stock is moving sideways, so this indicator does not take a side."),
        vt("Supertrend", "10, 3", f"{'up' if st_dir > 0 else 'down'}, line {_n(st_line)}" if st_line else "n/a", st_dir if st_line else 0,
           "The line is below the price (green): trend up.", "The line is above the price (red): trend down.", "Not enough data."),
    ]
    nb, ns = sum(x["vote"] == "buy" for x in votes), sum(x["vote"] == "sell" for x in votes)
    names = lambda kind: ", ".join(f"{x['ind']} {x['setting']}" for x in votes if x["vote"] == kind)
    tally = f"{nb} of {len(votes)} indicators point up, {ns} down, {len(votes) - nb - ns} neutral"
    if nb - ns >= VERDICT_NET and up and stretch <= STRETCHED_ATR:
        v_sig, v_text = "BUY", (f"BUY: {tally}. The trend and the momentum agree, and the price is not stretched ({stretch:+.1f} ATR from its 20-day average)."
                                + (f" Against it: {names('sell')}." if ns else ""))
        change = f"It drops to HOLD if the lead shrinks below {VERDICT_NET} indicators or the price closes below its 200-day average ({_n(s200)})."
    elif nb - ns >= VERDICT_NET and up:
        v_sig, v_text = "HOLD", (f"HOLD: {tally}, so the direction is up, but the price is already {stretch:.1f} ATR above its 20-day average ({_n(s20)}). "
                                 "Buying this far above the average usually means buying just before a dip.")
        change = f"It becomes BUY when the price comes back within {STRETCHED_ATR:g} ATR of the 20-day average, at or below about {_n(s20 + STRETCHED_ATR * atr_now)}."
    elif nb - ns >= VERDICT_NET:
        v_sig, v_text = "HOLD", f"HOLD: {tally}, but the price is still below its 200-day average ({_n(s200)}). A bounce inside a downtrend is not a buy."
        change = f"It becomes BUY on a close above the 200-day average ({_n(s200)}) with the lead intact."
    elif ns - nb >= VERDICT_NET:
        v_sig, v_text = "SELL", f"SELL: {tally}. Pointing down: {names('sell')}." + (f" Still pointing up: {names('buy')}." if nb else "")
        change = f"It returns to HOLD when fewer than {VERDICT_NET} more indicators point down than up."
    else:
        v_sig, v_text = "HOLD", (f"HOLD: {tally}. Neither side leads by the {VERDICT_NET} indicators a Buy or a Sell needs, so there is no edge in acting today."
                                 + (f" Pointing up: {names('buy')}." if nb else "") + (f" Pointing down: {names('sell')}." if ns else ""))
        change = (f"It becomes BUY when {VERDICT_NET - (nb - ns)} more of the indicators turn up" + ("" if up else f" and the price closes above its 200-day average ({_n(s200)})")
                  + f", and SELL when {VERDICT_NET - (ns - nb)} more turn down.")
    verdict = {"signal": v_sig, "buy": nb, "sell": ns, "neutral": len(votes) - nb - ns, "of": len(votes), "votes": votes, "summary": v_text, "change": change,
               "rule": f"Each of the {len(votes)} indicators votes buy, sell or neutral on the latest daily candle. BUY needs {VERDICT_NET} more buys than sells, the price above its "
                       f"200-day average and no more than {STRETCHED_ATR:g} ATR above its 20-day average. SELL needs {VERDICT_NET} more sells than buys. Anything else is HOLD."}

    # ---- the two things a reader can decide to do, each with its levels and the reasoning
    live0 = live[0] if live else None
    rr_b, hold_b = (live0["rr"], live0["hold"]) if live0 else (MARKET_RR, MARKET_HOLD)
    bp = swing.plan(price, atr_now, rr_b)
    if not bp:
        buy = {"available": False, "summary": "The stock's daily range is too large to place a sensible stop-loss, so there is no buy plan."}
    else:
        if live0 and v_sig == "BUY":
            b_text = f"The indicators say BUY and the {live0['name'].lower()} setup completed on the latest candle, so the verdict and a tested setup agree. Buy at the next open."
        elif live0:
            b_text = (f"The {live0['name'].lower()} setup completed on the latest candle, but the indicators as a group say {v_sig}. "
                      "Treat it as a short trade with a fixed exit, and consider a smaller size.")
        elif v_sig == "BUY":
            b_text = ("The indicators say BUY. No Swing lab setup has triggered, so this is a plain trend entry at the current price with the standard stop and target. "
                      "It has the trend behind it but not a tested trigger.")
        elif v_sig == "HOLD":
            b_text = "The indicators say HOLD, so buying today is ahead of the evidence. These are the levels if you buy anyway; waiting for the verdict to turn BUY is the stronger choice."
        else:
            b_text = ("The indicators say SELL: buying here is buying against the trend, and the stop-loss is likely to be hit. "
                      "These are the levels if you still want to; the stronger choice is not to buy.")
        steps = [f"Buy at the next open, near {_n(bp['entry'])}. Skip it if the stock opens above the target or below the stop-loss.",
                 f"Place the stop-loss at {_n(bp['stop'])} ({_p(bp['stop'] / price - 1)}) when you buy. It is {swing.STOP_ATR:g}x ATR ({_n(atr_now)}, the typical daily move) below the entry, so normal swings do not hit it.",
                 f"Sell at the target {_n(bp['target'])} ({_p(bp['target'] / price - 1)}): {rr_b:g} times what you risk.",
                 f"If it reaches neither after {hold_b} trading days, sell at the close. If the stock opens away from {_n(bp['entry'])}, move stop and target by the same amount."]
        if sup and bp["stop"] > sup["price"]:
            steps.append(f"Support is at {_n(sup['price'])}, below the stop: the price may dip to it and stop you out first. A stop just under that support with fewer shares is the alternative.")
        r0 = next((x["price"] for x in lv["resistance"] if bp["entry"] * 1.005 < x["price"] < bp["target"]), None)
        if r0:
            steps.append(f"Resistance near {_n(r0)} sits before the target: expect a pause there.")
        better = None if live0 or not primary else f"A tested entry to wait for instead ({primary['name'].lower()}): {primary['trigger']}"
        buy = {"available": True, "basis": live0["name"] if live0 else "Trend entry at the current price", "agrees": v_sig == "BUY", "entry": bp["entry"], "stop": bp["stop"],
               "target": bp["target"], "stop_pct": bp["stop"] / price - 1, "target_pct": bp["target"] / price - 1, "rr": rr_b, "hold": hold_b,
               "summary": b_text, "steps": steps, "better": better}
    res0 = lv["resistance"][0]["price"] if lv["resistance"] else None
    if v_sig == "SELL" or holder["level"] == "exit":
        s_text = ((f"The indicators say SELL ({ns} of {len(votes)} point down). " if v_sig == "SELL" else f"The indicators say {v_sig}, but an exit rule has fired. ")
                  + holder["text"] if holder["level"] == "exit" else f"The indicators say SELL ({ns} of {len(votes)} point down), although the price is still above the trailing stop. "
                    "For a swing trade, selling now is the cautious choice; the trailing stop is the latest exit.")
        sell = {"action": "now", "agrees": v_sig == "SELL", "exit": price, "stop": trail if price >= trail else None, "floor": s200 if up else None, "summary": s_text,
                "steps": [f"Sell at the next open, near {_n(price)}.",
                          "Do not wait for the price to come back to what you paid: the market does not know your cost.",
                          "A long-term holding bought for the business is a different decision: read the long-term signal on the stock page before selling that."]}
    else:
        s_text = (f"The indicators say {v_sig}, so nothing forces a sale today. If you own it, the plan is to hold and let these levels decide; "
                  "if you want out anyway, sell into strength near resistance instead of at any price.")
        sell = {"action": "hold", "agrees": False, "exit": res0, "stop": trail, "floor": s200, "summary": s_text,
                "steps": [(f"Take profit near {_n(res0)} ({_p(res0 / price - 1)}), the nearest resistance, where sellers have turned the price before." if res0 else
                           "There is no resistance above the price from the past year, so there is no natural profit target: let the trailing stop take you out."),
                          f"Sell on a close below the trailing stop at {_n(trail)} ({_p(trail / price - 1)}): {how}. Raise it as the stock rises, never lower it.",
                          f"Sell whatever else says on a close below the 200-day average ({_n(s200)}): that ends the uptrend.",
                          "Earlier warnings that say tighten up, not sell: Supertrend turning red, or MACD crossing below its signal line."]}

    sigs = {k: v.get("signal") for k, v in (signals or {}).items() if isinstance(v, dict)}
    buys = [k for k in ("long", "medium", "short") if sigs.get(k) == "BUY"]
    if buys:
        call = (f"Buy signal on the {', '.join(buys)}-term view. " +
                ("A setup is active, so there is an entry now: the levels are below." if live else
                 f"{met} of {of} entry conditions are met, but no setup has triggered yet: the Buy signal says the picture is favourable, the trigger says when to act." if up else
                 "But the price is below its 200-day average, so there is no swing entry: wait for it to get back above."))
    else:
        call = ("No Buy signal on any horizon. " + ("A setup is active: treat it as a short trade with a fixed exit." if live else f"{met} of {of} entry conditions are met."))

    # ---- remarks: what the readings mean for a trade, in order of importance
    rem = []
    if market and market.get("ok") is False:
        rem.append(("neg", market["text"]))
    days = None
    try:
        days = (date.fromisoformat(next_earnings[:10]) - df.index[-1].date()).days if next_earnings else None
    except ValueError:
        pass
    if days is not None and 0 <= days <= EARNINGS_DAYS:
        rem.append(("neg", f"Results are due on {next_earnings[:10]}, inside a swing trade's holding period. Prices can gap on results and a stop-loss does not protect "
                           "against a gap: trade smaller, or wait until the numbers are out."))
    if lv["support"]:
        s0 = lv["support"][0]
        rem.append(("neu", f"Nearest support {_n(s0['price'])} ({_p(s0['price'] / price - 1)}), made by {s0['touches']} turning point{'s' if s0['touches'] > 1 else ''} in the past year. "
                           + ("The planned stop sits below it, which is where a stop belongs." if primary and "stop" in primary and primary["stop"] < s0["price"] < primary["entry"]
                              else "")))
    if lv["resistance"]:
        r0 = lv["resistance"][0]
        rem.append(("neu", f"Nearest resistance {_n(r0['price'])} ({_p(r0['price'] / price - 1)}), {r0['touches']} turning point{'s' if r0['touches'] > 1 else ''}."))
    elif up:
        rem.append(("pos", "No earlier swing high above the price in the past year: few buyers from that time are waiting to sell at break-even."))
    if ax < 20 and up:
        rem.append(("neu", f"ADX {ax:.0f} says the stock is moving sideways. Pullback and oversold setups suit that better than breakouts."))
    if vol_x is not None and vol_x >= 1.5 and c[-1] < c[-2]:
        rem.append(("neg", f"The last candle fell on {vol_x:.1f}x normal volume: distribution. Give it a few days before trusting a bounce."))
    if atr_now / price > 0.04:
        rem.append(("neg", f"Daily range is {_p(atr_now / price, False)} of the price, so the stop is {_p(swing.STOP_ATR * atr_now / price, False)} away. Let the position size, not a tighter stop, absorb that."))
    lt = (signals or {}).get("long", {}).get("signal")
    if lt == "SELL" and up:
        rem.append(("neg", "The long-term signal on this page is SELL: treat anything here as a short trade with a fixed exit, not a reason to own the business."))
    elif lt == "BUY" and up:
        rem.append(("pos", "The long-term signal is BUY as well, so a trade that works can be held with the trailing stop instead of sold at the target."))
    if primary and "entry" in primary:
        rem.append(("neu", f"Exit rules for {primary['name'].lower()}: stop-loss {swing.STOP_ATR:g}x ATR below entry, target {primary['rr']:g}x that risk above it, or sell at the close after "
                           f"{primary['hold']} trading days, whichever comes first. If the stock opens far from the planned entry, move stop and target by the same amount; "
                           "skip the trade if it opens above the target or below the stop."))

    return {"available": True, "as_of": df.index[-1].strftime("%Y-%m-%d"), "price": price, "atr": atr_now, "trend": trend,
            "sma20": s20, "sma50": s50, "sma200": s200, "stance": stance, "scenarios": sc, "primary": primary["key"] if primary else None,
            "holder": holder, "indicators": ind, "guide": guide, "signals": sigs, "call": call, "remarks": rem, "levels": lv, "verdict": verdict, "trades": {"buy": buy, "sell": sell}, "stop_atr": swing.STOP_ATR, "costs": swing.costs()["text"]}


def sized(plan: dict, capital: float, risk: float) -> dict:
    """Copy of the plan with a position size on every scenario that has levels."""
    if not plan.get("available"):
        return plan
    buy = plan["trades"]["buy"]
    if buy.get("available"):
        buy = {**buy, "size": swing.position_size(capital, risk, buy["entry"], buy["stop"])}
    return {**plan, "capital": capital, "risk": risk, "max_weight": swing.MAX_WEIGHT, "trades": {**plan["trades"], "buy": buy},
            "scenarios": [{**s, "size": swing.position_size(capital, risk, s["entry"], s["stop"])} if "entry" in s else s for s in plan["scenarios"]]}
