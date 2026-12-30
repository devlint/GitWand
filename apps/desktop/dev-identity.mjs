// Dev-server mirror of `src-tauri/src/commands/identity.rs` and `identity_commits.rs`.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { resolveBin } from "./dev-bin.mjs";
import { devBisectRepoState } from "./dev-bisect.mjs";
import { mainWorktreeRoot } from "./dev-worktree-trust.mjs";

const GIT = resolveBin("git");

/** The git settings of a profile; none without a name and an email. */
export function identityEntries(identity) {
  const [name, email, key] = [identity?.name, identity?.email, identity?.signingKey].map((v) => (v ?? "").trim());
  if (!name || !email) return [];
  return Object.entries({ "user.name": name, "user.email": email, "user.signingkey": key }).flatMap(([setting, value]) => {
    if (/[\n\r\0]/.test(value)) throw new Error(`invalid ${setting} in the commit identity`);
    return value ? [[setting, value]] : [];
  });
}

/** The `-c` arguments of a profile, before the subcommand. */
export const identityArgs = (identity) => identityEntries(identity).flatMap(([setting, value]) => ["-c", `${setting}=${value}`]);

/** The environment that keeps a new commit by the author of `HEAD`, at its date. */
export function authorOfHead(cwd) {
  const [name, email, date] = execFileSync(
    GIT,
    ["show", "-s", "--no-show-signature", "--date=raw", "--format=%an%x00%ae%x00%ad", "HEAD"],
    { cwd, encoding: "utf-8" },
  ).trimEnd().split("\0");
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` };
}

const isCommitHash = (s) => typeof s === "string" && /^[0-9a-f]{4,64}$/.test(s);

/** Mirrors `run_absorb_step` (commands/ops.rs). */
function absorbStep(cwd, commit, identity, args, label) {
  if (!isCommitHash(commit)) throw new Error(`not a commit: ${commit}`);
  const r = spawnSync(GIT, [...identityArgs(identity), ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_SEQUENCE_EDITOR: "true", GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${label} failed: ${r.stderr.trim() || r.stdout.trim() || "no output"}`);
  return { ok: true };
}

export const commitFixup = (cwd, target, identity) =>
  absorbStep(cwd, target, identity, ["commit", `--fixup=${target}`], "git commit --fixup");

/** Without `-i`, git before 2.44 ignores `--autosquash`. */
export const rebaseAutosquash = (cwd, base, identity) =>
  absorbStep(cwd, base, identity, ["rebase", "-i", "--autosquash", base], "git rebase --autosquash");

/** The same for every spelling of a repository's path and for each of its worktrees. */
export function repoIdentityKey(cwd) {
  const mainRoot = mainWorktreeRoot(cwd);
  const key = process.platform === "win32" ? mainRoot.toLowerCase().replaceAll("\\", "/") : mainRoot;
  return { key, mainRoot };
}

/** The committer git would write, or null when it has nobody to name. */
export function committerIdent(cwd, identity) {
  const r = spawnSync(GIT, [...identityArgs(identity), "var", "GIT_COMMITTER_IDENT"], { cwd, encoding: "utf-8" });
  if (r.error) throw r.error;
  if (r.status !== 0) return null;
  const m = /^(.*)<([^<]*)> [^>]*$/.exec(r.stdout.trim());
  return m && { name: m[1].trim(), email: m[2] };
}

// ── The commits that are not by the project's identity (`identity_commits.rs`)

