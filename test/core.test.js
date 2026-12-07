'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Session } = require('../lib/transcripts');
const { Scheduler } = require('../lib/scheduler');
const { facts } = require('../lib/compactions');
const pricing = require('../lib/pricing');

const NL = String.fromCharCode(10);
const T0 =Date.parse('2026-11-16T10:00:00Z');
const iso = s => new Date(T0 + s * 1e3).toISOString();
const user = (s, text = 'fix it') => ({ type: 'user', timestamp: iso(s), sessionId: 'sid1', cwd: 'C:\\w', entrypoint: 'claude-vscode', message: { content: text } });
const asst = (s, ctx, stop = 'end_turn', id = 'm' + s) => ({ type: 'assistant', timestamp: iso(s), message: { id, model: 'claude-sonnet-5-5', stop_reason: stop,
  usage: { input_tokens: 10, cache_read_input_tokens: ctx - 110, cache_creation_input_tokens: 100, output_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 100 } } } });
function sess(entries) { const s = new Session('x'); s.feed(entries.map(e => JSON.stringify(e)).join('\n') + '\n'); return s; }

test('session: context, idle, dedupe', () => {
  const s = sess([user(0), asst(5, 60000, 'tool_use', 'a'), asst(5, 60000, 'tool_use', 'a'), { type: 'user', timestamp: iso(6), message: { content: [{ type: 'tool_result' }] } }, asst(9, 61000)]);
  assert.strictEqual(s.ctx, 61000);
  assert.strictEqual(s.idle(), true);
  assert.strictEqual(s.usage.out, 100, 'repeated row of message a counted once');
  assert.strictEqual(s.first, 'fix it');
  assert.strictEqual(sess([user(0), asst(5, 60000, 'tool_use')]).idle(), false);
});

test('session: incremental feed with a split line', () => {
  const s = new Session('x'), text = [user(0), asst(5, 50000)].map(e => JSON.stringify(e)).join('\n') + '\n';
  s.feed(text.slice(0, 40)); s.feed(text.slice(40));
  assert.strictEqual(s.ctx, 50000);
});

function harness(ctx, over = {}) {
  let now = T0 + 9e3;
  const logs = [], notes = [], pings = [], compacts = [];
  const s = sess([user(0), asst(9, ctx)]);
  const sch = new Scheduler(Object.assign({
    now: () => now, cfg: { extendAbove: 40000, compactAbove: 100000, maxPings: 2, leadSec: 240, warnSec: 30 }, lock: () => true,
    ping: async x => { pings.push(now); return 'sent'; },
    compact: async () => { compacts.push(now); return 'sent'; },
    log: (k, r) => logs.push([k, r]), ui: { notify: (ep, k) => notes.push(k) },
  }, over));
  return { s, sch, logs, notes, pings, compacts, at: sec => { now = T0 + sec * 1e3; sch.tick([s]); } };
}
const flush = () => new Promise(r => setImmediate(r));

test('routing by context size', () => {
  const { sch } = harness(1);
  assert.deepStrictEqual([30000, 40000, 99999, 100000].map(c => sch.mode(c)), ['none', 'extend', 'extend', 'compact']);
});

test('extender: pings at lead time, chains up to max, logs outcome when the user returns warm', async () => {
  const h = harness(60000);
  h.at(100); h.at(238); assert.strictEqual(h.pings.length, 0);
  h.at(240); await flush(); assert.strictEqual(h.pings.length, 1); assert.deepStrictEqual(h.notes, ['extend-start']);
  h.at(400); await flush(); assert.strictEqual(h.pings.length, 1, 'next ping waits for 240 s after the first');
  h.at(480); await flush(); assert.strictEqual(h.pings.length, 2);
  h.at(800); await flush(); assert.strictEqual(h.pings.length, 2, 'max 2 pings');
  h.s.feed(JSON.stringify(user(700, 'back')) + '\n'); h.at(701);
  const out = h.logs.find(l => l[0] === 'outcome')[1];
  assert.strictEqual(out.saved, true); assert.strictEqual(out.pings, 2);
});

