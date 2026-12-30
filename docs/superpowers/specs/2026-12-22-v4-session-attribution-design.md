# v4 — which session wrote what, facts about the agent, and the notification click

- **Date**: 2026-12-22
- **Branch**: `v4` (read at fa48edbe)
- **Status**: slice A built on 2026-12-30 with session-control slice 1 (without `contextWindow`, which nothing reads yet); B and C are drafts, after 4.0 by the maintainer's decision of 2026-12-28
- **Roadmap lines** (`ROADMAP.md`, "v4.0.0 — The workspace"):
  - "Follow-ups of this design pass": "Model and context % in the terminal status bar: no source today (hooks or OSC 7501)" and "The 'written by <agent> in this session' attribution in Files mode";
  - "Three modes for a task": Files "shows which session wrote a change" _(done … except which session wrote a change)_;
  - "Notification centre … Left: a click on an OS notification selecting its task, and the feed in the classic interface".

These are three independent pieces. They are specified here as **three slices** (A, B, C below) that share only one file (`agent_hooks.rs`, A and B). Recommended order: A, then B, C at any time.

**`agent_hooks.rs` has three writers among the specs of this day (owners are the editor's call).** Slice A here makes the one change to `AgentHookEvent` and `status_event`: it adds `model`, `contextWindow` and `agentSessionId` (the hook's own `session_id`, which `2026-12-22-v4-session-control-design.md` D5 consumes and no longer adds itself), with the fixtures and the `dev-agent-hooks.mjs` mirror. Slice B1 turns `body_limit` into one table of event → limit (D8); `2026-12-22-v4-task-guardrails-design.md` adds its row there (a guarded `PreToolUse`), routes `PreToolUse` to its evaluator and asks it in `permission_request`. Those slices are done one after the other, not in parallel worktrees. Static per-agent facts are not here: they are fields of `2026-12-22-v4-agent-catalogue-design.md` D1.

## Why

Files mode shows what a task changed, not who changed it. With two agents on a task, or an agent and the user, the reviewer has no way to tell which file an agent produced and whether it is still as the agent left it. The status bar under the terminal names the agent and nothing else, while the agent itself reports its model on every hook. And an OS notification says "Claude Code needs an answer" but a click on it only brings the app forward: the user then looks for the task by hand.

## Goals

1. **A — facts in the status bar**: the model of the active tab's agent, when the agent reported it. Context use only from a source that gives both numbers (see D4 and the decisions).
2. **B — attribution in Files mode**: for a changed file, the sessions that are *known* to have written it, when, and whether the file is still as the last one left it. Every sentence shown is backed by an event GitWand received or a content hash it compared.
3. **C — notification click**: a click on a GitWand OS notification brings the window forward and goes where a click on the same entry of the Activity panel goes.
4. Nothing shown when nothing is known: no chip, no strip, no badge.

## Non-goals

- Per-hunk attribution, and per-hunk commits for parallel agents (ROADMAP, "Per-hunk commit attribution for parallel agents", v4.2): noted as the follow-up that B's ledger makes possible, not designed here.
- "Undo this change" in the strip (drawn in the visual-language spec, `2026-12-14-v4-workspace-visual-language-design.md` l. 218): it needs a per-file restore from a snapshot, which does not exist (`restore_snapshot_inner` restores a whole worktree). The strip links to the restore pane instead.
- Stop / pause / resume, the agent catalogue, hooks for Codex / OpenCode / Vibe (other specs). B and A define the seam those hooks will feed.
- Attribution surviving an app restart (see decision 2).
- Cost, rate limits, effort level in the status bar.
- The activity feed in the classic interface (decision 6: recommended not to build it).

## Anti-goals

- **No inference.** Never "written by" from timing (a file changed while an agent was working), from the watcher, from `Co-Authored-By`, from blame, or from "it is the only agent of the task". Never "written by you".
- **No exclusivity claim.** Never "only Claude Code wrote this file": events can be missed (a `sed` in a Bash call, a body too large, a session started outside GitWand).
- No model name table in GitWand: the chip shows the id the agent sent.
- No replacement or wrapping of the user's Claude Code `statusLine`.
- No transcript content read, kept, logged or sent. No telemetry of paths, models or token counts.
- No guess about which notification was clicked from "the window got focus soon after".

