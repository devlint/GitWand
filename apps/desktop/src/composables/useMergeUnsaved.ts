/**
 * Whether the classic merge holds decisions on screen only, in files git still
 * has in conflict.
 *
 * The status follows the monorepo scope: a conflict outside of it is not in its
 * list. Such a file counts until git, asked about the whole repository, says it
 * is settled. Git is asked only while there is one, at each status.
 */
import { computed, shallowRef, watch, type ComputedRef, type Ref } from "vue";
import { getConflictedFiles } from "../utils/backend";

export function useMergeUnsaved(d: {
  /** The repository shown, and the one the conflicts were loaded from. */
  cwd: Readonly<Ref<string | null>>;
  mergeCwd: Readonly<Ref<string | null>>;
  scope: Readonly<Ref<string | null>>;
  status: Readonly<Ref<{ conflicted: string[] } | null>>;
  unsaved: Readonly<Ref<string[]>>;
}): ComputedRef<boolean> {
  const unsaved = computed(() => (d.status.value && d.cwd.value === d.mergeCwd.value ? d.unsaved.value : []));
  const listed = (p: string) => !!d.status.value?.conflicted.includes(p);
  const hidden = computed(() => (d.scope.value ? unsaved.value.filter((p) => !listed(p)) : []));
  /** Of the hidden ones, those git no longer has in conflict. */
  const settled = shallowRef<string[]>([]);

  watch([d.status, hidden], async (_now, _before, onCleanup) => {
    const paths = hidden.value;
    const cwd = d.cwd.value;
    if (!cwd || paths.length === 0) return void (settled.value = []);
    let current = true;
    onCleanup(() => (current = false));
    try {
      const all = await getConflictedFiles(cwd);
      if (current) settled.value = paths.filter((p) => !all.includes(p));
    } catch {
      // No answer: they still count.
    }
  });

  return computed(() => unsaved.value.some((p) => listed(p) || (hidden.value.includes(p) && !settled.value.includes(p))));
}
