/**
 * The dev-server's hook endpoint on the wire (Rust: `agent_hooks.rs`): the
 * request-line rules that need no token, the 2 s cut on a slow header sender,
 * and the origin check on the event stream. Dev-only (the token is private to
 * the process, so the authenticated paths are covered by `devHookOutcome`'s
 * unit tests); needs a port, so it runs with the parity suite.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devDecisionJson, devHookCommand } from "../../dev-agent-hooks.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv } from "./probe.mjs";

let dev;
let configDir = "";

beforeAll(async () => {
  configDir = mkdtempSync(join(tmpdir(), "gw-hook-http-"));
  dev = await startDevServer({
    env: isolatedEnv({ HOME: "/nonexistent-gw-home", CLAUDE_CONFIG_DIR: configDir }),
    inherit: false,
  });
}, 30_000);

afterAll(async () => {
  await dev?.stop();
  if (configDir) rmSync(configDir, { recursive: true, force: true });
});

/** Raw request: returns what the server wrote and how long the socket stayed open. */
function raw(text, { end = true, waitMs = 6000 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    let out = "";
    const s = createConnection({ port: dev.port, host: "127.0.0.1" }, () => {
      s.write(text);
      if (end) s.end();
    });
    s.on("data", (d) => (out += d.toString()));
    const done = () => resolve({ out, ms: Date.now() - start });
    s.on("close", done);
    s.on("error", done);
    setTimeout(() => {
      s.destroy();
      done();
    }, waitMs);
  });
}

