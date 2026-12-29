import { describe, expect, it } from "vitest";
import type { FeedEntry } from "../activityFeed";
import { HOME_SINCE_MAX, homeModel, prsOfTask, taskPrCase, type HomeInput } from "../homeItems";
import type { WorkspacePr } from "../prDiff";
import { summarizeSessions, type SessionSummary } from "../taskSummary";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import type { TaskMeeting } from "../taskMeeting";
import type { TaskStat } from "../taskStats";
import type { PendingRequest } from "../usePermissionRequests";
import type { Task, TaskGroup } from "../useTasks";

const ME = "me";
const MAIN = "/r1";
const X = "/r1-x";
const Y = "/r1-y";
const Z = "/r1-z";
const AT = (ms: number) => new Date(ms).toISOString();

function task(path: string, branch: string, over: Partial<Task> = {}): Task {
  return { repoPath: MAIN, path, branch, head: "abc1234def", isMain: path === MAIN, isLocked: false, error: null, id: null, name: null, owned: false, dismissedPr: null, ...over };
}

function group(tasks: Task[], over: Partial<TaskGroup> = {}): TaskGroup {
  return { repoPath: MAIN, name: "r1", tasks, archived: [], defaultBranch: "main", registryError: null, showsArchive: true, commonDir: null, ...over };
}

const baseTasks = () => [task(MAIN, "main"), task(X, "task/fix"), task(Y, "feature/colleague")];

function pr(over: Partial<WorkspacePr> = {}): WorkspacePr {
  const number = over.number ?? 12;
  return {
    number, title: `PR ${number}`, state: "OPEN", author: ME, branch: "task/fix", base: "main", draft: false,
    createdAt: AT(1), updatedAt: AT(500), url: `https://github.com/o/r1/pull/${number}`, additions: 1, deletions: 0,
    labels: [], assignees: [], reviewRequested: [], reviewDecision: "", mergeStateStatus: "CLEAN", checksRollup: "",
    commentCount: 0, autoMerge: { available: false, armed: false, reason: "" }, repoName: "r1", repoPath: MAIN,
    forge: "github", source: "heavy", reviewKnown: true, onlyTargeted: false, ...over,
  };
}

/** A search hit with no task: no branch, no heavy fields. */
const hit = (over: Partial<WorkspacePr>) =>
  pr({ author: "bob", branch: "", mergeStateStatus: "", source: "light", onlyTargeted: true, ...over });

function summary(status: SessionSummary["status"], since = 100, over: Partial<SessionSummary> = {}): SessionSummary {
  return { live: 1, unread: false, agents: ["claude"], status, since, tabId: 1, ...over };
}

function request(scope: string, receivedAt: number, requestId = `req-${receivedAt}`): PendingRequest {
  return { requestId, sessionId: 1, toolName: "Bash", summary: { kind: "command", text: "ls", detail: "", lineCount: 1, truncated: false } as PendingRequest["summary"], receivedAt, scope, tabId: 1 };
}

const stat = (over: Partial<TaskStat> = {}): TaskStat => ({ additions: 1, deletions: 1, files: 3, truncated: false, target: null, conflicts: 0, uncommitted: 0, ...over });

const entry = (id: string, at: number, taskPath = X, read = false): FeedEntry => ({ id, at, kind: "ci-failed", repoPath: MAIN, taskPath, title: id, body: "", read });

function input(over: Partial<HomeInput> = {}): HomeInput {
  return { groups: [group(baseTasks())], summaries: {}, tabs: {}, requests: [], prs: [], prRead: "ready", prRepos: [], me: ME, feed: [], stats: new Map(), ...over };
}

const paths = (m: ReturnType<typeof homeModel>) => m.forYou.map((g) => g.taskPath);
const kinds = (m: ReturnType<typeof homeModel>, path: string) => m.forYou.find((g) => g.taskPath === path)?.items.map((i) => i.kind);

