"""Drive Claude Code chats in VS Code through the Chrome DevTools Protocol (no focus change).

VS Code must run with "remote-debugging-port" in ~/.vscode/argv.json ("0" = automatic); the extension passes the live port in IDLE_CDP_PORT.

Usage:
  python idle-compact-cdp.py targets            list CDP targets
  python idle-compact-cdp.py probe              dump Claude chat webviews (frames, input, title)
  python idle-compact-cdp.py chats              list open chats: session id, title, input state
  python idle-compact-cdp.py send <sid> [title] [transcript path]  type /compact into that chat and submit
  python idle-compact-cdp.py resolve <sid> [title] [transcript path]  show which chat send would use (types nothing)
send prints one status word: sent | nochat | notloaded | notitle | ambiguous | noinput | noport | error:<msg>
(sent:draftlost=<text> if the unsent text that was in the box could not be put back).
Only panels restored after a window reload embed a sessionID (and it can be stale), so the chat is found
by its panel title: any customTitle/aiTitle the transcript ever got (the panel can lag behind), else a
prompt of the session (untitled chats show one as title), else, for sessions without any title, the sessionID.
Unsent text in the box is saved, cleared and put back after /compact is submitted.
"""
import base64
import json
import os
import socket
import struct
import sys
import time
import urllib.request

PORT = int(os.environ.get("IDLE_CDP_PORT", "9333"))
HOST = "127.0.0.1"


