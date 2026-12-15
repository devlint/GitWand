// The dialog frame rules of workspaceTheme.css (slice 7b, Task 4).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { selectors, ruleBodies, splitSelectorList } from "./cssRules";
import { PANE_HEAD, px } from "./workspaceEdgeRoom.test";

const raw = readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf8");
const START = "/*\n * Dialogs the workspace opens:";
const END = "/*\n * Focus rings at the panel edges.";
const from = raw.indexOf(START);
const to = raw.indexOf(END);
const block = from >= 0 && to > from ? raw.slice(from, to) : "";
const code = block.replace(/\/\*[\s\S]*?\*\//g, "");


const P = ".ws-modal.base-modal-overlay";
const Q = ".ws-modal.folder-picker-overlay";
const ICONS = ".bm-title-icon, .wt-modal-icon, .sm-modal-icon";
const ROWS = [
  `${P} .base-modal`,
  `${P} .base-modal--screen`,
  `${P} .base-modal .base-modal__header`,
  `${P} .base-modal:not(.base-modal--screen) .base-modal__title`,
  `${P} .base-modal .base-modal__subtitle`,
  `${P} .base-modal .base-modal__toolbar`,
  `${P} .base-modal .base-modal__footer`,
  `${P} .base-modal :is(${ICONS})`,
  `${P} .base-modal :is(${ICONS}) svg`,
  `${P} .base-modal .modal-close-btn`,
  `${P} .base-modal .modal-close-btn svg`,
  `${P} .base-modal .modal-close-btn:hover`,
  `${Q} .folder-picker`,
  `${Q} .fp-header`,
  `${Q} .fp-title`,
  `${Q} .fp-close`,
  `${Q} .fp-close:hover`,
];
const sels = selectors(code);
const body = (s: string) => ruleBodies(code, s).replace(/\s+/g, " ").trim();
const prop = (s: string, p: string) =>
  new RegExp(`(?:^|[;\\s])${p}\\s*:\\s*([^;]+)`).exec(body(s))?.[1].trim();

/** CSS specificity [ids, classes, elements]; :is()/:not() count their most specific argument. */
function specificity(sel: string): [number, number, number] {
  const add = (a: number[], b: number[]) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  let total = [0, 0, 0];
  let rest = sel;
  for (;;) {
    const m = /:(is|not)\(/.exec(rest);
    if (!m) break;
    const open = m.index + m[0].length - 1;
    let depth = 0, i = open;
    for (; i < rest.length; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")" && --depth === 0) break;
    }
    const args = splitSelectorList(rest.slice(open + 1, i)).map(specificity);
    total = add(total, args.reduce((x, y) => (cmp(x, y) >= 0 ? x : y), [0, 0, 0]));
    rest = rest.slice(0, m.index) + " " + rest.slice(i + 1);
  }
  const ids = (rest.match(/#[\w-]+/g) ?? []).length;
  const classes = (rest.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g) ?? []).length;
  const elems = (rest.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length;
  return add(total, [ids, classes, elems]) as [number, number, number];
}
const cmpSpec = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

describe("workspace dialog frame", () => {
  it("frame selectors are exactly these, in this order", () => {
    expect(block).not.toBe("");
    expect(sels).toEqual(ROWS);
  });

  it("every frame rule starts at .ws-modal and an overlay", () => {
    for (const s of sels) expect(s).toMatch(/^\.ws-modal\.(base-modal|folder-picker)-overlay /);
  });

  it("the frame is the panel, the strong border, the 14 px radius and the popover shadow", () => {
    for (const s of [ROWS[0], ROWS[12]]) {
      expect(prop(s, "background")).toBe("var(--ws-panel)");
      expect(prop(s, "border")).toBe("1px solid var(--ws-line-strong)");
      expect(prop(s, "border-radius")).toBe("var(--ws-radius-panel)");
      expect(prop(s, "box-shadow")).toBe("var(--ws-popover-shadow)");
      expect(prop(s, "color")).toBe("var(--ws-text)");
    }
  });

  it("a whole-window dialog keeps no frame", () => {
    expect(prop(ROWS[1], "border")).toBe("none");
    expect(prop(ROWS[1], "border-radius")).toBe("0");
    expect(prop(ROWS[1], "box-shadow")).toBe("none");
    expect(sels.indexOf(ROWS[1])).toBeGreaterThan(sels.indexOf(ROWS[0]));
  });

  it("the header is the pane head's", () => {
    for (const s of [ROWS[2], ROWS[13]]) {
      expect(prop(s, "padding")).toBe(PANE_HEAD);
      for (const side of PANE_HEAD.split(" ")) expect(px(side), side).toBeGreaterThanOrEqual(4);
      expect(prop(s, "border-bottom")).toBe("1px solid var(--ws-line)");
    }
  });

  it("the close and the title icon are 22 px tiles, never pills", () => {
    for (const s of [ROWS[7], ROWS[9], ROWS[15]]) {
      expect(prop(s, "width")).toBe("22px");
      expect(prop(s, "height")).toBe("22px");
      expect(prop(s, "border-radius")).toBe("var(--ws-radius-sm)");
    }
    expect(code).not.toMatch(/--radius-pill|9999px|50%/);
  });

  it("hovers come after their base", () => {
    expect(sels.indexOf(ROWS[11])).toBeGreaterThan(sels.indexOf(ROWS[9]));
    expect(sels.indexOf(ROWS[16])).toBeGreaterThan(sels.indexOf(ROWS[15]));
  });

  it("no .bm-btn rule", () => {
    expect(selectors(raw.replace(/\/\*[\s\S]*?\*\//g, "")).some((s) => s.includes("bm-btn"))).toBe(false);
  });

  it("colours are workspace variables only", () => {
    expect(code).not.toMatch(/--color-|#[0-9a-fA-F]/);
  });

  it("no transition or animation", () => {
    expect(code).not.toMatch(/transition|animation/);
  });

  it("every frame rule is one class above the rule it beats (F2 ties F1 and comes after)", () => {
    // [frame rule, beaten selector, beaten rule is scoped (one attribute more)]
    const beats: [string, string, boolean][] = [
      [ROWS[0], ".base-modal", true],
      [ROWS[2], ".base-modal--screen .base-modal__header", true],
      [ROWS[3], ".base-modal__title", true],
      [ROWS[4], ".base-modal__subtitle", true],
      [ROWS[5], ".base-modal__toolbar", true],
      [ROWS[6], ".base-modal__footer", true],
      [ROWS[7], ".bm-title-icon", false],
      [ROWS[7], ".wt-modal-icon", true],
      [ROWS[7], ".sm-modal-icon", true],
      [ROWS[8], "svg", false],
      [ROWS[9], ".modal-close-btn", true],
      [ROWS[10], "svg", false],
      [ROWS[11], ".modal-close-btn:hover", true],
      [ROWS[12], ".folder-picker", true],
      [ROWS[13], ".fp-header", true],
      [ROWS[14], ".fp-title", true],
      [ROWS[15], ".fp-close", true],
      [ROWS[16], ".fp-close:hover", true],
    ];
    for (const [rule, beaten, scoped] of beats) {
      const b = specificity(beaten);
      if (scoped) b[1] += 1;
      expect(cmpSpec(specificity(rule), b), `${rule} vs ${beaten}`).toBeGreaterThan(0);
    }
    expect(specificity(ROWS[1])).toEqual(specificity(ROWS[0]));
    expect(sels.indexOf(ROWS[1])).toBeGreaterThan(sels.indexOf(ROWS[0]));
    // The scoped screen rule it must beat is (0,2,0): F2 is (0,3,0).
    expect(cmpSpec(specificity(ROWS[1]), [0, 3, 0])).toBe(0);
  });

  it("the remaining rules carry their exact values", () => {
    for (const s of [ROWS[3], ROWS[14]]) {
      expect(prop(s, "font-size")).toBe("var(--font-size-md)");
      expect(prop(s, "font-weight")).toBe("var(--font-weight-semibold)");
      expect(prop(s, "letter-spacing")).toBe("normal");
      expect(prop(s, "color")).toBe("var(--ws-text)");
    }
    expect(body(ROWS[4])).toBe("color: var(--ws-text-muted);");
    expect(prop(ROWS[5], "background")).toBe("var(--ws-inset)");
    expect(prop(ROWS[5], "border-bottom")).toBe("1px solid var(--ws-line)");
    expect(prop(ROWS[6], "background")).toBe("var(--ws-panel)");
    expect(prop(ROWS[6], "border-top")).toBe("1px solid var(--ws-line)");
    expect(prop(ROWS[7], "background")).toBe("var(--ws-accent-soft)");
    expect(prop(ROWS[7], "color")).toBe("var(--ws-empty-icon)");
    expect(prop(ROWS[8], "width")).toBe("14px");
    expect(prop(ROWS[8], "height")).toBe("14px");
    expect(prop(ROWS[10], "width")).toBe("16px");
    expect(prop(ROWS[10], "height")).toBe("16px");
    expect(prop(ROWS[13], "border-bottom")).toBe("1px solid var(--ws-line)");
    for (const s of [ROWS[9], ROWS[15]]) {
      expect(prop(s, "background")).toBe("transparent");
      expect(prop(s, "color")).toBe("var(--ws-text-muted)");
    }
    for (const s of [ROWS[11], ROWS[16]]) {
      expect(prop(s, "background")).toBe("var(--ws-hover)");
      expect(prop(s, "color")).toBe("var(--ws-text)");
    }
  });
});
