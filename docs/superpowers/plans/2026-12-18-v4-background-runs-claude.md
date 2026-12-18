# v4 background runs, slice 2 (Claude Code runs): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From a task in Session, hand Claude Code an instruction and let it work headless in the task's worktree. GitWand draws the run as a **Run** tab beside the terminal tabs: messages, tool steps, file changes linked to Files mode, denials, and an end summary. The run's state reaches the task row, the status bar, the activity feed and the notifications through the paths terminal agents already use. Permissions are answered on the existing card. The run takes follow-ups, can be stopped, and can be continued with `--resume` once its process is gone.

**Architecture (one sentence per layer):**
- **Rust.** A run is a **session of the terminal registry** (`commands/terminal.rs`) whose handle is a piped child process instead of a PTY. It shares the session ids (and so the hook endpoint's `GITWAND_SESSION` mapping), the 1 MiB replay buffer, list / attach / detach, `terminal_close`, the worktree sweep and the quit-time kill. A new `commands/agent_runs.rs` holds the per-CLI seam: flags, the stdin message format, validation, the auth probe, and the commands `run_agent_info`, `run_start`, `run_send` and `run_stop`.
- **dev:web.** `dev-runs.mjs` mirrors the seam. The run is tracked by `devPtyTrack` like a PTY, so `/api/terminal-list`, `/api/terminal-attach` and `/api/terminal-close` work unchanged.
- **Frontend.** A run is a `TerminalTab` of type `"run"`, so `summarizeSessions`, `tabBySession`, the permission cards, `disposeCwd`, the tab record and restore need no parallel path. The run's stdout lines reach the tab through the existing `routeOutput` / `attachTerminal`. A lazy store (`workspace/useRuns.ts`) attaches one sink per run tab, reads the lines with the Claude reader (`workspace/runReaders/claude.ts`, pure), and keeps the steps. It commits the stream-driven status through `useAgentStatus`, with the new source `"run"`. `RunView.vue` draws the run, and `RunLaunchForm.vue` starts or continues one.

**Tech Stack:** Rust (std `process::Command`, existing `terminal.rs` registry, `libc` / Windows Job Object already in the crate), Vue 3 `<script setup>`, TypeScript, Vitest (node by default, jsdom opt-in), the parity harness (`tests/parity/`).

**Spec:** `docs/superpowers/specs/2026-12-18-v4-background-agents-design.md` (Decisions 2026-12-18, Spike results). Visual language: `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`.

## Decisions in this plan

These are the planner's calls, for the maintainer to check at the checkpoint.

1. **Backend shape: a run is a terminal-registry session with a pipe handle.** This replaces the spec's separate `run-event` / `run-exit` Tauri events. Instead, the session `Channel<TerminalEvent>` streams the lines: one chunk per stdout line, ending with `\n`. The reasons:
   - a Channel is ordered, which global events are not;
   - attach already gives "replay, then live, no gap, no duplicate";
   - the hook endpoint already maps `GITWAND_SESSION` to the tab (`tabBySession`);
   - closing, the worktree process sweep (`sessions_under` / `close_session_ids`) and the quit-time `terminal_close_all` cover runs with no new code path.
2. **Commands.**
   - `run_agent_info(agent)`: installed, supported, login kind.
   - `run_start(task_path, agent, prompt, level, max_turns, max_budget_usd, resume, on_output) -> id`.
   - `run_send(id, text)`.
   - `run_stop(id)`: kills the tree but **keeps** the record, so the exit reaches the tab.
   - List and attach reuse `terminal_list` / `terminal_attach`.
   - `terminal_close` on a run kills it and forgets it (closing the tab).
   - `terminal_write` / `terminal_resize` refuse a run: raw bytes can never reach a stream-json stdin.
3. **History kept for a reload:** the same 1 MiB `ReplayBuffer`, `ENDED_MAX` 16 and `ENDED_TTL` 10 min as terminals.
   - **One stdout line is capped at 256 KiB, not 1 MiB.** A longer line is replaced by `{"type":"gitwand/truncated","bytes":N}`. A 1 MiB line would otherwise push the whole history out of the 1 MiB buffer.
   - A replay that starts mid-line shows "Earlier steps are no longer kept".
4. **stderr is forwarded live** as `{"type":"gitwand/stderr","line":"…"}`. Each line is capped at 2 KiB, with at most 200 lines per run, then one `{"type":"gitwand/stderr-cut"}`. Example: Claude's "Permission mode forced to default" warning appears in the view while the run works. It is not only visible after a crash.
5. **Process tree.**
   - Unix: the child calls `setsid()` in `pre_exec`, like portable-pty's leaders, so `stop_groups` + the session-member sweep take its whole tree. It is also recorded by `record_spawned` for the worktree sweep.
   - Windows: a kill-on-close Job Object (`terminal::job`) and `CREATE_NO_WINDOW` (from `hidden_cmd`).
   - Stop: SIGHUP, 500 ms grace, then SIGKILL, as `terminal_close`. Quit: `terminal_close_all`, with a 100 ms grace.
6. **Environment:** `hidden_cmd(binary)` (enriched PATH, AppImage fixes, no window), minus `CLAUDE_AUTH_OVERRIDE_ENV`, plus `hook_env(id)`. This is the terminal's rule: the user's environment, without the API keys that would bypass the subscription login. `--settings <launch file>` is added unless the global hooks are current (`terminal::agent_args`). `--bare` is never passed.
7. **Claude flags (the per-CLI seam, `claude_run_args`):**
   - `-p --output-format stream-json --verbose --input-format stream-json --replay-user-messages`;
   - `--max-turns N`, plus `--max-budget-usd X` when set;
   - `--resume <id>` when continuing;
   - "may change files in this task": `--permission-mode acceptEdits` (edits inside the cwd go through; every other prompt goes to the card);
   - "read only": `--permission-mode default --disallowedTools Edit Write MultiEdit NotebookEdit` (edits are refused outright; commands still ask on the card).

   No `--allowedTools`, no `--permission-prompts`, no `--permission-prompt-tool`: the spike showed the default `host` falls through to the hook. `--replay-user-messages` puts the instruction and each follow-up in the stream, and so in the replay.
8. **Capability floor:** `help_mentions(binary, AiCli::Claude, ["--help"], ["--input-format", "--permission-mode", "--max-budget-usd", "--replay-user-messages", "--disallowedTools"])`. Below it, a run gets a plain refusal ("update Claude Code").
   - `--max-turns` is **not** probed: Claude Code 2.1.352 accepts it but does not list it in `--help` (checked on 2026-12-18).
9. **Budget before the run starts.** `run_agent_info` runs `claude auth status --json`, with the run's environment and a 10 s timeout, cached 5 min. It reads only `authMethod` and `apiProvider`:
   - `claude.ai` + `firstParty` gives `"subscription"`: the form shows "no dollar limit", per Decision 3;
   - anything else, or a failure, gives `"apiKey"` / `"unknown"`: the form pre-fills `$2`.

   `system/init.apiKeySource` confirms it once the run starts. A run started without a budget whose init says it bills an API key shows a warning with Stop. No other `auth status` field (email, org) is read or returned.
10. **Settings:** two `AppSettings` fields, `runMaxTurns` (30) and `runMaxBudgetUsd` (2). They go in `useSettings.ts` and `SettingsPanel.vue` (the "Preview" section, `tw()` strings) in the same task. The form pre-fills from them, and each run can change them.
11. **Where a run may start:** only in a linked worktree. The cwd goes through `safe_repo_path(task_path, ".")`, must be a directory, and its `--git-dir` must differ from its `--git-common-dir`; Rust refuses otherwise.
    - The task's repository is not needed: a task worktree may live outside the repository folder, where `safe_repo_path(repo, task)` would refuse it. The spec's wording asked for `safe_repo_path` against the repository.
    - The launcher and the "+" menu hide the entry on the main task.
12. **Tab model:** `TerminalTabType` gains `"run"`. `AgentType` excludes it, and a run tab carries `agentSeen: "claude"`.
    - `summarizeSessions`, `tabAgent`, `headerAgent` and `turnCapture` read a run's agent from `agentSeen`.
    - `agentTabIn` **skips** run tabs: "send work / review to the agent" pastes into a terminal and must never write into a run.
    - A run tab never auto-closes on a clean exit.
    - The backend kind of a run is `"run:claude"`.
13. **Status rules (source `"run"`):**
    - any stream line except an `assistant` tool call gives **working**;
    - `result` gives **your turn**;
    - **blocked** comes only from the hook pipeline. While blocked, only a `user` tool_result, a `system/permission_denied` or a `result` clears it: an `assistant` tool_use line can arrive after the hook's blocked event, because the two travel on different channels.
    - Hooks keep working as for terminals; `agentEntryFor` and `notificationFor` accept `"run"` as a source.
14. **The process lives while the tab is open** (Decision). Follow-ups are written by `run_send` as one stream-json user message, built in Rust with `serde_json`. The prompt is sent the same way as the first message. Neither ever goes in argv.
    - The follow-up box is enabled only at **your turn** with the process alive.
    - **Stop** is shown while working or blocked.
15. **Persistence.**
    - Across a **reload**, a live run re-attaches like a terminal tab: the sessionStorage tab record, then the replay, read again by the reader with `replay: true`, so nothing is notified twice.
    - Across an **app restart**, the process is gone. A localStorage run record (`gitwand-runs`, 30 days, 100 runs, no instruction text kept beyond an 80-character title) keeps the Claude session id, the level, the limits and the outcome.
    - Session shows a **"Continue" strip** for the selected task's runs that have no tab, from the last 24 h (at most 3, newest first, each dismissible). "Continue" asks for the next instruction and starts `--resume <id>` in a new Run tab.
    - A record that never ended when GitWand closed reads "GitWand closed".
16. **Feed and notifications:** no new `FeedKind`.
    - A run's blocked and your-turn changes use the existing `blocked` / `your-turn` kinds with run titles ("Claude Code run: done, 4 turns"); its exits use `agent-finished` / `agent-failed`.
    - Stopped by the user reads "stopped"; any other exit with no `result` reads "ended unexpectedly".
    - OS notifications follow the existing `notificationFor` rules.
17. **Rendering.**
    - The agent's text is shown as plain text (`white-space: pre-wrap`), never as HTML: no markdown rendering in this slice, so there is no sanitising path to get wrong.
    - Tool output is folded, and capped at 64 KiB in the view.
18. **A restore point is captured before each run starts:** the existing `beforeAgentSpawn` hook already runs for any non-shell, non-setup tab. "Before the run" is one click away in the restore pane.
19. **Residual risks, made visible rather than prevented:**
    - the user's own allow rules;
    - `additionalDirectories` (acceptEdits also covers them: the view shows a notice when `init.additional_directories` is not empty);
    - a forced permission mode (`init.permissionMode` differs from what was asked: a notice says which mode ran).
20. **Fixtures:** `scripts/run-fixture.mjs` has two modes. `record` runs `claude` in a throwaway repository, `trim` rewrites a raw capture. Trimming:
    - cuts every name list of `system/init` to placeholders, and the hook outputs to `"<cut>"`;
    - maps paths to `/repo` and `/home`;
    - maps ids to fixed values, keeping tool ids cross-referenced;
    - fixes timestamps;
    - **fails** if the output still contains the home path, the user name or any name from the original lists.

    Hand-written fixtures cover the edge cases: unknown event, missing fields, cut first line, crash without `result`.

## Global Constraints

- **Workspace only.**
  - Every user string goes in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read through `tw()`; never in the main locales.
  - The non-English dictionaries are typed `Record<WorkspaceKey, string>`: a missing key does not compile.
- **Lazy.**
  - New code lives in `workspace/`, `utils/backend-runs.ts` and `components/terminal/` (the TerminalSurface chunk). `RunView.vue`, `RunLaunchForm.vue` and `RunResumeStrip.vue` load through `defineAsyncComponent`.
  - Main-chunk files touched: `useTerminalSessions.ts` (a type and one condition) and `useSettings.ts` (two defaults). Their growth must stay under **683 B**: main is 1,051,477 B, and 1027 KB fails above 1,052,160 B (`Math.round`). Raising the main budget is the maintainer's call; the total may be raised to the measured value, and the raise reported.
- **IPC.**
  - Every new Tauri command gets a wrapper in `utils/backend-runs.ts`, an entry in `utils/commandRegistry.ts` with its dev-server route (a `url.pathname === "/api/…"` literal in `dev-server.mjs`), and is registered in `lib.rs`.
  - Invoke with string literals. Never call `invoke()` from a component.
- **Map.**
  - Every new file under `apps/desktop/src` goes in `map/domains.mjs`; a `.vue` file also gets a `FATES` entry. The new Rust module goes in `rustModules`.
  - Do not regenerate `docs/v4/`.
- **Security.**
  - Arguments are arrays, never a shell string.
  - The prompt and the follow-ups go on stdin only.
  - Validate every value that becomes an argument: a resume id never starts with `-`, and numbers are bounded.
  - `safe_repo_path` on the task path.
  - Strip `CLAUDE_AUTH_OVERRIDE_ENV`.
  - Never log the prompt, the nonce or any auth field.
- **Tests.**
  - Real temporary git repositories (linked worktrees made with `git worktree add`). Never mock the git layer.
  - Fake CLIs are shell or Node scripts that print fixture lines, which is the external program boundary, not git.
  - Vitest runs in node; files that touch the DOM start with `// @vitest-environment jsdom`.
- **Rust.**
  - `cargo fmt` before each commit; `cargo test` for the touched module.
  - No `[[bin]]`. The probe stays an `[[example]]`.
- **UI.** No pill-shaped buttons (`--radius-sm/md/lg`). Workspace button levels (`ws-btn--primary/secondary/link/danger`) and `--ws-*` tokens only.

## Review Focus

1. **A run's bytes never reach a terminal path, and a terminal's never reach a run.**
   - `terminal_write` refuses a pipe session.
   - `agentTabIn` skips run tabs.
   - `run_send` refuses a PTY session.

   Covered by T2 "terminal_write refuses a run", T9 "agentTabIn skips a run tab" and T3 "run_send refuses a PTY session".
2. **The whole tree dies on Stop, on tab close, on worktree removal and on quit.** Covered by T2 "stopping a pipe session kills its grandchild" and "sessions_under lists runs", and T4 (dev-server).
3. **Status ordering across the two channels.** A late `assistant` tool_use line never clears a hook's blocked. Covered by T8 "blocked survives a late tool_use".
4. **Reload.**
   - The replay is read again without notifying.
   - A replay that starts mid-line shows the "earlier steps" notice, not a throw.
   - The follow-ups (replayed user messages) come back.

   Covered by T7 and T10.
5. **Privacy of fixtures.** Covered by T6 "trim refuses output that still names a plugin".
6. **No run on the main checkout.** Covered by T3 "run_start refuses the main worktree" and T4.

---

### Task 1: The Claude run arguments (Rust, pure)

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/agent_runs.rs`
- Modify: `apps/desktop/src-tauri/src/commands/mod.rs` (add `pub(crate) mod agent_runs;` in alphabetical order, after `agent_permissions`)
- Modify: `apps/desktop/map/domains.mjs`: add `"commands/agent_runs.rs"` to `worktrees.rustModules` (`map/domains.mjs:580`, next to `commands/agent_permissions.rs`)

**Interfaces (produces):**
```rust
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunAgent { Claude }               // the per-CLI seam: slice 3 adds Codex here
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunLevel { Read, Write }
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RunLimits { pub max_turns: u32, pub max_budget_usd: Option<f64> }

pub(crate) const MAX_PROMPT_BYTES: usize = 256 * 1024;
pub(crate) fn parse_agent(s: &str) -> Result<RunAgent, String>;      // "claude" only
pub(crate) fn parse_level(s: &str) -> Result<RunLevel, String>;      // "read" | "write"
pub(crate) fn check_limits(max_turns: u32, budget: Option<f64>) -> Result<RunLimits, String>; // 1..=200, None or finite 0.01..=100
pub(crate) fn check_resume_id(id: &str) -> Result<(), String>;       // [0-9A-Fa-f-]{8,64}, never a leading '-'
pub(crate) fn check_message(text: &str) -> Result<String, String>;   // NULs stripped, non-blank, <= MAX_PROMPT_BYTES
/// One stream-json user message, newline-terminated, built with serde_json.
pub(crate) fn user_message_line(text: &str) -> String;
/// Every argument after the binary, in order. `settings` = terminal::agent_args' result.
pub(crate) fn claude_run_args(level: RunLevel, limits: &RunLimits, resume: Option<&str>, settings: &[String]) -> Vec<String>;
/// The flags a run needs from `claude --help` (the capability floor).
pub(crate) const CLAUDE_RUN_FLAGS: [&str; 5] = ["--input-format", "--permission-mode", "--max-budget-usd", "--replay-user-messages", "--disallowedTools"];
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)] #[serde(rename_all = "camelCase")]
pub(crate) enum LoginKind { Subscription, ApiKey, Unknown }
/// From `claude auth status --json`: only `authMethod` and `apiProvider` are read.
pub(crate) fn parse_auth_status(json: &str) -> LoginKind;
```

`claude_run_args` output, exactly in this order:
1. `-p --output-format stream-json --verbose --input-format stream-json --replay-user-messages`;
2. `--permission-mode acceptEdits` (Write), or `--permission-mode default --disallowedTools Edit Write MultiEdit NotebookEdit` (Read);
3. `--max-turns <n>`;
4. `--max-budget-usd <x with 2 decimals>` if set;
5. `--resume <id>` if set;
6. then `settings`.

- [ ] **Step 1: Write the failing tests** in `#[cfg(test)] mod tests` of `agent_runs.rs`:
  - `write_level_args`, `read_level_args`: the exact vectors above, with and without a budget.
  - `budget_has_two_decimals`: `2.0` becomes `"2.00"`.
  - `resume_goes_before_settings`.
  - `no_bare_and_no_prompt_in_args`: no argument equals `--bare`, `--allowedTools` or `--permission-prompts`.
  - `user_message_line_is_one_json_line`: text with `\n`, `"` and `\u{0}` gives a single line ending `\n` that parses back to `{"type":"user","message":{"role":"user","content":<text without NUL>}}`.
  - `check_resume_id` accepts a UUID; refuses `""`, `"-x"`, `"--settings"`, `"a b"`, 65 chars.
  - `check_limits` refuses 0 and 201 turns, NaN, `-1`, `100.01`; accepts `None`.
  - `check_message` refuses `"  \n"` and 256 KiB + 1.
  - `parse_auth_status`:
    - `{"authMethod":"claude.ai","apiProvider":"firstParty"}` gives `Subscription`;
    - `{"authMethod":"api_key"}` gives `ApiKey`;
    - `{"authMethod":"claude.ai","apiProvider":"bedrock"}` gives `ApiKey`;
    - garbage gives `Unknown`.
