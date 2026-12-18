#!/usr/bin/env node
/**
 * Fixtures for the background-run reader: records a real Claude Code run in a
 * throwaway repository and trims it, or trims a raw capture.
 *
 *   node scripts/run-fixture.mjs trim <raw.jsonl> <out.jsonl>
 *   node scripts/run-fixture.mjs record <name> --prompt <text> [--level write|read]
 *        [--max-turns n] [--follow-up <text>] [--allow-edits]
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
import { claudeRunArgs, userMessageLine } from "../dev-runs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = resolve(here, "../src/workspace/runReaders/__fixtures__/claude");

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
    const init = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o?.type === "system" && o.subtype === "init");
    const cwd = init?.cwd ?? "/nonexistent";
    writeFileSync(outPath, trimRun(lines, ctxFor(cwd)).join("\n") + "\n");
    return;
  }
  if (mode === "record") {
    const name = rest[0];
    const prompt = arg(rest, "--prompt");
    if (!name || !prompt) throw new Error("usage: record <name> --prompt <text> [--level write|read] [--max-turns n] [--follow-up <text>] [--allow-edits]");
    const level = arg(rest, "--level", "write");
    const maxTurns = Number(arg(rest, "--max-turns", "10"));
    const followUp = arg(rest, "--follow-up", null);
    const allowEdits = rest.includes("--allow-edits");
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
