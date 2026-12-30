/**
 * Fixture builders pour les tests de parité Rust↔Node (P2.3).
 *
 * Chaque fonction crée un repo Git temporaire deterministe dont la forme
 * est connue, pour que les deux backends (Rust via `parity-probe` et Node
 * via `dev-server.mjs`) puissent être appelés dessus et que leurs sorties
 * soient comparables.
 *
 * Déterminisme : on fixe l'identité auteur ET les dates (auteur + committer)
 * à des valeurs constantes via des variables d'environnement Git. Sans ça,
 * les hashes de commit varient entre runs et rendent les tests de parité
 * inopérants.
 *
 * Tous les chemins sont retournés normalisés (realpath) — sur macOS notamment,
 * `/var/folders/...` résout vers `/private/var/folders/...` et le dev-server
 * vs parity-probe pourraient en produire des versions divergentes.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, realpathSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Identité stable pour tous les commits de fixtures. */
const FIXTURE_AUTHOR_NAME = "GitWand Parity";
const FIXTURE_AUTHOR_EMAIL = "parity@gitwand.test";
/** Date ancrée (2024-01-01T00:00:00Z) — hashes de commit reproductibles. */
const FIXTURE_DATE = "2024-01-01T00:00:00+0000";

/**
 * Environnement à passer à `git` pour obtenir des commits déterministes :
 * auteur + committer + dates alignés. La date est incrémentée par commit
 * appelant pour éviter d'avoir plusieurs commits avec le même timestamp
 * (git n'aime pas, mais accepte — mieux vaut les séparer).
 */
function commitEnv(index = 0) {
  const iso = new Date(Date.UTC(2024, 0, 1, 0, 0, index)).toISOString();
  // Git attend un format "YYYY-MM-DD HH:MM:SS +ZZZZ" ou ISO. On utilise l'ISO.
  return {
    GIT_AUTHOR_NAME: FIXTURE_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: FIXTURE_AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: iso,
    GIT_COMMITTER_NAME: FIXTURE_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: FIXTURE_AUTHOR_EMAIL,
    GIT_COMMITTER_DATE: iso,
    // On désactive toute config utilisateur globale qui pourrait se glisser.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

/** Crée un tmpdir vide + initialise un repo git dedans. Retourne le realpath. */
export function mkTempRepo(label = "gw-parity-") {
  const raw = mkdtempSync(join(tmpdir(), label));
  const cwd = realpathSync(raw); // normaliser sur /private/var/... (macOS)
  execFileSync("git", ["init", "--initial-branch=main", "--quiet", cwd], {
    env: { ...process.env, ...commitEnv() },
  });
  execFileSync("git", ["-C", cwd, "config", "user.name", FIXTURE_AUTHOR_NAME]);
  execFileSync("git", ["-C", cwd, "config", "user.email", FIXTURE_AUTHOR_EMAIL]);
  return cwd;
}

/**
 * Crée un fichier, stage et commit le. `index` incrémente la date du commit
 * pour garder un ordre causal explicite.
 */
export function commitFile(cwd, relPath, content, message, index) {
  const abs = join(cwd, relPath);
  const parent = join(cwd, "..");
  // Créer le parent du fichier (permet les chemins imbriqués).
  const fileDir = join(abs, "..");
  mkdirSync(fileDir, { recursive: true });
  writeFileSync(abs, content, "utf-8");
  execFileSync("git", ["-C", cwd, "add", "--", relPath]);
  execFileSync("git", ["-C", cwd, "commit", "-m", message, "--quiet"], {
    env: { ...process.env, ...commitEnv(index) },
  });
  void parent; // suppress unused var
}

/**
 * Fixture « clean » : 3 commits sur `main`, arbre propre.
 *
 * Couvre le cas nominal de git_status (clean) et git_log (linéaire).
 */
export function fixtureClean() {
  const cwd = mkTempRepo("gw-clean-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  commitFile(cwd, "a.txt", "alpha\n", "add a.txt", 1);
  commitFile(cwd, "b.txt", "beta\n", "add b.txt", 2);
  return cwd;
}

/**
 * Fixture « upstream supprimé » : `main` suit `origin/main` (config), mais la
 * ref distante n'existe pas (branche supprimée sur le remote puis prunée).
 * Aucun accès réseau : rien n'est fetché.
 */
export function fixtureGoneUpstream() {
  const cwd = mkTempRepo("gw-gone-upstream-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://example.invalid/r.git"]);
  execFileSync("git", ["-C", cwd, "config", "branch.main.remote", "origin"]);
  execFileSync("git", ["-C", cwd, "config", "branch.main.merge", "refs/heads/main"]);
  return cwd;
}

/**
 * Fixture « remote Cursor Origin » : un commit, plus un remote `origin`
 * pointant sur le host git d'Origin (`origin.cursor.com`).
 *
 * Aucun accès réseau : `git remote add` n'effectue aucune connexion, et
 * `git remote -v` — la seule commande que `git_remote_info` exécute — lit
 * uniquement `.git/config`.
 */
export function fixtureCursorOriginRemote() {
  const cwd = mkTempRepo("gw-cursor-remote-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  execFileSync("git", [
    "-C", cwd, "remote", "add", "origin",
    "https://origin.cursor.com/acme/checkout.git",
  ]);
  return cwd;
}

/**
 * Fixture « remote Gitea » : un commit, plus un remote `origin` pointant sur
 * un host Gitea reconnaissable depuis l'URL seule (codeberg.org).
 */
export function fixtureGiteaRemote() {
  const cwd = mkTempRepo("gw-gitea-remote-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  execFileSync("git", [
    "-C", cwd, "remote", "add", "origin",
    "https://codeberg.org/acme/checkout.git",
  ]);
  return cwd;
}