describe("homeModel: For you", () => {
  it("every item kind", () => {
    const m = homeModel(input({
      requests: [request(X, 100)],
      summaries: { [Y]: summary("blocked", 200) },
      stats: new Map([[MAIN, stat({ conflicts: 2 })]]),
      prs: [pr({ checksRollup: "FAILURE" })],
    }));
    expect(paths(m).sort()).toEqual([MAIN, X, Y].sort());
    expect(m.forYou.find((g) => g.taskPath === Y)!.items).toMatchObject([{ kind: "agent", status: "blocked", tabId: 1, at: 200, key: `agent:${Y}` }]);
    expect(m.forYou.find((g) => g.taskPath === X)!.items).toMatchObject([
      { kind: "permission", key: "perm:req-100", at: 100 },
      { kind: "pr", case: "ci", key: `pr:${MAIN}:12`, at: 500 },
    ]);
    expect(m.forYou.find((g) => g.taskPath === MAIN)).toMatchObject({ title: "main", repoName: "r1", repoPath: MAIN, items: [{ kind: "conflicts", count: 2, at: null, key: `conflicts:${MAIN}` }] });
  });

  it("urgent first, oldest first", () => {
    const m = homeModel(input({
      groups: [group([...baseTasks(), task(Z, "task/z")])],
      requests: [request(X, 100)],
      summaries: { [Y]: summary("blocked", 50) },
      prs: [pr({ branch: "task/z", checksRollup: "FAILURE", updatedAt: AT(900) })],
    }));
    expect(paths(m)).toEqual([Y, X, Z]);
  });

  it("rest newest first, conflicts last", () => {
    const m = homeModel(input({
      summaries: { [Y]: summary("yourTurn", 300) },
      prs: [pr({ checksRollup: "FAILURE", updatedAt: AT(500) })],
      stats: new Map([[MAIN, stat({ conflicts: 1 })]]),
    }));
    expect(paths(m)).toEqual([X, Y, MAIN]);
  });

  describe("what a task will run into against its target", () => {
    const meeting = (toDecide: number): TaskMeeting => ({ ref: "origin/main", meeting: { kind: "conflicts", files: [], toDecide, autoScores: [] } });
    const kindsWith = (over: Partial<HomeInput>) => kinds(homeModel(input({ meetings: new Map([[X, meeting(2)]]), ...over })), X);

    it("is an item, after the conflicts already there, and counts in the badge", () => {
      const m = homeModel(input({ meetings: new Map([[X, meeting(2)], [Y, meeting(0)]]), stats: new Map([[MAIN, stat({ conflicts: 1 })]]) }));
      expect(paths(m)).toEqual([MAIN, X]);
      expect(m.forYou[1].items).toMatchObject([{ kind: "meeting", count: 2, ref: "origin/main", key: `meeting:${X}` }]);
      expect(m.count).toBe(2);
    });

    it("replaces the PR that only says it conflicts, not one that says more", () => {
      expect(kindsWith({ prs: [pr({ mergeStateStatus: "DIRTY" })] })).toEqual(["meeting"]);
      expect(kindsWith({ prs: [pr({ checksRollup: "FAILURE" })] })).toEqual(["pr", "meeting"]);
      expect(kindsWith({ prs: [pr({ mergeStateStatus: "DIRTY" })], meetings: new Map() })).toEqual(["pr"]);
    });

    it("gives way to the conflicts of a merge under way", () => {
      expect(kindsWith({ stats: new Map([[X, stat({ conflicts: 1 })]]) })).toEqual(["conflicts"]);
    });
  });

  it("agent line before cards in a group", () => {
    const m = homeModel(input({ requests: [request(X, 10)], summaries: { [X]: summary("yourTurn", 5) } }));
    expect(kinds(m, X)).toEqual(["agent", "permission"]);
  });

  it("one agent line per task, with the summary's status", () => {
    const m = homeModel(input({ summaries: { [X]: summary("blocked", 100, { live: 2, agents: ["claude", "codex"] }) } }));
    expect(m.forYou[0].items).toMatchObject([{ kind: "agent", status: "blocked" }]);
  });

  describe("an agent that waits on a permission card", () => {
    const tab = (id: number, status: TerminalTab["status"], statusSince = 100) =>
      ({ id, status, statusSince, alive: true, hasUnread: false, type: "claude", agentSeen: "claude" }) as TerminalTab;
    const ask = (tabId: number | null, at = 100) => ({ ...request(X, at), tabId });
    const waiting = (tabs: TerminalTab[], requests: PendingRequest[]) =>
      homeModel(input({ requests, summaries: { [X]: summarizeSessions(tabs) }, tabs: { [X]: tabs } }));
    const lines = (m: ReturnType<typeof homeModel>) => m.forYou.flatMap((g) => g.items).map((i) => (i.kind === "agent" ? [i.tabId, i.status] : i.kind));

    it("shows once, as its card, and counts once", () => {
      const m = waiting([tab(1, "blocked")], [ask(1)]);
      expect(lines(m)).toEqual(["permission"]);
      expect(m.count).toBe(1);
      expect(m.running).toEqual([]);
      expect(m.quiet.map((q) => q.taskPath)).not.toContain(X);
    });

    it("keeps its line when it waits for something else, or its request is in no tab", () => {
      expect(lines(waiting([tab(1, "blocked")], []))).toEqual([[1, "blocked"]]);
      expect(lines(waiting([tab(1, "blocked")], [ask(null)]))).toEqual([[1, "blocked"], "permission"]);
    });

    it("does not hide another tab of the task that waits too", () => {
      const both = [tab(1, "blocked", 50), tab(2, "blocked", 90)];
      expect(lines(waiting(both, [ask(1)]))).toEqual([[2, "blocked"], "permission"]);
      expect(lines(waiting(both, [ask(2)]))).toEqual([[1, "blocked"], "permission"]);
      expect(lines(waiting(both, [ask(1), ask(2, 101)]))).toEqual(["permission", "permission"]);
      expect(lines(waiting([tab(1, "blocked"), tab(2, "yourTurn")], [ask(1)]))).toEqual([[2, "yourTurn"], "permission"]);
      expect(lines(waiting([tab(1, "blocked"), tab(2, "working")], [ask(1)]))).toEqual(["permission"]);
    });
  });

  it("no agent item for idle, null or a summary without a tab", () => {
    const m = homeModel(input({ summaries: { [MAIN]: summary("idle"), [X]: summary(null), [Y]: summary("blocked", 1, { tabId: null }) } }));
    expect(m.forYou).toEqual([]);
  });

  it("a request of no listed task makes no item", () => {
    expect(homeModel(input({ requests: [request("/gone", 1)] })).count).toBe(0);
  });

  it("a conflict count of 0 makes no item", () => {
    expect(homeModel(input({ stats: new Map([[X, stat()]]) })).forYou).toEqual([]);
  });

  it("a PR with an empty or invalid updatedAt sorts as the oldest", () => {
    const m = homeModel(input({
      summaries: { [Y]: summary("yourTurn", 300) },
      prs: [pr({ checksRollup: "FAILURE", updatedAt: "" })],
    }));
    expect(paths(m)).toEqual([Y, X]);
    expect(m.forYou[1].items[0].at).toBe(0);
  });
});

