import { describe, expect, it } from "vitest";
import { RAIL_ACTIONS, RAIL_ICON, RAIL_VIEWS, RAIL_VIEW_ICON, visibleRailActions } from "../toolRail";

describe("toolRail", () => {
  it("order is stash, tags, worktrees, submodules, issue, release-notes", () => {
    expect(visibleRailActions({ disabledReason: null, issueAvailable: true, releaseNotesAvailable: true })).toEqual([
      "stash", "tags", "worktrees", "submodules", "issue", "release-notes",
    ]);
    expect(RAIL_ACTIONS.every((a) => RAIL_ICON[a])).toBe(true);
  });

  it("issue hidden when unavailable", () => {
    const v = visibleRailActions({ disabledReason: null, issueAvailable: false, releaseNotesAvailable: true });
    expect(v).not.toContain("issue");
    expect(v).toHaveLength(5);
  });

  it("release notes hidden without an AI provider, as v3", () => {
    const v = visibleRailActions({ disabledReason: null, issueAvailable: true, releaseNotesAvailable: false });
    expect(v).not.toContain("release-notes");
    expect(v).toEqual(["stash", "tags", "worktrees", "submodules", "issue"]);
  });

  it("three views in the upper group: the Git Tree, the pull request and the restore points, with their icons", () => {
    expect(RAIL_VIEWS).toEqual(["tree", "pr", "restore"]);
    expect(RAIL_VIEW_ICON.restore).toBe("restore");
    expect(RAIL_VIEW_ICON.tree).toBe("tree");
    expect(RAIL_VIEW_ICON.pr).toBe("pr");
  });
});
