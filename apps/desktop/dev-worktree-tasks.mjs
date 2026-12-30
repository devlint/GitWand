// v4 — Dev-server mirror of the Rust task registry and agent lock
// (`src-tauri/src/worktree/tasks.rs`, `agent_lock.rs`, and the commands of
// `commands/worktree_tasks.rs`). `$GIT_COMMON_DIR/gitwand/tasks.json` holds one
// entry per worktree the workspace shows as a task (active) or keeps out of
// sight (archived). Same rules, same error strings, same file bytes' meaning:
// held to the Rust side by `tests/parity/worktree-tasks.test.mjs`.

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, writeSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";
import { devCommonDir, devFindRecord, devListedWorktree, devListLinked } from "./dev-worktree-service.mjs";

const VERSION = 1;
const MAX_ARCHIVED = 100;
const STATES = ["active", "archived"];
const KNOWN = ["id", "path", "name", "state", "createdAt", "archivedAt", "removed", "snapshotId", "dismissedPr"];
const WINDOWS = process.platform === "win32";

const nowSecs = () => Math.floor(Date.now() / 1000);
const newId = () => randomUUID().replaceAll("-", "");
const registryFile = (common) => join(common, "gitwand", "tasks.json");

// ── Paths ───────────────────────────────────────────────────────────────────

/**
 * Mirror of `tasks::resolve`: symlinks resolved. A folder that is gone is
 * resolved through its nearest existing ancestor, the missing tail normalized
 * lexically (`.` dropped, `..` pops).
 */
export function devResolveTaskPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    /* gone: through an ancestor */
  }
  const root = parse(path).root;
  const comps = [...(root ? [root] : []), ...path.slice(root.length).split(/[\\/]+/).filter((c) => c && c !== ".")];
  for (let n = comps.length - 1; n >= 1; n--) {
    let base;
    try {
      base = realpathSync.native(comps.slice(0, n).reduce((acc, c) => join(acc, c)));
    } catch {
      continue;
    }
    const tail = [];
    for (const c of comps.slice(n)) {
      if (c === "..") {
        if (tail.pop() === undefined) base = dirname(base);
      } else tail.push(c);
    }
    return tail.reduce((acc, c) => join(acc, c), base);
  }
  return path;
}

