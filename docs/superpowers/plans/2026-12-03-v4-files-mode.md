# v4 Files mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each workspace task a Files mode: the task's changes since the merge-base with its target (commits + uncommitted, the uncommitted part marked), the whole tree on a switch, and the existing editor and diff — built on a core extracted from the classic `FileExplorerPanel`.

**Architecture:** Rust resolves the task's target and lists its changes (`src-tauri/src/worktree/changes.rs`, commands in `commands/task_changes.rs`); `dev:web` mirrors it in `dev-task-changes.mjs`, held by parity tests. The front gets a window-free `FileEditorArea.vue` (extracted from `FileExplorerPanel.vue` in a no-behaviour-change commit), a "since start" diff kind in `useFilePreview`, and a lazy `workspace/FilesMode.vue` mounted per task beside the terminal surfaces.

**Tech Stack:** Rust (Tauri 2), Vue 3 + TypeScript, CodeMirror 6, `@tanstack/vue-virtual`, Vitest, Node (dev-server), parity probe.

**Spec:** `docs/superpowers/specs/2026-12-03-v4-files-mode-design.md`

## Global Constraints

- Target resolution order for branch `<b>`: `branch.<b>.gitwandParent` → `branch.<b>.gitwandSource` → default branch (`refs/remotes/origin/HEAD`'s target, else local `main`, else `master`); a target equal to `<b>` → `<b>@{upstream}`; a target ref that does not exist → next rule; nothing, detached HEAD or no merge-base → `uncommittedOnly: true` with a reason. `source` ∈ `stack-parent | created-from | default-branch | upstream | none`.
- Changes list capped at **5,000** files (`truncated: true` beyond); a diff truncated at `DIFF_TRUNCATE_BYTES` (5 MiB) like `git_diff`.
- Every `git` call spawned through `crate::git::git_cmd()` with `PATCH_CONFIG`/`PATCH_FLAGS` for patch output and `--no-textconv`; `-z` for every path listing; paths through `safe_repo_path` before any `--no-index`.
- New front wrappers in a new `src/utils/backend-task-changes.ts` (imported by lazy code only, never re-exported from `backend.ts`). `FilesMode.vue` loaded with `defineAsyncComponent`.
- Bundle: main 1,015 KB and total assets 5,012 KB budgets are full. If `pnpm bundle-check` fails, **stop and report the measured figures**; raising a budget is the maintainer's decision.
- Workspace strings in the 5 locales `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` through `tw()`; classic strings through `t()` and `i18n-sync`.
- AGENTS.md: each new command registered in `lib.rs`, `commands/mod.rs`, `utils/commandRegistry.ts` (with its dev route), `examples/parity_probe.rs`, and filed in `map/domains.mjs` (domain `worktrees`; `FilesMode.vue`, `ChangesList.vue`, `useTaskChanges.ts` in `shell` like the other `workspace/` files; `FileEditorArea.vue` in `diff` beside `FileExplorerPanel.vue`). Do not regenerate `docs/v4`. `cargo fmt`, `cargo clippy -- -D warnings` clean; vue-tsc clean (build `packages/core` first).
- The classic interface does not change behaviour.

## Review Focus

1. **The agent writes a file whose tab has unsaved edits in Files mode** — the buffer is never overwritten, the diff stays refused until save ("Save to see the diff"), and a clean tab reloads. Test in Task 6.
2. **Paths with spaces, unicode, quotes or a newline** — listed once, correct status, the diff opens. Test in Task 1 (`-z` parsing) and Task 3 (parity).
3. **A renamed file (committed rename, then edited)** — one `R` row with `oldPath`, diff since start shows the rename with the edit, not a delete + add. Tests in Tasks 1 and 2.
4. **The target moves under the task** (target branch advanced, task rebased on it, or `gitwandParent` changed) — the `refs` event refreshes the list against the new merge-base; a file that only differed because of the old base disappears. Test in Task 6.
5. **A huge change set** (a committed `node_modules`) — 5,000 rows virtualized, "and more" notice, the UI stays responsive. Tests in Tasks 1 and 6.

---

### Task 1: Rust — target resolution and `task_changes`

**Files:**
- Create: `apps/desktop/src-tauri/src/worktree/changes.rs` (logic + tests), `apps/desktop/src-tauri/src/commands/task_changes.rs` (command wrappers)
- Modify: `worktree/mod.rs`, `commands/mod.rs`, `lib.rs` (register), `map/domains.mjs` (`worktrees`)

**Interfaces:**
- Consumes: `crate::git::git_cmd`, `worktree::test_support::{TempRepo, git_at}`.
- Produces (`pub(crate)`, serde `camelCase`):
  - `enum TargetSource { StackParent, CreatedFrom, DefaultBranch, Upstream, None }` serialized kebab-case.
  - `struct TaskTarget { ref_name: String /* json "ref" */, source: TargetSource }`
  - `fn resolve_target(root: &Path) -> Result<Option<TaskTarget>, String>`
  - `struct TaskChangedFile { path: String, old_path: Option<String>, status: String /* "A"|"M"|"D"|"R"|"T" */, additions: u32, deletions: u32, binary: bool, uncommitted: bool, conflicted: bool }`
  - `struct TaskChanges { target: Option<TaskTarget>, merge_base: Option<String>, files: Vec<TaskChangedFile>, truncated: bool, uncommitted_only: bool, reason: Option<String> /* "no-target" | "detached" | "no-merge-base" */ }`
  - `fn task_changes_at(root: &Path) -> Result<TaskChanges, String>`
  - `#[tauri::command] async fn task_changes(cwd: String) -> Result<TaskChanges, String>` (canonicalize `cwd`, run on the blocking pool, `repo_lock::read`).

- [ ] **Step 1: Write the failing tests** in `changes.rs`:
  - `target_prefers_stack_parent_then_source_then_default` (set each config in turn; expect `stack-parent`, `created-from`, `default-branch`).
  - `default_branch_from_origin_head_else_main_else_master`.
  - `target_equal_to_branch_uses_upstream` (main checkout on `main` tracking `origin/main` → `origin/main`, `upstream`).
  - `missing_target_ref_falls_through` (`gitwandSource=gone` → default branch).
  - `detached_head_is_uncommitted_only` (`reason: "detached"`).
  - `unrelated_histories_are_uncommitted_only` (`reason: "no-merge-base"`).
  - `lists_committed_staged_unstaged_untracked_deleted` (one file each; `uncommitted` true only for the last four; untracked status `A`; committed-only file `uncommitted: false`).
  - `rename_is_one_row_with_old_path` (committed `git mv a b` + edit → one `R`, `old_path: Some("a")`).
  - `binary_file_has_binary_flag_and_zero_counts`.
  - `conflicted_file_is_flagged` (mid-merge conflict in the worktree).
  - `odd_paths_survive` (`"sp ace.txt"`, `"é.txt"`, `"q\"uote.txt"`, `"new\nline.txt"` on unix).
  - `ignored_files_are_not_listed`.
  - `list_is_capped_at_5000` (5,001 untracked files → 5,000 rows, `truncated: true`).
- [ ] **Step 2: Run** `cd apps/desktop/src-tauri && cargo test --lib worktree::changes` — expected: FAIL (module missing).
- [ ] **Step 3: Implement.** `git merge-base HEAD <target>`; `git diff -M -z --name-status <mb>` and `git diff -M -z --numstat <mb>` (binary = `-\t-`); `git status --porcelain=v2 -z --untracked-files=all` for untracked (`?`), conflicted (`u`) and the `uncommitted` mark; rows sorted by path; uncommitted-only mode lists the changes since `HEAD` (resolved once to its id) built exactly like the normal mode with that base — `diff -M` against it, status only for untracked and conflicted files — every row marked uncommitted (unborn HEAD: untracked + staged from status, counts 0). Status, whose rename pairing follows its own config and the index, never supplies rows or counts there (fixed during Task 4 review).
- [ ] **Step 4: Run** the tests — PASS; `cargo fmt && cargo clippy --lib -- -D warnings`.
- [ ] **Step 5: Commit** `feat(files-mode): task_changes lists a task's changes since its target`.

### Task 2: Rust — `task_file_diff`

**Files:** Modify `worktree/changes.rs`, `commands/task_changes.rs`, `lib.rs`.

**Interfaces:**
- Consumes: `crate::git::{safe_repo_path, git_cmd, PATCH_CONFIG, PATCH_FLAGS}`, `git::parse::parse_diff_hunks`, `types::{GitDiff, DIFF_TRUNCATE_BYTES}`; reuse `read.rs`'s `truncate_diff_output` (make it `pub(crate)`).
- Produces: `#[tauri::command] async fn task_file_diff(cwd: String, path: String, merge_base: String, old_path: Option<String>) -> Result<GitDiff, String>`; `merge_base` must be a 40/64-hex object id (refuse otherwise).

- [ ] **Step 1: Write the failing tests:** `diff_of_committed_only_file`, `diff_of_uncommitted_only_file`, `diff_mixes_commits_and_working_tree` (one hunk from a commit, one unsaved edit, both present), `renamed_file_diff_has_old_path` (`status: "renamed"`, `old_path: "a"`), `deleted_file_diff_is_all_removals`, `untracked_file_is_whole_file_addition`, `path_outside_repo_is_refused` (`../x`), `non_hex_merge_base_is_refused` (`"HEAD; rm"`), `large_diff_is_truncated` (> 5 MiB → `truncated_from_bytes`).
- [ ] **Step 2: Run** `cargo test --lib worktree::changes::diff` — FAIL.
- [ ] **Step 3: Implement:** `git diff -M --no-textconv <PATCH_FLAGS> <mb> -- <old_path?> <path>` against the working tree; untracked → `diff --no-index -- /dev/null <path>` (`NUL` on Windows, as `git_diff` does).
- [ ] **Step 4: Run** — PASS; fmt + clippy.
- [ ] **Step 5: Commit** `feat(files-mode): task_file_diff, a file's diff since the task started`.

### Task 3: `dev:web` mirror and parity

**Files:**
- Create: `apps/desktop/dev-task-changes.mjs` (`devTaskChanges(cwd)`, `devTaskFileDiff(cwd, path, mergeBase, oldPath)`), `apps/desktop/tests/parity/task-changes.test.mjs`
- Modify: `dev-server.mjs` (routes `GET /api/task-changes?cwd=`, `GET /api/task-file-diff?cwd=&path=&mergeBase=&oldPath=`), `src-tauri/examples/parity_probe.rs` (`task_changes`, `task_file_diff`), `src/utils/commandRegistry.ts` (`task_changes: { route: "/api/task-changes" }`, `task_file_diff: { route: "/api/task-file-diff" }`).

- [ ] **Step 1: Write the parity tests** (fixtures through `fixtures.mjs`): every Task 1 scenario except the 5,000 cap, and every Task 2 diff, asserted with `assertParity` on the normalized JSON; plus `odd paths` and `upstream target`.
- [ ] **Step 2: Run** `cd apps/desktop && cargo build --example parity-probe --manifest-path src-tauri/Cargo.toml && pnpm test:parity task-changes` — FAIL.
- [ ] **Step 3: Implement** the mirror with `execFileSync("git", …)` and the same parsing; refusals carry the same messages as Rust.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(files-mode): dev:web mirror of task_changes and task_file_diff`.

### Task 4: Front data — wrappers and the "since start" diff kind

**Files:**
- Create: `src/utils/backend-task-changes.ts`; test `src/utils/__tests__/backend-task-changes.test.ts`
- Modify: `src/composables/useFilePreview.ts`, `src/composables/explorerTabView.ts`; their tests.

**Interfaces:**
- Produces:
  - `backend-task-changes.ts`: TS types mirroring Task 1 (`TaskTarget`, `TaskChangedFile`, `TaskChanges`), `taskChanges(cwd: string): Promise<TaskChanges>`, `taskFileDiff(cwd: string, path: string, mergeBase: string, oldPath?: string): Promise<GitDiff>` (Tauri via `tauriInvoke`, dev via `devFetch` GET).
  - `useFilePreview`: `DiffSide = "worktree" | "index" | "since-start"`; `PreviewTarget` file variant gains `taskChange?: { mergeBase: string; oldPath?: string; deleted: boolean }`; `PreviewLoaders` gains optional `getSinceStart?: (cwd, path, mergeBase, oldPath?) => Promise<GitDiff>`; `PreviewPlan` gains `{ kind: "since-start"; mergeBase: string; oldPath?: string; canUncommitted: boolean }`.
  - `explorerTabView`: `isDiffable(status, taskChange?)` — true for a `taskChange` even when deleted on disk.

- [ ] **Step 1: Write the failing tests** in `useFilePreview.test.ts`: `plan_with_task_change_is_since_start` (side defaults to `since-start` for such targets), `since_start_with_uncommitted_can_switch_to_worktree` (`canUncommitted` true when `status` set), `committed_only_file_cannot_switch` (`status: null` → `canUncommitted: false`), `since_start_loads_through_getSinceStart` (loader called with `mergeBase`, `oldPath`), `deleted_task_file_shows_its_diff`, `stale_since_start_response_is_dropped`; in `explorerTabView.test.ts`: `deleted_task_change_is_diffable`; classic expectations untouched.
- [ ] **Step 2: Run** `pnpm vitest run src/composables/__tests__/useFilePreview.test.ts src/composables/__tests__/explorerTabView.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Without `taskChange` every plan is exactly today's.
- [ ] **Step 4: Run** — PASS, plus the whole `src/composables` suite.
- [ ] **Step 5: Commit** `feat(files-mode): since-start diff kind and task-changes wrappers`.

### Task 5: Extract `FileEditorArea.vue` (refactoring, no behaviour change)

**Files:**
- Create: `src/components/FileEditorArea.vue`
- Modify: `src/components/FileExplorerPanel.vue` (shell only: layouts, drag/resize, header frame, `FileTreePane` + `useLazyRepoTree` + `useTreeScopeRoot`), `map/domains.mjs`.
- Test: existing `src/components/__tests__/FileExplorerPanel.test.ts` unchanged; new `FileEditorArea.test.ts` only for the new props.

**Interfaces:**
- Produces `FileEditorArea.vue`:
  - props `{ storeKey: string; cwd: string; statusOf: (path: string) => FileStatusInfo | null; taskChangeOf?: (path: string) => { mergeBase: string; oldPath?: string; deleted: boolean } | null; loaders: PreviewLoaders; watcher?: TreeWatcher | null; handoffs?: { mergeEditor: boolean; fileHistory: boolean } }` (`handoffs` default both true)
  - emits `request-close-tab(tabId)`, `open-in-editor(path)`, `open-merge-editor(path)`, `open-file-history(path)`, `active-path(path | null)` (the shell drives its left-pane highlight from it)
  - exposed `{ openPath(path: string, pinned: boolean): Promise<void>; closeActiveTab(): void; focus(): void }`
  - owns: tabs, toolbar (Edit/Lock, Save, Undo, Blame, Diff | File, side switch — now Since start | Uncommitted when `taskChangeOf` gives a change), CodeMirror with the per-tab `EditorState` cache and per-tab listener (moved verbatim), blame, the save / close / switch shortcuts.

- [ ] **Step 1: Run** `pnpm vitest run src/components/__tests__/FileExplorerPanel.test.ts src/components/__tests__/FileTreePane.test.ts` — baseline PASS; note the count.
- [ ] **Step 2: Move** the editor part into `FileEditorArea.vue`; `FileExplorerPanel.vue` passes `storeKey = cwd = repoPath`, `statusOf` from the lazy tree, `loaders = { readFile: (c, p) => readFileAtRevision(c, "", p), getDiff: getGitDiff }`. Header buttons stay where they render today (same order, same classes). As built: the area's toolbar is teleported into the shell's `.fe__header-actions` through a `toolbarTarget` prop, inside a `display: contents` wrapper (inline at the top of the area when there is no target, as in Files mode); the shell forwards its `@keydown` to the area's exposed `onKeyDown`.
- [ ] **Step 3: Run** the same tests — same count, PASS, no expectation edited. Then `pnpm vue-tsc --noEmit`.
- [ ] **Step 4: Write** `FileEditorArea.test.ts`: `since_start_switch_shows_for_task_changes`, `handoffs_false_hides_history_button`, `active_path_emitted_on_tab_change`.
- [ ] **Step 5: Run** — PASS. **Commit** (refactoring alone, then the test) `refactor(files): extract FileEditorArea from FileExplorerPanel` and `test(files): FileEditorArea props for task changes`.

### Task 6: `FilesMode.vue`, `ChangesList.vue`, `useTaskChanges.ts`

**Files:**
- Create: `src/workspace/FilesMode.vue`, `src/workspace/ChangesList.vue`, `src/workspace/useTaskChanges.ts`; tests in `src/workspace/__tests__/`.
- Modify: `src/locales/workspace/*.ts`, `src/utils/workspaceStrings.ts`, `map/domains.mjs`.

**Interfaces:**
- Consumes: Task 4 wrappers, Task 5 `FileEditorArea`, `FileTreePane`, `useLazyRepoTree`, `TreeWatcher`.
- Produces:
  - `useTaskChanges(path: Ref<string>, watcher: TreeWatcher | null): { changes: Ref<TaskChanges | null>; error: Ref<string | null>; loading: Ref<boolean>; refresh(): Promise<void>; byPath: ComputedRef<Map<string, TaskChangedFile>> }` — refresh on `worktree | index | refs | head` events debounced by `WATCH_DEBOUNCE_MS`, and on window focus; a response for an older request is dropped; the last good list stays on error.
  - `FilesMode.vue` props `{ taskPath: string; shown: boolean; watcher: TreeWatcher | null }`, exposes `{ closeActiveTab(): boolean /* false when no file tab */; dirtyCount(): number }`; left pane Changes | All files, width in `localStorage` `gitwand-files-mode-left-width`.
  - `ChangesList.vue` props `{ changes: TaskChanges | null; selected: string | null; error: string | null }`, emits `activate(path, pinned)`, `retry()`; virtualized rows.
- Copy (en; translate in the 4 other locales): `filesModeChanges` "Changes", `filesModeAllFiles` "All files", `filesModeComparedWith` "Compared with {0}", `filesModeUncommittedOnly` "Uncommitted changes only: {0}", reasons `filesModeReasonNoTarget` "no target branch found", `filesModeReasonDetached` "detached HEAD", `filesModeReasonNoMergeBase` "no common history with the target", `filesModeNoChanges` "No changes since {0}", `filesModeTruncated` "Showing the first 5,000 files", `filesModeRetry` "Retry", `filesModeUncommittedMark` "Has uncommitted changes".

- [ ] **Step 1: Write the failing tests:** `useTaskChanges.test.ts` — `refreshes_on_refs_event_against_new_merge_base` (Review Focus 4), `older_response_is_dropped`, `error_keeps_last_list`; `ChangesList.test.ts` — `shows_target_and_counts`, `uncommitted_only_shows_reason_never_no_changes` (anti-goal 1), `renamed_row_shows_old_path`, `5000_rows_render_virtualized_with_truncated_notice` (Review Focus 5: fewer than 100 row elements in the DOM), `click_previews_double_click_pins`; `FilesMode.test.ts` — `agent_write_to_dirty_tab_keeps_buffer_and_refuses_diff` (Review Focus 1), `clean_tab_reloads_after_agent_write`, `switch_to_all_files_keeps_open_tabs`, `deleted_file_opens_on_diff_and_cannot_be_edited` (File side shows the deleted placeholder, Edit disabled), `staged_only_file_uncommitted_side_is_index`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useTaskChanges.test.ts src/workspace/__tests__/ChangesList.test.ts src/workspace/__tests__/FilesMode.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Tab store key = task path. `statusOf` from the lazy tree's status map; `taskChangeOf` from `byPath` + `diffBase` (the merge-base, or the HEAD id in uncommitted-only mode — maintainer's decision during Task 5 — so renamed and deleted rows still get their diff; that side is then labelled "Since last commit"; null only for an unborn HEAD, which uses today's diff). A hidden Files mode does not refresh: the watcher is gated on `shown` (`useGatedWatcher`) and each handler gets one catch-up event when shown again. Conflicted file → the existing conflicted placeholder plus "Resolve it in the classic interface"; `handoffs = { mergeEditor: false, fileHistory: false }`.
- [ ] **Step 4: Run** — PASS; `pnpm vue-tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(files-mode): Files mode with the task's changes list`.

### Task 7: Mode bar, keyboard, watcher, permission cards

**Files:** Modify `src/workspace/WorkspaceBody.vue`, `useWorkspaceKeymap.ts`, `workspaceMenu.ts`, locales; tests `useWorkspaceKeymap.test.ts`, `workspaceMenu.test.ts`, new `WorkspaceFilesMode.test.ts`.

**Interfaces:**
- Consumes: Task 6 `FilesMode` (lazy) and its exposed methods.
- Produces: `type TaskMode = "session" | "files"`; `modeOf(path): TaskMode` / `setMode(path, mode)` (in-memory `Map`, default `session`); keymap action `"mode-session" | "mode-files"` on **`Ctrl+Cmd+1` / `Ctrl+Cmd+2`** on macOS and **`Ctrl+Shift+1` / `Ctrl+Shift+2`** elsewhere (not Ctrl+Alt: that is AltGr on Windows, which types `~` on AZERTY / Czech and `²` on German; the chord also refuses `getModifierState("AltGraph")`), matched on `e.code` (`Digit1`, `Digit2`).

- [ ] **Step 1: Write the failing tests:** keymap resolves the four combos and nothing for plain `Cmd+1–9`; `WorkspaceFilesMode.test.ts` — `mode_is_remembered_per_task`, `new_task_opens_in_session`, `switching_tasks_keeps_each_tasks_file_tabs`, `terminals_stay_mounted_in_files_mode` (the `TerminalSurface` is not unmounted), `cmd_w_closes_file_tab_in_files_mode` (window listener **and** the menu's Close tab; terminal tab count unchanged), `cmd_w_with_no_file_tab_does_nothing_in_files_mode`, `permission_cards_show_in_files_mode_for_any_tab_of_the_task`, `watcher_follows_task_path_in_files_mode_and_head_refresh_still_runs`.
- [ ] **Step 2: Run** them — FAIL.
- [ ] **Step 3: Implement:** segmented control `Session | Files` (`role="radiogroup"`, `aria-checked`) replacing the single `ws-mode--current` span; `FilesMode` mounted per task path like `surfacePaths` — only once the task first shows Files mode (it loads at mount, shown or not), then kept — `v-show` on mode + selection, one shared `watcher` prop (FilesMode gates it on `shown`); in Files mode `repoWatcher.setFolderPath(selected.path)`, back to `selected.repoPath` in Session, keeping the `refs`/`head` handler.
- [ ] **Step 4: Run** — PASS, plus `src/workspace` suite.
- [ ] **Step 5: Commit** `feat(files-mode): Session | Files mode bar, shortcuts and Cmd+W routing`.

### Task 8: Unsaved tabs and the external editor

**Files:** Modify `WorkspaceBody.vue`, `useTaskArchive.ts`, `useTasks.ts` (where a task leaves), locales; tests `WorkspaceArchive.test.ts`, `useTasks.test.ts`, `WorkspaceFilesMode.test.ts`.

- [ ] **Step 1: Write the failing tests:** `archive_with_unsaved_tabs_asks_first` (message "{0} files have unsaved changes"; cancel keeps the task), `close_repository_with_unsaved_tabs_asks_first`, `task_gone_from_outside_with_unsaved_tabs_warns_and_offers_copy_paths` (no save possible), `task_gone_disposes_its_file_tabs` (`useFileExplorer().tabsFor(path)` empty afterwards), `open_in_editor_from_files_mode_calls_the_opener`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** with the workspace's `useConfirmDialog`; the external editor through the same helper `App.vue`'s `handleOpenInEditor` uses (move it to a shared util if it lives in `App.vue`, no behaviour change there).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(files-mode): guard unsaved file tabs when a task goes away`.

### Task 9: Docs, bundle, full checks

**Files:** `ROADMAP.md` (fifth slice paragraph under v4.0.0, like the fourth; "Three modes for a task": Files done), `CHANGELOG.md` (Unreleased).

Note (maintainer's decision, Task 7 review): the classic interface now asks before the Settings switch to the workspace reloads over unsaved file tabs (`useWorkspacePreviewRow.ts`, `useFileExplorer().unsavedCount()`); it used to drop them silently. This is the one classic behaviour change of the slice: give it its own CHANGELOG line (Fixed).

Note: the checkout's `ROADMAP.md` has the maintainer's uncommitted edits; edit the worktree's copy only and report the paragraph so it can be re-applied at merge.

- [ ] **Step 1:** `cd apps/desktop && pnpm build && pnpm bundle-check` — record main and total; on failure stop and report (Global Constraints).
- [ ] **Step 2:** `cargo test --lib`, `cargo clippy -- -D warnings`, `cargo fmt --check`, `pnpm vitest run`, `pnpm vue-tsc --noEmit`, `pnpm test:parity`, `appMap.test.ts` — all green (the two known `auto-merge-refusal` keychain failures excepted).
- [ ] **Step 3:** Docs as listed. **Commit** `docs: Files mode slice in the roadmap and changelog`.

### Task 10 (controller): `dev:web` QA with a real repository

On `devlint/gitwant-git-tests`: a GitWand-created task where `claude` commits (the list keeps the committed files, the dot goes), edit and save in Files while the session runs, a stacked branch against its parent, the main checkout (unpushed + uncommitted), no `origin/HEAD`, a rename, a path with a space, switching tasks with open files, `Cmd+W` in both modes, a permission request while in Files, archive with an unsaved tab; then the classic panel in its three layouts. Relaunch the browser on the result for the maintainer.
