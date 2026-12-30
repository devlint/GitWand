# v4 — Rebuild what the workspace touches (programme design)

Date: 2026-12-22. Branch: `v4` (read at `fa48edbe`). Status: S0 kept for 4.0 by the maintainer (2026-12-28), its two guards built 2026-12-30, the map not re-filed (decision 6 is open); the rest is a draft, after 4.0.

Source: `ROADMAP.md`, v4.0.0, "**Rebuild what the workspace touches** (added 2026-11-27)" (seven
bullets) and, under "**Regroup**", "One lazy chunk per domain" and "Views are re-homed before they
are redesigned". This is a programme: it orders independent slices, it is not one slice.

## Why

The roadmap's figures are from 2026-11-27, before the workspace existed. Recounted on `fa48edbe`
(the map's own scan run in memory, nothing written; `docs/v4/app-map.md` is a snapshot of `e389f549`):

| Fact | Roadmap | Now | Where |
| --- | --- | --- | --- |
| Registered Tauri commands / Rust modules holding some | 349 / 30 | **380 / 37** | `generate_handler!`, `lib.rs` |
| Commands in `commands/ops.rs` | 86 | **86** (7,806 lines, 3,561 before the first `#[cfg(test)]`) | spans 8 domains: repository 44, history 14, merge 8, worktrees 8, settings 6, forges 3, diff 2, shared 1 |
| Forges domain commands / with no `dev:web` route | 160 / — | **161 / 96** (azure 27, gitlab 28, bitbucket 21, gitea 13, gh 7) | `commandRegistry.ts` |
| Commands with no route, all domains | 106 | **105** `GAP` + 8 `desktopOnly`; 267 routed, 19 of them `cliPathOnly` | same |
| `dev-server.mjs` | 12,161 lines | **13,825**, and **23,175** with its 17 `dev-*.mjs` modules; 262 routes | `apps/desktop/` |
| `App.vue` / `SettingsPanel.vue` | 6,733 / 5,161 | **6,362 / 5,301**; `WorkspaceBody.vue` is already **3,082** | `src/` |
| Vue components | 107 | **149** (52 filed under `shell`) | the map |
| Main chunk | "at its budget" | 1,027 KB, budget 1,027 (`perf/bundle-check.mjs`); total budget 5,732 | weights last measured at `84919083` (12-01) |

Five things the recount shows that the roadmap does not say:

1. **The forge interface already exists in the frontend**: `ForgeProvider` (`composables/forge/types.ts`,
   about 40 methods, six providers, `useForge.ts`). What the roadmap asks for is the same contract on
   the Rust side. And **the workspace does not use it**: it is GitHub-only, by `isGithub` guards in seven files
   (`WorkspaceBody.vue`, `IntegrationMode.vue`, `usePrPaneStanding.ts`, `botCiSource.ts`,
   `actionResolve.ts`, and, missed by the first count, `usePrStanding.ts` and `useMergedPrHints.ts`) and ten direct `gh*` wrappers (`useIntegrationActions.ts`, `usePrPaneRepo.ts`,
   `useNewTaskSource.ts` among them).
2. **The 96 forge gaps are closed by what `dev:web` runs, not by the interface.** One set of forge
   commands still needs a Node twin of five implementations to be served by `dev-server.mjs`. Only a
   real Rust backend behind `dev:web` removes them.
3. **Only 10 of the 380 commands take a Tauri handle** (`Channel`: `terminal_open`, `terminal_attach`,
   `run_start`, `watch_repo_start`, `worktree_run_hook`, `git_fetch`, `git_clone`; `AppHandle`:
   `telemetry_track_ui`, `tray_set_tasks`; `WebviewWindow`: `ai_http_request`). The other 370 are plain
   functions from JSON to `Result<T, String>`: hosting them outside a webview is a transport problem.
4. **All 198 workspace files (36,766 lines) are filed under the `shell` domain** in
   `map/domains.mjs`. `shell` is now the largest domain (51,560 lines) and imports from every other
   (worktrees 55, terminal 43, forges 19…). A guard on imports across domains, or a budget per domain
   chunk, cannot bite on the new code until Files, Integration, PR, runs and Bots are filed where they belong.
5. **The two settings declarations have already drifted**: `AppSettings` (`useSettings.ts`) has 97
   fields, `SettingsPanel.vue`'s local `Settings` has 96 (`launchpadScopePaths` is missing), each with
   its own defaults and its own `loadSettings`.

## Goals

1. Each roadmap bullet becomes a slice with a stated value, a stated risk and a stated proof that it
   changes no behaviour, or is declined with the reason.
2. The roadmap's bound is applied item by item: **what the workspace reaches is rebuilt; the rest does
   not move**. "Reaches" is measurable: the 74 backend wrappers `workspace/` imports, and the 27 classic
   components it lodges (`PrDetailView`, `MergeEditor`, `CommitGraph`, `CommitDiffViewer`,
   `CombinedDiffView`, `FileTreePane`, `FileEditorArea`, `SettingsPanel`, the six rail windows…).
3. `dev:web` runs the code that ships, domain by domain, without ending browser-driven QA.
4. A failure the interface must branch on is a typed fact; a child process cannot outlive its deadline.
5. The main-chunk budget goes down by a measured amount, then is frozen.

## Non-goals

- IPC scoping per window, the diff parser and file status, commit identity, the button system (other specs).
- Redesigning any view. Re-homing is lodging; a view is redesigned in its own slice.
- Making Integration, the PR pane or Bots work on GitLab, Bitbucket, Azure or Gitea. This programme
  makes that a matter of implementing an operation, not of rewriting callers; turning it on is product work.
- `read.rs` (6,400 lines, 19 commands over 4 domains): its diff commands belong to the parser spec.
  It is split after that spec lands, by the same rule as `ops.rs`.
- Renaming existing commands, routes or wrappers (D2).

## Anti-goals

- A refactoring commit that also fixes a bug. A bug found on the way is written down, and fixed in its own commit.
- A big-bang switch of `dev:web`, or of the forge layer.
- Deleting the Node twin of a domain while a Rust refactoring of that domain still relies on parity as its net.
- A typed error that guesses ("probably auth"). A kind is set only where the code computed it.
- A budget that goes down by changing what is counted.

## Approaches considered

**Order of the programme.** (1) *Rust first, bottom-up*: split `ops.rs`, then spawn, errors, forges,
and only then `dev:web`. Parity protects every step; the 96 gaps stay open the longest. (2) *`dev:web`
first*: switch to the Rust backend, delete the twin, then refactor with half the code. Fastest to
the smallest codebase, but it removes the net before the refactorings that need it. (3) **Recommended:
guards and pure moves first, the bridge added beside the twin, then each domain switched after its own
refactoring.** Parity stays for as long as it is the net, and the twin is deleted last, per domain.

**What `dev:web` runs** (the roadmap asks for a study before choosing).

| | What it is | Gains | Costs |
| --- | --- | --- | --- |
| A. Keep the twin | today | no toolchain for frontend work; browser QA | every command written twice (23,175 lines); 105 gaps; known divergences (`spawnSync` blocks the server during an AI call, CRLF in diffs, 19 `cliPathOnly` routes); 389 `isTauri()` branches in `backend*.ts` |
| B. Rust bridge, all at once | a headless binary serving the real commands over loopback HTTP; the Node server deleted | one backend; gaps gone; `backend*.ts` loses its dev branch | Rust needed for `dev:web`; parity loses its second side in one step; one very large change |
| C. `tauri dev` only | no browser mode | nothing to build | ends browser-driven QA, which every v4 slice used: the macOS webview has no Chrome DevTools endpoint (to verify in a spike before ruling it out for good) |
| **D. Bridge beside the twin, by domain** | B's binary, used for a command only when its registry entry says so | the forge gaps close first, with no twin to delete; each domain switches when ready; reversible per command | two dev backends for the duration; a rule on which one owns a piece of state (D7) |

Recommendation: **D**, with B as its end state. For the dispatch inside the bridge, two ways:
*(i)* Tauri's own test runtime, `tauri::test::mock_builder()` and `get_ipc_response` (present in
`tauri-2.12.5/src/test/mod.rs` of the local cargo registry, cargo feature `test`, documented there as
unstable): the real
`generate_handler!` and the real argument decoding, all 380 commands at once; whether a `Channel`
delivers on the mock runtime is **to verify in a spike**. *(ii)* a dispatch table written by hand or by
a macro, as `parity_probe.rs` does for 55 functions today: stable, but 380 arms and a `_parity`
re-export each (the `__cmd__` name clash its README describes). Try (i) first; fall back to (ii) for the
10 handle-taking commands only.

