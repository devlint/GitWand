/**
 * v4 agent status — dev-server mirror of `agent_hooks.rs` (the loopback hook
 * endpoint's request rules) and `claude_hooks.rs` (install / remove / check of
 * GitWand's hooks in a Claude config directory, and the per-launch settings
 * file), for `pnpm dev:web`. Pure functions: `dev-server.mjs` owns the sockets.
 *
 * Mirrored on purpose, down to the bytes the file ends up with (the parity
 * test `tests/parity/claude-hooks.test.mjs` compares both): only entries
 * carrying `HOOK_MARKER` are touched, key order is kept, an unreadable file is
 * never rewritten, a UTF-8 BOM is stripped to read and restored on write, the
 * backup and temp file are created 0600 then given the source's mode and never
 * written through a symlink, a symlinked settings.json stays a symlink, and a
 * file changed while we wrote is not overwritten.
 *
 * Known, accepted (as in Rust): the file is re-pretty-printed on write.
 *
 * Where JS cannot keep what Rust keeps, the file is not rewritten at all:
 * `JSON.stringify` would turn `1.0` into `1`, round a big integer, and move an
 * integer-like key (`"2"`) to the front. Such a file (see `risky` in `load`) is
 * read normally, but install and remove throw (the route answers 500) and write nothing.
 * (Rust would write it, so this is a dev-only refusal, not parity.) A number
 * out of range (`1e400`) or a lone surrogate escape is unreadable on both sides,
 * as in serde_json.
 * Status compares numbers the way Rust does: `5.0` is not `5` (outdated).
 * Needs `context.source` in JSON.parse revivers (Node >= 22, the repo's engine).
 */
import { timingSafeEqual } from "node:crypto";
import {
  closeSync,
  chmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const HOOK_MARKER = "# gitwand-managed-hook";
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "Stop",
  "SessionEnd",
];

export const MAX_HOOK_BODY = 64 * 1024;
const MAX_MESSAGE_CHARS = 500;
const MAX_FIELD_CHARS = 200;
const SETTINGS = "settings.json";
const BACKUP = "settings.json.gitwand-bak";
const TMP_SUFFIX = ".gitwand-tmp";
const LAUNCH_FILE = "claude-hooks.json";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// ── Hook command and the hooks object ────────────────────────────────────────

/** The one command string (per-launch injection and global install). */
export function devHookCommand(event) {
  return `if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: ${event}" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 ${HOOK_MARKER}`;
}

function gitwandGroup(event) {
  const group = {};
  if (event === "PreToolUse" || event === "PostToolUse") group.matcher = "*";
  group.hooks = [{ type: "command", command: devHookCommand(event), timeout: 5 }];
  return group;
}

/** The `hooks` object GitWand owns: one group per event. */
export function devGitwandHooks() {
  const hooks = {};
  for (const e of HOOK_EVENTS) hooks[e] = [gitwandGroup(e)];
  return hooks;
}

/**
 * `$CLAUDE_CONFIG_DIR` when set and non-empty, else `<home>/.claude`, the home
 * being what Claude Code itself uses (`os.homedir()`), never `HOME` /
 * `USERPROFILE` read by hand.
 */
export function devClaudeConfigDir(env = process.env, home = homedir()) {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  return join(home, ".claude");
}

/** The variables set on every dev PTY (`agentHookEnv` in dev-server.mjs). */
export const HOOK_ENV_VARS = ["GITWAND_SESSION", "GITWAND_HOOK_URL", "GITWAND_HOOK_NONCE"];

/** The environment set on a dev PTY: one entry per `HOOK_ENV_VARS` name. */
export function hookEnv(sessionId, port, nonce) {
  return {
    GITWAND_SESSION: String(sessionId),
    GITWAND_HOOK_URL: `http://127.0.0.1:${port}/hook`,
    GITWAND_HOOK_NONCE: nonce,
  };
}

/** The secret's name before the rename: a dev-server started by an older GitWand may inherit it. */
const LEGACY_HOOK_ENV_VARS = ["GITWAND_HOOK_TOKEN"];

/**
 * `env` without the hook variables a dev-server started inside a GitWand
 * terminal inherited: its children must not report to the outer GitWand.
 */