test('ping prompts are not activity; their replies are billed to pings', () => {
  const { PING_TEXT } = require('../lib/transcripts');
  const s = sess([user(0), asst(9, 60000), Object.assign(user(250, PING_TEXT)), asst(255, 60100, 'end_turn')]);
  assert.strictEqual(s.lastUserTs, T0 + 0, 'ping prompt does not move the last request');
  assert.strictEqual(s.idle(), true);
  assert.strictEqual(s.pingUsage.read, 60100 - 110);
  assert.strictEqual(s.first, 'fix it');
  s.feed(JSON.stringify(user(300, 'real one')) + NL);
  s.feed(JSON.stringify(asst(310, 61000)) + NL);
  assert.strictEqual(s.pingUsage.read, 60100 - 110, 'later replies are not ping cost');
});

test('extender: outcome logged as not saved when the chain ends and the user stays away', async () => {
  const h = harness(60000);
  h.at(240); await flush(); h.at(480); await flush();
  h.at(480 + 300 + 31);
  const out = h.logs.find(l => l[0] === 'outcome')[1];
  assert.strictEqual(out.saved, false); assert.strictEqual(out.pings, 2);
  h.s.feed(JSON.stringify(user(900, 'back')) + NL); h.at(901);
  assert.strictEqual(h.logs.filter(l => l[0] === 'outcome').length, 1, 'not logged twice');
});

test('extender: a retryable ping failure is retried', async () => {
  let n = 0;
  const h = harness(60000, { ping: async () => (++n < 2 ? 'nochat' : 'sent') });
  h.at(240); await flush(); h.at(245); await flush(); h.at(251); await flush();
  assert.strictEqual(n, 2);
});

test('extender: stop pings cancels the chain', async () => {
  const h = harness(60000);
  h.at(240); await flush(); h.sch.cancel('sid1'); h.at(480); await flush();
  assert.strictEqual(h.pings.length, 1);
});

test('compact: warn, send, confirm on new boundary, log', async () => {
  const h = harness(150000);
  h.at(209); assert.deepStrictEqual(h.notes, []);
  h.at(210); assert.deepStrictEqual(h.notes, ['compact-warn']);
  h.at(240); await flush(); assert.strictEqual(h.compacts.length, 1);
  h.s.feed([{ type: 'user', timestamp: iso(241), message: { content: '<command-name>/compact</command-name>' } },
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(300), compactMetadata: { preTokens: 150000, postTokens: 9000 } }].map(JSON.stringify).join('\n') + '\n');
  h.at(301);
  assert.deepStrictEqual(h.notes, ['compact-warn', 'compact-ok']);
  const rec = h.logs.find(l => l[0] === 'compact')[1];
  assert.strictEqual(rec.pre, 150000); assert.strictEqual(rec.post, 9000);
});

test('compact: user activity before the send aborts it; cancel works', async () => {
  const h = harness(150000);
  h.at(210); h.s.feed(JSON.stringify(user(220, 'still here')) + '\n'); h.at(240); await flush();
  assert.strictEqual(h.compacts.length, 0);
  const h2 = harness(150000);
  h2.at(210); h2.sch.cancel('sid1'); h2.at(240); await flush();
  assert.strictEqual(h2.compacts.length, 0);
});

test('compact: retries a retryable failure until the deadline', async () => {
  let n = 0;
  const h = harness(150000, { compact: async () => (++n < 2 ? 'nochat' : 'sent') });
  h.at(210); h.at(240); await flush(); h.at(245); await flush(); h.at(251); await flush();
  assert.strictEqual(n, 2);
});

test('extender: compact now switches mode', async () => {
  const h = harness(60000);
  h.at(240); await flush(); h.sch.compactNow('sid1'); h.at(241); await flush();
  assert.strictEqual(h.compacts.length, 1);
});

test('compaction facts port', () => {
  const ev = [['a', '2026-11-16T10:00:00Z', 100, 0], ['b', 'B', 0, 0], ['u', '2026-11-16T10:10:00Z', 0, 0], ['a', 'x', 50, 0], ['a', 'x', 900, 0], ['a', 'x', 1, 800]];
  assert.deepStrictEqual(facts({ boundary_ts: 'B' }, ev), { gap: 600, nw: 1, nr: 1 });
  const ev2 = ev.slice(0, 5).concat([['b', 'B2', 0, 0], ['a', 'x', 1, 800], ['a', 'x', 900, 0]]);
  assert.deepStrictEqual(facts({ boundary_ts: 'B' }, ev2), { gap: 600, nw: 1, nr: 0 }, 'requests after the next compaction are not credited');
});

