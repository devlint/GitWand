# v4 workspace, first slice (task sidebar + Session mode) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind a setting, GitWand starts in a new shell: a sidebar of tasks (one per worktree of every open repository) and the selected task's terminals as the main surface.

**Architecture:** `main.ts` mounts either `App.vue` or a lazily imported `workspace/WorkspaceShell.vue`. The terminals are extracted from `TerminalPanel.vue` into a `TerminalSurface.vue` both shells render; output routing and shortcut dispatch leave `App.vue` for the terminal layer. The workspace keeps one surface alive per task that has sessions.

**Tech Stack:** Vue 3 `<script setup>`, module-level composables (no Pinia), Vitest (node by default, `// @vitest-environment jsdom` per file, components mounted with native `createApp` as in `components/__tests__/FileExplorerPanel.test.ts`), existing Tauri commands and dev-server routes only.

**Spec:** `docs/superpowers/specs/2026-12-01-v4-workspace-shell-first-slice-design.md` — read it before any task.

All paths below are relative to `apps/desktop/` unless they start with `docs/` or are a root file. Run commands from `apps/desktop/`.

## Global Constraints

- No change under `src/utils/vt/` or `src-tauri/src/commands/terminal.rs`. No new Tauri command, no new dev-server route.
- Nothing under `src/workspace/` imports `App.vue`; nothing outside `src/main.ts` imports `src/workspace/` (it must stay one lazy chunk).
- Main chunk budget: `main_max_kb: 1013` in `perf/bundle-check.mjs`, measured at 1,012 KB. The budget is not raised. Run `pnpm build && pnpm bundle-check` at the end of every task that touches a file outside `src/workspace/` (Tasks 1–6) and write the measured main-chunk size in the commit body.
- With `workspacePreview` off, the classic interface behaves exactly as before. The one observed difference this plan accepts is named in Task 2.
- Every UI string in five languages. **Amended during execution (2026-12-01):** `src/locales/en.ts` is in the main chunk, which has about 400 bytes of room, so the slice's new strings cannot go there. They live in lazy dictionaries `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (flat keys, each non-English file typed `Record<WorkspaceKey, string>`), read through `tw(key, ...args)` from `src/utils/workspaceStrings.ts`, on the model of `locales/explain/` + `utils/hunkExplanation.ts`. Wherever a task below says `workspace.x` or `settings.preview.x` with `t(...)`, read `tw("x")` / `tw("preview.x")`. Existing keys that are reused (`terminal.*`, `common.*`, `worktree.*`) keep going through `t`. `workspaceStrings.ts` is never imported statically from main-chunk code.
- New setting declared in both `composables/useSettings.ts` (`AppSettings`, `defaultAppSettings`) and `components/SettingsPanel.vue` (`Settings`, its defaults).
- No native `title` attribute: `v-tooltip`. Buttons use the existing `.btn` variants; no pill radius.
- Backend calls only through `utils/backend.ts` wrappers.
- Type-check needs `packages/core/dist`: run `pnpm build:core` once before the first `pnpm build`.
- Rust is untouched: no `cargo fmt` needed.

## Review Focus

Conditions the spec implies and that are easy to miss. Each has its test in the task named.

1. **A background task whose only tab is streaming.** `hasUnread` is set today only when the tab is not the active tab of its scope, so a non-selected task's active tab would never light the sidebar dot. Expected: any output to a task that is not on screen marks it unread. → Task 1.
2. **Two surfaces mounted at once.** `openSearch()` finds its input with `document.querySelector(".tp__search-input")`, which returns the first surface in the DOM, not the shown one; `terminalFocused` would be set to false by a hidden surface's `focusout`. Expected: search and focus belong to the shown surface. → Task 4.
3. **Hours of output with no terminal attached** (a tab opened before its surface mounts, or a classic tab whose repository is not shown). Expected: the router's buffer is bounded and the app's memory does not grow with it. → Task 2.
4. **The workspace chunk fails to load, or the stored setting is not a boolean** (`"true"`, `1`, corrupt JSON). Expected: the classic interface, never a blank window. → Task 6.
5. **A repository whose `git worktree list` fails, and a selected worktree deleted from outside.** Expected: the group stays with one task carrying the error; the selection moves to the repository's main worktree and the dead task's sessions are closed, not left running. → Task 8.

## File Structure

| File | Responsibility |
|---|---|
| `src/composables/useTerminalSessions.ts` (modify) | `scope` naming, shown-scope unread, `liveCount`, `disposeAll`, tab-removed hook, `dispatchTerminalShortcut` |
| `src/composables/terminalOutput.ts` (create) | output router by tab id, `openSession`, `runHookTab` |
| `src/components/terminal/TerminalSurface.vue` (create) | tab strip, "+" menu, terminals, search, context menu |
| `src/components/TerminalPanel.vue` (modify) | overlay chrome around a `TerminalSurface` |
| `src/utils/interfaceSwitch.ts` (create) | which interface to mount; switching and reloading |
| `src/bootstrap.ts` (create) | what both shells need before mounting |
| `src/main.ts`, `src/App.vue` (modify) | the switch; router, dispatch and bootstrap callers |
| `src/workspace/useTasks.ts` | tasks grouped by repository, selection, refresh |
| `src/workspace/taskSummary.ts` | live count, unread, agent hint from a task's tabs |
| `src/workspace/useWorkspaceKeymap.ts` | next / previous task |
| `src/workspace/WorkspaceShell.vue` | layout, shortcuts, modals host, wiring |
| `src/workspace/TaskSidebar.vue`, `TaskRow.vue`, `TaskLauncher.vue`, `NewTaskDialog.vue` | rendering |

---

## Part A — terminal layer (pure refactoring, classic only)

### Task 1: `useTerminalSessions` — scope, unread off screen, counts, removal hook

**Files:**
- Modify: `src/composables/useTerminalSessions.ts`
- Test: `src/composables/__tests__/useTerminalSessions.test.ts`

**Interfaces — Produces** (added to what `useTerminalSessions()` returns unless noted):
- Every `repoPath` parameter and the internal maps renamed to `scope` / `tabsByScope` / `activeByScope`. `disposeRepo` becomes `disposeScope`; update its four callers in `App.vue` (lines ~2419, 2769, 3024 and the removal host). `setMutationHandler(cb: (scope: string) => void)`.
- `setShownScope(scope: string | null | undefined): void` — module state, default `undefined`. `undefined` = not tracked (classic). Output to a tab marks it unread when it is not its scope's active tab **or** when the shown scope is tracked and is not the tab's scope.
- `liveCount(): number` — tabs with `alive === true` across all scopes.
- `disposeAll(): Promise<void>` — `disposeScope` on every scope that has tabs.
- `export function onTabRemoved(cb: (tabId: number) => void): void` (module level) — called for each tab leaving a list: `closeTab`, `disposeScope`, `disposeCwd`, and the spawn-failure path of `spawnInto`. `__resetForTests` clears the listeners and the shown scope.
- `simulateChunkForTab` applies the same unread rule.

