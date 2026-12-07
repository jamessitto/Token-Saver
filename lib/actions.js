'use strict';
// The two things Token Saver does to a session, both typed into its VS Code chat over CDP (idle-compact-cdp.py):
// a keep-alive ping (Cache Life Extender) and /compact. Typing into the real chat keeps the exact cached prefix;
// a headless fork (CacheWarden's recipe) has other tools/system prompt and re-writes the whole cache instead.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PING_TEXT } = require('./transcripts');

function run(cmd, args, timeoutMs, env) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: env ? Object.assign({}, process.env, env) : process.env });
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, timeoutMs);
    p.stdout.on('data', d => { if (out.length < 1e6) out += d; });
    p.stderr.on('data', d => { if (err.length < 1e5) err += d; });
    const end = (code, e) => { if (done) return; done = true; clearTimeout(t); resolve({ code, out, err: e ? String(e) : err }); };
    p.on('close', code => end(code));
    p.on('error', e => end(-1, e));
  });
}

// -> status word: sent, sent:draftlost=..., nochat, notloaded, notitle, ambiguous, noinput, nofocus, noport, error:...
async function send(sess, python, cdpScript, text) {
  if (!cdpPort && !(await cdpOk())) return 'noport:refused';
  const r = await run(python, ['-I', cdpScript, 'send', sess.sid, sess.title || '', sess.path, text], 60000, { IDLE_CDP_PORT: String(cdpPort) });
  return (r.out.trim().split(/\r?\n/).pop() || `error:${r.err.trim().slice(0, 120)}`).trim();
}
const sendCompact = (sess, python, cdpScript) => send(sess, python, cdpScript, '/compact');
const sendPing = (sess, python, cdpScript) => send(sess, python, cdpScript, PING_TEXT);

// Same record shape as ~/.claude/hooks/idle-compact-history.jsonl, so the old dashboard keeps working.
function logCompact(historyFile, sess, pre, post, boundaryTs) {
  const rec = { ts: new Date().toISOString(), sid: sess.sid, project: path.basename(sess.cwd || ''), name: sess.customTitle || null,
    first: sess.first || null, pre, post, model: sess.model, transcript: sess.path, boundary_ts: boundaryTs ? new Date(boundaryTs).toISOString() : null };
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.appendFileSync(historyFile, JSON.stringify(rec) + '\n');
}

// Milliseconds since the last keyboard/mouse input on the PC (Windows GetLastInputInfo). CDP typing is not OS input.
const IDLE_PY = 'import ctypes as c\nclass L(c.Structure):_fields_=[("cbSize",c.c_uint),("dwTime",c.c_uint)]\n' +
  'l=L();l.cbSize=8;c.windll.user32.GetLastInputInfo(c.byref(l));print((c.windll.kernel32.GetTickCount()-l.dwTime)&0xFFFFFFFF)';
async function idleMs(python) {
  const r = await run(python, ['-I', '-c', IDLE_PY], 15000);
  const n = parseInt(r.out, 10);
  return Number.isFinite(n) ? n : 0; // unknown -> treat as present
}

// Windows toast, shown under the VS Code app id. The XML is passed by env var (no quoting issues).
// buttons: [[label, uri]], protocol activation: a click opens the vscode:// URI, handled by the extension's URI handler.
const TOAST_PS = '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;' +
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null;' +
  '$d = New-Object Windows.Data.Xml.Dom.XmlDocument; $d.LoadXml($env:TS_XML);' +
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Microsoft.VisualStudioCode").Show([Windows.UI.Notifications.ToastNotification]::new($d))';
const xmlEsc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function toastXml(title, body, buttons = []) {
  const acts = buttons.length ? `<actions>${buttons.map(([l, u]) => `<action content="${xmlEsc(l)}" arguments="${xmlEsc(u)}" activationType="protocol"/>`).join('')}</actions>` : '';
  return `<toast><visual><binding template="ToastGeneric"><text>${xmlEsc(title)}</text><text>${xmlEsc(body)}</text></binding></visual>${acts}</toast>`;
}
function toast(title, body, buttons) {
  if (process.platform !== 'win32') return;
  const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', TOAST_PS],
    { windowsHide: true, stdio: 'ignore', env: Object.assign({}, process.env, { TS_XML: toastXml(title, body, buttons) }) });
  p.on('error', () => { /* no toast */ });
}

