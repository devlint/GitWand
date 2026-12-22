import type { AgentType, TerminalTab, TerminalTabType } from "../composables/useTerminalSessions";

// The page's terminal tabs, kept in sessionStorage so a window reload can put
// them back on the sessions the backend still holds. Main chunk: kept small;
// putting them back is in the lazy composables/terminalRestore.ts.
export const TERMINAL_TABS_KEY = "gitwand-terminal-tabs";

export interface SavedTab {
  sessionId: number;
  type: TerminalTabType;
  title: string;
  titleManual: boolean;
  readOnly: boolean;
  cwd: string;
  /** The agent seen in a shell tab; absent for none (and in older records). */
  agentSeen?: AgentType;
}
export interface SavedScope {
  scope: string;
  /**
   * The repository `scope` is a worktree of; absent for a repository's own
   * folder, and in older records. To group and name only: it opens nothing.
   */
  repo?: string;
  tabs: SavedTab[];
  activeSessionId: number | null;
}
export interface TabRecord { v: 1; scopes: SavedScope[] }

/** `activeByScope` holds tab ids (the store's own map); the record keeps session ids. */
export function buildRecord(
  tabsByScope: ReadonlyMap<string, readonly TerminalTab[]>,
  activeByScope: ReadonlyMap<string, number | null>,
  repoByScope: ReadonlyMap<string, string> = new Map(),
): TabRecord {
  const scopes: SavedScope[] = [];
  for (const [scope, list] of tabsByScope) {
    // A tab still spawning has no session to come back to.
    const kept = list.filter((t) => t.sessionId >= 0);
    if (kept.length === 0) continue;
    const active = kept.find((t) => t.id === activeByScope.get(scope));
    const repo = repoByScope.get(scope);
    scopes.push({
      scope,
      ...(repo !== undefined && repo !== scope ? { repo } : {}),
      tabs: kept.map(({ sessionId, type, title, titleManual, readOnly, cwd, agentSeen }) =>
        ({ sessionId, type, title, titleManual, readOnly, cwd, ...(agentSeen ? { agentSeen } : {}) })),
      activeSessionId: active ? active.sessionId : null,
    });
  }
  return { v: 1, scopes };
}

// Reading `sessionStorage` itself can throw (storage disabled).
export function session(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function writeRecord(record: TabRecord, storage: Pick<Storage, "setItem"> | null = session()): void {
  try {
    storage?.setItem(TERMINAL_TABS_KEY, JSON.stringify(record));
  } catch {
    // Quota or no storage: the tabs simply do not come back after a reload.
  }
}

export function readRecord(storage: Pick<Storage, "getItem"> | null = session()): TabRecord | null {
  try {
    const r = JSON.parse(storage?.getItem(TERMINAL_TABS_KEY) ?? "null");
    return r?.v === 1 && Array.isArray(r.scopes) ? r : null;
  } catch {
    return null;
  }
}

const PANEL_KEY = "gitwand-terminal-panel";

/** Whether the classic terminal panel was open before the reload. */
export function terminalPanelWasOpen(storage: Pick<Storage, "getItem"> | null = session()): boolean {
  try {
    return storage?.getItem(PANEL_KEY) === "1";
  } catch {
    return false;
  }
}

export function rememberTerminalPanel(open: boolean, storage: Pick<Storage, "setItem"> | null = session()): void {
  try {
    storage?.setItem(PANEL_KEY, open ? "1" : "0");
  } catch {
    // No storage: the panel starts closed after a reload.
  }
}

/** The session kinds that are agents (the others are shells). */
export const AGENT_KINDS: readonly string[] = ["claude", "codex", "opencode", "antigravity", "vibe"];
