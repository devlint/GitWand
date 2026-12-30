# v4 — The task's pull request in the split pane (fourteenth slice)

Date: 2026-12-09. Branch `v4`. Follows the thirteenth slice (the Git Tree in a split pane:
`2026-12-08-v4-git-tree-pane-design.md`), which built the pane, its width, its separator and
the rail's upper "views" group.

## Intent

Slices 12–14 bring the v3 instruments back into the workspace. This slice brings back the
pull request, but only **the task's own**: beside the task, you read its PR and its review
comments while the agent works in the terminal, and you answer the reviewers without leaving
the task.

The maintainer's words (2026-12-09): "voir la PR de la tâche et ses commentaires de review".

## Decisions (maintainer, 2026-12-09)

- The pane shows **the task's PR**: the one whose head is the task's branch. It does not list
  the repository's PRs.
- **Option B without "apply"**: you read the PR and its review threads, you reply, resolve or
  unresolve a thread, and comment, as in v3. **Applying a review suggestion is out**: it writes
  in the worktree where the agent works.
- **Option C ("send to the agent")**, a button that hands one or every unresolved comment to the
  task's agent session, is **the next slice**, not this one.
- **The Dashboard is postponed** (it shows only repository-wide data: README, contributors,
  stats). The Git Tree's context-menu actions, also listed for slice 14 in the ROADMAP, are
  postponed too.
- **Approach A**: v3's `PrDetailView`, as it is, on **its own `usePrPanel` instance** created
  by the pane on the task's worktree and provided to it under `PR_PANEL_KEY`, the way the Git
  Tree pane has its own `useGitRepo`.

## Approaches considered

- **A. Re-use `PrDetailView` with a pane-owned `usePrPanel` instance** — chosen. Keeps
  everything that already works (review threads on the diff, reply, resolve, Checks,
  Intelligence, the cache), the same rule as slice 13 (v3 components taken as they are). Its
  cost: `usePrPanel` lives in the main chunk (about 61 bytes of margin); any option added to
  it is paid there.
- **B. A light pane component of the workspace's own**, loading the PR and its comments
  through `backend.ts` and re-using v3's sub-components (comment thread, diff) without
  `usePrPanel`. Nothing in the main chunk, no write action to hide; but it rewrites part of a
  3,600-line view, loses Checks and Intelligence unless they are re-wired, and leaves two PR
  views to maintain. Rejected.
- Rejected outright: sharing the classic interface's `usePrPanel` (it follows the classic
  repository, not the task's worktree, and the pane would hijack it); mounting the whole v3
  PRs view (list + detail) — a list is useless for one PR.

## Goals

