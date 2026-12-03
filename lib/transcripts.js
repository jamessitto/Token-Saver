'use strict';
// Incremental parser of one Claude Code transcript (.jsonl). feed() takes appended text; state answers
// "is the session idle, since when, how big is its context, what has it cost".
const fs = require('fs');

function usageOf(u) {
  const cc = u.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const wAll = u.cache_creation_input_tokens || 0;
  return { in: u.input_tokens || 0, out: u.output_tokens || 0, w5m: Math.max(0, wAll - w1h), w1h, read: u.cache_read_input_tokens || 0 };
}

// Cache Life Extender pings are typed into the chat with this marker; they are not user activity.
const PING_TEXT = '[keep-alive] Token Saver cache ping: reply with OK only, no tools.';
const textOf = e => { const c = e.message && e.message.content; return typeof c === 'string' ? c : (c || []).filter(b => b && b.type === 'text').map(b => b.text || '').join(' '); };
// End-of-answer marker asked for in ~/.claude/CLAUDE.md: "Token Saver: keep warm" / "Token Saver: no ping needed".
// Only a line that starts with the emoji counts (quoting it in prose or `code` doesn't); the last one wins.
const MARKER = /^\s*(?:⏳|✅)\s*\**Token Saver:\s*(keep warm|no ping needed)/gim;
const isPing = e => e.type === 'user' && textOf(e).trim().startsWith('[keep-alive]');

function isRealPrompt(e) {
  if (isPing(e)) return false;
  if (e.isMeta || e.isCompactSummary) return false;
  const c = e.message && e.message.content;
  const blocks = typeof c === 'string' ? [c] : (c || []).filter(b => b && b.type === 'text').map(b => b.text || '');
  return blocks.some(b => b.trim() && !b.trimStart().startsWith('<'));
}

class Session {
  constructor(path) {
    this.path = path;
    this.offset = 0;
    this.rest = '';
    this.sid = null; this.cwd = null; this.title = null; this.first = null; this.model = null;
    this.lastUserTs = 0;      // last main-chain user entry (prompt or tool result) = last API request time
    this.lastActivityTs = 0;  // last real prompt or queued message
    this.lastAsst = null;     // {ts, stop, ctx}
    this.boundaries = 0; this.lastBoundary = null; // {ts, post}
    this.ctxTs = 0; this.ctx = null;
    this.saw1h = false;
    this.ids = new Map();     // message.id -> usage counted (dedupe repeated content-block rows, keep largest)
    this.usage = { in: 0, out: 0, w5m: 0, w1h: 0, read: 0 };
    this.byModel = {};        // model -> usage
    this.pingUsage = { in: 0, out: 0, w5m: 0, w1h: 0, read: 0 }; // replies to keep-alive pings
    this.inPing = false; this.lastPingTs = 0; this.preEnqueue = null;
    this.pingsSince = 0;      // pings typed since the last real prompt or compaction, by any window (runaway guard)
    this.marker = null;       // {ts, keep} from the last answer's Token Saver line
    this.baseline = null;     // context of the session's first request (system + tools + memory + skills + first prompt)
  }

  // Reads what was appended since the last call. Returns true if anything changed.
  update() {
    let st;
    try { st = fs.statSync(this.path); } catch { return false; }
    if (st.size < this.offset) { Object.assign(this, new Session(this.path)); }
    if (st.size === this.offset) return false;
    const fd = fs.openSync(this.path, 'r');
    try {
      const buf = Buffer.alloc(st.size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = st.size;
      this.feed(buf.toString('utf8'));
    } finally { fs.closeSync(fd); }
    return true;
  }

  feed(text) {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      this.entry(e);
    }
  }

