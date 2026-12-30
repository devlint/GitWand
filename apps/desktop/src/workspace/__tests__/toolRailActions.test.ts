import { describe, expect, it } from "vitest";
import { RAIL_ACTIONS, RAIL_ICON, RAIL_VIEWS, RAIL_VIEW_ICON, viewDisabledReason, visibleRailActions } from "../toolRail";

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

  it("the task's views in the upper group, Help last, with their icons", () => {
    expect(RAIL_VIEWS).toEqual(["tree", "pr", "restore", "guardrails", "help"]);
    expect(RAIL_VIEW_ICON.guardrails).toBe("guardrails");
    expect(RAIL_VIEW_ICON.help).toBe("help");
    expect(RAIL_VIEW_ICON.restore).toBe("restore");
    expect(RAIL_VIEW_ICON.tree).toBe("tree");
    expect(RAIL_VIEW_ICON.pr).toBe("pr");
  });

  describe("viewDisabledReason", () => {
    const ready = { disabledReason: null, issueAvailable: true, releaseNotesAvailable: true };
    it("help ignores an unreadable worktree when a task is selected", () => {
      expect(viewDisabledReason("help", { ...ready, disabledReason: "unreadable" }, true)).toBeNull();
    });
    it("help gives the rail's reason with no task", () => {
      expect(viewDisabledReason("help", { ...ready, disabledReason: "no task" }, false)).toBe("no task");
    });
    it("the other views follow the rail's reason", () => {
      expect(viewDisabledReason("tree", { ...ready, disabledReason: "unreadable" }, true)).toBe("unreadable");
      expect(viewDisabledReason("restore", ready, true)).toBeNull();
    });
  });
});
