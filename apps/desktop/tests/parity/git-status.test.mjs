/**
 * Parity tests — `git_status` (Rust) vs `/api/git-status` (Node dev-server).
 *
 * Run : `pnpm --filter @gitwand/desktop test:parity`
 *
 * Prérequis : avoir compilé le probe Rust au moins une fois
 *   cargo build --example parity-probe
 * (cf. README.md dans ce dossier).
 *
 * Portée :
 *  - fixture clean  → section `branch` + arbre vide partout
 *  - fixture dirty  → staged + unstaged + untracked non-triviaux
 *  - upstream supprimé sur le remote → pas d'upstream, pas de branche distante
 *
 * Les deux backends sont interrogés sur le *même* repo temporaire déterministe.
 * On s'attend à une égalité structurelle après normalisation (camelCase).
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureClean, fixtureDirty, fixtureGoneUpstream } from "./fixtures.mjs";

describe("parity: git-status", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  it("fixtureClean → arbre propre, branch main, pas de fichiers", async () => {
    const cwd = fixtureClean();
    await assertParity(dev, {
      command: "git-status",
      args: { cwd },
      httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
    });
  });

  it("fixtureDirty → staged + unstaged + untracked cohabitent", async () => {
    const cwd = fixtureDirty();
    const { rust, node } = await assertParity(dev, {
      command: "git-status",
      args: { cwd },
      httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
    });

    // Issue #181 : un dossier jamais stagé doit remonter fichier par fichier,
    // et non comme une entrée `newdir/` unique. La parité seule ne suffit pas
    // ici : les deux backends pourraient être d'accord et tous les deux faux.
    for (const side of [rust, node]) {
      expect(side.untracked).toContain("newdir/e.txt");
      expect(side.untracked).toContain("newdir/sub/f.txt");
      expect(side.untracked).not.toContain("newdir/");
    }
  });

  it("upstream supprimé → pas d'upstream, pas de branche distante", async () => {
    const cwd = fixtureGoneUpstream();
    const { rust, node } = await assertParity(dev, {
      command: "git-status",
      args: { cwd },
      httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
    });
    // Sinon la puce remote du workspace lit 0/0 comme « à jour ».
    for (const side of [rust, node]) {
      expect(side.remote).toBeNull();
      expect(side.remoteBranchExists).toBe(false);
    }
  });

  // `gh pr checkout` d'un fork écrit une adresse à la place d'un nom.
  it("une branche liée à une adresse le dit, pas une branche liée à un remote", async () => {
    const cwd = fixtureClean();
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf-8" });
    git("remote", "add", "origin", "https://example.invalid/a.git");
    const address = "https://example.invalid/fork.git";
    const read = async () => {
      const { rust, node } = await assertParity(dev, {
        command: "git-status",
        args: { cwd },
        httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(node.pushToAddress).toBe(rust.pushToAddress);
      // The app reads it through libgit2.
      expect(runProbe("git-status-fast", { cwd }).value.push_to_address).toBe(rust.pushToAddress);
      return rust.pushToAddress;
    };
    expect(await read()).toBe(false);
    for (const key of ["branch.main.remote", "remote.pushDefault", "branch.main.pushRemote"]) {
      for (const [value, expected] of [[address, true], [".", false], ["origin", false], ["mine", false], ["../fork.git", true], ["", false]]) {
        git("config", key, value);
        expect(await read(), `${key} ${value}`).toBe(expected);
      }
      git("config", "--unset", key);
    }
  }, 60_000); // 19 states, two probes each

  it("un nom sans remote est une adresse si git en fait une, sans process de plus sinon", async () => {
    const cwd = fixtureClean();
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf-8" });
    git("remote", "add", "origin", "https://example.invalid/a.git");
    const trace = `${cwd}.trace`;
    const read = async () => {
      const { rust, node } = await assertParity(dev, {
        command: "git-status",
        args: { cwd },
        httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
      });
      rmSync(trace, { force: true });
      // The app's own status, and the git commands it starts.
      const fast = runProbe("git-status-fast", { cwd }, { GIT_TRACE: trace }).value.push_to_address;
      expect([node.pushToAddress, fast]).toEqual([rust.pushToAddress, rust.pushToAddress]);
      const started = readFileSync(trace, "utf-8").split("\n").filter((l) => l.includes("built-in: git "));
      return { address: fast, processes: started.length };
    };
    const ordinary = await read();
    expect(ordinary.address).toBe(false);
    git("config", "remote.pushDefault", "origin");
    expect(await read()).toEqual(ordinary);
    git("config", "remote.pushDefault", "https://example.invalid/f.git");
    expect(await read()).toEqual({ ...ordinary, address: true });
    // Only for the plain name of no remote: one more.
    git("config", "remote.pushDefault", "mine");
    const one = ordinary.processes + 1;
    expect(await read()).toEqual({ address: false, processes: one });
    git("config", "url.https://example.invalid/.insteadOf", "mine");
    expect(await read()).toEqual({ address: true, processes: one });
    git("config", "--unset", "url.https://example.invalid/.insteadOf");
    git("config", "url.https://example.invalid/.pushInsteadOf", "mine");
    expect((await read()).address).toBe(true);
    git("config", "--unset", "url.https://example.invalid/.pushInsteadOf");
    git("init", "-q", "mine");
    expect((await read()).address).toBe(true);
    rmSync(trace, { force: true });
  }, 60_000);
});
