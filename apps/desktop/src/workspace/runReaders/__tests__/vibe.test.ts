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

  it("in-progress: an entry written in progress then completed is one step, one turn start", () => {
    const items = readAll("in-progress");
    expect(of(items, "turnStart")).toHaveLength(1);
    const messages = of(items, "message");
    expect(messages.map((m) => [m.role, m.id])).toEqual([
      ["user", "message-userP"],
      ["assistant", "assistant-fixtureP1"],
    ]);
    // the completed text, its blocks joined as Vibe joins them
    expect(messages[1].text).toBe("Hello.\n\nDone.");
    expect(messages.some((m) => m.text === "Hel")).toBe(false);
  });

  it("a harness message is not the user's: no message, no turn start", () => {
    const ctx = { first: false, turn: 1 };
    const msg = (source: string | null) =>
      read(JSON.stringify({ id: "m-x", sessionId: "s", type: "message", role: "user", generationStatus: "completed", source, content: [{ type: "text", text: "context" }] }), ctx);
    expect(of(msg("harness"), "message")).toHaveLength(0);
    expect(of(msg("harness"), "turnStart")).toHaveLength(0);
    expect(of(msg("turn_steer"), "message")).toHaveLength(1);
    expect(of(msg(null), "message")).toHaveLength(1);
    expect(of(msg("turn_start"), "turnStart")).toHaveLength(1);
  });

  it("id-less effects get a distinct id per line", () => {
    const ctx = { first: false, turn: 2 };
    const eff = (cmd: string) =>
      of(read(JSON.stringify({ type: "effect", title: "shell", detail: { kind: "shell", toolName: "shell", input: { command: cmd } }, state: { status: "running" } }), ctx), "tool")[0].toolId;
    expect(eff("ls")).not.toBe(eff("pwd"));
    expect(eff("ls")).toBe(eff("ls"));
    expect(eff("ls")).not.toBe("effect:?");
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

  // The shapes below are Vibe 3.2.4's own (`vibe/app_server/models.py`, `_effect_models.py`,
  // `utils/tool_presentation.py`): field names (camelCase on the wire), the effect states with their
  // required fields, and each kind's input and output. A fixture line that strays from them is a guess.
  const ENTRY = ["id", "sessionId", "turnId", "inputEntryId", "createdAt", "updatedAt", "generationStatus", "relatedEntryId", "type", "title", "detail", "state", "toolCallId"];
  const COMMON = ["decision", "approvalType", "approvalSource"];
  const STATES: Record<string, { allowed: string[]; required: string[] }> = {
    pending: { allowed: ["status"], required: [] },
    running: { allowed: ["status", "outputText"], required: [] },
    blocked: { allowed: ["status", "callbackId", "outputText"], required: ["callbackId"] },
    completed: { allowed: ["status", "output", "outputText", "durationMs", "display", ...COMMON], required: ["display"] },
    failed: { allowed: ["status", "error", "output", "outputText", "durationMs", "display", ...COMMON], required: ["error", "display"] },
    cancelled: { allowed: ["status", "reason", "outputText", "durationMs", "display", ...COMMON], required: ["reason"] },
    skipped: { allowed: ["status", "reason", "display", ...COMMON], required: ["reason", "display"] },
  };
  const KINDS: Record<string, { input: string[]; output: string[]; outputRequired: string[] }> = {
    shell: { input: ["command", "description"], output: ["stdout", "stderr", "output", "truncated"], outputRequired: ["stdout", "stderr"] },
    file_read: { input: ["filePath", "offset", "limit"], output: ["filePath", "content", "numLines", "startLine", "requestedOffset", "requestedLimit", "totalLines", "wasTruncated"], outputRequired: ["filePath", "content", "numLines", "startLine"] },
    file_write: { input: ["filePath", "content"], output: ["filePath", "content", "fileExisted", "previousContent"], outputRequired: ["filePath", "content"] },
    file_edit: { input: ["filePath", "oldString", "newString", "replaceAll"], output: ["file", "oldString", "newString", "occurrences", "previousContent"], outputRequired: ["file"] },
    file_search: { input: ["pattern", "path", "maxMatches"], output: ["matches", "matchCount", "wasTruncated", "parsedMatches"], outputRequired: ["matches", "matchCount", "wasTruncated"] },
    todo: { input: ["action", "todos"], output: ["todos"], outputRequired: [] },
    web_search: { input: ["query"], output: ["query", "answer", "sources"], outputRequired: ["query", "answer"] },
    subagent: { input: ["task", "agent"], output: ["response", "turnsUsed", "completed"], outputRequired: ["response", "turnsUsed", "completed"] },
  };
  const extra = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).filter((k) => !allowed.includes(k));
  const missing = (o: Record<string, unknown>, required: string[]) => required.filter((k) => !(k in o));

  it("every effect line of the fixtures has the shape of Vibe's models", () => {
    const problems: string[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
      for (const [i, line] of lines(f.replace(".jsonl", "")).entries()) {
        let o: Record<string, any>;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type !== "effect" || o.detail === undefined) continue;
        const where = `${f}:${i + 1}`;
        for (const k of extra(o, ENTRY)) problems.push(`${where} entry field ${k}`);
        const st = STATES[o.state?.status];
        if (!st) { problems.push(`${where} state ${o.state?.status}`); continue; }
        for (const k of extra(o.state, st.allowed)) problems.push(`${where} state field ${k}`);
        for (const k of missing(o.state, st.required)) problems.push(`${where} state lacks ${k}`);
        for (const k of extra(o.detail, ["toolName", "display", "kind", "input"])) problems.push(`${where} detail field ${k}`);
        const kind = KINDS[o.detail.kind];
        if (!kind) { problems.push(`${where} kind ${o.detail.kind}`); continue; }
        if (o.detail.input) for (const k of extra(o.detail.input, kind.input)) problems.push(`${where} input field ${k}`);
        const out = o.state.output;
        if (out && typeof out === "object") {
          for (const k of extra(out, kind.output)) problems.push(`${where} output field ${k}`);
          for (const k of missing(out, kind.outputRequired)) problems.push(`${where} output lacks ${k}`);
        }
        if (o.state.error) for (const k of extra(o.state.error, ["message", "code", "details"])) problems.push(`${where} error field ${k}`);
        if (o.state.decision !== undefined && !["execute", "skip"].includes(o.state.decision)) problems.push(`${where} decision ${o.state.decision}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("a file_edit's output names its file `file`, and that path is the file change", () => {
    const l = eff({ status: "completed", output: { file: "/repo/a.txt", oldString: "a", newString: "b", occurrences: [] } }, {
      detail: { toolName: "file_system.edit_file", kind: "file_edit", input: { filePath: "a.txt", oldString: "a", newString: "b" }, display: { summary: "Editing a.txt" } },
    });
    expect(of(read(l, ctx), "fileChange")).toEqual([{ op: "fileChange", toolId: "effect-x", path: "/repo/a.txt", change: "modify" }]);
  });

  it("a completed tool's text per kind: shell transcript, search matches, answer, response", () => {
    const out = (state: object) => of(read(eff({ status: "completed", ...state }), ctx), "toolResult")[0].output;
    expect(out({ output: { stdout: "a\n", stderr: "b", output: "", truncated: false } })).toBe("a\nb");
    expect(out({ output: { stdout: "a", stderr: "b", output: "", truncated: false } })).toBe("a\nb");
    expect(out({ output: { stdout: "a", stderr: "b", output: "ordered", truncated: false } })).toBe("ordered");
    expect(out({ output: { matches: "x.md:1", matchCount: 1, wasTruncated: false } })).toBe("x.md:1");
    expect(out({ output: { query: "q", answer: "an answer", sources: [] } })).toBe("an answer");
    expect(out({ output: { response: "done", turnsUsed: 1, completed: true } })).toBe("done");
    expect(out({ output: { todos: [{ id: "1", content: "c", status: "pending", priority: "medium" }] } })).toContain('"todos"');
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
