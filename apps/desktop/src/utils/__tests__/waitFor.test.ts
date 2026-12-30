import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { waitFor } from "../waitFor";

describe("waitFor", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves as soon as the value appears", async () => {
    let v: string | null = null;
    const p = waitFor(() => v, 2000);
    await vi.advanceTimersByTimeAsync(50);
    v = "here";
    await vi.advanceTimersByTimeAsync(50);
    expect(await p).toBe("here");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves at once when the value is already there", async () => {
    expect(await waitFor(() => 0, 2000)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves null after the timeout", async () => {
    const p = waitFor(() => null, 200);
    await vi.advanceTimersByTimeAsync(300);
    expect(await p).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
