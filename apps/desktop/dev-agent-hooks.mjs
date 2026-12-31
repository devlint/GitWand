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
import { denyJson } from "./dev-guard-rules.mjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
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
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const HOOK_MARKER = "# gitwand-managed-hook";
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  // A tool that ran and failed (an answer "Yes" in the terminal, then an
  // error) sends this instead of `PostToolUse`.
  "PostToolUseFailure",
  "Notification",
  "Stop",
  "SessionEnd",
];

/**
 * The events that end a tool call, carrying its `tool_name` and `tool_input`
 * (`is_post_tool` in agent_hooks.rs). Observed on claude 2.1.334: their
 * `tool_input` equals the `PermissionRequest`'s for Bash.
 */
export const isPostTool = (event) => event === "PostToolUse" || event === "PostToolUseFailure";

export const MAX_HOOK_BODY = 64 * 1024;
/**
 * Body limit for `PermissionRequest` (a `Write` carries the whole file), and
 * for `PostToolUse` / `PostToolUseFailure` while its session has a request held.
 */
export const PERMISSION_MAX_BODY = 1024 * 1024;
const MAX_MESSAGE_CHARS = 500;
const MAX_FIELD_CHARS = 200;
/** A Claude session id (`check_resume_id` in agent_runs.rs): hex and dashes, 8 to 64, so it never reads as a flag. */
export const RESUME_ID = /^(?!-)[0-9A-Fa-f-]{8,64}$/;
const SETTINGS = "settings.json";
const BACKUP = "settings.json.gitwand-bak";
const TMP_SUFFIX = ".gitwand-tmp";
const LAUNCH_FILE = "claude-hooks.json";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// ── Hook command and the hooks object ────────────────────────────────────────

/**
 * The one command string (per-launch injection and global install). Every
 * event but `PermissionRequest` is fire-and-forget; that one waits up to an
 * hour and prints the decision JSON (`-f`: nothing on an HTTP error).
 */
export function devHookCommand(event) {
  const curl = event === "PermissionRequest" ? "curl -s -f -m 3600" : "curl -s -m 2 -o /dev/null";
  return `if [ -n "$GITWAND_HOOK_URL" ]; then ${curl} -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: ${event}" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 ${HOOK_MARKER}`;
}

/** Not a status: the question a guarded Claude asks before each call (`GUARD_EVENT`). */
export const GUARD_EVENT = "Guard";
const GUARD_UNANSWERED =
  "GitWand guardrail: this task has guardrails and GitWand could not check this call (it is closed, or the call is larger than 1 MiB), so it is refused. Tell the person.";

/** Mirror of `guard_command`: asks before each call and prints the answer; no answer is a refusal. */
function guardCommand() {
  return `if a=$(curl -s -f -m 5 -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: ${GUARD_EVENT}" -H "Expect:" --data-binary @-); then printf '%s' "$a"; else cat >/dev/null; printf '%s' '${denyJson(GUARD_UNANSWERED)}'; fi; exit 0 ${HOOK_MARKER}`;
}

/** Mirror of `guard_settings`: a guarded launch's settings, with all of GitWand's hooks (`all`) or the guard alone. */
export function devGuardSettings(all) {
  const guard = { matcher: "*", hooks: [{ type: "command", command: guardCommand(), timeout: 10, onFailure: "block" }] };
  const hooks = all ? devGitwandHooks() : {};
  hooks.PreToolUse = [...(hooks.PreToolUse ?? []), guard];
  return { disableAllHooks: false, hooks };
}

/** Claude's timeout for the `PermissionRequest` hook: a little above curl's `-m 3600`. */
const PERMISSION_HOOK_TIMEOUT = 3610;

