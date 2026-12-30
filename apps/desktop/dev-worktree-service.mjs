// v3.13 — Dev-server mirror of the Rust worktree service
// (`src-tauri/src/worktree/`): slug, settings, base resolution, include,
// the record, creation and hooks. Same rules and error strings; git and the
// hooks run through argument arrays, never an interpolated shell string
// built by GitWand. Kept in its own module so tests import it directly.

import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { checkStillLinked, isGitFolderName, keptIn, newFolder } from "./devRepoRegistry.mjs";
import { identityArgs } from "./dev-identity.mjs";
import { devIsBranchName } from "./dev-stack-service.mjs";
import { devForgetWorktree } from "./dev-worktree-forget.mjs";
import { devAssertTrusted, devHooksFromRcText, mainWorktreeRoot, readRcText, refusedRc } from "./dev-worktree-trust.mjs";
import {
  devLiftIfStale,
  devTasksArchiveRemoved,
  devTasksForgetActiveAt,
  devTasksForgetSnapshot,
  devTasksLoad,
  devTasksPutBack,
  devTasksUnarchive,
  devTasksUpsertCreated,
} from "./dev-worktree-tasks.mjs";

export const FETCH_TIMEOUT_MS = 20_000;
export const URL_TIMEOUT_MS = 10_000;

// No output cap, like the Rust service: on a large repo, status or ls-files
// output runs past Node's 1 MB default and fails with ENOBUFS.
const git = (cwd, args, opts = {}) =>
  execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity, ...opts }).trim();
const gitOk = (cwd, args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", maxBuffer: Infinity });
  return r.status === 0 ? r.stdout.trim() : null;
};
const nowSecs = () => Math.floor(Date.now() / 1000);
const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};

/** `[a-z0-9][a-z0-9-]{0,62}` or null, as `slug::slugify`. */
export function devSlugify(name) {
  let slug = "";
  for (const ch of String(name ?? "")) {
    if (/^[A-Za-z0-9]$/.test(ch)) slug += ch.toLowerCase();
    else if (slug && !slug.endsWith("-")) slug += "-";
  }
  slug = slug.slice(0, 63).replace(/-+$/, "");
  return slug || null;
}

// ── Settings ────────────────────────────────────────────────────────────────

const nonBlank = (v) => (typeof v === "string" && v.trim() !== "" ? v : null);

/** `{ dir, include }` from the main worktree, as `settings::read_settings`. */
export function devReadSettings(mainRoot) {
  let wt;
  try {
    wt = JSON.parse(readRcText(mainRoot))?.worktree;
  } catch {
    wt = undefined;
  }
  const include = [];
  for (const e of Array.isArray(wt?.include) ? wt.include : []) {
    if (nonBlank(e)) include.push({ path: e, mode: "copy" });
    else if (e && typeof e === "object" && !Array.isArray(e) && nonBlank(e.path)) {
      const mode = e.mode === undefined ? "copy" : e.mode;
      if (mode === "copy" || mode === "symlink") include.push({ path: e.path, mode });
    }
  }
  try {
    for (const raw of readFileSync(join(mainRoot, ".worktreeinclude"), "utf-8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (!include.some((x) => x.path === line)) include.push({ path: line, mode: "copy" });
    }
  } catch {
    /* no file */
  }
  return { dir: nonBlank(wt?.dir), include };
}

/** Mirror of `settings::worktrees_dir`. */
function devWorktreesDir(mainRoot, settings) {
  if (settings.dir && isAbsolute(settings.dir)) return settings.dir;
  if (settings.dir) return join(mainRoot, settings.dir);
  // A submodule's main root is in the superproject's git folder.
  const kept = keptIn(mainRoot);
  if (kept) {
    const name = [basename(kept.outermost), ...relative(kept.outermost, kept.checkout).split(sep).filter(Boolean)].join("-");
    return join(dirname(kept.outermost), `${name}.worktrees`);
  }
  return join(dirname(mainRoot), `${basename(mainRoot)}.worktrees`);
}

const UNCONFIRMED_DIR = "worktree-dir-unconfirmed: ";

/** Mirror of `settings::resolve_dir`: links followed, what does not exist kept as written. */
function resolveDir(mainRoot, d) {
  const root = isAbsolute(d) ? parse(d).root : "";
  let out = root || mainRoot;
  for (const part of d.slice(root.length).split(sep === "\\" ? /[\\/]/ : "/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out = dirname(out);
      continue;
    }
    out = join(out, part);
    try {
      lstatSync(out);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw new Error(`cannot resolve ${out}: ${e.message}`);
    }
    try {
      out = realpathSync.native(out);
    } catch (e) {
      throw new Error(`cannot resolve ${out}: ${e.message}`);
    }
  }
  return out;
}

const statOf = (p) => {
  try {
    return statSync(p);
  } catch {
    return null;
  }
};
const isInside = (dir, root) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);

/** Mirror of `settings::in_git_folder`. */
function inGitFolder(dir) {
  if (dir.split(sep).some(isGitFolderName)) return true;
  for (let a = dir; ; a = dirname(a)) {
    if (statOf(join(a, "HEAD"))?.isFile() && statOf(join(a, "objects"))?.isDirectory() && statOf(join(a, "refs"))?.isDirectory()) {
      return true;
    }
    if (a === dirname(a)) return false;
  }
}

/** Mirror of `settings::is_usual_place`. */
const isUsualPlace = (mainRoot, dir) =>
  isInside(dir, mainRoot) ||
  (dir !== dirname(dir) && dirname(dir) === dirname(mainRoot) && !basename(dir).startsWith("."));

/** Mirror of `settings::checked_dir`. */
function devCheckedDir(mainRoot, settings, filled, confirmed) {
  if (!settings.dir && !filled) return devWorktreesDir(mainRoot, settings);
  // The setting may be gone since the path was filled in from it.
  const dir = resolveDir(mainRoot, settings.dir ?? devWorktreesDir(mainRoot, settings));
  const path = filled ? resolveDir(mainRoot, filled) : dir;
  // One question for the whole folder, unless a link below it leads out.
  const place = isInside(path, dir) ? dir : dirname(path);
  // The default folder is not the repository's choice. It may already be in a
  // git folder when the repository itself is; the registry says whether it can
  // be used.
  const isDefault = !settings.dir && place === dir;
  if (inGitFolder(path) && !(isDefault && inGitFolder(dir))) {
    throw new Error(`The worktree folder set by this repository is in a git folder: ${place}`);
  }
  if (!isDefault && !isUsualPlace(mainRoot, place) && confirmed !== place) throw new Error(`${UNCONFIRMED_DIR}${place}`);
  return path;
}

