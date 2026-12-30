/**
 * v4 background runs — dev-server mirror of `commands/agent_runs.rs` and of
 * the pipe sessions of `commands/terminal.rs`, for `pnpm dev:web`.
 *
 * Pure part (parity-tested against the Rust probe, `tests/parity/runs.test.mjs`):
 * the Claude arguments, the stream-json user message, the validations and the
 * login kind. Process part: `spawnRun` gives a pipe child the `devPtyTrack`
 * interface (`onData` per line, `onExit`, `kill`), so the terminal routes
 * (list, attach, close) work on it unchanged. `spawnTurnRun` runs Codex and
 * Vibe (one process per turn); `spawnServeRun` runs OpenCode (one private
 * `opencode serve`, driven over loopback HTTP).
 *
 * The prompt and the follow-ups go on stdin only, never in argv.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { RESUME_ID, RUST_TRIM, RUST_WS, RustNumber, devCanonical, devDenyMessage, devParseJson, displayPath, jsonSummary, plainSummary } from "./dev-agent-hooks.mjs";

export const MAX_PROMPT_BYTES = 256 * 1024;
/** One stdout line is kept up to this; a longer one becomes a marker. */
export const RUN_LINE_CAP = 256 * 1024;
export const STDERR_LINE_CAP = 2048;
export const STDERR_MAX_LINES = 200;
/** The flags a run needs from `claude --help` (the capability floor). */
export const CLAUDE_RUN_FLAGS = ["--input-format", "--permission-mode", "--max-budget-usd", "--replay-user-messages", "--disallowedTools"];

export const OWN_WORKTREE_SENTENCE = "Background runs work in a task's own worktree, not in the main checkout.";

/** The flags a Codex run needs from `codex exec --help` and `codex exec resume --help`. */
export const CODEX_EXEC_FLAGS = ["--json", "--sandbox", "--config"];
export const CODEX_RESUME_FLAGS = ["--json", "--config"];

/** The flags a Vibe run needs from `vibe --help` (the capability floor). */
export const VIBE_RUN_FLAGS = ["--output", "--approval-policy", "--max-turns", "--max-price", "--output-dir", "--session-id", "--resume", "--disabled-tools"];

export function parseAgent(s) {
  if (s === "claude" || s === "codex" || s === "vibe" || s === "opencode") return s;
  throw new Error("This agent cannot run in the background yet.");
}

/** Why Codex runs are refused on this platform, or null (Windows: sandbox not verified). */
export function codexPlatformRefusal(platform) {
  return platform === "win32"
    ? "Codex runs are not available on Windows yet: its sandbox has not been verified there, so GitWand cannot promise that a run stays inside its worktree."
    : null;
}

/** Codex and OpenCode take no dollar limit; Claude and Vibe are `checkLimits`. */
export function checkAgentLimits(agent, maxTurns, budget) {
  if (agent === "codex" && budget !== null && budget !== undefined) throw new Error("Codex takes no dollar limit.");
  if (agent === "opencode" && budget !== null && budget !== undefined) throw new Error("OpenCode takes no dollar limit.");
  return checkLimits(maxTurns, budget);
}

export function parseLevel(s) {
  if (s === "read" || s === "write") return s;
  throw new Error("Unknown run level.");
}

/** `{ maxTurns, maxBudgetUsd }` or throws, with Rust's sentences. */
export function checkLimits(maxTurns, budget) {
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
    throw new Error("The turn limit must be between 1 and 200.");
  }
  if (budget !== null && budget !== undefined) {
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0.01 || budget > 100) {
      throw new Error("The dollar limit must be between 0.01 and 100.");
    }
  }
  return { maxTurns, maxBudgetUsd: budget ?? null };
}

/** Refuses what is not a Claude session id (`RESUME_ID`). */
export function checkResumeId(id) {
  if (typeof id === "string" && RESUME_ID.test(id)) return;
  throw new Error("That run cannot be continued: its session id is not valid.");
}

/** A session id as the agent names it: Vibe, a UUID; OpenCode, `ses_` and 1 to 64 letters or digits; Claude and Codex, `checkResumeId`. */
export function checkAgentSessionId(agent, id) {
  if (agent === "opencode") {
    if (typeof id === "string" && /^ses_[A-Za-z0-9]{1,64}$/.test(id)) return;
    throw new Error("That run cannot be continued: its session id is not valid.");
  }
  if (agent === "vibe") {
    if (typeof id === "string" && /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(id)) return;
    throw new Error("That run cannot be continued: its session id is not valid.");
  }
  checkResumeId(id);
}

/**
 * How many Esc end the turn of an agent that runs it in a server shared by its
 * terminals, before its terminal is closed: mirrors `terminal::escapes_to_end_turn`.
 */
export function escapesToEndTurn(kind) {
  return { codex: 1, opencode: 2 }[kind] ?? 0;
}

/** The arguments that continue an agent's conversation in a terminal: mirrors `terminal::resume_args`. */
export function terminalResumeArgs(agent, resume) {
  const byId = { claude: "--resume", opencode: "--session" }[agent];
  if (byId) {
    try {
      checkAgentSessionId(agent, resume);
    } catch {
      throw new Error("That conversation cannot be continued: its id is not valid.");
    }
    return [byId, resume];
  }
  if (agent === "codex" && resume === "last") return ["resume", "--last"];
  if (agent === "vibe" && resume === "last") return ["--continue"];
  throw new Error("GitWand cannot continue this agent's conversations.");
}

/** NULs stripped, non-blank, bounded. */
export function checkMessage(text) {
  const clean = String(text ?? "").replaceAll("\0", "");
  if (clean.trim() === "") throw new Error("The instruction is empty.");
  if (Buffer.byteLength(clean, "utf8") > MAX_PROMPT_BYTES) throw new Error("The instruction is too long.");
  return clean;
}

/** One stream-json user message, newline-terminated. */
export function userMessageLine(text) {
  const clean = String(text).replaceAll("\0", "");
  return JSON.stringify({ type: "user", message: { role: "user", content: clean } }) + "\n";
}

/** Every argument after the binary, in `claude_run_args`' order. */
export function claudeRunArgs({ level, maxTurns, maxBudgetUsd = null, resume = null, settings = [] }) {
  const a = ["-p", "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--replay-user-messages"];
  if (level === "write") a.push("--permission-mode", "acceptEdits");
  else a.push("--permission-mode", "default", "--disallowedTools", "Edit", "Write", "MultiEdit", "NotebookEdit");
  a.push("--max-turns", String(maxTurns));
  if (maxBudgetUsd !== null && maxBudgetUsd !== undefined) a.push("--max-budget-usd", maxBudgetUsd.toFixed(2));
  if (resume) a.push("--resume", resume);
  a.push(...settings);
  return a;
}

