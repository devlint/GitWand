// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { useActivityFeed, __resetActivityFeedForTests, FEED_KEY } from "../activityFeed";

const n = { kind: "blocked" as const, repoPath: "/r", taskPath: "/r/a", title: "t", body: "b" };

describe("useActivityFeed singleton", () => {
  beforeEach(() => {
    __resetActivityFeedForTests();
    window.localStorage.clear();
  });

  it("returns the same instance twice", () => {
    expect(useActivityFeed()).toBe(useActivityFeed());
  });

  it("writes to localStorage at once on pagehide", () => {
    const feed = useActivityFeed();
    feed.record(n);
    expect(window.localStorage.getItem(FEED_KEY)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    const stored = JSON.parse(window.localStorage.getItem(FEED_KEY) ?? "null");
    expect(stored.v).toBe(1);
    expect(stored.entries).toHaveLength(1);
  });

  it("a reset drops the old pagehide listener and the instance", () => {
    const first = useActivityFeed();
    __resetActivityFeedForTests();
    const second = useActivityFeed();
    expect(second).not.toBe(first);
    first.record(n);
    window.dispatchEvent(new Event("pagehide"));
    // Only the new instance's (empty) feed is written, not the first one's entry.
    expect(JSON.parse(window.localStorage.getItem(FEED_KEY) ?? "null").entries).toEqual([]);
  });
});
