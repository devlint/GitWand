/**
 * Keeps a record of each agent session GitWand launched (`sessionRecords.ts`)
 * and continues one: from its first turn, since a session where nothing was
 * asked leaves the agent no conversation to come back to.
 */
import { onScopeDispose, shallowReactive, shallowRef } from "vue";
import { onStatusChange } from "../composables/useAgentStatus";
import { onTabExit, onTabRemoved, type AgentType, type TerminalTab } from "../composables/useTerminalSessions";
import { AGENT_KINDS } from "../utils/terminalTabRecord";
import { agentFactsOf } from "./agentFacts";
import { createSessionRecords, resumeOf, sessionTitle, type SessionRecord, type SessionRecords } from "./sessionRecords";
import { continueRestoreIdentity, restoreIdentityOf } from "./turnCapture";

export interface SessionRecordsDeps {
  tabsOf(taskPath: string): readonly TerminalTab[];
  /** Whether a backend session is live in one of the page's tabs, whatever its task. */
  isLive(sessionId: number): boolean;
  stoppedByUser(tab: TerminalTab): boolean;
  open(taskPath: string, agent: AgentType, resume: string): Promise<TerminalTab>;
  close(taskPath: string, tabId: number): Promise<void>;
  records?: SessionRecords;
}

const NO_STORE = { getItem: () => null, setItem: () => {} };
function storage(pick: () => Storage): Pick<Storage, "getItem" | "setItem"> {
  try {
    return pick() ?? NO_STORE;
  } catch {
    return NO_STORE;
  }
}

/** The agent of a tab GitWand launched as one; null for a shell, a hook or a run. */
function launchedAgent(tab: TerminalTab): AgentType | null {
  return AGENT_KINDS.includes(tab.type) ? (tab.type as AgentType) : null;
}

// `onTabRemoved` has no unsubscribe: one listener per page, for the instance in place.
let onRemoved: ((tabId: number) => void) | null = null;
let listening = false;

export function useSessionRecords(deps: SessionRecordsDeps) {
  const records =
    deps.records ?? createSessionRecords({ local: storage(() => localStorage), session: storage(() => sessionStorage), now: Date.now });
  /** The record of each tab, by tab id; the tab with it, for a removal that only gives the id. */
  const byTab = new Map<number, { id: string; tab: TerminalTab }>();
  const recordIdOf = (tab: TerminalTab) => byTab.get(tab.id)?.id;
  /** Records being continued, by id: hidden while their new tab lives. */
  const continued = shallowReactive(new Map<string, TerminalTab | null>());
  const tick = shallowRef(0);

  function recordOf(tab: TerminalTab): SessionRecord | null {
    const known = recordIdOf(tab);
    if (known !== undefined) return records.get(known);
    const agent = launchedAgent(tab);
    const r = agent && tab.sessionId >= 0 ? records.ofSession(tab.sessionId, agent) : null;
    if (r) byTab.set(tab.id, { id: r.id, tab });
    return r;
  }

  /**
   * The conversation a record names. Claude Code: read while it works only,
   * since after `/clear` the new one holds nothing yet. OpenCode names it just
   * after it says it works, and only for one at work: read at any time.
   */
  function conversationOf(tab: TerminalTab, r: SessionRecord | null): string | null {
    const said = tab.type === "opencode" || tab.status === "working" ? agentFactsOf(tab).conversationId : null;
    return said ?? r?.conversationId ?? null;
  }

  function end(tab: TerminalTab, how: "stopped" | "exited" | "failed" | "closed"): void {
    const r = recordOf(tab);
    if (!r || r.endedAt !== null) return;
    records.update(r.id, { endedAt: Date.now(), how, title: sessionTitle(tab.title), conversationId: conversationOf(tab, r) });
    tick.value++;
  }

  const offStatus = onStatusChange(({ scope, tab }) => {
    const agent = launchedAgent(tab);
    if (!agent || !tab.alive || tab.sessionId < 0) return;
    const r = recordOf(tab);
    if (!r && tab.status !== "working") return;
    const restore = restoreIdentityOf(tab.sessionId) ?? r?.restore ?? null;
    const title = sessionTitle(tab.title);
    const conversationId = conversationOf(tab, r);
    if (!r) byTab.set(tab.id, { id: records.add({ taskPath: scope, agent, conversationId, title, restore }, tab.sessionId).id, tab });
    else if (r.conversationId !== conversationId || r.title !== title || r.restore?.key !== restore?.key) {
      records.update(r.id, { conversationId, title, restore });
    }
  });
  const offExit = onTabExit((_scope, tab, code) => {
    end(tab, deps.stoppedByUser(tab) ? "stopped" : code === 0 ? "exited" : "failed");
  });
  const removed = (tabId: number) => {
    const known = byTab.get(tabId);
    if (known) end(known.tab, "closed");
    byTab.delete(tabId);
  };
  onRemoved = removed;
  if (!listening) {
    listening = true;
    onTabRemoved((id) => onRemoved?.(id));
  }
  onScopeDispose(() => {
    offStatus();
    offExit();
    if (onRemoved === removed) onRemoved = null;
  });

  /** Once the tabs are back after a launch or a reload. */
  function settle(): void {
    records.settle(deps.isLive);
    tick.value++;
  }

  /** The rows of a task. Reactive on its tabs, the facts about them and the records. */
  function continuable(taskPath: string): SessionRecord[] {
    void tick.value;
    const alive = deps.tabsOf(taskPath).filter((t) => t.alive && launchedAgent(t) !== null);
    const facts = alive.map((t) => agentFactsOf(t).conversationId);
    return records
      .continuable(taskPath, {
        records: new Set(alive.map((t) => recordOf(t)?.id).filter((id) => id !== undefined)),
        conversations: new Set(facts.filter((id) => id !== null)),
        agents: new Set(alive.map((t) => launchedAgent(t)!)),
      })
      .filter((r) => {
        const tab = continued.get(r.id);
        return tab === undefined || (tab !== null && !tab.alive);
      });
  }

  /** Continues in a new tab, which takes the place of the ended one. */
  async function resume(r: SessionRecord): Promise<void> {
    const how = resumeOf(r.agent, r.conversationId);
    if (how === null || continued.get(r.id) === null) return;
    const ended = deps.tabsOf(r.taskPath).find((t) => !t.alive && recordIdOf(t) === r.id);
    continued.set(r.id, null);
    try {
      if (r.restore) continueRestoreIdentity(r.taskPath, r.agent, r.restore);
      const tab = await deps.open(r.taskPath, r.agent, how);
      continued.set(r.id, tab);
      if (ended) await deps.close(r.taskPath, ended.id);
    } catch (err) {
      continued.delete(r.id);
      throw err;
    }
  }

  function dismiss(id: string): void {
    records.update(id, { dismissed: true });
    tick.value++;
  }

  return { settle, continuable, resume, dismiss };
}