1. **A second view in the pane.** The rail's upper "views" group gets a **Pull request** view
   next to the Git Tree; the palette gets a matching action. The pane shows **one view at a
   time**: opening the PR view while the tree is shown replaces it, and the other way round;
   pressing the shown view's button closes the pane. Open/closed and which view are **per task,
   in memory**, forgotten when the task is archived (generalising slice 13's `useTreePane`).
   Width, minimums, separator and the "no room" behaviour are slice 13's, shared by both views.
2. **The task's PR.** The pane finds the PR whose head is the task's branch, with the same
   rules as Integration mode's PR standing (`usePrStanding` / `createPrStanding`: open PR
   first; a merged or closed PR is the task's only while the local HEAD equals its head), and
   opens it in `PrDetailView` with all its tabs (Info with the description and the
   conversation, Diff with the review threads inline, Checks, Intelligence).
3. **No PR yet.** A short line ("no pull request for this task yet") and a button that switches
   the task to Integration mode, where the PR is opened. Same while the lookup is loading
   (a loading line) and when it fails (the reason, and a retry).
4. **What stays.** Replying to a thread, resolving / unresolving it, posting a comment,
   submitting a review with a comment, reactions, the description and reviewer edits v3
   already offers — everything that writes to the forge, not to the worktree.
5. **What the pane hides** (a `pane` prop on `PrDetailView`, absent in v3):
   - "Apply suggestion" on a review suggestion;
   - Checkout of the PR (the task is already on its branch);
   - Merge (the method radio and the button, the merge prompt), Mark as ready, Close / Reopen
     if v3 offers them — Integration mode stays the one place that merges and publishes.
6. **Refresh.** On opening, when the window regains focus, and after Integration mode's own
   push / PR / Ready / merge actions. No new timer: `usePrPanel`'s own 5-minute revalidation
   (already paused while the window is hidden) is accepted for the pane's instance.
7. **Leaving.** Switching task, archiving it, closing the pane or leaving the workspace stops
   the pane's instance (effect scope stopped, listeners removed, live checks stopped), and a
   late answer for a task that is no longer shown never reaches the pane.

## Non-goals

- The repository's PR list, creating a PR from the pane (Integration mode does it), PRs of
  other branches.
- Option C, sending comments to the agent — next slice.
- The Dashboard; the Git Tree's context-menu actions.
- Forges other than GitHub: the task's PR is found the way Integration finds it, which is
  GitHub-only today. On another forge the PR view is disabled on the rail and in the palette,
  with its reason.

## Anti-goals

- **Two places that merge.** The pane never offers Merge, Ready or a push.
- **Writing in the worktree from the pane.** No suggestion applied, no checkout.
- **Touching the classic interface.** The classic PRs view, its `usePrPanel` instance and its
  dock badge behave exactly as before; the new prop is optional and absent there.
- **A heavier main chunk without the maintainer's say.** Any byte added to the main chunk is
  measured; over budget, it is trimmed inside the slice first, then raised only with the
  maintainer's approval (slice 12 and 13 precedent).

## The how, as far as decided

- **Pane state**: slice 13's `useTreePane` (open per task) becomes "which view is open per
  task" — `null | "tree" | "pr"`. The rail's `RailView` gains `"pr"`; `ToolRail` presses the
  shown view's button. The palette gets `"view:pr"`.
- **Data** (see also the calls below): the pane component creates a `usePrPanel(cwd)` in a detached effect scope on the
  task's worktree path, `provide`s it under `PR_PANEL_KEY` to `PrDetailView`, then selects the
  task's PR (`selectPr` with the PR found by the standing lookup, fetched in full if the lookup
  gives only its number). A new instance per task path, disposed on switch, as
  `useTreePaneRepo` does.
- **Side effects of a second instance**: prefer **no change to `usePrPanel`** (main chunk).
  Its visibility listener and 5-minute poll are already gated on `document.hidden`; its dock
  PR-count refresh and pre-review queue resume, if they cost a forge call per instance, are
  the builder's to measure; switching them off would need an option in `usePrPanel` (main
  chunk), and that is decided against the budget.
- **Lazy**: the pane's PR component and `PrDetailView` load on first open (workspace chunk,
  `defineAsyncComponent`), never in the main chunk.
- **Strings**: through `tw()`, keys in the five `locales/workspace/*.ts` dictionaries.
  `PrDetailView`'s own strings stay where they are.
- **`navigate-commit`** from `PrDetailView` (a commit link in the PR): switches the pane to the
  Git Tree view on that commit's diff. `open-help` opens v3's help as the workspace already
  does, or is ignored if the workspace has no help; `refresh` refreshes the pane's instance.

## Calls made after the builder check (2026-12-09, mine, for the maintainer to check)

1. **The task's PR lookup**: the pane runs its **own** `createPrStanding` instance, its
   `shown` ref being "the PR view is the pane's shown view". No poll while the pane is closed,
   on the tree view or without room; Integration mode's own standing is left untouched (moving
   it to a per-task owner is a refactor this slice does not need). Integration's push / PR /
   Ready / merge actions notify the pane through a small workspace-level signal (no main-chunk
   code), which refreshes the pane's standing and its `usePrPanel` detail.
