# v4 — Home screen (design)

Date: 2026-12-21. Branch: `v4`. Status: approach 1 and the targeted read of your PRs
(D11) chosen by Laurent; reviewed once by a builder check, whose findings are folded in.

Source: `ROADMAP.md`, v4, "Asked by the maintainer for the next slices (2026-12-14)":
"A home screen for the workspace." Inspired by Blume's Deliveries page (a "needs your
attention" deck first, then active, recent, archived) and Orca's Agents feed and Activity
inbox (a list grouped by status, catch-up after time away; Orca dropped its kanban
dashboard for new users).

## Why

Laurent opens the home at three moments: **in the morning, to catch up on what happened**;
**every time the app opens**; and **during the day, when he needs a view across all his
tasks**. It is a reading screen first: know where things stand and where to go next.
Launching work is secondary.

Nothing runs while GitWand is closed (activity feed spec), so overnight the agents did
nothing. What is new in the morning comes mostly **from the forge**: a review that came in,
a CI that failed, a PR merged or commented on by someone else, a review someone asked of
you. The home is useless in the morning without the forge, so the forge is in the first
version, not a later slice.

## Goals

1. **The app always opens on the home** (Laurent), with **Resume ‹last task›** at the top:
   one click back to the task selected when the app was last used.
2. **A Home entry at the top of the task sidebar**, always reachable, plus a palette entry
   and a shortcut.
3. **Scope: every open repository**, as the sidebar. Contents (Laurent): **the tasks, plus
   the PRs where your review is requested and the PRs assigned to you**, in every open
   repository. No issues, no dependency bumps (they stay in Today, classic interface).
4. **Four sections, in this order:**
   - **For you**: everything that needs your action, newest first:
     - a pending permission request, shown with the existing `PermissionCard`, answered
       in place (Allow / Deny);
     - an agent whose turn ended (your turn) or that is blocked; a background run waiting
       for a follow-up;
     - conflicts left in the task's worktree by an update;
     - on the task's PR: failing CI, changes requested, merge conflicts, ready to merge;
     - a PR where your review is requested, or assigned to you, **with no task**: shown
       apart, with **Make it a task** (the existing "new task from a PR" flow).
   - **Running**: agents and runs at work, with how long.
   - **Since your last visit**: the unread entries of the activity feed.
   - **Quiet**: the other tasks, collapsed by default, one line each (name, repository,
     a short state such as "3 files changed", "PR #12 open, waiting for review").
5. **Keyboard**: arrows move through the For you items, Enter opens the task **in the
   right mode** (Session on the agent's tab for an agent item, Integration for a PR / CI /
   conflict item); a review-requested PR without a task opens Make it a task.
6. **An item that still waits for an answer cannot be dismissed** (from Orca): a pending
   permission or a blocked agent leaves For you only when it is answered.
7. **One source, several views** (Laurent): the bell's Activity panel and the Requests
   panel stay, as quick overlays that answer without leaving the task. They read the same
   stores as the home: a permission answered in one disappears from the others, an entry
   read in one is read in all.
