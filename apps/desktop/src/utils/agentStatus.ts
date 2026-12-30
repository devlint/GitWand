import type { AgentType } from "../composables/useTerminalSessions";
import type { ProgramState, ProgramStatusRecord } from "./vt/programStatus";

export type AgentStatus = "working" | "blocked" | "yourTurn" | "idle" | "exited" | "unknown";
export type StatusSource = "hook" | "osc" | "title" | "process" | "run";
export type HookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  /** A tool that ran and failed: the agent goes on, as after `PostToolUse`. */
  | "PostToolUseFailure"
  | "PermissionRequest"
  | "Notification"
  | "Stop"
  | "SessionEnd";

export interface AgentHookEvent {
  sessionId: number;
  event: HookEventName;
  toolName?: string;
  notificationType?: string;
  message?: string;
  /** The model the agent says it uses; never a subagent's. */
  model?: string;
  /** The agent's own id of the conversation, what its CLI resumes by. */
  agentSessionId?: string;
}

export interface StatusState {
  status: AgentStatus;
  statusSource: StatusSource | null;
  statusSince: number;
  /** A hook has spoken for this tab: titles may only clear, never set. */
  hooked: boolean;
  /** OSC 7501 has spoken for this tab: titles no longer drive it. A clear without id that empties the records ends it, as does exit. */
  osc: boolean;
}

export interface TitleReading {
  status: "working" | "idle" | "blocked" | null;
  agent: AgentType | null;
}

/** Tools that stop the agent until the user answers. */
const BLOCKING_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * The Notification types that mean "the agent cannot go on without you".
 * Anything else (the idle reminder, auth, completion, an unknown or missing
 * type) changes nothing: if in doubt, no notification.
 */
const BLOCKING_NOTIFICATIONS = new Set([
  "permission_prompt",
  "elicitation_dialog",
  "elicitation_url_dialog",
  "agent_needs_input",
  "worker_permission_prompt",
]);

/** How old a hook status must be before an idle title may clear it. */
export const TITLE_CLEAR_AFTER_MS = 1500;

export function isWaiting(s: AgentStatus): boolean {
  return s === "blocked" || s === "yourTurn";
}

/** The mark a tab shows before its title; null for idle and unknown. */
export function tabMark(status: AgentStatus): "working" | "blocked" | "yourTurn" | "exited" | null {
  return status === "working" || status === "blocked" || status === "yourTurn" || status === "exited" ? status : null;
}

function set(
  s: StatusState,
  status: AgentStatus,
  source: StatusSource | null,
  now: number,
  hooked: boolean,
  osc: boolean = s.osc,
): StatusState {
  if (s.status === status && s.statusSource === source && s.hooked === hooked && s.osc === osc) return s;
  return { status, statusSource: source, statusSince: now, hooked, osc };
}

export function applyHook(s: StatusState, ev: AgentHookEvent, now: number): StatusState {
  if (s.status === "exited") return s;
  switch (ev.event) {
    case "SessionStart":
      return set(s, "idle", "hook", now, true);
    case "UserPromptSubmit":
    case "PostToolUse":
    case "PostToolUseFailure":
      return set(s, "working", "hook", now, true);
    case "PreToolUse":
      return set(s, BLOCKING_TOOLS.has(ev.toolName ?? "") ? "blocked" : "working", "hook", now, true);
    case "Notification":
      return BLOCKING_NOTIFICATIONS.has(ev.notificationType ?? "") ? set(s, "blocked", "hook", now, true) : s;
    case "PermissionRequest":
      return set(s, "blocked", "hook", now, true);
    case "Stop":
      return set(s, "yourTurn", "hook", now, true);
    case "SessionEnd":
      return set(s, "idle", "hook", now, false);
  }
}

/** What a background run's stream line says about the agent: see `applyRun`. */
export type RunReading = "activity" | "toolCall" | "toolDone" | "end";

/**
 * A background run's stream (`runState.applyItems`). The result line is your
 * turn; a tool_result or a denial is working again, even from blocked; an
 * assistant tool call is working, but never clears blocked (it can arrive
 * after the hook's blocked event, the two travel on different channels), and
 * neither does other activity: only the hook pipeline blocks, and only a result
 * of the tool ends it. A status already held is kept, so a hook's `Stop` just
 * before the result does not become a second change.
 */
export function applyRun(s: StatusState, r: RunReading, now: number): StatusState {
  if (s.status === "exited") return s;
  const next: AgentStatus = r === "end" ? "yourTurn" : s.status === "blocked" && r !== "toolDone" ? "blocked" : "working";
  return next === s.status ? s : set(s, next, "run", now, s.hooked);
}

/**
 * `titleChanged`: the title text differs from the previous one seen for this
 * tab (a terminal may send the same title again; that says nothing new).
 */
