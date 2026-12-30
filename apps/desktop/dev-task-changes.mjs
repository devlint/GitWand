// v4 Files mode — dev-server mirror of the Rust task changes
// (`src-tauri/src/worktree/changes.rs`, `changes/diff.rs` and the commands of
// `commands/task_changes.rs`): what a task changed since it left its target
// branch, and one file's diff since the merge-base. Read-only. Same rules, same
// error strings; git runs through argument arrays, never an interpolated
// string. Held to the Rust side by `tests/parity/task-changes.test.mjs`.
//
// The helpers that live in `dev-server.mjs` (the path guard, the hunk parser,
// the diff truncation) are handed in as `deps`: that file runs a server on
// import, so this module cannot import it.

import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBin } from "./dev-bin.mjs";

/** Rows beyond this are dropped and `truncated` is set. */
const MAX_FILES = 5000;
/** Untracked files above this size are listed with 0 lines. */
const MAX_COUNT_BYTES = 5 * 1024 * 1024;
const U32_MAX = 4294967295;

/** A request the command refuses before running: the dev route answers 400. */
const invalid = (message) => Object.assign(new Error(message), { status: 400 });

// ── git ─────────────────────────────────────────────────────────────────────

const text = (buf) => buf.toString("utf-8");

/** The git the rest of the dev-server runs (`dev-bin.mjs`). */
const GIT = resolveBin("git");

/**
 * No output cap, like the Rust side: a status over a big repo passes 1 MB. Async,
 * so a slow git does not hold up the other requests of the dev-server. `input`
 * is written to stdin (none: stdin is closed at once).
 */
function spawnGit(root, args, label = `git ${args[0] ?? ""}`, input = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(GIT, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let spawned = false;
    let spawnError = null;
    let writeError = null;
    child.on("spawn", () => {
      spawned = true;
    });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    // EPIPE: git exited before reading its input; git's own message is the answer.
    child.stdin.on("error", (e) => {
      writeError = e;
    });
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (status) => {
      if (spawnError !== null && !spawned) {
        reject(new Error(`${label}: ${spawnError.message}`));
        return;
      }
      resolve({
        status,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        error: spawnError ?? writeError ?? undefined,
      });
    });
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

/** Rust `git_try`: `null` when git exits non-zero (an absent ref or config key: a normal answer). */
async function gitTry(root, args) {
  const r = await spawnGit(root, args);
  return r.status === 0 ? r.stdout : null;
}

/**
 * Rust `git_subcommand`: the subcommand of a git argument list, past global
 * options: `-c <k=v>` pairs (the patch config prefix) and flags like
 * `--literal-pathspecs`.
 */
function gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c") i++;
    else if (!args[i].startsWith("-")) return args[i];
  }
  return "";
}

/** Rust `git_run`: stdout, or an error carrying git's trimmed stderr. */
async function gitRun(root, args) {
  const r = await spawnGit(root, args);
  if (r.status === 0) return r.stdout;
  throw new Error(`git ${gitSubcommand(args)} failed: ${text(r.stderr).trim()}`);
}

/** Rust `git_ok`: trimmed stdout, `null` on a failure or an empty answer. */
async function gitOk(root, args) {
  const out = await gitTry(root, args);
  if (out === null) return null;
  const t = text(out).trim();
  return t === "" ? null : t;
}

const currentBranch = (root) => gitOk(root, ["symbolic-ref", "--short", "-q", "HEAD"]);

