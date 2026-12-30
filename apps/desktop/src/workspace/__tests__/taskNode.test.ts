import { describe, it, expect } from "vitest";
import { taskNodeLook } from "../taskNode";

describe("taskNodeLook", () => {
  it("blocked is waiting, filled, haloed", () => {
    expect(taskNodeLook("blocked", false)).toEqual({ tone: "waiting", filled: true, halo: true });
  });
  it("yourTurn is you, filled, no halo", () => {
    expect(taskNodeLook("yourTurn", false)).toEqual({ tone: "you", filled: true, halo: false });
  });
  it("working is working, filled, haloed", () => {
    expect(taskNodeLook("working", false)).toEqual({ tone: "working", filled: true, halo: true });
  });
  it.each(["idle", null] as const)("%s is idle, hollow, no halo", (s) => {
    expect(taskNodeLook(s, false)).toEqual({ tone: "idle", filled: false, halo: false });
  });
  it.each(["idle", null] as const)("%s with a merged PR is merged, hollow", (s) => {
    const l = taskNodeLook(s, true);
    expect(l.tone).toBe("merged");
    expect(l.filled).toBe(false);
  });
  it.each([["blocked", "waiting"], ["yourTurn", "you"], ["working", "working"]] as const)(
    "%s with a merged PR stays %s",
    (s, tone) => {
      expect(taskNodeLook(s, true).tone).toBe(tone);
    },
  );
});
