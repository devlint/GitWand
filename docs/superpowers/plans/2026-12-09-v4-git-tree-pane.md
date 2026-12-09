# v4 Git Tree in a split pane — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only Git Tree (v3's `CommitGraph`) in a resizable pane to the right of the selected task, toggled from the rail's upper group and the palette, fed by one `useGitRepo` instance on the task's worktree.

> Note (2026-12-09): the `useGitRepo` options changed during the slice to fit the main-chunk budget. The shipped API is `useGitRepo({ confirm?, readOnly? })`: no `ignoreScope`, `forcePushProbe`, `initialBranchFilter` or `openRepo(path, { fetch })` (the test bullets and snippets below that name them describe the first draft); the pane sets `logBranchFilter = "current"` itself before any load, and `clearSelectedCommit` lives in `src/workspace/useTreePaneRepo.ts`.

**Architecture:** Four optional, inert-by-default additions to v3 code (`useGitRepo` options, `CommitGraph.readOnly`); new workspace modules for the per-task open state, the pane width, the pane's repository instance and the pane component; wiring in `WorkspaceBody.vue` (grid, refresh triggers) and the rail/palette.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (node default, jsdom opt-in), Tauri 2 backend via `utils/backend.ts`.

**Spec:** `docs/superpowers/specs/2026-12-08-v4-git-tree-pane-design.md`

All paths below are relative to `apps/desktop/` unless they start with `docs/`, `ROADMAP.md` or `CHANGELOG.md`.

## Global Constraints

- v3 unchanged: every change to `useGitRepo`, `CommitGraph` and other shared code is optional and inert when unused.
- Read-only: nothing in the pane writes — no network fetch on open, no monorepo scope applied or cleared, no force-push probe, no `gitwand:fpp:*` write, no checkout/reset/tag/stash/etc.
- Graph shows the whole repository, `logBranchFilter = "current"` by default in the pane; "all" available.
- A commit click opens `CommitDiffViewer` (all its files) in place of the graph, one click, ✕ back to the graph at the same scroll position.
- Pane width: default 45 % of the centre, pane min 360 px, task side min 360 px; below the sum the pane takes what is left over the task's minimum; one width for every task, stored in `localStorage` key `gitwand-tree-pane-width`.
- Open/closed per task, in memory only (like `useTaskMode`), forgotten for tasks that leave the list.
- At most one live `useGitRepo` instance for the pane, for the selected task; only the visible pane refreshes.
- Refresh triggers: workspace watcher `refs`/`head` events, output in the selected task's terminal (`sessions.setMutationHandler`, debounced), window focus. Not plain file changes. `watchedFolderFor` unchanged.
- `CommitGraph`, `CommitDiffViewer`, `CombinedDiffView` loaded lazily by the pane (`defineAsyncComponent`); main chunk ≤ 1021 KB; total budget 5239 KB — an excess is reported to the maintainer, `perf/bundle-check.mjs` is not edited.
- Strings through `tw()` with keys in all five `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`; never imported from main-chunk code.
- New files declared in `map/domains.mjs` (`shell` domain; a `.vue` also gets its FATES entry); `appMap.test.ts` passes.
- No pill radius (`--radius-sm/md/lg` only); tokens only.
- Tests: pure modules unit-tested; components mounted with `createApp`/`h` and an `afterEach` teardown (`@vue/test-utils` is not installed); `useGitRepo` tests mock `utils/backend` as the existing `composables/__tests__/useGitRepo-*.test.ts` do.
- `git commit` inside a worktree runs outside the sandbox (index.lock).

## Review Focus

