/**
 * Background runs: the pure parts of `commands/agent_runs.rs` against
 * `dev-runs.mjs` (Rust probe vs Node), and the dev-server's run routes on a
 * real repository with a linked worktree, driven by a fake `claude`.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity -- runs`
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProbe } from "./probe.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import {
  BAD_REQUEST_ID,
  DRIVER_FAILED,
  EVENTS_LOST,
  FOREIGN_SESSION,
  FOREIGN_UNANSWERED,
  IDLE_LINE,
  LIMIT_NOT_STOPPED,
  STATUS_LOST,
  OPENCODE_PLUGIN_REFUSAL,
  RULES_NOT_SET,
  SESSION_GONE,
  StepLimit,
  basicAuth,
  classifyEvent,
  createSessionBody,
  envParity,
  errorLine,
  helpHasFlag,
  isPermissionId,
  newPassword,
  opencodePermissionSummary,
  opencodePluginRefusal,
  opencodeRules,
  opencodeRunEnv,
  opencodeServeArgs,
  opencodeTitle,
  applyOpencodeEnv,
  parseListening,
  parseOpencodeMajor,
  replyBody,
  serverMessage,
  spawnServeRun,
  updateSessionBody,
} from "../../dev-runs.mjs";
import { createDevPermissionHub } from "../../dev-agent-hooks.mjs";
import { agentLoginLine, authKind, checkAgentLimits, checkAgentSessionId, claudeRunArgs, codexLoginKind, codexPlatformRefusal, codexRunArgs, codexWatch, parseAgent, userEchoLine, userMessageLine, lineSplitter, vibeAuthKind, vibeEndLine, vibeRunArgs, vibeWatch, RUN_LINE_CAP } from "../../dev-runs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const posix = process.platform !== "win32";

describe("runs: arguments and message format (Rust probe vs dev-runs.mjs)", () => {
  const cases = [];
  for (const level of ["read", "write"]) {
    for (const maxBudgetUsd of [null, 2.5]) {
      for (const resume of [null, "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"]) {
        cases.push({ level, maxTurns: 30, maxBudgetUsd, resume, settings: resume ? ["--settings", "/x/s.json"] : [] });
      }
    }
  }
  it.each(cases)("claude args %#", (c) => {
    const r = runProbe("runs", { action: "claude-args", ...c });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.args).toEqual(claudeRunArgs(c));
  });

  it.each(["plain", 'quotes " and \\ backslash', "line\nbreak\tand tab", "nul\u0000inside", "unicode é 日本 \u{1F600}", "ctl \u0001\u001f"])(
    "user message %#",
    (text) => {
      const r = runProbe("runs", { action: "user-message", text });
      expect(r.ok, r.error).toBe(true);
      expect(r.value.line).toBe(userMessageLine(text));
    },
  );

  it.each([
    '{"authMethod":"claude.ai","apiProvider":"firstParty"}',
    '{"authMethod":"api_key"}',
    '{"authMethod":"claude.ai","apiProvider":"bedrock"}',
    '{"authMethod":"claude.ai"}',
    "garbage",
    "[]",
    "null",
    "{}",
  ])("auth kind %#", (json) => {
    const r = runProbe("runs", { action: "auth-kind", json });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.login).toBe(authKind(json));
  });
});

describe("runs: Codex arguments, login, echo and watcher (Rust probe vs dev-runs.mjs)", () => {
  const T = "0000aaaa-0000-4000-8000-000000000001";
  const cases = [];
  for (const level of ["read", "write"]) for (const resume of [null, T]) cases.push({ level, resume });
  it.each(cases)("codex args %#", (c) => {
    const r = runProbe("runs", { action: "codex-args", ...c });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.args).toEqual(codexRunArgs(c));
  });

  it.each(["Logged in using ChatGPT", "Logged in using an API key - sk-***abcd", "Not logged in", ""])("codex login %#", (text) => {
    const r = runProbe("runs", { action: "codex-login", text });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.login).toBe(codexLoginKind(text));
  });

  it.each(["plain", 'quotes " and \\ backslash', "line\nbreak\tand tab", "nul\u0000inside", "unicode é 日本 \u{1F600}", "ctl \u0001\u001f", "é".repeat(40_000)])("user echo %#", (text) => {
    const r = runProbe("runs", { action: "user-echo", text });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.line).toBe(userEchoLine(text));
  });

  const item = (kind, what) => JSON.stringify({ type: `item.${kind}`, item: { id: "i", type: what } });
  const thread = JSON.stringify({ type: "thread.started", thread_id: T });
  const streams = {
    spike: [
      thread,
      '{"type":"turn.started"}',
      item("started", "command_execution"),
      item("completed", "command_execution"),
      item("started", "file_change"),
      item("completed", "file_change"),
      item("started", "command_execution"),
      item("completed", "agent_message"),
      "not json",
      JSON.stringify({ type: "thread.started", thread_id: "--settings" }),
    ],
    limit: [thread, item("started", "command_execution"), item("completed", "command_execution"), item("started", "web_search"), item("started", "command_execution")],
    flag: [JSON.stringify({ type: "thread.started", thread_id: "--settings" }), JSON.stringify({ type: "thread.started", thread_id: "a b" })],
  };
  for (const [name, lines] of Object.entries(streams)) {
    for (const maxSteps of [1, 30]) {
      it(`codex watch ${name} max ${maxSteps}`, () => {
        const r = runProbe("runs", { action: "codex-watch", maxSteps, lines });
        expect(r.ok, r.error).toBe(true);
        const w = codexWatch(maxSteps);
        const stops = [];
        lines.forEach((l, i) => w.line(l) && stops.push(i));
        expect(r.value).toEqual({ threadId: w.threadId(), stops });
      });
    }
  }

  it("refuses Codex on Windows only", () => {
    expect(codexPlatformRefusal("win32")).toContain("Windows");
    expect(codexPlatformRefusal("darwin")).toBeNull();
    expect(codexPlatformRefusal("linux")).toBeNull();
  });
});

describe("runs: the line splitter", () => {
  it("caps a line and keeps counting its length", () => {
    const got = [];
    const s = lineSplitter(4, (t, n) => got.push([t, n]));
    s.push(Buffer.from("abcd\nabcde\nabc"));
    s.push(Buffer.from("def\n\nz"));
    s.end();
    expect(got).toEqual([["abcd", 4], ["abcd", 5], ["abcd", 6], ["", 0], ["z", 1]]);
    expect(RUN_LINE_CAP).toBe(256 * 1024);
  });
});

describe.skipIf(!posix)("runs: dev-server routes", () => {
  let dev;
  let root;
  let main;
  let task;
  const streams = [];

  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-runs-")));
    main = join(root, "main");
    task = join(root, "task");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "task/x", task);
    const bin = join(root, "bin");
    mkdirSync(bin);
    copyFileSync(join(here, "fixtures", "fake-claude.mjs"), join(bin, "claude"));
    chmodSync(join(bin, "claude"), 0o755);
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}` } });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev?.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list ?? []) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const start = (taskPath, extra = {}) =>
    post("/api/run-start", { taskPath, agent: "claude", prompt: "do it", level: "write", maxTurns: 5, maxBudgetUsd: null, resume: null, ...extra });
  const list = () => dev.fetch("/api/terminal-list").then((r) => r.json());

  async function until(fn, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  function sse(pathAndQuery) {
    const ac = new AbortController();
    const events = [];
    const ended = (async () => {
      try {
        const res = await dev.fetch(pathAndQuery, { signal: ac.signal });
        let buf = "";
        const dec = new TextDecoder();
        for await (const c of res.body) {
          buf += dec.decode(c, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            events.push(JSON.parse(buf.slice(buf.indexOf("data: ") + 6, i)));
            buf = buf.slice(i + 2);
          }
        }
      } catch {
        /* aborted */
      }
    })();
    const s = { events, ended, close: () => ac.abort() };
    streams.push(s);
    return s;
  }
  const text = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");
  const lines = (events) => text(events).split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("reports the agent: installed, supported, subscription", async () => {
    const info = await dev.fetch("/api/run-agent-info?agent=claude").then((r) => r.json());
    expect(info).toEqual({ installed: true, supported: true, login: "subscription", platformRefused: false });
  });

  it("refuses the main checkout with the own-worktree sentence", async () => {
    const res = await start(main);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("own worktree");
  });

  it("refuses a bad level, resume id and empty prompt", async () => {
    expect((await start(task, { level: "root" })).status).toBe(400);
    expect((await start(task, { resume: "--settings" })).status).toBe(400);
    expect((await start(task, { prompt: "  " })).status).toBe(400);
    expect((await start(task, { maxTurns: 0 })).status).toBe(400);
  });

  it("lists a run under the path the page sent", async () => {
    symlinkSync(root, `${root}-link`);
    try {
      const sent = join(`${root}-link`, "task");
      const { id } = await (await start(sent)).json();
      expect((await list()).find((s) => s.id === id)?.cwd).toBe(sent);
      expect((await post("/api/run-stop", { id })).status).toBe(200);
      await until(async () => !(await list()).some((s) => s.id === id && s.alive), "the end");
    } finally {
      unlinkSync(`${root}-link`);
    }
  });

  it("runs in a worktree: attach replays, follow-ups, write refused, stop, then ended once", async () => {
    const res = await start(task);
    expect(res.status).toBe(200);
    const { id } = await res.json();

    expect(await until(async () => (await list()).find((s) => s.id === id), "listed")).toMatchObject({
      kind: "run:claude",
      alive: true,
      cwd: task,
    });

    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "result"), "the first result");
    const first = lines(a.events);
    expect(first.map((l) => l.type)).toEqual(["user", "system", "assistant", "result"]);
    expect(first[0].message.content).toBe("do it");

    // A follow-up: a second result arrives.
    const sent = await post("/api/run-send", { id, text: "and more" });
    expect(sent.status).toBe(200);
    await until(() => lines(a.events).filter((l) => l.type === "result").length === 2, "the second result");

    // Raw bytes never reach a run.
    const w = await post("/api/terminal-write", { id, data: "x\n" });
    expect(w.status).toBe(409);
    expect((await w.json()).error).toContain("run_send");

    // Stop: the stream gets the exit with no code, and the entry is not lost before.
    expect((await post("/api/run-stop", { id })).status).toBe(200);
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(a.events.at(-1)).toEqual({ eof: true, code: null });
    expect((await list()).find((s) => s.id === id)).toBeUndefined();
  });

  it("keeps a stopped, detached run until one attach, then forgets it", async () => {
    const { id } = await (await start(task)).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "result"), "a result");
    a.close();
    await a.ended;
    await new Promise((r) => setTimeout(r, 150));
    await post("/api/run-stop", { id });
    const ended = await until(async () => {
      const e = (await list()).find((s) => s.id === id);
      return e?.alive === false && e;
    }, "ended entry");
    expect(ended).toMatchObject({ kind: "run:claude", exitCode: null });

    const b = sse(`/api/terminal-attach?id=${id}`);
    await b.ended;
    expect(lines(b.events).some((l) => l.type === "result")).toBe(true);
    expect(b.events.at(-1)).toEqual({ eof: true, code: null });
    expect((await list()).find((s) => s.id === id)).toBeUndefined();
  });

  it("refuses run-send on an unknown id", async () => {
    expect((await post("/api/run-send", { id: 999999, text: "x" })).status).toBe(404);
  });
});

