import { beforeEach, describe, expect, it } from "vitest";
import { RAIL_ACTIONS } from "../toolRail";
import { __resetPaneViewsForTests, forgetPaneViewsExcept, isWindowView, paneView, setPaneView, togglePaneView } from "../usePaneView";

beforeEach(() => __resetPaneViewsForTests());

describe("usePaneView", () => {
  it("null for a task never toggled", () => {
    expect(paneView("/a")).toBeNull();
  });
  it("per task", () => {
    setPaneView("/a", "tree");
    expect(paneView("/a")).toBe("tree");
    expect(paneView("/b")).toBeNull();
    setPaneView("/a", null);
    expect(paneView("/a")).toBeNull();
  });
  it("toggle: the shown view's button closes, another view's replaces", () => {
    expect(togglePaneView("/a", "tree")).toBe("tree");
    expect(togglePaneView("/a", "pr")).toBe("pr");
    expect(paneView("/a")).toBe("pr");
    expect(togglePaneView("/a", "pr")).toBeNull();
    expect(paneView("/a")).toBeNull();
  });
  it("forget drops tasks not listed", () => {
    setPaneView("/a", "tree");
    setPaneView("/b", "pr");
    forgetPaneViewsExcept(["/a"]);
    expect(paneView("/a")).toBe("tree");
    expect(paneView("/b")).toBeNull();
  });
  it("a window view replaces a view, and a view replaces a window", () => {
    togglePaneView("/a", "tree");
    expect(togglePaneView("/a", "stash")).toBe("stash");
    expect(paneView("/a")).toBe("stash");
    expect(togglePaneView("/a", "pr")).toBe("pr");
    expect(paneView("/a")).toBe("pr");
  });
  it("the shown window's toggle closes it", () => {
    expect(togglePaneView("/a", "tags")).toBe("tags");
    expect(togglePaneView("/a", "tags")).toBeNull();
    expect(paneView("/a")).toBeNull();
  });
  it("isWindowView: the six rail actions only", () => {
    for (const a of RAIL_ACTIONS) expect(isWindowView(a)).toBe(true);
    expect(RAIL_ACTIONS).toHaveLength(6);
    for (const v of ["tree", "pr", "restore", null] as const) expect(isWindowView(v)).toBe(false);
  });
});
