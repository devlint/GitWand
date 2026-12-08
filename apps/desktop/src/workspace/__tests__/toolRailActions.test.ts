import { describe, expect, it } from "vitest";
import { RAIL_ACTIONS, RAIL_ICON, visibleRailActions } from "../toolRail";

describe("toolRail", () => {
  it("order is stash, tags, worktrees, submodules, issue, release-notes", () => {
    expect(visibleRailActions({ disabledReason: null, issueAvailable: true })).toEqual([
      "stash", "tags", "worktrees", "submodules", "issue", "release-notes",
    ]);
    expect(RAIL_ACTIONS.every((a) => RAIL_ICON[a])).toBe(true);
  });

  it("issue hidden when unavailable", () => {
    const v = visibleRailActions({ disabledReason: null, issueAvailable: false });
    expect(v).not.toContain("issue");
    expect(v).toHaveLength(5);
  });
});
