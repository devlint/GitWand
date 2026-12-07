// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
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

  it("a reset removes the old pagehide listener", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    useActivityFeed();
    const handler = add.mock.calls.find((c) => c[0] === "pagehide")?.[1];
    expect(handler).toBeTypeOf("function");
    __resetActivityFeedForTests();
    expect(remove).toHaveBeenCalledWith("pagehide", handler);
    add.mockRestore();
    remove.mockRestore();
  });

  it("falls back to memory when localStorage access throws", () => {
    const desc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() { throw new DOMException("blocked", "SecurityError"); },
    });
    try {
      let feed!: ReturnType<typeof useActivityFeed>;
      expect(() => { feed = useActivityFeed(); }).not.toThrow();
      expect(() => feed.record(n)).not.toThrow();
      expect(feed.entries.value).toHaveLength(1);
      expect(() => window.dispatchEvent(new Event("pagehide"))).not.toThrow();
    } finally {
      if (desc) Object.defineProperty(window, "localStorage", desc);
      else delete (window as unknown as Record<string, unknown>).localStorage;
    }
  });
});
