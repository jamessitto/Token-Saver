<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/banner-dark.svg">
  <img src="docs/img/banner-light.svg" width="100%" alt="Token Saver: 21 percent off a real Claude Code bill, year to date. Each time you come back, 83 percent less after a 15-minute break and 58 percent less after a 1-hour meeting.">
</picture>

<br>

**A VS Code extension that cuts what Claude Code charges you to resume a conversation after a break.**

[The problem](#the-5-minute-problem) &nbsp;&nbsp; [Two breaks](#two-breaks-two-strategies) &nbsp;&nbsp; [How it decides](#how-it-decides) &nbsp;&nbsp; [The status line](#the-one-line-claude-must-write) &nbsp;&nbsp; [Install](#install) &nbsp;&nbsp; [FAQ](#faq)

</div>

---

## The 5-minute problem

Every prompt you send to Claude Code carries the whole conversation: your instructions, the files Claude read, every earlier answer.
To avoid charging full price for all of it each time, Anthropic keeps it in a **prompt cache**. Reading tokens from the cache costs 25 times less than writing them.

The catch is that the cache lives for only **5 minutes**. If you step away for longer, your next prompt writes the whole conversation again at full price.
You never see this happen; it only shows up on the bill.

Token Saver watches your sessions. When one goes quiet, it picks the cheapest way to get you back: do nothing, keep the cache warm with tiny pings, or compact the conversation before the cache expires.

## Two breaks, two strategies

### A 15-minute coffee break

You have been refactoring with Claude for an hour, and the conversation has grown to **70k tokens**. Claude proposes a change, and you go for a coffee.

- **Without Token Saver**, the cache expires at minute 5. Back at minute 15, your next prompt writes all 70k tokens again.
- **With Token Saver**, a short keep-alive ping goes into the chat at minutes 4, 8 and 12. A ping is a one-line chat message ("reply with OK only"); it costs one cache read and restarts the 5-minute clock, so you come back to a warm cache.

| | Without | With Token Saver |
|---|---:|---:|
| While you are away | nothing | 3 pings (cache reads + one-word replies): $0.045 |
| Your next prompt | 70k written again: $0.35 | 70k read: $0.014 |
| **Cost of coming back** | **$0.35** | **$0.06 (−83 %)** |

### A one-hour meeting

Another session has grown to **200k tokens** when a meeting pulls you away. Keeping this cache warm for an hour would take 15 pings ($0.60), and every later prompt would still carry all 200k tokens. Compacting is cheaper.

- **Without Token Saver**, you come back to a cold cache and write all 200k tokens again. Every later prompt then keeps carrying those 200k tokens.
- **With Token Saver**, at minute 4, while the cache is still warm, it types `/compact` into the chat after a 30-second countdown you can cancel. Claude replaces the long history with a summary of about 30k tokens, so you come back to a much smaller conversation.

| | Without | With Token Saver |
|---|---:|---:|
| While you are away | nothing | compaction on a warm cache: $0.27 |
| Your next prompt | 200k written again: $1.00 | the 30k summary written again (its cache expired too): $0.15 |
| **Cost of coming back** | **$1.00** | **$0.42 (−58 %)** |
| Every prompt after that | reads 200k: $0.04 | reads 30k: $0.006 |

The trade-off is that after a compaction, Claude works from a summary instead of the full history. That is why Token Saver only compacts large sessions; smaller ones keep their full history.

<sub>Opus 5.5 prices: $5 per million tokens written to the cache, $0.20 per million read, $20 per million output. A compaction = 200k read + about 4k of summary output + 30k written.</sub>

### Over a real month

Those numbers are per comeback, and you don't step away after every prompt. Across all of the author's Claude Code use, with Token Saver running (your rate depends on how often you step away; the dashboard measures yours):

| Period | Bill lower by | Where it comes from |
|---|---:|---|
| Last 30 days | **17 %** | auto-compact 94 %, keep-warm pings 6 % |
| Year to date | **21 %** | auto-compact 97 %, keep-warm pings 3 % |

<sub>Bill lower by = avoided cost / what the same work would have cost without Token Saver. Not counted: the Ponytail estimate and the savings from the ✅ line.</sub>

The dashboard tracks this for you. It shows what you spent above the $0 line, and what Token Saver avoided below it:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/dashboard-dark.png">
  <img src="docs/img/dashboard-light.png" width="100%" alt="Token Saver dashboard: daily cost by token type above the zero line, avoided cost below it, cache hit ratio and savings.">
</picture>

## How it decides

The two afternoons are two of four tiers. When a session goes quiet, Token Saver looks at the size of its context:

| Idle session context | What happens | Why |
|---|---|---|
| under **50k** | Nothing | Writing a small context again is cheap |
| **50k – 80k** | **Keep warm**: up to 3 pings, each buying about 4 minutes of warm cache | A ping costs a fraction of a rewrite (the coffee break) |
| **80k – 150k** | **Hybrid**: 1 ping, then an auto-compact if you are still away | Covers a short break, then stops paying to keep it warm |
| **150k and above** | **Auto-compact** | Too big to carry: shrink it while the cache is still warm (the meeting) |

Every action runs **240 seconds after the last request**, before the cache expires at 300 seconds, and any new prompt cancels it.

- **Away rule:** when the PC has had no keyboard or mouse input for 15 minutes, nobody is coming back soon. Pings stop, and a hybrid session compacts at once.
- **Hard cap:** at most 8 pings per idle period, counted from the transcript across every VS Code window.
- **Your numbers:** every threshold and ping count is a setting. To never auto-compact, set `hybridAbove` and `compactAbove` above your context window. The built-in **Savings Simulator** replays your real idle gaps to find the best values (dashboard ⚙️ → *Savings Simulator* → *Find optimal*).

## The one line Claude must write

> [!IMPORTANT]
> Token Saver cannot tell whether you will reply in 2 minutes or whether the task is done. **Claude can.**
> Add the instruction below to your global `~/.claude/CLAUDE.md`, so that Claude ends every answer with a status line that Token Saver reads.
> Without it, every quiet session follows the size rules, including finished sessions you will never resume.

```mermaid
flowchart LR
    A["Claude finishes an answer"] --> B{"Its last line"}
    B -->|"✅ no ping needed"| C["Session finished:<br/>no ping, no auto-compact<br/>status bar shows ✓"]
    B -->|"⏳ keep warm, or no line"| D["Size rules apply:<br/>pings or auto-compact<br/>status bar shows the next action"]
```

| Claude's last line | When Claude writes it | What Token Saver does |
|---|---|---|
| `✅ Token Saver: no ping needed — fix applied, tests pass` | The task is done and nothing is pending | Nothing at all, whatever the context size. If an action would have run, a notice offers **Ping** or **Auto-compact** in case you disagree. |
| `⏳ Token Saver: keep warm — waiting for your test result` | Claude expects your quick reply, or work is still running | The size rules above, with the usual notices and *Cancel* buttons |
| no line | | Same as keep warm |

Paste this into `~/.claude/CLAUDE.md`:

```markdown
## Token Saver
- End every final answer with one plain-text line (no backticks, no quote), read by the Token Saver extension:
  ⏳ Token Saver: keep warm — <what is pending>   if you are waiting on my quick reply or work is still running
  ✅ Token Saver: no ping needed — <why>          otherwise (task done, nothing pending)
```

Without this line, a finished 200k session would be compacted for nothing ($0.27), and a finished 70k session pinged three times.
The *Savings* tab counts what the ✅ line avoided under **No-ping marker**.

A few rules keep the line reliable:

- The line must **start** with the emoji. That is why the instruction says no backticks or quotes: a character in front of the emoji hides the line. Quoting the marker in prose has no effect either.
- Only the final answer counts: if Claude writes the line and then calls a tool, the line is ignored.
- If an answer has several lines, the last one wins.

### Cancel or override any action

Every automatic action can be stopped before it runs, from wherever you happen to be looking:

- **Notifications** appear in every open VS Code window and as Windows toasts. The ping notice has *Cancel* and *Auto-compact instead*; the compact countdown has *Cancel* and *Ping instead*. Acting in one window closes the notice everywhere.
- **Dashboard pill**: click a session to get *Ping*, *Auto-compact*, *Finished* (nothing until your next prompt), *Open session* or *Details*.
- **Status bar tooltip**: the same actions as links.
- **Commands** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>):

  | Command | Does |
  |---|---|
  | `Token Saver: Open dashboard` | Opens the dashboard |
  | `Token Saver: Stop pings / cancel auto-compact` | Cancels the current session's next action |
  | `Token Saver: Resume pings / auto-compact` | Undoes the cancel |
  | `Token Saver: Compact current session now` | Compacts the current session right away |
  | `Token Saver: Pause / resume in this window` | Turns Token Saver off and on in this window |
  | `Token Saver: Restart VS Code` | Quits VS Code and starts it again once it has fully exited, which brings back the debug port |

