/**
 * Background runs: the pure parts of `commands/agent_runs.rs` against
 * `dev-runs.mjs` (Rust probe vs Node), and the dev-server's run routes on a
 * real repository with a linked worktree, driven by a fake `claude`.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity -- runs`
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProbe } from "./probe.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { authKind, claudeRunArgs, userMessageLine, lineSplitter, RUN_LINE_CAP } from "../../dev-runs.mjs";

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
    expect(info).toEqual({ installed: true, supported: true, login: "subscription" });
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
