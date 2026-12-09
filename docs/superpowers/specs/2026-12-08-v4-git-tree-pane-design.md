# v4 — The Git Tree in a split pane (thirteenth slice)

Date: 2026-12-08. Branch `v4`. Follows the twelfth slice (identity, tool rail, palette:
`2026-12-08-v4-workspace-identity-design.md`), which reserved the rail's upper group for
the views.

## Intent

The maintainer's finding behind slices 12–14: the v4 workspace lost GitWand's identity and
the v3 instruments. Slice 12 brought back the brand, the six windows and the palette. This
slice brings back the most recognisable v3 view, the **Git Tree** (`CommitGraph`), next to
the task rather than instead of it: you watch the history of the task's worktree while its
agent works in the terminal beside it.

Read-only in this slice. Acting on the graph (checkout, reset, tag, cherry-pick…) is the
fourteenth slice, weighed against an agent working in the worktree.

## Decisions (maintainer, 2026-12-08)

- The pane is a **split to the right of the task**, between the task's centre and the rail;
  the task (Session, Files or Integration) stays visible on its left.
- The graph shows the **whole repository, as in v3**, with the existing branch filter set to
  **"current branch" by default** (`logBranchFilter = "current"`); the user can switch to
  "all". The current branch is the task's worktree's.
- Data source: **approach 1 — one `useGitRepo` instance for the pane**, on the task's
  worktree. Faithful to v3, no duplicated log/filter/paging logic, already in the main chunk.
- A commit opens **its diff in the pane** (`CommitDiffViewer`, all its files), replacing the
  graph, with ✕ back to the graph — **in one click** (maintainer, 2026-12-09, option a). v3
  takes two steps (the commit shows a file rail, a file opens the diff); the pane, narrow,
  skips the file rail on purpose.

## Approaches considered

1. **Reuse `useGitRepo`, one instance per open pane** — chosen. Paging, both filters,
   branches, stashes, commit diffs and the "current branch" logic come as v3 has them. Cost:
   it holds more than the graph needs (status, file diff); it must be refreshed on the
   task's watcher events. If that cost shows, move to 3 in a dedicated slice.
2. **A light workspace loader (`useTaskGraph`)** calling only log, branches and stashes —
   leaner, but copies `useGitRepo`'s paging and filters, which would drift.
3. **Extract the log/graph part of `useGitRepo`** into a module shared by v3 and the
   workspace — cleanest long-term, but touches v3's core in a slice meant to add optional
   props only.

## Goals

- A **Git Tree** button in the rail's **upper group** (above the six actions, separated by a
  rule), a toggle with a pressed state (`aria-pressed`). Same 32 px icon button as the six;
  the `tree` icon from slice 12's `ToolIcon` set. Disabled under the same rule as the rail
  (no task, or a task in error), with its reason reachable (`aria-disabled`, as slice 12).
- A **palette entry** "Git Tree" (`view:tree`) that toggles the pane, listed with the rail
  actions, with its icon.
- The **pane**: header (title "Git Tree", the filter controls `CommitGraph` already draws, a
  ✕ that closes the pane), body = `CommitGraph` for the task's worktree.
- **Open/closed is per task**: switching tasks shows each task's own state. In memory only,
  like the task's mode (`useTaskMode`, module-level, until the app restarts); forgotten for a
  task that leaves the list, as `forgetTaskModesExcept` does (my call).
