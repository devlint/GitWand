# Workspace: several terminal tabs side by side — Design

Date: 2026-12-31. Status: approved by the maintainer (one tab strip per pane; a
release of its own, before the resolution engine of v4.1.0). Branch:
`v4-terminal-split`.

## Goal

In a task's Session mode, show up to four tabs at once (Claude beside a shell,
say) and place them freely. Terminals and background runs only: Files,
Integration and the right column stay as they are, and so does the classic
terminal panel.

## Model

- A task has a **layout**: a tree whose leaves are panes (1 to 4) and whose
  nodes split side by side or stacked, with a ratio. Each pane has its own tab
  strip and its own shown tab. A tab is in exactly one pane.
- **Active** is the tab with the keyboard, one per task (`activeTabId`): the
  status bar, Interrupt/Stop, the header tile and the hooks banner speak of it.
- **Visible** is every tab drawn (`visibleTabs`, `isVisible`): unread dots,
  notifications, the feed's "born read", closing after a clean exit and "Go to
  tab" on permission cards follow it.
- The layout is a pure module (split, move, close, resize ratios), tested
  without a DOM. The surface publishes what it really draws with `setDrawn`,
  and takes it back when it unmounts: the classic interface shares the store
  and shows one tab.

## Rendering

One `TerminalSurface` per task, as today. The terminal hosts stay one flat
list, positioned from the layout's rectangles. A host is never moved in the
DOM, so moving a tab keeps its session, its scrollback and its focus.

## Rules

- A new tab opens in the active pane. Closing the last tab of a pane removes
  the pane; its neighbour takes the room.
- Closing the active tab activates another tab **of the same pane** first.
- A focus or a click in a pane makes its shown tab active.
- Each pane keeps a minimum size. When the centre is too narrow, only the
  active pane is drawn, with every tab in its strip; the layout is kept and
  comes back when there is room.
- Any layout change re-arms Allow on the permission cards (`frameLayoutKey`).
- The PTY is resized at most a few times a second while a separator is
  dragged, and once at the end.
- The layout is saved by session id in its own `sessionStorage` key
  (`gitwand-terminal-layouts`), read as untrusted: a damaged one gives a single pane. It does not outlive the app,
  as the sessions do not.

## Controls

- The shortcuts and the command palette open a new shell in a new pane, right or
  below: Cmd+D and Cmd+Shift+D on macOS, Ctrl+Shift+D and Ctrl+Shift+O elsewhere
  (never Ctrl+D, it ends a shell). With no room, a message says so.
- A tab's context menu also moves the tab to a new pane or to another one, and
  goes back to a single pane. The palette has "single pane" too.
- Cmd+1 to 9 follow the panes, left to right and top to bottom.
- Drag a tab, by pointer events (HTML5 drag is unreliable in WebKit, see
  `RepoTabStrip.vue`): an edge splits, the centre moves it into the pane, the
  strip reorders. Escape cancels. An edge is the outer quarter of the terminal.
  When the panes would not all fit, or be five, the edge acts as the centre.
  A tab alone in its pane takes the pane with it, so two panes can swap.
- The order of the tabs is the task's, in the store: every pane follows it, and
  the tab record keeps it over a reload. While the task is split but too narrow
  to show it, a drag only reorders.
- Separators: `role="separator"`, arrow keys, double click for equal halves.
- Strings in `locales/workspace/*.ts`, five languages.

## Resizing a terminal

The emulator does not reflow. A row cut by a narrower screen keeps its cut
cells and shows them again once widened; a write or an erase on the row drops
them. A long line is therefore clipped, not wrapped, while the pane is narrow.
Reflow was left out: the CLIs redraw relative to the cursor, and rows moving
under them would leave remains on screen.

## Slices

1. Cut rows come back when widened. _(done 2026-12-31)_
2. Active and visible told apart in the store and its readers, nothing changes
   on screen. _(done 2026-12-31)_
3. Layout module, panes, split by menu and shortcut, separators, narrow
   fallback, reload. _(done 2026-12-31)_
4. Drag and drop, reordering. _(done 2026-12-31)_

QA of 3 and 4: `dev:web`, then the packaged macOS app by the maintainer (debug
build, 2026-12-31), both passed. Windows and Linux owed.

Each of 3 and 4: `dev:web` QA in dark and light, then the packaged app (WebKit
pointer capture, real Claude Code and Codex redrawing on resize).
