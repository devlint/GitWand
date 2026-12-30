import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mergePrReads, NO_GITHUB_ORIGIN, type PolledRepoPrs } from "../prReads";
import type { MyPrsRepo, TaskBranchPr } from "../../utils/backend-my-prs";
import type { PullRequest } from "../../utils/backend-pr";

const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest =>
  ({
    number,
    title: `PR ${number}`,
    author: "alice",
    url: `https://github.com/o/r/pull/${number}`,
    branch: `b${number}`,
    assignees: [],
    reviewRequested: [],
    reviewDecision: "",
    mergeStateStatus: "",
    checksRollup: "",
    ...over,
  }) as PullRequest;
/** A row of a light search hit. */
const hit = (number: number, over: Partial<PullRequest> = {}) => pr(number, { branch: "", ...over });

const polledRepo = (prs: PullRequest[], over: Partial<PolledRepoPrs> = {}): PolledRepoPrs => ({
  repoPath: "/r", repoName: "r", forge: "github", prs, error: null, ...over,
});
const myRepo = (over: Partial<MyPrsRepo> = {}): MyPrsRepo => ({
  repoPath: "/r", authored: [], reviewRequested: [], assigned: [], detailed: false, error: null, ...over,
});
const tasks = new Set(["/r"]);
const none = new Set<string>();

