'use strict';
const test = require('node:test'), assert = require('node:assert');
const { run, optimize, NONE } = require('../lib/simulate');

const pr = { in: 2, out: 10, w5m: 2.5, w1h: 4, read: 0.2 }, C = 100e3;
// one session, one non-final gap of g minutes with context C (observed warm: no carry-over, no idle compaction)
const mk = g => ({ base: 0, postMed: 10e3, prices: null, w1hExtra: 0, bySess: [[{ g, C0: C, Cobs: C, req: 1, next: 2, nAfter: 0, obsRed: 0, obsCold: false, idle: null, final: false, model: 'claude-sonnet-5-5', p: pr }]] });
const P = o => ({ ...NONE, ...o });
const rd = C * pr.read / 1e6, cold = C * pr.w5m / 1e6, post = 10e3;

test('none: cold gap pays C x w5m (minus observed warm read)', () => {
  const r = run(mk(30), null, NONE);
  assert.ok(Math.abs(r.usd - (cold - rd)) < 1e-9);
  assert.strictEqual(r.pings + r.compacts, 0);
});
test('extend pings keep it warm', () => {
  const r = run(mk(30), null, P({ E: 50e3, pe: 8, M: 8 }));
  assert.strictEqual(r.pings, 7);   // slots every 4 min before return
  assert.ok(Math.abs(r.usd - 7 * rd) < 1e-9);   // warm return = observed read
});
test('hybrid tier: p1 pings then compact', () => {
  const r = run(mk(30), null, P({ H1: 50e3, p1: 2, K: 200e3 }));
  assert.strictEqual(r.pings, 2); assert.strictEqual(r.compacts, 1);
  assert.ok(Math.abs(r.usd - (2 * rd + rd + post * pr.out / 1e6 + post * pr.w5m / 1e6 - rd)) < 1e-9);
});
test('H2 tier wins over H1 when C >= H2', () => {
  const r = run(mk(30), null, P({ H1: 50e3, p1: 1, H2: 80e3, p2: 3, K: 200e3 }));
  assert.strictEqual(r.pings, 3); assert.strictEqual(r.compacts, 1);
});
test('K tier compacts without pings', () => {
  const r = run(mk(30), null, P({ E: 20e3, pe: 5, K: 90e3 }));
  assert.strictEqual(r.pings, 0); assert.strictEqual(r.compacts, 1);
});
test('M caps pings', () => {
  assert.strictEqual(run(mk(30), null, P({ E: 50e3, pe: 8, M: 2 })).pings, 2);
  assert.strictEqual(run(mk(30), null, P({ H1: 50e3, p1: 5, K: 200e3, M: 2 })).pings, 2);
});
test('optimize returns a valid P', () => {
  const o = optimize(mk(30), null, { start: P({ E: 40e3, pe: 3, H1: 80e3, p1: 1, K: 150e3 }) });
  const p = o.P;
  assert.ok(p.E >= 20e3 && p.E < p.H1 && p.H1 < p.K && p.K <= 300e3 && (!p.H2 || (p.H2 > p.H1 && p.H2 < p.K)));
  for (const k of ['E', 'H1', 'K']) assert.strictEqual(p[k] % 10e3, 0);
  for (const k of ['pe', 'p1', 'p2']) assert.ok(p[k] >= 0 && p[k] <= 8);
  assert.ok(o.pings <= 8 * 1 && o.evals > 0 && o.usd <= run(mk(30), null, NONE).usd);
});
test('0 pings: hybrid tier compacts at once, extend tier does nothing', () => {
  const h = run(mk(30), null, P({ H1: 50e3, p1: 0, K: 200e3 }));
  assert.strictEqual(h.pings, 0); assert.strictEqual(h.compacts, 1);
  const e = run(mk(30), null, P({ E: 50e3, pe: 0, M: 8 }));
  assert.strictEqual(e.pings + e.compacts, 0);
});
// two sessions: a compacted gap with carry-over and an extended gap
const mk2 = () => {
  const s = mk(30); s.bySess[0][0].nAfter = 5; s.bySess[0][0].obsRed = 0;
  s.bySess.push([{ ...s.bySess[0][0], C0: 60e3, Cobs: 60e3, g: 8, nAfter: 0 }]);
  return s;
};
test('breakdown: AC immediate + compounded + extender = savings vs none', () => {
  for (const carry of [true, false]) {
    const s = mk2(), none = run(s, null, NONE, { carry }), r = run(s, null, P({ E: 50e3, pe: 3, H1: 80e3, p1: 1, K: 200e3, M: 8 }), { carry });
    assert.ok(Math.abs(r.saved - (none.usd - r.usd)) < 1e-9);
    assert.ok(Math.abs(r.br.imm + r.br.comp + r.br.cle - r.saved) < 1e-9);
    assert.ok(r.br.cle > 0 && r.br.imm > 0, 'both levers save here');
  }
});
test('markers: "no ping needed" gap gets no action and its avoided cost is reported', () => {
  const s = mk(30); s.bySess[0][0].mk = 'skip';
  const Pe = P({ E: 50e3, pe: 8, M: 8 }), r = run(s, null, Pe), off = run(s, null, Pe, { markers: false });
  assert.strictEqual(r.pings, 0); assert.strictEqual(r.nSkip, 1);
  assert.ok(Math.abs(r.br.mk - (7 * rd - (cold - rd))) < 1e-9, 'pings would have cost 7 reads, saved a cold rewrite');
  assert.strictEqual(off.pings, 7); assert.strictEqual(off.nSkip, 0);
  s.bySess[0][0].sess = { f: 'p/abc.jsonl' };
  const l = run(s, null, Pe, { list: true });
  assert.strictEqual(l.skips.length, 1); assert.strictEqual(l.skips[0].tier, 'extend');
  const h = run(s, null, P({ H1: 50e3, p1: 2, K: 200e3 }));
  assert.strictEqual(h.pings, 0); assert.strictEqual(h.compacts, 0, 'hybrid: session finished, no compact');
  assert.strictEqual(run(s, null, P({ K: 90e3 })).compacts, 0, 'auto-compact tier: finished, no compact');
});
test('away rule: pings stop once the PC has been idle for away minutes; a hybrid compacts instead', () => {
  const s = mk(30), Pe = P({ E: 50e3, pe: 8, M: 8 });
  s.bySess[0][0].since = 0;
  assert.strictEqual(run(s, null, Pe, { away: 15 }).pings, 3);   // pings at 4, 8, 12 min; idle 16 >= 15 at the 4th
  s.bySess[0][0].since = 11;
  assert.strictEqual(run(s, null, Pe, { away: 15 }).pings, 0, 'left 11 min before the turn ended');
  const h = run(s, null, P({ H1: 50e3, p1: 2, K: 200e3 }), { away: 15 });
  assert.strictEqual(h.pings, 0); assert.strictEqual(h.compacts, 1);
  assert.strictEqual(run(s, null, Pe).pings, 7, 'away off');
});
