/**
 * The Claude Code stream reader: one line of
 * `claude -p --output-format stream-json --verbose --replay-user-messages`
 * (plus GitWand's own `gitwand/*` marker lines) in, the items the run view
 * draws out. Pure, and it never throws: whatever a line holds, the result is
 * a list, possibly an `unknown` item.
 *
 * What the real streams show (see `__fixtures__/claude/README.md`):
 * every turn begins with a `system/init`; the instruction and each follow-up
 * come back as `user` lines; an Edit's `tool_use_result` has no `type`, only
 * `filePath` and `structuredPatch`.
 */
import { showControls } from "../../utils/agentPermissions";
import { capOutput, compactJson, isObj, markerNotice, num, oneLine, str, unknownItem, type Json } from "./shared";
import type { RunItem, RunOutcome, RunReader } from "./types";

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

function toolSummary(name: string, input: unknown): { summary: string; path: string | null } {
  const i = isObj(input) ? input : {};
  if (FILE_TOOLS.has(name)) {
    const p = str(i.file_path) ?? str(i.notebook_path);
    if (p !== null) return { summary: oneLine(p), path: p };
  }
  if (name === "Bash") {
    const cmd = str(i.command);
    if (cmd !== null) return { summary: oneLine(cmd.split("\n")[0]), path: null };
  }
  const pick =
    name === "Glob" || name === "Grep"
      ? str(i.pattern)
      : name === "WebFetch"
        ? str(i.url)
        : name === "WebSearch"
          ? str(i.query)
          : name === "Task" || name === "Agent"
            ? str(i.description)
            : null;
  if (pick !== null) return { summary: oneLine(pick), path: null };
  return { summary: oneLine(`${name} ${compactJson(input)}`), path: null };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : isObj(b) && typeof b.text === "string" ? b.text : ""))
      .filter((s) => s !== "")
      .join("\n");
  }
  return "";
}

/** The file a tool result changed, if it changed one. */
function changedFile(result: unknown, isError: boolean): { path: string; change: "add" | "modify" } | null {
  if (isError || !isObj(result)) return null;
  const path = str(result.filePath);
  if (path === null) return null;
  if (result.type === "create") return { path, change: "add" };
  if (result.type === "update") return { path, change: "modify" };
  // An Edit's result carries no `type`: a structured patch is what marks the change.
  if (result.type === undefined && Array.isArray(result.structuredPatch)) return { path, change: "modify" };
  return null;
}

function readAssistant(o: Json): RunItem[] {
  const message = isObj(o.message) ? o.message : null;
  if (!message || !Array.isArray(message.content)) return [];
  const msgId = str(message.id) ?? str(o.uuid) ?? "assistant";
  const items: RunItem[] = [];
  message.content.forEach((b, index) => {
    if (!isObj(b)) return;
    if (b.type === "text") {
      const text = str(b.text);
      if (text !== null && text.trim() !== "") {
        items.push({ op: "message", id: `${msgId}:${index}`, role: "assistant", text: showControls(text) });
      }
    } else if (b.type === "tool_use") {
      const name = str(b.name) ?? "tool";
      const { summary, path } = toolSummary(name, b.input);
      items.push({ op: "tool", toolId: str(b.id) ?? `${msgId}:${index}`, name: oneLine(name, 80), summary, path });
    }
    // `thinking` and anything else a turn holds: nothing to draw.
  });
  return items;
}

