'use strict';
// Cost simulator: replays Claude Code transcripts and prices ping/compact policies per idle gap.
// loadEvents(files) -> buildGaps(loaded, from, to, prices) -> run(sim, prices, P, opts) / optimize(sim, prices, opts).
// P = {E, pe, H1, p1, H2, p2, K, M}: thresholds in tokens (0 = tier off). Method: docs/backtest-2026-11-18.md.
const fs = require('fs'), path = require('path');
const { usageOf, isRealPrompt, isPing, MARKER, textOf } = require('./transcripts');
const { priceFor, autoLimit } = require('./pricing');
const M6 = 1e6, MIN = 6e4;
const fam = m => /opus/.test(m) ? 'opus' : /fable|mythos/.test(m) ? 'fable' : 'sonnet';

function listFiles(root) {
  const out = [];
  for (const d of fs.readdirSync(root)) { const dir = path.join(root, d); if (fs.statSync(dir).isDirectory()) for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) out.push(path.join(dir, f)); }
  return out;
}

function loadEvents(files) {
  const agg = new Map(), uuidFiles = new Map(), sessions = [];
  let dropped = 0;
  for (const f of files) {
    const rows = [];
    let sdk = false;
    try { for (const l of fs.readFileSync(f, 'utf8').split('\n')) { if (!l) continue; try { const e = JSON.parse(l); if (e.entrypoint === 'sdk-cli') { sdk = true; break; } rows.push(e); } catch {} } } catch { continue; }
    if (sdk) { dropped++; continue; }
    const ev = [];
    for (const e of rows) {
      const ts = Date.parse(e.timestamp), m = e.message;
      if (e.type === 'assistant' && m && m.usage && m.model !== '<synthetic>') {
        const u = usageOf(m.usage), id = m.id || e.uuid;
        let a = agg.get(id);
        if (!a) agg.set(id, a = { model: m.model, ts, in: 0, out: 0, w5m: 0, w1h: 0, read: 0, ping: false, file: f });
        for (const k of ['in', 'out', 'w5m', 'w1h', 'read']) a[k] = Math.max(a[k], u[k]);
        // end-of-answer marker: 'skip' (no ping needed) / 'keep' (keep warm), last one wins
        const mk = e.isSidechain ? null : [...textOf(e).matchAll(MARKER)].pop();
        if (!e.isSidechain) ev.push({ k: 'a', ts, id, uuid: e.uuid, model: m.model, mk: mk ? (/keep/i.test(mk[1]) ? 'keep' : 'skip') : null });
      } else if (e.isSidechain) continue;
      else if (isPing(e)) ev.push({ k: 'p', ts });
      else if (e.type === 'user') {
        if (e.isMeta || e.isCompactSummary) continue;
        const c = m && m.content, tx = typeof c === 'string' ? c : (c || []).filter(b => b && b.type === 'text').map(b => b.text).join(' ');
        ev.push({ k: 'u', ts, uuid: e.uuid, real: isRealPrompt(e) && !tx.trimStart().startsWith('[Request interrupted') });
      } else if (e.type === 'system' && e.subtype === 'compact_boundary') {
        const cm = e.compactMetadata || {}; ev.push({ k: 'c', ts, pre: cm.preTokens || 0, post: cm.postTokens || 0 });
      }
    }
    for (const x of ev) if (x.k === 'a') uuidFiles.set(x.uuid, (uuidFiles.get(x.uuid) || 0) + 1);
    sessions.push({ f, ev });
  }
  // ping replies = first main assistant after a ping
  for (const s of sessions) s.ev.forEach((x, i) => { if (x.k === 'p') { const r = s.ev.slice(i + 1).find(y => y.k === 'a'); if (r) agg.get(r.id).ping = true; } });
  return { agg, uuidFiles, sessions, dropped, files: files.length };
}

const dollars = (a, p) => (a.in * p.in + a.out * p.out + a.w5m * p.w5m + a.w1h * p.w1h + a.read * p.read) / M6;

