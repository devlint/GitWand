# v4 Integration mode — second slice (push, PR, merge) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integration mode carries a task from "up to date" to "merged": **Push** (step 2), **open the PR** from a short form (prefilled, AI Generate, draft), the PR's state told apart (open / draft / closed / merged, Ready for review), **Merge** on GitHub with a method behind a confirmation or a sentence saying why not (step 3), then **Archive the task**.

**Architecture:** Three small Rust changes over existing `gh` commands (a `closed` state and `is_draft` for `gh_branch_pr`; `merge_state_status` on the PR detail; `match_head_sha` + `keep_branch` for `gh_merge_pr`), each mirrored in `dev-server.mjs`, plus a dev route for `gh_pr_ready`. The front is workspace-lazy: a pure push-standing over `GitStatus` (already in the integration snapshot), refusals extended, `usePrStanding` extended (state, draft, base, head match, merge facts), a pure merge-block function, action controllers with injected deps, and two new components (`IntegrationPublish.vue` for step 2, `IntegrationMerge.vue` for step 3) mounted by `IntegrationMode.vue`. Archive goes up to `WorkspaceBody.vue`'s existing `archiver`.

**Tech Stack:** Rust (Tauri 2), Vue 3 `<script setup>` + TypeScript, Vitest, Node dev-server, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-07-v4-integration-push-pr-merge-design.md`

## Global Constraints

- Commands from `apps/desktop`: `pnpm vitest run <files>`, `pnpm exec vue-tsc --noEmit` (core built once: `pnpm --filter @gitwand/core build`), `pnpm build && node perf/bundle-check.mjs`; Rust from `apps/desktop/src-tauri`: `cargo test --lib <path>`, `cargo fmt`, `cargo clippy --lib -- -D warnings`. `cargo fmt` before every Rust commit.
- New front code lives under `src/workspace/` (lazy chunk). Nothing in the main chunk imports it, `utils/workspaceStrings.ts` or `locales/workspace/*`. `usePrDescription` is imported only from workspace code.
- Main chunk budget **1,021 KB, zero headroom**; total **5,164 KB**. Measure, report both; never edit `perf/bundle-check.mjs` (a raise is the maintainer's).
- Strings: keys `integration.*` in `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` via `tw()` / `twCount()`; non-English typed `Record<WorkspaceKey, string>` (vue-tsc is the sync check).
- IPC only through `utils/backend.ts` / `utils/backend-pr.ts`; changed Rust commands keep string-literal `tauriInvoke`; `commandRegistry.ts` entries stay valid (`commandRegistry.test.ts`). Every git/gh argument via `.arg()`/`.args([...])`, never interpolated; a `match_head_sha` that is not 40 hex chars is refused before any spawn.
- Classic interface unchanged: new Rust parameters are optional and default to today's behaviour (`keep_branch` false → `--delete-branch` as today; no `match_head_sha` → no pin); `gh_branch_pr`'s existing `open` / `merged` answers unchanged except the added `is_draft` field.
- Tests: real temporary git repos for git; the forge (`gh`), timers, AI and UI are injected fakes. No `{ deep: true }` watchers; nothing polls while hidden (reuse `usePrStanding`'s schedule, no second poll).
- New `.ts` / `.vue` files declared in `map/domains.mjs` (workspace files in domain `shell` beside `workspace/integrationRefusal.ts`; each `.vue` gets a `FATES` entry, fate `keep`); `appMap.test.ts` passes; do not regenerate `docs/v4/`.
- Force push never. `--delete-branch` never from the mode.
- Commits: conventional prefix, no attribution lines; `git commit` outside the sandbox.

## Review Focus

1. **The agent pushes or opens a PR between the read and the click** — Push re-reads after its fetch and stops on a diverged branch; Open the PR re-checks for an open PR and shows it instead of creating a second; Merge re-reads the PR and stops if its head moved, and is pinned by `match_head_sha`. Task 6 tests `push stops when the fetch shows the branch diverged`, `create finds a PR opened meanwhile and creates nothing`, `merge stops when the head moved since shown`.
2. **A reused or continued branch with an old merged PR** — the merged PR whose head is not the local HEAD does not end the task: the form shows, with the old PR named. Task 4 test `merged PR with newer local commits is "none" with previous`.
3. **gh merge in a worktree** — the mode's merge never passes `--delete-branch` (gh would delete the local branch and try to switch the worktree). Task 2 test `keep_branch omits --delete-branch` and Task 6 asserts `keepBranch: true`.
4. **A PR with a base other than the task's target** — warned, Merge offered, confirmation names the PR's base. Task 5 test `base mismatch warns but does not block`; Task 7 test of the confirmation message.
5. **Offline / gh missing / not GitHub** — push still works on any remote; steps 2b–3 say "no PR information" as today, no form, no Merge; an action failure keeps its message under its step and the button returns. Task 6 tests `push failure keeps git's message`, `merge failure keeps gh's message`.

---

### Task 1: Rust + dev — `gh_branch_pr` knows `closed` and drafts

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/gh.rs` (`check_branch_pr_args` ~1084, `gh_branch_pr_inner` ~1092, `parse_gh_branch_pr_json`), `src/commands/github_api.rs` (`rest_branch_pr`), `src/types.rs:207` (`BranchPr`), `apps/desktop/dev-server.mjs` (`/api/gh-branch-pr` ~9778), `src/utils/backend-pr.ts:581-612`.

**Interfaces:**
- Produces: `state` accepts `"open" | "merged" | "closed"`; `"closed"` = closed **and not merged**, most recent first (the first returned). `BranchPr` gains `pub is_draft: bool` (serde name `is_draft`, like the other snake_case fields). `gh` path asks `isDraft` and `--state closed` then filters `mergedAt == null`; REST path filters `merged_at == null` and reads `draft`.
- TS: `ghBranchPr(cwd, branch, state: "open" | "merged" | "closed")`; `BranchPr` gains `is_draft: boolean`.

- [ ] **Step 1: Failing Rust tests** in `gh.rs` tests (parser level, as the existing `parse_gh_branch_pr_json` tests): `closed_state_is_accepted` (`check_branch_pr_args("b","closed")` ok; `"all"` still Err), `closed_skips_merged_entries` (JSON with a merged and a closed-unmerged PR, state `closed` → the unmerged one), `is_draft_is_read` (`isDraft: true` → `is_draft: true`; absent → false). In `github_api.rs`: same two for the REST parser.
- [ ] **Step 2:** `cargo test --lib commands::gh` — FAIL.
- [ ] **Step 3: Implement**; mirror in `dev-server.mjs` (accept `closed`, filter merged, `isDraft` → `is_draft`).
- [ ] **Step 4:** tests PASS; fmt + clippy clean; `pnpm vitest run src/utils/__tests__/commandRegistry.test.ts` PASS.
- [ ] **Step 5: Commit** `feat(gh): gh_branch_pr reports closed-unmerged PRs and drafts`.

### Task 2: Rust + dev — merge pinned to a head, branch kept; `merge_state_status`; `gh_pr_ready` route

**Files:**
- Modify: `src-tauri/src/commands/gh.rs` (`gh_merge_pr_inner` 811, `gh_merge_pr` 840, PR detail `--json` list ~1488), `src/commands/github_api.rs` (`rest_merge_pr` 1980, `json_to_detail`), `src/types.rs:750` area (`PullRequestDetail`), `dev-server.mjs` (`/api/gh-merge-pr` 9601, `/api/gh-pr-detail` 7855, new `/api/gh-pr-ready`), `src/utils/backend-pr.ts` (`ghMergePr` 512, `ghPrDetail` 808, `ghPrReady` 564, `PullRequestDetail`), `src/utils/commandRegistry.ts` (`gh_pr_ready` → `{ route: "/api/gh-pr-ready", cliPathOnly: "…REST when a token is configured…" }`).

**Interfaces:**
- Rust: `gh_merge_pr(cwd: String, number: i64, method: String, match_head_sha: Option<String>, keep_branch: Option<bool>)`. Pin: gh `--match-head-commit <sha>`, REST payload `"sha": <sha>`. `keep_branch == Some(true)`: gh omits `--delete-branch`, REST skips the ref cleanup. Invalid sha (not `^[0-9a-f]{40}$`) → `Err("invalid head sha")` before any call.
- `PullRequestDetail` gains `pub merge_state_status: String` — uppercased: REST `mergeable_state`, gh `mergeStateStatus` (`CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `UNSTABLE`, `DRAFT`, `HAS_HOOKS`, `""` unknown).
- TS: `ghMergePr(cwd, number, method = "merge", opts: { matchHeadSha?: string; keepBranch?: boolean } = {})` sending `matchHeadSha`, `keepBranch`; `PullRequestDetail.mergeStateStatus: string`; `ghPrReady` falls back to `POST /api/gh-pr-ready { cwd, number }` instead of throwing.

- [ ] **Step 1: Failing Rust tests:** `merge_args_keep_branch_omits_delete` and `merge_args_pin_adds_match_head_commit` (extract a pure `gh_merge_args(number, method, pin, keep) -> Vec<String>` and test it), `merge_refuses_bad_sha` (`"abc"` → `Err("invalid head sha")`), REST: `rest_merge_payload_includes_sha` (extract `rest_merge_payload(method, pin) -> serde_json::Value`), `detail_reads_merge_state_status` (REST JSON `mergeable_state: "blocked"` → `"BLOCKED"`).
- [ ] **Step 2:** FAIL. **Step 3: Implement** (classic callers pass `None`/`None`: unchanged). Dev-server: same flags; detail returns `mergeStateStatus`; new ready route runs `gh pr ready <n>` through the same base-repo spawn helper as merge.
- [ ] **Step 4:** Rust tests PASS; `pnpm vitest run src/utils/__tests__/commandRegistry.test.ts src/composables/__tests__/usePrPanel*.test.ts` PASS (classic unchanged).
- [ ] **Step 5: Commit** `feat(gh): merge pinned to a head and keeping the branch; merge state on PR detail; dev route for PR ready`.

### Task 3: Push standing and refusals (pure)

**Files:**
- Create: `src/workspace/pushStanding.ts`, `src/workspace/__tests__/pushStanding.test.ts`
- Modify: `src/workspace/integrationRefusal.ts`, `src/workspace/__tests__/integrationRefusal.test.ts`

**Interfaces:**
- Consumes: `GitStatus` (`branch`, `remote`, `remoteBranchExists`, `ahead`, `behind`, `pushRemote`, `aheadPush`, `staged`, `unstaged`).
- Produces:
```ts
export type PushStanding =
  | { kind: "unpublished" }                 // no upstream, no same-named remote branch
  | { kind: "untracked" }                   // a remote branch exists but no upstream: push sets it
  | { kind: "ahead"; ahead: number }
  | { kind: "up-to-date" }
  | { kind: "behind"; behind: number }      // remote has commits, nothing local: no Push
  | { kind: "diverged"; ahead: number; behind: number };
export function pushStanding(s: GitStatus): PushStanding;  // with pushRemote set: ahead = aheadPush, behind ignored
export function needsUpstream(p: PushStanding): boolean;   // unpublished | untracked
export function pushRefusal(i: { state; detached; agent; anyway }): Refusal | null;   // updateRefusal's order minus dirty
export function mergeRefusal(i: { state; detached; agent; anyway }): Refusal | null;  // same rule
```
- [ ] **Step 1: Tests:** one per `PushStanding` kind from hand-built `GitStatus`; `pushRemote set uses aheadPush`; `dirty does not refuse a push`; `agent working refuses push and merge`; `unknown refuses unless anyway`; `rebase in progress refuses`.
- [ ] **Step 2:** FAIL. **Step 3:** implement (`pushRefusal`/`mergeRefusal` call `updateRefusal` with `dirty: false`). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(integration): push standing and push / merge refusals`.

### Task 4: PR standing — state, draft, base, head match, merge facts

**Files:**
- Modify: `src/workspace/usePrStanding.ts`, `src/workspace/__tests__/usePrStanding.test.ts`, `src/workspace/IntegrationMode.vue` (deps it passes)

**Interfaces:**
- Produces (replaces the `pr` variant):
```ts
export interface MergeFacts { headSha: string; mergeable: string; mergeStateStatus: string; canMerge: boolean | null }
export type PrStanding =
  | { kind: "loading" } | { kind: "unavailable" }
  | { kind: "none"; previous: { number: number; url: string; state: "merged" | "closed" } | null }
  | { kind: "pr"; number: number; url: string; base: string; headOid: string;
      state: "open" | "draft" | "closed" | "merged"; ci: CiRollup | null; merge: MergeFacts | null };
```
- New deps: `localHead(): string | null` (the task's HEAD oid; from `snapshot.standing.headOid` in the mode) and `detail: typeof ghPrDetail`.
- Lookup: open (draft → `"draft"`); else merged; else closed. A merged / closed PR whose `head_ref_oid !== localHead()` → `{ kind: "none", previous }` (sidebar rule, `useMergedPrHints.ts`). For open / draft: `merge` from `detail()` (failure keeps the last facts or null); CI as today. Merged: final, no polling (unchanged). A changed `localHead` re-runs the lookup on the next refresh (it is part of `key`).

- [ ] **Step 1: Tests** (existing fakes style): `draft PR is "draft"`, `closed PR at local head is "closed"`, `merged PR with newer local commits is "none" with previous`, `closed PR with newer local commits is "none" with previous`, `open PR reads merge facts`, `detail failure keeps last facts`, `new local head re-looks up`. Existing tests updated to the new shape.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS; `vue-tsc` clean.
- [ ] **Step 5: Commit** `feat(integration): PR standing tells draft / closed / merged apart and reads merge facts`.

### Task 5: Merge block (pure)

**Files:** Create `src/workspace/mergeBlock.ts`, `src/workspace/__tests__/mergeBlock.test.ts`

**Interfaces:**
```ts
export type MergeBlock =
  | { kind: "unpushed" } | { kind: "ci-failing" } | { kind: "ci-running" } | { kind: "conflicts" }
  | { kind: "github-blocked" }   // mergeStateStatus BLOCKED (required review, rules)
  | { kind: "behind-base" }      // BEHIND
  | { kind: "no-permission" } | { kind: "unknown" };  // merge facts not read yet
export function mergeBlock(pr: Extract<PrStanding, { kind: "pr" }>, localHead: string | null): MergeBlock | null;
export function baseMismatch(prBase: string, target: TaskTarget | null): boolean; // compares branch names: "origin/main" ≙ "main"
```
- Order (first match): `unpushed` (localHead ≠ `pr.headOid`) → CI failing → CI running (`none` does not block) → conflicts (`mergeable === "CONFLICTING"` or `mergeStateStatus === "DIRTY"`) → `github-blocked` → `behind-base` → `no-permission` (`canMerge === false`) → `unknown` (`merge === null`) → null. Only for `state === "open"`. This folds the spec's "review required" into `github-blocked` (GitHub's `mergeStateStatus` carries it; no review-decision read).
- [ ] **Step 1: Tests:** each kind, the order (`unpushed beats ci-failing`), `ci none does not block`, `canMerge null does not block`, `base mismatch warns but does not block` (`baseMismatch("main", target feat/x) === true`, `mergeBlock` still null), `stack-parent target compared by branch name`.
- [ ] **Steps 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(integration): why a PR cannot be merged from the mode`.

### Task 6: Actions — push, open the PR, ready, merge

**Files:** Create `src/workspace/useIntegrationActions.ts`, `src/workspace/__tests__/useIntegrationActions.test.ts` (real temp git repo with a bare origin for push; forge faked)

**Interfaces:**
```ts
export interface IntegrationActionDeps {
  readStatus(cwd: string): Promise<GitStatus>;
  upstreamRemote(cwd: string, branch: string): Promise<string | null>; // gitAheadBehind(cwd, branch).remote
  fetch(cwd: string, remote: string): Promise<{ success: boolean; message: string }>; // as useTaskUpdate's
  push(cwd: string, setUpstream: boolean): Promise<{ success: boolean; message: string }>; // gitPush
  branchPr: typeof ghBranchPr; detail: typeof ghPrDetail;
  createPr(cwd: string, title: string, body: string, base: string, draft: boolean): Promise<{ number: number; url: string }>;
  ready(cwd: string, number: number): Promise<void>;
  merge(cwd: string, number: number, method: MergeMethod, matchHeadSha: string): Promise<void>; // ghMergePr(…, { matchHeadSha, keepBranch: true })
}
export type MergeMethod = "merge" | "squash" | "rebase";
export type ActionOutcome = { kind: "done" } | { kind: "stopped"; reason: "diverged" | "pr-exists" | "head-moved" | "state-changed" } | { kind: "failed"; message: string };
export function createIntegrationActions(taskPath: () => string, repoPath: () => string, deps: IntegrationActionDeps): {
  busy: Ref<"push" | "create" | "ready" | "merge" | null>;
  push(): Promise<ActionOutcome>;                     // fetch upstream remote (if any) → re-read → diverged/behind stops → push(setUpstream = needsUpstream)
  createPr(i: { title: string; body: string; base: string; draft: boolean; branch: string }): Promise<ActionOutcome>; // re-check open PR → "pr-exists"
  ready(number: number): Promise<ActionOutcome>;
  merge(i: { number: number; shownHead: string; method: MergeMethod }): Promise<ActionOutcome>; // re-read detail: not OPEN → "state-changed"; head ≠ shownHead → "head-moved"
  dispose(): void;                                     // later steps throw nothing, return { kind: "failed", message: "closed" } silently ignored by callers
};
export function backendIntegrationActionDeps(): IntegrationActionDeps;
export function rememberedMethod(repoPath: string, storage?: Pick<Storage, "getItem" | "setItem">): MergeMethod; // key "gitwand.integration.mergeMethod:" + repoPath, default "merge"
export function rememberMethod(repoPath: string, m: MergeMethod, storage?): void;
```
- One action at a time (`busy` non-null → a second call returns `{ kind: "failed", message: "busy" }` without side effects).
- [ ] **Step 1: Tests:** `first push publishes with upstream` (real repo + bare origin: after push, `git rev-parse @{u}` resolves), `push stops when the fetch shows the branch diverged` (origin advanced from another clone, local commit too → `stopped/diverged`, nothing pushed), `push failure keeps git's message` (pre-receive hook rejecting), `create finds a PR opened meanwhile and creates nothing`, `merge stops when the head moved since shown`, `merge passes keepBranch and the pin` (fake records args), `merge failure keeps gh's message`, `one action at a time`, `remembered method per repository` (two repos, two values; default merge).
- [ ] **Steps 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(integration): push, open the PR, ready and merge actions`.

### Task 7: PR form prefill (pure + small controller)

**Files:** Create `src/workspace/prDraft.ts`, `src/workspace/__tests__/prDraft.test.ts`

**Interfaces:**
```ts
export function prefill(subjects: readonly string[], label: string): { title: string; body: string };
// title: subjects.length === 1 ? subjects[0] : label; body: subjects (oldest first) as "- <subject>" lines
export function readSubjects(cwd: string, baseRef: string, exec?: typeof gitExec): Promise<string[]>;
// gitExec(cwd, ["log", "--reverse", "--no-merges", "--format=%s", `${baseRef}..HEAD`]); baseRef validated: no leading "-"
export interface PrFormState { title: string; body: string; draft: boolean; edited: boolean }
export function createPrForms(): { of(taskPath: string): PrFormState }; // per task while mounted (module-local Map in the mode instance), not persisted
export function mergeConfirmMessage(i: { number: number; base: string; method: MergeMethod }): { title: string; message: string; confirmLabel: string }; // via tw()
```
- [ ] **Step 1: Tests:** `one commit gives its subject as title`, `several commits give the label and a bullet body`, `merge commits are left out` (real repo: merge commit not in subjects), `option-like base is refused`, `form state survives switching tasks`, `confirm message names base, number and method` (the PR's base, e.g. `main` even when the target is `feat/x`).
- [ ] **Steps 2–4.** **Step 5: Commit** `feat(integration): PR form prefill and merge confirmation`.

### Task 8: Components — step 2 `IntegrationPublish.vue`, step 3 `IntegrationMerge.vue`, strings

**Files:**
- Create: `src/workspace/IntegrationPublish.vue`, `src/workspace/IntegrationMerge.vue`, `src/workspace/__tests__/IntegrationPublish.test.ts`, `src/workspace/__tests__/IntegrationMerge.test.ts` (`// @vitest-environment jsdom`)
- Modify: `src/workspace/IntegrationMode.vue` (replace the step 2 / step 3 sections with the two components; own `createIntegrationActions`, `createPrForms`, pass `pr.standing`, `snapshot`; emit `archive`), `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `map/domains.mjs` (+ FATES `keep` for both `.vue`)

**Interfaces:**
- `IntegrationPublish` props: `{ push: PushStanding | null; dirty: boolean; pr: PrStanding; target: TaskTarget | null; form: PrFormState; busy: string | null; error: string; aiAvailable: boolean; generating: boolean }`; emits `push(anyway: boolean)`, `create`, `ready`, `generate`, `show-files`, `open(url)`.
- `IntegrationMerge` props: `{ pr: PrStanding; block: MergeBlock | null; mismatch: { prBase: string; target: string } | null; method: MergeMethod; busy: string | null; error: string; refusal: Refusal | null }`; emits `merge`, `merge-anyway`, `update:method`, `archive`, `open(url)`.
- Behaviour (from the spec): Push hidden for `up-to-date`, `behind`, `diverged` (sentence instead); form shown only for `none` with `push` `up-to-date` and a branch target (else "push first" / "target is not a branch"); Generate calls `usePrDescription().generate(taskPath, branch, plan.ref)` and asks before replacing an `edited` body (`askConfirm`); Merge asks `mergeConfirmMessage` through the injected `askConfirm`; merged → "Merged into `<base>`" + **Archive the task**; `none` with `previous` names it. Errors under their step, `role="alert"`; buttons disabled while `busy`.
- [ ] **Step 1: Tests** (mount with props, assert DOM + emits): `unpublished shows Push`, `diverged shows the sentence and no Push`, `form hidden while commits are unpushed`, `draft shows Ready for review`, `previous merged PR is named above the form`, `each block shows its sentence and no Merge`, `mismatch warns and Merge stays`, `merged offers Archive`.
- [ ] **Step 2:** FAIL. **Step 3:** implement components, wiring and all five locale files (en written; fr natural; es/pt-BR/zh-CN translated). **Step 4:** tests PASS; `pnpm exec vue-tsc --noEmit`; `pnpm vitest run src/__tests__/appMap.test.ts`.
- [ ] **Step 5: Commit** `feat(integration): push, PR form and merge in the mode`.

### Task 9: Archive from the mode, refresh after actions

**Files:** Modify `src/workspace/WorkspaceBody.vue` (`@archive` on `<IntegrationMode>` → `archiver.archive(taskOf(path))`, the same task object the sidebar passes), `src/workspace/IntegrationMode.vue` (after every action outcome: `state.refresh()` and `pr.refresh()`), test in `src/workspace/__tests__/WorkspaceBody*.test.ts` (existing harness): `archive from Integration runs the archiver for that task`.
- [ ] Steps: failing test → implement → PASS → commit `feat(integration): archive the task once its PR is merged`.

### Task 10: Controller checks (not dispatched)

- [ ] `pnpm vitest run` (whole desktop), `cargo test --lib`, `pnpm test:parity` (outside the sandbox: ports), `pnpm exec vue-tsc --noEmit`, `pnpm build && node perf/bundle-check.mjs` → report main and total; ask the maintainer if total exceeds 5,164 KB; main must not move.
- [ ] `dev:web` QA per the spec's QA list on `devlint/gitwant-git-tests`.

### Task 11: Docs — ROADMAP eleventh slice, CHANGELOG Unreleased

- [ ] `ROADMAP.md` § v4: an "Eleventh slice — Integration mode, second slice" block after the tenth (scope, decisions with "decided by the maintainer" vs my calls, QA done, bundle figures, left for later = the spec's non-goals, manual QA owed: Tauri real push / PR / merge each method, REST-token path vs gh path, a real agent opening the PR, Windows / Linux); in the tenth slice's "Left for later", mark push / PR creation / merge / draft-closed / archive as done in the eleventh. `CHANGELOG.md` Unreleased: one entry. Commit `docs: v4 eleventh slice, Integration push / PR / merge`.