**The forge interface.** (1) *As the roadmap words it*: about 45 `forge_*` commands, a Rust trait with
five implementations, the 161 commands and the six TypeScript providers deleted. Smallest end state;
but it rewrites the entry of 13,600 lines of forge code (tests included), 96 commands of which have no route and no
parity, on forges nobody can test without real accounts. (2) *TypeScript only*: tighten `ForgeProvider`
and port the workspace to it. Cheap, but the frontend still routes by forge and nothing shrinks.
(3) **Recommended: additive Rust dispatch for the operations the workspace calls.** `forge_*` commands
resolve the forge in Rust and call the existing `*_inner` functions (62 in the five forge modules); old commands keep
working; a classic caller moves when its view is re-homed; an old command is deleted when the map shows
no caller. Approach 1 is where it ends, one operation at a time.

## Design

### What exists and is reused

- The map: `map/scan.mjs`, `resolve.mjs`, `render.mjs` (already computes `importsFrom` per domain),
  `domains.mjs`, `src/__tests__/appMap.test.ts`. The guards are tests on it; the repo has no ESLint
  (`.qlty/qlty.toml` runs clippy, shellcheck and scanners only).
- `commandRegistry.ts` and its test; `tests/parity/` (57 suites, `harness.mjs`, `normalize.mjs`,
  `fixtures.mjs`); `parity_probe.rs`; `perf.yml`, which runs parity and `bundle-check.mjs`.
