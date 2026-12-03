'use strict';
// Port of facts() from ~/.claude/hooks/idle-compact-dashboard.py: what each session transcript says about a compaction.
// gap = seconds from the last request before it to the next prompt after it (cache expired if > 300);
// nw / nr = later requests (after the first, up to the next compaction) that were cache writes / reads: each would have carried the removed tokens.
const fs = require('fs');
const { isRealPrompt } = require('./transcripts');
const { autoLimit } = require('./pricing');

function events(path) {
  const ev = [], seen = new Set();
  let text;
  try { text = fs.readFileSync(path, 'utf8'); } catch { return ev; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const ts = e.timestamp;
    if (e.subtype === 'compact_boundary') ev.push(['b', ts, 0, 0]);
    else if (e.isSidechain) continue;
    else if (e.type === 'assistant') {
      const m = e.message || {}, u = m.usage;
      if (u && !seen.has(m.id)) { seen.add(m.id); ev.push(['a', ts, u.cache_creation_input_tokens || 0, u.cache_read_input_tokens || 0]); }
    } else if (e.type === 'user' && isRealPrompt(e)) ev.push(['u', ts, 0, 0]);
  }
  return ev;
}

function facts(rec, ev) {
  const out = { gap: null, nw: 0, nr: 0 };
  const idx = ev.findIndex(x => x[0] === 'b' && x[1] === rec.boundary_ts);
  if (idx < 0) return out;
  const before = ev.slice(0, idx).filter(x => x[0] === 'a' && x[1]);
  const nxt = ev.slice(idx + 1).find(x => x[0] === 'u' && x[1]);
  if (before.length && nxt) out.gap = Math.round((Date.parse(nxt[1]) - Date.parse(before[before.length - 1][1])) / 1e3);
  // stop at the next compaction: it removes those tokens anyway (counting past it double-counted the credit)
  const rest = ev.slice(idx + 1), nb = rest.findIndex(x => x[0] === 'b');
  let after = (nb < 0 ? rest : rest.slice(0, nb)).filter(x => x[0] === 'a').slice(1);
  // ... and at the request where the uncompacted context would have hit Claude Code's own auto-compact
  const lim = autoLimit(rec.boundary_ts || rec.ts), removed = (rec.pre || 0) - (rec.post || 0), hit = after.findIndex(x => x[2] + x[3] + removed >= lim);
  if (hit >= 0) after = after.slice(0, hit);
  out.nw = after.filter(x => x[2] > x[3]).length;
  out.nr = after.length - out.nw;
  return out;
}

// -> history records enriched with {gap, nw, nr}, transcript path dropped
function load(historyFile) {
  let lines = [];
  try { lines = fs.readFileSync(historyFile, 'utf8').split('\n'); } catch { return []; }
  const cache = new Map(), recs = [];
  for (const l of lines) {
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (!cache.has(r.transcript)) cache.set(r.transcript, events(r.transcript));
    Object.assign(r, facts(r, cache.get(r.transcript)));
    delete r.transcript;
    recs.push(r);
  }
  return recs;
}

module.exports = { load, facts, events };
