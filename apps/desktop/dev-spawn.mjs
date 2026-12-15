// Async child-process runner for the dev-server's `gh` / `claude` routes, in
// place of `spawnSync` (which froze the whole server for the child's lifetime).
// Shaped like `spawnSync`'s result so a route keeps its `r.error` / `r.status`
// branches: it never rejects.

import { spawn } from "node:child_process";

/**
 * Runs `bin args` and resolves `{ code, stdout, stderr, error? }` (stdout and
 * stderr as UTF-8 strings; `code` null on a signal or a failure to start).
 *  - a failure to start resolves with `error` set, as `spawnSync`'s `r.error`;
 *  - past `timeoutMs` (default 20 s; `Infinity` for none) the child gets SIGKILL and `error.code`
 *    is "ETIMEDOUT";
 *  - NB: `env` replaces the environment, whereas `gitSpawnInput`'s merges into it.
 *  - `input`, when given, is written to stdin; otherwise stdin is closed
 *    (Rust's `output()` does the same);
 *  - `env` REPLACES the environment, as `spawnSync`'s does (callers pass a
 *    full one); `cwd` defaults to the server's.
 */
export function spawnCapture(bin, args, { cwd, timeoutMs = 20_000, input, env } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        ...(env ? { env } : {}),
      });
    } catch (error) {
      resolvePromise({ code: null, stdout: "", stderr: "", error });
      return;
    }
    const out = [];
    const err = [];
    let settled = false;
    let timedOut = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = {
        code,
        stdout: Buffer.concat(out).toString("utf-8"),
        stderr: Buffer.concat(err).toString("utf-8"),
      };
      if (error) result.error = error;
      resolvePromise(result);
    };
    const timer = !Number.isFinite(timeoutMs) ? null : setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // Do not wait for the pipes: a grandchild may hold them open.
      const error = new Error(`spawn ${bin} ETIMEDOUT`);
      error.code = "ETIMEDOUT";
      finish(null, error);
    }, timeoutMs);
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => {
      if (!timedOut) finish(code);
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}
