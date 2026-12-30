# v4 workspace, second slice: agent status — design

_2026-12-02. Follows the first slice (PR #330, task sidebar + Session mode). Roadmap: v4.0.0 › Agent status._

## Intent

GitWand v4 supervises CLI agents running in its terminals. With several agents on several tasks, the maintainer must not have to visit each terminal to learn which one needs him. This slice gives every terminal session a status — **working**, **blocked** (needs an answer), **your turn** (finished), **idle**, **exited** — shows it on the terminal tab and the task row, puts the tasks that wait on top of the sidebar, and sends an OS notification when an agent in the background starts waiting.

Why now: it is what turns the first slice's sidebar from a list of terminals into a supervision surface. It is also the channel the next slice (permission requests with Allow / Deny in the app) builds on.

## Prior art (researched 2026-12-02)

Supacode, Orca, Agentastic and Termdock all take the state from the agents' own hooks, never from terminal silence. Claude Code events map the same way everywhere: `UserPromptSubmit` / `PreToolUse` → working, `Notification` (and `PreToolUse` on `AskUserQuestion|ExitPlanMode`) → waiting, `Stop` → done. Transport differs: a private OSC sequence on the agent's TTY (Supacode), local HTTP with a token (Orca), a local socket (Agentastic). Orca alone reads the terminal title as a fallback (Claude's spinner = working, `✳` = idle) and alone offers Allow / Deny, by holding the `PermissionRequest` hook open. Supacode and Orca write their hooks into `~/.claude/settings.json`, marked and inert outside their app; Agentastic injects them per launch.

## Decisions (maintainer, 2026-12-02)

- **Approach B: a local HTTP endpoint** in the Rust backend receives hook events. Chosen over an OSC sequence on the TTY (one-way, uncertain on Windows) and a dropped file (one-way), because the permission slice needs a channel the hook can wait on.
- **Writing into `~/.claude/settings.json` needs the user's consent.** Without it, everything else works.
- **Consent is asked by a banner in the terminal tab** the first time `claude` is seen running in a shell tab; Settings keeps the switch afterwards.
- Allow / Deny is **not** in this slice. Codex hooks are not in this slice.
- **Two kinds of waiting.** *Blocked* (a permission or a question: the agent cannot go on) → OS notification, task on top. *Your turn* (the turn finished, `Stop`) → a mark on the row, a notification only when the window is not focused, placed after the blocked ones. Claude's idle reminder (`Notification` ~60 s after a turn) is ignored.
- **A menu-bar (tray) icon with a native menu** listing the waiting and working tasks; picking one shows the window and selects the task and its tab. It replaces click-through on notifications (which `tauri-plugin-notification` does not give on desktop). macOS and Windows; Linux later (`libayatana-appindicator` runtime dependency, AppImage risk).

## Goals

1. Each terminal tab has a status: `working`, `blocked`, `yourTurn`, `idle`, `exited`, plus `unknown` when nothing tells us (a plain shell). "Waiting" below means `blocked` or `yourTurn`.
2. **Claude Code tabs launched by GitWand** get exact status from hooks, passed per launch with `--settings` — nothing written in the user's files.
3. **With consent**, GitWand installs the same hooks in `~/.claude/settings.json`, so a `claude` typed by hand in a GitWand shell tab is tracked too. The hooks do nothing outside GitWand's terminals.
4. **Fallback for every other agent** (Codex, opencode, Antigravity, Claude without hooks): status read from the terminal title the CLI sets (spinner glyphs, `✳`), and `exited` from the process. Shown as status; never triggers a notification.
5. Status is shown on terminal tabs and on task rows. The sidebar can put tasks with a waiting session on top.
6. An OS notification when a session becomes `blocked` from a hook while its task is not on screen or the window is not focused; when it becomes `yourTurn` while the window is not focused.
7. A tray icon (macOS, Windows) whose menu lists the waiting and working tasks and takes you to one.
8. Works in `dev:web` through a dev-server route, as every Tauri command does.

## Non-goals (later slices)

- Allow / Deny for permission requests in the app (next slice; it reuses this endpoint with a held response).
- Hooks for Codex (`hooks.json`), opencode (plugin), Antigravity.
- Status that survives an app restart; session recovery.
- Error state from the transcript (Supacode's `Stop` + API error check).
- Click-through on OS notifications (native per OS); the tray menu is the way back to a task.
- The tray icon on Linux.
- Custom-drawn tray rows (coloured `+7 −0`, as Supacode draws them): native menu items are text plus an optional icon.
- Status in the classic interface's terminal panel beyond what the shared tab code gives for free (see Design › Classic interface).

## Anti-goals

- **A notification that lies.** A notification only ever comes from a hook event, never from the title or from silence. If in doubt, no notification.
- **Touching the user's Claude config without asking**, or touching anything in it besides GitWand's own marked entries. A file GitWand cannot parse is never rewritten.
- **A hook that slows or breaks Claude outside GitWand.** Outside a GitWand terminal the hook exits at once, without a network call.
- **A hook that blocks Claude.** It fires and forgets (short timeout); a GitWand that is closed or slow never stalls the agent.
- **An endpoint reachable by anything but GitWand's own sessions**: loopback only, per-run secret token.

## Constraints

- Main bundle at its budget (1,014 KB). New UI goes in the workspace lazy chunk; what `useTerminalSessions` (main chunk) gains must stay a few fields and a parser of a few hundred bytes. Check `perf/bundle-check.mjs`.
- `useTerminalSessions` is shared with the classic interface (`App.vue`'s terminal panel).
- Terminal env vars pass through `WORKTREE_ENV_ALLOWLIST` (`commands/terminal.rs`); the new variables are set by the backend, not by callers.
- Windows: Claude Code's hooks run under Git Bash; `curl` ships with Windows 10+. macOS/Linux: `curl` assumed present; if missing, the hook fails silently and the tab falls back to the title.
- Strings in `locales/workspace/<code>.ts` via `tw()` (workspace) and the main locales for anything the classic panel shows; 5 locales (i18n-sync).
- New files and Tauri commands are classified in `apps/desktop/map/domains.mjs` (domain `worktrees & agents` or `terminal`); `docs/v4` is not regenerated in the PR.
- `cargo fmt` before pushing Rust.

## Approaches considered (transport hook → app)

| | How | For | Against |
|---|---|---|---|
| A. OSC on the TTY | the hook writes a private OSC sequence on the agent's terminal; the front parses the PTY stream | no server, smallest, same path in `dev:web` | one-way: no Allow / Deny later; writing to the agent's terminal from a hook under Windows ConPTY/Git Bash not guaranteed |
| **B. Local HTTP (chosen)** | Rust listens on `127.0.0.1:<random>`; the hook `curl`s a JSON event with a token and the session id | Windows too; the hook can wait for an answer → the permission slice reuses it; `dev:web` = a dev-server route | a port (loopback + token), more Rust, needs `curl` |
| C. Dropped file | the hook appends a JSON line; the watcher reads it | everywhere, no network | one-way; latency of the watcher; cleanup |

## Design

### Status model (front, shared)

`TerminalTab` gains:

- `status: "working" | "blocked" | "yourTurn" | "idle" | "exited" | "unknown"`
- `statusSource: "hook" | "title" | "process" | null`
- `statusSince: number` (ms) — for ordering and "waiting for 3 min".
- `agentSeen: AgentType | null` — the agent detected in this tab (agent tabs: their type; shell tabs: set when a hook event names Claude or the title matches an agent's pattern).

Rules:
- Exit of the PTY → `exited` (source `process`), whatever came before. Already signalled by `alive = false`.
- A hook event sets status and source `hook`. Once a tab has received a hook event, a title can no longer **set** `working` or a waiting state for that tab (hooks are the truth; the title lags). _My call, after the builder check:_ two exceptions keep a status from sticking — `SessionEnd` releases the tab back to the title fallback (a `claude` that quits inside a shell that goes on; a second agent started by hand there is then seen), and an idle title (`✳`) may **clear** `working` or `blocked` to `idle` (Esc on a prompt or an interruption may send no hook event), but only when the title text changed from the previous title seen for that tab and the hook-sourced status is older than 1500 ms; it never clears `yourTurn` (_ruling R2, final fix wave_: a repeated or late title must not undo a fresh hook). A title never sets a waiting state from idle. On a tab no hook has spoken for, a title that names no agent any more takes a title-sourced status back to `unknown`.
- Title fallback: on each title change (`DomTerminal.onTitleChange`, already wired to `setTitleFromShell`), a pure function `statusFromTitle(title)` returns `working` (Claude's braille / quarter-circle spinner glyphs, Gemini/Antigravity glyphs to be confirmed by the builder against the CLIs), `idle` (`✳` prefix), or `null` (no opinion). Never `blocked` / `yourTurn` from the title in this slice except the explicit Gemini `✋` glyph (→ `blocked`), and even then no notification.
- A plain shell with nothing detected stays `unknown` and shows nothing.

### Hook event → status

| Claude Code event | Status |
|---|---|
| `SessionStart` | idle |
| `UserPromptSubmit` | working |
| `PreToolUse` (any tool) | working |
| `PreToolUse` on `AskUserQuestion\|ExitPlanMode` | blocked |
| `PostToolUse` | working |
| `Notification`, permission or question kind | blocked (its `message` kept for the notification body) |
| `Notification`, any other, unknown or absent type (idle reminder included) | ignored |
| `Stop` | yourTurn |
| `SessionEnd` | idle, title fallback released (process exit then gives `exited`) |

`Notification` carries a type field (`notification_type`: e.g. `permission_prompt`, `idle_prompt`, `elicitation_dialog` — the builder checks the exact names against the installed Claude Code); the backend forwards it. Only an allow-list blocks: `permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog`, `agent_needs_input`, `worker_permission_prompt`. Every other type (`idle_prompt`, `auth_success`, `agent_completed`, `push_notification`, `computer_use_enter`, `computer_use_exit`), an unknown type, and a `Notification` with no type (whatever its message) change nothing (_ruling R1, final fix wave_: the anti-goal "if in doubt, no notification" outranks the earlier "unknown counts as blocked"). `UserPromptSubmit` from `yourTurn` (the user answered) → working. The table lives in one module, unit-tested.

### Backend: the hook endpoint (Rust)

- A module `agent_hooks` (new) starts at app launch, lazily on first terminal open is acceptable (builder's call): binds `127.0.0.1:0`, keeps the port and a random 32-byte token (hex) for the life of the process.
- `POST /hook` with header `Authorization: Bearer <token>`, body = the hook's stdin JSON plus `gitwand_session` (the PTY session id) and `event` name. Rejects wrong token, non-loopback peers, bodies > 64 KiB. Responds `204` immediately (this slice never holds).
- Emits a Tauri event `agent-hook` `{ sessionId, event, toolName?, notificationType?, message? }` to the front. Only the fields the front uses are forwarded; the rest of the payload is dropped.
- Every PTY GitWand spawns gets, set by the backend after the allow-list check: `GITWAND_HOOK_URL` (`http://127.0.0.1:<port>/hook`), `GITWAND_HOOK_NONCE`, `GITWAND_SESSION` (the session id). This is what makes the global hooks inert elsewhere. Claude Code strips variables whose names contain TOKEN, KEY, SECRET or AUTH from hook environments, so the secret travels under a neutral name.
- Failure to bind: logged, status falls back to title/process everywhere; no error dialog.

### The hook command

One command string, identical for the `--settings` injection and the global install, marked `# gitwand-managed-hook`:

```sh
if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: <Event>" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook
```

- Exits 0 always, never prints to stdout (Claude would read hook stdout for some events). Outside GitWand, and when curl fails early, it still drains stdin (`cat >/dev/null`) so Claude's write of a large payload never hits EPIPE.
- `-m 2`: a GitWand that does not answer costs at most 2 s, and only inside GitWand's terminals. Builder to check whether Claude runs hooks in parallel or awaits them, and lower the timeout if awaited on `PreToolUse`.
- Session and event in headers so the body can be the raw stdin without JSON wrapping in shell.
- `-H "Expect:"` (empty) so curl never waits for a `100 Continue` before a large body (final fix wave, I5). Installs with the older string read as `outdated` and are refreshed silently.

### Per-launch injection (no consent needed)

For `agent: "claude"` spawns, the backend adds `--settings <json>` with the hooks above (inline JSON; or a file in the app's data dir if the inline form proves fragile — builder's call). Skipped when the global install is present and current, so events never arrive twice. The front dedupes anyway: same session + same event within 250 ms is dropped.

### Global install (with consent)

- **Trigger**: in a GitWand shell tab (`type === "shell"`), the first time `claude` is seen running — detected by the title matching Claude's patterns, or the foreground process name if cheaply available (builder's call; the title is enough). If the global hooks are not installed and the user has not declined, a banner in that tab: what it does in one sentence, **Install**, **Not now**, **Never**. Once per app run for "Not now"; "Never" is stored.
- **Settings › Terminal (or Agents)**: a switch "Track Claude Code sessions started by hand", showing installed / not installed / file unreadable, with Install / Remove.
- **Install** (Rust command `claude_hooks_install`): read `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json` if set), `~` being the home as Claude Code resolves it (`os.homedir()`; `dirs::home_dir()` in Rust), not a `HOME` / `USERPROFILE` read by hand. Missing file → create it with only GitWand's hooks. Present: parse as JSON; if parsing fails, change nothing and report "unreadable". Otherwise, for each event, remove entries whose command contains `# gitwand-managed-hook`, append the current ones, keep every other key and entry untouched, write atomically (temp file + rename), keep a backup `settings.json.gitwand-bak` of the previous content. Before writing, the banner/Settings shows the entries to be added (a disclosure).
- **After an install** (banner or Settings): Claude Code reads its hooks at startup, so the banner stays, in the tab where Install was clicked only, with "Applies to Claude Code sessions started from now on — restart the ones already running." and an OK, and the Settings row shows the same line (QA finding, final fix wave).
- **Remove** (`claude_hooks_remove`): same read, remove marked entries, drop event arrays left empty by that removal only.
- **Status** (`claude_hooks_status`): `installed | outdated | absent | unreadable`. `outdated` (marked entries differing from the current command) is reinstalled silently at startup only if the user had installed them, and at most once per distinct planned command (hashes kept in `localStorage` under `gitwand-claude-hooks-refreshed`), so two builds that plan different hooks never rewrite the file at every start.
- `dev:web`: the three routes on the dev-server, pointing at the real file (same as other dev routes that touch the user's machine), plus the `/hook` endpoint served by the dev-server with the same token logic and an SSE stream instead of the Tauri event. The stream sends the dev-server's instance id first; once it changes (a dev-server restart renumbers the sessions), the front ignores the stream and logs once that a reload is needed.

### Workspace UI

- **Terminal tab**: a small status mark before the title — spinner-ish dot for working, a strong accent mark for blocked, a softer one for your turn, nothing for idle / unknown, existing dead style for exited. Tooltip: status + since when + source ("from Claude Code hooks" / "from the terminal title").
- **Task row**: the row aggregates its tabs: `blocked` beats `yourTurn` beats `working` beats `idle`. Blocked and your-turn rows show distinct marks (not the unread dot) and their time waiting; assistive text says it ("needs an answer" / "your turn").
- **Order**: a sidebar toggle "Waiting first" (off by default, stable order kept otherwise — Agentastic's lesson); when on, blocked tasks go to the top of their repository group, then your-turn tasks, oldest first within each. Builder's call whether it is a toggle in the sidebar header or a setting; persisted.
- **Notifications** (global `notifications` setting on): on `blocked` from a hook when the task is not shown, the blocked tab is not its active tab, or the window is not focused — "‹task label› — Claude Code needs an answer", hook `message` as body; on `yourTurn` only when the window is not focused — "‹task label› — Claude Code finished". At most one per session per waiting episode. No click-through (see the tray).

### Tray icon (macOS, Windows)

- Tauri `tray-icon` feature; created by the workspace only (the classic interface does not get one in this slice). A template image on macOS; its variant shows a dot while any session is `blocked`.
- Native menu, rebuilt (debounced) when statuses change: section **Waiting** (blocked first, then your turn, oldest first), section **Working**; each item "‹task label› · ‹repository› · ‹agent›" with the agent's icon if `IconMenuItem` renders it acceptably, else text only. Then *Mark all as read*, *Show window*, *Settings…*, *Quit GitWand*. Nothing waiting or working → only the fixed items.
- Picking a task: show and focus the window, select the task, activate the tab whose status put it there. The front owns the list and sends it to a Rust command (`tray_set_tasks`); Rust emits `tray-select { taskPath, tabId }` back. `dev:web`: no tray; the command is a no-op route.
- Closing the window keeps today's behaviour (the tray does not keep the app alive in this slice).

### Classic interface

The model lives in `useTerminalSessions`, so the classic panel's tabs receive status for free; this slice shows it there only if it costs the same component (`TerminalSurface` is shared — builder's call). No notifications, no banner in the classic interface.

## Testing

- Unit: `statusFromTitle`, the event→status table (both `Notification` kinds, `Stop` → yourTurn, `SessionEnd` release, idle title clearing `working`/`blocked` only when changed and after 1.5 s, never `yourTurn`, never setting one), dedupe, tray list building, aggregation per task, "waiting first" ordering, notification gating (one per episode, not when shown and focused).
- Rust: settings merge (absent file, empty, other hooks present, GitWand entries present/outdated, invalid JSON untouched, `CLAUDE_CONFIG_DIR`), endpoint (bad token 401, non-loopback refused, oversized body, good event emitted), env injection on every spawn, `--settings` only for Claude and only when global hooks are absent.
- Parity: dev-server routes vs Tauri commands, as for other commands.
- `dev:web` QA: a real `claude` in an agent tab (working → blocked on a question → working → your turn), a hand-typed `claude` in a shell tab (banner, install, tracked), remove from Settings restores the file, Codex tab shows title-based status and never notifies.
- Owed on real machines: packaged macOS app (notifications, tray menu → task), Windows (tray too), (Git Bash hook + `curl`), Linux.

## Left to the builder

- Exact glyph sets for Claude / Codex / Antigravity titles (observe the real CLIs; Orca's `shared/agent-status/title/` is a reference).
- Lazy vs eager start of the endpoint; inline `--settings` JSON vs file.
- Whether hooks are awaited by Claude (timeout tuning).
- Where the "Waiting first" toggle lives; visual marks within the design tokens.
- Settings section placement for the install switch.
- Tray icon artwork (template image) and whether the agent icon fits in a menu item.
