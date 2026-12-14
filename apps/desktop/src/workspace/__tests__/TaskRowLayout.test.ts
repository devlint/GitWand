/**
 * TaskRow.vue — line 1 keeps the label as its only shrinking item, and the
 * pulse never runs under reduced motion. jsdom does no layout, so this pins
 * the rules themselves.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const row = readFileSync(resolve(__dirname, "../TaskRow.vue"), "utf-8");
const style = row.slice(row.indexOf("<style"));

function ruleOf(selector: string): string {
  const esc = selector.replace(/\./g, "\\.");
  const rule = style.match(new RegExp(`(?:^|\\n)${esc} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

describe("TaskRow line 1", () => {
  it("the label is the only shrinking item of line 1", () => {
    const label = ruleOf(".ws-row__label");
    expect(label).toMatch(/flex:\s*1;/);
    expect(label).toMatch(/min-width:\s*0;/);
    expect(label).toMatch(/overflow:\s*hidden;/);
    expect(label).toMatch(/text-overflow:\s*ellipsis;/);
    expect(label).toMatch(/white-space:\s*nowrap;/);
    for (const sel of [".ws-row__stat", ".ws-row__chip", ".ws-row__agent", ".ws-row__live", ".ws-row__feed", ".ws-row__unread"]) {
      expect(ruleOf(sel), sel).toMatch(/flex:\s*none;/);
    }
    expect(ruleOf(".ws-row__l1")).toMatch(/flex-wrap:\s*nowrap;/);
  });

  it("the node's centre sits on line 1's text centre", () => {
    // margin 2 + padding 8 + the 15 px label's half (7.5, centred in the
    // 16 px line: +0.5) = 18 for the name's centre; minus the node's 6 = 12.
    expect(ruleOf(".ws-row__node")).toMatch(/top:\s*12px;/);
  });

  it("the pulse runs only without reduced motion", () => {
    const decls = [...style.matchAll(/animation:/g)];
    expect(decls.length).toBeGreaterThan(0);
    const start = style.indexOf("@media (prefers-reduced-motion: no-preference)");
    expect(start).toBeGreaterThan(-1);
    // The media block: from its opening to the matching close.
    let depth = 0;
    let end = -1;
    for (let i = style.indexOf("{", start); i < style.length; i++) {
      if (style[i] === "{") depth++;
      else if (style[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    for (const d of decls) {
      expect(d.index!).toBeGreaterThan(start);
      expect(d.index!).toBeLessThan(end);
    }
  });

  it("the pulse animates only transform and opacity (no repaint of a box-shadow)", () => {
    const kf = /@keyframes\s+ws-node-pulse\s*\{([\s\S]*?)\n  \}/.exec(style);
    expect(kf).not.toBeNull();
    const props = new Set([...kf![1].matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]));
    expect([...props].sort()).toEqual(["opacity", "transform"]);
    // The animation sits on the ring pseudo-element, not on the node.
    expect(style).toMatch(/\.ws-row__node--halo::after\s*\{[^}]*animation:\s*ws-node-pulse/);
    expect(style).not.toMatch(/\.ws-row__node--halo\s*\{[^}]*animation:/);
  });
});
