# v4 Commit from Files mode — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Commit section in Files mode (stage / unstage / discard, message, AI message, Commit) that goes through the very same secrets and Commit Review gates as the classic commit.

**Architecture:** First extract App.vue's gate flow into `composables/useCommitPipeline.ts` with no behaviour change; App.vue becomes its first host. Then the workspace gets `workspace/useTaskCommit.ts` (draft per task, actions, message assembly) and `workspace/TaskCommitPanel.vue` (the form, the lists, the three lazy gate modals), mounted at the bottom of FilesMode's left pane.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (+ jsdom where the DOM is touched), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-05-v4-files-commit-design.md`

## Global Constraints

- Every command runs from `apps/desktop`: `pnpm vitest run <file>`, `pnpm exec vue-tsc --noEmit` (needs `packages/core/dist`, already built in this worktree), `pnpm build && node perf/bundle-check.mjs`.
- Main chunk ≤ 1,015 KB (budget 1,015, no margin). `useCommitPipeline` lives in the main chunk (App.vue imports it); the extraction must not make it heavier: move code, do not add. Everything workspace-side stays in lazy chunks (FilesMode is `defineAsyncComponent`).
- Workspace strings: new keys only in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read with `tw()`; never import `utils/workspaceStrings.ts` or those dictionaries from main-chunk code. The three gate modals keep their existing main-locale `t()` keys.
- New files under `apps/desktop/src` are declared in `map/domains.mjs` (a `.vue` also gets its `FATES` entry); `appMap.test.ts` must pass.
- Never call `invoke()`; only `utils/backend.ts` wrappers (`gitStage`, `gitUnstage`, `gitDiscard`, `gitCommit`, `getGitStatus`). No new Tauri command.
- Cancel of the decision modal = no commit, never "skipped" (decision D8). No gate may be bypassed by the workspace host.
- Every discard from Files is confirmed through the injected `askConfirm`, naming what goes.
- Commit identity: `commitIdentityFor(taskPath)`. Message: `summary.trim()`, then `\n\n` + description trimmed if non-empty, then `\n\n` + trailers trimmed if non-empty (same as `useGitRepo.commit`).
- Signature: the description defaults to `COMMIT_SIGNATURE` (`utils/commitSignature.ts`) unless the `commitSignature` setting is `false`; reset to that default after a successful commit.
- Commit messages: conventional prefix, no attribution lines. Git commits in this worktree need the sandbox disabled.
- Comments and docs in English, in the repository's register (plain, explain why).

## Review Focus

1. **The task's own `.gitwandrc`**: Commit Review / secrets settings must be resolved for the task path, not for the classic repository → the workspace host calls the pipeline's staged-set hook on mount and on each status change for `taskPath` (Task 3 test "resolves the gate for the task path").
2. **Two tasks, one pending decision**: a decision modal opened for task A must not commit task B if the user switches tasks before clicking Vouch → the pipeline captures the cwd at request time and commits that cwd (Task 1 test "commits the cwd captured when the decision was asked").
3. **Commit fails** (hook rejects, nothing staged anymore): the review state is not cleared, the draft is kept, the error is shown → Task 1 test "keeps the review state when commit() returns false" and Task 2 test "keeps the draft when gitCommit throws".
4. **Partially staged file** (staged and unstaged entries for the same path): discarding from Staged also loses the unstaged part — the confirm must say so (`alsoUnstagedCount`) → Task 2 test "discard confirm mentions the unstaged changes lost".
5. **Double submit** (Enter twice, button + shortcut): one commit only → Task 2 test "a second commit() while one runs is ignored".

---

### Task 1: Extract the commit gate pipeline from App.vue

**Files:**
- Create: `apps/desktop/src/composables/useCommitPipeline.ts`
- Modify: `apps/desktop/src/App.vue` (setup ~185–205, 1500–1760, the staged-set watcher ~1815–1835, the repo-switch watcher ~1847, modal mounts ~5412–5448)
- Modify: `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/composables/__tests__/useCommitPipeline.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface CommitPipelineOptions {
    cwd: () => string | null;
    stagedCount: () => number;
    /** Runs the commit with the final trailer block; true when a commit was made. */
    commit: (cwd: string, trailers: string) => Promise<boolean>;
    confirm: (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
    /** A message for the host's error surface (App: repoError; workspace: pushLog). */
    onError: (msg: string) => void;
    /** Shown after a review that ran clean (App: the existing toast). */
    onReviewClean: () => void;
    settings: Ref<AppSettings>;
    locale: Ref<string>;
    t: (key: string, ...args: unknown[]) => string;
    secretsScanner?: UseSecretsScannerResult;   // App passes its own; default: a new one
    commitReview?: CommitReviewResult;          // idem
  }
  export interface CommitPipeline {
    secretsScanner: UseSecretsScannerResult;
    commitReview: CommitReviewResult;
    decision: Ref<ReviewDecision | null>;
    unresolvedRisks: ComputedRef<number>;
    showSecretsModal: Ref<boolean>;
    showReviewModal: Ref<boolean>;
    showDecisionModal: Ref<boolean>;
    request(trailers: string): Promise<void>;          // = handleCommitRequest
    proceed(trailers: string): Promise<void>;          // = proceedToCommit
    reviewStaged(): Promise<boolean>;                  // = onReviewStagedClicked
    decisionReviewNow(): Promise<void>;
    decisionVouch(): Promise<void>;
    decisionSkip(): Promise<void>;
    decisionCancel(): void;
    secretsCommitAnyway(): void;
    secretsIgnore(patternId: string): Promise<void>;
    /** Call on repo/task switch and on staged-set change (the body of App's watcher). */
    onStagedSetChanged(): void;
    /** Repo switch: forget the decision. */
    resetDecision(): void;
  }
  export function useCommitPipeline(opts: CommitPipelineOptions): CommitPipeline;
  ```
  The `noAiProviderShort` message for "Review now" goes through `onError`; `commitReview.lastError` is forwarded to `onError` by a watcher inside the pipeline.

- [ ] **Step 1: Write the failing tests** in `useCommitPipeline.test.ts` (node env; fake `secretsScanner` / `commitReview` objects with refs, a `commit` spy). Cases, each asserting `commit` calls and flags:
  - `request` with no active findings and gate `"proceed"` (feature off) → `commit(cwd, trailers)` once, trailers unchanged.
  - `request` with an active finding: `confirm` resolves false → no commit; resolves true → commit.
  - `scanNow` is awaited before the findings are read (fake scanNow sets the finding).
  - gate `"prompt"` (enabled, staged > 0, no decision, 0 iterations) → `showDecisionModal` true, no commit; then `decisionVouch()` → commit with a trailer containing `GitWand-Review: vouched`; `decision.value === null` afterwards.
  - `decisionSkip()` → trailer `GitWand-Review: skipped`.
  - `decisionCancel()` → no commit, `decision.value` stays null.
  - `decisionReviewNow()` with `run` resolving false → `onError` called, no commit.
  - **commits the cwd captured when the decision was asked**: `cwd` changes between `request` and `decisionVouch` → `commit` receives the first cwd.
  - **keeps the review state when commit() returns false**: `clearReviewState` not called, `decision` kept.
  - successful commit → `clearReviewState(cwd)` called once.
  Use the pure helpers (`resolveCommitReviewGate`, `buildReviewTrailer`, …) for real, not mocked.

- [ ] **Step 2: Run** `pnpm vitest run src/composables/__tests__/useCommitPipeline.test.ts` — FAIL (module missing).

- [ ] **Step 3: Implement `useCommitPipeline`** by moving App.vue's code (functions listed in the interface, `lastAttemptedCommitTrailers`, `pendingCommitReviewTrailers`, `commitReviewUnresolvedRisks`, the `commitReview.lastError` watcher) into it; keep the existing comments that explain the ordering (scanNow first, `reconcileIterationsForHead` first, `computeCurrentCoverage` before the trailer, D8). Success signal: `commit()`'s boolean replaces the `lastCommitHash` comparison. Pending cwd: store it with the pending trailers.

- [ ] **Step 4: Rewire App.vue** to one `const commitPipeline = useCommitPipeline({...})` passing its existing `secretsScanner` / `commitReview` instances; `commit: async (cwd, tr) => { const before = lastCommitHash.value; await doCommit(tr); return lastCommitHash.value !== before; }` (App only commits its open repo, so `cwd` is that repo). Template bindings and `repoSidebarProps` read the pipeline's flags; the staged-set watcher keeps its multi-source form and calls `commitPipeline.onStagedSetChanged()` for its body; the repo-switch watcher calls `resetDecision()`. `onJumpToCommitReviewFinding` and `onCommitReviewFixWithAgent` stay in App.vue. Behaviour must be identical.

- [ ] **Step 5: Run** the new test, `pnpm vitest run src/composables src/utils` and `pnpm exec vue-tsc --noEmit` — all PASS. Run `pnpm build && node perf/bundle-check.mjs` — main ≤ 1,015 KB.

- [ ] **Step 6: Declare** `composables/useCommitPipeline.ts` in `map/domains.mjs` (the domain that holds `useCommitReview.ts`); `pnpm vitest run map` PASS.

- [ ] **Step 7: Commit** `refactor(commit): extract the commit gate pipeline from App.vue`.

---

### Task 2: `useTaskCommit` — draft, actions, commit for one task

**Files:**
- Create: `apps/desktop/src/workspace/useTaskCommit.ts`
- Modify: `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/useTaskCommit.test.ts`

**Interfaces:**
- Consumes: `planDiscard`, `selectDiscardEntries`, `summarizeDiscard` (`utils/discardPlan.ts`); `RepoFileEntry`; backend `gitStage`, `gitUnstage`, `gitDiscard`, `gitCommit`; `commitIdentityFor`; `COMMIT_SIGNATURE`; `useSettings`.
- Produces:
  ```ts
  export type CommitBlocker = "nothingStaged" | "noSummary" | "committing" | "conflicts" | null;
  export function buildCommitMessage(summary: string, description: string, trailers: string): string;
  export function commitBlocker(s: { staged: number; conflicted: number; summary: string; committing: boolean }): CommitBlocker;
  export interface TaskCommit {
    summary: Ref<string>; description: Ref<string>;   // the task's draft (module map by path)
    committing: Ref<boolean>;
    stage(paths: string[]): Promise<void>;
    unstage(paths: string[]): Promise<void>;
    /** Confirms (askConfirm) then discards; false when cancelled. */
    discard(entries: readonly RepoFileEntry[], sectionKey: "staged" | "changes", paths: string[]): Promise<boolean>;
    /** gitCommit with the draft + trailers; true on success (draft cleared, signature default restored). */
    commit(trailers: string): Promise<boolean>;
  }
  export function useTaskCommit(taskPath: Ref<string>, deps: {
    refresh: () => void | Promise<void>;
    confirm: (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
    onError: (msg: string) => void;
  }): TaskCommit;
  /** Test hook: forget every draft. */
  export function resetTaskCommitDrafts(): void;
  ```
- Discard order: `planDiscard` → `gitUnstage(unstage)`, `gitDiscard(checkout, false, snapshots)`, `gitDiscard(clean, true, snapshots)`, each only when non-empty, then `refresh()` in a `finally`. `snapshots` = `settings.snapshotsEnabled`.

- [ ] **Step 1: Write the failing tests** (backend mocked as in `FilesMode.test.ts`; the git commands themselves are the existing, already parity-covered ones):
  - `buildCommitMessage("  fix  ", "", "")` → `"fix"`; `("fix","body","Signed-off-by: a <b>")` → `"fix\n\nbody\n\nSigned-off-by: a <b>"`.
  - `commitBlocker` returns each reason, in the order conflicts → committing → nothingStaged → noSummary; `null` when ready.
  - draft per task: two `useTaskCommit` on paths A and B keep separate summaries; a second instance on A sees A's draft.
  - description defaults to `COMMIT_SIGNATURE`, or `""` with `commitSignature: false`.
  - `commit()` calls `gitCommit(path, message, commitIdentityFor(path))`, clears the summary, restores the default description, calls `refresh`.
  - **keeps the draft when gitCommit throws**: returns false, `onError` called with the message, summary unchanged.
  - **a second commit() while one runs is ignored**: two calls without awaiting → `gitCommit` called once.
  - discard: confirm false → no backend call, returns false; confirm true for a staged addition + an unstaged file → calls in order unstage, checkout, clean.
  - **discard confirm mentions the unstaged changes lost**: staged discard of a partially staged file → the confirm message contains the `alsoUnstagedCount` sentence (`tw` key `filesCommitDiscardAlsoUnstaged`).

- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useTaskCommit.test.ts` — FAIL.

- [ ] **Step 3: Implement** in `workspace/useTaskCommit.ts`. Confirm texts from `tw()` keys added in this task (all 5 languages): `filesCommitDiscardTitle`, `filesCommitDiscardMsg` (count of files), `filesCommitDiscardAlsoUnstaged` (count), `filesCommitDiscardConfirm`. Errors go to `onError`.

- [ ] **Step 4: Run** the test and `pnpm exec vue-tsc --noEmit` — PASS.

- [ ] **Step 5: Declare** the file in `map/domains.mjs` (workspace domain); commit `feat(workspace): task commit draft, staging and discard`.

---

### Task 3: `TaskCommitPanel.vue` in Files mode, with the gates

**Files:**
- Create: `apps/desktop/src/workspace/TaskCommitPanel.vue`
- Modify: `apps/desktop/src/workspace/FilesMode.vue` (left pane, new prop `agentWorking`)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` (pass `:agent-working="tabsOf(path).some((tab) => tab.alive && tab.status === 'working')"`: any live tab working, not the summary's most urgent status, which hides a working tab behind a blocked one)
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/TaskCommitPanel.test.ts` (jsdom), additions to `WorkspaceFilesMode.test.ts`

**Interfaces:**
- Consumes: Task 1 `useCommitPipeline` (its own instances: no `secretsScanner`/`commitReview` passed), Task 2 `useTaskCommit`, `commitBlocker`.
- Props: `taskPath: string`, `entries: RepoFileEntry[]` (FilesMode's `repoFiles`), `shown: boolean`, `agentWorking: boolean`. Emits: `refresh` (FilesMode refreshes `status` and `changes`), `open-file` `[path: string]` (FilesMode → `onActivate(path, true)`).
- Pipeline wiring: `cwd: () => props.taskPath`, `stagedCount` from staged entries, `commit: (cwd, tr) => cwd === props.taskPath ? taskCommit.commit(tr) : Promise.resolve(false)`, `confirm` = injected `askConfirm`, `onError` → `pushLog("error", …)`, `onReviewClean` → `pushLog("info", t("commitReview.summaryClean"))`.
- Staged-set hook: `watch([() => props.taskPath, stagedFingerprint], () => pipeline.onStagedSetChanged(), { immediate: true })` (multi-source form, fingerprint = sorted `path:status` of staged entries); `resetDecision()` when `taskPath` changes.

- [ ] **Step 1: Write the failing tests** (backend mocked; real `useCommitPipeline`):
  - renders Staged and Changes with counts; stage / unstage buttons call `gitStage([path])` / `gitUnstage([path])` then emit `refresh`.
  - Stage all / Unstage all pass every path of the section.
  - Commit button disabled with the `commitBlocker` reason as `title`, for each reason; enabled when ready.
  - `Cmd+Enter` and `Ctrl+Enter` in the summary or description commit; plain Enter in the summary does not.
  - with `agentWorking` true, Commit asks `askConfirm` (key `filesCommitAgentWorking`) first; false → no `gitCommit`.
  - secrets finding (the mocked backend scan call used by `useSecretsScanner.scanNow` returns one finding) → confirm `secrets.confirmTitle`; cancel → no commit.
  - **resolves the gate for the task path**: with Commit Review enabled through settings, `readGitwandrc` is called with `taskPath`, and a commit with staged files opens `CommitReviewDecisionModal`; Vouch → `gitCommit` message ends with the `GitWand-Review: vouched` trailer.
  - finding "Jump to" emits `open-file` with the finding's path; the review modal gets no `fix-with-agent` listener (button hidden: assert it is absent).
  - Generate with AI: calls `useCommitMessage().generate(taskPath, …)`; the result fills summary + description (+ signature per setting). Disabled while `isGenerating` for this `taskPath`.
  - `WorkspaceFilesMode.test.ts`: the panel is in Files mode's left pane under the Changes / All files view, collapsible (state survives switching views), header shows the file count.

- [ ] **Step 2: Run** them — FAIL.

- [ ] **Step 3: Implement `TaskCommitPanel.vue`** (`<script setup>`, thin: logic stays in the composables). Lazy-load the three modals with `defineAsyncComponent` like App.vue; mount them with the same props/events as App.vue's mounts, minus `fix-with-agent`. `CommitReviewModal.vue` always shows "Fix with agent" (lines ~134–146): add a boolean prop `allowFixWithAgent` defaulting to `true` (classic unchanged) and pass `false` here. Rows: status letter, file name, folder dimmed, buttons with `aria-label`s from `tw()`. Buttons use `--radius-sm` (no pill). New `tw` keys, 5 languages: section title, Staged, Changes, Stage, Unstage, Stage all, Unstage all, Discard, Discard all, summary placeholder, description placeholder, Commit, Generate with AI, each blocker reason, `filesCommitAgentWorking` (text: "An agent is working in this task; its next changes will not be in this commit."), collapse/expand labels.

- [ ] **Step 4: Mount it in FilesMode** at the bottom of `.fm__left` (below the list/tree, its own scroll), `v-if` on `entries` loaded; wire `refresh` → `status.refresh()` + `refreshChanges()`, `open-file` → `onActivate(path, true)`. Pass `agentWorking` from WorkspaceBody. Update FilesMode's header comment ("Read and small fixes only: no commit form…") to the new truth.

- [ ] **Step 5: Run** the tests, `pnpm vitest run src/workspace map`, `pnpm exec vue-tsc --noEmit` — PASS. `pnpm build && node perf/bundle-check.mjs`: main ≤ 1,015 KB; note the total (a raise goes to the maintainer, do not edit the budget).

- [ ] **Step 6: Declare** the `.vue` in `map/domains.mjs` with its `FATES` entry; commit `feat(workspace): commit from Files mode with the classic gates`.

---

### Task 4: Docs

**Files:**
- Modify: `ROADMAP.md` (seventh slice block, after the sixth; strike the "Left for later slices" bullet of the fifth slice with a pointer), `CHANGELOG.md` (Unreleased, Added)

- [ ] **Step 1:** Write the ROADMAP block: what shipped, the "(my call)" decisions of the spec, and what is left (hunk staging, amend, templates, push, "Fix with agent" to the task's agent, worktree identity via the main repository, QA Tauri/Windows).
- [ ] **Step 2:** CHANGELOG Unreleased entry, one bullet group.
- [ ] **Step 3:** Commit `docs: v4 commit from Files mode — ROADMAP seventh slice, CHANGELOG Unreleased`.
