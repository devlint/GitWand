# v4 — One button system (design)

Date: 2026-12-22. Branch: `v4` (read at `fa48edbe`). Status: **slice 0 kept for 4.0 by
the maintainer (2026-12-28) and built 2026-12-30; the rest is a draft, after 4.0.**

Source: `ROADMAP.md`, "v4.0.0 — The workspace", **Regroup**: "Design: one button system
(2026-11-24, from the v3.14 GitHub QA)", and, where it touches buttons, "One surface per
flow, as a rule". Also closes the open follow-up of the visual language: "One disabled
style for the workspace's button levels (colour, not opacity), across all slices."

## Why

The roadmap line was written on 2026-11-24, before the workspace existed. It counts "~70
components" on `.btn` and "~119 component-local button classes". Recounted on `v4` today
(method below): **986 `<button>` elements in 131 components, 144 local button-class
definitions in 61 files**, and now **three** systems instead of two:

- `.btn` + `.btn--*` in `assets/main.css` (the classic vocabulary);
- `.btn.ws-btn--{primary,secondary,link,danger,plain,sm}` in
  `workspace/workspaceTheme.css` (the four levels decided 2026-12-14, visual-language
  spec, "Buttons (four levels)");
- `.bm-btn` + `--ghost/--primary/--danger` in the unscoped `<style>` of
  `components/BaseModal.vue`, the most used of the three (218 buttons).

The drift the roadmap describes is measurable: the 133 local classes of the classic
components use **41 distinct paddings and 15 distinct radius values**; 100 of them have no
`:disabled` rule at all, and the 33 that do use five different opacities (0.3, 0.35, 0.4,
0.5, 0.7); four are pills, which `apps/desktop/src/CLAUDE.md` forbids. Seven components
each re-invented "a small modal button" (`crm-btn-compact`, `sfm-btn-compact`,
`hp-btn-sm`, `tp-btn-sm`, `sm-btn-sm`, `wp-btn-sm`, `ap-btn-sm`).

The workspace makes it worse in one specific way: it mounts 49 classic components
(PR view, diff, editor, settings, rail windows), and their local button classes sit next
to `ws-btn` levels on the same screen. `workspaceFiles.css` already restyles five of
those local classes a second time (`fe__action-btn`, `fe__seg-btn`, `diff-mode-btn`,
`diff-nav-btn`, `diff-history-btn`): every shared component costs two definitions.

## Inventory (2026-12-22, `v4` at `fa48edbe`)

**How it was obtained.** A Node script over `apps/desktop/src/**/*.{vue,css}`, tests
excluded (149 `.vue`, 6 `.css`). It was run from a scratch directory and is not in the
repository; slice 0 commits it (see "Shape of the code"), so the figures below are the
ones to reproduce. (The two scripts as run, `inv2.mjs` and `inv3.mjs`, are kept beside
this draft until then.)

- *Local button class*: a class in a selector of a `<style>` block or a `.css` file whose
  block or element name ends in `btn` or `button` (optionally followed by `-sm`, `-xs`,
  `-inline`, `-compact`, `-secondary`, `-remove`, `-delete`, `-primary`, `-danger`,
  `-ghost`), counted once per file with its `--modifier`s folded in; `.btn*`, `.ws-btn--*`
  and `.bm-btn*` excluded. Children (`…-btn__label`), containers (`…-buttons`) and
  `btn-spinner` are not counted.
- *Buttons*: `<button …>` tags of the `<template>`, parsed with quoted attributes (a
  naive `[^>]*` stops at `=>`), classified by the tokens of `class` and `:class`.
- *Mounted by the workspace*: classic `.vue` files reachable from `workspace/**` through
  static and dynamic imports, transitively.
- *Fate*: `FATES` in `apps/desktop/map/domains.mjs` (79 keep, 40 rehome, 19 replace,
  11 remove). **All 149 entries are `reviewed: false`**, and many notes begin with
  "Guess:". The fates are used here to order work, not to delete anything.