- [ ] **Step 2: Run** `cd apps/desktop/src-tauri && cargo test --lib agent_runs`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the functions. Comments state why each flag is there (Decision 7, the spike).
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs` and `cd apps/desktop && pnpm vitest run src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Claude run arguments and message format"`

### Task 2: Pipe sessions in the terminal registry (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/terminal.rs`
- Test: same file's `mod tests` (Unix), plus one `#[cfg(windows)]` smoke test that a pipe session ends when its job is terminated

**What changes, with verified anchors:**
- **The handle.** `PtyHandle` (`terminal.rs:19`) becomes `SessionHandle { io: SessionIo, cwd, leader, #[cfg(windows)] job }`:
  - `enum SessionIo { Pty { master, writer, child: Box<dyn portable_pty::Child + Send + Sync> }, Pipe { stdin: Arc<Mutex<Option<std::process::ChildStdin>>>, child: std::process::Child } }`;
  - helpers `try_reap(&mut self)`, `kill_leader(&mut self)`, `foreground_group(&self) -> Option<pid_t>` (Pipe: `None`).
- **Callers adapted:**
  - `close_sessions` (`:1293`), `session_groups` (`:1339`) and `session_members` (`:1358`) use the helpers;
  - `terminal_resize` (`:1196`) answers `Err("not a terminal")` for a pipe.
