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

const ESC = "\x1b";
/**
 * The keys that end the turn in progress, checked on the real CLIs (2026-12-30:
 * Codex 0.180, Vibe 3.2.9, OpenCode 2.4.4, whose first Esc only asks for a
 * second). An agent not listed was not checked and gets no Interrupt. Never
 * Ctrl+C, which quits some on a second press.
 */
const INTERRUPT_KEYS: Partial<Record<AgentType, readonly string[]>> = {
  claude: [ESC],
  codex: [ESC],
  vibe: [ESC],
  opencode: [ESC, ESC],
};
/** Between two keys: OpenCode takes a second Esc this close as the confirmation. */
export const KEY_GAP_MS = 150;

/**
 * Agents whose turn runs in a server shared by their terminals (Codex's
 * app-server daemon, OpenCode's service): ending the terminal does not end the
 * turn, only interrupting it does.
 */
const OUTLIVES_TERMINAL: ReadonlySet<AgentType> = new Set<AgentType>(["codex", "opencode"]);

/** How long the agent has to leave its turn before the interface says it did not react. */
export const NO_REACTION_MS = 5000;
/** How long Stop waits after the interrupt, so the agent records an interrupted turn, not a cut one. */
export const STOP_WAIT_MS = 2000;

/** Whether the turn can be interrupted now; null when this tab has no Interrupt at all. */
export type InterruptState = "ready" | "idle" | "blocked";

function interruptKeys(tab: TerminalTab): readonly string[] | null {
  const agent = tab.type === "run" || tab.type === "setup" ? null : tabAgent(tab);
  return (agent && INTERRUPT_KEYS[agent]) ?? null;
}

export function interruptState(tab: TerminalTab): InterruptState | null {
  if (!tab.alive || tab.sessionId < 0 || interruptKeys(tab) === null) return null;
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
  /** One sentence under the bar: the agent did not react, how to continue one that was stopped, or that it may still be working. */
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
  /**
   * The tabs the user stopped: the command that continues the conversation (null
   * when unknown), and whether the turn may go on without its terminal.
   */
  const stopped = shallowReactive(new WeakMap<TerminalTab, { resume: string | null; goesOn: boolean }>());

  /** The agent's keys, once; a later one only while the turn still runs. */
  async function sendKeys(tab: TerminalTab, keys: readonly string[]): Promise<void> {
    for (const [i, key] of keys.entries()) {
      if (i > 0) {
        await turnOver(tab, KEY_GAP_MS);
        if (!tab.alive || tab.status !== "working") return;
      }
      await deps.write(tab.sessionId, key);
    }
  }

  /** Sends the keys once, then watches whether the turn ends. */
  async function interruptOne(tab: TerminalTab): Promise<void> {
    const keys = interruptKeys(tab);
    if (keys === null || interruptState(tab) !== "ready" || stopping.has(tab)) return;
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
      await sendKeys(tab, keys);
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
      const keys = interruptKeys(tab);
      if (keys !== null && tab.status === "working") {
        // Best effort: an agent that cannot be interrupted is stopped all the same.
        await sendKeys(tab, keys).catch(() => {});
        await turnOver(tab, STOP_WAIT_MS);
      }
      if (!tab.alive) return;
      // Before the call: the exit can arrive before its answer, and the agent
      // may announce its session's end, which forgets the conversation's id.
      const agent = tabAgent(tab);
      const midTurn = tab.status === "working" || tab.status === "blocked";
      stopped.set(tab, { resume: resumeCommand(tab), goesOn: midTurn && agent !== null && OUTLIVES_TERMINAL.has(agent) });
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
    const end = tab.alive ? undefined : stopped.get(tab);
    if (end?.goesOn) return { interrupt: null, stop: null, line: tw("control.goesOn", deps.agentName(tab)) };
    if (end?.resume) return { interrupt: null, stop: null, line: tw("control.resumeWith", end.resume) };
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