function buildGaps(loaded, fromMs, toMs, prices) {
  const { agg, uuidFiles, sessions } = loaded, inWin = t => t >= fromMs && t <= toMs, pr = m => priceFor(m, prices);
  let obs = 0, pingObs = 0, pingN = 0, w1hExtra = 0, nResp = 0;
  for (const a of agg.values()) if (inWin(a.ts)) {
    const d = dollars(a, pr(a.model)); obs += d; nResp++;
    if (a.ping) { pingObs += d; pingN++; } else { const p = pr(a.model); w1hExtra += a.w5m * (p.w1h - p.w5m) / M6; }
  }
  const postMed = (() => { const v = sessions.flatMap(s => s.ev.filter(x => x.k === 'c' && x.post).map(x => x.post)).sort((a, b) => a - b); return v[v.length >> 1] || 15000; })();
  const seenPrompt = new Set(), gaps = [];
  for (const s of sessions) {
    let last = null, ctx = 0, model = null, req = 0, pend = null, inPing = false, idle = null, lastUuid = null, mk = null, lp = null;   // lp = last typed prompt
    const comps = [], seen = new Set(), sg = [], ctxAt = [];   // ctxAt[req] = context of that request
    for (const x of s.ev) {
      if (x.k === 'p') { inPing = true; continue; }
      if (x.k === 'a') {
        if (inPing) { inPing = false; continue; }
        const a = agg.get(x.id);
        if (pend) { pend.obsCold = !pend.idle && a.read < 0.5 * pend.Cobs; pend = null; }
        if (!seen.has(x.id)) { seen.add(x.id); req++; }
        last = x.ts; ctx = a.in + a.read + a.w5m + a.w1h; ctxAt[req] = ctx; model = x.model; lastUuid = x.uuid; idle = null; if (x.mk) mk = x.mk; continue;
      }
      if (x.k === 'c') {
        if (last != null && x.ts - last >= 3.5 * MIN) idle = { pre: x.pre, post: x.post }; else comps.push(req);
        ctx = x.post; continue;
      }
      if (x.real) {
        if (last != null && !seenPrompt.has(x.uuid)) {
          const g = { ts: x.ts, g: Math.max(0, (x.ts - last) / MIN), Cobs: idle ? idle.pre : ctx, model, req, idle, sess: s, final: false, mk, since: lp == null ? 0 : (last - lp) / MIN };
          sg.push(g); pend = g; seenPrompt.add(x.uuid);
        }
        idle = null; mk = null; lp = x.ts;
      } else { mk = null; if (last != null) last = x.ts; }   // tool_result / interrupt: request-like activity; a marker before it was not final
    }
    if (last != null && ctx > 0 && uuidFiles.get(lastUuid) === 1 && inWin(last)) sg.push({ ts: last, g: Infinity, Cobs: idle ? idle.pre : ctx, model, req, idle, sess: s, final: true, mk, since: lp == null ? 0 : (last - lp) / MIN });
    // C0 = context with observed idle compactions undone; nAfter = requests until the next observed compaction
    let red = 0, exp = 0;
    for (const g of sg) {
      g.next = comps.find(c => c >= g.req) ?? req + 1;
      g.nAfter = Math.max(0, g.next - g.req - 1);
      // a compaction's credit also stops where the uncompacted context would have hit Claude Code's own auto-compact
      const lim = autoLimit(g.ts), rem = g.Cobs - Math.min(postMed, g.Cobs * 0.5);
      if (lim < Infinity) for (let i = g.req + 1; i < g.next; i++) if ((ctxAt[i] || 0) + rem >= lim) { g.nAfter = i - g.req - 1; break; }
      if (g.req >= exp) red = 0;
      g.C0 = g.Cobs + red;
      g.obsRed = g.idle ? g.idle.pre - g.idle.post : 0;
      if (g.idle) { red += g.obsRed; exp = g.next; }
      g.obsCold = !!g.obsCold;
    }
    gaps.push(...sg.filter(g => inWin(g.ts)));
  }
  const bySess = new Map();
  for (const g of gaps) { g.p = pr(g.model); if (!bySess.has(g.sess)) bySess.set(g.sess, []); bySess.get(g.sess).push(g); }
  const unlogged = gaps.filter(g => g.idle).reduce((t, g) => t + (g.idle.pre * g.p.read + g.idle.post * g.p.out) / M6, 0);
  return { gaps, bySess: [...bySess.values()], base: obs + unlogged - pingObs, obs, pingObs, pingN, nResp, unlogged, w1hExtra, postMed, prices };
}

