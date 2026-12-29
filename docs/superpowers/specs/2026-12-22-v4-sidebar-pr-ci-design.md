# v4 — PR number and CI state on every sidebar row (design)

Date: 2026-12-22. Branch: `v4`. Status: **decided 2026-12-28; slice 1 built 2026-12-29 (see "As built"), slices 2 and 3 not built.**

Source: `ROADMAP.md`, v4.0.0, "Follow-ups of this design pass (planned, decided 2026-12-14,
data option C, second half)": "PR number and CI state on every sidebar row: `gh` polling
across every task of every open repository (rate limits, refresh cost, the forge-agnostic
path)." The home spec lists it as its own follow-up ("the join this design builds makes it
cheap", `2026-12-21-v4-home-design.md`, Non-goals).

This spec treats the home slice (`docs/superpowers/specs/2026-12-21-v4-home-design.md`,
`docs/superpowers/plans/2026-12-21-v4-home.md`) as built: the store `useWorkspacePrs`, the
command `gh_my_prs`, the join `prOfTask`, the classifier `taskPrCase`, `WorkspacePr`,
`PrRepoRead`. Those names are cited from the plan, not from code on `v4`. Everything else is
cited from the `v4` checkout at `fa48edbe`.

## Why

The sidebar is the one surface always on screen. It says what each agent is doing (node,
subtitle) and how much it changed (+/−), but not what happened to the work once it left the
machine: whether the branch has a PR, and whether its CI is red. Today that is known only
by selecting the task and opening Integration, or by going to the home. A red CI on a task
that is not selected is exactly what a sidebar should show. The roadmap postponed it for
its cost (one `gh` read per task); the home's store removed most of that cost.

## Goals

1. A task row shows **its PR number** and **the CI state of that PR** (failing, running,
   passing), for every task of every open repository, with no read per task.
2. The row, the home and the feed **agree by construction**: the row reads the same store
   through the same join (`prOfTask`), never its own copy.
3. **Absence means "nothing known", never "none"**: a row never says "no PR" or "no CI".
   A read that failed is said once per repository, not guessed per row.
4. The merged-PR hint (number, Archive, Dismiss) keeps working exactly as today, and ends
   up on the same source as the open PR (slice 2).
5. What the store does not cover is written down per forge, and each gap has an answer:
   closed in this spec, closed in a later slice, or documented as not shown.

## Non-goals

- Per-check detail, check names, links to a failed job: Integration (`usePrStanding`,
  `ciRollup`) and the PR pane keep that.
- Review state, merge conflicts and "ready to merge" as marks on the row: they are in the
  chip's tooltip and on the home's For you (see decision 2 for the maintainer).
- Acting from the row: no merge, no re-run, no push. Archive and Dismiss on a merged PR stay.
- A closed (unmerged) PR on the row; merged-PR hints on GitLab, Azure, Bitbucket and Gitea
  (already "left for later" in the ROADMAP's fourth slice).
- The centre header's subtitle (`taskSubtitle`), the tray, the classic interface: unchanged.
- Guardrails, stopping agents, Bot triggers (other specs). `botCiSource.ts` is not touched,
  though it is a third per-task reader of the same fact (noted under Constraints).

## Anti-goals

- **A read per task.** No `gh_branch_pr` / `gh_pr_checks` loop over the rows, at any cadence.
- **A row-level cache.** The row does not keep a PR number or a CI state the store no
  longer holds (the home's D9 / P4: nothing invented from an earlier tick).
- **A fake green.** A rollup of `""` (no checks configured, or the best-effort read gave
  nothing) draws no mark; it is never shown as passing.
- **Colour alone.** Each CI state has its own glyph and its spoken text.
- **A faster clock because a row is on screen.** The sidebar adds no timer.
- **Code in the main chunk; pill-shaped chips or buttons.**

## Approaches considered

1. **The row reads the store as built, and nothing else.** One pure function over
   `prOfTask`; no backend. Covers your own PRs, the 10 most recent open PRs of each
   repository and the PRs where you are reviewer or assignee. Leaves two holes: an open PR
   on a task's branch that is none of those (a colleague's or a bot account's PR older than
   the 10 most recent), and merged PRs, which stay on the separate `useMergedPrHints` loop
   (one `gh_branch_pr` per task every 10 minutes).
2. **Add a read by branch to the store: one call per repository, every task branch in
   it** (recommended, as slice 2 on top of approach 1). A new `gh_task_prs(cwd, branches)`
   sends one GraphQL query with one alias per branch
   (`pullRequests(headRefName: $bN, states: [OPEN, MERGED, CLOSED], first: 5)`), any
   author, any age, any state. It closes both holes, retires the per-task merged loop on
   GitHub, and makes the home's `authored` list and its two fill lists redundant (they
   exist only to learn the PRs and branches of tasks), so the tick ends up with **fewer**
   calls than the home as built. Cost: a new command with its dev-server twin, and the
   store's merge rules (P5, P6) touched a day after they were written.
