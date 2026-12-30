# v4 Visual Language (Git rails) — Centre Header, Mode Path, Agent Tabs, Terminal, Status Bar and Permission Card Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build slice 4 of the workspace's own visual language. It covers the centre header (agent tile, the task name in mono 19 px, the subtitle, the violet halo), the modes as a segmented path with chevrons and a Files counter, agent tabs attached to the terminal, the terminal frame on the inset with a light ANSI palette in light, a status bar of chips under the terminal (the agent, and the task's restore-point count), and the permission card as a warm card with the button levels, drawn inside the terminal frame in Session mode. It also fixes the focus rings that the panel edges clip.

**Architecture:** Everything lands in the lazy workspace chunk. There are three exceptions:
- `DomTerminal` (in the main chunk) learns to read an optional 16-colour ANSI palette from a CSS custom property on its host, `--gw-vt-ansi`. Only the workspace stylesheet sets it, under `[data-theme="light"] .ws-root`, so the classic terminal never sees it. `TerminalSurface.vue` itself is not edited.
- The tab strip and the terminal frame are restyled from a new workspace-only stylesheet, `workspace/workspaceTerminal.css`. It is imported by `WorkspaceBody.vue` and every rule in it sits under `.ws-root .ws-surface`. The colour of the active tab's top line comes from a `--ws-tab-agent` custom property that `WorkspaceBody` binds on each `TerminalSurface` root, so the shared component needs no class hook.
- The header and status-bar decisions (which agent, which chips, which counter) are pure helpers in `workspace/sessionChrome.ts`. The status bar is a workspace component, `workspace/SessionStatusBar.vue`, placed under the surfaces.
- In Session mode the permission cards sit **inside the terminal frame**, under the tabs and above the terminal content, without a slot in the shared component. The workspace stylesheet gives the shown `TerminalSurface` root `display: contents`, so its tab strip (`.tp__tabs`) and body (`.tp__body`) become flex items of `.ws-surfaces`, beside two workspace-owned elements. CSS `order` then stacks them: tabs (0), the frame's cards `.ws-frame-perms` (1), the terminal body (2), the status bar (3). The cards stay outside the `TerminalSurface` DOM, so its `keydown` / `focusin` handlers (`TerminalSurface.vue:619`) never see a keystroke typed in a card (the deny reason). In Files and Integration modes the cards keep their place above the content (`.ws-perms`).

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, CSS custom properties, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), the shell harness (`workspace/__tests__/workspaceShellHarness.ts`, `workspaceShellMocks.ts`), pnpm.

**Decisions:** the maintainer answered the plan's open questions and the spec's contradictions on 2026-12-14; see "Decisions (maintainer, 2026-12-14)" at the end. The tasks below already follow them.

**Spec:** `docs/superpowers/specs/2026-12-14-v4-workspace-visual-language-design.md`. This plan covers build slice 4: "Centre header and mode path", "Agent tabs, terminal, status bar, permission card", "Buttons (four levels)", and "Calls made after the builder check".

**Reference mockups (local, gitignored):** `.superpowers/brainstorm/70355-1797243798/content/session-c-v3.html` (dark) and `session-v3-light-5.html` (light). Only their `.hdr`, `.flow`/`.step`/`.chev`, `.tabs`/`.tab`, `.term`, `.perm`, `.status`/`.pill` parts apply. Two parts are **not** built:
- the "attn" card (rejected);
- the model, context %, warning, pause and stop chips (no data source: see ROADMAP "Follow-ups of this design pass").

**Previous plan (slices 1–3, merged in `v4` at dc108480):** `docs/superpowers/plans/2026-12-14-v4-visual-language-shell-sidebar.md`. Its variables exist in `apps/desktop/src/workspace/workspaceTheme.css`, its button levels are `.btn.ws-btn--primary|secondary|link|danger` plus `ws-btn--sm`, and its tests are `workspaceTheme.contrast.test.ts` and `workspaceTheme.scope.test.ts`.

## Global Constraints

- **Branch and commits:** branch `v4-visual-centre`, cut from `v4` (`git worktree add .worktrees/v4-visual-centre -b v4-visual-centre v4`, outside the sandbox). The maintainer gives the go for the `--no-ff` merge back into `v4`. Run `git commit` outside the sandbox. Commit messages use a conventional prefix and carry no attribution lines.
- **Commands, from `apps/desktop`:**
  - `pnpm vitest run <files>`;
  - `pnpm exec vue-tsc --noEmit` (run `pnpm --filter @gitwand/core build` once first);
  - `pnpm build && node perf/bundle-check.mjs`.
- **Main bundle:** budget 1024 KB, and the check rounds (`Math.round(bytes / 1024)`, `perf/bundle-check.mjs:323`). The baseline at dc108480 is `index-*.js` at 1 048 830 bytes, so **258 bytes** remain before it reads 1025.
  - The only main-chunk code this plan touches is `utils/vt/DomTerminal.ts` (Task 2). Keep that change small and measure main after Task 2 and in Task 11.
  - If main reads more than 1024 KB, raise `main_max_kb` to the measured figure, with a dated history line in `perf/bundle-check.mjs` naming the light ANSI palette, and report it (maintainer, 2026-12-14). The light palette is never dropped to save the bytes. Any other main growth: stop and report.
- **Main CSS:** `dist/assets/index-*.css` must keep its byte size; the baseline at dc108480 is 138 017 bytes, re-measured in Task 1. `grep -l -- '--ws-\|--gw-vt-ansi' dist/assets/index-*.css` must list nothing.
- **Total budget:** if it goes over, raise `total_max_kb` to the measured figure, with a dated history line (standing authorisation), and report both figures.
- **Workspace CSS:** it lives only in `workspace/workspaceTheme.css` (variables, buttons, edge rings) and `workspace/workspaceTerminal.css` (tab strip and frame), both imported only by `workspace/WorkspaceBody.vue`, plus scoped styles in workspace `.vue` files.
  - Selectors in the two stylesheets: `.ws-root …`, `[data-theme="light"] .ws-root …`, or `.btn.ws-btn--…`.
  - Nothing is added to `assets/main.css`.
- **Shared components stay as they are:** `components/terminal/TerminalSurface.vue` and `components/TerminalPanel.vue` are **not edited**. `DomTerminal` changes only behind `--gw-vt-ansi`, which nothing outside `.ws-root` sets. The classic interface must look the same.
- **Theme switch:** `<html data-theme="dark|light">` (`composables/useTheme.ts`). Dark values go on `.ws-root`, light overrides on `[data-theme="light"] .ws-root`.
- **No pill radius:**
  - buttons: `--ws-radius-btn` (8 px);
  - small controls and counters: `--ws-radius-sm` (7 px), or 5 px for counters;
  - tabs: `10px 10px 0 0`;
  - mode track: 11 px;
  - terminal frame and permission card: `--ws-radius-frame` (12 px).
  - Only status dots and the unread dot are circles (non-interactive marks).
- **Reduced motion:** this slice adds no animation. The tab's existing `tp-status-pulse` keeps its own `prefers-reduced-motion` rule in `TerminalSurface.vue`, and no workspace rule sets `animation` other than `none`.
- **Contrast:** text ≥ 4.5:1 and icons or graphics ≥ 3:1, in both themes, enforced by extending `workspaceTheme.contrast.test.ts`. Translucent backgrounds are composited over the surface they sit on before measuring.
  - The active tab's 2 px agent line is a graphic too: in light, the agent colours are darker variants (light theme only) that reach 3:1 on the light terminal and tab ground (`--ws-inset`) and on the panel (maintainer, 2026-12-14). Pinned in the contrast test.