**Buttons by what styles them**

| Where | Files with buttons | `<button>` | `.btn` | of which `ws-btn--*` | `.bm-btn` | local button class | other class | no class |
|---|---|---|---|---|---|---|---|---|
| `workspace/` | 34 | 160 | 101 | 68 | 25 | 5 | 29 | 0 |
| classic, keep | — | 148 | 7 | 0 | 40 | 43 | 56 | 2 |
| classic, rehome | — | 390 | 38 | 0 | 74 | 163 | 113 | 2 |
| classic, replace | — | 233 | 16 | 0 | 67 | 52 | 97 | 1 |
| classic, remove | — | 55 | 7 | 0 | 12 | 19 | 17 | 0 |
| **Total** | 131 | **986** | **169** (46 files) | 68 (21 files) | **218** (47 files) | **282** | **312** | 5 |

"Other class" is a `<button>` styled by a class not named as a button: rows, tabs, menu
items, chips, tiles. They are not buttons in the design sense and are out of scope, except
where a batch finds one that is (see D8).

**Local button-class definitions (144)**

| Group | Files defining | Definitions | Fate of the work |
|---|---|---|---|
| keep or rehome, **mounted by the workspace today** | 26 | **73** | migrate (slices 3–5) |
| keep or rehome, not mounted yet | 14 | 22 | migrate when the view is rehomed, by that slice |
| replace or remove, not mounted | 13 | 32 | **not migrated**: frozen by the guard |
| replace, but mounted today (`MergeEditor` 4, `ResolutionPreviewPanel` 1, `WorktreeManager` 1) | 3 | 6 | not migrated; goes with the v4.1 merge surface |
| `workspace/*.vue` (`RunView` `ws-runview__btn`, `FilesMode` `fm__seg-btn`) | 2 | 2 | migrate (slice 1) |
| `workspace/*.css` restyling shared classes | 2 | 8 | deleted as their targets migrate |
| `assets/main.css` (`aic-btn`) | 1 | 1 | slice 3 |

Largest holders among the 73: `SettingsPanel` 10, `PrDetailView` 7, `DiffViewer` 7,
`SettingsMcpTab` 6, `PrInlineDiff` 5, `PrCommentThread` 4, `SettingsAccountsTab` 4,
`StashManager` 4. Largest among the 38 not migrated: `RepoSidebar` 8, `CherryPickPanel` 4,
`MergeEditor` 4, `App.vue` 3, `WorkspacePanel` 3.

**Shape of the 133 classic definitions** (heuristic on the base rule: name, fixed
width/height, background, border; a first sort, each batch confirms it by eye):
filled 35, outlined 37, no box (ghost or link) 24, fixed-box icon 22, segment or toggle 9,
AI 6.

**Other facts the script found**

- Modifier mentions in templates: classic `btn--ai` 18, `--sm` 16, `--secondary` 15,
  `--ghost` 14, `--primary` 12, `--icon` 5, `--xs` 4, `--sync` 3, `--danger` 2,
  `--success` 1; workspace `ws-btn--sm` 63, `ws-btn--secondary` 40, `btn--icon` 25,
  `ws-btn--primary` 11, `ws-btn--link` 9, `btn--ghost` 7, `btn--sm` 7, `ws-btn--danger` 5.
- Dead in `main.css`: `.btn--pill`, `.btn--lg`, `.btn--ai-solid` have no use in any
  template or script.
- `bm-btn--sm` is used once (`WorktreeManager.vue:468`) and defined nowhere.
- Scoped styles that restyle the global classes: eight classic files hold selectors on
  `.btn`/`.btn--*` (`AppHeader` 10, `CherryPickPanel` 3, `PrCreateView` 3, `PrDetailView` 3,
  `ReleaseNotesModal` 3, `DashboardView` 2, `MergeEditor` 2, `SettingsPanel` 1), two
  workspace files (`ToolRail` 2, `SessionStatusBar` 1); two files touch `.bm-btn`
  (`WorktreeManager` `.bm-btn--active`; `header/BranchSelector`
  `.bs-create-split > .bm-btn:not(:last-child)`, an ancestor-prefixed `.bm-btn` selector of
  the kind AGENTS.md warns about, harmless today because it only sets radius).