describe("prsOfTask", () => {
  const g = group(baseTasks());
  const numbers = (prs: WorkspacePr[]) => prs.map((p) => p.number);

  it("join by branch, fork included", () => {
    expect(numbers(prsOfTask(g.tasks[1], g, [pr({ crossRepo: true, author: "bob" })]))).toEqual([12]);
  });

  it("main joins only off the default branch", () => {
    expect(prsOfTask(g.tasks[0], g, [pr({ branch: "main", crossRepo: true })])).toEqual([]);
    const hot = group([task(MAIN, "hotfix")]);
    expect(numbers(prsOfTask(hot.tasks[0], hot, [pr({ branch: "hotfix" })]))).toEqual([12]);
  });

  it("main joins no PR while the default branch is unknown", () => {
    const hot = group([task(MAIN, "hotfix")], { defaultBranch: null });
    expect(prsOfTask(hot.tasks[0], hot, [pr({ branch: "hotfix" })])).toEqual([]);
  });

  it("another repository, a light row and a detached task join nothing", () => {
    expect(prsOfTask(g.tasks[1], g, [pr({ repoPath: "/other" })])).toEqual([]);
    expect(prsOfTask(task("/r1-d", ""), g, [hit({})])).toEqual([]);
  });

  it("prefers your branch's PR over a fork's of the same name, then the newest", () => {
    const fork = pr({ number: 1, crossRepo: true, updatedAt: AT(900) });
    const old = pr({ number: 2, updatedAt: AT(100) });
    const recent = pr({ number: 3, updatedAt: AT(200) });
    expect(numbers(prsOfTask(g.tasks[1], g, [fork, old, recent]))).toEqual([3, 2]);
  });
});

