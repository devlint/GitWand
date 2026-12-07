// Lazy chunk: the restore planner and runner, loaded by
// terminalOutput.restoreTerminalSessions once per page.
import { terminalList, type TerminalSessionInfo } from "../utils/backend";
import { readRecord, type SavedTab, type TabRecord } from "../utils/terminalTabRecord";
import { attachExisting } from "./terminalOutput";
import { useTerminalSessions } from "./useTerminalSessions";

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
  for (const { scope, tabs, activeSessionId } of record?.scopes ?? []) {
    for (const saved of tabs) {
      const info = byId.get(saved.sessionId);
      // A session listed twice in a damaged record goes to its first tab only.
      if (!info || taken.has(info.id)) continue;
      taken.add(info.id);
      plan.claimed.push({ scope, saved, info });
      if (saved.sessionId === activeSessionId) plan.active.push({ scope, sessionId: info.id });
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
