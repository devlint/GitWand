/**
 * workspaceFiles.css: the shared Files internals (editor toolbar, Diff | File,
 * file tabs, the All files tree) in the workspace's language. Source rules are
 * read from the stylesheet (jsdom resolves no cascade).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

const css = strip(readFileSync(resolve(__dirname, "../workspaceFiles.css"), "utf8"));
const F = ".ws-root .ws-files";

function rule(selector: string): string {
  const body = ruleBodies(css, selector);
  expect(body, `${selector} rule`).not.toBe("");
  return body;
}

describe("workspaceFiles.css", () => {
  it("toolbar buttons look like small secondary buttons", () => {
    const r = rule(`${F} .fe__action-btn`);
    expect(r).toMatch(/padding:\s*4px 10px;/);
    expect(r).toMatch(/border:\s*1px solid var\(--ws-btn-secondary-border\);/);
    expect(r).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
    expect(r).toMatch(/background:\s*var\(--ws-btn-secondary-bg\);/);
    expect(r).toMatch(/color:\s*var\(--ws-btn-secondary-text\);/);
    expect(r).toMatch(/font-weight:\s*var\(--font-weight-semibold\);/);
    expect(rule(`${F} .fe__action-btn:hover:not(:disabled)`)).toMatch(/background:\s*var\(--ws-btn-secondary-hover\);/);
    // The shared `opacity: 0.4` on :disabled stays: nothing here overrides it.
    expect(css).not.toMatch(/\.fe__action-btn[^{]*\{[^}]*opacity/);
  });

  it("the active toolbar button is a link-coloured secondary", () => {
    const r = rule(`${F} .fe__action-btn--active`);
    expect(r).toMatch(/color:\s*var\(--ws-link\);/);
    expect(r).toMatch(/border-color:\s*var\(--ws-sel-ring\);/);
    // The shared hover (text colour) must not take the link colour away.
    expect(ruleBodies(css, `${F} .fe__action-btn--active:hover:not(:disabled)`)).toMatch(/color:\s*var\(--ws-link\);/);
  });

  it("Diff | File is a segmented track", () => {
    const seg = rule(`${F} .fe__seg`);
    expect(seg).toMatch(/padding:\s*3px;/);
    expect(seg).toMatch(/gap:\s*2px;/);
    expect(seg).toMatch(/background:\s*var\(--ws-track\);/);
    expect(seg).toMatch(/border:\s*none;/);
    expect(seg).toMatch(/border-radius:\s*9px;/);
    const btn = rule(`${F} .fe__seg-btn`);
    expect(btn).toMatch(/padding:\s*4px 10px;/);
    expect(btn).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
    expect(btn).toMatch(/color:\s*var\(--ws-text-muted\);/);
    const on = rule(`${F} .fe__seg-btn[aria-checked="true"]`);
    expect(on).toMatch(/background:\s*var\(--ws-seg-on-bg\);/);
    expect(on).toMatch(/color:\s*var\(--ws-text\);/);
    expect(on).toMatch(/box-shadow:\s*var\(--ws-seg-on-shadow\);/);
    expect(css).not.toMatch(/\.fe__seg-btn[^{]*\{[^}]*opacity/);
  });

  it("the active file tab has the accent underline", () => {
    const tabs = rule(`${F} .fe__tabs`);
    expect(tabs).toMatch(/border-bottom:\s*1px solid var\(--ws-inset-border\);/);
    const tab = rule(`${F} .fe__tab`);
    expect(tab).toMatch(/border-right:\s*none;/);
    expect(tab).toMatch(/font-family:\s*var\(--font-mono\);/);
    expect(rule(`${F} .fe__tab:hover`)).toMatch(/background:\s*var\(--ws-hover\);/);
    // Listed with its own :hover, so the hover tint (more specific) does not replace it.
    for (const sel of [`${F} .fe__tab--active`, `${F} .fe__tab--active:hover`]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background:\s*var\(--ws-panel\);/);
      expect(r, sel).toMatch(/color:\s*var\(--ws-text\);/);
      expect(r, sel).toMatch(/box-shadow:\s*inset 0 -2px 0 var\(--ws-accent\);/);
    }
    expect(rule(`${F} .fe__tab-dot`)).toMatch(/background:\s*var\(--ws-accent\);/);
    expect(rule(`${F} .fe__tab-close`)).toMatch(/opacity:\s*0;/);
    for (const sel of [`${F} .fe__tab:hover .fe__tab-close`, `${F} .fe__tab:focus-visible .fe__tab-close`, `${F} .fe__tab--active .fe__tab-close`]) {
      expect(rule(sel), sel).toMatch(/opacity:\s*\.7;/);
    }
  });

  it("tree rows: hover, cursor as the selected row", () => {
    const row = rule(`${F} .ftp__row`);
    expect(row).toMatch(/border-radius:\s*8px;/);
    expect(row).toMatch(/color:\s*var\(--ws-text-secondary\);/);
    // FileTreePane positions and indents its rows: no side margin.
    expect(row).not.toMatch(/margin/);
    expect(rule(`${F} .ftp__row:hover`)).toMatch(/background:\s*var\(--ws-hover\);/);
    for (const sel of [`${F} .ftp__row--active`, `${F} .ftp__row--active:hover`]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background:\s*var\(--ws-sel-bg\);/);
      expect(r, sel).toMatch(/color:\s*var\(--ws-text\);/);
      expect(r, sel).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--ws-sel-ring\);/);
    }
    expect(rule(`${F} .ftp__scroll:focus-visible`)).toMatch(/box-shadow:\s*inset 0 0 0 2px var\(--ws-accent\);/);
    for (const k of ["added", "untracked", "renamed"]) expect(rule(`${F} .ftp__status--${k}`)).toMatch(/color:\s*var\(--ws-badge-a-text\);/);
    expect(rule(`${F} .ftp__status--modified`)).toMatch(/color:\s*var\(--ws-badge-m-text\);/);
    for (const k of ["deleted", "conflicted"]) expect(rule(`${F} .ftp__status--${k}`)).toMatch(/color:\s*var\(--ws-badge-d-text\);/);
    const badge = rule(`${F} .ftp__badge`);
    expect(badge).toMatch(/border-radius:\s*5px;/);
    expect(badge).toMatch(/background:\s*var\(--ws-badge-m-bg\);/);
    expect(badge).toMatch(/color:\s*var\(--ws-badge-m-text\);/);
    const conflicted = rule(`${F} .ftp__badge--conflicted`);
    expect(conflicted).toMatch(/background:\s*var\(--ws-badge-d-bg\);/);
    expect(conflicted).toMatch(/color:\s*var\(--ws-badge-d-text\);/);
    const tb = rule(`${F} .ftp__toolbar`);
    expect(tb).toMatch(/padding:\s*0 12px 8px;/);
    expect(tb).toMatch(/border-bottom:\s*none;/);
    const ftp = rule(`${F} .ftp`);
    expect(ftp).toMatch(/border-right:\s*none;/);
    expect(ftp).toMatch(/background:\s*transparent;/);
  });

  it("the tree's keyboard cursor takes the accent ring while the tree has focus", () => {
    expect(rule(`${F} .ftp__scroll:focus-visible .ftp__row--active`)).toMatch(/box-shadow:\s*inset 0 0 0 2px var\(--ws-accent\);/);
  });

  it("ignored tree rows are dimmed by colour and italics, not opacity", () => {
    const r = rule(`${F} .ftp__row--ignored`);
    expect(r).toMatch(/opacity:\s*1;/);
    expect(r).toMatch(/color:\s*var\(--ws-text-muted\);/);
    expect(r).toMatch(/font-style:\s*italic;/);
    // Declared before the cursor rule, so an ignored cursor row takes the selected text colour.
    expect(css.indexOf(`${F} .ftp__row--ignored`)).toBeLessThan(css.indexOf(`${F} .ftp__row--active`));
  });

  it("a keyboard-focused tab takes the full text colour", () => {
    expect(rule(`${F} .fe__tab:focus-visible`)).toMatch(/color:\s*var\(--ws-text\);/);
  });

  it("no --color- token is set, only read through var() fallbacks", () => {
    expect(css).not.toMatch(/(^|[;{\s])--color-[\w-]+\s*:/);
  });

  it("no animation or transition", () => {
    expect(css).not.toMatch(/\b(animation|transition)[\w-]*\s*:/);
  });
});
