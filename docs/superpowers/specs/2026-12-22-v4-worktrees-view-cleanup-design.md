# v4 — Worktrees view and cleanup (design)

Date: 2026-12-22. Branch: `v4` (read at fa48edbe). Status: **draft, not reviewed by the maintainer.**

Source: `ROADMAP.md`, "v4.0.0 — The workspace":
- **Visibility**: "A worktrees view, sortable and filterable, replacing the modal: branch, dirty count, ahead/behind, last activity, disk use, PR state, env URL, agent status"; "One WIP row per dirty worktree in the Git Tree"; "Recognise worktrees created by other tools […] and identify an agent session by its process, not by the presence of a `.claude/` folder".
- **Cleanup**: "Clean up once the PR is merged […] or after N days inactive, single or batch (Dendreo's `clean --merged`), always through `teardown`" (the merged-PR hint is done; "after N days inactive" and batch are left).
- **Follow-ups from v3.13.0**, and "The list of worktrees kept in memory", left open on 2026-12-15 "as a rendering question".

The PR column reads the workspace PR store of the home screen (`docs/superpowers/plans/2026-12-21-v4-home.md`, `workspace/useWorkspacePrs.ts`), treated here as built.

## Why

After a week with several agents, a repository has fifteen worktrees: some merged, some abandoned, two still running, three made by Claude Code itself. The sidebar answers "what is each task doing now"; nothing answers "which of these can go, and what would I lose". Today that question is answered one worktree at a time, through a window written for v3 that shows four facts and hides two of the ones that matter (untracked files, unpushed commits).

## Goals

1. One view of every worktree of a repository with the facts needed to decide: branch, uncommitted files (untracked included), ahead/behind its upstream, commits on no remote, last activity, PR, agent status, who created it, and disk use on request.
2. Sort and filter it; "inactive for N days" is one of the filters.
3. Remove one worktree or several from it, **always through the existing removal sequence** (guards, processes, snapshot, teardown, registry), with a per-worktree result.
4. Say, on every row and before every removal, when GitWand did not create the worktree.
5. A fact that could not be read is shown as unread, never as zero, and never makes a worktree eligible for cleanup.
6. An agent outside GitWand's terminals is detected by its process.

## Non-goals

- PR number, CI or review state on the sidebar rows (its own spec; this view only reads the store).
- Stopping, pausing or resuming an agent or a run (its own spec). The view never closes a live session in a batch.
- Cleanup that runs by itself, on a timer or at launch; a notification that suggests it.
- Merged-PR hints for forges other than GitHub (`useMergedPrHints` stays GitHub only).
- The classic interface's worktree manager, beyond the two fixes listed in slice 5.
- Cross-worktree conflict prediction (v4.2.0).

## Anti-goals

- **A second removal path.** Nothing here calls `git worktree remove`; the batch drives the same state machine as the dialog.
- **A fake zero**: `git_worktree_status_all` today reports `0 / 0` ahead-behind and `0` modified when its git calls fail (`unwrap_or((0, 0))`, `unwrap_or_default()` in `commands/ops.rs`). The view does not read that command.
- **A read that grows with time**: no polling of every worktree's status, no disk walk that nobody asked for.
- **A total "reclaimable space"**: hard links and APFS clones between worktrees make any sum wrong.
- **Force**: no "Remove anyway", "Stop all" or "Skip hooks" applied to several worktrees at once.

## Approaches considered

1. **A new workspace view fed by one batch read per repository** (recommended). `WorktreesView.vue` (lazy) takes the place of the embedded v3 `WorktreeManager` behind the rail's Worktrees tile. One new read-only command returns every row's cheap facts in one call; disk use is a second command, on request. Removal, single or batch, reuses `createWorktreeRemoval`. Costs one Rust command with its mirror and a view; gives one source for the facts and leaves the classic window alone.
2. **Grow the v3 `WorktreeManager`** with the columns and a batch mode. Less new code, but the component is shared with the classic interface (which must not change), carries v3's forms (the workspace has `NewTaskDialog`), reads `git_worktree_status_all` (anti-goal above) and keeps its own removal dialog instance per row, which a batch cannot drive.
3. **No view: put the facts on the sidebar rows and the cleanup on the home's Quiet section.** Nothing new to open, but the sidebar is the wrong place for nine facts, archived and foreign worktrees have no row to sit on, and it collides with the sidebar-PR spec.

