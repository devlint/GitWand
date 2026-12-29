import { describe, expect, it } from "vitest";
import { homeModel, taskBranches } from "../homeItems";
import type { WorkspacePr } from "../prDiff";
import { rollupToCi, rowPr, rowPrText, type RowPrRead } from "../rowPr";
import type { Task, TaskGroup } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

const R = "/r1";
const task = (over: Partial<Task> = {}): Task => ({
  repoPath: R, path: "/r1-x", branch: "task/fix", head: "abc1234", isMain: false, isLocked: false, error: null,
  id: "t1", name: null, owned: true, dismissedPr: null, ...over,
});
const group = (over: Partial<TaskGroup> = {}): TaskGroup => ({
  repoPath: R, name: "r1", tasks: [task()], archived: [], defaultBranch: "main", registryError: null, showsArchive: true,
  commonDir: null, blocked: null, ...over,
});
const pr = (over: Partial<WorkspacePr> = {}): WorkspacePr => {
  const number = over.number ?? 12;
  return {
    number, title: `PR ${number}`, state: "OPEN", author: "me", branch: "task/fix", base: "main", draft: false,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", url: `https://github.com/o/r1/pull/${number}`,
    additions: 1, deletions: 0, labels: [], assignees: [], reviewRequested: [], reviewDecision: "", mergeStateStatus: "CLEAN",
    checksRollup: "", commentCount: 0, autoMerge: { available: false, armed: false, reason: "" }, repoName: "r1", repoPath: R,
    forge: "github", source: "heavy", reviewKnown: true, onlyTargeted: false, ...over,
  };
};
const read = (prs: WorkspacePr[], over: Partial<RowPrRead> = {}): RowPrRead => ({ prs, me: "me", ready: true, ...over });
const HINT = { number: 9, url: "https://github.com/o/r1/pull/9", headOid: "abc1234" };

describe("rollupToCi", () => {
  it.each([["FAILURE", "failing"], ["PENDING", "running"], ["SUCCESS", "passing"], ["", null], ["WHATEVER", null]])("%s is %s", (rollup, ci) => {
    expect(rollupToCi(rollup)).toBe(ci);
  });
});