/** Mirror of `create::requested_place`: `{ path }`, or `{ dir }` for the default names. */
export function devRequestedPlace(main, settings, { path = null, pathFromSettings = false, confirmedDir = null }) {
  if (nonBlank(path) === null) return { dir: devCheckedDir(main, settings, null, confirmedDir) };
  const given = usablePath(path);
  return { path: pathFromSettings === true ? devCheckedDir(main, settings, given, confirmedDir) : given };
}

/** Mirror of `settings::shown_dir`. */
export function devShownDir(mainRoot, settings) {
  try {
    if (settings.dir) return resolveDir(mainRoot, settings.dir);
  } catch {
    /* as written */
  }
  return devWorktreesDir(mainRoot, settings);
}

// ── Base ────────────────────────────────────────────────────────────────────

const commitOf = (root, rev) => gitOk(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);

function localHead(root, reason, detail = null) {
  const commit = commitOf(root, "HEAD");
  if (!commit) throw new Error("This repository has no commit yet.");
  const branch = gitOk(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  // A clone's branch has the name of the remote's HEAD.
  return { base_ref: branch && devIsBranchName(branch) ? branch : "HEAD", commit, fetched_at: null, fallback_reason: reason, fallback_detail: detail };
}

export function devResolveBase(mainRoot, { fetchTimeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const remotes = (gitOk(mainRoot, ["remote"]) ?? "").split("\n").filter(Boolean);
  const cur = gitOk(mainRoot, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const configured = cur ? gitOk(mainRoot, ["config", "--get", `branch.${cur}.remote`]) : null;
  const remote = configured && remotes.includes(configured) ? configured : remotes.includes("origin") ? "origin" : null;
  if (!remote) return localHead(mainRoot, "no-remote");
  let branch = null;
  const head = gitOk(mainRoot, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`]);
  const prefix = `refs/remotes/${remote}/`;
  // The remote chose this name.
  if (head?.startsWith(prefix) && devIsBranchName(head.slice(prefix.length))) branch = head.slice(prefix.length);
  if (!branch) {
    branch = ["main", "master"].find(
      (b) => gitOk(mainRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${b}`]) !== null,
    ) ?? null;
  }
  if (!branch) return localHead(mainRoot, "no-default-branch");
  const tracking = `${remote}/${branch}`;
  const r = spawnSync("git", ["fetch", "--quiet", "--no-tags", remote, `refs/heads/${branch}`], {
    cwd: mainRoot,
    encoding: "utf-8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "ignore", "pipe"],
    timeout: fetchTimeoutMs,
  });
  const commit = commitOf(mainRoot, `refs/remotes/${tracking}`);
  if (r.status === 0) {
    if (!commit) return localHead(mainRoot, "no-default-branch");
    return { base_ref: tracking, commit, fetched_at: nowSecs(), fallback_reason: null, fallback_detail: null };
  }
  const detail = r.error?.code === "ETIMEDOUT"
    ? `git fetch timed out after ${Math.round(fetchTimeoutMs / 1000)} s`
    : (r.stderr ?? "").trim();
  if (commit) return { base_ref: tracking, commit, fetched_at: null, fallback_reason: "fetch-failed", fallback_detail: detail };
  return localHead(mainRoot, "fetch-failed", detail);
}

export function devResolveExplicitBase(root, base) {
  const b = String(base ?? "").trim();
  if (!b || b.startsWith("-")) throw new Error(`Not a valid base: ${b}`);
  const commit = commitOf(root, b);
  if (!commit) throw new Error(`Not a valid base: ${b}`);
  return { base_ref: b, commit, fetched_at: null, fallback_reason: null, fallback_detail: null };
}

// ── Include ─────────────────────────────────────────────────────────────────

const escapes = (rel) => isAbsolute(rel) || rel.split(/[\\/]/).includes("..");

const isThere = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Mirror of `include::leads_inside`. */
function leadsInside(worktree, dir) {
  let nearest = dir;
  while (!isThere(nearest) && nearest !== dirname(nearest)) nearest = dirname(nearest);
  try {
    return isInside(realpathSync.native(nearest), realpathSync.native(worktree));
  } catch {
    return false; // a link that leads nowhere
  }
}

/** Links are recreated, never followed; one that cannot be is skipped. */
function copyTree(src, dst, skipped) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    try {
      symlinkSync(readlinkSync(src), dst);
    } catch {
      skipped.push(src);
    }
  } else if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) copyTree(join(src, name), join(dst, name), skipped);
  } else {
    copyFileSync(src, dst);
  }
}

export function devApplyInclude(mainRoot, worktree, entries) {
  const warnings = [];
  const warn = (path, reason, detail = null) => warnings.push({ path, reason, detail });
  const main = real(mainRoot);
  for (const entry of entries) {
    if (escapes(entry.path)) {
      warn(entry.path, "outside");
      continue;
    }
    const rels = /[*?[]/.test(entry.path)
      ? (gitOk(main, ["ls-files", "-z", "--others", "--ignored", `--exclude=${entry.path}`]) ?? "")
          .split("\0")
          .filter(Boolean)
      : [entry.path.replace(/\/+$/, "")];
    for (const rel of rels) {
      if (escapes(rel)) {
        warn(rel, "outside");
        continue;
      }
      const src = join(main, rel);
      try {
        lstatSync(src);
      } catch {
        continue; // missing: silent
      }
      let target;
      try {
        target = realpathSync.native(src);
      } catch {
        warn(rel, "outside");
        continue;
      }
      if (target !== main && !target.startsWith(main + sep)) {
        warn(rel, "outside");
        continue;
      }
      const isDir = lstatSync(target).isDirectory();
      const ignored = spawnSync("git", ["check-ignore", "-q", "--", rel], { cwd: main }).status === 0
        || (isDir && spawnSync("git", ["check-ignore", "-q", "--", `${rel}/`], { cwd: main }).status === 0);
      if (!ignored) {
        const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], { cwd: main }).status === 0;
        warn(rel, tracked ? "tracked" : "not-ignored");
        continue;
      }
      const dst = join(worktree, rel);
      if (isThere(dst)) {
        warn(rel, "exists");
        continue;
      }
      // Before any folder is created, and again once they are.
      if (!leadsInside(worktree, dirname(dst))) {
        warn(rel, "outside");
        continue;
      }
      const skipped = [];
      try {
        mkdirSync(dirname(dst), { recursive: true });
        if (!leadsInside(worktree, dirname(dst))) {
          warn(rel, "outside");
          continue;
        }
        if (entry.mode === "symlink") {
          try {
            symlinkSync(target, dst, isDir ? "dir" : "file");
          } catch (e) {
            warn(rel, "symlink-fallback", String(e.message ?? e));
            copyTree(src, dst, skipped);
          }
        } else {
          copyTree(src, dst, skipped);
        }
      } catch (e) {
        warn(rel, "error", String(e.message ?? e));
      }
      for (const link of skipped) warn(link.startsWith(main + sep) ? link.slice(main.length + 1) : link, "link-skipped");
    }
  }
  return warnings;
}

