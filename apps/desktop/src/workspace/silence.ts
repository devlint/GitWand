/**
 * How long a working agent has shown nothing. A duration, never a diagnosis:
 * no notification, nothing in the feed. Checked on the real CLIs (2026-12-30:
 * Claude Code 2.1.358, Codex 0.180, OpenCode 2.4.4, Vibe 3.2.9): each redraws
 * its terminal while it works, whether its model or a command keeps it waiting,
 * and was never silent for more than half a second. Antigravity was not
 * checked and is left out.
 */
import { onScopeDispose, ref, watch } from "vue";
import { lastOutputAt } from "../composables/terminalOutput";
import type { AgentType, TerminalTab } from "../composables/useTerminalSessions";
import { tabAgent } from "./sessionChrome";

const REDRAWS: ReadonlySet<AgentType> = new Set<AgentType>(["claude", "codex", "opencode", "vibe"]);
/** Under this, nothing is said. */
export const SILENCE_MS = 5 * 60_000;
export const TICK_MS = 10_000;
/** A tick this late is a machine that slept, the agent with it: the count starts again. */
export const SLEPT_MS = 2 * 60_000;

/** A turn of an agent known to redraw, in its own terminal (a background run has none). */
function listened(tab: TerminalTab): boolean {
  if (!tab.alive || tab.status !== "working" || tab.type === "run" || tab.type === "setup") return false;
  const agent = tabAgent(tab);
  return agent !== null && REDRAWS.has(agent);
}

/** Whole minutes of silence once past `SILENCE_MS`, else null. */
export function silentMinutes(lastSign: number, now: number): number | null {
  const ms = now - lastSign;
  return ms >= SILENCE_MS ? Math.floor(ms / 60_000) : null;
}

export function useSilence(workingTabs: () => readonly TerminalTab[]) {
  const now = ref(Date.now());
  let from = 0;
  let lastTick = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  function tick() {
    const at = Date.now();
    if (at - lastTick > SLEPT_MS) from = at;
    lastTick = now.value = at;
  }
  function halt() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }
  let on = false;
  /** Nothing ticks behind a hidden window. Back in view, the first tick decides: an agent that works has redrawn by then. */
  function arm() {
    halt();
    if (!on || document.hidden) return;
    lastTick = Date.now();
    timer = setInterval(tick, TICK_MS);
  }
  watch(
    () => workingTabs().some(listened),
    (working) => {
      on = working;
      arm();
    },
    { immediate: true },
  );
  document.addEventListener("visibilitychange", arm);
  onScopeDispose(() => {
    halt();
    document.removeEventListener("visibilitychange", arm);
  });

  /** The silence of a tab, in minutes; null when there is nothing to say. */
  function of(tab: TerminalTab | null): number | null {
    if (!tab || !listened(tab)) return null;
    return silentMinutes(Math.max(from, tab.statusSince, lastOutputAt(tab.id)), now.value);
  }
  /** The longest among a task's tabs. */
  function longest(tabs: readonly TerminalTab[]): number | null {
    return tabs.reduce<number | null>((max, tab) => {
      const n = of(tab);
      return n !== null && (max === null || n > max) ? n : max;
    }, null);
  }
  return { of, longest };
}