describe("taskPrCase", () => {
  it("own PR cases", () => {
    expect(taskPrCase(pr({ reviewDecision: "CHANGES_REQUESTED" }), ME)).toBe("changes");
    expect(taskPrCase(pr({ mergeStateStatus: "DIRTY" }), ME)).toBe("conflicts");
    expect(taskPrCase(pr({ reviewDecision: "APPROVED" }), ME)).toBe("merge");
    expect(taskPrCase(pr({ mergeStateStatus: "BLOCKED", autoMerge: { available: true, armed: false, reason: "" } }), ME)).toBeNull();
    expect(taskPrCase(pr({ reviewDecision: "REVIEW_REQUIRED" }), ME)).toBeNull();
  });

  it("an approved draft of yours is never ready to merge", () => {
    expect(taskPrCase(pr({ draft: true, reviewDecision: "APPROVED" }), ME)).toBeNull();
    expect(taskPrCase(pr({ draft: true, reviewDecision: "APPROVED", mergeStateStatus: "DRAFT" }), ME)).toBeNull();
    expect(taskPrCase(pr({ draft: true, checksRollup: "FAILURE" }), ME)).toBe("ci");
  });

  it("a review asked of you on a task's PR wins over CI and conflicts, one item", () => {
    const theirs = pr({ author: "bob", branch: "feature/colleague", reviewRequested: [ME], checksRollup: "FAILURE", mergeStateStatus: "DIRTY" });
    const m = homeModel(input({ prs: [theirs] }));
    expect(m.forYou).toMatchObject([{ taskPath: Y, items: [{ kind: "pr", case: "review", key: `pr:${MAIN}:12`, at: 500 }] }]);
    expect(m.forYou[0].items).toHaveLength(1);
    expect(m.unowned).toEqual([]);
    expect(m.count).toBe(1);
    // Once the request is gone, the CI and conflicts rule applies again.
    expect(taskPrCase({ ...theirs, reviewRequested: [] }, ME)).toBe("conflicts");
    expect(taskPrCase({ ...theirs, reviewRequested: [], mergeStateStatus: "CLEAN" }, ME)).toBe("ci");
  });

  it("no review case on a draft, on your own PR or with me unknown", () => {
    const asked = { author: "bob", reviewRequested: [ME] };
    expect(taskPrCase(pr({ ...asked, draft: true }), ME)).toBeNull();
    expect(taskPrCase(pr({ reviewRequested: [ME] }), ME)).toBeNull();
    expect(taskPrCase(pr(asked), "")).toBeNull();
  });

  it("an own dependency bump is treated like any other PR", () => {
    expect(taskPrCase(pr({ labels: ["dependencies"], checksRollup: "FAILURE" }), ME)).toBe("ci");
    expect(taskPrCase(pr({ labels: ["dependencies"] }), ME)).toBeNull();
  });

  it("colleague PR in a task: CI without me", () => {
    const theirs = pr({ number: 812, author: "bob", branch: "feature/colleague", checksRollup: "FAILURE" });
    const m = homeModel(input({ prs: [theirs] }));
    expect(m.forYou).toMatchObject([{ taskPath: Y, items: [{ kind: "pr", case: "ci" }] }]);
    expect(taskPrCase(pr({ author: "bob", reviewDecision: "CHANGES_REQUESTED", checksRollup: "SUCCESS" }), ME)).toBeNull();
    expect(taskPrCase(pr({ author: "bob", mergeStateStatus: "DIRTY" }), ME)).toBe("conflicts");
  });

  it("me unknown (D10)", () => {
    expect(taskPrCase(pr({ checksRollup: "FAILURE" }), "")).toBe("ci");
    expect(taskPrCase(pr({ reviewDecision: "CHANGES_REQUESTED" }), "")).toBeNull();
    expect(homeModel(input({ me: "", prs: [hit({ number: 900, reviewRequested: [ME] })] })).unowned).toEqual([]);
  });
});