- **`terminal_write` (`:1178`)** answers `Err("a run takes messages through run_send")` for a pipe.
- **New `pub(crate) fn next_session_id() -> u64`** (wraps `NEXT_ID`, `:48`), so a run allocates its id before the spawn: the hook env needs it.
- **New `pub(crate) fn spawn_pipe_session(spec: PipeSpec, sink: EventSink) -> Result<(), String>`**, where `PipeSpec { id, cwd: PathBuf, kind: String, cmd: std::process::Command, first_stdin: Option<String> }`:
  - Unix `pre_exec(|| { libc::setsid(); Ok(()) })`;
  - stdin / stdout / stderr piped;
  - `record_spawned(pid, cwd)`; Windows `job::Job::assign(pid)`;
  - registers a `SessionRecord` (kind as given, size `(0, 0)`) and a `SessionHandle`;
  - writes `first_stdin` on its own thread (the `output_with_stdin` pattern, `ai.rs:682`);
  - starts the stdout reader, which delivers each line through `deliver_chunk` (`:633`, as one chunk ending `\n`). Lines are read with `read_capped_line` and capped at `RUN_LINE_CAP = 256 * 1024`; an over-cap line becomes `{"type":"gitwand/truncated","bytes":N}\n`. Invalid UTF-8 is decoded lossily;
  - starts the stderr reader, which delivers `{"type":"gitwand/stderr","line":…}` (2 KiB per line, 200 lines max, then one `{"type":"gitwand/stderr-cut"}`);
  - at stdout EOF: waits up to 1 s for the stderr thread; takes the handle out of `sessions()` (absent: GitWand stopped it, so code `None`), else `try_wait` up to 2 s (`exit_code` rule, `:978`); calls `agent_permissions::session_ended(id)`, then `deliver_exit` (`:646`).
- **New `pub(crate) fn read_capped_line(r: &mut impl BufRead, cap: usize) -> std::io::Result<Option<(Vec<u8>, usize)>>`:** the kept bytes and the full length; the rest of an over-cap line is read and discarded.
- **New `pub(crate) async fn stop_session(id: u64) -> Result<(), String>`:** removes the **handle only** (not the record) and runs `close_sessions(vec![h], true)` on a blocking thread. The record stays, so the exit reaches the sink and a later attach.
- **`list_sessions` (`:709`)** already lists every record: a pipe session is listed with its kind (`"run:claude"`).
- **`sessions_under`, `close_session_ids` and `terminal_close_all`** already iterate `sessions()`, so they take pipe sessions with no change beyond the type.

- [ ] **Step 1: Write the failing tests** (Unix, using a fake CLI written to a temp dir as an `sh` script):
  - `pipe_session_delivers_lines_in_order_then_exit`: the script prints 3 lines and exits 0. The sink gets 3 `Chunk`s, each one line ending in `\n`, then `Exit { code: Some(0) }`.
  - `pipe_session_writes_first_stdin`: the script is `read l; printf '%s\n' "$l"`. The echoed line arrives.
  - `over_cap_line_becomes_truncated_marker`: `head -c 300000 /dev/zero | tr '\0' a; echo`, then `echo ok`. You get the marker with `bytes: 300000`, then `ok`.
  - `stderr_lines_are_forwarded_as_json`: `echo warn >&2`. A chunk parses to `{"type":"gitwand/stderr","line":"warn"}`.
  - `stderr_is_capped_at_200_lines`.
  - `terminal_write_refuses_a_run`, and `terminal_resize_refuses_a_run`.
  - `stopping_a_pipe_session_kills_its_grandchild`: the script runs `sleep 300 & echo $!; wait`. `stop_session` kills the grandchild pid (reuse `wait_gone`, `:1864`). The sink still gets `Exit { code: None }`, and `list_sessions` lists the id as ended (`alive: false`) until attached.
  - `sessions_under_lists_a_pipe_session` and `close_session_ids_kills_a_pipe_session`.
  - `reattach_a_pipe_session_replays_its_lines`: detach, two more lines, then `attach_session`. One `Replay` holds all lines, with no duplicate (mirror `reattach_has_no_gap_and_no_duplicate`, `:2079`).
  - `pipe_session_env_has_hook_vars`: the script prints `$GITWAND_SESSION` and `${ANTHROPIC_API_KEY:-none}`. These env assertions run in Task 3, where the command is built; here, only the setsid check: `ps -o sid= -p $$` equals the leader pid.
  - `read_capped_line` unit tests on `Cursor`: exact cap, cap + 1, no final newline, `\r\n` kept as is.
- [ ] **Step 2: Run** `cargo test --lib terminal`. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the PTY path's behaviour byte-for-byte: every existing `terminal` test must pass unchanged.
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib terminal && cargo test --lib worktree_processes`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(terminal): pipe sessions in the session registry, for background runs"`

### Task 3: The run commands (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs`
- Modify: `apps/desktop/src-tauri/src/commands/ai.rs`. Make `help_mentions` (`ai.rs:1089`), `stdout_within` and `binary_identity` `pub(crate)`. Nothing on the one-shot path changes.
- Modify: `apps/desktop/src-tauri/src/lib.rs`:
  - register the four commands next to the terminal ones (`lib.rs:1487`, under a `// ── v4 background runs ──` comment);
  - add `pub fn runs_parity(action: &str, args: serde_json::Value)` beside `agent_permissions_parity` (`lib.rs:329`).
- Modify: `apps/desktop/src-tauri/examples/parity_probe.rs`: a `"runs"` command dispatching `{ action, ...args }` to `runs_parity`, as `"terminal"` does (`parity_probe.rs:327`).
- Modify: `apps/desktop/map/domains.mjs`: nothing more; the commands follow their module's domain.

**Interfaces (produces):**
```rust
#[derive(Serialize)] #[serde(rename_all = "camelCase")]
pub(crate) struct RunAgentInfo { installed: bool, supported: bool, login: LoginKind }
#[tauri::command] pub(crate) async fn run_agent_info(agent: String) -> Result<RunAgentInfo, String>;
#[tauri::command] pub(crate) fn run_start(
    task_path: String, agent: String, prompt: String, level: String,
    max_turns: u32, max_budget_usd: Option<f64>, resume: Option<String>,
    on_output: Channel<TerminalEvent>,
) -> Result<u64, String>;
#[tauri::command] pub(crate) fn run_send(id: u64, text: String) -> Result<(), String>;
#[tauri::command] pub(crate) async fn run_stop(id: u64) -> Result<(), String>;
/// Testable core of run_start: the binary is given, and the capability check injected.
pub(crate) fn start_run(spec: StartSpec, sink: EventSink) -> Result<u64, String>;
pub(crate) struct StartSpec { pub binary: String, pub task_path: String, pub agent: RunAgent, pub prompt: String,
  pub level: RunLevel, pub limits: RunLimits, pub resume: Option<String>, pub settings: Vec<String> }
/// The cwd a run may use: safe_repo_path(task_path, "."), a directory, a linked worktree.
pub(crate) fn run_cwd(task_path: &str) -> Result<PathBuf, String>;
```

The rules for `run_start`:
1. Parse and check every argument (Task 1).
2. `run_cwd(task_path)`. A linked worktree is one where `git rev-parse --path-format=absolute --git-dir` differs from `worktree::record::common_dir` (`worktree/record.rs:31`). Otherwise refuse: "Background runs work in a task's own worktree, not in the main checkout."
3. Resolve the binary with `resolve_claude_binary()` (`ai.rs:722`). If it is missing, use the terminal's install sentence (`terminal.rs:766`).
4. Run the floor check `help_mentions(&binary, AiCli::Claude, &["--help"], &CLAUDE_RUN_FLAGS)`:
   - `Some(false)`: "This Claude Code is too old for background runs. Update it (`claude update`) and try again.";
   - `None`: "GitWand could not check this Claude Code (`claude --help` failed)."
5. Build the command:
   - `id = terminal::next_session_id()`;
   - `crate::git::hidden_cmd(&binary)`;
   - remove `CLAUDE_AUTH_OVERRIDE_ENV`;
   - add `agent_hooks::hook_env(id)` (`agent_hooks.rs:100`);
   - set the cwd;
   - args: `claude_run_args(level, &limits, resume, &terminal::agent_args("claude", claude_hooks::global_hooks_current(), claude_hooks::launch_settings_path().as_deref()))` (`terminal.rs:1536`, `claude_hooks.rs:427/438`).
6. Spawn: `spawn_pipe_session(PipeSpec { id, cwd, kind: "run:claude", cmd, first_stdin: Some(user_message_line(&prompt)) }, sink)`.

The other commands:
- `run_send`: `check_message`, then the session must be a live pipe ("session not found" / "not a run" otherwise). Write `user_message_line` under the stdin lock, cloned out of the registry lock as `terminal_write` does.
- `run_stop`: `terminal::stop_session(id)`.
- `run_agent_info`:
  - `installed` = binary found;
  - `supported` = the floor check is `Some(true)`;
  - `login` = `parse_auth_status` of `claude auth status --json`, run with the run's environment (`hidden_cmd` minus the auth vars, 10 s, stdout only), cached 5 min per binary identity (`binary_identity` as `claude_caps`).
- `runs_parity`:
  - `"claude-args" {level, maxTurns, maxBudgetUsd, resume, settings}` gives `{ args }`;
  - `"user-message" {text}` gives `{ line }`;
  - `"auth-kind" {json}` gives `{ login }`.