async function commitOf(root, rev) {
  if (rev === "" || rev.startsWith("-")) return null;
  return await gitOk(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
}

const refExists = async (root, full) => (await gitTry(root, ["show-ref", "--verify", "--quiet", full])) !== null;

/**
 * The repository's default branch as a ref usable here: the local branch when
 * there is one, else its remote-tracking ref. `origin/HEAD`'s target, else
 * `main`, else `master`.
 */
async function defaultBranchRef(root) {
  const head = await gitOk(root, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const prefix = "refs/remotes/origin/";
  const fromHead = head !== null && head.startsWith(prefix) && head.length > prefix.length ? head.slice(prefix.length) : null;
  for (const name of [...(fromHead === null ? [] : [fromHead]), "main", "master"]) {
    if (await refExists(root, `refs/heads/${name}`)) return name;
    if (await refExists(root, `refs/remotes/origin/${name}`)) return `origin/${name}`;
  }
  return null;
}

async function upstreamOf(root) {
  const up = await gitOk(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (up === null) return null;
  return await commitOf(root, up) === null ? null : up;
}

/**
 * Mirror of `resolve_target`: the branch the task is compared with, and the
 * rule that chose it. The upstream is only the target of a task that sits on
 * its own target (the main checkout on `main`).
 */
export async function resolveTarget(root) {
  const branch = await currentBranch(root);
  const config = async (key) => (branch === null ? null : await gitOk(root, ["config", "--get", `branch.${branch}.${key}`]));
  const candidates = [
    ["stack-parent", await config("gitwandParent")],
    ["created-from", await config("gitwandSource")],
    ["default-branch", await defaultBranchRef(root)],
  ];
  for (const [source, name] of candidates) {
    if (name === null) continue;
    if (await commitOf(root, name) === null) continue;
    if (branch === name) {
      // What is not pushed yet is what the task changed.
      const up = await upstreamOf(root);
      return up === null ? null : { ref: up, source: "upstream" };
    }
    return { ref: name, source };
  }
  return null;
}

// ── Parsing ─────────────────────────────────────────────────────────────────

/** The remainder of `tok` after its `n`th space (Rust `splitn(n + 1, ' ').nth(n)`), or null. */
function afterSpaces(tok, n) {
  let at = 0;
  for (let i = 0; i < n; i++) {
    const next = tok.indexOf(" ", at);
    if (next < 0) return null;
    at = next + 1;
  }
  return tok.slice(at);
}

/** `X` and `Y` of a status entry (its second field), `.` when missing. */
function statusXy(tok) {
  const field = tok.split(" ")[1] ?? "..";
  const chars = [...field];
  return [chars[0] ?? ".", chars[1] ?? "."];
}

/** The one argument list of the status every mode reads. */
// `--renames` (git >= 2.18): paired like `diff -M`, whatever the config says. Only the
// `uncommitted` marks of the normal mode still use the status pairing; rows come from `diff -M`.
const STATUS_ARGS = ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all", "--renames"];

/** Mirror of `parse_status`: one entry per `git status --porcelain=v2 -z` record. */
function parseStatus(raw) {
  const tokens = text(raw).split("\0");
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    switch (tok[0]) {
      case "1": {
        const [x, y] = statusXy(tok);
        const path = afterSpaces(tok, 8);
        if (path !== null) out.push({ path, oldPath: null, x, y, conflicted: false });
        break;
      }
      case "2": {
        const [x, y] = statusXy(tok);
        const old = i + 1 < tokens.length ? tokens[++i] : null;
        const path = afterSpaces(tok, 9);
        if (path !== null) out.push({ path, oldPath: old, x, y, conflicted: false });
        break;
      }
      case "u": {
        const [x, y] = statusXy(tok);
        const path = afterSpaces(tok, 10);
        if (path !== null) out.push({ path, oldPath: null, x, y, conflicted: true });
        break;
      }
      case "?":
        if (tok.startsWith("? ")) out.push({ path: tok.slice(2), oldPath: null, x: "?", y: "?", conflicted: false });
        break;
      default:
    }
  }
  return out;
}

/** The status letter of a status entry, relative to `HEAD`. */
function statusLetter({ x, y, conflicted }) {
  if (conflicted) return "M";
  if (x === "?" || x === "A" || (x === "." && y === "A")) return "A";
  if (x === "D" || y === "D") return "D";
  if (x === "R" || y === "R") return "R";
  if (x === "T" || y === "T") return "T";
  return "M";
}

/** Rust `str::parse::<u32>().unwrap_or(0)` on a numstat count. */
function u32(s) {
  if (!/^\+?\d+$/.test(s)) return 0;
  const n = Number(s);
  return n > U32_MAX ? 0 : n;
}

const counts = (additions = 0, deletions = 0, binary = false) => ({ additions, deletions, binary });

/** `git diff -z --numstat` output: path -> counts. A rename is keyed by its new path. */
function parseNumstat(raw) {
  const tokens = text(raw).split("\0");
  const out = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const first = tok.indexOf("\t");
    const second = first < 0 ? -1 : tok.indexOf("\t", first + 1);
    if (second < 0) continue;
    const a = tok.slice(0, first);
    const d = tok.slice(first + 1, second);
    const p = tok.slice(second + 1);
    let path = p;
    if (p === "") {
      i++; // the old name
      path = i + 1 < tokens.length ? tokens[++i] : "";
    }
    out.set(path, counts(u32(a), u32(d), a === "-" && d === "-"));
  }
  return out;
}

/** `git diff -M -z --name-status` output: [status, path, old path]. */
function parseNameStatus(raw) {
  const tokens = text(raw).split("\0");
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const st = tokens[i];
    const first = st[0];
    if (first === undefined) continue;
    // `diff -M` never emits `C` (not even with `diff.renames=copies`): a defensive guard.
    if (first === "R" || first === "C") {
      const old = tokens[++i] ?? "";
      const next = tokens[++i] ?? "";
      out.push(["R", next, old]);
    } else if (i + 1 < tokens.length) {
      const path = tokens[++i];
      out.push([first === "A" || first === "D" || first === "T" ? first : "M", path, null]);
    }
  }
  return out;
}

