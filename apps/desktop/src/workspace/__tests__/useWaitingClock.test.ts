// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import { useWaitingClock } from "../useWaitingClock";

function setHidden(v: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => v });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("useWaitingClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    setHidden(false);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sleeps while nothing waits or the page is hidden", () => {
    const active = ref(false);
    const scope = effectScope();
    const now = scope.run(() => useWaitingClock(() => active.value, 30_000))!;
    const start = now.value;
    vi.advanceTimersByTime(60_000);
    expect(now.value).toBe(start);

    active.value = true;
    vi.advanceTimersByTime(60_000);
    expect(now.value).toBeGreaterThan(start);
    expect(now.value).toBe(Date.now());

    setHidden(true);
    const frozen = now.value;
    vi.advanceTimersByTime(60_000);
    expect(now.value).toBe(frozen);

    setHidden(false);
    expect(now.value).toBeGreaterThan(frozen);
    expect(now.value).toBe(Date.now());
    const remove = vi.spyOn(document, "removeEventListener");
    scope.stop();
    expect(remove).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    remove.mockRestore();
    setHidden(false);
  });

  it("refuses to run outside a scope, where it could never be released", () => {
    expect(() => useWaitingClock(() => true)).toThrow(/scope/);
  });
});
