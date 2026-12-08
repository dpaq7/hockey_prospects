// FHL prospect report: loads roster + stats JSON, scores every prospect in the browser,
// and (optionally) asks Claude to re-assess the picks with the viewer's own API key.

const SDK_URL = "./vendor/anthropic-sdk.js"; // @anthropic-ai/sdk 1.8.0, bundled locally so no CDN is needed
const MODEL = "claude-opus-5-5";
const LS_KEY = "fhl.anthropicKey";
const LS_AI = "fhl.aiTakes.v2";
const LS_TEAMAI = "fhl.teamAnalysis.v2";
const LS_VIEW = "fhl.viewTeam"; // which team the My team tab is showing; never changes whose side the app is on
const CONCURRENCY = 4;
const VALUE_SCALE = 2; // value gap (in standard deviations) × this, rounded, clamped to −5..+5
const HOT_PE_JUMP = 6;
const AGE_OUT = 24;   // prospects lose prospect status at this age
const MAX_SAL = 1.75; // top prospect salary; "cap room" = how far under it a player sits
const W_CAP = 0.4, W_RUNWAY = 0.4; // weight of cap room and years-to-24 in the target score (Dan, Dec 1)
const W_RUNWAY_VAL = 0.3;            // and of years-to-24 in the value score // NHL PE points gained since the comparison date that counts as "hot"

// League strength (NHL equivalency) factors and short labels.
const F = { NHL: 1, KHL: .77, SHL: .57, Liiga: .43, DEL: .5, AHL: .39, HockeyAllsvenskan: .3, VHL: .3, NCAA: .21, ECHL: .2,
  OHL: .14, WHL: .14, QMJHL: .11, USHL: .12, MHL: .12, "U20 Nationell": .08, "U20 SM-sarja": .08, NTDP: .12 };
const SH = { HockeyAllsvenskan: "Allsvenskan", "U20 Nationell": "J20", "U20 SM-sarja": "U20" };
const PRO = ["AHL", "KHL", "SHL", "Liiga", "DEL"];

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nm = n => { const [l, f] = n.split(",").map(s => s.trim()); return f ? f + " " + l : l; };
const f2 = v => v == null || isNaN(v) ? "–" : Number(v).toFixed(2);
const lgName = lg => SH[lg] || lg;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const fmtDate = iso => { if (!iso) return "–"; const d = new Date(iso.length <= 10 ? iso + "T12:00:00" : iso); return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }); };
const fmtWhen = iso => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 864e5);

let ROSTER, STATS, NOTES, HIST, AI = null, TEAMAI = {}, M = null;

// ---------- data ----------
async function getJSON(path, optional = false) {
  const r = await fetch(path + "?t=" + Date.now(), { cache: "no-store" });
  if (!r.ok) { if (optional) return null; throw new Error(`${path}: ${r.status}`); }
  return r.json();
}
async function loadAll() {
  [ROSTER, STATS, NOTES, HIST] = await Promise.all([getJSON("data/players.json").then(noD), getJSON("data/stats.json"), getJSON("data/notes.json"), getJSON("data/history.json", true)]);
  HIST = HIST || { dates: {} };
  try { AI = JSON.parse(store.get(LS_AI) || "null"); } catch { AI = null; }
  try { TEAMAI = JSON.parse(store.get(LS_TEAMAI) || "{}"); } catch { TEAMAI = {}; }
}
// The app has one reader: the manager of the team flagged "mine" in players.json (Tartan Army).
// Every view, including a look at another team, is advice for that manager.
const MINE = () => ROSTER.teams.find(t => t.mine)?.code || ROSTER.teams[0].code;
const VIEW = () => { const v = store.get(LS_VIEW); return teamOf(v) ? v : MINE(); };
const teamOf = code => ROSTER.teams.find(t => t.code === code);
const isMine = code => code === MINE(); // the reader's own team