## Install

Token Saver is not on the Marketplace yet. You build it from source; no `vsce` is needed.

**Requirements:** Windows 10 or 11 (idle detection and notifications use Windows APIs), VS Code 1.90+, the Claude Code extension, and Python 3 on `PATH`. Node.js is only needed to run the tests.

1. Build and install the extension:
   ```bash
   git clone https://github.com/jamessitto/Token-Saver.git && cd Token-Saver
   python -I tools/pack.py                        # writes token-saver-<version>.vsix
   code --install-extension token-saver-0.9.6.vsix
   ```
2. Run **Token Saver: Restart VS Code** from the command palette, or quit every window and start VS Code again. A reload is not enough, because VS Code reads `argv.json` only when its main process starts.
   On first start, Token Saver turns on VS Code's local debug port, which it uses to type into the Claude Code chat. It does this by adding `"remote-debugging-port": "0"` to `~/.vscode/argv.json`. With `"0"`, VS Code picks a free port at each start, so it never collides with another program.
3. Add the [status line instruction](#the-one-line-claude-must-write) to `~/.claude/CLAUDE.md`.
4. Optional: set `"cleanupPeriodDays": 365` in `~/.claude/settings.json` so the dashboard keeps long history.

## Status bar

```text
 ⟳ 76k · 3:41 · $1.23 / $8.40
```

From left to right: the session's state icon, its context size, the time left before its cache goes cold (or the auto-compact countdown), its cost, and today's cost across all sessions.
The current session is the one in the active Claude Code tab.

The text color follows the time left: green above 3 minutes, gold from 1 to 3, orange under 1 minute (on a blinking background), red when cold.

| Icon | Meaning |
|---|---|
| ⚠ warning | The debug port does not answer, so pings and auto-compact cannot run ([fix](#pings-fail-with-noport-or-nothing-happens)) |
| ⏸ pause | Paused in this window |
| ⊗ error | The last ping or compact failed; the notification says why |
| ↻ spinning | Compacting |
| ⇲ fold | Auto-compact pending, with its countdown |
| ⟳ sync | Keeping warm, for example `ping 2/3` |
| ⊘ slash | Cancelled until your next prompt |
| ✓ check | Session finished (✅ line) |
| ◷ history | Waiting, or cache cold |

Hover the status bar for details: what happens next and why, the action links, context against the window and its auto-compact buffer, and tokens and cost per type.

## Dashboard

Run `Token Saver: Open dashboard` or click the status bar. It follows your VS Code theme or a light/dark switch.

**Session pills** at the top show each active session: its state, context and warm time. Click one to steer it.

| Tab | Shows |
|---|---|
| **Token Usage** | Cost by token type over time (day / week / month, stacked, lines or share), with avoided cost drawn below the $0 line; cache hit ratio, % savings, and breakdowns by type, model and project |
| **Savings** | What each mechanism saved: auto-compact (immediate and compounded), Cache Life Extender, the ✅ marker, and an estimate for Ponytail output trimming ([FAQ](#faq)) |
| **Sessions** | Every session, sortable: how its last idle period ended, its savings, and a link that opens it in Claude Code |
| ⚙️ **Settings** | Thresholds and prices, legend colors, and the **Savings Simulator**, which compares actual, current, simulated and optimal settings on your own history |

A period bar sets the range for every tab: today, this week, last 7 days, this month, last 30 days, year to date, or a custom range.

<p align="center">
  <img src="docs/img/savings-dark.png" width="100%" alt="Savings tab: money saved by auto-compact, Cache Life Extender and the end-of-answer marker.">
</p>

## Settings

All under `tokenSaver.*` in VS Code settings. The dashboard's ⚙️ *Thresholds & prices* edits the tiers with steppers that keep them in order.

| Setting | Default | Meaning |
|---|---:|---|
| `extendAbove` | `50000` | Context from which an idle session gets keep-alive pings |
| `extendPings` | `3` | Pings in the extend tier (0 – 8) |
| `hybridAbove` | `80000` | Context from which the hybrid tier starts |
| `hybridPings` | `1` | Pings before auto-compact in the hybrid tier |
| `hybrid2Above` / `hybrid2Pings` | `0` / `1` | Optional second hybrid tier (0 = off) |
| `compactAbove` | `150000` | Context from which an idle session is auto-compacted right away |
| `maxPings` | `8` | Hard cap per idle period, across all windows |
| `awayMinutes` | `15` | No PC input for this long = you are away |
| `leadSeconds` | `240` | Seconds after the last request before acting (cache lives 300 s) |
| `warnSeconds` | `30` | Countdown before an auto-compact |
| `windowsNotifications` | `true` | Also show notices as Windows toasts |
| `python` | `python` | Python used to run the bundled chat typer |
| `prices` | `{}` | Price overrides, $ per 1M tokens per model: `{ "in", "out", "w5m", "w1h", "read" }` |
| `enabled` | `true` | Master switch |

<details>
<summary>More settings</summary>

| Setting | Default | Meaning |
|---|---|---|
| `compactHistory` | `~/.claude/hooks/idle-compact-history.jsonl` | Where compactions are logged |
| `ponytailAssumedReduction` | `20` | Estimated output reduction (%) used for Ponytail savings |
| `ponytailResults` | `~/.claude/token-saver/ponytail-eval.json` | A/B results shown as reference |
| `colors` | `{}` | Dashboard legend colors (edited in the dashboard) |

The context window used for "context left" is `CLAUDE_CODE_AUTO_COMPACT_WINDOW` when set, else 1M for Opus 5 or a model ending in `[1m]`, else 200k.

</details>

## Privacy

Token Saver reads your local Claude Code transcripts (`~/.claude/projects/*/*.jsonl`) for usage numbers only. **Usage data never leaves your PC.** Pings and `/compact` are ordinary chat messages, sent to Anthropic like any prompt you type.

<details>
<summary>Files it writes</summary>

| File | Contents |
|---|---|
| `~/.claude/token-saver/usage-archive.json` | Daily usage totals and session titles, so history survives Claude Code's transcript cleanup |
| `~/.claude/token-saver/extender-history.jsonl` | Pings, marker skips and their outcomes |
| `~/.claude/token-saver/settings-history.jsonl` | One line per settings change, used by the simulator |
| `~/.claude/token-saver/bus.jsonl` | Notices shared between VS Code windows |
| `~/.claude/token-saver/version.json` | Newest installed build, so older windows step aside |
| `~/.claude/hooks/idle-compact-history.jsonl` | Compactions |

</details>

## FAQ

<details>
<summary><b>Why type pings into the chat instead of running a headless <code>claude</code>?</b></summary>

A headless `claude --resume --fork-session` ping has a different system prompt and tool set, so it misses the chat's cache and writes a new one.
One such ping was measured at 0 tokens read, 151k written: $0.76, the very cost it was meant to avoid.
Typing into the chat reuses the exact cached prefix.

</details>

<details>
<summary><b id="pings-fail-with-noport-or-nothing-happens">Pings fail with <code>noport</code>, or nothing happens</b></summary>

Token Saver types into the chat through VS Code's debug port. If the port does not answer, the status bar shows ⚠, and a warning appears with a **Restart VS Code** button (also in the status bar tooltip).
The button quits VS Code, waits until the old process has fully exited, then starts VS Code again.

The port is lost when VS Code starts while something else holds it. This happens after an auto-update restart, when the old process has not released the port yet, or when another tool has started a browser on the same port.
Token Saver prevents this:

- It sets `"remote-debugging-port": "0"` in `~/.vscode/argv.json`, so VS Code picks a free port at each start.
- It reads the actual port from the `DevToolsActivePort` file in VS Code's data folder.
- It only accepts a port that answers as VS Code (Electron), so a browser on the old port 9333 is never mistaken for it.

Token Saver probes the port at startup and every 5 minutes, and retries a failed ping every 10 s while the cache is still warm.

</details>

<details>
<summary><b>I use several VS Code windows. Will they double-ping?</b></summary>

No. One window owns each idle period through a shared lock, and pings already in the transcript count toward the cap whichever window sent them.

</details>

<details>
<summary><b>What does the Ponytail line in Savings mean?</b></summary>

An estimate: output tokens of coding sessions since install × r / (1 − r), with r = `ponytailAssumedReduction`. It assumes you use a "smallest change" coding style prompt; set the reduction to 0 to hide it.

</details>

## Develop

```bash
node --test test/          # parser, scheduler, savings, periods, prices, simulator
python -I tools/pack.py    # builds token-saver-<version>.vsix
```

Logs are in the Output panel under *Token Saver*.

## Credits

Ideas from [CacheWarden](https://github.com/Efs-O/CacheWarden) (bounded keep-alive pings), [ReRead](https://github.com/tecyfyai/reread) (status-bar cache countdown) and Claude Code Usage (usage deduplication, price table). Details in [NOTICE](NOTICE).

MIT License.
