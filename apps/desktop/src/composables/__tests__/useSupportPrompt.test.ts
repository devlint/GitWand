import { describe, it, expect, beforeEach } from "vitest";
import {
  shouldOfferSupport,
  afterLater,
  usedSince,
  useSupportPrompt,
  __resetSupportPromptForTests,
  MIN_DAYS,
  MIN_RESOLVED,
  SNOOZE_DAYS,
  type SupportPromptState,
  type SupportInputs,
} from "../useSupportPrompt";
import { useTierStats, __resetTierStatsForTests } from "../useTierStats";
import type { MergeStats } from "@gitwand/core";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();

function state(over: Partial<SupportPromptState> = {}): SupportPromptState {
  return { firstSeenAt: daysAgo(MIN_DAYS), snoozedUntil: null, laters: 0, done: false, ...over };
}
function input(over: Partial<SupportInputs> = {}): SupportInputs {
  return { resolved: MIN_RESOLVED, statsSince: null, enabled: true, now: NOW, ...over };
}

describe("shouldOfferSupport", () => {
  it("offers once both thresholds are met", () => {
    expect(shouldOfferSupport(state(), input())).toBe(true);
  });

  it("waits for MIN_DAYS of use", () => {
    expect(shouldOfferSupport(state({ firstSeenAt: daysAgo(MIN_DAYS - 1) }), input())).toBe(false);
  });

  it("counts use from the first counted conflict when it is earlier than the first launch", () => {
    // Someone who used GitWand before the feature: first launch recorded today.
    const s = state({ firstSeenAt: NOW.toISOString() });
    expect(shouldOfferSupport(s, input())).toBe(false);
    expect(shouldOfferSupport(s, input({ statsSince: daysAgo(30) }))).toBe(true);
  });

  it("waits for MIN_RESOLVED conflicts resolved by the engine", () => {
    expect(shouldOfferSupport(state(), input({ resolved: MIN_RESOLVED - 1 }))).toBe(false);
  });

  it("never offers with no evidence of use", () => {
    expect(shouldOfferSupport(state({ firstSeenAt: null }), input())).toBe(false);
  });

  it("respects the setting", () => {
    expect(shouldOfferSupport(state(), input({ enabled: false }))).toBe(false);
  });

  it("never offers once done", () => {
    expect(shouldOfferSupport(state({ done: true }), input())).toBe(false);
  });

  it("honours the snooze, then offers again", () => {
    const s = state({ snoozedUntil: new Date(NOW.getTime() + DAY).toISOString() });
    expect(shouldOfferSupport(s, input())).toBe(false);
    expect(shouldOfferSupport(s, input({ now: new Date(NOW.getTime() + 2 * DAY) }))).toBe(true);
  });

  it("ignores an unparsable date instead of throwing", () => {
    expect(shouldOfferSupport(state({ firstSeenAt: "garbage" }), input())).toBe(false);
    expect(usedSince(state({ firstSeenAt: "garbage" }), daysAgo(20))).toBe(Date.parse(daysAgo(20)));
  });
});

describe("afterLater", () => {
  it("snoozes SNOOZE_DAYS the first time", () => {
    const s = afterLater(state(), NOW);
    expect(s.laters).toBe(1);
    expect(s.done).toBe(false);
    expect(Date.parse(s.snoozedUntil!)).toBe(NOW.getTime() + SNOOZE_DAYS * DAY);
  });

  it("ends the invitation the second time", () => {
    const s = afterLater(afterLater(state(), NOW), NOW);
    expect(s.laters).toBe(2);
    expect(s.done).toBe(true);
    const later = new Date(NOW.getTime() + 365 * DAY);
    expect(shouldOfferSupport(s, input({ now: later }))).toBe(false);
  });
});

function stats(byType: Partial<Record<string, number>>): MergeStats {
  const total = Object.values(byType).reduce((a: number, b) => a + (b ?? 0), 0);
  return { totalConflicts: total, autoResolved: 0, remaining: total, byType: byType as MergeStats["byType"] };
}

describe("useSupportPrompt (persisted)", () => {
  beforeEach(() => {
    localStorage.clear();
    __resetTierStatsForTests();
    __resetSupportPromptForTests();
  });

  it("counts only conflicts resolved without the model", () => {
    useTierStats().recordFile("/r", "a.ts", stats({ same_change: 4, non_overlapping: 3, complex: 5, llm_proposed: 2 }));
    expect(useSupportPrompt().resolvedCount.value).toBe(7);
  });

  it("shows after a merge when due, and a 'later' survives a restart", () => {
    const sp = useSupportPrompt();
    sp.recordFirstSeen(new Date(NOW.getTime() - 20 * DAY));
    useTierStats().recordFile("/r", "a.ts", stats({ same_change: 12 }));

    expect(sp.offerAfterMerge(NOW)).toBe(true);

    sp.later(NOW);
    expect(sp.offerAfterMerge(NOW)).toBe(false);

    __resetSupportPromptForTests();
    expect(sp.offerAfterMerge(new Date(NOW.getTime() + DAY))).toBe(false);
  });

  it("does not show before the thresholds", () => {
    const sp = useSupportPrompt();
    sp.recordFirstSeen(NOW);
    useTierStats().recordFile("/r", "a.ts", stats({ same_change: 3 }));
    expect(sp.offerAfterMerge(NOW)).toBe(false);
  });

  it("recordFirstSeen keeps the first date", () => {
    const sp = useSupportPrompt();
    sp.recordFirstSeen(new Date(NOW.getTime() - 20 * DAY));
    sp.recordFirstSeen(NOW);
    useTierStats().recordFile("/r", "a.ts", stats({ same_change: 12 }));
    expect(sp.offerAfterMerge(NOW)).toBe(true);
  });

  it("following a support link ends it", () => {
    const sp = useSupportPrompt();
    sp.recordFirstSeen(new Date(NOW.getTime() - 20 * DAY));
    useTierStats().recordFile("/r", "a.ts", stats({ same_change: 12 }));
    sp.openSupport("github");
    __resetSupportPromptForTests();
    expect(sp.offerAfterMerge(NOW)).toBe(false);
  });
});
