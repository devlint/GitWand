# v4 — GitWand's identity in the workspace, the tool rail and the palette

Source: `ROADMAP.md`, v4, "Twelfth slice — design pass on the workspace" (decided
2026-12-08). The maintainer reshaped it the same day: this is the first of three slices
that give the workspace back what makes GitWand recognisable, and bring the v3 instruments
within reach. Mockup chosen on 2026-12-08: variant A of
`.superpowers/brainstorm/84300-1796742465/content/right-rail.html` (icon-only rail).

## Why

Used side by side with the classic interface, the workspace has lost GitWand's identity:
"you could be in any app". The classic interface is recognisable by its header (logo,
name, repository tabs), its action bar (branch state, AI, Actions, "Up to date" in violet,
Stash manager, Tags, Worktrees, Submodules, New issue, Release notes, `⌘K`) and its
floating dock (Today, Dashboard, PRs, Git Tree with its count, terminal, files). The
workspace shows plain-text rows, an empty centre with a row of agent buttons, and three
text links for the modes. No logo, almost no violet, nothing of v3's shapes.

It has also lost the v3 instruments. The roadmap moved the occasional actions to the
command palette; the maintainer keeps that, but a palette is never seen until it is
called, so the actions also need a place that is always visible. And the palette has to be
graphical and coherent with the rest, not a text list.

The three slices, in order (agreed 2026-12-08):

1. **This slice** — identity, the tool rail on the right with its six actions, the palette.
2. The split pane on the right of the task, with the Git Tree (read first).
3. PRs and the Dashboard in the split pane, then the Git Tree's context-menu actions.

## Goals

1. **The workspace reads as GitWand at first sight**, in light and dark: logo and name,
   v3's violet accent, v3's shapes and density, in the task sidebar, the centre header and
   mode bar, the empty states and the agent launcher.
2. **A tool rail on the right edge of the window**, always visible (variant A: 44 px,
   icons only, the name in a tooltip). Its lower group holds six actions — Stash manager,
   Tags, Worktrees, Submodules, New issue, Release notes — each opening the **same window
   as in v3**, on the selected task's worktree. A search button at the bottom opens the
   palette.
3. **The command palette in the workspace** (`⌘K` / `Ctrl+K`), with an icon per action,
   holding at least the six rail actions, the mode switches, new task, settings and back
   to classic. The palette is the same component as v3's (`SearchPalette`), given icons;
   v3 gets the icons too.

## Non-goals

- The split pane and the views it shows (Git Tree, PRs, Dashboard): slices 2 and 3.
- Redesigning the six action windows: they open as they are in v3 (re-homed, not
  redesigned).
- Changing the classic interface, beyond the icons its palette gains from the shared
  component. Shared v3 components may gain optional props and the welcome illustration
  moves into its own component, as long as the classic interface renders and behaves
  as before.
- The global `.btn` migration of the ~119 local button classes outside the workspace.
- New actions in the rail beyond the six named (fetch, push, pull, rebase…).

## Anti-goals

- A workspace that looks like a second product next to v3. Identity is borrowed from v3's
  existing tokens and components, not invented: no new palette, no new font.
- A rail button that does nothing. Nothing is shown before it works (see decisions).
- Rail actions that act on a different checkout than the task on screen.
- Growth of the main bundle: everything this slice adds loads with the workspace chunk or
  later (main is at 1,021 KB, no headroom).

## Decisions (maintainer, 2026-12-08)

- The occasional actions stay in the command palette, **and** are always visible in a
  small bar on the right edge of the screen.
- Variant A: icons only, 44 px, names in tooltips.
- The Git Tree (and later the other views) opens in a split pane to the right of the task,
  not instead of it (slice 2).
- Approach for the views: re-home the existing v3 components (read-only first for the
  Git Tree), in three slices, this one first.
- The six windows open as in v3, not gated while an agent works; removing a worktree from
  the worktree manager goes through the workspace's archive flow.

## Approaches considered

For the views (decides the three-slice cut, this slice included):

1. **Re-home `CommitGraph` as it is, read-only first** — a workspace data source feeds it
   for the task's repository; context-menu actions come in a later slice, behind the
   task's guardrails since an agent may be working in the worktree. **Chosen**: faithful
   to v3, contained risk, ships fast.
2. Re-home it with all its actions at once — complete v3 at once, but a very large slice,
   and a reset or checkout while an agent works in the worktree raises questions that
   deserve their own slice.
3. Draw a compact graph for the pane — fits 300 px better, but goes against "re-homed
   before redesigned" and loses v3's identity again.

For the rail: icon-only (A, chosen) against icons with labels (B, 68 px). A keeps the task
almost full width; its cost, learning the icons, is offset by tooltips and by the palette,
which names every action.

