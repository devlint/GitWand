# v4 — Integration mode, first slice: update from the target

Source: `ROADMAP.md`, v4, "Three modes for a task" (Integration: the merge flow) and
"One surface per flow, as a rule". Tenth v4 slice. Scope chosen by the maintainer on
2026-12-07: option B below (step 1 complete, steps 2–4 shown read-only).

## Why

The maintainer's own flow, on GitWand and on Dendreo, to bring a task's work home:

1. **Update the task from its target** — merge `master` *into the task's worktree*, and
   resolve the conflicts there. The target is never touched while nothing is validated.
2. **Push and open (or update) the PR.**
3. **Wait for the PR's CI.**
4. **Merge the PR on GitHub.**
5. **After the merge** — refresh `master`, run post-merge steps (on Dendreo a rebuild with
   `make` / `npm`, still evolving), archive the task.

Today the workspace has no place for any of it: step 1 means leaving for the classic
interface (whose merge-back flow, v3.13, goes the other way: task into target, conflicts
resolved on the target side), steps 2–4 live in the classic PR panel and the browser.

Step 1 is where the resolution engine pays off and where the unknowns are (a conflict
editor inside the workspace), so this slice does it end to end, and shows where the task
stands on steps 2–4 without acting on them.

## Goals

1. **A third mode, Integration**, in the centre header's mode bar (Session | Files |
   Integration), with the same per-task memory and chords as the other two
   (`Ctrl+Cmd+3` on macOS, `Ctrl+Shift+3` elsewhere).
2. **Where the task stands against its target**: the target (the one Files mode already
   resolves), commits behind and ahead, and the predicted outcome of merging the target in:
   no conflict, N files that the engine resolves alone, M files that will need a decision.
3. **Update from target, end to end**: fetch, snapshot, the real `git merge` of the target
   into the task's worktree, the engine run on what git produced (the v3.11 apply), the
   conflicts left shown in `MergeEditor` inside the mode, then **Finish** (commit the merge)
   or **Abort**.
4. **Survives a reload and outside changes**: the state is read from git (`MERGE_HEAD`, the
   conflicted set), not held in memory: a merge started in a terminal, or left half-done
   before a reload, shows as a merge in progress with its conflicts.
5. **Steps 2–4 read-only**: the task's PR (number, state, link) and its CI state (passing,
   failing, running, none), each with a link to the PR on the forge. No push, no PR
   creation, no merge from this mode in this slice.

## Non-goals

- **Pushing, creating or updating a PR, merging a PR** from the workspace — next slice.
- **Post-merge steps** (rebuild commands) — likely a `.gitwandrc` hook beside `setup` /
  `teardown`; the maintainer's steps are still evolving. A later slice.
- **Rebase** as the update strategy. The maintainer merges; a rebase rewrites pushed
  history and asks for a force push.
- **The v3.13 merge-back** (task into target, in the main checkout) in the workspace. It
  stays in the classic interface, unchanged.
- **Cross-task prediction / merge queue** — v4.2.
- **Forges other than GitHub** for the read-only PR / CI lines: GitHub first, the others
  show "no PR information" (same scope as the merged-PR hint of the fourth slice).
- **Choosing another target from the UI** (still a Files-mode leftover).

## Anti-goals

- **Never auto-abort, never auto-continue past a residual** (the v3.11 apply rules,
  `useApplyFromPreview.ts`): a merge that stops with conflicts stays in progress until the
  user finishes or aborts it.
- **Never touch the target branch or the main checkout.** Everything happens in the task's
  worktree.
- **Never merge under a working agent's feet** (see "Agent running" below).
- **No growth of the main chunk beyond what lazy imports cost**: all of this lives in the
  workspace's lazy code, `MergeEditor` in a chunk of its own loaded on first need.

## Approaches considered

- **A — the whole flow, thin.** All five steps present in this slice, conflicts in the
  embedded editor, post-merge reduced to offering archive. One trip through the whole
  flow without leaving the workspace, but a large slice where every step stays shallow.
- **B — step 1 complete, steps 2–4 read-only (chosen by the maintainer).** The uncertain
  part (a conflict editor in the workspace, the apply against a worktree) gets the whole
  slice; PR / CI / merge exist in the classic interface and are wired next.
- **C — steps 2–4 first, no update.** Push, PR, CI, merge without the engine. Rejected: it
  leaves out what only GitWand does, and the conflicts that block a PR are exactly what
  step 1 settles.

## Design

### The mode

`useTaskMode.ts` gains `"integration"`. The mode bar shows three entries; the chord
`Ctrl+Cmd+3` / `Ctrl+Shift+3` joins the two existing ones in `useWorkspaceKeymap.ts`. A
new `workspace/IntegrationMode.vue`, mounted like `FilesMode.vue` (lazy, only once the
mode is first shown for a task).

The screen is one column of three steps, top to bottom, each a block with a state:

