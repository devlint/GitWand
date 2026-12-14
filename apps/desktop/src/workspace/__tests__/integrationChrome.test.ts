import { describe, expect, it } from "vitest";
import {
  prChipTone,
  standingRows,
  step3LaterKey,
  stepStates,
  type Step1Fact,
  type StepState,
} from "../integrationChrome";
import type { PushStanding } from "../pushStanding";
import type { PrStanding } from "../usePrStanding";

const pr = (state: "open" | "draft" | "closed" | "merged"): PrStanding => ({
  kind: "pr",
  number: 7,
  url: "https://example.test/pr/7",
  base: "main",
  headOid: "abc",
  state,
  ci: null,
  merge: null,
});
const LOADING: PrStanding = { kind: "loading" };
const UNAVAILABLE: PrStanding = { kind: "unavailable" };
const NONE: PrStanding = { kind: "none", previous: null };

const AHEAD: PushStanding = { kind: "ahead", ahead: 2 };
const UP: PushStanding = { kind: "up-to-date" };

type Row = [string, Step1Fact, PushStanding | null, PrStanding, [StepState, StepState, StepState]];
const rows: Row[] = [
  ["unknown, nothing read", "unknown", null, LOADING, ["open", "open", "open"]],
  ["behind, push ahead, no PR", "behind", AHEAD, NONE, ["current", "open", "later"]],
  ["up to date, push ahead, no PR", "up-to-date", AHEAD, NONE, ["done", "current", "later"]],
  ["up to date, pushed, no PR (the form is step 2)", "up-to-date", UP, NONE, ["done", "current", "later"]],
  ["up to date, pushed, draft", "up-to-date", UP, pr("draft"), ["done", "current", "later"]],
  ["up to date, pushed, open", "up-to-date", UP, pr("open"), ["done", "done", "current"]],
  ["behind, pushed, open", "behind", UP, pr("open"), ["current", "done", "open"]],
  ["merging, push ahead, open", "merging", AHEAD, pr("open"), ["current", "open", "open"]],
  ["behind, pushed, merged", "behind", UP, pr("merged"), ["open", "done", "current"]],
  // The forge was not read: step 2 is not checked, and step 3 is a plain card (it never says why it waits).
  ["blocked, pushed, forge unreadable", "blocked", UP, UNAVAILABLE, ["open", "current", "open"]],
  ["up to date, pushed, forge unreadable", "up-to-date", UP, UNAVAILABLE, ["done", "current", "open"]],
  ["behind, push ahead, forge unreadable", "behind", AHEAD, UNAVAILABLE, ["current", "open", "open"]],
  // A merge in progress keeps step 1 current, even on a merged PR: one warm card, Finish its primary.
  ["merging, pushed, merged", "merging", UP, pr("merged"), ["current", "done", "open"]],
  ["up to date, pushed, closed", "up-to-date", UP, pr("closed"), ["done", "current", "later"]],
  ["up to date, push behind, no PR", "up-to-date", { kind: "behind", behind: 1 }, NONE, ["done", "current", "later"]],
  [
    "up to date, push diverged, open",
    "up-to-date",
    { kind: "diverged", ahead: 1, behind: 1 },
    pr("open"),
    ["done", "current", "open"],
  ],
];

describe("stepStates", () => {
  it.each(rows)("%s", (_name, step1, push, prs, expected) => {
    expect(stepStates({ step1, push, pr: prs })).toEqual(expected);
  });

  it("never has two current steps", () => {
    const facts: Step1Fact[] = ["unknown", "blocked", "merging", "behind", "up-to-date"];
    const pushes: (PushStanding | null)[] = [
      null,
      { kind: "unpublished" },
      { kind: "untracked", ahead: 1, behind: 0 },
      AHEAD,
      UP,
      { kind: "behind", behind: 1 },
      { kind: "diverged", ahead: 1, behind: 1 },
    ];
    const prs: PrStanding[] = [
      LOADING,
      UNAVAILABLE,
      NONE,
      pr("open"),
      { ...(pr("open") as Extract<PrStanding, { kind: "pr" }>), ci: { kind: "passing", passing: 1 } },
      pr("draft"),
      pr("closed"),
      pr("merged"),
    ];
    for (const step1 of facts)
      for (const push of pushes)
        for (const p of prs) {
          const s = stepStates({ step1, push, pr: p });
          expect(s.filter((x) => x === "current").length).toBeLessThanOrEqual(1);
          // A merge in progress is the step to finish, whatever the PR says.
          if (step1 === "merging") expect(s[0]).toBe("current");
          // Step 2 is never checked from a PR the mode did not read.
          if (p.kind === "unavailable" || p.kind === "loading") expect(s[1]).not.toBe("done");
        }
  });
});

describe("step3LaterKey", () => {
  it.each<[string, PrStanding, string | null]>([
    ["none", NONE, "integration.step3Later"],
    ["none with a closed previous", { kind: "none", previous: { number: 1, url: "u", state: "closed" } }, "integration.step3Later"],
    ["closed", pr("closed"), "integration.step3Later"],
    ["unavailable (step 3 is open, not later)", UNAVAILABLE, null],
    ["draft", pr("draft"), null],
    ["open", pr("open"), null],
    ["merged", pr("merged"), null],
    ["loading", LOADING, null],
  ])("%s", (_n, p, key) => {
    expect(step3LaterKey(p)).toBe(key);
  });
});

describe("prChipTone", () => {
  it.each(["open", "draft", "closed", "merged"] as const)("%s", (s) => {
    expect(prChipTone(s)).toBe(s);
  });
});

describe("standingRows", () => {
  it("is null without a standing", () => {
    expect(standingRows({ branch: "feat", ref: "origin/main", standing: null })).toBeNull();
  });
  it("is the same when nothing differs", () => {
    expect(standingRows({ branch: "feat", ref: "origin/main", standing: { ahead: 0, behind: 0 } })).toEqual({
      kind: "same",
      ref: "origin/main",
    });
  });
  it("gives two lanes with the counts unchanged", () => {
    expect(standingRows({ branch: "feat", ref: "origin/main", standing: { ahead: 3, behind: 43 } })).toEqual({
      kind: "lanes",
      task: { name: "feat", ahead: 3 },
      target: { name: "origin/main", behind: 43 },
    });
  });
});
