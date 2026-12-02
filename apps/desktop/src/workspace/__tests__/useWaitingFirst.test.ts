import { describe, it, expect } from "vitest";
import { createWaitingFirst, WAITING_FIRST_KEY } from "../useWaitingFirst";

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}
function throwingStorage() {
  return {
    getItem: (): string | null => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
}

describe("createWaitingFirst", () => {
  it("persists the toggle and survives a broken storage", () => {
    const st = memoryStorage();
    const w = createWaitingFirst(st);
    expect(w.on.value).toBe(false);
    w.toggle();
    expect(st.getItem(WAITING_FIRST_KEY)).toBe("1");
    expect(createWaitingFirst(st).on.value).toBe(true);
    const b = createWaitingFirst(throwingStorage());
    expect(() => b.toggle()).not.toThrow();
    expect(b.on.value).toBe(true);
  });
});
