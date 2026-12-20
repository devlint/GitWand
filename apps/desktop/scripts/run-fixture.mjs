#!/usr/bin/env node
/**
 * Fixtures for the background-run reader: records a real Claude Code run in a
 * throwaway repository and trims it, or trims a raw capture.
 *
 *   node scripts/run-fixture.mjs trim <raw.jsonl> <out.jsonl> [--agent claude|codex|vibe|opencode]
 *        [--cwd <dir>] [--keep-reasoning]   (vibe/opencode: the capture's working directory)
 *   node scripts/run-fixture.mjs record <name> --prompt <text> [--level write|read]
 *        [--max-turns n] [--follow-up <text>] [--allow-edits] [--agent claude|codex]
 *        [--max-steps n]   (codex: the step limit)
 *
 * A recording USES THE SUBSCRIPTION OR API BUDGET of the `claude` it runs: keep
 * prompts tiny. It runs `claude` with `claudeRunArgs` from `dev-runs.mjs`, so
 * the fixture is what GitWand sends. Run it from a shell where
 * CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is unset (inside Claude Code it forces the
 * permission mode back to `default`).
 *
 * Raw captures are never committed: a recording keeps its raw file under the
 * temporary directory; only the trimmed fixture goes in the repository.
 *
 * Privacy: `trimRun` cuts every name list of `system/init` and the hook
 * outputs, maps paths, ids and timestamps to fixed values, and THROWS if the
 * result still holds the home path, the user name, the working directory or any
 * name from the original lists. The name itself is never printed.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeRunArgs, codexRunArgs, codexWatch, userEchoLine, userMessageLine } from "../dev-runs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(here, "../src/workspace/runReaders/__fixtures__");
const FIXTURE_DIR = resolve(FIXTURE_ROOT, "claude");
const CODEX_FIXTURE_DIR = resolve(FIXTURE_ROOT, "codex");

const BUILTIN_TOOLS = new Set([
  "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite",
]);
/** Names that ship with Claude Code itself: never private, and common in prose. */
const BUILTIN_NAMES = new Set([
  "general-purpose", "statusline-setup", "claude-code-guide", "reload-plugins", "update-config", "keybindings-help",
  "security-review", "code-review", "fewer-permission-prompts", "claude-api", "eval-builder", "claude-approvals",
  "workflow-authoring", "plugin-authoring", "ship-local", "terminal-setup", "output-style", "add-dir", "allowed-tools",
]);
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const TIME_BASE = Date.UTC(2026, 11, 18, 12, 0, 0);

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ID_RE = /\b(msg|req|toolu)_[0-9A-Za-z]+\b/g;

const names = (v) => (Array.isArray(v) ? v : []).map((x) => (typeof x === "string" ? x : x?.name)).filter((s) => typeof s === "string");

/** Every name in the raw init's lists that the output must not hold. */
function sensitiveNames(init) {
  const out = new Set();
  const loose = (n) => n.length >= 6 && /[-:_.]/.test(n) && !BUILTIN_NAMES.has(n);
  for (const n of names(init.tools)) if (!BUILTIN_TOOLS.has(n)) out.add(n);
  for (const n of [...names(init.mcp_servers), ...names(init.plugins)]) if (n.length >= 3) out.add(n);
  for (const key of ["slash_commands", "terminal_slash_commands", "agents", "skills"]) {
    for (const n of names(init[key])) if (loose(n)) out.add(n);
  }
  for (const p of Array.isArray(init.plugins) ? init.plugins : []) if (typeof p?.path === "string") out.add(p.path);
  return [...out];
}

/**
 * Trims raw stream lines for a committed fixture. `ctx = { cwd, home, user }`.
 * Returns the trimmed lines (JSON text, one object each); a line that is not
 * JSON is kept as is.
 */
