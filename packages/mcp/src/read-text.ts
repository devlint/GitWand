import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";

/** The file is not text we can rewrite: decoding it would lose bytes. */
export class NotUtf8Error extends Error {}

/**
 * Read a conflicted file. `readFileSync(path, "utf-8")` replaces each invalid
 * byte with U+FFFD without a word, and writing that back loses the accents of a
 * Latin-1 file.
 */
export function readUtf8(path: string, file: string): string {
  const bytes = readFileSync(path);
  if (!isUtf8(bytes)) {
    throw new NotUtf8Error(`${file} is not valid UTF-8: GitWand would alter it, resolve it by hand.`);
  }
  return bytes.toString("utf-8");
}

/** What to answer when `readUtf8` threw. */
export function readFailure(err: unknown, file: string): string {
  return err instanceof NotUtf8Error ? err.message : `File not found: ${file}`;
}