- Spawn helpers in `git/cmd.rs`: `hidden_cmd`, `git_cmd`, `output_with_timeout(_input)` (kills the
  child only). Tree kills, four separate ones: `kill_tree` in `commands/ai.rs` (process group, `taskkill
  /T /F`), `worktree/hooks.rs` and `worktree/base.rs` (`process_group(0)` + `kill(-pgid)`),
  `commands/terminal.rs` (`setsid`, Windows Job Object).
- Structured outcomes already written by hand: `Refusal` in `workspace/integrationRefusal.ts`,
  `#[serde(tag = "kind")]` in `agent_permissions.rs` and `worktree.rs`, `LockOutcome`.
- `backend-core.ts`: `tauriInvoke` and `devGet` are the two choke points every wrapper goes through.
- `main.ts`: the workspace root is already a lazy chunk; `App.vue` is a static import.

### Decisions (mine, open to review)

**D1. The bound, item by item.**

| Roadmap bullet | Done here | Not done |
| --- | --- | --- |
| Commands by domain | `ops.rs` split, all 86, as pure moves (S1) | `read.rs`; modules that already sit in one domain; renames |
| One forge interface | `forge_*` for the 10 operations the workspace calls; `ForgeProvider` capabilities as data (S5) | the other ~30 operations until their view is re-homed; Cursor (detection only) |
| What `dev:web` runs | bridge beside the twin; forges first, then the domains the workspace reaches (S4, S7) | classic-only routes: they die with classic, they are not ported |
| Structured errors | the type, the transport, and the failures a workspace caller branches on (S3) | converting 380 signatures for its own sake |
| One spawner | one-shot children go through it; deadlines by class (S2) | PTY sessions and agent runs (`terminal.rs`, `agent_runs.rs`, `opencode_run.rs`): they own long-lived trees and already kill them |
| Largest files | one settings declaration; `SettingsPanel` cut by domain since the workspace lodges it (S6) | `App.vue`, `RepoSidebar.vue`, `DashboardView.vue`: replaced or removed with classic, never split |
| Guards | import ratchet, size ceiling, budget per start path and per lazy chunk (S0, S8) | a linter dependency |

