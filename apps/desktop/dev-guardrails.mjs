// v4 — Dev-server mirror of `src-tauri/src/commands/guardrails.rs`: what a
// task lets its agents do with git. Same store file, same rules, same
// sentences, held to the Rust side by `tests/parity/guardrails.test.mjs`.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { areCommands, arePaths, denyJson, evaluateCall } from "./dev-guard-rules.mjs";
import { holdCommits, openFolder, readMoves } from "./dev-guard-moves.mjs";
import { identityEntries } from "./dev-identity.mjs";
import { GUARD_LOG_ENV, GUARD_RUN, devApplyPushBlock, shimParent } from "./dev-push-block.mjs";
import { devTrustStorePath } from "./dev-worktree-trust.mjs";

const VERSION = 2;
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
const isRules = (r) => isObject(r) && onlyKeys(r, ["push", "commit", "paths", "deny"]) && HOLDS.includes(r.push) && HOLDS.includes(r.commit) && arePaths(r.paths) && areCommands(r.deny);
/** The git wrapper has something to refuse. */
export const holdsGit = (r) => r.push === "blocked" || r.commit === "blocked";
/** Claude Code has something to ask before a call. */
export const decides = (r) => Boolean(r.paths) || Boolean(r.deny);
/** As Rust writes them: no key for a rule that is not set. */
const tidy = (r) => ({
  push: r.push,
  commit: r.commit,
  ...(r.paths?.length ? { paths: r.paths } : {}),
  ...(r.deny?.length ? { deny: r.deny.map(({ match, text }) => ({ match, text })) } : {}),
});

function checkedRules(r) {
  if (r === null) return null;
  if (!isRules(r)) throw new Error("invalid guardrails");
  return tidy(r);
}

function readStore(path) {
  const fail = (why) => new Error(`GitWand could not read the guardrails (${path}): ${why}. No agent starts in a task until this file is repaired or removed.`);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { tasks: {} };
    throw fail(e.message);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw fail("it is damaged");
  }
  if (!Number.isInteger(raw?.version) || raw.version < 1 || raw.version > VERSION) throw fail("it was written by another version");
  const tasks = raw.tasks ?? {};
  const ok =
    onlyKeys(raw, ["version", "defaults", "tasks"]) &&
    (raw.defaults == null || isRules(raw.defaults)) &&
    isObject(tasks) &&
    Object.values(tasks).every((t) => isObject(t) && onlyKeys(t, ["rules", "gitDir"]) && isRules(t.rules) && typeof t.gitDir === "string");
  if (!ok) throw fail("it is damaged");
  return {
    ...(raw.defaults ? { defaults: tidy(raw.defaults) } : {}),
    tasks: Object.fromEntries(Object.entries(tasks).map(([id, t]) => [id, { rules: tidy(t.rules), gitDir: t.gitDir }])),
  };
}