8. **Fresh at opening**: the forge reads (the poll and D11's targeted read) are forced
   when the home is shown at launch, and when the home is opened after the last read is
   older than the poll interval, not left to the next 60 s tick.
9. All text in the five languages, in the workspace dictionaries (`locales/workspace`,
   `tw()`), lazy like the rest of the workspace.

## Non-goals

- Issues, dependency-bump PRs, snoozing, the Today actions (merge, auto-merge, nudge) on
  the home. Merging stays in the Integration mode.
- A phase per task (Blume's Start → Done) declared or moved by hand. The Quiet line reads
  facts; a derived phase can come later.
- Events while GitWand is closed beyond what the forge still shows at launch.
- Forges beyond what `useLaunchpadPrs` already reads (each repository's `ForgeProvider`);
  GitLab's list has no pipeline status, so a GitLab task shows no CI item, as in Today.
- The classic interface: unchanged, Today stays there.
- PR number and CI on every sidebar row: the join this design builds makes it cheap, but
  it is its own follow-up (already in the ROADMAP).

## Anti-goals

- **Two sources that disagree**: the home never keeps its own copy of permissions, feed
  read marks or PR states.
- **A kanban or a dashboard of tiles** (Orca dropped its own): one list, urgency first.
- **A read that grows with the repositories**: the 60 s poll keeps its light fields and
  its 10 PRs; the only added read is bounded by your own PRs (D11), never per task.
- **Placeholders**: a section with nothing in it is not drawn; a source that cannot be
  read says so in one line (as `WorkspaceEmpty` does elsewhere), never a fake "0".
- **Code in the main chunk**: the home is lazy, in the workspace chunk.

## Approaches considered

1. **A new centre view fed by the existing sources** (chosen by Laurent). `HomeView`
   (lazy) and a pure composer `homeItems.ts` over four sources already in the workspace:
   the session summaries and `agentAttention` ranking, `usePermissionRequests`, the
   activity feed, and the PRs of the poller classified by `useLaunchpadInbox`'s
   `classifyInboxPr`. A PR is joined to its task by branch, as `prFeedSink.ts` already
   does. Little new code, one source per subject, v4's visual language. Freshness follows
   the poller, hence goal 8.
2. **Port the classic Today view into the workspace** and add task sections. Its UI and
   actions exist, but it is v3's look with six forge-only sections, lives in the main
   chunk (at its budget), and reverses the 2026-12-07 decision that the feed replaces
   Today in the workspace.
3. **Read the forge task by task**, as the Integration mode does. Finer per-task detail,
   but N calls at every launch (the cost the ROADMAP flagged) and no review-requested or
   assigned PRs.

## Design

### What exists and is reused

- **PRs, and what they lack**: `usePrActivityNotifications` (WorkspaceBody) runs
  `useLaunchpadPoller` (60 s) over `useLaunchpadPrs`, one call per open repository through
  its `ForgeProvider`, **the 10 most recent open PRs only** (`limit: 10`). The fields are
  not all filled (checked in the code, builder check of 2026-12-21):
  - `gh` path (`gh_list_prs_inner`, `commands/gh.rs`): no `reviewRequests`, no
    `reviewDecision` (removed for speed in v2.8.5, see `utils/backend-pr.ts`), so no
    "review requested" and no "changes requested"; `mergeStateStatus` and
    `statusCheckRollup` are there. A side effect: the feed's `review-requested` and
    `review-decided` entries never fire today.
  - REST path (token set; `json_to_pr`, `github_api.rs`): `checks_rollup` is always empty,
    no `mergeable_state`, `reviewDecision` only `REVIEW_REQUIRED` or empty.
  - The workspace poll never runs at launch: the first read comes about 60 s after
    opening (no `pokeNow` call in `WorkspaceBody`).
  So the 60 s poll is **not** enough for the home: D11 adds a targeted read.
- **Classification**: `classifyInboxPr(pr, me)` in `useLaunchpadInbox.ts` (cases `ci`,
  `changes`, `conflicts`, `merge`, `review`, `assigned`, `waiting`…); `me` from
  `ghCurrentUser()`. Usable once the PRs carry the fields (D11).
- **Agents**: `summarizeSessions` / `SessionSummary` (`blocked`, `yourTurn`, `working`,
  `since`), `trayTasks` in `agentAttention.ts` (same ranking the tray uses).
- **Permissions**: `usePermissionRequests` and `PermissionCard` (as `RequestsPanel.vue`).
- **Feed**: `useActivityFeed` (`FeedEntry`, `read`, 7 days / 500).
- **Task → PR join**: by `task.branch === pr.branch` within the task's repository (as
  `prFeedSink.ts`); a fork PR (`crossRepo`) whose branch matches is still joined.
- **Last task**: `SELECTED_TASK_KEY` in `localStorage`. Careful: `resolveSelection`
  never says "not found" while a task exists (it falls back to the main task, then the
  first), and `commitSelection` writes that fallback back into the key (see D12).
- **Make it a task**: the "new task from a branch or a PR" flow (`NewTaskDialog`,
  `useNewTaskSource`): GitHub only (`prAvailability`), loads its own list of 50 PRs, and
  cannot open with a PR already chosen today (see D14).
- **Conflicts**: `TaskChanges` has a per-file `conflicted` flag, which `statOf` drops;
  `TaskStat` gets a conflict count (no new git call).

### Decisions (my calls, open to review)

- **D1 — The home is a selection state, not a task.** On the home **no task is
  selected**: `selectedPath` is `null` (today it is `null` only with no task at all), the
  centre shows `HomeView`, the rail is disabled with its existing no-task reason, the pane
  is closed. Everything keyed on the selection treats the home as "nothing selected": the
  feed's reading of the selected task stops (D4 holds), the task stats' ahead read and the
  agent-notification suppression of the selected task stop. **Terminals stay alive**, as
  for any task that is not selected; nothing is unmounted that is not already unmounted
  when another task is selected. Leaving the home selects a task as today. The places
  keyed on `selectedPath` are re-tested (builder lists them in the plan).
- **D2 — Launch**: once the task list has loaded, the workspace shows the home, not the
  remembered task. With no repository open, the existing "open a repository" centre is
  shown instead (the home has nothing to say). With a remembered task that no longer
  exists, Resume is not drawn.
- **D3 — One PR store for the workspace, read by the home, the feed and the panels.** It
  holds the poller's list and the targeted read of D11, merged by PR url (D11's fields
  win). In the workspace both reads run whenever online; `notificationLevel` then gates
  only the feed entries and their OS echo, no longer the reads (the home needs the PRs
  even with notifications off). Goal 8 uses a forced read whose end is known (the poller's
  `pokeNow()` does nothing while gated or mid-tick and says nothing when it ends: the
  builder adds an awaitable refresh). The home reads the **unfiltered** list: PRs snoozed
  in the classic Today stay visible on the home (snoozing is not a home concept).
- **D4 — "Since your last visit" = the unread feed entries**, not a separate timestamp.
  Visiting a task already reads its entries (feed spec). The home adds **Mark all read**;
  it marks nothing read by being shown.
- **D5 — For you ordering**: pending permissions and blocked agents first (oldest first,
  as the tray), then the rest newest first by the time the state began (agent `since`,
  PR `updatedAt`, feed `at`). One task can have several items (a permission and a red
  CI): each is its own line, grouped under the task's name. **One agent line per task**:
  the deciding tab's status from `SessionSummary` (the most urgent, as the tray); every
  pending permission still has its own card, whatever tab it comes from.
- **D6 — A PR item for a task that already has a For you agent item** stays separate:
  they lead to different modes.
- **D7 — Entry points**: a Home row at the top of the sidebar (above the repositories),
  selected-looking when the home is shown, with the For you count; palette entry
  "Go to Home"; shortcut `Cmd+0` on macOS, `Ctrl+0` elsewhere (next to the modes'
  `Ctrl+Cmd+1..3`), builder to check for clashes.
- **D8 — The Quiet line** uses what is already read: the task stats (files changed,
  additions / deletions, and the new conflict count), the joined PR (number, state) and
  whether the agent is idle. No new git call per task.
- **D9 — Forge failures**: a repository whose PR read failed shows one line under For you
  ("Could not read the pull requests of ‹repo›"), as the feed sink drops its events; no
  PR item for it is invented from the previous read older than one poll interval.
- **D10 — `me` unknown** (no `gh` login, other forge): no review-requested / assigned
  items and no PR classification that needs `me`; task PR items that do not need `me`
  (failing CI, conflicts on the task's own branch) still show, read from the PR itself.

- **D11 — A targeted read of your PRs (Laurent, 2026-12-21).** The 60 s poll stays as it
  is (light fields, 10 per repository: the v2.8.5 speed fix is kept). A second read,
  bounded by **your** PRs rather than by the size of the repositories, fills what the home
  needs, GitHub only, through `gh`:
  - **review requested of you / assigned to you**: two global searches in total, not one
    per repository (`gh search prs --state open --review-requested @me`, and
    `--assignee @me`), kept for the open repositories (by `repository.nameWithOwner`
    matched to each open repository's remote, the builder reuses what the forge layer
    already knows). `gh search` has no branch or checks fields: an item from it needs only
    number, title, repository, author, `updatedAt`, url, which it has; its branch, for
    the join to a task, is read with the task-PR read below when it has a task, else not
    needed.
  - **the PRs of your tasks**: for each open repository **with at least one task besides
    the main one**, one `gh pr list --state open --author @me` with the heavy fields
    (`reviewDecision`, `reviewRequests`, `mergeStateStatus`, `statusCheckRollup`,
    `headRefName`, `isCrossRepository`), joined to tasks by branch. A task PR authored by
    someone else (a task made from a colleague's PR) is reached through the
    review-requested search instead; one that is in neither is simply not on the home
    (documented, not invented).
  - one new Tauri command (or two), typed in `backend.ts`, with its dev-server route,
    its `commandRegistry.ts` entry and parity coverage, args passed as arrays (AGENTS.md).
  - runs at launch (goal 8), when the home is opened after one poll interval, and on the
    poll's rhythm while the workspace is open; never per task.
  - a side benefit, in scope: the feed's `review-requested` and `review-decided` entries
    start working, since the store now carries those fields; the snapshot diff must not
    then report every PR as "review requested" on the first read that carries them (the
    feed sink's first-read rule is extended).
  - non-GitHub repositories: no targeted read; their tasks show what the poll gives
    (as today), and the home says nothing about reviews for them.
- **D12 — Resume reads the stored key as it is.** On launch the workspace reads
  `SELECTED_TASK_KEY` before anything resolves it, and does not write the selection back
  while the home is shown. Resume is drawn only when that key names a task still listed;
  otherwise it is not drawn (no fallback to the main task, which would read as "resume"
  something you were not doing).
- **D13 — Fresh at opening, honestly**: until the first targeted read ends, the PR parts
  of For you show one "Reading pull requests…" line, never an empty section that later
  fills with surprises.
- **D14 — Make it a task**: GitHub only (as the picker). The new-task dialog gains
  "open with this PR chosen"; a PR the picker's own list of 50 does not contain is still
  passed in directly.

### Shape of the code (builder may adjust)

- `workspace/homeItems.ts` — pure: `(groups, summaries, requests, prs, me, feed, stats)`
  → `{ forYou, running, since, quiet }`. Fully unit-tested.
- `workspace/HomeView.vue` — lazy; draws the four sections, reuses `PermissionCard`,
  `WorkspaceEmpty`, `AgentIcon`; keyboard navigation in the For you list.
- `WorkspaceBody.vue` — the home state, launch on home, Resume, the shared poller.
- `TaskSidebar.vue` — the Home row.
- `apps/desktop/map/domains.mjs` — the new files in the workspace domain, `FATES` entry
  for `HomeView.vue`.
- Backend: D11's command(s) in `commands/gh.rs`, `backend.ts`, `dev-server.mjs`,
  `commandRegistry.ts`, parity probe.
- `workspace/taskStats.ts` — the conflict count.
- `NewTaskDialog` / `useNewTaskSource` — open with a PR chosen (D14).

## Constraints

- AGENTS.md: workspace strings in `locales/workspace/<code>.ts` only, all five
  languages; Composition API; logic in composables / pure modules; no `invoke()` outside
  `backend.ts`; map declaration updated.
- Bundle: main chunk unchanged (1027 KB); the total may be raised to the measured value
  and reported (standing authorization).
- Visual language of the v4 workspace (slices 1–7b): section heads, rows and empty states
  as in the Activity panel and the pane.

## Left to the builder

- Exact layout and copy within the visual language; the line text of each item kind.
- Whether the shared PR list is a singleton store or an export of the notifier.
- Whether Quiet is collapsed per session or remembered.
- Tests: `homeItems.ts` exhaustively (every item kind, join by branch, fork PR, `me`
  unknown, failed repository, ordering), `HomeView` for keyboard and the
  non-dismissable rule, the launch-on-home and Resume paths.

## QA owed (dev:web, then Tauri)

On `devlint/gitwant-git-tests`: launch lands on the home; Resume; a permission answered
on the home disappears from the Requests panel and the reverse; a failing CI on a task's
PR; a review requested by another account with no task, then Make it a task; a repository
whose read fails; notifications set to none (the home still has PRs); a task PR with
changes requested; a review request on a PR older than the 10 most recent; a PR snoozed
in classic Today still on the home; the feed's review entries now firing, and no burst of
them on the first read; launch with the remembered task deleted (no Resume); keyboard
only; both themes; English and French.
