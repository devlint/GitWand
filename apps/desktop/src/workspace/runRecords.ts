/**
 * What survives an app restart of a background run: a small record in
 * localStorage (the agent's session id, the level and limits, the outcome,
 * an 80-character title, never the instruction text) and, in sessionStorage,
 * which backend session a record's tab was (to rebuild the link after a reload).
 * Storage that throws is tolerated: records then live for the page only.
 */
import type { RunAgentId, RunLevel } from "../utils/backend-runs";
import { isRunAgent } from "./runAgents";
import type { exitOutcome } from "./runState";

export const RUNS_KEY = "gitwand-runs";
export const RUN_TABS_KEY = "gitwand-run-tabs";
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_RECORDS = 100;
const CONTINUE_WINDOW_MS = 24 * 3600 * 1000;
const CONTINUE_MAX = 3;

/** What started a run: an Action (the person chose it) or a Bot (an event did). */
export type RunOrigin =
  | { kind: "action"; key: string; source: "repository" | "personal" | "builtin"; name: string }
  | { kind: "bot"; bot: string; botName: string; trigger: "ci-failed"; actionKey: string; prUrl: string; prNumber: number; eventId: string };

const cut = (s: string): string => Array.from(s).slice(0, 200).join("");
const str = (v: unknown): string | null => (typeof v === "string" ? cut(v) : null);

/** null for anything else; every string is cut at 200 code points. */
export function readOrigin(x: unknown): RunOrigin | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  if (o.kind === "action") {
    const key = str(o.key);
    const name = str(o.name);
    if (key === null || name === null) return null;
    if (o.source !== "repository" && o.source !== "personal" && o.source !== "builtin") return null;
    return { kind: "action", key, source: o.source, name };
  }
  if (o.kind === "bot") {
    const bot = str(o.bot);
    const botName = str(o.botName);
    const actionKey = str(o.actionKey);
    const prUrl = str(o.prUrl);
    const eventId = str(o.eventId);
    if (bot === null || botName === null || actionKey === null || prUrl === null || eventId === null) return null;
    if (o.trigger !== "ci-failed") return null;
    if (typeof o.prNumber !== "number" || !Number.isSafeInteger(o.prNumber)) return null;
    return { kind: "bot", bot, botName, trigger: "ci-failed", actionKey, prUrl, prNumber: o.prNumber, eventId };
  }
  return null;
}

export interface RunRecord {
  id: string;
  taskPath: string;
  agent: RunAgentId;
  /** First line of the instruction, 80 characters. */
  title: string;
  level: RunLevel;
  maxTurns: number;
  maxBudgetUsd: number | null;
  startedAt: number;
  /** The agent's own session id: Claude's session, Codex's thread, Vibe's session uuid, OpenCode's `ses_` id. */
  agentSessionId: string | null;
  endedAt: number | null;
  outcome: ReturnType<typeof exitOutcome> | "gitwand-closed" | null;
  turns: number | null;
  costUsd: number | null;
  dismissed: boolean;
  /** What started the run; null: a person, from the run form. */
  origin: RunOrigin | null;
}

type Store = Pick<Storage, "getItem" | "setItem">;

export function runTitle(prompt: string, cap = 80): string {
  const first = prompt.split("\n").find((l) => l.trim() !== "") ?? "";
  const t = first.trim();
  return t.length > cap ? `${t.slice(0, cap - 1)}…` : t;
}