- [ ] **Step 1: Write the failing tests** (append to the existing `describe`)

```ts
it("hors écran : la sortie de l'onglet actif d'un scope non affiché le marque non lu", async () => {
  const s = useTerminalSessions();
  const tab = await s.openTab("/wt/a", "/wt/a", () => {});
  s.setShownScope("/wt/b");
  simulateChunkForTab("/wt/a", tab.id);
  expect(tab.hasUnread).toBe(true);
});
it("scope affiché non suivi (classique) : l'onglet actif ne devient jamais non lu", async () => {
  const s = useTerminalSessions();
  const tab = await s.openTab("/repo/a", "/repo/a", () => {});
  simulateChunkForTab("/repo/a", tab.id);
  expect(tab.hasUnread).toBe(false);
});
it("liveCount compte les onglets vivants de tous les scopes ; disposeAll les ferme tous", async () => {
  const s = useTerminalSessions();
  await s.openTab("/wt/a", "/wt/a", () => {});
  await s.openTab("/wt/b", "/wt/b", () => {});
  expect(s.liveCount()).toBe(2);
  await s.disposeAll();
  expect(s.liveCount()).toBe(0);
  expect(terminalClose).toHaveBeenCalledTimes(2);
});
it("onTabRemoved est appelé pour closeTab, disposeScope et disposeCwd", async () => {
  const s = useTerminalSessions();
  const gone: number[] = [];
  onTabRemoved((id) => gone.push(id));
  const a = await s.openTab("/wt/a", "/wt/a", () => {});
  const b = await s.openTab("/wt/b", "/wt/b", () => {});
  const c = await s.openTab("/wt/c", "/wt/c/sub", () => {});
  await s.closeTab("/wt/a", a.id);
  await s.disposeScope("/wt/b");
  await s.disposeCwd("/wt/c");
  expect(gone).toEqual([a.id, b.id, c.id]);
});
```

Also rename `disposeRepo` → `disposeScope` in the two existing tests.

- [ ] **Step 2:** `pnpm vitest run src/composables/__tests__/useTerminalSessions.test.ts` → the four new tests fail (`setShownScope is not a function`, …).
- [ ] **Step 3:** Implement the Interfaces block. The real `onOutput` in `spawnInto` and `simulateChunkForTab` share one `isOffScreen(scope, tabId)` function.
- [ ] **Step 4:** Same command → all pass. `pnpm vue-tsc --noEmit` → no error (the `App.vue` callers are renamed).
- [ ] **Step 5:** `pnpm build && pnpm bundle-check`, then commit: `refactor(terminal): sessions keyed by scope, unread off screen, counts and removal hook`.

### Task 2: output router, `openSession`, `runHookTab`

**Files:**
- Create: `src/composables/terminalOutput.ts`
- Modify: `src/App.vue` (`runHookTab` ~2358–2409, `openTerminalTab` ~2479–2504, `onLaunchAgent`)
- Test: `src/composables/__tests__/terminalOutput.test.ts`

