/**
 * The address of `origin` may hold a password or a token anywhere: the
 * dev-server's Gitea routes refuse one they do not understand without
 * repeating it. The Rust side is tested beside each forge's own parser
 * (`*_origin_tests` in `src-tauri/src/commands/`).
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv } from "./probe.mjs";

let box, repo, dev;
const git = (...args) => execFileSync("git", args, { cwd: repo });

beforeAll(async () => {
  box = mkdtempSync(join(realpathSync.native(tmpdir()), "gitwand-origin-"));
  repo = join(box, "repo");
  mkdirSync(repo);
  mkdirSync(join(box, "home"));
  git("init", "-q");
  git("remote", "add", "origin", "x");
  // A closed port of this machine: were an address understood, nothing would be reached.
  dev = await startDevServer({
    inherit: false,
    env: isolatedEnv({
      HOME: join(box, "home"),
      GITWAND_DEV_OPEN_REPOS: repo,
      GITWAND_GITEA_TOKEN: "none",
      GITWAND_GITEA_BASE: "http://127.0.0.1:9",
    }),
  });
});

afterAll(async () => {
  await dev?.stop();
  rmSync(box, { recursive: true, force: true });
});

it.each(["https://user:s3cret@127.0.0.1:9/x", "https://127.0.0.1:9/?private_token=s3cret", "s3cret@127.0.0.1/x"])(
  "%s is not repeated",
  async (address) => {
    git("remote", "set-url", "origin", address);
    const res = await dev.fetch(`/api/gitea-list-prs?${new URLSearchParams({ cwd: repo })}`);
    expect({ status: res.status, ...(await res.json()) }).toEqual({
      status: 400,
      error: "The address of 'origin' has no host, owner and repository.",
    });
  },
);
