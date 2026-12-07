'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { Session } = require('./lib/transcripts');
const { Scheduler, TTL, barBand } = require('./lib/scheduler');
const actions = require('./lib/actions');
const pricing = require('./lib/pricing');

const CLAUDE = path.join(os.homedir(), '.claude');
const PROJECTS = path.join(CLAUDE, 'projects');
const DATA = path.join(CLAUDE, 'token-saver');
const EXT_HISTORY = path.join(DATA, 'extender-history.jsonl');
const ARCHIVE = path.join(DATA, 'usage-archive.json'); // daily usage buckets kept after transcripts are deleted
const SET_HISTORY = path.join(DATA, 'settings-history.jsonl'); // threshold settings over time (simulator Actual column)
const LOCKS = path.join(os.tmpdir(), 'token-saver-locks');
const BUS = path.join(DATA, 'bus.jsonl'); // notices + button clicks shared by all VS Code windows
const WIN = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const CMDS = ['cancel', 'resume', 'extendInstead', 'planCompact', 'compactNow']; // scheduler methods reachable from notices, toasts and the bus
const RECENT = 12 * 3600e3;
const VERSION_FILE = path.join(DATA, 'version.json'); // newest Token Saver build any window has run
const BUFFER = 33000; // Claude Code's autocompact buffer: 20k max output + 13k

// Context window: transcripts drop the "[1m]" suffix, so read it from the env vars Claude Code uses; Opus 5 is 1M natively.
function windowFor(model) {
  // the extension host does not get Claude Code's settings.json env (CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000 lives there)
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(CLAUDE, 'settings.json'), 'utf8')).env || {}; } catch { /* no settings */ }
  const env = Object.assign({}, file, process.env), m = model || '', fam = /opus/.test(m) ? 'OPUS' : /sonnet/.test(m) ? 'SONNET' : /haiku/.test(m) ? 'HAIKU' : null;
  if (+env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return +env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (/\[1m\]/i.test((fam && env[`ANTHROPIC_DEFAULT_${fam}_MODEL`]) || '') || /\[1m\]/i.test(env.ANTHROPIC_MODEL || '')) return 1e6;
  return /opus-5/.test(m) ? 1e6 : 200e3;
}
const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

const fmtK = n => n == null ? '?' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
const mmss = ms => { const s = Math.max(0, Math.round(ms / 1e3)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const clock = t => new Date(t).toLocaleTimeString('fr-FR'); // tooltip times: a ticking countdown rebuilt the hover every second and closed it
const label = s => `"${(s.title || s.first || s.sid || '').slice(0, 50)}"`;

function cfg() {
  const c = vscode.workspace.getConfiguration('tokenSaver');
  return {
    enabled: c.get('enabled'), extendAbove: c.get('extendAbove'), hybridAbove: c.get('hybridAbove'), compactAbove: c.get('compactAbove'), maxPings: Math.min(c.get('maxPings'), 8),
    extendPings: c.get('extendPings'), hybridPings: c.get('hybridPings'), hybrid2Above: c.get('hybrid2Above'), hybrid2Pings: c.get('hybrid2Pings'),
    awayMin: c.get('awayMinutes'), toasts: c.get('windowsNotifications'),
    leadSec: c.get('leadSeconds'), warnSec: c.get('warnSeconds'), python: c.get('python'),
    compactHistory: c.get('compactHistory').replace(/^~/, os.homedir()), prices: c.get('prices'),
    ponytailResults: c.get('ponytailResults').replace(/^~/, os.homedir()), ponytailAssumed: c.get('ponytailAssumedReduction'),
  };
}

function lock(key) {
  try { fs.mkdirSync(LOCKS, { recursive: true }); fs.closeSync(fs.openSync(path.join(LOCKS, key + '.lock'), 'wx')); return true; } catch { return false; }
}

function appendJsonl(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, rec)) + '\n');
}

