import type { ProgramStatusRecord } from "../vt/programStatus";
import { describe, it, expect } from "vitest";
import {
  applyHook,
  applyOsc,
  applyRun,
  applyRecord,
  agentFromApp,
  readOsc,
  readOscRecord,
  TITLE_CLEAR_AFTER_MS,
  type OscRecords,
  applyTitle,
  createDeduper,
  readTitle,
  tabMark,
  type AgentHookEvent,
  type AgentStatus,
  type HookEventName,
  type StatusState,
} from "../agentStatus";

const S0: StatusState = { status: "unknown", statusSource: null, statusSince: 0, hooked: false, osc: false };
const ev = (event: HookEventName, extra: Partial<AgentHookEvent> = {}): AgentHookEvent => ({ sessionId: 1, event, ...extra });
const at = (status: AgentStatus, hooked = true): StatusState => ({ status, statusSource: "hook", statusSince: 0, hooked, osc: false });

describe("agentStatus", () => {
  it("maps each hook event", () => {
    expect(applyHook(S0, ev("SessionStart"), 1).status).toBe("idle");
    expect(applyHook(S0, ev("UserPromptSubmit"), 1).status).toBe("working");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "Bash" }), 1).status).toBe("working");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "AskUserQuestion" }), 1).status).toBe("blocked");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "ExitPlanMode" }), 1).status).toBe("blocked");
    expect(applyHook(S0, ev("PostToolUse"), 1).status).toBe("working");
    expect(applyHook(S0, ev("PostToolUseFailure"), 1).status).toBe("working");
    expect(applyHook({ ...S0, status: "blocked" }, ev("PostToolUseFailure"), 1).status).toBe("working");
    expect(applyHook(S0, ev("PermissionRequest", { toolName: "Bash" }), 1)).toMatchObject({ status: "blocked", statusSource: "hook", hooked: true });
    expect(applyHook(S0, ev("Stop"), 1).status).toBe("yourTurn");
    expect(applyHook(S0, ev("Stop"), 7)).toMatchObject({ statusSource: "hook", statusSince: 7, hooked: true });
  });
  it("Notification: only the allow-listed types block", () => {
    const working = at("working");
    for (const t of ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input", "worker_permission_prompt"]) {
      expect(applyHook(working, ev("Notification", { notificationType: t }), 2).status).toBe("blocked");
    }
  });
  it("Notification: every other type, an unknown one and a missing one change nothing", () => {
    const done = at("yourTurn");
    for (const t of ["idle_prompt", "auth_success", "agent_completed", "push_notification", "computer_use_enter", "computer_use_exit", "something_new"]) {
      expect(applyHook(done, ev("Notification", { notificationType: t }), 2)).toBe(done);
    }
    expect(applyHook(done, ev("Notification", {}), 2)).toBe(done);
    expect(applyHook(done, ev("Notification", { message: "Claude needs your permission to use Bash" }), 2)).toBe(done);
    expect(applyHook(done, ev("Notification", { message: "Claude is waiting for your input" }), 2)).toBe(done);
  });
  it("UserPromptSubmit from yourTurn goes back to working", () => {
    expect(applyHook(at("yourTurn"), ev("UserPromptSubmit"), 3).status).toBe("working");
  });
  it("SessionEnd goes idle and releases the title fallback", () => {
    const s = applyHook(at("working"), ev("SessionEnd"), 5);
    expect(s).toMatchObject({ status: "idle", hooked: false });
    expect(applyTitle(s, { status: "working", agent: "codex" }, 6).status).toBe("working");
  });
  it("a title never sets working or a waiting state on a hooked tab", () => {
    const idle = at("idle");
    expect(applyTitle(idle, { status: "working", agent: "claude" }, 9)).toBe(idle);
    expect(applyTitle(idle, { status: "blocked", agent: "antigravity" }, 9)).toBe(idle);
  });
  it("an idle title never clears yourTurn", () => {
    const done = at("yourTurn");
    expect(applyTitle(done, { status: "idle", agent: "claude" }, 10_000, true)).toBe(done);
    expect(applyTitle(done, { status: "idle", agent: "claude" }, 10_000, false)).toBe(done);
  });
  it("a changed idle title clears working or blocked once the hook status is 1.5 s old", () => {
    for (const st of ["working", "blocked"] as const) {
      expect(applyTitle(at(st), { status: "idle", agent: "claude" }, 1501, true)).toMatchObject({ status: "idle", statusSource: "title", hooked: true });
    }
  });
  it("an idle title repeating the same text keeps blocked", () => {
    const blocked = at("blocked");
    expect(applyTitle(blocked, { status: "idle", agent: "claude" }, 10_000, false)).toBe(blocked);
  });
  it("a changed idle title within 1.5 s of the hook changes nothing", () => {
    const blocked = at("blocked");
    expect(applyTitle(blocked, { status: "idle", agent: "claude" }, 1500, true)).toBe(blocked);
    expect(applyTitle(blocked, { status: "idle", agent: "claude" }, 900, true)).toBe(blocked);
  });
  it("an unhooked tab follows the title, the ✋ glyph included", () => {
    expect(applyTitle(S0, { status: "working", agent: "codex" }, 4)).toMatchObject({ status: "working", statusSource: "title" });
    expect(applyTitle(S0, { status: "blocked", agent: "antigravity" }, 4).status).toBe("blocked");
    expect(applyTitle(S0, { status: null, agent: null }, 4)).toBe(S0);
  });
  it("an unhooked tab whose title no longer names an agent goes back to unknown", () => {
    const fromTitle: StatusState = { status: "working", statusSource: "title", statusSince: 1, hooked: false, osc: false };
    expect(applyTitle(fromTitle, { status: null, agent: null }, 4)).toEqual({ status: "unknown", statusSource: null, statusSince: 4, hooked: false, osc: false });
    const exitedLike: StatusState = { status: "idle", statusSource: "hook", statusSince: 1, hooked: false, osc: false };
    expect(applyTitle(exitedLike, { status: null, agent: null }, 4)).toBe(exitedLike);
  });
  it("exited is final", () => {
    const gone: StatusState = { status: "exited", statusSource: "process", statusSince: 1, hooked: true, osc: false };
    expect(applyHook(gone, ev("Stop"), 2)).toBe(gone);
    expect(applyHook(gone, ev("Notification", { notificationType: "permission_prompt" }), 2)).toBe(gone);
    expect(applyTitle(gone, { status: "working", agent: "claude" }, 2)).toBe(gone);
  });
  it("reads Claude's titles", () => {
    expect(readTitle("⠂ Fix the login form")).toEqual({ status: "working", agent: "claude" });
    expect(readTitle("✳ Fix the login form")).toEqual({ status: "idle", agent: "claude" });
    expect(readTitle("zsh — ~/repo")).toEqual({ status: null, agent: null });
  });
  it("a braille char only counts as a spinner when followed by a space", () => {
    expect(readTitle("⠿⠿ x")).toEqual({ status: null, agent: null });
    expect(readTitle("⠿")).toEqual({ status: null, agent: null });
  });
  it("a hook event after SessionEnd re-locks the tab", () => {
    const released = applyHook(at("working"), ev("SessionEnd"), 5);
    const back = applyHook(released, ev("UserPromptSubmit"), 6);
    expect(back).toMatchObject({ status: "working", hooked: true });
    const idle = applyHook(back, ev("SessionStart"), 7);
    expect(applyTitle(idle, { status: "working", agent: "claude" }, 8)).toBe(idle);
  });
  it("a repeated identical hook event returns the same object", () => {
    const s = applyHook(S0, ev("Stop"), 1);
    expect(applyHook(s, ev("Stop"), 99)).toBe(s);
    expect(s.statusSince).toBe(1);
  });
  it("dedupes the same session, event and tool within 250 ms only", () => {
    const keep = createDeduper();
    expect(keep(ev("PreToolUse", { toolName: "Bash" }), 0)).toBe(true);
    expect(keep(ev("PreToolUse", { toolName: "Bash" }), 249)).toBe(false);
    expect(keep(ev("PreToolUse", { toolName: "AskUserQuestion" }), 260)).toBe(true); // other tool
    expect(keep({ ...ev("PreToolUse", { toolName: "AskUserQuestion" }), sessionId: 2 }, 261)).toBe(true);
    expect(keep(ev("PreToolUse", { toolName: "Bash" }), 520)).toBe(true);
  });
  it("forgets keys older than its window", () => {
    const keep = createDeduper();
    for (let i = 0; i < 50; i++) keep({ ...ev("Stop"), sessionId: i }, i * 300);
    expect(keep.size()).toBe(1);
  });

  describe("OSC 7501", () => {
    const rec = (state: ProgramStatusRecord["state"], id: string, msg?: string): ProgramStatusRecord => ({ state, id, ...(msg !== undefined ? { msg } : {}) });
    const recs = (...rs: ProgramStatusRecord[]): OscRecords => {
      const m: OscRecords = new Map();
      for (const r of rs) applyRecord(m, r);
      return m;
    };
    const late = TITLE_CLEAR_AFTER_MS + 1;
    const hookedBlocked = at("blocked");

    it("applyRecord: clear with an id removes only that id, without one empties the map, same id replaces", () => {
      const m = recs(rec("working", "a"), rec("blocked", "b"));
      applyRecord(m, rec("clear", "a"));
      expect([...m.keys()]).toEqual(["b"]);
      applyRecord(m, rec("working", "a"));
      applyRecord(m, rec("done", "b"));
      expect(m.get("b")?.state).toBe("done");
      applyRecord(m, rec("clear", ""));
      expect(m.size).toBe(0);
    });
    it("readOsc picks the strongest record", () => {
      expect(readOsc(recs(rec("working", "a"), rec("blocked", "b", "x")))).toEqual({ status: "blocked", message: "x" });
      expect(readOsc(recs(rec("done", "a")))).toEqual({ status: "yourTurn" });
      expect(readOsc(recs(rec("error", "a")))).toEqual({ status: "yourTurn" });
      expect(readOsc(recs(rec("idle", "a")))).toEqual({ status: "idle" });
      expect(readOsc(recs(rec("idle", "a"), rec("working", "b")))).toEqual({ status: "working" });
      expect(readOsc(recs(rec("working", "a", "")))).toEqual({ status: "working" });
      expect(readOsc(new Map())).toEqual({ status: null });
    });
    it("applyOsc on an unhooked tab", () => {
      expect(applyOsc(S0, { status: "working" }, 5)).toMatchObject({ status: "working", statusSource: "osc", osc: true, hooked: false });
      const blocked: StatusState = { status: "blocked", statusSource: "osc", statusSince: 1, hooked: false, osc: true };
      expect(applyOsc(blocked, { status: null }, 5)).toMatchObject({ status: "working", statusSource: "osc" });
      const turn: StatusState = { status: "yourTurn", statusSource: "osc", statusSince: 1, hooked: false, osc: true };
      expect(applyOsc(turn, { status: null }, 5)).toBe(turn);
      const fromTitle: StatusState = { status: "blocked", statusSource: "title", statusSince: 1, hooked: false, osc: false };
      expect(applyOsc(fromTitle, { status: null }, 5)).toBe(fromTitle);
      const gone: StatusState = { status: "exited", statusSource: "process", statusSince: 1, hooked: false, osc: false };
      expect(applyOsc(gone, { status: "working" }, 5)).toBe(gone);
    });
    it("applyOsc on a hooked tab only clears or resumes, after the settle delay", () => {
      expect(applyOsc(hookedBlocked, { status: "working" }, late)).toMatchObject({ status: "working", statusSource: "osc", hooked: true, osc: true });
      expect(applyOsc(hookedBlocked, { status: "idle" }, late)).toMatchObject({ status: "idle", hooked: true });
      expect(applyOsc(hookedBlocked, { status: null }, late)).toMatchObject({ status: "working" });
      expect(applyOsc(hookedBlocked, { status: "working" }, 10)).toBe(hookedBlocked);
      const working = at("working");
      expect(applyOsc(working, { status: "idle" }, late)).toMatchObject({ status: "idle" });
      expect(applyOsc(working, { status: "working" }, late)).toBe(working);
      expect(applyOsc(working, { status: null }, late)).toBe(working);
      expect(applyOsc(working, { status: "blocked" }, late)).toBe(working);
      expect(applyOsc(working, { status: "yourTurn" }, late)).toBe(working);
      const turn = at("yourTurn");
      expect(applyOsc(turn, { status: "idle" }, late)).toBe(turn);
    });
    it("applyOsc with release ends the OSC claim, the status following the null-reading rule", () => {
      const blocked: StatusState = { status: "blocked", statusSource: "osc", statusSince: 1, hooked: false, osc: true };
      expect(applyOsc(blocked, { status: null }, 5, true)).toEqual({ status: "working", statusSource: "osc", statusSince: 5, hooked: false, osc: false });
      const turn: StatusState = { status: "yourTurn", statusSource: "osc", statusSince: 1, hooked: false, osc: true };
      expect(applyOsc(turn, { status: null }, 5, true)).toEqual({ ...turn, osc: false });
      const hookedOsc: StatusState = { ...at("yourTurn"), osc: true };
      expect(applyOsc(hookedOsc, { status: null }, late, true)).toEqual({ ...hookedOsc, osc: false });
      expect(applyOsc(hookedBlocked, { status: null }, late, true)).toMatchObject({ status: "working", hooked: true, osc: false });
    });
    it("readOscRecord reads one record alone", () => {
      expect(readOscRecord(rec("blocked", "a", "Trust?"))).toEqual({ status: "blocked", message: "Trust?" });
      expect(readOscRecord(rec("done", "a"))).toEqual({ status: "yourTurn" });
      expect(readOscRecord(rec("clear", "a"))).toEqual({ status: null });
    });
    it("a title never overrides an OSC-owned tab", () => {
      const s: StatusState = { ...S0, status: "working", statusSource: "osc", osc: true };
      expect(applyTitle(s, readTitle("Claude Code"), 9)).toBe(s);
      expect(applyTitle(s, readTitle("\u2733 Claude Code"), 9)).toBe(s);
    });
    it("agentFromApp", () => {
      expect(agentFromApp("claude-code")).toBe("claude");
      expect(agentFromApp("codex")).toBe("codex");
      expect(agentFromApp("opencode")).toBe("opencode");
      expect(agentFromApp("gemini")).toBeNull();
      expect(agentFromApp(undefined)).toBeNull();
    });
  });
});

