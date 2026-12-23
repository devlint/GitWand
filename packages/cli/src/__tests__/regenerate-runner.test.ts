/**
 * accuracy lot D — Tier de régénération, exécuteur CLI.
 *
 * Tout sur de vrais dépôts git temporaires ET de vrais binaires
 * npm/pnpm/composer/cargo quand ils sont disponibles sur la machine qui
 * lance les tests (`describe.skipIf` par écosystème absent) — jamais de
 * mock de la couche git ni des installeurs eux-mêmes, conformément aux
 * contraintes du repo.
 *
 * Rappel important sur les commandes du registre v1 (`packages/core`) :
 * elles sont volontairement des commandes "lockfile-only" qui METTENT À
 * JOUR un lockfile existant plutôt que d'en créer un depuis rien (c'est
 * particulièrement vrai pour `composer update --lock` qui échoue s'il n'y
 * a aucun `composer.lock` préexistant, et pour `cargo generate-lockfile`
 * qui exige un crate valide avec `src/main.rs`/`src/lib.rs`). Les repos de
 * test committent donc systématiquement un état HEAD valide et complet —
 * exactement le rôle que joue le `git worktree add --detach <tmp> HEAD`
 * en production : le worktree jetable démarre du dernier état connu-bon,
 * seules les "sources de vérité" (`package.json`…) sont écrasées par leur
 * contenu résolu en pass 1.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REGEN_ECOSYSTEMS, type RegenEcosystem } from "@gitwand/core";

import {
  runRegeneration,
  isToolchainAvailable,
  isOffline,
  validateRegeneratedContent,
  loadGitwandrcRegenerateFlag,
} from "../regenerate-runner.js";

// Environnement git HERMÉTIQUE — même raison que merge-context-detect.test.ts :
// sans ça, la config globale/système de la machine hôte (hooksPath, signature
// GPG, éditeur…) peut faire pendre `git worktree add`/`git commit` jusqu'au
// timeout du test.
const HERMETIC_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GIT_PAGER: "cat",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: HERMETIC_GIT_ENV,
    timeout: 10_000,
  });
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "t@t.t"]);
  git(cwd, ["config", "user.name", "t"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "core.hooksPath", "/dev/null"]);
}

function writeAndAdd(cwd: string, relPath: string, content: string): void {
  const abs = join(cwd, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf-8");
  git(cwd, ["add", "--", relPath]);
}

function commit(cwd: string, msg: string): void {
  git(cwd, ["commit", "-m", msg]);
}

function listWorktrees(cwd: string): string {
  return git(cwd, ["worktree", "list", "--porcelain"]);
}

function ecosystemFor(id: RegenEcosystem["id"]): RegenEcosystem {
  const eco = REGEN_ECOSYSTEMS.find((e) => e.id === id);
  if (!eco) throw new Error(`registre : écosystème "${id}" introuvable`);
  return eco;
}

let repo: string;
let prevEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "gw-regen-"));
  // `regenerate-runner.ts` construit l'environnement de ses propres spawns
  // (git worktree, installeurs) à partir de `process.env` — on le rend
  // hermétique pour la durée du test, même intention que HERMETIC_GIT_ENV
  // ci-dessus mais côté code sous test plutôt que côté harness.
  prevEnv = { ...process.env };
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_PAGER: "cat",
  });
});

afterEach(() => {
  process.env = prevEnv;
  rmSync(repo, { recursive: true, force: true });
});

// Tests d'intégration git + installeurs réels : macOS taxe chaque exec
// (XProtect) et un `npm install`/`composer update` réel peut prendre
// plusieurs centaines de ms même sans dépendance. Budget explicite.
const IT_TIMEOUT = { timeout: 30_000 };

describe("runRegeneration — success path (real toolchains)", () => {
  describe.skipIf(!isToolchainAvailable("npm"))("npm", () => {
    it("regenerates package-lock.json from a clean package.json", IT_TIMEOUT, async () => {
      initRepo(repo);
      const pkgJson = '{"name":"t","version":"1.0.0"}\n';
      writeAndAdd(repo, "package.json", pkgJson);
      commit(repo, "init");

      const outcome = await runRegeneration({
        repoRoot: repo,
        file: "package-lock.json",
        ecosystem: ecosystemFor("npm"),
        resolvedSources: [{ path: "package.json", content: pkgJson }],
      });

      expect(outcome.kind).toBe("success");
      expect(outcome.content).not.toBeNull();
      expect(() => JSON.parse(outcome.content as string)).not.toThrow();
      expect(outcome.trace.exitCode).toBe(0);
      expect(outcome.reason).toContain("regenerated via");
      expect(outcome.reason).toContain("npm install --package-lock-only --ignore-scripts");
      expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
    });
  });

  describe.skipIf(!isToolchainAvailable("pnpm"))("pnpm", () => {
    it("regenerates pnpm-lock.yaml from a clean package.json", IT_TIMEOUT, async () => {
      initRepo(repo);
      const pkgJson = '{"name":"t","version":"1.0.0"}\n';
      writeAndAdd(repo, "package.json", pkgJson);
      commit(repo, "init");

      const outcome = await runRegeneration({
        repoRoot: repo,
        file: "pnpm-lock.yaml",
        ecosystem: ecosystemFor("pnpm"),
        resolvedSources: [{ path: "package.json", content: pkgJson }],
      });

      expect(outcome.kind).toBe("success");
      expect(outcome.content).toContain("lockfileVersion");
      expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
    });
  });

  describe.skipIf(!isToolchainAvailable("composer"))("composer", () => {
    it("regenerates composer.lock from a clean composer.json (existing lock at HEAD)", IT_TIMEOUT, async () => {
      initRepo(repo);
      const composerJson = '{"name": "acme/test"}\n';
      writeAndAdd(repo, "composer.json", composerJson);
      // `composer update --lock` REFUSES to run without a pre-existing lock
      // file (message : "Cannot update lock file information without a lock
      // file present") — le worktree jetable checkout HEAD, qui doit donc
      // déjà avoir un composer.lock committé, exactement comme un vrai repo.
      const composerLock = JSON.stringify({ _readme: ["generated"], "content-hash": "x", packages: [], "packages-dev": [] });
      writeAndAdd(repo, "composer.lock", composerLock);
      commit(repo, "init");

      const outcome = await runRegeneration({
        repoRoot: repo,
        file: "composer.lock",
        ecosystem: ecosystemFor("composer"),
        resolvedSources: [{ path: "composer.json", content: composerJson }],
      });

      expect(outcome.kind).toBe("success");
      expect(() => JSON.parse(outcome.content as string)).not.toThrow();
      expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
    });
  });

  describe.skipIf(!isToolchainAvailable("cargo"))("cargo", () => {
    it("regenerates Cargo.lock from a clean Cargo.toml", IT_TIMEOUT, async () => {
      initRepo(repo);
      const cargoToml = '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n';
      writeAndAdd(repo, "Cargo.toml", cargoToml);
      // `cargo generate-lockfile` exige un crate valide (cible src/main.rs).
      writeAndAdd(repo, "src/main.rs", "fn main() {}\n");
      commit(repo, "init");

      const outcome = await runRegeneration({
        repoRoot: repo,
        file: "Cargo.lock",
        ecosystem: ecosystemFor("cargo"),
        resolvedSources: [{ path: "Cargo.toml", content: cargoToml }],
      });

      expect(outcome.kind).toBe("success");
      expect(outcome.content).toContain('name = "t"');
      expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
    });
  });
});

describe("runRegeneration — failure paths", () => {
  it("returns missing-toolchain when the ecosystem binary isn't on PATH", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", "{}\n");
    commit(repo, "init");

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      command: { bin: "gitwand-tool-that-does-not-exist-xyz", args: ["install"] },
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [{ path: "package.json", content: "{}\n" }],
    });

    expect(outcome.kind).toBe("missing-toolchain");
    expect(outcome.content).toBeNull();
    expect(outcome.reason).toContain("not found in PATH");
    // Pas de worktree tenté du tout — la sonde toolchain échoue avant.
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });

  it("returns timeout when the command exceeds the configured budget", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", "{}\n");
    commit(repo, "init");

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      // "offline-capable" : ce test exerce le chemin timeout, pas la sonde
      // réseau (déjà couverte par `describe("isOffline")` plus bas).
      network: "offline-capable",
      command: { bin: "sleep", args: ["5"] },
      defaultTimeoutMs: 200,
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [{ path: "package.json", content: "{}\n" }],
    });

    expect(outcome.kind).toBe("timeout");
    expect(outcome.content).toBeNull();
    expect(outcome.reason).toContain("timeout");
    expect(outcome.trace.durationMs).toBeGreaterThanOrEqual(180);
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });

  it("returns validation-failed when the regenerated file doesn't parse", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", "{}\n");
    // Un `package-lock.json` préexistant à HEAD, que la "commande" (un
    // simple shell) écrase avec du contenu non-JSON — simule un installeur
    // qui exit 0 mais produit un lockfile corrompu.
    writeAndAdd(repo, "package-lock.json", "{}\n");
    commit(repo, "init");

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      network: "offline-capable", // exerce validation, pas la sonde réseau
      command: { bin: "sh", args: ["-c", "echo not-json > package-lock.json"] },
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [{ path: "package.json", content: "{}\n" }],
    });

    expect(outcome.kind).toBe("validation-failed");
    expect(outcome.content).toBeNull();
    expect(outcome.reason).toContain("invalid content");
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });

  it("returns spawn-failed on a non-zero exit code", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", "{}\n");
    commit(repo, "init");

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      network: "offline-capable", // exerce spawn-failed, pas la sonde réseau
      command: { bin: "sh", args: ["-c", "echo boom >&2; exit 3"] },
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [{ path: "package.json", content: "{}\n" }],
    });

    expect(outcome.kind).toBe("spawn-failed");
    expect(outcome.content).toBeNull();
    expect(outcome.trace.exitCode).toBe(3);
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });
});

describe("runRegeneration — the user's other worktrees", () => {
  it("keeps one whose folder is out of sight when its own cannot be removed by git", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", "{}\n");
    commit(repo, "init");
    const away = `${repo}-away`;
    try {
      git(repo, ["worktree", "add", "--detach", away]);
      renameSync(away, `${away}-disk`); // a disk that is not connected

      const outcome = await runRegeneration({
        repoRoot: repo,
        file: "package-lock.json",
        // Without its `.git`, `git worktree remove` refuses the folder.
        ecosystem: {
          ...ecosystemFor("npm"),
          network: "offline-capable",
          command: { bin: "sh", args: ["-c", "rm .git; exit 3"] },
        },
        resolvedSources: [{ path: "package.json", content: "{}\n" }],
      });

      expect(outcome.kind).toBe("spawn-failed");
      expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
      renameSync(`${away}-disk`, away);
      expect(git(away, ["rev-parse", "HEAD"])).toBe(git(repo, ["rev-parse", "HEAD"]));
    } finally {
      for (const dir of [away, `${away}-disk`]) rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runRegeneration — worktree reflects the real merge index", () => {
  it("a theirs-only file is visible inside the disposable worktree", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", '{"v":1}\n');
    writeAndAdd(repo, "package-lock.json", '{"base":true}\n');
    commit(repo, "base");

    git(repo, ["checkout", "-b", "theirs"]);
    // theirs adds a brand-new file that ours never sees committed.
    writeAndAdd(repo, "theirs-only.txt", "only on theirs\n");
    writeAndAdd(repo, "package-lock.json", '{"theirs":true}\n');
    commit(repo, "theirs: add file + bump lock");

    git(repo, ["checkout", "main"]);
    writeAndAdd(repo, "package-lock.json", '{"main":true}\n');
    commit(repo, "main: bump lock");

    try {
      git(repo, ["merge", "theirs"]);
    } catch {
      // conflict on package-lock.json expected; package.json and
      // theirs-only.txt auto-merge cleanly and land in the live index.
    }

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      sourcesOfTruth: [],
      network: "offline-capable", // exerce le worktree, pas la sonde réseau
      // Prouve que theirs-only.txt a atteint le worktree : `cat … > /dev/null`
      // échoue (exit non-zéro → spawn-failed, pas success) si le fichier est
      // absent, court-circuitant le `&&` avant que `package-lock.json` ne soit
      // écrasé. Écrit du JSON valide (plutôt que le contenu brut du fichier)
      // pour ne pas se heurter au validateur JSON de l'écosystème "npm" — ce
      // test vérifie la visibilité du fichier dans le worktree, pas le format
      // de sortie d'un vrai installeur.
      command: {
        bin: "sh",
        args: ["-c", "cat theirs-only.txt > /dev/null && echo '{\"sawTheirsOnly\":true}' > package-lock.json"],
      },
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [],
    });

    expect(outcome.kind).toBe("success");
    expect(outcome.content).toBe('{"sawTheirsOnly":true}\n');
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });
});

describe("runRegeneration — explicit seedIndexFile (final review, Important #7)", () => {
  // The Task 2 ↔ Task 3 interface (`seedIndexFile`) previously had zero
  // coverage from the CLI test suite — only from the harness's own manual
  // sweep. This test drives it directly, with a HAND-BUILT scratch index
  // (no real `git merge`), proving BOTH halves of the Critical #1 fix from
  // the CLI side:
  //  1. a theirs-only path (present at stage 0 in the scratch index) is
  //     visible inside the disposable worktree (positive case — same as the
  //     "worktree reflects the real merge index" describe block above, but
  //     via an explicit seedIndexFile instead of a real live merge index).
  //  2. a still-conflicted path (force-removed from the scratch index,
  //     simulating a real merge index's multi-stage skip) is left UNTOUCHED
  //     by the overlay — it must still hold whatever the HEAD-only scaffold
  //     from step 1 put there, never any diff3-marker content the scratch
  //     index's source tree carries for that path (negative case — this is
  //     exactly what `seedScratchIndex`'s `skipPaths` parameter now makes
  //     the measurement harness do too, see `scripts/lib/seed-index.mjs`).
  it("theirs-only file becomes visible, still-conflicted file stays at its HEAD scaffold content", IT_TIMEOUT, async () => {
    initRepo(repo);
    writeAndAdd(repo, "package.json", '{"v":1}\n');
    writeAndAdd(repo, "package-lock.json", '{"base":true}\n');
    commit(repo, "base");

    git(repo, ["checkout", "-b", "theirs"]);
    writeAndAdd(repo, "theirs-only.txt", "only on theirs\n");
    writeAndAdd(repo, "package-lock.json", '{"theirs":true}\n');
    commit(repo, "theirs: add file + bump lock");
    const theirsSha = git(repo, ["rev-parse", "HEAD"]).trim();

    git(repo, ["checkout", "main"]);
    writeAndAdd(repo, "package-lock.json", '{"main":true}\n');
    commit(repo, "main: bump lock");
    // HEAD now sits on main, at this exact commit — `addWorktree`'s
    // `git worktree add --detach <dir> HEAD` will scaffold from THIS tree,
    // i.e. package.json@v1 + package-lock.json@'{"main":true}\n', no
    // theirs-only.txt (never committed to main).

    // Compute the merge-tree's tree oid by hand — no real `git merge` is run
    // in this test, only `merge-tree --write-tree`, which exits 1 on
    // conflict (package-lock.json conflicts; theirs-only.txt merges clean).
    // Tree oid is still the first stdout line even on exit 1.
    let mergeTreeStdout: string;
    try {
      mergeTreeStdout = execFileSync(
        "git",
        ["-C", repo, "-c", "merge.conflictstyle=diff3", "merge-tree", "--write-tree", "main", theirsSha],
        { encoding: "utf-8", env: HERMETIC_GIT_ENV, timeout: 10_000 },
      );
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string };
      if (typeof e.stdout !== "string") throw err;
      mergeTreeStdout = e.stdout;
    }
    const treeOid = mergeTreeStdout.trim().split("\n")[0];

    // Hand-build the scratch index: read-tree puts every path (including
    // the still-conflicted package-lock.json) at stage 0, then
    // update-index --force-remove simulates "this path is still multi-stage
    // in a real merge index" — exactly what Critical #1's fix
    // (`seedScratchIndex`'s `skipPaths`) now does for the harness.
    const scratchIndexFile = join(repo, ".git", "scratch-explicit-seed-index");
    const scratchEnv = { ...HERMETIC_GIT_ENV, GIT_INDEX_FILE: scratchIndexFile };
    execFileSync("git", ["-C", repo, "read-tree", treeOid], { env: scratchEnv, timeout: 10_000 });
    execFileSync("git", ["-C", repo, "update-index", "--force-remove", "--", "package-lock.json"], {
      env: scratchEnv,
      timeout: 10_000,
    });

    const fakeEcosystem: RegenEcosystem = {
      ...ecosystemFor("npm"),
      sourcesOfTruth: [],
      network: "offline-capable", // exerce le worktree, pas la sonde réseau
      // Positive case: fails (non-zero exit -> spawn-failed, not success) if
      // theirs-only.txt is missing from the worktree. Negative case: never
      // writes to package-lock.json itself, so whatever `runRegeneration`
      // later reads back from it is exactly whatever `checkout-index --all`
      // left on disk — the HEAD scaffold content if (and only if) the
      // still-conflicted path was correctly skipped, never the scratch
      // index's diff3-marker blob for that path.
      command: { bin: "sh", args: ["-c", "cat theirs-only.txt > /dev/null"] },
    };

    const outcome = await runRegeneration({
      repoRoot: repo,
      file: "package-lock.json",
      ecosystem: fakeEcosystem,
      resolvedSources: [],
      seedIndexFile: scratchIndexFile,
    });

    expect(outcome.kind).toBe("success");
    // Negative case: package-lock.json must still be the HEAD scaffold's
    // content, not overwritten with diff3-marker garbage from the scratch
    // index's source tree.
    expect(outcome.content).toBe('{"main":true}\n');
    expect(outcome.content).not.toContain("<<<<<<<");
    expect(outcome.content).not.toContain('"theirs":true');
    expect(listWorktrees(repo)).not.toContain("gitwand-regen-");
  });
});

describe("validateRegeneratedContent", () => {
  it("accepts valid JSON for npm/composer", () => {
    expect(validateRegeneratedContent("npm", '{"a":1}').valid).toBe(true);
    expect(validateRegeneratedContent("composer", '{"a":1}').valid).toBe(true);
  });
  it("rejects invalid JSON for npm/composer", () => {
    expect(validateRegeneratedContent("npm", "not json").valid).toBe(false);
  });
  it("accepts valid YAML for pnpm/yarn-berry", () => {
    expect(validateRegeneratedContent("pnpm", "a: 1\nb: 2\n").valid).toBe(true);
    expect(validateRegeneratedContent("yarn-berry", "a: 1\n").valid).toBe(true);
  });
  it("accepts valid TOML for cargo", () => {
    expect(validateRegeneratedContent("cargo", '[package]\nname = "t"\n').valid).toBe(true);
  });
  it("rejects malformed TOML for cargo", () => {
    expect(validateRegeneratedContent("cargo", "[[[not toml").valid).toBe(false);
  });
});

describe("isToolchainAvailable", () => {
  it("finds a binary known to exist (git itself)", () => {
    expect(isToolchainAvailable("git")).toBe(true);
  });
  it("returns false for a binary that doesn't exist", () => {
    expect(isToolchainAvailable("gitwand-tool-that-does-not-exist-xyz")).toBe(false);
  });
});

describe("isOffline", () => {
  it("returns false immediately for an ecosystem with no probe host (cargo)", async () => {
    expect(await isOffline("cargo")).toBe(false);
  });

  it("returns true when the DNS lookup rejects", async () => {
    vi.doMock("node:dns/promises", () => ({ lookup: vi.fn().mockRejectedValue(new Error("ENOTFOUND")) }));
    vi.resetModules();
    const mod = await import("../regenerate-runner.js");
    await expect(mod.isOffline("npm")).resolves.toBe(true);
    vi.doUnmock("node:dns/promises");
    vi.resetModules();
  });
});

describe("loadGitwandrcRegenerateFlag", () => {
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("returns false when there is no .gitwandrc", IT_TIMEOUT, () => {
    initRepo(repo);
    writeAndAdd(repo, "a.txt", "x\n");
    commit(repo, "init");
    process.chdir(repo);
    expect(loadGitwandrcRegenerateFlag()).toBe(false);
  });

  it("returns true when .gitwandrc declares regenerate: true", IT_TIMEOUT, () => {
    initRepo(repo);
    writeAndAdd(repo, "a.txt", "x\n");
    commit(repo, "init");
    writeFileSync(join(repo, ".gitwandrc"), JSON.stringify({ regenerate: true }), "utf-8");
    process.chdir(repo);
    expect(loadGitwandrcRegenerateFlag()).toBe(true);
  });

  it("returns false when .gitwandrc declares regenerate: false", IT_TIMEOUT, () => {
    initRepo(repo);
    writeAndAdd(repo, "a.txt", "x\n");
    commit(repo, "init");
    writeFileSync(join(repo, ".gitwandrc"), JSON.stringify({ regenerate: false }), "utf-8");
    process.chdir(repo);
    expect(loadGitwandrcRegenerateFlag()).toBe(false);
  });
});