describe("homeModel: another forge", () => {
  // The login is GitHub's: the same name elsewhere is somebody else.
  const mr = (over: Partial<WorkspacePr>) => pr({ forge: "gitlab", ...over });

  it("a merge request with no task asks nothing of the GitHub login", () => {
    const m = homeModel(input({ prs: [
      mr({ number: 1, author: "bob", branch: "a", reviewRequested: [ME] }),
      mr({ number: 2, author: "bob", branch: "b", assignees: [ME] }),
    ] }));
    expect(m.unowned).toEqual([]);
    expect(m.count).toBe(0);
  });

  it("on a task: no review and no case of your own, conflicts and CI still", () => {
    const cases = (over: Partial<WorkspacePr>) =>
      homeModel(input({ prs: [mr(over)] })).forYou.flatMap((g) => g.items).map((i) => (i.kind === "pr" ? i.case : i.kind));
    expect(cases({ author: "bob", reviewRequested: [ME] })).toEqual([]);
    expect(cases({ reviewDecision: "APPROVED" })).toEqual([]);
    expect(cases({ reviewDecision: "CHANGES_REQUESTED" })).toEqual([]);
    expect(cases({ author: "bob", mergeStateStatus: "DIRTY" })).toEqual(["conflicts"]);
    expect(cases({ checksRollup: "FAILURE" })).toEqual(["ci"]);
  });
});

describe("homeModel: several PRs from a task's branch", () => {
  const prItems = (over: WorkspacePr[]) =>
    homeModel(input({ prs: over })).forYou.flatMap((g) => g.items).map((i) => (i.kind === "pr" ? [i.pr.number, i.case] : [i.kind]));

  it("one item per PR with a case, into two bases", () => {
    const prs = [
      pr({ number: 1, base: "main", checksRollup: "FAILURE", updatedAt: AT(200) }),
      pr({ number: 2, base: "release", mergeStateStatus: "DIRTY", updatedAt: AT(100) }),
    ];
    expect(prItems(prs)).toEqual([[1, "ci"], [2, "conflicts"]]);
  });

  it("a green newest PR does not hide a failing older one", () => {
    const prs = [
      pr({ number: 1, base: "main", checksRollup: "SUCCESS", updatedAt: AT(900) }),
      pr({ number: 2, base: "release", checksRollup: "FAILURE", updatedAt: AT(100), assignees: [ME] }),
    ];
    expect(prItems(prs)).toEqual([[2, "ci"]]);
    expect(homeModel(input({ prs })).unowned).toEqual([]);
    expect(homeModel(input({ prs })).quiet.map((q) => q.taskPath)).not.toContain(X);
  });

  it("a fork's PR counts only when the repository has none on the branch", () => {
    const fork = pr({ number: 3, author: "bob", crossRepo: true, checksRollup: "FAILURE" });
    expect(prItems([fork])).toEqual([[3, "ci"]]);
    expect(prItems([pr({ number: 1 }), fork])).toEqual([]);
  });

  it("a worktree listed twice takes its PRs from the group that holds rows", () => {
    const again = group(baseTasks().map((t) => ({ ...t, repoPath: X })), { repoPath: X, name: "r1-x" });
    const m = homeModel(input({
      groups: [group(baseTasks()), again],
      prs: [pr({ repoPath: X, checksRollup: "FAILURE", assignees: [ME] })],
      prRepos: [{ repoPath: MAIN, repoName: "r1", ok: false, error: "boom" }],
    }));
    expect(m.forYou).toMatchObject([{ taskPath: X, repoPath: MAIN, items: [{ kind: "pr", case: "ci", key: `pr:${X}:12` }] }]);
    expect(m.unowned).toEqual([]);
  });
});

