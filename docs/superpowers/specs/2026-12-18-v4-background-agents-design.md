# v4 workspace: background agents (headless runs)

Date: 2026-12-18. Status: design; the maintainer's decisions of 2026-12-18 are recorded under "Decisions", and the slice 1 spike's results under "Spike results". Asked by the maintainer the same day ("could the AI CLIs work headless?").

## Intent

Today an agent in GitWand 4 is an interactive program in a terminal tab. GitWand reads its state from the side: Claude Code's hooks, OSC 7501, the terminal title. The person watches the terminal, answers in it, or answers a permission card.

Every agent CLI GitWand launches can also run **headless**:

- it gets an instruction;
- it works with no terminal;
- it writes what it does as JSON events, one per line, and exits.

GitWand would then **run** the agent instead of hosting its terminal, and **draw** the run itself:

- the messages;
- the files read and changed;
- the commands run;
- the permission requests;
- the cost.

Use cases, in the order they pay off:

1. **Hand off a task and get on with something else.** "Do this in this task's worktree, tell me when it is done." No tab to watch; the task row shows the run's state, the activity feed and a notification say when it ends, and the result is reviewed in Files and Integration as today.
2. **A readable record instead of a scrollback.** A run is a list of steps (message, file change, command, denial) that can be read after the fact, linked to the files it touched.
3. **Several attempts at once** (v4.2, "compare two attempts at the same task side by side"): the same instruction to two agents, or in two worktrees, then compare the diffs.
4. **Actions and Bots** (asked by the maintainer the same day, see "Actions and Bots" below): a saved instruction launched in one click, then the same instruction started by an event, such as a CI failure on a task's PR that starts a run proposing a fix, waiting for review.

## What already exists (and is not this)

GitWand already calls the CLIs headless, for **one-shot text answers**: the AI providers `claude-code-cli` (`claude -p`), `codex-cli` (`codex exec`), `opencode-cli` (`opencode run`), `copilot-cli` (`copilot -p`) and `antigravity-cli` (`agy -p`). These serve the commit message, review and conflict suggestions with the user's subscription and no API key (`commands/ai.rs`, `composables/useAIProvider.ts`). They are deliberately locked down: the prompt goes in on stdin, the CLI gets no tools (`claude_lockdown_args`; Copilot `--deny-tool=shell/write/url`), and only the final text is read.

A background run differs on three points:

- the agent **has its tools** and edits the worktree;
- GitWand reads the **event stream**, not just the final text;
- permissions are **answered**, not denied.

The one-shot code stays as it is. Some of its parts can be shared:

- binary resolution;
- environment stripping (`strip_claude_auth_env`);
- the capability probe (`claude_caps`, `help_has_flag`).

## What the CLIs offer (checked 2026-12-18)

These findings come from three sources:

- the `--help` of the installed versions: Claude Code 2.1.352, Codex 0.177.4, OpenCode 2.4.4 and Vibe 3.2.4;
- the official docs;
- one real run of each: read `hello.txt`, then create `world.txt`, in a throwaway git repository. Claude and Codex were set to refuse the write.

### Claude Code

`claude -p "<prompt>" --output-format stream-json --verbose`.

The run produces one JSON event per line:

1. `system` events:
   - `hook_started` / `hook_response` for each SessionStart hook;
   - then `system/init`, with `session_id`, `model`, `cwd`, `permissionMode` and `apiKeySource: "none"` (the subscription login was used).
2. `assistant` messages whose `content` holds:
   - `tool_use`, for example `{name: "Read", input: {file_path}}`;
   - `thinking`;
   - `text`.
3. `user` messages carrying the `tool_result`, with a structured `tool_use_result`.
4. `rate_limit_event`: the subscription windows and their utilisation.
5. `system/permission_denied`, with `tool_name`, `tool_use_id` and `decision_reason`.
6. Last, `result` with `subtype: "success"`, `is_error`, `num_turns`, `result` (the final text), `permission_denials[]`, `total_cost_usd`, `usage` and `duration_ms`.

