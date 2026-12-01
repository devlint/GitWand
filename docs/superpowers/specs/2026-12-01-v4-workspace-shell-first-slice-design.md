# v4 workspace, first slice: task sidebar and Session mode — design

_2026-12-01. Second deliverable of the v4 track (ROADMAP.md, "v4.0.0 — The workspace"). It replaces the "terminal spike" the roadmap's risk note called for._

## Intent

The maintainer runs his agents in another agent workspace and comes to GitWand afterwards. Asked what stops him from running them in GitWand's terminal for a whole day, his answer (2026-12-01) was not rendering or speed: the terminal is an overlay, it has a single entry, and there is no way to switch from one worktree to another.

So the risk to retire is the frame, not the engine. This slice puts the existing terminal in the v4 frame — a sidebar of tasks, the selected task's sessions as the main surface — and ships it inside the 3.x builds behind a setting, so it is used every day and what holds is kept. It is the first real piece of the workspace, not a prototype (maintainer's decision).

Success: the maintainer works a full day in it, several agents on several worktrees, without going back to the classic interface for anything this slice claims to cover, and reports what broke.

## Decisions already taken (maintainer, 2026-12-01)

- First real slice on `main`, behind a setting; not a throwaway branch.
- The two interfaces are switched at the root: `main.ts` mounts either the classic `App.vue` or the new shell. They never run together.
- A task's frame is three modes (Session, Files, Integration) as default layouts, with a split possible later; no free-form tab/pane layout.
- The editor stays the existing one.
- orca.dev is the reference "on the principle" for tasks-per-worktree and sessions.

## Goals

1. A setting, off by default, that makes GitWand start in the workspace. Turning it on or off reloads the window.
2. **Task sidebar, always there.** One row per worktree of every repository open in GitWand, grouped by repository, the main worktree first. A row shows the branch (or the short commit when detached), an "agent / shell" hint from its sessions, the number of live sessions, and a dot when a session has unread output.
3. **The centre is never empty.** A task is always selected (last selected, else the first row). A task with no session shows its launcher there (start a shell, or one of the agents); with no repository open, the centre is the "open a repository" action, nothing else.
4. **Session mode.** The selected task's terminals fill the centre: a tab strip (shell and agent tabs, the "+" menu with the providers GitWand already knows) and the active terminal. New sessions start in the task's worktree.
5. **Sessions belong to a task and keep running** when another task is selected. Coming back shows the terminal as it was, scrollback included.
6. **Keyboard.** Next / previous task; the existing terminal shortcuts (new tab, close tab, tab 1–9, search) keep working inside a task.
7. **Enough around it to stay a day:** open a repository, close one, create a task (a new worktree through the existing worktree service, with its setup hook and trust prompt), open Settings, go back to the classic interface.
8. Works under `pnpm dev:web` (the four terminal commands have dev-server routes).

## Non-goals (later slices)

- Agent status (working / waiting / done), OS notifications, permission requests.
- Guardrails, worktree lock, restore points, push gating.
- Files and Integration modes, the Integrate view, instruments, the command palette. The mode bar shows Session only until a second mode exists.
- Split.
- Sessions surviving a window reload, a freeze or an app restart.
- Removing a worktree, cleanup of merged tasks. Until then: from the classic interface.
- PR state, files changed, predicted conflicts on the row.
- Recognising other tools' worktrees beyond what `git worktree list` returns (they are listed like any other).
- Any change to the terminal engine (`utils/vt`, `commands/terminal.rs`).

## Anti-goals

- The new shell importing `App.vue`, or needing anything that only exists inside it. If a piece of wiring lives in `App.vue`, it is extracted into a composable both shells use, or re-done in the shell; it is never reached into.
- A second copy of terminal logic. The classic panel and the workspace render the same terminal surface component.
- The 3.x main bundle growing. The switch costs a few lines; everything else is in the workspace's lazy chunk.
- Classic users seeing any difference with the setting off.

## Constraints

- AGENTS.md and the `apps/desktop` CLAUDE.md files: every UI string in the five locales; settings declared in both places AGENTS.md names; no native `title` tooltips; `.btn` variants rather than local button classes.
- Main-chunk budget 1,013 KB (`perf/bundle-check.mjs`), currently measured at 1,012 KB: the slice has about 1 KB of room in the main chunk.
- State lives in module-level composables (no Pinia): `useRepoTabs` (open repositories), `useTerminalSessions` (sessions, keyed by an opaque string with a `cwd` per tab), `gitWorktreeList`, `useWorktreeCreation`, `useSettings`.
- If the app-map PR (`v4/app-map`) is merged first, every new file is filed in `apps/desktop/map/domains.mjs` (`shell` or `terminal`).

