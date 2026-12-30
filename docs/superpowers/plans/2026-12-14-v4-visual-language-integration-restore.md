# v4 Visual Language (Git rails) — Integration Mode and Restore Points Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build slice 6 of the workspace's own visual language. Two surfaces change: Integration mode and the restore points pane.
- **Integration mode** becomes a path of three step cards on a vertical rail:
  - each step has a numbered 28 px dot;
  - the current step's card is warm and holds the step's main action as the one primary button;
  - a done step's dot is green with a check;
  - a step that is not available yet is drawn quieter, with one line saying when it becomes available.
- **The PR's state** is a chip (open green, draft muted, closed red, merged violet) with its "↗" link inside.
- **A right column, "Where the branch stands",** draws the task's lane and the target's lane from the ahead / behind counts the mode already reads. The mockup's guardrails box is **not** built.
- **During a merge in progress,** the residual's frame around `MergeEditor` takes the panel look. `MergeEditor`'s internals are unchanged.
- **The restore points pane** puts its points on a rail like the sidebar's:
  - a "Now" node first, then one node per point ("Before turn 3 · 10:32", "undoes 1 file");
  - "Go back" is a small secondary button shown on hover or focus of its row;
  - the "nothing to undo" summary is dropped.

**Architecture:** Everything lands in lazy chunks. Nothing new is imported by main-chunk code.
- **Workspace-owned components are edited in place.** `workspace/IntegrationMode.vue`, `IntegrationPublish.vue`, `IntegrationMerge.vue`, `IntegrationResidual.vue` and `RestorePane.vue` are mounted only by the workspace:
  - `IntegrationMode` and `RestorePane` through `defineAsyncComponent` (`WorkspaceBody.vue:126`, `:129`);
  - the other three only from `IntegrationMode` (`grep` in Task 0 confirms it).
- **The step layout sheet is kept and scoped.** `workspace/integrationSteps.css` is the unscoped `im__` sheet the three step components import today (`IntegrationMode.vue:43`, `IntegrationPublish.vue:15`, `IntegrationMerge.vue:14`). It is rewritten with every selector under `.ws-root .ws-integration`. `ws-integration` is the class `WorkspaceBody` already puts on each `IntegrationMode` root (`WorkspaceBody.vue:1966`). The sheet stays in IntegrationMode's lazy chunk. It is **not** moved into `WorkspaceBody` (see "Calls").
- **Pure helpers** go in a new `workspace/integrationChrome.ts`:
  - which step is done, current, open or not yet available;
  - the PR chip's tone;
  - the rows of "Where the branch stands".
- **"Where the branch stands"** is a new small component, `workspace/IntegrationStanding.vue`. It takes props only and does no reads.
- **Shared components are not edited:** `components/MergeEditor.vue`, `components/AgentIcon.vue`, and anything under `src/components` or `src/composables`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), pnpm.

**Decisions:** open for the maintainer (see "Open decisions" at the end). Each has a recommendation, and the tasks below already follow it. A different answer changes only the task named in the decision.

**Spec:** `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`. This plan covers build slice 6 and these sections of the spec:
- "Integration mode" and "Restore points";
- "Buttons (four levels)";
- "Data: show only what is known";
- "Calls made after the builder check": `MergeEditor` keeps its internals.

**Reference mockups (local, gitignored):**
- `.superpowers/brainstorm/70355-1797243798/content/files-integration-v3.html`, the "Intégration" part, for dark. Its classes are `.ibody`, `.steps`, `.stp`, `.rl`, `.dot`, `.line`, `.card`, `.card.cur`, `.chip`, `.aside`, `.box`, `.graph`, `.g`, `.lanes`, `.nd`.
- `components-c.html`, "Points de restauration — sur le rail" (`.trunk`, `.node`, `.node.f`, `.sub`) and "Intégration — un parcours".
- `session-v3-light-5.html`, for the light values reused here: panel, inset, track, secondary button, selected row. The mockups draw neither a light Integration mode nor a light restore pane, so light values they lack are this plan's (marked "plan" in the table).
- Parts of the mockup that are **not** built:
  - the "Garde-fous" (guardrails) box: no data (spec "Integration mode", ROADMAP "Follow-ups of this design pass");
  - "Voir les 43 commits": no such action exists today, and this slice adds no behaviour (decision 4);
  - the `.stats` tiles: no source beyond the counts the step lines already give.

**Previous plans:**
- Slices 1–3: `docs/superpowers/plans/2026-12-14-v4-visual-language-shell-sidebar.md`.
- Slice 4: `docs/superpowers/plans/2026-12-14-v4-visual-language-centre-terminal.md`.
- Slice 5: `docs/superpowers/plans/2026-12-14-v4-visual-language-files-mode.md`, merged in `v4` at ac200536.

What they built and this plan reuses:
- the variables in `workspace/workspaceTheme.css`;
- the button levels `.btn.ws-btn--primary|secondary|link|danger|plain` and `ws-btn--sm` (`workspaceTheme.css:225-291`);
- the field pair `--ws-field-bg` / `--ws-field-border`, the badge pairs `--ws-badge-*`, the count square `--ws-seg-count-bg`, the warm card pair `--ws-perm-bg` / `--ws-perm-border`;
- the inset focus-ring rule (`workspaceTheme.css:303-306`) and its pin (`workspaceEdgeRoom.test.ts`);
- the CSS test helpers in `workspace/__tests__/cssRules.ts`;
- the contrast test's `check4` (fg on a translucent bg composited over a surface) and the scope test;
- the "faded, not removed" reveal of the archived rows' buttons (`ArchivedSection.vue:192-218`), for the restore rows' Go back.

## Global Constraints

- **Branch and commits:**
  - Work on branch `v4-integration-restore`, cut from `v4`: `git worktree add .worktrees/v4-integration-restore -b v4-integration-restore v4`, outside the sandbox.
  - The maintainer gives the go for the `--no-ff` merge back into `v4`.
  - Run `git commit` outside the sandbox. Commit messages use a conventional prefix and carry no attribution lines.
- **Commands, from `apps/desktop`:**
  - `pnpm vitest run <files>`;
  - `pnpm exec vue-tsc --noEmit` (run `pnpm --filter @gitwand/core build` once first);
  - `pnpm build && node perf/bundle-check.mjs`.
- **Main bundle must not grow.**
  - The baseline at ac200536 is `index-*.js` at 1 048 830 bytes and `index-*.css` at 138 017 bytes. Task 0 re-measures both.
  - Nothing this plan touches is in the main chunk. If either file grows, stop and report.
  - `grep -l -- '--ws-' dist/assets/index-*.css` must list nothing.
- **Total budget:** `total_max_kb` is 5326 (`perf/bundle-check.mjs:317`).
  - If the build goes over, raise it to the measured figure, as the standing authorisation allows, and report both figures.
  - Add a dated history line above it (`perf/bundle-check.mjs:312` is the last one): `2026-12-1x (v4 visual language, slice 6) … KB — Integration step cards and rail, "Where the branch stands", the residual frame, the restore rail; all in the lazy IntegrationMode and RestorePane chunks, main JS … B and main CSS … B unchanged.`
- **Workspace CSS lives in these places:**
  - `workspace/workspaceTheme.css` (variables, button levels, edge rings);
  - `workspace/integrationSteps.css` (the Integration layout, steps, cards, chips; every selector starts with `.ws-root .ws-integration`, or its `[data-theme="light"]` form);
  - the scoped styles of `IntegrationPublish.vue`, `IntegrationMerge.vue`, `IntegrationResidual.vue`, `IntegrationStanding.vue` and `RestorePane.vue`.

  Nothing is added to `assets/main.css`.
- **The classic interface is unchanged.**
  - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty at the end.
  - The classic conflict view (`MergeEditor` in the classic merge screen) and the classic Time Machine look the same.
- **Specificity gotchas:**
  - **Scoped rules vs the sheet.** Rules in `integrationSteps.css` become (0,3,0) (`.ws-root .ws-integration .im__line`). A scoped colour or display modifier in a step component is (0,2,0) (`.im__warn[data-v-x]`, `.im__status:empty[data-v-x]` is (0,3,0)) and would lose, or tie and depend on load order. So every modifier that combines with a sheet class moves into the sheet, after the class it modifies, in the same scope: `.im__muted`, `.im__alert`, `.im__fail`, `.im__warn` after `.im__line`, and `.im__status:empty` after `.im__status`. `IntegrationPublish.vue`'s scoped `.im__status:empty` and `.im__warn` (`IntegrationPublish.vue:284-285`) are removed from it.
  - **Button levels vs `btn--*`.** A control that takes a `ws-btn--*` level drops `btn--primary` / `btn--ghost` / `btn--sm`. `btn--disabled` stays where it is used (`IntegrationMerge.vue:166`, the aria-disabled Retry). It keeps its other classes (`im__update`, `ws-restore__go`, …), which tests use.
  - **State rules are listed with their `:hover`.** A selected or current rule that sets a background is written as `X[state], X[state]:hover:not(:disabled)` and placed after the plain `:hover` rule, so a hover never repaints a state (lesson of slice 5).