// ── Counting ────────────────────────────────────────────────────────────────

/**
 * Mirror of `count_untracked`: lines of an untracked file as `git diff` would
 * count them, every line an addition. A NUL byte in the first 8000 bytes (git's
 * own test) makes it binary. A symlink is one line (its target). Anything that
 * is not a regular file, is unreadable or is over 5 MiB: 0. Streamed.
 */
function countUntracked(root, rel) {
  const path = join(root, rel);
  let meta;
  try {
    meta = lstatSync(path);
  } catch {
    return counts();
  }
  if (meta.isSymbolicLink()) return counts(1);
  if (!meta.isFile() || meta.size > MAX_COUNT_BYTES) return counts();
  let fd;
  try {
    fd = openSync(path, "r");
  } catch {
    return counts();
  }
  try {
    const buf = Buffer.alloc(8192);
    let seen = 0;
    let newlines = 0;
    let last = null;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const sniff = Math.min(Math.max(8000 - seen, 0), n);
      if (buf.subarray(0, sniff).includes(0)) return counts(0, 0, true);
      seen += n;
      for (let i = 0; i < n; i++) if (buf[i] === 0x0a) newlines++;
      last = buf[n - 1];
    }
    return counts(newlines + (last !== null && last !== 0x0a ? 1 : 0));
  } catch {
    return counts();
  } finally {
    closeSync(fd);
  }
}

const changedFile = (path, oldPath, status, c, uncommitted, conflicted) => ({
  path,
  oldPath,
  status,
  additions: c.additions,
  deletions: c.deletions,
  binary: c.binary,
  uncommitted,
  conflicted,
});

/** UTF-8 byte order, like Rust's `String::cmp`. */
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/**
 * Mirror of `finish`: sorts, caps, then (only for the rows kept) counts the
 * lines of the untracked files: the cap limits the work as well as the result.
 */
function finish(root, target, mergeBase, diffBase, files, untracked, reason) {
  files.sort((a, b) => byBytes(a.path, b.path));
  const truncated = files.length > MAX_FILES;
  files.length = Math.min(files.length, MAX_FILES);
  for (const f of files) {
    if (!untracked.has(f.path)) continue;
    const c = countUntracked(root, f.path);
    f.additions = c.additions;
    f.binary = c.binary;
    if (c.binary) f.deletions = 0;
  }
  return { target, mergeBase, diffBase, files, truncated, uncommittedOnly: reason !== null, reason };
}

const untrackedPaths = (entries) => new Set(entries.filter((e) => e.x === "?").map((e) => e.path));

/**
 * Mirror of `uncommitted_only`: with a `HEAD`, the rows are the normal mode's
 * against `HEAD` (`diff -M HEAD` pairs HEAD -> working tree, whatever
 * `status.renameLimit` says); without a commit the status is the whole answer.
 */
async function uncommittedOnly(target, mergeBase, reason, root) {
  // Resolved once: a commit landing between the git calls cannot make them
  // read different trees, nor `HEAD:<path>` of a newer commit.
  const head = await commitOf(root, "HEAD");
  if (head !== null) return await changesSince(root, head, target, mergeBase, reason, true);
  const entries = parseStatus(await gitRun(root, STATUS_ARGS));
  const files = entries.map((e) => changedFile(e.path, e.oldPath, statusLetter(e), counts(), true, e.conflicted));
  return finish(root, target, mergeBase, null, files, untrackedPaths(entries), reason);
}

/**
 * Mirror of `changes_since`: every file that differs between `base` and the
 * working tree. `status` only adds the untracked files, the unmerged paths and
 * which rows are uncommitted (`allUncommitted`: all, when `base` is `HEAD`).
 * `target`, `mergeBase` and `reason` are reported as given.
 */
