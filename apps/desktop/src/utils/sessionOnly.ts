import { keptNotice } from "./keptNotice";

/**
 * Why what the user last decided about folders (one opened, several, or the
 * answer at the first start) could not be saved: it holds until the app quits.
 * Whoever opens a folder reports it here; the interface on screen shows it.
 */
export const { pending: sessionOnlyReason, onNotice: onSessionOnly } = keptNotice<string>();

export function reportSessionOnly(reason: string | null): void {
  if (reason) sessionOnlyReason.value = reason;
}
