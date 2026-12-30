/**
 * Parity: the Rust command and the dev-server route must REFUSE identically.
 *
 * Following the read-file precedent (this suite's structure copies
 * read-file.test.mjs): no test arms an auto-merge on a live PR; what is
 * checkable, and what has historically drifted, is whether the two backends
 * agree on failure. A repository with no forge remote is the cheapest way to
 * make both refuse for the same reason.
 *
 * `gh` and `glab` are stand-ins that answer what the real ones do there, and
 * write down how they were called; no keychain is read. Nothing of the machine
 * decides the outcome, so both sides must run the same command too.
 *
 * The two sides phrase the failure differently on purpose: Rust prefixes its
 * error ("gh pr merge --auto failed: ..."), the dev-server returns the bare
 * stderr, exactly like the two existing merge paths already do. What must
 * agree is that the forge CLI's own reason gets through.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

const REASON = "no git remotes found";

describe("parity: auto-merge refusal", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  let box, env, repo;

  beforeAll(async () => {
    box = mkdtempSync(join(realpathSync.native(tmpdir()), "gw-auto-merge-bin-"));
    for (const dir of ["home", "bin"]) mkdirSync(join(box, dir));
    for (const tool of ["gh", "glab"]) {
      const script = `#!/bin/sh
echo "${tool} $*" >> "${join(box, "calls")}"
if [ -z "$(git remote)" ]; then echo "${REASON}" >&2; exit 1; fi
`;
      writeFileSync(join(box, "bin", tool), script, { mode: 0o755 });
    }
    repo = mkTempRepo("gw-auto-merge-refusal-");
    // The dev-server would take a Homebrew CLI before the PATH's.
    env = isolatedEnv({
      HOME: join(box, "home"),
      PATH: `${join(box, "bin")}${delimiter}${process.env.PATH}`,
      GITWAND_DEV_OPEN_REPOS: repo,
      GITWAND_GH_BIN: join(box, "bin/gh"),
      GITWAND_GLAB_BIN: join(box, "bin/glab"),
      GITWAND_PROBE_NO_KEYCHAIN: "1",
    });
    dev = await startDevServer({ env, inherit: false });
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
    rmSync(box, { recursive: true, force: true });
  });

  /** What `ask` answered, and the forge commands it ran. */
  async function asked(ask) {
    rmSync(join(box, "calls"), { force: true });
    const { ok, error } = await ask();
    const calls = existsSync(join(box, "calls")) ? readFileSync(join(box, "calls"), "utf-8").trim().split("\n") : [];
    return { ok, error, calls };
  }

  it.each([
    ["enabling auto-merge", "gh-enable-auto-merge", { number: 1, method: "squash" }, "gh pr merge 1 --auto --squash"],
    ["disabling auto-merge", "gh-disable-auto-merge", { number: 1 }, "gh pr merge 1 --disable-auto"],
    ["enabling auto-merge on a GitLab MR", "gl-enable-auto-merge", { iid: 1, method: "merge" }, "glab mr merge 1 --when-pipeline-succeeds"],
    ["disabling auto-merge on a GitLab MR", "gl-disable-auto-merge", { iid: 1 }, "glab api -X POST projects/:fullpath/merge_requests/1/cancel_merge_when_pipeline_succeeds"],
  ])("both backends refuse %s with no forge remote", async (_, command, input, started) => {
    const args = { cwd: repo, ...input };
    const rust = await asked(() => runProbe(command, args, env, { inherit: false }));
    const node = await asked(async () => {
      const res = await dev.fetch(`/api/${command}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      return { ok: res.ok, error: (await res.json()).error };
    });
    for (const [side, answer] of Object.entries({ rust, node })) {
      expect(answer.ok, side).toBe(false);
      expect(answer.error, side).toContain(REASON);
      expect(answer.calls.at(-1), side).toContain(started);
    }
    // Before it, the dev-server also asks `gh` for its token.
    expect(rust.calls.at(-1)).toBe(node.calls.at(-1));
  });

  // Azure is intentionally absent from this suite. Every other az* command
  // in backend-pr.ts is desktop-only by design (`if (isTauri()) ...` else
  // throw AZURE_WEB_ONLY): Azure auth is an Entra device flow held in the
  // OS keychain, which dev-server.mjs (a plain Node process) cannot reach.
  // There is deliberately no second, dev-server-side implementation of the
  // Azure auto-complete calls to compare against, so there is nothing for a
  // parity test to pin here. Azure's coverage is the Rust-side unit tests
  // (`az_auto_complete_body_tests` in azure.rs) plus manual verification in
  // the packaged app, the only place this feature has ever run.
});
