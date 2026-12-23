/**
 * What the dev-server's gate (`devRepoGate.mjs`) answers: a folder nobody
 * opened is refused on every route, before the route runs, and an opened one
 * reaches it as its canonical path.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv } from "./probe.mjs";
import { findDevServerRoutes } from "../../src/utils/commandRegistryParse.ts";
import { PENDING_ROUTES, STREAM_ROUTES } from "../../devRepoGate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../dev-server.mjs"), "utf-8");
/** The exempt routes too: what exempts them is another name than `cwd`. */
const GATED = findDevServerRoutes(source).filter((r) => !PENDING_ROUTES.has(r) && r !== "/api/image-proxy");

let box, opened, closed, dev;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

function initRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  writeFileSync(join(dir, "src/a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "-c", "commit.gpgsign=false", "commit", "-qm", "first");
  return dir;
}

beforeAll(async () => {
  box = mkdtempSync(join(realpathSync.native(tmpdir()), "gitwand-gate-"));
  opened = initRepo(join(box, "opened"));
  closed = initRepo(join(box, "closed"));
  mkdirSync(join(box, "home"));
  // A home of its own, no token: were the gate gone, a route would still reach
  // nothing of the user's.
  const env = isolatedEnv({ HOME: join(box, "home"), CLAUDE_CONFIG_DIR: join(box, "home"), GITWAND_DEV_OPEN_REPOS: opened });
  dev = await startDevServer({ inherit: false, env });
  // Asked first, where no route answers: were the query or the body let
  // through, the others must not run at all (some start an agent).
  const cwd = `cwd=${encodeURIComponent(closed)}`;
  for (const res of [await dev.fetch(`/api/no-such-route?${cwd}`), await post("/api/no-such-route", { cwd: closed })]) {
    if (res.status !== 400) throw new Error(`the gate let a closed folder through: ${await res.text()}`);
  }
});

afterAll(async () => {
  await dev?.stop();
  rmSync(box, { recursive: true, force: true });
});

const post = (route, body) =>
  dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

/** The status and the error of an answer, one event long for a stream. */
async function refusalOf(route, res) {
  const text = await res.text();
  if (!STREAM_ROUTES.has(route)) return { status: res.status, ...JSON.parse(text) };
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const [first, rest] = text.split("\n\n");
  expect(rest).toBe("");
  return { status: res.status, ...JSON.parse(first.replace("data: ", "")) };
}

describe("a folder nobody opened", () => {
  it("covers the routes", () => expect(GATED.length).toBeGreaterThanOrEqual(130));

  it.each(GATED)("%s refuses it, in the query and in the body", async (route) => {
    const want = { status: STREAM_ROUTES.has(route) ? 200 : 400, error: `repo-not-opened: ${closed}` };
    expect(await refusalOf(route, await dev.fetch(`${route}?${new URLSearchParams({ cwd: closed })}`))).toEqual(want);
    expect(await refusalOf(route, await post(route, { cwd: closed }))).toEqual(want);
  });

  it("is refused wherever it is given", async () => {
    const both = `/api/read-file?${new URLSearchParams({ cwd: closed })}`;
    expect((await post(both, { cwd: opened, path: "src/a.txt" })).status).toBe(400);
    // The first `cwd` is the one that is checked, and the only one left.
    const twice = await dev.fetch(`/api/git-file-count?cwd=${encodeURIComponent(opened)}&cwd=${encodeURIComponent(closed)}`);
    expect(twice.status).toBe(200);
    for (const cwd of ["", "  ", "relative", 3, [opened], join(box, "gone")]) {
      const res = await post("/api/read-file", { cwd, path: "src/a.txt" });
      expect(res.status, String(cwd)).toBe(400);
    }
    // A body on any method is read by some route: it is checked on all.
    const patch = await dev.fetch("/api/no-such-route", { method: "PATCH", body: JSON.stringify({ cwd: closed }) });
    expect(patch.status).toBe(400);
  });
});

describe("an opened folder", () => {
  it("reaches the route, once the gate has read the body", async () => {
    const res = await post("/api/read-file", { cwd: opened, path: "src/a.txt" });
    expect((await res.json()).content).toBe("a\n");
    expect((await dev.fetch(`/api/git-file-count?${new URLSearchParams({ cwd: opened })}`)).status).toBe(200);
  });

  it("reaches it as its canonical path", async () => {
    const link = join(box, "link");
    symlinkSync(opened, link);
    const list = await dev.fetch(`/api/git-worktree-list?${new URLSearchParams({ cwd: join(link, "src") })}`);
    expect((await list.json())[0].path).toBe(opened);
    const read = await post("/api/read-file", { cwd: link, path: "src/a.txt" });
    expect((await read.json()).content).toBe("a\n");
  });

  it("keeps a long text whole, however it is cut on the way", async () => {
    const content = "é€😀".repeat(200_000);
    expect((await post("/api/write-file", { cwd: opened, path: "long.txt", content })).status).toBe(200);
    expect(readFileSync(join(opened, "long.txt"), "utf-8") === content).toBe(true);
  });
});

it("a body that is not JSON is an answer, not a request left open", async () => {
  const res = await post("/api/read-file", "{ not json");
  expect({ status: res.status, ...(await res.json()) }).toEqual({ status: 400, error: "Invalid JSON body" });
});