2. **The second `usePrPanel` instance's extra calls are accepted, no change to `usePrPanel`**:
   one throttled PR-count call on creation and on visibility return (instance-local, does not
   touch the classic badge), the 5-minute revalidation already gated on `document.hidden`, and
   the pre-review queue's `resume()` — which only resumes a queue the user started from the
   Intelligence tab, never starts one. If measuring shows otherwise, the builder stops and asks.
3. **A merged or closed PR**: the pane shows the task's PR whatever its state, as long as the
   standing rules give it as the task's (merged / closed only while the local HEAD equals its
   head), so its review threads stay readable. The "no PR yet" line only when there is none.
4. **Non-GitHub repository**: the rail button and the palette entry stay enabled (no async
   forge check outside the pane); the pane itself says that the task's PR is read on GitHub
   only. Revisit when Integration supports another forge.
5. **One `usePrPanel` per task path**, constant cwd, created when the PR view is shown for that
   task and disposed when the task changes, the pane closes or switches to the tree view, or the
   workspace unmounts: reopening re-fetches (the PR cache makes it paint at once).
6. **Hide list**: everything that writes to the worktree or acts on the PR's state is hidden —
   Apply suggestion, Checkout, Merge (method, button, prompt), Mark as ready, Close / Reopen
   when present, and any Intelligence action that writes files in the worktree (the builder
   lists them while planning; none is expected). Forge writes stay: replies, resolve /
   unresolve, comments, review submission, reactions, reviewers, description, create issue from
   a selection, report a bad resolution. App-level injections `PrDetailView` needs
   (`CREATE_ISSUE_KEY`, confirm, settings, commit-message sink…) are reachable because the
   workspace is mounted under `App.vue`; the builder checks each and, if one is missing in the
   workspace subtree, provides it or hides its entry point.
7. **Modes**: the PR view is available in Session, Files and Integration, like the tree. When
   Integration opens the PR, a closed pane stays closed; an open pane on the "no PR yet" line
   picks the new PR up through the signal of call 1.

## Constraints

- The project rules (AGENTS.md, `apps/desktop/CLAUDE.md`, `apps/desktop/src/CLAUDE.md`):
  `<script setup>`, business logic in composables, IPC only through `backend.ts`, no new Tauri
  command expected (if one is needed: wrapper, `commandRegistry.ts`, dev-server route),
  `map/domains.mjs` and `FATES` for new files, no `{ deep: true }` on large structures, no
  unconditional polling.
- Budgets (`perf/bundle-check.mjs`): main 1,021 KB (1,045,955 B today, about 61 B of margin);
  total 5,253 KB, measured at 5,253 KB — **no margin**. A raise needs the maintainer.
- `dev:web` parity: the PR detail's routes already exist for v3; the pane must work in
  `dev:web` on `devlint/gitwant-git-tests` (the QA repository, any change allowed there).

## Left to the builder

- The exact layout of the "no PR" and error lines, and the PR view's rail icon (v3's PR glyph
  from the classic header or dock, scaled like slice 12's icons).
- How the lookup's PR number becomes the full `PullRequest` `selectPr` expects.
- Whether `PrDetailView`'s Diff tab, built for a full-width view, needs pane-scoped CSS to stay
  usable at 360 px (slice 13 added scoped padding for the same reason).
- Which tab opens first (v3's default is Info; the maintainer's goal is the review comments —
  the builder may open Diff when there are unresolved threads, and says so).

## QA owed

- `dev:web` on the QA repository, light and dark: a task with an open PR carrying review
  threads (create them on the QA repository): read, reply, resolve, unresolve, comment; Apply
  suggestion, Checkout, Merge and Ready absent; the tree ↔ PR switch; a task without a PR;
  a narrow window; task switch and archive.
- Tauri (packaged macOS), Windows and Linux: as for slice 13.
