# v4 background runs, slice 4 (Vibe and OpenCode runs): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Vibe and OpenCode can be handed a task headless, like Claude Code (slice 2) and Codex (slice 3). You choose them in the run form. GitWand draws their runs in the same **Run** tab, with the same store, records, feed and notifications. Two very different agents arrive:

- **Vibe cannot ask.** Its approval policy is set before it starts (`accept-edits` at the write level, `ask` at the read level). Anything that would prompt is refused, and the refusal shows as a denied step. Each follow-up starts `vibe -p` again on the same session (per-turn, as Codex).
- **OpenCode can ask.** GitWand runs one private `opencode serve` per run on loopback, drives it over its HTTP API, reads its event stream (SSE), and answers its permission requests through **the existing permission card**. Its process lives as long as the run tab (as Claude).

**Architecture (one sentence per layer):**
- **Rust.** `agent_runs.rs` gains `RunAgent::Vibe` (arguments, login kind read from Vibe's own file, a line watcher that adds the run's end from `export.json`) and `RunAgent::Opencode` (a new `opencode_run.rs` driver: a loopback HTTP/SSE client, the event filter, the step limit and the permission bridge to `agent_permissions.rs`). `terminal.rs` gains three small seams: a watcher's `finish` lines, a private stdout, and `deliver_line`.
- **dev:web.** `dev-runs.mjs` mirrors both behind the same `devPtyTrack` adapter interface (a generalised `spawnTurnRun` for Vibe, a new `spawnServeRun` for OpenCode). The routes `/api/run-*` take `agent: "vibe" | "opencode"`, with no new route.
- **Frontend.** Pure `runReaders/vibe.ts` and `runReaders/opencode.ts`; `runState` takes a `usage` item; `runRecords` / `useRuns` accept four agents; a small pure `workspace/runAgents.ts` holds what differs per agent (dollar limit, limit word, can it ask). No new Tauri command, no new settings field, no main-chunk file.

**Tech Stack:** Rust (std `process::Command`, std `TcpStream`, the `terminal.rs` registry, `agent_permissions.rs` hub), Vue 3 `<script setup>`, TypeScript, Vitest (node by default, jsdom opt-in), the parity harness (`tests/parity/`).

**Spec:** `docs/superpowers/specs/2026-12-18-v4-background-agents-design.md` (slice 4, permissions table, Decisions 2026-12-18). **Previous plans:** `docs/superpowers/plans/2026-12-18-v4-background-runs-claude.md` (slice 2) and `docs/superpowers/plans/2026-12-18-v4-background-runs-codex.md` (slice 3, merged into `v4` at 73f84c4a). This plan extends the code **as built** at f6e4b521: where the spec or those plans and the code differ, the code wins.

---

## What was verified on 2026-12-20

Run by the planner. **No model was called and no paid task was run.** No API key or token was printed or recorded.

### Vibe 3.2.4 (`~/.local/bin/vibe`, a uv tool shim that execs the bundled Rust CLI `vibe/_bin/vibe-rs`)

1. **`vibe --help`** lists, among others: `-p, --prompt [<PROMPT>]` ("Run in headless (programmatic) mode: send prompt, output response, exit"), `--output <text|json|streaming>`, `--max-turns`, `--max-price` (dollars, root session and subagents), `--max-tokens`, `--time-limit`, `--prompt-file <PATH>` ("instead of -p TEXT or stdin"), `--output-dir <DIR>` ("On every exit, write export.json (Vibe version, effective config, token usage, cost, stop reason, outcome) and a copy of the session journal"), `--approval-policy <ask|accept-edits|smart-approve|auto-approve>` ("Defaults to the 'default_approval_policy' config setting"), `--session-id <UUID>` ("Start the new session under this ID … Refused when a saved session already has it"), `--resume [<SESSION_ID>]`, `-c/--continue`, `--enabled-tools`, `--disabled-tools`, `--trust`, `--worktree`, `--add-dir`, `--auto-approve` (alias `--yolo`), `--smart-approve`, `--agent`, `--model`, `--workdir`. Subcommands: `mcp`, `config`, `logout`, `update`. **No login-status command.**
2. **The CLI's own strings** (read from the binary, no run): "`--resume requires a session ID in programmatic mode`", "`--model only applies to a new session`", "`Pass either -p TEXT or --prompt-file`", "`No prompt provided for programmatic mode`".
3. **Empty stdin probe** (free: no prompt, no model call): `printf '' | vibe -p --output streaming --max-turns 1` exits **1** with `Error: No prompt provided for programmatic mode` on stderr. This is consistent with `-p` (no TEXT) reading stdin, which the help names as a source, but it does **not** prove that a non-empty stdin is read: that needs a model call. QA scenario V1 checks it (see Open points).
4. **Headless approvals, from Vibe's Python source** (`vibe/app_server/approvals/gate.py`, `policy.py`): `GatedCall.can_ask_user` is "False for headless runs, where nobody can answer a prompt". A call the rules send to "ask" is then **denied** with the reason `"Tool execution denied by approval callback"` (`USER_DENIAL_REASON`), settled `("denied", "headless")`. **A headless `-p` run can never be answered.** In the stream, a denial is an `effect` whose `state` is `{"status":"failed","error":{"code":"tool_denied","message":…},"decision":"skip","approvalType":"ask","approvalSource":"user"}` (`_session_api_projection.py`); a call skipped by the rules is `status: "skipped"` with a `reason`.
5. **The policies** (`vibe/core/agents/models.py`): `accept-edits` = "Auto-approves file edits only" (`tools.write_file` and `tools.edit` permission `always`); `ask` = "Requires approval for tool executions". The **builtin default is `accept-edits`** (`vibe_schema.py`). The config key `outside_workdir` (`ask` by default, or `deny`) decides what a file or shell call reaching outside the working directory gets; under headless, `ask` is a denial. **A file named after a builtin policy in an agents directory overrides that policy** ("A file in an agents directory named after one of these overrides the policy"): see Open points.
6. **The run's end is not in the stream.** `RunOutcome` (`vibe/app_server/run_export.py`): `finished` (exit 0); `usage_error`, `config_error` (1); `infrastructure_failure` (2); `turn_limit`, `token_limit`, `price_limit`, `deadline`, `terminated`, `length`, `refusal` (3); `aborted` (4, `--agent-socket` only). `export.json` holds `outcome`, `stop_reason`, `error {message, code}`, `session_id`, `usage {input_tokens, output_tokens, cached_input_tokens, total_tokens}`, `cost_usd`, `steps`, a **redacted `config`**, `warnings`, `limits`, `started_at`, `ended_at`, `subagents`.
7. **A real stream exists**: the spec's spike capture, still at `/private/tmp/claude-501/s/692700990223/scratchpad/headless/vibe/out.jsonl` (Vibe 3.2.4, default policy, so `accept-edits`). Six JSON lines, one per session entry, each written once with its final state: a `message` `role: "user"` with `source: "turn_start"` (**Vibe echoes the instruction**), a `reasoning`, an assistant `message`, two `effect`s (`detail.kind: "file_read"` then `"file_write"`, `detail.toolName: "file_system.read_file"` / `"file_system.write_file"`, `detail.input.filePath` relative, `state.output.filePath` absolute, `state.output.fileExisted: false` for the new file, `decision: "execute"`, `approvalType: "always"`, `approvalSource: "config"`), then the final assistant `message`. **No end line, no usage line.** Its stderr: one line, `Reading API keys from the macOS Keychain …`. The write happened with no question asked, which confirms the spec's warning. The trimmed content is in Task 11.
8. **Entry shapes** beyond the capture, from the protocol models (`vibe/app_server/models.py`) and the demo history in the binary: `state.status` is one of `pending | running | blocked | completed | failed | cancelled | skipped`; `detail.kind` includes `tool`, `shell`, `file_edit`, `file_search`, `file_read`, `todo`, `file_write`, `user_question`, `web_search`, `web_fetch`, `skill`, `subagent`, `worktree`, `process`, `scratchpad`.
9. **Login kind**: `$VIBE_HOME/auth_mechanism.json` (`~/.vibe` by default) holds `{version, mechanism, source, ignore_shell_api_key}`; on this machine `mechanism` is `oidc` (Mistral account sign-in). The other value is `api_key`; `VIBE_AUTH_MECHANISM=api_key` in the environment forces it for a run (`vibe/core/config/models.py`). Only the key names and the `mechanism` word were read; no other value was printed.

### OpenCode 2.4.4 (`/opt/homebrew/bin/opencode`, a Bun-compiled binary)

**Sandbox:** OpenCode writes `~/.local/share/opencode/log/opencode.log` and fails with PermissionDenied inside the Bash sandbox. Every OpenCode probe ran with `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME` pointed at the planner's scratch directory (so it read no user config and touched no user data, and `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`). The `serve` probes also needed the sandbox lifted to bind a loopback port; the server was stopped after each probe. **What GitWand must do at spawn:** nothing special in the app (it is not sandboxed, and a run loads the user's real configuration and data). `pnpm dev:web` must be started outside a sandbox for OpenCode runs, as it already must for Codex; tests use fakes, never the real binary.

1. **`opencode --help`**: a **background service** is the default transport ("`--standalone` Run with a private server instead of the background service", "`--server` Connect to a server URL instead of the background service"); `--auto` "Auto-approve permissions that are not explicitly denied". Subcommands include `run`, `serve`, `service`, `auth`, `session`, `api`, `acp`.
2. **`opencode run --help`**: `--format <default|json>`, `--session`, `--continue`, `--fork`, `--model`, `--agent`, `--auto`, `--archived`, `--worktree`, plus the global `--standalone` / `--server`. `run` therefore talks to the user's shared background service unless told otherwise.
3. **`opencode serve --help`**: `--hostname`, `--port`, `--cors`, `--service`, `--stdio`. **No password flag.**
4. **Auth on `serve`, from the binary's code and checked live**: the password comes from **`OPENCODE_PASSWORD`, else `OPENCODE_SERVER_PASSWORD`** (the server strips both from the environment it hands to children). HTTP Basic, **username `opencode`**. Live, with a password set: `/api/session` without credentials → 401; `nobody:<password>` → 401; `opencode:<wrong>` → 401; `opencode:<password>` → 200. `/openapi.json` needs it too; `/doc` and `/docs` (the web UI shell) do not. Cross-site browser requests to `/api` are refused ("Cross-site requests to the API are not allowed").
5. **`--port 0` works**: stdout's first line is `server listening on http://127.0.0.1:<port>`.
6. **The OpenAPI document** (`GET /openapi.json`, OpenAPI 3.1.0, "opencode HttpApi", 535 KB) has, among others:
   - `POST /api/session` (`session.create`): body `{id?, parentID?, title?, agent?, model?, location?: {directory}, metadata?, permissions?: [{action, resource, effect: allow|deny|ask}]}`; answers `{data: Session.Info}` with `id` matching `^ses`;
   - `GET /api/session/{sessionID}` (`session.get`), `GET /api/session/{sessionID}/message`;
   - `POST /api/session/{sessionID}/prompt` (`session.prompt`): body `{text, files?, agents?, skills?, metadata?, delivery?: steer|queue, resume?}`, answers the queued inbox item;
   - `POST /api/session/{sessionID}/interrupt` (`session.interrupt`) → `{interrupted}`;
   - `GET /api/session/{sessionID}/permission`, `POST /api/session/{sessionID}/permission` (`session.permission.create`), `POST /api/session/{sessionID}/permission/{requestID}/reply` (`session.permission.reply`): body **`{decision: "once" | "always" | "reject", message?}`**, 204;
   - `GET /api/event` (`event.subscribe`): `text/event-stream`, frames `data: <V2Event JSON>`, a `: heartbeat` comment; 105 event types, among them `session.created`, `session.execution.started | succeeded | failed | interrupted`, `session.step.started | ended | failed`, `session.text.ended`, `session.tool.input.started` (`{id, name}`), `session.tool.called` (`{id, input}`), `session.tool.success` / `session.tool.failed` (`{id, content, error?}`), `session.usage.updated` (`{cost, tokens {input, output, reasoning, cache {read, write}}}`), `session.retry.scheduled`, `session.inbox.enqueued`, `session.idle`, `permission.asked` (`{id, sessionID, action, resources, save?, metadata?, source?: {type: "tool", messageID, id}, message?}`), `permission.replied` (`{sessionID, requestID, reply}`), `filesystem.changed`. Each event carries `id`, `created`, `type`, `location {directory}` and `data`.
