import { beforeEach, describe, expect, it } from "vitest";
import { __resetPaneViewsForTests, forgetPaneViewsExcept, paneView, setPaneView, togglePaneView } from "../usePaneView";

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
});
