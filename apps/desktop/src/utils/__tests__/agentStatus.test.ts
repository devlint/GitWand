import { describe, it, expect } from "vitest";
import {
  applyHook,
  applyTitle,
  createDeduper,
  readTitle,
  tabMark,
  type AgentHookEvent,
  type AgentStatus,
  type HookEventName,
  type StatusState,
} from "../agentStatus";

const S0: StatusState = { status: "unknown", statusSource: null, statusSince: 0, hooked: false };
const ev = (event: HookEventName, extra: Partial<AgentHookEvent> = {}): AgentHookEvent => ({ sessionId: 1, event, ...extra });
const at = (status: AgentStatus, hooked = true): StatusState => ({ status, statusSource: "hook", statusSince: 0, hooked });

describe("agentStatus", () => {
  it("maps each hook event", () => {
    expect(applyHook(S0, ev("SessionStart"), 1).status).toBe("idle");
    expect(applyHook(S0, ev("UserPromptSubmit"), 1).status).toBe("working");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "Bash" }), 1).status).toBe("working");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "AskUserQuestion" }), 1).status).toBe("blocked");
    expect(applyHook(S0, ev("PreToolUse", { toolName: "ExitPlanMode" }), 1).status).toBe("blocked");
    expect(applyHook(S0, ev("PostToolUse"), 1).status).toBe("working");
    expect(applyHook(S0, ev("Stop"), 1).status).toBe("yourTurn");
    expect(applyHook(S0, ev("Stop"), 7)).toMatchObject({ statusSource: "hook", statusSince: 7, hooked: true });
  });
  it("Notification: permission and question block, the idle reminder is ignored", () => {
    const working = at("working"), done = at("yourTurn");
    expect(applyHook(working, ev("Notification", { notificationType: "permission_prompt" }), 2).status).toBe("blocked");
    expect(applyHook(working, ev("Notification", { notificationType: "elicitation_dialog" }), 2).status).toBe("blocked");
    expect(applyHook(working, ev("Notification", {}), 2).status).toBe("blocked"); // absent type
    expect(applyHook(done, ev("Notification", { notificationType: "idle_prompt" }), 2)).toBe(done);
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
  it("an idle title clears working, blocked or yourTurn on a hooked tab", () => {
    for (const st of ["working", "blocked", "yourTurn"] as const) {
      expect(applyTitle(at(st), { status: "idle", agent: "claude" }, 9)).toMatchObject({ status: "idle", statusSource: "title", hooked: true });
    }
  });
  it("an unhooked tab follows the title, the ✋ glyph included", () => {
    expect(applyTitle(S0, { status: "working", agent: "codex" }, 4)).toMatchObject({ status: "working", statusSource: "title" });
    expect(applyTitle(S0, { status: "blocked", agent: "antigravity" }, 4).status).toBe("blocked");
    expect(applyTitle(S0, { status: null, agent: null }, 4)).toBe(S0);
  });
  it("exited is final", () => {
    const gone: StatusState = { status: "exited", statusSource: "process", statusSince: 1, hooked: true };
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
