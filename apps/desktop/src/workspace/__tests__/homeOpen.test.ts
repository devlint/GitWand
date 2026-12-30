import { describe, expect, it } from "vitest";
import { createHomeOpen } from "../homeOpen";
import type { TaskItem, UnownedItem } from "../homeItems";
import type { WorkspacePr } from "../prDiff";
import type { PendingRequest } from "../usePermissionRequests";

const at = { taskPath: "/r1-x", repoPath: "/r1", title: "fix", repoName: "r1", key: "k", at: 1 };
const pr = (over: Partial<WorkspacePr> = {}) =>
  ({ number: 812, title: "Colleague", author: "bob", branch: "", draft: false, repoPath: "/r1", repoName: "r1", ...over }) as WorkspacePr;
const request = (over: Partial<PendingRequest> = {}) => ({ requestId: "a", scope: "/r1-x", tabId: 7, ...over }) as PendingRequest;

function open(item: TaskItem | UnownedItem): unknown[][] {
  const calls: unknown[][] = [];
  const log = (name: string) => (...args: unknown[]) => void calls.push([name, ...args]);
  createHomeOpen({
    select: log("select"),
    setMode: log("setMode"),
    activateTab: log("activateTab"),
    goToRequest: log("goToRequest"),
    makeTask: log("makeTask"),
  })(item);
  return calls;
}

describe("createHomeOpen", () => {
  it("a permission goes to the tab that asked", () => {
    expect(open({ ...at, kind: "permission", request: request() })).toEqual([["goToRequest", "/r1-x", 7]]);
  });
  it("a permission without a tab opens Session", () => {
    expect(open({ ...at, kind: "permission", request: request({ tabId: null }) })).toEqual([
      ["select", "/r1-x", "/r1"],
      ["setMode", "/r1-x", "session"],
    ]);
  });
  it("an agent opens Session on its tab", () => {
    expect(open({ ...at, kind: "agent", status: "blocked", tabId: 3 })).toEqual([
      ["select", "/r1-x", "/r1"],
      ["setMode", "/r1-x", "session"],
      ["activateTab", "/r1-x", 3],
    ]);
  });
  it("conflicts open Integration", () => {
    expect(open({ ...at, kind: "conflicts", count: 2, at: null })).toEqual([
      ["select", "/r1-x", "/r1"],
      ["setMode", "/r1-x", "integration"],
    ]);
  });
  it("conflicts to come open Integration", () => {
    expect(open({ ...at, kind: "meeting", count: 2, ref: "main", at: null })).toEqual([
      ["select", "/r1-x", "/r1"],
      ["setMode", "/r1-x", "integration"],
    ]);
  });
  it.each(["review", "ci", "changes", "conflicts", "merge"] as const)("a task's PR (%s) opens Integration, in the PR's repository", (c) => {
    expect(open({ ...at, kind: "pr", case: c, pr: pr({ repoPath: "/r2" }) })).toEqual([
      ["select", "/r1-x", "/r2"],
      ["setMode", "/r1-x", "integration"],
    ]);
  });
  it.each(["review", "assigned"] as const)("a PR with no task (%s) opens the new-task dialog on it", (kind) => {
    const calls = open({ kind, key: "k", pr: pr(), repoName: "r1", at: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(["makeTask", "/r1"]);
    expect(calls[0][2]).toMatchObject({ number: 812, title: "Colleague", head: "" });
  });
});
