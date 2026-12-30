# v4 session control: interrupt, stop, continue an agent session — design

_2026-12-22. Branch: `v4` (read at fa48edbe). Status: **built (2026-12-30), see "As built"**. Kept for 4.0 by the maintainer on 2026-12-28._
_From ROADMAP.md, v4.0.0, "Supervise and control agents": "**Stop, pause, resume** a session from the sidebar; a frozen or crashed session is recovered with its history", and the design pass follow-up "Pause / Stop actions on an agent (see 'Stop, pause, resume' below)"._

## Spike (2026-12-30, real CLIs in a PTY through GitWand's emulator, macOS)

| | Interrupt | Terminal hung up mid-turn | Continue | Id |
|---|---|---|---|---|
| Codex 0.180.0 | one Esc, `idle` in 60 ms | **the turn goes on** in the shared `app-server` daemon | `codex resume --last`, filtered by folder | not reported in the terminal; in `~/.codex/sessions` |
| OpenCode 2.4.4 | **two Esc**; one only shows "esc again to interrupt" | **the turn goes on** in the background service | `--session <id>`; `--continue` takes the repository's latest, another worktree's included | OSC 7501, `id=ses_…`, right after the first `working`; other folders' sessions do not show |
| Vibe 3.2.9 | one Esc, `idle` in 10 ms; an early one puts the prompt back in the composer | ends with it | `--continue`, the folder's; a turn that was cut **starts again by itself** | none reported |
| Antigravity 1.6.2 | not checked: it asks to trust, and saves, every folder | not checked | not checked | none |

Codex, OpenCode and Vibe repaint while they work (longest gap 0.5 s over a few seconds), which D8 needs; Claude Code and Antigravity were not measured. OpenCode and Vibe accept an id made by the client at launch, not used: an older CLI may refuse the flag and the launch would fail.

## As built (slices 1 and 2, 2026-12-30)

- `workspace/sessionControl.ts` (rules, `useSessionControl`), `agentFacts.ts` (model, conversation id), `sessionRecords.ts` and `useSessionRecords.ts` (what ended, Continue). `terminal_stop` shares its body with `stop_session`; `terminal_open` takes `resume`, an id or `last`, turned into arguments by `resume_args` (`terminalResumeArgs` in dev).
- **Interrupt**: Claude Code, Codex, OpenCode, Vibe. OpenCode's second Esc goes 150 ms after the first, only if the turn still runs. Antigravity has none.
- **Stop interrupts first for all four**, because hanging up does not end a Codex or OpenCode turn. If the turn has not ended after 2 s, or the agent waits for an answer, the bar says it may still be working.
- **Continue**: by id for Claude Code and OpenCode, `last` for Codex and Vibe (the row says "most recent conversation in this folder"), none for Antigravity. A record starts at the first turn. Rows also cover a tab closed while its agent ran.
- Stop asks only when there is nothing to continue by (D4).
- **Not built**: the terminal's right-click entries (D9 b), and Continue inside the exited tab: the strip sits right above it.
- "Stopped by you" is kept in the page: after a reload the tab reads "Exited"; the strip still says "Stopped".
- `contextWindow` (session-attribution D1) was not added to `AgentHookEvent`: nothing reads it until D4 there is decided.

- **Closing ends the turn too** (after slice 2). `close_sessions`, which every closed tab, task and repository, `terminal_stop` and quitting go through, first sends Codex one Esc and OpenCode two (150 ms apart), then waits 250 ms (`end_shared_turns`; `devPtyEnd` in dev). It does not know whether a turn runs: an idle agent ignores the key. Measured on the real CLIs, each in its background server, with a fake model that logs when its client drops the request:

  | From the last Esc to the hang-up | Codex 0.180.0 | OpenCode 2.4.4 |
  |---|---|---|
  | no Esc | goes on | goes on |
  | 0 ms | goes on | goes on |
  | 100 ms, 250 ms | ends | ends |

_Since 2026-12-30, a Codex tab of the workspace has a server of its own (`--no-daemon`): its turn ends with the tab, even when GitWand crashes. See the guardrails spec, "As built"._

**Known limits**: a Codex or OpenCode typed in a shell tab is not interrupted when that tab closes: the backend only knows a shell. Neither is one when GitWand crashes or is killed. Two OpenCode tabs in one folder share their status reports, so one can show the other's `working` and its conversation.

