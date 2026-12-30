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
import { pruneEnded, replayData, replayPush } from "../../dev-terminal-sessions.mjs";
import { escapesToEndTurn, terminalResumeArgs } from "../../dev-runs.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

const posix = process.platform !== "win32";

const probe = (args) => {
  const r = runProbe("terminal", args);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.value;
};

const devState = (chunks) => chunks.reduce(replayPush, { text: "", bytes: 0 });
const devFold = (chunks) => devState(chunks).text;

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
  // No `\n` in the window: the cut moves to the first ESC there, if any.
  "no newline, an ESC 1000 bytes after the cut: cut moves to the ESC": [
    "a".repeat(1100) + "\x1b[31m" + "b".repeat(MiB - 1005),
  ],
  "no newline, an ESC at offset 4095 past the cut: inside the window": [
    "a".repeat(100 + 4095) + "\x1b[0m" + "b".repeat(MiB - 4095 - 4),
  ],
  "no newline, an ESC at offset 4096 past the cut: outside the window, cut stays": [
    "a".repeat(100 + 4096) + "\x1b[0m" + "b".repeat(MiB - 4096 - 4),
  ],
  "an ESC before a newline in the window: the newline wins": [
    "a".repeat(110) + "\x1b[1m" + "c".repeat(10) + "\n" + "b".repeat(MiB - 36),
  ],
};

/** Streams that overflow the cap after setting or resetting private modes. */
const fill = "x".repeat(MiB);
const MODE_FIXTURES = {
  "bracketed paste, alt screen, hidden cursor": ["\x1b[?2004h\x1b[?1049h\x1b[?25l", fill],
  "several params in one sequence": ["\x1b[?1000;1006;1004h", fill],
  "a sequence split across chunks": ["\x1b[?10", "49", "h\x1b", "[?2004h", fill],
  // The first trim cuts inside the sequence (no ESC or `\n` to move to), the
  // second drops the rest of it: the tracker carries its state across.
  "a sequence split across two trims": ["\x1b[?2004h" + "x".repeat(MiB - 8), "abc", "y".repeat(10)],
  "set then reset": ["\x1b[?2004h\x1b[?1002h", "\x1b[?2004l\x1b[?1002l", fill],
  "a mode set after the cut is not in the prefix": ["\x1b[?1049h", fill, "\x1b[?2004h"],
  "a full reset clears them": ["\x1b[?2004h\x1bc", fill],
  "inside a DCS string: ignored": ["\x1bP\x1b[?2004h\x1b\\", fill],
  "a soft reset (DECSTR) resets 1, 6, 7, 25 only": ["\x1b[?1;6;2004;1049h\x1b[?7;25l", "\x1b[!p", fill],
  "a DCS ended by U+009C": ["\x1bPq\u009c\x1b[?2004h", fill],
  "a 0x9C continuation byte does not end a DCS": ["\x1bP\u071c\x1b[?2004h", fill],
};

describe("terminal replay buffer: Rust vs dev", () => {
  for (const [name, chunks] of Object.entries(BUFFER_FIXTURES)) {
    it(name, () => {
      const rust = probe({ action: "replay-buffer", chunks });
      expect(rust.text === devFold(chunks)).toBe(true);
      expect(rust.replay === replayData(devState(chunks))).toBe(true);
    });
  }
});

describe("terminal replay mode prefix: Rust vs dev", () => {
  for (const [name, chunks] of Object.entries(MODE_FIXTURES)) {
    it(name, () => {
      const rust = probe({ action: "replay-buffer", chunks });
      const dev = replayData(devState(chunks));
      // The prefix (what precedes the kept text) is short: compare it as text.
      expect(rust.replay.slice(0, rust.replay.length - rust.text.length)).toBe(dev.slice(0, dev.length - devFold(chunks).length));
      expect(rust.replay === dev).toBe(true);
    });
  }

  it("the prefixes are the expected ones", () => {
    const prefix = (chunks) => {
      const st = devState(chunks);
      return replayData(st).slice(0, -st.text.length);
    };
    expect(prefix(MODE_FIXTURES["bracketed paste, alt screen, hidden cursor"])).toBe("\x1b[?1049h\x1b[?25l\x1b[?2004h");
    expect(prefix(MODE_FIXTURES["a sequence split across chunks"])).toBe("\x1b[?1049h\x1b[?2004h");
    expect(prefix(MODE_FIXTURES["a sequence split across two trims"])).toBe("\x1b[?2004h");
    expect(prefix(MODE_FIXTURES["set then reset"])).toBe("");
    expect(prefix(MODE_FIXTURES["a soft reset (DECSTR) resets 1, 6, 7, 25 only"])).toBe("\x1b[?1049h\x1b[?2004h");
    expect(prefix(MODE_FIXTURES["a DCS ended by U+009C"])).toBe("\x1b[?2004h");
    expect(prefix(MODE_FIXTURES["a 0x9C continuation byte does not end a DCS"])).toBe("");
    expect(prefix(MODE_FIXTURES["a mode set after the cut is not in the prefix"])).toBe("\x1b[?1049h");
  });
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

it("the Esc sent before an agent's terminal is closed: Rust vs dev", () => {
  for (const kind of ["claude", "codex", "opencode", "vibe", "antigravity", "shell", "command"]) {
    expect(probe({ action: "escapes", kind }), kind).toBe(escapesToEndTurn(kind));
  }
});

describe("continuing a conversation: Rust vs dev", () => {
  const dev = (agent, resume) => {
    try {
      return terminalResumeArgs(agent, resume);
    } catch (err) {
      return err.message;
    }
  };
  for (const agent of ["claude", "codex", "opencode", "vibe", "antigravity", "zsh"]) {
    it(agent, () => {
      for (const resume of ["last", "", "0b1f2c3d-4e5f-6071", "ses_d393Aff", "ses_a b", "--yolo"]) {
        const r = runProbe("terminal", { action: "resume-args", agent, resume });
        expect(r.ok ? r.value : r.error, `${agent} ${resume}`).toEqual(dev(agent, resume));
      }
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

  const expected = () => ({
    listed: { cwd: dir, kind: "shell", alive: true, exitCode: null, cols: 80, rows: 24 },
    replayHasLine: true,
    events: ["replay"],
  });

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
        listed: e && { cwd: e.cwd, kind: e.kind, alive: e.alive, exitCode: e.exitCode, cols: e.cols, rows: e.rows },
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
    expect(probe({ action: "reattach", cwd: dir, line: "gw-rust-line" })).toEqual(expected());
  });

  it("dev: the same round trip gives the same answer", async () => {
    expect(await devReattach("gw-dev-line")).toEqual(expected());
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