// ── Record ──────────────────────────────────────────────────────────────────

export function devCommonDir(cwd) {
  return git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

const recordFile = (common) => join(common, "gitwand", "worktrees.json");

export function devLoadRecords(common) {
  try {
    const v = JSON.parse(readFileSync(recordFile(common), "utf-8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveRecords(common, records) {
  const file = recordFile(common);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(records, null, 2));
  renameSync(tmp, file);
}

export function devUpsertRecord(common, rec) {
  const path = real(rec.path);
  const all = devLoadRecords(common).filter((r) => real(r.path) !== path);
  all.push({ ...rec, path });
  saveRecords(common, all);
}

export function devFindRecord(common, path) {
  const key = real(path);
  return devLoadRecords(common).find((r) => real(r.path) === key) ?? null;
}

// ── Create ──────────────────────────────────────────────────────────────────

const branchExists = (root, b) => gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`]) !== null;

function usablePath(p) {
  const path = String(p).trim();
  if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw new Error(`The worktree path must be absolute, without \`..\`: ${p}`);
  }
  if (existsSync(path)) {
    let empty = false;
    try {
      empty = lstatSync(path).isDirectory() && readdirSync(path).length === 0;
    } catch {
      /* not readable */
    }
    if (!empty) throw new Error(`${path} already exists.`);
  }
  return path;
}

/** Mirror of `create::split_remote`: `<remote>/<rest>`, the longest remote name first. */
function splitRemote(root, ref) {
  const names = (gitOk(root, ["remote"]) ?? "").split("\n").map((n) => n.trim()).filter(Boolean);
  names.sort((a, b) => b.length - a.length);
  for (const n of names) {
    if (ref.startsWith(`${n}/`) && ref.length > n.length + 1) return { remote: n, branch: ref.slice(n.length + 1) };
  }
  return null;
}

/**
 * Mirror of `create::resolve_work_target`: a local branch as it is;
 * `<remote>/<branch>` fetched, then used through the local branch of that
 * name, else a new one tracking it.
 */
function resolveWorkTarget(root, ref) {
  ref = String(ref ?? "").trim();
  if (!ref || ref.startsWith("-")) throw new Error(`Not a valid branch: ${ref}`);
  if (branchExists(root, ref)) return { branch: ref, track: null };
  const split = splitRemote(root, ref);
  if (!split) throw new Error(`Branch ${ref} was not found.`);
  const { remote, branch } = split;
  if (branch.startsWith("-") || gitOk(root, ["check-ref-format", "--branch", branch]) === null) {
    throw new Error(`Not a valid branch name: ${branch}`);
  }
  if (branchExists(root, branch)) return { branch, track: null };
  const fetched = spawnSync("git", ["fetch", remote, `refs/heads/${branch}`], { cwd: root, encoding: "utf-8" });
  const known = gitOk(root, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]) !== null;
  if (!known) {
    const e = fetched.status === 0 ? "" : (fetched.stderr ?? "").trim();
    throw new Error(e ? `Branch ${ref} was not found: ${e}` : `Branch ${ref} was not found.`);
  }
  return { branch, track: `${remote}/${branch}` };
}

/** Mirror of `create::refuse_if_open`: a branch checked out in a worktree is refused, naming its task. */
export function devRefuseIfOpen(main, branch) {
  const blocks = git(main, ["worktree", "list", "--porcelain"]).split("\n\n");
  const wanted = `branch refs/heads/${branch}`;
  const at = blocks.findIndex((b) => b.split("\n").includes(wanted));
  if (at < 0) return;
  if (at === 0) throw new Error(`${branch} is already checked out in the main checkout`);
  const path = blocks[at].split("\n").find((l) => l.startsWith("worktree "))?.slice("worktree ".length) ?? "";
  let name = null;
  try {
    const key = real(path);
    name = devTasksLoad(devCommonDir(main)).find((e) => real(e.path) === key)?.name ?? null;
  } catch { /* the registry is optional here, as in Rust */ }
  throw new Error(`${branch} is already open in the task ${name ?? basename(path) ?? path}`);
}

/**
 * Mirror of `github_api::prepare_pr_branch`: fetch `pull/<n>/head` from
 * `fetchTarget` into the local `pr-<n>` (created, or moved forward, never
 * rewritten; refused when diverged), and return its name. No checkout.
 */