/**
 * Fixture « remote Azure DevOps nommé forgejo-mirror » : un commit, plus un
 * remote `origin` pointant sur `dev.azure.com`, dont le nom de dépôt contient
 * "forgejo". Verrouille que la branche gitea (qui matche "gitea"/"forgejo" en
 * sous-chaîne n'importe où dans l'URL) reste ordonnée après la branche azure
 * des deux côtés, sinon ce remote misdétecte en `gitea` au lieu de `azure`.
 */
export function fixtureAzureForgejoMirrorRemote() {
  const cwd = mkTempRepo("gw-azure-forgejo-remote-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  execFileSync("git", [
    "-C", cwd, "remote", "add", "origin",
    "https://dev.azure.com/acme/tools/_git/forgejo-mirror",
  ]);
  return cwd;
}

/**
 * Fixture « dirty » : 3 commits, un fichier modifié non stagé, un nouveau
 * fichier untracked, un fichier stagé, et un *dossier* entièrement untracked.
 *
 * Couvre les sections `unstaged`, `staged`, `untracked` de git_status, dont
 * la récursion dans les dossiers jamais stagés (issue #181 : sans
 * `--untracked-files=all`, git ne remonte que `newdir/`).
 */
export function fixtureDirty() {
  const cwd = mkTempRepo("gw-dirty-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  commitFile(cwd, "a.txt", "alpha\n", "add a.txt", 1);
  commitFile(cwd, "b.txt", "beta\n", "add b.txt", 2);

  // a.txt modifié (unstaged)
  writeFileSync(join(cwd, "a.txt"), "alpha MODIFIED\n", "utf-8");
  // c.txt nouveau fichier stagé
  writeFileSync(join(cwd, "c.txt"), "gamma\n", "utf-8");
  execFileSync("git", ["-C", cwd, "add", "--", "c.txt"]);
  // d.txt untracked
  writeFileSync(join(cwd, "d.txt"), "delta\n", "utf-8");
  // newdir/ : dossier jamais stagé, avec un sous-dossier
  mkdirSync(join(cwd, "newdir", "sub"), { recursive: true });
  writeFileSync(join(cwd, "newdir", "e.txt"), "epsilon\n", "utf-8");
  writeFileSync(join(cwd, "newdir", "sub", "f.txt"), "zeta\n", "utf-8");

  return cwd;
}

/**
 * Fixture « branches » : main + 2 branches locales divergentes.
 *
 * Couvre git_branches (enum + ahead/behind) et garantit qu'au moins une
 * branche non-courante est présente.
 */
export function fixtureBranches() {
  const cwd = mkTempRepo("gw-branches-");
  commitFile(cwd, "README.md", "# Parity\n", "initial commit", 0);
  commitFile(cwd, "a.txt", "alpha\n", "add a.txt", 1);

  // Branche feature/alpha, 1 commit de plus
  execFileSync("git", ["-C", cwd, "checkout", "-b", "feature/alpha", "--quiet"]);
  commitFile(cwd, "alpha.txt", "on alpha\n", "alpha: add alpha.txt", 2);

  // Retour main + autre branche feature/beta
  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  execFileSync("git", ["-C", cwd, "checkout", "-b", "feature/beta", "--quiet"]);
  commitFile(cwd, "beta.txt", "on beta\n", "beta: add beta.txt", 3);

  // On revient sur main pour que ce soit le HEAD courant.
  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);

  return cwd;
}

