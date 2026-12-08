"use strict";
const $ = (s, el = document) => el.querySelector(s);
const view = $("#view");
let charts = [];
let STATE = { mode: "live", screener: null, sort: { k: "score", dir: -1 }, wl: new Set(), groups: [], poll: null };

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (x, d = 2) => x == null ? "-" : Number(x).toLocaleString("en-IN", { maximumFractionDigits: d, minimumFractionDigits: d });
const pct = (x, d = 1) => x == null ? "-" : (x * 100).toFixed(d) + "%";
const spct = (x, d = 1) => x == null ? "-" : `<span class="${x >= 0 ? "pos" : "neg"}">${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%</span>`;
const cur = sym => /\.(NS|BO)$/.test(sym || "") || (sym || "").startsWith("^") ? "₹" : "$";
const money = (x, c = "₹") => x == null ? "-" : c + Number(x).toLocaleString("en-IN", { maximumFractionDigits: 0 });
const cr = x => x == null ? "-" : Math.abs(x) >= 1e12 ? "₹" + num(x / 1e12, 2) + " L Cr" : "₹" + num(x / 1e7, 0) + " Cr";
const big = (x, ccy = "INR") => x == null ? "-" : ccy === "INR" ? cr(x) : Math.abs(x) >= 1e9 ? ccy + " " + num(x / 1e9, 2) + " B" : ccy + " " + num(x / 1e6, 0) + " M";
const sigBadge = s => `<span class="sig ${s}">${s}</span>`;
const scoreColor = s => s == null ? "var(--muted)" : s >= 65 ? "var(--green)" : s >= 45 ? "var(--amber)" : "var(--red)";
const bar = s => `<div class="bar"><i style="width:${s ?? 0}%;background:${scoreColor(s)}"></i></div>`;

// Signed-in sessions (Supabase) live in HttpOnly cookies. The access token lasts about an hour; when a request comes back
// 401 the session is renewed once and the request repeated. If that fails too, the login screen takes over.
let refreshing = null;
function refreshSession() {   // single flight: a page fires several requests at once and they must share one renewal
  return refreshing ||= fetch("/api/auth/refresh", { method: "POST" }).then(r => r.ok, () => false).finally(() => { refreshing = null; });
}
const post = body => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function api(path, opts, retried) {
  const r = await fetch(path, opts);
  if (r.status === 401 && STATE.auth && !path.startsWith("/api/auth/")) {
    if (!retried && await refreshSession()) return api(path, opts, true);
    if (STATE.user) loginView("Your session has ended. Sign in again.");
    throw Object.assign(new Error("Sign in to continue."), { auth: true });
  }
  if (!r.ok) { let m = r.statusText; try { m = (await r.json()).detail || m; } catch (e) {} throw new Error(m); }
  return r.json();
}
const spin = msg => view.innerHTML = `<div class="spin">${esc(msg || "Loading…")}</div>`;
const fail = e => { if (e.auth) return;   // the login screen is already showing
  view.innerHTML = `<div class="card"><h3>Something went wrong</h3><p class="neg">${esc(e.message)}</p></div>`; };
function killCharts() { charts.forEach(c => c.destroy()); charts = []; if (STATE.lwc) { STATE.lwc.remove(); STATE.lwc = STATE.onTheme = null; } }
function chart(el, cfg) { const c = new Chart(el, cfg); charts.push(c); return c; }
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();   // current theme colour
// Chart options are built per chart (not shared) so each one reads the colours of the theme active when it is drawn.
const baseOpts = () => ({ responsive: true, maintainAspectRatio: false, interaction: { mode: "index", intersect: false }, animation: false,
  plugins: { legend: { labels: { color: css("--muted"), boxWidth: 12 } } },
  scales: { x: { ticks: { color: css("--muted"), maxTicksLimit: 8 }, grid: { color: css("--grid") } }, y: { ticks: { color: css("--muted") }, grid: { color: css("--grid") } } } });

// ---------------------------------------------------------------- theme
function applyTheme(t, save = true) {
  document.documentElement.dataset.theme = t;
  if (save) localStorage.setItem("theme", t);
  $("#theme").textContent = t === "dark" ? "☀ Light" : "☾ Dark";
  const muted = css("--muted"), grid = css("--grid");
  charts.forEach(c => {   // recolour live charts in place instead of re-rendering the page
    Object.values(c.options.scales || {}).forEach(sc => { if (sc.ticks) sc.ticks.color = muted; if (sc.grid) sc.grid.color = grid; });
    if (c.options.plugins?.legend?.labels) c.options.plugins.legend.labels.color = muted;
    c.data.datasets.forEach(d => { if (d.themed) d.borderColor = css(d.themed); if (d.themedBg) d.backgroundColor = css(d.themedBg); });
    c.update("none");
  });
  if (STATE.onTheme) STATE.onTheme();   // the chart workspace redraws itself in the new colours
}
$("#theme").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
matchMedia("(prefers-color-scheme: light)").addEventListener("change", e => { if (!localStorage.getItem("theme")) applyTheme(e.matches ? "light" : "dark", false); });
applyTheme(document.documentElement.dataset.theme || "dark", false);

// ---------------------------------------------------------------- shell
async function init() {
  const s = await api("/api/status");
  STATE.mode = s.mode; STATE.groups = s.groups || [];
  const m = $("#mode"); m.textContent = s.mode === "live" ? "LIVE DATA" : "DEMO DATA"; m.className = "badge " + s.mode;
  if (s.mode === "demo") {
    const b = $("#banner"); b.classList.remove("hidden");
    b.textContent = "Demo mode: all prices and fundamentals are synthetic (" + s.reason + "). Do not make real decisions from them. Run the app on a computer with internet to get live data.";
  }
  STATE.serverless = !!s.serverless; STATE.auth = !!s.auth;
  if (s.ephemeral && !s.auth) {   // with accounts on, the watchlist and journal are in Supabase and survive
    const b = $("#banner"); b.classList.remove("hidden");
    b.textContent = (b.textContent ? b.textContent + " " : "") + "This host has no permanent disk: the watchlist, portfolio journal and data cache are kept only while the server instance is warm and can vanish. Export anything you want to keep.";
  }
  window.addEventListener("hashchange", route);
  if (STATE.auth) {
    const link = await fromEmailLink();
    STATE.user = await currentUser();
    if (!STATE.user) return loginView(link?.error);
    if (link?.type === "recovery") return passwordView();
  }
  enter();
}
// Load what belongs to whoever is using the app (the signed-in user, or everyone when accounts are off) and show the page.
async function enter() {
  shell();
  STATE.wl = new Set();
  try { (await api("/api/watchlist")).forEach(r => STATE.wl.add(r.symbol)); } catch (e) { if (e.auth) return; }
  route();
}
function shell() {
  const anon = STATE.auth && !STATE.user;
  document.body.classList.toggle("anon", anon);
  $("#who").textContent = STATE.user?.email || ""; $("#who").title = STATE.user?.email || "";
  $("#who").classList.toggle("hidden", !STATE.user); $("#logout").classList.toggle("hidden", !STATE.user);
}
async function currentUser() {
  try {
    let r = await fetch("/api/auth/me");
    if (r.status === 401 && await refreshSession()) r = await fetch("/api/auth/me");
    return r.ok ? (await r.json()).user : null;
  } catch (e) { return null; }
}
// Supabase's emailed links (confirm sign-up, reset password) come back with the session in the address after "#".
// Hand it to the server, which keeps it in cookies, and take it out of the address bar straight away.
async function fromEmailLink() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.get("access_token") && !h.get("error_description")) return null;
  history.replaceState(null, "", location.pathname + location.search);
  if (h.get("error_description")) return { error: h.get("error_description") };
  const r = await fetch("/api/auth/session", post({ access_token: h.get("access_token"), refresh_token: h.get("refresh_token") })).catch(() => null);
  return r?.ok ? { type: h.get("type") } : { error: "That email link is invalid or has expired." };
}
function loginView(msg, mode = "in", email = "") {
  STATE.user = null; STATE.poll = STATE.tmpoll = null; killCharts(); view.onclick = null; shell();
  const [title, action, sub] = { in: ["Sign in", "Sign in", "Your watchlist and portfolio journal are saved to your account."],
    up: ["Create your account", "Create account", "Your watchlist and portfolio journal will be saved to this account."],
    reset: ["Reset your password", "Email me a reset link", "Enter your email and we'll send a link to choose a new password."] }[mode];
  view.innerHTML = `<div class="card auth"><h2>${title}</h2><p class="sub">${sub}</p>
    ${msg ? `<div class="warn">${esc(msg)}</div>` : ""}
    <form id="af"><label>Email<input name="email" type="email" required autocomplete="email" value="${esc(email)}"></label>
      ${mode === "reset" ? "" : `<label>Password<input name="password" type="password" required minlength="6" autocomplete="${mode === "up" ? "new-password" : "current-password"}"></label>`}
      <button class="primary">${action}</button><div id="aerr" class="neg"></div></form>
    <div class="links">${mode === "in" ? `<button class="link" data-m="up">Create an account</button><button class="link" data-m="reset">Forgot password?</button>` : `<button class="link" data-m="in">Back to sign in</button>`}</div></div>`;
  const form = $("#af");
  view.querySelectorAll("[data-m]").forEach(b => b.onclick = () => loginView("", b.dataset.m, form.email.value));
  form.onsubmit = async e => { e.preventDefault(); const btn = form.querySelector("button"); btn.disabled = true; $("#aerr").textContent = "";
    try {
      const r = await api("/api/auth/" + { in: "login", up: "signup", reset: "recover" }[mode], post(Object.fromEntries(new FormData(form))));
      if (mode === "reset") return loginView("If that email has an account, a reset link is on its way. Open it on this device.", "in", form.email.value);
      if (r.confirm) return loginView("Almost there: open the confirmation link we just emailed you, then sign in.", "in", form.email.value);
      STATE.user = r.user; enter();
    } catch (er) { $("#aerr").textContent = er.message; btn.disabled = false; } };
  form[email && mode !== "reset" ? "password" : "email"].focus();
}
function passwordView() {
  shell();
  view.innerHTML = `<div class="card auth"><h2>Choose a new password</h2><p class="sub">Signed in as ${esc(STATE.user.email)}.</p>
    <form id="af"><label>New password<input name="password" type="password" required minlength="6" autocomplete="new-password"></label>
      <button class="primary">Save password</button><div id="aerr" class="neg"></div></form>
    <div class="links"><button class="link" id="skip">Not now</button></div></div>`;
  $("#skip").onclick = enter;
  $("#af").onsubmit = async e => { e.preventDefault(); const btn = e.target.querySelector("button"); btn.disabled = true; $("#aerr").textContent = "";
    try { await api("/api/auth/password", post({ password: e.target.password.value })); enter(); }
    catch (er) { $("#aerr").textContent = er.message; btn.disabled = false; } };
}
$("#logout").onclick = async () => { await fetch("/api/auth/logout", { method: "POST" }).catch(() => {}); loginView(); };
async function route() {
  if (STATE.auth && !STATE.user) return;   // the login screen stays until someone signs in
  killCharts();
  STATE.poll = STATE.tmpoll = null;     // stop any screener polling that belongs to the page we are leaving
  view.onclick = null;   // views attach their own delegated handler; don't let one leak into the next page
  const [, page, arg] = (location.hash || "#/screener").split("/");
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("on", a.getAttribute("href") === "#/" + page));
  try {
    if (page === "stock") await stockView(decodeURIComponent(arg));
    else if (page === "etfs") await etfsView();
    else if (page === "chart") await chartView(arg && decodeURIComponent(arg));
    else if (page === "watchlist") await watchlistView();
    else if (page === "portfolio") await portfolioView();
    else if (page === "backtest") await backtestView();
    else if (page === "ipo") await ipoView();
    else if (page === "swing") await swingView();
    else if (page === "funds") await fundsView();
    else if (page === "learn") learnView();
    else await screenerView();
  } catch (e) { fail(e); }
}

// search box
const q = $("#q"), sg = $("#suggest");
let qt;
q.addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(async () => {
  if (!q.value.trim()) return sg.classList.add("hidden");
  const r = await api("/api/search?q=" + encodeURIComponent(q.value));
  sg.innerHTML = r.map(x => `<div data-s="${esc(x.symbol)}"><b>${esc(x.short || x.symbol)}</b> <span class="muted">${esc(x.name)} · ${esc(x.sector)}</span></div>`).join("");
  sg.classList.remove("hidden");
}, 150); });
sg.addEventListener("click", e => { const d = e.target.closest("[data-s]"); if (d) go(d.dataset.s); });
q.addEventListener("keydown", e => { if (e.key === "Enter" && q.value.trim()) go(q.value.trim()); });
document.addEventListener("click", e => { if (!e.target.closest(".search")) sg.classList.add("hidden"); });
function go(sym) { sg.classList.add("hidden"); q.value = ""; location.hash = "#/stock/" + encodeURIComponent(sym.includes(".") || sym.startsWith("^") || sym.toLowerCase().startsWith("us:") ? sym : sym.toUpperCase()); }

