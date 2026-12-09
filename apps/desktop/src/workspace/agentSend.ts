/**
 * The workspace's one "send a text to the task's agent" (v4, slice 16): what
 * `WorkspaceBody` provides under `AGENT_SEND_KEY`, and what every sender (the
 * PR view, Integration, Files) calls with its own text.
 *
 * The target is the task's live agent tab used last (`agentTabIn`, with one
 * tracker over every task path), looked up again at send time. A send
 * sanitises the text (`sanitizeForPaste`, no trailing whitespace or newline),
 * switches the task to Session on that tab and pastes through the task's
 * `TerminalSurface` (`pasteText`: the terminal's own paste, never a raw PTY
 * write, never a submit). With no agent tab, no surface or an empty text,
 * nothing is switched. A paste that fails after the switch switches back to
 * the mode the task was in, unless the user has moved it out of Session
 * meanwhile or the task is gone. A send while one runs (from any sender) is ignored.
 */
import { nextTick, ref, type InjectionKey } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import { sanitizeForPaste } from "./agentReviewText";
import { agentTabIn, createActiveTracker } from "./agentTab";
import type { TaskMode } from "./useTaskMode";

export type SendOutcome = "pasted" | "failed" | "ignored";

export interface AgentSend {
  /** Reactive when read in a computed: null when the task has a live agent tab, else tw("pr.send.noAgent"). */
  disabledReason(path: string): string | null;
  /** A send is running. */
  busy(): boolean;
  send(path: string, text: string): Promise<SendOutcome>;
}

export const AGENT_SEND_KEY = Symbol.for("gitwand.agentSend") as InjectionKey<AgentSend>;

export interface AgentSendOptions {
  sessions: {
    tabsFor(scope: string): readonly TerminalTab[];
    activeTabId(scope: string): number | null;
    setActive(scope: string, tabId: number): void;
  };
  /** Every task path: the tracker's scopes. */
  taskPaths: () => readonly string[];
  modeOf: (path: string) => TaskMode;
  setMode: (path: string, mode: TaskMode) => void;
  /** The task's mounted terminal surface. */
  surface: (path: string) => { pasteText(tabId: number, text: string): Promise<boolean> } | undefined;
}

export function createAgentSend(o: AgentSendOptions): { api: AgentSend; stop(): void } {
  const tracker = createActiveTracker(o.sessions, o.taskPaths);
  const target = (path: string) => agentTabIn(o.sessions.tabsFor(path), tracker.lastActiveAt);
  /** One guard for every sender: a second send (a double click) is ignored until the first ends. */
  const inFlight = ref(false);

  async function send(path: string, text: string): Promise<SendOutcome> {
    if (inFlight.value) return "ignored";
    const clean = sanitizeForPaste(text).replace(/\s+$/, "");
    const tab = target(path);
    // Nothing to paste, no agent, or no surface to paste through: fail before touching the mode.
    if (clean === "" || !tab || !o.surface(path)) return "failed";
    inFlight.value = true;
    let ok = false;
    // Null only when `modeOf` throws: then nothing was switched, nothing to switch back.
    let prev: TaskMode | null = null;
    try {
      prev = o.modeOf(path);
      o.setMode(path, "session");
      o.sessions.setActive(path, tab.id);
      await nextTick();
      ok = (await o.surface(path)?.pasteText(tab.id, clean)) ?? false;
    } catch {
      // A throw (mode switch, paste) is a failed paste, not an unhandled rejection.
      ok = false;
    }
    try {
      // Back to where the task was, unless the user has left Session meanwhile.
      // `prev` is null only when `modeOf` threw.
      if (!ok && prev !== null && prev !== "session" && o.taskPaths().includes(path) && o.modeOf(path) === "session") o.setMode(path, prev);
    } catch {
      // The switch-back is best effort.
    } finally {
      inFlight.value = false;
    }
    return ok ? "pasted" : "failed";
  }

  return {
    api: {
      disabledReason: (path) => (target(path) ? null : tw("pr.send.noAgent")),
      busy: () => inFlight.value,
      send,
    },
    stop: tracker.stop,
  };
}
