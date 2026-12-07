/* global acquireVsCodeApi, Periods */
'use strict';
const vsc = acquireVsCodeApi();
const st = Object.assign({ tab: 'overview', sub: 'thr', period: 'today', offset: 0, custom: { from: '', to: '' }, sort: ['cost', -1], group: 'auto', show: 'value', chart: 'stack', sim: { days: 30, P: null, carry: true, markers: true, result: null, running: false, err: '' } }, vsc.getState() || {});
if (st.tab === 'simulator') { st.tab = 'settings'; st.sub = 'sim'; }   // 0.5 state: the simulator was a tab
st.sim.running = false; if (st.sim.markers == null) st.sim.markers = true;
let D = null, LIVE = null, LIVES = [], MK = null;   // LIVES: one entry per active session (pills), LIVE: the one shown in Details; MK: gaps skipped by "no ping needed" lines
const save = () => vsc.setState(st);
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = n => n == null ? '?' : Math.abs(n) >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n));
const usd = n => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(Math.abs(n) >= 100 ? 0 : 2);
const sgn = v => v < 0 ? 'neg' : 'pos';
const mmss = ms => { const s = Math.max(0, Math.round(ms / 1e3)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Token types in fixed order (identity never depends on rank), the user's order: input blue, misses red, hit golden, output purple.
const TYPES = [['in', 'Input Tokens', 's4'], ['w5m', 'Cache Miss (Write)', 's2'], ['w1h', 'Cache Miss 1h (Write)', 's3'], ['read', 'Cache Hit (Read)', 's1'], ['out', 'Output Tokens', 's5']];
const SAVINGS = [['compact', 'Auto-compact', 'svs'], ['extend', 'Cache Life Extender', 's1'], ['pony', 'Ponytail', 's5'], ['marker', 'No-ping marker', 's4']];
const TABS = [['overview', 'Token Usage'], ['savings', 'Savings'], ['sessions', 'Sessions']];

function price(model) {
  const P = D.prices;
  if (P[model]) return P[model];
  return /opus/.test(model || '') ? P['claude-opus-5-5'] : /fable|mythos/.test(model || '') ? P['claude-fable-5-2'] : P['claude-sonnet-5-5'];
}
const costOf = (u, model) => { const p = price(model), c = {}; let t = 0; for (const [k] of TYPES) { c[k] = (u[k] || 0) * p[k] / 1e6; t += c[k]; } c.total = t; return c; };

// ---- period ----
const firstDay = () => D && D.buckets.length ? D.buckets.reduce((m, b) => b.d < m ? b.d : m, D.buckets[0].d) : ymd(new Date());
// Custom range not set yet: cover all available data (earliest usage day -> today).
function rng() {
  const c = st.custom.from || !D || !D.buckets.length ? st.custom : { from: firstDay(), to: st.custom.to };
  return Periods.range(st.period, st.offset, c);
}
function inRange(r, dayStr) { return dayStr >= ymd(r.from) && dayStr < ymd(r.to); }
function inRangeTs(r, ts) { const t = new Date(ts); return t >= r.from && t < r.to; }

// Navigable periods get chevrons beside them; the active day / week / month label opens a picker, and a ↺ chip jumps back.
const NAV = /^(today|week|month|ytd)$/, PICK = { today: 'day', week: 'week', month: 'month', ytd: 'year' };
// In-page picker: input.showPicker() throws in VS Code's cross-origin webview iframe, so the native pickers never opened there.
// kind day | week | month | year; value = the Date shown as selected; onPick(Date) gets the first day of the picked day / week / month / year.
const pop = $('#pop'), MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2026, i, 1).toLocaleString('en', { month: 'short' }));
let popS = null;
function openPop(kind, anchor, value, onPick, keepFocus) {
  const v = new Date(value);
  popS = { kind, anchor, value: v, onPick, view: new Date(v.getFullYear(), kind === 'month' ? 0 : v.getMonth(), 1) };
  drawPop(); pop.classList.remove('hidden');
  const a = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(a.left, innerWidth - pop.offsetWidth - 8)) + 'px'; pop.style.top = (a.bottom + 4) + 'px';
  if (!keepFocus) (pop.querySelector('.pg button.sel') || pop.querySelector('.pg button:not(:disabled)') || pop).focus();
}
const closePop = () => { popS = null; pop.classList.add('hidden'); };
function drawPop() {
  const { kind, value, view } = popS, lo = new Date(firstDay() + 'T00:00'), hi = new Date(), sod = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const btn = (d, txt, cls, dis) => `<button data-t="${+d}" class="${cls}"${dis ? ' disabled' : ''}>${txt}</button>`;
  let head, grid;
  if (kind === 'year') {
    head = 'Year';
    grid = `<div class="pg mo" style="grid-template-columns:repeat(3,auto)">${Array.from({ length: hi.getFullYear() - lo.getFullYear() + 1 }, (_, i) => hi.getFullYear() - i).map(y => btn(new Date(y, 0, 1), y, y === value.getFullYear() ? 'sel' : '')).join('')}</div>`;
  } else if (kind === 'month') {
    head = `<button data-m="-12" aria-label="Previous year">‹</button><span>${view.getFullYear()}</span><button data-m="12" aria-label="Next year">›</button>`;
    grid = `<div class="pg mo" style="grid-template-columns:repeat(4,auto)">${MONTHS.map((m, i) => { const d = new Date(view.getFullYear(), i, 1); return btn(d, m, d.getFullYear() === value.getFullYear() && i === value.getMonth() ? 'sel' : '', d > hi || new Date(view.getFullYear(), i + 1, 0) < lo); }).join('')}</div>`;
  } else {   // day / week: Monday-first month grid; week mode adds ISO week numbers and picks whole rows
    const wk = kind === 'week', start = new Date(view.getFullYear(), view.getMonth(), 1 - (view.getDay() + 6) % 7), selMon = sod(new Date(value.getFullYear(), value.getMonth(), value.getDate() - (value.getDay() + 6) % 7));
    head = `<button data-m="-1" aria-label="Previous month">‹</button><span>${view.toLocaleString('en', { month: 'long', year: 'numeric' })}</span><button data-m="1" aria-label="Next month">›</button>`;
    let cells = (wk ? '<span>Wk</span>' : '') + ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => `<span>${x}</span>`).join('');
    for (let w = 0; w < 6; w++) {
      const mon = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7 * w);
      if (w && mon.getMonth() !== view.getMonth()) break;
      if (wk) cells += btn(mon, Periods.isoWeek(mon), 'wn' + (+mon === +selMon ? ' sel' : ''), mon > hi || new Date(+mon + 6 * 864e5) < lo);
      for (let i = 0; i < 7; i++) {
        const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i), sel = wk ? +mon === +selMon : +d === +sod(value);
        cells += btn(wk ? mon : d, d.getDate(), (d.getMonth() !== view.getMonth() ? 'out' : '') + (sel ? ' sel' : ''), d > hi || d < lo);
      }
    }
    grid = `<div class="pg${wk ? ' wk' : ''}" style="grid-template-columns:repeat(${wk ? 8 : 7},auto)">${cells}</div>`;
  }
  pop.innerHTML = `<div class="ph">${head}</div>${grid}`;
  pop.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { popS.view = new Date(view.getFullYear(), view.getMonth() + +b.dataset.m, 1); drawPop(); });
  pop.querySelectorAll('[data-t]').forEach(b => b.onclick = () => { const f = popS.onPick; closePop(); f(new Date(+b.dataset.t)); });
}
pop.addEventListener('keydown', e => {
  if (e.key === 'Escape') { const a = popS && popS.anchor; closePop(); if (a) a.focus(); return; }
  const bs = [...pop.querySelectorAll('.pg button:not(:disabled)')], i = bs.indexOf(document.activeElement);
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: popS.kind === 'month' ? -4 : popS.kind === 'year' ? -3 : -7, ArrowDown: popS.kind === 'month' ? 4 : popS.kind === 'year' ? 3 : 7 }[e.key];
  if (step && i >= 0) { e.preventDefault(); (bs[Math.max(0, Math.min(bs.length - 1, i + step))] || bs[i]).focus(); }
});
document.addEventListener('mousedown', e => {
  if (popS && !pop.contains(e.target) && !popS.anchor.contains(e.target)) closePop();
  if (menuS && !menu.contains(e.target) && !e.target.closest('.pill')) closeMenu();
});
const RESET = { today: '↺ Today', week: '↺ This week', month: '↺ This month', ytd: '↺ This year' };
function renderPeriod() {
  const r = rng(), off = /^(live|settings)$/.test(st.tab), canPrev = st.period !== 'ytd' || firstDay() < ymd(r.from);
  $('#periods').innerHTML = Periods.PERIODS.map(([k, l]) => {
    if (k !== st.period) return `<button data-k="${k}">${l}</button>`;
    if (!NAV.test(k)) return `<button data-k="${k}" class="on" aria-pressed="true">${l}</button>`;
    const lab = esc(Periods.navLabel(k, st.offset));
    return `<button class="chev" data-nav="-1" aria-label="Previous"${canPrev ? '' : ' disabled title="No earlier data"'}>‹</button>` +
      `<button class="on pick" data-pick="${k}" aria-pressed="true" title="Pick a ${{ today: 'date', week: 'week', month: 'month', ytd: 'year' }[k]}">${lab}</button>` +
      `<button class="chev" data-nav="1" aria-label="Next"${r.canNext ? '' : ' disabled'}>›</button>`;
  }).join('');
  // second click on the active Custom range opens its first date picker
  $('#periods').querySelectorAll('button[data-k]').forEach(b => b.onclick = () => { if (b.dataset.k === 'custom' && st.period === 'custom') return pickRange('from'); st.period = b.dataset.k; st.offset = 0; save(); render(); });
  $('#periods').querySelectorAll('button[data-nav]').forEach(b => b.onclick = () => { st.offset = Math.min(0, st.offset + +b.dataset.nav); save(); render(); });
  $('#periods').querySelectorAll('button[data-pick]').forEach(b => b.onclick = () => {
    if (popS && popS.anchor === b) return closePop();
    openPop(PICK[st.period], b, r.from, d => { st.offset = Periods.offsetFor(st.period, d); save(); render(); });
  });
  $('#custom').classList.toggle('hidden', st.period !== 'custom');
  if (st.period === 'custom') {
    // never rewrite the input being typed in: setting .value sends the caret back to the first field (day)
    const setV = (el, v) => { if (el !== document.activeElement) el.value = v; };
    setV($('#cFrom'), st.custom.from || ymd(r.from)); setV($('#cTo'), st.custom.to || ymd(new Date(r.to - 864e5)));
    $('#cFrom').min = $('#cTo').min = firstDay(); $('#cFrom').max = $('#cTo').max = ymd(new Date());
  }
  $('#rangeLabel').innerHTML = (st.offset && NAV.test(st.period) ? `<button class="chip" id="reset">${RESET[st.period]}</button> ` : '') + esc(r.label);
  if ($('#reset')) $('#reset').onclick = () => { st.offset = 0; save(); render(); };
  $('#periodRow').classList.toggle('off', off);
  $('#periodRow').setAttribute('aria-disabled', off);
}
// Custom range: pick From, then the To picker opens by itself (To never before From)
function pickRange(which, keepFocus) {   // keepFocus: the date input keeps the caret, so the text stays editable
  const r = rng(), cur = { from: st.custom.from || ymd(r.from), to: st.custom.to || ymd(new Date(r.to - 864e5)) };
  openPop('day', $(which === 'from' ? '#cFrom' : '#cTo'), new Date(cur[which] + 'T00:00'), d => {
    cur[which] = ymd(d);
    if (cur.to < cur.from) cur[which === 'from' ? 'to' : 'from'] = cur[which];
    st.custom = cur; save(); render();
    if (which === 'from') pickRange('to', true);
  }, keepFocus);
}
$('#cFrom').onchange = $('#cTo').onchange = e => {   // typed dates: the open picker follows them
  const open = popS && popS.anchor === e.target, v = e.target.value;
  if (!v || v < e.target.min || v > e.target.max) return;   // half-typed (e.g. year 0002 while typing 2026): wait for the full date
  st.custom = { from: $('#cFrom').value, to: $('#cTo').value }; save(); render();
  if (open) pickRange(e.target.id === 'cFrom' ? 'from' : 'to', true);
};
$('#cFrom').onclick = e => { e.preventDefault(); if (!(popS && popS.anchor === e.target)) pickRange('from', true); }; $('#cTo').onclick = e => { e.preventDefault(); if (!(popS && popS.anchor === e.target)) pickRange('to', true); };
$('#refresh').onclick = () => { $('#gen').textContent = 'refreshing…'; vsc.postMessage({ type: 'refresh' }); };
const go = t => { st.tab = t; save(); render(); };
$('#gear').onclick = () => go(st.tab === 'settings' ? 'overview' : 'settings');
// Theme: auto (follows VS Code) -> light -> dark
const THEMES = { auto: ['Theme: follows VS Code. Click for light', '<path d="M12 3a9 9 0 1 0 0 18z" fill="currentColor"/><circle cx="12" cy="12" r="9"/>'],
  light: ['Theme: light. Click for dark', '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'],
  dark: ['Theme: dark. Click to follow VS Code', '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'] };
