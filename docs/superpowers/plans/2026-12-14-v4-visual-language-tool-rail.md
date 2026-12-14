# v4 Visual Language (Git rails) — Tool Rail, Pane Frames, Popovers, Launcher and Empty States Implementation Plan (slice 7a)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the first part of slice 7 of the workspace's own visual language, **7a**. It covers every surface the workspace owns that still has the old look. Dialogs and the rail windows go to **7b** (decision 1).
- **The tool rail** becomes 46 px on the ground:
  - its buttons are 34 px tiles (the panel colour; white with a ring in light) with the existing stroke icons (`ToolIcon`);
  - a shown view's tile is filled violet with a white icon;
  - a disabled rail is muted by colour, not by opacity;
  - search stays at the bottom, and the tooltips are unchanged.
- **The split panes' frames** (Git Tree, PR, restore points) get one shared head: the view's icon in an accent tile (the rail's icon), the title, and a close button in the new language. They already are panels of their own (slice 1, `WorkspaceBody.vue:2155-2163`). Their contents (`CommitGraph`, `PrDetailView`) are not touched.
- **Empty states** take one shape, a new `workspace/WorkspaceEmpty.vue`: a centred icon in an accent tile, one sentence, and at most one primary action. It is used for:
  - the PR pane with no PR, and when the PR cannot be read here;
  - the restore pane with Time Machine off, and with no point yet;
  - the empty activity panel;
  - the task launcher, where the agents are secondary buttons with their icons;
  - the centre with no repository.
- **The activity panel** becomes a popover panel:
  - its days are section heads;
  - its events hang on a trunk, each with a node marker in its kind's colour around the existing icon;
  - Mark all read and Clear are small secondary buttons.
- **The remaining strips** take the new language:
  - the Requests popover (same frame as Activity);
  - the Claude Code hooks banner (an inset card, buttons by level);
  - the centre's error and notice lines;
  - the unclaimed sessions notice in the sidebar.

**Architecture:** Everything lands in the workspace chunk or in lazy chunks. Nothing new is imported by main-chunk code.
- **Every component edited is workspace-owned:** `ToolRail.vue`, `GitTreePane.vue`, `PrPane.vue`, `RestorePane.vue`, `ActivityPanel.vue`, `RequestsPanel.vue`, `TaskLauncher.vue`, `ClaudeHooksBanner.vue`, `UnclaimedSessions.vue`, `WorkspaceBody.vue`. Each is imported only from `src/workspace/` (Task 0 checks it with `grep`).
  - `WorkspaceBody` imports `ToolRail`, `TaskLauncher`, `RequestsPanel`, `ActivityPanel`, `UnclaimedSessions` and `ClaudeHooksBanner` statically (`WorkspaceBody.vue:51-53`, `:70-73`, `:90`).
  - It imports the three panes through `defineAsyncComponent` (`WorkspaceBody.vue:127-129`).
- **Shapes that repeat live in `workspace/workspaceTheme.css`.** That sheet is loaded only by `WorkspaceBody.vue` (`:114`), so it is in the workspace chunk. Two shapes repeat:
  - **`.ws-pane-head`**, the head of the three panes and the two popovers (five copies today, each scoped);
  - **`.ws-popover`**, the frame of Activity and Requests.

  Their scoped copies are removed: a scoped `.x[data-v]` rule (0,2,0) ties with `.ws-root .ws-pane-head` (0,2,0), and a tie would depend on load order.
- **One new component, `workspace/WorkspaceEmpty.vue`,** used six times. It takes props and slots only, and imports `ToolIcon` (unchanged).
- **One new pure helper, `workspace/activityChrome.ts`:** the marker colour for each feed kind.
- **Shared components are not edited:** nothing under `src/components` or `src/composables`, including `ToolIcon.vue`, `toolIcons.ts`, `AgentIcon.vue`, `BaseModal.vue`, `CommitGraph.vue` and `PrDetailView.vue`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), pnpm.

**Decisions:** open for the maintainer (see "Open decisions" at the end). Each has a recommendation, and the tasks below already follow it. A different answer changes only the task named in the decision.

**Spec:** `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`. This plan covers build slice 7, minus dialogs (decision 1), and these sections of the spec:
- "Shell" (split panes as panels: their frames);
- "Tool rail";
- "Empty states, launcher, activity panel, dialogs", minus dialogs;
- "Buttons (four levels)";
- "Data: show only what is known";
- the non-goals: v3 windows, `CommitGraph` and `MergeEditor` internals are untouched, with no new behaviour, shortcut or setting, and the classic interface is untouched.

**Reference mockups (local, gitignored).** They are **not** in the main checkout or in this worktree. They are only in the `v4` worktree: `/Users/laurent/Projects/GitWand/.worktrees/v4/.superpowers/brainstorm/70355-1797243798/content/`.
- `session-v3-light-5.html` is the final rail, both themes:
  - `.rail` (line 65): 46 px, 8 px gap, 8 px padding;
  - `.rail span` (line 66): 34 px tiles;
  - dark override (line 116): icon `#b9b9d0`, active `#7c3aed` with a white icon;
  - light (lines 113–115): white tile, shadow `0 1px 3px #1d1b2e18` and inset ring `#e4e1ef`, icon `#3f3b5c`, hover `#1d1b2e`, active filled with a white icon and a glow;
  - the rail markup with real stroke icons at 17 px (line 179).
- `session-c-v3.html` gives the dark Session layout (rail at lines 65–68 and 137–139). Its translucent active tile (`#7c3aed33` / `#c4b5fd`) is superseded by light-5 and by the spec (see "Spec contradictions").
- `components-c.html` gives the button levels (lines 10–18) and the "Archives + état vide Pull request" box (lines 40–41, 93–99): a dashed box, an accent glyph, a bold title, one sentence, and "Ouvrir Intégration" as a small primary.
- `files-integration-v3.html` gives the empty state of the Files diff, already built in slice 5 (`workspaceFiles.css:315-328`): the accent icon above one line.
- **What no mockup draws:** the pane heads, the activity panel, the launcher, the Requests popover, the hooks banner, the notice lines. Their values are this plan's, marked "plan", and built from the existing variables.

**Previous plans:**
- Slices 1–3: `docs/superpowers/plans/2026-12-14-v4-visual-language-shell-sidebar.md`.
- Slice 4: `docs/superpowers/plans/2026-12-14-v4-visual-language-centre-terminal.md`.
- Slice 5: `docs/superpowers/plans/2026-12-14-v4-visual-language-files-mode.md`.
- Slice 6: `docs/superpowers/plans/2026-12-14-v4-visual-language-integration-restore.md`, merged in `v4` at 4c187677.

What they built and this plan reuses:
- the variables in `workspace/workspaceTheme.css`, including `--ws-tile`, `--ws-trunk`, `--ws-accent-soft`, `--ws-empty-icon` (slice 5) and the status rings `--ws-waiting-ring`, `--ws-pr-ring`, `--ws-you`, `--ws-idle`;
- the button levels `.btn.ws-btn--primary|secondary|link|danger|plain` and `ws-btn--sm` (`workspaceTheme.css:241-307`);
- the inset focus-ring rule (`workspaceTheme.css:319-322`) and its pin (`workspaceEdgeRoom.test.ts:69-92`);
- the pane-head padding pin (`workspaceEdgeRoom.test.ts:31`, `:47-50`);
- the CSS test helpers in `workspace/__tests__/cssRules.ts` (`strip`, `splitSelectorList`, `balancedParens`, `selectors`, `ruleBodies`);
- the contrast test's `check4` (`workspaceTheme.contrast.test.ts:246-254`) and `over()`, and the scope test (`workspaceTheme.scope.test.ts`);
- the panel rule of the shell, pinned by `workspaceShellFrame.test.ts`;
- the restore rail's node geometry (`RestorePane.vue`, `.ws-restore__points` / `.ws-restore__node`), for the activity trunk;
- slice 6's lessons:
  - a refused or gone label is muted by colour, never by `opacity`;
  - a state rule is listed with its `:hover`, after the plain `:hover`;
  - a light hover must differ from its surface.

## Global Constraints

- **Branch and commits:**
  - Work on branch `v4-tool-rail` in the worktree `.worktrees/v4-tool-rail`, already cut from `v4` at 4c187677. Deps are installed and `packages/core` is built.
  - The maintainer gives the go for the `--no-ff` merge back into `v4`.
  - Run `git commit` outside the sandbox. Commit messages use a conventional prefix and carry no attribution lines.
- **Commands, from `apps/desktop`:**
  - `pnpm vitest run <files>`;
  - `pnpm exec vue-tsc --noEmit` (`packages/core` is already built; rebuild it with `pnpm --filter @gitwand/core build` if `dist/` is missing);
  - `pnpm build && node perf/bundle-check.mjs`.
- **Main bundle must not grow.**
  - The baseline recorded by slice 6 is `index-*.js` at 1 048 830 bytes and `index-*.css` at 138 017 bytes. Task 0 re-measures both at 4c187677 and uses the measured figures from then on.
  - Nothing this plan touches is in the main chunk. If either file grows, stop and report.
  - `grep -l -- '--ws-' dist/assets/index-*.css` must list nothing.
- **Total budget:** `total_max_kb` is 5333 (`perf/bundle-check.mjs:319`).
  - If the build goes over, raise it to the measured figure, as the standing authorisation allows, and report both figures.
  - Add a dated history line after the last one (`perf/bundle-check.mjs:314`): `2026-12-1x (v4 visual language, slice 7a) … KB — tool rail tiles, the shared pane head and popover frame, WorkspaceEmpty, the activity trunk and its markers, activityChrome.ts; all in the workspace chunk and the lazy pane chunks, main JS … B and main CSS … B unchanged.`
