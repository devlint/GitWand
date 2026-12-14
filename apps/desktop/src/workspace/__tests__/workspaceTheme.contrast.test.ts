/**
 * workspaceTheme.css: the workspace's own variables must keep their contrast
 * in both themes. Reads the opaque values of the variables themselves
 * (jsdom resolves no cascade), so a value edited later fails here.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_AVATAR_HUES } from "../repoAvatar";

const css = readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The `--ws-*: value;` declarations of the rule whose selector list is exactly `selector`. */
function blockVars(source: string, selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = rule.exec(source))) {
    if (m[1].trim().replace(/\s+/g, " ") !== selector) continue;
    for (const d of m[2].matchAll(/(--ws-[\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim();
  }
  return out;
}

function themeVars(source: string, theme: "dark" | "light"): Record<string, string> {
  const dark = blockVars(source, ".ws-root");
  if (theme === "dark") return dark;
  return { ...dark, ...blockVars(source, '[data-theme="light"] .ws-root') };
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

const TABLE_NAMES = [
  "ground", "panel", "panel-border", "panel-shadow", "inset", "inset-border", "raised",
  "tile", "tile-shadow", "line", "line-strong", "hover", "text", "text-secondary", "text-muted",
  "trunk", "accent", "accent-hover", "accent-soft", "focus", "glow", "on-accent", "link",
  "sel-bg", "sel-ring", "sel-shadow", "halo-header", "waiting", "waiting-ring", "waiting-text",
  "waiting-counter-bg", "waiting-counter-text", "badge-text", "working", "you", "pr", "pr-ring",
  "pr-text", "pr-chip-bg", "danger-text", "danger-bg", "danger-border", "idle", "add", "del",
  "btn-secondary-bg", "btn-secondary-border", "btn-secondary-text", "btn-secondary-hover",
  "newtask", "newtask-shadow", "radius-row", "radius-panel", "radius-btn", "radius-sm", "gap",
].map((n) => `--ws-${n}`);

function check(vars: Record<string, string>, [fg, bg, min]: [string, string, number], theme: string) {
  expect(vars[fg], `${theme}: ${fg} missing`).toBeTruthy();
  expect(vars[bg], `${theme}: ${bg} missing`).toBeTruthy();
  const ratio = contrast(vars[fg], vars[bg]);
  expect(ratio, `${theme}: ${fg} (${vars[fg]}) on ${bg} (${vars[bg]}) is ${ratio.toFixed(2)}, needs ${min}`).toBeGreaterThanOrEqual(min);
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

  it("white on both stops of the New task gradient is at least 4.5:1", () => {
    for (const theme of ["dark", "light"] as const) {
      const stops = themeVars(css, theme)["--ws-newtask"].match(/#[0-9a-f]{6}\b/gi) ?? [];
      expect(stops.length).toBe(2);
      for (const s of stops) expect(contrast("#ffffff", s), `${theme}: white on ${s}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every variable of the table is declared in the dark block", () => {
    const dark = blockVars(css, ".ws-root");
    expect(TABLE_NAMES.filter((n) => !(n in dark))).toEqual([]);
  });
});