3. **Read per task, as Integration does** (`gh_branch_pr` then `gh_pr_checks`). Exact and
   forge-ready, but two calls per task per tick: 20 tasks is 40 calls a minute. This is
   what the ROADMAP flagged and what the home spec rejected (its approach 3).

**Recommendation: approach 1 as slice 1 (ships the row with no backend change), approach 2
as slice 2.** Slice 1 is useful alone and its gaps are honest (goal 3). Slice 2 is worth
it mainly because it puts "merged" and "open" on one source and cuts calls; it is the part
the maintainer should confirm (decision 1).

## Design

### What exists and is reused

- **The row** (`workspace/TaskRow.vue`). Line 1, in order: warning icon, label, the merged
  chip (`.ws-row__chip`, `row.prChip` = "#{0}", shown when `prMerged` is set), agent icons,
  +/− (`.ws-row__stat`), live-session count, feed bell with its count, unread dot. Line 2:
  branch when it differs from the name, then `rowSubtitle` (agents, status, minutes
  waited). Below, when `prMerged`: the strip `.ws-row__pr` with Archive and Dismiss. The
  row is one `<button>` (select); the "…" menu button is a sibling. The node on the trunk
  is the agent's status (`taskNodeLook`); `merged` only colours an idle node.
- **Width**: `useSidebarWidth.ts`, 200 to 480 px, default 260. At 260 a row has about
  215 px for line 1; the label already ellipsizes and has a tooltip (`rowTooltip`).
- **Merged hint**: `useMergedPrHints.ts` (`createMergedPrHints`): candidates are tasks
  with a registry id, not main, off the default branch, in the `showsArchive` group, GitHub
  only; `gh_branch_pr(cwd, branch, "merged")` per task, every 10 minutes, 2 at a time,
  only while the window has focus, silent on failure; shown only while the task's HEAD is
  the PR's head (`sameHead`) and its number is not `task.dismissedPr`. Wired in
  `WorkspaceBody.vue` (`mergedPrs`, `:pr-hint="mergedPrs.hintFor"`).
- **Integration** (`usePrStanding.ts`): for the shown task only, `gh_branch_pr` open, then
  merged, then closed, plus `gh_pr_checks` and `gh_pr_detail`; 60 s idle, 15 s while checks
  run (60 s after 10 minutes), none once merged. Its header says it is deliberately not
  shared with the merged hint; ROADMAP (tenth slice, "Decisions (my call, in the spec)")
  records "the PR poll is not shared with the merged-PR hint", and "sharing the PR poll
  with the merged-PR hint" under "Left for later slices".
- **The poll's fields, per forge** (checked in the code; two points differ from the home
  spec, see "Found wrong" at the end):

  | Forge (list command) | 10 most recent open | CI rollup in the list | Targeted read |
  |---|---|---|---|
  | GitHub through `gh` (`gh_list_prs_inner`) | yes | yes (`statusCheckRollup`, `rollup_status_checks`) | `gh_my_prs` |
  | GitHub with a Settings token (`rest_list_prs`) | yes | yes, best effort (`rest_rollup_for_sha`, check-runs of the head) | `gh_my_prs`, through `gh` only |
  | GitLab (`gl_list_mrs_inner`) | yes | yes, best effort within `ROLLUP_BUDGET` (5 s) | none |
  | Bitbucket (`bb_rollup_for_sha`) | yes | yes | none |
  | Azure (`rollup_from_checks` over `rest_pr_checks`) | yes | yes | none |
  | Gitea / Forgejo (`commands/gitea.rs`) | yes | **never** (`checks_rollup` stays empty) | none |
  | Cursor (`forgeSupportsPRs` false), or a forge not connected (`isForgeConnected`) | no | no | none |

  Rollup values are `FAILURE`, `PENDING`, `SUCCESS` or `""` on every forge.