## Design

### Identity

What "v3's identity" means here, concretely — every item uses an existing token or
component:

- **Brand**: `HeaderLogo` (the hexagon logo and "GitWand") at the top of the task
  sidebar, above its tools.
- **Accent**: violet (`--color-accent`) for the selected task row, the active mode, counts
  and badges, as v3 uses it for the active dock entry and the "To do" pill.
- **Mode bar**: Session | Files | Integration as a segmented control: a tinted track with
  three segments, the active one filled violet with white text, the others muted. Rounded
  squares (`--radius-md`), never a pill: `apps/desktop/src/CLAUDE.md` forbids fully rounded
  buttons, so the 2026-12-08 mockup's pill shape is not followed there. Same keyboard
  behaviour as today (radiogroup, arrows, the chords).
- **Centre header**: the task's name (monospace, as today) with a subtitle line in v3's
  muted small text: repository · agent and its status, then what the task row already
  knows (changed files, the merged-PR hint). No new reads: ahead/behind and the PR state
  are read only by Integration mode today, and lifting them into a per-task store (with
  its `gh` polling) is not this slice. A part that is unknown is left out, not shown as a
  placeholder.
- **Task sidebar**: section labels for repositories in v3's small uppercase muted style
  (as "REPOSITORY STATE" on Today); task rows keep their content, with v3's row height,
  radius and hover; the selected row in the violet tint.
- **Empty states and launcher**: v3's welcome illustration (the logo between the commit
  lines, drawn inside `components/EmptyState.vue`) is moved into a small shared component
  that `EmptyState` keeps rendering unchanged. The workspace uses it above the "nothing
  runs in this task" launcher and in its no-repository state (today a single button).
  `EmptyState` itself is not mounted in the workspace: it is v3's welcome screen (open,
  clone, fork, recent folders, tips), not a generic empty state. The agent buttons stay
  `.btn` secondary with their icons, the shell button primary.
- **Both themes**: light and dark checked for every surface above.

### The tool rail

- A vertical bar on the right edge of the workspace window, 44 px wide, full height, the
  surface colour with a left border, like the sidebar on the left.
- **Lower group, the six actions**, in v3's action-bar order: Stash manager, Tags,
  Worktrees, Submodules, New issue, Release notes. 32 px icon buttons (`.btn--icon`), v3's
  icons, a tooltip with the name and the shortcut where there is one. Each opens the v3
  component with `:cwd` set to the selected task's worktree:
  `StashManager`, `TagsPanel`, `WorktreeManager`, `SubmodulePanel`, `CreateIssueModal`
  (through `useCreateIssue`), `ReleaseNotesModal`. All are already lazy
  (`defineAsyncComponent` in `App.vue`), so the workspace imports them lazily too.
- **Upper group, the views**: Git Tree, PRs, Dashboard. Not shown in this slice (see
  decisions); slice 2 adds the Git Tree there, slice 3 the other two.
- **Bottom**: a search button that opens the palette, with the shortcut in its tooltip.
- New issue is shown only when `useCreateIssue` says it is available for the repository,
  as v3 does; Submodules only when the repository has submodules (v3 shows the panel
  always — follow v3 if that check is not cheap).
- With no task selected (a workspace with no repository) the six actions are disabled,
  with a tooltip saying why.
- Keyboard: the rail is a toolbar (`role="toolbar"`, arrow keys between buttons, one tab
  stop).

### The events the v3 windows emit

These windows were written for `App.vue`; the workspace answers their events this way:

| Window | Event | In the workspace |
|---|---|---|
| `StashManager` | `refresh` | refresh the task's listing and its Files data |
| `TagsPanel` | `refresh` | refresh the task's listing |
| `TagsPanel` | `create-tag` | not offered: v3's tag dialog is an inline modal of `App.vue` bound to its state, not a component. A new optional prop on `TagsPanel` hides its "create tag" entry in the workspace (classic unchanged). Tagging a commit comes with the Git Tree's context menu (slice 3) |
| `WorktreeManager` | `created` | what v3's `onWorktreeCreated` does, through the workspace's own pieces: the include-warnings toast, the payload's `open` flag honoured by selecting the new task, and its setup run through the workspace's setup runner (`WorkspaceBody.vue`, the new-task path) |
| `WorktreeManager` | `open-tab` | select the task of that worktree (open its repository first if needed) |
| `WorktreeManager` | `merge-back` | select that task in Integration mode |
| `WorktreeManager` | `open-setup-log` | select that task in Session mode on its setup tab |
| `WorktreeManager` | `load-branches` | load the repository's branches for it |
| `SubmodulePanel` | `open-tab` | open the submodule as a repository in the workspace |
| `SubmodulePanel` | `refresh-updates` | reload the submodule update counts |

