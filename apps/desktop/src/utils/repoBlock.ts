import type { BlockedState } from "../composables/useRepoAdmission";
import { t } from "../composables/useI18n";

/** Why a repository is not shown, in one sentence, for both interfaces. */
export function blockedLine(state: BlockedState): string {
  switch (state) {
    case "not-opened":
      return t("repoAccess.notOpened");
    case "missing":
      return t("repoAccess.missing");
    case "not-a-repository":
      return t("repoAccess.notARepository");
    case "no-answer":
      return t("repoAccess.noAnswer");
  }
}
