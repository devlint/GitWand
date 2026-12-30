import { shallowReactive } from "vue";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { AgentHookEvent } from "../utils/agentStatus";

/** What the agent of a tab said about itself. Kept here, off `TerminalTab` (main chunk). */
export interface AgentFacts {
  /** The model's id, as the agent names it. */
  model: string | null;
  /** The agent's own id of its conversation. */
  conversationId: string | null;
}

const NONE: AgentFacts = { model: null, conversationId: null };
let facts = shallowReactive(new WeakMap<TerminalTab, AgentFacts>());

/**
 * Takes what a hook event carries. The last one wins, so `/model`, `/clear` and
 * `/resume` are followed; an event without a field changes nothing. The end of
 * the session forgets both: a shell tab may run another agent next.
 */
export function noteAgentFacts(tab: TerminalTab, ev: AgentHookEvent): void {
  if (ev.event === "SessionEnd") {
    facts.delete(tab);
    return;
  }
  const cur = facts.get(tab) ?? NONE;
  const model = ev.model ?? cur.model;
  const conversationId = ev.agentSessionId ?? cur.conversationId;
  if (model !== cur.model || conversationId !== cur.conversationId) facts.set(tab, { model, conversationId });
}

export function agentFactsOf(tab: TerminalTab): AgentFacts {
  return facts.get(tab) ?? NONE;
}

export function __resetAgentFactsForTests(): void {
  facts = shallowReactive(new WeakMap());
}
