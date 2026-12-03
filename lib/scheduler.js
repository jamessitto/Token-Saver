'use strict';
// One "episode" per idle period of a session (from the end of a turn to the next request).
// Context < extendAbove: nothing. extendAbove..hybridAbove: Cache Life Extender pings (maxPings).
// hybridAbove..compactAbove: hybrid = hybridPings pings, then auto-compact if the user is still away. >= compactAbove: auto-compact.
// The last answer's "Token Saver: no ping needed" line marks the session finished: no ping, no auto-compact; a notice at the
// time the action would have run offers Ping / Auto-compact instead (most compactions of finished sessions were never used).
// Times in ms. The prompt cache lives 300 s from the last request (or ping).
const TTL = 300e3;
const RETRYABLE = /^(error|noinput|notloaded|nochat|nofocus|noport)/; // noport: the shared CDP endpoint stalls for minutes at a time

class Scheduler {
  // deps: {now(), cfg: {extendAbove, hybridAbove, compactAbove, maxPings, hybridPings, leadSec, warnSec}, lock(key)->bool,
  //        ping(sess)->Promise<word>, away()->Promise<bool> (no PC input for awayMinutes), compact(sess)->Promise<word>, log(kind, rec), ui: {notify(ep, kind, info)}}
  constructor(deps) { this.d = deps; this.eps = new Map(); this.paused = false; this.precancel = new Set(); this.last = new Map(); } // last: sid -> {how, at} of a compaction (its own entries end the episode)

  mode(ctx) {
    const c = this.d.cfg;
    const hyb = c.hybridAbove != null ? c.hybridAbove : c.compactAbove;
    return ctx == null || ctx < c.extendAbove ? 'none' : ctx < hyb ? 'extend' : ctx < c.compactAbove ? 'hybrid' : 'compact';
  }

  // Pings for this episode's tier (extend, hybrid tier 1 or tier 2), never above the hard cap maxPings.
  cap(ep) {
    if (ep.cap1) return Math.min(ep.cap1, this.d.cfg.maxPings);
    const c = this.d.cfg, h2 = c.hybrid2Above && ep.ctx >= c.hybrid2Above;
    const tier = ep.mode === 'hybrid' ? (h2 ? c.hybrid2Pings : c.hybridPings) ?? 1 : c.extendPings ?? c.maxPings;
    return Math.min(ep.manual ? Math.max(tier, 1) : tier, c.maxPings); // a ping the user asked for is never capped to 0
  }
  // Seconds after the last request before acting; 60 s earlier when the CDP endpoint is known to be down (more retries before the cache expires).
  lead() { return (this.d.cfg.leadSec - (this.d.cdpDown && this.d.cdpDown() ? 60 : 0)) * 1e3; }

  tick(sessions) {
    const now = this.d.now();
    for (const s of sessions) {
      let ep = this.eps.get(s.sid);
      const lastReq = Math.max(s.lastUserTs, s.lastActivityTs);
      // /compact itself writes user entries: keep the episode until its boundary is confirmed
      const compacting = ep && (ep.state === 'confirm' || (ep.busy && ep.mode === 'compact'));
      // a ping in flight writes an enqueue before its own entry: don't read that as the user coming back
      const pinging = ep && ((ep.busy && ep.mode !== 'compact') || now - (ep.pingAt || 0) < 15e3);
      if (ep && lastReq > ep.lastReq && !compacting && !pinging) { this.end(ep, lastReq); ep = null; }
      if (!ep && s.idle() && !this.paused && now - lastReq < TTL) {
        ep = { sid: s.sid, sess: s, lastReq, warmAt: lastReq, ctx: s.ctx, mode: this.mode(s.ctx), state: 'wait', pings: 0, owned: null,
          ping0: Object.assign({}, s.pingUsage) };
        this.eps.set(s.sid, ep);
        if (this.precancel.delete(s.sid)) ep.state = 'cancelled'; // cancelled while the turn was still running
        else if (ep.mode !== 'none' && s.noPingNeeded && s.noPingNeeded()) {
          ep.state = 'finished';
          this.d.log('skip-marker', { sid: s.sid, project: s.cwd, ctx: s.ctx, mode: ep.mode });
        }
      }
      if (ep) { ep.sess = s; this.step(ep, now); }
    }
  }

  own(ep) {
    if (ep.owned === null) ep.owned = this.d.lock(`${ep.sid}-${ep.lastReq}`);
    if (!ep.owned) ep.state = 'foreign';
    return ep.owned;
  }

