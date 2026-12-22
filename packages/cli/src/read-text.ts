import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";

/** The file is not text we can rewrite: decoding it would lose bytes. */
export class NotUtf8Error extends Error {
  constructor(path: string) {
    super(`${path} is not valid UTF-8`);
  }
}

/**
 * Read a file that may be written back. `readFile(path, "utf-8")` replaces each
 * invalid byte with U+FFFD without a word, and writing that back loses the
 * accents of a Latin-1 file.
 */
export async function readUtf8(path: string): Promise<string> {
  const bytes = await readFile(path);
  if (!isUtf8(bytes)) throw new NotUtf8Error(path);
  return bytes.toString("utf-8");
}