test('pricing', () => {
  const c = pricing.cost({ in: 1e6, out: 1e6, w5m: 1e6, w1h: 1e6, read: 1e6 }, 'claude-sonnet-5-5');
  assert.strictEqual(c.total, 2 + 10 + 2.5 + 4 + 0.2);
  assert.strictEqual(pricing.priceFor('claude-opus-9').out, 20);
});

test('typed ping (enqueue + ping entry) is not user activity; a real queued prompt is', () => {
  const { PING_TEXT } = require('../lib/transcripts');
  const enq = s => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(s) });
  const s = sess([user(0), asst(9, 60000), enq(250), user(250, PING_TEXT), asst(255, 60100)]);
  assert.strictEqual(s.lastActivityTs, T0, 'ping enqueue undone');
  assert.strictEqual(s.idle(), true);
  s.feed([enq(300), user(300, 'real one')].map(JSON.stringify).join(NL) + NL);
  assert.strictEqual(s.lastActivityTs, T0 + 300e3);
});

test('extender: typed pings keep one episode, so max pings holds', async () => {
  const { PING_TEXT } = require('../lib/transcripts');
  let h;
  h = harness(60000, { cfg: { extendAbove: 40000, compactAbove: 100000, maxPings: 2, leadSec: 240, warnSec: 30 },
    ping: async () => { const t = (h.pings.push(1), 9 + 240 * h.pings.length);
      h.s.feed([{ type: 'queue-operation', operation: 'enqueue', timestamp: iso(t) }].map(JSON.stringify).join(NL) + NL);
      h.at(t); // poll lands between the enqueue and the ping entry
      h.s.feed([user(t, PING_TEXT), asst(t + 2, 60100)].map(JSON.stringify).join(NL) + NL); return 'sent'; } });
  for (let t = 240; t < 1500; t += 20) { h.at(t); await flush(); }
  assert.strictEqual(h.pings.length, 2);
});

test('extender: no ping when the user is away', async () => {
  const h = harness(60000, { away: async () => true });
  h.at(240); await flush(); await flush(); h.at(480); await flush();
  assert.strictEqual(h.pings.length, 0);
  assert.ok(h.logs.some(l => l[0] === 'away'));
});

const ping = s => user(s, require('../lib/transcripts').PING_TEXT);
const said = (s, ctx, text, stop = 'end_turn') => { const e = asst(s, ctx, stop); e.message.content = [{ type: 'text', text }]; return e; };
const HYB = { extendAbove: 40000, hybridAbove: 100000, compactAbove: 200000, maxPings: 6, hybridPings: 2, leadSec: 240, warnSec: 30 };

test('runaway guard: pings already in the transcript (other window / old build) count toward the cap', async () => {
  const h = harness(60000);
  for (const e of [ping(100), asst(102, 60000), ping(110), asst(112, 60000)]) h.s.feed(JSON.stringify(e) + NL);
  assert.strictEqual(h.s.pingsSince, 2);
  h.at(240); await flush();
  assert.strictEqual(h.pings.length, 0, 'fresh scheduler, cap already reached in the transcript');
  assert.ok(h.logs.some(l => l[0] === 'cap'));
  h.s.feed(JSON.stringify(user(300, 'back')) + NL);
  assert.strictEqual(h.s.pingsSince, 0, 'a real prompt resets the count');
});

test('hybrid 100k-200k: 2 pings, then warn + auto-compact while still warm', async () => {
  const h = harness(150000, { cfg: HYB });
  assert.deepStrictEqual([99999, 100000, 199999, 200000].map(c => h.sch.mode(c)), ['extend', 'hybrid', 'hybrid', 'compact']);
  h.at(240); await flush(); h.at(480); await flush();
  assert.strictEqual(h.pings.length, 2);
  h.at(600); await flush(); assert.strictEqual(h.compacts.length, 0);
  h.at(690); await flush(); assert.ok(h.notes.includes('compact-warn'));
  h.at(720); await flush(); assert.strictEqual(h.compacts.length, 1);
  assert.ok(h.compacts[0] < T0 + (480 + 300) * 1e3, 'compact before the cache expires');
});

