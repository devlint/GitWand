import { shallowRef } from "vue";
import { t } from "../composables/useI18n";

/** The options the classic interface's `askConfirm` takes: what `HooksPanel` injects as "askConfirm". */
export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface PendingConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
}

/**
 * The workspace shell's one confirmation dialog (rendered by the shell with
 * `BaseModal`, never a native `confirm()`). A second question asked while one
 * is open answers the first with "no".
 */
export function useConfirmDialog() {
  const pending = shallowRef<PendingConfirm | null>(null);
  let resolvePending: ((ok: boolean) => void) | null = null;

  function settle(ok: boolean): void {
    const resolve = resolvePending;
    resolvePending = null;
    pending.value = null;
    resolve?.(ok);
  }

  function confirm(options: ConfirmOptions): Promise<boolean> {
    settle(false);
    return new Promise<boolean>((resolve) => {
      resolvePending = resolve;
      pending.value = {
        title: options.title,
        message: options.message,
        confirmLabel: options.confirmLabel || t("common.confirm"),
        cancelLabel: options.cancelLabel || t("common.cancel"),
        danger: options.danger ?? false,
      };
    });
  }

  return { pending, confirm, settle };
}
