// Lazy chunk: putting the terminal tabs back after a window reload. Loaded by
// terminalOutput.restoreTerminalSessions once per page, and by whoever adopts
// unclaimed sessions (App.vue, the workspace) through a dynamic import.
import { terminalList, type TerminalSessionInfo } from "../utils/backend";
import { isUnderPath } from "../utils/paths";
import {
  AGENT_KINDS,
  TERMINAL_TABS_KEY,
  session,
  type SavedTab,
  type TabRecord,
} from "../utils/terminalTabRecord";
import { routeOutput } from "./terminalOutput";
import { useTerminalSessions, defaultTabTitle, type TerminalTab, type TerminalTabType } from "./useTerminalSessions";

export function readRecord(storage: Pick<Storage, "getItem"> | null = session()): TabRecord | null {
  try {
    const r = JSON.parse(storage?.getItem(TERMINAL_TABS_KEY) ?? "null");
    return r?.v === 1 && Array.isArray(r.scopes) ? r : null;
  } catch {
    return null;
  }
}

/** A backend session's kind as a tab: a run-hook `command` is a read-only shell. */
export function typeForKind(kind: string): { type: TerminalTabType; readOnly: boolean } {
  if (AGENT_KINDS.includes(kind)) return { type: kind as TerminalTabType, readOnly: false };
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
  const plan = planRestore(readRecord(), await terminalList());
  // Started together: each lists its tab at once, so the order is the record's.
  const attached = plan.claimed.map(({ scope, saved, info }) =>
    attachExisting(scope, info, {
      type: saved.type,
      title: saved.title,
      titleManual: saved.titleManual,
      readOnly: saved.readOnly,
    }).catch((err) => console.error("[terminal] reattach failed:", err)),
  );
  for (const { scope, sessionId } of plan.active) {
    const tab = sessions.tabsFor(scope).find((t) => t.sessionId === sessionId);
    if (tab) sessions.setActive(scope, tab.id);
  }
  sessions.setUnclaimed(plan.unclaimed);
  await Promise.all(attached);
}

type TabLook = { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean };

/** A tab under `scope` for a session the backend holds; `look` null: from its kind. */
export function attachExisting(
  scope: string,
  info: TerminalSessionInfo,
  look?: TabLook | null,
  opts?: { activate?: boolean },
): Promise<TerminalTab> {
  const sessions = useTerminalSessions();
  const l = look ?? (({ type, readOnly }) => ({ type, readOnly, title: defaultTabTitle(type) }))(typeForKind(info.kind));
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

/** Takes the unclaimed sessions `pick` accepts and lists them under `scope`. */
export async function adoptUnclaimed(scope: string, pick: (info: TerminalSessionInfo) => boolean): Promise<void> {
  const sessions = useTerminalSessions();
  const picked = sessions.unclaimed.value.filter(pick);
  await Promise.all(
    picked.map((i) => {
      const info = sessions.takeUnclaimed(i.id);
      // A session gone meanwhile leaves no tab (attachSession removes it).
      return info ? attachExisting(scope, info).catch(() => {}) : undefined;
    }),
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
