# v4 Session pull / push and branch freshness: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Session's status bar tells, without leaving the screen, whether the task's branch is up to date: against its remote copy (`↓n ↑m`) and against its target (`main +n`). It offers Pull and Push, kept fresh by a fetch of the shown task's repository, on show and every 30 s.

**Architecture:**
- Three new workspace files (all lazy, in the workspace chunks):
  - a pure module that turns git facts into chip and action states (`branchFreshness.ts`);
  - a per-repository fetch poller with one shared in-flight fetch (`useRepoFetchPoller.ts`);
  - a composable that reads the shown task's facts and runs pull and push (`useBranchFreshness.ts`).
- `SessionStatusBar.vue` draws the chips and buttons, and `WorkspaceBody.vue` wires them.
- Push reuses Integration's `createIntegrationActions(...).push`, and the refusals reuse `integrationRefusal.ts`.

**Tech Stack:** Vue 3 `<script setup>` and TypeScript, Vitest (real temporary git repositories), the existing backend wrappers in `utils/backend.ts`, and the dev-server routes that already exist.

**Spec:** `docs/superpowers/specs/2026-12-15-v4-session-pull-push-design.md` (approved 2026-12-15).

## Global Constraints

- Arguments are always arrays, never a shell string. Every IPC goes through `utils/backend.ts` / `utils/backend-integration.ts`. No new Tauri command is expected; if one turns out to be needed, it gets a `backend.ts` wrapper, a `commandRegistry.ts` entry and a dev-server route.
- Tests use real temporary git repositories. Never mock the git layer. Fakes of reader functions are fine for timer and state tests.
- Every user-visible string goes in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` and is read through `tw()`. Reuse the existing `integration.*` keys where the sentence is the same.
- A new file under `apps/desktop/src` gets its domain in `map/domains.mjs`. A new `.vue` file also gets its `FATES` entry.
- The main bundle must not grow (`perf/bundle-check.mjs`: main 1025 KB). The total-assets budget may be raised to the measured size, and the raise must be reported.
- Pull is never automatic: only a click pulls. A fetch touches remote refs only.
- One in-flight fetch per repository, shared. No fetch while the window is hidden.
- An unknown count is never shown as 0.
- Pull while an agent works (`agentStateOf(...) === "working"`): refused, with the reason.
- Push uses `pushRefusal` exactly as Integration does, including "Push anyway".
- The rebase pull uses `updateRefusal` as it is, and runs `gitPull(cwd, "rebase", false)`.
- The target chip informs only. A click opens Integration mode (`setMode(path, "integration")`).

## Review Focus

1. **Switching tasks while a fetch or read is in flight.** A late result must never be applied to the newly shown task. Covered by T3, "a read that lands after the task changed is dropped".
2. **A repository with no remote, or offline.** The remote chip stays "unknown" with a reason, there is no error line on ticks, and no button is wrongly offered. Covered by T2, "fetch failure keeps the last count stale", and T1, "no remote".
3. **A branch never pushed (no upstream).** It shows "Not pushed" and a Push that sets the upstream; there is no Pull. Covered by T1 and the real-repo publish in T3.
4. **A task on its target branch itself, or with an unresolvable target.** The target chip is hidden, never a wrong "+0". Covered by T1, "target chip hidden".
5. **Pull and push clicked while the poller's fetch runs.** The action waits for that fetch, so it never acts on refs that are half-updated. Covered by T3, "pull waits for the in-flight fetch".

---

### Task 1: Chip and action states (pure)

**Files:**
- Create: `apps/desktop/src/workspace/branchFreshness.ts`
- Modify: `apps/desktop/src/workspace/taskAhead.ts`. Add `readTargetStanding` beside `readAhead`, and make `readAhead` call it, so the merge plan logic exists once.
- Modify: `apps/desktop/map/domains.mjs` (workspace domain).
- Test: `apps/desktop/src/workspace/__tests__/branchFreshness.test.ts`, `apps/desktop/src/workspace/__tests__/taskAhead.test.ts` (extend it, or create it if it is absent).

**Interfaces (produces):**
```ts
// taskAhead.ts
export interface TargetStanding { ref: string; ahead: number; behind: number }
export function readTargetStanding(path: string, target: TaskTarget | null,
  standing: (cwd: string, ref: string) => Promise<RefStanding>): Promise<TargetStanding | null>;