1. Switching tasks with the pane open: the pane re-points to the new task; a late log/diff answer for the previous task never shows in the new one → test in Task 5.
2. A narrow window (centre < 720 px): the task keeps 360 px, the pane takes the rest, never a negative width; a stored width larger than the centre is clamped → test in Task 3.
3. Opening the pane spawns no network fetch and applies no classic monorepo scope even when one is set → test in Task 1.
4. An agent's commit in a linked worktree (only `.git/worktrees/<name>/HEAD` moves) reaches the pane through terminal output; output in another task's terminal does not refresh it → test in Task 6.
5. Archiving or removing the task whose pane is open: the open state is forgotten and the instance disposed; no pane shows for the next selected task unless it was open → test in Task 6.

---

### Task 1: `useGitRepo` options for a read-only pane

**Files:**
- Modify: `src/composables/useGitRepo.ts` (`useGitRepo(opts)`, `openRepo`, the scope reads at ~152–200 and ~381, the force-push probe at ~205–260)
- Test: `src/composables/__tests__/useGitRepo-pane-options.test.ts`

**Interfaces:**
- Produces:
```ts
export interface GitRepoOptions {
  confirm?: ConfirmFn;            // existing
  /** Beside a workspace task: no fetch on open, no classic monorepo scope, no force-push probe. Default false. */
  readOnly?: boolean;
}
// openRepo is unchanged; the pane sets logBranchFilter = "current" itself before any load.
```

- [ ] **Step 1: Write the failing tests** (backend mocked as in `useGitRepo-operation-action.test.ts`)
  - `openRepo(path, { fetch: false }) never calls the fetch command` (and `openRepo(path)` still does).
  - `ignoreScope: a set classic scope is not passed as pathspec to status or log` (set `useWorkspaceScope().activeScope` to `"pkg/a"`; assert the status/log mocks receive `undefined` for the pathspec) and `changing the classic scope does not reload the pane's log`.
  - `forcePushProbe: false writes no gitwand:fpp key and spawns no probe` (after a status load with an ahead/behind branch).
  - `initialBranchFilter "current": the first log load asks for the current branch only`.
  - `defaults are v3's`: no options → fetch on open, scope applied, probe on, filter "all".
- [ ] **Step 2: Run** `pnpm vitest run src/composables/__tests__/useGitRepo-pane-options.test.ts` → FAIL.
- [ ] **Step 3: Implement** the options; each branch guarded so the default path is byte-for-byte v3's behaviour.
- [ ] **Step 4: Run** the new file and `pnpm vitest run src/composables/__tests__/useGitRepo-` → PASS.
- [ ] **Step 5: Commit** — `feat(git-repo): optional read-only options for a workspace pane`

### Task 2: `CommitGraph` read-only

**Files:**
- Modify: `src/components/CommitGraph.vue` (props; context-menu openers at ~1829/1902/2016/2056; `onRowDblClick`/`onBranchDblClick` ~319–336; scope chips ~1610/1625; WIP inline action buttons; any inline action button that emits a writing event)
- Test: `src/components/__tests__/CommitGraph.readOnly.test.ts` (jsdom; follow the mounting of `CommitGraph.multiSelect.test.ts`)

**Interfaces:**
- Produces: prop `readOnly?: boolean` (default `false`).

- [ ] **Step 1: Write the failing tests**
  - `readOnly: right-click on a row, a branch ref, a tag and a stash opens no context menu`.
  - `readOnly: double-click on a row and on a branch ref emits no checkout-branch`.
  - `readOnly: no scope chip even with a classic scope set`.
  - `readOnly: no WIP inline actions (stash, quick stash, discard)`.
  - `readOnly: click still emits select-commit; modifier-click multi-selection still emits open-combined`.
  - `without readOnly: right-click opens the menu and double-click emits checkout-branch` (v3 guard).
- [ ] **Step 2: Run** `pnpm vitest run src/components/__tests__/CommitGraph.readOnly.test.ts` → FAIL.
- [ ] **Step 3: Implement**: guard each opener/handler on `readOnly`; `v-if="!readOnly"` on chips and WIP actions. Do not restructure the component.
- [ ] **Step 4: Run** the new file and `pnpm vitest run src/components/__tests__/CommitGraph` → PASS.
- [ ] **Step 5: Commit** — `feat(commit-graph): optional read-only mode`