/** Mirror of `hooks::strip_verbatim`. */
function stripVerbatim(p) {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice("\\\\?\\UNC\\".length)}`;
  if (p.startsWith("\\\\?\\") && p[5] === ":") return p.slice(4);
  return p;
}

const displayPath = (p) => (WINDOWS ? stripVerbatim(p) : p);

/** Mirror of `record::record_key`. */
const recordKey = (raw) => (WINDOWS ? stripVerbatim(raw).replaceAll("/", "\\").toLowerCase() : raw);
const key = (raw) => recordKey(devResolveTaskPath(raw));

// ── File ────────────────────────────────────────────────────────────────────

/** Own data property: unlike `o[k] = v`, keeps a key named `__proto__`. */
const setOwn = (o, k, value) => Object.defineProperty(o, k, { value, enumerable: true, writable: true, configurable: true });

const isU64 = (v) => Number.isSafeInteger(v) && v >= 0;
const optional = (v, ok) => v === undefined || v === null || ok(v);

/** One entry as serde reads it: required fields checked, defaults filled. */
function parseEntry(raw, where) {
  const bad = () => new Error(`unreadable task registry ${where}: invalid task entry`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad();
  if (typeof raw.id !== "string" || typeof raw.path !== "string") throw bad();
  if (!STATES.includes(raw.state) || !isU64(raw.createdAt)) throw bad();
  if (
    !optional(raw.name, (v) => typeof v === "string") ||
    !optional(raw.archivedAt, isU64) ||
    !optional(raw.snapshotId, (v) => typeof v === "string") ||
    !optional(raw.dismissedPr, isU64) ||
    !(raw.removed === undefined || typeof raw.removed === "boolean")
  ) {
    throw bad();
  }
  const entry = {
    id: raw.id,
    path: raw.path,
    name: raw.name ?? null,
    state: raw.state,
    createdAt: raw.createdAt,
    archivedAt: raw.archivedAt ?? null,
    removed: raw.removed ?? false,
    snapshotId: raw.snapshotId ?? null,
    dismissedPr: raw.dismissedPr ?? null,
  };
  // Fields a newer GitWand wrote: kept through a rewrite.
  for (const [k, v] of Object.entries(raw)) if (!KNOWN.includes(k)) setOwn(entry, k, v);
  return entry;
}

/** Mirror of `tasks::read`: a missing file is empty; corrupt or unknown version throws. */
function readDisk(common) {
  const path = registryFile(common);
  let text;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    if (e.code === "ENOENT") return { version: VERSION, tasks: [], extra: {} };
    throw new Error(`cannot read ${path}: ${e.message}`);
  }
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`unreadable task registry ${path}: ${e.message}`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v) || !isU64(v.version)) {
    throw new Error(`unreadable task registry ${path}: invalid registry`);
  }
  if (v.tasks !== undefined && !Array.isArray(v.tasks)) {
    throw new Error(`unreadable task registry ${path}: invalid registry`);
  }
  const tasks = (v.tasks ?? []).map((e) => parseEntry(e, path));
  if (v.version !== VERSION) {
    throw new Error(`task registry ${path} has version ${v.version}, this GitWand reads version ${VERSION}`);
  }
  const extra = {};
  for (const [k, val] of Object.entries(v)) if (k !== "version" && k !== "tasks") setOwn(extra, k, val);
  return { version: VERSION, tasks, extra };
}

/** Mirror of `tasks::write`: atomic temp (its own, never shared) + rename. */
function writeDisk(common, disk) {
  const path = registryFile(common);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${newId()}.tmp`;
  const text = JSON.stringify({ version: disk.version, tasks: disk.tasks, ...disk.extra }, null, 2);
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    // A failed write (disk full) can leave a partial file behind.
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw new Error(`cannot write ${path}: ${e.message}`);
  }
}

/** Mirror of `tasks::load`. */
export function devTasksLoad(common) {
  return readDisk(common).tasks;
}

/** Mirror of `tasks::LOCK_WAIT` / `LOCK_STALE` (milliseconds). */
export const LOCK_WAIT_MS = 5_000;
export const LOCK_STALE_MS = 30_000;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Mirror of `tasks::claim`: the lock moved aside under a name of our own (one atomic step), or null. */
function claimLock(path) {
  const aside = `${path}.${newId()}.claim`;
  try {
    renameSync(path, aside);
    return aside;
  } catch {
    return null;
  }
}

/** Hard links, replaceable by tests (a filesystem without them: exFAT, FAT32, some network mounts). */
let link = linkSync;
/** Tests only: `fn` stands in for `linkSync`; null puts it back. */
export function __setLinkForTests(fn) {
  link = fn ?? linkSync;
}

/** `writeSync(fd, buffer, offset, length)`, replaceable by tests (short writes, disk full). */
let writeChunk = writeSync;
/** Tests only: `fn(fd, buffer, offset, length)` stands in for `writeSync`; null puts it back. */
export function __setTokenWriteForTests(fn) {
  writeChunk = fn ?? writeSync;
}

/** `closeSync`, replaceable by tests (a close that fails: some network mounts report write errors there). */
let closeFd = closeSync;
/** Tests only: `fn(fd)` stands in for `closeSync`; null puts it back. */
export function __setCloseForTests(fn) {
  closeFd = fn ?? closeSync;
}

