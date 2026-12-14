/* ===========================================================================
   Volatility Desk — UI, screens and charts.
   Pure maths lives in engine.js (cross-checked against Python; see engine.test.mjs).
   No build step: this is an ES module loaded straight by index.html.
   =========================================================================== */
import * as ENG from "./engine.js";
import { WORKER_BASE, DATA_BRANCH_BASE, SEED_BASE, DEFAULTS } from "./config.js";

/* ---------- small helpers ---------- */
const $ = id => document.getElementById(id);
const pc  = (v, d = 2) => isFinite(v) ? (v * 100).toFixed(d) + "%" : "—";
const cur = (v, d = 2) => isFinite(v) ? (v < 0 ? "−$" : "$") + Math.abs(v).toFixed(d) : "—";
const num = (v, d = 2) => isFinite(v) ? v.toFixed(d) : "—";
const sgn = (v, d = 2) => isFinite(v) ? (v > 0 ? "+" : "") + v.toFixed(d) : "—";
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const median = a => { const b = a.filter(isFinite).sort((x, y) => x - y); if (!b.length) return NaN;
  const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const meanOf = a => { const b = a.filter(isFinite); return b.length ? b.reduce((s, v) => s + v, 0) / b.length : NaN; };
const sdOf = a => { const b = a.filter(isFinite); if (b.length < 2) return NaN;
  const m = meanOf(b); return Math.sqrt(b.reduce((s, v) => s + (v - m) ** 2, 0) / (b.length - 1)); };

/* ---------- models, in fixed colour order ---------- */
const MODELS = [
  { id: "Close-to-close",  slot: 0, kind: "static", blurb: "Standard deviation of closing log returns. Unbiased, and the noisiest thing here." },
  { id: "Zero-mean",       slot: 1, kind: "static", blurb: "Same, assuming zero drift. Usually the better choice over short windows." },
  { id: "Parkinson",       slot: 2, kind: "range",  blurb: "High-low range. ~5x more efficient per day, and blind to overnight gaps." },
  { id: "Garman-Klass",    slot: 3, kind: "range",  blurb: "Open, high, low, close. Most efficient of the range family, same blindness." },
  { id: "Rogers-Satchell", slot: 4, kind: "range",  blurb: "Range-based but drift-robust: best on a strongly trending asset." },
  { id: "Yang-Zhang",      slot: 5, kind: "static", blurb: "Adds the overnight gap back in. The fix when range estimators read low." },
  { id: "EWMA",            slot: 6, kind: "dyn",    blurb: "Exponentially weights recent days. Reacts to regime change; forecasts flat forever." },
  { id: "GARCH(1,1)",      slot: 7, kind: "dyn",    blurb: "Fitted by maximum likelihood. The only model here that mean-reverts, so the only one with a real term structure." },
];

/* ---------- global state ---------- */
const ST = {
  symbol: null, meta: null, bars: [], S: null, est: null, ewma: null, garch: null,
  diag: null, cone: null, win: DEFAULTS.window,
  selected: new Set(DEFAULTS.models),
  isCall: true, clock: "calendar", tab: "desk",
  manifest: [], analysed: new Map(), custom: new Map(),
  deskRows: [], deskBusy: false, deskSort: { key: "conePct", dir: -1 },
  impliedBy: new Map(), surfGrid: null, dataSource: "—",
};

/* ===========================================================================
   DATA
   =========================================================================== */
/* Like fetchJSON but keeps the body on a non-2xx, so the service's own error text
   reaches the user instead of a bare status code. */
const fetchJSONLoose = async (url, ms = 20000) => {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, mode: "cors" });
    let body = null;
    try { body = await r.json(); } catch (_) { /* not JSON */ }
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: null, netErr: e.name === "AbortError" ? "timed out" : "could not be reached" };
  } finally { clearTimeout(t); }
};
const fetchJSON = async (url, ms = 15000) => {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, mode: "cors" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
};
const barsOf = rows => rows.map(r => ({ d: r[0], o: r[1], h: r[2], l: r[3], c: r[4] }));

async function loadManifest() {
  for (const [base, label] of [[DATA_BRANCH_BASE, "nightly"], [SEED_BASE, "seed"]]) {
    try {
      const j = await fetchJSON(`${base}/index.json`, 9000);
      if (j?.symbols?.length) { ST.dataSource = label; return { base, label, manifest: j }; }
    } catch (_) { /* try the next source */ }
  }
  return null;
}

/* ---------- where live data comes from ----------
   Kept in this browser only (localStorage), never committed, never sent anywhere
   except the service you point it at. Either one makes the ticker box work for
   ANY symbol; you do not need both, and you do not need either to use the watchlist. */
const SKEY = "voldesk.source";
function loadSettings() {
  try { return { workerBase: "", tdKey: "", ...JSON.parse(localStorage.getItem(SKEY) || "{}") }; }
  catch (_) { return { workerBase: "", tdKey: "" }; }
}
function saveSettings(v) {
  try { localStorage.setItem(SKEY, JSON.stringify(v)); } catch (_) { /* private mode: keep it in memory */ }
  ST.settings = v;
}
const workerBase = () => (ST.settings?.workerBase || WORKER_BASE || "").replace(/\/$/, "");
const tdKey = () => (ST.settings?.tdKey || "").trim();