### Task 3: Pane state — open per task, width

**Files:**
- Create: `src/workspace/useTreePane.ts`, `src/workspace/useTreePaneWidth.ts`
- Modify: `map/domains.mjs` (both files, `shell`; their tests in `unit`)
- Test: `src/workspace/__tests__/useTreePane.test.ts`, `src/workspace/__tests__/useTreePaneWidth.test.ts`

**Interfaces:**
- Produces:
```ts
// useTreePane.ts — module-level reactive Map, like useTaskMode.ts
export function isTreeOpen(path: string): boolean;
export function setTreeOpen(path: string, open: boolean): void;
export function toggleTree(path: string): boolean;          // returns the new state
export function forgetTreePanesExcept(paths: readonly string[]): void;
export function __resetTreePanesForTests(): void;

// useTreePaneWidth.ts — pattern of useFilesModeWidth.ts
export const TREE_WIDTH_KEY = "gitwand-tree-pane-width";
export const TREE_PANE_MIN = 360;
export const TREE_TASK_MIN = 360;
export const TREE_DEFAULT_RATIO = 0.45;
/** Pure. stored: px or null (nothing stored). Never negative. */
export function treePaneWidth(stored: number | null, centre: number): number;
export function useTreePaneWidth(): {
  stored: Readonly<Ref<number | null>>;
  widthFor(centre: number): number;
  set(px: number): void;               // stores (rounded) on change end
  onSeparatorKey(e: KeyboardEvent, centre: number): void; // ArrowLeft widens, ArrowRight narrows, 16 px steps
};
```

- [ ] **Step 1: Write the failing tests**
  - `useTreePane`: `closed by default`; `per task` (open A, B stays closed); `toggle returns the new state`; `forget drops tasks not listed`.
  - `treePaneWidth`: `null → 45 % of the centre` (`treePaneWidth(null, 1600) === 720`); `below the pane minimum → 360` (`treePaneWidth(200, 1600) === 360`); `keeps 360 for the task` (`treePaneWidth(1500, 1600) === 1240`); `narrow centre: the task keeps 360, the pane the rest` (`treePaneWidth(null, 600) === 240`); `never negative` (`treePaneWidth(500, 300) === 0`); `garbage stored → default` (via `useTreePaneWidth` with `localStorage` holding `"abc"`).
  - Separator keys: `ArrowLeft widens by 16, ArrowRight narrows by 16, clamped`.
- [ ] **Step 2: Run** both files → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files and `pnpm vitest run src/__tests__/appMap.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(workspace): the Git Tree pane's state and width`

### Task 4: Rail upper group and palette entry

**Files:**
- Modify: `src/workspace/toolRail.ts`, `src/workspace/ToolRail.vue`, `src/workspace/workspacePalette.ts`, the five `locales/workspace/*.ts`
- Test: `src/workspace/__tests__/toolRailActions.test.ts`, `src/workspace/__tests__/toolRailComponent.test.ts`, `src/workspace/__tests__/workspacePalette.test.ts`