- **`gh api graphql` precedent**: `gh_pr_count_inner` (`commands/gh.rs`), variables passed
  with `-f`, base repository from `gh_base_nwo`.
- **Rate limits** (GitHub docs, read 2026-12-22): GraphQL, 5,000 points per hour per user,
  a call costs at least 1 point, at most 2,000 points per minute
  (docs.github.com/en/graphql/overview/rate-limits-and-node-limits-for-the-graphql-api);
  REST search, 30 requests per minute (docs.github.com/en/rest/search/search). What one
  `gh pr list --json …statusCheckRollup` costs in points, and whether `gh pr list --search`
  counts against the search limit: **to verify in a spike** (`gh api rate_limit` before
  and after one store tick).

### What the store covers, and each gap

| Case | Covered by the store as built | Answer |
|---|---|---|
| Your open PR on a task branch (GitHub, `gh`) | yes (`authored`, heavy fields) | slice 1 |
| A PR where you are reviewer or assignee, in a repository with tasks | yes (filled, P2) | slice 1 |
| Any open PR among the 10 most recent | yes (poll) | slice 1 |
| Someone else's or a bot account's open PR on a task branch, older than the 10 most recent, you neither reviewer nor assignee | **no** | no chip in slice 1; closed by slice 2 |
| Merged PR | **no** (open only) | slice 1 keeps `useMergedPrHints`; slice 2 reads it by branch |
| Closed, unmerged PR | no | not shown on a row (non-goal); Integration tells it |
| GitHub with a Settings token and no usable `gh` | poll only; `gh_my_prs` fails, so the repository is `ok: false` | chips from the poll rows; the failure mark of D6 |
| GitLab, Bitbucket, Azure | the 10 most recent only | chip and CI for those; a task whose MR is older has no chip. A by-branch read per forge is slice 3, not designed here |
| Gitea / Forgejo | the 10 most recent, no CI | number only, no CI mark, ever |
| Main checkout on the default branch | not joined (P7) | no chip |
| Task with no branch (detached), archived task | not joined | no chip |

### Decisions (my calls, open to review)

- **D1 — One pure function, over the home's join.** `rowPr(task, group, prs, read)` calls
  `prOfTask` and returns what the row draws, or `null`. No second join, no second
  classifier: the tooltip's case comes from `taskPrCase`. Two other specs of this day read
  the same store and must go through the same join: the PR column of
  `2026-12-22-v4-worktrees-view-cleanup-design.md` (D8) calls this `rowPr`, and the review-comment
  Bots (`2026-12-22-v4-bots-review-comments-design.md` D1) take the row `prOfTask` joins and read its
  `updatedAt`. `rowPr.ts` is written by whichever of the two views is built first.
- **D2 — What the chip shows.** The existing `.ws-row__chip`, generalized, at its place
  after the label:
  - open PR: `#12` and a CI mark: failing (cross), running (ring), passing (check); no
    mark when the rollup is `""`;
  - draft PR: `#12` in the muted tone, CI mark as above, "Draft" in the tooltip;
  - merged PR: `#12` in the merged tone, no CI mark, and the Archive / Dismiss strip, as
    today; a dismissed merged PR shows nothing, as today;
  - no PR known for the task: nothing.
  The node on the trunk stays the agent's status: CI never colours it.
- **D3 — Tooltip and spoken text.** Tooltip: "Pull request #12 · checks failing", plus the
  `taskPrCase` wording when there is one (changes requested, merge conflicts, ready to
  merge). The same words join `spokenSessions` (the chip itself stays `aria-hidden`, as
  now). The CI words say "of the pull request": the rollup is about the PR's pushed head,
  not about local commits.
- **D4 — Room.** The chip does not shrink. When line 1 lacks room the label ellipsizes
  first (as now); below a row width the builder measures, the +/− stat is hidden before
  the chip is. Order of survival: label (to a minimum), PR chip, agent icons, feed and
  unread marks, +/−, live count.
- **D5 — While the store is not ready.** `state === "reading"` (first read at launch) or
  offline: open-PR chips are not drawn; rows gain them when the read ends. No "reading"
  text per row (the home has that line).
- **D6 — A failed read.** A repository with `ok === false` in the store's `repos` gets one
  warning mark on its **repository header** in the sidebar, tooltip "Could not read the
  pull requests of ‹repo›" (the home's D9 line, same key if the builder can share it). Its
  rows draw only what the store still holds for it (the poll's rows when only the targeted
  read failed; nothing when the poll failed). So a chip can disappear for one tick on a
  transient failure: accepted, because the alternative is a row-level cache (anti-goal).
  See decision 3 for the maintainer.
