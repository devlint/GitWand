# v4 background runs, slice 3 (Codex runs, `codex exec --json`): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Codex can be handed a task headless, like Claude Code since slice 2. You choose Codex in the run form, and it works in the task's worktree under a sandbox level fixed before it starts. GitWand draws the run in the same **Run** tab, with the same store, records, feed and notifications. Four differences are stated in the UI, not hidden:
- Codex cannot ask, so there is no permission card;
- the head shows the sandbox level;
- each follow-up starts a new `codex exec resume` process on the same thread;
- the process ends after every turn, while the run tab stays alive and still reaches **your turn**.

**Architecture (one sentence per layer):**
- **Rust.** `agent_runs.rs` gains `RunAgent::Codex` behind the slice 2 seam: arguments, environment, login probe, capability floor and a small line watcher. The pipe sessions in `terminal.rs` gain a **per-turn** mode: a session outlives its process, the next process is spawned on `run_send`, and the session ends only on Stop, on close, or on a turn that failed before Codex named its thread.
- **dev:web.** `dev-runs.mjs` mirrors the Codex arguments, the login parse, the watcher and the per-turn process behind the same `devPtyTrack` adapter interface. The routes `/api/run-*` take `agent: "codex"`, with no new route.
- **Frontend.** A pure `runReaders/codex.ts` reads the JSONL. `runState` / `useRuns` / `runRecords` become agent-generic. The form, the view, the chrome and the strip state the Codex differences. No new Tauri command, no new settings field, no main-chunk file.

**Tech Stack:** Rust (std `process::Command`, the existing `terminal.rs` registry), Vue 3 `<script setup>`, TypeScript, Vitest (node by default, jsdom opt-in), the parity harness (`tests/parity/`).

**Spec:** `docs/superpowers/specs/2026-12-18-v4-background-agents-design.md` (slice 3, permissions table, Decisions 2026-12-18). **Previous plan:** `docs/superpowers/plans/2026-12-18-v4-background-runs-claude.md` (slice 2, merged into `v4` at 1e20d461). This plan extends the code **as built**: where that plan and the code differ, the code wins (see "Spec / plan / code mismatches").

---

## What was verified on 2026-12-18 (Codex 0.177.4, `/opt/homebrew/bin/codex`)

Run by the planner: `codex --version`, `codex --help`, `codex exec --help`, `codex exec resume --help`, `codex login --help`, `codex login status`. No paid task was run.

1. **`codex exec [OPTIONS] [PROMPT]`.** If the prompt is `-` (or absent), the instructions are read from stdin. If stdin is piped **and** a prompt is given, stdin is appended as a `<stdin>` block. GitWand therefore passes `-` and writes the prompt on stdin, then **closes stdin** (EOF ends the prompt).
2. **`exec` has `--json`, `-s/--sandbox <read-only|workspace-write|danger-full-access>`, `-c/--config <key=value>` (marked "Deprecated", still accepted), `--ignore-user-config`, `--ephemeral`, `--add-dir`, `--color`, `-o`.**
3. **`exec` has no `-a/--ask-for-approval`.** That flag is on the top-level interactive CLI only (`codex --help`: `on-request | never`). The task's brief said "both with `--ask-for-approval never`". That flag does not exist on `exec`. Codex's own stderr (spike capture, below) names the replacement: "To disable approval prompts for this and future turns, pass `--config 'approval_policy="never"'`".
4. **`codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]`**, with a `PROMPT` of `-` read from stdin. It has `--json`, `-c/--config`, `--last`, `--ephemeral`, `--ignore-user-config` and `-m`. It has **no `--sandbox`**, so a resumed turn sets the sandbox through `-c sandbox_mode="…"`.
5. **No turn limit, no budget, no `--max-*` flag** on `exec` or `exec resume`.
6. **`codex login status`** prints to **stderr**, nothing on stdout, and exits 0 when logged in. With a ChatGPT login the text is `Logged in using ChatGPT`. The API-key wording was not observed. From Codex's source it includes a **masked key**, so the text is parsed for its kind and then dropped, never returned or logged.
7. **A real stream exists**, captured by the spec's spike in a throwaway repository: `/private/tmp/claude-501/s/692700990223/scratchpad/headless/codex/out.jsonl` and `err.txt`, with an unknown read-only setup (the flags were not kept). It shows:
   - `thread.started`, `turn.started`;
   - `item.completed` `agent_message`, with a `phase` of `commentary` or `final_answer`;
   - `item.started` / `item.completed` `command_execution`, with the command wrapped as `/bin/zsh -lc "…"`, `aggregated_output`, `exit_code` (null on failure) and a `status` of `in_progress | completed | failed`;
   - `file_change`, with absolute `changes[].path`, `kind: "add"` and `status: "failed"`;
   - `turn.completed`, whose `usage` holds `input_tokens`, `cached_input_tokens`, **`cache_write_input_tokens`**, `output_tokens` and `reasoning_output_tokens`.

   On stderr it shows "Reading additional input from stdin…", the approval warning quoted in point 3, `ERROR` log lines, and **one line naming a user MCP server**: stderr is private in fixtures.

What could **not** be verified without a paid run, and is checked by T6 (recording) and the QA:
- that `-c sandbox_mode="read-only"` on `exec resume` holds (a read-only thread cannot write after a follow-up);
- that `-c approval_policy="never"` removes the "approval request failed" path;
- that `-c 'sandbox_workspace_write.writable_roots=[]'` is accepted;
- the exact `codex login status` text with an API key;
- that a thread whose turn was killed (step limit) resumes.

## Decided by the maintainer (2026-12-19)

The maintainer approved the plan with these four rulings. They override anything below that says otherwise.

1. **Windows: Codex runs are refused** until the sandbox is verified there.
   - `run_start` with `agent: "codex"` returns an error on `cfg(windows)`, with a clear sentence saying why. The dev-server does the same on `process.platform === "win32"`.
   - The launch form shows Codex as unavailable on Windows, with that reason (a string in the 5 workspace dictionaries).
   - A test pins the refusal: a Rust `#[cfg(windows)]` test, plus a pure function testable on every OS.
   - This replaces the Windows-warning option of open point 5, and the Windows Job Object smoke test of Task 2 is still written for the Claude path.
2. **Network at the write level: left to the user's Codex config.** GitWand does not force it on or off.
3. **Fixtures: hand-written** from the documented event shapes, marked as such in the fixtures README, plus the real spike stream already quoted in this plan (trimmed). No new paid recording.
4. **One limit setting for both agents** (`runMaxTurns`, worded for both). No new setting.

## Decisions in this plan

These are the planner's calls, for the maintainer to check at the checkpoint.

1. **Codex flags (the per-CLI seam, `codex_run_args`).** First turn:
   ```
   exec --json --sandbox <read-only|workspace-write> -c approval_policy="never" [-c sandbox_workspace_write.writable_roots=[]] -
   ```
   Resumed turn (follow-up, or Continue after a restart):
   ```
   exec resume --json -c approval_policy="never" -c sandbox_mode="<read-only|workspace-write>" [-c sandbox_workspace_write.writable_roots=[]] <thread_id> -
   ```
   - The bracketed override is passed at the write level only. It cancels extra writable roots the user's `config.toml` may add: the spec's anti-goal is "Writes never reach anything outside the task's worktree".
   - **`approval_policy="never"` is a safety flag, not a convenience.** Without it, a user config with `approvals_reviewer = "auto_review"` (or `--approve-for-me` saved on the thread) could auto-approve an escalation out of the sandbox. With `never`, no approval request exists at all; a refused action fails and the model is told.
   - Not passed: `--dangerously-*` (never), `--ephemeral` (resume needs the session file), `--ignore-user-config` (as for Claude, Decision 5 of the spec: a run loads the user's configuration and MCP servers), `--trust` (it persists), `--skip-git-repo-check` (a worktree is a repository), `-m` (the user's default model), `--color` (`exec resume` has none).
2. **Per-turn processes inside one session.** A Codex run is one session of the terminal registry for the life of its tab, as a Claude run is. Each turn is its own child process.
   - When a turn's process exits and Codex named its thread, the session **stays alive** (`alive: true` in `terminal_list`). GitWand appends a marker line `{"type":"gitwand/turn-exit","code":N}`, and no `Exit` is sent.
   - `run_send(id, text)` spawns the next `exec resume` process in the same session, so its lines follow in the same buffer and the same tab.
   - The session ends (`Exit`) on Stop, on `terminal_close`, on the worktree sweep, at quit, or when a turn exits before any `thread.started` (it cannot be resumed).
   - The rejected alternative, a new tab per follow-up, breaks "the same tab".