// null: no target, unreadable, or headOid null. `ref` is the plan's ref (mergePlanFor).

// branchFreshness.ts
export type RemoteChip =
  | { kind: "unknown"; reason: "no-fetch-yet" | "offline" | "no-remote" | "failed"; lastOk: number | null }
  | { kind: "unpublished" }
  | { kind: "up-to-date"; stale: boolean; lastOk: number }
  | { kind: "counts"; ahead: number; behind: number; stale: boolean; lastOk: number };
export interface FetchMeta { lastOk: number | null; lastError: "offline" | "failed" | null; hasRemote: boolean }
export function remoteChip(status: GitStatus | null, meta: FetchMeta): RemoteChip;
export function targetChip(t: TargetStanding | null, branch: string | null): { ref: string; behind: number } | null;
export type PullOffer = { kind: "ff" } | { kind: "rebase" } | null;
export function pullOffer(status: GitStatus | null): PullOffer;
export function pushOffered(status: GitStatus | null): boolean;
export function pullRefusal(i: { offer: PullOffer; agent: AgentState; state: RepoOperationState["state"];
  detached: boolean; dirty: boolean; anyway: boolean }): Refusal | null;
```

- [ ] **Step 1: Write the failing tests** in `branchFreshness.test.ts`:
  - `remoteChip` is `unknown/no-fetch-yet` when `meta.lastOk === null && meta.lastError === null`.
  - `unknown/no-remote` when `!meta.hasRemote` and the branch is published nowhere (`status.remote === null && !status.remoteBranchExists && status.pushRemote === null`). With no remote at all, the chip is unknown, never `unpublished`, because there is nowhere to push.
  - `unknown/offline` and `unknown/failed` when `lastOk === null` and `lastError` is set.
  - After a successful fetch: `unpublished` for `pushStanding(status).kind === "unpublished"`, `up-to-date`, and `counts` (ahead and behind from `pushStanding`; triangular uses `aheadPush`, behind 0).
  - `stale: true` when `lastError !== null && lastOk !== null`, and the counts are kept, never 0.
  - `targetChip` is null for a null standing, for `t.behind === 0`, and when `t.ref` names the branch itself (`t.ref === branch` or `t.ref === "origin/" + branch`). Otherwise it is `{ ref, behind }`.
  - `pullOffer`: null when behind is 0 or the branch is unpublished; `ff` when behind > 0 and ahead is 0; `rebase` when diverged.
  - `pushOffered`: true for `unpublished`, `untracked` with behind 0, and `ahead`; false otherwise. This is the same rule as `IntegrationPublish.canPush`, so import or share it rather than copy it, if it can be moved without changing Integration's behaviour.
  - `pullRefusal`:
    - `ff` with agent "working" gives `{ kind: "agent-working" }`;
    - `ff` with agent "unknown" gives null;
    - `rebase` returns exactly `updateRefusal({ state, detached, agent, dirty, anyway })`.

  In `taskAhead.test.ts`, on a real repository with a `main` and a task branch 2 behind, `readTargetStanding` returns `{ ref: <the plan ref>, ahead, behind: 2 }`. It returns null for a null target and for an unknown ref.
- [ ] **Step 2: Run them.** `cd apps/desktop && pnpm vitest run src/workspace/__tests__/branchFreshness.test.ts src/workspace/__tests__/taskAhead.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** both files. `readAhead` becomes `(await readTargetStanding(...))?.ahead ?? null`. Add `workspace/branchFreshness.ts` to the workspace domain in `map/domains.mjs`.
- [ ] **Step 4: Run** the two files plus `src/__tests__/appMap.test.ts` and `src/workspace/__tests__/useTaskStats*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(workspace): branch freshness states for Session's status bar"`

### Task 2: Per-repository fetch poller

**Files:**
- Create: `apps/desktop/src/workspace/useRepoFetchPoller.ts`
- Modify: `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/useRepoFetchPoller.test.ts`

