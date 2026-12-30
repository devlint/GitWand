/**
 * Whether Escape is for the combined diff view: the lowest layer of
 * `escapeStack`, which owns no listener of its own.
 */
import { isEditableTarget } from "./editableTarget";

/** The combined view takes Esc when on screen, not already handled, under no
 *  modal nor open menu (those close on this Esc instead), and not typed in a
 *  field. Any other target takes it — inside the view or not: focus often sits
 *  on the dock button that was just clicked. */
export function combinedEscAllowed(e: KeyboardEvent): boolean {
  if (!document.querySelector(".cmb") || e.defaultPrevented) return false;
  if (document.querySelector('[aria-modal="true"], [role="menu"]')) return false;
  return !isEditableTarget(e.target);
}