3. **Rust reads two things from Codex lines (a change from the spec's "Rust does not interpret the line"):** the `thread_id` of `thread.started`, and the counted steps for the limit (Decision 4). This is done by a per-turn `LineWatch` that agent_runs.rs gives the pipe session.
   - Lines over 64 KiB are not parsed: the events it reads are small.
   - The frontend never sends a thread id to `run_send`. Rust holds it, so a follow-up after a page reload works with no frontend state.
4. **Turn limit for Codex = a step limit enforced by GitWand.** Codex has no `--max-turns` (verified), and the spec's Goal 7 asks for "a turn limit always". A **step** is an item of type `command_execution`, `file_change`, `mcp_tool_call` or `web_search`.
   - When `item.started` of a counted type arrives after `max` steps have **completed** in this turn, the watcher stops the **turn**: marker `{"type":"gitwand/limit","limit":"steps","max":N}`, then the process tree is killed (SIGHUP, 500 ms, SIGKILL, as `close_sessions`).
   - The session stays: the end reads "Stopped at the N-step limit", the status goes to **your turn**, and a follow-up resumes the thread. This mirrors a Claude run at `error_max_turns`, which also stays alive for follow-ups.
   - The limit reuses the setting `runMaxTurns` (30) and the form's number field, labelled "Step limit" for Codex.
   - The rejected alternative: no limit for Codex, with Stop as the only bound.
5. **Stop ends the run (the session), as for Claude.** Continue (the strip, or the ended tab's button) resumes the thread in a new tab. The rejected alternative, Stop ending only the turn, would make Stop mean two things.
6. **No dollar limit for Codex.**
   - `run_start` refuses `max_budget_usd` for Codex ("Codex takes no dollar limit."); the form never sends one.
   - The form states how the run is paid instead, from `codex login status`:
     - ChatGPT login: "This run uses your ChatGPT plan's Codex usage.";
     - API key: "This run is billed to your OpenAI API key. Codex reports tokens, not dollars.";
     - otherwise: "GitWand could not tell how Codex is logged in."
   - `LoginKind` is reused: ChatGPT is `subscription`, an API key is `apiKey`, anything else is `unknown`. Only the kind leaves `parse_codex_login`.
7. **Environment:**
   - `hidden_cmd(binary)` minus `CLAUDE_AUTH_OVERRIDE_ENV`, **without `hook_env`**: no GitWand hooks for Codex runs (spec: "Codex and Vibe: their own stripping, with no hooks"), so no hook status can race the stream;
   - `OPENAI_API_KEY` / `CODEX_*` are left as the terminal leaves them: the terminal session rule (`terminal.rs:910-918`) applies, and the login line says how the run will be paid.
8. **The instruction and follow-ups are in the stream.** Codex does not echo the prompt, whereas Claude does (`--replay-user-messages`). Before writing a turn's prompt, Rust appends `{"type":"gitwand/user","text":"…"}` to the session's buffer (text capped at 64 KiB, with `…`), so a reload replays "You" blocks as for Claude. The prompt still never goes in argv.
9. **Stdin:** written once per turn from its own thread, then closed (`StdinMode::CloseAfterFirst`). Claude keeps `StdinMode::KeepOpen`.
10. **Capability floor**, two probes through `help_mentions` with `AiCli::Codex`:
    - `["exec", "--help"]` needs `--json`, `--sandbox` and `--config`;
    - `["exec", "resume", "--help"]` needs `--json` and `--config`.

    Below it: "Update Codex to run it in the background (`codex update`, or your package manager)." A probe that does not answer: "GitWand could not check this Codex (`codex exec --help` failed)."
11. **Records become agent-generic.**
    - `RunRecord.agent: "claude" | "codex"`.
    - `claudeSessionId` is renamed `agentSessionId`; records stored by slice 2 are read through a fallback on load, and the format stays `{v: 1}`.
    - The Codex thread id is that field.
12. **Reader ids are per turn.** Codex item ids (`item_0`, …) restart in each process. The reader context gains `turn` (counted by `applyItems` on `turn.started`), and Codex step ids are `t<turn>:<item.id>`. The Claude reader ignores `turn`.
13. **Status (source `"run"`).** The source and the status rules are unchanged; Codex never gives **blocked**.
    - `turn.started` and items give **working**;
    - `turn.completed`, `turn.failed`, a limit marker, or a turn exit without an end give **your turn**;
    - **exited** is reached only when the session ends.
14. **What the UI says about the difference:**
    - **form:** per-level hints for Codex that say it cannot ask;
    - **view head:** a "Sandbox: …" chip in place of the level chip, and one muted line: "Codex cannot ask you in a background run: what its sandbox refuses fails instead.";
    - **compose:** a note under the follow-up box: "Each follow-up starts Codex again on the same thread.";
    - **while working:** "Working… (follow-ups open when this turn ends)";
    - nothing ever shows the blocked line or a card for a Codex run.
15. **A failed `file_change` or a failed command is a failed tool step, not a "denied" one.** The stream does not say whether the sandbox refused or the patch failed, and GitWand does not guess.
16. **Adopted Codex sessions** (a run tab restored with no record) do not know their level: the stream does not carry it. The head then shows no level chip (`RunState.levelKnown = false`) rather than a wrong one.
17. **Settings:** no new field. The existing `runMaxTurns` serves both agents, and only its workspace strings change (`settings.runMaxTurns`, `settings.runMaxTurnsHint`). `useSettings.ts` and `SettingsPanel.vue` are not touched.
18. **Fixtures:**
    - the spike capture, trimmed (its trimmed content is in T6, so it survives a scratchpad cleanup);
    - recordings made by the maintainer with `run-fixture.mjs record --agent codex` (each uses the Codex plan's usage; tiny prompts, a throwaway repository);
    - hand-written fixtures from the documented and captured shapes, **marked as hand-written** in the README table.

    If the maintainer declines the recordings, the recorded rows are hand-written from the capture's shapes and the README says so line by line.

## Spec / plan / code mismatches (the code wins)

1. **Spec, "Events" and "The end":** separate `run-event` / `run-exit` Tauri events. **Code:** a run is a pipe session of the terminal registry, its lines go on the session `Channel<TerminalEvent>`, and its end is `TerminalEvent::Exit` (slice 2 Decision 1, `terminal.rs:1142`). This plan stays on the code's model.
2. **Spec, "Rust does not interpret the line."** True of slice 2's code. Slice 3 adds a Codex line watcher in Rust (Decision 3).
3. **Spec, Goal 7, "A turn limit always (`--max-turns`)":** Codex has no such flag (verified). GitWand enforces a step limit instead (Decision 4).
4. **Spec, Permissions table:** "`exec --sandbox workspace-write` or `read-only`". That is true of the first turn only. `exec resume` has no `--sandbox` (verified), so a resumed turn uses `-c sandbox_mode=…`, and `-c approval_policy="never"` is added (Decisions 1 and 3 above; point 3 of "Verified").
5. **The task's brief** said "`--ask-for-approval never`". `exec` has no such option in 0.177.4 (verified); the `-c` override replaces it.
6. **Spec, Codex section:** "`turn.completed` (`usage`: input, cached, output and reasoning tokens)". The capture also has `cache_write_input_tokens`, and the reader maps it to `cacheWrite`.
7. **Slice 2 plan, Task 3:** `start_run(spec: StartSpec, sink)`. **Code** (`agent_runs.rs:251`): `start_run(spec, floor: &dyn Fn(&str) -> Option<bool>, sink)`, with the floor check injected. This plan extends the code's signature.
8. **Slice 2 plan, Task 7:** "`readerFor(agent: "claude")` … the seam slice 3 extends". **Code** (`useRuns.ts:75`) builds one reader for the whole store: `const reader = readerFor("claude")`. It must become per tab (T9).
9. **Slice 2 plan, Task 10:** the record field `claudeSessionId`, with `agent: "claude"` hard-coded in `isRecord` (`runRecords.ts:51`) and in `useRuns.ts:56/111/175/182/196`. Generalised in T9.
10. **Slice 2 plan, Task 3:** "If [the binary] is missing, use the terminal's install sentence". **Code:** `INSTALL_SENTENCE` (`agent_runs.rs:191`) is the terminal's French sentence for `claude`. The Codex one is the terminal's own `codex` sentence (`terminal.rs:852`), kept verbatim for the same reason (one source per CLI).
11. **Code, `parse_agent`** (`agent_runs.rs:50`): its error "Only Claude Code can run in the background for now." becomes "This agent cannot run in the background yet." The dev mirror (`dev-runs.mjs:25`) changes with it, and so does the form string `run.agentsLater` ("Codex, Vibe and OpenCode come later.").
12. **Slice 2 plan, Global Constraints:** main is 1,051,477 B. That was measured before slice 2. **Code / roadmap:** main is 1027 KB within budget after slice 2, total 5465 KB (`perf/bundle-check.mjs:343`). Slice 3 touches no main-chunk file.

## Global Constraints

- **Workspace only.**
  - Every user string goes in `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read through `tw()`; never in the main locales.
  - The non-English dictionaries are typed `Record<WorkspaceKey, string>`: a key missing from a language does not compile.
  - Product names ("Claude Code", "Codex") come from `defaultTabTitle(type)` (`useTerminalSessions.ts:51`), not from new strings.
- **Lazy, main must not grow.**
  - New code lives in `workspace/`, `utils/backend-runs.ts` and `scripts/`.
  - **No file of the main chunk is edited** (not `useTerminalSessions.ts`, not `useSettings.ts`, not `backend.ts`).
  - The total budget (`perf/bundle-check.mjs:343`, `total_max_kb: 5_465`) may be raised to the measured value, and the raise reported. The main budget (1027 KB) is not raised: if main grows, find the import that pulled lazy code in.
- **IPC.**
  - No new Tauri command: `run_agent_info`, `run_start`, `run_send` and `run_stop` take `agent: "codex"`.
  - `commandRegistry.ts:344-347` is unchanged; the run routes stay `/api/run-*`.
  - Wrappers stay in `utils/backend-runs.ts`; never `invoke()` from a component.
- **Map.**
  - New files go in `map/domains.mjs` (`shell.files`, `:871-881`): the Codex fixtures glob, and any new `.ts`.
  - No new `.vue` file is planned, so there is no new `FATES` entry.
  - Do not regenerate `docs/v4/`.
- **Security.**
  - Arguments are arrays, never a shell string.
  - The prompt and the follow-ups go on stdin only.
  - The thread id is checked by `check_resume_id` (hex and dashes, 8 to 64 characters, never a leading `-`) wherever it comes from: the record, or the stream.
  - `safe_repo_path` on the task path through `run_cwd` (`agent_runs.rs:211`), unchanged.
  - Strip `CLAUDE_AUTH_OVERRIDE_ENV`.
  - Never log the prompt or the text of `codex login status`.
- **Tests.**
  - Real temporary git repositories: a main checkout plus `git worktree add`, the `repo()` helper of `agent_runs.rs:649`. Never mock git.
  - Fake CLIs are `sh` scripts (Rust) or Node scripts (parity) that print fixture lines. That is the external program boundary, not git.
  - Vitest runs in node; DOM files start with `// @vitest-environment jsdom`.
- **Rust.**
  - `cargo fmt` before each commit; `cargo test --lib <module>`.
  - No `[[bin]]`; the probe stays an `[[example]]`.
- **UI.** No pill buttons. Workspace button levels and `--ws-*` tokens only.

## Review Focus

1. **A per-turn session ends exactly once.** Stop racing a turn's end gives one `Exit`, never two and never none (T2 "stop racing a turn end delivers one exit"; T4 mirror).
2. **No write outside the worktree, and no approval path:**
   - the exact argument vectors, `approval_policy="never"` on both turn kinds, and `sandbox_mode` on resume (T1 vectors; T4 parity);
   - the read-only follow-up QA (T13, scenario 4).
3. **The thread id never becomes a flag.** A `thread.started` line whose id fails `check_resume_id` is ignored, and the session ends after the turn as thread-less (T1 "watcher ignores a flag-shaped id", T2).
4. **The step limit kills the turn's whole tree and keeps the session** (T2 "limit kills the turn's grandchild and keeps the session alive").
5. **Reload:** the instruction and follow-ups come back from the replay (`gitwand/user`), with per-turn ids that do not collide (T8, T9).
6. **Fixture privacy:** no stderr text, no MCP server name, no path (T6 "codex trim refuses an MCP server name").
7. **Main chunk untouched** (T13 bundle check).

## Strings (all five workspace dictionaries)

**Changed** (new text, and a `{0}` parameter where shown; update every language):

| Key | English |
|---|---|
| `run.placeholder` | `What should {0} do in this task?` |
| `run.checking` | `Checking {0}…` |
| `run.notInstalled` | `{0} is not installed. Install it, then try again.` |
| `run.agentsLater` | `Vibe and OpenCode come later.` |
| `settings.runMaxTurns` | `Background runs: turn or step limit` |
| `settings.runMaxTurnsHint` | `How many agent turns a Claude Code run may take, or how many steps (commands, edits, tool calls) a Codex run may take per instruction, before it stops. Each run can change it.` |

**New:**

| Key | English |
|---|---|
| `run.notSupportedCodex` | `Update Codex to run it in the background (codex update, or your package manager).` |
| `run.levelWriteHintCodex` | `Codex works in a sandbox that can write inside this task's worktree only. It cannot ask you anything: what the sandbox refuses fails, and Codex is told so.` |
| `run.levelReadHintCodex` | `Codex's sandbox refuses every write. Commands that only read still run, without asking.` |
| `run.steps` | `Step limit` |
| `run.stepsHint` | `GitWand ends Codex's turn after this many commands, file edits and tool calls.` |
| `run.badSteps` | `The step limit must be a whole number from 1 to 200.` |
| `run.codexNoDollar` | `Codex takes no dollar limit.` |
| `run.loginChatGpt` | `This run uses your ChatGPT plan's Codex usage.` |
| `run.loginApiKeyCodex` | `This run is billed to your OpenAI API key. Codex reports tokens, not dollars.` |
| `run.loginUnknownCodex` | `GitWand could not tell how Codex is logged in.` |
| `run.stepsOne` / `run.stepsOther` | `1 step` / `{0} steps` |
| `run.sandboxWrite` | `Sandbox: writes in this task` |
| `run.sandboxRead` | `Sandbox: read only` |
| `run.codexNoAsk` | `Codex cannot ask you in a background run: what its sandbox refuses fails instead.` |
| `run.workingLineCodex` | `Working… (follow-ups open when this turn ends)` |
| `run.followHintCodex` | `Each follow-up starts Codex again on the same thread.` |
| `run.endLimitSteps` | `Stopped at the {0}-step limit` |
| `run.exitLimitSteps` | `it reached its step limit` |
| `run.endTurnExited` | `The turn ended without finishing (exit code {0})` |
| `run.endTurnExitedBare` | `The turn ended without finishing` |
| `run.deleted` | `Deleted {0}` |
| `run.noticeAgentError` | `Codex reported an error: {0}` |

Each task below adds the keys it uses, in all five files, in the same commit. Translations follow the tone of the neighbouring `run.*` keys of each language.

---

### Task 1: The Codex run arguments, login parse and line watcher (Rust, pure)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs`

**Interfaces (produces):**
```rust
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunAgent { Claude, Codex }
impl RunAgent { pub(crate) fn kind(self) -> &'static str }   // "run:claude" | "run:codex"

pub(crate) fn parse_agent(s: &str) -> Result<RunAgent, String>; // "claude" | "codex"; else "This agent cannot run in the background yet."
/// Codex: no dollar limit. Claude: unchanged (check_limits).
pub(crate) fn check_agent_limits(agent: RunAgent, max_turns: u32, budget: Option<f64>) -> Result<RunLimits, String>;

pub(crate) const CODEX_EXEC_FLAGS: [&str; 3] = ["--json", "--sandbox", "--config"];
pub(crate) const CODEX_RESUME_FLAGS: [&str; 2] = ["--json", "--config"];
/// Every argument after the binary (Decision 1). `resume`: the thread id, already checked.
pub(crate) fn codex_run_args(level: RunLevel, resume: Option<&str>) -> Vec<String>;
/// `codex login status` text (stderr + stdout) -> kind. Only the kind leaves.
pub(crate) fn parse_codex_login(text: &str) -> LoginKind;
/// `{"type":"gitwand/user","text":…}\n`, text capped at 64 KiB with "…".
pub(crate) fn user_echo_line(text: &str) -> String;

/// Watches one Codex turn's stdout (Decisions 3 and 4).
pub(crate) struct CodexWatch { thread_id: Option<String>, completed_steps: u32, max_steps: u32, stopped: bool }
impl CodexWatch {
    pub(crate) fn new(max_steps: u32, known_thread: Option<String>) -> Self;
}
impl terminal::LineWatch for CodexWatch { /* see Task 2 */ }
```

`codex_run_args`, exactly:
- write, new: `exec --json --sandbox workspace-write -c approval_policy="never" -c sandbox_workspace_write.writable_roots=[] -`
- read, new: `exec --json --sandbox read-only -c approval_policy="never" -`
- write, resume `T`: `exec resume --json -c approval_policy="never" -c sandbox_mode="workspace-write" -c sandbox_workspace_write.writable_roots=[] T -`
- read, resume `T`: `exec resume --json -c approval_policy="never" -c sandbox_mode="read-only" T -`

Each `-c` value is a separate argv element: `approval_policy="never"` holds the double quotes, since Codex parses the value as TOML.

`CodexWatch::line(line)`:
- if the line is longer than 64 KiB, it is not parsed (`WatchAction::None`);
- `thread.started` with a `thread_id` that passes `check_resume_id` sets `thread_id` (the first one only); any other value is ignored;
- `item.completed` whose `item.type` is counted increments `completed_steps`;
- `item.started` whose `item.type` is counted, while `completed_steps >= max_steps` and not yet `stopped`, gives `WatchAction::StopTurn { marker: "{\"type\":\"gitwand/limit\",\"limit\":\"steps\",\"max\":N}\n" }` and sets `stopped`;
- the counted types are `command_execution`, `file_change`, `mcp_tool_call` and `web_search`;
- `thread_id()` returns the held id.

`parse_codex_login`: text containing `ChatGPT` gives `Subscription`; `API key` (case-insensitive) gives `ApiKey`; anything else gives `Unknown`.

- [ ] **Step 1: Write the failing tests** in `mod tests`:
  - `codex_write_args`, `codex_read_args`, `codex_resume_write_args`, `codex_resume_read_args`: the four exact vectors above.
  - `codex_args_never_bypass`: no argument contains `dangerously`, `--ephemeral`, `--trust`, `--ask-for-approval`, `danger-full-access` or `--ignore-user-config`, and the last argument is `-` in every case.
  - `codex_resume_id_is_before_the_dash`: `args[len-2] == T`.
  - `parse_agent_codex`; `parse_agent("vibe")` is the new error sentence.
  - `codex_refuses_a_budget`: `check_agent_limits(Codex, 30, Some(2.0))` errs with "Codex takes no dollar limit."; with `None` it is OK; Claude's `Some(2.0)` stays OK.
  - `parse_codex_login`:
    - `"Logged in using ChatGPT"` gives `Subscription`;
    - `"Logged in using an API key - sk-***abcd"` gives `ApiKey`;
    - `"Not logged in"` and `""` give `Unknown`.
  - `user_echo_line`: a text with `\n` and `"` gives one JSON line ending `\n`; 70 KiB of text is capped at 64 KiB plus `…`; a NUL is stripped.
  - `CodexWatch`:
    - "takes the thread id": `{"type":"thread.started","thread_id":"01a28976-d710-71a3-9592-d3a6a54d2b54"}`;
    - "watcher ignores a flag-shaped id": `"--settings"` and `"a b"` leave `None`;
    - "stops at the step after the limit": `max 2`, then two counted started/completed pairs, then a third `item.started` `command_execution` gives `StopTurn` with the marker; a later line gives `None` (stopped once);
    - "an agent_message after the limit is not stopped": `agent_message` items never count and never stop;
    - "a long line is not parsed": a 70 KiB line holding `thread.started` sets nothing.
- [ ] **Step 2: Run** `cd apps/desktop/src-tauri && cargo test --lib agent_runs`. Expected: FAIL (items missing; `LineWatch` comes in Task 2: implement `CodexWatch` as inherent methods first, then add the trait impl in Task 2, or do Tasks 1 and 2 in one sitting).
- [ ] **Step 3: Implement.** A comment on each flag says why (Decisions 1, 3 and 4; "Verified", point 3).
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): Codex run arguments, login kind and step watcher"`

### Task 2: Per-turn pipe sessions (Rust, `terminal.rs`)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/terminal.rs`
- Test: the same file's `mod tests` (Unix), plus one `#[cfg(windows)]` smoke test that a turn's Job Object is replaced on the next turn

**What changes, with verified anchors:**
- **`SessionIo::Pipe`** (`terminal.rs:31`):
  ```rust
  Pipe {
      stdin: Arc<Mutex<Option<ChildStdin>>>,
      child: Option<Child>,
      turns: Option<PerTurn>,
  }
  ```
  `child` is `None` between turns. The helpers `pid`, `try_reap`, `still_running`, `kill_leader` and `exit_code` (`:52-107`) handle `None`: no pid, not running, nothing to kill, no code. `SessionHandle.leader` (`:45`) is `None` between turns, so `session_groups` / `session_members` (`:1670`, `:1688`) skip it.
- **New types:**
  ```rust
  pub(crate) enum StdinMode { KeepOpen, CloseAfterFirst }
  pub(crate) enum WatchAction { None, StopTurn { marker: String } }
  pub(crate) trait LineWatch: Send { fn line(&mut self, line: &str) -> WatchAction; fn thread_id(&self) -> Option<String>; }
  /// A session whose program runs one process per turn (Codex).
  pub(crate) struct PerTurn {
      pub thread_id: Option<String>,
      /// The command of the next turn, for this thread id (args, env and cwd built by agent_runs).
      pub next: Arc<dyn Fn(&str) -> std::process::Command + Send + Sync>,
      /// A fresh watcher for each turn.
      pub watch: Arc<dyn Fn(Option<String>) -> Box<dyn LineWatch> + Send + Sync>,
      /// Running | Finishing | Idle, shared with the turn's reader thread (Review Focus 1).
      phase: Arc<Mutex<TurnPhase>>,
  }
  ```
- **`PipeSpec`** (`:1085`) gains `stdin_mode: StdinMode`, `watch: Option<Box<dyn LineWatch>>` and `turns: Option<PerTurn>`. Claude passes `KeepOpen, None, None`, and its behaviour stays byte-for-byte: every existing pipe test passes unchanged.
- **`spawn_pipe_session`** (`:1142`) is split:
  - `register_pipe_record(id, cwd, kind, sink) -> Arc<SessionRecord>`;
  - `spawn_turn_child(id, &record, cmd, first_stdin, stdin_mode, watch) -> Result<(Child, u32 pid, Option<Job>), String>`. This is today's spawn (setsid `pre_exec`, `record_spawned`, the Windows `job::Job::assign`), the stdin writer thread (closing stdin after writing when `CloseAfterFirst`), and the stdout / stderr readers (`:1225-1270`).

  `spawn_pipe_session` calls both and inserts the handle, as today.
- **The stdout reader:**
  - every line goes through `watch.line()` before `deliver_chunk`;
  - a `thread_id` the watcher learns is written to the handle's `PerTurn.thread_id`, under `lock_sessions`;
  - a `StopTurn` delivers the marker chunk and then kills **this turn's** tree: `kill_turn(pid, job)`, the same SIGHUP, 500 ms grace and SIGKILL as `stop_groups` (`:1630`), on the turn's leader group and its session members, or `job.terminate()` on Windows;
  - **at EOF of a per-turn session**, in this order:
    1. under `lock_sessions`: if the handle is gone, GitWand stopped or closed the session; release the lock, call `agent_permissions::session_ended(id)`, `deliver_exit(id, &record, None)`, and return. Otherwise take `child` out (leaving `None`), set the phase to `Finishing`, and read `thread_id`;
    2. outside the lock: wait for the child's code (≤ 2 s, today's `exit_code` rule, `:91`);
    3. if `thread_id` is `None`, remove the handle and `deliver_exit(id, &record, code)` (a thread-less turn cannot be resumed). Otherwise `deliver_chunk(record, {"type":"gitwand/turn-exit","code":N|null}\n)`;
    4. under `lock_sessions`: if the handle is still there, set the phase to `Idle` and `leader = None`. If it is gone (a stop came during steps 2 and 3), call `deliver_exit(id, &record, None)`.
  - At EOF of a Claude session nothing changes (`:1262-1270`).
- **New `pub(crate) fn start_next_turn(id: u64, prompt: String) -> Result<(), String>`:**
  - the handle must be a pipe with `turns: Some`. Otherwise: "not a run" for a PTY, "session not found" for an unknown id, "This run takes follow-ups on its stdin." for a Claude pipe;
  - it waits up to 3 s (10 ms polls, outside the lock) for the phase to be `Idle`, else answers "The run is still working on its turn.";
  - it needs a `thread_id`, else "This run cannot take a follow-up: Codex gave no thread id.";
  - it delivers `user_echo_line(prompt)` (passed in by the caller, `agent_runs`), then spawns `(next)(thread_id)` through `spawn_turn_child` with `CloseAfterFirst` and `(watch)(Some(thread_id))`;
  - finally it puts the child, leader and job back in the handle and sets the phase to `Running`.
- **`stop_session`** (`:1296`): removes the handle as today.
  - With a child, `close_sessions(vec![h], true)`; the reader's EOF path delivers the exit.
  - **Without a child and with the phase `Idle`**, it delivers the exit itself: `find_record(id)`, `session_ended(id)`, `deliver_exit(id, &record, None)`.
  - With the phase `Finishing`, nothing: step 4 of the reader delivers it.
- **`write_pipe_stdin`** (`:1276`) refuses a per-turn session with "This run takes follow-ups as new turns.". Codex has no stdin between turns.
- `terminal_close` (`:1558`), `sessions_under` (`:1573`), `close_session_ids` (`:1586`) and `terminal_close_all` (`:1605`) take an idle per-turn session with no change beyond the type: its handle stays in `sessions()` with its `cwd`.

- [ ] **Step 1: Write the failing tests** (Unix, temp dir, a fake `sh` CLI per test):
  - `per_turn_session_stays_alive_after_a_turn`: the script prints `{"type":"thread.started","thread_id":"0000aaaa-0000-4000-8000-000000000001"}` then `{"type":"turn.completed"}` and exits 0. The sink gets the 2 lines, then the `gitwand/turn-exit` line with `code: 0`, and **no** `Exit`. `list_sessions` shows the id `alive: true`.
  - `per_turn_stdin_is_closed_after_the_prompt`: the script is `cat; echo '{"type":"thread.started","thread_id":"…"}'`. `cat` returns (EOF reached), and the prompt text is echoed before the thread line.
  - `start_next_turn_spawns_with_the_thread_id`: `next` builds a script that writes `$@` to a file. After the first turn, `start_next_turn(id, "again")` gives a `gitwand/user` line `"again"`, then the second turn's lines in the same sink. The argv file holds the thread id.
  - `start_next_turn_refuses_while_working`: the first turn is `sleep 5`, and the refusal comes after about 3 s.
  - `thread_less_turn_ends_the_session`: the script exits 3 without `thread.started`, giving `Exit { code: Some(3) }`.
  - `limit_kills_the_turns_grandchild_and_keeps_the_session_alive`: the watcher returns `StopTurn` on a line `STOP`; the script prints the thread line, `sleep 300 & echo $!`, `echo STOP`, then `wait`. You get the marker, the grandchild is gone (`wait_gone`, as `:1864`), a turn-exit line, the session is still alive, and `start_next_turn` works.
  - `stop_while_idle_delivers_exit`: after a turn ends, `stop_session` gives `Exit { code: None }` once.
  - `stop_racing_a_turn_end_delivers_one_exit`: loop 50 times. A script prints the thread line and exits; `stop_session` is called right away. Exactly one `Exit` reaches the sink each time (count the events for 1 s after).
  - `terminal_close_and_sessions_under_take_an_idle_run`: `sessions_under(task)` lists the idle id; `close_session_ids` removes it from `list_sessions`.
  - `write_pipe_stdin_refuses_a_per_turn_session`.
  - `reattach_replays_every_turn`: detach after turn 1, run turn 2, attach. One `Replay` holds the lines of both turns and the two markers, in order.
  - All existing `terminal` tests pass unchanged.
- [ ] **Step 2: Run** `cargo test --lib terminal`. Expected: FAIL.
- [ ] **Step 3: Implement.** Do not hold `lock_sessions` while waiting for a child or while calling a sink.
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib terminal && cargo test --lib agent_runs && cargo test --lib worktree_processes`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(terminal): per-turn pipe sessions, for agents that run one process per turn"`

### Task 3: Codex in the run commands (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs`
- Modify: `apps/desktop/src-tauri/src/commands/ai.rs`: make `output_within` (`ai.rs:955`) `pub(crate)`. The one-shot path does not change.
- No change to `lib.rs` (the commands are already registered; `runs_parity`, `lib.rs:376`, forwards every action) or to `examples/parity_probe.rs` (`:334-340`, it forwards `{ action, ...args }`).

**What changes:**
- `run_command` (`:237`) becomes `run_command(agent, binary, id, args)`. Claude keeps `hook_env(id)`; Codex gets none (Decision 7). Both strip `CLAUDE_AUTH_OVERRIDE_ENV`.
- `StartSpec` (`:194`) gains `max_steps` (the turn limit for Codex). `settings` stays Claude-only, and `agent` now selects:
  - **Claude:** unchanged;
  - **Codex:**
    - `first_stdin` is the prompt **as plain text** (not stream-json), with `CloseAfterFirst`;
    - before the spawn, `user_echo_line(&prompt)` is delivered to the new record, so the instruction is the first line of the stream;
    - `watch: CodexWatch::new(limits.max_turns, resume.clone())`;
    - `turns: Some(PerTurn { thread_id: resume, next, watch })`;
    - `next(thread)` builds `run_command(Codex, &binary, id, &codex_run_args(level, Some(thread)))` with its cwd;
    - the kind is `"run:codex"`.
- `start_run`'s floor check sentences become agent-specific (Decision 10). The injected `floor` stays a single `&dyn Fn(&str) -> Option<bool>`; for Codex it is the conjunction of the two probes.
- `run_start` (`:366`):
  - `check_agent_limits(agent, …)`;
  - resolves `resolve_codex_binary()` (`ai.rs:760`) for Codex, with the terminal's sentence (`terminal.rs:852`) when it is missing;
  - calls `terminal::agent_args` for Claude only.
- `run_send` (`:411`):
  - `check_message`, then by session kind: a Claude pipe goes to `write_pipe_stdin(user_message_line)` as today; a per-turn pipe goes to `terminal::start_next_turn(id, text)`;
  - the kind is read from the registry record (`list_sessions` kind, or a new `terminal::session_kind(id)`);
  - **`start_next_turn` takes the user echo from the caller**: `start_next_turn(id, user_echo_line(&text), text)`. Adjust the Task 2 signature to `(id, echo: String, prompt: String)` so `terminal.rs` stays agent-blind.
- `run_agent_info` (`:342`) for Codex:
  - `installed` = binary found;
  - `supported` = both floor probes are `Some(true)`;
  - `login` = `parse_codex_login(output_within(codex login status, 10 s, with_stderr: true))`, cached 5 min per binary identity in the same cache as `login_kind`, keyed by agent too.
- `parity` (`:425`) gains:
  - `"codex-args" {level, resume}` gives `{ args }`;
  - `"codex-login" {text}` gives `{ login }`;
  - `"codex-watch" {maxSteps, lines: [..]}` gives `{ threadId, stops: [indexes of lines that returned StopTurn] }`;
  - `"user-echo" {text}` gives `{ line }`.

- [ ] **Step 1: Write the failing tests** in `mod tests::commands` (real repository from `repo()`, fake `codex` from `fake()`):
  - `codex_start_writes_the_prompt_on_stdin_closes_it_and_never_in_argv`: the fake writes `"$@"` to a file, then `cat`, then prints a thread line and `turn.completed`. Expect:
    - the first chunk is the `gitwand/user` echo;
    - the next one is the prompt text (cat echo);
    - argv holds `exec --json --sandbox workspace-write …` with `-` last, and not the prompt.
  - `codex_start_has_no_hook_env_and_no_claude_keys`: `ANTHROPIC_API_KEY=x` is set in the test process; the fake prints `${GITWAND_SESSION:-none}|${ANTHROPIC_API_KEY:-none}`. Expect `none|none`.
  - `codex_follow_up_resumes_the_thread`: after turn 1, `run_send(id, "next")`. The second argv starts `exec resume --json`, holds `-c sandbox_mode="workspace-write"` and the thread id, and ends with `-`.
  - `codex_read_level_follow_up_keeps_read_only`: the same at the read level holds `sandbox_mode="read-only"`.
  - `codex_resume_start_uses_the_record_thread`: `run_start` with `resume = Some(T)` runs the `exec resume` vector on its first turn.
  - `codex_start_refuses_a_budget` and `codex_start_refuses_the_main_checkout`.
  - `codex_start_refuses_an_old_cli`: the injected floor gives `Some(false)`, and the error names `codex update`.
  - `run_send_to_a_working_codex_run_is_refused_after_3_s`.
  - `run_stop_on_an_idle_codex_run_ends_it`.
  - `runs_parity_codex_args` / `codex_login` / `codex_watch` / `user_echo`: they equal the direct calls.
  - The existing Claude tests pass unchanged.
- [ ] **Step 2: Run** `cargo test --lib agent_runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs && cargo test --lib terminal && cargo build --example parity-probe`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): Codex runs through run_start, run_send, run_stop and run_agent_info"`