**D2. `ops.rs` is split whole, and nothing is renamed.** A file cannot be half-split, and a move is
the one refactoring the compiler proves. Target: one module per domain and family, named
`commands/<domain>_<family>.rs` (`repository_branches`, `repository_stash`, `repository_submodules`,
`repository_sync`, `repository_commit`, `history_ops`, `merge_ops`, `settings_hooks`); the 8
`git_worktree_*` / `agent_session_*` join `worktree.rs`, `gh_current_user` and `gh_fork` join `gh.rs`.
Tests move with the function they test. The roadmap's "one naming rule" is applied to **modules and to
new commands** (`<domain>_<verb>_<object>`); an existing command keeps its name, because a rename
touches Rust, `backend.ts`, the registry, a route and the map for no behaviour, 380 times.
`domains.mjs` then lists whole `rustModules` instead of 86 names.

**D3. One spawner: `crate::proc`.** `proc::run(cmd, Limits { deadline, input }) -> Result<Output,
ProcError>`, with `ProcError::{Spawn, TimedOut, Io}`. Every one-shot child is put in its own process
group (Unix) or Job Object (Windows) and the whole tree is killed at the deadline. `git_cmd()` and
`hidden_cmd()` stay as the builders. It lands in two kinds of commit: **moves** (a call site switches
from `.output()` to `proc::run` with `Deadline::None`: same behaviour, by construction) and
**deadlines** (a class gets a deadline: a behaviour change, named as such). Non-test `.output()` calls
with no deadline today: 84 in `ops.rs`, 41 in `read.rs`. Meanwhile the frontend gives up after 30 s
(`IPC_TIMEOUT.DEFAULT`) and the child keeps running: the classes follow `IPC_TIMEOUT` (local read,
local write, network), so the two ends agree.

**D4. A typed error that old callers cannot notice.**

```rust
#[derive(Debug)]
pub enum CmdError {
    Legacy(String),                       // serialises as a bare string: today's wire format
    Typed { kind: ErrorKind, message: String, computed: Value, missing: Vec<&'static str> },
}
impl From<String> for CmdError { /* Legacy */ }   // `?` on old helpers keeps compiling
pub enum ErrorKind { Timeout, ProgramNotFound, Auth, Network, Conflict, RefExists,
                     StaleLease, Unsupported, InvalidArgument, Refused, Git }
```

`message` is the exact English sentence returned today. `computed` holds only facts the command
read (program, exit code, host, ref, forge); `missing` names what it would need (principle 6). In
`backend-core.ts`, `tauriInvoke` and `devGet` turn a typed rejection into `BackendError extends
Error` whose `message` **and** `toString()` are that sentence, so `String(e)` (146 sites) and
`e.message` (164 sites) print what they print now. The 10 `typeof e === "string"` sites are the only
ones that can see a difference, and a command is typed together with an audit of its callers.
A command is typed when a caller needs to branch. Known sentence-matching to replace first:
`usePrPanel.ts` ("program not found", "timed out"), `useGitRepo.ts` (`reference already exists`),
`useBranchUpdatePrompt.ts` (`stale info`), `useInteractiveRebase.ts` (`CONFLICT`),
`workspace/useRepoFetchPoller.ts` (network patterns), `workspace/useTreePaneRepo.ts` (`"git show:"`).
A dev route answers `{ error: "<sentence>", errorInfo: {…} }`, so the old `error` field is unchanged.

