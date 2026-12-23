/**
 * Whether a conflicted file is settled, by a decision the user or the engine
 * really took. "No conflict left in its text" does not say it: a file loaded
 * without markers (deleted on one side, unreadable, binary, edited by hand) has
 * none from the start, and nothing was decided. Everything that saves, stages
 * or continues asks here.
 */
import { t } from "../composables/useI18n";

/** What tells how a conflicted file stands (`ConflictFile`). */
export interface ConflictState {
  path: string;
  tree?: unknown;
  markerless?: unknown;
  loadError?: string;
  result: { stats: { totalConflicts: number } };
}

/**
 * Settled only by its own buttons (a side, the deletion, the work tree as it
 * is, or the conflict rebuilt), which act through git: its text here is a
 * preview or nothing at all, never to be written.
 */
export const needsChoice = (f: ConflictState): boolean =>
  !!f.tree || !!f.markerless || f.loadError !== undefined;

/**
 * `totalConflicts`, not `remaining`: what the engine could settle but the user
 * left out is not `remaining`, and its markers are still in the text.
 */
export const isSettled = (f: ConflictState): boolean => !needsChoice(f) && f.result.stats.totalConflicts === 0;

/** Names the files of `files` that need a choice; null when there is none. */
export function needsChoiceText(files: readonly ConflictState[]): string | null {
  const paths = files.filter(needsChoice).map((f) => f.path);
  return paths.length > 0 ? t("merge.needsChoice", paths.join(", ")) : null;
}
