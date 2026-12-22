/** A run that is cut leaves no dev-server behind, though nothing calls `stop()`. */
import { expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { createConnection } from "node:net";
import { once } from "node:events";

const RUNNER = new URL("./dev-server-runner.mjs", import.meta.url).href;

const listens = (port) =>
  new Promise((resolve) => {
    const s = createConnection({ port, host: "127.0.0.1" });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });

it.each([true, false])("the dev-server ends with a killed worker (inherited environment: %s)", async (inherit) => {
  const script = `
    const { startDevServer } = await import(${JSON.stringify(RUNNER)});
    const dev = await startDevServer({ inherit: ${inherit}, env: { PATH: process.env.PATH } });
    console.log(JSON.stringify({ port: dev.port, pid: dev.pid }));
    setInterval(() => {}, 1000);`;
  const worker = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const { port, pid } = JSON.parse((await once(worker.stdout, "data")).toString());
  try {
    expect(await listens(port)).toBe(true);
    worker.kill("SIGKILL");
    await expect.poll(() => listens(port), { timeout: 5000 }).toBe(false);
  } finally {
    worker.kill("SIGKILL");
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

it.skipIf(process.platform === "win32")("what the dev-server starts does not inherit that order", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gw-runner-"));
  const out = join(cwd, "env.txt");
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  // git runs it for a status.
  writeFileSync(join(cwd, "monitor.sh"), `#!/bin/sh\nenv > '${out}'\n`, { mode: 0o755 });
  git("config", "core.fsmonitor", join(cwd, "monitor.sh"));
  const dev = await startDevServer();
  try {
    await dev.fetch(`/api/git-status?${new URLSearchParams({ cwd })}`);
    const env = readFileSync(out, "utf-8");
    expect(env).toContain("PATH=");
    expect(env).not.toContain("GITWAND_DEV_EXIT_WITH_STDIN");
  } finally {
    await dev.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
});
