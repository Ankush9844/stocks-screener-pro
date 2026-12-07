import numpy as np, pandas as pd
from fastapi.testclient import TestClient
from app import plan, swing
from app.main import app

c = TestClient(app)


def frame(close, volume=1e6, spread=0.01):
    close = np.asarray(close, float)
    idx = pd.bdate_range("2020-01-01", periods=len(close))
    return pd.DataFrame({"Open": close, "High": close * (1 + spread), "Low": close * (1 - spread), "Close": close, "Volume": volume}, index=idx)


def wavy(n=400, drift=0.001, seed=3):
    r = np.random.default_rng(seed)
    return 100 * np.exp(np.cumsum(drift + 0.012 * r.standard_normal(n)))


def by_key(p):
    return {s["key"]: s for s in p["scenarios"]}


def test_short_history_has_no_plan():
    p = plan.build(frame(wavy(100)))
    assert p["available"] is False and "year" in p["reason"]
    assert plan.sized(p, 500000, 1) == p


def test_downtrend_stands_aside_with_no_levels():
    p = plan.build(frame(wavy(400, drift=-0.003)))
    assert p["trend"] == "down" and p["stance"]["level"] == "avoid" and p["primary"] is None
    assert all(s["status"] == "off" and "entry" not in s for s in p["scenarios"])
    assert p["holder"]["level"] == "exit"


def test_uptrend_levels_follow_the_swing_lab_rules():
    df = frame(wavy(400, drift=0.002))
    p = plan.build(df)
    assert p["trend"] == "up" and p["stance"]["level"] in ("go", "watch", "wait")
    s = by_key(p)
    b = s["breakout"]
    assert b["status"] in ("waiting", "active") and b["stop"] < b["entry"] < b["target"]
    assert np.isclose(b["entry"] - b["stop"], swing.STOP_ATR * p["atr"])                       # stop is 2 x ATR below entry
    assert np.isclose(b["target"] - b["entry"], swing.STRATEGIES["breakout"]["rr"] * (b["entry"] - b["stop"]))
    if b["status"] == "waiting":
        assert np.isclose(b["entry"], df["High"].iloc[-50:].max()) and b["entry"] >= p["price"]  # trigger = the 50-day high
    assert p["primary"] in s and "entry" in s[p["primary"]]
    assert p["holder"]["trail"] < df["High"].iloc[-22:].max()
    assert {i["name"] for i in p["indicators"]} >= {"RSI (14)", "ADX (14)", "Supertrend (10, 3)", "ATR (14)"}
    assert all(t in ("pos", "neg", "neu") for t, _ in p["remarks"]) and all(i["tone"] in ("pos", "neg", "neu") for i in p["indicators"])


def test_active_setup_matches_the_swing_scan():
    base = np.r_[np.linspace(100, 140, 260), np.full(20, 140.0)]      # steady rise, then flat: the 50-day high is 140 * 1.01
    df = frame(np.r_[base, 146.0], volume=np.r_[np.full(len(base), 1e6), 5e6])   # last day: new high on 5x volume
    found = {x["strategy"]: x for x in swing.scan(df)}
    assert "breakout" in found
    p = plan.build(df)
    b = by_key(p)["breakout"]
    assert b["status"] == "active" and p["stance"]["level"] == "go" and p["primary"] == "breakout"
    assert all(np.isclose(b[k], found["breakout"][k]) for k in ("entry", "stop", "target"))
    sized = plan.sized(p, 500000, 1)
    assert by_key(sized)["breakout"]["size"] == swing.position_size(500000, 1, b["entry"], b["stop"])
    assert "size" not in b                                                        # the cached plan itself is not changed


def test_key_levels_merge_nearby_turning_points():
    x = np.arange(300)
    close = 100 + 10 * np.sin(x * 2 * np.pi / 40)             # tops near 110, bottoms near 90, again and again
    df = frame(close, spread=0.0)
    lv = plan.key_levels(df["High"].to_numpy(), df["Low"].to_numpy(), 100.0, 1.0)
    assert len(lv["resistance"]) == 1 and abs(lv["resistance"][0]["price"] - 110) < 0.5 and lv["resistance"][0]["touches"] >= 5
    assert len(lv["support"]) == 1 and abs(lv["support"][0]["price"] - 90) < 0.5


def test_results_date_and_weak_market_are_flagged():
    df = frame(wavy(400, drift=0.002))
    soon = (df.index[-1] + pd.Timedelta(days=7)).strftime("%Y-%m-%d")
    p = plan.build(df, market={"ok": False, "text": "Nifty 50 is 4.0% below its 200-day average."}, signals={"long": {"signal": "SELL"}}, next_earnings=soon)
    text = " ".join(t for _, t in p["remarks"])
    assert "Nifty 50 is 4.0% below" in text and soon in text and "long-term signal on this page is SELL" in text
    far = plan.build(df, next_earnings=(df.index[-1] + pd.Timedelta(days=90)).strftime("%Y-%m-%d"))
    assert "Results are due" not in " ".join(t for _, t in far["remarks"])


