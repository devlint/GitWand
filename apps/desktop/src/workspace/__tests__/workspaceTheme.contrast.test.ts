/**
 * workspaceTheme.css: the workspace's own variables must keep their contrast
 * in both themes. Reads the opaque values of the variables themselves
 * (jsdom resolves no cascade), so a value edited later fails here.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_AVATAR_HUES } from "../repoAvatar";
import { splitSelectorList, strip } from "./cssRules";

const css = strip(readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf8"));

const DARK = [".ws-root", ".ws-modal"];
const LIGHT = ['[data-theme="light"] .ws-root', '[data-theme="light"] .ws-modal'];

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Every rule of `source` as [selector list, body]. */
const rules = (source: string): Array<[string[], string]> =>
  [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [splitSelectorList(m[1].trim().replace(/\s+/g, " ")), m[2]]);

/** The bodies of the rules whose selector list is exactly `list`, in order. */
const rulesWithList = (source: string, list: string[]) => rules(source).filter(([l]) => sameList(l, list)).map(([, body]) => body);

/** The `--ws-*: value;` declarations of the rule whose selector list is exactly `selector` (in order). */
function blockVars(source: string, selector: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const body of rulesWithList(source, selector)) {
    for (const d of body.matchAll(/(--ws-[\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim();
  }
  return out;
}

function themeVars(source: string, theme: "dark" | "light"): Record<string, string> {
  const dark = blockVars(source, DARK);
  const vars = theme === "dark" ? dark : { ...dark, ...blockVars(source, LIGHT) };
  // A `var(--ws-x)` value resolves through the same theme's map.
  for (const k of Object.keys(vars)) {
    const ref = /^var\((--ws-[\w-]+)\)$/.exec(vars[k]);
    if (ref && vars[ref[1]]) vars[k] = vars[ref[1]];
  }
  return vars;
}

/** An 8-digit `top` composited on a 6-digit `under`, rounded per channel. */
function over(top: string, under: string): string {
  if (/^#[0-9a-f]{6}$/i.test(top)) return top; // already opaque
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(top);
  if (!m) throw new Error(`over() needs a 6- or 8-digit hex, got "${top}"`);
  const a = parseInt(m[2], 16) / 255;
  return "#" + [0, 2, 4].map((i) => {
    const t = parseInt(m[1].slice(i, i + 2), 16), u = parseInt(under.slice(1 + i, 3 + i), 16);
    return Math.round(t * a + u * (1 - a)).toString(16).padStart(2, "0");
  }).join("");
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`contrast() needs a 6-digit hex, got "${hex}"`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = 4.5, GRAPHIC = 3;
const PAIRS: Array<[fg: string, bg: string, min: number]> = [
  ["--ws-text", "--ws-ground", TEXT], ["--ws-text", "--ws-panel", TEXT],
  ["--ws-text-secondary", "--ws-ground", TEXT], ["--ws-text-secondary", "--ws-tile", TEXT],
  ["--ws-text-muted", "--ws-ground", TEXT], ["--ws-text-muted", "--ws-panel", TEXT],
  ["--ws-text-muted", "--ws-inset", TEXT], ["--ws-text-muted", "--ws-sel-bg", TEXT],
  ["--ws-link", "--ws-ground", TEXT], ["--ws-link", "--ws-panel", TEXT],
  ["--ws-link", "--ws-sel-bg", TEXT],
  ["--ws-waiting-text", "--ws-ground", TEXT], ["--ws-badge-text", "--ws-waiting", TEXT],
  ["--ws-add", "--ws-ground", TEXT], ["--ws-del", "--ws-ground", TEXT],
  ["--ws-add", "--ws-sel-bg", TEXT], ["--ws-del", "--ws-sel-bg", TEXT],
  ["--ws-on-accent", "--ws-accent", TEXT], ["--ws-on-accent", "--ws-accent-hover", TEXT],
  ["--ws-waiting-ring", "--ws-ground", GRAPHIC], ["--ws-working", "--ws-ground", GRAPHIC],
  ["--ws-you", "--ws-ground", GRAPHIC], ["--ws-pr-ring", "--ws-ground", GRAPHIC],
  ["--ws-idle", "--ws-ground", GRAPHIC],
];
// Opaque in the light theme only (the dark ones are translucent).
const LIGHT_ONLY: typeof PAIRS = [
  ["--ws-pr-text", "--ws-pr-chip-bg", TEXT], ["--ws-danger-text", "--ws-danger-bg", TEXT],
  ["--ws-waiting-counter-text", "--ws-waiting-counter-bg", TEXT],
  ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT],
];

const SLICE4: Array<[fg: string, bg: string, min: number, under?: string]> = [
  ["--ws-text-muted", "--ws-track", TEXT],            // mode segments at rest
  ["--ws-chevron", "--ws-track", GRAPHIC],
  ["--ws-waiting-counter-text", "--ws-waiting-counter-bg", TEXT, "--ws-track"],
  ["--ws-text", "--ws-accent-soft", TEXT, "--ws-track"], // the current mode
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
  // The permission card's toggle (link), plain Deny on hover, and Confirm.
  ["--ws-link", "--ws-perm-bg", TEXT],
  ["--ws-danger-text", "--ws-hover", TEXT, "--ws-perm-bg"],
  ["--ws-danger-text", "--ws-danger-bg", TEXT, "--ws-perm-bg"],
];
const AGENT_LINES = ["--ws-agent-claude", "--ws-agent-codex", "--ws-agent-opencode", "--ws-agent-antigravity", "--ws-agent-vibe", "--ws-agent-shell"];
// A sidebar row's pull request chip, on the ground and on the selected row: its number and its checks' mark.
for (const under of ["--ws-ground", "--ws-sel-bg"]) {
  SLICE4.push(["--ws-text-secondary", "--ws-seg-count-bg", TEXT, under], ["--ws-pr-text", "--ws-pr-chip-bg", TEXT, under], ["--ws-text-muted", under, TEXT]);
  for (const mark of ["--ws-danger-text", "--ws-waiting-text", "--ws-pr-text"]) {
    SLICE4.push([mark, "--ws-seg-count-bg", GRAPHIC, under], [mark, under, GRAPHIC]);
  }
}
for (const v of AGENT_LINES) SLICE4.push([v, "--ws-inset", GRAPHIC], [v, "--ws-panel", GRAPHIC]);
const LIGHT_ONLY_4: typeof SLICE4 = [["--ws-term-thumb", "--ws-inset", GRAPHIC]];

const SLICE4_NAMES = [
  "track", "chevron", "radius-frame", "term-fg", "chip-bg", "chip-shadow",
  "perm-bg", "perm-border", "perm-title", "agent-claude", "agent-codex", "agent-opencode",
  "agent-antigravity", "agent-vibe", "agent-shell", "frame-gap",
].map((n) => `--ws-${n}`);

const SLICE5: Array<[fg: string, bg: string, min: number, under?: string]> = [
  ["--ws-text", "--ws-seg-on-bg", TEXT, "--ws-track"],
  ["--ws-text-secondary", "--ws-seg-count-bg", TEXT, "--ws-track"],
  ["--ws-text-secondary", "--ws-inset", TEXT], // row names
  ["--ws-text-muted", "--ws-inset", TEXT], // folders, hunk headers
  ["--ws-text-muted", "--ws-sel-bg", TEXT],
  ["--ws-text", "--ws-sel-bg", TEXT],
  ["--ws-add", "--ws-inset", TEXT], ["--ws-del", "--ws-inset", TEXT],
  ["--ws-add", "--ws-sel-bg", TEXT], ["--ws-del", "--ws-sel-bg", TEXT],
  ["--ws-accent", "--ws-inset", GRAPHIC], ["--ws-accent", "--ws-sel-bg", GRAPHIC], // the list cursor
  ["--ws-text", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-text", "--ws-diff-del-bg", TEXT, "--ws-inset"],
  ["--ws-diff-lineno", "--ws-inset", TEXT],
  ["--ws-diff-lineno", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-diff-lineno", "--ws-diff-del-bg", TEXT, "--ws-inset"],
  ["--ws-add", "--ws-diff-add-bg", TEXT, "--ws-inset"], ["--ws-del", "--ws-diff-del-bg", TEXT, "--ws-inset"],
  ["--ws-text-muted", "--ws-field-bg", TEXT], // placeholders
  ["--ws-text", "--ws-field-bg", TEXT],
  ["--ws-field-border", "--ws-inset", GRAPHIC], ["--ws-field-border", "--ws-field-bg", GRAPHIC],
  ["--ws-empty-icon", "--ws-inset", GRAPHIC],
  ["--ws-link", "--ws-btn-secondary-bg", TEXT, "--ws-inset"], // Edit / Blame when on
  // The changes list (Task 3): a hovered row, the error line and the conflict mark, the uncommitted dot.
  ["--ws-text-secondary", "--ws-hover", TEXT, "--ws-inset"],
  ["--ws-text-muted", "--ws-hover", TEXT, "--ws-inset"], // folder and old path on a hovered row
  ["--ws-danger-text", "--ws-inset", TEXT],
  ["--ws-badge-m-text", "--ws-inset", GRAPHIC], ["--ws-badge-m-text", "--ws-sel-bg", GRAPHIC],
  // workspaceFiles.css (Task 5): toolbar buttons on the header, the file tabs, the tree's status letters.
  ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT, "--ws-inset"],
  ["--ws-btn-secondary-text", "--ws-btn-secondary-hover", TEXT, "--ws-inset"],
  ["--ws-link", "--ws-btn-secondary-hover", TEXT, "--ws-inset"], // Edit / Blame on, hovered
  ["--ws-text", "--ws-hover", TEXT, "--ws-inset"], // hovered tab
  ["--ws-accent", "--ws-panel", GRAPHIC], // active tab underline, its dirty dot
  ["--ws-accent", "--ws-hover", GRAPHIC, "--ws-inset"], // dirty dot on a hovered tab
];
// Final review: the list resizer's keyboard mark (solid accent) on the inset and the panel.
SLICE5.push(["--ws-accent", "--ws-inset", GRAPHIC], ["--ws-accent", "--ws-panel", GRAPHIC]);
// Shipped pairs the review found unpinned: a link on the inset, Commit anyway (waiting
// text on a secondary button over the inset), a hovered danger action, a danger line on
// the selected row.
SLICE5.push(
  ["--ws-link", "--ws-inset", TEXT],
  ["--ws-waiting-text", "--ws-btn-secondary-bg", TEXT, "--ws-inset"],
  ["--ws-waiting-text", "--ws-btn-secondary-hover", TEXT, "--ws-inset"], // Commit anyway, hovered
  ["--ws-danger-text", "--ws-hover", TEXT, "--ws-inset"],
  ["--ws-danger-text", "--ws-sel-bg", TEXT],
);
// The secondary hover carries the text and the secondary text (pinned above on the inset).
SLICE5.push(["--ws-text", "--ws-btn-secondary-hover", TEXT, "--ws-inset"],
            ["--ws-text-secondary", "--ws-btn-secondary-hover", TEXT, "--ws-inset"]);
// The File view's active line: its gutter number on the hover shade over the inset.
SLICE5.push(["--ws-diff-lineno", "--ws-hover", TEXT, "--ws-inset"]);
// The tree's and the commit panel's status letters, bare on a row (A, M, D, R colours).
for (const k of ["m", "a", "d", "r"]) {
  SLICE5.push([`--ws-badge-${k}-text`, "--ws-inset", TEXT], [`--ws-badge-${k}-text`, "--ws-sel-bg", TEXT],
              [`--ws-badge-${k}-text`, "--ws-hover", TEXT, "--ws-inset"]);
}
// Ignored tree rows (muted, italic): --ws-text-muted on the inset, a hovered row and
// the selected row, all pinned above.
for (const k of ["m", "a", "d", "r"]) {
  SLICE5.push([`--ws-badge-${k}-text`, `--ws-badge-${k}-bg`, TEXT, "--ws-inset"],
              [`--ws-badge-${k}-text`, `--ws-badge-${k}-bg`, TEXT, "--ws-sel-bg"]);
}
const SLICE5_NAMES = ["seg-on-bg", "seg-on-shadow", "seg-count-bg", "badge-m-bg", "badge-m-text",
  "badge-a-bg", "badge-a-text", "badge-d-bg", "badge-d-text", "badge-r-bg", "badge-r-text",
  "field-bg", "field-border", "diff-add-bg", "diff-del-bg", "diff-lineno", "empty-icon"].map((n) => `--ws-${n}`);

/** The four PR chip tones of Integration: [text, tint]. */
const CHIP_TONES: ReadonlyArray<[text: string, tint: string]> = [
  ["--ws-pr-text", "--ws-pr-chip-bg"], ["--ws-danger-text", "--ws-danger-bg"],
  ["--ws-badge-r-text", "--ws-badge-r-bg"], ["--ws-text-secondary", "--ws-seg-count-bg"],
];
/** Where a chip sits: every card (inset), the current card's warm start, and the panel for safety. */
const CHIP_GROUNDS = ["--ws-inset", "--ws-perm-bg", "--ws-panel"] as const;

const SLICE6: Array<[fg: string, bg: string, min: number, under?: string]> = [
  // Step dots on the panel (the rail sits on the Integration root, a panel).
  ["--ws-step-dot-text", "--ws-step-dot-bg", TEXT],
  ["--ws-step-cur-dot-text", "--ws-step-cur-dot-bg", TEXT],
  ["--ws-step-done-dot-text", "--ws-step-done-dot-bg", TEXT],
  ["--ws-step-cur-dot-bg", "--ws-panel", GRAPHIC], ["--ws-step-done-dot-bg", "--ws-panel", GRAPHIC],
  // Text in a card: the inset (every card) and the warm start of the current card.
  ...(["--ws-text", "--ws-text-secondary", "--ws-text-muted", "--ws-link", "--ws-danger-text", "--ws-pr-text", "--ws-waiting-text"] as const)
    .flatMap((fg) => [[fg, "--ws-inset", TEXT], [fg, "--ws-perm-bg", TEXT]] as Array<[string, string, number]>),
  // PR chips: text on the tint, over both card grounds and the panel (TEXT). The ↗ focus ring is the
  // tone's text colour (currentColor): on the tint (GRAPHIC), and, since it sits 3 px out while the chip
  // has 2 px of vertical padding, also on the bare card ground and the panel (GRAPHIC).
  ...CHIP_TONES.flatMap(([fg, tint]) => [
    ...CHIP_GROUNDS.map((g) => [fg, tint, TEXT, g] as [string, string, number, string]),
    ...CHIP_GROUNDS.map((g) => [fg, tint, GRAPHIC, g] as [string, string, number, string]),
    ...CHIP_GROUNDS.map((g) => [fg, g, GRAPHIC] as [string, string, number]),
  ]),
  // Buttons and fields in the warm card.
  ["--ws-btn-secondary-text", "--ws-btn-secondary-hover", TEXT, "--ws-perm-bg"],
  ["--ws-field-border", "--ws-perm-bg", GRAPHIC], ["--ws-accent", "--ws-perm-bg", GRAPHIC],
  // Lanes on the right column's inset.
  ["--ws-accent", "--ws-inset", GRAPHIC], ["--ws-text-muted", "--ws-inset", GRAPHIC], ["--ws-idle", "--ws-inset", GRAPHIC],
  // Restore rail on the pane (a panel), and its rows hovered.
  ["--ws-accent", "--ws-panel", GRAPHIC], ["--ws-you", "--ws-panel", GRAPHIC], ["--ws-idle", "--ws-panel", GRAPHIC],
  ["--ws-text", "--ws-hover", TEXT, "--ws-panel"], ["--ws-text-muted", "--ws-hover", TEXT, "--ws-panel"],
  ["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT, "--ws-panel"],
  // The session head (one string, secondary text) on the pane; a refused Go back's muted label on the
  // button over the bare panel (focused, not hovered); over the hovered row is pinned below (three layers).
  ["--ws-text-secondary", "--ws-panel", TEXT], ["--ws-text-muted", "--ws-btn-secondary-bg", TEXT, "--ws-panel"],
  // Residual list on the inset: the current file and its focus.
  ["--ws-text", "--ws-sel-bg", TEXT], ["--ws-accent", "--ws-sel-bg", GRAPHIC],
  // The residual's hint and alert sit below the frame, in the step card: the inset or the warm start
  // of the current card (pinned above), or the bare panel when the card is "later" (transparent).
  ["--ws-text-muted", "--ws-panel", TEXT], ["--ws-danger-text", "--ws-panel", TEXT],
];
const SLICE6_NAMES = ["step-dot-bg", "step-dot-text", "step-cur-dot-bg", "step-cur-dot-text",
  "step-done-dot-bg", "step-done-dot-text", "step-cur-border"].map((n) => `--ws-${n}`);

const SLICE7: Array<[fg: string, bg: string, min: number, under?: string]> = [
  // The rail's icons and names on the ground (muted: a disabled rail, pinned in PAIRS).
  ["--ws-rail-icon", "--ws-ground", TEXT], ["--ws-rail-icon-hover", "--ws-rail-tile-hover", TEXT],
  ["--ws-on-accent", "--ws-accent", GRAPHIC], ["--ws-accent", "--ws-ground", GRAPHIC], // the shown view
  // Accent icon tiles (pane heads, empty states) on the panel.
  ["--ws-empty-icon", "--ws-accent-soft", GRAPHIC, "--ws-panel"],
  ["--ws-text-secondary", "--ws-panel", TEXT],                   // the empty state's sentence
  // Activity markers on the panel, and over a hovered row.
  ...(["--ws-waiting-ring", "--ws-you", "--ws-pr-ring", "--ws-danger-text", "--ws-idle"] as const).flatMap((fg) => [
    [fg, "--ws-panel", GRAPHIC], [fg, "--ws-hover", GRAPHIC, "--ws-panel"],
  ] as Array<[string, string, number, string?]>),
  ["--ws-text", "--ws-hover", TEXT, "--ws-panel"], ["--ws-text-muted", "--ws-hover", TEXT, "--ws-panel"],
  // Strips: the error line, the notice line; the hooks card.
  ["--ws-text", "--ws-danger-bg", TEXT, "--ws-panel"], ["--ws-text", "--ws-accent-soft", TEXT, "--ws-panel"],
  ["--ws-text-muted", "--ws-inset", TEXT], ["--ws-danger-text", "--ws-inset", TEXT],
];
// The empty session's cards on the panel.
for (const bg of ["--ws-card", "--ws-card-hover"]) {
  SLICE7.push(["--ws-text", bg, TEXT], ["--ws-text-secondary", bg, TEXT], ["--ws-text-muted", bg, TEXT], ["--ws-empty-icon", bg, GRAPHIC]);
}
// Session's status bar: its words on the terminal frame's foot (the inset) and on the launcher's (the panel).
for (const bg of ["--ws-inset", "--ws-panel"]) {
  for (const fg of ["--ws-text-secondary", "--ws-text-muted", "--ws-pr-text", "--ws-waiting-text", "--ws-danger-text"]) SLICE7.push([fg, bg, TEXT]);
  SLICE7.push(["--ws-text-secondary", "--ws-chip-bg", TEXT, bg]);
}
// New task, on the sidebar's ground.
SLICE7.push(["--ws-btn-secondary-text", "--ws-btn-secondary-bg", TEXT, "--ws-ground"], ["--ws-btn-secondary-text", "--ws-btn-secondary-hover", TEXT, "--ws-ground"]);
const SLICE7_NAMES = ["card", "card-hover", "rail-icon", "rail-icon-hover", "rail-tile-hover",
  "popover-shadow"].map((n) => `--ws-${n}`);

const TABLE_NAMES = [
  "ground", "panel", "panel-border", "panel-shadow", "inset", "inset-border", "raised",
  "tile", "tile-shadow", "line", "line-strong", "hover", "text", "text-secondary", "text-muted",
  "trunk", "accent", "accent-hover", "accent-soft", "focus", "glow", "on-accent", "link",
  "sel-bg", "sel-ring", "sel-shadow", "halo-header", "waiting", "waiting-ring", "waiting-text",
  "waiting-counter-bg", "waiting-counter-text", "badge-text", "working", "you", "pr", "pr-ring",
  "pr-text", "pr-chip-bg", "danger-text", "danger-bg", "danger-border", "idle", "add", "del",
  "btn-secondary-bg", "btn-secondary-border", "btn-secondary-text", "btn-secondary-hover",
  "radius-row", "radius-panel", "radius-btn", "radius-sm", "gap",
].map((n) => `--ws-${n}`);

function check(vars: Record<string, string>, [fg, bg, min]: [string, string, number], theme: string) {
  expect(vars[fg], `${theme}: ${fg} missing`).toBeTruthy();
  expect(vars[bg], `${theme}: ${bg} missing`).toBeTruthy();
  const ratio = contrast(vars[fg], vars[bg]);
  expect(ratio, `${theme}: ${fg} (${vars[fg]}) on ${bg} (${vars[bg]}) is ${ratio.toFixed(2)}, needs ${min}`).toBeGreaterThanOrEqual(min);
}

function check4(vars: Record<string, string>, [fg, bg, min, under]: [string, string, number, string?], theme: string) {
  expect(vars[fg], `${theme}: ${fg} missing`).toBeTruthy();
  expect(vars[bg], `${theme}: ${bg} missing`).toBeTruthy();
  if (under) expect(vars[under], `${theme}: ${under} missing`).toBeTruthy();
  const ground = under ? over(vars[bg], vars[under]) : vars[bg];
  const ratio = contrast(vars[fg], ground);
  expect(ratio, `${theme}: ${fg} (${vars[fg]}) on ${bg}${under ? ` over ${under}` : ""} (${ground}) is ${ratio.toFixed(2)}, needs ${min}`).toBeGreaterThanOrEqual(min);
}

describe("workspaceTheme.css contrast", () => {
  const themes = (["dark", "light"] as const).flatMap((t) => PAIRS.map((p) => [t, p] as const));
  it.each(themes)("every pinned pair meets its minimum, both themes (%s %j)", (theme, pair) => {
    check(themeVars(css, theme), pair, theme);
  });

  it.each(LIGHT_ONLY)("light-only pairs (opaque there) meet theirs (%s on %s)", (fg, bg, min) => {
    check(themeVars(css, "light"), [fg, bg, min], "light");
  });

  it("white initials on every avatar hue are at least 4.5:1", () => {
    expect(REPO_AVATAR_HUES.length).toBe(8);
    for (const h of REPO_AVATAR_HUES) expect(contrast("#ffffff", h), `white on ${h}`).toBeGreaterThanOrEqual(4.5);
  });

  it("every variable of the table is declared in the dark block", () => {
    const dark = blockVars(css, DARK);
    expect(TABLE_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });

  const themes4 = (["dark", "light"] as const).flatMap((t) => SLICE4.map((p) => [t, p] as const));
  it.each(themes4)("slice 4 pairs meet their minimum, both themes (%s %j)", (theme, pair) => {
    check4(themeVars(css, theme), pair, theme);
  });

  it.each(LIGHT_ONLY_4)("light-only slice 4 pairs meet theirs (%s on %s)", (fg, bg, min) => {
    check4(themeVars(css, "light"), [fg, bg, min], "light");
  });

  const themes5 = (["dark", "light"] as const).flatMap((t) => SLICE5.map((p) => [t, p] as const));
  it.each(themes5)("slice 5 pairs meet their minimum, both themes (%s %j)", (theme, pair) => {
    check4(themeVars(css, theme), pair, theme);
  });

  it("each badge's text over its square on a hovered row is at least 4.5:1, both themes", () => {
    // Three layers: the badge square over the hover tint, over the inset.
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      for (const k of ["m", "a", "d", "r"]) {
        const ground = over(v[`--ws-badge-${k}-bg`], over(v["--ws-hover"], v["--ws-inset"]));
        expect(contrast(v[`--ws-badge-${k}-text`], ground), `${theme}: badge ${k} on hover`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it("the count square on the checked segment keeps its text at 4.5:1, both themes", () => {
    // Two layers: the count square over the checked segment, over the track.
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      const ground = over(v["--ws-seg-count-bg"], over(v["--ws-seg-on-bg"], v["--ws-track"]));
      expect(contrast(v["--ws-text"], ground), `${theme}: text on the checked count`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it("a line number on a selected diff line keeps 4.5:1, both themes", () => {
    // DiffViewer's `.diff-line--selected` (shared, `!important`) paints
    // --color-accent-soft over the inset. Its two values are read from main.css,
    // dark block first, then light.
    const main = strip(readFileSync(resolve(__dirname, "../../assets/main.css"), "utf8"));
    const soft = [...main.matchAll(/--color-accent-soft:\s*rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)/g)]
      .map((m) => "#" + [m[1], m[2], m[3]].map((c) => Number(c).toString(16).padStart(2, "0")).join("")
        + Math.round(Number(m[4]) * 255).toString(16).padStart(2, "0"));
    expect(soft.length, "dark and light --color-accent-soft").toBe(2);
    (["dark", "light"] as const).forEach((theme, i) => {
      const v = themeVars(css, theme);
      const ground = over(soft[i], v["--ws-inset"]);
      const ratio = contrast(v["--ws-diff-lineno"], ground);
      expect(ratio, `${theme}: --ws-diff-lineno on the selected line (${ground}) is ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
    });
  });

  const themes6 = (["dark", "light"] as const).flatMap((t) => SLICE6.map((p) => [t, p] as const));
  it.each(themes6)("slice 6 pairs meet their minimum, both themes (%s %j)", (theme, pair) => {
    check4(themeVars(css, theme), pair, theme);
  });

  const themes7 = (["dark", "light"] as const).flatMap((t) => SLICE7.map((p) => [t, p] as const));
  it.each(themes7)("slice 7a pairs meet their minimum, both themes (%s %j)", (theme, pair) => {
    check4(themeVars(css, theme), pair, theme);
  });

  it("every variable of the slice 7a table is declared in the dark block", () => {
    const dark = blockVars(css, DARK);
    expect(SLICE7_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });

  it("every variable of the slice 7a table is declared in the light block", () => {
    const light = blockVars(css, LIGHT);
    expect(SLICE7_NAMES.filter((n) => !(n in light))).toEqual([]);
  });

  it("slice 7a hovers show on their surface, both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      expect(v["--ws-rail-tile-hover"], `${theme}: rail tile hover`).toBeTruthy();
      expect(v["--ws-rail-tile-hover"], `${theme}: rail tile hover equals the ground`).not.toBe(v["--ws-ground"]);
      expect(over(v["--ws-hover"], v["--ws-panel"]), `${theme}: row hover equals the panel`).not.toBe(v["--ws-panel"]);
    }
  });

  it("light rail values are the mockup's", () => {
    const light = themeVars(css, "light");
    expect(light["--ws-rail-icon"]).toBe("#3f3b5c");
  });

  it("a refused Go back's muted label on the button over a hovered restore row keeps 4.5:1, both themes", () => {
    // Three layers: the secondary button over the hover tint, over the panel.
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      const ground = over(v["--ws-btn-secondary-bg"], over(v["--ws-hover"], v["--ws-panel"]));
      const ratio = contrast(v["--ws-text-muted"], ground);
      expect(ratio, `${theme}: --ws-text-muted on ${ground} is ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it("the notice strip's link button label keeps 4.5:1, both themes", () => {
    // Three layers: the secondary button over the notice's accent tint, over the panel.
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      const ground = over(v["--ws-btn-secondary-bg"], over(v["--ws-accent-soft"], v["--ws-panel"]));
      const ratio = contrast(v["--ws-btn-secondary-text"], ground);
      expect(ratio, `${theme}: --ws-btn-secondary-text on ${ground} is ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it("every variable of the slice 6 table is declared in the dark block", () => {
    const dark = blockVars(css, DARK);
    expect(SLICE6_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });

  it("every variable of the slice 6 table is declared in the light block", () => {
    const light = blockVars(css, LIGHT);
    expect(SLICE6_NAMES.filter((n) => !(n in light))).toEqual([]);
  });

  it("slice 6 hovers show on their surface, both themes", () => {
    // A visible step, not one RGB unit: at least 1.05:1 against the surface.
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      const steps: Array<[string, string, string]> = [
        ["--ws-hover", "--ws-panel", "hover on the panel"],
        ["--ws-hover", "--ws-inset", "hover on the inset"],
        ["--ws-btn-secondary-hover", "--ws-perm-bg", "secondary hover on the warm card"],
      ];
      for (const [top, under, what] of steps) {
        const ratio = contrast(over(v[top], v[under]), v[under]);
        expect(ratio, `${theme}: ${what} is ${ratio.toFixed(3)}`).toBeGreaterThanOrEqual(1.05);
      }
    }
  });

  it("every variable of the slice 5 table is declared in the dark block", () => {
    const dark = blockVars(css, DARK);
    expect(SLICE5_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });

  it("the light added letter is the approved light + green", () => {
    // #15803d was 4.34:1 on a hovered row; #166534 is light --ws-add.
    const light = themeVars(css, "light");
    expect(light["--ws-badge-a-text"]).toBe("#166534");
    expect(light["--ws-badge-a-text"]).toBe(light["--ws-add"]);
  });

  it("a .7 mark in the focused tab's text colour is at least 3:1 on the inset, both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      const v = themeVars(css, theme);
      const a = Math.round(0.7 * 255).toString(16).padStart(2, "0");
      const mark = over(`${v["--ws-text"]}${a}`, v["--ws-inset"]);
      expect(contrast(mark, v["--ws-inset"]), `${theme}: tab ✕`).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });

  it("every variable of the slice 5 table is declared in the light block", () => {
    const light = blockVars(css, LIGHT);
    expect(SLICE5_NAMES.filter((n) => !(n in light))).toEqual([]);
  });

  it("light agent colours are their own darker variants", () => {
    const light = themeVars(css, "light"), dark = themeVars(css, "dark");
    expect([light["--ws-agent-claude"], light["--ws-agent-codex"], light["--ws-agent-antigravity"]]).toEqual(["#c2613f", "#5b7cf0", "#3b78e7"]);
    expect([dark["--ws-agent-claude"], dark["--ws-agent-codex"], dark["--ws-agent-antigravity"]]).toEqual(["#d97757", "#7a9dff", "#4285f4"]);
  });

  it("every variable of the slice 4 table is declared in the dark block", () => {
    const dark = blockVars(css, DARK);
    expect(SLICE4_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });

  it("the light terminal thumb is declared in the light block", () => {
    const light = blockVars(css, LIGHT);
    expect(light["--ws-term-thumb"]).toBe("#86829f");
    expect(light["--ws-term-thumb-hover"]).toBe("#6b6790");
  });

  it("slice 4 values that no contrast pair covers are pinned", () => {
    const dark = themeVars(css, "dark"), light = themeVars(css, "light");
    expect(dark["--ws-radius-frame"]).toBe("12px");
    expect(dark["--ws-frame-gap"]).toBe("8px");
    expect(dark["--ws-chip-shadow"]).toBe("none");
    expect(dark["--ws-perm-border"]).toBe("#f59e0b40");
    expect(light["--ws-chip-shadow"]).toBe("0 1px 2px #1d1b2e0d");
    expect(light["--ws-perm-border"]).toBe("#fcd9a0");
  });

  it("every light ANSI colour is at least 4.5:1 on the light terminal", () => {
    const term = strip(readFileSync(resolve(__dirname, "../workspaceTerminal.css"), "utf8"));
    let decl: string | null = null;
    for (const m of term.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (m[1].trim().replace(/\s+/g, " ") !== '[data-theme="light"] .ws-root .ws-surface .tp__host') continue;
      decl = /--gw-vt-ansi\s*:\s*([^;]+);/.exec(m[2])?.[1].trim() ?? decl;
    }
    expect(decl, "light --gw-vt-ansi").not.toBeNull();
    const colours = decl!.split(/\s+/);
    expect(colours).toHaveLength(16);
    const ground = themeVars(css, "light")["--ws-inset"];
    for (const [i, c] of colours.entries()) {
      const ratio = contrast(c, ground);
      expect(ratio, `ANSI ${i} (${c}) on ${ground} is ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it("a hovered secondary button shows on the inset and on the panel in light", () => {
    // #f7f6fb equalled the inset: hovering a small button there showed nothing.
    const v = themeVars(css, "light");
    expect(v["--ws-btn-secondary-hover"]).toBe("#eeecf6");
    expect(v["--ws-btn-secondary-hover"]).not.toBe(v["--ws-inset"]);
    expect(v["--ws-btn-secondary-hover"]).not.toBe(v["--ws-panel"]);
    expect(contrast(v["--ws-btn-secondary-hover"], v["--ws-inset"])).toBeGreaterThanOrEqual(1.08);
    expect(contrast(v["--ws-btn-secondary-hover"], v["--ws-panel"])).toBeGreaterThanOrEqual(1.15);
  });

  // The focus ring (every workspace control's :focus-visible, through --color-focus-ring) is a graphic:
  // opaque, and 3:1 on the panel, the inset and the warm card, both themes. It was the accent at 60 % / 40 %.
  const FOCUS: Array<[string, string, number]> = [
    ["--ws-focus", "--ws-panel", GRAPHIC], ["--ws-focus", "--ws-inset", GRAPHIC], ["--ws-focus", "--ws-perm-bg", GRAPHIC],
  ];
  const themesFocus = (["dark", "light"] as const).flatMap((t) => FOCUS.map((p) => [t, p] as const));
  it.each(themesFocus)("the focus ring is opaque and meets 3:1 (%s %j)", (theme, pair) => {
    const v = themeVars(css, theme);
    expect(v["--ws-focus"], `${theme}: --ws-focus`).toMatch(/^#[0-9a-f]{6}$/i);
    check4(v, pair, theme);
  });

  it("the focus ring is the accent, and --color-focus-ring maps to it inside .ws-root and .ws-modal only", () => {
    expect(blockVars(css, DARK)["--ws-focus"]).toBe("var(--ws-accent)");
    const light = blockVars(css, LIGHT)["--ws-focus"];
    if (light !== undefined) expect(light).toBe("var(--ws-accent)");
    const remap = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /--color-focus-ring\s*:/.test(m[2]));
    expect(remap.map((m) => splitSelectorList(m[1].trim()))).toEqual([[".ws-root", ".ws-modal"]]);
    expect(remap[0][2]).toMatch(/--color-focus-ring\s*:\s*var\(--ws-focus\)\s*;/);
  });

  it("the variables reach a teleported dialog", () => {
    const declaring = (list: string[]) => rulesWithList(css, list).filter((body) => /--ws-panel\s*:/.test(body));
    expect(declaring(DARK)).toHaveLength(1);
    expect(declaring(LIGHT)).toHaveLength(1);
    const others = rules(css)
      .filter(([l, body]) => !sameList(l, DARK) && !sameList(l, LIGHT) && /(^|[;\s])--ws-[\w-]+\s*:/.test(body))
      .map(([l]) => l.join(", "));
    expect(others).toEqual([]);
  });

  // Slice 7b: the frame of a dialog (title, subtitle, close, title icon tile, toolbar strip).
  const SLICE7B: Array<[fg: string, bg: string, min: number, under?: string]> = [
    ["--ws-text", "--ws-panel", TEXT], ["--ws-text-muted", "--ws-panel", TEXT],     // title, subtitle (the muted row also covers the close icon, >= 3:1)
    ["--ws-text", "--ws-hover", GRAPHIC, "--ws-panel"], // close, close hover
    ["--ws-empty-icon", "--ws-accent-soft", GRAPHIC, "--ws-panel"],                // title icon tile
    ["--ws-text", "--ws-inset", TEXT], ["--ws-text-muted", "--ws-inset", TEXT],     // toolbar strip
  ];
  const themes7b = (["dark", "light"] as const).flatMap((t) => SLICE7B.map((p) => [t, p] as const));
  it.each(themes7b)("slice 7b frame pairs meet their minimum, both themes (%s %j)", (theme, pair) => {
    check4(themeVars(css, theme), pair, theme);
  });

  it("over() throws on a malformed top colour and composites a valid one", () => {
    expect(() => over("red", "#000000")).toThrow();
    expect(() => over("#fff", "#000000")).toThrow();
    expect(over("#ffffff80", "#000000")).toBe("#808080");
  });
});