- **Strings:** every user-visible string goes through `tw()` / `twCount()`, with its key in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`. Those dictionaries are typed `Record<WorkspaceKey, string>`, so `vue-tsc` fails on a missing key. Never import `utils/workspaceStrings.ts` or a workspace dictionary from main-chunk code.
- **App map:** new source files go in `apps/desktop/map/domains.mjs`, in the workspace (`shell`) list beside `workspace/workspaceTheme.css` (`map/domains.mjs:838`). A new `.vue` file also gets a `FATES` entry (beside `map/domains.mjs:1191`). `src/__tests__/appMap.test.ts` must pass.
- **Data:** only what the workspace knows is shown; an unknown part is left out, never a placeholder.
  - Known today: the tabs (type, `agentSeen`, `status`, `alive`), the session summaries, and `taskStats` (`files`, `truncated`, `ahead`).
  - The restore-point count (Task 7): one `snapshot_list` read for the selected task, throttled; left out while unknown, when Time Machine is off, when the read failed, and at 0.
  - Never shown: model, context %, warnings, Pause, Stop, Always.
- **No new behaviour:** no new Tauri command, no new setting, no new shortcut. The mode radiogroup keeps its keyboard model (`WorkspaceBody.vue:199-210`), and the permission card keeps its Allow guard (`PermissionCard.vue:57-75`).
- **Existing hooks kept** (tests and code depend on them):
  - centre and modes: `.ws-centre__head`, `.ws-centre__branch`, `.ws-centre__subtitle`, `.ws-modes`, `.ws-mode`, `.ws-mode--current`, `data-mode`;
  - surfaces: `.ws-surfaces`, `.ws-surface`, `data-scope`;
  - permission card: `.ws-perms`, `.ws-perm`, `.ws-perm__tab`, `.ws-perm__lines`, `.ws-perm__toggle`, `.ws-perm__sr`, `pre` (the summary).
- **Permission cards in Session mode:** inside the terminal frame (`.ws-frame-perms`), every card of the selected task whatever tab is active. A card from a tab that is not the active one names its tab and offers "Go to tab", as the Requests panel does. In Files and Integration modes: `.ws-perms` above the content, as today.
- **Tests:** component tests may fake the backend wrappers, as the shell harness does. No test in this plan reads git; Task 7 reads the snapshot listing through its wrapper, faked as in `useRestorePoints.test.ts`.

### Variables added in this slice (in `workspaceTheme.css`; "plan" marks a value the spec does not give or a contrast correction)

| Variable | Dark | Light | Source |
|---|---|---|---|
| `--ws-track` (mode path track) | `#0c0c12` | `#f3f1fa` | mockups `.flow` (the spec says "inset"; maintainer: follow the mockups) |
| `--ws-chevron` | `#6e6e88` | `#86829f` | plan (mockup `#3a3a4c` / `#c9c5da` are 1.75 / 1.50:1) |
| `--ws-mode-count-on-bg` (counter on the filled segment, text `--ws-on-accent`) | `#4c1d95` | same | plan (white on `#ffffff33` over violet is 3.98:1) |
| `--ws-radius-frame` | `12px` | same | mockups |
| `--ws-term-fg` | `#d4d4e4` | `#2e2b45` | mockups `.term` |
| `--ws-term-thumb` / `--ws-term-thumb-hover` (light only) | — | `#86829f` / `#6b6790` | plan (the classic rgba-white thumb is invisible on `#f7f6fb`) |
| `--ws-chip-bg` / `--ws-chip-shadow` | `#ffffff08` / `none` | `#ffffff` / `0 1px 2px #1d1b2e0d` | mockups `.pill` |
| `--ws-perm-bg` / `--ws-perm-border` / `--ws-perm-title` | `#1d1710` / `#f59e0b40` / `#fbbf24` | `#fff8eb` / `#fcd9a0` / `#b45309` | spec + mockups |
| `--ws-agent-claude` / `-codex` / `-opencode` / `-antigravity` / `-shell` | `#d97757` / `#7a9dff` / `var(--ws-text)` / `#4285f4` / `var(--ws-text-muted)` | **`#c2613f`** / **`#5b7cf0`** / `var(--ws-text)` / **`#3b78e7`** / `var(--ws-text-muted)` | AgentIcon marks; light variants by maintainer's decision 4 (on `#f7f6fb`: 3.85 / 3.50 / 3.89:1; the marks' own `#d97757` / `#7a9dff` were 2.90 / 2.41:1) |
| `--ws-frame-gap` (between the frame's cards and the terminal) | `8px` | same | plan |

Light ANSI palette (`--gw-vt-ansi`, declared on `[data-theme="light"] .ws-root .ws-surface .tp__host`, indices 0–15), each ≥ 4.5:1 on `#f7f6fb` (measured 4.58–15.64):
`#1d1b2e #b91c1c #166534 #92400e #1d4ed8 #7e22ce #0e7490 #4a4766 #6b6790 #c81e1e #15803d #a16207 #2563eb #9333ea #0369a1 #1d1b2e`.
Dark keeps the Tango palette (`utils/vt/DomTerminal.ts:48-51`); the 256-colour cube and truecolor are untouched in both themes (an app's explicit colour choice).

## Review Focus

1. **Classic interface unchanged.**
   - `TerminalSurface.vue` and `TerminalPanel.vue` have no diff.
   - `DomTerminal` behaves exactly as before when no `--gw-vt-ansi` is set, or when it is malformed.
   - Every rule of both workspace stylesheets is under `.ws-root`.
   - Tests: Task 2 `without it, or with a malformed value, the Tango palette stays`; Task 5 scope tests; Task 11 Step 2 `git diff v4 --stat -- apps/desktop/src/components` empty; QA of the classic terminal in both themes.
2. **Main chunk margin (258 bytes).** Only Task 2 adds main-chunk bytes, and the main figure is measured right after it; over 1024 KB, the budget is raised to the measured figure with a history line (decision 3), any other growth stops the work. → Task 2 Step 5, Task 11 Step 2.
3. **Theme switch with an agent running.**
   - Behaviour: `DomTerminal`'s existing `MutationObserver` (`DomTerminal.ts:224-229`) already re-reads the default fg/bg; it now also re-reads the palette, so ANSI-indexed output already printed takes the new theme's colours, while truecolor output keeps its own. Nothing is sent to the agent (no OSC 10/11 re-probe).
   - Tests: Task 2 `a theme switch reads the palette again`; QA Step 3 of Task 11.
4. **Light contrast** of tabs, status marks, chips, permission card, counter, chevrons and the 16 ANSI colours. → Task 1 `slice 4 pairs meet their minimum, both themes`; Task 5 `every light ANSI colour is at least 4.5:1 on the light terminal`.
5. **Permission card safety after the restyle.**
   - Deny now comes first and Allow last. A click aimed at the old Allow position therefore lands on Deny, which is the safe direction.
   - The arm guard, the collapse-to-allow rule and "never takes focus" are unchanged.
   - In the terminal frame, a keystroke in a card (the deny reason) must never reach the terminal or its shortcuts, and the terminal keeps its size and focus rules.
   - Tests: Task 8 runs the existing `PermissionCard.test.ts` cases unchanged, plus `Deny comes before Allow; Allow is the only primary`, `typing a deny reason in the frame sends nothing to the terminal`, `a card from another tab of the task shows in the frame with Go to tab`.
7. **`display: contents` on the shown surface.** Hidden surfaces (`v-show`, inline `display: none`) stay hidden; the shown one's tab strip, body and the workspace's cards and bar line up in order; `TerminalSurface`'s refit on resize still sees its hosts. → Task 5 tests `hidden surfaces stay hidden` and `the frame stacks tabs, cards, terminal, bar`; QA in Task 11.
6. **Nothing faked.**
   - No status-bar chip without data.
   - The Files counter only when `taskStats` has read a non-truncated count above 0.
   - No header agent tile without an agent tab.
   - Tests: Task 3 `no tile without an agent tab`; Task 4 `no counter while unknown, at 0 or truncated`; Task 6 `a shell tab alone has no status bar` and `never offers model, context, pause or stop`.

---

### Task 1: Baselines and the slice's variables

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css` (the table's variables, in the dark `.ws-root` block at lines 10–77 and the light block at lines 79–125)
- Test: `apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts` (extend)

**Interfaces — Produces:** the variables of the table above (names exact).

- [ ] **Step 0: Baselines.**
  - In the new worktree, run `pnpm install`, `pnpm --filter @gitwand/core build`, then `cd apps/desktop && pnpm build && node perf/bundle-check.mjs`.
  - Note the byte size of the main `dist/assets/index-*.js` (the one bundle-check names "Main") and of `dist/assets/index-*.css`. Expected: 1 048 830 and 138 017 bytes. If they differ, use the measured figures from here on.
- [ ] **Step 1: Write the failing tests.**
  - Add a helper `over(top: string, under: string): string` (8-digit `top` composited on 6-digit `under`, rounded per channel).
  - Add a third pair kind, `[fg, bg, min, under?]`. When `under` is given, `bg` may be 8-digit and is composited over `under` first.
  - New list:
    ```ts
    const SLICE4: Array<[fg: string, bg: string, min: number, under?: string]> = [
      ["--ws-text-muted", "--ws-track", TEXT],            // mode segments at rest
      ["--ws-chevron", "--ws-track", GRAPHIC],
      ["--ws-waiting-counter-text", "--ws-waiting-counter-bg", TEXT, "--ws-track"],
      ["--ws-on-accent", "--ws-mode-count-on-bg", TEXT],
      ["--ws-text-muted", "--ws-panel", TEXT],             // inactive tabs
      ["--ws-text", "--ws-inset", TEXT],                   // active tab
      ["--ws-term-fg", "--ws-inset", TEXT],
      ["--ws-working", "--ws-inset", GRAPHIC], ["--ws-waiting-ring", "--ws-inset", GRAPHIC],
      ["--ws-you", "--ws-inset", GRAPHIC], ["--ws-working", "--ws-panel", GRAPHIC],
      ["--ws-text-muted", "--ws-chip-bg", TEXT, "--ws-inset"],
      ["--ws-text", "--ws-halo-header", TEXT, "--ws-panel"],
      ["--ws-text-muted", "--ws-halo-header", TEXT, "--ws-panel"],
      ["--ws-perm-title", "--ws-perm-bg", TEXT], ["--ws-text", "--ws-perm-bg", TEXT],
      ["--ws-text-muted", "--ws-perm-bg", TEXT], ["--ws-danger-text", "--ws-perm-bg", TEXT],
      ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT, "--ws-perm-bg"],
    ];
    const AGENT_LINES = ["--ws-agent-claude", "--ws-agent-codex", "--ws-agent-opencode", "--ws-agent-antigravity", "--ws-agent-shell"];
    for (const v of AGENT_LINES) SLICE4.push([v, "--ws-inset", GRAPHIC], [v, "--ws-panel", GRAPHIC]);
    const LIGHT_ONLY_4: typeof SLICE4 = [["--ws-term-thumb", "--ws-inset", GRAPHIC]];
    ```
  - `themeVars` resolves a `var(--ws-x)` value (as in `--ws-agent-opencode`) through the same theme's map.
  - New tests:
    - `slice 4 pairs meet their minimum, both themes` (`it.each` over theme × `SLICE4`; the failure message names the theme, the pair and the ratio).
    - `light-only slice 4 pairs meet theirs`.
    - `light agent colours are their own darker variants` (light `--ws-agent-claude|codex|antigravity` are `#c2613f` / `#5b7cf0` / `#3b78e7`; dark keeps `#d97757` / `#7a9dff` / `#4285f4`).
    - Extend `every variable of the table is declared in the dark block` with the dark names of this table (all but `--ws-term-thumb*`). Add `the light terminal thumb is declared in the light block`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.contrast.test.ts` (variables missing).
- [ ] **Step 3: Implement.** Use the table's values exactly.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`
  - Message: `feat(workspace): variables for the centre header, terminal frame, status bar and permission card`

### Task 2: `DomTerminal` reads an ANSI palette from its host (opt-in through CSS)

**Files:**
- Modify: `apps/desktop/src/utils/vt/DomTerminal.ts`:
  - `colorCss`, lines 70–73: it takes the palette as an argument;
  - a private `pal: string[] = PALETTE` field next to `themeFg` / `themeBg`, at lines 143–145;
  - `syncTheme`, lines 368–380, reads the palette;
  - `cellStyle`, lines 544–545, uses `this.pal`.
- Test: `apps/desktop/src/utils/vt/__tests__/DomTerminal.test.ts` (new `describe`)

**Interfaces — Produces:** a CSS contract, not an option.
- `--gw-vt-ansi` on the terminal's host element, the parent of `.gw-vt`, holds exactly 16 `#rrggbb` values separated by spaces.
- When it is valid, those values replace palette indices 0–15; when it is absent or malformed, the Tango palette is used.
- It is read in `syncTheme`, so at `open()` and on every `<html>` `data-theme` / `class` / `style` change. A new value clears the cell-style cache (already done at line 379), and the existing `refresh()` repaints.
- Read it on `this.root.parentElement ?? this.root`, through `getComputedStyle(…).getPropertyValue("--gw-vt-ansi")`. Do not read it on `.gw-vt` itself: jsdom does not inherit custom properties, and in the browser the host is where the workspace sets it.

Why a custom property rather than a constructor option: the option would have to pass through `TerminalSurface.vue` (main chunk, shared). The property keeps `TerminalSurface` untouched, costs main only the few bytes of the read, and follows a theme switch for free. This is the spec's "workspace-only option of `DomTerminal`, passed by the workspace", passed through CSS.

- [ ] **Step 1: Write the failing tests** (jsdom; own host, the property set with `host.style.setProperty` **before** `term.open(host)`; same `frames` / `flush` helpers as the file's `setup`).
  - **`a host's --gw-vt-ansi replaces the 16 ANSI colours`.** Use the light palette of this plan:
    - `\x1b[31mR` gives `color:#b91c1c`;
    - `\x1b[1;31mB` (bold-as-bright, index 9) gives `color:#c81e1e`;
    - `\x1b[38;5;196mC` keeps `color:#ff0000` (cube untouched);
    - `\x1b[38;2;1;2;3mD` keeps `color:#010203`.
  - **`without it, or with a malformed value, the Tango palette stays`.** Three cases, each still `color:#cc0000` for `\x1b[31m`: no property; 15 values; one value `red`.
  - **`a theme switch reads the palette again`.**
    - Open with no property and write `\x1b[31mR`, then flush: `#cc0000`.
    - Set the property on the host, then `document.documentElement.setAttribute("data-theme", "light")`, then `await Promise.resolve()` (the MutationObserver) and flush: row 0 has `#b91c1c`.
    - Reset `data-theme` in `afterEach`.
  - **`inverse video with the host palette`.** `\x1b[7;32mI` gives `background-color:#166534`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/utils/vt/__tests__/DomTerminal.test.ts`.
- [ ] **Step 3: Implement.** Use one regex (`/^#[0-9a-f]{6}$/i`), split on whitespace, and build `[...ansi, ...PALETTE.slice(16)]` only when the value changes (keep the last raw string). Change nothing else in the file.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/components/__tests__/TerminalPanel.test.ts src/utils/vt`.
- [ ] **Step 5: Measure main.**
  - `pnpm build && node perf/bundle-check.mjs`. Record the main JS bytes and their difference from Task 1 Step 0 (expected under 200 bytes).
  - If main reads more than 1024 KB, raise `main_max_kb` to the measured figure with a history line (`2026-12-1x (v4 visual language, slice 4): the light ANSI palette read in DomTerminal`) in the same commit, and report it. Keep the palette.
  - The main CSS size must be unchanged.
- [ ] **Step 6: Commit.**
  - `git add apps/desktop/src/utils/vt/DomTerminal.ts apps/desktop/src/utils/vt/__tests__/DomTerminal.test.ts` (and `apps/desktop/perf/bundle-check.mjs` if raised)
  - Message: `feat(terminal): an ANSI palette from the host's --gw-vt-ansi, re-read on theme change`

### Task 3: Centre header — agent tile, mono title, halo

**Files:**
- Create: `apps/desktop/src/workspace/sessionChrome.ts`
- Modify:
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: the template at lines 1753–1757; the `.ws-centre__head`, `.ws-centre__title`, `.ws-centre__branch`, `.ws-centre__subtitle` rules at lines 2108–2137; a `headerAgent` computed beside `selectedSubtitle` at line 445;
  - `apps/desktop/map/domains.mjs` (add `workspace/sessionChrome.ts`).
- Test: `apps/desktop/src/workspace/__tests__/sessionChrome.test.ts`, `apps/desktop/src/workspace/__tests__/WorkspaceCentreHeader.test.ts`

**Interfaces — Consumes:** `TerminalTab`, `AgentType` (`composables/useTerminalSessions.ts:48-49`), `SessionSummary` (`workspace/taskSummary.ts:6`).

**Produces:**
```ts
// sessionChrome.ts
/** The agent a tab runs: the one seen, else its type when it is an agent tab; null for shell / setup. */
export function tabAgent(tab: Pick<TerminalTab, "type" | "agentSeen"> | null | undefined): AgentType | null;
/**
 * The header's agent: the active tab's (alive) agent; else the summary's deciding
 * tab's (summary.tabId); else the summary's first live agent; else null.
 */
export function headerAgent(tabs: readonly TerminalTab[], activeId: number | null, summary: SessionSummary): AgentType | null;
/** `var(--ws-agent-<agent>)`, or `var(--ws-agent-shell)` for null. */
export function agentLineVar(agent: AgentType | null): string;
```
Template:
```html
<header class="ws-centre__head">
  <span v-if="headerAgentType" class="ws-centre__agent" aria-hidden="true"><AgentIcon :agent="headerAgentType" :size="16" /></span>
  <div class="ws-centre__title">…unchanged…</div>
  <div class="ws-modes" …>  <!-- Task 4 -->
</header>
```
`AgentIcon` is already in the workspace chunk (`TaskRow.vue`), so it adds no main export binding.

Values:
- `.ws-centre__head`: `gap: 14px; padding: 20px 24px 16px; background: radial-gradient(600px 120px at 10% 0%, var(--ws-halo-header), transparent); border-bottom: none`.
- `.ws-centre__agent`: `flex: none; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: var(--ws-radius-sm); background: var(--ws-tile); box-shadow: var(--ws-tile-shadow)`.
- `.ws-centre__branch`: `font-family: var(--font-mono); font-size: 19px; font-weight: 700; letter-spacing: -0.01em; color: var(--ws-text)`.
- `.ws-centre__subtitle`: `font-size: var(--font-size-sm); color: var(--ws-text-muted); margin-top: 2px`.
- The title keeps its ellipsis.

- [ ] **Step 1: Write the failing tests.**
  - `sessionChrome.test.ts`:
    - `tabAgent`: `agentSeen` wins; `claude` type without `agentSeen` gives `claude`; `shell` and `setup` give `null`.
    - `headerAgent`:
      - `the active agent tab`;
      - `a shell tab active: the deciding tab's agent`;
      - `a dead active agent tab is skipped`;
      - `no agent at all: null`.
    - `agentLineVar`: `claude` gives `var(--ws-agent-claude)`; `null` gives `var(--ws-agent-shell)`.
  - `WorkspaceCentreHeader.test.ts` (shell harness, `mountShell()`, tabs via `useTerminalSessions().openTab(X, X, () => {}, { type })` as `WorkspaceFilesMode.test.ts:323` does):
    - `no tile without an agent tab` (no tab; then one shell tab: `.ws-centre__agent` absent);
    - `the active agent tab's icon in the tile` (claude tab: `.ws-centre__agent svg` present, `aria-hidden="true"`);
    - `a shell tab active keeps the task's agent in the tile` (claude then shell, shell active: tile present);
    - source rules of `WorkspaceBody.vue` (the `ruleOf` helper of `workspaceShellFrame.test.ts`):
      - `.ws-centre__branch` has `font-family: var(--font-mono)`, `font-size: 19px` and `font-weight: 700`;
      - `.ws-centre__head` has the radial gradient on `var(--ws-halo-header)` and no `border-bottom` other than `none`;
      - `.ws-centre__agent` is 26 px with `border-radius: var(--ws-radius-sm)`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/sessionChrome.test.ts src/workspace/__tests__/WorkspaceCentreHeader.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
  - Also run `pnpm vitest run src/workspace/__tests__/WorkspaceTaskStats.test.ts src/workspace/__tests__/WorkspaceShell.test.ts` (the subtitle and its ahead count are unchanged).
  - Then `pnpm vitest run src/__tests__/appMap.test.ts`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/sessionChrome.ts apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__/sessionChrome.test.ts apps/desktop/src/workspace/__tests__/WorkspaceCentreHeader.test.ts`
  - Message: `feat(workspace): centre header with the agent tile, the task name in mono and the halo`

### Task 4: The mode path — track, chevrons, filled segment, Files counter

**Files:**
- Modify:
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: the template at lines 1758–1771; the `.ws-modes` / `.ws-mode*` rules at lines 2138–2170; a `filesCountOf` computed;
  - `apps/desktop/src/workspace/sessionChrome.ts` (`modeCount`);
  - `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`mode.filesCountOne`, `mode.filesCountOther`).
- Test: `apps/desktop/src/workspace/__tests__/WorkspaceModePath.test.ts`, more cases in `sessionChrome.test.ts`. The existing `WorkspaceFilesMode.test.ts:129-136` and `:237` (`radio("files").textContent` is `tw("modeFiles")` with no count; arrows and chords) pass unchanged.

**Interfaces — Consumes:** `taskStats.stats` (`WorkspaceBody.vue:148`), `TaskStat` (`workspace/taskStats.ts`).

**Produces:**
```ts
/** Files' changed-file count for the counter: known, not truncated, above 0; else null. */
export function modeCount(stat: TaskStat | null | undefined): number | null;
```
Template, inside the radiogroup:
```html
<template v-for="(m, i) in MODES" :key="m">
  <span v-if="i > 0" class="ws-modes__chev" aria-hidden="true">›</span>
  <button … class="ws-mode" …>  <!-- attributes unchanged -->
    <span class="ws-mode__label">{{ tw(MODE_LABEL[m]) }}</span>
    <template v-if="m === 'files' && filesCount !== null">
      <span class="ws-mode__count" aria-hidden="true">{{ filesCount }}</span>
      <span class="ws-mode__sr">{{ twCount(filesCount, "mode.filesCountOne", "mode.filesCountOther") }}</span>
    </template>
  </button>
</template>
```
`onModeKeydown` focuses `.ws-mode[data-mode=…]`, so the chevrons need no change there. With no counter, the radio's `textContent` stays exactly `tw("modeFiles")` (no whitespace around the label span; check the template's formatting).

