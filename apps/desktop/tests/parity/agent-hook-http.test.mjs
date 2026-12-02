/**
 * The dev-server's hook endpoint on the wire (Rust: `agent_hooks.rs`): the
 * request-line rules that need no token, the 2 s cut on a slow header sender,
 * and the origin check on the event stream. Dev-only (the token is private to
 * the process, so the authenticated paths are covered by `devHookOutcome`'s
 * unit tests); needs a port, so it runs with the parity suite.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { createConnection } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const reader = ok.body.getReader();
    let text = "";
    while (!/event: instance\ndata: [0-9a-f]+\n\n/.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toMatch(/event: instance\ndata: [0-9a-f]{16}\n\n/);
    await reader.cancel();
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
