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
            "holder": holder, "indicators": ind, "guide": guide, "signals": sigs, "call": call, "remarks": rem, "levels": lv, "stop_atr": swing.STOP_ATR, "costs": swing.costs()["text"]}


def sized(plan: dict, capital: float, risk: float) -> dict:
    """Copy of the plan with a position size on every scenario that has levels."""
    if not plan.get("available"):
        return plan
    return {**plan, "capital": capital, "risk": risk, "max_weight": swing.MAX_WEIGHT,
            "scenarios": [{**s, "size": swing.position_size(capital, risk, s["entry"], s["stop"])} if "entry" in s else s for s in plan["scenarios"]]}
