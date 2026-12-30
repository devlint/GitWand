/**
 * The Vibe stream reader: one line of `vibe -p --output streaming` (the session's JSONL entries),
 * plus GitWand's own `gitwand/*` lines, in; the items the run view draws out. Pure, and it never
 * throws. Entries repeat: an effect is written again each time its state changes (same id), so a
 * `tool` item is an upsert and the entry id is the step id. Paths are left as the model wrote them
 * (`runState` resolves a relative one against the cwd).
 */
import { showControls } from "../../utils/agentPermissions";
import { capOutput, compactJson, isObj, markerNotice, num, oneLine, str, unknownItem, type Json } from "./shared";
import type { RunItem, RunOutcome, RunReader } from "./types";

const TOOL_PREFIX = "file_system.";

/** A message's text blocks, joined as Vibe joins them (`PublicMessageEntry.text`). */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter((t) => t !== "")
    .join("\n\n");
}

function nameOf(kind: string | null, toolName: string): string {
  switch (kind) {
    case "file_read":
      return "read";
    case "file_write":
    case "file_edit":
      return "edit";
    case "shell":
      return "command";
    case "file_search":
      return "search";
    case "web_search":
      return "web search";
    case "web_fetch":
      return "web fetch";
    case "todo":
      return "plan";
    case "subagent":
      return "subagent";
    default:
      return toolName.startsWith(TOOL_PREFIX) ? toolName.slice(TOOL_PREFIX.length) : toolName;
  }
}

/** A fallback id for an entry with none: stable for the same line in the same turn, distinct otherwise. */
function fallbackId(kind: "user" | "assistant" | "effect", turn: number, line: string): string {
  let h = 5381;
  for (let i = 0; i < line.length; i++) h = ((h * 33) ^ line.charCodeAt(i)) >>> 0;
  return kind === "effect" ? `effect:t${turn}:${h.toString(36)}` : `message:t${turn}:${kind}:${h.toString(36)}`;
}

/** The sources of a message the user typed: a turn's instruction, a steer, or none named. */
const USER_SOURCES = new Set([null, "turn_start", "turn_steer"]);

function readMessage(o: Json, turn: number, line: string): RunItem[] {
  // An entry still being written is written again, complete, under the same id: only that one counts.
  if (str(o.generationStatus) === "in_progress") return [];
  const role = str(o.role);
  const text = textOf(o.content);
  if (role === "user") {
    const items: RunItem[] = [
      { op: "start", sessionId: str(o.sessionId), model: null, permissionMode: null, apiKeySource: null, cwd: null, additionalDirs: [] },
    ];
    const source = str(o.source);
    // `harness`: context Vibe added itself (an auto-fix event…), not something the user typed.
    if (!USER_SOURCES.has(source)) return items;
    if (source === "turn_start") items.push({ op: "turnStart" });
    if (text.trim() !== "") items.push({ op: "message", id: str(o.id) ?? fallbackId("user", turn, line), role: "user", text: showControls(text) });
    return items;
  }
  if (role === "assistant") {
    return text.trim() === "" ? [] : [{ op: "message", id: str(o.id) ?? fallbackId("assistant", turn, line), role: "assistant", text: showControls(text) }];
  }
  return [];
}

/**
 * The text a completed tool shows. `outputText` when Vibe wrote one, else the output's own text by
 * kind (`_effect_models.py`): a shell's transcript (`output`, or stdout then stderr), a read's
 * `content`, a search's `matches`, a web search's `answer`, a subagent's `response`; any other
 * output as compact JSON.
 */
function outputOf(state: Json): { output: string; truncated: boolean } {
  const text = str(state.outputText) ?? "";
  if (text !== "") return capOutput(text);
  const out = state.output;
  if (!isObj(out)) return { output: "", truncated: false };
  const ordered = str(out.output);
  if (ordered !== null && ordered !== "") return capOutput(ordered);
  const stdout = str(out.stdout) ?? "";
  const stderr = str(out.stderr) ?? "";
  if (stdout !== "" || stderr !== "") {
    return capOutput(stdout !== "" && stderr !== "" && !stdout.endsWith("\n") ? `${stdout}\n${stderr}` : stdout + stderr);
  }
  for (const key of ["content", "matches", "answer", "response"]) {
    const v = str(out[key]);
    if (v !== null && v !== "") return capOutput(v);
  }
  // A shell that printed nothing: its output is empty, not `{"stdout":"",...}`.
  if (str(out.stdout) !== null) return { output: "", truncated: false };
  return Object.keys(out).length === 0 ? { output: "", truncated: false } : capOutput(compactJson(out));
}