/** From `claude auth status --json`: only `authMethod` and `apiProvider` are read. */
export function authKind(json) {
  let v;
  try {
    v = JSON.parse(json);
  } catch {
    return "unknown";
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return "unknown";
  const method = typeof v.authMethod === "string" ? v.authMethod : null;
  const provider = typeof v.apiProvider === "string" ? v.apiProvider : null;
  if (method === "claude.ai" && provider === "firstParty") return "subscription";
  if (method !== null) return "apiKey";
  return "unknown";
}

/**
 * Every argument after the binary, in `codex_run_args`' order. The prompt is
 * the last argument `-`: stdin, never argv. `approval_policy="never"` is a
 * safety flag (nothing can be auto-approved out of the sandbox); `exec resume`
 * has no `--sandbox`, so a resumed turn sets `sandbox_mode`.
 */
export function codexRunArgs({ level, resume = null }) {
  const sandbox = level === "write" ? "workspace-write" : "read-only";
  const a = resume ? ["exec", "resume", "--json", "-c", 'approval_policy="never"', "-c", `sandbox_mode="${sandbox}"`] : ["exec", "--json", "--sandbox", sandbox, "-c", 'approval_policy="never"'];
  // Cancels the extra writable roots a user config may add.
  if (level === "write") a.push("-c", "sandbox_workspace_write.writable_roots=[]");
  if (resume) a.push(resume);
  a.push("-");
  return a;
}

/** From `codex login status` (stderr + stdout). Only the kind leaves: the text may hold a masked key. */
export function codexLoginKind(text) {
  if (text.includes("ChatGPT")) return "subscription";
  if (text.toLowerCase().includes("api key")) return "apiKey";
  return "unknown";
}

const ECHO_CAP = 64 * 1024;

/** `{"type":"gitwand/user","text":…}\n`, text capped at 64 KiB (on a character boundary) plus `…`. */
export function userEchoLine(text) {
  let clean = String(text).replaceAll("\0", "");
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.length > ECHO_CAP) {
    let cut = ECHO_CAP;
    while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
    clean = bytes.subarray(0, cut).toString("utf8") + "…";
  }
  return JSON.stringify({ type: "gitwand/user", text: clean }) + "\n";
}

const COUNTED_ITEMS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);
const WATCH_LINE_CAP = 64 * 1024;

/**
 * Watches one Codex turn's stdout, as `CodexWatch`: the thread id (the first
 * one, if it passes `checkResumeId`), and the step limit. `line(text)` gives
 * `null` or `{ marker }` (stop the turn, once).
 */
export function codexWatch(maxSteps, knownThread = null) {
  let thread = knownThread;
  let completed = 0;
  let stopped = false;
  return {
    line(text) {
      if (text.length > WATCH_LINE_CAP || !text.startsWith("{")) return null;
      let v;
      try {
        v = JSON.parse(text);
      } catch {
        return null;
      }
      if (v === null || typeof v !== "object") return null;
      const kind = typeof v.type === "string" ? v.type : "";
      if (kind === "thread.started") {
        if (thread === null && typeof v.thread_id === "string") {
          try {
            checkResumeId(v.thread_id);
            thread = v.thread_id;
          } catch {
            /* a flag-shaped id is ignored */
          }
        }
        return null;
      }
      if (kind !== "item.completed" && kind !== "item.started") return null;
      const itemKind = v.item && typeof v.item.type === "string" ? v.item.type : "";
      if (!COUNTED_ITEMS.has(itemKind)) return null;
      if (kind === "item.completed") {
        completed++;
        return null;
      }
      if (completed >= maxSteps && !stopped) {
        stopped = true;
        return { marker: JSON.stringify({ type: "gitwand/limit", limit: "steps", max: maxSteps }) + "\n" };
      }
      return null;
    },
    threadId: () => thread,
  };
}

/**
 * Every argument after the binary, in `vibe_run_args`' order. The prompt is
 * never in argv: it goes on stdin, so `-p` (which takes an optional text) is
 * last. The approval policy is explicit on every turn (never `--auto-approve`,
 * `--smart-approve` or `--trust`); the read level also removes the edit tools.
 * `session` is `{ new: uuid }` or `{ resume: uuid }`.
 */
export function vibeRunArgs({ level, maxTurns, maxBudgetUsd = null, session, outDir }) {
  const a = ["--output", "streaming", "--approval-policy", level === "write" ? "accept-edits" : "ask", "--max-turns", String(maxTurns)];
  if (maxBudgetUsd !== null && maxBudgetUsd !== undefined) a.push("--max-price", maxBudgetUsd.toFixed(2));
  a.push("--output-dir", outDir);
  if (session.new) a.push("--session-id", session.new);
  else a.push("--resume", session.resume);
  if (level === "read") a.push("--disabled-tools", "write_file", "--disabled-tools", "edit");
  a.push("-p");
  return a;
}

/**
 * How Vibe is logged in, from the text of `$VIBE_HOME/auth_mechanism.json`
 * (null when absent) and `VIBE_AUTH_MECHANISM`. Only `mechanism` is read; an
 * account sign-in (`oidc`) counts as a subscription.
 */
export function vibeAuthKind(fileText, envOverride = null) {
  if (envOverride === "api_key") return "apiKey";
  let mechanism = null;
  try {
    const v = JSON.parse(fileText ?? "");
    if (v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.mechanism === "string") mechanism = v.mechanism;
  } catch {
    /* no file, or not JSON */
  }
  if (mechanism === "oidc") return "subscription";
  if (mechanism === "api_key") return "apiKey";
  return "unknown";
}

/** `{"type":"gitwand/agent","login":…}\n`: the login kind, once per session. */
export function agentLoginLine(login) {
  return JSON.stringify({ type: "gitwand/agent", login }) + "\n";
}

const VIBE_ERROR_CAP = 500;

/**
 * A turn's `export.json` as the one `gitwand/vibe-end` line (no newline), or
 * `null` when it is not a JSON object with a text `outcome`. Only the named
 * fields leave: never `config`, `warnings`, `subagents` or paths.
 */
export function vibeEndLine(exportJson) {
  let v;
  try {
    v = JSON.parse(exportJson);
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v) || typeof v.outcome !== "string") return null;
  const text = (x) => (typeof x === "string" ? x : null);
  const num = (x) => (typeof x === "number" ? x : null);
  const message = v.error !== null && typeof v.error === "object" ? v.error.message : undefined;
  const u = v.usage !== null && typeof v.usage === "object" && !Array.isArray(v.usage) ? v.usage : null;
  return JSON.stringify({
    type: "gitwand/vibe-end",
    outcome: v.outcome,
    stopReason: text(v.stop_reason),
    error: typeof message === "string" ? Array.from(message).slice(0, VIBE_ERROR_CAP).join("") : null,
    sessionId: text(v.session_id),
    usage: u ? { input: num(u.input_tokens), output: num(u.output_tokens), cachedInput: num(u.cached_input_tokens) } : null,
    costUsd: num(v.cost_usd),
    steps: num(v.steps),
  });
}

const VIBE_EXPORT_CAP = 1024 * 1024;

/** `export.json` of a turn's directory: a regular file of at most 1 MiB holding UTF-8, else null. */
function readVibeExport(outDir) {
  const path = join(outDir, "export.json");
  let fd = null;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, "r");
    const { size } = fstatSync(fd);
    if (size > VIBE_EXPORT_CAP) return null;
    const buf = Buffer.alloc(size);
    let n = 0;
    while (n < size) {
      const r = readSync(fd, buf, n, size - n, n);
      if (r === 0) break;
      n += r;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Watches one Vibe turn, as `VibeWatch`: the session's id (GitWand named it;
 * it is confirmed when a line carries it), and, once the process is gone, the
 * end line built from `export.json` in the turn's private directory, which it
 * removes. `line(text)` never stops a turn.
 */
export function vibeWatch(expected, outDir) {
  let seen = false;
  return {
    line(text) {
      if (seen || !text.startsWith("{") || Buffer.byteLength(text, "utf8") > WATCH_LINE_CAP) return null;
      try {
        const v = JSON.parse(text);
        if (v !== null && typeof v === "object" && v.sessionId === expected) seen = true;
      } catch {
        /* not JSON */
      }
      return null;
    },
    threadId: () => (seen ? expected : null),
    finish() {
      const exported = readVibeExport(outDir);
      rmSync(outDir, { recursive: true, force: true });
      const line = exported === null ? null : vibeEndLine(exported);
      return line === null ? [] : [line];
    },
  };
}