- **Theme switch:** `<html data-theme="dark|light">` (`composables/useTheme.ts`). Dark values go on `.ws-root`, light overrides on `[data-theme="light"] .ws-root`.
- **No pill radius:**
  - buttons: `--ws-radius-btn` (8 px), small: `--ws-radius-sm` (7 px);
  - step cards and the right column's box: `--ws-radius-panel` (14 px);
  - the residual frame: `--ws-radius-frame` (12 px);
  - chips: 6 px; rows: 8 px.
  - Circles are kept only for non-interactive marks: the 28 px step dots, the 12 px restore nodes and the lane nodes.
- **Reduced motion:** this slice adds no animation and no transition. Tests check the edited style blocks for none.
- **Contrast:** text ≥ 4.5:1, icons and graphics ≥ 3:1, in both themes, enforced by extending `workspaceTheme.contrast.test.ts`. Graphics here are dots, nodes, lanes, focus marks and field borders.
  - Translucent backgrounds are composited over the surface they sit on before measuring.
  - Text in the current step's card is checked on both ends of its gradient: `--ws-perm-bg` and `--ws-inset`.
  - A dimmed step is drawn with muted colours, never with `opacity`: the mockup's `.55` puts muted text under 4.5:1.
  - **Light hover is checked against its surface.** `--ws-hover` over the panel (restore rows) and over the inset (residual rows), and `--ws-btn-secondary-hover` over the warm card, must differ from that surface (slice 5's lesson).
- **Strings:**
  - Every user-visible string goes through `tw()` / `twCount()`, with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`. Those dictionaries are typed `Record<WorkspaceKey, string>`, so `vue-tsc` fails on a missing key.
  - Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code.
  - A key removed from `en.ts` is removed from the four others in the same commit; an extra key fails the excess-property check.
- **App map:**
  - New source files go in `apps/desktop/map/domains.mjs`, in the Integration list (`map/domains.mjs:835-840`).
  - `IntegrationStanding.vue` also gets a `FATES` entry beside `IntegrationResidual.vue` (`map/domains.mjs:1212`).
  - `src/__tests__/appMap.test.ts` must pass.
- **Data: only what the mode already reads.** An unknown part is left out, never a placeholder.
  - **Integration (`useIntegrationState`, `usePrStanding`, `useIntegrationFlow`):**
    - `snapshot.plan.ref`;
    - `snapshot.standing.ahead` / `.behind` against `plan.ref`;
    - `ownTarget`, `repoState`, git status;
    - the push standing (`flow.push`);
    - the PR standing (`loading | unavailable | none | pr` with `state`, `ci`, `merge`);
    - the branch (`props.branch`).
  - **"Where the branch stands":** shown only when `snapshot.plan`, `snapshot.standing`, no `ownTarget`, no other operation and no merge in progress are all true. This is the same condition as today's step-1 standing value (`IntegrationMode.vue:437`), plus `standing` present. Its rows use `branch`, `plan.ref`, `ahead` and `behind`, and nothing else. No merge-base oid is read: the base row is a label.
  - **Step states and availability lines** follow real conditions only (Task 1 table).
  - **Restore (`useRestorePoints`):** sessions, points, compares. The "Now" node stands for the worktree as it is, and is shown only above at least one listed point.
  - **Never shown:** guardrails, "See the N commits", any count the mode does not read.
- **No new behaviour:** no new Tauri command, no new setting, no new shortcut, no new action. Clicks, confirmations, refusals, focus moves (`IntegrationMode.vue:322-363`, the step components' `noteFocus`) and the restore pane's reads are unchanged.
- **Existing hooks kept** (tests and code depend on them):
  - Integration: `.im`, `.im__step` (exactly three), `.im__step-head`, `.im__value`, `.im__status` (tabindex −1), `.im__line`, `.im__update`, `.im__link` with its `aria-label`s, `#im-step1|2|3`, `.ir`, `.ir__file`, `.ir__path`, `.ir__editor`, `select`, `form`;
  - restore: `.ws-restore`, `.ws-restore__head` (padding pinned in `workspaceEdgeRoom.test.ts`), `.ws-restore__point` (one per point, never the "Now" row), `.ws-restore__name`, `.ws-restore__go`, `.ws-restore__done`, `.ws-restore__undo`, `.ws-restore__undo-last`, `.ws-restore__settings`, `.ws-restore__retry`, `.ws-restore__dismiss`, `.ws-restore__error-dismiss`.
- **Tests:** component tests fake the backend wrappers and composables, as `IntegrationMode.test.ts` and `RestorePane.test.ts` do today. No test in this plan reads git.

### Variables added in this slice (in `workspaceTheme.css`; "plan" marks a value the mockups do not give, or a contrast correction)

| Variable | Dark | Light | Source |
|---|---|---|---|
| `--ws-step-dot-bg` (a step not done, not current) | `#22222e` | `#e4e1ef` | mockup `.dot` (`#22222e`); light plan |
| `--ws-step-dot-text` | `#b9b9d0` | `#4a4766` | mockup; light plan |
| `--ws-step-cur-dot-bg` | `#f59e0b` | `#b45309` | mockup; light plan (`#f59e0b` is 2.15:1 on the light panel) |
| `--ws-step-cur-dot-text` | `#1a1000` | `#ffffff` | mockup; light plan |
| `--ws-step-done-dot-bg` | `#22c55e` | `#15803d` | spec "green dot"; light plan (`#22c55e` fails 3:1 on white) |
| `--ws-step-done-dot-text` (the check) | `#0c0c12` | `#ffffff` | plan |
| `--ws-step-cur-border` | `#f59e0b55` | `#fcd9a0` | mockup `.card.cur`; light = `--ws-perm-border` |

The current card's background is `linear-gradient(135deg, var(--ws-perm-bg), var(--ws-inset) 60%)`. This is the mockup's `#1d1710 → #0f0f16`, and its light form is `#fff8eb → #f7f6fb`. No new variable is needed: both stops are existing variables, and text is pinned on each.

Measured while writing this plan (dark / light), and pinned by Task 0:
- step dot number on `--ws-step-dot-bg`: 8.17 / 6.84;
- current dot number: 8.75 / 5.02; the current dot on the panel: 8.53 / 5.02;
- the done check: 8.56 / 5.02; the done dot on the panel: 8.04 / 5.02;
- chips: open 9.21 / 4.57, closed 9.18 / 5.89, merged 8.38 / 5.98, draft 8.42 / 6.84 (dark over the inset; light opaque). Over the warm card's start: open 8.43, closed 8.41, merged 7.65, draft 7.67 (dark);
- muted text on the warm card: 5.31 / 5.01; link on it: 9.62 / 6.73; field border on it: 3.59 / 3.48;
- restore nodes on the panel: accent ring 3.21 / 5.70; "Now" (`--ws-you`) 6.73 / 5.70; session start (`--ws-idle`) 3.71 / 3.68;
- lanes on the inset: task (`--ws-accent`) 3.35 / 5.30, target (`--ws-text-muted`) 5.7 / 4.9, base (`--ws-idle`) 3.86 / 3.42;
- muted text on a hovered row over the panel: 5.12 / 4.93.

## Review Focus

1. **Classic interface and `MergeEditor` unchanged.**
   - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
   - Every rule of `integrationSteps.css` is under `.ws-root .ws-integration`.
   - Tests: Task 2 `every integrationSteps.css rule is under .ws-root .ws-integration` and `only the three step components import integrationSteps.css`; Task 8 Step 2.
   - QA: the classic conflict screen and the classic Time Machine in both themes.
2. **Step states are true, and only one primary per surface.**
   - `stepStates` is pure and covered by a table test of every combination the mode can be in.
   - Exactly one `.ws-btn--primary` is in the Integration root for each state of the table, or none when nothing is current.
   - Tests: Task 1 `stepStates` table; Task 3 `one primary at most, in the current card`.
3. **Focus moves and refusals unchanged after the markup change.**
   - Steps gain a rail and a card wrapper. `.im__status` and the merge heading keep their tabindex, and the focus watchers find them.
   - Tests: the existing `IntegrationMode.test.ts`, `IntegrationPublish.test.ts` and `IntegrationMerge.test.ts` focus cases pass unchanged.
4. **The scoped-vs-sheet specificity move.** The warning, alert, muted and fail colours, and the empty status box, still apply after the sheet goes to (0,3,0).
   - Tests: Task 2 `colour modifiers follow .im__line in the sheet`; Task 3 `the mismatch warning keeps its colour class`.
5. **Nothing faked.**
   - No guardrails, no "See the N commits".
   - No "Where the branch stands" without a standing, during a merge, on an own target or during another operation.
   - No "Now" without a point.
   - No "nothing to undo" line.
   - Tests: Task 5 `not shown without a standing / during a merge / own target / other operation`; Task 7 `Now only above points`, `no nothing-to-undo line`; Task 3 `no guardrails box`.
6. **Restore rows: Go back stays reachable.** It is faded, never removed: in the tab order, shown on `:focus-within`, always shown without hover.
   - Tests: Task 7 `Go back is faded, not removed`; the existing `RestorePane.test.ts` cases.
7. **Light contrast and hover feedback** of the dots, chips, warm card, restore nodes and rows. → Task 0 `slice 6 pairs meet their minimum, both themes` and `slice 6 hovers show on their surface`.

---

### Task 0: Baselines and the slice's variables

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`. The dark variables go after the slice 5 group, before line 110; the light ones before line 194.
- Test: `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts` (extend)

**Interfaces — Produces:** the variables of the table above (names exact).

- [ ] **Step 0: Baselines and the importers.**
  - In the new worktree, run `pnpm install`, `pnpm --filter @gitwand/core build`, then `cd apps/desktop && pnpm build && node perf/bundle-check.mjs`.
  - Note the byte size of the main `dist/assets/index-*.js` and of `dist/assets/index-*.css`. Expected: 1 048 830 and 138 017 bytes. If they differ, use the measured figures from here on.
  - Note the total and the size of the chunks that hold `IntegrationMode` and `RestorePane`.
  - Confirm that only the workspace mounts the five components: `grep -rn "IntegrationMode\|IntegrationPublish\|IntegrationMerge\|IntegrationResidual\|RestorePane\|integrationSteps" src --include=*.vue --include=*.ts | grep -v __tests__` lists only `src/workspace/` files.
- [ ] **Step 1: Write the failing tests.**
  ```ts
  const SLICE6: Array<[fg: string, bg: string, min: number, under?: string]> = [
    // Step dots on the panel (the rail sits on the Integration root, a panel).
    ["--ws-step-dot-text", "--ws-step-dot-bg", TEXT],
    ["--ws-step-cur-dot-text", "--ws-step-cur-dot-bg", TEXT],
    ["--ws-step-done-dot-text", "--ws-step-done-dot-bg", TEXT],
    ["--ws-step-cur-dot-bg", "--ws-panel", GRAPHIC], ["--ws-step-done-dot-bg", "--ws-panel", GRAPHIC],
    // Text in a card: the inset (every card) and the warm start of the current card.
    ...(["--ws-text", "--ws-text-secondary", "--ws-text-muted", "--ws-link", "--ws-danger-text", "--ws-pr-text", "--ws-waiting-text"] as const)
      .flatMap((fg) => [[fg, "--ws-inset", TEXT], [fg, "--ws-perm-bg", TEXT]] as Array<[string, string, number]>),
    // PR chips, on both card grounds.
    ...(["--ws-inset", "--ws-perm-bg"] as const).flatMap((g) => [
      ["--ws-pr-text", "--ws-pr-chip-bg", TEXT, g], ["--ws-danger-text", "--ws-danger-bg", TEXT, g],
      ["--ws-badge-r-text", "--ws-badge-r-bg", TEXT, g], ["--ws-text-secondary", "--ws-seg-count-bg", TEXT, g],
    ] as Array<[string, string, number, string]>),
    // Buttons and fields in the warm card.
    ["--ws-btn-secondary-text", "--ws-btn-secondary-hover", TEXT, "--ws-perm-bg"],
    ["--ws-field-border", "--ws-perm-bg", GRAPHIC], ["--ws-accent", "--ws-perm-bg", GRAPHIC],
    // Lanes on the right column's inset.
    ["--ws-accent", "--ws-inset", GRAPHIC], ["--ws-text-muted", "--ws-inset", GRAPHIC], ["--ws-idle", "--ws-inset", GRAPHIC],
    // Restore rail on the pane (a panel), and its rows hovered.
    ["--ws-accent", "--ws-panel", GRAPHIC], ["--ws-you", "--ws-panel", GRAPHIC], ["--ws-idle", "--ws-panel", GRAPHIC],
    ["--ws-text", "--ws-hover", TEXT, "--ws-panel"], ["--ws-text-muted", "--ws-hover", TEXT, "--ws-panel"],
    ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT, "--ws-panel"],
    // Residual list on the inset: the current file and its focus.
    ["--ws-text", "--ws-sel-bg", TEXT], ["--ws-accent", "--ws-sel-bg", GRAPHIC],
  ];
  const SLICE6_NAMES = ["step-dot-bg", "step-dot-text", "step-cur-dot-bg", "step-cur-dot-text",
    "step-done-dot-bg", "step-done-dot-text", "step-cur-border"].map((n) => `--ws-${n}`);
  ```
  - New tests:
    - `slice 6 pairs meet their minimum, both themes` (`it.each` over theme × `SLICE6`, through `check4`, same message format as slice 5);
    - `every variable of the slice 6 table is declared in the dark block` and `… in the light block`;
    - **`slice 6 hovers show on their surface, both themes`**: `over(--ws-hover, --ws-panel) !== --ws-panel`, `over(--ws-hover, --ws-inset) !== --ws-inset`, and `over(--ws-btn-secondary-hover, --ws-perm-bg) !== --ws-perm-bg`, the last because the light hover is opaque.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts` (variables missing).