- **Workspace CSS lives in these places:**
  - `workspace/workspaceTheme.css`: variables, button levels, edge rings, and now `.ws-pane-head` and `.ws-popover`;
  - the scoped styles of the components edited.

  Nothing is added to `assets/main.css`.
- **The classic interface is unchanged.**
  - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty at the end.
  - The classic header's actions, `SearchPalette` (which also uses `ToolIcon`), the classic Git Tree and the classic PR view look the same.
- **Specificity gotchas:**
  - **Shared head and popover vs scoped rules.** `.ws-root .ws-pane-head` and `.ws-root .ws-popover` are (0,2,0). They tie with a scoped `.ws-tree__head[data-v-x]` or `.ws-activity[data-v-x]`. So the scoped rules for the head (`.ws-tree__head`, `.ws-tree__title`, `.ws-tree__close`, and the same for `ws-pr`, `ws-restore`, `ws-activity`, `ws-requests`) are **removed**. The scoped frame properties of `.ws-activity` and `.ws-requests` (`background`, `border`, `border-radius`, `box-shadow`) are removed too. Their positioning stays scoped. Tests check that none is left.
  - **Rail tiles vs `.btn--icon`.** The global `.btn--icon:hover:not(:disabled)` is (0,3,0) (`assets/main.css:402`). The rail's hover is written `.ws-rail__tile:hover:not(.btn--disabled)`, which is (0,4,0) once scoped. The global `.btn--disabled` (`main.css:332`, opacity .4) is overridden by `.ws-rail__tile.btn--disabled`, which is (0,3,0) once scoped.
  - **The close buttons vs `.btn--icon`.** `.ws-root .ws-pane-head__close:hover:not(:disabled)` is (0,4,0) and beats the global (0,3,0).
  - **Button levels vs `btn--*`.** A control that takes a `ws-btn--*` level drops `btn--primary` / `btn--secondary` / `btn--ghost` / `btn--sm`. It keeps its other classes (`ws-pr__integration`, `ws-restore__settings`, `ws-requests__go`, `data-launch`, …), which tests use.
  - **State rules are listed with their `:hover`.** The pressed rail tile is written `X[aria-pressed="true"]:not(.btn--disabled), X[aria-pressed="true"]:not(.btn--disabled):hover`, after the plain `:hover` rule.
- **Theme switch:** `<html data-theme="dark|light">` (`composables/useTheme.ts`). Dark values go on `.ws-root`, light overrides on `[data-theme="light"] .ws-root`.
- **No pill radius:**
  - rail tiles and buttons: `--ws-radius-btn` (8 px; the mockup's 9 px is rounded to the spec's radius);
  - pane-head icon tile and close: `--ws-radius-sm` (7 px);
  - popovers: `--ws-radius-panel` (14 px);
  - the empty-state tile and the hooks card: `--ws-radius-row` (10 px) and `--ws-radius-frame` (12 px);
  - activity rows: 8 px.
  - Circles are kept only for non-interactive marks: the activity node markers.
- **Reduced motion:** this slice adds no animation and no transition. Tests check the edited style blocks for none. Existing ones that are not edited stay as they are: the unclaimed chevron (`UnclaimedSessions.vue`, `transition: transform`) and the resizers (`WorkspaceBody.vue:2165-2174`).
- **Contrast:** text ≥ 4.5:1, icons and graphics ≥ 3:1, in both themes, enforced by extending `workspaceTheme.contrast.test.ts`.
  - Graphics here are rail icons, the active tile against the ground, pane-head icons, empty-state icons and activity markers.
  - Translucent backgrounds are composited over the surface they sit on before measuring.
  - A disabled rail tile is muted with `--ws-text-muted`, never with `opacity`.
  - A gone activity task is muted with `--ws-text-muted`, not with today's `opacity: .7` (`ActivityPanel.vue:297-299`).
  - **Light hover is checked against its surface:** the rail tile hover against the white tile, an activity row's hover against the panel.
- **Strings:**
  - Every user-visible string goes through `tw()` / `twCount()`, with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`. Those dictionaries are typed `Record<WorkspaceKey, string>`, so `vue-tsc` fails on a missing key.
  - Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code.
  - This slice adds one key, `noRepoLine` (Task 7). It removes none.
- **App map:**
  - New source files go in `apps/desktop/map/domains.mjs`, in the `shell` domain:
    - `workspace/activityChrome.ts` after `workspace/activityFeed.ts` (line 741);
    - `workspace/WorkspaceEmpty.vue` after `workspace/TaskLauncher.vue` (line 794).
  - `WorkspaceEmpty.vue` also gets a `FATES` entry after `"workspace/TaskLauncher.vue"` (line 1201).
  - `src/__tests__/appMap.test.ts` must pass.
- **Data: only what the workspace already knows.** An unknown part is left out, never a placeholder.
  - **Rail:** `railState` (`disabledReason`, `issueAvailable`, `releaseNotesAvailable`) and `railPressed` (`WorkspaceBody.vue:2051-2059`). No count or badge on a tile: none is known.
  - **Pane heads:** the view (tree, PR, restore) and its existing title. No PR number, branch or count in the head.
  - **Activity:** `FeedEntry` (`activityFeed.ts:13-24`): `kind`, `at`, `read`, `title`, `body`, the task label. A kind that does not say how something ended gets the idle colour: `pr-closed` (closed or merged is not in the kind), `review-decided` (approved or changes requested is not in the kind), `agent-finished` and `pr-comment`.
  - **Empty states:** the existing sentences. The PR pane's mockup has a title and a sentence; this plan keeps one sentence (the spec's rule).
- **No new behaviour:** no new Tauri command, no new setting, no new shortcut, no new action.
  - These are unchanged: clicks, Esc and click-outside of the popovers (`ActivityPanel.vue:93-134`), focus return to the bell, the rail's keyboard model (`ToolRail.vue:85-105`), its `aria-disabled` rule, its tooltips and its single tab stop.
  - Unchanged in the panes: Esc in the Git Tree pane and the panes' reads.
  - The activity panel keeps its place, over the centre at the top right (`ActivityPanel.vue:210-224`).
- **Existing hooks kept** (tests and code depend on them):
  - rail: `.ws-rail`, `role="toolbar"`, `btn btn--icon` on every button (`toolRailComponent.test.ts:181`), `btn--disabled`, `aria-pressed`, `.ws-rail__sep` with `role="separator"`, `.ws-rail__search`, `.ws-body__rail` (`workspaceShellFrame.test.ts:61`, `WorkspaceTreePane.test.ts:102`, `WorkspacePrPane.test.ts:218`);
  - panes: `.ws-tree`, `.ws-tree__head`, `.ws-tree__title` (`GitTreePane.test.ts:163`), `.ws-tree__close`, `.ws-tree__error`, `.ws-tree__back`, `.ws-tree__layer`; `.ws-pr`, `.ws-pr__head`, `.ws-pr__close` (`PrPane.test.ts:142`), `.ws-pr__state`, `.ws-pr__line`, `.ws-pr__integration`, `.ws-pr__retry`, `.ws-pr__body`, `.ws-pr__send-error`; `.ws-restore__head`, `.ws-restore__close`, `.ws-restore__state`, `.ws-restore__settings`, `.ws-restore__line` and every slice 6 restore hook;
  - popovers: `#ws-activity-panel`, `.ws-activity`, `.ws-activity__row`, `--unread`, `--gone`, `.ws-activity__day`, `.ws-activity__empty`; `#ws-requests-panel`, `.ws-requests`, `.ws-requests__go`;
  - launcher: `.ws-launcher`, `[data-launch="shell|claude|codex|opencode|antigravity"]` (`WorkspaceShell.test.ts:283`, `:1163`, `:1231`);
  - centre: `.ws-centre__empty`, `.ws-centre__norepo`, `.ws-centre__loading`, `.ws-error`, `.ws-notice`, `.ws-error__text`, `.ws-error__close`;
  - banner: `.ws-hooks`, `.ws-hooks__ok`; unclaimed: `.ws-unclaimed__toggle`, `.ws-unclaimed__open`, `.ws-unclaimed__close`, `.ws-unclaimed__close-all`.
- **Tests:** component tests fake the composables and pass props, as `toolRailComponent.test.ts`, `PrPane.test.ts`, `RestorePane.test.ts` and `ActivityPanel.test.ts` do today. No test in this plan reads git.

### Variables added in this slice (in `workspaceTheme.css`; "plan" marks a value the mockups do not give)

| Variable | Dark | Light | Source |
|---|---|---|---|
| `--ws-rail-tile` | `#14141c` | `#ffffff` | mockup `.rail span` (light-5:66, :113) |
| `--ws-rail-tile-shadow` | `none` | `0 1px 3px #1d1b2e18, inset 0 0 0 1px #e4e1ef` | mockup light-5:113 |
| `--ws-rail-icon` | `#b9b9d0` | `#3f3b5c` | mockup light-5:116, :113 |
| `--ws-rail-icon-hover` | `#ececf6` | `#1d1b2e` | dark plan (= `--ws-text`); light mockup light-5:114 |
| `--ws-rail-tile-hover` | `#1c1c27` | `#f3f1fa` | plan (dark = `--ws-raised`; light = `--ws-track`, so a hovered white tile shows) |
| `--ws-popover-shadow` | `0 16px 40px #00000080` | `0 16px 40px #4c1d9524` | plan (a popover sits on the centre panel, same colour in dark: the shadow and the strong border separate it) |

The active tile reuses `--ws-accent`, `--ws-on-accent` and `--ws-glow`; the mockup's light glow, `0 4px 12px #7c3aed55`, rounds to the existing variable. The empty-state and pane-head tiles reuse `--ws-accent-soft` with `--ws-empty-icon`. The activity markers reuse the status rings.

