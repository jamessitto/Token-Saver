'use strict';
// Backtest of ping/compact policies over the last month of interactive Claude Code transcripts (thin CLI over lib/simulate.js).
// Usage: node tools/backtest.js   (prints tables, writes docs/backtest-2026-11-18.md)
const fs = require('fs'), os = require('os'), path = require('path');
const { priceFor } = require('../lib/pricing');
const { loadEvents, buildGaps, run, optimize, listFiles } = require('../lib/simulate');
const T0 = Date.parse('2026-10-18T00:00:00Z'), T1 = Date.parse('2026-11-18T23:59:59Z');
const POLICY_NOTES = "## Method and assumptions\n- Transcripts: all `~/.claude/projects/*/*.jsonl`; any file with an `sdk-cli` entry is dropped; sidechain rows ignored for gaps; responses deduped by `message.id` across files (max per field), `<synthetic>` skipped. Window 2026-10-18..2026-11-18 UTC. Prices from `lib/pricing.js` (family match, so `claude-opus-4-6` = opus), plus `tokenSaver.prices` if set (none).\n- Gap = last main-chain request (assistant or tool_result entry, pings excluded) to the next real prompt; context C = input+read+cache write of the last assistant (post tokens after a compaction). Open final gaps (no later prompt) are assumed to last long enough for every ping and compaction to fire (upper bound of waste; live sessions are counted as ended).\n- Baseline = observed spend + modelled cost of the 61 observed idle compactions (summary call is not logged: pre x read + post x out) - observed ping cost. Each scenario replaces the observed return cost of every gap (cold C x w5m, warm C x read, or post x w5m after compaction) and adds its own pings (C x read each, every 4 min, max `maxPings`) and compactions (pre x read + post x out, post = median observed post-compaction context 9.6k).\n- Observed idle compactions are undone in the baseline (C = preTokens), so (a) is hypothetical and costs more than the real month.\n- Carry-over credit: after a compaction, later requests until the next observed compaction read (C - post) fewer tokens. This is the largest and least certain term; the \"no carry-over\" table drops it (it also ignores that an uncompacted session would hit auto-compact sooner, and any quality loss from compaction).\n- Not modelled: the \"away\" rule (no pings after 15 min without PC input), which would cut ping and compaction waste; ping output tokens; cache-hit shortfalls below 100%; 1h TTL combined with Token Saver (g+).\n- (g) rescales all observed w5m writes to the w1h price; gaps <= 60 min are warm.\n- Observed-cold test: first request after the prompt reads < 50% of the previous context.\n- Incident: session 7438ef15 sent 24 runaway pings on 2026-11-18 10:34-12:09Z (old v0.1.0 window); cost verified from the transcript at $0.42 (see Data).\n\n## Recommendation\n- With carry-over credit, all compaction policies save about 39-44% vs no Token Saver and differ by less than $10 of ~$230; without it they save about 23-24% and are within $2 of each other. Differences between (b), (c), (d), (e) are inside the modelling noise; the large effect is \"compact big idle contexts instead of paying a cold rewrite\" and, secondarily, \"do not ping or compact sessions that are over\".\n- Best grid cell: extendAbove 40k, hybridAbove 80k, compactAbove 150k-200k, maxPings 3, hybridPings 1 (about $5-9 cheaper than (d)/(e); (e) ranks 141/348 because hybridPings 2 and a 200k compaction threshold buy little). Suggested defaults: extendAbove 40k, hybridAbove 80k, compactAbove 150k, maxPings 3, hybridPings 1.\n- The end-of-answer marker (e+) is worth about $3.7 of waste (about 1.6%) per month; useful but minor.\n- 1h TTL alone is worse than doing nothing (+1.6%) and far worse than any Token Saver policy: every write costs 1.6x and most sessions' gaps are short. Not recommended; a 1h TTL combined with compaction of gaps > 60 min was not tested.\n";