```
Integration — fix/login-redirect                    target: origin/master
──────────────────────────────────────────────────────────────────────────
1  Update from origin/master          12 behind · 4 ahead
   Predicted: 3 files conflict — 2 resolved by GitWand, 1 needs you
   [ Update from origin/master ]

2  Pull request                       #412 open  ↗
3  CI                                 ✗ 1 failing · 7 passing  ↗
──────────────────────────────────────────────────────────────────────────
```

During a merge in progress, step 1 expands into the conflict list + `MergeEditor`, with
**Finish merge** and **Abort merge**.

### Step 1 — state

Read on show, on the task's watcher events (refs / head / index, debounced, through
`useGatedWatcher` like Files mode) and on window focus:

- **target** — `taskChanges(path).target` (stack parent, created-from, default branch,
  upstream; the same resolution as Files mode). No target → step 1 says so and offers
  nothing.
- **the ref merged** — by the target's source (`changes.rs` `resolve_target`):
  - already a remote ref (`origin/<name>`, the default-branch fallback) → as is;
  - a local branch with an upstream (`branch.<x>.remote` / `merge`) → that upstream;
  - a `stack-parent` → the **local** parent branch (it is the parent's newest work, often
    unpushed; the CI argument below does not apply to a stack);
  - a local branch with no upstream → the local branch.

  The fetch (step 2 of Update) hits the remote of the chosen ref, or is skipped for a local
  ref. _My call: the PR's CI and GitHub's mergeability are computed against the remote
  branch, so that is what the task must contain; merging a stale local `master` would
  leave the PR still behind._
- **the task is its own target** — the task's branch is the target, or the target is the
  task's own upstream (the main checkout on `master`, whose target resolves to
  `origin/master`): step 1 says "This is the target branch; update it with Pull" and offers
  nothing (anti-goal: never touch the target). Steps 2–3 still show. _My call._
- **behind / ahead** — `rev-list --left-right --count <ref>...HEAD` (an existing helper or
  a small command, see "Backend").
- **repository state** — `gitRepoState(path)`: `clean`, `merge` (in progress), or another
  operation (rebase, cherry-pick, revert, bisect: step 1 shows it and offers nothing; that
  operation is finished in a terminal or the classic interface).
- **prediction** — `previewMerge(path, ref)` + the engine (`useMergePreview`), only when
  behind > 0 and the state is clean. Cached per (HEAD, ref oid); recomputed when either
  moves. Shows: up to date / clean merge / N auto-resolved / M need a decision.

### Step 1 — Update

Pressing **Update from `<ref>`**:

1. **Refusals, checked first** (each a sentence in the step, never a modal):
   - an agent in the task is **working** (`useAgentStatus`: any session of the task in
     `working`) → "An agent is working in this task. Update when it's waiting or done."
     An agent in `unknown` (no hook, no OSC, no title glyph: it may be writing) → the same
     sentence with **Update anyway**. _My call: `blocked`, `yourTurn`, `idle`, `exited`
     are allowed — the agent is not writing then; the merge's files appear to it like any
     outside edit._
   - uncommitted changes in the worktree → "Commit or discard your changes first", with a
     link that switches to Files mode (its Commit section, seventh slice). _My call: git
     can merge over some dirty trees, but a residual then mixes the user's edits with
     conflict markers, and Abort (`merge --abort`) cannot always restore them._
   - another operation in progress (above).
2. **Fetch** the target's remote (`gitFetch`), then re-read behind / ahead. Up to date →
   "Already up to date", stop.
3. **Snapshot** — the one `useApplyFromPreview.apply()` already takes before the operation
   (kind `resolution`), so the Time Machine can go back to before the update. No new kind,
   no second snapshot.
4. **Merge** — `gitMerge(path, ref, noFf=false)`. A clean merge commits itself (git's
   default message, `Merge remote-tracking branch 'origin/master' into <branch>`); step 1
   then shows "Updated — merged 12 commits" and step 2/3 refresh.
