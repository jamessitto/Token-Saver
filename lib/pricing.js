'use strict';
// $ per 1M tokens. Direct Anthropic rates (Claude Code Usage's Bedrock table / 1.1). Editable in tokenSaver.prices.
const DEFAULT_PRICES = {
  'claude-sonnet-5-5': { in: 2, out: 10, w5m: 2.5, w1h: 4, read: 0.2 },
  'claude-opus-5-5': { in: 4, out: 20, w5m: 5, w1h: 8, read: 0.2 },
  'claude-fable-5-2': { in: 10, out: 50, w5m: 12.5, w1h: 20, read: 1 },
};
const FALLBACK = 'claude-sonnet-5-5';

function priceFor(model, overrides) {
  const all = Object.assign({}, DEFAULT_PRICES, overrides || {});
  if (all[model]) return all[model];
  const fam = /opus/.test(model || '') ? 'claude-opus-5-5' : /fable|mythos/.test(model || '') ? 'claude-fable-5-2' : FALLBACK;
  return all[fam];
}

// usage = {in, out, w5m, w1h, read} token counts -> {in, out, w5m, w1h, read, total} dollars
function cost(u, model, overrides) {
  const p = priceFor(model, overrides), M = 1e6, c = {};
  for (const k of ['in', 'out', 'w5m', 'w1h', 'read']) c[k] = (u[k] || 0) * p[k] / M;
  c.total = c.in + c.out + c.w5m + c.w1h + c.read;
  return c;
}

// Claude Code's auto-compact window over time (CLAUDE_CODE_AUTO_COMPACT_WINDOW): it compacts at window - 33k buffer. Before the first
// entry the 1M window of Opus 5 never triggered in practice (no limit). Savings credit for removed tokens stops where that auto-compact
// would have removed them anyway.
const AUTO_WINDOW = [{ from: '2026-12-03', window: 400e3 }];
const autoLimit = ts => { let l = Infinity; const d = new Date(ts); for (const w of AUTO_WINDOW) if (d >= new Date(w.from + 'T00:00')) l = w.window - 33000; return l; };

module.exports = { DEFAULT_PRICES, priceFor, cost, autoLimit };
