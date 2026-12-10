# v4, seventeenth slice — restore points per agent turn

Date: 2026-12-10. Status: design, for the maintainer's approval.
Builds on the v3.8 Time Machine (`git/snapshot.rs`, `useSnapshots.ts`) and the
workspace's agent status (`utils/agentStatus.ts`, `useAgentStatus.ts`).

## Intent

When an agent has worked in a task and the result is wrong, the user wants to go
back to the state before it, in one click, from the task, without opening the
Time Machine or the reflog. ROADMAP v4.0: "restore points before and after a
session" (control at the Git boundary) and "restore points (Time Machine: go back
to before this session)" (repository instruments).

Why now: since the fifteenth and sixteenth slices the workspace hands the agent
real work (review threads, a red CI, commit findings, opening the PR). Undoing
what it did cleanly is the safety net that is missing.

## Goals

- A restore point **per agent turn** (decided by the maintainer: grain B): a
  snapshot each time an agent in the task starts working, and one before an agent
  tab GitWand launches is spawned.
- A view beside the task that lists them by session and goes back to before any
  turn, with an undo of that restore.
- Works for every agent whose status the workspace reads (hooks, OSC 7501, title),
  not only Claude Code.

## Non-goals

- The classic (v3) interface: its Time Machine panel keeps listing every snapshot
  as today (the new kind shows there too, with its label; no other change).
- Undoing one session alone when two agents work in the same worktree: a restore
  point is a state of the worktree, not of a session.
- An exact capture from Claude Code's `UserPromptSubmit` hook (approach 2 below),
  kept in reserve if QA shows a real race.
- Restoring into a new worktree, AI labels, per-file restore from a turn.

## Anti-goals (a failure even if it works)

- **Losing work on a restore.** Every restore goes through the existing
  `snapshot_restore`, which captures a `pre-restore` snapshot first; the undo is
  always offered after a restore.
- **Restoring under a working agent**: refused while any agent tab of the task is
  `working` or `blocked`.
- **Agent turns pushing out the user's other snapshots** (discard, reset,
  resolution, removal…) under the global count cap.
- **A list flooded by turns that changed nothing.**
- Blocking an agent's launch for long on a slow snapshot.

## Constraints

- The snapshot format, refs (`refs/gitwand/snapshots/`), restore and redo are the
  v3.8 ones. The Rust implementation (`git/snapshot.rs`) and its Node port in
  `dev-server.mjs` stay in step; the parity test (`tests/parity/snapshot-list`)
  keeps passing and covers the new metadata.
- Snapshot refs are shared by every worktree of a repository: a task's list keeps
  only the snapshots taken in its worktree.
- Settings › Time Machine "enabled" off means no turn snapshot is taken (as for
  every other kind).
- Workspace strings through `tw()` in the five workspace dictionaries; new code in
  lazy chunks; `useTerminalSessions.ts` and the main chunk unchanged where
  possible. Budgets raised to the measured figure (standing authorisation,
  2026-12-09), noted in `perf/bundle-check.mjs` and ROADMAP.
- New files and commands declared in `apps/desktop/map/domains.mjs`; a new command
  gets its `backend.ts` wrapper, its `commandRegistry.ts` entry and its dev-server
  route.

## Approaches considered

1. **Frontend, from the status we already have** (chosen by the maintainer). A
   watcher on the task's agent tabs captures when a tab's status becomes
   `working`, from any source. One path for every agent. The capture starts a
   fraction of a second after the turn starts; the model takes seconds before its
   first tool call, so the race is theoretical.
2. In the Rust hook endpoint for Claude Code (the `UserPromptSubmit` hook waits for
   the snapshot), plus approach 1 for the others. Exact for Claude, but two paths
   to keep and test; kept in reserve.
3. At the end of each turn, plus at launch. No race, but what the user edits
   between two turns is in no "before the turn" snapshot: going back would also
   drop the user's own edits (recoverable through `pre-restore`, but a trap).