/**
 * Splits a byte stream into lines, each capped: `onLine(kept, total)` gets
 * the first `cap` bytes of the line (without its `\n`) and its full length;
 * the rest of an over-cap line is dropped. A last line with no newline is
 * flushed by `end()`.
 */
export function lineSplitter(cap, onLine) {
  let kept = [];
  let keptLen = 0;
  let total = 0;
  let any = false;
  const emit = () => {
    onLine(Buffer.concat(kept).toString("utf8"), total);
    kept = [];
    keptLen = 0;
    total = 0;
    any = false;
  };
  return {
    push(buf) {
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        const end = nl === -1 ? buf.length : nl;
        if (end > start) {
          any = true;
          total += end - start;
          const room = cap - keptLen;
          if (room > 0) {
            const piece = buf.subarray(start, start + Math.min(room, end - start));
            kept.push(piece);
            keptLen += piece.length;
          }
        }
        if (nl === -1) {
          if (end > start) any = true;
          break;
        }
        any = true;
        emit();
        start = nl + 1;
      }
    },
    end() {
      if (any) emit();
    },
  };
}

export function truncatedMarker(bytes) {
  return `{"type":"gitwand/truncated","bytes":${bytes}}\n`;
}

/**
 * The descendants of `root` through the parent chain, read before any signal
 * while the chain is whole: an agent may start its commands in sessions of
 * their own (Codex does, with `setsid`), which a group signal misses. As
 * Rust's `descendants_of`. Never pid ≤ 1 or this process.
 */