function readJsonl(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

function activate(context) {
  const sessions = new Map(); // transcript path -> Session
  const out = vscode.window.createOutputChannel('Token Saver');
  const logLine = m => out.appendLine(`${new Date().toISOString()} ${m}`);
  const cdpScript = context.asAbsolutePath(path.join('python', 'idle-compact-cdp.py'));
  actions.setUserDataDir(path.resolve(context.globalStorageUri.fsPath, '..', '..', '..')); // <user data>/User/globalStorage/<ext>
  try { if (actions.argvAutoPort(path.join(os.homedir(), '.vscode', 'argv.json'))) logLine('argv.json: "remote-debugging-port" set to "0" (automatic), applies at the next VS Code start'); }
  catch (e) { logLine('argv.json ' + e); }

  // stale locks from earlier days
  try { for (const f of fs.readdirSync(LOCKS)) { const p = path.join(LOCKS, f); if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); } } catch { /* none yet */ }

  let lastIdle = null; // PC idle at the last away check, logged with the ping (calibrates the simulator's away rule)
  const sched = new Scheduler({
    now: () => Date.now(),
    get cfg() { return cfg(); },
    lock,
    away: async () => (lastIdle = await actions.idleMs(cfg().python)) > cfg().awayMin * 60e3,
    ping: async s => { logLine(`ping ${s.sid} ctx=${s.ctx}`); const w = await actions.sendPing(s, cfg().python, cdpScript); if (String(w).startsWith('noport')) checkCdp(); return w; },
    compact: async s => { logLine(`compact ${s.sid} ctx=${s.ctx}`); const w = await actions.sendCompact(s, cfg().python, cdpScript); if (String(w).startsWith('noport')) checkCdp(); return w; },
    cdpDown: () => cdpUp === false,
    log: (kind, rec) => {
      logLine(`${kind} ${JSON.stringify(Object.assign({}, rec, { sess: undefined }))}`);
      if (kind === 'compact') actions.logCompact(cfg().compactHistory, rec.sess, rec.pre, rec.post, rec.boundaryTs);
      if (/^(compact|outcome|away|cap)$/.test(kind)) closeNotice(rec.sid || (rec.sess && rec.sess.sid)); // episode over: close its notice everywhere
      if (kind !== 'compact') appendJsonl(EXT_HISTORY, Object.assign({ kind }, rec, rec.usage ? { usd: pricing.cost(rec.usage, rec.model, cfg().prices).total } : {},
        kind === 'ping' && lastIdle != null ? { idleMin: +(lastIdle / 6e4).toFixed(1) } : {}));
    },
    ui: { notify },
  });

  function message(ep, kind, info) {
    const s = ep.sess, c = cfg();
    switch (kind) {
      case 'compact-warn': return { warn: true, title: 'Token Saver', body: `auto-compact of ${label(s)} (${fmtK(ep.ctx)} context) in ${c.warnSec}s`, buttons: [], interactive: true, ttl: (c.warnSec + 90) * 1e3,
        link: ['Ping instead', 'extendInstead'], toastButtons: [['Cancel auto-compact', 'cancel']] };
      case 'extend-start': return { title: 'Cache Life Extender', body: `keeping ${label(s)} (${fmtK(ep.ctx)}) warm, ping 1/${info.max}${info.hybrid ? ', then auto-compact' : ''}`, buttons: [], interactive: true, ttl: (info.max * c.leadSec + 330) * 1e3,
        link: ['Auto-compact instead', 'compactNow'], toastButtons: [['Cancel ping', 'cancel'], ['Auto-compact instead of ping', 'compactNow']] };
      case 'finished': return { title: 'Token Saver', body: `session finished: ${label(s)} (${fmtK(ep.ctx)} context), no ping, no auto-compact`, buttons: [], interactive: true,
        ttl: Math.max(5e3, info.until - Date.now()), link: ['Ping (30 s before expiry)', 'extendInstead'], link2: ['Auto-compact', 'compactNow'], toastButtons: [['Ping', 'extendInstead'], ['Auto-compact', 'compactNow']] };
      case 'compact-ok': {
        const p = pricing.priceFor(s.model, c.prices), saved = Math.max(0, (info.pre || 0) - (info.post || 0));
        return { title: 'Token Saver', body: `compacted ${label(s)} ${fmtK(info.pre)} → ${fmtK(info.post)}: saved ${fmtK(saved)} tokens (−${info.pre ? Math.round(100 * saved / info.pre) : 0}%), ≈ $${(saved * p.read / 1e6).toFixed(2)} per later request, $${(saved * p.w5m / 1e6).toFixed(2)} if the cache goes cold`, buttons: [], interactive: true };
      }
      case 'compact-fail': return { warn: true, title: 'Token Saver', body: `auto-compact of ${label(s)} (${fmtK(ep.ctx)} context) failed: ${actions.explain(info.word)}`, buttons: [], interactive: true };
      case 'ping-fail': return { warn: true, title: 'Cache Life Extender', body: `ping failed for ${label(s)}, cache will go cold: ${actions.explain(info.error)}`, buttons: [], interactive: true };
    }
    return null;
  }

  // Run a notice/toast command: here (no-op unless this window owns the episode) and in every other window over the bus.
  function runCmd(sid, cmd) {
    if (!CMDS.includes(cmd) || !sid) return;
    sched[cmd](sid);
    try { appendJsonl(BUS, { type: 'cmd', win: WIN, sid, cmd }); } catch (e) { logLine('bus ' + e); }
    closeNotice(sid);
  }

  // Interactive notices are progress notifications: unlike showInformationMessage they can be closed from code, so acting on
  // one (Cancel button or the link) or the episode ending closes the copy in every window. One open notice per session.
  const openNotices = new Map(); // sid -> resolve
  function closeNotice(sid, fromBus) {
    if (!sid) return;
    const r = openNotices.get(sid);
    if (r) { openNotices.delete(sid); r(); }
    if (!fromBus) try { appendJsonl(BUS, { type: 'close', win: WIN, sid }); } catch (e) { logLine('bus ' + e); }
  }
  function show(m, sid) {
    const t = new Date(m.at || Date.now()).toLocaleTimeString('fr-FR'); // when the event happened (bus copies keep the origin time)
    if (!m.interactive) {
      const fn = m.warn ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      fn(`${m.title} [${t}]: ${m.body}`);
      return;
    }
    closeNotice(sid, true); // a newer notice for the same session replaces the old one
    const cmdLink = (label, cmd) => `[${label}](command:tokenSaver.noticeCmd?${encodeURIComponent(JSON.stringify([sid, cmd]))})`;
    const link = [m.link, m.link2].filter(Boolean).map(l => ' ' + cmdLink(l[0], l[1])).join(' ·') + ' · ' + cmdLink('Dismiss', 'dismiss');
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${m.title} [${t}]`, cancellable: true }, (progress, token) => new Promise(resolve => {
      openNotices.set(sid, resolve);
      progress.report({ message: m.body + link });
      token.onCancellationRequested(() => m.link ? runCmd(sid, 'cancel') : closeNotice(sid)); // X on a result notice just closes it everywhere
      setTimeout(() => closeNotice(sid, true), m.ttl || 300e3);
    }));
  }

  const toastButtons = (m, sid) => (m.toastButtons || []).map(([l, cmd]) => [l, `vscode://local.token-saver/cmd?sid=${encodeURIComponent(sid)}&cmd=${cmd}`]);
  function notify(ep, kind, info) {
    const m = message(ep, kind, info);
    if (!m) return;
    m.at = Date.now();
    show(m, ep.sid);
    try { appendJsonl(BUS, Object.assign({ type: 'note', win: WIN, sid: ep.sid }, m)); } catch (e) { logLine('bus ' + e); }
    if (cfg().toasts) actions.toast(m.title, m.body, toastButtons(m, ep.sid));
  }

  // Toast buttons arrive as vscode://local.token-saver/cmd?sid=..&cmd=.. in whichever window Windows picks.
  context.subscriptions.push(vscode.window.registerUriHandler({ handleUri(uri) {
    const q = new URLSearchParams(uri.query);
    logLine(`uri ${uri.path} ${uri.query}`);
    if (uri.path === '/cmd') runCmd(q.get('sid'), q.get('cmd'));
  } }));

  // Ping channel health: pings and /compact need VS Code's CDP port. Warn before a ping is due, not only when it fails:
  // once per outage in this window, and at most once an hour across windows (others get it over the bus).
  let cdpUp = null, cdpDownChecks = 0;
  const restartVsCode = () => { logLine('restart VS Code (debug port)'); actions.restartVsCode(() => vscode.commands.executeCommand('workbench.action.quit')); };
  async function checkCdp() {
    const ok = await actions.cdpOk();
    if (ok !== cdpUp) logLine(`cdp ${ok ? 'up' : 'down'}`);
    cdpDownChecks = ok ? 0 : cdpDownChecks + 1;
    if (cdpDownChecks === 2 && cfg().enabled && lock(`cdpdown-${Math.floor(Date.now() / 3600e3)}`)) {
      const m = { warn: true, title: 'Token Saver', body: `pings and auto-compact cannot work: ${actions.PORT_FIX}`, buttons: [], at: Date.now() };
      vscode.window.showWarningMessage(`${m.title}: ${m.body}`, 'Restart VS Code').then(b => { if (b) restartVsCode(); });
      try { appendJsonl(BUS, Object.assign({ type: 'note', win: WIN, sid: null }, m)); } catch (e) { logLine('bus ' + e); }
      if (cfg().toasts) actions.toast(m.title, m.body);
    }
    cdpUp = ok;
  }

  try { if (fs.statSync(BUS).size > 512e3) fs.writeFileSync(BUS, ''); } catch { /* no bus yet */ }
  let busOff = 0;
  try { busOff = fs.statSync(BUS).size; } catch { /* no bus yet */ }
  function readBus() {
    let size;
    try { size = fs.statSync(BUS).size; } catch { return; }
    if (size < busOff) busOff = 0;
    if (size === busOff) return;
    const buf = Buffer.alloc(size - busOff), fd = fs.openSync(BUS, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, busOff); } finally { fs.closeSync(fd); }
    const text = buf.toString('utf8'), cut = text.lastIndexOf('\n') + 1; // keep a half-written line for next time
    busOff += Buffer.byteLength(text.slice(0, cut));
    for (const line of text.slice(0, cut).split('\n')) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.win === WIN || Date.now() - Date.parse(r.ts) > 120e3) continue;
      if (r.type === 'note') show(r, r.sid);
      else if (r.type === 'close') closeNotice(r.sid, true);
      else if (r.type === 'cmd' && CMDS.includes(r.cmd)) sched[r.cmd](r.sid); // no-op unless this window owns it
    }
  }

  function inWorkspace(cwd) {
    if (!cwd) return false;
    const c = path.resolve(cwd).toLowerCase() + path.sep;
    return (vscode.workspace.workspaceFolders || []).some(f => c.startsWith(path.resolve(f.uri.fsPath).toLowerCase() + path.sep));
  }

  function mine() { return [...sessions.values()].filter(s => s.sid && s.entrypoint !== 'sdk-cli' && inWorkspace(s.cwd)); }

  // An older build in another window must not act next to a newer one (the v0.1 runaway pings): go passive and say so once.
  const myVersion = context.extension.packageJSON.version;
  let outdatedWarned = false;
  const seenVersion = () => { try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')).version; } catch { return null; } };
  try { const v = seenVersion(); if (!v || newer(myVersion, v)) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(VERSION_FILE, JSON.stringify({ version: myVersion })); } } catch { /* read-only */ }
  function outdated() {
    const v = seenVersion();
    if (!v || !newer(v, myVersion)) return false;
    if (!outdatedWarned) {
      outdatedWarned = true; logLine(`outdated ${myVersion} < ${v}: passive`);
      vscode.window.showWarningMessage(`Token Saver ${v} is installed but this window still runs ${myVersion}: reload it (no pings or compacts from this window meanwhile).`, 'Reload')
        .then(a => { if (a) vscode.commands.executeCommand('workbench.action.reloadWindow'); });
    }
    return true;
  }

  function poll() {
    const cutoff = Date.now() - RECENT;
    let dirs = [];
    try { dirs = fs.readdirSync(PROJECTS); } catch { return; }
    for (const d of dirs) {
      let names = [];
      try { names = fs.readdirSync(path.join(PROJECTS, d)); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const p = path.join(PROJECTS, d, n);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.mtimeMs < cutoff) { sessions.delete(p); continue; }
        if (!sessions.has(p)) sessions.set(p, new Session(p));
        sessions.get(p).update();
      }
    }
    for (const p of sessions.keys()) if (!fs.existsSync(p)) sessions.delete(p);
    readBus();
    if (cfg().enabled && !outdated()) sched.tick(mine());
  }

  let claudeTab = null; // label of the last active Claude Code chat tab in this window
  function readTabs() {
    const isClaude = t => t && t.input instanceof vscode.TabInputWebview && /claudeVSCodePanel/.test(t.input.viewType);
    const g = vscode.window.tabGroups, act = isClaude(g.activeTabGroup.activeTab) ? g.activeTabGroup.activeTab : g.all.map(x => x.activeTab).find(isClaude);
    if (act) claudeTab = act.label; else if (!g.all.some(x => x.tabs.some(isClaude))) claudeTab = null;
  }
  readTabs();
  context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(readTabs), vscode.window.tabGroups.onDidChangeTabGroups(readTabs));
  // Claude Code pads duplicate tab labels with trailing spaces, truncates with "…" and labels untitled chats with the first prompt
  const norm = x => (x || '').replace(/\s+/g, ' ').trim();
  const tabMatch = (s, lab) => { const l = norm(lab), pre = l.endsWith('…') && l.slice(0, -1); return [s.title, s.first].some(t => (t = norm(t)) && (t === l || (pre && t.startsWith(pre)))); };
  const freshTab = () => claudeTab === 'Claude Code'; // a new chat: no transcript until its first prompt

  function current() {
    const ms = mine();
    if (claudeTab) { const hit = ms.find(s => tabMatch(s, claudeTab)); if (hit) return hit; if (freshTab()) return null; }
    // real activity only: ping replies update ctxTs, which made the bar follow the session being pinged
    return ms.sort((a, b) => Math.max(b.lastUserTs, b.lastActivityTs) - Math.max(a.lastUserTs, a.lastActivityTs))[0] || null;
  }

  // Live view of one session (ReRead feature): context, warm-until, cost split.
  function live(s) {
    if (!s) return null;
    const now = Date.now(), c = cfg(), st = sched.status(s.sid, now);
    // the transcript's last request (any window, pings included), not the episode's own warmAt: a cancelled or foreign episode lagged behind
    // API traffic only (responses, pings): a <task-notification> user entry with no request after it restarted the clock (bar 0:13 vs Claude "idle 13m")
    const warmUntil = Math.max(s.ctxTs, s.lastPingTs) + (s.saw1h ? 3600e3 : TTL);
    const stopped = st ? st.kind === 'cancelled' : sched.precancel.has(s.sid), mode = sched.mode(s.ctx);
    // what the plan switch shows: ping | hybrid | compact (planned), finished (nothing will run until the next prompt), null (paused / failed);
    // why = the reason in words (your click, the ✅ marker or the context-size tier); nextAt = when the next action runs (null: after the turn)
    const hyb = c.hybridAbove != null ? c.hybridAbove : c.compactAbove, k = st ? st.kind : mode;
    const tier = { none: `context below ${fmtK(c.extendAbove)}: no ping, no auto-compact`, extend: `context ${fmtK(c.extendAbove)}–${fmtK(hyb)}: up to ${c.extendPings ?? c.maxPings} ping(s)`,
      hybrid: `context ${fmtK(hyb)}–${fmtK(c.compactAbove)}: ping(s), then auto-compact`, compact: `context ≥ ${fmtK(c.compactAbove)}: auto-compact` };
    let plan, why;
    if (sched.paused || !c.enabled) [plan, why] = [null, 'paused'];
    else if (stopped) [plan, why] = ['finished', 'finished by you, until your next prompt'];
    else if (k === 'finished') [plan, why] = ['finished', 'session finished (✅ no ping needed)'];
    else if (k === 'failed') [plan, why] = [null, 'the last ping / auto-compact failed'];
    else if (st && st.state === 'done') [plan, why] = ['finished', 'nothing left to run, the cache will expire'];
    else [plan, why] = [{ extend: 'ping', hybrid: 'hybrid', compact: 'compact', none: 'finished' }[k] || null,
      (st && st.manual ? (k === 'hybrid' ? 'your ping, then auto-compact' : 'your choice') : tier[k] || '') + (st ? '' : ' (after this turn)')];
    const nextAt = !st || !/^(extend|hybrid|compact)$/.test(k) || st.state === 'confirm' ? null : k === 'compact' ? st.at : st.warmUntil - TTL + c.leadSec * 1e3;
    const split = { in: 0, out: 0, w5m: 0, w1h: 0, read: 0, total: 0 };
    for (const [m, u] of Object.entries(s.byModel)) { const k = pricing.cost(u, m, c.prices); for (const x in split) split[x] += k[x]; }
    const p = pricing.priceFor(s.model, c.prices);
    const window = windowFor(s.model);
    // cache cold: how the idle period ended (no action / pings / auto-compact) and why
    let ended = null;
    const lc = sched.last.get(s.sid);
    if (lc && lc.at >= s.lastUserTs) ended = { how: `auto-compacted ${fmtK(lc.pre)} → ${fmtK(lc.post)}`, why: 'auto-compact tier or your choice' };
    else if (warmUntil <= now) {
      const n = st ? st.pings : 0;
      ended = { how: n ? `${n} ping${n > 1 ? 's' : ''}, then the cache expired` : 'no action, the cache expired',
        why: !st ? (mode === 'none' ? tier.none : 'no idle period seen in this window') : st.kind === 'finished' ? '✅ no ping needed' : st.kind === 'cancelled' ? 'you marked it finished'
          : st.kind === 'failed' ? 'the last ping / auto-compact failed' : st.away ? 'you were away' : st.manual ? 'your ping' : tier[st.kind] || tier[mode] || '' };
    }
    return { sid: s.sid, title: s.title || s.first, model: s.model, ctx: s.ctx, warmUntil, now, status: st, usage: s.usage, cost: split,
      window, buffer: BUFFER, baseline: s.baseline, left: Math.max(0, window - (s.ctx || 0) - BUFFER),
      coldRewrite: (s.ctx || 0) * p.w5m / 1e6, mode, plan, why, nextAt, ended, current: false, paused: sched.paused || !c.enabled };
  }

  function liveAll() {
    const cur = current(), now = Date.now(), out = cur ? [Object.assign(live(cur), { current: true })] : freshTab() ? [{ fresh: true, current: true, title: 'New session', now }] : [];
    for (const s of mine()) {
      if (s === cur || out.length >= 4) continue;
      const L = live(s);
      if (L.warmUntil > now || (L.status && /^(wait|warned|retry|confirm)$/.test(L.status.state))) out.push(L);
    }
    return out;
  }

  // Status bar: "<icon> 76k · 3:41" = status, current session context, cache warm time left (or auto-compact countdown).
  // Icon -> meaning, most urgent first; the tooltip spells it out.
  function statusIcon(L) {
    const st = L.status, left = L.warmUntil - L.now;
    if (cdpUp === false) return ['$(warning)', 'Pings and auto-compact cannot work: ' + actions.PORT_FIX];
    if (L.paused) return ['$(debug-pause)', 'Paused in this window'];
    if (st && st.kind === 'failed') return ['$(error)', 'Last ping / auto-compact failed (see the notification)'];
    if (st && st.state === 'confirm') return ['$(loading~spin)', 'Compacting'];
    if (st && st.kind === 'compact' && /warned|retry/.test(st.state)) return ['$(fold)', `Auto-compact at ${clock(st.at)}`];
    if (st && /extend|hybrid/.test(st.kind) && st.pings) return ['$(sync)', `Keeping warm: ping ${st.pings}/${st.max}${st.kind === 'hybrid' ? ', then auto-compact' : ''}`];
    if (st && st.kind === 'cancelled') return ['$(circle-slash)', 'Pings / auto-compact cancelled until your next prompt'];
    if (st && st.kind === 'finished') return ['$(check)', 'Session finished (the last answer said no ping needed): no ping, no auto-compact'];
    if (left <= 0) return ['$(history)', 'Cache cold'];
    return ['$(history)', 'Waiting'];
  }
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  bar.command = 'tokenSaver.openDashboard';
  let lastTip = null;
  function render() {
    const L = live(current());
    bar.color = bar.backgroundColor = undefined;
    if (!L) { lastTip = null; bar.text = freshTab() ? '$(history) New session' : '$(history)'; bar.tooltip = freshTab() ? 'Token Saver: new Claude Code session (no request yet)' : 'Token Saver: no recent Claude Code session in this workspace'; bar.show(); return; }
    const left = L.warmUntil - L.now, st = L.status;
    const used = Math.round(100 * (L.ctx || 0) / L.window);
    const [icon, meaning] = statusIcon(L);
    const countdown = st && st.kind === 'compact' && /warned|retry/.test(st.state);
    const usd = v => '$' + v.toFixed(2), u = L.usage;
    bar.text = `${icon} ${fmtK(L.ctx)} · ${countdown ? mmss(st.at - L.now) : left > 0 ? mmss(left) : 'cold'} · ${usd(L.cost.total)} / ${today == null ? '…' : usd(today)}`;
    // > 3 min green, 1-3 min yellow (warning) background, < 1 min orange + blinking warning background, cold grey text (VS Code allows only warning / error backgrounds)
    const band = barBand(left);
    if (band === 'cold') bar.color = '#8f8e86';
    else if (band === 'low') { if (Math.floor(L.now / 1e3) % 2) bar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground'); else bar.color = '#f0883e'; }
    else if (band === 'mid') bar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    else bar.color = '#51d08a';
    const pct = v => L.cost.total ? Math.round(100 * v / L.cost.total) + '%' : '-';
    const arg = a => encodeURIComponent(JSON.stringify(a)), act = (l, plan) => `[${l}](command:tokenSaver.plan?${arg([L.sid, plan])})`;
    const next = L.ended ? `✓ Session finished: ${L.ended.how} (${L.ended.why})` : L.paused ? 'Paused in this window'
      : `Next: **${{ ping: 'ping', hybrid: 'ping, then auto-compact', compact: 'auto-compact', finished: 'nothing (finished)' }[L.plan] || 'nothing'}**${L.nextAt ? ' at ' + clock(L.nextAt) : ''} · ${L.why || ''}`;
    const md = new vscode.MarkdownString(
      `${icon} **${meaning}**${cdpUp === false ? ' [$(debug-restart) Restart VS Code](command:tokenSaver.restartVsCode)' : ''}\n\n**${(L.title || L.sid).slice(0, 80).replace(/[[\]|*_]/g, '')}**  \n${next}\n\n` +
      (L.ended ? '' : `${act('$(sync) Ping', 'ping')} · ${act('$(fold) Auto-compact', 'compact')} · ${act('$(check) Finished', 'finished')} · `) +
      `[$(comment-discussion) Open session](command:tokenSaver.openSession?${arg([L.sid])}) · [$(info) Details](command:tokenSaver.openDashboard?${arg([L.sid])}) · [$(graph) Dashboard](command:tokenSaver.openDashboard)\n\n---\n\n` +
      `${L.model || ''} · context **${fmtK(L.ctx)} / ${fmtK(L.window)} tokens (${used}%)** · ${fmtK(L.left)} left before auto-compact · ${left > 0 ? 'warm until ' + clock(L.warmUntil) : 'cache cold'}\n\n` +
      `| Session cost | Tokens | Cost | Share |\n|:---|---:|---:|---:|\n` +
      `| Input Tokens | ${fmtK(u.in)} | ${usd(L.cost.in)} | ${pct(L.cost.in)} |\n` +
      `| Cache Miss (Write) | ${fmtK(u.w5m + u.w1h)} | ${usd(L.cost.w5m + L.cost.w1h)} | ${pct(L.cost.w5m + L.cost.w1h)} |\n` +
      `| Cache Hit (Read) | ${fmtK(u.read)} | ${usd(L.cost.read)} | ${pct(L.cost.read)} |\n` +
      `| Output Tokens | ${fmtK(u.out)} | ${usd(L.cost.out)} | ${pct(L.cost.out)} |\n` +
      `| **Total** | **${fmtK(u.in + u.out + u.read + u.w5m + u.w1h)}** | **${usd(L.cost.total)}** | |\n\n` +
      `Cold rewrite of this context: ${usd(L.coldRewrite)} · today, all sessions: ${today == null ? '…' : usd(today)}`, true);
    md.isTrusted = true; // not { enabledCommands }: VS Code compares isTrusted by identity, so an object re-renders the hover every tick (title is stripped of [ ] so it cannot inject links)
    if (md.value !== lastTip) { lastTip = md.value; bar.tooltip = md; }
    bar.show();
  }

  // Usage scan worker (dashboard data)
  const worker = new Worker(path.join(__dirname, 'lib', 'usage-worker.js'), { workerData: { root: PROJECTS } });
  const waiting = {};
  worker.on('message', m => { for (const k of Object.keys(m)) if (waiting[k]) { const w = waiting[k]; delete waiting[k]; w.forEach(f => f(m)); } });
  worker.on('error', e => logLine('worker error ' + e));
  const ask = (msg, key) => new Promise(r => { (waiting[key] = waiting[key] || []).push(r); worker.postMessage(msg); });
  // today's cost over all sessions (status bar), from the worker's incremental scan
  let today = null;
  async function refreshToday() {
    const { buckets } = await ask('scan', 'buckets'), d = new Date(), key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    today = buckets.filter(b => b.d === key).reduce((t, b) => t + pricing.cost(b, b.model, cfg().prices).total, 0);
  }

  // Claude Code deletes transcripts after cleanupPeriodDays (2026-11-25: everything before Oct 26 lost).
  // Keep every daily bucket and session title ever scanned; live transcripts win for the same key.
  function withArchive(buckets, meta) {
    let a = { buckets: {}, sessions: {} };
    try { a = Object.assign(a, JSON.parse(fs.readFileSync(ARCHIVE, 'utf8'))); } catch { /* first run */ }
    for (const b of buckets) a.buckets[`${b.d}|${b.model}|${b.project}|${b.sid}`] = b;
    Object.assign(a.sessions, meta);
    try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(ARCHIVE + '.tmp', JSON.stringify(a)); fs.renameSync(ARCHIVE + '.tmp', ARCHIVE); } catch (e) { logLine('archive ' + e); }
    return { buckets: Object.values(a.buckets), meta: a.sessions };
  }

  let panel = null;
  // Settings as the simulator's policy P (lib/simulate.js) and as the dashboard's cfg.
  const simP = c => ({ extendAbove: c.extendAbove, extendPings: c.extendPings, hybridAbove: c.hybridAbove, hybridPings: c.hybridPings,
    hybrid2Above: c.hybrid2Above, hybrid2Pings: c.hybrid2Pings, compactAbove: c.compactAbove, maxPings: c.maxPings, awayMinutes: c.awayMin,
    P: { E: c.extendAbove, pe: c.extendPings, H1: c.hybridAbove, p1: c.hybridPings, H2: c.hybrid2Above, p2: c.hybrid2Pings, K: c.compactAbove, M: c.maxPings } });
  // one line per settings change, shared by all windows (a duplicate from a race is harmless)
  function logSettings() {
    const c = cfg(), rec = { P: simP(c).P, away: c.awayMin }, last = readJsonl(SET_HISTORY).pop();
    if (!last || JSON.stringify({ P: last.P, away: last.away }) !== JSON.stringify(rec)) appendJsonl(SET_HISTORY, rec);
  }
  logSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('tokenSaver')) logSettings(); }));
  async function dashData() {
    const c = cfg();
    const [scan, { compactions }] = [await ask('scan', 'buckets'), await ask({ compactions: c.compactHistory }, 'compactions')];
    const { buckets, meta } = withArchive(scan.buckets, scan.sessions);
    let since = null, eval_ = null;
    try { since = fs.readFileSync(path.join(CLAUDE, 'skills', 'ponytail', '.installed'), 'utf8').trim(); } catch { /* not installed */ }
    try { eval_ = JSON.parse(fs.readFileSync(c.ponytailResults, 'utf8')); } catch { /* not measured yet */ }
    return { version: myVersion, colors: vscode.workspace.getConfiguration('tokenSaver').get('colors') || {}, buckets, meta, compactions, extender: readJsonl(EXT_HISTORY), prices: Object.assign({}, pricing.DEFAULT_PRICES, c.prices),
      ponytail: { since, assumed: c.ponytailAssumed, measured: eval_ && eval_.summary ? eval_.summary : null },
      cfg: simP(c), settingsHistory: readJsonl(SET_HISTORY) };
  }

  let detailsSid = null; // status bar "Details": open the dashboard on that session's Details view
  function openDashboard(sid) {
    detailsSid = typeof sid === 'string' ? sid : null;
    if (panel) { panel.reveal(); if (detailsSid) panel.webview.postMessage({ type: 'details', sid: detailsSid }); return; }
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel = vscode.window.createWebviewPanel('tokenSaver.dashboard', 'Token Saver', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    const w = panel.webview, uri = f => w.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    panel.webview.html = fs.readFileSync(path.join(context.extensionPath, 'media', 'dashboard.html'), 'utf8')
      .replace(/{{csp}}/g, w.cspSource).replace('{{periods}}', uri('periods.js')).replace('{{js}}', uri('dashboard.js'));
    // data first; the marker-skipped gaps need the full transcript replay (cached 10 min in the worker), so they follow
    const send = async () => {
      w.postMessage({ type: 'data', data: await dashData() });
      const c = cfg(), r = await ask({ markers: { P: simP(c).P, away: c.awayMin, history: readJsonl(SET_HISTORY), prices: Object.assign({}, pricing.DEFAULT_PRICES, c.prices) } }, 'markers');
      w.postMessage({ type: 'markers', markers: r.markers });
    };
    w.onDidReceiveMessage(async m => {
      if (m.type === 'ready' && detailsSid) w.postMessage({ type: 'details', sid: detailsSid });
      if (m.type === 'ready' || m.type === 'refresh') await send();
      else if (m.type === 'setting') { await vscode.workspace.getConfiguration('tokenSaver').update(m.key, m.value, vscode.ConfigurationTarget.Global); await send(); }
      else if (m.type === 'cmd') vscode.commands.executeCommand('tokenSaver.' + m.cmd);
      else if (m.type === 'plan') setPlan(m.sid, m.plan);
      else if (m.type === 'open') openSession(m.sid);
      else if (m.type === 'simulate') {
        const c = cfg(), r = await ask({ simulate: { days: m.days, P: m.P, current: simP(c).P, away: m.away, curAway: c.awayMin, carry: m.carry, markers: m.markers, optimize: m.optimize, prices: Object.assign({}, pricing.DEFAULT_PRICES, c.prices) } }, 'simulate');
        w.postMessage({ type: 'sim', result: r.simulate });
      }
    });
    panel.onDidDispose(() => { panel = null; });
  }

  // Session menu (dashboard pill, status bar tooltip): Ping / Auto-compact / Finished for one session (any window may own the episode)
  function setPlan(sid, plan) {
    const s = mine().find(x => x.sid === sid), cmd = { ping: 'extendInstead', compact: 'planCompact', finished: 'cancel' }[plan];
    if (s && cmd) { if (plan !== 'finished') runCmd(s.sid, 'resume'); runCmd(s.sid, cmd); }
  }
  // the Claude Code extension's own command: (sessionId, initialPrompt, viewColumn)
  const openSession = sid => sid && vscode.commands.executeCommand('claude-vscode.editor.open', sid).then(undefined, e => vscode.window.showWarningMessage(`Token Saver: cannot open the session (${e.message || e}).`));

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand('tokenSaver.' + id, fn));
  reg('openDashboard', openDashboard);
  reg('restartVsCode', restartVsCode);
  reg('noticeCmd', (sid, cmd) => cmd === 'dismiss' ? closeNotice(sid) : runCmd(sid, cmd)); // links inside notices; dismiss closes the notice in every window, no action
  reg('plan', setPlan);
  reg('openSession', openSession);
  reg('stopPings', () => {
    const s = current();
    if (!s) { vscode.window.showInformationMessage('Token Saver: no current Claude Code session in this workspace.'); return; }
    runCmd(s.sid, 'cancel'); // over the bus too: the episode may be owned by another window
    vscode.window.showInformationMessage(`Token Saver: pings and auto-compact cancelled for ${label(s)} until your next prompt.`);
  });
  reg('resumePings', () => { const s = current(); if (s) runCmd(s.sid, 'resume'); });
  reg('compactNow', () => {
    const s = current();
    if (!s) return;
    if (!sched.compactNow(s.sid)) vscode.window.showInformationMessage('Token Saver: no idle episode for the current session (type /compact yourself).');
  });
  reg('togglePause', () => { sched.paused = !sched.paused; vscode.window.showInformationMessage(`Token Saver ${sched.paused ? 'paused' : 'resumed'} in this window`); });

  const timers = [setInterval(poll, 3000), setInterval(() => {
    render();
    if (panel && panel.visible) panel.webview.postMessage({ type: 'live', live: liveAll() });
  }, 1000), setInterval(checkCdp, 300e3), setInterval(refreshToday, 120e3)];
  setTimeout(refreshToday, 15e3); // first scan reads every transcript: let VS Code finish starting
  poll(); render(); checkCdp();
  context.subscriptions.push(bar, out, { dispose: () => { timers.forEach(clearInterval); worker.terminate(); } });
}

function deactivate() {}

module.exports = { activate, deactivate };
