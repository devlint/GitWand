import { describe, it, expect, vi } from "vitest";
import { createPrFeedSink, feedKindOf } from "../prFeedSink";
import { notifyBody } from "../../composables/usePrActivityNotifications";
import type { LaunchpadEvent } from "../../composables/useLaunchpadNotifications";
import type { PrWithRepo } from "../../composables/useLaunchpadPrs";
import type { TaskGroup, Task } from "../useTasks";

const task = (repoPath: string, path: string, branch: string, isMain: boolean): Task => ({
  repoPath, path, branch, head: "", isMain, isLocked: false, error: null,
  id: null, name: null, owned: false, dismissedPr: null,
});
const group = (repoPath: string, tasks: Task[]): TaskGroup => ({
  repoPath, name: repoPath, tasks, archived: [], defaultBranch: null,
  registryError: null, showsArchive: true, commonDir: null,
});
const ev = (kind: LaunchpadEvent["kind"], over: Partial<LaunchpadEvent> = {}): LaunchpadEvent => ({
  kind, prUrl: "u1", prNumber: 7, prTitle: "Fix it", repoName: "repo", author: "alice", ...over,
});
const pr = (repoPath: string, branch: string, url = "u1") =>
  ({ repoPath, branch, url }) as unknown as PrWithRepo;
/** The repositories polled this tick, all fetched. */
const ok = (...paths: string[]) => paths.map((repoPath) => ({ repoPath, ok: true, coverage: "poll" }));
const failed = (...paths: string[]) => paths.map((repoPath) => ({ repoPath, ok: false, coverage: "poll" }));

function make(groups: TaskGroup[]) {
  const calls: string[] = [];
  const record = vi.fn(() => void calls.push("record"));
  const echo = vi.fn(() => void calls.push("echo"));
  const sink = createPrFeedSink({ groups: () => groups, record, echo });
  return { sink, record, echo, calls };
}
const G = [group("/r", [task("/r", "/r", "main", true), task("/r", "/r-wt", "feat", false)])];

describe("feedKindOf", () => {
  it("maps the six kinds and both CI details", () => {
    expect(feedKindOf(ev("new-pr"))).toBe("pr-new");
    expect(feedKindOf(ev("closed"))).toBe("pr-closed");
    expect(feedKindOf(ev("ci-flip", { detail: "FAILURE" }))).toBe("ci-failed");
    expect(feedKindOf(ev("ci-flip", { detail: "SUCCESS" }))).toBe("ci-passed");
    expect(feedKindOf(ev("review-requested"))).toBe("review-requested");
    expect(feedKindOf(ev("review-decided"))).toBe("review-decided");
    expect(feedKindOf(ev("new-comment"))).toBe("pr-comment");
  });
});