export function trimRun(lines, ctx) {
  const cwds = new Set([ctx.cwd]);
  try {
    cwds.add(realpathSync(ctx.cwd));
  } catch {
    /* not on disk */
  }
  for (const c of [...cwds]) if (c.startsWith("/private/")) cwds.add(c.slice("/private".length));
  const cwdList = [...cwds].sort((a, b) => b.length - a.length);

  const parsed = lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return l;
    }
  });
  const rawInit = parsed.find((o) => o && typeof o === "object" && o.type === "system" && o.subtype === "init") ?? {};
  const guardNames = sensitiveNames(rawInit);
  const sessionIds = new Set(parsed.map((o) => o?.session_id).filter((s) => typeof s === "string"));

  const idMaps = { msg: new Map(), req: new Map(), toolu: new Map() };
  const uuidMap = new Map();
  let uuidN = 1;
  let timeN = 0;
  let scopeN = 0;
  const mapUuid = (u) => {
    const k = u.toLowerCase();
    if (sessionIds.has(k)) return SESSION_ID;
    if (!uuidMap.has(k)) uuidMap.set(k, `00000000-0000-4000-8000-${String(++uuidN).padStart(12, "0")}`);
    return uuidMap.get(k);
  };
  const mapId = (s) =>
    s.replace(ID_RE, (m, prefix) => {
      const map = idMaps[prefix];
      if (!map.has(m)) map.set(m, `${prefix}_${map.size + 1}`);
      return map.get(m);
    });
  const mapText = (s) => {
    let t = s;
    for (const c of cwdList) t = t.split(c).join("/repo");
    if (ctx.home) t = t.split(ctx.home).join("/home");
    return mapId(t.replace(UUID_RE, mapUuid));
  };

  const cutList = (v, n = Array.isArray(v) ? v.length : 0) => [`<cut: ${n}>`];

  function walk(v, key) {
    if (typeof v === "string") {
      if (key === "signature") return "sig";
      if (key === "timestamp" || key === "written_at") return new Date(TIME_BASE + 1000 * timeN++).toISOString();
      if (key === "credential_expires_at") return "2027-01-01T00:00:00.000Z";
      return mapText(v);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[mapText(k)] = walk(x, k);
      return o;
    }
    return v;
  }

  const trimOne = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    let o = obj;
    if (o.type === "system" && o.subtype === "init") {
      o = { ...o };
      const tools = Array.isArray(o.tools) ? o.tools : [];
      const kept = tools.filter((t) => BUILTIN_TOOLS.has(t));
      o.tools = [...kept, `<cut: ${tools.length - kept.length} tools>`];
      for (const k of ["mcp_servers", "slash_commands", "terminal_slash_commands", "agents", "skills", "plugins", "plugin_warnings"]) {
        if (k in o) o[k] = cutList(o[k]);
      }
      if ("memory_paths" in o) o.memory_paths = {};
      if ("messaging_socket_path" in o) o.messaging_socket_path = null;
    } else if (o.type === "system" && (o.subtype === "hook_started" || o.subtype === "hook_response")) {
      o = { ...o };
      const m = typeof o.hook_name === "string" ? o.hook_name.match(/^[A-Za-z]+(:[A-Za-z0-9_*|.-]+)?/) : null;
      o.hook_name = m ? m[0] : (o.hook_event ?? "hook");
      for (const k of ["output", "stdout", "stderr"]) if (k in o) o[k] = "<cut>";
    } else if (o.type === "system" && o.subtype === "commands_changed") {
      // The list of every command, plugin and skill name the user has.
      o = { ...o, commands: cutList(o.commands) };
    } else if (o.type === "rate_limit_event" && o.rate_limit_info?.usageScopes?.others) {
      o = { ...o, rate_limit_info: { ...o.rate_limit_info, usageScopes: { ...o.rate_limit_info.usageScopes } } };
      const others = {};
      for (const v of Object.values(o.rate_limit_info.usageScopes.others)) others[`scope-${++scopeN}`] = v;
      o.rate_limit_info.usageScopes.others = others;
    }
    return o;
  };

  const out = parsed.map((o) => (typeof o === "string" ? mapText(o) : JSON.stringify(walk(trimOne(o), ""))));

  // The guard: nothing private survives, and it never says what it found.
  const blob = out.join("\n");
  const leaks = [
    ["the home path", ctx.home],
    ["the user name", ctx.user && ctx.user.length >= 3 ? ctx.user : null],
    ...cwdList.map((c) => ["the working directory", c]),
  ];
  for (const [kind, needle] of leaks) {
    if (needle && blob.includes(needle)) throw new Error(`trimmed output still contains ${kind}`);
  }
  for (const n of guardNames) {
    if (blob.includes(n)) throw new Error("trimmed output still contains a plugin, skill, agent, tool or server name");
  }
  return out;
}

/**
 * The table names of `[mcp_servers.*]` and `[profiles.*]` in Codex's
 * `config.toml`: the names a trimmed capture must not hold. Only table names
 * are read, never a value.
 */
