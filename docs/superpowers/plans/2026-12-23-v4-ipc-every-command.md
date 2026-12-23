# v4 opened-repository check on every command (IPC scoping, S5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every command that takes a folder refuses one the user never opened, forge reads included, and a new command cannot forget it.

**Architecture:** 237 commands still take `cwd: String`; each becomes `cwd: RepoDir`, so the check runs before the body and the compiler finds every use. The dev-server gets one gate at the top of `handleRequest` instead of a check per route. Two guards come first, with a list of what is left (`PENDING`) that each task shortens to nothing. The interface learns to live with refusals before any new one exists.

**Tech Stack:** Rust / Tauri 2.12.5, Vue 3, TypeScript, Node dev-server, vitest, parity probe.

**Spec:** `docs/superpowers/specs/2026-12-22-v4-ipc-scoping-removals-design.md` (S5; the maintainer's decision of 2026-12-23: all of them before 4.0). Follows `docs/superpowers/plans/2026-12-22-v4-ipc-repo-registry.md`. The MCP question and the quit question are independent of this: `docs/superpowers/plans/2026-12-23-v4-native-questions.md`. S3 (app manifest) comes after both, since it freezes the command list.

**Start from** the head of `v4`, not `341dc0ea`, where the counts below were taken: `f7950398` already refuses another site's page on every dev route and checks `git_path`.

## Global Constraints

- Refusal string, identical in Rust and dev-server: `repo-not-opened: <canonical path>`. A folder that is gone keeps `cwd does not resolve: …`.
- No command registers a path without a native answer. No git process in a folder before it is admitted.
- `safe_repo_path` stays the only validator inside a root. Git arguments are arrays.
- Store: `{data_local_dir}/gitwand/opened-repos.json`. **Tests and the parity probe never read or write the user's file.**
- A command's body never calls another `#[tauri::command]`; shared code is an inner function that takes `&str`.
- No new dependency. New frontend code is lazy where it can be. Budgets may be raised to the measured value and reported.
- Main strings in the 5 main locale files, workspace strings in the 5 workspace dictionaries. `docs/v4/` is not regenerated.
- Real temporary git repositories in tests. `cargo fmt` before each Rust commit.

## Rulings

- **The type, not a filter around `invoke_handler`.** A central filter would check `cwd` but leave each body the unresolved spelling it was sent, and would run on the main thread. `RepoDir` gives the canonical folder, and the compiler lists what is left to change.
- **In the dev-server, a gate, not 145 checks.** Its routes read `cwd` in two ways (query, JSON body) and through helpers. The gate checks both before any route runs. A route is refused by default; exceptions are named.
- **`as_str()` in every body.** `given()` only where the path goes back to the frontend as a key. Canonicalising is not new work for locked commands: `repo_lock.rs` already does it.
- **No cache of the answer.** Measured on macOS (debug build, median of 2,000 calls): 39 µs for a root with 1 entry, 48 µs with 25; 58 and 73 µs for a sub-folder; about 0.96 ms for a linked worktree in both cases; 31 and 50 µs for a refusal. Starting any git process on the same machine: 47 ms. `git_status` will pay 0.1 to 2 %, as `git_diff` and `git_log` already do. The file watcher is checked once, when it starts. A cache would delay Forget and reopen the window in which a link is swapped. Only two frequent commands start no process, `git_repo_state` (every 3 s) and `git_refs_fingerprint`; 1 ms is fine there too. Windows and network disks are not measured: Task 9.
- **A remote is a name `git remote` lists.** One helper for the five commands that take one. Git's own configuration may hold a URL there (`gh pr checkout` of a fork writes one in `branch.<b>.pushRemote`); the interface then skips that fetch (answer 1).
- **What needs no change**, checked in the code: a clone or a fork is registered before its first command; there is no `git init` command; a submodule, a sub-folder and a linked worktree of an opened repository are admitted by `admit`; `useRepoGate.enter` waits for the check before it loads a repository; the workspace home and launchpad lists already leave out blocked folders.
- **`path_exists` keeps throwing on a refusal**; its two callers must stop reading that as "the folder is gone".

## Review Focus

- One closed repository among ten in the launchpad: nine load, the tenth shows its error and is never asked of GitHub by default (Task 2).
- A repository forgotten while its tab polls every 3 s: one look at the folders, not one per tick, and no lost scope (Task 2).
- A hook in a repository never opened (`pre-commit`, `post-checkout`, `pre-push`): it does not run from any commit, checkout, push or forge checkout (Tasks 3, 4, 5).
- The home directory is a registered dotfiles repository: the diff of an untracked `~/.ssh/config` is refused (Task 6).
- A route added to the dev-server that takes a folder under a name other than `cwd`: a test names it (Task 1).

## File Structure

| File | Role |
|---|---|
| `src-tauri/src/ipc_guard_tests.rs` (new, test only) | scans the commands: no plain folder outside two lists |
| `devRepoGate.mjs` (new) | the dev-server's gate: `PENDING_ROUTES`, `EXEMPT_ROUTES`, body read once |
| `src/utils/__tests__/repoGate.test.ts` (new) | the two sides' lists agree |
| `tests/parity/repo-gate.test.mjs` (new) | behaviour: every route and every probed command refuses |
| `src/composables/forge/useForge.ts`, `utils/repoRefusal.ts`, `composables/useRepoAdmission.ts` | refusals reach the right place, once |

(Paths under `apps/desktop/`.)

---

### Task 1: The guards, with the list of what is left

**Files:** Create `src-tauri/src/ipc_guard_tests.rs`, `devRepoGate.mjs`, `src/utils/__tests__/repoGate.test.ts`, `tests/parity/repo-gate.test.mjs`; modify `src-tauri/src/lib.rs` (`#[cfg(test)] mod`), `dev-server.mjs` (`readBody`, `handleRequest`), `map/domains.mjs`.

**Interfaces — Produces:**
```rust
const PENDING: &[&str];            // 237 names; Tasks 3 to 7 remove theirs
const EXEMPT: &[(&str, &str)];     // command.param, reason
```
```js
export const PENDING_ROUTES;       // Set of the dev routes of PENDING, 143
export const EXEMPT_ROUTES;        // Map route -> reason
export function createRepoGate({ registry, readBody }); // async (req, res, url) => true when it answered
```
`EXEMPT` holds, one reason each: `gh_my_prs.repos` / `.task_repos` and `workspace_*_all.repos` (checked per row); `repo_open_dialog.start_dir`, `repo_pick_parent_dialog.start_dir` (where a native picker starts); `repo_admit_listed.paths` / `.dir`, `repo_admission_check.paths`, `repo_registry_forget.path` (the registry itself); `git_clone.dest`, `gh_fork.parent_dir` (a parent picked natively); `set_git_config.git_path` (checked on its own); the `mcp_*` file lists (known files only).

- [ ] **Step 1: failing tests, Rust.** The scan reads the names in `generate_handler!` and each command's signature from the sources, comments and strings removed. It fails for: a command with `cwd: String` that is not in `PENDING`; a name in `PENDING` whose command already takes `RepoDir` or no longer exists; a parameter of type `String`, `Option<String>` or `Vec<String>` whose name contains `cwd`, `dir`, `folder`, `repo`, `root`, `dest` or is `path(s)` in a command without `RepoDir`, unless in `EXEMPT`; a stale `EXEMPT` entry; a non-`async` command that takes a `RepoDir` (the check would run on the main thread). It must find at least 380 commands, so that a scan that stops matching fails. The scanner itself is tested on small sources: a parameter list on several lines, a generic type, `mut cwd`, a commented-out command.
- [ ] **Step 2: failing tests, dev-server.** `repoGate.test.ts`: `PENDING_ROUTES` is exactly the routes `commandRegistry.ts` gives for `PENDING`; every `searchParams.get("…")` of a folder-like name other than `cwd` belongs to an `EXEMPT_ROUTES` entry. `repo-gate.test.mjs`: for each route `findDevServerRoutes` returns, neither pending nor exempt, a GET with `cwd` in the query and a POST with `cwd` in the body both answer 400 with the fixed string for a closed folder. An event-stream route answers 200 and the error as their first message.
- [ ] **Step 3:** both fail (`cargo test --lib ipc_guard`, `pnpm vitest run repoGate`, `pnpm test:parity repo-gate`).
- [ ] **Step 4: implement.** The gate runs after `rejectCrossOrigin`. `readBody` keeps its parsed answer per request, since the stream can be read once and 145 calls read it after the gate. The gate replaces `cwd` by the canonical folder in `url` and in the body. Existing per-route checks stay: they resolve files too. The routes with no command of their own (`gh-pr-conflict-preview`, `gh-pr-file-history`, `gh-pr-hotspots`, `gh-pr-submit-review`, `git-fetch-stream`, `git-file-count`) are gated now.
- [ ] **Step 5:** those tests and the whole parity suite pass. Commit `test(security): no command may take a folder without the check`.

### Task 2: The interface survives a refusal

Before any new refusal exists, so that no commit in between breaks a screen.

**Files:** Modify `src/composables/forge/useForge.ts`, `useLaunchpadPrs.ts`, `useLaunchpadIssues.ts`, `useRepoAdmission.ts`, `useWorkspaceScope.ts`, `useTreeScopeRoot.ts`, `usePrPanel.ts`, `useRepoFetchPoller.ts`, `src/components/DashboardView.vue`, `PrCreateView.vue`, `src/workspace/useTaskStats.ts`, `usePrStanding.ts`, `src/utils/backend.ts` (`gitRemoteInfo`, `readGitwandrc`), `App.vue`; tests beside them.

**Interfaces — Consumes:** `repoNotOpenedPath`, `RepoNotOpenedError`, `useRepoAdmission().blockOf`. **Produces:** `useForge(cwd)` / `forgeForRepo(cwd)` reject on a refusal and only on a refusal.

- [ ] **Step 1: failing tests:**
  - `useForge` rejects with the refusal and still gives GitHub for any other failure. Today it catches everything, so a refused repository is silently taken for a GitHub one.
  - Launchpad PRs and issues: with one refused repository of three, two load, and the third gives a row with its error and `forge` unset; `needsConnection` does not name GitHub for it.
  - In dev, `gitRemoteInfo` and `readGitwandrc` let a refusal through and still swallow the rest.
  - `useRepoAdmission`: ten refusals in one second cause one look at the known folders, and a refusal after that look causes another. Today each refused call looks at up to 25 folders again.
  - `loadScope` and `onRootError`: a refusal, or `cwd does not resolve`, leaves the saved scope in storage; `false` still clears it.
  - For a blocked folder, no call at all from: the 3 s `git_repo_state` interval and the stash watchers of `App.vue`, `usePrPanel`'s 5 min poll and its return-to-window refresh, `useTaskStats`, `usePrStanding`, `useRepoFetchPoller`. They start again once it is opened.
  - `PrCreateView` and `DashboardView` show no unhandled rejection.
- [ ] **Step 2:** they fail. **Step 3: implement.** In the launchpads the provider is resolved inside the per-repository `try`. Pollers read the folder already used by the classic watcher (`liveFolder`), or `blockOf` in the workspace; no new state.
- [ ] **Step 4:** the touched tests, `vue-tsc` and the bundle check pass. Commit `fix(security): one refused folder no longer stops or repeats the others`.

### Task 3: Local writes (36 commands)

**Files:** Modify `src-tauri/src/commands/ops.rs`, `bisect.rs`, `stack.rs`, `tracked_ignored.rs`, `ops_fast_forward_tests.rs`, `src-tauri/src/lib.rs` (parity wrappers), `ipc_guard_tests.rs`, `devRepoGate.mjs`, `tests/parity/repo-gate.test.mjs`.

**Commands:** `git_stage`, `git_unstage`, `git_stage_patch`, `git_unstage_patch`, `git_discard`, `git_commit`, `git_amend_commit`, `git_split_commit`, `git_commit_submodule_changes`, `git_merge`, `git_operation_action`, `resolve_tree_conflict`, `git_rebase_onto`, `git_cherry_pick`, `git_checkout_commit`, `git_reset_to_commit`, `git_revert_commit`, `git_create_branch`, `git_switch_branch`, `git_delete_branch`, `git_rename_branch`, `git_create_tag`, `git_delete_tag`, `git_stash`, `git_stash_pop`, `git_stash_apply`, `git_stash_drop`, `git_stash_clear`, `git_bisect_start`, `git_bisect_mark`, `git_bisect_reset`, `git_untrack_paths`, `stack_set_parent`, `stack_unset`, `stack_delete_merged_parent`, `git_restack`.

**Interfaces — Consumes:** `RepoDir` (`as_str`, `given`, `file`), `RepoDir::parse` in the wrappers, `RepoDir::opened_for_test` in Rust tests.

**The conversion, the same in Tasks 3 to 7:** `cwd: String` becomes `cwd: RepoDir`; uses become `cwd.as_str()`; the wrapper parses first; the names leave `PENDING` and `PENDING_ROUTES`. Nothing else changes in a body in the same commit.

- [ ] **Step 1: failing tests.** In `repo-gate.test.mjs`, a table of command → smallest valid arguments, one row per probed command. On a closed repository with a dirty tree, a stash, a branch, a tag and executable `pre-commit`, `commit-msg`, `post-checkout` and `post-merge` hooks that each create a file: every row gives the fixed string, no hook file appears, and `git status`, `for-each-ref`, `stash list` and `HEAD` are unchanged. A row per command is required: the test fails if a converted command that the probe knows is missing.
- [ ] **Step 2:** they fail. **Step 3: implement.** `git_commit_submodule_changes` joins `cwd` and a submodule path: check that it goes through `safe_repo_path`, as `git_submodule_update_one` does.
- [ ] **Step 4:** on an opened repository, the existing suites of these commands pass unchanged; add one row each for a linked worktree and a submodule (`git_commit`, `git_switch_branch`). `cargo test`, `pnpm test:parity`. Commit `feat(security): commits, branches and stashes only in opened repositories`.

### Task 4: Push, pull, fetch, submodules; remotes by name (10 commands)

**Files:** Modify `commands/ops.rs`, `git/parse.rs` (`check_remote`), `lib.rs`, `dev-git-exec.mjs`, `dev-server.mjs`, `ipc_guard_tests.rs`, `devRepoGate.mjs`; frontend `useBranchUpdatePrompt.ts`, `workspace/useTaskUpdate.ts`, `workspace/useIntegrationActions.ts`, `workspace/useRepoFetchPoller.ts`; parity tests.

**Commands:** `git_push`, `git_push_branch`, `git_pull`, `git_fast_forward_to_upstream`, `git_fetch`, `git_submodule_check_updates`, `git_submodule_init`, `git_submodule_update`, `git_submodule_update_one`, `git_submodule_add`.

**Interfaces — Produces:** `fn listed_remote(cwd: &str, name: &str) -> Result<(), String>` in `ops.rs` over the existing `remote_names`; error `not a remote of this repository: <name>`, the same in the dev-server. Used by `git_fetch`, `git_delete_remote_branch`, `git_push_tags`, `git_unpushed_tags`, `git_delete_remote_tag`. `git_exec push` already does this; its own message stays.

- [ ] **Step 1: failing tests.** Closed repository: the refusal for all ten, `pre-push` not run, nothing received by a bare remote, no `.git/modules`. Remote: a URL, a path to another repository, `ext::…`, `--upload-pack=…`, `""` and a name not listed are refused by the five commands with no process but `git remote`; `.` is refused too (a stacked branch's local upstream is no remote); `origin` and `team/fork` work when listed. The two update-check `git fetch` calls of submodules still run. Frontend: with a `pushRemote` that is a URL, `useBranchUpdatePrompt`, `useTaskUpdate` and `useIntegrationActions` do not call `gitFetch`, and each gives its existing "could not check" outcome, not a crash and not "up to date"; a push from Integration stops with its `push-remote` reason.
- [ ] **Step 2:** they fail. **Step 3: implement.** `git_submodule_add` keeps taking a URL: that is its purpose. Fetching with no `remote` is unchanged.
- [ ] **Step 4:** tests pass on both sides. Commit `feat(security): network git commands only in opened repositories and to listed remotes`.

### Task 5: Forge writes and checkouts (61 commands)

They act with the user's account, and a checkout runs hooks and rewrites the working tree.

**Files:** Modify `commands/gh.rs` (17), `gh_issues.rs` (1), `gitlab.rs` (15), `gitea.rs` (8), `azure.rs` (11), `bitbucket.rs` (9), `server_ref_tests.rs`, `lib.rs`, `ipc_guard_tests.rs`, `devRepoGate.mjs`, `tests/parity/repo-gate.test.mjs`.

**Commands:** every forge command that creates, edits, merges, checks out, approves, comments, reacts or requests:
- gh: `gh_create_pr`, `gh_checkout_pr`, `gh_merge_pr`, `gh_enable_auto_merge`, `gh_disable_auto_merge`, `gh_pr_ready`, `gh_pr_edit`, `gh_pr_set_base`, `gh_request_reviewers`, `gh_dismiss_review`, `gh_pr_create_comment`, `gh_pr_update_comment`, `gh_pr_delete_comment`, `gh_add_reaction`, `gh_delete_reaction`, `gh_issue_add_comment`, `gh_issue_set_state`, `gh_create_issue`
- GitLab: `gl_create_mr`, `gl_checkout_mr`, `gl_merge_mr`, `gl_enable_auto_merge`, `gl_disable_auto_merge`, `gl_convert_draft_to_ready`, `gl_mr_edit`, `gl_request_reviewers`, `gl_approve_mr`, `gl_mr_create_discussion`, `gl_mr_create_note`, `gl_mr_update_note`, `gl_mr_delete_note`, `gl_add_reaction`, `gl_delete_reaction`
- Gitea: `gitea_create_pr`, `gitea_checkout_pr`, `gitea_merge_pr`, `gitea_convert_draft_to_ready`, `gitea_pr_edit`, `gitea_create_comment`, `gitea_update_comment`, `gitea_delete_comment`
- Azure: `az_create_pr`, `az_checkout_pr`, `az_merge_pr`, `az_enable_auto_merge`, `az_disable_auto_merge`, `az_pr_ready`, `az_pr_edit`, `az_pr_create_comment`, `az_submit_review`, `az_add_like`, `az_delete_like`
- Bitbucket: `bb_create_pr`, `bb_checkout_pr`, `bb_merge_pr`, `bb_convert_draft_to_ready`, `bb_pr_edit`, `bb_approve_pr`, `bb_create_comment`, `bb_update_comment`, `bb_delete_comment`

- [ ] **Step 1: failing tests.** The table grows by the ones the probe can call. They run with a `PATH` whose `gh`, `glab`, `az` and `curl` only create a file: on a closed repository that file never appears. The others are covered by the Rust scan and the type; say how many in the commit body. No test reads a real account or the keychain.
- [ ] **Step 2:** they fail. **Step 3: implement,** the plain conversion. The 5 `*_checkout_*` commands get a Rust test on an opened repository that the branch is still checked out.
- [ ] **Step 4:** pass. Two commits: `feat(security): GitHub writes only in opened repositories`, then `feat(security): GitLab, Gitea, Azure and Bitbucket writes only in opened repositories`.

### Task 6: Reads of a repository's contents (51 commands, one of them removed)

**Files:** Modify `commands/read.rs` (17), `ops.rs` (21), `task_changes.rs` (3), `combined.rs` (2), `bisect.rs`, `stack.rs` (2), `secrets.rs`, `tracked_ignored.rs`, `workspace.rs` (`path_exists`), `worktree_trust.rs`, `files.rs`, `lib.rs`, the two lists, `src/utils/backend.ts` and `commandRegistry.ts` (`list_repo_tree`), `dev-server.mjs`, parity tests.

**Commands:** the 17 of `read.rs`; in `ops.rs` `get_conflicted_files`, `get_tree_conflicts`, `reconstruct_conflict`, `git_conflict_check`, `git_branches`, `git_list_tags`, `git_merge_base`, `git_stash_list`, `git_stash_show`, `git_submodule_list`, `git_submodule_branches`, `git_remote_info`, `git_get_user`, `git_autocomplete`, `git_shortlog`, `git_author_line_stats`, `git_branch_top_authors`, `agent_session_list`, `detect_monorepo`, `read_gitwandrc`, `pr_files`; `task_changes`, `task_file_diff`, `git_ahead_behind`, `git_combined_diff`, `git_file_lineage`, `git_bisect_status`, `stack_status`, `stack_restack_plan`, `scan_secrets`, `git_tracked_ignored`, `path_exists`, `worktree_hooks_trust`. `list_repo_tree` is removed with its wrapper and route (spec D14: no caller).

- [ ] **Step 1: failing tests.** The table: refusal for each. On an opened home-level repository, `git_file_diff`, `task_file_diff`, `detect_monorepo` and `read_gitwandrc` show nothing of an untracked file and give the tracked-only error where they are asked for one by name; a tracked file still works. Opened through a symlinked spelling (`/tmp/x` on macOS): `agent_session_list` and `git_submodule_list` return paths the frontend matches as before, and `get_conflicted_files` answers the same on both sides.
- [ ] **Step 2:** they fail. **Step 3: implement.** The four commands that read working files by themselves use `cwd.file(rel)`. The rest is the plain conversion. `git_conflict_check` keeps its revision check after the folder's.
- [ ] **Step 4:** pass, with `list-repo-tree` gone from the parity tests. Commits: `refactor: remove list_repo_tree, which nothing calls`, then `feat(security): repository contents only from opened repositories`.

### Task 7: Forge reads (79 commands); the list is empty

**Files:** Modify `gh.rs` (21), `gh_issues.rs` (6), `gitlab.rs` (16), `gitea.rs` (12), `azure.rs` (11), `bitbucket.rs` (13), `lib.rs`, `ipc_guard_tests.rs`, `devRepoGate.mjs`, `src/utils/backend-gitlab.ts` and `commandRegistry.ts` (`detect_glab`), parity tests.

**Commands:** whatever `PENDING` still holds. `detect_glab` has no caller and is removed rather than converted. `bb_pr_annotations` is the only synchronous command of the 237: it becomes `async` with `spawn_blocking`.

- [ ] **Step 1: failing tests.** `PENDING` and `PENDING_ROUTES` are deleted, and the guards fail with the names left. The table grows as in Task 5. `az_pr_diff`, `az_pr_files`, `bb_pr_diff` and `bb_pr_files` start a `git fetch origin`: not on a closed repository.
- [ ] **Step 2:** they fail. **Step 3: implement,** the plain conversion. `gh_my_prs` and `gh_current_user` stay as they are.
- [ ] **Step 4:** pass. Two commits: GitHub, then the others with the empty list: `feat(security): every command that takes a folder checks it`.

### Task 8: Remove the panel nobody can open

`WorkspacePanel.vue` (718 lines) is mounted nowhere; `map/domains.mjs` already says `fate: "remove"`.

**Files:** Delete `src/components/WorkspacePanel.vue`, `src/composables/workspaceAdmission.ts` and their tests; modify `commands/workspace.rs`, `commands/repo_registry.rs`, `repo_registry.rs`, `devRepoRegistry.mjs`, `dev-server.mjs`, `lib.rs`, `src/utils/backend.ts`, `commandRegistry.ts`, `map/domains.mjs`, the 5 main locales, `folderFields.test.ts`, `pickFolder.test.ts`, `refusalTransport.test.ts`, `repo-registry.test.mjs`.

**Goes:** `workspace_status_all`, `workspace_fetch_all`, `workspace_pull_all`, `workspace_issues_all` (no caller either), `workspace_write`; the `workspace-file` reason of `repo_admit_listed` with its native question; the `workspace-dir` purpose of the picker. **Stays:** `workspace_read` (an older scope is still read from the file), `workspace_wip_all`, `workspace_prs_all` (launchpad), and the reading of `workspace-dir` entries already in a user's store: they are kept on disk and ignored.

- [ ] **Step 1: failing tests:** none of these names is left in `generate_handler!`, the registry or the routes; a store that holds a `workspace-dir` entry loads, keeps it on the next save and admits nothing through it; `workspace_read` accepts an opened repository only; no locale key is left unused.
- [ ] **Step 2:** they fail. **Step 3: remove.** **Step 4:** the whole app suite, `cargo test`, `appMap.test.ts` and parity pass. Commit `refactor: remove the workspace panel and its commands`.

### Task 9: Documentation, whole checks, QA

**Files:** `AGENTS.md`, `ROADMAP.md`, `CHANGELOG.md` (Unreleased), the spec's status line, the bundle budgets if needed.

- [ ] **Step 1:** AGENTS.md: a command that takes a folder takes a `RepoDir`; the two guards and what an `EXEMPT` reason must say; a dev route needs no check of its own unless it reads a file. ROADMAP: S5 done, S3 next, the `forgeForRepo` note corrected. The accepted limits stay written (terminal in an opened folder; `git add` then a read in a home-level repository).
- [ ] **Step 2:** run each alone: `cargo test`, `pnpm -r run build`, the app suite, `pnpm test:parity`, core, CLI and MCP suites. Expected: green, except the 2 known keychain failures of `auto-merge-refusal`.
- [ ] **Step 3: dev:web QA,** both interfaces: status, commit, branch, stash, push to a bare remote, conflict, bisect, a stack; a pull request list and a checkout on the QA repository; the launchpad with one forgotten repository; Forget while its tab is open, with the network panel showing no repeated refusal; a linked worktree outside, a submodule opened in a tab, a scope on a sub-folder; restart the dev-server under an open page.
- [ ] **Step 4:** commit `docs(security): every command checks its folder`. **Owed in the packaged app:** the same path on macOS; Windows with a mapped drive and a `\\server` folder; a repository opened as `/tmp/x`; a repository on an unplugged disk; a large repository with 20 linked worktrees, watched for slowness; one real account per forge that is available.

---

## Size of each task

| Task | Size | Why |
|---|---|---|
| 1 Guards | large | two scanners, the gate, a body read once for 145 calls |
| 2 Interface | large | about 13 files, each with its own behaviour |
| 3 Local writes | medium | plain conversion, 36; the hook tests are the work |
| 4 Network and remotes | medium | 10 commands, one real rule, four callers |
| 5 Forge writes | medium | 61, plain; two commits |
| 6 Content reads | medium | 51, four of them not plain |
| 7 Forge reads | medium | 79, plain; two commits |
| 8 Dead panel | medium | deletion across many files |
| 9 Docs and QA | medium | |

Tasks 1 and 2 come first; 3 to 7 follow in this order (risk) and touch the same lists, so one at a time. Task 8 is independent.

## The maintainer's answers (2026-12-23)

1. A push remote written as a URL is no longer fetched, and the interface says it could not check.
2. `WorkspacePanel.vue`, its five commands and its native question are removed (Task 8 runs).
3. `list_repo_tree` and `detect_glab` are removed here.

## Left by the review of the first part

To do in Task 1, one test each:

- `repo_open` answers `admitted` for a folder whose root was just registered without error, without a second look: a slow one could come back as "did not answer" although it is open.
- `set_git_config` does not hold the lock `git_binary()` takes while it checks the program: one that never answers stalled every git command for 6 s.

An executable named `git` that prints a git version still passes; once no command writes in a repository that was not opened, a page can no longer plant one there.
