import { beforeEach, describe, expect, it } from "vitest";
import { createPrDiff, type WorkspacePr } from "../prDiff";
import { mergePrReads } from "../prReads";
import { _resetLaunchpadSnapshot, diffLaunchpad, type LaunchpadEvent } from "../../composables/useLaunchpadNotifications";
import { notifyEventAllowed } from "../../composables/usePrActivityNotifications";
import type { MyPrsRepo } from "../../utils/backend-my-prs";
import type { PullRequest } from "../../utils/backend-pr";

const pr = (number: number, over: Partial<WorkspacePr> = {}): WorkspacePr =>
  ({
    number,
    title: `PR ${number}`,
    state: "OPEN",
    author: "alice",
    url: `u${number}`,
    repoPath: "/r",
    repoName: "repo",
    checksRollup: "",
    reviewDecision: "",
    reviewRequested: [],
    commentCount: 0,
    reviewKnown: false,
    onlyTargeted: false,
    source: "poll",
    ...over,
  }) as WorkspacePr;

/** The diff as the store calls it, logged in as `me`. */
function createDiff(me = "me") {
  const diff = createPrDiff();
  return (prs: WorkspacePr[]) => diff(prs, me);
}

/** A diff already seeded with `seed`. */
function seeded(...seed: WorkspacePr[]) {
  const diff = createDiff();
  expect(diff(seed)).toEqual([]);
  return diff;
}