export function codexSensitiveNames(toml) {
  const out = new Set();
  for (const m of toml.matchAll(/^\s*\[(?:mcp_servers|profiles)\.("?)([^\]."]+)\1[.\]]/gm)) if (m[2].length >= 3) out.add(m[2]);
  return [...out];
}

/**
 * Trims a Codex run's lines (as the session buffer holds them) for a committed
 * fixture. `ctx = { cwd, home, user, sensitive: string[] }`. Paths become
 * `/repo` and `/home`, every UUID a fixed one (first seen = ...0001, so the
 * thread id stays the same across turns), stderr lines are cut (they name MCP
 * servers and carry log lines), MCP servers and tools get numbered names. THROWS,
 * without printing the name, if the result still holds the home path, the user
 * name, the working directory or a name of `ctx.sensitive`.
 */
export function trimCodexRun(lines, ctx) {
  const cwds = new Set([ctx.cwd]);
  try {
    cwds.add(realpathSync(ctx.cwd));
  } catch {
    /* not on disk */
  }
  for (const c of [...cwds]) if (c.startsWith("/private/")) cwds.add(c.slice("/private".length));
  const cwdList = [...cwds].sort((a, b) => b.length - a.length);
  const uuidMap = new Map();
  const servers = new Map();
  const tools = new Map();
  const numbered = (map, prefix, v) => {
    if (!map.has(v)) map.set(v, `${prefix}-${map.size + 1}`);
    return map.get(v);
  };
  const mapText = (str) => {
    let t = str;
    for (const c of cwdList) t = t.split(c).join("/repo");
    if (ctx.home) t = t.split(ctx.home).join("/home");
    return t.replace(UUID_RE, (u) => {
      const k = u.toLowerCase();
      if (!uuidMap.has(k)) uuidMap.set(k, `00000000-0000-4000-8000-${String(uuidMap.size + 1).padStart(12, "0")}`);
      return uuidMap.get(k);
    });
  };
  const walk = (v) => {
    if (typeof v === "string") return mapText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[mapText(k)] = walk(x);
      return o;
    }
    return v;
  };
  const out = lines.map((l) => {
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      return mapText(l);
    }
    if (o && typeof o === "object") {
      if (o.type === "gitwand/stderr") o = { ...o, line: "<cut: stderr>" };
      else if (o.item && o.item.type === "mcp_tool_call") {
        o = { ...o, item: { ...o.item } };
        if (typeof o.item.server === "string") o.item.server = numbered(servers, "server", o.item.server);
        if (typeof o.item.tool === "string") o.item.tool = numbered(tools, "tool", o.item.tool);
      }
    }
    return JSON.stringify(walk(o));
  });
  const blob = out.join("\n");
  const leaks = [
    ["the home path", ctx.home],
    ["the user name", ctx.user && ctx.user.length >= 3 ? ctx.user : null],
    ...cwdList.map((c) => ["the working directory", c]),
  ];
  for (const [kind, needle] of leaks) if (needle && blob.includes(needle)) throw new Error(`trimmed output still contains ${kind}`);
  for (const n of ctx.sensitive ?? []) if (blob.includes(n)) throw new Error("trimmed output still contains a configured MCP server or profile name");
  return out;
}

/** `ctx.cwd`, its realpath and their `/private`-less forms, longest first. */
function cwdVariants(cwd) {
  const cwds = new Set([cwd]);
  try {
    cwds.add(realpathSync(cwd));
  } catch {
    /* not on disk */
  }
  for (const c of [...cwds]) if (c.startsWith("/private/")) cwds.add(c.slice("/private".length));
  return [...cwds].sort((a, b) => b.length - a.length);
}

/** Throws, without printing what it found, if `out` still holds the home path, the user name, the cwd or a sensitive name. */
function refuseLeaks(out, ctx, cwdList, kindOfNames) {
  const blob = out.join("\n");
  const leaks = [
    ["the home path", ctx.home],
    ["the user name", ctx.user && ctx.user.length >= 3 ? ctx.user : null],
    ...cwdList.map((c) => ["the working directory", c]),
  ];
  for (const [kind, needle] of leaks) if (needle && blob.includes(needle)) throw new Error(`trimmed output still contains ${kind}`);
  for (const n of ctx.sensitive ?? []) if (blob.includes(n)) throw new Error(`trimmed output still contains a configured ${kindOfNames} name`);
}

