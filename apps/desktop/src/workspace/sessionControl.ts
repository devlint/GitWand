/**
 * Interrupt and Stop on an agent's session, from the status bar, the task row
 * and the palette. Interrupt sends the agent's own key: the turn ends, the
 * agent stays. Stop ends its process and keeps the tab.
 */
import { onScopeDispose, shallowReactive, watch } from "vue";
import type { AgentType, TerminalTab } from "../composables/useTerminalSessions";
import { tw, twCount } from "../utils/workspaceStrings";
import { agentFactsOf } from "./agentFacts";
import { tabAgent } from "./sessionChrome";
import type { ConfirmOptions } from "./useConfirmDialog";

/**
 * The key that ends the turn in progress. Only the agents it was checked for:
 * the others get no Interrupt. Never Ctrl+C, which quits some on a second press.
 */
const INTERRUPT_KEY: Partial<Record<AgentType, string>> = { claude: "\x1b" };

/** How long the agent has to leave its turn before the interface says it did not react. */
export const NO_REACTION_MS = 5000;
/** How long Stop waits after the interrupt, so the agent records an interrupted turn, not a cut one. */
export const STOP_WAIT_MS = 2000;

/** Whether the turn can be interrupted now; null when this tab has no Interrupt at all. */
export type InterruptState = "ready" | "idle" | "blocked";

function interruptKey(tab: TerminalTab): string | null {
  const agent = tab.type === "run" || tab.type === "setup" ? null : tabAgent(tab);
  return (agent && INTERRUPT_KEY[agent]) ?? null;
}

export function interruptState(tab: TerminalTab): InterruptState | null {
  if (!tab.alive || tab.sessionId < 0 || interruptKey(tab) === null) return null;
  return tab.status === "working" ? "ready" : tab.status === "blocked" ? "blocked" : "idle";
}

/** Only a session GitWand started as an agent: stopping a shell where one was typed would take the shell. */
export function canStop(tab: TerminalTab): boolean {
  return tab.alive && tab.sessionId >= 0 && tab.type !== "shell" && tab.type !== "setup";
}

/** The status bar's controls for its tab; a control the tab cannot have is null (not drawn). */
export interface SessionControls {
  /** `why`: the reason it cannot run now, "" when it can. */
  interrupt: { why: string } | null;
  stop: { busy: boolean } | null;
  /** One sentence under the bar: the agent did not react, or how to continue one that was stopped. */
  line: string;
}

/** What a task's "…" menu and the palette offer: how many agents each would act on. */
export interface TaskControls {
  interrupt: number;
  stop: number;
}

export function taskControls(tabs: readonly TerminalTab[]): TaskControls {
  return {
    interrupt: tabs.filter((t) => interruptState(t) === "ready").length,
    stop: tabs.filter(canStop).length,
  };
}

export interface SessionControlDeps {
  write(sessionId: number, data: string): Promise<void>;
  stopTerminal(sessionId: number): Promise<void>;
  stopRun(tab: TerminalTab): Promise<void>;
  confirm(o: ConfirmOptions): Promise<boolean>;
  agentName(tab: TerminalTab): string;
  report(message: string): void;
}

/** Only Claude Code's id is known (its hooks carry it); it was checked where it was read. */
function resumeCommand(tab: TerminalTab): string | null {
  const id = agentFactsOf(tab).conversationId;
  return id === null ? null : `claude --resume ${id}`;
}

const messageOf = (err: unknown) => (err as { message?: string })?.message ?? String(err);

/** Resolves once the tab's turn is over (or the tab ended), or after `ms`. */
function turnOver(tab: TerminalTab, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let off = () => {};
    const done = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(done, ms);
    off = watch(() => tab.alive && tab.status === "working", (working) => void (working || done()), { flush: "sync" });
    if (!tab.alive || tab.status !== "working") done();
  });
}

