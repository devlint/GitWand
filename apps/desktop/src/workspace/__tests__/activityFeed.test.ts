import { inFilter } from "../activityFilter";
import { describe, it, expect, vi } from "vitest";
import {
  createActivityFeed,
  pruneEntries,
  readFeed,
  FEED_KEY,
  FEED_MAX_ENTRIES,
  FEED_MAX_AGE_MS,
  FEED_WRITE_DEBOUNCE_MS,
  type FeedEntry,
  type NewEntry,
} from "../activityFeed";

function fakeEnv(start = 1_000_000) {
  let now = start;
  const store = new Map<string, string>();
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextTimer = 1;
  const setItem = vi.fn((k: string, v: string) => void store.set(k, v));
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem };
  const deps = {
    storage,
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { deps, store, setItem, advance, tick: (ms: number) => void (now += ms) };
}

const n = (over: Partial<NewEntry> = {}): NewEntry => ({
  kind: "blocked", repoPath: "/r", taskPath: "/r/a", title: "t", body: "b", ...over,
});
const entry = (over: Partial<FeedEntry> = {}): FeedEntry => ({
  id: "x", at: 1, kind: "blocked", repoPath: "/r", taskPath: "/r/a", title: "t", body: "b", read: false, ...over,
});

describe("activity feed", () => {
  it("records newest first with a unique id and read=false", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    const a = feed.record(n({ title: "first" }));
    const b = feed.record(n({ title: "second" }));
    expect(feed.entries.value[0].title).toBe("second");
    expect(a.id).not.toBe(b.id);
    expect(feed.entries.value.every((e) => !e.read)).toBe(true);
    expect(feed.unreadCount.value).toBe(2);
  });

  it("seen task records as read", () => {
    const feed = createActivityFeed(fakeEnv().deps);
    feed.setSeen((e) => e.taskPath === "/r/a" && e.sessionId === undefined);
    expect(feed.record(n({ taskPath: "/r/a" })).read).toBe(true);
    expect(feed.record(n({ taskPath: "/r/b" })).read).toBe(false);
    expect(feed.record(n({ taskPath: "/r/a", sessionId: 3 })).read).toBe(false);
  });

  it("prunes by age then by count", () => {
    const now = 10 * FEED_MAX_AGE_MS;
    const list: FeedEntry[] = [];
    for (let i = 0; i < FEED_MAX_ENTRIES + 1; i++) list.push(entry({ id: `e${i}`, at: now - i }));
    list.push(entry({ id: "stale", at: now - FEED_MAX_AGE_MS - 1 }));
    const out = pruneEntries(list, now);
    expect(out).toHaveLength(FEED_MAX_ENTRIES);
    expect(out.some((e) => e.id === "stale")).toBe(false);
    expect(out.some((e) => e.id === `e${FEED_MAX_ENTRIES}`)).toBe(false);
    expect(out[0].id).toBe("e0");
  });

  it("writes debounced once and on flush", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    feed.record(n()); feed.record(n()); feed.record(n());
    expect(env.setItem).not.toHaveBeenCalled();
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(1);
    const [key, raw] = env.setItem.mock.calls[0];
    expect(key).toBe(FEED_KEY);
    expect(JSON.parse(raw)).toEqual({ v: 1, entries: feed.entries.value });
    feed.record(n());
    feed.flush();
    expect(env.setItem).toHaveBeenCalledTimes(2);
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(2);
  });

  it("reads back across instances", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    feed.record(n({ title: "one" })); feed.record(n({ title: "two" }));
    feed.flush();
    const again = createActivityFeed(env.deps);
    expect(again.entries.value).toEqual(feed.entries.value);
  });

  it("tolerant reader", () => {
    const now = 1000;
    const valid = entry({ at: now });
    expect(readFeed(null, now)).toEqual([]);
    expect(readFeed("{bad", now)).toEqual([]);
    expect(readFeed(JSON.stringify({ v: 2, entries: [valid] }), now)).toEqual([]);
    expect(readFeed(JSON.stringify({ v: 1, entries: [valid, { id: 1 }, null] }), now)).toEqual([valid]);
    expect(readFeed(JSON.stringify({ v: 1, entries: [{ ...valid, title: 5 }] }), now)).toEqual([]);
    expect(readFeed(JSON.stringify({ v: 1, entries: [{ ...valid, kind: "nope" }] }), now)).toEqual([]);
  });

  it("survives a throwing storage", () => {
    const env = fakeEnv();
    env.setItem.mockImplementation(() => { throw new Error("quota"); });
    const feed = createActivityFeed(env.deps);
    expect(() => feed.record(n())).not.toThrow();
    expect(() => feed.flush()).not.toThrow();
    expect(feed.entries.value).toHaveLength(1);
    const broken = createActivityFeed({
      ...env.deps,
      storage: { getItem: () => { throw new Error("denied"); }, setItem: env.setItem },
    });
    expect(broken.entries.value).toEqual([]);
  });

  it("markRead / markTaskRead / markAllRead / clear", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    const a = feed.record(n({ taskPath: "/r/a" }));
    feed.record(n({ taskPath: "/r/a" }));
    feed.record(n({ taskPath: "/r/b" }));
    feed.flush();
    env.setItem.mockClear();

    feed.markRead(a.id);
    expect(feed.unreadCount.value).toBe(2);
    expect(feed.unreadByTask.value.get("/r/a")).toBe(1);
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(1);

    feed.markTaskRead("/r/a");
    expect(feed.unreadByTask.value.get("/r/a")).toBeUndefined();
    expect(feed.unreadByTask.value.get("/r/b")).toBe(1);
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(2);

    feed.markAllRead();
    expect(feed.unreadCount.value).toBe(0);
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(3);

    feed.clear();
    expect(feed.entries.value).toEqual([]);
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).toHaveBeenCalledTimes(4);
  });

  it("markAllRead and clear leave what they are not asked to cover", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    feed.record(n({ kind: "ci-failed" }));
    feed.record(n({ kind: "blocked" }));
    const ci = inFilter("ci");
    feed.markAllRead(ci);
    expect(feed.entries.value.map((e) => [e.kind, e.read])).toEqual([["blocked", false], ["ci-failed", true]]);
    feed.clear(ci);
    expect(feed.entries.value.map((e) => e.kind)).toEqual(["blocked"]);
  });

  it("markAllRead with nothing unread schedules no write", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    feed.markAllRead();
    feed.markTaskRead("/r/a");
    feed.markRead("nope");
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).not.toHaveBeenCalled();

    // A non-empty feed that is entirely read is a no-op too.
    const rec = feed.record(n());
    feed.markAllRead();
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    env.setItem.mockClear();
    feed.markAllRead();
    feed.markRead(rec.id);
    feed.markTaskRead("/r/a");
    env.advance(FEED_WRITE_DEBOUNCE_MS);
    expect(env.setItem).not.toHaveBeenCalled();
  });

  it("record itself keeps at most 500 entries", () => {
    const env = fakeEnv();
    const feed = createActivityFeed(env.deps);
    const first = feed.record(n());
    for (let i = 0; i < FEED_MAX_ENTRIES; i++) {
      env.tick(1);
      feed.record(n());
    }
    expect(feed.entries.value).toHaveLength(FEED_MAX_ENTRIES);
    expect(feed.entries.value.some((e) => e.id === first.id)).toBe(false);
  });

  it("readFeed drops an entry whose sessionId is a string", () => {
    const bad = { ...entry({ at: 1000 }), sessionId: "7" };
    expect(readFeed(JSON.stringify({ v: 1, entries: [bad] }), 1000)).toEqual([]);
  });
});