## Design

### Capture

- New snapshot kind **`agent-turn`**. Its metadata also carries:
  - `worktree` (path, branch, name), already in the format for `removal`, here
    always set;
  - `session`: `{ tabId, agent, startedAtMs, turn }`, where `turn` is 0 for the
    capture before launch and counts the turns of that tab from 1.
  The label (for the v3 panel) is built from them, in English like other labels,
  e.g. `Claude Code turn 3`.
- **Before launch (turn 0)**: when the workspace opens an agent tab it launches
  itself (agent tab type, not a shell), a capture is taken before the spawn,
  awaited for at most 2 s; past that, the launch goes on and the capture finishes
  on its own. A shell in which the user starts an agent has no turn 0; its first
  turn's capture plays that role.
- **Each turn**: when a tab of the task whose agent is known (`agent` or
  `agentSeen`) goes to `working`, one capture, if a turn starts there:
  - from `yourTurn`, or the tab's first status: always a new turn;
  - from `idle` or `unknown`: a new turn only if that status lasted at least
    **2 s** (a title that flickers, or a `PostToolUse` right after an Esc, is the
    same turn) — maker's call, from the builder check;
  - from `blocked` (a permission answered): never a new turn.
- **Settings gate**: the new capture path reads `snapshotsEnabled` itself
  (`useSettings`), as `App.vue` and `useCommitActions.ts` do; `useSnapshots`
  stays ungated. Maker's call.
- **Before launch, where**: the pre-spawn capture is passed into the spawn path
  as a callback option (the smallest change to `useTerminalSessions.ts`, which
  does not import the snapshot code). A failed or timed-out capture leaves no
  turn 0 row; turns still count from 1. Maker's call.
- **No capture on replay**: statuses re-applied while a reattached session replays
  its output after a reload do not capture (the replay flag the status code
  already has).
- **No duplicate**: the backend does not write a new `agent-turn` snapshot when
  HEAD, the index (`ls-files -s`) and the worktree tree equal those of the latest
  `agent-turn` snapshot of the same worktree; it returns that one instead, marked
  as reused, so the frontend does not count a new row. A turn that changed nothing
  therefore adds nothing. The worktree tree is computed as today (`add -A` into
  the scratch index, `write-tree`); the comparison is against the latest
  snapshot commit's tree, its `index-info` blob and its recorded HEAD, before the
  commit and the ref are written. Maker's call.
- **Which worktree**: the key is the task's path as the task list gives it (the
  main checkout is a task too, keyed by the repository path); it is stored as
  `worktree.path` and compared with the same `samePath` rule the task list uses.
  Snapshots without `worktree` (every kind but `removal` and `agent-turn`) are not
  shown in the view. Maker's call.
- Captures of one worktree are serialised (one at a time; a turn that starts while
  a capture runs waits for it, then is compared as above).
- A capture failure is silent, as everywhere in the Time Machine (a safety net
  never blocks the agent), and logged in the command log.

### Retention

- `agent-turn` snapshots have their own cap: the **50 latest per worktree**; the
  age limit (Settings, 14 days by default) applies to them too.
- They are not counted in the global cap (200 by default), so they never push out
  the other kinds.
- Pruning runs where it runs today (repository open), and after a turn capture for
  that worktree when it exceeds 50.
- One prune command, made kind-aware: `max_count` counts every kind but
  `agent-turn`; `agent-turn` is capped per `worktree.path` (a new parameter,
  default 50); the age limit applies to all. Maker's call.

### The view

A third view of the split pane, beside the Git Tree and the PR, with its icon in
the rail's upper group (`RailView` gains `restore`, `PaneView` too), same toggle
rules as the other two.

