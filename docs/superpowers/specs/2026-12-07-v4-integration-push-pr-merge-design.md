# v4 — Integration mode, second slice: push, open the PR, merge it

Source: `ROADMAP.md`, v4, tenth slice "Left for later slices" (push, PR creation and merge
from the mode; a draft or closed PR told apart from an open one; post-merge archive).
Eleventh v4 slice. Builds on `2026-12-07-v4-integration-mode-design.md` (the first slice:
step 1 end to end, steps 2–3 read-only). Scope chosen by the maintainer on 2026-12-07:
approach A below; the agent-driven PR and the rest are later.

## Why

The maintainer's flow to bring a task home (from the first slice's spec): update the task
from its target, **push and open the PR, wait for its CI, merge it on GitHub**, then the
post-merge steps. The first slice does the update; steps 2 and 3 only show where the PR
stands, so finishing a task still means a terminal or the browser. This slice makes the
mode carry the task from "up to date" to "merged", then offers to archive it.

**Both actors, always.** Sometimes the maintainer pushes and opens the PR; sometimes the
agent does it from its terminal (`git push`, `gh pr create`). The mode therefore never
assumes it was the one acting: it reads the real state (local commits not on the remote,
the branch's PR whoever opened it, its draft / open / closed / merged state, its CI) on
every show and refresh, and offers only the action that is missing. A PR the agent opened
appears in place of the creation form; a push the agent made makes the push step quiet.

## Goals

1. **Push** — step 2 says where the branch stands against its remote: not published,
   N commits not pushed, up to date, or diverged. **Push** publishes it (`--set-upstream`
   the first time). After an update from the target, the merge commit is one of those
   commits, so the flow reads naturally: update → push.
2. **Open the PR** — when the branch has no open PR, a short form in the mode: title,
   body, draft, base = the task's target (shown, not editable). Title and body come
   prefilled; **Generate** fills the body with the same AI PR description as the classic
   interface (`usePrDescription`, the user's templates).
3. **The PR's state told apart** — open, draft, closed without merging, merged, each a
   sentence with the PR's number and link. A draft offers **Ready for review**. A closed
   PR is named and the form offers to open a new one.
4. **Merge on GitHub** — step 3 (the PR's CI, as today) gains **Merge** with a method
   (merge commit, squash, rebase), behind a confirmation. When the merge is not possible
   a sentence says why instead (see Refusals).
5. **After the merge** — the mode says the task is merged and offers **Archive the task**
   (the fourth slice's archive, same confirmation and same teardown).

## Non-goals (later slices)

- Asking the task's agent to open the PR (approach B): needs sending text to the agent's
  terminal, which does not exist yet ("Fix with agent").
- Reviewers, labels, assignees, milestones, templates picker in the form; editing an
  existing PR's title or body; changing the base.
- Auto-merge ("merge when green"), the merge queue, deleting the remote branch after merge.
- Post-merge rebuild commands; refreshing the main checkout's target after the merge.
- Force push of any kind. A diverged branch is named, never overwritten.
- Forges other than GitHub for steps 3–4 (push works with any remote: it is git).
- A feed entry for a push, a PR opened or a merge.
- Choosing another target.

## Anti-goals

- **Never act on a state the mode has not just read.** Every action re-reads what it
  depends on right before running (the remote's tip, the PR's head and state), so an agent
  that pushed or opened a PR meanwhile is never overwritten or duplicated.
- **Never merge something other than what the user sees.** Merge is refused while the
  local branch has commits the PR does not have, and the merge is pinned to the PR head the
  mode showed (`--match-head-commit`), so a push landing between the read and the click
  makes GitHub refuse rather than merge unseen commits.
- **No second PR.** Creating is offered only when the branch has no open PR, checked again
  just before `gh pr create`.
- **Nothing irreversible without a question.** Merge asks first (method, base, PR number in
  the message). Push and Ready for review do not ask: both are undoable or harmless.

## Constraints

- **Bundle.** Main chunk is at its budget with no headroom (1,021 KB, 1,045,800 B): nothing
  new may reach it. Everything lives in the lazy Integration chunk; `usePrDescription` and
  its imports are loaded from there (`useAIProvider`, `useI18n`, `useAiTemplates` are
  already in main, which is fine; the rest must not be pulled into main). Total assets
  budget (5,164 KB) may need a raise: measure and ask the maintainer, as before.
- **Strings** in `locales/workspace/<code>.ts`, all five languages, through `tw()`.
- **IPC** through `backend.ts` / `backend-pr.ts` only. Every command used must have a
  dev-server route so `dev:web` QA tests what ships: `ghPrReady` has none today
  (`requires Tauri`) and needs one, with parity coverage where deterministic. A new or
  changed Rust command gets its `commandRegistry.ts` entry and `map/domains.mjs` domain.
- **Real git in tests**, no mocked git layer; the GitHub side is injected as deps (as
  `createPrStanding` does today).
- **Polling rules** (apps/desktop/CLAUDE.md): nothing polls while the mode is hidden or the
  document hidden; reuse `usePrStanding`'s schedule rather than adding a second poll.
- Everything runs in the task's worktree; the main checkout and the target branch are never
  touched (as in the first slice).

## Approaches considered (for opening the PR)

- **A. A short form in the mode — chosen.** Title, body, draft, base fixed to the target,
  Generate through `usePrDescription`. Stays in the workspace, reuses the classic AI
  description. No reviewers / labels for now.
- **B. Ask the task's agent to open it.** Very v4 (the agent knows its work best), but
  fragile today: the agent may be busy or gone, nothing tells when it is done, and sending
  to its terminal does not exist yet. A later slice, once that exists.
- **C. Hand off to the classic `PrCreateView`.** Nothing to build, but leaves the workspace
  mid-flow, against the point of v4.

Maintainer's choice: A, "the rest later".

## Design

### Steps as the mode shows them

```
1. Update from main            (first slice, unchanged)
2. Publish                     "3 commits not pushed"            [Push]
   Pull request                #412 open · link                  [Ready for review]  (draft)
                               — or the form, when none is open —
3. CI and merge                CI passing (12)                   (method ▾) [Merge]
                               — or the sentence that blocks it —
   Merged                      "#412 merged into main"           [Archive the task]
```

Step numbering and exact layout are the builder's, within the existing column of steps.

### Push (step 2, first half)

- **State, read from git** (local, cheap, no network): the branch's upstream and
  ahead / behind against it (`git_ahead_behind`, already used by the first slice), or
  "no upstream". The upstream's tip is the last fetched one: the line says so only if it
  matters (diverged). A fetch happens before pushing, not on every read.
- **Lines**: not published · N commits not pushed · up to date · diverged (N local,
  M on the remote: "the remote has commits this task does not have — update or pull from a
  terminal"; no button).
- **Push**: fetch the branch's remote, re-read ahead / behind; if now behind, show the
  diverged line and stop. Else `gitPush(cwd, setUpstream = no upstream)`. A rejected push
  (hook, protection, non-fast-forward race) keeps git's message under the step.
- **Refusals**, the first slice's set and wording reused (`integrationRefusal.ts`): an agent
  working refuses (unknown asks **Push anyway**), another operation in progress (merge,
  rebase…), detached HEAD. Uncommitted changes do **not** refuse a push (they are simply
  not pushed); the line notes them, pointing to Files mode.
- No commit-review or secrets gate here: they run at commit time (Files mode, seventh
  slice). Builder's note, my call: "push held until validated" from the roadmap is met by
  the push being an explicit click in the mode; a held push queue is a later idea.

### The PR (step 2, second half)

- **Lookup** extends `usePrStanding`: for the branch, the open PR if any (now with
  `draft`), else the merged one, else the most recent closed-unmerged one. The standing
  gains `state: "open" | "draft" | "closed" | "merged"`. For an open or draft PR it also
  reads what Merge needs (below) through `ghPrDetail` (head SHA, mergeable state, review
  decision, viewer can merge). `gh_branch_pr` today accepts `open` and `merged`; adding
  `closed` (and `isDraft` to its fields) is the expected route, REST and `gh` paths both,
  dev-server mirrored. The builder may choose another route that keeps one lookup.
- **A merged or closed PR counts only for the work it holds** (my call, the sidebar's
  merged-PR hint rule in `useMergedPrHints.ts`): it is the task's PR only while the local
  HEAD equals its `head_ref_oid`. A task with newer commits (a reused `task/<name>` branch,
  work continued after the merge, an update from the target after it) is treated as having
  no PR: the push step and the form show, and the old PR is named in one line ("#410 was
  merged; these commits are not in it"). So the PR standing takes the local HEAD as an input.
- **A PR whose base is not the task's target** (typically one the agent opened with a bare
  `gh pr create`, which targets the default branch, for a stacked task or one created from
  another branch) — decided by the maintainer: **warn, do not block**. One sentence under
  the PR line ("this PR targets `main`; the task's target is `feat/x`"), Merge stays
  offered, and the merge confirmation names the PR's actual base. Merge and every line use
  the PR's base, never the target, once a PR exists.
- **Open / draft / closed / merged** lines, each with `#n` linking out (existing
  `openExternalUrl`). Draft: **Ready for review** (`ghPrReady`, plus its dev-server route).
- **The form** shows when there is no open or draft PR and the branch is published with
  nothing unpushed (an unpublished branch shows "Push first"; `ghCreatePr` already refuses
  an unpublished branch). Fields:
  - **Title**: the commit subject when the branch has exactly one commit over the target,
    else the task's label (`taskLabel.ts`).
  - **Body**: the branch's commits over the target, one `- subject` per line.
    **Generate** replaces it via `usePrDescription` (confirm before replacing a body the
    user edited; same confirmation as classic).
  - **Draft** checkbox, off.
  - **Base**: the task's target branch name (`TaskTarget`), shown read-only. A target that
    is not a branch (a tag, an id) offers no form: a sentence says so.
  - **Open the PR**: re-check that no open PR exists for the branch, then
    `ghCreatePr(repoPath?, title, body, base, draft)` with the same fork / `upstream`
    targeting the classic panel uses (#300, #313) — the builder reuses its defaults, not new
    logic. The standing refreshes at once.
- The form's text is kept per task while the mode stays mounted (switching tasks and back
  does not lose a half-written body); not persisted across a reload (my call).

### Merge (step 3)

- **Shown** for an open, non-draft PR. **Method**: merge commit, squash, rebase; the last
  one used is remembered per repository (localStorage, my call), default merge commit.
  GitHub refuses a method the repository disallows; its message is shown.
- **Blocks, each a sentence instead of the button** (first matching one):
  1. local commits not in the PR (the local HEAD is not the PR's head): "push first";
  2. CI failing / running (the existing rollup); CI `none` does not block;
  3. merge conflicts with the base (mergeable `CONFLICTING`): points to step 1;
  4. review required or changes requested (review decision);
  5. the viewer cannot merge (`canMerge === false`; `null` does not block);
  6. GitHub's other merge-state blocks (`BLOCKED`, `BEHIND` when the branch must be up to
     date): GitHub's own reason is named generically, with the link.
  The same agent / operation refusals as push apply (an agent working may be about to push).
- **Merge**: confirmation (PR number, base, method), then re-read the PR (state, head SHA);
  if it changed, refresh and stop. Else `ghMergePr` pinned to the head SHA the user saw. The
  current `gh_merge_pr` has no head pin: adding an optional `matchHeadSha` (gh
  `--match-head-commit`, REST `sha`) is expected, mirrored in the dev-server. No
  `--delete-branch` (the local branch lives in the task's worktree).
- **After**: the standing reads merged; polling stops (as today for merged).

### After the merge

- "Merged into `<base>`" with the link, and **Archive the task**, which runs the fourth
  slice's archive for this task (`useTaskArchive`): same confirmation, same teardown
  (worktree removal rules unchanged). The mode itself does not refresh the target in the
  main checkout.

### State and refresh

- One composable per concern, as the first slice: a push-standing (git, local reads,
  refreshed with the integration state's own watcher / show / focus) and the extended
  `usePrStanding` (forge, its existing schedule). Actions live in small `create*` functions
  with injected deps, tested without the UI.
- After any action the mode refreshes both standings. A push or PR made from the agent's
  terminal shows up on the next refresh (watcher for git, poll / focus for the forge).

## Decided by the maintainer

- Approach A (form in the mode, AI-generated body available); B and C later.
- Both actors are anticipated: the mode reads the state, whoever acted.
- An existing PR whose base differs from the task's target: warn, Merge still offered, the
  confirmation names the real base.
- From the first slice: merge (not rebase) into the task; "green" is the PR's CI; the merge
  happens on GitHub.

## My calls (to check)

- Uncommitted changes do not refuse a push (they are not part of it).
- No extra gate on push beyond the click; commit review stays at commit time.
- Merge asks for confirmation; push and Ready for review do not.
- Merge refused while local commits are missing from the PR, and pinned to the PR head.
- Closed PR: named, and the form offers a new PR (no reopen).
- Merge method remembered per repository; no delete-branch; no auto-merge.
- Form text kept per task while mounted, not across a reload.
- Same agent refusals for push and merge as for the update.
- A merged / closed PR is the task's only while the local HEAD equals its head (the
  sidebar's merged-PR hint rule); newer local commits mean no PR.

## Left to the builder

- Exact layout of the steps, wording (within `tw()`), which sentence wins when several
  blocks hold beyond the order above.
- Whether the closed / draft lookup extends `gh_branch_pr` or uses another single lookup.
- How `usePrDescription` is fed the branch's commits / diff in the worktree (it takes a cwd).
- Tests per composable; parity coverage for any new or changed deterministic command.

## QA (`dev:web`, then owed in Tauri)

On `devlint/gitwant-git-tests`: push a new branch (first publish), push after an update,
diverged branch, agent working / unknown, open a PR (generated body, draft), a PR the agent
opened from the terminal appearing in place of the form, Ready for review, CI running then
green then Merge (each method once), a block for each reason that can be staged (unpushed
commit, failing CI, conflict, closed PR), Archive after merge.
