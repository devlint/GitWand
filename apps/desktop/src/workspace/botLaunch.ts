/**
 * botLaunch.ts: starts a Bot's Action as a background run, with no form, at
 * the level chosen when the Bot was enabled, and records the Bot as the run's
 * origin. The engine (useBotEngine) calls it once per decided event.
 *
 * No form and no third-party question: enabling the Bot was the consent
 * (decision 8). The Action runs as the run form would start it: the same
 * preset (`actionPreset`), the same defaults and refusals (`directForm`), the
 * same sentences. Only the level differs: the enabled one, never the Action's
 * suggestion.
 *
 * Loaded by lazy workspace code only: never import it from the main chunk.
 */
import { defaultTabTitle, type TerminalTab } from "../composables/useTerminalSessions";
import type { runAgentInfo, RunLevel } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import { resolveInstruction, type ResolveDeps } from "./actionResolve";
import { botBlockedVariable, botErrorText, type BotEntry } from "./botCatalog";
import type { BotGateSkip } from "./botDecide";
import { directForm, formRequest, presetAgent, runRefusalText, type RunStartRequest } from "./runLaunch";
import { actionPreset, resolveRefusalText } from "./useActionLaunch";
import type { FailedCheck } from "./usePrStanding";
import type { Task } from "./useTasks";

/** A failing CI on a task's PR head: what the Bot acts on. */
export interface CiEvent {
  prNumber: number;
  prUrl: string;
  headSha: string;
  failed: readonly FailedCheck[];
}

/** One id per failure state: the PR and its head. */
export const ciEventId = (e: CiEvent): string => `ci-failed:${e.prUrl}@${e.headSha}`;

export interface BotLaunchDeps {
  resolve: ResolveDeps;
  agentInfo: typeof runAgentInfo;
  settings(): { runMaxTurns: number; runMaxBudgetUsd: number };
  /**
   * The gate read again right before the start (`taskBusy` of the task's tabs): the
   * resolve and the agent check can take seconds, a person may open a session meanwhile.
   */
  busy(task: Task): BotGateSkip | null;
  /** runs.startRun with the task's scope; never switches mode (D13). */
  start(task: Task, req: RunStartRequest): Promise<TerminalTab>;
}

/** `busy`: the task was busy at the last moment; the engine writes the gate's own skip. */
export type BotLaunchResult =
  | { ok: true; tab: TerminalTab }
  | { ok: false; reason: string }
  | { ok: false; busy: BotGateSkip };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Why a Bot that is not `on` does not run: the sentence its row shows. */
function notOnText(bot: BotEntry): string {
  switch (bot.state) {
    case "off":
      return tw("bot.state.off");
    case "unsupported":
      return bot.blockedVariable ? tw("bot.unsupportedVariable", `{${bot.blockedVariable}}`) : tw("bot.state.unsupported");
    case "error":
      return bot.error ? botErrorText(bot.error, tw) : tw("bot.state.changed");
    case "unknownAction":
      return tw("bot.state.unknownAction", bot.actionKey ?? "");
    default:
      return tw("bot.state.changed");
  }
}

export async function launchBot(
  task: Task,
  bot: BotEntry,
  level: RunLevel,
  ev: CiEvent,
  deps: BotLaunchDeps,
): Promise<BotLaunchResult> {
  const refuse = (reason: string): BotLaunchResult => ({ ok: false, reason });
  // Defence in depth: the engine only passes `on` Bots, whose Action resolved and is trusted.
  if (bot.state !== "on") return refuse(notOnText(bot));
  // Only at the level the Bot was enabled at: any other is not what was consented to.
  if (level !== bot.level) return refuse(tw("bot.state.changed"));
  const action = bot.action;
  if (!action) return refuse(tw("bot.state.unknownAction", bot.actionKey ?? ""));
  // Only the CI output was consented to (decision 8): never text of others the Action would add.
  const blocked = botBlockedVariable(action.instruction);
  if (blocked !== null) return refuse(tw("bot.unsupportedVariable", `{${blocked}}`));
  if (action.unknownAgent !== null) return refuse(tw("run.notInstalled", action.unknownAgent.slice(0, 40)));
  if (action.source === "repository" && action.state !== "ready") return refuse(tw("action.refuseNotTrusted"));

  try {
    // The event's facts: no PR or checks are read again, and only the head's failures count.
    const r = await resolveInstruction(action.instruction, task, deps.resolve, {
      prNumber: ev.prNumber, prUrl: ev.prUrl, headSha: ev.headSha, failed: ev.failed,
    });
    if (!r.ok) return refuse(resolveRefusalText(r));
    const built = actionPreset(action, r.text);
    if (!built) return refuse(tw("action.promptTooLong"));
    // The level the Bot was enabled at, never the Action's suggestion.
    const preset = { ...built, level };
    const agent = presetAgent(preset);
    const info = await deps.agentInfo(agent);
    const { form, refusal } = directForm(deps.settings(), info, preset);
    if (refusal !== null) return refuse(runRefusalText(refusal, agent, defaultTabTitle(agent), tw));
    // Last check, with nothing awaited after it: a second agent never shares the worktree (M6).
    const busy = deps.busy(task);
    if (busy !== null) return { ok: false, busy };
    const tab = await deps.start(task, {
      ...formRequest(form, null),
      origin: {
        kind: "bot", bot: bot.file, botName: bot.name, trigger: "ci-failed", actionKey: action.key,
        prUrl: ev.prUrl, prNumber: ev.prNumber, eventId: ciEventId(ev),
      },
    });
    return { ok: true, tab };
  } catch (e) {
    return refuse(message(e));
  }
}
