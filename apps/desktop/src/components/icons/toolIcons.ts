/**
 * Tool icons — stroke paths in a 24×24 viewBox, drawn with
 * stroke="currentColor" and no fill (see ToolIcon.vue). The v3 tools reuse
 * the action bar / dock glyphs; the rest are Lucide-style at a 1.8 stroke.
 */
export type ToolIconName =
  | "stash" | "tag" | "worktree" | "submodule" | "issue" | "release"
  | "tree" | "pr" | "dashboard" | "search"
  | "session" | "files" | "integration" | "new-task" | "folder" | "settings" | "back" | "theme";

/** A circle as one path (two half arcs), so every icon is `d` strings only. */
const circle = (cx: number, cy: number, r: number): string =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

/** A rectangle as one path. */
const rect = (x: number, y: number, w: number, h: number): string =>
  `M${x} ${y}h${w}v${h}h${-w}z`;

export const TOOL_ICONS: Record<ToolIconName, readonly string[]> = {
  // AppHeader action bar: stash (box), tags, worktrees, submodules, release notes.
  stash: ["M21 8v13H3V8", "M1 3h22v5H1z", "M10 12h4"],
  tag: ["M3 3h8l10 10-8 8L3 11V3z", circle(7.5, 7.5, 1.4)],
  worktree: [
    circle(7, 6, 2.6), circle(7, 18, 2.6), circle(17, 12, 2.6),
    "M7 8.6v6.8", "M14.4 12H11a4 4 0 0 1-4-4",
  ],
  submodule: [
    rect(3, 3, 7, 7), rect(14, 3, 7, 7), rect(8.5, 14, 7, 7),
    "M6.5 10v2M17.5 10v2M6.5 12h11",
  ],
  issue: [circle(12, 12, 9), circle(12, 12, 1.6)],
  release: [
    "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z",
    "M14 2v6h6", "M8 13h8", "M8 17h5",
  ],
  // AppDock: Git Tree, PRs, Dashboard.
  tree: [
    circle(18, 18, 3), circle(6, 6, 3),
    "M13 6h3a2 2 0 0 1 2 2v7", "M6 9v12",
  ],
  pr: [
    circle(6, 6, 3), circle(6, 18, 3), circle(18, 12, 3),
    "M6 9v6", "M18 9a9 9 0 0 1-9 9",
  ],
  dashboard: [rect(3, 3, 7, 7), rect(14, 3, 7, 7), rect(14, 14, 7, 7), rect(3, 14, 7, 7)],
  search: [circle(11, 11, 7), "M21 21l-5-5"],
  // Workspace.
  session: ["M4 17l6-6-6-6", "M12 19h8"],
  files: [
    "M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z",
    "M13 2v7h7",
  ],
  integration: [
    circle(6, 5, 2.4), circle(6, 19, 2.4), circle(18, 12, 2.4),
    "M6 7.4v9.2", "M15.6 12H12a6 6 0 0 1-6-6",
  ],
  "new-task": [circle(12, 12, 9), "M12 8v8", "M8 12h8"],
  folder: ["M3 5h6l2 2h10v12H3z"],
  settings: [
    circle(12, 12, 3),
    "M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1",
  ],
  back: ["M19 12H5", "M12 19l-7-7 7-7"],
  theme: ["M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"],
};