**Interfaces (produces):**
```ts
export const FETCH_INTERVAL_MS = 30_000;
/** Module-level: one entry per repository, shared by every caller. */
export function repoFetch(repo: string, fetch?: (repo: string) => Promise<GitPushPullResult>): Promise<void>; // joins the in-flight fetch if any
export function whenRepoIdle(repo: string): Promise<void>;           // resolves once no fetch runs for repo
export function repoFetchMeta(repo: string): Readonly<Ref<FetchMeta>>; // FetchMeta from Task 1
export function useRepoFetchPoller(opts: {
  repo: Readonly<Ref<string | null>>;     // the shown task's repository, null when Session is not shown
  visible?: Readonly<Ref<boolean>>;        // default: document.visibilityState === "visible", tracked
  fetch?: (repo: string) => Promise<GitPushPullResult>; // default: gitFetch(repo)
  online?: () => Promise<boolean>;        // default: the app's existing online check (as useGitRepo's requireOnline), else true
  now?: () => number;
}): { fetchNow(): Promise<void>; meta: Readonly<Ref<FetchMeta>> };
```

The rules come from the spec's "My calls after the builder check":
- fetch at once when `repo` becomes non-null;
- then every `FETCH_INTERVAL_MS` while `repo` stays non-null and `visible` is true;
- stop when `repo` is null or changes (restart for the new one);
- on a return to visible, fetch at once if `now() - lastAttempt >= FETCH_INTERVAL_MS`;
- never two fetches in flight for one repository: `repoFetch` joins the running one;
- a failure sets `lastError` ("offline" when `online()` is false or the error says so, else "failed") and keeps `lastOk`; a success sets `lastOk = now()` and `lastError = null`;
- `hasRemote` comes from the fetch result or a `git remote` read, the builder's choice. A repository with no remote never calls `git fetch` repeatedly: it is checked once.

