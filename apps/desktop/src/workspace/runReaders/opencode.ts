/**
 * The OpenCode stream reader: one line of a run's buffer in, the items the run view draws out. A
 * line is `{type, data}` for an event OpenCode's server sent (GitWand's filter and the removal of
 * `location` already done), or one of GitWand's own `gitwand/*` lines. Pure, and it never throws.
 * Events carry no ids for the steps the view needs, so a few ids are made up (see `messageId`,
 * `stepId`); usage is cumulative for the session.
 */
import { showControls } from "../../utils/agentPermissions";
import { capOutput, compactJson, isObj, markerNotice, num, oneLine, str, unknownItem, type Json } from "./shared";
import type { RunItem, RunReader, Tokens } from "./types";

type NoticeItem = Extract<RunItem, { op: "notice" }>;

/** A short stable hash, to tell two texts of one message apart without reader state. */
function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function endItem(outcome: "done" | "limit-turns" | "error", subtype: string, text: string): RunItem {
  return { op: "end", outcome, subtype, text, turns: null, durationMs: null, costUsd: null, denials: 0, tokens: null };
}

function summaryOf(input: Json): string {
  for (const key of ["command", "filePath", "pattern", "url"]) {
    const v = str(input[key]);
    if (v !== null && v !== "") return oneLine(v);
  }
  return oneLine(compactJson(input));
}

/** The text of a tool's output: a string, or a list of content parts whose text is joined. */
function outputText(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .filter((t) => t !== "")
      .join("\n");
  }
  if (isObj(v)) {
    const content = outputText(v.content);
    return content !== "" ? content : str(v.text) ?? compactJson(v);
  }
  return "";
}

const callId = (d: Json) => str(d.callID) ?? str(d.id) ?? "tool:?";

function readUsage(d: Json): RunItem[] {
  const t = isObj(d.tokens) ? d.tokens : null;
  const cache = t && isObj(t.cache) ? t.cache : {};
  const tokens: Tokens | null = t
    ? { input: num(t.input) ?? 0, output: num(t.output) ?? 0, cacheRead: num(cache.read) ?? 0, cacheWrite: num(cache.write) ?? 0 }
    : null;
  return [{ op: "usage", costUsd: num(d.cost), tokens }];
}

function readFiles(d: Json, turn: number): RunItem[] {
  const toolId = str(d.stepID) ?? str(d.id) ?? `step:${turn}`;
  const files = Array.isArray(d.files) ? d.files : [];
  const items: RunItem[] = [];
  for (const f of files) {
    const path = typeof f === "string" ? f : isObj(f) ? str(f.path) ?? str(f.file) : null;
    if (path !== null && path !== "") items.push({ op: "fileChange", toolId, path, change: "modify" });
  }
  return items;
}

function readError(o: Json): RunItem[] {
  const text = showControls(str(o.text) ?? "");
  const code = str(o.code);
  const notice: NoticeItem["code"] = code === "serverStart" || code === "sessionGone" ? code : "agentError";
  return [{ op: "notice", code: notice, text }];
}

function readEvent(type: string, d: Json, ctx: { turn: number }): RunItem[] | null {
  switch (type) {
    case "session.execution.started":
      return [{ op: "turnStart" }];
    case "session.text.ended": {
      const text = str(d.text);
      if (text === null || text.trim() === "") return [];
      const ordinal = num(d.ordinal) ?? num(d.index);
      return [{ op: "message", id: `${str(d.messageID) ?? "message"}:${ordinal ?? hash(text)}`, role: "assistant", text: showControls(text) }];
    }
    case "session.tool.input.started": {
      const name = str(d.name) ?? "tool";
      return [{ op: "tool", toolId: callId(d), name, summary: oneLine(name), path: null }];
    }
    case "session.tool.called": {
      const input = isObj(d.input) ? d.input : {};
      return [{ op: "tool", toolId: callId(d), name: str(d.name) ?? "tool", summary: summaryOf(input), path: str(input.filePath) ?? str(input.path) }];
    }
    case "session.tool.success": {
      const { output, truncated } = capOutput(outputText(d.output ?? d.content));
      return [{ op: "toolResult", toolId: callId(d), ok: true, output, outputTruncated: truncated, file: null }];
    }
    case "session.tool.failed": {
      const err = isObj(d.error) ? d.error : {};
      return [{ op: "toolResult", toolId: callId(d), ok: false, output: showControls(str(err.message) ?? ""), outputTruncated: false, file: null }];
    }
    case "session.step.ended":
      return readFiles(d, ctx.turn);
    case "session.step.failed": {
      const err = isObj(d.error) ? d.error : {};
      return [{ op: "notice", code: "agentError", text: showControls(str(err.message) ?? "") }];
    }
    case "session.usage.updated":
      return readUsage(d);
    case "session.retry.scheduled":
      return [{ op: "notice", code: "retry", text: showControls(str(d.message) ?? "") }];
    case "session.execution.succeeded":
      return [endItem("done", "succeeded", "")];
    case "session.execution.failed": {
      const err = isObj(d.error) ? d.error : {};
      return [endItem("error", str(err.type) ?? "failed", showControls(str(err.message) ?? ""))];
    }
    case "session.execution.interrupted":
      return [endItem("error", "interrupted", showControls(str(d.reason) ?? ""))];
    default:
      return null;
  }
}

export const readOpencodeLine: RunReader = (line, ctx) => {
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
      case "gitwand/agent":
        return [{ op: "start", sessionId: null, model: null, permissionMode: null, apiKeySource: null, cwd: null, additionalDirs: [] }];
      case "gitwand/session":
        return [{ op: "start", sessionId: str(o.sessionId), model: null, permissionMode: null, apiKeySource: null, cwd: null, additionalDirs: [] }];
      case "gitwand/user": {
        const text = str(o.text);
        // Written before the turn's `session.execution.started`: `ctx.turn` is still the previous turn's.
        return text === null || text.trim() === "" ? [] : [{ op: "message", id: `u${ctx.turn}`, role: "user", text: showControls(text) }];
      }
      case "gitwand/limit":
        return str(o.limit) === "turns" ? [endItem("limit-turns", "gitwand/limit", "")] : unknownItem(type, line);
      case "gitwand/denied":
        return [{ op: "denied", toolId: str(o.toolId), tool: str(o.tool) ?? "", reason: showControls(str(o.reason) ?? "") }];
      case "gitwand/error":
        return readError(o);
      default: {
        const marker = markerNotice(type, o);
        if (marker) return marker;
        const items = type === null ? null : readEvent(type, isObj(o.data) ? o.data : {}, ctx);
        return items ?? unknownItem(type, line);
      }
    }
  } catch {
    return unknownItem(null, line);
  }
};
