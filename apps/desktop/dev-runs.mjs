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

export function parseAgent(s) {
  if (s === "claude" || s === "codex") return s;
  throw new Error("This agent cannot run in the background yet.");
}

/** Why Codex runs are refused on this platform, or null (Windows: sandbox not verified). */
export function codexPlatformRefusal(platform) {
  return platform === "win32"
    ? "Codex runs are not available on Windows yet: its sandbox has not been verified there, so GitWand cannot promise that a run stays inside its worktree."
    : null;
}

/** Codex takes no dollar limit; Claude is `checkLimits`. */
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
 * A turn's end with a thread id keeps the session: a `gitwand/turn-exit`
 * marker, then idle. The session ends on `kill()`, or on a turn that exited
 * before naming its thread. `onExit` fires once.
 */
export function spawnTurnRun({ program, firstArgs, nextArgs, cwd, env, prompt, maxSteps, knownThread = null }) {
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
    turnWatch = codexWatch(maxSteps, thread);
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

  emit(userEchoLine(prompt));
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
      emit(userEchoLine(text));
      startTurn(nextArgs(thread), text);
    },
  };
}
