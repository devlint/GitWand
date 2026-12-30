import { ref, computed } from "vue";
import type { WorkspaceRepoPrs, WorkspaceRepo, PullRequest } from "../utils/backend";
import { forgeForRepo, isForgeConnected } from "./forge/useForge";
import { forgeSupportsPRs } from "./forge/types";
import type { ForgeName } from "./forge/types";
import { useLaunchpadPins } from "./useLaunchpadPins";

export type { WorkspaceRepoPrs };

/** WorkspaceRepoPrs plus the forge that produced it (for avatar resolution). */
interface WorkspaceRepoPrsWithForge extends WorkspaceRepoPrs {
  forge?: ForgeName;
}

/** A PR enriched with its repo context (for flat list rendering). */
export interface PrWithRepo extends PullRequest {
  repoName: string;
  repoPath: string;
  /** Forge that owns this PR — drives the forge avatar lookup. */
  forge?: ForgeName;
}

/**
 * Composable for the Launchpad PRs panel.
 * Aggregates open PRs from all repos in a workspace via per-repo ForgeProvider dispatch.
 * Each call returns a fresh reactive scope — no shared singleton.
 */
export function useLaunchpadPrs() {
  const repos = ref<WorkspaceRepoPrsWithForge[]>([]);
  const needsConnection = ref<ForgeName[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const { isPinned, isSnoozed } = useLaunchpadPins();

  /** Flat list of all non-snoozed PRs: pinned items first, then by createdAt descending. */
  const allPrs = computed<PrWithRepo[]>(() =>
    repos.value
      .flatMap((r) => r.prs.map((pr) => ({ ...pr, repoName: r.repoName, repoPath: r.repoPath, forge: r.forge })))
      .filter((pr) => !isSnoozed(pr.url))
      .sort((a, b) => {
        const aPinned = isPinned(a.url) ? 0 : 1;
        const bPinned = isPinned(b.url) ? 0 : 1;
        if (aPinned !== bPinned) return aPinned - bPinned;
        return b.createdAt.localeCompare(a.createdAt);
      })
  );

  /** Flat list of currently-snoozed PRs (hidden from allPrs). */
  const snoozedPrs = computed<PrWithRepo[]>(() =>
    repos.value
      .flatMap((r) => r.prs.map((pr) => ({ ...pr, repoName: r.repoName, repoPath: r.repoPath, forge: r.forge })))
      .filter((pr) => isSnoozed(pr.url))
  );

  async function refresh(workspaceRepos: WorkspaceRepo[]): Promise<void> {
    loading.value = true;
    error.value = null;
    const unconnected = new Set<ForgeName>();
    try {
      const results = await Promise.all(
        workspaceRepos.map(async (repo): Promise<WorkspaceRepoPrsWithForge | null> => {
          // Unset while unknown: a refused repository has no forge to name.
          let forge: ForgeName | undefined;
          try {
            const provider = await forgeForRepo(repo.path);
            forge = provider.name as ForgeName;
            // Dropped BEFORE the connection check: `isForgeConnected` would file it
            // under `needsConnection` and render a "connect your account" banner for a
            // forge that has no account to connect.
            if (!forgeSupportsPRs(forge)) return null;
            if (!isForgeConnected(forge)) {
              unconnected.add(forge);
              return null;
            }
            const prs = await provider.listPRs(repo.path, { state: "open", limit: 10 });
            return { repoPath: repo.path, repoName: repo.name, prs, error: null, forge };
          } catch (e) {
            return {
              repoPath: repo.path, repoName: repo.name, prs: [],
              error: (e as Error).message ?? String(e), forge,
            };
          }
        })
      );
      repos.value = results.filter((r): r is WorkspaceRepoPrsWithForge => r !== null);
      needsConnection.value = [...unconnected];
    } catch (e) {
      error.value = (e as Error).message ?? String(e);
    } finally {
      loading.value = false;
    }
  }

  return { repos, allPrs, snoozedPrs, needsConnection, loading, error, refresh };
}
