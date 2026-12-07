import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
}));
const hookCbs: Array<(ev: unknown) => void> = [];
vi.mock("../../utils/backend-agent", () => ({
  onAgentHook: vi.fn(async (cb: (ev: unknown) => void) => {
    hookCbs.push(cb);
    return () => {};
  }),
}));

import { useTerminalSessions, __resetForTests, type TerminalTab } from "../useTerminalSessions";
import {
  handleHookEvent,
  applyTitleToTab,
  applyOscToTab,
  onStatusChange,
  startAgentStatus,
  noteAnswered,
  __resetAgentStatusForTests,
  type StatusChange,
} from "../useAgentStatus";
import { onAgentHook } from "../../utils/backend-agent";

describe("useAgentStatus", () => {
  const s = useTerminalSessions();
  let tab: TerminalTab;
  let changes: StatusChange[];

  beforeEach(async () => {
    __resetForTests();
    __resetAgentStatusForTests();
    vi.clearAllMocks();
    hookCbs.length = 0;
    changes = [];
    onStatusChange((c) => changes.push(c));
    tab = await s.openTab("/r", "/r", () => {}, { type: "claude" });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies a hook event and tells listeners once per change", () => {
    handleHookEvent({ sessionId: 42, event: "UserPromptSubmit" }, 1000);
    handleHookEvent({ sessionId: 42, event: "UserPromptSubmit" }, 1100); // deduped
    expect(tab).toMatchObject({ status: "working", statusSource: "hook", hooked: true });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ scope: "/r", prev: "unknown", source: "hook", event: { event: "UserPromptSubmit" } });
  });

  it("a Claude hook in a shell tab marks it as Claude", async () => {
    const shell = await s.openTab("/r", "/r", () => {}, { spawn: async () => 50 });
    expect(shell.agentSeen).toBeNull();
    handleHookEvent({ sessionId: 50, event: "SessionStart" }, 1000);
    expect(shell.agentSeen).toBe("claude");
    expect(shell.status).toBe("idle");
  });

  it("an agent seen in a shell tab is written to the tab record", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    try {
      s.beginRestore(Promise.resolve());
      await s.whenRestored();
      const shell = await s.openTab("/r", "/r", () => {}, { spawn: async () => 51 });
      await new Promise((r) => setTimeout(r, 0));
      const saved = () => JSON.parse(store.get("gitwand-terminal-tabs")!).scopes[0].tabs.find((t: { sessionId: number }) => t.sessionId === 51);
      expect(saved().agentSeen).toBeUndefined();
      handleHookEvent({ sessionId: 51, event: "SessionStart" }, 1000);
      await new Promise((r) => setTimeout(r, 0));
      expect(saved().agentSeen).toBe("claude");
      expect(shell.agentSeen).toBe("claude");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a change caused by replayed output says so; a live one has no replay key", () => {
    applyOscToTab("/r", tab.id, { state: "blocked", id: "", app: "codex" }, 1000, true);
    expect(tab.status).toBe("blocked");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ source: "osc", replay: true });
    applyOscToTab("/r", tab.id, { state: "working", id: "" }, 2000);
    expect(changes).toHaveLength(2);
    expect("replay" in changes[1]).toBe(false);
  });

  it("a status change caused by a replayed title says so", async () => {
    // A fresh tab: no OSC claim and no hook, so the title decides the status.
    const fresh = await s.openTab("/r", "/r", () => {}, { spawn: async () => 60 });
    changes.length = 0;
    applyTitleToTab("/r", fresh.id, "⠂ Working on it", true);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ tab: fresh, source: "title", replay: true });
  });

  it("noteAnswered turns a blocked tab to working without an event", () => {
    handleHookEvent({ sessionId: 42, event: "PermissionRequest", toolName: "Bash" });
    expect(tab.status).toBe("blocked");
    changes.length = 0;
    noteAnswered(42);
    expect(tab.status).toBe("working");
    expect(tab.statusSource).toBe("hook");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ prev: "blocked", event: null, source: null });
    noteAnswered(42);
    expect(changes).toHaveLength(1);
  });

  it("applies an event that arrived before the tab had its session id", async () => {
    vi.useFakeTimers();
    handleHookEvent({ sessionId: 99, event: "SessionStart" }, Date.now());
    const late = s.openTab("/r", "/r", () => {}, {
      spawn: () => new Promise((resolve) => setTimeout(() => resolve(99), 800)),
    });
    await vi.advanceTimersByTimeAsync(1000);
    const t = await late;
    expect(t.status).toBe("idle");
    expect(t.hooked).toBe(true);
  });

  it("a buffered event never overwrites a newer one", async () => {
    vi.useFakeTimers();
    handleHookEvent({ sessionId: 77, event: "SessionStart" }, Date.now()); // buffered
    const t = await s.openTab("/r", "/r", () => {}, { spawn: async () => 77 });
    await vi.advanceTimersByTimeAsync(100);
    handleHookEvent({ sessionId: 77, event: "UserPromptSubmit" }, Date.now());
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.status).toBe("working");
    expect(changes.filter((c) => c.tab === t).map((c) => [c.prev, c.event?.event])).toEqual([
      ["unknown", "SessionStart"],
      ["idle", "UserPromptSubmit"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a retried event keeps its arrival time as statusSince", async () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    handleHookEvent({ sessionId: 78, event: "SessionStart" }, t0);
    const late = s.openTab("/r", "/r", () => {}, {
      spawn: () => new Promise((resolve) => setTimeout(() => resolve(78), 800)),
    });
    await vi.advanceTimersByTimeAsync(1200);
    expect((await late).statusSince).toBe(t0);
  });

  it("drops an event no tab claims within 5 s", async () => {
    vi.useFakeTimers();
    handleHookEvent({ sessionId: 100, event: "SessionStart" }, Date.now());
    await vi.advanceTimersByTimeAsync(6000);
    const t = await s.openTab("/r", "/r", () => {}, { spawn: async () => 100 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.status).toBe("unknown");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a renamed tab still gets its status from the title", () => {
    s.renameTab("/r", tab.id, "mine");
    applyTitleToTab("/r", tab.id, "⠂ Working on it");
    expect(tab).toMatchObject({ title: "mine", status: "working", statusSource: "title" });
    expect(changes[0].event).toBeNull();
    expect(changes[0].source).toBe("title");
  });

  it("an idle title clears a hook state only when its text changed, 1.5 s after the hook", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    applyTitleToTab("/r", tab.id, "✳ Fix the form");
    handleHookEvent({ sessionId: 42, event: "Notification", notificationType: "permission_prompt" }, 10_000);
    expect(tab.status).toBe("blocked");
    vi.setSystemTime(20_000);
    applyTitleToTab("/r", tab.id, "✳ Fix the form"); // same text again
    expect(tab.status).toBe("blocked");
    applyTitleToTab("/r", tab.id, "✳ Fix the login form"); // changed, hook 10 s old
    expect(tab).toMatchObject({ status: "idle", statusSource: "title" });
  });

  it("the previous title is per tab", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const other = await s.openTab("/r", "/r", () => {}, { spawn: async () => 43, type: "claude" });
    applyTitleToTab("/r", tab.id, "✳ A");
    handleHookEvent({ sessionId: 43, event: "Notification", notificationType: "permission_prompt" }, 10_000);
    vi.setSystemTime(20_000);
    applyTitleToTab("/r", other.id, "✳ A"); // first title seen for that tab
    expect(other.status).toBe("idle");
  });

  it("a Notification with no type and no message changes nothing (lost payload)", () => {
    handleHookEvent({ sessionId: 42, event: "Notification" }, 1000);
    expect(tab.status).toBe("unknown");
    expect(changes).toHaveLength(0);
    handleHookEvent({ sessionId: 42, event: "Notification", notificationType: "permission_prompt" }, 2000);
    expect(tab.status).toBe("blocked");
  });

  it("subscribes once, and a failing subscription does not throw", async () => {
    await startAgentStatus();
    await startAgentStatus();
    expect(onAgentHook).toHaveBeenCalledTimes(1);
    hookCbs[0]({ sessionId: 42, event: "Stop" });
    expect(tab.status).toBe("yourTurn");

    __resetAgentStatusForTests();
    vi.mocked(onAgentHook).mockRejectedValueOnce(new Error("no bus"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(startAgentStatus()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  describe("OSC 7501 records", () => {
    it("a record on a shell tab sets blocked, source osc, agentSeen and the message", async () => {
      const shell = await s.openTab("/r", "/r", () => {}, { spawn: async () => 60 });
      applyOscToTab("/r", shell.id, { state: "blocked", id: "", app: "codex", msg: "Trust?" });
      expect(shell).toMatchObject({ status: "blocked", statusSource: "osc", agentSeen: "codex" });
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ source: "osc", message: "Trust?", prev: "unknown" });
    });

    it("keeps the record on a tab with a title without a glyph, then done gives yourTurn", () => {
      applyOscToTab("/r", tab.id, { state: "working", id: "" });
      expect(tab.status).toBe("working");
      applyTitleToTab("/r", tab.id, "Claude Code");
      expect(tab.status).toBe("working");
      applyOscToTab("/r", tab.id, { state: "done", id: "" });
      expect(tab.status).toBe("yourTurn");
    });

    it("clearing one id falls back to the other record", () => {
      applyOscToTab("/r", tab.id, { state: "blocked", id: "a" });
      applyOscToTab("/r", tab.id, { state: "working", id: "b" });
      expect(tab.status).toBe("blocked");
      applyOscToTab("/r", tab.id, { state: "clear", id: "a" });
      expect(tab.status).toBe("working");
    });

    it("a claude tab keeps agentSeen claude whatever app says", () => {
      applyOscToTab("/r", tab.id, { state: "working", id: "", app: "codex" });
      expect(tab.agentSeen).toBe("claude");
    });

    it("a hook change carries the event message", () => {
      handleHookEvent({ sessionId: 42, event: "Notification", notificationType: "permission_prompt", message: "ok?" }, 1000);
      expect(changes[0]).toMatchObject({ source: "hook", message: "ok?" });
    });

    it("a record ignored on a freshly hooked tab is still stored", () => {
      handleHookEvent({ sessionId: 42, event: "PermissionRequest", toolName: "Bash" }, 10_000);
      applyOscToTab("/r", tab.id, { state: "idle", id: "a" }, 10_100);
      expect(tab).toMatchObject({ status: "blocked", statusSource: "hook" });
      expect(changes).toHaveLength(1);
      // Stored: once the tab is unhooked, the idle record still counts.
      handleHookEvent({ sessionId: 42, event: "SessionEnd" }, 20_000);
      applyOscToTab("/r", tab.id, { state: "clear", id: "zz" }, 20_100);
      expect(tab).toMatchObject({ status: "idle", statusSource: "osc" });
    });

    it("a hooked tab reads only the incoming record, not stale stored ones", () => {
      applyOscToTab("/r", tab.id, { state: "working", id: "a" }, 9_000);
      handleHookEvent({ sessionId: 42, event: "PermissionRequest", toolName: "Bash" }, 10_000);
      expect(tab).toMatchObject({ status: "blocked", statusSource: "hook" });
      // The stored working record would win over idle; the incoming idle decides.
      applyOscToTab("/r", tab.id, { state: "idle", id: "b" }, 20_000);
      expect(tab).toMatchObject({ status: "idle", statusSource: "osc" });
    });

    it("a hooked tab ignores the stored aggregate when the incoming record changes nothing", () => {
      applyOscToTab("/r", tab.id, { state: "working", id: "a" }, 9_000);
      handleHookEvent({ sessionId: 42, event: "PermissionRequest", toolName: "Bash" }, 10_000);
      // Aggregate: working (beats yourTurn), which would resume the tab; done alone does not.
      applyOscToTab("/r", tab.id, { state: "done", id: "b" }, 20_000);
      expect(tab).toMatchObject({ status: "blocked", statusSource: "hook" });
    });

    it("titles do not drive a tab OSC has spoken for", () => {
      applyOscToTab("/r", tab.id, { state: "working", id: "" });
      applyTitleToTab("/r", tab.id, "✳ Ready");
      expect(tab).toMatchObject({ status: "working", statusSource: "osc" });
    });

    it("a clear without id that empties the records releases the OSC claim", () => {
      applyOscToTab("/r", tab.id, { state: "blocked", id: "" });
      applyOscToTab("/r", tab.id, { state: "clear", id: "" });
      expect(tab).toMatchObject({ status: "working", statusSource: "osc" });
      applyTitleToTab("/r", tab.id, "⠋ x");
      expect(tab).toMatchObject({ status: "working", statusSource: "title" });
      applyTitleToTab("/r", tab.id, "✳ x");
      expect(tab).toMatchObject({ status: "idle", statusSource: "title" });
    });

    it("after the released claim, a title without a glyph leaves the OSC status alone", () => {
      applyOscToTab("/r", tab.id, { state: "done", id: "" });
      applyOscToTab("/r", tab.id, { state: "clear", id: "" });
      expect(tab).toMatchObject({ status: "yourTurn", statusSource: "osc" });
      expect(changes).toHaveLength(1); // releasing the claim alone is no status change
      // A new record with the same status claims the tab again, from now.
      applyOscToTab("/r", tab.id, { state: "done", id: "" }, 99_000);
      expect(tab.statusSince).toBe(99_000);
      expect(changes).toHaveLength(1);
      applyTitleToTab("/r", tab.id, "⠋ x");
      expect(tab).toMatchObject({ status: "yourTurn", statusSource: "osc" });
      applyTitleToTab("/r", tab.id, "Claude Code");
      expect(tab).toMatchObject({ status: "yourTurn", statusSource: "osc" });
    });

    it("an unknown tab id does nothing", () => {
      expect(() => applyOscToTab("/r", 9999, { state: "blocked", id: "" })).not.toThrow();
      expect(changes).toHaveLength(0);
    });

    it("the reset clears the record sets", () => {
      applyOscToTab("/r", tab.id, { state: "blocked", id: "a" });
      __resetAgentStatusForTests();
      applyOscToTab("/r", tab.id, { state: "working", id: "b" });
      expect(tab.status).toBe("working");
    });
  });
});