// ---------- scoring ----------
const grpOf = p => p.pos.includes("G") ? "G" : /D/.test(p.pos) ? "D" : "F";
// Dan asked to drop defensemen from the report entirely (Dec 1).
const noD = r => ({ ...r, players: r.players.filter(p => grpOf(p) !== "D") });
function rate(p, st) {
  st = st || { cur: [], prv: [] };
  const grp = grpOf(p);
  const cur = (st.cur || []).filter(l => (F[l.lg] != null || l.w != null) && l.gp);
  const prv = (st.prv || []).filter(l => F[l.lg] != null && l.p != null && l.gp).sort((a, b) => b.gp - a.gp)[0] || null;
  let tot = 0, wt = 0, key = null, keyW = -1;
  for (const l of cur) {
    if (l.w != null || F[l.lg] == null) continue;
    const ppg = l.lg === "NHL" && l.fp != null ? (l.fp / l.gp) * 0.9 : (l.p / l.gp) * F[l.lg];
    tot += ppg * l.gp; wt += l.gp;
    const w = l.gp * F[l.lg]; if (w > keyW) { keyW = w; key = l; }
  }
  if (!key && cur.length) key = cur.slice().sort((a, b) => b.gp - a.gp)[0];
  let e = wt ? tot / wt : null;
  const eRaw = wt >= 8 ? e : null; // unblended pace, only with a real sample
  if (e != null && wt < 8 && prv) { const pe = (prv.p / prv.gp) * F[prv.lg]; e = (e * wt + pe * 8) / (wt + 8); }
  const proj = (e || 0) * 82;
  const agef = 1 + 0.12 * Math.max(0, 21 - p.age);
  const ped = p.dr ? 30 / Math.sqrt(p.dr[2]) : 0;
  const has = cur.length > 0 && e != null;
  let s = proj * agef + ped;
  if (!has) s = ped * 0.5 + p.sal * 3;
  const prvE = prv ? (prv.p / prv.gp) * F[prv.lg] : null;
  const runway = Math.max(0, AGE_OUT - p.age), capRoom = Math.max(0, MAX_SAL - p.sal);
  return { ...p, grp, cur, prv, key, e, eRaw, prvE, proj, perf: proj * agef, ped, has, s, runway, capRoom };
}
function zs(xs) { if (!xs.length) return () => 0; const m = xs.reduce((a, b) => a + b, 0) / xs.length; const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length) || 1; return x => (x - m) / sd; }
// Forwards only (defensemen are left out); goalies get no value score.
function score(statsMap) {
  const all = ROSTER.players.map(p => rate(p, statsMap[p.k]));
  for (const g of ["F"]) {
    const pool = all.filter(x => x.grp === g);
    const zt = zs(pool.map(x => x.s)), zc = zs(pool.map(x => x.capRoom)), zr = zs(pool.map(x => x.runway));
    pool.forEach(x => x.T = zt(x.s) + W_CAP * zc(x.capRoom) + W_RUNWAY * zr(x.runway));
    const el = pool.filter(x => x.has);
    const zp = zs(el.map(x => x.perf)), zsal = zs(el.map(x => x.sal)), zped = zs(el.map(x => x.ped));
    el.forEach(x => { x.gap = zp(x.perf) - (0.5 * zsal(x.sal) + 0.5 * zped(x.ped)) + W_RUNWAY_VAL * zr(x.runway); x.deg = clamp(Math.round(x.gap * VALUE_SCALE), -5, 5); });
  }
  return all;
}
function compareDate() {
  const ds = Object.keys(HIST.dates || {}).filter(d => d < STATS.asof).sort();
  if (!ds.length) return null;
  const target = daysBetween("2000-01-01", STATS.asof) - 30;
  return ds.reduce((best, d) => Math.abs(daysBetween("2000-01-01", d) - target) < Math.abs(daysBetween("2000-01-01", best) - target) ? d : best, ds[0]);
}
function runModel() {
  const all = score(STATS.players);
  const byK = Object.fromEntries(all.map(x => [x.k, x]));
  const cmp = compareDate();
  if (cmp) {
    const snap = HIST.dates[cmp];
    const old = score(Object.fromEntries(Object.entries(STATS.players).map(([k, v]) => [k, { cur: snap[k] || [], prv: v.prv }])));
    for (const o of old) {
      const x = byK[o.k];
      if (!x.has || !o.has || x.grp === "G") continue;
      const gpNow = x.cur.reduce((a, l) => a + l.gp, 0), gpOld = o.cur.reduce((a, l) => a + l.gp, 0);
      if (gpNow > gpOld) x.dPE = x.proj - o.proj;
    }
  }
  for (const x of all) {
    x.pe = x.has && x.grp !== "G" ? Math.round(x.proj) : null;
    x.tier = tier(x); x.eta = eta(x);
    x.up = Number(String(x.exp).slice(0, 4)) <= seasonEnd() + 1;
    x.hot = x.grp !== "G" && x.has && (x.dPE != null ? x.dPE >= HOT_PE_JUMP : (x.prvE && x.eRaw != null && x.eRaw >= x.prvE * 1.3 && x.eRaw - x.prvE >= .08));
    x.team = teamOf(x.t);
  }
  tradeValues(all);
  const week = weeklyMoves(all);
  const byTeam = {};
  for (const t of ROSTER.teams) {
    const ps = all.filter(x => x.t === t.code);
    const sk = ps.filter(x => x.grp !== "G").sort((a, b) => b.T - a.T);
    const el = ps.filter(x => x.gap != null).sort((a, b) => b.gap - a.gap);
    const under = el.filter(x => x.gap > 0).slice(0, 3);
    const over = el.filter(x => x.gap < 0).reverse().slice(0, 3);
    byTeam[t.code] = { team: t, ps, sk, top: sk.slice(0, 3), under, over };
  }
  return { all, byK, byTeam, cmp, week };
}
// ---------- Monday moves: last week's surprise against the model's expectation ----------
// The stats job keeps the first snapshot of every week (Monday morning's run). The newest of those
// against the one a week earlier gives each player's last-week line, which is compared with the
// league-adjusted pace the model expected coming into the week. Fixed until the next Monday run.
const WEEK_MIN_GP = 2;   // games in the week needed to count
const BUY_MIN_TV = 25;   // buy-low targets must be in the top half of forwards by target score
const weekStart = iso => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
function weekDates() {
  const ds = Object.keys(HIST.dates || {}).filter(d => d <= STATS.asof).sort();
  if (!ds.length) return null;
  const wk = weekStart(ds[ds.length - 1]);
  const now = ds.find(d => weekStart(d) === wk);
  const prior = ds.filter(d => { const n = daysBetween(d, now); return n >= 4 && n <= 10; });
  if (!prior.length) return null;
  const then = prior.reduce((b, d) => Math.abs(daysBetween(d, now) - 7) < Math.abs(daysBetween(b, now) - 7) ? d : b);
  return { now, then };
}
function leagueTotals(lines) {
  const o = {};
  for (const l of lines || []) {
    if (l.w != null || F[l.lg] == null || !l.gp) continue;
    const a = o[l.lg] ||= { gp: 0, p: 0, fp: 0, hasP: true, hasFp: true };
    a.gp += l.gp;
    if (l.p != null) a.p += l.p; else a.hasP = false;
    if (l.fp != null) a.fp += l.fp; else a.hasFp = false;
  }
  return o;
}
function weeklyMoves(all) {
  const wd = weekDates();
  if (!wd) return null;
  const snapNow = HIST.dates[wd.now], snapThen = HIST.dates[wd.then];
  const before = Object.fromEntries(score(Object.fromEntries(Object.entries(STATS.players).map(([k, v]) => [k, { cur: snapThen[k] || [], prv: v.prv }]))).map(o => [o.k, o]));
  for (const x of all) {
    const o = before[x.k];
    if (x.grp !== "F" || !o?.has || o.e == null) continue;
    const gpBefore = o.cur.reduce((a, l) => a + l.gp, 0);
    if (gpBefore < 5 && !o.prv) continue; // no real expectation to beat or miss
    const a = leagueTotals(snapNow[x.k]), b = leagueTotals(snapThen[x.k]);
    let gp = 0, adj = 0, main = null, ok = true;
    for (const [lg, n] of Object.entries(a)) {
      const was = b[lg] || { gp: 0, p: 0, fp: 0, hasP: true, hasFp: true };
      const dgp = n.gp - was.gp;
      if (dgp < 0) { ok = false; break; }
      if (!dgp) continue;
      const useFp = lg === "NHL" && n.hasFp && was.hasFp;
      if (!useFp && !(n.hasP && was.hasP)) { ok = false; break; }
      const pts = useFp ? n.fp - was.fp : n.p - was.p;
      gp += dgp; adj += useFp ? pts * 0.9 : pts * F[lg];
      if (!main || dgp > main.gp) main = { lg, gp: dgp, pts, fhl: useFp };
    }
    if (!ok || gp < WEEK_MIN_GP) continue;
    const diff = adj / gp - o.e;
    x.wk = { gp, main, pe: Math.round(adj / gp * 82), exp: Math.round(o.e * 82), diff, score: diff * Math.sqrt(gp) };
  }
  const wk = all.filter(x => x.wk);
  const sell = wk.filter(x => isMine(x.t) && x.wk.score > 0).sort((p, q) => q.wk.score - p.wk.score);
  const want = x => -x.wk.score * (0.5 + x.tv / 100); // a bigger slump on a better prospect ranks higher
  const buy = wk.filter(x => !isMine(x.t) && x.wk.score < 0 && x.tv >= BUY_MIN_TV).sort((p, q) => want(q) - want(p));
  return { ...wd, sell: sell.slice(0, 3), buy: buy.slice(0, 3) };
}
// What the other GM would plausibly ask for: the reader's forwards closest in trade value to that
// team's top target, leaning to the position where their own prospect list is thinnest.
const POS_NAME = { C: "center", L: "left wing", R: "right wing" };
function teamNeed(code) {
  const sum = { C: 0, L: 0, R: 0 };
  for (const x of M.byTeam[code].ps) if (x.grp === "F") for (const c of x.pos) if (c in sum) sum[c] += x.tv / x.pos.length;
  return Object.keys(sum).sort((a, b) => sum[a] - sum[b])[0];
}
function asksFor(code, target) {
  if (!target) return { need: null, list: [] };
  const need = teamNeed(code);
  const mine = M.byTeam[MINE()].ps.filter(x => x.grp === "F");
  const fit = x => -Math.abs(x.tv - target.tv) / 100 + (x.pos.includes(need) ? .12 : 0) + (x.tv > target.tv * 1.15 ? -.25 : 0);
  return { need, list: mine.slice().sort((a, b) => fit(b) - fit(a)).slice(0, 3) };
}
// Trade value 0–100: rank in the target score (forwards among forwards, goalies among goalies),
// curved so one top prospect outweighs a pile of depth pieces.
const TV_CURVE = 2;
const GOALIE_TV_MAX = 70; // goalies are rated mostly on pedigree and salary (no pace model), so they top out lower
function tradeValues(all) {
  for (const g of ["F", "G"]) {
    const pool = all.filter(x => x.grp === g);
    if (g === "G") { // goalies have no target score of their own; build one the same way
      const zt = zs(pool.map(x => x.s)), zc = zs(pool.map(x => x.capRoom)), zr = zs(pool.map(x => x.runway));
      pool.forEach(x => x.Tg = zt(x.s) + W_CAP * zc(x.capRoom) + W_RUNWAY * zr(x.runway));
    }
    const key = x => g === "G" ? x.Tg : x.T;
    const sorted = pool.slice().sort((a, b) => key(a) - key(b));
    const n = sorted.length;
    const top = g === "G" ? GOALIE_TV_MAX : 100;
    sorted.forEach((x, i) => { x.tv = Math.round(top * Math.pow(n > 1 ? i / (n - 1) : 1, TV_CURVE)); });
  }
}
const seasonEnd = () => Number(String(ROSTER.season || "20262027").slice(4));
function tier(x) {
  if (x.pe == null) return null;
  const p = x.pe;
  return p >= 60 ? "1st-line F" : p >= 45 ? "Top-6 F" : p >= 30 ? "Middle-6 F" : p >= 15 ? "Bottom-6 F" : "Depth F";
}
function eta(x) {
  const nhl = x.cur.find(l => l.lg === "NHL");
  if (nhl && nhl.gp >= 10) return "Now";
  if (nhl) return "<1 yr";
  if (!x.has) return x.age >= 21 ? "1–2 yrs" : "3+ yrs";
  if (x.cur.some(l => PRO.includes(l.lg))) return x.age >= 21 || x.e > .35 ? "1 yr" : "1–2 yrs";
  return x.age <= 19 ? "3+ yrs" : "2 yrs";
}

// ---------- picks + takes (Claude's if present, else default) ----------
function picks(code) {
  const m = M.byTeam[code], ai = AI?.teams?.[code];
  if (!ai) return m;
  const find = n => m.ps.find(x => x.n === n);
  const fill = (list, base, n, skip = []) => { const out = (list || []).map(x => find(x.name)).filter(x => x && !skip.includes(x)); for (const x of base) if (out.length < n && !out.includes(x) && !skip.includes(x)) out.push(x); return out.slice(0, n); };
  const under = fill(ai.under, m.under, 3);
  return { ...m, top: fill(ai.top, m.top, 3), under, over: fill(ai.over, m.over, 3, under) };
}
function aiFor(code, n) {
  const ai = AI?.teams?.[code]; if (!ai) return null;
  for (const slot of ["top", "under", "over"]) { const t = (ai[slot] || []).find(x => x.name === n); if (t) return t; }
  return null;
}
function take(slot, code, p, i = 0) {
  const ai = AI?.teams?.[code];
  if (ai) { const t = (ai[slot] || []).find(x => x.name === p.n) || aiFor(code, p.n); if (t) return { text: t.take, src: "ai" }; }
  const stale = STATS.asof > NOTES.asof;
  if (NOTES.top[p.n] && slot === "top") return { text: NOTES.top[p.n], src: stale ? "old" : "" };
  if (slot !== "top" && NOTES[slot]?.[code]?.[0] === p.n) return { text: NOTES[slot][code][1], src: stale ? "old" : "" };
  if (NOTES.top[p.n]) return { text: NOTES.top[p.n], src: stale ? "old" : "" };
  return { text: autoTake(p), src: "auto" };
}
const comp = x => aiFor(x.t, x.n)?.comp || null;
function autoTake(p) {
  const l = p.key;
  if (!l) return `No games yet this season. ${p.dr ? `A ${p.dr[0]} pick at #${p.dr[2]}` : "Undrafted"} on ${f2(p.sal)} through ${p.exp}.`;
  const line = l.fp != null && l.w == null ? `${l.fp} FHL pts in ${l.gp} NHL games` : l.w != null ? `${l.w} wins in ${l.gp} ${lgName(l.lg)} games` : `${l.p} pts in ${l.gp} ${lgName(l.lg)} games`;
  return `${line} at ${p.age}, on ${f2(p.sal)} through ${p.exp}.`;
}

// ---------- small render helpers ----------
const ICON = {
  up: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 2 11 9H1z" fill="currentColor"/></svg>',
  down: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 10 1 3h10z" fill="currentColor"/></svg>',
  even: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="3.2" fill="currentColor"/></svg>',
  fire: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2c1 3.5-1.5 5-1.5 7.5A2.5 2.5 0 0 0 13 12c1.4 0 2.3-1 2.3-2.6 2.3 1.7 3.7 4.3 3.7 7A7 7 0 1 1 5 16.4C5 11.7 10 9 12 2z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
};
const vchip = x => x.deg == null ? `<span class="vchip na" title="No games yet, so no value score">–</span>`
  : `<span class="vchip ${x.deg > 0 ? "pos" : x.deg < 0 ? "neg" : "zero"}" title="Value ${x.deg > 0 ? "+" : ""}${x.deg}: ${x.deg > 0 ? "under-valued" : x.deg < 0 ? "over-valued" : "fairly priced"}" aria-label="Value ${x.deg > 0 ? "plus " : x.deg < 0 ? "minus " : ""}${Math.abs(x.deg)}, ${x.deg > 0 ? "under-valued" : x.deg < 0 ? "over-valued" : "fairly priced"}">${ICON[x.deg > 0 ? "up" : x.deg < 0 ? "down" : "even"]}${x.deg > 0 ? "+" : ""}${x.deg}</span>`;