let counter = 0;
function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `run-${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A record stored by slice 2 holds `claudeSessionId`: it is read as `agentSessionId`. */
function migrate(r: unknown): unknown {
  if (!r || typeof r !== "object") return r;
  const o = r as Record<string, unknown>;
  if ("claudeSessionId" in o && !("agentSessionId" in o)) {
    const { claudeSessionId, ...rest } = o;
    return { ...rest, agentSessionId: claudeSessionId };
  }
  return r;
}

function isRecord(r: unknown): r is RunRecord {
  if (!r || typeof r !== "object") return false;
  const o = r as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.taskPath === "string" &&
    isRunAgent(o.agent) &&
    typeof o.startedAt === "number" &&
    (o.level === "read" || o.level === "write")
  );
}

export function createRunRecords(deps: { local: Store; session: Store; now(): number }) {
  let runs: RunRecord[] = [];
  try {
    const raw = JSON.parse(deps.local.getItem(RUNS_KEY) ?? "null");
    if (raw?.v === 1 && Array.isArray(raw.runs)) {
      const stored: unknown[] = raw.runs.map(migrate);
      runs = stored.filter(isRecord).map((r) => ({ ...r, origin: readOrigin((r as { origin?: unknown }).origin) }));
    }
  } catch {
    runs = [];
  }
  let tabs: Record<string, string> = {};
  try {
    const raw = JSON.parse(deps.session.getItem(RUN_TABS_KEY) ?? "null");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) if (typeof v === "string") tabs[k] = v;
    }
  } catch {
    tabs = {};
  }

  function prune(): void {
    const cutoff = deps.now() - MAX_AGE_MS;
    runs = runs
      .filter((r) => (r.endedAt ?? r.startedAt) >= cutoff)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_RECORDS);
  }
  function saveRuns(): void {
    prune();
    try {
      deps.local.setItem(RUNS_KEY, JSON.stringify({ v: 1, runs }));
    } catch {
      // The record then lives for this page only.
    }
  }
  function saveTabs(): void {
    try {
      deps.session.setItem(RUN_TABS_KEY, JSON.stringify(tabs));
    } catch {
      // Same.
    }
  }
  prune();

  return {
    all: (): readonly RunRecord[] => runs,
    add(r: Omit<RunRecord, "id">): RunRecord {
      const rec: RunRecord = { ...r, id: newId() };
      runs.push(rec);
      saveRuns();
      return rec;
    },
    update(id: string, patch: Partial<RunRecord>): void {
      const i = runs.findIndex((r) => r.id === id);
      if (i === -1) return;
      runs[i] = { ...runs[i], ...patch, id };
      saveRuns();
    },
    linkSession(backendId: number, recordId: string): void {
      tabs[String(backendId)] = recordId;
      saveTabs();
    },
    recordForSession(backendId: number): RunRecord | null {
      const id = tabs[String(backendId)];
      return (id !== undefined && runs.find((r) => r.id === id)) || null;
    },
    settleOrphans(liveRecordIds: ReadonlySet<string>): void {
      let changed = false;
      const now = deps.now();
      runs = runs.map((r) => {
        if (r.endedAt !== null || liveRecordIds.has(r.id)) return r;
        changed = true;
        return { ...r, endedAt: now, outcome: "gitwand-closed" as const };
      });
      if (changed) saveRuns();
    },
    continuable(taskPath: string, liveRecordIds: ReadonlySet<string>): RunRecord[] {
      const since = deps.now() - CONTINUE_WINDOW_MS;
      return runs
        .filter(
          (r) =>
            r.taskPath === taskPath &&
            !r.dismissed &&
            r.agentSessionId !== null &&
            !liveRecordIds.has(r.id) &&
            (r.endedAt ?? r.startedAt) >= since,
        )
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, CONTINUE_MAX);
    },
  };
}

export type RunRecords = ReturnType<typeof createRunRecords>;

let shared: RunRecords | null = null;
/** Tests only: the next `sharedRunRecords()` reads the storages again. */
export function __resetRunRecordsForTests(): void {
  shared = null;
}
/** The page's records, on the real storages. */
export function sharedRunRecords(): RunRecords {
  if (!shared) {
    const none: Store = { getItem: () => null, setItem: () => {} };
    const pick = (f: () => Storage): Store => {
      try {
        return f();
      } catch {
        return none;
      }
    };
    shared = createRunRecords({ local: pick(() => localStorage), session: pick(() => sessionStorage), now: Date.now });
  }
  return shared;
}