**Interfaces:**
- Consumes: `useTerminalSessions()`, `onTabRemoved`, `TerminalTab`, `TerminalTabType` (Task 1); `worktreeRunHook` (`utils/backend`); `t` (`composables/useI18n`); `loadSettings` or `useSettings` for `terminalShell`.
- Produces:
  - `routeOutput(tabId: number, chunk: string): void` — to the attached sink, else buffered.
  - `attachTerminal(tabId: number, sink: (chunk: string) => void): () => void` — flushes the buffer in order to `sink`, then streams; returns detach. After detach, output buffers again.
  - `export const MAX_BUFFERED_CHARS = 4 * 1024 * 1024` per tab; when exceeded the oldest whole chunks are dropped.
  - Buffers and sinks of a tab are dropped on `onTabRemoved` (registered at module load).
  - `openSession(scope: string, cwd: string, type?: TerminalTabType): Promise<TerminalTab>` — `sessions.openTab(scope, cwd, (id, chunk) => { routeOutput(id, chunk); sessions.notifyOutput(scope); }, opts)` with `opts.shell` from the `terminalShell` setting when set and `opts.type` when given (same option building as today's `openTerminalTab`).
  - `runHookTab(hook: "setup" | "teardown", scope: string, cwd: string, path: string, name: string, hash: string): Promise<{ code: number | null; tabId: number }>` — today's `App.vue` function moved as is, writing through `routeOutput`, without `ensureTerminalPanel` and without the `repoError` assignment (it rethrows; the caller reports).
  - `__resetOutputForTests(): void`.

**Accepted difference in classic (tell the maintainer in the PR):** today a classic tab's output is dropped while its repository is not the one shown (`TerminalPanel` purges `pendingChunks` for tabs not in its list). With the router it is kept, up to the cap, and shown when the repository comes back.

- [ ] **Step 1: Write the failing tests** (`vi.mock("../../utils/backend", …)` as in `useTerminalSessions.test.ts`, adding `worktreeRunHook`)

```ts
it("buffers until a terminal attaches, then flushes in order and streams", () => {
  routeOutput(1, "a"); routeOutput(1, "b");
  const got: string[] = [];
  attachTerminal(1, (c) => got.push(c));
  routeOutput(1, "c");
  expect(got).toEqual(["a", "b", "c"]);
});
it("buffers again after detach", () => {
  const got: string[] = [];
  const detach = attachTerminal(1, (c) => got.push(c));
  detach();
  routeOutput(1, "x");
  expect(got).toEqual([]);
  attachTerminal(1, (c) => got.push(c));
  expect(got).toEqual(["x"]);
});
it("drops the oldest chunks past MAX_BUFFERED_CHARS", () => {
  const big = "x".repeat(MAX_BUFFERED_CHARS / 2);
  routeOutput(1, "first"); routeOutput(1, big); routeOutput(1, big); routeOutput(1, "last");
  const got: string[] = [];
  attachTerminal(1, (c) => got.push(c));
  expect(got[0]).not.toBe("first");
  expect(got.at(-1)).toBe("last");
  expect(got.join("").length).toBeLessThanOrEqual(MAX_BUFFERED_CHARS);
});
it("forgets a tab's buffer when the tab is removed", async () => {
  const s = useTerminalSessions();
  const tab = await openSession("/wt/a", "/wt/a");
  routeOutput(tab.id, "lost");
  await s.closeTab("/wt/a", tab.id);
  const got: string[] = [];
  attachTerminal(tab.id, (c) => got.push(c));
  expect(got).toEqual([]);
});
it("openSession opens in the given cwd under the given scope, with the agent type", async () => {
  const tab = await openSession("/wt/a", "/wt/a", "claude");
  expect(tab.type).toBe("claude");
  expect(tab.cwd).toBe("/wt/a");
  expect(useTerminalSessions().tabsFor("/wt/a")).toHaveLength(1);
});
it("runHookTab resolves with the hook's exit code and routes the ✓ line", async () => {
  vi.mocked(worktreeRunHook).mockImplementation(async (_c, _p, _h, _hash, o) => { queueMicrotask(() => o.onExit?.(0)); return 7; });
  const got: string[] = [];
  const done = runHookTab("setup", "/wt/a", "/repo", "/wt/a", "a", "h");
  const { code, tabId } = await done;
  attachTerminal(tabId, (c) => got.push(c));
  expect(code).toBe(0);
  expect(got.join("")).toContain("✓");
});
```

- [ ] **Step 2:** `pnpm vitest run src/composables/__tests__/terminalOutput.test.ts` → fails, module not found.
- [ ] **Step 3:** Implement `terminalOutput.ts`.
- [ ] **Step 4:** In `App.vue`: delete the local `runHookTab` body; `registerSetupRunner` and `registerRemovalHost.runTeardown` call `ensureTerminalPanel()` then the shared `runHookTab`, and the setup caller keeps the `repoError.value = t("worktree.setupStartFailed", …)` report in a `catch`. `openTerminalTab(cwd?, type?)` becomes: guard on `repoFolderPath`, `ensureTerminalPanel()`, `return openSession(repoPath, cwd ?? repoPath, type)`.
- [ ] **Step 5:** Tests pass; `pnpm vue-tsc --noEmit` clean. (The panel still buffers on its own until Task 4; `terminalPanelRef.writeChunk` has no caller left — it is removed in Task 4.) In `TerminalPanel.vue`, minimal bridge for this commit: in `mountTab`, after `terms.set`, `attachTerminal(tab.id, (c) => writeChunk(tab.id, c))`, and call the returned detach where the terminal is disposed.
- [ ] **Step 6:** `pnpm dev:web`: open a shell and an agent tab in classic, run a command, hide and show the panel, create a worktree with a setup hook → output appears as before. Then `pnpm build && pnpm bundle-check`; commit: `refactor(terminal): output routed by tab id outside App.vue`.

### Task 3: shared shortcut dispatch

**Files:**
- Modify: `src/composables/useTerminalSessions.ts`, `src/App.vue` (`onKeyDown` ~4294–4316)
- Test: `src/composables/__tests__/terminalShortcuts.test.ts`

**Interfaces — Produces:**
`export function dispatchTerminalShortcut(action: Exclude<TerminalShortcut, null>, scope: string | null, openNew: () => void): void` — `"new"` → `openNew()` (even when `scope` is null, as today); `"close"` → closes the scope's active tab if any; `{ switch: n }` → `setActive` + `markRead` on the nth tab if it exists.

- [ ] **Step 1: Failing tests** (mock `utils/backend` as in the sessions test):

```ts
it("close ferme l'onglet actif du scope", async () => {
  const s = useTerminalSessions();
  const a = await s.openTab("/wt/a", "/wt/a", () => {});
  dispatchTerminalShortcut("close", "/wt/a", () => {});
  await Promise.resolve();
  expect(s.tabsFor("/wt/a").find((t) => t.id === a.id)).toBeUndefined();
});
it("switch active l'onglet n et le marque lu ; hors bornes ne fait rien", async () => {
  const s = useTerminalSessions();
  const a = await s.openTab("/wt/a", "/wt/a", () => {});
  const b = await s.openTab("/wt/a", "/wt/a", () => {});
  simulateChunkForTab("/wt/a", a.id);
  dispatchTerminalShortcut({ switch: 0 }, "/wt/a", () => {});
  expect(s.activeTabId("/wt/a")).toBe(a.id);
  expect(a.hasUnread).toBe(false);
  dispatchTerminalShortcut({ switch: 8 }, "/wt/a", () => {});
  expect(s.activeTabId("/wt/a")).toBe(a.id);
  expect(b.alive).toBe(true);
});
it("new appelle openNew, y compris sans scope", () => {
  const open = vi.fn();
  dispatchTerminalShortcut("new", null, open);
  expect(open).toHaveBeenCalledOnce();
});
```

- [ ] **Step 2:** Run the file → 3 failures.
- [ ] **Step 3:** Implement; replace the `if (termAction) { … }` body in `App.vue` with `e.preventDefault(); dispatchTerminalShortcut(termAction, repoFolderPath.value, () => { void openTerminalTab(); }); return;`.
- [ ] **Step 4:** Tests pass, `vue-tsc` clean, `pnpm build && pnpm bundle-check`. Commit: `refactor(terminal): shortcut dispatch shared by both shells`.

### Task 4: `TerminalSurface.vue`

**Files:**
- Create: `src/components/__tests__/TerminalPanel.test.ts` (first, against the unmodified panel)
- Create: `src/components/terminal/TerminalSurface.vue`
- Modify: `src/components/TerminalPanel.vue`, `src/App.vue` (the `<TerminalPanel>` usage ~5391, `terminalPanelRef.writeChunk` gone)

**Interfaces:**
- Consumes: `attachTerminal`, `openSession` (Task 2); sessions API (Task 1).
- Produces `TerminalSurface`:
  - props `{ scope: string; cwd: string; shown?: boolean /* default true */; classicMenu?: boolean /* default false */ }`
  - emits `launch-error: [type: TerminalTabType, err: unknown]`, `open-sessions: []`, `new-ai-task: []`, `tabs-mousedown: [e: MouseEvent]`
  - slot `tabs-end` (rendered at the end of the tab strip)
  - the "+" menu opens sessions itself: `openSession(scope, cwd)` / `openSession(scope, cwd, tool)`, errors emitted as `launch-error`. "Sessions" and "New AI task" entries (and their separators) are rendered only with `classicMenu`.
  - no `defineExpose`: each terminal attaches itself with `attachTerminal(tab.id, …)` in `mountTab` and detaches on dispose. The first-output `kickResize` moves into that sink. `pendingChunks` and `writeChunk` disappear.
  - focus: `focusin`/`focusout` set `terminalFocused` only while `shown`; when `shown` turns false while the surface holds focus, `terminalFocused` is set to false. When `shown` turns true, every mounted terminal is refitted (`refitWhenSized`), as `onActivated` does today (which stays, for the classic `KeepAlive`).
  - the search input is reached through a template ref, not `document.querySelector`.
- `TerminalPanel` keeps: props `{ repoPath: string }`, `mode`/`fullscreen`/`bottom`, `toggleFullscreen`, `useDraggableResizable`, `panelStyle`, the resize handles, and renders `<TerminalSurface :scope="repoPath" :cwd="repoPath" classic-menu @tabs-mousedown="onMoveStart" …>` with the fullscreen and hide buttons in `#tabs-end`. Emits `close`, `open-sessions`, `new-ai-task`, `launch-error`; `new` and `new-agent` are removed. In `App.vue`: `@launch-error="reportAgentLaunchError"` replaces `@new` / `@new-agent`.
- CSS: `.tp__tabs`, `.tp__tab*`, `.tp__new*`, `.tp__menu*`, `.tp__body`, `.tp__search*`, `.tp__hosts`, `.tp__host`, `.tp__empty`, `.tp__unread` move with the markup and keep their class names; the surface root is `.tp-surface { display: flex; flex-direction: column; min-height: 0; flex: 1 }`. The `moveIgnoreSelector` string in the panel is unchanged.

- [ ] **Step 1: Characterization test against the current panel.** `// @vitest-environment jsdom`, mounted with native `createApp` + the `tooltip` directive, `utils/backend` mocked (`terminalOpen` → 42, write/resize/close, clipboard, `openExternalUrl`), `ResizeObserver` stubbed. Open tabs through `useTerminalSessions().openTab` and feed output the way `App.vue` does today (`panel.writeChunk`). Assertions:

```ts
it("renders one tab button per session and marks the active one");            // 2 tabs → 2 .tp__tab, last has .tp__tab--active
it("shows output written to a tab in that tab's host");                       // writeChunk(id, "hello") → host textContent contains "hello"
it("keeps output written before the terminal mounted");                       // write, then await nextTick ×2 → "early" present
it("clicking a tab activates it and clears its unread dot");
it("the close control closes the session");                                   // terminalClose called with 42
it("the + menu lists Shell, Claude Code, Codex, OpenCode, Antigravity");      // 5 .tp__menu-item before the first separator
it("shows the empty hint when the scope has no tab");
it("sets terminalFocused on focusin and clears it on focusout");
```

- [ ] **Step 2:** `pnpm vitest run src/components/__tests__/TerminalPanel.test.ts` → all pass on the unmodified component. If `DomTerminal` cannot render in jsdom, keep the tests that do not read terminal text and say so in the commit; do not mock `DomTerminal`. Commit: `test(terminal): safety net for the TerminalPanel extraction`.
- [ ] **Step 3:** Extract `TerminalSurface.vue` per the Interfaces block and reduce `TerminalPanel.vue` to the chrome. Adapt the test's output feeding to `routeOutput(id, chunk)` and its "+" assertions to the new emits — nothing else in the test changes.
- [ ] **Step 4: Add the two-surface tests** to the same file (mount two `TerminalSurface` directly, scopes `/wt/a` and `/wt/b`, `shown` true / false):

```ts
it("a hidden surface does not touch terminalFocused");        // focusin+focusout on the hidden one → flag unchanged
it("hiding the focused surface clears terminalFocused");
it("search opens in the surface that asked for it");          // Ctrl+F keydown on B's root → B contains .tp__search-input, A does not, and document.activeElement is B's input
it("output for a tab of a hidden surface is still written to its terminal");
```

- [ ] **Step 5:** `pnpm vitest run src/components/__tests__/TerminalPanel.test.ts src/composables/__tests__` → pass. `vue-tsc` clean.
- [ ] **Step 6:** `pnpm dev:web`, classic, all three `terminalMode`s: drag, resize, full screen, hide/show with a running `claude`, new tab from "+" and from Cmd/Ctrl+T, close, 1–9, search, rename, context menu, paste, an agent that is not installed (error toast). Then `pnpm build && pnpm bundle-check`. Commit: `refactor(terminal): TerminalSurface extracted from TerminalPanel`.

---

## Part B — the switch

### Task 5: startup inventory and shared bootstrap

**Files:**
- Create: `src/bootstrap.ts`
- Modify: `src/main.ts`, `src/App.vue`
- Modify: this plan (add the inventory's rows to the table below)

**Interfaces — Produces:** `export function createGitWandApp(root: Component): App` — `createApp(root)`, the `tooltip` directive, and every startup effect the inventory classes as "both".

Already established while writing this plan (verify, then extend):

| Item | Where today | Finding |
|---|---|---|
| `main.css`, `v-tooltip` | `main.ts` (before Task 5) | both — moved to `bootstrap.ts`, imported by `main.ts` after `App.vue` so CSS order and module evaluation order are unchanged |
| Theme (`data-theme`) | `useTheme()` in `App.vue:228` (the `watchEffect` is in the composable, `useTheme.ts:32`) | **workspace provides** — the shell calls `useTheme()` in its own setup, as `App.vue` does. Not in `bootstrap.ts`: the `watchEffect` lives in the composable, `App.vue` needs `theme` / `toggle` from its own call, and a bootstrap call would add a second app-lifetime watcher for nothing |
| Locale | `useI18n.ts:41` module load | nothing to do |
| `--code-font-size` / `--code-tab-size` | `applyCodeStyles()` `App.vue:4134` | classic only in this slice (no editor; `TerminalSurface` / `utils/vt` do not read them; `main.css:81` defaults apply) |
| Open repositories | `useRepoTabs.ts:102` hydrates at module load; `App.vue:716` `watch(activeRepoPath, …, { immediate })` opens the restored repo | hydration: nothing to do; opening it with `useGitRepo`: classic only |
| Browser folder picker | `registerBrowserFolderPicker` `App.vue:4166`, `<FolderPicker>` `App.vue:5317` | workspace provides — registers its own `FolderPicker` host |
| `FolderPicker`, `SettingsPanel`, `WorktreeHookTrustModal`, `AgentIcon`, `BaseModal`, `TerminalSurface`, `AutomationsPanel`, `SettingsAccountsTab`, `SettingsMcpTab` | — | no `inject()` in these files nor in their import closure (72 files, script-walked), except `HooksPanel` below. `SettingsPanel` takes `errorLog`, `initialTab`, `initialSection`, `cwd` as props (`App.vue:5593`) |
| `HooksPanel` (child of `SettingsPanel`, `SettingsPanel.vue:3796`, only when `cwd` is set) | `inject("askConfirm")` with no default, `HooksPanel.vue:26`; provided at `App.vue:631` | **workspace provides** `provide("askConfirm", …)` from its confirm dialog (Task 10). Without it: Vue dev warning, and `if (askConfirm)` at `HooksPanel.vue:189/212/234/257` skips the confirmation — the GitWand pre-commit hook sections are installed / removed without asking. Not a blocker, but not a graceful default |
| Confirm dialog | `askConfirm` `App.vue:3685` + `<BaseModal v-if="genericConfirm">` `App.vue:5767` | workspace has its own (Task 10), and provides it as `"askConfirm"` (row above) |
| Error toast (`repoError`) | `App.vue:792` | workspace has its own line (Task 10) |
| Other `provide`s: `PR_PANEL_KEY`, `CREATE_ISSUE_KEY`, `ISSUE_PANEL_KEY`, the 5 `branchPickerBridge` counters, `TOGGLE_GIT_TREE_KEY`, `OPEN_SETTINGS_KEY`, `COMMIT_MESSAGE_SINK_KEY` | `App.vue:532–626` | classic only — injected only by classic components (`RepoSidebar`, `AppDock`, `CommitLog`, `CommitGraph`, `PrCreateView`, `MergeEditor`, …), none reused |
| External links in Tauri (document `click` → `openExternalUrl`) | `onMounted` `App.vue:4098` (before Task 5) | **both — moved to `bootstrap.ts`**. `SettingsPanel.vue:2871` has a bare `<a href target="_blank">` that opens nothing in the Tauri webview without it. Registered before mount instead of at `App` mount: no document-level non-capture `click` listener calls `preventDefault`, so firing first changes nothing |
| Git binary path (`setGitConfig(settings.gitPath)`) | `applyGitConfig()` in `onMounted` `App.vue:4949` (before Task 5); again on Settings close `App.vue:4280`/`onSettingsClose` | startup call **both — moved to `bootstrap.ts`**: `useWorktreeCreation` / `gitWorktreeList` / the watcher run git, which must be the configured binary. Now sent before `App`'s setup instead of after its first status calls (the restored repo was opened by the immediate watcher at `App.vue:716` before `onMounted`). Re-apply on Settings close stays in `App.vue`; **workspace provides** the same on its own Settings close |
| Worktree setup runner | `registerSetupRunner` `App.vue:2333` | workspace provides (its own read-only setup tab) |
| `WorktreeHookTrustModal` mount | `App.vue:5370` with `useWorktreeHookTrust()` `App.vue:652` | workspace provides — mounts the modal on `hookTrust.pending` |
| Removal / merge-back / restack hosts | `registerRemovalHost` `App.vue:2343`, `registerMergeBackHost` `App.vue:2899`, `registerRestackHost` `App.vue:2950` | classic only (the slice removes, merges back and restacks nothing) |
| Terminal mutation → git refresh | `termSessions.setMutationHandler` `App.vue:2476` | classic only (refreshes `useGitRepo`'s status; the workspace shows none) |
| Error log ring buffer | `useLogs()` `App.vue:2301` (module singleton) | nothing to do — workspace passes `useLogs().entries` as `SettingsPanel`'s `errorLog` prop |
| Global error handler | none (`app.config.errorHandler`, `window.onerror`, `unhandledrejection`: no occurrence in `src/`) | nothing to do |
| Connectivity (`online` / `offline` listeners) | `useConnectivity.ts:206` wired at module load; `App.vue:213–214` reads it | nothing to do |
| Worktree counts on boot | `onMounted` `App.vue:740` | classic only (tab carets) |
| Startup view (`settings.startupView`) | `onMounted` `App.vue:747` | classic only |
| Launchpad poller + OS notifications | `useLaunchpadPoller` `App.vue:3621`, `onMounted` `App.vue:3647` | classic only for this slice (to confirm) |
| Global keydown (palette, shortcuts) | `onMounted` `App.vue:4084` and `App.vue:4949` | classic only (workspace has its own keymap, Task 9) |
| Global shortcut `global-shortcut-activate` (Cmd+Shift+G) | `setupGlobalShortcutListener` `App.vue:4622`, called from `onMounted` `App.vue:4949` | classic only for this slice (to confirm) |
| Update check (5 s after mount) and `UpdateModal` | `runUpdateCheck` `App.vue:4641`, `setTimeout` `App.vue:4953` | classic only for this slice (to confirm) — `SettingsPanel` emits `open-update-modal`, which the workspace may ignore |
| Native macOS menu | `useAppMenu(…)` `App.vue:4682` | classic only for this slice (to confirm) — the workspace keeps whatever menu Tauri shows without it |
| Deep links, window-state listeners | none in `App.vue` | nothing to do |
| Scheduler, repo poller, repo watcher, rebase-state interval, sidebar resize drag | `App.vue:4302`, `4359`, `4396`, `3289`, `3091` | classic only — the workspace creates its own `useRepoWatcher` where it needs one |

- [ ] **Step 1:** Complete the inventory: read `App.vue` setup top to bottom for module-level calls, `onMounted` blocks (lines ~740, 747, 3732, 4169, 4182, 5065) and `window`/`document` listeners; check `inject(` in the children `SettingsPanel` imports (`HooksPanel`, `AutomationsPanel`, `SettingsAccountsTab`, `SettingsMcpTab`) and in `WorktreeHookTrustModal`'s imports. Add one row per finding with "both / classic only / workspace provides". **Stop and report to the maintainer** if a reused component cannot stand outside `App.vue` without a rewrite (spec, "Startup").
- [ ] **Step 2:** Write `bootstrap.ts` with the "both" rows; `main.ts` becomes `createGitWandApp(App).mount("#app")`; remove from `App.vue` only what moved.
- [ ] **Step 3:** `pnpm test` → green; `pnpm dev:web` classic starts with the right theme and tooltips. `pnpm build && pnpm bundle-check`. Commit: `refactor(desktop): shared bootstrap for both interfaces`.

### Task 6: the setting and the root switch

**Files:**
- Create: `src/utils/interfaceSwitch.ts`, `src/workspace/WorkspaceShell.vue` (placeholder: root `<div class="ws">` with the `workspace.title` string)
- Modify: `src/main.ts`, `src/composables/useSettings.ts`, `src/components/SettingsPanel.vue`, the five locale files
- Test: `src/utils/__tests__/interfaceSwitch.test.ts`

**Interfaces — Produces:**
- `AppSettings.workspacePreview: boolean`, default `false` (both interfaces).
- `storedInterface(): "classic" | "workspace"` — `"workspace"` only when `loadSettings().workspacePreview === true`; any throw → `"classic"`.
- `switchInterface(workspace: boolean): Promise<void>` — writes the setting (`saveSettings({ ...loadSettings(), workspacePreview: workspace })`), awaits `useTerminalSessions().disposeAll()` (errors swallowed), then `window.location.reload()`. It does not ask anything: the caller confirms first.
- `main.ts`:

```ts
async function root(): Promise<Component> {
  if (storedInterface() !== "workspace") return App;
  try { return (await import("./workspace/WorkspaceShell.vue")).default; }
  catch (e) { console.error("[workspace] chunk failed to load, starting classic:", e); return App; }
}
root().then((r) => createGitWandApp(r).mount("#app"));
```

- Settings row: in the General tab, a new section headed `settings.preview.title` ("Preview") with one checkbox `settings.preview.workspace` ("Start in the workspace") and the description `settings.preview.workspaceHint` ("The task sidebar and Session mode of GitWand 4. Changing this reloads the window."). Changing it does **not** go through `updateSetting`: with `liveCount() === 0` it calls `switchInterface(checked)` at once; otherwise the checkbox springs back and the row shows `settings.preview.sessionsWarning` ("{0} terminal sessions will be closed.") with two `.btn` buttons, `settings.preview.reload` ("Close them and reload") → `switchInterface(checked)`, and `common.cancel`. All of this stays inside the lazy `SettingsPanel` chunk.

- [ ] **Step 1: Failing tests** (`// @vitest-environment jsdom`; `vi.mock` `useTerminalSessions` for `disposeAll`; stub `window.location.reload`):

```ts
it.each([
  [null, "classic"],
  ["{not json", "classic"],
  [JSON.stringify({}), "classic"],
  [JSON.stringify({ workspacePreview: false }), "classic"],
  [JSON.stringify({ workspacePreview: "true" }), "classic"],
  [JSON.stringify({ workspacePreview: 1 }), "classic"],
  [JSON.stringify({ workspacePreview: true }), "workspace"],
])("stored %s → %s", (raw, expected) => {
  raw === null ? localStorage.removeItem("gitwand-settings") : localStorage.setItem("gitwand-settings", raw);
  expect(storedInterface()).toBe(expected);
});
it("switchInterface saves, disposes every session, then reloads — in that order", async () => {
  await switchInterface(true);
  expect(JSON.parse(localStorage.getItem("gitwand-settings")!).workspacePreview).toBe(true);
  expect(order).toEqual(["disposeAll", "reload"]);
});
it("switchInterface reloads even when disposal fails", async () => { /* disposeAll rejects → reload still called */ });
```

- [ ] **Step 2:** Run → fails, module not found.
- [ ] **Step 3:** Implement the Interfaces block, the settings row and the locale keys (`workspace.title`, `settings.preview.*`) in the five files.
- [ ] **Step 4:** Tests pass; `pnpm test` green (the existing `useSettings-*` tests still pass with the new default).
- [ ] **Step 5:** `pnpm dev:web`: toggle on → window reloads on the placeholder; set `workspacePreview` to `"true"` by hand in localStorage → classic. With a terminal open in classic, toggling shows the warning row; Cancel leaves everything running.
- [ ] **Step 6:** `pnpm build && pnpm bundle-check` — this is the task most likely to cost main-chunk bytes (`main.ts`, `useSettings` default). If the budget is exceeded, stop and report the measured size rather than raising it. Commit: `feat(workspace): preview setting and root switch`.

---

## Part C — the workspace (everything below is in the lazy chunk)

### Task 7: task session summary

**Files:** Create `src/workspace/taskSummary.ts`; test `src/workspace/__tests__/taskSummary.test.ts`.

**Interfaces — Produces:**
`summarizeSessions(tabs: readonly TerminalTab[]): { live: number; unread: boolean; agent: Exclude<TerminalTabType, "shell" | "setup"> | null }` — `live` counts `alive` tabs; `unread` is true when any tab has `hasUnread`; `agent` is the type of the first alive agent tab, else null.

- [ ] **Step 1: Failing tests** — with a `tab(partial)` factory:

```ts
expect(summarizeSessions([])).toEqual({ live: 0, unread: false, agent: null });
expect(summarizeSessions([tab({ type: "shell" }), tab({ type: "codex" }), tab({ type: "claude" })]).agent).toBe("codex");
expect(summarizeSessions([tab({ type: "claude", alive: false }), tab({ type: "shell" })])).toEqual({ live: 1, unread: false, agent: null });
expect(summarizeSessions([tab({ type: "setup" })]).agent).toBeNull();
expect(summarizeSessions([tab({}), tab({ hasUnread: true })]).unread).toBe(true);
```

- [ ] **Step 2–4:** Run (fails) → implement → run (passes).
- [ ] **Step 5:** Commit: `feat(workspace): session summary of a task`.

### Task 8: `useTasks`

**Files:** Create `src/workspace/useTasks.ts`; test `src/workspace/__tests__/useTasks.test.ts`.

**Interfaces:**
- Consumes: `useRepoTabs().tabs` (`RepoTab { id, path, name }`), `gitWorktreeList` → `WorktreeEntry`, `useTerminalSessions().disposeScope`.
- Produces:

```ts
export interface Task { repoPath: string; path: string; branch: string; head: string; isMain: boolean; isLocked: boolean; error: string | null }
export interface TaskGroup { repoPath: string; name: string; tasks: Task[] }
export const SELECTED_TASK_KEY = "gitwand-workspace-selected-task";

/** Pure. Bare and prunable entries are left out; main first, then the listing's order. */
export function tasksFromWorktrees(repoPath: string, entries: WorktreeEntry[]): Task[];
/** Pure. The task shown for a repository whose listing failed or is empty. */
export function fallbackTask(repoPath: string, error: string | null): Task; // path = repoPath, isMain = true, branch = ""
/** Pure. `wanted` if it is still there; else the main task of `wantedRepo` if that repository is still open; else the first task; else null. */
export function resolveSelection(groups: TaskGroup[], wanted: string | null, wantedRepo: string | null): string | null;
/** Pure. Paths present in `before` and absent from `after`. */
export function goneTasks(before: TaskGroup[], after: TaskGroup[]): string[];

export function createTasks(deps: {
  repos: Ref<readonly { path: string; name: string }[]>;
  list: (repoPath: string) => Promise<WorktreeEntry[]>;
  disposeScope: (path: string) => Promise<void>;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}): {
  groups: Ref<TaskGroup[]>;
  selected: ComputedRef<Task | null>;
  select(path: string): void;          // persists; refreshes that task's repository
  refresh(repoPath: string): Promise<void>;
  refreshAll(): Promise<void>;
  /** Groups follow `repos`: a closed repository's group goes, its tasks' sessions are disposed. */
};
export function useTasks(): ReturnType<typeof createTasks>; // module singleton on the real deps
```

  A task's `branch` is the entry's branch name; `TaskRow` shows `head.slice(0, 7)` when it is empty (detached). `refresh` never throws: a failed or empty listing yields `[fallbackTask(repoPath, message)]`. After each refresh: `goneTasks` → `disposeScope` for each, then the selection is re-resolved and persisted. Concurrent refreshes of one repository: only the latest result is applied. It reads and writes nothing in `useRepoTabs` beyond `tabs`.

- [ ] **Step 1: Failing tests** (node env, a `Map`-backed storage, `list` as a `vi.fn`):

```ts
it("groups by repository in the order of the open repositories, main worktree first");
it("leaves out bare and prunable worktrees");
it("a listing that fails keeps the group with one task carrying the error");   // tasks = [{ path: "/r", isMain: true, error: "boom" }]
it("a listing that returns nothing keeps the group with the repository itself");
it("selection: the stored path when it still exists");
it("selection: first task when nothing is stored");
it("selection: a worktree that disappears hands over to its repository's main worktree, and its sessions are disposed");
   // list → [main, wt]; select(wt); list → [main]; await refresh → selected.path === main.path; disposeScope called with wt.path
it("closing a repository removes its group, disposes each of its tasks' sessions, and reselects");
   // including a task whose path is outside the repository folder
it("select persists under SELECTED_TASK_KEY and refreshes that repository");
it("a slower earlier refresh does not overwrite a later one");
it("does not write gitwand-open-tabs");                                         // storage.setItem never called with that key
```

- [ ] **Step 2–4:** Run (fails) → implement → run (passes).
- [ ] **Step 5:** Commit: `feat(workspace): tasks per worktree, selection and refresh`.

### Task 9: keymap

**Files:** Create `src/workspace/useWorkspaceKeymap.ts`; test `src/workspace/__tests__/useWorkspaceKeymap.test.ts`.

**Interfaces — Produces:**
- `resolveTaskShortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, isMac: boolean): "next" | "prev" | null` — macOS: `metaKey && altKey && !ctrlKey && !shiftKey` with `ArrowDown` / `ArrowUp`; elsewhere: `ctrlKey && shiftKey && !altKey && !metaKey` with the same keys.
- `adjacentTask(groups: TaskGroup[], selected: string | null, dir: "next" | "prev"): string | null` — over the flattened sidebar order, wrapping; null when there is no task; the first (or last) when nothing is selected.
- `useWorkspaceKeymap(handlers: { task(dir: "next" | "prev"): void; terminal(action: Exclude<TerminalShortcut, null>): void }): void` — one `window` `keydown` listener in the **capture** phase, removed on unmount. Task shortcut → `preventDefault` + `stopPropagation` + `handlers.task`. Otherwise `resolveTerminalShortcut(e, terminalFocused.value)` → `preventDefault` + `handlers.terminal`. Ignored while a modal is open (`document.querySelector("[role=dialog]")`).

- [ ] **Step 1: Failing tests:**

```ts
expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true)).toBe("next");
expect(resolveTaskShortcut({ key: "ArrowUp", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true)).toBe("prev");
expect(resolveTaskShortcut({ key: "ArrowDown", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }, false)).toBe("next");
expect(resolveTaskShortcut({ key: "ArrowDown", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }, false)).toBeNull(); // AltGr
expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, false)).toBeNull();
expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: false, ctrlKey: false, shiftKey: false }, true)).toBeNull();
// adjacentTask over [[a, b], [c]]
expect(adjacentTask(groups, "b", "next")).toBe("c");
expect(adjacentTask(groups, "c", "next")).toBe("a");
expect(adjacentTask(groups, "a", "prev")).toBe("c");
expect(adjacentTask(groups, null, "next")).toBe("a");
expect(adjacentTask([], null, "next")).toBeNull();
```

- [ ] **Step 2–4:** Run (fails) → implement → run (passes).
- [ ] **Step 5:** Commit: `feat(workspace): next and previous task shortcuts`.

### Task 10: the shell — sidebar, Session mode, and what is around

**Files:**
- Create: `src/workspace/TaskSidebar.vue`, `TaskRow.vue`, `TaskLauncher.vue`
- Modify: `src/workspace/WorkspaceShell.vue`, the five locale files
- Test: `src/workspace/__tests__/WorkspaceShell.test.ts`

**Interfaces — Consumes:** `useTasks` (Task 8), `summarizeSessions` (7), `useWorkspaceKeymap` / `adjacentTask` (9), `TerminalSurface` (4), `openSession` (2), `dispatchTerminalShortcut` (3), `setShownScope` / `setMutationHandler` / `markRead` / `liveCount` (1), `switchInterface` (6), `useRepoTabs` (`openTab`, `closeTab`, `tabs`), `useRepoWatcher`, `pickFolder` + `registerBrowserFolderPicker`, `FolderPicker`, `SettingsPanel`, `BaseModal`, `AgentIcon`, `useTheme`.

**Behaviour (each line is one decision; rendering details are the builder's, within the mockup's "Tâche · Session" artboard and the existing tokens):**

- Layout: sidebar left (resizable by its right edge, 200–480 px, default 260, persisted under `gitwand-workspace-sidebar-width`), centre right. Centre header: the selected task's branch label and a mode bar with the single entry `workspace.modeSession`.
- `TaskSidebar` props `{ groups: TaskGroup[]; selected: string | null; summaries: Record<string, ReturnType<typeof summarizeSessions>> }`, emits `select(path)`, `new-task(repoPath)`, `close-repo(repoPath)`, `open-repo`, `settings`, `classic`. Per group: name, "+" (`workspace.newTask`), close (`workspace.closeRepo`), both with `v-tooltip`. Footer: `workspace.openRepo`, `workspace.settings`, `workspace.backToClassic`.
- `TaskRow` props `{ task: Task; selected: boolean; summary }`: branch (or `head.slice(0, 7)` when empty, or the folder name when both are empty), `AgentIcon` when `summary.agent`, the live count when > 0, the unread dot when `summary.unread && !selected`, the error text (`task.error`) in a tooltip with a warning mark. It is a `<button>`, `aria-current="true"` when selected.
- Centre, in this order: no repository open → only the `workspace.openRepo` action. Selected task with no tab → `TaskLauncher` (props `{ task }`, emits `launch(type?: TerminalTabType)`): `workspace.launchShell` and one button per agent `claude`, `codex`, `opencode`, `antigravity` (labels reuse `terminal.menuClaude` …). Otherwise the surfaces.
- Surfaces: one `<TerminalSurface>` per task whose `tabsFor(path).length > 0`, `v-for` keyed by path, `v-show` on the selected one, `:scope="task.path" :cwd="task.path" :shown="task.path === selected"`. Never `v-if` on selection. Selecting a task spawns nothing.
- On selection change: `setShownScope(path)`; `markRead` on the task's active tab; `repoWatcher.setFolderPath(task.repoPath)`. The watcher's `refs` and `worktree` events → `tasks.refresh(selected.repoPath)`.
- `window` `focus` → `tasks.refreshAll()`. No interval.
- `setMutationHandler((scope) => …)`: refresh the repository of the task whose path is `scope` (the sessions' own debounce applies).
- Keymap: `task(dir)` → `tasks.select(adjacentTask(...))`; `terminal(action)` → `dispatchTerminalShortcut(action, selected?.path ?? null, () => launch())`.
- Launch errors (`launch-error` from a surface, or a rejected `openSession` from the launcher): one dismissible error line at the top of the centre, text as `App.vue`'s `reportAgentLaunchError` (`terminal.agentOpenFailed` for agents, the message otherwise).
- Open repository: `pickFolder()` → `useRepoTabs().openTab(path)` → `tasks.refreshAll()` → select the new repository's main task. The shell registers `registerBrowserFolderPicker` with its own lazy `FolderPicker`, as `App.vue` does (~4262–4284).
- Close repository: confirm when one of its tasks has live sessions (`workspace.closeRepoConfirm`, "{0} terminal sessions will be closed."), then `useRepoTabs().closeTab(id)`; `useTasks` disposes the sessions (Task 8).
- Settings: lazy `SettingsPanel` with `:cwd="selected?.repoPath"`, `:error-log="[]"`; on `close`, `refreshSettings()`. Its other emits are ignored in this slice.
- Back to classic: when `liveCount() > 0`, confirm (`workspace.backToClassicConfirm`, "{0} terminal sessions will be closed.", confirm label `settings.preview.reload`), then `switchInterface(false)`.
- Confirm dialog: one `confirm(options): Promise<boolean>` local to the shell, rendered with `BaseModal` and `.bm-btn` buttons (never a native `confirm()`).
- `useTheme()` is called in the shell's setup unless Task 5 put it in the bootstrap.

- [ ] **Step 1: Failing tests** (`// @vitest-environment jsdom`, native `createApp` via `createGitWandApp`, `utils/backend` mocked: `gitWorktreeList` returning two worktrees for `/r1` and one for `/r2`, `terminalOpen` → incrementing ids, watcher start/stop no-ops; `gitwand-open-tabs` seeded with the two repositories):

```ts
it("lists a row per worktree under its repository, main first");
it("with no repository open, the centre holds only the open-repository action and no sidebar row");
it("a task with no session shows the launcher and opens no terminal");               // terminalOpen not called after mount + select
it("the launcher's shell button opens a session in the task's worktree");            // terminalOpen called with cwd === task.path
it("sessions keep running across a task switch and the first task's surface stays mounted, hidden");
   // open in A, select B, select A → A's surface element is the same node, terminalClose never called
it("output to a task that is not selected lights its unread dot; selecting it clears the dot");
it("the live count on a row follows the task's alive tabs");
it("Cmd+Alt+ArrowDown (mac) selects the next task even when a terminal has focus");   // dispatch keydown on the terminal host element
it("Cmd+T with the terminal focused opens a tab in the selected task, not in another");
it("closing a repository with live sessions asks first; confirming closes them and removes the group");
it("back to classic with live sessions asks first; cancelling leaves the setting and the sessions untouched");
it("a failing worktree listing shows the repository with one row carrying the error");
```

- [ ] **Step 2:** Run → fails against the placeholder.
- [ ] **Step 3:** Build the three components and the shell per the Behaviour list; add the `workspace.*` keys to the five locale files.
- [ ] **Step 4:** `pnpm vitest run src/workspace` → pass; `pnpm vue-tsc --noEmit` clean.
- [ ] **Step 5:** Commit: `feat(workspace): task sidebar and Session mode`.

### Task 11: new task

**Files:**
- Create: `src/workspace/NewTaskDialog.vue`
- Modify: `src/workspace/WorkspaceShell.vue`, the five locale files
- Test: `src/workspace/__tests__/WorkspaceShell.test.ts` (new cases)

**Interfaces:**
- Consumes: `useWorktreeCreation()` (`create(cwd, { name, kind: "task" })`, `runSetup(repoPath, cwd, created, decision)`), `registerSetupRunner`, `useWorktreeHookTrust()` (`pending`, `error`, `busy`, `answer`), `WorktreeHookTrustModal` (props `status`, `error`, `busy`; emit `answer`), `worktreeResolveBase(cwd): Promise<WorktreeBaseInfo>`, `runHookTab` (Task 2).
- Produces `NewTaskDialog`: props `{ repoName: string; baseLine: string | null; busy: boolean; error: string | null }`, emits `create(name: string)`, `cancel`. One text field (`workspace.newTaskName`), the base line under it, Create disabled while the trimmed name is empty or `busy`.

**Behaviour:**
- "+" on a repository opens the dialog and calls `worktreeResolveBase(repoPath)`; the base line is built from the result with the same keys `WorktreeManager.vue`'s `baseLine` computed uses (~line 60) — move that computed's body into a function in `src/utils/` that both import, rather than copying it. A failed resolution shows no base line and does not block creation.
- Create → `worktreeCreation.create(repoPath, { name, kind: "task" })`. `null` (cancelled at the trust prompt) closes nothing and leaves the dialog open. A throw is shown in the dialog (`error`). On success: close the dialog, `await tasks.refresh(repoPath)`, `tasks.select(created.path)`, then `worktreeCreation.runSetup(created.path, repoPath, created, decision)` — the scope of the setup tab is the **new task's path**, so it appears in the new task's surface.
- At shell setup: `registerSetupRunner((scope, cwd, path, name, hash) => runHookTab("setup", scope, cwd, path, name, hash))`.
- The shell renders `WorktreeHookTrustModal` (lazy) while `hookTrust.pending.value` is set.
- `created.warnings` (skipped `include` entries) go to the shell's error line with the existing `worktree.includeWarnings` key.

- [ ] **Step 1: Failing tests** (mock `worktreeCreate` → `{ path: "/r1.worktrees/x", branch: "task/x", name: "x", kind: "task", base: …, warnings: [], created_at: 0 }`, `worktreeHookTrustStatus`-equivalent wrapper → trusted with a `setup` hook and a hash, `worktreeRunHook` → exits 0, `worktreeResolveBase`):

```ts
it("creating a task selects it and shows its setup tab in its own surface, read-only");
   // after create: selected.path === "/r1.worktrees/x"; tabsFor("/r1.worktrees/x") has one tab of type "setup", readOnly true; no tab under "/r1"
it("cancelling at the trust prompt creates nothing and keeps the dialog open");       // status untrusted → answer("cancel") → worktreeCreate not called
it("a creation error is shown in the dialog and nothing is selected");
it("an empty or blank name cannot be submitted");
it("a base that cannot be resolved does not block creation");
```

- [ ] **Step 2–4:** Run (fails) → implement → `pnpm vitest run src/workspace src/components/__tests__` passes; `vue-tsc` clean.
- [ ] **Step 5:** Commit: `feat(workspace): create a task from the sidebar`.

### Task 12: verification and release notes

**Files:** Modify `CHANGELOG.md`, `ROADMAP.md`; `apps/desktop/map/domains.mjs` only if `v4/app-map` is merged into `main` by then.

- [ ] **Step 1:** `pnpm -r run test` from the repository root → green. `pnpm build && pnpm bundle-check` in `apps/desktop` → main chunk ≤ 1,013 KB; note the main chunk size and the workspace chunk's file name and size from `dist/assets` for the PR.
- [ ] **Step 2:** Check the chunk boundary: `grep -rnE "(from|import\\()\\s*\"[^\"]*workspace/" src --include="*.ts" --include="*.vue" | grep -v "^src/workspace/"` → only the dynamic import in `src/main.ts`. `grep -rn "App.vue" src/workspace` → nothing.
- [ ] **Step 3: `pnpm dev:web` run** (spec, Testing). Two repositories, three worktrees, an agent in each; switch tasks while output streams and check scrollback on return; unread dots; next/previous task from inside a terminal; Cmd/Ctrl+T, W, 1–9, search inside a task; create a task in a repository with a setup hook (trust prompt, setup tab); delete a selected worktree from a terminal and focus the window; close a repository; Settings; back to classic and return; then classic with the setting off: the Task 4 checklist once more. Report what was run and what was not (Tauri, Windows, Linux are not run here).
- [ ] **Step 4:** `CHANGELOG.md` → under `## [Unreleased]`, `### Added`: one entry, "Workspace preview (off by default, Settings → General → Preview): a sidebar of tasks, one per worktree of every open repository, and the selected task's terminals as the main surface. Sessions keep running when another task is selected." and under `### Changed`: the terminal keeps output received while its repository is not shown (Task 2). `ROADMAP.md` → in "v4.0.0 — The workspace", a line recording the slice as shipped behind the setting and that it replaces the terminal spike; move "sessions surviving a reload", "worktree removal from the workspace" and "multi-repository watcher" into the list of what is left if they are not there. `website/changelog.md` is updated at tag time, not here.
- [ ] **Step 5:** Commit: `docs: changelog and roadmap for the workspace preview`. Then use superpowers:requesting-code-review on the whole branch (the maintainer's rule: fix every finding and re-review the full diff, up to 10 passes) before opening the single PR to `main`.