/** Writes the whole token, however many calls it takes; a write that makes no progress throws. */
function writeToken(fd, token) {
  const buf = Buffer.from(token, "utf-8");
  for (let off = 0; off < buf.length; ) {
    const n = writeChunk(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw Object.assign(new Error("cannot write the lock token"), { code: "EIO" });
    off += n;
  }
}

/**
 * Mirror of `tasks::create_lock`: the lock holding `token`, a hard link of the
 * filled temp file, or (no hard links on that filesystem) an exclusive create
 * then the token; a token that cannot be written removes that file again, so
 * no empty lock blocks writers until it goes stale. Throws EEXIST when a lock
 * is there.
 */
function createLock(tmp, path, token) {
  try {
    link(tmp, path);
  } catch (e) {
    if (e.code === "EEXIST") throw e;
    const fd = openSync(path, "wx");
    let open = true;
    try {
      writeToken(fd, token);
      open = false;
      closeFd(fd);
    } catch (err) {
      if (open) try { closeSync(fd); } catch { /* already failing */ }
      // Ours: created exclusively just above.
      try { rmSync(path, { force: true }); } catch { /* best effort */ }
      throw err;
    }
  }
}

/** Mirror of `tasks::give_back`: back as the lock unless one exists again (never clobbers). */
function giveBack(aside, path) {
  try { createLock(aside, path, readFileSync(aside, "utf-8")); } catch { /* a lock exists again */ }
  try { rmSync(aside, { force: true }); } catch { /* best effort */ }
}

/** Mirror of `tasks::sweep_leftovers`: crashed writers' `tasks.lock.<id>.tmp` / `.claim`, once stale. */
function sweepLeftovers(path, staleMs) {
  const prefix = `${basename(path)}.`;
  let names;
  try {
    names = readdirSync(dirname(path));
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix) || !(n.endsWith(".tmp") || n.endsWith(".claim"))) continue;
    const p = join(dirname(path), n);
    if (olderThan(p, staleMs)) try { rmSync(p, { force: true }); } catch { /* best effort */ }
  }
}

