// backend-integration.ts — a ref's standing against a task's HEAD, and the commits that are not
// by the project's identity (v4 Integration mode).
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { commitIdentityFor } from "./backend";
import { devFetch, DEV_SERVER, isTauri, tauriInvoke } from "./backend-core";

export interface RefStanding {
  oid: string;
  headOid: string | null;
  ahead: number;
  behind: number;
  localBranch: boolean;
  upstream: string | null;
  remote: string | null;
}

async function devGet<T>(route: string, params: Record<string, string>, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}?${new URLSearchParams(params)}`, { method: "GET" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `${what}: ${res.status}`);
  return data as T;
}

/** How many commits `ref` is ahead of and behind the HEAD of `cwd`. */
export async function gitAheadBehind(cwd: string, ref: string): Promise<RefStanding> {
  if (isTauri()) return tauriInvoke<RefStanding>("git_ahead_behind", { cwd, ref });
  return devGet<RefStanding>("/api/git-ahead-behind", { cwd, ref }, "Failed to read the ref standing");
}

async function devPost<T>(route: string, body: unknown, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `${what}: ${res.status}`);
  return data as T;
}

export interface IdentityCommits {
  /** The commits no remote has, by another committer than `name <email>`. */
  count: number;
  /** Who git would write as committer with the project's identity. */
  name: string;
  email: string;
  /** The branch was pushed: its commits are not rewritten. */
  published: boolean;
  /** The repository's own config already names this identity. */
  inRepo: boolean;
}

/** The commits of `HEAD` over `base` that are not by the project's identity: none without one. */
export async function identityCommits(cwd: string, base: string): Promise<IdentityCommits> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) return tauriInvoke<IdentityCommits>("identity_commits", { cwd, base, identity });
  return devPost<IdentityCommits>("/api/identity-commits", { cwd, base, identity }, "Failed to read who committed");
}

/** Makes them again by the project's identity: the author, the content and the merges stay. */
export async function identityRewrite(cwd: string, base: string, head: string): Promise<{ rewritten: number }> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) return tauriInvoke<{ rewritten: number }>("identity_rewrite", { cwd, base, head, identity }, 0);
  return devPost<{ rewritten: number }>("/api/identity-rewrite", { cwd, base, head, identity }, "Failed to rewrite the commits");
}

/** Writes the project's identity in the repository's own git config. Only on the user's click. */
export async function identityUseInRepo(cwd: string): Promise<void> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) return tauriInvoke<void>("identity_use_in_repo", { cwd, identity });
  await devPost("/api/identity-use-in-repo", { cwd, identity }, "Failed to write the git config");
}
