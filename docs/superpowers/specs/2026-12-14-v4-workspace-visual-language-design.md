# v4 — the workspace's own visual language ("Git rails")

Source: maintainer review of the running v4 workspace (2026-12-14), with screenshots of the
current workspace, Supacode and JetBrains Air, and the November mockups
(https://claude.ai/artifact/7ZCmiLkTNXMmXPkYh5vXkm). Mockups chosen during the session, in
`.superpowers/brainstorm/70355-1797243798/content/` (local, not committed):

| File | What it fixes |
|---|---|
| `direction.html` | the direction: **C, "Rails Git"** (chosen over A "layered dark" and B "bright") |
| `components-c.html` | buttons, agent tabs, restore points, archives, PR empty state, Integration steps |
| `session-c-v3.html` | **the reference for Session in dark** (airy version; its "Attend ta réponse" card and its bell-placement section are not kept) |
| `files-integration-v3.html` | **the reference for Files and Integration** ("propre, j'aime beaucoup") |
| `session-v3-light-5.html` | **the reference for the light theme** |

`session-c-cross.html` (the denser version) was rejected as "too tech/dev, no personality";
only its colour legend and status-bar content survive.

## Why

The workspace works, but it reads as a list of text: actions are grey words with no button
shape ("Revenir", "Restaurer / Oublier", "Ouvrir Intégration"), agent tabs are flat, task rows
all look alike, Integration is a numbered list with no visual state, Files is mostly empty
space. The maintainer's words: "too simple, too linear, too sober, lacks dynamism". The goal is
a work environment that is more finished and makes people want to use GitWand.

The twelfth slice (2026-12-08) restored v3's identity by borrowing v3's tokens and forbade a
new palette. That guardrail is lifted (maintainer, 2026-12-14): **the workspace gets its own
visual language, beyond v3's design**; v3's strengths (features) are brought into it, and the
classic interface may catch up with the language later.

## Goals

1. **Direction C, "Git rails"**, airy: panels laid on a darker ground, each repository a
   trunk, each task a branch node coloured by its state, the three modes as a path
   Session › Files › Integration.
2. **Dark designed first, light derived**, both shipped; every colour in a variable.
3. **One button system** with four levels, used everywhere in the workspace: no action is a
   bare grey word any more.
4. The surfaces the maintainer flagged are redone: task sidebar, centre header and mode path,
   agent tabs, terminal frame and its status bar, permission card, restore points, archives,
   PR empty state, Files mode, Integration mode, tool rail, bell.
5. The surfaces not drawn yet (activity panel, task launcher and empty states, Git Tree and PR
   panes' frames, dialogs opened from the workspace) take the same language in the last slices.

## Non-goals

- New data beyond the local git reads decided below (see "Decision on data"). PR/CI per row,
  model, context %, pause/stop, attribution, conflict prediction, guardrails, cost and the
  Integrate view across tasks are follow-ups, not this work.
- The classic interface. Untouched, apart from optional props on shared components; the
  `--ws-*` variables are scoped to the workspace.
- Redesigning the v3 windows the rail opens (Stash manager, Tags…), or `CommitGraph` /
  `MergeEditor` internals: only their frame in the workspace.
- New behaviour, new shortcuts, new settings.

## Anti-goals

- A "tech/dev" density: thin lines of grey mono text, everything on one plane
  (the rejected `session-c-cross.html`).
- Generic AI-UI tropes: gradient washes everywhere, left-border accent cards, emoji icons.
  The gradient is kept for two places only: the primary "New task" button and the header's
  faint violet halo.
- Pills on buttons: `apps/desktop/src/CLAUDE.md` forbids fully rounded buttons. Buttons, mode
  segments and tabs are rounded squares. (Small non-interactive counters may use the same
  rounded square, not a pill.)
- Motion for its own sake: only a node of a task whose agent is working or waiting has a halo;
  nothing moves when everything rests. `prefers-reduced-motion` stops any pulse.
- Growth of the main bundle: everything lands in the workspace chunk (CSS included).

## Decisions (maintainer, 2026-12-14)

- Approach B: a language of the workspace's own, not v3's tokens.
- Direction C "Git rails", in its airy v3 version; the dense version is rejected.
- **"Working" is blue** (`#60a5fa`), as in the November mockups; violet is reserved for GitWand
  (brand, selection, primary actions, active mode) and for "you". It stays a variable.
- **The bell sits right of the logo**, with its unread badge; the "Activité" text link goes.
- The "Attend ta réponse" card at the top of the sidebar is **not** kept: the orange node and
  the bell badge carry it.
- The terminal status bar in small chips (model, context %, restore points, warning chip,
  pause and stop as icon buttons) is approved.
- **In light, the terminal is light too**: tab, terminal ground, permission card, status bar.
- Tool rail in light: real stroke icons, dark enough to read, the active one filled violet with
  a white icon.
- Build approach 1 (below).

## Approaches considered

1. **Workspace variables, then a restyle surface by surface** — a `--ws-*` layer scoped to the
   workspace root, in dark and light; shared components only where a shape repeats (rail node,
   step card, agent tab); buttons stay `.btn` with workspace variants; one slice per area.
   **Chosen**: each slice is reviewable and testable alone, visible from the first, and the
   shared pieces are born where they are used.
2. A small component library first (`WsButton`, `WsTab`, `WsNode`, `WsCard`, `WsStep`), then
   migrate every screen — very coherent, but nothing visible for a long time, many new files to
   declare in the app map, and abstraction before the shapes are proven.
3. Redo everything at once — final result in one go, but `WorkspaceBody.vue` is 2,169 lines,
   the review would be huge and a regression hard to isolate.

## Design

### Variables (`--ws-*`)

Declared once, on the workspace root, under `[data-theme="dark"]` and `[data-theme="light"]`
(the app's existing theme switch, `assets/main.css`). Names indicative; the values are those of
the reference mockups.

| Role | Dark | Light |
|---|---|---|
| ground (behind panels) | `#0c0c12` | `#eeedf5` |
| panel | `#14141c`, border `#ffffff0d` | `#ffffff`, border `#e4e1ef`, shadow `0 8px 30px #4c1d9512` |
| inset (terminal, lists, track) | `#0f0f16` | `#f7f6fb`, border `#ebe8f4` |
| text / secondary / muted | `#ececf6` / `#b9b9d0` / `#8a8aa8` | `#1d1b2e` / `#4a4766` / `#7a7794` |
| trunk line | `#22222e` | `#d9d6e6` |
| accent (brand, selection, primary) | `#7c3aed`, hover `#8b5cf6`, glow `0 4px 14px #7c3aed55` | same |
| selected row | `#1b1726` + inset ring `#7c3aed55` | `#ffffff` + ring `#7c3aed40` + soft shadow |
| header halo | radial `#7c3aed22` | radial `#7c3aed14` |
| status: waiting | `#f59e0b` (text `#fbbf24`) | `#f59e0b` (text `#b45309`, counter `#92400e` on `#fde3b5`) |
| status: working | `#60a5fa` | `#3b82f6` (darker for contrast) |
| status: PR open / CI green | `#22c55e` (text `#4ade80`) | text `#15803d` on `#dcfce7` |
| status: CI failing / danger | `#f87171` (text `#fca5a5`) | text `#b91c1c` on `#fee2e2` |
| status: you | `#a78bfa` | `#7c3aed` |
| status: idle | `#3a3a4c` | `#c9c5da` |
| radii | rows 10 px, panels 14 px, buttons 8 px, small controls 7 px | same |

Every text/background pair is checked for 4.5:1 (3:1 for 24 px and up, and for icons against
their button). The light theme's tool-rail icons and counters failed in the mockups until
darkened: check them in the app, not only in the table.

### Shell

- The workspace ground is the darker colour; the sidebar sits directly on it; the centre is a
  **panel** (14 px radius, 10 px gap from the window edges and the sidebar); the tool rail sits
  on the ground, its buttons as small tiles.
- Split panes (Git Tree, PR, restore points) are panels of their own beside the centre panel.

### Sidebar

- Top: hexagon logo, "GitWand", and the **bell** at the right (30 px tile, unread badge in the
  waiting colour). The "Waiting first" option and Requests stay where the current code has
  them, restyled as small icon tiles or rows in the same language (builder's call on the exact
  placement, keeping both reachable).
- Per repository: an avatar tile (two letters, colour derived from the repository name, stable)
  + the repository name + "＋" (new task) + close.
- Tasks hang on the repository's **trunk** (2 px vertical line); each row has a 12 px **node**
  on the trunk, its colour from the task's state (table below). A task with a live agent has a
  filled node with a soft halo; an idle one a hollow node.
- Row: line 1 the task name (mono), then what the row knows: agent icons, unread mark, merged
  PR chip, live count. Line 2 (smaller, muted): agent and status in words, as `taskSubtitle`
  builds it today, shorter where possible. Rows have 10 px radius; hover tint; selected as in
  the table.
- Archived tasks: a collapsible "Archivées · N" group whose trunk is dashed; Restore
  (secondary small) and Forget (danger small) appear on hover/focus of the row.
- Bottom: "＋ New task", full width, the one gradient button. "Open a repository", Settings and
  "Back to classic" stay, as quiet rows or icon tiles (builder's call).

Node colour from today's statuses (`SessionSummary["status"]`):

| Status | Node |
|---|---|
| blocked (needs an answer) | waiting, filled + halo |
| your turn | you (violet), filled |
| working | working (blue), filled + halo |
| idle / exited / no session | idle, hollow |
| merged PR hint | PR green, hollow (the chip says merged) |

### Centre header and mode path

- The selected agent's icon as a 26 px tile, the task name in mono 19 px bold, a subtitle line
  (repository · what is already known), a faint violet halo behind.
- Modes Session › Files › Integration as a **segmented path** on an inset track: chevrons
  between segments, the active one filled violet with white text and the glow. Same keyboard
  model as today (radiogroup, arrows, chords). A counter rounded-square on a segment only when
  the workspace already knows the number (e.g. Files' changed-file count once read).

### Agent tabs, terminal, status bar, permission card

- Tabs attached to the terminal: the active tab shares the terminal's inset colour, with a
  2 px top line in the agent's colour, the agent icon, a status dot (waiting / working colour),
  close on hover. Inactive tabs are muted text on the panel.
- The terminal ground is the inset colour in both themes; `DomTerminal` gets a light palette
  for the light theme (foreground, ANSI colours readable on `#f7f6fb`).
- Status bar under the terminal, same inset, in chips: what the workspace knows today (agent,
  and any of model, context %, restore-point count, warning, when known — see "Data"), then
  Pause / Stop as icon buttons only if those actions exist (they do not today: none is added).
- Permission card: a warm card (dark `#1d1710` + border `#f59e0b40`; light `#fff8eb` + border
  `#fcd9a0`), the agent icon tile, "Claude Code wants to run a command" and the command in mono,
  then Deny (danger link-style), Always (secondary) and Allow once (primary) — Always only if it
  exists today.

### Buttons (four levels)

| Level | Look | Used for |
|---|---|---|
| primary | violet fill, white, glow | the one main action of a surface |
| secondary | translucent fill + 1 px border (light: white + `#dcd8ea` border) | other actions |
| link | violet text, no box | "Open Integration →", "See the 43 commits" |
| danger | red text, red-tinted fill + border in lists; text-only in the permission card | Deny, Forget, Stop |

Sizes: default and small (lists). Implemented as workspace variants of the global `.btn` (no
new component), so focus rings and disabled states stay shared.

### Restore points

On a rail like the sidebar: a "Now" node, then one node per point ("Before turn 3 · 10:32",
"undoes 1 file"), "Revert" (small secondary) on hover/focus of the row only; the "nothing to
undo" line is dropped.

### Files mode

One panel split in two insets: list (300 px) and diff.
- List: segmented "Changed N | All files", "Compared to `origin/main` · +x −y", rows with an
  M/A/D/R square badge in status colours, file name (mono) + dimmed folder, +/−; the selected
  row as in the sidebar. The commit area sits at the bottom of the list: summary field, body,
  "Generate with AI" (secondary small), "Commit N files" (primary small).
- Diff: header with the path, Diff | File segmented, Edit / Blame as small secondary buttons;
  added/removed lines tinted; empty state centred with an icon and one line.
- The "written by Claude Code in this session, n min ago · Undo this change" strip is shown
  only if the workspace already knows that attribution (see "Data").

### Integration mode

- Steps as cards on a vertical rail with numbered 28 px dots: the current step's card is warm
  (border waiting colour, faint gradient) and carries its primary action inside ("Update",
  "Push", "Open the pull request", "Merge"); done steps get a green dot with a check; steps not
  yet available are dimmed with one line saying when they become available.
- Chips for PR state (open green, draft muted, closed red, merged violet), linkable.
- Right column: "Where the branch stands" (a mini lane drawing: the task's commits ahead, the
  target's commits behind, the merge base) from what the mode already reads. The guardrails box
  in the mockup is **not** built (no data).
- `MergeEditor` keeps its internals; only its frame takes the panel style.

### Tool rail

46 px on the ground; buttons are 34 px tiles (panel colour, light: white + ring) with stroke
icons; active filled violet with a white icon; tooltips unchanged; search at the bottom.

### Empty states, launcher, activity panel, dialogs

Same language in the last slices: centred icon in the accent, one sentence, one primary
action; the launcher's agent buttons as secondary buttons with their icons; the activity panel
as a panel with day groups and node-like event markers.

## Data: show only what is known

The mockups show some things the task row and the header do not know today. Rule: **a part that
is not known is left out, never faked**. What the workspace knows today (task sidebar):
agents, status, merged-PR hint, unread, live sessions, task name/branch; Integration mode reads
ahead/behind, PR and CI for the selected task; Files mode reads the changed files.

Not known today, shown in the mockups: per-task +/− and PR/CI on every sidebar row, "3 commits
ahead" in the header outside Integration, model name and context % in the status bar, the
"written by Claude Code" attribution, "conflict predicted". See the open question below.

## Build slices (approach 1)

Indicative order; the plan may merge or split.

1. Variables, shell (ground, panels, gaps), button variants, both themes.
2. Sidebar: header with the bell, repository avatars, trunks and nodes, rows, archives.
3. Local git reads per task: +/− on rows, ahead count in the header.
4. Centre header and mode path; agent tabs; terminal frame, light terminal palette, status bar;
   permission card.
5. Files mode.
6. Integration mode; restore points pane.
7. Tool rail, split-pane frames, activity panel, launcher and empty states, dialogs' frames.

Each slice: both themes checked in `pnpm dev:web`, contrast checked, the workspace's tests
green, bundle budget measured (main must not grow; total raised to the measured value and
reported, per standing authorisation).

## Calls made after the builder check (author's, to be checked by the maintainer)

- **Embedded shared components** (`TerminalSurface`, `FileEditorArea`, `FileTreePane`,
  `CommitGraph`, `MergeEditor`): the global `--color-*` tokens (and the accent) are **remapped
  inside the workspace root** to the `--ws-*` values, so what they draw blends with the new
  panels. This only applies under the workspace root: the classic interface is not affected.
- **Their internals** (agent tab strip `.tp__tabs`, Files diff header, Diff | File control,
  Edit / Blame buttons, diff tints, empty state) are restyled with **workspace-scoped CSS** on
  their existing classes (`:deep()` from a workspace component or the workspace stylesheet),
  plus an optional prop or class hook only where a class is missing. No workspace-owned
  rebuild of a diff header or tab strip. Each such hook is covered by a test that the classic
  rendering is unchanged.
- **Light terminal palette**: a workspace-only option of `DomTerminal` (opt-in, passed by the
  workspace); the classic terminal keeps its palette. A theme switch while an agent runs is
  left as it is (output already printed keeps its colours; no re-probe of the background).

## Left to the builder

- Exact variable names and where the `--ws-*` block lives (a workspace-only stylesheet loaded
  with the workspace chunk is preferred to `main.css`, which is in the main chunk).
- The repository avatar colour function (stable, from the name, from a fixed set of hues that
  read on both grounds).
- Placement of "Waiting first", Requests, Open repository, Settings, Back to classic within the
  sidebar's header/footer.
- Icon set for the rail (stroke icons, consistent with the existing `AppIcon` set if it has
  them).

## Decision on data (maintainer, 2026-12-14)

**All of it (option C), cut in two**: this work starts with the local git reads (option B), and
the rest is kept as a follow-up to do next, not dropped.

- **In this work — local git reads per task**, through commands that already exist (those Files
  and Integration modes use today), called for every task: the task's +/− (changes since it
  left its target) on its sidebar row, and its ahead count in the centre header. No new Tauri
  command, no `gh` call. Refresh on the triggers the sidebar already uses (task list refresh,
  worktree change, focus), throttled and coalesced so that many tasks do not cost one git call
  each on every event; the plan sizes this.
- **Follow-up (to do, in `ROADMAP.md`)**:
  - PR number and CI state on every sidebar row (`gh` polling across every task of every open
    repository: rate limits, refresh cost, the forge-agnostic path);
  - model and context % in the terminal status bar (no source today: hooks or OSC 7501);
  - Pause / Stop actions on the agent;
  - "written by <agent> in this session" attribution in Files;
  - conflict prediction and guardrails (already 4.x items).

Until the follow-up lands, those parts are left out of the UI, never shown as placeholders.
