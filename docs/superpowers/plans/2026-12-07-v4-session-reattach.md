# v4 Terminal sessions survive a window reload — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a reload of the window, every terminal tab comes back in its place (same session, recent output, live stream, agent status, permission cards, worktree lock); a session that ended meanwhile comes back exited; a session no tab claims is shown and can be closed; same in `dev:web`; a Reload Window entry in the workspace.

**Architecture:** Rust keeps each PTY's output in a per-session `SessionOutput` (1 MiB replay buffer + a swappable sink + exit state) in a registry that outlives the page. `PageLoadEvent::Started` drops every sink (`detach_all`); the new page lists sessions (`terminal_list`) and re-attaches (`terminal_attach`), which sends the buffer as one `replay` event, then live output, under one lock. The frontend remembers its tabs in `sessionStorage`; at startup (`main.ts`) a restore pass matches the record with the listed sessions, re-creates the tabs through a new `attachSession` path in the store, and leaves the rest as "unclaimed" for the interface to adopt (by task path / repository path) or show in a sidebar notice. The emulator replays with responses off; replayed status changes are flagged so they never notify. `dev-server.mjs` moves to the same model.

**Tech Stack:** Rust (Tauri 2, portable-pty), TypeScript, Vue 3 `<script setup>`, Vitest, node-pty (dev-server). Commands run from `apps/desktop` in the worktree `/Users/laurent/Projects/GitWand/.worktrees/v4-session-reattach`; paths below are relative to `apps/desktop` unless they start with `docs/`.

**Spec:** `docs/superpowers/specs/2026-12-07-v4-session-reattach-design.md`

## Global Constraints

- **Replay buffer:** the last **1 MiB** (`1 << 20` bytes, UTF-8) of output per session, trimmed on a char boundary. On overflow the oldest text goes, then the cut moves to just after the next `\n` **when there is one in the first 4 KiB (4096 bytes) of what remains**. Same rule, same constants, in Rust and in `dev-server.mjs` (bytes, not UTF-16 units, on both sides).
- **Ended list:** a session that ends with no sink is kept with id, cwd, kind, buffer, exit code: at most **16** entries, each kept **10 minutes** or until attached, whichever comes first (oldest dropped first).
- **Detach:** only `PageLoadEvent::Started` on the `main` webview calls `terminal::detach_all()`. `WindowEvent::Destroyed` keeps calling `terminal_close_all()`, unchanged. A failed send drops the sink; it never stops the reader. With no sink the reader keeps reading (the program never blocks).
- **Kinds:** `"shell"`, the agent name (`claude`, `codex`, `opencode`, `antigravity`), or `"command"` (run-hook sessions). An unknown agent name falls back to a shell: kind `"shell"`.
- **Commands:** `terminal_list() -> Vec<TerminalSessionInfo>` (live + ended, id order); `terminal_attach(id, onOutput)` (unknown id → `Err("session not found")`; last page wins); `terminal_close(id)` also removes an ended id; closing an unknown id stays a no-op. Each new command: `generate_handler!`, a `backend.ts` wrapper, a `commandRegistry.ts` entry, the terminal domain in `map/domains.mjs` — all in the same task.
- **Tab record:** `sessionStorage` key **`gitwand-terminal-tabs`**, written whenever tabs change: per scope, in order, `sessionId`, `type`, `title`, `titleManual`, `readOnly`, `cwd`, and the active tab. A tab whose `sessionId` is `-1` is never written. The record is never written before restore has finished.
- **Restore:** once per page, started in `main.ts` before the app mounts; `openTab` awaits it. Claimed = in record and listed; in record but not listed = dropped; listed but not in record = unclaimed.
- **Unclaimed, workspace:** a live one whose cwd is a task's path (`samePath`) becomes a tab of that task (type from kind; `command` → `shell`, read-only; default title). The rest goes to a notice at the top of the task sidebar ("N terminal sessions from before the reload") with Close per row, Close all (one confirm when a live agent is among them), Open in task (when a task of an open repository contains the cwd). The notice goes when its list is empty. **Unclaimed, classic:** adopted into the scope of the open repository whose path contains the cwd; otherwise left running.
- **Replay:** `emu.write(data, { replay: true })` — `respond()` sends nothing; titles and OSC 7501 records still update the tab; changes they cause carry `replay: true` and never raise an OS notification. After the replay the surface resizes and `kickResize`s as after a spawn.
- **Reload Window:** workspace macOS menu **View › Reload Window**, accelerator **`CmdOrCtrl+Shift+R`**, calls `location.reload()` with no confirm and no `disposeAll()`. The classic menu is unchanged. `switchInterface` still calls `disposeAll()` then reloads, unchanged.
- **dev:web:** the SSE close drops the sink and keeps the PTY. New routes `GET /api/terminal-list` and `GET /api/terminal-attach?id=` (SSE). `/api/terminal-close` accepts an ended id. An entry with no sink and no attach for **10 minutes** is killed. `dev:web` still runs only `claude` and `codex` as agents.
- **Workspace strings** only in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read through `tw()` / `twCount()`; never import `utils/workspaceStrings.ts` or those dictionaries from main-chunk code (`useTerminalSessions.ts`, `terminalOutput.ts`, `utils/terminalTabRecord.ts`, `main.ts`, `App.vue` are main chunk).
- **Main chunk budget:** `main_max_kb: 1017` with no margin. Keep main-chunk additions minimal: the restore planner and runner live in the lazy module `composables/terminalRestore.ts`, loaded with a dynamic `import()`. A budget raise is the maintainer's decision: report the measured size, never edit `perf/bundle-check.mjs`.
- **Verification:** `pnpm vitest run <file>`; `pnpm exec vue-tsc --noEmit` (needs `packages/core/dist`: run `pnpm --filter @gitwand/core build` once); `cd src-tauri && cargo fmt && cargo test --lib terminal && cargo clippy --all-targets -- -D warnings`; `pnpm test:parity`; `pnpm build && node perf/bundle-check.mjs`. Note: git commits, `cargo` with network, and the parity/dev-server tests (port binding) may need running outside the sandbox.
- Tests: real PTYs in Rust tests (no mocked PTY layer), the store tests keep their existing `vi.mock("../../utils/backend")` pattern. Node environment unless the file touches the DOM (`// @vitest-environment jsdom`).
- Commit messages: conventional prefix, no attribution line. Comments in English, plain, saying why.
- No version file is edited. Docs (ROADMAP, CHANGELOG) are out of this plan: the maintainer writes them at the end.

