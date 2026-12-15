# v4 Visual Language (Git rails) — Dialogs' Frames and the Rail Windows in the Pane Implementation Plan (slice 7b)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Two parts, run separately.** This is one plan in two parts, in build order. The controller runs **Part 1** (Tasks 0–5), has it checked in `dev:web` in both themes (Task 5), and only then starts **Part 2** (Tasks 6–13). Part 1 stands on its own: if Part 2 is stopped, Part 1 can still be merged.

**Goal:** Build slice **7b** of the workspace's own visual language. It has two parts.
- **Part 1, dialogs' frames.** Every dialog the workspace opens takes the workspace's frame in both themes:
  - the panel colour, the strong border, the 14 px radius and the popover shadow on the frame;
  - the workspace's text colours;
  - a header like the pane head: an accent icon tile, a medium title and a 22 px close button;
  - the dialog's own buttons keep their levels (`bm-btn--primary|ghost|danger`).

  The dialogs: the confirm dialog, `NewTaskDialog`, `SettingsPanel`, `UpdateModal`, `WorktreeRemoveDialog`, `WorktreeHookTrustModal`, `CreateIssueModal` when it stays a modal, `SearchPalette`, `FolderPicker`, and the inner dialogs of the rail windows (Tags' retag dialog, the nested Release notes, `WorktreeRemoveDialog`).
- **Part 2, the rail windows in the pane.** Stash manager, Tags, Worktrees, Submodules, Release notes and New issue open as views of the split pane beside the task, like the Git Tree, the PR and the restore points:
  - the tile of the window on show is pressed;
  - the pane has the shared head (`.ws-pane-head`: the rail icon, the title, ✕) and the window's content below it;
  - there is no backdrop, the task stays visible, and the pane keeps its resizable width;
  - with no room beside the task, a window falls back to a modal with the workspace frame;
  - a dialog opened from inside a pane window is a real modal again.
- **The classic interface is unchanged.** Every shared component renders exactly as today when nothing is provided. Tests pin that.

**Architecture:**
- **One marker for shared components** (spec call). A new module, `src/utils/modalScope.ts`, exports `MODAL_SCOPE_KEY` (an `InjectionKey<ModalScope>`) and `type ModalScope = "modal" | "embedded"`. It holds a symbol and a type, and no CSS, so main-chunk code may import it.
  - `WorkspaceBody.vue` provides `"modal"`. It renders `.ws-root`, so every dialog the workspace opens is below it in the component tree.
  - `BaseModal.vue` and `FolderPicker.vue` read it with `inject(MODAL_SCOPE_KEY, null)`. The classic interface provides nothing, so they render as today.
  - In Part 2, the new pane host `RailWindowPane.vue` provides `"embedded"` to the window in its slot. An embedded `BaseModal` provides `"modal"` again to its own children.
- **Variables outside `.ws-root`** (spec call). A teleported dialog is a child of `<body>`. So the dark variable block, the light variable block and the token remap of `workspace/workspaceTheme.css` are declared for `.ws-root, .ws-modal`. The sheet loads with the workspace chunk, which is always loaded when a `ws-modal` exists.
- **The frame rules** for teleported dialogs live in `workspaceTheme.css` too, under `.ws-modal.base-modal-overlay` and `.ws-modal.folder-picker-overlay`. Nothing is added to `assets/main.css`, nor to the scoped styles of `BaseModal.vue` or `FolderPicker.vue`.
- **Embedded mode** (Part 2) is a switch in `BaseModal.vue`:
  - `<Teleport to="body" :disabled="embedded">`, and the overlay `div` is classed `base-modal-inline` instead of `base-modal-overlay …`;
  - no backdrop close, no focus trap, no auto-focus, no focus restore, no window-level Esc listener;
  - no `role`, no `aria-modal` and no `aria-label` on the panel;
  - its header loses the title, the title icon and the close button, and is rendered only when a subtitle or `header-actions` remains.

  Its layout comes from `RailWindowPane.vue`'s scoped `:deep()` rules, in the workspace chunk.
- **Shared files edited, and only these:**
  - `components/BaseModal.vue` (main chunk): the inject, two class bindings (Part 1), the embedded switch (Part 2). No CSS.
  - `components/FolderPicker.vue` (its own lazy chunk; Task 0 checks): the inject and two class bindings.
  - `components/CreateIssueModal.vue` (its own lazy chunk): `defineExpose({ cancel: onCancel })`, so the pane's ✕ runs the form's own Cancel (Task 11).
  - Nothing else under `src/components` or `src/composables`. The five windows, their props, emits and reads are unchanged.
- **The view model** (spec call). `usePaneView`'s `PaneView` gains the six `RailAction`s. `ToolWindows.vue` stays the window chooser and gains a `where` prop: one instance renders inside `RailWindowPane` in the pane, another at the bottom of `WorkspaceBody` for the modal fallback. `toolWindows.ts`'s `OpenWindow` gains `where: "pane" | "modal"`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), pnpm.

**Decisions:** open for the maintainer (see "Open decisions" at the end). Each has a recommendation, and the tasks below already follow it. A different answer changes only the task named in the decision.

**Spec:** `docs/superpowers/specs/2026-12-15-v4-visual-language-7b-design.md` (the addendum, binding), on top of `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`. This plan covers the whole addendum:
- "A workspace marker for shared components";
- "Variables outside `.ws-root`";
- "Rail windows as pane views": the view model, width, keyboard, one view at a time, no room, New issue;
- the constraints carried from the main spec: both themes, contrast, no pill, no added transition or animation, `tw()` strings, the app map, the classic interface unchanged, the budget.