Measured while writing this plan (dark / light), and pinned by Task 0:
- rail icon on its tile: 9.52 / 10.54; the hover icon on the hovered tile: 14.38 / 15.04; the disabled icon (`--ws-text-muted`) on the tile: 5.48 / 5.29;
- the active tile: white on accent 5.70; the accent tile against the ground: 3.42 / 4.90;
- the pane-head and empty-state icon (`--ws-empty-icon`) on `--ws-accent-soft` over the panel: 5.95 / 4.75;
- activity markers on the panel: waiting ring 8.53 / 5.02, you 6.73 / 5.70, PR ring 8.04 / 5.02, danger text 9.65 / 6.47, idle 3.71 / 3.68. The same over a hovered row: 7.96 / 4.68, 6.29 / 5.31, 7.51 / 4.67, 9.01 / 6.03, 3.46 / 3.43;
- muted text on a hovered row over the panel: 5.12 / 4.93;
- the error line: text on `--ws-danger-bg` over the panel 14.16 / 15.30; the notice line: text on `--ws-accent-soft` over the panel 13.81 / 14.03;
- the hooks card: muted text on the inset 5.71 / 4.92.

## Review Focus

1. **Classic interface unchanged; no shared file edited.**
   - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
   - Every new rule of `workspaceTheme.css` is under `.ws-root`.
   - Tests: the existing `workspaceTheme.scope.test.ts`; Task 9 Step 2.
   - QA: the classic header actions and `SearchPalette` in both themes.
2. **The shared head and popover win cleanly.** No scoped head or frame rule remains to tie with them.
   - Tests: Task 3 `no scoped head rule is left in the five components`; Task 5 and Task 6 `no scoped frame property is left on .ws-activity / .ws-requests`.
3. **Rail behaviour unchanged.** One tab stop, arrows, Home / End, `aria-disabled` rather than `disabled`, tooltips with the reason, `aria-pressed` on the views.
   - Tests: the whole existing `toolRailComponent.test.ts` passes unchanged; Task 2 `disabled is muted by colour, never opacity`.
4. **One primary per surface, and empty states true.**
   - Each empty state has at most one `.ws-btn--primary`. The launcher has exactly one, Start a shell.
   - No empty state is shown with an invented action: Time Machine "no point yet" has none, and neither does "PR read on GitHub only".
   - Tests: Task 1 `at most one primary in the actions`; Task 4; Task 7.
5. **Activity markers say only what the kind says.**
   - `activityTone` is pure and covered by a table test of the 11 kinds.
   - Tests: Task 5 `activityTone table`, `ambiguous kinds are idle`.
6. **Light contrast and hover feedback** of the rail tiles, markers and rows. → Task 0 `slice 7a pairs meet their minimum, both themes` and `slice 7a hovers show on their surface`.
7. **Focus rings whole** on the rail tiles, the pane heads and the activity rows. → Task 8.

---

### Task 0: Baselines and the slice's variables

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`. The dark variables go after the slice 6 group (line 117); the light ones after line 209.
- Test: `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts` (extend)

**Interfaces — Produces:** the variables of the table above (names exact).

- [ ] **Step 0: Baselines and the importers.**
  - In the worktree, run `cd apps/desktop && pnpm build && node perf/bundle-check.mjs`.
  - Note the byte size of the main `dist/assets/index-*.js` and of `dist/assets/index-*.css`. Expected: 1 048 830 and 138 017 bytes. If they differ, use the measured figures from here on.
  - Note the total and the size of the workspace chunk (the one holding `WorkspaceBody`) and of the `GitTreePane`, `PrPane` and `RestorePane` chunks.
  - Confirm that only the workspace mounts the components this plan edits: `grep -rn "ToolRail\|GitTreePane\|PrPane\|RestorePane\|ActivityPanel\|RequestsPanel\|TaskLauncher\|ClaudeHooksBanner\|UnclaimedSessions" src --include=*.vue --include=*.ts | grep -v __tests__` lists only `src/workspace/` files.
  - Confirm that the mockups are only in the `v4` worktree. `ls /Users/laurent/Projects/GitWand/.superpowers/brainstorm/70355-1797243798` fails, and `ls /Users/laurent/Projects/GitWand/.worktrees/v4/.superpowers/brainstorm/70355-1797243798/content` lists them.
- [ ] **Step 1: Write the failing tests.**
  ```ts
  const SLICE7: Array<[fg: string, bg: string, min: number, under?: string]> = [
    // Rail tiles on the ground.
    ["--ws-rail-icon", "--ws-rail-tile", GRAPHIC], ["--ws-rail-icon-hover", "--ws-rail-tile-hover", GRAPHIC],
    ["--ws-text-muted", "--ws-rail-tile", GRAPHIC],                // a disabled rail
    ["--ws-on-accent", "--ws-accent", GRAPHIC], ["--ws-accent", "--ws-ground", GRAPHIC], // the shown view
    // Accent icon tiles (pane heads, empty states) on the panel.
    ["--ws-empty-icon", "--ws-accent-soft", GRAPHIC, "--ws-panel"],
    ["--ws-text-secondary", "--ws-panel", TEXT],                   // the empty state's sentence
    // Activity markers on the panel, and over a hovered row.
    ...(["--ws-waiting-ring", "--ws-you", "--ws-pr-ring", "--ws-danger-text", "--ws-idle"] as const).flatMap((fg) => [
      [fg, "--ws-panel", GRAPHIC], [fg, "--ws-hover", GRAPHIC, "--ws-panel"],
    ] as Array<[string, string, number, string?]>),
    ["--ws-text", "--ws-hover", TEXT, "--ws-panel"], ["--ws-text-muted", "--ws-hover", TEXT, "--ws-panel"],
    // Strips: the error line, the notice line; the hooks card.
    ["--ws-text", "--ws-danger-bg", TEXT, "--ws-panel"], ["--ws-text", "--ws-accent-soft", TEXT, "--ws-panel"],
    ["--ws-text-muted", "--ws-inset", TEXT], ["--ws-danger-text", "--ws-inset", TEXT],
  ];
  const SLICE7_NAMES = ["rail-tile", "rail-tile-shadow", "rail-icon", "rail-icon-hover", "rail-tile-hover",
    "popover-shadow"].map((n) => `--ws-${n}`);
  ```
  - New tests:
    - `slice 7a pairs meet their minimum, both themes` (`it.each` over theme × `SLICE7`, through `check4`, same message format as slice 6);
    - `every variable of the slice 7a table is declared in the dark block` and `… in the light block`;
    - **`slice 7a hovers show on their surface, both themes`**: `--ws-rail-tile-hover !== --ws-rail-tile`, and `over(--ws-hover, --ws-panel) !== --ws-panel`;
    - **`light rail values are the mockup's`**: light `--ws-rail-icon` is `#3f3b5c` and `--ws-rail-tile-shadow` contains `inset 0 0 0 1px #e4e1ef`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts` (the variables are missing).
- [ ] **Step 3: Implement.** Use the table's values exactly, under a `/* Slice 7a: tool rail, popovers. */` comment in each block.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`
  - Message: `feat(workspace): variables for the tool rail tiles and the popover shadow`

### Task 1: `WorkspaceEmpty.vue` — the empty-state shape

**Files:**
- Create: `apps/desktop/src/workspace/WorkspaceEmpty.vue`
- Modify: `apps/desktop/map/domains.mjs`:
  - the file after `workspace/TaskLauncher.vue` (line 794);
  - a `FATES` entry after line 1201: `"workspace/WorkspaceEmpty.vue": { fate: "keep", note: "The workspace's empty state: an accent icon, one sentence, at most one main action.", reviewed: false }`.
- Test: `apps/desktop/src/workspace/__tests__/WorkspaceEmpty.test.ts` (new, jsdom)

**Interfaces — Produces:**
```ts
defineProps<{
  /** A ToolIcon name; the `icon` slot replaces it (the bell, which ToolIcon does not have). */
  icon?: ToolIconName;
  /** The one sentence. */
  line: string;
  /** "status" for a line that changes while shown; none by default. */
  role?: "status";
}>();
// Slots: `icon` (replaces the ToolIcon), `detail` (a secondary line under the sentence: the launcher's path),
// default (the actions: at most one primary, by convention of the callers).
```
Markup:
```html
<div class="ws-empty" :role="role">
  <span class="ws-empty__icon" aria-hidden="true"><slot name="icon"><ToolIcon v-if="icon" :name="icon" :size="20" /></slot></span>
  <p class="ws-empty__line">{{ line }}</p>
  <slot name="detail" />
  <div v-if="$slots.default" class="ws-empty__actions"><slot /></div>
</div>
```
A class passed by the caller (`ws-pr__state`, `ws-restore__state`, `ws-activity__empty`, `ws-launcher`, `ws-centre__empty ws-centre__norepo`) falls through to the root, so the existing hooks stay.

Values (scoped):
- `.ws-empty`: `flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 24px; text-align: center`.
- `.ws-empty__icon`: `display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: var(--ws-radius-row); background: var(--ws-accent-soft); color: var(--ws-empty-icon)`. A slotted `svg` gets `width: 20px; height: 20px` through `.ws-empty__icon :deep(svg)`.
- `.ws-empty__line`: `margin: 0; max-width: 40ch; font-size: var(--font-size-base); line-height: 1.5; color: var(--ws-text-secondary); overflow-wrap: anywhere`.
- `.ws-empty__actions`: `display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 4px`.
- No `--color-` token, no pill, no transition, no animation.