const trend = x => x.dPE == null ? "" : `<span class="trend ${x.dPE >= 0 ? "pos" : "neg"}" title="NHL PE change since ${esc(fmtDate(M.cmp))}">${x.dPE >= 0 ? "▲" : "▼"} ${Math.abs(Math.round(x.dPE))}</span>`;
const pills = x => `${x.nofhl ? '<span class="pill nf">No FHL</span>' : ""}${x.up ? `<span class="pill cu" title="Contract expires ${esc(x.exp)}">${ICON.clock}Contract up ${esc(String(x.exp).slice(0, 4))}</span>` : ""}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}${isMine(x.t) ? '<span class="pill mine">Yours</span>' : ""}`;
const lineTxt = l => l.fp != null && l.w == null ? `<span class="lg">NHL</span> ${l.fp} FHL pts in ${l.gp} GP · ${f2(l.fp / l.gp)}/gp`
  : l.w != null ? `<span class="lg">${esc(lgName(l.lg))}</span> ${l.gp} GP · ${l.w} W · ${l.sv != null ? Number(l.sv).toFixed(3).replace(/^0/, "") : "–"} sv%`
  : `<span class="lg">${esc(lgName(l.lg))}</span> ${l.gp} GP · ${l.g}-${l.a}-${l.p} · ${f2(l.p / l.gp)}/gp`;
const keyTxt = x => !x.key ? "No games yet" : x.key.fp != null && x.key.w == null ? `NHL ${f2(x.key.fp / x.key.gp)} FHL/gp` : x.key.w != null ? `${lgName(x.key.lg)} ${x.key.w} W in ${x.key.gp}` : `${lgName(x.key.lg)} ${x.key.p} in ${x.key.gp}`;
const drs = p => p.dr ? `${p.dr[0]} R${p.dr[1]} #${p.dr[2]}` : "Undrafted";
const contract = x => `<span class="${x.up ? "hl-up" : ""}">${f2(x.sal)} thru ${esc(x.exp)}</span>`;
const facts = p => `<div class="facts"><span>${esc(p.pos)} · ${esc(p.nhl || "unsigned")}</span><span>age ${p.age} · ${p.runway} yr${p.runway === 1 ? "" : "s"} to ${AGE_OUT}</span><span>${esc(drs(p))}</span>${contract(p)}</div>`;
const pe = x => x.pe == null ? "" : `<span class="pe" title="NHL performance expectation: projected FHL points per 82 NHL games at this season's league-adjusted pace">NHL PE <b>${x.pe}</b> · ${esc(x.tier)}</span>`;
const stats = (p, showPrv) => `<div class="stat">${p.cur.length ? p.cur.map(l => `<div class="${l === p.key && p.cur.length > 1 ? "key" : l === p.key ? "key solo" : ""}">${lineTxt(l)}</div>`).join("") : "<div>No games yet this season</div>"}${showPrv && p.prv ? `<div class="last">last yr ${esc(lgName(p.prv.lg))} ${p.prv.p} pts in ${p.prv.gp}</div>` : ""}</div>`;
const extras = x => { const c = comp(x); const bits = [pe(x), `<span>ETA ${esc(x.eta)}</span>`, c ? `<span>Comp: ${esc(c)}</span>` : "", trend(x)].filter(Boolean); return `<div class="xtra">${bits.join("")}</div>`; };
const say = t => `<p class="say">${esc(t.text)}${t.src === "ai" ? ' <span class="src ai">Claude</span>' : t.src === "old" ? ` <span class="src">take from ${esc(fmtDate(NOTES.asof))}</span>` : ""}</p>`;
const tlink = x => `<a class="tl" href="#t-${esc(x.t)}">${esc(x.team?.name || x.t)}</a>`;
function playerBlock(x, slot, code, idx, showPrv = true) {
  return `<div class="p"><span class="i">${idx}</span><div>
    <div class="nm"><b>${esc(nm(x.n))}</b>${vchip(x)}${pills(x)}</div>${facts(x)}${stats(x, showPrv)}${extras(x)}${say(take(slot, code, x))}</div></div>`;
}

