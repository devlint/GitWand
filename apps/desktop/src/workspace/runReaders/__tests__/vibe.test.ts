import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../index";
import type { RunItem } from "../types";

const dir = join(__dirname, "..", "__fixtures__", "vibe");
const lines = (name: string) => readFileSync(join(dir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
const read = readerFor("vibe");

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
const uniqueTools = (items: RunItem[]) => [...new Map(of(items, "tool").map((t) => [t.toolId, t])).values()];
const end = (name: string) => of(readAll(name), "end")[0];

describe("vibe reader", () => {
  it("spike-accept-edits: start, turn start, messages, a read, an edit and a file add", () => {
    const items = readAll("spike-accept-edits");
    expect(of(items, "start")[0].sessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(of(items, "turnStart")).toHaveLength(1);
    expect(of(items, "message").map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(uniqueTools(items).map((t) => [t.name, t.path])).toEqual([["read", "hello.txt"], ["edit", "world.txt"]]);
    expect(of(items, "toolResult").map((r) => r.ok)).toEqual([true, true]);
    expect(of(items, "fileChange")).toEqual([
      { op: "fileChange", toolId: "effect-308f889f-1047-5a5a-b28f-9afad52f6464", path: "/repo/world.txt", change: "add" },
    ]);
    expect(of(items, "unknown")).toHaveLength(0);
  });

  it("ask-denied: both refusals are denied, with their reasons", () => {
    const denied = of(readAll("ask-denied"), "denied");
    expect(denied.map((d) => [d.tool, d.reason])).toEqual([
      ["shell", "Tool execution denied by approval callback"],
      ["file_system.write_file", "Tool execution denied by approval callback"],
    ]);
    expect(denied.every((d) => d.toolId !== null)).toBe(true);
  });

  it("follow-up: two turn starts, a modify, no duplicate message ids", () => {
    const items = readAll("follow-up");
    expect(of(items, "turnStart")).toHaveLength(2);
    expect(of(items, "fileChange").map((f) => f.change)).toContain("modify");
    const ids = of(items, "message").map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("the limits and the failure end with their outcomes", () => {
    expect(end("turn-limit")).toMatchObject({ outcome: "limit-turns", subtype: "turn_limit" });
    expect(end("price-limit")).toMatchObject({ outcome: "limit-budget", subtype: "price_limit" });
    expect(end("infra-failure")).toMatchObject({ outcome: "error", subtype: "infrastructure_failure" });
    expect(end("infra-failure").text).not.toBe("");
    expect(of(readAll("turn-limit"), "turnExit")).toEqual([{ op: "turnExit", code: 3 }]);
  });

  it("no-export: a turn exit and no end", () => {
    const items = readAll("no-export");
    expect(of(items, "end")).toHaveLength(0);
    expect(of(items, "turnExit")).toEqual([{ op: "turnExit", code: 1 }]);
  });

  it("other-effects: one id written many times stays one tool; states map to items", () => {
    const items = readAll("other-effects");
    const ids = uniqueTools(items).map((t) => t.toolId);
    expect(ids).toHaveLength(8);
    expect(uniqueTools(items).map((t) => t.name)).toEqual(["command", "edit", "command", "command", "plan", "web search", "search", "subagent"]);
    const cancelled = of(items, "toolResult").find((r) => r.toolId === "effect-fixtureJ4");
    expect(cancelled?.ok).toBe(false);
    expect(of(items, "unknown")).toHaveLength(0);
  });

  it("write-run: the login gives apiKeySource none; the end carries tokens and a null cost", () => {
    const items = readAll("write-run");
    expect(of(items, "start")[0]).toMatchObject({ sessionId: null, apiKeySource: "none" });
    expect(of(items, "end")[0]).toEqual({
      op: "end",
      outcome: "done",
      subtype: "finished",
      text: "",
      turns: 3,
      durationMs: null,
      costUsd: null,
      denials: 0,
      tokens: { input: 1200, output: 80, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("an apiKey login, cached tokens and a missing usage", () => {
    expect(of(readAll("price-limit"), "start")[0].apiKeySource).toBe("apiKey");
    expect(end("price-limit").costUsd).not.toBeNull();
    const cached = read(JSON.stringify({ type: "gitwand/vibe-end", outcome: "finished", usage: { input: 100, output: 5, cachedInput: 30 } }), { first: false, turn: 1 });
    expect(of(cached, "end")[0].tokens).toEqual({ input: 70, output: 5, cacheRead: 30, cacheWrite: 0 });
    const none = read(JSON.stringify({ type: "gitwand/vibe-end", outcome: "finished", usage: null }), { first: false, turn: 1 });
    expect(of(none, "end")[0].tokens).toBeNull();
  });

  it("unknown-and-missing: unknown types surface, nothing throws, ids fall back", () => {
    const items = readAll("unknown-and-missing");
    expect(of(items, "unknown").length).toBeGreaterThanOrEqual(3);
    expect(of(items, "end")[0]).toMatchObject({ outcome: "done", turns: null, tokens: null });
  });

  it("cut-start: the first line is a cut notice", () => {
    expect(readAll("cut-start")[0]).toEqual({ op: "notice", code: "cut", text: "" });
  });

  const eff = (state: object, extra: object = {}) =>
    JSON.stringify({ id: "effect-x", type: "effect", title: "shell", detail: { toolName: "shell", kind: "shell", input: { command: "ls" } }, state, ...extra });
  const ctx = { first: false, turn: 1 };

  it("a failed effect that is not a denial is a failed result; a cancelled one too", () => {
    const failed = read(eff({ status: "failed", error: { code: "boom", message: "it broke" } }), ctx);
    expect(of(failed, "denied")).toHaveLength(0);
    expect(of(failed, "toolResult")).toEqual([{ op: "toolResult", toolId: "effect-x", ok: false, output: "it broke", outputTruncated: false, file: null }]);
    const cancelled = read(eff({ status: "cancelled", reason: "user stopped" }), ctx);
    expect(of(cancelled, "tool")).toHaveLength(1);
    expect(of(cancelled, "toolResult")).toEqual([{ op: "toolResult", toolId: "effect-x", ok: false, output: "user stopped", outputTruncated: false, file: null }]);
  });

  it("the stderr, stderr-cut and truncated markers are notices", () => {
    expect(read(JSON.stringify({ type: "gitwand/stderr", line: "warn" }), ctx)).toEqual([{ op: "notice", code: "stderr", text: "warn" }]);
    expect(read(JSON.stringify({ type: "gitwand/stderr-cut" }), ctx)).toEqual([{ op: "notice", code: "stderr-cut", text: "" }]);
    expect(read(JSON.stringify({ type: "gitwand/truncated", bytes: 42 }), ctx)).toEqual([{ op: "notice", code: "truncated", text: "42" }]);
  });

  it("ask-denied: the skipped effect carries its reason", () => {
    const denied = of(readAll("ask-denied"), "denied");
    expect(denied[1].reason).toBe("Tool execution denied by approval callback");
    const skipped = read(eff({ status: "skipped", reason: "nope" }), ctx);
    expect(of(skipped, "denied")).toEqual([{ op: "denied", toolId: "effect-x", tool: "shell", reason: "nope" }]);
  });

  it("a completed tool's output: outputText, stdout, content, compact JSON, capped", () => {
    const out = (state: object) => of(read(eff({ status: "completed", ...state }), ctx), "toolResult")[0];
    expect(out({ outputText: "text", output: { stdout: "no" } }).output).toBe("text");
    expect(out({ outputText: "", output: { stdout: "so" } }).output).toBe("so");
    expect(out({ output: { content: "co" } }).output).toBe("co");
    expect(out({ output: { count: 1 } }).output).toBe('{"count":1}');
    expect(out({}).output).toBe("");
    const big = out({ outputText: "x".repeat(70 * 1024) });
    expect(big.outputTruncated).toBe(true);
    expect(big.output.length).toBe(64 * 1024);
  });

  it("id-less messages get distinct ids", () => {
    const m = (text: string, role = "assistant") => JSON.stringify({ type: "message", role, content: [{ type: "text", text }] });
    const ids = [m("one"), m("two"), m("one", "user")].flatMap((l) => of(read(l, ctx), "message").map((x) => x.id));
    expect(new Set(ids).size).toBe(3);
    const other = of(read(m("one"), { first: false, turn: 2 }), "message")[0].id;
    expect(other).not.toBe(ids[0]);
  });

  it("an empty user message keeps its start and turn start but gives no message", () => {
    const l = JSON.stringify({ id: "u", sessionId: "s1", type: "message", role: "user", source: "turn_start", content: [] });
    const items = read(l, ctx);
    expect(items.map((i) => i.op)).toEqual(["start", "turnStart"]);
  });

  it("an end whose usage has no numeric fields has no tokens", () => {
    const l = JSON.stringify({ type: "gitwand/vibe-end", outcome: "finished", usage: {} });
    expect(of(read(l, ctx), "end")[0].tokens).toBeNull();
  });

  it("never throws on any fixture line, whole or cut at 10 seeded offsets", () => {
    let seed = 11;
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
