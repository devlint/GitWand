# v4 opened-repository registry (IPC scoping, S2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the backend acts only in folders the user gave it through a native window, for every command that reads or writes raw files, starts a process, or deletes or rewrites a working tree.

**Architecture:** a registry owned by Rust (`repo_registry.rs`) is written only by native dialogs. A typed command argument, `RepoDir`, runs `admit()` before a command's body. The dev-server mirrors the registry and the refusal string; the frontend asks for a folder's state and offers Open.

**Tech Stack:** Rust / Tauri 2.12.5, `tauri-plugin-dialog` 2.7.1, Vue 3, TypeScript, Node dev-server, vitest, parity probe.

**Spec:** `docs/superpowers/specs/2026-12-22-v4-ipc-scoping-removals-design.md` (D1–D9; decisions 1–4 taken 2026-12-22). S1 (removals) and S3 (app manifest, D10–D11) have plans of their own; S3 comes after this one, since it freezes the command list.

## Global Constraints

- Refusal string, identical in Rust and dev-server: `repo-not-opened: <canonical path>`.
- No command registers a path without a native answer. No seeding from `localStorage`. No git process in a folder before it is admitted.
- `safe_repo_path` stays the only validator inside a root. Git arguments are arrays.
- Store: `{data_local_dir}/gitwand/opened-repos.json`, written atomically. **Tests and the parity probe never read or write the user's file.**
- No new dependency. New frontend code is lazy, except the `pickFolder` swap and the classic tab's refusal. Budgets may be raised to the measured value and reported.
- Main strings in the 5 main locale files, workspace strings in the 5 workspace dictionaries, native dialog texts in Rust in 5 languages (`en`, `fr`, `es`, `pt-BR`, `zh-CN`).
- Every new command: `backend.ts` wrapper, `commandRegistry.ts`, `map/domains.mjs` (domain `repository`), dev route behind `rejectCrossOrigin`. `docs/v4/` is not regenerated.
- Real temporary git repositories in tests. `cargo fmt` before each Rust commit.

## Rulings on what the spec leaves open

- **Broad roots do not cover nested repositories.** Under a `broad` root, a folder is `Inside` only when its nearest `.git` is that root's own. Otherwise opening `$HOME` would admit every repository below it, without the tracked-files limit.
- **`repo_admission_check`** is added. In v4.0 most git commands do not refuse yet, so the interface cannot wait for an error to know a folder is not opened.
- **`repo_open_dialog` takes a `purpose`**: `repo`, `workspace-dir`, or `scope` (registers nothing: `ScopePicker` picks a sub-folder of an open repository).
- **`workspace_read` accepts an admitted repository too**: `useWorkspaceScope.ts` reads a repository's own file. `workspace_write` accepts both as well.
- **A picked folder without a `.git`** is returned with `registered: false`; the app keeps its present "not a repository" behaviour.
- **A path that no longer exists** keeps today's `cwd does not resolve: …` error, not a refusal: a deleted worktree was not "never opened".
- **`RepoDir` holds two spellings.** `as_str()` is the canonical one, without Windows' `\\?\` prefix (git and `cmd.exe` reject it as a working directory). `given()` is what the webview sent; only commands that store the path for the frontend to match later use it.

## Review Focus

- The home directory is a registered dotfiles repository and `~/Projects/x` was never opened: `x` is refused, and `~/.ssh/config` is refused even through a tracked symlink (Tasks 1, 2).
- The first 4.0 launch with a tab whose folder is unplugged or deleted: the others are listed and admitted, that tab stays and says it is missing (Tasks 3, 6).
- A repository opened through a symlinked spelling (`/tmp/x` on macOS): terminal, runs and watcher events still match their task (Task 5).
- A path holding a newline or a bidirectional control character: the native dialog cannot be made to show another path; the path is refused (Task 3).
- The registry file cannot be written (read-only folder, full disk): the repository opens for the session and the user is told (Tasks 1, 3).

## File Structure

| File | Role |
|---|---|
| `src-tauri/src/repo_registry.rs` (new) | store, `admit`, `RepoDir`, tracked-only rule |
| `src-tauri/src/commands/repo_registry.rs` (new) | the six commands, native dialogs and their texts |
| `apps/desktop/devRepoRegistry.mjs` (new) | the dev-server's twin: registry, `admit`, refusal |
| `src/utils/repoRefusal.ts` (new) | parses the refusal |
| `src/composables/useRepoAdmission.ts` (new) | states per path, migration call, `reopen(path)` |
| `src/components/RepoNotOpened.vue` (new) | classic tab state |
| `src/workspace/RepoNotOpenedRow.vue` (new) | workspace repository group state |
| `src/components/OpenedReposList.vue` (new, lazy) | Settings list with Forget |