- [ ] **Step 1: Write the failing tests** (`WorkspaceEmpty.test.ts`).
  - **`icon, sentence, actions`**: `icon: "pr"`, `line: "No PR"`, a default slot with one button. The root is `.ws-empty`, the icon span is `aria-hidden`, holds an `svg.tool-icon`, then `p.ws-empty__line` reads "No PR", then `.ws-empty__actions` holds the button.
  - **`no actions box without a default slot`**.
  - **`the icon slot replaces the ToolIcon`**; **`the detail slot sits between the sentence and the actions`**.
  - **`role status only when asked`**.
  - **`a caller's class lands on the root`** (mount through a wrapper with `class="ws-pr__state"`).
  - Source rules: `.ws-empty__icon` uses `var(--ws-accent-soft)` and `var(--ws-empty-icon)`, and `var(--ws-radius-row)`; no `--color-` token, no pill, no transition or animation.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/WorkspaceEmpty.test.ts`.
- [ ] **Step 3: Implement.** Add the app-map entries.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/WorkspaceEmpty.vue apps/desktop/src/workspace/__tests__/WorkspaceEmpty.test.ts apps/desktop/map/domains.mjs`
  - Message: `feat(workspace): WorkspaceEmpty, the empty-state shape (accent icon, one sentence, one action)`

### Task 2: The tool rail

**Files:**
- Modify: `apps/desktop/src/workspace/ToolRail.vue`: template at lines 108–162 (a `ws-rail__tile` class and `:size="17"` on every `ToolIcon`); scoped styles at lines 164–199, rewritten.
- Test: more cases in `apps/desktop/src/workspace/__tests__/toolRailComponent.test.ts`, and the rail's edge room in `workspaceEdgeRoom.test.ts`.

**Markup:** every button keeps `class="btn btn--icon"` and its bindings. Each gains `ws-rail__tile`, so the search button reads `btn btn--icon ws-rail__tile ws-rail__search`. Each `ToolIcon` gets `:size="17"` (mockup light-5:179). Nothing else changes: no badge, no count, no new attribute.

**Values** (scoped; the order is part of the spec, because of the state lesson):
- `.ws-rail`: `display: flex; flex-direction: column; align-items: center; gap: 8px; width: 46px; flex: none; box-sizing: border-box; padding: 8px 0; background: transparent; border: none`. Today's inset background and left border go: the rail sits on the ground.
- `.ws-rail__tile`: `width: 34px; height: 34px; padding: 0; border: none; border-radius: var(--ws-radius-btn); background: var(--ws-rail-tile); box-shadow: var(--ws-rail-tile-shadow); color: var(--ws-rail-icon)`.
- `.ws-rail__tile:hover:not(.btn--disabled)`: `background: var(--ws-rail-tile-hover); color: var(--ws-rail-icon-hover)`.
- Then the shown view, listed with its hover: `.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled), .ws-rail__tile[aria-pressed="true"]:not(.btn--disabled):hover`: `background: var(--ws-accent); color: var(--ws-on-accent); box-shadow: var(--ws-glow)`.
- Then the disabled rail: `.ws-rail__tile.btn--disabled, .ws-rail__tile.btn--disabled:hover`: `opacity: 1; cursor: not-allowed; background: var(--ws-rail-tile); color: var(--ws-text-muted)`. This replaces today's `.ws-rail .btn--disabled:hover` rule (`ToolRail.vue:178-181`) and the global .4 opacity.
- `.ws-rail__sep`: `width: 20px; height: 1px; flex: none; margin: 4px 0; background: var(--ws-trunk)`. It is decorative: the toolbar's `role="separator"` carries the grouping.
- `.ws-rail__search`: `margin-top: auto`.
- The focus ring stays the global one (`button:focus-visible`, `--color-focus-ring` → `--ws-focus`): 2 px at a 2 px offset. Around a filled tile it shows over the ground. No outline rule is added here.
- No `--color-` token, no transition, no animation.

- [ ] **Step 1: Write the failing tests.**
  - `toolRailComponent.test.ts`:
    - **`every button is a tile, the icons are 17 px`**: each `button` has `btn`, `btn--icon` and `ws-rail__tile`; each `svg.tool-icon` has `width="17"`;
    - **`no badge or count on a tile`**: no element other than the svg inside a tile;
    - source rules (read the `<style scoped>` block with `ruleBodies`):
      - **`the rail sits on the ground`**: `.ws-rail` has `width: 46px`, `background: transparent`, no `border-left`;
      - **`tiles: 34 px, the rail's tile variables`**;
      - **`the shown view is filled, listed with its hover, after the hover`** (the combined selector exists; its index is after `.ws-rail__tile:hover:not(.btn--disabled)`);
      - **`disabled is muted by colour, never opacity`**: the `.btn--disabled` rule sets `opacity: 1` and `color: var(--ws-text-muted)`;
      - no `--color-` token, no pill, no transition or animation.
  - `workspaceEdgeRoom.test.ts`: **`the rail keeps 4 px around its tiles`**: `.ws-rail` padding `8px 0`, gap `8px`, and (46 − 34) / 2 ≥ 4.
  - The existing cases (run, view, palette, disabled reason, tooltips, arrows, one tab stop, `btn--icon`) pass unchanged.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/toolRailComponent.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/toolRailActions.test.ts src/workspace/__tests__/workspaceShellFrame.test.ts src/workspace/__tests__/WorkspaceTreePane.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts`, and check that `git diff --stat -- apps/desktop/src/components` is empty.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/ToolRail.vue apps/desktop/src/workspace/__tests__/toolRailComponent.test.ts apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts`
  - Message: `feat(workspace): the tool rail as tiles on the ground, the shown view filled violet`

### Task 3: The pane frames (one shared head for the three panes)