- **D7 — Stale.** The store's rows are at most one tick old (60 s) or absent; there is no
  "stale" look. The merged hint in slice 1 keeps its own 10-minute age, as today.
- **D8 — Cadence.** The store's 60 s for everything, CI running or not. Two event reads
  are added, both through the store's awaitable `refresh()`, coalesced by its in-flight
  guard and delayed 10 s (GitHub registers checks a few seconds after a push, see
  `usePrStanding`'s `expectChecks`): after an Integration action that changes the PR
  (`useIntegrationActions`: push, open, ready, merge), and when Integration's standing for
  the shown task changes kind (none → pr, pr → merged, the rollup's kind). An agent's own
  `git push` in its terminal is caught by the next tick. No 15 s loop for rows.
- **D9 — Click.** The chip is not a second target: it is inside the row's `<button>`, and a
  30 px target that changes mode beside the select target invites mis-clicks. Clicking it
  selects the task, like the rest of the row. The row's "…" menu (also its context menu)
  gains **Show pull request #12**: selects the task and opens the PR pane
  (`setPaneView(path, "pr")`) on GitHub, where the pane exists; on another forge it opens
  the PR's url in the browser (`openExternalUrl`) and the item reads "Open pull request
  #12 on ‹forge›". The terminal stays in view in both cases.
- **D10 — Integration keeps its own detailed read** for the shown task (per-check list,
  the head pin of the merge, 15 s while CI runs): it is the authority for an action, and
  the row is a summary. D8's event reads keep the row within seconds of it. They can still
  differ for up to one round trip; the row never overrides Integration.
- **D11 — Slice 2: `gh_task_prs`, the read by branch.** GitHub through `gh` only.
  - Per open GitHub repository with at least one joinable task, one call with that
    repository's task branches (those `prOfTask` would join: off the default branch for
    main). At most 50 branches per call, chunked beyond.
  - One `gh api graphql` query, one alias per branch, each branch a `-f` variable
    (`$b0: String!` …), never written into the query text; branch names validated as
    `check_branch_pr_args` does. Fields per PR: number, title, state, isDraft, url,
    author login, updatedAt, mergedAt, headRefName, headRefOid, isCrossRepository,
    headRepositoryOwner, baseRefName, reviewDecision, mergeStateStatus, the head commit's
    rollup state. Exact field names and the rollup's path: **to verify in a spike** against
    the installed `gh` (2.103.3 here) and a GHES host.
  - Choice among several PRs of one head name: an open one first; among open ones, the
    one whose `headRefOid` is the task's HEAD, else the one in the base repository, else
    the most recently updated; with none open, a merged one **only when its head is the
    task's HEAD** (`sameHead`, moved from `useMergedPrHints`).
  - In the store: `mergePrReads` takes these rows as heavy rows (they replace the poll's
    row for the same url); `reviewKnown` is true for them. The tick then calls `gh_my_prs`
    with an empty `task_repos`: the two searches stay, the `authored` list and the fill
    lists stop. The review-comment Bots depend on two fields of these rows, which must
    stay: `updatedAt` (their signal) and the author login (their "a PR you opened" test
    becomes `author == me` once the authored list is gone; bots-review-comments D1). A review hit is joined to its task by number, through the branch read.
  - `useMergedPrHints` stops for repositories the branch read covers; `hintFor` reads the
    store. `task.dismissedPr` and the strip are unchanged. With a Settings token and no
    `gh`, the old loop stays (it has a REST path, `rest_branch_pr`).
  - The feed: a merged row must not emit `closed` then `new-pr`; the plan's `prDiff` rules
    (P5) are extended and table-tested. The home's "PR merged" feed entry keeps one source.

### Shape of the code (builder may adjust)

Slice 1, frontend only:
- `workspace/rowPr.ts` (new, pure): `RowCi = "failing" | "running" | "passing" | null`;
  `RowPr { number; url; state: "open" | "draft" | "merged"; ci: RowCi; case: ReturnType<typeof taskPrCase> }`;
  `rowPr(task, group, prs, read: { ready: boolean }, merged: MergedPrHint | null): RowPr | null`;
  `rollupToCi(rollup: string): RowCi`.
- `TaskRow.vue`: prop `pr?: RowPr | null` replaces `prMerged`; the strip shows when
  `pr.state === "merged"`; the menu item; emits `showPr`.
- `TaskSidebar.vue`: passes `pr` per task and `prFailed` per group; forwards `showPr`.
  (`TaskRow.vue`'s "…" menu also gains items in `2026-12-22-v4-session-control-design.md` D9: the
  two slices are not built in parallel worktrees.)
- `WorkspaceBody.vue`: builds `rowPr` from the store and `mergedPrs.hintFor`; D8's pokes;
  `showPr` handler.
- `locales/workspace/<code>.ts` ×5: tooltip and spoken strings, the menu items, the
  repository mark. `apps/desktop/map/domains.mjs`: `rowPr.ts` in the workspace shell domain.

Slice 2:
- `commands/gh.rs`: `gh_task_prs(cwd: String, branches: Vec<String>) -> Result<Vec<TaskBranchPr>, String>`
  (`spawn_blocking`, `GH_TIMEOUT`), pure parser tested on JSON literals; registered in
  `lib.rs` with a `gh_task_prs_parity` re-export; an arm in `examples/parity_probe.rs`.
- `dev-server.mjs`: `POST /api/gh-task-prs { cwd, branches }`, parser in a sibling
  `dev-gh-task-prs.mjs` (the `dev-gh-branch-pr.mjs` pattern); `utils/backend-pr.ts`:
  `ghTaskPrs`; `utils/commandRegistry.ts`: `gh_task_prs: { route: "/api/gh-task-prs" }`;
  parity suite against a fake `gh` on `PATH`, as the home's `gh-my-prs` suite. If forges
  are already on the Rust bridge (`2026-12-22-v4-internals-rebuild-design.md` S4), the command
  declares `bridge: true` and has no Node twin.
- `workspace/prReads.ts`, `prDiff.ts`, `useWorkspacePrs.ts`: the third read, the merged
  state, coverage string `"+branches"`; `useMergedPrHints.ts`: skip covered repositories.

## Failure and edge cases

- Two tasks on one branch (a worktree listed under two repositories): taken once, as P7.
- A branch name reused after an archive: the old merged PR is not shown (`sameHead`).
- A fork PR whose head is named like a task branch: joined (P7); in slice 2 the head
  commit breaks ties.
- A PR retargeted, renamed or reopened: the next tick. A PR whose branch was deleted
  after the merge: slice 2 still finds it by head name.
- `gh` missing or logged out: `gh_my_prs` (and `gh_task_prs`) fail per repository; D6.
- GitLab's 5 s budget ran out: the rollup is `""`, so no mark for that tick (not "passing").
- `me` unknown: the chip and CI still show (they need no `me`); the tooltip's case is
  limited to conflicts and failing CI, as `taskPrCase` (P8).
- 30 tasks in one repository: slice 1, no extra call; slice 2, one query of 30 aliases.
- Notifications set to none: the store still reads (home D3), so the rows still show.

## By agent and by OS

- **Agents** (Claude Code, Codex, OpenCode, Vibe): nothing differs in the reading; the row
  reads the forge, not the agent. One consequence: a PR opened by an agent under another
  identity (a GitHub App or bot account) is not "authored by you", so in slice 1 it shows
  only while among the 10 most recent; slice 2 covers it.
- **macOS, Linux, Windows**: same paths; `gh` is spawned through the existing helpers
  (`gh_api_cmd`, `hidden_cmd`), arguments as an array, no shell, so a long query needs no
  quoting on Windows. Nothing here depends on the agent refusals specific to Windows.

## Constraints

- AGENTS.md: no `invoke()` outside `backend.ts`; registry entry and dev-server route for
  the new command; arguments as arrays; strings in the five workspace dictionaries; map
  declaration; Composition API.
- Bundle: main chunk unchanged; total raised to the measured value and reported.
- One source per fact: after slice 2, rows, home and feed read the store; Integration
  (shown task, detailed) and `botCiSource` (Bots, on their own trigger) remain separate
  readers by design. Folding them in is not proposed here.
- Standing rules: nothing irreversible is added; no placeholder; no fake zero.

## Proposed slices

1. **The row on the store as built** (D1–D10): frontend only.
2. **The read by branch** (D11): backend, the store's rules, the merged hint moved.
3. **Other forges by branch, and their merged hints**: not designed here; each forge needs
   its own check of what its CLI or API can filter by source branch (to verify).

## Left to the builder

- The glyphs, tones and exact chip metrics within the v4 visual language; the contrast
  pairs added to `workspaceTheme.contrast.test.ts`.
- The width under which +/− gives way (D4), by container query or measured width.
- Whether the repository mark shares the home's string key.
- Whether `gh_task_prs` returns `PullRequest` rows plus a head oid, or its own type.

## Tests

- `rowPr.test.ts`: every state of D2; rollup mapping including `""`; not ready (D5); a
  failed repository with and without poll rows (D6); main on and off the default branch;
  merged with HEAD moved; dismissed; `me` unknown; Gitea (number, no CI).
- `TaskRow` (jsdom): the chip and its spoken text per state; the strip only when merged;
  the menu item and its event; nothing interactive nested in the row button.
- Shell harness: a red CI appears on a row that is not selected after a store tick; an
  Integration push pokes one refresh, not several; the repository mark on a failed read.
- Slice 2: Rust parser cases and their dev-server twins on the same JSON literals (two PRs
  on one head name, merged with another head, fork, empty); parity; `prReads` / `prDiff`
  tables (no `closed` + `new-pr` burst on merge; no feed burst when coverage changes);
  `useMergedPrHints` skipping covered repositories.

## QA owed (dev:web, then Tauri)

On `devlint/gitwant-git-tests`: a task PR with CI going running → failing → passing while
another task is selected; a draft; a merged PR (chip, strip, Archive, Dismiss, relaunch);
a PR older than the 10 most recent, yours, then a colleague's (no chip in slice 1, chip in
slice 2); the menu item on GitHub (pane) and on a GitLab repository (browser); the
sidebar at 200, 260 and 480 px with a long name, two agents and +/−; `gh` logged out (the
repository mark, no stale chip); offline; a Gitea repository (number only); both themes;
English and French; a screen reader pass on one row. Tauri: the same on macOS, then
Windows and Linux. Spike before slice 2: points spent per tick, read with
`gh api rate_limit`, with 5 repositories and 20 tasks.