function gitwandGroup(event) {
  const group = {};
  if (event === "PreToolUse" || isPostTool(event) || event === "PermissionRequest") group.matcher = "*";
  const timeout = event === "PermissionRequest" ? PERMISSION_HOOK_TIMEOUT : 5;
  group.hooks = [{ type: "command", command: devHookCommand(event), timeout }];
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
export const devLaunchSettingsPath = (dir) => writeLaunchFile(dir, LAUNCH_FILE, { hooks: devGitwandHooks() });

/** The settings of a guarded launch (`guard_args_in`): not written, not started. */
export function devGuardSettingsPath(dir, all) {
  const path = writeLaunchFile(dir, all ? "claude-guard.json" : "claude-guard-only.json", devGuardSettings(all));
  if (!path) throw new Error("GitWand could not write the settings that hold this task's guardrails.");
  return path;
}

function writeLaunchFile(dir, name, value) {
  const path = join(dir, name);
  const bytes = Buffer.from(JSON.stringify(value, null, 2), "utf8");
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

/** The body limit of an event: wide for a `PermissionRequest`, and for a `PostToolUse` / `PostToolUseFailure` while its session has one held. */
export function devHookBodyLimit(event, sessionHasPending) {
  return event === "PermissionRequest" || event === GUARD_EVENT || (isPostTool(event) && sessionHasPending)
    ? PERMISSION_MAX_BODY
    : MAX_HOOK_BODY;
}

/**
 * What the endpoint answers: `{ status }`, plus `event` when one must be
 * emitted (after the answer is written). A non-loopback peer gets 403, where
 * Rust drops the connection: either way, no event.
 *
 * `headers` are lower-cased (as Node's `req.headers`). `contentLength` is the
 * declared length when the body was not read (an oversized request); by
 * default it is the byte length of `body`. `limit` is the body limit of this
 * event (`devHookBodyLimit`).
 *
 * A `PostToolUse` / `PostToolUseFailure` also carries `call: { toolName, toolInput }` when its body
 * has both (the hub compares it with the held requests). A `PermissionRequest`
 * carries `permission: { toolName, toolInput, cwd, summary }` and its status
 * event is built as Rust's: the tool name, and "<tool>: <summary>" as message.
 * Over the limit, a `PermissionRequest` is a 204 (no decision), not a 413.
 *
 * `headersOnly`: stop once the request line and headers are valid, answering
 * `{ status: 204, event: { sessionId, event } }` (the endpoint's pre-check,
 * before the body is read; nothing is parsed or summarized).
 */
export function devHookOutcome({ method, path, headers = {}, body, token, remoteAddress, contentLength, limit = MAX_HOOK_BODY, headersOnly = false }) {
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
  if (!HOOK_EVENTS.includes(event) && event !== GUARD_EVENT) return { status: 400 };
  if (headersOnly) return { status: 204, event: { sessionId, event } };
  let len;
  if (contentLength !== undefined) len = contentLength;
  else if (body !== undefined) len = Buffer.byteLength(body);
  else return { status: 411 };
  if (len > limit) {
    // The guard's hook refuses the call on any error.
    if (event === GUARD_EVENT) return { status: 413 };
    // Authenticated, so the transition is real; the body is never read. A
    // `PermissionRequest` gets no decision: the terminal answers it.
    return { status: event === "PermissionRequest" ? 204 : 413, event: { sessionId, event } };
  }
  let value;
  try {
    // ignoreBOM keeps a leading BOM in the text, so JSON.parse refuses it (400, as Rust).
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      typeof body === "string" ? Buffer.from(body, "utf8") : body,
    );
    value = devParseJson(text);
  } catch {
    return { status: 400 };
  }
  if (!isPlainObj(value)) return { status: 400 };
  if (event === GUARD_EVENT) return { status: 204, guard: { sessionId, body: value } };
  if (event === "PermissionRequest") return permissionOutcome(sessionId, value);
  const out = { sessionId, event };
  const text = (k, max) => (typeof value[k] === "string" ? cut(value[k], max) : undefined);
  const toolName = text("tool_name", MAX_FIELD_CHARS);
  const notificationType = text("notification_type", MAX_FIELD_CHARS);
  const message = text("message", MAX_MESSAGE_CHARS);
  if (toolName !== undefined) out.toolName = toolName;
  if (notificationType !== undefined) out.notificationType = notificationType;
  if (message !== undefined) out.message = message;
  // Inside a subagent these fields are the subagent's, not the tab's.
  if (value.agent_id == null) {
    const model = text("model", MAX_FIELD_CHARS);
    if (model) out.model = model;
    if (typeof value.session_id === "string" && RESUME_ID.test(value.session_id)) out.agentSessionId = value.session_id;
  }
  const result = { status: 204, event: out };
  if (isPostTool(event) && typeof value.tool_name === "string" && has(value, "tool_input")) {
    result.call = { toolName: value.tool_name, toolInput: value.tool_input };
  }
  return result;
}

/** `permission_request` in agent_hooks.rs, minus the holding. */
function permissionOutcome(sessionId, value) {
  const toolName = typeof value.tool_name === "string" ? value.tool_name : "";
  const toolInput = has(value, "tool_input") ? value.tool_input : null;
  const cwd = typeof value.cwd === "string" && isAbsolute(value.cwd) ? value.cwd : null;
  const summary = devSummarize(toolName, toolInput, cwd);
  const event = { sessionId, event: "PermissionRequest" };
  if (toolName !== "") event.toolName = cut(toolName, MAX_FIELD_CHARS);
  event.message = cut(toolName === "" ? summary.text : `${toolName}: ${summary.text}`, MAX_MESSAGE_CHARS);
  return { status: 204, event, permission: { toolName, toolInput, cwd, summary } };
}

// ── Permission requests: JSON as serde_json reads and writes it ─────────────

/**
 * A number as serde_json prints it once parsed (`1.0` stays `1.0`, `1e2`
 * becomes `100.0`, a big integer keeps all its digits). `devParseJson` puts
 * one in place of every number, so `devCanonical` matches Rust's `canonical`.
 */
export class RustNumber {
  constructor(text) {
    this.text = text;
  }
  toJSON() {
    return Number(this.text);
  }
}

const isPlainObj = (v) => isObj(v) && !(v instanceof RustNumber);

/** An f64 as serde_json (ryu) writes it. */
function rustFloat(v) {
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const sign = v < 0 ? "-" : "";
  // Shortest round-trip digits, as ryu's.
  const [mant, exp] = Math.abs(v).toExponential().split("e");
  const digits = mant.replace(".", "");
  const length = digits.length;
  const kk = Number(exp) + 1; // 10^(kk-1) <= v < 10^kk
  const k = kk - length;
  let out;
  if (k >= 0 && kk <= 16) out = `${digits}${"0".repeat(k)}.0`;
  else if (kk > 0 && kk <= 16) out = `${digits.slice(0, kk)}.${digits.slice(kk)}`;
  else if (kk > -5 && kk <= 0) out = `0.${"0".repeat(-kk)}${digits}`;
  else {
    // serde_json writes a positive exponent with its sign: `1e+21`, `1.5e-7`.
    const e = kk - 1 > 0 ? `+${kk - 1}` : `${kk - 1}`;
    out = length === 1 ? `${digits}e${e}` : `${digits[0]}.${digits.slice(1)}e${e}`;
  }
  return sign + out;
}

/**
 * Known gap: serde_json (no `float_roundtrip`) may read a decimal or an
 * integer beyond u64 one ULP away from the nearest double; JS reads the
 * nearest. Such a number can print differently in a summary (display only).
 *
 * JSON.parse with serde_json's refusals (a number out of range, a lone
 * surrogate escape) and every number kept as serde_json would print it.
 */
export function devParseJson(text) {
  return JSON.parse(text, function (key, value, ctx) {
    if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) {
      throw new Error("lone surrogate");
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("number out of range");
      const src = ctx.source;
      return new RustNumber(isRustFloat(src) ? rustFloat(value) : BigInt(src).toString());
    }
    return value;
  });
}

