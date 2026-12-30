import { beforeEach, describe, expect, it } from "vitest";
import { RAIL_ACTIONS } from "../toolRail";
import {
  __resetPaneViewsForTests, forgetPaneViewsExcept, helpTopicOf, isWindowView, paneView, setHelpTopic, setPaneView,
} from "../usePaneView";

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
  it("forget drops tasks not listed", () => {
    setPaneView("/a", "tree");
    setPaneView("/b", "pr");
    forgetPaneViewsExcept(["/a"]);
    expect(paneView("/a")).toBe("tree");
    expect(paneView("/b")).toBeNull();
  });
  it("a window view replaces a view, and a view replaces a window", () => {
    setPaneView("/a", "tree");
    setPaneView("/a", "stash");
    expect(paneView("/a")).toBe("stash");
    setPaneView("/a", "pr");
    expect(paneView("/a")).toBe("pr");
  });
  it("isWindowView: the six rail actions only", () => {
    for (const a of RAIL_ACTIONS) expect(isWindowView(a)).toBe(true);
    expect(RAIL_ACTIONS).toHaveLength(6);
    for (const v of ["tree", "pr", "restore", "help", null] as const) expect(isWindowView(v)).toBe(false);
  });
  it("help is a pane view", () => {
    setPaneView("/a", "help");
    expect(paneView("/a")).toBe("help");
  });
  it("a help topic is per task and can be cleared", () => {
    expect(helpTopicOf("/a")).toBeNull();
    setHelpTopic("/a", "actions");
    expect(helpTopicOf("/a")).toBe("actions");
    expect(helpTopicOf("/b")).toBeNull();
    setHelpTopic("/a", null);
    expect(helpTopicOf("/a")).toBeNull();
  });
  it("forget and reset clear the help topics", () => {
    setHelpTopic("/a", "welcome");
    setHelpTopic("/b", "actions");
    forgetPaneViewsExcept(["/b"]);
    expect(helpTopicOf("/a")).toBeNull();
    expect(helpTopicOf("/b")).toBe("actions");
    __resetPaneViewsForTests();
    expect(helpTopicOf("/b")).toBeNull();
  });
});