- [ ] **Step 1: Write the failing tests** (fake timers, fake `fetch` that records calls and can be held or rejected):
  - "fetches on show, then every 30 s": 1 call at mount, 2 at +30 s, 3 at +60 s.
  - "stops when the repo becomes null, restarts for a new repo": the calls carry the new repo.
  - "no fetch while hidden; a return to visible after 30 s fetches at once"; "a return before 30 s waits for the tick".
  - "two pollers on one repo share one fetch": two composables, one held fetch, then `fetchNow()` on both, 1 call.
  - "whenRepoIdle resolves after the in-flight fetch".
  - "fetch failure keeps the last count stale": success then failure gives `lastOk` kept and `lastError: "failed"`.
  - One real-repository test: a bare remote, a clone, a commit pushed to the remote by a second clone, then `repoFetch(clone)` makes `git rev-list --count HEAD..@{u}` report 1 in the clone.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useRepoFetchPoller.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** it. Look for an existing online helper (`requireOnline` in `useGitRepo`, or the offline mode's composable) and use it rather than writing a new one. Add the file to `map/domains.mjs`.
- [ ] **Step 4: Run** the test file and `appMap.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(workspace): fetch the shown task's repository on show and every 30 s"`

### Task 3: The shown task's freshness, pull and push

**Files:**
- Create: `apps/desktop/src/workspace/useBranchFreshness.ts`
- Modify: `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/useBranchFreshness.test.ts` (fakes for state), `apps/desktop/src/workspace/__tests__/branchFreshness.git.test.ts` (real repositories)

**Interfaces:**
- Consumes: Task 1 (`remoteChip`, `targetChip`, `pullOffer`, `pushOffered`, `pullRefusal`, `readTargetStanding`) and Task 2 (`useRepoFetchPoller`, `whenRepoIdle`, `repoFetchMeta`). It also consumes `createIntegrationActions(taskPath, repoPath, backendIntegrationActionDeps()).push`, `pushRefusal`, `isDirty`, `isDetached`, `gitRepoState`, `getGitStatus`, `gitFastForwardToUpstream`, `gitPull` and `gitAheadBehind`.
- Produces:
```ts
export interface FreshnessReaders {
  status(cwd: string): Promise<GitStatus>;
  repoState(cwd: string): Promise<RepoOperationState>;
  standing(cwd: string, ref: string): Promise<RefStanding>;
  fastForward(cwd: string): Promise<FastForwardResult>;
  pullRebase(cwd: string): Promise<GitPushPullResult>;       // gitPull(cwd, "rebase", false)
  push(taskPath: string, repoPath: string): Promise<ActionOutcome>; // Integration's push
}
export function useBranchFreshness(opts: {
  task: Readonly<Ref<{ path: string; repo: string } | null>>; // null when Session does not show a task
  target: Readonly<Ref<TaskTarget | null>>;                    // taskStats' target for the task
  agent: Readonly<Ref<AgentState>>;
  readers?: FreshnessReaders;                                  // default: the backend
  poller?: Parameters<typeof useRepoFetchPoller>[0];           // test seam
}): {
  remote: Readonly<Ref<RemoteChip>>;
  target: Readonly<Ref<{ ref: string; behind: number } | null>>;
  pull: Readonly<Ref<{ offer: PullOffer; refusal: Refusal | null }>>;
  push: Readonly<Ref<{ offered: boolean; refusal: Refusal | null }>>;
  busy: Readonly<Ref<"pull" | "push" | "fetch" | null>>;
  line: Readonly<Ref<string>>;   // one sentence: the last clicked action's refusal, stop or failure; "" otherwise
  refresh(): Promise<void>;      // chip click: fetchNow, then re-read
  doPull(anyway?: boolean): Promise<void>;
  doPush(anyway?: boolean): Promise<void>;
}
```

Rules:
- Re-read status, repo state and target standing:
  - after each poller fetch settles (watch `meta.lastOk` / `lastError`);
  - on task change;
  - after each action.
- A read that lands after the task changed is dropped (a generation counter).
- `doPull` / `doPush`:
  - await `whenRepoIdle(repo)` first;
  - compute the refusal, and if it is refused set `line` and do nothing;
  - pull: `ff` calls `fastForward`, and a `fastForwarded: false` result sets `line` from its `reason`; `rebase` calls `pullRebase`, and on failure re-reads `repoState`: a rebase in progress gives a line pointing to Integration / Files;
  - push calls `readers.push`, and a `stopped` or `failed` outcome sets `line` through the same sentences Integration uses for those outcomes;
  - then re-read.
- `line` clears on task change and on the next action.
- Strings: the keys this needs are added in Task 4. In this task, refer to them by the key names you plan to add, and add them to `en.ts` here so they type-check; Task 4 adds the other four languages.

- [ ] **Step 1: Write the failing tests.**
  - `useBranchFreshness.test.ts`, with fake readers and a fake poller:
    - "a read that lands after the task changed is dropped";
    - "pull waits for the in-flight fetch" (hold a `repoFetch`, call `doPull`: `fastForward` is not called until it is released);
    - "pull refused while an agent works": `line` is set, and `fastForward` is not called;
    - "push refused while an agent works, Push anyway pushes";
    - "a refused fast-forward explains why";
    - "a failed rebase that leaves a rebase in progress points to Integration";
    - "line clears on task change".
  - `branchFreshness.git.test.ts`, with real repositories (a bare remote, clone A as the task, clone B as the colleague):
    - B pushes 2 commits, A fetches: the remote chip is `counts {behind: 2, ahead: 0}`, the offer is `ff`, and `doPull()` leaves `HEAD == @{u}`;
    - A and B both commit: the offer is `rebase`, and `doPull()` rebases (A's commit on top of B's);
    - a dirty A with a diverged branch: the rebase is refused with `dirty`, and HEAD is unchanged;
    - an unpublished branch in A: the chip is `unpublished`, and `doPush()` sets the upstream;
    - main moves on in the remote: the target chip is `{ ref: "origin/main" (or the plan's ref), behind: 1 }`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** `useBranchFreshness.ts`. Add it to `map/domains.mjs`.
- [ ] **Step 4: Run** both files, plus `useIntegrationActions*.test.ts` and `integrationRefusal*.test.ts`. Expected: PASS, and Integration's tests are unchanged.
- [ ] **Step 5: Commit.** `git commit -m "feat(workspace): pull and push the shown task from Session"`

### Task 4: Session's status bar and the wiring

**Files:**
- Modify: `apps/desktop/src/workspace/SessionStatusBar.vue` (new optional props and emits)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`. It creates `useBranchFreshness` for the selected task while Session is shown, and passes the state to the bar.
  - The bar must show when only freshness has something to say. Today it is `v-if="selectedChips"`, which is null with no agent or restore chip.
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Test: `apps/desktop/src/workspace/__tests__/SessionStatusBar.test.ts` (extend it or create it), and a wiring test through the shell harness (`workspaceShellHarness.ts`, as in `WorkspaceFilesMode.test.ts`).

**Interfaces:**
- Consumes: the `useBranchFreshness` return value from Task 3.
- Produces:
  - `SessionStatusBar` props: `freshness?: { remote: RemoteChip; target: {ref: string; behind: number} | null; pull: {...}; push: {...}; busy: ...; line: string }`;
  - emits: `refresh`, `pull: [anyway: boolean]`, `push: [anyway: boolean]`, `openIntegration`.

Look, within the "Git rails" language (slice 4 styles in `SessionStatusBar.vue` / `workspaceTheme.css`):
- **Remote chip:** a button whose click emits `refresh`.
  - It shows `↓n ↑m` (only the non-zero parts), a check for up to date, "Not pushed" for unpublished, and "…" for unknown.
  - Its tooltip gives the last check time, or the reason it is unknown.
  - Stale states are muted by colour, not opacity.
- **Pull button:** shown when `pull.offer` is set. Its label is "Pull", or "Pull (rebase)" for a rebase.
  - When refused, it is disabled with the refusal sentence as its tooltip. The rebase keeps "anyway" for `agent-unknown`, as Integration does.
- **Push button:** shown when `push.offered`. When refused for `agent-working`, it shows the sentence and a "Push anyway" button, reusing `integration.pushAnyway`.
- **Target chip:** `main +5` (the plan ref's short name). It is a button whose click emits `openIntegration`; WorkspaceBody calls `setMode(path, "integration")`.
- **Line:** `freshness.line`, one row under the chips, with `role="status"`.
- Everything is keyboard-reachable, with focus rings not cut (as in the earlier slices).

- [ ] **Step 1: Write the failing tests.**
  - `SessionStatusBar.test.ts`: each chip state renders its text; unknown never renders "0"; the buttons are shown or hidden per offer; a refused Pull is disabled with its tooltip; "Push anyway" emits `push` with `true`; the target chip emits `openIntegration`.
  - The wiring test, through the shell harness, with mocked backend wrappers as the harness does:
    - with Session shown, the bar appears even with no agent tab;
    - in Files mode the poller does not fetch;
    - a click on the target chip switches the mode to Integration.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** the bar and the wiring, and add the strings in the 5 dictionaries. The non-English dictionaries are typed `Record<WorkspaceKey, string>`, so a missing key does not compile.
- [ ] **Step 4: Run** `pnpm vitest run src/workspace` and `pnpm build` (vue-tsc), then `node perf/bundle-check.mjs`. Expected: PASS, main ≤ 1025 KB. If the total goes over, raise its budget in `perf/bundle-check.mjs` to the measured size and say so in the report.
- [ ] **Step 5: Commit.** `git commit -m "feat(workspace): branch freshness, pull and push in Session's status bar"`

### Task 5: dev:web check, roadmap, full checks

**Files:**
- Modify: `ROADMAP.md` (v4.0.0: the "Pull and push from the Session tab" wish becomes this slice's as-built entry).

- [ ] **Step 1: QA in dev:web** (done by the controller in SDD runs). Use the QA repository `devlint/gitwant-git-tests`, where anything is allowed. Check, in both themes:
  - a colleague's push seen as `↓1` within 30 s, then Pull;
  - a diverged branch: Pull (rebase);
  - an unpublished branch: Push;
  - `main +n`, and its click opening Integration;
  - offline (dev-server stopped, or no network): "…" or stale, with no error line on ticks;
  - an agent working: Pull disabled.
- [ ] **Step 2: Update `ROADMAP.md`.** Write the slice's as-built entry under the wish, and the follow-ups found.
- [ ] **Step 3: Run** `pnpm test`, `pnpm test:parity`, `pnpm build` and `node perf/bundle-check.mjs`. Expected: PASS, except the known `usePrPanel-live-checks` failures (red on v4).
- [ ] **Step 4: Commit.** `git commit -m "docs(roadmap): v4 Session pull and push, as built"`