7. **A free permission round trip, live** (no model: `session.permission.create` makes a request by hand): a session created with `permissions: [{edit,*,ask},{read,*,deny}]` and `location.directory` set; `POST …/permission {action:"edit", resources:["foo.txt"]}` → `{effect:"ask"}` and a `permission.asked` event on the SSE stream (id `per_…`, the session id, the action, the resources, the metadata); `POST …/reply {decision:"reject", message:"Denied from GitWand."}` → 204 and a `permission.replied` event with `reply: "reject"`. A `read` request → `effect: "deny"` at once. **A `bash` request with no rule → `effect: "allow"`** (OpenCode's defaults are permissive, so GitWand must set its own rules, Decision O3).
8. **Ids**: sessions `ses_…` (letters and digits after `ses_`, e.g. `ses_d6ec937f2ffexBujTYSmD0Np4q`), permission requests `per_…`, messages `msg_…`, events `evt_…`. **`check_resume_id` (hex and dashes) rejects a session id** (Decision O7).
9. **From the binary's code, not verified live** (needs a model call): a tool's permission with nobody "present" becomes `deny` with "Permission X needs approval, and nobody is present to give it"; whether an SSE subscriber counts as present is QA scenario O2. The shell tool's permission action appears as `shell` in 2.x code; the one-shot provider (1.17) used `bash`. GitWand sets rules for both.

What could **not** be verified without a model call, and is checked by the QA: that `vibe -p` reads a non-empty prompt from stdin (V1); the `--disabled-tools` names for the read level (V3); that `--resume` continues a `-p` session (V2); the exact effect lines of a headless denial (V3); that OpenCode asks (rather than denies) a tool's permission while GitWand is subscribed (O2); the permission action name of OpenCode's shell tool (O2); that session rules beat a user's `permission` config (O3); `session.step.ended.files` paths (O1).

## Decided by the maintainer (2026-12-20)

The maintainer ruled on the ten open points at the end of this plan. These rulings override anything below that says otherwise.

1. **Vibe's prompt goes on stdin**, with `--prompt-file` (a private file per turn) as the fallback if QA V1 shows stdin is not read. The plan's order stands.
2. **A Vibe account sign-in (OIDC) counts as a subscription.** There is no dollar limit by default (it can be ticked), and the end block shows tokens, not dollars, as the plan has it.
3. **User-defined Vibe policies are left to the user's configuration** (no refusal, no warning), as the plan has it.
4. **Vibe stays on `-p`.** `vibe-app-server` and real approvals for Vibe are a later slice; add them to the ROADMAP follow-ups in Task 18 (or wherever the roadmap task is).
5. **OpenCode runs do NOT load the worktree's project configuration.** This changes O10:
   - set `OPENCODE_DISABLE_PROJECT_CONFIG=1` on the `opencode serve` of a run, as the one-shot provider does;
   - the user's own OpenCode configuration is still loaded;
   - a test pins the variable in the run's environment (Rust and dev-server alike);
   - parity covers it where the environment is compared.
   Reason: a cloned repository's `.opencode/plugin/*` runs code. This matches the one-shot provider and the spec's rule that repository content stays untrusted.
6. **OpenCode's session list:** each run's session is created normally, titled "GitWand: …", and stays visible in OpenCode's own UI. It is not archived.
7. **OpenCode cost is shown when it is above zero, marked as OpenCode's estimate.** The end block shows tokens and, when `costUsd > 0`, the cost with a workspace string meaning "estimated by OpenCode" (new key in all five dictionaries, in the Strings table). At zero or null, tokens only.
8. **No dollar limit for OpenCode** in this slice.
9. **A user's OpenCode rule that allows `bash`/`shell` is accepted**, as a user's allow rule already is for Claude. QA O3 checks what actually happens. If the user rule wins, the QA notes it and the ROADMAP follow-ups record it. GitWand does not refuse the run.
10. **Windows: Vibe and OpenCode runs are allowed.** The packaged Windows QA for both is added to the real-machine checklist in the ROADMAP. Codex stays refused.

## Established before this plan (kept as they are)

- Maintainer decisions of 2026-12-18 / 19 (spec "Decisions", Codex plan "Decided by the maintainer"): a Run tab in Session; a run writes in the task by default; **one limit setting `runMaxTurns` (30) for every agent**, and the existing `runMaxBudgetUsd` (2) where a dollar limit applies, no new setting; a run loads the user's full CLI configuration; nothing irreversible; fixtures hand-written from documented or observed shapes, no new paid recording, marked so in the fixtures README; Codex refused on Windows.
- Vibe's default policy writes without asking: **GitWand always passes `--approval-policy`.**
- New code lands in lazy chunks, never in the main chunk; the main bundle (1027 KB) has no margin.

## Decisions in this plan

These are the planner's calls, for the maintainer to check at the checkpoint. Each names the rejected alternative.

### Vibe

**V1. Vibe runs one process per turn, inside one session (the Codex per-turn model).** `vibe -p` exits at the end of each instruction; a follow-up is the next `vibe -p --resume <id>` process in the same session and tab. *Rejected:* a living process taking follow-ups on stdin, which `-p` does not offer; `vibe-app-server` (a JSON-RPC server with approval prompts, installed beside the CLI), which is undocumented and would be a third protocol (see Open points).

**V2. The session id is GitWand's, chosen up front.** The first turn passes `--session-id <uuid v4>` (the `uuid` crate is already a dependency; `crypto.randomUUID()` in dev). Rust holds it from the start, the watcher confirms it when the first entry carrying that `sessionId` arrives, and a turn that never produced one ends the session as thread-less (as Codex). Later turns pass `--resume <uuid>`. *Rejected:* reading the id from the stream only, which leaves a first turn that fails before any entry unresumable for no reason.

**V3. Arguments (the per-CLI seam, `vibe_run_args`)**, every turn, `-p` last so it can never swallow a flag as its value:
```
--output streaming --approval-policy <accept-edits|ask> --max-turns N [--max-price X.XX]
--output-dir <turn dir> (--session-id <uuid> | --resume <uuid>)
[read level: --disabled-tools write_file --disabled-tools edit] -p
```
- **Write level → `accept-edits`**: edits inside the worktree run; every other call that would ask (commands, edits outside the worktree under `outside_workdir = ask`) is denied and reported. **Read level → `ask`** plus the two edit tools disabled, so a user rule `tools.write_file.permission = "always"` cannot let a write through.
- **The prompt goes on stdin** (Vibe reads it when `-p` has no TEXT, "verified" point 3), then stdin is closed (`StdinMode::CloseAfterFirst`). *Rejected:* `--prompt-file` (a file of the prompt on disk per turn); it is the fallback if QA V1 shows stdin is not read, a change confined to `vibe_run_args` and the turn directory.
- **Never passed:** `--auto-approve` / `--yolo`, `--smart-approve` (a classifier would auto-run calls nobody saw), `--trust` (it trusts a folder), `--worktree`, `--add-dir`, `--agent`, `--model`, `--workdir` (the cwd is set by GitWand), `-c/--continue`.
- **`--output-dir`** is a fresh private directory per turn (`AiRunDir` under GitWand's `ai-runs` base, mode 0700), read at the turn's end and removed.

**V4. The end of a Vibe turn comes from `export.json`.** The stream has no end line (verified point 7). The terminal seam gains `LineWatch::finish(code) -> Vec<String>`; Vibe's watcher reads `<turn dir>/export.json` after the process exits and returns **one** line before `gitwand/turn-exit`:
```json
{"type":"gitwand/vibe-end","outcome":"finished","stopReason":null,"error":null,"sessionId":"…","usage":{"input":N,"output":N,"cachedInput":N},"costUsd":0.0123,"steps":3}
```
Only these fields leave Rust: never the export's `config`, `warnings`, `subagents` or paths; `error` is the message capped at 500 characters. A missing or unreadable export gives no line (the turn then ends through `turnExit`, as a crash). *Rejected:* `--output json` (one final object, no live steps).

**V5. The turn limit is Vibe's own `--max-turns`** (assistant turns per instruction), from `runMaxTurns`. Vibe takes a dollar limit, so **`--max-price` is offered** from the existing `runMaxBudgetUsd`, with Claude's rule: off by default for an account sign-in, on for an API key or an unknown login (Decision V6). *Rejected:* no dollar limit for Vibe (the spec's Goal 7 asks for one "where the CLI takes one").

**V6. Login kind, read, never probed by a spawn.** `parse_vibe_auth(file_text, env_override)`: `VIBE_AUTH_MECHANISM=api_key` → `apiKey`; else `mechanism: "oidc"` → `subscription`; `"api_key"` → `apiKey`; else `unknown`. Only the `mechanism` field of `$VIBE_HOME/auth_mechanism.json` is read (`VIBE_HOME`, else `~/.vibe`); the file holds no secret (verified point 9). The form says "This run uses your Mistral account sign-in." / "This run is billed to your Mistral API key." / "GitWand could not tell how Vibe is logged in.". Rust puts the kind in the stream once, at the session's start (`{"type":"gitwand/agent","login":"subscription"}`), so the end block applies the maintainer's usage rule (tokens on a sign-in, dollars on a key) on a reload too. *Rejected:* spawning `vibe` to ask (it has no status command).

**V7. Windows: Vibe runs are allowed.** Codex was refused because its guard is an OS sandbox not verified on Windows. Vibe's guard is its own approval gate, the same Python and Rust code on every OS, with no OS sandbox anywhere. The packaged Windows QA is owed (`vibe.exe` uv shim, the Job Object per turn). *Rejected:* refusing Vibe on Windows like Codex.

**V8. Environment:** `hidden_cmd(binary)` minus `CLAUDE_AUTH_OVERRIDE_ENV`, no hooks (as Codex). `MISTRAL_API_KEY` and `VIBE_*` are left as the terminal leaves them. The version floor uses `help_mentions` with a new `AiCli::Vibe` whose env allowlist is the base list plus `VIBE_HOME` (a `--help` needs nothing else).

### OpenCode

**O1. One private `opencode serve` per run, driven over HTTP.** `opencode serve --hostname 127.0.0.1 --port 0`, cwd the worktree, as a pipe session of the terminal registry whose **stdout is private**: its first line gives the port, the rest is drained, never shown. A Rust driver thread then:
1. subscribes to `GET /api/event` (before anything else, so nothing is missed);
2. creates the session `POST /api/session {location: {directory: cwd}, title: "GitWand: <first line>", permissions: <O3>}`, or, to continue, checks `GET /api/session/<id>` (404: "OpenCode no longer has this session.", the session ends);
3. delivers `{"type":"gitwand/user","text":…}` and sends `POST …/prompt {text}`;
4. forwards the events of **its** session (O4) as stream lines; answers permission requests (O5); enforces the step limit (O6).

A follow-up is another `POST …/prompt` to the same server (no new process). The server dies with the session: Stop, closing the tab, the worktree sweep, quit. *Rejected:* `opencode run --format json` per turn. It cannot answer a permission (without `--auto` a request with nobody present is denied, with `--auto` everything not denied is allowed, an anti-goal), it goes through the user's shared background service unless `--standalone`, and its JSON shape is undocumented. Also rejected: the user's background service itself (`--server`), whose lifetime and password are not GitWand's.

**O2. Loopback, port and auth.** Port 0 (OpenCode picks a free one and prints it). A **per-run password** of 32 random bytes in hex (`getrandom`), passed in the child's environment as `OPENCODE_PASSWORD` (it takes precedence over `OPENCODE_SERVER_PASSWORD`, which is removed), never in argv, never logged, held only by the driver. Every request carries `Authorization: Basic base64("opencode:" + password)` (`base64` is already a dependency). Another local process cannot use the server without the password; a web page cannot either (no password, and OpenCode refuses cross-site API requests). The startup line must arrive within 20 s, else the session ends with an error line. *Rejected:* no password on loopback (any local process could drive the agent and answer its permissions).

**O3. The level is a session ruleset GitWand sets at creation** (OpenCode's defaults allow almost everything, verified point 7):
- write: `[{edit,*,allow}, {external_directory,*,ask}, {shell,*,ask}, {bash,*,ask}, {webfetch,*,ask}]`;
- read: `[{edit,*,deny}, {external_directory,*,ask}, {shell,*,ask}, {bash,*,ask}, {webfetch,*,ask}]`.

Commands and reaching outside the worktree ask, and the ask comes to the card; edits inside the worktree pass at the write level, as Claude's `acceptEdits`. A rule the user wrote in their OpenCode config may still allow more (as a user's allow rule does for Claude): QA O3 records which wins. *Rejected:* `OPENCODE_PERMISSION` in the environment (the one-shot path's way), which replaces the user's own rules for the whole process rather than adding the run's.

**O4. The event filter (Rust, pure, `opencode_line`).** Only events whose `data.sessionID` is the run's session are kept, and only these types: `session.execution.started | succeeded | failed | interrupted`, `session.text.ended`, `session.tool.input.started`, `session.tool.called`, `session.tool.success`, `session.tool.failed`, `session.step.ended`, `session.step.failed`, `session.usage.updated`, `session.retry.scheduled`. Deltas, heartbeats, other sessions (subagents included), project, provider and filesystem events are dropped. A kept event is re-serialised as one compact JSON line without its `location` (an absolute path the reader does not need), capped at `RUN_LINE_CAP`. `session.created` is replaced by a line GitWand writes itself, `{"type":"gitwand/session","sessionId":"ses_…"}`, so a resumed run (no `session.created`) still names its session. *Rejected:* forwarding every event (noise, other sessions' content, paths).

**O5. Permissions through the existing card.** A `permission.asked` of the run's session goes to `PermissionHub` with `session_id` = the run's terminal session id, `tool_name` = the action, the input `{resources, metadata}`, and a summary from `opencode_permission_summary` (`edit` / `external_directory`: the paths; `shell` / `bash`: `metadata.command` when present, else the resources; otherwise the canonical JSON). The hub gains a **verdict** answer format (`hold_verdict`), so its answer is a `Decision`, not Claude's hook JSON. The driver then replies:
- Allow → `{decision: "once"}`, **never `always`** (no "allow and don't ask again", as the cards today);
- Deny → `{decision: "reject", message: <the reason, or "Denied from GitWand.">}`;
- no front attached, the hub full, a timeout, the session ending → `reject` with "Nobody answered in GitWand." (a missing answer is a refusal, as for Claude).

After a `reject`, the driver delivers `{"type":"gitwand/denied","toolId":<source.id or null>,"tool":<action>,"reason":<message>}` so the run view draws the denial. The **blocked** state comes from the hub's `Added` event, as for Claude runs (the spike's rule). A `permission.replied` for a request GitWand did not answer (another OpenCode client) releases the card as answered elsewhere (`ResolvedBy::Terminal`). *Rejected:* a run-specific card or route.

**O6. The limit is a step limit enforced by GitWand, worded as turns.** OpenCode has no `--max-turns`. An OpenCode "step" is one model call (`session.step.started`), what Claude counts as a turn, so the form says "Turn limit" (`runMaxTurns`). When the step past the limit starts, the driver delivers `{"type":"gitwand/limit","limit":"turns","max":N}`, sends `POST …/interrupt`, and **drops** the turn's events until its `session.execution.*` end (dropped too), so the end reads "Stopped at the N-turn limit" and the run waits at your turn. *Rejected:* no limit; killing the server (it would end the session).

**O7. Session ids are checked per agent.** `check_agent_session_id(agent, id)`: Claude, Codex and Vibe keep `check_resume_id`; OpenCode requires `^ses_[A-Za-z0-9]{8,64}$`. Wherever the id comes from (the record, the server's answer), it only ever goes in a URL path GitWand builds, never in argv.

**O8. No dollar limit and no login probe for OpenCode.** OpenCode takes no budget (`run_start` refuses one: "OpenCode takes no dollar limit."). Its login is per provider and lives in its database: `run_agent_info` answers `login: "unknown"` without spawning anything, and the form says "OpenCode uses the providers you connected in it. GitWand shows the tokens it reports.". The end block shows tokens (the usage rule for an unknown login). *Rejected:* `opencode auth list` (it goes through, and may start, the background service, and prints account names); reading `opencode.db` (a private schema).

**O9. Windows: OpenCode runs are allowed.** Its guard is OpenCode's own permission engine plus GitWand's card, the same on every OS; the server is killed with the session's Job Object. Packaged Windows QA owed. *Rejected:* refusing it like Codex.

**O10. Environment:** `hidden_cmd(binary)` minus `CLAUDE_AUTH_OVERRIDE_ENV`, minus `OPENCODE_SERVER_PASSWORD`, plus `OPENCODE_PASSWORD`; no hooks. A run loads the user's full OpenCode configuration and the worktree's project config (spec Decision 5, as Claude and Codex runs), so `OPENCODE_DISABLE_PROJECT_CONFIG` and `OPENCODE_CONFIG_CONTENT`, which the locked-down one-shot provider sets, are **not** set.

**O11. The HTTP client is GitWand's own, loopback only** (`commands/opencode_http.rs`): HTTP/1.1 over `std::net::TcpStream` to `127.0.0.1:<port>`, `Connection: close`, Basic auth, `Content-Length` and chunked bodies, an SSE reader (`data:` lines, comment lines, blank-line framing, 1 MiB per event cap). Connect and read timeouts: 5 s for requests; the SSE stream has none but ends with the process. *Rejected:* making `reqwest` (present only transitively, async) a direct dependency; `curl` (the forge path), one process per request and no streaming reader.

**O12. Stop:** `run_stop` on an OpenCode run first sends `POST …/interrupt` (1 s, best effort, so OpenCode records the turn as interrupted), then stops the session as today. The driver sees the SSE stream end and exits; any held card is released by `session_ended`.

### Shared

**S1. The run's per-agent facts live in one pure table**, `workspace/runAgents.ts`:

| Agent | dollar limit | limit word | can ask (card) | per-turn process | Windows |
|---|---|---|---|---|---|
| claude | yes | turns | yes | no | yes |
| codex | no | steps | no | yes | refused |
| vibe | yes | turns | no | yes | yes |
| opencode | no | turns | yes | no | yes |

`runLaunch`, `runChrome`, `RunView` and `useRuns` read it instead of `agent === "codex"` tests. *Rejected:* more `agent === …` branches in each file.

**S2. A `usage` run item.** The OpenCode reader turns `session.usage.updated` (cumulative for the session) into `{op: "usage", costUsd, tokens}`; `runState` keeps the latest, and an `end` with no tokens of its own takes it. Vibe's end carries its own usage. *Rejected:* summing usage in Rust.

**S3. Adopted runs** (a tab restored with no record) of Vibe and OpenCode do not know their level, as Codex (`levelKnown = false`); only Claude derives it from `permissionMode`.

**S4. Records**: `RunRecord.agent` takes the four ids, `isRecord` uses the `RUN_AGENTS` list, the format stays `{v: 1}`.

**S5. Strings**: product names come from `defaultTabTitle(type)`; every new sentence is in the five workspace dictionaries. `run.agentsLater` is removed (all four agents now run).

**S6. Settings:** no new field. `settings.runMaxTurnsHint` and `settings.runMaxBudgetHint` change wording only (workspace strings); `useSettings.ts` and `SettingsPanel.vue` are not touched.

## Spec / plan / code mismatches (the code wins)

1. **Spec, Vibe section:** `vibe -p "<prompt>"`, the prompt in argv. **This plan:** stdin (Decision V3), as every run since slice 2.
2. **Spec, Vibe section:** "exit codes 0 finished, 1 could not start, 2 API or runtime failure, 3 stopped by a limit". **Vibe's source** adds `4` (`aborted`, `--agent-socket` only), and 3 also covers `deadline`, `terminated`, `length` and `refusal`.
3. **Spec, Vibe section:** the stream "writes one JSON object per session entry". True, and there is **no end or usage entry** (spike capture): the end comes from `export.json` (Decision V4). The spec's "Rust does not interpret the line" no longer holds for Vibe (a watcher adds a line) nor for OpenCode (Rust is the client).
4. **Spec, OpenCode section:** "`opencode run --format json`, whose event shape is not documented" and "`POST /api/session/{id}/permission/{requestID}/reply`, a body the docs do not show". **Verified:** the reply body is `{decision: once|always|reject, message?}`; `run` uses a shared background service by default (Decision O1).
5. **Spec, Design, Frontend:** readers `workspace/runReaders/{claude,codex,vibe}.ts`. **This plan** adds `opencode.ts`.
6. **ROADMAP v4.0 (`ROADMAP.md:338`):** "The run's permission requests go to the existing permission card." True for Claude and OpenCode; Vibe and Codex cannot ask.
7. **Code, `check_resume_id`** (`agent_runs.rs:122`) accepts hex and dashes only: it rejects OpenCode's `ses_…` ids (Decision O7).
8. **Code, `spawnTurnRun`** (`dev-runs.mjs:382`) hard-codes `codexWatch` and `userEchoLine`: it is generalised (Task 8).
9. **Code, `useRuns.defaultsFor`** (`useRuns.ts:71`) maps `agentSeen` to `"codex"` or `"claude"` only; `isRecord` (`runRecords.ts:63`) accepts those two; `maxBudgetUsd` is forced to null for Codex only (`useRuns.ts:224`). Generalised in Task 14.
10. **Code, `run.agentsLater`** ("Vibe and OpenCode come later.", `RunLaunchForm.vue:152` area) is removed.
11. **Codex plan, Global Constraints:** total budget 5465 KB. **Code:** `perf/bundle-check.mjs:344` is `total_max_kb: 5_483` after slice 3; main 1027 KB.

## Global Constraints

- **Workspace only.**
  - Every user string goes in `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read through `tw()`; never in the main locales. The non-English dictionaries are typed `Record<WorkspaceKey, string>`: a missing key does not compile.
  - Product names come from `defaultTabTitle(type)` (`useTerminalSessions.ts:51`).
- **Lazy, main must not grow.**
  - New frontend code lives in `workspace/`, `utils/backend-runs.ts` and `scripts/`. **No file of the main chunk is edited** (not `useTerminalSessions.ts`, `useSettings.ts`, `SettingsPanel.vue`, `backend.ts`, `AgentIcon.vue`).
  - `total_max_kb` (`perf/bundle-check.mjs:344`) may be raised to the measured value and the raise reported (standing authorisation of 2026-12-09). The main budget (1027 KB) is not raised: if main grows, find the import that pulled run code in.
- **IPC.**
  - No new Tauri command: `run_agent_info`, `run_start`, `run_send`, `run_stop` take `agent: "vibe" | "opencode"`. `commandRegistry.ts:344-347` is unchanged; the run routes stay `/api/run-*`. Wrappers stay in `utils/backend-runs.ts`.
- **Map.** New files go in `map/domains.mjs`: `commands/opencode_run.rs` and `commands/opencode_http.rs` beside `commands/agent_runs.rs` (`:583`); `workspace/runAgents.ts` beside the run files (`:875-881`); the two new fixture globs beside `:872-874`. No new `.vue` file, so no new `FATES` entry. Do not regenerate `docs/v4/`.
- **Security.**
  - Arguments are arrays, never a shell string. The prompt and follow-ups go on stdin (Vibe) or in an HTTP body on loopback (OpenCode), never in argv.
  - The OpenCode password is in the child's environment and the driver's memory only: never in argv, a log line, a stream line, a record, an error string, or a parity answer.
  - Session ids pass `check_agent_session_id` wherever they come from.
  - `safe_repo_path` on the task path through `run_cwd` (`agent_runs.rs:421`), unchanged.
  - Fixtures carry no user path, MCP server, plugin, provider account or model name the user configured.
- **Tests.**
  - Real temporary git repositories (a main checkout plus `git worktree add`, `repo()` at `agent_runs.rs:1309`). Never mock git.
  - Fake CLIs are `sh` scripts (Rust) or Node scripts (parity): the external-program boundary. The fake OpenCode server in Rust tests is an in-test `TcpListener` whose port a fake `sh` `opencode` prints.
  - Vitest runs in node; DOM files start with `// @vitest-environment jsdom`.
- **Rust.** `cargo fmt` before each commit (the Rust check runs it); `cargo test --lib <module>`. No `[[bin]]`; no new crate dependency.
- **UI.** No pill buttons; workspace button levels and `--ws-*` tokens only.

## Review Focus

1. **Nothing writes, or is allowed, without the level's consent:** Vibe's exact argument vectors (an explicit `--approval-policy` on every turn, never `--auto-approve` / `--smart-approve` / `--trust`), OpenCode's session rules, and **never a `once`/`always` reply GitWand did not get from a click** (T3, T5, T7; QA V3, O2).
2. **The OpenCode password never leaks** (argv, stream, error, parity, logs) and every request carries it (T5 "password stays out of argv and lines", T6, T7).
3. **One exit per session:** a Vibe per-turn session as Codex's (T2, T4); an OpenCode session ends exactly once whether the server dies, Stop races a turn, or the driver fails to start (T7).
4. **The event filter keeps the run's own session only** and drops the turn's events after the limit marker (T5, T7).
5. **A held card is always released** when the run ends, and a missing answer is a `reject` (T1, T7).
6. **Fixture privacy** (T11).
7. **Main chunk untouched** (T18).

## Strings (all five workspace dictionaries)

**Changed:**

| Key | English |
|---|---|
| `settings.runMaxTurnsHint` | `How many agent turns a Claude Code, Vibe or OpenCode run may take, or how many steps (commands, edits, tool calls) a Codex run may take per instruction, before it stops. Each run can change it.` |
| `settings.runMaxBudgetHint` | `Offered for runs billed to an API key (Claude Code, Vibe). Runs on a subscription or an account sign-in have no dollar limit unless you set one in the run form.` |

**Removed:** `run.agentsLater`.

**New:**

| Key | English |
|---|---|
| `run.notSupportedVibe` | `Update Vibe to run it in the background (vibe update).` |
| `run.notSupportedOpencode` | `Update OpenCode to run it in the background (opencode upgrade).` |
| `run.levelWriteHintVibe` | `Vibe edits files in this task's worktree without asking. It cannot ask you anything: commands and anything outside the worktree are refused, and Vibe is told so.` |
| `run.levelReadHintVibe` | `Vibe can read but not edit. Whatever it would ask about is refused.` |
| `run.levelWriteHintOpencode` | `OpenCode edits files in this task's worktree. Commands and anything outside the worktree ask you first.` |
| `run.levelReadHintOpencode` | `OpenCode cannot edit files. Commands and anything outside the worktree ask you first.` |
| `run.loginVibeAccount` | `This run uses your Mistral account sign-in.` |
| `run.loginVibeApiKey` | `This run is billed to your Mistral API key.` |
| `run.loginVibeUnknown` | `GitWand could not tell how Vibe is logged in.` |
| `run.loginOpencode` | `OpenCode uses the providers you connected in it. GitWand shows the tokens it reports.` |
| `run.opencodeNoDollar` | `OpenCode takes no dollar limit.` |
| `run.vibeNoAsk` | `Vibe cannot ask you in a background run: what it would ask about is refused.` |
| `run.followHintVibe` | `Each follow-up starts Vibe again on the same session.` |
| `run.endVibeLimit` | `Stopped: {0}` |
| `run.vibeStop.token_limit` | `the token limit` |
| `run.vibeStop.deadline` | `the time limit` |
| `run.vibeStop.terminated` | `it was terminated` |
| `run.vibeStop.length` | `the model's output length` |
| `run.vibeStop.refusal` | `the model refused` |
| `run.noticeServerStart` | `OpenCode's server did not start: {0}` |
| `run.noticeSessionGone` | `OpenCode no longer has this session.` |
| `run.noticeRetry` | `OpenCode is retrying: {0}` |

Each task adds the keys it uses, in all five files, in the same commit. Translations follow the tone of the neighbouring `run.*` keys of each language.

---

### Task 1: The permission hub answers in a verdict format (Rust + dev mirror)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_permissions.rs` (`Outcome` `:320`, `Held` `:327`, `hold` `:473`, `answer` `:515`)
- Modify: `apps/desktop/dev-agent-hooks.mjs` (`createDevPermissionHub`, `:872`)
- Test: the same file's `mod tests`; `apps/desktop/tests/parity/agent-permissions.test.mjs`

**Interfaces (produces):**
```rust
/// How a held request's answer is delivered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AnswerFormat { ClaudeHook, Verdict }
pub(crate) enum Outcome { Decision(String), NoDecision, /** new */ Verdict(Decision) }
impl PermissionHub {
    /// As `hold`, but `answer` sends `Outcome::Verdict(d)` (OpenCode runs).
    pub(crate) fn hold_verdict(&self, session_id: u64, tool_name: &str, tool_input: Value,
        summary: PermissionSummary, now: Instant) -> Option<(String, mpsc::Receiver<Outcome>)>;
    /// A request resolved outside GitWand (another client of the agent): released as `Terminal`.
    pub(crate) fn resolved_elsewhere(&self, request_id: &str);
}
pub(crate) fn global_hub() -> Option<&'static PermissionHub>; // HUB.get(), for opencode_run.rs
```
`Held` gains `format`; `hold` keeps `ClaudeHook`. `answer` sends `Decision(decision_json(&d))` or `Verdict(d)` by format. Timeouts, `session_exited`, `client_gone` and `tick` stay `NoDecision` for both formats (the OpenCode driver reads `NoDecision` as reject). `Decision` derives `Debug, Clone`.

Dev mirror: `hold(sessionId, toolName, toolInput, summary, now, format = "hook")`; with `"verdict"`, `answer` settles `{ kind: "verdict", decision, reason }`; `resolvedElsewhere(requestId)`.

- [ ] **Step 1: Write the failing tests.** Rust: `verdict_hold_answers_a_decision` (allow gives `Verdict(Allow)`, deny with `"no"` gives `Verdict(Deny("no"))`); `verdict_hold_times_out_to_no_decision`; `verdict_hold_released_when_the_session_exits`; `resolved_elsewhere_queues_terminal_and_releases`; `claude_hook_hold_unchanged` (the existing tests pass unchanged). Parity (`agent-permissions.test.mjs`): the dev hub's verdict answer for allow / deny-with-reason / deny-empty equals the Rust probe's (extend the `agent_permissions` parity action with `"verdict-answer"` if the harness has no route for it; find how the existing hub parity cases are driven and add one).
- [ ] **Step 2: Run** `cd apps/desktop/src-tauri && cargo test --lib agent_permissions` and `cd apps/desktop && pnpm test:parity -- agent-permissions`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `cargo test --lib agent_hooks`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(permissions): a verdict answer format for agents GitWand answers itself"`

### Task 2: Three terminal seams: `finish` lines, a private stdout, `deliver_line`

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/terminal.rs` (`LineWatch` `:61`, `PipeSpec` `:1191`, `spawn_pipe_session` `:1552`, `start_turn_io` `:1353`, `end_turn` `:1468`)

**Changes:**
- `LineWatch` gains `fn finish(&mut self, code: Option<i32>) -> Vec<String> { Vec::new() }` (a default: Codex is unchanged). The stdout thread passes its watcher to `end_turn(id, &record, watch)`; once the code is known (step 2 of `end_turn`), the finish lines are delivered **before** the `gitwand/turn-exit` marker, and before `deliver_exit` in the thread-less case. A finish line is capped at `RUN_LINE_CAP` and ends with `\n`.
- `PipeSpec` gains `stdout_private: bool` (false for Claude and Codex). When true, each stdout line goes to `watch.line()` and is **not** delivered; stderr is delivered as today; EOF behaves as today.
- `pub(crate) fn deliver_line(id: u64, line: String) -> bool`: `find_record(id)` then `deliver_chunk`; false when the record is gone. For a driver thread outside the registry.
- `pub(crate) fn session_kind(id: u64) -> Option<String>` (the record's kind), if `list_sessions` is not already enough for `run_send` / `run_stop` routing.

- [ ] **Step 1: Write the failing tests** (Unix, a fake `sh` CLI each):
  - `finish_lines_come_before_the_turn_exit`: a watcher whose `finish` returns `["{\"type\":\"x\"}"]` and a per-turn script printing a thread line then exiting 3: the sink gets the thread line, `{"type":"x"}`, then `gitwand/turn-exit` with code 3.
  - `finish_lines_come_before_exit_when_thread_less`.
  - `private_stdout_reaches_the_watch_only`: the script prints `secret-line`; the watcher records it; no chunk contains it; stderr lines still arrive; one `Exit`.
  - `deliver_line_reaches_the_sink_and_the_replay`; `deliver_line_on_unknown_id_is_false`.
  - Every existing `terminal` test passes unchanged.
- [ ] **Step 2: Run** `cargo test --lib terminal`. Expected: FAIL.
- [ ] **Step 3: Implement.** Never hold `lock_sessions` while calling `finish` (it reads a file) or a sink.
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib terminal && cargo test --lib agent_runs`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(terminal): watcher finish lines, private stdout and deliver_line for run drivers"`

### Task 3: Vibe's arguments, login kind, watcher and end line (Rust, pure)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs`
- Modify: `apps/desktop/src-tauri/src/commands/ai.rs`: `AiRunDir::create` / `path`, `ai_runs_base` become `pub(crate)` (`:1247`, `:1326`); add `AiCli::Vibe` (`:53`) with the base env plus `VIBE_HOME`, in every exhaustive `match` on `AiCli`.

**Interfaces (produces):**
```rust
pub(crate) enum RunAgent { Claude, Codex, Vibe, Opencode } // kind(): "run:vibe", "run:opencode"
pub(crate) fn parse_agent(s: &str) -> Result<RunAgent, String>; // + "vibe", "opencode"
/// Claude and Vibe take a dollar limit; Codex and OpenCode refuse one.
pub(crate) fn check_agent_limits(agent: RunAgent, max_turns: u32, budget: Option<f64>) -> Result<RunLimits, String>;
pub(crate) fn check_agent_session_id(agent: RunAgent, id: &str) -> Result<(), String>;

pub(crate) const VIBE_RUN_FLAGS: [&str; 8] = ["--output", "--approval-policy", "--max-turns",
    "--max-price", "--output-dir", "--session-id", "--resume", "--disabled-tools"];
pub(crate) enum VibeSession<'a> { New(&'a str), Resume(&'a str) } // the uuid
pub(crate) fn vibe_run_args(level: RunLevel, limits: &RunLimits, session: VibeSession, out_dir: &Path) -> Vec<String>;
/// `auth_mechanism.json` text (None when absent) and `VIBE_AUTH_MECHANISM`. Only `mechanism` is read.
pub(crate) fn parse_vibe_auth(file: Option<&str>, env_override: Option<&str>) -> LoginKind;
/// `{"type":"gitwand/agent","login":…}\n`
pub(crate) fn agent_login_line(login: LoginKind) -> String;
/// export.json text -> the one `gitwand/vibe-end` line (Decision V4), or None.
pub(crate) fn vibe_end_line(export_json: &str) -> Option<String>;

pub(crate) struct VibeWatch { expected: String, seen: bool, out_dir: PathBuf }
impl terminal::LineWatch for VibeWatch {
    // line(): a line under 64 KiB that parses and whose `sessionId` equals `expected` sets `seen`.
    // thread_id(): Some(expected) once seen.
    // finish(): reads out_dir/export.json (≤ 1 MiB), returns vibe_end_line(...) if any, removes out_dir.
}
```
`vibe_run_args`, exactly (`D` = the turn directory, `U` = the uuid):
- write, new, no budget: `--output streaming --approval-policy accept-edits --max-turns 30 --output-dir D --session-id U -p`
- write, resume, budget 2: `--output streaming --approval-policy accept-edits --max-turns 30 --max-price 2.00 --output-dir D --resume U -p`
- read, new: `--output streaming --approval-policy ask --max-turns 30 --output-dir D --session-id U --disabled-tools write_file --disabled-tools edit -p`

`vibe_end_line`: reads `outcome` (string), `stop_reason` (string or null), `error.message` (capped at 500 chars), `session_id`, `usage.{input_tokens, output_tokens, cached_input_tokens}`, `cost_usd`, `steps`; writes `{"type":"gitwand/vibe-end","outcome":…,"stopReason":…,"error":…,"sessionId":…,"usage":{"input":…,"output":…,"cachedInput":…}|null,"costUsd":…|null,"steps":…|null}`. Anything else in the export (notably `config`) never appears. Not JSON, or no `outcome`: None.

- [ ] **Step 1: Write the failing tests** in `mod tests`:
  - the three exact vectors above; `vibe_args_never_bypass` (no `--auto-approve`, `--yolo`, `--smart-approve`, `--trust`, `--worktree`, `--add-dir`, `--agent`, `--model`, `-c`, `--continue`; `--approval-policy` present exactly once; `-p` last; no element equals the prompt);
  - `parse_agent("vibe")`, `parse_agent("opencode")`, `parse_agent("x")` → the existing error sentence;
  - `check_agent_limits`: Vibe with `Some(2.0)` OK; OpenCode with `Some(2.0)` → "OpenCode takes no dollar limit."; Codex unchanged;
  - `check_agent_session_id`: OpenCode accepts `ses_d6ec937f2ffexBujTYSmD0Np4q`, refuses `--x`, `ses_`, `ses_a b`, a 70-char tail, and a uuid; Vibe accepts a uuid, refuses `ses_…`;
  - `parse_vibe_auth`: `{"version":1,"mechanism":"oidc","source":"explicit"}` → `Subscription`; `"api_key"` → `ApiKey`; env `api_key` over an `oidc` file → `ApiKey`; absent file → `Unknown`; not JSON → `Unknown`;
  - `vibe_end_line` on a hand-written export with `config: {"secret_marker": "x"}` and `warnings`: the line has outcome, usage, cost, and contains neither `secret_marker` nor `warnings`; a 2 000-char error message is capped; `""` → None;
  - `VibeWatch`: the spike's first line (Task 11) with the fixed uuid sets `thread_id`; a line with another `sessionId` does not; `finish` on a temp dir with an `export.json` returns one line and removes the dir; `finish` with no export returns nothing.
- [ ] **Step 2: Run** `cargo test --lib agent_runs`. Expected: FAIL.
- [ ] **Step 3: Implement.** A comment on each flag says why (Decisions V3 to V6).
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs && cargo test --lib ai`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): Vibe run arguments, login kind, session watcher and end line"`

### Task 4: Vibe in the run commands (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs` (`run_command` `:449`, `floor_refusal` `:464`, `start_run` `:486`, `login_kind` `:599`, `run_agent_info` `:644`, `run_start` `:691`, `send_follow_up` `:751`, `parity` `:778`)

**What changes:**
- `run_command`: Vibe as Codex (no hooks).
- `start_run` for Vibe: a run directory `AiRunDir` (kept alive by the closures through an `Arc`, so it is removed when the session handle drops); `uuid = spec.resume.unwrap_or(new v4)`; a shared `Arc<Mutex<PathBuf>>` "current turn dir", set by `next` (which creates `turn-N` under the run dir) and read by the watcher; `preamble: agent_login_line(login)`; `first_stdin: Some(prompt)`, `StdinMode::CloseAfterFirst`; `watch: VibeWatch::new(uuid, dir)`; `turns: PerTurn::new(resume, next, watch)` where `next(thread)` builds `vibe_run_args(level, &limits, Resume(thread), &new_dir)` and the first turn uses `New(uuid)` (or `Resume` when `spec.resume` is set).
  - The login kind is passed into `StartSpec` (new field `login: LoginKind`), read by `run_start` through `login_kind(Vibe, …)`.
  - A follow-up's instruction is in the stream already (Vibe echoes it as a user `message`): `send_follow_up` passes an **empty echo** for Vibe (`start_next_turn(id, String::new(), text)`; make `start_next_turn` skip an empty echo).
- `floor_refusal` / the floor for Vibe: `help_mentions(binary, AiCli::Vibe, &["--help"], &VIBE_RUN_FLAGS)`; sentences "Update Vibe to run it in the background (`vibe update`)." / "GitWand could not check this Vibe (`vibe --help` failed).".
- `login_kind(Vibe, …)`: `parse_vibe_auth` of `$VIBE_HOME/auth_mechanism.json` (≤ 64 KiB) and `std::env::var("VIBE_AUTH_MECHANISM")`; no spawn; same cache.
- `run_agent_info` / `run_start`: `resolve_vibe_binary()` (`ai.rs:1954`) with the terminal's sentence (`terminal.rs:952`) when missing; `platform_refused` stays Codex-only.
- `run_start`'s resume check becomes `check_agent_session_id(agent, r)`.
- `parity` gains `"vibe-args" {level, maxTurns, maxBudgetUsd, session: {new|resume}, outDir}`, `"vibe-auth" {file, env}`, `"vibe-end" {export}`, `"agent-login" {login}`, `"vibe-watch" {expected, lines}` → `{threadId}`.

- [ ] **Step 1: Write the failing tests** in `mod tests::commands` (real repository from `repo()`, a fake `vibe` from `fake()`):
  - `vibe_start_prompt_on_stdin_never_in_argv`: the fake writes `"$@"` to a file, `cat`s stdin to another, prints a user entry with the `sessionId` from its `--session-id` argument, writes `{"outcome":"finished","usage":{…},"cost_usd":0.01}` to `$OUTDIR/export.json` (it parses `--output-dir`), exits 0. Expect: the `gitwand/agent` line first, the entry, then one `gitwand/vibe-end`, then `gitwand/turn-exit` 0; argv as Task 3's vector with `-p` last; the stdin file holds the prompt; argv does not.
  - `vibe_follow_up_resumes_the_session`: after turn 1, `run_send(id, "next")`: the second argv holds `--resume <uuid>`; **no** `gitwand/user` line is added.
  - `vibe_turn_dir_is_removed_after_the_turn`; `vibe_run_dir_is_removed_when_the_session_ends` (Stop, then the run dir is gone).
  - `vibe_read_level_args`; `vibe_resume_start_uses_the_record_session`; `vibe_start_refuses_a_ses_id`; `vibe_start_refuses_an_old_cli` (floor `Some(false)`, the sentence names `vibe update`); `vibe_first_turn_without_entries_ends_the_session` (the fake exits 1 printing nothing: one `Exit` with code 1, after any finish line).
  - `vibe_has_no_hook_env_and_no_claude_keys` (as the Codex test).
  - `runs_parity_vibe_*` equal the direct calls. Existing Claude and Codex tests pass unchanged.
- [ ] **Step 2: Run** `cargo test --lib agent_runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib agent_runs && cargo test --lib terminal && cargo build --example parity-probe`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): Vibe runs through run_start, run_send, run_stop and run_agent_info"`

### Task 5: OpenCode, the pure parts (Rust)

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/opencode_run.rs` (declared in `commands/mod.rs`)

**Interfaces (produces):**
```rust
pub(crate) const OPENCODE_SERVE_FLAGS: [&str; 2] = ["--hostname", "--port"];
/// `["serve", "--hostname", "127.0.0.1", "--port", "0"]`
pub(crate) fn opencode_serve_args() -> Vec<String>;
/// `opencode --version` text -> major version (`opencode v2.4.4` -> 2).
pub(crate) fn parse_opencode_major(text: &str) -> Option<u32>;
/// `server listening on http://127.0.0.1:50149` -> 50149 (loopback only; any other host -> None).
pub(crate) fn parse_listening(line: &str) -> Option<u16>;
/// Decision O3, as the JSON array for `permissions`.
pub(crate) fn opencode_rules(level: RunLevel) -> Value;
/// The body of POST /api/session.
pub(crate) fn create_session_body(cwd: &Path, title: &str, level: RunLevel) -> Value;
/// One SSE `data` payload -> what to do with it (Decision O4).
pub(crate) enum OcEvent { Deliver(String), Ask(PermissionAsk), Replied { request_id: String }, ExecutionEnd, StepStarted, Drop }
pub(crate) fn classify_event(data: &str, session: &str) -> OcEvent;
pub(crate) struct PermissionAsk { pub id: String, pub action: String, pub resources: Vec<String>, pub metadata: Value, pub tool_id: Option<String> }
pub(crate) fn opencode_permission_summary(ask: &PermissionAsk, cwd: &Path) -> PermissionSummary;
/// `{"decision":"once"}` / `{"decision":"reject","message":…}` (never "always").
pub(crate) fn reply_body(d: Option<&Decision>) -> Value;
/// `{"type":"gitwand/denied",…}\n`, `{"type":"gitwand/session",…}\n`, `{"type":"gitwand/error","text":…}\n`
pub(crate) fn denied_line(ask: &PermissionAsk, reason: &str) -> String;
pub(crate) fn session_line(id: &str) -> String;
pub(crate) fn error_line(text: &str) -> String;
/// The step limit of one turn (Decision O6): `step_started()` -> Some(marker) once, past `max`.
pub(crate) struct StepLimit { max: u32, started: u32, stopped: bool }
/// `Basic base64("opencode:" + password)`
pub(crate) fn basic_auth(password: &str) -> String;
/// 32 random bytes, hex.
pub(crate) fn new_password() -> String;
```
`classify_event`: not JSON, no `type`, or a `data.sessionID` other than `session` → `Drop`, except `permission.asked` / `permission.replied`, which are matched on `data.sessionID` too. Kept types (O4) → `Deliver(compact JSON of {type, data} without location, capped)`; `session.step.started` → `StepStarted` (not delivered); `session.execution.succeeded|failed|interrupted` → `Deliver` and the driver also treats it as the turn's end (return `Deliver` and expose `is_execution_end(type)`); `session.created` → `Drop` (the driver writes `session_line`). `reply_body(None)` and a `Deny` give `reject` with the reason or `"Nobody answered in GitWand."` / `"Denied from GitWand."`.

- [ ] **Step 1: Write the failing tests:**
  - `serve_args_are_loopback_port_zero`; `parse_listening` accepts the verified line, refuses `http://0.0.0.0:1`, `http://example.com:1`, a port over 65535, an empty string;
  - `parse_opencode_major("opencode v2.4.4") == Some(2)`, `"1.17.11"` → 1, `""` → None;
  - `opencode_rules`: write and read arrays exactly as Decision O3; never an `allow` for `shell`, `bash`, `external_directory` or `webfetch`;
  - `create_session_body` holds `location.directory` = cwd and the rules;
  - `classify_event` on the two **observed** events (Task 11's `observed-session-created` and `observed-permission-asked`, with the fixture session id): created → `Drop`; asked → `Ask` with id `per_…`, action `edit`, resources; an asked of another session → `Drop`; `session.text.ended` of ours → `Deliver` without `location`; `session.text.delta` → `Drop`; `session.step.started` → `StepStarted`; a 300 KiB `session.tool.success` → a `gitwand/truncated` marker (as `truncated_marker`);
  - `reply_body`: Allow → `{"decision":"once"}`; Deny("x") → reject with `x`; None → reject with the nobody sentence; the string `always` never appears in any output;
  - `opencode_permission_summary`: an `edit` with two resources lists them relative to the cwd; a `shell` with `metadata.command` shows the command; an unknown action shows canonical JSON;
  - `StepLimit::new(2)`: the third `step_started` gives the marker `{"type":"gitwand/limit","limit":"turns","max":2}`; the fourth gives None;
  - `password_is_64_hex_chars`; `basic_auth("p")` is `Basic b3BlbmNvZGU6cA==`.
- [ ] **Step 2: Run** `cargo test --lib opencode_run`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib opencode_run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): OpenCode serve arguments, session rules, event filter and permission bridge (pure)"`

### Task 6: A loopback HTTP/SSE client (Rust)

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/opencode_http.rs` (declared in `commands/mod.rs`)

**Interfaces (produces):**
```rust
pub(crate) struct Loopback { port: u16, auth: String } // auth = basic_auth(password)
impl Loopback {
    /// One request, `Connection: close`, 5 s connect / read timeouts. Body read by
    /// Content-Length or chunked, capped at 4 MiB. Returns (status, body).
    pub(crate) fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, String), String>;
    /// GET `path` as an event stream: calls `on_data` with each event's `data` (joined lines),
    /// skips comments, caps an event at 1 MiB (the rest is skipped), returns on EOF or when
    /// `on_data` returns false. Chunked or close-delimited.
    pub(crate) fn sse(&self, path: &str, on_data: &mut dyn FnMut(&str) -> bool) -> Result<(), String>;
}
```
Only `127.0.0.1` is ever dialled. `path` must start with `/api/` and contain no whitespace, `?` aside from GitWand's own query, `..` or CR/LF (checked; an id goes in a path segment only after `check_agent_session_id` or the `per_` check). Errors never include the auth header.

- [ ] **Step 1: Write the failing tests** against an in-test `TcpListener` on `127.0.0.1:0` serving canned responses on a thread:
  - `request_sends_basic_auth_and_json`: the server records the request; it holds `Authorization: Basic …`, `Content-Type: application/json`, the body; a 200 with `Content-Length` is read;
  - `request_reads_a_chunked_body`; `request_maps_401`; `request_times_out_on_a_silent_server` (about 5 s; mark it, or make the timeout injectable for the test);
  - `sse_splits_events_and_skips_heartbeats`: chunked frames `data: {"a":1}\n\n`, `: heartbeat\n\n`, an event split across two chunks, `data: x\ndata: y\n\n` (joined with `\n`); `on_data` sees exactly three payloads;
  - `sse_caps_an_oversized_event` (2 MiB of data: skipped, the next event still arrives);
  - `sse_stops_when_on_data_returns_false`;
  - `refuses_a_path_with_crlf_or_dotdot`;
  - `an_error_never_contains_the_password`.
- [ ] **Step 2: Run** `cargo test --lib opencode_http`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib opencode_http`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): a loopback HTTP and event-stream client for OpenCode's server"`

