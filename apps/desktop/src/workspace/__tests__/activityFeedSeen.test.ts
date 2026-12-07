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
  const state = { selected: ref<string | null>(selected), focused };
  const listeners = new Set<() => void>();
  const target = {
    addEventListener: (type: string, fn: () => void) => void (type === "focus" && listeners.add(fn)),
    removeEventListener: (type: string, fn: () => void) => void (type === "focus" && listeners.delete(fn)),
  };
  const stop = startFeedReading({
    feed,
    selectedPath: () => state.selected.value,
    hasFocus: () => state.focused,
    target: target as never,
  });
  const focus = () => {
    state.focused = true;
    for (const fn of [...listeners]) fn();
  };
  return { feed, state, stop, focus, listeners };
}
const n = (taskPath: string): NewEntry => ({ kind: "blocked", repoPath: "/r", taskPath, title: "t", body: "b" });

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