describe("createPrFeedSink", () => {
  it("routes to the branch's task", () => {
    const { sink, record } = make(G);
    sink([], [], ok("/r"));
    sink([ev("new-pr")], [pr("/r", "feat")], ok("/r"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      kind: "pr-new", taskPath: "/r-wt", repoPath: "/r", prNumber: 7,
      title: notifyBody(ev("new-pr")), body: "repo",
    }));
  });
  it("falls back to the main task", () => {
    const { sink, record } = make(G);
    sink([], [], ok("/r"));
    sink([ev("new-pr")], [pr("/r", "other")], ok("/r"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ taskPath: "/r" }));
  });
  it("routes by repository, not by branch alone", () => {
    const { sink, record } = make([
      group("/a", [task("/a", "/a", "main", true), task("/a", "/a-wt", "feat", false)]),
      group("/b", [task("/b", "/b", "main", true), task("/b", "/b-wt", "feat", false)]),
    ]);
    sink([], [], ok("/a", "/b"));
    sink([ev("new-pr")], [pr("/b", "feat")], ok("/a", "/b"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ repoPath: "/b", taskPath: "/b-wt" }));
  });
  it("a closed PR uses the previous tick", () => {
    const { sink, record } = make(G);
    sink([], [pr("/r", "feat")], ok("/r"));
    sink([ev("closed")], [], ok("/r"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "pr-closed", taskPath: "/r-wt" }));
  });
  it("skips an unknown repository", () => {
    const { sink, record, echo } = make(G);
    sink([], [], ok("/zzz"));
    sink([ev("new-pr")], [pr("/zzz", "feat")], ok("/zzz"));
    expect(record).not.toHaveBeenCalled();
    expect(echo).not.toHaveBeenCalled();
  });
  it("records then echoes once with today's title and body", () => {
    const { sink, echo, calls } = make(G);
    const e = ev("new-comment");
    sink([e], [pr("/r", "feat")], ok("/r"));
    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo).toHaveBeenCalledWith("repo", notifyBody(e));
    expect(calls).toEqual(["record", "echo"]);
  });

  it("opening a repository makes no entries; a PR opened after does", () => {
    const { sink, record, echo } = make(G);
    // The first tick that sees /r: every open PR is "new" to the diff.
    sink([ev("new-pr", { prUrl: "u1" }), ev("new-pr", { prUrl: "u2" })], [pr("/r", "feat", "u1"), pr("/r", "main", "u2")], ok("/r"));
    expect(record).not.toHaveBeenCalled();
    expect(echo).not.toHaveBeenCalled();
    sink([ev("new-pr", { prUrl: "u3" })], [pr("/r", "feat", "u1"), pr("/r", "main", "u2"), pr("/r", "x", "u3")], ok("/r"));
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "pr-new", taskPath: "/r" }));
    expect(echo).toHaveBeenCalledTimes(1);
  });
  it("a repository added beside a polled one: only its PRs are dropped on its first tick", () => {
    const G2 = [...G, group("/b", [task("/b", "/b", "main", true)])];
    const { sink, record } = make(G2);
    sink([], [pr("/r", "feat", "u1")], ok("/r"));
    sink(
      [ev("new-pr", { prUrl: "b1" }), ev("new-pr", { prUrl: "u2" })],
      [pr("/r", "feat", "u1"), pr("/r", "main", "u2"), pr("/b", "main", "b1")],
      ok("/r", "/b"),
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ repoPath: "/r" }));
  });
  it("a failed fetch makes no closed entries, and the recovery tick no new-pr entries", () => {
    const { sink, record, echo } = make(G);
    sink([], [pr("/r", "feat", "u1")], ok("/r"));
    // listPRs failed: the repository returns no PR, the diff calls its PRs closed.
    sink([ev("closed", { prUrl: "u1" })], [], failed("/r"));
    // Back: the diff calls them new.
    sink([ev("new-pr", { prUrl: "u1" })], [pr("/r", "feat", "u1")], ok("/r"));
    expect(record).not.toHaveBeenCalled();
    expect(echo).not.toHaveBeenCalled();
    // And a real close afterwards is recorded.
    sink([ev("closed", { prUrl: "u1" })], [], ok("/r"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "pr-closed" }));
  });
  it("a PR whose repository was not polled this tick (forge disconnected) is not closed", () => {
    const { sink, record } = make(G);
    sink([], [pr("/r", "feat", "u1")], ok("/r"));
    sink([ev("closed", { prUrl: "u1" })], [], []);
    expect(record).not.toHaveBeenCalled();
  });
  it("a failed repository does not hold back another one's events", () => {
    const G2 = [...G, group("/b", [task("/b", "/b", "main", true)])];
    const { sink, record } = make(G2);
    sink([], [pr("/r", "feat", "u1"), pr("/b", "main", "b1")], ok("/r", "/b"));
    sink(
      [ev("closed", { prUrl: "b1" }), ev("new-comment", { prUrl: "u1" })],
      [pr("/r", "feat", "u1")],
      [...ok("/r"), ...failed("/b")],
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "pr-comment", repoPath: "/r" }));
  });

  const polled = (coverage: string, ok = true) => [{ repoPath: "/r", ok, coverage }];
  const firstSeen = ev("review-requested", { detail: "me" });
  const tick = (sink: ReturnType<typeof make>["sink"], coverage: string, fetched = true) =>
    sink([{ ...firstSeen, firstSeen: true }], [pr("/r", "feat")], polled(coverage, fetched));

  it("coverage change drops firstSeen", () => {
    const { sink, record } = make(G);
    sink([], [], polled("poll+search"));
    tick(sink, "poll+search+authored");
    expect(record).not.toHaveBeenCalled();
    tick(sink, "poll+search+authored");
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "review-requested", taskPath: "/r-wt" }));
  });
  it("recovered targeted read is silent", () => {
    const { sink, record } = make(G);
    sink([], [], polled("poll+search"));
    sink([], [], polled("poll+search", false));
    tick(sink, "poll+search");
    expect(record).not.toHaveBeenCalled();
    // The same with a failed targeted read: the poll's rows still count, under another coverage.
    sink([], [], polled("poll"));
    tick(sink, "poll+search");
    expect(record).not.toHaveBeenCalled();
  });
  it("a non-firstSeen review-requested is recorded", () => {
    const { sink, record } = make(G);
    sink([], [], polled("poll+search"));
    sink([firstSeen], [pr("/r", "feat")], polled("poll+search"));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: "review-requested" }));
  });
});
