// Period ranges for the dashboard, local time. range(period, offset, custom, now) -> {from, to, label, canNext}
// from inclusive, to exclusive (Date). Loaded by the webview (window.Periods) and by node tests (module.exports).
(function (g) {
  'use strict';
  const DAY = 864e5;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day0 = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const fmt = d => `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  function isoWeek(d) {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
    return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
  }
  const PERIODS = [['today', 'Today'], ['week', 'This week'], ['last7', 'Last 7 days'], ['month', 'Current month'],
    ['last30', 'Last 30 days'], ['ytd', 'Year to date'], ['custom', 'Custom range']];

  function range(period, offset, custom, now) {
    now = now || new Date(); offset = offset || 0;
    const today = day0(now), tomorrow = addDays(today, 1);
    switch (period) {
      case 'today': { const d = addDays(today, offset); return { from: d, to: addDays(d, 1), label: fmt(d), canNext: offset < 0 }; }
      case 'week': {
        const mon = addDays(today, -((today.getDay() + 6) % 7) + 7 * offset), sun = addDays(mon, 6);
        const span = mon.getMonth() === sun.getMonth() ? `${mon.getDate()}–${fmt(sun)}` : `${fmt(mon)} – ${fmt(sun)}`;
        return { from: mon, to: addDays(mon, 7), label: `Week ${isoWeek(mon)} · ${span}`, canNext: offset < 0 };
      }
      case 'last7': return { from: addDays(today, -6), to: tomorrow, label: `${fmt(addDays(today, -6))} – ${fmt(today)}`, canNext: false };
      case 'month': {
        const from = new Date(today.getFullYear(), today.getMonth() + offset, 1);
        const to = new Date(from.getFullYear(), from.getMonth() + 1, 1);
        return { from, to, label: `${MONTHS[from.getMonth()]} ${from.getFullYear()}`, canNext: offset < 0 };
      }
      case 'last30': return { from: addDays(today, -29), to: tomorrow, label: `${fmt(addDays(today, -29))} – ${fmt(today)}`, canNext: false };
      case 'ytd': {   // offset < 0: that whole past year
        const from = new Date(today.getFullYear() + offset, 0, 1);
        if (offset < 0) return { from, to: new Date(from.getFullYear() + 1, 0, 1), label: `${fmt(from)} – 31 Dec ${from.getFullYear()}`, canNext: true };
        return { from, to: tomorrow, label: `${fmt(from)} – ${fmt(today)}`, canNext: false };
      }
      case 'custom': {
        const p = s => { const [y, m, d] = String(s || '').split('-').map(Number); return y ? new Date(y, m - 1, d) : null; };
        let a = p(custom && custom.from) || today, b = p(custom && custom.to) || today;
        if (b < a) [a, b] = [b, a];
        return { from: a, to: addDays(b, 1), label: `${fmt(a)} – ${fmt(b)}`, canNext: false };
      }
    }
    throw new Error('unknown period ' + period);
  }
  // Chart grouping. auto: per month above 5 months, per week above 5 weeks, else per day.
  function autoUnit(from, to) {
    const months = (to.getFullYear() - from.getFullYear()) * 12 + to.getMonth() - from.getMonth() + (to.getDate() > 1 ? 1 : 0);
    return months > 5 ? 'month' : (to - from) / DAY > 35 ? 'week' : 'day';
  }
  // -> [{from, to, label, tip}] covering [from, to); weeks start Monday, months on the 1st, both clipped to the range.
  function buckets(from, to, unit) {
    const out = [], years = from.getFullYear() !== addDays(to, -1).getFullYear();
    let a = from;
    while (a < to) {
      let b;
      if (unit === 'month') b = new Date(a.getFullYear(), a.getMonth() + 1, 1);
      else if (unit === 'week') b = addDays(a, 7 - (a.getDay() + 6) % 7);
      else b = addDays(a, 1);
      if (b > to) b = to;
      const last = addDays(b, -1), dm = `${a.getDate()} ${MONTHS[a.getMonth()]}`;
      out.push(unit === 'month' ? { from: a, to: b, label: MONTHS[a.getMonth()] + (years ? ` ${String(a.getFullYear()).slice(2)}` : ''), tip: `${MONTHS[a.getMonth()]} ${a.getFullYear()}` }
        : unit === 'week' ? { from: a, to: b, label: dm, tip: `Week ${isoWeek(a)} · ${fmt(a)} – ${fmt(last)}` }
          : { from: a, to: b, label: dm, tip: `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][a.getDay()]} ${fmt(a)}` });
      a = b;
    }
    return out;
  }
  // Name of a navigable period at an offset, shown between its chevrons:
  // Today > Yesterday > 23rd Nov 2026; This week > Last week > Week 46; Current month > October (> December 2025).
  const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const ord = n => n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  function navLabel(period, offset, now) {
    now = now || new Date(); offset = offset || 0;
    const r = range(period, offset, null, now);
    if (period === 'today') return offset === 0 ? 'Today' : offset === -1 ? 'Yesterday' : `${ord(r.from.getDate())} ${MONTHS[r.from.getMonth()]} ${r.from.getFullYear()}`;
    if (period === 'week') return offset === 0 ? 'This week' : offset === -1 ? 'Last week' : `Week ${isoWeek(r.from)}` + (r.from.getFullYear() !== now.getFullYear() ? ` ${r.from.getFullYear()}` : '');
    if (period === 'month') return offset === 0 ? 'Current month' : FULL[r.from.getMonth()] + (r.from.getFullYear() !== now.getFullYear() ? ` ${r.from.getFullYear()}` : '');
    if (period === 'ytd' && offset) return String(r.from.getFullYear());
    return PERIODS.find(p => p[0] === period)[1];
  }
  // Offset (<= 0) of the day / week / month / year containing date, for the period pickers.
  function offsetFor(period, date, now) {
    const today = day0(now || new Date()), d = day0(date), mon = x => addDays(x, -((x.getDay() + 6) % 7));
    const o = period === 'today' ? Math.round((d - today) / DAY)
      : period === 'week' ? Math.round((mon(d) - mon(today)) / (7 * DAY))
        : period === 'month' ? (d.getFullYear() - today.getFullYear()) * 12 + d.getMonth() - today.getMonth()
          : d.getFullYear() - today.getFullYear();
    return Math.min(0, o);
  }
  const api = { PERIODS, range, isoWeek, autoUnit, buckets, navLabel, offsetFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else g.Periods = api;
})(this);