export function descendantsOf(root) {
  let out;
  try {
    out = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const children = new Map();
  for (const line of out.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !Number.isFinite(ppid)) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = [];
  const queue = [root];
  const seen = new Set(queue);
  while (queue.length) {
    for (const c of children.get(queue.shift()) ?? []) {
      if (seen.has(c)) continue;
      seen.add(c);
      queue.push(c);
      if (c > 1 && c !== process.pid) found.push(c);
    }
  }
  return found;
}

/** SIGHUP to `pid`'s group and its descendants, SIGKILL to what is left after 500 ms. */
function hangUpTree(pid) {
  const pids = descendantsOf(pid);
  const signal = (sig) => {
    try {
      process.kill(-pid, sig);
    } catch {
      /* gone */
    }
    for (const p of pids) {
      try {
        process.kill(p, sig);
      } catch {
        /* gone */
      }
    }
  };
  signal("SIGHUP");
  const t = setTimeout(() => signal("SIGKILL"), 500);
  t.unref?.();
}

/**
 * Spawns a run: own process group, three pipes. Returns an adapter with the
 * `devPtyTrack` interface plus `run: true`, `pid` and `send(line)`.
 * `kill()` is SIGHUP to the group and its descendants, then SIGKILL after
 * 500 ms; an exit after a
 * kill reports no code, like Rust's stop.
 */
export function spawnRun({ program, args, cwd, env, firstStdin }) {
  const child = spawn(program, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const dataCbs = [];
  const exitCbs = [];
  let killed = false;
  let exited = false;
  const emit = (chunk) => dataCbs.forEach((cb) => cb(chunk));

  child.stdin.on("error", () => {});
  if (firstStdin) child.stdin.write(firstStdin);

  const out = lineSplitter(RUN_LINE_CAP, (text, n) => emit(n > RUN_LINE_CAP ? truncatedMarker(n) : text + "\n"));
  child.stdout.on("data", (b) => out.push(b));
  child.stdout.on("end", () => out.end());

  let errLines = 0;
  const err = lineSplitter(STDERR_LINE_CAP, (text) => {
    errLines++;
    // An over-cap stderr line keeps its first bytes.
    if (errLines <= STDERR_MAX_LINES) emit(JSON.stringify({ type: "gitwand/stderr", line: text }) + "\n");
    else if (errLines === STDERR_MAX_LINES + 1) emit('{"type":"gitwand/stderr-cut"}\n');
  });
  child.stderr.on("data", (b) => err.push(b));
  child.stderr.on("end", () => err.end());

  child.on("error", (e) => {
    emit(JSON.stringify({ type: "gitwand/stderr", line: String(e.message) }) + "\n");
    if (!exited) {
      exited = true;
      exitCbs.forEach((cb) => cb({ exitCode: null }));
    }
  });
  // `close` comes after the three pipes ended: the last lines are out.
  child.on("close", (code) => {
    if (exited) return;
    exited = true;
    exitCbs.forEach((cb) => cb({ exitCode: killed ? null : code }));
  });

  return {
    run: true,
    pid: child.pid,
    onData: (cb) => dataCbs.push(cb),
    onExit: (cb) => exitCbs.push(cb),
    kill() {
      if (exited || killed) return;
      killed = true;
      hangUpTree(child.pid);
    },
    send(line) {
      if (exited || child.stdin.destroyed) throw new Error("the run has ended");
      child.stdin.write(line);
    },
  };
}

/**
 * A Codex run: one process per turn inside one session (as Rust's per-turn
 * pipe sessions). Same adapter interface as `spawnRun`, plus `turns: true`
 * and `sendTurn(text)`.
 *
 * `watchFor(thread)` gives each turn's watcher (`line`, `threadId`, and an
 * optional `finish(code)` whose lines go before the turn's end); `echo(text)`
 * is the user line a turn starts with, or null; `preamble` is a line emitted
 * once, first.
 *
 * A turn's end with a thread id keeps the session: a `gitwand/turn-exit`
 * marker, then idle. The session ends on `kill()`, or on a turn that exited
 * before naming its thread. `onExit` fires once.
 */
/**
 * `env` is the first turn's environment; `nextEnv()`, when given, builds each
 * follow-up turn's (the push block read again, as Rust's `launch_turn` does on
 * every spawn). A throw from it refuses that follow-up, and the run stays at
 * its turn.
 */
export function spawnTurnRun({ program, firstArgs, nextArgs, cwd, env, nextEnv = null, prompt, knownThread = null, watchFor, echo, preamble = null }) {
  const dataCbs = [];
  const exitCbs = [];
  const pending = [];
  let thread = knownThread;
  let phase = "running"; // running | idle
  let child = null;
  let killed = false;
  let ended = false;
  let turnWatch = null;

  // Lines emitted before the tracker registers (the instruction) wait for it.
  const emit = (chunk) => {
    if (dataCbs.length === 0) pending.push(chunk);
    else dataCbs.forEach((cb) => cb(chunk));
  };
  const endSession = (code) => {
    if (ended) return;
    ended = true;
    exitCbs.forEach((cb) => cb({ exitCode: killed ? null : code }));
  };
  /** SIGHUP to the turn's group and its descendants, then SIGKILL after 500 ms. */
  const killTurn = (c) => hangUpTree(c.pid);

  function startTurn(args, text, turnEnv) {
    phase = "running";
    const c = spawn(program, args, { cwd, env: turnEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child = c;
    turnWatch = watchFor(thread);
    const watch = turnWatch;
    c.stdin.on("error", () => {});
    // The whole prompt, then EOF.
    c.stdin.end(text);

    // Once the limit marker is out, the turn is over: what the killed process still prints (the
    // end of the step it was in) is read and dropped, or it would read as work after the end.
    let stopped = false;
    const out = lineSplitter(RUN_LINE_CAP, (line, n) => {
      if (stopped) return;
      const data = n > RUN_LINE_CAP ? truncatedMarker(n) : line + "\n";
      const action = watch.line(data.replace(/\n$/, ""));
      emit(data);
      if (thread === null && watch.threadId() !== null) thread = watch.threadId();
      if (action) {
        stopped = true;
        emit(action.marker);
        killTurn(c);
      }
    });
    c.stdout.on("data", (b) => out.push(b));
    c.stdout.on("end", () => out.end());

    let errLines = 0;
    const err = lineSplitter(STDERR_LINE_CAP, (line) => {
      errLines++;
      if (errLines <= STDERR_MAX_LINES) emit(JSON.stringify({ type: "gitwand/stderr", line }) + "\n");
      else if (errLines === STDERR_MAX_LINES + 1) emit('{"type":"gitwand/stderr-cut"}\n');
    });
    c.stderr.on("data", (b) => err.push(b));
    c.stderr.on("end", () => err.end());

    let closed = false;
    const closeTurn = (code) => {
      if (closed) return;
      closed = true;
      if (child === c) child = null;
      // A stopped session has no closing lines; any other turn's come first.
      if (!killed) for (const l of watch.finish?.(code ?? null) ?? []) emit(l + "\n");
      if (killed || thread === null) return endSession(code);
      emit(JSON.stringify({ type: "gitwand/turn-exit", code: code ?? null }) + "\n");
      phase = "idle";
    };
    c.on("error", (e) => {
      emit(JSON.stringify({ type: "gitwand/stderr", line: String(e.message) }) + "\n");
      closeTurn(null);
      endSession(null);
    });
    // `close` comes after the three pipes ended: the last lines are out.
    c.on("close", (code) => closeTurn(code));
  }

  if (preamble) emit(preamble);
  const first = echo(prompt);
  if (first) emit(first);
  startTurn(firstArgs, prompt, env);

  return {
    run: true,
    turns: true,
    get pid() {
      return child ? child.pid : null;
    },
    onData(cb) {
      dataCbs.push(cb);
      if (dataCbs.length === 1) for (const p of pending.splice(0)) cb(p);
    },
    onExit: (cb) => exitCbs.push(cb),
    kill() {
      if (ended || killed) return;
      killed = true;
      if (child) killTurn(child);
      else endSession(null);
    },
    /** The next turn: `exec resume` on the thread. Waits up to 3 s for the turn to end. */
    async sendTurn(text) {
      const deadline = Date.now() + 3000;
      while (phase !== "idle" && !ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      if (ended) throw new Error("the run has ended");
      if (phase !== "idle") throw new Error("The run is still working on its turn.");
      if (thread === null) throw new Error("This run cannot take a follow-up: Codex gave no thread id.");
      // Before the turn is taken: a refusal leaves the run idle, at its turn.
      const turnEnv = nextEnv ? nextEnv() : env;
      phase = "running";
      const line = echo(text);
      if (line) emit(line);
      startTurn(nextArgs(thread), text, turnEnv);
    },
  };
}

// ── OpenCode runs (mirror of commands/opencode_run.rs) ──────────────────────
//
// One private `opencode serve` per run on 127.0.0.1, a random password in its
// environment only, driven over HTTP: the event stream, the session, the
// prompts, the permission requests (on GitWand's card) and the interrupts.

/** Flags `opencode serve --help` must list for a run to start. */
export const OPENCODE_SERVE_FLAGS = ["--hostname", "--port"];

const NOBODY_ANSWERED = "Nobody answered in GitWand.";
export const OPENCODE_PLUGIN_REFUSAL =
  "OpenCode cannot run in the background in this worktree: it has a `.opencode/plugin`, `.opencode/plugins`, `.opencode/tool` or `.opencode/tools` folder, and a repository's plugins and custom tools run code on your machine.";
export const BAD_REQUEST_ID = "GitWand could not answer this permission request: OpenCode sent an id it does not accept.";
export const SESSION_GONE = "OpenCode no longer has this session.";
export const EVENTS_LOST = "OpenCode's event stream ended before the run could start.";
export const DRIVER_FAILED = "GitWand's OpenCode driver failed unexpectedly.";
export const RULES_NOT_SET = "OpenCode did not accept this run's permission level for the session, so the session was not continued.";
export const LIMIT_NOT_STOPPED = "OpenCode did not stop the turn at the step limit, so GitWand ended the run.";
export const STATUS_LOST = "GitWand lost track of OpenCode's turn when its event stream reconnected, so the run was ended.";
export const FOREIGN_SESSION = "GitWand refused this request: it came from another OpenCode session (a subagent), and a background run only answers its own session.";
export const FOREIGN_UNANSWERED = "OpenCode sent a permission request from another session that GitWand cannot answer, so the run was ended.";
/** What `resync` writes when OpenCode lists the session as idle: the reader ends the turn on it. */
export const IDLE_LINE = '{"type":"gitwand/idle"}\n';

const rustTrim = (s) => s.replace(RUST_TRIM, "");
const RUST_SPLIT_WS = new RegExp(`[${RUST_WS}]+`);
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof RustNumber);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Loopback only, a free port chosen by OpenCode. */
export function opencodeServeArgs() {
  return ["serve", "--hostname", "127.0.0.1", "--port", "0"];
}

/** `opencode --version` text (`opencode v2.4.4`, `1.17.11`) -> its major version, or null. */
export function parseOpencodeMajor(text) {
  const words = String(text).split(RUST_SPLIT_WS).filter(Boolean);
  if (words.length === 0) return null;
  let word = words.at(-1);
  if (word.startsWith("v")) word = word.slice(1);
  const major = word.split(".")[0];
  if (!/^[0-9]+$/.test(major)) return null;
  const n = Number(major);
  return n <= 0xffffffff ? n : null;
}

/** `server listening on http://127.0.0.1:50149` -> 50149, or null. Any other host is refused. */
export function parseListening(line) {
  const t = rustTrim(String(line));
  const prefix = "server listening on http://127.0.0.1:";
  if (!t.startsWith(prefix)) return null;
  const rest = t.slice(prefix.length);
  if (!/^[0-9]+$/.test(rest)) return null;
  const n = Number(rest);
  return n <= 65535 ? n : null;
}

/** `opencode_floor`'s flag test: the flag, not inside a longer option name. */
export function helpHasFlag(help, flag) {
  const isName = (c) => c !== undefined && /[A-Za-z0-9_-]/.test(c);
  for (let i = help.indexOf(flag); i !== -1; i = help.indexOf(flag, i + 1)) {
    if (!isName(help[i - 1]) && !isName(help[i + flag.length])) return true;
  }
  return false;
}

/**
 * Decision O3: the level as a session ruleset. Never an `allow` for a command, the outside of the
 * worktree or the web. Subagents (`subagent`, OpenCode 2.x's action) are denied at both levels: a
 * child session does not inherit these rules.
 */
export function opencodeRules(level) {
  const rule = (action, effect) => ({ action, resource: "*", effect });
  return [rule("edit", level === "write" ? "allow" : "deny"), rule("external_directory", "ask"), rule("shell", "ask"), rule("bash", "ask"), rule("webfetch", "ask"), rule("subagent", "deny")];
}

/** The body of `POST /api/session`. */
export function createSessionBody(cwd, title, level) {
  return { title, location: { directory: cwd }, permissions: opencodeRules(level) };
}

/** The body of `PATCH /api/session/<id>` on a resumed session: the requested level's rules. */
export function updateSessionBody(level) {
  return { permissions: opencodeRules(level) };
}

/**
 * A parsed JSON value written back as serde_json (`preserve_order`) writes it:
 * the keys in their order, every number as serde_json printed it. Known gaps:
 * JS puts integer-like keys first in an object, serde_json keeps them where
 * they were; serde_json refuses a document nested deeper than 128 levels
 * (Rust drops the event), JS reads it.
 */
function rustJson(v) {
  if (v === null || v === undefined) return "null";
  if (v instanceof RustNumber) return v.text;
  if (typeof v === "number") return devCanonical(v);
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(rustJson).join(",")}]`;
  return `{${Object.keys(v)
    .map((k) => `${JSON.stringify(k)}:${rustJson(v[k])}`)
    .join(",")}}`;
}

const KEPT = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.step.ended",
  "session.step.failed",
  "session.usage.updated",
  "session.retry.scheduled",
]);

/** `session.usage.updated`, the one event a dropped turn still delivers. */
function isUsage(data) {
  try {
    const v = devParseJson(data);
    return isPlain(v) && v.type === "session.usage.updated";
  } catch {
    return false;
  }
}

/** `session.execution.succeeded|failed|interrupted`: the turn is over. */
export function isExecutionEnd(type) {
  return type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted";
}

/** serde_json's recursion limit (128): the 128th level of arrays and objects is refused, so 127 is the most it reads. */
const SERDE_DEPTH_LIMIT = 128;

/** Whether `v` nests arrays and objects deeper than serde_json reads. */
function tooDeep(v) {
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== "object" || x instanceof RustNumber) continue;
    if (d >= SERDE_DEPTH_LIMIT) return true;
    for (const c of Array.isArray(x) ? x : Object.values(x)) stack.push([c, d + 1]);
  }
  return false;
}

/** The tool call a request comes from, as the run view names its steps: `<messageID>:<id>`, or the `id` alone. */
function sourceToolId(body) {
  const src = body.source;
  if (!isPlain(src) || src.type !== "tool" || typeof src.id !== "string") return null;
  return typeof src.messageID === "string" ? `${src.messageID}:${src.id}` : src.id;
}

/** The `data` of a `permission.asked` (`{ id, action, resources, metadata, toolId }`), or null without an id or action. */
function parseAsk(body) {
  if (typeof body.id !== "string" || typeof body.action !== "string") return null;
  const resources = Array.isArray(body.resources) ? body.resources.filter((r) => typeof r === "string") : [];
  return { id: body.id, action: body.action, resources, metadata: hasOwn(body, "metadata") ? body.metadata : {}, toolId: sourceToolId(body) };
}

/**
 * One SSE `data` payload, as `classify_event`: `{ kind: "deliver", line, end }`,
 * `{ kind: "ask", id, action, resources, metadata, toolId }`,
 * `{ kind: "foreignAsk", session, id, action, resources, metadata, toolId }`,
 * `{ kind: "replied", requestId }`, `{ kind: "stepStarted" }` or
 * `{ kind: "drop" }`. Events of other sessions, unknown types, deltas,
 * anything not JSON and an event without the run's `sessionID` are dropped,
 * except a permission request of another session (the server is private to
 * the run): a `foreignAsk`, answered `reject`.
 * Numbers stay serde_json's (`RustNumber`) in `metadata`.
 */
export function classifyEvent(data, session) {
  let v;
  try {
    v = devParseJson(data);
  } catch {
    return { kind: "drop" };
  }
  if (tooDeep(v)) return { kind: "drop" };
  if (!isPlain(v) || typeof v.type !== "string") return { kind: "drop" };
  const type = v.type;
  const body = hasOwn(v, "data") ? v.data : null;
  if (!isPlain(body)) return { kind: "drop" };
  if (body.sessionID !== session) {
    const ask = type === "permission.asked" && typeof body.sessionID === "string" ? parseAsk(body) : null;
    return ask ? { kind: "foreignAsk", session: body.sessionID, ...ask } : { kind: "drop" };
  }
  switch (type) {
    case "permission.asked": {
      const ask = parseAsk(body);
      return ask ? { kind: "ask", ...ask } : { kind: "drop" };
    }
    case "permission.replied":
      return typeof body.requestID === "string" ? { kind: "replied", requestId: body.requestID } : { kind: "drop" };
    case "session.step.started":
      return { kind: "stepStarted" };
    default: {
      if (!KEPT.has(type)) return { kind: "drop" };
      const raw = `{"type":${JSON.stringify(type)},"data":${rustJson(body)}}`;
      const bytes = Buffer.byteLength(raw, "utf8");
      return { kind: "deliver", line: bytes > RUN_LINE_CAP ? truncatedMarker(bytes) : raw + "\n", end: isExecutionEnd(type) };
    }
  }
}

/** The card's summary: paths for `edit` / `external_directory`, the command for `shell` / `bash`, canonical JSON otherwise. */
export function opencodePermissionSummary(ask, cwd) {
  switch (ask.action) {
    case "edit":
    case "external_directory":
      return plainSummary(ask.resources.map((r) => displayPath(r, cwd)).join("\n"), null);
    case "shell":
    case "bash": {
      const cmd = isPlain(ask.metadata) && typeof ask.metadata.command === "string" ? ask.metadata.command : null;
      return plainSummary(cmd ?? ask.resources.join("\n"), null);
    }
    default:
      return jsonSummary(devCanonical({ resources: ask.resources, metadata: ask.metadata }), null);
  }
}

/** `{"decision":"once"}` or a `reject` with a message. Never `always`. `decision`: "allow" | "deny" | null (nobody answered). */
export function replyBody(decision, reason) {
  if (decision === "allow") return { decision: "once" };
  if (decision === "deny") return { decision: "reject", message: devDenyMessage(reason) };
  return { decision: "reject", message: NOBODY_ANSWERED };
}

export function deniedLine(ask, reason) {
  return JSON.stringify({ type: "gitwand/denied", toolId: ask.toolId ?? null, tool: ask.action, reason }) + "\n";
}

export function sessionLine(id) {
  return JSON.stringify({ type: "gitwand/session", sessionId: id }) + "\n";
}

/** `code`: `serverStart`, `sessionGone` or `prompt`. */
export function errorLine(code, text) {
  return JSON.stringify({ type: "gitwand/error", code, text }) + "\n";
}

/** The step limit of one turn (Decision O6). */
export class StepLimit {
  constructor(max) {
    this.max = max;
    this.started = 0;
    this.stopped = false;
  }

  /** The marker (no newline) once, when the step past `max` starts; else null. */
  stepStarted() {
    this.started++;
    if (this.started > this.max && !this.stopped) {
      this.stopped = true;
      return JSON.stringify({ type: "gitwand/limit", limit: "turns", max: this.max });
    }
    return null;
  }
}

/** `Basic base64("opencode:" + password)`. */
export function basicAuth(password) {
  return "Basic " + Buffer.from(`opencode:${password}`, "utf8").toString("base64");
}

/** 32 random bytes, hex. Held by the driver, never logged. */
export function newPassword() {
  return randomBytes(32).toString("hex");
}

/**
 * What a run changes in the environment it inherits (O10, as ruled on
 * 2026-12-20): OpenCode's other password variable removed, the run's password
 * set, the worktree's project configuration off. The Anthropic keys are kept:
 * for OpenCode they are an ordinary provider credential.
 * `[name, { remove } | { password } | { set }]`.
 */
export function opencodeRunEnv() {
  return [
    ["OPENCODE_SERVER_PASSWORD", { remove: true }],
    ["OPENCODE_PASSWORD", { password: true }],
    ["OPENCODE_DISABLE_PROJECT_CONFIG", { set: "1" }],
  ];
}

/** `base` with `opencodeRunEnv` applied (a new object). */
export function applyOpencodeEnv(base, password) {
  const env = { ...base };
  for (const [name, op] of opencodeRunEnv()) {
    if (op.remove) delete env[name];
    else if (op.password) env[name] = password;
    else env[name] = op.set;
  }
  return env;
}

/** `opencodeRunEnv` as the parity probe answers it: a removal as null, the password as `"<password>"`. */
export function envParity() {
  return { env: opencodeRunEnv().map(([name, op]) => ({ name, value: op.remove ? null : op.password ? "<password>" : op.set })) };
}

/** A worktree that ships OpenCode plugins or custom tools is refused: any entry by those names counts, a file or a link included. */
export function opencodePluginRefusal(cwd) {
  for (const name of ["plugin", "plugins", "tool", "tools"]) {
    try {
      lstatSync(join(cwd, ".opencode", name));
      return OPENCODE_PLUGIN_REFUSAL;
    } catch {
      /* absent */
    }
  }
  return null;
}

const TITLE_CAP = 60;
const MESSAGE_CAP = 500;

/** `GitWand: <the instruction's first non-blank line>`, 60 characters at most. */
export function opencodeTitle(prompt) {
  const first = String(prompt).split("\n").map(rustTrim).find((l) => l !== "") ?? "";
  const chars = Array.from(first);
  return `GitWand: ${chars.slice(0, TITLE_CAP).join("")}${chars.length > TITLE_CAP ? "…" : ""}`;
}

/** OpenCode's error text in an answer body (`message`, `data.message` or `error.message`), capped, or null. */
export function serverMessage(body) {
  let v;
  try {
    v = devParseJson(body);
  } catch {
    return null;
  }
  const get = (o, k) => (isPlain(o) && hasOwn(o, k) ? o[k] : undefined);
  const found = [get(v, "message"), get(get(v, "data"), "message"), get(get(v, "error"), "message")].find((x) => typeof x === "string");
  if (found === undefined) return null;
  const t = rustTrim(found);
  return t === "" ? null : Array.from(t).slice(0, MESSAGE_CAP).join("");
}

/** `per_` and 1 to 64 letters or digits: the only request ids put in a path. */
export function isPermissionId(id) {
  return typeof id === "string" && /^per_[A-Za-z0-9]{1,64}$/.test(id);
}

// ── The loopback client (mirror of opencode_http.rs) ───────────────────────

const BODY_CAP = 4 * 1024 * 1024;
const EVENT_CAP = 1024 * 1024;

function checkLocalPath(method, path) {
  if (!/^[A-Z]+$/.test(method)) throw new Error("refused: not an HTTP method");
  if (!path.startsWith("/api/") || path.includes("..") || path.toLowerCase().includes("%2e") || /[^\x21-\x7e]/.test(path)) {
    throw new Error("refused: not a local API path");
  }
}

function openRequest(client, method, path, body, accept, timeoutMs) {
  checkLocalPath(method, path);
  const payload = body === null || body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  const headers = { Authorization: client.auth, Accept: accept, Connection: "close" };
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(payload.length);
  } else if (method !== "GET") headers["Content-Length"] = "0";
  const req = httpRequest({ host: "127.0.0.1", port: client.port, method, path, headers, agent: false });
  req.setTimeout(timeoutMs, () => req.destroy(new Error("the local OpenCode server did not answer in time")));
  req.end(payload ?? undefined);
  return req;
}

/** One request: `{ status, text }`; rejects with a message that never holds the password or the request. */
export function loopbackRequest(client, method, path, body = null, timeoutMs = client.requestTimeoutMs) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = openRequest(client, method, path, body, "application/json", timeoutMs);
    } catch (e) {
      return reject(e);
    }
    req.on("error", (e) => reject(new Error(`cannot reach the local OpenCode server: ${e.message}`)));
    req.on("response", (res) => {
      const length = Number(res.headers["content-length"]);
      if (Number.isFinite(length) && length > BODY_CAP) {
        res.destroy();
        return reject(new Error("the response is larger than 4 MiB"));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > BODY_CAP) {
          res.destroy();
          reject(new Error("the response is larger than 4 MiB"));
        } else chunks.push(c);
      });
      res.on("aborted", () => reject(new Error("the response was cut short")));
      res.on("error", () => reject(new Error("the response was cut short")));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
  });
}

