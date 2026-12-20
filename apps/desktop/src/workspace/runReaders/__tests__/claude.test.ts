import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../index";
import type { RunItem } from "../types";

const dir = join(__dirname, "..", "__fixtures__", "claude");
const lines = (name: string) => readFileSync(join(dir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
const read = readerFor("claude");

function readAll(name: string): RunItem[] {
  return lines(name).flatMap((l, i) => read(l, { first: i === 0, turn: 0 }));
}
const ops = (items: RunItem[]) => items.map((i) => i.op);
const of = <T extends RunItem["op"]>(items: RunItem[], op: T) =>
  items.filter((i): i is Extract<RunItem, { op: T }> => i.op === op);

describe("claude reader", () => {
  it("allow-deny: an allowed Write, a denied one, then the end", () => {
    const items = readAll("allow-deny");
    const tools = of(items, "tool");
    expect(tools.map((t) => [t.name, t.summary, t.path])).toEqual([
      ["Write", "/repo/world.txt", "/repo/world.txt"],
      ["Write", "/repo/deny.txt", "/repo/deny.txt"],
    ]);
    const results = of(items, "toolResult");
    expect(results[0]).toMatchObject({ ok: true, file: { path: "/repo/world.txt", change: "add" } });
    expect(results[1]).toMatchObject({ ok: false, file: null });
    const denied = of(items, "denied");
    expect(denied).toHaveLength(1);
    expect(denied[0].tool).toBe("Write");
    expect(denied[0].reason).toContain("GitWand");
    // the order: tool, result, tool, denied, error result, end
    const flow = items.filter((i) => ["tool", "toolResult", "denied", "end"].includes(i.op)).map((i) => i.op);
    expect(flow).toEqual(["tool", "toolResult", "tool", "denied", "toolResult", "end"]);
    expect(of(items, "end")[0]).toMatchObject({ outcome: "done", turns: 3, denials: 1 });
    expect(of(items, "end")[0].tokens).toMatchObject({ input: 6, output: 312 });
    expect(of(items, "rateLimit")[0]).toMatchObject({ window: "five_hour", utilization: 0.05 });
    expect(of(items, "start")[0]).toMatchObject({ cwd: "/repo", apiKeySource: "none", additionalDirs: [] });
  });

  it("read-write-denied: the denial reason is the decision reason", () => {
    const items = readAll("read-write-denied");
    expect(of(items, "tool")[0]).toMatchObject({ name: "Read", path: "/repo/hello.txt" });
    // A Read is not a file change.
    expect(of(items, "toolResult")[0].file).toBeNull();
    expect(of(items, "denied")[0].reason).toContain("no approval surface");
  });

  it("bash-edit: a Bash command, an Edit that modifies a file, and the replayed instruction", () => {
    const items = readAll("bash-edit");
    const tools = of(items, "tool");
    expect(tools.map((t) => t.name)).toEqual(["Read", "Bash", "Edit"]);
    expect(tools[1]).toMatchObject({ summary: "ls", path: null });
    const edit = of(items, "toolResult").find((r) => r.file);
    expect(edit?.file).toEqual({ path: "/repo/hello.txt", change: "modify" });
    expect(of(items, "message").map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(of(items, "end")[0]).toMatchObject({ outcome: "done", turns: 4 });
  });

  it("max-turns: error_max_turns is the turn limit", () => {
    const end = of(readAll("max-turns"), "end")[0];
    expect(end).toMatchObject({ outcome: "limit-turns", subtype: "error_max_turns", text: "" });
  });

  it("follow-up: two ends, and the instruction and follow-up come back as user messages", () => {
    const items = readAll("follow-up");
    expect(of(items, "end")).toHaveLength(2);
    expect(of(items, "message").map((m) => [m.role, m.text])).toEqual([
      ["user", "Reply with the single word one."],
      ["assistant", "one"],
      ["user", "Now reply with the single word two."],
      ["assistant", "two"],
    ]);
    // every turn starts with an init
    expect(of(items, "start")).toHaveLength(2);
  });

  it("unknown-and-missing: no throw, an unknown item, tokens null", () => {
    const items = readAll("unknown-and-missing");
    expect(of(items, "unknown").map((u) => u.type)).toEqual(["banana", null]);
    // the line that is not JSON, and not the first: unknown, never a cut notice
    expect(of(items, "unknown")[1].raw).toBe("this line is not json");
    expect(of(items, "message")[0]).toMatchObject({ role: "assistant", text: "hello" });
    expect(of(items, "end")[0].tokens).toBeNull();
    expect(of(items, "end")[0]).toMatchObject({ outcome: "done", turns: 1, durationMs: null, costUsd: null });
  });

  it("cut-start: the first line is a cut notice, the rest reads", () => {
    const items = readAll("cut-start");
    expect(items[0]).toEqual({ op: "notice", code: "cut", text: "" });
    expect(of(items, "message")[0].text).toBe("still readable");
    expect(of(items, "end")).toHaveLength(1);
  });

  it("crash: a stderr notice and no end", () => {
    const items = readAll("crash");
    expect(of(items, "notice")).toEqual([{ op: "notice", code: "stderr", text: "Error: boom" }]);
    expect(of(items, "end")).toHaveLength(0);
    expect(ops(items)).toContain("tool");
  });

  it("truncated: the marker is a notice", () => {
    expect(of(readAll("truncated"), "notice")).toEqual([{ op: "notice", code: "truncated", text: "300000" }]);
  });

  it("the stderr cut marker is a notice", () => {
    expect(read('{"type":"gitwand/stderr-cut"}', { first: false, turn: 0 })).toEqual([{ op: "notice", code: "stderr-cut", text: "" }]);
  });

  it("outcomes by subtype", () => {
    const end = (o: object) => of(read(JSON.stringify({ type: "result", ...o }), { first: false, turn: 0 }), "end")[0].outcome;
    expect(end({ subtype: "success", is_error: false })).toBe("done");
    expect(end({ subtype: "success", is_error: true })).toBe("error");
    expect(end({ subtype: "error_max_budget_usd" })).toBe("limit-budget");
    expect(end({ subtype: "error_during_execution" })).toBe("error");
  });

  it("summaries by tool", () => {
    const tool = (name: string, input: object) =>
      of(read(JSON.stringify({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "t", name, input }] } }), { first: false, turn: 0 }), "tool")[0];
    expect(tool("Bash", { command: "echo a\necho b" }).summary).toBe("echo a");
    expect(tool("Bash", { command: "x".repeat(500) }).summary.length).toBeLessThanOrEqual(200);
    expect(tool("Glob", { pattern: "**/*.ts" }).summary).toBe("**/*.ts");
    expect(tool("Grep", { pattern: "foo" }).summary).toBe("foo");
    expect(tool("WebFetch", { url: "https://x.test" }).summary).toBe("https://x.test");
    expect(tool("WebSearch", { query: "q" }).summary).toBe("q");
    expect(tool("Task", { description: "do it" }).summary).toBe("do it");
    expect(tool("NotebookEdit", { notebook_path: "/repo/n.ipynb" })).toMatchObject({ path: "/repo/n.ipynb" });
    expect(tool("Weird", { a: 1 }).summary).toBe('Weird {"a":1}');
    // a bidi override is stripped from a summary
    expect(tool("Bash", { command: "ls\u202Efoo" }).summary).toBe("lsfoo");
  });

  it("caps a tool output at 64 KiB", () => {
    const line = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "a".repeat(70_000) }] } });
    const r = of(read(line, { first: false, turn: 0 }), "toolResult")[0];
    expect(r.output).toHaveLength(64 * 1024);
    expect(r.outputTruncated).toBe(true);
  });

  it("joins array tool output", () => {
    const line = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] } });
    expect(of(read(line, { first: false, turn: 0 }), "toolResult")[0].output).toBe("a\nb");
  });

  it("caps an unknown line's raw text at 2 KiB", () => {
    const item = read(JSON.stringify({ type: "mystery", pad: "x".repeat(5000) }), { first: false, turn: 0 })[0];
    expect(item.op).toBe("unknown");
    expect((item as Extract<RunItem, { op: "unknown" }>).raw.length).toBe(2048);
  });

  it("never throws, on any fixture line cut at 10 seeded offsets", () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
      for (const line of lines(f.replace(/\.jsonl$/, ""))) {
        expect(() => read(line, { first: false, turn: 0 })).not.toThrow();
        for (let k = 0; k < 10; k++) {
          const at = Math.floor(rnd() * (line.length + 1));
          expect(() => read(line.slice(0, at), { first: k === 0, turn: 0 })).not.toThrow();
          expect(() => read(line.slice(at), { first: k === 0, turn: 0 })).not.toThrow();
        }
      }
    }
    for (const weird of ["", "null", "[]", "123", '"s"', "{", '{"type":5}', '{"type":"assistant","message":{"content":"x"}}']) {
      expect(Array.isArray(read(weird, { first: false, turn: 0 }))).toBe(true);
    }
  });
});
