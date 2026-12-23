import { getCurrentScope, onScopeDispose, shallowReactive, shallowRef } from "vue";

/** Work on screen only, in some folders: a reload, or the end of what shows it, loses it. */
export interface UnsavedIn {
  /** Edited files, and conflicted ones with a decision or text typed in them. */
  files: string[];
  /** The classic interface's merge: conflicts partly resolved, or an editor open in one. */
  merge: boolean;
  /** A pull request being written. */
  prText: boolean;
}

export interface Unsaved extends UnsavedIn {
  /** Other typed texts kept nowhere on disk: read by the quit report alone (`useQuitReport`). */
  drafts: number;
}

/**
 * What the interface on screen would lose if it could no longer use a folder,
 * or went away: the one count every question about it is asked from.
 * In the main chunk: keep it small.
 */
export interface UnsavedWork {
  /** The folders on screen that hold work not saved yet. */
  folders(): string[];
  /** What they hold, or these ones alone. */
  what(folders?: string[]): UnsavedIn;
  /** What quitting would really lose, when `what()`, which also guards what is merely open, says more. */
  quitting?(): UnsavedIn;
  /**
   * Asks before `entry` is forgotten, which `folders` lose their access with:
   * `null` for a no, else what to call once the removal is over.
   */
  mayForget(folders: string[], entry: string): Promise<(() => void) | null>;
}

const NAMED = 5;
/** Files in a sentence: the first ones, and how many more. */
export const fileNames = (paths: string[]): string =>
  paths.slice(0, NAMED).join(", ") + (paths.length > NAMED ? `, … (+${paths.length - NAMED})` : "");

const offered = shallowRef<UnsavedWork | null>(null);

export const unsavedWork = (): UnsavedWork | null => offered.value;

const NOTHING: UnsavedIn = { files: [], merge: false, prText: false };
/** What would be lost now, in all the folders or in these. */
export const unsavedNow = (folders?: string[]): UnsavedIn => offered.value?.what(folders) ?? NOTHING;
/** What the quit report counts. */
export const lostOnQuit = (): Unsaved => ({
  ...((offered.value?.quitting ?? offered.value?.what)?.() ?? NOTHING),
  drafts: typedDrafts(),
});
export const holdsUnsaved = ({ files, merge, prText }: UnsavedIn): boolean => files.length > 0 || merge || prText;

/** Until the interface that offers it goes away. */
export function offerUnsavedWork(work: UnsavedWork): void {
  offered.value = work;
  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (offered.value === work) offered.value = null;
    });
  }
}

const drafts = shallowReactive(new Set<() => number>());

/** Words are there, and not the ones the field started with. */
export const isTyped = (text: string, start = ""): boolean => text.trim() !== "" && text.trim() !== start.trim();

/** Typed texts that are neither in a folder's work nor on disk. */
export const typedDrafts = (): number => [...drafts].reduce((n, count) => n + count(), 0);

/** Texts a store keeps, whatever shows them, until the returned function is called. */
export function countDrafts(count: () => number): () => void {
  drafts.add(count);
  return () => void drafts.delete(count);
}

/** A text lost on quit: counted while `typed` says so, for as long as its component (or scope) lives. */
export function useTypedDraft(typed: () => boolean): void {
  const stop = countDrafts(() => (typed() ? 1 : 0));
  if (getCurrentScope()) onScopeDispose(stop);
}

let agreed = false;
export const reloadIsAgreed = (): boolean => agreed;
/** Reloads the window once the user agreed to what is lost: `beforeunload` (dev:web) does not ask again. */
export function reloadAgreed(): void {
  agreed = true;
  window.location.reload();
}
