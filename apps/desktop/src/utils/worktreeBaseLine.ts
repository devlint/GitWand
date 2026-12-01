/**
 * The base line a creation form shows under the name, translated: "fetching
 * the base…" until `info` has arrived, then which base the new worktree
 * starts from (`describeBase`). Shared by the worktree manager and the
 * workspace's new-task dialog, both lazy: kept out of `worktreeBase.ts`,
 * which the main chunk imports.
 */
import { t } from "../composables/useI18n";
import type { WorktreeBaseInfo } from "./backend";
import { describeBase } from "./worktreeBase";

export function worktreeBaseLine(info: WorktreeBaseInfo | null): string {
  if (!info) return t("worktree.baseResolving");
  const line = describeBase(info.base);
  return t(line.key, ...line.args);
}