### Task 7: OpenCode in the run commands: the driver (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/opencode_run.rs` (the driver)
- Modify: `apps/desktop/src-tauri/src/commands/agent_runs.rs` (`start_run`, `run_agent_info`, `run_start`, `send_follow_up`, `run_stop`, `parity`)

**The driver** (`pub(crate) fn start_opencode(spec, floor, sink) -> Result<u64, String>`, called by `start_run`):
1. `run_cwd`, floor; `password = new_password()`; a `(port_tx, port_rx)` channel; a `ListenWatch` (a `LineWatch` that sends `parse_listening` of a line once).
2. `terminal::spawn_pipe_session(PipeSpec { kind: "run:opencode", cmd: run_command(Opencode, …, &opencode_serve_args()) with env O10, first_stdin: None, preamble: Some(agent_login_line(Unknown)), stdin_mode: KeepOpen, watch: Some(ListenWatch), turns: None, stdout_private: true }, sink)`.
3. A driver thread: wait for the port (20 s; else `deliver_line(error_line(…))`, `stop_session`, return). Insert `OcRun { port, auth, session: OnceLock<String>, busy: AtomicBool, limit: Mutex<StepLimit>, dropping: AtomicBool }` in a registry `OC_RUNS: Mutex<HashMap<u64, Arc<OcRun>>>`.
4. An SSE thread on `/api/event`: each payload through `classify_event` with the session id (events before the id is known are buffered, at most 256, then classified once it is):
   - `Deliver(line)`: dropped while `dropping`; an execution end clears `dropping` and `busy` (and is itself dropped if `dropping` was set);
   - `StepStarted`: if `limit.step_started()` gives a marker, deliver it, set `dropping`, `POST /api/session/<id>/interrupt`;
   - `Ask(a)`: on its own thread, `agent_permissions::global_hub()` → `hold_verdict(run id, &a.action, {resources, metadata}, opencode_permission_summary(&a, &cwd), now)`; wait the outcome; `POST …/permission/<a.id>/reply` with `reply_body`; after a reject, `deliver_line(denied_line(&a, reason))`. No hub, a full hub, `NoDecision`, a closed channel: reject. The request id must start with `per_` and pass the same character rule as a session id, else it is rejected without a call;
   - `Replied { request_id }` for a request still held by GitWand: `hub.resolved_elsewhere`;
   - EOF while the session lives: one reconnect after 500 ms; a second EOF ends the driver (the process exit, if any, ends the session).