describe("homeModel: pull requests with no task", () => {
  it("a review request on a PR only the search returned, newest first", () => {
    const m = homeModel(input({ prs: [
      hit({ number: 900, reviewRequested: [ME], updatedAt: AT(100) }),
      hit({ number: 901, reviewRequested: [ME], updatedAt: AT(200) }),
    ] }));
    expect(m.unowned).toMatchObject([
      { kind: "review", key: `review:${MAIN}:901`, repoName: "r1", at: 200 },
      { kind: "review", key: `review:${MAIN}:900`, at: 100 },
    ]);
  });

  it("assigned with no task is unowned", () => {
    const m = homeModel(input({ prs: [hit({ number: 7, assignees: [ME] })] }));
    expect(m.unowned).toMatchObject([{ kind: "assigned", key: `assigned:${MAIN}:7` }]);
  });

  it("assigned to its own author is unowned too", () => {
    const m = homeModel(input({ prs: [pr({ number: 7, branch: "elsewhere", assignees: [ME], checksRollup: "FAILURE" })] }));
    expect(m.unowned).toMatchObject([{ kind: "assigned" }]);
  });

  it("review wins over assigned: one item", () => {
    const m = homeModel(input({ prs: [hit({ assignees: [ME], reviewRequested: [ME] })] }));
    expect(m.unowned).toHaveLength(1);
    expect(m.unowned[0].kind).toBe("review");
  });

  it("a dependency bump with no task is not shown", () => {
    const m = homeModel(input({ prs: [
      hit({ number: 1, author: "dependabot[bot]", assignees: [ME] }),
      hit({ number: 2, labels: ["dependencies"], reviewRequested: [ME] }),
    ] }));
    expect(m.unowned).toEqual([]);
  });

  it("a bot under gh's app/ login is a dependency bump without any label", () => {
    const m = homeModel(input({ prs: [
      hit({ number: 1, author: "app/dependabot", reviewRequested: [ME] }),
      hit({ number: 2, author: "app/renovate", assignees: [ME] }),
    ] }));
    expect(m.unowned).toEqual([]);
  });

  it("a draft review request is not shown", () => {
    expect(homeModel(input({ prs: [hit({ draft: true, reviewRequested: [ME] })] })).unowned).toEqual([]);
  });

  it("snoozed is not a home concept: the input PR shows", () => {
    expect(homeModel(input({ prs: [hit({ reviewRequested: [ME] })] })).unowned).toHaveLength(1);
  });

  it("drops rows of a repository no longer open", () => {
    const m = homeModel(input({
      prs: [hit({ repoPath: "/closed", reviewRequested: [ME] })],
      prRepos: [{ repoPath: "/closed", repoName: "closed", ok: false, error: "x" }],
    }));
    expect(m.unowned).toEqual([]);
    expect(m.notices).toEqual([]);
  });

  describe("two tabs of one GitHub repository", () => {
    const other = group([task("/r2", "main", { repoPath: "/r2", isMain: true })], { repoPath: "/r2", name: "r2" });
    const second = (over: Partial<WorkspacePr>) => ({ ...hit(over), repoPath: "/r2", repoName: "r2" });

    it("an unowned PR appears once, in the first group", () => {
      const m = homeModel(input({
        groups: [group(baseTasks()), other],
        prs: [second({ reviewRequested: [ME] }), hit({ reviewRequested: [ME] })],
      }));
      expect(m.unowned).toMatchObject([{ key: `review:${MAIN}:12`, repoName: "r1" }]);
    });

    it("a PR that joins a task of one tab is owned for both", () => {
      const m = homeModel(input({
        groups: [other, group(baseTasks())],
        prs: [second({ reviewRequested: [ME] }), pr({ author: "bob", reviewRequested: [ME] })],
      }));
      expect(m.unowned).toEqual([]);
    });
  });
});

