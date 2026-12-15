// The dialog frame rules of workspaceTheme.css (slice 7b, Task 4).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { selectors, ruleBodies } from "./cssRules";

const raw = readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf8");
const START = "/*\n * Dialogs the workspace opens:";
const END = "/*\n * Focus rings at the panel edges.";
const from = raw.indexOf(START);
const to = raw.indexOf(END);
const block = from >= 0 && to > from ? raw.slice(from, to) : "";
const code = block.replace(/\/\*[\s\S]*?\*\//g, "");

// Same value as PANE_HEAD in workspaceEdgeRoom.test.ts (not exported there).
const PANE_HEAD = "var(--space-3) var(--space-3) var(--space-3) var(--space-5)";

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
      const sides = [...prop(s, "padding")!.matchAll(/var\(--space-(\d)\)/g)].map((m) => m[1]);
      // --space-3 is 6px, --space-5 is 12px (main.css): every side is at least 4 px.
      for (const n of sides) expect(["3", "5"]).toContain(n);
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
});