test('hybrid: user away -> compact right away instead of pinging', async () => {
  const h = harness(150000, { cfg: HYB, away: async () => true });
  h.at(240); await flush();
  assert.strictEqual(h.pings.length, 0);
  h.at(241); await flush(); assert.ok(h.notes.includes('compact-warn'));
  h.at(271); await flush(); assert.strictEqual(h.compacts.length, 1);
});

test('end-of-answer marker: "no ping needed" skips, "keep warm" pings, quoted or non-final markers are ignored', async () => {
  const run = async entries => { const h = harness(60000); for (const e of entries) h.s.feed(JSON.stringify(e) + NL); h.at(260); await flush(); return h; };
  let h = await run([said(10, 60000, 'Done.\n\n✅ Token Saver: no ping needed — task complete')]);
  assert.strictEqual(h.pings.length, 0); assert.ok(h.logs.some(l => l[0] === 'skip-marker'));
  h = await run([said(10, 60000, 'Next: you test it.\n⏳ Token Saver: keep warm — waiting for your test')]);
  assert.strictEqual(h.pings.length, 1);
  const kw = harness(250000, { cfg: HYB }); kw.s.feed(JSON.stringify(said(10, 250000, 'Your call.\n\n⏳ Token Saver: keep warm — waiting on you')) + NL);
  kw.at(225); await flush(); kw.at(255); await flush();
  assert.ok(kw.notes.includes('compact-warn')); assert.strictEqual(kw.compacts.length, 1, 'keep warm in the auto-compact tier: rules apply');
  h = await run([said(10, 60000, 'The line `✅ Token Saver: no ping needed` is parsed by the extension.')]);
  assert.strictEqual(h.pings.length, 1, 'quoted in prose: not a marker');
  h = await run([said(10, 60000, '✅ Token Saver: no ping needed', 'tool_use'), { type: 'user', timestamp: iso(11), message: { content: [{ type: 'tool_result' }] } }, asst(12, 60000)]);
  assert.strictEqual(h.pings.length, 1, 'marker not in the final answer');
  const ok = [said(10, 150000, '✅ Token Saver: no ping needed')];
  const hy = harness(150000, { cfg: HYB }); for (const e of ok) hy.s.feed(JSON.stringify(e) + NL);
  hy.at(220); await flush(); hy.at(250); await flush();
  assert.strictEqual(hy.pings.length + hy.compacts.length, 0, 'hybrid: session finished, nothing runs');
  const cp = harness(250000, { cfg: HYB }); for (const e of ok) cp.s.feed(JSON.stringify(e) + NL);
  cp.at(220); await flush(); assert.deepStrictEqual(cp.notes, [], 'finished notice waits for the action time');
  cp.at(250); await flush();
  assert.strictEqual(cp.compacts.length, 0, 'auto-compact tier: finished, no compact');
  assert.deepStrictEqual(cp.notes, ['finished']); assert.strictEqual(cp.sch.status('sid1', 0).kind, 'finished');
  cp.sch.compactNow('sid1'); cp.at(251); await flush();
  assert.strictEqual(cp.compacts.length, 1, 'Auto-compact button on the finished notice');
});

test('stop pings toggle: resume undoes cancel', async () => {
  const h = harness(60000);
  h.sch.cancel('sid1'); h.sch.resume('sid1');
  h.at(100); h.at(240); await flush(); assert.strictEqual(h.pings.length, 1, 'resumed before the episode');
  h.sch.cancel('sid1'); assert.strictEqual(h.sch.status('sid1', 0).kind, 'cancelled');
  h.sch.resume('sid1'); h.at(480); await flush(); assert.strictEqual(h.pings.length, 2, 'resumed during the episode');
});