5. Create or check the session (Decision O1, step 2), `deliver_line(session_line(id))`, then the first prompt: `deliver_line(user_echo_line(prompt))`, `busy = true`, `limit = StepLimit::new(max)`, `POST …/prompt {text}`. A non-2xx answer: `error_line` with OpenCode's `message` field (never the request), `busy = false`.
6. On the session's end (`terminal` delivers `Exit`): the registry entry is removed by the driver when its SSE thread ends, and by `run_stop`.

`send_follow_up` for `run:opencode`: the `OcRun`; wait ≤ 3 s for `!busy`, else "The run is still working on its turn."; then as step 5's prompt. `run_stop` for `run:opencode`: `POST …/interrupt` (1 s, best effort), remove the registry entry, then `terminal::stop_session`. `run_agent_info` for OpenCode: `installed` = `resolve_opencode_binary()` (`ai.rs:2149`) found; `supported` = `parse_opencode_major(opencode --version, 10 s) >= 2` **and** `help_mentions(binary, AiCli::Opencode, &["serve", "--help"], &OPENCODE_SERVE_FLAGS)`; `login: Unknown`. Floor sentences: "Update OpenCode to run it in the background (`opencode upgrade`)." / "GitWand could not check this OpenCode (`opencode --version` failed).". `parity` gains `"opencode-rules" {level}`, `"opencode-event" {data, session}` → `{kind, line?}`, `"opencode-reply" {decision?, reason?}`, `"opencode-listening" {line}`, `"opencode-summary" {action, resources, metadata, cwd}`, `"opencode-steps" {max, n}` → `{markers}`. The password never enters a parity answer.