## Review Focus

1. **Continuity under the lock** — `detach` then `attach` on a session printing a counter yields every number exactly once, in order; and a session ending while `terminal_attach` runs is either attached live or attached as ended, never "session not found" (Task 1 tests `reattach_has_no_gap_and_no_duplicate`, `exit_and_attach_race_never_loses_the_session`).
2. **Replay never writes to the program** — DA1/DA2/DSR/DECRQM/XTVERSION/OSC 10/11/OSC 7501 `?` inside a replayed chunk produce no `onResponse`; the same bytes in a live chunk still do (Task 4).
3. **The record is never wiped by the new page** — no write before restore finishes; tabs return in order with the right active tab; a reload during restore loses nothing (Task 5 tests).
4. **Parallel Rust tests** — no test calls the global `detach_all()` or fills the global ended list; caps are tested on the pure `prune_ended` (Task 1).
5. **Main chunk weight** — planner/runner lazy; `pnpm build && node perf/bundle-check.mjs` result reported in Task 5 and Task 9.

---

### Task 1: Rust — sessions outlive their page

**Files:**
- Modify: `src-tauri/src/commands/terminal.rs` (`PtyHandle` ~19–36, `sessions()` ~38, `TerminalEvent` ~227, `event_sinks`/`ChunkSink`/`ExitSink` ~233–249, `spawn_session` ~252, reader thread ~383–450, `terminal_open` ~468, `terminal_resize` ~523, `terminal_close` ~548, `close_session_ids` ~574, `terminal_close_all` ~587; tests ~879+)
- Modify: `src-tauri/src/commands/worktree.rs` (`worktree_run_hook` ~83–110)
- Modify (test callers of `spawn_session`): `src-tauri/src/worktree/hooks.rs` (~379, ~542–551), `src-tauri/src/commands/worktree_processes.rs` (~225, ~385, ~425)
- Modify: `src-tauri/src/lib.rs` (`generate_handler!` terminal block ~1442–1445; `.on_page_load` `PageLoadEvent::Started` ~1467–1478)

**Interfaces:**
- Produces (Rust, crate-internal unless marked):
  ```rust
  #[derive(Serialize, Clone, Debug)]
  #[serde(tag = "type", rename_all = "lowercase")]
  pub enum TerminalEvent {
      Chunk { data: String },
      /// The session's buffer, sent once by an attach, before any live chunk.
      Replay { data: String },
      Exit { code: Option<i32> },
  }
  // JSON: {"type":"replay","data":"..."}

  /// One ordered consumer of a session's events; returns false once gone.
  pub(crate) type EventSink = Box<dyn FnMut(TerminalEvent) -> bool + Send>;
  pub(crate) fn spawn_session(spec: SpawnSpec, sink: EventSink) -> Result<u64, String>; // replaces (on_chunk, on_exit)
  pub(crate) fn attach_session(id: u64, sink: EventSink) -> Result<(), String>;      // Err("session not found")
  pub(crate) fn detach(id: u64);
  pub(crate) fn detach_all();
  pub(crate) fn list_sessions() -> Vec<TerminalSessionInfo>;                         // prunes ended first

  #[derive(Serialize, Clone, Debug, PartialEq)]
  #[serde(rename_all = "camelCase")]
  pub struct TerminalSessionInfo {
      pub id: u64, pub cwd: String, pub kind: String, pub alive: bool,
      pub exit_code: Option<i32>, pub cols: u16, pub rows: u16,
  }

  pub(crate) const REPLAY_CAP: usize = 1 << 20;
  pub(crate) const TRIM_LINE_WINDOW: usize = 4096;
  pub(crate) const ENDED_MAX: usize = 16;
  pub(crate) const ENDED_TTL: Duration = Duration::from_secs(600);
  pub(crate) struct ReplayBuffer { /* String */ }
  impl ReplayBuffer { pub(crate) fn push(&mut self, s: &str); pub(crate) fn as_str(&self) -> &str; }
  /// Pure: given ended (id, ended_at) oldest first, the ids to drop at `now`.
  pub(crate) fn prune_ended(ended: &[(u64, Instant)], now: Instant) -> Vec<u64>;

  #[tauri::command] pub(crate) fn terminal_list() -> Vec<TerminalSessionInfo>;
  #[tauri::command] pub(crate) fn terminal_attach(id: u64, on_output: Channel<TerminalEvent>) -> Result<(), String>;
  ```
- Design notes for the builder (shape left open by the spec, constraints are not):
  - A registry of **records** `id → Arc<SessionRecord>` (cwd, kind, last cols/rows, `Mutex<SessionOutput>`) separate from `sessions()` (PTY handles). A record lives from spawn until: its exit is delivered to a sink, it is attached after its exit, it is closed, or it is pruned. `sessions_under`, `close_session_ids` and the worktree code keep reading `sessions()` only.
  - `SessionOutput { buffer: ReplayBuffer, sink: Option<EventSink>, exit: Option<Option<i32>>, ended_at: Option<Instant> }`. The reader, per chunk, under the output lock: `buffer.push`, then `sink` send; a `false` drops the sink.
  - At EOF, the exit transition happens under the output lock while the record is still registered: set `exit`; with a sink, send `Exit` and remove the record; without one (or if the send fails), set `ended_at` and prune. `attach_session` takes the same lock: send `Replay` (when the buffer is not empty), then `Exit` + remove if ended, else install the sink. This is what closes the race in Review Focus 1.
  - `terminal_close` / `close_session_ids` / `terminal_close_all` remove the record first: a session GitWand closed never enters the ended list; a sink it still had gets `Exit { code: None }` as today.
  - `terminal_resize` records cols/rows on success; `spawn_session` records the initial size.
  - `worktree_run_hook`: `spawn_session(spec, Box::new(move |e| on_output.send(e).is_ok()))`; kind `"command"`. `event_sinks`, `ChunkSink`, `ExitSink` go; a `#[cfg(test)] pub(crate) fn split_sink(on_chunk, on_exit) -> EventSink` keeps the existing tests short.
  - `agent_permissions::session_ended(id)` still runs at every exit.

