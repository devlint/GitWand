// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { TREE_WIDTH_KEY, resetTreePaneWidthForTests, treePaneWidth, useTreePaneWidth } from "../useTreePaneWidth";

beforeEach(() => {
  localStorage.clear();
  resetTreePaneWidthForTests();
});

const key = (k: string) => new KeyboardEvent("keydown", { key: k, cancelable: true });

describe("treePaneWidth", () => {
  it("null → 45 % of the centre", () => expect(treePaneWidth(null, 1600)).toBe(720));
  it("below the pane minimum → 360", () => expect(treePaneWidth(200, 1600)).toBe(360));
  it("keeps 360 for the task", () => expect(treePaneWidth(1500, 1600)).toBe(1240));
  it("narrow centre: the task keeps 360, the pane the rest", () => expect(treePaneWidth(null, 600)).toBe(240));
  it("never negative", () => expect(treePaneWidth(500, 300)).toBe(0));
});

describe("useTreePaneWidth", () => {
  it("garbage stored → default", () => {
    localStorage.setItem(TREE_WIDTH_KEY, "abc");
    const w = useTreePaneWidth();
    expect(w.stored.value).toBeNull();
    expect(w.widthFor(1600)).toBe(720);
  });
  it("set stores the rounded px, clamped at read time", () => {
    const w = useTreePaneWidth();
    w.set(200.4);
    expect(localStorage.getItem(TREE_WIDTH_KEY)).toBe("200");
    expect(w.widthFor(1600)).toBe(360);
  });
  it("ArrowLeft widens by 16, ArrowRight narrows by 16, clamped", () => {
    const w = useTreePaneWidth();
    const l = key("ArrowLeft");
    w.onSeparatorKey(l, 1600);
    expect(l.defaultPrevented).toBe(true);
    expect(w.widthFor(1600)).toBe(736);
    w.onSeparatorKey(key("ArrowRight"), 1600);
    w.onSeparatorKey(key("ArrowRight"), 1600);
    expect(w.widthFor(1600)).toBe(704);
    w.set(360);
    w.onSeparatorKey(key("ArrowRight"), 1600);
    expect(w.widthFor(1600)).toBe(360);
    w.set(1240);
    w.onSeparatorKey(key("ArrowLeft"), 1600);
    expect(w.widthFor(1600)).toBe(1240);
    const other = key("Enter");
    w.onSeparatorKey(other, 1600);
    expect(other.defaultPrevented).toBe(false);
  });
});
