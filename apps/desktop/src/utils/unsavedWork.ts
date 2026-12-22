import { getCurrentScope, onScopeDispose } from "vue";

/** Work on screen only: a reload, or the end of what shows it, loses it. */
export interface Unsaved {
  /** Edited files, and conflicted ones with a decision or text typed in them. */
  files: string[];
  /** The classic interface's merge: conflicts partly resolved, or an editor open in one. */
  merge: boolean;
  /** A pull request being written. */
  prText: boolean;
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
  what(folders?: string[]): Unsaved;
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

let offered: UnsavedWork | null = null;

export const unsavedWork = (): UnsavedWork | null => offered;

/** What would be lost now, in all the folders or in these. */
export const unsavedNow = (folders?: string[]): Unsaved => offered?.what(folders) ?? { files: [], merge: false, prText: false };
export const holdsUnsaved = ({ files, merge, prText }: Unsaved): boolean => files.length > 0 || merge || prText;

/** Until the interface that offers it goes away. */
export function offerUnsavedWork(work: UnsavedWork): void {
  offered = work;
  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (offered === work) offered = null;
    });
  }
}