test('stop pings before the idle period starts cancels the next one', async () => {
  const h = harness(60000);
  h.sch.cancel('sid1'); // dashboard button while the turn is still running: no episode yet
  h.at(100); h.at(240); await flush();
  assert.strictEqual(h.pings.length, 0);
  assert.strictEqual(h.sch.status('sid1', T0 + 240e3).kind, 'cancelled');
  h.s.feed(JSON.stringify(user(300, 'back')) + '\n'); h.s.feed(JSON.stringify(asst(310, 61000)) + '\n');
  h.at(320); h.at(550); await flush();
  assert.strictEqual(h.pings.length, 1, 'only that idle period is cancelled');
});

test('hybrid tier 2 uses its own ping count; tier pings never exceed maxPings', async () => {
  const cfg = Object.assign({}, HYB, { hybridAbove: 80000, hybridPings: 1, hybrid2Above: 120000, hybrid2Pings: 3, compactAbove: 150000, maxPings: 2 });
  const h = harness(130000, { cfg });
  h.at(240); await flush(); h.at(480); await flush(); h.at(720); await flush();
  assert.strictEqual(h.pings.length, 2, 'tier 2 wants 3 pings, capped by maxPings 2');
  const h1 = harness(90000, { cfg });
  h1.at(240); await flush(); h1.at(480); await flush();
  assert.strictEqual(h1.pings.length, 1, 'tier 1: 1 ping then compact');
  h1.at(690); await flush(); assert.ok(h1.notes.includes('compact-warn'));
});

test('0 pings: hybrid compacts without pinging, extend does nothing', async () => {
  const h = harness(150000, { cfg: Object.assign({}, HYB, { hybridPings: 0 }) });
  h.at(240); await flush();
  assert.strictEqual(h.pings.length, 0);
  h.at(241); await flush(); assert.ok(h.notes.includes('compact-warn'));
  h.at(271); await flush(); assert.strictEqual(h.compacts.length, 1);
  const e = harness(60000, { cfg: Object.assign({}, HYB, { extendPings: 0 }) });
  e.at(240); await flush(); e.at(480); await flush();
  assert.strictEqual(e.pings.length + e.compacts.length, 0);
  assert.ok(!e.logs.some(l => l[0] === 'cap'));
});

test('noport is retried within the cache window', async () => {
  let n = 0;
  const h = harness(60000, { ping: async () => (++n === 1 ? 'noport:timeout' : 'sent') });
  h.at(240); await flush();
  h.at(250); await flush();
  assert.strictEqual(n, 2, 'retried 10 s later');
  assert.ok(!h.notes.includes('ping-fail'));
});

test('plan switch: a planned auto-compact becomes a ping, a ping becomes an auto-compact, finished becomes either', async () => {
  const h = harness(150000, { cfg: { extendAbove: 40000, compactAbove: 100000, maxPings: 2, extendPings: 0, leadSec: 240, warnSec: 30 } });
  h.at(10); assert.strictEqual(h.sch.status('sid1', 0).kind, 'compact');
  h.sch.extendInstead('sid1'); h.at(240); await flush();
  assert.strictEqual(h.pings.length, 0, 'a forced ping waits until 30 s before the cache expires');
  h.at(270); await flush();
  assert.strictEqual(h.pings.length, 1, 'ping instead of the auto-compact, even with extendPings 0'); assert.strictEqual(h.compacts.length, 0);
  h.at(271); assert.strictEqual(h.sch.status('sid1', 0).kind, 'compact', 'a forced ping in the hybrid tier is followed by an auto-compact');
  h.at(480); await flush(); h.at(510); await flush(); h.at(540); await flush();
  assert.strictEqual(h.pings.length, 1, 'only one forced ping'); assert.strictEqual(h.compacts.length, 1, 'auto-compact after the forced ping');
  const g = harness(150000, { cfg: { extendAbove: 40000, compactAbove: 100000, maxPings: 2, extendPings: 0, leadSec: 240, warnSec: 30 } });
  g.at(10); g.sch.extendInstead('sid1'); g.sch.planCompact('sid1'); g.at(240); await flush(); g.at(270); await flush();
  assert.strictEqual(g.pings.length, 0); assert.strictEqual(g.compacts.length, 1, 'ping switched back to auto-compact');
  const f = harness(60000); f.at(10); f.sch.cancel('sid1'); f.sch.planCompact('sid1');
  assert.strictEqual(f.sch.status('sid1', 0).kind, 'compact', 'finished -> auto-compact');
});