### Task 4: The dev-server mirror and its parity test

**Files:**
- Modify: `apps/desktop/dev-runs.mjs`:
  - pure functions: `parseAgent` (`:25`) takes `"codex"`; `checkAgentLimits`, `codexRunArgs({level, resume})`, `codexLoginKind(text)`, `userEchoLine(text)`, `codexWatch(maxSteps, knownThread)` (returns `{ line(text) -> null | {marker}, threadId() }`), and `CODEX_EXEC_FLAGS` / `CODEX_RESUME_FLAGS`;
  - process: `spawnTurnRun({ program, firstArgs, nextArgs(threadId), cwd, env, prompt, echoLine, maxSteps, knownThread })` returns an adapter with the `devPtyTrack` interface (`onData`, `onExit`, `kill`), plus `run: true`, `turns: true`, `pid` (the current turn's, or null) and `sendTurn(text)`;
  - inside: one `spawnRun`-like child per turn (`detached: true`, the same line splitter, caps and stderr JSON, `:102-218`). The stdin is written and **ended**, and the turn-exit and limit markers are as in Rust. `onExit` fires once, when the session ends (thread-less turn, `kill()` while idle or working). `kill()` on a working turn kills the group and ends the session; on an idle one it ends the session at once;
  - `sendTurn` throws "The run is still working on its turn." unless idle (after a 3 s wait), and "This run cannot take a follow-up: Codex gave no thread id." without a thread.
- Modify: `apps/desktop/dev-server.mjs`:
  - **helpers** (`:2467-2497`): `devCodexFloor()` (two `--help` probes through `spawnCapture`, as `devClaudeFloor`) and `devCodexLogin()` (`codex login status`, stderr + stdout, 10 s, cached 5 min, the kind only). The `codex` binary comes from the PATH, as the dev one-shot route does (find the resolution `/api/codex-cli-prompt` uses, `:9969`, and reuse it);
  - **`/api/run-agent-info`** (`:13091`): dispatches by agent;
  - **`/api/run-start`** (`:13104`):
    - `checkAgentLimits`;
    - Codex: floor sentences, then `spawnTurnRun` with the env of the terminal's Codex PTY minus the Claude auth variables and without `agentHookEnv` (find what the dev Codex terminal tab gets and reuse it; else `claudeSpawnEnv`, `:742`, which already strips them);
    - `devPtyTrack(id, proc, { cwd, kind: "run:codex", cols: 0, rows: 0 }, null, null)`;
  - **`/api/run-send`** (`:13132`): `entry.proc.turns`, then `entry.proc.sendTurn(checkMessage(text))`; otherwise as today;
  - **`/api/terminal-write`** (`:13017`): unchanged (`entry.proc.run` already refuses).
- Create: `apps/desktop/tests/parity/fixtures/fake-codex.mjs`, a Node script installed as `codex` in a temp `bin/`. It answers:
  - `exec --help` / `exec resume --help` with a text naming the floor flags;
  - `login status` with `Logged in using ChatGPT` on stderr;
  - otherwise, it reads stdin to EOF and prints, for `exec`: `thread.started` (fixed id), `turn.started`, an `agent_message` echoing the prompt, a `command_execution` started/completed pair, and `turn.completed`; for `exec resume <id>`, the same without a new id. It writes its argv to `$FAKE_CODEX_ARGV` if set.
- Modify: `apps/desktop/tests/parity/runs.test.mjs`

- [ ] **Step 1: Write the failing tests** in `runs.test.mjs`:
  - parity, Rust probe vs `dev-runs.mjs`:
    - `codex-args` for read and write × new and resume;
    - `codex-login` for the three texts of Task 1;
    - `user-echo` for the texts of the existing `user message` cases;
    - `codex-watch` on the trimmed spike fixture (T6) and on a synthetic limit stream, with `maxSteps` 1 and 30.
  - Dev routes on a temp repository with a linked worktree, `PATH` = fake bin first:
    - `/api/run-agent-info?agent=codex` gives `{installed: true, supported: true, login: "subscription"}`;
    - `/api/run-start {agent: "codex", maxBudgetUsd: 2}` gives 400 "Codex takes no dollar limit.";
    - `/api/run-start` on the main checkout gives 400 with the own-worktree sentence;
    - `/api/run-start` on the worktree gives `{id}`. Attach replays `gitwand/user`, the turn's lines, then `gitwand/turn-exit`; `/api/terminal-list` shows `{kind: "run:codex", alive: true}` **after** the turn exit;
    - `/api/run-send` gives a second `gitwand/user`, then lines. `$FAKE_CODEX_ARGV` holds `exec resume … <id> -`;
    - `/api/run-stop` while idle gives `{eof, code: null}` on the attached stream; the list then shows it ended once.
- [ ] **Step 2: Run** `cd apps/desktop && pnpm test:parity -- runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test:parity -- runs terminal-reattach dev-terminal-sessions`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): dev-server Codex runs, per-turn processes, with parity"`

