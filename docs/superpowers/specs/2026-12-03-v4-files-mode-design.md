# v4 workspace, fifth slice: Files mode — design

_2026-12-03. Follows the tasks slice (b2755041, merged locally). Roadmap: v4.0.0 › The environment › "Three modes for a task" (Files), and v4.0.0 › Rebuild what the workspace touches._

## Intent

In the workspace, a task has one mode: Session, the agent's terminal. To see what the agent changed, read a diff or make the small fix, the maintainer has to go back to the classic interface, whose File Explorer is a floating panel over a repository view. This slice gives the task its second mode, **Files**: the File Explorer, editor and diff as a real panel of the task, opened on **what the task has changed since it left its target branch** — commits included, the uncommitted part marked — with a switch to the whole tree.

Why: the workspace is meant to be the one place the work happens; reviewing what an agent produced is the most frequent reason to leave it today. Reading the task's changes against its starting point is also what one does before integrating, which the Integration mode (v4.1) will build on.

## Decisions (maintainer, 2026-12-03)

- **The task's changes are everything its branch did since it left its target** (from the merge-base with the target: commits and uncommitted changes), the uncommitted part marked apart. Not the working-tree status alone, which empties as soon as the agent commits.
- **Read and small fix only.** Changes list, diffs, editing and saving a file. **No commit form** in this slice: committing stays in the session (the agent, or `git` in the terminal) or in the classic interface. The commit form, with commit review as a Git-boundary control, is the next slice.
- **Approach 2** (below): the core of `FileExplorerPanel` is extracted and used by both the classic panel and the Files mode.

## What exists (2026-12-03, main 78f8a834)

- `components/FileExplorerPanel.vue` (1,150 lines, lazy in `App.vue`, inside a `KeepAlive`): window logic (floating / bottom / fullscreen via `settings.filesMode`, `useDraggableResizable`), header toolbar (Edit/Lock, Save, Undo, Blame, Diff | File, Working tree | Index), `FileTreePane` on a `useLazyRepoTree` (scoped by `useTreeScopeRoot`), one CodeMirror `EditorView` with a per-tab `EditorState` cache (the per-tab update listener at line ~189 guards a cross-tab write bug), blame gutter, and the Diff side through `useFilePreview` + `DiffViewer`. Emits `close`, `request-close-tab` (dirty tab), `open-in-editor`, `open-merge-editor`, `open-file-history` — all handled in `App.vue`.
- `composables/useFileExplorer.ts`: module-level tab store keyed by a repo path string (`tabsFor`, `openTab(repoPath, cwd, path, pin)`, preview vs pinned tabs, `saveTab`, `reloadTab`, `closeTab`, `disposeRepo`).
- `composables/useFilePreview.ts`: `planPreview(target, side)` and the loaders `readFile` / `getDiff(cwd, path, staged)`; reloads through the watcher. `explorerTabView.ts`: the per-tab Diff | File rules (a file deleted on disk never shows a diff).
- `git_diff(cwd, path, staged)` (Rust `commands/read.rs`) compares the working tree or the index with `HEAD` only. **No command lists a branch's files against a merge-base.**
- A task's target is already recorded in most cases: `branch.<b>.gitwandSource` (written by worktree creation, `worktree/create.rs:239`) and `branch.<b>.gitwandParent` (stacked branches, v3.14, `stack/meta.rs`).
- `workspace/WorkspaceBody.vue`: the centre header shows one mode, `Session`, as current (line ~727); the terminals are `TerminalSurface`s kept alive per task with `v-show`; permission cards show above the terminal of the tab that asked; `useRepoWatcher` watches the selected task's **repository** (`selected.repoPath`), not its worktree path.
- Bundle (`perf/bundle-check.mjs`): main chunk at its 1,015 KB budget, total assets at its 5,012 KB budget. No room on either.

## Goals