export function devPreparePrBranch(cwd, fetchTarget, number) {
  const run = (args) => spawnSync("git", args, { cwd, encoding: "utf-8" });
  const fail = (what, r) => new Error(`${what} failed: ${(r.stderr ?? "").trim()}`);
  const pull = `pull/${number}/head`;
  const fetch = run(["fetch", fetchTarget, pull]);
  if (fetch.status !== 0) throw fail(`git fetch ${pull}`, fetch);
  const local = `pr-${number}`;
  const localRef = `refs/heads/${local}`;
  const headKey = `branch.${local}.gitwandPrHead`;
  const pinned = run(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  if (pinned.status !== 0) throw fail("git rev-parse FETCH_HEAD", pinned);
  const fetched = pinned.stdout.trim();
  const record = () => {
    run(["config", headKey, fetched]);
    return local;
  };
  if (run(["show-ref", "--verify", "--quiet", localRef]).status === 0) {
    const ancestor = (a, b) => run(["merge-base", "--is-ancestor", a, b]).status === 0;
    const ff = ancestor(localRef, fetched);
    const recorded = run(["config", "--get", headKey]).stdout.trim();
    const unchanged = recorded === "" || recorded === fetched || ancestor(recorded, fetched);
    if (!ff && unchanged && ancestor(fetched, localRef)) return record();
    if (!ff) {
      throw new Error(
        `the local branch ${local} and PR #${number} have diverged (the PR was force-pushed or rewound, or ${local} was made from another PR #${number}); ` +
          `${local} was left as it is: check it out to keep its commits, or rename it, then check the PR out again`,
      );
    }
    const onIt = run(["symbolic-ref", "-q", "HEAD"]).stdout.trim() === localRef;
    if (onIt) {
      const merge = run(["merge", "--ff-only", "-q", fetched]);
      if (merge.status !== 0) throw fail("git merge --ff-only", merge);
      return record();
    }
    const mv = run(["branch", "-f", local, fetched]);
    if (mv.status !== 0) throw fail(`git branch -f ${local}`, mv);
    return record();
  }
  const create = run(["branch", local, fetched]);
  if (create.status !== 0) throw fail(`git branch ${local}`, create);
  return record();
}

/** Mirror of `create_worktree` for `req.source`, below. */
function sourcePlan(main, source) {
  if (!source) return null;
  const kind = source.kind;
  const mode = source.mode ?? null;
  if (kind === "branch" && mode === "new") return { works: false };
  if ((kind === "branch" && mode === "work") || kind === "pr") return { works: true };
  throw new Error("Unknown task source.");
}

/**
 * Mirror of `create::create_worktree_in`. `req.kind` is `"task"` or `"manual"`;
 * `req.confirmedDir` and `req.pathFromSettings` are its `DirConsent`.
 */
export function devCreateWorktree(cwd, req, { fetchTimeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (req.kind !== "task" && req.kind !== "manual") throw new Error(`Unknown worktree kind: ${req.kind}`);
  const main = mainWorktreeRoot(cwd);
  const slug = devSlugify(req.name);
  if (!slug) throw new Error("The name needs at least one letter or digit.");
  const settings = devReadSettings(main);
  // Before anything is fetched: the user may have to be asked.
  const { path: givenPath, dir } = devRequestedPlace(main, settings, req);
  let givenBranch = nonBlank(req.branch)?.trim() ?? null;
  let explicitBase = nonBlank(req.base)?.trim() ?? null;
  // Where the task starts from, when it is not the default base (`req.source`:
  // `{ kind: "branch", ref, mode: "new" | "work" }`, or a PR already resolved
  // to `{ kind: "pr", ref, number, fork }`).
  const source = req.source ?? null;
  let track = null;
  const plan = sourcePlan(main, source);
  if (plan) {
    if (plan.works) {
      const target = resolveWorkTarget(main, source.ref);
      devRefuseIfOpen(main, target.branch);
      givenBranch = target.branch;
      explicitBase = target.track;
      track = target.track;
    } else {
      explicitBase = String(source.ref).trim();
    }
  }
  const defaultBranch = givenBranch === null;
  let branch = givenBranch ?? `task/${slug}`;
  if (branch.startsWith("-") || gitOk(main, ["check-ref-format", "--branch", branch]) === null) {
    throw new Error(`Not a valid branch name: ${branch}`);
  }
  const checkout = !defaultBranch && branchExists(main, branch);
  if (checkout && explicitBase) throw new Error(`Branch ${branch} already exists.`);
  const base = checkout
    ? { base_ref: branch, commit: git(main, ["rev-parse", "--verify", `refs/heads/${branch}`]), fetched_at: null, fallback_reason: null, fallback_detail: null }
    : explicitBase
      ? devResolveExplicitBase(main, explicitBase)
      : devResolveBase(main, { fetchTimeoutMs });

  let path = givenPath ?? join(dir, slug);
  for (let n = 2; (dir && existsSync(path)) || (defaultBranch && branchExists(main, branch)); n++) {
    // Room for the suffix within the 63-char cap: `{name}` must stay unique.
    const suffix = `-${n}`;
    const name = `${slug.slice(0, 63 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (dir) path = join(dir, name);
    if (defaultBranch) branch = `task/${name}`;
  }
  path = newFolder(path, { worktree: true });
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (checkout) git(main, ["worktree", "add", path, "--", branch]);
    else if (track) git(main, ["worktree", "add", "--track", "-b", branch, path, "--", track]);
    else git(main, ["worktree", "add", "-b", branch, path, "--", base.commit]);
  } catch (e) {
    throw new Error(`git worktree add failed: ${(e.stderr ?? e.message).toString().trim()}`);
  }
  path = real(path);
  const createdAt = nowSecs();
  const common = devCommonDir(main);
  try {
    devUpsertRecord(common, {
      path,
      branch,
      base_ref: base.base_ref,
      base_commit: base.commit,
      created_at: createdAt,
      kind: req.kind,
      source_branch: gitOk(main, ["symbolic-ref", "--short", "-q", "HEAD"]) || null,
      ...(source
        ? {
            source: {
              kind: source.kind,
              ref: source.ref,
              ...(source.mode ? { mode: source.mode } : {}),
              ...(source.number != null ? { number: source.number } : {}),
              fork: source.fork === true,
            },
          }
        : {}),
    });
    if (req.kind === "task" && !checkout && !track) {
      git(main, ["config", `branch.${branch}.gitwandBase`, base.commit]);
      git(main, ["config", `branch.${branch}.gitwandSource`, base.base_ref]);
    }
  } catch (e) {
    if (gitOk(main, ["worktree", "remove", "--force", path]) === null) {
      try { devForgetWorktree(main, path); } catch { /* best effort */ }
    }
    if (!checkout) try { git(main, ["branch", "-D", branch]); } catch { /* best effort */ }
    throw e;
  }
  // The registry is the workspace's view of the worktree; a failure there
  // (a newer or damaged file) must not undo a worktree that exists.
  const warnings = devApplyInclude(main, path, settings.include);
  try {
    devTasksUpsertCreated(common, path, String(req.name).trim());
  } catch (e) {
    warnings.push({ path: "tasks.json", reason: "registry", detail: `task registry not updated: ${e.message}` });
  }
  return {
    path,
    branch,
    name: devSlugify(basename(path)) ?? slug,
    kind: req.kind,
    base,
    warnings,
    created_at: createdAt,
  };
}

// ── Hooks ───────────────────────────────────────────────────────────────────

export function devShellQuote(s) {
  return process.platform === "win32" ? `"${s.replaceAll('"', '""')}"` : `'${s.replaceAll("'", "'\\''")}'`;
}

/** `%NAME%` → value when known; anything else stays as written (cmd's rule). */
export function devExpandPercentVars(command, lookup) {
  return command.replace(/%([^%]+)%/g, (whole, name) => lookup(name) ?? whole);
}

export function devExpandHook(command, v) {
  if (process.platform === "win32") {
    // cmd never rescans %GITWAND_HOOK_COMMAND%: expand the hook's own %VAR%s
    // here (as Rust's `expand`), before the placeholder values go in.
    const hookEnv = devHookEnv(v);
    command = devExpandPercentVars(command, (name) => hookEnv[name.toUpperCase()] ?? process.env[name] ?? null);
  }
  return command.replace(/\{([^{}]*)\}/g, (whole, key) => {
    if (key === "name") return v.name;
    if (key === "path") return devShellQuote(v.path);
    if (key === "branch") return devShellQuote(v.branch);
    if (key === "base") return devShellQuote(v.base);
    return whole;
  });
}

export function devHookEnv(v) {
  return {
    GITWAND_WORKTREE_NAME: v.name,
    GITWAND_WORKTREE_PATH: v.path,
    GITWAND_WORKTREE_BRANCH: v.branch,
    GITWAND_WORKTREE_BASE: v.base,
    GITWAND_REPO_ROOT: v.repoRoot,
  };
}

/**
 * `$SHELL [-l] -c <command>` on Unix. On Windows the command travels in
 * `GITWAND_HOOK_COMMAND` and cmd gets `/D /C %GITWAND_HOOK_COMMAND%`, as in
 * Rust's `cmd_invocation`: a quoted argument would reach cmd as `\"`.
 */
export function devShellInvocation(command, shell = process.env.SHELL || "/bin/sh") {
  if (process.platform === "win32") {
    return { program: "cmd", args: ["/D", "/C", "%GITWAND_HOOK_COMMAND%"], env: { GITWAND_HOOK_COMMAND: command } };
  }
  const name = basename(shell).replace(/\.exe$/, "").toLowerCase();
  const login = ["bash", "zsh", "sh", "dash", "ksh", "fish", "tcsh", "csh"].includes(name);
  return { program: shell, args: [...(login ? ["-l"] : []), "-c", command], env: {} };
}

/** Values for a linked worktree of the repo at `cwd`, as `hooks::vars_for`. */
export function devHookVars(cwd, path) {
  const refuse = () => new Error(`Not a linked worktree of this repository: ${path}`);
  let wt;
  try {
    wt = realpathSync.native(path);
  } catch {
    throw refuse();
  }
  const blocks = git(cwd, ["worktree", "list", "--porcelain"]).split("\n\n").slice(1);
  const linked = blocks
    .map((b) => b.split("\n").find((l) => l.startsWith("worktree "))?.slice("worktree ".length))
    .filter(Boolean)
    .some((p) => real(p) === wt);
  if (!linked) throw refuse();
  checkStillLinked(cwd, wt);
  const main = mainWorktreeRoot(cwd);
  const name = devSlugify(basename(wt));
  if (!name) throw new Error(`Cannot derive a worktree name from ${wt}`);
  return {
    name,
    path: wt,
    branch: gitOk(wt, ["symbolic-ref", "--short", "-q", "HEAD"]) ?? "",
    base: devFindRecord(devCommonDir(main), wt)?.base_ref ?? "",
    repoRoot: main,
  };
}

/** How long `teardown` may run, in seconds, from a config's text. Mirror of `teardown_limit`. */
export function devTeardownLimit(rcText) {
  let secs;
  try {
    secs = JSON.parse(rcText)?.worktree?.teardownTimeout;
  } catch {
    // No config: the default.
  }
  return typeof secs === "number" ? Math.trunc(Math.min(Math.max(secs, 5), 3600)) : 60;
}

/** What `/api/worktree-run-hook` spawns: `{ program, args, cwd, env, limit }` (`limit`: seconds, a teardown's only). */
export function devSetupSpawn(cwd, path, hook, hash, { storePath, shell } = {}) {
  if (hook !== "setup" && hook !== "teardown") throw new Error(`Unknown worktree hook: ${hook}`);
  const hooks = devAssertTrusted(cwd, hash, storePath);
  if (!hooks[hook]) throw new Error(`This repository defines no ${hook} hook.`);
  const vars = devHookVars(cwd, path);
  const { program, args, env } = devShellInvocation(devExpandHook(hooks[hook], vars), shell);
  const limit = hook === "teardown" ? devTeardownLimit(readRcText(mainWorktreeRoot(cwd))) : null;
  return { program, args, cwd: vars.path, env: { ...devHookEnv(vars), ...env }, limit };
}

/** Mirror of `hooks::url_for`: first non-empty line, or null without `url`. */
export function devWorktreeUrl(cwd, path, hash, { storePath, shell, timeoutMs = URL_TIMEOUT_MS, baseEnv = process.env } = {}) {
  const hooks = devAssertTrusted(cwd, hash, storePath);
  if (!hooks.url) return null;
  const vars = devHookVars(cwd, path);
  const { program, args, env } = devShellInvocation(devExpandHook(hooks.url, vars), shell);
  const r = spawnSync(program, args, {
    cwd: vars.path,
    encoding: "utf-8",
    env: { ...baseEnv, ...devHookEnv(vars), ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (r.error?.code === "ETIMEDOUT") throw new Error(`The url hook timed out after ${Math.round(timeoutMs / 1000)} s.`);
  if (r.status !== 0) {
    const tail = (r.stderr ?? "").trim().split("\n").slice(-5).join("\n");
    throw new Error(`The url hook failed (exit status: ${r.status}): ${tail}`);
  }
  return (r.stdout ?? "").split("\n").map((l) => l.trim()).find((l) => l) ?? null;
}

// ── Removal (mirror of `worktree::guard` / `worktree::remove`) ───────────────

/** Mirror of `guard::OTHER_TOOL_DIRS`. */
export const OTHER_TOOL_DIRS = [[".claude", "worktrees"], ["conductor", "workspaces"], [".superset", "worktrees"]];
export const KEEP_FILE = ".worktree-keep";

/**
 * Mirror of `guard::linked`: every linked worktree (never the main one) from
 * one `git worktree list --porcelain`, paths as git spells them.
 */
export function devListLinked(repo) {
  const text = git(repo, ["worktree", "list", "--porcelain"]);
  const all = [];
  for (const block of text.split("\n\n").slice(1)) {
    let path = null;
    let branch = null;
    let locked = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line.startsWith("branch ")) {
        const b = line.slice("branch ".length);
        branch = b.startsWith("refs/heads/") ? b.slice("refs/heads/".length) : b;
      } else if (line === "locked") locked = "";
      else if (line.startsWith("locked ")) locked = line.slice("locked ".length);
    }
    if (path !== null) all.push({ path, branch, locked });
  }
  return all;
}

/** Mirror of `guard::listed`: the linked worktree's porcelain entry, or throws. */
export function devListedWorktree(repo, worktree) {
  const refuse = () => new Error(`Not a linked worktree of this repository: ${worktree}`);
  const exists = existsSync(worktree);
  const wanted = exists ? real(worktree) : worktree;
  for (const l of devListLinked(repo)) {
    const path = exists ? real(l.path) : l.path;
    if (path !== wanted) continue;
    if (exists) checkStillLinked(repo, wanted);
    return { path: wanted, branch: l.branch, locked: l.locked };
  }
  throw refuse();
}

function inOtherToolDir(path) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return OTHER_TOOL_DIRS.some((dir) =>
    parts.some((_, i) => dir.every((d, j) => parts[i + j] === d)),
  );
}

function legacyOwned(repo, path, branch) {
  if (basename(path).startsWith("gitwand-scratch-")) return true;
  return branch !== null && gitOk(repo, ["config", "--get", `branch.${branch}.gitwandBase`]) !== null;
}

/** Mirror of `guard::guard`. */
export function devWorktreeGuard(repo, worktree) {
  const entry = devListedWorktree(repo, worktree);
  // A lock a crashed GitWand left (its pid is dead) is lifted before the
  // verdict: a stale GitWand lock never outlives a launch.
  if (devLiftIfStale(repo, entry)) entry.locked = null;
  const recorded = devFindRecord(devCommonDir(repo), entry.path) !== null;
  const owned = recorded || legacyOwned(repo, entry.path, entry.branch);
  const reasons = [];
  if (entry.locked !== null) reasons.push("locked");
  // Ignored on a recorded worktree, like guard.rs: the file comes from setup.
  if (!recorded && existsSync(join(entry.path, KEEP_FILE))) reasons.push("keep-file");
  if (!recorded && inOtherToolDir(entry.path)) reasons.push("other-tool");
  // Hooks run for a recorded worktree only.
  const main = recorded ? mainWorktreeRoot(repo) : null;
  const teardownRequired = recorded && !!devHooksFromRcText(readRcText(main)).teardown;
  return {
    untouchable: reasons.length > 0,
    reasons,
    owned,
    recorded,
    teardown_required: teardownRequired,
    refused_config: recorded ? refusedRc(main) : null,
    branch: entry.branch,
    lock_reason: entry.locked ? entry.locked : null,
  };
}

/** Mirror of `guard::guard_with_ignored`: `devWorktreeGuard` plus what the removal would delete. */
export function devWorktreeGuardWithIgnored(repo, worktree) {
  return { ...devWorktreeGuard(repo, worktree), ignored: ignoredFiles(worktree) };
}

/** Mirror of `guard::ignored_files`: null when git fails (unknown, not "nothing"). */
function ignoredFiles(worktree) {
  const r = spawnSync(
    "git",
    [
      "--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--ignore-submodules=all",
      "--untracked-files=normal", "--ignored=traditional",
    ],
    { cwd: worktree, encoding: "utf-8", maxBuffer: Infinity },
  );
  if (r.status !== 0) return null;
  const paths = r.stdout.split("\0").filter((e) => e.startsWith("!! ")).map((e) => e.slice(3));
  const isDir = (p) => p.endsWith("/");
  const sorted = [...paths.filter((p) => !isDir(p)), ...paths.filter(isDir)];
  return { count: sorted.length, sample: sorted.slice(0, 5) };
}

function refuseUntouchable(report, path) {
  if (report.untouchable) {
    throw new Error(`untouchable: ${path} (${report.reasons.join(", ")}) — GitWand will not remove or modify it.`);
  }
}

/**
 * Mirror of `remove::prepare_removal`. `stop(path)` stops the worktree's
 * processes and resolves with the survivors (the dev-server passes
 * `devStopProcessesIn`, a best-effort mirror of the Rust sweep).
 */
export async function devRemovePrepare(repo, worktree, { createSnapshot, stop = async () => [] }) {
  refuseUntouchable(devWorktreeGuard(repo, worktree), worktree);
  const entry = devListedWorktree(repo, worktree);
  const survivors = await stop(entry.path);
  if (survivors.length > 0) return { survivors, snapshot: null };
  const name = basename(entry.path);
  const rec = devFindRecord(devCommonDir(repo), entry.path);
  const base = rec ? { baseRef: rec.base_ref, baseCommit: rec.base_commit } : null;
  const snapshot = createSnapshot(entry.path, "removal", `Remove worktree ${name}`, {
    path: entry.path,
    branch: entry.branch,
    name,
  }, base);
  return { survivors: [], snapshot };
}

/** Mirror of `remove::remove_worktree`, minus the last process check. */
export function devRemoveWorktree(repo, worktree, opts = {}) {
  const report = devWorktreeGuard(repo, worktree);
  refuseUntouchable(report, worktree);
  const entry = devListedWorktree(repo, worktree);
  const path = entry.path;
  if (!report.owned && !opts.confirmNotOwned) {
    throw new Error(`not-owned: ${path} was not created by GitWand; confirm to remove it.`);
  }
  const teardownDone = !!opts.teardownSkipped || opts.teardownCode === 0 || !!opts.removeAnyway;
  if (report.teardown_required && !teardownDone) {
    throw new Error(
      typeof opts.teardownCode === "number"
        ? `teardown: it exited with code ${opts.teardownCode}; the worktree is kept.`
        : "teardown: it has not run; the worktree is kept.",
    );
  }
  const common = devCommonDir(repo);
  const rec = devFindRecord(common, path);
  const main = mainWorktreeRoot(repo);
  // Archived (removed, with the snapshot) before the worktree goes, so a sync
  // landing mid-removal keeps the task and its name; put back if the removal
  // fails. A registry failure never fails a removal. Mirror of remove.rs.
  let archived = null;
  let registryError = null;
  try {
    archived = devTasksArchiveRemoved(common, path, typeof opts.snapshotId === "string" ? opts.snapshotId : null, true);
  } catch (e) {
    registryError = e;
  }
  if (existsSync(path)) {
    const id = opts.snapshotId;
    const force =
      typeof id === "string" &&
      /^[0-9a-f-]+$/i.test(id) &&
      gitOk(main, ["rev-parse", "--verify", "--quiet", `refs/gitwand/snapshots/${id}`]) !== null;
    const r = spawnSync("git", ["worktree", "remove", ...(force ? ["--force"] : []), path], { cwd: main, encoding: "utf-8" });
    if (r.status !== 0) {
      if (archived) try { devTasksUnarchive(common, archived); } catch { /* best effort */ }
      throw new Error(`git worktree remove failed: ${(r.stderr ?? "").trim()}`);
    }
  } else {
    // A teardown deleted the directory.
    try { devForgetWorktree(main, path); } catch { /* best effort */ }
  }
  const outcome = { branch_deleted: null, warnings: [] };
  if (entry.branch) {
    const target = rec?.source_branch ? `refs/heads/${rec.source_branch}` : "HEAD";
    const mergedTask =
      rec?.kind === "task" &&
      spawnSync("git", ["merge-base", "--is-ancestor", `refs/heads/${entry.branch}`, target], { cwd: main }).status === 0;
    if (opts.deleteBranch || mergedTask) {
      const r = spawnSync("git", ["branch", "-D", entry.branch], { cwd: main, encoding: "utf-8" });
      if (r.status === 0) outcome.branch_deleted = entry.branch;
      else outcome.warnings.push(`branch ${entry.branch} kept: ${(r.stderr ?? "").trim()}`);
    }
  }
  if (rec) {
    try {
      saveRecords(common, devLoadRecords(common).filter((r) => real(r.path) !== real(path)));
    } catch (e) {
      outcome.warnings.push(`record kept: ${e.message}`);
    }
  }
  if (registryError) outcome.warnings.push(`task registry not updated: ${registryError.message}`);
  return outcome;
}

/** Mirror of `worktree_unlock`. */
export function devUnlockWorktree(repo, worktree) {
  const entry = devListedWorktree(repo, worktree);
  git(repo, ["worktree", "unlock", entry.path]);
}

// ── Merge-back (mirror of `worktree::merge_back`) ────────────────────────────

const gitRaw = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity });

function changedPaths(dir) {
  const raw = gitRaw(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const out = new Set();
  const tokens = raw.split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.length < 4) continue;
    const code = t.slice(0, 2);
    out.add(t.slice(3));
    if ((code[0] === "R" || code[0] === "C") && i + 1 < tokens.length) out.add(tokens[++i]);
  }
  return out;
}