- [ ] **Step 1: Failing tests** in `terminal.rs` `mod tests` (Unix, real PTYs via `sh(...)` commands; never call `detach_all()` or `terminal_close_all()` in tests — they are global and tests run in parallel):
  - `replay_buffer_keeps_the_last_mib`: pushing 1.5 MiB of `"x"` in 8 KiB chunks leaves exactly `REPLAY_CAP` bytes.
  - `replay_buffer_trims_to_the_next_line`: a buffer of lines of 100 bytes overflowed by 50 bytes starts at the beginning of a line; with no `\n` in the first 4096 bytes of the remainder, the cut stays at the byte cut (rounded up to a char boundary).
  - `replay_buffer_cuts_on_a_char_boundary`: 1 MiB + 1 byte of `"é"` (2 bytes each) — result is valid UTF-8 and ≤ `REPLAY_CAP`.
  - `prune_ended_caps_count_and_age`: 17 entries all fresh → drops the oldest one; an entry ended 601 s before `now` → dropped; 599 s → kept.
  - `output_without_sink_is_buffered_and_never_blocks`: spawn with a sink that returns `false` on the first event; the command prints 3 MiB then `DONE`; the session ends (no deadlock, exit within 10 s); `list_sessions()` shows it `alive: false`, `exitCode: Some(0)`; attach gives a `Replay` ending with `DONE` and ≤ 1 MiB, then `Exit { code: Some(0) }`.
  - `reattach_has_no_gap_and_no_duplicate`: a counter `i=0; while [ $i -lt 2000 ]; do echo $i; i=$((i+1)); done; sleep 1`; sink A collects; after the first chunk, `detach(id)`, then `attach_session(id, B)`; B's `Replay` + B's chunks, split on lines, equal `0..2000` exactly; B ends with one `Exit`.
  - `ended_session_is_listed_then_gone_after_attach`: `printf out; exit 5` with a sink returning false; wait for the entry `alive: false, exitCode: Some(5), kind: "command"`; attach → `[Replay("out"…), Exit(5)]`; `list_sessions()` no longer has it; a second attach → `Err("session not found")`.
  - `close_removes_an_ended_session`: as above, then `terminal_close(id)` (block on it with `tauri::async_runtime::block_on`) → gone from the list; `terminal_close(u64::MAX)` → `Ok(())`.
  - `attach_unknown_id_is_an_error`.
  - `failed_send_keeps_the_reader_going`: sink returns `false` on its first chunk; the program then prints `AFTER`; a later attach's `Replay` contains `AFTER`.
  - `run_hook_sessions_are_listed_as_command` (spawn with `sh(...)`, live): kind `"command"`, `alive: true`, cols/rows 80×24; after `terminal_resize(id, 100, 30)` the list shows 100×30.
  - `exit_and_attach_race_never_loses_the_session`: 50 iterations of a session `exit 0` with no sink, attached in a loop from another thread until `Ok`; each iteration ends with exactly one `Exit` received and the record gone.
  - `terminal_event_serializes_replay`: `serde_json::to_string(&TerminalEvent::Replay { data: "a".into() })` == `{"type":"replay","data":"a"}`; `TerminalSessionInfo` serializes `exitCode`.
- [ ] **Step 2:** `cd src-tauri && cargo test --lib terminal` → FAIL (compile errors on the new names).
- [ ] **Step 3: Implement** per the design notes. Migrate the existing callers (`worktree.rs`, test helpers in `hooks.rs`, `worktree_processes.rs`, `terminal.rs` tests including `channel_events_end_with_the_exit`) to `EventSink` / `split_sink`.
- [ ] **Step 4: Wire `lib.rs`:** add `commands::terminal::terminal_list` and `commands::terminal::terminal_attach` to `generate_handler!` next to the four existing terminal commands; in `.on_page_load` `Started`, inside the existing `if webview.label() == "main"` block, call `commands::terminal::detach_all();` with a comment ("a reload keeps its sessions; the new page re-attaches"). `WindowEvent::Destroyed` unchanged.
- [ ] **Step 5:** `cargo fmt && cargo test --lib && cargo clippy --all-targets -- -D warnings` → PASS (the whole lib: the worktree tests use `spawn_session` too).
- [ ] **Step 6: Commit** `feat(terminal): sessions outlive their page — replay buffer, detach on reload, list and attach`.

### Task 2: Transport — wrappers, registry, dev-server model

**Files:**
- Modify: `src/utils/terminalEvents.ts`, `src/utils/backend.ts` (terminal block ~4530–4600, `worktreeRunHook` ~4269), `src/utils/backend-core.ts` (`devTerminalOpen` ~125, `devPtyStream` ~151), `src/utils/commandRegistry.ts` (~331), `map/domains.mjs` (terminal domain ~607 — only if `appMap.test.ts` asks for the commands; the domain lists `rustModules: ["commands/terminal.rs"]`)
- Create: `dev-terminal-sessions.mjs` (pure helpers, beside `dev-agent-hooks.mjs`)
- Modify: `dev-server.mjs` (`devPtys` ~2421, `/api/terminal-open` ~11936–11985, `/api/worktree-run-hook` ~11989–12035, `/api/terminal-close` ~12057; `devStopProcessesIn` callers ~9925/9984/10019 keep receiving live entries only)
- Test: `src/utils/__tests__/terminalEvents.test.ts`, `src/utils/__tests__/commandRegistry.test.ts` (existing, must pass), `src/utils/__tests__/backend-terminal.test.ts` (new, only if the dispatch logic needs it — see Step 1)

