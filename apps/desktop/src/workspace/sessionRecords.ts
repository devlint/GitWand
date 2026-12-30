/**
 * What survives of an agent's terminal session once its process is gone: a
 * small record in localStorage (which agent, in which task, the agent's own id
 * of the conversation, the tab's title), and in sessionStorage which backend
 * session a record was, to find it again after a reload. Never what was typed.
 * Storage that throws is tolerated: records then live for the page only.
 */
import type { AgentType } from "../composables/useTerminalSessions";
import { AGENT_KINDS } from "../utils/terminalTabRecord";

export const SESSIONS_KEY = "gitwand-agent-sessions";
export const SESSION_TABS_KEY = "gitwand-agent-session-tabs";
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_RECORDS = 100;
const CONTINUE_WINDOW_MS = 24 * 3600 * 1000;
const CONTINUE_MAX = 3;

/** `closed`: its tab was closed while it ran. `gitwand-closed` is found at the next launch, never written at exit. */
export type SessionEnd = "stopped" | "exited" | "failed" | "closed" | "gitwand-closed";
const ENDS: readonly unknown[] = ["stopped", "exited", "failed", "closed", "gitwand-closed"];

/** What restore points know a session by: see `turnCapture`. */
export interface RestoreIdentity {
  key: string;
  startedAtMs: number;
}

export interface SessionRecord {
  id: string;
  taskPath: string;
  agent: AgentType;
  conversationId: string | null;
  title: string;
  startedAt: number;
  endedAt: number | null;
  how: SessionEnd | null;
  dismissed: boolean;
  restore: RestoreIdentity | null;
}

/** What is open in the task now: a conversation already there is not offered. */
export interface LiveSessions {
  records: ReadonlySet<string>;
  conversations: ReadonlySet<string>;
  agents: ReadonlySet<AgentType>;
}

type Store = Pick<Storage, "getItem" | "setItem">;

/**
 * What continues an agent's conversation (`terminalOpen`'s `resume`), null when
 * GitWand cannot. By id where the agent tells it (Claude Code's hooks,
 * OpenCode's status reports). Codex and Vibe tell none: they find the most
 * recent conversation of the folder themselves, which a row says in words.
 */
export function resumeOf(agent: AgentType, conversationId: string | null): string | null {
  if (agent === "claude" || agent === "opencode") return conversationId;
  return agent === "codex" || agent === "vibe" ? "last" : null;
}

/** A tab's title without the agent's spinner or state glyph, 80 characters. */
export function sessionTitle(title: string): string {
  return Array.from(title.replace(/^[^\p{L}\p{N}]+/u, "").trim()).slice(0, 80).join("");
}

function readRecord(x: unknown): SessionRecord | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  if (typeof o.id !== "string" || typeof o.taskPath !== "string" || typeof o.startedAt !== "number") return null;
  if (typeof o.agent !== "string" || !AGENT_KINDS.includes(o.agent)) return null;
  const r = o.restore as Partial<RestoreIdentity> | null | undefined;
  return {
    id: o.id,
    taskPath: o.taskPath,
    agent: o.agent as AgentType,
    conversationId: typeof o.conversationId === "string" ? o.conversationId : null,
    title: typeof o.title === "string" ? sessionTitle(o.title) : "",
    startedAt: o.startedAt,
    endedAt: typeof o.endedAt === "number" ? o.endedAt : null,
    how: ENDS.includes(o.how) ? (o.how as SessionEnd) : null,
    dismissed: o.dismissed === true,
    restore: r && typeof r.key === "string" && typeof r.startedAtMs === "number" ? { key: r.key, startedAtMs: r.startedAtMs } : null,
  };
}

function parse(store: Store, key: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(store.getItem(key) ?? "null");
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createSessionRecords(deps: { local: Store; session: Store; now(): number }) {
  const stored = parse(deps.local, SESSIONS_KEY);
  let entries: SessionRecord[] =
    stored.v === 1 && Array.isArray(stored.entries) ? stored.entries.map(readRecord).filter((r) => r !== null) : [];
  const links = parse(deps.session, SESSION_TABS_KEY);

  function save(): void {
    const cutoff = deps.now() - MAX_AGE_MS;
    entries = entries
      .filter((r) => (r.endedAt ?? r.startedAt) >= cutoff)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_RECORDS);
    try {
      deps.local.setItem(SESSIONS_KEY, JSON.stringify({ v: 1, entries }));
    } catch {
      // The record then lives for this page only.
    }
  }

  return {
    get: (id: string): SessionRecord | null => entries.find((r) => r.id === id) ?? null,
    add(r: Pick<SessionRecord, "taskPath" | "agent" | "conversationId" | "title" | "restore">, sessionId: number): SessionRecord {
      const now = deps.now();
      const rec: SessionRecord = { ...r, id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`, startedAt: now, endedAt: null, how: null, dismissed: false };
      entries.push(rec);
      save();
      links[String(sessionId)] = rec.id;
      try {
        deps.session.setItem(SESSION_TABS_KEY, JSON.stringify(links));
      } catch {
        // Same.
      }
      return rec;
    },
    update(id: string, patch: Partial<Omit<SessionRecord, "id">>): void {
      const i = entries.findIndex((r) => r.id === id);
      if (i === -1) return;
      entries[i] = { ...entries[i], ...patch };
      save();
    },
    /** The running record of a backend session; ids start over with the app, so an ended one is another session's. */
    ofSession(sessionId: number, agent: AgentType): SessionRecord | null {
      const r = entries.find((e) => e.id === links[String(sessionId)]);
      return r && r.agent === agent && r.endedAt === null ? r : null;
    },
    /** After the tabs are back: a record still running with no live session ended with GitWand. */
    settle(isLive: (sessionId: number) => boolean): void {
      const now = deps.now();
      const live = new Set(Object.keys(links).filter((id) => isLive(Number(id))).map((id) => links[id]));
      entries = entries.map((r) => (r.endedAt !== null || live.has(r.id) ? r : { ...r, endedAt: now, how: "gitwand-closed" }));
      save();
    },
    /**
     * The task's conversations that can be continued, latest first. Each shows
     * once, as it last ended: one the user has quit, dismissed or reopened is
     * not offered from an older record.
     */
    continuable(taskPath: string, live: LiveSessions): SessionRecord[] {
      const since = deps.now() - CONTINUE_WINDOW_MS;
      const seen = new Set<string>();
      return entries
        .filter((r) => r.taskPath === taskPath)
        .sort((a, b) => (b.endedAt ?? Infinity) - (a.endedAt ?? Infinity) || b.startedAt - a.startedAt)
        .filter((r) => {
          const resume = resumeOf(r.agent, r.conversationId);
          if (resume === null) return false;
          const key = `${r.agent}:${resume}`;
          if (seen.has(key)) return false;
          seen.add(key);
          if (resume === "last" ? live.agents.has(r.agent) : live.conversations.has(resume)) return false;
          return r.endedAt !== null && r.endedAt >= since && r.how !== "exited" && !r.dismissed && !live.records.has(r.id);
        })
        .slice(0, CONTINUE_MAX);
    },
  };
}

export type SessionRecords = ReturnType<typeof createSessionRecords>;
