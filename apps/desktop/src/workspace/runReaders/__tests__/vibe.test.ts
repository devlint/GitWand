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
