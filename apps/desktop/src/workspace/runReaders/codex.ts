/**
 * The Codex stream reader: one line of `codex exec --json` (and
 * `codex exec resume --json`), plus GitWand's own `gitwand/*` lines, in; the
 * items the run view draws out. Pure, and it never throws.
 *
 * What the real stream shows (`__fixtures__/codex/README.md`): `thread.started`,
 * `turn.started`; `item.started` / `item.completed` pairs for commands and file
 * changes, with a `status` of `in_progress | completed | failed`; an
 * `agent_message` with a `phase`; `turn.completed` with `usage`. Codex's item
 * ids (`item_0`, …) restart in every process, so a step id is `t<turn>:<id>`.
 * Codex does not echo its prompt: GitWand writes a `gitwand/user` line before
 * each turn, which is read when `ctx.turn` still holds the previous turn's
 * number, hence the id rule below.
 */
import { showControls } from "../../utils/agentPermissions";
import { capOutput, compactJson, isObj, markerNotice, num, oneLine, str, unknownItem, type Json } from "./shared";
import type { RunItem, RunReader } from "./types";

/** `/bin/zsh -lc "X"`, `bash -lc 'X'`, `sh -c X` give `X`. Anything else is the command as is. */
function unwrapShell(command: string): string {
  const m = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]*)$/.exec(command.trim());
  if (!m) return command;
  const rest = m[1].trim();
  const q = rest[0];
  if ((q === '"' || q === "'") && rest.length >= 2 && rest.endsWith(q)) return rest.slice(1, -1);
  return rest;
}

function textOfResult(v: unknown): string {
  if (typeof v === "string") return v;
  if (isObj(v) && Array.isArray(v.content)) {
    const t = v.content.map((b) => (isObj(b) && typeof b.text === "string" ? b.text : "")).filter((s) => s !== "");
    if (t.length > 0) return t.join("\n");
  }
  return v === undefined || v === null ? "" : compactJson(v);
}

function changeOf(kind: unknown): "add" | "modify" | "delete" {
  return kind === "add" ? "add" : kind === "delete" ? "delete" : "modify";
}

function readItem(type: "item.started" | "item.updated" | "item.completed", o: Json, ctx: { turn: number }, line: string): RunItem[] {
  const item = isObj(o.item) ? o.item : null;
  if (!item) return unknownItem(type, line);
  const kind = str(item.type);
  const done = type === "item.completed";
  const toolId = `t${ctx.turn}:${str(item.id) ?? `?${kind ?? ""}`}`;
  switch (kind) {
    case "agent_message": {
      const text = str(item.text);
      if (!done || text === null || text.trim() === "") return [];
      return [{ op: "message", id: toolId, role: "assistant", text: showControls(text) }];
    }
    case "reasoning":
      return [];
    case "command_execution": {
      const command = str(item.command) ?? "";
      const tool: RunItem = { op: "tool", toolId, name: "command", summary: oneLine(unwrapShell(command).split("\n")[0]), path: null };
      if (!done) return [tool];
      const code = item.exit_code;
      const { output, truncated } = capOutput(str(item.aggregated_output) ?? "");
      return [
        tool,
        {
          op: "toolResult",
          toolId,
          ok: item.status === "completed" && (code === 0 || code === null || code === undefined),
          output,
          outputTruncated: truncated,
          file: null,
        },
      ];
    }
    case "file_change": {
      const changes = (Array.isArray(item.changes) ? item.changes : []).filter(isObj);
      const paths = changes.map((c) => str(c.path)).filter((p): p is string => p !== null);
      const tool: RunItem = { op: "tool", toolId, name: "edit", summary: oneLine(paths.join(", ")), path: paths[0] ?? null };
      if (!done) return [tool];
      const ok = item.status === "completed";
      const items: RunItem[] = [tool, { op: "toolResult", toolId, ok, output: "", outputTruncated: false, file: null }];
      if (ok) {
        for (const c of changes) {
          const path = str(c.path);
          if (path !== null) items.push({ op: "fileChange", toolId, path, change: changeOf(c.kind) });
        }
      }
      return items;
    }
    case "mcp_tool_call": {
      const server = str(item.server) ?? "?";
      const tool: RunItem = {
        op: "tool",
        toolId,
        name: "mcp",
        summary: oneLine(`${server}.${str(item.tool) ?? "?"} ${compactJson(item.arguments)}`),
        path: null,
      };
      if (!done) return [tool];
      const err = item.error;
      const { output, truncated } = capOutput(textOfResult(err !== undefined && err !== null ? (isObj(err) ? (str(err.message) ?? err) : err) : item.result));
      return [tool, { op: "toolResult", toolId, ok: item.status === "completed" && (err === undefined || err === null), output, outputTruncated: truncated, file: null }];
    }
    case "web_search": {
      const tool: RunItem = { op: "tool", toolId, name: "web search", summary: oneLine(str(item.query) ?? ""), path: null };
      return done ? [tool, { op: "toolResult", toolId, ok: item.status !== "failed", output: "", outputTruncated: false, file: null }] : [tool];
    }
    case "todo_list": {
      const list = (Array.isArray(item.items) ? item.items : []).filter(isObj);
      const finished = list.filter((i) => i.completed === true).length;
      const tool: RunItem = { op: "tool", toolId, name: "plan", summary: `${finished} of ${list.length} done`, path: null };
      if (!done) return [tool];
      const output = list.map((i) => `${i.completed === true ? "[x]" : "[ ]"} ${str(i.text) ?? ""}`).join("\n");
      const capped = capOutput(output);
      return [tool, { op: "toolResult", toolId, ok: true, output: capped.output, outputTruncated: capped.truncated, file: null }];
    }
    case "error":
      return done ? [{ op: "notice", code: "agentError", text: showControls(str(item.message) ?? "") }] : [];
    default:
      return done ? unknownItem(type, line) : [];
  }
}