const localBranchExists = (dir, b) => !!b && gitOk(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`]) !== null;

/** Mirror of `scratch::operation_in_progress`. */
function opInProgress(dir) {
  const states = [
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase or `git am`"],
    ["MERGE_HEAD", "a merge"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"],
    ["BISECT_LOG", "a bisect (`git bisect reset` ends it)"],
  ];
  for (const [name, op] of states) {
    const p = git(dir, ["rev-parse", "--git-path", name]);
    if (existsSync(isAbsolute(p) ? p : join(dir, p))) return op;
  }
  return null;
}

const CONFLICT_CODES = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
const hasUnmerged = (dir) =>
  gitRaw(dir, ["status", "--porcelain"]).split("\n").some((l) => l.length >= 2 && CONFLICT_CODES.has(l.slice(0, 2)));

function devDefaultTarget(main, taskBranch, rec, mainBranch) {
  if (rec?.source_branch && localBranchExists(main, rec.source_branch)) return rec.source_branch;
  const src = gitOk(main, ["config", "--get", `branch.${taskBranch}.gitwandSource`]);
  if (src && localBranchExists(main, src)) return src;
  if (rec?.base_ref) {
    const base = rec.base_ref;
    const i = base.indexOf("/");
    const local = i >= 0 ? base.slice(i + 1) : base;
    for (const c of [base, local]) if (c !== taskBranch && localBranchExists(main, c)) return c;
  }
  return mainBranch ?? "";
}

const refusal = (code, message, paths = []) => ({ code, message, paths });

/** Mirror of `merge_back::check`. */
export function devMergeBackCheck(repo, worktree, target = null) {
  const report = devWorktreeGuard(repo, worktree);
  const entry = devListedWorktree(repo, worktree);
  const taskPath = entry.path;
  const main = mainWorktreeRoot(repo);
  const mainBranch = gitOk(main, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || null;
  const taskBranch = entry.branch ?? "";
  const rec = devFindRecord(devCommonDir(repo), taskPath);
  const defaultTarget = devDefaultTarget(main, taskBranch, rec, mainBranch);
  const t = typeof target === "string" && target.trim() ? target.trim() : defaultTarget;
  const mainChanges = changedPaths(main);
  const taskChanges = changedPaths(taskPath);
  const out = {
    task_branch: taskBranch,
    task_path: taskPath,
    name: basename(taskPath),
    target: t,
    default_target: defaultTarget,
    main_path: main,
    main_branch: mainBranch,
    main_clean: mainChanges.size === 0,
    task_commits: 0,
    task_dirty: taskChanges.size > 0,
    task_merged: false,
    main_staged: spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: main }).status !== 0,
    refusal: null,
  };
  if (report.untouchable) return { ...out, refusal: refusal("untouchable", `This worktree is protected (${report.reasons.join(", ")}).`) };
  if (!report.owned) return { ...out, refusal: refusal("not-owned", "GitWand did not create this worktree.") };
  if (!taskBranch) return { ...out, refusal: refusal("detached", "The task worktree is not on a branch.") };
  if (t === taskBranch || !localBranchExists(main, t)) {
    return { ...out, refusal: refusal("unknown-target", `${t} is not a local branch to merge into.`) };
  }
  out.task_merged =
    spawnSync("git", ["merge-base", "--is-ancestor", `refs/heads/${taskBranch}`, `refs/heads/${t}`], { cwd: main }).status === 0;
  out.task_commits = parseInt(git(main, ["rev-list", "--count", `refs/heads/${t}..refs/heads/${taskBranch}`]), 10) || 0;
  if (mainBranch !== t) {
    return { ...out, refusal: refusal("wrong-branch", `The main checkout is on ${mainBranch ?? "a detached HEAD"}, not ${t}.`) };
  }
  const op = opInProgress(main);
  if (op) return { ...out, refusal: refusal("main-in-progress", `The main checkout is in the middle of ${op}.`) };
  if (hasUnmerged(main)) return { ...out, refusal: refusal("main-in-progress", "The main checkout has unresolved conflicts.") };
  if (opInProgress(taskPath) || hasUnmerged(taskPath)) {
    return { ...out, refusal: refusal("task-in-progress", "The task worktree is in the middle of a git operation.") };
  }
  if (out.task_commits === 0 && !out.task_dirty) {
    return { ...out, refusal: refusal("nothing", `${taskBranch} has nothing that ${t} lacks.`) };
  }
  const base = git(main, ["merge-base", `refs/heads/${t}`, `refs/heads/${taskBranch}`]);
  const taskFiles = new Set([
    ...gitRaw(main, ["diff", "--no-renames", "--name-only", "-z", base, `refs/heads/${taskBranch}`]).split("\0").filter(Boolean),
    ...taskChanges,
  ]);
  const ignored = gitRaw(main, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]).split("\0").filter(Boolean);
  const overlapSet = new Set([...mainChanges].filter((p) => taskFiles.has(p)));
  for (const f of taskFiles) {
    if (ignored.some((i) => i === f || (i.endsWith("/") && f.startsWith(i)))) overlapSet.add(f);
  }
  const overlap = [...overlapSet].sort();
  if (overlap.length > 0) {
    out.refusal = refusal("overlap", "The main checkout has changes to files the task also changes.", overlap);
  }
  return out;
}

function refuseCheck(c) {
  if (c.refusal) throw new Error(`${c.refusal.code}: ${c.refusal.message}`);
}

/** Mirror of `merge_back::prepare`. */
export async function devMergeBackPrepare(repo, worktree, target, { createSnapshot, identity, stop = async () => [] }) {
  const as = identityArgs(identity);
  const c = devMergeBackCheck(repo, worktree, target);
  refuseCheck(c);
  const survivors = await stop(c.task_path);
  if (survivors.length > 0) {
    return { check: c, survivors, task_snapshot: null, main_snapshot: null, committed_wip: false };
  }
  git(c.task_path, ["add", "-A"]);
  const committedWip = changedPaths(c.task_path).size > 0;
  if (committedWip) {
    git(c.task_path, [
      ...as, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
      "commit", "--no-verify", "-q", "-m", `wip(${c.name}): uncommitted work at merge-back`,
    ]);
  }
  const rec = devFindRecord(devCommonDir(repo), c.task_path);
  const base = rec ? { baseRef: rec.base_ref, baseCommit: rec.base_commit } : null;
  const taskSnapshot = createSnapshot(c.task_path, "merge-back-task", `Merge back ${c.name} (task)`, {
    path: c.task_path,
    branch: c.task_branch,
    name: c.name,
  }, base);
  const mainSnapshot = createSnapshot(c.main_path, "merge-back", `Merge back ${c.name} into ${c.target}`);
  return {
    check: devMergeBackCheck(repo, worktree, target),
    survivors: [],
    task_snapshot: taskSnapshot,
    main_snapshot: mainSnapshot,
    committed_wip: committedWip,
  };
}

function mainOn(repo, target) {
  const main = mainWorktreeRoot(repo);
  if ((gitOk(main, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? "") !== target) {
    throw new Error(`wrong-branch: the main checkout is no longer on ${target}.`);
  }
  return main;
}

/** Mirror of `merge_back::squash`. */
export function devMergeBackSquash(repo, worktree, target) {
  const entry = devListedWorktree(repo, worktree);
  if (!entry.branch) throw new Error("detached: the task worktree is not on a branch.");
  const main = mainOn(repo, target);
  const r = spawnSync("git", ["merge", "--squash", "--no-autostash", "--no-verify-signatures", `refs/heads/${entry.branch}`], { cwd: main, encoding: "utf-8" });
  if (r.status === 0) return { conflicts: false };
  if (hasUnmerged(main)) return { conflicts: true };
  throw new Error(`git refused the squash: ${(r.stderr ?? "").trim()}`);
}

/** Mirror of `merge_back::fast_forward`. */
export function devMergeBackFastForward(repo, worktree, target) {
  const entry = devListedWorktree(repo, worktree);
  if (!entry.branch) throw new Error("detached: the task worktree is not on a branch (is its rebase still running?).");
  if (opInProgress(entry.path)) throw new Error("task-in-progress: finish the rebase in the task worktree first.");
  const main = mainOn(repo, target);
  const r = spawnSync("git", ["merge", "--ff-only", "--no-autostash", `refs/heads/${entry.branch}`], { cwd: main, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git refused to fast-forward ${target}: ${(r.stderr ?? "").trim()}`);
  return { conflicts: false };
}

