# v4 — Help pane (design)

Date: 2026-12-21. Branch: `v4`. Status: approved by Laurent (approach A, three topics).

## Why

GitWand 4 works very differently from v3: tasks with their own worktree, three
modes, a right-hand pane, agents that run in the background, Actions. Someone
opening the beta for the first time — usually a v3 user — meets these with no
explanation. The workspace has no help at all today (the PR pane even drops
`@open-help`). More places will need help later, so this is a help *system*
with a first set of topics, not two isolated texts.

## Goals

- A **Help** view in the right-hand pane, next to the Git Tree, the pull request
  and the restore points, listing topics; each topic is a readable page.
- Three topics in the first version:
  1. **Welcome to GitWand 4** — what changes from v3: tasks (one worktree
     each; `main` is the main checkout), the three modes (Session, Files,
     Integration), the right-hand pane and its tool rail, the command palette;
     ends with links to the two other topics.
  2. **Run in the background** — what a background run is and how it differs
     from a terminal session; how to start one (Run in background…, the form:
     instruction, agent, level, turn limit, dollar limit); the two levels;
     what happens when the agent asks for a permission; following, stopping,
     resuming a run; which agents (Claude Code, Codex, Vibe, OpenCode) and
     what each needs (installed, signed in; Codex not on Windows).
  3. **Actions** — a reusable instruction started in one click; the three
     kinds (built-in: Fix the CI, Address review comments; yours, kept on this
     computer; the repository's, in `.gitwand/actions/*.md`, which need your
     trust and ask before changing files); the variables (`{branch}`,
     `{target}`, `{taskName}`, `{diff}`, `{failingChecks}`, `{prComments}`);
     "Start without asking" (yours only); the three launch points (task
     launcher, the tab "+" menu, the task row menu), plus Fix the CI /
     Address comments in the PR pane and Integration; a minimal example file.
- Each topic page: a one-paragraph "what it is for", an **Example**, **How to**
  as numbered steps, **Good to know** as short bullets, and **See also** links
  to other topics. Every section is optional per topic.
- Entry points:
  - a small "?" button next to **Run in background…** and **Launch an
    Action…** in the task launcher, opening the matching topic;
  - a **Help** icon in the rail's upper group (views), opening the topic list
    (or the last topic read in that task's pane — builder's call);
  - one palette (⌘K) entry per topic: "Help: <topic title>".
- All text in the five languages, in the workspace dictionaries
  (`locales/workspace/<code>.ts`, read through `tw()`), plain sentences, the
  same words the interface uses (button labels quoted exactly), no internal
  jargon (no "slice", "SDD", "worktree" without saying what it is the first
  time).

## Non-goals (this version)

- Opening the help by itself on first launch (later, on top of this).
- Search inside the help, links to the website, images or videos.
- Help for other places (modes in detail, restore points, the Git Tree…):
  the system must make them one entry each, but they are not written now.
- Changing the existing in-form hints (levels, variables, trust panel).

## Anti-goals

- Text that contradicts what the app does, or names a button that does not
  exist. Topic text is checked against the code and the locale strings.
- Help that costs the main bundle: the pane and its texts load on demand.
- A help pane that is disabled exactly when it is most needed (see below).

## Constraints

- AGENTS.md: workspace strings via `tw()`, non-English dictionaries typed
  `Record<WorkspaceKey, string>`; never import workspace strings statically
  from the main chunk; new files declared in `apps/desktop/map/domains.mjs`
  (`.vue` files get their `FATES` entry); Composition API; buttons never
  pill-shaped.
- The pane system: `PaneView` in `workspace/usePaneView.ts` is per task
  (in memory), `RAIL_VIEWS`/`RAIL_VIEW_ICON` in `workspace/toolRail.ts`,
  palette entries in `workspace/workspacePalette.ts`. Help becomes a fourth
  view (`"help"`), following the same pattern as `restore`.
- Performance invariants (apps/desktop/CLAUDE.md): lazy component, no polling.
- Bundle budgets may be raised to the measured value (standing authorization),
  and reported.

## Approaches considered

- **A. A Help view in the right-hand pane** (chosen): topics as pages, "?"
  buttons and the palette open a topic. Grows with future topics at the cost
  of one entry and its strings; the user must click to see it.
- B. A popover under each "?": quick, but too small for trust or variables,
  and each new place redoes its own bubble.
- C. A guided tour on first launch: fragile when the UI moves, often skipped,
  gone afterwards. May come later on top of A, not instead of it.

Laurent picked A on 2026-12-21, and approved the three topics.

## Decided

- Help is a pane view like the others, per task, in memory.
- Topics are data: an ordered registry (id, title key, section keys, links),
  rendered by one component; adding a topic is one registry entry plus its
  strings in five dictionaries. A test checks every registry key exists and
  every "see also" link points to a known topic.
- The "?" buttons have an accessible name ("Help: Run in background") and
  open the pane on that topic for the current task.

- My calls (Claude), not discussed with Laurent:
  - a "?" click on the topic the pane already shows keeps it shown (it does
    not close the pane, unlike the rail's view toggles);
  - the palette's "Help: …" entries are hidden when no task is selected,
    like the other pane views.

## Left to the builder

- Whether Help ignores the rail's `disabledReason` (no task, unreadable
  worktree). Preference: Help is always available whenever a task row exists,
  including `main`; if the pane cannot open without a task, the "?" buttons
  simply follow the launcher's visibility.
- How sections are stored in the dictionaries (one key per paragraph/step is
  the default; markup in strings is not allowed — render lists from arrays of
  keys).
- The list view's look, back navigation ("All topics"), and whether the pane
  remembers the last topic per task.
- The exact wording, within the content listed above; French and English
  first, then the three other languages.