**D5. The forge interface.** Rust: `forge::Forge` (enum: github, gitlab, bitbucket, azure, gitea),
`forge::resolve(cwd) -> Result<ForgeCtx, CmdError>` built on `detect_provider` (`git/parse.rs`) and
`detect_provider_via_cli_auth` (`ops.rs`). Commands, in `commands/forge.rs`, for what the workspace
calls: `forge_capabilities`, `forge_list_prs`, `forge_pr_detail`, `forge_pr_checks`,
`forge_pr_comments`, `forge_branch_pr`, `forge_create_pr`, `forge_merge_pr`, `forge_pr_ready`,
`forge_fork_info`, `forge_job_log_tail`. Each is a `match` over existing `*_inner` functions; the
shared types (`PullRequest`, `PullRequestDetail`, `CICheck`) are already common to the five. An
operation a forge lacks returns `Unsupported { forge, operation }`, never an empty list.
`forge_capabilities` returns facts per operation, including the two the workspace's merge depends on
and only `gh_merge_pr` has: `mergeAtHeadSha` and `keepBranch`. Frontend: one `forgeClient`
implementing `ForgeProvider` over `forge_*`; optional methods and `ForgeNotImplementedError` give way
to the capability record for the operations moved; the `isGithub` guards (seven files) become capability
reads. With no other forge turned on, the workspace behaves exactly as today. One detection step
lives in the frontend today (Gitea by configured account host, `backend.ts`): it moves into
`forge::resolve` with the account hosts passed as an argument, behaviour unchanged.

**D6. The bridge.** `src-tauri/examples/dev_backend.rs` (an `[[example]]`, never a `[[bin]]`), built
on a `pub fn` of the lib that assembles the same handler as `run()`. Loopback only, a random port and
a per-run token given to Vite by `pnpm dev:web`; same origin rule as the dev-server. One route,
`POST /invoke/<command>` with the JSON the webview would send; `GET /stream/<id>` (SSE) for `Channel`
output. The registry entry gains `bridge: true`; `commandRegistry.test.ts` then requires **exactly
one** of `route`, `bridge`, `desktopOnly`. In `backend-core.ts`, `invokeBackend(cmd, args)` picks
Tauri, bridge or the legacy route, and a bridged wrapper loses its `isTauri()` branch. OS keychain,
dialogs, notifications and the tray stay `desktopOnly`.

**D7. One owner per piece of state while two dev backends run.** A domain switches whole: terminal
sessions, permission hub, watcher and runs each live in one process. The order follows state, not
size: forges (stateless, 96 gaps), then repository reads, then writes, then worktrees and tasks, and
last terminal, hooks and runs, which share state and move together.

**D7b. The commands the other specs of 2026-12-22 add (added by the editor).** Most of the other specs written the same day say "with its dev-server route"; that is AGENTS.md's rule today and stays true for a domain until S7 switches it. Since terminal, hooks and runs move last, the commands of session-control, task-guardrails, session-attribution and task-environment get their Node route in any case. The two forge reads (`gh_pr_review_inbox`, bots-review-comments; `gh_task_prs`, sidebar-pr-ci) declare `bridge: true` and get no Node twin if S4 has landed before them. The rule after a switch: a new command in a switched domain is `bridge: true`, and its parity suite is a probe against a recorded answer (D8).

With `2026-12-22-v4-ipc-scoping-removals-design.md`: (1) `RepoDir` runs inside the bridge as in the app, since the bridge calls the real commands; with the hand-written dispatch (ii) it needs a plain constructor beside its `CommandArg` impl. (2) The bridge has no native dialog: it serves the dev variants of the five registry commands (admission without a dialog, the registry seeded by `GITWAND_DEV_OPEN_REPOS`), which exist only in the `[[example]]` binary. (3) The one list of commands that spec's D10 shares between `build.rs` and `generate_handler!` is also what D6's `pub fn` assembles. (4) S1 stays a pure move: that spec's S5 retypes `cwd` in a commit of its own right after each module's move, never in the same commit. (5) Its permission sets are generated from `map/domains.mjs`: re-file the map (D10) before its S3. (6) Its `repo-not-opened:` refusal becomes a `Typed { kind: Refused }` when S3 lands, sentence unchanged.