describe("rowPr", () => {
  it("open and draft pull requests, with the state of their checks", () => {
    expect(rowPr(task(), group(), read([pr({ checksRollup: "FAILURE" })]), null)).toMatchObject({ number: 12, state: "open", ci: "failing", case: "ci", forge: "github" });
    expect(rowPr(task(), group(), read([pr({ draft: true, checksRollup: "PENDING" })]), null)).toMatchObject({ state: "draft", ci: "running" });
  });

  it("no rollup is no mark, never passing (Gitea has none at all)", () => {
    expect(rowPr(task(), group(), read([pr({ forge: "gitea" })]), null)).toMatchObject({ number: 12, ci: null });
  });

  it("nothing known is null", () => {
    expect(rowPr(task(), group(), read([]), null)).toBeNull();
    expect(rowPr(task(), group(), read([pr({ branch: "other" })]), null)).toBeNull();
    expect(rowPr(task(), group(), read([pr({ repoPath: "/other" })]), null)).toBeNull();
  });

  it("before the first read, or offline, no open one; the merged hint holds", () => {
    expect(rowPr(task(), group(), read([pr()], { ready: false }), null)).toBeNull();
    expect(rowPr(task(), group(), read([pr()], { ready: false }), HINT)).toMatchObject({ number: 9, state: "merged", ci: null, case: null });
  });

  it("the main checkout only off a known default branch", () => {
    const main = task({ isMain: true, branch: "main" });
    expect(rowPr(main, group(), read([pr({ branch: "main" })]), null)).toBeNull();
    const off = task({ isMain: true });
    expect(rowPr(off, group(), read([pr()]), null)?.number).toBe(12);
    expect(rowPr(off, group({ defaultBranch: null }), read([pr()]), null)).toBeNull();
  });

  it("an open pull request comes before a merged one, unless it is a fork's of the same branch name", () => {
    expect(rowPr(task(), group(), read([pr()]), HINT)).toMatchObject({ number: 12, state: "open" });
    expect(rowPr(task(), group(), read([pr({ crossRepo: true })]), HINT)).toMatchObject({ number: 9, state: "merged" });
    expect(rowPr(task(), group(), read([pr({ crossRepo: true })]), null)).toMatchObject({ number: 12 });
    // At the task's HEAD, the fork's is this task's.
    expect(rowPr(task(), group(), read([pr({ crossRepo: true, headRefOid: "abc1234def" })]), HINT)).toMatchObject({ number: 12, state: "open" });
  });

  it("among several, the one at the task's HEAD, then the repository's own, then the latest", () => {
    const at = { headRefOid: "ABC1234def" };
    const newer = { updatedAt: "2026-02-01T00:00:00Z" };
    const first = (...prs: WorkspacePr[]) => rowPr(task(), group(), read(prs), null)?.number;
    expect(first(pr({ number: 1, ...at }), pr({ number: 2, ...newer }))).toBe(1);
    expect(first(pr({ number: 1, crossRepo: true, ...at }), pr({ number: 2, ...newer }))).toBe(1);
    expect(first(pr({ number: 1, ...at }), pr({ number: 2, crossRepo: true, ...at, ...newer }))).toBe(1);
    expect(first(pr({ number: 1, crossRepo: true, ...newer }), pr({ number: 2 }))).toBe(2);
    expect(first(pr({ number: 1 }), pr({ number: 2, ...newer }))).toBe(2);
  });

  it("the branches to read are those a pull request can be joined to, once each", () => {
    const main = task({ isMain: true, branch: "main", path: "/r1" });
    const tasks = [main, task(), task({ path: "/r1-y" }), task({ path: "/r1-z", branch: "" }), task({ path: "/r1-w", branch: "task/w" })];
    expect([...taskBranches([group({ tasks }), group({ repoPath: "/r2", tasks: [main] })])]).toEqual([[R, ["task/fix", "task/w"]]]);
    expect(taskBranches([group({ tasks: [{ ...main, branch: "wip" }] })]).get(R)).toEqual(["wip"]);
    expect(taskBranches([group({ tasks: [{ ...main, branch: "wip" }], defaultBranch: null })]).size).toBe(0);
  });

  it("your login is GitHub's: elsewhere, and unknown, only what the pull request shows", () => {
    const changes = { reviewDecision: "CHANGES_REQUESTED" };
    expect(rowPr(task(), group(), read([pr(changes)]), null)?.case).toBe("changes");
    expect(rowPr(task(), group(), read([pr({ ...changes, forge: "gitlab" })]), null)?.case).toBeNull();
    expect(rowPr(task(), group(), read([pr(changes)], { me: "" }), null)?.case).toBeNull();
  });

  it("names the pull request the home's quiet line names", () => {
    const prs = [pr({ number: 1, updatedAt: "2026-01-01T00:00:00Z" }), pr({ number: 2, updatedAt: "2026-01-05T00:00:00Z" })];
    const home = homeModel({ groups: [group()], summaries: {}, tabs: {}, requests: [], prs, prRead: "ready", prRepos: [], me: "", feed: [], stats: new Map() });
    expect(home.quiet[0]!.pr!.number).toBe(2);
    expect(rowPr(task(), group(), read(prs, { me: "" }), null)!.number).toBe(2);
  });
});

describe("rowPrText", () => {
  const of = (over: Partial<WorkspacePr>) => rowPrText(rowPr(task(), group(), read([pr(over)]), null)!);

  it("the number, the checks, then what it asks", () => {
    expect(of({})).toBe(tw("row.prOpen", 12));
    expect(of({ checksRollup: "SUCCESS", reviewDecision: "CHANGES_REQUESTED" })).toBe([tw("row.prOpen", 12), tw("row.ci.passing"), tw("row.prCase.changes")].join(" · "));
    expect(of({ draft: true, checksRollup: "PENDING" })).toBe([tw("row.prDraft", 12), tw("row.ci.running")].join(" · "));
  });

  it("says failing checks once", () => {
    expect(of({ checksRollup: "FAILURE" })).toBe([tw("row.prOpen", 12), tw("row.ci.failing")].join(" · "));
  });

  it("merged", () => {
    expect(rowPrText(rowPr(task(), group(), read([]), HINT)!)).toBe(tw("row.prMerged", 9));
  });
});