- [ ] **Step 1: Write the failing tests**, on real repositories: `git init` a main checkout with a commit, `git worktree add` a task. The fake `claude` is a temp `sh` script.
  - `run_cwd_refuses_the_main_checkout_and_a_plain_dir`; `run_cwd_accepts_a_linked_worktree`; `run_cwd_refuses_dotdot` (`<task>/../x`).
  - `start_run_writes_the_prompt_on_stdin_and_never_in_argv`: the fake prints `"$@"` to a file and `cat`s one stdin line to stdout. The argv file does not contain the prompt; the stdout line is the user message.
  - `start_run_strips_api_keys_and_sets_hook_env`: with `ANTHROPIC_API_KEY=x` set in the test process (restored after), the fake prints `${ANTHROPIC_API_KEY:-none}` and `$GITWAND_SESSION`. Expect `none` and the returned id.
  - `start_run_refuses_an_old_cli`: the injected floor check returns `Some(false)`, so the error names `claude update`.
  - `run_send_writes_a_follow_up`: the fake `cat`s stdin. After `run_send(id, "next")`, a second user-message line arrives.
  - `run_send_refuses_a_pty_session` (open a `/bin/sh` PTY session through `spawn_session`) and `run_send_refuses_an_unknown_id`.
  - `run_stop_ends_the_run_and_keeps_its_record`.
  - `runs_parity_claude_args` returns the Task 1 vector.
- [ ] **Step 2: Run** `cargo test --lib agent_runs`. Expected: FAIL.
- [ ] **Step 3: Implement**, and register in `lib.rs`.
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs && cargo test --lib terminal && cargo build --example parity-probe`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): run_start, run_send, run_stop and run_agent_info"`

### Task 4: The dev-server mirror and its parity test

**Files:**
- Create: `apps/desktop/dev-runs.mjs`. Pure: `claudeRunArgs(opts)`, `userMessageLine(text)`, `checkResumeId`, `checkLimits`, `checkMessage`, `authKind(json)`. Process: `spawnRun({ program, args, cwd, env, firstStdin })` returns an adapter with the `devPtyTrack` interface (`onData(cb)` per line, `onExit(cb)`, `kill()`), plus `run: true` and `send(line)`. Spawn with `detached: true` (own process group); the stdout line splitting applies the same 256 KiB cap and marker, and stderr is forwarded as JSON lines with the same caps. `kill()` sends `process.kill(-pid, "SIGHUP")`, then `SIGKILL` after 500 ms.
- Modify: `apps/desktop/dev-server.mjs`:
  - routes `GET /api/run-agent-info`, `POST /api/run-start` (JSON body `{taskPath, agent, prompt, level, maxTurns, maxBudgetUsd, resume}`, answers `{id}`; the prompt is never in a URL), `POST /api/run-send` and `POST /api/run-stop`;
  - `/api/run-start` checks a linked worktree with the same check `devStopProcessesIn` uses (`dev-worktree-processes.mjs`), env `{ ...claudeSpawnEnv, ...agentHookEnv(id) }` (`dev-server.mjs:741`, `:669`), args `claudeRunArgs(...)` + `claudeLaunchArgs()` (`:674`), tracked by `devPtyTrack(id, adapter, { cwd, kind: "run:claude", cols: 0, rows: 0 }, req, res)` with a null sink until `/api/terminal-attach` (adapt `devPtyTrack` (`:2530`) to accept no stream: a `null` `req` / `res` leaves `sink` null and arms the idle timer);
  - `/api/run-stop` calls `entry.proc.kill()` and **keeps** the entry, so its exit moves it to `devEndedPtys`;
  - `/api/terminal-write` answers 409 `{error: "a run takes messages through run_send"}` when `entry.proc.run`; `/api/terminal-resize` ignores a run.
- Create: `apps/desktop/tests/parity/runs.test.mjs`
- Test helper: `apps/desktop/tests/parity/fixtures/fake-claude.mjs`, a Node script named `claude` in a temp `bin/` put first on the dev-server's `PATH`. It answers `--help` with a text naming `CLAUDE_RUN_FLAGS`, `auth status --json` with `{"authMethod":"claude.ai","apiProvider":"firstParty"}`, and otherwise prints a 3-line stream (init, assistant text, result) for each stdin user message, echoing the message (`--replay-user-messages`).

- [ ] **Step 1: Write the failing tests** in `runs.test.mjs`:
  - Args parity: for 6 cases (read/write × budget/none × resume/none), `runProbe("runs", {action: "claude-args", …}).value.args` deep-equals `claudeRunArgs(…)`. The same holds for `user-message` (text with quotes, newlines, NUL) and `auth-kind`.
  - Dev routes, against `startDevServer({ env: { PATH: fakeBin + ":" + process.env.PATH } })`, on a temp repository with a linked worktree:
    - `/api/run-start` on the main checkout answers 400 with the "own worktree" sentence;
    - on the worktree it answers `{id}`;
    - `/api/terminal-attach?id=` replays the echoed user message, then the init, text and result lines;
    - `/api/terminal-list` lists `{kind: "run:claude", alive: true}`;
    - `/api/run-send` makes a second result line arrive;
    - `/api/terminal-write` answers 409;
    - `/api/run-stop` delivers `{eof, code: null}` on the attached stream;
    - after detaching and stopping, the list shows the id ended once.
- [ ] **Step 2: Run** `cd apps/desktop && pnpm test:parity -- runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test:parity -- runs terminal-reattach dev-terminal-sessions`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): dev-server routes for background runs, with parity"`

### Task 5: Typed wrappers and the registry

**Files:**
- Create: `apps/desktop/src/utils/backend-runs.ts`. Lazy; imported only by workspace code, never re-exported from `backend.ts`.
- Modify: `apps/desktop/src/utils/commandRegistry.ts`: `run_agent_info: { route: "/api/run-agent-info" }`, `run_send: { route: "/api/run-send" }`, `run_start: { route: "/api/run-start" }`, `run_stop: { route: "/api/run-stop" }` (alphabetical, near `terminal_*`, `commandRegistry.ts:344`).
- Modify: `apps/desktop/map/domains.mjs`: `"utils/backend-runs.ts"` in `worktrees.files`, next to `utils/backend-agent.ts` (`:570`).
- Test: `apps/desktop/src/utils/__tests__/backendRuns.test.ts`

**Interfaces (produces):**
```ts
export type RunLevel = "read" | "write";
export type LoginKind = "subscription" | "apiKey" | "unknown";
export interface RunAgentInfo { installed: boolean; supported: boolean; login: LoginKind }
export interface RunStartOptions {
  taskPath: string; agent: "claude"; prompt: string; level: RunLevel;
  maxTurns: number; maxBudgetUsd: number | null; resume: string | null;
  onExit?: (code: number | null) => void;
}
export function runAgentInfo(agent: "claude"): Promise<RunAgentInfo>;
/** Resolves with the session id. Tauri: a Channel (dispatchTerminalEvent from utils/terminalEvents.ts).
 *  dev:web: POST /api/run-start, then devPtyStream("/api/terminal-attach", …) with the replay fed to onOutput (it is all new to this page). */
export function runStart(o: RunStartOptions, onOutput: (chunk: string) => void): Promise<number>;
export function runSend(id: number, text: string): Promise<void>;
export function runStop(id: number): Promise<void>;
```

- [ ] **Step 1: Write the failing test.** `backendRuns.test.ts` checks, in dev mode (with `isTauri()` false, `fetch` and `EventSource` stubbed at the HTTP boundary, as the existing `backend-*` tests do):
  - `runStart` POSTs the prompt in the body and never in a URL;
  - it then opens `/api/terminal-attach?id=<id>`;
  - an `{error}` body rejects with that sentence.
- [ ] **Step 2: Run** `pnpm vitest run src/utils/__tests__/backendRuns.test.ts src/utils/__tests__/commandRegistry.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Build the Tauri Channel locally from `dispatchTerminalEvent` (`utils/terminalEvents.ts:15`), so nothing new is exported from `backend.ts`.
- [ ] **Step 4: Run** the two files and `src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): typed wrappers for the run commands"`

### Task 6: Trimmed fixtures and the trimming script

**Files:**
- Create: `apps/desktop/scripts/run-fixture.mjs`
- Create: `apps/desktop/src/workspace/runReaders/__fixtures__/claude/*.jsonl`
- Create: `apps/desktop/src/workspace/runReaders/__tests__/runFixture.test.ts`

`run-fixture.mjs` has two modes:
- `node scripts/run-fixture.mjs trim <raw.jsonl> <out.jsonl>`.
- `node scripts/run-fixture.mjs record <name> --prompt <text> [--level write|read] [--max-turns n] [--follow-up <text>]`:
  - makes a throwaway repository under `$TMPDIR` with `hello.txt` and a linked worktree;
  - runs `claude` with `claudeRunArgs` from `dev-runs.mjs` (so the fixture is what GitWand sends);
  - writes the prompt, and the follow-up after the first `result`, as stream-json on stdin;
  - closes stdin after the last `result`;
  - trims into `src/workspace/runReaders/__fixtures__/claude/<name>.jsonl`.

  It prints that a recording uses the subscription or API budget.

Trimming rules (export `trimRun(lines: string[], ctx: { cwd: string; home: string; user: string }): string[]`):
- `system/init`:
  - `tools` keeps only Claude Code's built-in names (`Read, Write, Edit, MultiEdit, NotebookEdit, Bash, Glob, Grep, LS, WebFetch, WebSearch, Task, Agent, TodoWrite`); anything else, including every `mcp__*`, is dropped and replaced by one `"<cut: N tools>"`;
  - `mcp_servers`, `slash_commands`, `terminal_slash_commands`, `agents`, `skills`, `plugins`, `plugin_warnings` and `memory_paths` become `["<cut: N>"]` (or `{}`);
  - `messaging_socket_path` becomes `null`.
- `system/hook_started|hook_response`: `hook_name` keeps its event part (`SessionStart:startup`); `output`, `stdout` and `stderr` become `"<cut>"`.
- `rate_limit_event`: the keys of `usageScopes.others` become `scope-1…`.
- Every string, recursively:
  - `ctx.cwd` and its `realpath` become `/repo`; `ctx.home` becomes `/home`;
  - `session_id` becomes `00000000-0000-4000-8000-000000000001`;
  - `uuid` becomes `00000000-0000-4000-8000-0000000000NN` (in order);
  - `msg_*`, `req_*` and `toolu_*` ids map to `msg_N`, `req_N` and `toolu_N`, consistently: `tool_use.id`, `tool_result.tool_use_id`, `permission_denied.tool_use_id`, `permission_denials[].tool_use_id`, the keys of `wire_tool_inputs` and `tool_result_meta[].id`;
  - `signature` becomes `"sig"`; `timestamp` / `written_at` become `2026-12-18T12:00:00.000Z` + N seconds.