// ---------- views ----------
function render() {
  M = runModel();
  $("eb").textContent = `FHL 2026–27 · ${ROSTER.week}`;
  renderStatus();
  renderLeague(); renderTeams(); renderMine(); renderPool(); renderTrade();
  $("foot").textContent = "Value score (−5 to +5): output this season, adjusted for league strength and age, against salary and draft slot, plus years left before the player ages out at 24. Targets also favor players further under the 1.75 salary maximum and with more prospect years left. Defensemen are left out of the report; goalies and players with no games get no value score. NHL PE is projected FHL points per 82 NHL games at this season's league-adjusted pace. ETA is an estimate from league, games and age. NHL lines show FHL points (G + A, +1 for each PP, SH or game-winning goal); other leagues show G-A-P. Contract up means it expires within the next two seasons. This week's moves compare each forward's last-week scoring (2+ games) with the league-adjusted pace the model expected coming in: the sell-high is your biggest over-performer, the buy-low is the biggest under-performer among the top half of forwards on other teams, weighted toward better prospects. Team pages are written from your side: who to ask about, who not to overpay for, and which of your forwards match their top target in trade value. Stats from NHL.com, refreshed daily.";
}
function listRow(x, i, opts = {}) {
  const c = comp(x);
  return `<li><a href="#t-${esc(x.t)}" class="lr">
    <span class="rk">${i + 1}</span>
    <span class="lm"><span class="l1"><b>${esc(nm(x.n))}</b>${vchip(x)}${isMine(x.t) ? `<span class="pill mine">${opts.bait ? "Yours · trade bait" : "Yours"}</span>` : ""}${x.up ? `<span class="pill cu">${ICON.clock}Up ${esc(String(x.exp).slice(0, 4))}</span>` : ""}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}</span>
    <span class="l2">${esc(x.team?.name)} · ${esc(x.pos)} · ${x.age} · ${f2(x.sal)} thru ${esc(x.exp)} · ETA ${esc(x.eta)}</span>
    <span class="l3"><span class="ks">${esc(keyTxt(x))}</span>${x.pe != null ? ` · PE ${x.pe}` : ""}${c ? ` · comp ${esc(c)}` : ""}${x.dPE != null ? ` · ${x.dPE >= 0 ? "▲" : "▼"}${Math.abs(Math.round(x.dPE))}` : ""}</span></span></a></li>`;
}
// ---------- this week's moves ----------
const wkLine = x => { const m = x.wk.main; return `${m.pts} ${m.fhl ? "FHL pt" : "pt"}${m.pts === 1 ? "" : "s"} in ${m.gp} ${lgName(m.lg)} game${m.gp === 1 ? "" : "s"}`; };
function wkWhy(x, kind) {
  const w = x.wk, base = `${wkLine(x)} last week, a ${w.pe} NHL PE pace against the ${w.exp} the model expected.`;
  if (kind === "sell") return `${base} The asking price should be at a high${x.deg < 0 ? `, and the model already rates the contract over-valued (${x.deg})` : x.up ? `, with the contract up in ${String(x.exp).slice(0, 4)}` : ""}. Shop now, before the pace settles back.`;
  return `${base} The season still ranks at trade value ${x.tv}${x.deg > 0 ? ` and under-valued (+${x.deg})` : ""}, so a cold week is the time to ask ${x.team.gm} for a price.`;
}
const mockBtn = (partner, give, get, label = "Mock this trade") => give && get ? `<button type="button" class="btn sm" data-mock="${esc([partner, give.k, get.k].join("~"))}">${esc(label)}</button>` : "";
function weekSection() {
  const W = M.week, me = teamOf(MINE());
  const head = (sub) => `<div class="wk-h"><h3 id="h-week">This week's moves</h3><p class="hint">${sub}</p></div>`;
  if (!W) return `<section class="week" aria-labelledby="h-week">${head("Needs two weekly snapshots from the stats job. It fills in after the next Monday morning run.")}</section>`;
  const card = (kind, list) => {
    const x = list[0];
    const lab = kind === "sell" ? `Sell high · from ${esc(me.name)}` : x ? `Buy low · from ${tlink(x)}` : "Buy low · from another team";
    if (!x) return `<div class="wkc ${kind}"><div class="lab">${lab}</div><p class="empty">${kind === "sell" ? "None of your forwards beat the model's expectation last week." : "No well-rated forward on another team fell short last week."}</p></div>`;
    return `<div class="wkc ${kind}"><div class="lab">${lab}</div>
      <h2>${esc(nm(x.n))}</h2>
      <div class="nm">${vchip(x)}${pills(x)}<span class="tv" title="Trade value, 0 to 100">TV ${x.tv}</span></div>${facts(x)}
      <div class="wkn"><span class="trend ${kind === "sell" ? "pos" : "neg"}">${kind === "sell" ? "▲" : "▼"} ${x.wk.pe} PE pace</span><span>expected ${x.wk.exp}</span><span>${esc(wkLine(x))}</span></div>
      <p class="say">${esc(wkWhy(x, kind))}</p>
      ${list.length > 1 ? `<p class="hint">Next in line: ${list.slice(1).map(y => `<b>${esc(nm(y.n))}</b>${kind === "buy" ? ` (${esc(y.team.name)})` : ""} ${y.wk.pe} vs ${y.wk.exp} expected`).join("; ")}.</p>` : ""}</div>`;
  };
  const s = W.sell[0], b = W.buy[0];
  return `<section class="week" aria-labelledby="h-week">
    ${head(`Games from ${esc(fmtDate(W.then))} to ${esc(fmtDate(W.now))}, measured against each player's pace coming in. Updates every Monday morning.`)}
    <div class="grid2">${card("sell", W.sell)}${card("buy", W.buy)}</div>
    ${s && b ? `<div>${mockBtn(b.t, s, b, `Mock ${nm(s.n)} for ${nm(b.n)}`)}</div>` : ""}</section>`;
}
function mockTrade(spec) {
  const [partner, give, get] = spec.split("~");
  const T = tradeState();
  if (!teamOf(partner) || partner === T.mine) return;
  T.partner = partner; T.give = [give]; T.get = [get];
  saveTrade(); renderTrade(); poolResults();
  history.pushState(null, "", "#trade"); route(); window.scrollTo({ top: document.querySelector(".tabs").offsetTop - 4 });
}
function renderLeague() {
  const others = M.all.filter(x => !isMine(x.t) && x.grp !== "G");
  const targets = others.slice().sort((a, b) => b.T - a.T);
  const vals = M.all.filter(x => x.gap != null);
  const under = vals.slice().sort((a, b) => b.gap - a.gap).slice(0, 10);
  const over = vals.slice().sort((a, b) => a.gap - b.gap).slice(0, 10);
  // Month-over-month change once the stats job has history; until then, this season vs last.
  const useHist = M.all.some(x => x.dPE != null);
  const mv = x => useHist ? x.dPE : (x.grp !== "G" && x.prvE != null && x.eRaw != null ? (x.eRaw - x.prvE) * 82 : null);
  const movers = M.all.filter(x => mv(x) != null);
  const up = movers.slice().sort((a, b) => mv(b) - mv(a)).filter(x => mv(x) > 0).slice(0, 5);
  const dn = movers.slice().sort((a, b) => mv(a) - mv(b)).filter(x => mv(x) < 0).slice(0, 5);
  const mvRow = (x, i) => listRow(x, i).replace('<span class="l3">', `<span class="l3"><span class="trend ${mv(x) >= 0 ? "pos" : "neg"}">${mv(x) >= 0 ? "▲" : "▼"} ${Math.abs(Math.round(mv(x)))} PE</span> · `);
  const top = targets[0];
  $("v-league").innerHTML = `
  ${weekSection()}
  <section class="hero" aria-labelledby="h-top"><div class="hero-l"><div class="lab" id="h-top">Top target in the league</div>
    <h2>${esc(nm(top.n))}</h2><div class="meta">${tlink(top)} · GM ${esc(top.team.gm)}</div></div>
    <div class="hero-r"><div class="nm">${vchip(top)}${pills(top)}</div>${facts(top)}${stats(top, true)}${extras(top)}${say(take("top", top.t, top))}</div></section>
  <div class="grid2">
    <section class="col"><h3>Top 10 targets</h3><p class="hint">Best forward prospects on other teams, for ${esc(teamOf(MINE()).name)} to go after.</p><ol>${targets.slice(0, 10).map((x, i) => listRow(x, i)).join("")}</ol></section>
    <section class="col"><h3>Biggest movers</h3>${useHist ? `<p class="hint">Change in NHL PE since ${esc(fmtDate(M.cmp))} (${daysBetween(M.cmp, STATS.asof)} days).${daysBetween(M.cmp, STATS.asof) < 21 ? " The daily stats job builds this up to a full month." : ""}</p>` : '<p class="hint">This season\'s league-adjusted pace against last season\'s (8+ games). Switches to the past month once the daily stats job has a few weeks of history.</p>'}
      ${up.length ? `<div class="lab good">Risers</div><ol>${up.map(mvRow).join("")}</ol>` : ""}
      ${dn.length ? `<div class="lab bad">Fallers</div><ol>${dn.map(mvRow).join("")}</ol>` : ""}
      ${!up.length && !dn.length ? '<p class="empty">No movement to show yet.</p>' : ""}</section>
    <section class="col u"><h3>${ICON.up} Top 10 under-valued</h3><p class="hint">Producing above their salary and draft slot. On other teams these are the ones to ask about; yours are trade bait.</p><ol>${under.map((x, i) => listRow(x, i, { bait: true })).join("")}</ol></section>
    <section class="col o"><h3>${ICON.down} Top 10 over-valued</h3><p class="hint">Salary or draft slot well above their output. Don't pay full price for these; shop your own.</p><ol>${over.map((x, i) => listRow(x, i)).join("")}</ol></section>
  </div>`;
}
function wantsBlock(t, target) {
  const ask = asksFor(t.code, target), me = teamOf(MINE());
  if (!ask.list.length) return "";
  return `<div class="sec wants"><div class="lab">What they'd want from ${esc(me.name)}</div>
      <p class="hint">Your forwards closest in trade value to ${esc(nm(target.n))} (TV ${target.tv}). ${esc(t.name)} are thinnest at ${POS_NAME[ask.need]}, so those come first when it's close.</p>
      <ul class="asks">${ask.list.map(x => `<li><span class="a1"><b>${esc(nm(x.n))}</b>${vchip(x)}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}<span class="tv">TV ${x.tv}</span></span>
        <span class="a2">${esc(x.pos)} · ${x.age} · ${f2(x.sal)} thru ${esc(x.exp)} · ${esc(keyTxt(x))}${x.pe != null ? ` · PE ${x.pe}` : ""}</span>
        ${mockBtn(t.code, x, target, `Mock for ${nm(target.n)}`)}</li>`).join("")}</ul></div>`;
}
function renderTeams() {
  const teams = ROSTER.teams, me = teamOf(MINE());
  $("rail").innerHTML = teams.map(t => `<a href="#t-${esc(t.code)}">${esc(t.name)}</a>`).join("");
  $("teamlist").innerHTML = teams.map(t => {
    const pk = picks(t.code);
    const vbox = (k, label, list) => list.length ? `<div class="vgrp ${k}"><div class="tag">${k === "under" ? ICON.up : ICON.down}${label}</div>${list.map((p, i) => `<div class="v">
      <div class="nm"><b>${esc(nm(p.n))}</b>${vchip(p)}${pills(p)}</div>${facts(p)}${stats(p, false)}${extras(p)}${say(take(k, t.code, p, i))}</div>`).join("")}</div>` : "";
    const mine = isMine(t.code), wants = mine ? "" : wantsBlock(t, pk.top[0]);
    return `<section class="team" id="t-${esc(t.code)}">
  <div class="th"><h2><span class="rk">#${t.rank}</span>${esc(t.name)}${mine ? ' <span class="pill mine">Yours</span>' : ""}</h2><span class="meta">GM ${esc(t.gm)}</span></div>
  <div class="sec"><div class="lab">${mine ? "Your top 3 prospects" : `Top 3 for ${esc(me.name)} to target`}</div>
  ${pk.top.map((p, i) => playerBlock(p, "top", t.code, i + 1)).join("")}</div>
  <div class="vc">${vbox("under", mine ? "Under-valued · your trade bait" : "Under-priced · ask about these", pk.under)}${vbox("over", mine ? "Over-valued · shop before the price drops" : "Over-priced · don't pay full value", pk.over)}</div>
  ${wants}
</section>`;
  }).join("");
}
function renderMine() {
  const code = VIEW(), t = teamOf(code), m = M.byTeam[code], own = isMine(code), me = teamOf(MINE());
  const ps = m.ps.slice().sort((a, b) => (b.grp !== "G") - (a.grp !== "G") || (b.T ?? -9) - (a.T ?? -9));
  const hot = ps.filter(x => x.hot), ups = ps.filter(x => x.up);
  const cold = ps.filter(x => x.wk && x.wk.score < 0 && x.tv >= BUY_MIN_TV).sort((a, b) => a.wk.score - b.wk.score).slice(0, 3);
  const pk = picks(code), ta = TEAMAI[code];
  const mvList = (list, names) => list?.length ? `<ul class="moves">${list.map(mv => `<li><span class="act ${esc(mv.action.replace(/\s+/g, "-"))}">${esc(mv.action)}</span> <b>${esc(nm(mv.name))}</b> ${esc(mv.why)}</li>`).join("")}</ul>` : "";
  const hotLine = x => `<li><b>${esc(nm(x.n))}</b> ${esc(x.pos)}, ${x.age}: ${esc(keyTxt(x))}${x.dPE != null ? `, NHL PE up ${Math.round(x.dPE)} since ${esc(fmtDate(M.cmp))}` : x.prvE && x.eRaw ? `, ${Math.round((x.eRaw / x.prvE - 1) * 100)}% above last year's league-adjusted pace` : ""}.</li>`;
  const kpi = (n, label, cls = "") => `<div class="kpi ${cls}"><b>${n}</b><span>${label}</span></div>`;
  $("v-mine").innerHTML = `
  <div class="mine-h">
    <label class="sel">${own ? "Team" : "Scouting"} <select id="minesel">${ROSTER.teams.map(x => `<option value="${esc(x.code)}"${x.code === code ? " selected" : ""}>${esc(x.name)}${isMine(x.code) ? " (yours)" : ""}</option>`).join("")}</select></label>
    ${own ? "" : `<button class="btn" id="backmine" type="button">Back to ${esc(me.name)}</button>`}
    <button class="btn" id="analyze" type="button">${ICON.fire.replace('aria-hidden="true"', 'aria-hidden="true" class="ic"')}<span>Analyze with Claude</span></button>
  </div>
  ${own ? "" : `<p class="scout">Scouting <b>${esc(t.name)}</b> (GM ${esc(t.gm)}, #${t.rank}) for ${esc(me.name)}. Everything below is advice for your side of a trade.</p>`}
  <div class="kpis">${own
    ? kpi(ps.length, "prospects") + kpi(hot.length, "hot", "hot") + kpi(ps.filter(x => x.deg > 0).length, "under-valued · trade bait") + kpi(ps.filter(x => x.deg < 0).length, "over-valued · shop") + kpi(ups.length, "contracts up")
    : kpi(ps.length, "prospects") + kpi(ps.filter(x => x.deg > 0).length, "under-priced · ask about") + kpi(ps.filter(x => x.deg < 0).length, "over-priced · avoid") + kpi(hot.length, "hot · price rising", "hot") + kpi(ups.length, "contracts up · leverage")}
  </div>
  ${ta ? `<section class="col analysis"><h3>${own ? `Claude's read on ${esc(t.name)}` : `Claude's read on ${esc(t.name)}, for ${esc(me.name)}`}</h3><p class="hint">${esc(fmtWhen(ta.at))}</p><p>${esc(ta.summary)}</p>${mvList(ta.moves)}${ta.offers?.length ? `<div class="lab">What to offer from ${esc(me.name)}</div>${mvList(ta.offers.map(o => ({ ...o, action: "offer" })))}` : ""}</section>` : ""}
  ${own ? `<section class="col alert"><h3>${ICON.fire} Hot prospect alerts</h3>
    ${hot.length ? `<ul class="alerts">${hot.map(hotLine).join("")}</ul>` : '<p class="empty">No one is heating up right now.</p>'}
  </section>` : `
  <section class="col"><h3>Who to target</h3><p class="hint">${esc(t.name)}'s best forwards for ${esc(me.name)} to go after.</p>
    ${pk.top.map((p, i) => playerBlock(p, "top", code, i + 1)).join("")}
    ${wantsBlock(t, pk.top[0])}</section>
  <div class="grid2">
    <section class="col u"><h3>${ICON.up} Buy windows</h3><p class="hint">Well-rated forwards who fell short of the model's pace last week, so the price may be soft.</p>
      ${cold.length ? `<ul class="alerts">${cold.map(x => `<li><b>${esc(nm(x.n))}</b> ${esc(x.pos)}, ${x.age}: ${esc(wkLine(x))}, a ${x.wk.pe} PE pace against ${x.wk.exp} expected. TV ${x.tv}.</li>`).join("")}</ul>` : '<p class="empty">Nobody worth chasing had a cold week.</p>'}</section>
    <section class="col o"><h3>${ICON.fire} Price rising</h3><p class="hint">Hot right now. Expect ${esc(t.gm)} to ask for more; wait unless you rate the player long term.</p>
      ${hot.length ? `<ul class="alerts">${hot.map(hotLine).join("")}</ul>` : '<p class="empty">No one here is heating up.</p>'}</section>
  </div>`}
  <section class="col"><h3>${own ? "Whole prospect list" : `${esc(t.name)} prospect list`}</h3><p class="hint">Sorted by target score. Tap a row for stats${own ? "" : " and to add a player to a mock trade"}.</p>
  <div class="roster" id="minelist">${ps.map(x => `<details class="rr${x.hot ? " is-hot" : ""}"><summary>
    <span class="rn"><b>${esc(nm(x.n))}</b>${vchip(x)}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}${x.up ? `<span class="pill cu">${ICON.clock}Up ${esc(String(x.exp).slice(0, 4))}</span>` : ""}${x.nofhl ? '<span class="pill nf">No FHL</span>' : ""}<span class="tv" title="Trade value, 0 to 100">TV ${x.tv}</span></span>
    <span class="rm">${esc(x.pos)} · ${x.age} · ${f2(x.sal)} thru ${esc(x.exp)} · <span class="ks">${esc(keyTxt(x))}</span>${x.pe != null ? ` · PE ${x.pe}` : ""} · ETA ${esc(x.eta)}${x.dPE != null ? ` · ${x.dPE >= 0 ? "▲" : "▼"}${Math.abs(Math.round(x.dPE))}` : ""}</span></summary>
    <div class="rd">${facts(x)}${stats(x, true)}${extras(x)}${say(take("top", code, x))}
      <div><button type="button" class="btn sm${inTrade(x.k) ? " on" : ""}" data-trade="${esc(x.k)}">${inTrade(x.k) ? "In the trade · remove" : own ? "Offer in a trade" : "Add to a trade"}</button></div></div></details>`).join("")}</div></section>`;
  const view = v => { store.set(LS_VIEW, v); renderMine(); $("minesel").focus(); };
  $("minesel").addEventListener("change", e => view(e.target.value));
  $("backmine")?.addEventListener("click", () => view(MINE()));
  $("analyze").addEventListener("click", analyzeTeam);
  $("minelist").addEventListener("click", e => { const b = e.target.closest("[data-trade]"); if (b) { const k = b.dataset.trade, open = [...document.querySelectorAll("#minelist details[open] [data-trade]")].map(d => d.dataset.trade); toggleTrade(k); poolResults(); renderMine(); for (const o of open) document.querySelector(`#minelist [data-trade="${CSS.escape(o)}"]`)?.closest("details")?.setAttribute("open", ""); } });
}
// ---------- player pool (search + tag filters) ----------
const POOL = { q: "", team: "", pos: "", tags: new Set(), age: "", pe: "", exp: "", sort: "T", limit: 60 };
const TAGS = [
  ["under", "Under-valued", x => x.deg > 0],
  ["over", "Over-valued", x => x.deg < 0],
  ["fair", "Fairly priced", x => x.deg === 0],
  ["hot", "Hot", x => x.hot],
  ["up", "Contract up", x => x.up],
  ["nhl", "Playing in NHL", x => x.cur.some(l => l.lg === "NHL")],
  ["nofhl", "No FHL", x => x.nofhl],
  ["mine", "Yours", x => isMine(x.t)],
];
const SORTS = {
  T: ["Target score", (a, b) => (b.grp !== "G") - (a.grp !== "G") || (b.T ?? -9) - (a.T ?? -9)],
  tv: ["Trade value", (a, b) => b.tv - a.tv],
  under: ["Most under-valued", (a, b) => (b.gap ?? -99) - (a.gap ?? -99)],
  over: ["Most over-valued", (a, b) => (a.gap ?? 99) - (b.gap ?? 99)],
  pe: ["NHL PE", (a, b) => (b.pe ?? -1) - (a.pe ?? -1)],
  move: ["Biggest risers", (a, b) => (b.dPE ?? -99) - (a.dPE ?? -99)],
  age: ["Youngest", (a, b) => a.age - b.age || (b.T ?? -9) - (a.T ?? -9)],
  sal: ["Cheapest", (a, b) => a.sal - b.sal || (b.T ?? -9) - (a.T ?? -9)],
  name: ["Name", (a, b) => a.n.localeCompare(b.n)],
};
const fold = s => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
function poolMatches(x) {
  const P = POOL;
  if (P.q) { const hay = fold(`${x.n} ${nm(x.n)} ${x.nhl} ${x.team?.name} ${x.key?.tm || ""}`); if (!fold(P.q).split(/\s+/).every(w => hay.includes(w))) return false; }
  if (P.team && x.t !== P.team) return false;
  if (P.pos && !(P.pos === "G" ? x.grp === "G" : x.pos.split(/[/,]/).includes(P.pos))) return false;
  if (P.age && x.age > +P.age) return false;
  if (P.pe && !(x.pe >= +P.pe)) return false;
  if (P.exp && String(x.exp).slice(0, 4) !== P.exp) return false;
  for (const t of P.tags) if (!TAGS.find(d => d[0] === t)[2](x)) return false;
  return true;
}
const opt = (v, label, cur) => `<option value="${esc(v)}"${String(cur) === String(v) ? " selected" : ""}>${esc(label)}</option>`;
function renderPool() {
  const P = POOL;
  const years = [...new Set(M.all.map(x => String(x.exp).slice(0, 4)))].filter(Boolean).sort();
  $("v-pool").innerHTML = `
  <section class="col filters" aria-label="Filters">
    <label class="srch"><span class="vh">Search players</span>
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      <input id="pq" type="search" placeholder="Name, NHL org or FHL team" value="${esc(P.q)}" autocomplete="off" spellcheck="false"></label>
    <div class="chips" role="group" aria-label="Tags">${TAGS.map(([k, label]) => `<button type="button" class="chip ${k}" data-tag="${k}" aria-pressed="${P.tags.has(k)}">${k === "under" ? ICON.up : k === "over" ? ICON.down : k === "hot" ? ICON.fire : k === "up" ? ICON.clock : ""}${esc(label)}</button>`).join("")}</div>
    <div class="fsel">
      <label class="sel">FHL team<select data-f="team">${opt("", "All teams", P.team)}${ROSTER.teams.map(t => opt(t.code, t.name, P.team)).join("")}</select></label>
      <label class="sel">Position<select data-f="pos">${[["", "All"], ["C", "C"], ["LW", "LW"], ["RW", "RW"], ["G", "G"]].map(([v, l]) => opt(v, l, P.pos)).join("")}</select></label>
      <label class="sel">Age<select data-f="age">${opt("", "Any", P.age)}${[19, 20, 21, 22, 23].map(a => opt(a, `${a} or younger`, P.age)).join("")}</select></label>
      <label class="sel">NHL PE<select data-f="pe">${opt("", "Any", P.pe)}${[15, 30, 45, 60].map(v => opt(v, `${v}+`, P.pe)).join("")}</select></label>
      <label class="sel">Contract ends<select data-f="exp">${opt("", "Any year", P.exp)}${years.map(y => opt(y, y, P.exp)).join("")}</select></label>
      <label class="sel">Sort by<select data-f="sort">${Object.entries(SORTS).map(([k, [l]]) => opt(k, l, P.sort)).join("")}</select></label>
    </div>
    <div class="frow"><span id="pcount" class="hint" role="status" aria-live="polite"></span><button type="button" class="btn sm" id="pclear">Clear filters</button></div>
  </section>
  <section class="col"><div class="roster" id="pres"></div><button type="button" class="btn more" id="pmore" hidden>Show more</button></section>`;
  const v = $("v-pool");
  $("pq").addEventListener("input", e => { P.q = e.target.value; P.limit = 60; poolResults(); });
  v.querySelectorAll("[data-tag]").forEach(b => b.addEventListener("click", () => {
    const k = b.dataset.tag, on = !P.tags.has(k);
    on ? P.tags.add(k) : P.tags.delete(k);
    // under / over / fair are one choice, so picking one clears the others
    if (on && ["under", "over", "fair"].includes(k)) for (const o of ["under", "over", "fair"]) if (o !== k) P.tags.delete(o);
    v.querySelectorAll("[data-tag]").forEach(x => x.setAttribute("aria-pressed", P.tags.has(x.dataset.tag)));
    P.limit = 60; poolResults();
  }));
  v.querySelectorAll("select[data-f]").forEach(s => s.addEventListener("change", () => { P[s.dataset.f] = s.value; P.limit = 60; poolResults(); }));
  $("pclear").addEventListener("click", () => { Object.assign(P, { q: "", team: "", pos: "", tags: new Set(), age: "", pe: "", exp: "", sort: "T", limit: 60 }); renderPool(); });
  $("pmore").addEventListener("click", () => { P.limit += 60; poolResults(); });
  $("pres").addEventListener("click", e => { const b = e.target.closest("[data-trade]"); if (b) { toggleTrade(b.dataset.trade); poolResults(); } });
  poolResults();
}
function poolResults() {
  const list = M.all.filter(poolMatches).sort(SORTS[POOL.sort]?.[1] || SORTS.T[1]);
  const shown = list.slice(0, POOL.limit);
  $("pcount").textContent = `${list.length} player${list.length === 1 ? "" : "s"}${list.length > shown.length ? `, showing ${shown.length}` : ""}`;
  $("pres").innerHTML = shown.length ? shown.map(x => {
    const inT = inTrade(x.k);
    return `<details class="rr${x.hot ? " is-hot" : ""}"><summary>
    <span class="rn"><b>${esc(nm(x.n))}</b>${vchip(x)}${pills(x)}<span class="tv" title="Trade value, 0 to 100">TV ${x.tv}</span></span>
    <span class="rm">${esc(x.team?.name)} · ${esc(x.pos)} · ${x.age} · ${f2(x.sal)} thru ${esc(x.exp)} · <span class="ks">${esc(keyTxt(x))}</span>${x.pe != null ? ` · PE ${x.pe}` : ""} · ETA ${esc(x.eta)}${x.dPE != null ? ` · ${x.dPE >= 0 ? "▲" : "▼"}${Math.abs(Math.round(x.dPE))}` : ""}</span></summary>
    <div class="rd">${facts(x)}${stats(x, true)}${extras(x)}${say(take("top", x.t, x))}
      <div><button type="button" class="btn sm${inT ? " on" : ""}" data-trade="${esc(x.k)}">${inT ? "In the trade · remove" : isMine(x.t) ? "Offer in a trade" : "Add to a trade"}</button></div></div></details>`;
  }).join("") : '<p class="empty">No players match these filters.</p>';
  $("pmore").hidden = list.length <= shown.length;
}