/**
 * Fixture « stash » : 2 commits + 2 stashes.
 *
 * Couvre git_stash_list.
 */
export function fixtureStash() {
  const cwd = mkTempRepo("gw-stash-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  commitFile(cwd, "a.txt", "alpha\n", "add a.txt", 1);

  // Premier stash : modif de a.txt
  writeFileSync(join(cwd, "a.txt"), "alpha STASH 1\n", "utf-8");
  execFileSync("git", ["-C", cwd, "stash", "push", "-m", "first stash", "--quiet"], {
    env: { ...process.env, ...commitEnv(2) },
  });

  // Second stash : nouveau fichier (untracked → --include-untracked requis,
  // sinon `git stash push` l'ignore silencieusement et ne crée aucun stash).
  writeFileSync(join(cwd, "b.txt"), "beta STASH 2\n", "utf-8");
  execFileSync(
    "git",
    ["-C", cwd, "stash", "push", "--include-untracked", "-m", "second stash", "--quiet"],
    {
      env: { ...process.env, ...commitEnv(3) },
    },
  );

  return cwd;
}

/**
 * Fixture « submodule » : un dépôt parent qui embarque un submodule `libs/inner`.
 *
 * Couvre `git_submodule_branches` (les branches du sous-dépôt) et
 * `git_commit_submodule_changes` (le commit du parent qui pose le gitlink).
 * La parité ne dépend pas du déterminisme des SHAs : Rust et Node lisent le
 * MÊME repo sur disque, donc leurs sorties doivent coïncider quoi qu'il arrive.
 *
 * @returns {{ cwd: string, subPath: string }} chemin du parent + chemin relatif du submodule
 */
export function fixtureSubmodule() {
  // 1. Sous-dépôt autonome avec un commit.
  const subRepo = mkTempRepo("gw-sub-inner-");
  commitFile(subRepo, "lib.txt", "lib v1\n", "sub: initial", 0);

  // 2. Dépôt parent.
  const cwd = mkTempRepo("gw-sub-parent-");
  commitFile(cwd, "README.md", "# Parent\n", "initial commit", 0);

  // 3. Ajout du submodule. `protocol.file.allow=always` est requis depuis les
  //    versions récentes de git pour cloner via un chemin local (file://).
  const env = { ...process.env, ...commitEnv(1) };
  execFileSync(
    "git",
    ["-C", cwd, "-c", "protocol.file.allow=always", "submodule", "add", subRepo, "libs/inner"],
    { env },
  );
  execFileSync("git", ["-C", cwd, "commit", "-m", "add submodule libs/inner", "--quiet"], { env });

  return { cwd, subPath: "libs/inner" };
}

/**
 * Repo with one tracked file carrying an unstaged edit AND a staged edit on a
 * second file, so git-diff parity covers both `staged` values.
 */
export function fixtureDiff() {
  const cwd = mkTempRepo("gw-parity-diff-");
  commitFile(cwd, "a.txt", "one\ntwo\nthree\n", "init a", 0);
  commitFile(cwd, "b.txt", "alpha\nbeta\n", "init b", 1);
  writeFileSync(join(cwd, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(cwd, "b.txt"), "alpha\nBETA\n");
  execFileSync("git", ["-C", cwd, "add", "--", "b.txt"]);
  return cwd;
}

/** Repo whose single file was authored across three commits, for blame parity. */
export function fixtureBlame() {
  const cwd = mkTempRepo("gw-parity-blame-");
  commitFile(cwd, "a.txt", "one\ntwo\nthree\n", "c1", 0);
  commitFile(cwd, "a.txt", "one\ntwo\nTHREE\n", "c2", 1);
  commitFile(cwd, "a.txt", "one\nTWO\nTHREE\nfour\n", "c3", 2);
  return cwd;
}

/**
 * Fixture "untracked dirs": one never-staged folder with a subfolder, plus a
 * nested git repo living inside the working tree.
 *
 * Covers the two shapes `git_diff` can be handed a directory path for
 * (issue #183): a plain folder, whose files git lists, and a nested repo,
 * which git refuses to look inside.
 */
export function fixtureUntrackedDirs() {
  const cwd = mkTempRepo("gw-untracked-dirs-");
  commitFile(cwd, "README.md", "# Parity Fixture\n", "initial commit", 0);
  commitFile(cwd, "tracked.txt", "tracked\n", "add tracked.txt", 1);

  // README.md modified, unstaged: a real diff to compare against.
  // tracked.txt is left untouched: tracked with nothing to show.
  writeFileSync(join(cwd, "README.md"), "# Parity Fixture\nmodified\n", "utf-8");

  // newdir/: plain untracked folder, one level of nesting.
  mkdirSync(join(cwd, "newdir", "sub"), { recursive: true });
  writeFileSync(join(cwd, "newdir", "e.txt"), "epsilon\n", "utf-8");
  writeFileSync(join(cwd, "newdir", "sub", "f.txt"), "zeta\n", "utf-8");

  // inner/: an independent repo. git never lists its contents from here.
  const inner = join(cwd, "inner");
  mkdirSync(inner, { recursive: true });
  execFileSync("git", ["init", "--initial-branch=main", "--quiet", inner]);
  writeFileSync(join(inner, "c.txt"), "gamma\n", "utf-8");

  return cwd;
}

/**
 * Fixture "read-file": one ordinary UTF-8 text file, and one file whose bytes
 * are not valid UTF-8 (a lone 0xFF, as a minified bundle or a Latin-1 source
 * would produce).
 *
 * The invalid one is the point. Rust's `read_to_string` rejects it while
 * `readFileSync(path, "utf-8")` used to substitute U+FFFD and succeed, and
 * that gap hid a real bug from `pnpm dev:web` QA entirely (issue #188).
 */
export function fixtureReadFile() {
  const cwd = mkTempRepo("gw-read-file-");
  commitFile(cwd, "ok.txt", "héllo wörld\n", "add ok.txt", 0);

  // Deliberately raw bytes, not a string: 0xFF is never a valid UTF-8 lead byte.
  writeFileSync(join(cwd, "bad.bin"), Buffer.from([0x61, 0xff, 0xfe, 0x62, 0x0a]));

  return cwd;
}

// ─── Conflict Predictor fixtures (v3.11.0) ─────────────────────────────────

/**
 * A repo where `main` and `topic` both edit the same file, plus a file each
 * side touched alone, plus one added on `topic` and deleted on `main`.
 *
 * `paths.dotted` and `paths.slashed` both collapsed to the scratch prefix
 * `a_b_ts` under the pre-v3.11 naming scheme, so they are here deliberately.
 */
export function fixturePreviewMerge() {
  const cwd = mkTempRepo("gw-preview-merge-");
  commitFile(cwd, "shared.txt", "base line\n", "base", 0);
  commitFile(cwd, "a/b.ts", "slashed base\n", "add a/b.ts", 1);
  commitFile(cwd, "a.b.ts", "dotted base\n", "add a.b.ts", 2);
  commitFile(cwd, "doomed.txt", "delete me on main\n", "add doomed.txt", 3);

  execFileSync("git", ["-C", cwd, "checkout", "-b", "topic", "--quiet"]);
  commitFile(cwd, "shared.txt", "topic line\n", "topic edits shared", 4);
  commitFile(cwd, "a/b.ts", "slashed topic\n", "topic edits a/b.ts", 5);
  commitFile(cwd, "a.b.ts", "dotted topic\n", "topic edits a.b.ts", 6);
  commitFile(cwd, "topic-only.txt", "only topic\n", "topic adds its own file", 7);
  commitFile(cwd, "doomed.txt", "topic keeps editing it\n", "topic edits doomed", 8);

  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  commitFile(cwd, "shared.txt", "main line\n", "main edits shared", 9);
  commitFile(cwd, "a/b.ts", "slashed main\n", "main edits a/b.ts", 10);
  commitFile(cwd, "a.b.ts", "dotted main\n", "main edits a.b.ts", 11);
  commitFile(cwd, "main-only.txt", "only main\n", "main adds its own file", 12);
  execFileSync("git", ["-C", cwd, "rm", "--quiet", "--", "doomed.txt"]);
  execFileSync("git", ["-C", cwd, "commit", "-m", "main deletes doomed", "--quiet"], {
    env: { ...process.env, ...commitEnv(13) },
  });

  return cwd;
}

/**
 * A 3-commit topic stack where two of the commits touch the same file, so the
 * per-file deduplication across replayed commits is actually exercised.
 */
export function fixturePreviewRebase() {
  const cwd = mkTempRepo("gw-preview-rebase-");
  commitFile(cwd, "shared.txt", "base\n", "base", 0);
  commitFile(cwd, "other.txt", "other base\n", "add other.txt", 1);

  execFileSync("git", ["-C", cwd, "checkout", "-b", "topic", "--quiet"]);
  commitFile(cwd, "shared.txt", "topic step 1\n", "topic 1 edits shared", 2);
  commitFile(cwd, "other.txt", "other topic\n", "topic 2 edits other", 3);
  commitFile(cwd, "shared.txt", "topic step 3\n", "topic 3 edits shared again", 4);

  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  commitFile(cwd, "shared.txt", "main moved on\n", "main edits shared", 5);

  execFileSync("git", ["-C", cwd, "checkout", "topic", "--quiet"]);
  return cwd;
}

/**
 * A repo whose first commit is a root commit with no parent, used for the
 * cherry-pick failure path, plus a normal conflicting commit on a side branch.
 */
export function fixturePreviewCherryPick() {
  const cwd = mkTempRepo("gw-preview-cherry-");
  commitFile(cwd, "shared.txt", "base\n", "root commit", 0);
  const root = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();

  execFileSync("git", ["-C", cwd, "checkout", "-b", "topic", "--quiet"]);
  commitFile(cwd, "shared.txt", "topic\n", "topic edits shared", 1);
  const topic = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
  commitFile(cwd, "fresh.txt", "brand new\n", "topic adds a new file", 2);
  const clean = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();

  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  commitFile(cwd, "shared.txt", "main\n", "main edits shared", 3);

  return { cwd, root, topic, clean };
}

/**
 * A topic branch that rebases onto `main` cleanly, or conflicts, depending on
 * `conflicting`. Returned fresh each call: `git_rebase_onto` is destructive,
 * so the two backends each need their own clone rather than sharing one cwd.
 */
export function fixtureRebaseOnto(conflicting) {
  const cwd = mkTempRepo("gw-rebase-onto-");
  commitFile(cwd, "shared.txt", "base\n", "base", 0);
  commitFile(cwd, "side.txt", "side base\n", "add side.txt", 1);

  execFileSync("git", ["-C", cwd, "checkout", "-b", "topic", "--quiet"]);
  commitFile(cwd, conflicting ? "shared.txt" : "topic.txt", "topic work\n", "topic work", 2);

  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  commitFile(cwd, conflicting ? "shared.txt" : "side.txt", "main work\n", "main work", 3);

  execFileSync("git", ["-C", cwd, "checkout", "topic", "--quiet"]);
  return cwd;
}

/**
 * A merge that conflicts in two files at once: one the engine resolves on its
 * own (whitespace-only), one it must refuse (two incompatible rewrites).
 * Exactly the mixed case apply-from-preview has to stop halfway through.
 */
export function fixtureApplyFromPreview() {
  const cwd = mkTempRepo("gw-apply-preview-");
  commitFile(cwd, "spacing.ts", "const a = 1;\n", "base spacing", 0);
  commitFile(cwd, "hard.ts", "export const mode = \"base\";\n", "base hard", 1);

  execFileSync("git", ["-C", cwd, "checkout", "-b", "topic", "--quiet"]);
  commitFile(cwd, "spacing.ts", "const a  = 1;\n", "topic respaces", 2);
  commitFile(cwd, "hard.ts", "export const mode = \"topic\";\n", "topic rewrites", 3);

  execFileSync("git", ["-C", cwd, "checkout", "main", "--quiet"]);
  commitFile(cwd, "spacing.ts", "const   a = 1;\n", "main respaces", 4);
  commitFile(cwd, "hard.ts", "export const mode = \"main\";\n", "main rewrites", 5);

  return cwd;
}

/**
 * `spacing.ts`, which the engine settles, beside four conflicts without a hunk:
 * Latin-1 text, a binary readable as UTF-8, a file deleted on `topic`, and a
 * submodule (its commit only, not checked out). `before`: the bytes of the
 * files on `main`, which a merge leaves in place (but for the Latin-1 one,
 * where git writes its markers).
 */
export function fixtureConflictsWithoutHunks() {
  const cwd = mkTempRepo("gw-no-hunks-");
  const run = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();
  const sides = { base: 0, topic: 2, main: 4 };
  const files = (side, n) => ({
    "latin1.txt": Buffer.from(`\u00e9${n}\n`, "latin1"),
    "nul.dat": Buffer.from(`a\0b${n}`),
    "gone.txt": Buffer.from(`${side}\n`),
  });
  const commit = (side, spacing, n) => {
    const shown = files(side, n);
    for (const [path, bytes] of Object.entries(shown)) writeFileSync(join(cwd, path), bytes);
    if (side === "topic") rmSync(join(cwd, "gone.txt"));
    commitFile(cwd, "spacing.ts", spacing, `${side} spacing`, sides[side]);
    const sub = run("rev-parse", "HEAD");
    run("add", "-A");
    run("update-index", "--add", "--cacheinfo", `160000,${sub},sub`);
    run("commit", "-q", "-m", `${side} rest`);
    mkdirSync(join(cwd, "sub"), { recursive: true });
    return { shown, sub };
  };
  commit("base", "const a = 1;\n", 1);
  run("checkout", "-q", "-b", "topic");
  const theirs = commit("topic", "const a  = 1;\n", 3);
  run("checkout", "-q", "main");
  const ours = commit("main", "const   a = 1;\n", 2);
  return { cwd, before: ours.shown, theirs };
}

// ─── Files view fixture (v3.11.2) ──────────────────────────────────────────

/**
 * Every `list_repo_dir` classification the Files view shows: tracked,
 * untracked, an ignored file and directory, an ignored directory holding a
 * tracked file, a tracked `*.log` under a `*.log` rule, mixed-case names,
 * spaces and non-ASCII (in the repo path itself too), and, outside Windows, a
 * symlink leaving the repo. Global excludes are neutralised so the
 * developer's own ~/.gitignore cannot change the answer on either side.
 */
export function fixtureListRepoDir() {
  const cwd = mkTempRepo("gw list dir é-");
  execFileSync("git", ["-C", cwd, "config", "core.excludesFile", join(cwd, ".git", "no-global-excludes")]);
  commitFile(cwd, "src/main.ts", "export {};\n", "add src", 0);
  commitFile(cwd, "Readme.md", "# hi\n", "add readme", 1);
  // Both committed before the rules that would ignore them.
  commitFile(cwd, "build/keep.txt", "keep\n", "add build/keep.txt", 2);
  commitFile(cwd, "forced.log", "forced\n", "add forced.log", 3);
  commitFile(cwd, "docs/guide one.md", "guide\n", "add guide", 4);
  commitFile(cwd, ".gitignore", "build/\nnode_modules/\n*.log\n", "add ignore rules", 5);
  // Untracked, not ignored.
  writeFileSync(join(cwd, "alpha.txt"), "a\n");
  writeFileSync(join(cwd, "Zeta.txt"), "z\n");
  writeFileSync(join(cwd, "café.txt"), "c\n");
  // Ignored.
  writeFileSync(join(cwd, "debug.log"), "d\n");
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "pkg", "index.js"), "x\n");
  writeFileSync(join(cwd, "build", "out.bin"), "o\n");
  if (process.platform !== "win32") symlinkSync(tmpdir(), join(cwd, "link-out"));
  return cwd;
}

