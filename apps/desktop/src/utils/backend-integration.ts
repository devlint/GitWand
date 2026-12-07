// backend-integration.ts — a ref's standing against a task's HEAD (v4 Integration mode).
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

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
