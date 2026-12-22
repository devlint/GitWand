import { useFolderHistory } from "../composables/useFolderHistory";
import { useRepoTabs } from "../composables/useRepoTabs";
import { DEV_SERVER } from "./backend-core";

/** The most folders the server takes at once. */
const MAX_LISTED = 25;
let asking: Promise<boolean> | null = null;

/**
 * `dev:web` only: the dev-server keeps its opened folders in memory, so one
 * that restarted refuses everything. It takes the page's folders once per
 * life, as at the start of the page. `false` when it had them already: its
 * refusal is a real one.
 */
export function readmitKnownFolders(): Promise<boolean> {
  const known = [...useRepoTabs().tabs.value, ...useFolderHistory().history.value].map((e) => e?.path);
  const paths = [...new Set(known)].filter(Boolean).slice(0, MAX_LISTED);
  // Not devFetch, which would come back here.
  return (asking ??= fetch(`${DEV_SERVER}/api/repo-admit-listed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "migration", paths }),
  })
    .then((res) => res.ok, () => false)
    .finally(() => (asking = null)));
}
