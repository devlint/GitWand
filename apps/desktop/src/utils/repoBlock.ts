import type { BlockedState } from "../composables/useRepoAdmission";
import { t } from "../composables/useI18n";

/** Why no tab opened. `cloned`: the folder a clone or a fork just made, which is on disk all the same. */
export function tooManyLine(open: number, cloned: string | null): string {
  const why = t("project.tooMany", open);
  return cloned ? `${t("project.clonedNotOpen", cloned)} ${why}` : why;
}

/** Why a repository is not shown, in one sentence, for both interfaces. */
export function blockedLine(state: BlockedState): string {
  switch (state) {
    case "not-opened":
      return t("repoAccess.notOpened");
    case "missing":
      return t("repoAccess.missing");
    case "not-a-repository":
      return t("repoAccess.notARepository");
    case "not-initialized":
      return t("repoAccess.notInitialized");
    case "refused":
      return t("repoAccess.refused");
    case "unchecked":
      return t("repoAccess.unchecked");
    case "busy":
      return t("repoAccess.busy");
    case "no-answer":
      return t("repoAccess.noAnswer");
  }
}
