# v4 Visual Language (Git rails) — Files Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build slice 5 of the workspace's own visual language: Files mode. It becomes one panel split into two insets, the list and the editor/diff.
- **The list** gets:
  - a segmented "Changes N | All files" on the mode track;
  - the existing "Compared with `<ref>` · +x −y" line, with the ref in mono;
  - rows with an M/A/D/R square badge, the name in mono and the folder dimmed, +/−, and the selected row as in the sidebar.
- **The commit area** at the bottom of the list gets fields in the new language, "Generate with AI" as a small secondary button and "Commit N files" as a small primary button.
- **The diff side** gets:
  - a header row with the active file's path that hosts the editor toolbar: Edit / Save / Undo / Blame as small secondary buttons, Diff | File as a segmented control;
  - file tabs, hunk headers, add/remove tints, readable line numbers;
  - an empty state with an icon and one line.

**Architecture:** Everything lands in the lazy workspace chunk.
- **Workspace-owned components are edited in place:** `workspace/FilesMode.vue`, `workspace/ChangesList.vue`, `workspace/TaskCommitPanel.vue`. Only the workspace mounts them (`FilesMode` through `defineAsyncComponent`, `WorkspaceBody.vue:124`; the other two only from `FilesMode`).
- **Shared components are not edited:** `components/FileEditorArea.vue`, `components/FileTreePane.vue`, `components/DiffViewer.vue`.
  - They are restyled from a new workspace-only stylesheet, `workspace/workspaceFiles.css`. It is imported by `WorkspaceBody.vue` beside `workspaceTerminal.css` (`WorkspaceBody.vue:115`), and every rule in it sits under `.ws-root .ws-files`. `ws-files` is the class `WorkspaceBody` already puts on each `FilesMode` root (`WorkspaceBody.vue:1951`).
  - Its selectors reach at least (0,3,0), over the components' scoped (0,2,0) and `FileEditorArea`'s unscoped `.fe__action-btn` (0,1,0).
- **The header row reuses an existing contract.** `FileEditorArea` already takes a `toolbarTarget` element and teleports its toolbar there (`FileEditorArea.vue:23-25`, `:74`, `:854-855`; the classic `FileExplorerPanel.vue:247` uses it). `FilesMode` owns a header element, `.fm__head`, holding the active path and passes it as `toolbarTarget`. No shared file changes.
- **Small pure helpers** (the changed-file count for the segment, the badge kind, splitting a translated sentence around its placeholder) go in a new `workspace/filesChrome.ts`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`. This plan covers build slice 5: "Files mode", "Buttons (four levels)", "Data: show only what is known", and "Calls made after the builder check" (shared internals restyled with workspace-scoped CSS).

**Reference mockups (local, gitignored):**
- `.superpowers/brainstorm/70355-1797243798/content/files-integration-v3.html`, the "Fichiers" part (`.fbody`, `.list`, `.seg`, `.cmp`, `.f`, `.st`, `.commit`, `.in`, `.diff`, `.dtop`, `.ln`) for dark.
- `session-v3-light-5.html` for the light values the Files part reuses: panel, inset, track, secondary button, selected row.
- The mockup draws no light Files mode, so light values that it lacks are this plan's (marked "plan" in the table).
- One part of the mockup is **not** built: the "Écrit par Claude Code dans cette session, il y a 6 min · Annuler ce changement" strip (`.attr`). No data exists for it (spec "Data", ROADMAP "Follow-ups of this design pass").

**Previous plans:**
- Slices 1–3: `docs/superpowers/plans/2026-12-14-v4-visual-language-shell-sidebar.md`.
- Slice 4: `docs/superpowers/plans/2026-12-14-v4-visual-language-centre-terminal.md`, merged in `v4` at 10c89ce3.

What they built and this plan reuses:
- the variables in `workspace/workspaceTheme.css`;
- the button levels `.btn.ws-btn--primary|secondary|link|danger|plain` and `ws-btn--sm`;
- the mode track `--ws-track`, the chip background `--ws-chip-bg`, the frame radius `--ws-radius-frame`;
- the inset focus-ring rule (`workspaceTheme.css:265-268`);
- the CSS test helpers in `workspace/__tests__/cssRules.ts`;
- the contrast and scope tests.

## Global Constraints

- **Branch and commits:** branch `v4-files-mode`, cut from `v4` (`git worktree add .worktrees/v4-files-mode -b v4-files-mode v4`, outside the sandbox). The maintainer gives the go for the `--no-ff` merge back into `v4`. Run `git commit` outside the sandbox. Commit messages use a conventional prefix and carry no attribution lines.
- **Commands, from `apps/desktop`:**
  - `pnpm vitest run <files>`;
  - `pnpm exec vue-tsc --noEmit` (run `pnpm --filter @gitwand/core build` once first);
  - `pnpm build && node perf/bundle-check.mjs`.
- **Main bundle must not grow.**
  - The baseline at 10c89ce3 is `index-*.js` at 1 048 830 bytes and `index-*.css` at 138 017 bytes; Task 1 re-measures both.
  - Nothing this plan touches is in the main chunk. Any growth of either file: stop and report.
  - `grep -l -- '--ws-' dist/assets/index-*.css` must list nothing.
- **Total budget:** `total_max_kb` is 5325 (`perf/bundle-check.mjs:316`). If the build goes over, raise it to the measured figure with a dated history line (`2026-12-1x (v4 visual language, slice 5) … KB — Files mode: workspaceFiles.css, list, commit area, header row; all in the lazy workspace chunk.`), as the standing authorisation allows, and report both figures.
- **Workspace CSS:** it lives in three places:
  - `workspace/workspaceTheme.css` (variables, button levels, edge rings);
  - `workspace/workspaceFiles.css` (the shared Files internals);
  - the scoped styles of `FilesMode.vue`, `ChangesList.vue` and `TaskCommitPanel.vue`.

  Rules for them:
  - Selectors in `workspaceFiles.css` start with `.ws-root .ws-files` or `[data-theme="light"] .ws-root .ws-files`.
  - Nothing is added to `assets/main.css`.
- **Shared components stay as they are.** `components/FileEditorArea.vue`, `components/FileTreePane.vue`, `components/DiffViewer.vue` and `composables/useCodeMirror.ts` have no diff. `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty at the end. The classic Files view, PR review and commit diff look the same.
- **Specificity gotcha (scoped vs levels).** A scoped rule such as `.tcp__btn[data-v-x]` is (0,2,0), the same as `.btn.ws-btn--primary`. It sits in the async FilesMode CSS, which loads after `workspaceTheme.css`, so it would win by order. When a workspace-owned control takes a `ws-btn--*` level, it **drops** its old scoped button class and that class's rules (`.tcp__btn`, `.tcp__btn--primary`, …). It keeps a `data-action` attribute or a non-styling class for tests.
- **Theme switch:** `<html data-theme="dark|light">` (`composables/useTheme.ts`). Dark values go on `.ws-root`, light overrides on `[data-theme="light"] .ws-root`.
- **No pill radius:**
  - buttons: `--ws-radius-btn` (8 px), small: `--ws-radius-sm` (7 px);
  - segmented track: 9 px, its segments 7 px;
  - badges and counters: 5 px;
  - list rows: 8 px;
  - insets: `--ws-radius-frame` (12 px).
  - Only the "uncommitted" dot and the tab's dirty dot stay circles (non-interactive marks).
