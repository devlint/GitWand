/**
 * The contextual-button side of launching an Action: what IntegrationMode and the PR pane
 * inject. Kept apart from `useActionLaunch.ts` so a consumer chunk does not pull the whole
 * launch module in to read one symbol. `Symbol.for`: one key whatever chunk loads it.
 */
import type { InjectionKey } from "vue";
import type { BuiltinKey } from "./actionCatalog";
import type { KnownFacts } from "./actionResolve";

export interface ActionRun {
  /** null when an Action can run on this task, else the sentence (the main task: action.mainTask). */
  disabledReason(taskPath: string): string | null;
  /**
   * A contextual button: resolves `key`, asks for trust when needed, opens the form (never a
   * direct start, Ruling L13). Resolves to a refusal sentence, or null (also when the user
   * cancels the trust).
   *
   * A caller passing `known.failed` MUST also pass `known.prUrl`: it is the base repository a
   * failing check's log may be read from; without it no log is read.
   *
   * A call ignored because another launch is running also returns null: the caller's button
   * should disable itself while its own call is pending.
   */
  runByKey(taskPath: string, key: BuiltinKey, known?: KnownFacts): Promise<string | null>;
}
export const ACTION_RUN_KEY = Symbol.for("gitwand.actionRun") as InjectionKey<ActionRun>;