- [ ] **Step 3: Implement.** Use the table's values exactly, under a `/* Slice 6: Integration mode, restore points. */` comment in each block.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`
  - Message: `feat(workspace): variables for Integration steps (dots, current card border)`

### Task 1: `integrationChrome.ts` — step states, chip tone, standing rows

**Files:**
- Create: `apps/desktop/src/workspace/integrationChrome.ts`
- Modify: `apps/desktop/map/domains.mjs` (add `workspace/integrationChrome.ts` after `workspace/integrationSteps.css`, line 840)
- Test: `apps/desktop/src/workspace/__tests__/integrationChrome.test.ts` (new)

**Interfaces — Consumes:** `PushStanding` (`pushStanding.ts:6`), `PrStanding` (`usePrStanding.ts:71`), `RefStanding` (`utils/backend-integration.ts:6`).

**Produces:**
```ts
/** What step 1 can say from the snapshot (computed by IntegrationMode). */
export type Step1Fact = "unknown" | "blocked" | "merging" | "behind" | "up-to-date";
/** done: green check; current: warm card, its action primary; open: plain card; later: not available yet. */
export type StepState = "done" | "current" | "open" | "later";

export function stepStates(f: { step1: Step1Fact; push: PushStanding | null; pr: PrStanding }): [StepState, StepState, StepState];

/** Why step 3 is not available yet, as a key; null when it is (or when its body already says why). */
export function step3LaterKey(pr: PrStanding): "integration.step3Later" | "integration.noPrInfo" | null;

/** The chip's colour family for the branch's PR. */
export function prChipTone(state: "open" | "draft" | "closed" | "merged"): "open" | "draft" | "closed" | "merged";

/** The rows of "Where the branch stands"; null when the standing is not known. */
export function standingRows(s: { branch: string; ref: string; standing: Pick<RefStanding, "ahead" | "behind"> | null }):
  | null
  | { kind: "same"; ref: string }
  | { kind: "lanes"; task: { name: string; ahead: number }; target: { name: string; behind: number } };
```
`prChipTone` maps one to one today. It exists so the template never branches on a raw state and the tone stays testable if a forge state is added.

**The rules of `stepStates`** (the table test pins each row):

| Step | todo when | done when | later when | otherwise |
|---|---|---|---|---|
| 1 | `merging` or `behind` | `up-to-date` | never | `unknown`, `blocked` → open |
| 2 | push read and PR read, not done | push `up-to-date` and (PR `open` or `merged`, or PR `unavailable`) | never | push null or PR `loading` → open |
| 3 | PR `open`, or PR `merged` (Archive is left) | never | PR `none`, `closed`, `draft`, `unavailable` | PR `loading` → open |

Then:
- PR `merged`: step 3 is `current`, and every other `todo` becomes `open`. An update or a push after a merge is not the task's next step.
- Otherwise the first `todo` in order is `current`, and every later `todo` is `open`.
- A step is never `done` because of something the mode did not read.

**`step3LaterKey`:**
- `none` and `closed` give `integration.step3Later` ("Available once a pull request is open.");
- `unavailable` gives the existing `integration.noPrInfo`;
- `draft` gives null: the body already shows `integration.draftNoMerge`, the real condition;
- the others give null.

**`standingRows`:** `standing` null gives null; ahead 0 and behind 0 give `same`; otherwise `lanes`.

