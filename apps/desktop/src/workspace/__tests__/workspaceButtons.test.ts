/**
 * workspaceTheme.css — the four button levels (primary, secondary, link,
 * danger) and the small size. Focus ring and disabled stay the global ones.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const css = readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf-8");

function ruleOf(selector: string): string {
  const rule = css.match(new RegExp(`\\n${selector.replace(/[.:()]/g, "\\$&")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

const LEVELS = [".btn.ws-btn--primary", ".btn.ws-btn--secondary", ".btn.ws-btn--link", ".btn.ws-btn--danger"];

describe("workspace buttons", () => {
  it("primary: accent fill, on-accent text, glow, 8 px radius", () => {
    const r = ruleOf(".btn.ws-btn--primary");
    expect(r).toMatch(/background:\s*var\(--ws-accent\);/);
    expect(r).toMatch(/color:\s*var\(--ws-on-accent\);/);
    expect(r).toMatch(/box-shadow:\s*var\(--ws-glow\);/);
    expect(r).toMatch(/border-radius:\s*var\(--ws-radius-btn\);/);
    expect(ruleOf(".btn.ws-btn--primary:hover:not(:disabled)")).toMatch(
      /background:\s*var\(--ws-accent-hover\);/,
    );
  });

  it("default size: 7px 14px, semibold, 1 px transparent border", () => {
    const r = ruleOf(".btn.ws-btn--primary");
    expect(r).toMatch(/padding:\s*7px 14px;/);
    expect(r).toMatch(/font-weight:\s*var\(--font-weight-semibold\);/);
    expect(r).toMatch(/border:\s*1px solid transparent;/);
  });

  it("secondary: translucent fill and 1 px border", () => {
    const r = ruleOf(".btn.ws-btn--secondary");
    expect(r).toMatch(/background:\s*var\(--ws-btn-secondary-bg\);/);
    expect(r).toMatch(/border-color:\s*var\(--ws-btn-secondary-border\);/);
    expect(r).toMatch(/color:\s*var\(--ws-btn-secondary-text\);/);
    expect(ruleOf(".btn.ws-btn--secondary:hover:not(:disabled)")).toMatch(
      /background:\s*var\(--ws-btn-secondary-hover\);/,
    );
  });

  it("link: no box", () => {
    const r = ruleOf(".btn.ws-btn--link");
    expect(r).toMatch(/background:\s*transparent;/);
    expect(r).toMatch(/border-color:\s*transparent;/);
    expect(r).toMatch(/padding:\s*7px 0;/);
    expect(r).toMatch(/color:\s*var\(--ws-link\);/);
    expect(ruleOf(".btn.ws-btn--link:hover:not(:disabled)")).toMatch(/text-decoration:\s*underline;/);
  });

  it("danger: tinted fill, text and border", () => {
    const r = ruleOf(".btn.ws-btn--danger");
    expect(r).toMatch(/background:\s*var\(--ws-danger-bg\);/);
    expect(r).toMatch(/border-color:\s*var\(--ws-danger-border\);/);
    expect(r).toMatch(/color:\s*var\(--ws-danger-text\);/);
    expect(ruleOf(".btn.ws-btn--danger:hover:not(:disabled)")).toMatch(/filter:\s*brightness\(1\.08\);/);
  });

  it("sm comes after every level and shrinks the box", () => {
    const sm = css.indexOf(".btn.ws-btn--sm {");
    expect(sm).toBeGreaterThan(-1);
    for (const l of LEVELS) expect(sm, l).toBeGreaterThan(css.indexOf(`${l} {`));
    const r = ruleOf(".btn.ws-btn--sm");
    expect(r).toMatch(/padding:\s*4px 10px;/);
    expect(r).toMatch(/font-size:\s*var\(--font-size-base\);/);
    expect(r).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
  });

  it("a small link keeps no side padding", () => {
    const sm = css.indexOf(".btn.ws-btn--sm {");
    const link = css.indexOf(".btn.ws-btn--link.ws-btn--sm {");
    expect(link).toBeGreaterThan(sm);
    expect(ruleOf(".btn.ws-btn--link.ws-btn--sm")).toMatch(/padding-inline:\s*0;/);
  });

  it("plain: no box, after every level, before sm", () => {
    const plain = css.indexOf(".btn.ws-btn--plain {");
    expect(plain).toBeGreaterThan(-1);
    for (const l of LEVELS) expect(plain, l).toBeGreaterThan(css.indexOf(`${l} {`));
    expect(plain).toBeLessThan(css.indexOf(".btn.ws-btn--sm {"));
    const r = ruleOf(".btn.ws-btn--plain");
    expect(r).toMatch(/background:\s*transparent;/);
    expect(r).toMatch(/border-color:\s*transparent;/);
    expect(r).toMatch(/box-shadow:\s*none;/);
    expect(ruleOf(".btn.ws-btn--plain:hover:not(:disabled)")).toMatch(/background:\s*var\(--ws-hover\);/);
  });

  it("no level sets opacity or outline (shared disabled and focus)", () => {
    const start = css.indexOf(LEVELS[0] + " {");
    const block = css.slice(start);
    expect(block).not.toMatch(/opacity\s*:/);
    expect(block).not.toMatch(/outline\s*:/);
  });
});