/**
 * The event stream: `onOpen()` once the server accepted it (HTTP 200), then
 * `onData(data)` per event (`false` ends the stream). Returns
 * `{ done, abort }`; `done` resolves when the stream is over, whatever the
 * reason (a clean end, an idle timeout, a refusal).
 */
export function loopbackSse(client, path, { onOpen, onData }) {
  let req = null;
  const done = new Promise((resolve) => {
    try {
      req = openRequest(client, "GET", path, null, "text/event-stream", client.sseIdleMs);
    } catch {
      return resolve();
    }
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.on("response", (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return resolve();
      }
      onOpen();
      let data = "";
      let hasData = false;
      let skipped = false;
      let stopped = false;
      const split = lineSplitter(EVENT_CAP, (text, total) => {
        if (stopped) return;
        if (total > EVENT_CAP) skipped = true;
        const line = text.replace(/[\r\n]+$/, "");
        if (line === "") {
          if (hasData && !skipped && onData(data) === false) {
            stopped = true;
            req.destroy();
            return;
          }
          data = "";
          hasData = false;
          skipped = false;
          return;
        }
        if (line[0] === ":" || skipped) return;
        const i = line.indexOf(":");
        const field = i === -1 ? line : line.slice(0, i);
        let value = i === -1 ? "" : line.slice(i + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") {
          if (hasData) data += "\n";
          data += value;
          hasData = true;
          if (Buffer.byteLength(data, "utf8") > EVENT_CAP) {
            skipped = true;
            data = "";
          }
        }
      });
      res.on("data", (b) => split.push(b));
      res.on("end", () => resolve());
      res.on("error", () => resolve());
      res.on("aborted", () => resolve());
    });
  });
  return { done, abort: () => req?.destroy() };
}