- [ ] **Step 1: Write the failing tests** (`integrationChrome.test.ts`).
  - **`stepStates` table**, one `it.each` row per case, at least:
    - unknown, push null, PR loading → open / open / open;
    - behind, push ahead, PR none → current / open / later;
    - up-to-date, push ahead, PR none → done / current / later;
    - up-to-date, push up-to-date, PR none → done / current / later (the form is step 2's action);
    - up-to-date, push up-to-date, PR draft → done / current / later;
    - up-to-date, push up-to-date, PR open → done / done / current;
    - behind, push up-to-date, PR open → current / done / open;
    - merging, push ahead, PR open → current / open / open;
    - behind, push up-to-date, PR merged → open / done / current;
    - blocked, push up-to-date, PR unavailable → open / done / later;
    - up-to-date, push behind, PR none → done / current / later;
    - up-to-date, push diverged, PR open → done / current / open.
  - **`never two current`**: over every combination of the 5 step-1 facts × 7 push kinds (null included) × 8 PR standings (loading, unavailable, none, and the 4 states, with one variant of open), at most one `current`.
  - **`step3LaterKey`**: each PR standing gives its key.
  - **`prChipTone`**: each state.
  - **`standingRows`**: null standing → null; 0 / 0 → `same` with the ref; 3 ahead / 43 behind → `lanes` with the names and counts unchanged.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/integrationChrome.test.ts`.
- [ ] **Step 3: Implement.** No Vue import and no string import in this file: it returns keys and facts.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/integrationChrome.ts apps/desktop/src/workspace/__tests__/integrationChrome.test.ts apps/desktop/map/domains.mjs`
  - Message: `feat(workspace): pure step states, PR chip tone and standing rows for Integration mode`

### Task 2: The step rail and cards (`integrationSteps.css`, the three steps' markup)

**Files:**
- Modify:
  - `apps/desktop/src/workspace/integrationSteps.css` (rewritten: every selector under `.ws-root .ws-integration`);
  - `apps/desktop/src/workspace/IntegrationMode.vue`:
    - the template at lines 426–543: wrap the steps in `.im__body > .im__steps`, wrap step 1 in rail + card;
    - compute `step1Fact` and `steps = stepStates(…)`; pass `:step` to the two step components;
  - `apps/desktop/src/workspace/IntegrationPublish.vue`:
    - the template at lines 159–279: rail + card, a `step` prop;
    - remove the scoped `.im__status:empty` and `.im__warn` (lines 284–285), which move to the sheet;
  - `apps/desktop/src/workspace/IntegrationMerge.vue`:
    - the template at lines 91–185: rail + card, a `step` prop;
    - the step 3 "later" line;
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`integration.stepDone`, `integration.step3Later`).
- Test:
  - `apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts` (new cases; the sheet is not added to `SHEETS`, whose "only WorkspaceBody imports" rule does not hold for it);
  - `apps/desktop/src/workspace/__tests__/integrationSteps.test.ts` (new, source rules);
  - more cases in `IntegrationMode.test.ts`, `IntegrationPublish.test.ts` and `IntegrationMerge.test.ts`.

**Interfaces — Consumes:** `stepStates`, `step3LaterKey` (Task 1); `push` from the flow and `standing` (`IntegrationMode.vue:340`, `:312`).

**Produces — `IntegrationMode.vue`:**
```ts
const step1Fact = computed<Step1Fact>(() => {
  const s = snapshot.value;
  if (!s) return "unknown";
  if (merging.value) return !s.target || s.ownTarget ? "blocked" : "merging";
  if (!s.plan || !s.standing || s.ownTarget || otherOp.value) return "blocked";
  return s.standing.behind > 0 ? "behind" : "up-to-date";
});
const steps = computed(() => stepStates({ step1: step1Fact.value, push: push.value, pr: standing.value }));
```

**Each step's markup** (step 1 shown; steps 2 and 3 alike, with their own number, id and `step` prop):
```html
<section class="im__step" :data-state="steps[0]" :aria-current="steps[0] === 'current' ? 'step' : undefined"
         :aria-labelledby="snapshot?.plan ? 'im-step1' : undefined">
  <div class="im__rail" aria-hidden="true">
    <span class="im__dot"><svg v-if="steps[0] === 'done'" …check…/><template v-else>1</template></span>
    <span class="im__rail-line" />          <!-- absent on step 3 -->
  </div>
  <div class="im__card">
    <div class="im__step-head">
      <h2 …>{{ … }}<span v-if="steps[0] === 'done'" class="im__sr">{{ tw("integration.stepDone") }}</span></h2>
      <span class="im__value">…</span>     <!-- unchanged -->
    </div>
    <div class="im__step-body">…unchanged…</div>
  </div>
</section>
```
- The old `.im__num` span goes; the dot replaces it.
- `step` is `defineProps<{ …; step?: StepState }>()` with the default `"open"`, so the standalone component tests keep passing.
- **Step 3 "later":** when `step === "later"` and `step3LaterKey(pr)` is not null, the body gets `<p class="im__line im__muted im__later">{{ tw(key) }}</p>` as its first line. Nothing else in step 3 changes. Its body is empty today for none, closed and unavailable.
- **Step 1 never "later"; step 2 never "later".** Their bodies already say what stands in the way (no target, own target, other operation, push first).

**Values** (`integrationSteps.css`; all selectors prefixed `.ws-root .ws-integration`, written here without the prefix):
- **The root** (the prefix alone, which is the `.im` element): `display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; height: 100%; padding: 4px 24px 24px; gap: 12px; background: transparent; overflow-y: auto`. The centre panel is behind it.
- `.im__head`: `display: flex; justify-content: flex-end; font-size: var(--font-size-xs); color: var(--ws-text-muted)`. `.im__target`: `font-family: var(--font-mono)`.
- `.im__body`: `display: flex; flex-wrap: wrap; align-items: flex-start; gap: 20px; min-width: 0`.
- `.im__steps`: `flex: 1 1 420px; min-width: 0; display: flex; flex-direction: column`.
- **A step:**
  - `.im__step`: `display: flex; gap: 16px; padding: 0; border: none`. The old bottom border goes.
  - `.im__rail`: `display: flex; flex-direction: column; align-items: center; flex: none; width: 28px`.
  - `.im__dot`: `width: 28px; height: 28px; border-radius: 50%; display: flex; align-items: center; justify-content: center; flex: none; font-size: var(--font-size-sm); font-weight: 700; font-variant-numeric: tabular-nums; background: var(--ws-step-dot-bg); color: var(--ws-step-dot-text)`.
  - `.im__rail-line`: `width: 2px; flex: 1; min-height: 16px; background: var(--ws-trunk)`.
- **Dot states:**
  - `.im__step[data-state="current"] .im__dot`: `background: var(--ws-step-cur-dot-bg); color: var(--ws-step-cur-dot-text)`;
  - `[data-state="done"] .im__dot`: `background: var(--ws-step-done-dot-bg); color: var(--ws-step-done-dot-text)`. The check is a 14 px stroke svg in `currentColor`, stroke 2.5.
- **The card:**
  - `.im__card`: `flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; padding: 16px 18px; background: var(--ws-inset); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-panel)`;
  - `[data-state="current"] .im__card`: `background: linear-gradient(135deg, var(--ws-perm-bg), var(--ws-inset) 60%); border-color: var(--ws-step-cur-border)`;
  - `[data-state="later"] .im__card`: `background: transparent; border-style: dashed`. `[data-state="later"] .im__title`: `color: var(--ws-text-muted)`. No `opacity`.
- **Heads and lines:**
  - `.im__step-head`: `display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap`;
  - `.im__title`: `margin: 0; font-size: var(--font-size-md); font-weight: 600; color: var(--ws-text)`;
  - `.im__value`: `margin-left: auto; display: inline-flex; align-items: center; gap: 6px; font-size: var(--font-size-sm); color: var(--ws-text-muted)`;
  - `.im__step-body`: `display: flex; flex-direction: column; gap: 8px; min-height: 0; padding-left: 0`. The old indent under the number goes: the rail carries it.
  - `.im__line`: `margin: 0; font-size: var(--font-size-sm); line-height: 1.5; color: var(--ws-text); display: flex; align-items: center; gap: 8px; flex-wrap: wrap`.
- **Modifiers, in this order after `.im__line`:**
  - `.im__muted` (`margin: 0; font-size: var(--font-size-sm); color: var(--ws-text-muted)`);
  - `.im__alert` (`var(--ws-danger-text)`);
  - `.im__fail` (`var(--ws-danger-text)`);
  - `.im__warn` (`var(--ws-waiting-text)`).
- **Status box and focus:**
  - `.im__subhead`: `font-weight: 600`;
  - `.im__status`: `display: flex; flex-direction: column; gap: 8px`; then `.im__status:empty`: `display: none`;
  - `.im__subhead:focus-visible, .im__status:focus-visible`: `outline: 2px solid var(--ws-accent); outline-offset: 2px`.
- **Links:**
  - `.im__link`: `padding: 0 4px; background: transparent; color: var(--ws-link); border-radius: var(--ws-radius-sm)`;
  - `.im__link:focus-visible`: `outline: 2px solid var(--ws-accent); outline-offset: 1px`.
- `.im__sr`: the visually hidden pattern (`position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap`).
- No `--color-` token, no `transition`, no `animation`.

**Strings:**

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `integration.stepDone` | `" (done)"` | `" (terminé)"` | `" (hecho)"` | `" (concluído)"` | `"（已完成）"` |
| `integration.step3Later` | `"Available once a pull request is open."` | `"Disponible une fois une pull request ouverte."` | `"Disponible cuando haya una pull request abierta."` | `"Disponível quando houver um pull request aberto."` | `"打开拉取请求后可用。"` |

