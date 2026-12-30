// v4 Actions — dev-server mirror of `src-tauri/src/commands/run_actions.rs`.
//
// The `.gitwand/actions/*.md` and `.gitwand/bots/*.md` files of a task's worktree:
// read, never through a link, bounded in size and count; and a new Bot file,
// created and never written over. Kept in its own module so the
// parity test can import it without starting the dev-server.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ACTIONS_DIR = ".gitwand/actions";
export const MAX_ACTION_FILES = 50;
export const MAX_ACTION_BYTES = 32 * 1024;

export const BOTS_DIR = ".gitwand/bots";

/** Per-folder sentences, as `GitwandDir` in run_actions.rs. */
const dirSentences = (rel) => ({
  link: `The ${rel} folder is a link: GitWand does not follow it.`,
  notFolder: `The ${rel} path is not a folder.`,
});

/** `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$` */
export function validActionFileName(name) {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(name);
}

const failed = (name, size, error) => ({ name, size, hash: null, text: null, error });

// `fatal` rejects invalid UTF-8; `ignoreBOM` keeps a BOM in the text, as Rust's `String::from_utf8`.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Reads one entry the caller checked with `lstatSync(.., { bigint: true })` (`meta`). */
function readAction(cwd, rel, name, meta, safeRepoPath) {
  const len = Number(meta.size);
  // Validation only (containment); the open below uses the path as written.
  try {
    safeRepoPath(cwd, `${rel}/${name}`);
  } catch {
    return failed(name, len, "unreadable");
  }
  const path = join(cwd, rel, name);
  // The open must not follow a link swapped in since the lstat (O_NOFOLLOW, on the
  // un-canonicalised path), nor block on a FIFO (O_NONBLOCK); the handle must then be
  // the very file that was checked (same device and inode, where the platform has them).
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = openSync(path, flags);
  } catch (e) {
    return failed(name, len, e.code === "ELOOP" ? "symlink" : "unreadable");
  }
  try {
    const m = fstatSync(fd, { bigint: true });
    if (!m.isFile()) return failed(name, len, "unreadable");
    if (process.platform !== "win32" && (m.dev !== meta.dev || m.ino !== meta.ino)) return failed(name, len, "unreadable");
    const cap = MAX_ACTION_BYTES + 1;
    const buf = Buffer.alloc(cap);
    let got = 0;
    try {
      while (got < cap) {
        const n = readSync(fd, buf, got, cap - got, null);
        if (n === 0) break;
        got += n;
      }
    } catch {
      return failed(name, len, "unreadable");
    }
    if (got > MAX_ACTION_BYTES) return failed(name, Math.max(len, got), "tooLarge");
    const bytes = buf.subarray(0, got);
    const hash = createHash("sha256").update(bytes).digest("hex");
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      return failed(name, got, "notText");
    }
    return { name, size: got, hash, text, error: null };
  } finally {
    closeSync(fd);
  }
}

/** A link is checked on the path as written. `false`: the path does not exist. */
function folderState(path, label, rel, isLeaf) {
  let m;
  try {
    m = lstatSync(path);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw new Error(`Cannot read the ${label} folder: ${e.message}`);
  }
  const sentences = dirSentences(rel);
  if (m.isSymbolicLink()) throw new Error(sentences.link);
  if (!m.isDirectory()) throw new Error(isLeaf ? sentences.notFolder : `The ${label} path is not a folder.`);
  return true;
}

/** Byte-wise order of the UTF-8 names, as Rust's `String` sort. */
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * The listing of one `.gitwand/<dir>` folder (`rel`) of a task worktree. `cwd` is
 * the checked worktree root; `deps` carries `safeRepoPath` and `mainWorktreeRoot`.
 */
