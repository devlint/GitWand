import { ref, type Ref } from "vue";

export const WAITING_FIRST_KEY = "gitwand-workspace-waiting-first";

/** The sidebar's "Waiting first" switch, kept in storage (off when it cannot be read). */
export function createWaitingFirst(storage: Pick<Storage, "getItem" | "setItem">): {
  on: Ref<boolean>;
  toggle(): void;
} {
  const on = ref(false);
  try {
    on.value = storage.getItem(WAITING_FIRST_KEY) === "1";
  } catch {
    /* storage unavailable: off */
  }
  function toggle() {
    on.value = !on.value;
    try {
      storage.setItem(WAITING_FIRST_KEY, on.value ? "1" : "0");
    } catch {
      /* storage unavailable: the choice just does not survive a restart */
    }
  }
  return { on, toggle };
}

let shared: ReturnType<typeof createWaitingFirst> | null = null;

export function useWaitingFirst() {
  if (!shared) {
    // Reading `localStorage` itself can throw (blocked storage).
    let storage: Pick<Storage, "getItem" | "setItem">;
    try {
      storage = localStorage;
    } catch {
      storage = { getItem: () => null, setItem: () => {} };
    }
    shared = createWaitingFirst(storage);
  }
  return shared;
}