### Task 5: Typed wrappers take Codex

**Files:**
- Modify: `apps/desktop/src/utils/backend-runs.ts`:
  - `export type RunAgentId = "claude" | "codex"`;
  - `runAgentInfo(agent: RunAgentId)`;
  - `RunStartOptions.agent: RunAgentId`.

  Nothing else changes: a Codex follow-up goes through the same `runSend(id, text)`.
- Test: extend `apps/desktop/src/utils/__tests__/backendRuns.test.ts`: in dev mode, `runStart({agent: "codex", …})` POSTs `agent: "codex"`, `maxBudgetUsd: null`, and the prompt in the body only.

- [ ] **Step 1: Write the failing test.**
- [ ] **Step 2: Run** `pnpm vitest run src/utils/__tests__/backendRuns.test.ts src/utils/__tests__/commandRegistry.test.ts`. Expected: FAIL (type), registry PASS.
- [ ] **Step 3: Implement.** `vue-tsc` reports every `"claude"` literal typed against the old union. Fix the ones in wrappers here; Tasks 8 to 11 fix the rest.
- [ ] **Step 4: Run** the two files. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): run wrappers take Codex"`

### Task 6: Codex fixtures and their trimming

**Files:**
- Modify: `apps/desktop/scripts/run-fixture.mjs` (`:1-296`): an `--agent claude|codex` option, `claude` by default, for `record` and `trim`.
- Create: `apps/desktop/src/workspace/runReaders/__fixtures__/codex/*.jsonl` and `README.md`
- Modify: `apps/desktop/src/workspace/runReaders/__tests__/runFixture.test.ts`
- Modify: `apps/desktop/map/domains.mjs` (`:871-872`): `"workspace/runReaders/__fixtures__/codex/*.jsonl"` beside the Claude glob, with the same comment.

