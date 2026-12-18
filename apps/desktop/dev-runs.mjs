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
import { spawn } from "node:child_process";

export const MAX_PROMPT_BYTES = 256 * 1024;
/** One stdout line is kept up to this; a longer one becomes a marker. */
export const RUN_LINE_CAP = 256 * 1024;
export const STDERR_LINE_CAP = 2048;
export const STDERR_MAX_LINES = 200;
/** The flags a run needs from `claude --help` (the capability floor). */
export const CLAUDE_RUN_FLAGS = ["--input-format", "--permission-mode", "--max-budget-usd", "--replay-user-messages", "--disallowedTools"];

export const OWN_WORKTREE_SENTENCE = "Background runs work in a task's own worktree, not in the main checkout.";

export function parseAgent(s) {
  if (s === "claude") return "claude";
  throw new Error("Only Claude Code can run in the background for now.");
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
 * Spawns a run: own process group, three pipes. Returns an adapter with the
 * `devPtyTrack` interface plus `run: true`, `pid` and `send(line)`.
 * `kill()` is SIGHUP to the group, then SIGKILL after 500 ms; an exit after a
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

  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* gone */
    }
  };
  return {
    run: true,
    pid: child.pid,
    onData: (cb) => dataCbs.push(cb),
    onExit: (cb) => exitCbs.push(cb),
    kill() {
      if (exited || killed) return;
      killed = true;
      killGroup("SIGHUP");
      const t = setTimeout(() => killGroup("SIGKILL"), 500);
      t.unref?.();
    },
    send(line) {
      if (exited || child.stdin.destroyed) throw new Error("the run has ended");
      child.stdin.write(line);
    },
  };
}