function readTurnCompleted(o: Json): RunItem[] {
  const usage = isObj(o.usage) ? o.usage : null;
  const cached = usage ? (num(usage.cached_input_tokens) ?? 0) : 0;
  return [
    {
      op: "end",
      outcome: "done",
      subtype: "turn.completed",
      // The final answer is already a message step.
      text: "",
      turns: null,
      durationMs: null,
      costUsd: null,
      denials: 0,
      // Codex's `input_tokens` includes the cached ones; Claude's does not.
      tokens: usage
        ? {
            input: Math.max(0, (num(usage.input_tokens) ?? 0) - cached),
            output: num(usage.output_tokens) ?? 0,
            cacheRead: cached,
            cacheWrite: num(usage.cache_write_input_tokens) ?? 0,
          }
        : null,
    },
  ];
}

export const readCodexLine: RunReader = (line, ctx) => {
  try {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      if (ctx.first) return [{ op: "notice", code: "cut", text: "" }];
      return unknownItem(null, line);
    }
    if (!isObj(o)) return unknownItem(null, line);
    const type = str(o.type);
    switch (type) {
      case "thread.started":
        return [
          { op: "start", sessionId: str(o.thread_id), model: null, permissionMode: null, apiKeySource: null, cwd: null, additionalDirs: [] },
        ];
      case "turn.started":
        return [{ op: "turnStart" }];
      case "item.started":
      case "item.updated":
      case "item.completed":
        return readItem(type, o, ctx, line);
      case "turn.completed":
        return readTurnCompleted(o);
      case "turn.failed": {
        const err = isObj(o.error) ? o.error : null;
        return [
          { op: "end", outcome: "error", subtype: "turn.failed", text: showControls(str(err?.message) ?? ""), turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null },
        ];
      }
      case "error":
        return [{ op: "notice", code: "agentError", text: showControls(str(o.message) ?? "") }];
      case "gitwand/user": {
        const text = str(o.text);
        // Written before the turn's `turn.started`: `ctx.turn` is still the previous turn's.
        return text === null || text.trim() === "" ? [] : [{ op: "message", id: `t${ctx.turn}:user`, role: "user", text: showControls(text) }];
      }
      case "gitwand/turn-exit":
        return [{ op: "turnExit", code: num(o.code) }];
      case "gitwand/limit":
        return [
          { op: "end", outcome: "limit-steps", subtype: "gitwand/limit", text: "", turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null },
        ];
      default:
        return markerNotice(type, o) ?? unknownItem(type, line);
    }
  } catch {
    return unknownItem(null, line);
  }
};