- [ ] **Step 1: Write the failing tests.**
  - `workspaceTheme.scope.test.ts`:
    - **`every integrationSteps.css rule is under .ws-root .ws-integration`** (regex `^(\[data-theme="light"\] )?\.ws-root \.ws-integration(?![\w-])`);
    - **`the integration scope check rejects look-alike class names`** (`.ws-root .ws-integrationx`, `.ws-root .x .ws-integration`, `.im__line` fail);
    - **`only the three step components import integrationSteps.css`** (the walker of `only WorkspaceBody.vue imports`, expecting `IntegrationMerge.vue`, `IntegrationMode.vue`, `IntegrationPublish.vue`);
    - **`no pill radius in integrationSteps.css`**.
  - `integrationSteps.test.ts` (source rules through `ruleBodies`, prefix included):
    - `the current card is warm, the later card is dashed with no opacity`;
    - `dots: 28 px circles, current and done colours`;
    - **`colour modifiers follow .im__line in the sheet`** (index of `.im__muted`, `.im__alert`, `.im__fail`, `.im__warn` rules > index of `.im__line`; `.im__status:empty` after `.im__status`);
    - `no --color- token, no transition or animation`.
  - `IntegrationPublish.test.ts`: **`no scoped .im__warn or .im__status rule is left`** (read the `<style scoped>` block).
  - `IntegrationMode.test.ts`:
    - **`each step has a rail dot and a card`**: three `.im__step > .im__rail .im__dot` and three `.im__card`;
    - **`step states follow the snapshot and the PR`**: behind 3, PR none: step 1 `data-state="current"` with `aria-current="step"`, step 3 `later` with `tw("integration.step3Later")`; then up to date, push up to date, PR open: step 1 `done` with the check svg, and its heading's text ends with `tw("integration.stepDone")`;
    - **`no step 3 later line on a draft`**: the draft line alone.
  - The existing `no step grows to the pane's height` case keeps its three `.im__step`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts src/workspace/__tests__/integrationSteps.test.ts src/workspace/__tests__/IntegrationMode.test.ts src/workspace/__tests__/IntegrationPublish.test.ts src/workspace/__tests__/IntegrationMerge.test.ts`.
- [ ] **Step 3: Implement.** Add the strings.
- [ ] **Step 4: Run, expect PASS.** Run the five files whole: every focus, refusal, residual and send case passes unchanged. Then run `pnpm vitest run src/workspace/__tests__/WorkspaceIntegrationMode.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/integrationSteps.css apps/desktop/src/workspace/IntegrationMode.vue apps/desktop/src/workspace/IntegrationPublish.vue apps/desktop/src/workspace/IntegrationMerge.vue apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): Integration steps as cards on a rail, with current, done and later states`

### Task 3: Buttons, chips and fields in the steps

**Files:**
- Modify:
  - `apps/desktop/src/workspace/IntegrationMode.vue` (step 1's buttons, lines 478–497);
  - `apps/desktop/src/workspace/IntegrationPublish.vue` (buttons, the PR line at lines 204–214, scoped `.im__form` / `.im__input` / `.im__label` / `.im__check` / `.im__base`);
  - `apps/desktop/src/workspace/IntegrationMerge.vue` (buttons, CI value colours, scoped `.im__select`);
  - `apps/desktop/src/workspace/integrationSteps.css` (chips).
- Test: more cases in `IntegrationMode.test.ts`, `IntegrationPublish.test.ts` and `IntegrationMerge.test.ts`.

**Levels.** "Lead" means the step's `step` prop (or `steps[i]` for step 1) is `current`. Each control drops `btn--primary|ghost|sm` and keeps its other classes.

| Control | Class |
|---|---|
| Update (`.im__update`) | lead ? `btn ws-btn--primary ws-btn--sm` : `btn ws-btn--secondary ws-btn--sm` |
| Update anyway, Push anyway, Merge anyway | `btn ws-btn--secondary ws-btn--sm` |
| Open Files (both places) | `btn ws-btn--link ws-btn--sm` |
| Push | lead ? primary : secondary, both `ws-btn--sm` |
| Ready for review | lead ? primary : secondary, both `ws-btn--sm` |
| Open the pull request (submit) | lead ? primary : secondary, both `ws-btn--sm` |
| Generate | `btn ws-btn--secondary ws-btn--sm` |
| Ask the agent to open it (`AskAgentButton`, `IntegrationPublish.vue:96`) | `btn ws-btn--secondary ws-btn--sm` |
| Send to agent (CI failing) | `btn ws-btn--secondary ws-btn--sm` |
| Retry (CI unreadable) | `btn ws-btn--secondary ws-btn--sm`, keeps `btn--disabled` while retrying |
| Merge | lead ? primary : secondary, both `ws-btn--sm` |
| Archive the task | lead ? primary : secondary, both `ws-btn--sm` (lead when merged, Task 1) |
| ↗ links (`.im__link`) | unchanged class; link colour from Task 2 |

- With the Task 1 rules, at most one primary shows, inside the current card. This holds because the current step is the only lead and each step shows at most one of its lead actions at a time: Push and the form are exclusive through `formAvailability`; Merge and Archive through the PR state.
- The mockup's "⇣" glyph on Update is not added: no emoji-like icons, and today's label already says it.

**The PR chip** (`IntegrationPublish.vue`, the branch's PR line):
```html
<p v-else class="im__line">
  <span class="im__chip" :data-tone="prChipTone(pr.state)">{{ prLine }}<button type="button" class="im__link im__chip-link"
    :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.url)">↗</button></span>
  <button v-if="pr.state === 'draft'" …Ready for review… />
</p>
```
- The `↗` keeps its `aria-label`, so `IntegrationPublish.test.ts:230` still finds it.
- `pr.previous` stays a sentence with its `↗`: it describes a former PR, not the branch's state.

Chip values (sheet):
- `.im__chip`: `display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px; font-size: var(--font-size-xs); font-weight: 600`;
- tones:
  - `[data-tone="open"]`: `background: var(--ws-pr-chip-bg); color: var(--ws-pr-text)`;
  - `draft`: `var(--ws-seg-count-bg)` / `var(--ws-text-secondary)`;
  - `closed`: `var(--ws-danger-bg)` / `var(--ws-danger-text)`;
  - `merged`: `var(--ws-badge-r-bg)` / `var(--ws-badge-r-text)` (decision 2);
- `.im__chip .im__chip-link`: `padding: 0 2px; color: inherit`.

**CI value (step 3 head):** `.im__fail` stays the failing colour (danger text). Passing gets no colour of its own: the words carry it, and the head stays calm.

**Fields** (scoped, edited in place):
- `.im__input`, `.im__select`: `padding: 6px 10px; color: var(--ws-text); background: var(--ws-field-bg); border: 1px solid var(--ws-field-border); border-radius: var(--ws-radius-sm)`. `:focus-visible` keeps a 2 px `var(--ws-accent)` outline at offset 0.
- `.im__label`, `.im__base`: `color: var(--ws-text-muted)`.
- `.im__check input`: `accent-color: var(--ws-accent)`.
- No `--color-` token remains in the scoped blocks.

- [ ] **Step 1: Write the failing tests.**
  - `IntegrationMode.test.ts`:
    - **`one primary at most, in the current card`**: for four set-ups (behind with PR none; up to date with push ahead; PR open; PR merged), count `.ws-btn--primary` in the root (≤ 1), and when there is one, `closest(".im__step")` has `data-state="current"`;
    - **`Update is secondary when step 1 is not current`**: up to date, `fetchRemote` set, PR open: `.im__update` has `ws-btn--secondary`, is enabled, and the click still runs the update (the existing fake records it);
    - **`no guardrails box`**: no element whose text contains "Guardrails" / "Garde-fous", and no `.im__guard`.
  - `IntegrationPublish.test.ts`:
    - **`the PR is a chip with its link inside`**: open → `.im__chip[data-tone="open"]` containing `prLine` and the `↗` button with its `aria-label`; draft, closed and merged give their tones;
    - **`Push is primary only as the lead`**: `step: "current"` → `ws-btn--primary`; `step: "open"` → `ws-btn--secondary`;
    - **`the mismatch warning keeps its colour class`**: `.im__warn` present (the sheet colours it).
  - `IntegrationMerge.test.ts`:
    - **`Merge and Archive follow the lead`**;
    - **`Retry keeps btn--disabled while reading`**;
    - source rule: `.im__select` uses `var(--ws-field-bg)` and `var(--ws-field-border)`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/IntegrationMode.test.ts src/workspace/__tests__/IntegrationPublish.test.ts src/workspace/__tests__/IntegrationMerge.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/integrationSteps.test.ts src/workspace/__tests__/WorkspaceIntegrationMode.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/IntegrationMode.vue apps/desktop/src/workspace/IntegrationPublish.vue apps/desktop/src/workspace/IntegrationMerge.vue apps/desktop/src/workspace/integrationSteps.css apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): Integration buttons by level, the PR state as a chip, fields in the new language`

### Task 4: The residual's frame around `MergeEditor`

**Files:**
- Modify: `apps/desktop/src/workspace/IntegrationResidual.vue` (buttons at lines 126–133; scoped styles at lines 139–157)
- Test: more cases in `apps/desktop/src/workspace/__tests__/IntegrationResidual.test.ts`