Other shared ground: `2026-12-22-v4-commit-identity-design.md` adds a parameter to thirteen commands of `ops.rs` (after S1, not during); `2026-12-22-v4-button-system-design.md` slice 5 restyles `SettingsPanel.vue`, which S6 cuts (one after the other; its decision 7 and D10 here both ask the maintainer to review `map/domains.mjs`); ipc-scoping-removals D13 makes the provider lookups return `null` before S5 replaces them for the workspace.

**D8. Parity after a twin is deleted.** While a domain has two backends its suites are unchanged, and
they are the net for S1, S2 and S3. When its twin goes, each suite becomes **probe against a recorded
answer**: the last output on which both sides agreed, normalised by `normalize.mjs`, stored beside the
suite. The real-repository net on Rust survives; what is lost is only the comparison nobody needs any
more. The `*.devserver.test.ts` files of a deleted module go with it.

**D9. Settings: one declaration.** `settings/schema.ts`: one table, per key its type, default,
domain, and whether it is persisted; `AppSettings`, the defaults and the migration derive from it, and
`SettingsPanel` imports the type instead of declaring `Settings`. The panel is cut into one component
per domain section (as `SettingsAccountsTab` and `SettingsMcpTab` already are), each a lazy chunk.
The AGENTS.md "keep both in sync" rule is deleted in the same commit. `launchpadScopePaths` is
reconciled first, in its own commit, since that one is a behaviour question.

**D10. The map files the workspace by domain.** New domains are a maintainer's decision (AGENTS.md).
Proposed: `tasks` (sidebar, task rows, archive, new task), `agents` (status, permissions, runs,
Actions, Bots, activity), and the existing `diff` (Files mode), `merge` (Integration), `forges` (PR
pane), `terminal` (Session). `shell` keeps `WorkspaceShell`, `WorkspaceBody`, the rail and the panes'
frames. Until this is done S8 cannot be written. The other specs of this day file their new files
where the map stands now (`shell`, `terminal`, "Worktrees & agents", `forges`); D10 re-files them once,
it does not ask each of them to wait.

**D11. How the budget goes down.** Measured at `84919083`, the 1,013 KB entry chunk was: vendor 249,
repository 186, shell 181, shared 152 (the `en` dictionary is 159 KB of source), forges 102, ai 43,
merge 31, core 30, others 40. Three steps, each measured before and after:
(a) `main.ts` imports `App.vue` lazily, as it already does the workspace; the entry keeps bootstrap,
settings, i18n and the chooser. Classic start costs one more local request.
(b) The check counts what a start parses: **entry plus the static closure of each root**, read from
`dist/.vite/manifest.json` (`imports`), one budget for the workspace start and one for the classic
start. Without (b), (a) would lower the number and nothing else.
(c) One budget per domain chunk group, from the same manifest and `fileDomain`, ratcheted at the
measured value. At 4.0, when classic is removed, the classic budget is deleted and the workspace one stops moving.

### Failure and edge cases

- Bridge binary missing or older than the Rust sources: `dev:web` says which, and falls back to the
  twin only for commands that still have a route; a bridged-only command fails with that message.
- A bridged command asks for a native dialog or the keychain: `Unsupported`, with the reason from the registry.
- A deadline kills a legitimate long operation (clone, a large push, `gc`): network and maintenance
  classes get no deadline until measured; the error is `Timeout { program, seconds }`.
- A grandchild holds a pipe after the kill: readers are dropped, not joined (`output_with_timeout`
  already documents why).
- Two forges match one remote (a Gitea host that also answers `glab`): `forge::resolve` keeps today's
  order and reports the forge it chose in `computed`.
