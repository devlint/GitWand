# v4 Integration mode — first slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A third task mode, Integration: where the task stands against its target (behind / ahead, predicted outcome), **Update from target** end to end in the task's worktree (fetch, snapshot, real `git merge`, the engine on what git produced, the residual in `MergeEditor`, Finish / Abort), and the task's PR and CI read-only.

**Architecture:** One new read-only Rust command, `git_ahead_behind(cwd, ref)` (counts plus the ref's oid and tracking facts), mirrored in `dev-task-changes.mjs` and held by parity. Everything else is workspace lazy code over existing commands: a pure module that picks the ref to merge, a pure refusal module, a state composable (`useWatchedLoad` + `useGatedWatcher`, prediction cached per HEAD + ref oid), an update orchestrator that builds its own `ApplyDeps` for `useApplyFromPreview` with a per-task `useGitWand` instance (new `rememberFolders: false` seam), a residual controller, a PR / CI poller, and `IntegrationMode.vue` mounted per task like `FilesMode.vue`, with `MergeEditor` behind `defineAsyncComponent`.

**Tech Stack:** Rust (Tauri 2), Vue 3 `<script setup>` + TypeScript, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), Node dev-server, parity probe, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-07-v4-integration-mode-design.md`

## Global Constraints

- Commands run from `apps/desktop`: `pnpm vitest run <files>`, `pnpm exec vue-tsc --noEmit` (needs `pnpm --filter @gitwand/core build` once), `pnpm build && node perf/bundle-check.mjs`; Rust from `apps/desktop/src-tauri`: `cargo test --lib <path>`, `cargo fmt`, `cargo clippy --lib -- -D warnings`.
- All new front code lives under `src/workspace/` (the workspace's lazy chunk) or in `src/utils/backend-integration.ts`, imported by lazy code only and never re-exported from `backend.ts`. Nothing in the main chunk imports these files, `utils/workspaceStrings.ts` or `locales/workspace/*`.
- `MergeEditor.vue` is reached only through `defineAsyncComponent(() => import("../components/MergeEditor.vue"))` from the residual component (the same dynamic import `App.vue:28` uses, so the same chunk).
- Every user-visible string: a key in `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (keys `integration.*`, plus `modeIntegration`), read through `tw()` / `twCount()` / `twJoin()`; the non-English dictionaries are typed `Record<WorkspaceKey, string>`, so vue-tsc is the i18n-sync check.
- The new Tauri command: `#[tauri::command]` registered in `lib.rs` `generate_handler!`, typed wrapper in `utils/backend-integration.ts` (string-literal `tauriInvoke`), `utils/commandRegistry.ts` entry with its dev route, dev-server route, parity probe entry + parity test; `map/domains.mjs` covers it (the `commands/task_changes.rs` entry of domain `worktrees`).
- Rust: every argument through `.arg()` / `.args([...])` via `crate::git::git_cmd()`-backed helpers of `worktree/changes.rs`, never interpolated; `cwd` through `safe_repo_path` (`canonical_cwd` in `commands/task_changes.rs`); a ref that is empty, starts with `-` or holds a control character is refused before any git call. `cargo fmt` before every Rust commit (CI's Rust check runs it).
- Tests: real temporary git repositories for anything git does (no mocked git layer); fakes only for the forge (`gh`), timers and UI. The parity suite for the new command.
- New `.ts` / `.vue` files declared in `map/domains.mjs` (workspace files in domain `shell`, `utils/backend-integration.ts` in `worktrees`; each `.vue` gets a `FATES` entry, fate `keep`); `src/__tests__/appMap.test.ts` must pass. Do not regenerate `docs/v4/`.
- Bundle: main **1,021 KB** budget with zero headroom, total **5,116 KB**. Measure with `pnpm build && node perf/bundle-check.mjs`; report main and total figures; never edit `perf/bundle-check.mjs` — a raise is the maintainer's decision.
- Polls pause while hidden (`document.hidden`) and while Integration is not shown (`apps/desktop/CLAUDE.md`, performance invariants). No `{ deep: true }` watchers.
- The classic interface does not change behaviour (the `useGitWand` seam defaults to today's behaviour; `useWatchedLoad`'s new option defaults to today's kinds).
- pnpm only. Commits: conventional prefix, no attribution lines; `git commit` runs outside the sandbox (the index is not writable inside it).

## Review Focus

1. **The target moved between the prediction and the update** (the fetch brings commits the prediction never saw) — the update merges the post-fetch ref, reports the real run's numbers, and the stale prediction is recomputed for the new key. Task 10 test `merges what the fetch brought, not what was predicted`; Task 8 test `a new ref oid recomputes the prediction`.
2. **Fetch failing (offline, remote gone)** — no snapshot, no merge, a sentence naming the remote with git's message; the worktree is untouched. Task 10 test `fetch failure stops before the snapshot`.
3. **A merge in progress found on load with a file the engine already resolved** (written, not staged, then a reload: unmerged in the index, no markers on disk) — `useGitWand` lists it `markerless`; the residual offers keep / reconstruct, Keep stages it, and Finish becomes possible. Task 11 test `markerless file on load can be kept, then Finish`.
4. **The task is switched away mid-residual** — the mounted mode keeps its `useGitWand` instance (partial hunk decisions stay), a hidden mode ignores the watcher, and the catch-up on return drops files resolved elsewhere without reloading the ones still conflicted. Task 11 test `catch-up keeps partial edits and drops files resolved elsewhere`.
5. **The worktree is removed or the task archived mid-update** — the mode unmounts; every later step of the update throws `closed`, nothing is staged or committed on the gone path, no unhandled rejection. Task 10 test `disposed mid-update runs no further step`.

---

### Task 1: Rust — `git_ahead_behind`

**Files:**
- Create: `apps/desktop/src-tauri/src/worktree/changes/standing.rs` (logic + tests; a child of `changes`, so it reuses its private `git_try`, `git_ok`, `commit_of`, `ref_exists` at `worktree/changes.rs:70-137`)
- Modify: `worktree/changes.rs` (`pub(crate) mod standing;` beside `pub(crate) mod diff;` at line 13), `commands/task_changes.rs` (the command), `lib.rs` (register after `commands::task_changes::task_file_diff,` at line 1178; `pub fn git_ahead_behind_parity(cwd: String, r#ref: String) -> Result<serde_json::Value, String>` beside `task_file_diff_parity` at line 2141)

**Interfaces:**
- Consumes: `worktree::test_support::{TempRepo, git_at}` (`TempRepo::new`, `commit`, `add_bare_origin`, `git`).
- Produces (serde `camelCase`):
```rust
pub(crate) struct RefStanding {
    pub oid: String,              // the ref's commit id
    pub head_oid: Option<String>, // None for an unborn HEAD
    pub ahead: u32,               // commits in HEAD not in the ref
    pub behind: u32,              // commits in the ref not in HEAD
    pub local_branch: bool,       // refs/heads/<ref> exists
    pub upstream: Option<String>, // local branch: `<ref>@{upstream}` abbreviated, when it resolves to a commit
    pub remote: Option<String>,   // local branch: branch.<ref>.remote (None when "." or unset);
                                  // remote-tracking ref: the configured remote whose "<name>/" prefixes it, longest name first
}
pub(crate) fn ref_standing_at(root: &Path, r#ref: &str) -> Result<RefStanding, String>;
#[tauri::command] pub(crate) async fn git_ahead_behind(cwd: String, r#ref: String) -> Result<RefStanding, String>;
// spawn_blocking, canonical_cwd, repo_lock::read — exactly as task_changes (commands/task_changes.rs:13-22)
```
- Counts: `rev-list --left-right --count <ref>...HEAD` (left = behind, right = ahead); unborn HEAD → `ahead 0`, `behind = rev-list --count <ref>`.
- Errors: `"invalid ref"` (empty, leading `-`, control character), `"unknown ref: <ref>"` (no commit).

- [ ] **Step 1: Write the failing tests** in `standing.rs`:
  - `counts_both_sides` — `main` + 2 commits on `main`, `task` from the old `main` + 3 commits, HEAD on `task` → `ref_standing_at(root, "main")` = `behind 2, ahead 3`; `oid` and `head_oid` are 40-hex.
  - `local_branch_reports_upstream_and_remote` — `add_bare_origin`, `main` tracking `origin/main` → `local_branch: true, upstream: Some("origin/main"), remote: Some("origin")`.
  - `local_branch_without_upstream` → `upstream: None, remote: None`.
  - `local_upstream_has_no_remote` — `git config branch.task.remote .`, `branch.task.merge refs/heads/main` → `ref_standing_at(root, "task")`: `upstream: Some("main"), remote: None`.
  - `remote_tracking_ref_reports_its_remote` — `"origin/main"` → `local_branch: false, upstream: None, remote: Some("origin")`.
  - `remote_name_with_slash_matches_longest` — remotes `a` and `a/b`, ref `a/b/main` (fetched from `a/b`) → `remote: Some("a/b")`.
  - `linked_worktree_counts_from_its_own_head` — `git worktree add -b wt <dir> main~1` then a commit in `<dir>` → standing of `main` from `<dir>`: `behind 1, ahead 1`.
  - `unborn_head_counts_behind_only` — orphan branch with no commit, ref `main` with 2 commits → `head_oid: None, ahead 0, behind 2`.
  - `refuses_option_like_and_empty_refs` — `"--all"`, `""`, `"a\nb"` → `Err("invalid ref")`; no git spawned for them (assert by a ref that would otherwise resolve: `"-HEAD"`).
  - `unknown_ref_is_refused` — `"nope"` → `Err` starting with `"unknown ref: nope"`.
- [ ] **Step 2: Run** `cargo test --lib worktree::changes::standing` — FAIL (module missing).
- [ ] **Step 3: Implement** `ref_standing_at` and the command; remotes from `git remote` (one name per line), sorted by length descending for the prefix match.
- [ ] **Step 4: Run** the tests — PASS; `cargo fmt && cargo clippy --lib -- -D warnings` clean.
- [ ] **Step 5: Commit** `git add apps/desktop/src-tauri && git commit -m "feat(integration): git_ahead_behind, a ref's standing against a task's HEAD"`.

---

### Task 2: `dev:web` mirror, route and parity

**Files:**
- Modify: `apps/desktop/dev-task-changes.mjs` (export `devGitAheadBehind(cwd, ref, deps)`, built on its `gitTry` / `gitOk` / `commitOf` and `canonicalCwd` at lines 35-130 and 617), `apps/desktop/dev-server.mjs` (route `GET /api/git-ahead-behind?cwd=&ref=` beside `/api/task-changes` at line ~5013; 400 for a missing param or a refused ref, 500 otherwise; startup route list at line ~12483), `src-tauri/examples/parity_probe.rs` (command `"git-ahead-behind"` with `cwd` and `ref`, like `"task-changes"` at line 432)
- Create: `apps/desktop/tests/parity/git-ahead-behind.test.mjs`

**Interfaces:**
- Consumes: `git_ahead_behind_parity` (Task 1); `startDevServer`, `assertParity`, `runProbe`, `mkTempRepo`, `commitFile` from `tests/parity/`.
- Produces: `devGitAheadBehind(cwd: string, ref: string, deps: { safeRepoPath }): { oid, headOid, ahead, behind, localBranch, upstream, remote }` — same JSON as Rust, same refusal messages (`invalid ref`, `unknown ref: <ref>`) with `status = 400` on the thrown error for `invalid ref`.

- [ ] **Step 1: Write the parity tests** (`assertParity` on the probe vs `/api/git-ahead-behind`): every Task 1 scenario except `remote_name_with_slash_matches_longest` (kept, it is cheap) — counts both sides, local with upstream, local without, local upstream `.`, remote-tracking, linked worktree, unborn HEAD, `--all` refused (both sides an error with the same message), unknown ref.
- [ ] **Step 2: Run** `cargo build --example parity-probe --manifest-path src-tauri/Cargo.toml && pnpm test:parity git-ahead-behind` — FAIL (route and probe entry missing).
- [ ] **Step 3: Implement** the mirror with `execFileSync("git", [...])` argument arrays, and the probe entry.
- [ ] **Step 4: Run** — PASS; also `pnpm test:parity task-changes` still PASS.
- [ ] **Step 5: Commit** `feat(integration): dev:web mirror of git_ahead_behind, parity`.

---

### Task 3: Front wrapper and registry

**Files:**
- Create: `src/utils/backend-integration.ts`, `src/utils/__tests__/backend-integration.test.ts`
- Modify: `src/utils/commandRegistry.ts` (`git_ahead_behind: { route: "/api/git-ahead-behind" }`, beside `task_changes` at line 322), `map/domains.mjs` (domain `worktrees` files: `"utils/backend-integration.ts"` after `"utils/backend-task-changes.ts"` at line 567)

**Interfaces:**
- Produces:
```ts
// backend-integration.ts — imported by the lazy workspace code only, never re-exported from backend.ts.
export interface RefStanding {
  oid: string; headOid: string | null; ahead: number; behind: number;
  localBranch: boolean; upstream: string | null; remote: string | null;
}
export async function gitAheadBehind(cwd: string, ref: string): Promise<RefStanding>;
// Tauri: tauriInvoke<RefStanding>("git_ahead_behind", { cwd, ref }); dev: GET through devFetch like backend-task-changes.ts:44-55, error text from the body.
```

- [ ] **Step 1: Write the failing tests:** `dev request carries cwd and ref` (stub `devFetch` from `backend-core`, assert the URL `…/api/git-ahead-behind?cwd=%2Fr&ref=origin%2Fmain`); `dev error surfaces the server message` (`{ error: "unknown ref: x" }`, 400 → rejects with `"unknown ref: x"`); `commandRegistry.test.ts` and `appMap.test.ts` unchanged and green.
- [ ] **Step 2: Run** `pnpm vitest run src/utils/__tests__/backend-integration.test.ts src/utils/__tests__/commandRegistry.test.ts src/__tests__/appMap.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(integration): gitAheadBehind wrapper, workspace-only`.

---

### Task 4: The mode — `"integration"`, watched folder, chord

**Files:**
- Modify: `src/workspace/useTaskMode.ts` (`TaskMode` at line 7, `watchedFolderFor` at lines 37-41), `src/workspace/useWorkspaceKeymap.ts` (`resolveModeShortcut` at lines 71-79, handler type at line 175, dispatch at lines 208-214), `src/workspace/useFeedReading.ts` (`modeOf` type at line 16 → `TaskMode`)
- Test: `src/workspace/__tests__/useTaskMode.test.ts`, `src/workspace/__tests__/useWorkspaceKeymap.test.ts`

**Interfaces:**
- Produces:
```ts
export type TaskMode = "session" | "files" | "integration";
// watchedFolderFor: the task's own folder in "files" AND "integration" (same main-task rule).
export function resolveModeShortcut(e: ModeKeyLike, isMac: boolean): "mode-session" | "mode-files" | "mode-integration" | null; // Digit3
// useWorkspaceKeymap handlers.mode(mode: TaskMode)
```

- [ ] **Step 1: Write the failing tests:**
  - `watchedFolderFor`: `(true, "integration", "/r-wt", "/r")` → `"/r-wt"`; `(true, "integration", "/r", "/r")` → `"/r"`; `(false, "integration", "/r-wt", "/r")` → `null`.
  - `resolveModeShortcut`: `Digit3` with Ctrl+Cmd on macOS and Ctrl+Shift elsewhere → `"mode-integration"`; Ctrl+Alt+3 and AltGraph elsewhere → `null`; `Digit4` → `null`.
  - keymap dispatch: a Ctrl+Cmd+3 keydown calls `handlers.mode("integration")` and is stopped.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useTaskMode.test.ts src/workspace/__tests__/useWorkspaceKeymap.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Map `"mode-integration"` → `"integration"` in the dispatch.
- [ ] **Step 4: Run** those files and `pnpm exec vue-tsc --noEmit` — PASS (WorkspaceBody compiles: `MODES` still lists two until Task 14).
- [ ] **Step 5: Commit** `feat(integration): a third task mode, its watched folder and chord`.

---

### Task 5: Which ref to merge, and "the task is its own target"

**Files:**
- Create: `src/workspace/integrationTarget.ts`, `src/workspace/__tests__/integrationTarget.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: `TaskTarget` (`utils/backend-task-changes.ts:9`), `RefStanding` (Task 3).
- Produces:
```ts
export interface MergePlan { ref: string; fetchRemote: string | null }
/** The ref the update merges, by the target's source (spec "the ref merged"). */
export function mergePlanFor(target: TaskTarget, facts: Pick<RefStanding, "localBranch" | "upstream" | "remote">): MergePlan;
//  stack-parent                         → { ref: target.ref, fetchRemote: facts.localBranch ? null : facts.remote }
//  local branch with upstream           → { ref: facts.upstream, fetchRemote: facts.remote }   (remote null for a "." upstream)
//  local branch, no upstream            → { ref: target.ref, fetchRemote: null }
//  remote-tracking ref (not local)      → { ref: target.ref, fetchRemote: facts.remote }
//  anything else (tag, id)              → { ref: target.ref, fetchRemote: null }
/** Step 1 offers nothing: the task's branch is the target, or the ref merged is the task's own upstream. */
export function isOwnTarget(target: TaskTarget, task: { branch: string; upstream: string | null }, plan: MergePlan): boolean;
//  target.source === "upstream" || target.ref === task.branch || (task.upstream !== null && plan.ref === task.upstream)
```
Note: `resolve_target` returns source `upstream` exactly when the task sits on its own target (`worktree/changes.rs:198-204`).

- [ ] **Step 1: Write the failing tests** (table):
  - `{ref:"master",source:"default-branch"}` + `{localBranch:true, upstream:"origin/master", remote:"origin"}` → `{ref:"origin/master", fetchRemote:"origin"}`.
  - `{ref:"origin/master",source:"default-branch"}` + `{localBranch:false, upstream:null, remote:"origin"}` → `{ref:"origin/master", fetchRemote:"origin"}`.
  - `{ref:"feat-a",source:"stack-parent"}` + `{localBranch:true, upstream:"origin/feat-a", remote:"origin"}` → `{ref:"feat-a", fetchRemote:null}`.
  - `{ref:"develop",source:"created-from"}` + `{localBranch:true, upstream:null, remote:null}` → `{ref:"develop", fetchRemote:null}`.
  - `{ref:"develop",source:"created-from"}` + `{localBranch:true, upstream:"main", remote:null}` → `{ref:"main", fetchRemote:null}`.
  - `isOwnTarget`: source `upstream` → true; `target.ref === task.branch` → true; plan.ref equal to the task's upstream → true; a task on `fix` with upstream `origin/fix` and plan `origin/master` → false.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/integrationTarget.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `src/__tests__/appMap.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(integration): the ref an update merges, by target source`.

---

### Task 6: Refusals

**Files:**
- Create: `src/workspace/integrationRefusal.ts`, `src/workspace/__tests__/integrationRefusal.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: `TerminalTab` (`composables/useTerminalSessions.ts:76-99`: `alive`, `status`, `agentSeen`), `AgentStatus` (`utils/agentStatus.ts:4`), `RepoOperationState["state"]` (`utils/backend.ts:1200`), `GitStatus` (`utils/backend.ts:467`).
- Produces:
```ts
export type AgentState = "working" | "unknown" | null;
/** "working": a live tab whose status is working (the rule FilesMode's agentWorking uses);
 *  "unknown": else a live tab with an agent seen (agentSeen !== null) whose status is unknown; null otherwise.
 *  blocked / yourTurn / idle / exited, and plain shells, allow the update. */
export function agentStateOf(tabs: readonly Pick<TerminalTab, "alive" | "status" | "agentSeen">[]): AgentState;
export type OtherOperation = "rebase" | "cherry_pick" | "revert" | "bisect";
export function otherOperation(state: RepoOperationState["state"]): OtherOperation | null; // rebase_interactive → "rebase"; clean / merge → null
export function isDirty(s: Pick<GitStatus, "staged" | "unstaged" | "conflicted">): boolean;   // untracked files do not count (see open decision 2)
export type Refusal =
  | { kind: "operation"; op: OtherOperation } | { kind: "agent-working" } | { kind: "agent-unknown" } | { kind: "dirty" };
/** In this order: another operation, an agent working, an agent unknown (unless `anyway`), uncommitted changes. */
export function updateRefusal(i: { state: RepoOperationState["state"]; agent: AgentState; dirty: boolean; anyway: boolean }): Refusal | null;
```

