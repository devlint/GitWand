import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALE_NOTE_MS, trackPermissionAnswers } from "../permissionAnswers";
import type { PendingRequest } from "../usePermissionRequests";

const req = (id: string, receivedAt: number, tabId = 7): PendingRequest => ({
  requestId: id,
  sessionId: 3,
  toolName: "Bash",
  summary: { text: "ls", detail: null, lineCount: null, truncated: false },
  receivedAt,
  scope: "/wt",
  tabId,
});

function setup(result: "answered" | "notPending" | "error" = "answered") {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const answer = vi.fn(async (..._a: unknown[]) => {
    await gate;
    return result;
  });
  const onError = vi.fn();
  const t = trackPermissionAnswers({ answer, defaultReason: () => "Denied from GitWand.", onError });
  return { t, answer, onError, release };
}

describe("trackPermissionAnswers", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("marks the request busy while the answer is sent, once", async () => {
    const { t, answer, release } = setup();
    const a = req("a", 1);
    const sent = t.send(a, "allow");
    void t.send(a, "allow");
    expect(t.busy.value.has("a")).toBe(true);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith("a", "allow", undefined);
    release();
    await sent;
    expect(t.busy.value.has("a")).toBe(false);
  });

  it("a deny with no reason sends the default one; a typed reason is kept", async () => {
    const { t, answer, release } = setup();
    release();
    await t.send(req("a", 1), "deny");
    await t.send(req("b", 1), "deny", "  ");
    await t.send(req("c", 1), "deny", "not now");
    expect(answer.mock.calls).toEqual([
      ["a", "deny", "Denied from GitWand."],
      ["b", "deny", "Denied from GitWand."],
      ["c", "deny", "not now"],
    ]);
  });

  it("notPending: the request stays shown as stale after the store dropped it, then goes", async () => {
    const { t, release } = setup("notPending");
    const a = req("a", 10);
    const b = req("b", 5);
    release();
    await t.send(a, "allow");
    // The store re-synced: "a" is no longer listed.
    expect(t.withStale([b]).map((r) => r.requestId)).toEqual(["b", "a"]);
    expect(t.stale.value.has("a")).toBe(true);
    expect(t.withStale([b], (r) => r.tabId === 8)).toEqual([b]);
    vi.advanceTimersByTime(STALE_NOTE_MS);
    expect(t.withStale([b]).map((r) => r.requestId)).toEqual(["b"]);
    expect(t.stale.value.has("a")).toBe(false);
  });

  it("a stale request is not answered again", async () => {
    const { t, answer, release } = setup("notPending");
    release();
    await t.send(req("a", 1), "allow");
    await t.send(req("a", 1), "deny");
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("error: reported, the request is no longer busy", async () => {
    const { t, onError, release } = setup("error");
    release();
    await t.send(req("a", 1), "allow");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(t.busy.value.has("a")).toBe(false);
    expect(t.stale.value.has("a")).toBe(false);
  });

  it("stop clears the pending note timers", async () => {
    const { t, release } = setup("notPending");
    release();
    await t.send(req("a", 1), "allow");
    t.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