**Values** (scoped):
- `.ir__body`: keep `height: clamp(320px, 60vh, 720px)` and `overflow: hidden`; `background: var(--ws-panel); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-frame)`.
- `.ir__list`: `background: var(--ws-inset); border-right: 1px solid var(--ws-line)`.
- `.ir__heading`: `padding: 10px 12px 6px; font-size: var(--font-size-xs); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--ws-text-muted)`.
- `.ir__files`: `padding: 0 6px 6px; display: flex; flex-direction: column; gap: 2px`.
- `.ir__file`: `padding: 6px 10px; border-radius: 8px; color: var(--ws-text-secondary)`.
- `.ir__file:hover:not(:disabled)`: `background: var(--ws-hover)`.
- Then the state, listed with its hover: `.ir__file[aria-current="true"], .ir__file[aria-current="true"]:hover:not(:disabled)`: `background: var(--ws-sel-bg); color: var(--ws-text); box-shadow: inset 0 0 0 1px var(--ws-sel-ring), var(--ws-sel-shadow)`. The old left accent bar (`inset 2px 0 0`) goes: the spec's anti-goals exclude left-border accents.
- `.ir__file:focus-visible`: `outline: 2px solid var(--ws-accent); outline-offset: -2px`, unchanged in shape.
- `.ir__left`, `.ir__empty`, `.ir__hint`: `color: var(--ws-text-muted)`. `.ir__alert`: `var(--ws-danger-text)`.
- `.ir__editor` (the `fieldset` around `MergeEditor`): unchanged. `MergeEditor` draws on the remapped `--color-*` tokens (`workspaceTheme.css:201-219`); its internals are not restyled.
- Buttons: Finish `btn ws-btn--primary ws-btn--sm`; Abort `btn ws-btn--danger ws-btn--sm` (decision 3).
- No `--color-` token, no transition, no animation.

- [ ] **Step 1: Write the failing tests** (`IntegrationResidual.test.ts`).
  - **`Finish is the primary, Abort a small danger`**: classes, and both keep their disabled rules (busy, `!canFinish`).
  - Source rules:
    - **`the current file rule is listed with its hover, after it`** (the combined selector exists; its index is after `.ir__file:hover:not(:disabled)`);
    - `no left accent bar` (no `inset 2px 0 0`);
    - `.ir__body` has `var(--ws-panel)`, `var(--ws-radius-frame)`;
    - no `--color-` token, no pill, no transition or animation.
  - The existing cases (rows, `aria-current`, the legend, busy disables) pass unchanged.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/IntegrationResidual.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/IntegrationMode.test.ts src/components/__tests__ -t MergeEditor`, and check that `git diff --stat -- apps/desktop/src/components` is empty.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/IntegrationResidual.vue apps/desktop/src/workspace/__tests__/IntegrationResidual.test.ts`
  - Message: `feat(workspace): the merge residual in a panel frame, MergeEditor unchanged`

### Task 5: "Where the branch stands"

**Files:**
- Create: `apps/desktop/src/workspace/IntegrationStanding.vue`
- Modify:
  - `apps/desktop/src/workspace/IntegrationMode.vue`: mount it in `.im__body` after `.im__steps`;
  - `apps/desktop/map/domains.mjs`: the file after `workspace/IntegrationResidual.vue` (line 839), and a `FATES` entry after line 1212: `"workspace/IntegrationStanding.vue": { fate: "keep", note: "Integration mode: where the task's branch stands against its target, as two lanes.", reviewed: false }`;
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`.
- Test: `apps/desktop/src/workspace/__tests__/IntegrationStanding.test.ts` (new, jsdom), more cases in `IntegrationMode.test.ts`.

**Interfaces — Consumes:** `standingRows` (Task 1).

**Produces:**
```ts
defineProps<{ branch: string; target: string; ahead: number; behind: number }>();
```
- Mounted by IntegrationMode with `v-if="whereShown"`, where `whereShown = snapshot?.plan && snapshot.standing && !snapshot.ownTarget && !otherOp && !merging`.
- It is passed `:branch="branch" :target="snapshot.plan.ref" :ahead="snapshot.standing.ahead" :behind="snapshot.standing.behind"`.
- The step-1 head's `standingLine` stays (decision 5).

Markup:
```html
<aside class="ist" :aria-labelledby="headingId">
  <h3 :id="headingId" class="ist__title">{{ tw("integration.where.title") }}</h3>
  <p v-if="rows.kind === 'same'" class="ist__same">{{ tw("integration.where.same", target) }}</p>
  <div v-else class="ist__graph">
    <svg class="ist__lanes" width="30" height="78" viewBox="0 0 30 78" aria-hidden="true">
      <path class="ist__lane ist__lane--target" d="M7 0 V78" />
      <path class="ist__lane ist__lane--task" d="M21 0 V39 Q21 52 7 65" />
      <circle class="ist__node ist__node--task" cx="21" cy="13" r="5" />
      <circle class="ist__node ist__node--target" cx="7" cy="39" r="5" />
      <circle class="ist__node ist__node--base" cx="7" cy="65" r="5" />
    </svg>
    <ul class="ist__rows">
      <li><span class="ist__name">{{ branch }}</span> <span class="ist__count">{{ twCount(ahead, "integration.where.aheadOne", "integration.where.aheadOther") }}</span></li>
      <li><span class="ist__name">{{ target }}</span> <span class="ist__count">{{ twCount(behind, "integration.where.behindOne", "integration.where.behindOther") }}</span></li>
      <li class="ist__base">{{ tw("integration.where.base") }}</li>
    </ul>
  </div>
</aside>
```
The drawing is `aria-hidden`; the rows carry everything for a screen reader, in reading order.

Values (scoped):
- `.ist`: `flex: 0 1 260px; min-width: 220px; padding: 14px 16px; background: var(--ws-inset); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-panel)`. It wraps below the steps when the centre is narrow (`.im__body` wraps).
- `.ist__title`: `margin: 0 0 10px; font-size: var(--font-size-xs); font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--ws-text-muted)`.
- `.ist__graph`: `display: flex; gap: 10px`. `.ist__rows`: `list-style: none; margin: 0; padding: 0; display: grid; grid-auto-rows: 26px; align-items: center; font-size: var(--font-size-sm)`.
- `.ist__name`: `font-family: var(--font-mono); color: var(--ws-text-secondary)`. Long names ellipsize (`min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap`), with the full name as `title`.
- `.ist__count`, `.ist__base`, `.ist__same`: `color: var(--ws-text-muted)`.
- Lanes (decision 1): `.ist__lane { fill: none; stroke-width: 2 }`.
  - `--task`: `stroke: var(--ws-accent)`;
  - `--target`: `stroke: var(--ws-text-muted)`.
  - Nodes: `--task` `fill: var(--ws-accent)`; `--target` `fill: var(--ws-text-muted)`; `--base` `fill: var(--ws-inset); stroke: var(--ws-idle); stroke-width: 2` (hollow, as an idle node).

Strings:

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `integration.where.title` | `"Where the branch stands"` | `"Où en est la branche"` | `"Dónde está la rama"` | `"Onde a branch está"` | `"分支现状"` |
| `integration.where.aheadOne` | `"{0} commit since the base"` | `"{0} commit depuis la base"` | `"{0} commit desde la base"` | `"{0} commit desde a base"` | `"自基点以来 {0} 个提交"` |
| `integration.where.aheadOther` | `"{0} commits since the base"` | `"{0} commits depuis la base"` | `"{0} commits desde la base"` | `"{0} commits desde a base"` | `"自基点以来 {0} 个提交"` |
| `integration.where.behindOne` | `"{0} new commit"` | `"{0} nouveau commit"` | `"{0} commit nuevo"` | `"{0} commit novo"` | `"{0} 个新提交"` |
| `integration.where.behindOther` | `"{0} new commits"` | `"{0} nouveaux commits"` | `"{0} commits nuevos"` | `"{0} commits novos"` | `"{0} 个新提交"` |
| `integration.where.base` | `"Merge base"` | `"Base commune"` | `"Base común"` | `"Base comum"` | `"合并基点"` |
| `integration.where.same` | `"Same commit as {0}"` | `"Même commit que {0}"` | `"Mismo commit que {0}"` | `"Mesmo commit que {0}"` | `"与 {0} 为同一提交"` |

- [ ] **Step 1: Write the failing tests.**
  - `IntegrationStanding.test.ts`:
    - **`two lanes with the counts`**: 3 ahead / 43 behind: the rows read the branch with `twCount(3, …ahead…)`, the target with `twCount(43, …behind…)`, then the base label; the svg is `aria-hidden`;
    - **`same commit`**: 0 / 0 gives one line `tw("integration.where.same", "origin/main")` and no svg;
    - **`a long branch name keeps its title`**;
    - source rules: lanes use `var(--ws-accent)`, `var(--ws-text-muted)`, `var(--ws-idle)`; no `--color-` token, no pill, no transition or animation.
  - `IntegrationMode.test.ts`:
    - **`shown with a standing, beside the steps`**: behind 12, ahead 4: `.ist` present inside `.im__body`, after `.im__steps`;
    - **`not shown without a standing / during a merge / own target / other operation`**: four set-ups, no `.ist`. The merge set-up has the residual shown.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/IntegrationStanding.test.ts src/workspace/__tests__/IntegrationMode.test.ts`.
- [ ] **Step 3: Implement.** Add the strings and the app-map entries.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/IntegrationStanding.vue apps/desktop/src/workspace/IntegrationMode.vue apps/desktop/map/domains.mjs apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/IntegrationStanding.test.ts apps/desktop/src/workspace/__tests__/IntegrationMode.test.ts`
  - Message: `feat(workspace): "Where the branch stands", the task and target lanes from the counts Integration reads`

### Task 6: Restore points on a rail

**Files:**
- Modify:
  - `apps/desktop/src/workspace/RestorePane.vue`: template at lines 89–156, scoped styles at lines 158–283;
  - `apps/desktop/src/workspace/restorePoints.ts`: `undoesSummary` (line 68) returns `string | null`, null when nothing would be undone;
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`: add `restore.now`, `restore.nowState`; remove `restore.nothing` (en line 470, the others line 461).
- Test: more cases in `RestorePane.test.ts` and `restorePoints.test.ts`.