**Files:**
- Modify:
  - `apps/desktop/src/workspace/workspaceTheme.css`: a `.ws-pane-head` block after the button levels, before the edge-ring comment (line 309);
  - `apps/desktop/src/workspace/GitTreePane.vue`: head at lines 153–160; scoped styles at lines 220–302 (remove `.ws-tree__head`, `.ws-tree__title`, `.ws-tree__close`; recolour the rest);
  - `apps/desktop/src/workspace/PrPane.vue`: head at lines 84–91; scoped styles at lines 116–142 (remove the head's three rules; `.ws-pr` background);
  - `apps/desktop/src/workspace/RestorePane.vue`: head at lines 95–102; scoped styles at lines 182–200 (remove the head's three rules).
- Test: `workspaceEdgeRoom.test.ts` (the pane-head pin moves to the shared rule), `workspaceTheme.scope.test.ts`, more cases in `GitTreePane.test.ts`, `PrPane.test.ts` and `RestorePane.test.ts`.

**Markup** (Git Tree shown; PR and restore alike, with `pr` / `restore` and their existing classes and labels):
```html
<header class="ws-tree__head ws-pane-head">
  <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon name="tree" :size="14" /></span>
  <h2 class="ws-tree__title ws-pane-head__title">{{ tw("tree.title") }}</h2>
  <button type="button" class="btn btn--icon ws-tree__close ws-pane-head__close" …unchanged attributes…>…unchanged svg…</button>
</header>
```
The icon is the rail's for that view (`RAIL_VIEW_ICON`, `toolRail.ts:30`): `tree`, `pr`, `restore`. Each pane imports `ToolIcon` and `RAIL_VIEW_ICON`.

**Values** (`workspaceTheme.css`):
- `.ws-root .ws-pane-head`: `display: flex; align-items: center; gap: 8px; padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5); border-bottom: 1px solid var(--ws-line)`. The padding is today's (`PANE_HEAD`, `workspaceEdgeRoom.test.ts:31`).
- `.ws-root .ws-pane-head__icon`: `flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: var(--ws-radius-sm); background: var(--ws-accent-soft); color: var(--ws-empty-icon)`.
- `.ws-root .ws-pane-head__title`: `flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); color: var(--ws-text)`.
- `.ws-root .ws-pane-head__close`: `flex: none; width: 22px; height: 22px; border-radius: var(--ws-radius-sm); color: var(--ws-text-muted)`.
- `.ws-root .ws-pane-head__close:hover:not(:disabled)`: `background: var(--ws-hover); color: var(--ws-text)`.

**Bodies** (scoped):
- `.ws-tree`, `.ws-tree__layer`, `.ws-pr`: `background: var(--ws-panel)` (today `--color-bg`, which resolves to the same value, made explicit).
- `.ws-tree__error`: `color: var(--ws-danger-text); border-bottom: 1px solid var(--ws-line)`.
- `.ws-tree__back`: `border: 1px solid var(--ws-line); border-radius: var(--ws-radius-sm); background: var(--ws-inset); color: var(--ws-text-muted)`, and a hover of `background: var(--ws-hover); color: var(--ws-text)`.
- `.ws-pr :deep(.pdv-diff-sidebar)` (narrow pane): `border-bottom: 1px solid var(--ws-line)`.
- `CommitGraph`, `CommitDiffViewer`, `CombinedDiffView` and `PrDetailView` are not restyled. They draw on the remapped `--color-*` tokens (`workspaceTheme.css:217-235`).

- [ ] **Step 1: Write the failing tests.**
  - `workspaceEdgeRoom.test.ts`: the pane-head case reads `decl(theme, ".ws-root .ws-pane-head", "padding")` and expects `PANE_HEAD`. The per-file loop (`:47-49`) becomes **`each pane head carries ws-pane-head and no scoped head rule`**: for `GitTreePane.vue`, `PrPane.vue` and `RestorePane.vue`, the template's `<header` has `ws-pane-head`, and `ruleBodies(style(file), "<prefix>__head")` is empty.
  - `workspaceTheme.scope.test.ts`: the existing `every rule is scoped to the workspace (workspaceTheme.css)` covers the new block. Add **`pane-head rules follow the order: base, then close, then close:hover`**.
  - **`no scoped head rule is left in the five components`** (Task 3 covers three; Tasks 5 and 6 add Activity and Requests to the list): no `__head`, `__title` or `__close` selector of these prefixes in their `<style scoped>`.
  - `GitTreePane.test.ts`, `PrPane.test.ts`, `RestorePane.test.ts`: **`the head shows the view's icon, the title and the close button`**:
    - `.ws-pane-head__icon` is `aria-hidden` and holds `svg.tool-icon`;
    - the title keeps its text;
    - the close button still emits `close`, as today.
  - Source rules: `.ws-tree__error` uses `var(--ws-danger-text)`; no `--color-` token left in the three scoped blocks, except the `:deep()` rules that target the embedded views' own classes.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts src/workspace/__tests__/GitTreePane.test.ts src/workspace/__tests__/PrPane.test.ts src/workspace/__tests__/RestorePane.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/GitTreePane.stacking.test.ts src/workspace/__tests__/WorkspaceTreePane.test.ts src/workspace/__tests__/WorkspacePrPane.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/GitTreePane.vue apps/desktop/src/workspace/PrPane.vue apps/desktop/src/workspace/RestorePane.vue apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): one pane head for the Git Tree, PR and restore panes, with the rail's icon`

### Task 4: The PR and restore panes' states

**Files:**
- Modify:
  - `apps/desktop/src/workspace/PrPane.vue`: the states at lines 92–111; scoped `.ws-pr__state`, `.ws-pr__line`, `.ws-pr__line--error` at lines 143–158;
  - `apps/desktop/src/workspace/RestorePane.vue`: the disabled state (`v-if="!enabled"`, line 103); the empty line (`restore.empty`, inside `.ws-restore__body`); scoped `.ws-restore__state`.
- Test: more cases in `PrPane.test.ts` and `RestorePane.test.ts`. The case `PrPane.test.ts:117`, "action buttons use the workspace's ghost small style", is rewritten.

**PR pane:**

| State | Shown as |
|---|---|
| error, with a PR standing | `.ws-pr__state` (padded column, as today): `p.ws-pr__line.ws-pr__line--error` with `role="alert"` and the message, then Retry as `btn ws-btn--secondary ws-btn--sm ws-pr__retry` |
| `none` | `<WorkspaceEmpty class="ws-pr__state" icon="pr" :line="tw('pr.none')">` with Open Integration as `btn ws-btn--primary ws-btn--sm ws-pr__integration` (decision 3) |
| `unavailable` | `<WorkspaceEmpty class="ws-pr__state" icon="pr" :line="tw('pr.githubOnly')">`, no action |
| a PR with its panel | unchanged (`.ws-pr__body`); the send error line takes `--ws-danger-text` |
| loading (else) | `.ws-pr__state` with `p.ws-pr__line` and `role="status"` (a muted line, no icon: it is transient) |

**Restore pane:**

| State | Shown as |
|---|---|
| Time Machine off (`!enabled`) | `<WorkspaceEmpty class="ws-restore__state" icon="restore" :line="tw('restore.disabled')">` with Open the setting as `btn ws-btn--primary ws-btn--sm ws-restore__settings` (decision 4) |
| no point, no error, not loading | inside `.ws-restore__body`: `<WorkspaceEmpty class="ws-restore__empty" icon="restore" :line="tw('restore.empty')">`, no action (none exists) |
| loading with no session | the existing muted `p.ws-restore__line`, unchanged |

Values (scoped):
- `.ws-pr__state`: keep `padding: var(--space-5)`, `gap: var(--space-3)`. On the `WorkspaceEmpty` root, the empty-state values win: the scoped rule of `PrPane` is (0,2,0), the same as `WorkspaceEmpty`'s own. So `PrPane`'s `.ws-pr__state` drops `align-items` and `padding`, and the error and loading wrappers get their own `.ws-pr__state--line` modifier carrying them: `align-items: flex-start; padding: var(--space-5)`.
- `.ws-pr__line`: `color: var(--ws-text-muted)`. `.ws-pr__line--error`: `color: var(--ws-danger-text)`.
- `.ws-restore__state`: the same move as `.ws-pr__state`. Its `align-items` / `padding` go, since the empty state carries them.
- No `--color-` token, no transition, no animation.

- [ ] **Step 1: Write the failing tests.**
  - `PrPane.test.ts`:
    - **`none: an empty state with Open Integration as its one primary`**: `.ws-empty.ws-pr__state` with `tw("pr.none")`, its icon, and `.ws-pr__integration` classed `btn ws-btn--primary ws-btn--sm ws-pr__integration`. The click still emits `open-integration`;
    - **`unavailable: an empty state with no action`**: no `button` other than the head's close;
    - **`error: the line and a small secondary Retry`** replaces the ghost-style case;
    - **`loading is a status line, not an empty state`**: no `.ws-empty`, `role="status"`.
  - The existing PR cases (none, unavailable, error, send error, close, Diff-first, panel provider) pass. Their selectors are adjusted only where they read a removed wrapper.
  - `RestorePane.test.ts`:
    - **`Time Machine off: an empty state, Open the setting is the one primary`**. Replace the slice 6 class pin at line 371 with `btn ws-btn--primary ws-btn--sm ws-restore__settings`. The click still emits `open-settings`;
    - **`no point yet: an empty state with no action`**: `.ws-restore__empty` with `tw("restore.empty")` and no button inside it;
    - **`no empty state while loading or with an error`**.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/PrPane.test.ts src/workspace/__tests__/RestorePane.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/WorkspacePrPane.test.ts src/workspace/__tests__/useRestorePoints.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/PrPane.vue apps/desktop/src/workspace/RestorePane.vue apps/desktop/src/workspace/__tests__/PrPane.test.ts apps/desktop/src/workspace/__tests__/RestorePane.test.ts`
  - Message: `feat(workspace): PR and restore panes' empty states, one primary at most`

### Task 5: The activity panel

**Files:**
- Create: `apps/desktop/src/workspace/activityChrome.ts`
- Modify:
  - `apps/desktop/src/workspace/ActivityPanel.vue`:
    - template at lines 137–207: the root gains `ws-popover`; the head gets `ws-pane-head` classes, with a bell icon tile; the buttons get their levels; the empty state; `data-tone` on rows;
    - remove `ALERT` (line 91) and the `--alert` class;
    - scoped styles at lines 209–351;
  - `apps/desktop/src/workspace/workspaceTheme.css`: a `.ws-popover` block after `.ws-pane-head`;
  - `apps/desktop/map/domains.mjs`: `workspace/activityChrome.ts` after `workspace/activityFeed.ts` (line 741).
- Test:
  - `apps/desktop/src/workspace/__tests__/activityChrome.test.ts` (new);
  - more cases in `ActivityPanel.test.ts`;
  - the "no scoped head rule" list of Task 3.

**Interfaces — Produces:**
```ts
/** The marker's colour family; what the kind alone says, nothing more. */
export type ActivityTone = "waiting" | "you" | "pr" | "danger" | "idle";
export function activityTone(kind: FeedKind): ActivityTone;
```

| Kind | Tone | Why |
|---|---|---|
| `blocked` | waiting | needs an answer (the sidebar's waiting node) |
| `your-turn` | you | the agent handed back to you |
| `agent-finished` | idle | the session ended; how it ended is in the title |
| `agent-failed` | danger | exit code ≠ 0 |
| `pr-new` | pr | a PR opened |
| `pr-closed` | idle | closed or merged: the kind does not say which (decision 5) |
| `ci-failed` | danger | |
| `ci-passed` | pr | CI green |
| `review-requested` | you | you are asked |
| `review-decided` | idle | approved or changes requested: the kind does not say which (decision 5) |
| `pr-comment` | idle | |

The three kinds of today's `ALERT` set (`ActivityPanel.vue:91`) keep a salient colour: blocked is waiting, agent-failed and ci-failed are danger.

**Markup** (only the parts that change):
```html
<section id="ws-activity-panel" ref="root" class="ws-activity ws-popover" :aria-label="tw('feed.title')">
  <header class="ws-activity__head ws-pane-head">
    <span class="ws-pane-head__icon" aria-hidden="true"><svg …the sidebar's bell path, 14 px…/></span>
    <h2 class="ws-activity__heading ws-pane-head__title">{{ tw("feed.title") }}</h2>
    <button type="button" class="btn ws-btn--secondary ws-btn--sm" :disabled="!anyUnread" …>{{ tw("feed.markAllRead") }}</button>
    <button type="button" class="btn ws-btn--secondary ws-btn--sm" :disabled="entries.length === 0" …>{{ tw("feed.clear") }}</button>
    <button type="button" class="btn btn--icon ws-activity__close ws-pane-head__close" …unchanged…>…</button>
  </header>
  <WorkspaceEmpty v-if="entries.length === 0" class="ws-activity__empty" :line="tw('feed.empty')">
    <template #icon><svg …bell…/></template>
  </WorkspaceEmpty>
  <div v-else class="ws-activity__list">
    <section v-for="day in days" …><h3 class="ws-activity__day">…</h3>
      <ul class="ws-activity__entries">
        <li v-for="{ e, label } in day.rows" :key="e.id">
          <component :is="…" class="ws-activity__row" :class="{ '…--unread': !e.read, '…--gone': label.gone }"
                     :data-tone="activityTone(e.kind)" …unchanged…>
            <span v-if="!e.read" class="ws-activity__sr">…</span>
            <span class="ws-activity__icon" aria-hidden="true">…unchanged six svgs, 11 px…</span>
            <span class="ws-activity__text">…unchanged…</span>
          </component>
        </li>
      </ul>
    </section>
  </div>
</section>
```
The bell's path is copied from `TaskSidebar.vue:108-110`. `ToolIcon` has no bell, and `toolIcons.ts` is a shared file, not edited.

**Values:**
- `workspaceTheme.css`, `.ws-root .ws-popover`: `background: var(--ws-panel); border: 1px solid var(--ws-line-strong); border-radius: var(--ws-radius-panel); box-shadow: var(--ws-popover-shadow); color: var(--ws-text)`.
- Scoped `.ws-activity`: keep `position`, `top`, `right`, `z-index`, `display`, `flex-direction`, `width`, `max-height`, `overflow: hidden`; remove `background`, `border`, `border-radius`, `box-shadow`.
- Remove the scoped `.ws-activity__head`, `.ws-activity__heading` and `.ws-activity__close` rules, and the old `.ws-activity__empty` rule. `WorkspaceEmpty` carries the empty state; add `padding: 32px 20px` to `.ws-activity__empty` only if QA shows it is too tight.
- `.ws-activity__list`: `overflow-y: auto; padding: 4px 0 8px`.
- `.ws-activity__day`: `margin: 0; padding: 12px 16px 6px; font-size: var(--font-size-xs); font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--ws-text-muted)`.
- **The trunk**, `.ws-activity__entries`: `list-style: none; margin: 0 10px 0 26px; padding: 0 0 0 16px; border-left: 2px solid var(--ws-trunk); display: flex; flex-direction: column; gap: 2px`.
- **Rows:**
  - `.ws-activity__row`: `position: relative; display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 7px 8px; border: none; border-radius: 8px; background: none; color: var(--ws-text-muted); font: inherit; text-align: left`;
  - `button.ws-activity__row:hover`: `background: var(--ws-hover)`;
  - `button.ws-activity__row:focus-visible`: `outline: 2px solid var(--ws-focus); outline-offset: -2px` (today's inset ring);
  - `.ws-activity__row--unread`: `color: var(--ws-text)`, and its title semibold (unchanged);
  - `.ws-activity__row--gone .ws-activity__task`: `color: var(--ws-text-muted)`. No `opacity`.
- **The node marker**, `.ws-activity__icon`:
  - `position: absolute; left: -27px; top: 7px; width: 20px; height: 20px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; border-radius: 50%; border: 2px solid currentColor; background: var(--ws-panel); color: var(--ws-idle)`;
  - `left: -27px` is −(16 px padding + 1 px half trunk + 10 px half node), so the node's centre sits on the trunk. Check it live in Task 8, as the restore rail was;
  - the svgs inside become 11 px.
- **Tones**, one rule each:
  - `.ws-activity__row[data-tone="waiting"] .ws-activity__icon { color: var(--ws-waiting-ring) }`;
  - `you` → `var(--ws-you)`; `pr` → `var(--ws-pr-ring)`; `danger` → `var(--ws-danger-text)`; `idle` is the default.
- `.ws-activity__meta`, `.ws-activity__body`: `color: var(--ws-text-muted)`.
- No `--color-` token (the `--color-warning` of `.ws-activity__row--alert` goes with the class), no pill, no transition, no animation.

- [ ] **Step 1: Write the failing tests.**
  - `activityChrome.test.ts`:
    - **`activityTone table`**: `it.each` over the 11 kinds of the table;
    - **`ambiguous kinds are idle`**: `pr-closed`, `review-decided`, `agent-finished`, `pr-comment`;
    - **`every FeedKind has a tone`**: iterate over the store's kinds and expect a tone for each (read the list from `activityFeed.ts`'s `KINDS` if it is exported, or else from a literal list typed `FeedKind[]` that `vue-tsc` checks).
  - `ActivityPanel.test.ts`:
    - **`the panel is a popover with the shared head`**: the root has `ws-popover`, the head has `ws-pane-head`, the bell tile is `aria-hidden`;
    - **`Mark all read and Clear are small secondary buttons`** (classes; their disabled rules are unchanged, and the existing cases at lines 139–157 pass);
    - **`empty: the empty state with the bell`**: `.ws-empty.ws-activity__empty` with `tw("feed.empty")` and no button inside it. The existing "empty: Nothing yet" case passes;
    - **`each row carries its tone`**: blocked → `data-tone="waiting"`, ci-failed → `danger`, pr-closed → `idle`;
    - **`no --alert class is left`**.
  - Source rules:
    - **`no scoped frame property is left on .ws-activity`** (no `background`, `border`, `border-radius` or `box-shadow` in `ruleBodies(style, ".ws-activity")`);
    - **`a gone task is muted by colour, never opacity`**;
    - the tone rules use the status-ring variables;
    - no `--color-` token, no pill, no transition or animation.
  - The scope test covers `.ws-root .ws-popover`. Add `ActivityPanel.vue` (prefix `ws-activity`, heads `__head`, `__heading`, `__close`) to Task 3's "no scoped head rule" list.
  - The existing cases (Esc, click outside, a modal on top, focus to the bell, never takes focus, Today after midnight, label asked once, unread for a screen reader) pass unchanged.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/activityChrome.test.ts src/workspace/__tests__/ActivityPanel.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Implement.** Add the app-map entry.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/TaskSidebarActivity.test.ts src/workspace/__tests__/feedNavigation.test.ts src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/activityChrome.ts apps/desktop/src/workspace/ActivityPanel.vue apps/desktop/src/workspace/workspaceTheme.css apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): the activity panel as a popover, events on a trunk with node markers`

### Task 6: Requests popover, hooks banner, notice lines, unclaimed sessions

**Files:**
- Modify:
  - `apps/desktop/src/workspace/RequestsPanel.vue`:
    - template lines 1–40 of the `<template>`: root `ws-popover`, head `ws-pane-head` classes, Go to tab level;
    - scoped styles at lines 106–163 (remove the head rules and the frame properties; recolour);
  - `apps/desktop/src/workspace/ClaudeHooksBanner.vue`: buttons at lines 22, 34–36; scoped styles at lines 41–81;
  - `apps/desktop/src/workspace/WorkspaceBody.vue`:
    - the notice's link button at line 1822;
    - scoped `.ws-error` / `.ws-error__text:focus-visible` / `.ws-notice` at lines 2201–2234;
  - `apps/desktop/src/workspace/UnclaimedSessions.vue`: buttons at lines 70, 78, 87; scoped colours at lines 95–135.
- Test: more cases in `RequestsPanel.test.ts`, `ClaudeHooksBanner.test.ts`, `UnclaimedSessions.test.ts`, and a source test for the strips in `workspaceShellFrame.test.ts`.

**Requests popover:**
- The root is `ws-requests ws-popover`. The head is `ws-requests__head ws-pane-head`, with the title `ws-pane-head__title` and the close `ws-pane-head__close`. There is no icon tile: no glyph exists for it in the workspace.
- The scoped `.ws-requests` keeps its position and size (width 560); it loses its frame properties.
- Go to tab: `btn ws-btn--secondary ws-btn--sm ws-requests__go`, with `:disabled` unchanged.
- `.ws-requests__where`: `color: var(--ws-text-muted)`.
- The `PermissionCard`s inside are unchanged (slice 4).

**Hooks banner** (Session mode, between the header and the terminal):
- `.ws-hooks`: `margin: 0 24px 12px; padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; background: var(--ws-inset); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-frame); color: var(--ws-text); font-size: var(--font-size-base)`. Today's full-width strip and bottom border go. The 24 px side margins line it up with the centre header (`WorkspaceBody.vue`, `.ws-centre__head` padding `20px 24px 16px`).
- `summary`, `.ws-hooks__path`: `color: var(--ws-text-muted)`.
- `.ws-hooks__json`: `background: var(--ws-panel); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-sm)`.
- `.ws-hooks__error`: `color: var(--ws-danger-text)`.
- Buttons:
  - OK (the restart note): `btn ws-btn--primary ws-btn--sm ws-hooks__ok`;
  - Install: `btn ws-btn--primary ws-btn--sm`;
  - Not now: `btn ws-btn--secondary ws-btn--sm`;
  - Never: `btn ws-btn--link ws-btn--sm`.

  One primary per state.

**Error and notice lines** (`WorkspaceBody.vue`), kept as full-width strips at the top of the centre panel:
- `.ws-error`: `background: var(--ws-danger-bg); color: var(--ws-text); border-bottom: 1px solid var(--ws-line)`. Padding and layout are unchanged.
- `.ws-notice`: `background: var(--ws-accent-soft)`.
- `.ws-error__text:focus-visible`: `outline: 2px solid var(--ws-focus)`.
- The notice's link button: `btn ws-btn--secondary ws-btn--sm`.

**Unclaimed sessions** (top of the sidebar):
- `.ws-unclaimed`: `border: 1px solid var(--ws-line); border-radius: var(--ws-radius-row); background: var(--ws-panel)`.
- The toggle and `.ws-unclaimed__cwd`: `color: var(--ws-text)`. `.ws-unclaimed__meta`: `color: var(--ws-text-muted)`.
- The toggle stays `btn btn--ghost btn--sm ws-unclaimed__toggle`, a disclosure row like the archived section's head (`ArchivedSection.vue:62`).
- Buttons:
  - Open in task: `btn ws-btn--secondary ws-btn--sm ws-unclaimed__btn ws-unclaimed__open`;
  - Close: `btn ws-btn--secondary ws-btn--sm ws-unclaimed__btn ws-unclaimed__close`;
  - Close all: `btn ws-btn--danger ws-btn--sm ws-unclaimed__btn ws-unclaimed__close-all`. It stops every listed process: "Stop" is in the spec's danger row.
- The chevron's existing transition is left as it is.

- [ ] **Step 1: Write the failing tests.**
  - `RequestsPanel.test.ts`:
    - **`the panel is a popover with the shared head`**;
    - **`Go to tab is a small secondary, disabled without a tab`**;
    - source: **`no scoped frame property is left on .ws-requests`**.
  - Add `RequestsPanel.vue` (prefix `ws-requests`) to Task 3's "no scoped head rule" list.
  - `ClaudeHooksBanner.test.ts`: **`one primary per state`** (the offer: Install primary, Not now secondary, Never link; done: OK primary), and the existing emits pass. Source: `.ws-hooks` uses `var(--ws-inset)` and `var(--ws-radius-frame)`, with no `--color-` token.
  - `UnclaimedSessions.test.ts`: **`button levels`** (Open and Close secondary small, Close all danger small, the toggle unchanged). The existing emits pass.
  - `workspaceShellFrame.test.ts`: **`error and notice strips use the workspace variables`**: `.ws-error` has `var(--ws-danger-bg)` and `var(--ws-line)`; `.ws-notice` has `var(--ws-accent-soft)`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/RequestsPanel.test.ts src/workspace/__tests__/ClaudeHooksBanner.test.ts src/workspace/__tests__/UnclaimedSessions.test.ts src/workspace/__tests__/workspaceShellFrame.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/TaskSidebarRequests.test.ts src/workspace/__tests__/WorkspaceFilesMode.test.ts src/workspace/__tests__/WorkspaceArchive.test.ts src/workspace/__tests__/useWorkspaceNotices.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/RequestsPanel.vue apps/desktop/src/workspace/ClaudeHooksBanner.vue apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/UnclaimedSessions.vue apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): Requests popover, hooks card, notice strips and unclaimed sessions in the new language`