describe.skipIf(!posix)("runs: a run cannot push (dev-server)", () => {
  let dev;
  let root;
  let task;
  let bare;
  const streams = [];
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf-8" });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-runs-push-")));
    const main = join(root, "main");
    task = join(root, "task");
    bare = join(root, "remote.git");
    mkdirSync(main);
    git(root, "init", "-q", "--bare", bare);
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "remote", "add", "origin", bare);
    git(main, "worktree", "add", "-q", "-b", "task/x", task);
    const bin = join(root, "bin");
    mkdirSync(bin);
    copyFileSync(join(here, "fixtures", "fake-claude.mjs"), join(bin, "claude"));
    chmodSync(join(bin, "claude"), 0o755);
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_PUSH: "1" } });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev?.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list ?? []) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("the agent's git push fails, and the remote gets nothing", async () => {
    // without the block, the same push goes through
    expect(spawnSync("git", ["push", "-q", "--dry-run", "origin", "HEAD"], { cwd: task, env }).status).toBe(0);
    const res = await post("/api/run-start", { taskPath: task, agent: "claude", prompt: "push it", level: "write", maxTurns: 5, maxBudgetUsd: null, resume: null });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const ac = new AbortController();
    streams.push({ close: () => ac.abort() });
    const r = await dev.fetch(`/api/terminal-attach?id=${id}`, { signal: ac.signal });
    // SSE events `data: {"replay"|"chunk": text}`; the run's lines are in the
    // text. Lines that are not JSON are skipped; the wait is bounded.
    const timer = setTimeout(() => ac.abort(), 10_000);
    let buf = "";
    let text = "";
    const dec = new TextDecoder();
    const parse = (l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    };
    let push;
    try {
      for await (const c of r.body) {
        buf += dec.decode(c, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const e = parse(buf.slice(buf.indexOf("data: ") + 6, i));
          buf = buf.slice(i + 2);
          text += e?.replay ?? e?.chunk ?? "";
        }
        push = text.split("\n").slice(0, -1).map(parse).find((l) => l?.type === "gitwand-test/push");
        if (push) break;
      }
    } catch {
      /* aborted by the deadline */
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
    if (!push) throw new Error(`no push line from the fake claude within 10 s; the run printed:\n${text}`);
    push = push.code;
    expect(typeof push).toBe("number");
    expect(push).not.toBe(0);
    expect(git(bare, "for-each-ref")).toBe("");
    await post("/api/run-stop", { id });
  });
});

describe.skipIf(!posix)("runs: dev-server Codex routes", () => {
  let dev;
  let root;
  let main;
  let task;
  let argvFile;
  let envFile;
  const streams = [];

  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-codex-runs-")));
    main = join(root, "main");
    task = join(root, "task");
    argvFile = join(root, "argv.jsonl");
    envFile = join(root, "env.jsonl");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "task/x", task);
    const bin = join(root, "bin");
    mkdirSync(bin);
    copyFileSync(join(here, "fixtures", "fake-codex.mjs"), join(bin, "codex"));
    chmodSync(join(bin, "codex"), 0o755);
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_CODEX_ARGV: argvFile, FAKE_CODEX_ENV: envFile } });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev?.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list ?? []) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const start = (taskPath, extra = {}) =>
    post("/api/run-start", { taskPath, agent: "codex", prompt: "do it", level: "write", maxTurns: 30, maxBudgetUsd: null, resume: null, ...extra });
  const list = () => dev.fetch("/api/terminal-list").then((r) => r.json());

  async function until(fn, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  function sse(pathAndQuery) {
    const ac = new AbortController();
    const events = [];
    const ended = (async () => {
      try {
        const res = await dev.fetch(pathAndQuery, { signal: ac.signal });
        let buf = "";
        const dec = new TextDecoder();
        for await (const c of res.body) {
          buf += dec.decode(c, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            events.push(JSON.parse(buf.slice(buf.indexOf("data: ") + 6, i)));
            buf = buf.slice(i + 2);
          }
        }
      } catch {
        /* aborted */
      }
    })();
    const s = { events, ended, close: () => ac.abort() };
    streams.push(s);
    return s;
  }
  const text = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");
  const lines = (events) => text(events).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const argvTurns = () => readFileSync(argvFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("reports the agent: installed, supported, subscription", async () => {
    const info = await dev.fetch("/api/run-agent-info?agent=codex").then((r) => r.json());
    expect(info).toEqual({ installed: true, supported: true, login: "subscription", platformRefused: false });
  });

  it("refuses a dollar limit, the main checkout and a bad thread id", async () => {
    const budget = await start(task, { maxBudgetUsd: 2 });
    expect(budget.status).toBe(400);
    expect((await budget.json()).error).toBe("Codex takes no dollar limit.");
    const own = await start(main);
    expect(own.status).toBe(400);
    expect((await own.json()).error).toContain("own worktree");
    expect((await start(task, { resume: "--settings" })).status).toBe(400);
  });

  it("runs a turn, stays alive at your turn, takes a follow-up, then stop ends it once", async () => {
    const res = await start(task);
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the first turn end");
    const first = lines(a.events);
    expect(first[0]).toEqual({ type: "gitwand/user", text: "do it" });
    expect(first.map((l) => l.type)).toEqual([
      "gitwand/user", "thread.started", "turn.started", "item.completed", "item.started", "item.completed", "turn.completed", "gitwand/turn-exit",
    ]);
    expect(first.at(-1)).toEqual({ type: "gitwand/turn-exit", code: 0 });

    // The session outlives the process.
    const entry = await until(async () => (await list()).find((s) => s.id === id), "listed");
    expect(entry).toMatchObject({ kind: "run:codex", alive: true, cwd: task });

    const sent = await post("/api/run-send", { id, text: "and more" });
    expect(sent.status).toBe(200);
    await until(() => lines(a.events).filter((l) => l.type === "gitwand/turn-exit").length === 2, "the second turn end");
    const all = lines(a.events);
    expect(all.filter((l) => l.type === "gitwand/user").map((l) => l.text)).toEqual(["do it", "and more"]);
    // the prompt reached stdin, never argv
    const turns = argvTurns();
    expect(turns).toHaveLength(2);
    expect(turns[0].slice(0, 4)).toEqual(["exec", "--json", "--sandbox", "workspace-write"]);
    expect(turns[1].slice(0, 3)).toEqual(["exec", "resume", "--json"]);
    expect(turns[1].at(-2)).toBe("00000000-0000-4000-8000-000000000001");
    expect(turns[1].at(-1)).toBe("-");
    expect(turns[1]).toContain('sandbox_mode="workspace-write"');
    expect(JSON.stringify(turns)).not.toContain("and more");
    expect(all.filter((l) => l.type === "item.completed" && l.item.type === "agent_message").map((l) => l.item.text)).toEqual(["echo: do it", "echo: and more"]);

    // Raw bytes never reach a run.
    expect((await post("/api/terminal-write", { id, data: "x\n" })).status).toBe(409);

    // Stop while idle: one eof with no code, and the entry is gone.
    expect((await post("/api/run-stop", { id })).status).toBe(200);
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(a.events.filter((e) => e.eof)).toEqual([{ eof: true, code: null }]);
    expect((await list()).find((s) => s.id === id)).toBeUndefined();
  });

  it("the push block is built again for each turn, as Rust's launch_turn does: a push URL added between turns is reset", async () => {
    const before = existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n").filter(Boolean).length : 0;
    const res = await start(task);
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the first turn end");
    git(main, "remote", "add", "pushy", join(root, "nowhere.git"));
    git(main, "config", "remote.pushy.pushurl", join(root, "elsewhere.git"));
    try {
      expect((await post("/api/run-send", { id, text: "again" })).status).toBe(200);
      await until(() => lines(a.events).filter((l) => l.type === "gitwand/turn-exit").length === 2, "the second turn end");
      const turns = readFileSync(envFile, "utf8").split("\n").filter(Boolean).slice(before).map((l) => JSON.parse(l));
      expect(turns).toHaveLength(2);
      expect(turns[0]).toContain("pushInsteadOf");
      expect(turns[0]).not.toContain("remote.pushy.pushurl");
      expect(turns[1]).toContain("remote.pushy.pushurl");
    } finally {
      git(main, "remote", "remove", "pushy");
      await post("/api/run-stop", { id });
    }
  });

  it("a follow-up starts nothing once the folder was forgotten, and goes on when it is opened again", async () => {
    // A server of its own: the other tests keep their folders.
    const own = await startDevServer({ env: { GITWAND_DEV_OPEN_REPOS: main, PATH: `${join(root, "bin")}:${process.env.PATH}`, FAKE_CODEX_ARGV: argvFile, FAKE_CODEX_ENV: envFile } });
    const shared = dev;
    dev = own;
    try {
      const { id } = await (await start(task)).json();
      const a = sse(`/api/terminal-attach?id=${id}`);
      const ends = (n) => until(() => lines(a.events).filter((l) => l.type === "gitwand/turn-exit").length === n, `turn ${n}`);
      await ends(1);
      const turns = argvTurns().length;
      expect(await (await post("/api/repo-registry-forget", { path: main })).json()).toBe(true);
      const refused = await post("/api/run-send", { id, text: "again" });
      expect([refused.status, (await refused.json()).error]).toEqual([400, `repo-not-opened: ${task}`]);
      expect(argvTurns()).toHaveLength(turns);
      expect(lines(a.events).at(-1).type).toBe("gitwand/turn-exit");
      await post("/api/repo-open", { purpose: "repo", path: main });
      expect((await post("/api/run-send", { id, text: "again" })).status).toBe(200);
      await ends(2);
      await post("/api/run-stop", { id });
    } finally {
      dev = shared;
      await own.stop();
    }
  });

  it("a turn stopped at the step limit sends nothing of the turn after the limit marker", async () => {
    const res = await start(task, { prompt: "two steps", maxTurns: 1 });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the turn end");
    const types = lines(a.events).map((l) => l.type);
    const at = types.indexOf("gitwand/limit");
    expect(at).toBeGreaterThan(0);
    // The second step's start triggers the limit; its end and turn.completed are dropped.
    expect(types[at - 1]).toBe("item.started");
    expect(types.slice(at + 1)).toEqual(["gitwand/turn-exit"]);
    expect((await post("/api/run-stop", { id })).status).toBe(200);
  });

  it("stop also ends a command Codex started in a session of its own", async () => {
    const res = await start(task, { prompt: "own session" });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    let pid = 0;
    await until(() => {
      const m = text(a.events).match(/"pid (\d+)"/);
      if (m) pid = Number(m[1]);
      return pid > 0;
    }, "the child's pid");
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    expect((await post("/api/run-stop", { id })).status).toBe(200);
    await until(() => !alive(), "the own-session child gone");
  });
});

