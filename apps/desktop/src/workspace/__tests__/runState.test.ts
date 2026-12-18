import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../runReaders";
import type { RunItem } from "../runReaders/types";
import { applyItems, exitOutcome, newRunState, STEP_CAP, type RunState } from "../runState";

const dir = join(__dirname, "..", "runReaders", "__fixtures__", "claude");
const items = (name: string): RunItem[] => {
  const read = readerFor("claude");
  return readFileSync(join(dir, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l, i) => read(l, { first: i === 0 }));
};
const fresh = (over: Partial<RunState> = {}): RunState => ({
  ...newRunState({ agent: "claude", taskPath: "/repo", level: "write", maxTurns: 30, maxBudgetUsd: null }),
  ...over,
});
const start = (o: Partial<Extract<RunItem, { op: "start" }>> = {}): RunItem => ({
  op: "start", sessionId: "s", model: "m", permissionMode: "acceptEdits", apiKeySource: "none", cwd: "/repo", additionalDirs: [], ...o,
});
const kinds = (st: RunState) => st.steps.map((s) => s.kind);

describe("applyItems", () => {
  it("allow-deny: two tool steps, a file step, a denied step and an end", () => {
    const st = fresh();
    for (const i of items("allow-deny")) applyItems(st, [i]);
    expect(st.steps.filter((s) => s.kind === "tool")).toHaveLength(2);
    const files = st.steps.filter((s) => s.kind === "file");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ rel: "world.txt", change: "add", path: "/repo/world.txt" });
    expect(st.steps.filter((s) => s.kind === "denied")).toHaveLength(1);
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(1);
    expect(st.lastEnd).toMatchObject({ outcome: "done", turns: 3, denials: 1 });
    expect(st.sessionId).toMatch(/^00000000/);
    expect(st.rateLimit).toEqual({ window: "five_hour", utilization: 0.05 });
    // the second Write ends denied, not failed
    const tools = st.steps.filter((s) => s.kind === "tool");
    expect(tools.map((t) => t.kind === "tool" && t.status)).toEqual(["done", "denied"]);
    // no notice: the mode was the one asked for? (the spike ran in default mode, a write run asks for acceptEdits)
    expect(st.steps.filter((s) => s.kind === "notice").map((s) => s.kind === "notice" && s.code)).toEqual(["mode"]);
  });

  it("a file outside the task has rel null", () => {
    const st = fresh();
    applyItems(st, [
      start(),
      { op: "tool", toolId: "t", name: "Write", summary: "/elsewhere/x", path: "/elsewhere/x" },
      { op: "toolResult", toolId: "t", ok: true, output: "", outputTruncated: false, file: { path: "/elsewhere/x", change: "add" } },
    ]);
    expect(st.steps.find((s) => s.kind === "file")).toMatchObject({ rel: null });
  });

  it("the readings: end > toolDone > lone tool > activity > nothing", () => {
    const st = fresh();
    const tool: RunItem = { op: "tool", toolId: "t", name: "Bash", summary: "ls", path: null };
    const result: RunItem = { op: "toolResult", toolId: "t", ok: true, output: "", outputTruncated: false, file: null };
    const msg: RunItem = { op: "message", id: "m", role: "assistant", text: "x" };
    const end: RunItem = { op: "end", outcome: "done", subtype: "success", text: "", turns: 1, durationMs: null, costUsd: null, denials: 0, tokens: null };
    expect(applyItems(st, [])).toBeNull();
    expect(applyItems(st, [tool])).toBe("toolCall");
    expect(applyItems(st, [msg, tool])).toBe("activity");
    expect(applyItems(st, [msg])).toBe("activity");
    expect(applyItems(st, [result])).toBe("toolDone");
    expect(applyItems(st, [{ op: "denied", toolId: null, tool: "Write", reason: "r" }])).toBe("toolDone");
    expect(applyItems(st, [msg, result, end])).toBe("end");
    // bookkeeping lines say nothing about what the agent is doing
    expect(applyItems(st, [{ op: "notice", code: "stderr", text: "warn" }])).toBeNull();
    expect(applyItems(st, [{ op: "rateLimit", window: "five_hour", utilization: 0.1, status: "allowed" }])).toBeNull();
    expect(applyItems(st, [{ op: "unknown", type: "x", raw: "{}" }])).toBeNull();
  });

  it("notices for a forced mode, extra directories and an unbudgeted API key, once", () => {
    const st = fresh();
    applyItems(st, [start({ permissionMode: "default", additionalDirs: ["/a", "/b"], apiKeySource: "ANTHROPIC_API_KEY" })]);
    applyItems(st, [start({ permissionMode: "default", additionalDirs: ["/a", "/b"], apiKeySource: "ANTHROPIC_API_KEY" })]);
    const notices = st.steps.filter((s) => s.kind === "notice");
    expect(notices.map((n) => n.kind === "notice" && [n.code, n.text])).toEqual([
      ["mode", "default"],
      ["extraDirs", "/a, /b"],
      ["unbudgetedApiKey", "ANTHROPIC_API_KEY"],
    ]);
  });

  it("no notice when the mode, directories and budget are as asked", () => {
    const st = fresh({ maxBudgetUsd: 2 });
    applyItems(st, [start({ apiKeySource: "ANTHROPIC_API_KEY" })]);
    expect(st.steps).toEqual([]);
    const read = fresh({ level: "read" });
    applyItems(read, [start({ permissionMode: "default" })]);
    expect(read.steps).toEqual([]);
  });

  it("the cap keeps the newest steps and one cut notice first", () => {
    const st = fresh();
    for (let i = 0; i < STEP_CAP + 50; i++) applyItems(st, [{ op: "message", id: `m${i}`, role: "assistant", text: String(i) }]);
    expect(st.steps).toHaveLength(STEP_CAP);
    expect(st.steps[0]).toMatchObject({ kind: "notice", code: "cut" });
    const last = st.steps[st.steps.length - 1];
    expect(last).toMatchObject({ kind: "message", text: String(STEP_CAP + 49) });
    expect(st.steps.filter((s) => s.kind === "notice" && s.code === "cut")).toHaveLength(1);
    // and again
    applyItems(st, [{ op: "message", id: "z", role: "assistant", text: "z" }]);
    expect(st.steps).toHaveLength(STEP_CAP);
    expect(st.steps.filter((s) => s.kind === "notice" && s.code === "cut")).toHaveLength(1);
  });

  it("the unknown, notice and follow-up lines become steps", () => {
    const st = fresh();
    for (const i of items("follow-up")) applyItems(st, [i]);
    expect(kinds(st).filter((k) => k === "end")).toHaveLength(2);
    expect(st.steps.filter((s) => s.kind === "message").map((s) => s.kind === "message" && s.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("a tool result with no known tool is harmless", () => {
    const st = fresh();
    applyItems(st, [{ op: "toolResult", toolId: "ghost", ok: false, output: "x", outputTruncated: false, file: null }]);
    expect(st.steps).toEqual([]);
  });
});

describe("exitOutcome", () => {
  it("each branch", () => {
    const st = fresh();
    expect(exitOutcome(st, 0)).toBe("ended");
    expect(exitOutcome(st, 1)).toBe("crashed");
    expect(exitOutcome(st, null)).toBe("crashed");
    for (const i of items("max-turns")) applyItems(st, [i]);
    expect(exitOutcome(st, 0)).toBe("limit-turns");
    expect(exitOutcome(st, null)).toBe("limit-turns");
    st.stopRequested = true;
    expect(exitOutcome(st, null)).toBe("stopped");
    const done = fresh();
    for (const i of items("bash-edit")) applyItems(done, [i]);
    expect(exitOutcome(done, 0)).toBe("done");
  });
});