### Task 7: The task launcher and the centre's empty states

**Files:**
- Modify:
  - `apps/desktop/src/workspace/TaskLauncher.vue` (whole template and styles, 89 lines; the `GitWandIllustration` import at line 7 goes);
  - `apps/desktop/src/workspace/WorkspaceBody.vue`:
    - no repository at lines 1831–1834 (the `GitWandIllustration` import at line 9 goes; decision 2);
    - loading at lines 1835–1837;
    - scoped `.ws-centre__empty`, `.ws-centre__norepo`, `.ws-centre__loading` at lines 2240–2249 and 2359–2362;
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`noRepoLine`).
- Test: `apps/desktop/src/workspace/__tests__/TaskLauncher.test.ts` (new, jsdom), more cases in `WorkspaceShell.test.ts`.

**Launcher markup:**
```html
<WorkspaceEmpty class="ws-launcher" icon="session" :line="tw('launcherTitle')">
  <template #detail><p class="ws-launcher__hint" :title="task.path">{{ tw("launcherHint", task.path) }}</p></template>
  <button type="button" class="btn ws-btn--primary" data-launch="shell" @click="emit('launch')">…unchanged terminal svg…{{ tw("launchShell") }}</button>
  <button v-for="agent in AGENTS" … class="btn ws-btn--secondary" :data-launch="agent.type" …><AgentIcon :agent="agent.type" />{{ agent.label() }}</button>
</WorkspaceEmpty>
```
- The buttons stay default size: they are the centre's main actions.
- Exactly one primary, Start a shell. The agents are secondary with their icons, as the spec says.
- The hint keeps its known data (the path), as a muted mono line.