Stash actions from the Git Tree pane are not built (the addendum's non-goal).

**Reference mockups:** none for this slice. No mockup draws a dialog or a window in the pane. Every value here comes from the existing `--ws-*` variables and the 7a pane head, and is marked "plan".

**Previous plans:**
- Slices 1–3: `docs/superpowers/plans/2026-12-14-v4-visual-language-shell-sidebar.md`.
- Slice 4: `docs/superpowers/plans/2026-12-14-v4-visual-language-centre-terminal.md`.
- Slice 5: `docs/superpowers/plans/2026-12-14-v4-visual-language-files-mode.md`.
- Slice 6: `docs/superpowers/plans/2026-12-14-v4-visual-language-integration-restore.md`.
- Slice 7a: `docs/superpowers/plans/2026-12-14-v4-visual-language-tool-rail.md`, on branch `v4-tool-rail` at eea923d4 (not yet merged into `v4`).

What they built and this plan reuses:
- the variables of `workspace/workspaceTheme.css`, the button levels, `--ws-popover-shadow` (7a), `--ws-accent-soft` with `--ws-empty-icon` (the pane-head icon tile);
- **the shared pane head** `.ws-root .ws-pane-head` / `__icon` / `__title` / `__close` (`workspaceTheme.css:327-371`), and the markup of `GitTreePane.vue:154-162` and `PrPane.vue:86-93`;
- `.ws-tree-pane`, the split pane's panel (`WorkspaceBody.vue:2154-2162`), and the inset focus-ring rule for it (`workspaceTheme.css:382-395`);
- `closePane` and its focus return to the rail tile (`WorkspaceBody.vue:933-943`);
- the CSS test helpers in `workspace/__tests__/cssRules.ts` (`strip`, `splitSelectorList`, `selectors`, `ruleBodies`, `styleOf`);
- the contrast test's `check4` and `over()` (`workspaceTheme.contrast.test.ts:266`, `:37`), the scope test (`workspaceTheme.scope.test.ts`), the edge-room test (`workspaceEdgeRoom.test.ts`, `PANE_HEAD` at line 30);
- the shell test harness (`workspace/__tests__/workspaceShellHarness.ts`, `workspaceShellMocks.ts`) and the room fake of `WorkspaceTreePane.test.ts:271-296` (a `clientWidth` spy on `.ws-centre` and a stubbed `ResizeObserver`);
- 7a's lessons:
  - a scoped rule ties with an unscoped rule of the same specificity, and a tie depends on load order, so every override here is written one class above the rule it beats;
  - a state rule is listed after its plain rule;
  - a disabled or refused control is muted by colour, never by `opacity`.

## Global Constraints

- **Branch and commits:**
  - Work on branch `v4-rail-windows` in the worktree `.worktrees/v4-rail-windows`. It was cut from `v4-tool-rail` at eea923d4, plus the spec commit 1170e7be. Deps are installed and `packages/core` is built.
  - The maintainer decides where it merges (into `v4-tool-rail` before 7a goes to `v4`, or into `v4` after it), and gives the go.
  - Run `git commit` outside the sandbox. Commit messages use a conventional prefix and carry no attribution lines.
  - Every diff command below compares with eea923d4, called **BASE**.
- **Commands, from `apps/desktop`:**
  - `pnpm vitest run <files>`;
  - `pnpm exec vue-tsc --noEmit` (`packages/core` is already built; rebuild it with `pnpm --filter @gitwand/core build` if `dist/` is missing);
  - `pnpm build && node perf/bundle-check.mjs`.
- **Main bundle** (this slice must edit `BaseModal.vue`, which is in the main chunk):
  - The baseline recorded by 7a is `index-*.js` at 1 048 821 bytes and `index-*.css` at 138 017 bytes. Task 0 re-measures both at BASE and uses the measured figures from then on.
  - **Main CSS must not grow by one byte.** No CSS is added to `BaseModal.vue`, `FolderPicker.vue` or `main.css`. `grep -l -- '--ws-' dist/assets/index-*.css` must list nothing.
  - **Main JS may grow only by** `utils/modalScope.ts` and BaseModal's inject, class bindings and embedded switch. Task 5 and Task 13 report the growth in bytes. If it goes over **600 bytes** in total, stop and report before going on.
  - Nothing else new may land in the main chunk. `RailWindowPane.vue` and the `ToolWindows.vue` changes are in the workspace chunk.
- **Total budget:** `total_max_kb` is 5339 (`perf/bundle-check.mjs:320`).
  - If the build goes over, raise it to the measured figure, as the standing authorisation allows, and report both figures.
  - Add a dated history line after the last one (`perf/bundle-check.mjs:315`): `2026-12-1x (v4 visual language, slice 7b) … KB — dialogs' frames through utils/modalScope.ts, the .ws-modal variables and frame rules, BaseModal's embedded mode, RailWindowPane and the rail windows in the pane; main JS … B (+… B: modalScope and BaseModal's switch) and main CSS … B unchanged.`
- **Workspace CSS lives in these places:**
  - `workspace/workspaceTheme.css`: the variable blocks and the remap (now `.ws-root, .ws-modal`), and the dialog frame rules;
  - `workspace/RailWindowPane.vue`'s scoped style: the pane host and the embedded window's layout (`:deep()`).
- **The classic interface is unchanged.**
  - At the end, `git diff BASE --stat -- apps/desktop/src/components apps/desktop/src/composables` lists exactly `components/BaseModal.vue`, `components/FolderPicker.vue`, `components/CreateIssueModal.vue` and test files under `components/__tests__/`.
  - Task 1 pins the classic DOM and behaviour of `BaseModal` and `FolderPicker` **before** they are edited. Those tests must pass unchanged after Part 1 and after Part 2.
  - Task 6 and Task 11 pin each rail window and `CreateIssueModal` mounted with no key: teleported, overlay, `aria-modal`, focus trap, Esc.
- **Specificity gotchas** (scoped rules carry one more attribute, so they count one class more):
  - **BaseModal's scoped rules** are (0,2,0), apart from `.base-modal--screen .base-modal__header` and `.base-modal--screen .base-modal__title` (0,3,0) (`BaseModal.vue:273-282`).
  - **`ModalCloseButton`**: `.modal-close-btn` is (0,2,0), and `:hover` and `:focus-visible` are (0,3,0) (`ModalCloseButton.vue:26-48`).
  - **`.bm-title-icon`** is unscoped (0,1,0) (`BaseModal.vue:374-384`). `.wt-modal-icon` (`WorktreeManager.vue:612`) and `.sm-modal-icon` (`SubmodulePanel.vue:293`) are scoped (0,2,0).
  - **`FolderPicker`**: `.folder-picker`, `.fp-header`, `.fp-title`, `.fp-close` are (0,2,0); `.fp-close:hover` is (0,3,0) (`FolderPicker.vue:257-302`).
  - **Frame rules** therefore start with `.ws-modal.base-modal-overlay` or `.ws-modal.folder-picker-overlay` (0,2,0), followed by the element. The panel rule is (0,3,0), the header-level rules (0,4,0), the title (0,5,0) and the close hover (0,5,0). Every one is one class above the rule it beats (table in Task 4).
  - **Embedded rules** are `.ws-rail-window[data-v] .x` (0,3,0) through `:deep()`, above BaseModal's (0,2,0). The body padding rule is written with `:not(.base-modal__body--flush)` (0,4,0), so a flush body keeps 0.
  - **The `.bm-btn` rule of AGENTS.md is untouched:** no frame rule targets `.bm-btn` or prefixes it. The buttons keep their levels through the remapped `--color-*` tokens.
- **Custom properties resolve where they are declared.** A teleported dialog inherits `color` from `<body>` as a computed value, in the classic colour. So the frame rule sets `color: var(--ws-text)` on the panel itself (Task 4).
- **Theme switch:** `<html data-theme="dark|light">` (`composables/useTheme.ts`). Dark values go on `.ws-root, .ws-modal`, light overrides on `[data-theme="light"] .ws-root, [data-theme="light"] .ws-modal`.
- **No pill radius:**
  - dialog frame: `--ws-radius-panel` (14 px). A `size="screen"` dialog (`SettingsPanel`) covers the window and keeps no border, radius or shadow;
  - title icon tile and close button: `--ws-radius-sm` (7 px). This replaces `.bm-title-icon`'s `--radius-pill` and `.fp-close`'s pill inside the workspace.
- **Reduced motion:** this slice adds no animation and no transition.
  - The existing modal animations (`bm-fade-in`, `bm-slide-in`, `fpSlideIn`) are not edited, so a teleported dialog in the workspace animates as in v3.
  - An embedded window sets `animation: none` on its panel: it is a pane, not a dialog arriving.
  - Tests check the new rules for no `transition` or `animation` other than `animation: none`.
- **Contrast:** text ≥ 4.5:1, icons and graphics ≥ 3:1, in both themes, enforced by `workspaceTheme.contrast.test.ts`. Graphics here are the close icon and the title icon tile. This slice adds no variable, so the pairs reuse existing ones (Task 3).
- **Strings:**
  - Every user-visible string goes through `tw()`, with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`. Those dictionaries are typed `Record<WorkspaceKey, string>`, so `vue-tsc` fails on a missing key.
  - Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code. `utils/modalScope.ts` imports only `vue` types.
  - This slice adds one key, `railWindow.close` (Task 9). Window titles are the v3 labels the rail already shows (`RAIL_LABEL_KEY`, `toolWindows.ts:58-65`, through `railLabel`, `WorkspaceBody.vue:1417`).
- **App map** (`apps/desktop/map/domains.mjs`):
  - `utils/modalScope.ts` goes in the `shared` domain after `utils/focusTrap.ts` (line 913), with the comment `// Part of BaseModal and FolderPicker: the workspace provides where they open.`
  - `workspace/RailWindowPane.vue` goes in the `shell` domain after `workspace/toolWindows.ts` (line 804). It also gets a `FATES` entry after `"workspace/ToolWindows.vue"` (line 1223): `"workspace/RailWindowPane.vue": { fate: "keep", note: "The split pane's frame for a rail window: the rail icon, the title, ✕, and the v3 window inline below.", reviewed: false }`.
  - The `ToolWindows.vue` `FATES` note becomes: `"Chooses the v3 window the tool rail opened (stash, tags, worktrees, submodules, release notes), in the pane or as the fallback modal."`
  - `src/__tests__/appMap.test.ts` must pass. The feature PR does not regenerate `docs/v4/app-map.md`.
- **Data: nothing new.** Each window reads what it reads today, from the task's `cwd` captured at open (`toolWindows.ts:74-79`). No new Tauri command, setting or shortcut.
- **Behaviour changes, and only these** (the addendum's amendment): where the six windows open, and what follows from it:
  - the rail's six action tiles become toggles (`aria-pressed`);
  - the fallback to a modal when there is no room;
  - the ✕ and focus return of the pane;
  - an embedded window is not a dialog for the keymap.

  Everything a window does inside stays the same.
- **Existing hooks kept** (tests and code depend on them):
  - BaseModal: `.base-modal-overlay`, `.base-modal-overlay--center|top`, `.base-modal`, `.base-modal--<size>`, `.base-modal__header|__titleblock|__titles|__title|__subtitle|__toolbar|__body|__body--flush|__body--scroll-own|__footer`, `role`, `aria-modal="true"`, `tabindex="-1"`, `.modal-close-btn`;
  - FolderPicker: `.folder-picker-overlay`, `.folder-picker` with `role="dialog"` and `aria-modal="true"`, `.fp-header`, `.fp-title`, `.fp-close`;
  - the rail: everything 7a kept (`.ws-rail`, `.ws-rail__tile`, `btn btn--icon`, `btn--disabled`, `aria-pressed` on the views, `.ws-body__rail`). The first `button[aria-pressed]` in the rail stays the Git Tree's (`WorkspaceTreePane.test.ts:102`, `WorkspacePrPane.test.ts:218`);
  - the pane: `.ws-tree-pane` on every pane root (closePane's focus check, the inset ring rule), `.ws-tree-resizer`.
- **Tests:** component tests mock `utils/backend` and the composables, as `TagsPanelHideCreate.test.ts`, `WorktreeManagerRemoveExternally.test.ts`, `CreateIssueModal.test.ts` and the shell harness do today. No test in this plan reads git.
- **Known failures** (also on BASE): `usePrPanel-prereview` (4 tests), `useReviewIntelligence` (1), and the flaky `usePrPanel-live-checks`.

### Variables added in this slice

None. The frames and the pane reuse `--ws-panel`, `--ws-inset`, `--ws-line`, `--ws-line-strong`, `--ws-text`, `--ws-text-muted`, `--ws-hover`, `--ws-accent-soft`, `--ws-empty-icon`, `--ws-popover-shadow`, `--ws-radius-panel` and `--ws-radius-sm`. Task 3 only widens the selectors that declare them.

## Review Focus

1. **Classic interface unchanged.**
   - The Task 1 pins pass unchanged at the end of Part 1 and at the end of Part 2.
   - Each window and `CreateIssueModal` mounted with no key is teleported, `aria-modal`, trapped and closed by Esc (Tasks 6 and 11).
   - `git diff BASE --stat` lists only the three shared files named above.
   - Main CSS is byte-equal, and main JS grows only by the reported bytes.
2. **No tie with a scoped rule.** Every frame and embedded rule is one class above the rule it beats. Tests: Task 4 `frame selectors are exactly these`; Task 9 `embedded rules are :deep() under .ws-rail-window`.
3. **Variables reach a teleported dialog in both themes**: the three blocks list `.ws-modal` (Task 3), and both elements carry the class (Task 2).
4. **Embedded is not a dialog.**
   - No `role`, no `aria-modal`, no trap, no window Esc. `dialogOpen()` is false with a window in the pane and true with a dialog opened from it.
   - Tests: Task 6 `embedded: inline, no dialog semantics`; Task 10 `a window in the pane does not block the keymap; a dialog from it does`.
5. **One view at a time, per task, with the right tile pressed.** Task 10 covers the rail toggle, the replacement of tree/PR/restore, a task switch and the window's own close.
6. **The fallback with no room**: the six tiles open a modal with the workspace frame, and none does nothing. Task 10 `no room: a window opens as a modal`; Task 11 `no room: the form opens as a modal`.
7. **The issue form's draft is never dropped silently.** The pane's ✕ runs the form's own Cancel, and a replaced or orphaned view leaves the form open. Task 11.
8. **Focus**: it returns to the tile on ✕ and on the window's own close, and rings are whole in the pane at 360 px (Tasks 10 and 12).

---

# Part 1 — Dialogs' frames

### Task 0: Baselines

**Files:** none modified.

- [ ] **Step 1: Bundle baselines.**
  - In the worktree, run `cd apps/desktop && pnpm build && node perf/bundle-check.mjs`.
  - Note the byte size of the main `dist/assets/index-*.js` and of `dist/assets/index-*.css`. Expected: 1 048 821 and 138 017 bytes. If they differ, use the measured figures from here on.
  - Note the total and the size of the workspace chunk (the one holding `WorkspaceBody`).
- [ ] **Step 2: Which chunk holds what.**
  - BaseModal is in main: `grep -l "base-modal-overlay" dist/assets/index-*.js` lists the main file.
  - FolderPicker is not: `grep -l "folder-picker-overlay" dist/assets/*.js` lists one file, and it is not `index-*.js`. App.vue (`App.vue:45`) and WorkspaceBody (`WorkspaceBody.vue:121`) both import it async. If it is in main, the FolderPicker bytes count against the 600-byte allowance: record it.
  - CreateIssueModal is not: `grep -l "ci-preview-empty" dist/assets/*.js` lists a file other than `index-*.js`.
- [ ] **Step 3: The dialogs the workspace opens.**
  - Run `grep -n "defineAsyncComponent\|<BaseModal" src/workspace/WorkspaceBody.vue src/workspace/*.vue | grep -v __tests__`.
  - Confirm that every dialog in the spec's list is a `BaseModal` mounted below `WorkspaceBody` (`WorkspaceBody.vue:2060-2127`): `NewTaskDialog.vue:60`, `SettingsPanel.vue:1734` (`size="screen"`), `UpdateModal.vue:86`, `WorktreeRemoveDialog.vue:94`, `WorktreeHookTrustModal.vue:39`, `CreateIssueModal.vue:177`, `header/SearchPalette.vue:205`, and the confirm at `WorkspaceBody.vue:2113`. The exception is `FolderPicker` (`FolderPicker.vue:96-98`), which has its own overlay, no Teleport, and sits inside `.ws-root`.
  - Confirm the inner dialogs are rendered **inside** their window's `BaseModal` slot. So an embedded `BaseModal`'s provide reaches them:
    - `TagsPanel.vue:305-348` (retag) and `:351-355` (Release notes), inside the BaseModal at `:187-356`;
    - `WorktreeManager.vue:470-476` (`WorktreeRemoveDialog`), inside `:329-603`.
- [ ] **Step 4: Record** the figures in the Task 1 commit message body (`Baselines: main JS … B, main CSS … B, total … KB, workspace chunk … B; FolderPicker in <chunk>`).

### Task 1: Pin the classic `BaseModal` and `FolderPicker` (before any edit)

These tests describe today's behaviour. They **pass on BASE**, and must pass unchanged after every later task. A later task may add cases next to them, but must not edit them.

**Files:**
- Create: `apps/desktop/src/components/__tests__/BaseModal.classic.test.ts` (jsdom; same `createApp` + `h()` convention as `BaseModal.focus.test.ts:18-27`).
- Modify: `apps/desktop/src/components/__tests__/FolderPicker.test.ts`. Add a `describe("FolderPicker, classic DOM")` block that reuses its `mount()` (line 26) and its backend mock (line 19).

- [ ] **Step 1: Write the tests** (`BaseModal.classic.test.ts`). Mount with no provide, through a wrapper that passes slots: default (two buttons), `footer` (one `bm-btn bm-btn--primary`), `title-icon` (a `span.bm-title-icon`), `header-actions` (one button), and `toolbar` only where named.
  - **`teleports to body, outside the mount point`**: `container.querySelector(".base-modal-overlay")` is null; `document.body.querySelector(":scope > .base-modal-overlay")` is not.
  - **`overlay and panel classes are exactly today's`**:
    - default props: overlay `className === "base-modal-overlay base-modal-overlay--center"`, panel `className === "base-modal base-modal--md"`;
    - `position: "top", size: "lg"`: `"base-modal-overlay base-modal-overlay--top"` and `"base-modal base-modal--lg"`;
    - `size: "screen"`: `"base-modal base-modal--screen"`.
  - **`panel attributes are exactly today's`**: the panel's attribute names, filtered to drop `data-v-*`, sorted, equal `["aria-label", "aria-modal", "class", "role", "tabindex"]`; `role` is `dialog` (or `alertdialog` with `role: "alertdialog"`); `aria-modal` is `"true"`; `aria-label` is the title, or `ariaLabel` when given; `tabindex` is `"-1"`.
  - **`header: title icon, title, subtitle, actions, close, in this order`**: the header's children are `.base-modal__titleblock`, the header-actions button, then `button.modal-close-btn`. The titleblock holds `span.bm-title-icon` then `.base-modal__titles` with `h2.base-modal__title` (the title) and `p.base-modal__subtitle` (the subtitle).
  - **`hideHeader removes the header; hideClose removes only the close`**.
  - **`toolbar, body and footer`**: `.base-modal__toolbar` only with the slot; `.base-modal__body` with `--flush` / `--scroll-own` from `bodyFlush` / `scrollOwn`; `footer.base-modal__footer` only with the slot.
  - **`Esc on window emits close; closable false does not`**: `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`.
  - **`a backdrop click closes, a click in the panel does not`**: dispatch `click` on the overlay, then on the panel.
  - **`focus: panel on mount, restored on unmount; Tab wraps`**. The full trap is already in `BaseModal.focus.test.ts`. This case only checks that it still runs: Tab from the last button lands on the first.
  - **`no workspace class anywhere`**: `document.body.querySelector(".ws-modal, .base-modal-inline")` is null.
- [ ] **Step 2: Write the FolderPicker cases.**
  - **`overlay and panel classes are exactly today's`**: `.folder-picker-overlay` with `className === "folder-picker-overlay"`, and `.folder-picker` with `className === "folder-picker"`, `role="dialog"`, `aria-modal="true"`.
  - **`Esc on window emits cancel`** and **`a backdrop click emits cancel`**.
  - **`no ws-modal`**.
- [ ] **Step 3: Run, expect PASS** (on unedited code). `pnpm vitest run src/components/__tests__/BaseModal.classic.test.ts src/components/__tests__/FolderPicker.test.ts src/components/__tests__/BaseModal.focus.test.ts`.
  - If a case fails, the test is wrong: fix the test, never the component.
- [ ] **Step 4: Commit.**
  - `git add apps/desktop/src/components/__tests__/BaseModal.classic.test.ts apps/desktop/src/components/__tests__/FolderPicker.test.ts`
  - Message: `test(modal): pin the classic BaseModal and FolderPicker DOM and behaviour before slice 7b`, with the Task 0 figures in the body.

### Task 2: The marker key; `BaseModal` and `FolderPicker` take `ws-modal`

**Files:**
- Create: `apps/desktop/src/utils/modalScope.ts`.
- Modify:
  - `apps/desktop/src/components/BaseModal.vue`: imports (line 2: `inject`); the script after `const { t } = useI18n();` (line 73); the overlay and panel bindings (lines 157-165);
  - `apps/desktop/src/components/FolderPicker.vue`: imports (lines 2-5); the overlay and panel (lines 97-98);
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: one `provide` beside the confirm provides (lines 143-144);
  - `apps/desktop/map/domains.mjs`: `utils/modalScope.ts` in `shared` (Global Constraints).
- Test:
  - `apps/desktop/src/components/__tests__/BaseModal.scope.test.ts` (new, jsdom);
  - more cases in `FolderPicker.test.ts`;
  - one case in `workspace/__tests__/WorkspaceNewTask.test.ts` (it already mounts the shell and reads `.base-modal`).

**Interfaces — Produces:**
```ts
// src/utils/modalScope.ts
import type { InjectionKey } from "vue";

/**
 * Where a BaseModal (or FolderPicker) opens inside the workspace:
 * - "modal": teleported to <body> as today, with the class `ws-modal` (the workspace frame);
 * - "embedded": inline in a pane of the workspace (a rail window), with no dialog semantics.
 * Nothing provided (the classic interface): the classic modal, unchanged.
 */
export type ModalScope = "modal" | "embedded";

export const MODAL_SCOPE_KEY: InjectionKey<ModalScope> = Symbol("modalScope");
```

**BaseModal (Part 1 only):**
```ts
import { computed, inject, onMounted, onUnmounted, ref } from "vue";
import { MODAL_SCOPE_KEY } from "../utils/modalScope";
// …
/** The workspace's marker: null in the classic interface, which provides nothing. */
const scope = inject(MODAL_SCOPE_KEY, null);
```
```html
<div class="base-modal-overlay" :class="[positionClass, { 'ws-modal': scope === 'modal' }]" @click.self="onBackdropClick">
  <div ref="panelRef" class="base-modal" :class="[sizeClass, { 'ws-modal': scope === 'modal' }]" …unchanged…>
```
Nothing else changes in Part 1: no CSS, no other attribute.

**FolderPicker:**
```ts
import { inject } from "vue"; // merged into the existing `vue` import (line 2)
import { MODAL_SCOPE_KEY } from "../utils/modalScope";
/** Opened inside the workspace (any scope): the workspace frame. Never embedded. */
const inWorkspace = inject(MODAL_SCOPE_KEY, null) !== null;
```
```html
<div class="folder-picker-overlay" :class="{ 'ws-modal': inWorkspace }" @click.self="$emit('cancel')">
  <div class="folder-picker" :class="{ 'ws-modal': inWorkspace }" role="dialog" aria-modal="true" …>
```

**WorkspaceBody:** `provide(MODAL_SCOPE_KEY, "modal");` after line 144, with the comment `// Every dialog opened below the workspace takes its frame (BaseModal, FolderPicker).`

- [ ] **Step 1: Write the failing tests.**
  - `BaseModal.scope.test.ts`, mounting through `app.provide(MODAL_SCOPE_KEY, …)`:
    - **`modal: overlay and panel carry ws-modal, and everything else is as classic`**: overlay `className === "base-modal-overlay base-modal-overlay--center ws-modal"`, panel `"base-modal base-modal--md ws-modal"`; still a child of body; `aria-modal="true"`, `role="dialog"`; Esc emits close.
    - **`no provide: no ws-modal`** (the Task 1 pin covers it too).
    - **`a nested BaseModal under a modal one is modal too`**: the outer default slot renders an inner `BaseModal`. Two overlays are children of body, and both have `ws-modal`.
  - `FolderPicker.test.ts`: **`inside the workspace: overlay and panel carry ws-modal`** (`app.provide(MODAL_SCOPE_KEY, "modal")`), and also with `"embedded"` (FolderPicker is never inline).
  - `WorkspaceNewTask.test.ts`: **`the new-task dialog opens with the workspace frame`**: after opening it as the file's existing cases do, `.base-modal` has `ws-modal`, and so does its `.base-modal-overlay`.
  - Source rule (in `BaseModal.scope.test.ts`): **`modalScope.ts holds a symbol and a type only`**. Its source has no `import` other than `import type … from "vue"`, and no `.css`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/components/__tests__/BaseModal.scope.test.ts src/components/__tests__/FolderPicker.test.ts src/workspace/__tests__/WorkspaceNewTask.test.ts`.
- [ ] **Step 3: Implement.** Add the app-map entry.
- [ ] **Step 4: Run, expect PASS.** Also run:
  - the Task 1 pins, unchanged: `pnpm vitest run src/components/__tests__/BaseModal.classic.test.ts src/components/__tests__/BaseModal.focus.test.ts`;
  - `pnpm vitest run src/__tests__/appMap.test.ts src/components/__tests__/CommitReviewModal.test.ts src/components/__tests__/SecretsFindingsModal.test.ts src/components/__tests__/RestackDialog.test.ts` (they read `.base-modal`);
  - `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/utils/modalScope.ts apps/desktop/src/components/BaseModal.vue apps/desktop/src/components/FolderPicker.vue apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/map/domains.mjs apps/desktop/src/components/__tests__ apps/desktop/src/workspace/__tests__/WorkspaceNewTask.test.ts`
  - Message: `feat(modal): a workspace marker; BaseModal and FolderPicker take ws-modal inside the workspace`

### Task 3: The variables and the remap on `.ws-modal`

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`:
  - line 10, `.ws-root {` → `.ws-root,\n.ws-modal {`;
  - line 128, `[data-theme="light"] .ws-root {` → `[data-theme="light"] .ws-root,\n[data-theme="light"] .ws-modal {`;
  - line 233, `.ws-root {` (the remap) → `.ws-root,\n.ws-modal {`;
  - the header comment (lines 1-8): add `A teleported dialog of the workspace (class ws-modal, set by BaseModal and FolderPicker through utils/modalScope.ts) is outside .ws-root, so the variables and the remap are declared for it too.`
- Test:
  - `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`: `blockVars` (lines 14-24), `themeVars` (lines 26-35), the focus-ring remap case (lines 527-534);
  - `apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts`: `inScope` (line 33), the remap case (lines 85-100).

- [ ] **Step 1: Write the failing tests.**
  - `workspaceTheme.contrast.test.ts`:
    - `blockVars(source, selector)` takes the **selector list** and matches a rule whose `splitSelectorList(head)` equals it exactly, in order. Callers pass `[".ws-root", ".ws-modal"]` and `['[data-theme="light"] .ws-root', '[data-theme="light"] .ws-modal']`. Define `const DARK = [".ws-root", ".ws-modal"]` and `const LIGHT = ['[data-theme="light"] .ws-root', '[data-theme="light"] .ws-modal']`, and replace every literal call (lines 27, 28, 299, 365, 370, 410, 415, 436, 457, 468, 473, 528, 529).
    - **`the variables reach a teleported dialog`**: exactly one rule declares `--ws-panel` with the selector list `DARK`, and exactly one with `LIGHT`. No other rule declares a `--ws-` variable apart from the slice 4 terminal rule read at line 492.
    - The focus-ring case (line 532) expects `remap.map((m) => splitSelectorList(m[1].trim()))` to equal `[[".ws-root", ".ws-modal"]]`.
    - **`slice 7b frame pairs meet their minimum, both themes`** (`it.each` over theme × `SLICE7B`, through `check4`):
      ```ts
      const SLICE7B: Array<[fg: string, bg: string, min: number, under?: string]> = [
        ["--ws-text", "--ws-panel", TEXT], ["--ws-text-muted", "--ws-panel", TEXT],     // title, subtitle
        ["--ws-text-muted", "--ws-panel", GRAPHIC], ["--ws-text", "--ws-hover", GRAPHIC, "--ws-panel"], // close, close hover
        ["--ws-empty-icon", "--ws-accent-soft", GRAPHIC, "--ws-panel"],                // title icon tile
        ["--ws-text", "--ws-inset", TEXT], ["--ws-text-muted", "--ws-inset", TEXT],     // toolbar strip
      ];
      ```
  - `workspaceTheme.scope.test.ts`:
    - `inScope` accepts `.ws-modal` as a root: `/^(\[data-theme="light"\] )?\.ws-(root|modal)(?![\w-])/.test(s) || /^\.btn\.ws-btn--/.test(s)`;
    - **`the scope check rejects look-alike class names`** (line 79) gains `.ws-modalx`, `.ws-modal-foo .x` and `.x .ws-modal` as rejected, and `.ws-modal.base-modal-overlay .base-modal` as accepted;
    - the remap case reads `ruleBodies(css, ".ws-modal")` as well as `ruleBodies(css, ".ws-root")`, and expects no missing alias in either.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Implement** the three selector changes and the comment. No value changes.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceShellFrame.test.ts src/workspace/__tests__/workspaceButtons.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts`
  - Message: `feat(workspace): the --ws-* variables and the token remap reach teleported dialogs (.ws-modal)`

### Task 4: The dialog frame rules

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`. Add a `/* Dialogs of the workspace (slice 7b) … */` block after the `.ws-popover` block (line 380), before the edge-ring comment (line 382).
- Test: `apps/desktop/src/workspace/__tests__/workspaceDialogFrame.test.ts` (new, node; reads the sheet with `strip`, `selectors`, `ruleBodies`).

**Rules, in this order** (P = `.ws-modal.base-modal-overlay`, Q = `.ws-modal.folder-picker-overlay`; the specificity of each, and what it beats):

| # | Selector | Spec. | Declarations | Beats |
|---|---|---|---|---|
| F1 | `P .base-modal` | (0,3,0) | `background: var(--ws-panel); border: 1px solid var(--ws-line-strong); border-radius: var(--ws-radius-panel); box-shadow: var(--ws-popover-shadow); color: var(--ws-text)` | `.base-modal` (0,2,0) |
| F2 | `P .base-modal--screen` | (0,3,0) | `border: none; border-radius: 0; box-shadow: none` | F1, by order (same specificity, same sheet, listed after) |
| F3 | `P .base-modal .base-modal__header` | (0,4,0) | `gap: 8px; padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5); border-bottom: 1px solid var(--ws-line)` | `.base-modal--screen .base-modal__header` (0,3,0) |
| F4 | `P .base-modal:not(.base-modal--screen) .base-modal__title` | (0,5,0) | `font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); letter-spacing: normal; color: var(--ws-text)` | `.base-modal__title` (0,2,0); the screen title keeps its size |
| F5 | `P .base-modal .base-modal__subtitle` | (0,4,0) | `color: var(--ws-text-muted)` | (0,2,0) |
| F6 | `P .base-modal .base-modal__toolbar` | (0,4,0) | `background: var(--ws-inset); border-bottom: 1px solid var(--ws-line)` | (0,2,0) |
| F7 | `P .base-modal .base-modal__footer` | (0,4,0) | `background: var(--ws-panel); border-top: 1px solid var(--ws-line)` | (0,2,0) |
| F8 | `P .base-modal :is(.bm-title-icon, .wt-modal-icon, .sm-modal-icon)` | (0,4,0) | `width: 22px; height: 22px; border-radius: var(--ws-radius-sm); background: var(--ws-accent-soft); color: var(--ws-empty-icon)` | `.bm-title-icon` (0,1,0), `.wt-modal-icon` / `.sm-modal-icon` (0,2,0) |
| F9 | `P .base-modal :is(.bm-title-icon, .wt-modal-icon, .sm-modal-icon) svg` | (0,4,1) | `width: 14px; height: 14px` | the `svg` width attribute |
| F10 | `P .base-modal .modal-close-btn` | (0,4,0) | `width: 22px; height: 22px; border-radius: var(--ws-radius-sm); background: transparent; color: var(--ws-text-muted)` | `.modal-close-btn` (0,2,0) |
| F11 | `P .base-modal .modal-close-btn svg` | (0,4,1) | `width: 16px; height: 16px` | the `svg` width attribute (22) |
| F12 | `P .base-modal .modal-close-btn:hover` | (0,5,0) | `background: var(--ws-hover); color: var(--ws-text)` | `.modal-close-btn:hover` (0,3,0) |
| G1 | `Q .folder-picker` | (0,3,0) | as F1 | `.folder-picker` (0,2,0) |
| G2 | `Q .fp-header` | (0,3,0) | `padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5); border-bottom: 1px solid var(--ws-line)` | (0,2,0) |
| G3 | `Q .fp-title` | (0,3,0) | as F4's declarations | (0,2,0) |
| G4 | `Q .fp-close` | (0,3,0) | as F10's declarations | (0,2,0) |
| G5 | `Q .fp-close:hover` | (0,4,0) | as F12's declarations | `.fp-close:hover` (0,3,0) |

Notes:
- The header's 6 px right padding leaves the close button's 2 px ring at a 2 px offset its 4 px of room. This is the pane head's own padding (`PANE_HEAD`).
- The focus ring of the close button stays `ModalCloseButton`'s own (`:focus-visible`, `--color-focus-ring`, which maps to `--ws-focus` inside `.ws-modal`). No outline rule is added.
- No `--color-` token, no hex value, no pill, no `transition`, no `animation`. The overlay (its backdrop and blur) is not restyled.
- `.bm-btn` and its modifiers are not targeted.

- [ ] **Step 1: Write the failing tests** (`workspaceDialogFrame.test.ts`).
  - **`frame selectors are exactly these, in this order`**: the selectors of the block, read between its opening comment and the edge-ring comment, equal the 17 rows of the table in order.
  - **`every frame rule starts at .ws-modal and an overlay`**: each selector matches `/^\.ws-modal\.(base-modal|folder-picker)-overlay /`.
  - **`the frame is the panel, the strong border, the 14 px radius and the popover shadow`**: F1 and G1 bodies have exactly those four values and `color: var(--ws-text)`.
  - **`a whole-window dialog keeps no frame`**: F2 sets `border: none`, `border-radius: 0`, `box-shadow: none`, and is listed after F1.
  - **`the header is the pane head's`**: F3 and G2 padding equals `PANE_HEAD` (import it from `workspaceEdgeRoom.test.ts`, or redeclare it with a comment pointing there), and every side is ≥ 4 px.
  - **`the close and the title icon are 22 px tiles, never pills`**: F8, F10 and G4 use `var(--ws-radius-sm)`; no rule of the block contains `--radius-pill`, `9999px` or `50%`.
  - **`hovers come after their base`**: the F12 index is greater than F10's, and G5's greater than G4's.
  - **`no .bm-btn rule`**: no selector of the sheet contains `bm-btn`.
  - **`colours are workspace variables only`**: no `--color-` and no `#` in the block's bodies.
  - **`no transition or animation`** in the block.
  - The scope test of Task 3 covers the block (every selector starts at `.ws-modal`).
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceDialogFrame.test.ts`.
- [ ] **Step 3: Implement.** Open the block with this comment: `Dialogs the workspace opens: BaseModal and FolderPicker carry ws-modal (utils/modalScope.ts). Each rule is one class above the scoped rule it beats (a tie would depend on load order). The frame of a popover, the head of a pane; the dialogs' buttons keep their levels. A whole-window dialog (size screen) keeps no frame.`
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts src/workspace/__tests__/workspaceTheme.contrast.test.ts src/components/__tests__/BaseModal.classic.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceDialogFrame.test.ts`
  - Message: `feat(workspace): dialogs opened by the workspace take its frame and the pane head`

### Task 5: Part 1 checks, bundle and `dev:web` QA (the checkpoint before Part 2)

**Files:** none, unless QA finds a defect. A fix goes in the task that owns the rule, with a test, and its own commit.

- [ ] **Step 1: Checks.**
  - `pnpm exec vue-tsc --noEmit` gives no error.
  - `pnpm vitest run` (the whole desktop suite) passes, except the known failures (Global Constraints).
- [ ] **Step 2: Bundle and shared code.**
  - Run `pnpm build && node perf/bundle-check.mjs`.
  - Main CSS has exactly Task 0's byte size. `grep -l -- '--ws-' dist/assets/index-*.css` lists nothing.
  - Main JS: record the growth over Task 0 (expected: well under 200 B for the key and two class bindings). If it is over 600 B, stop and report.
  - `git diff BASE --stat -- apps/desktop/src/components apps/desktop/src/composables` lists only `BaseModal.vue`, `FolderPicker.vue` and `components/__tests__/*`.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA, Part 1.**
  - **Setup:** run `pnpm dev:web` outside the sandbox, with the workspace preview on. Open `devlint/gitwant-git-tests`, seeded through `localStorage`, with at least two tasks.
  - Do it in **dark**, then in **light**.
  - Open each dialog and check the frame: the panel colour, the strong border, the 14 px radius, the shadow, workspace text colours, the header (a 22 px accent icon tile where the dialog has one, the medium title, the 22 px ✕), and the buttons at their levels:
    - the confirm dialog (Archive a task with live sessions, or Close repository);
    - `NewTaskDialog` (the sidebar's +);
    - `SettingsPanel` (the whole window, no frame, the pane-head header);
    - `SearchPalette` (⌘K);
    - `FolderPicker` (Open repository, the browser picker);
    - `WorktreeRemoveDialog` (archive a task with a worktree);
    - the issue form (⌘⇧I: a modal, decision 2);
    - the five rail windows, still modals in Part 1, and their inner dialogs: Tags → Retag, Tags → Release notes;
    - if they can be reached on the QA repository: `UpdateModal` and `WorktreeHookTrustModal`. Otherwise list them as owed.
  - Check, for each one, that Esc and the backdrop still close it, Tab stays inside, and the focus returns where it was.
  - **Classic interface** (Settings → back to classic): open the confirm dialog, Settings, the palette, the five windows and the folder picker. They look as before in both themes.
  - **Contrast spot-checks** with the devtools picker: the light close icon, the light title icon tile, the subtitle.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Report to the controller** (no commit unless a fix was made): the figures, the QA list with what was reached and what is owed, the screenshots. **Part 2 starts only after the controller's go.**

---

# Part 2 — The rail windows in the pane

### Task 6: `BaseModal` embedded mode

**Files:**
- Modify: `apps/desktop/src/components/BaseModal.vue`: imports (line 2: `provide`); the script after the Task 2 `scope` line; `onBackdropClick` (lines 83-85); `onPanelKeyDown` (line 109); `onMounted` (lines 130-145); `onUnmounted` (lines 147-152); the template (lines 155-210).
- Test:
  - more cases in `apps/desktop/src/components/__tests__/BaseModal.scope.test.ts`;
  - `apps/desktop/src/components/__tests__/railWindowsScope.test.ts` (new, jsdom): the five windows, classic and embedded.

**Script:**
```ts
/** A rail window shown in a workspace pane: inline, with no dialog semantics. */
const embedded = scope === "embedded";
// A dialog opened from inside an embedded window is a real modal again (with the workspace frame).
if (embedded) provide(MODAL_SCOPE_KEY, "modal");

function onBackdropClick() {
  if (!embedded) requestClose();
}
// onPanelKeyDown, first line:
if (e.key !== "Tab" || !props.trapFocus || embedded || e.defaultPrevented) return;
// onMounted, first line: no window Esc, no focus steal or restore inside a pane.
if (embedded) return;
// onUnmounted, first line:
if (embedded) return;
```

**Template:**
```html
<Teleport to="body" :disabled="embedded">
  <div
    :class="embedded ? 'base-modal-inline' : ['base-modal-overlay', positionClass, { 'ws-modal': scope === 'modal' }]"
    @click.self="onBackdropClick"
  >
    <div
      ref="panelRef"
      class="base-modal"
      :class="[sizeClass, { 'ws-modal': scope === 'modal' }]"
      :role="embedded ? undefined : role"
      :aria-modal="embedded ? undefined : 'true'"
      :aria-label="embedded ? undefined : ariaLabel || title || undefined"
      tabindex="-1"
      @keydown="onPanelKeyDown"
    >
      <!-- Embedded: the pane draws the title, the icon and ✕; a subtitle or header actions stay. -->
      <header v-if="!hideHeader && (!embedded || subtitle || $slots['header-actions'])" class="base-modal__header">
        <slot name="header">
          <div class="base-modal__titleblock">
            <slot v-if="!embedded" name="title-icon" />
            <div class="base-modal__titles">
              <h2 v-if="title && !embedded" class="base-modal__title">{{ title }}</h2>
              <p v-if="subtitle" class="base-modal__subtitle">{{ subtitle }}</p>
            </div>
          </div>
        </slot>
        <slot name="header-actions" />
        <ModalCloseButton v-if="!hideClose && !embedded" @click="requestClose" />
      </header>
      …toolbar, body and footer unchanged…
```
- The class `base-modal-inline` has no rule in `BaseModal.vue`. Its layout comes from `RailWindowPane.vue` (Task 9). A classic overlay class is never on an inline window, so no scoped overlay rule (`position: fixed`, backdrop, blur, fade) applies to it.
- **Header:** the spec leaves the choice to the builder. This plan **hides the title, the title icon and ✕ in favour of the pane's own `.ws-pane-head`**, and keeps the subtitle and the `header-actions` as a strip below it (spec contradiction 1).

- [ ] **Step 1: Write the failing tests.**
  - `BaseModal.scope.test.ts`, with `app.provide(MODAL_SCOPE_KEY, "embedded")`:
    - **`embedded: inline, no dialog semantics`**:
      - `container.querySelector(".base-modal-inline > .base-modal")` exists, and `document.body.querySelector(":scope > .base-modal-overlay")` is null;
      - the panel has no `role`, no `aria-modal`, no `aria-label`, and no `ws-modal`;
      - `document.querySelector("[role=dialog], [role=alertdialog]")` is null.
    - **`embedded: no Esc, no backdrop, no trap, no focus steal`**:
      - a window Escape emits nothing;
      - a click on `.base-modal-inline` emits nothing;
      - Tab from the last button is not prevented (`defaultPrevented` false);
      - the focus is unchanged after mount, with `autoFocus` left at its default;
      - an element focused before unmount keeps the focus after it.
    - **`embedded: the header keeps the subtitle and the actions only`**: with title, subtitle, a `title-icon` and a `header-actions` button, the header has no `h2`, no `.bm-title-icon`, no `.modal-close-btn`, and has the subtitle and the button.
    - **`embedded: no header at all when only a title is left`** (title only, no subtitle, no actions): no `.base-modal__header`.
    - **`embedded: toolbar, body and footer render as usual`**.
    - **`a BaseModal inside an embedded one is a modal`**: the outer default slot holds an inner `BaseModal` (title "Inner"). The inner one is a child of body, has `ws-modal`, `aria-modal="true"`, and Esc emits its own close, not the outer's.
  - `railWindowsScope.test.ts`:
    - Mock `../../utils/backend` with each window's mount-time reads:
      - `gitStashList` → `[]`;
      - `gitListTags` → `[]`, `gitRemoteInfo` → `null`, `gitUnpushedTags` → `[]`;
      - `gitWorktreeRepair` → `undefined`, `gitWorktreeList` → `[]`, `gitWorktreeStatusAll` → as `WorktreeManagerRemoveExternally.test.ts:5-20` does;
      - `gitSubmoduleList` → `[]`;
      - `getGitBranches` → `[]`, `gitExec` → `{ exitCode: 0, stdout: "" }`.

      Mock `../../composables/useI18n` as `TagsPanelHideCreate.test.ts:13-15` does. If a window reads something else at mount, mock it as that window's existing test does.
    - `it.each` over `[StashManager, TagsPanel, WorktreeManager, SubmodulePanel, ReleaseNotesModal]`, each with `{ cwd: "/repo" }` (and `branches: []` for the worktree manager):
      - **`classic (no provide): teleported, aria-modal, trapped, Esc closes`**:
        - one `.base-modal-overlay` child of body, no `ws-modal`;
        - the panel has `role="dialog"` and `aria-modal="true"`;
        - a window Escape makes the window emit `close`;
        - the header has its `h2` and `.modal-close-btn`;
      - **`embedded: inline in the host, no dialog`**:
        - mount inside a `div` with `app.provide(MODAL_SCOPE_KEY, "embedded")`;
        - `.base-modal-inline` is inside the host, and no overlay is a child of body;
        - no `[role=dialog]`;
        - a window Escape emits nothing;
        - the header-actions of the stash manager, worktree manager and submodule panel are still there (their first button).
    - **`Tags: the retag dialog from an embedded panel is a modal`**:
      - with `gitListTags` → one tag, trigger the retag entry as the panel's own UI does (its `retagDialog` opener; read `TagsPanel.vue` for the button's class);
      - a `.base-modal-overlay.ws-modal` child of body appears with `aria-modal="true"`, while the panel stays inline.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/components/__tests__/BaseModal.scope.test.ts src/components/__tests__/railWindowsScope.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run:
  - the pins, unchanged: `pnpm vitest run src/components/__tests__/BaseModal.classic.test.ts src/components/__tests__/BaseModal.focus.test.ts src/components/__tests__/FolderPicker.test.ts`;
  - `pnpm vitest run src/components/__tests__/TagsPanelHideCreate.test.ts src/components/__tests__/StashManager-date.test.ts src/components/__tests__/WorktreeManagerRemoveExternally.test.ts src/components/__tests__/CommitReviewModal.test.ts src/workspace/__tests__/WorkspaceNewTask.test.ts`;
  - `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/components/BaseModal.vue apps/desktop/src/components/__tests__/BaseModal.scope.test.ts apps/desktop/src/components/__tests__/railWindowsScope.test.ts`
  - Message: `feat(modal): BaseModal embedded mode, inline with no dialog semantics; dialogs opened from it are modals`

### Task 7: The view model — six window views, `where` on the open window

**Files:**
- Modify:
  - `apps/desktop/src/workspace/usePaneView.ts`: the `PaneView` type (line 7), a type guard, the header comment (lines 1-4);
  - `apps/desktop/src/workspace/toolWindows.ts`: `OpenWindow` (lines 19-25), `ToolWindowDeps` (lines 27-50), `show` / `close` (lines 74-83), a new `hide`, the returned object (lines 170-177).
- Test: more cases in `usePaneView.test.ts` and `toolWindows.test.ts`. The case at `toolWindows.test.ts:70-74` expects `where: "modal"` in its `toEqual`.

**Interfaces — Produces:**
```ts
// usePaneView.ts
import { RAIL_ACTIONS, type RailAction } from "./toolRail";
/** The Git Tree, the task's PR, its restore points, or one of the rail's windows (slice 7b). */
export type PaneView = "tree" | "pr" | "restore" | RailAction;
/** A rail window (stash, tags, worktrees, submodules, issue, release notes), not one of the three views. */
export function isWindowView(v: PaneView | null): v is RailAction {
  return v !== null && (RAIL_ACTIONS as readonly string[]).includes(v);
}
```
```ts
// toolWindows.ts
export interface OpenWindow {
  action: WindowAction;
  cwd: string;
  repoPath: string;
  /** In the split pane beside its task (embedded), or the modal fallback when the pane had no room. */
  where: "pane" | "modal";
}
export interface ToolWindowDeps {
  // …unchanged…
  /** A window closed itself or was closed by a handler (not hidden by a task switch): the pane's view goes with it. */
  closed(w: OpenWindow): void;
}
function show(action: WindowAction, task: Task, where: OpenWindow["where"] = "modal"): void;
/** Closed by the user or a handler: `deps.closed` is told. */
function close(): void;
/** Taken off screen without closing (the pane switched task or view, or lost its room): nothing is told. */
function hide(): void;
```
- `close()` reads `open.value`, sets it to null, then calls `deps.closed(w)` when a window was open.
- `hide()` only sets `open.value = null`.
- `leaveTo`, `worktreeRemove` and `worktreeCreated` keep calling `close()`, so the pane's view closes with them, as the modal did.

- [ ] **Step 1: Write the failing tests.**
  - `usePaneView.test.ts`:
    - **`a window view replaces a view, and a view replaces a window`**: `togglePaneView("/a", "tree")`, then `togglePaneView("/a", "stash")` gives `"stash"`, then `togglePaneView("/a", "pr")` gives `"pr"`;
    - **`the shown window's toggle closes it`**;
    - **`isWindowView`**: true for the six `RAIL_ACTIONS`, false for `tree`, `pr`, `restore` and `null`.
  - `toolWindows.test.ts`:
    - **`show defaults to modal, and keeps where`**: `w.show("stash", A)` gives `where: "modal"`; `w.show("tags", A, "pane")` gives `where: "pane"`;
    - **`close tells closed with the window; hide does not`**;
    - **`a handler that leaves to a task tells closed`** (`worktreeOpenTab`): `deps.closed` called once with the open window, before `deps.selectTask`;
    - **`worktreeRemove and worktreeCreated (open) tell closed`**;
    - **`close with nothing open tells nothing`**;
    - `fakeDeps()` gains `closed: vi.fn()`.
  - The existing cases pass, the one at line 70 with `where: "modal"` added.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/usePaneView.test.ts src/workspace/__tests__/toolWindows.test.ts`.
- [ ] **Step 3: Implement.** In `WorkspaceBody.vue`, pass a temporary `closed: () => {}` to `createToolWindows` (`WorkspaceBody.vue:1472-1488`), so `vue-tsc` passes. Task 10 wires it.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm exec vue-tsc --noEmit` and `pnpm vitest run src/workspace/__tests__/WorkspaceTreePane.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/usePaneView.ts apps/desktop/src/workspace/toolWindows.ts apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/__tests__/usePaneView.test.ts apps/desktop/src/workspace/__tests__/toolWindows.test.ts`
  - Message: `feat(workspace): the six rail windows as pane views; an open window knows where it shows`

### Task 8: The rail's action tiles are toggles

**Files:**
- Modify: `apps/desktop/src/workspace/ToolRail.vue`:
  - the `pressed` prop type (line 30);
  - the views' button (lines 117-132): add `:data-rail="v"`;
  - the actions' button (lines 134-148): add `:aria-pressed` and `:data-rail="a"`;
  - the header comment (lines 2-11): the action tiles toggle their window in the pane.
- Test: more cases in `apps/desktop/src/workspace/__tests__/toolRailComponent.test.ts` (its `pressedRef` type at line 21 widens).

**Markup:**
```html
<button v-for="v in RAIL_VIEWS" … :data-rail="v" …unchanged…>
<button v-for="a in actions" … :aria-pressed="pressed[a] === true ? 'true' : 'false'" :data-rail="a" …unchanged…>
```
- `pressed?: Partial<Record<RailView | RailAction, boolean>>`.
- No CSS change: 7a's `.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled)` rule already fills a pressed tile.
- The search button gets neither attribute.

- [ ] **Step 1: Write the failing tests.**
  - **`each action tile follows pressed[action]`**: with `pressed: { tags: true }`, the tags tile has `aria-pressed="true"`, the others `"false"`; a click still emits `run("tags")`.
  - **`every tile names its view or action`**: `data-rail` is `tree`, `pr`, `restore`, then the visible actions in `RAIL_ACTIONS` order. The search button has none.
  - **`the views come first among the pressed buttons`**: `querySelectorAll("button[aria-pressed]")[0]` is the tree tile (the shell tests rely on it).
  - **`a disabled rail shows no tile pressed`** is the shell's rule (`railPressed`, Task 10). Here, check only that `aria-pressed` follows the prop while `btn--disabled` is set.
  - The existing cases pass unchanged (the arrow order, the tab stop, the tooltips, the 7a style rules).
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/toolRailComponent.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/toolRailActions.test.ts src/workspace/__tests__/WorkspaceTreePane.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/ToolRail.vue apps/desktop/src/workspace/__tests__/toolRailComponent.test.ts`
  - Message: `feat(workspace): the rail's window tiles are toggles, pressed while their window is in the pane`

### Task 9: `RailWindowPane.vue` — the pane's frame for a window; `ToolWindows` in two places

**Files:**
- Create: `apps/desktop/src/workspace/RailWindowPane.vue`.
- Modify:
  - `apps/desktop/src/workspace/ToolWindows.vue`: a `where` prop; `open` filtered by it (lines 20-28); the header comment (lines 2-9);
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`: `railWindow.close`, after `"pr.close"`;
  - `apps/desktop/map/domains.mjs`: the file in `shell`, its `FATES` entry, and the `ToolWindows.vue` note (Global Constraints).
- Test:
  - `apps/desktop/src/workspace/__tests__/RailWindowPane.test.ts` (new, jsdom);
  - more cases in `toolWindows.test.ts` (the `ToolWindows` mount at lines 76-99 passes `where: "modal"`).

**Interfaces — Produces:**
```ts
// RailWindowPane.vue
defineProps<{
  /** The window on show: one of the six rail actions. */
  action: RailAction;
  /** Its title: v3's own label, as the rail's tooltip names it. */
  title: string;
}>();
defineEmits<{ close: [] }>();
provide(MODAL_SCOPE_KEY, "embedded");
// Default slot: the window (a ToolWindows instance, or CreateIssueModal).
```
```ts
// ToolWindows.vue
const props = defineProps<{
  windows: ToolWindows;
  branches: GitBranch[];
  updates: Record<string, number>;
  /** Which open window this instance renders: the pane's (embedded) or the fallback modal. */
  where: "pane" | "modal";
}>();
const open = computed(() => (props.windows.open.value?.where === props.where ? props.windows.open.value : null));
```

**Markup** (`RailWindowPane.vue`):
```html
<section class="ws-rail-window" :data-window="action" :aria-label="title">
  <header class="ws-rail-window__head ws-pane-head">
    <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon :name="RAIL_ICON[action]" :size="14" /></span>
    <h2 class="ws-rail-window__title ws-pane-head__title">{{ title }}</h2>
    <button type="button" class="btn btn--icon ws-rail-window__close ws-pane-head__close"
            :aria-label="tw('railWindow.close', title)" :title="tw('railWindow.close', title)" @click="emit('close')">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
      </svg>
    </button>
  </header>
  <div class="ws-rail-window__body"><slot /></div>
</section>
```
- The caller's `class="ws-tree-pane"` falls through to the root.
- The section is not focusable. Esc in it does nothing global: no key handler.

**Values** (scoped; "plan"):
- `.ws-rail-window`: `display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%`.
- `.ws-rail-window__body`: `flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-x: auto; overflow-y: hidden`. A window wider than the pane scrolls sideways inside it.
- The embedded window (`:deep()`, each (0,3,0) once scoped; order as listed):
  - `.ws-rail-window :deep(.base-modal-inline)`: `flex: 1; min-height: 0; display: flex; flex-direction: column`;
  - `.ws-rail-window :deep(.base-modal)`: `flex: 1; width: auto; min-width: 0; min-height: 0; max-height: none; background: transparent; border: none; border-radius: 0; box-shadow: none; animation: none; color: var(--ws-text)`. This beats `.base-modal--lg` / `--2x` / `--xl` widths and the 85 vh / 92 vh caps;
  - `.ws-rail-window :deep(.base-modal__header)`: `flex-wrap: wrap; gap: 6px 8px; padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5); border-bottom: 1px solid var(--ws-line)`;
  - `.ws-rail-window :deep(.base-modal__subtitle)`: `color: var(--ws-text-muted)`;
  - `.ws-rail-window :deep(.base-modal__toolbar)`: `padding: var(--space-3) var(--space-5); background: var(--ws-inset); border-bottom: 1px solid var(--ws-line)`;
  - `.ws-rail-window :deep(.base-modal__body:not(.base-modal__body--flush))`: `padding: var(--space-5)` ((0,4,0); a flush body keeps 0);
  - `.ws-rail-window :deep(.base-modal__footer)`: `flex-wrap: wrap; padding: var(--space-3) var(--space-5); background: var(--ws-panel); border-top: 1px solid var(--ws-line)`.
- The per-window min-widths of Task 12, if any, go after these, as `.ws-rail-window[data-window="<action>"] :deep(.base-modal) { min-width: <measured>px }`.
- No `--color-` token, no pill, no transition. The only animation value is `animation: none`.
- No scoped rule for `.ws-rail-window__head`, `__title` or `__close`: the shared `.ws-pane-head` rules draw them (7a's tie lesson).

**Strings:**

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `railWindow.close` | `"Close {0}"` | `"Fermer {0}"` | `"Cerrar {0}"` | `"Fechar {0}"` | `"关闭{0}"` |

- [ ] **Step 1: Write the failing tests.**
  - `RailWindowPane.test.ts` (mount with a slot holding a real `BaseModal` titled "Stash" with a subtitle, one `header-actions` button and a footer):
    - **`the shared head: the rail icon, the title, ✕`**: `header.ws-pane-head` holds `.ws-pane-head__icon` (`aria-hidden`, an `svg.tool-icon`), then `h2.ws-pane-head__title` with the title, then the close button with `aria-label` = `tw("railWindow.close", title)`. A click emits `close`.
    - **`the window below is embedded`**: `.ws-rail-window__body > .base-modal-inline > .base-modal`; no overlay in body; no `[role=dialog]`; the window's header shows the subtitle and the action, with no `h2` and no `.modal-close-btn`. So the section holds exactly one `h2`.
    - **`each action shows its rail icon`**: `it.each(RAIL_ACTIONS)` → `data-window` is the action, and the icon is `RAIL_ICON[action]`'s (compare with a `ToolIcon` mounted alone).
    - **`a dialog from the window is a modal`**: the slotted `BaseModal` renders an inner `BaseModal`. The inner one is a child of body with `ws-modal`.
    - **`a caller's class lands on the root`** (`class="ws-tree-pane"`).
    - Source rules (`styleOf`):
      - **`embedded rules are :deep() under .ws-rail-window`**: every rule naming `base-modal` is written `.ws-rail-window :deep(…)` or `.ws-rail-window[data-window="…"] :deep(…)`;
      - **`the body padding spares a flush body`**: the rule's selector contains `:not(.base-modal__body--flush)`;
      - **`no scoped head rule`**: no `__head`, `__title` or `__close` selector;
      - **`no transition; the only animation is none`**; no `--color-` token; no pill.
  - `toolWindows.test.ts`:
    - **`ToolWindows renders only the windows of its where`**: two instances (`where: "pane"`, `where: "modal"`); `w.show("tags", A, "pane")` → the stub is in the pane instance's host only; `w.show("tags", A)` → in the modal one only;
    - the existing mount case passes `where: "modal"`.
  - `workspaceEdgeRoom.test.ts`: **`the embedded window's header keeps 4 px for its actions' rings`**: the `:deep(.base-modal__header)` padding equals `PANE_HEAD`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/RailWindowPane.test.ts src/workspace/__tests__/toolWindows.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts`.
- [ ] **Step 3: Implement.** Add the strings and the app-map entries.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/RailWindowPane.vue apps/desktop/src/workspace/ToolWindows.vue apps/desktop/src/locales/workspace apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): RailWindowPane, the split pane's frame for a v3 window, embedded below the shared head`

### Task 10: The shell — the windows open in the pane, fall back to a modal, close to their tile

**Files:**
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`:
  - imports (lines 91-93): `RailWindowPane`, `isWindowView`, `type PaneView`;
  - `shellDialogOpen` (lines 233-246);
  - the pane section: `closePane` (lines 933-943) becomes `closeView(path, view)` plus `closePane`;
  - `railPressed` (lines 1420-1424);
  - `createToolWindows` (lines 1472-1488): `closed`;
  - `onRail` (lines 1489-1498); a `closeRailWindow`; the `paneWindowWanted` watcher and `railWindowView`, placed after `createToolWindows`;
  - the template: the pane condition (line 2002), a `RailWindowPane` branch after `RestorePane` (after line 2048), and `ToolWindows` at line 2060.
- Test: `apps/desktop/src/workspace/__tests__/WorkspaceRailWindows.test.ts` (new, jsdom, on the shell harness).

**Script** (exact behaviour; names as given):
```ts
/** The rail window the selected task's pane shows, once its instance is up (the issue form: Task 11). */
const railWindowView = computed<RailAction | null>(() => {
  const path = panePath.value;
  const v = paneViewShown.value;
  if (path === null || !isWindowView(v) || v === "issue") return null;
  const w = toolWindows.open.value;
  return w?.where === "pane" && w.action === v && w.cwd === path ? v : null;
});

/** The pane on screen wants a window: show it for that task; it left the screen: hide it (not closed). */
const paneWindowWanted = computed(() => {
  const path = shownPanePath.value;
  const v = paneViewShown.value;
  return path !== null && isWindowView(v) && v !== "issue" ? `${v}\n${path}` : null;
});
watch(paneWindowWanted, (want) => {
  const cur = toolWindows.open.value;
  if (want === null) {
    if (cur?.where === "pane") toolWindows.hide();
    return;
  }
  const [action, path] = want.split("\n") as [WindowAction, string];
  if (cur?.where === "pane" && cur.action === action && cur.cwd === path) return;
  const task = findTask(path);
  if (task) toolWindows.show(action, task, "pane");
  else setPaneView(path, null); // a task gone meanwhile: nothing to show
}, { immediate: true });

/** A view closed, by ✕, its tile or the window itself; focus held in the pane goes back to its rail tile. */
async function closeView(path: string, view: PaneView): Promise<void> {
  if (paneView(path) !== view) return;
  const hadFocus =
    shownPanePath.value === path &&
    document.activeElement instanceof Node &&
    !!document.querySelector(".ws-tree-pane")?.contains(document.activeElement);
  setPaneView(path, null);
  if (!hadFocus) return;
  await nextTick();
  document.querySelector<HTMLElement>(`.ws-body__rail [data-rail="${view}"]`)?.focus();
}
async function closePane(): Promise<void> {
  const path = panePath.value;
  const view = paneViewShown.value;
  if (path !== null && view !== null) await closeView(path, view);
}

// createToolWindows deps:
closed: (w) => {
  if (w.where === "pane") void closeView(w.cwd, w.action);
},

function onRail(action: RailAction): void {
  const task = selected.value;
  if (!task || task.error !== null) return;
  if (action === "release-notes" && !aiAvailable.value) return;
  if (action === "issue") return void openIssueFromRail(task.path); // Task 11
  // The shown window's tile closes it, as ✕ does.
  if (paneView(task.path) === action) return closeRailWindow(task.path, action);
  // No room beside the task's minimum: the modal, with the workspace frame (spec: never nothing).
  if (treeWidth.widthFor(splitWidth.value) === 0) return toolWindows.show(action, task, "modal");
  setPaneView(task.path, action);
  toolWindows.show(action, task, "pane");
}
/** ✕ in the pane, or the tile again. */
function closeRailWindow(path: string, action: RailAction): void {
  if (action === "issue") return closeIssueView(path); // Task 11
  const w = toolWindows.open.value;
  if (w?.where === "pane" && w.cwd === path && w.action === action) toolWindows.close(); // `closed` clears the view
  else void closeView(path, action); // open for the task but not on screen (no room)
}
```
- `closePane` keeps its name and its callers (the three panes' `@close`). The `RAIL_VIEWS.indexOf` lookup (`WorkspaceBody.vue:942`) gives way to `[data-rail]`.
- `railPressed`: for each `k` of `[...RAIL_VIEWS, ...RAIL_ACTIONS]`, `pressed[k] = view === k`, with `view` as today (null while the rail cannot act). So a window open for the task but without room stays pressed, as the tree does (`WorkspaceTreePane.test.ts:271`).
- `shellDialogOpen`: `toolWindows.open.value !== null` becomes `toolWindows.open.value?.where === "modal"`. A window in the pane is not a dialog: the palette and ⌘⇧I open beside it. `dialogOpen()` (`useWorkspaceKeymap.ts:113-115`) sees no `role=dialog` there (Task 6).
- `GitTreePane`'s Esc guard (`GitTreePane.vue:122-136`) and `ActivityPanel`'s (`ActivityPanel.vue:99`) look for `[aria-modal="true"]`. An embedded window has none, and the Git Tree is never mounted beside a window (one view at a time). Neither is changed.

**Template:**
```html
<template v-if="paneShown && panePath !== null && (paneRepo.repo.value || prStanding || paneViewShown === 'restore' || railWindowView !== null || issueInPane)">
  …resizer, GitTreePane, PrPane, RestorePane unchanged…
  <RailWindowPane
    v-else-if="railWindowView !== null || issueInPane"
    :key="`win:${paneViewShown}:${panePath}`"
    class="ws-tree-pane"
    :action="(paneViewShown as RailAction)"
    :title="railLabel(paneViewShown as RailAction)"
    @close="closeRailWindow(panePath, paneViewShown as RailAction)"
  >
    <CreateIssueModal v-if="issueInPane" ref="paneIssue" />
    <ToolWindows v-else where="pane" :windows="toolWindows" :branches="toolWindows.branches.value" :updates="toolWindows.updates.value" />
  </RailWindowPane>
</template>
…
<ToolWindows where="modal" :windows="toolWindows" :branches="toolWindows.branches.value" :updates="toolWindows.updates.value" />
```
`issueInPane` and `paneIssue` come from Task 11. Until then, declare `const issueInPane = computed(() => false)` so the template compiles. Task 11 replaces it.

- [ ] **Step 1: Write the failing tests** (`WorkspaceRailWindows.test.ts`).
  - Harness as `WorkspaceTreePane.test.ts:1-100`: the same `vi.mock` lines for backend, backend-tasks, FilesMode, workspaceMenu and backend-agent; `useShellHarness()`; `__resetPaneViewsForTests()`; `resetTreePaneWidthForTests()`; the `clientWidth` spy (centre 1200).
  - Mock the five windows (`../../components/StashManager.vue`, …) with stubs. Each renders a **real** `BaseModal` (`import BaseModal from "../../components/BaseModal.vue"`), titled after the window, holding a `button.win-done` that emits `close` and a `button.win-leave` that emits the window's leave event (`open-tab` with `X` for the worktree manager). Each stub records its `cwd` prop.
  - `const tile = (k: string) => container.querySelector<HTMLButtonElement>(`.ws-body__rail [data-rail="${k}"]`)!`.
  - Cases:
    - **`a window tile opens the window in the pane, embedded, and presses the tile`**: select `X`, click `tile("stash")`, settle. Then:
      - `paneView(X) === "stash"`;
      - `.ws-tree-pane.ws-rail-window[data-window="stash"]` exists, inside `.ws-body` (not a child of body);
      - it holds `.base-modal-inline`; no `.base-modal-overlay` exists;
      - `tile("stash")` has `aria-pressed="true"`, and the tree tile `"false"`;
      - the stub's `cwd` is `X`.
    - **`each of the five`**: `it.each(["stash", "tags", "worktrees", "submodules", "release-notes"])`. Release notes needs `useAiAvailability` true: stub it as the shell harness allows, or skip release notes here with a comment and cover it in `toolWindows.test.ts`.
    - **`the tile again, ✕ and the window's own close each close it, and the focus goes back to the tile`**: three sub-cases. For ✕ and Done, focus a button inside the window first, then expect `document.activeElement === tile("stash")` after settle, and `paneView(X) === null`.
    - **`a window replaces the tree, and the tree replaces a window`**: open the tree (`tile("tree")`), then stash. `paneView(X) === "stash"` and no Git Tree stub is mounted. Then tree again: `toolWindows`' pane window is hidden (no `.ws-rail-window`), `paneView(X) === "tree"`.
    - **`per task: switching task hides the window, coming back shows it again`**:
      - open stash on `X`, select another task: no `.ws-rail-window`, `paneView(X)` is still `"stash"`, and the other task's tile is not pressed;
      - select `X` again: the window is back, with a fresh stub mount on `X`.
    - **`a window that leaves to a task closes its view`**: the worktree stub's `open-tab` → `paneView(X) === null`.
    - **`no room: a window opens as a modal, with the workspace frame`**:
      - the centre at `TREE_PANE_MIN + TREE_TASK_MIN - 1`, as `WorkspaceTreePane.test.ts:271-296` sets it;
      - click `tile("tags")`: a `.base-modal-overlay.ws-modal` is a child of body with `aria-modal="true"`; `paneView(X)` is null; the tile is not pressed;
      - Done closes it.
    - **`a window in the pane does not block the keymap; a dialog from it does`**:
      - with stash in the pane, ⌘K (Ctrl+K off macOS, as `WorkspaceShell.test.ts`'s palette case dispatches it) opens the palette;
      - with a `BaseModal` open from inside the stub (a button that sets a `ref` and renders an inner `BaseModal`), ⌘K does nothing.
    - **`a disabled rail presses no tile`**: a task in error with `paneView` set to `"stash"`, as `WorkspaceTreePane.test.ts:365` does for the tree.
    - **`the palette's rail entries toggle the same way`**: `routeWorkspacePaletteAction("rail:stash", …)` through the palette UI, twice → open, then closed.
  - The existing shell tests pass unchanged: `WorkspaceTreePane.test.ts`, `WorkspacePrPane.test.ts`, `WorkspaceShell.test.ts`, `WorkspaceArchive.test.ts`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/WorkspaceRailWindows.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run:
  - `pnpm vitest run src/workspace/__tests__/WorkspaceTreePane.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts src/workspace/__tests__/WorkspaceShell.test.ts src/workspace/__tests__/WorkspaceArchive.test.ts src/workspace/__tests__/workspacePalette.test.ts src/workspace/__tests__/useWorkspaceKeymap.test.ts src/workspace/__tests__/toolWindows.test.ts`;
  - `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/__tests__/WorkspaceRailWindows.test.ts`
  - Message: `feat(workspace): rail windows open in the split pane beside the task, as a modal when there is no room`

### Task 11: New issue from the rail, in the pane

**Files:**
- Modify:
  - `apps/desktop/src/components/CreateIssueModal.vue`: after `onCancel` (line 69), `defineExpose({ cancel: onCancel })`, with the comment `/** The same Cancel as the form's own (asks before dropping a draft): a host that draws its own ✕ (the workspace's pane) calls it. */`;
  - `apps/desktop/src/workspace/WorkspaceBody.vue`:
    - `issueHost` and `issueInPane` beside `panePath` (line 679);
    - `openIssueFromRail`, `closeIssueView` and the `isOpen` watcher after `createIssue` (line 1386);
    - `forgetPaneViewsExcept`'s watcher (line 330);
    - `shellDialogOpen` (line 244);
    - the bottom `CreateIssueModal` (line 2061).
- Test:
  - more cases in `WorkspaceRailWindows.test.ts`;
  - one case in `apps/desktop/src/components/__tests__/CreateIssueModal.test.ts`.

**Script:**
```ts
/** The task whose pane holds the issue form opened from the rail; null: the form, when open, is a modal. */
const issueHost = ref<string | null>(null);
/** The selected task's pane shows the issue form. */
const issueInPane = computed(
  () => paneViewShown.value === "issue" && createIssue.isOpen.value && issueHost.value !== null && issueHost.value === panePath.value,
);
const paneIssue = ref<{ cancel(): Promise<void> } | null>(null);

function openIssueFromRail(path: string): void {
  const room = treeWidth.widthFor(splitWidth.value) > 0;
  if (paneView(path) === "issue") return closeIssueView(path); // the tile again: as ✕
  if (createIssue.isOpen.value) {
    // One form at a time. This task's draft, hidden by another view, comes back;
    // a form open elsewhere (another task's pane, a modal) is left as it is.
    if (issueHost.value !== path) return;
    if (room) setPaneView(path, "issue");
    else issueHost.value = null; // no room: the draft as a modal
    return;
  }
  if (!createIssue.available.value) return;
  if (!room) return void createIssue.open(); // no room: the modal, as before
  issueHost.value = path;
  setPaneView(path, "issue");
  void createIssue.open();
}
/** ✕ or the tile: the form's own Cancel (asks before dropping a draft); its close clears the view. */
function closeIssueView(path: string): void {
  if (issueInPane.value && paneIssue.value) return void paneIssue.value.cancel();
  // Open for the task but not on screen (no room): the draft moves to the modal, nothing is lost.
  if (issueHost.value === path) issueHost.value = null;
  void closeView(path, "issue");
}
// The form closed (Cancel, created): its view goes, and the focus goes back to the tile if it was in the pane.
watch(() => createIssue.isOpen.value, (open) => {
  if (open || issueHost.value === null) return;
  const path = issueHost.value;
  issueHost.value = null;
  void closeView(path, "issue");
});
```
- `forgetPaneViewsExcept`'s watcher: after line 330, `if (issueHost.value !== null && !paths.includes(issueHost.value)) issueHost.value = null;`. The task is gone, so its draft shows as a modal.
- `shellDialogOpen`: `createIssue.isOpen.value` becomes `(createIssue.isOpen.value && issueHost.value === null)`.
- Bottom: `<CreateIssueModal v-if="createIssue.isOpen.value && issueHost === null" />`. Every other surface (a PR review, a diff selection, ⌘⇧I) opens the form with `issueHost` null, so as a modal (spec call; decision 2).
- **A form hidden by another view** (the user opened the tree over it) stays open with its draft. The issue tile is then not pressed, and a click on it brings the draft back. While it is hidden, ⌘⇧I and other surfaces find the form open and do nothing, as v3 does for a second open (`useCreateIssue.ts:767-769`).
- `CreateIssueModal` mounted in the pane: the `defineAsyncComponent` wrapper forwards `ref="paneIssue"` to the loaded component.

- [ ] **Step 1: Write the failing tests.**
  - `CreateIssueModal.test.ts`:
    - **`cancel() is the form's own Cancel`**: through a template ref, `cancel()` on a dirty form asks `askConfirm` (the file's mock), and on a clean one closes it (`form.isOpen` false);
    - **`no provide: a teleported modal, Esc cancels`** (the classic pin for this window): one `.base-modal-overlay` child of body, `aria-modal="true"`; a window Escape on a clean form closes it.
  - `WorkspaceRailWindows.test.ts`. `useCreateIssue` stays real. Make issues available as `WorkspaceShell.test.ts` does (grep `issueAvailable` / `createIssue` there and reuse its backend answers). Mock `../../components/CreateIssueModal.vue` with a stub that renders a real `BaseModal` titled "New issue", reads `inject(CREATE_ISSUE_KEY)`, and exposes `cancel` (`vi.fn` that calls `form.close()`):
    - **`the issue tile opens the form in the pane`**: `paneView(X) === "issue"`, `.ws-rail-window[data-window="issue"]` holds `.base-modal-inline`, no overlay, the tile is pressed;
    - **`✕ and the tile run the form's own cancel`**: the stub's `cancel` is called once each time; after it closes the form, `paneView(X) === null` and the focus is on the issue tile;
    - **`a form created (closed by the composable) closes its view`**: `createIssue.close()` → the view goes;
    - **`the tree over the form hides it; the tile brings the draft back`**: open the issue, then the tree: no `.ws-rail-window`, `createIssue.isOpen` still true, no modal either; click the issue tile: the pane shows the form again, with no second `open()` (spy);
    - **`no room: the form opens as a modal`**, with `ws-modal`;
    - **`a form from another surface stays a modal`**: `createIssue.open()` called directly (as a PR review does) → `.base-modal-overlay.ws-modal` in body, `paneView(X)` null;
    - **`the host task gone: the draft becomes a modal`**: archive or remove `X` from the world (as `WorkspaceArchive.test.ts` does) → the modal shows the form;
    - **`the issue form in the pane does not block the palette`** (`shellDialogOpen` false).
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/WorkspaceRailWindows.test.ts src/components/__tests__/CreateIssueModal.test.ts`.
- [ ] **Step 3: Implement.** Remove Task 10's temporary `issueInPane`.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/components/__tests__/CreateIssueModal-report.test.ts src/components/__tests__/CreateIssueModal-templates.test.ts src/workspace/__tests__/WorkspaceShell.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/components/CreateIssueModal.vue apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/components/__tests__/CreateIssueModal.test.ts apps/desktop/src/workspace/__tests__/WorkspaceRailWindows.test.ts`
  - Message: `feat(workspace): New issue from the rail opens in the pane; other surfaces keep the modal`

### Task 12: Widths at 360 px and focus rings in the pane (measure, then pin)

The windows are fixed-width in v3 (`lg` 640 px, `2x` 800 px). The pane is at least 360 px (`TREE_PANE_MIN`, `useTreePaneWidth.ts:4`). The spec asks for content that scrolls sideways rather than being cut, with the tweaks listed. Only a live measurement can say which window needs one.

**Files:**
- Modify, only for what Step 1 finds:
  - `apps/desktop/src/workspace/RailWindowPane.vue`: `[data-window]` min-width rules;
  - `apps/desktop/src/workspace/workspaceTheme.css`: the inset-ring `:is(…)` list (lines 393-394), both heads;
  - `workspaceEdgeRoom.test.ts`: the pinned list (line 83 area).
- Modify in all cases: `RailWindowPane.test.ts`. Pin the min-width rules found (or none).

- [ ] **Step 1: Measure.**
  - In `pnpm dev:web` (outside the sandbox), dark, drag the pane to its minimum (or set `localStorage["gitwand-tree-pane-width"] = "360"` and reload).
  - Open each window: Stash (open the composer), Tags (with tags, the toolbar), Worktrees (the quick-create row and the form), Submodules (the add form), Release notes, New issue (the meta pickers).
  - For each, record:
    - whether anything is **cut** (clipped with no way to reach it) or **crushed** (a control narrower than its label, overlapping text);
    - whether the header actions wrap cleanly under the subtitle;
    - whether the footer wraps;
    - the narrowest width at which it reads correctly (devtools: shrink until it breaks, add 8 px).

    Expected candidates, from the code (check, do not assume): Release notes (`size="2x"`, `.rn-field .rn-input { min-width: 140px }`, `ReleaseNotesModal.vue:267`), the stash header's three actions, the worktree manager's quick-create row.
  - Walk the keyboard through each window: list each element whose focus ring is cut by the pane's edge, with its class. Expected candidates: full-width list rows in the `body-flush` windows (worktrees, submodules).
  - Write both lists into the commit body (or "none found").
- [ ] **Step 2: Fix.**
  - For a window that is crushed below a width W: add `.ws-rail-window[data-window="<action>"] :deep(.base-modal) { min-width: Wpx }`. The body then scrolls sideways (`overflow-x: auto`, Task 9).
  - For a cut ring: add room in a workspace-owned container (preferred). Otherwise add the element's class to the `:is(…)` list of `.ws-root .ws-tree-pane`, and keep the `.ws-centre` list equal (the edge-room test requires it). Never a `.btn` or `.bm-btn` class.
  - Pin each rule found in `RailWindowPane.test.ts` (**`min-widths are exactly the measured ones`**). Run `pnpm vitest run src/workspace/__tests__/RailWindowPane.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Recheck live** at 360 px in dark, then light: nothing is cut, wide content scrolls sideways, and no ring is cut.
- [ ] **Step 4: Commit.**
  - `git add apps/desktop/src/workspace/RailWindowPane.vue apps/desktop/src/workspace/__tests__` (and `workspaceTheme.css` if changed)
  - Message: `fix(workspace): rail windows fit a 360 px pane; whole focus rings` (or `test(workspace): pin the rail windows' pane widths` when nothing needed a fix)

### Task 13: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify:
  - `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over);
  - `ROADMAP.md`: line 324, "Slice 7b (planned)", becomes "Slice 7b, as built (2026-12-1x)", with the decisions vs my calls, the figures, Task 12's lists, the QA owed and the follow-ups. Line 325, "Every rail window in the right column", is marked done, and its stash-actions clause moves to a follow-up;
  - `CHANGELOG.md` (`[Unreleased]`, after the "fifth part" entry at line 97).

- [ ] **Step 1: Checks.** `pnpm exec vue-tsc --noEmit` gives no error. `pnpm vitest run` (the whole desktop suite) passes, except the known failures.
- [ ] **Step 2: Bundle and shared code.**
  - Run `pnpm build && node perf/bundle-check.mjs`.
  - Main CSS has exactly Task 0's byte size. `grep -l -- '--ws-' dist/assets/index-*.css` lists nothing.
  - Main JS: report the growth over Task 0 (Part 1 plus Part 2). If it is over 600 B, stop and report.
  - Total: if it is above 5339, set `total_max_kb` to the measured figure, with the history line of Global Constraints.
  - `git diff BASE --stat -- apps/desktop/src/components apps/desktop/src/composables` lists exactly `BaseModal.vue`, `FolderPicker.vue`, `CreateIssueModal.vue` and test files under `components/__tests__/`.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA.**
  - **Setup:** run `pnpm dev:web` outside the sandbox, with the workspace preview on. Open `devlint/gitwant-git-tests`, seeded through `localStorage`, with two tasks (one of them a linked worktree), an AI provider configured (for Release notes), and `gh` able to create issues (or check that the issue tile shows).
  - Do it in **dark**, then in **light**.
  - **Each of the six windows from the rail:**
    - it opens in the pane, beside the task, with no backdrop;
    - the head shows the rail icon in an accent tile, the title and ✕;
    - the tile is filled violet;
    - the window's subtitle and actions sit in a strip below, and its body and footer are below that;
    - the resizer still works;
    - ✕, the tile again, and the window's own Cancel / Done each close it, with the focus back on the tile.
  - **Inside the windows:**
    - Stash: create (the composer, Esc in it closes the composer only), apply, drop. Its confirm is a modal with the workspace frame.
    - Tags: Retag opens a modal (workspace frame), Release notes from Tags opens a modal.
    - Worktrees: quick create, Open (the task is selected and the window closes), Remove (handed to the archive, its dialog a modal).
    - Submodules: the list and Init/Update.
    - New issue: type a title, ✕ → the discard question (a modal), keep editing; open the tree over it, then the issue tile → the draft is back; create a real issue on the QA repository → the notice, the view closes.
  - **Views replace each other:** tree → stash → PR → tags, then switch task and back: the view is remembered.
  - **No room:** shrink the window until the pane cannot show. Each tile opens its window as a modal with the workspace frame. Tree, PR and restore keep today's behaviour.
  - **Keyboard:** with a window in the pane, ⌘K opens the palette, ⌘⇧I opens the issue form as a modal (decision 2), and Esc in the pane does nothing global.
  - **Dialogs (Part 1, again):** the confirm, `NewTaskDialog`, Settings, the palette and the folder picker keep the frame.
  - **Classic interface** (Settings, then back to classic): the five windows, the issue form, the confirm dialog, Settings and the folder picker look and behave as before (overlay, Esc, Tab trap) in both themes.
  - **Reduced motion** (macOS setting on): nothing new moves; a window in the pane does not slide in.
  - **Contrast spot-checks** with the devtools picker: the light pane-head icon, the light subtitle strip, the light dialog close.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Docs.**
  - Update `ROADMAP.md`:
    - slice 7b done, with the maintainer's answers to the open decisions vs my calls, the figures, Task 12's lists;
    - the QA owed: Tauri packaged on macOS, Windows and Linux; `UpdateModal` and `WorktreeHookTrustModal` if they were not reached;
    - follow-ups:
      - stash actions from the Git Tree pane (the spec's call: `CommitGraph` is read-only in the workspace);
      - the tree, PR and restore views with no room (slice 4's follow-up, still open for them);
      - the issue shortcut in the pane, if decision 2 is answered that way later.
  - Update `CHANGELOG.md`: `**The workspace preview's own look, "Git rails" (sixth part: dialogs and the rail's windows).**`, then one paragraph in the voice of the previous five entries. It says that dialogs take the workspace's frame, that the six rail windows open beside the task in the right column (as a window when there is no room), that a dialog opened from them stays a dialog, and that the classic interface is unchanged.
  - Commit: `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs`, message `docs(v4): visual language, dialogs' frames and the rail windows in the pane`.

## Open decisions for the maintainer (with a recommendation each; the tasks follow the recommendation)

1. **The embedded window's head: the pane's own, or BaseModal's restyled?** The spec leaves it to the builder and asks for the rail icon, the title and ✕.
   - **Recommendation:** the host draws `.ws-pane-head` (the rail icon, the v3 title, ✕), and the embedded `BaseModal` keeps only its subtitle and header actions, as a strip below.
   - Why:
     - three windows have no title icon (Tags, Release notes, New issue), and the other three draw their own glyph, not the rail's (`StashManager.vue:187-213`, `WorktreeManager.vue:337-346`, `SubmodulePanel.vue:134-143`). Only the host can show the rail icon for all six;
     - the head is then exactly the Git Tree's and the PR's;
     - the header actions (stash create / pop / drop all, worktree quick create / prune, submodule init / add) stay reachable.
   - The cost:
     - three `v-if`s in BaseModal (main chunk, measured);
     - one `defineExpose` in `CreateIssueModal` (lazy chunk), so ✕ runs the form's own discard question.
   - The other choice would keep each window's own glyph (or none), and the title at BaseModal's level. (Tasks 6, 9, 11.)
2. **⌘⇧I (New issue) with the workspace focused: pane or modal?** The rail tile's tooltip shows the chord. But `openFromShortcut` also prefills from a diff selection in the centre (`useCreateIssue.ts:995-998`), and the spec keeps surfaces other than the rail as modals.
   - **Recommendation:** leave the shortcut as it is, a modal. Only the tile and the palette's "New issue" (both go through `onRail`) open the pane. This is the smaller change, and a selection's issue keeps its context.
   - Answering "pane" would route `newIssue` (`WorkspaceBody.vue:1076-1078`) through `openIssueFromRail` when there is no active selection. (Task 11.)
3. **A window open without room (the window shrank after it opened).**
   - **Recommendation:** behave as the tree does today. The view stays open and pressed, but is not rendered, and it comes back when there is room. A form's draft lives in `useCreateIssue`, so it survives; the five windows remount and read again.
   - Moving an open window into a modal on resize would make dialogs appear by themselves. (Task 10.)
4. **One issue form at a time, across tasks.** With the form open in task A's pane, the issue tile on task B does nothing.
   - **Recommendation:** keep that. It is v3's rule for a second open (`useCreateIssue.ts:767-769`), and moving A's draft (A's repository) into B's pane would mislabel it.
   - Selecting A from B's tile would be the alternative. (Task 11.)
5. **`SettingsPanel` (`size="screen"`) in the frame.**
   - **Recommendation:** keep it full-window with no border, radius or shadow. It takes the panel colour, the pane-head header padding and its own large title. A 14 px card around the whole window would read as a gap, not a frame. (Task 4, F2 and F4.)
6. **Where this branch merges.** `v4-rail-windows` is cut from `v4-tool-rail` (7a, not yet in `v4`).
   - **Recommendation:** merge 7a into `v4` first, then 7b into `v4` with `--no-ff`, so each slice keeps its merge commit. (Global Constraints.)

## Spec contradictions found

1. **"Its header turned into the pane head (or hidden in favour of the pane's own head)" vs the windows' own header contents.**
   - Hiding the whole header would drop the header actions three windows depend on, and the subtitles of Tags (the count) and New issue (the target repository).
   - Turning it into the pane head cannot show the rail icon (see decision 1).
   - This plan does both halves: the pane's head, and BaseModal's header reduced to a subtitle-and-actions strip. (Tasks 6, 9.)
2. **"`ToolWindows.vue` is replaced by a pane host" vs the modal fallback.** The fallback needs the same five windows as modals, with the same wiring.
   - Replacing `ToolWindows.vue` would duplicate that chain.
   - It is kept as the window chooser, with a `where` prop, and used twice. `RailWindowPane.vue` is the new pane host around it. (Tasks 9, 10.)
3. **"The windows keep their props, emits and reads" vs the pane's ✕ for New issue.**
   - The ✕ must ask before dropping a draft, as the form's own Cancel does.
   - `CreateIssueModal` gains `defineExpose({ cancel })`. Its props, emits and reads are unchanged. (Task 11.)
4. **"Stash actions from the Git Tree pane"** (ROADMAP:325) is a non-goal of the addendum: the workspace's `CommitGraph` is read-only. It is not built, and it stays a follow-up. (Task 13.)

## Calls made in this plan (builder's, for the maintainer's review)

- **The key** is `MODAL_SCOPE_KEY` in `src/utils/modalScope.ts`, in the `shared` domain next to `utils/focusTrap.ts` ("part of BaseModal"). It holds a symbol and a type.
- **`FolderPicker` treats any provided scope as `modal`.** It is never inline, and it already sits inside `.ws-root` (no Teleport). The class only triggers the frame rules.
- **The frame rules are one class above what they beat, never `!important`.** They start at `.ws-modal.<overlay>`, so the scope test can tell them from anything classic.
- **The panel sets `color` itself**, because a teleported dialog inherits `<body>`'s computed colour.
- **The title icons of the three v3 windows** (`.bm-title-icon`, `.wt-modal-icon`, `.sm-modal-icon`) become 22 px accent tiles in a framed dialog. That covers the fallback modals and any other dialog using `.bm-title-icon`.
- **The header is the pane head's: 6 px padding, 22 px close, medium title.** The body padding of a framed dialog is unchanged (the spec asks for the frame and the header only).
- **Embedded body padding is `--space-5` (12 px)**, narrower than v3's, for a 360 px pane. Flush bodies keep 0.
- **The rail's six action tiles carry `aria-pressed`**: they toggle their window in the pane. Tiles name themselves with `data-rail`, and the focus return uses it instead of a position in the rail.
- **The modal fallback is decided by `widthFor(splitWidth) === 0` at the click**, the same test that decides whether a pane shows.
- **The view is per task, and the window instance follows the selected task's pane** (`paneWindowWanted`). Hiding (a task switch, another view, no room) is not closing: `toolWindows.hide()` tells nothing. Closing (✕, the tile, the window's own close, a handler that leaves to a task) clears the view.
- **Handlers that "leave to a task" still close the window**, as the modal did. The task it was opened on loses its window view.
- **An embedded window is not a dialog.** `shellDialogOpen` and `dialogOpen()` both ignore it. A dialog opened from it is one.
- **No key handler on the pane host.** Esc in a window's own field keeps its own handling (the stash composer, the quick-create row).
- **A task removed while it holds the issue form** hands the draft to the modal, rather than dropping it.
- **No new variable**, so the contrast pairs reuse pinned values (Task 3 lists them).
- **Left as they are:** the modal overlay (backdrop, blur) and the existing modal animations; `HelpView` (not opened by the workspace); the classic App.vue wiring of the five windows and the issue form.
