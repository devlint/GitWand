import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { NOTICE_MS, useWorkspaceNotices } from "../useWorkspaceNotices";

describe("useWorkspaceNotices", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("push adds a notice", () => {
    const { notices, push } = useWorkspaceNotices();
    push({ text: "Issue #12 created", link: { label: "Open", url: "https://github.com/o/r/issues/12" } });
    expect(notices.value).toHaveLength(1);
    expect(notices.value[0]).toMatchObject({
      text: "Issue #12 created",
      link: { label: "Open", url: "https://github.com/o/r/issues/12" },
    });
    push({ text: "Second" });
    expect(notices.value.map((n) => n.text)).toEqual(["Issue #12 created", "Second"]);
    expect(notices.value[0].id).not.toBe(notices.value[1].id);
  });

  it("dismissed after 8000 ms", () => {
    expect(NOTICE_MS).toBe(8000);
    const { notices, push } = useWorkspaceNotices();
    push({ text: "Issue #12 created" });
    vi.advanceTimersByTime(NOTICE_MS - 1);
    expect(notices.value).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(notices.value).toHaveLength(0);
  });

  it("dismiss removes it and cancels its timer", () => {
    const set = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clear = vi.fn((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    const { notices, push, dismiss } = useWorkspaceNotices({ set, clear });
    push({ text: "a" });
    push({ text: "b" });
    const [a, b] = notices.value;
    dismiss(a.id);
    expect(notices.value.map((n) => n.text)).toEqual(["b"]);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(set.mock.results[0].value);
    vi.advanceTimersByTime(NOTICE_MS);
    expect(notices.value).toHaveLength(0);
    // b went by its own timer: nothing left to cancel, and a second dismiss is a no-op.
    dismiss(b.id);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("cancels pending timers when its scope ends", () => {
    const clear = vi.fn((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    const scope = effectScope();
    const api = scope.run(() => useWorkspaceNotices({ set: (fn, ms) => setTimeout(fn, ms), clear }))!;
    api.push({ text: "a" });
    scope.stop();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("pause holds a notice past its time; resume gives it the full time again", () => {
    const { notices, push, pause, resume } = useWorkspaceNotices();
    push({ text: "a" });
    const id = notices.value[0].id;
    vi.advanceTimersByTime(NOTICE_MS - 100);
    pause(id, "hover");
    vi.advanceTimersByTime(NOTICE_MS * 3);
    expect(notices.value).toHaveLength(1);
    resume(id, "hover");
    vi.advanceTimersByTime(NOTICE_MS - 1);
    expect(notices.value).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(notices.value).toHaveLength(0);
  });

  it("hover and focus hold it together: it goes only once both are gone", () => {
    const { notices, push, pause, resume } = useWorkspaceNotices();
    push({ text: "a" });
    const id = notices.value[0].id;
    pause(id, "hover");
    pause(id, "focus");
    resume(id, "hover"); // the pointer leaves, the focus stays
    vi.advanceTimersByTime(NOTICE_MS * 2);
    expect(notices.value).toHaveLength(1);
    resume(id, "focus");
    vi.advanceTimersByTime(NOTICE_MS);
    expect(notices.value).toHaveLength(0);
  });

  it("an extra resume, or one for a closed notice, does nothing", () => {
    const set = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
    const { notices, push, resume, dismiss } = useWorkspaceNotices({ set, clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
    push({ text: "a" });
    const id = notices.value[0].id;
    resume(id, "hover");
    expect(set).toHaveBeenCalledTimes(1);
    dismiss(id);
    resume(id, "focus");
    expect(set).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(NOTICE_MS);
    expect(notices.value).toHaveLength(0);
  });

  it("Open lets go of the focus hold: the focus left on the button does not keep the notice forever", () => {
    const { notices, push, pause, resume } = useWorkspaceNotices();
    push({ text: "a", link: { label: "Open", url: "https://x" } });
    const id = notices.value[0].id;
    pause(id, "hover");
    pause(id, "focus"); // the click focused "Open"
    resume(id, "focus"); // what the Open handler does
    resume(id, "hover"); // the pointer leaves
    // The button's later focusout is a second release of the same source: no-op.
    resume(id, "focus");
    vi.advanceTimersByTime(NOTICE_MS);
    expect(notices.value).toHaveLength(0);
  });

  it("the same source twice holds once", () => {
    const { notices, push, pause, resume } = useWorkspaceNotices();
    push({ text: "a" });
    const id = notices.value[0].id;
    pause(id, "focus");
    pause(id, "focus");
    resume(id, "focus");
    vi.advanceTimersByTime(NOTICE_MS);
    expect(notices.value).toHaveLength(0);
  });
});