/* Twelve Data: free key, sends CORS, so the browser can call it directly. */
async function fromTwelveData(sym) {
  const u = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(sym)}`
          + `&interval=1day&outputsize=5000&order=ASC&apikey=${encodeURIComponent(tdKey())}`;
  const res = await fetchJSONLoose(u);
  if (res.netErr) throw new Error(`Twelve Data ${res.netErr}`);
  const j = res.body;
  if (!j) throw new Error(`Twelve Data replied with HTTP ${res.status} and no readable body`);
  if (j.status === "error" || !Array.isArray(j.values))
    throw new Error(j.message ? `Twelve Data: ${j.message}` : `Twelve Data returned no series for ${sym}`);
  const rows = [];
  for (const v of j.values) {
    const o = +v.open, h = +v.high, l = +v.low, c = +v.close;
    if (![o, h, l, c].every(x => isFinite(x) && x > 0) || h < l) continue;
    rows.push([v.datetime.slice(0, 10), +o.toFixed(4), +h.toFixed(4), +l.toFixed(4), +c.toFixed(4)]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (rows.length < 60) throw new Error(`Twelve Data returned only ${rows.length} usable bars for ${sym}`);
  return { symbol: (j.meta && j.meta.symbol) || sym, name: (j.meta && j.meta.symbol) || sym,
           currency: (j.meta && j.meta.currency) || "USD", exchange: (j.meta && j.meta.exchange) || "",
           updated: new Date().toISOString(), rows };
}
async function fromWorker(sym) {
  const res = await fetchJSONLoose(`${workerBase()}/vol/chart/${encodeURIComponent(sym)}?range=5y`);
  if (res.netErr) throw new Error(`The worker ${res.netErr} — check the address, and that it is deployed`);
  const j = res.body;
  if (j && j.error) throw new Error(`Worker: ${j.error}`);
  if (!res.ok) throw new Error(`Worker replied HTTP ${res.status}. If that is 404, the deployed worker predates the /vol/chart/ route — rerun "Deploy watcher".`);
  if (!(j && j.rows && j.rows.length >= 60)) throw new Error(`Worker returned no usable series for ${sym}`);
  return j;
}

/* Resolve a symbol: custom paste -> nightly/seed file -> worker (any symbol). */
async function loadSymbol(sym, bases) {
  sym = sym.toUpperCase();
  if (ST.custom.has(sym)) return { ...ST.custom.get(sym), via: "pasted" };
  for (const [base, label] of bases) {
    try {
      const j = await fetchJSON(`${base}/${encodeURIComponent(sym)}.json`, 12000);
      if (j?.rows?.length >= 60) return { ...j, via: label };
    } catch (_) { /* next */ }
  }
  const tried = [];
  if (workerBase()) {
    try { return { ...(await fromWorker(sym)), via: "worker" }; }
    catch (e) { tried.push(e.message); }
  }
  if (tdKey()) {
    try { return { ...(await fromTwelveData(sym)), via: "Twelve Data" }; }
    catch (e) { tried.push(e.message); }
  }
  if (tried.length) throw new Error(tried.join(" · "));
  throw new Error(`${sym} is not in the watchlist and no live source is set up yet. Click “Set up live tickers” in the sidebar — it takes about a minute and is remembered in this browser.`);
}

/* Full analysis of one symbol, memoised. */
function analyse(data, win = ST.win, lam = DEFAULTS.lambda) {
  const key = `${data.symbol}|${win}|${lam}|${data.rows.length}`;
  if (ST.analysed.has(key)) return ST.analysed.get(key);
  const bars = barsOf(data.rows);
  const S = ENG.derive(bars);
  const ew = ENG.ewma(S, lam);
  const a = {
    meta: data, bars, S,
    est: ENG.estimators(S, Math.min(win, S.r.length)),
    ewma: ew,
    garch: ENG.fitGarch(S),
    diag: ENG.diagnostics(S, ew && ew.path),
    cone: ENG.volCone(S, [10, 20, 30, 60, 90, 120, 250], "Yang-Zhang"),
  };
  ST.analysed.set(key, a);
  return a;
}

function parseCSV(text) {
  const out = [];
  for (const raw of text.trim().split(/\r?\n/)) {
    const p = raw.split(/[,;\t]/).map(s => s.trim().replace(/^"|"$/g, ""));
    if (p.length < 5) continue;
    const d = p[0];
    let iso = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) iso = d;
    else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(d)) { const [m, dd, y] = d.split("/"); iso = `${y}-${m.padStart(2, "0")}-${dd.padStart(2, "0")}`; }
    if (!iso) continue;
    const v = p.slice(1, 5).map(Number);
    if (v.some(x => !isFinite(x) || x <= 0) || v[1] < v[2]) continue;   // high must not be below low
    out.push([iso, v[0], v[1], v[2], v[3]]);
  }
  const seen = new Map();
  out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const r of out) seen.set(r[0], r);
  return [...seen.values()];
}

/* ===========================================================================
   CHART PRIMITIVES
   =========================================================================== */
const CSSV = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const SER = () => [CSSV("--s1"), CSSV("--s2"), CSSV("--s3"), CSSV("--s4"), CSSV("--s5"), CSSV("--s6"), CSSV("--s7"), CSSV("--s8")];
const INK = () => ({ p: CSSV("--fg"), s: CSSV("--muted"), t: CSSV("--muted"), line: CSSV("--line"),
                     strong: CSSV("--line"), surf: CSSV("--panel"), accent: CSSV("--accent") });

function setupCv(cv, h) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(220, cv.parentElement.clientWidth || 600);
  cv.style.width = w + "px"; cv.style.height = h + "px";
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.font = "11px " + CSSV("--font-ui");
  return { g, w, h };
}
const niceNum = (r, round) => {
  const e = Math.floor(Math.log10(r)), f = r / Math.pow(10, e);
  const nf = round ? (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) : (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10);
  return nf * Math.pow(10, e);
};
function ticks(lo, hi, n = 5) {
  if (!(hi > lo)) return [lo];
  const step = niceNum(niceNum(hi - lo, false) / (n - 1), true);
  const s = Math.floor(lo / step) * step, e = Math.ceil(hi / step) * step, out = [];
  for (let v = s; v <= e + step * 1e-6; v += step) if (v >= lo - step * 1e-6 && v <= hi + step * 1e-6) out.push(+v.toFixed(10));
  return out;
}
function frame(g, w, h, pad, xd, yd, opt = {}) {
  const I = INK();
  const X = v => pad.l + (v - xd[0]) / (xd[1] - xd[0]) * (w - pad.l - pad.r);
  const Y = v => h - pad.b - (v - yd[0]) / (yd[1] - yd[0]) * (h - pad.t - pad.b);
  g.lineWidth = 1; g.textAlign = "right"; g.textBaseline = "middle";
  g.font = "10.5px " + CSSV("--font-data");
  for (const t of ticks(yd[0], yd[1], opt.yTicks || 5)) {
    const y = Math.round(Y(t)) + .5;
    g.strokeStyle = I.line; g.beginPath(); g.moveTo(pad.l, y); g.lineTo(w - pad.r, y); g.stroke();
    g.fillStyle = I.t; g.fillText(opt.yFmt ? opt.yFmt(t) : t.toFixed(0), pad.l - 7, y);
  }
  g.textAlign = "center"; g.textBaseline = "top";
  for (const t of (opt.xTickVals || ticks(xd[0], xd[1], opt.xTicks || 6))) {
    const x = Math.round(X(t)) + .5;
    if (opt.xGrid !== false) { g.strokeStyle = I.line; g.beginPath(); g.moveTo(x, pad.t); g.lineTo(x, h - pad.b); g.stroke(); }
    g.fillStyle = I.t; g.fillText(opt.xFmt ? opt.xFmt(t) : t.toFixed(0), x, h - pad.b + 6);
  }
  g.strokeStyle = I.line; g.beginPath();
  g.moveTo(pad.l + .5, pad.t); g.lineTo(pad.l + .5, h - pad.b + .5); g.lineTo(w - pad.r, h - pad.b + .5); g.stroke();
  g.font = "11px " + CSSV("--font-ui");
  if (opt.yLab) { g.save(); g.translate(10, (pad.t + h - pad.b) / 2); g.rotate(-Math.PI / 2);
    g.fillStyle = I.s; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(opt.yLab, 0, 0); g.restore(); }
  if (opt.xLab) { g.fillStyle = I.s; g.textAlign = "center"; g.textBaseline = "bottom"; g.fillText(opt.xLab, (pad.l + w - pad.r) / 2, h - 2); }
  return { X, Y };
}
function polyline(g, pts, color, width = 2, dash = null) {
  if (pts.length < 2) return;
  g.save(); g.strokeStyle = color; g.lineWidth = width; g.lineJoin = "round"; g.lineCap = "round";
  if (dash) g.setLineDash(dash);
  g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.stroke(); g.restore();
}
function dot(g, x, y, color, r = 4) {
  g.beginPath(); g.arc(x, y, r + 1.4, 0, 7); g.fillStyle = INK().surf; g.fill();
  g.beginPath(); g.arc(x, y, r, 0, 7); g.fillStyle = color; g.fill();
}
/* sequential ramp for magnitude: one hue, light to dark (never a rainbow) */
const RAMP = ["#0b3d35", "#0f5247", "#13685a", "#187e6d", "#1d9680", "#23ad93", "#31c2a6", "#49d4b7", "#6ee0c7", "#9aebd8", "#c7f4e9"];
function mixHex(a, b, t) {
  const pa = [1, 3, 5].map(i => parseInt(a.substr(i, 2), 16)), pb = [1, 3, 5].map(i => parseInt(b.substr(i, 2), 16));
  return "#" + pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, "0")).join("");
}
function rampSmooth(t) {
  const light = document.documentElement.getAttribute("data-theme") === "light";
  const arr = light ? RAMP.slice().reverse() : RAMP;
  const x = clamp(t, 0, 1) * (arr.length - 1), i = Math.min(arr.length - 2, Math.floor(x));
  return mixHex(arr[i], arr[i + 1], x - i);
}
function tipAt(el, cv, px, py, html) {
  el.innerHTML = html; el.classList.add("on");
  const w = cv.clientWidth;
  let L = px + 14; if (L + el.offsetWidth > w - 4) L = px - el.offsetWidth - 14;
  el.style.left = Math.max(2, L) + "px";
  el.style.top = Math.max(2, py - el.offsetHeight - 10) + "px";
}
const tipOff = el => el && el.classList.remove("on");
/* ===========================================================================
   3D SURFACE RENDERER
   Plain canvas: an orthographic projection and the painter's algorithm.
   No 3D library, matching the approach used by map.js on the main desk.
   =========================================================================== */
const surfView = {az:-0.62, el:0.52, zoom:1, dragging:false, lx:0, ly:0, wire:false, byStrike:false};

function drawSurface(cv, tipEl, grid, meta){
  const {g,w,h} = setupCv(cv, 420);
  const I = INK();
  if(!grid || !grid.z.length){ g.fillStyle=I.t; g.textAlign='center'; g.fillText('No surface',w/2,h/2); return; }

  const nx=grid.x.length, ny=grid.y.length;
  let zmin=Infinity, zmax=-Infinity;
  for(const row of grid.z) for(const v of row) if(isFinite(v)){ if(v<zmin)zmin=v; if(v>zmax)zmax=v; }
  if(!isFinite(zmin)){ g.fillStyle=I.t; g.textAlign='center'; g.fillText('No surface',w/2,h/2); return; }
  const zpad = Math.max(1e-4,(zmax-zmin)*0.12);
  const z0 = zmin-zpad, z1 = zmax+zpad;

  const ca=Math.cos(surfView.az), sa=Math.sin(surfView.az);
  const ce=Math.cos(surfView.el), se=Math.sin(surfView.el);
  const scale = Math.min(w,h)*0.52*surfView.zoom;
  const cx=w/2, cy=h/2+h*0.10;

  // orthographic projection: azimuth spins the grid, elevation tilts the vertical axis
  function P(ix,iy,zv){
    const u = nx>1 ? (ix/(nx-1))*2-1 : 0;
    const v = ny>1 ? (iy/(ny-1))*2-1 : 0;
    const t = (zv-z0)/(z1-z0);
    const X =  u*ca + v*sa;
    const Yh = -u*sa + v*ca;
    const sx = cx + X*scale*0.80;
    const sy = cy - (t*scale*0.62*ce) + Yh*scale*0.42*se;
    return [sx, sy, Yh];
  }

  // ---- floor grid
  g.strokeStyle = I.line; g.lineWidth = 1;
  for(let i=0;i<nx;i+=Math.max(1,Math.floor(nx/8))){
    const a=P(i,0,z0), b=P(i,ny-1,z0);
    g.beginPath(); g.moveTo(a[0],a[1]); g.lineTo(b[0],b[1]); g.stroke();
  }
  for(let j=0;j<ny;j+=Math.max(1,Math.floor(ny/6))){
    const a=P(0,j,z0), b=P(nx-1,j,z0);
    g.beginPath(); g.moveTo(a[0],a[1]); g.lineTo(b[0],b[1]); g.stroke();
  }

  // ---- quads, painter's algorithm
  const quads=[];
  for(let j=0;j<ny-1;j++) for(let i=0;i<nx-1;i++){
    const zz=[grid.z[j][i],grid.z[j][i+1],grid.z[j+1][i+1],grid.z[j+1][i]];
    if(zz.some(v=>!isFinite(v))) continue;
    const ps=[P(i,j,zz[0]),P(i+1,j,zz[1]),P(i+1,j+1,zz[2]),P(i,j+1,zz[3])];
    quads.push({ps, z:(zz[0]+zz[1]+zz[2]+zz[3])/4, d:(ps[0][2]+ps[1][2]+ps[2][2]+ps[3][2])/4});
  }
  quads.sort((a,b)=>a.d-b.d);
  for(const q of quads){
    const t=(q.z-zmin)/Math.max(1e-9,zmax-zmin);
    g.beginPath(); g.moveTo(q.ps[0][0],q.ps[0][1]);
    for(let k=1;k<4;k++) g.lineTo(q.ps[k][0],q.ps[k][1]);
    g.closePath();
    if(!surfView.wire){ g.fillStyle=rampSmooth(t); g.fill(); }
    g.strokeStyle = surfView.wire ? rampSmooth(t) : INK().surf;
    g.lineWidth = surfView.wire ? 1 : 0.6;
    g.stroke();
  }

  // ---- axis labels
  g.fillStyle=I.s; g.font='10.5px '+CSSV('--sans');
  g.textAlign='center'; g.textBaseline='top';
  for(let i=0;i<nx;i+=Math.max(1,Math.floor((nx-1)/4))){
    const p=P(i,0,z0);
    g.fillText(grid.xLabel(grid.x[i]), p[0], p[1]+4);
  }
  g.textAlign='left';
  for(let j=0;j<ny;j+=Math.max(1,Math.floor((ny-1)/4))){
    const p=P(nx-1,j,z0);
    g.fillText(grid.yLabel(grid.y[j]), p[0]+5, p[1]-4);
  }
  // z axis ticks on the left edge
  g.textAlign='right'; g.textBaseline='middle'; g.fillStyle=I.t;
  for(const tv of ticks(zmin,zmax,4)){
    const p=P(0,0,tv);
    g.fillText((tv*100).toFixed(0)+'%', p[0]-6, p[1]);
  }
  g.fillStyle=I.s; g.textAlign='center'; g.textBaseline='bottom';
  g.fillText(grid.xName, cx, h-2);

  // ---- marker for the user's own contract
  if(meta && meta.mark){
    const mi = grid.x.findIndex(v=>v>=meta.mark.x), mj = grid.y.findIndex(v=>v>=meta.mark.y);
    if(mi>0&&mj>0){
      const p=P(mi,mj,grid.z[mj][mi]);
      if(isFinite(p[0])){
        g.beginPath(); g.arc(p[0],p[1],5,0,7); g.fillStyle=CSSV('--s2'); g.fill();
        g.strokeStyle=I.surf; g.lineWidth=1.6; g.stroke();
      }
    }
  }

  // ---- hover
  cv._hit = {P, grid, zmin, zmax, nx, ny};
}

function attachSurfaceInteraction(cv, tipEl, redraw){
  const down = e => { surfView.dragging=true; surfView.lx=e.clientX; surfView.ly=e.clientY; cv.setPointerCapture(e.pointerId); };
  const up   = e => { surfView.dragging=false; try{cv.releasePointerCapture(e.pointerId);}catch(_){} };
  cv.addEventListener('pointerdown',down);
  cv.addEventListener('pointerup',up);
  cv.addEventListener('pointercancel',up);
  cv.addEventListener('pointermove', e => {
    if(surfView.dragging){
      surfView.az += (e.clientX-surfView.lx)*0.0075;
      surfView.el = Math.max(0.06, Math.min(1.35, surfView.el + (e.clientY-surfView.ly)*0.0055));
      surfView.lx=e.clientX; surfView.ly=e.clientY;
      tipOff(tipEl); redraw(); return;
    }
    const hit = cv._hit; if(!hit) return;
    const r = cv.getBoundingClientRect();
    const mx=e.clientX-r.left, my=e.clientY-r.top;
    let best=null;
    for(let j=0;j<hit.ny;j++) for(let i=0;i<hit.nx;i++){
      const z=hit.grid.z[j][i]; if(!isFinite(z)) continue;
      const p=hit.P(i,j,z), d=(p[0]-mx)**2+(p[1]-my)**2;
      if(!best||d<best.d) best={d,i,j,p,z};
    }
    if(best && best.d<420){
      tipAt(tipEl,cv,best.p[0],best.p[1],
        `<span class="tk">${hit.grid.xName}</span> ${hit.grid.xLabel(hit.grid.x[best.i])}<br>`+
        `<span class="tk">expiry</span> ${hit.grid.yLabel(hit.grid.y[best.j])}<br>`+
        `<span class="tk">implied vol</span> <b>${(best.z*100).toFixed(2)}%</b>`);
    } else tipOff(tipEl);
  });
  cv.addEventListener('pointerleave', ()=>{ tipOff(tipEl); });
  cv.addEventListener('wheel', e => {
    e.preventDefault();
    surfView.zoom = Math.max(0.5, Math.min(2.2, surfView.zoom * (e.deltaY>0?0.92:1.08)));
    redraw();
  }, {passive:false});
}

/* ===========================================================================
   DESK — cross-asset rich/cheap and variance risk premium.
   Everything here is derived from daily OHLC. Where a number needs an option
   market price it says so and stays blank until you give it one.
   =========================================================================== */

/* rolling realized vol series for one estimator */
function rollingRV(S, w, name = "Yang-Zhang") {
  const out = [];
  for (let end = w; end <= S.r.length; end++) {
    const sub = { r: S.r.slice(end - w, end), ov: S.ov.slice(end - w, end), oc: S.oc.slice(end - w, end),
                  hl2: S.hl2.slice(end - w, end), gk: S.gk.slice(end - w, end), rs: S.rs.slice(end - w, end), d: [] };
    const v = ENG.estimators(sub, w)[name];
    out.push({ i: end - 1, d: S.d[end - 1], v: isFinite(v) ? v : NaN });
  }
  return out;
}

/* 25-delta strikes in log-moneyness, from the Black-Scholes delta definition:
   call delta N(d1)=0.25 -> d1=-0.6745 ; put delta N(d1)-1=-0.25 -> d1=+0.6745 */
const Z25 = 0.674489750196;
function deltaStrikes(sig, T) {
  const v = sig * Math.sqrt(T), half = 0.5 * sig * sig * T;
  return { put25: half - Z25 * v, call25: half + Z25 * v };
}

/* One desk row. Pure, given an analysis bundle. */
function deskRow(a, horizonDays) {
  const S = a.S, est = a.est, g = a.garch, d = a.diag;
  const bars = a.bars, n = bars.length;
  const spot = bars[n - 1].c;
  const chg1 = n > 1 ? bars[n - 1].c / bars[n - 2].c - 1 : NaN;
  const chg5 = n > 5 ? bars[n - 1].c / bars[n - 6].c - 1 : NaN;

  const e30 = ENG.estimators(S, Math.min(30, S.r.length));
  const rv30 = e30["Yang-Zhang"], rv30c = e30["Close-to-close"];
  const e90 = ENG.estimators(S, Math.min(90, S.r.length));
  const rv90 = e90["Yang-Zhang"];

  // where today's 30-day reading sits in its own history
  const roll = rollingRV(S, 30, "Yang-Zhang").map(x => x.v).filter(isFinite);
  const sorted = roll.slice().sort((x, y) => x - y);
  const below = sorted.filter(v => v <= rv30).length;
  const conePct = sorted.length ? below / sorted.length : NaN;
  const rollMean = meanOf(roll), rollSd = sdOf(roll);
  const z = isFinite(rollSd) && rollSd > 0 ? (rv30 - rollMean) / rollSd : NaN;

  // vol of vol: how violently the volatility itself moves
  let vov = NaN;
  if (roll.length > 40) {
    const dl = [];
    for (let i = 1; i < roll.length; i++) if (roll[i] > 0 && roll[i - 1] > 0) dl.push(Math.log(roll[i] / roll[i - 1]));
    vov = sdOf(dl) * Math.sqrt(252);
  }

  // GARCH term structure
  const hTD = Math.max(1, Math.round(horizonDays * 252 / 365));
  const fc = g ? ENG.garchAvgSigma(g, hTD) : NaN;
  const fc1y = g ? ENG.garchAvgSigma(g, 252) : NaN;
  const termSlope = isFinite(fc) && isFinite(fc1y) ? fc1y - fc : NaN;
  const gap = isFinite(fc) && isFinite(rv30) ? fc - rv30 : NaN;

  // model skew: 25-delta put IV minus 25-delta call IV at the horizon
  let skew25 = NaN, atmModel = NaN;
  if (isFinite(fc) && fc > 0) {
    const T = horizonDays / 365, F = spot * Math.exp(0);
    const ks = deltaStrikes(fc, T);
    const sm = ENG.smile(spot, T, hTD, 0, 0, fc, d.skew, d.exKurt,
                         [F * Math.exp(ks.put25), F, F * Math.exp(ks.call25)]);
    atmModel = sm[1].iv;
    if (isFinite(sm[0].iv) && isFinite(sm[2].iv)) skew25 = sm[0].iv - sm[2].iv;
  }

  const iv = ST.impliedBy.get(a.meta.symbol);
  const vrp = isFinite(iv) && isFinite(fc) ? iv - fc : NaN;

  return {
    symbol: a.meta.symbol, name: a.meta.name, group: a.meta.group || "",
    spot, chg1, chg5, rv30, rv30c, rv90, conePct, z, vov,
    fc, fc1y, termSlope, gap, skew25, atmModel, iv, vrp,
    overnight: est._overnightShare,
    persist: g ? g.persist : NaN, halflife: g ? g.halflife : NaN, lr: g ? g.sigmaLR : NaN,
    asof: bars[n - 1].d, bars: n,
  };
}

const DESK_COLS = [
  { k: "symbol",    t: "Symbol",   fmt: r => `<span class="sym-cell" data-sym="${esc(r.symbol)}">${esc(r.symbol)}</span>`, align: "left", tip: "Click to load it into the pricer" },
  { k: "spot",      t: "Spot",     fmt: r => cur(r.spot, r.spot < 20 ? 2 : 2) },
  { k: "chg1",      t: "1d",       fmt: r => `<span style="color:${r.chg1 >= 0 ? "var(--ok)" : "var(--err)"}">${sgn(r.chg1 * 100, 1)}%</span>` },
  { k: "rv30",      t: "RV 30d",   fmt: r => pc(r.rv30, 1), tip: "Yang-Zhang realized volatility over the last 30 trading days" },
  { k: "conePct",   t: "Percentile", fmt: r => coneBar(r.conePct), tip: "Where that reading sits in this asset's own history of 30-day volatility" },
  { k: "z",         t: "z",        fmt: r => `<span style="color:${zCol(r.z)}">${sgn(r.z, 2)}</span>`, tip: "Standard deviations from its own mean 30-day volatility" },
  { k: "fc",        t: "GARCH fc", fmt: r => pc(r.fc, 1), tip: "Average volatility GARCH expects over the horizon" },
  { k: "gap",       t: "Gap",      fmt: r => `<span style="color:${r.gap > 0 ? "var(--above)" : "var(--below)"}">${sgn(r.gap * 100, 1)}</span>`, tip: "Forecast minus current: positive means GARCH expects volatility to rise" },
  { k: "termSlope", t: "Term",     fmt: r => `<span style="color:${r.termSlope >= 0 ? "var(--muted)" : "var(--warn)"}">${sgn(r.termSlope * 100, 1)}</span>`, tip: "1-year minus horizon volatility. Negative is an inverted term structure: stress now, calm expected later" },
  { k: "skew25",    t: "Skew 25Δ", fmt: r => sgn(r.skew25 * 100, 1), tip: "Model 25-delta put IV minus 25-delta call IV. Positive means puts are dearer" },
  { k: "vov",       t: "Vol of vol", fmt: r => pc(r.vov, 0), tip: "How violently this asset's own volatility moves" },
  { k: "overnight", t: "O/N",      fmt: r => `<span style="color:${r.overnight > 0.35 ? "var(--warn)" : "var(--muted)"}">${pc(r.overnight, 0)}</span>`, tip: "Share of variance arriving while the market is shut. Above ~35% the range estimators are unreliable" },
  { k: "iv",        t: "Your IV",  fmt: r => ivCell(r), tip: "Type the option's implied volatility to get a variance risk premium" },
  { k: "vrp",       t: "VRP",      fmt: r => vrpCell(r), tip: "Implied minus forecast: what you are paid, or pay, above the volatility expected to be realized" },
];
function zCol(z) { return !isFinite(z) ? "var(--muted)" : z > 1.5 ? "var(--above)" : z < -1 ? "var(--below)" : "var(--fg)"; }
function coneBar(p) {
  if (!isFinite(p)) return "—";
  const col = p > 0.9 ? "var(--above)" : p > 0.75 ? "var(--warn)" : p < 0.1 ? "var(--below)" : "var(--accent)";
  return `<span class="bar" title="${(p * 100).toFixed(0)}th percentile"><i style="width:${(p * 100).toFixed(0)}%;background:${col}"></i></span>
          <span class="num" style="margin-left:6px;font-size:11.5px">${(p * 100).toFixed(0)}</span>`;
}
function ivCell(r) {
  return `<input class="ivin" data-sym="${esc(r.symbol)}" type="number" step="0.5" inputmode="decimal"
            value="${isFinite(r.iv) ? (r.iv * 100).toFixed(1) : ""}" placeholder="—"
            style="width:62px;padding:2px 5px;border:1px solid var(--line);border-radius:4px;background:var(--panel-2);font-family:var(--font-data);font-size:11.5px;text-align:right">`;
}
function vrpCell(r) {
  if (!isFinite(r.vrp)) return `<span style="color:var(--muted)">—</span>`;
  const col = r.vrp > 0.03 ? "var(--above)" : r.vrp < -0.03 ? "var(--below)" : "var(--fg)";
  return `<b style="color:${col}" class="num">${sgn(r.vrp * 100, 1)}</b>`;
}

async function buildDesk(force) {
  if (ST.deskBusy) return;
  const body = $("deskBody");
  if (ST.deskRows.length && !force) return renderDesk();
  ST.deskBusy = true;
  const syms = ST.manifest.map(m => m.symbol);
  body.innerHTML = `<div class="card"><h3>Scanning the watchlist</h3>
    <p class="sub">Fitting GARCH and building a volatility cone for each symbol. This runs entirely in your browser.</p>
    <div class="loading"><span class="spin"></span><span id="deskProg">0 / ${syms.length}</span></div></div>`;
  const rows = [];
  const horizon = +($("deskHorizon")?.value) || DEFAULTS.horizonDays;
  for (let i = 0; i < syms.length; i++) {
    try {
      const data = await loadSymbol(syms[i], ST.bases);
      data.group = ST.manifest.find(m => m.symbol === syms[i])?.group || "";
      rows.push(deskRow(analyse(data), horizon));
    } catch (e) { /* a symbol that will not load is simply left out of the screen */ }
    const p = $("deskProg"); if (p) p.textContent = `${i + 1} / ${syms.length}  ·  ${syms[i]}`;
    if (i % 3 === 2) await new Promise(r => setTimeout(r, 0));          // let the page breathe
  }
  ST.deskRows = rows;
  ST.deskBusy = false;
  renderDesk();
}

function renderDesk() {
  const body = $("deskBody");
  const rows = ST.deskRows.slice();
  if (!rows.length) { body.innerHTML = `<div class="card"><h3>No watchlist data</h3>
    <p class="sub">Nothing loaded yet. Check that <code>vol/data/index.json</code> is reachable, or paste your own OHLC from the sidebar.</p></div>`; return; }
  const horizon = +($("deskHorizon")?.value) || DEFAULTS.horizonDays;
  const { key, dir } = ST.deskSort;
  rows.sort((a, b) => {
    const x = a[key], y = b[key];
    if (typeof x === "string") return dir * (x < y ? -1 : x > y ? 1 : 0);
    const xf = isFinite(x), yf = isFinite(y);
    if (!xf && !yf) return 0; if (!xf) return 1; if (!yf) return -1;
    return dir * (x - y);
  });

  const withIV = rows.filter(r => isFinite(r.vrp)).sort((a, b) => b.vrp - a.vrp);
  const rich = rows.slice().sort((a, b) => (b.conePct || 0) - (a.conePct || 0));
  const movers = rows.slice().filter(r => isFinite(r.gap)).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
  const inverted = rows.filter(r => r.termSlope < -0.01).sort((a, b) => a.termSlope - b.termSlope);

  body.innerHTML = `
  <div class="card">
    <h3>Watchlist</h3>
    <p class="sub">Every symbol in <code>vol/tickers.json</code>, measured the same way on the same day. Sorted by
      ${esc(DESK_COLS.find(c => c.k === key)?.t || key)}. Click a symbol to open it in the pricer; type an implied
      volatility in the last column to turn a row into a variance-risk-premium reading.</p>
    <div style="display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-bottom:11px">
      <label class="hint" style="margin:0">Horizon
        <select id="deskHorizon" style="margin-left:5px;padding:3px 6px;border:1px solid var(--line);border-radius:5px;background:var(--panel-2);font-family:var(--font-data)">
          ${[7, 14, 30, 60, 90, 180, 365].map(d => `<option value="${d}" ${d === horizon ? "selected" : ""}>${d}d</option>`).join("")}
        </select></label>
      <button class="chipbtn" id="deskRefresh" type="button">Recompute</button>
      <button class="chipbtn" id="deskPasteIV" type="button">Paste implied vols…</button>
      <span class="hint" style="margin:0">as of ${esc(rows[0].asof)} · ${rows.length} symbols · ${esc(ST.dataSource)} data</span>
    </div>
    <div style="overflow-x:auto"><table id="deskTable">
      <thead><tr>${DESK_COLS.map(c => `<th class="sortable" data-k="${c.k}" ${key === c.k ? `aria-sort="${dir > 0 ? "ascending" : "descending"}"` : ""} title="${esc(c.tip || "")}">${c.t}${key === c.k ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
      <tbody>${rows.map(r => `<tr${r.symbol === ST.symbol ? ' class="me"' : ""}>${DESK_COLS.map(c =>
        `<td class="${c.align === "left" ? "" : "mono"}">${c.fmt(r)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>
  </div>

  <div class="grid2">
    <div class="card">
      <h3>Rich and cheap against their own history</h3>
      <p class="sub">Each asset's current 30-day realized volatility as a percentile of every 30-day window it has
        ever printed. This is the cross-asset comparison that actually means something: 60% volatility is cheap for
        one of these names and extreme for another, and the percentile removes that difference.</p>
      ${rankList(rich.slice(0, 8), r => r.conePct, r => `${(r.conePct * 100).toFixed(0)}th · ${pc(r.rv30, 0)}`, 1)}
      <div class="note">${richNote(rich)}</div>
    </div>
    <div class="card">
      <h3>Where GARCH disagrees with today</h3>
      <p class="sub">Forecast average volatility over ${horizon} days minus the current 30-day reading. A large
        positive gap says the model expects the quiet to end; a large negative gap says today's panic is not
        expected to persist. This is mean reversion doing the work, and it is the only term-structure signal
        here that comes from a fitted model rather than an assumption.</p>
      ${rankList(movers.slice(0, 8), r => clamp(Math.abs(r.gap) / 0.25, 0, 1),
                 r => `${sgn(r.gap * 100, 1)} pts → ${pc(r.fc, 0)}`, 2)}
      ${inverted.length ? `<div class="note warn"><b>${inverted.length} inverted term structure${inverted.length > 1 ? "s" : ""}:</b>
        ${inverted.slice(0, 6).map(r => `${esc(r.symbol)} (${sgn(r.termSlope * 100, 1)})`).join(", ")}.
        One-year volatility below near-term volatility means the market for that name is pricing stress now and calm
        later. Calendar spreads live here.</div>` : ""}
    </div>
  </div>

  <div class="card">
    <h3>Variance risk premium</h3>
    <p class="sub">Implied volatility minus the volatility this desk forecasts will actually be realized. Positive
      means you are being paid above the expected outcome to carry the risk; negative means you are paying up.
      Fill the <b>Your IV</b> column above from your broker's chain — the site has no option data of its own, and
      inventing it would make this screen worthless.</p>
    ${withIV.length ? `
      <div style="overflow-x:auto"><table>
        <thead><tr><th>Symbol</th><th>Implied</th><th>GARCH forecast ${horizon}d</th><th>RV 30d</th><th>VRP</th><th>VRP as % of implied</th><th>Percentile of RV</th><th style="text-align:left">Reading</th></tr></thead>
        <tbody>${withIV.map(r => `<tr>
          <td><span class="sym-cell" data-sym="${esc(r.symbol)}">${esc(r.symbol)}</span></td>
          <td class="mono">${pc(r.iv, 1)}</td><td class="mono">${pc(r.fc, 1)}</td><td class="mono">${pc(r.rv30, 1)}</td>
          <td class="mono"><b style="color:${r.vrp > 0 ? "var(--above)" : "var(--below)"}">${sgn(r.vrp * 100, 1)}</b></td>
          <td class="mono">${pc(r.vrp / r.iv, 0)}</td>
          <td class="mono">${isFinite(r.conePct) ? (r.conePct * 100).toFixed(0) : "—"}</td>
          <td style="text-align:left;font-size:12px;color:var(--muted)">${vrpReading(r)}</td></tr>`).join("")}</tbody>
      </table></div>
      <div class="note">${vrpFooter(withIV)}</div>`
    : `<div class="note"><b>No implied volatilities entered yet.</b> Add one in the table above, or use
       “Paste implied vols…” to drop in a whole list at once (<code>SYMBOL 42.5</code> per line). Until then this
       screen stays empty on purpose: a variance risk premium computed against a made-up implied volatility is
       worse than no number at all.</div>`}
  </div>

  <div class="card">
    <h3>What this screen is and is not</h3>
    <div class="note"><b>It is a measurement, not a signal.</b> Every column is derived from daily OHLC. The
      forecast column is a GARCH(1,1) fitted to that history and nothing else: it has never seen an earnings date,
      a merger, a central bank meeting or a product launch. A name near the top of the rich list is usually there
      for a reason you can find in the news in thirty seconds, and that reason is frequently a good one.</div>
    <div class="note"><b>The variance risk premium is a fee, not an edge.</b> Implied sits a few points above
      realized most of the time in most markets, and that gap is compensation for absorbing the windows that end
      badly. Selling it is selling insurance: a high win rate is what selling insurance looks like right up until
      the claim arrives. A strategy that wins 83% of the time and loses twenty-seven good months in one bad one is
      not an edge, it is a loan you did not know you had taken.</div>
    <div class="note"><b>Nothing here accounts for the things that actually decide the trade:</b> bid-ask on the
      option, borrow cost, assignment risk, dividends, earnings dates inside the horizon, or whether a size you
      care about can be filled at all. Treat the screen as a list of places to look, not a list of things to do.</div>
  </div>`;

  // wiring
  $("deskHorizon").onchange = () => { ST.deskRows = ST.deskRows.map(r => r); buildDesk(true); };
  $("deskRefresh").onclick = () => buildDesk(true);
  $("deskPasteIV").onclick = openIVPaste;
  body.querySelectorAll("th.sortable").forEach(th => th.onclick = () => {
    const k = th.dataset.k;
    ST.deskSort = { key: k, dir: ST.deskSort.key === k ? -ST.deskSort.dir : (k === "symbol" ? 1 : -1) };
    renderDesk();
  });
  body.querySelectorAll(".sym-cell").forEach(el => el.onclick = () => setSymbol(el.dataset.sym));
  body.querySelectorAll(".ivin").forEach(inp => {
    inp.onchange = () => {
      const v = parseFloat(inp.value);
      if (isFinite(v) && v > 0) ST.impliedBy.set(inp.dataset.sym, v / 100);
      else ST.impliedBy.delete(inp.dataset.sym);
      const horizon = +($("deskHorizon")?.value) || DEFAULTS.horizonDays;
      ST.deskRows = ST.deskRows.map(r => {
        const iv = ST.impliedBy.get(r.symbol);
        return { ...r, iv, vrp: isFinite(iv) && isFinite(r.fc) ? iv - r.fc : NaN };
      });
      renderDesk();
    };
  });
}

function rankList(rows, frac, label, slot) {
  const col = SER()[slot];
  return `<div style="display:flex;flex-direction:column;gap:5px">` + rows.map(r => `
    <div style="display:flex;align-items:center;gap:9px;font-size:12.5px">
      <span class="sym-cell num" data-sym="${esc(r.symbol)}" style="min-width:52px">${esc(r.symbol)}</span>
      <span class="bar" style="flex:1;min-width:70px"><i style="width:${(clamp(frac(r), 0, 1) * 100).toFixed(0)}%;background:${col}"></i></span>
      <span class="num" style="min-width:104px;text-align:right;color:var(--muted)">${label(r)}</span>
    </div>`).join("") + `</div>`;
}
function richNote(rich) {
  const hot = rich.filter(r => r.conePct > 0.9), cold = rich.filter(r => r.conePct < 0.1);
  if (!hot.length && !cold.length) return `Nothing on the watchlist is at a historical extreme today — every name's 30-day volatility sits inside the middle 80% of its own range.`;
  const bits = [];
  if (hot.length) bits.push(`<b>${hot.map(r => esc(r.symbol)).join(", ")}</b> ${hot.length > 1 ? "are" : "is"} above the 90th percentile of ${hot.length > 1 ? "their" : "its"} own history`);
  if (cold.length) bits.push(`<b>${cold.map(r => esc(r.symbol)).join(", ")}</b> ${cold.length > 1 ? "are" : "is"} below the 10th`);
  return bits.join("; ") + `. A percentile is not a forecast: volatility is persistent, so an extreme reading is as likely to be the start of a regime as the end of one. Check the GARCH gap column before reading mean reversion into it.`;
}
function vrpReading(r) {
  if (!isFinite(r.vrp)) return "—";
  const a = Math.abs(r.vrp);
  if (r.vrp > 0.08) return "Implied far above forecast. Check for an earnings date or a pending event inside the horizon before calling it rich.";
  if (r.vrp > 0.03) return "Implied comfortably above forecast — the ordinary state of affairs, and roughly the usual size of the premium.";
  if (a <= 0.03) return "Implied and forecast are close. No premium either way worth acting on.";
  if (r.vrp > -0.08) return "Implied below forecast. Unusual; the model expects more movement than the market is charging for.";
  return "Implied far below forecast. Either the model is reacting to a shock that has passed, or the option is genuinely cheap.";
}
function vrpFooter(rows) {
  const m = meanOf(rows.map(r => r.vrp));
  return `Average premium across the ${rows.length} name${rows.length > 1 ? "s" : ""} you have priced:
    <b>${sgn(m * 100, 1)} volatility points</b>. Across most markets most of the time this number is positive by a
    few points, so a reading near zero is already unusual and a negative one deserves a second look at your input
    before it is read as an opportunity.`;
}
function openIVPaste() {
  const m = $("pasteModal");
  m.querySelector(".inner").innerHTML = `
    <h3 style="margin-bottom:5px">Paste implied volatilities</h3>
    <p class="sub" style="font-size:12.5px;color:var(--muted);margin-bottom:11px">
      One per line: <code>SYMBOL 42.5</code> or <code>SYMBOL,42.5</code>. Use the at-the-money implied volatility for
      roughly your horizon, as a percentage.</p>
    <textarea class="ta" id="ivArea" placeholder="SPY 14.2&#10;NVDA 46&#10;COIN 71.5"></textarea>
    <div style="display:flex;gap:8px;margin-top:12px">
      <button class="btn" id="ivOk" type="button">Apply</button>
      <button class="btn ghost" id="ivCancel" type="button">Cancel</button></div>`;
  m.classList.add("on");
  $("ivCancel").onclick = () => m.classList.remove("on");
  $("ivOk").onclick = () => {
    for (const line of $("ivArea").value.split(/\r?\n/)) {
      const mm = line.trim().match(/^([A-Za-z0-9.^=-]{1,12})[\s,;:]+(-?\d+(?:\.\d+)?)%?$/);
      if (!mm) continue;
      const v = parseFloat(mm[2]);
      if (isFinite(v) && v > 0) ST.impliedBy.set(mm[1].toUpperCase(), v / 100);
    }
    const horizon = +($("deskHorizon")?.value) || DEFAULTS.horizonDays;
    ST.deskRows = ST.deskRows.map(r => {
      const iv = ST.impliedBy.get(r.symbol);
      return { ...r, iv, vrp: isFinite(iv) && isFinite(r.fc) ? iv - r.fc : NaN };
    });
    m.classList.remove("on");
    renderDesk();
  };
}
/* ===========================================================================
   PRICER and SURFACE
   =========================================================================== */
function clockInfo(){
  // "today" is the last bar we actually have, so the clock never claims more history than exists
  const today = ST.bars.length ? ST.bars[ST.bars.length-1].d : new Date().toISOString().slice(0,10);
  const ev = ($('events').value||'').split(',').map(s=>s.trim()).filter(Boolean);
  return ENG.timeToExpiry(today, $('expiry').value, ST.clock, ev,
            +$('wkW').value||0.1, +$('evW').value||5);
}
/* sigma for one model at a given horizon (in trading days) */
function sigmaOf(id, hDays){
  let s;
  if(id==='EWMA')            s = ST.ewma ? ST.ewma.sigma : NaN;
  else if(id==='GARCH(1,1)') s = ST.garch ? ENG.garchAvgSigma(ST.garch, Math.max(1,Math.round(hDays))) : NaN;
  else                       s = ST.est ? ST.est[id] : NaN;
  const shrink = clamp(+$('blend').value||0, 0, 100)/100;
  if(shrink>0 && isFinite(s)){
    const c = ST.cone.reduce((b,r)=>Math.abs(r.w-ST.win)<Math.abs(b.w-ST.win)?r:b, ST.cone[0]);
    if(c && isFinite(c.p50)) s = s*(1-shrink) + c.p50*shrink;
  }
  return s;
}
function selectedModels(){ return MODELS.filter(m=>ST.selected.has(m.id)); }

function ctx(){
  const t = clockInfo();
  const S = +$('spot').value, K = +$('strike').value;
  const r = (+$('rate').value||0)/100, q = (+$('divy').value||0)/100;
  const td = t.mode==='calendar' ? t.calDays*252/365 : t.mode==='trading' ? t.tradingDays : t.volDays;
  const sel = selectedModels();
  const rows = sel.map(m=>{
    const sig = sigmaOf(m.id, td);
    const g = (t.T>0 && isFinite(sig) && sig>0) ? ENG.greeks(S,K,t.T,r,q,sig,ST.isCall) : null;
    return {m, sig, g};
  });
  const sigs = rows.map(x=>x.sig).filter(isFinite);
  const consensus = median(sigs);
  const cg = (t.T>0 && isFinite(consensus)) ? ENG.greeks(S,K,t.T,r,q,consensus,ST.isCall) : null;
  const mkt = +$('mktpx').value;
  const iv  = (mkt>0 && t.T>0) ? ENG.impliedVol(S,K,t.T,r,q,mkt,ST.isCall) : NaN;
  return {t,S,K,r,q,td,rows,sigs,consensus,cg,mkt,iv};
}

/* ===================== PRICE tab ===================== */
function renderPrice(){
  const C = ctx(), ser = SER();
  $('priceSub').textContent =
    `${ST.symbol} ${cur(C.S)} spot · ${ST.isCall?'call':'put'} struck at ${cur(C.K)} · expiring ${$('expiry').value} · `+
    `${C.t.calDays} calendar days (${C.t.tradingDays} trading)`;

  if(!(C.t.T>0)){
    $('priceHero').innerHTML = '<div class="err">Set an expiry date in the future.</div>';
    $('modelTable').innerHTML=''; $('greekTable').innerHTML=''; $('lensTable').innerHTML='';
    return;
  }
  const lo=Math.min(...C.rows.filter(r=>r.g).map(r=>r.g.price));
  const hi=Math.max(...C.rows.filter(r=>r.g).map(r=>r.g.price));
  const cg=C.cg;
  $('priceHero').innerHTML = `
    <div><div class="lab">Consensus value</div>
      <div class="big">${cur(cg?cg.price:NaN)}<small>per share</small></div>
      <div class="k" style="font-size:11.5px;color:var(--text-tertiary);margin-top:4px">
        ${cur((cg?cg.price:0)*100,0)} per contract · range ${cur(lo)}–${cur(hi)} across your ${C.rows.length} models</div></div>
    <div class="tile"><div class="lab">Consensus σ</div><div class="v">${pc(C.consensus)}</div><div class="k">median of selected</div></div>
    <div class="tile"><div class="lab">Model spread</div><div class="v">${cur(hi-lo)}</div>
      <div class="k">${isFinite(lo)&&lo>0?((hi-lo)/lo*100).toFixed(0)+'% of the cheap estimate':''}</div></div>
    <div class="tile"><div class="lab">P(expires ITM)</div><div class="v">${pc(cg?cg.probITM:NaN,1)}</div><div class="k">N(d₂), not delta</div></div>
    <div class="tile"><div class="lab">Breakeven</div><div class="v">${cur(cg?cg.breakeven:NaN)}</div>
      <div class="k">${cg?((cg.breakeven/C.S-1)*100).toFixed(1)+'% move needed':''}</div></div>`;

  // implied-vol verdict
  const iv=C.iv, box=$('ivVerdict');
  if(isFinite(iv)){
    const diff=iv-C.consensus;
    const cls = diff>0.04?'warn':diff<-0.04?'ok':'';
    const conePos = (()=>{ const c=ST.cone.reduce((b,r)=>Math.abs(r.w-C.td)<Math.abs(b.w-C.td)?r:b,ST.cone[0]);
      if(!c) return ''; 
      const where = iv>c.p95?'above the 95th percentile of':iv>c.p75?'in the top quartile of':
                    iv<c.p5?'below the 5th percentile of':iv<c.p25?'in the bottom quartile of':'near the middle of';
      return ` That implied level sits ${where} this asset's own ${c.w}-day realized volatility cone.`; })();
    box.innerHTML = `<div class="note ${cls}"><b>Market is pricing ${pc(iv)} implied volatility.</b>
      Your models say ${pc(C.consensus)}. The market is charging
      <b>${Math.abs(diff*100).toFixed(1)} volatility points ${diff>0?'more':'less'}</b> than your forecast
      — ${diff>0?'you would be a seller of this volatility if you trust your estimate':
                 'you would be a buyer of this volatility if you trust your estimate'}.${conePos}
      Remember the variance risk premium: implied sits a few points above realized most of the time in most
      markets, and that gap is payment for absorbing tail risk, not a mispricing.</div>`;
  } else box.innerHTML = `<div class="note">Enter the option's market price in the panel to invert it into implied
      volatility and compare the market's number against your models.</div>`;

  // ---- model table
  let th = `<thead><tr><th>Model</th><th>σ</th><th>± std err</th><th>Price</th><th>Per contract</th>
    <th>vs consensus</th><th>Δ</th><th>Γ</th><th>Vega / pt</th><th>Θ / day</th></tr></thead><tbody>`;
  for(const row of C.rows){
    const g=row.g, sl=ser[row.m.slot];
    const n = ST.est && ST.est._n || 0;
    const eff = ENG.EFFICIENCY[row.m.id]||1;
    const se = isFinite(row.sig) ? row.sig/Math.sqrt(2*n*eff) : NaN;
    const d = g && cg ? g.price-cg.price : NaN;
    const blind = row.m.kind==='range' && ST.est._overnightShare>0.35;
    th += `<tr${blind?' style="opacity:.62"':''}>
      <td><span class="tagdot" style="background:${sl}"></span>${esc(row.m.id)}${blind?' <span class="pill bad">blind</span>':''}</td>
      <td class="mono"><b>${pc(row.sig)}</b></td>
      <td class="mono" style="color:var(--text-secondary)">${isFinite(se)?'±'+(se*100).toFixed(1):'—'}</td>
      <td class="mono">${cur(g?g.price:NaN)}</td>
      <td class="mono">${cur(g?g.price*100:NaN,0)}</td>
      <td class="mono" style="color:${d>0?'var(--serious)':d<0?'var(--good)':'var(--text-secondary)'}">${isFinite(d)?(d>0?'+':'')+d.toFixed(3):'—'}</td>
      <td class="mono">${num(g?g.delta:NaN,3)}</td>
      <td class="mono">${num(g?g.gamma:NaN,4)}</td>
      <td class="mono">${cur(g?g.vegaPt:NaN,3)}</td>
      <td class="mono">${cur(g?g.thetaDay:NaN,3)}</td></tr>`;
  }
  th += `</tbody><tfoot><tr><td>Consensus (median)</td><td class="mono">${pc(C.consensus)}</td><td></td>
    <td class="mono">${cur(cg?cg.price:NaN)}</td><td class="mono">${cur(cg?cg.price*100:NaN,0)}</td>
    <td></td><td class="mono">${num(cg?cg.delta:NaN,3)}</td><td class="mono">${num(cg?cg.gamma:NaN,4)}</td>
    <td class="mono">${cur(cg?cg.vegaPt:NaN,3)}</td><td class="mono">${cur(cg?cg.thetaDay:NaN,3)}</td></tr></tfoot>`;
  $('modelTable').innerHTML = th;

  const blindCount = C.rows.filter(r=>r.m.kind==='range').length;
  $('spreadNote').innerHTML =
    (blindCount && ST.est._overnightShare>0.35
      ? `<div class="note bad"><b>${blindCount} selected model${blindCount>1?'s are':' is'} structurally unreliable on ${ST.symbol}.</b>
         ${pc(ST.est._overnightShare,0)} of this asset's variance arrives as an overnight gap, and the range
         estimators only observe the intraday session. Their efficiency advantage is real but conditional —
         here the condition fails, and they read low by design, not by chance. Yang-Zhang exists precisely
         to add that gap back in.</div>`
      : '') +
    `<div class="note"><b>Read the spread, not the point estimate.</b> ${isFinite(lo)?`Your models disagree by ${cur(hi-lo)} per share — ${cur((hi-lo)*100,0)} per contract.`:''}
     Nothing in this table is "the" price. Volatility is a latent variable: it is never observed, only inferred,
     and every row is an inference with error bars. A desk quoting this contract would widen its bid-ask to cover
     roughly this spread.</div>`;

  // ---- greeks table
  if(cg){
    const rows = [
      ['Price', cur(cg.price), cur(cg.price*100,0)+' per contract', 'What the model says it is worth.'],
      ['Intrinsic', cur(cg.intrinsic), cur(cg.intrinsic*100,0), 'Value if it expired right now.'],
      ['Time value', cur(cg.timeValue), cur(cg.timeValue*100,0), 'Everything you are paying for that is not already there.'],
      ['d₁', num(cg.d1,4), '', 'Standardized distance to the strike, drift-adjusted.'],
      ['d₂', num(cg.d2,4), pc(cg.probITM,1)+' = N(d₂)', 'Risk-neutral probability of finishing in the money.'],
      ['Delta', num(cg.delta,4), num(cg.delta*100,1)+' shares', 'Shares of exposure. Not the probability of profit.'],
      ['Gamma', num(cg.gamma,5), num(cg.gamma*100,3)+' per $1', 'How fast delta moves. The convexity you own.'],
      ['Vega', cur(cg.vegaPt,3), cur(cg.vegaPt*100,2)+' per contract', 'Gain per 1 point of implied vol.'],
      ['Theta', cur(cg.thetaDay,3), cur(cg.thetaDay*100,2)+' per contract', 'Daily rent on that convexity.'],
      ['Rho', cur(cg.rhoPt,4), cur(cg.rhoPt*100,2), 'Per 1% of rates. Usually irrelevant under a year.'],
      ['Vanna', num(cg.vanna,4), '', 'How delta shifts when volatility moves.'],
      ['Volga', num(cg.volga,3), '', 'How vega shifts when volatility moves.'],
      ['Charm', num(cg.charm,5), '', 'How delta bleeds as time passes.'],
      ['Forward', cur(cg.forward), 'S·e^((r−q)T)', 'What the option actually references, not spot.'],
    ];
    $('greekTable').innerHTML = `<thead><tr><th>Quantity</th><th>Value</th><th>Scaled</th><th style="text-align:left">Meaning</th></tr></thead><tbody>`+
      rows.map(r=>`<tr><td>${r[0]}</td><td class="mono">${r[1]}</td>
        <td class="mono" style="color:var(--text-secondary)">${r[2]}</td>
        <td style="text-align:left;color:var(--text-secondary);font-size:12px">${r[3]}</td></tr>`).join('')+`</tbody>`;

    // theta/gamma identity check
    const identity = -0.5*C.consensus*C.consensus*C.S*C.S*cg.gamma;
    const prevId=document.getElementById('thetaGammaNote'); if(prevId) prevId.remove();
    $('greekTable').insertAdjacentHTML('afterend',
      `<div id="thetaGammaNote" class="note"><b>The theta-gamma trade, verified on your numbers.</b>
       <code>−½σ²S²Γ = ${num(identity/365,4)}</code> per day against a total theta of
       <code>${num(cg.thetaDay,4)}</code>. The market charges you daily for convexity and prices it so that if the
       underlying moves exactly as much as the volatility predicted, the two cancel. You profit only on the
       difference between realized movement and what you paid for.</div>`);

    // ---- seven lenses
    const stride = C.consensus*Math.sqrt(C.t.T);
    const dist = Math.log(C.K/cg.forward)/stride;
    const lens = [
      ['Lottery ticket', `${pc(cg.probITM,1)} chance of finishing in the money`],
      ['Portfolio', `${num(cg.delta*100,1)} shares (${cur(cg.delta*100*C.S,0)}) financed by a ${cur(cg.delta*100*C.S-cg.price*100,0)} loan`],
      ['Distance', `strike sits ${num(Math.abs(dist),2)} strides away · one stride = ${pc(stride)}`],
      ['Bet', `the underlying moves more than ${cur(C.S*C.consensus/Math.sqrt(252))}/day, direction ${ST.isCall?'up':'down'}`],
      ['Rent', `${cur(Math.abs(cg.thetaDay)*100,2)}/day, or ${pc(Math.abs(cg.thetaDay)/cg.price)} of the position daily`],
      ['Hidden exposure', `${cur(cg.vegaPt*100,2)} per volatility point — and σ is ${pc(C.consensus)}`],
      ['Composition', `${cur(cg.intrinsic*100,0)} of real value, ${cur(cg.timeValue*100,0)} of melting time value`],
      ['Daily drift needed', `${isFinite(cg.dailyDrift)?cur(cg.dailyDrift)+'/day just to stay flat':'—'}`],
    ];
    $('lensTable').innerHTML = `<thead><tr><th>Lens</th><th style="text-align:left">Your contract</th></tr></thead><tbody>`+
      lens.map(l=>`<tr><td>${l[0]}</td><td style="text-align:left;font-size:12px">${l[1]}</td></tr>`).join('')+`</tbody>`;
  }
  drawPayoff(C);
}

function drawPayoff(C){
  const cv=$('payoffCv'), {g,w,h}=setupCv(cv,300); const I=INK(), ser=SER();
  if(!C.cg) return;
  const lo=C.S*0.55, hi=C.S*1.55, pad={l:54,r:14,t:12,b:34};
  const xs=[]; for(let i=0;i<=120;i++) xs.push(lo+(hi-lo)*i/120);
  const now = xs.map(s=>(ENG.bsPrice(s,C.K,C.t.T,C.r,C.q,C.consensus,ST.isCall)-C.cg.price)*100);
  const exp = xs.map(s=>((ST.isCall?Math.max(0,s-C.K):Math.max(0,C.K-s))-C.cg.price)*100);
  const half= xs.map(s=>(ENG.bsPrice(s,C.K,C.t.T/2,C.r,C.q,C.consensus,ST.isCall)-C.cg.price)*100);
  const all=now.concat(exp,half).filter(isFinite);
  const yd=[Math.min(...all)*1.08, Math.max(...all)*1.08];
  const F=frame(g,w,h,pad,[lo,hi],yd,{yFmt:v=>(v<0?'−$':'$')+Math.abs(v).toFixed(0),
      xFmt:v=>'$'+v.toFixed(0), xLab:'Underlying price at that moment', yLab:'Profit / loss per contract'});
  // zero line
  g.strokeStyle=I.strong; g.lineWidth=1; g.setLineDash([3,3]);
  g.beginPath(); g.moveTo(pad.l,F.Y(0)); g.lineTo(w-pad.r,F.Y(0)); g.stroke(); g.setLineDash([]);
  polyline(g,xs.map((s,i)=>[F.X(s),F.Y(exp[i])]),ser[7],2);
  polyline(g,xs.map((s,i)=>[F.X(s),F.Y(half[i])]),ser[3],2,[5,4]);
  polyline(g,xs.map((s,i)=>[F.X(s),F.Y(now[i])]),ser[0],2);
  // spot & strike markers
  for(const [v,lab,col] of [[C.S,'spot',I.s],[C.K,'strike',I.t]]){
    if(v<lo||v>hi) continue;
    g.strokeStyle=col; g.setLineDash([2,4]); g.lineWidth=1;
    g.beginPath(); g.moveTo(F.X(v),pad.t); g.lineTo(F.X(v),h-pad.b); g.stroke(); g.setLineDash([]);
    g.fillStyle=col; g.textAlign='center'; g.textBaseline='top'; g.font='10px '+CSSV('--sans');
    g.fillText(lab,F.X(v),pad.t+1);
  }
  $('payoffLegend').innerHTML =
    `<span><i style="background:${ser[0]}"></i>today (${C.t.calDays}d left)</span>`+
    `<span><i style="background:${ser[3]}"></i>halfway to expiry</span>`+
    `<span><i style="background:${ser[7]}"></i>at expiry</span>`;
  const tip=$('payoffTip');
  cv.onpointermove = e => {
    const r=cv.getBoundingClientRect(), mx=e.clientX-r.left;
    if(mx<pad.l||mx>w-pad.r){ tipOff(tip); return; }
    const s=lo+(mx-pad.l)/(w-pad.l-pad.r)*(hi-lo);
    const vNow=(ENG.bsPrice(s,C.K,C.t.T,C.r,C.q,C.consensus,ST.isCall)-C.cg.price)*100;
    const vExp=((ST.isCall?Math.max(0,s-C.K):Math.max(0,C.K-s))-C.cg.price)*100;
    tipAt(tip,cv,F.X(s),F.Y(vNow),
      `<span class="tk">underlying</span> ${cur(s)}<br>
       <span class="tk">today</span> <b>${vNow<0?'−':''}${cur(Math.abs(vNow),0)}</b><br>
       <span class="tk">at expiry</span> ${vExp<0?'−':''}${cur(Math.abs(vExp),0)}`);
  };
  cv.onpointerleave = ()=>tipOff(tip);
}

/* ===================== SURFACE tab ===================== */
function termSigma(hDays){
  const sel=selectedModels(); if(!sel.length) return NaN;
  return median(sel.map(m=>sigmaOf(m.id,hDays)));
}
function buildSurface(){
  const C=ctx(); if(!(C.t.T>0)) return null;
  const d=ST.diag;
  const skewS=+$('skewS').value, kurtS=+$('kurtS').value;
  // expiries: spread around the user's own, 14d .. max(1y, 1.6x user)
  const maxD=Math.max(365, Math.round(C.t.calDays*1.6));
  const ds=[]; for(const f of [30,45,60,90,120,150,180,240,300,365,450,540]) if(f<=maxD) ds.push(f);
  if(!ds.includes(C.t.calDays) && C.t.calDays>=14){ ds.push(C.t.calDays); ds.sort((a,b)=>a-b); }
  // strike span scaled to the USER's expiry, so the grid stays inside the region where
  // options actually carry value at every maturity shown
  const sigRef=termSigma(C.td)||0.4;
  const span=Math.min(0.75, Math.max(0.15, 2.0*sigRef*Math.sqrt(Math.max(30,C.t.calDays)/365)));
  const ks=[]; const NK=25;
  for(let i=0;i<NK;i++) ks.push(-span+2*span*i/(NK-1));
  const z=[], rows=[];
  for(const dd of ds){
    const T=dd/365, tdays=dd*252/365;
    const sT=termSigma(tdays);
    const F=C.S*Math.exp((C.r-C.q)*T);
    const strikes=ks.map(k=>F*Math.exp(k));
    const sm=ENG.smile(C.S,T,tdays,C.r,C.q,sT,d.skew,d.exKurt,strikes,{skewScale:skewS,kurtScale:kurtS});
    z.push(sm.map(s=>s.iv));
    rows.push({days:dd,T,sigmaTerm:sT,F,sm,ks});
  }
  ST.lastSurfRows=rows;
  return {
    x:ks, y:ds, z,
    xName: surfView.byStrike ? 'strike' : 'log-moneyness  ln(K/F)',
    xLabel: k => surfView.byStrike ? '$'+(C.S*Math.exp(k)).toFixed(0) : k.toFixed(2),
    yLabel: dd => dd+'d',
    mark: {x: Math.log(C.K/(C.S*Math.exp((C.r-C.q)*C.t.T))), y: C.t.calDays},
    C, rows
  };
}
function renderSurface(){
  const grid=buildSurface();
  ST.surfGrid=grid;
  if(!grid){ $('surfSub').textContent='Set an expiry date in the future.'; return; }
  const C=grid.C, d=ST.diag;
  const hm=ENG.horizonMoments(d.skew,d.exKurt,C.td);
  $('surfSub').innerHTML =
    `Built from <b>${ST.symbol}</b>'s own measured distribution: daily skewness <code>${num(d.skew,2)}</code> and
     excess kurtosis <code>${num(d.exKurt,1)}</code>, aggregated to each expiry
     (skew shrinks as 1/√n, excess kurtosis as 1/n), then converted into prices by a Gram-Charlier expansion and
     inverted back through Black-Scholes. At your ${C.t.calDays}-day expiry that is an effective skew of
     <code>${num(hm.g1*(+$('skewS').value),3)}</code> and excess kurtosis of <code>${num(hm.g2*(+$('kurtS').value),3)}</code>.
     The level comes from your selected models; the shape comes from the data.`;
  drawSurface($('surfCv'), $('surfTip'), grid, grid);
  // ramp legend
  let zmin=Infinity,zmax=-Infinity;
  for(const r of grid.z) for(const v of r) if(isFinite(v)){ zmin=Math.min(zmin,v); zmax=Math.max(zmax,v); }
  $('surfLo').textContent=pc(zmin,1); $('surfHi').textContent=pc(zmax,1);
  const stops=[]; for(let i=0;i<=10;i++) stops.push(rampSmooth(i/10));
  $('surfRamp').style.background=`linear-gradient(90deg,${stops.join(',')})`;
  drawSmile(grid); drawTerm(grid); surfaceTable(grid);
}
function drawSmile(grid){
  const C=grid.C, cv=$('smileCv'), {g,w,h}=setupCv(cv,250), I=INK(), ser=SER();
  const target=grid.rows.reduce((b,r)=>Math.abs(r.days-C.t.calDays)<Math.abs(b.days-C.t.calDays)?r:b,grid.rows[0]);
  const near=grid.rows.filter(r=>r!==target).slice(0,0);
  const pick=[grid.rows[0], target, grid.rows[grid.rows.length-1]].filter((v,i,a)=>a.indexOf(v)===i);
  const all=pick.flatMap(r=>r.sm.map(s=>s.iv)).filter(isFinite);
  if(all.length<2) return;
  if(!all.length) return;
  const yd=[Math.min(...all)*0.97, Math.max(...all)*1.03];
  const xd=[grid.x[0], grid.x[grid.x.length-1]];
  const F=frame(g,w,h,{l:52,r:14,t:12,b:38},xd,yd,
    {yFmt:v=>(v*100).toFixed(0)+'%', xFmt:v=>v.toFixed(2),
     xLab:'log-moneyness  ln(K/F)', yLab:'implied volatility'});
  pick.forEach((r,i)=>{
    const col = r===target ? ser[0] : ser[i===0?2:3];
    const pts=r.sm.map((s,j)=>isFinite(s.iv)?[F.X(grid.x[j]),F.Y(s.iv)]:null).filter(Boolean);
    polyline(g,pts,col, r===target?2.4:1.6, r===target?null:[5,4]);
  });
  // ATM marker
  const atmI=grid.x.findIndex(k=>k>=0);
  if(atmI>=0&&isFinite(target.sm[atmI].iv)){ dot(g,F.X(0),F.Y(target.sm[atmI].iv),ser[1],4.5); }
  const fin=target.sm.filter(x=>isFinite(x.iv));
  $('smileSub').innerHTML = fin.length>1
    ? `At ${target.days} days the model prices the lowest quoted strike at <b>${pc(fin[0].iv)}</b>
       and the highest at <b>${pc(fin[fin.length-1].iv)}</b> — a
       ${num((fin[0].iv-fin[fin.length-1].iv)*100,1)} point skew across
       ${num(fin[fin.length-1].logMoneyness-fin[0].logMoneyness,2)} of log-moneyness.
       ${target.sm.length-fin.length>0?`<span style="color:var(--text-tertiary)">${target.sm.length-fin.length}
       wing points are dropped: beyond about 3.6 standard deviations the option is worth so little that
       inverting its price into a volatility is numerically meaningless, which is also why those strikes
       are not quoted in real markets.</span>`:''}`
    : 'Not enough valid points at this expiry — widen the expiry or lower the kurtosis multiplier.';
  // Detect the classic Gram-Charlier wing artefact: the IV curve turning back on itself.
  (function(){
    const prev=document.getElementById('smileArtefact'); if(prev) prev.remove();
    const v=target.sm.map(x=>x.iv).filter(isFinite);
    if(v.length<6) return;
    let flips=0, last=0;
    for(let i=1;i<v.length;i++){
      const d=v[i]-v[i-1]; if(Math.abs(d)<1e-6) continue;
      const sg=Math.sign(d); if(last&&sg!==last) flips++; last=sg;
    }
    if(flips>1){
      cv.insertAdjacentHTML('afterend',
      `<div id="smileArtefact" class="note warn" style="margin-top:12px"><b>The curve turns back on itself in the
       wing — that is an artefact, not a market feature.</b> A Gram-Charlier expansion is a polynomial correction
       to the normal density, and polynomials eventually bend the wrong way. Past roughly two standard deviations
       the shape here stops being trustworthy. Real surfaces are fitted with parameterizations built to stay
       monotone in the wings (SVI, SABR) precisely to avoid this. Lower the kurtosis multiplier and watch
       the turnover retreat.</div>`);
    }
  })();
  $('smileLegend').innerHTML = pick.map((r,i)=>
    `<span><i style="background:${r===target?ser[0]:ser[i===0?2:3]}"></i>${r.days} days${r===target?' (yours)':''}</span>`).join('')+
    `<span><i class="sq" style="background:${ser[1]}"></i>at the forward</span>`;
  const tip=$('smileTip');
  cv.onpointermove=e=>{
    const r=cv.getBoundingClientRect(), mx=e.clientX-r.left;
    let bi=-1,bd=1e9;
    grid.x.forEach((k,j)=>{ const dd=Math.abs(F.X(k)-mx); if(dd<bd){bd=dd;bi=j;} });
    if(bi<0||bd>26){ tipOff(tip); return; }
    const s=target.sm[bi];
    if(!isFinite(s.iv)){ tipOff(tip); return; }
    tipAt(tip,cv,F.X(grid.x[bi]),F.Y(s.iv),
      `<span class="tk">strike</span> ${cur(s.K)}<br><span class="tk">ln(K/F)</span> ${num(grid.x[bi],3)}<br>
       <span class="tk">implied vol</span> <b>${pc(s.iv)}</b><br><span class="tk">model price</span> ${cur(s.price)}`);
  };
  cv.onpointerleave=()=>tipOff(tip);
}
function drawTerm(grid){
  const cv=$('termCv'), {g,w,h}=setupCv(cv,250), I=INK(), ser=SER();
  const sel=selectedModels();
  const series=sel.map(m=>({m, pts:grid.rows.map(r=>[r.days, sigmaOf(m.id, r.days*252/365)])}));
  const all=series.flatMap(s=>s.pts.map(p=>p[1])).filter(isFinite);
  if(!all.length) return;
  const yd=[Math.min(...all)*0.94, Math.max(...all)*1.06];
  const xd=[grid.rows[0].days, grid.rows[grid.rows.length-1].days];
  const F=frame(g,w,h,{l:52,r:14,t:12,b:38},xd,yd,
    {yFmt:v=>(v*100).toFixed(0)+'%', xFmt:v=>v.toFixed(0)+'d',
     xLab:'days to expiry', yLab:'volatility for that horizon'});
  for(const s of series) polyline(g,s.pts.filter(p=>isFinite(p[1])).map(p=>[F.X(p[0]),F.Y(p[1])]),SER()[s.m.slot],2);
  // user's expiry
  const ux=grid.C.t.calDays;
  if(ux>=xd[0]&&ux<=xd[1]){
    g.strokeStyle=I.strong; g.setLineDash([3,4]); g.lineWidth=1;
    g.beginPath(); g.moveTo(F.X(ux),12); g.lineTo(F.X(ux),h-38); g.stroke(); g.setLineDash([]);
    g.fillStyle=I.s; g.textAlign='center'; g.textBaseline='top'; g.font='10px '+CSSV('--sans');
    g.fillText('your expiry',F.X(ux),13);
  }
  const gr=ST.garch;
  $('termSub').innerHTML = gr
    ? `Only GARCH produces a real term structure here: it mean-reverts from <b>${pc(gr.sigmaNext)}</b> today toward a
       long-run <b>${pc(gr.sigmaLR)}</b> with a half-life of <b>${num(gr.halflife,0)} trading days</b>. The static
       estimators and EWMA are flat lines by construction — they have no mechanism to revert, which is exactly why
       they cannot tell you that a 30-day option and a 2-year option should carry different volatility.`
    : 'Not enough history to fit GARCH.';
  $('termLegend').innerHTML = series.map(s=>`<span><i style="background:${SER()[s.m.slot]}"></i>${esc(s.m.id)}</span>`).join('');
  const tip=$('termTip');
  cv.onpointermove=e=>{
    const r=cv.getBoundingClientRect(), mx=e.clientX-r.left;
    let bi=-1,bd=1e9;
    grid.rows.forEach((row,j)=>{ const dd=Math.abs(F.X(row.days)-mx); if(dd<bd){bd=dd;bi=j;} });
    if(bi<0||bd>26){ tipOff(tip); return; }
    const d=grid.rows[bi].days;
    tipAt(tip,cv,F.X(d),h/2,`<span class="tk">${d} days</span><br>`+
      series.map(s=>`<span class="inline-sw" style="background:${SER()[s.m.slot]}"></span>${esc(s.m.id)} <b>${pc(s.pts[bi][1])}</b>`).join('<br>'));
  };
  cv.onpointerleave=()=>tipOff(tip);
}
function surfaceTable(grid){
  const idx=[0,4,8,12,16,20,24].filter(i=>i<grid.x.length);
  let html=`<thead><tr><th>Expiry</th><th>Term σ</th>`+
    idx.map(i=>`<th>${num(grid.x[i],2)}</th>`).join('')+`</tr></thead><tbody>`;
  for(const r of grid.rows){
    html+=`<tr><td>${r.days}d${r.days===grid.C.t.calDays?' <span class="pill ok">yours</span>':''}</td>
      <td class="mono" style="color:var(--text-secondary)">${pc(r.sigmaTerm)}</td>`+
      idx.map(i=>isFinite(r.sm[i].iv)
        ? `<td class="mono">${pc(r.sm[i].iv,1)}</td>`
        : `<td class="mono" style="color:var(--text-tertiary)">·</td>`).join('')+`</tr>`;
  }
  html+=`</tbody>`;
  $('surfTable').innerHTML=html;
  const shrunk=grid.rows.filter(r=>r.sm[0] && r.sm[0].shrink<1);
  const note = shrunk.length
    ? `<div class="note warn"><b>The expansion was damped at ${shrunk.length} ${shrunk.length>1?'expiries':'expiry'}.</b>
       At those maturities the measured moments pushed the Gram-Charlier prices into static arbitrage —
       calls not falling monotonically in strike, or a negative butterfly. Rather than plot that, the effective
       skew and kurtosis are shrunk until the price curve is clean again. Lower the kurtosis multiplier in the
       panel to see the undamped shape.</div>`
    : `<div class="note ok"><b>No damping was needed.</b> At every expiry shown the generated price curve falls
       monotonically in strike and has non-negative butterfly value, so the surface is free of static arbitrage.
       A dot means the strike sits beyond about 3.6 standard deviations, where the option's value is too small
       for an implied volatility to mean anything.</div>`;
  const prev=document.getElementById('surfTableNote'); if(prev) prev.remove();
  $('surfTable').insertAdjacentHTML('afterend',`<div id="surfTableNote">${note}</div>`);
}
/* ===========================================================================
   MODELS and DIAGNOSTICS
   =========================================================================== */
/* ===================== VOL tab ===================== */
function renderVol(){
  const e=ST.est, ser=SER(), C=ctx();
  $('volSub').innerHTML = `Trailing <b>${ST.win} trading days</b> of ${ST.symbol}, ending ${ST.bars[ST.bars.length-1].d}.
    Same data, same asset, eight answers. The spread between them is not a bug — each estimator uses a different
    slice of the information in a price bar, and which one is trustworthy depends on the asset.`;
  let html=`<thead><tr><th>Model</th><th>σ</th><th>± std err</th><th>68% band</th><th>Efficiency</th>
    <th style="text-align:left">What it uses</th></tr></thead><tbody>`;
  for(const m of MODELS){
    const s=sigmaOf(m.id, C.td);
    const eff=ENG.EFFICIENCY[m.id]||1;
    const se=isFinite(s)?s/Math.sqrt(2*e._n*eff):NaN;
    const blind=m.kind==='range'&&e._overnightShare>0.35;
    const on=ST.selected.has(m.id);
    html+=`<tr${on?'':' style="opacity:.55"'}>
      <td><span class="tagdot" style="background:${ser[m.slot]}"></span>${esc(m.id)}
        ${blind?'<span class="pill bad">blind here</span>':''}${on?'':'<span class="pill" style="color:var(--text-tertiary)">off</span>'}</td>
      <td class="mono"><b>${pc(s)}</b></td>
      <td class="mono" style="color:var(--text-secondary)">${isFinite(se)?'±'+(se*100).toFixed(2):'—'}</td>
      <td class="mono" style="color:var(--text-secondary)">${isFinite(se)?pc(s-se,1)+' – '+pc(s+se,1):'—'}</td>
      <td class="mono">${eff.toFixed(1)}×</td>
      <td style="text-align:left;font-size:12px;color:var(--text-secondary)">${m.blurb}</td></tr>`;
  }
  html+=`</tbody>`;
  $('estTable').innerHTML=html;

  const c2c=e['Close-to-close'], se=c2c/Math.sqrt(2*e._n);
  $('estNotes').innerHTML=`
    <div class="note"><b>How much data would you need?</b> The standard error of close-to-close is
      <code>σ/√(2n)</code>. At ${pc(c2c)} over ${e._n} observations that is <b>±${(se*100).toFixed(2)} points</b>.
      To pin this asset's volatility within ±2 points on closes alone you would need about
      <b>${Math.round(Math.pow(c2c/0.02,2)/2)} observations</b> — by which time the answer has changed.
      That tension is the entire reason volatility forecasting exists as a field.</div>
    <div class="note ${e._overnightShare>0.35?'bad':'ok'}">
      <b>Overnight gap carries ${pc(e._overnightShare,0)} of total variance on ${ST.symbol}.</b>
      ${e._overnightShare>0.35
        ? `Parkinson, Garman-Klass and Rogers-Satchell observe only the intraday session, so they are structurally
           blind to most of this asset's movement. Their published efficiency gains (5× to 7×) are real but
           conditional on overnight moves being negligible, and that condition fails here. Use close-to-close or
           Yang-Zhang; the latter is built to add the gap back in.`
        : `Low enough that the range estimators are usable on this asset, and their efficiency advantage is
           worth taking: ${e._n} days of Garman-Klass carries roughly the information of
           ${Math.round(e._n*7.4)} days of close-to-close.`}</div>`;
  drawCone(); drawHist(); renderGarch();
}
function drawCone(){
  const cv=$('coneCv'), {g,w,h}=setupCv(cv,270), I=INK(), ser=SER();
  const C=ST.cone; if(!C.length) return;
  const all=C.flatMap(r=>[r.p5,r.p95,r.latest]).filter(isFinite);
  const yd=[Math.min(...all)*0.9, Math.max(...all)*1.06];
  const xd=[0, C.length-1];
  const F=frame(g,w,h,{l:54,r:16,t:12,b:40},xd,yd,{
    yFmt:v=>(v*100).toFixed(0)+'%', xTickVals:C.map((_,i)=>i), xFmt:v=>C[Math.round(v)]?C[Math.round(v)].w+'d':'',
    xLab:'measurement window', yLab:'annualized volatility', xGrid:false});
  const band=(a,b,col)=>{
    g.beginPath();
    C.forEach((r,i)=>{ const x=F.X(i); i?g.lineTo(x,F.Y(r[a])):g.moveTo(x,F.Y(r[a])); });
    for(let i=C.length-1;i>=0;i--) g.lineTo(F.X(i),F.Y(C[i][b]));
    g.closePath(); g.fillStyle=col; g.fill();
  };
  band('p5','p95', rampSmooth(0.12));
  band('p25','p75', rampSmooth(0.42));
  polyline(g,C.map((r,i)=>[F.X(i),F.Y(r.p50)]),rampSmooth(0.92),2);
  C.forEach((r,i)=>{ if(isFinite(r.latest)) dot(g,F.X(i),F.Y(r.latest),ser[1],4.5); });
  $('coneLegend').innerHTML=
    `<span><i class="sq" style="background:${rampSmooth(0.12)}"></i>5th–95th percentile</span>`+
    `<span><i class="sq" style="background:${rampSmooth(0.42)}"></i>25th–75th</span>`+
    `<span><i style="background:${rampSmooth(0.92)}"></i>median</span>`+
    `<span><i class="sq" style="background:${ser[1]}"></i>today</span>`;
  const tip=$('coneTip');
  cv.onpointermove=e=>{
    const r=cv.getBoundingClientRect(), mx=e.clientX-r.left;
    let bi=-1,bd=1e9; C.forEach((_,i)=>{const d=Math.abs(F.X(i)-mx); if(d<bd){bd=d;bi=i;}});
    if(bi<0||bd>30){tipOff(tip);return;}
    const row=C[bi];
    const posTxt = row.latest>row.p95?'above the 95th percentile':row.latest>row.p75?'top quartile':
                   row.latest<row.p5?'below the 5th percentile':row.latest<row.p25?'bottom quartile':'mid-range';
    tipAt(tip,cv,F.X(bi),F.Y(row.latest),
      `<span class="tk">${row.w}-day window</span><br>today <b>${pc(row.latest)}</b> — ${posTxt}<br>
       <span class="tk">p95</span> ${pc(row.p95,1)} · <span class="tk">p75</span> ${pc(row.p75,1)}<br>
       <span class="tk">median</span> ${pc(row.p50,1)}<br>
       <span class="tk">p25</span> ${pc(row.p25,1)} · <span class="tk">p5</span> ${pc(row.p5,1)}`);
  };
  cv.onpointerleave=()=>tipOff(tip);
}
function drawHist(){
  const cv=$('histCv'), {g,w,h}=setupCv(cv,270), I=INK(), ser=SER();
  const S=ST.S, n=S.r.length; if(n<80) return;
  const W=30, roll=[];
  for(let i=W;i<=n;i++){
    const seg=S.r.slice(i-W,i);
    const m=seg.reduce((a,b)=>a+b,0)/W;
    roll.push([i-1, Math.sqrt(seg.reduce((a,b)=>a+(b-m)*(b-m),0)/(W-1)*252)]);
  }
  const ep=ST.ewma?ST.ewma.path:null, gp=ST.garch?ST.garch.path:null;
  const all=roll.map(p=>p[1]).concat(ep?ep.slice(W):[],gp?gp.slice(W):[]).filter(isFinite);
  const yd=[0, Math.max(...all)*1.05];
  const F=frame(g,w,h,{l:54,r:16,t:12,b:40},[W,n-1],yd,{
    yFmt:v=>(v*100).toFixed(0)+'%', xFmt:v=>{const d=S.d[Math.round(v)];return d?d.slice(0,7):'';},
    yLab:'annualized volatility', xTicks:5, xGrid:false});
  polyline(g,roll.map(p=>[F.X(p[0]),F.Y(p[1])]),I.strong,1.4);
  if(ep) polyline(g,ep.map((v,i)=>i>=W?[F.X(i),F.Y(v)]:null).filter(Boolean),ser[6],2);
  if(gp) polyline(g,gp.map((v,i)=>i>=W?[F.X(i),F.Y(v)]:null).filter(Boolean),ser[7],2);
  if(ST.garch){
    g.strokeStyle=ser[5]; g.setLineDash([5,4]); g.lineWidth=1.6;
    g.beginPath(); g.moveTo(F.X(W),F.Y(ST.garch.sigmaLR)); g.lineTo(F.X(n-1),F.Y(ST.garch.sigmaLR)); g.stroke();
    g.setLineDash([]);
  }
  $('histLegend').innerHTML=
    `<span><i style="background:${I.strong}"></i>30-day realized</span>`+
    `<span><i style="background:${ser[6]}"></i>EWMA</span>`+
    `<span><i style="background:${ser[7]}"></i>GARCH conditional</span>`+
    (ST.garch?`<span><i style="background:${ser[5]}"></i>GARCH long-run (${pc(ST.garch.sigmaLR)})</span>`:'');
  const tip=$('histTip');
  cv.onpointermove=e=>{
    const r=cv.getBoundingClientRect(), mx=e.clientX-r.left;
    const i=Math.round(W+(mx-54)/(w-70)*(n-1-W));
    if(i<W||i>=n){tipOff(tip);return;}
    const rr=roll.find(p=>p[0]===i);
    tipAt(tip,cv,F.X(i),F.Y(ep?ep[i]:0),
      `<span class="tk">${S.d[i]}</span><br>`+
      (rr?`30-day realized <b>${pc(rr[1])}</b><br>`:'')+
      (ep?`<span class="inline-sw" style="background:${ser[6]}"></span>EWMA ${pc(ep[i])}<br>`:'')+
      (gp?`<span class="inline-sw" style="background:${ser[7]}"></span>GARCH ${pc(gp[i])}`:''));
  };
  cv.onpointerleave=()=>tipOff(tip);
}
function renderGarch(){
  const g=ST.garch;
  if(!g){ $('garchSub').textContent='Needs at least 100 observations.'; $('garchBody').innerHTML=''; return; }
  const C=ctx();
  $('garchSub').innerHTML=`Estimated on all ${ST.S.r.length} returns by maximizing the Gaussian likelihood
    (Nelder-Mead from nine starting points, scaled returns for numerical stability).`;
  const sig=ENG.garchAvgSigma(g,Math.max(1,Math.round(C.td)));
  $('garchBody').innerHTML=`
    <div class="fml">σ²ₜ = ω + α·r²ₜ₋₁ + β·σ²ₜ₋₁
   ω = ${g.omega.toExponential(3)}     α = ${num(g.alpha,4)}     β = ${num(g.beta,4)}
   α + β = ${num(g.persist,4)}  (persistence)       half-life = ${num(g.halflife,1)} trading days
   long-run variance = ω/(1−α−β)  →  σ = ${pc(g.sigmaLR)}</div>
    <dl class="kv" style="margin:12px 0">
      <dt>Conditional σ for tomorrow</dt><dd>${pc(g.sigmaNext)}</dd>
      <dt>Long-run σ</dt><dd>${pc(g.sigmaLR)}</dd>
      <dt>Average σ over your ${Math.round(C.td)} trading days</dt><dd><b>${pc(sig)}</b></dd>
      <dt>Shock half-life</dt><dd>${num(g.halflife,1)} days</dd>
      <dt>Log-likelihood</dt><dd>${num(-g.nll,1)}</dd>
    </dl>
    <div class="note"><b>Why the horizon number differs from tomorrow's number.</b> An option does not care about
      tomorrow's volatility; it cares about the <i>average</i> variance over its whole life. GARCH forecasts
      decay geometrically toward the long-run level, so the right input is the integral, not the spot forecast:
      <code>σ̄²(H) = σ²_LR + (σ²₁ − σ²_LR)·(1 − (α+β)^H) / (H·(1 − α − β))</code>.
      Here that turns ${pc(g.sigmaNext)} into <b>${pc(sig)}</b> over your horizon. Every other model on this page
      is flat with maturity and cannot make that distinction.</div>
    ${g.persist>0.99?`<div class="note warn"><b>Persistence of ${num(g.persist,4)} is close to the unit boundary.</b>
      Shocks decay with a half-life of ${num(g.halflife,0)} days, so the "long-run" level is barely identified
      from this sample and the term structure is nearly flat. Treat the long-run σ as a weak number, not a
      forecast you can lean on.</div>`:''}`;
}

/* ===================== DIAGNOSTICS tab ===================== */
function renderDiag(){
  const d=ST.diag, e=ST.est, ser=SER();
  const facts=[
    {t:'1 · Returns are unpredictable; their sizes are not',
     ok:Math.abs(d.acfR[0].v)<0.1 && d.acfAbs[1].v>0.05,
     body:`Autocorrelation of returns at lag 1 is <code>${num(d.acfR[0].v,3)}</code> — essentially nothing.
       Autocorrelation of <i>absolute</i> returns at lag 5 is <code>${num(d.acfAbs[1].v,3)}</code>.
       Ljung-Box Q(10) on |r| is <code>${num(d.ljungBox,1)}</code> against a 5% critical value of 18.3.
       Direction carries no information; magnitude carries a great deal. That asymmetry is what every model on
       this page exploits.`},
    {t:'2 · Long memory',
     ok:d.acfAbs[4].v>0.05,
     body:`|r| autocorrelation is still <code>${num(d.acfAbs[4].v,3)}</code> at lag 66 — roughly three months.
       Volatility shocks do not wash out in days.`},
    {t:'3 · Fat tails, mostly manufactured by clustering',
     ok:true,
     body:`Raw excess kurtosis is <code>${num(d.exKurt,1)}</code>. Divide each return by an EWMA estimate of that
       day's volatility and it falls to <code>${num(d.exKurtStd,2)}</code>.
       ${isFinite(d.exKurtStd)&&d.exKurt>1?`<b>${Math.round((1-Math.max(0,d.exKurtStd)/d.exKurt)*100)}% of the fat tail was not a fat
       distribution — it was a changing one.</b>`:''}
       Worst single day: <code>${pc(d.worstDay.r,1)}</code> on ${d.worstDay.date||'—'}, which is
       <b>${num(Math.abs(d.worstDay.sd),1)} standard deviations</b>. Under the lognormal assumption that Black-Scholes
       makes, a move that size has probability ${(2*(1-ENG.cdf(Math.abs(d.worstDay.sd)))).toExponential(1)}.`},
    {t:'4 · Mean reversion',
     ok:!!ST.garch,
     body: ST.garch?`Fitted persistence α+β = <code>${num(ST.garch.persist,4)}</code>, a shock half-life of
       <b>${num(ST.garch.halflife,0)} trading days</b>. Volatility spikes and decays back toward
       ${pc(ST.garch.sigmaLR)}. ${ST.garch.persist>0.99?'Though at this persistence the pull is very weak.':''}`
       :'Not enough data to fit.'},
    {t:'5 · Asymmetry — the leverage effect',
     ok:true,
     body:`corr(rₜ, |rₜ₊₁|) = <code>${num(d.leverage,3)}</code>.
       ${d.leverage<-0.04
         ? `Negative, as in equities: down moves raise tomorrow's volatility more than up moves do. This is what
            makes downside puts structurally expensive and tilts the skew.`
         : d.leverage>0.04
         ? `Positive — unusual. Up moves raise next-day volatility more here.`
         : `Essentially zero. <b>The leverage effect is absent on ${ST.symbol}.</b> It is an equity phenomenon
            driven by financial leverage and crash-hedging demand; an asset with neither shows nothing.
            Re-verify the stylized facts on your asset before importing a model built for another one.`}`},
  ];
  $('factList').innerHTML=facts.map(f=>`
    <details ${f===facts[0]?'open':''}><summary>${f.t} <span class="pill ${f.ok?'ok':'warn'}">${f.ok?'holds':'check'}</span></summary>
    <div class="body" style="color:var(--text-secondary);font-size:12.5px;line-height:1.6">${f.body}</div></details>`).join('');

  // overnight split
  const cv=$('ovCv'), {g,w,h}=setupCv(cv,140);
  const I=INK();
  const ovS=e._overnightShare, inS=1-ovS;
  const barY=42, barH=34, x0=10, x1=w-10;
  const wOv=(x1-x0)*ovS;
  const r=(x,y,ww,hh,col)=>{ g.fillStyle=col; g.beginPath(); g.roundRect(x,y,Math.max(0,ww),hh,4); g.fill(); };
  r(x0,barY,wOv-1,barH,SER()[0]);
  r(x0+wOv+1,barY,(x1-x0)*inS-1,barH,SER()[2]);
  g.fillStyle=I.p; g.font='600 12px '+CSSV('--sans'); g.textAlign='left'; g.textBaseline='bottom';
  g.fillText('overnight gap  '+pc(ovS,0), x0, barY-6);
  g.textAlign='right'; g.fillText(pc(inS,0)+'  intraday session', x1, barY-6);
  g.fillStyle=I.t; g.font='11px '+CSSV('--sans'); g.textAlign='left'; g.textBaseline='top';
  g.fillText('share of total return variance', x0, barY+barH+8);
  $('ovSub').innerHTML=`Splitting ${ST.symbol}'s total variance into the move that happens while the market is
    closed and the move that happens during the session.`;
  $('ovLegend').innerHTML=`<span><i class="sq" style="background:${SER()[0]}"></i>overnight (close → open)</span>`+
    `<span><i class="sq" style="background:${SER()[2]}"></i>intraday (open → close)</span>`;
  $('ovNote').innerHTML=`<div class="note ${ovS>0.35?'bad':'ok'}">${ovS>0.35
    ? `<b>This is the single most important number for choosing an estimator.</b> ${pc(ovS,0)} of the variance
       never appears in any day's high-low range, so every range estimator is measuring a fraction of the asset
       and reporting it as the whole. On this data they read around
       ${pc(Math.min(e['Parkinson'],e['Garman-Klass']),0)} where close-to-close reads ${pc(e['Close-to-close'],0)}.`
    : `<b>Range estimators are safe to use here.</b> Most of the movement happens while the market is open, so
       the high and low genuinely see it.`}</div>`;

  // tails
  $('tailSub').innerHTML=`Daily standard deviation <code>${pc(d.dailySd,2)}</code>,
    skewness <code>${num(d.skew,2)}</code>, excess kurtosis <code>${num(d.exKurt,1)}</code> over ${d.n} days.`;
  $('tailTable').innerHTML=`<thead><tr><th>Threshold</th><th>Observed</th><th>Normal predicts</th><th>Ratio</th></tr></thead><tbody>`+
    d.tails.map(t=>`<tr><td>beyond ${t.k} sd</td><td class="mono">${t.obs}</td>
      <td class="mono">${t.exp<0.01?t.exp.toExponential(1):t.exp.toFixed(2)}</td>
      <td class="mono"><b>${t.exp>0?(t.obs/t.exp>=1000?(t.obs/t.exp).toExponential(1):num(t.obs/t.exp,1)+'×'):'—'}</b></td></tr>`).join('')+
    `</tbody>`;
  $('tailNote').innerHTML = (
    `<div class="note">Black-Scholes assumes the bell curve in the third column. The second column is what
     actually happened. This gap is the mathematical reason the volatility smile exists — the market prices
     tails the model denies, and the surface on the previous tab is built by feeding exactly these measured
     moments back into the price.</div>`);

  // ACF chart
  const acv=$('acfCv'), ac=setupCv(acv,230); const I2=INK();
  const lags=d.acfR.map(x=>x.lag);
  const vals=d.acfR.map(x=>x.v).concat(d.acfAbs.map(x=>x.v));
  const yd=[Math.min(-0.05,Math.min(...vals)*1.2), Math.max(...vals)*1.2];
  const F=frame(ac.g,ac.w,ac.h,{l:52,r:16,t:12,b:40},[-0.5,lags.length-0.5],yd,{
    yFmt:v=>v.toFixed(2), xTickVals:lags.map((_,i)=>i), xFmt:v=>'lag '+lags[Math.round(v)],
    yLab:'autocorrelation', xGrid:false});
  const bw=(ac.w-68)/lags.length*0.33;
  ac.g.strokeStyle=I2.strong; ac.g.setLineDash([3,3]);
  ac.g.beginPath(); ac.g.moveTo(52,F.Y(0)); ac.g.lineTo(ac.w-16,F.Y(0)); ac.g.stroke(); ac.g.setLineDash([]);
  const ci=1.96/Math.sqrt(d.n);
  ac.g.fillStyle=I2.line;
  ac.g.fillRect(52,F.Y(ci),ac.w-68,Math.abs(F.Y(-ci)-F.Y(ci)));
  lags.forEach((l,i)=>{
    const x=F.X(i);
    const bar=(v,off,col)=>{
      const y0=F.Y(0), y1=F.Y(v);
      ac.g.fillStyle=col; ac.g.beginPath();
      ac.g.roundRect(x+off, Math.min(y0,y1), bw, Math.max(1.5,Math.abs(y1-y0)), 3); ac.g.fill();
    };
    bar(d.acfR[i].v, -bw-1.5, SER()[0]);
    bar(d.acfAbs[i].v, 1.5, SER()[1]);
  });
  $('acfLegend').innerHTML=`<span><i class="sq" style="background:${SER()[0]}"></i>returns</span>`+
    `<span><i class="sq" style="background:${SER()[1]}"></i>absolute returns</span>`+
    `<span><i class="sq" style="background:${I2.line}"></i>95% no-information band</span>`;
  $('acfNote').innerHTML=`<div class="note"><b>Use absolute returns, not squared returns, for this diagnostic.</b>
    Squaring lets one extreme day dominate the whole series — a ${pc(d.worstDay.r,0)} move squared produces a number
    that drowns out ${d.n-1} others, and the autocorrelation you are trying to detect disappears into it.
    A single outlier can hide the very effect you are testing for.</div>`;
  const tip=$('acfTip');
  acv.onpointermove=ev=>{
    const r=acv.getBoundingClientRect(), mx=ev.clientX-r.left;
    let bi=-1,bd=1e9; lags.forEach((_,i)=>{const dd=Math.abs(F.X(i)-mx); if(dd<bd){bd=dd;bi=i;}});
    if(bi<0||bd>30){tipOff(tip);return;}
    tipAt(tip,acv,F.X(bi),F.Y(Math.max(d.acfR[bi].v,d.acfAbs[bi].v)),
      `<span class="tk">lag ${lags[bi]}</span><br>
       <span class="inline-sw" style="background:${SER()[0]}"></span>returns ${num(d.acfR[bi].v,3)}<br>
       <span class="inline-sw" style="background:${SER()[1]}"></span>|returns| <b>${num(d.acfAbs[bi].v,3)}</b>`);
  };
  acv.onpointerleave=()=>tipOff(tip);
}
/* ===========================================================================
   DOCS
   =========================================================================== */
/* ===================== LEARN tab ===================== */
function renderLearn(){
  const d=ST.diag, e=ST.est, C=ctx(), g=ST.garch;
  $('learnBody').innerHTML = `
  <div class="card">
    <h3>What this tool is doing, in order</h3>
    <p class="sub">Every number on the other tabs comes out of this pipeline. Nothing is looked up; everything is
      computed from ${ST.symbol}'s ${ST.bars.length} daily bars.</p>
    <div class="fml">price history  →  volatility estimators  →  forecast to your horizon  →  smile from measured tails  →  surface
                            ↓                    ↓                         ↓
                      error bars          term structure            Black-Scholes price + Greeks</div>
    <div class="note"><b>Black-Scholes is not a model of the market. It is a unit converter.</b>
      It maps a dollar price to a number called implied volatility, invertibly and monotonically. Traders do not
      use it to find the right price; they use it to translate prices into a comparable unit. A ${cur(C.cg?C.cg.price:2.4)}
      option price means nothing on its own — ${pc(C.consensus)} volatility can be compared against this asset's own
      history, against its other strikes, against other assets, and against your forecast. That is why "the model
      is wrong" bothers nobody. Every assumption in it is known to be false; everyone agrees on the scale anyway.</div>
  </div>

  <div class="grid2">
    <div class="card">
      <h3>The five inputs, as a desk sees them</h3>
      <dl class="kv" style="gap:11px 14px">
        <dt><b>S</b></dt><dd style="font-family:var(--sans);font-size:12.5px">Not spot — the <b>forward</b>,
          <code>F = S·e^((r−q)T)</code> = ${cur(C.cg?C.cg.forward:NaN)}. An option does not care where the asset is
          today, it cares where it is deliverable at expiry. The r input is really doing forward-construction duty.</dd>
        <dt><b>T</b></dt><dd style="font-family:var(--sans);font-size:12.5px">Not calendar time — <b>volatility time</b>.
          Your ${C.t.calDays} calendar days contain only ${C.t.tradingDays} trading days. Worse, time is lumpy:
          an earnings day delivers more variance than the preceding three weeks. Switch the clock in the panel
          and watch the price move without any other input changing. This is why an option barely decays over a
          weekend, and why implied vol collapses the morning after earnings.</dd>
        <dt><b>K</b></dt><dd style="font-family:var(--sans);font-size:12.5px">Not a target price — a <b>position on
          the smile</b>. Different strikes trade at different volatilities, so choosing a strike is choosing which
          volatility you are buying.</dd>
        <dt><b>r, q</b></dt><dd style="font-family:var(--sans);font-size:12.5px">The least interesting inputs.
          For a hard-to-borrow name, put the borrow cost in q and watch the forward collapse and puts get
          structurally expensive.</dd>
        <dt><b>σ</b></dt><dd style="font-family:var(--sans);font-size:12.5px">The only free parameter, and
          <b>it is not a number</b>. It is the entire game. Four inputs are observable; this one is not.</dd>
      </dl>
    </div>

    <div class="card">
      <h3>Volatility is never observed</h3>
      <p class="sub">The difficulty that defines the field.</p>
      <p style="font-size:12.5px;color:var(--text-secondary);line-height:1.65">
        Forecast tomorrow's temperature and tomorrow you read a thermometer. <b>There is no thermometer for
        volatility.</b> You observe one return, drawn once from a distribution whose width you were trying to
        predict. One draw tells you almost nothing about a width.</p>
      <p style="font-size:12.5px;color:var(--text-secondary);line-height:1.65;margin-top:9px">
        Volatility is a <b>latent variable</b> — never seen, only inferred. Three consequences:
        you must evaluate forecasts against a proxy, usually r²; that proxy is unbiased but wildly noisy
        (<code>Var(r²) = 2σ⁴</code>, so the noise is the same size as the signal); and therefore good models look
        terrible in evaluation. This confused the literature for fifteen years.</p>
      <div class="note">Which is why every σ on this page is shown with a standard error, and why the honest output
        of the pricing tab is a <i>spread</i>, not a price.</div>
    </div>
  </div>

  <div class="card">
    <h3>Every formula this page uses</h3>
    <div class="fml">log return         r_t = ln(P_t / P_t−1)
close-to-close     σ = stdev(r) · √252                                  [uses: C]
zero-mean          σ = √( 252/n · Σ r² )                                 [uses: C]
Parkinson          σ = √( 252/(4·ln2·n) · Σ ln(H/L)² )                   [uses: H,L]
Garman-Klass       σ = √( 252/n · Σ [ ½ln(H/L)² − (2ln2−1)·ln(C/O)² ] )  [uses: O,H,L,C]
Rogers-Satchell    σ = √( 252/n · Σ [ ln(H/C)ln(H/O) + ln(L/C)ln(L/O) ] )[uses: O,H,L,C]
Yang-Zhang         σ² = V_overnight + k·V_open-to-close + (1−k)·V_RS
                   k  = 0.34 / (1.34 + (n+1)/(n−1))     → ${num(e._k,4)} at n=${e._n}
EWMA               σ²_t = λ·σ²_t−1 + (1−λ)·r²_t−1
GARCH(1,1)         σ²_t = ω + α·r²_t−1 + β·σ²_t−1
GARCH term σ       σ̄²(H) = σ²_LR + (σ²_1 − σ²_LR)·(1−(α+β)^H) / (H(1−α−β))
standard error     se = σ / √(2n·efficiency)

d₁ = [ ln(F/K) + ½σ²T ] / (σ√T)              d₂ = d₁ − σ√T
call = e^(−rT)[ F·N(d₁) − K·N(d₂) ]          put = e^(−rT)[ K·N(−d₂) − F·N(−d₁) ]
Δ = e^(−qT)N(d₁)        Γ = e^(−qT)φ(d₁)/(Sσ√T)        ν = S·e^(−qT)φ(d₁)√T
Θ = −S·e^(−qT)φ(d₁)σ/(2√T) − rKe^(−rT)N(d₂) + qSe^(−qT)N(d₁)
ρ = KTe^(−rT)N(d₂)      vanna = −e^(−qT)φ(d₁)d₂/σ      volga = ν·d₁d₂/σ
identity:  Θ ≈ −½σ²S²Γ

smile (Gram-Charlier, Corrado-Su with the Brown-Robinson correction):
  C = C_BS + γ₁·Q₃ + γ₂·Q₄
  Q₃ = (1/3!)·S·σ√T·[ (2σ√T − d₁)φ(d₁) + σ²T·N(d₁) ]
  Q₄ = (1/4!)·S·σ√T·[ (d₁²−1−3σ√T(d₁−σ√T))φ(d₁) + σ³T^1.5·N(d₁) ]
  horizon aggregation:  γ₁(T) = skew/√n ,  γ₂(T) = excess kurtosis/n ,  n = 252·T</div>
    <div class="note ok"><b>Units, where people lose money.</b>
      Delta and gamma are per share — multiply by 100 for a contract. Vega and rho as printed here are already
      per point. Theta out of the raw formula is <b>per year</b>: divide by 365, then multiply by 100 for a
      contract. The page does this for you; your own spreadsheet will not.</div>
  </div>

  <div class="card">
    <h3>Where the smile on the surface tab comes from</h3>
    <p class="sub">This is the part most tools fake with a hand-tuned skew parameter. Here it is derived from the
      asset's own return distribution.</p>
    <p style="font-size:12.5px;color:var(--text-secondary);line-height:1.65">
      Black-Scholes says there is one volatility for ${ST.symbol}. The market says otherwise, and the reason is
      visible in your data: ${ST.symbol}'s daily returns have skewness <code>${num(d.skew,2)}</code> and excess
      kurtosis <code>${num(d.exKurt,1)}</code>, against the <code>0</code> and <code>0</code> that the lognormal
      assumption requires. Real returns have fat tails, so far-from-the-money options are genuinely worth more
      than a constant-σ model implies.</p>
    <p style="font-size:12.5px;color:var(--text-secondary);line-height:1.65;margin-top:9px">
      So the surface is built in three steps. <b>One:</b> aggregate those moments to each expiry — skewness
      shrinks as 1/√n and excess kurtosis as 1/n, because sums of independent draws converge toward normality.
      That alone produces the observed fact that smiles flatten as maturity lengthens. <b>Two:</b> price each
      strike with those moments included, via the Gram-Charlier expansion above. <b>Three:</b> invert each price
      back through Black-Scholes to get its implied volatility. The curvature you see is the model's own
      inconsistency made visible — using a different σ per strike contradicts its assumptions, and everyone does
      it anyway, because it describes prices accurately and is a universal language.</p>
    <div class="note warn"><b>Three honest limits.</b> The expansion is a local approximation: push skew or
      kurtosis scaling far above 1 and it will eventually produce prices that violate convexity, so the page
      clamps the effective moments. Historical moments are not risk-neutral moments — the market also prices
      supply and demand (institutions buy protection and sell upside), which no amount of historical measurement
      will reveal. And the single biggest absence here is a real option chain: this surface tells you what the
      asset's own history implies, not what anyone will trade with you.</div>
  </div>

  <div class="card">
    <h3>Three things to try, in order</h3>
    <ol style="font-size:12.5px;color:var(--text-secondary);line-height:1.7;padding-left:20px">
      <li style="margin-bottom:9px"><b>Switch the clock from calendar to trading days</b> with everything else
        fixed. The price moves. Nothing about the contract changed — you changed what you think a year is.
        Then add an event day with weight 5 and watch the vol-time clock reprice it again.</li>
      <li style="margin-bottom:9px"><b>Select all eight models at once on a metal ETF like SLV or GLD, then on
        BB.</b> On the metals the three range estimators collapse to roughly half of close-to-close; on BB they
        agree within a few points. The difference is the overnight share on the diagnostics tab
        (${pc(e._overnightShare,0)} here). Same formulas, opposite verdicts, and the asset decides which is right.</li>
      <li><b>Set the kurtosis multiplier to 0 and watch the smile go flat.</b> That is the Black-Scholes world.
        Then put it back to 1 and look at what ${num(d.exKurt,0)} excess kurtosis does to the wings. The whole
        smile is that one number, propagated.</li>
    </ol>
  </div>

  <div class="card">
    <h3>Where the data comes from</h3>
    <ul style="font-size:12.5px;color:var(--muted);line-height:1.7;padding-left:20px">
      <li><b>Daily OHLC, fetched server-side.</b> A scheduled GitHub Action pulls the watchlist in
        <code>vol/tickers.json</code> after each US close and commits it to the repo's <code>data</code> branch;
        the page reads it from there. No browser can call a market-data host directly — none of them send the
        CORS header that would allow it — which is why the fetch happens in CI rather than here.</li>
      <li><b>Any other symbol</b> resolves through this repo's own Cloudflare Worker when
        <code>WORKER_BASE</code> is set in <code>vol/config.js</code>, or you can paste OHLC straight in.</li>
      <li><b>There is no option chain.</b> Every implied volatility drawn on the surface is generated from
        historical moments, not quoted by anyone. The <b>Your IV</b> column on the desk is where real market
        implied volatility enters, and it is the only place it does.</li>
    </ul>
  </div>

  <div class="card">
    <h3>What this page cannot do</h3>
    <ul style="font-size:12.5px;color:var(--muted);line-height:1.7;padding-left:20px">
      <li><b>American exercise, discrete dividends and early assignment are not modelled.</b> European options on
        a continuous dividend yield only. For single stocks with a dividend inside the expiry, the put side is
        the one that will be wrong.</li>
      <li><b>GARCH(1,1) with Gaussian errors</b> — no leverage term, no fat-tailed innovations, no stochastic
        volatility. The next rungs are GJR-GARCH for asymmetry, and Heston for a surface that generates its own
        smile endogenously instead of having one bolted on.</li>
      <li><b>The smile is a local approximation.</b> A Gram-Charlier expansion is a polynomial correction to the
        normal density; far enough into the wings, polynomials bend the wrong way. The page detects that and
        says so rather than drawing a shape it cannot stand behind.</li>
      <li><b>Historical moments are not risk-neutral moments.</b> The market also prices supply and demand —
        institutions buy protection and sell upside — and no amount of measuring the past will reveal that.</li>
      <li><b>None of this is advice.</b> It is a measurement instrument, and every measurement on it has error bars.</li>
    </ul>
  </div>`;
}
/* ===========================================================================
   WIRING
   =========================================================================== */
function renderAll() {
  if (!ST.S) return;
  $("bandSub").textContent = `${ST.symbol} · ${ST.bars.length} bars to ${ST.bars[ST.bars.length - 1].d}`;
  renderModelList();
  const t = clockInfo();
  $("clockHint").innerHTML = `${t.calDays} calendar · ${t.tradingDays} trading · ${num(t.volDays, 1)} vol-days → <b>T = ${num(t.T, 4)}y</b>`;
  statusLine();
  if (ST.tab === "desk")    buildDesk(false);
  if (ST.tab === "price")   renderPrice();
  if (ST.tab === "surface") renderSurface();
  if (ST.tab === "vol")     renderVol();
  if (ST.tab === "diag")    renderDiag();
  if (ST.tab === "learn")   renderLearn();
}
function statusLine() {
  const e = ST.est, g = ST.garch;
  $("statusline").innerHTML = [
    `<span>data <b>${esc(ST.dataSource)}</b>${ST.meta?.via ? ` · ${esc(ST.meta.via)}` : ""}</span>`,
    `<span>window <b>${ST.win}d</b> · n=${e._n}</span>`,
    `<span>overnight <b>${pc(e._overnightShare, 0)}</b></span>`,
    g ? `<span>GARCH α+β <b>${num(g.persist, 3)}</b> · half-life <b>${num(g.halflife, 0)}d</b></span>` : "",
    `<span>models <b>${ST.selected.size}</b> of ${MODELS.length}</span>`,
    workerBase() ? `<span>live lookup <b>worker</b></span>`
      : tdKey() ? `<span>live lookup <b>Twelve Data</b></span>`
      : `<span>live lookup <b>off</b> — watchlist + paste only</span>`,
  ].filter(Boolean).join("");
}
function renderModelList() {
  const C = ctx(), ser = SER(), e = ST.est;
  $("modelList").innerHTML = MODELS.map(m => {
    const s = sigmaOf(m.id, C.td);
    const blind = m.kind === "range" && e._overnightShare > 0.35;
    return `<label class="chk${blind ? " dim" : ""}" title="${esc(m.blurb)}">
      <input type="checkbox" data-m="${esc(m.id)}" ${ST.selected.has(m.id) ? "checked" : ""}>
      <span class="sw" style="background:${ser[m.slot]}"></span>
      <span class="nm">${esc(m.id)}</span><span class="vv">${pc(s, 1)}</span></label>`;
  }).join("");
  $("modelList").querySelectorAll("input").forEach(i => i.onchange = () => {
    if (i.checked) ST.selected.add(i.dataset.m); else ST.selected.delete(i.dataset.m);
    if (!ST.selected.size) ST.selected.add("Close-to-close");
    renderAll();
  });
  const blind = MODELS.filter(m => m.kind === "range" && ST.selected.has(m.id)).length;
  $("gateHint").innerHTML = e._overnightShare > 0.35
    ? `<span style="color:var(--warn)">${pc(e._overnightShare, 0)} of variance arrives overnight — the three range
       estimators cannot see it and are dimmed.${blind ? ` You have ${blind} selected.` : ""}</span>`
    : `${pc(e._overnightShare, 0)} of variance is overnight; range estimators are reliable here.`;
}

/* ---------- loading a symbol ---------- */
async function setSymbol(sym, opts = {}) {
  sym = String(sym || "").toUpperCase().trim();
  if (!sym) return;
  const go = $("tickerGo");
  go.disabled = true; go.textContent = "…";
  try {
    const data = ST.custom.has(sym) ? { ...ST.custom.get(sym), via: "pasted" } : await loadSymbol(sym, ST.bases);
    data.group = ST.manifest.find(m => m.symbol === sym)?.group || data.group || "";
    const a = analyse(data, ST.win, +$("lam").value || DEFAULTS.lambda);
    ST.symbol = data.symbol; ST.meta = data; ST.bars = a.bars; ST.S = a.S;
    ST.est = a.est; ST.ewma = a.ewma; ST.garch = a.garch; ST.diag = a.diag; ST.cone = a.cone;

    const last = ST.bars[ST.bars.length - 1];
    $("spot").value = last.c.toFixed(last.c < 10 ? 3 : 2);
    $("spotSrc").textContent = `· last close ${last.d}`;
    $("dataHint").textContent = `${data.name || sym} · ${ST.bars.length} bars from ${ST.bars[0].d}${data.via ? ` · ${data.via}` : ""}`;
    if (!opts.keepContract) {
      const s = last.c;
      $("strike").value = (s > 400 ? Math.round(s / 25) * 25 : s > 100 ? Math.round(s / 10) * 10 : s > 25 ? Math.round(s / 5) * 5 : s > 5 ? Math.round(s) : +s.toFixed(1));
      const d = new Date(last.d + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 90);
      $("expiry").value = d.toISOString().slice(0, 10);
    }
    $("tickerIn").value = "";
    if (ST.tab === "desk") { switchTab("price"); } else renderAll();
  } catch (e) {
    $("dataHint").innerHTML = `<span class="err">${esc(e.message)}</span>`;
  } finally {
    go.disabled = false; go.textContent = "Load";
  }
}
function switchTab(v) {
  document.querySelectorAll(".tab").forEach(x => x.setAttribute("aria-selected", String(x.dataset.v === v)));
  document.querySelectorAll(".view").forEach(x => x.classList.toggle("on", x.id === "v-" + v));
  ST.tab = v; renderAll();
}

/* ---------- ticker box with suggestions ---------- */
function wireTickerBox() {
  const inp = $("tickerIn"), box = $("sugg");
  let sel = -1, items = [];
  const close = () => { box.classList.remove("on"); sel = -1; };
  const show = q => {
    q = q.toUpperCase();
    items = ST.manifest
      .filter(m => !q || m.symbol.startsWith(q) || m.name.toUpperCase().includes(q))
      .sort((a, b) => (a.symbol.startsWith(q) ? 0 : 1) - (b.symbol.startsWith(q) ? 0 : 1))
      .slice(0, 12);
    if (!items.length) { close(); return; }
    box.innerHTML = items.map((m, i) =>
      `<button type="button" data-i="${i}" class="${i === sel ? "sel" : ""}">
        <span class="sym">${esc(m.symbol)}</span><span class="nm">${esc(m.name)}</span><span class="gp">${esc(m.group)}</span></button>`).join("");
    box.querySelectorAll("button").forEach(b => b.onclick = () => { close(); setSymbol(items[+b.dataset.i].symbol); });
    box.classList.add("on");
  };
  inp.addEventListener("input", () => show(inp.value));
  inp.addEventListener("focus", () => show(inp.value));
  inp.addEventListener("blur", () => setTimeout(close, 150));
  inp.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      show(inp.value);
    } else if (e.key === "Enter") {
      e.preventDefault(); close();
      setSymbol(sel >= 0 && items[sel] ? items[sel].symbol : inp.value);
    } else if (e.key === "Escape") close();
  });
  $("tickerGo").onclick = () => { close(); setSymbol(inp.value); };
}

