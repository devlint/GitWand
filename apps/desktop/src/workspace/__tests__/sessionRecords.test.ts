import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, reactive, type EffectScope } from "vue";
import type { TerminalTab } from "../../composables/useTerminalSessions";

const bus = vi.hoisted(() => ({
  status: [] as ((c: unknown) => void)[],
  exit: [] as ((scope: string, tab: unknown, code: number | null) => void)[],
  removed: [] as ((id: number) => void)[],
}));
vi.mock("../../composables/useAgentStatus", () => ({ onStatusChange: (cb: never) => (bus.status.push(cb), () => {}) }));
vi.mock("../../composables/useTerminalSessions", () => ({
  onTabExit: (cb: never) => (bus.exit.push(cb), () => {}),
  onTabRemoved: (cb: never) => bus.removed.push(cb),
}));
const identity = vi.hoisted(() => ({ next: vi.fn() }));
vi.mock("../turnCapture", () => ({
  restoreIdentityOf: (pty: number) => ({ key: `k${pty}`, startedAtMs: 1 }),
  continueRestoreIdentity: identity.next,
}));

import { __resetAgentFactsForTests, noteAgentFacts, noteProgramStatus } from "../agentFacts";
import { createSessionRecords, resumeOf, SESSIONS_KEY, sessionTitle } from "../sessionRecords";
import { useSessionRecords } from "../useSessionRecords";

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}
const HOUR = 3600_000;
const none = { records: new Set<string>(), conversations: new Set<string>(), agents: new Set<never>() };

describe("records", () => {
  it("what continues each agent", () => {
    expect(resumeOf("claude", "abc")).toBe("abc");
    expect(resumeOf("claude", null)).toBeNull();
    expect(resumeOf("opencode", "ses_a")).toBe("ses_a");
    expect(resumeOf("codex", null)).toBe("last");
    expect(resumeOf("vibe", null)).toBe("last");
    expect(resumeOf("antigravity", null)).toBeNull();
  });

  it("titles lose the spinner and are cut", () => {
    expect(sessionTitle("⠸ Count to 400")).toBe("Count to 400");
    expect(sessionTitle("✳ " + "a".repeat(200))).toHaveLength(80);
  });

  function store(now = () => 100 * HOUR) {
    const local = memory(), session = memory();
    return { local, session, records: createSessionRecords({ local, session, now }) };
  }
  const base = { taskPath: "/t", agent: "claude" as const, title: "x", restore: null };

  it("offers a conversation once, as it last ended", () => {
    const { records } = store();
    const old = records.add({ ...base, conversationId: "aaaaaaaa" }, 1);
    records.update(old.id, { endedAt: 99 * HOUR, how: "stopped" });
    expect(records.continuable("/t", none).map((r) => r.id)).toEqual([old.id]);
    expect(records.continuable("/other", none)).toEqual([]);
    expect(records.continuable("/t", { ...none, conversations: new Set(["aaaaaaaa"]) })).toEqual([]);
    // Continued, then quit by the user: the older record does not bring it back.
    const again = records.add({ ...base, conversationId: "aaaaaaaa" }, 2);
    records.update(again.id, { endedAt: 100 * HOUR, how: "exited" });
    expect(records.continuable("/t", none)).toEqual([]);
  });

  it("without an id, one row per agent, none while that agent is open; a day at most", () => {
    const { records } = store();
    for (const [i, at] of [98, 99].entries()) {
      records.update(records.add({ ...base, agent: "codex", conversationId: null }, i).id, { endedAt: at * HOUR, how: "stopped" });
    }
    expect(records.continuable("/t", none).map((r) => r.endedAt)).toEqual([99 * HOUR]);
    expect(records.continuable("/t", { ...none, agents: new Set(["codex" as const]) })).toEqual([]);
    records.update(records.add({ ...base, conversationId: "bbbbbbbb" }, 9).id, { endedAt: 70 * HOUR, how: "stopped" });
    expect(records.continuable("/t", none)).toHaveLength(1);
  });

  it("read again after a restart: still running means GitWand closed; damaged entries are dropped", () => {
    const { local, records } = store();
    const r = records.add({ ...base, conversationId: "aaaaaaaa" }, 1);
    const raw = JSON.parse(local.m.get(SESSIONS_KEY)!);
    raw.entries.push({ id: 3 }, { ...raw.entries[0], id: "z", agent: "rm" }, null);
    local.setItem(SESSIONS_KEY, JSON.stringify(raw));
    const next = createSessionRecords({ local, session: memory(), now: () => 100 * HOUR });
    next.settle(() => false);
    expect(next.continuable("/t", none)).toMatchObject([{ id: r.id, how: "gitwand-closed" }]);
  });

  it("a reload keeps the record of a live session", () => {
    const { local, session, records } = store();
    const r = records.add({ ...base, conversationId: "aaaaaaaa" }, 7);
    const next = createSessionRecords({ local, session, now: () => 100 * HOUR });
    next.settle((id) => id === 7);
    expect(next.ofSession(7, "claude")?.id).toBe(r.id);
  });

  it("an ended record is not taken for a new session of the same number", () => {
    const { records } = store();
    const r = records.add({ ...base, conversationId: null }, 1);
    expect(records.ofSession(1, "claude")?.id).toBe(r.id);
    expect(records.ofSession(1, "codex")).toBeNull();
    records.update(r.id, { endedAt: 1 });
    expect(records.ofSession(1, "claude")).toBeNull();
  });
});

