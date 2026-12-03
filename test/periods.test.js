'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { range } = require('../media/periods');

const NOW = new Date(2026, 10, 16, 15, 0); // Mon 16 Nov 2026
const ymd = d => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const span = r => [ymd(r.from), ymd(r.to)];

test('today', () => assert.deepStrictEqual(span(range('today', 0, null, NOW)), ['2026-11-16', '2026-11-17']));
test('day offset steps back, next only when in the past', () => {
  const r = range('today', -1, null, NOW);
  assert.deepStrictEqual(span(r), ['2026-11-15', '2026-11-16']);
  assert.strictEqual(r.canNext, true);
  assert.strictEqual(range('today', 0, null, NOW).canNext, false);
  assert.deepStrictEqual(span(range('today', -16, null, NOW)), ['2026-10-31', '2026-11-1']);
});
test('this week is Mon-Sun, next disabled', () => {
  const r = range('week', 0, null, NOW);
  assert.deepStrictEqual(span(r), ['2026-11-16', '2026-11-23']);
  assert.strictEqual(r.canNext, false);
  assert.match(r.label, /^Week 47 · 16–22 Nov 2026$/);
});
test('previous week crossing a month and a year', () => {
  assert.deepStrictEqual(span(range('week', -1, null, NOW)), ['2026-11-9', '2026-11-16']);
  const r = range('week', 0, null, new Date(2026, 0, 2)); // Fri 2 Jan 2026 -> week of Mon 29 Dec 2025
  assert.deepStrictEqual(span(r), ['2025-12-29', '2026-1-5']);
  assert.match(r.label, /29 Dec 2025 – 4 Jan 2026/);
  assert.strictEqual(range('week', -1, null, NOW).canNext, true);
});
test('last 7 / 30 days include today', () => {
  assert.deepStrictEqual(span(range('last7', 0, null, NOW)), ['2026-11-10', '2026-11-17']);
  assert.deepStrictEqual(span(range('last30', 0, null, NOW)), ['2026-10-18', '2026-11-17']);
});
test('month with arrows across a year', () => {
  assert.deepStrictEqual(span(range('month', 0, null, NOW)), ['2026-11-1', '2026-12-1']);
  const r = range('month', -11, null, NOW);
  assert.deepStrictEqual(span(r), ['2025-12-1', '2026-1-1']);
  assert.strictEqual(r.label, 'Dec 2025');
});
test('year to date', () => assert.deepStrictEqual(span(range('ytd', 0, null, NOW)), ['2026-1-1', '2026-11-17']));
test('custom range is inclusive and order-proof', () => {
  assert.deepStrictEqual(span(range('custom', 0, { from: '2026-11-05', to: '2026-11-01' }, NOW)), ['2026-11-1', '2026-11-6']);
  assert.deepStrictEqual(span(range('custom', 0, {}, NOW)), ['2026-11-16', '2026-11-17']);
});

test('auto grouping: day up to 5 weeks, week above, month above 5 months', () => {
  const { autoUnit } = require('../media/periods');
  const d = (m, day) => new Date(2026, m, day);
  assert.strictEqual(autoUnit(d(10, 1), d(11, 1)), 'day');      // a month
  assert.strictEqual(autoUnit(d(9, 1), d(10, 18)), 'week');      // ~7 weeks
  assert.strictEqual(autoUnit(d(5, 1), d(10, 18)), 'month');     // 6 months
  assert.strictEqual(autoUnit(d(6, 1), d(11, 1)), 'week');       // exactly 5 months
});

test('buckets: weeks start Monday and are clipped; months on the 1st', () => {
  const { buckets } = require('../media/periods');
  const w = buckets(new Date(2026, 10, 1), new Date(2026, 10, 18), 'week'); // Sun 1 Nov .. Tue 17 Nov
  assert.deepStrictEqual(w.map(b => [ymd(b.from), ymd(b.to)]), [['2026-11-1', '2026-11-2'], ['2026-11-2', '2026-11-9'], ['2026-11-9', '2026-11-16'], ['2026-11-16', '2026-11-18']]);
  assert.match(w[1].tip, /^Week 45 · 2 Nov 2026 – 8 Nov 2026$/);
  const m = buckets(new Date(2025, 11, 15), new Date(2026, 1, 1), 'month');
  assert.deepStrictEqual(m.map(b => b.label), ['Dec 25', 'Jan 26']);
  assert.strictEqual(buckets(new Date(2026, 10, 16), new Date(2026, 10, 17), 'day')[0].label, '16 Nov');
});

test('nav label changes with the offset', () => {
  const { navLabel } = require('../media/periods');
  assert.deepStrictEqual([0, -1, -2, -13].map(o => navLabel('today', o, NOW)), ['Today', 'Yesterday', '14th Nov 2026', '3rd Nov 2026']);
  assert.deepStrictEqual([0, -1, -2].map(o => navLabel('week', o, NOW)), ['This week', 'Last week', 'Week 45']);
  assert.deepStrictEqual([0, -1, -11].map(o => navLabel('month', o, NOW)), ['Current month', 'October', 'December 2025']);
  assert.strictEqual(navLabel('last7', 0, NOW), 'Last 7 days');
  assert.strictEqual(navLabel('today', -5, new Date(2026, 10, 16)), '11th Nov 2026');
});

test('offsetFor (period pickers) and year-to-date offsets', () => {
  const { offsetFor, range, navLabel } = require('../media/periods');
  const now = new Date(2026, 11, 2); // Wed 2 Dec 2026
  assert.strictEqual(offsetFor('today', new Date(2026, 10, 30), now), -2);
  assert.strictEqual(offsetFor('today', new Date(2026, 11, 5), now), 0, 'future clamps to today');
  assert.strictEqual(offsetFor('week', new Date(2026, 10, 29), now), -1);   // Sun 29 Nov = previous ISO week
  assert.strictEqual(offsetFor('week', new Date(2026, 10, 30), now), 0);    // Mon 30 Nov = this week
  assert.strictEqual(offsetFor('month', new Date(2025, 11, 31), now), -12);
  const y = range('ytd', -1, null, now);
  assert.deepStrictEqual([ymd(y.from), ymd(y.to), y.canNext], ['2025-1-1', '2026-1-1', true]);
  assert.strictEqual(navLabel('ytd', -1, now), '2025');
  assert.strictEqual(range('ytd', 0, null, now).canNext, false);
});
