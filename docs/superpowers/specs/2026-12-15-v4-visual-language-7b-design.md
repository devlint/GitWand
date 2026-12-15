# v4 visual language, slice 7b — dialogs' frames and the rail windows in the right column

Addendum to `2026-12-14-v4-workspace-visual-language-design.md` (the "Git rails" spec). It amends that spec's non-goals for this slice only.

Sources:
- the maintainer's decision of 2026-12-14 (ROADMAP, "Every rail window in the right column, not a modal");
- slice 7a's split (ROADMAP, "Slice 7b (planned)");
- the maintainer's "go" of 2026-12-15. With that go, the maintainer left the remaining calls to the builder; they are marked **call** below.

## Why

The workspace is built as panels on a ground: the centre, and one split pane beside it for the Git Tree, the PR and the restore points.

The rail's other buttons still open v3 modal windows. Those windows cover the task, use the classic look, and break that model.

The dialogs that must stay modal open in v3's frame too, because `BaseModal` teleports to `<body>`, outside `.ws-root`. Neither the `--ws-*` variables nor the token remap reach them.

## Goals

1. **Dialogs' frames.** Every dialog the workspace opens takes the workspace's frame in both themes:
   - the panel colour, the strong border, the 14 px radius and the popover shadow on the frame;
   - workspace text colours;
   - a header like the pane head;
   - the dialog's own buttons keep their levels.

   The dialogs concerned:
   - confirm dialog;
   - `NewTaskDialog`;
   - `SettingsPanel`;
   - `UpdateModal`;
   - `WorktreeRemoveDialog`;
   - `WorktreeHookTrustModal`;
   - `CreateIssueModal` when it stays modal;
   - `SearchPalette`;
   - `FolderPicker`;
   - the inner dialogs of the rail windows.
2. **Rail windows in the pane.** Stash manager, Tags, Worktrees, Submodules, Release notes and New issue open as views of the split pane beside the task. The rail tile of the view on show is pressed, as for tree, PR and restore. The pane has the shared head (`.ws-pane-head`: the rail icon, the title and ✕) and the window's content below it. There is no backdrop, the task stays visible, and the pane uses the same resizable width.
3. **The classic interface is unchanged.** Every shared component renders exactly as today when it is not inside the workspace. Tests pin that.

## Non-goals

- Redesigning the insides of the v3 windows: their lists, forms and buttons keep their v3 markup. They pick up workspace colours only through the token remap that already applies inside `.ws-root`.
- **Stash actions from the Git Tree pane.** The ROADMAP item says they "open there too", but none exist: the workspace's `CommitGraph` is `read-only`, so its stash menu cannot be reached. Building them would be new behaviour (**call**: not built; a ROADMAP follow-up).
- No new setting, shortcut or Tauri command. The windows keep their props, emits and reads.

## Amendment to the main spec's non-goals

"No new behaviour" is lifted for one thing only: **where** the rail windows open (the pane instead of a modal). This is the maintainer's 2026-12-14 decision. Everything a window does inside stays the same.

## Design

### A workspace marker for shared components (call)

The workspace root provides an injection key. BaseModal and FolderPicker read it with `inject(key, null)`, so the classic interface, which provides nothing, behaves exactly as today. The key lives in a small module that the main chunk may import: a symbol and a type, no CSS.

Two values:
- **`modal`**: the default the workspace root provides. A dialog stays a teleported modal, and its overlay and panel gain the class `ws-modal`.
- **`embedded`**: provided by the pane container that hosts a rail window.
  - BaseModal renders **inline**: no Teleport, no overlay, no backdrop, no focus trap, no auto-focus steal, no window-level Esc listener and no `aria-modal`.
  - It fills the pane and draws its body and footer, with its header turned into the pane head (or hidden in favour of the pane's own head; the plan picks one and tests it).
  - An embedded BaseModal provides `modal` again to its children. A dialog opened from inside an embedded window (Tags' retag dialog, `WorktreeRemoveDialog`, the nested Release notes) is therefore a real modal again, with the workspace frame.

### Variables outside `.ws-root` (call)

A teleported dialog sits outside `.ws-root`, so the `--ws-*` variables and the `--color-*` remap must also be declared for `.ws-modal`: the same block, selector `.ws-root, .ws-modal`, for both themes.

This stays in `workspaceTheme.css`. That file loads with the workspace chunk, which is always loaded when a `ws-modal` exists.

The frame rules (`.ws-modal.base-modal`, the header and the footer) live in the same sheet. Nothing is added to `main.css` or to the main chunk, apart from the few lines BaseModal and FolderPicker need to read the key and bind a class. The main bundle budget may grow by those bytes only; the plan measures them and reports them.

### Rail windows as pane views (call)

- **The view model.**
  - `usePaneView` gains the six window views next to `tree`, `pr` and `restore`.
  - `ToolWindows.vue` is replaced by a pane host inside the split-pane slot. The rail's `@run` for these actions becomes a view toggle.
  - The window is rendered inside the pane with the `embedded` key, and keeps the props and emits `toolWindows` wires today.
  - The window's `close` emit closes the view, so ✕ and a window's own Cancel or Done both work.
- **Width.** The pane's existing width and resizer. The windows are fixed-width in v3, so their content must fit 360 px or more. Where it does not, it scrolls horizontally inside the pane rather than being cut: the plan lists which windows need a min-width tweak, scoped to the embedded case.
- **Keyboard.**
  - Esc on a pane view does what Esc does in the Git Tree pane today: nothing global.
  - ✕ closes, and focus returns to the rail tile as `closePane` does.
  - Inner forms keep their own Esc.
- **One view at a time.** Opening a window replaces the tree, PR or restore view of that task, like the views replace each other today. The view is remembered per task in memory, as today.
- **No room.** When the pane has no room (`widthFor` = 0), a rail window **falls back to the modal** (`modal` key, workspace frame) rather than doing nothing. That also settles slice 4's follow-up for these six buttons (**call**). The tree, PR and restore views keep today's behaviour, which stays a follow-up.
- **New issue.** `CreateIssueModal` opens in the pane like the others when it comes from the rail. It stays a modal when another surface opens it (a PR review, a diff selection), because those come from inside a pane or the centre (**call**).

## Data

Nothing new. Each window reads what it reads today, from the task's `cwd` captured at open.

## Constraints carried from the main spec

- Both themes. Contrast at 4.5:1 for text and 3:1 for graphics, enforced by the contrast test.
- No pill buttons.
- No transition or animation added.
- Workspace strings through `tw()` in the 5 dictionaries.
- New files in `map/domains.mjs`.
- The classic interface is unchanged.
- The total budget is raised to the measured figure and reported.

## Build order

1. **Part 1: dialogs.** The marker key, BaseModal's and FolderPicker's `modal` class, the variables on `.ws-modal`, the frame rules, and the classic-unchanged tests.
2. **Part 2: windows in the pane.** BaseModal's `embedded` mode, the pane host, the six views on the rail, the fallback to modal, and the inner dialogs back to modal.

Each part is checked in dev:web in both themes before the next one starts.

## Left to the builder

- The key's name and module.
- Whether the embedded window keeps BaseModal's header styled as the pane head, or hides it and lets the host draw `.ws-pane-head`.
- Exact frame values, from the existing `--ws-*` variables.
- Which windows need a min-width tweak.