describe("createPrDiff", () => {
  beforeEach(() => _resetLaunchpadSnapshot());

  it("matches diffLaunchpad with the flags constant, but for a new PR that already asks for your review", () => {
    const ticks: WorkspacePr[][] = [
      [pr(1, { checksRollup: "PENDING" }), pr(2)],
      // a new PR, and a reviewer and a verdict on #2
      [pr(1, { checksRollup: "PENDING" }), pr(2, { reviewRequested: ["bob"], reviewDecision: "APPROVED" }), pr(3)],
      // a CI flip
      [pr(1, { checksRollup: "FAILURE" }), pr(2, { reviewRequested: ["bob"], reviewDecision: "APPROVED" }), pr(3)],
      // a closed PR and a new comment
      [pr(1, { checksRollup: "FAILURE" }), pr(3, { commentCount: 2 })],
    ];
    const diff = createDiff();
    const kinds: string[] = [];
    for (const tick of ticks) {
      const events = diff(tick);
      expect(events).toEqual(diffLaunchpad(tick));
      kinds.push(...events.map((e) => e.kind));
    }
    expect(kinds).toEqual(["review-requested", "review-decided", "new-pr", "ci-flip", "new-comment", "closed"]);

    // The one intended difference: the classic interface calls it new, here it is your review request.
    const asked = [...ticks[ticks.length - 1], pr(4, { reviewKnown: true, reviewRequested: ["me"] })];
    expect(diffLaunchpad(asked)).toEqual([expect.objectContaining({ kind: "new-pr", prNumber: 4 })]);
    expect(diff(asked)).toEqual([expect.objectContaining({ kind: "review-requested", prNumber: 4, firstSeen: true })]);
  });

  it("light to known does not emit", () => {
    const diff = seeded(pr(5));
    expect(diff([pr(5, { reviewKnown: true, reviewRequested: ["me"], reviewDecision: "CHANGES_REQUESTED" })])).toEqual([]);
  });

  it("known to known emits", () => {
    const diff = seeded(pr(5));
    const known = { reviewKnown: true, reviewRequested: ["me"], reviewDecision: "CHANGES_REQUESTED" };
    diff([pr(5, known)]);
    expect(diff([pr(5, { ...known, reviewRequested: ["me", "ann"] })])).toEqual([
      expect.objectContaining({ kind: "review-requested", detail: "ann", prNumber: 5 }),
    ]);
  });

  it("first seen targeted with a request emits review-requested once", () => {
    const diff = seeded(pr(1));
    const hit = pr(812, { onlyTargeted: true, reviewKnown: true, reviewRequested: ["me"] });
    const events = diff([pr(1), hit]);
    expect(events).toEqual([expect.objectContaining({ kind: "review-requested", firstSeen: true, prNumber: 812 })]);
    expect(diff([pr(1), hit])).toEqual([]);
  });

  it("a PR opened with your review already asked passes the \"reviews\" level, once, and not on the first read", () => {
    const allowed = (events: LaunchpadEvent[]) =>
      events.filter((e) => notifyEventAllowed(e, { notificationLevel: "reviews", notificationsByPeople: false })).map((e) => e.kind);
    const polled = pr(9, { reviewKnown: true, reviewRequested: ["me"] });
    expect(allowed(createDiff()([pr(1), polled]))).toEqual([]);
    const diff = seeded(pr(1));
    expect(allowed(diff([pr(1), polled]))).toEqual(["review-requested"]);
    expect(diff([pr(1), polled])).toEqual([]);
  });

  it("first seen in the poll: somebody else's request, one no read covers or no login is a new PR", () => {
    const kinds = (me: string, over: Partial<WorkspacePr>) => {
      const diff = createDiff(me);
      diff([pr(1)]);
      return diff([pr(1), pr(9, over)]).map((e) => e.kind);
    };
    expect(kinds("me", { reviewKnown: true, reviewRequested: ["ann"] })).toEqual(["new-pr"]);
    expect(kinds("me", { reviewKnown: false, reviewRequested: ["me"] })).toEqual(["new-pr"]);
    expect(kinds("", { reviewKnown: true, reviewRequested: [""] })).toEqual(["new-pr"]);
  });

  it("first seen targeted without a request is silent", () => {
    const diff = seeded(pr(1));
    expect(diff([pr(1), pr(812, { onlyTargeted: true })])).toEqual([]);
  });

  it("first seen targeted: assigned to you with other reviewers is silent", () => {
    const diff = seeded(pr(1));
    const assigned = pr(812, { onlyTargeted: true, reviewKnown: true, assignees: ["me"], reviewRequested: ["ann"] });
    expect(diff([pr(1), assigned])).toEqual([]);
  });

  it("first seen targeted with no login is silent", () => {
    const diff = createDiff("");
    diff([pr(1)]);
    expect(diff([pr(1), pr(812, { onlyTargeted: true, reviewRequested: ["ann", ""] })])).toEqual([]);
  });

  it("a light row that becomes a full one is not a CI flip or a comment", () => {
    const diff = seeded(pr(7, { source: "light", onlyTargeted: true, reviewKnown: true }));
    const full = pr(7, { source: "heavy", reviewKnown: true, checksRollup: "FAILURE", commentCount: 3 });
    expect(diff([full])).toEqual([]);
  });

  it("a poll row replaced by an authored row is not a CI flip or a comment", () => {
    const diff = seeded(pr(7));
    expect(diff([pr(7, { source: "heavy", reviewKnown: true, checksRollup: "FAILURE", commentCount: 3 })])).toEqual([]);
  });

  it("a flip and a comment between two reads of the same coverage still emit", () => {
    const row = { source: "heavy" as const, reviewKnown: true, checksRollup: "PENDING" };
    const diff = seeded(pr(7, row));
    const events = diff([pr(7, { ...row, checksRollup: "FAILURE", commentCount: 1 })]);
    expect(events.map((e) => e.kind)).toEqual(["ci-flip", "new-comment"]);
  });

  it("a CI flip on a poll row still emits when the targeted read fails", () => {
    const diff = seeded(pr(7, { reviewKnown: true, checksRollup: "PENDING" }));
    expect(diff([pr(7, { checksRollup: "FAILURE" })])).toEqual([expect.objectContaining({ kind: "ci-flip" })]);
  });

  it("a second tab of a listed PR emits nothing", () => {
    const hit = { onlyTargeted: true, reviewKnown: true, reviewRequested: ["me"] };
    const diff = seeded(pr(1), pr(812, hit));
    const second = { repoPath: "/r2" };
    expect(diff([pr(1), pr(812, hit), pr(1, second), pr(812, { ...hit, ...second })])).toEqual([]);
  });

  it("a targeted-only PR that disappears is not closed", () => {
    const diff = seeded(pr(1, { onlyTargeted: true }), pr(2));
    expect(diff([pr(2)])).toEqual([]);
    expect(diff([])).toEqual([expect.objectContaining({ kind: "closed", prNumber: 2 })]);
  });

  it("me becomes known is silent", () => {
    const diff = seeded(pr(5));
    expect(diff([pr(5, { reviewKnown: true, reviewRequested: ["me"] })])).toEqual([]);
  });

  it("one repository in two tabs: one event, and closing a tab closes nothing", () => {
    const tabs = (over: Partial<WorkspacePr> = {}) => [pr(1, over), pr(1, { ...over, repoPath: "/r2" })];
    const diff = seeded(...tabs());
    expect(diff(tabs({ commentCount: 1 }))).toEqual([expect.objectContaining({ kind: "new-comment" })]);
    expect(diff([pr(1, { commentCount: 1 })])).toEqual([]);
  });
});

