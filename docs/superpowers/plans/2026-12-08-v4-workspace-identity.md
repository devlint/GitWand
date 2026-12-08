# v4 Workspace Identity, Tool Rail and Palette Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The v4 workspace reads as GitWand (logo, violet, v3 shapes), shows an always-visible 44 px tool rail on the right whose six actions open the v3 windows on the selected task's worktree, and has the `⌘K` command palette with icons.

**Architecture:** Shared pieces first (an icon set used by the rail and the palette, the welcome illustration lifted out of `EmptyState`), then the workspace's identity restyle, then the rail, the host that mounts the six v3 windows and answers their events, the worktree-removal hand-off to the archive flow, the new-issue form with a workspace notice, and the palette with its shortcut. Everything new lives in the lazy workspace chunk except the icon key strings `App.vue` passes to its own palette.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), `@vue/test-utils`, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-08-v4-workspace-identity-design.md`

## Global Constraints

- Work on a branch `v4-workspace-identity` cut from `v4` (`git worktree add .worktrees/v4-workspace-identity -b v4-workspace-identity v4`, outside the sandbox); merged back `--no-ff` into `v4` at the end, by the maintainer's go.
- Commands run from `apps/desktop`: `pnpm vitest run <files>`, `pnpm exec vue-tsc --noEmit` (needs `pnpm --filter @gitwand/core build` once), `pnpm build && node perf/bundle-check.mjs`.
- Budgets: main **1021 KB** (no headroom), total assets **5217 KB**. Report measured figures; never edit `perf/bundle-check.mjs` without the maintainer's go.
- New workspace code under `src/workspace/` (lazy chunk). Never import `utils/workspaceStrings.ts` or `locales/workspace/*` from main-chunk code.
- Every user-visible string of the workspace in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, read through `tw()`; reuse v3 keys (`t()`) for the six action names where the v3 components already show them.
- Every new file declared in `map/domains.mjs` under the domain `shell` (where `HeaderLogo`, `EmptyState` and `SearchPalette` live); a new `.vue` also gets a `FATES` entry; `appMap.test.ts` must pass.
- Buttons: rounded squares only (`--radius-sm|md|lg`), never `--radius-pill` (`apps/desktop/src/CLAUDE.md`). Existing tokens only: no new colour, no new font.
- The classic interface renders and behaves as before. Shared v3 components gain optional props only; with the prop absent, nothing changes.
- The six windows always receive the selected task's worktree path (`task.path`), captured when the window opens.
- Commits: conventional prefix, no attribution lines. `git commit` runs outside the sandbox (the worktree's index is not writable inside it).

## Review Focus

1. The selected task changes while a v3 window is open → the window keeps acting on the worktree it was opened for (Task 5 test `keeps the cwd it opened with`).
2. A task whose worktree is gone or errored (`task.error !== null`) → the six actions are disabled with the reason in the tooltip (Task 4 test `disabled with a reason when the task has an error`).
3. `Ctrl+K` on Linux / Windows with a terminal focused → goes to the terminal, the palette stays closed; `⌘K` on macOS opens it even there (Task 8 test `ctrl+k stays in a focused terminal`).
4. The worktree manager asked to remove the main checkout or a worktree with no task → no archive, a reported refusal (Task 6 test `refuses to archive the main checkout`).
5. `⌘K` while a dialog (one of the six windows, a confirm) is open → the palette does not open over it (Task 8 test `not over a dialog`).

---

### Task 1: Tool icons and icons in the palette

**Files:**
- Create: `src/components/icons/toolIcons.ts`, `src/components/icons/ToolIcon.vue`
- Modify: `src/components/header/SearchPalette.vue` (render `action.icon` before the label), `src/App.vue` (`paletteActions`: an `icon` on each entry that has one in `TOOL_ICONS`)
- Test: `src/components/icons/__tests__/ToolIcon.test.ts`, `src/components/header/__tests__/SearchPaletteIcons.test.ts`
- Modify: `map/domains.mjs` (domain `shell`; `FATES` for `ToolIcon.vue`: `{ fate: "keep", reviewed: false }`)

**Interfaces:**
- Produces:
```ts
// toolIcons.ts — stroke paths in a 24×24 viewBox, stroke="currentColor", no fill.
export type ToolIconName =
  | "stash" | "tag" | "worktree" | "submodule" | "issue" | "release"
  | "tree" | "pr" | "dashboard" | "search"
  | "session" | "files" | "integration" | "new-task" | "folder" | "settings" | "back" | "theme";
export const TOOL_ICONS: Record<ToolIconName, readonly string[]>; // `d` attributes
```
- `ToolIcon.vue`: props `{ name: ToolIconName; size?: number }` (default 16), renders `<svg aria-hidden="true">` with one `<path>` per entry.
- `PaletteAction` gains `icon?: ToolIconName`.

- [ ] **Step 1: Write the failing tests**
  - `ToolIcon.test.ts`: `renders one path per entry of TOOL_ICONS[name]`; `is aria-hidden`; `every ToolIconName has at least one path` (iterate the keys).
  - `SearchPaletteIcons.test.ts` (jsdom): mount with `actions: [{ id: "a", label: "A", icon: "stash" }, { id: "b", label: "B" }]`, empty branches / commits → the row of `a` contains an `svg`, the row of `b` does not.
- [ ] **Step 2: Run them, expect FAIL** — `pnpm vitest run src/components/icons src/components/header/__tests__/SearchPaletteIcons.test.ts` (module not found).
- [ ] **Step 3: Implement.** Paths: take v3's own SVGs where they exist (stash, tags, worktrees, submodules, new issue, release notes from `AppHeader.vue`'s action bar; Git Tree, PRs, Dashboard from `AppDock`), Lucide-style 1.8 stroke for the rest. In `App.vue`, map existing palette ids to icons (`open-stash`→`stash`, `open-worktrees`→`worktree`, `new-issue`→`issue`, `view-graph`→`tree`, `view-dashboard`→`dashboard`, `open-settings`→`settings`, `toggle-theme`→`theme`); leave the others without.
- [ ] **Step 4: Run the tests, expect PASS**; also `pnpm vitest run src/components/header` (no regression).
- [ ] **Step 5: Commit** — `feat(palette): tool icons, shown before palette actions`