function saveStore(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    // The oldest version whose GitWand holds all of this (`version_needed`).
    const version = [store.defaults, ...Object.values(store.tasks).map((t) => t.rules)].some((r) => r && decides(r)) ? 2 : 1;
    writeFileSync(tmp, JSON.stringify({ version, ...store }, null, 2));
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The git dir of the checkout `cwd`, its own for a linked worktree: it follows a move. */
function gitDirOf(cwd) {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir"], { cwd, encoding: "utf8" });
  if (r.error) throw new Error(`cannot run git: ${r.error.message}`);
  if (r.status !== 0) throw new Error(r.stderr.trim());
  return r.stdout.trim();
}

const idFile = (gitDir) => join(gitDir, "gitwand", "guardrails-id");

/** Mirror of `read_id`: null when the task never had rules; unreadable is an error. */
function readId(gitDir) {
  const file = idFile(gitDir);
  const fail = () => new Error(`GitWand could not read which guardrails this task has (${file}). No agent starts in it until this file is repaired or removed.`);
  let id;
  try {
    id = readFileSync(file, "utf8").trim();
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw fail();
  }
  if (!/^[0-9a-f]{32}$/.test(id)) throw fail();
  return id;
}

function rulesAt(cwd, store) {
  if (!store.defaults && Object.keys(store.tasks).length === 0) return { rules: { ...OPEN }, own: false };
  const id = readId(gitDirOf(cwd));
  const own = id && Object.hasOwn(store.tasks, id) ? store.tasks[id].rules : null;
  return { rules: own ?? store.defaults ?? { ...OPEN }, own: own !== null };
}

export function devGuardrailsGet(cwd, path = devGuardrailsPath()) {
  const store = readStore(path);
  return { ...rulesAt(cwd, store), defaults: store.defaults ?? null };
}

export function devGuardrailsSet(cwd, rules, path = devGuardrailsPath()) {
  const next = checkedRules(rules);
  const store = readStore(path);
  const gitDir = gitDirOf(cwd);
  let id = readId(gitDir);
  if (next) {
    if (!id) {
      id = randomUUID().replaceAll("-", "");
      mkdirSync(dirname(idFile(gitDir)), { recursive: true });
      writeFileSync(idFile(gitDir), id);
    }
    store.tasks[id] = { rules: next, gitDir };
    if (Object.keys(store.tasks).length > MAX_ENTRIES) {
      store.tasks = Object.fromEntries(Object.entries(store.tasks).filter(([, t]) => existsSync(t.gitDir)));
    }
  } else if (id) delete store.tasks[id];
  if (Object.keys(store.tasks).length > MAX_ENTRIES) throw new Error(`Too many tasks have guardrails of their own (${MAX_ENTRIES} at most).`);
  saveStore(path, store);
  refreshLive(path);
  return devGuardrailsGet(cwd, path);
}

export function devGuardrailsSetDefaults(cwd, rules, path = devGuardrailsPath()) {
  const next = checkedRules(rules);
  const store = readStore(path);
  // Paths are one task's: they never become everyone's.
  if (next) delete next.paths;
  if (next && (holdsGit(next) || decides(next))) store.defaults = next;
  else delete store.defaults;
  saveStore(path, store);
  refreshLive(path);
  return devGuardrailsGet(cwd, path);
}

// ── Sessions ────────────────────────────────────────────────────────────────

const watch = { sessions: new Map(), refusals: new Map(), folders: new Map(), moves: new Map(), next: 0 };

export function __resetGuardWatchForTests() {
  watch.sessions.clear();
  watch.refusals.clear();
  watch.folders.clear();
  watch.moves.clear();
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

function holdFolders() {
  for (const [cwd, f] of watch.folders) holdCommits(f, [...watch.sessions.values()].some((s) => s.cwd === cwd && s.rules.commit === "blocked"));
}

function readFolders(now) {
  for (const [cwd, f] of watch.folders) {
    const session = [...watch.sessions].filter(([, s]) => s.cwd === cwd).sort(([a], [b]) => b - a)[0];
    if (!session) continue;
    for (const what of readMoves(f)) {
      watch.moves.set(cwd, [...(watch.moves.get(cwd) ?? []), { id: ++watch.next, sessionId: session[0], cwd, ...what, at: now }].slice(-MAX_REFUSALS));
    }
  }
}

function watchSession(id, at, cwd, rules, hooked, logs) {
  const s = watch.sessions.get(id) ?? { cwd, root: at, rules, hooked, log: null, read: 0, since: Date.now(), seen: false };
  s.rules = rules;
  if (logs && !s.log) s.log = newLog(id);
  watch.sessions.set(id, s);
  if (!watch.folders.has(cwd)) {
    const folder = openFolder(at);
    if (folder) watch.folders.set(cwd, folder);
  }
  holdFolders();
  return s.log;
}

/** Mirror of `refresh_live`: the sessions that ask before each call follow `paths` and `deny` at once. */
function refreshLive(path) {
  const hooked = [...watch.sessions.values()].filter((s) => s.hooked);
  if (hooked.length === 0) return;
  const store = readStore(path);
  for (const s of hooked) {
    try {
      const { paths, deny } = rulesAt(s.root, store).rules;
      s.rules = tidy({ ...s.rules, paths, deny });
    } catch {
      // Its rules cannot be told any more: it keeps what it has.
    }
  }
}

function refuse(id, s, rule, command, at) {
  const list = watch.refusals.get(s.cwd) ?? [];
  list.push({ id: ++watch.next, sessionId: id, cwd: s.cwd, rule, command, at });
  watch.refusals.set(s.cwd, list.slice(-MAX_REFUSALS));
}

/** Mirror of `decide`: the refusal's JSON for a call of session `id` (`body`: what its hook sent), or null. */
export function devGuardDecide(id, body, now = Date.now()) {
  const s = watch.sessions.get(id);
  if (!s || typeof body.tool_name !== "string") return denyJson("GitWand guardrail: this call could not be checked, so it is refused. Tell the person.");
  const refused = evaluateCall(s.rules, s.root, body.tool_name, isObject(body.tool_input) ? body.tool_input : {}, typeof body.cwd === "string" ? body.cwd : null);
  if (!refused) return null;
  refuse(id, s, refused.rule, refused.about, now);
  return denyJson(refused.reason);
}

/** Where the wrappers are: beside the store, not in the temp folder (`shim_home`). */
function shimHome(path) {
  mkdirSync(dirname(path), { recursive: true });
  return dirname(path);
}

/** The environment of a run's turn: never a push, no commit when the task holds them. `identity`: who its commits are by. */
export function devGuardRun(env, id, cwd, { shown = cwd, git, identity, hooked = false, path = devGuardrailsPath() } = {}) {
  const { rules } = rulesAt(cwd, readStore(path));
  const out = devApplyPushBlock(env, cwd, { git, temp: shimHome(path), guard: { ...GUARD_RUN, commit: rules.commit === "blocked" }, who: identityEntries(identity) });
  out[GUARD_LOG_ENV] = watchSession(id, cwd, shown, rules, hooked, true);
  return out;
}

export const devTabRules = (cwd, path = devGuardrailsPath()) => rulesAt(cwd, readStore(path)).rules;

/** The environment of an agent tab; `env` itself when nothing is held. */
export function devGuardTab(env, id, cwd, shown, rules, { git, identity, hooked = false, path = devGuardrailsPath() } = {}) {
  if (!holdsGit(rules)) {
    watchSession(id, cwd, shown, rules, hooked, false);
    return env;
  }
  const out = devApplyPushBlock(env, cwd, { git, temp: shimHome(path), guard: { push: rules.push === "blocked", commit: rules.commit === "blocked", tab: true }, who: identityEntries(identity) });
  // Only now: a tab that is refused is no session.
  out[GUARD_LOG_ENV] = watchSession(id, cwd, shown, rules, hooked, true);
  return out;
}

/** What a workspace tab of `agent` is started with, besides its own. Mirror of `agent_tab_args`. */
export function agentTabArgs(agent, flag, held) {
  if (agent !== "codex") return [];
  return [...(flag ? ["--no-daemon"] : []), ...(held ? ["-c", "allow_login_shell=false"] : [])];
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
  const ended = [];
  for (const [id, s] of watch.sessions) {
    const known = live(id);
    const over = !(known ?? (!s.seen && now - s.since < STARTING_MS));
    if (known !== null) s.seen = true;
    if (s.log) {
      const { lines, read } = readNew(s.log, s.read);
      s.read = read;
      for (const [rule, command] of lines) refuse(id, s, rule, command, now);
      if (over) rmSync(s.log, { force: true });
    }
    if (over) ended.push(id);
  }
  readFolders(now);
  for (const id of ended) watch.sessions.delete(id);
  const stillLive = new Set([...watch.sessions.values()].map((s) => s.cwd));
  for (const cwd of [...watch.folders.keys()]) if (!stillLive.has(cwd)) watch.folders.delete(cwd);
  holdFolders();
  return {
    sessions: [...watch.sessions].sort(([a], [b]) => a - b).map(([id, s]) => ({ id, cwd: s.cwd, rules: s.rules })),
    refusals: [...watch.refusals.values()].flat().sort((a, b) => a.id - b.id),
    moves: [...watch.moves.values()].flat().sort((a, b) => a.id - b.id),
  };
}
