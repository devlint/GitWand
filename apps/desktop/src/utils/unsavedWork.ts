import { getCurrentScope, onScopeDispose } from "vue";

/**
 * What the interface on screen would lose if it could no longer use a folder.
 * It tells it here, so that Settings can ask before it takes an access away.
 * In the main chunk: keep it small.
 */
export interface UnsavedWork {
  /** The folders on screen that hold work not saved yet. */
  folders(): string[];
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

/** Until the interface that offers it goes away. */
export function offerUnsavedWork(work: UnsavedWork): void {
  offered = work;
  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (offered === work) offered = null;
    });
  }
}