## Decisions for the maintainer

1. **Build slice 2 (the read by branch), or stop at slice 1?** Recommended: build it. It
   closes the colleague / bot PR gap, puts the merged hint on the same source, and replaces
   up to three lists per task repository with one query. If no: the row ships with the gaps
   of the table above, and `useMergedPrHints` stays as a second reader. Note that it
   rewrites part of the home's store a day after it was built, and that the home spec's
   anti-goal reads "the only added read is bounded by your own PRs, never per task": this
   read is one call per repository, but its size grows with the tasks.
2. **CI only on the chip, or the task's PR case too** (changes requested, conflicts, ready
   to merge)? Recommended: CI only, the rest in the tooltip, because the roadmap line says
   "PR number and CI state" and line 1 has little room. If the other: one more mark on the
   chip and a tone for "needs you"; the row then repeats the home's For you.
3. **A chip that disappears for a tick when a read fails (D6), or the last known number
   held, dimmed?** Recommended: follow the store (disappear), with the mark on the
   repository header. Holding it needs a last-good copy per row and contradicts the home's
   D9, which was the spec author's call, not a recorded decision of yours.
4. **Click (D9): no separate target and a menu item, or a clickable chip that opens the PR
   pane?** Recommended: the menu item. A clickable chip means taking the chip out of the
   row's button (layout work) and a small target next to the select target.
