import { computed, getCurrentScope, onScopeDispose, watch } from "vue";
import { isTauri, quitUnsavedSet, type UnsavedText } from "../utils/backend";
import { lostOnQuit, reloadIsAgreed } from "../utils/unsavedWork";
import { useI18n } from "./useI18n";

/** The shortest time between two reports. */
const EVERY_MS = 300;
/** How long after a failed report it is sent once more. */
const AGAIN_MS = 2000;

/**
 * Tells Rust, in advance, how much text quitting would lose, and the language
 * to ask in: counts and flags, never the text. Rust forgets it when a page
 * starts loading, so the state is sent at start too. In `dev:web`, where no
 * window is asked to quit, closing the tab asks with the browser's own words.
 * Started once per page (`main.ts`), whatever the interface.
 */
export function useQuitReport(): void {
  const { locale } = useI18n();
  const unsaved = computed<UnsavedText>(() => {
    const { files, merge, prText, drafts } = lostOnQuit();
    return { files: files.length, merge, prText, drafts };
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let sentAt = -Infinity;
  let stopped = false;
  function send(again = true) {
    timer = undefined;
    // Not the wall clock: set back, it would hold the reports.
    sentAt = performance.now();
    // Each report is the whole state: the next one makes up for a lost one.
    quitUnsavedSet(unsaved.value, locale.value).catch((e) => {
      console.warn("[quit] unsaved text not reported:", e);
      if (again && !stopped) timer ??= setTimeout(send, AGAIN_MS, false);
    });
  }
  watch(
    () => [...Object.values(unsaved.value), locale.value].join(),
    () => {
      // The same moment if a report was due, sooner if it was a second try.
      clearTimeout(timer);
      const wait = sentAt + EVERY_MS - performance.now();
      if (wait <= 0) send();
      else timer = setTimeout(send, wait);
    },
    { immediate: true },
  );

  function onLeave(e: Event) {
    const { files, merge, prText, drafts } = unsaved.value;
    if (!reloadIsAgreed() && (files > 0 || merge || prText || drafts > 0)) e.preventDefault();
  }
  if (!isTauri()) window.addEventListener("beforeunload", onLeave);
  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("beforeunload", onLeave);
    });
  }
}
