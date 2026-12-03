'use strict';
// The two things Token Saver does to a session, both typed into its VS Code chat over CDP (idle-compact-cdp.py):
// a keep-alive ping (Cache Life Extender) and /compact. Typing into the real chat keeps the exact cached prefix;
// a headless fork (CacheWarden's recipe) has other tools/system prompt and re-writes the whole cache instead.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PING_TEXT } = require('./transcripts');

function run(cmd, args, timeoutMs) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const r = await run(python, ['-I', cdpScript, 'send', sess.sid, sess.title || '', sess.path, text], 60000);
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

// Is VS Code's CDP port answering? A dead process can keep 9333 bound (2026-11-25): connections then hang,
// so a plain "port open" check is not enough; ask for /json/version with a short timeout.
const CDP_PORT = +(process.env.IDLE_CDP_PORT || 9333);
function cdpOk(timeoutMs = 3000) {
  return new Promise(resolve => {
    const req = require('http').get({ host: '127.0.0.1', port: CDP_PORT, path: '/json/version', timeout: timeoutMs }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

const PORT_FIX = `VS Code's debug port ${CDP_PORT} does not answer (VS Code started without "remote-debugging-port" in ~/.vscode/argv.json, or another process holds the port). Quit every VS Code window and start it again; if it persists, reboot.`;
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

module.exports = { sendCompact, sendPing, logCompact, idleMs, toast, toastXml, cdpOk, explain, PORT_FIX };