async function changesSince(root, base, target, mergeBase, reason, allUncommitted) {
  // `--`: `base` is a revision, never a path, even with a file named like the
  // id on disk (`git diff <id>` would call it ambiguous).
  const nameStatus = await gitRun(root, ["diff", "-M", "-z", "--name-status", base, "--"]);
  const numstat = await gitRun(root, ["diff", "-M", "-z", "--numstat", base, "--"]);
  const entries = parseStatus(await gitRun(root, STATUS_ARGS));

  const byPath = parseNumstat(numstat);
  // A path or the old path of a rename git status pairs is uncommitted, even
  // when `diff <base>` does not pair them.
  const dirty = new Set(entries.flatMap((e) => (e.oldPath === null ? [e.path] : [e.path, e.oldPath])));
  const conflicted = new Set(entries.filter((e) => e.conflicted).map((e) => e.path));

  const rows = new Map();
  const restored = new Set();
  for (const [st, path, old] of parseNameStatus(nameStatus)) {
    const d = allUncommitted || dirty.has(path) || (old !== null && dirty.has(old));
    rows.set(path, changedFile(path, old, st, byPath.get(path) ?? counts(), d, conflicted.has(path)));
  }
  // The source of a rename: the base had it, `diff -M` has no row for it. An
  // untracked file at that path is the source recreated.
  const renameSources = new Set([...rows.values()].filter((r) => r.status === "R" && r.oldPath !== null).map((r) => r.oldPath));
  for (const e of entries) {
    if (e.x === "?") {
      const r = rows.get(e.path);
      if (r === undefined && renameSources.has(e.path)) {
        // The base had a blob there: a modification against it, as the diff
        // of the path says.
        rows.set(e.path, changedFile(e.path, null, "M", counts(), true, false));
        restored.add(e.path);
      } else if (r === undefined) {
        rows.set(e.path, changedFile(e.path, null, "A", counts(), true, false));
      } else {
        // Deleted since the base, back on disk as an untracked file: `diff
        // <base>` calls it deleted, but it exists.
        if (r.status === "D") {
          r.status = "M";
          restored.add(e.path);
        }
        r.uncommitted = true;
      }
    } else if (e.conflicted && !rows.has(e.path)) {
      // An unmerged path the diff left out.
      rows.set(e.path, changedFile(e.path, null, "M", counts(), true, true));
    }
  }
  const untracked = new Set([...untrackedPaths(entries)].filter((p) => !restored.has(p)));
  const changes = finish(root, target, mergeBase, base, [...rows.values()], untracked, reason);
  // After the cap, like the untracked counts: exact numbers for the files the
  // task deleted and that are back on disk, and no row when the file is
  // identical to the base's.
  const kept = [];
  for (const f of changes.files) {
    if (restored.has(f.path)) {
      const r = await restoredCounts(root, base, f.path);
      if (r === null) continue;
      f.additions = r.counts.additions;
      f.deletions = r.counts.deletions;
      f.binary = r.counts.binary;
      if (r.typechange) f.status = "T";
    }
    kept.push(f);
  }
  changes.files = kept;
  return changes;
}

// ── The restored file ───────────────────────────────────────────────────────

/**
 * Mirror of `working_object_id`: the object id of `path` as git would store
 * it — a symlink is its link text (`hash-object -- <path>` follows it, and
 * fails on a dangling link or a link to a directory).
 */
async function workingObjectId(root, path) {
  const abs = join(root, path);
  let isLink = false;
  try {
    isLink = lstatSync(abs).isSymbolicLink();
  } catch {
    /* absent: hash-object reports it */
  }
  if (!isLink) return await gitRun(root, ["hash-object", "--", path]);
  let target;
  try {
    target = linkText(abs);
  } catch (e) {
    throw new Error(`read link ${path}: ${e.message}`);
  }
  const r = await spawnGit(root, ["hash-object", "--stdin"], "git hash-object", target);
  // Like Rust: a write error (EPIPE: git exited early) is not the answer, git's
  // own message is. A git that never ran has already rejected in `spawnGit`.
  if (r.status !== 0) throw new Error(`git hash-object failed: ${text(r.stderr).trim()}`);
  if (r.error) throw new Error(`git hash-object: ${r.error.message}`);
  return r.stdout;
}

/** Mirror of `link_text`: the text of the symlink at `abs` as git stores it. */
function linkText(abs) {
  const target = readlinkSync(abs, { encoding: "buffer" });
  if (process.platform === "win32") return Buffer.from(windowsLinkText(target.toString("utf-8")), "utf-8");
  return target;
}

/**
 * Mirror of `windows_link_text`: a Windows link target as git stores it, the
 * `\\?\` verbatim prefix dropped (`\\?\UNC\srv\x` is `\\srv\x`), then `\` as `/`.
 */
export function windowsLinkText(target) {
  let t = target;
  if (t.startsWith("\\\\?\\UNC\\")) t = `\\\\${t.slice(8)}`;
  else if (t.startsWith("\\\\?\\")) t = t.slice(4);
  return t.replaceAll("\\", "/");
}

