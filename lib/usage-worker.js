'use strict';
// Worker thread: scans ~/.claude/projects/*/*.jsonl and posts daily usage buckets
// {d, model, project, sid, in, out, w5m, w1h, read, n} plus session titles.
// Keeps per-file offsets in memory so later scans only read appended bytes.
// shortcut: state is not persisted, so the first scan after a VS Code start re-reads everything (~200 MB here, a few seconds); persist offsets if it gets slow.
const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');
const { usageOf, isRealPrompt, isPing, MARKER, textOf } = require('./transcripts');

const root = workerData.root;
const files = new Map(); // path -> {offset, rest, ids: Map, cwd, sid}
const buckets = new Map(); // key -> bucket
const sessions = {};       // sid -> {title, first, project, last, coding}

const pad = n => String(n).padStart(2, '0');
const dayOf = ts => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function entry(f, e) {
  if (e.cwd) f.cwd = e.cwd;
  if (e.sessionId) f.sid = f.sid || e.sessionId;
  const sid = f.sid || path.basename(f.path, '.jsonl');
  const s = sessions[sid] = sessions[sid] || { title: null, first: null, project: null, last: 0 };
  if (f.cwd) s.project = path.basename(f.cwd);
  if (e.type === 'ai-title' && e.aiTitle && !s.custom) s.title = e.aiTitle;
  if (e.type === 'custom-title' && e.customTitle) s.title = s.custom = e.customTitle;
  if (e.type === 'user' && !e.isSidechain && !s.first && isRealPrompt(e)) {
    const c = e.message.content;
    s.first = (typeof c === 'string' ? c : (c.find(b => b.type === 'text' && !b.text.trimStart().startsWith('<')) || {}).text || '').slice(0, 160);
  }
  // coding session = Claude edited files (Ponytail savings only count these)
  if (e.type === 'assistant' && !s.coding && e.message && Array.isArray(e.message.content) && e.message.content.some(b => b && b.type === 'tool_use' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name))) s.coding = true;
  // last end-of-answer marker (Sessions "Ended" column when Token Saver logged nothing); ping replies do not count
  if (!e.isSidechain && e.type === 'user') { if (isPing(e)) f.inPing = true; else if (isRealPrompt(e)) f.inPing = false; }
  if (!e.isSidechain && e.type === 'assistant' && !f.inPing && textOf(e).trim()) { const mk = [...textOf(e).matchAll(MARKER)].pop(); s.mk = mk ? (/keep/i.test(mk[1]) ? 'keep' : 'skip') : null; }
  if (e.type !== 'assistant' || !e.message || !e.message.usage || !e.timestamp) return;
  const m = e.message;
  if (m.model === '<synthetic>') return;
  const u = usageOf(m.usage), ts = Date.parse(e.timestamp);
  s.last = Math.max(s.last, ts);
  if (!e.isSidechain) s.ctx = u.in + u.w5m + u.w1h + u.read;
  const id = m.id || e.requestId || e.uuid, prev = f.ids.get(id);
  const model = m.model || 'unknown', project = s.project || '?';
  const key = `${dayOf(ts)}|${model}|${project}|${sid}`;
  const b = buckets.get(key) || { d: dayOf(ts), model, project, sid, in: 0, out: 0, w5m: 0, w1h: 0, read: 0, n: 0 };
  if (!prev) b.n++;
  const kept = {};
  for (const k of Object.keys(u)) {
    const d = u[k] - (prev ? prev[k] : 0);
    if (d > 0) b[k] += d;
    kept[k] = Math.max(u[k], prev ? prev[k] : 0);
  }
  f.ids.set(id, kept);
  buckets.set(key, b);
}