- **Reduced motion:** this slice adds no animation and no transition.
- **Contrast:** text ≥ 4.5:1, icons and graphics (badge squares are text; focus marks, field borders, the empty-state icon are graphics) ≥ 3:1, in both themes, enforced by extending `workspaceTheme.contrast.test.ts`. Translucent backgrounds are composited over the surface they sit on before measuring.
- **Strings:** every user-visible string goes through `tw()` / `twCount()`, with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`. Those dictionaries are typed `Record<WorkspaceKey, string>`, so `vue-tsc` fails on a missing key. Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code.
- **App map:** new source files go in `apps/desktop/map/domains.mjs`, in the workspace list beside `workspace/workspaceTerminal.css` (`map/domains.mjs:841`). This slice adds no `.vue` file, so no `FATES` entry. `src/__tests__/appMap.test.ts` must pass.
- **Data:** only what Files mode knows is shown; an unknown part is left out, never a placeholder.
  - **Known today** (`useTaskChanges`, `utils/backend-task-changes.ts`):
    - the changed files with status, +/−, binary, uncommitted and conflicted marks, and the old path;
    - `target.ref` and its source;
    - `uncommittedOnly` with its reason;
    - `truncated`.
  - From git status (`TaskCommitPanel`): the staged and unstaged entries.
  - **The segment counter:** shown only when the changes have been read, are not truncated, and count at least 1 file.
  - **"Compared with":** shown only when `uncommittedOnly` is false, as today (`ChangesList.vue:74-84`). The totals are left out when the list is empty.
  - **"Generate with AI":** exists today (`TaskCommitPanel.vue:512-519`, `filesCommitGenerate`). It keeps its condition and only takes a level.
  - **Never shown:** the "written by" strip and its "Undo this change".
- **No new behaviour:** no new Tauri command, no new setting, no new shortcut.
  - The list keeps its keyboard model (one tab stop, `aria-activedescendant`, `ChangesList.vue:96-139`).
  - The commit gates, the AI generation and the editor's shortcuts are unchanged.
- **Existing hooks kept** (tests and code depend on them):
  - Files mode: `.fm`, `.fm__seg`, `.fm__seg-btn` (role `radio`, its accessible text still exactly the label; see Task 3), `.fm__commit`, `.fm__resize`, `.fm__area`;
  - the list: `.cl__head`, `.cl__target` (title attribute), `.cl__counts`, `.cl__row`, `.cl__row--active`, `.cl__row--cursor`, `.cl__status`, `.cl__sizer`, `data-path`;
  - the commit panel: `.tcp__head`, `.tcp__count`, `.tcp__summary`, `.tcp__description`, every `data-action`;
  - the editor area: `.fea__toolbar` and its buttons' titles (`FilesMode.test.ts:219-220`).
- **Tests:** component tests may fake the backend wrappers, as `FilesMode.test.ts` and `ChangesList.test.ts` do today. No test in this plan reads git.

### Variables added in this slice (in `workspaceTheme.css`; "plan" marks a value the mockups do not give, or a contrast correction)

The ratios were measured while writing this plan and are pinned by Task 1.

| Variable | Dark | Light | Source |
|---|---|---|---|
| `--ws-seg-on-bg` (selected segment) | `#ffffff12` | `#ffffff` | mockup `.seg span.on`; light plan |
| `--ws-seg-on-shadow` | `none` | `0 1px 2px #1d1b2e14` | plan (as `--ws-chip-shadow`) |
| `--ws-seg-count-bg` (count square in a segment; text `--ws-text-secondary`) | `#ffffff12` | `#e4e1ef` | mockup `.cnt`; light plan (muted on `#ebe8f4` was 4.38:1) |
| `--ws-badge-m-bg` / `--ws-badge-m-text` (M, and T) | `#f59e0b26` / `#fbbf24` | `#fde3b5` / `#92400e` | mockup `.st`; light = the waiting counter pair |
| `--ws-badge-a-bg` / `--ws-badge-a-text` | `#22c55e26` / `#4ade80` | `#dcfce7` / `#15803d` | mockup; light = the PR chip pair |
| `--ws-badge-d-bg` / `--ws-badge-d-text` | `#f8717126` / `#fca5a5` | `#fee2e2` / `#b91c1c` | plan (spec's danger pair) |
| `--ws-badge-r-bg` / `--ws-badge-r-text` | `#a78bfa26` / `#c4b5fd` | `#ede9fe` / `#6d28d9` | plan |
| `--ws-field-bg` | `#14141c` | `#ffffff` | mockup `.in` |
| `--ws-field-border` | `#6e6e88` | `#86829f` | plan, 3:1 (mockup `#ffffff14` is ~1.2:1); see open decision 2 |
| `--ws-diff-add-bg` / `--ws-diff-del-bg` | `#22c55e14` / `#f871711a` | `#22c55e1f` / `#ef44441a` | mockup `.ln.add/.del`; light plan |
| `--ws-diff-lineno` | `#8a8aa8` | `#5f5b80` | plan (mockup `#4a4a60` is 2.2:1; DiffViewer's 0.5 opacity fails both themes) |
| `--ws-empty-icon` | `#a78bfa` | `#7c3aed` | plan |

Measured (dark / light):
- text on the selected segment: 14.3 / 16.8;
- secondary text on the count square: ≥ 7 / 6.6;
- badges on the inset: M 9.0 / 5.7, A 8.7 / 4.6, D 8.2 / 5.3, R 8.4 / 6.0; on the selected row: ≥ 7.4 / ≥ 4.6;
- muted on the inset: 5.7 / 4.9;
- `--ws-add` / `--ws-del` on the selected row: 10.1 / 7.1 and 6.3 / 6.5;
- the accent focus mark on the inset: 3.35 / 5.3; on the selected row: 3.08 / 5.7;
- text on the add / del tints: ≥ 13.7;
- line numbers on the tints: ≥ 5.0 / 5.2;
- `+` / `−` markers in `--ws-add` / `--ws-del` on their tints: 9.9 / 6.0 and 6.1 / 5.3;
- muted placeholder on a field: 5.5 / 5.3;
- field border on the inset: 3.86 / 3.42;
- empty-state icon on the inset: 7.0 / 5.3;
- `--ws-link` on a secondary button over the inset: 9.6 / 7.1.

## Review Focus

1. **Classic interface unchanged.**
   - `FileEditorArea.vue`, `FileTreePane.vue`, `DiffViewer.vue` and `useCodeMirror.ts` have no diff.
   - Every rule of `workspaceFiles.css` is under `.ws-root .ws-files`.
   - Tests: Task 5 `every workspaceFiles.css rule is under .ws-root .ws-files`; Task 8 Step 2 `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
   - QA: the classic Files view, a PR review diff and a commit diff, in both themes.
2. **The toolbar teleported into the Files header.**
   - `toolbarTarget` is a ref set after mount, so the toolbar first renders inside the area, then moves.
   - Nothing may be lost: the Edit lock, Blame, Diff | File and the side switches keep working, and the editor keeps its focus and shortcuts.
   - Hidden tasks keep their own header: one `FilesMode` per task, each with its own `.fm__head`.
   - Tests: Task 2 `the toolbar sits in the header row, after the path`, `each task's toolbar stays in its own header`; the existing `FilesMode.test.ts` cases pass unchanged (they find the buttons through `.fea__toolbar button` inside the host).
3. **The list's keyboard model and virtualisation after the row change.**
   - Rows go from 24 to 30 px, with side margins. `ROW_HEIGHT` and `estimateSize` change together, rows stay fixed-height (no measuring), and the cursor ring and the selected ring are told apart.
   - Tests: `ChangesList.test.ts` unchanged cases, plus Task 3 `rows are 30 px and the virtualiser knows it`.
4. **Button levels in the commit panel without losing a gate.**
   - Commit keeps `:disabled="blocker !== null"` and its title; Generate keeps its disabled rule; the secrets and review badges keep their conditions.
   - Tests: Task 4 `levels: Commit primary, Generate secondary, both small` and the existing `TaskCommitPanel.test.ts` cases unchanged.
5. **Nothing faked.**
   - No attribution strip.
   - No segment counter while unknown, at 0 or truncated.
   - No totals on an empty list.
   - "Commit N files" counts staged files only, and says "Commit" when none is staged (the button is disabled then).
   - Tests: Task 3 `no counter while unknown, at 0 or truncated`, `no totals on an empty list`; Task 4 `the label counts the staged files`; Task 2 `no attribution strip`.
6. **Light contrast** of badges, tints, line numbers, the count square, field borders and the empty icon. → Task 1 `slice 5 pairs meet their minimum, both themes`.

---

### Task 1: Baselines and the slice's variables

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`. The dark variables go after the slice 4 group, before line 92; the light ones before line 157.
- Test: `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts` (extend)

**Interfaces — Produces:** the variables of the table above (names exact).

- [ ] **Step 0: Baselines.**
  - In the new worktree, run `pnpm install`, `pnpm --filter @gitwand/core build`, then `cd apps/desktop && pnpm build && node perf/bundle-check.mjs`.
  - Note the byte size of the main `dist/assets/index-*.js` and of `dist/assets/index-*.css`. Expected: 1 048 830 and 138 017 bytes. If they differ, use the measured figures from here on.
  - Note the total and the size of the workspace chunk's CSS (the file that holds `--ws-ground`).
- [ ] **Step 1: Write the failing tests.**
  ```ts
  const SLICE5: Array<[fg: string, bg: string, min: number, under?: string]> = [
    ["--ws-text", "--ws-seg-on-bg", TEXT, "--ws-track"],
    ["--ws-text-secondary", "--ws-seg-count-bg", TEXT, "--ws-track"],
    ["--ws-text-secondary", "--ws-inset", TEXT],          // row names
    ["--ws-text-muted", "--ws-inset", TEXT],              // folders, hunk headers
    ["--ws-text-muted", "--ws-sel-bg", TEXT],
    ["--ws-text", "--ws-sel-bg", TEXT],
    ["--ws-add", "--ws-inset", TEXT], ["--ws-del", "--ws-inset", TEXT],
    ["--ws-add", "--ws-sel-bg", TEXT], ["--ws-del", "--ws-sel-bg", TEXT],
    ["--ws-accent", "--ws-inset", GRAPHIC], ["--ws-accent", "--ws-sel-bg", GRAPHIC], // the list cursor
    ["--ws-text", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-text", "--ws-diff-del-bg", TEXT, "--ws-inset"],
    ["--ws-diff-lineno", "--ws-inset", TEXT],
    ["--ws-diff-lineno", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-diff-lineno", "--ws-diff-del-bg", TEXT, "--ws-inset"],
    ["--ws-add", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-del", "--ws-diff-del-bg", TEXT, "--ws-inset"],
    ["--ws-text-muted", "--ws-field-bg", TEXT],           // placeholders
    ["--ws-text", "--ws-field-bg", TEXT],
    ["--ws-field-border", "--ws-inset", GRAPHIC], ["--ws-field-border", "--ws-field-bg", GRAPHIC],
    ["--ws-empty-icon", "--ws-inset", GRAPHIC],
    ["--ws-link", "--ws-btn-secondary-bg", TEXT, "--ws-inset"], // Edit / Blame when on
  ];
  for (const k of ["m", "a", "d", "r"]) {
    SLICE5.push([`--ws-badge-${k}-text`, `--ws-badge-${k}-bg`, TEXT, "--ws-inset"],
                [`--ws-badge-${k}-text`, `--ws-badge-${k}-bg`, TEXT, "--ws-sel-bg"]);
  }
  const SLICE5_NAMES = ["seg-on-bg", "seg-on-shadow", "seg-count-bg", "badge-m-bg", "badge-m-text",
    "badge-a-bg", "badge-a-text", "badge-d-bg", "badge-d-text", "badge-r-bg", "badge-r-text",
    "field-bg", "field-border", "diff-add-bg", "diff-del-bg", "diff-lineno", "empty-icon"].map((n) => `--ws-${n}`);
  ```
  - New tests:
    - `slice 5 pairs meet their minimum, both themes` (`it.each` over theme × `SLICE5`, same message format as slice 4);
    - `every variable of the slice 5 table is declared in the dark block` and `… in the light block`. Both are needed, because the light values differ from the dark ones for every name.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts` (variables missing).
- [ ] **Step 3: Implement.** Use the table's values exactly, under a `/* Slice 5: Files mode. */` comment in each block.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`
  - Message: `feat(workspace): variables for Files mode (segments, badges, fields, diff tints)`

### Task 2: The Files panel — two insets and the header row

**Files:**
- Modify: `apps/desktop/src/workspace/FilesMode.vue`:
  - the template at lines 267–367: wrap the editor side in `.fm__right`, add `.fm__head`, pass `:toolbar-target`;
  - the styles at lines 369–386.
- Test: `apps/desktop/src/workspace/__tests__/FilesMode.test.ts` (new `describe("look")`)

**Interfaces — Consumes:**
- `FileEditorArea`'s existing `toolbarTarget?: HTMLElement | null` prop;
- its `active-path` emit, already handled by `onActivePath` (`FilesMode.vue:170-173`, which sets `activePath`).

**Produces:**
```html
<div ref="rootRef" v-show="shown" class="fm" …>
  <div class="fm__left" …>…</div>
  <div class="fm__resize" …/>
  <div class="fm__right">
    <div ref="headEl" class="fm__head">
      <span v-if="activePath" class="fm__path" :title="activePath"
        ><span v-if="dirOf(activePath)" class="fm__path-dir">{{ dirOf(activePath) }}/</span
        ><span class="fm__path-name">{{ nameOf(activePath) }}</span></span>
      <!-- FileEditorArea teleports its toolbar here (display: contents) -->
    </div>
    <FileEditorArea ref="editor" class="fm__area" :toolbar-target="headEl" … />
  </div>
</div>
```
- `headEl` is `ref<HTMLElement | null>(null)`.
- `nameOf` / `dirOf` come from `filesChrome.ts` (Task 3). If Task 3 has not landed yet, write them here first and move them in Task 3.
- The toolbar's own `.fea__toolbar--hosted` is `display: contents` (`FileEditorArea.vue:1013-1015`), so its buttons become flex items of `.fm__head`, after the path.

Values (scoped in `FilesMode.vue`):
- `.fm`: `padding: 4px 20px 20px; background: transparent`. Keep `display: flex; min-height: 0`.
- `.fm__left`: `background: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-right-color: var(--ws-line); border-radius: var(--ws-radius-frame) 0 0 var(--ws-radius-frame); overflow: hidden`. Width stays the `useFilesModeWidth` value (see open decision 4).
- `.fm__right`: `flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-left: none; border-radius: 0 var(--ws-radius-frame) var(--ws-radius-frame) 0; overflow: hidden`.
- `.fm__head`: `display: flex; align-items: center; gap: 8px; flex: none; flex-wrap: wrap; min-height: 44px; padding: 8px 14px; border-bottom: 1px solid var(--ws-inset-border)`.
- `.fm__path`: `flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: var(--font-size-sm); color: var(--ws-text)`. `.fm__path-dir`: `color: var(--ws-text-muted)`.
- With no active path, the toolbar buttons are pushed right: `.fm__head > :first-child:not(.fm__path)` gets `margin-left: auto`.
- `.fm__area`: `flex: 1; min-height: 0; min-width: 0`.
- `.fm__resize`: hover / focus tint becomes `var(--ws-accent-soft)` at full opacity (no `opacity`), still 5 px.
- No `transition` or `animation`.

- [ ] **Step 1: Write the failing tests** (in `FilesMode.test.ts`, with its existing mount helpers).
  - `the toolbar sits in the header row, after the path`. Open `src/a.ts`, then:
    - `.fm__head .fea__toolbar` exists;
    - `.fm__head .fm__path` reads `src/a.ts`, and its title is the full path;
    - in DOM order the path comes before the toolbar.
  - `with no file open, the header holds the toolbar alone`: no `.fm__path`, and the toolbar is present (Edit disabled, as today).
  - `each task's toolbar stays in its own header`. Mount two `FilesMode`s (two task paths), open a file in each: each `.fm__head` contains exactly one `.fea__toolbar`, and each path is its own task's.
  - `no attribution strip`: the rendered text holds no "written by" / "Undo this change" (use the English strings of the mockup, which no dictionary has), and there is no `.fm__attr`.
  - Source rules (the `ruleBodies` helper of `cssRules.ts` on the `<style scoped>` block):
    - `.fm__left` has `background: var(--ws-inset)` and `border-radius: var(--ws-radius-frame) 0 0 var(--ws-radius-frame)`;
    - `.fm__right` has `background: var(--ws-inset)` and `border-radius: 0 var(--ws-radius-frame) var(--ws-radius-frame) 0`;
    - `.fm` has `padding: 4px 20px 20px`;
    - no `--radius-pill`, `9999px`, `transition` or `animation`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/FilesMode.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Run the whole `FilesMode.test.ts` (the editor, tab, Cmd+W and disk-change cases must pass unchanged), then `pnpm vitest run src/workspace/__tests__/WorkspaceFilesMode.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/FilesMode.vue apps/desktop/src/workspace/__tests__/FilesMode.test.ts`
  - Message: `feat(workspace): Files mode as two insets, the editor toolbar in a header row with the path`

### Task 3: The list — segmented control with the count, "Compared with", rows with badges

**Files:**
- Create: `apps/desktop/src/workspace/filesChrome.ts`
- Modify:
  - `apps/desktop/src/workspace/FilesMode.vue`:
    - the segmented control at lines 270–285, with the count on the Changes segment;
    - `.fm__seg*` styles (lines 372–374);
    - `.fm__scope`: its "Whole repository" button becomes `btn ws-btn--link ws-btn--sm` (line 298);
  - `apps/desktop/src/workspace/ChangesList.vue`:
    - `ROW_HEIGHT` (line 31) becomes 30;
    - the head at lines 144–152;
    - the row's badge at lines 182–187;
    - Retry (line 155) becomes `btn ws-btn--secondary ws-btn--sm`;
    - styles at lines 210–end;
  - `apps/desktop/map/domains.mjs` (add `workspace/filesChrome.ts` beside `workspace/ChangesList.vue`, line 750).
- Test:
  - `apps/desktop/src/workspace/__tests__/filesChrome.test.ts` (new);
  - more cases in `ChangesList.test.ts` and `FilesMode.test.ts`.
  - Existing assertions keep passing: `ChangesList.test.ts:101-105` (`.cl__target` text and title, `.cl__counts` containing the file count, `+8`, `−1`) and the `radio(label)` helper (`FilesMode.test.ts:216`, which matches `textContent.trim() === label`). See below for how both stay true.

**Interfaces — Consumes:** `TaskChanges`, `TaskChangedFile` (`utils/backend-task-changes.ts`).

**Produces:**
```ts
// filesChrome.ts
/** The Changes segment's count: read, not truncated, at least 1 file; else null. */
export function changedCount(c: Pick<TaskChanges, "files" | "truncated"> | null | undefined): number | null;
/** The badge colour family of a status: T reads as M. */
export function badgeKind(s: TaskChangedFile["status"]): "m" | "a" | "d" | "r";
/** A translated sentence split around its one `{0}`: [before, after]; no placeholder → [text, ""]. */
export function splitAround(translate: (arg: string) => string): [string, string];
export function nameOf(path: string): string;   // moved from ChangesList.vue:93
export function dirOf(path: string): string;    // moved from ChangesList.vue:94
```
`splitAround` calls `translate` with a sentinel (`"\u0000"`) and splits on it. This keeps the ref inside one translated sentence, so word order stays the translator's (zh-CN puts it elsewhere).

**The segmented control** (`FilesMode.vue`):
```html
<div class="fm__seg" role="radiogroup" :aria-label="tw('filesModeViewLabel')">
  <button type="button" role="radio" class="fm__seg-btn" :aria-checked="leftView === 'changes'" @click="…"
    >{{ tw("filesModeChanges") }}<span v-if="segCount !== null" class="fm__seg-count" aria-hidden="true">{{ segCount }}</span></button>
  <button … >{{ tw("filesModeAllFiles") }}</button>
</div>
```
- `segCount = computed(() => changedCount(changes.value))`.
- The count is `aria-hidden`: the list's head already says "N files" to a screen reader. So the radio's accessible name stays the label.
- `FilesMode.test.ts`'s `radio(tw("filesModeChanges"))` helper matches on `textContent.trim()`, which would include the number. Change that helper to read the radio's own text without `[aria-hidden]` children (one line, in the test file). Say so in the commit body.

Values:
- `.fm__seg`: `display: inline-flex; gap: 2px; margin: 12px 12px 8px; padding: 3px; background: var(--ws-track); border: none; border-radius: 9px; overflow: visible`.
- `.fm__seg-btn`: `display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: var(--ws-radius-sm); font-size: var(--font-size-sm); color: var(--ws-text-muted); background: transparent`.
- `.fm__seg-btn[aria-checked="true"]`: `background: var(--ws-seg-on-bg); color: var(--ws-text); box-shadow: var(--ws-seg-on-shadow)`.
- `.fm__seg-count`: `font-size: var(--font-size-xs); font-weight: 700; padding: 1px 6px; border-radius: 5px; background: var(--ws-seg-count-bg); color: var(--ws-text-secondary)`. On the checked segment: `color: var(--ws-text)`.

**The head** (`ChangesList.vue`):
```html
<div v-if="header" class="cl__head">
  <span class="cl__target" :title="header.title">
    <template v-if="header.ref !== null">{{ header.before }}<b class="cl__ref">{{ header.ref }}</b>{{ header.after }}</template>
    <template v-else>{{ header.text }}</template>
  </span>
  <span v-if="files.length > 0" class="cl__counts">
    <span class="cl__sr">{{ countText }}</span>
    <span class="cl__add">+{{ totals.additions }}</span> <span class="cl__del">−{{ totals.deletions }}</span>
  </span>
</div>
```
- `header` gains `ref` / `before` / `after` when a target is resolved, through `splitAround((r) => tw("filesModeComparedWith", r))`. `uncommittedOnly` keeps `text` alone.
- `.cl__target`'s `textContent` is unchanged (before + ref + after).
- The visible "N files" moves into the segment. It stays in `.cl__counts` for screen readers (`.cl__sr`), so `ChangesList.test.ts:103` still finds it.
- The head becomes one line: `display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; padding: 0 12px 10px; border-bottom: none; color: var(--ws-text-muted); font-size: var(--font-size-sm)`.
- A `·` separator goes before `.cl__counts` as `::before { content: "·"; margin-right: 6px }`.
- `.cl__ref`: `font-family: var(--font-mono); font-weight: 600; color: var(--ws-text)`.

**Rows:**
- `ROW_HEIGHT = 30`.
- `.cl__row`: `left: 6px; width: calc(100% - 12px); height: 30px; gap: 8px; padding: 0 10px; border-radius: 8px; color: var(--ws-text-secondary)`.
  - `:hover`: `background: var(--ws-hover)`.
- `.cl__row--active`: `background: var(--ws-sel-bg); color: var(--ws-text); box-shadow: inset 0 0 0 1px var(--ws-sel-ring), var(--ws-sel-shadow)`.
- `.cl__scroll:focus-visible .cl__row--cursor`: `box-shadow: inset 0 0 0 2px var(--ws-accent)`, which wins over the selected ring on the same row. The list's own `:focus-visible` inset ring stays; its colour becomes `var(--ws-accent)`.
- `.cl__status` becomes the badge: `width: 18px; height: 18px; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 800; flex: none`. Its colour comes from a class `cl__status--<kind>` with `kind = badgeKind(file.status)`, for example `.cl__status--m { background: var(--ws-badge-m-bg); color: var(--ws-badge-m-text) }`. The letter stays `file.status` (T stays T, coloured as M).
- `.cl__name`: `font-family: var(--font-mono); color: inherit`. `.cl__dir`, `.cl__old`: `color: var(--ws-text-muted)`.
- `.cl__add` / `.cl__del`: `var(--ws-add)` / `var(--ws-del)`. `.cl__dot`: `var(--ws-badge-m-text)`. `.cl__conflict`: `var(--ws-danger-text)`.
- `.cl__note` and `.cl__error`: `padding: 8px 12px`; error colour `var(--ws-danger-text)`.

**`FileTreePane` rows (All files)** take the same row look from `workspaceFiles.css` in Task 5, not here.

- [ ] **Step 1: Write the failing tests.**
  - `filesChrome.test.ts`:
    - `changedCount`: `null` and `undefined` give `null`; `{ files: [], truncated: false }` gives `null`; 3 files with `truncated: true` give `null`; 3 files with `truncated: false` give `3`; one binary file (0 / 0 lines) gives `1`.
    - `badgeKind`: M→m, T→m, A→a, D→d, R→r.
    - `splitAround`:
      - with `(r) => \`Compared with ${r}\`` it gives `["Compared with ", ""]`;
      - with `(r) => \`与 ${r} 比较\`` it gives `["与 ", " 比较"]`;
      - with a translation that drops the placeholder it gives `[text, ""]`.
    - `nameOf` / `dirOf`: the cases of the old inline helpers (`a/b/c.ts` → `c.ts` / `a/b`; `c.ts` → `c.ts` / `""`).
  - `ChangesList.test.ts`:
    - **`the ref is in mono inside one sentence`**: `.cl__target .cl__ref` reads `main`; `.cl__target`'s text is still `tw("filesModeComparedWith", "main")`.
    - **`no totals on an empty list`**: target resolved, no files: no `.cl__counts`, and the "no changes" note is shown.
    - **`uncommitted only: the reason, no ref`**: no `.cl__ref`.
    - **`each status gets its badge kind`**: M, A, D, R, T rows carry `cl__status--m|a|d|r|m`; the letter is the status.
    - **`rows are 30 px and the virtualiser knows it`**: the mocked virtualiser's `estimateSize()` returns 30 (read the options passed to it, as the file's mock already does with `inst.options`).
    - **`Retry is a small secondary button`**: `.cl__error button` has `btn ws-btn--secondary ws-btn--sm`.
    - Source rules: `.cl__row--active` uses `var(--ws-sel-bg)` and `var(--ws-sel-ring)`; `.cl__status` is 18 px with `border-radius: 5px`; no `--color-` token is left in the style block; no pill or `9999px`.
  - `FilesMode.test.ts`:
    - **`the Changes segment counts the changed files once read`**: 3 files: `.fm__seg-count` reads `3`, `aria-hidden="true"`.
    - **`no counter while unknown, at 0 or truncated`**: three loads (a rejected read, no files, `truncated: true`): no `.fm__seg-count`.
    - **`the segment count equals the mode path's`**: `changedCount` and `modeCount` (`sessionChrome.ts`) agree on the same changes. This is a pure assertion on the two helpers with a `TaskStat` built the way `taskStats.accept` builds it.
    - **`Whole repository is a small link`**.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/filesChrome.test.ts src/workspace/__tests__/ChangesList.test.ts src/workspace/__tests__/FilesMode.test.ts`.
- [ ] **Step 3: Implement.** Update the `radio` helper of `FilesMode.test.ts` as described.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/WorkspaceFilesMode.test.ts src/workspace/__tests__/WorkspaceModePath.test.ts src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/filesChrome.ts apps/desktop/src/workspace/FilesMode.vue apps/desktop/src/workspace/ChangesList.vue apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__/filesChrome.test.ts apps/desktop/src/workspace/__tests__/ChangesList.test.ts apps/desktop/src/workspace/__tests__/FilesMode.test.ts`
  - Message: `feat(workspace): the Files list with a counted segment, the compared ref in mono and status badges`

### Task 4: The commit area — fields and button levels, "Commit N files"

**Files:**
- Modify:
  - `apps/desktop/src/workspace/TaskCommitPanel.vue`: template at lines 355–534, styles at lines 571–end;
  - `apps/desktop/src/workspace/FilesMode.vue`: `.fm__commit` gets `border-top: 1px solid var(--ws-inset-border)`;
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`filesCommitButtonOne`, `filesCommitButtonOther`), only if open decision 1 is accepted.
- Test: more cases in `apps/desktop/src/workspace/__tests__/TaskCommitPanel.test.ts`. Its existing cases find controls by `data-action`, `.tcp__summary` and `.tcp__description`, and pass unchanged.

**Levels** (each control drops `tcp__btn*` and keeps its `data-action`):

| Control | Class |
|---|---|
| Commit (`data-action="commit"`) | `btn ws-btn--primary ws-btn--sm` |
| Generate with AI (`generate`) | `btn ws-btn--secondary ws-btn--sm` |
| Review (`review`), findings badge (`review-findings`) | `btn ws-btn--secondary ws-btn--sm` |
| Secrets badge (`secrets`) | `btn ws-btn--secondary ws-btn--sm tcp__warn` (`.tcp__warn { color: var(--ws-waiting-text) }`) |
| Stage all / Unstage all (`stage-all`, `unstage-all`) | `btn ws-btn--link ws-btn--sm` |
| Discard all (`discard-all`) | `btn ws-btn--danger ws-btn--plain ws-btn--sm` |
| Row icons (`stage`, `unstage`, `discard`) | unchanged `.tcp__icon` (icon tiles), colours to `--ws-*` |

- The Commit label: `staged.length > 0 ? twCount(staged.length, "filesCommitButtonOne", "filesCommitButtonOther") : tw("filesCommitButton")`. The agent-working question keeps `filesCommitButton` as its confirm label (`TaskCommitPanel.vue:174`).
- Generate keeps its label switch to "Generating the message…" and its disabled rule. The mockup's "✦" glyph is not added (no emoji icons).
- `.tcp__actions`: `gap: 8px; justify-content: flex-end; align-items: center`.

**Fields:** `.tcp__summary, .tcp__description`: `padding: 8px 10px; background: var(--ws-field-bg); border: 1px solid var(--ws-field-border); border-radius: var(--ws-radius-btn); color: var(--ws-text)`.
- `::placeholder`: `color: var(--ws-text-muted); opacity: 1`.
- `:focus-visible`: the global ring (no change).
- `[readonly]` keeps `opacity: 0.6`.

**The rest:**
- `.tcp`: `border-top: none` (the `.fm__commit` border carries it).
- `.tcp__form`: `gap: 8px; padding: 12px; border-top: 1px solid var(--ws-inset-border)`.
- `.tcp__head`: `color: var(--ws-text)`. `:hover`: `background: var(--ws-hover)`. Keep `.tcp__head` and its inset ring.
- `.tcp__section-title`, `.tcp__count`, `.tcp__folder`, `.tcp__chevron`, `.tcp__empty`, `.tcp__notice`: `color: var(--ws-text-muted)`.
- `.tcp__notice--error`: `var(--ws-danger-text)`.
- `.tcp__row:hover`: `background: var(--ws-hover)`.
- `.tcp__status[data-status]`: badge text colours (`--ws-badge-<kind>-text`), no box (the rows are dense).
- `.tcp__icon:hover`: `background: var(--ws-hover); color: var(--ws-text)`.
- No `--color-` token remains in the style block.

Strings (open decision 1):

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `filesCommitButtonOne` | `"Commit 1 file"` | `"Commiter 1 fichier"` | `"Hacer commit de 1 archivo"` | `"Fazer commit de 1 arquivo"` | `"提交 1 个文件"` |
| `filesCommitButtonOther` | `"Commit {0} files"` | `"Commiter {0} fichiers"` | `"Hacer commit de {0} archivos"` | `"Fazer commit de {0} arquivos"` | `"提交 {0} 个文件"` |

- [ ] **Step 1: Write the failing tests** (`TaskCommitPanel.test.ts`).
  - **`levels: Commit primary, Generate secondary, both small`**:
    - `[data-action=commit]` has `btn`, `ws-btn--primary` and `ws-btn--sm`, and no `tcp__btn`;
    - `[data-action=generate]` has `ws-btn--secondary` and `ws-btn--sm`;
    - exactly one `.ws-btn--primary` in the panel.
  - **`Discard all is a plain danger, Stage all a link`**.
  - **`the label counts the staged files`**: 2 staged gives `twCount(2, "filesCommitButtonOne", "filesCommitButtonOther")`; 0 staged gives `tw("filesCommitButton")` and the button is disabled with the blocker title.
  - **`Generate keeps its rule`**: disabled with nothing staged, enabled with one staged. Mock `useCommitMessage` as the file already does.
  - **`the agent-working question still says Commit`**: the confirm label is `tw("filesCommitButton")`.
  - Source rules:
    - `.tcp__summary` has `var(--ws-field-bg)`, `1px solid var(--ws-field-border)` and `var(--ws-radius-btn)`;
    - no `.tcp__btn` rule remains;
    - no `--color-` token;
    - no pill or `9999px`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/TaskCommitPanel.test.ts`.
- [ ] **Step 3: Implement.** Add the strings.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/FilesMode.test.ts src/workspace/__tests__/useTaskCommit.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/TaskCommitPanel.vue apps/desktop/src/workspace/FilesMode.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/TaskCommitPanel.test.ts`
  - Message: `feat(workspace): the commit area in the new language, Commit N files as the one primary`

### Task 5: `workspaceFiles.css` — toolbar, segments, file tabs, the All files tree

**Files:**
- Create: `apps/desktop/src/workspace/workspaceFiles.css`
- Modify:
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: `import "./workspaceFiles.css";` after line 115;
  - `apps/desktop/map/domains.mjs`: `workspace/workspaceFiles.css` after `workspace/workspaceTerminal.css` (line 841).
- Test:
  - `apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts`: add the sheet to `SHEETS` (line 14), with its own scope check;
  - `apps/desktop/src/workspace/__tests__/workspaceFiles.test.ts` (new, source rules).

**Interfaces — Consumes:** the shared components' existing classes:
- `FileEditorArea.vue:853-998`: `.fe__editor-pane`, `.fea__toolbar`, `.fe__action-btn`, `.fe__action-btn--active`, `.fe__header-divider`, `.fe__seg`, `.fe__seg-btn`, `.fe__tabs`, `.fe__tab`, `.fe__tab--active`, `.fe__tab--preview`, `.fe__tab-close`, `.fe__tab-dot`, `.fe__notice`, `.fe__empty`;
- `FileTreePane.vue:328-421`: `.ftp`, `.ftp__toolbar`, `.ftp__row`, `.ftp__row--active`, `.ftp__status--*`, `.ftp__badge`, `.ftp__scroll`.

**Produces:** `workspaceFiles.css`. Every selector starts with `.ws-root .ws-files` (or its `[data-theme="light"]` form).

Values:
- **Toolbar buttons** (`.ws-root .ws-files .fe__action-btn`) take the secondary small look, written out (they are not `.btn`):
  - `padding: 4px 10px; border: 1px solid var(--ws-btn-secondary-border); border-radius: var(--ws-radius-sm); background: var(--ws-btn-secondary-bg); color: var(--ws-btn-secondary-text); font-size: var(--font-size-base); font-weight: var(--font-weight-semibold); gap: 6px`;
  - `:hover:not(:disabled)`: `background: var(--ws-btn-secondary-hover)`;
  - `.fe__action-btn--active`: `color: var(--ws-link); border-color: var(--ws-sel-ring)`;
  - `:disabled` keeps the shared `opacity: 0.4`.
- **`.fe__header-divider`**: `background: var(--ws-line)`.
- **Diff | File and the side switches** (`.fe__seg`, `.fe__seg-btn`), same values as `.fm__seg` in Task 3:
  - `.fe__seg`: `padding: 3px; gap: 2px; background: var(--ws-track); border: none; border-radius: 9px`;
  - `.fe__seg-btn`: `padding: 4px 10px; border-radius: var(--ws-radius-sm); color: var(--ws-text-muted)`;
  - `[aria-checked="true"]`: `background: var(--ws-seg-on-bg); color: var(--ws-text); box-shadow: var(--ws-seg-on-shadow)`;
  - `[aria-disabled="true"]` keeps its `opacity: 0.4`.
- **`.fea__toolbar`** when it is not hosted (it always is in Files mode after Task 2; this is a fallback for the first render): `border-bottom-color: var(--ws-inset-border)`.
- **File tabs:**
  - `.fe__tabs`: `gap: 2px; padding: 6px 10px 0; border-bottom: 1px solid var(--ws-inset-border)`;
  - `.fe__tab`: `border-right: none; border-radius: var(--ws-radius-sm) var(--ws-radius-sm) 0 0; padding: 6px 12px; color: var(--ws-text-muted); font-family: var(--font-mono); font-size: var(--font-size-sm)`;
  - `.fe__tab:hover`: `background: var(--ws-hover); color: var(--ws-text)`;
  - `.fe__tab--active`: `background: var(--ws-panel); color: var(--ws-text); box-shadow: inset 0 -2px 0 var(--ws-accent)`;
  - `.fe__tab-dot`: `background: var(--ws-accent)`;
  - `.fe__tab-close`: `opacity: 0`; on `.fe__tab:hover` / `.fe__tab:focus-visible` / `.fe__tab--active`: `opacity: .7`.
- **`.fe__notice`**: `color: var(--ws-text-muted); border-bottom-color: var(--ws-inset-border)`.
- **The All files tree:**
  - `.ftp`: `border-right: none; background: transparent`;
  - `.ftp__toolbar`: `padding: 0 12px 8px; border-bottom: none; color: var(--ws-text-muted)`;
  - `.ftp__row`: `border-radius: 8px; color: var(--ws-text-secondary)`;
  - `.ftp__row:hover`: `background: var(--ws-hover)`;
  - `.ftp__row--active` (the tree's cursor row): `background: var(--ws-sel-bg); color: var(--ws-text); box-shadow: inset 0 0 0 1px var(--ws-sel-ring)`;
  - `.ftp__scroll:focus-visible`: `box-shadow: inset 0 0 0 2px var(--ws-accent)`;
  - `.ftp__status--added, --untracked, --renamed`: `var(--ws-badge-a-text)`; `--modified`: `var(--ws-badge-m-text)`; `--deleted, --conflicted`: `var(--ws-badge-d-text)`;
  - `.ftp__badge`: `border-radius: 5px; background: var(--ws-badge-m-bg); color: var(--ws-badge-m-text)`; `--conflicted`: the D pair.
  - The tree's rows are positioned by `FileTreePane` (`rowStyle`, indentation by depth). They take no side margin here: a margin would shift its indentation math.
- **The Files mode's `.fm__scope`** (workspace-owned): `padding: 0 12px 8px; color: var(--ws-text-muted)`, in `FilesMode.vue`, already done in Task 3.
- No `animation` or `transition` declarations.

- [ ] **Step 1: Write the failing tests.**
  - `workspaceTheme.scope.test.ts`:
    - `SHEETS` gains `"workspaceFiles.css"`, so `every rule is scoped`, `only WorkspaceBody.vue imports` and `no pill radius` run on it;
    - add **`every workspaceFiles.css rule is under .ws-root .ws-files`** (regex `^(\[data-theme="light"\] )?\.ws-root \.ws-files(?![\w-])`);
    - add **`the files scope check rejects look-alike class names`** (`.ws-root .ws-filesx` and `.ws-root .ws-files-old` fail).
  - `workspaceFiles.test.ts` (source rules through `ruleBodies`):
    - `toolbar buttons look like small secondary buttons` (border, background and colour variables, `--ws-radius-sm`);
    - `the active toolbar button is a link-coloured secondary`;
    - `Diff | File is a segmented track`;
    - `the active file tab has the accent underline`;
    - `tree rows: hover, cursor as the selected row`;
    - `no --color- token is set, only read through var() fallbacks` (no declaration whose property starts with `--color-`; the remap stays in `workspaceTheme.css` only);
    - `no animation or transition`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts src/workspace/__tests__/workspaceFiles.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
  - Also run `pnpm vitest run src/workspace src/__tests__/appMap.test.ts src/components/__tests__/FileEditorArea.test.ts src/components/__tests__/FileTreePane.test.ts`.
  - `git diff --stat -- apps/desktop/src/components` must be empty.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceFiles.css apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts apps/desktop/src/workspace/__tests__/workspaceFiles.test.ts`
  - Message: `feat(workspace): Files toolbar, segments, file tabs and tree in the new language`

### Task 6: The diff and the empty state (`workspaceFiles.css`)

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceFiles.css`
- Test: more cases in `workspaceFiles.test.ts`

**Interfaces — Consumes:** `DiffViewer.vue`'s classes (`DiffViewer.vue:650-1000`, styles 1085–1470):
- header: `.diff-viewer`, `.diff-header`, `.diff-file-info`, `.diff-stat--add`, `.diff-stat--del`, `.diff-mode-toggle`, `.diff-mode-btn`, `.diff-mode-btn--active`, `.diff-minimap`;
- hunks and lines: `.hunk-header`, `.diff-line--context|add|delete`, `.line-no`, `.line-marker`, `.line-content`;
- side by side: `.sbs-cell--context|add|delete|empty`, `.sbs-gutter`.

Values:
- **`.diff-viewer`**: `background: var(--ws-inset)`.
- **`.diff-header`**:
  - `background: transparent; border-bottom-color: var(--ws-inset-border); padding: 8px 14px`;
  - `.diff-file-info { display: none }`: the Files header row (Task 2) already shows the path, so the name and path are not repeated (call 2). The stats, hunk navigation and inline / side-by-side toggle stay.
- **`.diff-stat--add` / `--del`**: `var(--ws-add)` / `var(--ws-del)`.
- **`.diff-mode-toggle`**: `background: var(--ws-track); border-radius: 9px; padding: 3px`. `.diff-mode-btn`: `border-radius: var(--ws-radius-sm); color: var(--ws-text-muted)`. `.diff-mode-btn--active`: `background: var(--ws-seg-on-bg); color: var(--ws-text); box-shadow: var(--ws-seg-on-shadow)`.
- **`.hunk-header`**: `background: var(--ws-inset); color: var(--ws-text-muted); border-bottom-color: var(--ws-inset-border)`.
- **Lines:**
  - `.diff-line--context`, `.sbs-cell--context`: `background: var(--ws-inset)`;
  - `.diff-line--add`, `.sbs-cell--add`: `background: var(--ws-diff-add-bg)`;
  - `.diff-line--delete`, `.sbs-cell--delete`: `background: var(--ws-diff-del-bg)`;
  - `.sbs-cell--empty`: `background: var(--ws-hover)`;
  - `.sbs-gutter`: `background: var(--ws-inset-border)`.
- **Line numbers** (every `.line-no`, including the add / delete variants): `color: var(--ws-diff-lineno); opacity: 1; border-right-color: var(--ws-inset-border)`. The `.diff-line--add .line-no:nth-child(2)` / `.diff-line--delete .line-no:first-child` rules and the `sbs` equivalents also become `var(--ws-diff-lineno)` at opacity 1. Their 0.7 opacity fails 4.5:1 in light.
- **Markers**: `.diff-line--add .line-marker`, `.sbs-cell--add.line-marker`: `color: var(--ws-add)`; the delete ones `var(--ws-del)`.
- **`.diff-line--delete .line-content`**: `opacity: 1` (0.8 drops the text under 4.5:1 on the light tint; the tint and the marker say "removed").
- **`.diff-minimap`**: `background: var(--ws-inset); border-left-color: var(--ws-inset-border)`.
- **The empty state** (no tab open), centred with an icon and one line:
  - selector `.ws-root .ws-files .fe__editor-pane:not(:has(> .fe__tabs)) > .fe__empty`. With no tab, there is no `.fe__tabs`; every other `.fe__empty` (loading, binary, the diff's placeholders) needs an active tab, hence tabs;
  - values: `flex-direction: column; gap: 10px; color: var(--ws-text-muted); font-size: var(--font-size-sm)`;
  - `::before`: `content: ""; width: 28px; height: 28px; background: var(--ws-empty-icon); -webkit-mask: url("data:image/svg+xml,…") center / contain no-repeat; mask: …`. The mask is an inline stroke "file" icon: a document outline with a folded corner, stroke 1.75, the same `viewBox="0 0 24 24"` style as the toolbar icons.
  - `:has()` is in WebKit (macOS, WebKitGTK ≥ 2.42) and WebView2. Where it is missing, the line shows without the icon, which is harmless.
- No `animation` or `transition`.

- [ ] **Step 1: Write the failing tests** (`workspaceFiles.test.ts`, source rules):
  - `added and removed lines take the workspace tints, both modes` (inline and `sbs`);
  - `line numbers are opaque and use --ws-diff-lineno` (every rule for a selector ending in `.line-no` sets `opacity: 1`);
  - `removed text keeps full opacity`;
  - `the diff header drops the repeated path, keeps stats and toggles` (`.diff-file-info` is `display: none`; no rule hides `.diff-stats`, `.diff-hunk-nav` or `.diff-mode-toggle`);
  - `the empty state has an icon in --ws-empty-icon, only without tabs` (the selector contains `:not(:has(> .fe__tabs)) > .fe__empty`; `::before` has `background: var(--ws-empty-icon)` and a `mask`).
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceFiles.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts src/components`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceFiles.css apps/desktop/src/workspace/__tests__/workspaceFiles.test.ts`
  - Message: `feat(workspace): the Files diff on the inset with readable tints, and an empty state with an icon`

### Task 7: Focus rings in the new Files layout (verify, then pin)

The slice 4 rule (`workspaceTheme.css:265-268`) already draws inset rings for `.fe__tab`, `.fe__seg-btn`, `.fm__seg-btn` and `.tcp__head` under `.ws-centre`. Task 2 adds 20 px of room around both insets, but each inset clips (`overflow: hidden` for its radius).

**Files:**
- Modify, only if Step 1 finds a cut ring: `apps/desktop/src/workspace/workspaceTheme.css` (the same `:is(…)` list, both heads) and `apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts:77` (the pinned list).

- [ ] **Step 1: Find the clipped rings.**
  - In `pnpm dev:web` (outside the sandbox), dark then light, open a task with changes in Files mode, a file open in Diff, then in File, then All files.
  - Tab through every control of both insets: segments, list, Retry, the tree, toolbar buttons, Diff | File, side switches, file tabs, commit head, fields, buttons, the resizer.
  - List each element whose ring is cut by an inset edge, with its class. Expected candidates: `.cl__scroll` and `.ftp__scroll` (already inset `box-shadow` rings), `.fm__resize`, the first and last toolbar buttons. Check them rather than assume them.
  - Write the list into the commit message body (or "none found").
- [ ] **Step 2:** If the list is not empty, add its selectors to the `:is(…)` list (never a `.btn` level or a filled segment), and update the pinned list in `workspaceEdgeRoom.test.ts`. Run `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Recheck live.** Repeat the Step 1 walk: no ring is cut.
- [ ] **Step 4: Commit** (only if something changed).
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts`
  - Message: `fix(workspace): Files mode focus rings are not cut at the inset edges`

### Task 8: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify:
  - `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over);
  - `ROADMAP.md`: the "Files mode" bullet of the "workspace's own visual language" block (`ROADMAP.md:315`), marked done with the date, a "Slice 5, as built" note (decisions, calls, figures, QA owed), and the follow-ups;
  - `CHANGELOG.md` (`[Unreleased]`, under the workspace preview entry).

- [ ] **Step 1: Checks.** `pnpm exec vue-tsc --noEmit` must give no error (this proves the five dictionaries). `pnpm vitest run` (the whole desktop suite) must pass.
- [ ] **Step 2: Bundle and shared code.**
  - `pnpm build && node perf/bundle-check.mjs`.
  - Main JS and main CSS have exactly Task 1's baseline byte sizes. `grep -l -- '--ws-' dist/assets/index-*.css` lists nothing.
  - Total: if it is above 5325, set `total_max_kb` to the measured figure with the history line of Global Constraints.
  - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA.**
  - **Setup:**
    - run `pnpm dev:web` outside the sandbox, with the workspace preview on;
    - open `devlint/gitwant-git-tests`, seeded through `localStorage`;
    - use a linked worktree with committed and uncommitted changes, including an added, a deleted, a renamed and a binary file, one staged file, and a long path.
  - Do it in **dark** and then **light**, side by side with the Files part of `files-integration-v3.html`.
  - **Panel:**
    - two insets on the panel with 20 px around them and a 12 px radius on the outer corners;
    - the resizer still drags and still answers the arrow keys.
  - **List:**
    - "Changes N | All files" on a track, N equal to the mode path's Files counter, no count on a clean task;
    - "Compared with `<ref>`" with the ref in mono, then `· +x −y` equal to the sum of the rows;
    - the uncommitted-only line on a detached HEAD;
    - badges M/A/D/R (T as M) in their colours; names in mono, folders dimmed; +/−; "binary" for the binary file;
    - the selected row as in the sidebar;
    - keyboard: one tab stop, arrows move the cursor ring, Enter opens.
  - **All files:** the tree rows, cursor and status letters in the new colours; "Whole repository" as a link.
  - **Commit area:**
    - fields with a visible border;
    - "Generate with AI" secondary;
    - "Commit 2 files" primary, and "Commit" (disabled) with nothing staged;
    - Stage all as a link, Discard all as a red text button;
    - the secrets and review badges when they apply;
    - commit once for real through the gates.
  - **Diff side:**
    - the header row with the path (folder dimmed), then Edit, Save, Undo, Blame as small secondary buttons and Diff | File as a segmented control;
    - Edit on (link-coloured), Blame on, and the side switches on a file with uncommitted changes;
    - file tabs with the accent underline;
    - DiffViewer's own header shows stats and the inline / side-by-side toggle, without repeating the path;
    - tints, line numbers and markers readable in both modes;
    - the editor (File view) on the inset;
    - with no tab open: the icon and one line, centred.
  - **Nothing faked:** no "written by" strip anywhere.
  - **Permission card in Files mode:** still above the content (`.ws-perms`), naming its tab.
  - **Classic interface** (Settings, then back to classic): the Files view (tree, editor toolbar, tabs, diff), a PR review diff and a commit diff look as before in both themes.
  - **Reduced motion** (macOS setting on): nothing new moves.
  - **Contrast spot-checks** with the devtools picker: light badges, line numbers on the light tints, the count square, field borders, the empty icon.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Docs.**
  - Update `ROADMAP.md`: slice 5 done, with the maintainer's decisions vs my calls, the figures, Task 7's list, and the QA owed (Tauri packaged on macOS, Windows, Linux; `:has()` on the Linux WebKitGTK of the packaged app).
  - Update `CHANGELOG.md`.
  - Commit: `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs`, message `docs(v4): visual language, Files mode`.

## Open decisions (for the maintainer, before Task 1)

1. **"Commit N files" or "Commit".** The spec and the mockup say "Commit 3 files". The panel knows the staged count (`staged.length`), so the label can count without faking. That means two new keys in the five dictionaries (Task 4). **Recommendation: count** (staged files only, plain "Commit" at 0, where the button is disabled anyway).
2. **Field borders at 3:1.** The mockup's field (`.in`) has a 1 px `#ffffff14` border, about 1.2:1 on the inset, and its fill barely differs from the inset. The 3:1 rule for graphics then calls for a visible border (`#6e6e88` / `#86829f`, the idle ring colours already approved in slices 1–3). The alternative is the mockup's faint border, letting the placeholder text identify the field. **Recommendation: 3:1 borders**, consistent with the rule the earlier slices applied.
3. **The diff's repeated path.** With the path in the Files header row (Task 2), `DiffViewer`'s own header repeats the file name and path in Diff view. **Recommendation: hide `.diff-file-info` in Files mode only** (Task 6). Its stats, hunk navigation and inline / side-by-side toggle stay, and the classic views keep it.
4. **List width 300 px.** The spec says "list (300 px)". The list is resizable today, with a default of 280 px (`useFilesModeWidth.ts:6`) shared by every task and stored once dragged. **Recommendation: leave the default at 280**, because 20 px is not worth a behaviour change. Alternative: 300 for new users only (the stored width stays), a one-line change plus its test.

## Calls made in this plan (builder's, for the maintainer's review)

- **The toolbar goes into a Files header row through `FileEditorArea`'s existing `toolbarTarget`.** This gets the mockup's one-row header (path, Diff | File, Edit / Blame) without editing the shared component or rebuilding its toolbar. The file tabs stay below it, as the shared area draws them.
- **Save and Undo stay in the header** beside Edit and Blame (they exist; the mockup omits them). All four take the small secondary look.
- **The list's visible "N files" moves into the Changes segment** as a count square. The sentence keeps it for screen readers. The ref in "Compared with" is drawn in mono by splitting the translated sentence around its placeholder, so word order stays each language's.
- **Badge colours:**
  - M amber, as in the mockup (the waiting hue, but in a status square, not a node);
  - A green, D red;
  - R violet (plan);
  - T coloured as M.
- **Line numbers and removed lines at full opacity** in Files mode: DiffViewer's 0.5 / 0.7 / 0.8 opacities fail 4.5:1 in light.
- **The empty-state icon uses a CSS mask on `::before`**, selected with `:has()`. A class hook in `FileEditorArea` was avoided to keep the shared component untouched.
- **The tree (All files) gets the row look without side margins:** `FileTreePane` positions and indents its rows itself.
- **"Generate with AI" has no "✦" glyph** (no emoji icons, spec anti-goals). It stays text, as today.
- **`workspaceFiles.css` is imported by `WorkspaceBody.vue`,** like the other two workspace stylesheets, rather than by the async `FilesMode.vue`. The scope test's "only WorkspaceBody imports" rule holds, and the CSS stays in the workspace chunk either way.
- **Spec contradictions found:**
  - "Changed N" vs the existing label "Changes" ("Modifications" in French): the existing label is kept, with the count square;
  - "Compared to `origin/main`": the line names the target `useTaskChanges` resolved (stack parent, creation branch, default branch or upstream) with the existing "Compared with" wording, and is replaced by the uncommitted-only reason when no target resolves;
  - the spec's one-row diff header (path, Diff | File, Edit / Blame) vs its own rule of no workspace-owned rebuild of a diff header: resolved by the `toolbarTarget` call above.
