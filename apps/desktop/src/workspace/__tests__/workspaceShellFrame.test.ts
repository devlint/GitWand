/**
 * WorkspaceBody.vue — the shell frame: panels float on the ground, the 10 px
 * gap column is the resizer's handle. Source rules, as in GitTreePane.stacking.test.ts.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");

function ruleOf(selector: string): string {
  const rule = body.match(new RegExp(`\\n${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

const PANEL = [
  /background:\s*var\(--ws-panel\);/,
  /border:\s*1px solid var\(--ws-panel-border\);/,
  /border-radius:\s*var\(--ws-radius-panel\);/,
  /box-shadow:\s*var\(--ws-panel-shadow\);/,
  /overflow:\s*hidden;/,
];

describe("WorkspaceBody — panels on the ground", () => {
  it("paints the ground and pads it with the gap", () => {
    const r = ruleOf(".ws-body");
    expect(r).toMatch(/background:\s*var\(--ws-ground\);/);
    expect(r).toMatch(/padding:\s*var\(--ws-gap\);/);
    expect(r).toMatch(
      /grid-template-columns:\s*var\(--ws-sidebar-width\) var\(--ws-gap\) minmax\(0, 1fr\) auto;/,
    );
  });

  it("adds the pane resizer and tree columns in the tree layout", () => {
    expect(ruleOf(".ws-body--tree")).toMatch(
      /grid-template-columns:\s*var\(--ws-sidebar-width\) var\(--ws-gap\) minmax\(0, 1fr\) var\(--ws-gap\) var\(--ws-tree-width\) auto;/,
    );
  });

  it("gives the centre and the tree pane the panel look", () => {
    for (const sel of [".ws-centre", ".ws-tree-pane"]) {
      const r = ruleOf(sel);
      for (const re of PANEL) expect(r, `${sel} ${re}`).toMatch(re);
    }
  });

  it("leaves the sidebar on the ground, without a divider", () => {
    const r = ruleOf(".ws-body__sidebar");
    expect(r).not.toMatch(/border-right/);
    expect(r).toMatch(/background:\s*transparent;/);
  });

  it("keeps the resizer inside its gap column", () => {
    const r = ruleOf(".ws-resizer");
    expect(r).not.toMatch(/margin-left:\s*-/);
    expect(r).not.toMatch(/margin:[^;]*-/);
  });

  it("sets the tool rail off by one gap", () => {
    expect(ruleOf(".ws-body__rail")).toMatch(/margin-left:\s*var\(--ws-gap\);/);
  });
});

describe("WorkspaceBody — error and notice strips", () => {
  it("error and notice strips use the workspace variables", () => {
    const error = ruleOf(".ws-error");
    expect(error).toContain("var(--ws-danger-bg)");
    expect(error).toContain("var(--ws-line)");
    expect(error).not.toContain("--color-");
    expect(ruleOf(".ws-notice")).toContain("var(--ws-accent-soft)");
    expect(ruleOf(".ws-error__text:focus-visible")).toContain("var(--ws-focus)");
  });
});
