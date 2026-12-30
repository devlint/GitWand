// v4 — Dev-server mirror of `src-tauri/src/commands/guardrails.rs`: what a
// task lets its agents do with git. Same store file, same rules, same
// sentences, held to the Rust side by `tests/parity/guardrails.test.mjs`.

import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GUARD_LOG_ENV, GUARD_RUN, devApplyPushBlock, shimParent } from "./dev-push-block.mjs";
import { devCommonDir } from "./dev-worktree-service.mjs";
import { devTasksActiveIdAt, devTasksLoad } from "./dev-worktree-tasks.mjs";
import { devTrustStorePath } from "./dev-worktree-trust.mjs";

const VERSION = 1;
const MAX_ENTRIES = 500;
const MAX_REFUSALS = 50;
const MAX_LOG_READ = 64 * 1024;
const STALE_LOG_MS = 24 * 60 * 60 * 1000;
const STARTING_MS = 60_000;
const HOLDS = ["agent", "blocked"];
const OPEN = Object.freeze({ push: "agent", commit: "agent" });

/** The user's own file; `GITWAND_DEV_GUARDRAILS` puts it elsewhere (tests, QA). */
export const devGuardrailsPath = () => process.env.GITWAND_DEV_GUARDRAILS || join(dirname(devTrustStorePath()), "guardrails.json");

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
const isRules = (r) => isObject(r) && onlyKeys(r, ["push", "commit"]) && HOLDS.includes(r.push) && HOLDS.includes(r.commit);
export const holdsAnything = (r) => r.push === "blocked" || r.commit === "blocked";

function checkedRules(r) {
  if (r === null) return null;
  if (!isRules(r)) throw new Error("invalid guardrails");
  return { push: r.push, commit: r.commit };
}

function readStore(path) {
  const fail = (why) => new Error(`GitWand could not read the guardrails (${path}): ${why}. No agent starts in a task until this file is repaired or removed.`);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { version: VERSION, tasks: {} };
    throw fail(e.message);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw fail("it is damaged");
  }
  if (raw?.version !== VERSION) throw fail("it was written by another version");
  const tasks = raw.tasks ?? {};
  const ok =
    onlyKeys(raw, ["version", "defaults", "tasks"]) &&
    (raw.defaults == null || isRules(raw.defaults)) &&
    isObject(tasks) &&
    Object.values(tasks).every((t) => isObject(t) && Object.values(t).every(isRules));
  if (!ok) throw fail("it is damaged");
  return { version: VERSION, ...(raw.defaults ? { defaults: raw.defaults } : {}), tasks };
}

function saveStore(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function taskOf(cwd) {
  const common = devCommonDir(cwd);
  let key = common;
  try {
    key = realpathSync.native(common);
  } catch {
    // as spelled
  }
  if (process.platform === "win32") key = key.toLowerCase().replaceAll("\\", "/");
  return { common, key, id: devTasksActiveIdAt(common, cwd) };
}

const ownOf = (store, key, id) => (id && Object.hasOwn(store.tasks, key) && Object.hasOwn(store.tasks[key], id) ? store.tasks[key][id] : null);

function rulesAt(cwd, store) {
  if (!store.defaults && Object.keys(store.tasks).length === 0) return { rules: { ...OPEN }, own: false };
  const { key, id } = taskOf(cwd);
  const own = ownOf(store, key, id);
  return { rules: own ?? store.defaults ?? { ...OPEN }, own: own !== null };
}

export function devGuardrailsGet(cwd, path = devGuardrailsPath()) {
  const store = readStore(path);
  return { ...rulesAt(cwd, store), defaults: store.defaults ?? null };
}

export function devGuardrailsSet(cwd, rules, path = devGuardrailsPath()) {
  const next = checkedRules(rules);
  const store = readStore(path);
  const { common, key, id } = taskOf(cwd);
  if (!id) throw new Error("GitWand does not list this folder as a task yet. Try again.");
  const known = new Set(devTasksLoad(common).map((t) => t.id));
  const ofRepo = Object.fromEntries(Object.entries(store.tasks[key] ?? {}).filter(([k]) => known.has(k)));
  if (next) ofRepo[id] = next;
  else delete ofRepo[id];
  store.tasks[key] = ofRepo;
  store.tasks = Object.fromEntries(Object.entries(store.tasks).filter(([, t]) => Object.keys(t).length > 0));
  if (Object.values(store.tasks).reduce((n, t) => n + Object.keys(t).length, 0) > MAX_ENTRIES) {
    throw new Error(`Too many tasks have guardrails of their own (${MAX_ENTRIES} at most).`);
  }
  saveStore(path, store);
  return devGuardrailsGet(cwd, path);
}

export function devGuardrailsSetDefaults(cwd, rules, path = devGuardrailsPath()) {
  const next = checkedRules(rules);
  const store = readStore(path);
  if (next && holdsAnything(next)) store.defaults = next;
  else delete store.defaults;
  saveStore(path, store);
  return devGuardrailsGet(cwd, path);
}

// ── Sessions ────────────────────────────────────────────────────────────────

const watch = { sessions: new Map(), refusals: new Map(), next: 0 };

export function __resetGuardWatchForTests() {
  watch.sessions.clear();
  watch.refusals.clear();
  watch.next = 0;
}

function newLog(id) {
  const dir = shimParent(tmpdir());
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("refusals-") || !name.endsWith(".log")) continue;
    const file = join(dir, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > STALE_LOG_MS) rmSync(file, { force: true });
    } catch {
      // gone meanwhile
    }
  }
  return join(dir, `refusals-${process.pid}-${id}-${randomUUID().replaceAll("-", "")}.log`);
}