// ---------- mock trade ----------
const LS_TRADE = "fhl.trade.v1";
let TRADE = null;
function tradeState() {
  if (!TRADE) { try { TRADE = JSON.parse(store.get(LS_TRADE) || "null"); } catch { TRADE = null; } }
  const mine = MINE();
  if (!TRADE || TRADE.mine !== mine) TRADE = { mine, partner: TRADE?.partner && TRADE.partner !== mine ? TRADE.partner : "", give: [], get: [] };
  if (!teamOf(TRADE.partner) || TRADE.partner === mine) TRADE.partner = ROSTER.teams.find(t => t.code !== mine).code;
  // drop anyone who has moved teams or left the list since the trade was saved
  TRADE.give = TRADE.give.filter(k => M.byK[k]?.t === mine);
  TRADE.get = TRADE.get.filter(k => M.byK[k]?.t === TRADE.partner);
  return TRADE;
}
const saveTrade = () => store.set(LS_TRADE, JSON.stringify(TRADE));
const inTrade = k => { const T = tradeState(); return T.give.includes(k) || T.get.includes(k); };
function toggleTrade(k) {
  const T = tradeState(), x = M.byK[k]; if (!x) return;
  const side = x.t === T.mine ? "give" : "get";
  if (side === "get" && x.t !== T.partner) { T.partner = x.t; T.get = []; }
  const arr = T[side], i = arr.indexOf(k);
  i >= 0 ? arr.splice(i, 1) : arr.push(k);
  saveTrade(); renderTrade();
}
function tradeTotals(ps) {
  const sum = f => ps.reduce((a, x) => a + (f(x) || 0), 0);
  return { tv: sum(x => x.tv), pe: sum(x => x.pe), val: sum(x => x.deg), sal: sum(x => x.sal), yrs: sum(x => x.runway), up: ps.filter(x => x.up).length, n: ps.length };
}
function renderTrade() {
  const T = tradeState(), me = teamOf(T.mine), them = teamOf(T.partner);
  const give = T.give.map(k => M.byK[k]), get = T.get.map(k => M.byK[k]);
  const G = tradeTotals(give), R = tradeTotals(get);
  const tot = G.tv + R.tv, empty = !give.length && !get.length;
  const youShare = tot ? R.tv / tot : .5; // share of the total trade value that comes to you
  const diff = R.tv - G.tv, rel = Math.max(G.tv, R.tv) ? diff / Math.max(G.tv, R.tv) : 0;
  const verdict = empty ? "Pick players on both sides to see who the trade favours."
    : !give.length || !get.length ? `Add at least one player from ${!give.length ? "your side" : esc(them.name)} to balance it.`
    : Math.abs(rel) < .1 ? "Fair trade: within 10% either way."
    : diff > 0 ? `Favours you by ${diff} trade value (${Math.round(rel * 100)}%).` : `Favours ${esc(them.name)} by ${-diff} trade value (${Math.round(-rel * 100)}%).`;
  const cls = empty || !give.length || !get.length ? "" : Math.abs(rel) < .1 ? "even" : diff > 0 ? "you" : "them";
  const sideRow = (x, side) => `<li class="tr"><div class="tr1"><b>${esc(nm(x.n))}</b>${vchip(x)}${x.up ? `<span class="pill cu">${ICON.clock}Up ${esc(String(x.exp).slice(0, 4))}</span>` : ""}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}${x.nofhl ? '<span class="pill nf">No FHL</span>' : ""}
      <span class="tv">TV ${x.tv}</span><button type="button" class="x" data-trade="${esc(x.k)}" aria-label="Remove ${esc(nm(x.n))} from the trade" title="Remove">×</button></div>
    <div class="tr2">${esc(x.pos)} · ${x.age} (${x.runway} yr${x.runway === 1 ? "" : "s"} to ${AGE_OUT}) · ${f2(x.sal)} thru ${esc(x.exp)} · <span class="ks">${esc(keyTxt(x))}</span>${x.pe != null ? ` · PE ${x.pe}` : ""} · ETA ${esc(x.eta)}</div></li>`;
  const sideBox = (label, ps, t, side) => `<div class="tside ${side}"><div class="lab">${esc(label)}</div>${ps.length ? `<ul class="tl-list">${ps.map(x => sideRow(x, side)).join("")}</ul>` : `<p class="empty">Nobody yet. Pick from ${side === "give" ? "your list" : `the ${esc(t.name)} list`} below.</p>`}</div>`;
  const better = (a, b, hi = true) => a === b ? "" : (hi ? a > b : a < b) ? "win" : "";
  const cmpRow = (label, g, r, fmt = v => v, hi = true, hint = "") => `<tr><th scope="row">${esc(label)}${hint ? `<span class="hint"> ${esc(hint)}</span>` : ""}</th><td class="${better(g, r, hi)}">${fmt(g)}</td><td class="${better(r, g, hi)}">${fmt(r)}</td></tr>`;
  const sgn = v => (v > 0 ? "+" : "") + v;
  const picker = (t, side) => {
    const m = M.byTeam[t.code], sel = new Set(side === "give" ? T.give : T.get);
    const ps = m.ps.slice().sort((a, b) => b.tv - a.tv);
    return `<section class="col pick"><h3>${side === "give" ? "Your prospects" : `${esc(t.name)} prospects`}</h3>
      ${side === "get" ? `<label class="sel">Trade with<select id="tpartner">${ROSTER.teams.filter(x => x.code !== T.mine).map(x => opt(x.code, x.name, T.partner)).join("")}</select></label>` : `<p class="hint">${esc(me.name)} · tap a player to put them in the trade.</p>`}
      <div class="plist">${ps.map(x => `<button type="button" class="pk${sel.has(x.k) ? " on" : ""}" data-trade="${esc(x.k)}" aria-pressed="${sel.has(x.k)}">
        <span class="pk1"><b>${esc(nm(x.n))}</b>${vchip(x)}${x.up ? `<span class="pill cu">${ICON.clock}Up</span>` : ""}${x.hot ? `<span class="pill hot">${ICON.fire}Hot</span>` : ""}<span class="tv">TV ${x.tv}</span></span>
        <span class="pk2">${esc(x.pos)} · ${x.age} · ${f2(x.sal)} thru ${esc(x.exp)} · ${esc(keyTxt(x))}${x.pe != null ? ` · PE ${x.pe}` : ""}</span></button>`).join("")}</div></section>`;
  };
  $("v-trade").innerHTML = `
  <section class="col trade" aria-labelledby="h-trade">
    <div class="trade-h"><h3 id="h-trade">Mock trade: ${esc(me.name)} and ${esc(them.name)}</h3>${empty ? "" : '<button type="button" class="btn sm" id="tclear">Clear trade</button>'}</div>
    <div class="meter ${cls}" role="img" aria-label="${esc(verdict.replace(/<[^>]+>/g, ""))}">
      <div class="mlab"><span>You get <b>${R.tv}</b></span><span>${esc(them.name)} get <b>${G.tv}</b></span></div>
      <div class="mbar"><span class="seg you" style="width:${(youShare * 100).toFixed(1)}%"></span><span class="seg them"></span><span class="mid" aria-hidden="true"></span></div>
      <p class="verdict">${verdict}</p>
    </div>
    <div class="tsides">${sideBox("You give", give, me, "give")}${sideBox("You get", get, them, "get")}</div>
    ${empty ? "" : `<table class="tcmp"><thead><tr><th></th><td>You give</td><td>You get</td></tr></thead><tbody>
      ${cmpRow("Trade value", G.tv, R.tv)}
      ${cmpRow("NHL PE", G.pe, R.pe, v => v, true, "projected FHL pts per 82")}
      ${cmpRow("Value score", G.val, R.val, sgn, true, "−5 to +5 each")}
      ${cmpRow("Salary", +G.sal.toFixed(2), +R.sal.toFixed(2), f2, false, "lower is better")}
      ${cmpRow("Prospect years left", G.yrs, R.yrs, v => v, true, `before ${AGE_OUT}`)}
      ${cmpRow("Contracts up", G.up, R.up, v => v, false)}
    </tbody></table>
    <p class="hint">Your prospect salary ${R.sal > G.sal ? "goes up" : R.sal < G.sal ? "goes down" : "stays the same"}${R.sal !== G.sal ? ` by ${f2(Math.abs(R.sal - G.sal))}` : ""}. The bar compares trade value: each player's rank in the target score (production for league, age and draft slot, plus room under the 1.75 salary max and years before ${AGE_OUT}), scaled 0 to 100 and curved so one top prospect outweighs several depth pieces. Goalies are ranked among goalies and top out at ${GOALIE_TV_MAX}, since the model rates them mostly on draft slot and salary.</p>`}
  </section>
  <div class="grid2">${picker(me, "give")}${picker(them, "get")}</div>`;
  $("tpartner")?.addEventListener("change", e => { T.partner = e.target.value; T.get = []; saveTrade(); renderTrade(); });
  $("tclear")?.addEventListener("click", () => { T.give = []; T.get = []; saveTrade(); renderTrade(); });
}
function tradeClick(e) {
  const b = e.target.closest("[data-trade]"); if (!b) return;
  const k = b.dataset.trade, inList = b.classList.contains("pk");
  toggleTrade(k);
  // keep keyboard focus on the same player after the re-render
  const sel = `${inList ? ".pk" : ".x"}[data-trade="${CSS.escape(k)}"]`;
  (document.querySelector(sel) || document.querySelector(`.pk[data-trade="${CSS.escape(k)}"]`))?.focus({ preventScroll: true });
}

function renderStatus() {
  const bits = [`<span>Stats through <b>${esc(fmtDate(STATS.asof))}</b></span>`];
  bits.push(AI?.at ? `<span>Takes by <b>Claude</b>, ${esc(fmtWhen(AI.at))}</span>` : `<span>Takes from the <b>${esc(fmtDate(NOTES.asof))}</b> report</span>`);
  if (!store.get(LS_KEY)) bits.push(`<span>No AI key yet</span>`);
  const gh = ghRepo();
  if (gh) bits.push(`<span><a href="https://github.com/${gh}/actions/workflows/stats.yml" target="_blank" rel="noopener" style="color:inherit">Stats job</a></span>`);
  $("status").innerHTML = bits.join("");
}
function ghRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  if (!m) return null;
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return repo ? `${m[1]}/${repo}` : `${m[1]}/${m[1]}.github.io`;
}

// ---------- tabs ----------
function route() {
  const h = location.hash.slice(1);
  const tab = ["mine", "pool", "trade"].includes(h) ? h : h === "teams" || h.startsWith("t-") ? "teams" : "league";
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", b.dataset.tab === tab);
  for (const v of ["league", "teams", "mine", "pool", "trade"]) $("v-" + v).hidden = v !== tab;
  $("railnav").hidden = tab !== "teams";
  if (h.startsWith("t-")) requestAnimationFrame(() => document.getElementById(h)?.scrollIntoView());
}
document.querySelectorAll(".tabs button").forEach(b => b.addEventListener("click", () => {
  if (location.hash.slice(1) !== b.dataset.tab) history.pushState(null, "", "#" + b.dataset.tab);
  route(); window.scrollTo({ top: document.querySelector(".tabs").offsetTop - 4 });
}));
window.addEventListener("hashchange", route);
$("v-trade").addEventListener("click", tradeClick);
document.addEventListener("click", e => { const b = e.target.closest("[data-mock]"); if (b) mockTrade(b.dataset.mock); });

// ---------- progress ----------
function prog(msg, err = false) { const el = $("prog"); el.textContent = msg || ""; el.classList.toggle("on", !!msg); el.classList.toggle("err", err); }
function busy(on) { const b = $("refresh"); b.disabled = on; b.classList.toggle("spin", on); b.querySelector("span").textContent = on ? "Refreshing…" : "Refresh"; }

// ---------- key dialog ----------
function askKey(reason) {
  return new Promise(resolve => {
    const dlg = $("keydlg"), has = !!store.get(LS_KEY);
    $("keywhy").textContent = reason || (has ? "A key is saved in this browser. Paste a new one to replace it, or remove it." : "Refresh asks Claude to re-read every team and update the value picks and takes. Add an Anthropic API key to turn that on.");
    $("keyin").value = ""; $("keyerr").textContent = ""; $("keyrm").hidden = !has;
    const done = () => {
      dlg.removeEventListener("close", done);
      if (dlg.returnValue === "save") {
        const v = $("keyin").value.trim();
        if (v) { if (!store.set(LS_KEY, v)) prog("This browser blocked saving the key (private mode?).", true); resolve(v); renderStatus(); return; }
      }
      if (dlg.returnValue === "remove") { store.del(LS_KEY); renderStatus(); }
      resolve(store.get(LS_KEY));
    };
    dlg.returnValue = "";
    dlg.addEventListener("close", done);
    dlg.showModal();
    setTimeout(() => $("keyin").focus(), 30);
  });
}
$("keyform").addEventListener("submit", e => {
  if (e.submitter?.value === "save" && !$("keyin").value.trim()) { e.preventDefault(); $("keyerr").textContent = "Paste a key first."; $("keyin").focus(); }
  else if (e.submitter?.value === "save" && !/^sk-ant-/.test($("keyin").value.trim())) { e.preventDefault(); $("keyerr").textContent = "That doesn't look like an Anthropic key (they start with sk-ant-)."; }
});
$("keyrm").addEventListener("click", () => $("keydlg").close("remove"));
$("settings").addEventListener("click", () => askKey());

// ---------- Claude ----------
const LEAGUE_FACTS = `League facts:
- Skater scoring: 1 per goal, 1 per assist, plus 1 extra for each power-play, short-handed or game-winning goal. Goalies: 2 per win, 3 per shutout, 1 per OT loss.
- Each team keeps a prospect list. Salaries run from 0.1 to 1.75 and stay fixed until the contract's expiry year. Cheap salary on a long deal is valuable; a contract expiring soon is a decision point.
- "NO FHL" means the player can't play for an FHL team this season (he's still a keeper asset).
- League-strength factors used to compare scoring across leagues (NHL = 1): KHL .77, SHL .57, DEL .5, Liiga .43, AHL .39, Allsvenskan/VHL .3, NCAA .21, ECHL .2, OHL/WHL .14, USHL/NTDP/MHL .12, QMJHL .11, Swedish/Finnish U20 .08.
- Defensemen are left out of this report entirely; you will only see forwards and goalies. Judge forwards on offense.
- Prospects age out at 24. More years left as a prospect and a salary further under the 1.75 maximum both add value.
- Value score runs from −5 (badly over-valued) to +5 (badly under-valued). NHL PE is projected FHL points per 82 NHL games at the current league-adjusted pace.`;
const SYSTEM = `You are a sharp fantasy hockey analyst writing a prospect report for a keeper league called the FHL. The report has exactly one reader: the manager of one team (named in each request). Everything you write is advice for that manager, never for the manager of the team being described.

