# v4 Visual Language (Git rails) — Shell, Sidebar and Local Git Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The first three build slices of the workspace's own visual language: `--ws-*` variables in dark and light with the global tokens remapped inside the workspace root, the shell as panels on a darker ground, four button levels; the task sidebar redrawn as Git rails (bell beside the logo, repository avatars, trunks, state nodes, two-line rows, dashed archives, "New task" gradient button); and each task's +/− on its row and the selected task's ahead count in the centre header, from git reads that already exist.

**Architecture:** One workspace-only stylesheet (`workspace/workspaceTheme.css`, imported by `WorkspaceBody.vue`, so it ships in the lazy workspace chunk) declares the `--ws-*` variables on `.ws-root` (the `.ws-body` element) per theme, remaps the global `--color-*` surface / text / border / accent tokens to them under that root, and defines the button levels as opt-in modifier classes on the global `.btn`. The sidebar's look comes from two pure helpers (node look from the session summary, avatar from the repository name) and scoped CSS in `TaskSidebar.vue`, `TaskRow.vue`, `ArchivedSection.vue`. The +/− comes from `task_changes` (Files mode's read) through a throttled, coalescing per-task queue; the ahead count from `git_ahead_behind` (Integration mode's read) against the ref Integration merges, for the selected task only.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), real temporary git repositories through `dev-task-changes.mjs` (`devTaskChanges`, `devGitAheadBehind`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md` (build slices 1–3). Reference mockups (local): `.superpowers/brainstorm/70355-1797243798/content/session-c-v3.html` (dark; its "attn" card and bell-placement section are not built), `session-v3-light-5.html` (light), `components-c.html` (buttons, archives), `files-integration-v3.html`.

## Global Constraints

- Branch `v4-visual-language` cut from `v4` (`git worktree add .worktrees/v4-visual-language -b v4-visual-language v4`, outside the sandbox); merged back `--no-ff` into `v4` by the maintainer's go. `git commit` outside the sandbox.
- Commands from `apps/desktop`: `pnpm vitest run <files>`; `pnpm exec vue-tsc --noEmit` (run `pnpm --filter @gitwand/core build` once first); `pnpm build && node perf/bundle-check.mjs`.
- Budgets: main **1024 KB**, no headroom, must not grow. Total assets **5307 KB**: raise `total_max_kb` to the measured figure with a dated history line in `perf/bundle-check.mjs` and report it (standing authorisation of 2026-12-09). If main grows, stop and report.
- All CSS of this work lands in the workspace chunk: `workspace/workspaceTheme.css` is imported only from `workspace/WorkspaceBody.vue`; nothing is added to `assets/main.css`.
- `workspaceTheme.css` selectors only: `.ws-root …`, `[data-theme="light"] .ws-root …`, `.btn.ws-btn--…` (and `@media` wrappers of those). The classic interface never carries `ws-root` nor a `ws-btn--*` class.
- Theme switch: `<html data-theme="dark|light">` (`composables/useTheme.ts:33`); `:root` is dark by default. Dark values go on `.ws-root`, light overrides on `[data-theme="light"] .ws-root`.
- No pill radius on buttons, segments, tabs or counters: buttons `--ws-radius-btn` (8 px), small controls / counters `--ws-radius-sm` (7 px; badges 5 px). Only the 12 px state node and the unread dot are circles (non-interactive marks).
- Contrast: text ≥ 4.5:1, icons / graphics / large text ≥ 3:1, enforced by `workspaceTheme.contrast.test.ts` on the variables' opaque values.
- Every user-visible string through `tw()` with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (typed `Record<WorkspaceKey, string>`: `vue-tsc` fails on a missing key). Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code.
- New source files declared in `apps/desktop/map/domains.mjs` in the `shell` domain list beside the other `workspace/*` entries (the `.css` too, as `workspace/integrationSteps.css` is); `appMap.test.ts` (`src/__tests__/appMap.test.ts`) must pass. No new `.vue` file in this plan, so no `FATES` entry.
- No new Tauri command, no `gh`, no new setting. Git reads only through `taskChanges` (`utils/backend-task-changes.ts`) and `gitAheadBehind` (`utils/backend-integration.ts`).
- Stats throttle (sized for ~40 tasks across open repositories): at most **2** reads in flight; a sweep (listing applied, window focus) skips a task read less than **15 000 ms** ago and does not trail; a targeted request (terminal output in that task, refs / head watcher for the selected task) skips a task read less than **5 000 ms** ago and trails once at the 5 s mark; terminal output is debounced **1 500 ms** per task (`TREE_OUTPUT_DEBOUNCE_MS`, `workspace/treePaneRefresh.ts:18`). Worst case: one `task_changes` per task per 15 s, plus one per 5 s for a task whose agent is writing.
- A value not known yet (never read, read failed, list truncated at 5 000 files) is left out of the UI, never a placeholder; `0` lines changed and `0` commits ahead are also left out.
- Existing hooks kept (tests and other code depend on them): `.ws-sidebar__activity`, `.ws-sidebar__activity-badge`, `data-activity-toggle`, `aria-controls="ws-activity-panel"`, `.ws-sidebar__requests`, `.ws-sidebar__badge`, `.ws-sidebar__open`, `.ws-sidebar__settings`, `.ws-sidebar__classic`, `.ws-sidebar__waiting`, `.ws-group__name`, `.ws-row`, `.ws-row__label`, `.ws-row__branch`, `.ws-row__more`, `.ws-archived__head`, `data-path`, `data-repo`, `data-archived`.
- Tests that need git use real temporary repositories (AGENTS.md), never a mocked git layer; component tests may fake the backend wrappers.
- Commits: conventional prefix, no attribution lines.

### Variables (pinned values; "plan" marks a value the spec does not give or a contrast correction — see "Open decisions")

| Variable | Dark | Light |
|---|---|---|
| `--ws-ground` | `#0c0c12` | `#eeedf5` |
| `--ws-panel` / `--ws-panel-border` / `--ws-panel-shadow` | `#14141c` / `#ffffff0d` / `none` | `#ffffff` / `#e4e1ef` / `0 8px 30px #4c1d9512` |
| `--ws-inset` / `--ws-inset-border` | `#0f0f16` / `#ffffff0a` | `#f7f6fb` / `#ebe8f4` |
| `--ws-raised` (plan) | `#1c1c27` | `#ebe8f4` |
| `--ws-tile` / `--ws-tile-shadow` (bell, footer tiles) | `#17171f` / `none` | `#ffffff` / `0 1px 3px #1d1b2e14` |
| `--ws-line` / `--ws-line-strong` (plan) | `#ffffff14` / `#ffffff1f` | `#ebe8f4` / `#dcd8ea` |
| `--ws-hover` (plan) | `#ffffff08` | `#4c1d950a` |
| `--ws-text` / `--ws-text-secondary` / `--ws-text-muted` | `#ececf6` / `#b9b9d0` / `#8a8aa8` | `#1d1b2e` / `#4a4766` / **`#6b6790`** (plan; spec `#7a7794` is 3.69:1 on the ground) |
| `--ws-trunk` | `#22222e` | `#d9d6e6` |
| `--ws-accent` / `--ws-accent-hover` | `#7c3aed` / **`#6d28d9`** (plan; spec `#8b5cf6` gives white 4.23:1) | `#7c3aed` / `#6d28d9` |
| `--ws-accent-soft` / `--ws-focus` | `#7c3aed29` / `#7c3aed99` | `#7c3aed1f` / `#7c3aed66` |
| `--ws-glow` | `0 4px 14px #7c3aed55` | same |
| `--ws-on-accent` | `#ffffff` | same |
| `--ws-link` | `#c4b5fd` | `#6d28d9` |
| `--ws-sel-bg` / `--ws-sel-ring` / `--ws-sel-shadow` | `#1b1726` / `#7c3aed55` / `none` | `#ffffff` / `#7c3aed40` / `0 2px 10px #4c1d9514` |
| `--ws-halo-header` (used from slice 4) | `#7c3aed22` | `#7c3aed14` |
| `--ws-waiting` (fill) / `--ws-waiting-ring` / `--ws-waiting-text` | `#f59e0b` / `#f59e0b` / `#fbbf24` | `#f59e0b` / **`#b45309`** (plan) / **`#92400e`** (plan; spec `#b45309` is 4.32:1 on the ground) |
| `--ws-waiting-counter-bg` / `--ws-waiting-counter-text` | `#f59e0b26` / `#fbbf24` | `#fde3b5` / `#92400e` |
| `--ws-badge-text` (on `--ws-waiting`) | `#1a1000` | same |
| `--ws-working` (fill = ring) | `#60a5fa` | `#3b82f6` |
| `--ws-you` (fill = ring) | `#a78bfa` | `#7c3aed` |
| `--ws-pr` / `--ws-pr-ring` / `--ws-pr-text` / `--ws-pr-chip-bg` | `#22c55e` / `#22c55e` / `#4ade80` / `#22c55e1f` | `#22c55e` / **`#15803d`** (plan) / `#15803d` / `#dcfce7` |
| `--ws-danger-text` / `--ws-danger-bg` / `--ws-danger-border` | `#fca5a5` / `#f8717114` / `#f8717140` | `#b91c1c` / `#fff1f1` / `#fecaca` |
| `--ws-idle` (hollow ring) | **`#6e6e88`** (plan; spec `#3a3a4c` is 1.75:1) | **`#86829f`** (plan; spec `#c9c5da` is 1.45:1) |
| `--ws-add` / `--ws-del` (row +/−) | `#4ade80` / `#f87171` | **`#166534`** / **`#b91c1c`** (plan; mockup `#16a34a` / `#dc2626` are 2.84 / 4.16:1) |
| `--ws-btn-secondary-bg` / `-border` / `-text` / `-hover` | `#ffffff0a` / `#ffffff1a` / `#ececf6` / `#ffffff14` | `#ffffff` / `#dcd8ea` / `#2e2b45` / `#f7f6fb` |
| `--ws-newtask` (plan; mockup `#8b5cf6→#6d28d9` gives white 4.23:1 at the start) | `linear-gradient(135deg, #7c3aed, #5b21b6)`, shadow `0 8px 24px #7c3aed40` | same |
| `--ws-radius-row` / `-panel` / `-btn` / `-sm` / `--ws-gap` | `10px` / `14px` / `8px` / `7px` / `10px` | same |

Repository avatar hues (white initials ≥ 4.9:1 on each): `#c2410c`, `#1d4ed8`, `#15803d`, `#be185d`, `#0f766e`, `#a16207`, `#4338ca`, `#0369a1`.

Global-token remap under `.ws-root` (both themes, through the variables): `--color-bg`→`--ws-panel`, `--color-bg-secondary`→`--ws-inset`, `--color-bg-tertiary`→`--ws-raised`, `--color-border`→`--ws-line`, `--color-border-strong`→`--ws-line-strong`, `--color-text`→`--ws-text`, `--color-text-muted`→`--ws-text-muted`, `--color-text-subtle`→`--ws-text-muted`, `--color-accent`→`--ws-accent`, `--color-accent-hover`→`--ws-accent-hover`, `--color-accent-soft`→`--ws-accent-soft`, `--color-accent-text`→`--ws-on-accent`, `--color-focus-ring`→`--ws-focus`; and every alias `main.css` derives from one of those, redeclared under `.ws-root` because a custom property resolves its `var()` where it is declared (`<html>`), not where it is used: `--color-bg-hover: var(--color-bg-tertiary)`, `--color-text-secondary: var(--color-text-muted)`, `--color-text-meta: color-mix(in srgb, var(--color-text) 35%, var(--color-text-muted))`. Status hues (`--color-success|warning|danger|info` and their `-soft`) are **not** remapped (plan's call: v3 tuned them for text in each theme; the waiting fill `#f59e0b` as text on white is 2.15:1).

## Review Focus

1. **Many tasks × git reads on every refresh**: forty tasks, focus events and listing refreshes in bursts, an agent writing in one task — never more than two `task_changes` in flight, one read per task per 15 s for sweeps, output bursts coalesced into one read. → Task 7 tests `never more than 2 loads in flight`, `a second sweep within 15 s reads nothing`, `a targeted request within 5 s runs once at the 5 s mark`; Task 9 test `output bursts in one task coalesce into one read after 1500 ms`.
2. **A task whose worktree is gone** (`task.error !== null`, or removed between listing and read): no read for an errored task, a failed read leaves the +/− out (no stale number, no error line) and is not retried in a loop. → Task 7 tests `statTargets leaves out tasks with an error`, `a failed read leaves the value out and is not retried before its min age`; Task 8 real-git test `a removed worktree leaves no value`.
3. **A repository with no target branch / upstream** (branch `trunk`, no remote): +/− shows the uncommitted changes Files mode lists, the ahead count is left out and no standing is read. → Task 8 real-git tests `no target: uncommitted changes only` and `readAhead without a target reads nothing`.
4. **Light theme contrast of status colours** (nodes, +/−, waiting text, muted line 2 on the ground and on the selected row's white). → Task 1 test `every pinned pair meets its minimum, both themes`.
5. **Long task names with +/−, agent icons, marks and the "…" room on a 262 px row** (sidebar default 260 px, minimum 200 px, `workspace/useSidebarWidth.ts:4-6`): the name ellipsises, the counts and marks never shrink or wrap. → Task 5 test `the label is the only shrinking item of line 1`; checked live in Task 11 at 200 and 260 px.

---

### Task 0: ROADMAP — the design pass and its follow-ups

**Files:**
- Modify: `ROADMAP.md` (insert before `**The environment**`, currently line 307, after the seventeenth slice's block)

- [ ] **Step 1: Write the block**, in the style of the twelfth-to-fourteenth planned block (`ROADMAP.md` around line 235):
  - Heading line: `**The workspace's own visual language, "Git rails" (planned, decided 2026-12-14)**:` one sentence of why (maintainer: "too simple, too linear, too sober, lacks dynamism"; the twelfth slice's "no new palette" guardrail is lifted), the decisions (direction C airy, dark first then light, working is blue `#60a5fa`, bell right of the logo, no "waiting for you" card, four button levels, light terminal), Spec path, this plan's path.
  - Seven bullets, one per build slice of the spec (variables and shell; sidebar; local git reads per task; centre header, mode path, agent tabs, terminal frame and status bar, permission card; Files mode; Integration mode and restore points pane; tool rail, split-pane frames, activity panel, launcher and empty states, dialogs' frames).
  - `- **Follow-ups of this design pass (planned, decided 2026-12-14, data option C, second half)**:` sub-bullets: PR number and CI state on every sidebar row (`gh` polling across every task of every open repository: rate limits, refresh cost, the forge-agnostic path); model and context % in the terminal status bar (no source today: hooks or OSC 7501); Pause / Stop actions on an agent (see "Stop, pause, resume" below); the "written by <agent> in this session" attribution in Files mode (see "Three modes for a task" below: "shows which session wrote a change"); conflict prediction on a row and guardrails (already 4.x items: "Guardrails per task" below, "Cross-worktree conflict prediction" in v4.2.0). One closing line: until they land, those parts are left out of the UI, never shown as placeholders.
- [ ] **Step 2:** `git diff --stat` shows `ROADMAP.md` only; no other section edited.
- [ ] **Step 3: Commit** — `git add ROADMAP.md` — `docs(roadmap): v4 visual language (Git rails), slices and follow-ups`

### Task 1: The `--ws-*` variables, the token remap, contrast

**Files:**
- Create: `apps/desktop/src/workspace/workspaceTheme.css` (variables per theme + remap; buttons come in Task 2)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` (add `import "./workspaceTheme.css";` after the imports ending at line 107; root element at line 1646: `class="ws-body ws-root"`)
- Modify: `apps/desktop/map/domains.mjs` (`"workspace/workspaceTheme.css"` beside `"workspace/integrationSteps.css"`)
- Test: `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`, `apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts`

**Interfaces — Produces:** the variables of the table above (names exact); class `ws-root` on `.ws-body`; the remap list above.

- [ ] **Step 1: Write the failing tests**
  - `workspaceTheme.contrast.test.ts` (node env, reads the CSS with `readFileSync` as `GitTreePane.stacking.test.ts` does). Helpers in the test: `blockVars(css, selector): Record<string,string>` (the `--ws-*: value;` of the rule whose selector list is exactly `selector`), `themeVars(css, "dark"|"light")` (light = dark block overlaid by the `[data-theme="light"] .ws-root` block), `contrast(a, b)` (WCAG relative luminance, 6-digit hex only; a pair naming an 8-digit value is a test error).
    ```ts
    const TEXT = 4.5, GRAPHIC = 3;
    const PAIRS: Array<[fg: string, bg: string, min: number]> = [
      ["--ws-text", "--ws-ground", TEXT], ["--ws-text", "--ws-panel", TEXT],
      ["--ws-text-secondary", "--ws-ground", TEXT], ["--ws-text-secondary", "--ws-tile", TEXT],
      ["--ws-text-muted", "--ws-ground", TEXT], ["--ws-text-muted", "--ws-panel", TEXT],
      ["--ws-text-muted", "--ws-inset", TEXT], ["--ws-text-muted", "--ws-sel-bg", TEXT],
      ["--ws-link", "--ws-ground", TEXT], ["--ws-link", "--ws-panel", TEXT],
      ["--ws-waiting-text", "--ws-ground", TEXT], ["--ws-badge-text", "--ws-waiting", TEXT],
      ["--ws-add", "--ws-ground", TEXT], ["--ws-del", "--ws-ground", TEXT],
      ["--ws-add", "--ws-sel-bg", TEXT], ["--ws-del", "--ws-sel-bg", TEXT],
      ["--ws-on-accent", "--ws-accent", TEXT], ["--ws-on-accent", "--ws-accent-hover", TEXT],
      ["--ws-waiting-ring", "--ws-ground", GRAPHIC], ["--ws-working", "--ws-ground", GRAPHIC],
      ["--ws-you", "--ws-ground", GRAPHIC], ["--ws-pr-ring", "--ws-ground", GRAPHIC],
      ["--ws-idle", "--ws-ground", GRAPHIC],
    ];
    const LIGHT_ONLY: typeof PAIRS = [
      ["--ws-pr-text", "--ws-pr-chip-bg", TEXT], ["--ws-danger-text", "--ws-danger-bg", TEXT],
      ["--ws-waiting-counter-text", "--ws-waiting-counter-bg", TEXT],
      ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT],
    ];
    ```
    Tests: `every pinned pair meets its minimum, both themes` (`it.each` over theme × PAIRS, message names theme, pair and ratio); `light-only pairs (opaque there) meet theirs`; `white initials on every avatar hue are at least 4.5:1` (imports `REPO_AVATAR_HUES` — add that import in Task 3; until then this case is `it.todo`); `white on both stops of the New task gradient is at least 4.5:1` (stops parsed from `--ws-newtask`); `every variable of the table is declared in the dark block` (list of the table's names).
  - `workspaceTheme.scope.test.ts`: `every rule is scoped to the workspace` (strip comments, collect selectors of every rule, `@media` bodies included: each selector matches `/^(\[data-theme="light"\] )?\.ws-root\b/` or `/^\.btn\.ws-btn--/`); `the remap covers every alias main.css derives from a remapped token` (parse `assets/main.css` `:root,[data-theme="dark"]` and `[data-theme="light"]` blocks for `--color-x: …var(--color-y)…`; for each y in the remap list, x must be declared in the `.ws-root` block); `only WorkspaceBody.vue imports the stylesheet` (walk `src/` for `workspaceTheme.css` imports: exactly `workspace/WorkspaceBody.vue`); `no pill radius anywhere in it` (no `--radius-pill`, `9999px`, nor `50%` on a rule whose selector contains `btn`).
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts` (ENOENT on the CSS).
- [ ] **Step 3: Implement.** Blocks in this order: `.ws-root { /* dark --ws-* */ }`, `[data-theme="light"] .ws-root { /* light overrides */ }`, `.ws-root { /* remap: --color-*: var(--ws-*); the three aliases */ }`. Values exactly as the table. Before this step, run `pnpm build` once on the branch's base and note the byte size of `dist/assets/index-*.css` (the main CSS) for Task 11.
- [ ] **Step 4: Run, expect PASS**; also `pnpm vitest run src/__tests__/appMap.test.ts src/workspace` (nothing else changed).
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts` — `feat(workspace): --ws-* variables in both themes, global tokens remapped inside the workspace`

### Task 2: The shell and the four button levels

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css` (button rules, after the remap)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` (scoped styles from line 1985: `.ws-body`, `.ws-body__sidebar`, `.ws-body--tree`, `.ws-body__rail`, `.ws-tree-pane`, `.ws-resizer`, `.ws-centre`)
- Test: `apps/desktop/src/workspace/__tests__/workspaceShellFrame.test.ts`, `apps/desktop/src/workspace/__tests__/workspaceButtons.test.ts`

**Interfaces — Produces:** classes `ws-btn--primary`, `ws-btn--secondary`, `ws-btn--link`, `ws-btn--danger`, `ws-btn--sm`, always used with `.btn` (`class="btn ws-btn--secondary ws-btn--sm"`). Focus ring (`button:focus-visible`, remapped `--color-focus-ring`) and disabled (`.btn:disabled`) stay the global ones.

- [ ] **Step 1: Write the failing tests**
  - `workspaceShellFrame.test.ts` (source rules of `WorkspaceBody.vue`, `ruleOf` helper as in `GitTreePane.stacking.test.ts`): `.ws-body` has `background: var(--ws-ground)`, `padding: var(--ws-gap)`, `grid-template-columns: var(--ws-sidebar-width) var(--ws-gap) minmax(0, 1fr) auto`; `.ws-body--tree` has `… minmax(0, 1fr) var(--ws-gap) var(--ws-tree-width) auto`; `.ws-centre` and `.ws-tree-pane` have `background: var(--ws-panel)`, `border: 1px solid var(--ws-panel-border)`, `border-radius: var(--ws-radius-panel)`, `box-shadow: var(--ws-panel-shadow)`, `overflow: hidden`; `.ws-body__sidebar` has no `border-right` and `background: transparent`; `.ws-resizer` has no negative margin (the 10 px gap column is the handle).
  - `workspaceButtons.test.ts` (CSS source): `primary: accent fill, on-accent text, glow, 8 px radius` (`.btn.ws-btn--primary` rule has `background: var(--ws-accent)`, `color: var(--ws-on-accent)`, `box-shadow: var(--ws-glow)`, `border-radius: var(--ws-radius-btn)`; its `:hover:not(:disabled)` uses `--ws-accent-hover`); `secondary: translucent fill and 1 px border`; `link: no box` (`background: transparent`, `border-color: transparent`, `padding-inline: 0`, `color: var(--ws-link)`); `danger: tinted fill, text and border`; `sm comes after every level` (index of `.btn.ws-btn--sm {` greater than each level rule's) and sets `padding: 4px 10px`, `font-size: var(--font-size-base)`, `border-radius: var(--ws-radius-sm)`; `no level sets opacity or outline` (shared disabled and focus).
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/workspaceShellFrame.test.ts src/workspace/__tests__/workspaceButtons.test.ts`.
- [ ] **Step 3: Implement.** Levels: default size `padding: 7px 14px; font-weight: var(--font-weight-semibold); border: 1px solid transparent`. Secondary: `background: var(--ws-btn-secondary-bg); border-color: var(--ws-btn-secondary-border); color: var(--ws-btn-secondary-text)`, hover `--ws-btn-secondary-hover`. Danger: `--ws-danger-bg|-border|-text`, hover `filter: brightness(1.08)`. Link: hover `text-decoration: underline`. Shell: `height: 100vh` stays (global `box-sizing: border-box`); `.ws-body__rail { margin-left: var(--ws-gap) }`; the resizer's hover/focus tint stays `--color-accent-soft` (now remapped), drawn as a 2 px line centred in the gap.
- [ ] **Step 4: Run, expect PASS**; `pnpm vitest run src/workspace` (the shell, tree-pane and resizer tests still pass: `useSidebarWidth`, `WorkspaceTreePane`).
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/__tests__/workspaceShellFrame.test.ts apps/desktop/src/workspace/__tests__/workspaceButtons.test.ts` — `feat(workspace): panels on the ground, four button levels`

### Task 3: Node look and repository avatar (pure)

**Files:**
- Create: `apps/desktop/src/workspace/taskNode.ts`, `apps/desktop/src/workspace/repoAvatar.ts`
- Test: `apps/desktop/src/workspace/__tests__/taskNode.test.ts`, `apps/desktop/src/workspace/__tests__/repoAvatar.test.ts`; turn the `it.todo` of Task 1's contrast test into the real case
- Modify: `apps/desktop/map/domains.mjs` (both files, beside `workspace/taskSummary.ts`)

**Interfaces — Consumes:** `SessionSummary["status"]` (`workspace/taskSummary.ts:15`: `"blocked" | "yourTurn" | "working" | "idle" | null`).
**Produces:**
```ts
// taskNode.ts
export type NodeTone = "waiting" | "you" | "working" | "idle" | "merged";
export interface TaskNodeLook { tone: NodeTone; filled: boolean; halo: boolean }
/** A live status wins over the merged-PR hint; the hint only colours an idle / sessionless task. */
export function taskNodeLook(status: SessionSummary["status"], mergedPr: boolean): TaskNodeLook;

// repoAvatar.ts
export const REPO_AVATAR_HUES: readonly string[]; // the 8 hues of Global Constraints, in that order
/** Two letters: first letters of the first and last words (split on -, _, ., space), else the first two characters; uppercased; "?" when empty. Code points, not UTF-16 units. */
export function repoInitials(name: string): string;
/** FNV-1a 32-bit over the UTF-16 code units of name.trim().toLowerCase(), modulo the hue count. */
export function repoAvatarHue(name: string): string;
```

- [ ] **Step 1: Write the failing tests**
  - `taskNodeLook`: `blocked → waiting, filled, halo`; `yourTurn → you, filled, no halo`; `working → working, filled, halo`; `idle and null → idle, hollow, no halo`; `idle with a merged PR → merged, hollow`; `null with a merged PR → merged, hollow`; `working with a merged PR stays working` (and the same for blocked, yourTurn).
  - `repoInitials`: `"gitwant-git-tests"` → `"GT"`; `"dendreo"` → `"DE"`; `"my_repo.js"` → `"MJ"`; `"x"` → `"X"`; `""` and `"  "` → `"?"`; `"été-projet"` → `"ÉP"`; `"日本語"` → `"日本"`; `"🙂repo"` → `"🙂R"` (one code point, not half a surrogate pair).
  - `repoAvatarHue`: `stable for a name` (same value on two calls); `case and outer spaces do not change it` (`"GitWand"`, `" gitwand "`); `always one of the hues`; `eight different names use at least four hues` (`["gitwand","dendreo","gitwant-git-tests","api","web","docs","infra","mobile"]`).
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/taskNode.test.ts src/workspace/__tests__/repoAvatar.test.ts`.
- [ ] **Step 3: Implement** (code points via `Array.from`; words via `/[-_.\s]+/` with empty parts dropped).
- [ ] **Step 4: Run, expect PASS**, plus the contrast test (avatar case now real).
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/taskNode.ts apps/desktop/src/workspace/repoAvatar.ts apps/desktop/src/workspace/__tests__/taskNode.test.ts apps/desktop/src/workspace/__tests__/repoAvatar.test.ts apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts apps/desktop/map/domains.mjs` — `feat(workspace): task node look and repository avatar`

### Task 4: Sidebar header, repository heads, footer

**Files:**
- Modify: `apps/desktop/src/workspace/TaskSidebar.vue` (template lines 82–208, styles from 210)
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`sidebar.newTask`)
- Test: `apps/desktop/src/workspace/__tests__/TaskSidebarRails.test.ts`; existing `TaskSidebarActivity`, `TaskSidebarRequests`, `TaskSidebarBrand` and `WorkspaceShell` tests must pass unchanged

**Interfaces — Consumes:** `repoInitials`, `repoAvatarHue` (Task 3); `ws-btn--*` (Task 2).
**Produces (layout, builder's calls fixed here):**
- Brand row `.ws-sidebar__brand`: `HeaderLogo`, then the bell (`.ws-sidebar__activity`, same attributes and events as today, now an icon-only 30 px tile: `width/height: 30px`, `border-radius: var(--ws-radius-btn)`, `background: var(--ws-tile)`, `box-shadow: var(--ws-tile-shadow)`, `color: var(--ws-text-secondary)`, `margin-left: auto`; the visible "Activity" label goes, the `aria-label` stays). Badge `.ws-sidebar__activity-badge`: `position: absolute; top: -3px; right: -3px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 5px; background: var(--ws-waiting); color: var(--ws-badge-text); font-size: var(--font-size-xs); box-shadow: 0 0 0 2px var(--ws-ground)`.
- Under it, only while `requestCount > 0`: the Requests row (`.ws-sidebar__requests`, text kept) restyled as a quiet row (`color: var(--ws-waiting-text)`, its `.ws-sidebar__badge` a 5 px-radius counter on `--ws-waiting-counter-bg` / `--ws-waiting-counter-text`). Then the default slot (unclaimed sessions notice).
- Repository head `.ws-group__head`: `.ws-group__avatar` (22 px, `border-radius: var(--ws-radius-sm)`, background `repoAvatarHue(group.name)`, white, `font-size: var(--font-size-xs)`, weight 800, `aria-hidden="true"`, text `repoInitials(group.name)`), then `.ws-group__name` (normal case, `--ws-text`, weight 600, no uppercase), then "+" and close as today (`color: var(--ws-text-muted)`).
- Footer `.ws-sidebar__footer` (no top border): `.ws-sidebar__newtask` full-width button (`padding: 10px; border-radius: var(--ws-radius-row); background: var(--ws-newtask); color: #fff; weight 600; box-shadow: 0 8px 24px #7c3aed40`), text `＋ ` + `tw("sidebar.newTask")`, tooltip `tw("newTaskIn", repoName)`, emits `new-task` with `selectedRepo ?? groups[0]?.repoPath`, `disabled` when there is none. Then one row of 30 px tiles (`btn btn--icon` + `.ws-sidebar__tile`): `.ws-sidebar__open`, `.ws-sidebar__waiting` (toggle: `aria-pressed`, pressed = `background: var(--ws-accent-soft); color: var(--ws-link)`), `.ws-sidebar__settings`, and `.ws-sidebar__classic` pushed right (`margin-left: auto`); each with `aria-label` and `v-tooltip` = its existing string (`openRepo`, `waitingFirst`, `settings`, `backToClassic`).
- `.ws-sidebar` background `transparent` (on the ground); `padding: 8px 6px`.

- [ ] **Step 1: Write the failing tests** (`TaskSidebarRails.test.ts`, jsdom, mount as `TaskSidebarActivity.test.ts` does, two groups `{ name: "gitwant-git-tests" }`, `{ name: "dendreo" }`):
  - `the bell sits in the brand row, after the logo`: `.ws-sidebar__brand` contains `.header-logo` then `.ws-sidebar__activity`; the bell has no visible text (`textContent.trim()` is `""` at 0 unread).
  - `each repository head shows its avatar`: `.ws-group__avatar` text `["GT","DE"]`, `aria-hidden="true"`, `style.background` equals the jsdom-normalised `repoAvatarHue(name)` (compare through a probe element's `style.background = hue`).
  - `New task opens on the selected task's repository, else the first`: with `selectedRepo: "/b"` the click emits `["new-task", "/b"]`; with `null`, `"/a"`; with `groups: []` the button is `disabled`.
  - `footer tiles are named`: `.ws-sidebar__open|__waiting|__settings|__classic` each have `aria-label` = the existing string and emit `open-repo`, `toggle-waiting-first`, `settings`, `classic`; `.ws-sidebar__waiting` has `aria-pressed` `"true"` when `waitingFirst`.
  - `no pill radius`: the scoped style block of `TaskSidebar.vue` (read as source) contains no `--radius-pill` nor `9999px`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/TaskSidebarRails.test.ts`.
- [ ] **Step 3: Implement**; add `"sidebar.newTask": "New task"` to `en.ts` and its translation to the four others (fr "Nouvelle tâche", es "Nueva tarea", pt-BR "Nova tarefa", zh-CN "新建任务").
- [ ] **Step 4: Run** the new test, `pnpm vitest run src/workspace/__tests__/TaskSidebar*.test.ts src/workspace/__tests__/WorkspaceShell.test.ts`, `pnpm exec vue-tsc --noEmit`. Expected: green.
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/TaskSidebar.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/TaskSidebarRails.test.ts` — `feat(workspace): sidebar header with the bell, repository avatars, New task`

### Task 5: Rows on the trunk — node, two lines, chip

**Files:**
- Modify: `apps/desktop/src/workspace/TaskRow.vue` (template from line 231, styles from 343), `apps/desktop/src/workspace/TaskSidebar.vue` (`.ws-group__tasks` becomes the trunk), `apps/desktop/src/workspace/taskSubtitle.ts` (`rowSubtitle`, exported `STATUS_LABEL_KEY`), `apps/desktop/src/workspace/WorkspaceBody.vue` (use `STATUS_LABEL_KEY` instead of the local `STATUS_LABEL` at line 441)
- Modify: `apps/desktop/src/locales/workspace/*.ts` (`row.prChip`)
- Test: `apps/desktop/src/workspace/__tests__/TaskRowRails.test.ts`, `apps/desktop/src/workspace/__tests__/TaskRowLayout.test.ts`, more cases in `taskSubtitle.test.ts`; existing `TaskRow*.test.ts` and `WorkspaceArchive.test.ts` pass

**Interfaces — Consumes:** `taskNodeLook` (Task 3); `waitingMinutes` (`taskSummary.ts`).
**Produces:**
```ts
// taskSubtitle.ts
export const STATUS_LABEL_KEY = { blocked: "row.needsAnswer", yourTurn: "row.yourTurn", working: "row.working", idle: "row.idle" } as const;
/** A row's line 2 after its branch: agents, status, waited minutes (blocked / your turn only), " · "-joined; "" when nothing. */
export function rowSubtitle(i: { summary: SessionSummary; agentName(a: AgentType): string; statusLabel(s: NonNullable<SessionSummary["status"]>): string; waited: string; listSep?: string }): string;
```
- Row structure: `.ws-row-wrap` (positioned) > `span.ws-row__node[data-tone][aria-hidden]` with modifiers `ws-row__node--filled`, `ws-row__node--halo`; `button.ws-row` > `.ws-row__l1` (`.ws-row__label` mono, then — Task 10 — `.ws-row__stat`, then `.ws-row__chip` `#N` when `prMerged` with `v-tooltip` `tw("row.prMerged", n)`, agent icons at 16 px, live count, feed mark, unread dot) and `.ws-row__l2` (`.ws-row__branch` when `branchUnderName` gives one, then the `rowSubtitle` text; the element is absent when both are empty). The line-1 waiting diamond / ring (`.ws-row__wait`) goes: the node and line 2 carry it. `.ws-row__sr` (spoken text) unchanged in content.
- Values: trunk `.ws-group__tasks { margin: 0 0 18px 16px; padding-left: 18px; border-left: 2px solid var(--ws-trunk) }`; node `position: absolute; left: -25px; top: 11px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--node-ring); background: var(--ws-ground)`; filled `background: var(--node-fill)`; halo `box-shadow: 0 0 0 5px color-mix(in srgb, var(--node-fill) 20%, transparent)`; tone → `--node-fill` / `--node-ring`: waiting `--ws-waiting` / `--ws-waiting-ring`, you `--ws-you` / `--ws-you`, working `--ws-working` / `--ws-working`, idle `transparent` / `--ws-idle`, merged `transparent` / `--ws-pr-ring`. Pulse (halo between 3 px and 6 px spread, `2.4s ease-in-out infinite`) declared only inside `@media (prefers-reduced-motion: no-preference)`. Row `padding: 8px 10px; border-radius: var(--ws-radius-row); margin: 2px 0; color: var(--ws-text-secondary)`, hover `--ws-hover`, selected `background: var(--ws-sel-bg); color: var(--ws-text); box-shadow: inset 0 0 0 1px var(--ws-sel-ring), var(--ws-sel-shadow)`; line 1 `gap: 7px`; line 2 `font-size: 11.5px; color: var(--ws-text-muted); margin-top: 3px`. Chip `font-size: 10.5px; padding: 2px 7px; border-radius: 6px; weight 600; background: var(--ws-pr-chip-bg); color: var(--ws-pr-text)`. The merged-PR block below the row keeps its text and actions, its buttons become `btn ws-btn--secondary ws-btn--sm` (Archive) and `btn ws-btn--link ws-btn--sm` (Dismiss). The "…" button's background follows the row (`--ws-hover`, or `--ws-sel-bg` when selected).

- [ ] **Step 1: Write the failing tests**
  - `taskSubtitle.test.ts`: `rowSubtitle: agent, status, minutes` → `"Claude Code · needs an answer · 4 min"`; `no minutes for working`; `"" with no session`; `two agents joined with listSep`.
  - `TaskRowRails.test.ts` (jsdom): `blocked: waiting node, filled, halo` (`.ws-row__node` `data-tone="waiting"`, both modifiers, `aria-hidden="true"`); `your turn: you, filled, no halo`; `working: working, filled, halo`; `no session: idle, hollow`; `merged PR without a live status: merged, hollow, and the #N chip with its tooltip text`; `line 2 shows the branch then the subtitle`; `no line 2 when there is nothing to say`; `the spoken text is unchanged` (same `.ws-row__sr` text as before for a blocked Claude Code row with 2 live sessions).
  - `TaskRowLayout.test.ts` (source rules, Review Focus 5): `the label is the only shrinking item of line 1` — `.ws-row__label` has `flex: 1`, `min-width: 0`, `overflow: hidden`, `text-overflow: ellipsis`, `white-space: nowrap`; `.ws-row__stat`, `.ws-row__chip`, `.ws-row__agent`, `.ws-row__live`, `.ws-row__feed`, `.ws-row__unread` each have `flex: none`; `.ws-row__l1` has `flex-wrap: nowrap`; `the pulse runs only without reduced motion` (every `animation:` declaration in the style block sits inside `@media (prefers-reduced-motion: no-preference)`).
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/TaskRowRails.test.ts src/workspace/__tests__/TaskRowLayout.test.ts src/workspace/__tests__/taskSubtitle.test.ts`.
- [ ] **Step 3: Implement**; add `"row.prChip": "#{0}"` to the five dictionaries (same text in all).
- [ ] **Step 4: Run** the new tests, `pnpm vitest run src/workspace` (all `TaskRow*`, `WorkspaceArchive`, `WorkspaceShell`), `pnpm exec vue-tsc --noEmit`. Expected: green.
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/TaskRow.vue apps/desktop/src/workspace/TaskSidebar.vue apps/desktop/src/workspace/taskSubtitle.ts apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/TaskRowRails.test.ts apps/desktop/src/workspace/__tests__/TaskRowLayout.test.ts apps/desktop/src/workspace/__tests__/taskSubtitle.test.ts` — `feat(workspace): task rows on their repository's trunk, coloured by state`

### Task 6: Archives on a dashed trunk

**Files:**
- Modify: `apps/desktop/src/workspace/ArchivedSection.vue`, `apps/desktop/src/locales/workspace/*.ts` (`archived.header` value)
- Test: more cases in `apps/desktop/src/workspace/__tests__/ArchivedSection.test.ts`

**Interfaces:** unchanged props / events. Header `.ws-archived__head` (`font-size: var(--font-size-sm)`, uppercase, `letter-spacing: 0.06em`, `color: var(--ws-text-muted)`), text `tw("archived.header", n)` = `"Archived · {0}"`. List `.ws-archived__list` is a trunk: `margin-left: 16px; padding-left: 18px; border-left: 2px dashed var(--ws-trunk)`; each item a row with a hollow idle node (`.ws-archived__node`, same geometry as Task 5), name in `--ws-text-secondary`, date / problem line in `--ws-text-muted`; `.ws-archived__actions` wraps Restore (`btn ws-btn--secondary ws-btn--sm`) and Forget (`btn ws-btn--danger ws-btn--sm`), `opacity: 0`, `1` on `.ws-archived__item:hover` and `.ws-archived__item:focus-within` (still focusable by keyboard; the problem line's Forget-only case unchanged).

- [ ] **Step 1: Write the failing tests**: `the header reads "Archived · N"` (`tw("archived.header", 2)` in en is `"Archived · 2"`); `Restore is secondary small, Forget danger small` (classes); source rules: `.ws-archived__list` has `border-left: 2px dashed var(--ws-trunk)`; `.ws-archived__actions` has `opacity: 0`; a rule whose selectors include `.ws-archived__item:hover .ws-archived__actions` and `.ws-archived__item:focus-within .ws-archived__actions` sets `opacity: 1`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/ArchivedSection.test.ts`.
- [ ] **Step 3: Implement**; new `archived.header` values: en `"Archived · {0}"`, fr `"Archivées · {0}"`, es `"Archivadas · {0}"`, pt-BR `"Arquivadas · {0}"`, zh-CN `"已归档 · {0}"`.
- [ ] **Step 4: Run**, plus `pnpm vitest run src/workspace/__tests__/WorkspaceArchive.test.ts`. Expected: green.
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/ArchivedSection.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/ArchivedSection.test.ts` — `feat(workspace): archived tasks on a dashed trunk, Restore and Forget on hover or focus`

### Task 7: Per-task stats — summing and the throttled queue

**Files:**
- Create: `apps/desktop/src/workspace/taskStats.ts`
- Test: `apps/desktop/src/workspace/__tests__/taskStats.test.ts`
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces — Consumes:** `TaskChanges`, `TaskTarget` (`utils/backend-task-changes.ts:6-43`); `TaskGroup` (`workspace/useTasks.ts:49`).
**Produces:**
```ts
export interface TaskStat { additions: number; deletions: number; files: number; truncated: boolean; target: TaskTarget | null }
/** Sum of the rows' additions / deletions (a binary row counts as a file, 0 lines). */
export function statOf(c: TaskChanges): TaskStat;
/** Shown on a row: known, not truncated, and at least one line added or removed. */
export function showsStat(s: TaskStat | null | undefined): s is TaskStat;
/** Intl compact notation in `locale`, at most one fraction digit. */
export function formatStatCount(n: number, locale: string): string;
/** The paths to read: tasks without an error, each path once, in listing order. */
export function statTargets(groups: readonly TaskGroup[]): string[];
export const STATS_CONCURRENCY = 2;
export const STATS_SWEEP_MIN_AGE_MS = 15_000;
export const STATS_TASK_MIN_AGE_MS = 5_000;
export function createTaskStats(deps: { load(path: string): Promise<TaskChanges>; now?: () => number }): {
  stats: Readonly<ShallowRef<ReadonlyMap<string, TaskStat>>>;
  /** Queue reads; a path read (or started) less than minAgeMs ago is skipped, or with `trailing` read once when it reaches that age; a path in flight is marked to read once more after. */
  request(paths: readonly string[], opts: { minAgeMs: number; trailing: boolean }): void;
  /** A read made elsewhere (Files mode): stored as if read now. */
  accept(path: string, c: TaskChanges): void;
  /** Forget every path not listed: value, queue entry, timer; a late result for one is dropped. */
  retain(paths: readonly string[]): void;
  /** Resolves once nothing is queued or in flight (tests). */
  idle(): Promise<void>;
  stop(): void;
};
```
Rules: per-path sequence number (a result older than the last `accept` or read for that path is dropped); a failed read deletes the path's value and keeps its start time (no retry before its min age); the map is replaced (new `Map`) on each change so the shallow ref triggers.

- [ ] **Step 1: Write the failing tests** (fake `load` returning controllable deferreds, `vi.useFakeTimers()`, injected `now`):
  - `statOf sums lines and counts files` (3 rows `+2 −1`, `+5 −0`, binary `0 0` → `{ additions: 7, deletions: 1, files: 3, truncated: false, target }`); `statOf keeps truncated and target`.
  - `showsStat`: `undefined`/`null` → false; truncated → false; `0/0` with files → false; `3/0` → true.
  - `formatStatCount`: `("en", 999)` → `"999"`; `("en", 1234)` → `"1.2K"`; `("en", 12_345)` → `"12K"`; `("fr", 1234)` equals `new Intl.NumberFormat("fr", { notation: "compact", maximumFractionDigits: 1 }).format(1234)`.
  - `statTargets leaves out tasks with an error and repeats no path` (a path in two groups once; an errored task absent).
  - `never more than 2 loads in flight` (40 paths, sweep; max concurrent ≤ 2; all 40 loaded after resolving in turn).
  - `a second sweep within 15 s reads nothing` (40 loads; sweep again at +14 999 ms → still 40; at +15 000 ms → 80).
  - `a targeted request within 5 s runs once at the 5 s mark` (read at t=0 resolved; targeted at +1 s, +2 s, +3 s → no load until +5 000 ms, then exactly one).
  - `a targeted request while its read is in flight reads once more after it`.
  - `a failed read leaves the value out and is not retried before its min age` (value present, next read rejects → `stats.value.has(path)` false; a sweep at +1 s does not call `load`).
  - `accept stores the value without a load and counts as a read` (sweep right after → no load for that path).
  - `an older result does not overwrite a newer accept` (read in flight, `accept` with other numbers, then the read resolves → accepted numbers stay).
  - `retain drops values, queued reads and timers of tasks no longer listed; a late result for one is dropped`.
  - `stop drops late results and pending timers`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/taskStats.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/taskStats.ts apps/desktop/src/workspace/__tests__/taskStats.test.ts apps/desktop/map/domains.mjs` — `feat(workspace): per-task change counts, read through a throttled queue`

### Task 8: Real git — counts and the ahead read

**Files:**
- Create: `apps/desktop/src/workspace/taskAhead.ts`
- Modify: `apps/desktop/src/workspace/taskSubtitle.ts` (`ahead` part), `apps/desktop/src/locales/workspace/*.ts` (`header.aheadOne`, `header.aheadOther`)
- Test: `apps/desktop/src/workspace/__tests__/taskStats.git.test.ts`, `apps/desktop/src/workspace/__tests__/taskAhead.git.test.ts`, more cases in `taskSubtitle.test.ts`
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces — Consumes:** `RefStanding` (`utils/backend-integration.ts:6`), `mergePlanFor` (`workspace/integrationTarget.ts:14`), `statOf`, `createTaskStats` (Task 7).
**Produces:**
```ts
// taskAhead.ts
/**
 * Commits the task has that the ref Integration merges lacks (the target, or its upstream
 * when the target is a local branch with one: `mergePlanFor`). Null without a target, with
 * an unborn HEAD, or when a read fails.
 */
export async function readAhead(
  path: string,
  target: TaskTarget | null,
  standing: (cwd: string, ref: string) => Promise<RefStanding>,
): Promise<number | null>;

// taskSubtitle.ts — SubtitleInput gains:
ahead?: number | null;            // left out when null, undefined or 0
aheadLabel?(n: number): string;   // placed right after the repository
```

- [ ] **Step 1: Write the failing tests** (pattern of `integrationState.git.test.ts`: `execFileSync` git with the isolated `ENV`, `realpathSync(mkdtempSync(…))`, cleanup in `afterEach`; loaders `devTaskChanges(cwd, { safeRepoPath: (c) => realpathSync(c) })` and `devGitAheadBehind(cwd, ref, { safeRepoPath: … })` from `../../../dev-task-changes.mjs`):
  - `taskStats.git.test.ts`:
    - `a task branch: committed, uncommitted and untracked lines since main` — repo on `main` with `a.txt` (3 lines) committed; `git worktree add -b task <wt> main`; in `<wt>`: append 2 lines to `a.txt` and commit; change line 1 of `a.txt` (uncommitted); write `new.txt` (2 lines, untracked) → `statOf(devTaskChanges(wt))` = `{ additions: 5, deletions: 1, files: 2, truncated: false }`, `target` `{ ref: "main", source: "default-branch" }`.
    - `no target: uncommitted changes only` — repo whose only branch is `trunk`, no remote; one committed file, one line changed → `target: null`, `additions: 1`, `deletions: 1`.
    - `a removed worktree leaves no value` — `createTaskStats({ load: (p) => Promise.resolve().then(() => devTaskChanges(p, deps)) })`, sweep `[wt]` → value present; `git worktree remove --force <wt>`; advance past 15 s, sweep → `stats.value.has(wt)` false, no unhandled rejection.
  - `taskAhead.git.test.ts`:
    - `three commits ahead of main` → `3`.
    - `readAhead without a target reads nothing` → `null`, and the `standing` spy was not called.
    - `counts against the ref Integration merges` — a bare remote, a clone on `main` tracking `origin/main`; one local-only commit X on `main`; `git worktree add -b task <wt> main`; two commits in `<wt>` → `readAhead(wt, { ref: "main", source: "default-branch" }, …)` = `3` (X and the two, against `origin/main`), not `2`.
    - `an unreadable ref gives null` (target `{ ref: "gone", source: "created-from" }`).
  - `taskSubtitle.test.ts`: `ahead after the repository` → `"GitWand · 3 commits ahead · Claude Code · working"` (fake `aheadLabel`); `ahead 0 or null is left out`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/taskStats.git.test.ts src/workspace/__tests__/taskAhead.git.test.ts src/workspace/__tests__/taskSubtitle.test.ts` (outside the sandbox if `git worktree add` is refused in a temp dir).
- [ ] **Step 3: Implement**; strings: en `"header.aheadOne": "1 commit ahead"`, `"header.aheadOther": "{0} commits ahead"`; fr `"1 commit d'avance"` / `"{0} commits d'avance"`; es `"1 commit por delante"` / `"{0} commits por delante"`; pt-BR `"1 commit à frente"` / `"{0} commits à frente"`; zh-CN `"领先 1 个提交"` / `"领先 {0} 个提交"`. `aheadLabel` is `(n) => twCount(n, "header.aheadOne", "header.aheadOther")`.
- [ ] **Step 4: Run, expect PASS**; `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/taskAhead.ts apps/desktop/src/workspace/taskSubtitle.ts apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/taskStats.git.test.ts apps/desktop/src/workspace/__tests__/taskAhead.git.test.ts apps/desktop/src/workspace/__tests__/taskSubtitle.test.ts apps/desktop/map/domains.mjs` — `feat(workspace): a task's ahead count against the ref Integration merges`

### Task 9: `useTaskStats` — triggers and the selected task's ahead

**Files:**
- Create: `apps/desktop/src/workspace/useTaskStats.ts`
- Test: `apps/desktop/src/workspace/__tests__/useTaskStats.test.ts`
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces — Consumes:** `createTaskStats`, `statTargets`, the constants (Task 7); `readAhead` (Task 8); `TREE_OUTPUT_DEBOUNCE_MS` (`workspace/treePaneRefresh.ts:18`); defaults `taskChanges`, `gitAheadBehind`.
**Produces:**
```ts
export function useTaskStats(opts: {
  groups: Readonly<Ref<readonly TaskGroup[]>>;
  selectedPath: Readonly<Ref<string | null>>;
  load?: (path: string) => Promise<TaskChanges>;
  standing?: (cwd: string, ref: string) => Promise<RefStanding>;
}): {
  stats: Readonly<ShallowRef<ReadonlyMap<string, TaskStat>>>;
  /** The selected task's ahead count; null while unknown, and at once when the selection changes. */
  ahead: Readonly<Ref<number | null>>;
  onOutput(scope: string): void;   // debounced per scope, then a targeted request for it
  onRefs(): void;                  // targeted request for the selected task, ahead read again
  onFocus(): void;                 // ahead read again (the listing refresh focus causes sweeps)
  accept(path: string, c: TaskChanges): void;
  stop(): void;
};
```
Behaviour: `watch(groups, immediate)` → `retain(statTargets)` then sweep (`{ minAgeMs: STATS_SWEEP_MIN_AGE_MS, trailing: false }`); targeted = `{ minAgeMs: STATS_TASK_MIN_AGE_MS, trailing: true }`; ahead re-read on `[selectedPath, stats target of the selected path]` change, `onRefs`, `onFocus`, with a sequence guard (an answer for a previous selection is dropped).

- [ ] **Step 1: Write the failing tests** (fakes, fake timers, `effectScope` to dispose):
  - `groups change sweeps listed tasks, errored ones left out`.
  - `output bursts in one task coalesce into one read after 1500 ms` (10 `onOutput("/a")` within 1 s → one targeted read of `/a` at +1 500 ms after the last; `/b` untouched).
  - `another task's ahead is never shown under the selected one` (ahead 3 for `/a`; select `/b` → `ahead.value` null synchronously; `/a`'s late second answer does not land).
  - `ahead is read again on refs and on focus`.
  - `no target: ahead null and standing not called`.
  - `stop clears the debounce timers and drops late answers`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/useTaskStats.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/useTaskStats.ts apps/desktop/src/workspace/__tests__/useTaskStats.test.ts apps/desktop/map/domains.mjs` — `feat(workspace): task stats follow the sidebar's refreshes`

### Task 10: Wire it — +/− on rows, ahead in the header, Files mode's reads shared

**Files:**
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue` (create `useTaskStats({ groups, selectedPath })`; `taskStats.onRefs()` in the watcher callback at line 862; `taskStats.onOutput(scope)` first in the mutation handler at line 900; `taskStats.onFocus()` in `onWindowFocus` at line 911; `taskStats.stop()` in `onBeforeUnmount`; `:stats="taskStats.stats.value"` on `TaskSidebar`; `ahead: taskStats.ahead.value` and `aheadLabel` in `selectedSubtitle` at line 442; `@changes="(c: TaskChanges) => taskStats.accept(path, c)"` on `FilesMode` at line 1802)
- Modify: `apps/desktop/src/workspace/FilesMode.vue` (emit `changes: [changes: TaskChanges]` from a `watch(changes, …)` on the `useTaskChanges` result at line 64, non-null values only)
- Modify: `apps/desktop/src/workspace/TaskSidebar.vue` (prop `stats?: ReadonlyMap<string, TaskStat>`, passes `:stat="stats?.get(task.path) ?? null"`), `apps/desktop/src/workspace/TaskRow.vue` (prop `stat?: TaskStat | null`; `.ws-row__stat` with `.ws-row__add` `+{n}` and `.ws-row__del` `−{n}` (U+2212), each only when above 0, `formatStatCount(n, locale)` with `useI18n().locale`, `aria-hidden`; the spoken text gains `tw("row.diffStat", additions, deletions)` after the label when shown)
- Modify: `apps/desktop/src/locales/workspace/*.ts` (`row.diffStat`)
- Modify: tests that mount `WorkspaceBody` without a backend (`WorkspaceShell.test.ts`, `WorkspaceArchive.test.ts`, `WorkspaceFilesMode.test.ts`, `WorkspaceIntegrationMode.test.ts`, `WorkspaceNewTask.test.ts`, `WorkspacePrPane.test.ts`, `WorkspacePrSend.test.ts`, `WorkspaceTreePane.test.ts`, `WorkspaceShellBoundary.test.ts`): only if a run shows unmocked `task_changes` / `git_ahead_behind` calls failing them, add `vi.mock("../../utils/backend-task-changes", …)` / `backend-integration` built from a shared helper added to `workspaceShellMocks.ts` (an empty `TaskChanges` with `target: null`)
- Test: `apps/desktop/src/workspace/__tests__/TaskRowStat.test.ts`, `apps/desktop/src/workspace/__tests__/WorkspaceTaskStats.test.ts`

**Interfaces — Consumes:** Tasks 5, 7, 9. **Produces:** `FilesMode` event `changes`; `TaskSidebar` prop `stats`; `TaskRow` prop `stat`.

- [ ] **Step 1: Write the failing tests**
  - `TaskRowStat.test.ts` (jsdom): `shows +12 and −3` (`.ws-row__add` `"+12"`, `.ws-row__del` `"−3"`); `nothing when unknown, truncated or 0/0`; `compact above 999, a zero part left out` (`{ additions: 1234, deletions: 0 }` → `.ws-row__add` `"+1.2K"`, no `.ws-row__del`); `the spoken text says the counts` (`.ws-row__sr` contains `tw("row.diffStat", 12, 3)`).
  - `WorkspaceTaskStats.test.ts` (the shell harness, `backend-task-changes` and `backend-integration` mocked to fixed answers): `a listed task shows its +/− once listed` (row of `/repo/wt` shows `+5` `−1`); `the selected task's header subtitle says how many commits ahead` (`.ws-centre__subtitle` contains `"3 commits ahead"`); `Files mode's read is reused` (open Files mode on the task: `taskChanges` called once for that path in the first 15 s, not twice); `an errored task is never read` (a group whose main task has `error` → no `taskChanges` call for it).
- [ ] **Step 2: Run, expect FAIL** — `pnpm vitest run src/workspace/__tests__/TaskRowStat.test.ts src/workspace/__tests__/WorkspaceTaskStats.test.ts`.
- [ ] **Step 3: Implement**; `row.diffStat`: en `"{0} lines added, {1} removed"`, fr `"{0} lignes ajoutées, {1} supprimées"`, es `"{0} líneas añadidas, {1} eliminadas"`, pt-BR `"{0} linhas adicionadas, {1} removidas"`, zh-CN `"新增 {0} 行，删除 {1} 行"`. `.ws-row__add { color: var(--ws-add) }`, `.ws-row__del { color: var(--ws-del) }`, both `font-variant-numeric: tabular-nums; font-size: var(--font-size-sm)`, the wrapper `flex: none; display: inline-flex; gap: 4px`.
- [ ] **Step 4: Run** the new tests and `pnpm vitest run src/workspace`, `pnpm exec vue-tsc --noEmit`. Expected: green.
- [ ] **Step 5: Commit** — `git add apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/FilesMode.vue apps/desktop/src/workspace/TaskSidebar.vue apps/desktop/src/workspace/TaskRow.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__` — `feat(workspace): each task's +/− on its row, the ahead count in the header`

### Task 11: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify: `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over), `ROADMAP.md` (slices 1–3 of Task 0's block marked done with date, decisions "maintainer" vs "my call", bundle figures, manual QA owed), `CHANGELOG.md` (`[Unreleased]`, under the workspace preview entry)

- [ ] **Step 1:** `pnpm exec vue-tsc --noEmit` → no error (proves the five dictionaries). `pnpm vitest run` (whole desktop suite) → all pass.
- [ ] **Step 2:** `pnpm build && node perf/bundle-check.mjs` → main ≤ 1024 KB (unchanged); total: if above 5307, set `total_max_kb` to the measured figure with a `2026-12-1x (v4 visual language, slices 1–3)` history line, and report both figures. Main CSS: `dist/assets/index-*.css` byte size equals the Task 1 baseline, and `grep -l -- '--ws-ground' dist/assets/*.css` lists no `index-*.css`.
- [ ] **Step 3: `dev:web` QA**, `pnpm dev:web` outside the sandbox, the workspace preview on, `devlint/gitwant-git-tests` and a second repository open (seeded through `localStorage` `gitwand-open-tabs`), at least one linked worktree with committed and uncommitted changes, one Claude Code session. In **dark** then **light** (theme toggle), side by side with `session-c-v3.html` / `session-v3-light-5.html`:
  - ground, centre panel 14 px radius with 10 px gaps, sidebar on the ground; light panel shadow visible;
  - bell right of the logo with its badge (waiting colour, 5 px radius); Activity panel opens and closes as before; Requests row appears only with a pending request;
  - avatars stable across a reload; trunks; nodes: blocked (orange filled + halo pulsing), your turn (violet filled), working (blue filled + halo), idle (hollow), merged hint (green hollow); with macOS "Reduce motion" on, no pulse;
  - rows: 10 px radius, hover tint, selected row as in the mockup, line 2 muted; at sidebar widths 200 and 260 px a long task name ellipsises while `+N −N`, agent icons, live count and marks stay whole;
  - archives: dashed trunk, Restore / Forget appear on hover and on keyboard focus;
  - "New task" gradient button opens the new-task dialog on the selected repository; footer tiles work and have tooltips;
  - +/− equals Files mode's "Compared to …" totals for the same task; the header subtitle shows "N commits ahead" equal to Integration mode's "ahead" figure; a repository without a target shows no ahead part;
  - throttle: `performance.setResourceTimingBufferSize(2000)`, then count `/api/task-changes` entries over 60 s with an agent writing in one task and three window focus changes: at most one read per task per 15 s plus one per 5 s for the writing task;
  - embedded v3 pieces (terminal, Files mode editor, Integration) still readable in both themes after the remap; any accent-coloured text there noted (Open decision 3);
  - contrast spot-checks with the devtools picker on line 2, +/− and the bell icon in light.
  Screenshots of each theme kept for the report.
- [ ] **Step 4:** Update `ROADMAP.md` (slices 1–3 done, figures, QA owed: Tauri packaged macOS, Windows, Linux) and `CHANGELOG.md`; commit — `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs` — `docs(v4): visual language, shell, sidebar and per-task git reads`

## Open decisions (for the maintainer)

1. **Contrast corrections to the spec's table** (all forced by the spec's own 4.5:1 / 3:1 rule; the test pins the corrected values): light muted `#7a7794` → `#6b6790`; light waiting text `#b45309` → `#92400e` (on the ground); hover accent `#8b5cf6` → `#6d28d9` in both themes (white on `#8b5cf6` is 4.23:1); hollow idle ring dark `#3a3a4c` → `#6e6e88`, light `#c9c5da` → `#86829f`; light node rings for waiting `#b45309` and merged `#15803d` (the fills stay `#f59e0b` / `#22c55e`); light +/− `#166534` / `#b91c1c`; "New task" gradient `#7c3aed → #5b21b6` instead of the mockup's `#8b5cf6 → #6d28d9`.
2. **Status hues are not remapped** inside the workspace (only surfaces, text, borders, accent, focus): the spec says "the global `--color-*` tokens (and the accent)"; remapping `--color-warning` to the fill `#f59e0b` would break every v3 text drawn in it in light.
3. **Accent as text in embedded v3 components, dark**: `--color-accent` becomes `#7c3aed`, 3.21:1 on the panel as text (v3's `#8b5cf6` was 4.33:1, already short). The workspace's own links use `--ws-link`; embedded components keep `var(--color-accent)` text until their slice. Alternative: remap `--color-accent` to `#8b5cf6` in dark only and keep `#7c3aed` for `--ws-accent`.
4. **Placements (builder's call, fixed here)**: bell alone beside the logo; Requests as a labelled row under the header, only while something waits; Open repository, Waiting first, Settings, Back to classic as icon tiles in the footer under "New task"; "New task" targets the selected task's repository, else the first open one.
5. **What a row's +/− means without a target** (main checkout with no upstream, a detached task): the uncommitted changes, as Files mode lists them, so the row and Files mode agree. `0` lines and `0` commits ahead are left out rather than shown.
6. **Ahead is counted against the ref Integration merges** (`mergePlanFor`: the target's upstream when the target is a local branch that has one), so the header and Integration mode give the same number; it can differ from "ahead of local `main`" when local `main` has unpushed commits.
7. **Row line 2** keeps the branch first (when it differs from the name), then agents, status and waited minutes; the line-1 waiting diamond goes (the node and line 2 say it). The merged-PR block below the row keeps its Archive / Dismiss actions, and line 1 gains the `#N` chip.
