# Restore points per agent turn — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Time Machine snapshot each time an agent in a task starts a turn (and before GitWand launches an agent tab), and a pane beside the task that lists them by session and goes back to before any turn, with undo.

**Architecture:** The Rust snapshot engine (`git/snapshot.rs`) gains an `agent-turn` capture that dedupes against the worktree's latest turn and caps turns per worktree, plus a compare against the live state; `dev-server.mjs` ports both. In the workspace, a lazy turn detector listens to `onStatusChange` and captures; a third pane view (`restore`) lists, compares and restores through the existing `snapshot_restore`.

**Tech Stack:** Rust (Tauri 2), Vue 3 `<script setup>`, Vitest, Node dev-server, parity harness.

**Spec:** `docs/superpowers/specs/2026-12-10-v4-restore-points-design.md`

## Global Constraints

- Snapshot format, refs (`refs/gitwand/snapshots/`), restore and redo are v3.8's; Rust (`git/snapshot.rs`) and Node (`dev-server.mjs`) stay in step; `tests/parity/snapshot-list` keeps passing.
- New kind string: `agent-turn`. Turn cap: **50 latest per worktree**; age limit (Settings, 14 days default) applies to all kinds; the global `max_count` (200 default) no longer counts `agent-turn`.
- Turn start: from `yourTurn` or the tab's first status → always; from `idle`/`unknown` → only if that status lasted **≥ 2 s**; from `blocked` → never. No capture on replay. Pre-launch capture awaited at most **2 s**.
- Settings gate: `useSettings().settings.value.snapshotsEnabled` read by the new capture path; `useSnapshots` stays ungated.
- Restore refused while any agent tab of the task is `working` or `blocked` (checked on click and again on confirm).
- Compare contract: files sorted by path; commits newest first, at most **20** subjects plus a total count; commits = reachable from current HEAD and not from the snapshot's HEAD; branch change reported when `headRef` differs.
- Worktree key: the task's path; matched with `samePath` (`workspace/paths.ts`). Snapshots without `worktree` are not shown in the pane.
- Strings: workspace strings through `tw()` in the five `locales/workspace/*.ts`; snapshot labels in English (`Claude Code turn 3`, `Claude Code before the session`).
- New code lazy; `useTerminalSessions.ts` changes limited to the pre-spawn hook. Budgets raised to the measured figure in `perf/bundle-check.mjs` with a history line, and noted in ROADMAP.
- Every new command: `backend.ts` wrapper, `commandRegistry.ts` entry with its dev-server route, `lib.rs` registration, parity probe entry; every new file declared in `apps/desktop/map/domains.mjs` (`.vue` also in `FATES`).
- Tests use real temporary git repositories (AGENTS.md); no git mocks.
- Session identity (plan's call, refining the spec's `tabId`): a tab's local id is not stable across a reload, so a session is a generated `key` plus the PTY `ptySession` id (null for turn 0, before the spawn); grouping is by `key`.
- Rust: `cargo fmt` before committing. Commits without attribution lines.

## Review Focus

1. A reload while an agent session is reattached: its replayed statuses capture nothing, and its next real turn continues the same session group with the next number (no repeated "Before turn 2"). → Task 3 tests.
2. Two tabs of one worktree starting a turn at the same moment: captures run one after the other and the second is deduped when nothing changed in between. → Task 3 tests.
3. An agent starting to work between "Go back" and the confirmation's OK: the restore is refused at confirm, nothing changes. → Task 4 tests.
4. Time Machine disabled: no capture at all, launch not delayed, the pane shows the disabled state. → Tasks 3 and 4 tests.
5. A restore whose snapshot branch is checked out in another worktree (git refuses): the error line shows, the task is unchanged, no undo is offered. → Task 4 test.

---

### Task 1: Rust engine — turn capture, dedupe, kind-aware prune, compare