/** Mirror of `symlinks_enabled`: `core.symlinks`, true when unset. */
async function symlinksEnabled(root) {
  const out = await gitTry(root, ["config", "--bool", "core.symlinks"]);
  return out === null ? true : text(out).trim() !== "false";
}

/** Mirror of `base_mode`: the mode of the entry of `path` at `base`, empty when `ls-tree` lists nothing. */
async function baseMode(root, base, path) {
  const out = await gitRun(root, ["--literal-pathspecs", "ls-tree", "-z", base, "--", path]);
  const end = out.indexOf(0x20);
  return text(end < 0 ? Buffer.alloc(0) : out.subarray(0, end));
}

function writePrivate(file, bytes, path, what) {
  try {
    writeFileSync(file, bytes, { flag: "wx" });
  } catch (e) {
    throw new Error(`${what} of ${path}: ${e.message}`);
  }
}

/**
 * Mirror of `restored_base_file`: the base side of a restored path, for a file
 * on disk that was deleted and recreated; `null` when the working file is the
 * same content and the same type. A link is never handed to `git diff
 * --no-index` (it follows links to decide whether a side is a directory, and
 * fails when only one side is): the base blob is always a regular file in a
 * private temp dir, and a link on disk is copied there too as its text, so
 * links are compared as text. A regular file on disk is diffed in place.
 * Identity is decided by object id (the working file hashed through the
 * repo's clean filters), so a mode difference or a line-ending filter cannot
 * make an identical file look changed; a link against a file with the same
 * text is still a type change. A link on disk is a link even when
 * `core.symlinks` is off (git stores it as 120000); only a base link checked
 * out as a plain file is excused then. A gitlink at the base has no blob:
 * `opaque`, always a type change.
 *
 * `use` gets `{ old, newSide, typechange, opaque }`; the directory is removed
 * after.
 */
async function withRestoredBase(root, base, path, use) {
  const mode = await baseMode(root, base, path);
  if (!["", "100644", "100755", "120000"].includes(mode)) {
    return use({ old: "", newSide: path, typechange: true, opaque: true });
  }
  const spec = `${base}:${path}`;
  const want = text(await gitRun(root, ["rev-parse", "--verify", spec])).trim();
  const have = text(await workingObjectId(root, path)).trim();
  const enabled = await symlinksEnabled(root);
  const baseLink = mode === "120000";
  const abs = join(root, path);
  let diskLink = false;
  try {
    diskLink = lstatSync(abs).isSymbolicLink();
  } catch {
    /* absent */
  }
  const typechange = baseLink !== diskLink && !(baseLink && !diskLink && !enabled);
  if (!typechange && want === have) return null;
  const blob = await gitRun(root, ["cat-file", "blob", spec]);
  let dir;
  try {
    // 0700, created fresh: never a pre-existing path.
    dir = mkdtempSync(join(tmpdir(), "gitwand-base-"));
  } catch (e) {
    throw new Error(`temp dir: ${e.message}`);
  }
  try {
    const old = join(dir, "base");
    writePrivate(old, blob, path, "base blob");
    let newSide = path;
    // Only a link on disk needs a copy (its text); a regular file is diffed in
    // place, whatever the base entry.
    if (diskLink) {
      let bytes;
      try {
        bytes = linkText(abs);
      } catch (e) {
        throw new Error(`read link ${path}: ${e.message}`);
      }
      newSide = join(dir, "work");
      writePrivate(newSide, bytes, path, "working copy");
    }
    return await use({ old, newSide, typechange, opaque: false });
  } finally {
    // Like Rust's `PrivateTempDir::drop`: a cleanup failure (a Windows
    // scanner holding the file) never replaces the answer.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* leaked temp dir */
    }
  }
}

/**
 * Mirror of `restored_counts`: `+a -d` of the file on disk against its blob at
 * `base`; `null` when same content. A `git diff` that failed (exit 1, nothing
 * on stdout, a message on stderr) is not "same content": the row stays, with
 * no numbers.
 */
async function restoredCounts(root, base, path) {
  // Like Rust: an error of the restored-base step (a file the process cannot
  // read) keeps the row with no numbers instead of failing the list.
  let step;
  try {
    step = await restoredCountsStep(root, base, path);
  } catch (e) {
    if (e instanceof DiffFailed) throw e;
    return { counts: counts(), typechange: false };
  }
  return step;
}

class DiffFailed extends Error {}