function scanFile(p) {
  let st;
  try { st = fs.statSync(p); } catch { return; }
  let f = files.get(p);
  if (!f || st.size < f.offset) { f = { path: p, offset: 0, rest: '', ids: new Map(), cwd: null, sid: null }; files.set(p, f); }
  if (st.size === f.offset) return;
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(st.size - f.offset);
    fs.readSync(fd, buf, 0, buf.length, f.offset);
    f.offset = st.size;
    const lines = (f.rest + buf.toString('utf8')).split('\n');
    f.rest = lines.pop();
    for (const line of lines) {
      if (!line.includes('"type"')) continue;
      try { entry(f, JSON.parse(line)); } catch { /* partial or foreign line */ }
    }
  } finally { fs.closeSync(fd); }
}

function scan() {
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { /* no projects yet */ }
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const n of names) if (n.endsWith('.jsonl')) scanFile(path.join(root, d, n));
  }
  parentPort.postMessage({ buckets: [...buckets.values()], sessions });
}

// Cost simulator: loaded events cached 10 min (price-independent); gaps rebuilt per request.
let simCache = null;
const S = require('./simulate');
function loaded() {
  const now = Date.now();
  if (!simCache || now - simCache.at > 10 * 60 * 1000) simCache = { at: now, loaded: S.loadEvents(S.listFiles(root)) };
  return simCache.loaded;
}
function simulate(q) {
  const t = new Date(), days = q.days || 0, prices = q.prices || {};
  // calendar days like the dashboard's "Last 30 days": from local midnight (days - 1) days ago
  const sim = S.buildGaps(loaded(), days ? new Date(t.getFullYear(), t.getMonth(), t.getDate() - days + 1).getTime() : 0, Infinity, prices);
  const o = { carry: q.carry !== false, markers: q.markers !== false, away: q.away || 0 };
  const cut = r => r && { usd: r.usd, pings: r.pings, compacts: r.compacts, wasted: r.wasted, saved: r.saved, br: r.br, nSkip: r.nSkip, nKeep: r.nKeep };
  return {
    days, gaps: sim.gaps.length, none: cut(S.run(sim, prices, S.NONE, o)),
    current: q.current ? cut(S.run(sim, prices, q.current, { ...o, away: q.curAway || 0 })) : null,
    scenario: cut(S.run(sim, prices, q.P, o)),
    best: q.optimize ? S.optimize(sim, prices, { start: q.P, current: q.current, M: q.P && q.P.M, ...o }) : null,
  };
}
// Gaps the "no ping needed" line skipped, each valued with the settings in force on its date (settings history; before the first
// entry: the oldest logged settings, else the current ones), so today's thresholds are not applied retroactively; sid = transcript file name.
function markerGaps(q) {
  const sim = S.buildGaps(loaded(), 0, Infinity, q.prices || {});
  const eras = (q.history || []).filter(h => h.P).map(h => ({ from: Date.parse(h.ts), P: h.P, away: h.away }));
  if (!eras.length) eras.push({ from: 0, P: q.P, away: q.away });
  eras[0].from = 0;
  let keep = 0;
  const skips = [];
  eras.forEach((e, i) => {
    const to = i + 1 < eras.length ? eras[i + 1].from : Infinity, r = S.run(sim, q.prices || {}, e.P, { list: true, away: e.away || 0 });
    if (i === eras.length - 1) keep = r.nKeep;
    for (const x of r.skips) if (x.ts >= e.from && x.ts < to) skips.push({ ts: new Date(x.ts).toISOString(), sid: path.basename(x.f, '.jsonl'), ctx: x.ctx, tier: x.tier, gap: x.gap, value: x.value, comp: x.comp });
  });
  return { keep, skips };
}

parentPort.on('message', m => {
  if (m === 'scan') scan();
  else if (m && m.compactions) parentPort.postMessage({ compactions: require('./compactions').load(m.compactions) });
  else if (m && m.simulate) {
    let r;
    try { r = simulate(m.simulate); } catch (err) { r = { error: String(err && err.message || err) }; }
    parentPort.postMessage({ simulate: r });
  } else if (m && m.markers) {
    let r;
    try { r = markerGaps(m.markers); } catch (err) { r = { error: String(err && err.message || err) }; }
    parentPort.postMessage({ markers: r });
  }
});