const byCodePoint = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/** Keys sorted recursively (by code point, as Rust's `String`), compact output. */
export function devCanonical(v) {
  if (v === null || v === undefined) return "null";
  if (v instanceof RustNumber) return v.text;
  if (typeof v === "number") return Number.isInteger(v) ? BigInt(v).toString() : rustFloat(v);
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(devCanonical).join(",")}]`;
  const keys = Object.keys(v).sort(byCodePoint);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${devCanonical(v[k])}`).join(",")}}`;
}

// ── Permission requests: summary and decision ───────────────────────────────

export const DEFAULT_DENY = "Denied from GitWand.";
const TEXT_CAP = 16_384;
const JSON_CAP = 4_096;
const REASON_CAP = 500;

/** `[s cut to max chars, whether it was cut]`, chars being code points as in Rust. */
function capChars(s, max) {
  const chars = Array.from(s);
  return chars.length > max ? [chars.slice(0, max).join(""), true] : [s, false];
}

const strField = (input, key) => (isPlainObj(input) && has(input, key) && typeof input[key] === "string" ? input[key] : null);

/** Rust `Path` components (Unix): root, a leading `.`, then the names; `//` and inner `.` dropped. */
function pathComponents(p) {
  const out = [];
  let i = 0;
  if (p.startsWith("/")) {
    out.push({ name: "/", start: 0, end: 1 });
    i = 1;
  } else if (p === "." || p.startsWith("./")) {
    out.push({ name: ".", start: 0, end: 1 });
    i = 1;
  }
  while (i <= p.length) {
    let j = p.indexOf("/", i);
    if (j === -1) j = p.length;
    const name = p.slice(i, j);
    if (name !== "" && name !== ".") out.push({ name, start: i, end: j });
    i = j + 1;
  }
  return out;
}