async function restoredCountsStep(root, base, path) {
  const run = async ({ old, newSide, typechange, opaque }) => {
    if (opaque) return { counts: counts(), typechange };
    let r;
    try {
      r = await spawnGit(root, ["diff", "--no-index", "--numstat", "-z", "--", old, newSide]);
    } catch (e) {
      // Rust fails the list here (`git diff: <io error>`): not a 0/0 row.
      throw new DiffFailed(e.message);
    }
    if (r.status === 0) return typechange ? { counts: counts(), typechange } : null;
    if (r.status === 1 && r.stdout.length === 0 && r.stderr.length > 0) return { counts: counts(), typechange };
    if (r.status === 1) {
      // Rust reads a BTreeMap: the record with the smallest path, in bytes.
      const c = [...parseNumstat(r.stdout).entries()].sort((a, b) => byBytes(a[0], b[0]))[0]?.[1];
      // Listed whatever the numbers for a type change (a link and a file of
      // the same text are 0 0, as `git diff` says).
      if (typechange) return { counts: c ?? counts(), typechange };
      // No numbers, or a text file with none changed (a mode-only difference):
      // nothing differs in content.
      return c && (c.binary || c.additions > 0 || c.deletions > 0) ? { counts: c, typechange } : null;
    }
    throw new DiffFailed(`git diff failed: ${text(r.stderr).trim()}`);
  };
  return await withRestoredBase(root, base, path, run);
}

// ── task_changes ────────────────────────────────────────────────────────────

/** Mirror of `canonical_cwd`: the cwd, trimmed and guarded. */
function canonicalCwd(cwd, deps) {
  try {
    return deps.safeRepoPath(String(cwd ?? "").trim(), ".");
  } catch (e) {
    throw invalid(`invalid cwd: ${e.message}`);
  }
}

/**
 * Mirror of `task_changes`: every file the task changed since the merge-base
 * with its target, the uncommitted ones marked; the uncommitted changes alone,
 * with the reason, when no target or merge-base can be found.
 */
export async function devTaskChanges(cwd, deps) {
  const root = canonicalCwd(cwd, deps);
  if (await commitOf(root, "HEAD") === null) return await uncommittedOnly(null, null, "no-target", root);
  if (await currentBranch(root) === null) return await uncommittedOnly(null, null, "detached", root);
  const target = await resolveTarget(root);
  if (target === null) return await uncommittedOnly(null, null, "no-target", root);
  const base = await commitOf(root, target.ref) !== null ? await gitOk(root, ["merge-base", "HEAD", target.ref]) : null;
  if (base === null) return await uncommittedOnly(target, null, "no-merge-base", root);

  return await changesSince(root, base, target, base, null, false);
}

// ── task_file_diff ──────────────────────────────────────────────────────────

/** A full object id (SHA-1 or SHA-256). Anything else could be read by git as an option or a revision expression. */
const isObjectId = (s) => (s.length === 40 || s.length === 64) && /^[0-9a-fA-F]+$/.test(s);

/** Mirror of `guarded_rel`: `path` checked against the repo and cleaned to what git is handed. */
function guardedRel(root, cwd, path, deps) {
  if (typeof path !== "string") throw invalid("path must be a string");
  if (path.endsWith("/")) throw invalid(`${path} is a directory, it has no diff`);
  let rel;
  try {
    const guarded = deps.safeRepoPath(cwd, path);
    if (guarded === root) throw new Error("path must not be the repository root");
    rel = deps.repoRelativePath(cwd, root, path, guarded);
  } catch (e) {
    throw invalid(e.message);
  }
  return rel;
}

/**
 * Mirror of `scan_header`: what the header lines of a patch say that the hunk
 * parser does not. Hunk body lines always start with `+`, `-`, ` ` or `\`, so
 * scanning the whole patch cannot be fooled by file content.
 */
function scanHeader(patch) {
  const h = { deleted: false, added: false, renamed: false, binary: false };
  for (const line of patch.split("\n")) {
    if (line.startsWith("deleted file mode")) h.deleted = true;
    else if (line.startsWith("new file mode")) h.added = true;
    else if (line.startsWith("rename from ")) h.renamed = true;
    else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) h.binary = true;
  }
  return h;
}

/**
 * Mirror of `no_index_diff`: `git diff --no-index <old> <new>` with the patch
 * options pinned. Exit 1 means "they differ"; a failure (an unreadable path, a
 * directory) is exit 128, or exit 1 with nothing on stdout and a message on
 * stderr.
 */
