/**
 * GitTreePane.vue — a diff layer over the graph must cover everything the
 * graph draws. QA found CommitGraph's multi-selection chip (`.cg-multi-chip`,
 * absolute, z-index 3) above the combined diff. The graph wrapper is its own
 * stacking context (`isolation: isolate`), so no z-index inside it can climb
 * over the layer, which stacks above it. jsdom does no layout or stacking, so
 * this pins the rules themselves.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pane = readFileSync(resolve(__dirname, "../GitTreePane.vue"), "utf-8");

function ruleOf(selector: string): string {
  const rule = pane.match(new RegExp(`\\n${selector.replace(".", "\\.")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

describe("GitTreePane — the diff layer covers the graph", () => {
  it("isolates the graph in its own stacking context", () => {
    expect(ruleOf(".ws-tree__graph")).toMatch(/\n\s*isolation:\s*isolate;/);
  });

  it("stacks the layer above the graph", () => {
    const layer = ruleOf(".ws-tree__layer");
    expect(layer).toMatch(/\n\s*position:\s*absolute;/);
    const z = layer.match(/\n\s*z-index:\s*(\d+);/);
    expect(z).not.toBeNull();
    expect(Number(z![1])).toBeGreaterThan(0);
  });

  it("keeps the commit card and the file headers clear of the back ✕", () => {
    // The card; without one, the file headers, sticky at the top of the layer.
    for (const sel of [
      ".ws-tree__layer :deep(.cdv-commit-card)",
      ".ws-tree__layer :deep(.commit-diff-viewer > .cdv-body:first-child .cdv-file-header)",
    ]) {
      const i = pane.indexOf(`\n${sel}`);
      expect(i, sel).toBeGreaterThan(-1);
      const body = pane.slice(pane.indexOf("{", i), pane.indexOf("}", i));
      expect(body, sel).toMatch(/padding-right:\s*var\(--ws-tree-back-room\)/);
    }
    expect(ruleOf(".ws-tree__layer")).toMatch(/--ws-tree-back-room:\s*calc\(28px \+ 2 \* var\(--space-3\)\)/);
  });
});
