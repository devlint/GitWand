// filesChrome.ts — small pure helpers of the Files mode's look (v4): the
// Changes segment's count, a status badge's colour family, a translated
// sentence split around its one placeholder, and a path's name and folder.

import type { TaskChangedFile, TaskChanges } from "../utils/backend-task-changes";

/**
 * The Changes segment's count: read, not truncated, at least 1 file; else null.
 * Same rule as the mode path's (`modeCount` in sessionChrome.ts).
 */
export function changedCount(c: Pick<TaskChanges, "files" | "truncated"> | null | undefined): number | null {
  return c && !c.truncated && c.files.length > 0 ? c.files.length : null;
}

/** The badge colour family of a status: T reads as M. */
export function badgeKind(s: TaskChangedFile["status"]): "m" | "a" | "d" | "r" {
  switch (s) {
    case "A":
      return "a";
    case "D":
      return "d";
    case "R":
      return "r";
    default:
      return "m";
  }
}

const SENTINEL = "\u0000";

/**
 * A translated sentence split around its one `{0}`: [before, after]; no
 * placeholder → [text, ""]. The ref stays inside one translated sentence, so
 * the word order is the translator's.
 */
export function splitAround(translate: (arg: string) => string): [string, string] {
  const text = translate(SENTINEL);
  const at = text.indexOf(SENTINEL);
  if (at < 0) return [text, ""];
  return [text.slice(0, at), text.slice(at + SENTINEL.length)];
}

export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function dirOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}
