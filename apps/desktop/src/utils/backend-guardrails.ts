/** v4: what a task lets its agents do with git (`commands/guardrails.rs`). */
import { devFetch, DEV_SERVER, isTauri, tauriInvoke } from "./backend-core";

/** `agent`: left to the agent and its own settings. `blocked`: GitWand's git wrapper refuses it. */
export type GuardHold = "agent" | "blocked";
export interface GuardRules {
  push: GuardHold;
  commit: GuardHold;
}
export interface Guardrails {
  /** What the task's next session starts with. */
  rules: GuardRules;
  /** The task has rules of its own; else it follows `defaults`. */
  own: boolean;
  /** What every task without rules of its own follows; null: nothing is held. */
  defaults: GuardRules | null;
}
export interface GuardRefusal {
  id: number;
  sessionId: number;
  cwd: string;
  /** `other`: an alias, or an option git does not know. */
  rule: "push" | "commit" | "other";
  /** The refused git command (`push`, `cherry-pick`); empty for `other`. */
  command: string;
  at: number;
}
export interface GuardEvents {
  /** The live sessions, with the rules they started with. */
  sessions: { id: number; cwd: string; rules: GuardRules }[];
  /** Oldest first. */
  refusals: GuardRefusal[];
}

async function devPost(route: string, body: unknown): Promise<Guardrails> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `Guardrails: ${res.status}`);
  return data as Guardrails;
}

/** The guardrails of the task whose worktree is `cwd`. Rejects when they cannot be read. */
export async function guardrailsGet(cwd: string): Promise<Guardrails> {
  if (isTauri()) return tauriInvoke<Guardrails>("guardrails_get", { cwd });
  return devPost("/api/guardrails-get", { cwd });
}

/** Sets the task's own rules; null: it follows the defaults again. */
export async function guardrailsSet(cwd: string, rules: GuardRules | null): Promise<Guardrails> {
  if (isTauri()) return tauriInvoke<Guardrails>("guardrails_set", { cwd, rules });
  return devPost("/api/guardrails-set", { cwd, rules });
}

/** Sets what every task without rules of its own follows; answers the task `cwd`. */
export async function guardrailsSetDefaults(cwd: string, rules: GuardRules | null): Promise<Guardrails> {
  if (isTauri()) return tauriInvoke<Guardrails>("guardrails_set_defaults", { cwd, rules });
  return devPost("/api/guardrails-set-defaults", { cwd, rules });
}

/** The live sessions of every task, and what their git wrapper refused. */
export async function guardrailsEvents(): Promise<GuardEvents> {
  if (isTauri()) return tauriInvoke<GuardEvents>("guardrails_events");
  const res = await devFetch(`${DEV_SERVER}/api/guardrails-events`, { method: "GET" });
  if (!res.ok) throw new Error(`Guardrails: ${res.status}`);
  return (await res.json()) as GuardEvents;
}