def test_guide_names_indicator_setting_and_number():
    df = frame(wavy(400, drift=0.002))
    p = plan.build(df, signals={"medium": {"signal": "BUY"}, "long": {"signal": "HOLD"}})
    g = p["guide"]
    assert all(x["state"] in ("ok", "no", "warn", "info") and x["ind"] and x["rule"] for k in ("entry", "stop", "exit") for x in g[k])
    assert g["of"] == len(g["entry"]) - 1 and 0 <= g["met"] <= g["of"]            # volume is advice, not a pass/fail condition
    primary = by_key(p)[p["primary"]]
    assert f"{primary['stop']:,.2f}" in g["stop"][0]["rule"] and g["exit"][0]["now"] == f"{primary['target']:,.2f}"   # same numbers as the plan
    assert {x["k"] for x in g["chart"]} >= {"sma", "supertrend", "rsi", "macd", "adx"}
    assert p["signals"] == {"medium": "BUY", "long": "HOLD"} and p["call"].startswith("Buy signal on the medium-term view")
    down = plan.build(frame(wavy(400, drift=-0.003)))
    assert down["guide"]["entry"][0]["state"] == "no" and down["call"].startswith("No Buy signal")
    assert any(x["state"] == "warn" for x in down["guide"]["exit"])


def test_plan_endpoint_sizes_per_request():
    a = c.get("/api/plan/TCS?capital=500000&risk=1").json()
    assert a["available"] and a["symbol"] == "TCS.NS" and a["mode"] == "demo" and a["stance"]["label"]
    b = c.get("/api/plan/TCS?capital=100000&risk=0.5").json()
    assert (b["capital"], b["risk"]) == (100000, 0.5) and a["price"] == b["price"]
    for x, y in zip(a["scenarios"], b["scenarios"]):
        if "entry" in x:
            assert x["entry"] == y["entry"] and y["size"]["value"] <= 0.2 * 100000 + 1e-6 and y["size"]["risk"] <= 500 + 1e-6
            assert y["size"]["qty"] <= x["size"]["qty"]
    assert c.get("/api/plan/TCS?risk=9").status_code == 422
    assert c.get("/api/plan/%5ENSEI").json()["available"]          # an index has no fundamentals; the plan still works


def test_verdict_counts_votes_and_follows_the_trend():
    up, down = plan.build(frame(wavy(400, drift=0.002))), plan.build(frame(wavy(400, drift=-0.003)))
    for p in (up, down):
        v = p["verdict"]
        assert v["of"] == len(v["votes"]) == 7 and v["buy"] + v["sell"] + v["neutral"] == 7
        assert v["signal"] in ("BUY", "SELL", "HOLD") and v["summary"].startswith(v["signal"]) and v["change"]
        assert all(x["vote"] in ("buy", "sell", "neutral") and x["why"] for x in v["votes"])
        if v["signal"] == "BUY":
            assert v["buy"] - v["sell"] >= plan.VERDICT_NET
        if v["signal"] == "SELL":
            assert v["sell"] - v["buy"] >= plan.VERDICT_NET
    assert down["verdict"]["signal"] != "BUY" and down["verdict"]["sell"] > down["verdict"]["buy"]
    assert up["verdict"]["signal"] != "SELL"


def test_buy_and_sell_plans_carry_levels_and_reasons():
    up, down = plan.build(frame(wavy(400, drift=0.002))), plan.build(frame(wavy(400, drift=-0.003)))
    b = up["trades"]["buy"]
    assert b["available"] and b["stop"] < b["entry"] == up["price"] < b["target"]
    assert abs((b["entry"] - b["stop"]) - swing.STOP_ATR * up["atr"]) < 1e-6
    assert abs((b["target"] - b["entry"]) - b["rr"] * (b["entry"] - b["stop"])) < 1e-6
    assert b["summary"] and len(b["steps"]) >= 4 and b["agrees"] == (up["verdict"]["signal"] == "BUY")
    assert plan.sized(up, 500000, 1)["trades"]["buy"]["size"]["qty"] > 0
    # a downtrend still gives levels to someone who insists on buying, and tells a holder to sell now
    assert down["trades"]["buy"]["available"] and down["trades"]["buy"]["agrees"] is False
    s = down["trades"]["sell"]
    assert s["action"] == "now" and s["exit"] == down["price"] and s["summary"] and s["steps"]
    if up["holder"]["level"] == "hold" and up["verdict"]["signal"] != "SELL":
        s = up["trades"]["sell"]
        assert s["action"] == "hold" and s["stop"] == up["holder"]["trail"] < up["price"]
