import { describe, it, expect } from "vitest";
import { notificationFor } from "../agentAttention";
import type { AgentStatus } from "../../utils/agentStatus";

const hook = (prev: AgentStatus, next: AgentStatus) => ({ prev, next, source: "hook" as const });
const ctx = { enabled: true, focused: true, shown: false, notified: false };

describe("notificationFor", () => {
  it("blocked notifies unless the task is on screen in a focused window", () => {
    expect(notificationFor(hook("working", "blocked"), ctx)).toBe("blocked");
    expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true })).toBeNull();
    expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true, focused: false })).toBe("blocked");
  });
  it("your turn notifies only when the window is not focused", () => {
    expect(notificationFor(hook("working", "yourTurn"), ctx)).toBeNull();
    expect(notificationFor(hook("working", "yourTurn"), { ...ctx, focused: false })).toBe("yourTurn");
  });
  it("never from the title, never when off, once per episode", () => {
    expect(notificationFor({ prev: "idle", next: "blocked", source: "title" }, ctx)).toBeNull();
    expect(notificationFor(hook("working", "blocked"), { ...ctx, enabled: false })).toBeNull();
    expect(notificationFor(hook("blocked", "yourTurn"), { ...ctx, focused: false, notified: true })).toBeNull();
  });
  it("never notifies for an exited tab", () => {
    expect(notificationFor({ prev: "blocked", next: "exited", source: "process" }, { ...ctx, focused: false })).toBeNull();
  });
});