const olderThan = (path, ms) => {
  try {
    return Date.now() - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
};

/**
 * Mirror of `tasks::take_over`: a stale lock dropped one contender at a time,
 * under `tasks.lock.takeover`, and only if what was moved aside is that same
 * stale lock (else given back). The remaining give-back window is described on
 * `tasks::take_over`.
 */
function takeOver(path, staleMs) {
  const guard = `${path}.takeover`;
  try {
    writeFileSync(guard, "", { flag: "wx" });
  } catch (e) {
    if (e.code === "EEXIST" && olderThan(guard, staleMs)) {
      try { rmSync(guard, { force: true }); } catch { /* best effort */ }
    }
    return;
  }
  try {
    if (!olderThan(path, staleMs)) return;
    let seen;
    try {
      seen = readFileSync(path, "utf-8");
    } catch {
      return;
    }
    const aside = claimLock(path);
    if (aside === null) return;
    let same = false;
    try {
      same = readFileSync(aside, "utf-8") === seen;
    } catch {
      /* unreadable: give it back */
    }
    if (same && olderThan(aside, staleMs)) {
      try { rmSync(aside, { force: true }); } catch { /* best effort */ }
    } else giveBack(aside, path);
  } finally {
    try { rmSync(guard, { force: true }); } catch { /* best effort */ }
  }
}

/**
 * Mirror of `tasks::release`: removed only while it still holds `token`; read
 * first, someone else's lock is never touched. (The remaining window is
 * described on `tasks::release`.)
 */
function releaseLock(path, token) {
  try {
    if (readFileSync(path, "utf-8") !== token) return;
  } catch {
    return;
  }
  const aside = claimLock(path);
  if (aside === null) return;
  let mine = false;
  try {
    mine = readFileSync(aside, "utf-8") === token;
  } catch {
    /* unreadable: not ours to drop */
  }
  if (mine) {
    try { rmSync(aside, { force: true }); } catch { /* best effort */ }
  } else giveBack(aside, path);
}

/**
 * Mirror of `tasks::acquire`: `gitwand/tasks.lock` holding its owner's token
 * (`<pid> <random>`), created only if no lock exists (a hard link of a filled
 * temp file, or without hard links an exclusive create then the token: see
 * `createLock`) and removed only by its owner — the same
 * protocol as the app, so `dev:web` and the desktop app can write one
 * repository's registry. A lock older than `staleMs` was left by a writer that
 * died: one contender moves it aside and drops it. Returns the release function.
 */
export function devAcquireTasksLock(path, waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS) {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (e) {
    throw new Error(`cannot create ${dirname(path)}: ${e.message}`);
  }
  sweepLeftovers(path, staleMs);
  const token = `${process.pid} ${newId()}`;
  const tmp = `${path}.${newId()}.tmp`;
  try {
    writeFileSync(tmp, token);
  } catch (e) {
    throw new Error(`cannot lock ${path}: ${e.message}`);
  }
  const start = Date.now();
  try {
    for (;;) {
      try {
        createLock(tmp, path, token);
        return () => releaseLock(path, token);
      } catch (e) {
        if (e.code !== "EEXIST") throw new Error(`cannot lock ${path}: ${e.message}`);
      }
      if (olderThan(path, staleMs)) {
        takeOver(path, staleMs);
        if (!existsSync(path)) continue;
      }
      // Also while another contender takes a stale lock over.
      if (Date.now() - start >= waitMs) {
        throw new Error(`the task registry is busy: ${path} is held by another process`);
      }
      pause(10);
    }
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

/** Read-modify-write under the registry's file lock; writes only when `f` reports a change. */
function mutate(common, f) {
  const release = devAcquireTasksLock(join(common, "gitwand", "tasks.lock"));
  try {
    const disk = readDisk(common);
    const [changed, out] = f(disk.tasks);
    if (changed) writeDisk(common, disk);
    return out;
  } finally {
    release();
  }
}

// ── Registry operations ─────────────────────────────────────────────────────

function capArchived(entries) {
  const archived = entries
    .map((e, i) => [i, e.archivedAt ?? 0, e.state])
    .filter(([, , s]) => s === "archived")
    .map(([i, at]) => [i, at]);
  if (archived.length <= MAX_ARCHIVED) return;
  archived.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const drop = new Set(archived.slice(0, archived.length - MAX_ARCHIVED).map(([i]) => i));
  const kept = entries.filter((_, i) => !drop.has(i));
  entries.length = 0;
  entries.push(...kept);
}

const blank = (path, state, at) => ({
  id: newId(),
  path,
  name: null,
  state,
  createdAt: at,
  archivedAt: state === "archived" ? at : null,
  removed: false,
  snapshotId: null,
  dismissedPr: null,
});

/**
 * Mirror of `tasks::dedupe_active`: one active entry per path — the named one,
 * else the oldest (`createdAt`, then the first listed). Order kept.
 */
function dedupeActive(entries) {
  const keys = entries.map((e) => key(e.path));
  const rank = (j) => [entries[j].name === null ? 1 : 0, entries[j].createdAt, j];
  const less = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const best = new Map();
  entries.forEach((e, i) => {
    if (e.state !== "active") return;
    const b = best.get(keys[i]);
    if (b === undefined || less(rank(i), rank(b)) < 0) best.set(keys[i], i);
  });
  return entries.filter((e, i) => e.state !== "active" || best.get(keys[i]) === i);
}

/** Mirror of `tasks::reconcile` (pure on `entries`). */
export function devTasksReconcile(entries, listed, now) {
  const listedKeys = listed.map(key);
  const known = [];
  const kept = [];
  for (const e of entries) {
    const k = key(e.path);
    if (e.state === "archived" || listedKeys.includes(k)) {
      // A removed task no longer claims its path: a worktree listed there now
      // is a new task. The archived entry stays for its snapshot.
      if (!(e.state === "archived" && e.removed)) known.push(k);
      kept.push(e);
    }
  }
  entries.length = 0;
  entries.push(...dedupeActive(kept));
  listed.forEach((path, i) => {
    const k = listedKeys[i];
    if (known.includes(k)) return;
    known.push(k);
    entries.push(blank(path, "active", now));
  });
  capArchived(entries);
}

export function devTasksSyncRegistry(common, listed) {
  return mutate(common, (tasks) => {
    const before = JSON.stringify(tasks);
    devTasksReconcile(tasks, listed, nowSecs());
    // Also write on first sight, so the file exists with its version.
    const changed = JSON.stringify(tasks) !== before || !existsSync(registryFile(common));
    return [changed, structuredClone(tasks)];
  });
}

function findEntry(tasks, id) {
  const e = tasks.find((t) => t.id === id);
  if (!e) throw new Error(`unknown task ${id}`);
  return e;
}

export function devTasksRename(common, id, name) {
  mutate(common, (tasks) => {
    const e = findEntry(tasks, id);
    const changed = e.name !== name;
    e.name = name;
    return [changed, undefined];
  });
}

/**
 * Archives the entry at `path`; creates an archived one when none exists
 * (a worktree made before the registry). Among several entries at that path,
 * the one still claiming it (not removed). Mirror of `tasks::archive`; returns
 * what `devTasksUnarchive` needs to undo it.
 */
export function devTasksArchiveRemoved(common, path, snapshotId = null, removed = true) {
  const shown = displayPath(devResolveTaskPath(path));
  const k = key(shown);
  return mutate(common, (tasks) => {
    const at = nowSecs();
    const keys = tasks.map((t) => key(t.path));
    let i = tasks.findIndex((t, j) => keys[j] === k && !t.removed);
    if (i < 0) i = keys.indexOf(k);
    let done;
    if (i >= 0) {
      const e = tasks[i];
      done = { id: e.id, before: structuredClone(e) };
      e.state = "archived";
      e.archivedAt = at;
      e.removed = removed;
      e.snapshotId = snapshotId;
    } else {
      const e = { ...blank(shown, "archived", at), removed, snapshotId };
      tasks.push(e);
      done = { id: e.id, before: null };
    }
    capArchived(tasks);
    return [true, done];
  });
}

/** Mirror of `tasks::unarchive`: the entry back as it was, or gone if `archive` made it. */
export function devTasksUnarchive(common, done) {
  mutate(common, (tasks) => {
    const i = tasks.findIndex((t) => t.id === done.id);
    if (i < 0) return [false, undefined];
    if (done.before) {
      tasks[i] = structuredClone(done.before);
      // A sync while it was archived may have made a fresh active entry at
      // that path: the original is back, that one goes.
      if (done.before.state === "active") {
        const k = key(done.before.path);
        const kept = tasks.filter((t) => t.id === done.before.id || t.state !== "active" || key(t.path) !== k);
        tasks.length = 0;
        tasks.push(...kept);
      }
    } else tasks.splice(i, 1);
    return [true, undefined];
  });
}

/** Mirror of `tasks::put_back`: the entries missing (by id) come back as they were. */
export function devTasksPutBack(common, entries) {
  mutate(common, (tasks) => {
    const missing = entries.filter((e) => !tasks.some((t) => t.id === e.id));
    tasks.push(...missing.map((e) => structuredClone(e)));
    return [missing.length > 0, undefined];
  });
}

/** Hides a still-existing worktree. Mirror of `tasks::archive_id`. */
export function devTasksArchiveId(common, id) {
  mutate(common, (tasks) => {
    const e = findEntry(tasks, id);
    if (e.state === "archived") return [false, undefined];
    e.state = "archived";
    e.archivedAt = nowSecs();
    capArchived(tasks);
    return [true, undefined];
  });
}

/**
 * Hidden to active. A removed task has no worktree to come back to, nor does
 * one whose worktree `listed` (git's current listing) no longer has, or whose
 * folder is gone. Mirror of `tasks::restore`.
 */
export function devTasksRestore(common, id, listed) {
  const listedKeys = listed.map(key);
  mutate(common, (tasks) => {
    const e = findEntry(tasks, id);
    if (e.removed) throw new Error("this task's worktree was removed; it cannot be restored");
    if (e.state === "active") return [false, undefined];
    if (!listedKeys.includes(key(e.path)) || !existsSync(e.path)) {
      throw new Error("this task's worktree is gone; it cannot be restored");
    }
    e.state = "active";
    e.archivedAt = null;
    return [true, undefined];
  });
}

export function devTasksForget(common, id) {
  mutate(common, (tasks) => {
    const kept = tasks.filter((e) => e.id !== id);
    const changed = kept.length !== tasks.length;
    tasks.length = 0;
    tasks.push(...kept);
    return [changed, undefined];
  });
}

/** Drops the active entry at `path` (a worktree created, then rolled back). */
export function devTasksForgetActiveAt(common, path) {
  const k = key(displayPath(devResolveTaskPath(path)));
  mutate(common, (tasks) => {
    const kept = tasks.filter((e) => !(e.state === "active" && key(e.path) === k));
    const changed = kept.length !== tasks.length;
    tasks.length = 0;
    tasks.push(...kept);
    return [changed, undefined];
  });
}

/** The id of the active task at `path`, or null. Mirror of `tasks::active_id_at`. */
export function devTasksActiveIdAt(common, path) {
  const k = key(displayPath(devResolveTaskPath(path)));
  return devTasksLoad(common).find((e) => e.state === "active" && key(e.path) === k)?.id ?? null;
}

/** Drops the archived entries that hold `snapshotId`. */
export function devTasksForgetSnapshot(common, snapshotId) {
  mutate(common, (tasks) => {
    const kept = tasks.filter((e) => e.snapshotId !== snapshotId);
    const changed = kept.length !== tasks.length;
    tasks.length = 0;
    tasks.push(...kept);
    return [changed, undefined];
  });
}

export function devTasksDismissPr(common, id, number) {
  mutate(common, (tasks) => {
    const e = findEntry(tasks, id);
    const changed = e.dismissedPr !== number;
    e.dismissedPr = number;
    return [changed, undefined];
  });
}

/**
 * A worktree GitWand just created: a new active entry, replacing any at that
 * path. Mirror of `tasks::upsert_created`.
 */
export function devTasksUpsertCreated(common, path, name = null) {
  const shown = displayPath(devResolveTaskPath(path));
  const k = key(shown);
  mutate(common, (tasks) => {
    const kept = tasks.filter((e) => key(e.path) !== k);
    tasks.length = 0;
    tasks.push(...kept, { ...blank(shown, "active", nowSecs()), name });
    return [true, undefined];
  });
}

// ── Agent lock ──────────────────────────────────────────────────────────────

const PREFIX = "GitWand: agent running (pid ";

/** Mirror of `agent_lock::reason`. */
export const devLockReason = (pid) => `${PREFIX}${pid})`;

/** The pid of a reason of exactly `devLockReason`'s shape; anything else is not ours. */
export function devParsePid(reason) {
  if (typeof reason !== "string" || !reason.startsWith(PREFIX) || !reason.endsWith(")")) return null;
  const digits = reason.slice(PREFIX.length, -1);
  if (!/^[0-9]+$/.test(digits)) return null;
  const n = BigInt(digits);
  return n <= 0xffffffffn ? Number(n) : null;
}

/** Signal 0 only checks that the process exists; EPERM means it does. */
export function devPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function gitWorktree(root, args, path) {
  const r = spawnSync("git", ["worktree", ...args, path], { cwd: root, encoding: "utf-8" });
  if (r.error) throw new Error(`cannot run git: ${r.error.message}`);
  if (r.status !== 0) throw new Error((r.stderr ?? "").trim());
}

const lockedOf = (root, path) => {
  try {
    return devListedWorktree(root, path).locked;
  } catch {
    return null;
  }
};

/**
 * Mirror of `agent_lock::lost_race`: the outcome of a failed `lock` once the
 * lock is re-read (`null` when nobody holds it: the failure has another cause).
 */
export function devLostRace(now, me) {
  if (now === null) return null;
  return devParsePid(now) === me ? "unchanged" : "alreadyLockedByOther";
}

/**
 * Mirror of `agent_lock::set`: locks (`active`) or unlocks `worktree` for this
 * process. Never touches a lock somebody else took, whatever its reason.
 */
export function devAgentLock(root, worktree, active, me = process.pid) {
  let entry;
  try {
    entry = devListedWorktree(root, worktree);
  } catch {
    return "notLinked";
  }
  const mine = entry.locked !== null && devParsePid(entry.locked) === me;
  if (active) {
    if (entry.locked !== null) return mine ? "unchanged" : "alreadyLockedByOther";
    try {
      gitWorktree(root, ["lock", "--reason", devLockReason(me)], entry.path);
    } catch (e) {
      // Another instance may have locked between the read and the lock.
      const outcome = devLostRace(lockedOf(root, entry.path), me);
      if (outcome === null) throw e;
      return outcome;
    }
    return "locked";
  }
  if (mine) {
    gitWorktree(root, ["unlock"], entry.path);
    return "unlocked";
  }
  return "unchanged";
}

/**
 * Mirror of `agent_lock::lift_if_stale`: lifts `entry`'s lock when a dead
 * GitWand instance left it (a lock of this very process is left alone); true
 * once lifted.
 */
export function devLiftIfStale(root, entry, me = process.pid) {
  const pid = entry.locked === null ? null : devParsePid(entry.locked);
  if (pid === null || pid === me || devPidAlive(pid)) return false;
  try {
    gitWorktree(root, ["unlock"], entry.path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirror of `agent_lock::cleanup_stale`: lifts the locks of dead GitWand
 * instances on every linked worktree, read from one `git worktree list`.
 */
export function devCleanupStaleLocks(root, me = process.pid) {
  let all;
  try {
    all = devListLinked(root);
  } catch {
    return;
  }
  for (const entry of all) devLiftIfStale(root, entry, me);
}

// ── Commands ────────────────────────────────────────────────────────────────

/** `origin/HEAD`'s target without the remote (`origin/main` -> `main`). */
function defaultBranch(root) {
  const r = spawnSync("git", ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], { cwd: root, encoding: "utf-8" });
  if (r.status !== 0) return null;
  const text = r.stdout.trim();
  const i = text.indexOf("/");
  if (i < 0) return null;
  const name = text.slice(i + 1);
  return name ? name : null;
}

/** A request the command refuses before running: the dev route answers 400. */
const invalid = (message) => Object.assign(new Error(message), { status: 400 });

function canonicalRoot(cwd) {
  const c = String(cwd ?? "").trim();
  if (!c) throw invalid("invalid cwd: empty");
  return devResolveTaskPath(c);
}

/** Mirror of `tasks_sync`. */
export function devTasksSync(cwd, listed) {
  const root = canonicalRoot(cwd);
  const common = devCommonDir(root);
  const paths = (listed ?? []).map(String);
  devCleanupStaleLocks(root);
  const owned = paths.filter((p) => devFindRecord(common, p) !== null);
  let tasks = [];
  let readonlyError = null;
  try {
    tasks = devTasksSyncRegistry(common, paths);
  } catch (e) {
    readonlyError = e.message;
  }
  return { tasks, owned, defaultBranch: defaultBranch(root), commonDir: common, readonlyError };
}

/** A task id from a payload: a string, as the Tauri command takes it. */
function taskId(id) {
  if (typeof id !== "string") throw invalid("invalid id: expected a string");
  return id;
}

const withCommon = (cwd, f) => f(devCommonDir(canonicalRoot(cwd)));

/** Mirror of `task_rename`: a blank name clears it. */
export function devTaskRename(cwd, id, name) {
  const n = typeof name === "string" && name.trim() !== "" ? name.trim() : null;
  withCommon(cwd, (c) => devTasksRename(c, taskId(id), n));
}

/** Mirror of `task_archive`. */
export const devTaskArchive = (cwd, id) => withCommon(cwd, (c) => devTasksArchiveId(c, taskId(id)));

/** Mirror of `task_restore`: a hidden task comes back only while git still lists its worktree. */
export function devTaskRestore(cwd, id) {
  const root = canonicalRoot(cwd);
  const listed = devListLinked(root).map((l) => l.path);
  devTasksRestore(devCommonDir(root), taskId(id), listed);
}

/** Mirror of `task_forget`. */
export const devTaskForget = (cwd, id) => withCommon(cwd, (c) => devTasksForget(c, taskId(id)));

/** Mirror of `task_dismiss_pr`. */
export function devTaskDismissPr(cwd, id, number) {
  if (!isU64(number)) throw invalid("invalid number: expected a non-negative integer");
  withCommon(cwd, (c) => devTasksDismissPr(c, taskId(id), number));
}

/** Mirror of `worktree_agent_lock`. */
export function devWorktreeAgentLock(cwd, path, active, me = process.pid) {
  const root = canonicalRoot(cwd);
  const p = String(path ?? "").trim();
  if (!p) throw invalid("invalid path: empty");
  return devAgentLock(root, p, active === true, me);
}
