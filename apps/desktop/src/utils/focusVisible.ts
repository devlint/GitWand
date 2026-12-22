/**
 * Whether the focus on `el` is one the user should see, as the keyboard
 * leaves it (`:focus-visible`). A mouse click on a button gives it focus on
 * Windows and Linux but not a visible one. An engine that cannot answer the
 * selector counts as visible: the safe side keeps a focus ring where it is.
 */
export function focusIsVisible(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
}

/** Whether no element has the focus: the one that had it left the page, or nothing was focused yet. */
export function focusIsNowhere(): boolean {
  const el = document.activeElement;
  return !el || el === document.body || !el.isConnected;
}

/** Whether `el` is a field one writes or chooses in (input, textarea, select, contenteditable). */
export function isField(el: Element): boolean {
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || (el as HTMLElement).isContentEditable === true;
}

/** Whether `el` is in the page and in no view hidden with `v-show`. */
export function isDisplayed(el: Element): boolean {
  for (let e: Element | null = el; e; e = e.parentElement) if (getComputedStyle(e).display === "none") return false;
  return el.isConnected;
}