Values (scoped `TaskLauncher.vue`):
- `.ws-launcher__hint`: `margin: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: var(--font-size-sm); color: var(--ws-text-muted)`.
- The `.ws-launcher`, `__art`, `__title` and `__actions` rules go: `WorkspaceEmpty` carries the layout, and `.ws-launcher` keeps only `height: 100%`.

**No repository:**
```html
<WorkspaceEmpty v-if="noRepo" class="ws-centre__empty ws-centre__norepo" icon="folder" :line="tw('noRepoLine')">
  <button type="button" class="btn ws-btn--primary" @click="openRepo">{{ tw("openRepo") }}</button>
</WorkspaceEmpty>
```
**Loading:** the `div.ws-centre__empty.ws-centre__loading` with `role="status"` stays a muted line: `color: var(--ws-text-muted)`, and no icon. The scoped `.ws-centre__norepo` rule (its gap) goes.

**Strings:**

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `noRepoLine` | `"Open a repository to work on its tasks."` | `"Ouvrez un dépôt pour travailler sur ses tâches."` | `"Abre un repositorio para trabajar en sus tareas."` | `"Abra um repositório para trabalhar nas tarefas dele."` | `"打开一个仓库以处理其任务。"` |

- [ ] **Step 1: Write the failing tests.**
  - `TaskLauncher.test.ts`:
    - **`an empty state with the session icon, the sentence and the path`**: `.ws-empty.ws-launcher`, `tw("launcherTitle")`, `.ws-launcher__hint` with the path and its `title`;
    - **`exactly one primary, Start a shell; the agents are secondary with their icons`**: `[data-launch="shell"]` has `ws-btn--primary`; the four agent buttons have `ws-btn--secondary` and an `AgentIcon` svg; no `btn--primary` / `btn--secondary` is left;
    - **`no illustration`**: no `.ws-launcher__art`;
    - **`launch emits`**: shell → `launch` with no argument; claude → `launch("claude")`.
  - `WorkspaceShell.test.ts`:
    - **`no repository: an empty state with Open repository as its one primary`** (`.ws-centre__norepo` with `tw("noRepoLine")` and one `.ws-btn--primary`);
    - the existing launcher cases (lines 283–342, 942, 1163, 1231, 1252) pass unchanged.
  - Source rules: no `--color-` token in the two edited style blocks' launcher and empty rules.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/TaskLauncher.test.ts src/workspace/__tests__/WorkspaceShell.test.ts`.
- [ ] **Step 3: Implement.** Add the strings.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm exec vue-tsc --noEmit`, and `pnpm vitest run src/components/__tests__/GitWandIllustration.test.ts` (the classic illustration is unchanged).
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/TaskLauncher.vue apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/TaskLauncher.test.ts apps/desktop/src/workspace/__tests__/WorkspaceShell.test.ts`
  - Message: `feat(workspace): the launcher and the no-repository screen as empty states, one primary each`

### Task 8: Focus rings in the new layouts (verify, then pin)

The slice 4 rule (`workspaceTheme.css:319-322`) draws inset rings for a fixed list under `.ws-centre` and `.ws-tree-pane`. The two lists must stay equal (`workspaceEdgeRoom.test.ts:69-92`). This slice moves these controls:
- the rail tiles (on the ground, inside `.ws-body`, which clips with `overflow: hidden` and has a 10 px padding);
- the pane heads' close buttons, now with an icon tile before the title;
- the activity rows on a trunk inside a scroll container (`.ws-activity__list`), with their markers in the list's padding;
- the empty states' buttons, centred in the panes;
- the hooks card's `summary`, its JSON block (`tabindex="0"`) and its buttons.

**Files:**
- Modify, only if Step 1 finds a cut ring: `apps/desktop/src/workspace/workspaceTheme.css` (the same `:is(…)` list, both heads) and `workspaceEdgeRoom.test.ts` (the pinned list, line 87).
- Modify in all cases: `workspaceEdgeRoom.test.ts`. Pin `.ws-activity__entries` margin and padding, and the hooks card's padding (`12px 16px`), with every side ≥ 4 px.

- [ ] **Step 1: Find the clipped rings, and check the markers sit on the trunk.**
  - In `pnpm dev:web` (outside the sandbox), dark then light, walk these with the keyboard:
    - the rail: views, actions, search, enabled and then disabled (no task);
    - each pane's head and its first control: Git Tree (and a commit's ✕), PR with no PR (Open Integration), PR unavailable, restore with Time Machine off (Open the setting);
    - the activity panel with entries over two days, then empty;
    - the Requests popover with one request;
    - the hooks banner;
    - a notice with a link;
    - the unclaimed sessions notice, expanded;
    - the launcher and the no-repository screen.
  - List each element whose ring is cut by an edge, with its class. Expected candidates: the last rail tile (search) at the bottom edge, and the first activity row under its day head. Check them rather than assume them.
  - Check that every activity marker's centre is on the trunk line (devtools: the marker's centre x equals the trunk's centre x, ±1 px).
  - Write both results into the commit message body (or "none found").