describe("mergePrReads", () => {
  it("each row names its source", () => {
    const sources = (mine: MyPrsRepo, taskRepos: Set<string>) =>
      mergePrReads([polledRepo([pr(1), pr(2)])], [mine], "me", taskRepos).prs.map((p) => [p.number, p.source]);
    // A hit on a polled row keeps the poll's; one the poll does not list is light.
    expect(sources(myRepo({ reviewRequested: [hit(2), hit(3)] }), none)).toEqual([[1, "poll"], [2, "poll"], [3, "light"]]);
    expect(sources(myRepo({ authored: [pr(1)], assigned: [pr(3)], detailed: true }), tasks)).toEqual(
      [[1, "heavy"], [2, "poll"], [3, "heavy"]],
    );
  });

  it("poll only", () => {
    const out = mergePrReads([polledRepo([pr(1)], { forge: "gitlab" })], [], "me", tasks);
    expect(out.prs).toEqual([
      expect.objectContaining({
        number: 1, repoPath: "/r", repoName: "r", forge: "gitlab", reviewKnown: false, onlyTargeted: false,
      }),
    ]);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: true, coverage: "poll" }]);
    expect(out.repos).toEqual([{ repoPath: "/r", repoName: "r", ok: true, error: null }]);
  });

  it("a GitHub repository without a targeted read is poll only", () => {
    const out = mergePrReads([polledRepo([pr(1)])], null, "me", tasks);
    expect(out.prs[0].reviewKnown).toBe(false);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: true, coverage: "poll" }]);
  });

  it("coverage names the reads", () => {
    const coverage = (me: string, taskRepos: Set<string>) =>
      mergePrReads([polledRepo([])], [myRepo()], me, taskRepos).polled[0].coverage;
    expect(coverage("", none)).toBe("poll+search");
    expect(coverage("", tasks)).toBe("poll+search+authored");
    expect(coverage("me", none)).toBe("poll+search+me");
    expect(coverage("me", tasks)).toBe("poll+search+authored+me");
  });

  it("authored replaces the poll row", () => {
    const authored = pr(12, { author: "me", checksRollup: "FAILURE", reviewDecision: "CHANGES_REQUESTED" });
    const out = mergePrReads(
      [polledRepo([pr(12, { author: "me" })])],
      [myRepo({ authored: [authored], detailed: true })],
      "me",
      tasks,
    );
    expect(out.prs).toEqual([
      expect.objectContaining({
        checksRollup: "FAILURE", reviewDecision: "CHANGES_REQUESTED", onlyTargeted: false, reviewKnown: true,
      }),
    ]);
  });

  it("your own PR outside a task repository is not reviewKnown", () => {
    const out = mergePrReads([polledRepo([pr(12, { author: "me" })])], [myRepo()], "me", none);
    expect(out.prs[0].reviewKnown).toBe(false);
  });

  it("compares logins as classifyInboxPr does: case included", () => {
    const out = mergePrReads([polledRepo([pr(12, { author: "Me" })])], [myRepo()], "me", none);
    expect(out.prs[0].reviewKnown).toBe(true);
  });

  it("light hit on a polled PR unions me", () => {
    const out = mergePrReads([polledRepo([pr(7)])], [myRepo({ reviewRequested: [hit(7)] })], "me", none);
    expect(out.prs).toEqual([
      expect.objectContaining({ branch: "b7", reviewRequested: ["me"], onlyTargeted: false, reviewKnown: true }),
    ]);
  });

  it("light hit not polled is added", () => {
    const out = mergePrReads([polledRepo([])], [myRepo({ reviewRequested: [hit(812)] })], "me", none);
    expect(out.prs).toEqual([
      expect.objectContaining({
        number: 812, branch: "", onlyTargeted: true, reviewRequested: ["me"], repoPath: "/r", repoName: "r",
        forge: "github",
      }),
    ]);
  });

  it("assigned hit unions me into assignees", () => {
    const out = mergePrReads(
      [polledRepo([pr(7, { assignees: ["ann"] })])],
      [myRepo({ assigned: [hit(7)] })],
      "me",
      none,
    );
    expect(out.prs[0]).toMatchObject({ branch: "b7", assignees: ["ann", "me"], reviewRequested: [] });
  });

  it("a heavy row replaces the poll row and keeps you in both lists", () => {
    // A team request names no login: the list it came from is what says it is yours.
    const heavy = pr(7, { checksRollup: "FAILURE" });
    const out = mergePrReads(
      [polledRepo([pr(7)])],
      [myRepo({ reviewRequested: [heavy], assigned: [heavy], detailed: true })],
      "me",
      tasks,
    );
    expect(out.prs).toEqual([
      expect.objectContaining({ checksRollup: "FAILURE", reviewRequested: ["me"], assignees: ["me"] }),
    ]);
  });

  it("me unknown", () => {
    const out = mergePrReads(
      [polledRepo([pr(7)])],
      [myRepo({ authored: [pr(3)], reviewRequested: [hit(7), hit(812)], detailed: true })],
      "",
      tasks,
    );
    expect(out.prs.map((p) => p.reviewKnown)).toEqual([false, false, false]);
    expect(out.prs.flatMap((p) => p.reviewRequested)).toEqual([]);
    expect(out.polled[0].coverage).toBe("poll+search+authored");
  });

  it("targeted error: the poll still counts, the repository is not ok", () => {
    const out = mergePrReads(
      [polledRepo([pr(7)])],
      [myRepo({ authored: [pr(3)], reviewRequested: [hit(7)], assigned: [hit(812)], error: "gh not found" })],
      "me",
      tasks,
    );
    expect(out.repos).toEqual([{ repoPath: "/r", repoName: "r", ok: false, error: "gh not found" }]);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: true, coverage: "poll" }]);
    expect(out.prs).toEqual([
      expect.objectContaining({ number: 7, reviewRequested: [], reviewKnown: false, onlyTargeted: false }),
    ]);
  });

  // useForge answers "github" for all three: the targeted read is asked, and finds no repository to ask about.
  it.each(["no remote", "an upstream remote only", "a host gh does not know"])("no GitHub origin (%s): nothing to read, not a failure", () => {
    const out = mergePrReads([polledRepo([])], [myRepo({ error: NO_GITHUB_ORIGIN })], "me", tasks);
    expect(out.repos).toEqual([{ repoPath: "/r", repoName: "r", ok: true, error: null }]);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: true, coverage: "poll" }]);
  });

  // With no remote the poll fails too, in its own words; the feed keeps no baseline from it.
  it("no GitHub origin and a poll that failed on it: still nothing to read", () => {
    const out = mergePrReads([polledRepo([], { error: "Could not determine GitHub repo from git remote origin" })], [myRepo({ error: NO_GITHUB_ORIGIN })], "me", tasks);
    expect(out.repos).toEqual([{ repoPath: "/r", repoName: "r", ok: true, error: null }]);
    expect(out.polled[0].ok).toBe(false);
  });

  it("both backends answer the constant's text", () => {
    const desktop = resolve(__dirname, "../../..");
    for (const file of ["src-tauri/src/commands/gh.rs", "dev-server.mjs"]) {
      expect(readFileSync(resolve(desktop, file), "utf8")).toContain(`"${NO_GITHUB_ORIGIN}"`);
    }
  });

  it("poll error", () => {
    const out = mergePrReads(
      [polledRepo([pr(7)], { error: "boom" })],
      [myRepo({ reviewRequested: [hit(812)] })],
      "me",
      none,
    );
    expect(out.repos).toEqual([{ repoPath: "/r", repoName: "r", ok: false, error: "boom" }]);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: false, coverage: "poll+search+me" }]);
    // The targeted read answered: its rows show, the poll's do not.
    expect(out.prs.map((p) => p.number)).toEqual([812]);
  });

  it("two tabs of one repository keep their own rows", () => {
    const out = mergePrReads(
      [polledRepo([pr(7)]), polledRepo([pr(7)], { repoPath: "/r2" })],
      [myRepo({ reviewRequested: [hit(7)] }), myRepo({ repoPath: "/r2" })],
      "me",
      none,
    );
    expect(out.prs.map((p) => [p.repoPath, p.reviewRequested])).toEqual([["/r", ["me"]], ["/r2", []]]);
  });
});