/** `path` relative to `cwd` as `Path::strip_prefix` gives it, else `path` itself. */
export function displayPath(path, cwd) {
  if (cwd) {
    const pc = pathComponents(path);
    const bc = pathComponents(cwd);
    if (bc.length <= pc.length && bc.every((c, i) => c.name === pc[i].name)) {
      const rest = pc.slice(bc.length);
      if (rest.length > 0) return path.slice(rest[0].start, rest[rest.length - 1].end);
    }
  }
  return path;
}

/** Rust `str::lines().count()`. */
function lineCount(s) {
  if (s === "") return 0;
  const n = s.split("\n").length;
  return s.endsWith("\n") ? n - 1 : n;
}

export function plainSummary(text, detail) {
  const [t, truncated] = capChars(text, TEXT_CAP);
  return { text: t, detail, truncated, lineCount: null };
}

export function jsonSummary(text, detail) {
  const [t, t1] = capChars(text, JSON_CAP);
  let d = null;
  let t2 = false;
  if (detail !== null) [d, t2] = capChars(detail, JSON_CAP);
  return { text: t, detail: d, truncated: t1 || t2, lineCount: null };
}

/** `summarize` in agent_permissions.rs: `{ text, detail, truncated, lineCount }`. */
export function devSummarize(toolName, input, cwd) {
  switch (toolName) {
    case "Bash": {
      const cmd = strField(input, "command");
      if (cmd !== null) {
        const desc = strField(input, "description");
        const [detail, cutDesc] = desc === null ? [null, false] : capChars(desc, JSON_CAP);
        const s = plainSummary(cmd, detail);
        s.truncated ||= cutDesc;
        return s;
      }
      break;
    }
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit": {
      const path = strField(input, "file_path") ?? strField(input, "notebook_path");
      if (path !== null) {
        const s = plainSummary(displayPath(path, cwd), null);
        if (toolName === "Write") {
          const content = strField(input, "content");
          s.lineCount = content === null ? null : Math.min(lineCount(content), 0xffffffff);
        }
        return s;
      }
      break;
    }
    case "WebFetch": {
      const url = strField(input, "url");
      if (url !== null) return plainSummary(url, null);
      break;
    }
    case "WebSearch": {
      const q = strField(input, "query");
      if (q !== null) return plainSummary(q, null);
      break;
    }
  }
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const i = rest.indexOf("__");
    const [server, tool] = i === -1 ? [rest, ""] : [rest.slice(0, i), rest.slice(i + 2)];
    return jsonSummary(`${server} · ${tool}`, devCanonical(input));
  }
  return jsonSummary(devCanonical(input), null);
}

/** Rust's `str::trim` (Unicode White_Space): not JS's, which also trims U+FEFF and keeps U+0085. */
export const RUST_WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
export const RUST_TRIM = new RegExp(`^[${RUST_WS}]+|[${RUST_WS}]+$`, "g");

/** The deny message sent to an agent: trimmed and capped, or the default (`deny_message`). */
export function devDenyMessage(reason) {
  const trimmed = String(reason ?? "").replace(RUST_TRIM, "");
  return trimmed === "" ? DEFAULT_DENY : capChars(trimmed, REASON_CAP)[0];
}

/** The JSON a held hook prints to Claude. `decision`: "allow" | "deny". */
export function devDecisionJson(decision, reason) {
  let d;
  if (decision === "allow") d = { behavior: "allow" };
  else if (decision === "deny") {
    d = { behavior: "deny", message: devDenyMessage(reason) };
  } else throw new Error(`unknown decision: ${decision}`);
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: d } });
}

// ── Permission requests: a PermissionRequest hook GitWand does not own ──────

function fileHasForeignPermissionHook(path) {
  let root;
  try {
    // ignoreBOM keeps a BOM, which the parse then refuses (as serde_json).
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    root = devParseJson(text);
  } catch {
    return false;
  }
  const groups = isPlainObj(root) && isPlainObj(root.hooks) ? root.hooks.PermissionRequest : null;
  if (!Array.isArray(groups) || !has(root.hooks, "PermissionRequest")) return false;
  return groups
    .filter((g) => isPlainObj(g) && Array.isArray(g.hooks))
    .flatMap((g) => g.hooks)
    .filter((h) => isPlainObj(h) && typeof h.command === "string")
    .some((h) => !h.command.includes(HOOK_MARKER));
}