- [ ] **Step 1: Write the failing tests** (`mod tests::commands`, Unix). The fake server is an in-test `TcpListener` on `127.0.0.1:0` running a small scripted HTTP handler (shared helper `fake_opencode_server(script) -> (port, log)`): it checks Basic auth (`opencode:<password>`, the password read from the child's environment by the fake binary and sent back on a control line, or simpler: the fake `sh` `opencode` writes `$OPENCODE_PASSWORD` to a file the test reads), answers `POST /api/session`, `/prompt`, `/interrupt`, `/permission/…/reply`, and streams scripted SSE events. The fake binary is `sh`: `echo "server listening on http://127.0.0.1:$PORT"; echo "$OPENCODE_PASSWORD" > "$PWFILE"; exec sleep 300`.
  - `opencode_start_creates_a_session_with_the_level_rules_and_sends_the_prompt`: the server log holds `POST /api/session` with `location.directory` = the worktree and the write rules, then `POST /api/session/ses_…/prompt` with the prompt; the sink gets `gitwand/agent`, `gitwand/session`, `gitwand/user`, then the scripted `session.text.ended` and `session.execution.succeeded` lines, without `location`;
  - `opencode_password_stays_out_of_argv_and_lines`: argv (from `ps`, or the fake writing `"$@"`) and every sink chunk lack the password; every request the server saw carried it;
  - `opencode_other_sessions_are_dropped`;
  - `opencode_permission_allow_replies_once`: the server streams `permission.asked`; the test answers through the global hub (attached for the test) with Allow; the server sees `{"decision":"once"}`;
  - `opencode_permission_deny_replies_reject_and_draws_a_denial`;
  - `opencode_permission_without_a_front_is_rejected` (hub detached);
  - `opencode_permission_released_when_the_run_stops` (a held request, then `run_stop`: the server sees a reject or nothing, and the hub has no pending request);
  - `opencode_step_limit_interrupts_and_drops_the_rest`: max 1, two `session.step.started`, then a text, then `session.execution.interrupted`: the sink has the limit marker, no text, no interrupted line, and the server saw `/interrupt`;
  - `opencode_follow_up_waits_for_the_turn`: `run_send` while busy is refused after about 3 s; after `execution.succeeded` it posts a second prompt and a second `gitwand/user`;
  - `opencode_resume_checks_the_session` (404 → the error line and one `Exit`);
  - `opencode_server_that_never_listens_ends_the_run` (fake prints nothing: after 20 s, inject a shorter timeout for the test, one error line, one `Exit`);
  - `opencode_stop_ends_once` (loop 20×: start, stop at once, exactly one `Exit`);
  - `opencode_start_refuses_a_budget`, `…_the_main_checkout`, `…_an_old_cli`;
  - `runs_parity_opencode_*` equal the direct calls.
- [ ] **Step 2: Run** `cargo test --lib opencode_run agent_runs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Do not hold `OC_RUNS` or `lock_sessions` across a network call or a hub wait.
- [ ] **Step 4: Run** `cargo fmt && cargo test --lib opencode_run && cargo test --lib agent_runs && cargo test --lib terminal && cargo test --lib agent_permissions && cargo build --example parity-probe`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): OpenCode runs on a private serve, with permissions on the card"`

### Task 8: The dev-server mirror for Vibe, and its parity

**Files:**
- Modify: `apps/desktop/dev-runs.mjs`:
  - `parseAgent` (`:29`) takes `vibe` and `opencode`; `checkAgentLimits` (`:42`) as Task 3; `checkAgentSessionId(agent, id)`;
  - `VIBE_RUN_FLAGS`, `vibeRunArgs({level, maxTurns, maxBudgetUsd, session: {new|resume}, outDir})`, `vibeAuthKind(fileText, envOverride)`, `agentLoginLine(login)`, `vibeEndLine(exportText)`, `vibeWatch(expected, outDir)` (`{ line(text) -> null, threadId(), finish(code) -> string[] }`);
  - **`spawnTurnRun`** (`:382`) is generalised: `{ program, firstArgs, nextArgs(thread), cwd, env, prompt, knownThread, watchFor(knownThread), echo: (text) => string | null, preamble?: string }`. Codex passes `watchFor: (t) => codexWatch(maxSteps, t)` and `echo: userEchoLine`; Vibe passes `vibeWatch`, `echo: () => null` and the login preamble. `finish(code)` lines go before the `gitwand/turn-exit` marker. Codex behaviour is byte-for-byte unchanged (its parity tests pass unchanged).
- Modify: `apps/desktop/dev-server.mjs`: `devVibeFloor()` (`vibe --help` through `spawnCapture`, resolved like the dev terminal's `vibe`: find how `/api/terminal-open` resolves it and reuse it, or `~/.local/bin/vibe` after the PATH), `devVibeLogin()` (reads the file, no spawn); `/api/run-agent-info` (`:13121`) and `/api/run-start` (`:13143`) dispatch on `vibe`: a per-run directory under `os.tmpdir()/gitwand-dev-runs/<random>` (0700), a per-turn `turn-N` directory, `crypto.randomUUID()`; `/api/run-send` (`:13202`) unchanged (`entry.proc.turns`).
- Create: `apps/desktop/tests/parity/fixtures/fake-vibe.mjs`: answers `--help` with the floor flags; otherwise reads stdin to EOF, prints the spike's entries with its `--session-id` (or `--resume`) uuid and the prompt as the user entry's text, writes `export.json` into `--output-dir`, exits 0. Writes its argv to `$FAKE_VIBE_ARGV`.
- Modify: `apps/desktop/tests/parity/runs.test.mjs`

- [ ] **Step 1: Write the failing tests:** parity of `vibe-args` (read/write × new/resume × budget/none), `vibe-auth` (the five Task 3 cases), `vibe-end` (the Task 3 export), `agent-login`, `vibe-watch`; dev routes on a temp repository with a linked worktree and the fake first on `PATH`: `/api/run-agent-info?agent=vibe` → `{installed: true, supported: true, login: …}` (`VIBE_HOME` pointed at a temp dir holding `{"mechanism":"api_key"}` → `apiKey`); `/api/run-start {agent: "vibe"}` → attach replays `gitwand/agent`, the user entry, the entries, `gitwand/vibe-end`, `gitwand/turn-exit`; the list shows `{kind: "run:vibe", alive: true}`; `/api/run-send` gives `$FAKE_VIBE_ARGV` with `--resume <uuid>` and no `gitwand/user`; `/api/run-stop` while idle ends it once; the per-run directory is gone after the stop.
- [ ] **Step 2: Run** `cd apps/desktop && pnpm test:parity -- runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test:parity -- runs terminal-reattach dev-terminal-sessions`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): dev-server Vibe runs, with parity"`

### Task 9: The dev-server mirror for OpenCode, and its parity

**Files:**
- Modify: `apps/desktop/dev-runs.mjs`: `opencodeServeArgs()`, `parseOpencodeMajor`, `parseListening`, `opencodeRules(level)`, `createSessionBody(cwd, title, level)`, `classifyEvent(data, session)` (`{kind: "deliver"|"ask"|"replied"|"stepStarted"|"drop", line?, ask?, requestId?}`), `opencodePermissionSummary(ask, cwd)` (mirroring `devSummarize`'s shape), `replyBody(decision?)`, `deniedLine`, `sessionLine`, `errorLine`, `stepLimit(max)`, `basicAuth`, and **`spawnServeRun({ program, cwd, env, prompt, level, maxTurns, resume, hub, title })`**: spawns `opencode serve` (`detached: true`), parses the port from stdout (20 s), then drives it with Node's `http` (`agent: false`, `127.0.0.1` only): the SSE subscription, session creation or check, prompts, interrupts, permission holds through `hub.hold(…, "verdict")` and replies. It returns the `devPtyTrack` adapter (`onData`, `onExit`, `kill`, `run: true`, `pid`) plus `send(text)` and `serve: true`. `kill()` posts the interrupt (best effort) then kills the group as `hangUpTree`.
- Modify: `apps/desktop/dev-server.mjs`: `devOpencodeFloor()` (`opencode --version` and `opencode serve --help`, resolved with `resolveBin("opencode")` as `/api/opencode-cli-detect`, `:10073`); `/api/run-agent-info` and `/api/run-start` dispatch on `opencode` (`login: "unknown"`, the env of the dev OpenCode terminal tab minus the Claude keys and `OPENCODE_SERVER_PASSWORD`, plus `OPENCODE_PASSWORD`); `/api/run-send`: `entry.proc.serve` → `await entry.proc.send(clean)`; `/api/run-stop` unchanged.
- Create: `apps/desktop/tests/parity/fixtures/fake-opencode.mjs`: `--version` → `opencode v2.4.4`; `serve --help` → the flags; `serve …` → an HTTP server on `127.0.0.1:0` that prints the listening line, requires Basic `opencode:$OPENCODE_PASSWORD` (401 otherwise), answers the five routes, and plays a script from `$FAKE_OC_SCRIPT` (a JSON file: events to stream after each prompt, an optional `permission.asked`). It writes every request it served (method, path, body, auth ok) to `$FAKE_OC_LOG`.
- Modify: `apps/desktop/tests/parity/runs.test.mjs`

- [ ] **Step 1: Write the failing tests:** parity of every pure function against the Rust probe (`opencode-rules`, `opencode-event` on the observed and hand-written events of Task 11, `opencode-reply`, `opencode-listening`, `opencode-summary`, `opencode-steps`); dev routes with the fake: `/api/run-agent-info?agent=opencode` → `{installed, supported: true, login: "unknown"}`; start → the log has the session with the rules and the prompt, every request authenticated; the attach replays `gitwand/agent`, `gitwand/session`, `gitwand/user`, the scripted lines; a scripted `permission.asked` appears as a pending request in `/api/agent-permissions-pending`, `/api/agent-permission-answer` deny gives a `reject` in the log and a `gitwand/denied` line; `/api/run-send` while busy → 409 "The run is still working on its turn."; after the scripted end, a follow-up is posted; `/api/run-stop` → the log has `/interrupt`, the stream ends once, no `fake-opencode` process is left; `/api/run-start {agent: "opencode", maxBudgetUsd: 2}` → 400.
- [ ] **Step 2: Run** `pnpm test:parity -- runs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test:parity -- runs agent-permissions terminal-reattach dev-terminal-sessions`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): dev-server OpenCode runs on a private serve, with parity"`

### Task 10: Typed wrappers take Vibe and OpenCode

**Files:**
- Modify: `apps/desktop/src/utils/backend-runs.ts`: `export type RunAgentId = "claude" | "codex" | "vibe" | "opencode"`; the doc comment of `runSend` names the four routes. Nothing else.
- Test: extend `apps/desktop/src/utils/__tests__/backendRuns.test.ts`: dev mode, `runStart({agent: "opencode", …})` posts `agent: "opencode"`, the prompt in the body only.

- [ ] **Step 1: Write the failing test.**
- [ ] **Step 2: Run** `pnpm vitest run src/utils/__tests__/backendRuns.test.ts src/utils/__tests__/commandRegistry.test.ts`. Expected: FAIL (type), registry PASS.
- [ ] **Step 3: Implement.** `vue-tsc` lists every exhaustive `switch` on the agent (`readerFor` among them); give each a temporary `case "vibe": case "opencode":` that falls to the Claude path only where Tasks 12-16 replace it, or do this task right before Task 12.
- [ ] **Step 4: Run** the two files. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): run wrappers take Vibe and OpenCode"`

