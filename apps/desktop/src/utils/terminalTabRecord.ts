import type { TerminalTab, TerminalTabType } from "../composables/useTerminalSessions";

// The page's terminal tabs, kept in sessionStorage so a window reload can put
// them back on the sessions the backend still holds. Main chunk: kept small.
export const TERMINAL_TABS_KEY = "gitwand-terminal-tabs";

export interface SavedTab {
  sessionId: number;
  type: TerminalTabType;
  title: string;
  titleManual: boolean;
  readOnly: boolean;
  cwd: string;
}
export interface SavedScope { scope: string; tabs: SavedTab[]; activeSessionId: number | null }
export interface TabRecord { v: 1; scopes: SavedScope[] }

/** `activeByScope` holds tab ids (the store's own map); the record keeps session ids. */
export function buildRecord(
  tabsByScope: ReadonlyMap<string, readonly TerminalTab[]>,
  activeByScope: ReadonlyMap<string, number | null>,
): TabRecord {
  const scopes: SavedScope[] = [];
  for (const [scope, list] of tabsByScope) {
    // A tab still spawning has no session to come back to.
    const kept = list.filter((t) => t.sessionId >= 0);
    if (kept.length === 0) continue;
    const active = kept.find((t) => t.id === activeByScope.get(scope));
    scopes.push({
      scope,
      tabs: kept.map(({ sessionId, type, title, titleManual, readOnly, cwd }) =>
        ({ sessionId, type, title, titleManual, readOnly, cwd })),
      activeSessionId: active ? active.sessionId : null,
    });
  }
  return { v: 1, scopes };
}

// Reading `sessionStorage` itself can throw (storage disabled).
function session(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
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

export function writeRecord(record: TabRecord, storage: Pick<Storage, "setItem"> | null = session()): void {
  try {
    storage?.setItem(TERMINAL_TABS_KEY, JSON.stringify(record));
  } catch {
    // Quota or no storage: the tabs simply do not come back after a reload.
  }
}

export const AGENT_KINDS: readonly string[] = ["claude", "codex", "opencode", "antigravity"];

/** A backend session's kind as a tab: a run-hook `command` is a read-only shell. */
export function typeForKind(kind: string): { type: TerminalTabType; readOnly: boolean } {
  if (AGENT_KINDS.includes(kind)) return { type: kind as TerminalTabType, readOnly: false };
  return { type: "shell", readOnly: kind === "command" };
}