describe("Bot entries", () => {
  const launch = { key: "fix-ci", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", headSha: "abc123" };
  const store = (e: unknown) => JSON.stringify({ v: 1, entries: [e] });

  it("a stored entry of each Bot kind survives readFeed", () => {
    const started = entry({ id: "s", at: 1000, kind: "bot-started", sessionId: 4, prNumber: 7 });
    const skipped = entry({ id: "k", at: 999, kind: "bot-skipped", prNumber: 7, launch, actionName: "Fix the CI" });
    expect(readFeed(JSON.stringify({ v: 1, entries: [started, skipped] }), 1000)).toEqual([started, skipped]);
  });

  it("an entry whose launch.prNumber is a string is dropped", () => {
    const bad = { ...entry({ at: 1000, kind: "bot-skipped" }), launch: { ...launch, prNumber: "7" } };
    expect(readFeed(store(bad), 1000)).toEqual([]);
  });

  it("an entry with a malformed launch is dropped", () => {
    const base = entry({ at: 1000, kind: "bot-skipped" });
    for (const bad of [
      null,
      "fix-ci",
      [],
      { ...launch, key: 3 },
      { ...launch, key: "" },
      { ...launch, prUrl: undefined },
      { ...launch, headSha: null },
      { ...launch, prNumber: 1.5 },
      { ...launch, prNumber: 0 },
      { key: "fix-ci" },
    ]) {
      expect(readFeed(store({ ...base, launch: bad }), 1000), JSON.stringify(bad)).toEqual([]);
    }
  });

  it("an entry whose actionName is not a non-empty string of at most 200 characters is dropped", () => {
    const base = entry({ at: 1000, kind: "bot-skipped", launch });
    expect(readFeed(store({ ...base, actionName: 5 }), 1000)).toEqual([]);
    expect(readFeed(store({ ...base, actionName: "" }), 1000)).toEqual([]);
    expect(readFeed(store({ ...base, actionName: "x".repeat(201) }), 1000)).toEqual([]);
    const ok = { ...base, actionName: "x".repeat(200) };
    expect(readFeed(store(ok), 1000)).toEqual([ok]);
  });

  it("records an entry with launch and actionName as given", () => {
    const feed = createActivityFeed(fakeEnv().deps);
    const e = feed.record(n({ kind: "bot-skipped", launch, actionName: "Fix the CI" }));
    expect(e.launch).toEqual(launch);
    expect(e.actionName).toBe("Fix the CI");
  });
});