  step(ep, now) {
    const c = this.d.cfg;
    if (ep.pings && !ep.logged && now > ep.warmAt + TTL + 30e3) this.outcome(ep, null); // chain over, cache expired, user still away
    if (ep.state === 'finished' && !ep.finNoted && !this.paused && now >= ep.lastReq + this.lead() && now < ep.warmAt + TTL && this.own(ep)) {
      ep.finNoted = true; this.d.ui.notify(ep, 'finished', { until: ep.warmAt + TTL });
    }
    if (ep.busy || /^(done|cancelled|failed|foreign|finished)$/.test(ep.state) || this.paused) return;
    if (/extend|hybrid/.test(ep.mode) && now >= (ep.forceAt || ep.warmAt + this.lead()) && now >= (ep.retryAt || 0)) {
      if (now >= ep.warmAt + TTL) { ep.state = 'done'; return; } // too late: cache already cold (e.g. VS Code was asleep)
      if (!this.own(ep)) return;
      this.doPing(ep, now);
    } else if (ep.mode === 'compact') {
      const at = ep.compactAt || ep.lastReq + this.lead(), warnAt = at - c.warnSec * 1e3;
      if (ep.state === 'wait' && now >= warnAt && now < ep.warmAt + TTL) {
        if (!this.own(ep)) return;
        ep.state = 'warned';
        this.d.ui.notify(ep, 'compact-warn', { at });
      }
      if ((ep.state === 'warned' || ep.state === 'retry') && now >= at && now >= (ep.retryAt || 0)) this.doCompact(ep, now);
      if (ep.state === 'confirm') {
        if (ep.sess.boundaries > ep.boundariesBefore) {
          ep.state = 'done';
          const post = ep.sess.lastBoundary && ep.sess.lastBoundary.post || ep.sess.ctx;
          ep.post = post; this.last.set(ep.sid, { pre: ep.ctx, post, at: now });
          this.d.log('compact', { sess: ep.sess, pre: ep.ctx, post, boundaryTs: ep.sess.lastBoundary && ep.sess.lastBoundary.ts });
          this.d.ui.notify(ep, 'compact-ok', { pre: ep.ctx, post });
        } else if (now - ep.sentAt > 150e3) { ep.state = 'failed'; this.d.ui.notify(ep, 'compact-fail', { word: 'sent but no compact_boundary' }); }
      }
    }
  }

  // Hybrid episode out of pings (or user away): auto-compact at the next lead time, while the cache is still warm.
  toCompact(ep, at) { ep.mode = 'compact'; ep.state = 'wait'; ep.compactAt = at; }

  async doPing(ep, now) {
    // runaway guard: pings already in the transcript since the last prompt count too (other windows, older builds, reset episodes)
    if ((ep.sess.pingsSince || 0) >= this.cap(ep)) {
      if (ep.mode === 'hybrid') return this.toCompact(ep, now + this.d.cfg.warnSec * 1e3);
      ep.state = 'done'; if (this.cap(ep)) this.d.log('cap', { sid: ep.sid, project: ep.sess.cwd, pingsSince: ep.sess.pingsSince }); return; // cap 0 = tier set to 0 pings
    }
    ep.busy = true;
    if (this.d.away && await this.d.away()) {
      ep.busy = false;
      if (ep.mode === 'hybrid') { this.toCompact(ep, this.d.now() + this.d.cfg.warnSec * 1e3); return; }
      ep.state = 'done'; ep.away = true;
      this.d.log('away', { sid: ep.sid, project: ep.sess.cwd, pings: ep.pings });
      return;
    }
    ep.pingAt = this.d.now();
    const word = await this.d.ping(ep.sess);
    ep.busy = false; ep.pingAt = this.d.now();
    if (ep.state === 'cancelled' || !/extend|hybrid/.test(ep.mode)) return;
    const ok = /^sent/.test(word);
    this.d.log('ping', { sid: ep.sid, project: ep.sess.cwd, model: ep.sess.model, ctx: ep.ctx, n: ep.pings + (ok ? 1 : 0), ok, word });
    if (!ok) {
      if (RETRYABLE.test(word) && this.d.now() + 10e3 < ep.warmAt + 285e3) { ep.retryAt = this.d.now() + 10e3; return; }
      ep.state = 'failed'; this.d.ui.notify(ep, 'ping-fail', { error: word }); return;
    }
    ep.pings++; ep.warmAt = now; ep.retryAt = 0; ep.forceAt = 0;
    if (ep.pings === 1 && !ep.manual) this.d.ui.notify(ep, 'extend-start', { max: this.cap(ep), hybrid: ep.mode === 'hybrid' });
    if (ep.pings >= this.cap(ep)) { if (ep.mode === 'hybrid') this.toCompact(ep, now + this.d.cfg.leadSec * 1e3); else ep.state = 'done'; }
  }