describe("runs: Vibe arguments, login, end line and watcher (Rust probe vs dev-runs.mjs)", () => {
  const U = "00000000-0000-4000-8000-000000000001";
  const V = "00000000-0000-4000-8000-000000000002";

  const argCases = [];
  for (const level of ["read", "write"]) {
    for (const session of [{ new: U }, { resume: V }]) {
      for (const maxBudgetUsd of [null, 2.5, 0.1, 100]) argCases.push({ level, session, maxBudgetUsd });
    }
  }
  it.each(argCases)("vibe args %#", (c) => {
    const input = { level: c.level, maxTurns: 30, maxBudgetUsd: c.maxBudgetUsd, session: c.session, outDir: "/D/turn-1" };
    const r = runProbe("runs", { action: "vibe-args", ...input });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.args).toEqual(vibeRunArgs(input));
  });

  it("vibe args never bypass the approval policy, and take the prompt on stdin", () => {
    for (const level of ["read", "write"]) {
      for (const session of [{ new: U }, { resume: U }]) {
        const a = vibeRunArgs({ level, maxTurns: 5, maxBudgetUsd: 1, session, outDir: "/D" });
        for (const bad of ["--auto-approve", "--yolo", "--smart-approve", "--trust"]) expect(a).not.toContain(bad);
        expect(a.at(-1)).toBe("-p");
        expect(a[a.indexOf("--approval-policy") + 1]).toBe(level === "write" ? "accept-edits" : "ask");
        expect(a.includes("--disabled-tools")).toBe(level === "read");
        expect(a[a.indexOf("--max-price") + 1]).toBe("1.00");
      }
    }
  });

  const oidc = '{"version":1,"mechanism":"oidc","source":"explicit"}';
  const key = '{"version":1,"mechanism":"api_key"}';
  it.each([
    [oidc, null],
    [key, null],
    [oidc, "api_key"],
    [oidc, "other"],
    [null, null],
    ["not json", null],
    ['{"mechanism":"x"}', null],
    ["[1]", null],
    ['{"mechanism":3}', null],
  ])("vibe auth %#", (file, env) => {
    const input = { action: "vibe-auth" };
    if (file !== null) input.file = file;
    if (env !== null) input.env = env;
    const r = runProbe("runs", input);
    expect(r.ok, r.error).toBe(true);
    expect(r.value.login).toBe(vibeAuthKind(file, env));
  });

  it.each(["subscription", "apiKey", "unknown"])("agent login line %s", (login) => {
    const r = runProbe("runs", { action: "agent-login", login });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.line).toBe(agentLoginLine(login));
  });

  const exports_ = {
    full: JSON.stringify({
      outcome: "finished", stop_reason: null, session_id: U,
      usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 2, x: 1 },
      cost_usd: 0.0123, steps: 3, config: { secret_marker: "x" }, warnings: ["w"], error: null,
    }),
    capped: JSON.stringify({ outcome: "failed", stop_reason: "max_turns", error: { message: "e".repeat(2000) } }),
    astral: JSON.stringify({ outcome: "failed", error: { message: "\u{1F600}".repeat(600) } }),
    usageNotObject: JSON.stringify({ outcome: "finished", usage: 5, steps: "3", cost_usd: "1" }),
    partialUsage: JSON.stringify({ outcome: "finished", usage: { input_tokens: 7, output_tokens: "8" } }),
    noOutcome: '{"steps":1}',
    outcomeNotText: '{"outcome":1}',
    array: "[1]",
    empty: "",
    garbage: "nope",
  };
  it.each(Object.entries(exports_))("vibe end %s", (_name, text) => {
    const r = runProbe("runs", { action: "vibe-end", export: text });
    expect(r.ok, r.error).toBe(true);
    expect(r.value.line).toBe(vibeEndLine(text));
  });

  it("vibe end: only the named fields leave, no newline, error capped at 500 characters", () => {
    const line = vibeEndLine(exports_.full);
    expect(line).not.toMatch(/secret_marker|warnings/);
    expect(line.endsWith("\n")).toBe(false);
    expect(JSON.parse(vibeEndLine(exports_.capped)).error).toHaveLength(500);
    expect(Array.from(JSON.parse(vibeEndLine(exports_.astral)).error)).toHaveLength(500);
  });

  const first = JSON.stringify({ id: "message-1", sessionId: U, type: "message", role: "user" });
  const streams = {
    own: [first],
    other: [JSON.stringify({ sessionId: V })],
    junk: ["not json", "[]", "{}", JSON.stringify({ sessionId: 7 })],
    big: [JSON.stringify({ sessionId: U, pad: "x".repeat(70_000) })],
    otherThenOwn: [JSON.stringify({ sessionId: V }), first],
  };
  for (const [name, lines] of Object.entries(streams)) {
    it(`vibe watch ${name}`, () => {
      const r = runProbe("runs", { action: "vibe-watch", expected: U, lines });
      expect(r.ok, r.error).toBe(true);
      const w = vibeWatch(U, "/nowhere");
      for (const l of lines) expect(w.line(l)).toBeNull();
      expect(r.value.threadId).toBe(w.threadId());
    });
  }

  it("the agents and limits and session ids follow Rust", () => {
    expect(parseAgent("vibe")).toBe("vibe");
    expect(parseAgent("opencode")).toBe("opencode");
    expect(() => parseAgent("gemini")).toThrow("cannot run in the background yet");
    expect(checkAgentLimits("vibe", 30, 2).maxBudgetUsd).toBe(2);
    expect(() => checkAgentLimits("codex", 30, 2)).toThrow("Codex takes no dollar limit.");
    expect(() => checkAgentSessionId("vibe", U)).not.toThrow();
    for (const bad of ["--resume", "abcdef12", "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4dd", "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4g"]) {
      expect(() => checkAgentSessionId("vibe", bad)).toThrow("session id is not valid");
    }
    expect(() => checkAgentSessionId("codex", "abcdef12")).not.toThrow();
  });

  it.each([
    ["vibe", U],
    ["vibe", U.toUpperCase()],
    ["vibe", "--resume"],
    ["vibe", "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4dd"],
    ["vibe", "0b1f2c3d4e5f-4a6b-8c7d-9e0f1a2b3c4d"],
    ["vibe", ""],
    ["opencode", "ses_Abc123"],
    ["opencode", "ses_"],
    ["opencode", "ses_a/b"],
    ["opencode", "ses_" + "a".repeat(64)],
    ["opencode", "ses_" + "a".repeat(65)],
    ["opencode", "ses_é"],
    ["opencode", U],
    ["codex", "abcdef12"],
    ["claude", "--x"],
  ])("the session id check of %s %s follows Rust", (agent, id) => {
    let ok = true;
    try {
      checkAgentSessionId(agent, id);
    } catch {
      ok = false;
    }
    const r = runProbe("runs", { action: "agent-session-id", agent, id });
    expect(r.ok, r.error).toBe(true);
    expect(r.value).toEqual({ ok });
  });
});

describe.skipIf(!posix)("runs: the Vibe watcher finish", () => {
  const U = "00000000-0000-4000-8000-000000000001";
  let d;
  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "gw-vibe-watch-"));
  });
  afterAll(() => rmSync(d, { recursive: true, force: true }));
  const turn = (name) => {
    const dir = join(d, name);
    mkdirSync(dir);
    return dir;
  };

  it("reads export.json into the end line and removes the directory", () => {
    const dir = turn("a");
    writeFileSync(join(dir, "export.json"), '{"outcome":"finished","steps":1}');
    const lines = vibeWatch(U, dir).finish(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ type: "gitwand/vibe-end", outcome: "finished", steps: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it("no export, a huge export or a symlinked export gives no line, and still removes the directory", () => {
    const none = turn("none");
    expect(vibeWatch(U, none).finish(1)).toEqual([]);
    expect(existsSync(none)).toBe(false);

    const huge = turn("huge");
    writeFileSync(join(huge, "export.json"), `{"outcome":"finished","pad":"${"x".repeat(1_100_000)}"}`);
    expect(vibeWatch(U, huge).finish(0)).toEqual([]);
    expect(existsSync(huge)).toBe(false);

    const link = turn("link");
    writeFileSync(join(d, "real.json"), '{"outcome":"finished"}');
    symlinkSync(join(d, "real.json"), join(link, "export.json"));
    expect(vibeWatch(U, link).finish(0)).toEqual([]);
    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(d, "real.json"))).toBe(true);
  });
});