### Task 2: The welcome illustration as its own component

**Files:**
- Create: `src/components/GitWandIllustration.vue` (the `<svg class="logo-svg">` now inline in `EmptyState.vue`, with the `--logo-*` custom properties it needs)
- Modify: `src/components/EmptyState.vue` (render `<GitWandIllustration />` in `.empty-visual`)
- Test: `src/components/__tests__/GitWandIllustration.test.ts`
- Modify: `map/domains.mjs` (`shell`; `FATES`: `{ fate: "keep", reviewed: false }`)

**Interfaces:**
- Produces: `GitWandIllustration.vue`, props `{ width?: number }` (default 210; height keeps the 300×120 ratio), `aria-hidden="true"`.

- [ ] **Step 1: Write the failing test** — `renders the logo svg at the given width with the 300x120 viewBox`; `EmptyState still renders .logo-svg inside .empty-visual` (mount `EmptyState`, jsdom).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Move the SVG and its custom properties** (wherever `EmptyState` defines `--logo-accent|top|dark|mid|shadow|graph` for both themes) into the new component; no visual change in classic.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `refactor(empty-state): the welcome illustration as a component`

### Task 3: GitWand's identity in the workspace

**Files:**
- Create: `src/workspace/taskSubtitle.ts`
- Modify: `src/workspace/TaskSidebar.vue` (brand row with `HeaderLogo` above `.ws-sidebar__tools`; group names in v3's small uppercase muted label style), `src/workspace/TaskRow.vue` (v3 row height, radius, hover; selected row `--color-accent` tint), `src/workspace/WorkspaceBody.vue` (centre header: title + subtitle line; mode bar as a segmented control; `noRepo` state with `GitWandIllustration` above its button), `src/workspace/TaskLauncher.vue` (illustration above the empty text; shell button `btn--primary`, agents `btn--secondary` with their icons)
- Test: `src/workspace/__tests__/taskSubtitle.test.ts`, `src/workspace/__tests__/TaskSidebarBrand.test.ts`
- Strings: none new beyond what `taskSubtitle` joins (reuse existing agent and status labels); add any missing to the five workspace dictionaries.

**Interfaces:**
- Produces:
```ts
export interface SubtitleInput {
  repoName: string;
  summary: SessionSummary;            // from ./taskSummary
  mergedPr: number | null;            // the merged-PR hint shown on the row, if any
  agentName(a: AgentType): string;
  statusLabel(s: NonNullable<SessionSummary["status"]>): string;
  mergedLabel(n: number): string;
}
/** Parts joined with " · ": repo, agents (comma-joined), status, merged hint. Unknown parts are left out. */
export function taskSubtitle(i: SubtitleInput): string;
```

- [ ] **Step 1: Write the failing tests**
  - `taskSubtitle`: `repo only when nothing runs` → `"GitWand"`; `repo · agent · status` with `{ agents: ["claude"], status: "working" }` → `"GitWand · Claude Code · working"` (fake labellers); `two agents are comma-joined`; `merged hint last`; `no empty parts or doubled separators`.
  - `TaskSidebarBrand` (jsdom): the sidebar renders `HeaderLogo` before the tools.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `taskSubtitle`**, then the restyle. Mode bar: a track `background: var(--color-bg-secondary)`, segments `--radius-md`, `.ws-mode--current` filled `--color-accent` with `--color-accent-text`; keep `role="radiogroup"`, `role="radio"`, roving `tabindex` and `onModeKeydown` untouched. No hard-coded colours.
- [ ] **Step 4: Run** the new tests plus `pnpm vitest run src/workspace` (the existing row / sidebar / mode tests must still pass).
- [ ] **Step 5: Screenshots** before/after (light and dark) of sidebar, header, mode bar, launcher, no-repo state under `pnpm dev:web`; keep them for the final report.
- [ ] **Step 6: Commit** — `feat(workspace): GitWand's identity — brand, mode bar, subtitle, illustration`

### Task 4: The tool rail

**Files:**
- Create: `src/workspace/ToolRail.vue`, `src/workspace/toolRail.ts`
- Test: `src/workspace/__tests__/ToolRail.test.ts`, `src/workspace/__tests__/toolRail.test.ts`
- Strings: `rail.label`, `rail.noTask`, `rail.taskError`, `rail.palette` (five dictionaries)
- Modify: `map/domains.mjs` (`shell`; `FATES` `{ fate: "keep", reviewed: false }`)

**Interfaces:**
- Produces:
```ts
// toolRail.ts
export type RailAction = "stash" | "tags" | "worktrees" | "submodules" | "issue" | "release-notes";
export const RAIL_ACTIONS: readonly RailAction[] = ["stash", "tags", "worktrees", "submodules", "issue", "release-notes"];
export const RAIL_ICON: Record<RailAction, ToolIconName>;
export interface RailState { disabledReason: string | null; issueAvailable: boolean }
/** The actions shown: all six, minus "issue" when unavailable. */
export function visibleRailActions(s: RailState): RailAction[];
```
- `ToolRail.vue`: props `{ state: RailState; labelOf(a: RailAction): string }`, emits `run: [action: RailAction]`, `palette: []`. `role="toolbar"`, `aria-orientation="vertical"`, `aria-label=tw("rail.label")`; one tab stop, ArrowUp / ArrowDown / Home / End move focus; 44 px wide, buttons `btn btn--icon` (32 px); search button at the bottom (`margin-top: auto`); tooltip = name, or name + reason when disabled. The views group is not rendered (slices 2–3).

- [ ] **Step 1: Write the failing tests**
  - `toolRail.test.ts`: `order is stash, tags, worktrees, submodules, issue, release-notes`; `issue hidden when unavailable`.
  - `ToolRail.test.ts` (jsdom): `emits run with the action on click`; `disabled with a reason when the task has an error` (state `{ disabledReason: "…" }` → every action button `disabled`, tooltip contains the reason; search button still enabled); `arrow keys move focus, one tab stop`; `search button emits palette`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Submodules stays visible always (v3 shows its panel always; a presence check is not cheap).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `feat(workspace): the tool rail`

### Task 5: The v3 windows hosted by the workspace

**Files:**
- Create: `src/workspace/ToolWindows.vue`, `src/workspace/toolWindows.ts`
- Modify: `src/workspace/WorkspaceBody.vue` (mount `ToolRail` on the right of `.ws-centre`, inside a layout that leaves room for the slice-2 pane between them; mount `ToolWindows`; compute `RailState` from the selected task: `noTask` when none, `taskError` when `task.error !== null`)
- Modify: `src/components/TagsPanel.vue` (optional prop `hideCreate?: boolean`: hides both "create tag" buttons)
- Test: `src/workspace/__tests__/toolWindows.test.ts`, `src/components/__tests__/TagsPanelHideCreate.test.ts`
- Modify: `map/domains.mjs`

**Interfaces:**
- Consumes: `RailAction` (Task 4).
- Produces:
```ts
// toolWindows.ts — what is open, and on which folder (captured at open).
export interface OpenWindow { action: Exclude<RailAction, "issue">; cwd: string; repoPath: string }
export interface ToolWindowDeps {
  refreshTask(path: string): void;               // listing + Files data of that task
  selectTask(path: string, mode?: TaskMode, tabHint?: "setup"): void;
  openRepository(path: string): void;            // submodule opened as a repository
  loadBranches(repoPath: string): Promise<GitBranch[]>;
  submoduleUpdates(cwd: string): Promise<Record<string, number>>;
  afterCreated(e: WorktreeCreatedEvent): void;   // include-warnings notice, open flag, setup run (Task 6 wires it)
  // WorktreeCreatedEvent: the payload of WorktreeManager's `created` event ({ cwd, created, decision, open }); export its type from WorktreeManager.vue
}
export function createToolWindows(deps: ToolWindowDeps): {
  open: Readonly<Ref<OpenWindow | null>>;
  show(action: Exclude<RailAction, "issue">, task: Task): void;
  close(): void;
  handlers: {
    stashRefresh(): void; tagsRefresh(): void;
    worktreeOpenTab(path: string): void; worktreeMergeBack(path: string): void;
    worktreeOpenSetupLog(path: string): void; submoduleOpenTab(path: string): void;
    worktreeCreated(e: WorktreeCreatedEvent): void;
  };
};
```
- `ToolWindows.vue`: props `{ windows: ReturnType<typeof createToolWindows>; branches: GitBranch[]; updates: Record<string, number> }`; lazy-imports (`defineAsyncComponent`) `StashManager`, `TagsPanel` (`hide-create`), `WorktreeManager`, `SubmodulePanel`, `ReleaseNotesModal`, passing `:cwd="open.cwd"`; routes each event to `handlers`.

- [ ] **Step 1: Write the failing tests**
  - `toolWindows.test.ts` (fake deps): `show captures task.path as cwd`; `keeps the cwd it opened with` (show on task A, then the caller's selection moves to B → `open.value.cwd` is still A's path); `stashRefresh refreshes the window's task`; `worktreeOpenTab selects that task`; `worktreeMergeBack selects it in integration`; `worktreeOpenSetupLog selects it in session with the setup tab hint`; `submoduleOpenTab opens the submodule as a repository`; `worktreeCreated hands the payload to afterCreated`; `close clears open`.
  - `TagsPanelHideCreate.test.ts` (jsdom): with `hideCreate` no button emits `create-tag`; without it, the two buttons are there.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, then wire into `WorkspaceBody` (the rail's `run` → `windows.show(action, selected)` for the five window actions; `issue` is Task 7).
- [ ] **Step 4: Run** the new tests and `pnpm vitest run src/workspace src/components/__tests__`.
- [ ] **Step 5: Commit** — `feat(workspace): the rail opens the v3 windows on the task's worktree`

### Task 6: Worktree removal through the archive, and worktree creation

**Files:**
- Modify: `src/components/WorktreeManager.vue` (optional prop `removeExternally?: boolean`; when set, `requestRemove(path)` emits `request-remove: [path: string]` instead of opening `WorktreeRemoveDialog`)
- Modify: `src/workspace/toolWindows.ts` (handler `worktreeRemove(path)`), `src/workspace/ToolWindows.vue` (pass `remove-externally`, route `request-remove`), `src/workspace/WorkspaceBody.vue` (deps: `taskAt`, `archive: (task) => archiver.archive(task)`, `report: reportError`; `afterCreated` → the same steps v3's `onWorktreeCreated` takes, using the workspace's setup runner and `creation.runSetup`)
- Test: `src/components/__tests__/WorktreeManagerRemoveExternally.test.ts`, more cases in `src/workspace/__tests__/toolWindows.test.ts`

**Interfaces:**
- Consumes: `createToolWindows` (Task 5); `createTaskArchive(...).archive(task: Task)` (exists, `useTaskArchive.ts`).
- Produces: `ToolWindowDeps` gains `taskAt(path: string): Task | null`, `archive(task: Task): void`, `report(message: string): void`; handlers gain `worktreeRemove(path: string): void`.

- [ ] **Step 1: Write the failing tests**
  - `WorktreeManagerRemoveExternally` (jsdom): with the prop, the remove button emits `request-remove` with the path and no `WorktreeRemoveDialog` renders; without it, the dialog opens as before.
  - `toolWindows`: `worktreeRemove archives the task at that path and closes the window`; `refuses to archive the main checkout` (`task.isMain` → `report` called, `archive` not); `reports a path with no task`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `worktreeRemove` closes the manager before calling `archive` (the archive's own confirmation must not stack under it).
- [ ] **Step 4: Run, expect PASS**, plus `pnpm vitest run src/components/__tests__/WorktreeManager*`.
- [ ] **Step 5: Commit** — `feat(workspace): removing a worktree from the manager archives its task`

### Task 7: New issue in the workspace, and the workspace notice

**Files:**
- Create: `src/workspace/useWorkspaceNotices.ts`
- Modify: `src/workspace/WorkspaceBody.vue` (a `useCreateIssue` instance with `cwd` = selected task's path and `provider` = the GitHub provider as `App.vue` builds it; `provide(CREATE_ISSUE_KEY, …)`; mount `CreateIssueModal` lazily when `createIssue.isOpen`; the rail's `issue` → `createIssue.open(...)` as v3's toolbar does; notices rendered beside `errorLines` as `ws-notice` with a link and a close button), `src/workspace/toolRail.ts` consumer (`issueAvailable` = `createIssue.available.value`)
- Test: `src/workspace/__tests__/useWorkspaceNotices.test.ts`
- Strings: `notice.issueCreated` (`"Issue #{0} created"`), `notice.open` (five dictionaries)

**Interfaces:**
- Produces:
```ts
export interface Notice { id: number; text: string; link?: { label: string; url: string } }
export const NOTICE_MS = 8000;
export function useWorkspaceNotices(timers?: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void }): {
  notices: Readonly<Ref<Notice[]>>;
  push(n: Omit<Notice, "id">): void;   // auto-dismissed after NOTICE_MS
  dismiss(id: number): void;
};
```

- [ ] **Step 1: Write the failing tests** — `push adds a notice`; `dismissed after 8000 ms` (fake timers); `dismiss removes it and cancels its timer`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, then wire `onCreated` → `notices.push({ text: tw("notice.issueCreated", issue.number), link: { label: tw("notice.open"), url: issue.url } })`. No "Add to commit".
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `feat(workspace): new issue from the rail, with a notice`

### Task 8: The palette in the workspace

**Files:**
- Create: `src/workspace/workspacePalette.ts`
- Modify: `src/workspace/useWorkspaceKeymap.ts` (handlers gain `palette(): void` and `newIssue(): void`; the listener resolves both), `src/workspace/WorkspaceBody.vue` (mount `SearchPalette` lazily with `branches=[]`, `commits=[]`, `actions=workspacePaletteActions(...)`; ignore `load-branches` / `load-log`; route `run-action`)
- Test: `src/workspace/__tests__/workspacePalette.test.ts`, more cases in `src/workspace/__tests__/useWorkspaceKeymap.test.ts` (create it if absent)
- Strings: `palette.newTask`, `palette.openRepo`, `palette.backToClassic`, `palette.toggleTheme` (mode names reuse the existing `MODE_LABEL` keys)

**Interfaces:**
- Consumes: `PaletteAction` with `icon` (Task 1), `visibleRailActions` (Task 4).
- Produces:
```ts
export type WsPaletteId = `rail:${RailAction}` | "mode:session" | "mode:files" | "mode:integration"
  | "new-task" | "open-repo" | "settings" | "back-to-classic" | "toggle-theme";
export function workspacePaletteActions(ctx: {
  rail: RailState; hasTask: boolean; label(id: WsPaletteId): string;
}): PaletteAction[];            // rail actions first (only when enabled), then modes (only with a task), then the rest
type PaletteKeyLike = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;
export function resolvePaletteShortcut(e: PaletteKeyLike, isMac: boolean, terminalFocused: boolean): boolean;
```

- [ ] **Step 1: Write the failing tests**
  - `workspacePaletteActions`: `rail actions first, with their icons`; `no rail or mode entries without a task`; `issue left out when unavailable`; `every entry has an icon`.
  - `resolvePaletteShortcut`: `cmd+k on mac opens even in a terminal`; `ctrl+k stays in a focused terminal` (not mac, `terminalFocused: true` → false); `ctrl+k outside a terminal opens`; `shift or alt variants do not`.
  - keymap: `not over a dialog` (a `[role=dialog]` in the document → `palette` handler not called).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**; the palette's actions call the same functions as the rail, the mode bar, the sidebar buttons and `useTheme().toggle`. The new-issue chord uses `isNewIssueShortcut` and the same terminal rule as `Ctrl+K`.
- [ ] **Step 4: Run** the new tests and `pnpm vitest run src/workspace`.
- [ ] **Step 5: Commit** — `feat(workspace): the command palette, ⌘K`

### Task 9: Checks, QA and roadmap

**Files:**
- Modify: `ROADMAP.md` (twelfth slice: what was done, what is left, the QA owed), `CHANGELOG.md` (`[Unreleased]`, one entry)

- [ ] **Step 1:** `pnpm exec vue-tsc --noEmit` → no error. `pnpm vitest run` (whole desktop suite) → all pass.
- [ ] **Step 2:** `pnpm build && node perf/bundle-check.mjs` → main ≤ 1021 KB; report the total against 5217 KB. If the total exceeds it, stop and put the measured figure to the maintainer.
- [ ] **Step 3: `dev:web` QA** on `devlint/gitwant-git-tests`, light and dark: each of the five windows opens on the selected task's worktree (a stash made there shows in that worktree's `git stash list` context, not the main checkout's); a worktree created from the manager becomes a selected task and runs its setup; removing one from the manager goes through the archive confirmation; a new issue shows the notice with its link; `⌘K` opens the palette in the workspace and in classic, both with icons; the rail is disabled with no task. Before/after screenshots from Task 3 plus the rail and the palette.
- [ ] **Step 4:** Update `ROADMAP.md` and `CHANGELOG.md`; commit — `docs: v4 workspace identity, tool rail and palette`.