- A recorded parity answer is wrong: recording is allowed only from a run where both sides agreed.

### By agent and by OS

Nothing here changes what Claude Code, Codex, OpenCode or Vibe do. Their Node twins (`dev-runs.mjs`,
1,592 lines, duplicating the run flags; `dev-agent-hooks.mjs`, 1,146) move last (D7) and all four
together; Codex stays refused on Windows by the same Rust check, now also under `dev:web`.
macOS and Linux: process groups. Windows: a Job Object per one-shot child, replacing `taskkill /T /F`
in `ai.rs`, whose own comment says it misses a grandchild that outlived the child; a Job Object
inside the app's own job is **to verify in a spike**. Under the bridge, Windows `dev:web` runs the same ConPTY and
Job Object code as the packaged app instead of `node-pty`. Prebuilt bridge binaries, if chosen, are per OS and architecture.

## Constraints

- A refactoring commit changes no behaviour; its message says how that was checked.
- `safe_repo_path`, argument arrays for git, no secret in arguments or logs: unchanged, and `proc`
  keeps `hidden_cmd`'s environment handling.
- The bridge is never compiled into the shipped app and never listens beyond loopback.
- New frontend code is lazy; the entry chunk only shrinks.
- No user-visible string is added by any slice except the two `dev:web` messages, which are developer output.

## Proposed slices

| | Slice | Value | Risk | Proof of no behaviour change |
| --- | --- | --- | --- | --- |
| S0 | Guards that need no refactoring: size ceiling per file as a ratchet (no listed file grows, no new file over 1,500 lines), import-edge ratchet from `importsFrom`, map re-filed (D10) | stops growth now | none | tests only |
| S1 | `ops.rs` split (D2) | 86 commands findable by domain | low | command list and registry identical; `cargo test` count identical; parity green; `git diff --color-moved` shows moves only |
| S2 | `crate::proc`, moves then deadlines (D3) | no orphan child | moves: low; deadlines: medium | moves: parity and `cargo test`; deadlines are declared behaviour changes, each with a test on a child that sleeps and a grandchild |
| S3 | `CmdError` and `BackendError`; type the six known cases (D4) | callers stop parsing sentences | low | wire format of untyped commands byte-identical (test on serialisation); messages unchanged (snapshot of the sentences) |
| S4 | Bridge spike, then forges on the bridge (D6) | 96 gaps closed; GitLab, Azure, Bitbucket, Gitea QA possible in a browser | medium (new binary) | additive: no route removed; registry test |
| S5 | `forge_*` for the workspace's operations, `forgeClient`, capabilities (D5) | workspace no longer names GitHub | medium | workspace suites unchanged; `gh_*` paths untouched; QA on GitHub identical |
| S6 | Settings schema, panel by domain (D9) | one declaration; lazy sections | medium | round-trip test: every stored settings blob of today loads to the same object |
| S7 | Switch domains to the bridge and delete their twins, in D7's order (D8) | the duplicate goes | high per domain, bounded | parity green before the switch; recorded answers after; `dev:web` QA of the domain |
| S8 | Lazy roots, start-path budgets, per-domain chunk budgets (D11) | the budget goes down, then stops | low | measured before and after; classic and workspace start QA |

**S0 as built (2026-12-30).** `map/limits.mjs`, `map/limits.json`, `src/__tests__/limits.test.ts`.
A listed file has a ceiling 50 to 149 lines above its length, so a small fix passes; the ceiling must
come down once 250 lines are free. The test modules of a Rust file are not counted, nor are the
dictionaries. Imports are listed by file (`"merge > diff": [paths]`), not counted, so the failure names
the file. Importing `shared` is free, and so are the imports of `shell`: it puts the domains together.
The workspace is filed there until decision 6, so what its files import is not guarded yet; what
imports them is.

S0 to S3 are independent of each other. S4 needs S3's transport only for typed errors. S5 needs S4
to be tested on another forge. S7 needs S1 to S3 done for the domain it deletes. S8 needs D10.