describe.skipIf(!posix)("runs: dev-server Vibe routes", () => {
  const U = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  let dev;
  let root;
  let main;
  let task;
  let argvFile;
  let tmp;
  let vibeHome;
  const streams = [];

  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-vibe-runs-")));
    main = join(root, "main");
    task = join(root, "task");
    argvFile = join(root, "argv.jsonl");
    tmp = join(root, "tmp");
    vibeHome = join(root, "vibe-home");
    mkdirSync(main);
    mkdirSync(tmp);
    mkdirSync(vibeHome);
    writeFileSync(join(vibeHome, "auth_mechanism.json"), '{"version":1,"mechanism":"oidc"}');
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "task/x", task);
    const bin = join(root, "bin");
    mkdirSync(bin);
    copyFileSync(join(here, "fixtures", "fake-vibe.mjs"), join(bin, "vibe"));
    chmodSync(join(bin, "vibe"), 0o755);
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_VIBE_ARGV: argvFile, TMPDIR: tmp, VIBE_HOME: vibeHome, VIBE_AUTH_MECHANISM: "" } });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev?.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list ?? []) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const start = (taskPath, extra = {}) =>
    post("/api/run-start", { taskPath, agent: "vibe", prompt: "do it", level: "write", maxTurns: 30, maxBudgetUsd: null, resume: null, ...extra });
  const list = () => dev.fetch("/api/terminal-list").then((r) => r.json());

  async function until(fn, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  function sse(pathAndQuery) {
    const ac = new AbortController();
    const events = [];
    const ended = (async () => {
      try {
        const res = await dev.fetch(pathAndQuery, { signal: ac.signal });
        let buf = "";
        const dec = new TextDecoder();
        for await (const c of res.body) {
          buf += dec.decode(c, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            events.push(JSON.parse(buf.slice(buf.indexOf("data: ") + 6, i)));
            buf = buf.slice(i + 2);
          }
        }
      } catch {
        /* aborted */
      }
    })();
    const s = { events, ended, close: () => ac.abort() };
    streams.push(s);
    return s;
  }
  const text = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");
  const lines = (events) => text(events).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const argvTurns = () => readFileSync(argvFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const runDirs = () => {
    const base = join(tmp, "gitwand-dev-runs");
    return existsSync(base) ? readdirSync(base) : [];
  };

  it("reports the agent: installed, supported, login from the Vibe home", async () => {
    const info = await dev.fetch("/api/run-agent-info?agent=vibe").then((r) => r.json());
    expect(info).toEqual({ installed: true, supported: true, login: "subscription", platformRefused: false });
  });

  it("refuses the main checkout, a bad session id and a bad level; takes a dollar limit", async () => {
    const own = await start(main);
    expect(own.status).toBe(400);
    expect((await own.json()).error).toContain("own worktree");
    expect((await start(task, { resume: "--settings" })).status).toBe(400);
    expect((await start(task, { resume: "abcdef12" })).status).toBe(400);
    expect((await start(task, { level: "root" })).status).toBe(400);
    expect((await start(task, { maxBudgetUsd: 500 })).status).toBe(400);
    expect(runDirs()).toEqual([]);
  });

  it("runs a turn: login line, the entries, the end line, then the turn exit; a follow-up resumes; stop ends once and removes the directory", async () => {
    const res = await start(task, { maxBudgetUsd: 2 });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the first turn end");
    const first = lines(a.events);
    expect(first.map((l) => (l.type === "message" ? l.role : l.type))).toEqual(["gitwand/agent", "user", "assistant", "gitwand/vibe-end", "gitwand/turn-exit"]);
    expect(first[0]).toEqual({ type: "gitwand/agent", login: "subscription" });
    expect(first[1].content[0].text).toBe("do it");
    expect(first[3]).toMatchObject({ outcome: "finished", usage: { input: 10, output: 5, cachedInput: 2 }, costUsd: 0.0012, steps: 1 });
    expect(JSON.stringify(first[3])).not.toContain("not-forwarded");
    expect(first.at(-1)).toEqual({ type: "gitwand/turn-exit", code: 0 });
    const uuid = first[1].sessionId;
    expect(uuid).toMatch(U);
    expect(first[3].sessionId).toBe(uuid);

    expect(await until(async () => (await list()).find((s) => s.id === id), "listed")).toMatchObject({ kind: "run:vibe", alive: true, cwd: task });
    // The first turn's directory is gone, the run's own is kept while it lives.
    expect(runDirs()).toHaveLength(1);

    const sent = await post("/api/run-send", { id, text: "and more" });
    expect(sent.status).toBe(200);
    await until(() => lines(a.events).filter((l) => l.type === "gitwand/turn-exit").length === 2, "the second turn end");
    const all = lines(a.events);
    // No gitwand/user line: Vibe echoes the instruction itself.
    expect(all.some((l) => l.type === "gitwand/user")).toBe(false);
    expect(all.filter((l) => l.role === "user").map((l) => l.content[0].text)).toEqual(["do it", "and more"]);

    const turns = argvTurns();
    expect(turns).toHaveLength(2);
    expect(turns[0][turns[0].indexOf("--session-id") + 1]).toBe(uuid);
    expect(turns[0][turns[0].indexOf("--approval-policy") + 1]).toBe("accept-edits");
    expect(turns[0][turns[0].indexOf("--max-price") + 1]).toBe("2.00");
    expect(turns[1][turns[1].indexOf("--resume") + 1]).toBe(uuid);
    expect(turns[1]).not.toContain("--session-id");
    expect(turns[1].at(-1)).toBe("-p");
    expect(JSON.stringify(turns)).not.toContain("and more");
    expect(JSON.stringify(turns)).not.toContain("do it");
    // A private output directory per turn.
    const dirs = turns.map((t) => t[t.indexOf("--output-dir") + 1]);
    expect(new Set(dirs).size).toBe(2);
    for (const dir of dirs) expect(dir.startsWith(join(tmp, "gitwand-dev-runs"))).toBe(true);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);

    // Raw bytes never reach a run.
    expect((await post("/api/terminal-write", { id, data: "x\n" })).status).toBe(409);

    // Stop while idle: one eof with no code, the entry and the run directory are gone.
    expect((await post("/api/run-stop", { id })).status).toBe(200);
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(a.events.filter((e) => e.eof)).toEqual([{ eof: true, code: null }]);
    expect((await list()).find((s) => s.id === id)).toBeUndefined();
    await until(() => runDirs().length === 0, "the run directory removed");
  });

  it("the read level removes the edit tools and asks", async () => {
    const { id } = await (await start(task, { level: "read" })).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the turn end");
    const turn = argvTurns().at(-1);
    expect(turn[turn.indexOf("--approval-policy") + 1]).toBe("ask");
    expect(turn.join(" ")).toContain("--disabled-tools write_file --disabled-tools edit");
    expect(turn).not.toContain("--max-price");
    expect((await post("/api/run-stop", { id })).status).toBe(200);
  });

  it("resumes a session under its own uuid", async () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const { id } = await (await start(task, { resume: uuid })).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the turn end");
    const turn = argvTurns().at(-1);
    expect(turn[turn.indexOf("--resume") + 1]).toBe(uuid);
    expect(lines(a.events).find((l) => l.role === "user").sessionId).toBe(uuid);
    expect((await post("/api/run-stop", { id })).status).toBe(200);
  });

  it("a turn without an export has no end line; a turn that dies before naming its session ends the session", async () => {
    const { id } = await (await start(task, { prompt: "no export" })).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/turn-exit"), "the turn end");
    expect(lines(a.events).some((l) => l.type === "gitwand/vibe-end")).toBe(false);
    expect((await post("/api/run-stop", { id })).status).toBe(200);

    const failed = await (await start(task, { prompt: "fail" })).json();
    const b = sse(`/api/terminal-attach?id=${failed.id}`);
    await until(() => b.events.some((e) => e.eof), "eof");
    expect(b.events.at(-1)).toEqual({ eof: true, code: 3 });
    expect(lines(b.events).some((l) => l.type === "gitwand/turn-exit")).toBe(false);
    await until(() => runDirs().length === 0, "the run directories removed");
  });
});