- **Width**: 45 % of the centre at first, minimum 360 px, a draggable separator (pointer and
  arrow keys, like the sidebar's), one width stored for every task
  (`localStorage`, clamped, pattern of `useFilesModeWidth.ts`). The task side keeps a
  minimum too (my call: 360 px); below the sum, the pane takes what is left over the task's
  minimum.
- **Commit click** → `CommitDiffViewer` in the pane for that commit (all its files, scrolled
  from the top), ✕ back to the graph at the same scroll position. One step, no file rail
  (decision above). The diff mode toggle (unified / split) is the viewer's own, as in v3.
- **Multi-selection → combined diff** (`open-combined`, `CombinedDiffView`) stays: it only
  reads. ✕ back to the graph.
- **WIP row** → switches the task to **Files** mode (its changes are there).
- **Load more** at the bottom, as v3 (`load-more` → `loadMoreLog`).
- **Refresh** (my call, after the builder check): the pane reloads its log, branches,
  stashes and status on (1) the workspace watcher's `refs` / `head` events, (2) output in the
  task's terminal — the hook `sessions.setMutationHandler` already used to refresh the task
  list, debounced — since an agent's commit or checkout in a linked worktree moves only
  `.git/worktrees/<name>/HEAD`, which no watched kind covers, and (3) the window regaining
  focus. Not on plain file changes. `watchedFolderFor` is not changed. With the live watcher
  setting off, (2) and (3) remain. Only the **visible** pane refreshes (performance
  invariants); the WIP counts are as fresh as those moments.
- **Read-only**: a new optional prop on `CommitGraph`, `readOnly?: boolean` (default false,
  v3 unchanged). When true: no context menu on rows, refs, tags or stashes; no double-click
  checkout (row or branch); no WIP inline actions (stash, quick stash, discard); no
  pin/unpin, stack/unstack/restack, delete, merge, rebase, force-push, bisect, edit, split,
  create-issue, view-on-forge from the graph; no scope chip. What stays: selecting a commit, multi-select +
  combined diff, the filters, search, load more, scrolling, hover details.
- All new strings through `tw()` in the five workspace dictionaries.

## Non-goals

- Any action that writes (fourteenth slice), including tagging a commit.
- PRs and the Dashboard in the pane (fourteenth slice).
- A "every task's branch against the target" filter (ROADMAP's instrument line) — later, as a
  filter of this pane.
- The pane in the classic interface (unchanged).
- Showing several views at once in the pane.

## Anti-goals

- A pane that fetches from the network on open: `useGitRepo.openRepo` starts a
  `fetchRemote()`; the pane must not (it reads local refs only; fetching stays the user's
  or Integration's act).
- One `useGitRepo` per task kept alive in the background: N tasks would mean N graphs
  refreshing. At most one live instance, for the selected task's open pane.
- Any change to v3's behaviour: every `CommitGraph` / `useGitRepo` change is optional and
  inert when unused.
- A main-chunk increase beyond the 1021 KB budget (margin ~149 B): the pane, its loader and
  its strings live in the workspace's lazy chunk; `CommitGraph` and `CommitDiffViewer` are
  loaded lazily by the pane (`defineAsyncComponent`).

## The how, as far as decided

- **Instance lifecycle** (my call): the pane owns one `useGitRepo()` created when a pane is
  shown for the selected task and pointed at that task's path; switching to another task
  with an open pane re-points it (fresh state, the other task's path); closing the last
  shown pane disposes it (effect scope). Opening sets the folder and loads log, branches,
  stashes and status **without** `fetchRemote` — through the
  `readOnly` option of `useGitRepo`, v3's call unchanged.
- **No v3 side effects** (my call, after the builder check): the pane's instance ignores the
  classic monorepo scope (`useWorkspaceScope`, a v3 singleton — not applied as a pathspec, not
  watched) and does not run the force-push divergence probe (no git spawn, no
  `gitwand:fpp:*` write). Both through the single `readOnly` option of `useGitRepo`, inert for v3.
  `readOnly` also hides `CommitGraph`'s scope chip (its ✕ calls `clearScope()`, a write).
- **Filter default**: the pane's instance starts with `logBranchFilter = "current"` (the pane sets
  it itself before any load); v3 keeps "all".
- **Feeding `CommitGraph`**: the props v3 passes from `useGitRepo` (`commits`,
  `selectedHash`, `currentBranch`, `branches`, `stashes`, `repoStats`, `hasMore`,
  `loadingMore`, filters, `cwd` = task path). Props that come from App-level features
  (`branchPrs`, `aiTaskBranches`, `worktreeBranches`, `pinnedBranches`, `submoduleChanges`,
  fork point, hidden count, WIP summary) are left out or given the cheapest equivalent the
  workspace already has; none is required for a read-only graph. The builder lists which
  ones are passed.
- **Handled emits**: `select-commit` (diff), `open-combined`, `change-view` ("changes" →
  Files mode), `load-more`, `load-branches`, `set-log-branch-filter`,
  `set-log-author-filter`, `view-anchor` (if needed for reload depth). Everything else is
  unreachable under `readOnly`.
- **Layout**: the workspace grid becomes sidebar | resizer | centre | pane-resizer | pane |
  rail when a pane is open; the Requests and Activity panels stay anchored inside the
  centre, left of the pane.
- **Rail model**: slice 12's `RailState` / `visibleRailActions` gain the upper group's
  `tree` entry; the keyboard model (one tab stop, arrows across both groups, disabled
  buttons focusable) covers it.
- **Shortcut**: none new in this slice (my call; the palette and the rail suffice).

## Constraints

- Project rules: AGENTS.md, `apps/desktop/src/CLAUDE.md`, `apps/desktop/CLAUDE.md`
  performance invariants (no unconditional poll, no deep watchers on the log, lazy panels).
- New files under `apps/desktop/src` declared in `map/domains.mjs` (`shell` domain; `.vue`
  files get a FATES entry).
- No pill radius; tokens only.
- Bundle: main ≤ 1021 KB; total budget 5239 KB — an increase is put to the maintainer, not
  edited in `perf/bundle-check.mjs`.
- Tests: pure modules unit-tested; components with createApp/h and teardown; real git repos
  where git is involved.

## Left to the builder

- The exact way `useGitRepo` opens without fetching and starts on "current".
- Which App-level props get a workspace equivalent.
- How the scroll position is kept when returning from a diff.
- The pane header's exact markup, within the tokens and the slice-12 look.

## QA owed

- `dev:web` on `devlint/gitwant-git-tests`, light and dark: open/close from the rail and the
  palette; per-task state; resize; a commit's diff and back; combined diff; WIP → Files;
  "current" by default and "all"; a commit made in the task's terminal of a linked worktree appearing (live watcher on and off); no context
  menu, no checkout on double-click; no fetch on open (network log).
- Tauri and Windows/Linux, as for the previous slices.

> Note (2026-12-09): the API changed during the slice to fit the main-chunk budget. The
> shipped one is `useGitRepo({ confirm?, readOnly? })` (no `ignoreScope`, `forcePushProbe`,
> `initialBranchFilter` or `openRepo(path, { fetch })`); the pane sets
> `logBranchFilter = "current"` itself before any load, and `clearSelectedCommit` lives in
> `src/workspace/useTreePaneRepo.ts`.
