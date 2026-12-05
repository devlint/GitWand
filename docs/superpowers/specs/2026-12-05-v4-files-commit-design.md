# v4 — Commit from Files mode, with the classic gates

Date: 2026-12-05. Requested by Laurent ("next feature", then "first reading": a commit
form in Files for the human, not a gate on the agent's own commits). He asked to dive in
rather than discuss: the calls below marked **(my call)** are mine, to be checked.
Roadmap: `ROADMAP.md`, fifth slice "Left for later slices: committing, staging and
discarding from Files (the next slice, with commit review as a Git-boundary control)".

## Why

Files mode (fifth slice) shows what a task changed and allows the small fix, but to
commit what the agent left uncommitted — or the fix just made — the maintainer goes back
to the terminal or to the classic interface. The classic interface's commit carries two
checks that the terminal does not: a fresh secrets scan of the staged diff, and the
Commit Review decision (Review / Vouch / Skip, recorded as a `GitWand-Review` trailer).
Committing from Files with those same checks makes the workspace a place where work
crosses the Git boundary under control, whatever CLI produced it.

## Today

- `workspace/FilesMode.vue`: left pane (Changes / All files) + `FileEditorArea`. It
  already loads `getGitStatus(taskPath)` (staged / unstaged / untracked / conflicted)
  through `useWatchedLoad`, refreshed by the task watcher and window focus;
  `useTaskChanges.statusToEntries` turns it into `RepoFileEntry[]` with `section`.
- Classic commit: form in `components/RepoSidebar.vue` (props/emits only), state and
  `commit()` in `composables/useGitRepo.ts` (a 2,000-line factory; too heavy to
  instantiate per task), gates in `App.vue`: `handleCommitRequest` (secrets
  `scanNow` + confirm), `proceedToCommit` (`reconcileIterationsForHead`,
  `resolveCommitReviewGate`, decision modal, `computeCurrentCoverage`,
  `buildReviewTrailer`, `appendReviewTrailer`, success detected by a hash change,
  then `clearReviewState`), the decision handlers, `onReviewStagedClicked`,
  `commitReviewUnresolvedRisks`, and three lazy modals (`SecretsFindingsModal`,
  `CommitReviewModal`, `CommitReviewDecisionModal`).
- `useCommitReview` and `useSecretsScanner` are factories (one instance per host is
  fine); `useCommitMessage` has module-level state with `generatingCwd`.
- Stage / unstage / discard: `gitStage`, `gitUnstage`, `gitDiscard(cwd, paths,
  untracked, snapshots)` in `backend.ts`; `utils/discardPlan.ts` (`planDiscard`,
  `summarizeDiscard`) orders unstage → checkout → clean.
- Main chunk at 1,015 KB, budget 1,015 KB, no margin. The workspace chunks are lazy.

## Goals

1. In Files mode, a **Commit** section shows the task's uncommitted files split into
   **Staged** and **Changes** (unstaged + untracked), with per-file stage / unstage /
   discard and per-section Stage all / Unstage all / Discard all.
2. A message (summary + description) and **Commit** (button and `Cmd/Ctrl+Enter`), with
   the project identity (`commitIdentityFor(taskPath)`).
3. **The same gates as the classic commit**, through one shared pipeline: the fresh
   secrets scan with its confirm and findings modal, the Commit Review decision modal
   and trailer, "Review staged" with its findings modal.
4. **Generate the message with AI** (`useCommitMessage`), with the commit signature
   setting applied as in the classic form.
5. The classic interface behaves exactly as before.

## Non-goals

- Hunk or line staging (the classic diff viewer keeps it), amend, the Conventional
  Commits picker, commit templates, `#` issue autocomplete, Signed-off-by / Reviewed-by
  trailers UI, push. **(my call: the smallest form that carries the gates; each can
  follow.)**
- A gate on the agent's own `git commit` (the other reading Laurent did not pick).
- Commit Review's "Fix with agent" from the workspace modal (hidden there) **(my call:
  the classic version opens a new terminal in the classic panel; in the workspace it
  should send to the task's agent, a design of its own)**.
- Per-project identity resolved through the main repository for a linked worktree
  (roadmap "Per-project identity everywhere" item).

## Anti-goals

- Never commit without the gates the classic commit applies; never record a review
  decision the user did not click (cancel = no commit, as decision D8).
- Never discard without a confirmation naming what goes (agent work may be unsaved
  anywhere else). **(my call: the classic single-file discard has none; here every
  discard asks.)**
- Never grow the main chunk: the main bundle stays ≤ 1,015 KB.

## Approaches

- **Extract the pipeline into a composable shared by App.vue and Files mode (chosen).**
  `composables/useCommitPipeline.ts` owns the gate flow, the modal flags, the decision
  and pending trailers, and the modal props/handlers; each host renders the three lazy
  modals. One implementation of the gates means the workspace cannot drift from the
  classic rules. The extraction is its own commit with no behaviour change, App.vue's
  existing tests unchanged.
- Copy the gate flow into the workspace: faster, but two copies of security-relevant
  logic that will drift. Rejected.
- Instantiate `useGitRepo` per task and reuse `RepoSidebar`'s form: drags log, branch,
  polling and watcher state per task, and RepoSidebar is a 3,600-line classic
  component. Rejected.

## Design

### Shared pipeline — `composables/useCommitPipeline.ts`

`useCommitPipeline(opts)` with, at least: `cwd: () => string | null`,
`stagedCount: () => number`, `commit: (trailers: string) => Promise<boolean>` (true when
a commit was made), `onError(msg)`, `confirm` (the host's `askConfirm`), `settings`,
`locale`, `t`. It creates (or receives) the host's `useSecretsScanner` and
`useCommitReview` instances and exposes: `request(trailers)` (= today's
`handleCommitRequest`), the decision handlers (review now / vouch / skip / cancel),
`reviewStaged()`, `unresolvedRisks`, the modal flags and the props each modal needs.
The success signal moves from "lastCommitHash changed" to `commit()`'s boolean.
App.vue keeps its template and wiring, now reading from the pipeline; the staged-set
watcher that drives `secretsScanner.scan` moves with it or stays per host
(builder's call), behaviour unchanged.

### Files mode commit — `workspace/useTaskCommit.ts` + `workspace/TaskCommitPanel.vue`

- State per task, kept in a module map keyed by task path so a draft survives
  switching tasks and modes until the app closes **(my call)**: summary, description.
- Staged count and lists from FilesMode's existing `getGitStatus` load (no new command).
- Actions call `gitStage` / `gitUnstage` / `gitDiscard` (via `planDiscard`), then
  refresh both of FilesMode's loads.
- `commit(trailers)`: `gitCommit(taskPath, message, commitIdentityFor(taskPath))`, then
  clear the draft (description back to the signature default) and refresh.
- Panel at the bottom of the left pane, under Changes / All files, collapsible, with
  its file count **(my call)**. Rows: status letter, name, folder dimmed; buttons
  stage/unstage and discard; a click opens the file's Uncommitted diff in the editor.
- Commit disabled when nothing is staged, the summary is empty, a commit is running, or
  files are conflicted (with the reason in the tooltip) **(my call for conflicts)**.
- **An agent working in the task** (any tab of the task with status `working`): Commit
  first asks "An agent is working in this task; its next changes will not be in this
  commit" **(my call: a Git-boundary courtesy, not a block)**.
- Discard confirmations through the workspace `askConfirm`, text from
  `summarizeDiscard`; snapshots per the existing setting.
- Findings modal "Jump to" opens the file in the Files editor; "Fix with agent" hidden.
- Strings: new keys in `locales/workspace/<code>.ts` (5 languages); the modals keep
  their existing main-locale keys.

## Tests

- Pipeline: the gate cases already covered for App.vue keep passing; new unit tests on
  `useCommitPipeline` for secrets confirm (proceed / cancel), decision prompt (vouch,
  skip, cancel → no commit, review now → no commit), trailer appended, review state
  cleared only after a successful commit.
- `useTaskCommit`: stage / unstage / discard call order (planDiscard), draft per task,
  commit message assembly, disabled reasons, agent-working confirm.
- Real git repo tests where the git layer is involved (AGENTS.md: no mocked git).
- QA `dev:web` on the QA repository clone: stage, unstage, discard (tracked, staged
  addition, untracked), commit with a fake secret (confirm), with Commit Review on
  (decision modal, trailer in `git log`), AI message, commit while an agent works.
- Bundle: `pnpm build && node perf/bundle-check.mjs`; main ≤ 1,015 KB; a raise of the
  total budget goes to the maintainer.

## Left to the builder

Exact file split inside the workspace (one composable + one component suggested), the
pipeline's option names, and where the staged-set watcher lives — as long as the classic
behaviour is unchanged and the gates are the same code for both hosts.