## What exists and is reused (checked in the code)

- **Hook endpoint** — `src-tauri/src/commands/agent_hooks.rs`: `HOOK_EVENTS` already lists `PostToolUse` and `PostToolUseFailure`; `handle()` parses the JSON body, `tool_call()` extracts `(tool_name, tool_input)` for the permission hub, `status_event()` builds `AgentHookEvent { session_id, event, tool_name, notification_type, message }` for the front. `claude_hooks.rs` `gitwand_group()` sends `PostToolUse` with matcher `*`: **no change to the installed or per-launch hooks is needed** for A or B.
- **Body limit** — `body_limit()`: 64 KiB (`MAX_BODY`), 1 MiB (`PERMISSION_MAX_BODY`) only for `PermissionRequest` and for a post-tool event while a request is held. A `Write` carries the whole file in `tool_input.content`: above 64 KiB the body is refused today (`Rejected { event: Some(..) }`, the status still flows from the headers). B must widen it.
- **Dev mirror** — `dev-agent-hooks.mjs` (`createDevHookHandler`, `isPostTool`, the same limits), `dev-server.mjs` `POST /hook` and `GET /api/agent-hook-events`.
- **Session identity** — a PTY or pipe session id from the terminal registry, unique within an app run (`turnCapture.ts` header). `turnCapture.ts` keeps a per-tab key, agent and turn count, stored on each `agent-turn` snapshot (`SnapshotSession { key, pty_session, agent, started_at_ms, turn }`, `git/snapshot.rs`). Run tabs (`type === "run"`) get no restore point: `agentOf()` returns null for them.
- **Runs** — `runState.ts`: `RunStep { kind: "file", path, rel, change }` (rel null: outside the task), `RunState.model`, `sessionId`, `lastUsage`. Readers: `runReaders/claude.ts` (`changedFile(o.tool_use_result)`, model from the init line), `codex.ts`, `opencode.ts`, `vibe.ts` (`fileChange` items; `model: null` in all three).
- **Files mode** — `useTaskChanges.ts` (`useWatchedLoad`), `backend-task-changes.ts` (`TaskChangedFile`), `ChangesList.vue`, `FilesMode.vue`.
- **Status bar** — `sessionChrome.ts` `statusChips()` → `StatusChips { agent, restorePoints }`, drawn by `SessionStatusBar.vue` ("Only known parts get a chip (no model, context, pause or stop)"), mounted twice in `WorkspaceBody.vue`.
- **Notifications** — `composables/useOsNotification.ts` `osNotify(title, body)` calls `plugin:notification|notify`; three callers: `usePrActivityNotifications.ts:95` (classic), `WorkspaceBody.vue` PR sink `echo` and `useAgentAttention` `notify`. `activityFeed.ts` `record(e): FeedEntry` returns the entry with its id; `feedNavigation.ts` `createGoToEntry` is the Activity panel's click.
- **Notification crates, read in `~/.cargo/registry`** — `tauri-plugin-notification` 2.4.0 `src/desktop.rs`: `show()` builds a `notify_rust::Notification`, then `tauri::async_runtime::spawn(async move { let _ = notification.show(); })` and drops the handle: no click reaches the app. `Cargo.lock` already pins `notify-rust` 4.18.0, whose changelog (2026-06-16) adds "common wait_for_response on all platforms", "Windows notification handles" and "wait_for_actions and on_close using mac-notification-sys"; `NotificationResponse::Default` is "the D-Bus `default` action key, Apple's default action, and a body-click on Windows" (`src/response.rs`).

## External facts (source for each)

