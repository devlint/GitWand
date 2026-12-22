import { beforeEach, describe, expect, it } from "vitest";
import { createPrDiff, type WorkspacePr } from "../prDiff";
import { _resetLaunchpadSnapshot, diffLaunchpad } from "../../composables/useLaunchpadNotifications";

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
    ...over,
  }) as WorkspacePr;

/** A diff already seeded with `seed`. */
function seeded(...seed: WorkspacePr[]) {
  const diff = createPrDiff();
  expect(diff(seed)).toEqual([]);
  return diff;
}

describe("createPrDiff", () => {
  beforeEach(() => _resetLaunchpadSnapshot());

  it("matches diffLaunchpad with the flags constant", () => {
    const ticks: WorkspacePr[][] = [
      [pr(1, { checksRollup: "PENDING" }), pr(2)],
      // a new PR, and a reviewer and a verdict on #2
      [pr(1, { checksRollup: "PENDING" }), pr(2, { reviewRequested: ["bob"], reviewDecision: "APPROVED" }), pr(3)],
      // a CI flip
      [pr(1, { checksRollup: "FAILURE" }), pr(2, { reviewRequested: ["bob"], reviewDecision: "APPROVED" }), pr(3)],
      // a closed PR and a new comment
      [pr(1, { checksRollup: "FAILURE" }), pr(3, { commentCount: 2 })],
    ];
    const diff = createPrDiff();
    const kinds: string[] = [];
    for (const tick of ticks) {
      const events = diff(tick);
      expect(events).toEqual(diffLaunchpad(tick));
      kinds.push(...events.map((e) => e.kind));
    }
    expect(kinds).toEqual(["review-requested", "review-decided", "new-pr", "ci-flip", "new-comment", "closed"]);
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

  it("first seen targeted without a request is silent", () => {
    const diff = seeded(pr(1));
    expect(diff([pr(1), pr(812, { onlyTargeted: true })])).toEqual([]);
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