**Interfaces:**
- Consumes: Task 1 commands and JSON shapes.
- Produces:
  ```ts
  // utils/terminalEvents.ts
  export type TerminalEvent =
    | { type: "chunk"; data: string }
    | { type: "replay"; data: string }
    | { type: "exit"; code: number | null };
  /** A replay goes to onReplay, or to onOutput when there is none. */
  export function dispatchTerminalEvent(
    event: TerminalEvent,
    onOutput: (chunk: string) => void,
    onExit: ((code: number | null) => void) | undefined,
    onReplay?: (data: string) => void,
  ): void;

  // utils/backend.ts
  export interface TerminalSessionInfo {
    id: number; cwd: string; kind: string; alive: boolean;
    exitCode: number | null; cols: number; rows: number;
  }
  export async function terminalList(): Promise<TerminalSessionInfo[]>;
  /** Re-attaches a listed session: its buffer once (onReplay), then live output, or then its exit. Rejects on an unknown id. */
  export async function terminalAttach(
    id: number,
    opts: { onExit?: (code: number | null) => void; onReplay?: (data: string) => void },
    onOutput: (chunk: string) => void,
  ): Promise<void>;

  // utils/backend-core.ts
  export function devPtyStream(route: string, params: URLSearchParams,
    onExit: ((code: number | null) => void) | undefined,
    onOutput: (chunk: string) => void,
    onReplay?: (data: string) => void): Promise<number>; // `{replay}` messages → onReplay
  export function devTerminalAttach(id: number,
    opts: { onExit?: (code: number | null) => void; onReplay?: (data: string) => void },
    onOutput: (chunk: string) => void): Promise<void>;

  // commandRegistry.ts
  terminal_attach: { route: "/api/terminal-attach" },
  terminal_list: { route: "/api/terminal-list" },

  // dev-terminal-sessions.mjs
  export const REPLAY_CAP_BYTES = 1 << 20;
  export const TRIM_LINE_WINDOW_BYTES = 4096;
  export const ENDED_MAX = 16;
  export const ENDED_TTL_MS = 600_000;
  export const DETACHED_IDLE_MS = 600_000;
  export function replayPush(buffer: string, chunk: string): string;      // same rule as Rust ReplayBuffer
  export function pruneEnded(ended: Array<[id: number, endedAt: number]>, now: number): number[]; // ids to drop, as Rust prune_ended
  ```