describe("runs: OpenCode pure parts (Rust probe vs dev-runs.mjs)", () => {
  const probe = (args) => {
    const r = runProbe("runs", args);
    expect(r.ok, r.error).toBe(true);
    return r.value;
  };
  const S = "ses_FixtureSession000000000001";
  const fixtures = join(here, "..", "..", "src", "workspace", "runReaders", "__fixtures__", "opencode");
  const observed = readdirSync(fixtures)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(fixtures, f), "utf8").split("\n").filter(Boolean));
  const ev = (type, data) => JSON.stringify({ type, data: { sessionID: S, ...data } });

  it.each(["read", "write"])("rules and the resume update %s", (level) => {
    expect(probe({ action: "opencode-rules", level })).toEqual({ rules: opencodeRules(level) });
    expect(probe({ action: "opencode-update", level })).toEqual({ body: updateSessionBody(level) });
  });

  it.each([
    ["/w", "Fix\nit", "write"],
    ["/w/t", "\n  \r\n  First line  \r\nsecond", "read"],
    ["/w", "x".repeat(60), "write"],
    ["/w", "y".repeat(61), "write"],
    ["/w", "😀".repeat(70), "read"],
    ["/w", "\u00a0\u3000trimmed\u2003", "write"],
    ["/w", "   ", "read"],
  ])("session body %#", (cwd, prompt, level) => {
    expect(probe({ action: "opencode-session", cwd, prompt, level })).toEqual({ body: createSessionBody(cwd, opencodeTitle(prompt), level) });
  });

  const events = [
    ...observed,
    ev("session.text.ended", { text: "hi" }),
    ev("session.text.ended", { text: "é 日本 \u{1F600} \u2028 \u0001 \" \\" }),
    ev("session.usage.updated", { tokens: { input: 1.0, output: 1e2, cache: 12345678901234567890, neg: -0.0, small: 1.5e-7 } }),
    '{"type":"session.step.ended","data":{"sessionID":"' + S + '","b":1,"a":2.50,"z":[1.0,{"y":null,"x":true}]}}',
    ev("session.execution.started", {}),
    ev("session.execution.succeeded", {}),
    ev("session.execution.failed", { error: "boom" }),
    ev("session.execution.interrupted", {}),
    ev("session.tool.called", { tool: "read" }),
    ev("session.retry.scheduled", {}),
    ev("session.text.delta", { text: "h" }),
    ev("session.step.started", {}),
    ev("permission.replied", { requestID: "per_1" }),
    ev("permission.replied", { requestID: 7 }),
    ev("permission.replied", {}),
    ev("permission.asked", { id: "per_1", action: "edit", resources: ["a", 3, "b"], metadata: { k: 1, f: 2.0 }, source: { type: "tool", id: "call_1" } }),
    ev("permission.asked", { id: "per_2", action: "bash", metadata: null, source: { type: "agent", id: "x" } }),
    ev("permission.asked", { id: "per_3", action: "webfetch", resources: "nope" }),
    ev("permission.asked", { id: "bad id", action: "edit" }),
    ev("permission.asked", { action: "edit" }),
    ev("permission.asked", { id: "per_4", action: 5 }),
    ev("permission.asked", { id: "per_5", action: "edit", source: { type: "tool", messageID: "msg_1", id: "call_2" } }),
    ev("permission.asked", { id: "per_7", action: "edit", source: { type: "tool", messageID: 3, id: "call_3" } }),
    JSON.stringify({ type: "permission.asked", data: { sessionID: "ses_Child", id: "per_6", action: "edit", resources: ["a"], source: { type: "tool", messageID: "m", id: "c" } } }),
    JSON.stringify({ type: "permission.asked", data: { sessionID: "ses_Child", action: "edit" } }),
    JSON.stringify({ type: "permission.asked", data: { sessionID: 7, id: "per_8", action: "edit" } }),
    JSON.stringify({ type: "permission.asked", data: { id: "per_9", action: "edit" } }),
    JSON.stringify({ type: "permission.replied", data: { sessionID: "ses_Child", requestID: "per_6" } }),
    JSON.stringify({ type: "session.text.ended", data: { sessionID: "ses_Other", text: "x" } }),
    JSON.stringify({ type: "session.text.ended", data: { text: "no session" } }),
    JSON.stringify({ type: "session.text.ended", sessionID: S }),
    JSON.stringify({ type: 3, data: { sessionID: S } }),
    JSON.stringify({ data: { sessionID: S } }),
    '{"type":"session.text.ended","data":{"sessionID":"' + S + '","t":"\\ud800"}}',
    '{"type":"session.text.ended","data":{"sessionID":"' + S + '","n":1e400}}',
    "x",
    "[]",
    "null",
    "",
    ev("session.text.ended", { text: "z".repeat(300 * 1024) }),
    // serde_json reads 127 levels of nesting at most (root object = 1, data = 2).
    ...[124, 125, 126, 127, 128].map((k) => '{"type":"session.text.ended","data":{"sessionID":"' + S + '","x":' + "[".repeat(k) + "]".repeat(k) + "}}"),
    ...[125, 126, 127].map((k) => '{"type":"permission.asked","data":{"sessionID":"' + S + '","id":"per_d","action":"edit","metadata":' + '{"a":'.repeat(k) + "1" + "}".repeat(k) + "}}"),
  ];
  it.each(events.map((e, i) => [i, e]))("event %i", (_, data) => {
    for (const session of [S, "ses_Other"]) {
      expect(probe({ action: "opencode-event", data, session })).toEqual(JSON.parse(JSON.stringify(classifyEvent(data, session))));
    }
  });

  it("an event nested deeper than serde_json reads is dropped", () => {
    const deep = (k) => '{"type":"session.text.ended","data":{"sessionID":"' + S + '","x":' + "[".repeat(k) + "]".repeat(k) + "}}";
    // Root object and data are 2 levels: 125 arrays read, 126 do not.
    expect(classifyEvent(deep(125), S).kind).toBe("deliver");
    expect(classifyEvent(deep(126), S).kind).toBe("drop");
  });

  it("an event keeps serde_json's numbers and key order in its line", () => {
    const data = '{"type":"session.step.ended","data":{"sessionID":"' + S + '","b":1,"a":2.50,"c":1e2}}';
    const r = probe({ action: "opencode-event", data, session: S });
    expect(r.line).toBe('{"type":"session.step.ended","data":{"sessionID":"' + S + '","b":1,"a":2.5,"c":100.0}}\n');
    expect(classifyEvent(data, S).line).toBe(r.line);
  });

  it.each([
    [{ decision: "allow" }, ["allow"]],
    [{ decision: "deny", reason: "no" }, ["deny", "no"]],
    [{ decision: "deny", reason: "" }, ["deny", ""]],
    [{ decision: "deny", reason: " \u0085 " }, ["deny", " \u0085 "]],
    [{ decision: "deny", reason: "\ufeffx" }, ["deny", "\ufeffx"]],
    [{ decision: "deny", reason: "é".repeat(600) }, ["deny", "é".repeat(600)]],
    [{}, [null]],
  ])("reply body %#", (args, call) => {
    expect(probe({ action: "opencode-reply", ...args })).toEqual({ body: replyBody(...call) });
  });

  it.each([
    "server listening on http://127.0.0.1:4242",
    "  server listening on http://127.0.0.1:50149\r",
    "server listening on http://127.0.0.1:0",
    "server listening on http://127.0.0.1:0050149",
    "server listening on http://127.0.0.1:65536",
    "server listening on http://127.0.0.1:",
    "server listening on http://127.0.0.1:12a",
    "server listening on http://0.0.0.0:4242",
    "server listening on http://127.0.0.1:+42",
    "nope",
  ])("listening line %#", (line) => {
    expect(probe({ action: "opencode-listening", line })).toEqual({ port: parseListening(line) });
  });

  it.each([
    ["edit", ["/w/src/a.ts", "/w/b.ts"], {}, "/w"],
    ["edit", ["/other/a.ts", "rel.ts"], {}, "/w"],
    ["external_directory", ["/tmp/x"], {}, "/w"],
    ["shell", ["ls"], { command: "ls -la" }, "/w"],
    ["bash", ["a", "b"], {}, "/w"],
    ["bash", [], { command: 3 }, "/w"],
    ["webfetch", ["https://x.dev"], { url: "https://x.dev", n: 1.5 }, "/w"],
    ["skill", [], { b: [2, 1], a: "é" }, "/w"],
    ["shell", [], { command: "😀".repeat(16_385) }, "/w"],
  ])("permission summary %#", (action, resources, metadata, cwd) => {
    expect(probe({ action: "opencode-summary", permission: action, resources, metadata, cwd })).toEqual({
      summary: opencodePermissionSummary({ id: "", action, resources, metadata, toolId: null }, cwd),
    });
  });

  it.each([
    [1, 5],
    [3, 5],
    [0, 2],
  ])("step limit max %i n %i", (max, n) => {
    const limit = new StepLimit(max);
    expect(probe({ action: "opencode-steps", max, n })).toEqual({ markers: Array.from({ length: n }, () => limit.stepStarted()) });
  });

  it("the run's environment: project config off, the password set, the other keys removed", () => {
    expect(probe({ action: "opencode-env" })).toEqual(envParity());
    const env = applyOpencodeEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "k", CLAUDE_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "k", OPENCODE_SERVER_PASSWORD: "x", OPENCODE_CONFIG_CONTENT: "{}" }, "pw");
    // R-F1: the Anthropic keys are an ordinary provider credential for OpenCode: kept.
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "k", CLAUDE_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "k", OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_PASSWORD: "pw", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
    expect(opencodeRunEnv().map(([n]) => n)).toContain("OPENCODE_DISABLE_PROJECT_CONFIG");
  });

  it.each([
    ["prompt", "boom"],
    ["serverStart", 'quotes " é \n'],
    ["sessionGone", SESSION_GONE],
  ])("error line %#", (code, text) => {
    expect(probe({ action: "opencode-error", code, text })).toEqual({ line: errorLine(code, text) });
  });

  it("the sentences are Rust's, verbatim", () => {
    const rust = readFileSync(join(here, "..", "..", "src-tauri", "src", "commands", "opencode_run.rs"), "utf8");
    for (const s of [OPENCODE_PLUGIN_REFUSAL, BAD_REQUEST_ID, SESSION_GONE, EVENTS_LOST, DRIVER_FAILED, RULES_NOT_SET, FOREIGN_SESSION, LIMIT_NOT_STOPPED, STATUS_LOST, FOREIGN_UNANSWERED]) {
      expect(rust).toContain(JSON.stringify(s));
    }
    // the idle line, byte for byte
    expect(rust).toContain(`const IDLE_LINE: &str = ${JSON.stringify(IDLE_LINE)};`);
  });

  it("versions, ids, titles, messages, auth and serve args follow Rust", () => {
    expect(parseOpencodeMajor("opencode v2.4.4")).toBe(2);
    expect(parseOpencodeMajor("1.17.11\n")).toBe(1);
    expect(parseOpencodeMajor("v10")).toBe(10);
    for (const bad of ["", "opencode", "v.1", "x2.0", "99999999999.0", "-1.0"]) expect(parseOpencodeMajor(bad)).toBeNull();
    expect(isPermissionId("per_Abc123")).toBe(true);
    for (const bad of ["per_", "per_a-b", "per_" + "a".repeat(65), "x_abc", "per_é"]) expect(isPermissionId(bad)).toBe(false);
    expect(() => checkAgentSessionId("opencode", "ses_Abc12345")).not.toThrow();
    for (const bad of ["ses_", "ses_a/b", "abc", "ses_" + "a".repeat(65)]) expect(() => checkAgentSessionId("opencode", bad)).toThrow("session id is not valid");
    expect(opencodeTitle("  \nFix it\nmore")).toBe("GitWand: Fix it");
    expect(opencodeTitle("a".repeat(61))).toBe("GitWand: " + "a".repeat(60) + "…");
    expect(serverMessage('{"message":"  m  "}')).toBe("m");
    expect(serverMessage('{"message":3,"data":{"message":"d"}}')).toBe("d");
    expect(serverMessage('{"error":{"message":"e"}}')).toBe("e");
    expect(serverMessage('{"message":"  ","data":{"message":"d"}}')).toBeNull();
    expect(serverMessage("nope")).toBeNull();
    expect(serverMessage(JSON.stringify({ message: "é".repeat(600) }))).toBe("é".repeat(500));
    expect(basicAuth("pw")).toBe("Basic " + Buffer.from("opencode:pw").toString("base64"));
    expect(newPassword()).toMatch(/^[0-9a-f]{64}$/);
    expect(opencodeServeArgs()).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    expect(helpHasFlag("  --hostname h\n  --port p", "--port")).toBe(true);
    expect(helpHasFlag("  --portal", "--port")).toBe(false);
    expect(checkAgentLimits("opencode", 30, null).maxTurns).toBe(30);
    expect(() => checkAgentLimits("opencode", 30, 2)).toThrow("OpenCode takes no dollar limit.");
  });

  it.skipIf(!posix)("refuses a worktree that ships plugins, a file or a link included", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-oc-plugins-")));
    try {
      expect(opencodePluginRefusal(d)).toBeNull();
      mkdirSync(join(d, ".opencode"));
      expect(opencodePluginRefusal(d)).toBeNull();
      writeFileSync(join(d, ".opencode", "plugin"), "");
      expect(opencodePluginRefusal(d)).toBe(OPENCODE_PLUGIN_REFUSAL);
      rmSync(join(d, ".opencode", "plugin"));
      symlinkSync(join(d, "nowhere"), join(d, ".opencode", "plugins"));
      expect(opencodePluginRefusal(d)).toBe(OPENCODE_PLUGIN_REFUSAL);
      unlinkSync(join(d, ".opencode", "plugins"));
      expect(opencodePluginRefusal(d)).toBeNull();
      writeFileSync(join(d, ".opencode", "tool"), "");
      expect(opencodePluginRefusal(d)).toBe(OPENCODE_PLUGIN_REFUSAL);
      rmSync(join(d, ".opencode", "tool"));
      mkdirSync(join(d, ".opencode", "tools"));
      expect(opencodePluginRefusal(d)).toBe(OPENCODE_PLUGIN_REFUSAL);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!posix)("runs: dev-server OpenCode routes", () => {
  let dev;
  let root;
  let main;
  let task;
  let logFile;
  let scriptFile;
  const streams = [];
  const SID = "ses_Fake0001";

  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
    });

  const ask = { type: "permission.asked", data: { sessionID: "$SID", id: "per_Ask1", action: "bash", resources: ["rm x"], metadata: { command: "rm x" }, source: { type: "tool", id: "call_1" } } };
  const evt = (type, extra = {}) => ({ type, data: { sessionID: "$SID", ...extra } });
  const writeScript = (s) => writeFileSync(scriptFile, JSON.stringify({ session: SID, ...s }));

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-oc-runs-")));
    main = join(root, "main");
    task = join(root, "task");
    logFile = join(root, "oc.jsonl");
    scriptFile = join(root, "script.json");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "task/x", task);
    const bin = join(root, "bin");
    mkdirSync(bin);
    copyFileSync(join(here, "fixtures", "fake-opencode.mjs"), join(bin, "opencode"));
    chmodSync(join(bin, "opencode"), 0o755);
    writeScript({});
    dev = await startDevServer({
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_OC_LOG: logFile,
        FAKE_OC_SCRIPT: scriptFile,
        OPENCODE_SERVER_PASSWORD: "outer",
        ANTHROPIC_API_KEY: "outer-key",
      },
    });
    await post("/api/agent-permissions-attach", {});
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev?.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list ?? []) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const start = (taskPath, extra = {}) =>
    post("/api/run-start", { taskPath, agent: "opencode", prompt: "do it", level: "write", maxTurns: 30, maxBudgetUsd: null, resume: null, ...extra });
  const list = () => dev.fetch("/api/terminal-list").then((r) => r.json());
  const ocLog = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const requests = () => ocLog().filter((e) => e.method);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function until(fn, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  function sse(pathAndQuery) {
    const ac = new AbortController();
    const events = [];
    const ended = (async () => {
      try {
        const res = await dev.fetch(pathAndQuery, { signal: ac.signal });
        let buf = "";
        const dec = new TextDecoder();
        for await (const c of res.body) {
          buf += dec.decode(c, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            events.push(JSON.parse(buf.slice(buf.indexOf("data: ") + 6, i)));
            buf = buf.slice(i + 2);
          }
        }
      } catch {
        /* aborted */
      }
    })();
    const s = { events, ended, close: () => ac.abort() };
    streams.push(s);
    return s;
  }
  const text = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");
  const lines = (events) => text(events).split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("reports the agent: installed, supported, login unknown", async () => {
    const info = await dev.fetch("/api/run-agent-info?agent=opencode").then((r) => r.json());
    expect(info).toEqual({ installed: true, supported: true, login: "unknown", platformRefused: false });
  });

  it("a version that fails or a help that says nothing: not checked, as Rust's floor", async () => {
    for (const script of [{ versionExit: 1 }, { helpEmpty: true }]) {
      writeScript(script);
      const info = await dev.fetch("/api/run-agent-info?agent=opencode").then((r) => r.json());
      expect(info).toEqual({ installed: true, supported: false, login: "unknown", platformRefused: false });
      const res = await start(task);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("GitWand could not check this OpenCode (`opencode --version` failed).");
    }
    // A help printed with a failing exit still counts (`help_mentions` reads it whatever the status).
    writeScript({ helpExit: 1 });
    expect((await dev.fetch("/api/run-agent-info?agent=opencode").then((r) => r.json())).supported).toBe(true);
    writeScript({});
  });

  it("refuses a dollar limit, the main checkout, a bad session id and a worktree with plugins", async () => {
    const budget = await start(task, { maxBudgetUsd: 2 });
    expect(budget.status).toBe(400);
    expect((await budget.json()).error).toBe("OpenCode takes no dollar limit.");
    const own = await start(main);
    expect(own.status).toBe(400);
    expect((await own.json()).error).toContain("own worktree");
    expect((await start(task, { resume: "--settings" })).status).toBe(400);
    for (const dir of ["plugins", "tool"]) {
      mkdirSync(join(task, ".opencode", dir), { recursive: true });
      try {
        const plugins = await start(task);
        expect(plugins.status).toBe(400);
        expect((await plugins.json()).error).toBe(OPENCODE_PLUGIN_REFUSAL);
      } finally {
        rmSync(join(task, ".opencode"), { recursive: true, force: true });
      }
    }
  });

  it("runs on a private serve: session with the rules, the prompt, a permission denied on the card, busy follow-up refused, a follow-up, then stop", async () => {
    writeFileSync(logFile, "");
    writeScript({
      turns: [
        [evt("session.execution.started"), evt("session.text.ended", { text: "working" }), ask, { waitReply: true }, evt("session.text.ended", { text: "after" }), evt("session.execution.succeeded")],
        [evt("session.execution.started"), evt("session.text.ended", { text: "second" }), evt("session.execution.succeeded")],
      ],
    });
    const res = await start(task, { prompt: "Fix the bug\nplease" });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    expect(await until(async () => (await list()).find((s) => s.id === id), "listed")).toMatchObject({ kind: "run:opencode", alive: true, cwd: task });

    const a = sse(`/api/terminal-attach?id=${id}`);
    const pending = await until(async () => {
      const p = await dev.fetch("/api/agent-permissions-pending").then((r) => r.json());
      return p.find((x) => x.sessionId === id);
    }, "the card");
    expect(pending.toolName).toBe("bash");
    expect(pending.summary.text).toBe("rm x");

    // The server: started with the project config off and the run's own password, nothing else.
    const startLine = ocLog().find((e) => e.start);
    expect(startLine).toMatchObject({ argv: ["serve", "--hostname", "127.0.0.1", "--port", "0"], disableProjectConfig: "1", hasPassword: true, serverPassword: false, anthropicKey: true });
    const reqs = requests();
    expect(reqs.every((r) => r.auth)).toBe(true);
    const subscribe = reqs.findIndex((r) => r.path === "/api/event");
    const create = reqs.findIndex((r) => r.method === "POST" && r.path === "/api/session");
    expect(subscribe).toBeGreaterThanOrEqual(0);
    expect(subscribe).toBeLessThan(create);
    expect(reqs[create].body).toEqual(createSessionBody(task, "GitWand: Fix the bug", "write"));
    expect(reqs.find((r) => r.path === `/api/session/${SID}/prompt`).body).toEqual({ text: "Fix the bug\nplease" });

    // Busy: the follow-up waits 3 s, then is refused.
    const busy = await post("/api/run-send", { id, text: "more" });
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toBe("The run is still working on its turn.");

    // Deny on the card: OpenCode gets a reject, the stream a denial.
    const answered = await post("/api/agent-permission-answer", { requestId: pending.requestId, decision: "deny", reason: "not that" });
    expect(await answered.json()).toBe("answered");
    await until(() => lines(a.events).some((l) => l.type === "session.execution.succeeded"), "the first turn end");
    const reply = requests().find((r) => r.path === `/api/session/${SID}/permission/per_Ask1/reply`);
    expect(reply.body).toEqual({ decision: "reject", message: "not that" });
    const first = lines(a.events);
    expect(first.slice(0, 3)).toEqual([{ type: "gitwand/agent", login: "unknown" }, { type: "gitwand/session", sessionId: SID }, { type: "gitwand/user", text: "Fix the bug\nplease" }]);
    expect(first).toContainEqual({ type: "gitwand/denied", toolId: "call_1", tool: "bash", reason: "not that" });
    expect(first.map((l) => l.type)).toContain("session.text.ended");
    expect(first.some((l) => l.type === "permission.asked" || l.type === "permission.replied")).toBe(false);

    // A follow-up at your turn.
    expect((await post("/api/run-send", { id, text: "and more" })).status).toBe(200);
    await until(() => lines(a.events).filter((l) => l.type === "session.execution.succeeded").length === 2, "the second turn");
    expect(requests().filter((r) => r.path === `/api/session/${SID}/prompt`).map((r) => r.body.text)).toEqual(["Fix the bug\nplease", "and more"]);
    expect(lines(a.events)).toContainEqual({ type: "gitwand/user", text: "and more" });
    expect(ocLog().some((e) => e.stdin !== undefined)).toBe(false);

    // Raw writes never reach a run.
    expect((await post("/api/terminal-write", { id, data: "x\n" })).status).toBe(409);

    // Stop: the interrupt (awaited before the answer), one exit with no code, no server left.
    expect((await post("/api/run-stop", { id })).status).toBe(200);
    expect(requests().some((r) => r.path === `/api/session/${SID}/interrupt`)).toBe(true);
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(a.events.filter((e) => e.eof)).toEqual([{ eof: true, code: null }]);
    expect(requests().some((r) => r.path === `/api/session/${SID}/interrupt`)).toBe(true);
    await until(() => !alive(startLine.pid), "the server gone");
    expect((await list()).find((s) => s.id === id)).toBeUndefined();
    const after = await post("/api/run-send", { id, text: "late" });
    expect(after.status).toBe(404);
  }, 30_000);

  it("a permission nobody answers is released at stop and rejected", async () => {
    writeFileSync(logFile, "");
    writeScript({ turns: [[evt("session.execution.started"), ask, { waitReply: true }, evt("session.execution.succeeded")]] });
    const { id } = await (await start(task)).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(async () => (await dev.fetch("/api/agent-permissions-pending").then((r) => r.json())).some((x) => x.sessionId === id), "the card");
    await post("/api/run-stop", { id });
    await until(() => a.events.some((e) => e.eof), "eof");
    await until(async () => !(await dev.fetch("/api/agent-permissions-pending").then((r) => r.json())).some((x) => x.sessionId === id), "the card released");
    expect(lines(a.events).some((l) => l.type === "gitwand/denied")).toBe(false);
  }, 20_000);

  it("a reply from another client releases the card, and GitWand sends none", async () => {
    writeFileSync(logFile, "");
    writeScript({ turns: [[evt("session.execution.started"), ask, { delayMs: 600 }, { otherReplies: "per_Ask1" }, evt("session.execution.succeeded")]] });
    const { id } = await (await start(task)).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(async () => (await dev.fetch("/api/agent-permissions-pending").then((r) => r.json())).some((x) => x.sessionId === id), "the card");
    await until(() => lines(a.events).some((l) => l.type === "session.execution.succeeded"), "the turn end");
    await until(async () => !(await dev.fetch("/api/agent-permissions-pending").then((r) => r.json())).some((x) => x.sessionId === id), "the card released");
    expect(requests().some((r) => r.path.endsWith("/reply"))).toBe(false);
    expect(lines(a.events).some((l) => l.type === "gitwand/denied")).toBe(false);
    await post("/api/run-stop", { id });
    await until(() => a.events.some((e) => e.eof), "eof");
  }, 20_000);

  it("a request id OpenCode would not accept gets no call, and a notice", async () => {
    writeFileSync(logFile, "");
    writeScript({ turns: [[evt("session.execution.started"), { ...ask, data: { ...ask.data, id: "per_bad-id" } }, evt("session.execution.succeeded")]] });
    const { id } = await (await start(task)).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/denied"), "the notice");
    expect(lines(a.events)).toContainEqual({ type: "gitwand/denied", toolId: "call_1", tool: "bash", reason: BAD_REQUEST_ID });
    expect(requests().some((r) => r.path.endsWith("/reply"))).toBe(false);
    await post("/api/run-stop", { id });
    await until(() => a.events.some((e) => e.eof), "eof");
  }, 20_000);

  it("resumes: checks the session, sets the level's rules, then prompts; a gone session ends the run", async () => {
    writeFileSync(logFile, "");
    writeScript({ known: ["ses_Old0001"] });
    const { id } = await (await start(task, { resume: "ses_Old0001", level: "read" })).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "session.execution.succeeded"), "the turn");
    const reqs = requests();
    const get = reqs.findIndex((r) => r.method === "GET" && r.path === "/api/session/ses_Old0001");
    const patch = reqs.findIndex((r) => r.method === "PATCH" && r.path === "/api/session/ses_Old0001");
    const prompt = reqs.findIndex((r) => r.path === "/api/session/ses_Old0001/prompt");
    expect(get).toBeGreaterThanOrEqual(0);
    expect(patch).toBeGreaterThan(get);
    expect(prompt).toBeGreaterThan(patch);
    expect(reqs[patch].body).toEqual(updateSessionBody("read"));
    expect(reqs.some((r) => r.method === "POST" && r.path === "/api/session")).toBe(false);
    await post("/api/run-stop", { id });
    await until(() => a.events.some((e) => e.eof), "eof");

    writeFileSync(logFile, "");
    const gone = await (await start(task, { resume: "ses_Gone0001" })).json();
    const b = sse(`/api/terminal-attach?id=${gone.id}`);
    await until(() => b.events.some((e) => e.eof), "eof");
    expect(lines(b.events)).toContainEqual({ type: "gitwand/error", code: "sessionGone", text: SESSION_GONE });
    expect(b.events.filter((e) => e.eof)).toHaveLength(1);
    expect(requests().some((r) => r.path.endsWith("/prompt"))).toBe(false);
  }, 20_000);

  it("a PATCH answering 404 is a gone session; a GET answering 503 is a start error", async () => {
    writeFileSync(logFile, "");
    writeScript({ known: ["ses_Old0003"], patch: 404 });
    const one = await (await start(task, { resume: "ses_Old0003" })).json();
    const a = sse(`/api/terminal-attach?id=${one.id}`);
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(lines(a.events).filter((l) => l.type === "gitwand/error")).toEqual([{ type: "gitwand/error", code: "sessionGone", text: SESSION_GONE }]);

    writeScript({ known: ["ses_Old0004"], getStatus: 503 });
    const two = await (await start(task, { resume: "ses_Old0004" })).json();
    const b = sse(`/api/terminal-attach?id=${two.id}`);
    await until(() => b.events.some((e) => e.eof), "eof");
    expect(lines(b.events).filter((l) => l.type === "gitwand/error")).toEqual([{ type: "gitwand/error", code: "serverStart", text: "OpenCode could not open the session (HTTP 503)." }]);
    expect(requests().some((r) => r.method === "PATCH" && r.path === "/api/session/ses_Old0004")).toBe(false);
    expect(requests().some((r) => r.path.endsWith("/prompt"))).toBe(false);
  }, 20_000);

  it("a refused PATCH does not continue the session", async () => {
    writeFileSync(logFile, "");
    writeScript({ known: ["ses_Old0002"], patch: 500 });
    const { id } = await (await start(task, { resume: "ses_Old0002" })).json();
    const b = sse(`/api/terminal-attach?id=${id}`);
    await until(() => b.events.some((e) => e.eof), "eof");
    expect(lines(b.events)).toContainEqual({ type: "gitwand/error", code: "serverStart", text: RULES_NOT_SET });
    expect(requests().some((r) => r.path.endsWith("/prompt"))).toBe(false);
  }, 20_000);

  it("the step limit draws its marker, interrupts the turn and drops the rest", async () => {
    writeFileSync(logFile, "");
    writeScript({
      turns: [[evt("session.execution.started"), evt("session.step.started"), evt("session.text.ended", { text: "one" }), evt("session.step.started"), evt("session.text.ended", { text: "dropped" }), { waitReply: true }, evt("session.execution.succeeded")]],
    });
    const { id } = await (await start(task, { maxTurns: 1 })).json();
    const a = sse(`/api/terminal-attach?id=${id}`);
    await until(() => lines(a.events).some((l) => l.type === "gitwand/limit"), "the marker");
    await until(() => requests().some((r) => r.path === `/api/session/${SID}/interrupt`), "the interrupt");
    expect(lines(a.events)).toContainEqual({ type: "gitwand/limit", limit: "turns", max: 1 });
    expect(lines(a.events).some((l) => l.data?.text === "dropped")).toBe(false);
    // The interrupted end clears the turn: a follow-up goes through.
    expect((await post("/api/run-send", { id, text: "next" })).status).toBe(200);
    await post("/api/run-stop", { id });
    await until(() => a.events.some((e) => e.eof), "eof");
  }, 20_000);
});