function watchSession(id, cwd, rules, logs) {
  const s = watch.sessions.get(id) ?? { cwd, rules, log: null, read: 0, since: Date.now() };
  s.rules = rules;
  if (logs && !s.log) s.log = newLog(id);
  watch.sessions.set(id, s);
  return s.log;
}

/** The environment of a run's turn: never a push, no commit when the task holds them. */
export function devGuardRun(env, id, cwd, { git, path = devGuardrailsPath() } = {}) {
  const { rules } = rulesAt(cwd, readStore(path));
  const out = devApplyPushBlock(env, cwd, { git, guard: { ...GUARD_RUN, commit: rules.commit === "blocked" } });
  out[GUARD_LOG_ENV] = watchSession(id, cwd, rules, true);
  return out;
}

export const devTabRules = (cwd, path = devGuardrailsPath()) => rulesAt(cwd, readStore(path)).rules;

/** The environment of an agent tab; `env` itself when nothing is held. */
export function devGuardTab(env, id, cwd, shown, rules, { git } = {}) {
  const log = watchSession(id, shown, rules, holdsAnything(rules));
  if (!holdsAnything(rules)) return env;
  const out = devApplyPushBlock(env, cwd, { git, guard: { push: rules.push === "blocked", commit: rules.commit === "blocked", tab: true } });
  out[GUARD_LOG_ENV] = log;
  return out;
}

/** What a guarded tab of `agent` is started with, for the wrapper to reach its shell. */
export function agentGuardArgs(agent, flag) {
  if (agent !== "codex") return [];
  return [...(flag ? ["--no-daemon"] : []), "-c", "allow_login_shell=false"];
}

/** `<rule>\t<command>` as the wrapper writes it, or null. */
export function parseGuardLine(line) {
  const m = /^(?:(push|commit)\t([a-z-]{1,20})|(other)\t)\r*$/.exec(line);
  return m ? [m[1] ?? m[3], m[2] ?? ""] : null;
}

function readNew(log, from) {
  let fd;
  try {
    fd = openSync(log, "r");
  } catch {
    return { lines: [], read: from };
  }
  try {
    const { size } = fstatSync(fd);
    const start = size < from ? 0 : from;
    const buf = Buffer.alloc(Math.min(MAX_LOG_READ, size - start));
    const n = buf.length ? readSync(fd, buf, 0, buf.length, start) : 0;
    const end = buf.subarray(0, n).lastIndexOf(10);
    if (end < 0) return { lines: [], read: n === MAX_LOG_READ ? start + n : start };
    const lines = buf.subarray(0, end).toString("utf8").split("\n").map(parseGuardLine).filter(Boolean);
    return { lines, read: start + end + 1 };
  } finally {
    closeSync(fd);
  }
}

/** Mirror of `Watch::drain`; `live(id)`: true, false (ended) or null (not known). */
export function devGuardEvents(live, now = Date.now()) {
  for (const [id, s] of watch.sessions) {
    const over = !(live(id) ?? now - s.since < STARTING_MS);
    if (s.log) {
      const { lines, read } = readNew(s.log, s.read);
      s.read = read;
      for (const [rule, command] of lines) {
        const list = watch.refusals.get(s.cwd) ?? [];
        list.push({ id: ++watch.next, sessionId: id, cwd: s.cwd, rule, command, at: now });
        watch.refusals.set(s.cwd, list.slice(-MAX_REFUSALS));
      }
      if (over) rmSync(s.log, { force: true });
    }
    if (over) watch.sessions.delete(id);
  }
  return {
    sessions: [...watch.sessions].sort(([a], [b]) => a - b).map(([id, s]) => ({ id, cwd: s.cwd, rules: s.rules })),
    refusals: [...watch.refusals.values()].flat().sort((a, b) => a.id - b.id),
  };
}