export function devListGitwandDir(cwd, rel, { safeRepoPath, mainWorktreeRoot }) {
  const repoRoot = mainWorktreeRoot(cwd);
  if (!folderState(join(cwd, ".gitwand"), ".gitwand", rel, false) || !folderState(join(cwd, rel), rel, rel, true)) {
    return { repoRoot, files: [], truncated: false };
  }
  const dir = safeRepoPath(cwd, rel);
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    throw new Error(`Cannot read ${rel}: ${e.message}`);
  }
  const names = entries.filter((n) => n.endsWith(".md")).sort(byBytes);
  const files = [];
  let truncated = false;
  for (const name of names) {
    let meta;
    try {
      meta = lstatSync(join(cwd, rel, name), { bigint: true });
    } catch {
      continue;
    }
    if (!meta.isSymbolicLink() && !meta.isFile()) continue;
    if (files.length >= MAX_ACTION_FILES) {
      truncated = true;
      break;
    }
    const size = Number(meta.size);
    if (meta.isSymbolicLink()) files.push(failed(name, 0, "symlink"));
    else if (!validActionFileName(name)) files.push(failed(name, size, "badName"));
    else if (size > MAX_ACTION_BYTES) files.push(failed(name, size, "tooLarge"));
    else files.push(readAction(cwd, rel, name, meta, safeRepoPath));
  }
  return { repoRoot, files, truncated };
}

/** The listing of a task worktree's `.gitwand/actions`. */
export function devListRunActions(cwd, deps) {
  return devListGitwandDir(cwd, ACTIONS_DIR, deps);
}

/** The listing of a task worktree's `.gitwand/bots`. */
export function devListRunBots(cwd, deps) {
  return devListGitwandDir(cwd, BOTS_DIR, deps);
}

/**
 * Creates `.gitwand/bots/<name>` (`create_bot_at`): false when a file of that name
 * exists, which is left as it is. Never through a link, never over a file.
 */
export function devCreateBot(cwd, name, text, { safeRepoPath }) {
  if (typeof name !== "string" || !validActionFileName(name)) {
    throw new Error("A Bot file name uses letters, digits, - and _, and ends in .md.");
  }
  if (typeof text !== "string") throw new Error("text must be a string");
  if (Buffer.byteLength(text) > MAX_ACTION_BYTES) throw new Error("A Bot file is at most 32 KiB.");
  for (const [rel, isLeaf] of [[".gitwand", false], [BOTS_DIR, true]]) {
    const path = join(cwd, rel);
    if (folderState(path, rel, BOTS_DIR, isLeaf)) continue;
    try {
      mkdirSync(path);
    } catch (e) {
      throw new Error(`Cannot create ${rel}: ${e.message}`);
    }
  }
  const path = join(safeRepoPath(cwd, BOTS_DIR), name);
  let fd;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw new Error(`Cannot create ${BOTS_DIR}/${name}: ${e.message}`);
  }
  try {
    writeFileSync(fd, text);
  } catch (e) {
    // Ours, made just above: a half-written Bot is not left behind.
    try { unlinkSync(path); } catch { /* the write error is the one to tell */ }
    throw new Error(`Cannot write ${BOTS_DIR}/${name}: ${e.message}`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** What `gh_job_log_tail` returns (the last 64 KiB). */
export const JOB_LOG_TAIL_BYTES = 64 * 1024;
/** A log bigger than this is refused (`JOB_LOG_READ_MAX`). */
export const JOB_LOG_READ_MAX = 32 << 20;
/** The whole job log request (`JOB_LOG_TIMEOUT`). */
export const JOB_LOG_TIMEOUT_MS = 30_000;

/**
 * Mirror of `log_tail` (commands/gh.rs): the last `cap` bytes of `buf`, from the
 * first full line. A tail with no newline is kept as is; a cut inside a
 * multi-byte character decodes lossily.
 * @param {Uint8Array} buf
 * @param {number} cap
 * @returns {{ text: string, truncated: boolean }}
 */
export function devLogTail(buf, cap) {
  const decode = (b) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
  if (buf.length <= cap) return { text: decode(buf), truncated: false };
  const start = buf.length - cap;
  let tail = buf.subarray(start);
  if (buf[start - 1] !== 0x0a) {
    // The last byte is not searched: a tail whose only newline ends it stays whole.
    const i = tail.subarray(0, tail.length - 1).indexOf(0x0a);
    if (i >= 0) tail = tail.subarray(i + 1);
  }
  return { text: decode(tail), truncated: true };
}
