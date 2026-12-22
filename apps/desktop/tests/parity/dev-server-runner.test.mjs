/** A run that is cut leaves no dev-server behind, though nothing calls `stop()`. */
import { expect, it } from "vitest";
import { spawn } from "node:child_process";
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