- **Claude Code hooks** (https://code.claude.com/docs/en/hooks, read 2026-12-22; installed `claude` 2.1.354):
  - `PostToolUse` input: `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `duration_ms`; `Write`: `tool_input.file_path` (absolute) and `content`, example `tool_response { filePath, type: "create" }`; `Edit`: `file_path`, `old_string`, `new_string`, `replace_all`. `NotebookEdit` / `MultiEdit` inputs and `Edit`'s `tool_response`: not read in the docs, **to verify in a spike**.
  - Common fields: `model` ("ID of the model in use, such as `claude-opus-4-8` … Inside a subagent, the subagent's model. Present for events such as PreToolUse, PostToolUse, PermissionRequest, Stop, and SubagentStop on Claude Code v2.1.345 or later"), `context_window` (only `context_window_size`, same events and version), `transcript_path`, `cwd`, `agent_id` / `agent_type` inside a subagent. `SessionStart` has `model`, which "can be omitted, for example after `/clear`".
  - Nothing in a hook says how many tokens are in the context.
- **Claude Code status line** (https://code.claude.com/docs/en/statusline): the only documented source of `context_window.used_percentage`, which is relative to the auto-compact window, not to the model's window. It is one setting (`statusLine`), the user's.
- **Claude Code transcript** (keys read on one local file of 2.1.354, no content printed): assistant lines have `isSidechain`, `message.model`, `message.usage.{input_tokens, cache_creation_input_tokens, cache_read_input_tokens}`. The format is not a documented interface.
- **Codex** (`codex-cli` 0.177.4 installed; https://learn.chatgpt.com/docs/hooks): hooks exist (`PostToolUse` covers `apply_patch`, matched as `apply_patch`, `Edit` or `Write`; common fields `session_id`, `transcript_path`, `cwd`, `model`; `PostModelRequest.token_usage`), but "non-managed hooks must be reviewed and trusted" with `/hooks`. GitWand installs none today.
- **Vibe** 3.2.4 (`vibe --help`): `--session-id <UUID>` and `--output-dir` exist; nothing reports a model or a write to the terminal. **OpenCode**: `--version` could not run in the sandbox; nothing checked beyond the run readers.
- **OSC 7501**: its fields (`state`, `kind`, `id`, `app`, `msg`, `title`, `progress`, per ROADMAP's sixth slice) carry no model, no tokens, no file.

## Approaches considered

**B, attribution**
1. **Tool-event ledger** (recommended). Record each write the agent's own tooling reported (Claude Code `PostToolUse` of a file tool; a run's file step), with the time and a content hash. Show those events, and compare the hash to say "unchanged since". Exact for what it says; silent about changes made through a shell command and about agents with no tool events.
2. **Interval from restore points.** Diff the snapshot before turn N with the next one. Works for every agent and catches shell-made changes, and persists (snapshots are git refs). But it proves "changed between two instants", not who: the user and other sessions write in the same interval, and no snapshot is taken when a turn ends. It can only ever be worded "changed during turn N". Kept as an optional later slice (B3), never merged with 1 under one wording.
3. **Content matching** (find `new_string` in the diff's added lines, or blame against snapshots). A heuristic: rejected by the anti-goals.

**A, context use**
1. **Model only, from hooks** (recommended for the slice): documented, no new read.
2. **Tokens from the transcript's tail + `context_window_size` from hooks**: both numbers come from the agent, but the transcript format is undocumented and the file holds the conversation. Possible behind decision 4.
3. **A status line GitWand installs**: the only documented percentage, but it replaces the user's own. Rejected.

**C, click**
1. **Our own command over `notify-rust`** (recommended): the crate the plugin already uses, at the locked version, keeping the handle and waiting for the response.
2. Wait for the Tauri plugin to expose clicks on desktop: no date. 3. Infer from window focus: rejected.

## Design

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

### Slice A — model in the status bar

- **D1. The fact and its source.** `AgentHookEvent` gains `model: Option<String>` (the hook's `model`, cut at `MAX_FIELD_CHARS`) and `context_window: Option<u64>` (`context_window.context_window_size`), read in `status_event()`. Both are dropped when the body has `agent_id` (a subagent's model is not the tab's). The same change adds `agent_session_id: Option<String>` (the body's `session_id`, kept only if `check_agent_session_id` accepts it) for session-control; whether a subagent's events carry the parent's id is in that spec's spike. Mirrored in `dev-agent-hooks.mjs` and in `AgentHookEvent` of `utils/agentStatus.ts`.
- **D2. Where it lives.** A new lazy module `workspace/agentFacts.ts`: `WeakMap<TerminalTab, { model, contextWindow, at }>` behind a version ref, fed by `onAgentHook` (not on `TerminalTab`, which is in the main chunk, as `useAgentStatus.ts` does for its own maps). A fact is cleared when the tab's agent changes or the tab exits. A `SessionStart` without `model` clears nothing (the docs allow the omission); the next tool event corrects a model changed with `/model`.
- **D3. What is shown.** `StatusChips.agent` gains `model: string | null`. The chip shows the id as sent (`claude-opus-4-8[1m]`), mono, truncated by CSS with the full id in the tooltip; no chip without a value. For a run tab the value is `RunState.model` (Claude Code only today). Replayed events after a reload feed the map like live ones (the value is a fact about the session, not a transition).
- **D4. Context use is not in slice A.** No source gives the numerator without decision 4. If decided yes: Rust reads the tail (at most 256 KiB) of `transcript_path` when a `Stop` or `PostToolUse` arrives, at most once per 5 s per session; the path must canonicalise under `real_config_dir()/projects` and end in `.jsonl`; only the last line with `type == "assistant"` and `isSidechain == false` is parsed, and only its three usage numbers leave the function, as `AgentHookEvent.context_tokens`. Any miss (file, shape, version below 2.1.345) gives no chip. The chip reads "42 %" of `context_window_size`, tooltip "84k of 200k tokens. Claude Code compacts before the window is full", because Claude Code's own percentage uses another denominator.

### Slice B — which session wrote a file

- **D5. What counts as proof.** One kind of fact: *a write event*, `{ session, agent, path, atMs, tool, whole, contentId }`.
  - Interactive Claude Code: a `PostToolUse` (not `PostToolUseFailure`) whose `tool_name` is `Write`, `Edit`, `MultiEdit` or `NotebookEdit` and whose `tool_input.file_path` (or `notebook_path`, to verify) is an absolute path. Subagent events count: the session did write.
  - A background run of any of the four agents: a `file` step read live from its stream (`RunItem` `toolResult.file` or `fileChange`).
  - Nothing else is a write event. A `Bash` call is not, whatever its command. The watcher, restore points and commits are not.
- **D6. The content hash.** `contentId` is the SHA-256 of the file's bytes, never a git blob id (no filters, no index). For `Write`, it is the hash of `tool_input.content` and `whole = true`: the proof is exact. For the other tools and for runs it is the hash of the file on disk when the event arrives, `whole = false`. Files above 8 MiB, deleted or unreadable: `contentId = null`. Residual, stated: for a non-`Write` event, a change by something else between the tool ending and the event arriving (milliseconds for a hook, the stream's delay for a run) is hashed as the agent's (decision 3).
- **D7. The ledger.** `commands/session_writes.rs`: a process-wide registry, in memory, for the app run. Per worktree-independent absolute canonical path: the last event of each session plus that session's count and first time. Caps: 5,000 paths and 16 sessions per path; the oldest path goes first. Fed from `agent_hooks::handle()` after the 204 is written (the hook's `curl` is never delayed by the hash), and by `session_write_note` for runs. It is fed whichever interface is on screen: the hook endpoint is Rust.
- **D8. The body limit.** `body_limit()` returns 1 MiB for every `PostToolUse`. A larger body keeps today's path (status from the headers, no write event). Nothing is shown about an event that was not read; this is why no exclusivity claim exists.
- **D9. Paths.** The hook's `file_path` is input from a local process holding the nonce: it is canonicalised (parent directory when the file is gone), must be absolute, and is only ever used as a key and as a file to hash, read-only, with the size cap. `session_writes(cwd)` validates `cwd` with `safe_repo_path` and returns the events whose path is under it, as repo-relative paths. A session of task A that wrote into task B's worktree therefore shows in task B.
- **D10. What Files mode shows.** For the selected file, a strip under the diff header, only when the ledger has an event for it:
  - one session, last event `whole`, current hash equal: "**Written by Claude Code** in this session · 4 min ago" (the roadmap's sentence, and here it is exact: the file is byte for byte what the agent wrote);
  - otherwise one line per session, newest first, at most 3 then "and N more": "Claude Code edited this file · 10:32" (`wrote` for a `Write`), then one state: "Unchanged since" when the current hash equals the newest event's `contentId`, "Changed since" when it differs, nothing when either hash is unknown.
  - "in this session" links to the session's tab (Session mode, that tab) while it is open; for a closed tab the words are "in a session that has ended"; for a run, the run's title and the same link. A "Restore points" link opens the restore pane (as the status bar chip does) when the task has any.
  - Two sessions on one file are both named, in time order, with no statement about which lines are whose. The user is never named: a hand edit after the agent shows as "Changed since".
  - In the list (`ChangesList.vue`), a row whose file has events carries the agents' icons (`AgentIcon`, at most 2, then "+n"), with the strip's first line as the tooltip. No icon is not a statement.
- **D11. Refresh.** `useSessionWrites(path)` rides `useWatchedLoad` with Files mode's watcher (a write event always comes with a worktree change), plus a `session-write` Tauri event for the case where the watcher is gated. The current hash is computed for the selected file only (`session_writes(cwd, path)` returns `currentId`), never for the whole list.
- **D12. Renames, restores, commits.** Events are keyed by path: a file renamed after the write loses its strip (left out, not guessed through `oldPath`). Going back to a restore point changes the bytes: "Changed since". A commit changes nothing: the ledger does not look at git.

### Slice C — a click on an OS notification

- **D13. The command.** `os_notify(title, body, token: Option<String>)` in `commands/os_notify.rs`, with `notify-rust = "4.18"` as a direct dependency (already locked at that version by the plugin; no new crate). It sets the same app identity the plugin sets (`set_application` on macOS, `app_id` on Windows when installed). Without a token it shows and returns, as today. With one, a thread keeps the handle and calls `wait_for_response`; on `NotificationResponse::Default` it shows, unminimises and focuses the main window and emits `os-notification-click { token }`. At most 16 waits; beyond, the notification is shown without a wait. The plugin stays for the permission commands.
- **D14. The token is the feed entry's id.** `osNotify(title, body, entryId?)`; the two workspace callers pass the id `feed.record()` returned (the echo is already "one sink, the OS notification as its echo"). The classic caller passes none: its click keeps bringing the app forward only. `WorkspaceBody` listens and calls the `createGoToEntry` handler with the entry: read, task selected, Session mode on the agent's tab or Files mode for PR / CI. An entry that is gone or whose task is no longer open: the window comes forward, nothing else.
- **D15. `dev:web`.** The browser fallback sets `notification.onclick` to `window.focus()` and the same handler, so the path is testable without Tauri.

## Shape of the code

| Piece | Files |
|---|---|
| A | `agent_hooks.rs` (`AgentHookEvent`, `status_event`), `dev-agent-hooks.mjs`, `utils/agentStatus.ts`, new `workspace/agentFacts.ts`, `sessionChrome.ts`, `SessionStatusBar.vue`, `WorkspaceBody.vue` |
| B (`ChangesList.vue` is also edited by task-guardrails slice 4, the outside-paths mark: one after the other) | new `commands/session_writes.rs`, `agent_hooks.rs` (`body_limit`, feed), `lib.rs`, `dev-agent-hooks.mjs` + `dev-server.mjs`, new `utils/backend-session-writes.ts`, new `workspace/sessionWrites.ts` (pure: join with tabs, the strip's sentences), `workspace/useSessionWrites.ts`, new `workspace/FileWriters.vue` (the strip; `FATES` entry), `ChangesList.vue`, `FilesMode.vue`, `useRuns.ts` (the note) |
| C | new `commands/os_notify.rs`, `Cargo.toml` (dependency line only), `lib.rs`, `composables/useOsNotification.ts`, `utils/backend-agent.ts` (`onNotificationClick`), `useAgentAttention.ts` (`notify` gets the entry), `prFeedSink.ts` (`echo` gets the entry), `WorkspaceBody.vue` |

Tauri commands, each with its typed wrapper, a `commandRegistry.ts` entry and its `map/domains.mjs` domain:

| Command | Dev-server route | Parity |
|---|---|---|
| `session_writes(cwd, path?)` → `{ files: [{ path, sessions: [{ session, agent, atMs, firstAtMs, count, tool, whole, contentId }] }], currentId? }` | `GET /api/session-writes` | none: process state. Shared JSON fixtures for the extraction (hook body → event) run by both test suites |
| `session_write_note(cwd, session, agent, path, change)` | `POST /api/session-write-note` | none |
| `os_notify(title, body, token?)` | none: `dev:web` uses the browser API (reason in the registry) | none |

Events: `session-write { root }` and `os-notification-click { token }`, with their dev streams beside `/api/agent-hook-events`. Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route. Strings: `locales/workspace/<code>.ts`, five languages (`writers.*`, `statusBar.model*`).

## Failure and edge cases

- Hook body over 1 MiB, malformed, or without `file_path`: no event, nothing shown.
- A write outside any open task: kept in the ledger (cap applies), shown nowhere.
- A session started by hand in a shell tab with the hooks installed: its events arrive with its `GITWAND_SESSION`; the agent is Claude Code by construction of the hook. A `claude` run outside GitWand's terminals sends nothing (`hook_command` exits at once): its writes are unknown, hence "Changed since" at most.
- Window reload: the ledger is in Rust and survives; the tab join follows the session re-attach. App restart: the ledger is empty, no strip (decision 2).
- Run lines replayed after a reload or an adoption must not be noted again: `session_write_note` is called only for lines read live. If `useRuns` cannot tell, it does not note.
- A failed `session_writes` read: the last good value stays (`useWatchedLoad`), then no strip; never an empty "nobody wrote this".
- Model id with control characters or over 200 characters: cut and shown through `showControls`-style escaping, as other agent text.
- Click on a notification after its wait ended, or beyond the 16 waits: the OS brings the app forward, no selection.

## What differs by agent and by OS

| | Model chip | Write events | Notes |
|---|---|---|---|
| Claude Code, interactive | hooks, ≥ 2.1.345; older: no chip | hooks (`Write`, `Edit`, …) | a file changed through `Bash` is never attributed |
| Claude Code, run | `RunState.model` | stream file steps | |
| Codex, OpenCode, Vibe, run | none (readers give `model: null`) | stream file steps | |
| Codex, OpenCode, Vibe, interactive | none | none | arrives with their hooks (other spec); Codex's documented hook fields fit D1 and D5 unchanged |

- **Windows**: paths compared case-insensitively after canonicalisation (`samePath` on the front); the hook command and its transport are unchanged, so whatever limits Claude Code hooks have on Windows today apply. `app_id` is set only for the installed app (plugin's rule, kept): the click is testable on an installed build only. Whether a toast clicked later from the Action Center still calls `on_activated`: **to verify in a spike**.
- **macOS**: `notify-rust`'s default backend is `NSUserNotificationCenter` ("deprecated on macOS 14+, but still works"; its wait "requires the main run loop to be running", which a Tauri app has). The wait blocks its thread until the user acts; whether it returns when a banner slides into Notification Center unanswered is **to verify in a spike**, and decides the cap of D13. In `tauri dev` the plugin posts as `com.apple.Terminal`: QA on a packaged build only.
- **Linux**: the click is the D-Bus `default` action; servers without the `actions` capability show no click. Under Wayland the compositor may refuse to raise the window (focus-stealing prevention): the task is still selected. **To verify in a spike** on GNOME and KDE. No tray on Linux, so this is the only path from a notification to its task there.

## Constraints

- All new front code is in the workspace chunk. `useOsNotification.ts` is imported from the main chunk: its change is one optional argument and one branch; the listener lives in `backend-agent.ts`. Budgets raised to the measured figure and reported.
- No new Tauri capability: `os_notify` is our command, not the plugin's.
- Never log a path, a model or a token count at info level; never in telemetry.
- The hook answer (204) is written before any hashing or transcript read.
- Workspace buttons and chips keep the existing chip classes (not pill-shaped); the strip is text with links, not a banner.

## Proposed slices

1. **A** — model chip (D1–D3). The smallest of the three.
2. **B1** — ledger from Claude Code hooks, the strip and the row icons (D5–D12 without runs). **B2** — runs feed the ledger (`session_write_note`).
3. **C** — spike on the three OS first (packaged builds), then D13–D15.
4. Optional, each behind a decision: context use (D4); **B3** "changed during turn N" from restore points, which needs a capture at the end of a turn and a snapshot-to-snapshot compare (`compare_against` only compares with the live tree) and its own wording, never "written by".

## Left to the builder

- The SHA-256 crate: reuse one already in `Cargo.lock`.
- `NotebookEdit` / `MultiEdit` field names, from a fixture captured on the installed `claude`.
- Whether the row icons need the full `session_writes(cwd)` on every watcher event or a count-only variant, measured on a 5,000-file task.
- The exact time wording ("4 min ago" versus a clock time) following the Activity panel's helpers.
- How `useRuns` distinguishes a live line from a replayed one.

## Tests

- Rust: hook body → write event (Write with content, Edit, failure event ignored, subagent, relative path refused, 1 MiB boundary, body over the limit still gives the status); hash of `content` equals hash of the file written; ledger caps; `session_writes` prefix filter with a real temp repo and a symlinked path; `status_event` model and window, dropped with `agent_id`.
- Node mirror: the same fixtures through `createDevHookHandler`.
- Front (pure): `sessionWrites.ts` sentences for one `whole` unchanged session, edited + unchanged, changed since, two sessions, closed tab, run, unknown hash; `statusChips` with and without a model; `agentFacts` cleared on agent change; click handler with a live entry, a gone entry, a gone task.
- `commandRegistry.test.ts` and `appMap.test.ts` cover the new commands and files.

## QA owed

- **`dev:web`**: a real Claude Code tab writes a new file (strip "Written by"), edits it (two lines of history, "Unchanged since"), the user edits it by hand ("Changed since"); a second agent tab edits the same file (both named); a 200 KiB `Write`; a file changed by `sed` in Bash (no strip); a run's file step; the model chip appearing on the first tool call and following `/model`; a browser notification clicked with the task not selected.
- **Tauri, packaged**: the same strip checks once; the click on macOS (banner, then from Notification Center), on Windows installed (toast, then Action Center), on Linux (GNOME, KDE); a reload between the write and the read; the classic interface's PR notification still only brings the app forward.

## Decisions for the maintainer

1. **Wording when the proof is partial.** Recommended: "Written by <agent>" only for a file that is byte for byte the agent's `Write`; otherwise "<agent> edited this file" plus "Unchanged since" / "Changed since". If you prefer "Written by" for every file an agent touched, the strip is simpler but says more than GitWand knows as soon as anyone else edited the file.
2. **Attribution after an app restart.** Recommended: none in this slice (the ledger lives for the app run; sessions do not survive a restart either). The other answer persists the ledger in `$GIT_COMMON_DIR/gitwand/` beside `tasks.json`: yesterday's work keeps its strip, at the cost of a file to bound, migrate and clean with the worktree.
3. **The observation window of D6.** Recommended: accept it and keep "Unchanged since" (a concurrent write in the milliseconds between a tool ending and its hook is the only way to be wrong). The other answer drops the state line for everything but `Write`, and the strip then cannot tell an untouched agent file from one edited afterwards.
4. **Context use for interactive Claude Code (privacy).** Recommended: not now; ship the model chip, and revisit when a hook carries the token count. Saying yes means GitWand opens the session transcript (the conversation) to read three numbers from its last line, on an undocumented format, and shows a percentage that differs from Claude Code's own; D4 bounds that read.
5. **Changes made through shell commands and by agents without hooks.** Recommended: leave them unattributed in 4.0 and say so in the Help pane. The other answer is slice B3, a second, weaker sentence ("changed during turn 3 of Codex") and twice the snapshots.
6. **The feed in the classic interface.** Recommended: drop it from v4.0. The classic interface has no tasks (feed entries are keyed by task), no agent attention (`useAgentAttention` is mounted by `WorkspaceBody` only) and keeps Today; building it means a bell and a panel in an interface the workspace replaces. If you want it, the smallest form is PR / CI entries only, keyed by repository, opened from a bell in the classic header that loads `ActivityPanel` lazily.
7. **Order.** Recommended A, B1, B2, then C after its spike. C can go first if the Linux path (no tray) matters more.