describe("homeModel: notices", () => {
  const prs = [pr({ checksRollup: "FAILURE" }), hit({ number: 900, reviewRequested: [ME] }), hit({ number: 901, assignees: [ME] })];

  it("no repository can be used: nothing is being read, and it is said", () => {
    const blocked = { ...group([]), blocked: "not-opened" as const };
    for (const prRead of ["reading", "offline"] as const) {
      expect(homeModel(input({ groups: [blocked, blocked], prRead })).notices).toEqual([{ kind: "blocked" }]);
      expect(homeModel(input({ groups: [blocked, group(baseTasks())], prRead })).notices).toEqual([{ kind: prRead }]);
      expect(homeModel(input({ groups: [], prRead })).notices).toEqual([{ kind: prRead }]);
    }
  });

  it("reading hides PR items", () => {
    const m = homeModel(input({ prRead: "reading", prs, requests: [request(X, 1)], summaries: { [Y]: summary("blocked") } }));
    expect(m.notices[0]).toEqual({ kind: "reading" });
    expect(m.unowned).toEqual([]);
    expect(m.forYou.flatMap((g) => g.items.map((i) => i.kind)).sort()).toEqual(["agent", "permission"]);
  });

  it("offline notice", () => {
    const m = homeModel(input({ prRead: "offline", prs }));
    expect(m.notices).toEqual([{ kind: "offline" }]);
    expect(m.count).toBe(0);
  });

  it("failed repository line", () => {
    const m = homeModel(input({ prRepos: [{ repoPath: MAIN, repoName: "r1", ok: false, error: "boom" }] }));
    expect(m.notices).toEqual([{ kind: "failed", repoPath: MAIN, repoName: "r1" }]);
  });
});

describe("homeModel: running, since, quiet", () => {
  it("running, longest first", () => {
    const m = homeModel(input({ summaries: { [X]: summary("working", 100), [Y]: summary("working", 50) } }));
    expect(m.running.map((r) => r.since)).toEqual([50, 100]);
    expect(m.running[0]).toMatchObject({ taskPath: Y, repoPath: MAIN, title: "feature/colleague", repoName: "r1", agents: ["claude"] });
    expect(m.quiet.map((q) => q.taskPath)).toEqual([MAIN]);
  });

  it("since: unread of listed tasks, newest first, capped", () => {
    const feed = [
      ...Array.from({ length: 25 }, (_, i) => entry(`e${i}`, i)),
      entry("gone", 1000, "/gone"),
      entry("seen", 2000, X, true),
    ];
    const m = homeModel(input({ feed }));
    expect(HOME_SINCE_MAX).toBe(20);
    expect(m.since).toHaveLength(20);
    expect(m.since[0].id).toBe("e24");
    expect(m.sinceMore).toBe(5);
    expect(m.since.some((e) => e.id === "gone" || e.id === "seen")).toBe(false);
  });

  it("since: an agent that needed an answer is not news", () => {
    const m = homeModel(input({ feed: [
      ...Array.from({ length: 21 }, (_, i) => entry(`e${i}`, i)),
      { ...entry("b", 100), kind: "blocked" as const },
      { ...entry("t", 99), kind: "your-turn" as const },
    ] }));
    expect(m.since[0].id).toBe("t");
    expect(m.since.map((e) => e.id)).not.toContain("b");
    expect(m.sinceMore).toBe(2);
  });

  it("quiet line facts", () => {
    const m = homeModel(input({
      groups: [group([task(MAIN, "main"), task(X, "task/fix"), task(Y, "feature/colleague", { error: "nope" })])],
      prs: [pr({ reviewDecision: "REVIEW_REQUIRED" })],
      stats: new Map([[X, stat()]]),
      summaries: { [MAIN]: summary("idle") },
    }));
    const q = new Map(m.quiet.map((r) => [r.taskPath, r]));
    expect(q.get(X)).toMatchObject({ pr: { number: 12, draft: false, waiting: true }, files: 3, idle: false, unreadable: false });
    expect(q.get(MAIN)).toMatchObject({ pr: null, files: null, idle: true });
    expect(q.get(Y)).toMatchObject({ unreadable: true });
  });

  it("a worktree listed in two repositories is taken once", () => {
    const again = group(baseTasks(), { repoPath: X, name: "r1-x" });
    const m = homeModel(input({ groups: [group(baseTasks()), again], summaries: { [Y]: summary("blocked") } }));
    expect(paths(m)).toEqual([Y]);
    expect(m.quiet.map((q) => q.taskPath)).toEqual([MAIN, X]);
  });

  it("count: task items plus unowned items, without notices", () => {
    const m = homeModel(input({
      requests: [request(X, 1), request(X, 2)],
      prs: [hit({ number: 900, reviewRequested: [ME] })],
      prRepos: [{ repoPath: MAIN, repoName: "r1", ok: false, error: "boom" }],
    }));
    expect(m.count).toBe(3);
  });
});
