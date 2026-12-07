/**
 * Parity tests: the terminal replay buffer rule, the ended-list rule and a
 * detach / list / attach round trip (Rust `commands/terminal.rs` through the
 * parity probe's `terminal` command) vs `dev-terminal-sessions.mjs` and the
 * dev-server's `/api/terminal-*` routes.
 *
 * The round trip compares what both sides promise — the listed entry, that
 * the replay holds the line, the event types — not bytes: Rust runs `sh -l`,
 * node-pty `sh`, so prompts and echo differ.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneEnded, replayPush } from "../../dev-terminal-sessions.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

const posix = process.platform !== "win32";

const probe = (args) => {
  const r = runProbe("terminal", args);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.value;
};

const devFold = (chunks) => chunks.reduce(replayPush, { text: "", bytes: 0 }).text;

const MiB = 1 << 20;
const lines = (n, width) => Array.from({ length: n }, (_, i) => String(i).padStart(width - 1, "0") + "\n");

/** MiB + 100 bytes, so the cut is 100; one `\n` `offset` bytes after it. */
const nlAfterCut = (offset) => "a".repeat(100 + offset) + "\n" + "b".repeat(MiB - offset - 1);

const BUFFER_FIXTURES = {
  "1.5 MiB of x": ["x".repeat(MiB + MiB / 2)],
  "100-byte lines overflowing by 50": [lines(Math.floor(MiB / 100) + 1, 100).join("").slice(0, MiB + 50)],
  "the same in many chunks": lines(Math.floor(MiB / 100) + 1, 100),
  "1 MiB + 1 of é": ["é".repeat(MiB / 2 + 1)],
  "é across many chunks": Array.from({ length: 40 }, () => "é".repeat(MiB / 2 / 20)),
  "newline 1 byte after the cut": [
    "a".repeat(MiB + 5000 - 4000) + "\n" + "b".repeat(3999) + "c".repeat(MiB - 4000 - 1),
  ],
  "no newline in the window": ["a".repeat(2 * MiB)],
  "newline 100 bytes after the cut": ["a".repeat(MiB + 100) + "\n" + "b".repeat(MiB - 101)],
  // The cut is 100 (total MiB + 100); the window is [cut, cut + 4096).
  "newline at offset 4095 past the cut: inside the window, cut moves after it": [nlAfterCut(4095)],
  "newline at offset 4096 past the cut: outside the window, cut stays": [nlAfterCut(4096)],
  "newline at offset 4097 past the cut: outside the window, cut stays": [nlAfterCut(4097)],
  "emoji": ["😀".repeat(MiB / 4 + 3)],
  "under the cap": ["hello\n", "world"],
};

describe("terminal replay buffer: Rust vs dev", () => {
  for (const [name, chunks] of Object.entries(BUFFER_FIXTURES)) {
    it(name, () => {
      const rust = probe({ action: "replay-buffer", chunks }).text;
      expect(rust === devFold(chunks)).toBe(true);
    });
  }
});

describe("terminal ended list: Rust vs dev", () => {
  const fixtures = {
    "expired and fresh": [700, 300],
    "17 fresh": Array(17).fill(1),
    "empty": [],
    "expired among the excess": [900, ...Array(17).fill(5), 601],
    "exactly the ttl": [600, 599],
  };
  for (const [name, ages] of Object.entries(fixtures)) {
    it(name, () => {
      const { drop } = probe({ action: "prune-ended", ages });
      const now = 1_000_000_000;
      const ended = ages.map((age, i) => [i, now - age * 1000]);
      expect([...drop].sort((a, b) => a - b)).toEqual([...pruneEnded(ended, now)].sort((a, b) => a - b));
    });
  }
});

describe.skipIf(!posix)("terminal reattach: Rust vs dev-server", () => {
  let dev;
  let dir;
  const streams = [];

  beforeAll(async () => {
    dev = await startDevServer();
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-term-reattach-")));
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    const list = await dev.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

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
  const post = (route, body) =>
    dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const output = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");
  async function until(fn, what, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(30);
    }
  }

  const EXPECTED = {
    listed: { kind: "shell", alive: true, exitCode: null, cols: 80, rows: 24 },
    replayHasLine: true,
    events: ["replay"],
  };

  /** The round trip on the dev side, in the shape the probe answers. */
  async function devReattach(line) {
    const a = sse(`/api/terminal-open?cwd=${encodeURIComponent(dir)}&shell=/bin/sh&cols=80&rows=24`);
    let b;
    let id;
    try {
      ({ id } = await until(() => a.events[0], "the session id"));
      await post("/api/terminal-write", { id, data: `printf '%s\\n' ${line[0]}''${line.slice(1)}\n` });
      await until(() => output(a.events).includes(line), "the line");
      // Output quiet for 150 ms (capped at 3 s): a late prompt cannot land after the detach.
      const cap = Date.now() + 3_000;
      for (let n = -1; n !== a.events.length && Date.now() < cap; ) {
        n = a.events.length;
        await sleep(150);
      }
      a.close();
      await a.ended;
      await sleep(100);
      const e = (await dev.fetch("/api/terminal-list").then((r) => r.json())).find((s) => s.id === id);
      b = sse(`/api/terminal-attach?id=${id}`);
      // No event marks "nothing more is coming": a bounded collect.
      await sleep(300);
      b.close();
      const types = b.events.flatMap((ev) => ("replay" in ev ? ["replay"] : "chunk" in ev ? ["chunk"] : "eof" in ev ? ["exit"] : []));
      return {
        listed: e && { kind: e.kind, alive: e.alive, exitCode: e.exitCode, cols: e.cols, rows: e.rows },
        replayHasLine: b.events.some((ev) => ev.replay?.includes(line)),
        events: types,
      };
    } finally {
      a.close();
      b?.close();
      if (id !== undefined) await post("/api/terminal-close", { id }).catch(() => {});
    }
  }

  it("Rust: lists a detached session and replays it on attach", () => {
    expect(probe({ action: "reattach", cwd: dir, line: "gw-rust-line" })).toEqual(EXPECTED);
  });

  it("dev: the same round trip gives the same answer", async () => {
    expect(await devReattach("gw-dev-line")).toEqual(EXPECTED);
  });

  it("dev: an unknown id is an error", async () => {
    const s = sse("/api/terminal-attach?id=999999");
    await s.ended;
    expect(s.events).toEqual([{ error: "session not found" }]);
  });

  it("dev: an ended session is listed with its code, gone after an attach", async () => {
    const a = sse(`/api/terminal-open?cwd=${encodeURIComponent(dir)}&shell=/bin/sh&cols=80&rows=24`);
    const { id } = await until(() => a.events[0], "the session id");
    a.close();
    await a.ended;
    await sleep(100);
    await post("/api/terminal-write", { id, data: "exit 4\n" });
    const listed = async () => (await dev.fetch("/api/terminal-list").then((r) => r.json())).find((s) => s.id === id);
    expect(await until(async () => (await listed())?.alive === false && (await listed()), "ended entry")).toMatchObject({ alive: false, exitCode: 4 });
    const b = sse(`/api/terminal-attach?id=${id}`);
    await b.ended;
    expect(b.events.at(-1)).toEqual({ eof: true, code: 4 });
    expect(await listed()).toBeUndefined();
  });
});