// ---------------------------------------------------------------- screener
// Screeners run as background jobs on the server: poll until the job finishes, showing progress and the best rows so far.
// Returns null if the user navigated away while polling (the caller must then do nothing).
// Options: `el` is where the progress bar is drawn (default: the whole page), `key` names the polling slot so two jobs on
// one page don't cancel each other, `note` replaces the line about what the first run downloads.
async function screen(path, refresh, what, { el = view, key = "poll", note } = {}) {
  const token = STATE[key] = Symbol();
  let d = await api(path + (refresh ? (path.includes("?") ? "&" : "?") + "refresh=true" : ""));
  while (d.progress && d.progress.running) {
    if (STATE[key] !== token) return null;
    const p = d.progress, pc = p.total ? p.done / p.total * 100 : 0, eta = p.done > 3 ? Math.round(p.elapsed / p.done * (p.total - p.done)) : null;
    const done = [...d.rows].filter(r => r.score != null).sort((a, b) => b.score - a.score).slice(0, 12);
    el.innerHTML = `<div class="card"><h3>Analysing ${what}… ${p.done} of ${p.total}</h3><div class="bar" style="height:10px"><i style="width:${pc.toFixed(1)}%;background:var(--accent)"></i></div>
      <p class="note">${p.elapsed}s elapsed${eta != null ? `, roughly ${eta}s to go` : ""}. ${note ?? (STATE.mode === "live" ? "The first run downloads prices, ratios and statements for every stock; later runs come from the cache (prices 6h, fundamentals 24h)." : "")} ${STATE.serverless ? "On this host the job only advances while this page keeps polling, so leave it open." : "You can use other tabs meanwhile: the job keeps running on the server."}</p>
      ${p.error ? `<p class="neg">${esc(p.error)}</p>` : ""}
      ${done.length ? `<p class="note" style="margin-top:10px">Highest scores so far:</p>${done.map(r => `<a class="pill" href="#/stock/${encodeURIComponent(r.symbol)}">${esc(r.symbol.replace(".NS", ""))} · ${num(r.score, 0)}</a>`).join("")}` : ""}</div>`;
    await new Promise(r => setTimeout(r, STATE.serverless ? 300 : 2500));
    if (STATE[key] !== token) return null;
    d = await api(path);
  }
  return d;
}
const PRESETS = {
  "": [() => true, ""],
  quality: [x => x.roe >= .15 && (x.debt_to_equity == null || x.debt_to_equity < 1) && x.earnings_growth > .10 && x.fundamentals_ok !== false, "ROE ≥ 15%, debt/equity < 1, earnings growth > 10%"],
  value: [x => x.upside >= .15 && ["Medium", "High"].includes(x.fv_confidence) && (x.score ?? 0) >= 50, "≥ 15% below fair value (models agree) with score ≥ 50"],
  momentum: [x => x.signals.medium.signal === "BUY" && x.ret_6m > .10, "medium-term BUY and 6-month return > 10%"],
  dividend: [x => x.dividend_yield >= .02 && (x.score ?? 0) >= 50, "dividend yield ≥ 2% with score ≥ 50"],
  cheap52: [x => x.rsi < 40 && x.signals.long.signal !== "SELL" && (x.score ?? 0) >= 55, "RSI < 40 (beaten down) but healthy business (score ≥ 55, no long-term SELL)"],
};
async function screenerView(refresh) {
  if (!STATE.screener || refresh) {
    const d = await screen("/api/screener", refresh, "the Nifty 500");
    if (!d) return;
    STATE.screener = d;
  }
  const d = STATE.screener, rows = d.rows;
  const sectors = [...new Set(rows.map(r => r.sector).filter(Boolean))].sort();
  const industries = [...new Set(rows.map(r => r.industry).filter(Boolean))].sort();
  const groups = STATE.groups.filter(g => rows.some(r => r.group === g)).concat([...new Set(rows.map(r => r.group).filter(g => g && !STATE.groups.includes(g)))]);
  const F = STATE.filters || (STATE.filters = { h: "long", s: "", sec: "", ind: "", grp: "", preset: "", min: 0, pe: "", roe: "", q: "" });
  const cnt = h => ["BUY", "HOLD", "SELL"].map(s => rows.filter(r => r.signals[h].signal === s).length);
  const top = rows.filter(r => r.signals.long.signal === "BUY").sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 5);
  const worst = rows.filter(r => r.signals.long.signal === "SELL").sort((a, b) => (a.score ?? 0) - (b.score ?? 0)).slice(0, 5);
  const changes = d.changes || [], weekAgo = new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10);
  const recent = new Map(changes.filter(c => c.date >= weekAgo).map(c => [c.symbol + ":" + c.horizon, c]));
  const badge = (x, h) => { const c = recent.get(x.symbol + ":" + h); return sigBadge(x.signals[h].signal) + (c ? `<span class="chg" title="Changed from ${c.from} on ${c.date}">●</span>` : ""); };
  const short = s => s.replace(".NS", "");
  view.innerHTML = `
  <h2>Screener</h2><p class="sub">${rows.length} stocks analysed${d.failed.length ? ` (${d.failed.length} without data: ${esc(d.failed.map(short).join(", "))})` : ""} · as of ${esc(d.as_of)}${d.seconds ? ` · run took ${d.seconds}s` : ""}. Click a column to sort, a row to open.</p>
  <div class="grid g3" style="margin-bottom:16px">
    ${[["long", "Long term"], ["medium", "Medium term"], ["short", "Short term"]].map(([h, l]) => { const [b, o, s] = cnt(h); return `<div class="card stat"><div class="l">${l} signals</div><div class="v"><span class="pos">${b} buy</span> · <span style="color:var(--amber)">${o} hold</span> · <span class="neg">${s} sell</span></div></div>`; }).join("")}
  </div>
  <div class="grid g3" style="margin-bottom:16px">
    <div class="card"><h3>Top long-term ideas</h3>${top.length ? top.map(r => `<a class="pill" href="#/stock/${encodeURIComponent(r.symbol)}">${esc(short(r.symbol))} · ${num(r.score, 0)}</a>`).join("") : `<span class="neu">No long-term BUY signals right now.</span>`}<p class="note">Highest health score among stocks with a long-term BUY. Open the stock and read the reasons first.</p></div>
    <div class="card"><h3>Weakest: SELL / avoid</h3>${worst.length ? worst.map(r => `<a class="pill" href="#/stock/${encodeURIComponent(r.symbol)}">${esc(short(r.symbol))} · ${num(r.score, 0)}</a>`).join("") : `<span class="neu">No long-term SELL signals right now.</span>`}<p class="note">Lowest health score among long-term SELL signals. If you hold one, re-read your thesis.</p></div>
    <div class="card"><h3>Signal changes (30 days)</h3>${changes.length ? `<div class="chglist">${changes.slice(0, 8).map(c => `<a class="chgrow" href="#/stock/${encodeURIComponent(c.symbol)}"><span class="muted">${esc(c.date.slice(5))}</span><b>${esc(short(c.symbol))}</b><span class="muted">${esc(c.horizon)}</span>${sigBadge(c.from)}<span class="muted">→</span>${sigBadge(c.to)}</a>`).join("")}</div>${changes.length > 8 ? `<p class="note">${changes.length - 8} more in the table (● marks a change in the last week).</p>` : ""}` : `<span class="neu">None recorded yet. Each screener run is compared with the previous one, so flips like HOLD → BUY show up here over time.</span>`}</div>
  </div>
  <div class="filters">
    <label>Preset screen<select id="fpre"><option value="">None</option><option value="quality">Quality compounders</option><option value="value">Below fair value</option><option value="momentum">Momentum leaders</option><option value="dividend">Dividend payers</option><option value="cheap52">Beaten down but healthy</option></select></label>
    <label>Index group<select id="fgrp"><option value="">All (${rows.length})</option>${groups.map(g => `<option>${esc(g)}</option>`).join("")}</select></label>
    <label>Signal horizon<select id="fh"><option value="long">Long term</option><option value="medium">Medium term</option><option value="short">Short term</option></select></label>
    <label>Signal<select id="fs"><option value="">Any</option><option>BUY</option><option>HOLD</option><option>SELL</option></select></label>
    <label>Sector<select id="fsec"><option value="">All</option>${sectors.map(s => `<option>${esc(s)}</option>`).join("")}</select></label>
    <label>Industry (NSE)<select id="find"><option value="">All</option>${industries.map(s => `<option>${esc(s)}</option>`).join("")}</select></label>
    <label>Min score <input id="fmin" type="number" value="0" min="0" max="100" style="width:80px"></label>
    <label>Max P/E <input id="fpe" type="number" placeholder="any" style="width:80px"></label>
    <label>Min ROE % <input id="froe" type="number" placeholder="any" style="width:80px"></label>
    <label>Find <input id="fq" placeholder="name or symbol" style="width:140px"></label>
    <button id="fref" title="Refetch prices and fundamentals from the source (ignores the cache)">Refresh data</button>
    <button id="fcsv" title="Download the filtered table as CSV">Export CSV</button>
  </div>
  <p class="note" id="fdesc" style="margin:-6px 0 10px"></p>
  <div class="tablewrap"><table><thead><tr id="thead"></tr></thead><tbody id="tbody"></tbody></table></div>`;
  const cols = [["symbol", "Stock"], ["group", "Index"], ["price", "Price"], ["change_1d", "1D"], ["market_cap", "Mkt cap"], ["fair_value", "Fair value"], ["upside", "Upside"], ["pe", "P/E"], ["roe", "ROE"], ["dividend_yield", "Div. yield"], ["score", "Score"], ["sig", "Signal"], ["ret_6m", "6M"], ["rsi", "RSI"]];
  const grpShort = g => ({ "Nifty 50": "N50", "Nifty Next 50": "Next 50", "Midcap 150": "Mid", "Smallcap 250": "Small" }[g] || g || "");
  const ids = { h: "fh", s: "fs", sec: "fsec", ind: "find", grp: "fgrp", preset: "fpre", min: "fmin", pe: "fpe", roe: "froe", q: "fq" };
  Object.entries(ids).forEach(([k, id]) => { $("#" + id).value = F[k]; });
  let shown = rows;
  const draw = () => {
    Object.entries(ids).forEach(([k, id]) => { F[k] = $("#" + id).value; });
    const h = F.h, s = F.s, mn = +F.min || 0, pe = parseFloat(F.pe), roe = parseFloat(F.roe), qq = F.q.trim().toLowerCase(), [pf, pdesc] = PRESETS[F.preset] || PRESETS[""];
    let r = rows.filter(x => (!s || x.signals[h].signal === s) && (!F.sec || x.sector === F.sec) && (!F.ind || x.industry === F.ind) && (!F.grp || x.group === F.grp) && (x.score ?? 0) >= mn &&
      (isNaN(pe) || (x.pe != null && x.pe <= pe)) && (isNaN(roe) || (x.roe != null && x.roe * 100 >= roe)) && pf(x) &&
      (!qq || x.symbol.toLowerCase().includes(qq) || (x.name || "").toLowerCase().includes(qq)));
    const { k, dir } = STATE.sort;
    const val = x => k === "sig" ? x.signals[h].score : k === "symbol" ? x.symbol : x[k];
    r.sort((a, b) => { const A = val(a), B = val(b); if (A == null) return 1; if (B == null) return -1; return (A > B ? 1 : A < B ? -1 : 0) * dir; });
    shown = r;
    $("#fdesc").textContent = `${r.length} of ${rows.length} stocks shown` + (pdesc ? ` · preset: ${pdesc}` : "") + ". Fundamentals missing on Yahoo are rebuilt from the statements where possible; a stock with no ratios at all is scored on price only.";
    $("#thead").innerHTML = cols.map(([k2, l]) => `<th data-k="${k2}">${l}${STATE.sort.k === k2 ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("");
    $("#tbody").innerHTML = r.map(x => `<tr class="click" data-s="${esc(x.symbol)}"><td><b>${esc(x.symbol.replace(".NS", ""))}</b> <span class="muted">${esc(x.name)}</span></td><td class="muted">${esc(grpShort(x.group))}</td>
      <td>${num(x.price)}</td><td>${spct(x.change_1d)}</td><td class="muted">${cr(x.market_cap)}</td><td>${num(x.fair_value, 0)}</td><td>${spct(x.upside, 0)}</td><td>${num(x.pe, 1)}</td><td>${pct(x.roe)}</td><td>${pct(x.dividend_yield)}</td>
      <td style="color:${scoreColor(x.score)}">${num(x.score, 0)}</td><td>${badge(x, h)}</td><td>${spct(x.ret_6m, 0)}</td><td>${num(x.rsi, 0)}</td></tr>`).join("")
      || `<tr><td colspan="14" class="neu">No stocks match these filters.</td></tr>`;
  };
  draw();
  view.querySelectorAll(".filters select,.filters input").forEach(el => el.addEventListener("input", draw));
  $("#fref").onclick = () => screenerView(true);
  $("#fcsv").onclick = () => {
    const hdr = ["symbol", "name", "group", "sector", "industry", "price", "change_1d", "market_cap", "fair_value", "upside", "fv_confidence", "pe", "pb", "roe", "dividend_yield", "debt_to_equity", "revenue_growth", "earnings_growth", "score", "signal_long", "signal_medium", "signal_short", "ret_6m", "ret_1y", "rsi", "trend", "consensus"];
    const q = v => v == null ? "" : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
    const lines = [hdr.join(",")].concat(shown.map(x => [x.symbol, x.name, x.group, x.sector, x.industry, x.price, x.change_1d, x.market_cap, x.fair_value, x.upside, x.fv_confidence, x.pe, x.pb, x.roe, x.dividend_yield, x.debt_to_equity, x.revenue_growth, x.earnings_growth, x.score,
      x.signals.long.signal, x.signals.medium.signal, x.signals.short.signal, x.ret_6m, x.ret_1y, x.rsi, x.trend, x.consensus].map(q).join(",")));
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `stockpro-screener-${d.as_of.slice(0, 10)}.csv`; a.click(); URL.revokeObjectURL(a.href); };
  $("#thead").onclick = e => { const k = e.target.dataset.k; if (!k) return; STATE.sort = { k, dir: STATE.sort.k === k ? -STATE.sort.dir : -1 }; draw(); };
  $("#tbody").onclick = e => { const t = e.target.closest("tr[data-s]"); if (t) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); };
}

// ---------------------------------------------------------------- stock
function priceCharts(a) {
  const draw = n => { const ch = a.chart, from = Math.max(0, ch.dates.length - Math.round(n * ch.dates.length / 504));
    const sl = k => ch[k].slice(from); const labels = ch.dates.slice(from);
    killCharts();
    chart($("#pc"), { type: "line", data: { labels, datasets: [
      { label: "Price", data: sl("c"), borderColor: css("--text"), themed: "--text", borderWidth: 1.6, pointRadius: 0 },
      { label: "50-day", data: sl("s50"), borderColor: "#4c9be8", borderWidth: 1.2, pointRadius: 0 },
      { label: "200-day", data: sl("s200"), borderColor: "#d9a441", borderWidth: 1.2, pointRadius: 0 }] }, options: baseOpts() });
    const ro = baseOpts(); ro.plugins.legend = { display: false }; ro.scales.y.min = 0; ro.scales.y.max = 100;
    chart($("#rc"), { type: "line", data: { labels, datasets: [{ label: "RSI", data: sl("rsi"), borderColor: css("--accent"), themed: "--accent", borderWidth: 1.2, pointRadius: 0 },
      { data: labels.map(() => 70), borderColor: "rgba(229,83,75,.5)", borderDash: [4, 4], pointRadius: 0, borderWidth: 1 },
      { data: labels.map(() => 30), borderColor: "rgba(46,166,107,.5)", borderDash: [4, 4], pointRadius: 0, borderWidth: 1 }] }, options: ro }); };
  draw(504);
  $("#fullc").href = "#/chart/" + encodeURIComponent(a.symbol);
  $("#rng").onclick = e => { const n = e.target.dataset.n; if (!n) return; $("#rng").querySelectorAll("button").forEach(b => b.classList.toggle("on", b === e.target)); draw(+n); };
}
const chartCard = () => `<div class="card" style="margin-top:14px"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px"><h3>Price, 50 &amp; 200-day averages <a class="note" id="fullc" style="color:var(--blue);font-weight:400;margin-left:8px">Open full chart with indicators →</a></h3>
    <div class="tabs" id="rng">${[["6M", 126], ["1Y", 252], ["2Y", 504]].map(([l, n]) => `<button data-n="${n}" class="${n === 504 ? "on" : ""}">${l}</button>`).join("")}</div></div>
    <div class="chartbox"><canvas id="pc"></canvas></div><div class="chartbox sm"><canvas id="rc"></canvas></div></div>`;

function trendBacktest(a) {
  api("/api/backtest/stock/" + encodeURIComponent(a.symbol)).then(b => {
    if (b.error) return $("#bt").textContent = b.error;
    $("#bt").innerHTML = `<p class="note">Rule: own it while price &gt; 200-day average and 50-day &gt; 200-day average; otherwise hold cash. ${b.trades} round trips, invested ${pct(b.time_invested, 0)} of the time, 0.2% cost per trade.</p>
      <table><thead><tr><th></th><th>CAGR</th><th>Max drawdown</th><th>Volatility</th><th>Sharpe</th></tr></thead><tbody>
      ${[["Trend rule", b.strategy], ["Just buy &amp; hold", b.buy_hold], ["Nifty 50", b.nifty]].filter(x => x[1]).map(([l, m]) => `<tr><td>${l}</td><td>${spct(m.cagr)}</td><td class="neg">${pct(m.max_drawdown, 0)}</td><td>${pct(m.volatility, 0)}</td><td>${num(m.sharpe, 2)}</td></tr>`).join("")}</tbody></table>
      <div class="chartbox" style="margin-top:10px"><canvas id="btc"></canvas></div><p class="note">One instrument, one rule, one history: this shows what happened, not what will. Trend rules usually cut drawdowns but can lag in choppy markets.</p>`;
    const s = b.series;
    chart($("#btc"), { type: "line", data: { labels: s.dates, datasets: [{ label: "Trend rule", data: s.strategy, borderColor: css("--accent"), themed: "--accent", pointRadius: 0, borderWidth: 1.6 },
      { label: "Buy & hold", data: s.buy_hold, borderColor: css("--muted"), themed: "--muted", pointRadius: 0, borderWidth: 1.2 }, ...(s.nifty ? [{ label: "Nifty 50", data: s.nifty, borderColor: "#d9a441", pointRadius: 0, borderWidth: 1.2 }] : [])] }, options: baseOpts() });
  }).catch(e => { const el = $("#bt"); if (el) el.textContent = e.message; });
}

// ---------------------------------------------------------------- trade plan
// Indicator readings, remarks and entry / stop-loss / target for one stock, from /api/plan. The levels are the Swing lab
// setups applied to this stock, sized with the same capital and risk-per-trade the Swing lab uses.
const PLAN_SIG = { go: "BUY", watch: "HOLD", wait: "HOLD", avoid: "SELL" };
const planQuery = () => `capital=${+localStorage.getItem("swingCapital") || 500000}&risk=${+localStorage.getItem("swingRisk") || 1}`;
const GMARK = { ok: `<span class="pos" title="Condition met">✓</span>`, no: `<span class="neg" title="Condition not met">✗</span>`, warn: `<span style="color:var(--amber)" title="Warning">!</span>`, info: `<span class="muted">·</span>` };
const planSignals = p => ["long", "medium", "short"].filter(k => p.signals[k]).map(k => `<span class="muted">${k}</span> ${sigBadge(p.signals[k])}`).join(" &nbsp; ");
// The decision guide: for entry, stop-loss and exit, which indicator to look at, with which setting, its number now and the number that decides.
function planGuide(p) {
  const g = p.guide, tbl = (title, sub, rows) => `<div><h3 style="margin:0 0 2px">${title}</h3><p class="note" style="margin:0 0 6px">${sub}</p>
    <table class="ind guide"><thead><tr><th></th><th>Indicator</th><th>Now</th><th>The number that decides</th></tr></thead><tbody>${rows.map(x => `<tr><td>${GMARK[x.state]}</td><td>${esc(x.ind)} <span class="muted">${esc(x.setting)}</span></td><td>${esc(x.now)}</td><td class="muted">${esc(x.rule)}</td></tr>`).join("")}</tbody></table></div>`;
  return `<div class="grid plan" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr));margin-top:12px">
    ${tbl(`Entry: ${g.met} of ${g.of} conditions met`, "Buy only when a setup triggers; these say how much is lined up behind it.", g.entry)}
    ${tbl("Stop-loss: where to put it", "Decide it before you buy and place the order with the entry.", g.stop)}
    ${tbl("Exit: when to sell", "Whichever comes first. ! means that exit warning is firing now.", g.exit)}</div>`;
}
// The decision flow: seven indicators give today's verdict, the reader says whether they want to buy or sell, and the
// levels for that choice follow, with the reasoning written out.
const VOTE = { buy: `<span class="pos">▲ Buy</span>`, sell: `<span class="neg">▼ Sell</span>`, neutral: `<span class="muted">– Neutral</span>` };
const planSide = () => { const v = store("planSide"); return v === "buy" || v === "sell" ? v : null; };
function planVerdict(p) { const v = p.verdict;
  return `<div class="vhead"><span class="sig ${v.signal} big">${v.signal}</span><b>Today's verdict from ${v.of} indicators</b>
      <span class="pos">${v.buy} buy</span><span class="neg">${v.sell} sell</span><span class="muted">${v.neutral} neutral</span><span class="muted">daily candle of ${esc(p.as_of)}</span></div>
    <p style="margin:8px 0 2px">${esc(v.summary)}</p><p class="note" style="margin:0">${esc(v.change)}</p>`; }
function planVotes(p) { const v = p.verdict;
  return `<div class="plan"><table class="ind guide"><thead><tr><th>Indicator</th><th>Now</th><th>Vote</th><th>Why</th></tr></thead><tbody>
    ${v.votes.map(x => `<tr><td>${esc(x.ind)} <span class="muted">${esc(x.setting)}</span></td><td>${esc(x.now)}</td><td style="white-space:nowrap">${VOTE[x.vote]}</td><td class="muted">${esc(x.why)}</td></tr>`).join("")}
    </tbody></table><p class="note" style="margin:6px 0 0">${esc(v.rule)}</p></div>`; }
function planChoice(p, c) { const side = planSide(), t = p.trades, cell = (k, v, cls = "", sub = "") => `<div><span class="muted">${k}</span><b class="${cls}">${v}</b>${sub ? `<span class="muted">${sub}</span>` : ""}</div>`;
  const agree = (ok, word) => ok ? `<span class="sig BUY">Verdict agrees</span>` : `<span class="sig HOLD">Verdict is ${p.verdict.signal}, not ${word}</span>`;
  const steps = xs => `<ol class="steps">${xs.map(x => `<li>${esc(x)}</li>`).join("")}</ol>`;
  let body = `<p class="note" style="margin:8px 0 0">Pick one to see the entry, stop-loss and exit for that decision. Sell means selling shares you already own: delivery shares cannot be sold short.</p>`;
  if (side === "buy") { const b = t.buy;
    body = !b.available ? `<p class="neu" style="margin:10px 0 0">${esc(b.summary)}</p>` : `<div style="margin-top:10px">${agree(b.agrees, "BUY")} <b>${esc(b.basis)}</b></div>
      <div class="dec">${cell("Entry", c + num(b.entry), "", "next open")}${cell("Stop-loss", c + num(b.stop), "neg", pct(b.stop_pct))}${cell("Target (exit)", c + num(b.target), "pos", "+" + pct(b.target_pct))}
        ${cell("Reward : risk", num(b.rr, 1) + " : 1")}${cell("Shares", num(b.size.qty, 0), "", b.size.capped ? "capped at " + pct(p.max_weight, 0) + " of capital" : money(b.size.value, c))}
        ${cell("Loss if stopped", money(b.size.risk, c), "neg", num(p.risk, 1) + "% of capital rule")}${cell("Exit by", b.hold + " days", "", "if neither is hit")}</div>
      <p style="margin:10px 0 4px"><b>Summary.</b> ${esc(b.summary)}</p>${steps(b.steps)}${b.better ? `<p class="note" style="margin:6px 0 0">${esc(b.better)}</p>` : ""}`; }
  if (side === "sell") { const x = t.sell, now = x.action === "now";
    body = `<div style="margin-top:10px">${now ? (x.agrees ? `<span class="sig SELL">Verdict agrees: sell</span>` : `<span class="sig SELL">Exit rule fired</span>`) : `<span class="sig HOLD">Verdict is ${p.verdict.signal}: no need to sell today</span>`}</div>
      <div class="dec">${now ? cell("Sell at", c + num(x.exit), "neg", "next open") : cell("Take profit near", x.exit ? c + num(x.exit) : "none", "pos", x.exit ? spct(x.exit / p.price - 1) + " · resistance" : "no resistance above")}
        ${x.stop ? cell(now ? "Latest exit" : "Sell below (trailing stop)", c + num(x.stop), "", spct(x.stop / p.price - 1)) : ""}${x.floor ? cell("Trend ends below", c + num(x.floor), "neg", "200-day average") : ""}</div>
      <p style="margin:10px 0 4px"><b>Summary.</b> ${esc(x.summary)}</p>${steps(x.steps)}`; }
  return `<div class="choice"><b>What do you want to do?</b><button data-side="buy" class="${side === "buy" ? "primary" : ""}">I want to buy</button><button data-side="sell" class="${side === "sell" ? "primary" : ""}">I want to sell (I own it)</button></div>${body}`; }
const planWire = (root, redraw) => root.querySelectorAll("[data-side]").forEach(b => b.onclick = () => { store("planSide", planSide() === b.dataset.side ? "" : b.dataset.side); redraw(); });
async function planCard(el, sym) {
  if (!el) return;
  const c = cur(sym), enc = encodeURIComponent(sym);
  let p;
  try { p = await api(`/api/plan/${enc}?${planQuery()}`); }
  catch (e) { if (el.isConnected && !e.auth) el.innerHTML = `<h3>Trade plan</h3><p class="neg">${esc(e.message)}</p>`; return; }
  if (!el.isConnected) return;
  if (!p.available) return el.innerHTML = `<h3>Trade plan</h3><p class="neu">${esc(p.reason)}</p>`;
  const stat = { active: `<span class="sig BUY">ACTIVE</span>`, waiting: `<span class="sig HOLD">WAITING</span>`, off: `<span class="sig WAIT">OFF</span>` };
  const lvl = xs => xs.map(x => `${c}${num(x.price)} <span class="muted">${spct(x.price / p.price - 1)}${x.touches > 1 ? ` · ${x.touches} touches` : ""}</span>`).join(" &nbsp; ") || `<span class="muted">none in the past year</span>`;
  el.innerHTML = `<h3 style="margin:0 0 10px">Trade plan <span class="muted">swing trade, days to weeks</span></h3>
    ${planVerdict(p)}<div style="margin-top:10px">${planVotes(p)}</div>
    <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">${planChoice(p, c)}</div>
    <div class="filters" style="margin:12px 0 0"><label>Your trading capital ${c}<input id="plc" type="number" min="0" step="1000" value="${p.capital}" style="width:130px"></label>
      <label>Risk per trade %<input id="plr" type="number" min="0.1" max="5" step="0.1" value="${p.risk}" style="width:90px"></label><button id="plgo">Resize</button>
      <a id="plch" class="note" style="color:var(--blue);cursor:pointer;margin-left:auto">Show these levels on the chart →</a></div>
    <details class="more" style="margin-top:14px"><summary>Tested setups, the full entry / stop-loss / exit checklist, and remarks</summary>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px"><b>Swing lab setups</b><span class="sig ${PLAN_SIG[p.stance.level]}">${esc(p.stance.label)}</span></div>
    <p style="margin:8px 0 4px">${esc(p.stance.text)}</p>
    <p style="margin:0 0 12px">${planSignals(p)}${planSignals(p) ? " &nbsp; " : ""}${esc(p.call)}</p>
    <div style="overflow-x:auto"><table><thead><tr><th>Setup</th><th>Status</th><th>Entry</th><th>Stop-loss</th><th>Target</th><th>Reward : risk</th><th>Shares</th><th>Position</th><th>Risk</th><th>Exit by</th></tr></thead><tbody>
    ${p.scenarios.map(s => s.entry == null ? `<tr><td><b>${esc(s.name)}</b></td><td>${stat.off}</td><td colspan="8" class="wrap">${esc(s.trigger)}</td></tr>`
      : `<tr${s.key === p.primary ? ' class="me"' : ""}><td title="${esc(s.rule)}"><b>${esc(s.name)}</b></td><td>${stat[s.status]}</td>
        <td>${c}${num(s.entry)} <span class="muted">${s.status === "active" ? "next open" : s.from_price ? spct(s.from_price) : "at the price"}</span></td>
        <td class="neg">${c}${num(s.stop)} <span class="muted">${pct(s.stop_pct)}</span></td><td class="pos">${c}${num(s.target)} <span class="muted">+${pct(s.target_pct)}</span></td>
        <td>${num(s.rr, 1)} : 1</td><td><b>${num(s.size.qty, 0)}</b>${s.size.capped ? ` <span class="muted" title="Limited by the ${pct(p.max_weight, 0)}-of-capital cap, so the risk is below your ${num(p.risk, 1)}%">capped</span>` : ""}</td>
        <td>${money(s.size.value, c)}</td><td>${money(s.size.risk, c)}</td><td class="muted">${s.hold} days</td></tr>
        <tr><td colspan="10" class="wrap"><b>${s.status === "active" ? "Signal" : "Trigger"}:</b> ${esc(s.trigger)}${s.note ? " " + esc(s.note) : ""}</td></tr>`).join("")}</tbody></table></div>

    <h3 style="margin:16px 0 0">Which indicators and numbers to use</h3>${planGuide(p)}
    <div class="grid g2" style="margin-top:14px">
      <div><h3>Indicator readings</h3><table class="ind"><tbody>${p.indicators.map(x => `<tr><td>${esc(x.name)}</td><td class="${x.tone}">${esc(x.value)}</td><td class="muted">${esc(x.note)}</td></tr>`).join("")}</tbody></table></div>
      <div><h3>Remarks</h3><ul class="reasons" style="margin-top:0">${p.remarks.map(([tone, tx]) => `<li class="${tone}">${esc(tx)}</li>`).join("")}</ul>
        <h3 style="margin-top:14px">Support and resistance</h3><div class="kv" style="grid-template-columns:auto 1fr"><span>Resistance</span><span>${lvl(p.levels.resistance)}</span><span>Support</span><span>${lvl(p.levels.support)}</span></div>
        <h3 style="margin-top:14px">If you already own it</h3><p style="margin:0" class="${p.holder.level === "exit" ? "neg" : ""}">${esc(p.holder.text)}</p></div>
    </div>
    <p class="note" style="margin:12px 0 0">The setups and their exits are the ones in <a href="#/swing" style="color:var(--blue)">Swing lab</a>: run its Time Machine to see whether each one made money in the past before acting on it. “Waiting” levels are estimates at the trigger and move every day; the highlighted row is the setup closest to the price. Levels come from daily candles (ATR = average true range, the stock's typical daily move). ${esc(p.costs)}</p></details>
    <p class="note" style="margin:12px 0 0">The verdict and the levels come from fixed rules applied to past prices. They describe the chart; they do not predict it, and they are not advice.</p>`;
  planWire(el, () => planCard(el, sym));
  $("#plgo", el).onclick = () => { const cap = Math.max(0, +$("#plc", el).value || 0), rk = Math.min(5, Math.max(0, +$("#plr", el).value || 0));
    localStorage.setItem("swingCapital", cap); localStorage.setItem("swingRisk", rk); if (STATE.swing) Object.assign(STATE.swing, { capital: cap, risk: rk }); planCard(el, sym); };
  $("#plch", el).onclick = () => { store("chartPlan", true); location.hash = "#/chart/" + enc; };
}

const sigCardFor = (a, c) => k => { const s = a.signals[k];
  return `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">${esc(s.horizon)}</h3>${sigBadge(s.signal)}</div>
  ${s.score != null ? `<div class="row"><span class="n">Score</span><span class="b">${bar(s.score)}</span><span class="s">${num(s.score, 0)}</span></div>` : ""}
  ${s.reliability !== "n/a" ? `<div class="note">Reliability: <b>${esc(s.reliability)}</b></div>` : ""}
  <ul class="reasons">${s.reasons.map(([tone, tx]) => `<li class="${tone}">${esc(tx)}</li>`).join("")}</ul>
  <p class="note" style="margin-top:10px">${esc(s.rule)}</p>
  ${s.levels.stop ? `<p class="note">Suggested stop-loss (ATR-based): <b>${c}${num(s.levels.stop, 0)}</b>${s.levels.target && k === "short" ? ` · target ${c}${num(s.levels.target, 0)}` : ""}</p>` : ""}
  ${k === "long" && s.levels.target ? `<p class="note">Estimated fair value: <b>${c}${num(s.levels.target, 0)}</b></p>` : ""}</div>`; };

async function stockView(sym) {
  spin("Analysing " + sym + "…");
  const a = await api("/api/stock/" + encodeURIComponent(sym));
  if (a.kind === "etf") return etfView(a);
  const c = cur(a.symbol), i = a.info, t = a.tech, fv = a.fair_value;
  const watched = STATE.wl.has(a.symbol);
  const sigCard = sigCardFor(a, c);
  // fair value strip
  const pts = [{ l: "Price", v: a.price, col: "var(--text)" }, ...Object.entries(fv.models || {}).map(([l, v]) => ({ l, v, col: "var(--blue)" }))];
  if (fv.value) pts.push({ l: "Fair value", v: fv.value, col: "var(--accent)" });
  if (fv.analyst_target) pts.push({ l: "Analyst target", v: fv.analyst_target, col: "var(--amber)" });
  const lo = Math.min(...pts.map(p => p.v)) * .92, hi = Math.max(...pts.map(p => p.v)) * 1.08;
  const posn = v => ((v - lo) / (hi - lo) * 100).toFixed(1);
  const hist = a.history || [];
  view.innerHTML = `
  ${i.fundamentals_ok === false ? `<div class="warn">Yahoo returned no fundamentals (P/E, ROE, cash flow…) for this ticker, so the long- and medium-term scores below rest on price data only. Check the ticker or try the .BO (BSE) version.</div>` : ""}
  <div class="head"><div><h2>${esc(a.name)}</h2>
    <div><span class="pill">${esc(a.symbol)}</span>${i.sector ? `<span class="pill">${esc(i.sector)}${i.industry ? " · " + esc(i.industry) : ""}</span>` : ""}${a.group ? `<span class="pill">${esc(a.group)}</span>` : ""}${i.market_cap ? `<span class="pill">Mkt cap ${cr(i.market_cap)}</span>` : ""}${!a.in_universe ? `<span class="pill">not in screener universe</span>` : ""}</div></div>
    <div style="text-align:right"><div class="price">${c}${num(a.price)} <span style="font-size:16px">${spct(a.change_1d, 2)}</span></div>
      <button id="wl">${watched ? "★ In watchlist" : "☆ Add to watchlist"}</button> <button id="addp" class="primary">+ Add to portfolio</button></div></div>
  <div class="grid g3">${["long", "medium", "short"].map(sigCard).join("")}</div>
  ${hist.length ? `<p class="note" style="margin:10px 0 0">Signal history: ${hist.slice(0, 4).map(c => `${esc(c.date)} ${esc(c.horizon)} ${esc(c.from)} → <b>${esc(c.to)}</b>`).join(" · ")}</p>` : ""}
  <div class="card plan" id="plan" style="margin-top:14px"><h3>Trade plan</h3><div class="muted">Working out entry, stop-loss and target…</div></div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h3>Fair value (3 simple models)</h3>
      ${fv.value ? `<div class="stat"><span class="v">${c}${num(fv.value, 0)}</span> <span class="muted">median of models · confidence ${esc(fv.confidence)}</span> · ${spct(fv.upside, 0)} vs price</div>
      <div class="fvrow"><div class="fvline"></div>${pts.map(p => `<div class="fvdot" title="${esc(p.l)}" style="left:${posn(p.v)}%;background:${p.col}"></div>`).join("")}</div>
      <div class="kv">${pts.map(p => `<span><i style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${p.col};margin-right:7px"></i>${esc(p.l)}</span><span>${c}${num(p.v, 0)}${p.l === "Price" ? "" : " (" + (p.v / a.price - 1 >= 0 ? "+" : "") + ((p.v / a.price - 1) * 100).toFixed(0) + "%)"}</span>`).join("")}</div>` : `<p class="neu">Not enough data to estimate a fair value.</p>`}
      ${(fv.notes || []).map(n => `<p class="note">${esc(n)}</p>`).join("")}
      <p class="note">Assumed growth ${pct(fv.growth_assumed)}. Fair value models are very sensitive to growth and discount-rate assumptions: treat as a range, not a price target.</p></div>
    <div class="card"><h3>Health score · <span style="color:${scoreColor(a.overall)}">${num(a.overall, 0)}/100</span></h3>
      ${Object.entries(a.pillars).map(([k, v]) => `<div class="row"><span class="n">${k}</span><span class="b">${bar(v)}</span><span class="s">${v == null ? "n/a" : num(v, 0)}</span></div>`).join("")}
      <p class="note">Pillars use ROE, margins, growth, debt, cash flow, P/E, P/B, fair value and price momentum. Banks/NBFCs skip debt and cash-flow checks.</p></div>
  </div>
  ${chartCard()}
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h3>Key numbers</h3><div class="kv">
      <span>P/E (trailing)</span><span>${num(i.pe, 1)}</span><span>Forward P/E</span><span>${num(i.forward_pe, 1)}</span><span>P/B</span><span>${num(i.pb, 2)}</span>
      <span>ROE</span><span>${pct(i.roe)}</span><span>Net margin</span><span>${pct(i.profit_margin)}</span><span>Revenue growth</span><span>${pct(i.revenue_growth)}</span>
      <span>Earnings growth</span><span>${pct(i.earnings_growth)}</span><span>Debt / equity</span><span>${num(i.debt_to_equity, 2)}</span><span>Current ratio</span><span>${num(i.current_ratio, 2)}</span>
      <span>Dividend yield</span><span>${pct(i.dividend_yield)}</span><span>Beta</span><span>${num(i.beta, 2)}</span><span>EPS</span><span>${num(i.eps, 2)}</span></div>
      <p class="note">${i.fetched_at ? `Fundamentals fetched ${esc(i.fetched_at)}. ` : ""}${i.derived?.length ? `Rebuilt from the financial statements because Yahoo had no value: ${esc(i.derived.map(k => ({ profit_margin: "net margin", op_margin: "operating margin", roe: "ROE", debt_to_equity: "debt/equity", current_ratio: "current ratio", fcf: "free cash flow", eps: "EPS", book_value: "book value", shares: "share count", revenue_growth: "revenue growth", earnings_growth: "earnings growth", pe: "P/E", pb: "P/B" }[k] || k)).join(", "))}.` : "All ratios as reported by Yahoo Finance."}</p></div>
    <div class="card"><h3>Technicals</h3><div class="kv">
      <span>Trend</span><span>${esc(t.trend)}</span><span>RSI (14)</span><span>${num(t.rsi, 0)}</span><span>50-day avg</span><span>${num(t.sma50, 0)}</span><span>200-day avg</span><span>${num(t.sma200, 0)}</span>
      <span>52-week range</span><span>${num(t.low_52w, 0)} – ${num(t.high_52w, 0)}</span><span>From 52w high</span><span>${spct(t.from_high)}</span>
      <span>Return 1M / 3M</span><span>${spct(t.ret_1m)} / ${spct(t.ret_3m)}</span><span>Return 6M / 1Y</span><span>${spct(t.ret_6m)} / ${spct(t.ret_1y)}</span><span>Volatility (annual)</span><span>${pct(t.vol_ann, 0)}</span></div></div>
  </div>
  <div id="extras" class="grid" style="margin-top:14px;grid-template-columns:repeat(auto-fit,minmax(340px,1fr))"><div class="card muted">Loading analyst view, earnings and dividends…</div></div>
  <div class="card" style="margin-top:14px"><h3>Financials: is the business actually growing?</h3><div id="fin" class="muted">Loading statements…</div></div>
  <div class="card" style="margin-top:14px"><h3>Peers in the same sector</h3><div id="peers" class="muted">Loading peers…</div></div>
  <div class="card" style="margin-top:14px"><h3>Does the trend rule work on this stock?</h3><div id="bt" class="muted">Running backtest…</div></div>`;
  $("#wl").onclick = async () => { await api(`/api/watchlist/${encodeURIComponent(a.symbol)}`, { method: watched ? "DELETE" : "POST" });
    watched ? STATE.wl.delete(a.symbol) : STATE.wl.add(a.symbol); stockView(sym); };
  $("#addp").onclick = () => { sessionStorage.setItem("prefill", JSON.stringify({ symbol: a.symbol, price: a.price })); location.hash = "#/portfolio"; };
  priceCharts(a);
  trendBacktest(a);
  planCard($("#plan"), a.symbol);
  api("/api/financials/" + encodeURIComponent(a.symbol)).then(f => financialsCard($("#fin"), f)).catch(e => { const el = $("#fin"); if (el) el.textContent = e.message; });
  api("/api/peers/" + encodeURIComponent(a.symbol)).then(p => peersCard($("#peers"), p, a.symbol)).catch(e => { const el = $("#peers"); if (el) el.textContent = e.message; });
  api("/api/extras/" + encodeURIComponent(a.symbol)).then(x => extrasCards($("#extras"), x, a)).catch(e => { const el = $("#extras"); if (el) el.innerHTML = `<div class="card neg">${esc(e.message)}</div>`; });
}

// Analyst view, earnings record, dividends and news: the "is anyone else watching this?" layer.
function extrasCards(el, x, a) {
  if (!el) return;
  if (x.error) { el.innerHTML = `<div class="card neu">${esc(x.error)}</div>`; return; }
  const c = cur(a.symbol), e = x.earnings || {}, dv = x.dividends || {}, cs = x.consensus || {}, v = x.valuation || {}, h = x.holders || {};
  const label = { strong_buy: "Strong buy", buy: "Buy", hold: "Hold", underperform: "Underperform", sell: "Sell" }[cs.key] || null;
  const hist = e.history || [], beats = hist.filter(r => r.surprise != null && r.surprise > 0).length;
  const tgt = [cs.target_low, cs.target_mean, cs.target_high].filter(t => t != null);
  const lo = Math.min(a.price, ...tgt) * .95, hi = Math.max(a.price, ...tgt) * 1.05, posn = t => ((t - lo) / (hi - lo) * 100).toFixed(1);
  const soon = e.next_date && (new Date(e.next_date) - Date.now()) / 864e5;
  el.innerHTML = `
  <div class="card"><h3>Street view</h3>
    ${cs.mean != null || label ? `<div class="stat"><span class="v">${label || "-"}</span> <span class="muted">${cs.mean != null ? `consensus ${num(cs.mean, 1)} on a 1 (strong buy) to 5 (sell) scale` : ""}${cs.analysts ? ` · ${num(cs.analysts, 0)} analysts` : ""}</span></div>
    ${cs.mean != null ? `<div class="bar" style="margin:6px 0 10px"><i style="width:${((5 - cs.mean) / 4 * 100).toFixed(0)}%;background:${cs.mean <= 2.5 ? "var(--green)" : cs.mean <= 3.5 ? "var(--amber)" : "var(--red)"}"></i></div>` : ""}` : `<p class="neu">No analyst consensus on Yahoo for this stock.</p>`}
    ${tgt.length ? `<div class="fvrow"><div class="fvline"></div><div class="fvdot" title="Price" style="left:${posn(a.price)}%;background:var(--text)"></div>${cs.target_low != null ? `<div class="fvdot" title="Low target" style="left:${posn(cs.target_low)}%;background:var(--red)"></div>` : ""}${cs.target_mean != null ? `<div class="fvdot" title="Mean target" style="left:${posn(cs.target_mean)}%;background:var(--amber)"></div>` : ""}${cs.target_high != null ? `<div class="fvdot" title="High target" style="left:${posn(cs.target_high)}%;background:var(--green)"></div>` : ""}</div>
    <div class="kv"><span>12-month targets (low / mean / high)</span><span>${c}${num(cs.target_low, 0)} / <b>${c}${num(cs.target_mean, 0)}</b> / ${c}${num(cs.target_high, 0)}</span><span>Mean target vs price</span><span>${spct(cs.target_mean != null ? cs.target_mean / a.price - 1 : null, 0)}</span></div>` : ""}
    <div class="kv" style="margin-top:8px"><span>Promoters / insiders hold</span><span>${pct(h.insiders, 0)}</span><span>Institutions hold</span><span>${pct(h.institutions, 0)}</span><span>P/S · EV/EBITDA</span><span>${num(v.ps, 1)} · ${num(v.ev_ebitda, 1)}</span><span>Forward P/E · PEG</span><span>${num(v.forward_pe, 1)} · ${num(v.peg, 2)}</span></div>
    <p class="note">Analyst targets lag the price and cluster together; treat them as a sentiment reading, not a forecast. High promoter holding in India usually means aligned owners; a sharp fall in it is worth investigating.</p></div>
  <div class="card"><h3>Earnings record</h3>
    ${e.next_date ? `<div class="stat"><span class="v" style="font-size:18px">Next results: ${esc(e.next_date)}</span>${soon != null && soon >= 0 && soon <= 14 ? ` <span class="sig HOLD">within 2 weeks</span>` : ""}</div>` : `<p class="neu">Next results date not published.</p>`}
    ${hist.length ? `<p class="note" style="margin:6px 0">Beat the EPS estimate in <b>${beats} of ${hist.length}</b> recent quarters.</p>
    <div style="overflow:auto"><table><thead><tr><th>Quarter</th><th>EPS est.</th><th>Reported</th><th>Surprise</th></tr></thead><tbody>${hist.slice(0, 6).map(r => `<tr><td>${esc(r.date)}</td><td>${num(r.eps_est, 2)}</td><td>${num(r.eps_actual, 2)}</td><td class="${r.surprise > 0 ? "pos" : r.surprise < 0 ? "neg" : ""}">${r.surprise == null ? "-" : (r.surprise > 0 ? "+" : "") + num(r.surprise, 1) + "%"}</td></tr>`).join("")}</tbody></table></div>` : `<p class="neu">No earnings-surprise history on Yahoo for this stock.</p>`}
    <p class="note">Prices move most around results. A string of misses with a rising price, or beats with a falling price, is a warning that the market disagrees with the headline numbers.</p></div>
  <div class="card"><h3>Dividends</h3>
    ${dv.history?.length ? `<div class="stat"><span class="v">${pct(dv.yield)}</span> <span class="muted">trailing yield · ${c}${num(dv.ttm, 2)} per share in the last 12 months</span></div>
    <div class="kv" style="margin-top:6px"><span>Years with a payout</span><span>${dv.years_paid ?? "-"}</span><span>Payout growth (5y, annualised)</span><span>${spct(dv.growth, 1)}</span><span>Last payout</span><span>${esc(dv.last_date || "-")}</span></div>
    <table style="margin-top:8px"><thead><tr><th>Ex-date</th><th>Per share</th></tr></thead><tbody>${dv.history.slice(0, 5).map(r => `<tr><td>${esc(r.date)}</td><td>${c}${num(r.amount, 2)}</td></tr>`).join("")}</tbody></table>` : `<p class="neu">No dividends in the last 5 years.</p>`}
    <p class="note">A long, growing payout record is evidence of real cash profits. A yield far above peers can mean the price has crashed, not that the company is generous.</p></div>
  ${x.news?.length ? `<div class="card" style="grid-column:1/-1"><h3>Latest news</h3><div class="chglist">${x.news.map(n => `<a class="chgrow" href="${esc(n.url)}" target="_blank" rel="noopener"><span class="muted">${esc(n.date)}</span><b style="white-space:normal">${esc(n.title)}</b><span class="muted">${esc(n.provider)}</span></a>`).join("")}</div><p class="note">Headlines from Yahoo Finance; the model does not read them. Check for results, management changes, regulation or fraud before acting on any signal.</p></div>` : ""}`;
}

// ---------------------------------------------------------------- ETF page
function etfView(a) {
  const c = cur(a.symbol), i = a.info, t = a.tech, r = a.returns, b = a.bench_returns || {}, k = a.risk, watched = STATE.wl.has(a.symbol);
  const hist = a.history || [];
  const periods = ["1M", "3M", "6M", "1Y", "3Y CAGR", "5Y CAGR"];
  view.innerHTML = `
  <div class="head"><div><h2>${esc(a.name)}</h2>
    <div><span class="pill">${esc(a.symbol)}</span><span class="pill">ETF · ${esc(i.category)}</span>${i.index ? `<span class="pill">Tracks ${esc(i.index)}</span>` : ""}<span class="pill">${esc(i.role_name)}</span></div></div>
    <div style="text-align:right"><div class="price">${c}${num(a.price)} <span style="font-size:16px">${spct(a.change_1d, 2)}</span></div>
      <button id="wl">${watched ? "★ In watchlist" : "☆ Add to watchlist"}</button> <button id="addp" class="primary">+ Add to portfolio</button></div></div>
  <div class="grid g3">${["long", "medium", "short"].map(sigCardFor(a, c)).join("")}</div>
  ${hist.length ? `<p class="note" style="margin:10px 0 0">Signal history: ${hist.slice(0, 4).map(x => `${esc(x.date)} ${esc(x.horizon)} ${esc(x.from)} → <b>${esc(x.to)}</b>`).join(" · ")}</p>` : ""}
  <div class="card plan" id="plan" style="margin-top:14px"><h3>Trade plan</h3><div class="muted">Working out entry, stop-loss and target…</div></div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h3>Returns vs Nifty 50</h3><table><thead><tr><th></th>${periods.map(p => `<th>${p}</th>`).join("")}</tr></thead><tbody>
      <tr><td>This ETF</td>${periods.map(p => `<td>${spct(r[p], 1)}</td>`).join("")}</tr>
      <tr><td>Nifty 50</td>${periods.map(p => `<td>${spct(b[p], 1)}</td>`).join("")}</tr>
      <tr><td>Difference</td>${periods.map(p => `<td>${r[p] != null && b[p] != null ? spct(r[p] - b[p], 1) : "-"}</td>`).join("")}</tr></tbody></table>
      <p class="note">Price returns (dividends excluded; most Indian ETFs reinvest anyway). Nifty 50 is shown as the common yardstick even when the ETF tracks a different index. "-" means not enough listed history.</p></div>
    <div class="card"><h3>Risk &amp; liquidity (last 3 years)</h3><div class="kv">
      <span>Volatility (annual)</span><span>${pct(k.volatility, 0)}</span><span>Worst fall (max drawdown)</span><span class="neg">${pct(k.max_drawdown_3y, 0)}</span>
      <span>Sharpe ratio</span><span>${num(k.sharpe_3y, 2)}</span><span>Beta vs Nifty 50</span><span>${num(k.beta, 2)}</span><span>Correlation with Nifty 50</span><span>${num(k.correlation, 2)}</span>
      <span>Worst / best 1-year window</span><span>${spct(k.worst_1y, 0)} / ${spct(k.best_1y, 0)}</span>
      <span>Avg daily traded value</span><span>${k.avg_traded_value == null ? "-" : cr(k.avg_traded_value)}${k.thin_liquidity ? ' <span class="neg">(thin)</span>' : ""}</span>
      <span>Underlying index P/E</span><span>${num(i.pe, 1)}</span><span>52-week range</span><span>${num(t.low_52w, 0)} – ${num(t.high_52w, 0)}</span>
      <span>Trend / RSI</span><span>${esc(t.trend)} / ${num(t.rsi, 0)}</span></div>
      <p class="note">Low correlation with Nifty (gold, international) is what makes an ETF a diversifier. Expense ratio, tracking error and AUM are not in this data: check the AMC factsheet before buying, and prefer the cheaper, more liquid ETF on the same index.</p></div>
  </div>
  ${chartCard()}
  <div class="card" style="margin-top:14px"><h3>Other ETFs in this category</h3><div id="peers" class="muted">Loading…</div></div>
  <div class="card" style="margin-top:14px"><h3>Does the trend rule work on this ETF?</h3><div id="bt" class="muted">Running backtest…</div></div>`;
  $("#wl").onclick = async () => { await api(`/api/watchlist/${encodeURIComponent(a.symbol)}`, { method: watched ? "DELETE" : "POST" });
    watched ? STATE.wl.delete(a.symbol) : STATE.wl.add(a.symbol); stockView(a.symbol); };
  $("#addp").onclick = () => { sessionStorage.setItem("prefill", JSON.stringify({ symbol: a.symbol, price: a.price })); location.hash = "#/portfolio"; };
  priceCharts(a);
  trendBacktest(a);
  planCard($("#plan"), a.symbol);
  api("/api/peers/" + encodeURIComponent(a.symbol)).then(p => {
    const el = $("#peers"); if (!el) return;
    if (!p.peers.length) return el.innerHTML = `<p class="neu">No other ${esc(p.sector)} ETFs in the list.</p>`;
    el.innerHTML = `<div class="tablewrap" style="max-height:none"><table><thead><tr><th>ETF</th><th>Tracks</th><th>Price</th><th>6M</th><th>1Y</th><th>3Y CAGR</th><th>Volatility</th><th>Max DD</th><th>Traded/day</th><th>Medium</th></tr></thead><tbody>
      ${[p.self, ...p.peers].map((x, j) => `<tr class="click${j === 0 ? " me" : ""}" data-s="${esc(x.symbol)}"><td><b>${esc(x.symbol.replace(".NS", ""))}</b> <span class="muted">${j === 0 ? "this ETF" : esc(x.name)}</span></td><td class="muted">${esc(x.index || "")}</td><td>${num(x.price)}</td><td>${spct(x.ret_6m, 0)}</td><td>${spct(x.ret_1y, 0)}</td><td>${spct(x.cagr_3y, 1)}</td><td>${pct(x.volatility, 0)}</td><td class="neg">${pct(x.max_drawdown, 0)}</td><td>${x.avg_traded_value == null ? "-" : cr(x.avg_traded_value)}</td><td>${sigBadge(x.signals.medium.signal)}</td></tr>`).join("")}</tbody></table></div>
      <p class="note">Two ETFs on the same index should move together; if one shows a very different return, suspect thin trading or a price away from NAV.</p>`;
    el.onclick = e => { const tr = e.target.closest("tr[data-s]"); if (tr && tr.dataset.s !== a.symbol) location.hash = "#/stock/" + encodeURIComponent(tr.dataset.s); };
  }).catch(e => { const el = $("#peers"); if (el) el.textContent = e.message; });
}

// ---------------------------------------------------------------- ETF screener
async function etfsView(refresh) {
  if (!STATE.etfs || refresh) {
    const d = await screen("/api/etfs", refresh, "the ETF list");
    if (!d) return;
    STATE.etfs = d;
  }
  const d = STATE.etfs, rows = d.rows, short = s => s.replace(".NS", "");
  const catShort = x => ({ "Broad market (large cap)": "Large-cap index", "Broad market (mid / small cap)": "Mid/small index", "Sector / thematic": "Sector", "Factor / smart beta": "Factor", "Debt / liquid": "Debt" }[x] || x);
  const picks = new Set((store("etfPicks") || []).filter(s => rows.some(r => r.symbol === s)));     // "My list" for the allocator
  const best = [...rows].filter(r => r.cagr_3y != null).sort((a, b) => b.cagr_3y - a.cagr_3y).slice(0, 5);
  const core = rows.filter(r => r.role === "core");
  view.innerHTML = `
  <h2>ETFs</h2><p class="sub">${rows.length} NSE-listed ETFs analysed ${d.failed.length ? `(${d.failed.length} failed: ${esc(d.failed.map(short).join(", "))})` : ""} · as of ${esc(d.as_of)}. ETFs have no company fundamentals, so they are judged on returns, risk, liquidity and their role in a portfolio. Click a row to open.</p>
  <div class="card" style="margin-bottom:16px"><h3>ETF allocator: how to split your money</h3>
    <p class="note">Enter the amount you want to invest. The app picks a few ETFs from the list below, or uses the ones you tick yourself, and gives each a weight from today's market reading: each ETF's trend and momentum, its volatility and liquidity, and whether the Nifty is above its 200-day average.</p>
    <div class="filters" style="margin-top:10px"><label>Amount to invest ₹<input id="eac" type="number" min="0" step="1000" value="${+localStorage.getItem("etfCapital") || +localStorage.getItem("swingCapital") || 500000}" style="width:130px"></label>
      <label>Profile<select id="eap">${[["conservative", "Conservative"], ["balanced", "Balanced"], ["aggressive", "Aggressive"]].map(([k, l]) => `<option value="${k}" ${k === (localStorage.getItem("etfProfile") || "balanced") ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label>ETFs to split across<select id="eam"><option value="auto">App's picks</option><option value="mine" ${localStorage.getItem("etfMode") === "mine" ? "selected" : ""}>My list</option></select></label>
      <button class="primary" id="eago">Update</button><button id="eabuy" title="Replace my list with every ETF whose medium-term signal is BUY right now">Tick all BUY signals</button><button id="eaclr">Clear my list</button></div>
    <p class="note" id="eacnt" style="margin:0 0 10px"></p>
    <div id="eal"><div class="spin">Working out the split…</div></div></div>
  <div class="grid g3" style="margin-bottom:16px">
    <div class="card"><h3>Core index ETFs</h3>${core.map(r => `<a class="pill" href="#/stock/${encodeURIComponent(r.symbol)}">${esc(short(r.symbol))} · ${spct(r.ret_1y, 0)}</a>`).join("")}<p class="note">Broad-market trackers: the default long-term holding and the benchmark for everything else. 1-year return shown.</p></div>
    <div class="card"><h3>Best 3-year CAGR</h3>${best.map(r => `<a class="pill" href="#/stock/${encodeURIComponent(r.symbol)}">${esc(short(r.symbol))} · ${pct(r.cagr_3y, 0)}</a>`).join("") || `<span class="neu">Not enough history yet.</span>`}<p class="note">Past winners are often sector or thematic bets that mean-revert. Check drawdown and volatility before chasing.</p></div>
    <div class="card"><h3>Medium-term trend</h3><div class="v" style="font-size:20px;font-weight:600"><span class="pos">${rows.filter(r => r.signals.medium.signal === "BUY").length} buy</span> · <span style="color:var(--amber)">${rows.filter(r => r.signals.medium.signal === "HOLD").length} hold</span> · <span class="neg">${rows.filter(r => r.signals.medium.signal === "SELL").length} sell</span></div><p class="note">Momentum-only signals (3-12 months). A SELL on a core ETF means "pause lump sums", never "stop your SIP".</p></div>
  </div>
  <div class="filters" id="efil">
    <label>Category<select id="ecat"><option value="">All</option>${d.categories.map(x => `<option>${esc(x)}</option>`).join("")}</select></label>
    <label>Medium-term signal<select id="esig"><option value="">Any</option><option>BUY</option><option>HOLD</option><option>SELL</option></select></label>
    <label>Liquidity<select id="eliq"><option value="">Any</option><option value="liquid">Liquid only</option></select></label>
    <button id="eref" title="Refetch prices from the source">Refresh data</button>
  </div>
  <div class="tablewrap"><table><thead><tr id="ehead"></tr></thead><tbody id="ebody"></tbody></table></div>`;
  const cols = [["pick", "My list"], ["symbol", "ETF"], ["category", "Category"], ["price", "Price"], ["change_1d", "1D"], ["ret_1m", "1M"], ["ret_6m", "6M"], ["ret_1y", "1Y"], ["vs_nifty_1y", "vs Nifty 1Y"], ["cagr_3y", "3Y CAGR"], ["volatility", "Volatility"], ["max_drawdown", "Max DD"], ["avg_traded_value", "Traded/day"], ["trend", "Trend"], ["sig", "Medium"], ["short", "Short"]];
  if (!STATE.esort) STATE.esort = { k: "ret_1y", dir: -1 };
  const draw = () => {
    const cat = $("#ecat").value, sg = $("#esig").value, lq = $("#eliq").value;
    const r = rows.filter(x => (!cat || x.category === cat) && (!sg || x.signals.medium.signal === sg) && (lq !== "liquid" || !x.thin));
    const { k, dir } = STATE.esort;
    const val = x => k === "pick" ? +picks.has(x.symbol) : k === "sig" ? x.signals.medium.score : k === "short" ? x.signals.short.score : x[k];
    r.sort((a, b) => { const A = val(a), B = val(b); if (A == null) return 1; if (B == null) return -1; return (A > B ? 1 : A < B ? -1 : 0) * dir; });
    $("#ehead").innerHTML = cols.map(([k2, l]) => `<th data-k="${k2}">${l}${k === k2 ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("");
    $("#ebody").innerHTML = r.map(x => `<tr class="click" data-s="${esc(x.symbol)}"><td style="text-align:center"><input type="checkbox" data-pick="${esc(x.symbol)}" ${picks.has(x.symbol) ? "checked" : ""} title="Tick to put this ETF on my list for the allocator"></td><td><b>${esc(short(x.symbol))}</b> <span class="muted">${esc(x.name)}</span></td><td class="muted">${esc(catShort(x.category))}${x.role === "core" ? " · core" : ""}</td>
      <td>${num(x.price)}</td><td>${spct(x.change_1d)}</td><td>${spct(x.ret_1m, 0)}</td><td>${spct(x.ret_6m, 0)}</td><td>${spct(x.ret_1y, 0)}</td><td>${spct(x.vs_nifty_1y, 0)}</td><td>${spct(x.cagr_3y, 1)}</td><td>${pct(x.volatility, 0)}</td><td class="neg">${pct(x.max_drawdown, 0)}</td>
      <td>${x.avg_traded_value == null ? "-" : cr(x.avg_traded_value)}${x.thin ? ' <span class="neg" title="Under ₹1 Cr a day: wide spreads likely">thin</span>' : ""}</td><td>${esc(x.trend)}</td><td>${sigBadge(x.signals.medium.signal)}</td><td>${sigBadge(x.signals.short.signal)}</td></tr>`).join("")
      || `<tr><td colspan="16" class="neu">No ETFs match these filters.</td></tr>`;
  };
  draw();
  view.querySelectorAll("#efil select").forEach(el => el.addEventListener("input", draw));
  $("#eref").onclick = () => etfsView(true);
  $("#ehead").onclick = e => { const k = e.target.dataset.k; if (!k) return; STATE.esort = { k, dir: STATE.esort.k === k ? -STATE.esort.dir : -1 }; draw(); };
  $("#ebody").onclick = e => { if (e.target.closest("input")) return; const t = e.target.closest("tr[data-s]"); if (t) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); };
  const buys = rows.filter(r => r.signals.medium.signal === "BUY");
  const allocate = async () => {
    const capital = Math.max(0, +$("#eac").value || 0), profile = $("#eap").value, mine = $("#eam").value === "mine";
    localStorage.setItem("etfCapital", capital); localStorage.setItem("etfProfile", profile); localStorage.setItem("etfMode", mine ? "mine" : "auto");
    $("#eacnt").innerHTML = `My list: <b>${picks.size}</b> ETF${picks.size === 1 ? "" : "s"} ticked${mine ? "" : " (not used while “App's picks” is chosen)"}. Tick boxes in the table below to add or remove ETFs, or press “Tick all BUY signals” (${buys.length} ETF${buys.length === 1 ? " has" : "s have"} a medium-term BUY now).`;
    if (mine && !picks.size) { STATE.allocpoll = null; $("#eal").innerHTML = `<p class="neu">Your list is empty. Tick ETFs in the table below, or press “Tick all BUY signals”.</p>`; return; }
    try {
      const d = await screen(`/api/etfs/allocate?capital=${capital}&profile=${profile}${mine ? "&symbols=" + encodeURIComponent([...picks].join(",")) : ""}`, false, "the ETF list", { el: $("#eal"), key: "allocpoll" });
      if (d && $("#eal")) $("#eal").innerHTML = allocView(d.plan, d.progress, short);
    } catch (e) { const el = $("#eal"); if (el && !e.auth) el.innerHTML = `<p class="neg">${esc(e.message)}</p>`; }
  };
  $("#eago").onclick = allocate;
  $("#eac").onkeydown = e => { if (e.key === "Enter") allocate(); };
  $("#eap").onchange = $("#eam").onchange = allocate;
  const setPicks = redraw => { store("etfPicks", [...picks]); $("#eam").value = "mine"; if (redraw) draw(); allocate(); };
  $("#eabuy").onclick = () => { picks.clear(); buys.forEach(r => picks.add(r.symbol)); setPicks(true); };
  $("#eaclr").onclick = () => { picks.clear(); setPicks(true); };
  $("#ebody").onchange = e => { const b = e.target.closest("input[data-pick]"); if (!b) return; b.checked ? picks.add(b.dataset.pick) : picks.delete(b.dataset.pick); setPicks(false); };
  $("#eal").onclick = e => { const t = e.target.closest("tr[data-s]"); if (t) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); };
  allocate();
}

function allocView(p, progress, short) {
  if (!p) return `<p class="neg">${esc(progress?.error || "The ETF list did not finish loading. Use Refresh data below and try again.")}</p>`;
  if (!p.rows.length) return `<p class="neu">${p.custom ? "None of the ETFs on your list has price data yet." : "No ETF prices to work with yet."}</p>`;
  const used = p.sleeves.filter(s => s.weight > 0 || s.base > 0), color = k => PALETTE[p.sleeves.findIndex(s => s.key === k) % PALETTE.length];
  return `<p class="note" style="margin:0 0 8px"><b>${esc(p.profiles[p.profile].name)}</b>: ${esc(p.profiles[p.profile].text)} ${money(p.capital)} across ${p.custom ? `the ${p.rows.length} ETF${p.rows.length === 1 ? "" : "s"} on your list` : `${p.rows.length} ETFs`}.</p>
  <div style="display:flex;height:14px;border-radius:7px;overflow:hidden;margin-bottom:6px">${used.filter(s => s.weight > 0).map(s => `<i title="${esc(s.name)} ${pct(s.weight, 0)}" style="width:${(s.weight * 100).toFixed(2)}%;background:${color(s.key)}"></i>`).join("")}</div>
  <div style="margin-bottom:10px">${used.map(s => `<span class="pill"><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color(s.key)};margin-right:5px"></i>${esc(s.name)} <b>${pct(s.weight, 0)}</b>${Math.abs(s.weight - s.base) >= 0.005 ? ` <span class="muted">normally ${pct(s.base, 0)}</span>` : ""}</span>`).join("")}</div>
  <div class="tablewrap" style="max-height:none"><table><thead><tr><th>ETF</th><th>Sleeve</th><th>Trend</th><th>Weight</th><th>Amount</th><th>Price</th><th>Units</th><th>Invested</th><th style="text-align:left">Why this weight</th></tr></thead><tbody>
    ${p.rows.map(r => `<tr class="click" data-s="${esc(r.symbol)}"><td><b>${esc(short(r.symbol))}</b> <span class="muted">${esc(r.index || r.name)}</span></td>
      <td class="muted"><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color(r.sleeve)};margin-right:5px"></i>${esc(r.sleeve_name)}</td><td>${r.sleeve === "cash" ? `<span class="muted">-</span>` : sigBadge(r.signal)}</td>
      <td><b>${pct(r.weight, 1)}</b></td><td>${money(r.amount)}</td><td>${num(r.price)}</td><td><b>${num(r.qty, 0)}</b>${r.qty ? "" : ` <span class="muted" title="The amount for this ETF is less than the price of one unit">too small</span>`}</td><td>${money(r.value)}</td>
      <td class="muted" style="white-space:normal;text-align:left;min-width:260px">${esc(r.why)}${r.thin ? ` <span class="neg">Thinly traded: use limit orders.</span>` : ""}</td></tr>`).join("")}
    <tr><td colspan="3"><b>Total</b></td><td><b>${pct(p.rows.reduce((a, r) => a + r.weight, 0), 0)}</b></td><td>${money(p.capital)}</td><td></td><td></td><td><b>${money(p.invested)}</b></td>
      <td class="muted" style="white-space:normal;text-align:left">${money(p.leftover)} left over: too little for one more whole unit${p.unplaced ? ` (includes the ${pct(p.unplaced, 0)} held back, as there is no cash ETF to park it in)` : ""}.</td></tr></tbody></table></div>
  <ul class="reasons" style="margin-top:10px">${p.notes.map((n, j) => `<li class="${j === 0 && p.market_weak ? "neg" : "neu"}">${esc(n)}</li>`).join("")}</ul>
  <p class="note">Units are whole ETF units at the last price. The weights follow fixed rules applied to past prices; they are a starting point for your own decision, not advice. ${STATE.mode === "demo" ? "<b>Demo prices are made-up numbers: switch to live data before acting on this.</b>" : ""}</p>`;
}

function financialsCard(el, f) {
  if (!el) return;
  const A = f.annual || {}, Q = f.quarterly || {}, ccy = f.currency || "INR", P = A.periods || [];
  if (f.error || !P.length) { el.innerHTML = `<p class="neu">${esc(f.error || "No statement data available for this ticker.")}</p>`; return; }
  const rows = [["Revenue", "revenue"], ["Operating income", "operating_income"], ["Net profit", "net_income"], ["Net margin", "margin"], ["EPS (diluted)", "eps"],
    ["Operating cash flow", "operating_cash_flow"], ["Capex", "capex"], ["Free cash flow", "free_cash_flow"], ["Total debt", "total_debt"], ["Shareholders' equity", "equity"], ["Cash", "cash"]];
  const margin = (T, i) => (T.net_income?.[i] != null && T.revenue?.[i]) ? pct(T.net_income[i] / T.revenue[i]) : "-";
  const cell = (k, i) => k === "margin" ? margin(A, i) : k === "eps" ? num(A.eps?.[i], 2) : big(A[k]?.[i], ccy);
  const yoy = (arr, i) => (arr && i > 0 && arr[i] != null && arr[i - 1] != null && arr[i - 1] > 0) ? `<div>${spct(arr[i] / arr[i - 1] - 1, 0)}</div>` : "";
  el.innerHTML = `<ul class="reasons" style="margin-top:0">${(f.takeaways || []).map(([t, x]) => `<li class="${t}">${esc(x)}</li>`).join("")}</ul>
  <div class="chartbox" style="height:220px;margin:12px 0"><canvas id="finc"></canvas></div>
  <div class="tablewrap" style="max-height:none"><table><thead><tr><th>Annual (FY ending)</th>${P.map(p => `<th>${esc(p)}</th>`).join("")}</tr></thead><tbody>
  ${rows.filter(([, k]) => k === "margin" || (A[k] && A[k].some(v => v != null))).map(([l, k]) => `<tr><td>${l}</td>${P.map((_, i) => `<td>${cell(k, i)}${k === "revenue" || k === "net_income" ? yoy(A[k], i) : ""}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
  ${Q.periods?.length ? `<div class="tablewrap" style="margin-top:10px;max-height:none"><table><thead><tr><th>Quarterly</th>${Q.periods.map(p => `<th>${esc(p)}</th>`).join("")}</tr></thead><tbody>
    <tr><td>Revenue</td>${Q.periods.map((_, i) => `<td>${big(Q.revenue?.[i], ccy)}</td>`).join("")}</tr>
    <tr><td>Net profit</td>${Q.periods.map((_, i) => `<td>${big(Q.net_income?.[i], ccy)}</td>`).join("")}</tr>
    <tr><td>Net margin</td>${Q.periods.map((_, i) => `<td>${margin(Q, i)}</td>`).join("")}</tr></tbody></table></div>` : ""}
  <p class="note">Source: ${esc(f.source || "")}. Amounts in ${ccy === "INR" ? "₹ crore" : ccy}; small numbers under a figure are year-on-year growth. Yahoo's statements for Indian companies can lag the latest results or have gaps: confirm on the company's investor page.</p>`;
  const fo = baseOpts(); fo.scales.y.ticks.callback = v => big(v, ccy);
  chart($("#finc"), { type: "bar", data: { labels: P, datasets: [
    { label: "Revenue", data: A.revenue || [], backgroundColor: "rgba(76,155,232,.75)" },
    { label: "Net profit", data: A.net_income || [], backgroundColor: css("--accent"), themedBg: "--accent" },
    ...(A.free_cash_flow ? [{ label: "Free cash flow", data: A.free_cash_flow, backgroundColor: "rgba(217,164,65,.75)" }] : [])] },
    options: fo });
}

function peersCard(el, p, self) {
  if (!el) return;
  if (!p.peers?.length) { el.innerHTML = `<p class="neu">No other ${esc(p.sector || "same-sector")} stocks in the screener universe to compare with.</p>`; return; }
  const m = p.median || {};
  const vs = (v, med, lowerBetter) => v == null || med == null || v === med ? "" : ((lowerBetter ? v < med : v > med) ? ' class="pos"' : ' class="neg"');
  el.innerHTML = `<p class="sub" style="margin-bottom:8px">${esc(p.sector)} · ${p.peers.length} peers. Sector median: P/E ${num(m.pe, 1)} · P/B ${num(m.pb, 2)} · ROE ${pct(m.roe)} · score ${num(m.score, 0)}.</p>
  <div class="tablewrap" style="max-height:none"><table><thead><tr><th>Stock</th><th>Price</th><th>P/E</th><th>P/B</th><th>ROE</th><th>6M</th><th>Upside</th><th>Score</th><th>Long</th><th>Medium</th></tr></thead><tbody>
  ${[p.self, ...p.peers].map((r, i) => `<tr class="click${i === 0 ? " me" : ""}" data-s="${esc(r.symbol)}"><td><b>${esc(r.symbol.replace(".NS", ""))}</b> <span class="muted">${i === 0 ? "this stock" : esc(r.name)}</span></td><td>${num(r.price)}</td>
    <td${vs(r.pe, m.pe, true)}>${num(r.pe, 1)}</td><td${vs(r.pb, m.pb, true)}>${num(r.pb, 2)}</td><td${vs(r.roe, m.roe)}>${pct(r.roe)}</td><td>${spct(r.ret_6m, 0)}</td><td>${spct(r.upside, 0)}</td>
    <td style="color:${scoreColor(r.score)}">${num(r.score, 0)}</td><td>${sigBadge(r.signals.long.signal)}</td><td>${sigBadge(r.signals.medium.signal)}</td></tr>`).join("")}</tbody></table></div>
  <p class="note">Green/red = better/worse than the sector median (cheaper P/E and P/B, higher ROE). Ratios only mean something within a sector, and cheap can be cheap for a reason.</p>`;
  el.onclick = e => { const t = e.target.closest("tr[data-s]"); if (t && t.dataset.s !== self) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); };
}

// ---------------------------------------------------------------- chart workspace
// Candles on six timeframes with indicators you add, tune and remove, plus your own price levels. The maths runs in the
// browser on the candles from /api/candles, so changing a period redraws at once. Drawn with TradingView Lightweight Charts.
const TA = {
  sma(x, n) { const o = Array(x.length).fill(null); let s = 0; for (let i = 0; i < x.length; i++) { s += x[i]; if (i >= n) s -= x[i - n]; if (i >= n - 1) o[i] = s / n; } return o; },
  ema(x, n, from = 0) { const o = Array(x.length).fill(null), k = 2 / (n + 1); let e = null, s = 0;   // seeded with the SMA of the first n values
    for (let i = from; i < x.length; i++) { if (x[i] == null) continue; if (e == null) { s += x[i]; if (i - from === n - 1) o[i] = e = s / n; } else o[i] = e = x[i] * k + e * (1 - k); } return o; },
  wilder(x, n, from) { const o = Array(x.length).fill(null); let e = null, s = 0;                        // Wilder's smoothing (RSI, ATR)
    for (let i = from; i < x.length; i++) { if (e == null) { s += x[i]; if (i - from === n - 1) o[i] = e = s / n; } else o[i] = e = (e * (n - 1) + x[i]) / n; } return o; },
  std(x, n) { const m = TA.sma(x, n); return m.map((mu, i) => { if (mu == null) return null; let s = 0; for (let j = i - n + 1; j <= i; j++) s += (x[j] - mu) ** 2; return Math.sqrt(s / n); }); },
  rsi(c, n) { const up = c.map((v, i) => i ? Math.max(v - c[i - 1], 0) : 0), dn = c.map((v, i) => i ? Math.max(c[i - 1] - v, 0) : 0), a = TA.wilder(up, n, 1), b = TA.wilder(dn, n, 1);
    return a.map((g, i) => g == null ? null : b[i] === 0 ? 100 : 100 - 100 / (1 + g / b[i])); },
  tr(d) { return d.c.map((_, i) => i ? Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1])) : d.h[i] - d.l[i]); },
  atr(d, n) { return TA.wilder(TA.tr(d), n, 0); },
  macd(c, f, s, g) { const a = TA.ema(c, f), b = TA.ema(c, s), line = a.map((v, i) => v == null || b[i] == null ? null : v - b[i]), sig = TA.ema(line, g, line.findIndex(v => v != null));
    return { line, sig, hist: line.map((v, i) => v == null || sig[i] == null ? null : v - sig[i]) }; },
  roll(x, n, f) { return x.map((_, i) => i < n - 1 ? null : f(...x.slice(i - n + 1, i + 1))); },
  stoch(d, n, m) { const hh = TA.roll(d.h, n, Math.max), ll = TA.roll(d.l, n, Math.min), k = d.c.map((c, i) => hh[i] == null ? null : hh[i] === ll[i] ? 50 : (c - ll[i]) / (hh[i] - ll[i]) * 100);
    const from = k.findIndex(v => v != null), dd = TA.sma(k.map(v => v ?? 0), m).map((v, i) => i < from + m - 1 ? null : v); return { k, d: dd }; },
  adx(d, n) { const pdm = [0], mdm = [0]; for (let i = 1; i < d.c.length; i++) { const up = d.h[i] - d.h[i - 1], dn = d.l[i - 1] - d.l[i]; pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0; }
    const tr = TA.wilder(TA.tr(d), n, 1), p = TA.wilder(pdm, n, 1), m = TA.wilder(mdm, n, 1), di = x => x.map((v, i) => v == null || !tr[i] ? null : 100 * v / tr[i]), pdi = di(p), mdi = di(m);
    const dx = pdi.map((v, i) => v == null || mdi[i] == null ? null : v + mdi[i] ? 100 * Math.abs(v - mdi[i]) / (v + mdi[i]) : 0), from = dx.findIndex(v => v != null);
    return { adx: from < 0 ? dx : TA.wilder(dx.map(v => v ?? 0), n, from), pdi, mdi }; },
  obv(d) { let s = 0; return d.c.map((c, i) => s += !i ? 0 : c > d.c[i - 1] ? d.v[i] : c < d.c[i - 1] ? -d.v[i] : 0); },
  vwap(d, day) { let pv = 0, v = 0, cur = null; return d.c.map((c, i) => { const k = day(i); if (k !== cur) { cur = k; pv = v = 0; } pv += (d.h[i] + d.l[i] + c) / 3 * d.v[i]; v += d.v[i]; return v ? pv / v : null; }); },
  supertrend(d, n, m) { const atr = TA.atr(d, n), up = [], dn = []; let fu = null, fl = null, dir = 1;
    for (let i = 0; i < d.c.length; i++) { if (atr[i] == null) { up.push(null); dn.push(null); continue; }
      const mid = (d.h[i] + d.l[i]) / 2, bu = mid + m * atr[i], bl = mid - m * atr[i], pc = d.c[i - 1];
      fu = fu == null || bu < fu || pc > fu ? bu : fu; fl = fl == null || bl > fl || pc < fl ? bl : fl;
      dir = d.c[i] > fu ? 1 : d.c[i] < fl ? -1 : dir; up.push(dir > 0 ? fl : null); dn.push(dir < 0 ? fu : null); }
    return { up, dn }; },
  heikin(d) { const o = [], h = [], l = [], c = []; for (let i = 0; i < d.c.length; i++) { c[i] = (d.o[i] + d.h[i] + d.l[i] + d.c[i]) / 4; o[i] = i ? (o[i - 1] + c[i - 1]) / 2 : (d.o[i] + d.c[i]) / 2; h[i] = Math.max(d.h[i], o[i], c[i]); l[i] = Math.min(d.l[i], o[i], c[i]); } return { ...d, o, h, l, c }; },
};
// Each indicator: label, default settings (p), where it draws (own pane or over the price) and its output lines.
// An output is { n: legend name, d: values, c: colour, t: "line" | "hist", cs: per-bar colours, w: width, dash }.
const GREEN = "rgba(46,166,107,.9)", RED = "rgba(229,83,75,.9)";
const IND = {
  sma: { name: "SMA", full: "Simple moving average", p: { n: 50 }, out: (d, p, c) => [{ n: `SMA ${p.n}`, d: TA.sma(d.c, p.n), c }] },
  ema: { name: "EMA", full: "Exponential moving average", p: { n: 20 }, out: (d, p, c) => [{ n: `EMA ${p.n}`, d: TA.ema(d.c, p.n), c }] },
  bb: { name: "Bollinger", full: "Bollinger bands", p: { n: 20, k: 2 }, out: (d, p, c) => { const m = TA.sma(d.c, p.n), s = TA.std(d.c, p.n);
    return [{ n: "BB upper", d: m.map((v, i) => v == null ? null : v + p.k * s[i]), c }, { n: "mid", d: m, c, dash: true }, { n: "lower", d: m.map((v, i) => v == null ? null : v - p.k * s[i]), c }]; } },
  supertrend: { name: "Supertrend", full: "Supertrend (trend-following stop)", p: { n: 10, k: 3 }, out: (d, p) => { const s = TA.supertrend(d, p.n, p.k);
    return [{ n: "ST up", d: s.up, c: GREEN, w: 2, gaps: true }, { n: "ST down", d: s.dn, c: RED, w: 2, gaps: true }]; } },
  vwap: { name: "VWAP", full: "VWAP (intraday only)", p: {}, intraday: true, out: (d, p, c) => [{ n: "VWAP", d: TA.vwap(d, i => Math.floor(d.t[i] / 86400)), c }] },
  vol: { name: "Volume", full: "Volume", p: {}, out: d => [{ n: "Vol", t: "hist", vol: true, d: d.v, cs: d.c.map((c, i) => c >= d.o[i] ? "rgba(46,166,107,.45)" : "rgba(229,83,75,.45)") }] },
  rsi: { name: "RSI", full: "RSI (relative strength index)", p: { n: 14 }, pane: true, lines: [30, 70], out: (d, p, c) => [{ n: `RSI ${p.n}`, d: TA.rsi(d.c, p.n), c }] },
  macd: { name: "MACD", full: "MACD", p: { f: 12, s: 26, g: 9 }, pane: true, out: (d, p, c) => { const m = TA.macd(d.c, p.f, p.s, p.g);
    return [{ n: "Hist", t: "hist", d: m.hist, cs: m.hist.map(v => v >= 0 ? "rgba(46,166,107,.6)" : "rgba(229,83,75,.6)") }, { n: "MACD", d: m.line, c }, { n: "Signal", d: m.sig, c: "#d9a441" }]; } },
  stoch: { name: "Stochastic", full: "Stochastic oscillator", p: { n: 14, m: 3 }, pane: true, lines: [20, 80], out: (d, p, c) => { const s = TA.stoch(d, p.n, p.m); return [{ n: "%K", d: s.k, c }, { n: "%D", d: s.d, c: "#d9a441" }]; } },
  adx: { name: "ADX", full: "ADX (trend strength, with +DI / -DI)", p: { n: 14 }, pane: true, lines: [20], out: (d, p, c) => { const a = TA.adx(d, p.n); return [{ n: `ADX ${p.n}`, d: a.adx, c, w: 2 }, { n: "+DI", d: a.pdi, c: GREEN }, { n: "-DI", d: a.mdi, c: RED }]; } },
  atr: { name: "ATR", full: "ATR (average true range)", p: { n: 14 }, pane: true, out: (d, p, c) => [{ n: `ATR ${p.n}`, d: TA.atr(d, p.n), c }] },
  obv: { name: "OBV", full: "On-balance volume", p: {}, pane: true, out: (d, p, c) => [{ n: "OBV", d: TA.obv(d), c, big: true }] },
};
const PLABEL = { n: "period", k: "×", f: "fast", s: "slow", g: "signal", m: "smooth" };
const PALETTE = ["#4c9be8", "#d9a441", "#a78bfa", "#f472b6", "#34d399", "#fb923c", "#22d3ee"];
const TFS = [["5m", "5m"], ["15m", "15m"], ["1h", "1h"], ["1d", "D"], ["1wk", "W"], ["1mo", "M"]];
const DEFAULT_IND = [{ k: "vol", p: {} }, { k: "sma", p: { n: 50 }, c: "#4c9be8" }, { k: "sma", p: { n: 200 }, c: "#d9a441" }, { k: "rsi", p: { n: 14 }, c: "#a78bfa" }];
const store = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem(k)); localStorage.setItem(k, JSON.stringify(v)); } catch (e) { return null; } };

async function chartView(sym) {
  const S = STATE.cv || (STATE.cv = { tf: store("chartTf") || "1d", type: store("chartType") || "candles", log: false, ind: store("chartInd") || DEFAULT_IND, cache: {} });
  sym = sym || store("chartSym") || "^NSEI";
  S.ind = S.ind.filter(x => IND[x.k]);
  view.innerHTML = `<div class="cvbar">
      <input id="cvs" list="cvl" placeholder="Symbol" autocomplete="off" title="Type a name or ticker, then Enter" style="width:150px"><datalist id="cvl"></datalist>
      <span class="tabs" id="cvtf">${TFS.map(([k, l]) => `<button data-tf="${k}">${l}</button>`).join("")}</span>
      <select id="cvty" title="Chart type"><option value="candles">Candles</option><option value="heikin">Heikin Ashi</option><option value="bars">Bars</option><option value="line">Line</option><option value="area">Area</option></select>
      <select id="cvadd"><option value="">+ Indicator</option>${Object.entries(IND).map(([k, v]) => `<option value="${k}">${v.full}</option>`).join("")}</select>
      <button id="cvlvl" title="Then click the chart at the price where you want a horizontal line">+ Price level</button>
      <button id="cvplan" title="Show today&#39;s Buy / Sell / Hold verdict, and draw the levels for the decision you pick (from daily candles)">Verdict and plan</button>
      <button id="cvlog" title="Logarithmic price scale: equal percentage moves look equal">Log</button>
      <button id="cvfit" title="Show all the candles">Fit</button><button id="cvfs">Full screen</button>
      <a id="cvopen" class="note" style="margin-left:auto;color:var(--blue)"></a></div>
    <div id="cvchips" class="cvchips"></div>
    <div id="cvpl" class="cvpl hidden"></div>
    <div class="card cvcard" id="cvcard"><div id="cvleg" class="cvleg"></div><div id="lwc" class="lwc"><div class="spin">Loading candles…</div></div></div>
    <div id="cvguide"></div>
    <p class="note" id="cvnote" style="margin-top:8px"></p>`;
  const cs = $("#cvs"); cs.value = sym.replace(".NS", "");
  let st; cs.oninput = () => { clearTimeout(st); st = setTimeout(async () => { if (!cs.value.trim()) return;
    try { const r = await api("/api/search?q=" + encodeURIComponent(cs.value)); const dl = $("#cvl"); if (dl) dl.innerHTML = r.slice(0, 12).map(x => `<option value="${esc((x.short || x.symbol).replace(".NS", ""))}">${esc(x.name)}</option>`).join(""); } catch (e) {} }, 200); };
  cs.onchange = cs.onkeydown = e => { if (e.type === "keydown" && e.key !== "Enter") return; const v = cs.value.trim(); if (v && v.toUpperCase() !== sym.replace(".NS", "")) location.hash = "#/chart/" + encodeURIComponent(v.toUpperCase()); };
  let D = null, main = null, plots = [], adding = false, PL = null;
  const planOn = () => store("chartPlan") !== false, planCache = S.plans || (S.plans = {});
  const planBox = () => { const el = $("#cvpl"); if (!el) return; el.classList.toggle("hidden", !planOn());
    $("#cvguide").innerHTML = "";
    if (!planOn()) return;
    if (!PL) return el.innerHTML = `<span class="muted">Working out today's verdict…</span>`;
    if (PL.error || !PL.available) return el.innerHTML = `<span class="neu">Trade plan: ${esc(PL.error || PL.reason)}</span>`;
    const open = store("chartGuide") !== false, side = planSide();
    el.innerHTML = `${planVerdict(PL)}<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">${planChoice(PL, cur(sym))}</div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center"><button id="cvuse" title="Replaces the indicators on the chart with the ones the verdict uses: SMA 20 / 50 / 200, Supertrend 10, 3, volume, RSI 14, MACD 12, 26, 9 and ADX 14">Put the ${PL.verdict.of} indicators on the chart</button>
        <button id="cvgd">${open ? "Hide" : "Show"} how each indicator voted, below the chart</button>
        <span class="note">${side ? "The lines on the chart are the levels for your choice. " : "Choose buy or sell to draw its levels on the chart. "}Dotted grey lines are support and resistance. <a href="#/stock/${encodeURIComponent(sym)}" style="color:var(--blue)">Full analysis →</a></span></div>`;
    $("#cvguide").innerHTML = open ? `<div class="card" style="margin-top:12px"><h3 style="margin:0 0 8px">How each indicator voted on ${esc(sym.replace(".NS", ""))}</h3>${planVotes(PL)}
      <details class="more" style="margin-top:12px"><summary>The full entry / stop-loss / exit checklist</summary>${planGuide(PL)}</details></div>` : "";
    planWire(el, () => { planBox(); build(); });
    $("#cvgd").onclick = () => { store("chartGuide", !open); planBox(); };
    $("#cvuse").onclick = () => { S.ind = PL.guide.chart.filter(x => IND[x.k]).map((x, i) => ({ k: x.k, p: { ...x.p }, ...(x.k === "vol" || x.k === "supertrend" ? {} : { c: PALETTE[i % PALETTE.length] }) })); chips(); build(); }; };
  const planLoad = async () => { if (!planOn()) return; const want = sym, key = sym + "|" + planQuery();
    if (!planCache[key]) { try { planCache[key] = await api(`/api/plan/${encodeURIComponent(want)}?${planQuery()}`); } catch (e) { if (e.auth) return; planCache[key] = { error: e.message }; } }
    if (want !== sym || !$("#lwc")) return; PL = planCache[key]; planBox(); build(); };
  const levels = () => store("chartLv:" + sym) || [];
  const fmt = (v, big) => v == null ? "-" : big || Math.abs(v) >= 1e7 ? (v / 1e7).toFixed(2) + " Cr" : Math.abs(v) >= 1e5 ? (v / 1e5).toFixed(2) + " L" : num(v, 2);
  const when = i => D.intraday ? new Date(D.t[i] * 1000).toISOString().slice(0, 16).replace("T", " ") : D.t[i];
  const legend = i => { const el = $("#cvleg"); if (!el || !D) return; i = i == null || i < 0 || i >= D.t.length ? D.t.length - 1 : i;
    const pc = i ? D.c[i - 1] : D.o[i], ch = D.c[i] / pc - 1;
    el.innerHTML = `<div><b>${esc(D.name)}</b> <span class="muted">${esc(D.symbol)} · ${esc(TFS.find(t => t[0] === S.tf)[1])} · ${esc(when(i))}</span></div>
      <div>O <b>${num(D.o[i])}</b> H <b>${num(D.h[i])}</b> L <b>${num(D.l[i])}</b> C <b>${num(D.c[i])}</b> ${spct(ch, 2)}</div>
      <div class="cvvals">${plots.map(p => `<span style="color:${p.c || "var(--muted)"}">${esc(p.n)} ${fmt(p.d[i], p.vol || p.big)}</span>`).join("")}</div>`; };
  const build = () => {
    if (!D || !$("#lwc")) return;
    const L = LightweightCharts, keep = STATE.lwc && STATE.lwcKey === sym + S.tf ? STATE.lwc.timeScale().getVisibleLogicalRange() : null;
    if (STATE.lwc) STATE.lwc.remove();
    $("#lwc").innerHTML = "";     // every indicator pane gets room: the chart grows past the window instead of squeezing the price
    $("#lwc").style.minHeight = 420 + 130 * S.ind.filter(x => IND[x.k].pane).length + "px";
    const chart = STATE.lwc = L.createChart($("#lwc"), { autoSize: true,
      layout: { background: { type: L.ColorType.Solid, color: css("--panel") }, textColor: css("--muted"), fontFamily: "system-ui,sans-serif", panes: { separatorColor: css("--line"), enableResize: true } },
      grid: { vertLines: { color: css("--grid") }, horzLines: { color: css("--grid") } }, crosshair: { mode: L.CrosshairMode.Normal },
      rightPriceScale: { borderColor: css("--line") },
      timeScale: { borderColor: css("--line"), timeVisible: D.intraday, secondsVisible: false, rightOffset: 6 } });
    STATE.lwcKey = sym + S.tf;
    const src = S.type === "heikin" ? TA.heikin(D) : D, up = css("--green"), dn = css("--red");
    const ohlc = D.t.map((t, i) => ({ time: t, open: src.o[i], high: src.h[i], low: src.l[i], close: src.c[i] })), line = D.t.map((t, i) => ({ time: t, value: D.c[i] }));
    main = S.type === "line" ? chart.addSeries(L.LineSeries, { color: css("--accent"), lineWidth: 2 })
      : S.type === "area" ? chart.addSeries(L.AreaSeries, { lineColor: css("--accent"), topColor: "rgba(94,234,212,.28)", bottomColor: "rgba(94,234,212,0)", lineWidth: 2 })
      : S.type === "bars" ? chart.addSeries(L.BarSeries, { upColor: up, downColor: dn })
      : chart.addSeries(L.CandlestickSeries, { upColor: up, downColor: dn, borderUpColor: up, borderDownColor: dn, wickUpColor: up, wickDownColor: dn });
    main.setData(S.type === "line" || S.type === "area" ? line : ohlc);
    plots = []; let pane = 0;
    S.ind.forEach(x => { const def = IND[x.k]; if (def.intraday && !D.intraday) return;
      const at = def.pane ? ++pane : 0, quiet = { priceLineVisible: false, lastValueVisible: !!def.pane, crosshairMarkerVisible: false };
      def.out(D, x.p, x.c).forEach((o, j) => { let s;
        const pts = D.t.map((t, i) => o.d[i] == null ? (o.gaps ? { time: t } : null) : { time: t, value: o.d[i], ...(o.cs ? { color: o.cs[i] } : {}) }).filter(Boolean);
        if (o.t === "hist") { s = chart.addSeries(L.HistogramSeries, { ...quiet, lastValueVisible: false, ...(o.vol ? { priceScaleId: "vol", priceFormat: { type: "volume" } } : {}) }, at);
          if (o.vol) s.priceScale().applyOptions({ scaleMargins: { top: .82, bottom: 0 } }); }
        else s = chart.addSeries(L.LineSeries, { ...quiet, color: o.c, lineWidth: o.w || 1.5, lineStyle: o.dash ? L.LineStyle.Dashed : L.LineStyle.Solid, ...(o.big ? { priceFormat: { type: "volume" } } : {}) }, at);
        s.setData(pts);
        if (!j) (def.lines || []).forEach(v => s.createPriceLine({ price: v, color: css("--muted"), lineWidth: 1, lineStyle: L.LineStyle.Dotted, axisLabelVisible: false }));
        plots.push(o); }); });
    chart.panes().forEach((p, i) => p.setStretchFactor(i ? 1 : 3.2));
    // Log scale for the price pane only (oscillators go below zero). Set after the other panes exist: a pane made later would inherit it.
    if (S.log) main.priceScale().applyOptions({ mode: L.PriceScaleMode.Logarithmic });
    levels().forEach(v => main.createPriceLine({ price: v, color: css("--amber"), lineWidth: 1, lineStyle: L.LineStyle.Dashed, axisLabelVisible: true }));
    if (planOn() && PL && PL.available) { const side = planSide(), drawn = [], pl = (price, color, title, style, label = true) => { if (label) drawn.push(price); main.createPriceLine({ price, color, title, lineWidth: 1, lineStyle: style, axisLabelVisible: label }); };
      PL.levels.resistance.forEach(x => pl(x.price, css("--muted"), "Resistance", L.LineStyle.Dotted, false));
      PL.levels.support.forEach(x => pl(x.price, css("--muted"), "Support", L.LineStyle.Dotted, false));
      const b = PL.trades.buy, x = PL.trades.sell;      // only the levels for the decision the reader picked
      if (side === "buy" && b.available) { pl(b.entry, css("--blue"), "Entry", L.LineStyle.Solid); pl(b.stop, css("--red"), "Stop-loss", L.LineStyle.Solid); pl(b.target, css("--green"), "Target", L.LineStyle.Solid); }
      if (side === "sell") { if (x.action === "now") pl(x.exit, css("--red"), "Sell now", L.LineStyle.Solid); else if (x.exit) pl(x.exit, css("--green"), "Take profit", L.LineStyle.Solid);
        if (x.stop) pl(x.stop, css("--amber"), "Sell below (trailing stop)", L.LineStyle.Solid);
        if (x.floor) pl(x.floor, css("--red"), "Trend ends below", L.LineStyle.Dashed); }
      // price lines do not stretch the scale on their own: keep the drawn levels in view
      if (drawn.length) main.applyOptions({ autoscaleInfoProvider: orig => { const r = orig(); if (r && r.priceRange) { r.priceRange.minValue = Math.min(r.priceRange.minValue, ...drawn); r.priceRange.maxValue = Math.max(r.priceRange.maxValue, ...drawn); } return r; } }); }
    const n = D.t.length; chart.timeScale().setVisibleLogicalRange(keep || { from: Math.max(0, n - 190), to: n + 6 });
    chart.subscribeCrosshairMove(e => legend(e.logical == null ? null : Math.round(e.logical)));
    chart.subscribeClick(e => { if (!adding || !e.point || (e.paneIndex ?? 0) !== 0) return; const v = main.coordinateToPrice(e.point.y); if (v == null) return;
      store("chartLv:" + sym, [...levels(), +v.toFixed(2)].sort((a, b) => a - b)); adding = false; chips(); build(); });
    legend();
  };
  const chips = () => {
    store("chartInd", S.ind);
    $("#cvlvl").classList.toggle("on", adding); $("#cvlvl").textContent = adding ? "Click on the chart…" : "+ Price level";
    $("#cvlog").classList.toggle("on", S.log); $("#cvplan").classList.toggle("on", planOn());
    $("#cvtf").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.tf === S.tf));
    $("#cvchips").innerHTML = S.ind.map((x, i) => { const def = IND[x.k], off = def.intraday && D && !D.intraday;
      return `<span class="chip${off ? " off" : ""}" title="${esc(def.full)}${off ? ": shown on 5m, 15m and 1h only" : ""}">${x.c ? `<input type="color" value="${x.c}" data-i="${i}" title="Colour">` : ""}${def.name}
        ${Object.keys(x.p).map(k => `<label>${PLABEL[k]}<input type="number" min="1" max="500" step="${k === "k" ? .5 : 1}" value="${x.p[k]}" data-i="${i}" data-p="${k}"></label>`).join("")}<button class="link" data-rm="${i}" title="Remove">×</button></span>`; }).join("")
      + levels().map((v, i) => `<span class="chip lv" title="Your price level">― ${num(v)}<button class="link" data-lv="${i}" title="Remove">×</button></span>`).join("")
      + (S.ind.length || levels().length ? "" : `<span class="note">No indicators. Add one from the “+ Indicator” menu.</span>`);
  };
  const load = async () => {
    const key = sym + "|" + S.tf, token = STATE.cvLoad = Symbol();
    try { D = S.cache[key] || (S.cache[key] = await api(`/api/candles/${encodeURIComponent(sym)}?tf=${S.tf}`)); }
    catch (e) { if (STATE.cvLoad === token && $("#lwc") && !e.auth) { D = null; $("#lwc").innerHTML = `<div class="spin neg">${esc(e.message)}</div>`; $("#cvleg").innerHTML = ""; } return; }
    if (STATE.cvLoad !== token || !$("#lwc")) return;
    sym = D.symbol; store("chartSym", sym);
    const o = $("#cvopen"); o.href = "#/stock/" + encodeURIComponent(sym); o.textContent = sym.startsWith("^") ? "" : "Signals and fundamentals for " + sym.replace(".NS", "") + " →";
    $("#cvnote").textContent = `${D.t.length} candles from Yahoo Finance${D.mode === "demo" ? " (demo: made-up prices)" : ""}, delayed by 15 minutes or more${D.intraday ? "; times are exchange local time. Yahoo keeps about a month of 5-minute, 60 days of 15-minute and a year of hourly candles" : "; daily prices are adjusted for splits and dividends"}. Scroll to zoom, drag to pan, drag the line between panes to resize them. Indicators and price levels are saved in this browser.`;
    PL = planCache[sym + "|" + planQuery()] || null;
    chips(); build(); planBox(); planLoad();
  };
  $("#cvty").value = S.type;
  $("#cvty").onchange = e => { S.type = e.target.value; store("chartType", S.type); build(); };
  $("#cvtf").onclick = e => { const tf = e.target.dataset.tf; if (!tf || tf === S.tf) return; S.tf = tf; store("chartTf", tf); chips(); load(); };
  $("#cvadd").onchange = e => { const k = e.target.value; e.target.value = ""; if (!k) return;
    const used = new Set(S.ind.map(x => x.c)); S.ind.push({ k, p: { ...IND[k].p }, ...(k === "vol" || k === "supertrend" ? {} : { c: PALETTE.find(c => !used.has(c)) || PALETTE[S.ind.length % PALETTE.length] }) }); chips(); build(); };
  $("#cvlvl").onclick = () => { adding = !adding; chips(); };
  $("#cvlog").onclick = () => { S.log = !S.log; chips(); build(); };
  $("#cvplan").onclick = () => { store("chartPlan", !planOn()); chips(); planBox(); PL ? build() : planOn() && planLoad(); };
  $("#cvfit").onclick = () => STATE.lwc && STATE.lwc.timeScale().fitContent();
  $("#cvfs").onclick = () => document.fullscreenElement ? document.exitFullscreen() : $("#cvcard").requestFullscreen?.();
  $("#cvchips").onclick = e => { const rm = e.target.dataset.rm, lv = e.target.dataset.lv;
    if (rm != null) { S.ind.splice(+rm, 1); chips(); build(); }
    if (lv != null) { store("chartLv:" + sym, levels().filter((_, i) => i !== +lv)); chips(); build(); } };
  $("#cvchips").onchange = e => { const x = S.ind[+e.target.dataset.i]; if (!x) return;
    if (e.target.type === "color") x.c = e.target.value; else { const v = +e.target.value; if (!(v > 0)) return chips(); x.p[e.target.dataset.p] = e.target.dataset.p === "k" ? v : Math.round(v); }
    store("chartInd", S.ind); build(); };
  STATE.onTheme = build;
  chips();
  await load();
}

// ---------------------------------------------------------------- watchlist
async function watchlistView() {
  spin("Loading watchlist…");
  const rows = await api("/api/watchlist");
  view.innerHTML = `<h2>Watchlist</h2><p class="sub">Stocks you're tracking. Add from any stock page with ☆.</p>` + (rows.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Price</th><th>1D</th><th>Upside to fair value</th><th>Score</th><th>Long</th><th>Medium</th><th>Short</th><th></th></tr></thead><tbody>
  ${rows.map(r => r.error ? `<tr><td>${esc(r.symbol)}</td><td colspan="8" class="neg">No data</td></tr>` : `<tr class="click" data-s="${esc(r.symbol)}"><td><b>${esc(r.symbol.replace(".NS", ""))}</b> <span class="muted">${esc(r.name)}</span></td><td>${num(r.price)}</td><td>${spct(r.change_1d)}</td><td>${spct(r.upside, 0)}</td>
  <td style="color:${scoreColor(r.score)}">${num(r.score, 0)}</td><td>${sigBadge(r.signals.long.signal)}</td><td>${sigBadge(r.signals.medium.signal)}</td><td>${sigBadge(r.signals.short.signal)}</td><td><button class="link" data-rm="${esc(r.symbol)}">remove</button></td></tr>`).join("")}</tbody></table></div>` : `<div class="card neu">Nothing here yet. Open a stock and press “Add to watchlist”.</div>`);
  view.onclick = async e => { const rm = e.target.dataset.rm; if (rm) { e.stopPropagation(); await api("/api/watchlist/" + encodeURIComponent(rm), { method: "DELETE" }); STATE.wl.delete(rm); return watchlistView(); }
    const t = e.target.closest("tr[data-s]"); if (t) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); };
}

// ---------------------------------------------------------------- portfolio
async function portfolioView() {
  spin("Loading portfolio…");
  const p = await api("/api/portfolio"), T = p.totals, pre = JSON.parse(sessionStorage.getItem("prefill") || "null");
  sessionStorage.removeItem("prefill");
  view.innerHTML = `<h2>Portfolio &amp; decision journal</h2><p class="sub">Record every buy with the reason. The honest test of a stock-picker: are you beating a plain Nifty 50 index fund? ${STATE.auth ? "Saved to your account." : "Data stays on this computer."}</p>
  ${p.warnings.map(w => `<div class="warn">${esc(w)}</div>`).join("")}
  ${p.holdings.length ? `<div class="grid g4" style="margin-bottom:14px">
    <div class="card stat"><div class="l">Invested</div><div class="v">${money(T.invested)}</div></div>
    <div class="card stat"><div class="l">Current value</div><div class="v">${money(T.value)}</div></div>
    <div class="card stat"><div class="l">Your return</div><div class="v">${spct(T.pnl_pct)}</div></div>
    <div class="card stat"><div class="l">Same money in Nifty 50</div><div class="v">${spct(T.nifty_pct)}</div></div>
    <div class="card stat"><div class="l">You vs Nifty</div><div class="v">${T.alpha == null ? "-" : (T.alpha >= 0 ? "<span class=pos>Ahead " : "<span class=neg>Behind ") + money(Math.abs(T.alpha * T.invested)) + "</span>"}</div></div></div>` : ""}
  <div class="card" style="margin-bottom:14px"><h3>Add a purchase</h3><form id="pf" class="filters" style="margin:0">
    <label>Ticker<input name="symbol" required value="${esc(pre?.symbol || "")}" placeholder="TCS" style="width:130px"></label>
    <label>Quantity<input name="qty" type="number" step="any" required style="width:90px"></label>
    <label>Buy price<input name="price" type="number" step="any" required value="${pre ? num(pre.price, 2).replace(/,/g, "") : ""}" style="width:110px"></label>
    <label>Date<input name="date" type="date" required value="${new Date().toISOString().slice(0, 10)}"></label>
    <label style="flex:1;min-width:220px">Why did I buy? (thesis)<input name="note" placeholder="e.g. strong ROE, below fair value, I understand the business"></label>
    <button class="primary">Add</button></form></div>
  ${p.holdings.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Qty</th><th>Buy</th><th>Now</th><th>Value</th><th>P&amp;L</th><th>vs Nifty</th><th>Weight</th><th>Long</th><th>Thesis</th><th></th></tr></thead><tbody>
  ${p.holdings.map(h => h.error ? `<tr><td>${esc(h.symbol)}</td><td colspan="10" class="neg">${esc(h.error)}</td></tr>` : `<tr><td><a href="#/stock/${encodeURIComponent(h.symbol)}" style="color:var(--text)"><b>${esc(h.symbol.replace(".NS", ""))}</b></a><div class="muted">${esc(h.date)}</div></td><td>${num(h.qty, 0)}</td><td>${num(h.price)}</td><td>${num(h.current)}</td><td>${money(h.value)}</td>
  <td>${spct(h.pnl_pct)}</td><td>${spct(h.alpha)}</td><td>${pct(h.weight, 0)}</td><td>${sigBadge(h.signals.long)}</td><td style="white-space:normal;max-width:260px" class="muted">${esc(h.note)}</td><td><button class="link" data-del="${h.id}">delete</button></td></tr>`).join("")}</tbody></table></div><p class="note">${esc(p.note)}</p>` : `<div class="card neu">No holdings yet.</div>`}`;
  $("#pf").onsubmit = async e => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    try { await api("/api/portfolio", post(f)); portfolioView(); } catch (er) { if (!er.auth) alert(er.message); } };
  view.onclick = async e => { const id = e.target.dataset.del; if (id && confirm("Delete this entry?")) { await api("/api/portfolio/" + id, { method: "DELETE" }); portfolioView(); } };
}

// ---------------------------------------------------------------- backtest
async function backtestView() {
  view.innerHTML = `<h2>Strategy backtest: momentum</h2><p class="sub">Each month, buy the N strongest stocks by past return (skipping the latest month), equal weight, then compare with the Nifty 50 index. Momentum is one of the best-documented stock-picking effects: this lets you check it on your own universe.</p>
  <div class="filters"><label>Universe<select id="bg">${STATE.groups.map(g => `<option>${esc(g)}</option>`).join("")}</select></label><label>Stocks held<input id="bn" type="number" value="10" min="3" max="30" style="width:80px"></label>
  <label>Lookback (months)<input id="bl" type="number" value="6" min="1" max="12" style="width:80px"></label><button class="primary" id="brun">Run backtest</button></div><div id="bout"></div>`;
  const run = async () => { $("#bout").innerHTML = `<div class="spin">Running… (downloads up to 10 years of prices the first time)</div>`;
    try { const b = await api(`/api/backtest/momentum?top_n=${$("#bn").value}&lookback_months=${$("#bl").value}&group=${encodeURIComponent($("#bg").value)}`);
      if (b.error) return $("#bout").innerHTML = `<div class="card neg">${esc(b.error)}</div>`;
      const rowm = (l, m) => `<tr><td>${l}</td><td>${spct(m.cagr)}</td><td>${num(m.total_return, 2)}x−1</td><td class="neg">${pct(m.max_drawdown, 0)}</td><td>${pct(m.volatility, 0)}</td><td>${num(m.sharpe, 2)}</td></tr>`;
      $("#bout").innerHTML = `<div class="card"><div class="chartbox"><canvas id="bc"></canvas></div></div>
      <div class="tablewrap" style="margin-top:14px"><table><thead><tr><th></th><th>CAGR</th><th>Total return</th><th>Max drawdown</th><th>Volatility</th><th>Sharpe</th></tr></thead><tbody>
      ${rowm("Momentum top " + b.params.top_n, b.strategy)}${rowm("Equal-weight universe (" + b.universe_size + " stocks)", b.equal_weight)}${rowm("Nifty 50 index", b.nifty)}</tbody></table></div>
      <div class="card" style="margin-top:14px"><h3>Current momentum picks</h3>${b.holdings_now.map(s => `<a class="pill" href="#/stock/${encodeURIComponent(s)}">${esc(s.replace(".NS", ""))}</a>`).join("")}</div>
      <div class="card" style="margin-top:14px"><h3>Read this before trusting the result</h3><ul class="reasons">${b.caveats.map(c => `<li class="neg">${esc(c)}</li>`).join("")}</ul></div>`;
      const s = b.series; chart($("#bc"), { type: "line", data: { labels: s.dates, datasets: [{ label: "Momentum", data: s.strategy, borderColor: css("--accent"), themed: "--accent", pointRadius: 0, borderWidth: 1.8 },
        { label: "Equal-weight universe", data: s.equal_weight, borderColor: css("--muted"), themed: "--muted", pointRadius: 0, borderWidth: 1.2 }, { label: "Nifty 50", data: s.nifty, borderColor: "#d9a441", pointRadius: 0, borderWidth: 1.2 }] }, options: baseOpts() });
    } catch (e) { $("#bout").innerHTML = `<div class="card neg">${esc(e.message)}</div>`; } };
  $("#brun").onclick = () => { killCharts(); run(); }; run();
}

// ---------------------------------------------------------------- IPO desk
// Open, upcoming and recently listed IPOs. For each issue that can still be applied for: a rule-based verdict on listing
// gains, the profit on one lot at the grey-market price, what-if scenarios and a rough chance of allotment.
const dm = s => s ? new Date(s + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "TBA";
const smoney = x => x == null ? "-" : `<span class="${x >= 0 ? "pos" : "neg"}">${x >= 0 ? "+" : "−"}${money(Math.abs(x))}</span>`;
const times = x => x == null ? "-" : num(x, x >= 10 ? 1 : 2) + "x";
async function ipoView(refresh) {
  spin("Loading IPOs…");
  const d = await api("/api/ipo" + (refresh ? "?refresh=true" : ""));
  const P = STATE.ipo || (STATE.ipo = { board: "", open: null, apps: 1, detail: {} });
  const R = d.rules, all = [...d.open, ...d.upcoming, ...d.closed, ...d.listed], by = Object.fromEntries(all.map(r => [r.slug, r]));
  const band = r => r.price_max == null ? "TBA" : r.price_min && r.price_min !== r.price_max ? `${num(r.price_min, 0)}–${num(r.price_max, 0)}` : num(r.price_max, 0);
  const name = r => `<td><b>${esc(r.name)}</b> <span class="muted">${esc(r.sector || "")}</span></td><td class="muted">${r.board === "SME" ? "SME" : "Main"}</td>`;
  const gmp = r => r.gmp == null ? `<td class="muted">no quote</td>` : `<td title="Updated ${esc(r.gmp_updated_label || "?")}">₹${num(r.gmp, r.gmp % 1 ? 1 : 0)} ${spct(r.gmp_pct)}</td>`;
  const est = r => `<td>${r.plan ? num(r.plan.listing, 0) : "-"}</td>`, net = r => `<td>${r.plan ? smoney(r.plan.net) : "-"}</td>`;
  const verd = r => `<td>${r.verdict ? `<span class="sig ${r.verdict}">${r.verdict}</span>` : ""}</td>`;
  const left = r => r.days_to_close == null ? "" : r.days_to_close <= 0 ? ` <span class="neg">last day</span>` : ` <span class="muted">${r.days_to_close}d left</span>`;
  const T = {
    open: ["Open now: you can apply today", "No IPO is open for bidding today.",
      ["Issue", "Board", "Closes", "Price band ₹", "Minimum", "GMP", "Est. listing", "Subscribed", "Profit / lot", "Verdict"],
      r => `${name(r)}<td>${dm(r.close_date)}${left(r)}</td><td>${band(r)}</td><td>${money(r.min_investment)}</td>${gmp(r)}${est(r)}<td>${times(r.subscription)}</td>${net(r)}${verd(r)}`],
    upcoming: ["Upcoming", "No upcoming IPO has been announced.",
      ["Issue", "Board", "Opens", "Price band ₹", "Minimum", "GMP", "Est. listing", "Profit / lot", "Verdict"],
      r => `${name(r)}<td>${r.dates_tba ? `<span class="muted">dates TBA</span>` : dm(r.open_date) + " – " + dm(r.close_date)}</td><td>${band(r)}</td><td>${money(r.min_investment)}</td>${gmp(r)}${est(r)}${net(r)}${verd(r)}`],
    closed: ["Bidding closed: waiting for allotment and listing", "Nothing is between closing and listing right now.",
      ["Issue", "Board", "Allotment", "Listing", "Issue price ₹", "GMP", "Est. listing", "Subscribed", "Profit / lot if allotted"],
      r => `${name(r)}<td>${dm(r.allotment_date)}</td><td>${dm(r.listing_date)}</td><td>${num(r.price, 0)}</td>${gmp(r)}${est(r)}<td>${times(r.subscription)}</td>${net(r)}`],
    listed: ["Recently listed: what actually happened", "No listings in the data window.",
      ["Issue", "Board", "Listed", "Issue price ₹", "Listing price", "Listing gain", "Profit / lot", "Subscribed", "Price now", "Since issue"],
      r => `${name(r)}<td>${dm(r.listing_date)}</td><td>${num(r.price, 0)}</td><td>${num(r.listing_price)}</td><td>${spct(r.listing_gain)}</td>${net(r)}<td>${times(r.subscription)}</td><td>${num(r.cmp)}</td><td>${spct(r.current_gain)}</td>`],
  };
  const tr = d.track, trk = t => t.n ? `${Math.round(t.positive * t.n)} of ${t.n} listed above the issue price · median ${spct(t.median)} · best ${spct(t.best, 0)} · worst ${spct(t.worst, 0)}` : "no listings in the data window";
  const section = k => { const [title, empty, cols, cells] = T[k], rows = d[k].filter(r => !P.board || r.board === P.board);
    return `<h3 style="margin-top:18px">${title} <span class="muted">(${rows.length})</span></h3>` + (rows.length ? `<div class="tablewrap" style="max-height:none"><table><thead><tr>${cols.map(c => `<th style="cursor:default">${c}</th>`).join("")}</tr></thead><tbody>
      ${rows.map(r => `<tr class="click${P.open === r.slug ? " me" : ""}" data-ipo="${esc(r.slug)}">${cells(r)}</tr>${P.open === r.slug ? `<tr class="ipod"><td colspan="${cols.length}">${detail(r)}</td></tr>` : ""}`).join("")}</tbody></table></div>` : `<div class="card neu">${empty}</div>`); };
  const chance = r => { const x = P.detail[r.slug], sub = x?.retail ?? r.subscription, n = Math.max(1, Math.round(+P.apps || 1));
    if (!r.plan || sub == null) return `<p class="neu">Needs a grey-market quote and a subscription figure, so check back once bidding is under way.</p>`;
    const p = sub > 1 ? 1 / sub : 1, any = 1 - Math.pow(1 - p, n);
    return `<div class="kv"><span>${x?.retail != null ? "Retail subscription" : "Overall subscription (retail not loaded)"}</span><span>${times(sub)}</span>
      <span>Chance per application</span><span>${pct(p, p < .1 ? 1 : 0)}</span><span>Chance of at least one lot from ${n} application${n > 1 ? "s" : ""}</span><span>${pct(any, any < .1 ? 1 : 0)}</span>
      <span>Profit if one lot is allotted</span><span>${smoney(r.plan.net)}</span><span><b>Average profit over many such IPOs</b></span><span><b>${smoney(n * p * r.plan.net)}</b></span></div>`; };
  const detail = r => { const p = r.plan, x = P.detail[r.slug];
    return `<div class="grid g3">
    <div class="card">${r.verdict ? `<div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">Apply for listing gains?</h3><span class="sig ${r.verdict}">${r.verdict}</span></div>
        <div class="note">Confidence: <b>${esc(r.confidence)}</b></div><ul class="reasons">${r.reasons.map(([t, tx]) => `<li class="${t}">${esc(tx)}</li>`).join("")}</ul>`
      : r.status === "closed" ? `<h3>Bidding is over</h3><p class="note">Allotment is due on <b>${dm(r.allotment_date)}</b> and listing on <b>${dm(r.listing_date)}</b>. If you applied, check the registrar's allotment page that evening; money for shares you did not get is unblocked automatically.</p>
        <p class="note">${r.gmp == null ? "There is no grey-market quote." : r.gmp > 0 ? `The grey market currently prices the listing ${pct(r.gmp_pct)} above the issue price. Decide before listing day whether you will sell at the open or hold, and at what price you would change your mind.` : "The grey market currently expects a listing at or below the issue price. If you are allotted, decide beforehand how much loss you will accept before selling."}</p>`
      : `<h3>How it listed</h3><p class="note">Opened at ₹${num(r.listing_price)} on ${dm(r.listing_date)}, ${spct(r.listing_gain)} against the issue price of ₹${num(r.price, 0)}. Now ₹${num(r.cmp)}, ${spct(r.current_gain)} since issue.</p>`}
      <div class="kv" style="margin-top:10px"><span>Opens – closes</span><span>${dm(r.open_date)} – ${dm(r.close_date)}</span><span>Allotment</span><span>${dm(r.allotment_date)}</span><span>Listing</span><span>${dm(r.listing_date)}</span>
        <span>Issue size</span><span>${r.issue_size == null ? "-" : "₹" + num(r.issue_size, 0) + " Cr"}</span><span>Lot size</span><span>${num(r.lot_size, 0)} shares</span>
        ${r.gmp != null ? `<span>GMP updated</span><span>${esc(r.gmp_updated_label || "-")}</span>` : ""}</div>
      <p class="note" style="margin-top:8px"><a href="${esc(r.url)}" target="_blank" rel="noopener" style="color:var(--blue)">Company, financials and prospectus on IPO Guru ↗</a></p></div>
    <div class="card"><h3>${r.status === "listed" ? "One lot, sold at the listing price" : "If you are allotted one lot"}</h3>
      ${p ? `<div class="kv"><span>You pay (${num(r.lot_size, 0)} × ₹${num(r.price, 0)})</span><span>${money(p.invested)}</span><span>${r.status === "listed" ? "Listing price" : "Listing at issue price + GMP"}</span><span>₹${num(p.listing)}</span>
        <span>Gross profit</span><span>${smoney(p.gross)}</span><span>Selling charges</span><span>${money(p.costs)}</span><span><b>Net profit</b></span><span><b>${smoney(p.net)}</b> <span class="muted">${spct(p.return)}</span></span>
        <span>After ${pct(R.stcg, 0)} short-term gains tax</span><span>${smoney(p.after_tax)}</span></div>` : `<p class="neu">Needs a price band, a lot size and a grey-market quote.</p>`}
      ${r.scenarios ? `<table style="margin-top:10px"><thead><tr><th style="cursor:default">What if it…</th><th style="cursor:default">Lists at</th><th style="cursor:default">Net / lot</th></tr></thead><tbody>
        ${r.scenarios.map(s => `<tr><td style="white-space:normal">${esc(s.label)}</td><td>${num(s.listing)}</td><td>${smoney(s.net)}</td></tr>`).join("")}</tbody></table>` : ""}</div>
    <div class="card"><h3>Will you get any shares? (rough)</h3>
      ${r.status === "listed" ? `<p class="note">It was subscribed ${times(r.subscription)} overall. In a heavily oversubscribed issue most retail applicants got nothing, so the profit per lot above went only to the few who were allotted.</p>` : `
      <div class="filters" style="margin-bottom:8px"><label>Applications (one per PAN / demat account)<input id="ipon" type="number" min="1" max="20" value="${P.apps}" style="width:90px"></label>
        ${x ? "" : `<button id="ipox" data-slug="${esc(r.slug)}" title="Reads retail, NII and QIB subscription for this issue">Load retail subscription</button>`}</div>
      <div id="ipoc">${chance(r)}</div>
      ${x ? `<p class="note" style="margin-top:8px">Retail ${times(x.retail)} · NII ${times(x.nii)} · QIB ${times(x.qib)}${x.updated_label ? ` · ${esc(x.updated_label)}` : ""}</p>` : `<div id="ipoxe" class="note" style="margin-top:8px">${d.source === "live" ? "Loading the retail figure uses one of the day's data requests." : ""}</div>`}
      <p class="note">Chance ≈ 1 ÷ subscription once the issue is oversubscribed: retail allotment is then a lottery of one lot per applicant. Applying for more lots from one account does not improve it; separate accounts of family members do.</p>`}</div></div>`; };
  const draw = () => {
    view.innerHTML = `<h2>IPOs</h2><p class="sub">Mainboard and SME public issues: what is open, what is coming, and how recent listings turned out. Click an issue for the verdict, the profit on one lot and your chance of allotment.</p>
    ${d.source === "sample" ? `<div class="warn"><b>Sample data, not real IPOs</b> (${esc(d.reason)}). For live issues: get a free key at <a href="https://www.ipoguru.in/developer/login" target="_blank" rel="noopener" style="color:inherit">ipoguru.in/developer</a>, put <code>IPO_API_KEY=your_key</code> in the <code>.env</code> file (on Vercel: Project Settings › Environment Variables) and restart.</div>` : ""}
    ${d.stale ? `<div class="warn">Showing the last saved copy from ${esc(d.fetched_at)}. ${esc(d.stale)}</div>` : ""}
    <div class="grid g4" style="margin-bottom:14px">
      <div class="card stat"><div class="l">Open now</div><div class="v">${d.open.length}</div><div class="note">${d.open.filter(r => r.verdict === "APPLY").length} rated APPLY</div></div>
      <div class="card stat"><div class="l">Upcoming</div><div class="v">${d.upcoming.length}</div><div class="note">${d.upcoming.filter(r => !r.dates_tba).length} with dates</div></div>
      <div class="card stat"><div class="l">Waiting to list</div><div class="v">${d.closed.length}</div><div class="note">${d.closed.filter(r => r.gmp > 0).length} with a positive premium</div></div>
      <div class="card stat"><div class="l">Listed above issue price</div><div class="v">${tr.all.n ? pct(tr.all.positive, 0) : "-"}</div><div class="note">${tr.all.n ? `of ${tr.all.n} recent listings · median ${spct(tr.all.median)}` : "no recent listings"}</div></div></div>
    <div class="filters"><label>Board<select id="ipob"><option value="">Mainboard + SME</option><option>Mainboard</option><option>SME</option></select></label>
      <button id="ipor" title="Read the calendar again (at most once every 15 minutes)">Refresh</button>
      <span class="note" style="align-self:center">As of ${esc(d.fetched_at)}${d.remaining != null ? ` · ${num(d.remaining, 0)} data requests left today` : ""}</span></div>
    ${["open", "upcoming", "closed", "listed"].map(section).join("")}
    <div class="grid g2" style="margin-top:18px"><div class="card"><h3>How the verdict is decided</h3><ul class="reasons">
      <li class="pos"><b>APPLY:</b> grey-market premium of at least ${pct(R.apply_gmp.Mainboard, 0)} (${pct(R.apply_gmp.SME, 0)} for SME), or at least ${pct(R.ok_gmp, 0)} with the issue subscribed ${R.hot_sub}x or more.</li>
      <li class="neu"><b>MAYBE:</b> a moderate premium (${pct(R.ok_gmp, 0)} to ${pct(R.apply_gmp.Mainboard, 0)}), or a good one let down by weak last-day demand or a quote more than three days old.</li>
      <li class="neg"><b>AVOID:</b> premium under ${pct(R.ok_gmp, 0)} without strong demand, under ${pct(R.thin_gmp, 0)} in any case, or under ${R.weak_sub}x subscribed on the last day.</li>
      <li class="neu"><b>WAIT:</b> no dates, price band or grey-market quote yet.</li>
      <li class="neu"><b>Recent listings</b> — Mainboard: ${trk(tr.Mainboard)}. SME: ${trk(tr.SME)}.</li></ul></div>
    <div class="card"><h3>Read this before applying</h3><ul class="reasons">${d.notes.map(n => `<li class="neg">${esc(n)}</li>`).join("")}</ul></div></div>
    <p class="note" style="margin-top:12px">IPO data by <a href="${esc(d.credit.url)}" target="_blank" rel="noopener" style="color:var(--blue)">${esc(d.credit.text)}</a>${d.source === "sample" ? " once a key is set; the issues above are made up" : ""}. Verdicts and profit figures are this app's own rules applied to that data, not IPO Guru's view and not investment advice.</p>`;
    $("#ipob").value = P.board;
    $("#ipob").onchange = e => { P.board = e.target.value; draw(); };
    $("#ipor").onclick = () => ipoView(true);
    const n = $("#ipon"); if (n) n.oninput = () => { P.apps = n.value; $("#ipoc").innerHTML = chance(by[P.open]); };
    const x = $("#ipox"); if (x) x.onclick = async () => { x.disabled = true; const slug = x.dataset.slug;
      try { P.detail[slug] = await api("/api/ipo/" + encodeURIComponent(slug)); if (P.open === slug && $("#ipob")) draw(); }
      catch (e) { const el = $("#ipoxe"); if (el && !e.auth) { el.className = "neg"; el.textContent = e.message; } x.disabled = false; } };
  };
  if (P.open && !by[P.open]) P.open = null;
  draw();
  view.onclick = e => { if (e.target.closest(".ipod")) return; const t = e.target.closest("tr[data-ipo]"); if (!t) return;
    P.open = P.open === t.dataset.ipo ? null : t.dataset.ipo; draw(); };
}

// ---------------------------------------------------------------- swing lab
// Today's setups (breakout, pullback, oversold bounce) with a sized trade plan, a market check, and the Time Machine,
// which replays each setup on past candles and says in plain words whether it found an edge.
async function swingView() {
  const P = STATE.swing || (STATE.swing = { group: "", capital: +localStorage.getItem("swingCapital") || 500000, risk: +localStorage.getItem("swingRisk") || 1 });
  view.innerHTML = `<h2>Swing lab</h2><p class="sub">Swing trades on Indian stocks, held for days to weeks, from daily candles. Find a setup, size it so one loss stays small, and check on past data whether the setup ever had an edge before you trust it.</p>
  <div id="swm"></div>
  <div class="filters"><label>Universe<select id="swg">${["All", ...STATE.groups].map(g => `<option ${g === (P.group || STATE.groups[0]) ? "selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
    <label>Your trading capital ₹<input id="swc" type="number" min="0" step="1000" value="${P.capital}" style="width:130px"></label>
    <label>Risk per trade %<input id="swr" type="number" min="0.1" max="5" step="0.1" value="${P.risk}" style="width:90px"></label>
    <button class="primary" id="swgo">Update</button><button id="swref" title="Download fresh prices for this universe">Refresh prices</button></div>
  <h3>Today's setups</h3><div id="sws"><div class="spin">Scanning…</div></div>
  <div class="card" style="margin-top:14px"><h3>Time Machine: did these setups work in the past?</h3>
    <p class="note">Replays all three setups on up to 10 years of daily candles for the universe chosen above. Trades enter at the next day's open; if a candle touches both stop and target the stop counts first; Indian trading costs are taken off every trade; and the result is compared with buying on random days in an uptrend.</p>
    <button class="primary" id="swtm">Run the Time Machine</button><div id="swt" style="margin-top:12px"></div></div>
  <div class="card" style="margin-top:14px"><h3>How to use this</h3><ul class="reasons">
    <li class="neu"><b>1.</b> Run the Time Machine and read the verdict for each of the three setups.</li>
    <li class="neu"><b>2.</b> Take only a setup that shows “some evidence of edge”, and paper-trade it for 1–2 months: note each trade in Portfolio &amp; journal without putting money in.</li>
    <li class="neu"><b>3.</b> Only then consider small real money, never risking more than 1% of your capital on a trade.</li>
    <li class="neg">If all three say “no edge found”, that is a useful answer too: a plain Nifty index fund is probably the better use of this money.</li></ul></div>`;
  api("/api/swing/market").then(m => { const el = $("#swm"); if (!el || m.ok == null) return;
    el.innerHTML = m.ok ? `<p class="note" style="margin:0 0 12px"><span class="pos">●</span> ${esc(m.text)} <span class="muted">(${esc(m.as_of)})</span></p>`
      : `<div class="warn" style="margin-bottom:12px"><b>Market check:</b> ${esc(m.text)} <span class="muted">(${esc(m.as_of)})</span></div>`; }).catch(() => {});
  const short = s => s.replace(".NS", ""), grp = () => encodeURIComponent(P.group);
  const read = () => { P.group = $("#swg").value || P.group; P.capital = Math.max(0, +$("#swc").value || 0); P.risk = Math.min(5, Math.max(0, +$("#swr").value || 0));
    localStorage.setItem("swingCapital", P.capital); localStorage.setItem("swingRisk", P.risk); };
  const scan = refresh => scanRun(refresh).catch(e => { const el = $("#sws"); if (el && !e.auth) el.innerHTML = `<div class="card neg">${esc(e.message)}</div>`; });
  const scanRun = async refresh => {
    const d = await screen(`/api/swing/scan?group=${grp()}&capital=${P.capital}&risk=${P.risk}`, refresh, "candles for swing setups",
      { el: $("#sws"), note: STATE.mode === "live" ? "Only daily prices are needed; they are shared with the screener's cache (6h)." : "" });
    if (!d || !$("#sws")) return;
    P.group = d.group;
    $("#swg").innerHTML = d.groups.map(g => `<option ${g === d.group ? "selected" : ""}>${esc(g)}</option>`).join("");
    const S = d.strategies, rows = d.setups;
    $("#sws").innerHTML = `<p class="note" style="margin:0 0 8px">${rows.length} setup${rows.length === 1 ? "" : "s"} in ${d.scanned} stocks (${esc(d.group)}) on the candle of ${esc(d.last_candle || "-")}${d.failed.length ? ` · ${d.failed.length} without enough data` : ""}.
      Sized for ${money(d.capital)} at ${num(d.risk, 1)}% risk per trade (${money(d.capital * d.risk / 100)} lost if the stop is hit), with at most ${pct(d.max_weight, 0)} of capital in one stock.</p>
    ${rows.length ? `<div class="tablewrap"><table><thead><tr><th>Stock</th><th>Setup</th><th>Close</th><th>Stop-loss</th><th>Target</th><th>Shares</th><th>Position</th><th>Risk</th><th>Exit by</th></tr></thead><tbody>
      ${rows.map(r => `<tr class="click" data-s="${esc(r.symbol)}"><td><b>${esc(short(r.symbol))}</b> <span class="muted">${esc(r.name)}</span></td><td title="${esc(S[r.strategy].rule)}">${esc(r.strategy_name)}</td>
        <td>${num(r.entry)}</td><td class="neg">${num(r.stop)} <span class="muted">${pct(r.stop / r.entry - 1)}</span></td><td class="pos">${num(r.target)} <span class="muted">+${pct(r.target / r.entry - 1)}</span></td>
        <td><b>${num(r.size.qty, 0)}</b>${r.size.capped ? ` <span class="muted" title="Limited by the ${pct(d.max_weight, 0)}-of-capital cap, so the risk is below your ${num(d.risk, 1)}%">capped</span>` : ""}</td><td>${money(r.size.value)}</td><td>${money(r.size.risk)}</td><td class="muted">${r.hold} days</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="card neu">No setups on the latest candle. That is normal: on most days most stocks are not doing anything special. Check again after the next close.</div>`}
    <p class="note" style="margin-top:8px">A setup is confirmed at the close, so you buy at the next day's open. The levels above use the last close as the entry: if the stock opens far from it, move stop and target by the same amount, and skip the trade if it opens above the target or below the stop. The stop sits ${S.breakout.stop_atr}× the stock's typical daily range (ATR) below entry. Hover a setup name for its rule; click a row to open the stock.</p>
    <div class="grid g3" style="margin-top:10px">${Object.values(S).map(s => `<div class="card"><h3>${esc(s.name)}</h3><p class="note">${esc(s.rule)}</p><p class="note">${esc(s.exit)}</p></div>`).join("")}</div>`;
    $("#sws").querySelector("tbody")?.addEventListener("click", e => { const t = e.target.closest("tr[data-s]"); if (t) location.hash = "#/stock/" + encodeURIComponent(t.dataset.s); });
  };
  const range = r => r ? `<span>· likely range</span><span class="muted">${(r[0] * 100).toFixed(2)}% to ${(r[1] * 100).toFixed(2)}%</span>` : "";
  const half = h => h.n ? `${spct(h.avg, 2)} · ${pct(h.win_rate, 0)} wins · ${h.n} trades` : "no trades";
  const tmCard = s => { const v = s.verdict, cls = { some: "BUY", weak: "HOLD", few: "HOLD", none: "SELL" }[v.level];
    return `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h3 style="margin:0">${esc(s.name)}</h3><span class="sig ${cls}">${esc(v.label)}</span></div>
    <p style="margin:8px 0">${esc(v.text)}</p>
    ${s.n ? `<div class="kv"><span>Trades</span><span>${s.n} in ${s.stocks} stocks</span>
      <span>Win rate</span><span>${pct(s.win_rate, 0)}</span>
      <span>Average trade, net</span><span>${spct(s.avg, 2)}</span>${range(s.avg_range)}
      <span>Random entry</span><span>${spct(s.baseline.avg, 2)} <span class="muted">(${pct(s.baseline.win_rate, 0)} wins)</span></span>
      <span>Edge over random</span><span>${spct(s.edge, 2)}</span>${range(s.edge_range)}
      <span>Average win / loss</span><span>${spct(s.avg_win, 1)} / ${spct(s.avg_loss, 1)}</span>
      <span>Per unit risked</span><span>${num(s.expectancy_r, 2)}R</span>
      <span>Target / stop / time</span><span>${s.exits.target} / ${s.exits.stop} / ${s.exits.time}</span>
      <span>Average holding</span><span>${num(s.avg_days, 0)} trading days</span>
      <span>Older half</span><span>${half(s.older)}</span>
      <span>Recent half</span><span>${half(s.recent)}</span></div>
    <p class="note" style="margin:6px 0 0">Halves split at ${esc(s.older.to.slice(0, 7))}. All figures are after costs.</p>
    <details style="margin-top:10px"><summary class="note" style="cursor:pointer">Year by year and latest trades</summary>
      <div style="overflow-x:auto"><table><thead><tr><th>Year</th><th>Trades</th><th>Win rate</th><th>Average trade</th></tr></thead><tbody>${s.years.map(y => `<tr><td>${y.year}</td><td>${y.n}</td><td>${pct(y.win_rate, 0)}</td><td>${spct(y.avg, 2)}</td></tr>`).join("")}</tbody></table>
      <table style="margin-top:10px"><thead><tr><th>Stock</th><th>Bought</th><th>Sold</th><th>Exit</th><th>Result</th></tr></thead><tbody>${s.last_trades.map(t => `<tr><td>${esc(short(t.symbol))}</td><td>${esc(t.in)}</td><td>${esc(t.out)}</td><td class="muted">${esc(t.why)}</td><td>${spct(t.ret, 1)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}</div>`; };
  const timeMachine = async refresh => {
    const btn = $("#swtm"); btn.disabled = true;
    try {
      const d = await screen(`/api/swing/timemachine?group=${grp()}`, refresh, "up to 10 years of candles",
        { el: $("#swt"), key: "tmpoll", note: STATE.mode === "live" ? "The first run downloads 10 years of daily prices for every stock in the universe; later runs use the cache." : "" });
      if (!d || !$("#swt")) return;
      $("#swt").innerHTML = !d.strategies ? `<p class="neg">${esc(d.progress?.error || "The replay did not finish. Try again.")}</p>` : `
      <p class="note">${d.stocks} stocks from ${esc(d.group)}${d.period ? `, trades from ${esc(d.period.from)} to ${esc(d.period.to)}` : ""}${d.failed.length ? ` · ${d.failed.length} stocks skipped (no data or under a year of history)` : ""}. ${STATE.mode === "demo" ? "<b>Demo prices are made-up numbers, so nothing found here means anything. Run it on live data.</b>" : ""}</p>
      <div class="grid g3">${Object.values(d.strategies).map(tmCard).join("")}</div>
      <p class="note" style="margin-top:10px">“Likely” ranges are 95% ranges from re-drawing whole months of trades 2,000 times: if a range includes zero, the average could be luck. “Random entry” buys on random days when the stock was above its 200-day average, with the same stop, target and time limit, so it shows what the exits alone would have earned.</p>
      <h3 style="margin-top:14px">Read this before trusting the result</h3><ul class="reasons">${d.caveats.map(c => `<li class="neg">${esc(c)}</li>`).join("")}</ul>
      <button id="swtmr" style="margin-top:8px" title="Download fresh prices and replay">Refresh prices and rerun</button>`;
      const again = $("#swtmr"); if (again) again.onclick = () => timeMachine(true);
      btn.textContent = "Run again";
    } catch (e) { const el = $("#swt"); if (el && !e.auth) el.innerHTML = `<p class="neg">${esc(e.message)}</p>`; }
    finally { btn.disabled = false; }
  };
  $("#swgo").onclick = () => { read(); scan(); };
  $("#swref").onclick = () => { read(); scan(true); };
  $("#swg").onchange = () => { read(); STATE.tmpoll = null; $("#swt").innerHTML = ""; $("#swtm").textContent = "Run the Time Machine"; scan(); };
  $("#swtm").onclick = () => timeMachine();
  await scan();
}

// ---------------------------------------------------------------- mutual funds
let FUND_SEL = new Map();
async function fundsView() {
  view.innerHTML = `<h2>Mutual funds</h2><p class="sub">Search any Indian mutual fund (AMFI data via mfapi.in), tick up to 5, and compare returns, risk and tracking error. Try “nifty 50 index direct”.</p>
  <div class="filters"><label>Search<input id="fq" placeholder="nifty 50 index direct" style="width:300px"></label><button id="fgo">Search</button><button id="fcmp" class="primary">Compare selected (<span id="fn">0</span>)</button></div>
  <div class="grid g2"><div class="card"><h3>Results</h3><div id="fres" class="muted">Search to see funds.</div></div><div class="card"><h3>Selected</h3><div id="fsel" class="muted">None yet.</div></div></div><div id="fout" style="margin-top:14px"></div>`;
  const upd = () => { $("#fn").textContent = FUND_SEL.size; $("#fsel").innerHTML = FUND_SEL.size ? [...FUND_SEL].map(([c, n]) => `<div class="row"><span class="b">${esc(n)}</span><button class="link" data-x="${c}">remove</button></div>`).join("") : "None yet."; };
  const search = async () => { $("#fres").textContent = "Searching…"; try { const r = await api("/api/mf/search?q=" + encodeURIComponent($("#fq").value));
    $("#fres").innerHTML = r.length ? r.map(f => `<div class="row"><input type="checkbox" data-c="${f.code}" data-n="${esc(f.name)}" ${FUND_SEL.has(f.code) ? "checked" : ""}><span class="b">${esc(f.name)}</span></div>`).join("") : "No funds found."; } catch (e) { $("#fres").innerHTML = `<span class="neg">${esc(e.message)}</span>`; } };
  $("#fgo").onclick = search; $("#fq").onkeydown = e => { if (e.key === "Enter") search(); };
  $("#fres").onchange = e => { const c = +e.target.dataset.c; if (!c) return; if (e.target.checked) { if (FUND_SEL.size >= 5) { e.target.checked = false; return alert("Max 5 funds"); } FUND_SEL.set(c, e.target.dataset.n); } else FUND_SEL.delete(c); upd(); };
  $("#fsel").onclick = e => { const x = +e.target.dataset.x; if (x) { FUND_SEL.delete(x); upd(); search(); } };
  $("#fcmp").onclick = async () => { if (!FUND_SEL.size) return alert("Select at least one fund.");
    $("#fout").innerHTML = `<div class="spin">Comparing…</div>`;
    try { const r = await api("/api/mf/compare?codes=" + [...FUND_SEL.keys()].join(","));
      const cols = [css("--accent"), "#4c9be8", "#d9a441", "#e5534b", "#a78bfa"];
      $("#fout").innerHTML = `<div class="card"><h3>Growth of 100 (last ≤5 years)</h3><div class="chartbox"><canvas id="mc"></canvas></div></div>
      <div class="tablewrap" style="margin-top:14px"><table><thead><tr><th>Fund</th><th>1Y</th><th>3Y CAGR</th><th>5Y CAGR</th><th>Volatility</th><th>Max DD</th><th>Sharpe</th><th>Tracking err.</th><th>1Y roll. median</th><th>% 1Y windows +ve</th></tr></thead><tbody>
      ${r.funds.map(f => `<tr><td style="white-space:normal;max-width:320px">${esc(f.name)}<div class="muted">NAV ${num(f.latest_nav)} · ${esc(f.as_of)}</div></td><td>${spct(f.cagr_1y)}</td><td>${spct(f.cagr_3y)}</td><td>${spct(f.cagr_5y)}</td><td>${pct(f.volatility_3y, 0)}</td><td class="neg">${pct(f.max_drawdown, 0)}</td><td>${num(f.sharpe_3y, 2)}</td><td>${f.is_index_fund ? pct(f.tracking_error_3y, 2) : "n/a"}</td><td>${spct(f.rolling_1y_median)}</td><td>${pct(f.rolling_1y_positive_pct, 0)}</td></tr>`).join("")}</tbody></table></div>
      ${r.notes.map(n => `<p class="note">${esc(n)}</p>`).join("")}
      <div class="card" style="margin-top:14px"><h3>SIP calculator</h3><div class="filters"><label>Fund<select id="sc">${r.funds.map(f => `<option value="${f.code}">${esc(f.name.slice(0, 60))}</option>`).join("")}</select></label>
      <label>Monthly ₹<input id="sm" type="number" value="10000" style="width:100px"></label><label>Years<input id="sy" type="number" value="5" min="1" max="15" style="width:70px"></label><button id="sgo">Calculate</button></div><div id="sres"></div></div>`;
      chart($("#mc"), { type: "line", data: { labels: r.dates, datasets: r.funds.map((f, i) => ({ label: f.name.slice(0, 40), data: r.curves[f.code], borderColor: cols[i], pointRadius: 0, borderWidth: 1.5 })) }, options: baseOpts() });
      $("#sgo").onclick = async () => { try { const s = await api(`/api/mf/sip?code=${$("#sc").value}&monthly=${$("#sm").value}&years=${$("#sy").value}`);
        $("#sres").innerHTML = s.error ? `<span class="neg">${esc(s.error)}</span>` : `<div class="grid g4"><div class="card stat"><div class="l">Invested (${s.months} months)</div><div class="v">${money(s.invested)}</div></div><div class="card stat"><div class="l">Value today</div><div class="v">${money(s.value)}</div></div><div class="card stat"><div class="l">SIP return (XIRR)</div><div class="v">${spct(s.xirr)}</div></div><div class="card stat"><div class="l">If invested as lump sum on day 1</div><div class="v">${money(s.lumpsum_value_same_total)}</div></div></div>`; } catch (e) { $("#sres").innerHTML = `<span class="neg">${esc(e.message)}</span>`; } };
    } catch (e) { $("#fout").innerHTML = `<div class="card neg">${esc(e.message)}</div>`; } };
  upd();
}

// ---------------------------------------------------------------- learn
function learnView() {
  const G = [["P/E ratio", "Price ÷ yearly earnings per share. How many rupees you pay for ₹1 of profit. Compare with the stock's own history and its sector, not across sectors."],
    ["P/B ratio", "Price ÷ book value per share. Most useful for banks and financials."],
    ["ROE", "Profit ÷ shareholders' equity. Above ~15% sustained is a good sign of a quality business."],
    ["Debt/equity", "How much borrowed money is used. Lower is safer. Ignore for banks (debt is their raw material)."],
    ["Free cash flow", "Cash left after running and investing in the business. Profits that never turn into cash are a red flag."],
    ["Fair value", "An estimate of what the business is worth from earnings, book value and cash flows. Always a range; wrong assumptions give wrong answers."],
    ["Margin of safety", "Buying well below your fair value estimate so that you survive being wrong."],
    ["50/200-day average", "Average closing price over 50/200 trading days. Price above a rising 200-day average = long-term uptrend."],
    ["RSI", "0-100 momentum gauge. Below 30 = beaten down, above 70 = stretched. Not a reason alone to buy or sell."],
    ["MACD", "Compares fast vs slow price averages. A cross above its signal line hints momentum is turning up."],
    ["ATR stop-loss", "A stop placed 2-2.5× the stock's typical daily range below price, so normal noise doesn't shake you out."],
    ["Max drawdown", "Biggest peak-to-trough fall. Ask yourself: could I sit through that without selling?"],
    ["Sharpe ratio", "Return above the risk-free rate per unit of volatility. Higher = better reward for risk."],
    ["Tracking error", "For index funds: how far the fund strays from its index. Lower is better."],
    ["XIRR", "Annualised return that accounts for the timing of each SIP instalment."],
    ["Swing trade", "A trade held for days to weeks. The Swing lab sizes each one so a stopped-out trade costs a fixed small share of your capital (1% by default), and its Time Machine checks the setup on past prices first."],
    ["R (risk unit)", "The amount you lose if the stop is hit. A trade that makes twice that is +2R. An edge means the average trade is above 0R after costs."],
    ["IPO and GMP", "An IPO is a company selling shares to the public for the first time. GMP (grey market premium) is what unofficial traders pay over the issue price before listing: a hint about the listing price, never a promise. The IPOs tab turns it into profit per lot and an apply / avoid view."],
    ["Allotment", "When an IPO gets more bids than shares, retail applicants are picked by lottery and get one lot or nothing. Your money is only blocked in your bank account until then."],
    ["Candlestick", "One candle shows a period's open, high, low and close. Green closed above its open, red below. The Charts tab draws them from 5 minutes to monthly and lets you add indicators."],
    ["Bollinger bands", "A 20-period average with a band two standard deviations either side. Price near the upper band is stretched, near the lower band beaten down; narrow bands mean a quiet market."],
    ["Supertrend", "A trailing line built from ATR: below the price in an uptrend, above it in a downtrend. A flip is a trend-change hint, and it whipsaws in sideways markets."],
    ["VWAP", "Volume-weighted average price for the day. Intraday traders treat price above VWAP as buyers in control."],
    ["ETF", "Exchange-traded fund: a basket (an index, a sector, gold…) that trades like a share. Buy it for the basket, judge it on cost, tracking and liquidity, not on company fundamentals."],
    ["Core vs satellite", "Core = broad index ETFs you hold for decades. Satellite = sector, factor, international or commodity tilts you add deliberately and keep small."]];
  view.innerHTML = `<h2>Learn: how to become a good investor</h2><p class="sub">The app shows evidence; these habits decide whether you profit from it.</p>
  <div class="grid g2"><div class="card"><h3>Ten habits that matter</h3><ul class="reasons">
  ${["Start with a baseline: a low-cost Nifty 50 index fund. Your stock picks must beat it after costs and tax, otherwise just own the index.", "Use the Portfolio tab to track every pick against Nifty. Judge yourself over 3+ years, not weeks.", "Write down the thesis before buying (Journal). Review it when the price moves. This is the fastest way to learn from mistakes.", "Only buy businesses you can explain in two sentences.", "Buy quality at a fair or cheap price. A great company at a silly price is still a bad investment.", "Diversify: 10-20 stocks across sectors, no single stock above ~15-20%.", "Size positions so that a total loss in one stock doesn't hurt (e.g. 5% each).", "Avoid short-term trading as a beginner: most retail F&O and intraday traders lose money. Treat the Short-term signal as a timing hint only.", "Invest regularly (SIP) and keep an emergency fund + insurance outside the market.", "Expect 30-40% drawdowns on the way. Decide your response in advance."].map(t => `<li class="pos">${esc(t)}</li>`).join("")}</ul></div>
  <div class="card"><h3>How the signals work</h3><ul class="reasons">
  <li class="neu"><b>Long term:</b> health score (profitability, growth, balance sheet, valuation, momentum) + fair value. BUY needs score ≥ 65 and price ≥ 10% under fair value.</li>
  <li class="neu"><b>Medium term:</b> momentum-heavy score + uptrend filter + relative strength vs Nifty.</li>
  <li class="neu"><b>Short term:</b> RSI, MACD, Bollinger bands and trend. Lowest reliability.</li>
  <li class="neg"><b>Limits:</b> free data can be stale or wrong; fundamentals are trailing; fair value is assumption-driven; nothing here sees news, management quality, regulation or fraud. Always read the company's latest results and annual report before putting real money in.</li>
  <li class="neg"><b>Tax &amp; costs</b> (STCG/LTCG, brokerage) reduce returns and are not modelled in signals.</li>
  <li class="neu"><b>Where the data comes from:</b> the Nifty 500 list is NSE's official constituent file; prices, ratios, statements, analyst targets, earnings dates, dividends and news come from Yahoo Finance; mutual fund NAVs from AMFI; the IPO calendar, grey market premiums and subscription figures from IPO Guru. Where Yahoo lacks a ratio, the app rebuilds it from the statements and says so on the stock page.</li></ul></div></div>
  <div class="card" style="margin-top:14px"><h3>Glossary</h3><div class="grid g2">${G.map(([k, v]) => `<div><b>${k}</b><div class="muted" style="font-size:13px">${esc(v)}</div></div>`).join("")}</div></div>`;
}

init();
