/**
 * The dev-server's registry of opened repositories: the twin of
 * `src-tauri/src/repo_registry.rs` (admission) and of
 * `src-tauri/src/commands/repo_registry.rs` (what the dialogs decide), same
 * rules and same messages. A change on one side is made on the other;
 * `tests/parity/repo-registry.test.mjs` compares them.
 *
 * What it does not protect: in `pnpm dev:web` THE PAGE IS THE TRUST ROOT. A
 * browser has no native dialog, so the folder the page names is taken as the
 * user's answer, where the app shows a window the page can neither draw nor
 * answer. What `dev:web` does prove is the refusal: a folder nobody opened is
 * refused here as it is in the app.
 *
 * In memory only, seeded from `GITWAND_DEV_OPEN_REPOS`: the user's own
 * registry file is never read or written. Admission starts no process.
 */

import { spawnSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { checkEmbeddedRepo } from "./dev-submodules.mjs";

const MAX_LISTED = 25;
/** Lines of one path in a question of the app. */
const MAX_LINES_OF_ONE = 4;
const LINE_WIDTH = 50;
const WINDOWS = process.platform === "win32";

/** A folder no entry covers. Its message is parsed by the frontend. */
export class RepoNotOpened extends Error {
  constructor(path) {
    super(`repo-not-opened: ${path}`);
    this.path = path;
  }
}

// ─── Paths ────────────────────────────────────────────────────

/** Canonical path, as the OS resolves it (never folded lexically). */
function canonicalize(p) {
  const bytes = realpathSync.native(p, "buffer");
  // Decoded with replacements, it could equal another folder's path.
  if (!isUtf8(bytes)) throw new Error("this path is not valid UTF-8");
  return bytes.toString("utf8");
}

function tryCanonicalize(p) {
  try { return canonicalize(p); } catch { return null; }
}

/** Joined like Rust's `Path::join`: an absolute `rel` replaces `base`. */
const joined = (base, rel) =>
  isAbsolute(rel) ? rel : base.endsWith(sep) ? base + rel : base + sep + rel;

/** Comparison key of a canonical path. Mirrors `record_key`. */
const key = (p) => (WINDOWS ? p.replaceAll("/", "\\").toLowerCase() : p);

/** Windows drops the dots and spaces that end a name: another folder's path. */
const hasPlainSpelling = (p) => !WINDOWS || !p.split(/[\\/]/).some((name) => /[. ]$/.test(name));

/** Whether `p` is `root` or lies below it, both as keys. */
const isUnder = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

function* ancestors(dir) {
  for (;;) {
    yield dir;
    const up = dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** `true`, `false` when it is absent, `null` when that cannot be told. */
function present(p) {
  try {
    lstatSync(p);
    return true;
  } catch (e) {
    return e.code === "ENOENT" || e.code === "ENOTDIR" ? false : null;
  }
}

/** Whether two paths reach one folder under names canonicalizing keeps apart. */
function sameFolder(a, b) {
  if (WINDOWS) return false;
  try {
    const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** The home directory, a folder containing it, or a filesystem root. */
function isBroad(path, homeDir) {
  const root = tryCanonicalize(path) ?? path;
  if (dirname(root) === root) return true;
  if (homeDir === null) return false;
  const home = tryCanonicalize(homeDir) ?? homeDir;
  const spellings = [home];
  // The volume that holds the user's files on macOS shows them here again.
  if (process.platform === "darwin") spellings.push(join("/System/Volumes/Data", home));
  return spellings.some(
    (h) => isUnder(key(h), key(root)) || [...ancestors(h)].some((a) => sameFolder(a, root)),
  );
}

// ─── Finding a folder's repository by file reads ──────────────

/** Whether `dir` has the files of a git folder. */
const isGitDir = (dir) =>
  present(join(dir, "HEAD")) === true && isDir(join(dir, "objects")) && isDir(join(dir, "refs"));

/**
 * Whether `dir` is a repository's git folder: a `.git`, or a bare root. A
 * folder with a `.git` of its own is an ordinary checkout, whose tracked files
 * may well be called `HEAD`, `objects/` and `refs/`: anyone can write those.
 */
const isGitRoot = (dir) =>
  isGitDir(dir) && (basename(dir) === ".git" || present(join(dir, ".git")) === false);

/**
 * Whether git run in `dir` may take it for a git folder, whoever wrote its
 * files. Mirrors `git_may_take`: more than git accepts, and what cannot be
 * looked at counts.
 */
export function gitMayTake(dir) {
  const has = (name) => present(join(dir, name)) !== false;
  return has("HEAD") && (has("commondir") || (has("objects") && has("refs")));
}

/**
 * Text of a git link file: `null` when it is absent, throws when unusable.
 * Only a regular file: reading a FIFO put in its place would never return.
 */
function readLink(file) {
  let bytes;
  try {
    if (!statSync(file).isFile()) throw new Error("not a regular file");
    bytes = readFileSync(file);
  }
  catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!isUtf8(bytes)) throw new Error("not UTF-8");
  return bytes.toString("utf8");
}

function linkTarget(base, text) {
  const target = text.replace(/[\r\n]+$/, "");
  if (!target) throw new Error("empty link");
  return joined(base, target);
}

/** The git folder the `.git` of `top` is, or names. Mirrors `dot_git_target`. */
function dotGitTarget(top) {
  const dotGit = join(top, ".git");
  if (statSync(dotGit).isDirectory()) return canonicalize(dotGit);
  const text = readLink(dotGit);
  if (!text?.startsWith("gitdir: ")) throw new Error("not a git link");
  return canonicalize(linkTarget(top, text.slice("gitdir: ".length)));
}

/** `core.worktree` in the text of a git config. Mirrors `core_worktree_in`. */
function coreWorktreeIn(text) {
  let inCore = false;
  let found = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) inCore = line.toLowerCase() === "[core]";
    const at = line.indexOf("=");
    if (!inCore || at < 0 || line.slice(0, at).trim().toLowerCase() !== "worktree") continue;
    let value = "";
    let quoted = false;
    const chars = [...line.slice(at + 1).trim()];
    for (let i = 0; i < chars.length; i++) {
      if (chars[i] === '"') quoted = !quoted;
      else if (chars[i] === "\\") value += chars[++i] ?? "";
      else if (!quoted && "#;".includes(chars[i])) {
        value = value.trimEnd();
        break;
      } else value += chars[i];
    }
    found = value;
  }
  return found;
}

/**
 * The checkout the config of `gitDir` names (`core.worktree`: git writes it
 * for a submodule), or null. Mirrors `core_worktree`.
 */
function coreWorktree(gitDir) {
  for (const name of ["config.worktree", "config"]) {
    try {
      const value = coreWorktreeIn(readLink(join(gitDir, name)) ?? "");
      if (value) return canonicalize(joined(gitDir, value));
    } catch { /* unreadable: names nothing */ }
  }
  return null;
}

/** Mirrors `works_elsewhere`: whether `gitDir` works, or may, on another folder than `top`. */
const worksElsewhere = (gitDir, top) =>
  ["config", "config.worktree"].some((name) => {
    const file = join(gitDir, name);
    if (present(file) === false) return false;
    try {
      if (!statSync(file).isFile()) return true;
      // Only the path has to be readable, not a comment character or a name.
      const text = readFileSync(file, "utf8");
      if (text.split("\n").some((line) => /\]\s*worktree\s*$/i.test(line.split("=")[0]))) return true;
      const named = coreWorktreeIn(text);
      return named !== null && (named.includes("\uFFFD") || canonicalize(linkTarget(gitDir, named)) !== top);
    } catch {
      return true;
    }
  });

/**
 * The checkouts, as keys, that the git folders holding `found` point back at,
 * read once for a check. Mirrors `Located::named`.
 */
const namedCheckouts = (found) =>
  (found.named ??= [...ancestors(found.gitDir)]
    .filter(isGitRoot)
    .map(coreWorktree)
    .filter((checkout) => checkout !== null)
    .map(key));

/**
 * Whether the linked checkout `found` is one of the repository opened at
 * `entry`: git reports the root of a submodule, or of a git folder kept under
 * another name, as that folder. The entry's own `.git` may name it, but anyone
 * can write such a file: the folder must be inside the entry, or point back at
 * it. A repository also speaks for the submodules in its git folder, unless it
 * is home-level. The entry's stored path decides first: nothing is read of one
 * it rules out, whose disk may not answer. Mirrors `owns`.
 */
function owns(entry, found) {
  if (key(found.root) === key(entry.path)) return true;
  if (!isUnder(key(found.gitDir), key(entry.path)) && !namedCheckouts(found).includes(key(entry.path))) return false;
  const top = tryCanonicalize(entry.path);
  let own;
  try { own = dotGitTarget(top); } catch { return false; }
  if (!isGitRoot(own) || present(join(own, "commondir")) !== false) return false;
  if (!isUnder(key(own), key(top)) && coreWorktree(own) !== top) return false;
  if (found.gitDir === own) return true;
  if (entry.broad || !isUnder(found.gitDir, own)) return false;
  const [first, , third] = relative(own, found.gitDir).split(sep);
  return first === "modules" || (first === "worktrees" && third === "modules");
}

/**
 * For the main root git reports as a git folder (a submodule's): its checkout,
 * and the outermost repository that keeps it. Mirrors `kept_in`.
 */
export function keptIn(mainRoot) {
  const gitDir = tryCanonicalize(mainRoot);
  if (gitDir === null || !isGitRoot(gitDir)) return null;
  const checkout = coreWorktree(gitDir);
  if (checkout === null) return null;
  const keepers = [...ancestors(checkout)].filter((dir) => {
    try { return isUnder(gitDir, dotGitTarget(dir)); } catch { return false; }
  });
  return keepers.length ? { outermost: keepers.at(-1), checkout } : null;
}

/**
 * The repository of the checkout at `top` as `{ root, top, linked, gitDir }`, `null`
 * when it has no `.git` or a broken one. A linked worktree wrote its own link,
 * so that proves nothing: the repository must hold its admin folder, and that
 * folder must point back at `top`.
 */
function fromDotGit(top) {
  try {
    const gitdir = dotGitTarget(top);
    const itself = { root: top, top, linked: false, gitDir: gitdir };
    if (statSync(join(top, ".git")).isDirectory()) return itself;

    const commonText = readLink(join(gitdir, "commondir"));
    // A submodule, or a git folder kept elsewhere: its own repository.
    if (commonText === null) return isGitRoot(gitdir) ? itself : null;
    const common = canonicalize(linkTarget(gitdir, commonText));
    if (!isGitRoot(common) || dirname(gitdir) !== join(common, "worktrees")) return null;

    const backText = readLink(join(gitdir, "gitdir"));
    if (backText === null) return null;
    const back = linkTarget(gitdir, backText);
    if (basename(back) !== ".git" || canonicalize(dirname(back)) !== top) return null;
    return { root: basename(common) === ".git" ? dirname(common) : common, top, linked: true, gitDir: common };
  } catch {
    return null;
  }
}

/** The checkout the canonical folder `dir` is in, or `null`. */
function locate(dir) {
  for (const d of ancestors(dir)) {
    const dotGit = present(join(d, ".git"));
    if (dotGit === null) return null;
    if (dotGit) return fromDotGit(d);
    // A `.git` folder belongs to the folder above it.
    if (basename(d) !== ".git" && gitMayTake(d)) {
      try {
        const common = present(join(d, "commondir")) === false ? null : readLink(join(d, "commondir"));
        return { root: d, top: d, linked: false, gitDir: common === null ? d : canonicalize(linkTarget(d, common)) };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** `dir` and the folders above it, up to `root` (left out). Mirrors `up_to`. */
function* upTo(dir, root) {
  for (const d of ancestors(dir)) {
    if (d === root) return;
    yield d;
  }
}

/** Mirrors `has_dot_git`: whether git uses the `.git` of `dir`. */
function hasDotGit(dir) {
  const dotGit = join(dir, ".git");
  try {
    return lstatSync(dotGit).isDirectory() ? gitMayTake(dotGit) : true;
  } catch {
    return present(dotGit) !== false;
  }
}

/**
 * Whether git passes over the `.git` of `dir`, a folder that is damaged, and
 * goes on with `dir` itself, then above. Mirrors `is_passed_over`: what
 * git refuses in `HEAD` must never be taken for sound here.
 */
function isPassedOver(dir) {
  const dotGit = join(dir, ".git");
  if (!isDir(dotGit)) return false;
  const head = join(dotGit, "HEAD");
  const namesACommit = () => {
    if (lstatSync(head).isSymbolicLink()) return readlinkSync(head).startsWith("refs/");
    if (!statSync(head).isFile()) return false;
    // git reads no more of it.
    const text = readFileSync(head).subarray(0, 255).toString("latin1");
    return /^(ref:[ \t\r\n]*refs\/|([0-9a-fA-F]{40}|[0-9a-fA-F]{64})[ \t\r\n]*$)/.test(text);
  };
  // Entered, not only seen: git asks for that too.
  const canEnter = (name) => isDir(join(dotGit, name)) && present(join(dotGit, name, "x")) !== null;
  try {
    return !(namesACommit() && canEnter("objects") && canEnter("refs"));
  } catch {
    return true;
  }
}

/**
 * What git run in `dir` finds before the opened `root`, which is not looked at:
 * the checkout there, `null` for none, `false` for a folder it takes for a git
 * folder, or that cannot be told from one. Mirrors `found_below`.
 */
function foundBelow(dir, root) {
  // The first checkout, when its `.git` is damaged.
  let damaged = null;
  for (const d of upTo(dir, root)) {
    if (hasDotGit(d)) {
      // Two repositories, one for git and one for libgit2.
      if (!isPassedOver(d)) return damaged === null && d;
      damaged ??= d;
    }
    // A `.git` folder belongs to the folder above it.
    if (basename(d) !== ".git" && gitMayTake(d)) return false;
  }
  return damaged;
}

/** Whether git finds a repository from `dir`. Mirrors `repo_root_of(dir).is_some()`. */
export function isInRepository(dir) {
  return locate(dir) !== null;
}

/**
 * Mirrors `is_outside_any_repository`: nothing at or above the canonical `dir`
 * even looks like a repository. A broken or forged `.git` does.
 */
const isOutsideAnyRepository = (dir) =>
  [...ancestors(dir)].every(
    (d) => present(join(d, ".git")) === false && (basename(d) === ".git" || !gitMayTake(d)),
  );

/** Mirrors `root_to_open`: a submodule's worktree is opened by its own folder. */
function rootToOpen(path) {
  const dir = tryCanonicalize(path);
  const found = dir && locate(dir);
  if (!found) return null;
  return found.root.split(sep).includes(".git") ? found.top : found.root;
}

/**
 * Mirrors `in_git_folder`: whether a resolved path is git's own. `checkout`:
 * the path itself when a worktree is about to be made there.
 */
export function inGitFolder(path, checkout = null) {
  const isDotGit = (name) => {
    const n = name.toLowerCase();
    // `.git::$INDEX_ALLOCATION`, `.git.` and `.git ` are `.git` on Windows.
    return (WINDOWS ? n.split(":")[0].replace(/[. ]+$/, "") : n) === ".git";
  };
  // GitWand 3.x made a submodule's tasks beside its git folder, so in the
  // superproject's (`.git/modules/<sub>.worktrees/<task>`, or below
  // `.git/worktrees/<w>/` for the submodule of a task): such a checkout is
  // the user's, and only what is git's below it is refused.
  const task = [...ancestors(path)].find((dir) => {
    const store = dirname(dir);
    if (!store.endsWith(".worktrees") || !store.split(sep).some(isDotGit)) return false;
    const found = fromDotGit(dir);
    if (!found?.linked || `${found.gitDir}.worktrees` !== store) return false;
    const names = store.split(sep).slice(store.split(sep).findIndex(isDotGit) + 1);
    return names[0] === "modules" || (names[0] === "worktrees" && names[2] === "modules");
  });
  const below = task === undefined ? path : relative(task, path);
  if (below.split(sep).some(isDotGit)) return true;
  // A bare repository's worktrees are often checked out inside it: their files
  // are not git's, unless the checkout sits where git keeps its own.
  const gitOwn = ["worktrees", "modules", "hooks", "objects", "refs", "info", "logs"];
  const isCheckout = (dir) => {
    const dotGit = join(dir, ".git");
    return isDir(dotGit) ? isGitDir(dotGit) : fromDotGit(dir) !== null;
  };
  for (const dir of ancestors(path)) {
    if (dir === task) return false;
    if (isCheckout(dir)) checkout ??= dir;
    else if (gitMayTake(dir)) {
      const place = checkout === null ? null : relative(dir, checkout).split(sep)[0];
      if (place === null || gitOwn.includes(place.toLowerCase())) return true;
    }
  }
  return false;
}

/** Start of `openedFile`'s refusal of a file git does not track. */
export const UNTRACKED = "not tracked by git in this home-level repository";

/**
 * A file of an opened folder (`requireOpened`'s answer). Mirrors
 * `RepoDir::file`: never one of git's own and, in a home-level repository,
 * only a file git tracks. `safeRepoPath` and `git` (the binary) are the
 * dev-server's.
 */
export function openedFile(dir, rel, { safeRepoPath, git }) {
  const path = pathInCommits(dir, rel, { safeRepoPath });
  if (dir.entry.broad && !isTracked(dir, path, rel, git)) {
    throw new Error(`${UNTRACKED}: ${rel}`);
  }
  return path;
}

/** `openedFile` for the main worktree git names. Mirrors `file_of_main_worktree`. */
export const fileOfMainWorktree = (root, rel, { safeRepoPath, git, home = homedir() }) =>
  openedFile({ path: root, entry: { broad: isBroad(root, home) } }, rel, { safeRepoPath, git });

/** Mirrors `RepoDir::path_in_commits`: a name git alone looks up, in commits. */
export function pathInCommits(dir, rel, { safeRepoPath }) {
  const path = safeRepoPath(dir.path, rel);
  if (!isUnder(path, dir.path)) throw new Error(`cwd changed since it was checked: ${dir.path}`);
  if (inGitFolder(path)) throw new Error(`inside the git folder: ${rel}`);
  return path;
}

/** Mirrors `RepoDir::tracks`: whether the resolved `path` is a file of the index. */
function isTracked(dir, path, rel, git) {
  const failed = (why) => new Error(`cannot check that git tracks ${rel}: ${why}`);
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || st.isDirectory()) return false;
  } catch { /* a deleted file may still be tracked */ }
  const top = locate(dir.path)?.top;
  if (!top) throw failed("no repository found");
  const inTop = relative(top, path);
  const r = spawnSync(git, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", inTop], {
    cwd: top,
    encoding: "utf-8",
  });
  if (r.error) throw failed(r.error.message);
  if (r.status === 1) return false;
  if (r.status !== 0) throw failed(r.stderr.trim());
  // A deleted folder still matches the files it had, all deeper than itself.
  const depth = inTop.split(sep).length;
  return r.stdout.split("\n").filter(Boolean).every((line) => line.split("/").length === depth);
}

/**
 * Mirror of Rust `plain_folder_name` (commands/ops.rs): a folder name without
 * what a disk ignores in it (case, Windows endings, invisible characters).
 */
const plainFolderName = (name) =>
  name
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .split(":")[0]
    .replace(/[. ]+$/, "")
    .toLowerCase();

/** Mirror of Rust `is_git_folder_name` (commands/ops.rs). */
export function isGitFolderName(name) {
  const base = plainFolderName(name);
  return base === ".git" || base === "git~1";
}

/**
 * Mirror of Rust `check_clone_destination`: the refusal, or null. Git takes a
 * folder named `.git` for the repository of every folder beside it, and runs
 * what its files say: those of the clone or of the worktree.
 */
function cloneDestinationError(dest) {
  return dest.split(WINDOWS ? /[\\/]/ : "/").some(isGitFolderName)
    ? `This folder name is reserved by Git: ${dest}`
    : null;
}

/** Mirror of Rust `check_new_folder_name`, for submodules: the refusal, or null. */
export function newFolderNameError(path) {
  return isGitFolderName(basename(path)) ? `This folder name is reserved by Git: ${path}` : null;
}

/** Mirror of Rust `is_config_folder_name`. APFS reads the letter U+FB01 as `fi`. */
function isConfigFolderName(name) {
  const base = plainFolderName(name).replaceAll("\ufb01", "fi");
  return base === ".config" || base === "config~1";
}

/** Mirror of Rust `is_git_settings_folder_name`: a spelling of `git`. */
const isGitSettingsFolderName = (name) => plainFolderName(name) === "git";

/**
 * Whether the canonical `dir` is the `.config` of the home directory, where
 * git reads `git/config`. Mirrors `is_home_config`.
 */
const isHomeConfig = (dir, home) =>
  (isBroad(dirname(dir), home) && isConfigFolderName(basename(dir))) ||
  (home !== null && tryCanonicalize(join(home, ".config")) === dir);

/** The folder `dest` will be once made, its existing part resolved. Mirrors `destination`. */
function destination(dest) {
  // Only what does not exist at all is taken as written: a link that leads
  // nowhere yet would have the folder made at its target.
  const missing = [];
  let base = dest;
  while (present(base) === false && dirname(base) !== base) {
    missing.unshift(basename(base));
    base = dirname(base);
  }
  try { return join(canonicalize(base), ...missing); }
  catch (e) { throw new Error(`the destination does not resolve: ${dest} (${e.message})`); }
}

/**
 * Where a command may make the new folder `dest`, resolved: the check every
 * clone and every new worktree goes through, before anything is created.
 * Mirrors `Registry::new_folder`. `worktree`: a bare repository takes its
 * worktrees inside its folder, but no clone.
 */
export function newFolder(dest, { worktree, home = homedir() }) {
  if (!isAbsolute(dest) || dest.split(WINDOWS ? /[\\/]/ : "/").includes("..")) {
    throw new Error(`the destination must be absolute, without \`..\`: ${dest}`);
  }
  const reserved = cloneDestinationError(dest);
  if (reserved) throw new Error(reserved);
  const target = destination(dest);
  if (inGitFolder(target, worktree ? target : null)) {
    throw new Error(`the destination is inside a git folder: ${dest}`);
  }
  const isSettings = (dir) =>
    isHomeConfig(dirname(dir), home) && isGitSettingsFolderName(basename(dir));
  if (isHomeConfig(target, home) || [...ancestors(target)].some(isSettings)) {
    throw new Error(`git reads its own settings from .config in the home folder: ${dest}`);
  }
  return target;
}

/**
 * Whether git may rewrite the worktree links of the repository from this
 * opened folder. Mirrors `RepoDir::is_checkout`: a folder inside may hold
 * tracked files that look like a repository; a worktree of the opened one is
 * told by the repository itself.
 */
export function isCheckoutOfEntry(dir) {
  if (dir.how !== "inside") return true;
  const found = locate(dir.path);
  return Boolean(found?.linked && found.top === dir.path && owns(dir.entry, found));
}

/**
 * Whether the `.git` file of `path` names a worktree of the repository the
 * opened folder `dir` is in. Mirrors `RepoDir::has_worktree`.
 */
export function isWorktreeOf(dir, path) {
  try {
    const file = canonicalize(join(path, ".git"));
    const text = readLink(file);
    if (!text?.startsWith("gitdir: ")) return false;
    const named = canonicalize(linkTarget(dirname(file), text.slice("gitdir: ".length)));
    return dirname(named) === join(locate(canonicalize(dir.path)).gitDir, "worktrees");
  } catch {
    return false;
  }
}

/** Mirrors `guard::check_still_linked`, which says why. */
export function checkStillLinked(repo, worktree) {
  if (isWorktreeOf({ path: repo }, worktree)) return;
  throw new Error(
    `Not a linked worktree of this repository: ${worktree}. Git still lists it, but its folder belongs `
    + "to another repository now, or lost its link to this one.",
  );
}

/**
 * The place, still listed by the repository of `dir`, where another worktree is
 * now, or null. Mirrors `RepoDir::place_taken`, which says why.
 */
export function placeTaken(dir, paths) {
  const gone = (e) => e.code === "ENOENT" || e.code === "ENOTDIR";
  const orNull = (read) => {
    try { return read(); } catch (e) { if (gone(e)) return null; throw e; }
  };
  /** The admin folder that the `.git` file at `link` names, or null. */
  const named = (link) => {
    const file = orNull(() => canonicalize(link));
    if (file === null || statSync(file).isDirectory()) return null;
    const target = readLink(file)?.match(/^gitdir: (.*?)[\r\n]*$/s)?.[1];
    return target ? orNull(() => canonicalize(joined(dirname(file), target))) : null;
  };
  const own = join(locate(dir.path).gitDir, "worktrees");
  const relinked = (paths.length ? paths : [dir.path]).map((p) => {
    try { return named(join(String(p), ".git")); } catch { return null; }
  });
  for (const name of orNull(() => readdirSync(own)) ?? []) {
    const admin = canonicalize(join(own, name));
    if (relinked.includes(admin)) continue;
    if (!orNull(() => statSync(join(admin, "gitdir")))?.isFile()) continue;
    const text = readLink(join(admin, "gitdir")).replace(/[\r\n]+$/, "");
    if (!text) continue;
    const link = joined(admin, text);
    const there = named(link);
    if (there !== null && there !== admin) return tryCanonicalize(dirname(link)) ?? dirname(link);
  }
  return null;
}

/** Mirrors `disguises`: a path that would fake, reorder or blank a line of a list. */
const disguises = (path) =>
  /[\p{Cc}\u00ad\u034f\u061c\u115f\u1160\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/u.test(path);

/** Mirrors `lines_of`: the lines `path` takes in a native alert, estimated. */
export function linesOf(path) {
  let width = 0;
  for (const c of path) width += c < "\u1100" ? 1 : 2;
  return Math.ceil(width / LINE_WIDTH);
}

// ─── Registry ─────────────────────────────────────────────────

/**
 * @param {{ seed?: string[], home?: string | null }} opts `seed`: folders open
 *   from the start; `home`: what makes a repository home-level (`broad`).
 */
export function createRepoRegistry({ seed = [], home = null } = {}) {
  /** @type {{ path: string, kind: string, broad: boolean, via: string, addedAt: number, ownGit?: true }[]} */
  let entries = [];
  let migrated = false;
  /** Parents picked for a clone in this session. */
  const parents = new Set();

  /** An entry as it holds for the checkout at `top`, which may be home-level. */
  const entryAt = (e, top) => ({ ...e, broad: e.broad || isBroad(top, home) });

  /** Mirrors `broad_folder`: the repository, or the worktree `path` is in. */
  function opensHome(root, path) {
    const dir = tryCanonicalize(path);
    const top = dir && locate(dir)?.top;
    return isBroad(root, home) || Boolean(top && isBroad(top, home));
  }

  /**
   * Whether the checkout at `top`, below the opened `root`, is as open as it.
   * Mirrors `is_open_below`, which says why.
   */
  function isOpenBelow(top, root, depth = 0) {
    try {
      const gitDir = dotGitTarget(top);
      if (present(join(gitDir, "commondir")) !== false) {
        const found = fromDotGit(top);
        return Boolean(found?.linked) && isWorktreeBelow(found, root, depth);
      }
      if (!gitMayTake(gitDir) || worksElsewhere(gitDir, top)) return false;
      if (isUnder(gitDir, top)) {
        // `git-new-workdir` links these to another repository's.
        return ["config", "objects", "refs"].every((name) => {
          try { return !lstatSync(join(gitDir, name)).isSymbolicLink(); } catch { return true; }
        });
      }
      // A submodule: its git folder is in that of the checkout around it.
      const around = [...upTo(dirname(top), root), root].find(hasDotGit);
      return around !== undefined
        && isUnder(gitDir, join(dotGitTarget(around), "modules"))
        && (around === root || isOpenBelow(around, root, depth));
    } catch {
      return false;
    }
  }

  /** Mirrors `is_worktree_below`: a linked worktree of an opened repository, or of one below it. */
  function isWorktreeBelow(found, root, depth = 0) {
    const isOwner = (e) => e.kind === "repo" && !e.broad && owns(e, found) && !isBroad(e.path, home);
    if (locate(root)?.gitDir === found.gitDir || entries.some(isOwner)) return true;
    let main = found.root;
    if (basename(found.gitDir) !== ".git") {
      main = coreWorktree(found.gitDir);
      try { if (main === null || dotGitTarget(main) !== found.gitDir) return false; } catch { return false; }
    }
    // Worktrees that hold each other's repository would never end.
    const opened = depth < 4 && admission(main, depth + 1);
    return Boolean(opened) && !opened.entry.broad;
  }

  /** Mirrors `RepoDir::embedded`: `{ dir, isOpen, state }` of `rel`, a path git listed from `dir`. */
  function embeddedRepo(dir, rel, tools) {
    const top = locate(dir.path)?.top;
    if (top === undefined) throw new RepoNotOpened(dir.path);
    const isOpen = (path) => {
      const below = foundBelow(path, top);
      return below === null || (below && isOpenBelow(below, top)) || isAdmitted(path);
    };
    return checkEmbeddedRepo(dir.path, rel, isOpen, tools);
  }

  /** Mirrors `RepoDir::submodule`: the folder for git to run in, `null` when it is not initialised. */
  function submoduleOf(dir, rel, tools) {
    const found = embeddedRepo(dir, rel, tools);
    if (found.state === "ok") return found.dir;
    if (found.state === "not-initialized") return null;
    if (!found.isOpen) throw new RepoNotOpened(found.dir);
    throw new Error(`submodule not opened: git would find another repository at ${rel}`);
  }

  /** The entry that covers the canonical folder `dir`. Mirrors `admission_at`. */
  function admission(dir, depth = 0) {
    const k = key(dir);
    // The nearest root first: it answers without a home-level one's limits.
    const roots = entries
      .filter((e) => e.kind === "repo")
      .sort((a, b) => b.path.length - a.path.length);
    // Mirrors `is_replaced`: it lost its `.git`, and git finds another repository.
    const isReplaced = (e) =>
      e.ownGit === true && present(join(e.path, ".git")) === false && !isOutsideAnyRepository(e.path);
    const exact = roots.find((e) => key(e.path) === k && !isReplaced(e));
    if (exact) return { how: "root", entry: entryAt(exact, dir) };

    // What git finds between the folder and the root is not always the root's.
    // A home-level root speaks for its own checkout only, not for the
    // repositories below it.
    const inside = roots
      .filter((e) => isUnder(k, key(e.path)) && !isReplaced(e))
      .map((e) => entryAt(e, e.path))
      .find((e) => {
        const root = [...ancestors(dir)].find((d) => key(d) === key(e.path));
        const below = foundBelow(dir, root);
        if (below !== null) return below !== false && !e.broad && isOpenBelow(below, root, depth);
        if (!e.broad) return true;
        const own = locate(root);
        return Boolean(own) && !own.linked && key(own.root) === key(e.path);
      });
    if (inside) return { how: "inside", entry: inside };

    // Every checkout above, not only the nearest: a submodule in a task's
    // worktree is as open as the worktree.
    for (const d of ancestors(dir)) {
      const found = fromDotGit(d);
      if (!found?.linked) continue;
      const main = roots.find((e) => key(e.path) === key(found.root)) ?? roots.find((e) => owns(e, found));
      const entry = main && entryAt(main, found.top);
      if (!entry) continue;
      const below = foundBelow(dir, found.top);
      if (below === null || (below && !entry.broad && isOpenBelow(below, found.top, depth))) {
        return { how: "linked-worktree", entry };
      }
    }
    return null;
  }

  /**
   * `{ path, how, entry }` for a folder the backend may work in, `path` being
   * canonical. Throws `RepoNotOpened`, or another error when it is missing.
   */
  function admit(dir) {
    let path;
    try {
      if (!isAbsolute(dir)) throw new Error("not an absolute path");
      path = canonicalize(dir);
    } catch (e) {
      throw new Error(`cwd does not resolve: ${e.message}`);
    }
    const found = hasPlainSpelling(path) && admission(path);
    if (!found) throw new RepoNotOpened(path);
    return { path, ...found };
  }

  /**
   * Refuses a new worktree at `dest` of the repository opened at `cwd` when it
   * would not be opened with it, before anything is made. Mirrors
   * `Registry::check_new_worktree`.
   */
  function checkNewWorktree(cwd, dest) {
    const dir = tryCanonicalize(cwd);
    const repo = dir !== null && isAdmitted(dir) ? locate(dir) : null;
    // A relative path is refused where it is used.
    if (!repo || !isAbsolute(dest)) return;
    const { gitDir } = repo;
    const target = destination(dest);
    const root = basename(gitDir) === ".git" ? dirname(gitDir) : gitDir;
    const found = { root, top: target, linked: true, gitDir };
    const holds = (e) => {
      const opened = !e.broad && isUnder(key(target), key(e.path)) ? tryCanonicalize(e.path) : null;
      return opened !== null && isWorktreeBelow(found, opened);
    };
    const covers = (e) => holds(e) || owns(e, found);
    if (entries.some((e) => e.kind === "repo" && covers(e))) return;
    // A worktree of a submodule can be opened alone: the repository that would
    // open the new one is not.
    const main = repo.linked ? coreWorktree(gitDir) : null;
    let isMain = false;
    try { isMain = main !== null && dotGitTarget(main) === gitDir; } catch { /* no checkout there */ }
    if (isMain) {
      throw new Error(
        `the worktree could not be opened with its repository: only the linked worktree ${repo.top} is opened. ` +
          `Open the repository itself: ${main}`,
      );
    }
    throw new Error(
      `the worktree could not be opened with its repository: its git folder ${gitDir} does not name ${repo.top} ` +
        "(core.worktree). Create it inside the repository's folder instead",
    );
  }

  function isAdmitted(path) {
    try { return Boolean(admit(path)); } catch { return false; }
  }

  /** `admit` for a route's `cwd`. Mirrors `RepoDir::parse`. */
  function requireOpened(cwd) {
    if (typeof cwd !== "string" || !cwd.trim()) throw new Error("cwd must not be empty");
    if (!isAbsolute(cwd)) throw new Error(`cwd must be absolute (got: ${cwd})`);
    const admitted = admit(cwd);
    if (!isDir(admitted.path)) throw new Error("not a directory");
    return admitted;
  }

  function register(path, kind, via) {
    let canonical;
    try { canonical = canonicalize(path); }
    catch (e) { throw new Error(`cannot open ${path}: ${e.message}`); }
    if (!isDir(canonical)) throw new Error(`not a directory: ${path}`);
    if (!hasPlainSpelling(canonical)) {
      throw new Error(`a folder name ends with a dot or a space: ${path}`);
    }
    const ownGit = present(join(canonical, ".git")) !== false;
    const known = entries.find((e) => e.kind === kind && key(e.path) === key(canonical));
    if (known && (known.ownGit === true) === ownGit) return;
    // Opened again after it was replaced: the choice is about what is there now.
    entries = entries.filter((e) => e !== known);
    entries.push({
      path: canonical,
      kind,
      broad: isBroad(canonical, home),
      via,
      addedAt: Math.floor(Date.now() / 1000),
      ...(ownGit ? { ownGit } : {}),
    });
  }

  function forget(path) {
    const before = entries.length;
    entries = entries.filter((e) => key(e.path) !== key(path));
    return entries.length < before;
  }

  /** As stored: no folder is looked at, as in the app. */
  const list = () => entries.map((e) => ({ ...e }));

  function reportOf(path) {
    const told = (state, folder = null, isRoot = false, coveredBy = null) => ({ path, state, sessionOnly: null, isRoot, folder, coveredBy });
    try {
      const found = admit(path);
      return told("admitted", found.path, found.how === "root", found.entry.path);
    } catch (e) {
      if (!(e instanceof RepoNotOpened)) return told("missing");
      return told(isOutsideAnyRepository(e.path) ? "not-a-repository" : "not-opened", e.path);
    }
  }

  /**
   * `sessionOnly` stays null: a browser session has nothing to save.
   * `without`: as if that folder had been forgotten, which changes nothing;
   * the answer then names the opened folder that still covers each one.
   */
  function check(paths, without) {
    if (without == null) return paths.map((path) => ({ ...reportOf(path), coveredBy: null }));
    const all = entries;
    entries = entries.filter((e) => key(e.path) !== key(without));
    try {
      return paths.map(reportOf);
    } finally {
      entries = all;
    }
  }

  /** Opens what the page's picker returned. Mirrors `open_picked`. */
  function open(purpose, path) {
    const answer = (registered) => ({ path, registered, sessionOnly: null });
    if (!["repo", "scope"].includes(purpose)) {
      throw new Error(`unknown purpose: ${purpose}`);
    }
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("path must be absolute");
    if (purpose === "scope") return answer(false);
    try {
      admit(path);
    } catch (e) {
      if (!(e instanceof RepoNotOpened)) throw e;
      const root = rootToOpen(path);
      if (root === null) return answer(false);
      register(root, "repo", "dialog");
      admit(path);
    }
    return answer(true);
  }

  /** Mirrors `admit_listed`, without the question. */
  function admitListed(reason, paths) {
    if (reason !== "migration") throw new Error(`unknown reason: ${reason}`);
    if (!Array.isArray(paths)) throw new Error("migration takes paths");
    if (migrated) throw new Error("the folders opened before were already asked about");
    if (paths.length > MAX_LISTED) {
      throw new Error(`too many folders: ${paths.length} (at most ${MAX_LISTED})`);
    }

    const roots = new Set();
    for (const path of paths) {
      if (isAdmitted(path) || !isAbsolute(path) || disguises(path)) continue;
      const root = rootToOpen(path);
      if (root === null || disguises(root) || linesOf(root) > MAX_LINES_OF_ONE) continue;
      if (opensHome(root, path)) continue;
      roots.add(root);
    }
    for (const root of roots) register(root, "repo", reason);

    const answer = {
      admitted: [],
      leftOut: [],
      // Never filled here: Node looks at the folders one after the other, without a limit.
      noAnswer: [],
      sessionOnly: null,
    };
    for (const path of paths) (isAdmitted(path) ? answer.admitted : answer.leftOut).push(path);
    migrated = true;
    return answer;
  }

  /** Remembers a parent folder for the clones of this session. */
  function pickParent(path) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("path must be absolute");
    try { parents.add(canonicalize(path)); }
    catch (e) { throw new Error(`cannot open ${path}: ${e.message}`); }
    return path;
  }

  /** Where a clone to `dest` may be written. Mirrors `clone_destination`. */
  function cloneDestination(dest) {
    if (!isAbsolute(dest)) throw new Error(`destination must be absolute (got: ${dest})`);
    const reserved = cloneDestinationError(dest);
    if (reserved) throw new Error(reserved);
    const name = basename(dest);
    if (!name || name === "." || name === "..") throw new Error(`invalid destination: ${dest}`);
    let parent;
    try { parent = canonicalize(dirname(dest)); }
    catch (e) { throw new Error(`destination does not resolve: ${e.message}`); }
    if (!parents.has(parent)) {
      throw new Error(`choose the destination folder again: ${parent} was not picked in this session`);
    }
    const target = join(parent, name);
    newFolder(target, { worktree: false, home });
    let free = true;
    if (present(target)) {
      try { free = lstatSync(target).isDirectory() && readdirSync(target).length === 0; }
      catch { free = false; }
    }
    if (!free) {
      throw new Error(`destination path '${dest}' already exists and is not an empty directory`);
    }
    return target;
  }

  /**
   * Opens the repository just cloned to `target`, if one was made there: not a
   * link, and in the same folder. The disk may spell its name another way.
   */
  function registerClone(target) {
    const own = tryCanonicalize(target);
    if (own === null || !lstatSync(target).isDirectory() || dirname(own) !== dirname(target)) return;
    if (locate(own)?.root === own) register(own, "repo", "clone");
  }

  for (const path of seed) register(path, "repo", "dialog");

  return {
    admit, checkNewWorktree, requireOpened, embeddedRepo, submoduleOf, register, forget, list, check, open, admitListed,
    pickParent, cloneDestination, registerClone,
  };
}
