/**
 * How long a `teardown` may run: the same reading of `teardownTimeout` on both
 * backends, then the dev-server's stop over HTTP (Rust's own is tested in
 * `commands/terminal.rs`, `a_session_past_its_limit_is_stopped_and_says_so`).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devTeardownLimit } from "../../dev-worktree-service.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

describe("teardownTimeout", () => {
  it("is read the same way", () => {
    const values = ["120", "7.9", "0", "-3", "1e12", '"120"', "null", "[60]", "{}", "true"];
    const texts = [...values.map((v) => `{"worktree":{"teardownTimeout":${v}}}`), "", "not json", "[]", '{"worktree":3}'];
    for (const text of texts) {
      const rust = runProbe("terminal", { action: "teardown-limit", text });
      expect(rust.value, text).toBe(devTeardownLimit(text));
    }
  });
});

describe.skipIf(process.platform === "win32")("a teardown past its limit, on the dev-server", () => {
  let dev;
  let dir;
  let repo;
  let wt;
  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-teardown-limit-")));
    repo = join(dir, "repo");
    wt = join(dir, "wt");
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    mkdirSync(repo);
    git("init", "-q");
    writeFileSync(join(repo, ".gitwandrc"), JSON.stringify({ worktree: { teardown: "echo up; sleep 600", teardownTimeout: 1 } }));
    git("add", ".");
    git("commit", "-qm", "c");
    git("worktree", "add", "-q", "-b", "task/x", wt);
    // The trust store is under the home folder: never the user's.
    const home = join(dir, "home");
    mkdirSync(home);
    dev = await startDevServer({ env: { HOME: home, XDG_DATA_HOME: join(home, "data"), GITWAND_DEV_OPEN_REPOS: repo } });
  });
  afterAll(async () => {
    await dev?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("is stopped, and its exit says so", async () => {
    const post = (route, body) =>
      dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const { hash } = await post("/api/worktree-hooks-trust", { cwd: repo });
    await post("/api/worktree-hooks-trust-set", { cwd: repo, hash });

    const start = Date.now();
    const query = new URLSearchParams({ cwd: repo, path: wt, hook: "teardown", hash });
    // Read up to the exit: the page closes the stream, not the server.
    const res = await dev.fetch(`/api/worktree-run-hook?${query}`);
    let text = "";
    for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
      text += part;
      if (/"(eof|error)":[^\n]*\n\n$/.test(text)) break;
    }
    const events = text.split("\n\n").filter(Boolean).map((e) => JSON.parse(e.slice(6)));
    expect(events[0].error).toBeUndefined();
    // 5 s is the shortest limit.
    expect(events.at(-1)).toEqual({ eof: true, code: null, timedOutAfter: 5 });
    expect(Date.now() - start).toBeLessThan(9_000);
    expect(events.map((e) => e.chunk ?? "").join("")).toContain("up");
  }, 20_000);
});