- **Guard:** before writing, collect every name from the raw init's lists, plus `ctx.home`, `ctx.user` and `ctx.cwd`. If any appears anywhere in the output, throw `"trimmed output still contains <kind>"` (the name itself is never printed).

Fixtures to commit:
- `allow-deny.jsonl`: trimmed from the spike's `a.jsonl` (`/private/tmp/claude-501/s/692700990223/scratchpad/spike/a.jsonl`, if still present). Otherwise record it with `--level read` and a prompt that writes a file: the deny then comes from `--disallowedTools` (a `decision_reason_type` of `rule`, not `hook`). This is acceptable; note which in the fixture's sidecar `.md`.
- `read-write-denied.jsonl`: from `headless/claude/out.jsonl` if present, else recorded.
- `bash-edit.jsonl`: recorded. The prompt reads `hello.txt`, runs `ls`, and edits `hello.txt`. It exercises Bash, Edit and `structuredPatch`.
- `follow-up.jsonl`: recorded with `--follow-up`. Check that it has two `result`s and that the replayed user messages are in the stream (Decision 7). If `--replay-user-messages` does **not** echo them, write that in the sidecar, and the store keeps the instruction and follow-ups from what it sent (T10 covers both).
- `max-turns.jsonl`: recorded with `--max-turns 1` and a two-step prompt (`result.subtype: "error_max_turns"`).
- Hand-written: `unknown-and-missing.jsonl` (an unknown `type`, an `assistant` with no `message`, a `result` with no `usage`, a line that is not JSON); `cut-start.jsonl` (the first line is the tail of a long JSON line); `crash.jsonl` (init, a tool_use, then `{"type":"gitwand/stderr","line":"Error: boom"}` and no `result`); `truncated.jsonl` (a `gitwand/truncated` marker in place of a `user` line).

- [ ] **Step 1: Write the failing test** in `runFixture.test.ts` (node, importing `trimRun` from the script):
  - a synthetic raw stream whose init lists `plugins: [{name: "secret-plugin"}]` and `mcp_servers: [{name: "private-srv"}]`, a hook `stdout` holding `/Users/someone/x`, and a `toolu_ABC` referenced in three places. The output contains neither name nor `/Users/someone`; `toolu_1` appears 3 times; parsing every line succeeds;
  - "trim refuses output that still names a plugin": a plugin name planted in an assistant text. `trimRun` throws, and the message does not contain the name;
  - every committed fixture parses (hand-written ones excepted, as listed) and contains no `/Users/`, `/home/` other than `/home` as a whole segment, or `@`-emails.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders/__tests__/runFixture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the script; trim or record the fixtures; read each one before committing.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** the script, the fixtures and their sidecars. `git commit -m "test(runs): trimmed Claude run fixtures and the trimming script"`

### Task 7: The Claude reader (pure)

**Files:**
- Create: `apps/desktop/src/workspace/runReaders/types.ts`
- Create: `apps/desktop/src/workspace/runReaders/claude.ts`
- Create: `apps/desktop/src/workspace/runReaders/index.ts`: `readerFor(agent: "claude"): RunReader`. This is the seam slice 3 extends.
- Modify: `apps/desktop/map/domains.mjs`: `"workspace/runReaders/*.ts"` in `shell.files`
- Test: `apps/desktop/src/workspace/runReaders/__tests__/claude.test.ts`

**Interfaces (produces):**
```ts
export type RunOutcome = "done" | "limit-turns" | "limit-budget" | "error";
export type RunItem =
  | { op: "start"; sessionId: string | null; model: string | null; permissionMode: string | null;
      apiKeySource: string | null; cwd: string | null; additionalDirs: string[] }
  | { op: "message"; id: string; role: "assistant" | "user"; text: string }
  | { op: "tool"; toolId: string; name: string; summary: string; path: string | null }
  | { op: "toolResult"; toolId: string; ok: boolean; output: string; outputTruncated: boolean;
      file: { path: string; change: "add" | "modify" } | null }
  | { op: "denied"; toolId: string | null; tool: string; reason: string }
  | { op: "rateLimit"; window: string | null; utilization: number | null; status: string | null }
  | { op: "end"; outcome: RunOutcome; subtype: string; text: string; turns: number | null;
      durationMs: number | null; costUsd: number | null; denials: number;
      tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null }
  | { op: "notice"; code: "stderr" | "stderr-cut" | "truncated" | "cut"; text: string }
  | { op: "unknown"; type: string | null; raw: string };   // raw capped at 2 KiB
export type RunReader = (line: string, ctx: { first: boolean }) => RunItem[];
```

Rules:
- Never throws. A line that is not JSON gives `[{op: "notice", code: "cut"}]` when `ctx.first`, else `unknown`.
- `system/init` gives `start`. `system/hook_*` gives `[]`. `system/permission_denied` gives `denied` (reason from `decision_reason`, then `message`).
- `assistant`: one item per content block. `text` gives `message` (its `message.id` + block index); `tool_use` gives `tool`; `thinking` gives nothing.
- `user`:
  - a string `content`, or a text block, gives `message` with role user: the replayed instruction or follow-up;
  - a `tool_result` gives `toolResult`, with `ok = !is_error`, `output` as text (array content joined, capped at 64 KiB with `outputTruncated`), and `file` from `tool_use_result.type` (`create` gives add, `update` gives modify) with `filePath`.
- `rate_limit_event` gives `rateLimit` (the `rateLimitType` window and its `unifiedWindows[…].utilization`).
- `result` gives `end`. The outcome comes from `subtype`: `success` and `!is_error` give `done`; `error_max_turns` gives `limit-turns`; `error_max_budget_usd` gives `limit-budget`; anything else gives `error`. `denials` is `permission_denials.length`; `tokens` comes from `usage`, its fields defaulting to 0.
- The `gitwand/stderr`, `gitwand/stderr-cut` and `gitwand/truncated` markers give `notice`.
- Tool summary:
  - Read / Write / Edit / MultiEdit / NotebookEdit: `input.file_path` (or `notebook_path`), and `path` is set;
  - Bash: the first line of `input.command`, 200 chars max;
  - Glob / Grep: `input.pattern`; WebFetch: `input.url`; WebSearch: `input.query`; Task / Agent: `input.description`;
  - otherwise the tool name plus compact JSON of the input, 200 chars max.

  The summary is plain text, with control characters stripped (reuse `stripHidden` from `utils/agentPermissions.ts`).

- [ ] **Step 1: Write the failing tests**, one per fixture:
  - `allow-deny`: a Write `tool` then its `toolResult` with `file: {path: "/repo/world.txt", change: "add"}`; a second Write, then `denied` (its reason), then an error `toolResult`; then `end` `{outcome: "done", turns: 3, denials: 1}`.
  - `bash-edit`: Bash summary = the command; Edit gives a `modify` file.
  - `max-turns` gives `limit-turns`. `follow-up` gives two `end`s and the user messages (or none, as the sidecar says).
  - `unknown-and-missing`: an `unknown` for the unknown type; no throw for the missing `message` and `usage`; `end.tokens === null`.
  - `cut-start`: the first line gives a `notice` `cut`.
  - `crash`: a `notice` `stderr`, and no `end`.
  - Every fixture: `readerFor("claude")` never throws on any line, including each line cut at 10 random offsets (seeded).
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same, plus `appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Claude stream reader"`

### Task 8: Run state and status rules (pure)

**Files:**
- Create: `apps/desktop/src/workspace/runState.ts`
- Modify: `apps/desktop/src/utils/agentStatus.ts`: `StatusSource` gains `"run"` (`agentStatus.ts:5`); add `applyRun(s: StatusState, reading: RunReading, now: number): StatusState`.
- Modify: `apps/desktop/src/workspace/agentAttention.ts`: `notificationFor` (`:53`) and `agentEntryFor` (`:69`) accept `source === "run"`.
- Modify: `apps/desktop/map/domains.mjs` (`workspace/runState.ts` in `shell.files`)
- Test: `apps/desktop/src/workspace/__tests__/runState.test.ts`, `apps/desktop/src/utils/__tests__/agentStatus.test.ts` (extend it, or create it if absent), `apps/desktop/src/workspace/__tests__/agentAttention.test.ts` (extend it)

**Interfaces (produces):**
```ts
// agentStatus.ts
export type RunReading = "activity" | "toolCall" | "toolDone" | "end";
// exited: unchanged. "end" → yourTurn. "toolCall" → working, unless blocked (stays blocked).
// "activity" | "toolDone" → working (from blocked too: toolDone is a tool_result / permission_denied).
export function applyRun(s: StatusState, r: RunReading, now: number): StatusState;

// runState.ts
export type RunStep =
  | { kind: "message"; id: string; role: "assistant" | "user"; text: string }
  | { kind: "tool"; id: string; name: string; summary: string; path: string | null;
      status: "running" | "done" | "failed" | "denied"; output: string; outputTruncated: boolean }
  | { kind: "file"; id: string; path: string; rel: string | null; change: "add" | "modify" }   // rel null: outside the task
  | { kind: "denied"; id: string; tool: string; reason: string }
  | { kind: "end"; id: string; outcome: RunOutcome; text: string; turns: number | null; durationMs: number | null;
      costUsd: number | null; denials: number;
      tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null }
  | { kind: "notice"; id: string; code: "stderr" | "stderr-cut" | "truncated" | "cut" | "mode" | "extraDirs" | "unbudgetedApiKey"; text: string }
  | { kind: "unknown"; id: string; type: string | null; raw: string };
export interface RunState {
  agent: "claude"; taskPath: string; level: RunLevel; maxTurns: number; maxBudgetUsd: number | null;
  steps: RunStep[];                 // capped at 3000; the oldest go first, with one "cut" notice kept at the head
  sessionId: string | null; model: string | null; apiKeySource: string | null; cwd: string | null;
  rateLimit: { window: string | null; utilization: number | null } | null;
  lastEnd: Extract<RunStep, { kind: "end" }> | null;
  stopRequested: boolean;
}
export function newRunState(o: Pick<RunState, "agent" | "taskPath" | "level" | "maxTurns" | "maxBudgetUsd">): RunState;
/** Applies the reader's items; returns the status reading to commit, if any. Mutates `state`. */
export function applyItems(state: RunState, items: RunItem[]): RunReading | null;
/** How a run whose process ended reads: from its last end, the stop request and the exit code. */
export function exitOutcome(state: RunState, code: number | null):
  "stopped" | "crashed" | "ended" | RunOutcome;
```