Values:
- `.ws-modes`: `align-items: center; gap: 2px; padding: 4px; background: var(--ws-track); border: none; border-radius: 11px`.
- `.ws-modes__chev`: `color: var(--ws-chevron); font-size: var(--font-size-xs); padding: 0 2px; user-select: none`.
- `.ws-mode`: `display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px; border-radius: var(--ws-radius-btn); color: var(--ws-text-muted)`. Hover: `color: var(--ws-text)`. Keep `transition` on colour and background only.
- `.ws-mode--current, .ws-mode--current:hover`: `background: var(--ws-accent); color: var(--ws-on-accent); box-shadow: var(--ws-glow); font-weight: var(--font-weight-semibold)`.
- `.ws-mode__count`: `font-size: var(--font-size-xs); font-weight: 700; padding: 1px 6px; border-radius: 5px; background: var(--ws-waiting-counter-bg); color: var(--ws-waiting-counter-text)`. Inside `.ws-mode--current`: `background: var(--ws-mode-count-on-bg); color: var(--ws-on-accent)`.
- `.ws-mode__sr`: the visually-hidden block of `PermissionCard.vue:166-176`.
- `.ws-mode:focus-visible` keeps `outline-offset: 1px`; the track's 4 px padding contains it.

Strings:

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `mode.filesCountOne` | `"1 changed file"` | `"1 fichier modifié"` | `"1 archivo modificado"` | `"1 arquivo alterado"` | `"1 个文件有改动"` |
| `mode.filesCountOther` | `"{0} changed files"` | `"{0} fichiers modifiés"` | `"{0} archivos modificados"` | `"{0} arquivos alterados"` | `"{0} 个文件有改动"` |