(Paths under `apps/desktop/`.)

---

### Task 1: Registry and admission

**Files:** Create `src-tauri/src/repo_registry.rs`; modify `src-tauri/src/lib.rs` (module; `init_store` in `setup`). Tests inline.

**Interfaces — Produces:**
```rust
#[serde(rename_all = "kebab-case")] pub enum Kind { Repo, WorkspaceDir }
#[serde(rename_all = "kebab-case")] pub enum Via { Dialog, Clone, Migration, WorkspaceFile }
#[serde(rename_all = "camelCase")]
pub struct OpenedRepo { pub path: String, pub kind: Kind, pub broad: bool, pub via: Via, pub added_at: u64 }
pub enum Admission { Root(OpenedRepo), Inside(OpenedRepo), LinkedWorktree(OpenedRepo) }
pub enum AdmitError { Missing(String), NotOpened(PathBuf) } // Display gives the two fixed strings
pub fn init_store(path: PathBuf);                // app only; without it the registry is memory-only
pub fn admit(dir: &Path) -> Result<Admission, AdmitError>;
pub fn repo_root_of(dir: &Path) -> Option<PathBuf>; // main root by file reads only; bare: the directory itself
pub fn is_broad(root: &Path, home: Option<&Path>) -> bool;
pub fn register(path: &Path, kind: Kind, via: Via) -> Result<Saved, String>;
pub enum Saved { Persisted, SessionOnly(String) }
pub fn forget(path: &str) -> bool;
pub fn list() -> Vec<OpenedRepo>;
pub fn migrated() -> bool;  pub fn set_migrated();
pub fn plain_path(p: &Path) -> String;           // canonical without `\\?\`; reuse the tree's helper if there is one
```
File shape: `{ "migrated": bool, "repos": [OpenedRepo] }`. Paths compare through `worktree::record::record_key` on canonical forms.