- [ ] **Step 1: Write the failing tests:**
  - `agentStateOf`: `[{alive:true,status:"working",agentSeen:null}]` → `"working"`; `[{alive:true,status:"unknown",agentSeen:"claude"}]` → `"unknown"`; `[{alive:true,status:"unknown",agentSeen:null}]` (a plain shell) → `null`; `blocked`, `yourTurn`, `idle`, `exited` with an agent → `null`; a dead working tab → `null`; working beats unknown.
  - `otherOperation`: each state of the union mapped as above.
  - `isDirty`: staged only → true; unstaged only → true; untracked only → false; clean → false.
  - `updateRefusal`: `{state:"rebase", agent:"working", dirty:true}` → `operation rebase`; `{state:"bisect"}` → `operation bisect` (the apply's own pre-flight lets a bisect through, `useApplyFromPreview.ts:237-239`; the spec refuses it); working → `agent-working` even with `anyway`; unknown → `agent-unknown`, with `anyway` → falls to dirty / null; dirty → `dirty`; all clear → `null`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(integration): update refusals (operation, agent, uncommitted changes)`.

---

### Task 7: `useWatchedLoad` — the kinds it listens to

**Files:**
- Modify: `src/workspace/useTaskChanges.ts` (`WatchedLoadOptions` at line 36; the subscription at line 121)
- Test: `src/workspace/__tests__/useTaskChanges.test.ts`

**Interfaces:**
- Produces: `WatchedLoadOptions.kinds?: RepoChangeKind[]` — defaults to `["worktree", "index", "refs", "head"]` (today's list, so Files mode is unchanged).

- [ ] **Step 1: Write the failing tests:** `listens to the given kinds only` — a fake watcher; `kinds: ["refs", "mergeState"]` → `on` called with exactly those; a `worktree` event never loads, a `mergeState` event loads once after the debounce; `default kinds unchanged` — no option → `["worktree","index","refs","head"]`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useTaskChanges.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `src/workspace/__tests__/FilesMode.test.ts` — PASS.
- [ ] **Step 5: Commit** `refactor(workspace): useWatchedLoad takes the watcher kinds it follows`.

---

### Task 8: Integration state — target, standing, repo state, prediction

**Files:**
- Create: `src/workspace/useIntegrationState.ts`, `src/workspace/__tests__/useIntegrationState.test.ts`, `src/workspace/__tests__/integrationState.git.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: `useWatchedLoad` (Task 7), `useGatedWatcher` (`workspace/useGatedWatcher.ts:27`), `taskChanges` (`utils/backend-task-changes.ts:52`), `gitAheadBehind` (Task 3), `gitRepoState` (`utils/backend.ts:1219`), `getGitStatus` (`utils/backend.ts:498`), `mergePlanFor` / `isOwnTarget` (Task 5), `useMergePreview(cwd).computePreview(ref, "merge")` + `summary` / `estimatedAutoResolutions` (`composables/useMergePreview.ts:131, 312, 436-449`).
- Produces:
```ts
export interface IntegrationSnapshot {
  target: TaskTarget | null;
  plan: MergePlan | null;            // null without a target
  standing: RefStanding | null;      // against plan.ref
  ownTarget: boolean;
  repoState: RepoOperationState;
  status: GitStatus;
}
export interface IntegrationReaders {
  standing(cwd: string, ref: string): Promise<RefStanding>;
  repoState(cwd: string): Promise<RepoOperationState>;
  status(cwd: string): Promise<GitStatus>;
}
/** One read: the target's facts, the plan, then (when plan.ref differs from target.ref) the standing against plan.ref. */
export async function readIntegration(path: string, target: TaskTarget | null, r?: IntegrationReaders): Promise<IntegrationSnapshot>;
export type Prediction =
  | { kind: "up-to-date" } | { kind: "pending" } | { kind: "clean" }
  | { kind: "conflicts"; files: number; auto: number; manual: number; estimate: number }
  | { kind: "failed"; message: string };
/** `${headOid}\n${oid}` when the state is clean, behind > 0 and HEAD is born; null otherwise. */
export function predictionKey(s: IntegrationSnapshot): string | null;
export function useIntegrationState(path: Readonly<Ref<string>>, watcher: TreeWatcher | null, opts: { active: Readonly<Ref<boolean>>; suspended: Readonly<Ref<boolean>> }): {
  snapshot: ShallowRef<IntegrationSnapshot | null>; error: Ref<string | null>;
  prediction: ShallowRef<Prediction | null>; refresh(): Promise<void>; catchUp(): void;
};
```
- Loads: the target through `useWatchedLoad(path, gated, taskChanges, { active, kinds: ["refs", "head"] })` (`task_changes` lists files: it is not re-run on index events); the snapshot through `useWatchedLoad(path, gated, (p) => readIntegration(p, target), { active, kinds: ["refs", "head", "index", "mergeState"] })`, re-run when the target changes. Window focus and the catch-up on show come with `useWatchedLoad` / `useGatedWatcher`. While `suspended` (an update running) the snapshot load is skipped; one refresh runs when it ends.
- Prediction: computed only for a non-null `predictionKey`, previewing **the oid** (`standing.oid`, accepted by `preview_merge`, `commands/read.rs:2026-2049`) so the key and the prediction describe the same commit; the last key's result is kept (a refresh with the same key never re-previews); `conflicts` reads `summary.conflictingFiles`, `autoResolvableFiles`, `manualFiles`, and `estimate = estimatedAutoResolutions`; zero conflicting files → `clean`; `behind === 0` → `up-to-date`.

- [ ] **Step 1: Write the failing tests.**
  - Real repo (`integrationState.git.test.ts`; `readIntegration` with readers that run git through `execFileSync` the way the dev-server does): `default-branch target with an upstream reads origin/<b>` (main tracking `origin/main`, linked worktree `task` 1 behind after a push to origin + fetch) → `plan.ref "origin/main"`, `fetchRemote "origin"`, `standing.behind 1`, `ownTarget false`; `main checkout on its own target` → `ownTarget true`; `no target` (orphan) → `plan null`; `merge in progress` → `repoState.state "merge"`, `status.conflicted ["f.txt"]`; `cherry-pick in progress` → `"cherry_pick"`.
  - Unit (fake loaders, fake watcher, fake preview): `a new ref oid recomputes the prediction` (key A → one preview; same key refresh → none; key B → one more, previewing B's oid); `no prediction while merging or up to date`; `prediction failure is a failed entry, not an error of the state`; `suspended skips the load, then one refresh`; `index event refreshes the state, not the target`; `hidden mode ignores the watcher and catches up on show`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useIntegrationState.test.ts src/workspace/__tests__/integrationState.git.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(integration): task state against its target, prediction cached per HEAD and ref`.

---

### Task 9: `useGitWand` — not adding a worktree to the recent folders

**Files:**
- Modify: `src/composables/useGitWand.ts` (`useGitWand()` at line 329; `openPath` at lines 495-500)
- Test: `src/composables/__tests__/useGitWand-remember.test.ts`

**Interfaces:**
- Produces: `export function useGitWand(opts: { rememberFolders?: boolean } = {})` — `openPath` calls `addToHistory(path)` only when `rememberFolders !== false` (`openFolder` is not used by the workspace and is left as is).

- [ ] **Step 1: Write the failing test** (mock `useFolderHistory` and the backend reads `openPath` makes, as the other `useGitWand-*` tests do): default → `addToHistory("/wt")` called once; `{ rememberFolders: false }` → not called, `folderPath.value === "/wt"`.
- [ ] **Step 2: Run** `pnpm vitest run src/composables/__tests__/useGitWand-remember.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `pnpm vitest run src/composables/__tests__/useGitWand-*` — PASS.
- [ ] **Step 5: Commit** `feat(merge): useGitWand can open a folder without recording it`.

---

### Task 10: Update orchestration

**Files:**
- Create: `src/workspace/useTaskUpdate.ts`, `src/workspace/__tests__/taskUpdate.git.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: `useApplyFromPreview`, `ApplyDeps`, `ApplyOutcome`, `assertOperationSucceeded` (`composables/useApplyFromPreview.ts:48-67, 118, 146, 202`); `updateRefusal`, `isDirty`, `AgentState` (Task 6); `MergePlan` (Task 5); `ConflictFile`, `ApplyPredicate` (`useGitWand.ts`); backend `gitFetch` (`backend.ts:1120`, returns `success: false` with git's message), `gitMerge(cwd, ref, false)` (`:1142`), `gitOperationAction` (`:1176`), `gitRepoState`, `getGitStatus`, `gitStage` (`:809`), `useSnapshots().capture`.
- Produces:
```ts
/** What the apply needs from a conflict editor: a useGitWand({ rememberFolders: false }) instance. */
export interface ConflictSession {
  files: Ref<ConflictFile[]>;
  openPath(cwd: string): Promise<void>;
  resolveAll(opts: { shouldApply?: (path: string) => ApplyPredicate | undefined }): Promise<void>;
  saveAllFiles(): Promise<void>;
}
export interface TaskUpdateDeps {
  fetch(cwd: string, remote: string): Promise<{ success: boolean; message: string }>;
  standing(cwd: string, ref: string): Promise<RefStanding>;
  repoState(cwd: string): Promise<RepoOperationState>;
  status(cwd: string): Promise<Pick<GitStatus, "staged" | "unstaged" | "untracked" | "conflicted">>;
  merge(cwd: string, ref: string): Promise<GitPushPullResult>;
  stage(cwd: string, paths: string[]): Promise<void>;
  continueMerge(cwd: string): Promise<void>;
  snapshot(cwd: string, kind: "resolution", label: string): Promise<{ id: string } | null>;
  session: ConflictSession;
  applyPredicateFor(path: string): ApplyPredicate | undefined;
}
export type UpdateResult =
  | { kind: "refused"; refusal: Refusal }
  | { kind: "fetch-failed"; remote: string; message: string }
  | { kind: "up-to-date" }
  | { kind: "updated"; commits: number; resolvedFiles: number }
  | { kind: "residual"; files: string[]; hunks: number }
  | { kind: "failed"; message: string }
  | { kind: "closed" };
export function createTaskUpdate(path: () => string, deps: TaskUpdateDeps): {
  update(i: { plan: MergePlan; agent: AgentState; anyway: boolean; estimate: number }): Promise<UpdateResult>;
  running: Ref<boolean>;
  dispose(): void;
};
export function backendTaskUpdateDeps(session: ConflictSession): TaskUpdateDeps;  // the wrappers above; applyPredicateFor from useResolutionSelection as App.vue:957-968 does
```
- Sequence: re-read `repoState` + `status` → `updateRefusal` (refused: nothing else runs) → `fetch(plan.fetchRemote)` when set (failure → `fetch-failed`, before any snapshot) → `standing(plan.ref)`: `behind === 0` → `up-to-date` → `useApplyFromPreview(applyDeps).apply("merge", plan.ref, estimate)` with `applyDeps` built here: `cwd`, `repoState`, `snapshot` (the apply's own, kind `resolution`, `useApplyFromPreview.ts:253`), `runMerge` (`merge` + `assertOperationSucceeded`), `runCherryPick` / `runRebaseOnto` throwing `"not used"`, `refresh` (re-reads `status` into a local value), `conflictedPaths` (that value's `conflicted`), `openConflicts` (`session.openPath`), `resolveAll`, `saveAll` (`session.saveAllFiles`), `stage`, `files` (`session.files.value`), `finalize` (`continueMerge`), `applyPredicateFor`. Outcome `clean` → `updated { commits: behind, resolvedFiles: filesResolved.length }`; `residual` → `residual`; `op-failed` / `resolve-failed` / `loop-bound` → `failed { message: operationError }` (the merge stays in progress when git left one: the state then shows the residual view).
- `dispose()`: every dep wrapper then throws `Error("closed")`; an update that ends after it returns `closed`. Never aborts, never continues past a residual (spec anti-goals).

- [ ] **Step 1: Write the failing tests** (`taskUpdate.git.test.ts`: a bare `origin`, a main checkout on `main` tracking `origin/main`, a linked worktree on `task` created from `main`, new commits pushed to `origin` from a second clone; deps are the real thing through git — `git fetch`, `git merge`, `git status --porcelain=v2`, `MERGE_HEAD` presence, `git add`, `git merge --continue` with `GIT_EDITOR=true` — and a `ConflictSession` that reads / writes the worktree and resolves with `@gitwand/core`'s `resolve` + `buildResolvedContent` (`useGitWand.ts:320`), as `tests/parity/apply-from-preview.test.mjs` does; `snapshot` is a recording spy):
  - `clean update merges the fetched target with git's message` → `updated { commits: 2, resolvedFiles: 0 }`; `HEAD^2` = `origin/main`; subject `Merge remote-tracking branch 'origin/main' into task`; no `MERGE_HEAD`; snapshot called once before the merge.
  - `engine resolves every conflict, merge finished` (whitespace-only conflict, the `spacing.ts` fixture of `fixtureApplyFromPreview`) → `updated { resolvedFiles: 1 }`; no `MERGE_HEAD`; no markers in the file.
  - `residual stays in progress` (`spacing.ts` + `hard.ts`) → `residual { files: ["hard.ts"] }`; `MERGE_HEAD` exists; `spacing.ts` staged, `hard.ts` still unmerged.
  - `already up to date` → `up-to-date`; snapshot not called; HEAD unchanged.
  - `dirty worktree refused before anything` → `refused dirty`; fetch spy not called; HEAD unchanged.
  - `agent working refused; unknown refused unless anyway` → `refused agent-working`; `agent-unknown`; with `anyway: true` the update runs.
  - `rebase in progress refused` → `refused operation rebase`.
  - `fetch failure stops before the snapshot` (origin URL pointed at a missing directory) → `fetch-failed { remote: "origin" }`, message non-empty; snapshot not called; no `MERGE_HEAD`.
  - `merges what the fetch brought, not what was predicted` (estimate taken while `origin/main` was A; B pushed; update) → `HEAD^2` = B; result counts B's commits.
  - `stack parent merges the local branch without fetching` (plan `{ ref: "parent", fetchRemote: null }`) → fetch spy not called; `HEAD^2` = `parent`.
  - `disposed mid-update runs no further step` (`dispose()` from inside the snapshot spy) → `closed`; no merge ran (HEAD unchanged, no `MERGE_HEAD`); no unhandled rejection.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/taskUpdate.git.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `pnpm vitest run src/composables/__tests__/useApplyFromPreview*` — PASS.
- [ ] **Step 5: Commit** `feat(integration): update a task from its target (fetch, snapshot, merge, engine)`.

---

### Task 11: The residual — decide, save, stage, Finish, Abort

**Files:**
- Create: `src/workspace/useResidual.ts`, `src/workspace/__tests__/useResidual.test.ts`, `src/workspace/__tests__/residual.git.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: a `useGitWand` instance (`resolveHunkManual`, `resolveHunkCustom`, `resolveFile`, `resolveFileBulk`, `resolveTreeConflictFile`, `resolveByStaging`, `reconstructAndResolve`, `saveFile`, `reset`, `files`, `selectFile`, `openPath`; `useGitWand.ts:899-1175, 1206, 1302-1330`), `gitStage`, `gitOperationAction(cwd, "merge", "continue" | "abort")`.
- Produces:
```ts
export type ResidualSession = Pick<ReturnType<typeof useGitWand>,
  "files" | "openPath" | "resolveHunkManual" | "resolveHunkCustom" | "resolveFile" | "resolveFileBulk"
  | "resolveTreeConflictFile" | "resolveByStaging" | "reconstructAndResolve" | "applyMemoryToFile" | "saveFile" | "reset" | "selectFile">;
export function createResidual(path: () => string, deps: {
  session: ResidualSession;
  stage(cwd: string, paths: string[]): Promise<void>;
  operation(cwd: string, action: "continue" | "abort"): Promise<void>;
  applyPredicateFor(path: string): ApplyPredicate | undefined;
  confirm(o: { title: string; message: string; confirmLabel: string; danger: boolean }): Promise<boolean>;
  refresh(): Promise<void>;   // the state's refresh (Task 8)
}): {
  /** Follow git's conflicted set: open the session when a conflicted path is missing from it (first show, a new conflict),
   *  otherwise drop the files git no longer reports; empty set → no files. Never reloads files still conflicted. */
  sync(conflicted: readonly string[]): Promise<void>;
  resolveHunk(p: string, i: number, c: "ours" | "theirs" | "both" | "both-theirs-first"): Promise<void>;
  resolveHunkCustom(p: string, i: number, content: string): Promise<void>;
  acceptProposal(p: string): Promise<void>;                 // resolveFile(p, { shouldApply: applyPredicateFor(p) })
  resolveFileBulk(p: string, c: "ours" | "theirs" | "both"): Promise<void>;
  applyMemory(p: string, entry: MemoryEntry): Promise<void>;  // session.applyMemoryToFile, as App.vue:1128 — MergeEditor draws its button whatever the host wires, so a dead button is not an option (controller's call)
  resolveTree(p: string, c: "ours" | "theirs" | "delete"): Promise<void>;
  keepWorkingTree(p: string): Promise<void>;
  reconstruct(p: string): Promise<void>;
  finish(): Promise<void>;     // operation("continue"), then refresh
  abort(): Promise<void>;      // confirm first; operation("abort"), session.reset(), refresh
  busy: Ref<boolean>; error: Ref<string | null>;
};
```
- After each hunk / custom / proposal / bulk / memory action: when the file's `result.stats.totalConflicts === 0`, `saveFile` then `stage([p])` then `refresh()` — the rule of `App.vue:922-939` (`checkAndSaveIfResolved`) without its auto-advance. Errors go to `error` (`tw("integration.saveFailed", p, message)`), never thrown to the template.
- Abort confirm: `{ title: tw("integration.abortTitle"), message: tw("integration.abortMessage"), confirmLabel: tw("integration.abortConfirm"), danger: true }`.

- [ ] **Step 1: Write the failing tests.**
  - Unit (fake session, recording deps): `a decided file is saved then staged then refreshed, in that order`; `apply memory calls applyMemoryToFile with the entry, then the same save rule`; `an undecided file is neither saved nor staged`; `accept proposal passes the selection predicate`; `sync opens the session only for a new conflicted path`; `catch-up keeps partial edits and drops files resolved elsewhere` (session holds `a` partly edited and `b`; `sync(["a"])` → `b` dropped, `a`'s in-memory content unchanged, `openPath` not called); `abort asks first; a no changes nothing`; `a failing stage sets error, nothing thrown`.
  - Real repo (`residual.git.test.ts`, a conflicted merge made with `git merge` in a linked worktree; `stage` / `operation` through git; the session a minimal real one over the worktree as in Task 10, plus `resolveByStaging` running `git add`):
    - `residual then Finish` — decide the last hunk `theirs` → file staged, `git diff --name-only --diff-filter=U` empty; `finish()` → a merge commit with two parents, no `MERGE_HEAD`.
    - `residual then Abort` — `abort()` with confirm true → HEAD back to its pre-merge id, no `MERGE_HEAD`, the worktree clean; the snapshot refs (`refs/gitwand/snapshots/*` if one was taken) untouched.
    - `merge in progress found on load` — merge started outside (`git merge` in the test), then `sync(conflicted)` → the session lists the conflicted files.
    - `markerless file on load can be kept, then Finish` — conflicted `f.txt` overwritten with merged text and left unstaged; the session lists it `markerless`; `keepWorkingTree("f.txt")` → staged, conflicted set empty; `finish()` commits.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/useResidual.test.ts src/workspace/__tests__/residual.git.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(integration): residual conflicts decided, staged, then Finish or Abort`.

---

### Task 12: PR and CI, read-only

**Files:**
- Create: `src/workspace/usePrStanding.ts`, `src/workspace/__tests__/usePrStanding.test.ts`
- Modify: `map/domains.mjs` (shell)

**Interfaces:**
- Consumes: `ghBranchPr(cwd, branch, "open" | "merged")` and `BranchPr` (`utils/backend-pr.ts:581-611`; `cwd` is the repository path, as `useMergedPrHints` calls it), `ghPrChecks(cwd, number)` and `CICheck` (`utils/backend-pr.ts:719, 901`), `isCheckFailing` / `isCheckPending` (`utils/ciChecks.ts:46-55`), `CHECKS_LIVE_INTERVAL_MS` (15 s), `CHECKS_LIVE_SLOW_AFTER_MS` (10 min), `CHECKS_LIVE_SLOW_INTERVAL_MS` (60 s) from `composables/usePrPanel.ts:62-69` (the live CI tab's cadence wins while a check runs); GitHub test as `WorkspaceBody.vue:782` (`gitRemoteInfo(repoPath)).provider === "github"`).
- Produces:
```ts
export const PR_IDLE_INTERVAL_MS = 60_000;
export type CiRollup =
  | { kind: "none" }
  | { kind: "failing"; failing: number; passing: number }
  | { kind: "running"; running: number; passing: number }
  | { kind: "passing"; passing: number };
export function ciRollup(checks: readonly CICheck[]): CiRollup;   // failing first, then pending, then passing (conclusion/state SUCCESS); [] → none
export type PrStanding =
  | { kind: "loading" } | { kind: "unavailable" } | { kind: "none" }
  | { kind: "pr"; number: number; url: string; state: "open" | "merged"; ci: CiRollup | null };
export function createPrStanding(deps: {
  repoPath(): string; branch(): string; shown: Readonly<Ref<boolean>>;
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr; checks: typeof ghPrChecks;
  now(): number; setTimer(fn: () => void, ms: number): () => void;
  hidden(): boolean;                                  // document.hidden
  events: Pick<Window, "addEventListener" | "removeEventListener">;  // focus, visibilitychange
}): { standing: ShallowRef<PrStanding>; refresh(): Promise<void>; stop(): void };
```
- Rules: not GitHub, or an error with no earlier answer → `unavailable`; an error after an answer keeps it; empty branch (detached) → `none`; `open` looked up first, then `merged`; checks fetched for the PR found (`ci: null` until they answer). Next tick after each refresh: a running check → 15 s, 60 s once checks have been running 10 min; otherwise 60 s. Runs only while `shown && !hidden()`; becoming shown or visible refreshes at once; window focus refreshes when shown. No sharing with the merged-PR hint (that one polls `merged` every 10 min for every task; this one the shown task only).

- [ ] **Step 1: Write the failing tests** (fake timers and lookups): `not github: unavailable, no gh call`; `open PR wins over merged`; `merged when no open`; `none when neither`; `detached: none, no gh call`; `gh error: unavailable; after an answer: kept`; `ciRollup` table (`[]` → none; one FAILURE + seven SUCCESS → `failing {1, 7}`; one IN_PROGRESS + two SUCCESS → `running {1, 2}`; all SUCCESS → `passing`); `polls every 15 s while a check runs, 60 s after 10 min, 60 s when idle`; `no tick while not shown or while the document is hidden; shown again refreshes once`; `focus refreshes only when shown`; `stop cancels the timer and listeners`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/usePrStanding.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(integration): the task's PR and CI, read-only, polled while shown`.

---

### Task 13: `IntegrationMode.vue` and its residual view, strings

**Files:**
- Create: `src/workspace/IntegrationMode.vue`, `src/workspace/IntegrationResidual.vue`, `src/workspace/__tests__/IntegrationMode.test.ts`, `src/workspace/__tests__/IntegrationResidual.test.ts` (jsdom)
- Modify: `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `map/domains.mjs` (shell files + `FATES` entries for both `.vue`, fate `keep`)

**Interfaces:**
- Consumes: Tasks 6, 8, 10, 11, 12; `useGitWand({ rememberFolders: false })` (Task 9) — one per mounted mode; `inject("askConfirm")` / `inject("askConfirmBusy")` (`WorkspaceBody.vue:98-99`, as `FilesMode.vue` does).
- Produces:
```ts
// IntegrationMode props / emits / expose
props: { taskPath: string; repoPath: string; branch: string; shown: boolean; watcher: TreeWatcher | null; agentState: AgentState }
emits: { "show-files": []; "open-in-editor": [path: string] }
defineExpose({ catchUp(): void })
// IntegrationResidual props / emits
props: { files: readonly ConflictFile[]; selected: string | null; cwd: string; canFinish: boolean; busy: boolean; error: string | null }
emits: { select: [path]; resolveHunk; resolveHunkCustom; resolve; resolveFileBulk; applyFileMemory; resolveTreeConflict; keepWorkingTree; reconstructConflict; openExternally; finish: []; abort: [] }
// MergeEditor (lazy) receives :file and :cwd; its resolve / resolveHunk / resolveHunkCustom / resolveFileBulk /
// resolveTreeConflict / keepWorkingTree / reconstructConflict / openExternally events are forwarded;
// applyFileMemory is forwarded to residual.applyMemory (MergeEditor draws that button anyway; a dead button is worse than the one call).
// automationDone is not handled: automations run with a cwd and the watcher picks up their commit.
```
- Layout: one column, three blocks. Step 1 states, in order: no target → `integration.noTarget`; own target → `integration.ownTarget`; another operation → `integration.otherOp` with the operation's name; merge in progress → the residual view; else behind / ahead (`integration.behindAhead`), the prediction line, the refusal sentence if any (with **Update anyway** for `agent-unknown`, **Open Files** for `dirty` emitting `show-files`), the last result sentence, and **Update from `<plan.ref>`** (disabled while running or up to date). Steps 2–3 from `usePrStanding`, links opened through `openExternalUrl` (`utils/backend-pr.ts:1355`, as `PrDetailView.vue:63` does; `↗`, `aria-label` = `integration.openOnForge`); CI link = `${url}/checks`.
- Strings (en; translate in the four others): `integration.target` "Target: {0}", `integration.step1` "Update from {0}", `integration.noTarget` "This task has no target branch.", `integration.ownTarget` "This is the target branch; update it with Pull.", `integration.otherOp` "A {0} is in progress. Finish it in a terminal or the classic interface.", `integration.op.rebase` "rebase", `integration.op.cherry_pick` "cherry-pick", `integration.op.revert` "revert", `integration.op.bisect` "bisect", `integration.behindAhead` "{0} behind · {1} ahead", `integration.upToDate` "Up to date", `integration.predicting` "Predicting the merge…", `integration.predictClean` "Predicted: no conflict", `integration.predictConflictsOne/Other` "Predicted: {0} file conflicts" / "Predicted: {0} files conflict", `integration.predictAutoOne/Other` "{0} resolved by GitWand", `integration.predictManualOne/Other` "{0} needs you" / "{0} need you", `integration.predictFailed` "No prediction: {0}", `integration.update` "Update from {0}", `integration.fetching` "Fetching {0}…", `integration.updating` "Updating…", `integration.fetchFailed` "Could not fetch {0}: {1}", `integration.alreadyUpToDate` "Already up to date", `integration.updatedOne/Other` "Updated — merged {0} commit" / "Updated — merged {0} commits", `integration.resolvedOne/Other` "GitWand resolved {0} file" / "GitWand resolved {0} files", `integration.failed` "The update stopped: {0}", `integration.agentWorking` "An agent is working in this task. Update when it's waiting or done.", `integration.updateAnyway` "Update anyway", `integration.dirty` "Commit or discard your changes first.", `integration.openFiles` "Open Files", `integration.mergeInProgress` "Merge in progress", `integration.conflictedFiles` "Conflicted files", `integration.hunksLeftOne/Other` "{0} conflict left" / "{0} conflicts left", `integration.allDecided` "All conflicts are decided.", `integration.loadingConflicts` "Loading the conflicts…", `integration.finish` "Finish merge", `integration.abort` "Abort merge", `integration.abortTitle` "Abort the merge?", `integration.abortMessage` "The task goes back to where it was before the update. The snapshot taken before it stays in the Time Machine.", `integration.abortConfirm` "Abort merge", `integration.saveFailed` "Could not save {0}: {1}", `integration.step2` "Pull request", `integration.step3` "CI", `integration.noPr` "No pull request for this branch yet.", `integration.prOpen` "#{0} open", `integration.prMerged` "#{0} merged", `integration.noPrInfo` "No pull request information for this repository.", `integration.openOnForge` "Open on GitHub", `integration.ciNone` "No checks", `integration.ciFailingOne/Other` "✗ {0} failing", `integration.ciPassingOne/Other` "{0} passing", `integration.ciRunningOne/Other` "{0} running", `integration.loading` "Loading…".

- [ ] **Step 1: Write the failing tests** (composables replaced with controllable fakes via `vi.mock`; the backend is not reached):
  - `IntegrationMode`: no target / own target / other operation (`rebase` named) show their sentence and no Update button; clean and behind 12 / ahead 4 shows `tw("integration.behindAhead", 12, 4)` and the prediction `twCount(3, …ConflictsOne, …ConflictsOther)` with its auto / manual parts; up to date disables Update; `agentState "working"` → click shows `integration.agentWorking`, `update` not called; `"unknown"` → the sentence with **Update anyway**, which calls `update` with `anyway: true`; dirty → **Open Files** emits `show-files`; running disables the button and shows `integration.fetching` with the remote; results: `fetch-failed` → `tw("integration.fetchFailed","origin",msg)`, `updated` → `twCount(12, updatedOne, updatedOther)`; merge state → the residual view; PR lines: unavailable / none / `#412 open` with link `…/pull/412` / CI failing `1 failing · 7 passing` with link `…/pull/412/checks`; the hidden mode (`shown: false`) starts no PR poll.
  - `IntegrationResidual`: lists files with hunks left; the first selected; MergeEditor rendered lazily (an async stub resolves); **Finish** disabled while `canFinish` is false, enabled when true, emits `finish`; **Abort** emits `abort`; `busy` disables both; `error` shown in a `role="alert"` line; MergeEditor events re-emitted with their arguments.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/IntegrationMode.test.ts src/workspace/__tests__/IntegrationResidual.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `IntegrationMode` owns: `useGitWand({ rememberFolders: false })`, `useIntegrationState(taskPath, watcher, { active: shown, suspended: updater.running })`, `createTaskUpdate(() => taskPath, backendTaskUpdateDeps(session))`, `createResidual(...)` with `sync(snapshot.status.conflicted)` whenever the snapshot changes in merge state (not while updating), `createPrStanding(...)`; `onBeforeUnmount` → `updater.dispose()`, `pr.stop()`. `canFinish` = merge state and `status.conflicted.length === 0`. `catchUp()` forwards to the state's.
- [ ] **Step 4: Run** those tests, `src/__tests__/appMap.test.ts`, and `pnpm exec vue-tsc --noEmit` (every dictionary has every key) — PASS.
- [ ] **Step 5: Commit** `feat(integration): Integration mode, its steps and the residual view`.

---

### Task 14: Mount the mode in the workspace

**Files:**
- Modify: `src/workspace/WorkspaceBody.vue`, `src/locales/workspace/*.ts` (`modeIntegration`: "Integration")
- Test: `src/workspace/__tests__/WorkspaceIntegrationMode.test.ts` (jsdom; built like `WorkspaceFilesMode.test.ts`, with an `IntegrationMode` stub)

**Interfaces:**
- Consumes: `IntegrationMode` (Task 13), `agentStateOf` (Task 6), `TaskMode` (Task 4).
- Changes in `WorkspaceBody.vue`:
  - `MODES` (line 153) `["session", "files", "integration"]`; the radio label (line 1117) from a map `{ session: "modeSession", files: "modeFiles", integration: "modeIntegration" }`.
  - `const IntegrationMode = defineAsyncComponent(() => import("./IntegrationMode.vue"))` beside `FilesMode` (line 86); `integrationSeen` / `integrationPaths` / `integrationModes` handle map mirroring `filesSeen` / `filesPaths` / `filesModes` (lines 172-262), pruned with them when a task leaves the list.
  - Mount (after the `FilesMode` loop, line ~1172): `:task-path`, `:repo-path="taskRepoOf(path)"`, `:branch`, `:shown="path === selectedPath && selectedMode === 'integration'"`, `:watcher="repoWatcher"`, `:agent-state="agentStateOf(tabsOf(path))"`, `@show-files="setMode(path, 'files')"`, `@open-in-editor="(f) => void openInTaskEditor(path, f)"`.
  - Terminal not on screen outside Session: `sessions.setShownScope(mode === "session" ? path : null)` (line 488) and `wholeTask` (line 439) `selectedMode.value !== "session"`.
  - `repoWatcher.healthy` catch-up (line 509): also `integrationModes.get(selectedPath)?.catchUp()` when Integration is shown.

- [ ] **Step 1: Write the failing tests:** `three radios, Integration third`; `Ctrl+Cmd+3 switches to Integration; arrows wrap across three`; `mounts one IntegrationMode per task on first use and keeps it`; `watcher follows the task folder in Integration`; `terminals hidden and no tab shown as read in Integration` (`setShownScope(null)`); `permission cards show for any tab of the task in Integration`; `agent state passed: working / unknown / null` from the task's tabs; `show-files switches the task to Files`; `a task leaving the list unmounts its IntegrationMode`; `Cmd+W in Integration closes nothing`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/WorkspaceIntegrationMode.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run src/workspace` and `pnpm exec vue-tsc --noEmit` — PASS. Then `pnpm build && node perf/bundle-check.mjs`: record main and total; if main exceeds 1,021 KB or total 5,116 KB, **stop and report the measured figures** (bytes of the main chunk too), do not touch the budgets.
- [ ] **Step 5: Commit** `feat(integration): Integration in the mode bar, mounted per task`.

---

### Task 15: Controller checks (not dispatched)

- Full `pnpm vitest run` twice; `pnpm exec vue-tsc --noEmit`; `cargo test --lib` and `cargo clippy --lib -- -D warnings` in `src-tauri`; `pnpm test:parity`; `pnpm build && node perf/bundle-check.mjs` (report main / total, main in bytes).
- QA in `dev:web` on the QA repository (`devlint/gitwant-git-tests`), per the spec's Testing section: a task behind its target with no conflict; with conflicts the engine resolves; with a conflict needing a decision (decide, Finish; a second run: Abort); a reload during a residual; a terminal `git merge` while Integration is shown; an agent working (refusal) and a shell with an agent `unknown` (Update anyway); uncommitted changes (Open Files); offline fetch; a PR with CI running, then green.

---

### Task 16: Docs — ROADMAP tenth slice, CHANGELOG Unreleased

**Files:** Modify `ROADMAP.md` (after the ninth slice block at line ~202; the "Three modes" line at 216 notes Integration's first slice; the first slice's "Files and Integration modes" leftover at 131), `CHANGELOG.md` (`[Unreleased]` › Added, the workspace preview entry).

- [ ] **Step 1:** ROADMAP: **Tenth slice — Integration mode, first slice (2026-12-xx, not published)**: what shipped (the mode and chord, step 1 end to end, PR / CI read-only), the spec path, the bundle figures measured in Task 14/15, **Left for later slices** (push / PR create / merge from the mode, post-merge steps, the feed entry for an update, choosing another target, drafts and closed PRs told apart, non-GitHub forges, undo / redo / memory / automations / report in the workspace editor, sharing the PR poll with the merged-PR hint), **Manual QA owed** (Tauri packaged macOS: a real update with a residual, Finish / Abort, a reload mid-residual, the Time Machine entry; Windows and Linux: `Ctrl+Shift+3`, paths).
- [ ] **Step 2:** CHANGELOG `[Unreleased]`: one bullet under the workspace preview entry, user-facing, no internals.
- [ ] **Step 3: Commit** `docs: v4 Integration mode — ROADMAP tenth slice, CHANGELOG Unreleased`.

---

## Self-review against the spec

- Goals 1–5: mode + chords (Tasks 4, 14); standing and prediction (Tasks 1–3, 5, 8); update end to end with snapshot, engine, residual, Finish / Abort (Tasks 9–11, 13); state read from git, reload and outside merges (Tasks 8, 11 `merge in progress found on load`); PR / CI read-only, GitHub only (Task 12).
- Anti-goals: never auto-abort / never continue past a residual (Task 10 relies on `useApplyFromPreview`'s own rules, Task 11 continues only on Finish); target and main checkout untouched (everything runs with the task's path; own-target refusal, Task 5); no merge under a working agent (Task 6); main chunk growth measured, `MergeEditor` lazy (Tasks 13, 14).
- Controller decisions at the plan checkpoint (2026-12-07): MergeEditor's "apply memory to whole file" button is wired (one existing call) rather than left dead; untracked files do not make the worktree dirty; a failed fetch stops the update (no "merge the last fetched state" offer); a draft PR shows as open (`gh pr list --state open` lists drafts), told apart in a later slice; the PR poll is not shared with the merged-PR hint.
- Decisions (my call) all pinned: remote-tracking ref after a fetch, local for a stack parent (Task 5); refusal set (Task 6); one apply snapshot of kind `resolution`, none added (Task 10); `ghBranchPr` unchanged (Task 12); live CI cadence wins while a check runs (Task 12).
- Type consistency: `TaskMode`, `AgentState`, `MergePlan`, `RefStanding`, `IntegrationSnapshot`, `UpdateResult`, `PrStanding` are defined once and consumed by name.