export function withoutHookEnv(env) {
  const out = { ...env };
  for (const k of [...HOOK_ENV_VARS, ...LEGACY_HOOK_ENV_VARS]) delete out[k];
  return out;
}

// ── Reading ──────────────────────────────────────────────────────────────────

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Whether `src` is a float for serde_json (`1.0`, `1e2`, `-0`, or beyond i64/u64). */
function isRustFloat(src) {
  if (/[.eE]/.test(src) || src === "-0") return true;
  const n = BigInt(src);
  return n < -(2n ** 63n) || n > 2n ** 64n - 1n;
}

const isIndexKey = (k) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;

/**
 * Parses `text`. `root` is the plain value (what is rewritten); `stateRoot` is
 * the same with every Rust float replaced by a marker object, so that a
 * comparison with GitWand's integer `timeout: 5` fails for `5.0` as in Rust.
 * `risky`: JS would not write the document back as Rust does.
 */
function parseDoc(text) {
  let risky = false;
  const root = JSON.parse(text, function (key, value, ctx) {
    // serde_json refuses a lone surrogate escape (`"\\ud800"`), in a key or a value.
    if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) {
      throw new Error("lone surrogate");
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("number out of range");
      if (JSON.stringify(value) !== ctx.source) risky = true;
    }
    if (!Array.isArray(this) && isIndexKey(key)) risky = true;
    return value;
  });
  const stateRoot = JSON.parse(text, (key, value, ctx) =>
    typeof value === "number" && isRustFloat(ctx.source) ? { rustFloat: ctx.source } : value,
  );
  return { root, stateRoot, risky };
}

/** `{ kind: "missing" } | { kind: "unreadable" } | { kind: "doc", bytes, root, stateRoot, risky }` */
function load(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    return { kind: e.code === "ENOENT" ? "missing" : "unreadable" };
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: "unreadable" };
  }
  if (text.startsWith("﻿")) text = text.slice(1);
  if (text.trim() === "") return { kind: "doc", bytes, root: {}, stateRoot: {}, risky: false };
  let parsed;
  try {
    parsed = parseDoc(text);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isObj(parsed.root) || !hooksShapeOk(parsed.root)) return { kind: "unreadable" };
  return { kind: "doc", bytes, ...parsed };
}

/** `hooks` must be an object of arrays, else we would have to guess. */
function hooksShapeOk(root) {
  if (!has(root, "hooks")) return true;
  const h = root.hooks;
  return isObj(h) && Object.values(h).every(Array.isArray);
}

const isMarked = (hook) =>
  isObj(hook) && typeof hook.command === "string" && hook.command.includes(HOOK_MARKER);

/** `[event, command]` of every marked hook. */
function markedCommands(root) {
  const out = [];
  if (!isObj(root.hooks)) return out;
  for (const [event, groups] of Object.entries(root.hooks)) {
    for (const group of groups) {
      const list = isObj(group) && Array.isArray(group.hooks) ? group.hooks : [];
      for (const hook of list) if (isMarked(hook)) out.push([event, hook.command]);
    }
  }
  return out;
}

function stateOf(root) {
  const marked = markedCommands(root);
  if (marked.length === 0) return "absent";
  const current =
    HOOK_EVENTS.every((e) => {
      const one = marked.filter(([ev]) => ev === e).length === 1;
      const groups = isObj(root.hooks) && has(root.hooks, e) ? root.hooks[e] : null;
      return (
        one && Array.isArray(groups) && groups.some((g) => isDeepStrictEqual(g, gitwandGroup(e)))
      );
    }) && marked.every(([ev]) => HOOK_EVENTS.includes(ev));
  return current ? "installed" : "outdated";
}

/**
 * Removes every marked hook. A group, an event array and a `hooks` object left
 * empty because of that are dropped; anything already empty is kept.
 */