export function applyTitle(s: StatusState, r: TitleReading, now: number, titleChanged = true): StatusState {
  if (s.status === "exited") return s;
  if (s.hooked) {
    // Hooks own working and the waiting states. An idle title may only clear
    // working or blocked (Esc on a prompt may send no hook), never yourTurn,
    // and only when it is news: a changed title, after the hook status settled.
    if (
      r.status === "idle" &&
      (s.status === "working" || s.status === "blocked") &&
      titleChanged &&
      s.statusSource === "hook" &&
      now - s.statusSince > TITLE_CLEAR_AFTER_MS
    ) {
      return set(s, "idle", "title", now, true);
    }
    return s;
  }
  if (s.osc) return s; // OSC 7501 owns an unhooked tab.
  if (r.status === null) {
    // The agent that set the title is gone (the shell took the title back).
    return s.statusSource === "title" && r.agent === null ? set(s, "unknown", null, now, false) : s;
  }
  return set(s, r.status, "title", now, false);
}

export type OscRecords = Map<string, ProgramStatusRecord>;

/** Keeps the live records of one tab, by id. Mutates `records`. */
export function applyRecord(records: OscRecords, r: ProgramStatusRecord): void {
  if (r.state === "clear") {
    if (r.id === "") records.clear();
    else records.delete(r.id);
    return;
  }
  records.set(r.id, r);
}

export interface OscReading {
  /** null: no live record. */
  status: AgentStatus | null;
  message?: string;
}

const OSC_STRENGTH: Record<"blocked" | "working" | "yourTurn" | "idle", number> = {
  blocked: 3,
  working: 2,
  yourTurn: 1,
  idle: 0,
};

const OSC_STATUS: Record<Exclude<ProgramState, "clear">, "working" | "blocked" | "yourTurn" | "idle"> = {
  working: "working",
  blocked: "blocked",
  done: "yourTurn",
  error: "yourTurn",
  idle: "idle",
};

/** The strongest live record decides: blocked > working > yourTurn > idle. A tie keeps the first record in Map insertion order (a replaced id keeps its position). */
export function readOsc(records: OscRecords): OscReading {
  let best: { status: keyof typeof OSC_STRENGTH; msg?: string } | null = null;
  for (const r of records.values()) {
    if (r.state === "clear") continue;
    const status = OSC_STATUS[r.state];
    if (best === null || OSC_STRENGTH[status] > OSC_STRENGTH[best.status]) best = { status, msg: r.msg };
  }
  if (best === null) return { status: null };
  return best.msg ? { status: best.status, message: best.msg } : { status: best.status };
}

/** The reading of one record alone: what a hooked tab goes by (stored records may be stale). */
export function readOscRecord(r: ProgramStatusRecord): OscReading {
  if (r.state === "clear") return { status: null };
  const status = OSC_STATUS[r.state];
  return r.msg ? { status, message: r.msg } : { status };
}

/**
 * `release`: a clear without id emptied the records, so OSC no longer speaks
 * for the tab (titles may set a status again); the status itself follows the
 * null-reading rule.
 */
export function applyOsc(s: StatusState, reading: OscReading, now: number, release = false): StatusState {
  if (s.status === "exited") return s;
  const osc = !release;
  if (s.hooked) {
    // Hooks own the states; an agent's own report may only resume or clear a
    // blocked or working tab, once the hook status settled.
    if (s.statusSource === "hook" && now - s.statusSince > TITLE_CLEAR_AFTER_MS) {
      if (s.status === "blocked" && (reading.status === "working" || reading.status === null)) {
        return set(s, "working", "osc", now, true, osc);
      }
      if ((s.status === "blocked" || s.status === "working") && reading.status === "idle") {
        return set(s, "idle", "osc", now, true, osc);
      }
    }
    return release ? set(s, s.status, s.statusSource, s.statusSince, true, false) : s;
  }
  if (reading.status === null) {
    // The OSC record that blocked the agent is gone: it is working again.
    if (s.status === "blocked" && s.statusSource === "osc") return set(s, "working", "osc", now, false, osc);
    return release ? set(s, s.status, s.statusSource, s.statusSince, false, false) : s;
  }
  return set(s, reading.status, "osc", now, false, osc);
}

export function agentFromApp(app: string | undefined): AgentType | null {
  switch (app) {
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "opencode":
      return "opencode";
    default:
      return null;
  }
}

export function readTitle(title: string): TitleReading {
  const first = title.codePointAt(0);
  if (first !== undefined) {
    // Spinner frame, then a space, then the title text.
    if (first >= 0x2800 && first <= 0x28ff && title[1] === " ") return { status: "working", agent: "claude" };
    if (first === 0x2733) return { status: "idle", agent: "claude" };
    if (first === 0x270b) return { status: "blocked", agent: "antigravity" };
  }
  return { status: null, agent: null };
}

export function createDeduper(
  windowMs = 250,
): ((ev: AgentHookEvent, now: number) => boolean) & { size(): number } {
  const last = new Map<string, number>();
  const dedupe = (ev: AgentHookEvent, now: number): boolean => {
    const key = `${ev.sessionId}|${ev.event}|${ev.toolName ?? ""}|${ev.notificationType ?? ""}`;
    const prev = last.get(key);
    if (prev !== undefined && now - prev < windowMs) return false;
    // Entries older than the window can no longer suppress anything.
    for (const [k, t] of last) if (now - t >= windowMs) last.delete(k);
    last.set(key, now);
    return true;
  };
  return Object.assign(dedupe, { size: () => last.size });
}