5. **Cadence (D8): 60 s for all, plus reads after GitWand's own actions.** Recommended.
   The other answer, a faster store tick while any row's CI runs (say 20 s), triples the
   calls for every repository whenever one pipeline runs; to be decided only after the
   rate spike.
6. **Should Integration read number and state from the store** and keep only checks and
   detail to itself? Recommended: not now (D10); ROADMAP records the separation as a spec
   call and the sharing as "left for later". If yes: a separate slice touching the merge's
   head pin, with its own QA.

## Found wrong in earlier documents

- Home spec, "What exists": "REST path … `checks_rollup` is always empty, no
  `mergeable_state`". Only `json_to_pr` leaves them empty; `rest_list_prs` then fills both
  per PR (`rest_pr_detail_enrich`, `rest_rollup_for_sha`, `commands/github_api.rs`).
- Home spec, Non-goals: "GitLab's list has no pipeline status, so a GitLab task shows no
  CI item". `gl_list_mrs_inner` fills `checks_rollup` from the pipeline (best effort, 5 s).
  The same stale statement is in a comment of `classifyInboxPr` (`useLaunchpadInbox.ts`).
  With `taskPrCase` as planned (P8), a GitLab task with a red pipeline **will** get a CI
  item on the home.
- ROADMAP's line for this item says "`gh` polling across every task": after the home
  slice no per-task polling is needed; the line should point to this spec once reviewed.