- `.bm-btn` outside a `BaseModal`: `workspace/BotList.vue` (3 buttons),
  `AutomationsPanel.vue` (2), `BranchNameField.vue` (1).
- Pills: `FolderPicker` `fp-nav-btn` and `fp-btn`, `StashManager` `sm-btn`,
  `header/SearchTrigger` `search-btn`.

**Against the roadmap's figures.** "~119 local classes" is now 144 by this method (133
classic). "~70 components on `.btn`" cannot be reproduced: 46 files have a `<button>`
with the `btn` token (20 classic, 26 workspace); 89 files use `.btn` or `.bm-btn`. The
roadmap's method is not recorded, so the two dates are not comparable; the roadmap line
should carry the new figures and this method.

## Goals

1. **One vocabulary**: `.btn` plus a level and a size, the same class names in classic
   and workspace code. A shared component writes its buttons once.
2. **Two skins of that vocabulary, one per interface**: the classic look stays as it is;
   inside `.ws-root` / `.ws-modal` the same names draw the workspace levels.
3. **`.bm-btn` keeps its name and its AGENTS.md rule** and becomes a thin layer on the
   same tokens, so a dialog's primary and a pane's primary are the same button.
4. Migrate the 73 definitions the workspace shows today, plus the 2 workspace-owned ones,
   in batches a person can review, each with before/after captures in dark and light.
5. A guard: a new local button class, or a scoped rule on `.btn`/`.bm-btn`, fails a test.
6. No pixel moves unless the batch declares it.

## Non-goals

- Migrating components whose fate is replace or remove (38 definitions, 288 buttons).
- Rows, tabs, menu items, chips and tiles that happen to be `<button>` elements.
- A `<GwButton>` component (rejected again below).
- Any change to component logic, props, events, or to the backend. No Tauri command, no
  dev-server route, no registry or parity entry: this spec is CSS and class attributes.
- Redesigning the classic interface. Its look changes only where two classic buttons that
  were meant to be the same level differ, and then only as a declared delta.

## Anti-goals

- No ancestor-prefixed `.bm-btn` selector, ever (AGENTS.md "Modal CSS").
- No pill, in either skin.
- No rule that reaches workspace look from the main chunk: the workspace skin lives in
  `workspaceTheme.css`, loaded with the lazy workspace.
- No "temporary" alias left behind: a class is renamed in the batch that touches it or it
  stays on the guard's list.

## Approaches considered

**1. One vocabulary, skinned by root (recommended).** `.btn--primary`, `--secondary`,
`--ghost`, `--link`, `--danger`, `--icon`, `--sm`, `--xs`, `--ai` are the only level and
size names. `main.css` keeps the classic skin. `workspaceTheme.css` gives the same names
their workspace look under `.ws-root` and `.ws-modal`, with the rules that exist today
for `.btn.ws-btn--*`. Shared components migrate their local classes to these names and
get both skins for free; `workspaceFiles.css`'s second definitions disappear.
`ws-btn--*` is then a second name for the same rule and is renamed away last (D2).
Cost: 73 + 2 definitions to map, and a careful first slice, because the workspace already
contains 39 mentions of classic modifiers (`btn--icon` 25, `btn--ghost` 7, `btn--sm` 7)
that today draw the classic look with remapped tokens.

**2. Keep the vocabularies apart; restyle shared components from workspace CSS.** This is
what `workspaceFiles.css` does today. No shared file changes, so no classic risk. But the
local classes stay, each with a second definition, the count grows with every rehomed
view, and the roadmap line ("map each to a `.btn` variant") is not met. Rejected.