// ---- prices (user overrides from VS Code settings) ----
let overrides = {};
try {
  const raw = fs.readFileSync(path.join(process.env.APPDATA || '', 'Code/User/settings.json'), 'utf8');
  let s; try { s = JSON.parse(raw); } catch { s = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')); }
  overrides = s['tokenSaver.prices'] || {};
} catch {}

const files = listFiles(path.join(os.homedir(), '.claude/projects'));
const loaded = loadEvents(files), sim = buildGaps(loaded, T0, T1, overrides);
const { gaps, base, obs, pingObs, pingN, unlogged, postMed } = sim, agg = loaded.agg;
const dollars = a => { const p = priceFor(a.model, overrides); return (a.in * p.in + a.out * p.out + a.w5m * p.w5m + a.w1h * p.w1h + a.read * p.read) / 1e6; };

// ---- scenarios: P = {E, pe, H1, p1, H2, p2, K, M} ----
const sc = (name, o, opts) => ({ name, P: Object.assign({ E: 0, pe: 0, H1: 0, p1: 0, H2: 0, p2: 0, K: 0, M: 0 }, o), opts: opts || {} });
const scen = [
  sc('(a) no Token Saver', {}),
  sc('(b30) old compact hook >=30k', { K: 30e3 }), sc('(b80) old compact hook >=80k', { K: 80e3 }),
  sc('(c) v0.1: extend>=40k (10 pings), compact>=100k', { E: 40e3, pe: 10, K: 100e3, M: 10 }),
  sc('(d) v0.2: extend 40-100k (6 pings), compact>=100k', { E: 40e3, pe: 6, K: 100e3, M: 6 }),
  sc('(e) v0.3: extend 40-100k x6, hybrid 100-200k (2 pings+compact), compact>=200k', { E: 40e3, pe: 6, H1: 100e3, p1: 2, K: 200e3, M: 6 }),
  sc('(e+) (e) with ideal end-of-answer marker', { E: 40e3, pe: 6, H1: 100e3, p1: 2, K: 200e3, M: 6 }, { marker: 1 }),
  sc('(g) 1h TTL, no Token Saver', {}, { ttl1h: 1 }),
];
const R = (s, o) => Object.assign(run(sim, overrides, s.P, Object.assign({}, s.opts, o)), { s });
const res = scen.map(s => R(s)), A = res[0].usd, sg = v => (v >= 0 ? '+' : '') + v.toFixed(2);
const famD = r => Object.entries(r.fam).map(([k, v]) => `${k} ${sg(v - (res[0].fam[k] || 0))}`).join(', ');
const row = r => `| ${r.s.name} | ${r.usd.toFixed(2)} | ${sg(r.usd - A)} (${((r.usd - A) / A * 100).toFixed(1)}%) | ${r.pings} | ${r.compacts} | ${r.wasted.toFixed(2)} | ${famD(r)} |`;
const res2 = scen.map(s => R(s, { carry: false })), A2 = res2[0].usd;
const grid = [];
for (const E of [20e3, 40e3, 60e3, 80e3]) for (const H of [80e3, 100e3, 150e3]) for (const K of [150e3, 200e3, 300e3]) for (const Mp of [2, 3, 4, 6]) for (const hp of [1, 2, 3]) {
  if (H >= K || E >= H) continue;
  const s = sc(`E${E / 1e3}k H${H / 1e3}k K${K / 1e3}k maxPings ${Mp} hybridPings ${hp}`, { E, pe: Mp, H1: H, p1: hp, K, M: Mp }); grid.push(R(s));
}
grid.sort((x, y) => x.usd - y.usd);
const eRank = grid.findIndex(r => r.s.P.E === 40e3 && r.s.P.H1 === 100e3 && r.s.P.K === 200e3 && r.s.P.M === 6 && r.s.P.p1 === 2) + 1;
const opt = optimize(sim, overrides, { start: scen[5].P }), fmtP = P => `E ${P.E / 1e3}k x${P.pe}, H1 ${P.H1 / 1e3}k x${P.p1}, H2 ${P.H2 ? `${P.H2 / 1e3}k x${P.p2}` : 'off'}, K ${P.K / 1e3}k, M ${P.M}`;
const inc = [...agg.values()].filter(a => a.ping && a.file.includes('7438ef15') && a.ts >= Date.parse('2026-11-18T10:34:00Z') && a.ts <= Date.parse('2026-11-18T12:09:00Z'));
const fin = gaps.filter(g => !g.final);
const stats = [`Files: ${files.length}, dropped ${loaded.dropped} (sdk-cli), kept ${loaded.sessions.length}. Unique API responses in window: ${sim.nResp}.`,
  `Observed spend $${obs.toFixed(2)} incl. observed pings $${pingObs.toFixed(2)} (${pingN} replies); unlogged idle compactions added $${unlogged.toFixed(2)}; base without pings $${base.toFixed(2)}.`,
  `Gaps: ${fin.length} (>5 min: ${fin.filter(g => g.g > 5).length}, of which observed cold ${fin.filter(g => g.g > 5 && g.obsCold).length}); final open gaps ${gaps.length - fin.length}; observed idle compactions ${gaps.filter(g => g.idle).length}; post-compaction context used ${postMed} tokens.`,
  `Price overrides from settings: ${JSON.stringify(overrides)}`,
  `Incident 7438ef15 (2026-11-18 10:34-12:09Z): ${inc.length} ping replies, $${inc.reduce((t, a) => t + dollars(a), 0).toFixed(3)}.`];
const row2 = r => `| ${r.s.name} | ${r.usd.toFixed(2)} | ${sg(r.usd - A2)} (${((r.usd - A2) / A2 * 100).toFixed(1)}%) | ${r.wasted.toFixed(2)} |`;
const top = grid.slice(0, 10).map((r, i) => `| ${i + 1} | ${r.s.name} | ${r.usd.toFixed(2)} | ${sg(r.usd - A)} | ${r.pings} | ${r.compacts} | ${r.wasted.toFixed(2)} |`).join('\n');
const optTxt = `## Optimizer (coordinate descent + 20 seeded starts, 10k grid 20k-300k, pings 1-8, M ${opt.P.M}, with carry-over)\n${fmtP(opt.P)}: $${opt.usd.toFixed(2)} (${sg(opt.usd - A)} vs (a)), ${opt.pings} pings, ${opt.compacts} compacts, wasted $${opt.wasted.toFixed(2)}; ${opt.evals} evals in ${opt.ms} ms.`;
const out = `# Token Saver backtest, 2026-10-18 to 2026-11-18 (UTC)\n\n## Data\n${stats.map(s => '- ' + s).join('\n')}\n\n## Results\n| Scenario | Modelled $ | vs (a) | #pings | #compacts | wasted $ | delta by model family ($) |\n|---|---|---|---|---|---|---|\n${res.map(row).join('\n')}\n\n## Sensitivity: no carry-over credit (compaction does not shrink later requests)\n| Scenario | Modelled $ | vs (a) | wasted $ |\n|---|---|---|---|\n${res2.map(row2).join('\n')}\n\n## Grid top 10 (of ${grid.length})\n| # | Params | $ | vs (a) | pings | compacts | wasted $ |\n|---|---|---|---|---|---|---|\n${top}\n\nScenario (e) ranks ${eRank} of ${grid.length}.\n\n${optTxt}\n\n${POLICY_NOTES}`;
console.log(out);
fs.writeFileSync(path.join(__dirname, '../docs/backtest-2026-11-18.md'), out);