- [ ] **Step 1: Write the failing tests.**
  - `sessionChrome.test.ts`, `modeCount`:
    - `undefined` and `null` give `null`;
    - `{ files: 0 }` gives `null`;
    - `{ files: 3, truncated: true }` gives `null`;
    - `{ files: 3, truncated: false }` gives `3`;
    - a binary-only change, `{ files: 1, additions: 0, deletions: 0 }`, gives `1`: the counter counts files, not lines.
  - `WorkspaceModePath.test.ts` (shell harness; `backend-task-changes` mocked as in `WorkspaceTaskStats.test.ts:16-31`, with 3 files for `X`):
    - **`chevrons sit between the segments, hidden from speech`.** The children of `.ws-modes` alternate radio, chev, radio, chev, radio; both `.ws-modes__chev` elements are `aria-hidden="true"`; `role="radiogroup"` is unchanged.
    - **`Files shows the changed-file count once read`.** `.ws-mode[data-mode=files] .ws-mode__count` reads `"3"` with `aria-hidden="true"`, and `.ws-mode__sr` reads `twCount(3, "mode.filesCountOne", "mode.filesCountOther")`.
    - **`no counter while unknown, at 0 or truncated`.** Three mocks: a rejected read, an empty `files`, and `truncated: true`. In each, `.ws-mode__count` is absent.
    - **`the counter follows the selected task`.** Select another task with no changes: the counter goes away.
    - **`arrow keys still move between the radios, chevrons skipped`.** `ArrowRight` from `session` focuses `.ws-mode[data-mode=files]`.
    - Source rules:
      - `.ws-modes` has `background: var(--ws-track)` and `border-radius: 11px`;
      - `.ws-mode--current` has `var(--ws-accent)`, `var(--ws-glow)` and `var(--ws-on-accent)`;
      - `.ws-mode` has `border-radius: var(--ws-radius-btn)`;
      - no `--radius-pill` or `9999px` in the style block.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/WorkspaceModePath.test.ts src/workspace/__tests__/sessionChrome.test.ts`.
- [ ] **Step 3: Implement.** Add the strings.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace/__tests__/WorkspaceFilesMode.test.ts src/workspace/__tests__/WorkspaceIntegrationMode.test.ts src/workspace/__tests__/WorkspaceTreePane.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/sessionChrome.ts apps/desktop/src/locales/workspace apps/desktop/src/workspace/__tests__/WorkspaceModePath.test.ts apps/desktop/src/workspace/__tests__/sessionChrome.test.ts`
  - Message: `feat(workspace): the modes as a path, with the Files count once known`

### Task 5: Agent tabs and the terminal frame (workspace-scoped CSS on the shared strip)

**Files:**
- Create: `apps/desktop/src/workspace/workspaceTerminal.css`
- Modify:
  - `apps/desktop/src/workspace/WorkspaceBody.vue`:
    - `import "./workspaceTerminal.css";` after line 107;
    - on `<TerminalSurface>` (line 1799), `:style="{ '--ws-tab-agent': agentLineVar(activeTabAgent(path)) }"`, where `activeTabAgent(path)` is `tabAgent` of `tabsOf(path)` matched by `sessions.activeTabId(path)`;
    - the `.ws-surfaces` rule at line 2175: `padding: 4px 20px 20px`;
  - `apps/desktop/map/domains.mjs` (`workspace/workspaceTerminal.css` beside `workspace/workspaceTheme.css`).
- Test:
  - `apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts`: generalise to both stylesheets;
  - `apps/desktop/src/workspace/__tests__/workspaceTerminal.test.ts` (new);
  - `workspaceTheme.contrast.test.ts` (ANSI case).

**Interfaces — Consumes:** `agentLineVar`, `tabAgent` (Task 3); TerminalSurface's existing classes (`TerminalSurface.vue:619-760`):
- tab strip: `.tp__tabs`, `.tp__tab`, `.tp__tab--active`, `.tp__tab--exited`, `.tp__close`, `.tp__new`, `.tp__status--working|blocked|yourTurn|exited`, `.tp__unread`;
- terminal body: `.tp__hosts`, `.tp__host`, `.tp__empty`;
- DomTerminal's own: `.gw-vt-thumb`.