**Interfaces — Consumes:** `useRestorePoints` (unchanged), `pointName`, `undoesSummary`, `doneLine`.

**Markup** (only the parts that change):
```html
<section v-for="(s, i) in sessions" :key="s.key" class="ws-restore__session">
  <h3 class="ws-restore__session-head">…unchanged…</h3>
  <ul class="ws-restore__points">
    <li v-if="i === 0" class="ws-restore__now">
      <span class="ws-restore__node ws-restore__node--now" aria-hidden="true" />
      <div class="ws-restore__text"><span class="ws-restore__name">{{ tw("restore.now") }}</span>
        <span class="ws-restore__summary">{{ tw("restore.nowState") }}</span></div>
    </li>
    <li v-for="p in s.points" :key="p.id" class="ws-restore__point">
      <span class="ws-restore__node" :data-kind="(p.session?.turn ?? 0) === 0 ? 'session' : 'turn'" aria-hidden="true" />
      <div class="ws-restore__text">
        <span class="ws-restore__name">{{ pointName(p) }} · {{ when(p.timestampMs) }}</span>
        <span v-if="summary(p)" class="ws-restore__summary">{{ summary(p) }}</span>
      </div>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm ws-restore__go" …unchanged attributes…>{{ tw("restore.goBack") }}</button>
    </li>
  </ul>
</section>
```
- `summary(p)` returns `undoesSummary(c)` (now possibly null), else the comparing / failed text as today.
- "Now" sits only in the newest session (`i === 0`), which `groupRestorePoints` puts first. Each later session's rail starts at its newest point.

**Levels** (each drops `btn--ghost btn--sm`):
- Go back: `ws-btn--secondary ws-btn--sm`;
- Undo (done line): `ws-btn--secondary ws-btn--sm`;
- Open the setting, Retry: `ws-btn--secondary ws-btn--sm`;
- Undo the last restore: `ws-btn--link ws-btn--sm`.
- The close and dismiss icon buttons (`btn--icon`) are unchanged: the pane head and its icon buttons belong to the split-pane frames slice (7).

**Values** (scoped):
- `.ws-restore`: `background: var(--ws-panel)`. The head is unchanged (its padding is pinned); its border becomes `var(--ws-line)` and the title `var(--ws-text)`.
- `.ws-restore__session-head`: `color: var(--ws-text); gap: 8px; margin: 0 0 6px`; the date part is muted. The existing single string `restore.session` keeps its order; colour the whole head `var(--ws-text-secondary)` rather than split the sentence.
- `.ws-restore__points` (the trunk): `list-style: none; margin: 0 0 0 8px; padding: 0 0 0 18px; border-left: 2px solid var(--ws-trunk); display: flex; flex-direction: column; gap: 2px`.
- `.ws-restore__point`, `.ws-restore__now`: `position: relative; display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 8px`.
- `.ws-restore__point:hover`: `background: var(--ws-hover)`. The "Now" row has no hover: it is not actionable.
- `.ws-restore__node`: `position: absolute; left: -25px; top: 50%; width: 12px; height: 12px; margin-top: -6px; box-sizing: border-box; border-radius: 50%; border: 2px solid var(--ws-accent); background: var(--ws-panel)`.
  - `[data-kind="session"]`: `border-color: var(--ws-idle)`;
  - `--now`: `background: var(--ws-you); border-color: var(--ws-you)`.
  - The node's centre sits on the trunk: `-25px` = −(18 px padding + 2 px trunk + 6 px half node) + 1 px. Check it live in Task 7, as the sidebar was.
- `.ws-restore__name`: `font-size: var(--font-size-sm); color: var(--ws-text)`. `.ws-restore__summary`: `font-size: var(--font-size-xs); color: var(--ws-text-muted)`.
- **Go back, faded not removed** (the archived rows' pattern):
  - `.ws-restore__go`: `opacity: 0`;
  - `.ws-restore__point:hover .ws-restore__go, .ws-restore__point:focus-within .ws-restore__go`: `opacity: 1`;
  - `@media (hover: none) { .ws-restore__go { opacity: 1 } }`;
  - the existing `[aria-disabled="true"]` rule (opacity .5, `not-allowed`) becomes `.ws-restore__point:hover .ws-restore__go[aria-disabled="true"], .ws-restore__point:focus-within .ws-restore__go[aria-disabled="true"]`, placed after the reveal, so a refused Go back shows faded with its tooltip.
- `.ws-restore__line`: `color: var(--ws-text-muted)`; `--error`: `var(--ws-danger-text)`. `.ws-restore__done`: `color: var(--ws-text)`.
- No `--color-` token, no pill, no transition, no animation.

**Strings** (`restore.nothing` is removed from all five):

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `restore.now` | `"Now"` | `"Maintenant"` | `"Ahora"` | `"Agora"` | `"现在"` |
| `restore.nowState` | `"current state"` | `"état actuel"` | `"estado actual"` | `"estado atual"` | `"当前状态"` |

- [ ] **Step 1: Write the failing tests.**
  - `restorePoints.test.ts`: **`undoesSummary is null when nothing would be undone`**; the other summaries are unchanged.
  - `RestorePane.test.ts`:
    - **`Now only above points, once`**: with two sessions, one `.ws-restore__now`, inside the first `.ws-restore__session`, before its first `.ws-restore__point`; `rows()` still counts the points only (the existing first case passes);
    - **`no Now without a point`**: list empty → no `.ws-restore__now`, the empty line shown; `enabled: false` → no `.ws-restore__now`;
    - **`no nothing-to-undo line`**: a point whose compare is 0 / 0 has no `.ws-restore__summary`;
    - **`nodes: the session start is idle, turns are accent`**: `data-kind` per row;
    - **`Go back is faded, not removed`**: it is in the DOM for every row and focusable; its classes are `btn ws-btn--secondary ws-btn--sm ws-restore__go`; source rules: `opacity: 0`, the `:hover` / `:focus-within` reveal, the `@media (hover: none)` rule, and the `aria-disabled` rule after the reveal;
    - **`levels: Undo secondary, Undo the last restore a link`**;
    - source rules: no `--color-` token, no pill, no transition or animation.
  - The existing cases (summaries "undoes …", one compare call, go back, undo, settings, retry, dismiss) pass unchanged.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/RestorePane.test.ts src/workspace/__tests__/restorePoints.test.ts`.
- [ ] **Step 3: Implement.** Add and remove the strings in the five dictionaries.
- [ ] **Step 4: Run, expect PASS.**
  - Also run `pnpm vitest run src/workspace/__tests__/useRestorePoints.test.ts src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/SessionStatusBar.test.ts` and `pnpm exec vue-tsc --noEmit`.
  - `grep -rn "restore.nothing" src` lists nothing.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/RestorePane.vue apps/desktop/src/workspace/restorePoints.ts apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/RestorePane.test.ts apps/desktop/src/workspace/__tests__/restorePoints.test.ts`
  - Message: `feat(workspace): restore points on a rail, Now first, Go back on hover or focus`

### Task 7: Focus rings in the new layouts (verify, then pin)

The slice 4 rule (`workspaceTheme.css:303-306`) draws inset rings for a fixed list under `.ws-centre` and `.ws-tree-pane`. The two lists must stay equal (`workspaceEdgeRoom.test.ts`). This slice moves the following controls:
- the Integration root gets 24 px side padding and 4 px top padding inside the centre panel, and is itself a scroll container (`overflow-y: auto`), so it clips at its padding box;
- the residual frame clips (`overflow: hidden`);
- the restore body scrolls (`overflow-y: auto`) with 16 / 20 px padding.

**Files:**
- Modify, only if Step 1 finds a cut ring: `apps/desktop/src/workspace/workspaceTheme.css` (the same `:is(…)` list, both heads) and `apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts` (the pinned list, line 77).
- Modify in all cases: `workspaceEdgeRoom.test.ts`. Pin the Integration root's padding: `decl(integrationSteps, ".ws-root .ws-integration", "padding")` is `"4px 24px 24px"`, and every side is ≥ 4 px.

- [ ] **Step 1: Find the clipped rings.**
  - In `pnpm dev:web` (outside the sandbox), dark then light, walk four states with the keyboard:
    - Integration with a task behind its target and no PR (the form);
    - a task with an open PR;
    - a merge in progress with a conflict (the residual and `MergeEditor`);
    - the restore pane with three points.
  - Tab through every control: Update, the refusal buttons, Push, the chip's `↗`, the form fields and buttons, Merge's select and button, Retry, Archive, the residual's file rows, Finish, Abort, `MergeEditor`'s first and last controls, Go back, Undo, Undo the last restore, Open the setting.
  - List each element whose ring is cut by an edge, with its class. Expected candidates: `MergeEditor`'s edge controls inside `.ir__body`, and the first chip `↗` if a line wraps at the card edge. Check them rather than assume them.
  - Write the list into the commit message body (or "none found").
- [ ] **Step 2:** If the list is not empty, fix each cut ring by one of two means:
  - add room in the workspace-owned frame (preferred for `.ir__body`: `padding: 2px` on `.ir__editor`, which is workspace-owned);
  - or add its selector to the `:is(…)` list, never a `.btn` level and never a `MergeEditor` internal class.

  Update the pinned list. Run `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 3: Recheck live.** Repeat the Step 1 walk: no ring is cut.
- [ ] **Step 4: Commit.**
  - `git add apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts` (and the changed files, if any)
  - Message: `test(workspace): pin Integration's edge room; fix cut focus rings` (or `test(workspace): pin Integration's edge room` when none were cut)

### Task 8: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify:
  - `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over);
  - `ROADMAP.md`: the "Integration mode and restore points pane" bullet of the "workspace's own visual language" block (`ROADMAP.md:317`). Mark it done with the date and add a "Slice 6, as built" note: the decisions, my calls, the figures, Task 7's list, the QA owed and the follow-ups;
  - `CHANGELOG.md` (`[Unreleased]`, after the "third part: Files mode" entry at line 95).