## As built, slice 3 (silence, 2026-12-30, branch `v4-silent-agent`)

The premise of D8, measured in a PTY with a fake local model that said nothing for 45 s, then asked for a command of 45 s:

| Longest silence | Model waiting | Command running |
|---|---|---|
| Claude Code 2.1.358 | 0.46 s | 0.24 s |
| Codex 0.180.0 | 0.11 s | 0.06 s |
| OpenCode 2.4.4 | 0.08 s | 0.08 s |
| Vibe 3.2.9 | 0.11 s | not seen: it asked for permission, and kept redrawing |

- `workspace/silence.ts`; the time of the last output is kept by the router (`terminalOutput.ts`). Read every 10 s, only while such an agent works.
- The count starts at the last of: the output, the start of the turn, a machine that woke up (a tick more than 2 min late; a hidden page's timers are slowed to one a minute, which is not sleep).
- An agent typed in a shell tab counts too. Antigravity, not measured, does not.

## Why

The workspace shows what each agent does and lets you answer it, but the only way to act on the agent itself is to type in its terminal or close its tab. Closing a tab drops the session's record (`terminal_close` removes it from the registry) and nothing remembers the conversation. When GitWand quits, crashes or the machine restarts, every interactive agent session is gone without a trace: only background runs leave a row to continue from (`RunResumeStrip.vue`). The status bar approved on 2026-12-14 has two icon buttons, pause and stop, that were left out because the actions did not exist (`2026-12-14-v4-workspace-visual-language-design.md`, "Pause / Stop as icon buttons only if those actions exist").

## Goals

1. **Interrupt** the turn in progress of an agent from the workspace, without touching its terminal.
2. **Stop** an agent session: its process ends, its tab says how, its conversation is kept.
3. **Continue** a conversation whose process is gone, whatever ended it: Stop, a crash of the agent, GitWand quitting or crashing, a machine restart.
4. Say when a working agent has gone **silent**, as a measured fact, without calling it frozen.
5. The same three actions from the status bar, the tab, the task row and the palette, in `dev:web` as in Tauri.

## Non-goals

- Sessions that keep running while GitWand is closed (a detached daemon). The reattach spec set it aside as "a separate decision" (`2026-12-07-v4-session-reattach-design.md`, Non-goals); it still is. This spec recovers the conversation, not the process.
- Suspending a process (see approach A).
- Changing background runs: their Stop (`run_stop`) and their Continue strip stay as built. The new buttons route to them.
- Restoring the dead terminal's scrollback after a restart. The agent redraws its own conversation.
- A stop-everything button, a queue of messages for a stopped agent, restarting a crashed agent by itself.
- Guardrails, PR state in the sidebar, Bot triggers (other specs). The classic interface.

## Anti-goals

- A "pause" that looks paused while the agent keeps working or spending.
- A "frozen" alarm that guesses. Silence is shown as a duration, never as a diagnosis, and never notifies.
- A conversation continued without a click (at launch, after a crash): it starts a process that loads the user's configuration and MCP servers.
- Keys sent to a terminal where no agent is known (Esc into an editor in a shell tab).
- A Stop that loses a conversation silently: when GitWand cannot continue it later, it says so before stopping.
- A resume by guess presented as exact ("the most recent conversation in this folder" is a different action from "this conversation").

## Approaches considered

**A. Suspend the process tree** (`SIGSTOP` / `SIGCONT`). The only literal pause, and the same for every CLI. Rejected: the model's HTTPS stream dies while the process is stopped and the agent wakes into errors; a `PermissionRequest` hook held open by GitWand (`permission_request` in `agent_hooks.rs`, `PermissionHub::hold` in `agent_permissions.rs`) times out; commands the agent started in sessions of their own keep running (Codex does, see `close_sessions` in `terminal.rs`); Windows has no supported equivalent for a ConPTY tree; and it survives neither a restart nor a crash.

**B. A daemon that owns the PTYs** (tmux / dtach style). Sessions survive GitWand's exit and crash with their scrollback and a turn can go on while the app is closed. Not here: it is the separate daemon decision, adds a binary and a local socket that drives shells, and still covers neither an agent that crashed nor a machine restart. It can be added later without undoing C.

**C. The agents' own controls, plus a durable record (recommended).** Interrupt is the agent's interrupt key written to its PTY. Stop is interrupt, then the registry's hang-up. Continue is a new session started with the CLI's own resume flag on a conversation id GitWand recorded. One mechanism covers Stop, an agent crash, a GitWand crash and a restart, and the history has one source: the agent's transcript. Costs: per-agent knowledge (key, id source), no scrollback after a restart, and a turn in flight at a crash is lost.

## Design

### What exists and is reused

- **Registry** (`src-tauri/src/commands/terminal.rs`): `SessionHandle` / `SessionIo::{Pty, Pipe}`, `SessionRecord` kept until the exit reaches a sink, `TerminalSessionInfo` (`alive`, `exitCode`, `kind`), `terminal_list` / `terminal_attach`, `ENDED_MAX` 16 and `ENDED_TTL` 600 s. `terminal_write` writes bytes to a PTY and refuses a pipe session. `terminal_close` removes the record then calls `close_sessions(…, true)`: SIGHUP to the session's groups and members, SIGKILL after 500 ms, 2 s wait for the leader; on Windows the Job Object is terminated. `stop_session` does the same but keeps the record, and refuses a PTY (`"not a run"`). Dev mirror: `dev-terminal-sessions.mjs` and the `/api/terminal-*` routes of `dev-server.mjs`.
- **Launch**: `spawn_session`, `SpawnKind::Agent`, `agent_args` (only Claude gets arguments today: `--settings` for the hooks). No agent is given or asked a conversation id.
- **Status** (`utils/agentStatus.ts`, `composables/useAgentStatus.ts`): `applyHook`, `applyOsc`, `applyTitle`, `applyRun`; sources `hook | osc | title | process | run`. An interrupt in Claude may send no hook: `applyTitle` already lets an idle title clear `working` after `TITLE_CLEAR_AFTER_MS` for that reason.
- **Hooks** (`commands/agent_hooks.rs`): `AgentHookEvent { session_id (the PTY id, from `GITWAND_SESSION`), event, tool_name, notification_type, message }`. Claude's body also carries its own `session_id` and `transcript_path` (test fixture in `agent_hooks.rs`, `status_event` drops both).
- **Tabs** (`composables/useTerminalSessions.ts`): `TerminalTab` (`alive`, `exitCode`, `type`, `agentSeen`, `status`), `onTabExit`, `markExited`, the auto-close of a tab that exits 0 after `QUICK_EXIT_MS` (`pendingClose`), `SavedTab` in `sessionStorage` (`utils/terminalTabRecord.ts`). `agentTabIn` (`workspace/agentTab.ts`) picks a task's agent tab. `DomTerminal` does not implement the kitty keyboard protocol (`emulator.ts`: "kitty keyboard query — stay silent"), so Esc is the plain byte `0x1b` for every program.
- **Runs**: `run_stop` (`agent_runs.rs`), `RunRecord` in `localStorage` with `agentSessionId` (`workspace/runRecords.ts`: 30 days, 100 records, `continuable`: 24 h, 3 rows), `RunResumeStrip.vue`, `check_agent_session_id` validating an id per agent before it reaches argv.
- **Around a session**: restore points (`workspace/turnCapture.ts`, identity per PTY id in `sessionStorage`; `restoreBusyReason` refuses while `working` or `blocked`), the worktree lock (`useAgentLock.ts`, a lock whose pid is dead is lifted, `worktree/agent_lock.rs`), the feed's exit entries (`useAgentAttention.ts`: `agent-finished` / `agent-failed`).
- **Surfaces**: `SessionStatusBar.vue` (chips; its header says "no model, context, pause or stop"), `TaskRow.vue` ("…" menu: Rename, Archive, Run an Action), the tab context menu of `components/terminal/TerminalSurface.vue` (shared with the classic interface), `workspacePalette.ts`.

### Decisions

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

**D1 — Three verbs; "pause" is Interrupt.** *Interrupt* ends the turn in progress; the process and its context stay and the agent waits for a message. *Stop* ends the process and keeps the conversation. *Continue* starts a process again on a kept conversation. Nothing is suspended. The pause glyph of the approved status bar carries Interrupt, named "Interrupt the turn" (proposed here; see Decisions for the maintainer, 1). The word is "Continue", as runs already say (`run.continue`): "Resume" is the home screen's "Resume ‹last task›" (`2026-12-21-v4-home-design.md`, decision 1).

**D2 — Interrupt is the agent's own key, sent once.** `terminal_write(sessionId, key)` with the per-agent key, a field of the agent's catalogue entry (`interruptKey`, `2026-12-22-v4-agent-catalogue-design.md` D1: the catalogue is the one owner of static per-agent facts; editor's call, the two specs were written apart): Claude Code `\x1b`; Codex, OpenCode, Vibe: to verify in the spike (Esc expected; never Ctrl+C, which quits several of them on a second press and reaches whatever holds the foreground in a shell tab). Offered when the tab is alive, its agent is known (`tabAgent`) and its status is `working`. Otherwise the control stays focusable with its reason ("The agent is not working", "It is waiting for your answer": a blocked agent is answered on its card or in its terminal). GitWand does not set the status itself: it waits for the status sources. If the tab is still `working` 5 s later, the status bar says "The agent did not react" and points at Stop. The key is never sent twice by GitWand. An agent typed by hand in a shell tab (`agentSeen` set) can be interrupted too. An agent whose entry has no key has no Interrupt.

**D3 — Stop is one click: interrupt, then hang up; the tab stays.** If the tab is `working`, send the interrupt key and wait up to 2 s for it to leave `working`, so the agent records an interrupted turn instead of a cut one. Then a new command `terminal_stop(id)`: `stop_session`'s behaviour for a PTY (handle removed, `close_sessions(…, true)`, record kept, `Exit { code: None }` delivered to the sink or a later attach). The tab stays, exited, reading "Stopped by you", with Continue. Offered on agent tabs GitWand launched (`tab.type` is an agent) and on run tabs (routed to `run_stop`, unchanged). Not in a shell tab where an agent was typed by hand: it would take the shell; Close stays the way. Processes the agent started in sessions of their own survive, as when a terminal is closed today.

**D4 — No confirmation when the conversation can be continued.** Stop asks nothing when a conversation id is held: Continue undoes it. With no id, a confirmation (`useConfirmDialog`) says GitWand will not be able to continue this conversation (proposed here; see Decisions for the maintainer, 2).

**D5 — The conversation id has one source per agent.** New `TerminalTab.conversationId: string | null`, saved in `SavedTab`.

| Agent | Source of the id | Continue |
|---|---|---|
| Claude Code | the hook body's `session_id`, added to `AgentHookEvent` as `agentSessionId`; the last event wins, so `/clear` and `/resume` inside the session are followed | `claude --resume <id>` |
| Vibe | GitWand names it at launch: `--session-id <uuid>` (what Vibe runs do, `vibe_run_args`) | `vibe --resume <id>` |
| OpenCode | GitWand names it at launch with `--session <id>` ("or to create if it does not exist"), if a client-made id is accepted: spike. Else none | `opencode --session <id>` |
| Codex | none known: no flag names a session. Spike: its exit message or session files | `codex resume <id>`; with no id, see D7 |
| Antigravity | none known | `agy --conversation <id>`; with no id, see D7 |

Flags checked against `--help` of the installed CLIs: claude 2.1.354 (`-r, --resume [value]`, `--session-id <uuid>`), codex-cli 0.177.4 (`codex resume [SESSION_ID]`, `--last`, `--all` "disables cwd filtering"), vibe 3.2.4, opencode 2.4.4, agy. Claude is not launched with `--session-id`: it would be a second source, stale after `/clear`. A Claude tab without hooks (a shell tab, hooks not installed) has no id. Every id is validated (`check_agent_session_id`) before it is stored or used.

**Owners (editor's call; session-control, agent-catalogue and session-attribution each described part of this).** Static facts in the table above (the argv form that continues by id, the one for "the most recent", the launch flag that names a session) are fields of the catalogue entry (`resume`, agent-catalogue D1); `agent_args` builds argv from them and holds no flag name of its own. The conversation id, a runtime value, is owned here (`TerminalTab.conversationId` and D6's record): no other spec stores one, and `2026-12-22-v4-session-attribution-design.md` keys its ledger by the PTY session id, not by this id. The hook's `session_id` reaches the front as `AgentHookEvent.agentSessionId`, added together with `model` and `contextWindow` in one change to `status_event` (session-attribution slice A, D1): slice 2 here consumes the field and does not touch the struct.

**D6 — A durable session record.** `workspace/sessionRecords.ts`, `localStorage` `gitwand-agent-sessions` `{v:1, entries}`: `id`, `taskPath`, `agent`, `conversationId`, `title` (the tab's, 80 characters), `startedAt`, `lastSeenAt`, `restoreKey`, `ended: null | { at, how: "stopped" | "exited" | "failed", code }`. Limits and tolerance as `runRecords.ts` (30 days, 100, in memory when storage refuses). Never prompt text, never `transcript_path`. Written when the id is first known or changes, at exit, and on `pagehide`; `sessionStorage` links a PTY id to its record across a reload. **"GitWand closed" is derived, never written**: at launch, a record with `ended: null` whose session is not in `terminal_list` ended with the app (quit, crash, restart alike; a crash writes nothing). `how`: `stopped` is set by GitWand's Stop before the call; `exited` is code 0; `failed` is any other exit.

**D7 — Continue, from the strip or the exited tab; never by itself.** `RunResumeStrip` becomes a strip of both kinds of record (same rules: the selected task, 24 h, 3 rows, Dismiss). A session row says how it ended ("Stopped", "Ended with an error", "GitWand closed") and its age. Continue opens an agent tab in the task through `terminal_open` with a new `conversation` argument (`{ mode: "new" | "resume", id }` or `{ mode: "last" }`); Rust builds the arguments (`agent_args`). From an exited tab, Continue opens the new session in that tab's place. A session that exited 0 (the user quit the agent) is not listed: its tab auto-closes as today and its record is kept only for the restore key. Refusals, each a sentence: the conversation is already open in a live tab (that tab is selected instead); the task is gone (row not drawn); the agent is not installed (the spawn's existing error); the agent exits non-zero within `QUICK_EXIT_MS` (the tab stays with the agent's own output, the record stays). With no id, Codex and Antigravity get a differently worded row, "Continue the most recent Codex conversation in this folder" (`codex resume --last`, `agy --continue`) (proposed here; see Decisions for the maintainer, 3).

**D8 — Silence is a duration, shown where you look.** For a live agent tab in `working`: the time since its last PTY byte, once it passes 5 minutes, as a warning chip in the status bar ("No output for 6 min") and in the row's tooltip. No notification, no feed entry, no action. Not read for `blocked`, `yourTurn`, `idle`, unknown, nor for runs. A reload's replay counts as output now; a tick that comes more than twice its interval late (the machine slept) resets every stamp. The premise, that each agent repaints while it works (a spinner, a timer), is checked per agent in the spike; an agent that does not is left out of the reading (proposed here; see Decisions for the maintainer, 4).

**D9 — Where the actions are.** (a) Status bar, after the agent chip: Interrupt and Stop as icon buttons for the active tab, drawn only for a live agent or run tab; the silence chip. (b) The tab's context menu: Interrupt, Stop, Continue (exited). (c) The task row's "…" menu: "Interrupt the agent", "Stop the agent"; with several live agents in the task they act on all of them and the label carries the count. (d) Palette: both, for the selected task. No inline button on the row (proposed here; see Decisions for the maintainer, 5), no shortcut (Esc in the terminal is the shortcut), no tray entry.

**D10 — Restore points follow the conversation.** `turnCapture` keeps a session's identity by PTY id; a continued conversation would start a new restore session. The record's `restoreKey` carries the key and start time, and the continued tab takes them (its turn count is read from the worktree's latest turn with that key, as the reload path does). After an interrupt the restore pane is usable again (`restoreBusyReason`), which makes "interrupt, then go back to before this turn" work with no new code. The lock needs nothing: it lifts when the last agent tab ends and returns on Continue.

**D11 — Runs.** Stop is `run_stop`, Continue is the existing form. No Interrupt for a run in this spec.

### Shape of the code

- **New, lazy (workspace chunk)**: `workspace/sessionControl.ts` (pure: `canInterrupt`, `canStop`, reasons, exit `how`; the key is read from the catalogue), `workspace/useSessionControl.ts` (interrupt, the stop ladder, continue), `workspace/sessionRecords.ts`, `workspace/silence.ts` (pure) and `useSilence.ts`.
- **Changed**: `RunResumeStrip.vue` (rows of both kinds), `SessionStatusBar.vue` and `sessionChrome.ts` (`StatusChips`), `TaskRow.vue` (two menu items, two emits), `workspacePalette.ts`, `WorkspaceBody.vue` (wiring), `TerminalSurface.vue` (extra menu items through an optional prop the classic interface does not pass), `utils/agentStatus.ts` (`AgentHookEvent.agentSessionId`), `utils/terminalTabRecord.ts`, `useTerminalSessions.ts` (the field, `OpenTabOptions.conversation`, a per-tab output listener; it is in the main chunk, so nothing else goes there), `utils/backend.ts`.
- **Rust**: `terminal_stop(id) -> Result<(), String>` (a PTY only; shares its body with `stop_session`); `terminal_open(…, conversation: Option<TerminalConversation>)`; `agent_args` extended per agent and mode, from the catalogue's `resume` fields; `status_event` reads `session_id` (validated, else `None`): that last change is made by session-attribution slice A (see D5). `terminal_open` is changed by four other specs of the same day: `agent` becomes a catalogue id (agent-catalogue D7), `guardTask` is added (`2026-12-22-v4-task-guardrails-design.md` D5), the environment is derived from `cwd` (`2026-12-22-v4-task-environment-design.md` D3) and `cwd` becomes a `RepoDir` (`2026-12-22-v4-ipc-scoping-removals-design.md` D7). `TerminalEvent::Exit` also gains `reason` in task-environment D5 (a teardown stopped at its limit); Stop keeps `how` in its record, because a reload can miss the event.
- **Dev-server**: `POST /api/terminal-stop`; `conv` / `convId` on `/api/terminal-open`; the same field in `dev-agent-hooks.mjs`. `/api/terminal-open` runs only `claude` and `codex` as agents today (`program = agent === "claude" || agent === "codex" ? agent : shell`): making it launch every built-in agent is agent-catalogue slice 1 (D7), which owns that change; slice 2 here depends on it, or the Continue of Vibe and OpenCode is not testable in `dev:web`. Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route.
- **Registry and map**: `terminal_stop: { route: "/api/terminal-stop" }` in `commandRegistry.ts`; new files and the command in `map/domains.mjs` (terminal domain).
- **Parity** (`parity-probe terminal`): `agent-args` (agent × mode → argv, pure) and a `stop` round trip (spawn, stop, listed not alive, exit code null, record kept), next to `reattach`.

## Failure and edge cases

- **Interrupt ignored** (agent stuck): the 5 s line, then Stop. **Stop while the interrupt wait runs** and the tab exits by itself: the wait ends, no second call.
- **Stop during a reload**: the exit waits in the record; the tab comes back exited (existing path), and `how` is read from the record written before the call.
- **Stopped tab, then the page reloads twice**: an ended session leaves Rust's list once attached (known limit of the reattach slice); the strip still offers Continue.
- **Two tabs, one conversation**: refused (D7). **`/clear` in Claude**: the id changes with the next hook; the old conversation is no longer offered.
- **Hooks absent or late**: no id until an event arrives; Stop before that asks (D4).
- **`localStorage` lost or refused**: no Continue after a restart; nothing else changes.
- **Worktree removed, or its path reused by another task**: records match `taskPath` and are dropped with a task that is archived.
- **A crash mid-turn**: the agent's transcript ends on a tool call without result; what Continue does with it is the agent's (to note per agent in QA).
- **Bots**: a stopped session is not a live one, so a Bot may start in that task afterwards. That is the existing gate, unchanged.

## What differs

- **Claude Code**: exact id from hooks; no `Stop` hook after an interrupt, the title clears `working`. **Codex**: OSC 7501 status; id source open. **OpenCode**: id by launch flag if accepted. **Vibe**: id by launch flag. **Antigravity**: Stop only, plus D7's fallback.
- **macOS / Linux**: the SIGHUP then SIGKILL ladder. **Windows**: no hang-up signal; `terminal_stop` terminates the Job Object, so the interrupt step is the only graceful part (closing the pseudo-console first: to verify). The interrupt byte goes through ConPTY as typed input.

## Constraints

All new code lazy; strings in the 5 workspace dictionaries (`control.*`, `strip.*`); icon buttons square, not pills; the classic interface unchanged; no placeholder (a control that cannot apply to this tab kind is not drawn); ids validated before argv, arguments passed as an array; budgets raised to the measured figures and reported.

## Slices

0. **Spike** (run by the maintainer: it starts real agents): the interrupt key of Codex, OpenCode, Vibe; whether each repaints while working; OpenCode with a client-made `--session` id; where Codex's id can be read; what each does on resume after a kill mid-turn; Windows pseudo-console close.
1. **Interrupt and Stop**: `terminal_stop`, the status bar, the menus, the palette. If it lands before agent-catalogue slice 1, the key lives in `sessionControl.ts` for Claude Code only and moves to the entry with that slice. `SessionStatusBar.vue` and `TaskRow.vue` are also edited by session-attribution, task-environment, task-guardrails and sidebar-pr-ci: not in parallel worktrees.
2. **Ids, records, Continue**: D5–D7, D10. Needs agent-catalogue slice 1 (the `resume` fields, every agent launched in `dev:web`) and session-attribution slice A (`agentSessionId`).
3. **Silence**: D8.

## Left to the builder

The icon glyphs and the chip's wording; whether the strip is one component or two sharing rows; the output listener's shape in `useTerminalSessions`; the tick interval of the silence reading; the exited tab's Continue placement (overlay or status bar).

## Tests

- Unit: the key table and `canInterrupt` / `canStop` per tab kind and status; the stop ladder with fake timers (interrupt sent once, wait cut by an exit, `how` written first); records (tolerant reader, limits, derived "GitWand closed", id change); strip rules; silence (threshold, replay, late tick); `agent_args` per agent and mode; an invalid id refused.
- Rust: `terminal_stop` keeps the record and delivers `Exit { code: None }`, refuses a pipe session, kills a grandchild; `status_event` with and without a valid `session_id`.
- Dev-server and parity as above. Real processes, no mock of the registry.

## QA owed

- **`dev:web`**: Interrupt a working Claude and Codex (status leaves `working`, sent once); Interrupt disabled with its reason when idle and when blocked; Stop while working and while idle (tab "Stopped by you", lock gone from `git worktree list`); Stop with no id asks; Continue from the tab and from the strip (conversation redrawn, restore points under the same session); kill the dev-server, restart: the strip says "GitWand closed"; `kill -9` the agent: "Ended with an error" and Continue; the same conversation twice is refused; row menu with two agents; palette; silence chip with a paused fake agent; reload at each step; both themes.
- **Tauri (packaged)**: the same on macOS; quit and relaunch; a forced quit; Windows (Job Object stop, `claude.cmd`, ConPTY interrupt); Linux.

## Decisions for the maintainer

1. **What "pause" means.** Recommended: Interrupt the turn (D1), under the pause glyph. Otherwise: a real suspend exists only on macOS and Linux and breaks the turn it pauses (approach A); or no pause control at all, only Stop.
2. **Stop without confirmation when it can be continued** (D4). Recommended. Otherwise every Stop asks: one more click, and the same dialog whether or not anything is at risk.
3. **"Most recent conversation in this folder" for Codex and Antigravity** (D7). Recommended, worded as such, until the spike finds an exact id. Otherwise those agents have Stop and no Continue.
4. **Silence: 5 minutes, shown only** (D8). Recommended. Otherwise it also notifies, which will fire on long builds if an agent does not repaint.
5. **Row actions in the "…" menu only** (D9). Recommended: a mis-click on a dense row costs a turn. Otherwise a Stop icon on hover of a working row.
6. **After a restart, the strip, not reopened tabs** (D7). Recommended: nothing starts without a click. Otherwise GitWand reopens the agent tabs it had, each starting a process at launch.
7. **The daemon stays out.** This spec assumes the reattach spec's separate decision is still open; if the daemon is wanted now, slice 2 changes (reattach replaces Continue for a GitWand restart) and slices 1 and 3 do not.
