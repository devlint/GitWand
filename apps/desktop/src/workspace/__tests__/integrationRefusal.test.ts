import { describe, it, expect } from "vitest";
import {
  agentStateOf,
  otherOperation,
  isDetached,
  isDirty,
  mergeRefusal,
  pushRefusal,
  refusalSentence,
  updateRefusal,
} from "../integrationRefusal";
import { tw } from "../../utils/workspaceStrings";
import type { AgentStatus } from "../../utils/agentStatus";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import type { GitStatus } from "../../utils/backend";

const tab = (alive: boolean, status: AgentStatus, agentSeen: TerminalTab["agentSeen"]) => ({ alive, status, agentSeen });

describe("agentStateOf", () => {
  it("working for a live working tab", () => {
    expect(agentStateOf([tab(true, "working", null)])).toBe("working");
  });
  it("unknown for a live agent with unknown status", () => {
    expect(agentStateOf([tab(true, "unknown", "claude")])).toBe("unknown");
  });
  it("null for a plain shell", () => {
    expect(agentStateOf([tab(true, "unknown", null)])).toBeNull();
  });
  it.each(["blocked", "yourTurn", "idle", "exited"] as const)("null for an agent that is %s", (s) => {
    expect(agentStateOf([tab(true, s, "claude")])).toBeNull();
  });
  it("null for a dead working tab", () => {
    expect(agentStateOf([tab(false, "working", "claude")])).toBeNull();
  });
  it("working beats unknown", () => {
    expect(agentStateOf([tab(true, "unknown", "claude"), tab(true, "working", "claude")])).toBe("working");
  });
  it("null without tabs", () => {
    expect(agentStateOf([])).toBeNull();
  });
});

describe("otherOperation", () => {
  it("maps each state", () => {
    expect(otherOperation("clean")).toBeNull();
    expect(otherOperation("merge")).toBeNull();
    expect(otherOperation("rebase")).toBe("rebase");
    expect(otherOperation("rebase_interactive")).toBe("rebase");
    expect(otherOperation("cherry_pick")).toBe("cherry_pick");
    expect(otherOperation("revert")).toBe("revert");
    expect(otherOperation("bisect")).toBe("bisect");
  });
});

describe("isDirty", () => {
  const f = { path: "a", status: "modified" as const };
  it("staged only", () => expect(isDirty({ staged: [f], unstaged: [], conflicted: [] })).toBe(true));
  it("unstaged only", () => expect(isDirty({ staged: [], unstaged: [f], conflicted: [] })).toBe(true));
  it("conflicted only", () => expect(isDirty({ staged: [], unstaged: [], conflicted: ["a"] })).toBe(true));
  it("untracked only is clean", () => {
    const status: Pick<GitStatus, "staged" | "unstaged" | "untracked" | "conflicted"> = {
      staged: [],
      unstaged: [],
      untracked: ["u"],
      conflicted: [],
    };
    expect(isDirty(status)).toBe(false);
  });
  it("clean", () => expect(isDirty({ staged: [], unstaged: [], conflicted: [] })).toBe(false));
});

describe("isDetached", () => {
  // libgit2's shorthand (Rust fast path) and porcelain v2's `branch.head` (CLI, dev-server).
  it.each(["HEAD", "(detached)"])("%s is detached", (b) => expect(isDetached(b)).toBe(true));
  it.each(["main", "feat/x", ""])("%j is not", (b) => expect(isDetached(b)).toBe(false));
});

describe("updateRefusal", () => {
  const base = { state: "clean" as const, detached: false, agent: null, dirty: false, anyway: false };
  it("operation first", () => {
    expect(updateRefusal({ ...base, state: "rebase", agent: "working", dirty: true })).toEqual({
      kind: "operation",
      op: "rebase",
    });
  });
  it("detached right after another operation, before the agents and the changes", () => {
    expect(updateRefusal({ ...base, state: "rebase", detached: true })).toEqual({ kind: "operation", op: "rebase" });
    expect(updateRefusal({ ...base, detached: true, agent: "working", dirty: true })).toEqual({ kind: "detached" });
    expect(updateRefusal({ ...base, detached: true, agent: "unknown", anyway: true })).toEqual({ kind: "detached" });
  });
  it("refuses a bisect", () => {
    expect(updateRefusal({ ...base, state: "bisect" })).toEqual({ kind: "operation", op: "bisect" });
  });
  it("working, even with anyway", () => {
    expect(updateRefusal({ ...base, agent: "working", anyway: true })).toEqual({ kind: "agent-working" });
  });
  it("unknown, unless anyway", () => {
    expect(updateRefusal({ ...base, agent: "unknown" })).toEqual({ kind: "agent-unknown" });
    expect(updateRefusal({ ...base, agent: "unknown", anyway: true })).toBeNull();
    expect(updateRefusal({ ...base, agent: "unknown", anyway: true, dirty: true })).toEqual({ kind: "dirty" });
  });
  it("dirty", () => {
    expect(updateRefusal({ ...base, dirty: true })).toEqual({ kind: "dirty" });
  });
  it("all clear", () => {
    expect(updateRefusal(base)).toBeNull();
  });
});

describe("refusalSentence", () => {
  it("an agent names the refused action; the others are the same for every action", () => {
    expect(refusalSentence({ kind: "agent-working" }, "integration.pushAgentWorking")).toBe(tw("integration.pushAgentWorking"));
    // Unknown is not working (C3): its own sentence, whatever the action.
    expect(refusalSentence({ kind: "agent-unknown" }, "integration.mergeAgentWorking")).toBe(tw("integration.agentUnknown"));
    expect(refusalSentence({ kind: "dirty" }, "integration.agentWorking")).toBe(tw("integration.dirty"));
    expect(refusalSentence({ kind: "detached" }, "integration.pushAgentWorking")).toBe(tw("integration.detached"));
    expect(refusalSentence({ kind: "operation", op: "cherry_pick" }, "integration.pushAgentWorking")).toBe(
      tw("integration.otherOp", tw("integration.op.cherry_pick")),
    );
    expect(refusalSentence(null, "integration.pushAgentWorking")).toBe("");
  });
});

const publishBase = { state: "clean" as const, detached: false, agent: null, anyway: false };

describe("pushRefusal / mergeRefusal", () => {
  it("clean allows both", () => {
    expect(pushRefusal(publishBase)).toBeNull();
    expect(mergeRefusal(publishBase)).toBeNull();
  });
  it("agent working refuses push and merge", () => {
    expect(pushRefusal({ ...publishBase, agent: "working" })).toEqual({ kind: "agent-working" });
    expect(mergeRefusal({ ...publishBase, agent: "working" })).toEqual({ kind: "agent-working" });
  });
  it("unknown refuses unless anyway", () => {
    expect(pushRefusal({ ...publishBase, agent: "unknown" })).toEqual({ kind: "agent-unknown" });
    expect(mergeRefusal({ ...publishBase, agent: "unknown" })).toEqual({ kind: "agent-unknown" });
    expect(pushRefusal({ ...publishBase, agent: "unknown", anyway: true })).toBeNull();
    expect(mergeRefusal({ ...publishBase, agent: "unknown", anyway: true })).toBeNull();
  });
  it("rebase in progress refuses", () => {
    expect(pushRefusal({ ...publishBase, state: "rebase" })).toEqual({ kind: "operation", op: "rebase" });
    expect(mergeRefusal({ ...publishBase, state: "rebase" })).toEqual({ kind: "operation", op: "rebase" });
  });
  it("detached refuses", () => {
    expect(pushRefusal({ ...publishBase, detached: true })).toEqual({ kind: "detached" });
  });
});
