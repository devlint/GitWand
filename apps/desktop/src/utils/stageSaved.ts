import { t } from "../composables/useI18n";

/** A conflicted file whose resolution could not be written. */
export interface SaveFailure {
  path: string;
  message: string;
}

/** Says which files could not be saved, and why. */
export const saveFailedText = (failed: readonly SaveFailure[]): string =>
  t("diff.saveFailed", failed.map((f) => `${f.path} (${f.message})`).join(", "));

/** Those of `paths` that were written. */
export const writtenOf = (paths: string[], failed: readonly SaveFailure[]): string[] =>
  paths.filter((p) => !failed.some((f) => f.path === p));

/**
 * Saves, then stages those of `paths` that reached the disk. The saves of
 * useGitWand do not throw, they return what failed: `git add` on such a file
 * clears its conflict with git's markers still in it, the resolution being on
 * screen only. When anything is returned, the caller must not go on.
 */
export async function stageSaved(
  paths: string[],
  save: () => Promise<SaveFailure[]>,
  stage: (paths: string[]) => Promise<void>,
): Promise<SaveFailure[]> {
  const failed = await save();
  const written = writtenOf(paths, failed);
  if (written.length > 0) await stage(written);
  return failed;
}
