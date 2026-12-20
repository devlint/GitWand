import { describe, it, expect } from "vitest";
import { RUN_AGENTS, SUBSCRIPTION_KEY, agentCaps, isRunAgent, subscriptionKey } from "../runAgents";

describe("runAgents", () => {
  it("lists the four agents in the form's order", () => {
    expect(RUN_AGENTS).toEqual(["claude", "codex", "vibe", "opencode"]);
  });

  it("the caps table", () => {
    const no = { hooksReportAsks: false, usageEstimated: false };
    expect(agentCaps("claude")).toEqual({ dollar: true, limitWord: "turns", canAsk: true, perTurn: false, ...no, hooksReportAsks: true });
    expect(agentCaps("codex")).toEqual({ dollar: false, limitWord: "steps", canAsk: false, perTurn: true, ...no });
    expect(agentCaps("vibe")).toEqual({ dollar: true, limitWord: "turns", canAsk: false, perTurn: true, ...no });
    expect(agentCaps("opencode")).toEqual({ dollar: false, limitWord: "turns", canAsk: true, perTurn: false, ...no, usageEstimated: true });
  });

  it("isRunAgent accepts the four ids only", () => {
    for (const a of RUN_AGENTS) expect(isRunAgent(a)).toBe(true);
    expect(isRunAgent("gemini")).toBe(false);
    expect(isRunAgent(null)).toBe(false);
    expect(isRunAgent(3)).toBe(false);
  });
});

describe("SUBSCRIPTION_KEY", () => {
  it("every agent with a dollar limit has its subscription sentence; the others have none", () => {
    for (const a of RUN_AGENTS) {
      if (agentCaps(a).dollar) expect(subscriptionKey(a), a).toMatch(/^run\.noDollarLimit/);
      else expect(subscriptionKey(a), a).toBeNull();
    }
    expect(SUBSCRIPTION_KEY.claude).toBe("run.noDollarLimit");
    expect(SUBSCRIPTION_KEY.vibe).toBe("run.noDollarLimitVibe");
    expect(Object.keys(SUBSCRIPTION_KEY).sort()).toEqual(RUN_AGENTS.filter((a) => agentCaps(a).dollar).sort());
  });

  it("the table is typed over the dollar agents only (vue-tsc checks these lines)", () => {
    // @ts-expect-error Codex has no dollar limit, so no subscription sentence.
    expect(SUBSCRIPTION_KEY.codex).toBeUndefined();
    // @ts-expect-error OpenCode has no dollar limit either.
    expect(SUBSCRIPTION_KEY.opencode).toBeUndefined();
  });
});