const NONE = { E: 0, pe: 0, H1: 0, p1: 0, H2: 0, p2: 0, K: 0, M: 0 };
// opts: {carry (default true), marker (ideal marker: no pings/compacts on final open gaps), markers (default true: honor the observed
// "no ping needed" end-of-answer lines like the extension does: no ping, no compact), ttl1h (1h cache TTL), list (R.skips = gaps
// skipped by a marker), away (minutes without PC input after which pings stop and a hybrid compacts at once; 0 = off)}
// R.br = savings vs no Token Saver split into imm (auto-compact immediate), cle (Cache Life Extender), comp (auto-compact compounded:
// carry-over + smaller later contexts, the remainder so imm + cle + comp = R.saved); mk = what the marker skips avoided vs the rules.
function run(sim, prices, P, opts) {
  P = P || NONE; opts = opts || {};
  const { postMed, base, w1hExtra } = sim, W = opts.ttl1h ? 'w1h' : 'w5m', T = opts.ttl1h ? 60 : 5, cap = P.M || Infinity;
  const R = { usd: base + (opts.ttl1h ? w1hExtra : 0), pings: 0, compacts: 0, wasted: 0, fam: {}, br: { imm: 0, cle: 0, comp: 0, mk: 0 }, nSkip: 0, nKeep: 0 };
  let none = R.usd;
  if (opts.list) R.skips = [];
  for (const sgs of sim.bySess) {
    let red = 0, exp = 0;
    for (const g of sgs) {
      if (g.req >= exp) red = 0;
      const p = prices === sim.prices ? g.p : priceFor(g.model, prices), C = Math.max(0, g.C0 - red), post = Math.min(postMed, C * 0.5), rd = C * p.read / M6;
      // cost of a gap with context Cc under an action: extra (pings + compact call), ret (return request), sav (carry-over vs observed)
      const cost = (pings, comp, Cc) => {
        const r = Cc * p.read / M6, o = { extra: pings * r + comp * (r + post * p.out / M6), ret: 0, sav: 0 };
        if (!g.final) {
          o.ret = comp ? post * p[W] / M6 : g.g <= (pings ? 4 * pings + T : T) ? r : Cc * p[W] / M6;
          o.sav = opts.carry === false ? 0 : (g.obsRed - (comp ? Cc - post : 0)) * g.nAfter * p.read / M6;
        }
        o.all = o.extra + o.ret + o.sav;
        return o;
      };
      const n = Math.max(0, Math.ceil(Math.min(g.g, 1e6) / 4) - 1);   // ping slots (every 4 min) before the user returns
      // pings before the away check fires (ping k at 4k min). shortcut: PC idle = time since the last typed prompt (upper bound,
      // other PC input is unknown); calibrate from the idleMin logged with each ping once there is data
      const aw = opts.away ? Math.max(0, Math.ceil((opts.away - (g.since || 0)) / 4) - 1) : Infinity;
      let pings = 0, comp = 0, tierName = null;
      if (!(opts.marker && g.final)) {
        const tier = (k, nm) => { pings = Math.min(P[k], cap, n, aw); comp = g.g > 4 * (Math.min(P[k], aw) + 1) ? 1 : 0; tierName = nm; };
        if (P.K && C >= P.K) { comp = g.g > 4 ? 1 : 0; tierName = 'compact'; }
        else if (P.H2 && C >= P.H2) tier('p2', 'hybrid 2');
        else if (P.H1 && C >= P.H1) tier('p1', 'hybrid');
        else if (P.E && C >= P.E && P.pe) { pings = Math.min(P.pe, cap, n, aw); tierName = 'extend'; }
      }
      if (g.mk === 'keep') R.nKeep++;
      if (g.mk === 'skip' && opts.markers !== false) {
        R.nSkip++;
        if (tierName) {   // session finished: no ping, no auto-compact in any tier
          const v = cost(pings, comp, C).all - cost(0, 0, C).all, vc = cost(pings, comp, C).sav - cost(0, 0, C).sav;
          R.br.mk += v;
          if (opts.list) R.skips.push({ ts: g.ts, f: g.sess.f, ctx: C, tier: tierName, gap: g.final ? null : g.g, value: v, comp: vc });
          pings = 0; comp = 0;
        }
      }
      const obsRet = g.final ? 0 : g.idle ? g.idle.post * p[W] / M6 : g.obsCold ? g.Cobs * p[W] / M6 : g.Cobs * p.read / M6;
      const x = cost(pings, comp, C), d = x.all - obsRet, idleRet = cost(0, 0, C).ret;
      none += cost(0, 0, g.C0).all - obsRet;
      if (comp) { R.br.imm += idleRet - (rd + post * p.out / M6) - x.ret; R.br.cle -= pings * rd; red += C - post; exp = g.next; }
      else if (pings) R.br.cle += idleRet - x.extra - x.ret;
      R.usd += d; R.pings += pings; R.compacts += comp;
      if (g.final) R.wasted += x.extra;
      const f = fam(g.model); R.fam[f] = (R.fam[f] || 0) + d;
    }
  }
  R.saved = none - R.usd;
  R.br.comp = R.saved - R.br.imm - R.br.cle;
  return R;
}