class WebSocket:
    """Minimal RFC 6455 client: text frames only, enough for CDP."""

    def __init__(self, url, timeout=10):
        assert url.startswith("ws://")
        hostport, _, path = url[5:].partition("/")
        host, _, port = hostport.partition(":")
        self.sock = socket.create_connection((host, int(port or 80)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        # No Origin header: Chromium only enforces --remote-allow-origins when one is sent
        req = (f"GET /{path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("handshake closed")
            resp += chunk
        head, _, self.buf = resp.partition(b"\r\n\r\n")
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise ConnectionError(head.decode(errors="replace"))

    def send(self, text):
        data = text.encode()
        n = len(data)
        hdr = bytes([0x81])
        if n < 126:
            hdr += bytes([0x80 | n])
        elif n < 65536:
            hdr += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        self.sock.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("socket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self):
        parts = []
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(n)
            op = b0 & 0x0F
            if op == 0x8:
                raise ConnectionError("closed by peer")
            if op in (0x9, 0xA):  # ping/pong: ignore
                continue
            parts.append(payload)
            if b0 & 0x80:
                return b"".join(parts).decode()

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class CDP:
    def __init__(self, ws_url):
        self.ws = WebSocket(ws_url)
        self.next_id = 0
        self.events = []

    def call(self, method, **params):
        self.next_id += 1
        mid = self.next_id
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
            self.events.append(msg)

    def evaluate(self, expr, context_id=None):
        params = {"expression": expr, "returnByValue": True, "awaitPromise": True}
        if context_id is not None:
            params["contextId"] = context_id
        r = self.call("Runtime.evaluate", **params)
        if "exceptionDetails" in r:
            d = r["exceptionDetails"]
            raise RuntimeError((d.get("exception") or {}).get("description") or d.get("text", "evaluate failed"))
        return r.get("result", {}).get("value")

    def close(self):
        self.ws.close()


def targets():
    # The shared debug endpoint stalls for seconds to minutes at a time: retry before giving up.
    for i in range(3):
        try:
            with urllib.request.urlopen(f"http://{HOST}:{PORT}/json/list", timeout=5) as r:
                return json.load(r)
        except OSError:
            if i == 2:
                raise
            time.sleep(2)


def claude_targets():
    return [t for t in targets() if "claude-code" in t.get("url", "").lower()
            or "vscode-webview" in t.get("url", "")]


def contexts(cdp):
    """Execution contexts of a target (one per frame): enable Runtime and collect the events."""
    cdp.events.clear()
    cdp.call("Runtime.enable")
    return [e["params"]["context"] for e in cdp.events if e.get("method") == "Runtime.executionContextCreated"]


PROBE_JS = r"""(() => {
  const inp = document.querySelector('textarea, [contenteditable="true"]');
  return {
    href: location.href.slice(0, 160),
    title: document.title,
    input: inp ? {tag: inp.tagName, cls: String(inp.className).slice(0, 80),
                  aria: inp.getAttribute('aria-label'), placeholder: inp.getAttribute('placeholder'),
                  value: (inp.value ?? inp.innerText ?? '').slice(0, 80)} : null,
    headings: [...document.querySelectorAll('h1,h2,h3,[class*="title" i],[class*="header" i]')]
                .map(e => (e.innerText || '').trim()).filter(Boolean).slice(0, 6).map(s => s.slice(0, 80)),
    bodyStart: (document.body ? document.body.innerText : '').trim().slice(0, 200),
  };
})()"""


# Chat frame = has the message input; restored panels also embed a sessionID in their HTML
CHAT_JS = r"""(() => {
  const inp = document.querySelector('[aria-label="Message input"]');
  if (!inp) return null;
  const m = document.documentElement.outerHTML.match(/%22sessionID%22%3A%22([0-9a-f-]{36})%22/);
  const t = document.querySelector('[class*="title" i]');
  return {sid: m ? m[1] : '', title: t ? (t.innerText || '').trim().slice(0, 80) : '',
          draft: (inp.innerText || '').trim().slice(0, 80)};
})()"""

FOCUS_JS = r"""(() => {
  const inp = document.querySelector('[aria-label="Message input"]');
  if (!inp) return 'noinput';
  inp.focus();
  return document.activeElement === inp ? 'ok' : 'nofocus';
})()"""

INPUT_JS = r"""(() => {
  const inp = document.querySelector('[aria-label="Message input"]');
  return inp ? (inp.innerText || '').trim() : null;
})()"""


def chats():
    """Yield (target, context_id, info) for every open Claude chat."""
    for t in claude_targets():
        try:
            cdp = CDP(t["webSocketDebuggerUrl"])
        except Exception:  # noqa: BLE001 - target vanished
            continue
        try:
            for c in contexts(cdp):
                try:
                    info = cdp.evaluate(CHAT_JS, c["id"])
                except Exception:  # noqa: BLE001 - frame without a document
                    continue
                if info:
                    yield t, c["id"], info
        finally:
            cdp.close()


def prompts(transcript):
    """Real user prompts of a session transcript (resumed sessions replay older ones)."""
    out = []
    try:
        with open(transcript, encoding="utf-8") as fh:
            for line in fh:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get("type") != "user" or e.get("isMeta") or e.get("isSidechain"):
                    continue
                c = e.get("message", {}).get("content")
                for b in [c] if isinstance(c, str) else [x.get("text", "") for x in c or [] if isinstance(x, dict)]:
                    b = " ".join((b or "").split())
                    if b and not b.startswith("<") and b not in out:
                        out.append(b)
    except OSError:
        pass
    return out


def titles(transcript):
    """Every customTitle/aiTitle the transcript got (the panel may still show an older one)."""
    out = []
    try:
        with open(transcript, encoding="utf-8") as fh:
            for line in fh:
                if '"customTitle"' not in line and '"aiTitle"' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                for k in ("customTitle", "aiTitle"):
                    v = e.get(k)
                    if isinstance(v, str) and v and v not in out:
                        out.append(v)
    except OSError:
        pass
    return out


def same_prompt(panel_title, texts):
    """Untitled chats show a prompt of the session (cut to ~80 chars) as the panel title."""
    a = " ".join(panel_title.split())
    return len(a) >= 20 and any(t.startswith(a) or a.startswith(t) for t in texts)


def resolve(found, sid, title="", transcript=""):
    """(panels, how) for a session; how = title | prompt | sid, or ambiguous | none when no single panel fits."""
    names = [t for t in titles(transcript) + [title] if t and t != "-"]
    tries = [("title", [f for f in found if f[2]["title"] in names]) if names else ("title", []),
             ("prompt", [f for f in found if same_prompt(f[2]["title"], prompts(transcript))]) if transcript else ("prompt", [])]
    if not names:  # a session without any title: only its sessionID is left
        tries.append(("sid", [f for f in found if sid and f[2]["sid"] == sid]))
    many = False
    for how, match in tries:
        if len(match) > 1:  # same title in several panels: only a matching sessionID can pick one
            match = [f for f in match if f[2]["sid"] == sid]
            many = many or len(match) != 1
        if len(match) == 1:
            return match, how
    return [], "ambiguous" if many else "none"


def key(cdp, kind, k, code, vk, **extra):
    cdp.call("Input.dispatchKeyEvent", type=kind, key=k, code=code,
             windowsVirtualKeyCode=vk, nativeVirtualKeyCode=vk, **extra)


def clear_input(cdp, cid):
    """Empty the message box (select all + delete); True when it is empty."""
    cdp.evaluate(FOCUS_JS, cid)
    key(cdp, "keyDown", "a", "KeyA", 65, modifiers=2, commands=["selectAll"])
    key(cdp, "keyUp", "a", "KeyA", 65, modifiers=2)
    for kind in ("keyDown", "keyUp"):
        key(cdp, kind, "Backspace", "Backspace", 8)
    time.sleep(0.3)
    return not cdp.evaluate(INPUT_JS, cid)


def restore_input(cdp, cid, draft):
    """Put unsent text back (the box may stay disabled for a moment while /compact starts)."""
    for _ in range(8):
        try:
            if cdp.evaluate(FOCUS_JS, cid) == "ok":
                cdp.call("Input.insertText", text=draft)
                time.sleep(0.4)
                if cdp.evaluate(INPUT_JS, cid) == draft:
                    return True
        except Exception:  # noqa: BLE001 - retry
            pass
        time.sleep(2)
    return False


def send(sid, title="", text="/compact", transcript=""):
    try:
        found = list(chats())
    except OSError as e:
        return "noport:timeout" if "timed out" in str(e).lower() or isinstance(getattr(e, "reason", e), TimeoutError) else "noport:refused"
    match, how = resolve(found, sid, title, transcript)
    if how == "ambiguous":
        return "ambiguous"
    if not match:
        mine = [f for f in found if f[2]["sid"] == sid]
        if mine and all(f[2]["title"] in ("", "Untitled") for f in mine):
            return "notloaded"
        return "nochat" if title not in ("", "-") or titles(transcript) else "notitle"
    t, cid, _ = match[0]
    cdp = CDP(t["webSocketDebuggerUrl"])
    draft = ""
    try:
        cdp.call("Runtime.enable")
        r = cdp.evaluate(FOCUS_JS, cid)
        if r != "ok":
            return r
        draft = cdp.evaluate(INPUT_JS, cid) or ""
        if draft and not clear_input(cdp, cid):
            restore_input(cdp, cid, draft)
            return "error:could not clear the draft"
        cdp.call("Input.insertText", text=text)
        time.sleep(0.8)
        if cdp.evaluate(INPUT_JS, cid) != text:
            clear_input(cdp, cid)
            if draft:
                restore_input(cdp, cid, draft)
            return "error:text not inserted"
        # One Enter picks the command in the slash menu and submits it
        for kind in ("keyDown", "keyUp"):
            key(cdp, kind, "Enter", "Enter", 13, **({"text": "\r"} if kind == "keyDown" else {}))
        time.sleep(1.5)
        left = cdp.evaluate(INPUT_JS, cid)
        if left:
            return f"error:still in box: {left[:40]}"
        if draft and not restore_input(cdp, cid, draft):
            return "sent:draftlost=" + " ".join(draft.split())
        return "sent"
    except Exception as e:  # noqa: BLE001 - report as a status word
        return f"error:{e}"
    finally:
        cdp.close()


def main(argv):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    cmd = argv[1] if len(argv) > 1 else "targets"
    if cmd == "targets":
        for t in targets():
            print(f"{t.get('type'):8} {t.get('id')[:8]} {t.get('title', '')[:60]!r:62} {t.get('url', '')[:110]}")
    elif cmd == "probe":
        for t in claude_targets():
            print(f"=== {t['type']} {t['id'][:8]} {t.get('url', '')[:140]}")
            try:
                cdp = CDP(t["webSocketDebuggerUrl"])
            except Exception as e:  # noqa: BLE001 - report and continue with the next target
                print("  attach failed:", e)
                continue
            try:
                for c in contexts(cdp):
                    try:
                        info = cdp.evaluate(PROBE_JS, c["id"])
                    except Exception as e:  # noqa: BLE001
                        info = f"eval failed: {e}"
                    print(f"  ctx {c['id']} origin={c.get('origin', '')[:60]} name={c.get('name', '')!r}")
                    print("   ", json.dumps(info, ensure_ascii=False)[:900])
            finally:
                cdp.close()
    elif cmd == "chats":
        for t, cid, info in chats():
            print(f"{info['sid']}  {t['id'][:8]}/{cid}  {info['title']!r}  draft={info['draft']!r}")
    elif cmd == "send" and len(argv) > 2:
        print(send(argv[2], argv[3] if len(argv) > 3 else "", text=argv[5] if len(argv) > 5 else "/compact",
                   transcript=argv[4] if len(argv) > 4 else ""))
    elif cmd == "resolve" and len(argv) > 2:
        match, how = resolve(list(chats()), argv[2], argv[3] if len(argv) > 3 else "", argv[4] if len(argv) > 4 else "")
        print(how, *[f"{f[0]['id'][:8]}/{f[1]} {f[2]['title']!r}" for f in match])
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