Other useful flags:

- `--input-format stream-json`: a running process takes follow-up messages on stdin.
- `--resume <id>` and `--session-id <uuid>`.
- `--max-turns` and `--max-budget-usd`.
- `--allowedTools` / `--disallowedTools` and `--permission-mode`.

How permission prompts are answered in `-p`:

- `--permission-prompts host`, the default: answered by `--permission-prompt-tool` (an MCP tool) or an SDK host.
- `none`: denied, as captured.
- A `PermissionRequest` hook can also approve in `-p`. The docs say so; it is not yet verified with GitWand's held hook.
- Hooks run in `-p` unless `--bare` is passed. `--bare` also drops the subscription login, so GitWand never passes it.

**The cost of starting.** The captured run cost $0.34 for three turns, because it created 39k tokens of prompt cache. The user's global configuration (plugins, skills, MCP servers, CLAUDE.md files) is loaded into every run. With a subscription that is window usage rather than money, but a run is not free. The spike measures what `--setting-sources project` or `--strict-mcp-config` save without breaking the user's setup.

### Codex

`codex exec --json "<prompt>"` writes JSONL on stdout:

- `thread.started` (`thread_id`);
- `turn.started`;
- `item.started` / `item.completed`, whose `item.type` is:
  - `agent_message` (`text`, `phase: "commentary" | "final_answer"`);
  - `command_execution` (`command`, `aggregated_output`, `exit_code`, `status: in_progress | completed | failed`);
  - `file_change` (`changes: [{path, kind: "add" | …}]`, `status`);
  - reasoning, MCP tool calls, web search and plan updates, from the docs (not captured);
- `turn.completed` (`usage`: input, cached, output and reasoning tokens).

Other flags: `codex exec resume <id>` and `--sandbox read-only | workspace-write | danger-full-access`.

**`exec` cannot ask a person.** It "immediately rejects approval requests" (stderr, captured). A writing run must therefore run `--sandbox workspace-write`: writes inside the worktree, no approval. Being asked first needs **`codex app-server`**:

- JSON-RPC 2.0 over stdio, with `thread/start`, `turn/start` and `turn/interrupt`;
- `item/*` notifications;
- approval requests the client answers: `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`, with the decisions `accept`, `acceptForSession`, `decline` and `cancel`.

The docs flag app-server authentication as "never permitted for commercial or hosted services". GitWand is a local desktop app using the user's own login. That reading is the maintainer's to confirm before relying on app-server.

### Mistral Vibe

`vibe -p "<prompt>" --output streaming` writes one JSON object per session entry. Each entry has:

- `id`, `sessionId`, `turnId`, `type` (`message`, `reasoning` or `effect`), `role` and `content`;
- for an `effect`, `detail.toolName` (for example `file_system.write_file`) and `detail.display.summary`.

Other options:

- `--max-turns`, `--max-price`, `--max-tokens` and `--time-limit`;
- `--output-dir` (an `export.json` with usage, cost and stop reason);
- exit codes 0 finished, 1 could not start, 2 API or runtime failure, 3 stopped by a limit.

**Watch out: Vibe's default approval policy is `accept-edits`.** The captured run **wrote `world.txt` with no question asked**. Nobody can answer in headless mode, so anything that would prompt is denied, but edits do not prompt by default. GitWand must always pass `--approval-policy` explicitly and never rely on the user's default.

### OpenCode

There are two options:

- `opencode run --format json`, whose event shape is not documented: capture it before using it;
- `opencode serve`, an HTTP API. It offers `POST /api/session`, `POST /api/session/{id}/prompt` and `GET /api/event` (events including `permission.asked` / `permission.replied`). Permissions are answered with `POST /api/session/{id}/permission/{requestID}/reply`, a body the docs do not show (`openapi.json` has it).

OpenCode is the one CLI whose permissions a host can answer over a documented API.

## Goals

1. **Start a background run on a task.**
   - The input is an instruction, an agent and a permission level.
   - It is started from the launcher in Session or the task's menu, in the task's worktree, never in the main checkout.