```
┌ Restore points ───────────────────────┐
│ Claude Code · session of 14:02        │
│   Before turn 3 · 14:31               │
│     undoes 2 files, 1 commit          │  [Go back]
│   Before turn 2 · 14:20               │
│     undoes 7 files, 1 commit          │  [Go back]
│   Before the session · 14:02          │
│     undoes 9 files, 2 commits         │  [Go back]
│ Codex · session of 10:15              │
│   …                                   │
│ ↶ Undo the last restore               │
└───────────────────────────────────────┘
```

- Grouped by session (`tabId` + `startedAtMs`), newest first; inside a session,
  newest turn first. Agent name and icon as in the task sidebar.
- A row is a point, named "Before turn N" ("Before the session" for turn 0).
  Its summary is **what going back would undo**: files changed and commits added
  between that snapshot and the current state, so it grows up the list — the
  same figures the confirmation shows. One compare contract (a snapshot against
  the live state). Maker's call, from the builder check (an interval between two
  snapshots would mix a turn with the user's edits after it). Read lazily for
  the rows shown.
- Empty states: Time Machine disabled (with a link to the setting); no restore
  point yet ("taken when an agent starts working").
- The list refreshes after a capture, a restore and on focus, like the other
  panes.

### Restore

- **Go back** opens a confirmation that says what will go away: the files that
  will change and the commits that will leave the branch (count and subjects,
  capped), computed between the snapshot and the current state. Commits are those
  reachable from the current HEAD and not from the snapshot's HEAD. When the
  snapshot's branch (`headRef`, or a detached HEAD) differs from the current one,
  the confirmation also says the task will be put back on that branch. Maker's
  call.
- Refused while an agent of the task is `working` or `blocked`, with the reason
  in the button's tooltip and in the confirmation if it changes meanwhile (checked
  again on confirm).
- Runs the existing `snapshot_restore` (HEAD's branch moved back, index and
  worktree restored, `pre-restore` captured). On success: a line "Restored to
  before turn N" with **Undo**, which restores the `pre-restore` snapshot (the
  existing redo); the same undo stays at the bottom of the list until the next
  restore.
- Other tasks of the repository are not touched (their worktrees are separate);
  if the snapshot's branch is checked out elsewhere, the existing restore's
  behaviour applies and the error, if any, is shown.

### Backend

- `snapshot_create` (or a sibling command) accepts the `session` metadata and the
  worktree, and the dedupe rule for `agent-turn`.
- `snapshot_list` returns the new fields; filtering by worktree is either a
  parameter or done in the frontend (builder's call).
- One command that summarises the difference between a snapshot and the live
  worktree (untracked files included): files changed, sorted by path; commits
  added, newest first, at most 20 subjects plus the total count; whether the
  branch changes. Rust + Node route; parity compares these fields, with ids and
  timestamps ignored as the current snapshot parity test does.
- `snapshot_prune` applies the per-worktree cap of `agent-turn` and leaves it out
  of the global cap.

## Testing

- Rust and Node: create with session metadata, list it back, dedupe (identical
  state reuses, any change in HEAD, index or an untracked file creates), prune
  (agent-turn cap per worktree, other kinds untouched by it, age limit), the
  compare command (files, commits, live state). Real temporary repositories.
  Parity on list and compare.
- Frontend: the turn-start rule (`yourTurn` → `working` captures; `idle` or
  `unknown` → `working` captures only after 2 s; `blocked` → `working` does not;
  replay does not; a plain shell with no agent does not), serialisation, the 2 s cap before launch, disabled setting,
  grouping and ordering, the refusal under a working or blocked agent (also when
  it starts between click and confirm), restore then undo.
- dev:web QA on the QA repository with a real Claude Code: three turns that
  change files and commit, one that changes nothing (no new row), go back to
  before turn 2, undo, refusal while working; a reload mid-session (no capture on
  replay); the v3 Time Machine panel shows the turns.

## Left to the builder

File split; exact names of commands, fields and keys; how the turn counter
survives a reload (from the latest snapshot of that session, or in memory —
either is acceptable as long as numbers do not repeat within a session); whether
the per-row summary and the confirmation share one call; the rail icon.