// ---- optimizer: coordinate descent on a 10k grid (single and double steps, joint tier shifts, Hybrid 2 toggle)
// from opts.start, opts.current and 40 seeded random starts (half with Hybrid 2 on) ----
const LO = 20e3, HI = 300e3, STEP = 10e3, PMAX = 8;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), snap = v => clamp(Math.round(v / STEP) * STEP, LO, HI);
const valid = P => P.E >= LO && P.E < P.H1 && (P.H2 ? P.H1 < P.H2 && P.H2 < P.K : P.H1 < P.K) && P.K <= HI &&
  [P.pe, P.p1, P.H2 ? P.p2 : 0].every(n => n >= 0 && n <= PMAX);
function fix(s, Mx) {   // coerce a user config into a valid grid point
  s = s || {};
  const E = clamp(snap(s.E || 40e3), LO, HI - 3 * STEP), H1 = clamp(snap(s.H1 || E + 40e3), E + STEP, HI - STEP), K = clamp(snap(s.K || 200e3), H1 + STEP, HI);
  const n = (v, d) => clamp(Math.round(v ?? d), 0, PMAX);
  const P = { E, pe: n(s.pe, 3), H1, p1: n(s.p1, 1), H2: s.H2 && s.H2 > H1 && s.H2 < K ? snap(s.H2) : 0, p2: n(s.p2, 1), K, M: Mx };
  return valid(P) ? P : { E: 40e3, pe: 3, H1: 80e3, p1: 1, H2: 0, p2: 1, K: 150e3, M: Mx };
}
function optimize(sim, prices, opts) {
  opts = opts || {};
  const t0 = Date.now(), Mx = opts.M || 8, ro = { carry: opts.carry, marker: opts.marker, markers: opts.markers, ttl1h: opts.ttl1h, away: opts.away };
  let evals = 0, best = null, seed = 12345;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const memo = new Map();
  const ev = P => { const k = [P.E, P.pe, P.H1, P.p1, P.H2, P.H2 ? P.p2 : 0, P.K].join(); let r = memo.get(k); if (!r) { evals++; memo.set(k, r = run(sim, prices, P, ro)); } return r; };
  const neighbors = P => {
    const out = [];
    for (const k of ['E', 'H1', 'K', 'H2']) if (k !== 'H2' || P.H2) for (const d of [-2 * STEP, -STEP, STEP, 2 * STEP]) out.push({ ...P, [k]: P[k] + d });
    for (const k of ['pe', 'p1', 'p2']) if (k !== 'p2' || P.H2) for (const d of [-1, 1]) out.push({ ...P, [k]: P[k] + d });
    for (const d of [-STEP, STEP]) {   // joint shifts keep tier widths: plateaus where one threshold alone does not move the cost
      out.push({ ...P, H1: P.H1 + d, H2: P.H2 && P.H2 + d, K: P.K + d });
      out.push({ ...P, E: P.E + d, H1: P.H1 + d });
    }
    if (P.H2) out.push({ ...P, H2: 0 });
    else for (const f of [1 / 3, 1 / 2, 2 / 3]) out.push({ ...P, H2: snap(P.H1 + (P.K - P.H1) * f) });
    return out.filter(valid);
  };
  const descend = P0 => {
    let P = P0, r = ev(P);
    for (;;) {
      let bp = null, br = r;
      for (const q of neighbors(P)) { const x = ev(q); if (x.usd < br.usd - 1e-9) { bp = q; br = x; } }
      if (!bp) break;
      P = bp; r = br;
    }
    if (!best || r.usd < best.usd) best = { P, ...r };
  };
  descend(fix(opts.start, Mx));
  if (opts.current) descend(fix(opts.current, Mx));
  for (let i = 0; i < 40; i++) {
    const h2 = i % 2, E = ri(2, 12) * STEP, H1 = ri(E / STEP + 1, 25) * STEP, K = ri(H1 / STEP + 1 + h2, 30) * STEP;
    descend(fix({ E, pe: ri(0, PMAX), H1, p1: ri(0, PMAX), K, H2: h2 ? ri(H1 / STEP + 1, K / STEP - 1) * STEP : 0, p2: ri(0, PMAX) }, Mx));
  }
  if (best.P.H2 && ev({ ...best.P, H2: 0 }).usd <= best.usd + 1e-9) best = { P: { ...best.P, H2: 0 }, ...ev({ ...best.P, H2: 0 }) };   // a tier that changes nothing is noise
  const { fam: _f, ...rest } = best;
  return { ...rest, evals, ms: Date.now() - t0 };
}

module.exports = { loadEvents, buildGaps, run, optimize, listFiles, NONE };
