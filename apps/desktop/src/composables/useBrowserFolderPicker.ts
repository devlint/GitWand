import { ref } from "vue";
import { isTauri, registerBrowserFolderPicker } from "../utils/backend";

/**
 * The FolderPicker modal of `dev:web`, for the interface that hosts it. A
 * request made while one is shown cancels the first, so none stays pending.
 */
export function useBrowserFolderPicker() {
  const showFolderPicker = ref(false);
  let answer: ((path: string | null) => void) | null = null;

  function onFolderPicked(path: string | null) {
    showFolderPicker.value = false;
    answer?.(path);
    answer = null;
  }

  if (!isTauri()) {
    registerBrowserFolderPicker(
      () =>
        new Promise((resolve) => {
          onFolderPicked(null);
          answer = resolve;
          showFolderPicker.value = true;
        }),
    );
  }
  return { showFolderPicker, onFolderPicked };
}