describe.skipIf(!posix)("runs: the OpenCode driver (spawnServeRun on the fake)", () => {
  let root;
  let bin;
  let n = 0;
  const SID = "ses_Fake0001";
  const evt = (type, extra = {}) => ({ type, data: { sessionID: "$SID", ...extra } });
  const ask = { type: "permission.asked", data: { sessionID: "$SID", id: "per_Ask1", action: "edit", resources: ["a.txt"], metadata: {}, source: { type: "tool", id: "call_1" } } };

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gw-oc-driver-")));
    bin = join(root, "opencode");
    copyFileSync(join(here, "fixtures", "fake-opencode.mjs"), bin);
    chmodSync(bin, 0o755);
  });
  const procs = [];
  afterAll(async () => {
    // Every fake server this block started goes, whatever a test left behind.
    for (const p of procs) await p.kill().catch(() => {});
    for (const f of existsSync(root) ? readdirSync(root).filter((x) => x.startsWith("log-")) : []) {
      const first = readFileSync(join(root, f), "utf8").split("\n")[0];
      const pid = first ? JSON.parse(first).pid : null;
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** A run on the fake with `script`; `lines()`, `exits`, the fake's `requests()`. */
  function run(script, opts = {}) {
    const k = ++n;
    const log = join(root, `log-${k}.jsonl`);
    const scriptFile = join(root, `script-${k}.json`);
    writeFileSync(scriptFile, JSON.stringify({ session: SID, ...script }));
    const out = [];
    const exits = [];
    const p = spawnServeRun({
      id: 1000 + k,
      program: bin,
      cwd: root,
      env: { PATH: process.env.PATH, FAKE_OC_LOG: log, FAKE_OC_SCRIPT: scriptFile },
      prompt: "go",
      level: "write",
      maxTurns: 30,
      hub: null,
      ...opts,
    });
    procs.push(p);
    p.onData((c) => out.push(c));
    p.onExit((e) => exits.push(e));
    const requests = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.method) : []);
    return { p, exits, requests, lines: () => out.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)), start: () => (existsSync(log) ? JSON.parse(readFileSync(log, "utf8").split("\n")[0]) : null) };
  }
  async function until(fn, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const errors = (r) => r.lines().filter((l) => l.type === "gitwand/error");

  it("a server that never listens ends the run with one error line and one exit", async () => {
    const r = run({ listen: false }, { listenTimeoutMs: 300 });
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 100));
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "serverStart", text: "OpenCode's server did not start within 1 s." }]);
    expect(r.exits).toEqual([{ exitCode: null }]);
  });

  it("a server that exits first: stopped before it was ready", async () => {
    const r = run({ exitEarly: true });
    await until(() => r.exits.length, "exit");
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "serverStart", text: "OpenCode's server stopped before it was ready." }]);
    expect(r.exits).toHaveLength(1);
  });

  it("a refused event stream: nothing created, one error line", async () => {
    const r = run({ refuseEvents: true });
    await until(() => r.exits.length, "exit", 5000);
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "serverStart", text: "GitWand could not follow OpenCode's events." }]);
    expect(r.requests().some((q) => q.path === "/api/session")).toBe(false);
    expect(r.exits).toHaveLength(1);
  });

  it.each([
    [200, EVENTS_LOST],
    [500, "boom"],
  ])("the stream lost while the session opens (create %i): one error line, no prompt, one exit", async (createStatus, text) => {
    const r = run({ dropEventsOnCreate: true, createDelayMs: 1500, ...(createStatus === 500 ? { createStatus } : {}) });
    await until(() => r.exits.length, "exit", 6000);
    await new Promise((x) => setTimeout(x, 100));
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "serverStart", text }]);
    expect(r.requests().some((q) => q.path.endsWith("/prompt"))).toBe(false);
    expect(r.exits).toHaveLength(1);
  });

  it("events before the session is known are replayed after the session line; other sessions are dropped", async () => {
    const r = run({ onCreate: [evt("session.text.ended", { text: "early" }), { type: "session.text.ended", data: { sessionID: "ses_Other", text: "theirs" } }] });
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the turn");
    const types = r.lines().map((l) => l.data?.text ?? l.type);
    expect(types.slice(0, 4)).toEqual(["gitwand/agent", "gitwand/session", "early", "gitwand/user"]);
    expect(types).not.toContain("theirs");
    expect(r.start()).toMatchObject({ disableProjectConfig: "1", hasPassword: true });
    expect(JSON.stringify(r.lines())).not.toContain("Basic ");
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("the stream reconnects once, then a second end ends the run once", async () => {
    const r = run({ turns: [[evt("session.execution.started"), { closeStreams: true }, { delayMs: 700 }, evt("session.text.ended", { text: "after reconnect" }), evt("session.execution.succeeded")], [{ closeStreams: true }]] });
    await until(() => r.lines().some((l) => l.data?.text === "after reconnect"), "an event after the reconnect");
    expect(r.requests().filter((q) => q.path === "/api/event")).toHaveLength(2);
    // The next turn closes the stream again: the run ends, once.
    await r.p.send("again");
    await until(() => r.exits.length, "exit", 5000);
    await new Promise((x) => setTimeout(x, 100));
    expect(r.exits).toEqual([{ exitCode: null }]);
  });

  it("a refused prompt is an error line, and the run waits at your turn", async () => {
    const r = run({ promptStatus: 500 });
    await until(() => errors(r).length, "the error");
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "prompt", text: "refused" }]);
    expect(r.exits).toHaveLength(0);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("without a hub, a permission is rejected: nobody answered", async () => {
    const r = run({ turns: [[evt("session.execution.started"), ask, { waitReply: true }, evt("session.execution.succeeded")]] });
    await until(() => r.lines().some((l) => l.type === "gitwand/denied"), "the denial");
    expect(r.lines()).toContainEqual({ type: "gitwand/denied", toolId: "call_1", tool: "edit", reason: "Nobody answered in GitWand." });
    expect(r.requests().find((q) => q.path.endsWith("/reply")).body).toEqual({ decision: "reject", message: "Nobody answered in GitWand." });
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("allow on the card replies once, never always; OpenCode's own replied event changes nothing", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const r = run({ turns: [[evt("session.execution.started"), ask, { waitReply: true }, evt("session.execution.succeeded")]] }, { hub });
    const card = await until(() => hub.pending()[0], "the card");
    expect(card.summary.text).toBe("a.txt");
    expect(hub.answerCommand(card.requestId, "allow")).toBe("answered");
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the turn end");
    expect(r.requests().filter((q) => q.path.endsWith("/reply")).map((q) => q.body)).toEqual([{ decision: "once" }]);
    expect(r.lines().some((l) => l.type === "gitwand/denied")).toBe(false);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("stop interrupts, releases the card and ends once; a follow-up after it is refused", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const r = run({ turns: [[evt("session.execution.started"), ask, { waitReply: true }, evt("session.execution.succeeded")]] }, { hub });
    await until(() => hub.pending().length, "the card");
    const pid = r.start().pid;
    await r.p.kill();
    expect(hub.pending()).toEqual([]);
    expect(r.requests().some((q) => q.path === `/api/session/${SID}/interrupt`)).toBe(true);
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 100));
    expect(r.exits).toEqual([{ exitCode: null }]);
    expect(errors(r)).toEqual([]);
    await expect(r.p.send("late")).rejects.toThrow("The run has ended.");
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "the server gone");
  });

  it("stop while the session opens: no session line, no prompt, one exit", async () => {
    // The server outlives the hang-up for 500 ms and answers the create inside it.
    const r = run({ ignoreHup: true, createDelayMs: 300 });
    await until(() => r.requests().some((q) => q.method === "POST" && q.path === "/api/session"), "the create call");
    await r.p.kill();
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 600));
    expect(r.requests().some((q) => q.path.endsWith("/prompt"))).toBe(false);
    expect(r.lines().some((l) => l.type === "gitwand/session")).toBe(false);
    expect(errors(r)).toEqual([]);
    expect(r.exits).toEqual([{ exitCode: null }]);
  });

  it("a driver failure while handling an event ends the run with DRIVER_FAILED, once", async () => {
    let thrown = 0;
    const r = run({}, { testHooks: { beforeEvent: (data) => data.includes("session.text.ended") && (thrown++, true) && boom() } });
    function boom() {
      throw new Error("injected");
    }
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 100));
    expect(thrown).toBe(1);
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "serverStart", text: DRIVER_FAILED }]);
    expect(r.exits).toEqual([{ exitCode: null }]);
  });

  it.each([
    ["ignored", { ignoreInterrupt: true }],
    ["refused", { interruptStatus: 500 }],
  ])("a turn past its limit whose interrupt is %s ends the run: one error line, one exit", async (_, script) => {
    const r = run({ ...script, turns: [[evt("session.execution.started"), evt("session.step.started"), evt("session.step.started"), { delayMs: 4000 }, evt("session.execution.succeeded")]] }, { maxTurns: 1, limitEndWaitMs: 500 });
    await until(() => r.exits.length, "exit", 3000);
    await new Promise((x) => setTimeout(x, 100));
    expect(r.requests().some((q) => q.path === `/api/session/${SID}/interrupt`)).toBe(true);
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "limit", text: LIMIT_NOT_STOPPED }]);
    expect(r.exits).toHaveLength(1);
    await expect(r.p.send("more")).rejects.toThrow("The run has ended.");
  });

  it("after the limit marker, the turn's usage still passes; its other events do not", async () => {
    const r = run({ turns: [[evt("session.execution.started"), evt("session.step.started"), { batch: [evt("session.step.started"), evt("session.text.ended", { text: "dropped" }), evt("session.usage.updated", { cost: 0.5, tokens: { input: 7 } })] }, { delayMs: 200 }, evt("session.text.ended", { text: "never" })]] }, { maxTurns: 1 });
    await until(() => r.requests().some((q) => q.path.endsWith("/interrupt")), "the interrupt");
    await until(() => r.lines().some((l) => l.type === "session.usage.updated"), "the usage");
    await new Promise((x) => setTimeout(x, 300));
    expect(r.lines().some((l) => l.data?.text === "dropped" || l.data?.text === "never")).toBe(false);
    expect(errors(r)).toEqual([]);
    // the interrupted end cleared the turn
    await r.p.send("next");
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("after a reconnect the session status decides: idle frees the turn, busy keeps it, unreadable ends the run", async () => {
    // idle: the end went with the old stream
    let r = run({ turns: [[evt("session.execution.started"), { closeStreams: true }, evt("session.execution.succeeded")]] }, { followUpWaitMs: 300 });
    await until(() => r.requests().some((q) => q.path === "/api/session/active"), "the status");
    // the view learns the turn is over: one idle line, read as the turn's end
    await until(() => r.lines().some((l) => l.type === "gitwand/idle"), "the idle line");
    expect(r.lines().filter((l) => l.type === "gitwand/idle")).toEqual([{ type: "gitwand/idle" }]);
    await until(async () => {
      try {
        await r.p.send("again");
        return true;
      } catch {
        return false;
      }
    }, "the follow-up", 3000);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
    // busy: still working
    r = run({ turns: [[evt("session.execution.started"), { closeStreams: true }, { delayMs: 3000 }, evt("session.execution.succeeded")]] }, { followUpWaitMs: 300 });
    await until(() => r.requests().some((q) => q.path === "/api/session/active"), "the status");
    await new Promise((x) => setTimeout(x, 100));
    await expect(r.p.send("again")).rejects.toThrow("The run is still working on its turn.");
    await r.p.kill();
    await until(() => r.exits.length, "exit");
    // unreadable: the run ends rather than wait forever
    r = run({ activeStatus: 500, turns: [[evt("session.execution.started"), { closeStreams: true }, { delayMs: 3000 }]] });
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 100));
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "events", text: STATUS_LOST }]);
    expect(r.exits).toHaveLength(1);
  }, 20_000);

  it("a stale idle status leaves a turn started while it was asked: busy stays, no idle line", async () => {
    const r = run(
      { staleIdleAfterPrompts: 2, turns: [[evt("session.execution.started"), evt("session.execution.succeeded"), { delayMs: 50 }, { closeStreams: true }], [evt("session.execution.started"), { delayMs: 4000 }]] },
      { followUpWaitMs: 300 },
    );
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the first turn");
    await until(() => r.requests().some((q) => q.path === "/api/session/active"), "the status");
    await r.p.send("next");
    await until(() => r.requests().filter((q) => q.path.endsWith("/prompt")).length === 2, "the second prompt");
    await new Promise((x) => setTimeout(x, 300));
    await expect(r.p.send("third")).rejects.toThrow("The run is still working on its turn.");
    expect(r.lines().some((l) => l.type === "gitwand/idle")).toBe(false);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  }, 15_000);

  it("a status read that overtakes a follow-up's prompt leaves that turn busy, no idle line", async () => {
    const r = run({ holdPromptForStatus: 2, turns: [[evt("session.execution.started"), evt("session.execution.succeeded")]] }, { followUpWaitMs: 300 });
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the first turn");
    const follow = r.p.send("next");
    await until(() => r.requests().some((q) => q.path === "/api/session/active"), "the status");
    await follow;
    await new Promise((x) => setTimeout(x, 200));
    await expect(r.p.send("third")).rejects.toThrow("The run is still working on its turn.");
    expect(r.lines().some((l) => l.type === "gitwand/idle")).toBe(false);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  }, 15_000);

  it("stop while the prompt is being sent: no error line, one exit", async () => {
    const r = run({ promptUntilInterrupt: true, promptStatus: 500, interruptDelayMs: 600 });
    await until(() => r.requests().some((q) => q.path.endsWith("/prompt")), "the prompt");
    await r.p.kill();
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 200));
    expect(errors(r)).toEqual([]);
    expect(r.exits).toHaveLength(1);
  });

  it("a permission of another session (a subagent's) is rejected at once: no card, a denied line", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const child = { type: "permission.asked", data: { sessionID: "ses_Child0001", id: "per_Kid1", action: "edit", resources: ["b.txt"], source: { type: "tool", messageID: "msg_k", id: "call_k" } } };
    const r = run({ turns: [[evt("session.execution.started"), child, { delayMs: 300 }, evt("session.execution.succeeded")]] }, { hub });
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the turn end");
    await until(() => r.lines().some((l) => l.type === "gitwand/denied"), "the denial");
    expect(r.requests().find((q) => q.path === "/api/session/ses_Child0001/permission/per_Kid1/reply").body).toEqual({ decision: "reject", message: FOREIGN_SESSION });
    expect(r.lines().filter((l) => l.type === "gitwand/denied")).toEqual([{ type: "gitwand/denied", toolId: "msg_k:call_k", tool: "edit", reason: FOREIGN_SESSION }]);
    expect(hub.pending()).toEqual([]);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("a permission of another session that cannot be answered (odd id) ends the run, visibly", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const odd = { type: "permission.asked", data: { sessionID: "ses_../x", id: "per_Kid2", action: "edit" } };
    const r = run({ turns: [[evt("session.execution.started"), odd, { delayMs: 3000 }, evt("session.execution.succeeded")]] }, { hub });
    await until(() => r.exits.length, "exit");
    await new Promise((x) => setTimeout(x, 100));
    expect(r.lines()).toContainEqual({ type: "gitwand/denied", toolId: null, tool: "edit", reason: BAD_REQUEST_ID });
    expect(errors(r)).toEqual([{ type: "gitwand/error", code: "permission", text: FOREIGN_UNANSWERED }]);
    expect(r.requests().some((q) => q.path.includes("ses_.."))).toBe(false);
    expect(hub.pending()).toEqual([]);
    expect(r.exits).toHaveLength(1);
  });

  it("a permission.replied before its permission.asked: no card, no reply", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const r = run({ turns: [[evt("session.execution.started"), { otherReplies: "per_Ask1" }, ask, { delayMs: 200 }, evt("session.execution.succeeded")]] }, { hub });
    await until(() => r.lines().some((l) => l.type === "session.execution.succeeded"), "the turn end");
    expect(hub.pending()).toEqual([]);
    expect(r.requests().some((q) => q.path.endsWith("/reply"))).toBe(false);
    expect(r.lines().some((l) => l.type === "gitwand/denied")).toBe(false);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });

  it("a permission after the step-limit marker: a silent reject, no card, no denied line", async () => {
    const hub = createDevPermissionHub(() => {});
    hub.attach();
    const r = run({ turns: [[evt("session.execution.started"), evt("session.step.started"), { batch: [evt("session.step.started"), ask] }, { waitReply: true }, evt("session.execution.succeeded")]] }, { hub, maxTurns: 1 });
    await until(() => r.requests().some((q) => q.path.endsWith("/reply")), "the reply");
    expect(r.requests().find((q) => q.path.endsWith("/reply")).body).toEqual({ decision: "reject", message: "Nobody answered in GitWand." });
    expect(hub.pending()).toEqual([]);
    expect(r.lines()).toContainEqual({ type: "gitwand/limit", limit: "turns", max: 1 });
    expect(r.lines().some((l) => l.type === "gitwand/denied")).toBe(false);
    await r.p.kill();
    await until(() => r.exits.length, "exit");
  });
});