The `applyItems` rules:
- `start`:
  - sets `sessionId` / `model` / `apiKeySource` / `cwd`;
  - adds a `mode` notice when `permissionMode` differs from `acceptEdits` (write) or `default` (read);
  - adds an `extraDirs` notice when `additionalDirs` is not empty;
  - adds an `unbudgetedApiKey` notice when `apiKeySource` is not `"none"` and `maxBudgetUsd === null`.
- `tool` adds a running tool step.
- `toolResult` updates that step (`done` / `failed`). If it carries a `file`, it adds a `file` step whose `rel` is `path` relative to `state.cwd ?? taskPath` when inside it (`isUnderPath`, `utils/paths.ts`), else `null`.
- `denied` marks the step `denied` and adds a `denied` step.
- `end` adds an `end` step and sets `lastEnd`.
- The reading returned is the strongest of the items: any `end` gives `"end"`; a `toolResult` or `denied` gives `"toolDone"`; a lone `tool` gives `"toolCall"`; anything else gives `"activity"`; no items gives `null`.

`exitOutcome`: `stopRequested` gives `"stopped"`; else `lastEnd` gives its outcome; else code `0` gives `"ended"`; else `"crashed"`.

- [ ] **Step 1: Write the failing tests:**
  - `applyRun`:
    - "blocked survives a late tool_use": a hook-blocked state plus `toolCall` stays blocked;
    - "toolDone clears blocked"; "end gives yourTurn"; "exited is final";
    - "activity after yourTurn is working" (a follow-up started).
  - `applyItems` on the parsed `allow-deny` fixture: 2 tool steps, 1 file step `rel: "world.txt"` (cwd `/repo`), 1 denied step, 1 end. A file outside `/repo` gets `rel: null`.
  - The notices for a forced mode, extra dirs, and an unbudgeted API key.
  - The 3000-step cap keeps the newest and one `cut` notice first.
  - `exitOutcome` covers each branch.
  - `agentEntryFor({next: "yourTurn", source: "run"})` gives `"your-turn"`; `notificationFor` with source `"run"` behaves as with `"hook"`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus `src/composables/__tests__/useAgentStatus.test.ts` and `src/workspace/__tests__/useAgentAttention.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): run steps, outcomes and the run status source"`

### Task 9: The "run" tab type

**Files:**
- Modify: `apps/desktop/src/composables/useTerminalSessions.ts` (**main chunk**: keep the growth under ~120 B):
  - `TerminalTabType` (`:48`) gains `"run"`;
  - `AgentType` (`:49`) becomes `Exclude<TerminalTabType, "shell" | "setup" | "run">`;
  - in `openTab` (`:399`), `agentSeen` for `"run"` is `"claude"`. Generalise: a new optional `OpenTabOptions.agent?: AgentType`, used when the type is `"run"`;
  - in `endLive` (`:538`), add `|| tab.type === "run"` to the no-pending-close condition.
- Modify: `apps/desktop/src/workspace/taskSummary.ts` (`:43`): the agent of a run tab is `t.agentSeen`.
- Modify: `apps/desktop/src/workspace/sessionChrome.ts` (`:9`, `:14`): `tabAgent` and `liveAgentType` read a run's agent from `agentSeen`.
- Modify: `apps/desktop/src/workspace/turnCapture.ts` (`:243`): same.
- Modify: `apps/desktop/src/workspace/agentTab.ts` (`:37`): `agentTabIn` skips `tab.type === "run"`.
- Modify: `apps/desktop/src/composables/terminalRestore.ts` (`:26`): `typeForKind("run:claude")` gives `{ type: "run", readOnly: true, agentSeen: "claude" }`, and `attachExisting` passes that `agentSeen` in the look.
- Modify: `apps/desktop/src/workspace/useUnclaimedSessions.ts` (`:28`): a `run:<agent>` kind is named with `tw("run.tabTitleUnclaimed", agentName)`.
- Modify: `apps/desktop/src/utils/terminalTabRecord.ts`: nothing; `type: "run"` and `agentSeen` are already saved.
- Fix every other compile error `vue-tsc` reports from the `AgentType` change the same way: a run's agent is `agentSeen`. Do not widen `AgentType`.
- Test: extend `src/workspace/__tests__/taskSummary.test.ts`, `agentTab.test.ts` and `sessionChrome.test.ts`, `src/composables/__tests__/useTerminalSessions.exit.test.ts` and `terminalRestore.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - `summarizeSessions` with a live run tab (`agentSeen: "claude"`, status yourTurn) gives `agents: ["claude"]`, `status: "yourTurn"`, and the run's `tabId`;
  - "agentTabIn skips a run tab": a run tab used last and a claude terminal gives the terminal; only a run tab gives null;
  - a run tab that exits with code 0 is not closed after being seen (`pendingClose` untouched);
  - `typeForKind("run:claude")`, and a restored run tab, have `type: "run"` and `agentSeen: "claude"`;
  - `tabAgent` of a run tab gives `"claude"`.
- [ ] **Step 2: Run** those files. Expected: FAIL.
- [ ] **Step 3: Implement.** Run `pnpm vue-tsc --noEmit -p tsconfig.json` (build `packages/core` first if `dist` is missing) and fix what it lists.
- [ ] **Step 4: Run** the files and `pnpm vitest run src/workspace src/composables`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): a Run tab type in the session model"`

### Task 10: The run store (`useRuns`) and run records

**Files:**
- Create: `apps/desktop/src/workspace/runRecords.ts`
- Create: `apps/desktop/src/workspace/useRuns.ts`
- Modify: `apps/desktop/src/composables/useAgentStatus.ts`: add `export function applyRunToTab(scope: string, tabId: number, reading: RunReading, message?: string, replay = false): void`. It uses `stateOf`, `applyRun` and `commit` (`:83`) with source `"run"`, mirroring `applyOscToTab`.
- Modify: `apps/desktop/map/domains.mjs` (both files in `shell.files`)
- Test: `apps/desktop/src/workspace/__tests__/runRecords.test.ts`, `apps/desktop/src/workspace/__tests__/useRuns.test.ts`

**Interfaces (produces):**
```ts
// runRecords.ts — localStorage "gitwand-runs" {v:1, runs}, 30 days, 100 newest; sessionStorage "gitwand-run-tabs" {[backendSessionId]: recordId}
export interface RunRecord {
  id: string; taskPath: string; agent: "claude"; title: string;   // first line of the instruction, 80 chars
  level: RunLevel; maxTurns: number; maxBudgetUsd: number | null;
  startedAt: number; claudeSessionId: string | null;
  endedAt: number | null; outcome: ReturnType<typeof exitOutcome> | "gitwand-closed" | null;
  turns: number | null; costUsd: number | null; dismissed: boolean;
}
export function createRunRecords(deps: { local: Pick<Storage,"getItem"|"setItem">; session: Pick<Storage,"getItem"|"setItem">; now(): number }): {
  all(): readonly RunRecord[];
  add(r: Omit<RunRecord, "id">): RunRecord;
  update(id: string, patch: Partial<RunRecord>): void;
  linkSession(backendId: number, recordId: string): void;
  recordForSession(backendId: number): RunRecord | null;
  /** After restore: records with endedAt null and no live run tab become "gitwand-closed". */
  settleOrphans(liveRecordIds: ReadonlySet<string>): void;
  /** The task's runs with no tab, last 24 h, not dismissed, newest first, at most 3. */
  continuable(taskPath: string, liveRecordIds: ReadonlySet<string>): RunRecord[];
};

// useRuns.ts — module-level store, lazy (workspace chunk)
export interface RunDeps {
  start: typeof runStart; send: typeof runSend; stop: typeof runStop;
  sessions: ReturnType<typeof useTerminalSessions>;
  records: ReturnType<typeof createRunRecords>;
  applyStatus: typeof applyRunToTab;
}
export function useRuns(deps?: Partial<RunDeps>): {
  /** The state of a run tab (reactive); created and fed on first call. */
  stateOf(scope: string, tab: TerminalTab): RunState;
  /** Called by the workspace for every run tab it lists: attaches the feed once (attachTerminal). */
  ensureFed(scope: string, tab: TerminalTab): void;
  startRun(o: { scope: string; taskPath: string; prompt: string; level: RunLevel; maxTurns: number;
    maxBudgetUsd: number | null; resumeOf?: RunRecord }): Promise<TerminalTab>;
  sendFollowUp(tab: TerminalTab, text: string): Promise<void>;
  stopRun(tab: TerminalTab): Promise<void>;
  records: ReturnType<typeof createRunRecords>;
};
```

The rules:
- **`startRun`** calls `sessions.openTab(scope, taskPath, (id, chunk) => { routeOutput(id, chunk); sessions.notifyOutput(scope) }, { type: "run", agent: "claude", title: <first line of the prompt, 40 chars>, readOnly: true, spawn: (onChunk, onExit) => start({...}, onChunk) })`. It then creates the record, links it to the backend id, and calls `ensureFed`. A resumed run reuses the record's level and limits by default and stores a new record pointing at the same `claudeSessionId`.
- **`ensureFed`**:
  - calls `attachTerminal(tab.id, (chunk, replay) => …)`;
  - splits the chunk into lines, with a carry per tab;
  - reads each line (`ctx.first` for the very first line this page sees on that tab);
  - runs `applyItems`;
  - on a non-null reading, calls `applyStatus(scope, tab.id, reading, endSentence, replay)`.
  - On `start` it writes `claudeSessionId` to the record; on `end`, `turns` and `costUsd`.
  - On a reattached tab whose record is unknown (adopted), it creates the record from the first `start`.