**Produces:** `workspaceTerminal.css`. Every selector starts with `.ws-root .ws-surface`, `.ws-root .ws-surfaces`, `.ws-root .ws-frame-perms` or their `[data-theme="light"]` forms, giving at least (0,3,0) over the scoped (0,2,0) and (0,3,0) for `:hover`; hover rules take one more class.

The frame's stacking (decision 2, the cards inside the frame):
- `.ws-root .ws-surfaces .ws-surface { display: contents }`. `v-show` hides a surface with an inline `display: none`, which still wins; when shown it removes it, and the class rule applies.
- `.ws-root .ws-surfaces { display: flex; flex-direction: column }` (already) and the order of the items: `.ws-surface .tp__tabs { order: 0; flex: none }`, `.ws-frame-perms { order: 1 }` (Task 8), `.ws-surface .tp__body { order: 2; flex: 1; min-height: 0 }`, `.ws-statusbar { order: 3 }` (Task 6).
- `--ws-tab-agent` is bound on the surface root and still inherits through `display: contents` (inheritance follows the DOM tree).
- With cards in the frame (`.ws-surfaces--perms`, Task 8), the host's top joins the cards' inset: `.ws-root .ws-surfaces--perms .ws-surface .tp__host, … .tp__empty { border-top: none; border-top-right-radius: 0 }`.

Values:
- **`.tp__tabs`**: `padding: 0; gap: 4px`.
- **`.tp__tab`**: `padding: 8px 14px; border-radius: 10px 10px 0 0; background: transparent; color: var(--ws-text-muted); opacity: 1; font-size: var(--font-size-base); gap: 8px`.
  - `:hover`: `background: var(--ws-hover); color: var(--ws-text); opacity: 1`.
- **`.tp__tab.tp__tab--active`**: `background: var(--ws-inset); color: var(--ws-text); font-weight: var(--font-weight-semibold); box-shadow: inset 0 2px 0 var(--ws-tab-agent, var(--ws-accent))`.
- **`.tp__tab--exited`**: `color: var(--ws-text-muted)`.
- **`.tp__close`**: `opacity: 0`.
  - `.tp__tab:hover .tp__close, .tp__tab:focus-visible .tp__close`: `opacity: .7`.
  - `.tp__close:hover`: `opacity: 1; background: var(--ws-hover)`.
- **`.tp__new`** (same look as an inactive tab): `padding: 0 12px; background: transparent; color: var(--ws-text-muted); opacity: 1; border-radius: 10px 10px 0 0`.
- **Status marks** (shapes kept):
  - `.tp__status--working`: `background: var(--ws-working)`;
  - `.tp__status--blocked`: `background: var(--ws-waiting-ring); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ws-waiting) 20%, transparent)`;
  - `.tp__status--yourTurn`: `border-color: var(--ws-you); opacity: 1`;
  - `.tp__unread`: `background: var(--ws-accent)`.
- **`.tp__host` and `.tp__empty`**: `inset: 0; padding: 12px 16px 0; background-color: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-radius: 0 var(--ws-radius-frame) var(--ws-radius-frame) var(--ws-radius-frame); --color-text: var(--ws-term-fg)`.
  - `.gw-vt` takes its colour from `var(--color-text)`, which `DomTerminal.syncTheme` reads as the default fg; the default bg is the host's.
  - With the status bar (Task 6), the bottom corners are square: `.ws-root .ws-surfaces--bar .ws-surface .tp__host, … .tp__empty { border-radius: 0 var(--ws-radius-frame) 0 0; border-bottom: none }`.
- **Light**:
  - `[data-theme="light"] .ws-root .ws-surface .tp__host { --gw-vt-ansi: <the 16 colours of Global Constraints> }`;
  - `[data-theme="light"] .ws-root .ws-surface .gw-vt-thumb { background: var(--ws-term-thumb) }`, and `:hover` → `var(--ws-term-thumb-hover)`.
- No `animation` and no `transition` declarations.

- [ ] **Step 1: Write the failing tests.**
  - **`workspaceTheme.scope.test.ts`**: loop the existing cases over `["workspaceTheme.css", "workspaceTerminal.css"]`:
    - `every rule is scoped to the workspace (<file>)`;
    - `only WorkspaceBody.vue imports <file>`;
    - `no pill radius in <file>`.
    - Add `every workspaceTerminal.css rule is under .ws-root .ws-surface` (regex `^(\[data-theme="light"\] )?\.ws-root \.ws-(surface|surfaces--bar)\b`).
    - Add `--gw-vt-ansi is set only under the light theme` (every rule declaring it has a selector starting `[data-theme="light"] .ws-root`).
  - **`workspaceTerminal.test.ts`** (source rules, through the `ruleBodies` helper of the scope test):
    - `the active tab shares the terminal's inset, with the agent line` (`background: var(--ws-inset)` and `box-shadow: inset 0 2px 0 var(--ws-tab-agent, var(--ws-accent))`);
    - `inactive tabs are muted text on the panel, at full opacity`;
    - `close shows on hover or focus only`;
    - `the frame is inset, rounded except where the tab joins`;
    - `the light palette has 16 colours, dark has none`;
    - `no animation or transition`.
    - `the frame stacks tabs, cards, terminal, bar` (source: `display: contents` on `.ws-root .ws-surfaces .ws-surface`; `order` 0 / 1 / 2 / 3 on `.tp__tabs`, `.ws-frame-perms`, `.tp__body`, `.ws-statusbar`).
    - Mount case `hidden surfaces stay hidden`: two tasks with tabs; the unselected task's `.ws-surface` has inline `display: none`, the selected one has none.
    - Mount case (jsdom, shell harness): open a claude tab. The `.ws-surface[data-scope="/r1.worktrees/fix"]` element's `style.getPropertyValue("--ws-tab-agent")` is `var(--ws-agent-claude)`. Open a shell tab, so it becomes active: the value is `var(--ws-agent-shell)`.
  - **`workspaceTheme.contrast.test.ts`**: `every light ANSI colour is at least 4.5:1 on the light terminal` (parse `--gw-vt-ansi` from `workspaceTerminal.css`, 16 values, each against light `--ws-inset`).
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/workspaceTheme.scope.test.ts src/workspace/__tests__/workspaceTerminal.test.ts src/workspace/__tests__/workspaceTheme.contrast.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
  - Also run `pnpm vitest run src/workspace src/components/__tests__/TerminalPanel.test.ts src/__tests__/appMap.test.ts`.
  - Check `git diff --stat -- apps/desktop/src/components`: it must be empty.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTerminal.css apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__/workspaceTheme.scope.test.ts apps/desktop/src/workspace/__tests__/workspaceTerminal.test.ts apps/desktop/src/workspace/__tests__/workspaceTheme.contrast.test.ts`
  - Message: `feat(workspace): agent tabs attached to an inset terminal, light ANSI palette in light`

### Task 6: The status bar — chips under the terminal

**Files:**
- Create: `apps/desktop/src/workspace/SessionStatusBar.vue`
- Modify:
  - `apps/desktop/src/workspace/sessionChrome.ts` (`statusChips`);
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: the bar after the `TerminalSurface` loop inside `.ws-surfaces` (line 1798); the `ws-surfaces--bar` class when it is shown; an async-free static import, since the bar is tiny and in the workspace chunk;
  - `apps/desktop/src/locales/workspace/*.ts` (`statusBar.label`);
  - `apps/desktop/map/domains.mjs` (file + `FATES` entry: `"workspace/SessionStatusBar.vue": { fate: "keep", note: "Session mode: chips under the terminal, what the workspace knows about the active tab.", reviewed: false }`).
- Test: `apps/desktop/src/workspace/__tests__/SessionStatusBar.test.ts`, `apps/desktop/src/workspace/__tests__/WorkspaceStatusBar.test.ts`, more cases in `sessionChrome.test.ts`.

**Interfaces — Consumes:** `tabAgent` (Task 3). Status words come from the existing keys `status.working`, `status.blocked`, `status.yourTurn` and `status.exited` (`locales/workspace/en.ts:56-59`).

**Produces:**
```ts
// sessionChrome.ts
export interface StatusChips {
  /** The active tab's agent, its name, and its status in words ("" for idle / unknown). */
  agent: { type: AgentType; name: string; status: string } | null;
  /** Restore points of the task (Task 7); null while unknown, off, failed or 0. */
  restorePoints: number | null;
}
/** Null when no chip has anything to say (then no bar). */
export function statusChips(i: {
  tab: TerminalTab | null;
  agentName(a: AgentType): string;
  statusWord(s: "working" | "blocked" | "yourTurn" | "exited"): string;
  restorePoints?: number | null;
}): StatusChips | null;
```
```ts
// SessionStatusBar.vue
defineProps<{ chips: StatusChips }>();
defineEmits<{ restore: [] }>(); // used by Task 7
```

Markup: `<div class="ws-statusbar" role="group" :aria-label="tw('statusBar.label')">`. Inside it, `<span v-if="chips.agent" class="ws-statusbar__chip ws-statusbar__agent">` holding `<AgentIcon :agent :size="14" />`, `<span>{{ name }}</span>`, and `<span v-if="status" class="ws-statusbar__status">· {{ status }}</span>`. Nothing else in this task: no placeholder for model, context, pause or stop.

Values:
- `.ws-statusbar`: `display: flex; align-items: center; gap: 10px; flex: none; padding: 8px 12px; background: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-top-color: var(--ws-line); border-radius: 0 0 var(--ws-radius-frame) var(--ws-radius-frame); color: var(--ws-text-muted); font-size: var(--font-size-sm)`.
- `.ws-statusbar__chip`: `display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: var(--ws-radius-sm); background: var(--ws-chip-bg); box-shadow: var(--ws-chip-shadow)`.
- In `WorkspaceBody`: `.ws-surfaces` keeps `flex-direction: column`; `.ws-surface` stays `flex: 1`.

Strings:

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `statusBar.label` | `"Session status"` | `"État de la session"` | `"Estado de la sesión"` | `"Status da sessão"` | `"会话状态"` |

- [ ] **Step 1: Write the failing tests.**
  - `sessionChrome.test.ts`, `statusChips`:
    - `a working claude tab: its agent and "Working"`;
    - `idle or unknown: the name alone`;
    - `exited: "Exited"`;
    - `a shell tab and no restore count: null`;
    - `no tab: null`.
  - `SessionStatusBar.test.ts` (jsdom):
    - `the agent chip shows icon, name and status`;
    - `never offers model, context, pause or stop`: no `button` in the bar when `restorePoints` is null, and its text is only the chip's;
    - `the bar is a labelled group`;
    - source: `.ws-statusbar__chip` has `border-radius: var(--ws-radius-sm)`, no `--radius-pill` or `9999px`.
  - `WorkspaceStatusBar.test.ts` (shell harness):
    - `a shell tab alone has no status bar` (no `.ws-statusbar`; `.ws-surfaces` has no `ws-surfaces--bar` class);
    - `a claude tab gets one, under the terminal` (`.ws-statusbar` is the last child of `.ws-surfaces`; the class is set);
    - `the bar follows the active tab` (switch to the shell tab: the bar goes);
    - `another task's tabs never show in the bar`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/SessionStatusBar.test.ts src/workspace/__tests__/WorkspaceStatusBar.test.ts src/workspace/__tests__/sessionChrome.test.ts`.