/** The keys of the `[mcp_servers.*]` tables of Vibe's `config.toml`: names only, never a value. */
export function vibeSensitiveNames(toml) {
  const out = new Set();
  for (const m of toml.matchAll(/^\s*\[mcp_servers\.("?)([^\]."]+)\1[.\]]/gm)) if (m[2].length >= 3) out.add(m[2]);
  return [...out];
}

/**
 * Trims a Vibe run's lines (as the session buffer holds them). `ctx = { cwd,
 * home, user, sensitive, keepReasoning }`. Paths become `/repo` and `/home`,
 * UUIDs fixed ones in first-seen order (the session id is usually ...0001),
 * `reasoning` text `<trimmed: reasoning>` unless `keepReasoning`, stderr lines
 * `<cut: stderr>`. THROWS, without printing the name, on a leak.
 */
export function trimVibeRun(lines, ctx) {
  const cwdList = cwdVariants(ctx.cwd);
  const uuidMap = new Map();
  const mapText = (str) => {
    let t = str;
    for (const c of cwdList) t = t.split(c).join("/repo");
    if (ctx.home) t = t.split(ctx.home).join("/home");
    return t.replace(UUID_RE, (u) => {
      const k = u.toLowerCase();
      if (!uuidMap.has(k)) uuidMap.set(k, `00000000-0000-4000-8000-${String(uuidMap.size + 1).padStart(12, "0")}`);
      return uuidMap.get(k);
    });
  };
  const walk = (v) => {
    if (typeof v === "string") return mapText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[mapText(k)] = walk(x);
      return o;
    }
    return v;
  };
  const out = lines.map((l) => {
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      return mapText(l);
    }
    if (o && typeof o === "object") {
      if (o.type === "gitwand/stderr") o = { ...o, line: "<cut: stderr>" };
      else if (o.type === "reasoning" && !ctx.keepReasoning && "text" in o) o = { ...o, text: "<trimmed: reasoning>" };
    }
    return JSON.stringify(walk(o));
  });
  refuseLeaks(out, ctx, cwdList, "MCP server");
  return out;
}

/** The keys of `mcp` and `provider` in an `opencode.json(c)`: names only, never a value. */
export function opencodeSensitiveNames(text) {
  let v;
  try {
    // JSONC: drop whole-line and trailing `//` comments (not inside a string), then trailing commas.
    const clean = text
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/,(\s*[}\]])/g, "$1");
    v = JSON.parse(clean);
  } catch {
    return [];
  }
  const out = new Set();
  for (const k of ["mcp", "provider"]) {
    const t = v?.[k];
    if (t && typeof t === "object") for (const n of Object.keys(t)) if (n.length >= 3) out.add(n);
  }
  return [...out];
}

const OC_ID_RE = /\b(ses|per|msg|evt)_[0-9A-Za-z]+\b/g;

/**
 * Trims an OpenCode run's lines. `ctx = { cwd, home, user, sensitive }`. Paths
 * become `/repo` and `/home`; `ses_`, `per_`, `msg_` and `evt_` ids fixed ids
 * per kind in first-seen order; `projectID` `project-1`; `model.id` and
 * `providerID` `model-1` and `provider-1`. THROWS, without printing the name, on a leak.
 */
export function trimOpencodeRun(lines, ctx) {
  const cwdList = cwdVariants(ctx.cwd);
  const maps = { ses: new Map(), per: new Map(), msg: new Map(), evt: new Map() };
  const fixedId = (kind, m) => {
    const map = maps[kind];
    if (!map.has(m)) {
      const n = String(map.size + 1);
      map.set(m, kind === "ses" ? `ses_FixtureSession${n.padStart(12, "0")}` : `${kind}_Fixture${n.padStart(16, "0")}`);
    }
    return map.get(m);
  };
  const mapText = (str) => {
    let t = str;
    for (const c of cwdList) t = t.split(c).join("/repo");
    if (ctx.home) t = t.split(ctx.home).join("/home");
    return t.replace(OC_ID_RE, (m, kind) => fixedId(kind, m));
  };
  const names = { projectID: "project-1", providerID: "provider-1" };
  const walk = (v, key, parent) => {
    if (typeof v === "string") {
      if (names[key]) return names[key];
      if (key === "id" && parent === "model") return "model-1";
      return mapText(v);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, parent));
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[mapText(k)] = walk(x, k, key);
      return o;
    }
    return v;
  };
  const out = lines.map((l) => {
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      return mapText(l);
    }
    return JSON.stringify(walk(o, "", ""));
  });
  refuseLeaks(out, ctx, cwdList, "provider or MCP");
  return out;
}