5. **Conflicts** → the v3.11 apply runs the engine on what git produced (the same
   `useApplyFromPreview` orchestration, with a `useGitWand()` instance whose cwd is the
   task's path). Files the engine fully resolves are written and staged; what is left
   stops in **residual**.

   The workspace builds its own `ApplyDeps` (classic wires them in `App.vue:1000-1052`,
   which the workspace does not mount): the conflicted set read from `git_status` of the
   worktree, staging through the backend, the snapshot, the refresh. `useGitWand.openPath`
   must not add the worktree to the recent folders (`useGitWand.ts:500`): a seam (an
   option) is added for that.

### Step 1 — residual

The conflicted files listed (path, hunks left), the first selected, `MergeEditor` beside
it (lazy chunk). **The core of the classic editing only** (maintainer, 2026-12-07):
resolve a hunk (ours / theirs / both), accept the engine's proposal, edit by hand, resolve
a whole file at once, save. A file whose conflicts are all decided is staged.

Left out of this slice, though classic has them (`App.vue` wires them, the workspace does
not mount it): undo / redo and `Cmd+S` in the editor, the resolution memory and its toast,
`.gitwandrc` automations, reporting a bad resolution (`CREATE_ISSUE_KEY` is optional in
`MergeEditor`, so the entry simply does not show). A wrong click is undone by Abort, then
the snapshot.

- **Finish merge** — enabled when no file is conflicted; commits the merge
  (`gitOperationAction(path, "merge", "continue")`, git's prepared message).
- **Abort merge** — confirm, then `gitOperationAction(path, "merge", "abort")`. The
  snapshot from step 3 stays in the Time Machine.

A merge in progress found on load (started elsewhere, or before a reload) shows this same
residual view: the state comes from git.

### Steps 2 and 3 — read-only

For a GitHub repository, the task's branch PR through the existing `ghBranchPr` helper
(`utils/backend-pr.ts`, used by the merged-PR hint), unchanged: it knows `open` and
`merged`, with no title and no draft flag, so the line shows number, open / merged and the
link; a closed or draft PR is read as "no open PR" for now. _My call: no backend change
for a read-only line._ and its checks through the existing live
CI source. Polled only while Integration is shown, on show and every 60 s, plus on window
focus. _My call on the interval: the live CI tab's own cadence, if it has one, wins._

- No PR → "No pull request for this branch yet."
- PR → number, state (open, merged), link ↗ (opens in the browser).
- CI → passing / failing (count) / running / none, link ↗ to the PR's checks.
- Not GitHub, or `gh` unavailable → "No pull request information for this repository."

### Watcher

`watchedFolderFor` (`useTaskMode.ts`) follows the task's own folder only in Files mode;
Integration needs the same (index / head / refs events of the worktree).

### Agent running and locks

The fourth slice locks a worktree while an agent runs; a lock does not stop `git merge`.
The refusal above is on agent status, not on the lock.

### Backend

Existing commands, with their dev-server routes: `git_fetch`, `git_merge`,
`git_operation_action`, `git_repo_state`, `preview_merge`, `snapshot_create`,
`task_changes`, the PR / CI lookups. If no existing command gives behind / ahead against an
arbitrary ref for a worktree, add one (`git_ahead_behind(cwd, ref)`), with its
`backend-*.ts` wrapper in a workspace-only file (never re-exported from `backend.ts`), a
dev-server route, a `commandRegistry.ts` entry, a `domains.mjs` entry and parity coverage.

### Activity feed

Out of this slice: no feed entry for an update. _(A finished or aborted update could be
one later.)_

### Strings and bundle

All strings in `locales/workspace/<code>.ts` (5 languages, `tw()`). `IntegrationMode.vue`
is in the workspace's lazy code; `MergeEditor` is imported with `defineAsyncComponent`
from it, so its chunk loads only when a residual is shown. Main chunk: measure; any growth
from the new lazy bindings is reported, and a budget raise asked of the maintainer, not
assumed.

## Testing

- Unit (vitest, real temporary git repositories, no mocked git layer): state reading
  (clean / merge in progress / other op), the ref chosen (remote-tracking vs local),
  behind / ahead, each refusal, the clean merge, a merge whose conflicts the engine
  resolves fully, a merge with a residual then Finish, then Abort; a merge in progress
  found on load.
- Component: the mode bar's third entry and chords; the three steps' states; the residual
  view's buttons enabled at the right time.
- Parity probe for any new command.
- QA in `dev:web` on the QA repository (`devlint/gitwant-git-tests`): a task behind its
  target with no conflict, with auto-resolvable conflicts, with a conflict needing a
  decision; a reload during a residual; an agent working (refusal); a PR with CI.

## Decisions (maintainer)

- The update strategy is a **merge of the target into the task**, not a rebase.
- "Green" means **the PR's CI**; the merge happens **on GitHub**.
- Scope: **option B**.
- Conflict editing: **the core only** (no undo / redo, memory, automations, report).

## Decisions (my call)

- Merge the target's **remote-tracking ref** after a fetch.
- Refuse while an agent is **working**; allow otherwise.
- Refuse on **uncommitted changes**, pointing to Files › Commit.
- A **snapshot** before every update (the apply's own, kind `resolution`).
- The ref merged by target source (remote ref as is, upstream for a local branch, local
  for a stack parent).
- No update when the task is its own target (main checkout on `master`).
- `unknown` agent status refuses with **Update anyway**.
- The PR line through the unchanged `ghBranchPr` (open / merged only).
- Read-only PR / CI for **GitHub** only.

## What is left to the builder

- Where the PR / CI lookups live and how their poll is shared with the merged-PR hint.
- Whether `useApplyFromPreview` takes the task cwd as is or needs a small seam.
- The exact layout of the residual view (list width, empty states).