- **Instruction and follow-ups:** if the `follow-up` fixture shows no replayed user messages (Task 6 sidecar), `startRun` and `sendFollowUp` add the user `message` step themselves. If it shows them, they add nothing, and a test pins that it appears once.
- **The tab's exit** is watched through `onTabExit` and the tab's `alive`:
  - the record's `endedAt` and `outcome` are set from `exitOutcome`;
  - a `crashed` exit adds the stderr-backed notice "The run ended unexpectedly".
- **`stopRun`** sets `stopRequested`, then calls `stop(tab.sessionId)`.
- **`sendFollowUp`** refuses unless the tab is alive and its status is `yourTurn` or `idle`.
- **Reattached tabs** are fed with `replay: true` for the replay: steps are rebuilt, and no notification fires.

- [ ] **Step 1: Write the failing tests.** Inject fake `start` / `send` / `stop`: a `start` that hands back an id and lets the test push fixture lines through `onChunk`. Use the real `useTerminalSessions`, with `__resetForTests`.
  - "steps and status from a fixture": push `allow-deny`. The steps match T8's; `applyStatus` saw `activity`… then `end`; the record has `claudeSessionId` and `turns: 3`.
  - "a chunk split mid-line is joined".
  - "a replay notifies nothing": `ensureFed` on a tab whose buffered output is flagged replay passes `replay: true`.
  - "stop gives stopped": `stopRun`, then the exit with code null. The record outcome is `stopped`.
  - "exit without result gives crashed".
  - "follow-up refused while working".
  - "the instruction shows once" (per the sidecar's finding).
  - `runRecords`:
    - prune by age and count;
    - `settleOrphans` marks `gitwand-closed`;
    - `continuable` excludes linked live records, dismissed ones and ones older than 24 h, and returns at most 3;
    - storage that throws is tolerated.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus `useAgentStatus.test.ts` and `terminalOutput.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the run store, its records and its status"`

### Task 11: Run limits in settings

**Files:**
- Modify: `apps/desktop/src/composables/useSettings.ts`:
  - the `AppSettings` interface, after `workspacePreview` (`:501`): `runMaxTurns: number` and `runMaxBudgetUsd: number`, with doc comments;
  - the defaults (`:614`): `runMaxTurns: 30` and `runMaxBudgetUsd: 2`. **Main chunk**: two short defaults only.
- Modify: `apps/desktop/src/components/SettingsPanel.vue`:
  - the local `Settings` interface (`:297`) and its defaults (`:403`);
  - in the Preview section (`:2003`), two number fields: "Background runs: turn limit" (1–200) and "Dollar limit with an API key" (0.01–100). The hint says: "Runs on a Claude subscription have no dollar limit; usage counts against your subscription's windows."
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`: `settings.runMaxTurns`, `settings.runMaxTurnsHint`, `settings.runMaxBudget` and `settings.runMaxBudgetHint`.
- Test: extend the existing settings tests (`src/composables/__tests__/useSettings*.test.ts`: the defaults and a load of stored settings without the fields give the defaults), and `SettingsPanel` if a test of the Preview section exists.

- [ ] **Step 1: Write the failing tests** (defaults; out-of-range stored values are clamped on read, as other numeric settings are, if such a clamp exists; otherwise the form clamps, T12).
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** both files in this one commit (AGENTS.md), with the 5 dictionaries.
- [ ] **Step 4: Run** the settings tests and `pnpm vue-tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): turn and dollar limits for background runs in settings"`

### Task 12: The launch form

**Files:**
- Create: `apps/desktop/src/workspace/RunLaunchForm.vue`, inside `BaseModal`'s workspace frame (as `NewTaskDialog.vue`)
- Create: `apps/desktop/src/workspace/runLaunch.ts`, pure: `formDefaults(settings, info, resumeOf)` and `formRefusal(form, info)`
- Modify: `apps/desktop/src/locales/workspace/*.ts`
- Modify: `apps/desktop/map/domains.mjs`: both files, and a `FATES` entry: `"workspace/RunLaunchForm.vue": { fate: "keep", note: "Starts or continues a background run in a task.", reviewed: false }`
- Test: `apps/desktop/src/workspace/__tests__/runLaunch.test.ts` (node), `apps/desktop/src/workspace/__tests__/RunLaunchForm.test.ts` (jsdom)

**Props / emits:** `{ task: Task; resumeOf?: RunRecord | null }`, `start: [RunStartRequest]`, `cancel: []`.

The form is read top to bottom:
1. **Instruction:** a textarea, required, autofocused. Its placeholder is "What should Claude Code do in this task?" (continue: "What should it do next?").
2. **Agent:** a select with one option, Claude Code, and its icon. A line under it says "Codex, Vibe and OpenCode come later." (`run.agentsLater`).
3. **Level:** two radios, in words:
   - "May change files in this task" (default; hint: "Edits inside this task's worktree go through. Anything else (commands, files elsewhere) asks you first.");
   - "Read only" (hint: "No file is edited. Commands still ask you first.").
4. **Limits:**
   - turns (number);
   - dollars: for a subscription login, "No dollar limit: this run uses your Claude subscription" plus a "Set a dollar limit" checkbox that reveals the field; for an API key or unknown login, the field, pre-filled.
5. **Footer:** "Cancel" (secondary) and "Start run" (primary).

Refusals, shown as one line (`role="alert"`) with Start disabled:
- not installed: the terminal's install sentence, as a workspace string;
- not supported: "Update Claude Code to run it in the background (`claude update`).";
- an empty instruction;
- limits out of range.

`runAgentInfo("claude")` is read when the form opens. While it loads, Start is disabled and the line says "Checking Claude Code…".

- [ ] **Step 1: Write the failing tests:**
  - `formDefaults`: turns from settings; the budget is null for a subscription and the settings value otherwise; with `resumeOf`, the record's level and limits.
  - `formRefusal` for each case.
  - Component:
    - typing and Start emit `{prompt, level: "write", maxTurns: 30, maxBudgetUsd: null}` for a subscription;
    - choosing Read only emits `level: "read"`;
    - the API-key login shows `$2`;
    - Escape and Cancel emit `cancel`;
    - no button has `border-radius: 9999px` / `--radius-pill` in its class or style.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement**, with the 5 dictionaries.
- [ ] **Step 4: Run** both, plus `appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the background run launch form"`

### Task 13: The Run view

**Files:**
- Create: `apps/desktop/src/workspace/RunView.vue`
- Create: `apps/desktop/src/workspace/runChrome.ts`, pure: `stepIcon`, `endSentence(end, state)`, `limitText(state, login)`, `usageText(end, apiKeySource, rateLimit)`, `durationText(ms)`
- Modify: `apps/desktop/src/locales/workspace/*.ts`
- Modify: `apps/desktop/map/domains.mjs`: both files, and the FATES entry `"workspace/RunView.vue": { fate: "keep", note: "A background run drawn as steps, in a Session tab.", reviewed: false }`
- Test: `apps/desktop/src/workspace/__tests__/runChrome.test.ts`, `apps/desktop/src/workspace/__tests__/RunView.test.ts` (jsdom)

**Props / emits:** `{ scope: string; tab: TerminalTab; shown: boolean }`, `open-file: [rel: string]`, `continue: [record: RunRecord]`. The view reads `useRuns().stateOf(scope, tab)`.

The layout uses the workspace language: inset ground, `--ws-*` tokens, 10 px rows, mono for paths and commands.
- **Head strip:**
  - the agent icon and "Claude Code · background run";
  - a level chip ("May change files in this task" / "Read only");
  - a limits chip (`limitText`: "30 turns · no dollar limit" / "30 turns · $2.00");
  - the status word (`tw("status.<s>")`);
  - **Stop**, a danger button with icon and text, shown while alive and working or blocked.
- **Steps**, a list (`role="log"`):
  - a user message is a "You" block;
  - an assistant message is plain text with `pre-wrap`;
  - a tool is one line: icon, name, summary in mono, status mark. A `<details>` folds its output (64 KiB max, with "Output cut" when truncated);
  - a file is a link button "Changed `rel`" / "Created `rel`", emitting `open-file`. With `rel === null`, plain text and "outside this task";
  - a denied step is a danger line: "Denied: Write: reason";
  - an end is a summary block:
    - the outcome sentence ("Done in 4 turns", "Stopped at the 30-turn limit", "Stopped at the $2.00 limit", "Ended with an error: <subtype>");
    - the time;
    - the cost or usage (`usageText`). Decided by the maintainer on 2026-12-18:
      - with a subscription (`apiKeySource === "none"`): tokens and the share of the subscription window, never a dollar figure. For example "154k tokens · 4 % of the 5-hour window". The window and its share come from the last `rateLimit` step. Without one, tokens only;
      - with an API key: "$0.34";
    - the denials ("1 permission denied");
  - a notice is a muted line with an info icon. A `cut` notice reads "Earlier steps are no longer kept."
  - an unknown step is a muted "Something happened (`type`)", with its raw text in a `<details>`.
- **Blocked:** a warm line "Waiting for your answer above." The `PermissionCard` is already drawn in the frame by WorkspaceBody.
- **Footer:**
  - alive: a textarea plus **Send** (primary), enabled only at your turn. Cmd / Ctrl+Enter sends; placeholder "Ask for more…";
  - while working: the line "Working… (follow-ups open when it finishes its turn)";
  - ended: "This run has ended: <exit sentence>." plus **Continue** (secondary, emits `continue` with the record) when the record has a `claudeSessionId`.
- **Scrolling:** pinned to the bottom unless the person scrolled up; a "Jump to latest" link appears then.
- **Accessibility:** a visually hidden `aria-live="polite"` line announces only the status changes and each end sentence, never every step.

- [ ] **Step 1: Write the failing tests:**
  - `runChrome`: every outcome sentence; `usageText` for a subscription (with and without a known window, and never a `$`) and for an API key; `durationText` (`65_000` gives "1 min 5 s"); `limitText`.
  - `RunView` mounted with a store pre-fed from `bash-edit`:
    - the Bash command shows in mono;
    - the Edit file link emits `open-file` with `"hello.txt"`;
    - the end block shows the turns;
    - Send is disabled while working and enabled at yourTurn;
    - Send calls `sendFollowUp`;
    - Stop calls `stopRun`;
    - a crashed exit shows Continue, which emits the record;
    - an unknown step renders its type;
    - the agent's text containing `<img src=x onerror=…>` renders as text (no element created).
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement**, with the 5 dictionaries.
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Run tab view"`