function stripMarked(root) {
  if (!isObj(root.hooks)) return;
  const hooks = root.hooks;
  const emptied = [];
  for (const event of Object.keys(hooks)) {
    let changed = false;
    const kept = hooks[event].filter((group) => {
      if (!isObj(group) || !Array.isArray(group.hooks)) return true;
      const list = group.hooks.filter((h) => !isMarked(h));
      if (list.length === group.hooks.length) return true;
      changed = true;
      group.hooks = list;
      return list.length > 0;
    });
    hooks[event] = kept;
    if (changed && kept.length === 0) emptied.push(event);
  }
  for (const e of emptied) delete hooks[e];
  if (emptied.length > 0 && Object.keys(hooks).length === 0) delete root.hooks;
}

function addGitwand(root) {
  if (!has(root, "hooks")) root.hooks = {};
  const hooks = root.hooks;
  if (!isObj(hooks)) return;
  for (const e of HOOK_EVENTS) {
    if (!has(hooks, e)) hooks[e] = [];
    if (Array.isArray(hooks[e])) hooks[e].push(gitwandGroup(e));
  }
}

function status(dir, state) {
  return { state, path: join(dir, SETTINGS), planned: devGitwandHooks() };
}

export function devClaudeHooksStatus(dir) {
  const l = load(join(dir, SETTINGS));
  const state = l.kind === "missing" ? "absent" : l.kind === "unreadable" ? "unreadable" : stateOf(l.stateRoot);
  return status(dir, state);
}

// ── Writing ──────────────────────────────────────────────────────────────────

function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates `path` fresh (a symlink or file already there is removed, never
 * written through) owner-only, fills it, then gives it the mode of `modeOf`.
 */
function writePrivate(path, bytes, modeOf) {
  if (exists(path)) unlinkSync(path);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (modeOf) {
    try {
      chmodSync(path, statSync(modeOf).mode & 0o7777);
    } catch {
      // The source is gone: keep 0600.
    }
  }
}

/** Whether the target still holds exactly the bytes we loaded (null: still absent). */
function unchangedSince(target, previous) {
  try {
    const now = readFileSync(target);
    return previous !== null && now.equals(previous);
  } catch (e) {
    return previous === null && e.code === "ENOENT";
  }
}

function writeSettings(dir, previous, root) {
  const link = join(dir, SETTINGS);
  let target = link;
  try {
    if (lstatSync(link).isSymbolicLink()) {
      try {
        target = realpathSync(link);
      } catch (e) {
        throw new Error(`settings.json is a broken link: ${e.message}`);
      }
    }
  } catch (e) {
    if (e.message?.startsWith("settings.json is a broken link")) throw e;
  }
  mkdirSync(dir, { recursive: true });
  if (previous !== null) {
    try {
      writePrivate(join(dir, BACKUP), previous, target);
    } catch (e) {
      throw new Error(`cannot write the backup: ${e.message}`);
    }
  }
  const body = Buffer.from(JSON.stringify(root, null, 2) + "\n", "utf8");
  const out = previous !== null && previous.subarray(0, 3).equals(BOM) ? Buffer.concat([BOM, body]) : body;
  const tmp = target + TMP_SUFFIX;
  try {
    writePrivate(tmp, out, target);
    if (!unchangedSince(target, previous)) {
      throw new Error("settings.json changed while GitWand was writing it; try again");
    }
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean.
    }
    throw e;
  }
}

const RISKY_MESSAGE = "settings.json holds numbers or keys the dev server cannot rewrite exactly";

export function devClaudeHooksInstall(dir) {
  const l = load(join(dir, SETTINGS));
  if (l.kind === "unreadable") return status(dir, "unreadable");
  let previous = null;
  let root = {};
  if (l.kind === "doc") {
    if (stateOf(l.stateRoot) === "installed") return status(dir, "installed");
    if (l.risky) throw new Error(RISKY_MESSAGE);
    previous = l.bytes;
    root = l.root;
  }
  stripMarked(root);
  addGitwand(root);
  writeSettings(dir, previous, root);
  return devClaudeHooksStatus(dir);
}

export function devClaudeHooksRemove(dir) {
  const l = load(join(dir, SETTINGS));
  if (l.kind === "unreadable") return status(dir, "unreadable");
  if (l.kind === "missing") return status(dir, "absent");
  if (stateOf(l.stateRoot) === "absent") return status(dir, "absent");
  if (l.risky) throw new Error(RISKY_MESSAGE);
  stripMarked(l.root);
  writeSettings(dir, l.bytes, l.root);
  return devClaudeHooksStatus(dir);
}

