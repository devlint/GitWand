/**
 * v4 background runs — dev-server mirror of `commands/agent_runs.rs` and of
 * the pipe sessions of `commands/terminal.rs`, for `pnpm dev:web`.
 *
 * Pure part (parity-tested against the Rust probe, `tests/parity/runs.test.mjs`):
 * the Claude arguments, the stream-json user message, the validations and the
 * login kind. Process part: `spawnRun` gives a pipe child the `devPtyTrack`
 * interface (`onData` per line, `onExit`, `kill`), so the terminal routes
 * (list, attach, close) work on it unchanged.
 *
 * The prompt and the follow-ups go on stdin only, never in argv.
 */
import { execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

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
  if (s === "claude" || s === "codex" || s === "vibe") return s;
  throw new Error("This agent cannot run in the background yet.");
}

/** Why Codex runs are refused on this platform, or null (Windows: sandbox not verified). */
export function codexPlatformRefusal(platform) {
  return platform === "win32"
    ? "Codex runs are not available on Windows yet: its sandbox has not been verified there, so GitWand cannot promise that a run stays inside its worktree."
    : null;
}

/** Codex takes no dollar limit; Claude and Vibe are `checkLimits`. */
export function checkAgentLimits(agent, maxTurns, budget) {
  if (agent === "codex" && budget !== null && budget !== undefined) throw new Error("Codex takes no dollar limit.");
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

/** A Claude session id: hex and dashes, 8 to 64, so it never reads as a flag. */
export function checkResumeId(id) {
  if (typeof id === "string" && /^[0-9A-Fa-f-]{8,64}$/.test(id) && !id.startsWith("-")) return;
  throw new Error("That run cannot be continued: its session id is not valid.");
}

/** A session id as the agent names it: Vibe, a UUID; Claude and Codex, `checkResumeId`. */
export function checkAgentSessionId(agent, id) {
  if (agent === "vibe") {
    if (typeof id === "string" && /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(id)) return;
    throw new Error("That run cannot be continued: its session id is not valid.");
  }
  checkResumeId(id);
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
export function spawnTurnRun({ program, firstArgs, nextArgs, cwd, env, prompt, knownThread = null, watchFor, echo, preamble = null }) {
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

  function startTurn(args, text) {
    phase = "running";
    const c = spawn(program, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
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
  startTurn(firstArgs, prompt);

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
      phase = "running";
      const line = echo(text);
      if (line) emit(line);
      startTurn(nextArgs(thread), text);
    },
  };
}
