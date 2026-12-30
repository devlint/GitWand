/**
 * workspaceFiles.css: the shared Files internals (editor toolbar, Diff | File,
 * file tabs, the All files tree, the diff, the empty state) in the
 * workspace's language. Source rules are read from the stylesheet (jsdom
 * resolves no cascade).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, selectors, strip } from "./cssRules";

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
    for (const k of ["added", "untracked"]) expect(rule(`${F} .ftp__status--${k}`)).toMatch(/color:\s*var\(--ws-badge-a-text\);/);
    // Renamed is violet, as the list's R badge, not green.
    expect(rule(`${F} .ftp__status--renamed`)).toMatch(/color:\s*var\(--ws-badge-r-text\);/);
    expect(rule(`${F} .ftp__status--renamed`)).not.toMatch(/--ws-badge-a-text/);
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

  it("added and removed lines take the workspace tints, both modes", () => {
    expect(rule(`${F} .diff-viewer`)).toMatch(/background:\s*var\(--ws-inset\);/);
    for (const sel of [`${F} .diff-line--context`, `${F} .sbs-cell--context`]) {
      expect(rule(sel), sel).toMatch(/background:\s*var\(--ws-inset\);/);
    }
    for (const sel of [`${F} .diff-line--add`, `${F} .sbs-cell--add`]) {
      expect(rule(sel), sel).toMatch(/background:\s*var\(--ws-diff-add-bg\);/);
    }
    for (const sel of [`${F} .diff-line--delete`, `${F} .sbs-cell--delete`]) {
      expect(rule(sel), sel).toMatch(/background:\s*var\(--ws-diff-del-bg\);/);
    }
    expect(rule(`${F} .sbs-cell--empty`)).toMatch(/background:\s*var\(--ws-hover\);/);
    expect(rule(`${F} .sbs-gutter`)).toMatch(/background:\s*var\(--ws-inset-border\);/);
    for (const sel of [`${F} .diff-line--add .line-marker`, `${F} .sbs-cell--add.line-marker`]) {
      expect(rule(sel), sel).toMatch(/color:\s*var\(--ws-add\);/);
    }
    for (const sel of [`${F} .diff-line--delete .line-marker`, `${F} .sbs-cell--delete.line-marker`]) {
      expect(rule(sel), sel).toMatch(/color:\s*var\(--ws-del\);/);
    }
    const hunk = rule(`${F} .hunk-header`);
    expect(hunk).toMatch(/background:\s*var\(--ws-inset\);/);
    expect(hunk).toMatch(/color:\s*var\(--ws-text-muted\);/);
    expect(hunk).toMatch(/border-bottom-color:\s*var\(--ws-inset-border\);/);
    const map = rule(`${F} .diff-minimap`);
    expect(map).toMatch(/background:\s*var\(--ws-inset\);/);
    expect(map).toMatch(/border-left-color:\s*var\(--ws-inset-border\);/);
  });

  it("line numbers are opaque and use --ws-diff-lineno", () => {
    const lineNo = selectors(css).filter((s) => /\.line-no(:[\w-]+(\(\d+\))?)?$/.test(s));
    // The base rule, the inline add / delete variants and the side-by-side ones.
    for (const sel of [`${F} .line-no`, `${F} .diff-line--add .line-no:nth-child(2)`, `${F} .diff-line--delete .line-no:first-child`,
      `${F} .sbs-cell--add.line-no`, `${F} .sbs-cell--delete.line-no`]) {
      expect(lineNo, sel).toContain(sel);
    }
    for (const sel of lineNo) {
      const r = rule(sel);
      expect(r, sel).toMatch(/color:\s*var\(--ws-diff-lineno\);/);
      expect(r, sel).toMatch(/opacity:\s*1;/);
    }
    expect(rule(`${F} .line-no`)).toMatch(/border-right-color:\s*var\(--ws-inset-border\);/);
  });

  it("removed text keeps full opacity", () => {
    expect(rule(`${F} .diff-line--delete .line-content`)).toMatch(/opacity:\s*1;/);
  });

  it("the diff header drops the repeated path, keeps stats and toggles", () => {
    const head = rule(`${F} .diff-header`);
    expect(head).toMatch(/background:\s*transparent;/);
    expect(head).toMatch(/border-bottom-color:\s*var\(--ws-inset-border\);/);
    expect(head).toMatch(/padding:\s*8px 14px;/);
    expect(rule(`${F} .diff-file-info`)).toMatch(/display:\s*none;/);
    for (const kept of ["diff-stats", "diff-stat", "diff-hunk-nav", "diff-mode-toggle", "diff-mode-btn", "diff-header-right"]) {
      expect(css, kept).not.toMatch(new RegExp(`\\.${kept}(?![\\w-])[^{]*\\{[^}]*(display:\\s*none|visibility:\\s*hidden)`));
    }
    expect(rule(`${F} .diff-stat--add`)).toMatch(/color:\s*var\(--ws-add\);/);
    expect(rule(`${F} .diff-stat--del`)).toMatch(/color:\s*var\(--ws-del\);/);
    const toggle = rule(`${F} .diff-mode-toggle`);
    expect(toggle).toMatch(/background:\s*var\(--ws-track\);/);
    expect(toggle).toMatch(/border-radius:\s*9px;/);
    expect(toggle).toMatch(/padding:\s*3px;/);
    const btn = rule(`${F} .diff-mode-btn`);
    expect(btn).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
    expect(btn).toMatch(/color:\s*var\(--ws-text-muted\);/);
    // Listed with its own :hover, so the shared hover rule does not replace it.
    for (const sel of [`${F} .diff-mode-btn--active`, `${F} .diff-mode-btn--active:hover`]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background:\s*var\(--ws-seg-on-bg\);/);
      expect(r, sel).toMatch(/color:\s*var\(--ws-text\);/);
      expect(r, sel).toMatch(/box-shadow:\s*var\(--ws-seg-on-shadow\);/);
    }
  });

  it("the empty state has an icon in --ws-empty-icon, only without tabs", () => {
    const empty = `${F} .fe__editor-pane:not(:has(> .fe__tabs)) > .fe__empty`;
    const r = rule(empty);
    expect(r).toMatch(/flex-direction:\s*column;/);
    expect(r).toMatch(/gap:\s*10px;/);
    expect(r).toMatch(/color:\s*var\(--ws-text-muted\);/);
    expect(r).toMatch(/font-size:\s*var\(--font-size-sm\);/);
    const icon = rule(`${empty}::before`);
    expect(icon).toMatch(/content:\s*"";/);
    expect(icon).toMatch(/width:\s*28px;/);
    expect(icon).toMatch(/height:\s*28px;/);
    expect(icon).toMatch(/background:\s*var\(--ws-empty-icon\);/);
    expect(icon).toMatch(/-webkit-mask:\s*url\("data:image\/svg\+xml,[^"]+"\) center \/ contain no-repeat;/);
    expect(icon).toMatch(/(^|[;\s])mask:\s*url\("data:image\/svg\+xml,[^"]+"\) center \/ contain no-repeat;/);
    expect(icon).toMatch(/viewBox='0 0 24 24'/);
    expect(icon).toMatch(/stroke-width='1\.75'/);
    // Every other `.fe__empty` (loading, binary, the diff's placeholders) keeps its look.
    for (const sel of selectors(css).filter((s) => s.includes(".fe__empty"))) {
      expect(sel, sel).toContain(":not(:has(> .fe__tabs)) > .fe__empty");
    }
  });

  it("empty side-by-side cells show the hover shade at full opacity", () => {
    const r = rule(`${F} .sbs-cell--empty`);
    expect(r).toMatch(/background:\s*var\(--ws-hover\);/);
    expect(r).toMatch(/opacity:\s*1;/);
  });

  it("with the path hidden, the diff header's controls sit on the right", () => {
    expect(rule(`${F} .diff-header`)).toMatch(/justify-content:\s*flex-end;/);
  });

  it("hunk navigation and history buttons take the workspace look", () => {
    for (const b of ["diff-nav-btn", "diff-history-btn"]) {
      const r = rule(`${F} .${b}`);
      expect(r, b).toMatch(/background:\s*transparent;/);
      expect(r, b).toMatch(/color:\s*var\(--ws-text-secondary\);/);
      expect(r, b).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
    }
    // Above the scoped `.diff-nav-btn:hover:not(:disabled)` (0,4,0) and `.diff-history-btn:hover` (0,3,0).
    for (const sel of [`${F} .diff-nav-btn:hover:not(:disabled)`, `${F} .diff-history-btn:hover`]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background:\s*var\(--ws-hover\);/);
      expect(r, sel).toMatch(/color:\s*var\(--ws-text\);/);
    }
    // Disabled: the shared 0.3 opacity is replaced by the muted colour (4.5:1 on the inset).
    const off = rule(`${F} .diff-nav-btn:disabled`);
    expect(off).toMatch(/opacity:\s*1;/);
    expect(off).toMatch(/color:\s*var\(--ws-text-muted\);/);
    expect(rule(`${F} .diff-nav-count`)).toMatch(/color:\s*var\(--ws-text-muted\);/);
  });

  it("scroll containers have a transparent scrollbar corner", () => {
    for (const sel of [`${F} ::-webkit-scrollbar-corner`, `${F}::-webkit-scrollbar-corner`]) {
      expect(rule(sel), sel).toMatch(/background:\s*transparent;/);
    }
  });

  it("the File view's editor sits on the inset, its gutter numbers in --ws-diff-lineno", () => {
    for (const sel of [`${F} .cm-editor`, `${F} .cm-scroller`, `${F} .cm-gutters`]) {
      expect(rule(sel), sel).toMatch(/background:\s*var\(--ws-inset\);/);
    }
    const g = rule(`${F} .cm-gutters`);
    expect(g).toMatch(/color:\s*var\(--ws-diff-lineno\);/);
    expect(g).toMatch(/border:\s*0 solid var\(--ws-inset-border\);/);
    expect(rule(`${F} .cm-gutters.cm-gutters-before`)).toMatch(/border-right-width:\s*1px;/);
    expect(rule(`${F} .cm-gutters.cm-gutters-after`)).toMatch(/border-left-width:\s*1px;/);
    for (const sel of [`${F} .cm-activeLine`, `${F} .cm-activeLineGutter`]) {
      expect(rule(sel), sel).toMatch(/background:\s*var\(--ws-hover\);/);
    }
    // Syntax colours stay One Dark's / the default highlight style's.
    expect(selectors(css).filter((s) => /\.(tok-|ͼ)/.test(s))).toEqual([]);
  });

  it("no --color- token is set, only read through var() fallbacks", () => {
    expect(css).not.toMatch(/(^|[;{\s])--color-[\w-]+\s*:/);
  });

  it("no animation or transition", () => {
    expect(css).not.toMatch(/\b(animation|transition)[\w-]*\s*:/);
  });

  it("every override is (0,3,0) or more: a class follows the .ws-root .ws-files prefix", () => {
    const prefix = /^(\[data-theme="light"\] )?\.ws-root \.ws-files/;
    // The scrollbar corner overrides no shared rule: it only replaces the UA's white square.
    const noOverride = [".ws-root .ws-files ::-webkit-scrollbar-corner", ".ws-root .ws-files::-webkit-scrollbar-corner"];
    const all = selectors(css).map((s) => s.replace(/\s+/g, " "));
    expect(all.length).toBeGreaterThan(0);
    const weak = all.filter((s) => !noOverride.includes(s) && !/\.[A-Za-z_-]/.test(s.replace(prefix, "")));
    expect(weak).toEqual([]);
    expect(all.filter((s) => noOverride.includes(s))).toHaveLength(2);
  });
});