## Approaches considered

- **1. Root switch — chosen.** `main.ts` reads the setting and mounts `App.vue` or a lazily imported workspace shell. The new shell is born independent of the 6,652-line `App.vue`, which is the point of the break; the classic bundle does not grow. Costs: switching reloads the window and ends running sessions; what the shell reuses from `App.vue` has to be wired again.
- **2. One more view inside `App.vue`.** Fastest, every existing wire available, no reload. Rejected: v4 would be built inside the file the roadmap replaces, with tabs, header and dock still around it, and extracted later.
- **3. A second Tauri window.** Both interfaces side by side, and a step towards per-window capabilities. Rejected for now: two JS contexts do not share session state, more Tauri configuration, nothing testable under `dev:web`.

## Design

### The switch

- Setting `workspacePreview: boolean`, default `false`, in Settings under a "Preview" heading, with one sentence saying what it is and that changing it reloads the window.
- `main.ts` reads the stored setting synchronously (the way `useSettings` loads it) before mounting. `true` → `import("./workspace/WorkspaceShell.vue")` and mount it; otherwise mount `App.vue` exactly as today. `App.vue` stays a static import so the classic entry chunk is unchanged; the workspace pays for loading it without mounting it, which is acceptable for a preview (**author's call**: making `App.vue` lazy would change what `bundle-check` measures as the main chunk and is left for when the workspace becomes the default).
- Changing the setting, or "Back to the classic interface" in the sidebar footer, asks for confirmation when sessions are alive ("N terminal sessions will be closed"), closes them through the existing disposal path, then reloads.

### Tasks

- A task is a worktree: `{ repoPath, path, branch, head, isMain, isLocked }`, from `gitWorktreeList` for each repository in `useRepoTabs`. A repository whose listing fails or returns nothing still gets its group, with one task (the repository path itself) and the error on the row.
- New composable `workspace/useTasks.ts`: the list grouped by repository and the selected task. The selection is stored under the workspace's own key; it does not read or write `useRepoTabs`' `worktreeSelections`, so the classic interface finds its state as it left it.
- Refresh (**author's call**): `useRepoWatcher` holds one subscription, for one repository. The workspace points it at the selected task's repository and refreshes that repository's tasks on its refs event. The other repositories refresh when the window regains focus, when one of their tasks is selected, and after a task is created. A multi-repository watcher is out of this slice; the sidebar can therefore be a few seconds late for a repository that is not selected.
- A worktree that disappears while selected hands the selection to its repository's main worktree; its sessions are closed. Closing a repository closes the sessions of each of its tasks (per task scope: a worktree can live outside the repository's folder).
- The task's key everywhere is its worktree path. `useTerminalSessions` is keyed by an opaque string today (`repoPath`); the workspace passes the worktree path. Its parameter is renamed to say so (`scope`), with no behaviour change for the classic panel, which keeps passing the repository path. The "output arrived, something may have changed" callback (`mutationHandler`) then receives a task's worktree path in the workspace; the workspace's handler refreshes that task's repository, debounced as today.

### Terminal surface

`TerminalPanel.vue` (1,256 lines) holds three things at once: the overlay chrome (drag, resize, full screen, hide), the tab strip, and the terminals themselves (one `DomTerminal` per tab, fit, search). The routing of output to a terminal is in `App.vue`: `openTab` is given a callback bound to the panel's exposed `writeChunk`, after `ensureTerminalPanel` has waited for the panel to mount; the dispatch of the terminal shortcuts (new, close, 1–9) is there too.

- Extract the tab strip and the terminals into `components/terminal/TerminalSurface.vue`, taking a `scope` and a `cwd`. No behaviour change; the existing terminal tests are the net.
- Output routing moves out of `App.vue` into the terminal layer (**author's call**): a module-level router keyed by tab id buffers a tab's output until a surface attaches a terminal for it, then streams. Opening a tab no longer needs a mounted surface, so a setup-hook tab or a first session can start before its surface exists, and `ensureTerminalPanel`'s wait is no longer what correctness rests on. `App.vue` and the workspace both open tabs through it.
- The shortcut dispatch moves into a function both shells call with their own scope (the repository path in classic, the selected task in the workspace).
- `terminalFocused` is one global flag: only the surface that is shown reports focus and blur.
- `TerminalPanel.vue` becomes the overlay chrome around a `TerminalSurface`.
- The workspace mounts one `TerminalSurface` per task that has sessions, kept alive and hidden when the task is not selected, so scrollback and running output survive a switch. A surface with no session is not mounted.
- Nothing is spawned by selecting a task (**author's call**): a task with no session shows the launcher (shell, and each agent GitWand knows) in the centre. This keeps a restored selection at startup from starting a shell in a worktree nobody touched, and keeps a new task's setup tab from racing a stray shell.

### Shell layout

```
┌ Tasks ────────────┬───────────────────────────────────────────┐
│ GitWand        +  │ v4/app-map                      [Session]  │
│ ● main            │ ┌ claude ┬ shell ┬ + ┐                     │
│ ○ v4/app-map  2 • │ │                                          │
│ Dendreo        +  │ │   terminal, full frame                   │
│ ○ fix/…       1   │ │                                          │
│                   │                                            │
│ Open repository   │                                            │
│ ⚙  Classic        │                                            │
└───────────────────┴───────────────────────────────────────────┘
```

- `src/workspace/`: `WorkspaceShell.vue` (layout, global shortcuts, modals host), `TaskSidebar.vue`, `TaskRow.vue`, `useTasks.ts`, `useWorkspaceKeymap.ts`.
- Sidebar: resizable, width persisted. Per repository: name, "+" (new task), close. Per task: selected state, branch, live-session count, unread dot (any session of the task with `hasUnread`), an agent logo when one of its sessions is an agent tab (`AgentIcon`).
- Footer: Open repository (the existing `FolderPicker`), Settings (the existing lazy `SettingsPanel`), Back to the classic interface.
- New task: a small dialog (name, base shown as the worktree service resolves it) calling `useWorktreeCreation`; the shell registers its own setup runner (a read-only "setup" tab in the new task's surface) and shows the existing `WorktreeHookTrustModal`. The new task is selected when created.
- Shortcuts, next / previous task (**author's call**): `Cmd+Alt+↓ / ↑` on macOS, `Ctrl+Shift+↓ / ↑` on Windows and Linux (`Ctrl+Alt` is AltGr to the terminal's key handling there). Caught in the capture phase, before the terminal sees the key, so they work while it has focus. Not remappable in this slice.

### Startup

`main.ts` only registers the tooltip directive today; everything else an interface needs at startup is done inside `App.vue` (theme, locale, restoring the open repositories, the error surface, `provide`s that child components inject). The first step of the build is an inventory of that startup work and of what `FolderPicker`, `SettingsPanel`, `WorktreeHookTrustModal` and the worktree creation flow expect from their host. What both shells need moves into a shared bootstrap function called from `main.ts` before either is mounted; what a reused component injects, the workspace provides. A reused component that cannot stand outside `App.vue` without a rewrite is reported before any work on it: that is the signal to cut it from the slice (creation first, see Goals 7), not to reach into `App.vue`.

### What the classic interface keeps

Everything. The classic-side changes are the `TerminalPanel` extraction, the output router and shortcut dispatch moved out of `App.vue`, the shared bootstrap (all without behaviour change) and the new setting row.

## Testing

- Unit: `useTasks` (grouping, selection fallback, a worktree that disappears), the switch (which shell `main.ts` mounts for each stored value, including a missing or corrupt setting → classic), the keymap, unread aggregation, `TerminalSurface` under the existing `TerminalPanel` tests.
- `dev:web`: two repositories, three worktrees, an agent in each, switching while output streams; create a task; back to classic and return.
- Packaged app: the maintainer's day of use is the test this slice exists for. Windows and Linux are not gated on it; they go to the roadmap's real-machine checklist.
- Bundle: `bundle-check` unchanged for the main chunk; the workspace chunk's size is reported in the PR.

## Left to the builder

- The exact split of `TerminalPanel.vue` and where each helper lands.
- Visual details, within the mockups' frame (https://claude.ai/artifact/7ZCmiLkTNXMmXPkYh5vXkm, artboard "Tâche · Session") and the existing design tokens.
- How the selected task is persisted.

## Delivery

One PR to `main` from `v4/workspace-shell`, likely in two commits groups that can be reviewed apart: the `TerminalSurface` extraction (pure refactoring), then the shell. CHANGELOG entry under Unreleased as a preview; ROADMAP v4.0 notes the slice. Not announced as a feature until a second mode exists.
