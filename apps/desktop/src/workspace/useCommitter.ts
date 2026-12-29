/**
 * Who a task's next commit will be by, as git would write it: the project's
 * identity, unless the environment or the repository names someone else.
 * `null` until known, and when it could not be read; empty fields when git has
 * nobody to name.
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { commitIdentityFor } from "../composables/useIdentity";
import { settingsRevision } from "../composables/useSettings";
import { gitCommitterIdent } from "../utils/backend";

export interface Committer {
  name: string;
  email: string;
}

/** `alsoOn`: something that changes as the user prepares the commit. */
export function useCommitter(taskPath: Ref<string>, alsoOn: Ref<unknown>): Ref<Committer | null> {
  const committer = ref<Committer | null>(null);
  let last = 0;

  async function read(): Promise<void> {
    const mine = ++last;
    const cwd = taskPath.value;
    let found: Committer | null = null;
    try {
      found = (await gitCommitterIdent(cwd, await commitIdentityFor(cwd))) ?? { name: "", email: "" };
    } catch {
      // Nothing is shown rather than a name that may be wrong.
    }
    if (mine === last) committer.value = found;
  }

  watch(taskPath, () => (committer.value = null), { flush: "sync" });
  watch([taskPath, alsoOn, settingsRevision], () => void read(), { immediate: true });
  // The git config may have been edited in a terminal or another app.
  const onFocus = () => void read();
  onMounted(() => window.addEventListener("focus", onFocus));
  onBeforeUnmount(() => {
    window.removeEventListener("focus", onFocus);
    last++;
  });
  return committer;
}
