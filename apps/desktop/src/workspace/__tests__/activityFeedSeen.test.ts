import { describe, expect, it } from "vitest";
import { nextTick, ref } from "vue";
import { createActivityFeed, type NewEntry } from "../activityFeed";
import { startFeedReading } from "../useFeedReading";

function setup(selected: string | null, focused: boolean) {
  const store = new Map<string, string>();
  const feed = createActivityFeed({
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    now: () => 1_000_000,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const state = {
    selected: ref<string | null>(selected),
    focused,
    mode: "session" as "session" | "files",
    /** The session id of each task's active tab. */
    activeSession: new Map<string, number | null>(),
  };
  const listeners = new Set<() => void>();
  const target = {
    addEventListener: (type: string, fn: () => void) => void (type === "focus" && listeners.add(fn)),
    removeEventListener: (type: string, fn: () => void) => void (type === "focus" && listeners.delete(fn)),
  };
  const stop = startFeedReading({
    feed,
    selectedPath: () => state.selected.value,
    hasFocus: () => state.focused,
    modeOf: () => state.mode,
    sessionVisible: (p, id) => state.activeSession.get(p) === id,
    target: target as never,
  });
  const focus = () => {
    state.focused = true;
    for (const fn of [...listeners]) fn();
  };
  return { feed, state, stop, focus, listeners };
}
const n = (taskPath: string, sessionId?: number): NewEntry => ({
  kind: "blocked", repoPath: "/r", taskPath, title: "t", body: "b",
  ...(sessionId === undefined ? {} : { sessionId }),
});
const prEntry = (taskPath: string): NewEntry => ({ kind: "ci-failed", repoPath: "/r", taskPath, title: "t", body: "b", prNumber: 7 });

describe("feed reading", () => {
  it("an entry for the selected task with the window focused is born read", () => {
    const { feed } = setup("/r/a", true);
    expect(feed.record(n("/r/a")).read).toBe(true);
  });

  it("an entry for another task stays unread", () => {
    const { feed } = setup("/r/a", true);
    expect(feed.record(n("/r/b")).read).toBe(false);
    expect(feed.unreadByTask.value.get("/r/b")).toBe(1);
  });

  it("an entry for the selected task stays unread while the window is unfocused, until focus", () => {
    const { feed, focus } = setup("/r/a", false);
    expect(feed.record(n("/r/a")).read).toBe(false);
    focus();
    expect(feed.unreadCount.value).toBe(0);
  });

  it("focus returning reads the selected task's new entries only", () => {
    const { feed, focus, state } = setup("/r/a", false);
    feed.record(n("/r/a"));
    feed.record(n("/r/b"));
    state.focused = false;
    focus();
    expect(feed.unreadByTask.value.get("/r/a")).toBeUndefined();
    expect(feed.unreadByTask.value.get("/r/b")).toBe(1);
  });

  it("an agent entry for another tab of the selected task stays unread", () => {
    const { feed, state } = setup("/r/a", true);
    state.activeSession.set("/r/a", 1);
    expect(feed.record(n("/r/a", 2)).read).toBe(false);
  });

  it("an agent entry for the active tab stays unread in Files mode", () => {
    const { feed, state } = setup("/r/a", true);
    state.activeSession.set("/r/a", 1);
    state.mode = "files";
    expect(feed.record(n("/r/a", 1)).read).toBe(false);
  });

  it("an agent entry for the active tab in Session mode is born read", () => {
    const { feed, state } = setup("/r/a", true);
    state.activeSession.set("/r/a", 1);
    expect(feed.record(n("/r/a", 1)).read).toBe(true);
  });

  it("a PR entry for the selected task is born read, in either mode", () => {
    const { feed, state } = setup("/r/a", true);
    expect(feed.record(prEntry("/r/a")).read).toBe(true);
    state.mode = "files";
    expect(feed.record(prEntry("/r/a")).read).toBe(true);
    state.focused = false;
    expect(feed.record(prEntry("/r/a")).read).toBe(false);
  });

  it("selecting a task reads all its entries, those of other tabs too", async () => {
    const { feed, state } = setup("/r/b", true);
    state.activeSession.set("/r/a", 1);
    state.selected.value = "/r/a";
    await nextTick();
    feed.record(n("/r/a", 2));
    expect(feed.unreadCount.value).toBe(1);
    state.selected.value = "/r/b";
    await nextTick();
    state.selected.value = "/r/a";
    await nextTick();
    expect(feed.unreadCount.value).toBe(0);
  });

  it("selecting a task reads its entries", async () => {
    const { feed, state } = setup(null, true);
    feed.record(n("/r/b"));
    expect(feed.unreadCount.value).toBe(1);
    state.selected.value = "/r/b";
    await nextTick();
    expect(feed.unreadCount.value).toBe(0);
  });

  it("selecting a task reads its entries even with the window unfocused", async () => {
    const { feed, state } = setup(null, false);
    feed.record(n("/r/b"));
    expect(feed.unreadCount.value).toBe(1);
    state.selected.value = "/r/b";
    await nextTick();
    expect(feed.unreadCount.value).toBe(0);
  });

  it("stop clears the seen test and removes the focus listener", () => {
    const { feed, stop, listeners } = setup("/r/a", true);
    stop();
    expect(listeners.size).toBe(0);
    expect(feed.record(n("/r/a")).read).toBe(false);
  });
});