**Interfaces:**
- Consumes: slice 12's `RailState`, `visibleRailActions`, `ToolIconName` (`tree` exists).
- Produces:
```ts
export type RailView = "tree";
export const RAIL_VIEWS: readonly RailView[] = ["tree"];
export const RAIL_VIEW_ICON: Record<RailView, ToolIconName> = { tree: "tree" };
// ToolRail.vue: new prop `pressed: Partial<Record<RailView, boolean>>`, new emit `view: [RailView]`.
// WsPaletteId gains "view:tree"; workspacePaletteActions lists it first among the rail entries (only with a task, not disabled).
```
- Strings: `rail.view.tree` (`"Git Tree"`, same word in every language as v3's dock label), `palette.view.tree` (`"Show / hide the Git Tree"` and translations).

- [ ] **Step 1: Write the failing tests**
  - `toolRailComponent`: `the upper group renders the Git Tree button above a separator`; `its aria-pressed follows pressed.tree`; `click emits view "tree"`; `disabled reason applies to it too (aria-disabled, no emit)`; `arrow keys move from the Git Tree button into the actions and back` (one tab stop).
  - `workspacePalette`: `view:tree listed first with icon tree when a task is selected`; `absent without a task`; `routeWorkspacePaletteAction("view:tree") calls the toggle`.
- [ ] **Step 2: Run** the three files → FAIL.
- [ ] **Step 3: Implement** (32 px `.btn--icon`, separator as a 1 px rule with `--color-border`, same keyboard model as slice 12).
- [ ] **Step 4: Run** the three files → PASS.
- [ ] **Step 5: Commit** — `feat(workspace): Git Tree button in the rail and the palette`

### Task 5: The pane — repository instance and component

**Files:**
- Create: `src/workspace/useTreePaneRepo.ts`, `src/workspace/GitTreePane.vue`
- Modify: `map/domains.mjs` (both, `shell`; `.vue` FATES entry), the five `locales/workspace/*.ts`
- Test: `src/workspace/__tests__/useTreePaneRepo.test.ts` (backend mocked), `src/workspace/__tests__/GitTreePane.test.ts` (jsdom)

**Interfaces:**
- Consumes: Task 1 options; Task 2 `readOnly`.
- Produces:
```ts
// useTreePaneRepo.ts
export function useTreePaneRepo(): {
  /** The live instance, or null when no pane is shown. */
  repo: Readonly<ShallowRef<ReturnType<typeof useGitRepo> | null>>;
  /** Point at a task's worktree (null: dispose). Creates the instance in its own effect scope with
   *  { readOnly: true }, sets logBranchFilter = "current" and opens the path
   *  (readOnly skips the fetch), then loads log, branches, stashes. */
  show(path: string | null): Promise<void>;
  /** Reload status, log (keeping depth), branches, stashes — no fetch. No-op when nothing is shown. */
  refresh(): Promise<void>;
};
// GitTreePane.vue
// props: { repo: ReturnType<typeof useGitRepo>; cwd: string }
// emits: { close: []; "open-files": [] }
```
- Strings: `tree.title` (`"Git Tree"`), `tree.close` (`"Close the Git Tree"`), `tree.backToGraph` (`"Back to the graph"`).

- [ ] **Step 1: Write the failing tests**
  - `useTreePaneRepo`: `show opens without fetch, filter current, scope ignored`; `show(B) after show(A) re-points: B's log shown, A's late log answer dropped` (resolve A's mocked log after B's); `show(null) disposes the instance` (its scope stopped, `repo` null); `refresh never fetches`.
  - `GitTreePane`: `renders the title and a close button that emits close`; `select-commit shows the diff viewer for that commit, ✕ returns to the graph`; `open-combined shows the combined diff, ✕ returns`; `change-view "changes" emits open-files`; `passes readOnly to CommitGraph`; `load-more calls loadMoreLog`; `set-log-branch-filter calls setLogBranchFilter`.
- [ ] **Step 2: Run** both files → FAIL.
- [ ] **Step 3: Implement.** `CommitGraph`, `CommitDiffViewer`, `CombinedDiffView` via `defineAsyncComponent`; keep the graph mounted (`v-show`) while a diff is shown so its scroll position survives; feed `CommitGraph` the props v3 passes from `useGitRepo` (`commits`, `selectedHash`, `currentBranch`, `branches`, `stashes`, `repoStats`, `hasMore`, `loadingMore`, `logBranchFilter`, `logAuthorFilter`, `cwd`) and list in the report which App-level props were left out.
- [ ] **Step 4: Run** both files and `pnpm vitest run src/__tests__/appMap.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(workspace): the Git Tree pane`

### Task 6: Wiring in the workspace

**Files:**
- Modify: `src/workspace/WorkspaceBody.vue` (grid, separator, mount of `GitTreePane` lazily, rail `pressed`/`view`, palette route, refresh triggers, forget on list change), `src/workspace/workspacePalette.ts` route if not done in Task 4
- Create: `src/workspace/treePaneRefresh.ts` (pure trigger rule) + `map/domains.mjs`
- Test: `src/workspace/__tests__/treePaneRefresh.test.ts`, `src/workspace/__tests__/WorkspaceTreePane.test.ts` (shell test, following `WorkspaceIntegrationMode.test.ts` and `workspaceShellMocks.ts`)

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces:
```ts
// treePaneRefresh.ts
export type TreePaneTrigger = { kind: "watcher" } | { kind: "output"; scope: string } | { kind: "focus" };
/** Pure: whether the shown pane reloads on this trigger. */
export function paneRefreshes(t: TreePaneTrigger, shownPath: string | null): boolean;
export const TREE_OUTPUT_DEBOUNCE_MS = 1500;
```

- [ ] **Step 1: Write the failing tests**
  - `treePaneRefresh`: `watcher refs/head → refreshes the shown pane`; `output in the shown task's terminal → refreshes`; `output in another task's terminal → no`; `focus → refreshes`; `nothing shown → never`.
  - `WorkspaceTreePane` (shell): `the rail's Git Tree button opens the pane for the selected task and presses the button`; `switching to a task whose pane is closed hides it and back shows it again`; `archiving the task whose pane is open forgets its state and disposes the instance`; `the WIP row's open-files switches the task to Files mode`; `the grid has the pane column only while a pane is open; the Requests panel stays inside the centre`.
- [ ] **Step 2: Run** both files → FAIL.
- [ ] **Step 3: Implement.** Grid `sidebar | resizer | centre | pane-resizer | pane | rail` only when open; the separator uses `useTreePaneWidth` (pointer drag + keys, `role="separator"`, `aria-orientation="vertical"`, `aria-valuenow`); the existing `setMutationHandler` callback also feeds the pane (debounced `TREE_OUTPUT_DEBOUNCE_MS`); the existing `refs`/`head` watcher callback and `onWindowFocus` also call `paneRepo.refresh()` through `paneRefreshes`; `forgetTreePanesExcept` where `forgetTaskModesExcept` is called; `paneRepo.show(open ? selectedPath : null)` on selection/open changes.
- [ ] **Step 4: Run** both files and `pnpm vitest run src/workspace` → PASS.
- [ ] **Step 5: Commit** — `feat(workspace): the Git Tree pane beside the task`

### Task 7: Checks, QA and roadmap

**Files:**
- Modify: `ROADMAP.md` (thirteenth slice: done, left, QA owed), `CHANGELOG.md` (`[Unreleased]`, one entry)

- [ ] **Step 1:** `pnpm exec vue-tsc --noEmit` → no error. `pnpm vitest run` (whole desktop suite, sandbox off) → all pass.
- [ ] **Step 2:** `pnpm build && node perf/bundle-check.mjs` → main ≤ 1021 KB, total ≤ 5239 KB. If either is over, stop and report the figures.
- [ ] **Step 3: `dev:web` QA** on `devlint/gitwant-git-tests`, light and dark: open/close from the rail and the palette; per-task state; resize by drag and keys, and a narrow window; a commit's diff and back at the same scroll; combined diff; WIP → Files; "current" by default and "all"; a commit made in a linked worktree's terminal appears; no context menu, no checkout on double-click; the network log shows no fetch on open; a classic monorepo scope set in classic does not filter the pane. Screenshots.
- [ ] **Step 4:** Update `ROADMAP.md` and `CHANGELOG.md`; commit — `docs: v4 Git Tree pane`.
