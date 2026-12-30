# v4 workspace, third slice: permission requests (Allow / Deny) — design

_2026-12-02. Follows the agent status slice (808397a3, merged locally). Roadmap: v4.0.0 › Agent status › Permission requests in-app._

## Intent

When a Claude Code session in a GitWand terminal asks for permission to run a tool, the maintainer can answer from GitWand — the exact command or file in front of him, **Allow** or **Deny** — without first finding that agent's terminal. With several agents running, the blocked one is answered where the attention already is: the task's tab, or one list of every pending request.

Why now: the status slice says *which* agent waits; this one lets him answer. It is the first control the workspace exercises over an agent, and the reason the status slice chose a local HTTP endpoint (a hook can wait on it).

## What Claude Code does (observed 2026-12-02, `claude` 2.1.334, real PTY)

A spike drove a real interactive `claude --settings <file>` with a `PermissionRequest` hook held open (`sleep`), on a Bash tool call:

1. **The terminal dialog shows at once, while the hook is held**, and stays answerable. The `Notification` hook (`permission_prompt`) still fires about 6 s later.
2. **Answered "Yes" in the terminal** while the hook is held: the command runs at once; **the hook is not killed** and runs to its end; a `deny` it prints afterwards, while the command is still running, is ignored (the command completes; the reason is shown nowhere).
3. **Esc in the terminal** while the hook is held: the call is cancelled and **the hook process is killed**. A late `allow` is never read. A terminal refusal cannot be overridden.
4. **The hook prints `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`**: the dialog closes, the command runs, no `Notification` fires.
5. **The hook prints a `deny` with a `message`**: the call is not run, the terminal shows "Denied by PermissionRequest hook" with the reason, and Claude goes on working with that reason.
6. **The hook exits 0 with no output**: no decision; the terminal dialog simply stays.
7. **Several `PermissionRequest` hooks**: Claude waits for all of them. A second hook that allows at once only took effect when the held one ended (20 s later).
8. **`claude -p`** (no terminal dialog): the hook fires too, and its stdin has no field that tells it apart from an interactive session.
9. stdin carries `session_id`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input` (Bash: `command`, `description`), `permission_suggestions`. Exit code 2 is not a decision for this event (docs).

Consequence: for an interactive session GitWand is **a second place to answer, never a gate** (headless runs: see Decisions). Holding the hook costs nothing — the terminal stays usable — and a GitWand that is closed, slow or never answers changes nothing compared to no GitWand.

## Decisions (maintainer, 2026-12-02)

- **Both surfaces**: a card in the terminal tab the request came from (Session mode) **and** one common list of every pending request across tasks.
- **Allow once / Deny only.** Claude's own "Yes, and don't ask again for…" suggestions are not offered; for a permanent rule, answer in the terminal. GitWand never makes Claude write a rule.
- **Another `PermissionRequest` hook → GitWand does not hold.** Since Claude waits for every such hook, holding would delay the user's own auto-allow / auto-deny hook. GitWand looks for one in the settings files it knows, and when it finds one it answers at once with no decision (no card for that request; the blocked status stays). Hooks from plugins or managed settings are not seen: accepted.
- **Headless runs are held too.** A `claude -p` (or a script) started in a GitWand terminal has no terminal dialog and cannot be told apart from an interactive session; with the workspace attached, its request waits for an answer in GitWand instead of being refused at once. Accepted as a gain: such a run can now be approved. This is the one case where GitWand is the only place to answer.

## Goals

1. A `PermissionRequest` from a Claude Code session in a GitWand terminal becomes a **pending request** in GitWand: session, tool, a readable summary of what it will do, the time it came.
2. **Card in the tab**: in Session mode, above the terminal of the tab that asked: tool, summary, **Allow**, **Deny** (with an optional reason sent to Claude), and the fact that the terminal can answer too.
3. **Common list**: every pending request of every task, oldest first, each with Allow, Deny and "Go to tab".
4. Allow → the call runs; Deny → it is refused with the reason (default reason if none). The card goes away; the status follows (working).
5. **Answered in the terminal** (yes or no) → the card and the list entry go away without a click, and the held hook is released.
6. The blocked status, the notification and the tray come from the `PermissionRequest` itself (at once, not 6 s later from `Notification`); the notification body names the command or file.
7. Works in `dev:web` through the dev-server, like the status slice.

## Non-goals

- "Always allow" / Claude's `permission_suggestions`, `updatedPermissions`, `updatedInput` (editing the command before allowing).
- `AskUserQuestion` and `ExitPlanMode` answered from GitWand (they need choices or a plan review, not Allow/Deny): no card; they stay blocked-in-terminal as today.
- Codex, opencode, Antigravity permission requests (no hooks wired yet).
- Guardrails per task (rules that answer for the user) — never auto-allow is an anti-goal here, and rules are a later slice.
- The classic interface: no card there (see Design › Who holds).
- A request surviving an app restart.

## Anti-goals

- **GitWand allows something on its own.** Only an explicit click on Allow, on a request the user can read, sends `allow`. A timeout, an error, a closed window, a reload → no decision, never allow.
- **A keystroke meant for the terminal answers a request.** The card never takes focus, and there is no global shortcut for Allow.
- **A held hook that stalls Claude or the terminal.** The terminal dialog stays answerable throughout (observed); outside GitWand the hook exits at once, as today.
- **Showing a request that is already answered** long enough to be clicked by mistake. When the answer came from the terminal, the card goes; a click on a request that is no longer pending does nothing and says so.
- **Writing into the user's Claude config** beyond the marked GitWand hook entries the status slice already manages.

## Constraints

- Builds on the status slice: `agent_hooks.rs` (loopback endpoint, nonce, `GITWAND_SESSION`), `claude_hooks.rs` (hook command, `--settings` per launch, consented global install with `outdated` → silent refresh), `dev-agent-hooks.mjs` (dev mirror + SSE), `useAgentStatus` / `agentStatus.ts` (status model), `useAgentAttention` (notifications, tray).
- Main bundle: 1,015 KB budget with ~328 bytes of margin. New UI lives in the workspace lazy chunk; nothing new imported by the main chunk.
- Strings in `locales/workspace/<code>.ts` via `tw()`, 5 locales (i18n-sync).
- New files and commands classified in `apps/desktop/map/domains.mjs`; `docs/v4` not regenerated in the PR.
- `cargo fmt` before pushing Rust. Test with a real `claude`, not only synthetic hooks (status slice lesson: Claude Code strips env vars named *TOKEN/KEY/SECRET/AUTH*).

## Approaches considered

| | How | For | Against |
|---|---|---|---|
| **A. Hold the `PermissionRequest` hook (chosen)** | the hook `curl`s the endpoint and waits; GitWand answers the HTTP request with the decision JSON, which the hook prints | official decision channel; terminal stays usable in parallel (observed); same endpoint, same nonce; works on Windows (Git Bash + curl) | a long-lived connection per pending request; the hook outlives a terminal "Yes" |
| B. Type into the PTY | GitWand sends `1⏎` / `Esc` to the agent's terminal when the user clicks | no hook change | blind keystrokes into a TUI whose layout changes between versions; can hit the wrong option or the wrong prompt — unacceptable for a permission |
| C. `--permission-prompt-tool` (MCP) | launch Claude with GitWand as its permission tool | structured | only for launches GitWand controls, replaces the terminal dialog instead of adding to it, and is meant for non-interactive use |

## Design

### The hook

- `PermissionRequest` is added to GitWand's hook events, with matcher `*`, in the per-launch `--settings` and the global install (an installed user's entries become `outdated` and are refreshed silently, as built in the status slice).
- Its command differs from the fire-and-forget one: same guard (`GITWAND_HOOK_URL` unset → drain stdin, exit 0), same headers, but **the response body goes to stdout** and the wait is long:

  ```sh
  if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -f -m <hold> -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: PermissionRequest" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook
  ```
  `-f` so an HTTP error prints nothing (no decision). Prints nothing else. The hook's `timeout` is a little above `<hold>`.
- **Hold**: _my call_ one hour (`-m 3600`, hook `timeout` 3610). The terminal stays usable, so a long hold only keeps GitWand's card answerable for as long as the dialog is likely up. Builder checks the largest `timeout` Claude accepts and lowers it if needed.

### Backend: held requests (Rust, `agent_hooks.rs`)

- A `PermissionRequest` POST is **not** answered with 204 at once. The server creates a pending request `{ requestId (random), sessionId, toolName, summary, receivedAt }`, keeps the connection, emits `agent-permission` `{ kind: "added", request }` to the front, and waits for one of:
  - **an answer** from the front (`agent_permission_answer(requestId, "allow" | "deny", reason?)`) → `200` with the decision JSON (Design › Decision JSON), then `{ kind: "resolved", requestId, by: "gitwand" }`;
  - **the client going away** (the hook was killed: Esc / No in the terminal) — detected by watching the socket for EOF while waiting → `{ kind: "resolved", requestId, by: "terminal" }`;
  - **a later hook event of the same session** that proves the dialog is gone: `PostToolUse` (answered yes in the terminal) resolves the session's pending request whose `tool_name` **and `tool_input`** equal the finished call's (compared as canonical JSON; a session may have several pending requests, and parallel calls or subagents share the session, so a tool name alone would close the wrong card); `UserPromptSubmit`, `Stop`, `SessionEnd` resolve all of the session's requests → `204` (no decision), `by: "terminal"`. _My call (builder check)_: while a session has a pending request, its `PostToolUse` bodies are read up to the same 1 MiB limit so the input can be compared; an unmatched or unreadable `PostToolUse` closes nothing;
  - **the PTY exiting** → close, `by: "exited"`;
  - **the hold expiring** → `204`, `by: "timeout"`.
  Each request is answered at most once (first resolution wins; a late answer gets "no longer pending").
- **Who holds**: the server holds only while a front has declared it answers permissions (`agent_permissions_attach`, called by the workspace when it mounts; detached when it unmounts or the webview reloads — builder's call how a dead front is detected). With no attached front (classic interface, workspace closed), `PermissionRequest` is answered `204` at once: today's behaviour, and the event still drives the status. _My call (builder check)_: a detach does not release what is held; requests held when the front went away are released (`204`, `by: "detached"`) only if no front attaches again within 30 s, so a reload finds them through `agent_permissions_pending`.
- **Not held**: `tool_name` `AskUserQuestion` or `ExitPlanMode` → 204 at once (non-goal); a body over the limit → 204, status only; **another `PermissionRequest` hook** configured for that session → 204 at once. Looked for in `<claude config dir>/settings.json` and `settings.local.json`, and in `.claude/settings.json` and `.claude/settings.local.json` of the request's `cwd` and of its git root, any hook under `PermissionRequest` whose command lacks the GitWand marker; files read at most once per few seconds per directory (_my call_: cached 5 s), an unreadable file counts as "none found". Not seen: plugins, managed settings, `--settings` passed by the user.
- **Body limit**: a `PermissionRequest` for `Write` carries the whole file. _My call_: up to 1 MiB is read for this event (64 KiB stays the limit for the others); above it, no card (204), the terminal answers.
- **Summary** (built in Rust, trimmed, never the whole input): Bash → `command` (and `description`); Edit / MultiEdit / Write / NotebookEdit → `file_path` relative to the session's `cwd` when inside it, plus for Write the line count; WebFetch → `url`; WebSearch → `query`; `mcp__<server>__<tool>` → server and tool, plus a compact JSON of the input; anything else → compact JSON. Each text capped (_my call_: command and file path 16 KiB, JSON 4 KiB), and the summary says whether anything was cut. **A cut summary disables Allow** (_my call, builder check_: Allow only on what the user can read in full); the card says "Too long to show in full — answer in the terminal", Deny stays.
- `agent_permissions_pending()` returns the pending list, so a reloaded workspace shows what is still held.
- Connection cap: held connections count against `MAX_CONNECTIONS` (32). _My call_: held requests get their own cap (16); beyond it, 204 at once.
- The fire-and-forget events keep their current path and timings.

### Decision JSON

- Allow: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`
- Deny: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"<reason>"}}}`, reason = the user's text, else the localized default "Denied from GitWand." The message is plain text, capped (_my call_ 500 chars). `interrupt` is not set (Claude goes on, as observed).

### Status and attention

- `PermissionRequest` → `blocked` from a hook, with the summary as the message (front: `applyHook` gains the event; the existing `Notification` `permission_prompt` 6 s later then changes nothing new, and the one-notification-per-episode rule holds).
- The notification body becomes "‹tool›: ‹summary›" (one line, truncated).
- Resolved by GitWand → `working`. Resolved by the terminal → the next hook events set the status as today.
- The tray lists blocked tasks as today; picking one selects the task and tab, where the card is.

### Card in the tab (workspace, Session mode)

- Rendered by the workspace above the active tab's terminal (not inside `TerminalSurface`, which the classic panel shares): one card per pending request of that tab, oldest first.
- Content: tool (with an icon), the summary in monospace (wrapped, expandable when long), "You can also answer in the terminal" (worded so it stays true enough for a headless run, which has no dialog), **Allow**, **Deny**, and a "Reason (optional)" field revealed by Deny before it is confirmed (_my call_: Deny → reason field + Confirm deny; Esc cancels; Allow is one click).
- Never focused automatically; buttons reachable by Tab; assistive text announces a new request politely (live region).
- After a click: buttons disabled while the answer is sent; on "no longer pending", a short inline note, then the card goes.

### Common list

- _My call_: a **Requests** button in the task sidebar header with a count badge, shown only while something is pending. It opens a panel over the main area (closes on Esc or outside click), listing every pending request, oldest first: task label, repository, agent, time waiting, tool and summary, **Allow**, **Deny** (same reason flow), **Go to tab** (selects the task and tab, closes the panel).
- The task row itself keeps the blocked mark from the status slice; no buttons on the row.

### `dev:web`

- `dev-agent-hooks.mjs` mirrors the held request (same states, same resolutions, EOF detection), the attach/detach, pending list and answer routes, and sends `agent-permission` on the existing SSE stream. Parity tests for the routes as for the status slice.

## Testing

- Rust: held request answered allow / deny (exact JSON, reason escaped, capped); client EOF → resolved by terminal; `PostToolUse` resolves the oldest request of the same tool and session only; `UserPromptSubmit` / `Stop` / `SessionEnd` resolve all of the session's; hold timeout → 204; no attached front → 204 at once; `AskUserQuestion` / `ExitPlanMode` → 204; another `PermissionRequest` hook in user / project / local settings → 204 at once (marked GitWand entries ignored, cache); 1 MiB limit for this event only; held cap; double answer → second is "no longer pending"; summaries per tool; hook command string (prints the body, `-f`, guard, drains stdin outside GitWand, marked); `PermissionRequest` present in launch settings and global install, old installs read `outdated`.
- Front unit: `applyHook` for `PermissionRequest`; pending store (add, resolve, order, per tab, reload from the pending list); card and list behaviour (no autofocus, Deny reason flow, stale click); notification body.
- Parity: dev-server routes vs Tauri commands.
- Real `claude` (required, not only synthetic): Allow from the card → runs; Deny with a reason → refused, reason shown in the terminal; "Yes" in the terminal → card goes (on `PostToolUse`); Esc in the terminal → card goes at once (EOF); a request on a background task → notification with the command, tray → task → card; workspace reloaded with a request pending → card back; classic interface → no hold, dialog only.
- Owed on real machines: Windows (Git Bash curl output reaches Claude), Linux, packaged macOS app.

## Left to the builder

- The largest hook `timeout` Claude accepts; tune `<hold>`.
- How the server notices a dead front (reload, crash) to detach: a heartbeat, the webview's lifecycle event, or a reload hook.
- Watching the socket for EOF while waiting (peek with a short timeout vs a dedicated read).
- Card and panel visuals within the design tokens; the tool icons.
- Whether the terminal "Yes" can be noticed sooner than `PostToolUse` for a long-running command (e.g. the input the user typed into that PTY while a request was pending); until then a card may stay up while the tool runs, and a click sends a decision for a call that already ran, which Claude ignores (observed for a late `deny`). Harmless, but misleading: the card should then say the terminal already answered, which needs that earlier signal; without it, accepted for this slice.