describe("hook endpoint over HTTP", () => {
  it("answers by method and raw target before anything else", async () => {
    expect((await dev.fetch("/hook", { method: "GET" })).status).toBe(405);
    expect((await dev.fetch("/hook?x", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await dev.fetch("/hook", { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (await dev.fetch("/hook", { method: "POST", body: "{}", headers: { authorization: "Bearer nope" } })).status,
    ).toBe(401);
  });

  it("cuts a request whose headers are slower than 2 s", async () => {
    // The blank line never comes.
    const { ms } = await raw("POST /hook HTTP/1.1\r\nHost: x\r\nX-GitWand-Session: 1\r\n", { end: false });
    expect(ms).toBeGreaterThanOrEqual(1500);
    expect(ms).toBeLessThan(5000);
  }, 10_000);

  it("keeps the event stream behind the origin check", async () => {
    const foreign = await dev.fetch("/api/agent-hook-events", { headers: { Origin: "https://evil.example" } });
    expect(foreign.status).toBe(403);
    const ok = await dev.fetch("/api/agent-hook-events");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/event-stream");
    // The server instance comes first: a front that sees it change knows its
    // session ids are stale (dev-server restarted).
    const stream = sse(ok);
    try {
      const first = await stream.next("the first frame", () => true);
      expect(first.event).toBe("instance");
      expect(first.raw).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      await stream.close();
    }
  });
});

describe("claude hooks routes over HTTP", () => {
  it("install of a risky settings.json answers 500 and writes nothing", async () => {
    const text = '{"timeout": 1.0}';
    writeFileSync(join(configDir, "settings.json"), text);
    const res = await dev.fetch("/api/claude-hooks-install", { method: "POST" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "settings.json holds numbers or keys the dev server cannot rewrite exactly",
    });
    expect(readFileSync(join(configDir, "settings.json"), "utf8")).toBe(text);
    expect(readdirSync(configDir)).toEqual(["settings.json"]);
  });
});

describe("permission routes over HTTP", () => {
  const post = (route, body) =>
    dev.fetch(route, { method: "POST", ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) });

  it("attach, pending, answer, detach answer as the Tauri commands", async () => {
    expect((await post("/api/agent-permissions-attach")).status).toBe(200);
    const pending = await dev.fetch("/api/agent-permissions-pending");
    expect(await pending.json()).toEqual([]);
    const gone = await post("/api/agent-permission-answer", { requestId: "0".repeat(32), decision: "allow" });
    expect(await gone.json()).toBe("notPending");
    const bad = await post("/api/agent-permission-answer", { requestId: "x", decision: "maybe" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/unknown decision/);
    const junk = await dev.fetch("/api/agent-permission-answer", { method: "POST", body: "{ not json" });
    expect(junk.status).toBe(400);
    expect((await post("/api/agent-permissions-detach")).status).toBe(200);
  });

  it("takes the detach beacon a closing dev:web tab sends (the app's Origin, no or a text body)", async () => {
    // `navigator.sendBeacon` from the Vite page: a no-cors POST with the
    // page's Origin and Sec-Fetch-Site; text/plain when it carries data.
    const beacon = { Origin: "http://localhost:1420", "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "no-cors" };
    expect((await dev.fetch("/api/agent-permissions-detach", { method: "POST", headers: beacon })).status).toBe(200);
    const withText = await dev.fetch("/api/agent-permissions-detach", {
      method: "POST",
      headers: { ...beacon, "Content-Type": "text/plain;charset=UTF-8" },
      body: "",
    });
    expect(withText.status).toBe(200);
    // The same beacon from another page is refused.
    const foreign = { ...beacon, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" };
    expect((await dev.fetch("/api/agent-permissions-detach", { method: "POST", headers: foreign })).status).toBe(403);
  });

  it("refuses a foreign origin", async () => {
    for (const [route, method] of [
      ["/api/agent-permissions-attach", "POST"],
      ["/api/agent-permissions-detach", "POST"],
      ["/api/agent-permissions-pending", "GET"],
      ["/api/agent-permission-answer", "POST"],
    ]) {
      const res = await dev.fetch(route, { method, headers: { Origin: "https://evil.example" } });
      expect(res.status, route).toBe(403);
    }
  });
});

/** How long one wait of the end-to-end tests may take: well under the 20 s test timeout, so cleanup runs. */
const WAIT_MS = 8_000;

/** Resolves once `cond()` holds; rejects after `ms`, naming `what`. */
async function waitFor(what, cond, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = cond();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Reads an SSE response as it comes: `next(what, pred)` resolves with the
 * first frame matching `pred` that this reader has not handed out yet
 * (`{ event, raw, data }`: `raw` the data text, `data` it parsed as JSON when
 * it can be), and rejects after `WAIT_MS`.
 */
function sse(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = "";
  let used = 0;
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message";
        const data = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data.push(line.slice(6));
        }
        if (data.length === 0) continue;
        let parsed = data.join("\n");
        try {
          parsed = JSON.parse(parsed);
        } catch {
          // Not JSON (the instance id): kept as text.
        }
        frames.push({ event, raw: data.join("\n"), data: parsed });
      }
    }
  })().catch(() => {});
  return {
    async next(what, pred) {
      const k = await waitFor(what, () => {
        const i = frames.findIndex((f, j) => j >= used && pred(f));
        return i === -1 ? 0 : i + 1;
      });
      used = k;
      return frames[k - 1];
    },
    frames,
    close: () => reader.cancel().then(() => pump),
  };
}

const hasNohup = spawnSync("sh", ["-c", "command -v nohup"]).status === 0;

describe("a permission request end to end (dev PTY, real hook command, routes, event stream)", () => {
  const post = (route, body) =>
    dev.fetch(route, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
  const isPerm = (kind) => (f) => f.event === "permission" && f.data.kind === kind;

  /**
   * Opens the event stream and a dev PTY (`/bin/sh`), attaches, runs `body`,
   * and always detaches and closes both, even when a wait timed out.
   */
  async function withSession(body) {
    const cwd = mkdtempSync(join(tmpdir(), "gw-perm-e2e-"));
    let events = null;
    let term = null;
    try {
      events = sse(await dev.fetch("/api/agent-hook-events"));
      term = sse(
        await dev.fetch(`/api/terminal-open?cwd=${encodeURIComponent(cwd)}&shell=/bin/sh&cols=200&rows=50`),
      );
      const id = (await term.next("the PTY id", (f) => typeof f.data?.id === "number")).data.id;
      expect((await post("/api/agent-permissions-attach")).status).toBe(200);
      // The hook runs under `sh -c`, as Claude Code runs it (its `exit 0` must
      // not end the PTY's shell). The marker is computed by the shell, so the
      // PTY's echo of the line never matches it.
      const hook = devHookCommand("PermissionRequest");
      expect(hook).not.toContain("'");
      const run = (prefix = "") =>
        post("/api/terminal-write", {
          id,
          data: `printf '%s' '{"tool_name":"Bash","tool_input":{"command":"ls"}}' | ${prefix}sh -c '${hook}'; echo HOOK_$((1+1))DONE\n`,
        });
      const output = () => term.frames.map((f) => f.data?.chunk ?? "").join("");
      await body({ id, events, run, output });
    } finally {
      // Each step on its own: a failed one must not skip the next.
      await post("/api/agent-permissions-detach").catch((err) =>
        console.warn("[agent-hook-http] detach in cleanup failed; the next test may see this one attached", err),
      );
      await term?.close().catch(() => {});
      await events?.close().catch(() => {});
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it("held, shown on the stream, allowed through the route, the hook prints the decision", async () => {
    await withSession(async ({ id, events, run, output }) => {
      await run();
      const status = await events.next(
        "the PermissionRequest status frame",
        (f) => f.event === "message" && f.data?.event === "PermissionRequest",
      );
      expect(status.data).toEqual({ sessionId: id, event: "PermissionRequest", toolName: "Bash", message: "Bash: ls" });
      const added = await events.next("the added frame", isPerm("added"));
      expect(added.data.request).toMatchObject({ sessionId: id, toolName: "Bash", summary: { text: "ls" } });
      const pending = await (await dev.fetch("/api/agent-permissions-pending")).json();
      expect(pending.map((r) => r.requestId)).toEqual([added.data.request.requestId]);

      const answer = await post("/api/agent-permission-answer", {
        requestId: added.data.request.requestId,
        decision: "allow",
      });
      expect(await answer.json()).toBe("answered");
      expect((await events.next("the resolved frame", isPerm("resolved"))).data).toEqual({
        kind: "resolved",
        requestId: added.data.request.requestId,
        by: "gitwand",
      });
      // The hook printed the decision Claude would read, then exited.
      await waitFor("the hook to finish", () => output().includes("HOOK_2DONE"));
      expect(output()).toContain(devDecisionJson("allow"));
    });
  });

  // Closing the PTY hangs its processes up, and a killed hook reads as
  // `terminal` (client gone); under nohup the hook outlives the PTY, so what
  // releases it is the PTY's exit.
  it.skipIf(!hasNohup)("a PTY exit releases a held request as `exited`", async () => {
    await withSession(async ({ id, events, run }) => {
      await run("nohup ");
      const held = await events.next("the added frame", isPerm("added"));
      expect((await post("/api/terminal-close", { id })).status).toBe(200);
      expect((await events.next("the resolved frame", isPerm("resolved"))).data).toEqual({
        kind: "resolved",
        requestId: held.data.request.requestId,
        by: "exited",
      });
    });
  });

  it("refuses an answer body over 64 KiB with 413", async () => {
    const res = await post("/api/agent-permission-answer", {
      requestId: "0".repeat(32),
      decision: "deny",
      reason: "x".repeat(64 * 1024),
    });
    expect(res.status).toBe(413);
  });
});
