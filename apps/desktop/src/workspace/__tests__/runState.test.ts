import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../runReaders";
import type { RunItem } from "../runReaders/types";
import { applyItems, exitOutcome, interruptOpenTools, newRunState, STEP_CAP, type RunState } from "../runState";

const dir = join(__dirname, "..", "runReaders", "__fixtures__", "claude");
const items = (name: string): RunItem[] => {
  const read = readerFor("claude");
  return readFileSync(join(dir, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l, i) => read(l, { first: i === 0, turn: 0 }));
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

describe("applyItems: a usage after the end", () => {
  const tokens = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };
  const endItem = (o: Partial<Extract<RunItem, { op: "end" }>> = {}): RunItem => ({
    op: "end", outcome: "limit-turns", subtype: "gitwand/limit", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null, ...o,
  });
  const usage = (costUsd: number | null, t = tokens): RunItem => ({ op: "usage", costUsd, tokens: t });

  it("fills the end it follows, in the same turn, where the end had nothing of its own", () => {
    const st = fresh();
    applyItems(st, [{ op: "turnStart" }, usage(0.1)]);
    applyItems(st, [endItem()]);
    expect(st.lastEnd).toMatchObject({ costUsd: 0.1, tokens });
    applyItems(st, [usage(0.4, { ...tokens, output: 9 })]);
    expect(st.lastEnd).toMatchObject({ costUsd: 0.4, tokens: { ...tokens, output: 9 } });
    // the end step shown is the same end
    expect(st.steps.filter((s) => s.kind === "end")).toEqual([st.lastEnd]);
  });

  it("leaves an end's own figures, and a past turn's end once the next turn starts", () => {
    const st = fresh();
    applyItems(st, [{ op: "turnStart" }, endItem({ outcome: "done", costUsd: 0.2, tokens })]);
    applyItems(st, [usage(0.9)]);
    expect(st.lastEnd).toMatchObject({ costUsd: 0.2, tokens });
    const other = fresh();
    applyItems(other, [{ op: "turnStart" }, endItem()]);
    applyItems(other, [{ op: "turnStart" }, usage(0.7)]);
    expect(other.lastEnd).toMatchObject({ costUsd: null, tokens: null });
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

describe("applyItems: Codex", () => {
  const codexDir = join(__dirname, "..", "runReaders", "__fixtures__", "codex");
  /** Fed line by line as the store does: `turn` is the state's count before each line. */
  const feed = (st: RunState, name: string) => {
    const read = readerFor("codex");
    const readings: (string | null)[] = [];
    readFileSync(join(codexDir, `${name}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .forEach((l, i) => readings.push(applyItems(st, read(l, { first: i === 0, turn: st.turn }))));
    return readings;
  };
  const codex = (over: Partial<RunState> = {}) => fresh({ agent: "codex", level: "read", ...over });

  it("spike-read-only: three tool steps, two messages, no file step, one end", () => {
    const st = codex({ cwd: null });
    const readings = feed(st, "spike-read-only");
    const tools = st.steps.filter((s) => s.kind === "tool");
    expect(tools.map((t) => t.kind === "tool" && [t.name, t.status])).toEqual([
      ["command", "done"],
      ["edit", "failed"],
      ["command", "failed"],
    ]);
    expect(st.steps.filter((s) => s.kind === "message")).toHaveLength(2);
    expect(st.steps.filter((s) => s.kind === "file")).toHaveLength(0);
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(1);
    expect(readings).toContain("activity");
    expect(readings).toContain("toolCall");
    expect(readings[readings.length - 1]).toBe("end");
    expect(st.sessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(st.turnOpen).toBe(false);
  });

  it("a Codex start adds no Claude notice", () => {
    const st = codex({ maxBudgetUsd: null });
    feed(st, "spike-read-only");
    expect(st.steps.filter((s) => s.kind === "notice")).toEqual([]);
  });

  it("upsert keeps one step per item", () => {
    const st = codex();
    applyItems(st, [{ op: "tool", toolId: "t1:i", name: "command", summary: "ls", path: null }]);
    applyItems(st, [
      { op: "tool", toolId: "t1:i", name: "command", summary: "ls -la", path: null },
      { op: "toolResult", toolId: "t1:i", ok: true, output: "x", outputTruncated: false, file: null },
    ]);
    const tools = st.steps.filter((s) => s.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ summary: "ls -la", status: "done", output: "x" });
  });

  it("turnExit after an end does nothing", () => {
    const st = codex();
    feed(st, "write-edit");
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(1);
    expect(applyItems(st, [{ op: "turnExit", code: 0 }])).toBeNull();
  });

  it("turnExit without an end ends the turn; a non-zero code adds the crashed notice", () => {
    const st = codex();
    applyItems(st, [{ op: "turnStart" }]);
    expect(st.turnOpen).toBe(true);
    expect(applyItems(st, [{ op: "turnExit", code: 2 }])).toBe("end");
    expect(st.lastEnd).toMatchObject({ outcome: "error", subtype: "turn-exit", text: "2" });
    expect(st.steps.filter((s) => s.kind === "notice").map((s) => s.kind === "notice" && s.code)).toEqual(["crashed"]);
    // a null code (killed): no notice
    const st2 = codex();
    applyItems(st2, [{ op: "turnStart" }]);
    applyItems(st2, [{ op: "turnExit", code: null }]);
    expect(st2.steps.filter((s) => s.kind === "notice")).toEqual([]);
  });

  it("a step limit ends the turn: the marker end, then a null turn exit does nothing", () => {
    const st = codex();
    feed(st, "steps-limit");
    expect(st.lastEnd).toMatchObject({ outcome: "limit-steps" });
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(1);
    // The step the limit cut short will not finish: it reads interrupted, not running.
    const tools = st.steps.filter((s) => s.kind === "tool").map((s) => s.kind === "tool" && s.status);
    expect(tools).toEqual(["done", "interrupted"]);
  });

  it("a turn killed mid-step (no end): its running step reads interrupted", () => {
    const st = codex();
    applyItems(st, [{ op: "turnStart" }]);
    applyItems(st, [{ op: "tool", toolId: "t1", name: "command", summary: "sleep 60", path: null }]);
    applyItems(st, [{ op: "turnExit", code: null }]);
    expect(st.steps.find((s) => s.kind === "tool")).toMatchObject({ status: "interrupted" });
  });

  it("interruptOpenTools leaves finished steps alone", () => {
    const st = codex();
    applyItems(st, [{ op: "tool", toolId: "a", name: "command", summary: "ls", path: null }]);
    applyItems(st, [{ op: "toolResult", toolId: "a", ok: false, output: "", outputTruncated: false, file: null }]);
    applyItems(st, [{ op: "tool", toolId: "b", name: "command", summary: "pwd", path: null }]);
    interruptOpenTools(st);
    expect(st.steps.filter((s) => s.kind === "tool").map((s) => s.kind === "tool" && s.status)).toEqual(["failed", "interrupted"]);
  });

  it("follow-up ids do not collide", () => {
    const st = codex();
    feed(st, "follow-up");
    const ids = st.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(st.steps.filter((s) => s.kind === "message" && s.role === "user")).toHaveLength(2);
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(2);
    expect(st.turn).toBe(2);
  });

  it("file changes: write-edit gives a modify, a delete gives a delete step", () => {
    const st = codex({ level: "write", taskPath: "/repo" });
    feed(st, "write-edit");
    expect(st.steps.find((s) => s.kind === "file")).toMatchObject({ rel: "hello.txt", change: "modify" });
    applyItems(st, [{ op: "fileChange", toolId: "t", path: "/repo/old.txt", change: "delete" }]);
    expect(st.steps.filter((s) => s.kind === "file").pop()).toMatchObject({ rel: "old.txt", change: "delete" });
  });

  it("a relative file path is resolved against the cwd; one that leaves it has no rel", () => {
    const st = fresh({ cwd: "/repo" });
    applyItems(st, [
      { op: "fileChange", toolId: "a", path: "src/a.txt", change: "modify" },
      { op: "fileChange", toolId: "b", path: "src/../b.txt", change: "add" },
      { op: "fileChange", toolId: "c", path: "../outside.txt", change: "add" },
    ]);
    const files = st.steps.filter((s) => s.kind === "file");
    expect(files.map((f) => [f.path, f.rel])).toEqual([
      ["/repo/src/a.txt", "src/a.txt"],
      ["/repo/b.txt", "b.txt"],
      ["/outside.txt", null],
    ]);
  });

  it("an agent error notice is a step and no reading", () => {
    const st = codex();
    expect(applyItems(st, [{ op: "notice", code: "agentError", text: "boom" }])).toBeNull();
    expect(st.steps[0]).toMatchObject({ kind: "notice", code: "agentError", text: "boom" });
  });
});

describe("run usage", () => {
  const end = (o: Partial<Extract<RunItem, { op: "end" }>> = {}): RunItem => ({
    op: "end", outcome: "done", subtype: "succeeded", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null, ...o,
  });
  const tokens = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };

  it("usage fills an end without tokens or cost", () => {
    const st = fresh({ agent: "opencode" });
    applyItems(st, [{ op: "usage", costUsd: 0.5, tokens }, end()]);
    expect(st.lastEnd).toMatchObject({ tokens, costUsd: 0.5 });
  });

  it("an end with its own tokens and cost keeps them", () => {
    const st = fresh({ agent: "opencode" });
    const own = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
    applyItems(st, [{ op: "usage", costUsd: 0.5, tokens }, end({ tokens: own, costUsd: 2 })]);
    expect(st.lastEnd).toMatchObject({ tokens: own, costUsd: 2 });
  });

  it("lastUsage is kept across turns (cumulative per session)", () => {
    const st = fresh({ agent: "opencode" });
    applyItems(st, [{ op: "usage", costUsd: null, tokens }, end(), end()]);
    expect(st.lastEnd?.tokens).toEqual(tokens);
    expect(st.lastUsage).toEqual({ costUsd: null, tokens });
  });

  it("an end with no usage before it stays null", () => {
    const st = fresh();
    applyItems(st, [end()]);
    expect(st.lastEnd).toMatchObject({ tokens: null, costUsd: null });
  });

  it("an OpenCode start adds no Claude notice", () => {
    const st = fresh({ agent: "opencode" });
    applyItems(st, [{ op: "start", sessionId: "s", model: null, permissionMode: null, apiKeySource: null, cwd: null, additionalDirs: [] }]);
    expect(st.steps).toEqual([]);
  });

  it("a usage item adds no step", () => {
    const st = fresh({ agent: "opencode" });
    applyItems(st, [{ op: "usage", costUsd: 1, tokens: null }]);
    expect(st.steps).toEqual([]);
  });

  it("a toolResult file resolves a relative path like a fileChange", () => {
    const st = fresh();
    applyItems(st, [
      start({ cwd: "/repo" }),
      { op: "tool", toolId: "t", name: "Write", summary: "x", path: null },
      { op: "toolResult", toolId: "t", ok: true, output: "", outputTruncated: false, file: { path: "sub/../x.txt", change: "add" } },
    ]);
    expect(st.steps.find((s) => s.kind === "file")).toMatchObject({ path: "/repo/x.txt", rel: "x.txt" });
  });

  it("a tool update without a name keeps the name; one with no name at all reads as tool", () => {
    const st = fresh({ agent: "opencode" });
    applyItems(st, [
      { op: "tool", toolId: "c", name: "edit", summary: "edit", path: null },
      { op: "tool", toolId: "c", name: "", summary: "/repo/a.txt", path: "/repo/a.txt" },
      { op: "tool", toolId: "d", name: "", summary: "x", path: null },
    ]);
    const tools = st.steps.filter((s) => s.kind === "tool");
    expect(tools.map((t) => t.kind === "tool" && [t.name, t.summary])).toEqual([["edit", "/repo/a.txt"], ["tool", "x"]]);
  });
});