- [ ] **Step 3: Implement.** Add the string.
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace src/__tests__/appMap.test.ts` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/SessionStatusBar.vue apps/desktop/src/workspace/sessionChrome.ts apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/locales/workspace apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): status bar of chips under the terminal`

### Task 7: Restore-point count chip (decision 1: built)

**Files:**
- Create: `apps/desktop/src/workspace/useRestoreCount.ts`
- Modify:
  - `apps/desktop/src/workspace/restorePoints.ts` (`restorePointCount`);
  - `apps/desktop/src/workspace/SessionStatusBar.vue` (the chip button);
  - `apps/desktop/src/workspace/WorkspaceBody.vue`: create `useRestoreCount` with `selectedPath`, `() => settings.value.snapshotsEnabled` and `turnCapture.onCaptured` (line 768); call `restoreCount.onRefs()` beside `taskStats.onRefs()` (line 870) and `restoreCount.onFocus()` beside `taskStats.onFocus()` (line 921); pass `restorePoints`; `@restore` opens the restore view (`togglePaneView(path, "restore")` only when `paneViewShown !== "restore"`, beside `toggleRestoreView` at line 825); stop the count's work in the `onBeforeUnmount` at line 1003;
  - `apps/desktop/src/locales/workspace/*.ts` (`statusBar.restoreOne`, `statusBar.restoreOther`);
  - `apps/desktop/map/domains.mjs`.
- Test: `apps/desktop/src/workspace/__tests__/useRestoreCount.test.ts`, more cases in `restorePoints.test.ts` and `SessionStatusBar.test.ts`.

**Interfaces — Consumes:** `snapshotList` (`utils/backend.ts:2583`, already bound by the lazy restore pane, so no new main export) and `groupRestorePoints` (`workspace/restorePoints.ts:28`).

**Produces:**
```ts
// restorePoints.ts
/** The task's agent-turn points: the sum of groupRestorePoints' sessions' points. */
export function restorePointCount(list: readonly SnapshotMeta[], worktreePath: string): number;
// useRestoreCount.ts
export function useRestoreCount(o: {
  selectedPath: Readonly<Ref<string | null>>;
  enabled: () => boolean;
  onCaptured: (cb: (worktreePath: string) => void) => () => void;
  list?: typeof snapshotList;
  now?: () => number;
}): {
  count: Readonly<Ref<number | null>>;
  onRefs(): void;   // the selected task's refs or head changed
  onFocus(): void;  // the window got the focus back
  stop(): void;
};
```
Rules:
- Only the selected task is ever read; one read in flight at most.
- A selection change reads at once. The refs watcher, the window focus and a turn end (a capture for the selected worktree, `samePath`; nothing for another worktree) are targeted requests throttled as the stats reads are: a read less than `STATS_TASK_MIN_AGE_MS` (5 000 ms, `workspace/taskStats.ts`) ago is not repeated at once, it runs once when that age is reached (trailing); a request while a read is in flight reads once more after it.
- Off (Time Machine disabled): nothing is read and the chip is absent; turned on, the next trigger reads.
- A sequence guard drops an answer for a previous selection, and `count` goes to `null` synchronously on a selection change.
- `null` when disabled, when the read fails, or at 0.
- The chip: `<button type="button" class="ws-statusbar__chip ws-statusbar__restore" :aria-label v-tooltip>`, with an inline stroke "history" icon and the number; label and tooltip `twCount(n, "statusBar.restoreOne", "statusBar.restoreOther")`.

Strings:

| Key | en | fr | es | pt-BR | zh-CN |
|---|---|---|---|---|---|
| `statusBar.restoreOne` | `"1 restore point, show"` | `"1 point de restauration, afficher"` | `"1 punto de restauración, mostrar"` | `"1 ponto de restauração, mostrar"` | `"1 个还原点，显示"` |
| `statusBar.restoreOther` | `"{0} restore points, show"` | `"{0} points de restauration, afficher"` | `"{0} puntos de restauración, mostrar"` | `"{0} pontos de restauração, mostrar"` | `"{0} 个还原点，显示"` |

- [ ] **Step 1: Write the failing tests** (fake `list`, as `useRestorePoints.test.ts` does; `effectScope`):
  - `restorePointCount counts this worktree's agent-turn points only`;
  - `reads on selection`;
  - `a capture for the selected task reads again, another task's does not`;
  - `refs, focus and turn ends within 5 s read once, at the 5 s mark` (fake timers: a read at t=0, then `onRefs` at +1 s, `onFocus` at +2 s, a capture at +3 s: no read until +5 000 ms, then exactly one);
  - `a request during a read reads once more after it`;
  - `disabled: no read at all, on any trigger`;
  - `an answer for a previous selection is dropped`;
  - `disabled, failed or 0: null`;
  - `the chip opens the restore view and says how many` (`SessionStatusBar` emits `restore`; aria-label as above);
  - `with a count and a shell tab, the bar shows the restore chip alone`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/useRestoreCount.test.ts src/workspace/__tests__/restorePoints.test.ts src/workspace/__tests__/SessionStatusBar.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `pnpm vitest run src/workspace` and `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/useRestoreCount.ts apps/desktop/src/workspace/restorePoints.ts apps/desktop/src/workspace/SessionStatusBar.vue apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/locales/workspace apps/desktop/map/domains.mjs apps/desktop/src/workspace/__tests__`
  - Message: `feat(workspace): the task's restore points as a status bar chip`

### Task 8: The permission card — warm card in the terminal frame, agent tile, button levels