// ── Per-launch settings file ─────────────────────────────────────────────────

/** A regular file (no symlink), not writable by group or others, holding `bytes`. */
function launchFileOk(path, bytes) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  if (process.platform !== "win32" && (st.mode & 0o022) !== 0) return false;
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}

let launchSeq = 0;

/**
 * Writes `claude-hooks.json` in `dir` when absent, stale, a symlink or writable
 * by others, and returns its path (`null` on any I/O error). A directory
 * created here is 0700; an existing one keeps its mode.
 */
export function devLaunchSettingsPath(dir) {
  const path = join(dir, LAUNCH_FILE);
  const bytes = Buffer.from(JSON.stringify({ hooks: devGitwandHooks() }, null, 2), "utf8");
  if (launchFileOk(path, bytes)) return path;
  const tmp = `${path}.${process.pid}-${launchSeq++}${TMP_SUFFIX}`;
  try {
    if (!exists(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivate(tmp, bytes, null);
    renameSync(tmp, path);
    return path;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean.
    }
    // A racing launch may have put the same content in place.
    return launchFileOk(path, bytes) ? path : null;
  }
}

/** Where the launch file lives: the platform's local data dir, `gitwand` inside. */
export function devLaunchDir(env = process.env, home = homedir()) {
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "gitwand");
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "gitwand");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "gitwand");
}

// ── The hook endpoint's request rules ────────────────────────────────────────

function isLoopback(addr) {
  if (typeof addr !== "string") return false;
  return addr === "::1" || addr.startsWith("127.") || addr.startsWith("::ffff:127.");
}

function tokenMatches(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const cut = (v, max) => Array.from(v).slice(0, max).join("");

/**
 * What the endpoint answers: `{ status }`, plus `event` when one must be
 * emitted (after the answer is written). A non-loopback peer gets 403, where
 * Rust drops the connection: either way, no event.
 *
 * `headers` are lower-cased (as Node's `req.headers`). `contentLength` is the
 * declared length when the body was not read (an oversized request); by
 * default it is the byte length of `body`.
 */
export function devHookOutcome({ method, path, headers = {}, body, token, remoteAddress, contentLength }) {
  if (!isLoopback(remoteAddress)) return { status: 403 };
  if (method !== "POST") return { status: 405 };
  if (path !== "/hook") return { status: 404 };
  const auth = headers.authorization;
  const given = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (given === null || !tokenMatches(given, token)) return { status: 401 };
  const rawSession = String(headers["x-gitwand-session"] ?? "").trim();
  if (!/^\+?\d+$/.test(rawSession) || BigInt(rawSession) > 18446744073709551615n) return { status: 400 };
  const sessionId = Number(rawSession);
  const event = String(headers["x-gitwand-event"] ?? "").trim();
  if (!HOOK_EVENTS.includes(event)) return { status: 400 };
  let len;
  if (contentLength !== undefined) len = contentLength;
  else if (body !== undefined) len = Buffer.byteLength(body);
  else return { status: 411 };
  if (len > MAX_HOOK_BODY) {
    // Authenticated, so the transition is real; the body is never read.
    return { status: 413, event: { sessionId, event } };
  }
  let value;
  try {
    // ignoreBOM keeps a leading BOM in the text, so JSON.parse refuses it (400, as Rust).
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      typeof body === "string" ? Buffer.from(body, "utf8") : body,
    );
    value = JSON.parse(text);
  } catch {
    return { status: 400 };
  }
  if (!isObj(value)) return { status: 400 };
  const out = { sessionId, event };
  const text = (k, max) => (typeof value[k] === "string" ? cut(value[k], max) : undefined);
  const toolName = text("tool_name", MAX_FIELD_CHARS);
  const notificationType = text("notification_type", MAX_FIELD_CHARS);
  const message = text("message", MAX_MESSAGE_CHARS);
  if (toolName !== undefined) out.toolName = toolName;
  if (notificationType !== undefined) out.notificationType = notificationType;
  if (message !== undefined) out.message = message;
  return { status: 204, event: out };
}
