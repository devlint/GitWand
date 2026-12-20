/**
 * Background runs: the pure parts of `commands/agent_runs.rs` against
 * `dev-runs.mjs` (Rust probe vs Node), and the dev-server's run routes on a
 * real repository with a linked worktree, driven by a fake `claude`.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity -- runs`
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProbe } from "./probe.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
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

describe.skipIf(!posix)("runs: dev-server Codex routes", () => {
  let dev;
  let root;
  let main;
  let task;
  let argvFile;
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
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_CODEX_ARGV: argvFile } });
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
    expect(() => parseAgent("opencode")).toThrow("cannot run in the background yet");
    expect(checkAgentLimits("vibe", 30, 2).maxBudgetUsd).toBe(2);
    expect(() => checkAgentLimits("codex", 30, 2)).toThrow("Codex takes no dollar limit.");
    expect(() => checkAgentSessionId("vibe", U)).not.toThrow();
    for (const bad of ["--resume", "abcdef12", "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4dd", "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4g"]) {
      expect(() => checkAgentSessionId("vibe", bad)).toThrow("session id is not valid");
    }
    expect(() => checkAgentSessionId("codex", "abcdef12")).not.toThrow();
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