// ─── Stacked branches fixtures (v3.14.0) ───────────────────────────────────

/**
 * A stack in one of the states the stack commands classify:
 *
 *   main <- step-1 (a.txt) <- step-2 (b.txt) <- step-3 (c.txt) [<- step-4 (d.txt)]
 *
 * step-2 and above are declared layers (step-1 sits on the trunk, which is
 * not a stack). The metadata is written with plain `git config`, so neither
 * backend builds its own fixture. `kind`:
 *
 * - `moved`: step-1 gained a commit, step-2 is out of date (moment 1);
 * - `conflict`: same, but that commit adds a `b.txt` of its own, so
 *   replaying step-2 onto it conflicts;
 * - `occupied`: `moved`, with step-3 checked out in a linked worktree at
 *   `<cwd>-wt` and `main` checked out here;
 * - `squashed` / `merge-commit`: step-1 merged into `origin/main` (bare
 *   origin at `<cwd>-origin.git`) by a squash or a merge commit, local main
 *   left behind (moment 2);
 * - `empty`: step-2 has no commit of its own (it sits at step-1's old tip),
 *   then step-1 moves: step-2 is an empty layer the rebase cannot move;
 * - `dropped`: step-2 was squash-merged into step-1 (its PR targeted
 *   step-1), so with a hint for step-2 it is being dropped by step-3;
 * - `behind`: `moved`, and step-1's upstream `origin/step-1` has one commit
 *   the local step-1 lacks;
 * - `four`: four layers, up to date (step-4 on step-3);
 * - `broken`: `four`, then step-3 gains a commit (step-4 no longer contains
 *   it) and step-1 moves: restacking step-2 stops at step-3.
 *
 * Every commit has a fixed date, so the shas match from one call to the next
 * and across the two backends. Each call returns a fresh repo: status may
 * self-heal and restack rewrites, so each side gets its own.
 */
