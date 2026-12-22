import { describe, it, expect } from "vitest";
import { deniedText, durationText, endSentence, exitText, limitText, originLine, stepIcon, usageText } from "../runChrome";
import type { RunStep } from "../runState";

type End = Extract<RunStep, { kind: "end" }>;
const end = (o: Partial<End> = {}): End => ({
  kind: "end", id: "e", outcome: "done", subtype: "success", text: "", turns: 4, durationMs: 1000, costUsd: null, denials: 0,
  tokens: { input: 100, output: 400, cacheRead: 150_000, cacheWrite: 3_500 }, ...o,
} as End);
const st = { maxTurns: 30, maxBudgetUsd: null as number | null };

describe("endSentence", () => {
  it("every outcome", () => {
    expect(endSentence(end(), st)).toBe("Done in 4 turns");
    expect(endSentence(end({ turns: 1 }), st)).toBe("Done in 1 turn");
    expect(endSentence(end({ turns: null }), st)).toBe("Done");
    expect(endSentence(end({ outcome: "limit-turns" }), st)).toBe("Stopped at the 30-turn limit");
    expect(endSentence(end({ outcome: "limit-budget" }), { ...st, maxBudgetUsd: 2 })).toBe("Stopped at the $2.00 limit");
    expect(endSentence({ ...end({ outcome: "error" }), subtype: "error_during_execution" } as End, st)).toBe(
      "Ended with an error: error_during_execution",
    );
  });
});

describe("Codex wording", () => {
  it("steps, the turn-exit end and the exit text", () => {
    expect(endSentence(end({ outcome: "limit-steps" }), { ...st, maxTurns: 12 })).toBe("Stopped at the 12-step limit");
    expect(endSentence({ ...end({ outcome: "error" }), subtype: "turn-exit" } as End, st)).toBe("The Codex process ended before finishing its turn");
    expect(exitText("limit-steps")).toBe("it reached its step limit");
    expect(limitText({ ...st, agent: "codex" })).toBe("30 steps");
    expect(limitText({ ...st, maxTurns: 1, agent: "codex" })).toBe("1 step");
    expect(limitText({ ...st, agent: "claude" })).toBe("30 turns · no dollar limit");
  });
});

describe("usageText", () => {
  const rl = { window: "five_hour", utilization: 0.04 };
  it("a subscription: tokens and the window share, never a dollar", () => {
    const t = usageText(end({ costUsd: 0.34 }), "none", rl)!;
    expect(t).toBe("154k tokens · 4 % of the 5-hour window");
    expect(t).not.toContain("$");
  });
  it("a subscription without a known window: tokens only, still no dollar", () => {
    expect(usageText(end({ costUsd: 0.34 }), "none", null)).toBe("154k tokens");
    expect(usageText(end({ costUsd: 0.34 }), "none", { window: "five_hour", utilization: null })).toBe("154k tokens");
  });
  it("an unknown login: tokens only", () => {
    expect(usageText(end({ costUsd: 0.34 }), null, rl)).toBe("154k tokens");
  });
  it("an API key: the cost", () => {
    expect(usageText(end({ costUsd: 0.34 }), "ANTHROPIC_API_KEY", rl)).toBe("$0.34");
    expect(usageText(end({ costUsd: null }), "ANTHROPIC_API_KEY", rl)).toBeNull();
  });
  it("no tokens, nothing to say", () => {
    expect(usageText(end({ tokens: null }), "none", rl)).toBeNull();
  });
  it("token formatting", () => {
    const t = (n: number) => usageText(end({ tokens: { input: n, output: 0, cacheRead: 0, cacheWrite: 0 } }), "none", null);
    expect(t(312)).toBe("312 tokens");
    expect(t(1500)).toBe("1.5k tokens");
    expect(t(12_345)).toBe("12.3k tokens");
    expect(t(2_400_000)).toBe("2.4M tokens");
  });
  it("another window is named", () => {
    expect(usageText(end(), "none", { window: "seven_day", utilization: 0.5 })).toContain("50 % of the 7-day window");
    expect(usageText(end(), "none", { window: "weird_one", utilization: 0.5 })).toContain("weird one window");
  });
});

describe("durationText", () => {
  it("units", () => {
    expect(durationText(65_000)).toBe("1 min 5 s");
    expect(durationText(5_000)).toBe("5 s");
    expect(durationText(400)).toBe("0 s");
    expect(durationText(3_720_000)).toBe("1 h 2 min");
    expect(durationText(-5)).toBe("0 s");
  });
});

