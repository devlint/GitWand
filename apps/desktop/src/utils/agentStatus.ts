import type { AgentType } from "../composables/useTerminalSessions";

export type AgentStatus = "working" | "blocked" | "yourTurn" | "idle" | "exited" | "unknown";
export type StatusSource = "hook" | "title" | "process";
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
}

export interface StatusState {
  status: AgentStatus;
  statusSource: StatusSource | null;
  statusSince: number;
  /** A hook has spoken for this tab: titles may only clear, never set. */
  hooked: boolean;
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

function set(s: StatusState, status: AgentStatus, source: StatusSource | null, now: number, hooked: boolean): StatusState {
  if (s.status === status && s.statusSource === source && s.hooked === hooked) return s;
  return { status, statusSource: source, statusSince: now, hooked };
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
  if (r.status === null) {
    // The agent that set the title is gone (the shell took the title back).
    return s.statusSource === "title" && r.agent === null ? set(s, "unknown", null, now, false) : s;
  }
  return set(s, r.status, "title", now, false);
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