An event with no sensible workspace meaning is not wired, and the plan says which.

**Removing a worktree from `WorktreeManager`** (maintainer, 2026-12-08): in the workspace it
goes through the workspace's archive flow, never through the manager's own
`WorktreeRemoveDialog`. That dialog removes the worktree behind the workspace's back: the
task stays in the registry with its tabs, and the `removalPath()` hand-off `useAgentLock`
relies on is skipped. `WorktreeManager` emits no removal event today; it gains an optional
prop (or event) that, when set, hands a removal request to its parent instead of opening
its dialog. The workspace answers it with the task's archive (the same confirmation,
teardown and unlock as archiving from the sidebar). The classic interface keeps the
dialog. The other windows (stash, tags…) open as in v3, with no gate while an agent
works: guardrails per task are their own roadmap item.

### The palette

- `SearchPalette` mounted by the workspace, opened by the rail's search button and the
  shortcut. `SearchTrigger` owns that shortcut in v3; the workspace gets its own listener
  (the classic root is not mounted in the workspace), in `useWorkspaceKeymap`. On macOS
  `⌘K` always opens it, terminal focused or not (the terminal binds nothing to `⌘K`).
  Elsewhere `Ctrl+K` opens it only when the focus is not in a terminal: in a terminal it
  is the shell's kill-line and agent CLIs use it, so it goes to the terminal.
- **New issue in the workspace**: `CreateIssueModal` injects `CREATE_ISSUE_KEY` and
  `askConfirm`, provided by `App.vue`; the workspace provides its own `useCreateIssue`
  instance and confirm. On creation, a notice with the issue's number and link; v3's "Add
  to commit" (writing `#n` into the commit message) is left out of this slice. The
  workspace has no toast (v3's lives in `App.vue`): the notice is an informational
  variant of the workspace's existing error lines (`ws-error`), dismissable, gone after
  8 s. v3's
  new-issue shortcut is bound in the workspace too, outside terminals.
- `PaletteAction` gains an optional `icon`; the palette renders it before the label. v3's
  list gets icons at the same time, so the palette looks the same in both interfaces.
- Workspace actions: the six rail actions, Session / Files / Integration for the selected
  task, new task, open repository, settings, back to the classic interface, toggle theme.
  The workspace passes empty branch and commit lists, so the palette shows actions only,
  and ignores its `load-branches` / `load-log` events: in v3 a branch row switches branch
  (not wanted in a worktree an agent may be using) and a commit row opens the history
  view (none before slice 2). A row that does nothing is not shown.

### Strings, map and bundle

- New strings in `locales/workspace/<code>.ts` (five languages); the six action names
  reuse v3's existing keys where the component already shows them.
- Every new file filed in `apps/desktop/map/domains.mjs` (workspace shell), a new `.vue`
  with its `FATES` entry.
- Main bundle: no growth beyond the few export bindings a lazy chunk adds; the total
  assets budget may rise by what the rail and the palette's icons cost, to be measured and
  put to the maintainer, as in earlier slices.

## Testing

- Unit: the rail (order, disabled without a task, the tooltip names, toolbar keys); the
  palette actions list of the workspace and the icon rendering; the event table above
  (each event leads to its workspace effect).
- `dev:web` QA on `devlint/gitwant-git-tests`, light and dark: each of the six windows
  opens on the selected task's worktree (not the main checkout) and acts there; a worktree
  created from the manager appears as a task and is selected; `⌘K` opens the palette in
  the workspace and in classic, both with icons; before/after screenshots of the sidebar,
  centre header, mode bar, launcher and rail.
- Packaged app (owed, as for earlier slices): the shortcut, the windows over a running
  terminal, Windows and Linux.

## Decisions (my call)

- **View buttons are not shown before they work.** The upper group appears with slice 2.
  An inert button teaches the user to distrust the rail.
- **The six actions act on the selected task's worktree**, not on the repository's main
  checkout. Stash, tags, worktrees and submodules are shared or per-worktree in git as
  they are; this keeps "what you see is what you act on".
- **`HeaderLogo` and `EmptyState` are reused**, not copied: identity is one set of
  components.
- **The palette's icons are added in the shared component**, so v3 gains them too, rather
  than a workspace-only fork.

## What is left to the builder

- The exact icons (v3's where they exist; same stroke family for the rest).
- How the subtitle line truncates in a narrow centre.
- Whether `SubmodulePanel`'s presence check is cheap enough to hide the button.
- The rail's width variable and how it combines with the split pane slice 2 adds (leave
  room for it: the pane sits between the centre and the rail).
