import { getCurrentScope, nextTick, onScopeDispose, shallowRef, watch } from "vue";
import { t } from "../composables/useI18n";

/** The options `askConfirm` takes in both interfaces: what `HooksPanel` injects. */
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

interface Question {
  options: ConfirmOptions;
  /** Whether it still has an object, when its turn comes and while it is shown (reactive). */
  still: () => boolean;
  resolve: (ok: boolean) => void;
}

/**
 * An interface's one confirmation dialog (rendered with `BaseModal`, never a
 * native `confirm()`). A second question the user raises answers the first
 * with "no"; one raised in the background (`confirmLater`) waits its turn.
 * Every question ends, as a "no" when the interface goes away.
 */
export function useConfirmDialog() {
  const pending = shallowRef<PendingConfirm | null>(null);
  const waiting: Question[] = [];
  let resolvePending: ((ok: boolean) => void) | null = null;

  let unwatch = () => {};

  function show({ options, still, resolve }: Question): void {
    resolvePending = resolve;
    pending.value = {
      title: options.title,
      message: options.message,
      confirmLabel: options.confirmLabel || t("common.confirm"),
      cancelLabel: options.cancelLabel || t("common.cancel"),
      danger: options.danger ?? false,
    };
    unwatch = watch(still, (has) => has || settle(false));
  }

  function answer(ok: boolean): void {
    const resolve = resolvePending;
    unwatch();
    resolvePending = null;
    pending.value = null;
    resolve?.(ok);
  }

  function showNext(): void {
    while (!pending.value && waiting.length) {
      const next = waiting.shift()!;
      if (next.still()) show(next);
      else next.resolve(false);
    }
  }

  function settle(ok: boolean): void {
    answer(ok);
    // The dialog closes in between, so a double click does not answer both.
    if (waiting.length) void nextTick(showNext);
  }

  function confirm(options: ConfirmOptions): Promise<boolean> {
    answer(false);
    return new Promise<boolean>((resolve) => show({ options, still: () => true, resolve }));
  }

  function confirmLater(options: ConfirmOptions, still = () => true): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      waiting.push({ options, still, resolve });
      showNext();
    });
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      for (const { resolve } of waiting.splice(0)) resolve(false);
      answer(false);
    });
  }

  return { pending, confirm, confirmLater, settle };
}