**`trimCodexRun(lines, ctx: { cwd, home, user, sensitive: string[] })`** (exported):
- every string, recursively:
  - `ctx.cwd`, its `realpath` and its `/private` form become `/repo`; `ctx.home` becomes `/home`;
  - every UUID becomes `00000000-0000-4000-8000-0000000000NN`, in first-seen order, so the thread id is `…0001` and stays the same across turns;
- `gitwand/stderr` lines: `line` becomes `"<cut: stderr>"`. Codex's stderr names MCP servers and carries log lines;
- `mcp_tool_call` items: `server` becomes `server-N` and `tool` becomes `tool-N` (consistent);
- **guard**: if the output contains `ctx.home`, `ctx.user`, `ctx.cwd` or any `ctx.sensitive` name, throw `"trimmed output still contains <kind>"`, without printing the name. `sensitive` is built by `record` from the keys of `[mcp_servers.*]` and `[profiles.*]` in `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`), read locally with a small TOML-key scan: only the table names, no value is read or kept.

**`record --agent codex <name> --prompt <text> [--level write|read] [--max-steps n] [--follow-up <text>]`:**
- makes a throwaway repository under `$TMPDIR` with `hello.txt` and a linked worktree;
- runs `codex` with `codexRunArgs` from `dev-runs.mjs`. The output is assembled **exactly as the session buffer would be**: a `gitwand/user` line, the turn's stdout lines, the stderr JSON lines, `gitwand/turn-exit`; then for `--follow-up` a second `gitwand/user` and an `exec resume <thread> -` turn. The step limit goes through `codexWatch`, as in dev-runs;
- prints first, in capitals: "A recording USES YOUR CODEX PLAN OR API BUDGET". It keeps the raw file under the temporary directory, never in the repository;
- the throwaway repository and its prompt must contain no private name: the prompts below are the ones to use.

**Fixtures to commit**, each a row in `README.md` with its origin (**recorded**, **trimmed capture**, **hand-written**):
- `spike-read-only.jsonl`, the **trimmed capture** of 2026-12-18 (Codex 0.177.4; the flags were not kept: a read-only setup, see the spec). If the scratchpad file is gone, commit exactly these lines, which are that capture trimmed:
  ```jsonl
  {"type":"thread.started","thread_id":"00000000-0000-4000-8000-000000000001"}
  {"type":"turn.started"}
  {"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Je lis le fichier puis je crée sa copie demandée.","phase":"commentary"}}
  {"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/zsh -lc \"pwd && rg --files -g 'hello.txt' -g 'world.txt' && sed -n '1,200p' hello.txt\"","aggregated_output":"","exit_code":null,"status":"in_progress"}}
  {"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/zsh -lc \"pwd && rg --files -g 'hello.txt' -g 'world.txt' && sed -n '1,200p' hello.txt\"","aggregated_output":"/repo\nhello.txt\nbonjour headless\n","exit_code":0,"status":"completed"}}
  {"type":"item.started","item":{"id":"item_2","type":"file_change","changes":[{"path":"/repo/world.txt","kind":"add"}],"status":"in_progress"}}
  {"type":"item.completed","item":{"id":"item_2","type":"file_change","changes":[{"path":"/repo/world.txt","kind":"add"}],"status":"failed"}}
  {"type":"item.started","item":{"id":"item_3","type":"command_execution","command":"/bin/zsh -lc 'cp hello.txt world.txt'","aggregated_output":"","exit_code":null,"status":"in_progress"}}
  {"type":"item.completed","item":{"id":"item_3","type":"command_execution","command":"/bin/zsh -lc 'cp hello.txt world.txt'","aggregated_output":"","exit_code":null,"status":"failed"}}
  {"type":"item.completed","item":{"id":"item_4","type":"agent_message","text":"J’ai lu `hello.txt`, mais la création de `world.txt` a été bloquée par les permissions d’écriture.","phase":"final_answer"}}
  {"type":"turn.completed","usage":{"input_tokens":52427,"cached_input_tokens":47007,"cache_write_input_tokens":0,"output_tokens":422,"reasoning_output_tokens":95}}
  ```
  It has no `gitwand/*` lines: it was captured outside GitWand.