function applyTheme() {
  const t = THEMES[st.theme] ? st.theme : 'auto';
  document.body.classList.toggle('t-light', t === 'light'); document.body.classList.toggle('t-dark', t === 'dark');
  $('#theme').title = THEMES[t][0]; $('#theme').setAttribute('aria-label', THEMES[t][0]);
  $('#theme').innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">${THEMES[t][1]}</svg>`;
}
$('#theme').onclick = () => { st.theme = { auto: 'light', light: 'dark', dark: 'auto' }[st.theme] || 'light'; save(); applyTheme(); render(); };
applyTheme();

// ---- session pills: one per active session (current first). The pill says the status, the menu changes the next action.
const band = left => left <= 0 ? 'cold' : left < 60e3 ? 'low' : left < 180e3 ? 'mid' : 'high';
const PLAN = { ping: 'Ping', hybrid: 'Ping, then auto-compact', compact: 'Auto-compact', finished: 'Finished' };
function pillState(L) {
  const left = L.fresh ? 0 : L.warmUntil - Date.now(), inMs = L.nextAt ? L.nextAt - Date.now() : -1;
  if (L.fresh) return { txt: 'New session · no request yet', dot: '', tip: 'New Claude Code session: no request yet', fin: false };
  const name = (L.title || L.sid || '').slice(0, 120), warm = left > 0 ? 'warm ' + mmss(left) : 'cold';
  if (L.ended) return { txt: `✓ Session finished · ${fmt(L.ctx)} · ${L.ended.how}`, dot: 'cold', tip: `${name}\n✓ Session finished: ${L.ended.how}\nWhy: ${L.ended.why}`, fin: true };
  const what = L.paused ? 'Paused' : (PLAN[L.plan] || 'Waiting') + (inMs > 0 ? ' ' + mmss(inMs) : '');
  return { txt: `${what} · ${fmt(L.ctx)} · ${warm}`, dot: band(left), tip: `${name}\nNext: ${L.paused ? 'paused in this window' : L.why || 'nothing planned'}\nContext ${fmt(L.ctx)}, cache ${left > 0 ? 'warm for ' + mmss(left) : 'cold'}`, fin: false };
}
function pills() {
  const box = $('#pills'), list = LIVES.length ? LIVES : [null];
  if (box.children.length !== list.length || box.dataset.k !== list.map(L => L ? L.sid || 'new' : '-').join()) {
    box.dataset.k = list.map(L => L ? L.sid || 'new' : '-').join();
    box.innerHTML = list.map((L, i) => `<button class="pill" data-i="${i}" aria-haspopup="menu" aria-expanded="false"><span class="dot"></span><span class="tx"></span><span class="cv" aria-hidden="true">▾</span></button>`).join('');
    box.querySelectorAll('.pill').forEach(b => b.onclick = () => { const L = LIVES[+b.dataset.i]; if (menuS && menuS.btn === b) closeMenu(); else if (L) openMenu(b, L); });
  }
  box.querySelectorAll('.pill').forEach((b, i) => {
    const L = list[i];
    if (!L) { b.querySelector('.tx').textContent = 'No session'; b.title = 'No Claude Code session in this workspace'; b.disabled = true; b.querySelector('.cv').hidden = true; return; }
    const p = pillState(L);
    b.disabled = false; b.querySelector('.tx').textContent = p.txt; b.title = p.tip; b.querySelector('.dot').className = 'dot ' + p.dot;
    b.classList.toggle('fin', p.fin); b.classList.toggle('cur', !!L.current && LIVES.length > 1); b.querySelector('.cv').hidden = false;
  });
}
const menu = $('#menu');
let menuS = null;
function openMenu(btn, L) {
  closeMenu(); closePop();
  const p = pillState(L), lit = { ping: 'ping', hybrid: 'ping', compact: 'compact', finished: 'finished' }[L.plan], fix = p.fin || L.fresh || L.paused;
  const item = (k, label, sub) => `<button role="menuitemradio" aria-checked="${lit === k}" data-p="${k}"${fix ? ' disabled' : ''}><span class="ck">${lit === k ? '✓' : ''}</span>${label}${sub ? `<small>${sub}</small>` : ''}</button>`;
  menu.innerHTML = `<div class="mh"><b>${esc((L.title || L.sid || 'New session').slice(0, 120))}</b><span>${esc(p.fin ? `${L.ended.how}. Why: ${L.ended.why}` : L.fresh ? 'No request yet' : 'Next: ' + (L.why || 'nothing planned'))}</span></div>` +
    item('ping', 'Ping', '30 s before expiry') + item('compact', 'Auto-compact') + item('finished', 'Finished', 'no ping, no compact') +
    `<hr><button role="menuitem" data-a="open"${L.sid ? '' : ' disabled'}><span class="ck"></span>Open session</button><button role="menuitem" data-a="details"${L.sid ? '' : ' disabled'}><span class="ck"></span>Details</button>`;
  menu.classList.remove('hidden');
  const a = btn.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(a.left, innerWidth - menu.offsetWidth - 8)) + 'px'; menu.style.top = (a.bottom + 4) + 'px';
  menuS = { btn, sid: L.sid }; btn.setAttribute('aria-expanded', 'true');
  menu.querySelectorAll('[data-p]').forEach(b => b.onclick = () => {
    if (b.dataset.p !== lit) { vsc.postMessage({ type: 'plan', plan: b.dataset.p, sid: L.sid }); L.plan = b.dataset.p; L.why = 'your choice'; L.nextAt = 0; }
    closeMenu(); pills();
  });
  menu.querySelector('[data-a=open]').onclick = () => { vsc.postMessage({ type: 'open', sid: L.sid }); closeMenu(); };
  menu.querySelector('[data-a=details]').onclick = () => { st.sel = L.sid; closeMenu(); go('live'); };
  (menu.querySelector('button:not(:disabled)') || menu).focus();
}
function closeMenu() { if (!menuS) return; menuS.btn.setAttribute('aria-expanded', 'false'); menuS = null; menu.classList.add('hidden'); }
menu.addEventListener('keydown', e => {
  const bs = [...menu.querySelectorAll('button:not(:disabled)')], i = bs.indexOf(document.activeElement);
  if (e.key === 'Escape') { const b = menuS && menuS.btn; closeMenu(); if (b) b.focus(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); bs[(i + (e.key === 'ArrowDown' ? 1 : bs.length - 1)) % bs.length].focus(); }
});

// ---- aggregation ----
function agg(r) {
  const tot = { tok: {}, cost: {}, n: 0 }, days = {}, models = {}, projects = {}, sess = {};
  for (const [k] of TYPES) { tot.tok[k] = 0; tot.cost[k] = 0; }
  tot.cost.total = 0;
  for (const b of D.buckets) {
    if (!inRange(r, b.d)) continue;
    const c = costOf(b, b.model);
    tot.n += b.n;
    for (const [k] of TYPES) { tot.tok[k] += b[k]; tot.cost[k] += c[k]; }
    tot.cost.total += c.total;
    const day = days[b.d] = days[b.d] || { total: 0, tk: { read: 0, w5m: 0, w1h: 0, in: 0 } }; for (const [k] of TYPES) day[k] = (day[k] || 0) + c[k]; day.total += c.total; for (const k in day.tk) day.tk[k] += b[k];
    const add = (o, key) => { const x = o[key] = o[key] || { cost: 0, tok: 0, n: 0 }; x.cost += c.total; x.tok += b.in + b.out + b.w5m + b.w1h + b.read; x.n += b.n; };
    add(models, b.model); add(projects, b.project);
    const m = models[b.model]; m.tk = m.tk || {}; m.ck = m.ck || {}; for (const [k] of TYPES) { m.tk[k] = (m.tk[k] || 0) + b[k]; m.ck[k] = (m.ck[k] || 0) + c[k]; }
    const s = sess[b.sid] = sess[b.sid] || { sid: b.sid, project: b.project, n: 0, cost: 0, last: '', read: 0, w: 0, in: 0, out: 0, c: { read: 0, w: 0, in: 0, out: 0 } };
    s.n += b.n; s.cost += c.total; s.read += b.read; s.w += b.w5m + b.w1h; s.in += b.in; s.out += b.out; if (b.d > s.last) s.last = b.d;
    s.c.read += c.read; s.c.w += c.w5m + c.w1h; s.c.in += c.in; s.c.out += c.out;
  }
  return { tot, days, models, projects, sess };
}

// Auto-compact savings, ported from idle-compact-dashboard.py calc()
function compactCalc(r) {
  if (r.pre == null || r.post == null) return null;
  const p = price(r.model), M = 1e6, saved = r.pre - r.post, expired = r.gap == null || r.gap > 300;
  const without = r.pre * (expired ? p.w5m : p.read) / M;
  const withc = r.pre * p.read / M + r.post * p.out / M + r.post * p.w5m / M;
  const imm = without - withc, comp = saved * ((r.nw || 0) * p.w5m + (r.nr || 0) * p.read) / M;
  return { saved, expired, without, withc, imm, comp, total: imm + comp };
}