- [ ] **Step 2:** If the list is not empty, fix each cut ring by one of two means:
  - add room in the workspace-owned container (preferred);
  - or add its selector to the `:is(…)` list, never a `.btn` level and never an embedded component's class.

  Update the pinned list. If a marker is off the trunk, correct `left` and record the measured value. Run `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Recheck live.** Repeat the Step 1 walk: no ring is cut, and the markers are on the trunk.
- [ ] **Step 4: Commit.**
  - `git add apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts` (and the changed files, if any)
  - Message: `test(workspace): pin the activity trunk's and the hooks card's edge room; fix cut focus rings` (or `test(workspace): pin the activity trunk's and the hooks card's edge room` when none were cut)

### Task 9: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify:
  - `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over);
  - `ROADMAP.md`: the "Tool rail, split-pane frames, activity panel, launcher and empty states, dialogs' frames" bullet (`ROADMAP.md:319`). Split it into "7a" (done, with a "Slice 7a, as built" note: the decisions, my calls, the figures, Task 8's list, the QA owed and the follow-ups) and "7b, dialogs' frames and the rail windows in the right column" (planned, linked to `ROADMAP.md:320`);
  - `CHANGELOG.md` (`[Unreleased]`, after the "fourth part: Integration and restore points" entry at line 96).

- [ ] **Step 1: Checks.** `pnpm exec vue-tsc --noEmit` gives no error (this proves the five dictionaries). `pnpm vitest run` (the whole desktop suite) passes, except the 5 known failures that also fail on `v4`: `usePrPanel-prereview` (4) and `useReviewIntelligence` (1).
- [ ] **Step 2: Bundle and shared code.**
  - `pnpm build && node perf/bundle-check.mjs`.
  - Main JS and main CSS have exactly Task 0's baseline byte sizes. `grep -l -- '--ws-' dist/assets/index-*.css` lists nothing.
  - Total: if it is above 5333, set `total_max_kb` to the measured figure with the history line of Global Constraints.
  - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA.**
  - **Setup:**
    - run `pnpm dev:web` outside the sandbox, with the workspace preview on;
    - open `devlint/gitwant-git-tests`, seeded through `localStorage`;
    - use a task with no session, a task with a Claude Code session, and a task with an open PR;
    - turn Time Machine off and then on;
    - collect activity entries over two days (or seed the feed's `localStorage` key `gitwand-activity-feed`);
    - hold one permission request;
    - leave one unclaimed session after a reload.
  - Do it in **dark** and then **light**, side by side with the rail of `session-v3-light-5.html` (both themes) and the PR empty box of `components-c.html`.
  - **Rail:**
    - 34 px tiles on the ground, 46 px wide;
    - real stroke icons, readable in light;
    - a shown view filled violet with a white icon, in both themes;
    - hover visible on a light tile;
    - disabled (no task) muted, with the tooltip's reason;
    - search at the bottom;
    - one tab stop and the arrow keys.
  - **Panes:**
    - each head shows the rail's icon in an accent tile, the title and ✕;
    - the Git Tree, PR detail and restore rail are as in slice 6, with `CommitGraph` and `PrDetailView` unchanged;
    - PR with no PR: the empty state and Open Integration as the one primary;
    - PR on a non-GitHub repository: the empty state with no action;
    - restore with Time Machine off: the empty state and Open the setting; restore with no point: the empty state alone.
  - **Activity:**
    - a popover with a strong border and a shadow over the centre;
    - day heads in small caps;
    - entries on a trunk, with markers in their colours (blocked orange, your turn violet, PR green, CI failed red, the rest idle);
    - unread entries in full text colour;
    - a gone task muted;
    - Mark all read and Clear as small secondary buttons; Clear still asks first;
    - Esc and click-outside as before;
    - empty: the bell icon and "Nothing yet".
  - **Requests, hooks, notices, unclaimed:**
    - Requests opens in the same popover frame, with Go to tab as a small secondary;
    - the hooks banner is a card with one primary;
    - a notice with a link, and an error line, read well in light;
    - unclaimed: Open and Close secondary, Close all danger.
  - **Launcher and no repository:**
    - the session icon, the sentence and the path;
    - Start a shell primary, the four agents secondary with their icons;
    - with every repository closed, the folder icon, the sentence and Open repository.
  - **Classic interface** (Settings, then back to classic): the header actions, `SearchPalette`, the Git Tree and the PR view look as before in both themes.
  - **Reduced motion** (macOS setting on): nothing new moves.
  - **Contrast spot-checks** with the devtools picker: light rail icons, the light active tile, the light markers on a hovered row, the pane-head icons.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Docs.**
  - Update `ROADMAP.md`:
    - slice 7a done, with the maintainer's answers to the open decisions vs my calls, the figures, Task 8's list;
    - the QA owed: Tauri packaged on macOS, Windows and Linux;
    - 7b planned: dialogs' frames (through a shared-component hook, since `BaseModal` teleports to `body`) and the rail windows in the right column (`ROADMAP.md:320`);
    - follow-ups: the activity tones of `pr-closed` and `review-decided` once the feed records the outcome; slice 6's sidebar merged colour, if the maintainer asks.
  - Update `CHANGELOG.md`: `**The workspace preview's own look, "Git rails" (fifth part: tool rail, panes, activity and empty states).**`, then one paragraph in the voice of the previous four entries.
  - Commit: `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs`, message `docs(v4): visual language, tool rail, pane frames, activity and empty states`.

## Open decisions for the maintainer (with a recommendation each; the tasks follow the recommendation)

1. **Split slice 7 in two.** Slice 7 covers the rail, pane frames, activity panel, launcher, empty states and dialogs. Two findings argue against one plan for all of it:
   - **Dialogs cannot be restyled from the workspace without editing a shared component.** `BaseModal` teleports to `body` (`components/BaseModal.vue:156`), outside `.ws-root`. Neither the `--ws-*` variables nor the token remap reach a dialog. Every dialog the workspace opens is a `BaseModal`, apart from `FolderPicker`: `NewTaskDialog`, the confirm dialog (`WorkspaceBody.vue:2114`), `SettingsPanel`, `UpdateModal`, `WorktreeRemoveDialog`, `WorktreeHookTrustModal`, `CreateIssueModal`, `SearchPalette`, and the five rail windows of `ToolWindows.vue`. A hook is needed in `BaseModal`, for example an injected scope class that only the workspace provides, with a test that the classic overlay is unchanged.
   - **The maintainer decided after the spec** that the six rail windows open in the right column, not as modals (`ROADMAP.md:320`). Giving their modal frame the new look first would be thrown away.
   - **Recommendation:** this plan is **7a**, every surface the workspace owns, with no shared file edited. **7b** gets its own short spec addendum and plan: the `BaseModal` hook for the dialogs that stay modal, and the rail windows as views in the split pane (an embedded mode for the v3 windows, their focus and Esc in a pane, `TagsPanel`'s inner dialog, the stash actions from the Git Tree). (Whole plan.)
2. **The GitWand illustration in the launcher and on the no-repository screen.** The spec asks for "a centred icon in the accent, one sentence, one primary action". Today both screens show `GitWandIllustration` (`TaskLauncher.vue:28`, `WorkspaceBody.vue:1832`).
   - **Recommendation:** replace it with the accent icon on both screens (session and folder). The hexagon logo already heads the sidebar, and the home screen the maintainer asked for (`ROADMAP.md`, "Asked by the maintainer for the next slices") is where a larger brand moment belongs. The classic `EmptyState.vue` keeps its illustration. (Task 7.)
3. **Open Integration in the PR empty state: primary or link?** The spec's button table gives "Open Integration →" as its link example. Its empty-state rule says "one primary action", and the mockup's PR empty box (`components-c.html:99`) draws it as a small primary.
   - **Recommendation:** a small primary. It is the empty state's one action. (Task 4.)
4. **Open the setting (restore pane, Time Machine off): secondary (slice 6) or primary?**
   - **Recommendation:** a small primary. The state is now an empty state, whose one action is primary. (Task 4.)
5. **Activity markers for kinds that do not say their outcome.** `pr-closed` covers closed and merged, and `review-decided` covers approved and changes requested (`activityFeed.ts:8-11`).
   - **Recommendation:** the idle colour for both, and for `agent-finished` and `pr-comment`. A violet merged or a green approval would be a guess. Follow-up: record the outcome in the feed entry, then colour it. (Task 5.)
6. **Slice 6's follow-up: the sidebar shows a merged PR in green, Integration in violet.**
   - **Recommendation:** leave it, as slice 6 noted ("if the maintainer asks"). Nothing in 7a touches the sidebar's merged chip or node. (None.)

## Spec contradictions found

- **Dialogs' frames vs the non-goals and the code.** The spec puts dialogs' frames in slice 7 and says the classic interface is untouched "apart from optional props on shared components". `BaseModal` teleports to `body`, so a dialog frame needs exactly such a hook. Separately, `ROADMAP.md:320` (decided after the spec) moves the six rail windows out of modals. That is new behaviour where they open, against the spec's "no new behaviour". See decision 1. The spec should be amended for 7b.
- **The active rail tile in dark:** `session-c-v3.html:67` draws it translucent (`#7c3aed33`, icon `#c4b5fd`). `session-v3-light-5.html:116` and the spec ("active filled violet with a white icon") fill it. The spec wins in both themes. (Task 2.)
- **Rail tile radius:** the mockup uses 9 px (`.rail span`); the spec's radii give 8 px for buttons. 8 px is used. (Task 2.)
- **The PR empty state:** the mockup has a bold title plus a sentence in a dashed box. The spec says "one sentence". One sentence, no box: the pane is already the frame. (Task 4.)
- **"Open Integration →" as the link example vs the empty state's primary:** see decision 3.
- **"Node-like event markers" vs data:** the mockups never drew the activity panel, and two feed kinds do not carry the outcome a colour would claim. See decision 5.

## Calls made in this plan (builder's, for the maintainer's review)

- **No `PaneHead.vue`.** The five heads (three panes, two popovers) share `.ws-root .ws-pane-head` rules in `workspaceTheme.css`, and their scoped copies are removed to avoid a (0,2,0) tie. The existing per-component classes stay in the markup for the tests. The same goes for the popover frame (`.ws-root .ws-popover`).
- **The pane heads gain the view's rail icon in an accent tile**, so the open pane and the pressed rail tile read as one thing. The Activity head gets the bell, copied from the sidebar. The Requests head gets no icon, since no glyph exists for it.
- **`WorkspaceEmpty.vue` is a component**, not a CSS class: the same icon / sentence / actions shape repeats six times. It is born where it is used (spec, approach 1).
- **No icon is added to `components/icons/toolIcons.ts`.** It is shared (the classic `SearchPalette` uses it). The bell is drawn inline, as the sidebar already does.
- **Rail icons go to 17 px** (the mockup's), from `ToolIcon`'s default 16. The stroke stays `ToolIcon`'s 1.8.
- **A disabled rail is muted by colour (`--ws-text-muted`), with `opacity: 1`.** This follows slice 6's ruling on refused buttons. `btn--disabled` stays for its cursor and the tests.
- **Loading lines stay plain muted lines, not empty states**, in the PR pane, the restore pane and the centre: they are transient.
- **`feed.empty` keeps its text ("Nothing yet")**, so the five dictionaries are not reworded for a style pass.
- **The activity panel keeps its place**, over the centre at the top right. Moving it next to the bell would be a behaviour change.
- **The error and notice lines stay full-width strips**, recoloured. The hooks banner becomes an inset card, because it holds a disclosure and three actions.
- **Unclaimed sessions:** Close all is danger, because it stops every listed process. The row's Close stays secondary, to avoid a red box on every row. The disclosure toggle keeps the ghost row style of the archived section.
- **Left as they are:** the crash fallback (`WorkspaceShell.vue:39-43`, outside `.ws-root`, and shown precisely when the workspace chunk may have failed), the resizers (slice 1), and the unclaimed chevron's transition (not new).
