import math, time
import numpy as np, pandas as pd
from fastapi.testclient import TestClient
from app import data, swing
from app.main import app

c = TestClient(app)


def poll(path, timeout=120):
    t0 = time.time()
    while True:
        d = c.get(path).json()
        if not d["progress"]["running"]:
            return d
        assert time.time() - t0 < timeout, "swing job did not finish"
        time.sleep(0.2)


def frame(close, open_=None, high=None, low=None, volume=1e6):
    close = np.asarray(close, float)
    idx = pd.bdate_range("2020-01-01", periods=len(close))
    pick = lambda x: close if x is None else np.asarray(x, float)
    return pd.DataFrame({"Open": pick(open_), "High": pick(high), "Low": pick(low), "Close": close, "Volume": volume}, index=idx)


def arrays(o, h, l, c_, atr=1.0):
    f = lambda x: np.asarray(x, float)
    return {"o": f(o), "h": f(h), "l": f(l), "c": f(c_), "atr": np.full(len(o), atr)}


def test_position_size_risk_and_cap():
    s = swing.position_size(500000, 1, 100, 95)           # Rs 5,000 at risk / Rs 5 a share = 1,000 shares = exactly the 20% cap
    assert s["qty"] == 1000 and s["risk"] == 5000 and not s["capped"]
    s = swing.position_size(500000, 1, 100, 99)           # tight stop: risk alone would buy 5,000 shares (100% of capital)
    assert s["qty"] == 1000 and s["capped"] and s["value"] <= 0.20 * 500000 and s["risk"] < 5000
    assert swing.position_size(500000, 1, 100, 100)["qty"] == 0 and swing.position_size(0, 1, 100, 95)["qty"] == 0
    assert swing.position_size(500000, 1, 100, 105)["qty"] == 0


def test_costs_are_charged_on_every_trade():
    assert 0.002 < swing.COST < 0.005
    a = arrays([100] * 6, [100.5] * 6, [99.5] * 6, [100] * 6)      # flat price: exits on time at the entry price
    e, j, ret, r, why = swing._simulate(a, 0, 2.0, 3)
    assert why == "time" and (e, j) == (1, 3) and math.isclose(ret, (1 - swing.COST_SELL) / (1 + swing.COST_BUY) - 1) and ret < 0


def test_entry_is_next_open_and_stop_counts_first():
    # signal on day 0 (close 100); day 1 opens at 110 and its candle spans both the stop (108) and the target (114)
    a = arrays([100, 110, 110], [100, 120, 110], [100, 100, 110], [100, 110, 110])
    e, j, ret, r, why = swing._simulate(a, 0, 2.0, 2)
    assert e == 1 and why == "stop" and ret < 0 and -1.2 < r < -1          # lost one risk unit plus costs, never the target
    hit = arrays([100, 110, 110], [100, 120, 110], [100, 109, 110], [100, 110, 110])   # same day, but the low stays above the stop
    assert swing._simulate(hit, 0, 2.0, 2)[4] == "target"


def test_gap_below_stop_exits_at_the_open():
    a = arrays([100, 100, 90, 90], [100, 100.5, 90, 90], [100, 99.5, 90, 90], [100, 100, 90, 90])
    e, j, ret, r, why = swing._simulate(a, 0, 2.0, 3)
    assert why == "stop" and j == 2 and ret < -0.10                 # filled at 90, not at the 98 stop


def test_unfinished_and_last_day_signals_are_not_trades():
    a = arrays([100] * 4, [100.5] * 4, [99.5] * 4, [100] * 4)
    assert swing._simulate(a, 3, 2.0, 3) is None                    # no next candle to enter on
    assert swing._simulate(a, 2, 2.0, 3) is None                    # would still be open at the end of the data


def test_signals_do_not_look_ahead():
    df = data._demo_history("TCS.NS", 5)
    full = swing.signals(swing._arrays(df))
    cut = swing.signals(swing._arrays(df.iloc[:-40]))
    for k in swing.STRATEGIES:
        assert (full[k][:-40] == cut[k]).all()                      # later candles never change an earlier signal


def test_breakout_scan_levels():
    n = 300
    close = np.r_[np.linspace(100, 130, n - 1), 140.0]              # steady climb, then a jump to a new high
    df = frame(close, open_=np.r_[close[0], close[:-1]], high=close * 1.005, low=np.r_[close[0], close[:-1]] * 0.995,
               volume=np.r_[np.full(n - 1, 1e6), 3e6])
    s = [x for x in swing.scan(df) if x["strategy"] == "breakout"]
    assert len(s) == 1
    s = s[0]
    assert s["entry"] == 140 and math.isclose(s["entry"] - s["stop"], 2 * s["atr"]) and math.isclose(s["target"] - s["entry"], 2 * (s["entry"] - s["stop"]))
    quiet = df.copy(); quiet.iloc[-1, quiet.columns.get_loc("Volume")] = 1e6
    assert not [x for x in swing.scan(quiet) if x["strategy"] == "breakout"]       # no volume, no breakout
    assert swing.scan(df.iloc[:100]) == []                           # too little history for the 200-day average


