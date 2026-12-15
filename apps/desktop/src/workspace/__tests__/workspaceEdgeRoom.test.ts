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
import { balancedParens, ruleBodies, splitSelectorList, strip } from "./cssRules";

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

const integrationSteps = strip(readFileSync(resolve(WS, "integrationSteps.css"), "utf8"));

export const PANE_HEAD = "var(--space-3) var(--space-3) var(--space-3) var(--space-5)";
/** A token's px value, read where it is defined: main.css for `--space-*`, workspaceTheme.css for `--ws-frame-gap`. */
const mainCss = strip(readFileSync(resolve(WS, "../assets/main.css"), "utf8"));
const token = (name: string) => {
  const m = new RegExp(`${name}:\\s*(\\d+)px`).exec(name.startsWith("--ws-") ? theme : mainCss);
  if (!m) throw new Error(`${name} not found`);
  return Number(m[1]);
};
export const px = (v: string) => {
  const m = /^var\((--[\w-]+)\)$/.exec(v);
  return m ? token(m[1]) : parseFloat(v);
};

describe("workspace edge room", () => {
  it("this slice's controls keep 4 px from the panel edge; each pane head carries ws-pane-head and no scoped head rule", () => {
    expect(decl(body, ".ws-centre__head", "padding")).toBe("20px 24px 16px");
    expect(decl(body, ".ws-modes", "padding")).toBe("4px");
    expect(decl(body, ".ws-surfaces", "padding")).toBe("4px 20px 20px");
    expect(decl(body, ".ws-perms", "padding")).toBe("12px 20px 0");
    expect(decl(theme, ".ws-root .ws-pane-head", "padding")).toBe(PANE_HEAD);
    for (const [file, prefix] of [["GitTreePane.vue", ".ws-tree"], ["PrPane.vue", ".ws-pr"], ["RestorePane.vue", ".ws-restore"]]) {
      const src = readFileSync(resolve(WS, file), "utf8");
      expect(/<header[^>]*class="[^"]*\bws-pane-head\b/.test(src), `${file} head carries ws-pane-head`).toBe(true);
      expect(ruleBodies(style(file), `${prefix}__head`), file).toBe("");
    }
    // Every side of a pane head clears 4 px, by the tokens' real values.
    for (const side of PANE_HEAD.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
  });

  it("the permission cards in the frame sit inside the frame's inset, with 4 px or more on every side", () => {
    const pad = decl(terminal, ".ws-root .ws-surfaces .ws-frame-perms", "padding");
    expect(pad).toBe("12px 16px var(--ws-frame-gap)");
    // The frame is a scroll container (overflow-y: auto), which clips a ring at its padding edge.
    for (const side of pad!.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
  });

  it("Integration's root keeps 4 px or more on every side, inside a scroll container", () => {
    const pad = decl(integrationSteps, ".ws-root .ws-integration", "padding");
    expect(pad).toBe("4px 24px 24px");
    for (const side of pad!.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
  });

  it("full-width rows get an inset ring", () => {
    const rules = [...theme.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /:is\(/.test(m[1]) && /:focus-visible/.test(m[1]));
    expect(rules, "the inset-ring rule exists in workspaceTheme.css").toHaveLength(1);
    const heads = splitSelectorList(rules[0][1].trim());
    expect(heads).toHaveLength(2);
    const lists = heads.map((h) => {
      expect(h).toMatch(/^\.ws-root \.ws-(centre|tree-pane) :is\(/);
      const open = h.indexOf(":is(") + 3;
      expect(h.slice(open + balancedParens(h, open).length + 2)).toBe(":focus-visible");
      return balancedParens(h, open);
    });
    expect(heads.map((h) => h.split(" :is")[0])).toEqual([".ws-root .ws-centre", ".ws-root .ws-tree-pane"]);
    expect(lists[0]).toBe(lists[1]);
    expect(rules[0][2].replace(/\s+/g, " ").trim()).toBe("outline-offset: -2px;");
    const list = splitSelectorList(lists[0]);
    // Full-width rows of embedded components: the pane's own focus targets, the editor's tab row and segmented switches,
    // the commit area's head and its file rows (cut on the left by `.tcp__lists`, a scroll container).
    expect(list).toEqual([".ws-tree", ".ws-tree__layer", ".fe__tab", ".fe__seg-btn", ".fm__seg-btn", ".tcp__head", ".tcp__open"]);
    // Never a button level (the filled accent would swallow an inset ring) nor the filled mode segment.
    for (const s of list) {
      expect(s).not.toMatch(/^\.btn(?![\w-])/);
      expect(s).not.toMatch(/ws-mode/);
    }
  });

  it("the rail keeps 4 px around its tiles", () => {
    const rail = style("ToolRail.vue");
    expect(decl(rail, ".ws-rail", "padding")).toBe("8px 0");
    expect(decl(rail, ".ws-rail", "gap")).toBe("8px");
    const w = parseFloat(decl(rail, ".ws-rail", "width")!);
    const tile = parseFloat(decl(rail, ".ws-rail__tile", "width")!);
    expect((w - tile) / 2).toBeGreaterThanOrEqual(4);
  });

  it("the activity trunk keeps 4 px or more on each horizontal side; its markers sit in the left margin and padding", () => {
    const activity = style("ActivityPanel.vue");
    const margin = decl(activity, ".ws-activity__entries", "margin");
    const padding = decl(activity, ".ws-activity__entries", "padding");
    expect(margin).toBe("0 10px 0 26px");
    expect(padding).toBe("0 0 0 16px");
    // [top, right, bottom, left]; the horizontal sides are indices 1 and 3. A side is either 0 or clears 4 px.
    const box = (v: string) => {
      const p = v.split(" ").map(px);
      return p.length === 2 ? [p[0], p[1], p[0], p[1]] : p.length === 3 ? [p[0], p[1], p[2], p[1]] : p;
    };
    for (const v of [margin!, padding!]) {
      for (const i of [1, 3]) {
        const side = box(v)[i];
        expect(side === 0 || side >= 4, `${v}: side ${i}`).toBe(true);
      }
    }
    // The markers' room: the trunk's left margin plus its padding.
    expect(box(margin!)[3] + box(padding!)[3]).toBeGreaterThanOrEqual(4);
  });

  it("the hooks card keeps 4 px or more on every side", () => {
    const hooks = style("ClaudeHooksBanner.vue");
    const pad = decl(hooks, ".ws-hooks", "padding");
    expect(pad).toBe("12px 16px");
    for (const side of pad!.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
  });
});