function run(cwd, args, opts = {}) {
  const r = spawnSync(GIT, args, { cwd, maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  const what = opts.what ?? args[0];
  if (r.status !== 0) throw new Error(`git ${what} failed: ${r.stderr.toString().trim()}`);
  return r.stdout;
}

/** What a git command answers, or null: it failed, or said nothing. */
function ask(cwd, args) {
  const r = spawnSync(GIT, args, { cwd, encoding: "utf-8" });
  return (r.status === 0 && r.stdout.trim()) || null;
}

const sameEmail = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The commits of `HEAD` that neither `base` nor a remote has, oldest first. */
function unpushed(cwd, base) {
  if (typeof base !== "string" || !base || base.startsWith("-")) throw new Error(`not a commit: ${base}`);
  const out = run(cwd, ["log", "--no-show-signature", "--topo-order", "--reverse", "--format=%H%x00%P%x00%ce", "HEAD", "--not", base, "--remotes", "--"]);
  return out.toString("utf-8").split("\n").filter(Boolean).map((line) => {
    const [oid, parents, email] = line.split("\0");
    return { oid, parents: parents.split(" ").filter(Boolean), email };
  });
}

/** Whether a remote has, or had, this branch. */
function published(cwd, branch) {
  if (ask(cwd, ["config", "--get", `branch.${branch}.merge`]) === `refs/heads/${branch}`) return true;
  const remotes = ask(cwd, ["remote"])?.split("\n") ?? [];
  return remotes.some((r) => ask(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${r}/${branch}`]) !== null);
}

const branchOf = (cwd) => ask(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

export function identityCommits(cwd, base, identity) {
  const entries = identityEntries(identity);
  const who = entries.length ? committerIdent(cwd, identity) : null;
  if (!who) return { count: 0, name: "", email: "", published: false, inRepo: false };
  const branch = branchOf(cwd);
  return {
    count: unpushed(cwd, base).filter((c) => !sameEmail(c.email, who.email)).length,
    name: who.name,
    email: who.email,
    published: branch === null || published(cwd, branch),
    inRepo: entries.every(([k, v]) => ask(cwd, ["config", "--local", "--get", k]) === v),
  };
}

/** Makes `commit` again on `parents`, by the committer of `who`: `remake` in Rust. */
function remake(cwd, commit, parents, who, sign) {
  const raw = run(cwd, ["cat-file", "commit", commit]);
  const end = raw.indexOf("\n\n");
  const headers = raw.subarray(0, end).toString("utf-8").split("\n");
  const header = (name) => headers.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1);
  const author = /^(.*?) <(.*)> (.*)$/.exec(header("author") ?? "");
  if (end < 0 || !author || author[0].includes("\ufffd")) throw new Error(`cannot read the commit ${commit}`);
  const args = [
    ...who,
    "-c",
    `i18n.commitEncoding=${header("encoding") ?? "UTF-8"}`,
    "commit-tree",
    header("tree"),
    ...parents.flatMap((p) => ["-p", p]),
    ...(sign ? ["-S"] : []),
  ];
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: author[1],
    GIT_AUTHOR_EMAIL: author[2],
    GIT_AUTHOR_DATE: `@${author[3]}`,
    GIT_TERMINAL_PROMPT: "0",
  };
  return run(cwd, args, { env, input: raw.subarray(end + 2), what: "commit-tree" }).toString("utf-8").trim();
}

/** The operation the repository is in the middle of, as `git_repo_state` names it, or null. */
function operation(cwd) {
  const gitDir = resolve(cwd, ask(cwd, ["rev-parse", "--git-dir"]) ?? ".git");
  const has = (name) => existsSync(resolve(gitDir, name));
  if (has("rebase-merge")) return has("rebase-merge/interactive") ? "rebase_interactive" : "rebase";
  if (has("rebase-apply")) return "rebase";
  if (has("MERGE_HEAD")) return "merge";
  if (has("CHERRY_PICK_HEAD")) return "cherry_pick";
  if (has("REVERT_HEAD")) return "revert";
  return devBisectRepoState(cwd, gitDir)?.state ?? null;
}

export function identityRewrite(cwd, base, head, identity) {
  const state = operation(cwd);
  if (state) throw new Error(`the repository is in the middle of an operation: ${state}`);
  const who = identityArgs(identity);
  const committer = who.length ? committerIdent(cwd, identity) : null;
  if (!committer) throw new Error("this project has no identity");
  const branch = branchOf(cwd);
  if (!branch) throw new Error("HEAD is not on a branch");
  if (published(cwd, branch)) throw new Error(`${branch} was pushed: its commits stay as they are`);
  if (ask(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== head) throw new Error("the branch has moved");
  const sign = ask(cwd, ["config", "--type=bool", "--get", "commit.gpgsign"]) === "true";
  const made = new Map();
  for (const c of unpushed(cwd, base)) {
    if (c.parents.some((p) => made.has(p)) || !sameEmail(c.email, committer.email)) {
      made.set(c.oid, remake(cwd, c.oid, c.parents.map((p) => made.get(p) ?? p), who, sign));
    }
  }
  if (made.has(head)) {
    run(cwd, [...who, "update-ref", "-m", "gitwand: committer rewritten", `refs/heads/${branch}`, made.get(head), head], { what: "update-ref" });
  }
  return { rewritten: made.size };
}

export function identityUseInRepo(cwd, identity) {
  const entries = identityEntries(identity);
  if (!entries.length) throw new Error("this project has no identity");
  for (const [setting, value] of entries) run(cwd, ["config", "--local", "--replace-all", setting, value]);
  return { ok: true };
}