2. **A run view in Session**: a tab of a new kind, "Run", next to the terminal tabs, drawn by GitWand:
   - the agent's messages;
   - each tool step on one line: file read, file changed (opens the diff in Files), command (with its output, folded);
   - each denial, with its reason;
   - at the end, the result, the turns, the time and the cost or usage.
3. **The run's state where the agent's state already shows.** The task row, the status bar, the activity feed and notifications already show an agent's state; a run feeds them from its events, with no guessing:
   - **working** while events arrive;
   - **blocked** while a permission waits;
   - **your turn** when the run ends.
4. **Permissions answered on the existing card.**
   - For Claude Code, the same `PermissionRequest` hook the terminal sessions use, with the same "never auto-allow" rule.
   - A run that cannot be asked runs at a level fixed before it starts, chosen in the launch form:
     - Codex `exec`: read-only, or writes in the worktree;
     - Vibe: an explicit `--approval-policy`.
5. **Follow up.** Send another instruction to a finished run (`--resume` / `exec resume`) and see it continue in the same view.
6. **Stop.** Stop a run, killing its whole process tree, with its last state kept.
7. **Limits by default.** A turn limit always (`--max-turns`), and a budget where the CLI takes one (`--max-budget-usd` for Claude, `--max-price` for Vibe), from settings, shown in the launch form.

## Non-goals

- Replacing the terminal tabs. An interactive session stays the way to work *with* an agent; a run is the way to hand work *off*.
- The one-shot AI providers are not touched.
- No run outside a task worktree, and no run on the main checkout.
- No automation trigger before the Bots slice: no CI-failure run, no schedule.
- No "Allow and don't ask again", for the same reason as the permission cards today.
- Not every CLI at once: the first slice runs Claude Code only.

## Anti-goals (a failure even if it works)

- **A run that writes with nobody's consent.** The level is always chosen in the launch form. It defaults to "may change files in this task" (decided: the worktree isolates the run), says so in words, and can be set to read-only for that run. Writes never reach anything outside the task's worktree, and Vibe's `accept-edits` default never applies silently: GitWand always passes the level itself.
- **A run that costs without saying so.** The form shows the limits before the run starts; the view shows the cost or usage when it ends. A run that stops on a limit says which one.
- **A silent stop.** A run that ends on an error, a limit, a crash or the app closing shows how it ended, never just "done".
- **Breaking on a CLI update.** The event readers are tolerant:
  - an unknown event type, or a missing field, becomes a "something happened" line, never an exception;
  - a CLI version below the capability probe's floor gets a plain refusal.

## Design

### Backend (Rust): one run, one child process

- **The command.** `run_start(task_path, agent, prompt, level, limits) -> run_id`:
  - spawns the CLI with no PTY, stdin piped, stdout and stderr read line by line;
  - sets the cwd to the task worktree, through `safe_repo_path` against the task's repository;
  - sends the prompt on stdin (never in argv), as the one-shot path already does.