async function noIndexDiff(root, oldSide, newSide, deps) {
  const r = await spawnGit(root, [
    "--literal-pathspecs",
    ...deps.patchConfig,
    "diff",
    "--no-index",
    "--no-textconv",
    ...deps.patchFlags,
    "--",
    oldSide,
    newSide,
  ], "git diff");
  const failed = r.status === 0 ? false : r.status === 1 ? r.stdout.length === 0 && r.stderr.length > 0 : true;
  if (failed) throw new Error(`git diff failed: ${text(r.stderr).trim()}`);
  return r.stdout;
}

/**
 * Mirror of `task_file_diff`: the diff of `path` between `mergeBase` and the
 * working tree (committed and unsaved edits together). `oldPath` is where the
 * file came from when the list reported a rename. A file git does not track has
 * no blob at the merge-base: it is shown as a whole-file addition.
 *
 * `deps`: `safeRepoPath`, `repoRelativePath`, `parseDiffHunks(text)` →
 * `{ hunks, status }`, `openedFile(path)` → its path or a throw (`RepoDir::file`),
 * `truncateDiffOutput(buffer)` → `{ text, truncatedFromBytes }`,
 * `patchConfig` and `patchFlags` (the `PATCH_CONFIG` / `PATCH_FLAGS` of
 * `dev-server.mjs`).
 */
export async function devTaskFileDiff(cwd, path, mergeBase, oldPath, deps) {
  const cwdPath = canonicalCwd(cwd, deps);
  if (typeof mergeBase !== "string" || !isObjectId(mergeBase)) {
    throw invalid("invalid merge base: expected a full object id");
  }
  let root;
  try {
    root = realpathSync.native(cwdPath);
  } catch (e) {
    throw invalid(`cwd does not resolve: ${e.message}`);
  }
  const gitPath = guardedRel(root, cwdPath, path, deps);
  const gitOld = oldPath === undefined || oldPath === null ? null : guardedRel(root, cwdPath, oldPath, deps);

  // Untracked: on disk but not in the index. A file gone from both (a
  // committed file the task deleted) is a deletion, diffed against the blob.
  let onDisk = true;
  try {
    lstatSync(join(root, gitPath));
  } catch {
    onDisk = false;
  }
  // Untracked: on disk and listed by git status, so not ignored (an ignored
  // file the task untracked is a deletion in the list).
  const untracked =
    onDisk && (await gitRun(root, ["--literal-pathspecs", "ls-files", "-o", "--exclude-standard", "-z", "--", gitPath])).length > 0;
  if (untracked) {
    // Read from the disk, not from git: the rules of `read_file`.
    try {
      deps.openedFile(path);
    } catch (e) {
      throw invalid(e.message);
    }
  }
  // Deleted by a task commit, then recreated: the list shows it against its
  // blob at the merge-base, so the diff does too. The temp file only names the
  // old side; hunks carry no paths.
  // A tree at the base (a directory the task removed, a file now at its path)
  // is not restored: the list is name-status, which lists blobs only, and
  // calls it an addition.
  const restored = untracked && ["100644", "100755", "120000", "160000"].includes(await baseMode(root, mergeBase, gitPath));

  let raw;
  // The restored path's type change, known from the types (null: same as the base).
  let restoredType = null;
  if (restored) {
    const r = await withRestoredBase(root, mergeBase, gitPath, async ({ old, newSide, typechange, opaque }) => ({
      // A gitlink at the base: nothing to compare, only a type change.
      raw: opaque ? Buffer.alloc(0) : await noIndexDiff(root, old, newSide, deps),
      typechange,
    }));
    // Same content as at the merge-base: nothing changed.
    raw = r === null ? Buffer.alloc(0) : r.raw;
    restoredType = r;
  } else if (untracked) {
    let isLink = false;
    try {
      isLink = lstatSync(join(root, gitPath)).isSymbolicLink();
    } catch {
      /* gone */
    }
    if (isLink) {
      // `--no-index` follows a link (to a directory it fails): diff its text,
      // as a copy in a private temp dir.
      let bytes;
      try {
        bytes = linkText(join(root, gitPath));
      } catch (e) {
        throw new Error(`read link ${gitPath}: ${e.message}`);
      }
      let dir;
      try {
        dir = mkdtempSync(join(tmpdir(), "gitwand-base-"));
      } catch (e) {
        throw new Error(`temp dir: ${e.message}`);
      }
      try {
        const work = join(dir, "work");
        writePrivate(work, bytes, gitPath, "working copy");
        raw = await noIndexDiff(root, "/dev/null", work, deps);
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          /* leaked temp dir */
        }
      }
    } else {
      raw = await noIndexDiff(root, "/dev/null", gitPath, deps);
    }
  } else {
    // Both paths when the list reported a rename. If git does not pair them the
    // output would carry the old file's section too: ask again for the file alone.
    const trackedDiff = (specs) =>
      gitRun(root, [
        "--literal-pathspecs",
        ...deps.patchConfig,
        "diff",
        "-M",
        "--no-textconv",
        ...deps.patchFlags,
        mergeBase,
        "--",
        ...specs,
      ]);
    if (gitOld !== null) {
      const paired = await trackedDiff([gitOld, gitPath]);
      raw = scanHeader(text(paired)).renamed ? paired : await trackedDiff([gitPath]);
    } else {
      raw = await trackedDiff([gitPath]);
    }
  }

  const { text: patch, truncatedFromBytes } = deps.truncateDiffOutput(raw);
  const { hunks, status: parsedStatus } = deps.parseDiffHunks(patch);
  const header = scanHeader(patch);
  let status;
  let oldOut = null;
  if (restoredType !== null) {
    // A restored path: the types are known, not read off the patch (a link
    // against a link is one `modified` section, a file against a link a
    // deletion and an addition). The list's `T` / `M` row.
    status = restoredType.typechange ? "typechange" : "modified";
  } else if (header.deleted && header.added) {
    // File to symlink or back: git prints a deletion and an addition of the
    // same path, both kept (old side first). The list's `T` row.
    status = "typechange";
  } else if (header.renamed) {
    status = "renamed";
    oldOut = gitOld;
  } else if (header.deleted) status = "deleted";
  else if (restored) status = "modified";
  else status = parsedStatus ?? "modified";

  return {
    path,
    hunks,
    status,
    ...(oldOut !== null ? { oldPath: oldOut } : {}),
    ...(truncatedFromBytes !== undefined ? { truncatedFromBytes } : {}),
    ...(header.binary ? { binary: true } : {}),
  };
}