// ── The driver ──────────────────────────────────────────────────────────────

const STOP_INTERRUPT_TIMEOUT_MS = 1000;
/** As Rust's `LIMIT_END_WAIT`: how long a turn stopped at its limit has to end once its interrupt was accepted. */
const LIMIT_END_WAIT_MS = 5000;
const RECONNECT_DELAY_MS = 500;
const EARLY_EVENTS_CAP = 256;
const UNMATCHED_CAP = 256;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * An OpenCode run (Decision O1): `opencode serve` in its own process group,
 * driven over loopback HTTP. Its stdout is never shown (the driver writes the
 * stream); stderr lines are, as `gitwand/stderr`. Returns the `devPtyTrack`
 * adapter plus `run: true`, `serve: true`, `pid` and `send(text)` (a
 * follow-up). `kill()` (Stop) asks OpenCode to interrupt the turn (1 s, best
 * effort), releases the run's cards, then hangs up the group.
 *
 * `hub`: the dev permission hub (`hold(…, "verdict")`), or null: every request
 * is refused. `id`: the session id the cards name. `testHooks.beforeEvent(data)`
 * (tests only) runs before each event is handled, so a test can make the
 * driver fail.
 */
export function spawnServeRun({ id, program, cwd, env, prompt, level, maxTurns, resume = null, hub = null, listenTimeoutMs = 20_000, requestTimeoutMs = 5_000, sseIdleMs = 120_000, followUpWaitMs = 3_000, limitEndWaitMs = LIMIT_END_WAIT_MS, testHooks = null }) {
  const password = newPassword();
  const child = spawn(program, opencodeServeArgs(), { cwd, env: applyOpencodeEnv(env, password), detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const dataCbs = [];
  const exitCbs = [];
  const pending = [];
  let exited = false;
  let killed = false;
  // `closed`: stopped or ended (no reconnect, no new card). `stopped`: Stop from GitWand (no error reported after it).
  let closed = false;
  let stopped = false;
  let eventsEnded = false;
  let busy = true;
  let dropping = false;
  let turn = 0; // prompts sent: tells a turn's limit watch from the next turn's
  let epoch = 0; // moves whenever a turn is taken or let go: a status read acts only if it did not move
  let prompting = false; // a prompt is out and not answered yet: a status read's "idle" may predate it
  let limit = new StepLimit(maxTurns);
  let session = null;
  let client = null;
  let stopClient = null;
  let stream = null;
  const early = [];
  const held = new Map(); // OpenCode request id -> hub request id
  const answered = new Set();
  const unmatched = new Set();

  const emit = (chunk) => {
    if (exited) return;
    if (dataCbs.length === 0) pending.push(chunk);
    else dataCbs.forEach((cb) => cb(chunk));
  };

  child.stdin.on("error", () => {});
  // The port, from the first listening line; null when the server went first.
  let portSettle;
  const port = new Promise((r) => (portSettle = r));
  const out = lineSplitter(RUN_LINE_CAP, (text) => {
    const p = parseListening(text);
    if (p !== null) portSettle(p);
  });
  child.stdout.on("data", (b) => out.push(b));
  child.stdout.on("end", () => {
    out.end();
    portSettle(null);
  });
  let errLines = 0;
  const err = lineSplitter(STDERR_LINE_CAP, (text) => {
    errLines++;
    if (errLines <= STDERR_MAX_LINES) emit(JSON.stringify({ type: "gitwand/stderr", line: text }) + "\n");
    else if (errLines === STDERR_MAX_LINES + 1) emit('{"type":"gitwand/stderr-cut"}\n');
  });
  child.stderr.on("data", (b) => err.push(b));
  child.stderr.on("end", () => err.end());
  const exit = (code) => {
    if (exited) return;
    portSettle(null);
    // After the driver's last lines (written in the same turn of the loop).
    setImmediate(() => {
      if (exited) return;
      exited = true;
      exitCbs.forEach((cb) => cb({ exitCode: killed ? null : code }));
    });
  };
  child.on("error", (e) => {
    emit(JSON.stringify({ type: "gitwand/stderr", line: String(e.message) }) + "\n");
    exit(null);
  });
  child.on("close", (code) => exit(code));

  const hangUp = () => {
    if (killed || exited) return;
    killed = true;
    if (child.pid) hangUpTree(child.pid);
  };

  /** The driver is done: its cards go, the stream closes and the server stops (its one exit follows). */
  const end = () => {
    closed = true;
    hub?.sessionExited(id);
    stream?.abort();
    // After a Stop, `kill` hangs up once its interrupt is out.
    if (!stopped) hangUp();
  };
  /** An error line, then the end. After a Stop from GitWand there is nothing to report. */
  const fail = (code, text) => {
    if (!stopped) emit(errorLine(code, text));
    end();
  };
  /** As Rust's `guarded`: a driver failure ends the run with a reason, never an uncaught exception. */
  const driverFailed = () => {
    if (!stopped && !closed) emit(errorLine("serverStart", DRIVER_FAILED));
    end();
  };

  const interrupt = (c) => {
    if (!c || !session) return Promise.resolve();
    return loopbackRequest(c, "POST", `/api/session/${session}/interrupt`).catch(() => {});
  };

  /** One turn; after a Stop from GitWand nothing is sent or reported. */
  async function sendPrompt(text) {
    dropping = false;
    turn++;
    epoch++;
    limit = new StepLimit(maxTurns);
    if (!client || !session || closed) {
      release();
      return;
    }
    emit(userEchoLine(text));
    prompting = true;
    let refusal;
    try {
      const r = await loopbackRequest(client, "POST", `/api/session/${session}/prompt`, { text });
      // OpenCode has the prompt now: a status read sent before this answer may not show it.
      epoch++;
      prompting = false;
      if (r.status >= 200 && r.status <= 299) return;
      refusal = serverMessage(r.text) ?? `OpenCode refused the instruction (HTTP ${r.status}).`;
    } catch (e) {
      epoch++;
      prompting = false;
      refusal = e.message;
    }
    if (!stopped) emit(errorLine("prompt", refusal));
    release();
  }

  /** The turn is over: a follow-up may take the run. */
  function release() {
    epoch++;
    busy = false;
  }

  /** As `stop_at_limit`: the interrupt; refused, or no end `limitEndWaitMs` later, the run ends with one error line. */
  async function stopAtLimit(t) {
    const still = () => !closed && dropping && turn === t;
    let accepted = false;
    if (client && session) {
      try {
        const r = await loopbackRequest(client, "POST", `/api/session/${session}/interrupt`);
        accepted = r.status >= 200 && r.status <= 299;
      } catch {
        /* not accepted */
      }
    }
    if (accepted) {
      const deadline = Date.now() + limitEndWaitMs;
      while (still() && Date.now() < deadline) await sleep(20);
    }
    if (still()) fail("limit", LIMIT_NOT_STOPPED);
  }

  /** As `resync`: after a reconnect, OpenCode's running sessions say whether the turn is still on; unreadable ends the run. */
  async function resync() {
    if (session === null) return;
    // Read before the request: an answer about a turn taken or let go since is not used.
    const busyBefore = busy;
    const epochBefore = epoch;
    let running = null;
    try {
      const r = await loopbackRequest(client, "GET", "/api/session/active");
      if (r.status >= 200 && r.status <= 299) {
        const v = devParseJson(r.text);
        const d = isPlain(v) && hasOwn(v, "data") ? v.data : undefined;
        if (isPlain(d)) running = hasOwn(d, session);
      }
    } catch {
      /* unreadable */
    }
    if (running === true) return;
    if (running === false) {
      // no turn was on, a prompt is still out, or a turn started since the request
      if (!busyBefore || !busy || prompting || epoch !== epochBefore) return;
      // A turn stopped at its limit already ended for the reader (its marker).
      const limitEnded = dropping;
      dropping = false;
      if (!limitEnded && !closed) emit(IDLE_LINE);
      release();
      return;
    }
    if (!closed) fail("events", STATUS_LOST);
  }

  /** Creates the session with the level's rules, or checks the one to continue: `{ ok }` or `{ code, text }`. */
  async function openSession() {
    const ok2xx = (s) => s >= 200 && s <= 299;
    if (resume) {
      const path = `/api/session/${resume}`;
      let got;
      try {
        got = await loopbackRequest(client, "GET", path);
      } catch (e) {
        return { code: "serverStart", text: e.message };
      }
      if (got.status === 404) return { code: "sessionGone", text: SESSION_GONE };
      if (!ok2xx(got.status)) return { code: "serverStart", text: serverMessage(got.text) ?? `OpenCode could not open the session (HTTP ${got.status}).` };
      // The session keeps the rules of its creation: set this run's level, or the run does not continue.
      let patched;
      try {
        patched = await loopbackRequest(client, "PATCH", path, updateSessionBody(level));
      } catch {
        return { code: "serverStart", text: RULES_NOT_SET };
      }
      if (ok2xx(patched.status)) return { ok: resume };
      if (patched.status === 404) return { code: "sessionGone", text: SESSION_GONE };
      return { code: "serverStart", text: RULES_NOT_SET };
    }
    let r;
    try {
      r = await loopbackRequest(client, "POST", "/api/session", createSessionBody(cwd, opencodeTitle(prompt), level));
    } catch (e) {
      return { code: "serverStart", text: e.message };
    }
    if (!ok2xx(r.status)) return { code: "serverStart", text: serverMessage(r.text) ?? `OpenCode could not create the session (HTTP ${r.status}).` };
    let v = null;
    try {
      v = devParseJson(r.text);
    } catch {
      /* not JSON */
    }
    const d = isPlain(v) && hasOwn(v, "data") ? v.data : undefined;
    const sid = isPlain(d) && hasOwn(d, "id") ? d.id : isPlain(v) ? v.id : undefined;
    if (typeof sid === "string" && /^ses_[A-Za-z0-9]{1,64}$/.test(sid)) return { ok: sid };
    return { code: "serverStart", text: "OpenCode answered without a valid session id." };
  }

  /** `/api/event` until the server goes: one reconnect after 500 ms, then the run ends. */
  async function streamEvents(opened) {
    let open = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(RECONNECT_DELAY_MS);
      if (closed) break;
      stream = loopbackSse(client, "/api/event", {
        onOpen: () => {
          if (!open) {
            open = true;
            opened(true);
          } else {
            void resync().catch(driverFailed);
          }
        },
        onData: (data) => {
          if (closed) return false;
          if (session === null) {
            if (early.length < EARLY_EVENTS_CAP) early.push(data);
            return true;
          }
          try {
            handleEvent(data);
          } catch {
            driverFailed();
            return false;
          }
          return true;
        },
      });
      await stream.done;
    }
    eventsEnded = true;
    if (!open) return opened(false);
    // Still starting: the driver ends the run with its own error line.
    if (session === null) return;
    end();
  }

  function handleEvent(data) {
    if (session === null) return;
    testHooks?.beforeEvent?.(data);
    const e = classifyEvent(data, session);
    switch (e.kind) {
      case "deliver":
        if (dropping) {
          if (e.end) {
            dropping = false;
            release();
          } else if (isUsage(data)) {
            // the turn's cost still reaches the end block
            emit(e.line);
          }
          return;
        }
        emit(e.line);
        if (e.end) release();
        return;
      case "stepStarted": {
        if (dropping) return;
        const marker = limit.stepStarted();
        if (marker !== null) {
          dropping = true;
          emit(marker + "\n");
          void stopAtLimit(turn).catch(driverFailed);
        }
        return;
      }
      case "ask":
        void answerAsk(e).catch(() => {});
        return;
      case "foreignAsk":
        void answerForeign(e).catch(() => {});
        return;
      case "replied":
        return replied(e.requestId);
      default:
    }
  }

  /** A permission request of the run's session: the card, then OpenCode's reply. Only a click allows (`once`). */
  async function answerAsk(ask) {
    const quiet = () => closed || dropping;
    if (!isPermissionId(ask.id)) {
      // Never put in a path, so never answered: the run says why it waits.
      unmatched.delete(ask.id);
      if (!quiet()) emit(deniedLine(ask, BAD_REQUEST_ID));
      return;
    }
    if (!client || !session) return;
    if (unmatched.delete(ask.id)) return; // already answered by another client of OpenCode
    let decision = null;
    let reason;
    if (!quiet() && hub) {
      const h = hub.hold(id, ask.action, { resources: ask.resources, metadata: ask.metadata }, opencodePermissionSummary(ask, cwd), Date.now(), "verdict");
      if (h) {
        held.set(ask.id, h.requestId);
        if (closed) hub.sessionExited(id);
        const outcome = await h.outcome;
        if (!held.delete(ask.id)) return; // answered by another client of OpenCode
        answered.add(ask.id);
        if (outcome.kind === "verdict") {
          decision = outcome.decision;
          reason = outcome.reason;
        }
      }
    }
    answered.add(ask.id);
    const body = replyBody(decision, reason);
    await loopbackRequest(client, "POST", `/api/session/${session}/permission/${ask.id}/reply`, body).catch(() => {});
    if (body.decision === "reject" && !quiet()) emit(deniedLine(ask, body.message ?? NOBODY_ANSWERED));
  }

  /** A request of another session of the run's server: `reject` at once, and the run says so. An id that cannot be put in a path gets no call. */
  async function answerForeign(ask) {
    const quiet = closed || dropping;
    const addressable = isPermissionId(ask.id) && /^ses_[A-Za-z0-9]{1,64}$/.test(ask.session);
    if (addressable && client) {
      await loopbackRequest(client, "POST", `/api/session/${ask.session}/permission/${ask.id}/reply`, { decision: "reject", message: FOREIGN_SESSION }).catch(() => {});
    }
    if (!quiet) emit(deniedLine(ask, addressable ? FOREIGN_SESSION : BAD_REQUEST_ID));
    // No reply can be sent: the request would wait, and the run's turn with it.
    if (!addressable && !closed) fail("permission", FOREIGN_UNANSWERED);
  }

  /** `permission.replied`: ours is dropped; one GitWand still holds was answered elsewhere, and its card goes. */
  function replied(requestId) {
    if (answered.delete(requestId)) return;
    const hubId = held.get(requestId);
    held.delete(requestId);
    if (hubId === undefined && isPermissionId(requestId) && unmatched.size < UNMATCHED_CAP) unmatched.add(requestId);
    if (hub && hubId !== undefined) hub.resolvedElsewhere(hubId);
  }

  async function drive() {
    let timer;
    const p = await Promise.race([port, new Promise((r) => (timer = setTimeout(() => r("timeout"), listenTimeoutMs)))]);
    clearTimeout(timer);
    if (p === "timeout") return fail("serverStart", `OpenCode's server did not start within ${Math.ceil(listenTimeoutMs / 1000)} s.`);
    if (p === null) return fail("serverStart", "OpenCode's server stopped before it was ready.");
    const auth = basicAuth(password);
    client = { port: p, auth, requestTimeoutMs, sseIdleMs };
    stopClient = { port: p, auth, requestTimeoutMs: STOP_INTERRUPT_TIMEOUT_MS, sseIdleMs };
    if (closed) return end();
    // Subscribed before anything else, so nothing of the session is missed.
    let wasOpen = false;
    const opened = await new Promise((r) => {
      const report = (ok) => {
        wasOpen ||= ok;
        r(ok);
      };
      streamEvents(report).catch(() => {
        // Before the open, `drive` reports it; after, the run ends with a reason.
        if (wasOpen) driverFailed();
        else r(false);
      });
    });
    if (!opened) return fail("serverStart", "GitWand could not follow OpenCode's events.");
    const s = await openSession();
    if (s.code) return fail(s.code, s.text);
    // Stopped while the session was opening: no session line, no prompt.
    if (closed) return end();
    if (eventsEnded) return fail("serverStart", EVENTS_LOST);
    emit(sessionLine(s.ok));
    session = s.ok;
    for (const data of early.splice(0)) handleEvent(data);
    await sendPrompt(prompt);
  }

  emit(agentLoginLine("unknown"));
  void drive().catch(driverFailed);

  return {
    run: true,
    serve: true,
    pid: child.pid,
    onData(cb) {
      dataCbs.push(cb);
      if (dataCbs.length === 1) for (const c of pending.splice(0)) cb(c);
    },
    onExit: (cb) => exitCbs.push(cb),
    /** Stop, as `stop_opencode`: the interrupt (1 s, best effort), then the cards released, then the group hung up. */
    async kill() {
      if (exited || killed || stopped) return;
      stopped = true;
      closed = true;
      await interrupt(stopClient);
      hub?.sessionExited(id);
      stream?.abort();
      hangUp();
    },
    /** A follow-up: waits up to 3 s for the turn to end, then sends the next prompt. */
    async send(text) {
      const deadline = Date.now() + followUpWaitMs;
      for (;;) {
        if (closed) throw new Error("The run has ended.");
        if (!busy) break;
        if (Date.now() >= deadline) throw new Error("The run is still working on its turn.");
        await sleep(10);
      }
      busy = true;
      await sendPrompt(text);
    },
  };
}
