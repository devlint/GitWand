# v4 workspace, fourth slice: tasks (names, archive, merged PR, lock) — design

_2026-12-03. Follows the permission requests slice (509795b8, merged locally). Roadmap: v4.0.0 › The environment › "A task is not a worktree" (from Paseo, 2026-12-02), and v4.0.0 › Cleanup._

## Intent

The workspace sidebar today is `git worktree list`, re-read on every refresh: one row per worktree, nothing remembered but the selected path. A task has no name of its own, cannot be put away, and the only way to remove a worktree is the classic interface. This slice makes the task the workspace's unit with a life of its own: a **name**, an **archive** that ends it (and removes the worktree GitWand created, through the v3.13 removal sequence), a hint when **its PR is merged**, and a **lock** on its worktree while an agent runs in it, so another tool cannot remove it underneath.

Why now: the roadmap note says to settle "one task, one worktree" before more slices build on it. Three slices already key on the worktree path (rows, sessions, statuses, permission requests); Files mode, guardrails per task and status surviving a restart all need tasks that exist beyond a `git worktree list`.

## Decisions (maintainer, 2026-12-03)

- **No shared worktrees.** Asked when he would want two tasks in one folder, the maintainer could not name a case. A task is a name plus **one** place; a place has at most one task. Every task still gets an id of its own, so sharing can come later without a migration of keys.
- **An archived task stays hidden**, even when its worktree is still there on the next launch (a worktree another tool created, which GitWand never removes).
- **Merged-PR hint and the lock while an agent runs are in this slice** (roadmap Cleanup).
- **The registry lives in the repository**: `$GIT_COMMON_DIR/gitwand/tasks.json`, next to the v3.13 `worktrees.json`, written by Rust (approach C' below).

## What exists (2026-12-03, main 509795b8)

- `workspace/useTasks.ts`: tasks derived from `gitWorktreeList` per open repository; bare and prunable entries left out; main first; keyed by **path**; selection stored in `localStorage` (`gitwand-workspace-selected-task`); a task gone from the listing has its terminal scope disposed.
- `src-tauri/src/worktree/record.rs`: `$GIT_COMMON_DIR/gitwand/worktrees.json`, the worktrees GitWand created (this is what "owned" means); `record_key` folds Windows spellings; a process-wide `Mutex` serializes read-modify-write.
- `src-tauri/src/worktree/guard.rs`: `worktree_guard` → `GuardReport { untouchable, reasons: locked | keep-file | other-tool, owned, recorded, teardown_required, branch, lock_reason }`. A git lock makes a worktree untouchable; `worktree_unlock` is the only action offered.
- `composables/useWorktreeRemoval.ts` + `components/WorktreeRemoveDialog.vue`: the v3.13 sequence (guards → trust prompt → close tabs, stop processes, snapshot → teardown in a read-only tab → `worktree_remove` with `delete_branch` option). Its terminal host is registered by `App.vue` only (`registerRemovalHost`).
- `snapshot_restore_as_worktree(cwd, id, name?)`: recreates a removed worktree from its removal snapshot.
- `gh_branch_pr(cwd, branch, "merged")` (v3.14): the merged GitHub PR of a branch, REST through the stored token or `gh`; GitHub only.
- Agent status (second slice): per session, `useAgentStatus`; sessions are listed per scope path in `useTerminalSessions`.
- `dev:web` mirrors `worktree-create`, `worktree-guard`, `worktree-remove-prepare`, `worktree-remove`.

## Goals

1. A task has a **name**, set at creation (the "New task" dialog already asks one) or by renaming any task; the row shows the name, and the branch under it when they differ. Without a name, the row is what it is today.
2. **Archive** from the task row:
   - **Worktree GitWand created** (recorded): the v3.13 removal sequence, in the workspace, with its dialog. Once removed, the task is archived and keeps its name and the removal snapshot id.
   - **Any other linked worktree**: the task is hidden; the worktree is not touched.
   - **The main checkout**: no archive.
   - Live sessions in the task: the confirmation says so; archiving closes them.
3. An **Archived** section per repository, collapsed, at the end of its group: name or branch, archived date, and **Restore**: a hidden task comes back if its worktree is still listed; a removed one is recreated from its snapshot (`snapshot_restore_as_worktree`) and comes back active with its name. A removed task whose snapshot is gone shows that, with **Forget** only.
4. **Tasks survive a restart**: names and archived state are read back; worktrees that appeared meanwhile are new tasks; worktrees gone meanwhile (outside GitWand) drop their active task.
5. **Merged PR**: a task whose branch has a merged GitHub PR shows "PR #N merged" on its row with **Archive** and **Dismiss**. Never archived automatically.
6. **Lock while an agent runs**: GitWand runs `git worktree lock --reason "GitWand: agent running (pid <pid>)"` on a linked worktree as soon as one of its sessions has an agent, and unlocks when the last one ends. It never touches a lock it did not set.

## Non-goals

- Several tasks in one worktree; attributing changed files to a task.
- Sessions or agent status surviving a restart (this slice persists tasks only).
- A task in a place that is not a worktree of an open repository (a task with no folder).
- Merged-PR hints for GitLab, Azure, Bitbucket, Gitea (they come with "One interface for the forges").
- Cleanup after N days inactive, batch archive.
- Any change to the classic interface's worktree manager, beyond what sharing the registry implies (it ignores `tasks.json`).

## Anti-goals

- **Archiving never removes what GitWand did not create**, and never removes anything without the v3.13 guards, snapshot and confirmation.
- **Nothing is archived on its own**: a merged PR, a vanished branch or a timeout only suggests.
- **A lock GitWand did not set is never lifted** by this slice's automation, and a stale GitWand lock never outlives a launch.
- **A failed or unreadable `tasks.json` never hides a task**: the sidebar falls back to today's listing (every worktree active, no names) and says so once.

## Constraints

- Same rules as `worktrees.json`: in the common git dir (shared by every worktree of the repository), never committed, written by Rust only, read-modify-write under a process-wide lock, written atomically (temp file + rename). Keys through `record_key`.
- The `dev:web` mirror reads and writes the same file with the same shape; parity tests cover the shape and the reconciliation.
- Main bundle: 1,039,032 bytes for a 1,015 KB budget (328 bytes left). The workspace is a lazy chunk; nothing of this slice goes into the main chunk except what `backend*.ts` wrappers already put there. If the bundle check fails, the budget is raised in this slice with the measured figure, and the roadmap notes it.
- Every user-visible string in the 5 workspace locales (`locales/workspace/*.ts`).
- AGENTS.md rules apply (commands registered in `commandRegistry.ts`, `map/domains.mjs` entries).

## Approaches considered

- **A. One JSON file in the app's data directory**, keyed by repository path. Keeps everything in one place, but splits one truth in two (ownership in the repository, name and state in the app), and a moved repository loses its tasks.
- **B. The webview's `localStorage`**. Fastest to write; Rust cannot read it (lock, hooks, tray, future restart survival), `dev:web` has another origin, clearing site data wipes tasks.
- **C'. `$GIT_COMMON_DIR/gitwand/tasks.json`, written by Rust** — **chosen**. GitWand already writes `worktrees.json` there (v3.13), so it sets no new precedent; names and state sit next to ownership, follow a moved repository, and need no repository-path key.

## Design

### The registry (`src-tauri/src/worktree/tasks.rs`)

```json
{
  "version": 1,
  "tasks": [
    {
      "id": "t_8f3c…",
      "path": "/Users/…/.worktrees/fix-pdf",
      "name": "Fix PDF export",
      "state": "active",
      "createdAt": 1764750000,
      "archivedAt": null,
      "removed": false,
      "snapshotId": null,
      "dismissedPr": null
    }
  ]
}
```

- `id`: random, assigned when the entry is created. `path`: the worktree path as git lists it, compared through `record_key`. `state`: `active` | `archived`. `removed`: archived by removal (the worktree is gone). `snapshotId`: the removal snapshot. `dismissedPr`: the merged PR number the user dismissed (a later, different merged PR shows again).
- The main checkout has an entry too (it can be named), never archived.
- Unknown fields are kept on rewrite; an unknown `version` is read-only (the sidebar falls back, see Anti-goals).

**Reconciliation** (`tasks_sync(cwd, listed paths) → Task[]`, one call per listing): every listed, non-bare, non-prunable worktree with no entry gets an active entry; an active entry whose path is not listed is dropped; an archived entry is kept whether or not its path is listed (a hidden foreign worktree stays hidden — maintainer's decision). A worktree **created by GitWand** at a path that has an archived entry replaces that entry with a new active one (creation passes the name). Archived entries are capped at the 100 most recent per repository.

**Removal from anywhere archives** _(designer's call)_: every removal of an owned worktree, whichever surface asked for it (the workspace, the classic worktree manager, an AI task's close, the Git Tree, the cleanup after a merge-back), archives its task with `removed: true` and the snapshot id, **in Rust's `worktree_remove`**, in the same locked section that drops the record. Otherwise reconciliation would drop the entry and lose its name and the snapshot Restore needs. Invisible to the classic interface (it ignores `tasks.json`).

**One registry, two open groups** _(designer's call)_: when the main checkout and one of its linked worktrees are open as two repositories, both read the same `tasks.json`. The Archived section and the merged-PR checks belong to one group only: the main checkout's when it is open, else the first open group of that repository.

**Commands**: `tasks_sync`, `task_rename(cwd, id, name)` (empty name clears it), `task_archive(cwd, id, { removed, snapshotId })`, `task_restore(cwd, id)` (hidden → active when listed), `task_forget(cwd, id)`, `task_dismiss_pr(cwd, id, number)`. `worktree_create` and `snapshot_restore_as_worktree` take the task name and write the entry in the same locked section as the record.

### Sidebar (`useTasks.ts`, `TaskRow.vue`, `TaskSidebar.vue`)

- `useTasks` keeps listing worktrees, then passes the listing through `tasks_sync`; `Task` gains `id`, `name`, `owned` (recorded). Selection and terminal scopes stay keyed by path (one task per place), so sessions, statuses and permission requests are untouched; the stored selection moves to the task id, with the path as fallback.
- Name at creation _(designer's call)_: the New task dialog's input, as typed ("Fix PDF export"), is the task's name; Rust still derives the branch and folder slug from it. The row shows the name, and the branch under it only when the branch is not the slug of the name (a renamed task, a restored one, or one whose branch was changed in a terminal).
- Row: name (or today's label), branch under it as above. Row actions (context menu and a "…" button, keyboard reachable): **Rename** (inline field), **Archive** (absent on the main checkout).
- Archived section: collapsed by default, count in its header, one line per archived task with **Restore** / **Forget**.
- `tasks_sync` fails or the file is unreadable: today's rows, no names, no Archived section, one error line in the shell ("Tasks could not be read: …"); archiving and renaming are disabled until a sync succeeds.

### Archive

- **Owned worktree**: `useWorktreeRemoval` with a workspace removal host (teardown tab in the task's own surface, `disposeScope`/`disposeCwd`, no classic repo tabs to close), and `WorktreeRemoveDialog` mounted in the workspace chunk. This process's own lock (see Lock below) is lifted right before the dialog opens, since the dialog's guard runs as it opens and would refuse a locked worktree (controller ruling, 2026-12-03); if the dialog closes without removing while an agent still runs there, the lock is set again. Any other lock refuses as today (Unlock offered). On success: `task_archive({ removed: true, snapshotId })`, then the selection moves to the repository's main task. Cancel or failure: nothing archived.
- **Other worktree**: a confirmation only when it has live sessions ("2 sessions will be closed"); sessions closed, `task_archive({ removed: false })`. The worktree, its lock and its files are untouched.
- **Restore** of a removed task: `snapshot_restore_as_worktree(cwd, snapshotId, name)`, then setup as after a creation; the entry becomes active, at the new path. _(Designer's call)_: v3.13's restore always makes a new branch `restore/<slug>`, even when the original branch was kept; this slice keeps that behaviour, so a restored task is on that new branch (shown under its name), and its merged-PR hint follows the new branch. Bringing the original branch back is left for later.

### Merged PR

- Checked for active, non-main tasks with a branch other than the repository's default branch, in repositories whose origin is GitHub, at most once every 10 minutes per task, only while the window is focused, at most 2 requests at a time. Result kept in memory.
- Merged and not dismissed for that number: the row shows "PR #N merged" with **Archive** (the archive flow above) and **Dismiss** (`task_dismiss_pr`). A failure (no `gh`, no token, offline) shows nothing and is retried at the next interval.

### Lock while an agent runs (Rust)

- "Has an agent" _(designer's call)_: a live session in the task's scope where an agent has been seen (`agentSeen !== null`) and whose status is not `exited` — agent tabs and a `claude` typed in a shell once detected alike. A plain shell (status `unknown`, no agent seen) never locks.
- **Several GitWand processes** _(designer's call)_: nothing prevents two instances (or the desktop app and `dev:web`) from having one repository open, so the lock carries its owner: reason `GitWand: agent running (pid <pid>)`. Each process lifts only locks with its own pid. Stale cleanup lifts a GitWand-shaped lock only when that pid is no longer alive.
- On the first such session in a linked worktree: `git worktree lock --reason "GitWand: agent running (pid <pid>)"` unless already locked (by anyone). On the last one ending: unlock only if the current lock reason is exactly this process's. Main checkout: never (git cannot lock it).
- At launch and on each `tasks_sync`, and in the worktree guard (`worktree_guard`, the removal and merge-back guards) before its verdict: a worktree locked with a GitWand reason whose pid is not alive is unlocked (crash, killed app); a lock of this process with no live agent session is unlocked too (by the front's watcher, which also lifts the locks it set when the workspace closes or switches interface).
- The front reports agent presence per path (`worktree_agent_lock(cwd, path, active: bool)`); Rust owns the reason check. In `dev:web`, the same through the mirror.

### `dev:web`

Mirror of every command above in `dev-server.mjs`, same file, same shape. Parity tests: reconciliation cases, rename/archive/restore round trips, the lock reason rule.

## Testing

- Rust unit: reconciliation (new, gone, archived-hidden, re-created at an archived path, cap), atomic write, unknown fields kept, unknown version read-only, Windows path keys, lock/unlock reason rule, stale lock cleanup.
- Front unit: `useTasks` with names and fallback on sync failure; row actions; archive flows (owned, foreign, main absent, live sessions); archived section; merged-PR scheduling (interval, focus, concurrency, dismiss).
- Parity: `tasks.json` shape and reconciliation, lock rule.
- `dev:web` QA with a real repository: name at creation, rename, archive an owned worktree (teardown, snapshot), restore it, archive a foreign worktree and relaunch (stays hidden), a merged PR on the QA repository (devlint/gitwant-git-tests), `claude` in a worktree → `git worktree list` shows the lock, exit → unlocked, kill the dev server with an agent running then restart → unlocked.

## Left to the builder

- Row actions' exact UI (context menu + "…" button) within the existing button system.
- Id format; atomic write mechanics; how the lock presence is debounced (a session flipping working/idle must not lock/unlock repeatedly).
- How the workspace mounts `WorktreeRemoveDialog` and registers its host without disturbing the classic one (both may exist in one run).
