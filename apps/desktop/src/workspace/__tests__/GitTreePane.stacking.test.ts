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

  it("keeps the error line, the commit card and the file headers clear of the back ✕", () => {
    // The card; without one, the file headers, sticky at the top of the layer.
    const rule = pane.match(/\n(\.ws-tree__layer > p,[^{]*)\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    const selectors = rule![1].split(",").map((x) => x.trim());
    expect(selectors).toEqual([
      ".ws-tree__layer > p",
      ".ws-tree__layer :deep(.cdv-commit-card)",
      ".ws-tree__layer :deep(.commit-diff-viewer > .cdv-body:first-child .cdv-file-header)",
    ]);
    // The ✕: 28 px wide, --space-3 from the edge.
    const back = ruleOf(".ws-tree__back");
    expect(back).toMatch(/\n\s*width:\s*28px;/);
    expect(back).toMatch(/\n\s*right:\s*var\(--space-3\);/);
    expect(rule![2]).toMatch(/\n\s*padding-right:\s*calc\(28px \+ 2 \* var\(--space-3\)\);/);
  });
});
