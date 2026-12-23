// @vitest-environment jsdom
/** A folder repaired or plugged back in is noticed without a click. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import type { BlockedState } from "../useRepoAdmission";

const recheck = vi.hoisted(() => vi.fn(async (_p: string[]) => {}));
vi.mock("../useRepoAdmission", () => ({ useRepoAdmission: () => ({ recheck }) }));
import { useBlockedRecheck } from "../useBlockedRecheck";

let scope: EffectScope;
const blocked = ref<{ path: string; state: BlockedState }[]>([]);
let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  recheck.mockReset().mockResolvedValue(undefined);
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  scope = effectScope();
  blocked.value = [{ path: "/gone", state: "missing" }, { path: "/no", state: "not-opened" }];
  scope.run(() => useBlockedRecheck(() => blocked.value));
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useBlockedRecheck", () => {
  it("looks at the missing ones every few seconds, until none is", async () => {
    await vi.advanceTimersByTimeAsync(8_500);
    expect(recheck.mock.calls).toEqual([[["/gone"]], [["/gone"]]]);
    blocked.value = [{ path: "/no", state: "not-opened" }];
    await nextTick();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("one not initialized too: it may be, from the repository around it", async () => {
    blocked.value = [{ path: "/r/sub", state: "not-initialized" }, { path: "/no", state: "refused" }];
    await nextTick();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(recheck.mock.calls).toEqual([[["/r/sub"]]]);
  });

  it("one whose parent is busy is looked at again by its own check", async () => {
    blocked.value = [{ path: "/r/sub", state: "busy" }];
    await nextTick();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recheck).not.toHaveBeenCalled();
  });

  it("one look at a time", async () => {
    recheck.mockReturnValue(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("not while the window is hidden, nor once it is gone", async () => {
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recheck).not.toHaveBeenCalled();
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(recheck).toHaveBeenCalledTimes(1);
    scope.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    window.dispatchEvent(new Event("focus"));
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("back in the window: all of them, at once", () => {
    window.dispatchEvent(new Event("focus"));
    expect(recheck.mock.calls).toEqual([[["/gone", "/no"]]]);
  });

  it("one that does not answer waits for Try again: each look at it may hold a thread for ever", async () => {
    blocked.value = [{ path: "/dead", state: "no-answer" }];
    await nextTick();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recheck).not.toHaveBeenCalled();
  });
});