${LEAGUE_FACTS}

You'll get one fantasy team's whole prospect list with this season's stats, last season's main line, and the model's numbers. Choose:
1. top: the 3 best prospects to target in a trade (long-term fantasy value: production adjusted for league, age and position group, role, draft pedigree, contract). The model order is a strong prior; depart from it only with a clear reason.
2. under: the 3 players most under-valued relative to salary and draft slot, most under-valued first.
3. over: the 3 players most over-valued relative to salary and draft slot, most over-valued first.
For under and over, prefer skaters who have played this season, and never list the same player in both.

For every pick give:
- take: 1 or 2 plain sentences, 35 words at most. Lead with the key number from the stats you were given (never invent stats), then the why. No hype, no emojis, no hedging filler.
- comp: one current or recent NHL player with a similar style and projected path (e.g. "Adam Fox"). Name only.`;

function playerLine(x) {
  const cur = x.cur.length ? x.cur.map(l => l.fp != null && l.w == null ? `NHL ${l.gp}gp ${l.fp} FHL pts${l.g != null ? ` (${l.g}-${l.a}-${l.p})` : ""}` : l.w != null ? `${lgName(l.lg)} ${l.gp}gp ${l.w}W sv ${l.sv ?? "?"}` : `${lgName(l.lg)} ${l.gp}gp ${l.g}-${l.a}-${l.p}`).join("; ") : "no games";
  const prv = x.prv ? `${lgName(x.prv.lg)} ${x.prv.gp}gp ${x.prv.p}pts` : "–";
  return `${x.n} | ${x.pos} | age ${x.age} (${x.runway} yrs to 24) | ${x.nhl || "unsigned"} | salary ${x.sal} thru ${x.exp} (${f2(x.capRoom)} under max)${x.up ? " (contract up soon)" : ""} | ${drs(x)}${x.nofhl ? " | NO FHL" : ""} | this season: ${cur} | last season: ${prv} | value ${x.deg ?? "n/a"} | NHL PE ${x.pe ?? "n/a"} | ETA ${x.eta}${x.dPE != null ? ` | PE change ${Math.round(x.dPE)}` : ""}`;
}
function teamPayload(code) {
  const m = M.byTeam[code];
  return `Team: ${m.team.name} (standings #${m.team.rank})${isMine(code) ? ` — this is the reader's own team (${teamOf(MINE()).name}), so 'top' means the prospects to build around or sell for the most, and 'under-valued' players are trade bait to shop` : ` — the reader manages ${teamOf(MINE()).name}, a rival team. Write every take as advice to that reader: is this player worth trading for, and at what price. Under-valued players here are the ones to ask about; over-valued ones are not worth full price.`}\nStats through ${STATS.asof}.\nModel picks: top ${m.top.map(x => x.n).join(" / ")}; under ${m.under.map(x => x.n).join(" / ") || "none"}; over ${m.over.map(x => x.n).join(" / ") || "none"}.\n\nProspects (name | pos | age | NHL org | contract | draft | stats | model):\n${m.ps.map(playerLine).join("\n")}`;
}
function schemaFor(code) {
  const names = M.byTeam[code].ps.map(x => x.n);
  const item = { type: "object", additionalProperties: false, required: ["name", "take", "comp"], properties: { name: { type: "string", enum: names }, take: { type: "string" }, comp: { type: "string" } } };
  return { type: "object", additionalProperties: false, required: ["top", "under", "over"],
    properties: { top: { type: "array", items: item, description: "Exactly 3 players, best first" }, under: { type: "array", items: item, description: "Exactly 3 players" }, over: { type: "array", items: item, description: "Exactly 3 players" } } };
}
class AuthErr extends Error {}
async function sdkClient(key) {
  let Anthropic;
  try { ({ default: Anthropic } = await import(SDK_URL)); }
  catch (e) { console.error("SDK load failed", e); throw new Error(`Couldn't load the Claude SDK (${e?.message || e}). Try reloading the page.`); }
  return new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 3 });
}
async function ask(client, system, user, schema, maxTokens = 10000) {
  let msg;
  try {
    msg = await client.beta.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if the model declines, the API retries on Anthropic's recommended fallback model
      output_config: { effort: "low", format: { type: "json_schema", schema } },
      system,
      messages: [{ role: "user", content: user }],
    });
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) throw new AuthErr(e.status === 401 ? "Anthropic rejected that API key." : "That API key isn't allowed to use this model.");
    throw e;
  }
  if (msg.stop_reason === "refusal") throw new Error("declined");
  if (msg.stop_reason === "max_tokens") throw new Error("cut off");
  return JSON.parse(msg.content.filter(b => b.type === "text").map(b => b.text).join(""));
}
async function reassess(key) {
  const client = await sdkClient(key);
  const codes = ROSTER.teams.map(t => t.code);
  const next = { at: null, model: MODEL, statsAsof: STATS.asof, teams: { ...(AI?.teams || {}) } };
  let done = 0, failed = [], auth = null;
  const queue = [...codes];
  prog(`Claude is re-assessing teams… 0 of ${codes.length}`);
  async function worker() {
    while (queue.length && !auth) {
      const code = queue.shift();
      try {
        const out = await ask(client, SYSTEM, teamPayload(code), schemaFor(code));
        if (!Array.isArray(out.top) || !Array.isArray(out.under) || !Array.isArray(out.over)) throw new Error("bad shape");
        next.teams[code] = out;
      } catch (e) {
        if (e instanceof AuthErr) { auth = e; break; }
        console.warn(code, e); failed.push(code);
      }
      done++;
      prog(`Claude is re-assessing teams… ${done} of ${codes.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (auth) throw auth;
  if (failed.length === codes.length) throw new Error("Claude couldn't re-assess any team. Try again in a minute.");
  next.at = new Date().toISOString();
  AI = next;
  store.set(LS_AI, JSON.stringify(AI));
  return failed;
}
async function withKey(reason, fn) {
  let key = store.get(LS_KEY);
  if (!key) { key = await askKey(reason); if (!key) return false; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await fn(key); return true; }
    catch (e) {
      if (e instanceof AuthErr && attempt === 0) { key = await askKey(e.message + " Paste a working key to continue."); if (!key) { prog(e.message, true); return false; } continue; }
      throw e;
    }
  }
}
async function analyzeTeam() {
  const code = VIEW(), t = teamOf(code), own = isMine(code), me = teamOf(MINE()), btn = $("analyze");
  btn.disabled = true; btn.classList.add("spin"); prog(own ? `Claude is analyzing ${t.name}…` : `Claude is scouting ${t.name} for ${me.name}…`);
  try {
    const move = (names, actions) => ({ type: "object", additionalProperties: false, required: ["name", "action", "why"], properties: {
      name: { type: "string", enum: names }, action: { type: "string", enum: actions }, why: { type: "string", description: "One sentence, 25 words at most, citing a number given" } } });
    const names = M.byTeam[code].ps.map(x => x.n);
    const schema = own
      ? { type: "object", additionalProperties: false, required: ["summary", "moves"], properties: {
          summary: { type: "string", description: "3 or 4 sentences on the state of this prospect pool" },
          moves: { type: "array", description: "4 to 6 suggested moves, most important first", items: move(names, ["hold", "sell", "promote", "watch", "drop"]) } } }
      : { type: "object", additionalProperties: false, required: ["summary", "moves", "offers"], properties: {
          summary: { type: "string", description: `3 or 4 sentences for the ${me.name} manager: what this team has worth going after, where its list is thin, and how to approach its GM` },
          moves: { type: "array", description: `4 to 6 of THIS team's players, most important first, each with what the ${me.name} manager should do about them`, items: move(names, ["target", "buy low", "watch", "avoid"]) },
          offers: { type: "array", description: `2 or 3 ${me.name} players to offer this team, best fit first`, items: { type: "object", additionalProperties: false, required: ["name", "why"], properties: { name: { type: "string", enum: M.byTeam[MINE()].ps.map(x => x.n) }, why: { type: "string", description: "One sentence, 25 words at most: why this team would want the player and why the reader can spare them" } } } } } };
    const sys = own
      ? `You are a fantasy hockey analyst advising the GM of one FHL keeper-league team on their prospect list.\n\n${LEAGUE_FACTS}\n\nGive a quick, practical read: where the pool is strong or thin, who is heating up, contracts coming up, and who to hold, sell (trade bait), promote to the active roster, watch, or drop. Use only the numbers given. Plain sentences, no hype, no emojis.`
      : `You are a fantasy hockey analyst advising the GM of ${me.name}, an FHL keeper-league team. You are scouting a rival team's prospect list for a possible trade. Your only reader is the ${me.name} GM: never give advice to the rival's manager, and never say what the rival should hold, sell, promote or drop.\n\n${LEAGUE_FACTS}\n\nSay which of the rival's prospects to target, which are under-priced or in a cold spell (buy low), which to watch, and which to avoid because salary or draft slot outruns output. Then pick ${me.name} players to offer: ones the rival would want (their thin positions, comparable trade value) that ${me.name} can spare (over-valued, hot and likely to cool, or surplus at a position). Use only the numbers given. Plain sentences, no hype, no emojis.`;
    const user = own ? teamPayload(code) : `RIVAL TEAM TO SCOUT\n${teamPayload(code)}\n\nTrade value (0 to 100) for the rival's players: ${M.byTeam[code].ps.map(x => `${x.n} ${x.tv}`).join("; ")}\n\nTHE READER'S OWN TEAM\n${teamPayload(MINE())}\n\nTrade value for the reader's players: ${M.byTeam[MINE()].ps.map(x => `${x.n} ${x.tv}`).join("; ")}`;
    const ok = await withKey("Analyze with Claude needs an Anthropic API key.", async key => {
      const client = await sdkClient(key);
      const out = await ask(client, sys, user, schema, 8000);
      TEAMAI[code] = { ...out, at: new Date().toISOString() };
      store.set(LS_TEAMAI, JSON.stringify(TEAMAI));
    });
    if (ok) { renderMine(); prog(""); } else prog("Analysis skipped: no API key.");
  } catch (e) { console.error(e); prog(e.message || "Analysis failed.", true); }
  finally { const b = $("analyze"); if (b) { b.disabled = false; b.classList.remove("spin"); } }
}