**Files:**
- Modify:
  - `apps/desktop/src/workspace/PermissionCard.vue`: template at lines 103–163, styles at lines 165–271, new optional prop `agent`;
  - `apps/desktop/src/workspace/workspaceTheme.css`: `.btn.ws-btn--plain`, after the four levels and before `.btn.ws-btn--sm`;
  - `apps/desktop/src/workspace/WorkspaceBody.vue`:
    - `:agent="agentOfRequest(r)"` on the card, where `agentOfRequest` is `tabAgent` of the asking tab (the lookup of `agentNameOf`, line 553);
    - **placement** (decision 2): the cards of `tabRequests` render in one of two places, never both. While `sessionShown && selectedHasTabs`, in `<div v-if="tabRequests.length > 0" class="ws-frame-perms">` inside `.ws-surfaces` (line 1798), after the `TerminalSurface` loop, and `.ws-surfaces` gets the class `ws-surfaces--perms`. Otherwise (Files, Integration, or a Session with no tab yet) in `.ws-perms` (line 1784) as today, its `v-if` gaining `&& !(sessionShown && selectedHasTabs)`;
    - in the frame, a card whose request comes from a tab that is not the task's active tab (`r.tabId !== sessions.activeTabId(r.scope)`) gets `:tab-label="tabLabelOf(r)"` and, through the card's `header` slot, a `btn ws-btn--secondary ws-btn--sm` "Go to tab" button (`tw("perm.goToTab")`, existing key) calling `perm.goTo(r.scope, r.tabId)` (`usePermissionUi.ts:90`), as the Requests panel does (`RequestsPanel.vue:90-97`). A card from the active tab has neither. In `.ws-perms` the existing rule stays (`tab-label` outside Session);
    - the `.ws-perms` rule (line 2054) gets `display: flex; flex-direction: column; gap: 8px; padding: 12px 20px 0`;
  - `apps/desktop/src/workspace/workspaceTerminal.css`: `.ws-root .ws-frame-perms { order: 1; flex: none; display: flex; flex-direction: column; gap: var(--ws-frame-gap); max-height: 50%; overflow-y: auto; padding: 12px 16px var(--ws-frame-gap); background: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-bottom: none; border-radius: 0 var(--ws-radius-frame) 0 0 }` (the first tab joins its square top-left corner, as it joins the host's).
- Test: more cases in `apps/desktop/src/workspace/__tests__/PermissionCard.test.ts` and `workspaceButtons.test.ts`. The existing cases (buttons found by text) pass unchanged, and so do `WorkspaceFilesMode.test.ts` / `WorkspaceIntegrationMode.test.ts` on `.ws-perm`.

**Interfaces — Produces:**
- Prop `agent?: AgentType | null` (absent or null: the shield icon at line 108 stays).
- Class `ws-btn--plain`, used as `class="btn ws-btn--danger ws-btn--plain ws-btn--sm"`: no box, the level's text colour.

Layout, top to bottom:
1. `.ws-perm__title`: the agent tile `.ws-perm__agent` (26 px, `--ws-radius-sm`, `--ws-tile`, `AgentIcon` size 16, `aria-hidden`) or the shield; then `.ws-perm__asks` and `.ws-perm__lines`.
2. The tab line and the summary `pre`.
3. The hints.
4. `.ws-perm__actions`, right-aligned: Deny (`btn ws-btn--danger ws-btn--plain ws-btn--sm`) then Allow (`btn ws-btn--primary ws-btn--sm`).

Other controls:
- The deny flow: Confirm (`btn ws-btn--danger ws-btn--sm`), Cancel (`btn ws-btn--secondary ws-btn--sm`).
- The toggle: `btn ws-btn--link ws-btn--sm ws-perm__toggle`.
- No Always button (none exists). The Allow label stays `perm.allow`, because "Allow once" means nothing without "Always".

Values:
- `.ws-perm`: `gap: 8px; padding: 14px 16px; background: var(--ws-perm-bg); border: 1px solid var(--ws-perm-border); border-radius: var(--ws-radius-frame); color: var(--ws-text)`. Drop `border-bottom` and `--color-warning-soft`.
- `.ws-perm__asks`: `color: var(--ws-perm-title)`.
- `.ws-perm__summary`: `background: transparent; border: none; padding: 0; color: var(--ws-text); font-family: var(--font-mono)`. Its collapsed `max-height` becomes `calc(6 * 1.45em)`.
- `.ws-perm__reason`: `background: var(--ws-inset); border: 1px solid var(--ws-inset-border); border-radius: var(--ws-radius-sm)`.
- `.ws-perm__hint`, `.ws-perm__tab`, `.ws-perm__note`, `.ws-perm__lines`: `color: var(--ws-text-muted)`.
- `.ws-perm__warn`: `color: var(--ws-perm-title)`.
- `.ws-perm__actions`: `justify-content: flex-end; gap: 8px`.
- `.btn.ws-btn--plain`: `background: transparent; border-color: transparent; box-shadow: none`; `:hover:not(:disabled)`: `background: var(--ws-hover)`.

- [ ] **Step 1: Write the failing tests.**
  - `PermissionCard.test.ts`:
    - **`the agent's icon tile when the agent is known`** (`agent: "claude"`: `.ws-perm__agent svg`, `aria-hidden`; without it: `.ws-perm__icon` and no `.ws-perm__agent`).
    - **`Deny comes before Allow; Allow is the only primary`.** The buttons of `.ws-perm__actions` read `[tw("perm.deny"), tw("perm.allow")]`; exactly one `.ws-btn--primary`; Deny has `ws-btn--danger` and `ws-btn--plain`.
    - **`no Always button`.** The button texts are a subset of the card's known labels.
    - **`deny flow: Confirm is a boxed danger, Cancel secondary`.**
    - **`the more-lines toggle is a small link`.**
  - `WorkspaceFramePerms.test.ts` (new, shell harness; requests raised as in `WorkspaceFilesMode.test.ts:323-348`):
    - **`in Session, the card sits in the terminal frame`**: `.ws-surfaces .ws-frame-perms .ws-perm` present, no `.ws-perms`; `.ws-surfaces` has `ws-surfaces--perms`.
    - **`in Files and Integration, the card stays above the content`**: `.ws-perms .ws-perm`, no `.ws-frame-perms`.
    - **`a card from another tab of the task shows in the frame with Go to tab`**: claude tab asks, shell tab active: the card is shown, `.ws-perm__tab` reads `tw("perm.inTab", <claude tab title>)`, and the "Go to tab" button makes the claude tab active.
    - **`a card from the active tab has no tab line and no Go to tab`**.
    - **`typing a deny reason in the frame sends nothing to the terminal`**: Deny, then type `y` and Enter in the reason field: no `terminalWrite` call (spy on the mocked backend), the active tab is unchanged.
    - **`the cards never show twice`** when switching Session → Files → Session.
    - Source rules:
      - `.ws-perm` has `var(--ws-perm-bg)`, `1px solid var(--ws-perm-border)` and `var(--ws-radius-frame)`;
      - the style block does not reference `--color-warning`.
  - `workspaceButtons.test.ts`: **`plain: no box, after every level, before sm`.** The index of `.btn.ws-btn--plain {` is greater than each level's index and smaller than that of `.btn.ws-btn--sm {`; the rule has `background: transparent` and `border-color: transparent`.
- [ ] **Step 2: Run, expect FAIL.** `pnpm vitest run src/workspace/__tests__/PermissionCard.test.ts src/workspace/__tests__/workspaceButtons.test.ts src/workspace/__tests__/WorkspaceFramePerms.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
  - Also run `pnpm vitest run src/workspace/__tests__/RequestsPanel*.test.ts src/workspace/__tests__/WorkspaceFilesMode.test.ts src/workspace/__tests__/WorkspaceIntegrationMode.test.ts src/workspace/__tests__/usePermissionUi.test.ts` (if a `RequestsPanel` test does not exist, run `src/workspace`).
  - Then `pnpm exec vue-tsc --noEmit`.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/PermissionCard.vue apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/workspaceTerminal.css apps/desktop/src/workspace/WorkspaceBody.vue apps/desktop/src/workspace/__tests__/PermissionCard.test.ts apps/desktop/src/workspace/__tests__/workspaceButtons.test.ts apps/desktop/src/workspace/__tests__/WorkspaceFramePerms.test.ts`
  - Message: `feat(workspace): the permission card as a warm card in the terminal frame, Deny then Allow`

### Task 9: Focus rings at the panel edges

Carried from the slice 1–3 review. `.ws-centre` and `.ws-tree-pane` clip with `overflow: hidden` (`WorkspaceBody.vue:2028-2050`). The global ring is 2 px with a 2 px offset (`assets/main.css:308-313`), so a control needs 4 px of room to the panel's inner edge.

Two ways to fix a clipped ring:
- **Room**: for this slice's controls, which the earlier tasks already place at least 4 px in (header 20/24 px, track 4 px, tabs 4/20 px, perms 12/20 px above the content, frame cards 12/16 px inside the 20 px frame, status bar inside the 20 px frame).
- **Inset ring**: for full-width rows of embedded components, which cannot get room without a redesign. Not for filled-accent controls, whose inset ring would vanish on the violet.

**Files:**
- Modify: `apps/desktop/src/workspace/workspaceTheme.css`. One rule, built from what Step 1 finds:
  ```css
  .ws-root .ws-centre :is(<selectors found>):focus-visible,
  .ws-root .ws-tree-pane :is(<selectors found>):focus-visible { outline-offset: -2px; }
  ```
- Test: `apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts`

- [ ] **Step 1: Find the clipped rings.**
  - In `pnpm dev:web` (outside the sandbox), dark then light, open a task with a claude and a shell tab, a pending permission, Files mode, Integration mode, and each pane (Git Tree, PR, restore points).
  - Tab through every control of the centre panel and the pane. List each element whose ring touches the panel edge and is cut, with its class.
  - Expected candidates: the full-width rows of `ChangesList`, the file tree and the restore pane's rows, and the graph list of `GitTreePane`. Check them rather than assume them.
  - Write the list into the task's commit message body.
- [ ] **Step 2: Write the failing test** `workspaceEdgeRoom.test.ts` (source rules):
  - **`this slice's controls keep 4 px from the panel edge`.** Check these values in `WorkspaceBody.vue`: `.ws-centre__head` padding `20px 24px 16px`, `.ws-modes` padding `4px`, `.ws-surfaces` padding `4px 20px 20px`, `.ws-perms` padding `12px 20px 0`. Check that the pane heads keep `padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5)` (`GitTreePane.vue:232`, `PrPane.vue:129`, `RestorePane.vue:171`; `--space-3` is 6 px, `main.css:39`).
  - **`full-width rows get an inset ring`.** The rule exists in `workspaceTheme.css` with the Step 1 selectors, and none of them is `.btn` or `.ws-mode--current`.
- [ ] **Step 3: Run, expect FAIL**, then implement, then **run, expect PASS**: `pnpm vitest run src/workspace/__tests__/workspaceEdgeRoom.test.ts src/workspace/__tests__/workspaceTheme.scope.test.ts`.
- [ ] **Step 4: Recheck live.** Repeat the Step 1 walk: no ring is cut.
- [ ] **Step 5: Commit.**
  - `git add apps/desktop/src/workspace/workspaceTheme.css apps/desktop/src/workspace/__tests__/workspaceEdgeRoom.test.ts`
  - Message: `fix(workspace): focus rings are no longer cut at the panel edges`

### Task 10: The task row's node with an agent icon (verify only)

**Files:** none, unless the check fails. The node `top` was pinned at 14 px (live) and 8 px (archived) in slices 1–3 (ROADMAP "Slices 1–3, as built").

- [ ] **Step 1:** In `pnpm dev:web`, both themes, sidebar at 200 and 260 px, look at a task row with one, and then two, agent icons on line 1 (the claude and codex tabs open), next to a row with none. The node's centre must sit on the name line's centre within 1 px (devtools: compare the node's `getBoundingClientRect()` centre with `.ws-row__label`'s).
- [ ] **Step 2:** Record the result in Task 11's ROADMAP note. If it is off, do **not** fix it here: note the measured offset as a follow-up for the maintainer.

### Task 11: Checks, visual QA in both themes, bundle, docs

**Files:**
- Modify:
  - `apps/desktop/perf/bundle-check.mjs` (only `total_max_kb` and its history line, if over);
  - `ROADMAP.md` (the slice-4 bullet of the "workspace's own visual language" block, `ROADMAP.md:313`, marked done with date, decisions, figures and QA owed);
  - `CHANGELOG.md` (`[Unreleased]`, under the workspace preview entry).

- [ ] **Step 1: Checks.** `pnpm exec vue-tsc --noEmit` must give no error (this proves the five dictionaries). `pnpm vitest run` (the whole desktop suite) must pass.
- [ ] **Step 2: Bundle and shared code.**
  - `pnpm build && node perf/bundle-check.mjs`.
  - Main's bytes do not exceed Task 1's baseline by more than Task 2's measured growth; if Task 2 raised `main_max_kb`, the check passes at the raised figure.
  - Main CSS has exactly the baseline byte size, and `grep -l -- '--ws-\|--gw-vt-ansi' dist/assets/index-*.css` lists nothing.
  - Total: if it is above the current `total_max_kb` (5315), set it to the measured figure with a `2026-12-1x (v4 visual language, slice 4)` history line.
  - `git diff v4 --stat -- apps/desktop/src/components` is empty.
  - Report all the figures.
- [ ] **Step 3: `dev:web` QA.**
  - Setup: `pnpm dev:web` outside the sandbox, the workspace preview on, `devlint/gitwant-git-tests` open (seeded through `localStorage`), a linked worktree with changes, a Claude Code session plus a shell tab, a pending permission request.
  - Do it in **dark** and then **light**, side by side with `session-c-v3.html` / `session-v3-light-5.html`.
  - **Header:**
    - agent tile, title in mono 19 px, subtitle with the ahead count, faint violet halo;
    - the tile is absent on a task with only a shell.
  - **Mode path:**
    - track, chevrons and filled segment with glow;
    - the Files counter equals Files mode's "Changed N" for the same task and is absent on a clean task;
    - keyboard: arrows, Home/End and the mode chords all work.
  - **Tabs:**
    - the active tab is joined to the terminal, with the agent-coloured top line (claude orange, shell muted);
    - inactive tabs are muted, and close shows on hover;
    - status marks: blue working, amber/brown needs-an-answer diamond, violet your-turn ring;
    - light: the tab and the terminal are light.
  - **Terminal:**
    - inset frame, 12 px radius, the top-left corner square where the first tab joins;
    - light: `ls --color`, `git log --oneline --decorate --color` and `printf '\e[3%dmX\e[1;3%dmB ' {0..7}` all readable; the scrollbar thumb is visible;
    - switch the theme while Claude Code is working: ANSI colours follow, truecolor text keeps its colours, nothing is typed into or sent to the agent.
  - **Status bar:**
    - chips under the terminal;
    - nothing for a shell tab;
    - no model, context, warning, pause or stop anywhere;
    - with Task 7 built: the restore chip counts as the restore pane lists and opens it.
  - **Permission card:**
    - in Session, inside the terminal frame under the tabs, the terminal shorter below it and refitted (no cut row);
    - a request from a tab that is not shown: the card is still in the frame, names its tab, and "Go to tab" brings that tab up;
    - typing a deny reason sends nothing to the terminal;
    - warm card, agent tile, command in mono, Deny (red text) and then Allow (violet);
    - Allow still ignores a click during its arm delay, and a long command must be expanded first;
    - the card in Files mode names its tab;
    - the Requests panel's cards are still usable.
  - **Classic interface** (Settings, then back to classic): its terminal panel looks and colours as before in both themes.
  - **Reduced motion** (macOS setting on): nothing new moves, and the tab's working pulse stops.
  - **Contrast spot-checks** with the devtools picker: inactive tab text, chips, the light permission card's title and hints, the light ANSI red/yellow.
  - Keep screenshots of each theme for the report.
- [ ] **Step 4: Docs.**
  - Update `ROADMAP.md`: slice 4 done, with the maintainer's decisions vs my calls, the figures, Task 9's list, Task 10's result, and the QA owed (Tauri packaged on macOS, Windows, Linux; live Claude Code permission flow in Tauri).
  - Update `CHANGELOG.md`.
  - Commit: `git add ROADMAP.md CHANGELOG.md apps/desktop/perf/bundle-check.mjs`, message `docs(v4): visual language, centre header, tabs, terminal and status bar`.

## Decisions (maintainer, 2026-12-14)

On the plan's open questions:
1. **Restore-point count chip: built** (Task 7). One `snapshot_list` read for the selected task, throttled as the stats reads are, refreshed on selection, refs, window focus and turn end; left out when Time Machine is off or the count is unknown (and when the read failed, and at 0).
2. **Permission card in Session mode: inside the terminal frame**, under the tabs and above the terminal content, within the inset frame, as in the mockup. Every card of the selected task shows there whatever tab is active; a card from a tab that is not shown names its tab and offers "Go to tab". In Files and Integration modes the card keeps its place above the content. (Tasks 5 and 8.)
3. **Main bundle: if the light palette tips main over 1024 KB, raise `main_max_kb` to the measured figure** with a history line. The light palette is not dropped. (Task 2 Step 5, Task 11 Step 2.)
4. **Agent colours in light: darker variants**, light theme only, reaching 3:1 on the light terminal and tab ground and on the panel, pinned in the contrast test: Claude `#c2613f`, Codex `#5b7cf0`, Antigravity `#3b78e7`; dark keeps the marks' colours. (Task 1.)

On the spec's contradictions:
- **Mode track:** follows the mockups' colours (`#0c0c12` dark, `#f3f1fa` light), not the inset the spec names.
- **Permission button label:** stays "Allow" (`perm.allow`). "Allow once" means nothing without an "Always", which does not exist.
- **Theme switch while an agent runs:** the terminal keeps re-reading its colours on a theme switch, as `DomTerminal` already does for the default fg/bg, and now for the ANSI palette too. Truecolor output keeps its colours; nothing is sent to the agent.
- **Chevrons:** pinned to the idle colour (`#6e6e88` / `#86829f`), so they reach 3:1; the mockups' values were 1.75 / 1.50:1.

## Calls made in this plan (builder's, for the maintainer's review)

- **The light ANSI palette is passed as a CSS custom property** (`--gw-vt-ansi`) that `DomTerminal` reads on its host, not as a constructor option, so `TerminalSurface.vue` stays untouched.
- **The active tab's agent colour comes from `--ws-tab-agent`,** bound by `WorkspaceBody` on each surface. No class hook is added to the shared tab strip.
- **The frame hosts the cards through `display: contents` and `order`,** not a slot in `TerminalSurface`: no shared change, and a card's keystrokes never pass through the terminal surface's handlers.
- **The Files counter uses the waiting counter colours,** as in the mockups. On the filled segment it is a dark violet square with white text.
- **The status bar's agent chip** shows the active tab's agent and status in words, with the existing strings. A shell tab with no restore count gets no bar.
- **The header tile shows the active tab's agent,** falling back to the task's deciding agent tab, then its first live agent.
