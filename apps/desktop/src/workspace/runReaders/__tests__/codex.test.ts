import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readerFor } from "../index";
import type { RunItem } from "../types";

const dir = join(__dirname, "..", "__fixtures__", "codex");
const lines = (name: string) => readFileSync(join(dir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
const read = readerFor("codex");

/** Reads a stream as the store does: `turn` counts the `turnStart` items already read. */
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

describe("codex reader", () => {
  it("spike-read-only: commands, a failed edit, a failed cp, the end", () => {
    const items = readAll("spike-read-only");
    expect(of(items, "start")[0]).toMatchObject({ sessionId: "00000000-0000-4000-8000-000000000001", model: null, permissionMode: null, apiKeySource: null });
    expect(of(items, "turnStart")).toHaveLength(1);
    const messages = of(items, "message");
    expect(messages.map((m) => m.role)).toEqual(["assistant", "assistant"]);
    const tools = of(items, "tool");
    const uniqueTools = [...new Map(tools.map((t) => [t.toolId, t])).values()];
    expect(uniqueTools.map((t) => t.name)).toEqual(["command", "edit", "command"]);
    expect(uniqueTools[0].summary.startsWith("pwd && rg --files")).toBe(true);
    expect(uniqueTools[1]).toMatchObject({ summary: "/repo/world.txt", path: "/repo/world.txt" });
    const results = of(items, "toolResult");
    expect(results.map((r) => r.ok)).toEqual([true, false, false]);
    expect(results[0].output).toContain("bonjour headless");
    expect(of(items, "fileChange")).toHaveLength(0);
    const end = of(items, "end")[0];
    expect(end).toMatchObject({ outcome: "done", subtype: "turn.completed", text: "", costUsd: null });
    expect(end.tokens).toEqual({ input: 5420, output: 422, cacheRead: 47007, cacheWrite: 0 });
  });

  it("write-edit: a completed file change gives a modify", () => {
    const items = readAll("write-edit");
    expect(of(items, "fileChange")).toEqual([{ op: "fileChange", toolId: "t1:item_1", path: "/repo/hello.txt", change: "modify" }]);
    expect(of(items, "turnExit")).toEqual([{ op: "turnExit", code: 0 }]);
  });

  it("an add is an add and a delete is a delete", () => {
    const l = (kind: string) => JSON.stringify({ type: "item.completed", item: { id: "i", type: "file_change", changes: [{ path: "/repo/x", kind }], status: "completed" } });
    expect(of(read(l("add"), { first: false, turn: 1 }), "fileChange")[0].change).toBe("add");
    expect(of(read(l("delete"), { first: false, turn: 1 }), "fileChange")[0].change).toBe("delete");
    expect(of(read(l("whatever"), { first: false, turn: 1 }), "fileChange")[0].change).toBe("modify");
  });

  it("follow-up: two starts on one thread, two user messages, no id collision", () => {
    const items = readAll("follow-up");
    expect(of(items, "start").map((s) => s.sessionId)).toEqual(Array(2).fill("00000000-0000-4000-8000-000000000001"));
    const users = of(items, "message").filter((m) => m.role === "user");
    expect(users.map((m) => m.id)).toEqual(["t0:user", "t1:user"]);
    expect(of(items, "end")).toHaveLength(2);
    expect(of(items, "turnExit")).toHaveLength(2);
    const ids = of(items, "message").map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    const toolIds = of(items, "tool").map((t) => t.toolId);
    expect(toolIds.filter((id) => id.endsWith(":item_0"))).toEqual(expect.arrayContaining(["t1:item_0", "t2:item_0"]));
  });

  it("turn-failed: an error notice, an error end, a turn exit with 1", () => {
    const items = readAll("turn-failed");
    expect(of(items, "notice").find((n) => n.code === "agentError")?.text).toBe("stream disconnected");
    expect(of(items, "end")[0]).toMatchObject({ outcome: "error", subtype: "turn.failed", text: "stream disconnected" });
    expect(of(items, "turnExit")).toEqual([{ op: "turnExit", code: 1 }]);
  });

  it("limit-marker and steps-limit: an end at the step limit, a null exit code", () => {
    for (const name of ["limit-marker", "steps-limit"]) {
      const items = readAll(name);
      expect(of(items, "end")[0]).toMatchObject({ outcome: "limit-steps", subtype: "gitwand/limit" });
      expect(of(items, "turnExit")).toEqual([{ op: "turnExit", code: null }]);
    }
  });

  it("other-items: mcp, web search, a plan upserted three times, nothing for reasoning, an error notice", () => {
    const items = readAll("other-items");
    const tools = of(items, "tool");
    expect(tools.find((t) => t.name === "mcp")?.summary).toBe('server-1.tool-1 {"q":"x"}');
    expect(tools.find((t) => t.name === "web search")?.summary).toBe("codex exec json");
    const plans = tools.filter((t) => t.name === "plan");
    expect(plans.map((p) => p.summary)).toEqual(["0 of 2 done", "1 of 2 done", "2 of 2 done"]);
    expect(new Set(plans.map((p) => p.toolId)).size).toBe(1);
    expect(of(items, "toolResult").find((r) => r.output.includes("[x] a"))?.output).toBe("[x] a\n[x] b");
    expect(of(items, "toolResult").find((r) => r.output === "found")).toBeDefined();
    expect(tools.some((t) => t.summary.includes("thinking about it"))).toBe(false);
    expect(of(items, "notice").find((n) => n.code === "agentError")?.text).toBe("a tool misbehaved");
  });

  it("unknown-and-missing: unknowns, no throw, no tokens", () => {
    const items = readAll("unknown-and-missing");
    expect(of(items, "unknown").map((u) => u.type)).toEqual(["something.new", "item.completed", null]);
    expect(of(items, "message")[0].id).toBe("t0:?agent_message");
    expect(of(items, "end")[0].tokens).toBeNull();
  });

  it("cut-start: the first line is a cut notice", () => {
    const items = readAll("cut-start");
    expect(items[0]).toEqual({ op: "notice", code: "cut", text: "" });
  });

  it("crash-before-thread: the instruction and a stderr notice", () => {
    const items = readAll("crash-before-thread");
    expect(of(items, "message")).toHaveLength(1);
    expect(of(items, "notice")[0]).toMatchObject({ code: "stderr" });
  });

  it("a shell wrapper is unwrapped for the summary", () => {
    const sum = (command: string) =>
      of(read(JSON.stringify({ type: "item.started", item: { id: "i", type: "command_execution", command } }), { first: false, turn: 1 }), "tool")[0].summary;
    expect(sum('/bin/zsh -lc "ls -la"')).toBe("ls -la");
    expect(sum("bash -lc 'git status'")).toBe("git status");
    expect(sum("sh -c ls")).toBe("ls");
    expect(sum("ls\nsecond line")).toBe("ls");
  });

  it("never throws on any fixture line, whole or cut at 10 seeded offsets", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
      for (const line of lines(f.replace(".jsonl", ""))) {
        expect(() => read(line, { first: false, turn: 0 })).not.toThrow();
        for (let k = 0; k < 10; k++) {
          const cut = Math.floor(rnd() * line.length);
          expect(() => read(line.slice(cut), { first: k === 0, turn: 1 })).not.toThrow();
          expect(() => read(line.slice(0, cut), { first: false, turn: 1 })).not.toThrow();
        }
      }
    }
  });
});
