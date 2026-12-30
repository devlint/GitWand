import { watch } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";

/**
 * Remembers when each tab last became its scope's active one (in memory only).
 * Kept here, off the main chunk: it watches the composable instead of living in it.
 */
export function createActiveTracker(
  s: {
    activeTabId(scope: string): number | null;
    tabsFor(scope: string): readonly { id: number }[];
  },
  scopes: () => readonly string[],
): { lastActiveAt(tabId: number): number; stop(): void } {
  const stamps = new Map<number, number>();
  let previous = new Set<number>();
  const stop = watch(
    () => scopes().map((p) => s.activeTabId(p)),
    (ids) => {
      const now = Date.now();
      const current = new Set<number>();
      for (const id of ids) {
        if (id === null) continue;
        current.add(id);
        if (!previous.has(id)) stamps.set(id, now);
      }
      previous = current;
      const open = new Set(scopes().flatMap((p) => s.tabsFor(p).map((t) => t.id)));
      for (const id of stamps.keys()) if (!open.has(id)) stamps.delete(id);
    },
    { immediate: true, flush: "sync" },
  );
  return { lastActiveAt: (id) => stamps.get(id) ?? 0, stop };
}

/** The live agent tab to talk to: active most recently (ties: higher id), else null. */
export function agentTabIn(
  tabs: readonly TerminalTab[],
  lastActiveAt: (id: number) => number,
): TerminalTab | null {
  let best: TerminalTab | null = null;
  for (const tab of tabs) {
    // A run takes messages through its own form, never a terminal paste.
    if (!tab.alive || tab.agentSeen === null || tab.type === "run") continue;
    const at = lastActiveAt(tab.id);
    const was = best ? lastActiveAt(best.id) : 0;
    if (!best || at > was || (at === was && tab.id > best.id)) best = tab;
  }
  return best;
}
