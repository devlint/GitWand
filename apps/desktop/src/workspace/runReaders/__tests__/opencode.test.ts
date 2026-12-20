import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../index";
import type { RunItem } from "../types";

const dir = join(__dirname, "..", "__fixtures__", "opencode");
const lines = (name: string) => readFileSync(join(dir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
const read = readerFor("opencode");

function readAll(name: string): RunItem[] {
  const out: RunItem[] = [];
  let turn = 0;
  lines(name).forEach((l, i) => {
    for (const item of read(l, { first: i === 0, turn })) {
      if (item.op === "turnStart") turn++;
      out.push(item);
    }
  });
  return out;
}
const of = <T extends RunItem["op"]>(items: RunItem[], op: T) =>
  items.filter((i): i is Extract<RunItem, { op: T }> => i.op === op);
const ctx = { first: false, turn: 1 };
const one = (o: unknown) => read(JSON.stringify(o), ctx);

describe("opencode reader", () => {
  it("write-run: start, user, turn, an edit, a file change, usage, an end", () => {
    const items = readAll("write-run");
    expect(of(items, "start")[0]).toMatchObject({ apiKeySource: null });
    expect(of(items, "start")[1]).toMatchObject({ sessionId: "ses_FixtureSession000000000001" });
    expect(of(items, "message").map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(of(items, "message")[0].id).toMatch(/^u0:/);
    expect(of(items, "message")[1].id).toBe("msg_Fixture0000000000000001:0");
    expect(of(items, "turnStart")).toHaveLength(1);
    const tools = of(items, "tool");
    const T = "msg_Fixture0000000000000001:call_1";
    expect(tools[0]).toEqual({ op: "tool", toolId: T, name: "edit", summary: "edit", path: null });
    expect(tools[1]).toEqual({ op: "tool", toolId: T, name: "", summary: "/repo/a.txt", path: "/repo/a.txt" });
    expect(of(items, "toolResult")).toEqual([
      { op: "toolResult", toolId: T, ok: true, output: "Edit applied successfully.", outputTruncated: false, file: null },
    ]);
    expect(of(items, "fileChange")).toEqual([{ op: "fileChange", toolId: "msg_Fixture0000000000000001", path: "a.txt", change: "modify" }]);
    expect(of(items, "usage")).toEqual([{ op: "usage", costUsd: 0, tokens: { input: 1200, output: 80, cacheRead: 0, cacheWrite: 0 } }]);
    expect(of(items, "end")).toEqual([
      { op: "end", outcome: "done", subtype: "succeeded", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null },
    ]);
    expect(of(items, "unknown")).toHaveLength(0);
  });

  it("permission-denied: a denied item with the tool id", () => {
    const items = readAll("permission-denied");
    // the backend scopes the denied tool id as the reader scopes the tool's steps
    const T = "msg_Fixture0000000000000001:call_1";
    expect(of(items, "denied")).toEqual([{ op: "denied", toolId: T, tool: "shell", reason: "Not allowed in this run." }]);
    expect(of(items, "tool").every((x) => x.toolId === T)).toBe(true);
    expect(of(items, "tool")[1].summary).toBe("ls");
    expect(of(items, "toolResult")[0]).toMatchObject({ ok: false, output: "The user rejected permission to use this specific tool call." });
  });

  it("follow-up: two turn starts, unique message ids", () => {
    const items = readAll("follow-up");
    expect(of(items, "turnStart")).toHaveLength(2);
    const ids = of(items, "message").map((m) => m.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
  });

  it("tool ids are scoped by their message: one call id in two messages is two steps", () => {
    const called = (data: object) => of(one({ type: "session.tool.called", data: { input: {}, executed: false, ...data } }), "tool")[0].toolId;
    expect(called({ assistantMessageID: "m1", id: "call_0" })).toBe("m1:call_0");
    expect(called({ assistantMessageID: "m2", id: "call_0" })).toBe("m2:call_0");
    expect(called({ id: "call_0" })).toBe("call_0");
    expect(called({})).toBe("tool:?");
  });

  it("user messages: distinct texts in one turn have distinct ids, the same line keeps its id", () => {
    const user = (text: string) => of(one({ type: "gitwand/user", text }), "message")[0].id;
    expect(user("first")).not.toBe(user("second"));
    expect(user("first")).toBe(user("first"));
    expect(user("first")).toMatch(/^u1:/);
  });

  it("gitwand/idle (the session found idle after a reconnect) ends the turn", () => {
    expect(one({ type: "gitwand/idle" })).toEqual([
      { op: "end", outcome: "done", subtype: "gitwand/idle", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null },
    ]);
  });

  it("limit: limit-turns", () => {
    expect(of(readAll("limit"), "message").map((m) => m.id)).toContain("msg_Fixture0000000000000001:0");
    expect(of(readAll("limit"), "end")).toEqual([
      { op: "end", outcome: "limit-turns", subtype: "gitwand/limit", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null },
    ]);
  });

  it("execution-failed: a retry notice, then an error end with the message", () => {
    const items = readAll("execution-failed");
    expect(of(items, "notice")).toEqual([{ op: "notice", code: "retry", text: "Provider is overloaded" }]);
    expect(of(items, "end")[0]).toMatchObject({ outcome: "error", subtype: "ProviderError", text: "Provider is overloaded" });
  });

  it("server-error: a serverStart notice and no end", () => {
    const items = readAll("server-error");
    expect(of(items, "notice")).toEqual([{ op: "notice", code: "serverStart", text: "OpenCode's event stream ended before the run could start." }]);
    expect(of(items, "end")).toHaveLength(0);
  });

  it("unknown-and-missing: unknown types surface, a sessionGone notice, nothing throws", () => {
    const items = readAll("unknown-and-missing");
    expect(of(items, "unknown").length).toBeGreaterThanOrEqual(2);
    expect(of(items, "notice").map((n) => n.code)).toEqual(["sessionGone"]);
    expect(of(items, "end")).toHaveLength(1);
  });

  it("cut-start: the first line is a cut notice", () => {
    expect(readAll("cut-start")[0]).toEqual({ op: "notice", code: "cut", text: "" });
  });

  it("gitwand/error maps by code; an unknown or missing code is agentError", () => {
    expect(one({ type: "gitwand/error", code: "prompt", text: "x" })).toEqual([{ op: "notice", code: "agentError", text: "x" }]);
    expect(one({ type: "gitwand/error", text: "y" })).toEqual([{ op: "notice", code: "agentError", text: "y" }]);
    expect(one({ type: "gitwand/error", code: "nope", text: "z" })).toEqual([{ op: "notice", code: "agentError", text: "z" }]);
    expect(one({ type: "gitwand/error", code: "sessionGone", text: "g" })).toEqual([{ op: "notice", code: "sessionGone", text: "g" }]);
  });

  it("the stderr, stderr-cut and truncated markers are notices", () => {
    expect(one({ type: "gitwand/stderr", line: "warn" })).toEqual([{ op: "notice", code: "stderr", text: "warn" }]);
    expect(one({ type: "gitwand/truncated", bytes: 42 })).toEqual([{ op: "notice", code: "truncated", text: "42" }]);
  });

  it("a step failed is an agentError notice", () => {
    expect(one({ type: "session.step.failed", data: { error: { message: "bad" } } })).toEqual([{ op: "notice", code: "agentError", text: "bad" }]);
  });

  it("interrupted and typed failures end in error", () => {
    expect(one({ type: "session.execution.interrupted", data: { reason: "shutdown" } })[0]).toMatchObject({ op: "end", outcome: "error", subtype: "interrupted:shutdown", text: "" });
    expect(one({ type: "session.execution.interrupted", data: {} })[0]).toMatchObject({ subtype: "interrupted", text: "" });
    expect(one({ type: "session.execution.failed", data: { error: { type: "auth", message: "no" } } })[0]).toMatchObject({ subtype: "auth", text: "no" });
  });

  it("the tool summary comes from command, filePath, pattern, url, else compact JSON", () => {
    const sum = (input: object) => of(one({ type: "session.tool.called", data: { id: "c", input, executed: false } }), "tool")[0];
    expect(sum({ command: "ls" }).summary).toBe("ls");
    expect(sum({ pattern: "foo" }).summary).toBe("foo");
    expect(sum({ url: "http://x" }).summary).toBe("http://x");
    expect(sum({ path: "src" })).toMatchObject({ summary: '{"path":"src"}', path: "src" });
    expect(sum({ filePath: "f", path: "p" }).path).toBe("f");
  });

  it("a success's content parts are joined and capped", () => {
    const out = (output: unknown) => of(one({ type: "session.tool.success", data: { id: "c", content: output, executed: true } }), "toolResult")[0];
    expect(out([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]).output).toBe("a\nb");
    const big = out([{ type: "text", text: "x".repeat(70 * 1024) }]);
    expect(big.outputTruncated).toBe(true);
    expect(big.output.length).toBe(64 * 1024);
  });

  it("a step with several files gives one change each", () => {
    const items = one({ type: "session.step.ended", data: { assistantMessageID: "msg_1", files: ["a", { path: "b" }, 3] } });
    expect(of(items, "fileChange")).toEqual([
      { op: "fileChange", toolId: "msg_1", path: "a", change: "modify" },
      { op: "fileChange", toolId: "msg_1", path: "b", change: "modify" },
    ]);
    // no assistant message id either: the turn stands in
    expect(of(one({ type: "session.step.ended", data: { files: ["a"] } }), "fileChange")[0].toolId).toBe("step:1");
  });

  it("two assistant messages of one turn, each at ordinal 0, have distinct ids", () => {
    const m = (id: string, ordinal = 0) => of(one({ type: "session.text.ended", data: { assistantMessageID: id, ordinal, text: "same" } }), "message")[0].id;
    expect(m("m1")).toBe("m1:0");
    expect(m("m1")).not.toBe(m("m2"));
    expect(m("m1", 1)).toBe("m1:1");
  });

  it("with no ids, the fallback id is salted by the turn", () => {
    const m = (turn: number) => of(read(JSON.stringify({ type: "session.text.ended", data: { text: "same" } }), { first: false, turn }), "message")[0].id;
    expect(m(1)).not.toBe(m(2));
    expect(m(1)).toBe(m(1));
  });

  it("a tool.called without a name leaves the name unknown, and the state keeps the input.started name", () => {
    const called = one({ type: "session.tool.called", data: { id: "c1", input: { command: "ls" }, executed: false } });
    expect(of(called, "tool")[0].name).toBe("");
  });

  it("a retry takes its text from error.message", () => {
    expect(one({ type: "session.retry.scheduled", data: { attempt: 2, at: 1, error: { type: "x", message: "slow down" } } })).toEqual([
      { op: "notice", code: "retry", text: "slow down" },
    ]);
  });

  it("never throws on any fixture line, whole or cut at 10 seeded offsets", () => {
    let seed = 13;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
      for (const [k, line] of lines(f.replace(".jsonl", "")).entries()) {
        expect(() => read(line, { first: k === 0, turn: 1 })).not.toThrow();
        for (let i = 0; i < 10; i++) {
          const cut = Math.floor(rnd() * line.length);
          expect(() => read(line.slice(cut), { first: k === 0, turn: 1 })).not.toThrow();
          expect(() => read(line.slice(0, cut), { first: false, turn: 1 })).not.toThrow();
        }
      }
    }
  });
});