describe("sessions", () => {
  let scope: EffectScope;
  let tabs: TerminalTab[];
  let stopped: Set<TerminalTab>;
  let opened: ReturnType<typeof vi.fn>;
  let closed: ReturnType<typeof vi.fn>;
  let api: ReturnType<typeof useSessionRecords>;
  let nextId = 1;
  function tab(over: Partial<TerminalTab> = {}): TerminalTab {
    const id = nextId++;
    const t = reactive({ id, sessionId: id + 100, title: "✳ Fix it", alive: true, type: "claude", status: "idle", ...over } as TerminalTab);
    tabs.push(t);
    return t;
  }
  const status = (t: TerminalTab, s: TerminalTab["status"]) => {
    t.status = s;
    for (const cb of bus.status.slice(-1)) cb({ scope: "/t", tab: t });
  };
  const exit = (t: TerminalTab, code: number | null) => {
    t.alive = false;
    for (const cb of bus.exit.slice(-1)) cb("/t", t, code);
  };
  const says = (t: TerminalTab, id: string) => noteAgentFacts(t, { sessionId: t.sessionId, event: "PostToolUse", agentSessionId: id });
  beforeEach(() => {
    __resetAgentFactsForTests();
    tabs = [];
    stopped = new Set();
    opened = vi.fn(async () => tab());
    closed = vi.fn(async () => {});
    identity.next.mockClear();
    scope = effectScope();
    api = scope.run(() => useSessionRecords({
      tabsOf: () => tabs,
      isLive: () => false,
      stoppedByUser: (t) => stopped.has(t),
      open: opened as never,
      close: closed as never,
      records: createSessionRecords({ local: memory(), session: memory(), now: Date.now }),
    }))!;
  });
  afterEach(() => scope.stop());

  it("records from the first turn, and says how it ended", () => {
    const idle = tab();
    says(idle, "11111111");
    status(idle, "idle");
    exit(idle, null);
    expect(api.continuable("/t")).toEqual([]);

    const t = tab();
    says(t, "aaaaaaaa");
    status(t, "working");
    expect(api.continuable("/t")).toEqual([]);
    stopped.add(t);
    exit(t, null);
    expect(api.continuable("/t")).toMatchObject([{ how: "stopped", title: "Fix it", conversationId: "aaaaaaaa" }]);
  });

  it("an agent the user quit is not offered; a crash and a closed tab are; shells never", () => {
    for (const [i, end] of ([(t: TerminalTab) => exit(t, 0), (t: TerminalTab) => exit(t, 1), (t: TerminalTab) => bus.removed[bus.removed.length - 1](t.id)] as const).entries()) {
      const t = tab();
      says(t, `aaaaaaa${i}`);
      status(t, "working");
      end(t);
      t.alive = false;
    }
    const sh = tab({ type: "shell" });
    status(sh, "working");
    exit(sh, 1);
    expect(api.continuable("/t").map((r) => r.how).sort()).toEqual(["closed", "failed"]);
  });

  it("a cleared conversation is replaced only once the next one worked", () => {
    const t = tab();
    says(t, "aaaaaaaa");
    status(t, "working");
    says(t, "bbbbbbbb");
    status(t, "idle");
    exit(t, 1);
    expect(api.continuable("/t")[0].conversationId).toBe("aaaaaaaa");
  });

  it("OpenCode names its conversation after it says it works: kept, even cut mid-turn", () => {
    const t = tab({ type: "opencode" });
    status(t, "working");
    noteProgramStatus(t, { app: "opencode", state: "working", id: "ses_one" } as never);
    exit(t, null);
    expect(api.continuable("/t")).toMatchObject([{ conversationId: "ses_one" }]);
    // The same when its tab is closed in that turn.
    const u = tab({ type: "opencode" });
    status(u, "working");
    noteProgramStatus(u, { app: "opencode", state: "working", id: "ses_two" } as never);
    bus.removed[bus.removed.length - 1](u.id);
    u.alive = false;
    expect(api.continuable("/t").map((r) => r.conversationId)).toContain("ses_two");
  });

  it("continues once, in the ended tab's place, under the same restore points", async () => {
    const t = tab();
    says(t, "aaaaaaaa");
    status(t, "working");
    exit(t, 1);
    const [r] = api.continuable("/t");
    await Promise.all([api.resume(r), api.resume(r)]);
    expect(opened.mock.calls).toEqual([["/t", "claude", "aaaaaaaa"]]);
    expect(closed).toHaveBeenCalledWith("/t", t.id);
    expect(identity.next).toHaveBeenCalledWith("/t", "claude", { key: `k${t.sessionId}`, startedAtMs: 1 });
    expect(api.continuable("/t")).toEqual([]);
    // The new tab died before any turn: offered again.
    tabs[tabs.length - 1].alive = false;
    expect(api.continuable("/t")).toHaveLength(1);
  });

  it("a launch that fails keeps the row and the ended tab", async () => {
    const t = tab();
    says(t, "aaaaaaaa");
    status(t, "working");
    exit(t, 1);
    opened.mockRejectedValueOnce(new Error("not installed"));
    await expect(api.resume(api.continuable("/t")[0])).rejects.toThrow("not installed");
    expect(closed).not.toHaveBeenCalled();
    expect(api.continuable("/t")).toHaveLength(1);
    api.dismiss(api.continuable("/t")[0].id);
    expect(api.continuable("/t")).toEqual([]);
  });
});