- [ ] **Step 1: failing tests**, real repositories, on an internal `Registry` value (the global wraps one): `root_is_admitted`, `subfolder_and_submodule_are_inside`, `linked_worktree_outside_is_admitted`, `forged_git_file_is_refused` (a folder whose `.git` names a registered repository's gitdir, without the back pointer: `NotOpened`), `linked_worktree_of_unregistered_repo_is_refused`, `symlinked_dir_is_admitted`, `missing_path_is_missing`, `bare_repository_is_its_own_root`, `sibling_with_same_prefix_is_refused` (`/r/app` registered, `/r/app-2` refused), `broad_root_does_not_admit_nested_repo`, `nested_repo_under_broad_root_is_admitted_once_registered`, `is_broad` for home, its ancestor, `/` and `~/Projects/x` (false), `corrupt_file_is_kept_aside` (registry empty, `.corrupt` holds the bytes), `write_failure_keeps_the_grant` (`SessionOnly`), `file_changed_by_another_process_is_reread_before_refusing` (mtime), `no_store_means_no_file`.
- [ ] **Step 2:** `cargo test --lib repo_registry` fails to compile.
- [ ] **Step 3: implement.** `admit` follows spec D4, with the broad ruling above. A worktree's `gitdir:` and `commondir` may be relative; resolve each against its own file's folder. `init_store` is called only from `run()`.
- [ ] **Step 4:** the same command passes; `cargo clippy` adds no warning.
- [ ] **Step 5:** commit `feat(security): registry of opened repositories`.

### Task 2: `RepoDir` and the tracked-only rule

**Files:** Modify `src-tauri/src/repo_registry.rs`.

**Interfaces — Consumes:** `admit`, `plain_path`. **Produces:**
```rust
pub struct RepoDir { /* canonical, given, admission */ }   // not Deserialize
impl RepoDir {
  pub fn parse(given: &str) -> Result<Self, String>;        // also used by the parity wrappers
  pub fn as_str(&self) -> &str;  pub fn given(&self) -> &str;
  pub fn file(&self, rel: &str) -> Result<PathBuf, String>; // safe_repo_path, then the tracked-only rule
}
impl<'de, R: Runtime> CommandArg<'de, R> for RepoDir { /* String, then parse */ }
pub struct RepoOrWorkspaceDir(/* PathBuf */);               // admitted repository, or a workspace-dir entry
```
Error for an untracked file under a broad root: `not tracked by git in this home-level repository: <rel>`.

- [ ] **Step 1: spike.** Write the `CommandArg` impl and `cargo check`. If it is refused, use the spec's fallback (a `Deserialize` impl calling `parse`) and record it in the commit body.
- [ ] **Step 2: failing tests:** `parse_refuses_with_the_fixed_string` (exact text with the canonical path), `parse_missing_keeps_todays_message` (starts with `cwd does not resolve:`), `command_body_does_not_run_when_refused` (through `tauri::test` and a real `invoke`; if the harness cannot, unit-test the conversion and say so), and for a broad root: tracked file accepted, untracked refused, tracked symlink to an untracked file refused, conflicted (unmerged) file accepted, a file named `:(top)x` treated literally.
- [ ] **Step 3: implement.** Tracked check: `git --literal-pathspecs ls-files --error-unmatch -- <path>` run in the broad root, on the **resolved** path relative to it.
- [ ] **Step 4:** `cargo test --lib repo_registry` passes. **Step 5:** commit `feat(security): RepoDir command argument`.

### Task 3: Commands, native dialogs and the dev-server twin

**Files:** Create `src-tauri/src/commands/repo_registry.rs`, `devRepoRegistry.mjs`, `tests/parity/repo-registry.test.mjs`; modify `commands/mod.rs`, `lib.rs` (handler, parity wrappers), `commands/ops.rs` (`git_clone`, `gh_fork`), `examples/parity_probe.rs`, `dev-server.mjs`, `tests/parity/dev-server-runner.mjs`, `tests/parity/probe.mjs`, `src/utils/backend.ts`, `src/utils/commandRegistry.ts`, `map/domains.mjs`.

**Interfaces — Produces** (camelCase on the wire; wrappers in `backend.ts` have the same names in camelCase):
```rust
repo_open_dialog(window, purpose: String, locale: Option<String>, start_dir: Option<String>) -> Option<PickedFolder>
repo_pick_parent_dialog(window, locale: Option<String>, start_dir: Option<String>) -> Option<String>
repo_admit_listed(window, reason: String, paths: Option<Vec<String>>, dir: Option<String>, locale: Option<String>) -> ListedAnswer
repo_admission_check(paths: Vec<String>) -> Vec<AdmissionReport>
repo_registry_list() -> Vec<RegistryRow>          // OpenedRepo + `missing: bool`
repo_registry_forget(path: String) -> bool
struct PickedFolder { path: String, registered: bool, session_only: Option<String> }
struct ListedAnswer { admitted: Vec<String>, left_out: Vec<String>, remaining: usize, session_only: Option<String> }
struct AdmissionReport { path: String, state: String } // "admitted" | "not-opened" | "missing"
```

- [ ] **Step 1: failing Rust tests** on inner functions that take `ask: &dyn Fn(&Prompt) -> bool`: picking a sub-folder or a linked worktree registers the main root and returns the picked path; a non-repository gives `registered: false` and no entry; a broad root registers only when the second question is accepted; migration of 26 paths is an error; a broad path goes to `left_out`; a missing path goes to `left_out` while the others are admitted; an empty list sets `migrated` without asking; "Not now" sets `migrated` and admits nothing; a second migration is an error; a path holding a control or bidirectional character is refused before the dialog; `workspace-file` reads the list from an admitted `workspace-dir` only, asks for 25 and reports `remaining`; every prompt text exists and differs in the 5 languages and holds every path. `git_clone` / `gh_fork`: a destination whose parent was not picked this session is refused, a successful clone is registered with `via: clone`, a failed one is not.
- [ ] **Step 2:** they fail. **Step 3: implement.** Dialogs follow `ask_open_endpoint` (`ai_http.rs`): parent window set, `blocking_*` on `spawn_blocking`. English texts, translated in place:
  - migration: title `Keep access to these folders?`, body `GitWand will keep access to these {n} folders:\n\n{paths}\n\nFrom now on it works only in folders you open.`, buttons `Keep` / `Not now`;
  - workspace file: title `Open the repositories of this workspace?`, body `This workspace names {n} repositories:\n\n{paths}\n\nOpen them only if you recognise them.`, buttons `Open` / `Not now`;
  - broad: title `Open your home folder as a repository?`, body `{path}\n\nThis repository covers your personal files. GitWand will read and write only the files git tracks in it. A terminal opened there is not limited.`, buttons `Open` / `Cancel`.
- [ ] **Step 4: dev-server twin.** `devRepoRegistry.mjs` exports `createRepoRegistry({ seed, home })` with `admit`, `requireOpened(cwd)` (throws the fixed string), `register`, `forget`, `list`, `check`, `admitListed`. In memory, seeded from `GITWAND_DEV_OPEN_REPOS` (`path.delimiter`-separated). Six routes: `/api/repo-open`, `/api/repo-pick-parent`, `/api/repo-admit-listed`, `/api/repo-admission-check`, `/api/repo-registry`, `/api/repo-registry-forget`. In `dev:web` the page is the trust root; say so in the module header and the `packagedOnly` notes.
- [ ] **Step 5: harness.** The runner and the probe get the real path of `os.tmpdir()` as their seed, so existing suites stay valid; a suite passes `GITWAND_DEV_OPEN_REPOS: ""` to test refusals. The probe registers its seed itself, at start, through a public function the app never calls.
- [ ] **Step 6: parity tests:** list, forget, and `repo_admission_check` on a root, a sub-folder, a linked worktree, a forged `.git`, a nested repository under a broad root, a missing path.
- [ ] **Step 7:** `cargo test --lib repo_registry`, `pnpm test:parity`, `commandRegistry.test.ts` and `appMap.test.ts` pass. Commit `feat(security): open repositories through native dialogs`.

### Task 4: Frontend opens through the registry

**Files:** Modify `src/utils/backend.ts` (`pickFolder`; delete `tauriOpenFolder`), `App.vue`, `useGitWand.ts`, `WorkspaceBody.vue`, `ScopePicker.vue`, `WorkspacePanel.vue`, `CloneModal.vue`, `ForkModal.vue`; create `utils/repoRefusal.ts`, `composables/useRepoAdmission.ts`, with tests.

**Interfaces — Consumes:** Task 3's wrappers. **Produces:**
```ts
export type PickPurpose = "repo" | "workspace-dir" | "scope" | "parent";
export function pickFolder(purpose: PickPurpose, startDir?: string): Promise<string | null>;
export function repoNotOpenedPath(err: unknown): string | null;   // repoRefusal.ts
export type AdmissionState = "admitted" | "not-opened" | "missing" | "unknown";
export function useRepoAdmission(): {
  stateOf(path: string): AdmissionState;
  refresh(paths: string[]): Promise<void>;
  migrateOnce(paths: string[]): Promise<void>;
  reopen(path: string): Promise<string | null>;
}; // module-level state, shared by both interfaces
```
- [ ] **Step 1: failing tests:** `repoNotOpenedPath` on the bare string, an `Error`, a wrapped message, an unrelated error (`null`); each caller passes its purpose (`WorkspacePanel` "add repository" is `repo`); `migrateOnce` sends tabs and history once, deduplicated, at most 25 with tabs first; a failed `refresh` leaves `unknown`, never `not-opened`; `session_only` is reported to the user; no source file contains `plugin:dialog|open`.
- [ ] **Step 2:** they fail. **Step 3: implement.** `migrateOnce` runs before either interface restores its tabs. `reopen` calls `pickFolder("repo", path)` and refreshes. Opening a workspace whose repositories are not all admitted calls `repo_admit_listed("workspace-file", dir)`.
- [ ] **Step 4:** the touched test files and `vue-tsc` pass. **Step 5:** commit `feat(security): the interface opens folders through the backend`.

### Task 5: Enforcement

**Files:** Modify `commands/files.rs`, `ops.rs` (`open_in_editor`, `reveal_in_file_manager`), `workspace.rs`, `mcp_catalog.rs`, `terminal.rs`, `agent_runs.rs`, `run_actions.rs`, `watcher.rs`, `worktree.rs`, `scratch.rs`, `snapshots.rs`, `git/cmd.rs`, `lib.rs`, `dev-server.mjs`; extend `tests/parity/repo-registry.test.mjs`.

**Interfaces — Consumes:** `RepoDir`, `RepoOrWorkspaceDir`, `requireOpened`.

Two commits, each with both backends:

- [ ] **Step 1: failing tests, files group.** Parity: on an unopened repository, `read_file`, `write_file`, `read_file_at_revision`, `list_repo_dir`, `folder_diff`, `write_gitwandrc` give the same refusal and write nothing. Rust: `open_in_editor` refuses `../x` and an unopened folder without starting the editor; `workspace_read` / `workspace_write` accept a workspace directory and an opened repository, refuse the rest, and create no directory; the three `mcp_*` commands refuse a path `mcp_detect_configs` would not return.
- [ ] **Step 2: implement.** `cwd: String` becomes `cwd: RepoDir`; raw file access goes through `cwd.file(rel)`. MCP compares with `known_configs(&home)`, including files that do not exist yet. `list_dir` leaves `generate_handler!`, and its Rust code goes if nothing else uses it; its dev route stays. Delete `require_git_worktree` and `requireGitWorktree`.
- [ ] **Step 3:** Rust and parity pass. Commit `feat(security): raw file commands only in opened repositories`.
- [ ] **Step 4: failing tests, process and worktree group.** Same refusal for `terminal_open`, `run_start`, `run_actions_list`, `run_bots_list`, `watch_repo_start`, and every command of `worktree.rs`, `scratch.rs`, `snapshots.rs`, with no process, folder or ref created. An agent's own `git worktree add ../x` is admitted with no question. `worktree_remove` with an opened `cwd` and the `path` of another repository's worktree is refused. A folder opened as `/tmp/x` on macOS: the terminal's and the run's recorded path equals the spelling sent.
- [ ] **Step 5: implement.** `given()` is used where the path is stored for the frontend to match (terminal, run and watcher records), `as_str()` everywhere else. Rust callers that are not commands keep calling `_impl` / inner functions that take `&str`.
- [ ] **Step 6:** Rust and parity pass. Commit `feat(security): terminals, runs and worktrees only in opened repositories`.

### Task 6: The not-opened state

**Files:** Create `src/components/RepoNotOpened.vue`, `src/workspace/RepoNotOpenedRow.vue`, with tests; modify `App.vue`, the workspace's repository group component, `useTasks.ts`, the 5 main locales and the 5 workspace dictionaries, `map/domains.mjs` (files and `FATES`).

**Interfaces — Consumes:** `useRepoAdmission`.

English copy: `GitWand has not been given this folder on this machine.`, button `Open…`; missing: `This folder is not there any more, or its disk is not connected.` with no Open button.

- [ ] **Step 1: failing tests:** a `not-opened` tab stays in the tab bar, shows the sentence, the path and Open, and starts no repository load; Open on the same folder loads it; picking another folder opens that one and leaves this tab as it was; `missing` shows its own sentence; `unknown` renders as today; the workspace keeps the repository group with its row instead of an empty task list, and its New task and background actions are off; forgetting a repository while it is open shows the state at the next refresh.
- [ ] **Step 2:** they fail. **Step 3: implement** (invoke the i18n-sync skill for the strings). States refresh at launch, on tab open, after Forget, and when a command returns the refusal.
- [ ] **Step 4:** tests, `vue-tsc` and build pass. Commit `feat(security): say when a folder was not opened, and offer to open it`.

### Task 7: Settings list

**Files:** Create `src/components/OpenedReposList.vue` and its test; modify `SettingsPanel.vue` (async component, next to the allowed AI endpoints), the 5 main locales, `map/domains.mjs`.

- [ ] **Step 1: failing tests:** rows show path, how it was added, home-level and missing marks; Forget calls `repoRegistryForget`, removes the row and refreshes admission; a failed read says so and never shows an empty list; clearing the folder history leaves the registry alone.
- [ ] **Step 2:** they fail. **Step 3: implement** after `useAllowedAiEndpoints.ts`'s pattern; no `AppSettings` field.
- [ ] **Step 4:** tests pass. Commit `feat(security): list and forget opened repositories in Settings`.

### Task 8: Documentation, whole checks, QA

**Files:** `AGENTS.md`, `ROADMAP.md`, `CHANGELOG.md` (Unreleased), the spec's status line, the bundle budgets if needed.

- [ ] **Step 1:** AGENTS.md: `safe_repo_path` is in `git/cmd.rs`; "a command that takes a folder takes a `RepoDir`"; the first i18n exception covers these three dialogs. Spec and ROADMAP: what is done, what remains (S3, S4, S5), and the accepted limit: a script in the page can still reach the terminal in an opened folder.
- [ ] **Step 2:** run each alone: `cargo test`, `pnpm -r run build`, the app suite, `pnpm test:parity`, core, CLI and MCP suites. Expected: green, except the 2 known keychain failures of `auto-merge-refusal`.
- [ ] **Step 3: dev:web QA:** open through the picker; a tab injected in `localStorage` after migration shows the state, then Open; Forget; clone; a linked worktree outside the repository; terminal and Files mode in an opened repository.
- [ ] **Step 4:** commit `docs(security): opened repositories`. Tauri QA (native dialogs, Windows, Linux) stays owed, from the spec's list.