// Is VS Code's CDP port answering? A dead process can keep a port bound (2026-11-25): connections then hang,
// so a plain "port open" check is not enough; ask for /json/version with a short timeout.
// The answer must come from Electron: Edge started by another tool with --remote-debugging-port=9333 is not VS Code.
function probe(port, timeoutMs) {
  return new Promise(resolve => {
    const req = require('http').get({ host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(res.statusCode === 200 && /Electron\//.test(b)));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
// argv.json "remote-debugging-port": "0" lets Chromium pick a free port (no clash with a VS Code still shutting down or another
// browser on 9333) and write it to DevToolsActivePort in the user data dir; 9333 = the older fixed setting.
let userDataDir = null, cdpPort = null;
const setUserDataDir = d => { userDataDir = d; };
async function cdpOk(timeoutMs = 3000) {
  const ports = [+process.env.IDLE_CDP_PORT || 0];
  try { ports.push(+fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* no file yet */ }
  ports.push(9333);
  for (const p of new Set(ports)) if (p && await probe(p, timeoutMs)) { cdpPort = p; return true; }
  cdpPort = null; return false;
}

const PORT_FIX = `VS Code's debug port does not answer (VS Code started before the previous VS Code process released the port, or without "remote-debugging-port" in ~/.vscode/argv.json). Restart VS Code (quit every window; a reload is not enough).`;
// Status word from idle-compact-cdp.py -> what it means for the user.
function explain(word) {
  const w = String(word || '');
  if (w.startsWith('noport')) return `${PORT_FIX} (${w}; retried for the whole cache window)`;
  if (w === 'nochat') return 'the chat tab of this session is not open in VS Code.';
  if (w === 'notloaded') return 'the chat tab is not loaded yet (click it once).';
  if (w === 'notitle' || w === 'ambiguous') return 'could not tell which chat tab is this session (rename the session or close duplicate tabs).';
  if (w === 'noinput' || w === 'nofocus') return 'the chat input box was not reachable (a dialog or another panel may have focus).';
  return w;
}

// argv.json -> "remote-debugging-port": "0" (JSONC text edit, comments kept). Returns true when the file changed (applies at the next VS Code start).
function argvAutoPort(file) {
  let t = '';
  try { t = fs.readFileSync(file, 'utf8'); } catch { /* no argv.json yet */ }
  const re = /("remote-debugging-port"\s*:\s*)"([^"]*)"/;
  const m = t.match(re);
  if (m && m[2] === '0') return false;
  if (m) t = t.replace(re, '$1"0"');
  else if (t.includes('{')) t = t.replace('{', /"\s*:/.test(t) ? '{\n\t"remote-debugging-port": "0",' : '{\n\t"remote-debugging-port": "0"');
  else t = '{\n\t"remote-debugging-port": "0"\n}\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, t);
  return true;
}

// Quit VS Code and start it again once its main process (the extension host's parent) has exited, so the new one can bind
// the debug port; a window reload keeps the old main process. If the quit is cancelled, the main process lives on and nothing starts.
function restartVsCode(quit) {
  const ps = `Wait-Process -Id ${process.ppid} -Timeout 120 -ErrorAction SilentlyContinue; if (Get-Process -Id ${process.ppid} -ErrorAction SilentlyContinue) { exit }; ` +
    `Start-Sleep 2; Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}'`;
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
  quit();
}

module.exports = { sendCompact, sendPing, logCompact, idleMs, toast, toastXml, cdpOk, setUserDataDir, argvAutoPort, restartVsCode, explain, PORT_FIX };