export function fixtureStack(kind) {
  const cwd = mkTempRepo(`gw-stack-${kind}-`);
  const git = (args, index) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf-8",
      env: index === undefined ? process.env : { ...process.env, ...commitEnv(index) },
    }).trim();
  const declare = (layer, parent) => {
    git(["config", `branch.${layer}.gitwandParent`, parent]);
    git(["config", `branch.${layer}.gitwandStackBase`, git(["merge-base", layer, parent])]);
  };
  const addOrigin = () => {
    const bare = `${cwd}-origin.git`;
    execFileSync("git", ["clone", "--quiet", "--bare", cwd, bare]);
    git(["remote", "add", "origin", bare]);
    git(["fetch", "--quiet", "origin"]);
    git(["remote", "set-head", "origin", "main"]);
  };
  const four = kind === "four" || kind === "broken" || kind === "four-empty";
  // "four-empty": step-2 and step-3 have no commit of their own, so a
  // non-bottom layer (step-3) sits at the restack's upstream too (T8).

  commitFile(cwd, "README.md", "# Stack\n", "initial commit", 0);
  git(["checkout", "--quiet", "-b", "step-1"]);
  commitFile(cwd, "a.txt", "1\n", "s1", 1);
  git(["checkout", "--quiet", "-b", "step-2"]);
  if (kind !== "empty" && kind !== "four-empty") commitFile(cwd, "b.txt", "2\n", "s2", 2);
  git(["checkout", "--quiet", "-b", "step-3"]);
  if (kind !== "four-empty") commitFile(cwd, "c.txt", "3\n", "s3", 3);
  if (four) {
    git(["checkout", "--quiet", "-b", "step-4"]);
    commitFile(cwd, "d.txt", "4\n", "s4", 4);
  }
  declare("step-2", "step-1");
  declare("step-3", "step-2");
  if (four) declare("step-4", "step-3");
  const moveStep1 = (file, content, subject) => {
    git(["checkout", "--quiet", "step-1"]);
    commitFile(cwd, file, content, subject, 5);
  };

  switch (kind) {
    case "moved":
    case "occupied":
    case "conflict":
    case "empty":
      if (kind === "conflict") moveStep1("b.txt", "not 2\n", "s1 adds b");
      else moveStep1("a2.txt", "more\n", "s1 more");
      git(["checkout", "--quiet", kind === "occupied" ? "main" : "step-3"]);
      if (kind === "occupied") git(["worktree", "add", "--quiet", `${cwd}-wt`, "step-3"]);
      break;
    case "behind":
      moveStep1("a2.txt", "more\n", "s1 more");
      addOrigin();
      git(["branch", "--quiet", "--set-upstream-to=origin/step-1", "step-1"]);
      commitFile(cwd, "a3.txt", "remote\n", "s1 on origin", 6);
      git(["push", "--quiet", "origin", "step-1"]);
      git(["reset", "--quiet", "--hard", "HEAD~1"]);
      git(["checkout", "--quiet", "step-3"]);
      break;
    case "squashed":
    case "amended":
    case "merge-commit":
    case "merge-commit-grew":
      addOrigin();
      git(["checkout", "--quiet", "main"]);
      if (kind === "squashed" || kind === "amended") {
        git(["merge", "--quiet", "--squash", "step-1"]);
        git(["commit", "--quiet", "-m", "step 1 (squash)"], 5);
      } else {
        git(["merge", "--quiet", "--no-ff", "-m", "Merge step-1", "step-1"], 5);
      }
      git(["push", "--quiet", "origin", "main"]);
      git(["reset", "--quiet", "--hard", "HEAD~1"]);
      // I-1: step-1 gets a commit after its merge, so it is not merged.
      if (kind === "merge-commit-grew") moveStep1("a2.txt", "after\n", "s1 after merge");
      // step-1 amended after step-2 branched (same sha on every fixture): the
      // merged PR's head is the amended tip, not step-2's recorded base.
      if (kind === "amended") {
        git(["checkout", "--quiet", "step-1"]);
        git(["commit", "--quiet", "--amend", "-m", "s1 (amended)"], 7);
      }
      git(["checkout", "--quiet", "step-3"]);
      break;
    case "dropped":
      git(["checkout", "--quiet", "step-1"]);
      git(["merge", "--quiet", "--squash", "step-2"]);
      git(["commit", "--quiet", "-m", "step 2 (squash)"], 5);
      git(["checkout", "--quiet", "step-3"]);
      break;
    case "four":
      // step-2's PR (based on step-1) squash-merged and pulled into step-1:
      // the target of step-3's moment 2 contains the merged work (I-2).
      git(["checkout", "--quiet", "step-1"]);
      git(["merge", "--quiet", "--squash", "step-2"]);
      git(["commit", "--quiet", "-m", "step 2 (squash)"], 6);
      git(["checkout", "--quiet", "step-4"]);
      break;
    case "ff":
      // Wave 3, item 1: step-1 fast-forwarded onto step-2 (all its commits).
      git(["checkout", "--quiet", "step-1"]);
      git(["merge", "--quiet", "--ff-only", "step-2"]);
      git(["checkout", "--quiet", "step-3"]);
      break;
    case "retargeted":
      // Wave 2, item 5: step-2's PR retargeted to main and squash-merged
      // there; step-1 is up to date with its upstream but lacks the work.
      addOrigin();
      git(["push", "--quiet", "-u", "origin", "step-1"]);
      git(["checkout", "--quiet", "main"]);
      git(["merge", "--quiet", "--squash", "step-2"]);
      git(["commit", "--quiet", "-m", "step 2 (squash into main)"], 5);
      git(["push", "--quiet", "origin", "main"]);
      git(["reset", "--quiet", "--hard", "HEAD~1"]);
      git(["checkout", "--quiet", "step-3"]);
      break;
    case "four-empty":
      moveStep1("a2.txt", "more\n", "s1 more");
      git(["checkout", "--quiet", "step-4"]);
      break;
    case "broken":
      git(["checkout", "--quiet", "step-3"]);
      commitFile(cwd, "c2.txt", "more\n", "s3 more", 6);
      moveStep1("a2.txt", "more\n", "s1 more");
      git(["checkout", "--quiet", "step-3"]);
      break;
    default:
      throw new Error(`unknown stack fixture: ${kind}`);
  }
  return cwd;
}

