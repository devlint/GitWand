/**
 * The dev-server's hook endpoint on the wire (Rust: `agent_hooks.rs`): the
 * request-line rules that need no token, the 2 s cut on a slow header sender,
 * and the origin check on the event stream. Dev-only (the token is private to
 * the process, so the authenticated paths are covered by `devHookOutcome`'s
 * unit tests); needs a port, so it runs with the parity suite.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { createConnection } from "node:net";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv } from "./probe.mjs";

let dev;

beforeAll(async () => {
  dev = await startDevServer({ env: isolatedEnv({ HOME: "/nonexistent-gw-home" }), inherit: false });
}, 30_000);

afterAll(async () => {
  await dev?.stop();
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
    await ok.body.cancel();
  });
});
