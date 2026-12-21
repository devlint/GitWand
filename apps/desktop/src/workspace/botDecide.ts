/**
 * One decision per failing CI head (pure), and the readers of the task's
 * terminal tabs that feed it. The engine supplies the inputs.
 *
 * No "caused by the Bot's own run" check: a Bot run cannot push, so CI cannot
 * run on its commits and that case is unreachable.
 */
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { BotEntry } from "./botCatalog";
import type { BotEnable } from "./botStore";

export type BotSkip = "changed" | "missing" | "limit" | "activeRun" | "liveSession";
export type BotDecision =
  | { kind: "silent" } // not enabled, or this head already handled
  | { kind: "skip"; reason: BotSkip; line: boolean } // line: write a feed line
  | { kind: "start" };

export function decideBot(i: {
  enable: BotEnable | null;
  /** null: the task's worktree has no such Bot file. */
  entry: BotEntry | null;
  headSha: string;
  handledHead: string | null;
  runsToday: number;
  /** entry?.perDay ?? PER_DAY_DEFAULT */
  perDay: number;
  limitNoticedToday: boolean;
  activeRun: boolean;
  liveSession: boolean;
}): BotDecision {
  if (i.enable === null) return { kind: "silent" };
  if (i.handledHead === i.headSha) return { kind: "silent" };
  if (i.entry === null) return { kind: "skip", reason: "missing", line: true };
  if (i.entry.state !== "on") return { kind: "skip", reason: "changed", line: true };
  if (i.runsToday >= i.perDay) return { kind: "skip", reason: "limit", line: !i.limitNoticedToday };
  if (i.activeRun) return { kind: "skip", reason: "activeRun", line: true };
  if (i.liveSession) return { kind: "skip", reason: "liveSession", line: true };
  return { kind: "start" };
}

/** D6: a person may be at this tab (an idle interactive agent counts). */
export function isPersonSession(tab: TerminalTab): boolean {
  return tab.alive && tab.type !== "run" && tab.type !== "setup" && (tab.type !== "shell" || tab.agentSeen !== null);
}

/** D7, residual lock: a run mid-turn. At `yourTurn` the lock lifts. */
export function isActiveRun(tab: TerminalTab): boolean {
  return tab.type === "run" && tab.alive && (tab.status === "working" || tab.status === "blocked" || tab.status === "unknown");
}

/** D7, Bot gate: any live run tab, whatever its status (it can take a follow-up). */
export function isOpenRun(tab: TerminalTab): boolean {
  return tab.type === "run" && tab.alive;
}