/**
 * Fixture « bisect » : c1..c8 sur `main`, un bisect `c8` (mauvais) / `c1`
 * (bon) lancé, un commit sauté et un marqué bon ; ou, si `pathspec`, un
 * bisect limité à `b.txt`, sans marque : le décompte, les sauts et la portée
 * de `git_bisect_status`.
 */
export function fixtureBisect(pathspec = false) {
  const cwd = mkTempRepo("gw-bisect-");
  for (let i = 1; i <= 8; i++) {
    const file = pathspec && i % 3 === 0 ? "b.txt" : "a.txt";
    commitFile(cwd, file, `v${i}\n`, `c${i}`, i);
  }
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();
  const c1 = git("rev-list", "--max-parents=0", "HEAD");
  const start = ["bisect", "start", "HEAD", c1];
  if (pathspec) {
    // Only c3 and c6 touch b.txt: no mark, git would be done after one.
    git(...start, "--", "b.txt");
    return cwd;
  }
  git(...start);
  git("bisect", "skip");
  git("bisect", "good");
  return cwd;
}

/**
 * Fixture « conflicted » : `main` and `side` change each of `names`, and
 * `git merge side` stops with every one of them conflicted. `core.quotePath`
 * is left at git's default (true), the case that C-quotes non-ASCII names.
 */
export function fixtureConflicted(names) {
  const cwd = mkTempRepo("gw-conflicted-");
  const write = (content) => names.forEach((n) => {
    mkdirSync(dirname(join(cwd, n)), { recursive: true });
    writeFileSync(join(cwd, n), content);
  });
  const commitAll = (msg, i) =>
    execFileSync("git", ["-C", cwd, "commit", "--quiet", "-am", msg], {
      env: { ...process.env, ...commitEnv(i) },
    });
  write("base\n");
  execFileSync("git", ["-C", cwd, "add", "-A"]);
  commitAll("base", 0);
  execFileSync("git", ["-C", cwd, "checkout", "--quiet", "-b", "side"]);
  write("side\n");
  commitAll("side", 1);
  execFileSync("git", ["-C", cwd, "checkout", "--quiet", "main"]);
  write("main\n");
  commitAll("main", 2);
  try {
    execFileSync("git", ["-C", cwd, "merge", "side"], { stdio: "ignore" });
  } catch {
    return cwd; // the merge stops on the conflicts, as wanted
  }
  throw new Error("fixtureConflicted: the merge did not conflict");
}