**3. A `<GwButton level size>` component.** One place for markup, ARIA and loading
states. Rejected by the visual-language spec ("Implemented as workspace variants of the
global `.btn` (no new component), so focus rings and disabled states stay shared"), and
986 call sites would change shape instead of one attribute. It also would not reach
`<a>` and `<label>` styled as buttons.

## Design

### What exists and is reused

- `.btn` and its variants, `assets/main.css` (from `.btn {` to `.btn.btn--ai…`); the
  global `button:focus-visible` ring just above it.
- The workspace levels, `workspace/workspaceTheme.css` (`.btn.ws-btn--primary` …
  `.btn.ws-btn--link.ws-btn--sm`), their variables (`--ws-btn-secondary-*`,
  `--ws-radius-btn` 8 px, `--ws-radius-sm` 7 px), and the token remap under
  `.ws-root, .ws-modal` (`--color-accent: var(--ws-accent)` …), which already recolours
  classic rules inside the workspace.
- `.bm-btn` in `BaseModal.vue`'s unscoped `<style>`, including its neutral disabled state
  for the three levels (`.bm-btn--primary:disabled, …` : muted fill, muted text,
  `opacity: 1`), which is exactly the "colour, not opacity" the workspace follow-up asks.
- `MODAL_SCOPE_KEY` (`utils/modalScope`) and the `ws-modal` class `BaseModal` puts on its
  overlay and panel when a dialog is opened from the workspace.
- The CSS-source test helpers `workspace/__tests__/cssRules.ts` (`strip`, `selectors`,
  `splitSelectorList`, `ruleBodies`), and the two existing guards built on them:
  `workspaceTheme.scope.test.ts` (every workspace rule under `.ws-root`, `.ws-modal` or
  `.btn.ws-btn--*`) and `workspaceButtons.test.ts` (the levels' declarations and order).

### Decisions

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

**D1. `.btn` is the base and the only one.** Layout, focus ring and the pressed nudge
stay on `.btn`. Every level is a single-class modifier of specificity (0,1,0) in the
classic skin, as today.

**D2. Level names** (final, both skins):

| Name | Classic skin (`main.css`) | Workspace skin | Today |
|---|---|---|---|
| `btn--primary` | accent fill | accent fill, glow, 8 px | `ws-btn--primary` |
| `btn--secondary` | tertiary fill | translucent fill + 1 px border | `ws-btn--secondary` |
| `btn--ghost` | no box, muted text, hover fill | same, workspace hover | classic only |
| `btn--link` | **new in classic**: accent text, no box, underline on hover | violet text, no box | `ws-btn--link` |
| `btn--danger` | red fill | red-tinted fill + border | `ws-btn--danger` |
| `btn--icon` | 32 px box | 32 px box; `btn--icon.btn--sm` 24 px (new) | classic only |
| `btn--ai` | unchanged, single source | unchanged | classic only |
| `btn--sm`, `btn--xs` | unchanged | `--sm` = today's `ws-btn--sm` (4px 10px, 7 px) | both |

`ws-btn--plain` (a level's text with no box; one use, the permission card's Deny) becomes
`btn--plain`, workspace skin only. `btn--success` (one use, `BisectBanner`) and
`btn--sync` (the classic header, fate replace) stay classic-only and frozen. The dead
`btn--pill`, `btn--lg`, `btn--ai-solid` are deleted in slice 0.

The workspace skin is written as
`:is(.ws-root, .ws-modal) .btn--primary, .btn.ws-btn--primary { … }`: both selectors are
(0,2,0), so nothing changes for the 129 existing `ws-btn--*` mentions while shared
components move. The last slice renames `ws-btn--X` to `btn--X` in workspace files and
drops the second selector. *(Whether to do that rename is a maintainer decision, below.)*

**D3. `.bm-btn` survives, as a dialog-footer layer, fed by variables.** 218 buttons in
47 files and an AGENTS.md rule make a rename pure churn. Instead `.bm-btn` and its three
modifiers read custom properties with today's values as fallbacks
(`border-radius: var(--bm-btn-radius, var(--radius-md))`, likewise padding, the primary's
shadow, the ghost's border). In classic nothing is set, so nothing moves. `.ws-modal`
sets those properties to the workspace levels' values in `workspaceTheme.css`. No
selector mentions `.bm-btn` under an ancestor, so the specificity rule holds as written.
`bm-btn--ghost` maps to the workspace **secondary** (it has a border and sits beside a
primary), not to `btn--ghost`.

**D4. `.bm-btn` is for a `BaseModal` slot only.** The 6 uses outside one (`BotList` 3,
`AutomationsPanel` 2, `BranchNameField` 1) move to `.btn` levels. This is where "One
surface per flow" applies: when v4.1 turns a chain of modals into one stepped screen, the
footer buttons leave the modal, and they must already have a `.btn` equivalent that looks
the same. D3 guarantees that equivalence; this spec does not convert any flow.

**D5. One small modal button.** `bm-btn--sm` gets a definition in `BaseModal.vue`
(single class, after the levels, as `ws-btn--sm` is ordered today) and replaces the seven
local re-inventions listed in "Why". Their paddings differ; the chosen value is a
declared delta of slice 2.

**D6. Disabled is colour, not opacity, in the workspace skin.** The workspace levels take
the neutral disabled state `.bm-btn` already has (muted fill and text, border kept,
no glow, `opacity: 1`), replacing the inherited `.btn:disabled { opacity: 0.4 }`. This
is an intended visual change across every workspace slice, and it reverses the comment at
the head of the levels in `workspaceTheme.css` ("Deliberate: the levels keep the shared
`.btn:disabled` look") and the `workspaceButtons.test.ts` case "no level sets opacity or
outline". The roadmap lists it as an open follow-up, not as decided: see the decisions.
The classic skin keeps opacity.

**D7. Two shapes that are not levels get one class each, not a `.btn` variant.**
- *Segmented control*: `.seg` / `.seg__btn` (track, pressed segment by
  `aria-checked`/`aria-pressed`), replacing `fe__seg-btn`, `fm__seg-btn`, `diff-mode-btn`,
  `cdv-mode-btn`, `idv-mode-btn` and the like (9 definitions).
- *Dense-row icon action* is `btn btn--icon btn--sm` (D2), replacing the 22 fixed-box
  definitions (`pls-icon-btn`, `aup-icon-btn`, `cg-filter-icon-btn`, `icon-btn`, …).
These are the "justify a new one" cases of the roadmap line. Split buttons keep their
frame from the shared AI split-button work of v3.12.2 and are not redefined here.

**D8. What a batch does to one local class.** (a) Find the level and size it is closest
to; (b) replace the class in the template, keeping the old name only if a test, a
`:deep()` or a parent layout rule selects it, and then with **no paint declarations**
left on it (margin, flex, grid placement only); (c) delete its paint rules; (d) list the
resulting computed-style deltas in the batch note. A class that fits no level is not
forced: it stays on the guard's list with a one-line reason, and the batch says so.

**D9. Classic look under migration.** A shared component's button will usually move by a
pixel or two when 41 paddings become four. That is the point of the item, but the classic
interface is otherwise frozen, so the rule is: **every delta is declared, and none is
larger than the batch says.** Where the classic look of a local class has no classic
level near it (for example a 3 px-padded outlined chip-button), the batch adds nothing to
`main.css`; it leaves the class and records it (D8).

**D10. The guard is a ratchet with a committed list.** `buttonSystem.test.ts` computes
the inventory from source and compares it to `buttonSystem.allow.json`
(`{ "<file>": ["class", …] }`, plus the files allowed a scoped selector on `.btn` or
`.bm-btn`). It fails when a file defines a button class that is not listed, **and** when
a listed class no longer exists, so the list can only shrink and never goes stale. It
also fails on: a pill radius on any listed or global button class; a `.bm-btn` selector
with an ancestor or a combinator before it; a `ws-btn--` mention outside `workspace/`.
Stated limit: it recognises button classes by name. A button styled through
`.foo__action` passes; that is caught by review and by D11, and the test file says so.

**D11. Evidence per batch: captures and a computed-style diff.** No screenshot harness
exists in `apps/desktop` (no script in `package.json`, nothing under `scripts/` or
`perf/`). Each batch therefore fixes a list of surfaces and, for each, in dark and light,
at one window size, before and after: a capture, and a JSON dump of the computed
`padding`, `border`, `border-radius`, `background-color`, `color`, `font-size`,
`font-weight`, `box-shadow`, `width` and `height` of every `<button>` and `.btn` on the
surface, keyed by a stable path. The dump's diff must equal the batch's declared deltas;
for slice 0 it must be empty. Hover, focus, active and disabled are not in a computed
dump: the batch captures them by hand for one button per level touched.

### Shape of the code

- `apps/desktop/scripts/button-inventory.mjs` — the inventory script of this spec,
  printing the tables above (`--json` for the guard's baseline). Not bundled.
- `apps/desktop/src/__tests__/buttonSystem.test.ts` and `buttonSystem.allow.json`.
  Node-environment vitest, as the other source-reading tests. Whether a test and a JSON
  file need a `map/domains.mjs` entry is for the builder to check against
  `appMap.test.ts`.
- `assets/main.css`: `.btn--link` added, three dead variants removed, nothing else in
  slice 0–1. The main chunk's CSS must not grow over the whole item: each shared
  component loses more scoped CSS than `main.css` gains. `pnpm bundle-check`
  (`perf/bundle-check.mjs`) is the measure.
- `workspace/workspaceTheme.css`: the skin selectors of D2, the `--bm-btn-*` values under
  `.ws-modal` (D3), the disabled state (D6). `workspaceTheme.scope.test.ts` already
  accepts all three selector shapes; `workspaceButtons.test.ts` is updated for the new
  selector text and for D6.
- `components/BaseModal.vue`: variables with fallbacks, `.bm-btn--sm`.
- `workspace/workspaceFiles.css`: its 5 button restyles are deleted as slice 3 lands.
- No new strings, so no dictionary change. No settings field.

### Failure and edge cases

- **A dialog opened from the workspace but teleported to `body`**: outside `.ws-root`,
  inside `.ws-modal`. The skin covers both roots for that reason; a `.btn` inside a
  workspace dialog body (not the footer) gets the workspace level.
- **A classic component mounted in a pane *and* in the classic window at once** (the PR
  view): same markup, two skins, no shared state. The capture list of its batch includes
  both.
- **Embedded `BaseModal`** (`scope === "embedded"`, the rail windows in the right column):
  it is inside `.ws-root` and has no `ws-modal` class. The `--bm-btn-*` values must be
  set on `.ws-root` as well, or the six rail windows keep classic footers. To verify in
  slice 2 on all six.
- **Specificity ties.** The workspace skin is (0,2,0); a scoped local rule
  `.pdv-btn[data-v-…]` is (0,2,0) too and wins by order in some chunks, loses in others.
  This is why D8 removes paint from a kept local class in the same batch instead of
  relying on the cascade.
- **`:deep(.btn)` and test selectors.** Tests that query a local class
  (`.find(".pcv-btn")`) break on rename; D8(b) keeps the name as a hook when a test or a
  parent uses it. The 8 + 2 files with scoped selectors on `.btn` are each read before
  their batch.
- **`btn--icon` in the workspace** (25 uses, `ToolRail` and `SessionStatusBar` restyle it
  locally): slice 1 must show an empty computed diff for these, or declare the delta.
- **A disabled button that must stay readable** (the rail's refused actions are already
  muted by colour with `opacity: 1`): D6 makes that the rule instead of the exception;
  the two local rules become redundant and are removed.

### By agent and by OS

Nothing differs by agent (Claude Code, Codex, OpenCode, Vibe): no button here knows which
agent runs. By OS: the app renders in WKWebView (macOS), WebView2 (Windows) and WebKitGTK
(Linux); `dev:web` captures are Chromium. `:is()` and `color-mix()` are already used in
shipped CSS, so no new CSS feature is introduced. Text metrics differ per platform, so a
button's width in a capture is not comparable across OSes; the computed diff (D11) is
taken before and after on the same engine. Windows forced-colours mode is not handled
today and is not taken on here.

## Constraints

- AGENTS.md: `.bm-btn` single-class specificity; Composition API; no hardcoded text;
  workspace code lazy, main chunk does not grow.
- `apps/desktop/src/CLAUDE.md`: no pill.
- The classic interface is unchanged unless a batch declares the delta (D9).
- Shared components are edited, which earlier visual-language slices avoided on purpose
  ("shared components unchanged"). This item is the one that requires it.

## Slices

0. **Inventory and guard.** Script, test, allowlist at today's 144; delete the three dead
   variants; define nothing new. Computed diff empty everywhere. To land early: every other
   spec of this day adds workspace components (panes, strips, dialogs), and from this slice
   on a new local button class in any of them fails the test.
   _As built (2026-12-30)._ `scripts/button-inventory.mjs` finds the 144 definitions in 61
   files of `fa48edbe` again (985 `<button>`, not 986); `v4` now has 142 in 61 files and 1011
   `<button>`. The allowlist has four parts: `classes`, `restyles` (each rule on `.btn` or
   `.bm-btn` outside its home, by selector), `prefixed`, `pills`. The two scripts this draft
   mentions were not found again; this one replaces them.
1. **Vocabulary in the workspace.** Skin selectors (D2), `btn--link` in classic,
   `btn--icon.btn--sm`; `RunView`'s `ws-runview__btn` and `FilesMode`'s segment (D7);
   `BotList` off `.bm-btn` (D4); the 34 workspace buttons with no button class audited
   (most are rows). D6 if approved, as its own commit with its own captures.
2. **Dialogs.** `--bm-btn-*` (D3), `.bm-btn--sm` and the seven compact classes (D5),
   `AutomationsPanel` and `BranchNameField` (D4), the two scoped `.bm-btn` selectors.
   Captures: one confirm, one form dialog, one danger dialog, the six rail windows.
3. **Diff and files** (mounted): `DiffViewer` 7, `FileEditorArea` 2, `CommitDiffViewer` 2,
   `TerminalSurface` 1, `AiContextButton`/`aic-btn`; delete `workspaceFiles.css`'s five.
4. **PR** (mounted): `PrDetailView` 7, `PrInlineDiff` 5, `PrCommentThread` 4,
   `PrReactions` 2, `PrIntelligencePanel` 1, `CommitGraph` 2, `RemoteImagesNotice`,
   `LlmTracePanel`, `TokenMergePanel`.
5. **Settings and rail windows** (mounted): `SettingsPanel` 10, `SettingsMcpTab` 6,
   `SettingsAccountsTab` 4, `StashManager` 4 (and its pill), `TagsPanel`, `HooksPanel`,
   `FolderPicker` (two pills), `ReleaseNotesModal`, `ModalCloseButton`.
   `2026-12-22-v4-internals-rebuild-design.md` S6 cuts `SettingsPanel.vue` into sections: one after the
   other, whichever is first.
6. **Rename `ws-btn--*` to `btn--*`** (if approved): mechanical, 129 mentions in 21
   files plus tests; computed diff empty.

After slice 5 the allowlist holds the 22 not-yet-mounted keep/rehome definitions and the
38 replace/remove ones: 60 at most, each leaving with its component's rehoming or
removal.

## Left to the builder

- The exact level for each of the 75 classes (the shape table is a first sort).
- The `--bm-btn-*` names and which declarations need one.
- The `.seg` class names, and whether the segment track is one rule or two skins.
- The stable key of the computed-style dump, the window size, and where the script that
  takes it lives (a page-evaluated snippet is enough; it is not shipped).
- Whether kept hook classes are renamed `js-…`-style or left as they are.

## Tests

- `buttonSystem.test.ts`: the five failures of D10, each with a fixture string (a new
  class is refused; a stale entry is refused; a pill is refused; `.x .bm-btn` and
  `.x > .bm-btn` are refused while `.bm-btn--sm` and `.bm-btn:disabled` pass; look-alike
  names such as `.submit-button-row` and `.btn-spinner` are not counted).
- `workspaceButtons.test.ts`: each level reachable by both selectors (until slice 6);
  order kept (`--plain` after the levels, `--sm` last); the disabled rule after the
  levels, with `opacity: 1` (D6).
- A `BaseModal` source test: every `--bm-btn-*` use has a fallback; no `.bm-btn` selector
  has an ancestor (also in the guard, kept here because AGENTS.md names this file).
- Existing component tests keep passing with unchanged selectors or are updated in the
  same batch; no test is deleted to make a rename pass.

## QA owed

**dev:web**, per slice, dark then light, with the repository injected through
localStorage as usual: the slice's surface list, before and after, captures plus the
computed diff (D11); hover, focus-visible, pressed and disabled by hand for one button
per level touched; keyboard focus order unchanged on each surface; the classic window of
every shared component touched, in both themes.

**Tauri**, once after slice 2 and once after slice 5: the same surfaces on macOS
(WKWebView), with attention to the glow and the 1 px borders at non-integer scale; a
workspace dialog and an embedded rail window side by side; Windows and Linux when a
build is next made for another reason (the standing debt of the v4 slices).

## Decisions for the maintainer

1. **One vocabulary skinned by root (approach 1), with shared components edited.**
   Recommended. If no: approach 2, the local classes stay and the workspace keeps
   restyling them; the roadmap line is then only met for workspace-owned files (2
   definitions), and the guard becomes the main deliverable.
2. **Rename `ws-btn--*` to `btn--*` at the end (slice 6).** Recommended: one name per
   level, one allowlist. If no: the double selector of D2 stays for good and the guard
   allows `ws-btn--` inside `workspace/` only, as today.
3. **Workspace dialogs take the workspace button look (D3).** Recommended. The 7b spec
   says only that "the dialog's own buttons keep their levels", which this keeps; it is a
   visible change in every workspace dialog (radius, glow, secondary instead of bordered
   ghost). If no: `.bm-btn` is left untouched, slice 2 shrinks to D4 and D5, and a
   dialog's primary keeps differing from a pane's.
4. **Disabled by colour in the workspace (D6).** Recommended, since the roadmap lists it
   as owed, but it changes every disabled workspace button and reverses a choice written
   in `workspaceTheme.css`. If no: opacity stays, and the roadmap follow-up should be
   struck rather than left open.
5. **Classic pixels may move by declared deltas (D9).** Recommended, small and listed. If
   the classic interface must not move at all: shared components can only be migrated
   where a classic level matches exactly, most of the 73 stay on the allowlist, and the
   item waits for the classic interface to be retired.
6. **Where the captures live.** Recommended: attached to the merge note of each slice,
   not committed (about 40 PNGs per slice). If committed: under `docs/v4/buttons/`, and
   the repository grows by that much per slice.
7. **`FATES` is unreviewed.** This plan skips 38 definitions on fates that are all
   `reviewed: false`. Recommended: confirm the fates of the sixteen files concerned
   (listed in the inventory) before slice 3; a file moved from replace to keep adds its
   definitions to a later slice, nothing is lost by the guard meanwhile. The same review of
   `map/domains.mjs` is asked by internals-rebuild (its decision 6: new domains, the
   workspace re-filed): one sitting for both.