def test_market_check_warns_below_200_day_average():
    idx = pd.bdate_range("2023-01-02", periods=300)
    down = pd.DataFrame({"Close": np.linspace(200, 100, 300)}, index=idx)
    up = pd.DataFrame({"Close": np.linspace(100, 200, 300)}, index=idx)
    assert swing.market(down)["ok"] is False and "weak phase" in swing.market(down)["text"]
    assert swing.market(up)["ok"] is True
    assert c.get("/api/swing/market").json()["ok"] in (True, False)


def test_scan_endpoint_sizes_every_setup():
    d = poll("/api/swing/scan?group=All&capital=200000&risk=1")
    assert d["scanned"] == 12 and d["group"] == "All" and "Nifty 50" in d["groups"] and set(d["strategies"]) == set(swing.STRATEGIES)
    for s in d["setups"]:
        assert s["stop"] < s["entry"] < s["target"] and s["strategy"] in swing.STRATEGIES
        assert s["size"]["value"] <= 0.20 * 200000 + 1e-6 and s["size"]["risk"] <= 2000 + 1e-6
    again = c.get("/api/swing/scan?group=All&capital=400000&risk=0.5").json()        # same cached scan, new sizing
    assert not again["progress"]["running"] and len(again["setups"]) == len(d["setups"]) and again["capital"] == 400000
    assert c.get("/api/swing/scan?group=nope").json()["group"] == "Nifty 50"         # unknown group falls back to the first one
    assert c.get("/api/screener").status_code == 200                                 # the scan did not disturb the screener


def random_walks(drift=0.0):
    rng = np.random.default_rng(3)
    out = {}
    for k in range(10):
        close = 100 * np.exp(np.cumsum(rng.normal(drift, 0.012, 2400)))
        prev = np.r_[close[0], close[:-1]]
        out[f"R{k}"] = frame(close, open_=prev, high=np.maximum(close, prev) * 1.003, low=np.minimum(close, prev) * 0.997,
                             volume=rng.uniform(5e5, 5e6, 2400))
    return out


def test_time_machine_finds_no_edge_in_random_prices():
    # Coin-flip prices have nothing to exploit: the tool must not invent an edge.
    res = swing.summarize({s: swing.backtest_stock(df, s) for s, df in random_walks().items()})
    for k, s in res["strategies"].items():
        assert s["verdict"]["level"] in {"few", "none", "weak"}, (k, s["verdict"])


def test_time_machine_endpoint():
    d = poll("/api/swing/timemachine?group=All")
    assert d["stocks"] == 12 and d["caveats"] and d["costs"]["round_trip"] == swing.COST and d["period"]
    for k, s in d["strategies"].items():
        assert s["verdict"]["level"] in {"few", "none", "weak", "some"} and s["verdict"]["text"]
        if s["n"]:
            assert s["n"] == s["older"]["n"] + s["recent"]["n"] == sum(y["n"] for y in s["years"]) == sum(s["exits"].values())
            assert s["baseline"]["n"] > 0 and 0 <= s["win_rate"] <= 1 and s["last_trades"]
            assert s["avg_range"][0] <= s["avg"] <= s["avg_range"][1]
    assert c.get("/api/swing/timemachine?group=All").json()["strategies"] == d["strategies"]   # served from memory, same answer


def test_verdict_rules():
    block = lambda n, avg: {"n": n, "win_rate": .5, "avg": avg}
    base = dict(n=200, avg=.01, edge=.008, avg_range=[.002, .02], edge_range=[.001, .015], older=block(100, .01), recent=block(100, .01))
    assert swing._verdict(base)["level"] == "some"
    assert swing._verdict({**base, "n": 12})["level"] == "few"
    assert swing._verdict({**base, "avg": -.001})["level"] == "none"
    assert swing._verdict({**base, "edge": -.001})["level"] == "none"                 # profitable, but random entries did as well
    assert swing._verdict({**base, "avg_range": [-.001, .02]})["level"] == "weak"
    assert swing._verdict({**base, "edge_range": [-.001, .015]})["level"] == "weak"
    assert swing._verdict({**base, "recent": block(100, -.002)})["level"] == "weak"   # worked once, not lately


def test_time_machine_recognises_a_real_edge():
    # A made-up market where every breakout is followed by a rise: the tool must be able to say "some evidence" when there is one.
    rng = np.random.default_rng(1)
    per = {}
    for k in range(8):
        n = 2000
        r = rng.normal(0, 0.01, n)
        close = 100 * np.exp(np.cumsum(r))
        df = frame(close, open_=np.r_[close[0], close[:-1]], high=close * 1.004, low=close * 0.996, volume=rng.uniform(5e5, 5e6, n))
        sig = swing.signals(swing._arrays(df))["breakout"]
        boost = np.zeros(n)
        for i in np.flatnonzero(sig):
            boost[i + 1:i + 8] += 0.012                              # drift injected only after breakout days
        close = 100 * np.exp(np.cumsum(r + boost))
        df = frame(close, open_=np.r_[close[0], close[:-1]], high=close * 1.004, low=close * 0.996, volume=df["Volume"].to_numpy())
        per[f"S{k}"] = swing.backtest_stock(df, f"S{k}")
    s = swing.summarize(per)["strategies"]["breakout"]
    assert s["n"] >= swing.MIN_TRADES and s["edge"] > 0 and s["verdict"]["level"] == "some", s["verdict"]
