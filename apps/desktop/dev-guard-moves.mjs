// v4 — Dev-server mirror of `src-tauri/src/commands/guard_moves.rs` and
// `src-tauri/src/own_writes.rs`: what an agent session left in git that a
// guardrail did not stop, read from git's journals. Held to the Rust side by
// `tests/parity/guardrails.test.mjs`.

import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_READ = 256 * 1024;
const TRUNKS = ["main", "master"];
const COMMITS = ["", "commit", "cherry-pick", "revert", "am", "history", "replay", "fast-import"];

// ── GitWand's own commits ───────────────────────────────────────────────────

const MAX_WINDOWS = 200;
const windows = [];
const seconds = () => Math.floor(Date.now() / 1000);

/** GitWand starts to write commits; the answer ends it. */
export function beginOwnWrite() {
  if (windows.length >= MAX_WINDOWS) {
    const done = windows.findIndex((w) => w.to !== null);
    if (done >= 0) windows.splice(done, 1);
  }
  const w = { from: seconds(), to: null };
  windows.push(w);
  return () => {
    w.to ??= seconds();
  };
}

/** Mirror of `writes_commits`: a terminal and a run take the identity for their agent's commits. */
export const writesCommits = (route, body) =>
  typeof body === "object" && body !== null && Object.hasOwn(body, "identity") && !/^\/api\/(terminal|run)-/.test(route);

const isOwn = (second) => windows.some((w) => w.from <= second && (w.to === null || second <= w.to));

// ── The journals ────────────────────────────────────────────────────────────

const isZero = (id) => /^0+$/.test(id);

/** `git worktree add` says nothing either, from no commit at all. */
const isCommit = (e) => COMMITS.includes(e.action) && !(e.action === "" && isZero(e.old));

export function parseEntry(line) {
  const m = /^([0-9a-f]{40,}) ([0-9a-f]{40,}) ([^\t]*)(?:\t(.*))?$/i.exec(line);
  const at = m && /^.*> (\d+)(?: .*)?$/.exec(m[3]);
  return at ? { old: m[1], new: m[2], at: Number(at[1]), action: (m[4] ?? "").split(/[: ]/)[0], line } : null;
}

const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};
const tailOf = (path) => ({ path, read: sizeOf(path) });

function readFrom(path, start) {
  let fd;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(fd);
    const from = start(size);
    const buf = Buffer.alloc(Math.min(MAX_READ, size - from));
    return { from, buf: buf.subarray(0, buf.length ? readSync(fd, buf, 0, buf.length, from) : 0) };
  } finally {
    closeSync(fd);
  }
}

function next(tail) {
  // Expired by `git gc`: what is left was read, or is lost.
  const got = readFrom(tail.path, (size) => Math.min(tail.read, size));
  if (!got) return [];
  const end = got.buf.lastIndexOf(10);
  tail.read = got.from + (end >= 0 ? end + 1 : got.buf.length === MAX_READ ? MAX_READ : 0);
  return end < 0 ? [] : got.buf.subarray(0, end).toString("utf8").split("\n").map(parseEntry).filter(Boolean);
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return (r.status === 0 && r.stdout.trim()) || null;
}

function protectedBranches(cwd) {
  const names = new Set(TRUNKS);
  const prefix = "refs/remotes/origin/";
  const head = git(cwd, ["symbolic-ref", "-q", `${prefix}HEAD`]);
  if (head?.startsWith(prefix)) names.add(head.slice(prefix.length));
  const branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch) {
    const config = (key) => git(cwd, ["config", "--get", `branch.${branch}.${key}`]);
    const into = config("gitwandParent") ?? config("gitwandSource");
    if (into) names.add(into);
    names.delete(branch);
  }
  return [...names].filter((n) => !n.includes("\\") && n.split("/").every((p) => p && p !== "." && p !== "..")).sort();
}

/** Mirror of `Folder::open`: null when git cannot say where its journals are. */
export function openFolder(cwd) {
  const [dir, common] = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])?.split(/\r?\n/) ?? [];
  if (!common) return null;
  return {
    cwd,
    common,
    head: join(dir, "logs", "HEAD"),
    commits: null,
    branches: protectedBranches(cwd).map((name) => ({ name, tail: tailOf(join(common, "logs", "refs", "heads", name)) })),
  };
}

export function holdCommits(folder, held) {
  folder.commits = held ? (folder.commits ?? tailOf(folder.head)) : null;
}

function headJournals(common) {
  let linked = [];
  try {
    linked = readdirSync(join(common, "worktrees")).map((n) => join(common, "worktrees", n));
  } catch {
    // no linked worktree
  }
  return [...linked, common].map((d) => readFrom(join(d, "logs", "HEAD"), (size) => Math.max(0, size - MAX_READ))?.buf.toString("utf8") ?? "");
}

const onARemote = (cwd, id) => git(cwd, ["for-each-ref", "--count=1", "--contains", id, "refs/remotes"]) !== null;
const asMove = (branch, entries) => (entries.length ? [{ branch, from: entries[0].old, to: entries.at(-1).new, count: entries.length }] : []);

/** Mirror of `Folder::read`: what moved since the last read. */
export function readMoves(folder) {
  const moves = folder.commits ? asMove(null, next(folder.commits).filter((e) => isCommit(e) && !isOwn(e.at))) : [];
  for (const { name, tail } of folder.branches) {
    const moved = next(tail).filter((e) => !isZero(e.old) && !isZero(e.new) && !isOwn(e.at));
    if (!moved.length) continue;
    const checkouts = new Set(headJournals(folder.common).flatMap((j) => j.split("\n")));
    moves.push(
      ...asMove(
        name,
        moved
          // The whole line: the agent's own commit has the same two ids.
          .filter((e) => !checkouts.has(e.line))
          .filter((e) => ![e.old, e.new].every((id) => onARemote(folder.cwd, id))),
      ),
    );
  }
  return moves;
}

/** Parity entry: every move the journals of `cwd` hold, from their start. */
export function allMoves(cwd) {
  const f = openFolder(cwd);
  if (!f) return [];
  holdCommits(f, true);
  for (const t of [f.commits, ...f.branches.map((b) => b.tail)]) t.read = 0;
  return readMoves(f);
}