## As built: slice 1 (2026-12-29)

- The home's join is `prsOfTask` (a list, not `prOfTask`): the row takes its first, the one the
  home's quiet line names. `rowPr.ts` holds the join, the mark and the words.
- An open pull request comes before the merged hint, except a fork's: that one joins by branch
  name only, while the hint is for the task's own HEAD.
- D4: beside the chip, +/− wraps out of sight first, then the name shrinks (3 characters at
  least). The live count goes below 300 px of sidebar and the agents' icons below 235 px: line 2
  names the agents. Container query on the sidebar's list.
- D6: the mark follows the store's per-repository read, as the home's line does, offline too.
- D8: `readSoon()` in the store: 10 s counted from the last call, and a read already running is
  followed by another (it may have missed the change). Integration says `pr-moved` when its
  standing differs from the last known one, never on its first read.
- D9: on GitHub, where the pane has no room or the folder cannot be read, the entry opens the
  browser instead of nothing.
- After a merge made in GitWand the open chip goes within seconds, but the merged one still waits
  for the 10-minute hint: slice 2 puts both on one read.
- Not verified: a real forge (the browser QA used faked answers), Tauri, a screen reader.

## As built: slice 2 (2026-12-29)

- `gh_task_prs` answers every candidate, at most the 5 latest open or merged pull requests of each
  branch, with `head_ref_oid` and `merged_at`; the frontend picks, since it knows each task's HEAD.
  Closed ones are not asked for. An answer that lacks a branch is an error, never "no pull request".
- Merged pull requests stay out of the store's `prs` (open ones only) and are kept apart
  (`mergedOf`). So the home and the diff needed no new rule: a merge is one "closed", and nothing
  that is merged can come back as "new". One that merged between the poll and this read leaves at once.
- `prsOfTask` puts the one at the task's HEAD first, even a fork's, then the repository's own.
- The merged hint reads the store and keeps the last read that worked. The 10-minute loop runs only
  where the branches were never read (no `gh`), and waits for the store's first read.
- When the read by branch of a repository fails, its header says so and the next tick asks
  `gh_my_prs` for your own pull requests there, as slice 1 did. Otherwise that list is not read.
- Labels, assignees and comments are not asked for: a task's row uses none, and each costs points.
  With the reviewers added, the query costs 1 point for a few branches, 2 for 20 and 6 for 50 (the
  spike's 1 / 1 / 3 had no reviewers). Four tasks a repository stay at 1: the 12 points a tick hold.
- Your own pull requests on branches without a task are now known only among the 10 most recent.
- A task that changes branch waits for the next tick (a minute at most) unless the poll has its
  pull request.
- Not verified: a GHES host, Tauri.

## Spike RATE: measured 2026-12-29

`gh` 2.103.3 on `devlint/GitWand` (no open pull request that day). The `rate_limit` counter lags by
several calls, so the costs are the ones GitHub returns (`rateLimit.cost`) for the queries `gh` sends.

| Call | GraphQL points |
|---|---|
| Poll, 10 most recent | 1 |
| Authored list, 50 (one per task repository) | 3, plus a second small request (not measured, counted 1) |
| Fill list, 50 (only with a review or assignment hit) | 3, plus the same |
| `gh search prs` | one search request of the 30 a minute, plus a small GraphQL request (counted 1) |
| Read by branch, 1 / 20 / 50 branches | 1 / 1 / 3 |

Computed from it, for 5 repositories and 20 tasks, a tick a minute, against 5,000 points an hour
shared with the user's agents and terminals:

- as built: 27 points a tick, about 1,600 an hour; up to 67 a tick, about 4,000 an hour, when every
  repository has a review and an assignment hit;
- with slice 2: 12 points a tick, about 720 an hour, whatever the hits.

The query of D11 works as written: every field exists, the rollup is at
`commits(last: 1).nodes.commit.statusCheckRollup.state`, and 50 branches answer in about 2 s. Not
tried: a GHES host.