describe("createPrDiff over the merged reads: a row that changes source", () => {
  const row = (over: Partial<PullRequest> = {}): PullRequest =>
    ({
      number: 7, title: "PR 7", author: "alice", url: "u7", branch: "b7", assignees: [],
      reviewRequested: [], reviewDecision: "", checksRollup: "", commentCount: 0, ...over,
    }) as PullRequest;
  // A light search hit, and the same PR as the heavy list of a task repository gives it.
  const light = row({ branch: "" });
  const approved = { reviewDecision: "APPROVED", checksRollup: "SUCCESS" };

  /** One tick of the store: merge the two reads, then diff. */
  function store() {
    const diff = createPrDiff();
    return (
      poll: PullRequest[] | null,
      mine: Partial<MyPrsRepo> = {},
      taskRepos: string[] = [],
    ) => {
      const merged = mergePrReads(
        [{ repoPath: "/r", repoName: "r", forge: "github", prs: poll ?? [], error: poll ? null : "boom" }],
        [{ repoPath: "/r", authored: [], reviewRequested: [], assigned: [], detailed: false, error: null, ...mine }],
        "me",
        new Set(taskRepos),
      );
      return diff(merged.prs, "me");
    };
  }

  it("a light hit that enters the poll", () => {
    const tick = store();
    tick([], { reviewRequested: [light] });
    const polled = row({ ...approved, reviewRequested: ["ann"] });
    expect(tick([polled], { reviewRequested: [light] })).toEqual([]);
  });

  it("assigned to you an already approved PR of the poll, in a task repository", () => {
    const tick = store();
    tick([row(approved)], {}, ["/r"]);
    const heavy = row({ ...approved, assignees: ["me"], reviewRequested: ["ann"], commentCount: 2 });
    expect(tick([row(approved)], { assigned: [heavy], detailed: true }, ["/r"])).toEqual([]);
  });

  it("the repository gains its first task", () => {
    const tick = store();
    tick([row(approved)], { assigned: [light] });
    const heavy = row({ ...approved, assignees: ["me"], reviewRequested: ["ann"] });
    expect(tick([row(approved)], { assigned: [heavy], detailed: true }, ["/r"])).toEqual([]);
  });

  it("the poll fails one tick while the targeted read answers, then recovers", () => {
    const tick = store();
    const polled = row({ ...approved, reviewRequested: ["ann"] });
    const mine = { reviewRequested: [light] };
    tick([polled], mine);
    expect(tick(null, mine)).toEqual([]);
    expect(tick([polled], mine)).toEqual([]);
  });

  it("you asked to review while the row goes from poll to heavy: one event, naming only you", () => {
    const tick = store();
    tick([row(approved)], {}, ["/r"]);
    const heavy = row({ ...approved, reviewRequested: ["ann", "me"] });
    expect(tick([row(approved)], { reviewRequested: [heavy], detailed: true }, ["/r"])).toEqual([
      expect.objectContaining({ kind: "review-requested", detail: "me" }),
    ]);
  });
});