function bindSeg(id, key, after) {
  $(id).querySelectorAll("button").forEach(b => b.onclick = () => {
    $(id).querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", "false"));
    b.setAttribute("aria-pressed", "true");
    ST[key] = key === "isCall" ? b.dataset.v === "call" : b.dataset.v;
    if (after) after();
    renderAll();
  });
}

/* ---------- the data-source panel ---------- */
function srcStatus() {
  const el = $("srcStatus"); if (!el) return;
  const w = workerBase(), k = tdKey();
  if (w)      el.innerHTML = `<span style="color:var(--ok)">● Live via your worker.</span> Any ticker works.`;
  else if (k) el.innerHTML = `<span style="color:var(--ok)">● Live via Twelve Data.</span> Any ticker works.`;
  else        el.innerHTML = `<span style="color:var(--warn)">● Watchlist only.</span> ${ST.manifest.length} symbols,
                              updated nightly. Set up a source to look up anything.`;
  const b = $("srcBtn"); if (b) b.textContent = (w || k) ? "Change data source…" : "Set up live tickers…";
}
function openSource() {
  const m = $("pasteModal"), st = ST.settings;
  m.querySelector(".inner").innerHTML = `
    <h3 style="margin-bottom:5px">Live ticker lookup</h3>
    <p class="sub" style="font-size:12.5px;color:var(--muted);margin-bottom:13px">
      A browser cannot call a market-data host directly — none of them send the CORS header that would allow it.
      That is the only reason this page needs either of the two below. Pick <b>one</b>. It is saved in this
      browser only and never leaves it except to the service you choose.
      Without either, the ${ST.manifest.length}-symbol watchlist still works.</p>

    <div style="border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:11px">
      <b style="font-size:13px">Option A — a free Twelve Data key</b>
      <p class="hint" style="margin:5px 0 9px">Quickest. Sign up, copy the key, paste it here. Their free tier
        allows 8 calls a minute and 800 a day, which is far more than this page uses. It sends CORS, so the
        request goes straight from your browser.
        <a href="https://twelvedata.com/pricing" target="_blank" rel="noopener noreferrer">Get a free key →</a></p>
      <input type="text" id="tdIn" placeholder="paste the API key" value="${esc(st.tdKey)}"
        style="width:100%;padding:7px 9px;border:1px solid var(--line);border-radius:6px;background:var(--panel-2);font-family:var(--font-data);font-size:12px">
    </div>

    <div style="border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:11px">
      <b style="font-size:13px">Option B — this repo's own Cloudflare worker</b>
      <p class="hint" style="margin:5px 0 9px">No third-party key and no rate limit worth worrying about, because
        it is yours. Add <code>CLOUDFLARE_API_TOKEN</code> and <code>CLOUDFLARE_ACCOUNT_ID</code> as repository
        secrets, run the “Deploy watcher” workflow, then paste the <code>*.workers.dev</code> address here.</p>
      <input type="text" id="wbIn" placeholder="https://perp-spread-watch.<subdomain>.workers.dev" value="${esc(st.workerBase)}"
        style="width:100%;padding:7px 9px;border:1px solid var(--line);border-radius:6px;background:var(--panel-2);font-family:var(--font-data);font-size:12px">
    </div>

    <div id="srcTest" style="font-size:12.5px;min-height:20px;margin-bottom:9px"></div>
    <div style="display:flex;gap:8px">
      <button class="btn" id="srcSave" type="button">Test &amp; save</button>
      <button class="btn ghost" id="srcClear" type="button">Clear</button>
      <button class="btn ghost" id="srcCancel" type="button">Cancel</button>
    </div>`;
  m.classList.add("on");
  const out = $("srcTest");
  $("srcCancel").onclick = () => m.classList.remove("on");
  $("srcClear").onclick = () => { saveSettings({ workerBase: "", tdKey: "" }); m.classList.remove("on"); srcStatus(); statusLine(); };
  $("srcSave").onclick = async () => {
    const next = { workerBase: $("wbIn").value.trim().replace(/\/$/, ""), tdKey: $("tdIn").value.trim() };
    if (!next.workerBase && !next.tdKey) { out.innerHTML = `<span class="err">Fill in one of the two.</span>`; return; }
    const prev = ST.settings;
    ST.settings = next;
    out.innerHTML = `<span class="loading" style="padding:0"><span class="spin"></span>Checking with a real lookup…</span>`;
    // PLTR is not in the watchlist, so a success here proves live lookup actually works
    try {
      const probe = next.workerBase ? await fromWorker("PLTR") : await fromTwelveData("PLTR");
      saveSettings(next);
      out.innerHTML = `<span style="color:var(--ok)">Works — ${probe.rows.length} bars for PLTR
        to ${esc(probe.rows[probe.rows.length - 1][0])}. Saved.</span>`;
      srcStatus(); statusLine();
      setTimeout(() => m.classList.remove("on"), 1100);
    } catch (e) {
      ST.settings = prev;
      out.innerHTML = `<span class="err">${esc(e.message)}</span>`;
    }
  };
}

