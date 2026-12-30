import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, reactive, type EffectScope } from "vue";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import type { ProgramStatusRecord } from "../../utils/vt/programStatus";
import { __resetAgentFactsForTests, agentFactsOf, noteAgentFacts, noteProgramStatus } from "../agentFacts";
import {
  canStop, interruptState, KEY_GAP_MS, NO_REACTION_MS, STOP_WAIT_MS, taskControls, useSessionControl, type SessionControlDeps,
} from "../sessionControl";

let nextId = 1;
function tab(over: Partial<TerminalTab> = {}): TerminalTab {
  const id = nextId++;
  return reactive({
    id, sessionId: id + 100, title: "t", titleManual: false, alive: true, exitCode: null, type: "claude", hasUnread: false,
    cwd: "/x", readOnly: false, status: "working", statusSource: "hook", statusSince: 0, agentSeen: null, hooked: true, ...over,
  } as TerminalTab);
}

let scope: EffectScope;
let deps: { [K in keyof SessionControlDeps]: ReturnType<typeof vi.fn> };
let control: ReturnType<typeof useSessionControl>;
beforeEach(() => {
  vi.useFakeTimers();
  __resetAgentFactsForTests();
  deps = {
    write: vi.fn(async () => {}),
    stopTerminal: vi.fn(async () => {}),
    stopRun: vi.fn(async () => {}),
    confirm: vi.fn(async () => true),
    agentName: vi.fn(() => "Claude Code"),
    report: vi.fn(),
  };
  scope = effectScope();
  control = scope.run(() => useSessionControl(deps as unknown as SessionControlDeps))!;
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

describe("what each tab can have", () => {
  it("interrupt: the agents whose key was checked, by their status", () => {
    expect(interruptState(tab())).toBe("ready");
    expect(interruptState(tab({ status: "yourTurn" }))).toBe("idle");
    expect(interruptState(tab({ status: "unknown" }))).toBe("idle");
    expect(interruptState(tab({ status: "blocked" }))).toBe("blocked");
    for (const type of ["codex", "opencode", "vibe"] as const) expect(interruptState(tab({ type }))).toBe("ready");
    expect(interruptState(tab({ type: "antigravity" }))).toBeNull();
    expect(interruptState(tab({ type: "run", agentSeen: "claude" }))).toBeNull();
    expect(interruptState(tab({ alive: false }))).toBeNull();
    // Still spawning: no session to write to.
    expect(interruptState(tab({ sessionId: -1 }))).toBeNull();
  });

  it("a shell where claude was typed: interrupt, never stop (it would take the shell)", () => {
    const t = tab({ type: "shell", agentSeen: "claude" });
    expect(interruptState(t)).toBe("ready");
    expect(canStop(t)).toBe(false);
    expect(interruptState(tab({ type: "shell" }))).toBeNull();
    expect(canStop(tab({ type: "setup" }))).toBe(false);
  });

  it("a task counts what can be done now", () => {
    expect(taskControls([tab(), tab({ status: "idle" }), tab({ type: "antigravity" }), tab({ type: "shell" }), tab({ alive: false })])).toEqual({
      interrupt: 1,
      stop: 3,
    });
  });
});

describe("interrupt", () => {
  it("sends Esc once, even clicked twice", async () => {
    const t = tab();
    await Promise.all([control.interrupt([t]), control.interrupt([t])]);
    expect(deps.write.mock.calls).toEqual([[t.sessionId, "\x1b"]]);
  });

  it("sends nothing to an agent that is not working", async () => {
    await control.interrupt([tab({ status: "blocked" }), tab({ status: "idle" }), tab({ type: "antigravity" })]);
    expect(deps.write).not.toHaveBeenCalled();
  });

  it("OpenCode takes a second Esc, sent only while the turn still runs", async () => {
    const t = tab({ type: "opencode" });
    const done = control.interrupt([t]);
    await vi.advanceTimersByTimeAsync(KEY_GAP_MS - 1);
    expect(deps.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(deps.write.mock.calls).toEqual([[t.sessionId, "\x1b"], [t.sessionId, "\x1b"]]);

    const over = tab({ type: "opencode" });
    const second = control.interrupt([over]);
    await vi.advanceTimersByTimeAsync(10);
    over.status = "idle";
    await second;
    await vi.advanceTimersByTimeAsync(KEY_GAP_MS);
    expect(deps.write).toHaveBeenCalledTimes(3);
  });

  it("says so when the agent does not react, until it does, and never sends again by itself", async () => {
    const t = tab();
    await control.interrupt([t]);
    vi.advanceTimersByTime(NO_REACTION_MS - 1);
    expect(control.controlsOf(t)!.line).toBe("");
    vi.advanceTimersByTime(1);
    expect(control.controlsOf(t)!.line).toContain("did not react");
    vi.advanceTimersByTime(60_000);
    expect(deps.write).toHaveBeenCalledTimes(1);
    t.status = "idle";
    expect(control.controlsOf(t)!.line).toBe("");
  });

  it("a turn that ended in time leaves no message for the next one", async () => {
    const t = tab();
    await control.interrupt([t]);
    t.status = "idle";
    t.status = "working";
    vi.advanceTimersByTime(NO_REACTION_MS * 2);
    expect(control.controlsOf(t)!.line).toBe("");
  });

  it("a write that fails is reported", async () => {
    deps.write.mockRejectedValueOnce(new Error("session not found"));
    await control.interrupt([tab()]);
    expect(deps.report).toHaveBeenCalledWith("session not found");
  });
});

describe("stop", () => {
  it("does nothing when refused", async () => {
    deps.confirm.mockResolvedValueOnce(false);
    await control.stop([tab()]);
    expect(deps.write).not.toHaveBeenCalled();
    expect(deps.stopTerminal).not.toHaveBeenCalled();
  });

  it("interrupts a working agent, then stops it once its turn is over", async () => {
    const t = tab();
    const done = control.stop([t]);
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.write).toHaveBeenCalledWith(t.sessionId, "\x1b");
    expect(deps.stopTerminal).not.toHaveBeenCalled();
    expect(control.controlsOf(t)!.stop).toEqual({ busy: true });
    t.status = "idle";
    await done;
    expect(deps.stopTerminal).toHaveBeenCalledWith(t.sessionId);
    expect(control.stoppedByUser(t)).toBe(true);
  });

  it("stops an agent that ignores the interrupt after the wait", async () => {
    const t = tab();
    const done = control.stop([t]);
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
    await done;
    expect(deps.stopTerminal).toHaveBeenCalledTimes(1);
  });

  it("an agent that quits during the wait is not said stopped by the user", async () => {
    const t = tab();
    const done = control.stop([t]);
    await vi.advanceTimersByTimeAsync(10);
    t.alive = false;
    await done;
    expect(deps.stopTerminal).not.toHaveBeenCalled();
    expect(control.stoppedByUser(t)).toBe(false);
  });

  it("an idle agent, or one with no known key, is stopped with no key sent", async () => {
    await control.stop([tab({ status: "idle" })]);
    await control.stop([tab({ type: "antigravity" })]);
    expect(deps.write).not.toHaveBeenCalled();
    expect(deps.stopTerminal).toHaveBeenCalledTimes(2);
  });

  it("Codex and OpenCode run on without their terminal: stopped mid-turn, the bar says so", async () => {
    const line = async (type: TerminalTab["type"], reacts: boolean) => {
      const t = tab({ type });
      const done = control.stop([t]);
      await vi.advanceTimersByTimeAsync(10);
      if (reacts) t.status = "idle";
      await vi.advanceTimersByTimeAsync(STOP_WAIT_MS + KEY_GAP_MS);
      await done;
      t.alive = false;
      return control.controlsOf(t)?.line ?? "";
    };
    expect(await line("codex", false)).toContain("may still be working");
    expect(await line("opencode", false)).toContain("may still be working");
    expect(await line("codex", true)).toBe("");
    expect(await line("vibe", false)).toBe("");
  });

  it("asks only when the conversation could not be continued", async () => {
    const known = tab({ status: "idle" });
    noteAgentFacts(known, { sessionId: known.sessionId, event: "Stop", agentSessionId: "0b1f2c3d-4e5f" });
    const opencode = tab({ status: "idle", type: "opencode" });
    noteProgramStatus(opencode, { app: "opencode", state: "working", id: "ses_abc" } as ProgramStatusRecord);
    await control.stop([known, opencode, tab({ status: "idle", type: "codex" }), tab({ status: "idle", type: "vibe" })]);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.stopTerminal).toHaveBeenCalledTimes(4);
    // No hook spoke, or an agent whose conversations GitWand cannot continue.
    await control.stop([tab({ status: "idle" })]);
    await control.stop([tab({ status: "idle", type: "antigravity" })]);
    expect(deps.confirm).toHaveBeenCalledTimes(2);
    expect(deps.confirm.mock.calls[0][0].message).toContain("will not be able to continue");
  });

  it("a run goes to its own stop, unasked", async () => {
    const t = tab({ type: "run", agentSeen: "claude" });
    await control.stop([t]);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.stopRun).toHaveBeenCalledWith(t);
    expect(deps.stopTerminal).not.toHaveBeenCalled();
  });

  it("several agents: one question, all stopped, shells left alone", async () => {
    const shell = tab({ type: "shell" });
    await control.stop([tab({ status: "idle" }), tab({ type: "antigravity" }), shell]);
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(deps.confirm.mock.calls[0][0].title).toContain("2");
    expect(deps.stopTerminal).toHaveBeenCalledTimes(2);
  });

  it("a stop that fails is reported, and the tab is not said stopped", async () => {
    deps.stopTerminal.mockRejectedValueOnce(new Error("boom"));
    const t = tab({ status: "idle" });
    await control.stop([t]);
    expect(deps.report).toHaveBeenCalledWith("boom");
    expect(control.stoppedByUser(t)).toBe(false);
    expect(control.controlsOf(t)!.stop).toEqual({ busy: false });
  });
});

describe("agent facts", () => {
  it("the last value wins, an event without one keeps it, the session's end forgets it", () => {
    const t = tab();
    const ev = (over: object) => noteAgentFacts(t, { sessionId: 1, event: "PostToolUse", ...over });
    ev({ model: "claude-opus-4-8", agentSessionId: "aaaaaaaa" });
    ev({});
    expect(agentFactsOf(t)).toEqual({ model: "claude-opus-4-8", conversationId: "aaaaaaaa" });
    ev({ model: "claude-haiku-4-5" });
    expect(agentFactsOf(t).model).toBe("claude-haiku-4-5");
    ev({ event: "SessionEnd" });
    expect(agentFactsOf(t)).toEqual({ model: null, conversationId: null });
  });
});