/** Reads only the key names of Vibe's config, to guard the trim. */
function vibeSensitiveFromConfig() {
  const home = process.env.VIBE_HOME || join(homedir(), ".vibe");
  try {
    return vibeSensitiveNames(readFileSync(join(home, "config.toml"), "utf8"));
  } catch {
    return [];
  }
}

/** Reads only the `mcp` and `provider` key names of the user's OpenCode config, to guard the trim. */
function opencodeSensitiveFromConfig() {
  const out = new Set();
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  for (const f of ["opencode.json", "opencode.jsonc"]) {
    try {
      for (const n of opencodeSensitiveNames(readFileSync(join(base, "opencode", f), "utf8"))) out.add(n);
    } catch {
      /* no such file */
    }
  }
  return [...out];
}

// ── record ──────────────────────────────────────────────────────────────────

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

/** Runs claude on `prompt` (and `followUp` after the first result) and returns the raw lines and the worktree. */
async function recordRaw({ prompt, level, maxTurns, followUp, allowEdits }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-run-fixture-")));
  const main = join(root, "main");
  const task = join(root, "task");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "hello.txt"), "hello\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "worktree", "add", "-q", "-b", "task/x", task);

  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
  // Inside Claude Code this variable forces the permission mode back to `default`; "0" opts out.
  if (env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB !== undefined) env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "0";
  const args = claudeRunArgs({ level, maxTurns, maxBudgetUsd: null, resume: null, settings: [] });
  // When a forced permission mode (see above) would refuse every edit, the recording allows them
  // by rule instead; the stream's shape is the same, only the permission decision's source differs.
  if (allowEdits) args.push("--allowedTools", "Edit", "Write");
  const child = spawn("claude", args, { cwd: task, env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let results = 0;
  const wanted = followUp ? 2 : 1;
  const done = new Promise((resolveDone, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the recording took more than 4 minutes"));
    }, 240_000);
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        lines.push(line);
        let type = null;
        try {
          type = JSON.parse(line).type;
        } catch {
          /* not json */
        }
        if (type === "result") {
          results++;
          if (results === 1 && followUp) child.stdin.write(userMessageLine(followUp));
          if (results >= wanted) child.stdin.end();
        }
      }
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("close", () => {
      clearTimeout(timer);
      resolveDone();
    });
    child.on("error", reject);
  });
  child.stdin.write(userMessageLine(prompt));
  await done;
  return { lines, task, root };
}

/** Reads only the table names of Codex's config, to guard the trim. */
function codexSensitiveFromConfig() {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  try {
    return codexSensitiveNames(readFileSync(join(home, "config.toml"), "utf8"));
  } catch {
    return [];
  }
}

/**
 * Runs `codex` as GitWand does (`codexRunArgs`, the prompt on stdin, the step
 * limit through `codexWatch`) and assembles the lines as the session buffer
 * would hold them: a `gitwand/user` line, the stdout lines, stderr as JSON
 * lines, `gitwand/turn-exit`; then the follow-up as a second turn.
 */
async function recordCodexRaw({ prompt, level, maxSteps, followUp }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-run-fixture-")));
  const main = join(root, "main");
  const task = join(root, "task");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "hello.txt"), "hello\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "worktree", "add", "-q", "-b", "task/x", task);
  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
  const lines = [];
  let thread = null;
  const turn = (text, resume) =>
    new Promise((resolveTurn, reject) => {
      lines.push(userEchoLine(text).trimEnd());
      const child = spawn("codex", codexRunArgs({ level, resume }), { cwd: task, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      const watch = codexWatch(maxSteps, resume);
      child.stdin.end(text);
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          lines.push(line);
          const action = watch.line(line);
          thread ??= watch.threadId();
          if (action) {
            lines.push(action.marker.trimEnd());
            try {
              process.kill(-child.pid, "SIGHUP");
            } catch {
              /* gone */
            }
          }
        }
      });
      child.stderr.on("data", (d) => {
        for (const l of d.toString("utf8").split("\n")) if (l.trim()) lines.push(JSON.stringify({ type: "gitwand/stderr", line: l }));
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("the recording took more than 4 minutes"));
      }, 240_000);
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        lines.push(JSON.stringify({ type: "gitwand/turn-exit", code: code ?? null }));
        resolveTurn();
      });
    });
  await turn(prompt, null);
  if (followUp) {
    if (!thread) throw new Error("the first turn named no thread: no follow-up");
    await turn(followUp, thread);
  }
  return { lines, task, root };
}