### Task 14: Wiring: the tab strip, the launcher, Files mode

**Files:**
- Modify: `apps/desktop/src/components/terminal/TerminalSurface.vue`:
  - a new prop `runs?: boolean` (workspace only) and emit `new-run: []`;
  - in the "+" menu, after the Vibe item (`TerminalSurface.vue:704`), when `runs`: a separator, then "Run in background…" (`tw("run.menuItem")`);
  - `mountTab` (`:304`) returns early for `tab.type === "run"`: no `DomTerminal`;
  - in `.tp__hosts` (`:748`), a run tab's host renders `<RunView>` (via `defineAsyncComponent`) instead of the empty terminal host div, forwarding `open-file` / `continue` as emits;
  - the tab label shows the run's agent icon from `agentSeen`, with a small "run" glyph;
  - the search FAB, the context menu and paste are skipped for run tabs.
- Modify: `apps/desktop/src/workspace/TaskLauncher.vue`: a secondary "Run in background…" button after the agents, emitting `run`. It is hidden when `task.isMain`, with the hint "Background runs work in a task's own worktree" shown in its place.
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`:
  - `<TerminalSurface … runs @new-run="openRunForm()" @open-file="openRunFile(path, $event)" @continue="openRunForm($event)">` (`:2172`), and `<TaskLauncher … @run="openRunForm()">` (`:2123`). `runs` is false on the main task;
  - `RunLaunchForm` is lazy, opened for the selected task; on `start` it calls `useRuns().startRun(...)`, with errors through `reportLaunchError`-style reporting using the run's sentence;
  - a watcher over every task's tabs calls `useRuns().ensureFed(scope, tab)` for each run tab: status works while the tab is not shown, and after a reload;
  - `openRunFile(path, rel)` runs `setMode(path, "files")`, waits up to 2 s for `filesModes.get(path)` (`waitFor`, `utils/waitFor.ts`), then calls `openChange(rel)`.
- Modify: `apps/desktop/src/workspace/FilesMode.vue`: add `openChange(path: string): Promise<void>` to `defineExpose` (`:246`), doing what a click on the Changes row does (`onActivate(path, true)`, `:179`). Also add it to `FilesModeHandle` in WorkspaceBody (`:385`).
- Modify: `apps/desktop/src/locales/workspace/*.ts`
- Test: extend `src/workspace/__tests__/TaskLauncher.test.ts`; add `src/workspace/__tests__/WorkspaceRuns.test.ts`, through `workspaceShellHarness.ts` with its backend mocks, as `WorkspaceFilesMode.test.ts` does.

- [ ] **Step 1: Write the failing tests:**
  - `TaskLauncher`: the run button emits `run`; it is absent for a main task.
  - Through the shell harness:
    - "+" then "Run in background…" opens the form;
    - Start lists a Run tab in the task, with `RunView` mounted and no terminal host;
    - lines pushed through the mocked `runStart` make the task row show "your turn" at `result` (through `summarizeSessions`);
    - a file link switches the task to Files mode and calls `openChange("hello.txt")`;
    - the main task's "+" menu has no run item.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run src/workspace src/components/terminal` and `pnpm vue-tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): start a run from Session, open its files in Files mode"`

### Task 15: Continue after the process is gone

**Files:**
- Create: `apps/desktop/src/workspace/RunResumeStrip.vue`
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`:
  - after `whenRestored()` settles, call `records.settleOrphans(liveRecordIds)`, where `liveRecordIds` comes from the run tabs' backend ids through `recordForSession`;
  - render the strip above the centre's surface or launcher for the selected task when `records.continuable(task.path, liveRecordIds)` is not empty;
  - "Continue" opens `RunLaunchForm` with `resumeOf`; "Dismiss" sets `dismissed`.
- Modify: `apps/desktop/src/locales/workspace/*.ts`
- Modify: `apps/desktop/map/domains.mjs`: the file, and FATES `"workspace/RunResumeStrip.vue": { fate: "keep", note: "Runs of the task whose process is gone, to continue with --resume.", reviewed: false }`
- Test: `apps/desktop/src/workspace/__tests__/RunResumeStrip.test.ts` (jsdom), and one case in `WorkspaceRuns.test.ts`.

The strip has one row per run: its title in quotes, then how it ended ("GitWand closed", "Stopped", "Ended unexpectedly", "Stopped at the 30-turn limit", "Done"), then its age ("12 min ago"), then **Continue** (secondary) and **Dismiss** (link).

- [ ] **Step 1: Write the failing tests:**
  - the strip lists 3 at most, with Continue emitting the record and Dismiss emitting its id;
  - "after a restart" (harness: a record with `endedAt: null` in localStorage, and no tab): the strip shows "GitWand closed"; Continue opens the form in continue mode; Start calls `runStart` with `resume: <claudeSessionId>`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): continue a run after its process is gone"`

### Task 16: The activity feed and notifications for runs

**Files:**
- Modify: `apps/desktop/src/workspace/useAgentAttention.ts`:
  - in `onStatusChange` (`:104`), for `c.tab.type === "run"`, the entry title is `tw("feed.runBlocked", name)` / `tw("feed.runYourTurn", name, c.message ?? "")`, and the OS notification is `tw("notify.runYourTurn", label)` with the end sentence as body. A blocked run uses `blockedBody` unchanged;
  - in `offExit` (`:142`), a run tab's exit title comes from `exitOutcome`: `feed.runStopped`, `feed.runCrashed`, or `feed.runEnded` with the outcome sentence. Run exits never notify the OS, the same rule as terminal exits.
- Modify: `apps/desktop/src/workspace/useRuns.ts`: `applyRunToTab` receives the end sentence as `message`.
- Modify: `apps/desktop/src/locales/workspace/*.ts`
- Test: extend `src/workspace/__tests__/useAgentAttention.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - a run tab going yourTurn with source `run` records one `your-turn` entry titled with the outcome; a hook `Stop` just before it does not make a second entry;
  - a blocked run records a `blocked` entry;
  - a stopped run's exit records `agent-failed` titled "stopped";
  - a replayed `end` records nothing;
  - with the window unfocused, yourTurn notifies once.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run src/workspace/__tests__/useAgentAttention.test.ts src/workspace/__tests__/agentAttention.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): background runs in the activity feed and notifications"`

### Task 17: dev:web QA, roadmap, full checks

**Files:**
- Modify: `ROADMAP.md` (the file is upper-case in this repository): under the background agents entry, slice 2's as-built line and the follow-ups found.
- Modify: `apps/desktop/perf/bundle-check.mjs`: raise `total_max_kb` to the measured value, with a dated comment, if needed.
- Modify: `apps/desktop/map/domains.mjs`, `shell.tests` and `worktrees.tests`: name the new tests (unit: runReaders, runState, useRuns, runRecords, runLaunch, RunLaunchForm, RunView, RunResumeStrip, WorkspaceRuns; parity: runs) and the dev:web and packaged-only notes below.

- [ ] **Step 1: QA in dev:web**, done by the controller.
  - **Setup.** Start `pnpm dev:web` from a shell that is **not** inside Claude Code: an inherited `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` forces `acceptEdits` back to `default`, and the run then shows the "mode" notice. Use the QA repository `devlint/gitwant-git-tests`, where any change is allowed, injected through localStorage (see the memory note on dev-web QA), with one task worktree.
  - **Scenarios, in both themes:**
    1. Write level, "Add a line to README and run `git status`". Expect:
       - a restore point appears first;
       - the Run tab fills with steps;
       - Bash asks on the permission card; Allow; the task row shows working, then blocked, then your turn;
       - the feed gets "Claude Code run: done, N turns";
       - the README link opens Files mode on its diff;
       - the end block shows turns, time, usage, and "no dollar limit".
    2. The same run, but Deny on the card: the denied line, and "1 permission denied" in the end block.
    3. Read only, "Fix the typo in README": Edit is refused without a card; the agent says it could not edit.
    4. Turn limit set to 1 in the form, on a two-step task: "Stopped at the 1-turn limit".
    5. A follow-up at your turn: the "You" block, then new steps in the same tab.
    6. Stop while working: "stopped"; no stray process (`ps -ef | grep claude` in the worktree).
    7. Reload the page mid-run: the tab comes back with its steps, no duplicate feed entry, and the run continues live.
    8. Stop the dev-server (as a restart): on the next start, the strip shows "GitWand closed". Continue, "Summarise what you did": the new tab answers with the earlier context.
    9. The main task: no "Run in background…" anywhere; a crafted `POST /api/run-start` on it is refused.
    10. Remove the task's worktree while a run works: the run is killed.
- [ ] **Step 2: Packaged (Tauri) QA owed.** Write it into ROADMAP.md, next to the other "Tauri dû" items; it is not done here:
  - the setsid process-group kill;
  - the Windows Job Object and `claude.cmd`;
  - the quit-time kill;
  - Channel delivery and re-attach after View › Reload Window;
  - the per-launch `--settings` hooks reaching the Rust endpoint;
  - `claude auth status` from the packaged app's environment.
- [ ] **Step 3: Run the full checks:**
  - `cd apps/desktop/src-tauri && cargo fmt --check && cargo test`;
  - `cd apps/desktop && pnpm test`, `pnpm test:parity`, `pnpm build`, `node perf/bundle-check.mjs`.

  Expected: PASS, except the failures already known to be red on v4 (`usePrPanel-live-checks`, `useReviewIntelligence`). Main must stay ≤ 1027 KB:
  - if it fails, look at what the main-chunk edits (`useTerminalSessions.ts`, `useSettings.ts`) added, and move any logic out;
  - if it still fails, stop and report to the maintainer.

  Raise the total to the measured value (expected +25 to 40 KB, about 5,415 KB: RunView, the form, the reader, the store, the strip, and the strings in 5 dictionaries) and report it.
- [ ] **Step 4: Commit.** `git commit -m "docs(roadmap): v4 background runs, Claude Code slice as built"`