function savings(r, a) {
  const byDay = {}, dd = (k, v) => { byDay[k] = (byDay[k] || 0) + v; };
  const comps = D.compactions.filter(x => inRangeTs(r, x.ts)).map(x => Object.assign({}, x, { c: compactCalc(x) }));
  comps.forEach(x => x.c && dd(ymd(new Date(x.ts)), x.c.total));
  const compact = comps.reduce((s, x) => s + (x.c ? x.c.total : 0), 0);
  const ext = D.extender.filter(x => inRangeTs(r, x.ts));
  const outcomes = ext.filter(x => x.kind === 'outcome').map(x => { const p = price(x.model); return Object.assign({}, x, { avoided: x.saved ? x.ctx * (p.w5m - p.read) / 1e6 : 0 }); });
  outcomes.forEach(x => dd(ymd(new Date(x.ts)), x.avoided - (x.usd || 0)));
  const pingCost = outcomes.reduce((s, x) => s + (x.usd || 0), 0);
  const extend = outcomes.reduce((s, x) => s + x.avoided, 0) - pingCost;
  // Ponytail: output of coding sessions (Claude edited files) since install x r/(1-r), at each model's output price; r = the setting
  // (the A/B result is too noisy to win: -18 %..+24 % per task), shown as a reference in the Savings note
  const P = D.ponytail, rr = (P.assumed || 0) / 100;
  let ptOut = 0, pony = 0, ptTok = 0;
  if (P.since) {
    const since = ymd(new Date(P.since));
    for (const b of D.buckets) if (inRange(r, b.d) && b.d >= since && (D.meta[b.sid] || {}).coding) { ptOut += b.out; const t = rr < 1 ? b.out * rr / (1 - rr) : 0; ptTok += t; pony += t * price(b.model).out / 1e6; dd(b.d, t * price(b.model).out / 1e6); }
  }
  // "no ping needed" skips, valued by the worker with the current settings (rules cost − no-action cost, per gap)
  const mks = MK ? MK.skips.filter(x => inRangeTs(r, x.ts)) : [];
  mks.forEach(x => dd(ymd(new Date(x.ts)), x.value));
  const marker = mks.reduce((s, x) => s + x.value, 0);
  const imm = comps.reduce((s, x) => s + (x.c ? x.c.imm : 0), 0), compd = comps.reduce((s, x) => s + (x.c ? x.c.comp : 0), 0);
  return { byDay, comps, compact, imm, compd, ext, pingCost, outcomes, extend, pony, ptOut, ptTok, rr, mks, marker, total: compact + extend + pony + marker };
}

// ---- pieces ----
const tile = (l, v, s = '', cls = '') => `<div class="tile"><div class="l">${l}</div><div class="v ${cls}">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
const swatch = (c, ln) => ln ? `<i class="sw" style="height:2px;width:14px;vertical-align:3px;background:${ln === 2 ? `repeating-linear-gradient(90deg,var(--${c}) 0 4px,transparent 4px 6px)` : `var(--${c})`}"></i>` : c === 'sv' ? '<i class="hat"></i>' : `<i style="background:var(--${c})"></i>`;
const legend = list => `<div class="legend">${list.map(([, l, c, ln]) => `<span>${swatch(c, ln)}${l}</span>`).join('')}</div>`;
const tip = $('#tip');
function showTip(e, html) { tip.innerHTML = html; tip.style.display = 'block'; const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8); tip.style.left = x + 'px'; tip.style.top = (e.clientY + 14) + 'px'; }
const hideTip = () => { tip.style.display = 'none'; };

// One chart of cost by token type per day / week / month (auto: week above 5 weeks, month above 5 months), stacked or lines.
// Value = $ per column above $0 + a dotted "Savings" bar below $0 (avoided cost, 2026-12-07). Share = each type's % of that
// column's cost. Below, a 0-100% strip with % savings and cache hit ratio (own chart: lines over stacked bars read as more token types).
// Drawn at the real pixel width (no stretched text).
const GROUPS = [['auto', 'Auto'], ['day', 'Day'], ['week', 'Week'], ['month', 'Month']];
const SHOWS = [['value', 'Value'], ['share', 'Share']];
const CHARTS = [['stack', 'Stacked'], ['lines', 'Lines']];
const SV = ['sv', 'Savings', 'sv'], HIT = [0, 'Cache hit ratio', 'hr', 1], SP = [0, '% savings', 'sv', 1];
const seg = (id, list, cur) => `<div class="seg sm" id="${id}">${list.map(([k, l]) => `<button data-k="${k}" class="${k === cur ? 'on' : ''}">${l}</button>`).join('')}</div>`;
function niceStep(x) { const p = Math.pow(10, Math.floor(Math.log10(x))), f = x / p; return p * (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10); }
const usdTick = v => v >= 1000 ? '$' + (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'K' : '$' + (v < 10 && v % 1 ? v.toFixed(v < 1 ? 2 : 1) : v);
function colTop(x, y, w, h, r) { r = Math.min(r, w / 2, h); return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`; }