- [ ] **Step 1: Checks.** `pnpm exec vue-tsc --noEmit` gives no error (this proves the five dictionaries). `pnpm vitest run` (the whole desktop suite) passes.
- [ ] **Step 2: Bundle and shared code.**
  - `pnpm build && node perf/bundle-check.mjs`.
  - Main JS and main CSS have exactly Task 0's baseline byte sizes. `grep -l -- '--ws-' dist/assets/index-*.css` lists nothing.
  - Total: if it is above 5326, set `total_max_kb` to the measured figure with the history line of Global Constraints.
  - `git diff v4 --stat -- apps/desktop/src/components apps/desktop/src/composables` is empty.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA.**
  - **Setup:**
    - run `pnpm dev:web` outside the sandbox, with the workspace preview on;
    - open `devlint/gitwant-git-tests`, seeded through `localStorage`;
    - use linked worktrees in these states: behind its target with no PR; ahead and unpushed; pushed with an open PR (CI running, then failing); a draft PR; a merged PR; a merge in progress with one conflict; Time Machine on with three agent-turn points, one with nothing to undo.
  - Do it in **dark** and then **light**, side by side with the Integration part of `files-integration-v3.html` and the restore rail of `components-c.html`.
  - **Integration:**
    - three cards on a rail with 28 px dots; the current card warm, with the one primary button inside; done steps green with a check; step 3 dashed with "Available once a pull request is open." when there is no PR;
    - the PR chip in its tone for open, draft, closed and merged, with `↗` opening the PR;
    - "Where the branch stands" with both lanes and counts equal to the step-1 line; "Same commit as …" when level; absent during the merge;
    - with the Git Tree pane open, the right column wraps under the steps and nothing overflows sideways;
    - the form's fields with visible borders; Merge's select;
    - the merge residual: the panel frame, the current file as a selected row, Finish primary, Abort danger, `MergeEditor` as in the classic view, with its colours remapped;
    - every refusal still says why (agent working, uncommitted changes, detached HEAD);
    - a real update, a real push and a real PR open on the QA repository go through.
  - **Restore pane:**
    - the trunk with "Now" first (violet, filled), the turns as accent rings, the session start as an idle ring;
    - Go back only on hover or focus, faded with its tooltip while an agent works;
    - no "nothing to undo" line;
    - a real go-back and its undo.
  - **Nothing faked:** no guardrails box, no "See the N commits".
  - **Light hover:** a hovered restore row and a hovered residual row show; a hovered secondary button in the warm card shows.
  - **Classic interface** (Settings, then back to classic): the conflict screen with `MergeEditor` and the Time Machine look as before in both themes.
  - **Reduced motion** (macOS setting on): nothing new moves.
  - **Contrast spot-checks** with the devtools picker: light current and done dots, the chips on the warm card, the restore nodes, the lanes.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Docs.**
  - Update `ROADMAP.md`:
    - slice 6 done, with the maintainer's answers to the open decisions vs my calls, the figures, Task 7's list;
    - the QA owed: Tauri packaged on macOS, Windows and Linux;
    - the follow-ups (decision 2's sidebar colour, if the maintainer asks for it; "See the N commits" as a possible action).
  - Update `CHANGELOG.md`: `**The workspace preview's own look, "Git rails" (fourth part: Integration and restore points).**`, then one paragraph in the voice of the previous three entries.
  - Commit: `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs`, message `docs(v4): visual language, Integration mode and restore points`.

## Open decisions for the maintainer (with a recommendation each; the tasks follow the recommendation)

1. **Lane colours in "Where the branch stands".** The mockup draws the task's lane in the waiting orange and the target's in the "you" violet. The spec reserves orange for "waiting" and violet for GitWand, selection and "you", so both would say something they do not mean.
   - **Recommendation:** task lane and node in the accent (it is the selected task, like its selected row); target lane in the muted text colour; the merge base as a hollow idle node. All three pass 3:1 on the inset in both themes. (Task 5.)
2. **Merged chip colour.** The spec's Integration section says "merged violet". The sidebar already shows a merged PR in green (`TaskRow.vue:416-419`, the merged node ring `--ws-pr-ring`, and its chip on `--ws-pr-chip-bg`).
   - **Recommendation:** violet in Integration, as specified, through the existing R badge pair (`--ws-badge-r-*`). Open and merged sit side by side there and must differ at a glance, and the word "merged" is in the chip. Note the sidebar mismatch as a follow-up for the tool-rail slice rather than change the sidebar here. (Task 3.)
3. **Abort merge's level.** The spec lists danger for "Deny, Forget, Stop". Abort merge drops the update's merge, after a confirmation (`integration.abortTitle`).
   - **Recommendation:** small danger (boxed, as in lists), beside Finish as the primary. (Task 4.)
4. **"See the 43 commits" (mockup and spec's link example).** No such action exists in Integration mode today, and this slice adds no behaviour.
   - **Recommendation:** not built. Note it in ROADMAP as a possible follow-up: it would open the Git Tree pane on the target's range. (Global Constraints.)
5. **The step-1 head's "12 behind · 4 ahead" and the right column say the same numbers.**
   - **Recommendation:** keep both. The head line is the step's summary and stays visible when the right column wraps under the steps. `IntegrationMode.test.ts:346` also pins it. (Task 5.)
6. **Actions of a step that is not current** (Push while step 1 is current, Update when step 1 is done but a fetch is possible).
   - **Recommendation:** they stay available, as secondary buttons. The spec's "one primary per surface" is met without hiding or disabling anything, so no behaviour changes. (Task 3.)

## Spec contradictions found

- **Lane colours (mockup vs spec palette):** see decision 1.
- **Merged colour (Integration section vs sidebar table):** the spec says merged violet in Integration and merged green (`PR green, hollow`) for the sidebar node. See decision 2.
- **Dimmed steps:** the mockup dims with `opacity: .55`, which takes muted text under 4.5:1. The spec's contrast rule wins: muted colours and a dashed card, no opacity. (Task 2.)
- **Light dots:** the spec's "green dot" (`#22c55e`) and the mockup's orange current dot (`#f59e0b`) are 2.3:1 and 2.15:1 on the light panel. The plan uses `#15803d` and `#b45309` in light, with white marks, as the sidebar's light rings already do. (Task 0.)
- **"Revert" (spec, Restore points) vs "Go back" (the shipped label, `restore.goBack`):** the label is kept. The spec names the action, not its wording.

## Calls made in this plan (builder's, for the maintainer's review)

- **`integrationSteps.css` is kept, scoped under `.ws-root .ws-integration`, and still imported by the three step components** rather than moved into `WorkspaceBody`. It then loads with the lazy IntegrationMode chunk, as today, and not with every workspace start. Its own scope and importer tests replace the `SHEETS` rule that only `WorkspaceBody` imports.
- **Colour modifiers move into the sheet** (`.im__warn`, `.im__status:empty`), after the class they modify, because the scoped versions would lose to the sheet's (0,3,0).
- **A merged PR makes step 3 the current step** (its remaining action is Archive), and no other step is current then, even when the task is behind its target again.
- **Step 3 "later" lines reuse a real condition:**
  - "Available once a pull request is open." for no PR or a closed one;
  - the existing "No pull request information for this repository." when the forge is not readable;
  - the existing draft line for a draft.
- **A done step's heading gains a visually hidden "(done)"**, and the current step's section gets `aria-current="step"`. The dot is `aria-hidden`, so state is never given by colour alone.
- **The PR chip keeps the separate `↗` button inside it** (with its "Open on GitHub" label) rather than making the whole chip a button. The chip's text stays the PR's state for a screen reader, and the existing tests find the link.
- **"Now" appears once, in the newest session's rail.** It says "current state". Repeating it per session would claim several "nows".
- **`undoesSummary` returns null for "nothing to undo"** and the key `restore.nothing` is removed from the five dictionaries, rather than kept unused.
- **The restore pane's head, close and dismiss buttons are left as they are:** they are the split-pane frame, slice 7's.
- **No "⇣" or "↺" glyphs are added** to Update or Go back (no emoji-like icons). The existing "↶" of "Undo the last restore" is kept.
- **The right column wraps under the steps** (flex wrap) when the centre is narrow, instead of a container query. It is hidden only for the data reasons above.
