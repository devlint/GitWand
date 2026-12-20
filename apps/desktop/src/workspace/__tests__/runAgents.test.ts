import { describe, it, expect } from "vitest";
import { RUN_AGENTS, agentCaps, isRunAgent } from "../runAgents";

describe("runAgents", () => {
  it("lists the four agents in the form's order", () => {
    expect(RUN_AGENTS).toEqual(["claude", "codex", "vibe", "opencode"]);
  });

  it("the caps table", () => {
    expect(agentCaps("claude")).toEqual({ dollar: true, limitWord: "turns", canAsk: true, perTurn: false });
    expect(agentCaps("codex")).toEqual({ dollar: false, limitWord: "steps", canAsk: false, perTurn: true });
    expect(agentCaps("vibe")).toEqual({ dollar: true, limitWord: "turns", canAsk: false, perTurn: true });
    expect(agentCaps("opencode")).toEqual({ dollar: false, limitWord: "turns", canAsk: true, perTurn: false });
  });

  it("isRunAgent accepts the four ids only", () => {
    for (const a of RUN_AGENTS) expect(isRunAgent(a)).toBe(true);
    expect(isRunAgent("gemini")).toBe(false);
    expect(isRunAgent(null)).toBe(false);
    expect(isRunAgent(3)).toBe(false);
  });
});