function mkCols(r, days, unit, sav) {
  return Periods.buckets(r.from, r.to, unit).map(b => {
    const c = Object.assign({ total: 0, sv: 0, tk: { read: 0, w5m: 0, w1h: 0, in: 0 } }, b);
    for (let d = b.from; d < b.to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const k = ymd(d), v = days[k];
      if (v) { for (const [t] of TYPES) c[t] = (c[t] || 0) + v[t]; c.total += v.total; for (const t in c.tk) c.tk[t] += v.tk[t]; }
      c.sv += sav.byDay[k] || 0;
    }
    const inp = c.tk.read + c.tk.w5m + c.tk.w1h + c.tk.in, sv = Math.max(0, c.sv);
    c.hit = inp ? c.tk.read / inp : null; c.sp = c.total ? sv / (c.total + sv) : null;
    return c;
  });
}
function dims() { const W = Math.max(320, ($('#view').clientWidth || 800) - 26), L = 52, R = 8, T = 10; return { W, L, R, T, pw: W - L - R }; }
function xAxis(cols, d, H, noLabels) {
  const slot = d.pw / cols.length, maxLab = Math.max(...cols.map(c => c.label.length)) * 6.5 + 12, every = Math.max(1, Math.ceil(maxLab / slot));
  return cols.map((c, i) => noLabels || i % every ? '' : `<text x="${Math.min(Math.max(d.L + slot * (i + 0.5), d.L + maxLab / 2 - 6), d.W - d.R - maxLab / 2 + 6)}" y="${H - 8}" class="ax" text-anchor="middle">${esc(c.label)}</text>`).join('')
    + cols.map((c, i) => `<rect class="hit" data-i="${i}" data-x="${d.L + slot * (i + 0.5)}" x="${d.L + slot * i}" y="${d.T}" width="${slot}" height="${H - d.T - 26}" fill="transparent"/>`).join('')
    + `<line class="gd" y1="${d.T}" y2="${H - 26}" stroke="var(--mut)" stroke-dasharray="3 3" style="display:none;pointer-events:none"/>`;
}
// 2px polyline per series, gaps where the value is null, dots when columns are wide enough
function lineSet(cols, d, y, series, halo) {
  const slot = d.pw / cols.length;
  return series.map(([get, col, dash]) => {
    let p = '', pen = false, dots = '';
    cols.forEach((c, i) => { const v = get(c); if (v == null) { pen = false; return; } const x = d.L + slot * (i + 0.5); p += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y(v).toFixed(1)}`; pen = true; if (slot >= 12) dots += `<circle cx="${x.toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.5" fill="var(--${col})"/>`; });
    return (halo ? `<path class="ln" d="${p}" stroke="var(--surface)" style="stroke-width:4.5px${dash ? ';stroke-dasharray:5 3' : ''}"/>` : '') + `<path class="ln" d="${p}" stroke="var(--${col})"${dash ? ' style="stroke-dasharray:5 3"' : ''}/>${dots}`;
  }).join('');
}

const usedTypes = cols => TYPES.filter(([t]) => cols.some(c => (c[t] || 0) > 0));
const svOf = c => Math.max(0, c.sv);
function barChart(cols, unit) {
  const share = st.show === 'share', lines = st.chart === 'lines', d = dims(), { W, L, R, T } = d, H = 220, B = 26, ph = H - T - B;
  const used = usedTypes(cols), spent = cols.reduce((s, c) => s + c.total, 0), saved = cols.reduce((s, c) => s + svOf(c), 0);
  // Value view: savings are avoided cost, drawn below the $0 line (cost above, savings below, one axis)
  const ser = used.concat(!share && saved > 0 ? [SV] : []), val = (c, t) => t === 'sv' ? -svOf(c) : c[t] || 0;
  const max = Math.max(...cols.map(c => lines && !share ? Math.max(...used.map(([t]) => c[t] || 0)) : c.total), 0);
  const low = share ? 0 : Math.max(...cols.map(svOf), 0);
  const step = share ? 0.25 : niceStep(Math.max(max + low, 0.01) / 4), top = share ? 1 : Math.ceil(Math.max(max, 0.01) / step) * step;
  const bot = low * 1.15; // just below the deepest saving: savings are small next to cost, a full negative tick would waste the plot
  const slot = d.pw / cols.length, bw = Math.max(1, Math.min(24, slot - 2)), y = v => T + (top - v) / (top + bot) * ph;
  let svg = `<svg width="${W}" height="${H}" role="img" aria-label="${share ? 'Cost share, % savings and cache hit ratio' : 'Cost above zero, savings below zero'} per ${unit}">`;
  for (let v = -Math.floor(bot / step + 1e-9) * step; v <= top + 1e-9; v += step) {
    const z = Math.abs(v) < 1e-9;
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--${z && bot ? 'mut' : 'line'})" stroke-width="1"/>`;
    svg += `<text x="${L - 8}" y="${y(v) + 4}" class="ax" text-anchor="end">${share ? Math.round(v * 100) + '%' : (v < -1e-9 ? '−' : '') + usdTick(+Math.abs(v).toFixed(6))}</text>`;
  }
  if (lines) svg += lineSet(cols, d, y, ser.map(([t, , col]) => [c => share ? (c.total ? c[t] / c.total : null) : val(c, t), col]));
  else cols.forEach((c, i) => {
    const cx = L + slot * (i + 0.5), x = cx - bw / 2, segs = used.filter(([t]) => (c[t] || 0) > 0);
    // each segment runs from its top down to the baseline, painted top-first so the lower ones cover the rest: no anti-aliasing seams
    let acc = 0;
    const tops = segs.map(([t]) => y(acc += share ? c[t] / c.total : c[t]));
    segs.map((s, j) => j).reverse().forEach(j => {
      const hh = y(0) - tops[j];
      if (hh >= 0.5) svg += j === segs.length - 1 ? `<path d="${colTop(x, tops[j], bw, hh, 4)}" fill="var(--${segs[j][2]})"/>` : `<rect x="${x}" y="${tops[j]}" width="${bw}" height="${hh}" fill="var(--${segs[j][2]})"/>`;
    });
    // savings hang from the $0 line, rounded end down, with the dotted outline that tells avoided cost from spend
    const sh = share ? 0 : y(-svOf(c)) - y(0);
    if (sh >= 0.5) {
      const flip = `transform="translate(0 ${2 * y(0) + sh}) scale(1 -1)"`; // colTop mirrored: rounded end at the bottom
      svg += `<path d="${colTop(x, y(0), bw, sh, 4)}" ${flip} fill="var(--sv)"/>`;
      if (sh >= 3) svg += `<path d="${colTop(x + 0.5, y(0) + 0.5, bw - 1, sh - 1, 4)}" ${flip} fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="1" stroke-dasharray="2 2"/>`;
    }
  });
  svg += xAxis(cols, d, H) + '</svg>' + legend(ser);
  // ratio strip: same x slots and crosshair, own 0-100% axis, end value labelled at the last point
  const ratios = [].concat(cols.some(c => c.hit != null) ? [HIT] : [], saved > 0 ? [SP] : []), get = col => col === 'hr' ? c => c.hit : c => c.sp;
  if (ratios.length) {
    const H2 = 108, d2 = Object.assign({}, d, { T: 26 }), ph2 = H2 - d2.T - 26 + 18, y2 = v => d2.T + ph2 - v * ph2;
    svg += `<div class="rhead">${legend(ratios)}<span class="mut">${ratios.map(([, , col]) => col === 'hr' ? 'hit = cache read / all input tokens' : '% savings = saved / (spent + saved)').join(' · ')}</span></div><svg width="${W}" height="${H2}" role="img" aria-label="Cache hit ratio and % savings per ${unit}">`;
    for (const v of [0, 0.5, 1]) svg += `<line x1="${L}" x2="${W - R}" y1="${y2(v)}" y2="${y2(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${y2(v) + 4}" class="ax" text-anchor="end">${v * 100}%</text>`;
    svg += lineSet(cols, d2, y2, ratios.map(([, , col]) => [get(col), col]));
    for (const [, l, col] of ratios) {
      const i = cols.map(get(col)).findLastIndex(v => v != null), v = get(col)(cols[i]);
      const x = L + slot * (i + 0.5), left = x < W / 2; // label grows away from the plot edge it is closest to
      svg += `<text x="${left ? x - 4 : x}" y="${y2(v) - 8}" class="ax" text-anchor="${left ? 'start' : 'end'}">${l} ${Math.round(100 * v)}%</text>`;
    }
    svg += xAxis(cols, d2, H2 + 18, true) + '</svg>';
  }
  const head = `<div class="chead"><div><div class="ctitle">${share ? 'Cost share per ' + unit : `Cost and savings, per ${unit}`}${st.group === 'auto' ? ' <span class="badge">auto</span>' : ''}</div>
    <div class="mut small">${share ? "share of each " + unit + "'s cost by token type" : `spent ${usd(spent)} · saved ${usd(saved)} · without Token Saver ${usd(spent + saved)}`}</div></div>
    <div class="ctl">${seg('grp', GROUPS, st.group)}${seg('cht', CHARTS, st.chart)}${seg('shw', SHOWS, st.show)}</div></div>`;
  return `<div class="chart">${head}${svg}</div>`;
}
function wireBars(cols) {
  const share = st.show === 'share', used = usedTypes(cols);
  const pct = (v, t) => t ? Math.round(100 * v / t) + '%' : '-', p1 = v => v == null ? '-' : Math.round(100 * v) + '%';
  const row = (col, l, v, ln) => `<div class="r"><span>${ln ? swatch(col, ln) : col === 'sv' ? '<i class="sw hat"></i>' : `<i class="sw" style="background:var(--${col})"></i>`}${l}</span><span>${v}</span></div>`;
  const ratioRows = c => row('sv', '% savings', p1(c.sp), 1) + row('hr', 'Cache hit ratio', p1(c.hit), 1);
  const tipC = c => {
    const sv = svOf(c);
    return `<b>${esc(c.tip)}</b>` + (share ? used.map(([t, l, col]) => row(col, l, pct(c[t] || 0, c.total))).join('') + ratioRows(c) + `<div class="r mut"><span>Saved / spent</span><span>${usd(sv)} / ${usd(c.total)}</span></div>`
      : used.map(([t, l, col]) => row(col, l, `${usd(c[t] || 0)} <span class="mut">${pct(c[t] || 0, c.total)}</span>`)).join('') + (sv > 0 ? row('sv', 'Savings', usd(sv)) : '') + `<div class="r"><b>Spent</b><b>${usd(c.total)}</b></div>` + (sv > 0 ? `<div class="r mut"><span>Without Token Saver</span><span>${usd(c.total + sv)}</span></div>` : '') + ratioRows(c));
  };
  const gd = document.querySelectorAll('line.gd');
  document.querySelectorAll('rect.hit').forEach(el => {
    el.onmousemove = e => { showTip(e, tipC(cols[+el.dataset.i])); gd.forEach(g => { g.setAttribute('x1', el.dataset.x); g.setAttribute('x2', el.dataset.x); g.style.display = ''; }); };
    el.onmouseleave = () => { hideTip(); gd.forEach(g => { g.style.display = 'none'; }); };
  });
  const bind = (id, key) => document.querySelectorAll(`#${id} button`).forEach(b => b.onclick = () => { st[key] = b.dataset.k; save(); render(); });
  bind('grp', 'group'); bind('shw', 'show'); bind('cht', 'chart');
}

// Flex bar, segments proportional to cost, no gaps. items [label, colour, cost, tokens]; labels = "tokens / $" under segments >= 6% wide
function splitBar(items, labels) {
  const its = items.filter(i => i[2] > 0), tot = its.reduce((s, i) => s + i[2], 0);
  if (!tot) return '<span class="mut">-</span>';
  return `<div class="sbar">${its.map(([l, col, v, tk]) => `<div class="sg" style="flex:${v}" title="${esc(l)}: ${tk == null ? '' : fmt(tk) + ' tokens · '}${usd(v)}"><i style="background:var(--${col})"></i>${labels && v / tot >= 0.06 ? `<span>${tk == null ? '' : fmt(tk) + '<br>'}${usd(v)}</span>` : ''}</div>`).join('')}</div>`;
}
function modelTable(models, total) {
  const rows = Object.entries(models).sort((x, y) => y[1].cost - x[1].cost), used = TYPES.filter(([t]) => rows.some(([, m]) => m.ck[t] > 0));
  return `<div class="wide"><table><tr><th class="l">Model</th><th>Requests</th><th>Total</th><th class="l">Share</th><th class="l" style="width:100%">Cost split <span class="mut">(tokens / $)</span></th></tr>${rows.map(([k, m]) =>
    `<tr><td class="l t">${esc(k)}</td><td>${fmt(m.n)}</td><td><b>${usd(m.cost)}</b></td><td class="l">${total ? Math.round(100 * m.cost / total) : 0}%</td><td class="l">${splitBar(TYPES.map(([t, l, c]) => [l, c, m.ck[t], m.tk[t]]), true)}</td></tr>`).join('') || '<tr><td colspan="5" class="mut l">No data</td></tr>'}</table></div>${legend(used)}`;
}
function shareTable(rows, total, head) {
  return `<table><tr><th class="l">${head}</th><th>Tokens</th><th>Requests</th><th>Cost</th><th class="l">Share</th></tr>${rows.map(([k, v]) =>
    `<tr><td class="l t">${esc(k)}</td><td>${fmt(v.tok)}</td><td>${fmt(v.n)}</td><td>${usd(v.cost)}</td><td class="l"><span class="share" style="width:${Math.round(80 * v.cost / (total || 1))}px"></span>${total ? Math.round(100 * v.cost / total) : 0}%</td></tr>`).join('') || '<tr><td colspan="5" class="mut l">No data</td></tr>'}</table>`;
}

// ---- views ----
function overview() {
  const r = rng(), a = agg(r), t = a.tot, s = savings(r, a);
  const tokAll = TYPES.reduce((x, [k]) => x + t.tok[k], 0), hit = t.tok.read / ((t.tok.read + t.tok.w5m + t.tok.w1h + t.tok.in) || 1);
  const unit = st.group === 'auto' ? Periods.autoUnit(r.from, r.to) : st.group, cols = mkCols(r, a.days, unit, s);
  const typeRows = TYPES.map(([k, l, c]) => `<tr><td class="l"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--${c});margin-right:6px"></i>${l}</td><td>${fmt(t.tok[k])}</td><td>${usd(t.cost[k])}</td><td class="l"><span class="share" style="background:var(--${c});width:${Math.round(100 * t.cost[k] / (t.cost.total || 1))}px"></span>${t.cost.total ? Math.round(100 * t.cost[k] / t.cost.total) : 0}%</td></tr>`).join('');
  const html = `<div class="tiles">${tile('Total cost', usd(t.cost.total), `${fmt(t.n)} requests`)}${tile('Total tokens', fmt(tokAll), `output ${fmt(t.tok.out)}`)}
    ${tile('Cache hit ratio', Math.round(100 * hit) + '%', 'cache read / all input')}${tile('Savings (all types)', usd(s.total), 'see Savings tab', sgn(s.total))}
    ${tile('% savings', s.total > 0 ? Math.round(100 * s.total / (t.cost.total + s.total)) + '%' : '-', 'saved / (spent + saved)', s.total > 0 ? 'pos' : 'mut')}</div>
    <h2>Spend over time</h2>${barChart(cols, unit)}
    <h2>By token type</h2><table><tr><th class="l">Type</th><th>Tokens</th><th>Cost</th><th class="l">Share of cost</th></tr>${typeRows}<tr><td class="l"><b>Total</b></td><td><b>${fmt(tokAll)}</b></td><td><b>${usd(t.cost.total)}</b></td><td></td></tr></table>
    <h2>By model</h2>${modelTable(a.models, t.cost.total)}
    <h2>By project</h2>${shareTable(Object.entries(a.projects).sort((x, y) => y[1].cost - x[1].cost).slice(0, 12), t.cost.total, 'Project')}
    <p class="note">Costs use the prices in Settings (direct Anthropic rates; Vertex may bill differently). Each API response is counted once (repeated content-block rows deduplicated). Sub-agent requests are included.</p>`;
  return { html, after: () => wireBars(cols) };
}

function savingsView() {
  const r = rng(), a = agg(r), s = savings(r, a);
  const bar = SAVINGS.map(([k, l, c]) => { const v = s[k]; return { v, l, c }; });
  const pos = bar.filter(x => x.v > 0), sum = pos.reduce((x, y) => x + y.v, 0) || 1;
  const comps = s.comps.slice().sort((x, y) => y.ts.localeCompare(x.ts)).map(x => {
    // 2 lines per row: time over project, session title wrapped (fits the width without a horizontal scroll)
    const c = x.c, when = `<td class="l">${esc(x.ts.slice(0, 16).replace('T', ' '))}<div class="mut small">${esc(x.project)}</div></td>`, ses = `<td class="l w"><div class="clamp2" title="${esc(x.first)}">${esc((D.meta[x.sid] || {}).title || x.name || x.first || '-')}</div></td>`;
    if (!c) return `<tr>${when}${ses}<td colspan="4" class="mut">tokens unknown</td></tr>`;
    return `<tr>${when}${ses}<td>${fmt(x.pre)} → ${fmt(x.post)}</td>
      <td class="${sgn(c.imm)}" title="${c.expired ? 'cache had expired before the next prompt' : 'user came back within 5 min'}">${usd(c.imm)}${c.expired ? '' : ' *'}</td><td class="${sgn(c.comp)}">${usd(c.comp)}</td><td class="${sgn(c.total)}">${usd(c.total)}</td></tr>`;
  }).join('');
  const outs = s.outcomes.slice().sort((x, y) => y.ts.localeCompare(x.ts)).map(x => `<tr><td class="l">${esc(x.ts.slice(0, 16).replace('T', ' '))}</td><td class="l">${esc((x.project || '').split(/[\\/]/).pop())}</td><td>${fmt(x.ctx)}</td><td>${x.pings}</td><td>${usd(x.usd || 0)}</td><td class="l">${x.saved ? 'came back while warm' : 'cache expired anyway'}</td><td class="${sgn(x.avoided - (x.usd || 0))}">${usd(x.avoided - (x.usd || 0))}</td></tr>`).join('');
  const meta = sid => D.meta[sid] || {};
  const mkRows = s.mks.slice().sort((x, y) => y.ts.localeCompare(x.ts)).map(x => `<tr><td class="l">${esc(new Date(x.ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }))}</td><td class="l">${esc(meta(x.sid).project || '')}</td><td class="l t">${esc(meta(x.sid).title || meta(x.sid).first || x.sid.slice(0, 8))}</td><td>${fmt(x.ctx)}</td><td class="l">${esc(x.tier)}</td><td>${x.gap == null ? '<span class="mut">not yet</span>' : Math.round(x.gap) + ' min'}</td><td class="${sgn(x.value - (x.comp || 0))}">${usd(x.value - (x.comp || 0))}</td><td class="${sgn(x.comp || 0)}">${usd(x.comp || 0)}</td><td class="${sgn(x.value)}">${usd(x.value)}</td></tr>`).join('');
  const P = D.ponytail;
  const html = `<div class="tiles">${tile('Total savings', usd(s.total), 'all types, selected period', sgn(s.total))}
    ${SAVINGS.map(([k, l]) => tile(l + (k === 'pony' ? '<span class="badge">estimated r</span>' : ''), usd(s[k]),
      k === 'compact' ? `${s.comps.length} compactions · immediate ${usd(s.imm)} · compounded ${usd(s.compd)}` : k === 'extend' ? `${s.outcomes.length} chains · pings ${usd(s.pingCost)}`
        : k === 'marker' ? (MK ? `${s.mks.length} idle periods skipped by ✅` : 'replaying transcripts…') : `${fmt(s.ptTok)} output tokens · r = ${Math.round(100 * s.rr)}%`, sgn(s[k]))).join('')}</div>
    <h2>Share of positive savings</h2><div class="hbar">${pos.map(x => `<div title="${x.l} ${usd(x.v)}" style="flex:${x.v / sum};background:var(--${x.c})"></div>`).join('') || '<div class="mut" style="flex:1;background:var(--card)"></div>'}</div>${legend(SAVINGS)}
    <h2>Auto-compact (context ≥ ${fmt(D.cfg.compactAbove)})</h2><div class="wide"><table><tr><th class="l">Time / project</th><th class="l">Session</th><th>Context</th><th>Immediate</th><th>Compounded</th><th>Total</th></tr>${comps || '<tr><td colspan="6" class="mut l">No compactions in this period</td></tr>'}</table></div>
    <p class="note"><b>Immediate</b> = cost of re-caching the full context after the cache expired − cost of the compaction (warm read + summary output + write of the compacted context). * = user came back within 5 min, so the compaction was not needed. <b>Compounded</b> = removed tokens × what every later request would have paid for them, up to the next compaction or, from 2026-12-03, up to where Claude Code's own 400k auto-compact would have removed them anyway.</p>
    <h2>Cache Life Extender (${fmt(D.cfg.extendAbove)}–${fmt(D.cfg.compactAbove)})</h2><div class="wide"><table><tr><th class="l">Returned</th><th class="l">Project</th><th>Context</th><th>Pings</th><th>Ping cost</th><th class="l">Outcome</th><th>Net</th></tr>${outs || '<tr><td colspan="7" class="mut l">No extended idle periods in this period</td></tr>'}</table></div>
    <p class="note">Net = (if the user came back while the pings kept the cache warm) context × (cache write − cache read price) − ping cost. Ping cost = the real cache read + output of the ping replies in the chat. Idle periods still running are not shown yet.</p>
    <h2>No-ping marker (✅ no ping needed)</h2><div class="wide"><table><tr><th class="l">Idle from</th><th class="l">Project</th><th class="l">Session</th><th>Context</th><th class="l">Skipped</th><th>Back after</th><th>Immediate</th><th>Compounded</th><th>Net</th></tr>${mkRows || `<tr><td colspan="9" class="mut l">${MK ? 'No idle periods skipped by a ✅ line in this period' : 'Replaying transcripts…'}</td></tr>`}</table></div>
    <p class="note">When the last answer ends with <b>✅ Token Saver: no ping needed</b>, the session counts as finished: no ping and no auto-compact in any tier (a notice offers Ping / Auto-compact). Net = what the rules in force on that date would have cost on that idle period − what it cost without the skipped ping / auto-compact: a counterfactual, not money spent (negative = a skipped ping or auto-compact would have saved money, e.g. you came back while pings would have kept the cache warm, or a compaction would have shrunk every later request). <b>Compounded</b> = the later-request part of it. From transcripts on disk${MK ? `; ${MK.keep} answers asked to ⏳ keep warm (those follow the rules, counted under Cache Life Extender)` : ''}.</p>
    <h2>Ponytail</h2><p class="note">Installed ${esc((P.since || 'not installed').slice(0, 10))}. Output tokens of coding sessions (Claude edited files) since install in this period: <b>${fmt(s.ptOut)}</b>. Estimated saved output = output × r/(1−r) = <b>${fmt(s.ptTok)}</b> tokens (${usd(s.pony)}).
    r = ${P.assumed}% (Settings → Thresholds &amp; prices → Ponytail).${P.measured ? ` Reference: the A/B evaluation measured ${Math.round(100 * (P.measured.output_reduction || 0))}% output and ${Math.round(100 * (P.measured.cost_reduction || 0))}% cost reduction (12 runs, wide spread between tasks).` : ''}
    Not counted: smaller diffs staying in later contexts, fewer follow-up turns.</p>`;
  return { html };
}

// How each session's last idle period ended, from the extender log and the compaction history
function endings() {
  const out = {}, put = (sid, ts, txt, why) => { if (sid && (!out[sid] || out[sid].ts <= ts)) out[sid] = { ts, txt, why }; };
  for (const x of D.extender) {
    const n = x.pings || 0, pl = `${n} ping${n === 1 ? '' : 's'}`;
    if (x.kind === 'outcome') put(x.sid, x.ts, x.saved ? `${pl} · back warm` : `${pl} · expired`, x.saved ? 'you came back while the pings kept the cache warm' : 'the cache expired anyway');
    else if (x.kind === 'skip-marker') put(x.sid, x.ts, '✅ no ping', 'the last answer said no ping needed');
    else if (x.kind === 'away') put(x.sid, x.ts, 'away · no ping', 'no keyboard / mouse input');
    else if (x.kind === 'cap') put(x.sid, x.ts, 'ping cap', 'max pings per idle period reached');
    else if (x.kind === 'ping' && !x.ok) put(x.sid, x.ts, 'ping failed', x.word || '');
  }
  for (const x of D.compactions) put(x.sid, x.ts, 'auto-compacted', x.pre && x.post ? `${fmt(x.pre)} → ${fmt(x.post)}` : '');
  if (MK) for (const x of MK.skips) put(x.sid, x.ts, '✅ no ping', 'the last answer said no ping needed');
  // nothing logged after the last request: read it from the transcript (last ✅ / ⏳ line, last context size)
  for (const [sid, m] of Object.entries(D.meta)) {
    const last = m.last ? new Date(m.last).toISOString() : '';
    if (out[sid] && out[sid].ts >= last) continue;
    if (m.last && Date.now() - m.last < 300e3) put(sid, last, 'active', 'the cache is still warm');
    else if (m.mk === 'skip') put(sid, last, '✅ no ping', 'the last answer said no ping needed');
    else if (m.ctx != null && m.ctx < D.cfg.extendAbove) put(sid, last, 'no ping · small context', `context ${fmt(m.ctx)} below the ${fmt(D.cfg.extendAbove)} Extend threshold`);
    else put(sid, last, 'expired · no action', 'no Token Saver action logged (VS Code closed, another workspace or before install)');
  }
  return out;
}
function sessionsView() {
  const r = rng(), a = agg(r), sav = savings(r, a), per = {}, end = endings(), add = (sid, k, v) => { const o = per[sid] = per[sid] || { imm: 0, comp: 0, ext: 0, mk: 0, mkc: 0, total: 0 }; o[k] += v; o.total += v; };
  sav.comps.forEach(x => { if (x.c) { add(x.sid, 'imm', x.c.imm); add(x.sid, 'comp', x.c.comp); } });
  sav.outcomes.forEach(x => add(x.sid, 'ext', x.avoided - (x.usd || 0)));
  sav.mks.forEach(x => { add(x.sid, 'mk', x.value - (x.comp || 0)); add(x.sid, 'mkc', x.comp || 0); });
  const rows = Object.values(a.sess).map(s => Object.assign(s, { title: (D.meta[s.sid] || {}).title || (D.meta[s.sid] || {}).first || s.sid.slice(0, 8), saved: per[s.sid] ? per[s.sid].total : 0, ended: end[s.sid] ? end[s.sid].txt : '' }));
  const [key, dir] = st.sort;
  rows.sort((x, y) => (typeof x[key] === 'string' ? x[key].localeCompare(y[key]) : x[key] - y[key]) * dir);
  const SAVT = 'Total for the session in the period: auto-compact (immediate + compounded) + Cache Life Extender (net of ping cost) + ✅ marker (vs what the rules in force that day would have done; negative = a skipped ping or compaction would have saved money). Hover a row for the split.';
  const cols = [['last', 'Last day', 'l'], ['project', 'Project', 'l'], ['title', 'Session', 'l w'], ['ended', 'Ended', 'l'], ['n', 'Requests'], ['cost', 'Cost'], ['saved', 'Savings']];
  const head = cols.map(([k, l, c]) => `<th class="sort ${c || ''}" data-k="${k}"${k === 'saved' ? ` title="${esc(SAVT)}"` : k === 'ended' ? ' title="How the last idle period ended (Token Saver log)"' : ''}>${l}${k === key ? (dir < 0 ? ' ▾' : ' ▴') : ''}</th>`).join('') + '<th class="l csplit">Cost split</th><th><span class="hidden">Open</span></th>';
  const parts = s => [['Input Tokens', 's4', s.c.in, s.in], ['Cache Miss (Write)', 's2', s.c.w, s.w], ['Cache Hit (Read)', 's1', s.c.read, s.read], ['Output Tokens', 's5', s.c.out, s.out]];
  const shown = rows.slice(0, 300), used = parts({ c: {} }).map((p, i) => shown.some(s => parts(s)[i][2] > 0) && [0, p[0], p[1]]).filter(Boolean).concat(shown.some(s => s.saved > 0) ? [SV] : []);
  const split = s => splitBar(parts(s).concat(s.saved > 0 ? [['Savings', 'sv', s.saved, null]] : []));
  const OPEN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>';
  const body = shown.map((s, i) => `<tr data-i="${i}"><td class="l">${s.last}</td><td class="l">${esc(s.project)}</td><td class="l w"><div class="clamp2">${esc(s.title)}</div></td><td class="l${s.ended ? '' : ' mut'}" title="${esc(end[s.sid] ? end[s.sid].why : 'no ping, compaction or ✅ skip logged')}">${esc(s.ended || '-')}</td><td>${fmt(s.n)}</td><td>${usd(s.cost)}</td><td class="${s.saved ? sgn(s.saved) : 'mut'}">${s.saved ? usd(s.saved) : '-'}</td><td class="l csplit">${split(s)}</td><td><button class="ibtn sm" data-open="${esc(s.sid)}" title="Open in Claude Code" aria-label="Open session ${esc(s.title)}">${OPEN}</button></td></tr>`).join('');
  const brk = s => { const o = per[s.sid]; if (!o) return ''; const ln = (l, v) => v ? `<div class="r"><span>${l}</span><span class="${sgn(v)}">${usd(v)}</span></div>` : '';
    return ln('Auto-compact, immediate', o.imm) + ln('Auto-compact, compounded', o.comp) + ln('Cache Life Extender (net)', o.ext) + ln('✅ marker, immediate', o.mk) + ln('✅ marker, compounded', o.mkc); };
  const tipS = s => `<b>${esc(s.title)}</b>${parts(s).filter(p => p[2] > 0 || p[3] > 0).map(([l, c, v, tk]) => `<div class="r"><span><i class="sw" style="background:var(--${c})"></i>${l}</span><span>${fmt(tk)} · ${usd(v)}</span></div>`).join('')}<div class="r"><b>Total Cost</b><b>${usd(s.cost)}</b></div>${s.saved ? `<div class="r"><span>Total Savings</span><span class="${sgn(s.saved)}">${usd(s.saved)}</span></div>${brk(s)}` : ''}${s.ended ? `<div class="r mut"><span>Ended</span><span>${esc(s.ended)}</span></div>` : ''}`;
  return { html: `<div class="wide"><table class="sess"><tr>${head}</tr>${body || '<tr><td colspan="9" class="mut l">No sessions in this period</td></tr>'}</table></div>${legend(used)}<p class="note">Click a column to sort; hover a row for tokens, cost and the savings split; the arrow button opens the session in Claude Code. Savings = auto-compact (immediate + compounded) + Cache Life Extender (net of ping cost) + ✅ marker for that session in the period. Ended = how the last idle period ended.</p>`,
    after: () => {
      document.querySelectorAll('th.sort').forEach(th => th.onclick = () => { st.sort = [th.dataset.k, st.sort[0] === th.dataset.k ? -st.sort[1] : -1]; save(); render(); });
      document.querySelectorAll('tr[data-i]').forEach(tr => { tr.onmousemove = e => showTip(e, tipS(shown[+tr.dataset.i])); tr.onmouseleave = hideTip; });
      document.querySelectorAll('[data-open]').forEach(b => b.onclick = e => { e.stopPropagation(); vsc.postMessage({ type: 'open', sid: b.dataset.open }); });
    } };
}

function liveView() {
  const L = LIVE;
  if (!L || L.fresh) return { html: `<p class="mut">${L ? 'New Claude Code session: no request yet.' : 'No recent Claude Code session in this workspace.'}</p>` };
  const left = L.warmUntil - Date.now(), c = L.cost, parts = [['in', 'Input Tokens', 's4', c.in], ['w', 'Cache Miss (Write)', 's2', c.w5m + c.w1h], ['read', 'Cache Hit (Read)', 's1', c.read], ['out', 'Output Tokens', 's5', c.out]];
  const W = L.window, ctx = L.ctx || 0, buf = L.buffer || 0, base = Math.min(L.baseline || 0, ctx), free = Math.max(0, W - ctx - buf);
  const cx = W ? [['Baseline (system + tools + memory + skills, approx)', base, 's5'], ['Messages', ctx - base, 's1'], ['Autocompact buffer', buf, 's4'], ['Free space', free, 'card2']] : [];
  const st_ = L.status;
  const next = L.paused ? 'Paused' : !st_ ? (L.mode === 'none' ? `Nothing (context below ${fmt(D ? D.cfg.extendAbove : 40000)})` : 'Waits for the turn to end')
    : st_.kind === 'extend' ? `Cache Life Extender: ping ${st_.pings}/${st_.max} (${st_.state})` : st_.kind === 'compact' ? (st_.state === 'confirm' ? 'Compacting…' : `Auto-compact in ${mmss(st_.at - Date.now())} (${st_.state})`) : `${st_.kind} (${st_.state})`;
  return { html: `<div style="font-size:17px;font-weight:600">${esc((L.title || L.sid).slice(0, 100))}</div><div class="mut">${esc(L.model || '')} · ${esc(L.sid)}</div>
    <div class="tiles" style="margin-top:12px">${tile('Context', fmt(L.ctx), (W ? `${fmt(ctx)} / ${fmt(W)} (${Math.round(100 * ctx / W)}%), left ${fmt(free)}<br>` : '') + (L.mode === 'compact' ? 'auto-compact range' : L.mode === 'extend' ? 'Cache Life Extender range' : 'below thresholds'))}
    ${tile('Cache', left > 0 ? mmss(left) : 'cold', left > 0 ? 'warm for' : 'next request rewrites it', left > 0 ? 'pos' : 'neg')}
    ${tile('Session cost', usd(c.total), `cold rewrite ${usd(L.coldRewrite)}`)}${tile(L.ended ? 'Ended' : 'Next action', '<span style="font-size:14px">' + esc(L.ended ? '✓ ' + L.ended.how : L.plan === 'finished' ? 'Finished: nothing until your next prompt' : next) + '</span>', esc(L.ended ? L.ended.why : L.why || ''))}</div>
    <h2>Cost split</h2><div class="hbar">${parts.map(([, l, col, v]) => `<div title="${l} ${usd(v)}" style="flex:${v || 0.00001};background:var(--${col})"></div>`).join('')}</div>
    <table><tr><th class="l">Type</th><th>Tokens</th><th>Cost</th><th>Share</th></tr>${parts.map(([k, l, col, v]) => `<tr><td class="l"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--${col});margin-right:6px"></i>${l}</td><td>${fmt(k === 'w' ? L.usage.w5m + L.usage.w1h : L.usage[k])}</td><td>${usd(v)}</td><td>${c.total ? Math.round(100 * v / c.total) : 0}%</td></tr>`).join('')}</table>
    ${W ? `<h2>Context window</h2><div class="hbar">${cx.map(([l, v, col]) => `<div title="${esc(l)} ${fmt(v)}" style="flex:${v || 0.00001};background:var(--${col})"></div>`).join('')}</div>
    <table><tr><th class="l">Component</th><th>Tokens</th><th>% of window</th></tr>${cx.map(([l, v, col]) => `<tr><td class="l"><i class="sw" style="background:var(--${col})"></i>${l}</td><td>${fmt(v)}</td><td>${(100 * v / W).toFixed(1)}%</td></tr>`).join('')}</table>
    <p class="note">Approximation from API usage (/context shows an estimate).</p>` : ''}
    <div style="margin-top:14px;display:flex;gap:8px"><button class="btn" data-open="${esc(L.sid)}">Open session</button><button class="btn" data-cmd="compactNow">Compact now</button><button class="btn" data-cmd="togglePause">Pause / resume</button></div>`,
    after: () => { document.querySelectorAll('[data-cmd]').forEach(b => b.onclick = () => vsc.postMessage({ type: 'cmd', cmd: b.dataset.cmd })); document.querySelectorAll('[data-open]').forEach(b => b.onclick = () => vsc.postMessage({ type: 'open', sid: b.dataset.open })); } };
}

// ---- threshold editor, shared by Settings and the Savings Simulator ----
// P = {E, pe, H1, p1, H2, p2, K, M} (lib/simulate.js) + A (away minutes); TK maps it to the tokenSaver.* settings.
const TK = [['E', 'extendAbove'], ['pe', 'extendPings'], ['H1', 'hybridAbove'], ['p1', 'hybridPings'], ['H2', 'hybrid2Above'], ['p2', 'hybrid2Pings'], ['K', 'compactAbove'], ['M', 'maxPings'], ['A', 'awayMinutes']];
const DEF = { E: 50000, pe: 3, H1: 80000, p1: 1, H2: 0, p2: 1, K: 150000, M: 8, A: 15 };
const AMAX = 60;
const cfgv = s => { const k = TK.find(t => t[0] === s)[1]; return D.cfg && D.cfg[k] != null ? D.cfg[k] : DEF[s]; };
const curP = () => Object.fromEntries(TK.map(([s]) => [s, cfgv(s)]));
const kfmt = v => v >= 1e6 ? +(v / 1e6).toFixed(2) + 'M' : Math.round(v / 1e3) + 'k';
const isThr = k => /^(E|H1|H2|K)$/.test(k), TMIN = 1e4, TMAX = 1e6, STEP = 1e4;
// Keep E < H1 (< H2) < K after editing key k: neighbours are pushed away from the edited value, never the edited value itself.
function order(P, k) {
  const ks = ['E', 'H1'].concat(P.H2 ? ['H2'] : [], ['K']), i = ks.indexOf(k);
  if (i < 0) return;
  for (let j = i + 1; j < ks.length; j++) P[ks[j]] = Math.max(P[ks[j]], P[ks[j - 1]] + STEP);
  for (let j = i - 1; j >= 0; j--) P[ks[j]] = Math.min(P[ks[j]], P[ks[j + 1]] - STEP);
  if (P.E < TMIN) { const d = TMIN - P.E; ks.forEach(x => { P[x] += d; }); }
}
function tierEditor(P) {
  const top = Math.max(300e3, P.K + 50e3), pct = v => (100 * v / top).toFixed(2) + '%', pl = n => `${n} ping${n === 1 ? '' : 's'}`;
  const bands = [['Nothing', 0, P.E, 'background:var(--card2);color:var(--mut)'], ['Extend · ' + (P.pe ? pl(P.pe) : 'off'), P.E, P.H1, 'background:var(--s1)'],
    ['Hybrid · ' + (P.p1 ? pl(P.p1) + ' → compact' : 'compact'), P.H1, P.H2 || P.K, 'background:var(--s5)'],
    ...(P.H2 ? [['Hybrid 2 · ' + (P.p2 ? pl(P.p2) + ' → compact' : 'compact'), P.H2, P.K, 'background:color-mix(in srgb,var(--s5) 55%,#fff)']] : []), ['Auto-compact', P.K, top, 'background:var(--s4)']];
  const stp = (k, label, dis) => {
    const v = P[k], lo = isThr(k) ? TMIN : /^[MA]$/.test(k) ? 1 : 0, hi = isThr(k) ? TMAX : k === 'A' ? AMAX : 8;
    return `<span class="stp"><button data-k="${k}" data-d="-1" aria-label="Decrease ${label}"${dis || v <= lo ? ' disabled' : ''}>−</button><input data-k="${k}" value="${dis ? '–' : isThr(k) ? kfmt(v) : v}" aria-label="${label}"${dis ? ' disabled' : ''}><button data-k="${k}" data-d="1" aria-label="Increase ${label}"${dis || v >= hi ? ' disabled' : ''}>+</button></span>`;
  };
  const sw = c => `<i class="sw" style="${c}"></i>`, h2 = !!P.H2, dis = h2 ? '' : ' dis';
  return `<div class="tier"><div class="ladder" role="img" aria-label="${esc(bands.map(b => `${b[0]} from ${kfmt(b[1])}`).join(', '))}">${bands.map(([l, a, b, css]) => `<div style="flex:${Math.max(0, b - a)};${css}" title="${esc(l)}: ${kfmt(a)}–${b >= top ? '…' : kfmt(b)}">${(b - a) / top > 0.2 ? esc(l) : (b - a) / top > 0.06 ? esc(l.split(' · ')[0]) : ''}</div>`).join('')}</div>
    <div class="ticks">${['E', 'H1', 'H2', 'K'].filter(k => P[k]).map(k => `<span style="left:${pct(P[k])}">${kfmt(P[k])}</span>`).join('')}</div>
    <div class="trows">
      <div class="nm">${sw('background:var(--s1)')}Extend <small>keep the cache warm</small></div><div class="lb">from ${stp('E', 'Extend from (context tokens)')}</div><div class="lb">${stp('pe', 'Extend pings')} pings</div><div class="hint">${P.pe ? `warm for about ${4 * P.pe + 5} min` : '0 = no pings'}</div>
      <div class="nm">${sw('background:var(--s5)')}Hybrid <small>ping, then compact</small></div><div class="lb">from ${stp('H1', 'Hybrid from (context tokens)')}</div><div class="lb">${stp('p1', 'Hybrid pings before compact')} pings</div><div class="hint">${P.p1 ? 'then auto-compact if still away' : 'auto-compact at once'}</div>
      <div class="nm"><label class="tog"><input type="checkbox" id="h2on"${h2 ? ' checked' : ''}> Hybrid 2</label><small>optional higher tier</small></div><div class="lb${dis}">from ${stp('H2', 'Hybrid 2 from (context tokens)', !h2)}</div><div class="lb${dis}">${stp('p2', 'Hybrid 2 pings before compact', !h2)} pings</div><div class="hint">${!h2 ? 'off' : P.p2 ? 'then auto-compact if still away' : 'auto-compact at once'}</div>
      <div class="nm">${sw('background:var(--s4)')}Auto-compact</div><div class="lb">from ${stp('K', 'Auto-compact from (context tokens)')}</div><div></div><div class="hint">compact at once</div>
      <div class="nm">Max pings <small>per idle period</small></div><div class="lb">${stp('M', 'Max pings per idle period')}</div><div></div><div class="hint">hard cap across all tiers</div>
      <div class="nm">Away rule <small>no keyboard / mouse</small></div><div class="lb">after ${stp('A', 'Away after (minutes without PC input)')} min</div><div></div><div class="hint">then no more pings; a hybrid compacts at once</div>
    </div></div>`;
}
// Steppers move thresholds by 10k and pings by 1; typed values accept 55k, 1.2M or 55000. commit() saves and re-renders.
function wireTier(P, commit) {
  const apply = (k, v) => {
    if (!Number.isFinite(v)) return render();
    P[k] = isThr(k) ? Math.min(TMAX, Math.max(TMIN, Math.round(v / STEP) * STEP)) : Math.min(k === 'A' ? AMAX : 8, Math.max(/^[MA]$/.test(k) ? 1 : 0, Math.round(v)));
    order(P, k); commit();
  };
  const by = k => isThr(k) ? STEP : 1;
  document.querySelectorAll('.stp button').forEach(b => b.onclick = () => { st.focus = `.stp button[data-k="${b.dataset.k}"][data-d="${b.dataset.d}"]`; apply(b.dataset.k, P[b.dataset.k] + b.dataset.d * by(b.dataset.k)); });
  document.querySelectorAll('.stp input').forEach(i => {
    const k = i.dataset.k;
    i.onchange = () => {
      const m = /^\s*([\d.]+)\s*([km]?)\s*$/i.exec(i.value.replace(/[\s,]/g, ''));
      if (!m) return render();
      const v = +m[1];
      apply(k, !isThr(k) ? v : /m/i.test(m[2]) ? v * 1e6 : m[2] || v < 1000 ? v * 1e3 : v);
    };
    i.onkeydown = e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); st.focus = `.stp input[data-k="${k}"]`; apply(k, P[k] + (e.key === 'ArrowUp' ? 1 : -1) * by(k)); } };
  });
  $('#h2on').onchange = e => {
    if (e.target.checked) { if (P.K - P.H1 < 2 * STEP) P.K = P.H1 + 2 * STEP; P.H2 = Math.min(P.K - STEP, Math.max(P.H1 + STEP, Math.round((P.H1 + P.K) / 2 / STEP) * STEP)); }
    else P.H2 = 0;
    st.focus = '#h2on'; commit();
  };
}

// Legend colors (tokenSaver.colors): inline vars on <body> beat both themes; --hr is resolved on :root, so it follows s1 by hand
const COLORS = [['s4', 'Input Tokens'], ['s2', 'Cache Miss (Write)'], ['s3', 'Cache Miss 1h (Write)'], ['s1', 'Cache Hit (Read)'], ['s5', 'Output Tokens'], ['sv', 'Savings']];
function applyColors() {
  const c = (D && D.colors) || {}, b = document.body.style;
  for (const [k] of COLORS) for (const v of k === 's1' ? ['--s1', '--hr'] : ['--' + k]) c[k] ? b.setProperty(v, c[k]) : b.removeProperty(v);
}
const colorOf = k => getComputedStyle(document.body).getPropertyValue('--' + k).trim();

// Settings: Thresholds & prices | Savings Simulator
let pend = {}, pendT = 0;
const flushSettings = () => { for (const k in pend) vsc.postMessage({ type: 'setting', key: k, value: pend[k] }); pend = {}; };
function thresholdsView() {
  const P = curP(), PR = D.prices;
  const rows = Object.entries(PR).map(([m, p]) => `<tr><td class="l">${esc(m)}</td>${TYPES.map(([k, l]) => `<td><input data-m="${esc(m)}" data-k="${k}" type="number" step="0.01" min="0" value="${p[k]}" style="width:80px" aria-label="${esc(m)} ${l} price"></td>`).join('')}</tr>`).join('');
  return { html: `<h2 style="margin-top:4px">What happens to an idle session</h2>${tierEditor(P)}
    <p class="note">By context size of the idle session. Any new prompt cancels everything. A last answer ending with <b>✅ Token Saver: no ping needed</b> marks the session finished: no ping, no auto-compact (a notice offers either); <b>⏳ keep warm</b> or no line follows these rules. Changes save to your VS Code user settings (tokenSaver.*).</p>
    <h2>Ponytail</h2><div class="form"><label for="pt">Estimated output reduction (%) on coding sessions</label><input id="pt" data-s="ponytailAssumedReduction" type="number" min="0" max="89" value="${D.ponytail.assumed}"></div>
    <h2>Legend colors</h2><div class="form">${COLORS.map(([k, l]) => `<label for="col-${k}">${l}</label><input type="color" id="col-${k}" data-c="${k}" value="${colorOf(k)}">`).join('')}</div>
    <p class="note"><button class="btn" id="colReset">Reset colors</button> Used by every chart, legend and cost split; saved to tokenSaver.colors.</p>
    <h2>Prices ($ per 1M tokens)</h2><div class="wide"><table style="max-width:820px"><tr><th class="l">Model</th>${TYPES.map(([, l]) => `<th>${l}</th>`).join('')}</tr>${rows}</table></div>
    <p class="note">Unknown models use the family rate (opus / fable / sonnet).</p>`,
    after: () => {
      wireTier(P, () => {
        for (const [s, k] of TK) if (P[s] !== cfgv(s)) { D.cfg[k] = P[s]; pend[k] = P[s]; }
        clearTimeout(pendT); pendT = setTimeout(flushSettings, 500); render();
      });
      document.querySelectorAll('input[data-c]').forEach(i => {
        i.oninput = () => { D.colors = Object.assign({}, D.colors, { [i.dataset.c]: i.value }); applyColors(); };
        i.onchange = () => vsc.postMessage({ type: 'setting', key: 'colors', value: D.colors });
      });
      $('#colReset').onclick = () => { D.colors = {}; applyColors(); vsc.postMessage({ type: 'setting', key: 'colors', value: {} }); render(); };
      $('#pt').onchange = e => vsc.postMessage({ type: 'setting', key: e.target.dataset.s, value: Number(e.target.value) });
      document.querySelectorAll('input[data-m]').forEach(e => e.onchange = () => {
        const custom = {}; document.querySelectorAll('input[data-m]').forEach(i => { (custom[i.dataset.m] = custom[i.dataset.m] || {})[i.dataset.k] = Number(i.value); });
        vsc.postMessage({ type: 'setting', key: 'prices', value: custom });
      });
    } };
}

// ---- Savings Simulator: the extension replays past idle gaps with the entered thresholds ----
const SIMDAYS = [[30, 'Last 30 days'], [60, 'Last 60 days'], [90, 'Last 90 days'], [0, 'All data']];
function simCheck(P) {
  for (const k of ['E', 'H1', 'K']) if (!(P[k] >= 0) || P[k] % 1e4) return 'Thresholds must be multiples of 10k.';
  if (P.H2 % 1e4) return 'Thresholds must be multiples of 10k.';
  for (const k of ['pe', 'p1', 'p2']) if (!(P[k] >= 0 && P[k] <= 8) || P[k] % 1) return 'Pings must be whole numbers from 0 to 8.';
  if (!(P.M >= 1 && P.M <= 8) || P.M % 1) return 'Max pings must be a whole number from 1 to 8.';
  if (!(P.A >= 1 && P.A <= AMAX) || P.A % 1) return `Away minutes must be a whole number from 1 to ${AMAX}.`;
  if (!(P.E < P.H1 && (P.H2 ? P.H1 < P.H2 && P.H2 < P.K : P.H1 < P.K))) return 'Order must be: Extend < Hybrid < Hybrid 2 (if on) < Auto-compact.';
  return '';
}
const SROWS = [['E', 'Extend from', kfmt], ['pe', 'Extend pings'], ['H1', 'Hybrid from', kfmt], ['p1', 'Hybrid pings'], ['H2', 'Hybrid 2 from', v => v ? kfmt(v) : 'off'],
  ['p2', 'Hybrid 2 pings', (v, p) => p.H2 ? v : '–'], ['K', 'Auto-compact from', kfmt], ['M', 'Max pings'], ['A', 'Away after', v => v + ' min']];
// Replay window as calendar days (same as the worker and the Token Usage tab's "Last 30 days"); 0 = all data.
function simRange(days) {
  const t = new Date();
  return { from: days ? new Date(t.getFullYear(), t.getMonth(), t.getDate() - days + 1) : new Date(firstDay() + 'T00:00'), to: new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1) };
}
// Settings in force longest during r (time-weighted settings history); history starts with 0.7.0, earlier time is unknown.
function mostUsed(r) {
  const H = (D.settingsHistory || []).filter(h => h.P), end = Math.min(+r.to, Date.now()), w = new Map();
  H.forEach((h, i) => {
    const a = Math.max(Date.parse(h.ts), +r.from), b = Math.min(i + 1 < H.length ? Date.parse(H[i + 1].ts) : end, end);
    if (b > a) { const k = JSON.stringify(Object.assign({}, h.P, { A: h.away })); w.set(k, (w.get(k) || 0) + b - a); }
  });
  const best = [...w].sort((x, y) => y[1] - x[1])[0];
  return { P: best ? JSON.parse(best[0]) : curP(), since: H.length ? H[0].ts.slice(0, 10) : null, full: H.length > 0 && Date.parse(H[0].ts) <= +r.from };
}
// What really happened in the window: Token Usage cost and Savings-tab terms (Ponytail apart: the simulator does not model it).
function actualRes(r) {
  const a = agg(r), s = savings(r, a), pings = D.extender.filter(x => x.kind === 'ping' && x.ok && inRangeTs(r, x.ts)).length;
  return { usd: a.tot.cost.total, saved: s.compact + s.extend + s.marker, br: { imm: s.imm, comp: s.compd, cle: s.extend, mk: s.marker }, pony: s.pony, pings, compacts: s.comps.length, wasted: null };
}
function simulatorView() {
  const S = st.sim, P = S.P || (S.P = curP()), R = S.result && !S.result.error ? S.result : null, cur = curP();
  if (P.A == null) P.A = cur.A;   // state saved before 0.7
  const mu = mostUsed(simRange(S.days)), best = R && R.best && Object.assign({}, R.best.P, { A: P.A });   // the optimizer keeps the away minutes
  const actLabel = `Actual<div class="mut small" style="font-weight:400">${mu.full ? 'most used settings' : mu.since ? 'settings logged from ' + mu.since : 'current settings (no history yet)'}</div>`;
  const cols = [[actLabel, mu.P, actualRes(simRange(S.days))], ['Current settings', cur, R && R.current], ['Simulated', P, R && R.scenario], ['Optimal', best, R && R.best]];
  const shown = cols.filter(c => c[1]), stale = R && S.ranP && JSON.stringify(S.ranP) !== JSON.stringify(P);
  const cell = (f, cls = '') => shown.map(([, p, r], i) => `<td class="${cls}">${f(p, r, i)}</td>`).join('');
  const setRow = ([k, l, f]) => `<tr><td class="l">${l}</td>${shown.map(([, p], i) => { const v = (f || (x => x))(p[k], p); return `<td class="${v !== (f || (x => x))(cur[k], cur) ? 'chg' : ''}">${v}</td>`; }).join('')}</tr>`;
  const money = (get, ind) => `<td class="l${ind ? ' ind' : ''}">`;
  const resRow = (l, get, opts = {}) => `<tr>${money(get, opts.ind)}${l}</td>${cell((p, r) => { const v = r && get(r); if (v == null) return '<span class="mut">–</span>'; return opts.raw ? v : `<span class="${opts.plain ? '' : sgn(v)}">${usd(v)}</span>${opts.pct ? ` <span class="mut">${r.usd + r.saved ? Math.round(100 * v / (r.usd + r.saved)) : 0}%</span>` : ''}`; })}</tr>`;
  const sum = R ? `<p class="small mut" style="margin:6px 0">Baseline without Token Saver <b style="color:var(--txt)">${usd(R.none.usd)}</b> · ${fmt(R.gaps)} idle gaps · ${R.days ? 'last ' + R.days + ' days' : 'all data'} · ${R.none.nSkip ?? R.scenario.nSkip} ✅ no ping needed, ${R.scenario.nKeep} ⏳ keep warm lines${stale ? ' · <span class="neg">thresholds edited since the last run</span>' : ''}</p>` : '';
  const table = `<div class="wide"><table class="cmp" style="max-width:880px"><tr><th class="l"></th>${shown.map(([l]) => `<th>${l}${l === 'Optimal' ? ' <button class="btn" id="simUse" style="padding:1px 8px;margin-left:6px">Use</button>' : ''}</th>`).join('')}</tr>
    <tr class="sec"><td colspan="${shown.length + 1}">Settings</td></tr>${SROWS.map(setRow).join('')}
    <tr class="sec"><td colspan="${shown.length + 1}">Result ${S.running ? '· running…' : !R ? '· press Simulate' : ''}</td></tr>
    ${resRow('Cost', r => r.usd, { plain: 1 })}${resRow('<b>Savings vs no Token Saver</b>', r => r.saved, { pct: 1 })}
    ${resRow('Auto-compact, immediate', r => r.br.imm, { ind: 1 })}${resRow('Auto-compact, compounded', r => r.br.comp, { ind: 1 })}${resRow('Cache Life Extender', r => r.br.cle, { ind: 1 })}
    ${resRow('No-ping marker vs rules', r => r.br.mk)}${resRow('Ponytail (not simulated)', r => r.pony ?? null)}
    ${resRow('Pings', r => fmt(r.pings), { raw: 1 })}${resRow('Compacts', r => fmt(r.compacts), { raw: 1 })}${resRow('Wasted on sessions never resumed', r => r.wasted, { plain: 1 })}</table></div>
    ${R && R.best ? `<p class="small mut" style="margin:6px 0">Optimal search: ${fmt(R.best.evals)} evaluations in ${Math.round(R.best.ms)} ms, both hybrid tiers and 0–8 pings explored.</p>` : ''}`;
  return { html: `<div class="ctrls"><label>Replay <select id="simDays">${SIMDAYS.map(([d, l]) => `<option value="${d}"${d === S.days ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label><input type="checkbox" id="simCarry"${S.carry ? ' checked' : ''}> Carry-over credit</label>
      <label><input type="checkbox" id="simMk"${S.markers ? ' checked' : ''}> Honor ✅ no ping needed lines</label></div>
    ${tierEditor(P)}
    <div class="ctrls"><button class="btn pri" id="simGo"${S.running ? ' disabled' : ''}>Simulate</button><button class="btn" id="simOpt"${S.running ? ' disabled' : ''}>Find optimal</button>
      <button class="btn" id="simLoad">Reset to current settings</button><button class="btn" id="simApply">Apply to settings</button></div>
    <p class="terr" id="simErr" role="alert">${esc(S.err || (S.result && S.result.error) || '')}</p>${sum}${table}
    <p class="note"><b>Immediate</b> = cold rewrite avoided − compaction cost. <b>Compounded</b> = later requests reading a smaller context (carry-over credit, the largest and least certain term; untick to drop it). <b>Cache Life Extender</b> = cold rewrites avoided by pings − ping cost (pings before a hybrid compact count here). <b>No-ping marker</b> = what the ✅ lines saved compared with applying the rules anyway (negative = you came back while pings would have kept the cache warm); already included in the other rows; ✅ skips both pings and compaction. <b>Away rule</b>: PC idle is approximated by the time since your last typed prompt (an upper bound: other keyboard / mouse use is unknown). <b>Actual</b> = Token Usage cost and Savings-tab terms for the same days (real compactions and pings; Ponytail shown apart, not in the savings total); its settings are the ones in force longest in the window. Optimal settings fit past usage and can overfit.</p>`,
    after: () => {
      const read = () => { S.days = +$('#simDays').value; S.carry = $('#simCarry').checked; S.markers = $('#simMk').checked; save(); };
      ['#simDays', '#simCarry', '#simMk'].forEach(s => { $(s).onchange = read; });
      wireTier(P, () => { S.err = ''; save(); render(); });
      const err = m => { S.err = m; $('#simErr').textContent = m; };
      const run = optimize => { read(); const m = simCheck(P); if (m) return err(m); S.err = ''; S.running = true; S.ranP = Object.assign({}, P); save(); vsc.postMessage({ type: 'simulate', days: S.days, P: Object.assign({}, P), away: P.A, carry: S.carry, markers: S.markers, optimize }); render(); };
      $('#simGo').onclick = () => run(false); $('#simOpt').onclick = () => run(true);
      $('#simLoad').onclick = () => { S.P = curP(); S.err = ''; save(); render(); };
      $('#simApply').onclick = () => { const m = simCheck(P); if (m) return err(m); err(''); TK.forEach(([s, k]) => { D.cfg[k] = P[s]; vsc.postMessage({ type: 'setting', key: k, value: P[s] }); }); render(); };
      if ($('#simUse')) $('#simUse').onclick = () => { S.P = Object.assign({}, best); S.err = ''; save(); render(); };
    } };
}
function settingsView() {
  const v = st.sub === 'sim' ? simulatorView() : thresholdsView();
  return { html: `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:6px"><div class="seg" role="tablist" id="sub">${[['thr', 'Thresholds & prices'], ['sim', 'Savings Simulator']].map(([k, l]) => `<button role="tab" data-k="${k}" aria-selected="${st.sub === k}" class="${st.sub === k ? 'on' : ''}">${l}</button>`).join('')}</div><span class="sub">Token Saver ${esc(D.version || '')}</span></div>${v.html}`,
    after: () => { document.querySelectorAll('#sub button').forEach(b => b.onclick = () => { st.sub = b.dataset.k; save(); render(); }); if (v.after) v.after(); } };
}

function render() {
  $('#tabs').innerHTML = TABS.map(([k, l]) => `<button data-k="${k}" class="${k === st.tab ? 'on' : ''}"${k === st.tab ? ' aria-current="page"' : ''}>${l}</button>`).join('');
  $('#tabs').querySelectorAll('button').forEach(b => b.onclick = () => go(b.dataset.k));
  $('#gear').classList.toggle('on', st.tab === 'settings');
  $('#gear').setAttribute('aria-pressed', st.tab === 'settings');
  closePop(); renderPeriod(); pills();
  if (!D && st.tab !== 'live') return;
  hideTip();
  const v = { overview, savings: savingsView, sessions: sessionsView, live: liveView, settings: settingsView }[st.tab]();
  $('#view').innerHTML = v.html;
  if (v.after) v.after();
  if (st.focus) { const e = document.querySelector(st.focus); if (e) e.focus(); st.focus = null; }
}

window.addEventListener('message', e => {
  const m = e.data;
  if (m.type === 'data') { D = m.data; applyColors(); $('#gen').textContent = 'updated ' + new Date().toLocaleTimeString(); if (!(st.tab === 'settings' && Object.keys(pend).length)) render(); }
  else if (m.type === 'markers') { MK = m.markers && !m.markers.error ? m.markers : null; if (/^(overview|savings|sessions)$/.test(st.tab)) render(); }
  else if (m.type === 'details') { st.sel = m.sid; LIVE = LIVES.find(L => L.sid === m.sid) || LIVE; go('live'); }
  else if (m.type === 'sim') { st.sim.running = false; st.sim.result = m.result; save(); if (st.tab === 'settings') render(); }
  else if (m.type === 'live') {
    LIVES = Array.isArray(m.live) ? m.live : m.live ? [m.live] : [];
    LIVE = LIVES.find(L => L.sid && L.sid === st.sel) || LIVES[0] || null;
    if (menuS && !LIVES.some(L => L.sid === menuS.sid)) closeMenu();
    pills(); if (st.tab === 'live' && !menuS) render();
  }
});
let rz;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (st.tab === 'overview') render(); }, 150); });
render();
vsc.postMessage({ type: 'ready' });