test('forced ping below the hybrid tier: one ping at TTL - 30 s, then the cache expires (no auto-compact)', async () => {
  const h = harness(60000, { cfg: { extendAbove: 40000, hybridAbove: 80000, compactAbove: 100000, maxPings: 2, extendPings: 0, leadSec: 240, warnSec: 30 } });
  h.at(10); h.sch.cancel('sid1'); h.sch.extendInstead('sid1');
  h.at(269); await flush(); assert.strictEqual(h.pings.length, 0);
  h.at(270); await flush(); assert.strictEqual(h.pings.length, 1);
  h.at(600); await flush(); h.at(900); await flush();
  assert.strictEqual(h.pings.length, 1); assert.strictEqual(h.compacts.length, 0);
  const s = h.sch.status('sid1', 0); assert.strictEqual(s.pings, 1); assert.strictEqual(s.state, 'done');
});

test('status bar color bands', () => {
  const { barBand } = require('../lib/scheduler');
  assert.deepStrictEqual([200e3, 180e3, 179e3, 60e3, 59e3, 1, 0, -5].map(barBand), ['high', 'high', 'mid', 'mid', 'low', 'low', 'cold', 'cold']);
});

test('compaction credit stops where the uncompacted context hits the 400k auto-compact (from 2026-12-03)', () => {
  const { facts } = require('../lib/compactions');
  const ev = [['a', '2026-12-04T10:00:00Z', 0, 300000], ['b', '2026-12-04T10:10:00Z', 0, 0], ['u', '2026-12-04T10:20:00Z', 0, 0],
    ['a', '2026-12-04T10:20:01Z', 50000, 0], ['a', '2026-12-04T10:21:00Z', 0, 60000], ['a', '2026-12-04T10:22:00Z', 0, 120000], ['a', '2026-12-04T10:23:00Z', 0, 130000]];
  const rec = { boundary_ts: '2026-12-04T10:10:00Z', pre: 300000, post: 50000 };
  assert.strictEqual(facts(rec, ev).nr, 1, '60k + 250k removed < 367k counts; 120k + 250k >= 367k stops');
  const old = ev.map(x => [x[0], x[1].replace('2026-12-04', '2026-11-20'), x[2], x[3]]);
  assert.strictEqual(facts({ boundary_ts: '2026-11-20T10:10:00Z', pre: 300000, post: 50000 }, old).nr, 3, 'no cap before 2026-12-03');
});

test('argv.json: debug port set to automatic, comments and other keys kept', () => {
  const fs = require('fs'), os = require('os'), path = require('path'), { argvAutoPort } = require('../lib/actions');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-argv-')), 'argv.json');
  const parse = t => JSON.parse(t.replace(/^\s*\/\/.*$/gm, ''));
  fs.writeFileSync(f, '// keep me\n{\n\t"enable-crash-reporter": false,\n\t"remote-debugging-port": "9333"\n}\n');
  assert.strictEqual(argvAutoPort(f), true);
  let t = fs.readFileSync(f, 'utf8'); assert.ok(t.startsWith('// keep me')); assert.strictEqual(parse(t)['remote-debugging-port'], '0');
  assert.strictEqual(argvAutoPort(f), false, 'already automatic: file untouched');
  fs.writeFileSync(f, '{\n\t"enable-crash-reporter": false\n}\n');
  argvAutoPort(f); t = parse(fs.readFileSync(f, 'utf8'));
  assert.deepStrictEqual(t, { 'remote-debugging-port': '0', 'enable-crash-reporter': false });
  fs.writeFileSync(f, '{}'); argvAutoPort(f); assert.deepStrictEqual(parse(fs.readFileSync(f, 'utf8')), { 'remote-debugging-port': '0' });
  fs.rmSync(f); argvAutoPort(f); assert.deepStrictEqual(parse(fs.readFileSync(f, 'utf8')), { 'remote-debugging-port': '0' });
});