## Design

### What exists and is reused

- **The Worktrees window, slice 7b.** The rail's `worktrees` action (`workspace/toolRail.ts`, `RAIL_ACTIONS`) opens `components/WorktreeManager.vue` through `workspace/ToolWindows.vue`, embedded in the split pane by `RailWindowPane.vue` (modal fallback when the pane has no room), with `remove-externally` so that a removal goes to the workspace's archive (`on.worktreeRemove`). It lists one repository (`open.cwd`), reads `gitWorktreeList` then `gitWorktreeStatusAll`, and swallows a failed status read (`loadStatuses`: "non-critical — silently ignore"). **So the roadmap's "replacing the modal" is already half true: it is no longer a modal in the workspace, but it is still the v3 window.**
- **Ownership.** `$GIT_COMMON_DIR/gitwand/worktrees.json` (`worktree/record.rs`, `WorktreeRecord`) is what "created by GitWand" means; `guard::legacy_owned` adds pre-v3.13 scratch worktrees. `Task.owned` carries it to the front (`TasksSnapshot.owned`, `commands/worktree_tasks.rs`).
- **Guards.** `worktree/guard.rs`, `guard()` → `GuardReport { untouchable, reasons: "locked" | "keep-file" | "other-tool", owned, recorded, teardown_required, branch, lock_reason }`. **Other tools' worktrees are already recognised there**: `OTHER_TOOL_DIRS` (`.claude/worktrees`, `conductor/workspaces`, `.superset/worktrees`) makes an unrecorded worktree untouchable. The roadmap line does not say so.
- **Removal sequence.** `worktree/remove.rs`: `prepare_removal` (guard, stop processes, snapshot; survivors stop it) then `remove_worktree` (guard again, `not-owned:` unless `confirm_not_owned`, `teardown:` unless it ran, was skipped or overridden, `processes:` if any remain, `git worktree remove` with `--force` only when the snapshot exists, prune, branch, record, and the task archived in `tasks.json`). Errors carry a prefix the front can read (`untouchable:`, `not-owned:`, `teardown:`, `processes:`). Front: `composables/useWorktreeRemoval.ts` (`createWorktreeRemoval`, phases `checking … done`), drawn by `WorktreeRemoveDialog.vue`.
- **What the sequence does not look at**: uncommitted files do not block (they are in the snapshot, which is what allows `--force`); **unpushed commits are not checked at all**. The branch is kept unless `delete_branch` is set or the task's branch is an ancestor of its source branch (`merged_task`): so it is not "always kept", but when it is deleted without being asked its commits are all on the local source branch (which may itself be unpushed).
- **What the snapshot does not hold (checked by the editor).** It is `git add -A` in a scratch index (`live_worktree_tree`, `git/snapshot.rs`): tracked changes and untracked files are in it, **ignored files are not** (the module's own test: "an ignored one, which no snapshot ever holds"). `git worktree remove --force` deletes them with the directory, and the restore from Archived cannot bring them back: a local `.env`, a database file, an untracked-and-ignored notes folder. Nothing says so today, in the dialog or anywhere.
- **Archive.** `workspace/useTaskArchive.ts`: an owned task → the removal dialog (own agent lock lifted first); any other linked worktree → hidden only, "never touched"; the main checkout never. `ArchivedSection.vue` restores from the removal snapshot.
- **Locks.** `worktree/agent_lock.rs` (`git worktree lock --reason "GitWand: agent running (pid N)"`), `workspace/useAgentLock.ts`; a stale GitWand lock is lifted by `guard()` (`lift_if_stale`). A locked worktree is untouchable, so a worktree with an agent seen by GitWand already refuses removal.
- **Merged-PR hint.** `workspace/useMergedPrHints.ts` (GitHub, 10 min per task, HEAD must equal the PR's head commit).
- **Processes.** `process_tree.rs`: `list_processes` (`ps`), `pids_with_cwd_under` (`lsof` on macOS, `/proc` on Linux, **nothing on Windows**); `commands/worktree_processes.rs`, `still_running`.
- **Agent status inside GitWand.** `SessionSummary` (`workspace/taskSummary.ts`), `hasAgent(tabs)` in `useTaskArchive.ts` (`agentSeen`, set by `markAgentSeen` from hooks, OSC 7501 and titles, `composables/useAgentStatus.ts`). A background run is a tab of type `run`, so it counts as a live session.
- **`detect_agent_tool`** (`commands/ops.rs`): folder-based, as the roadmap says, but **its only consumer is `agent_session_list`, read only by the classic `AgentSessionsPanel.vue` (`App.vue`)**. The workspace never calls it; the bug is a classic-interface bug.
- **Env URL.** `worktree_url` runs the repository's `url` hook (10 s timeout); the result lives only in memory, in `useWorktreeCreation().states[path].url`, for worktrees created in this app run.
- **WIP row.** `CommitGraph.vue` prepends one virtual `WIP` entry for the repository instance it draws; `GitTreePane.vue` draws the task's own worktree, read-only.
- **PRs.** `prOfTask(task, group, prs)` (`workspace/homeItems.ts`) over `WorkspacePrs.prs`, with `state` (`"reading" | "ready"`) and per-repository `repos[].ok` (home plan, Tasks 5 and 7).

### Decisions (my calls, open to review)

- **D1 — The view replaces the v3 window in the workspace only.** `ToolWindows.vue` renders `WorktreesView` for the `worktrees` action, in the pane and in the fallback modal; same tile, same palette entry, same `KeepAlive` rules (7b). The classic interface keeps `WorktreeManager`. Creation is not in the view: its "New task" button opens `NewTaskDialog` (which already covers a branch and a PR). Prune and Repair stay, as header actions.
- **D2 — Scope: the task's repository, every worktree git lists**, including those the sidebar hides (archived-hidden tasks, shown with their state) and prunable entries (shown as such, with Prune). Archived-and-removed tasks stay in the sidebar's Archived section.
- **D3 — A 360 px pane has no room for nine columns**: a row is two lines (name, branch, status chips / the facts), sorting is a menu, not column heads, and filters are chips. Sort keys: last activity (default, oldest first), name, uncommitted files, size (only once measured). Filters: inactive for N days, PR merged, with uncommitted work, not created by GitWand, agent running. See "Decisions for the maintainer" for the centre-view alternative.
- **D4 — One read for the cheap facts: `worktree_overview(cwd)`.** Per worktree, each fact is `null` when its read failed, with the row's `errors` naming it:
  - `path`, `branch`, `head`, `isMain`, `prunable`, `locked` and `lockReason` (one `git worktree list --porcelain`);
  - `origin`: `"gitwand"` (record), `"gitwand-legacy"`, `"claude-code" | "conductor" | "superset"` (from `OTHER_TOOL_DIRS`, which gains a tool name per entry), else `"unknown"`; `owned`, `keepFile`;
  - `uncommitted` and `untracked` counts: `git --no-optional-locks status --porcelain=v1 -z --untracked-files=normal` (no index refresh written under an agent's feet; untracked files counted, unlike today's `--untracked-files=no`), `conflicted` from the same output;
  - `upstream: { ahead, behind } | null` with `hasUpstream` apart, so "no upstream" and "could not read" differ;
  - `unpushed`: `git rev-list --count HEAD --not --remotes` (commits on no remote-tracking ref); `detachedUnreachable`: detached HEAD whose commit is on no branch, tag or remote;
  - `lastGitActivityMs` (D6);
  - `processes: ProcInfo[]` with a working directory inside it, GitWand and its ancestors left out, from **one** `cwds()` call for all worktrees (not one `lsof` per row), and `processesReadable: false` on Windows.
  Runs under the repository's read lock, worktrees in parallel (as `git_worktree_status_all` does with rayon).
- **D5 — When it is read**: when the view is shown, on its Refresh button, on window focus if the last read is older than 15 s, and after any removal. Never on a timer, never while hidden. Between reads the view shows the read's age when it is over a minute.
- **D6 — Last activity is the newest of three times, and "inactive" needs all of them old.**
  1. git: the mtime of the worktree's `logs/HEAD` (`git rev-parse --git-path logs/HEAD`: commit, checkout, reset, rebase, pull), falling back to HEAD's committer date when there is no reflog. Not the index's mtime (any `git status` may rewrite it) and not a fetch.
  2. files: the newest mtime among the uncommitted and untracked files `status` listed (at most 500 stats; beyond that the count is exact and the time is "at least").
  3. GitWand: now, when the task has a live session; else the newest activity-feed entry of the task (`FeedEntry.at`, kept 7 days).
  A worktree is **inactive for N days** when that newest time is older than N days, it has no live session, and no process runs in it. If time 1 or 2 could not be read, last activity is unknown and the worktree is never "inactive". N is a filter of the view (7, 14, 30, 90 days; default 14), remembered in `localStorage`, not an app setting.
- **D7 — Agent status has two sources that are never merged into one word.** Inside GitWand: the task's `SessionSummary` (status and agents), as the sidebar. Outside: a process in the worktree whose name matches a known agent binary (`processNames` of the agent's entry, `2026-12-22-v4-agent-catalogue-design.md` D1) shows "‹agent› running outside GitWand (pid)"; any other process shows "N processes". On Windows the row says nothing about outside processes and the view says once that they cannot be read there.
- **D8 — PR column**: what `rowPr` returns (`2026-12-22-v4-sidebar-pr-ci-design.md` D1: the store's row through `prOfTask`, else the merged hint of `useMergedPrHints`), the same function as the sidebar row, so the view and the sidebar cannot disagree; `rowPr.ts` is written by whichever of the two is built first. While the store is `reading`: a reading mark; repository not `ok`: "unreadable". **Never "No PR"**: the store holds the 10 latest PRs plus the user's own (every task branch's PR after sidebar-pr-ci slice 2), so absence proves nothing. Non-GitHub repositories get what the poll gives.
- **D9 — Env URL**: shown when this app run knows it (`useWorktreeCreation().states`). Otherwise a row action "Get URL" runs the `url` hook once, under the trusted hash, as creation does. Never run for every row on open: it executes repository code. A service's URL (`worktree_services`, task-environment D3) is a template, not a command: once that slice exists it is shown for every row without running anything.
- **D10 — Disk use is asked for, bounded and labelled.** `worktree_disk_usage(cwd, path)` walks one worktree (no symlinks followed, allocated blocks on Unix, file lengths on Windows, each inode counted once within the worktree), stops at 5 s or 400 000 entries and returns `{ bytes, entries, complete }`. The view measures only on "Measure sizes" or when sorting by size, one worktree at a time, cancellable, stopped when the view is hidden; results are kept in memory for the app run with their time. Unmeasured: a dash; incomplete: "over 1.2 GB". A caption says files shared between worktrees are counted in each.
- **D11 — What blocks a removal.**

  | Fact | Single removal | Batch |
  |---|---|---|
  | main checkout; locked (a live agent lock included); keep file or another tool's directory without a record | refused by `guard()` (unchanged; Unlock offered for a git lock) | row cannot be ticked |
  | not created by GitWand | Remove is offered only as today's two-step confirmation that names it (`confirm_not_owned`); Hide stays the default action | **never** |
  | live session in GitWand, a run in progress, unsaved file tabs | the dialog asks, as today | never |
  | processes outside GitWand | the dialog lists them (Retry / Stop all), as today | never; on Windows, where they cannot be read, the review says so |
  | uncommitted or untracked files | allowed: snapshot first, the count named in the confirmation | not ticked by default; can be ticked; count shown in the review |
  | ignored files, which no snapshot holds (row added by the editor) | allowed, as today; the confirmation now says "N ignored files are not kept" (`git status --ignored --porcelain`, directories collapsed, `null` when unread) | the same sentence per row in the review; never ticked by default when N > 0 (decision 7) |
  | commits on no remote | allowed: the branch is kept (or, for a task branch merged into its local source branch, deleted by the existing `merged_task` rule, its commits staying on that source branch); named in the confirmation | not ticked by default; can be ticked; **the branch is never deleted by a batch**, beyond the existing merged-task rule |
  | detached HEAD on a commit no ref holds | named in the confirmation as "these commits will have no branch" | never |
  | a fact that could not be read | named as unread in the confirmation | never |
  | teardown fails or times out (the time limit is `2026-12-22-v4-task-environment-design.md` D5; a teardown has none today, so slice 2 comes after that spec's slice 1, or one hung teardown holds the whole batch) | the dialog's choices, as today | worktree kept, reported, the batch goes on |

- **D12 — Batch cleanup.** "Clean up…" opens a review listing the ticked rows with what each loses and a single confirm button that states the count. The trust prompt is asked once (one hash per repository). Then, **one worktree at a time**, a headless `createWorktreeRemoval` instance: a fresh `worktree_overview` row check right before it (a row that became dirty, got a session or a process since the review is skipped as "changed since you chose it"), `prepare(false)`, teardown in a read-only tab of the task, `remove` with `deleteBranch: false`, never `removeAnyway`, `teardownSkipped` or `killForeign`. The batch can be cancelled between two worktrees, never inside one.
- **D13 — The result is a list, not a toast.** One line per worktree: removed (restorable from Archived, with its snapshot), or kept with the structured reason from the error prefix (`untouchable`, `not-owned`, `teardown` with its exit code and "Open the log", `processes` with their names, `changed`, or git's message). It stays until dismissed, and a kept worktree keeps its row and its teardown tab. Nothing is retried by itself.
- **D14 — WIP rows in the Git Tree pane.** The pane's graph gets one extra WIP row per **other** worktree of the repository whose `uncommitted + untracked > 0` and whose `head` is among the loaded commits, labelled with the task's name and its count; a click selects that task in Files mode. Read-only, no WIP actions. Data: the last `worktree_overview`, re-read when the pane opens. The classic Git Tree is unchanged.
- **D15 — "The list of worktrees kept in memory": close it without a cache.** `useTasks` already keeps the groups in memory for the app run; the measured start is 0.36–0.45 s to the first row (QA speed slice). The remaining rule is the one the classic manager breaks ("No worktree" while loading): **not read yet is not empty**. The sidebar and the view show a repository's reading line until its first listing answers, and "no worktree" only after a listing that returned none.

### Shape of the code (builder may adjust)

- Rust: `worktree/overview.rs` (the row, `origin`, the status and activity reads) and `worktree/disk.rs`; commands `worktree_overview(cwd)` and `worktree_disk_usage(cwd, path)` in `commands/worktree.rs`. `cwd` through `canonical_cwd` (`safe_repo_path`); `path` through `worktree_arg` then `guard::listed`, so only a path git lists for this repository is ever walked. Git arguments as arrays.
- `backend.ts` wrappers (`worktreeOverview`, `worktreeDiskUsage`); `commandRegistry.ts`: `/api/worktree-overview`, `/api/worktree-disk-usage`; `dev-server.mjs` mirrors both with the async spawn (QA speed slice rule). Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route. Both take `cwd` as a `RepoDir` if `2026-12-22-v4-ipc-scoping-removals-design.md` S2 has landed.
- Parity: `worktree_overview` on a fixture with a clean, a dirty-with-untracked, a detached, a locked and a no-upstream worktree, comparing every field but times and processes; `worktree_disk_usage` on `entries` and `complete`.
- `workspace/worktreeRows.ts` — pure: overview + groups + summaries + PR store + merged hints + URL states → rows; sort, filters, `inactive(row, days, now)`, `batchEligibility(row)` → `{ tickable, tickedByDefault, reasons[] }`.
- `workspace/useWorktreeOverview.ts` — the reads of D5, the size queue of D10.
- `workspace/worktreeCleanup.ts` — the batch runner of D12 over injected removal deps; `workspace/WorktreesView.vue`, `workspace/WorktreeCleanupReview.vue`.
- `ToolWindows.vue`, `toolWindows.ts` (handlers), `GitTreePane.vue` / `useTreePaneRepo.ts` (D14), `TaskSidebar.vue` (D15).
- `map/domains.mjs`: new files in the workspace domain, `FATES` for the two `.vue`; strings in `locales/workspace/<code>.ts` (5 languages).

## Failure and edge cases

- A worktree whose directory is gone: listed as prunable, Prune only; never in a batch.
- `tasks.json` unreadable (`registryError`): the view lists from git, ownership still comes from `worktrees.json`; batch is disabled and says why (a removal could not archive its task).
- Two GitWand instances on one repository: the other's agent lock makes the row untouchable; the registry lock already serialises writes.
- The selected task is removed by a batch: `useTaskArchive.removalDone` rules apply (the main task is selected).
- A removal fails after the snapshot: the snapshot stays (as today) and the result line names it.
- The main checkout opened through a linked worktree: `outsideCwd` logic of `useTaskArchive` gives the `cwd`.
- Clock skew or a restored backup makes mtimes old: last activity is a hint for a filter, and a batch still excludes everything D11 lists, so a wrong time alone removes nothing that has unsaved work unticked.
- An app restart loses the feed-based time only for entries older than 7 days; times 1 and 2 are on disk.

## By agent, by OS

- **Claude Code**: makes its own worktrees under `.claude/worktrees/` and locks them (ROADMAP, "Cleanup"); they show as "Created by Claude Code", untouchable when unrecorded. Its process name when installed through npm may be `node`: the outside-GitWand match is **to verify in a spike** for each agent (`ps -o comm=` of a running `claude`, `codex`, `opencode`, `vibe`).
- **Codex, OpenCode, Vibe**: no worktree directory of their own is known to GitWand's constant; **to verify in a spike** before adding any. Status inside GitWand as today (OSC 7501 for Codex and OpenCode).
- **Conductor, Superset**: the two directory layouts in `OTHER_TOOL_DIRS` date from v3.13 and were not re-checked here: **to verify** against their current releases.
- **macOS**: `lsof` once per overview; its cost with many processes is to measure. **Linux**: `/proc`. **Windows**: no outside-process read (D7, D11), sizes from file lengths, path keys through `record_key` (case and separators) by way of the one key helper `2026-12-22-v4-commit-identity-design.md` D6 defines, pid liveness as the tasks slice.

## Constraints

AGENTS.md: no interpolated git commands; `safe_repo_path`; wrappers in `backend.ts`, registry entry and route for both commands; Composition API, logic in pure modules; workspace strings only in the five workspace dictionaries; map declaration. Workspace rules: buttons not pill-shaped, no placeholders, lazy code, main chunk unchanged (1 027 KB budget), total raised to the measured value and reported.

## Proposed slices

1. **The view, read-only**: `worktree_overview`, rows, sort and filters (inactivity included), PR and agent columns, origin labels, D15. Replaces the v3 window in the workspace.
2. **Removal**: single from the view (existing dialog), the batch review, runner and result (D11–D13).
3. **Disk use** (D10).
4. **WIP rows in the Git Tree pane** (D14).
5. **Classic fixes** (3.x "fixes only" track): `agent_session_list` lists a worktree for a live agent process or an `OTHER_TOOL_DIRS` location instead of a `.claude/` folder; `WorktreeManager` shows loading, not "No worktree", before its first listing; removed worktrees leave the Recent list. "Restore as worktree opens a tab" is already true in the workspace (`useTaskArchive` lists, selects and sets up the restored task); the Rebase-mode button label belongs to the merge-back dialog and is not taken here.

## Left to the builder

Row layout and copy; the exact git form for the reflog time; rayon bounds; whether `OTHER_TOOL_DIRS` becomes a table of `(name, components)`; where the batch's teardown tabs are listed; the keyboard model of the list; whether the size walk is one command per worktree or a channel.

## Tests

- Rust, real repositories: each `origin`; untracked files counted; `upstream` null versus no upstream; `unpushed`; `detachedUnreachable`; a failed read yields `null` and an `errors` entry (a corrupted worktree git dir); activity times; the disk walk's cap, symlinks and hard links.
- `worktreeRows.ts`: every row of D11's table for `batchEligibility`; `inactive` with each time unknown; sort stability with unknown values last; the PR column's four states.
- `worktreeCleanup.ts`: goes on after a failure; the pre-removal recheck skips a changed row; cancel between items; never passes `removeAnyway`, `teardownSkipped`, `killForeign` or `deleteBranch`.
- Parity as above; `commandRegistry.test.ts`, `appMap.test.ts`.

## QA owed (dev:web, then Tauri)

On `devlint/gitwant-git-tests`: twelve worktrees (clean merged, dirty, untracked only, unpushed, detached, locked by hand, one under `.claude/worktrees/`, one made with `git worktree add`, one with `claude` running in an outside terminal, one with a failing teardown); every sort and filter; a batch of five with one failing teardown and one made dirty after the review; restore of a batch-removed task; sizes with a large `node_modules`, cancelled mid-walk; the PR column while reading and with a failed repository; WIP rows in the pane; 360 px pane and the modal fallback; both themes; EN and FR. Tauri: the same on packaged macOS, the outside-process line on Linux, Windows for the unread-process wording, sizes and path case.

## Decisions for the maintainer

1. **Pane or centre?** Recommended: stay in the split pane (recorded in ROADMAP: "Every rail window in the right column, not a modal (decided by the maintainer, 2026-12-14)"), with two-line rows. Otherwise: a centre view like the home, with real columns and all open repositories at once; D2 and D3 change, and the view becomes a selection state as the home is.
2. **May a batch remove dirty or unpushed worktrees?** Recommended: yes when ticked by hand, never ticked by default, snapshot always, branch always kept. Otherwise (clean and pushed only): D11's two rows become "never", and Dendreo-style `clean --merged` is all the batch does.
3. **Worktrees GitWand did not create.** Recommended: never in a batch; single removal keeps v3.13's named confirmation. Otherwise (hide only, as the tasks slice words it, "never touched"): the view offers Hide alone for them, which is stricter than the classic manager today.
4. **Default N and no suggestion.** Recommended: 14 days, a filter only; GitWand never suggests a cleanup. Otherwise: a count on the rail tile or a line in the home's Quiet section, which needs the overview read without the view open (D5 changes).
5. **Classic `agent_session_list` (slice 5).** Recommended: fix it by process, as the roadmap asks. Otherwise leave the classic panel as it is (3.x rule: fix only what v4 will not rewrite) and strike the line.
6. **Close "the list of worktrees kept in memory" without a cache (D15).** Otherwise: persist the last listing per repository and draw it dimmed until the read answers, which shows for under half a second and can show a task that no longer exists.
7. **Ignored files are lost on removal, today and in a batch (added by the editor; affects 3.x too).** Recommended: say it with a count in the confirmation and the review, and never tick such a row by default. Otherwise: (a) put ignored files in the removal snapshot, which can mean gigabytes of `node_modules` in the object store; or (b) keep today's silence, where "restorable from Archived" is true for everything but them.