  entry(e) {
    const ts = e.timestamp ? Date.parse(e.timestamp) : 0;
    if (e.sessionId && !this.sid) this.sid = e.sessionId;
    if (e.cwd) this.cwd = e.cwd;
    if (e.entrypoint) this.entrypoint = e.entrypoint; // claude-vscode | cli | sdk-cli (headless runs and ping forks)
    if (e.type === 'ai-title' && e.aiTitle && !this.customTitle) this.title = e.aiTitle;
    if (e.type === 'custom-title' && e.customTitle) { this.title = this.customTitle = e.customTitle; }
    if (e.subtype === 'compact_boundary') {
      this.boundaries++; this.pingsSince = 0;
      const post = e.compactMetadata && e.compactMetadata.postTokens;
      this.lastBoundary = { ts, post: post || null };
      if (post && ts >= this.ctxTs) { this.ctx = post; this.ctxTs = ts; }
      return;
    }
    if (e.isSidechain) return;
    // A typed ping is logged as enqueue + ping entry: undo that enqueue, or each ping looks like the user came back.
    if (e.type === 'queue-operation' && e.operation === 'enqueue') {
      if (this.preEnqueue == null) this.preEnqueue = this.lastActivityTs;
      this.lastActivityTs = Math.max(this.lastActivityTs, ts); return;
    }
    if (isPing(e)) { if (this.preEnqueue != null) this.lastActivityTs = this.preEnqueue; this.preEnqueue = null; this.inPing = true; this.lastPingTs = ts; this.pingsSince++; return; }
    if (e.type === 'user' || e.type === 'assistant') this.preEnqueue = null;
    if (e.type === 'user') {
      if (!e.message || !Array.isArray(e.message.content) || !e.message.content.some(b => b && b.type === 'tool_result')) this.inPing = false;
      this.lastUserTs = Math.max(this.lastUserTs, ts);
      if (isRealPrompt(e)) {
        this.pingsSince = 0; this.marker = null;
        this.lastActivityTs = Math.max(this.lastActivityTs, ts);
        if (!this.first) {
          const c = e.message.content;
          this.first = (typeof c === 'string' ? c : (c.find(b => b.type === 'text' && !b.text.trimStart().startsWith('<')) || {}).text || '').slice(0, 200);
        }
      }
      return;
    }
    if (e.type !== 'assistant' || !e.message || !e.message.usage) return;
    const m = e.message, u = usageOf(m.usage);
    if (m.model && m.model !== '<synthetic>') this.model = m.model;
    if (u.w1h) this.saw1h = true;
    const ctx = u.in + u.read + u.w5m + u.w1h;
    if (ts >= this.ctxTs && ctx) { this.ctx = ctx; this.ctxTs = ts; }
    if (this.baseline == null && ctx) this.baseline = ctx;
    const mk = this.inPing ? null : [...textOf(e).matchAll(MARKER)].pop();
    if (mk) this.marker = { ts, keep: /keep/i.test(mk[1]) };
    this.lastAsst = { ts, stop: m.stop_reason || null };
    // dedupe: one API response is logged once per content block with the same usage; count the largest once
    const id = m.id || e.requestId || e.uuid;
    const prev = this.ids.get(id);
    const model = m.model && m.model !== '<synthetic>' ? m.model : (this.model || 'unknown');
    const bm = this.byModel[model] = this.byModel[model] || { in: 0, out: 0, w5m: 0, w1h: 0, read: 0 };
    const kept = {};
    for (const k of Object.keys(u)) {
      const d = u[k] - (prev ? prev[k] : 0);
      if (d > 0) { this.usage[k] += d; bm[k] += d; if (this.inPing) this.pingUsage[k] += d; }
      kept[k] = Math.max(u[k], prev ? prev[k] : 0);
    }
    this.ids.set(id, kept);
  }

  // Idle = the last main-chain assistant reply ended the turn and no newer request or prompt exists.
  idle() {
    const a = this.lastAsst;
    return !!a && a.stop !== 'tool_use' && a.ts >= this.lastUserTs && a.ts >= this.lastActivityTs;
  }

  // true = the last answer said no ping is needed; ignored if a tool result or prompt came after it (marker was not final)
  noPingNeeded() { return !!this.marker && !this.marker.keep && this.marker.ts >= this.lastUserTs; }
}

module.exports = { Session, usageOf, isRealPrompt, isPing, PING_TEXT, MARKER, textOf };
