/**
 * Tool icons — stroke paths in a 24×24 viewBox, drawn with
 * stroke="currentColor" and no fill (see ToolIcon.vue). The v3 tools reuse
 * the classic header's and dock's glyphs (AppHeader.vue's 16-unit ones scaled
 * by 1.5); the rest are Lucide-style at a 1.8 stroke.
 */
export type ToolIconName =
  | "stash" | "tag" | "worktree" | "submodule" | "issue" | "release"
  | "tree" | "pr" | "restore" | "guardrails" | "help" | "dashboard" | "search"
  | "session" | "files" | "integration" | "new-task" | "folder" | "settings" | "back" | "theme" | "home" | "interrupt" | "stop"
  | "split-right" | "split-down";

/** A circle as one path (two half arcs), so every icon is `d` strings only. */
const circle = (cx: number, cy: number, r: number): string =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

/** A rectangle as one path. */
const rect = (x: number, y: number, w: number, h: number): string =>
  `M${x} ${y}h${w}v${h}h${-w}z`;

export const TOOL_ICONS: Record<ToolIconName, readonly string[]> = {
  // AppHeader action bar. Stash is its glyph as is (already 24 units); tag is
  // a Lucide-style tag; worktrees, submodules and release notes are its 16-unit
  // glyphs scaled by 1.5.
  stash: ["M21 8v13H3V8", "M1 3h22v5H1z", "M10 12h4"],
  "split-right": [rect(3, 4, 18, 16), "M12 4v16"],
  "split-down": [rect(3, 4, 18, 16), "M3 12h18"],
  tag: ["M3 3h8l10 10-8 8L3 11V3z", circle(7.5, 7.5, 1.4)],
  // Three squares joined (AppHeader's worktrees button).
  worktree: [
    rect(3, 3, 7.5, 7.5), rect(13.5, 3, 7.5, 7.5), rect(8.25, 13.5, 7.5, 7.5),
    "M6.75 10.5v2.25M17.25 10.5v2.25M6.75 12.75h10.5",
  ],
  // A square in a square (AppHeader's submodules button).
  submodule: [rect(4.5, 4.5, 15, 15), rect(9, 9, 6, 6)],
  issue: [circle(12, 12, 9), circle(12, 12, 1.6)],
  // AiSparkle's two stars, stroked (AppHeader's release notes button).
  release: [
    "M12 2l2.2 6.6L20.8 12l-6.6 2.2L12 20.8l-2.2-6.6L3.2 12l6.6-2.2L12 2z",
    "M19 3l.9 2.7L22.5 6l-2.6.7L19 9.3l-.9-2.7L15.5 6l2.6-.7L19 3z",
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
  // Restore points: a counter-clockwise arrow around a clock's hands (Lucide "history").
  // Lucide "shield".
  guardrails: ["M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"],
  restore: [
    "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5", "M12 7v5l4 2",
  ],
  help: [circle(12, 12, 9), "M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3", "M12 17h.01"],
  dashboard: [rect(3, 3, 7, 7), rect(14, 3, 7, 7), rect(14, 14, 7, 7), rect(3, 14, 7, 7)],
  search: [circle(11, 11, 7), "M21 21l-5-5"],
  // Workspace.
  interrupt: ["M9 6v12", "M15 6v12"],
  stop: [rect(6, 6, 12, 12)],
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
  // The classic header's settings button: three sliders (not a sun beside the theme's moon).
  // The rails stop at each knob: the icon has no fill to hide them under it.
  settings: [
    "M3.75 6H6M10.5 6h9.75", circle(8.25, 6, 2.25),
    "M3.75 12h9.75M18 12h2.25", circle(15.75, 12, 2.25),
    "M3.75 18h4.5M12.75 18h7.5", circle(10.5, 18, 2.25),
  ],
  back: ["M19 12H5", "M12 19l-7-7 7-7"],
  theme: ["M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"],
  // Lucide "house".
  home: [
    "M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8",
    "M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  ],
};
