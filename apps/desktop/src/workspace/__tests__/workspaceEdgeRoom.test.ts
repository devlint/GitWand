/**
 * Focus rings at the panel edges. `.ws-centre` and `.ws-tree-pane` clip with
 * `overflow: hidden`, and the global ring is 2 px wide with a 2 px offset
 * (`assets/main.css`), so a control needs 4 px of room to the panel's inner
 * edge. Two ways to keep a ring whole: room (this slice's controls, pinned
 * below) or an inset ring (full-width rows of embedded components, which
 * cannot get room without a redesign; one rule in workspaceTheme.css).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

const WS = resolve(__dirname, "..");
const style = (file: string) => {
  const src = readFileSync(resolve(WS, file), "utf8");
  return strip(/<style[^>]*>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "");
};
const decl = (css: string, selector: string, prop: string) => {
  const found = [...ruleBodies(css, selector).matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, "g"))];
  return found[found.length - 1]?.[1].trim().replace(/\s+/g, " ");
};

const body = style("WorkspaceBody.vue");
const theme = strip(readFileSync(resolve(WS, "workspaceTheme.css"), "utf8"));
const terminal = strip(readFileSync(resolve(WS, "workspaceTerminal.css"), "utf8"));

const PANE_HEAD = "var(--space-3) var(--space-3) var(--space-3) var(--space-5)";
/** Every length a padding shorthand gives, in px (`var(--space-3)` is 6 px, `--space-5` 10 px). */
const SPACE: Record<string, number> = { "var(--space-3)": 6, "var(--space-4)": 8, "var(--space-5)": 10, "var(--ws-frame-gap)": 8 };
const px = (v: string) => (v in SPACE ? SPACE[v] : parseFloat(v));

describe("workspace edge room", () => {
  it("this slice's controls keep 4 px from the panel edge", () => {
    expect(decl(body, ".ws-centre__head", "padding")).toBe("20px 24px 16px");
    expect(decl(body, ".ws-modes", "padding")).toBe("4px");
    expect(decl(body, ".ws-surfaces", "padding")).toBe("4px 20px 20px");
    expect(decl(body, ".ws-perms", "padding")).toBe("12px 20px 0");
    for (const [file, cls] of [["GitTreePane.vue", ".ws-tree__head"], ["PrPane.vue", ".ws-pr__head"], ["RestorePane.vue", ".ws-restore__head"]]) {
      expect(decl(style(file), cls, "padding"), file).toBe(PANE_HEAD);
    }
    // --space-3 is 6 px, --space-5 10 px: every side of a pane head clears 4 px.
    expect(SPACE["var(--space-3)"]).toBeGreaterThanOrEqual(4);
    expect(SPACE["var(--space-5)"]).toBeGreaterThanOrEqual(4);
  });

  it("the permission cards in the frame sit inside the frame's inset, with 4 px or more on every side", () => {
    const pad = decl(terminal, ".ws-root .ws-surfaces .ws-frame-perms", "padding");
    expect(pad).toBe("12px 16px var(--ws-frame-gap)");
    // The frame is a scroll container (overflow-y: auto), which clips a ring at its padding edge.
    for (const side of pad!.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
  });

  it("full-width rows get an inset ring", () => {
    const m = /\.ws-root \.ws-centre :is\(([^)]+)\):focus-visible,\s*\.ws-root \.ws-tree-pane :is\(([^)]+)\):focus-visible\s*\{([^}]*)\}/.exec(theme);
    expect(m, "the inset-ring rule exists in workspaceTheme.css").not.toBeNull();
    const [, centre, tree, declarations] = m!;
    expect(centre).toBe(tree);
    expect(declarations.replace(/\s+/g, " ").trim()).toBe("outline-offset: -2px;");
    const list = centre.split(",").map((s) => s.trim());
    // Full-width rows of embedded components: the pane's own focus targets, the editor's tab row and segmented switches.
    expect(list).toEqual([".ws-tree", ".ws-tree__layer", ".fe__tab", ".fe__seg-btn", ".fm__seg-btn", ".tcp__head"]);
    // Never a button level (the filled accent would swallow an inset ring) nor the filled mode segment.
    for (const s of list) {
      expect(s).not.toMatch(/^\.btn(?![\w-])/);
      expect(s).not.toMatch(/ws-mode/);
    }
  });
});