  async doCompact(ep, now) {
    ep.busy = true;
    ep.boundariesBefore = ep.sess.boundaries;
    const word = await this.d.compact(ep.sess);
    ep.busy = false;
    if (ep.state === 'cancelled') return;
    if (/^sent/.test(word)) { ep.state = 'confirm'; ep.sentAt = this.d.now(); return; }
    if (RETRYABLE.test(word) && this.d.now() + 10e3 < ep.warmAt + 285e3) { ep.state = 'retry'; ep.retryAt = this.d.now() + 10e3; return; }
    ep.state = 'failed';
    this.d.ui.notify(ep, 'compact-fail', { word });
  }

  // The user came back (or a new request happened). For an extended episode, record whether the pings paid off.
  end(ep, returnedAt) {
    this.eps.delete(ep.sid);
    if (ep.pings > 0 && !ep.logged) this.outcome(ep, returnedAt);
  }

  // saved = the user came back when the cache would have been cold without pings but was warm with them.
  // usage = what the ping replies really cost (read from the transcript).
  outcome(ep, returnedAt) {
    ep.logged = true;
    const usage = {};
    for (const k of Object.keys(ep.sess.pingUsage)) usage[k] = ep.sess.pingUsage[k] - (ep.ping0[k] || 0);
    const saved = returnedAt != null && returnedAt > ep.lastReq + TTL && returnedAt <= ep.warmAt + TTL;
    this.d.log('outcome', { sid: ep.sid, project: ep.sess.cwd, model: ep.sess.model, ctx: ep.ctx, pings: ep.pings, usage, returnedAt, saved });
  }

  // User commands
  // No idle period yet (turn still running): cancel the next one.
  cancel(sid) { const ep = this.eps.get(sid); if (ep) ep.state = 'cancelled'; else this.precancel.add(sid); }
  // Forced ping: one more ping 30 s before the cache expires (time to change your mind), then auto-compact at the next lead time
  // if the user is still away and the context is in the hybrid tier or above; below it the cache just expires.
  extendInstead(sid) {
    const ep = this.eps.get(sid), c = this.d.cfg, hyb = c.hybridAbove != null ? c.hybridAbove : c.compactAbove;
    if (ep && ep.state !== 'confirm') {
      ep.mode = ep.ctx >= hyb ? 'hybrid' : 'extend'; ep.state = 'wait'; ep.manual = true; ep.retryAt = 0; ep.cap1 = Math.max(ep.pings, ep.sess.pingsSince || 0) + 1;
      ep.forceAt = Math.max(this.d.now(), ep.warmAt + TTL - 30e3);
    }
  }
  // Plan the auto-compact at its normal time (lead seconds after the last request), whatever the context size.
  planCompact(sid) { const ep = this.eps.get(sid); if (ep && ep.state !== 'confirm') { this.toCompact(ep, 0); ep.manual = true; ep.retryAt = 0; ep.forceAt = 0; } }
  // Undo cancel (Stop pings toggle): the episode follows its rules again.
  resume(sid) { this.precancel.delete(sid); const ep = this.eps.get(sid); if (ep && ep.state === 'cancelled') ep.state = 'wait'; }
  compactNow(sid) {
    const ep = this.eps.get(sid);
    if (!ep || ep.state === 'confirm') return false;
    ep.mode = 'compact'; ep.state = 'warned'; ep.compactAt = this.d.now(); ep.retryAt = 0;
    return true;
  }

  // For the status bar: what will happen next to this session.
  status(sid, now) {
    const ep = this.eps.get(sid), c = this.d.cfg;
    if (!ep) return null;
    const warmUntil = ep.warmAt + TTL, x = { warmUntil, state: ep.state, manual: !!ep.manual, pings: ep.pings, away: !!ep.away, post: ep.post, ctx: ep.ctx, forceAt: ep.forceAt || 0 };
    if (/^(cancelled|failed|finished)$/.test(ep.state)) return Object.assign(x, { kind: ep.state });
    if (/extend|hybrid/.test(ep.mode) && (ep.pings || ep.forceAt)) return Object.assign(x, { kind: ep.mode, max: this.cap(ep) });
    if (ep.mode === 'compact' && ep.state !== 'done') return Object.assign(x, { kind: 'compact', at: ep.compactAt || ep.lastReq + c.leadSec * 1e3 });
    return Object.assign(x, { kind: ep.mode });
  }
}

// status bar color band from the cache's warm time left (ms): > 3 min high, 1-3 min mid, < 1 min low, cold
const barBand = left => left <= 0 ? 'cold' : left < 60e3 ? 'low' : left < 180e3 ? 'mid' : 'high';

module.exports = { Scheduler, TTL, barBand };
