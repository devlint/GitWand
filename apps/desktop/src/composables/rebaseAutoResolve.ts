/**
 * "Auto-resolve" of a paused rebase: resolves each step, stages the settled
 * files and continues, until the rebase ends or a step needs the user. Bounded,
 * so that a step that never makes progress cannot spin forever.
 */
import type { ConflictFile } from "./useGitWand";
import { isSettled, needsChoiceText } from "../utils/conflictSettled";
import { saveFailedText, stageSaved, type SaveFailure } from "../utils/stageSaved";

export interface RebaseAutoResolveDeps {
  /** The paused rebase as git has it now; null once there is none. */
  paused(): Promise<{ hasConflict: boolean } | null>;
  open(): Promise<void>;
  resolveAll(): Promise<void>;
  files(): ConflictFile[];
  saveAll(): Promise<SaveFailure[]>;
  stage(paths: string[]): Promise<void>;
  /** What git still has in conflict, read again. */
  conflicted(): Promise<string[]>;
  advance(): Promise<unknown>;
}

/** Why it stopped, when there is something to say; else null. */
export async function rebaseAutoResolve(d: RebaseAutoResolveDeps): Promise<string | null> {
  for (let i = 0; i < 100; i++) {
    const op = await d.paused();
    if (!op) return null;
    // Paused without conflicts (an `edit` or `break` stop): just advance.
    if (op.hasConflict) {
      await d.open();
      await d.resolveAll();
      const settled = d.files().filter(isSettled).map((f) => f.path);
      const failed = await stageSaved(settled, d.saveAll, d.stage);
      const left = await d.conflicted();
      if (failed.length > 0) return saveFailedText(failed);
      // Not fully resolved: the user takes over.
      if (left.length > 0) return needsChoiceText(d.files().filter((f) => left.includes(f.path)));
    }
    await d.advance();
  }
  return null;
}