// ── Restore as worktree (mirror of `worktree::restore`) ──────────────────────

export const RESTORABLE_KINDS = ["removal", "merge-back-task"];

/**
 * Mirror of `restore::restore_as_worktree`. The dev-server hands in its own
 * snapshot primitives (`listSnapshots`, `applySnapshotState`).
 */
export function devRestoreAsWorktree(repo, id, name, { listSnapshots, applySnapshotState }, confirmedDir = null) {
  const main = mainWorktreeRoot(repo);
  const snap = listSnapshots(main).find((s) => s.id === id);
  if (!snap) throw new Error(`Snapshot ${id} not found.`);
  if (!snap.worktree || !RESTORABLE_KINDS.includes(snap.kind)) {
    throw new Error("This snapshot was not taken from a worktree GitWand removed.");
  }
  const given = typeof name === "string" && name.trim() ? name.trim() : null;
  const wanted = given ?? snap.worktree.name;
  const slug = devSlugify(wanted);
  if (!slug) throw new Error("The name needs at least one letter or digit.");
  const common = devCommonDir(main);
  // The archived entries holding this snapshot: creation may replace one, a
  // failed restore gives them back; their name is the task's when none is
  // given (an unnamed task stays unnamed). Mirror of restore.rs.
  let holders = [];
  try {
    holders = devTasksLoad(common).filter((e) => e.snapshotId === id);
  } catch {
    /* unreadable registry: nothing to give back */
  }
  const taskName = given ?? holders.find((e) => e.name !== null)?.name ?? null;
  let branch = `restore/${slug}`;
  for (let n = 2; branchExists(main, branch); n++) branch = `restore/${slug}-${n}`;
  const created = devCreateWorktree(main, { name: `${slug}-restored`, base: snap.headSha, branch, kind: "task", confirmedDir });
  // Mirror of the base fallback in `restore::restore_as_worktree`.
  let baseRef;
  let baseCommit;
  if (snap.worktreeBase) {
    ({ baseRef, baseCommit } = snap.worktreeBase);
  } else {
    const on = gitOk(main, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? "";
    baseCommit = gitOk(main, ["merge-base", "HEAD", snap.headSha]) ?? snap.headSha;
    baseRef = on || baseCommit;
  }
  try {
    applySnapshotState(created.path, snap);
    const rec = devFindRecord(common, created.path);
    if (rec) devUpsertRecord(common, { ...rec, base_ref: baseRef, base_commit: baseCommit });
    git(main, ["config", `branch.${branch}.gitwandBase`, baseCommit]);
    git(main, ["config", `branch.${branch}.gitwandSource`, baseRef]);
  } catch (e) {
    if (gitOk(main, ["worktree", "remove", "--force", created.path]) === null) {
      try { devForgetWorktree(main, created.path); } catch { /* best effort */ }
    }
    gitOk(main, ["branch", "-D", branch]);
    saveRecords(common, devLoadRecords(common).filter((r) => real(r.path) !== real(created.path)));
    // The entry `devCreateWorktree` added goes; the archived ones that held the
    // snapshot are back, so the user can retry.
    try { devTasksForgetActiveAt(common, created.path); } catch { /* best effort */ }
    try { devTasksPutBack(common, holders); } catch { /* best effort */ }
    throw new Error(`The snapshot could not be restored: ${e.message}`);
  }
  // The task comes back under the name it had (none if it had none); the
  // archived entry that held this snapshot is replaced by the new one.
  try {
    devTasksUpsertCreated(common, created.path, taskName);
    devTasksForgetSnapshot(common, id);
  } catch (e) {
    created.warnings.push({ path: "tasks.json", reason: "registry", detail: `task registry not updated: ${e.message}` });
  }
  return { ...created, base: { base_ref: baseRef, commit: baseCommit, fetched_at: null, fallback_reason: null, fallback_detail: null } };
}
