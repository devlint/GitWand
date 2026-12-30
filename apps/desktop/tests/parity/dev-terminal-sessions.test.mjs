/**
 * The dev-server's terminal sessions over HTTP: a session outlives its SSE
 * stream, is listed, and re-attached with its buffer replayed first — the
 * dev:web side of terminal_list / terminal_attach (Rust: commands/terminal.rs).
 * Real PTYs running /bin/sh, against a spawned dev-server.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";

const posix = process.platform !== "win32";

/** Polls `fn` until it returns a truthy value. */
async function until(fn, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe.skipIf(!posix)("dev-server terminal sessions", () => {
  let dev;
  let dir;
  const streams = [];

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-term-sessions-")));
    // Fake agents: they write each byte they read to `<name>.got`.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const name of ["codex", "opencode", "vibe"]) {
      const script = `#!/bin/sh\nstty raw -echo; echo ready\nwhile c=$(head -c 1 | od -An -tx1) && [ -n "$c" ]; do echo $c >> "${dir}/${name}.got"; done\n`;
      writeFileSync(join(bin, name), script, { mode: 0o755 });
    }
    dev = await startDevServer({ env: { PATH: `${bin}:${process.env.PATH}` } });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    // Kills whatever is still live (sessions are no longer tied to streams).
    const list = await dev.fetch("/api/terminal-list").then((r) => r.json()).catch(() => []);
    for (const s of list) await post("/api/terminal-close", { id: s.id }).catch(() => {});
    await dev?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** An SSE stream: `events` fills as messages arrive; `ended` settles when it closes. */
  function sse(pathAndQuery, headers) {
    const ac = new AbortController();
    const events = [];
    const ended = (async () => {
      try {
        const res = await dev.fetch(pathAndQuery, { signal: ac.signal, headers });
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
  const list = () => dev.fetch("/api/terminal-list").then((r) => r.json());
  const listed = async (id) => (await list()).find((s) => s.id === id);
  const output = (events) => events.map((e) => e.replay ?? e.chunk ?? "").join("");

  /** Opens a /bin/sh session; resolves once its id arrived. */
  async function open(cols = 80, rows = 24) {
    const s = sse(`/api/terminal-open?cwd=${encodeURIComponent(dir)}&shell=/bin/sh&cols=${cols}&rows=${rows}`);
    const first = await until(() => s.events[0], "the session id");
    return { ...s, id: first.id };
  }

  /** Closes the stream and waits until the server dropped its sink: output then goes to the buffer only. */
  async function detach(session) {
    session.close();
    await session.ended;
    // The server sees the close asynchronously. Either way the output lands
    // in the buffer; the wait only keeps the exit test on the no-sink path.
    await new Promise((r) => setTimeout(r, 100));
  }

  // `echo a''b` prints `ab`: the echoed input never matches what we wait for.
  it("lists a detached session and replays its buffer, then streams live", async () => {
    const a = await open(90, 30);
    await post("/api/terminal-write", { id: a.id, data: "echo hel''lo\n" });
    await until(() => output(a.events).includes("hello"), "hello");
    await detach(a);

    expect(await listed(a.id)).toEqual({ id: a.id, cwd: dir, kind: "shell", alive: true, exitCode: null, cols: 90, rows: 30 });
    await post("/api/terminal-write", { id: a.id, data: "echo whi''le-detached\n" });
    await post("/api/terminal-resize", { id: a.id, cols: 100, rows: 40 });
    expect(await listed(a.id)).toMatchObject({ cols: 100, rows: 40 });
    // Output written while detached lands in the buffer.
    await new Promise((r) => setTimeout(r, 300));

    const b = sse(`/api/terminal-attach?id=${a.id}`);
    await until(() => b.events.length >= 2, "id and replay");
    expect(b.events[0]).toEqual({ id: a.id });
    expect(b.events[1].replay).toContain("hello");
    expect(b.events[1].replay).toContain("while-detached");

    await post("/api/terminal-write", { id: a.id, data: "echo li''ve\n" });
    await until(() => b.events.slice(2).some((e) => e.chunk?.includes("live")), "live chunk");
    await post("/api/terminal-write", { id: a.id, data: "exit 3\n" });
    await until(() => b.events.some((e) => e.eof), "eof");
    expect(b.events.at(-1)).toEqual({ eof: true, code: 3 });
    // Its exit reached a stream: not kept.
    expect(await listed(a.id)).toBeUndefined();
  });

  it("keeps a session that ends detached until one attach, then forgets it", async () => {
    const a = await open();
    await detach(a);
    await post("/api/terminal-write", { id: a.id, data: "echo by''e; exit 5\n" });
    const ended = await until(async () => {
      const e = await listed(a.id);
      return e?.alive === false && e;
    }, "ended entry");
    expect(ended).toMatchObject({ alive: false, exitCode: 5, kind: "shell", cwd: dir });

    const b = sse(`/api/terminal-attach?id=${a.id}`);
    await b.ended;
    expect(b.events.map((e) => Object.keys(e).sort())).toEqual([["id"], ["replay"], ["code", "eof"]]);
    expect(b.events[1].replay).toContain("bye");
    expect(b.events[2]).toEqual({ eof: true, code: 5 });
    expect(await listed(a.id)).toBeUndefined();
  });

  it("answers an unknown id with an error", async () => {
    const s = sse("/api/terminal-attach?id=999999");
    await s.ended;
    expect(s.events).toEqual([{ error: "session not found" }]);
  });

  it("closes an ended id", async () => {
    const a = await open();
    await detach(a);
    await post("/api/terminal-write", { id: a.id, data: "exit 0\n" });
    await until(async () => (await listed(a.id))?.alive === false, "ended entry");
    expect(await post("/api/terminal-close", { id: a.id })).toEqual({ ok: true });
    expect(await listed(a.id)).toBeUndefined();
  });

  it("stops a session but keeps it for its page: an exit with no code, even from a program that ignores the hang-up", async () => {
    const a = await open();
    await post("/api/terminal-write", { id: a.id, data: "trap '' HUP; echo rea''dy; while :; do sleep 1; done\n" });
    await until(() => output(a.events).includes("ready"), "ready");
    expect(await post("/api/terminal-stop", { id: a.id })).toEqual({ ok: true });
    await until(() => a.events.some((e) => e.eof), "eof");
    expect(a.events.at(-1)).toEqual({ eof: true, code: null });

    const b = await open();
    await detach(b);
    await post("/api/terminal-stop", { id: b.id });
    const ended = await until(async () => {
      const e = await listed(b.id);
      return e?.alive === false && e;
    }, "ended entry");
    expect(ended.exitCode).toBeNull();
    // An id already gone is not an error.
    expect(await post("/api/terminal-stop", { id: 999999 })).toEqual({ ok: true });
  });

  it("closing or stopping an agent whose turn would go on interrupts it first", async () => {
    for (const [agent, escapes] of [["codex", 1], ["opencode", 2], ["vibe", 0]]) {
      for (const way of ["terminal-close", "terminal-stop"]) {
        rmSync(join(dir, `${agent}.got`), { force: true });
        const s = sse(`/api/terminal-open?cwd=${encodeURIComponent(dir)}&agent=${agent}&cols=80&rows=24`);
        const { id } = await until(() => s.events[0], "id");
        await until(() => output(s.events).includes("ready"), `${agent} ready`);
        await post(`/api/${way}`, { id });
        await until(async () => !(await listed(id))?.alive, `${agent} ended`);
        const got = existsSync(join(dir, `${agent}.got`)) ? readFileSync(join(dir, `${agent}.got`), "utf8") : "";
        expect(got.split("\n").filter((l) => l.trim() === "1b").length, `${agent} ${way}`).toBe(escapes);
      }
    }
  });

  it("refuses to continue a conversation by an id it cannot check", async () => {
    const res = await dev.fetch(`/api/terminal-open?cwd=${encodeURIComponent(dir)}&agent=opencode&resume=--yolo`);
    expect(res.status).toBe(400);
    await res.body?.cancel();
  });

  it("gives the stream to the last page that attaches", async () => {
    const a = await open();
    const b = sse(`/api/terminal-attach?id=${a.id}`);
    await until(() => b.events[0], "attach id");
    // The first page's stream is ended by the server.
    await a.ended;
    const before = a.events.length;
    await post("/api/terminal-write", { id: a.id, data: "echo tw''o\n" });
    await until(() => output(b.events).includes("two"), "two on the second page");
    expect(a.events.length).toBe(before);
    await post("/api/terminal-close", { id: a.id });
    await until(async () => !(await listed(a.id)), "closed session gone");
  });

  it("refuses a cross-origin attach", async () => {
    const res = await dev.fetch("/api/terminal-attach?id=1", { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
    await res.body?.cancel();
  });

  it("refuses a cross-origin list (it names the sessions and their directories)", async () => {
    const res = await dev.fetch("/api/terminal-list", { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
    await res.body?.cancel();
    const other = await dev.fetch("/api/terminal-list", { headers: { Origin: "https://evil.example" } });
    expect(other.status).toBe(403);
    await other.body?.cancel();
  });
});