// ---------- refresh button ----------
async function refresh() {
  busy(true); prog("Loading the latest stats…");
  try {
    [STATS, ROSTER, HIST] = await Promise.all([getJSON("data/stats.json"), getJSON("data/players.json").then(noD), getJSON("data/history.json", true)]);
    HIST = HIST || { dates: {} };
    render();
    let failed = null;
    const ok = await withKey("Stats are updated. To have Claude re-assess the value picks and write fresh takes, add an Anthropic API key.", async key => { failed = await reassess(key); });
    if (!ok) { prog(`Stats updated (through ${fmtDate(STATS.asof)}). Claude re-assess skipped: no API key.`); return; }
    render();
    const n = ROSTER.teams.length;
    prog(failed.length ? `Done. Claude re-assessed ${n - failed.length} of ${n} teams; ${failed.length} kept their earlier takes.` : `Done. Stats through ${fmtDate(STATS.asof)}, and Claude re-assessed all ${n} teams.`);
    setTimeout(() => prog(""), 8000);
  } catch (e) {
    console.error(e); prog(e.message || "Refresh failed.", true);
  } finally { busy(false); }
}
$("refresh").addEventListener("click", refresh);

// ---------- boot ----------
loadAll().then(() => { render(); route(); }).catch(e => { console.error(e); $("v-league").innerHTML = `<p class="empty">Couldn't load the report data (${esc(e.message)}).</p>`; });
globalThis.FHL = { get model() { return M; } }; // handy for debugging in the console