export function useSessionControl(deps: SessionControlDeps) {
  /** Tabs told to interrupt that are still in their turn: how to stop watching each. */
  const watched = new Map<TerminalTab, () => void>();
  const unresponsive = shallowReactive(new Set<TerminalTab>());
  const stopping = shallowReactive(new Set<TerminalTab>());
  /** The tabs the user stopped, each with the command that continues its conversation (null when unknown). */
  const stopped = shallowReactive(new WeakMap<TerminalTab, string | null>());

  /** Sends the key once, then watches whether the turn ends. */
  async function interruptOne(tab: TerminalTab): Promise<void> {
    const key = interruptKey(tab);
    if (key === null || interruptState(tab) !== "ready" || stopping.has(tab)) return;
    // Asked again before the answer is known: the first key is on its way.
    if (watched.has(tab) && !unresponsive.has(tab)) return;
    watched.get(tab)?.();
    let off = () => {};
    const end = () => {
      clearTimeout(timer);
      off();
      watched.delete(tab);
      unresponsive.delete(tab);
    };
    const timer = setTimeout(() => unresponsive.add(tab), NO_REACTION_MS);
    watched.set(tab, end);
    off = watch(() => tab.alive && tab.status === "working", (working) => void (working || end()), { flush: "sync" });
    try {
      await deps.write(tab.sessionId, key);
    } catch (err) {
      end();
      if (tab.alive) deps.report(messageOf(err));
    }
  }

  async function interrupt(tabs: readonly TerminalTab[]): Promise<void> {
    await Promise.all(tabs.map(interruptOne));
  }

  async function stopOne(tab: TerminalTab): Promise<void> {
    if (!canStop(tab) || stopping.has(tab)) return;
    stopping.add(tab);
    try {
      if (tab.type === "run") {
        await deps.stopRun(tab);
        return;
      }
      const key = interruptKey(tab);
      if (key !== null && tab.status === "working") {
        // Best effort: an agent that cannot be interrupted is stopped all the same.
        await deps.write(tab.sessionId, key).catch(() => {});
        await turnOver(tab, STOP_WAIT_MS);
      }
      if (!tab.alive) return;
      // Before the call: the exit can arrive before its answer, and the agent
      // may announce its session's end, which forgets the conversation's id.
      stopped.set(tab, resumeCommand(tab));
      await deps.stopTerminal(tab.sessionId);
    } catch (err) {
      stopped.delete(tab);
      deps.report(messageOf(err));
    } finally {
      stopping.delete(tab);
    }
  }

  /** Asks first, except for background runs alone, as their own Stop button does. */
  async function stop(tabs: readonly TerminalTab[]): Promise<void> {
    const targets = tabs.filter((t) => canStop(t) && !stopping.has(t));
    const terminals = targets.filter((t) => t.type !== "run");
    if (terminals.length > 0) {
      const [only] = targets;
      const resume = resumeCommand(only);
      const ok = await deps.confirm(
        targets.length > 1
          ? {
              title: tw("control.stopManyTitle", targets.length),
              message: tw("control.stopManyMessage"),
              confirmLabel: tw("control.stop"),
              danger: true,
            }
          : {
              title: tw("control.stopTitle", deps.agentName(only)),
              message: resume !== null ? tw("control.stopResumable", resume) : tw("control.stopLost"),
              confirmLabel: tw("control.stop"),
              danger: true,
            },
      );
      if (!ok) return;
    }
    await Promise.all(targets.map(stopOne));
  }

  function controlsOf(tab: TerminalTab | null): SessionControls | null {
    if (!tab) return null;
    const resume = tab.alive ? null : stopped.get(tab);
    if (resume) return { interrupt: null, stop: null, line: tw("control.resumeWith", resume) };
    const state = interruptState(tab);
    const stop = canStop(tab);
    if (state === null && !stop) return null;
    return {
      interrupt: state === null ? null : { why: state === "ready" ? "" : tw(state === "blocked" ? "control.whyBlocked" : "control.whyIdle") },
      stop: stop ? { busy: stopping.has(tab) } : null,
      line: unresponsive.has(tab) ? tw(stop ? "control.noReactionStop" : "control.noReaction") : "",
    };
  }

  onScopeDispose(() => {
    for (const end of [...watched.values()]) end();
  });

  return { interrupt, stop, controlsOf, stoppedByUser: (tab: TerminalTab) => stopped.has(tab) };
}

/** The labels of the task row and the palette: the count shows from two agents. */
export const interruptLabel = (n: number): string => twCount(n, "control.interruptAgentOne", "control.interruptAgentOther");
export const stopLabel = (n: number): string => twCount(n, "control.stopAgentOne", "control.stopAgentOther");