describe("tabMark", () => {
  it("marks only the states that need one", () => {
    expect(tabMark("idle")).toBeNull();
    expect(tabMark("unknown")).toBeNull();
    expect(tabMark("blocked")).toBe("blocked");
    expect(tabMark("yourTurn")).toBe("yourTurn");
    expect(tabMark("working")).toBe("working");
    expect(tabMark("exited")).toBe("exited");
  });
});

describe("applyRun", () => {
  it("blocked survives a late tool_use", () => {
    const blocked = at("blocked");
    expect(applyRun(blocked, "toolCall", 5)).toBe(blocked);
    // other activity does not clear it either: only the hook pipeline blocks, only a tool result ends it
    expect(applyRun(blocked, "activity", 5)).toBe(blocked);
  });
  it("toolDone clears blocked", () => {
    expect(applyRun(at("blocked"), "toolDone", 5)).toMatchObject({ status: "working", statusSource: "run", statusSince: 5, hooked: true });
  });
  it("end gives yourTurn, from any state", () => {
    expect(applyRun(at("working"), "end", 5)).toMatchObject({ status: "yourTurn", statusSource: "run" });
    expect(applyRun(at("blocked"), "end", 5).status).toBe("yourTurn");
    expect(applyRun(S0, "end", 5).status).toBe("yourTurn");
  });
  it("a hook Stop just before the result is not a second change", () => {
    const stopped = at("yourTurn");
    expect(applyRun(stopped, "end", 9)).toBe(stopped);
  });
  it("exited is final", () => {
    const gone = at("exited");
    for (const r of ["activity", "toolCall", "toolDone", "end"] as const) expect(applyRun(gone, r, 1)).toBe(gone);
  });
  it("activity after yourTurn is working (a follow-up started)", () => {
    expect(applyRun(at("yourTurn"), "activity", 7)).toMatchObject({ status: "working", statusSource: "run" });
    expect(applyRun(S0, "toolCall", 7).status).toBe("working");
  });
  it("keeps a working state it already holds", () => {
    const w = at("working");
    expect(applyRun(w, "activity", 7)).toBe(w);
  });
});