describe("limitText, deniedText, exitText, stepIcon", () => {
  it("limits", () => {
    expect(limitText(st)).toBe("30 turns · no dollar limit");
    expect(limitText({ maxTurns: 1, maxBudgetUsd: 2 })).toBe("1 turn · $2.00");
  });
  it("denials", () => {
    expect(deniedText(1)).toBe("1 permission denied");
    expect(deniedText(3)).toBe("3 permissions denied");
  });
  it("exits", () => {
    expect(exitText("stopped")).toBe("you stopped it");
    expect(exitText("crashed")).toBe("it ended unexpectedly");
    expect(exitText("gitwand-closed")).toBe("GitWand was closed");
    expect(exitText(null)).toBe("the process exited");
    expect(exitText("limit-turns")).toBe("it reached its turn limit");
  });
  it("icons", () => {
    expect(stepIcon({ kind: "message", id: "m", role: "user", text: "" })).toBe("user");
    expect(stepIcon({ kind: "message", id: "m", role: "assistant", text: "" })).toBe("assistant");
    expect(stepIcon({ kind: "notice", id: "n", code: "cut", text: "" })).toBe("info");
    expect(stepIcon({ kind: "unknown", id: "u", type: null, raw: "" })).toBe("unknown");
    expect(stepIcon(end())).toBe("end");
  });
});

describe("Vibe and OpenCode wording", () => {
  it("limitText by agent", () => {
    expect(limitText({ ...st, agent: "opencode" })).toBe("30 turns");
    expect(limitText({ ...st, maxBudgetUsd: 2, agent: "vibe" })).toBe("30 turns · $2.00");
  });
  it("Vibe stop words and interrupted ends", () => {
    const e = (subtype: string) => ({ ...end({ outcome: "error" }), subtype }) as End;
    expect(endSentence(e("deadline"), { ...st, agent: "vibe" })).toBe("Stopped: the time limit");
    expect(endSentence(e("refusal"), { ...st, agent: "vibe" })).toBe("Stopped: the model refused");
    // Vibe ends `aborted` as on SIGTERM: GitWand's Stop
    expect(endSentence(e("aborted"), { ...st, agent: "vibe" })).toBe(exitText("stopped"));
    expect(endSentence(e("aborted"), { ...st, agent: "codex" })).toBe("Ended with an error: aborted");
    expect(endSentence(e("usage_error"), { ...st, agent: "vibe" })).toBe("Ended with an error: Vibe rejected the request");
    expect(endSentence(e("config_error"), { ...st, agent: "vibe" })).toBe("Ended with an error: Vibe's configuration has a problem");
    expect(endSentence(e("infrastructure_failure"), { ...st, agent: "vibe" })).toBe("Ended with an error: Vibe could not reach its service");
    expect(endSentence(e("usage_error"), { ...st, agent: "opencode" })).toBe("Ended with an error: usage_error");
    const oc = { ...st, agent: "opencode" as const };
    expect(endSentence(e("interrupted"), oc)).toBe(endSentence(e("interrupted:user"), oc));
    expect(endSentence(e("interrupted:inactivity"), oc)).not.toContain("interrupted");
  });
  it("OpenCode usage: tokens, plus the estimated dollars only above zero", () => {
    expect(usageText(end({ costUsd: 0 }), null, null, "opencode")).toBe("154k tokens");
    expect(usageText(end({ costUsd: null }), null, null, "opencode")).toBe("154k tokens");
    expect(usageText(end({ costUsd: 0.0123 }), null, null, "opencode")).toBe("154k tokens · $0.01, estimated by OpenCode");
    expect(usageText(end({ costUsd: 0.34 }), "none", null, "claude")).toBe("154k tokens");
    expect(usageText(end({ costUsd: 0.34 }), null, null, "vibe")).toBe("154k tokens");
  });

  it("stop words and interrupted are gated by agent", () => {
    const e = (subtype: string) => ({ ...end({ outcome: "error" }), subtype }) as End;
    expect(endSentence(e("length"), { ...st, agent: "claude" })).toBe("Ended with an error: length");
    expect(endSentence(e("length"), { ...st, agent: "opencode" })).toBe("Ended with an error: length");
    expect(endSentence(e("length"), { ...st, agent: "vibe" })).toBe("Stopped: the model's output length");
    expect(endSentence(e("interrupted:user"), { ...st, agent: "claude" })).toBe("Ended with an error: interrupted:user");
    expect(endSentence(e("interrupted:user"), { ...st, agent: "vibe" })).toBe("Ended with an error: interrupted:user");
    expect(endSentence(e("interrupted"), { ...st, agent: "opencode" })).toBe(exitText("stopped"));
    expect(endSentence(e("interrupted:shutdown"), { ...st, agent: "opencode" })).toBe(exitText("stopped"));
    // a turn found idle after a reconnect: its real outcome went with the old stream
    const idle = { ...end({ outcome: "done", turns: null }), subtype: "gitwand/idle" } as End;
    expect(endSentence(idle, { ...st, agent: "opencode" })).toBe("The turn ended while GitWand was reconnecting.");
    expect(endSentence({ ...idle, subtype: "succeeded" }, { ...st, agent: "opencode" })).toBe("Done");
  });
});

describe("originLine", () => {
  it("names the Bot and why it started, or the Action", () => {
    expect(originLine({ kind: "bot", bot: "ci", botName: "Fix the CI", trigger: "ci-failed", actionKey: "fix-ci", prUrl: "u", prNumber: 7, eventId: "e" })).toBe("Started by Bot Fix the CI: CI failed on PR #7");
    expect(originLine({ kind: "action", key: "fix-ci", source: "builtin", name: "Fix the CI" })).toBe("Action: Fix the CI");
    expect(originLine(null)).toBeNull();
  });
});