// ── git_ahead_behind ────────────────────────────────────────────────────────

/** Rust `valid_ref`: not empty, not option-like, no control character. */
const validRef = (r) => r !== "" && !r.startsWith("-") && !/[\u0000-\u001f\u007f-\u009f]/.test(r);

/** Rust `counts`: `[behind, ahead]` of the ref against `HEAD`. */
async function standingCounts(root, oid, headOid) {
  const num = (t) => {
    if (!/^\d+$/.test(t ?? "")) throw new Error(`unexpected rev-list output: ${JSON.stringify(t ?? "")}`);
    return Number(t);
  };
  if (headOid === null) {
    const out = await gitOk(root, ["rev-list", "--count", oid]);
    if (out === null) throw new Error("git rev-list failed");
    return [num(out.trim()), 0];
  }
  const out = await gitOk(root, ["rev-list", "--left-right", "--count", `${oid}...${headOid}`]);
  if (out === null) throw new Error("git rev-list failed");
  const [behind, ahead] = out.split(/\s+/);
  return [num(behind), num(ahead)];
}

/** Rust `remote_of_tracking`: the configured remote whose `<name>/` prefixes the ref, longest first. */
async function remoteOfTracking(root, ref) {
  if (!await refExists(root, `refs/remotes/${ref}`)) return null;
  const names = (await gitOk(root, ["remote"]) ?? "")
    .split("\n")
    .map((n) => n.trim())
    .filter((n) => n !== "")
    .sort((a, b) => Buffer.byteLength(b) - Buffer.byteLength(a));
  return names.find((n) => ref.startsWith(`${n}/`)) ?? null;
}

/**
 * Mirror of `git_ahead_behind`: a ref's standing against the task's `HEAD`.
 * A branch wins over a same-named tag; an unborn `HEAD` counts behind only.
 */
export async function devGitAheadBehind(cwd, ref, deps) {
  const root = canonicalCwd(cwd, deps);
  ref = String(ref ?? "");
  if (!validRef(ref)) throw invalid("invalid ref");
  const full = `refs/heads/${ref}`;
  const localBranch = await refExists(root, full);
  const oid = await commitOf(root, localBranch ? full : ref);
  if (oid === null) throw new Error(`unknown ref: ${ref}`);
  const headOid = await commitOf(root, "HEAD");
  const [behind, ahead] = await standingCounts(root, oid, headOid);
  let upstream = null;
  let remote;
  if (localBranch) {
    const configured = await gitOk(root, ["config", "--get", `branch.${ref}.remote`]);
    remote = configured === null || configured === "." ? null : configured;
    const spec = `${ref}@{upstream}`;
    if (await commitOf(root, spec) !== null) upstream = await gitOk(root, ["rev-parse", "--abbrev-ref", spec]);
  } else {
    remote = await remoteOfTracking(root, ref);
  }
  return { oid, headOid, ahead, behind, localBranch, upstream, remote };
}