function arg(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
}

export async function main(argv) {
  const [mode, ...rest] = argv;
  const ctxFor = (cwd) => ({ cwd, home: homedir(), user: userInfo().username });
  if (mode === "trim") {
    const [rawPath, outPath] = rest;
    if (!rawPath || !outPath) throw new Error("usage: trim <raw.jsonl> <out.jsonl>");
    const lines = readFileSync(rawPath, "utf8").split("\n").filter((l) => l.trim());
    const agent = arg(rest, "--agent", "claude");
    if (agent === "vibe") {
      const ctx = { ...ctxFor(arg(rest, "--cwd", "/nonexistent")), sensitive: vibeSensitiveFromConfig(), keepReasoning: rest.includes("--keep-reasoning") };
      writeFileSync(outPath, trimVibeRun(lines, ctx).join("\n") + "\n");
      return;
    }
    if (agent === "opencode") {
      writeFileSync(outPath, trimOpencodeRun(lines, { ...ctxFor(arg(rest, "--cwd", "/nonexistent")), sensitive: opencodeSensitiveFromConfig() }).join("\n") + "\n");
      return;
    }
    if (agent === "codex") {
      writeFileSync(outPath, trimCodexRun(lines, { ...ctxFor(arg(rest, "--cwd", "/nonexistent")), sensitive: codexSensitiveFromConfig() }).join("\n") + "\n");
      return;
    }
    const init = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o?.type === "system" && o.subtype === "init");
    const cwd = init?.cwd ?? "/nonexistent";
    writeFileSync(outPath, trimRun(lines, ctxFor(cwd)).join("\n") + "\n");
    return;
  }
  if (mode === "record") {
    const name = rest[0];
    if (["vibe", "opencode"].includes(arg(rest, "--agent", "claude"))) throw new Error("no recording for vibe or opencode (no paid recording): hand-write, or trim a raw capture");
    const prompt = arg(rest, "--prompt");
    if (!name || !prompt) throw new Error("usage: record <name> --prompt <text> [--level write|read] [--max-turns n] [--follow-up <text>] [--allow-edits]");
    const level = arg(rest, "--level", "write");
    const maxTurns = Number(arg(rest, "--max-turns", "10"));
    const followUp = arg(rest, "--follow-up", null);
    const allowEdits = rest.includes("--allow-edits");
    if (arg(rest, "--agent", "claude") === "codex") {
      console.error("A RECORDING USES YOUR CODEX PLAN OR API BUDGET. Keep prompts tiny.");
      const maxSteps = Number(arg(rest, "--max-steps", "30"));
      const { lines, task, root } = await recordCodexRaw({ prompt, level, maxSteps, followUp });
      const rawPath = join(root, `raw-${name}.jsonl`);
      writeFileSync(rawPath, lines.join("\n") + "\n");
      console.error(`raw capture (never commit it): ${rawPath}`);
      mkdirSync(CODEX_FIXTURE_DIR, { recursive: true });
      const trimmed = trimCodexRun(lines, { ...ctxFor(task), sensitive: codexSensitiveFromConfig() });
      writeFileSync(join(CODEX_FIXTURE_DIR, `${name}.jsonl`), trimmed.join("\n") + "\n");
      console.error(`fixture written: ${join(CODEX_FIXTURE_DIR, `${name}.jsonl`)} (${trimmed.length} lines)`);
      return;
    }
    console.error("This recording uses your Claude subscription or API budget.");
    const { lines, task, root } = await recordRaw({ prompt, level, maxTurns, followUp, allowEdits });
    const rawPath = join(root, `raw-${name}.jsonl`);
    writeFileSync(rawPath, lines.join("\n") + "\n");
    console.error(`raw capture (never commit it): ${rawPath}`);
    mkdirSync(FIXTURE_DIR, { recursive: true });
    const trimmed = trimRun(lines, ctxFor(task));
    writeFileSync(join(FIXTURE_DIR, `${name}.jsonl`), trimmed.join("\n") + "\n");
    console.error(`fixture written: ${join(FIXTURE_DIR, `${name}.jsonl`)} (${trimmed.length} lines)`);
    return;
  }
  throw new Error("usage: run-fixture.mjs trim|record …");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
