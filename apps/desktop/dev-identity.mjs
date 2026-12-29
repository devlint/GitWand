// Dev-server mirror of `src-tauri/src/commands/identity.rs`.

import { execFileSync, spawnSync } from "node:child_process";
import { resolveBin } from "./dev-bin.mjs";
import { mainWorktreeRoot } from "./dev-worktree-trust.mjs";

const GIT = resolveBin("git");

/** The `-c` arguments of a profile, before the subcommand; none without a name and an email. */
export function identityArgs(identity) {
  const [name, email, key] = [identity?.name, identity?.email, identity?.signingKey].map((v) => (v ?? "").trim());
  if (!name || !email) return [];
  return Object.entries({ "user.name": name, "user.email": email, "user.signingkey": key }).flatMap(([setting, value]) => {
    if (/[\n\r\0]/.test(value)) throw new Error(`invalid ${setting} in the commit identity`);
    return value ? ["-c", `${setting}=${value}`] : [];
  });
}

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
