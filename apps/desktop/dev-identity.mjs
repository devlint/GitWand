// Dev-server mirror of `src-tauri/src/commands/identity.rs`.

import { spawnSync } from "node:child_process";
import { resolveBin } from "./dev-bin.mjs";
import { mainWorktreeRoot } from "./dev-worktree-trust.mjs";

const GIT = resolveBin("git");

/** The `-c` arguments of a profile, before the subcommand; none without a name and an email. */
export function identityArgs(name, email, signingKey) {
  const [n, e, k] = [name, email, signingKey].map((v) => (v ?? "").trim());
  if (!n || !e) return [];
  const entries = [`user.name=${n}`, `user.email=${e}`, ...(k ? [`user.signingkey=${k}`] : [])];
  return entries.flatMap((entry) => ["-c", entry]);
}

/** The same for every spelling of a repository's path and for each of its worktrees. */
export function repoIdentityKey(cwd) {
  const mainRoot = mainWorktreeRoot(cwd);
  const key = process.platform === "win32" ? mainRoot.toLowerCase().replaceAll("\\", "/") : mainRoot;
  return { key, mainRoot };
}

/** The committer git would write, or null when it has nobody to name. */
export function committerIdent(cwd, name, email) {
  const r = spawnSync(GIT, [...identityArgs(name, email), "var", "GIT_COMMITTER_IDENT"], { cwd, encoding: "utf-8" });
  if (r.error) throw r.error;
  if (r.status !== 0) return null;
  const m = /^(.*)<([^<]*)> [^>]*$/.exec(r.stdout.trim());
  return m && { name: m[1].trim(), email: m[2] };
}