async function init() {
  ST.settings = loadSettings();
  // defaults into the form before anything renders
  $("rate").value = DEFAULTS.rate; $("divy").value = DEFAULTS.divYield;
  $("win").value = DEFAULTS.window; $("lam").value = DEFAULTS.lambda;

  bindSeg("cpSeg", "isCall");
  bindSeg("clockSeg", "clock", () => { $("eventField").style.display = ST.clock === "voltime" ? "block" : "none"; });
  document.querySelectorAll(".tab").forEach(t => t.onclick = () => switchTab(t.dataset.v));

  ["spot", "strike", "rate", "divy", "mktpx", "expiry", "events", "evW", "wkW", "skewS", "kurtS"]
    .forEach(id => $(id).addEventListener("input", renderAll));
  ["win", "lam"].forEach(id => $(id).addEventListener("change", () => {
    ST.win = clamp(+$("win").value || DEFAULTS.window, 5, 2000);
    if (ST.meta) { const a = analyse(ST.meta, ST.win, +$("lam").value || DEFAULTS.lambda);
      ST.est = a.est; ST.ewma = a.ewma; ST.garch = a.garch; ST.diag = a.diag; ST.cone = a.cone; }
    renderAll();
  }));
  $("blend").addEventListener("input", renderAll);

  $("themeBtn").onclick = () => {
    const light = document.documentElement.getAttribute("data-theme") === "light";
    document.documentElement.setAttribute("data-theme", light ? "dark" : "light");
    $("themeBtn").textContent = light ? "Light" : "Dark";
    renderAll();
  };
  $("surfResetBtn").onclick = () => { surfView.az = -0.62; surfView.el = 0.52; surfView.zoom = 1; renderSurface(); };
  $("surfAxisBtn").onclick = () => {
    surfView.byStrike = !surfView.byStrike;
    $("surfAxisBtn").setAttribute("aria-pressed", String(surfView.byStrike));
    $("surfAxisBtn").textContent = "Strike axis: " + (surfView.byStrike ? "price" : "moneyness");
    renderSurface();
  };
  $("surfWireBtn").onclick = () => {
    surfView.wire = !surfView.wire;
    $("surfWireBtn").setAttribute("aria-pressed", String(surfView.wire));
    renderSurface();
  };
  attachSurfaceInteraction($("surfCv"), $("surfTip"), () => drawSurface($("surfCv"), $("surfTip"), ST.surfGrid, ST.surfGrid));

  // paste-your-own-data dialog
  const pm = $("pasteModal"), pmHTML = pm.querySelector(".inner").innerHTML;
  $("srcBtn").onclick = openSource;
  $("pasteBtn").onclick = () => { pm.querySelector(".inner").innerHTML = pmHTML; pm.classList.add("on"); wirePaste(); };
  function wirePaste() {
    $("pasteCancel").onclick = () => pm.classList.remove("on");
    $("pasteOk").onclick = () => {
      const name = ($("pasteTicker").value || "CUSTOM").toUpperCase().slice(0, 12).replace(/[^A-Z0-9.^=-]/g, "");
      const rows = parseCSV($("pasteArea").value);
      if (rows.length < 60) { $("pasteErr").textContent = `Only ${rows.length} valid rows parsed — at least 60 are needed. Expected Date,Open,High,Low,Close per line.`; return; }
      ST.custom.set(name, { symbol: name, name: name + " (pasted)", rows, updated: new Date().toISOString() });
      pm.classList.remove("on");
      setSymbol(name);
    };
  }

  let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(renderAll, 170); });

  // ---- data
  const found = await loadManifest();
  if (!found) {
    document.querySelector(".main").insertAdjacentHTML("afterbegin",
      `<div class="card" style="margin:16px"><h3>No data reachable</h3>
       <p class="sub">Neither the nightly data branch nor the seed in <code>vol/data/</code> could be loaded.
       Run the “Vol data” workflow, or paste OHLC from the sidebar to work offline.</p></div>`);
    return;
  }
  ST.manifest = found.manifest.symbols;
  ST.bases = found.label === "nightly"
    ? [[DATA_BRANCH_BASE, "nightly"], [SEED_BASE, "seed"]]
    : [[SEED_BASE, "seed"]];
  wireTickerBox();
  srcStatus();

  // expose state for debugging and for anything else on the page; read-only by convention
  window.__VOL = { ST, ENG, setSymbol, analyse, loadSymbol };

  const start = new URLSearchParams(location.search).get("symbol")
    || (ST.manifest.find(m => m.symbol === "SPY") ? "SPY" : ST.manifest[0].symbol);
  await setSymbol(start);
  switchTab("desk");
}
init().catch(e => {
  console.error("init failed", e);
  document.querySelector(".main").insertAdjacentHTML("afterbegin",
    `<div class="card" style="margin:16px"><h3>Could not start</h3><p class="sub">${esc(e.message)}</p></div>`);
});
