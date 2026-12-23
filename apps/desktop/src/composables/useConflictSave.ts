/**
 * When a resolution of the merge editor reaches the disk and git's index: a
 * settled file is saved, then staged; a file whose write failed is neither
 * staged nor left behind, and the next save (⌘S) stages it.
 */
import type { Ref } from "vue";
import type { ConflictFile } from "./useGitWand";
import { isSettled } from "../utils/conflictSettled";
import { saveFailedText, stageSaved, type SaveFailure } from "../utils/stageSaved";

export interface ConflictSaveDeps {
  files: Readonly<Ref<ConflictFile[]>>;
  saveFile(path: string): Promise<SaveFailure[]>;
  saveAllFiles(): Promise<SaveFailure[]>;
  stage(paths: string[]): Promise<void>;
  /** Refreshes, and moves to the next conflict. */
  next(): Promise<void>;
  fail(message: string): void;
}

export function useConflictSave(d: ConflictSaveDeps) {
  /** The settled files whose write failed, with what was to be written. */
  const unsaved = new Map<string, string>();

  async function run(due: ConflictFile[], save: () => Promise<SaveFailure[]>): Promise<void> {
    try {
      const failed = await stageSaved(due.map((f) => f.path), save, d.stage);
      for (const f of due) {
        if (failed.some((x) => x.path === f.path)) unsaved.set(f.path, f.content);
        else unsaved.delete(f.path);
      }
      // Still in conflict for git, the resolution on screen only.
      if (failed.length > 0) d.fail(saveFailedText(failed));
      else if (due.length > 0) await d.next();
    } catch (err) {
      d.fail(`save: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    /** After a decision: saves and stages the file once nothing is left to decide in it. */
    async saveIfSettled(path: string): Promise<void> {
      const file = d.files.value.find((f) => f.path === path);
      if (file && isSettled(file)) await run([file], () => d.saveFile(path));
    },
    /** ⌘S: writes everything, and stages what an earlier save should have. */
    saveAll: (): Promise<void> =>
      run(d.files.value.filter((f) => isSettled(f) && unsaved.get(f.path) === f.content), d.saveAllFiles),
  };
}