function readUser(o: Json): RunItem[] {
  const message = isObj(o.message) ? o.message : null;
  if (!message) return [];
  const uid = str(o.uuid) ?? "user";
  const content = message.content;
  if (typeof content === "string") {
    return content.trim() === "" ? [] : [{ op: "message", id: `user:${uid}`, role: "user", text: showControls(content) }];
  }
  if (!Array.isArray(content)) return [];
  const items: RunItem[] = [];
  content.forEach((b, index) => {
    if (!isObj(b)) return;
    if (b.type === "text") {
      const text = str(b.text);
      if (text !== null && text.trim() !== "") {
        items.push({ op: "message", id: `user:${uid}:${index}`, role: "user", text: showControls(text) });
      }
    } else if (b.type === "tool_result") {
      const ok = b.is_error !== true;
      const { output, truncated } = capOutput(textOf(b.content));
      items.push({
        op: "toolResult",
        toolId: str(b.tool_use_id) ?? "",
        ok,
        output,
        outputTruncated: truncated,
        file: changedFile(o.tool_use_result, !ok),
      });
    }
  });
  return items;
}

function outcomeOf(subtype: string, isError: boolean): RunOutcome {
  if (subtype === "success" && !isError) return "done";
  if (subtype === "error_max_turns") return "limit-turns";
  if (subtype === "error_max_budget_usd") return "limit-budget";
  return "error";
}

function readResult(o: Json): RunItem[] {
  const subtype = str(o.subtype) ?? "";
  const usage = isObj(o.usage) ? o.usage : null;
  return [
    {
      op: "end",
      outcome: outcomeOf(subtype, o.is_error === true),
      subtype,
      text: showControls(str(o.result) ?? ""),
      turns: num(o.num_turns),
      durationMs: num(o.duration_ms),
      costUsd: num(o.total_cost_usd),
      denials: Array.isArray(o.permission_denials) ? o.permission_denials.length : 0,
      tokens: usage
        ? {
            input: num(usage.input_tokens) ?? 0,
            output: num(usage.output_tokens) ?? 0,
            cacheRead: num(usage.cache_read_input_tokens) ?? 0,
            cacheWrite: num(usage.cache_creation_input_tokens) ?? 0,
          }
        : null,
    },
  ];
}

function readRateLimit(o: Json): RunItem[] {
  const info = isObj(o.rate_limit_info) ? o.rate_limit_info : null;
  if (!info) return [];
  const window = str(info.rateLimitType);
  const windows = isObj(info.unifiedWindows) ? info.unifiedWindows : {};
  const w = window !== null && isObj(windows[window]) ? (windows[window] as Json) : null;
  return [{ op: "rateLimit", window, utilization: w ? num(w.utilization) : null, status: str(info.status) }];
}

export const readClaudeLine: RunReader = (line, ctx) => {
  try {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      // The first line of a replay that started mid-line is the tail of a JSON line.
      if (ctx.first) return [{ op: "notice", code: "cut", text: "" }];
      return unknownItem(null, line);
    }
    if (!isObj(o)) return unknownItem(null, line);
    const type = str(o.type);
    switch (type) {
      case "system": {
        const subtype = str(o.subtype);
        if (subtype === "init") {
          return [
            {
              op: "start",
              sessionId: str(o.session_id),
              model: str(o.model),
              permissionMode: str(o.permissionMode),
              apiKeySource: str(o.apiKeySource),
              cwd: str(o.cwd),
              additionalDirs: Array.isArray(o.additional_directories)
                ? o.additional_directories.filter((d): d is string => typeof d === "string")
                : [],
            },
          ];
        }
        if (subtype === "permission_denied") {
          return [
            {
              op: "denied",
              toolId: str(o.tool_use_id),
              tool: oneLine(str(o.tool_name) ?? "tool", 80),
              reason: showControls(str(o.decision_reason) ?? str(o.message) ?? ""),
            },
          ];
        }
        // hook_*, commands_changed and the other bookkeeping lines: nothing to draw.
        return [];
      }
      case "assistant":
        return readAssistant(o);
      case "user":
        return readUser(o);
      case "rate_limit_event":
        return readRateLimit(o);
      case "result":
        return readResult(o);
      default:
        return markerNotice(type, o) ?? unknownItem(type, line);
    }
  } catch {
    // The contract: never throws.
    return unknownItem(null, line);
  }
};