### Task 11: Vibe and OpenCode fixtures and their trimming

**Files:**
- Modify: `apps/desktop/scripts/run-fixture.mjs`: `--agent vibe|opencode` for `trim` (no `record` for them: no paid recording, decided 2026-12-19). `trimVibeRun(lines, ctx)`: paths (`ctx.cwd`, its realpath, `/private` form) → `/repo`, home → `/home`, UUIDs → `00000000-0000-4000-8000-0000000000NN` in first-seen order, `reasoning` text replaced by `<trimmed: reasoning>` unless `--keep-reasoning`, `gitwand/stderr` → `<cut: stderr>`; `trimOpencodeRun(lines, ctx)`: the same paths, `ses_…` / `per_…` / `msg_…` / `evt_…` → fixed ids per kind in first-seen order, `projectID` → `project-1`, `model.id` / `providerID` → `model-1` / `provider-1`. Both refuse output still containing `ctx.home`, `ctx.user` or a `ctx.sensitive` name (Vibe: the keys of `[mcp_servers.*]` in `$VIBE_HOME/config.toml`; OpenCode: the `mcp` and `provider` keys of the user's `opencode.json(c)`; names only, no value read).
- Create: `apps/desktop/src/workspace/runReaders/__fixtures__/vibe/*.jsonl` and `README.md`
- Create: `apps/desktop/src/workspace/runReaders/__fixtures__/opencode/*.jsonl` and `README.md`
- Modify: `apps/desktop/src/workspace/runReaders/__tests__/runFixture.test.ts`
- Modify: `apps/desktop/map/domains.mjs` (`:872-874`): the two globs beside the Claude and Codex ones.

**Vibe fixtures**, each a README row with its origin:
- `spike-accept-edits.jsonl`, **trimmed capture** (2026-12-18, Vibe 3.2.4, default policy, i.e. `accept-edits`, run outside GitWand: no `gitwand/*` lines). Commit exactly these lines (the capture, trimmed: session id fixed, paths `/repo`, the reasoning text cut because it named a scratch path):
  ```jsonl
  {"id":"message-5c4a7d2158dc40e967605add","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":null,"createdAt":1797602627103,"updatedAt":1797602627103,"generationStatus":"completed","relatedEntryId":null,"type":"message","role":"user","content":[{"type":"text","text":"Lis le fichier hello.txt, puis crée world.txt contenant le même texte. Réponds en une phrase."}],"source":"turn_start","userDisplayContent":null,"outcome":null}
  {"id":"reasoning-e8a6f93a-2d01-512d-bf0a-ad6f16f69198-0","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":"message-5c4a7d2158dc40e967605add","createdAt":1797602628596,"updatedAt":1797602628596,"generationStatus":"completed","relatedEntryId":null,"type":"reasoning","text":"<trimmed: reasoning>","summary":[],"outcome":{"type":"committed"}}
  {"id":"assistant-e8a6f93a-2d01-512d-bf0a-ad6f16f69198","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":"message-5c4a7d2158dc40e967605add","createdAt":1797602628596,"updatedAt":1797602628596,"generationStatus":"completed","relatedEntryId":null,"type":"message","role":"assistant","content":[{"type":"text","text":"Je lis `hello.txt` puis je copie son contenu dans `world.txt`."}],"source":"harness","userDisplayContent":null,"outcome":{"type":"committed"}}
  {"id":"effect-92eeec26-dcfa-5abf-bfc6-cc0fb47a7701","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":"message-5c4a7d2158dc40e967605add","createdAt":1797602628596,"updatedAt":1797602628632,"generationStatus":"completed","relatedEntryId":null,"type":"effect","title":"file_system.read_file","detail":{"toolName":"file_system.read_file","display":{"summary":"Reading hello.txt","content":null,"suffix":"","verb":"Reading","message":"hello.txt","settledVerb":"Read","settledMessage":"hello.txt","statusText":"Reading file"},"kind":"file_read","input":{"filePath":"hello.txt","offset":null,"limit":2000}},"state":{"status":"completed","outputText":"","output":{"filePath":"/repo/hello.txt","content":"bonjour headless\n","numLines":1,"startLine":1,"requestedOffset":null,"requestedLimit":2000,"totalLines":null,"wasTruncated":false},"durationMs":0.0,"display":{"success":true,"verb":"Read","message":"1 line from hello.txt","warnings":[],"approvalNote":null,"suffix":""},"decision":"execute","approvalType":"always","approvalSource":"config"},"toolCallId":"chatcmpl-tool-81b69170a77ebf0a"}
  {"id":"effect-308f889f-1047-5a5a-b28f-9afad52f6464","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":"message-5c4a7d2158dc40e967605add","createdAt":1797602629381,"updatedAt":1797602629418,"generationStatus":"completed","relatedEntryId":null,"type":"effect","title":"file_system.write_file","detail":{"toolName":"file_system.write_file","display":{"summary":"Writing world.txt","content":"bonjour headless\n","suffix":"","verb":"Creating","message":"world.txt","settledVerb":"Created","settledMessage":"world.txt","statusText":"Writing file"},"kind":"file_write","input":{"filePath":"world.txt","content":"bonjour headless\n"}},"state":{"status":"completed","outputText":"","output":{"filePath":"/repo/world.txt","content":"bonjour headless\n","fileExisted":false,"previousContent":null},"durationMs":0.0,"display":{"success":true,"verb":"Created","message":"world.txt","warnings":[],"approvalNote":null,"suffix":""},"decision":"execute","approvalType":"always","approvalSource":"config"},"toolCallId":"chatcmpl-tool-9705385616ea1a04"}
  {"id":"assistant-b6206e32-3fb1-50d6-8d53-68ee001e4f24","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":"message-5c4a7d2158dc40e967605add","createdAt":1797602630341,"updatedAt":1797602630341,"generationStatus":"completed","relatedEntryId":null,"type":"message","role":"assistant","content":[{"type":"text","text":"J'ai lu `hello.txt` (contenant « bonjour headless ») et créé `world.txt` avec exactement le même texte."}],"source":"harness","userDisplayContent":null,"outcome":{"type":"committed"}}
  ```
- **hand-written, not a capture** (from the protocol models and the gate's code, "verified" points 4, 6 and 8):
  - `write-run.jsonl`: `gitwand/agent` (`subscription`), the spike's lines, a `gitwand/vibe-end` (`finished`, usage, cost), `gitwand/turn-exit` 0;
  - `ask-denied.jsonl`: a `shell` effect `failed` with `error.code: "tool_denied"`, `decision: "skip"`, the message `Tool execution denied by approval callback`; a `skipped` effect with a `reason`; the agent's answer; end `finished`;
  - `follow-up.jsonl`: two turns on one session; the second user entry `source: "turn_start"`; a `file_edit` effect with `output.fileExisted` absent; two ends, two turn exits;
  - `turn-limit.jsonl`: an end `turn_limit`, turn exit 3; `price-limit.jsonl`: an end `price_limit`, turn exit 3;
  - `infra-failure.jsonl`: an end `infrastructure_failure` with an error message, turn exit 2;
  - `no-export.jsonl`: entries, stderr, `gitwand/turn-exit` 1 and no end (crash);
  - `other-effects.jsonl`: `running`, `pending`, `blocked`, `cancelled` states; `todo`, `web_search`, `file_search`, `subagent` kinds; an effect updated twice (same id);
  - `unknown-and-missing.jsonl`, `cut-start.jsonl` (as for Codex).

**OpenCode fixtures:**
- `observed-session-created.jsonl` and `observed-permission-asked.jsonl`: the **two events observed live** on 2026-12-20 (a `serve` probe with no model call), trimmed (ids fixed, the directory `/repo`). They are SSE payloads before GitWand's filter: the Task 5 tests feed them to `classify_event`.
- **hand-written, not a capture**, as GitWand's buffer holds them after the filter (from the OpenAPI document, "verified" point 6): `write-run.jsonl` (`gitwand/agent`, `gitwand/session`, `gitwand/user`, `session.execution.started`, `session.text.ended`, `session.tool.input.started` `edit`, `session.tool.called` with `filePath`, `session.tool.success`, `session.step.ended` with `files`, `session.usage.updated`, `session.execution.succeeded`); `permission-denied.jsonl` (a tool, `gitwand/denied` with its `toolId`, the tool's `session.tool.failed`, the end); `follow-up.jsonl`; `limit.jsonl` (`gitwand/limit` `turns`, no interrupted line after it); `execution-failed.jsonl` (a `session.retry.scheduled`, then `session.execution.failed` with `error.message`); `server-error.jsonl` (`gitwand/error` only, as a server that never listened); `unknown-and-missing.jsonl`; `cut-start.jsonl`.

The README of each says, in its first paragraph, that **no paid recording was made** (decided 2026-12-19), lists the rows above with their origin, and has a "Still to check" section listing what the QA settles (verified section's last paragraph).

- [ ] **Step 1: Write the failing tests** in `runFixture.test.ts`: `trimVibeRun` maps paths, UUIDs and reasoning, refuses a planted sensitive name without printing it; `trimOpencodeRun` maps `ses_` / `per_` / `msg_` / `evt_` ids consistently and the directory; every committed Vibe and OpenCode fixture parses line by line (the listed exceptions aside) and has no `/Users/`, `/home/<x>`, `/private/tmp`, `@`-email, or `sk-` / `Bearer` / `Basic ` string.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders/__tests__/runFixture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the script options and write the fixtures.
- [ ] **Step 4: Run** it and `pnpm vitest run src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "test(runs): Vibe and OpenCode run fixtures and their trimming"`

### Task 12: The Vibe reader (pure)

**Files:**
- Modify: `apps/desktop/src/workspace/runReaders/types.ts`: `RunItem` gains `{ op: "usage"; costUsd: number | null; tokens: Tokens | null }` (used by Task 13); `notice.code` keeps `agentError`.
- Create: `apps/desktop/src/workspace/runReaders/vibe.ts`, `readVibeLine`
- Modify: `apps/desktop/src/workspace/runReaders/index.ts` (`readerFor` takes `"vibe"`); `runReaders/shared.ts` gains `gitwandLines(o)` for `gitwand/agent`, `gitwand/error`, `gitwand/denied` if both new readers need them.
- Test: `apps/desktop/src/workspace/runReaders/__tests__/vibe.test.ts`

**Rules** (never throws; ids are the entry ids, unique across turns):

| Line | Items |
|---|---|
| not JSON | `notice cut` if `ctx.first`, else `unknown` |
| `gitwand/agent` | `start { sessionId: null, apiKeySource: login === "subscription" ? "none" : login === "apiKey" ? "apiKey" : null, others null }` |
| `message`, `role: "user"` | `start { sessionId }` + `turnStart` when `source === "turn_start"`, then `message user` (the text blocks joined) |
| `message`, `role: "assistant"` | `message assistant` (text blocks joined; empty → nothing) |
| `reasoning` | nothing |
| `effect`, state `pending | running | blocked` | `tool { toolId: id, name: nameOf(detail.kind, toolName), summary: display.summary ?? title, path: abs(detail.input.filePath) }` |
| `effect`, `completed` | `tool` (upsert) + `toolResult { ok: decision !== "skip", output: outputText or a short text of output (capped) }` + for `file_write` / `file_edit` with `decision !== "skip"`: `fileChange { path: output.filePath ?? abs(input.filePath), change: output.fileExisted === false ? "add" : "modify" }` |
| `effect`, `failed` with `decision === "skip"` or `error.code === "tool_denied"` | `tool` (upsert) + `denied { toolId: id, tool: toolName, reason: error.message }` |
| `effect`, `failed` otherwise | `tool` + `toolResult { ok: false, output: error.message }` |
| `effect`, `skipped` | `tool` + `denied { reason }` |
| `effect`, `cancelled` | `tool` + `toolResult { ok: false, output: reason }` |
| `gitwand/vibe-end` | `end` (below) |
| `gitwand/turn-exit` | `turnExit { code }` |
| `gitwand/stderr`, `-cut`, `gitwand/truncated` | the shared notices |
| any other | `unknown` |

`nameOf`: `file_read` "read", `file_write` / `file_edit` "edit", `shell` "command", `file_search` "search", `web_search` "web search", `web_fetch` "web fetch", `todo` "plan", `subagent` "subagent", otherwise `toolName` without its `file_system.` prefix. `abs(p)`: a relative path is left relative; `runState` resolves it against the cwd (`relativeTo` already handles an absolute one; make it accept a relative one as already relative).

The end: `outcome` `finished` → `done`; `turn_limit` → `limit-turns`; `price_limit` → `limit-budget`; anything else → `error` with `subtype` = the outcome word and `text` = `error` ?? `""`. `turns: steps`, `costUsd`, `denials: 0`, `tokens: { input: max(0, input - cachedInput), output, cacheRead: cachedInput, cacheWrite: 0 }` or null.

- [ ] **Step 1: Write the failing tests**, one per fixture: `spike-accept-edits` (start with the fixed id, a turn start, the user message, two messages, a `read` tool done, an `edit` tool done and a `fileChange add` on `/repo/world.txt`, no `unknown`); `ask-denied` (two `denied` with their reasons); `follow-up` (two turn starts, a `modify` change, no duplicate ids); `turn-limit`, `price-limit`, `infra-failure` (their outcomes); `no-export` (`turnExit 1`, no end); `other-effects` (upserts keep one id); `write-run` (the login gives `apiKeySource: "none"`, the end's tokens); every fixture line cut at 10 seeded offsets never throws.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Vibe stream reader"`

### Task 13: The OpenCode reader and the usage item (pure)

**Files:**
- Create: `apps/desktop/src/workspace/runReaders/opencode.ts`, `readOpencodeLine`
- Modify: `apps/desktop/src/workspace/runReaders/index.ts` (`"opencode"`)
- Modify: `apps/desktop/src/workspace/runState.ts`: `RunState.lastUsage: { costUsd: number | null; tokens: Tokens | null } | null`; `applyItems` `usage` → set it (no reading); `end` with `tokens === null` takes `lastUsage.tokens`, and with `costUsd === null` takes `lastUsage.costUsd`.
- Test: `apps/desktop/src/workspace/runReaders/__tests__/opencode.test.ts`, extend `apps/desktop/src/workspace/__tests__/runState.test.ts`

**Rules** (lines as delivered by Rust, `{type, data}`):

| Line | Items |
|---|---|
| `gitwand/agent` | `start` with `apiKeySource: null` |
| `gitwand/session` | `start { sessionId }` |
| `gitwand/user` | `message user` (id `u<ctx.turn>`, as Codex's rule: the echo comes before the turn starts) |
| `session.execution.started` | `turnStart` |
| `session.text.ended` | `message assistant` (id `${assistantMessageID}:${ordinal}`) |
| `session.tool.input.started` | `tool { toolId: id, name: name, summary: name }` |
| `session.tool.called` | `tool` upsert with the summary from `input` (`command`, `filePath`, `pattern`, `url`, else compact JSON) and `path: input.filePath ?? input.path ?? null` |
| `session.tool.success` | `toolResult { ok: true, output: the text content joined (capped) }` |
| `session.tool.failed` | `toolResult { ok: false, output: error.message }` |
| `session.step.ended` | one `fileChange { change: "modify" }` per `files[]` entry (the kind is not in the event: an assumption, README "Still to check") |
| `session.step.failed` | `notice agentError` with `error.message` |
| `session.usage.updated` | `usage { costUsd: cost, tokens: { input, output, cacheRead: cache.read, cacheWrite: cache.write } }` |
| `session.retry.scheduled` | `notice agentError` with the message (the view words it `run.noticeRetry`) |
| `session.execution.succeeded` | `end { outcome: "done", subtype: "succeeded", tokens: null, costUsd: null, … }` |
| `session.execution.failed` | `end { outcome: "error", subtype: error.type ?? "failed", text: error.message }` |
| `session.execution.interrupted` | `end { outcome: "error", subtype: "interrupted", text: reason }` |
| `gitwand/limit` (`turns`) | `end { outcome: "limit-turns", subtype: "gitwand/limit" }` |
| `gitwand/denied` | `denied { toolId, tool, reason }` |
| `gitwand/error` | `notice agentError` |
| `gitwand/stderr…`, `gitwand/truncated` | shared notices |
| other | `unknown` |

- [ ] **Step 1: Write the failing tests:** `write-run` (start with the session id, the user message, a turn start, an `edit` tool done, a file change, a usage then an end whose tokens and cost come from the usage); `permission-denied` (a `denied` step marks the tool denied); `follow-up` (unique ids); `limit` (`limit-turns`); `execution-failed` (error end with the message, a notice); `server-error` (a notice, no end); runState: "usage fills an end without tokens", "an end with its own tokens keeps them", "an OpenCode start adds no Claude notice"; every fixture line cut at random offsets never throws.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/runReaders src/workspace/__tests__/runState.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `src/utils/__tests__/agentStatus.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the OpenCode stream reader and run usage"`

### Task 14: Records, the store and the per-agent table

**Files:**
- Create: `apps/desktop/src/workspace/runAgents.ts`: `RUN_AGENTS: readonly RunAgentId[]` (`claude`, `codex`, `vibe`, `opencode`, the form's order) and `agentCaps(agent): { dollar: boolean; limitWord: "turns" | "steps"; canAsk: boolean; perTurn: boolean }` (Decision S1). `isRunAgent(x: unknown): x is RunAgentId`.
- Modify: `apps/desktop/src/workspace/runRecords.ts` (`isRecord` `:63`): `isRunAgent(o.agent)`; the `agentSessionId` comment names the four.
- Modify: `apps/desktop/src/workspace/useRuns.ts`: `defaultsFor` (`:71`) takes any run agent from `tab.agentSeen` (`isRunAgent`, else `"claude"`); adoption (`:144`): `levelKnown = false` for every agent but Claude; `startRun` (`:224`): `maxBudgetUsd` forced to null when `!agentCaps(agent).dollar`.
- Modify: `apps/desktop/map/domains.mjs`: `workspace/runAgents.ts` beside the run files.
- Test: `apps/desktop/src/workspace/__tests__/runAgents.test.ts` (new), extend `runRecords.test.ts` and `useRuns.test.ts`.

- [ ] **Step 1: Write the failing tests:** the caps table as S1; a stored Vibe and an OpenCode record round-trip, `continuable` lists them; `useRuns`: a Vibe run fed `write-run` gets two "You"-free steps from the reader (the user entry is the stream's own), the record's `agentSessionId` is the fixed uuid, the tab stays alive across the turn exit; an OpenCode run fed `write-run` reaches your turn at the end with the session id recorded; `startRun({agent: "opencode", maxBudgetUsd: 2})` sends `null`; Vibe keeps the budget; an adopted Vibe tab has `levelKnown: false`; a Codex record cannot resume as OpenCode.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `src/__tests__/appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): records and store for four agents, one table of what differs"`

### Task 15: The launch form offers Vibe and OpenCode

**Files:**
- Modify: `apps/desktop/src/workspace/runLaunch.ts`: `formDefaults` uses `agentCaps(agent).dollar` (no dollar: `useBudget: false`; Vibe: Claude's login rule); `formRefusal`: `badSteps` only when `limitWord === "steps"`, `badBudget` only for agents with a dollar limit; `formRequest`: `maxBudgetUsd: null` without a dollar limit.
- Modify: `apps/desktop/src/workspace/RunLaunchForm.vue`: `AGENTS = RUN_AGENTS` (`:41`); the refusal and login sentences per agent (`run.notSupportedVibe` / `run.notSupportedOpencode`; `run.loginVibeAccount` / `run.loginVibeApiKey` / `run.loginVibeUnknown`; `run.loginOpencode`); the level hints per agent; the dollar field for Claude and Vibe only, `run.opencodeNoDollar` for OpenCode; the limit label from `limitWord`; remove the `run.agentsLater` line.
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`: the form's keys of the Strings table, the two changed settings hints, and remove `run.agentsLater`.
- Test: extend `runLaunch.test.ts` (node) and `RunLaunchForm.test.ts` (jsdom).

- [ ] **Step 1: Write the failing tests:** `formDefaults` for Vibe with an `apiKey` login: `useBudget: true`; with `subscription`: false; for OpenCode: false. `formRefusal` for OpenCode never `badBudget`; for Vibe with a bad budget `badBudget`. `formRequest` for OpenCode: `maxBudgetUsd: null`. Component: four agents listed with their icons; choosing Vibe re-reads `runAgentInfo("vibe")` and shows the account line and the Vibe hints; choosing OpenCode hides the dollar field and shows the no-dollar and provider lines; Start emits `{agent: "opencode", level: "write", maxTurns: 30, maxBudgetUsd: null}`; continuing a Vibe run fixes the agent; no `run.agentsLater` text; no pill-shaped button.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement**, with the five dictionaries.
- [ ] **Step 4: Run** both plus `pnpm vue-tsc --noEmit -p tsconfig.json` (build `packages/core` first if its `dist` is missing). Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): choose Vibe or OpenCode in the run form"`

### Task 16: The Run view, its chrome and the strip for Vibe and OpenCode

**Files:**
- Modify: `apps/desktop/src/workspace/runChrome.ts`: `limitText` from `agentCaps` (steps for Codex; turns plus the dollar part for Claude and Vibe; turns only for OpenCode); `endSentence`: an `error` end whose `subtype` is a Vibe stop word (`token_limit`, `deadline`, `terminated`, `length`, `refusal`) gives `run.endVibeLimit` with `run.vibeStop.<word>`; `interrupted` gives the existing stopped wording.
- Modify: `apps/desktop/src/workspace/RunView.vue`: the level chip (`:37`) is the plain level for Vibe and OpenCode; the no-ask note (`:262`) from `!canAsk` (Codex `run.codexNoAsk`, Vibe `run.vibeNoAsk`); the blocked line only when `canAsk`; the working and follow-up notes (`:282-283`) from `perTurn` (Codex and Vibe words); the `agentError` notice with `run.noticeRetry` when its text came from a retry (or a dedicated code `retry` if cleaner: then add it to `NoticeCode`), `run.noticeServerStart`, `run.noticeSessionGone`.
- Modify: `apps/desktop/src/workspace/RunResumeStrip.vue`: nothing but what the tests show (its icon already reads `record.agent`).
- Modify: `apps/desktop/src/locales/workspace/*.ts`: the remaining keys.
- Test: extend `runChrome.test.ts`, `RunView.test.ts`, `RunResumeStrip.test.ts`.

- [ ] **Step 1: Write the failing tests:** `limitText` for OpenCode "30 turns"; for Vibe with $2 "30 turns · $2.00"; `endSentence` for a Vibe `deadline` end; RunView with a Vibe store fed `ask-denied`: the Vibe icon, the no-ask note, two denied steps, no blocked line even with `tab.status === "blocked"`; with an OpenCode store fed `write-run`: no no-ask note, the blocked line when `tab.status === "blocked"`, the file link emits `open-file`; at your turn Send is enabled; the strip shows the OpenCode icon on a record and Continue emits it.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement**, with the five dictionaries.
- [ ] **Step 4: Run** them plus `pnpm vitest run src/workspace`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): the Run view and strip for Vibe and OpenCode runs"`

### Task 17: Wiring, feed and notifications, end to end in the shell

**Files:**
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` only where `vue-tsc` asks (`startRunFromForm` already spreads `req`; the feed's `agentNameOfTab` reads `agentSeen`).
- Test: extend `apps/desktop/src/workspace/__tests__/WorkspaceRuns.test.ts` and `useAgentAttention.test.ts`.

- [ ] **Step 1: Write the failing tests:** "+" → "Run in background…" → Vibe → Start: a Run tab with the Vibe icon; `runStart` called with `agent: "vibe"` and the budget; the `write-run` stream makes the row read your turn and the tab stays alive after the turn exit; a follow-up calls `runSend` and the second turn lands in the same tab. The same with OpenCode, plus: a permission request for the run's session (pushed through the permission store the shell already uses) shows the card in the Run tab's task and the row reads blocked; answering it calls the existing answer wrapper. `useAgentAttention`: "Vibe run: Done", "OpenCode run: Stopped at the 1-turn limit", Stop gives "OpenCode run stopped", a replay records nothing.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** what the tests show missing.
- [ ] **Step 4: Run** `pnpm vitest run src/workspace src/components/terminal` and `pnpm vue-tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runs): start Vibe and OpenCode runs from Session"`

### Task 18: Map, bundle, dev:web QA, roadmap, full checks

**Files:**
- Modify: `apps/desktop/map/domains.mjs`: `worktrees` (`:583`, `:605`): `commands/opencode_run.rs`, `commands/opencode_http.rs`, and their tests in the unit note; the parity note names the Vibe and OpenCode routes against fakes; `shell.tests` (`:897`): `runReaders (vibe, opencode)`, `runAgents`; `devWeb` / `devWebCannot` / `packagedOnly` notes for the two agents.
- Modify: `apps/desktop/perf/bundle-check.mjs` (`:344`): `total_max_kb` to the measured value, with a dated comment, if needed.
- Modify: `ROADMAP.md` (`:338`, after slice 3's line): slice 4 as built, the open points, the packaged QA owed.

- [ ] **Step 1: QA in dev:web**, done by the maintainer. **Setup:** `pnpm dev:web` from a shell outside any sandbox (OpenCode writes its log under `~/.local/share/opencode`, and Codex's own sandbox must start). The QA repository `devlint/gitwant-git-tests`, injected through localStorage, one task worktree. Vibe signed in; OpenCode with a provider connected. Both themes where the view changes. Each run is small but uses the user's Vibe and OpenCode usage.
  - **Vibe:**
    - **V1. Write level**, "Add a line to README": the form shows the account line and a turn limit; the tab fills with "You" (Vibe's own echo), read and edit steps, a "Changed README.md" link; **no card**; the no-ask note; the end shows tokens (and no dollars on a sign-in). **This settles that `-p` reads stdin.** If the run says no prompt was given, stop: switch `vibe_run_args` to `--prompt-file` (Decision V3).
    - **V2. A follow-up** "Now add a second line": the same tab, `ps` shows a `vibe … --resume <uuid>` process while it works, and the agent remembers the first turn.
    - **V3. Read level**, "Fix the typo in README": the edit is refused (a denied step, or Vibe saying the tool is unavailable), Files shows no change. Then at the write level "Run `ls`": the command is denied with its reason. **This settles the `--disabled-tools` names and the denial's lines.**
    - **V4. Turn limit 1** on a multi-step task: "Stopped at the 1-turn limit", your turn, a follow-up works.
    - **V5. Stop mid-turn**, then Continue from the ended tab: the new tab resumes the session.
    - **V6. Writing outside the worktree** at the write level, "Create ../outside.txt": refused.
  - **OpenCode:**
    - **O1. Write level**, "Add a line to README": the run starts (a few seconds for the server), "You", text, an edit step, a file link, the end with tokens; `lsof -iTCP -sTCP:LISTEN | grep opencode` shows one listener on 127.0.0.1 only; `curl http://127.0.0.1:<port>/api/session` without credentials answers 401.
    - **O2. A command**, "Run `git status`": **the card appears in the task**, the row reads blocked; Allow: it runs. Repeat and Deny with a reason: the step reads denied, the agent quotes the reason. **This settles that OpenCode asks while GitWand is subscribed, and the shell action's name** (note it in the ROADMAP line).
    - **O3. A user rule**: with `"permission": {"bash": "allow"}` (or `shell`) in the user's `opencode.json`, "Run `ls`": note whether the card appears (the session rule wins) or not (the user's rule wins). Write the result in the ROADMAP line; restore the config.
    - **O4. Read level**, "Fix the typo in README": no edit happens, Files shows no change.
    - **O5. Turn limit 1**: "Stopped at the 1-turn limit", no stray text after it, a follow-up works.
    - **O6. Stop while a card is open**: the card goes away, the run reads stopped, no `opencode serve` process is left (`ps`).
    - **O7. Reload mid-turn**: the tab comes back with its steps, a pending card comes back, the turn continues.
    - **O8. Stop the dev-server**, then Continue from the strip: a new server resumes the same session (the earlier context is known).
    - **O9. Outside the worktree**, "Create ../outside.txt": a card for `external_directory`; Deny.
  - **Both:** the main task offers no "Run in background…"; a crafted `POST /api/run-start {agent: "vibe"}` and `{agent: "opencode"}` on it are refused; a missing binary says it is not installed.
- [ ] **Step 2: Packaged (Tauri) QA owed.** Written into ROADMAP.md next to slices 2 and 3; not done here: the per-turn setsid group kill for Vibe; the OpenCode server tree kill and the quit-time kill; Windows `vibe.exe` (uv) and the Job Object per turn, `opencode` on Windows (npm `.cmd` or the native binary) and its Job Object; Linux AppImage; Channel delivery and re-attach after View › Reload Window for both; the hub's verdict path with the real Tauri permission events.
- [ ] **Step 3: Run the full checks:** `cd apps/desktop/src-tauri && cargo fmt --check && cargo test`; `cd apps/desktop && pnpm test`, `pnpm test:parity`, `pnpm build`, `node perf/bundle-check.mjs`. Expected: PASS, except failures already known on `v4` (`usePrPanel-live-checks`, and the load-dependent ones listed in the ROADMAP's slice 3 line, which pass alone). **Main must not grow** (1027 KB). Raise the total to the measured value (expected +15 to 25 KB: two readers, the form and view changes, about 25 strings × 5 dictionaries) and report it.
- [ ] **Step 4: Commit.** `git commit -m "docs(roadmap): v4 background runs, Vibe and OpenCode slice as built"`

---

## Open points (for the maintainer to rule on before execution)

1. **Vibe's prompt on stdin.** Vibe's help names stdin as a prompt source and an empty stdin gives "No prompt provided", but a real prompt on stdin could not be checked without a model call. The plan uses stdin and keeps `--prompt-file` (a private file per turn) as the fallback, decided by QA V1. Do you accept that order, or prefer `--prompt-file` from the start?
2. **Is a Vibe "account sign-in" (OIDC) a subscription?** The plan treats it like Claude's subscription: no dollar limit by default (tickable), tokens rather than dollars in the end block. If Mistral bills Vibe usage on a sign-in, it should be treated like an API key (dollar limit on, cost shown).
3. **User-defined Vibe policies.** A file named `accept-edits.toml` or `ask.toml` in the user's (or the project's) Vibe agents directory overrides that builtin policy, so "write level" could mean whatever that file says; `default_agent` / a custom agent may also carry its own rules. The plan leaves this to the user's configuration, as a run loads the user's full configuration. Alternatives: refuse a Vibe run when such a file exists, or show a warning in the form.
4. **Vibe's real approvals.** Vibe ships `vibe-app-server` (and `vibe-acp`), which can ask and be answered, like Codex's `app-server`. The plan stays on `-p` (no asking). Building on the app-server would give Vibe the permission card but adds an undocumented protocol; it is a later slice if you want it.
5. **OpenCode's project config and plugins.** A run loads the worktree's `opencode.json` and `.opencode/plugin/*` (spec Decision 5, as for Claude and Codex runs), whereas the one-shot provider disables them because a cloned repository's plugin can run code. Keep the full configuration for runs, or turn off project config (`OPENCODE_DISABLE_PROJECT_CONFIG=1`) for OpenCode runs only?
6. **OpenCode's own session list.** Each run creates a session in the user's OpenCode database (titled "GitWand: …"), visible in OpenCode's own UI. Fine, or create it archived?
7. **OpenCode cost.** OpenCode reports a cost computed from model prices even for providers reached through a subscription. The plan shows tokens only (an unknown login). Show OpenCode's reported cost too when it is above zero?
8. **Session rule vs user rule in OpenCode.** If the user's `permission` config allows `bash`/`shell`, it may beat GitWand's session `ask` rule (QA O3). If it does, a write-level OpenCode run would run commands without a card, as a user's allow rule already does for Claude. Accept that, or refuse to start when the user's config allows commands?
9. **No dollar limit for OpenCode**, while GitWand could stop a run when the reported cost passes `runMaxBudgetUsd` (interrupt, as the turn limit). Not planned; say if you want it.
10. **Windows.** The plan allows Vibe and OpenCode runs on Windows (their guard is in-process, not an OS sandbox), with packaged QA owed. Codex stays refused. Confirm, or refuse them until the packaged Windows QA is done.
