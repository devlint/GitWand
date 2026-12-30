// Lazy chunk: putting the terminal tabs back after a window reload. Loaded by
// terminalOutput.restoreTerminalSessions once per page, and by whoever adopts
// unclaimed sessions (App.vue, the workspace) through a dynamic import.
import { terminalList, type TerminalSessionInfo } from "../utils/backend";
import { isUnderPath } from "../utils/paths";
import {
  AGENT_KINDS,
  readRecord,
  type SavedTab,
  type TabRecord,
} from "../utils/terminalTabRecord";
import { routeOutput } from "./terminalOutput";
import { useTerminalSessions, defaultTabTitle, type TerminalTab, type TerminalTabType } from "./useTerminalSessions";

/** A backend session's kind as a tab: a run-hook `command` is a read-only shell, a `run:<agent>` a read-only run tab. */
export function typeForKind(kind: string): { type: TerminalTabType; readOnly: boolean; agentSeen?: string } {
  if (AGENT_KINDS.includes(kind)) return { type: kind as TerminalTabType, readOnly: false };
  const run = kind.startsWith("run:") ? kind.slice(4) : "";
  if (AGENT_KINDS.includes(run)) return { type: "run", readOnly: true, agentSeen: run };
  return { type: "shell", readOnly: kind === "command" };
}

export interface RestorePlan {
  /** In record order. */
  claimed: Array<{ scope: string; saved: SavedTab; info: TerminalSessionInfo }>;
  active: Array<{ scope: string; sessionId: number }>;
  /** In id order. */
  unclaimed: TerminalSessionInfo[];
}

/**
 * Recorded and listed: claimed. Recorded, not listed (closed meanwhile):
 * dropped. Listed, not recorded: unclaimed.
 */
export function planRestore(record: TabRecord | null, listed: readonly TerminalSessionInfo[]): RestorePlan {
  const byId = new Map(listed.map((i) => [i.id, i]));
  const taken = new Set<number>();
  const plan: RestorePlan = { claimed: [], active: [], unclaimed: [] };
  for (const entry of record?.scopes ?? []) {
    // sessionStorage is the page's to write, but a damaged entry must not
    // stop the rest: the sessions it held end up unclaimed.
    if (!entry || typeof entry.scope !== "string" || !Array.isArray(entry.tabs)) continue;
    for (const saved of entry.tabs) {
      const info = byId.get(saved?.sessionId);
      // A session listed twice in a damaged record goes to its first tab only.
      if (!info || taken.has(info.id)) continue;
      taken.add(info.id);
      plan.claimed.push({ scope: entry.scope, saved, info });
      if (saved.sessionId === entry.activeSessionId) plan.active.push({ scope: entry.scope, sessionId: info.id });
    }
  }
  plan.unclaimed = listed.filter((i) => !taken.has(i.id)).sort((a, b) => a.id - b.id);
  return plan;
}

export async function runRestore(): Promise<void> {
  const sessions = useTerminalSessions();
  const record = readRecord();
  const plan = planRestore(record, await terminalList());
  for (const { scope } of plan.claimed) {
    const repo = record?.scopes.find((entry) => entry?.scope === scope)?.repo;
    // What was listed meanwhile knows better.
    if (typeof repo === "string" && sessions.repoOf(scope) === scope) sessions.rememberRepo(scope, repo);
  }
  // Started together: each lists its tab at once, so the order is the record's.
  const attached = plan.claimed.map(({ scope, saved, info }) =>
    attachExisting(scope, info, {
      type: saved.type,
      title: saved.title,
      titleManual: saved.titleManual,
      readOnly: saved.readOnly,
      agentSeen: saved.agentSeen,
    }).catch((err) => console.error("[terminal] reattach failed:", err)),
  );
  for (const { scope, sessionId } of plan.active) {
    const tab = sessions.tabsFor(scope).find((t) => t.sessionId === sessionId);
    if (tab) sessions.setActive(scope, tab.id);
  }
  sessions.setUnclaimed(plan.unclaimed);
  await Promise.all(attached);
}

type TabLook = { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean; agentSeen?: unknown };

/** A tab under `scope` for a session the backend holds; `look` null: from its kind. */
export function attachExisting(
  scope: string,
  info: TerminalSessionInfo,
  look?: TabLook | null,
  opts?: { activate?: boolean },
): Promise<TerminalTab> {
  const sessions = useTerminalSessions();
  const l = look ?? (({ type, ...rest }) => ({ type, ...rest, title: defaultTabTitle(type) }))(typeForKind(info.kind));
  return sessions.attachSession(
    scope,
    info,
    l,
    (id, chunk, replay) => {
      routeOutput(id, chunk, replay);
      // Replayed output changed nothing in the repository since it was seen.
      if (!replay) sessions.notifyOutput(scope);
    },
    opts,
  );
}

/** The backend's answer for an id it no longer holds (a string from Tauri, an Error in dev:web). */
function sessionGone(err: unknown): boolean {
  return (typeof err === "string" ? err : (err as Error | null)?.message) === "session not found";
}

// Unclaimed sessions whose attach failed on this page: back in the list for
// the notice, but never adopted automatically again (a pass runs whenever the
// list changes, so a retry would loop). Ids are never reused.
const attachFailed = new Set<number>();

/** Tests only. Kept here, not in the store's reset: the store is main chunk and this module is lazy. */
export function __resetRestoreForTests(): void {
  attachFailed.clear();
}

/**
 * Takes unclaimed session `id` and lists it under `scope`. Null when it is no
 * longer unclaimed, or when the backend no longer holds it (dropped). Any
 * other failure puts it back in the list, still running, and rejects.
 */
export async function attachUnclaimed(
  scope: string,
  id: number,
  opts?: { activate?: boolean },
): Promise<TerminalTab | null> {
  const sessions = useTerminalSessions();
  const info = sessions.takeUnclaimed(id);
  if (!info) return null;
  try {
    const tab = await attachExisting(scope, info, null, opts);
    attachFailed.delete(id);
    return tab;
  } catch (err) {
    if (sessionGone(err)) return null;
    attachFailed.add(id);
    // attachSession has removed the tab it listed: the session is a row again
    // (once: the list may have been set again while the attach ran).
    if (!sessions.unclaimed.value.some((i) => i.id === id)) {
      sessions.setUnclaimed([...sessions.unclaimed.value, info].sort((a, b) => a.id - b.id));
    }
    throw err;
  }
}

/** Takes the unclaimed sessions `pick` accepts and lists them under `scope`. */
export async function adoptUnclaimed(scope: string, pick: (info: TerminalSessionInfo) => boolean): Promise<void> {
  const sessions = useTerminalSessions();
  const picked = sessions.unclaimed.value.filter((i) => !attachFailed.has(i.id) && pick(i));
  await Promise.all(
    picked.map((i) =>
      attachUnclaimed(scope, i.id).catch((err) => console.error("[terminal] adoption attach failed:", err)),
    ),
  );
}

/**
 * The deepest of `roots` that contains `cwd`, or null: with nested open
 * repositories, a session belongs to the innermost one.
 */
export function deepestContaining(cwd: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (isUnderPath(cwd, root) && (best === null || root.length > best.length)) best = root;
  }
  return best;
}