describe("mergePrReads: the read by branch", () => {
  const branchPr = (number: number, over: Partial<TaskBranchPr> = {}): TaskBranchPr => ({ ...pr(number, { state: "OPEN" }), headRefOid: "abc", mergedAt: null, ...over });
  const merge = (prs: TaskBranchPr[], poll: PullRequest[] = [], mine: Partial<MyPrsRepo> = {}, me = "me") =>
    mergePrReads([polledRepo(poll)], [myRepo(mine)], me, none, new Map([["/r", { prs }]]));

  it("an open row replaces the poll's and knows its review fields, yours included", () => {
    const out = merge([branchPr(7, { author: "me", checksRollup: "FAILURE" }), branchPr(30)], [pr(7, { author: "me" })]);
    expect(out.prs).toEqual([
      expect.objectContaining({ number: 7, source: "heavy", checksRollup: "FAILURE", reviewKnown: true, onlyTargeted: false, headRefOid: "abc" }),
      expect.objectContaining({ number: 30, source: "heavy", onlyTargeted: true }),
    ]);
    expect(out.polled[0].coverage).toBe("poll+search+me+branches");
    expect(merge([branchPr(7)], [], {}, "").prs[0].reviewKnown).toBe(false);
  });

  it("a review hit joins the branch of its PR", () => {
    const out = merge([branchPr(30)], [], { reviewRequested: [hit(30)] });
    expect(out.prs).toEqual([expect.objectContaining({ number: 30, branch: "b30", source: "heavy", reviewRequested: ["me"] })]);
  });

  it("a merged one is apart, and out of the open ones the poll listed just before", () => {
    const out = merge([branchPr(7, { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" })], [pr(7), pr(8)]);
    expect(out.prs.map((p) => p.number)).toEqual([8]);
    expect(out.mergedPrs.get("/r")!.map((p) => p.number)).toEqual([7]);
  });

  it("failed: said on the repository, the other reads still apply; no GitHub origin is not a failure", () => {
    const failed = (error: string, mine: Partial<MyPrsRepo>) =>
      mergePrReads([polledRepo([pr(7)])], [myRepo(mine)], "me", none, new Map([["/r", { error }]]));
    const out = failed("boom", { reviewRequested: [hit(812)] });
    expect(out.repos[0]).toMatchObject({ ok: false, error: "boom" });
    expect(out.prs.map((p) => p.number)).toEqual([7, 812]);
    expect(out.mergedPrs.has("/r")).toBe(false);
    expect(out.polled).toEqual([{ repoPath: "/r", ok: true, coverage: "poll+search+me" }]);
    expect(failed(NO_GITHUB_ORIGIN, { error: NO_GITHUB_ORIGIN }).repos[0].ok).toBe(true);
  });
});
