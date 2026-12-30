import { describe, expect, it } from "vitest";
import { paneRefreshes, TREE_OUTPUT_DEBOUNCE_MS } from "../treePaneRefresh";

describe("paneRefreshes", () => {
  it("watcher refs/head → refreshes the shown pane", () => {
    expect(paneRefreshes({ kind: "watcher" }, "/r1/fix")).toBe(true);
  });
  it("output in the shown task's terminal → refreshes", () => {
    expect(paneRefreshes({ kind: "output", scope: "/r1/fix" }, "/r1/fix")).toBe(true);
  });
  it("output in another task's terminal → no", () => {
    expect(paneRefreshes({ kind: "output", scope: "/r1" }, "/r1/fix")).toBe(false);
  });
  it("focus → refreshes", () => {
    expect(paneRefreshes({ kind: "focus" }, "/r1/fix")).toBe(true);
  });
  it("nothing shown → never", () => {
    expect(paneRefreshes({ kind: "watcher" }, null)).toBe(false);
    expect(paneRefreshes({ kind: "output", scope: "/r1/fix" }, null)).toBe(false);
    expect(paneRefreshes({ kind: "focus" }, null)).toBe(false);
  });
  it("debounces terminal output by 1.5 s", () => {
    expect(TREE_OUTPUT_DEBOUNCE_MS).toBe(1500);
  });
});
