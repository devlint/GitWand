import { ref, type Ref } from "vue";

export const COLLAPSED_REPOS_KEY = "gitwand-workspace-collapsed-repos";

type Store = Pick<Storage, "getItem" | "setItem">;

/** Pure. The stored list read back: anything that is not an array of strings gives none. */
export function parseCollapsed(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** The sidebar's folded repository groups, by repository path, kept in storage. */
export function createCollapsedRepos(storage: Store): {
  collapsed: Ref<ReadonlySet<string>>;
  toggle(repoPath: string): void;
} {
  const collapsed = ref<ReadonlySet<string>>(new Set());
  try {
    collapsed.value = new Set(parseCollapsed(storage.getItem(COLLAPSED_REPOS_KEY)));
  } catch {
    /* storage unavailable: every group open */
  }
  function toggle(repoPath: string) {
    const next = new Set(collapsed.value);
    if (next.has(repoPath)) next.delete(repoPath);
    else next.add(repoPath);
    collapsed.value = next;
    try {
      storage.setItem(COLLAPSED_REPOS_KEY, JSON.stringify([...next]));
    } catch {
      /* storage unavailable: the choice just does not survive a restart */
    }
  }
  return { collapsed, toggle };
}

let shared: ReturnType<typeof createCollapsedRepos> | null = null;

export function useCollapsedRepos() {
  if (!shared) {
    // Reading `localStorage` itself can throw (blocked storage).
    let storage: Store;
    try {
      storage = localStorage;
    } catch {
      storage = { getItem: () => null, setItem: () => {} };
    }
    shared = createCollapsedRepos(storage);
  }
  return shared;
}