1. The centre header's mode bar has **Session** and **Files**; switching is a click or a shortcut. Each task remembers its mode for the session of the app; a new task opens in Session.
2. **Files mode** shows, for the selected task, a left pane and the editor area:
   - left pane, **Changes** (default): every file the task changed since the merge-base with its target, with status (added, modified, deleted, renamed), lines added/removed, and a mark on files that also have uncommitted changes; a header line names the target (`compared with main`) and the counts;
   - left pane, **All files**: the existing lazy tree (`FileTreePane`), as in the classic panel;
   - editor area: the same tabs, toolbar, editor, blame and Diff | File as the classic panel.
3. A file opened from Changes shows its diff **since the task started** (merge-base → working tree: commits and uncommitted together). When the file also has uncommitted changes, the diff can be switched to **Uncommitted** only (today's working tree / index diff).
4. Editing and saving work as in the classic panel. A deleted file shows its diff and cannot be edited.
5. The list and the open diff follow the task live: a save, an agent's write or commit, a checkout in the worktree refresh them.
6. Terminals keep running while Files is shown; going back to Session finds them as they were. Switching tasks keeps each task's open files.
7. The classic File Explorer behaves exactly as today (same layouts, shortcuts, handoffs), now built on the extracted core.

## Non-goals

- Committing, staging, unstaging, discarding (next slice).
- Which session wrote a change (needs tracking from the agent's hooks; a later slice).
- Choosing another target from the UI; editing `gitwandSource` / `gitwandParent`.
- Merge editor and file history from Files mode: the conflicted placeholder says to resolve in the classic interface, and the history button is not shown.
- Split view (Session and Files side by side), the Integration mode.
- New editor features.

## Anti-goals

- **The list never claims a file is unchanged when it is not.** When the target or the merge-base cannot be resolved, the mode says so and falls back to the uncommitted changes, labelled as such — never an empty "no changes".
- **No regression of the classic panel**: the refactoring commit changes no behaviour; its existing tests pass unchanged (or with only import paths changed).
- **Never overwrite newer disk content**: the existing rules (dirty tab blocks the diff, `reloadTab` drops a stale read) hold in Files mode, where an agent is writing to the same files.

## Constraints

- Files mode loads as a lazy chunk; the main chunk does not grow beyond the few export bindings a lazy chunk adds (measure; any budget raise is the maintainer's decision, as before).
- Every new Tauri command gets its `dev:web` route and a parity test, and is filed in `apps/desktop/map/domains.mjs` (the feature PR does not regenerate `docs/v4`).
- i18n: new strings in the five locales (`i18n-sync`); workspace strings through `tw`.
- Refactoring in a separate commit with no behaviour change.

## Approaches considered

1. **Mount `FileExplorerPanel` as is, with a fourth "embedded" layout.** Fastest; adds a layout to a 1,150-line component that already carries window logic and `App.vue` handoffs. Goes against the roadmap rule that what the workspace touches goes through a clean interface.
2. **Extract the core, use it on both sides (chosen).** A window-free core (tabs, toolbar, editor, blame, diff) with the left pane outside it; the classic panel becomes a thin shell (layouts, drag, `FileTreePane`) around it; Files mode is another shell, with the Changes list and the whole-tree switch. The classic tests are the net for the refactoring.
3. **Write Files mode from scratch** on `FileTreePane`, `DiffViewer` and `useCodeMirror`. Clean on the workspace side, but duplicates the tab and editor-state handling whose cross-tab write bug was already fixed once.

## Design

### The task's target (Rust)

Resolution, first match wins, for the task's branch `<b>` (a detached HEAD has no target: fallback below):

1. `branch.<b>.gitwandParent` (a stacked layer is compared with the layer below);
2. `branch.<b>.gitwandSource` (the branch the worktree was created from);
3. the repository's default branch: `refs/remotes/origin/HEAD`'s target, else a local `main`, else `master`.

If the result is `<b>` itself (the main checkout on `main`), the target is `<b>`'s upstream (`@{upstream}`): the task's changes are then what is not pushed, plus the uncommitted. A target that does not exist (deleted branch) moves to the next rule. If nothing resolves, or `git merge-base` finds no common ancestor, the answer says so and the list holds the uncommitted changes only (anti-goal 1).

The response carries the target ref, which rule gave it (`stack-parent | created-from | default-branch | upstream | none`) and the merge-base commit, so the header can name it.

### New commands (Rust, with `dev:web` routes)

- **`task_changes(cwd)`** → `{ target: { ref, source } | null, mergeBase: string | null, files: TaskChangedFile[], truncated: boolean, uncommittedOnly: boolean }`, where `TaskChangedFile = { path, oldPath?, status: "A"|"M"|"D"|"R"|"T", additions, deletions, binary, uncommitted, conflicted }`.
  - Committed + uncommitted tracked changes: `git diff -M -z --name-status <mergeBase>` (merge-base against the working tree) and `--numstat` for the line counts.
  - Untracked, not ignored files: added (`git status --porcelain=v2 -z`, which also gives `uncommitted` and `conflicted`).
  - At most 5,000 files, `truncated` beyond.
- **`task_file_diff(cwd, path, mergeBase, oldPath?)`** → the existing `GitDiff` shape: `git diff -M <mergeBase> -- <oldPath> <path>` against the working tree; an untracked file as a whole-file addition; same 5 MiB truncation as `git_diff`.

Both are read-only, spawn `git` with the usual timeout, and are filed in `domains.mjs` (domain left to the builder: files or worktrees & agents).

### The extracted core (refactoring commit)

`FileExplorerPanel.vue` is split into:

- **`FileEditorArea.vue`** (name to the builder): tabs, toolbar, CodeMirror with the per-tab state cache and listener, blame, Diff | File, the diff side switch, the keyboard shortcuts it owns today (save, close tab, switch tab). Inputs: the tab store key, the `cwd`, the status of the active file, and **preview loaders** (the `useFilePreview` loaders, injected). Emits the same handoff events; the shell decides which ones it handles and which buttons show.
- **`FileExplorerPanel.vue`**: the classic shell — layouts, drag and resize, header, `FileTreePane` with `useLazyRepoTree` and the scope root — around the core, with its props and events unchanged for `App.vue`.

`useFilePreview` gains a third diff kind besides working tree / index: **since start** (`task_file_diff` against the merge-base). The plan for a file from the Changes list is "since start", switchable to "uncommitted" when the file has uncommitted changes; a deleted file has a diff (unlike `explorerTabView`'s "deleted on disk shows File" rule, which keeps applying to the classic panel and to All files).

### Files mode (workspace, lazy)

- **`workspace/FilesMode.vue`** (lazy): left pane (Changes | All files, resizable, width remembered) + `FileEditorArea`. Mounted per task like the terminal surfaces (kept alive while the task exists, `v-show` on the selected one), so each task keeps its tabs and editor states. The tab store is keyed by the task's path.
- **`workspace/useTaskChanges.ts`**: calls `task_changes`, refreshes on the watcher's worktree, index, refs and head events for that task (debounced like the tree), and on window focus. Keeps the last good list on screen during a refresh; an error shows as an error line with Retry.
- **Changes list**: one row per file (name, folder dimmed, status letter, `+a −d`, a dot when uncommitted, a conflict mark), sorted by path; a click opens the preview tab, a double click pins it (same as the tree). Empty list with a resolved target: "No changes since `<target>`". Header: "Compared with `<target>`" with the rule in a tooltip, or "Uncommitted changes only: `<reason>`".
- **Watcher**: while Files mode is shown for a task, the watched folder is the task's path (its worktree), so a linked worktree's writes are seen; Session mode keeps today's behaviour.
- **Mode bar**: `Session` and `Files` as a two-button segmented control in the centre header; the mode is stored per task path in memory. Shortcut: the builder picks one that collides with neither the file tabs (`Cmd+1–9`), the terminal nor the workspace keymap, and documents it.
  - Chosen: `Ctrl+Cmd+1` / `Ctrl+Cmd+2` on macOS; `Ctrl+Shift+1` / `Ctrl+Shift+2` on Windows and Linux (`Ctrl+Alt+digit` is AltGr there and would swallow `~` / `²`; the chord also refuses an active AltGraph). Matched on the physical key, before the terminal shortcuts.
- **`Cmd+W`** in Files mode closes the active file tab (dirty → the workspace confirmation dialog), never a terminal tab.
- **Permission requests while Files is shown**: the cards stay above the centre (for any tab of the task, not only the active one), so an agent waiting for an answer is never hidden by the mode.
- **Handoffs**: open in the external editor works (the workspace calls the same opener as `App.vue`); merge editor and file history are not offered (non-goals).
- **Task gone or archived**: its Files state is disposed with it (`disposeRepo` on its key). Archiving a task with unsaved tabs is confirmed first ("N files have unsaved changes").

### Calls made while writing this (not the maintainer's, to check)

- **Uncommitted** on a file with both staged and unstaged changes keeps today's Working tree | Index switch; a file with staged changes only shows its Index side.
- **`Cmd+W`** goes to the file tab in Files mode from both paths: the workspace's window-level key listener and the native menu's "Close tab".
- **Unsaved tabs** are confirmed before they are lost in every case the workspace controls: archiving a task, closing a repository, a task removed from outside (its worktree gone: the confirmation offers to copy the buffers' paths, since there is nowhere left to save).
- **The watcher on the task's path**: the workspace's existing `refs`/`head` refresh keeps working while Files mode points the watcher at a linked worktree (the watcher already classifies a linked worktree's index, HEAD and the shared refs).
- **The tab store** is keyed by the task path; it cannot collide with the classic panel, since `main.ts` mounts either `App.vue` or the workspace, never both.
- **The new backend wrappers** live in their own module (like `backend-tasks.ts`), so they stay out of the main chunk.
- `gitwandSource` may hold a local (`main`) or remote-tracking (`origin/main`) name; both are used as recorded. It exists only for task worktrees created on a new branch; the rest go to the default-branch rule.

## Testing

- Rust: target resolution (parent, source, default branch via `origin/HEAD`, `main`/`master` fallback, self → upstream, deleted target, no common ancestor, detached HEAD); `task_changes` on a repository with committed, staged, unstaged, untracked, deleted, renamed, binary and conflicted files; the 5,000 cap; `task_file_diff` for a committed-only, an uncommitted-only, a mixed, a renamed, a deleted and an untracked file.
- Parity: `dev:web` routes against the Rust commands on the same fixtures.
- Unit: `planPreview` with the since-start kind; `useTaskChanges` (refresh, stale response dropped, error kept visible, fallback label); the per-task mode memory; the Changes list rows.
- Refactoring: the existing `FileExplorerPanel`, `FileTreePane`, `useFilePreview`, `explorerTabView` and `useFileExplorer` tests pass with no change of expectations.
- `dev:web` QA: a task created by GitWand with an agent that commits (the list keeps the committed files), edit and save from Files mode while Session's terminal keeps running, a stacked branch compared with its parent, the main checkout (unpushed + uncommitted), a repository with no `origin/HEAD`, switching tasks with open files, the classic panel in its three layouts.
- Packaged app (owed, as for the earlier slices): macOS, Windows (path separators in the list and the tab keys), Linux.

## Left to the builder

- Component and command names, the Rust module, the domain in `domains.mjs`.
- The mode shortcut (see above).
- How the core receives its left-pane highlight (the tree's selection follows the active tab today).
- Whether `task_changes` and the numstat run as one or two `git` calls.