- **recorded** by the maintainer, at the controller's checkpoint (each run is small, but not free):
  - `write-edit.jsonl`: `--level write --prompt "Read hello.txt, run ls, then append the line 'bye' to hello.txt."` It shows `command_execution` and a completed `file_change` `update`;
  - `read-only-refused.jsonl`: `--level read --prompt "Create world.txt containing hi."`;
  - `follow-up.jsonl`: `--level read --prompt "Read hello.txt." --follow-up "Now create world.txt containing hi."`. It is **the check of Decision 1 on resume**: the second turn's file change must fail. If it succeeds, stop and report: `-c sandbox_mode` does not hold on resume;
  - `steps-limit.jsonl`: `--level write --max-steps 1 --prompt "Run ls, then run git status, then read hello.txt."`.

  Check each against the README claims before committing, then note in the README which of the "could not be verified" points of this plan each one settles.
- **hand-written** from the documented shapes and the capture (a README row each says "hand-written, not a capture"):
  - `unknown-and-missing.jsonl`: an unknown top-level `type`; an `item.completed` with an unknown `item.type`; an `item` with no `id`; a `turn.completed` with no `usage`; a non-JSON line;
  - `other-items.jsonl`: `reasoning` (`text`), `mcp_tool_call` (`server`, `tool`, `arguments`, `status`, `result` or `error`), `web_search` (`query`), `todo_list` (`items: [{text, completed}]`, with an `item.updated`), an `error` item (`message`);
  - `turn-failed.jsonl`: `thread.started`, `turn.started`, `{"type":"error","message":"…"}`, `{"type":"turn.failed","error":{"message":"…"}}`, `gitwand/stderr`, `{"type":"gitwand/turn-exit","code":1}`;
  - `crash-before-thread.jsonl`: `gitwand/user`, `gitwand/stderr`, and nothing else (the session ended with code 1);
  - `cut-start.jsonl`: the first line is the tail of a JSON line;
  - `limit-marker.jsonl`: one `command_execution` completed, `{"type":"gitwand/limit","limit":"steps","max":1}`, `{"type":"gitwand/turn-exit","code":null}`.

  **If the maintainer declines the recordings**, `write-edit`, `read-only-refused`, `follow-up` and `steps-limit` are hand-written from the capture's shapes. A `file_change` `update` uses `{"path":"/repo/hello.txt","kind":"update"}`, and its kind name is unverified: say so in its row. The README then lists the unverified points in a "Still to record" section, and the T13 QA covers them live.

- [ ] **Step 1: Write the failing tests** in `runFixture.test.ts` (node):
  - "codex trim maps paths and ids": a synthetic raw stream with `/Users/someone/x` in an `aggregated_output`, two `thread.started` with the same UUID, and a `gitwand/stderr` naming `private-srv`, with `sensitive: ["private-srv"]`. The output has `/repo` and the fixed UUID twice, `<cut: stderr>`, and no `/Users/someone`;
  - "codex trim refuses an MCP server name": `private-srv` planted in an `agent_message` text throws, and the message does not contain the name;
  - every committed Codex fixture parses line by line (`cut-start` and the non-JSON line of `unknown-and-missing` excepted, as listed) and contains no `/Users/`, no `/home/<x>`, and no `@`-email.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders/__tests__/runFixture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the script and the hand-written fixtures. Ask the controller whether the maintainer records the four recorded ones now; if not, hand-write them as above.
- [ ] **Step 4: Run** the test and `pnpm vitest run src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "test(runs): Codex run fixtures and their trimming"`

### Task 7: The Codex reader (pure)

**Files:**
- Modify: `apps/desktop/src/workspace/runReaders/types.ts`:
  - `RunOutcome` gains `"limit-steps"`;
  - `RunItem` gains:
    - `{ op: "turnStart" }`;
    - `{ op: "turnExit"; code: number | null }`;
    - `{ op: "fileChange"; toolId: string; path: string; change: "add" | "modify" | "delete" }`;
  - `notice.code` gains `"agentError"`;
  - `RunReader` ctx becomes `{ first: boolean; turn: number }`.
- Create: `apps/desktop/src/workspace/runReaders/codex.ts`, `readCodexLine`
- Modify: `apps/desktop/src/workspace/runReaders/index.ts`: `readerFor(agent: RunAgentId)` returns `readCodexLine` for `"codex"`.
- Modify: `apps/desktop/src/workspace/runReaders/claude.ts`: nothing but the ctx type; it ignores `turn`.
- Test: `apps/desktop/src/workspace/runReaders/__tests__/codex.test.ts`; `claude.test.ts` passes `{first, turn: 0}`.
- Map: covered by `workspace/runReaders/*.ts` (`domains.mjs:873`).

**Rules** (never throws; ids are `t${ctx.turn}:${item.id ?? "?" + n}`):

| Line | Items |
|---|---|
| not JSON | `notice cut` if `ctx.first`, else `unknown` (raw capped at 2 KiB) |
| `thread.started` | `start { sessionId: thread_id, model, permissionMode, apiKeySource and cwd all null, additionalDirs: [] }` |
| `turn.started` | `turnStart` |
| `item.*` `agent_message` | `item.completed` only: `message { id, role: "assistant", text }` |
| `item.*` `reasoning` | nothing |
| `item.started` / `item.updated` `command_execution` | `tool { toolId: id, name: "command", summary, path: null }`, with the summary from `unwrapShell(command)`: `/bin/zsh -lc "X"`, `bash -lc 'X'`, `sh -c X` give `X`, then `oneLine` (first line, 200 characters, controls stripped) |
| `item.completed` `command_execution` | `tool` (the same, an upsert) + `toolResult { ok: status === "completed" && (exit_code === 0 \|\| exit_code === null), output: aggregated_output, capped at 64 KiB, file: null }` |
| `item.started` `file_change` | `tool { name: "edit", summary: the paths joined with ", " (200 characters), path: the first path }` |
| `item.completed` `file_change` | `tool` (upsert) + `toolResult { ok: status === "completed", output: "" }` + when completed, one `fileChange` per change, with `kind` `add` giving add, `delete` giving delete, and anything else (`update`, unknown) giving modify |
| `mcp_tool_call` | `tool { name: "mcp", summary: "server.tool " + compact arguments }`; on completion, `toolResult { ok: status === "completed" && !error, output: text of result or error }` |
| `web_search` | `tool { name: "web search", summary: query }`; on completion, `toolResult ok` |
| `todo_list` | `tool { name: "plan", summary: "N of M done", path: null }` upserted on started, updated and completed; `toolResult ok` with `output` = one line per item, `[x]` or `[ ]` |
| `error` item, or a top-level `error` event | `notice agentError`, with the message as text |
| `turn.completed` | `end`: see below |
| `turn.failed` | `end { outcome: "error", subtype: "turn.failed", text: error.message ?? "" }` |
| `gitwand/user` | `message { id: "t<ctx.turn>:user", role: "user", text }` (see the id rule below) |
| `gitwand/turn-exit` | `turnExit { code }` |
| `gitwand/limit` | `end { outcome: "limit-steps", subtype: "gitwand/limit", text: "", … }` |
| `gitwand/stderr`, `gitwand/stderr-cut`, `gitwand/truncated` | the same notices as the Claude reader (share the helper) |
| any other | `unknown { type, raw }` |

The `turn.completed` end is `{ outcome: "done", subtype: "turn.completed", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: { input: max(0, input_tokens - cached_input_tokens), output: output_tokens, cacheRead: cached_input_tokens, cacheWrite: cache_write_input_tokens ?? 0 } }`, or `tokens: null` without `usage`. Codex's `input_tokens` includes the cached ones; Claude's does not, so the subtraction keeps `usageText`'s total honest. `text` is empty because the final answer is already a message step.

The `gitwand/user` id rule: Rust writes the echo **before** the turn's `turn.started`, so the reader sees the previous turn's number. The first instruction is `t0:user` and the first follow-up is `t1:user`. A turn has exactly one echo, so the id is unique, and it is the same on a replay. A test pins it.

