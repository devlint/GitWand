import { t } from "../composables/useI18n";
import type { RefusedConfig } from "./backend";

/** One sentence: the configuration was not used, why, and what does not happen. */
export function refusedConfigText({ file, reason }: RefusedConfig): string {
  const why =
    reason === "outside"
      ? t("worktree.configOutside")
      : reason === "untracked"
        ? t("worktree.configUntracked")
        : t("worktree.configUnreadable");
  return t("worktree.configRefused", file, why);
}