/** Nearest ancestor of `cwd` (itself included) holding a `.git` file or dir, lexically. */
function gitRoot(cwd) {
  let d = cwd;
  for (;;) {
    if (exists(join(d, ".git")) && statOk(join(d, ".git"))) return d;
    const parent = dirname(d);
    if (parent === d) return null;
    d = parent;
  }
}

/** `Path::exists`: follows links, a broken one is absent. */
function statOk(p) {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

const sameDir = (a, b) => {
  const ca = pathComponents(a).map((c) => c.name);
  const cb = pathComponents(b).map((c) => c.name);
  return ca.length === cb.length && ca.every((n, i) => n === cb[i]);
};

/**
 * True when a settings file Claude Code would read for a session in `cwd`
 * declares a `PermissionRequest` hook GitWand did not install. Without a
 * config dir only the project files are read; without a `cwd` only the config
 * dir's.
 */
export function devHasForeignPermissionHook(configDir, cwd) {
  const files = [];
  if (configDir) files.push(join(configDir, "settings.json"), join(configDir, "settings.local.json"));
  if (cwd) {
    const dirs = [cwd];
    const root = gitRoot(cwd);
    if (root !== null && !sameDir(root, cwd)) dirs.push(root);
    for (const d of dirs) files.push(join(d, ".claude", "settings.json"), join(d, ".claude", "settings.local.json"));
  }
  return files.some(fileHasForeignPermissionHook);
}

const FOREIGN_TTL_MS = 5_000;
const foreignCache = new Map();

/** `devHasForeignPermissionHook`, remembered for 5 s per `(configDir, cwd)`. */
export function devHasForeignPermissionHookCached(configDir, cwd, now = Date.now()) {
  const key = JSON.stringify([configDir ?? null, cwd ?? null]);
  const hit = foreignCache.get(key);
  if (hit && now - hit.at < FOREIGN_TTL_MS) return hit.v;
  const v = devHasForeignPermissionHook(configDir, cwd);
  for (const [k, e] of foreignCache) if (!(now - e.at < FOREIGN_TTL_MS)) foreignCache.delete(k);
  foreignCache.set(key, { at: now, v });
  return v;
}

// ── Permission requests: the hub of held requests ───────────────────────────

/** How long a request is held before it is released with no decision. */
export const HOLD_MS = 3_600_000;
/** How long the front may stay detached (webview reload) before every held request is released. */
export const DETACH_GRACE_MS = 30_000;
/** Most requests held at once; beyond that the hook gets a 204 at once. */
export const MAX_HELD = 16;

/**
 * `PermissionHub` in agent_permissions.rs, with times in ms. `sink` gets each
 * `{ kind: "added", request }` / `{ kind: "resolved", requestId, by }` in
 * mutation order, also when it calls back into the hub.
 *
 * `hold` answers `{ requestId, outcome }` (or null: no front attached, cap
 * reached). `outcome` settles once: `{ kind: "decision", json }` (200),
 * `{ kind: "none" }` (204), or `{ kind: "released" }` after `clientGone`
 * (write nothing).
 */
export function createDevPermissionHub(sink) {
  // `format` "verdict" (OpenCode runs): `answer` settles `{ kind: "verdict", decision, reason }`
  // instead of the hook's JSON; `reason` is the deny message as `devDecisionJson` words it.
  let held = []; // oldest first
  let attached = false;
  let detachedSince = null;
  const queue = [];
  let draining = false;

  const flush = () => {
    if (draining) return; // the active delivery picks the new events up
    draining = true;
    try {
      while (queue.length > 0) sink(queue.shift());
    } finally {
      draining = false;
    }
  };
  const queueRelease = (h, by) => queue.push({ kind: "resolved", requestId: h.info.requestId, by });
  const take = (pred) => {
    const mine = held.filter(pred);
    held = held.filter((h) => !pred(h));
    return mine;
  };
  const releaseAll = (taken, by, outcome) => {
    for (const h of taken) queueRelease(h, by);
    for (const h of taken) h.settle(outcome);
    flush();
  };

  const hub = {
    attach() {
      attached = true;
      detachedSince = null;
    },
    detach(now) {
      attached = false;
      if (detachedSince === null) detachedSince = now;
    },
    isAttached: () => attached,
    hold(sessionId, toolName, toolInput, summary, now, format = "hook") {
      const input = devCanonical(toolInput);
      if (!attached || held.length >= MAX_HELD) return null;
      const info = {
        requestId: randomBytes(16).toString("hex"),
        sessionId,
        toolName,
        summary,
        receivedAt: Date.now(),
      };
      let settle;
      const outcome = new Promise((r) => (settle = r));
      queue.push({ kind: "added", request: { ...info } });
      held.push({ info, input, heldAt: now, settle, format });
      flush();
      return { requestId: info.requestId, outcome };
    },
    /** `false` when the request is not (or no longer) pending. */
    answer(requestId, decision, reason) {
      const json = devDecisionJson(decision, reason);
      const i = held.findIndex((h) => h.info.requestId === requestId);
      if (i === -1) return false;
      const [h] = held.splice(i, 1);
      queueRelease(h, "gitwand");
      h.settle(
        h.format === "verdict"
          ? { kind: "verdict", decision, reason: decision === "allow" ? "" : devDenyMessage(reason) }
          : { kind: "decision", json },
      );
      flush();
      return true;
    },
    /** A request resolved outside GitWand (another client of the agent): released as "terminal", nothing to write. */
    resolvedElsewhere(requestId) {
      const i = held.findIndex((h) => h.info.requestId === requestId);
      if (i === -1) return;
      releaseAll(held.splice(i, 1), "terminal", { kind: "none" });
    },
    /** `agent_permission_answer`: "answered" | "notPending"; throws on a decision neither allow nor deny. */
    answerCommand(requestId, decision, reason) {
      if (decision !== "allow" && decision !== "deny") throw new Error(`unknown decision: ${decision}`);
      return hub.answer(requestId, decision, reason) ? "answered" : "notPending";
    },
    /**
     * A hook event of a session; `call` is `{ toolName, toolInput }` for a
     * `PostToolUse` or a `PostToolUseFailure` (the tool ran and failed): both
     * close the same call.
     */
    onEvent(sessionId, event, call) {
      if (isPostTool(event)) {
        if (!call) return;
        const input = devCanonical(call.toolInput);
        const i = held.findIndex(
          (h) => h.info.sessionId === sessionId && h.info.toolName === call.toolName && h.input === input,
        );
        if (i === -1) return;
        releaseAll(held.splice(i, 1), "terminal", { kind: "none" });
      } else if (event === "UserPromptSubmit" || event === "Stop" || event === "SessionEnd") {
        releaseAll(take((h) => h.info.sessionId === sessionId), "terminal", { kind: "none" });
      }
    },
    hasPending: (sessionId) => held.some((h) => h.info.sessionId === sessionId),
    /** The hook's connection closed while held: the terminal took over. */
    clientGone(requestId) {
      const i = held.findIndex((h) => h.info.requestId === requestId);
      if (i === -1) return;
      releaseAll(held.splice(i, 1), "terminal", { kind: "released" });
    },
    /** The session's terminal is gone. */
    sessionExited(sessionId) {
      releaseAll(take((h) => h.info.sessionId === sessionId), "exited", { kind: "none" });
    },
    /** Expire old holds; release everything once detached for the whole grace. */
    tick(now) {
      const detachedOut = !attached && detachedSince !== null && now - detachedSince >= DETACH_GRACE_MS;
      const released = [];
      const keep = [];
      for (const h of held) {
        const by = detachedOut ? "detached" : now - h.heldAt >= HOLD_MS ? "timeout" : null;
        if (by) {
          queueRelease(h, by);
          released.push(h);
        } else keep.push(h);
      }
      held = keep;
      for (const h of released) h.settle({ kind: "none" });
      flush();
    },
    /** Held requests, oldest first. */
    pending: () => held.map((h) => ({ ...h.info })),
  };
  return hub;
}

/** The 1 s ticker of lib.rs. Returns its stop function. */
export function startDevPermissionTicker(hub, intervalMs = 1000) {
  const t = setInterval(() => hub.tick(Date.now()), intervalMs);
  t.unref?.();
  return () => clearInterval(t);
}

// ── The /hook endpoint ──────────────────────────────────────────────────────

/**
 * The `POST /hook` handler (`agent_hooks.rs`): answer first, then emit (a slow
 * stream must not hold the hook's curl), except a `PermissionRequest`, whose
 * status is emitted before it is held, and not at all when another
 * `PermissionRequest` hook is why it is not held (that hook may answer at
 * once; Claude's `Notification` sets blocked when it does not). A held request does not count against
 * `maxConnections`; it ends with the hub's outcome, or the client closing
 * (`clientGone`, nothing written).
 *
 * `decide(sessionId, body)`: the refusal of a guarded call, or null. `emit(statusEvent)`; `hub` from `createDevPermissionHub`; `configDir()` the
 * Claude config dir read for a foreign `PermissionRequest` hook.
 */
export function createDevHookHandler({ token, hub, emit, decide = () => null, configDir = () => null, maxConnections = 32, deadlineMs = 2000 }) {
  let connections = 0;
  /** `handleAgentHook.connections()`: requests counted against `maxConnections` now (tests). */
  handleAgentHook.connections = () => connections;
  return handleAgentHook;
  function handleAgentHook(req, res) {
    if (connections >= maxConnections) {
      req.socket.destroy();
      return;
    }
    connections++;
    let counted = true;
    const uncount = () => {
      if (counted) {
        counted = false;
        connections--;
      }
    };
    res.on("close", uncount);
    const base = {
      method: req.method,
      // The raw request target, as Rust compares it: `/hook?x` is a 404.
      path: req.url,
      headers: req.headers,
      token,
      remoteAddress: req.socket.remoteAddress,
    };
    const write = (status) => {
      res.writeHead(status, { "Content-Length": "0", Connection: "close" });
      res.end();
    };
    const writeJson = (json) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(json)), Connection: "close" });
      res.end(json);
    };
    // The status event, then the hub: a later event of a session can prove
    // its terminal answered.
    const deliver = (ev, call) => {
      emit(ev);
      hub?.onEvent(ev.sessionId, ev.event, call ?? null);
    };
    const answer = (outcome) => {
      write(outcome.status);
      if (outcome.event) deliver(outcome.event, outcome.call);
    };
    const permission = (out) => {
      const p = out.permission;
      const fits =
        hub &&
        hub.isAttached() &&
        // Without a tool name there is nothing to show, nor to match a PostToolUse against.
        p.toolName !== "" &&
        p.toolName !== "AskUserQuestion" &&
        p.toolName !== "ExitPlanMode";
      // The foreign hook is looked for last: only a request that would
      // otherwise be held goes without its status.
      const foreign = fits && devHasForeignPermissionHookCached(configDir(), p.cwd);
      if (!foreign) emit(out.event);
      const held = fits && !foreign ? hub.hold(out.event.sessionId, p.toolName, p.toolInput, p.summary, Date.now()) : null;
      if (!held) return write(204);
      uncount();
      let settled = false;
      const gone = () => {
        if (settled) return;
        settled = true;
        hub.clientGone(held.requestId);
      };
      if (req.socket.destroyed) gone();
      else res.on("close", gone);
      held.outcome.then((o) => {
        if (settled) return;
        settled = true;
        if (o.kind === "decision") {
          writeJson(o.json);
        } else if (o.kind === "none") write(204);
      });
    };
    // Method, path, token and headers first.
    const pre = devHookOutcome({ ...base, headersOnly: true });
    if (pre.status !== 204) return answer(pre);
    const declared = req.headers["content-length"];
    if (declared === undefined) return answer({ status: 411 });
    if (!/^\+?\d+$/.test(declared)) return answer({ status: 400 });
    const len = Number(declared);
    const { sessionId, event } = pre.event;
    const limit = devHookBodyLimit(event, Boolean(hub?.hasPending(sessionId)));
    // Authenticated, so the transition is real; the body is never read.
    if (len > limit) return answer(devHookOutcome({ ...base, contentLength: len, limit }));
    const chunks = [];
    let got = 0;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      answer({ status: 408 });
    }, deadlineMs);
    req.on("data", (c) => {
      got += c.length;
      if (got <= len) chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const out = devHookOutcome({ ...base, body: Buffer.concat(chunks).subarray(0, len), limit });
      if (out.guard) {
        const refusal = decide(out.guard.sessionId, out.guard.body);
        if (refusal) writeJson(refusal);
        else write(204);
      } else if (out.permission) permission(out);
      else answer(out);
    });
    req.on("error", () => {
      done = true;
      clearTimeout(timer);
    });
  }
}