function readEffect(o: Json, turn: number, line: string): RunItem[] {
  // An effect is written again under its id as its state changes; one with no id stands alone.
  const toolId = str(o.id) ?? fallbackId("effect", turn, line);
  const detail = isObj(o.detail) ? o.detail : {};
  const display = isObj(detail.display) ? detail.display : {};
  const input = isObj(detail.input) ? detail.input : {};
  const state = isObj(o.state) ? o.state : {};
  const title = str(o.title) ?? "";
  const toolName = str(detail.toolName) ?? title;
  const kind = str(detail.kind);
  const tool: RunItem = {
    op: "tool",
    toolId,
    name: nameOf(kind, toolName) || "tool",
    summary: oneLine(str(display.summary) ?? title),
    path: str(input.filePath),
  };
  const status = str(state.status);
  const error = isObj(state.error) ? state.error : null;
  const decision = str(state.decision);
  switch (status) {
    case "completed": {
      const skipped = decision === "skip";
      const { output, truncated } = outputOf(state);
      const items: RunItem[] = [tool, { op: "toolResult", toolId, ok: !skipped, output, outputTruncated: truncated, file: null }];
      if (!skipped && (kind === "file_write" || kind === "file_edit")) {
        const out = isObj(state.output) ? state.output : {};
        const path = str(out.filePath) ?? str(out.file) ?? str(input.filePath);
        if (path !== null) items.push({ op: "fileChange", toolId, path, change: out.fileExisted === false ? "add" : "modify" });
      }
      return items;
    }
    case "failed": {
      const message = showControls(str(error?.message) ?? "");
      if (decision === "skip" || str(error?.code) === "tool_denied") {
        return [tool, { op: "denied", toolId, tool: toolName, reason: message }];
      }
      return [tool, { op: "toolResult", toolId, ok: false, output: message, outputTruncated: false, file: null }];
    }
    case "skipped":
      return [tool, { op: "denied", toolId, tool: toolName, reason: showControls(str(state.reason) ?? "") }];
    case "cancelled":
      return [tool, { op: "toolResult", toolId, ok: false, output: showControls(str(state.reason) ?? ""), outputTruncated: false, file: null }];
    default:
      // pending, running, blocked (and anything unnamed): the tool is under way.
      return [tool];
  }
}

function outcomeOf(word: string | null): RunOutcome {
  switch (word) {
    case "finished":
      return "done";
    case "turn_limit":
      return "limit-turns";
    case "price_limit":
      return "limit-budget";
    default:
      return "error";
  }
}

function readEnd(o: Json): RunItem[] {
  const word = str(o.outcome);
  const outcome = outcomeOf(word);
  const usage = isObj(o.usage) ? o.usage : null;
  let tokens = null;
  if (usage && ["input", "output", "cachedInput"].some((k) => num(usage[k]) !== null)) {
    const cached = num(usage.cachedInput) ?? 0;
    tokens = { input: Math.max(0, (num(usage.input) ?? 0) - cached), output: num(usage.output) ?? 0, cacheRead: cached, cacheWrite: 0 };
  }
  return [
    {
      op: "end",
      outcome,
      subtype: word ?? "",
      text: outcome === "error" ? showControls(str(o.error) ?? "") : "",
      turns: num(o.steps),
      durationMs: null,
      costUsd: num(o.costUsd),
      denials: 0,
      tokens,
    },
  ];
}

export const readVibeLine: RunReader = (line, ctx) => {
  try {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      return ctx.first ? [{ op: "notice", code: "cut", text: "" }] : unknownItem(null, line);
    }
    if (!isObj(o)) return unknownItem(null, line);
    const type = str(o.type);
    switch (type) {
      case "gitwand/agent": {
        const login = str(o.login);
        const apiKeySource = login === "subscription" ? "none" : login === "apiKey" ? "apiKey" : null;
        return [{ op: "start", sessionId: null, model: null, permissionMode: null, apiKeySource, cwd: null, additionalDirs: [] }];
      }
      case "message":
        return readMessage(o, ctx.turn, line);
      case "reasoning":
        return [];
      case "effect":
        return readEffect(o, ctx.turn, line);
      case "gitwand/vibe-end":
        return readEnd(o);
      case "gitwand/turn-exit":
        return [{ op: "turnExit", code: num(o.code) }];
      default:
        return markerNotice(type, o) ?? unknownItem(type, line);
    }
  } catch {
    return unknownItem(null, line);
  }
};
