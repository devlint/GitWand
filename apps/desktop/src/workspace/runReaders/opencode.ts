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

/**
 * A tool event's step id: `<assistantMessageID>:<id>`, as a call id is only unique within its
 * message (the backend scopes `gitwand/denied.toolId` the same way); the `id` alone when the message
 * is not named.
 */
function callId(d: Json): string {
  const id = str(d.id);
  if (id === null) return "tool:?";
  const message = str(d.assistantMessageID);
  return message === null ? id : `${message}:${id}`;
}

/** `reasoning` tokens are dropped by design: the run view's `Tokens` has no such field. */
function readUsage(d: Json): RunItem[] {
  const t = isObj(d.tokens) ? d.tokens : null;
  const cache = t && isObj(t.cache) ? t.cache : {};
  const tokens: Tokens | null = t
    ? { input: num(t.input) ?? 0, output: num(t.output) ?? 0, cacheRead: num(cache.read) ?? 0, cacheWrite: num(cache.write) ?? 0 }
    : null;
  return [{ op: "usage", costUsd: num(d.cost), tokens }];
}

function readFiles(d: Json, turn: number): RunItem[] {
  // The event has no id of its own: the assistant message the step belongs to stands for it.
  const toolId = str(d.assistantMessageID) ?? `step:${turn}`;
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

/**
 * Field names follow the `session.*` schemas of OpenCode 2.4.4's OpenAPI document (`data` of each
 * event): text.ended {assistantMessageID, ordinal, text}; tool.input.started {id, name};
 * tool.called {id, input, executed}, with no name; tool.success {id, content[]}; tool.failed {id,
 * error}; step.ended {assistantMessageID, files}; usage.updated {cost, tokens}; retry.scheduled
 * {error, attempt, at}; execution.failed {error}; execution.interrupted {reason}.
 */
function readEvent(type: string, d: Json, ctx: { turn: number }): RunItem[] | null {
  switch (type) {
    case "session.execution.started":
      return [{ op: "turnStart" }];
    case "session.text.ended": {
      const text = str(d.text);
      if (text === null || text.trim() === "") return [];
      // `ordinal` is required by the schema; the salted hash only covers a malformed event.
      const ordinal = num(d.ordinal);
      const owner = str(d.assistantMessageID) ?? str(d.messageID);
      const id = `${owner ?? "message"}:${owner !== null && ordinal !== null ? ordinal : hash(`${ctx.turn}:${text}`)}`;
      return [{ op: "message", id, role: "assistant", text: showControls(text) }];
    }
    case "session.tool.input.started": {
      const name = str(d.name) ?? "tool";
      return [{ op: "tool", toolId: callId(d), name, summary: oneLine(name), path: null }];
    }
    case "session.tool.called": {
      const input = isObj(d.input) ? d.input : {};
      // `tool.called` carries no name: "" says unknown, and the run state keeps the one it has.
      return [{ op: "tool", toolId: callId(d), name: "", summary: summaryOf(input), path: str(input.filePath) ?? str(input.path) }];
    }
    case "session.tool.success": {
      const { output, truncated } = capOutput(outputText(d.content));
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
      return [{ op: "notice", code: "retry", text: showControls(str(isObj(d.error) ? d.error.message : null) ?? "") }];
    case "session.execution.succeeded":
      return [endItem("done", "succeeded", "")];
    case "session.execution.failed": {
      const err = isObj(d.error) ? d.error : {};
      return [endItem("error", str(err.type) ?? "failed", showControls(str(err.message) ?? ""))];
    }
    case "session.execution.interrupted":
      // `reason` is an enum (user, shutdown…), not prose: it rides in the subtype, the view words it.
      return [endItem("error", str(d.reason) === null ? "interrupted" : `interrupted:${str(d.reason)}`, "")];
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
        // A refused prompt starts no turn, so the text tells two instructions of one turn apart.
        return text === null || text.trim() === "" ? [] : [{ op: "message", id: `u${ctx.turn}:${hash(text)}`, role: "user", text: showControls(text) }];
      }
      case "gitwand/limit":
        return str(o.limit) === "turns" ? [endItem("limit-turns", "gitwand/limit", "")] : unknownItem(type, line);
      case "gitwand/idle":
        // After a reconnect OpenCode listed the session as idle: the turn's end went with the old stream.
        return [endItem("done", "gitwand/idle", "")];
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