## Left to the builder

- Exact module names in S1 and where the three stray commands go (`pr_files`, `open_url`, `reveal_in_file_manager`).
- Whether `tauri::test` holds for 380 commands and for `Channel`s; if not, the macro for the table.
- The HTTP crate for the bridge (dev-dependency only; `cargo deny` must stay green).
- The ceiling values and the ratchet files' format; whether ratchets live in `map/` or beside each test.
- `ErrorKind` members beyond the six first cases: add one when a caller needs it, not before.
- The shape of `settings/schema.ts` and the order in which panel sections are cut.

## Tests

Rust: `proc` (deadline, tree kill with a grandchild, stdin input, each OS in CI), `CmdError`
serialisation (legacy is a bare string), `forge::resolve` on real temporary repositories with each
remote form, `forge_capabilities` per forge. Frontend: `BackendError` (`String(e)`, `.message`),
`invokeBackend` routing by registry entry, `forgeClient` against a fake transport, the settings
round-trip, the three guards (each with a fixture that must fail). Registry: exactly one of `route`,
`bridge`, `desktopOnly`. Parity: unchanged until S7, then recorded answers. Bundle: the start-path
closure computed on a fixture manifest.

## QA owed (dev:web, then Tauri)

`dev:web`: after S1 to S3, the workspace day on `devlint/gitwant-git-tests` (commit, pull, push,
update from target, merge, a PR pane, a run) with nothing new to see; after S4, a GitLab merge
request list and a Gitea one in the browser for the first time; after S5, Integration on GitHub
identical, and on a GitLab remote the same refusal as today worded from capabilities; after S6,
every settings section, a setting changed and kept after reload; after each S7 domain, that domain's
scenarios with the Node server stopped; after S8, both interfaces start, the classic one from a cold load.
Tauri: packaged macOS after S2 (a hung `git` is killed, with its helper) and after S8 (both starts);
Windows after S2 (Job Object, no console window) and with the bridge; Linux AppImage after S2
(`hidden_cmd`'s library-path fixes still apply).

## Decisions for the maintainer

1. **`dev:web` on the Rust backend, by domain (approach D), ending with the Node server deleted.**
   Recommended. If no: the twin stays, the 96 forge gaps stay or are written in Node, S4 and S7 are
   dropped, and S5 cannot be tested in a browser on any forge but GitHub.
2. **Frontend contributors with no Rust toolchain.** Recommended: CI publishes the bridge binary per
   commit of `v4` and `pnpm dev:web` downloads it with a checksum when `cargo` is absent. Other
   answers: require Rust for `dev:web` (simplest, raises the entry cost the roadmap names), or keep a
   frozen Node server for them (keeps the duplicate this removes). Downloading a binary is a
   supply-chain choice, so it is yours.
3. **Forge interface: additive dispatch for the workspace's operations (approach 3), not the
   roadmap's one-shot replacement.** If you prefer the roadmap's wording, S5 becomes a rewrite of 161
   commands with no parity on 96 of them, and should wait for S4 on every forge.
4. **Existing commands are not renamed.** The roadmap says "one naming rule"; I apply it to modules
   and new commands. If names must be unified too, it is a separate mechanical slice after S7 (one
   place per name instead of four).
5. **Deadlines on git calls that have none today** (S2's second half) are behaviour changes: which
   classes, and how long. Recommended: local reads 30 s, local writes 120 s, network and maintenance
   none until measured. If no: `proc` still lands, with no deadline anywhere new.
6. **New map domains `tasks` and `agents`, and the workspace re-filed** (D10). If no: the import
   guard and the per-domain budgets apply to classic code only, which is the code being removed.
7. **`launchpadScopePaths`**: is its absence from the settings panel intended? It decides what the
   single declaration says.
8. **Classic start pays one more chunk** (D11a) so that the workspace start stops loading the classic
   shell. If no: the main budget can only stop growing; it cannot go down before classic is removed.