- **Events.** Each stdout line is emitted to the frontend as `run-event {run_id, seq, line}`. Rust does not interpret the line. It only:
  - caps its length (1 MiB, the terminal session cap);
  - keeps the last N lines, for re-attachment after a reload (the eighth slice's model).
- **The end.** `run-exit {run_id, code, signal}`.
- **Stop.** `run_stop(run_id)` kills the process tree, which is the "one place that spawns processes" item.
- **Environment.**
  - Claude Code: the same stripping as terminal sessions, plus the per-launch `--settings` with GitWand's hooks and `GITWAND_HOOK_URL` / `NONCE` / `SESSION`, so `PermissionRequest` reaches the existing permission pipeline.
  - Codex and Vibe: their own stripping, with no hooks.
- **The flags per agent** live in one function per CLI. It is tested like `claude_lockdown_args` is, from captured `--help` texts.
- **dev:web.** A `dev-server.mjs` route spawns the same way and streams lines over the existing event channel. The registry entry names it.

### Frontend: readers, then one model

- **One reader per CLI.** `workspace/runReaders/{claude,codex,vibe}.ts` each turn a raw line into zero or more `RunStep`:
  - `message` (role, text);
  - `tool` (name, summary, target path, status, output);
  - `fileChange` (path, kind);
  - `denied` (tool, reason);
  - `usage` (tokens, cost, rate limit);
  - `end` (outcome, final text);
  - `unknown` (raw).

  They are pure functions, tested on the runs captured on 2026-12-18 and kept as fixtures.
- **`useRuns`** holds runs per task:
  - their steps and state (`working`, `blocked`, `yourTurn`, `stopped`, `failed`);
  - the session id, for a follow-up.

  It feeds `summarizeSessions`, so the row, the status bar and the notifications need no new path. It also feeds the activity feed.
- **`RunView.vue`** shows a run as a list, not a terminal:
  - messages as text;
  - steps as compact lines with an icon;
  - file changes as links that open the diff in Files;
  - the end as a summary block.

  It uses the workspace visual language and the permission card already in place.
- **The launcher** gets "Run in background…". It opens a small form:
  - the instruction;
  - the agent;
  - the permission level (read only / may change files in this task);
  - the limits (pre-filled from settings).

### Permissions, per CLI

| CLI | First slice | Later |
|---|---|---|
| Claude Code | `PermissionRequest` hook → existing card (to be confirmed by the spike); the fallback is `--permission-prompts none` plus `--allowedTools` for the chosen level | `--permission-prompt-tool` (an MCP tool GitWand serves) if the hook does not hold in `-p` |
| Codex | — | `exec --sandbox workspace-write` or `read-only` (no questions). `app-server` and its real approvals wait for the maintainer's call on its terms (question 4, open) |
| Vibe | — | `--approval-policy ask` (denied, reported) or `accept-edits`, always explicit |
| OpenCode | — | `opencode serve` and its permission API |

## Slices

1. **Spike, Claude Code only** (no UI beyond a raw list). It checks:
   - that a `PermissionRequest` hook is held and answered in `-p` with `stream-json`;
   - that `--input-format stream-json` takes a follow-up while the process lives, or that `--resume` must be used after exit;
   - the start cost with and without `--setting-sources project` / `--strict-mcp-config`.

   It records the fixtures. The maintainer reads the result before slice 2.
2. **Claude Code runs**:
   - the backend commands and the dev-server route;
   - the Claude reader;
   - `useRuns`, `RunView`, the launch form, the state on the row, notifications and feed;
   - stop and follow-up.
3. **Codex**: `exec --json` at a fixed level (the run's level maps to `--sandbox workspace-write` or `read-only`). `app-server` with real approvals stays out until question 4 is decided.
4. **Vibe and OpenCode**: their readers, and OpenCode's permission API.
5. **Actions** (manual): saved instructions, personal and repository-shared, launched on a task (see below).
6. **Bots** (triggered): an Action started by an event, once Actions have proven themselves (see below).
7. **Several attempts** (v4.2): one instruction, two agents or two worktrees, side by side.

## Actions and Bots (slices 5 and 6, asked 2026-12-18)

Both are built on runs; neither adds a new way to execute an agent.

### Actions: a saved instruction, launched in one click

An **Action** is a run's launch form saved under a name:

- the instruction;
- the agent;
- the permission level;
- the limits.

It is launched on a task. Examples:

- "Write tests for what changed";
- "Fix the failing CI";
- "Review the diff and propose fixes";
- "Update the CHANGELOG and the docs";
- "Address the PR's review comments".

- **Variables GitWand fills in** at launch: `{branch}`, `{target}`, `{diff}` (the task's changes against its target), `{failingChecks}` (the failing checks and their logs), `{prComments}` (unresolved review comments), `{taskName}`. GitWand already reads each of these: task changes, PR detail, checks.
  - A variable with nothing to fill (no PR, no failing check) refuses the launch with a sentence rather than sending an empty section.
  - Content is capped, as the one-shot AI prompts are.
- **Two sources.**
  - **Personal** Actions, in the app's settings.
  - **Repository** Actions, in committed files (`.gitwand/actions/<name>.md`: front matter for agent, level and limits; the body is the instruction), so a team shares them.
  - On a name clash the repository's Action wins, and both are listed.
- **Where they are launched**:
  - the Session launcher ("Run an Action…");
  - the task's menu;
  - next to what they act on: "Fix the CI" beside a failing check in the PR pane, "Address comments" beside the review comments.
- **The form opens pre-filled** and can be edited before starting. "Start without asking" is an Action option, off by default.

### Bots: an Action started by an event

A **Bot** pairs an Action with a trigger. The events are ones GitWand already sees:

| Trigger | Source today | Typical Action |
|---|---|---|
| A task's PR has a failing check | the activity feed's CI polling | Fix the failing CI |
| A review comment arrives on a task's PR | the PR pane / feed | Address the review comments |
| An update from the target leaves conflicts | Integration's update step | Resolve the remaining conflicts: GitWand's engine first; the agent only gets what the engine left |
| A task is created | task creation | Set up the worktree (install, first build) |
| A time window (optional, last) | a new scheduler | "Each morning, update the dependencies in a dedicated task" |

The existing custom automations (`useCustomAutomations`: a shell command when a given file is in conflict) are an early form of this. They move under Bots as a trigger plus a shell step, or stay as they are. That is decided in the Bots slice's own spec.

### Rules for both

- **Nothing irreversible without a click.**
  - A run started by an Action or a Bot works in the task's worktree only.
  - It never pushes, merges, publishes a comment, or closes anything.
  - Its result waits in Files and Integration, with an activity feed entry saying which Bot started it and why.
- **Bots are opt-in per repository**, off by default, with limits:
  - runs per Bot per day (default 3);
  - one Bot run at a time per task;
  - no Bot run while a person's agent session is live in the task;
  - the run's own turn limit.
  - A Bot that hits its daily limit says so in the feed and stops for the day.
- **No loops.** A Bot never triggers on an event its own run caused. For example, the CI failing again on the fix it proposed counts against its daily limit, not as a fresh trigger without end.
- **Repository Actions and Bots are untrusted until trusted.** An instruction committed by someone else runs an agent with the user's permissions: a cloned repository must not be able to do that silently.
  - Same rule as worktree hooks (`useWorktreeHookTrust`): GitWand asks once per repository, showing the files.
  - It asks again whenever a file's content changes (keyed by content hash).
  - Until trusted, they are listed but cannot start.
- **A local app has local limits.** A Bot reacts only while GitWand is open: events that happen while it is closed are seen at the next poll and are not replayed one by one. Reacting while the app is closed needs a daemon, or server-side GitHub Actions; that is a separate decision, not part of these slices.

### Open points for their own specs

- The exact file format of `.gitwand/actions/` and whether Bots live in the same files (a `on:` key) or apart.
- Whether a repository Action may set a writing level, or whether the level is always the user's choice at launch.
- The scheduler for time-window Bots (only while the app is open, or never without a daemon).

## Decisions (2026-12-18)

1. **Where a run lives**: a "Run" tab in Session, beside the terminal tabs (the maintainer).
2. **Default level**: "may change files in this task" (the maintainer). Read-only stays one choice away in the launch form.
3. **Limits**: 30 turns. For Claude, no dollar budget on a subscription login (`apiKeySource: "none"`), $2 with an API key. Each limit can be changed in the form and in settings (the maintainer: agreed).
4. **Codex `app-server`**: open; the maintainer does not know. Until it is decided, Codex runs on `exec` at a fixed level and never on `app-server`.
5. **Which Claude configuration a run loads**: left to the spike (the maintainer: "determine it"). The rule it applies:
   - measure the start cost of the same run with the full configuration, with `--setting-sources project,local`, and with `--strict-mcp-config` added;
   - keep the user's full configuration unless a lighter one saves at least half the start tokens **and** still loads the project's CLAUDE.md, its skills and GitWand's hooks;
   - the choice and its numbers are written in this spec before slice 2.

## Spike results (2026-12-18, Claude Code 2.1.352, slice 1)

All checks ran `claude -p --output-format stream-json --verbose` with a `--settings` file that carries the hooks, the way GitWand's terminal sessions pass theirs.

**A. The permission hook works in `-p`.** A local server stood in for GitWand's hook endpoint: it held each `PermissionRequest` for 3 s and then answered with GitWand's `decision_json`.

- Claude waited for the answer.
- `{"behavior":"allow"}` let the `Write` through.
- `{"behavior":"deny","message":…}` blocked it. The stream then carried `system/permission_denied` with `decision_reason` set to the message, the `tool_result` carried the message, the final `result` listed it in `permission_denials`, and the agent quoted the reason.
- Nothing comes on the stream while a request is held. The run's **blocked** state must come from the hook pipeline, which already sets it for terminal sessions, not from the stream.
- No `--permission-prompt-tool` and no `--permission-prompts` flag were needed: the default `host` falls through to the hook.

**B. Follow-ups go to the living process.** With `--input-format stream-json`, a second user message written to stdin as `{"type":"user","message":{"role":"user","content":"…"}}` after the first `result`:

- continued the same session (same `session_id`, a fresh `system/init`, a `result` per turn);
- took 5.6 s;
- added about $0.03 to the session's cumulative `total_cost_usd` (0.425 → 0.452), against about $0.34–0.43 for a cold start.

Closing stdin ends the process with code 0. Decision: **a run keeps its process alive while its tab is open and takes follow-ups on stdin**; `--resume` is only for a run whose process is gone (app restart, crash).

**"No decision" is a refusal.** A hook that answers with an empty body (what GitWand sends on a timeout, an error or a reload) ended as `permission_denied`, the file was not written, and the agent said permission was not granted. This is safe as it stands.

**C. Which configuration a run loads: the user's full configuration** (rule in Decisions §5). Same prompt, in the GitWand worktree; the answer was right in each case, and the flag-settings hook ran in each case.

| Configuration | Start tokens (input + cache write + cache read) | Tools | MCP servers | Skills | Plugins |
|---|---|---|---|---|---|
| Full | 68,348 | 296 | 53 | 118 | 31 |
| `--setting-sources project,local` | 53,462 (−22 %) | 233 | 32 | 25 | 8 |
| the above + `--strict-mcp-config` | 42,440 (−38 %) | 26 | 0 | 25 | 8 |

The lightest form saves 38 %, under the 50 % the rule asked for, and it drops the user's MCP servers and plugins, which a run may need. The floor of about 42k tokens is Claude Code's own system prompt plus the project's CLAUDE.md and skills. The dollar figures of these runs are not comparable: they depend on what the prompt cache already held. Revisit only if real runs show the start cost hurting.

**Fixtures need trimming.** A captured `system/init` lists the user's own plugins, skills, agents and MCP servers by name. The fixtures for the readers' tests are recorded in slice 2 through a trimming step: lists cut to placeholders, paths replaced by `/repo`, ids replaced by fixed ones. Raw captures are never committed.

## Questions for the maintainer (as first asked)


1. **Where does a run live?** As proposed, a "Run" tab in Session beside the terminals. The alternative is the task itself, with no tab, shown in the right pane or in place of the terminal.
2. **The default level.** Proposed: read-only, with writing chosen per run. Or "may change files in this task" by default, since the worktree isolates it? _(Decided: writing by default.)_
3. **Limits.** Defaults proposed: 30 turns; for Claude, no dollar budget on a subscription login (`apiKeySource: "none"`) and $2 with an API key.
4. **Codex `app-server`.** Its docs say its auth is not permitted for "commercial or hosted services". Do you read GitWand, a local app on the user's own login, as outside that, or should Codex stay on `exec` at a fixed level?
5. **The start cost.** Should a run load the user's whole Claude configuration (plugins, skills, MCP servers), or only the project's? Measured in the spike before deciding.