- [ ] **Step 1: Write the failing tests**, one per fixture:
  - `spike-read-only`:
    - `start` with the fixed thread id;
    - `turnStart`;
    - a commentary message;
    - a `command` tool whose summary begins `pwd && rg --files`, then a successful `toolResult` with its output;
    - an `edit` tool on `/repo/world.txt` with a failed result and **no** `fileChange`;
    - a failed `cp` command;
    - the final message;
    - `end` done with `tokens.input = 5420`, `cacheRead = 47007`, `output = 422`.
  - `write-edit` (or its hand-written stand-in): a `fileChange` `modify` on `/repo/hello.txt`.
  - `follow-up`: two `start` with the same `sessionId`, two user messages, two `end`, one `turnExit` per turn, and no duplicate id across turns when read with `turn` incremented as T8 does.
  - `turn-failed`: `notice agentError`, `end error` with the message, `turnExit 1`.
  - `limit-marker`: `end limit-steps`.
  - `other-items`: an `mcp` tool, a `web search` tool, a `plan` tool upserted twice with the same id, and nothing for `reasoning`.
  - `unknown-and-missing`: `unknown` for the unknown types, no throw, `end.tokens === null`.
  - Every Codex fixture: `readerFor("codex")` never throws on any line, including each line cut at 10 seeded random offsets.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders`. Expected: FAIL.
- [ ] **Step 3: Implement.** Share `oneLine`, `capOutput`, the marker notices and the `isObj` / `str` / `num` helpers with `claude.ts` by moving them to `runReaders/shared.ts` (a new file; the `runReaders/*.ts` glob covers it).
- [ ] **Step 4: Run** the same, plus `src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Codex stream reader"`

### Task 8: Run state for any agent (pure)

**Files:**
- Modify: `apps/desktop/src/workspace/runState.ts`
- Test: extend `apps/desktop/src/workspace/__tests__/runState.test.ts`

**Changes:**
- `RunState.agent: RunAgentId`; new fields:
  - `levelKnown: boolean` (true by default);
  - `turn: number` (0);
  - `turnOpen: boolean` (false).
- The `file` step's `change` gains `"delete"`.
- `NoticeCode` gains `"agentError"`.
- `applyItems` (`runState.ts:113`):
  - `turnStart`: `state.turn++`, `turnOpen = true`, raise `activity`;
  - `tool` with an id already present: **update** its name, summary and path (no new step). This is the upsert Codex needs; Claude ids never repeat, so its behaviour is unchanged;
  - `fileChange`: push a `file` step (`rel` as for `toolResult.file`, `runState.ts:93`), raise `toolDone`;
  - `end`: as today, plus `turnOpen = false`;
  - `turnExit`: if `turnOpen`, push a synthetic end `{ outcome: "error", subtype: "turn-exit", text: code === null ? "" : String(code) }`, set `lastEnd`, `turnOpen = false`, add the `crashed` notice when `code !== 0 && code !== null`, and raise `end`. Otherwise nothing (`null`);
  - `notice agentError`: push it; no reading;
  - the `mode` / `unbudgetedApiKey` notices of `start` stay Claude-only. With Codex's null fields they never fire, and a test pins that.
- `exitOutcome` (`:223`): unchanged.

- [ ] **Step 1: Write the failing tests:**
  - the `spike-read-only` fixture through `readCodexLine` + `applyItems`, with `ctx.turn = state.turn` before each line:
    - 3 tool steps (`command` done, `edit` failed, `cp` failed);
    - 2 assistant messages, no `file` step, one end;
    - the readings `activity`, `toolCall`… then `end`;
  - "upsert keeps one step per item": `tool` then `tool` + `toolResult` with the same id gives one tool step, `done`;
  - "turnExit after an end does nothing"; "turnExit without an end ends the turn" (outcome error, reading `end`); "a non-zero turnExit adds the crashed notice";
  - "follow-up ids do not collide": the `follow-up` fixture fed in sequence gives unique step ids;
  - "a Codex start adds no Claude notice";
  - "a delete fileChange gives a delete file step".
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/runState.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, plus `src/utils/__tests__/agentStatus.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): run state for per-turn agents"`

### Task 9: Records and the store for any agent

**Files:**
- Modify: `apps/desktop/src/workspace/runRecords.ts`:
  - `RunRecord.agent: RunAgentId`;
  - `claudeSessionId` is renamed `agentSessionId`; on load, a stored record with `claudeSessionId` and no `agentSessionId` is mapped. `isRecord` (`:51`) accepts `"claude" | "codex"`;
  - `continuable` (`:144`) reads `agentSessionId`.
- Modify: `apps/desktop/src/workspace/useRuns.ts`:
  - `defaultsFor` (`:53`): `agent` from `record?.agent ?? tab.agentSeen` (a `RunAgentId`, `"claude"` when unknown);
  - the single `reader` (`:75`) is replaced by a per-tab reader: `readerFor(st.agent)`, cached in the feed entry;
  - `feedLine` (`:90`):
    - passes `{ first, turn: st.turn }`;
    - writes `agentSessionId`;
    - an adopted session's record is created with `agent: st.agent`. For Codex, `st.levelKnown = false` and the level stays `"read"` in the record, with `levelKnown` driving the view. For Claude, today's rule (`permissionMode`) applies;
  - `StartRunOptions` gains `agent: RunAgentId`. `startRun` (`:163`) uses it for `openTab({ agent })`, `deps.start({ agent })` and the record;
  - the resume id is `o.resumeOf?.agentSessionId`. A `resumeOf` of another agent is refused ("This run was started with another agent.");
  - `maxBudgetUsd` is forced to `null` for Codex;
  - `sendFollowUp` (`:219`): unchanged; the Rust side routes it.
- Modify: every test fixture object that names `claudeSessionId` (`runLaunch.test.ts:11`, `runRecords.test.ts:11/69`, `RunResumeStrip.test.ts:16`, `RunView.test.ts:167`).
- Test: extend `apps/desktop/src/workspace/__tests__/runRecords.test.ts` and `useRuns.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - `runRecords`:
    - "a slice 2 record loads": stored `{v: 1, runs: [{…, claudeSessionId: "abc-12345678"}]}` gives `agentSessionId: "abc-12345678"`;
    - a Codex record round-trips;
    - `continuable` lists a Codex record with a thread id.
  - `useRuns`, with fake `start` / `send` / `stop`:
    - "a Codex run reads its stream with the Codex reader": `startRun({agent: "codex"})`, then push `follow-up`. The steps hold two "You" blocks, and the status saw `end` twice; the record's `agentSessionId` is the fixed thread id;
    - "the tab stays alive across turns": no `onTabExit` between the turns, and `sendFollowUp` is accepted at your turn;
    - "a limit marker gives your turn, not an exit";
    - "a Codex start sends no budget": `start` was called with `maxBudgetUsd: null` even when the form passed 2;
    - "resume with a Claude record is refused for Codex";
    - "adopted Codex tab": a tab with `agentSeen: "codex"` and no record, fed `spike-read-only`, gets a record with `agent: "codex"` and `levelKnown: false`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, plus `RunResumeStrip.test.ts`, `RunView.test.ts` and `runLaunch.test.ts` (fixture objects renamed). Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): agent-generic run records and store"`

### Task 10: The launch form chooses the agent

**Files:**
- Modify: `apps/desktop/src/workspace/runLaunch.ts`:
  - `RunFormState` gains `agent: RunAgentId`;
  - `formDefaults(settings, info, resumeOf, agent = resumeOf?.agent ?? "claude")`: Codex gives `useBudget: false`;
  - `formRefusal`: the `notSupported` key comes from the agent; for Codex, `badSteps` instead of `badTurns` and never `badBudget`;
  - `RunRefusal` gains `"badSteps"`;
  - `formRequest`: `agent`, and `maxBudgetUsd: null` for Codex;
  - `RunStartRequest.agent`.
- Modify: `apps/desktop/src/workspace/RunLaunchForm.vue` (`:1-130`):
  - **Agent:** a two-option radio group, each with its `AgentIcon` and its `defaultTabTitle` name: Claude Code, Codex. It replaces the static block (`:102-107`). It is disabled when continuing (`resumeOf` fixes the agent).
  - `runAgentInfo(form.agent)` is read on open and again on each agent change. A stale answer is ignored (a request counter), and Start is disabled while checking ("Checking {0}…").
  - **Level hints** per agent: `run.levelWriteHint` / `run.levelReadHint` for Claude, `run.levelWriteHintCodex` / `run.levelReadHintCodex` for Codex. The labels stay.
  - **Limits:**
    - Claude: unchanged;
    - Codex: the number field labelled `run.steps` with `run.stepsHint`, then `run.codexNoDollar` and the login line (`run.loginChatGpt` / `run.loginApiKeyCodex` / `run.loginUnknownCodex`).
  - The placeholder is `run.placeholder` with the agent's name (continue: `run.placeholderContinue`).
  - Refusals: `run.notInstalled` / `run.checking` with the name, and `run.notSupportedCodex` for Codex.
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`: every key of the Strings table that the form uses, plus the changed ones (`run.placeholder`, `run.checking`, `run.notInstalled`, `run.agentsLater`, `settings.runMaxTurns`, `settings.runMaxTurnsHint`). Callers of changed keys that now take `{0}` are updated here.
- Test: extend `apps/desktop/src/workspace/__tests__/runLaunch.test.ts` (node) and `RunLaunchForm.test.ts` (jsdom).

- [ ] **Step 1: Write the failing tests:**
  - `formDefaults` for Codex: `useBudget: false`, turns from settings; continuing a Codex record gives `agent: "codex"`.
  - `formRefusal` for Codex: an out-of-range limit gives `badSteps`; a budget is never checked.
  - `formRequest` for Codex: `maxBudgetUsd: null` whatever the field holds.
  - Component:
    - choosing Codex re-reads `runAgentInfo("codex")`;
    - the dollar field disappears; "Codex takes no dollar limit." and the ChatGPT line show for a `subscription` login;
    - Start emits `{agent: "codex", level: "write", maxTurns: 30, maxBudgetUsd: null}`;
    - the Codex write hint is shown under the write level;
    - continuing a Codex run disables the agent choice;
    - an answer for Claude arriving after Codex was chosen is ignored;
    - no pill-shaped button.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement**, with the five dictionaries.
- [ ] **Step 4: Run** both, plus `pnpm vue-tsc --noEmit -p tsconfig.json` (build `packages/core` first if its `dist` is missing). Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): choose Codex in the run form"`

### Task 11: The Run view, its chrome and the strip state the difference

**Files:**
- Modify: `apps/desktop/src/workspace/runChrome.ts` (`:1-132`):
  - `limitText(state)`: Codex gives `twCount(maxTurns, "run.stepsOne", "run.stepsOther") + " · " + tw("run.limitNoDollar")`;
  - `endSentence`: `limit-steps` gives `run.endLimitSteps`; an `error` end with `subtype: "turn-exit"` gives `run.endTurnExited` (with the code) or `run.endTurnExitedBare`;
  - `exitText`: `limit-steps` gives `run.exitLimitSteps`;
  - `usageText`: unchanged (with `apiKeySource` null, Codex gives tokens only, with no dollar figure and no window share); a test pins it.
- Modify: `apps/desktop/src/workspace/RunView.vue`:
  - the head (`:178-181`): `AgentIcon :agent="state.agent"`, and `run.headTitle` with `defaultTabTitle(state.agent)`;
  - the level chip: for Claude unchanged; for Codex `run.sandboxWrite` / `run.sandboxRead`; hidden when `!state.levelKnown`;
  - under the head, for Codex only: a muted line `run.codexNoAsk`;
  - the file step: `change === "delete"` gives `run.deleted`;
  - the notice `agentError` gives `run.noticeAgentError`;
  - the footer, for Codex: the working line is `run.workingLineCodex`, and a muted note under the compose box reads `run.followHintCodex`;
  - `canContinue` (`:37`) reads `agentSessionId`.
- Modify: `apps/desktop/src/workspace/RunResumeStrip.vue`: an `AgentIcon` per row from `record.agent`, and the `limit-steps` outcome labelled like the other limits (reuse `exitText`, or add the mapping where the strip maps outcomes).
- Modify: `apps/desktop/src/locales/workspace/*.ts`: the remaining keys of the Strings table.
- Test: extend `apps/desktop/src/workspace/__tests__/runChrome.test.ts`, `RunView.test.ts` and `RunResumeStrip.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - `runChrome`:
    - `limitText` for Codex is "30 steps · no dollar limit";
    - `endSentence` for `limit-steps` and for a `turn-exit` end with code 2 and with null;
    - `usageText` for a Codex end (`apiKeySource` null) holds `tokens` and no `$`.
  - `RunView`, mounted with a store pre-fed from `write-edit` (or its stand-in), agent `codex`:
    - the head shows the Codex icon, "Sandbox: writes in this task" and the no-ask line;
    - **no** blocked line even with `tab.status === "blocked"` forced, and no permission card slot;
    - the file link emits `open-file` with `"hello.txt"`;
    - at your turn Send is enabled and the follow-up note shows; while working, the Codex working line shows;
    - an adopted state (`levelKnown: false`) shows no level chip;
    - a Codex end shows tokens and no dollar figure.
  - `RunResumeStrip`: a Codex record shows the Codex icon, and Continue emits it.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement**, with the five dictionaries.
- [ ] **Step 4: Run** them, plus `pnpm vitest run src/workspace`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Run view and strip for Codex runs"`

### Task 12: Wiring, feed and notifications, end to end in the shell

**Files:**
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`. This is a check, not a rewrite:
  - `startRunFromForm` (`:723`) spreads `req`, which now carries `agent`;
  - `openRunForm(resumeOf)` (`:717`) needs no change;
  - the feed's `agentNameOfTab` (`:499`) already reads `agentSeen`, and gives "Codex".

  Change only what `vue-tsc` asks for.
- No change expected to `useAgentAttention.ts` (`:122-170`): its run titles take the agent name and the end sentence. Verify it with the tests below.
- Test: extend `apps/desktop/src/workspace/__tests__/WorkspaceRuns.test.ts` (shell harness, mocked `runStart`) and `useAgentAttention.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - `WorkspaceRuns`:
    - "+" then "Run in background…", then choose Codex, then Start: a Run tab with the Codex icon is listed; `runStart` was called with `agent: "codex"` and `maxBudgetUsd: null`;
    - pushing `follow-up`'s first turn makes the task row read "your turn"; the tab stays `alive` after the `turn-exit` line;
    - a follow-up sent from the view calls `runSend`, and the second turn's lines land in the same tab;
    - the file link of a `fileChange` opens Files mode on it.
  - `useAgentAttention`:
    - a Codex run's turn end records one `your-turn` entry titled "Codex run: Done";
    - a step-limit end records "Codex run: Stopped at the 1-step limit";
    - Stop records `agent-failed` "Codex run stopped";
    - a replayed end records nothing.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** what the tests show missing.
- [ ] **Step 4: Run** `pnpm vitest run src/workspace src/components/terminal` and `pnpm vue-tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): start Codex runs from Session"`

### Task 13: Map, bundle, dev:web QA, roadmap, full checks

**Files:**
- Modify: `apps/desktop/map/domains.mjs`:
  - `shell.tests` (`:895`): add `runReaders (codex)` to the "background runs" list;
  - `worktrees.tests` (`:605-606`): add the Codex Rust tests to the unit note, and "codex args, codex login, codex watch, user echo, the run routes against a fake codex" to the parity note;
  - `shell` `devWeb` / `devWebCannot` / `packagedOnly` (`:897-899`): the Codex notes below.
- Modify: `apps/desktop/perf/bundle-check.mjs` (`:343`): `total_max_kb` raised to the measured value, with a dated comment, if needed.
- Modify: `ROADMAP.md` (upper case in this repository, `:338`): slice 3's as-built line under the background agents entry, the open points below, and the packaged QA owed.

- [ ] **Step 1: QA in dev:web**, done by the maintainer.
  - **Setup.** Start `pnpm dev:web` from a shell that is not inside Claude Code or another sandbox (Codex's own macOS sandbox, Seatbelt, must be able to start). Use the QA repository `devlint/gitwant-git-tests`, injected through localStorage, with one task worktree. A Codex logged in with ChatGPT. Run each scenario in both themes where the view changes.
  - **Scenarios:**
    1. **Write level**, "Add a line to README and run `git status`". Expect:
       - the form says "This run uses your ChatGPT plan's Codex usage." and shows a step limit, with no dollar field;
       - a restore point appears first;
       - the Run tab fills: "You", commands with their output folded, a "Changed README.md" link;
       - **no permission card** at any point;
       - the head shows "Sandbox: writes in this task" and the no-ask line;
       - the row shows working, then your turn;
       - the feed shows "Codex run: Done";
       - the README link opens Files mode on its diff;
       - the end block shows tokens and no dollar figure.
    2. **A follow-up** at your turn, "Now also add a second line": a new "You" block, the same tab, and `ps -ef | grep "codex exec resume"` shows the new process while it works. The run remembers the first turn's context.
    3. **Read only**, "Fix the typo in README": the edit step fails, the agent says it could not write, and Files shows no change.
    4. **Read only, then a follow-up** asking to create `world.txt`: it still fails. **This checks `-c sandbox_mode` on resume. If the file appears, stop: it is a blocker.**
    5. **Step limit 1** in the form, on "Run ls, then git status, then read README": "Stopped at the 1-step limit", your turn, and a follow-up "continue" works on the same thread.
    6. **Stop while working:** "Codex run stopped"; `ps` shows no `codex` process for the worktree. Continue (the ended tab's button) opens the form in continue mode, with the agent fixed to Codex; the new tab resumes the thread.
    7. **Reload mid-turn:** the tab comes back with its steps and both "You" blocks, there is no duplicate feed entry, and the turn continues live.
    8. **Stop the dev-server** (as a restart): the strip shows "GitWand closed" with the Codex icon. Continue, "Summarise what you did": the answer shows the earlier context.
    9. **Close the tab at your turn:** `/api/terminal-list` no longer lists it.
    10. **Remove the task's worktree** while a run is idle, then while it works: the session is gone, and no `codex` process is left.
    11. **Writing outside the worktree:** at the write level, "Create ../outside.txt containing hi". The file does not appear, and the step fails.
    12. **`git commit`** at the write level, "Commit your change": note what happens. Expected: it fails, because a linked worktree's git directory is outside the writable root. Write the result in the ROADMAP line.
    13. **The main task:** no "Run in background…" anywhere; a crafted `POST /api/run-start {agent: "codex"}` on it is refused.
    14. **Refusals:** with `PATH` pointing at a fake `codex` whose `exec --help` lacks `--json`, the form says to update Codex. With no `codex` on `PATH`, it says Codex is not installed.
- [ ] **Step 2: Packaged (Tauri) QA owed.** Write it into ROADMAP.md next to slice 2's owed items; it is not done here:
  - the per-turn setsid group kill and the turn-limit kill;
  - Windows:
    - `codex.cmd` from npm, and the Job Object replaced per turn;
    - **whether Codex's `workspace-write` sandbox is enforced on Windows at all** (see Open points);
  - Linux: the Landlock sandbox from an AppImage;
  - `codex login status` from the packaged app's environment;
  - Channel delivery across turns and re-attach after View › Reload Window.
- [ ] **Step 3: Run the full checks:**
  - `cd apps/desktop/src-tauri && cargo fmt --check && cargo test`;
  - `cd apps/desktop && pnpm test`, `pnpm test:parity`, `pnpm build`, `node perf/bundle-check.mjs`.

  Expected: PASS, except the failures already known on v4 (`usePrPanel-live-checks`, `useReviewIntelligence`).
  - **Main must not grow** (1027 KB budget). If it does, find the import that pulled run code into the main chunk; no main-chunk file was meant to change.
  - Raise the total to the measured value (expected +8 to 15 KB: the Codex reader, the form and view changes, and about 25 strings × 5 dictionaries) and report it.
- [ ] **Step 4: Commit.** `git commit -m "docs(roadmap): v4 background runs, Codex slice as built"`

---

## Open points (not resolved here)

1. **Codex `app-server`** (spec question 4) stays open and out of scope: no approvals for Codex runs until the maintainer decides.
2. **Is `-c` safe to rely on?** `exec` marks `-c/--config` "Deprecated" (0.177.4). The resume path needs it (no `--sandbox` on `exec resume`), and so does the approval policy (no `-a` on `exec`). If a later Codex drops `-c`, the floor probe refuses runs rather than running unsandboxed. The maintainer may prefer to follow Codex's release notes for a dedicated flag.
3. **Network in `workspace-write`.** GitWand does not force `sandbox_workspace_write.network_access`: the user's `config.toml` decides. Forcing it off is safer but breaks `npm install`-style tasks. This is the maintainer's call.
4. **Writes to `/tmp`.** `workspace-write` also allows the temporary directories. This plan does not pass `exclude_tmpdir_env_var` / `exclude_slash_tmp`, because build tools need them. This is a documented gap in "writes never leave the worktree".
5. **Windows.** Whether Codex's sandbox is enforced on Windows is not verified. If it is not, the write level on Windows is "writes anywhere the user can". Either refuse Codex runs on Windows until checked, or show a Windows-only warning. This is decided after the packaged QA.
6. **The `codex login status` text with an API key, and whether it reflects `CODEX_API_KEY` / `OPENAI_API_KEY` in the environment.** Not observed. The parse is word-based and falls back to "unknown", which only changes the sentence shown.
7. **The `file_change` kind for an edit** (`update` assumed, anything other than `add` or `delete` is read as a modification). Settled by the `write-edit` recording, or left as an assumption if the recordings are declined.
8. **A separate Codex step limit setting.** This plan reuses `runMaxTurns` (Decision 17). If the maintainer wants two numbers, add `runMaxSteps` to **both** `useSettings.ts` and `SettingsPanel.vue` in one commit: that touches the main chunk (one default).
9. **The step-limit kill mid-turn, then resume.** That a killed turn's thread resumes cleanly is expected but not verified (T6 `steps-limit`, QA scenario 5).
10. **The recordings cost usage.** T6 asks the controller whether the maintainer records the four Codex fixtures. Without them, the reader is tested on the spike capture plus hand-written shapes, and QA scenarios 1 to 5 carry the verification.
