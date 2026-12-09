import type { TerminalTab } from "../composables/useTerminalSessions";

/** The live agent tab to talk to: active most recently (ties: higher id), else null. */
export function agentTabIn(tabs: readonly TerminalTab[]): TerminalTab | null {
  let best: TerminalTab | null = null;
  for (const tab of tabs) {
    if (!tab.alive || tab.agentSeen === null) continue;
    const at = tab.lastActiveAt ?? 0;
    const was = best?.lastActiveAt ?? 0;
    if (!best || at > was || (at === was && tab.id > best.id)) best = tab;
  }
  return best;
}