**Files:**
- Modify: `apps/desktop/src-tauri/src/git/snapshot.rs` (meta, create split, new fns, prune, tests)
- Modify: `apps/desktop/src-tauri/src/commands/snapshots.rs` (two new commands, prune param)
- Modify: `apps/desktop/src-tauri/src/lib.rs` (register commands; `*_parity` helpers)
- Modify: `apps/desktop/src-tauri/examples/parity_probe.rs` (`snapshot-capture-turn`, `snapshot-compare`)
- Modify: `apps/desktop/map/domains.mjs` (the two commands, Time Machine's domain)

**Interfaces — Produces:**
- `SnapshotMeta.session: Option<SnapshotSession>` (`#[serde(default, skip_serializing_if = "Option::is_none")]`), camelCase on the wire:
  `SnapshotSession { key: String, pty_session: Option<i64>, agent: String, started_at_ms: u64, turn: u32 }`
- `#[tauri::command] snapshot_capture_turn(cwd: String, worktree: SnapshotWorktree, session: SnapshotSession, label: String) -> Result<Option<TurnCapture>, String>` with `TurnCapture { meta: SnapshotMeta, reused: bool }` (camelCase). `None` on a repo without HEAD.
- `#[tauri::command] snapshot_compare(cwd: String, id: String) -> Result<SnapshotCompare, String>` with
  `SnapshotCompare { files: Vec<String>, file_count: usize, commits: Vec<CompareCommit>, commit_count: usize, branch_change: Option<BranchChange> }`, `CompareCommit { sha: String, subject: String }`, `BranchChange { from: Option<String>, to: Option<String> }` (`from` = current branch, `to` = snapshot's `headRef`; `None` = detached).
- `snapshot_prune(cwd, max_age_days: u32, max_count: usize, max_turns_per_worktree: Option<usize>)` — default 50.

- [ ] **Step 1: Write the failing Rust tests** in `snapshot.rs`'s `mod tests` (real temp repos, existing `TempRepo` helper):
  - `capture_turn_writes_session_and_worktree`: capture once → list contains one `agent-turn` with `session.turn == 1`, `worktree.path == repo path`, label as given.
  - `capture_turn_reuses_when_nothing_changed`: capture twice with no change → second returns `reused: true`, same `id`, list length 1.
  - `capture_turn_new_on_any_change`: after (a) an edit to a tracked file, (b) a new untracked file, (c) `git add` only (index), (d) a commit (HEAD) → each capture returns `reused: false`.
  - `capture_turn_dedupes_per_worktree_only`: a linked worktree's latest turn does not dedupe the main checkout's capture.
  - `prune_caps_turns_per_worktree`: 55 turn captures (each after a change) → after capture, 50 `agent-turn` remain for that worktree; a `discard` snapshot is still there.
  - `prune_global_cap_ignores_turns`: `max_count = 1` with 3 turns + 2 discards → 1 discard and 3 turns remain.
  - `compare_lists_files_commits_and_branch`: snapshot, then edit `b.txt`, add `a.txt`, commit twice, switch to a new branch → `files == ["a.txt","b.txt"]` (sorted), `commit_count == 2`, `commits[0]` is the newest, `branch_change == Some({from: Some(new), to: Some(old)})`.
  - `compare_caps_commits_at_20`: 25 commits after the snapshot → `commits.len() == 20`, `commit_count == 25`.

- [ ] **Step 2: Run them to see them fail**
  Run: `cd apps/desktop/src-tauri && cargo test --lib git::snapshot`
  Expected: compile errors / failures on the new names.

- [ ] **Step 3: Implement**
  - Split `create_snapshot_full` so the worktree tree and the `index-info` blob are computed first (`hash-object -w` as today); `capture_agent_turn_inner(cwd, worktree, session, label)` compares them and HEAD with the latest `agent-turn` whose `worktree.path` matches (string compare after trimming a trailing separator), reading `<commit>^{tree}` and `<commit>^2:index-info`; equal → return it with `reused: true`, writing nothing; else write the commit/ref as `create_snapshot_full` does (kind `agent-turn`, `worktree` and `session` set), then delete that worktree's `agent-turn` refs beyond the 50 newest.
  - `prune_snapshots_inner(cwd, max_age_days, max_count, max_turns_per_worktree)`: `max_count` indexes only non-`agent-turn` snapshots; `agent-turn` capped per `worktree.path`; age applies to all; the degenerate-retention refusal also covers `max_turns_per_worktree == 0`.
  - `compare_snapshot_inner(cwd, id)`: live tree via the same scratch-index `add -A` + `write-tree`; `diff --name-only -z <snapTree> <liveTree>`; `rev-list --count HEAD ^<head_sha>` and `log -20 --format=%H%x1f%s HEAD ^<head_sha>`; branch from `symbolic-ref --quiet --short HEAD`.
  - Commands take `repo_lock::write` (capture) / `repo_lock::read` (compare) on `cwd`, like the existing ones.

- [ ] **Step 4: Run the Rust tests**
  Run: `cd apps/desktop/src-tauri && cargo fmt && cargo test --lib git::snapshot && cargo clippy --lib -- -D warnings`
  Expected: all pass, no warnings.

- [ ] **Step 5: Commit** — `feat(v4): restore points, agent-turn capture and compare in the snapshot engine`

### Task 2: Node port, routes, parity, frontend wrappers

**Files:**
- Modify: `apps/desktop/dev-server.mjs` (port of Task 1's three behaviours; routes `POST /api/snapshot-capture-turn` `{cwd, worktree, session, label}`, `GET /api/snapshot-compare?cwd=&id=`; `/api/snapshot-prune` accepts `maxTurnsPerWorktree`)
- Modify: `apps/desktop/src/utils/backend.ts` (`SnapshotMeta.kind` union gains `"agent-turn"`; `session?: SnapshotSession`; wrappers `snapshotCaptureTurn`, `snapshotCompare`; types `SnapshotSession`, `TurnCapture`, `SnapshotCompare`)
- Modify: `apps/desktop/src/utils/commandRegistry.ts`
- Modify: `apps/desktop/tests/parity/snapshot-list.test.mjs` (a turn snapshot listed identically) ; Create: `apps/desktop/tests/parity/snapshot-compare.test.mjs`

**Interfaces — Consumes:** Task 1's commands and wire shapes, verbatim.
**Produces:**
- `snapshotCaptureTurn(cwd: string, worktree: { path: string; branch: string | null; name: string }, session: SnapshotSession, label: string): Promise<TurnCapture | null>`
- `snapshotCompare(cwd: string, id: string): Promise<SnapshotCompare>`
- `SnapshotSession = { key: string; ptySession: number | null; agent: string; startedAtMs: number; turn: number }`

- [ ] **Step 1: Write the failing parity tests**: `snapshot-list` — a turn captured through the Rust probe lists identically on both sides (session and worktree included); `snapshot-compare` — after the probe's snapshot then edits and two commits, `files`, `fileCount`, `commits` (sha, subject), `commitCount`, `branchChange` are identical on both sides. A Node-only unit test (in the dev-server test file the repo already uses for snapshot routes, or a new `src/__tests__/snapshotTurn.devserver.test.ts`) for capture-turn dedupe and the per-worktree prune through the HTTP route.
- [ ] **Step 2: Run, expect failure**: `cd apps/desktop && pnpm test:parity -- snapshot` (outside the sandbox: it binds ports) and the Node test.
- [ ] **Step 3: Implement** the Node port mirroring Task 1 exactly (same comparison inputs, same ordering, same cap), the wrappers and the registry entries.
- [ ] **Step 4: Run** the parity tests, the Node test, `pnpm test src/utils` (registry test) and `pnpm vue-tsc --noEmit` (needs `packages/core/dist`). Expected: green.
- [ ] **Step 5: Commit** — `feat(v4): restore points, dev-server port and parity`

### Task 3: Turn detector and pre-launch capture

**Files:**
- Create: `apps/desktop/src/workspace/turnCapture.ts` (pure rule + `createTurnCapture`)
- Create: `apps/desktop/src/workspace/__tests__/turnCapture.test.ts`
- Modify: `apps/desktop/src/composables/useTerminalSessions.ts` (pre-spawn hook only)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` (create/stop the capture, lazily imported like `createAgentSend`)
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces — Consumes:** `snapshotCaptureTurn` (Task 2); `onStatusChange` / `StatusChange` (`useAgentStatus.ts`, has `scope`, `tab`, `prev`, `replay`); `TerminalTab.agentSeen`, `.sessionId`, `.type`.
**Produces:**
- `isTurnStart(prev: { status: AgentStatus; since: number; first: boolean }, next: AgentStatus, now: number): boolean`
- `setBeforeAgentSpawn(hook: ((scope: string, cwd: string, tab: TerminalTab) => Promise<void>) | null): void` in `useTerminalSessions.ts`; `openTab` awaits it for agent tab types only (not `shell`/`setup`), racing a 2 s timer, before `spawnInto`.
- `createTurnCapture(deps: { enabled: () => boolean; worktreeOf: (scope: string) => { path: string; branch: string | null; name: string } | null; capture?: typeof snapshotCaptureTurn; now?: () => number }): { onCaptured(cb: (worktreePath: string) => void): () => void; whenIdle(): Promise<void>; stop(): void }`
- Agent display names for labels from the existing agent label map (the one the task sidebar uses).

- [ ] **Step 1: Write the failing tests** (`turnCapture.test.ts`, fake `capture` recording calls; `vi.useFakeTimers`):
  - `isTurnStart`: `yourTurn→working` true; first status `unknown→working` true; `idle` held 1999 ms → false, 2000 ms → true; `unknown` (not first) held 3 s → true; `blocked→working` false; `working→working` false.
  - Status changes with `replay: true` capture nothing.
  - A tab with `agentSeen === null` (plain shell) captures nothing.
  - Three turns of one tab → turns 1, 2, 3 with one `session.key`, `ptySession` = the tab's `sessionId`.
  - Pre-spawn hook: turn 0 (`ptySession: null`), then the first turn is 1 with the same key; a hook capture slower than 2 s does not delay `openTab` past 2 s and leaves no turn 0 count (next turn still 1).
  - Two tabs of the same worktree changing to `working` in the same tick → captures run one at a time (second starts after the first resolves).
  - A reattached tab (new `TerminalTab` object, same `sessionId`, same agent) after `stop()` + a new `createTurnCapture` whose listing (`deps` list fn or capture history) holds that session's turn 2 → the next turn is 3 with the same key. (Seed from the worktree's latest `agent-turn` whose `session.ptySession` and `session.agent` match; else a new key.)
  - `enabled() === false` → no capture, and the pre-spawn hook returns at once.
  - `reused: true` results do not advance the turn counter.
- [ ] **Step 2: Run, expect failure**: `cd apps/desktop && pnpm vitest run src/workspace/__tests__/turnCapture.test.ts`
- [ ] **Step 3: Implement.** Per-tab state in a `WeakMap<TerminalTab, …>` (last status, since, first, key, startedAtMs, turn); per-worktree promise chain for serialisation; `onCaptured` fires with the worktree path after a non-reused capture. `WorkspaceBody` passes `enabled: () => settings.value.snapshotsEnabled` and `worktreeOf` from its task list (name = task label, branch = task branch). Label: `` `${agentName} turn ${n}` `` / `` `${agentName} before the session` ``.
- [ ] **Step 4: Run** the new tests, `pnpm vitest run src/composables` (terminal sessions unchanged) and `pnpm vue-tsc --noEmit`. Expected: green.
- [ ] **Step 5: Commit** — `feat(v4): restore points, capture at each agent turn`

### Task 4: The restore pane

**Files:**
- Create: `apps/desktop/src/workspace/restorePoints.ts` (pure grouping), `apps/desktop/src/workspace/useRestorePoints.ts`, `apps/desktop/src/workspace/RestorePane.vue`
- Create: tests `apps/desktop/src/workspace/__tests__/restorePoints.test.ts`, `useRestorePoints.test.ts`, `RestorePane.test.ts`
- Modify: `workspace/toolRail.ts` (`RailView` + `"restore"`, icon), `workspace/usePaneView.ts` (`PaneView` + `"restore"`), `components/icons/toolIcons.ts` (a `restore` icon: counter-clockwise arrow around a clock, 16-unit like its neighbours), `workspace/WorkspaceBody.vue` (mount lazily like `PrPane`, `railPressed.restore`), `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `map/domains.mjs` (+ `FATES` for the `.vue`)

**Interfaces — Consumes:** `snapshotList`, `snapshotCompare`, `snapshotRestore` (backend.ts); `createTurnCapture().onCaptured` (Task 3); `samePath`; the task's agent tabs (to refuse); `useConfirmDialog` as `TaskCommitPanel` uses it.
**Produces:**
- `groupRestorePoints(list: SnapshotMeta[], worktreePath: string): RestoreSession[]` with `RestoreSession { key: string; agent: string; startedAtMs: number; points: SnapshotMeta[] }` — only `agent-turn` of that worktree (`samePath`), sessions newest first by their newest point, points newest first.
- `useRestorePoints(opts: { cwd: () => string | null; busyReason: () => string | null }): { sessions; loading; error; compareOf(id): Ref<SnapshotCompare | null>; goBack(id): Promise<"restored" | "refused" | "cancelled" | "failed">; undo(): Promise<void>; undoTarget; refresh() }`

- [ ] **Step 1: Write the failing tests**:
  - Grouping: two sessions interleaved, another worktree's turns and a `discard` excluded, Windows-style path with a trailing separator matched, order as above.
  - `useRestorePoints` (real temp repo through the dev-server-free path is not possible in Vitest: inject the backend functions as deps with fakes here; the real git behaviour is covered by Tasks 1–2): `goBack` refused when `busyReason()` is non-null at click; refused when it becomes non-null before confirm (Review Focus 3); confirm cancelled → `"cancelled"`, no restore call; success → `undoTarget` = the returned `pre-restore`, `undo()` restores it and clears it; restore throws → `"failed"`, error set, `undoTarget` unchanged (Review Focus 5).
  - `RestorePane`: rows "Before turn N" / "Before the session"; summary "undoes F files, C commits" from `compareOf`; disabled "Go back" with the busy reason as tooltip; the disabled-setting state (Review Focus 4) and the empty state; the confirmation lists files, commit subjects (≤ 20, "and N more"), and the branch line when `branchChange` is set.
- [ ] **Step 2: Run, expect failure**: `pnpm vitest run src/workspace/__tests__/restorePoints.test.ts src/workspace/__tests__/useRestorePoints.test.ts src/workspace/__tests__/RestorePane.test.ts`
- [ ] **Step 3: Implement.** Busy reason = any tab of the task with `status` `working` or `blocked` (`tw("restore.agentWorking")`). Refresh on: pane shown, `onCaptured` for its worktree, after restore/undo, window focus (as the other panes). Compares read lazily for rows rendered, cached by id until the next refresh. After a restore: line `tw("restore.done", n)` with Undo; the undo also at the list's bottom until the next restore. Strings in all five dictionaries.
- [ ] **Step 4: Run** the tests, `pnpm vitest run src/workspace`, `pnpm vue-tsc --noEmit`, `pnpm build`, `node perf/bundle-check.mjs`. If over budget: raise `total_max_kb` (and `main` if it moved) to the measured figure with a dated history line.
- [ ] **Step 5: Commit** — `feat(v4): restore points pane beside the task`

### Task 5: Docs

**Files:** `ROADMAP.md` (a "Seventeenth slice — restore points" block under v4.0 in the style of the sixteenth: what it does, decisions with "maintainer" vs "my call", bundle figures, left for later — hook-exact capture, per-session undo with two agents, restore as a new worktree from the pane, the classic interface; mark "restore points before and after a session" and the instruments' "restore points" as done), `CHANGELOG.md` (`[Unreleased]`, Added).

- [ ] **Step 1:** Write both entries from the spec and the measured bundle numbers.
- [ ] **Step 2:** `git diff --stat` shows only those two files.
- [ ] **Step 3: Commit** — `docs(v4): seventeenth slice, restore points`