- dev-server wire protocol: `/api/terminal-list` → JSON array of `TerminalSessionInfo` sorted by id (`cwd` = the real path, as Rust's canonical one). `/api/terminal-attach?id=` SSE: `{id}` first (so `devPtyStream` resolves), then `{replay}` when the buffer is not empty, then `{chunk}`s, or `{eof, code}` for an ended session (which is then removed); unknown id → `{error: "session not found"}`. `kind`: `claude`/`codex` for those agents, `"command"` for `/api/worktree-run-hook`, else `"shell"`.

- [ ] **Step 1: Failing tests:**
  - `terminalEvents.test.ts`: `{type:"replay",data:"x"}` → `onReplay("x")`, not `onOutput`; without `onReplay` → `onOutput("x")`; chunk and exit unchanged.
  - `commandRegistry.test.ts` fails once `terminalList`/`terminalAttach` invoke `"terminal_list"`/`"terminal_attach"` without entries (proves the guard), then passes with them.
- [ ] **Step 2:** `pnpm vitest run src/utils/__tests__/terminalEvents.test.ts src/utils/__tests__/commandRegistry.test.ts` → FAIL.
- [ ] **Step 3: Implement** the wrappers (Tauri: one `Channel<TerminalEvent>` whose `onmessage` calls `dispatchTerminalEvent(event, onOutput, opts.onExit, opts.onReplay)`; `tauriInvoke<void>("terminal_attach", { id, onOutput: channel })`; `tauriInvoke<TerminalSessionInfo[]>("terminal_list")`; dev: `devGet`/`devFetch` and `devTerminalAttach`). Update the `devPtyStream` `onerror` comment: the PTY no longer dies with the stream; closing without auto-reconnect stays right (a reconnect would re-hit the route).
- [ ] **Step 4: dev-server.** `dev-terminal-sessions.mjs` with the pure helpers (UTF-8 byte arithmetic through `Buffer`). In `dev-server.mjs`: each `devPtys` entry gets `{ proc, cwd, kind, cols, rows, buffer, sink: res | null, idleTimer }`; `onData` → `buffer = replayPush(buffer, chunk)` then write to `sink` if any; `req.on("close")` → `sink = null` and start `idleTimer` (`DETACHED_IDLE_MS` → kill + delete); attach clears it. `onExit` with a sink → `{eof}` as today and delete; without → move to a separate `devEndedPtys` Map `{ cwd, kind, cols, rows, buffer, code, endedAt }` and prune with `pruneEnded`. `permissionHub.sessionExited(id)` still on every exit. `/api/terminal-resize` records cols/rows. `/api/terminal-close` also deletes from `devEndedPtys`. `/api/terminal-list` prunes, then lists both maps by id. Keep `rejectCrossOrigin` on the attach GET and the same CORS headers as `/api/terminal-open`.
- [ ] **Step 5:** `pnpm vitest run src/utils` and `pnpm vitest run map` (appMap) → PASS; `pnpm exec vue-tsc --noEmit` → no errors.
- [ ] **Step 6: Commit** `feat(terminal): list and attach wrappers, dev-server keeps PTYs across a reload`.

### Task 3: Parity — list and attach, buffer rule

**Files:**
- Modify: `src-tauri/src/commands/terminal.rs` (a `pub(crate) fn parity(action: &str, args: serde_json::Value) -> Result<serde_json::Value, String>`), `src-tauri/src/lib.rs` ("Parity probe re-exports" block ~185, next to `agent_permissions_parity` ~329), `src-tauri/examples/parity_probe.rs` (import list ~35, dispatch match ~316)
- Create: `tests/parity/terminal-reattach.test.mjs`

**Interfaces:**
- Consumes: Task 1 `spawn_session`, `detach`, `attach_session`, `list_sessions`, `ReplayBuffer`; Task 2 dev routes and `dev-terminal-sessions.mjs`.
- Produces:
  ```rust
  pub fn terminal_parity(action: String, args: serde_json::Value) -> Result<serde_json::Value, String>;
  // action "replay-buffer" { chunks: string[] } → { text }
  // action "prune-ended" { ages: number[] /* seconds before now, oldest first */ } → { drop: number[] /* indexes */ }
  // action "reattach" { cwd, line } → { listed: { kind, alive, exitCode, cols, rows }, replayHasLine: bool, events: string[] /* event types after attach, e.g. ["replay"] */ }
  ```
  Probe command name: `"terminal"` (`runProbe("terminal", { action, ... })`).
- "reattach" on both sides: open `/bin/sh` (Rust: `SpawnKind::Shell(Some("/bin/sh"))`, 80×24; dev: `/api/terminal-open?shell=/bin/sh&cols=80&rows=24`), write `printf '%s\n' <line>\n`, wait (≤ 5 s) until the output contains the line, detach (Rust `detach(id)`, dev: abort the SSE), list, attach, collect for 300 ms, close. Compared **normalized**: the raw buffers differ (Rust runs `sh -l`, node-pty `sh`; prompts and echo differ), so the test compares `listed`, `replayHasLine` and the event-type sequence, not bytes.

- [ ] **Step 1: Failing test** `terminal-reattach.test.mjs` (pattern of `agent-permissions.test.mjs` + `dev-server-runner.mjs`):
  - `replay-buffer`: fixtures — 1.5 MiB of `x`; lines of 100 bytes overflowing by 50; 1 MiB + 1 of `é`; one 2 MiB chunk with a `\n` at byte 1 048 700 of the remainder window and one without → Rust `text` === `replayPush` fold, byte for byte.
  - `prune-ended`: `[700, 300]`, 17 × `[1]`, `[]` → same drop sets as `pruneEnded`.
  - `reattach`: both sides `{ listed: { kind: "shell", alive: true, exitCode: null, cols: 80, rows: 24 }, replayHasLine: true, events: ["replay"] }`.
  - dev only: attach of an unknown id → `{error: "session not found"}`; an ended dev session listed with `alive: false` and its code, gone after attach.
- [ ] **Step 2:** `pnpm test:parity -- terminal-reattach` → FAIL.
- [ ] **Step 3: Implement** `terminal_parity` and the probe dispatch.
- [ ] **Step 4:** `pnpm test:parity` (whole suite) → PASS; `cd src-tauri && cargo fmt && cargo clippy --all-targets -- -D warnings`.
- [ ] **Step 5: Commit** `test(parity): terminal list and attach, replay buffer rule`.

### Task 4: Replay mode — no responses, no notifications

**Files:**
- Modify: `src/utils/vt/emulator.ts` (`write` ~249, `respond` ~695), `src/utils/vt/DomTerminal.ts` (`write` ~240), `src/composables/terminalOutput.ts` (`routeOutput`, `attachTerminal`), `src/components/terminal/TerminalSurface.vue` (`onTitleChange`/`onProgramStatus` ~311–315, `attachTerminal` sink ~345), `src/composables/useAgentStatus.ts` (`StatusChange` ~24, `commit` ~81, `applyTitleToTab` ~146, `applyOscToTab` ~158), `src/workspace/useAgentAttention.ts` (`onStatusChange` handler ~67)
- Test: `src/utils/vt/__tests__/emulator.test.ts`, `src/utils/vt/__tests__/DomTerminal.test.ts`, `src/composables/__tests__/terminalOutput.test.ts`, `src/composables/__tests__/useAgentStatus.test.ts`, `src/workspace/__tests__/useAgentAttention.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // VtEmulator
  write(data: string, opts?: { replay?: boolean }): void; // replaying = true for the call (try/finally)
  get replaying(): boolean;                                // read by callbacks run during write
  // DomTerminal
  write(data: string, opts?: { replay?: boolean }): void;
  get replaying(): boolean;
  // terminalOutput.ts
  export function routeOutput(tabId: number, chunk: string, replay?: boolean): void; // buffered entries keep the flag
  export function attachTerminal(tabId: number, sink: (chunk: string, replay: boolean) => void): () => void;
  // useAgentStatus.ts
  // StatusChange gains: replay?: true  (set only when the change came from replayed output)
  export function applyTitleToTab(scope: string, tabId: number, title: string, replay?: boolean): void;
  export function applyOscToTab(scope: string, tabId: number, r: ProgramStatusRecord, now?: number, replay?: boolean): void;
  ```
- TerminalSurface: sink `(chunk, replay) => { term.write(chunk, { replay }); /* existing kickResize-once */ }`; callbacks pass `term.replaying`.
- useAgentAttention: a change with `replay` does not notify; when its status is `blocked` or `yourTurn` it marks the episode notified (the previous page had its chance), so the next live change of the same waiting state does not notify either. The tray stays a view of tab state (unchanged code).

- [ ] **Step 1: Failing tests:**
  - emulator: `e.write("\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?2026$p\x1b[>q\x1b]11;?\x07\x1b]7501;?\x07", { replay: true })` → `replies` empty; the same string without the flag → 8 replies (as today); `e.replaying` is false again after the replayed write returns.
  - emulator: in a replayed write, `\x1b]0;title\x07` still reaches `onTitle` and `\x1b]7501;state=blocked:app=codex\x07` still reaches `onProgramStatus`, and inside both callbacks `e.replaying === true`.
  - DomTerminal: `write(s, { replay: true })` with a DA1 query → no `onData` emission; title listener sees `term.replaying === true`.
  - terminalOutput: `routeOutput(1, "old", true)` then `routeOutput(1, "new")` with no sink, then `attachTerminal` → sink gets `("old", true)`, `("new", false)` in order; a live sink gets the flag through as well.
  - useAgentStatus: `applyOscToTab(scope, id, blockedRecord, now, true)` sets the tab `blocked` and emits a change with `replay: true`; without the flag, no `replay` key.
  - useAgentAttention: an osc `blocked` change with `replay: true` while unfocused → no `notify`; a following live `blocked` change for the same tab → no `notify`; after the tab goes `working` then `blocked` live → `notify` once.
- [ ] **Step 2:** run those files → FAIL.
- [ ] **Step 3: Implement.** `respond()` returns early while `replaying`. `commit()` gets a `replay` parameter carried into the emitted change. Wire TerminalSurface.
- [ ] **Step 4:** `pnpm vitest run src/utils/vt src/composables src/workspace src/components` → PASS; `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(terminal): replay mode — no answers to the program, no notifications`.

### Task 5: Store — tab record, restore, attachSession, classic adoption

**Files:**
- Create: `src/utils/terminalTabRecord.ts` (main chunk, small), `src/composables/terminalRestore.ts` (lazy)
- Modify: `src/composables/useTerminalSessions.ts` (`openTab` ~167, new `attachSession`, record writes at each mutation, `__resetForTests`), `src/composables/terminalOutput.ts` (`restoreTerminalSessions`, `attachExisting`, `adoptUnclaimed`, `__resetOutputForTests`), `src/main.ts`, `src/App.vue` (classic adoption: a watch on the open repository path, near `termSessions` ~2102)
- Modify: `map/domains.mjs` (terminal domain files: `utils/terminalTabRecord.ts`, `composables/terminalRestore.ts`)
- Test: `src/utils/__tests__/terminalTabRecord.test.ts`, `src/composables/__tests__/terminalRestore.test.ts`, `src/composables/__tests__/useTerminalSessions.test.ts`, `src/composables/__tests__/terminalOutput.test.ts`

**Interfaces:**
- Consumes: Task 2 `terminalList`, `terminalAttach`, `TerminalSessionInfo`; Task 4 `routeOutput(tabId, chunk, replay)`.
- Produces:
  ```ts
  // utils/terminalTabRecord.ts
  export const TERMINAL_TABS_KEY = "gitwand-terminal-tabs";
  export interface SavedTab { sessionId: number; type: TerminalTabType; title: string; titleManual: boolean; readOnly: boolean; cwd: string }
  export interface SavedScope { scope: string; tabs: SavedTab[]; activeSessionId: number | null }
  export interface TabRecord { v: 1; scopes: SavedScope[] }
  export function buildRecord(tabsByScope: ReadonlyMap<string, readonly TerminalTab[]>, activeByScope: ReadonlyMap<string, number | null>): TabRecord; // skips sessionId < 0; drops empty scopes
  export function readRecord(storage?: Pick<Storage, "getItem"> | null): TabRecord | null;  // tolerant: bad JSON / wrong v → null
  export function writeRecord(record: TabRecord, storage?: Pick<Storage, "setItem"> | null): void; // swallows quota/absent storage
  export function typeForKind(kind: string): { type: TerminalTabType; readOnly: boolean };  // "command" → { "shell", true }; unknown → { "shell", false }

  // useTerminalSessions.ts
  export function defaultTabTitle(type: TerminalTabType): string; // extracted from openTab's title expression
  // in useTerminalSessions():
  attachSession(
    scope: string,
    info: TerminalSessionInfo,
    look: { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean },
    onChunk: (tabId: number, chunk: string, replay: boolean) => void,
    opts?: { activate?: boolean },
  ): Promise<TerminalTab>;  // pushes the tab synchronously (sessionId = info.id, cwd = info.cwd, agentSeen from info.kind), then terminalAttach; registered in `opening`; on reject: removed + emitRemoved, rethrows
  beginRestore(work: Promise<unknown>): void;   // openTab awaits it (errors ignored); record writes held until it settles
  whenRestored(): Promise<void>;
  restored: Readonly<Ref<boolean>>;
  unclaimed: Readonly<ShallowRef<readonly TerminalSessionInfo[]>>;
  setUnclaimed(list: readonly TerminalSessionInfo[]): void;
  takeUnclaimed(id: number): TerminalSessionInfo | null;   // removes and returns

  // composables/terminalRestore.ts (lazy)
  export interface RestorePlan {
    claimed: Array<{ scope: string; saved: SavedTab; info: TerminalSessionInfo }>; // record order
    active: Array<{ scope: string; sessionId: number }>;
    unclaimed: TerminalSessionInfo[];                                              // id order
  }
  export function planRestore(record: TabRecord | null, listed: readonly TerminalSessionInfo[]): RestorePlan;
  export async function runRestore(): Promise<void>; // list + read record + plan + attachExisting each claimed (in order, not awaited one by one) + set active + setUnclaimed

  // terminalOutput.ts (main)
  export function restoreTerminalSessions(): Promise<void>; // once per page: beginRestore(import("./terminalRestore").then(m => m.runRestore())); never rejects
  export function attachExisting(scope: string, info: TerminalSessionInfo, look?: { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean } | null, opts?: { activate?: boolean }): Promise<TerminalTab>;
  // look null → typeForKind(info.kind) + defaultTabTitle; onChunk → routeOutput(id, chunk, replay) and, for live chunks only, notifyOutput(scope)
  export async function adoptUnclaimed(scope: string, pick: (info: TerminalSessionInfo) => boolean): Promise<void>; // takeUnclaimed + attachExisting for each pick
  ```
- Rules: a replayed chunk sets neither `hasUnread` nor `notifyOutput` (the user saw that output before the reload). The record is written (coalesced with `queueMicrotask`) after: a tab gets its `sessionId`, close, rename, `setTitleFromShell`, `setActive`, dispose*; never before `restored` is true. `main.ts` calls `void restoreTerminalSessions()` before `createGitWandApp(...).mount`. Classic: App.vue watches the open repository path and calls `adoptUnclaimed(repoPath, (i) => isUnderPath(i.cwd, repoPath))` after `whenRestored()` (live and ended: the classic interface has no notice).

- [ ] **Step 1: Failing tests:**
  - `terminalTabRecord.test.ts`: `buildRecord` keeps order, active session id, all six fields; skips a `sessionId: -1` tab; `readRecord` of `"{"`, `{"v":2}` and `null` → `null`; `writeRecord`/`readRecord` round-trip through a Map-backed fake storage; `typeForKind` for `shell`, `claude`, `codex`, `opencode`, `antigravity`, `command`, `zsh`.
  - `terminalRestore.test.ts` (`planRestore`, pure): claimed in record order with the record's scope; a recorded id not listed → absent; a listed id not recorded → `unclaimed`; an ended listed session that is recorded → claimed; active mapped per scope; `null` record → everything unclaimed.
  - `useTerminalSessions.test.ts` (backend mocked, fake `sessionStorage` on `globalThis`):
    - "writes the record when a tab gets its session, not while it spawns" — after `openTab` resolves, the stored record has it; during the spawn it does not.
    - "does not write before restore settles" — `beginRestore(neverYet)`, then `renameTab` → storage untouched; after resolve → written.
    - "openTab waits for restore" — `beginRestore(p)`; `openTab` does not call `terminalOpen` until `p` resolves.
    - "attachSession restores a tab in place" — `terminalAttach` mocked: calls `onReplay("old")` then `onOutput("new")`; tab has `sessionId = info.id`, title/titleManual/readOnly from `look`, `agentSeen: "claude"` for kind `claude`; `onChunk` saw `(id,"old",true)`, `(id,"new",false)`; `hasUnread` stays false after the replay alone.
    - "an ended session comes back exited" — mocked attach calls `onExit(3)` → `alive: false`, `status: "exited"`.
    - "attachSession of an unknown id removes the tab" — `terminalAttach` rejects → tab gone, `onTabRemoved` fired, rejection propagated.
  - `terminalOutput.test.ts`: `restoreTerminalSessions()` twice → `terminalList` called once; with list `[1 (claude, /t1), 2 (shell, /t1), 3 (shell, /x)]` and a record holding 2 then 1 in scope `/t1` with 1 active → `tabsFor("/t1")` sessions `[2, 1]`, active is 1's tab, `unclaimed` = `[3]`; `terminalList` rejecting → resolves, `restored` true, no tabs. `adoptUnclaimed("/x", …)` → tab for 3 with type `shell`, title `defaultTabTitle("shell")`, `unclaimed` empty.
- [ ] **Step 2:** run those files → FAIL.
- [ ] **Step 3: Implement** as specified. Keep `terminalRestore.ts` out of the main chunk (only dynamic imports of it from main-chunk files).
- [ ] **Step 4:** Add the two files to the terminal domain in `map/domains.mjs`. `pnpm vitest run src/composables src/utils map` → PASS; `pnpm exec vue-tsc --noEmit`; `pnpm build && node perf/bundle-check.mjs` — report the main chunk size; if over 1017 KB, stop and report the figure (maintainer decision), do not edit the budget.
- [ ] **Step 5: Commit** `feat(terminal): restore terminal tabs after a reload`.

### Task 6: Workspace — adoption by task, permissions after restore, lock

**Files:**
- Modify: `src/workspace/usePermissionRequests.ts` (deps ~24, `list` computed ~130), `src/workspace/WorkspaceBody.vue` (`startPermissionRequests` ~321; a watch adopting unclaimed sessions by task path, near the selection watch ~388)
- Test: `src/workspace/__tests__/usePermissionRequests.test.ts`, `src/workspace/__tests__/useAgentLock.test.ts`, `src/workspace/__tests__/WorkspaceShell.test.ts` (or the closest existing WorkspaceBody-level test file)

**Interfaces:**
- Consumes: Task 5 `whenRestored`, `unclaimed`, `adoptUnclaimed`; `samePath` from `workspace/paths.ts`.
- Produces:
  ```ts
  export function startPermissionRequests(deps: {
    locate(sessionId: number): { scope: string; tabId: number } | null;
    /** Cards are listed once this settles: before, a restored tab's card would show unlocated. */
    ready?: Promise<unknown>;
  }): PermissionRequestsApi;
  ```
  The hub attach, the event subscription and the snapshot start immediately (the 30 s grace keeps running); only `list` is `[]` until `ready` settles (a `shallowRef<boolean>` flips).
- WorkspaceBody: `startPermissionRequests({ locate, ready: sessions.whenRestored() })`; `watch([taskPaths, () => sessions.unclaimed.value], …)` → for each task path `p`, `adoptUnclaimed(p, (i) => i.alive && samePath(i.cwd, p))` (after `whenRestored()`).

- [ ] **Step 1: Failing tests:**
  - usePermissionRequests: with `ready` pending, an `added` event and a snapshot item → `list.value` is `[]`; after `ready` resolves → both listed, located through `locate`; with no `ready` → listed at once (unchanged behaviour); `agentPermissionsAttach` was called before `ready` resolved.
  - useAgentLock: "re-takes the lock for a restored agent tab" — a linked task, `isLocked: false`, tabs `[ { alive: true, agentSeen: "claude", status: "unknown" } ]` → `setLock(cwd, path, true)` once after `debounceMs`.
  - WorkspaceBody level: unclaimed `[{ id: 7, cwd: <task path>, kind: "codex", alive: true }]` and that task listed → a `codex` tab with session 7 in the task's scope; an unclaimed live session whose cwd is a subfolder of the task → not adopted (stays in `unclaimed`); an ended one at the task path → not adopted.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm vitest run src/workspace` → PASS; `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(workspace): restored sessions keep their cards, locks and tasks`.

### Task 7: Unclaimed sessions notice

**Files:**
- Create: `src/workspace/useUnclaimedSessions.ts`, `src/workspace/UnclaimedSessions.vue`
- Modify: `src/workspace/TaskSidebar.vue` (top of the sidebar, above the Requests button; via a default slot or a prop), `src/workspace/WorkspaceBody.vue` (mount + wiring), `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `map/domains.mjs` (workspace domain files + `FATES` entry for the `.vue`)
- Test: `src/workspace/__tests__/useUnclaimedSessions.test.ts`, `src/workspace/__tests__/UnclaimedSessions.test.ts` (jsdom)

**Interfaces:**
- Consumes: Task 5 `unclaimed`, `takeUnclaimed`, `adoptUnclaimed`/`attachExisting`; Task 2 `terminalClose`; the injected `askConfirm` (`ConfirmOptions` from `useConfirmDialog.ts`); `isUnderPath` (`utils/paths.ts`).
- Produces:
  ```ts
  export interface UnclaimedRow { info: TerminalSessionInfo; agent: boolean; openIn: string | null /* task path holding the cwd */ }
  export function useUnclaimedSessions(deps: {
    unclaimed: () => readonly TerminalSessionInfo[];
    taskPaths: () => readonly string[];
    close(id: number): Promise<void>;                 // terminalClose, then takeUnclaimed
    openInTask(path: string, info: TerminalSessionInfo): Promise<void>; // attachExisting(path, info, null, { activate: true }) + select the task
    confirm(o: ConfirmOptions): Promise<boolean>;
  }): {
    rows: ComputedRef<UnclaimedRow[]>;
    closeOne(id: number): Promise<void>;   // confirm only for a live agent
    closeAll(): Promise<void>;             // one confirm when a live agent is among them
    open(id: number): Promise<void>;
  };
  ```
  `agent` = `alive && kind ∉ {"shell","command"}`. `openIn` = the deepest task path that `isUnderPath(info.cwd, path)`.
- Component: a notice line `twCount(n, "unclaimed.noticeOne", "unclaimed.notice")`, a toggle that opens the list (cwd, kind, `unclaimed.alive` or `unclaimed.exited` with the code), Close per row, Close all, Open in task when `openIn`. Hidden when `rows` is empty. Sidebar styles only; buttons `--radius-sm`; `aria-expanded` on the toggle.
- New `tw` keys (5 languages): `unclaimed.noticeOne` "{0} terminal session from before the reload", `unclaimed.notice` "{0} terminal sessions from before the reload", `unclaimed.alive` "running", `unclaimed.exited` "exited ({0})", `unclaimed.exitedUnknown` "exited", `unclaimed.close` "Close", `unclaimed.closeAll` "Close all", `unclaimed.openInTask` "Open in task", `unclaimed.confirmTitle` "Close a running agent?", `unclaimed.confirmMsg` "An agent is still running in {0}. Closing stops it.", `unclaimed.confirmAllMsg` "Agents are still running in some of these sessions. Closing stops them.".

- [ ] **Step 1: Failing tests:**
  - composable: rows for a live claude (`agent: true`), a live shell, an ended codex (`agent: false`); `openIn` is the task path containing the cwd, null otherwise; `closeOne` on a live agent asks once and closes only on yes; on a shell closes without asking; `closeAll` asks once when a live agent is present, closes every row (`close` called per id), and asks nothing when none is; `open` calls `openInTask` with the row's `openIn`.
  - component: hidden with no rows; shows the count text; toggle expands the list; buttons emit through the composable (Close, Close all, Open in task only on rows with `openIn`).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement**, mount in the sidebar, add the locale keys (all five dictionaries typed `Record<WorkspaceKey, string>`: missing keys do not compile), declare the files.
- [ ] **Step 4:** `pnpm vitest run src/workspace map` → PASS (includes `WorkspaceShellBoundary.test.ts`); `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(workspace): show terminal sessions no tab claimed after a reload`.

### Task 8: Reload Window

**Files:**
- Modify: `src/workspace/workspaceMenu.ts` (`WorkspaceMenuActions`, `workspaceMenuSpec`), `src/workspace/WorkspaceBody.vue` (`useWorkspaceMenu` ~824), `src/workspace/useWorkspaceKeymap.ts`, `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Test: `src/workspace/__tests__/workspaceMenu.test.ts`, `src/workspace/__tests__/useWorkspaceKeymap.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface WorkspaceMenuActions { /* existing */ reloadWindow(): void }
  // new submenu between Edit and Window:
  // { text: t("menu.view"), items: [{ id: "reload-window", text: tw("menu.reloadWindow"), accelerator: "CmdOrCtrl+Shift+R", action: () => a.reloadWindow() }] }
  export function resolveReloadShortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, isMac: boolean): boolean;
  // true for Cmd+Shift+R on macOS, Ctrl+Shift+R elsewhere (key "r" or "R")
  ```
  WorkspaceBody: `reloadWindow: () => window.location.reload()` — no confirm, no `disposeAll()`. The keymap handles the chord only when the native menu does not (not macOS-under-Tauri), `preventDefault`s it, and calls the same function.
- New `tw` key (5 languages): `menu.reloadWindow` "Reload Window". `menu.view` is the classic menu's existing main-locale key.

- [ ] **Step 1: Failing tests:**
  - workspaceMenu: a View submenu holds `reload-window` with accelerator `CmdOrCtrl+Shift+R` calling `reloadWindow`; still no `CloseWindow`; the "only the workspace's own entries" test updated to include it.
  - keymap: `resolveReloadShortcut` true for `{ key: "R", metaKey, shiftKey }` on mac and `{ key: "R", ctrlKey, shiftKey }` elsewhere; false with Alt, without Shift, or with the other platform's modifier.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm vitest run src/workspace` → PASS; `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(workspace): View › Reload Window, the recovery after a freeze`.

### Task 9: Whole-suite check and QA (controller, not a subagent)

- [ ] `pnpm --filter @gitwand/core build`, `pnpm vitest run`, `pnpm exec vue-tsc --noEmit`, `pnpm test:parity`, `cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test --lib`.
- [ ] `pnpm build && node perf/bundle-check.mjs` — report main and total sizes to the maintainer.
- [ ] QA `dev:web` (spec "Testing → QA"): two tasks, each with a shell holding a long output, a running `claude` and a `codex`; reload → tabs, titles, active tab, output back; status follows; a pending permission card is still answerable; the lock is back in `git worktree list`; a session that exits during the reload comes back exited; clearing `sessionStorage` before the reload shows the adopted-by-task path and the notice; the classic interface reloads with its terminal tabs; a run-hook tab (setup) survives as a read-only tab.
- [ ] Owed after the slice (note for the maintainer, not done here): packaged Tauri app (`Cmd+Shift+R`, a devtools reload), Windows, Linux.
