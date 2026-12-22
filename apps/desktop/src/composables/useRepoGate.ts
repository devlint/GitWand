import { computed, ref, watch, type Ref } from "vue";
import { useRepoAdmission } from "./useRepoAdmission";

/**
 * The classic interface's one way to load a repository: the folder on the
 * active tab is loaded once the backend says it may be used, closed when it no
 * longer may, and loaded again when it is opened. In the main chunk: keep it
 * small.
 */
export function useRepoGate(deps: {
  /** The active tab's folder. */
  active: Readonly<Ref<string | null>>;
  /** The folder of the repository on screen; set as soon as `load` is called. */
  loaded: Readonly<Ref<string | null>>;
  load(path: string): Promise<void>;
  close(): void;
  /** Before another repository than the one on screen is loaded. */
  prepare(path: string): Promise<void>;
  /** Once it is loaded, unless the user has gone elsewhere. */
  shown(path: string): Promise<void>;
}) {
  const { active, loaded } = deps;
  const { enter, blockOf } = useRepoAdmission();
  /** The folder being checked, before its load starts. */
  const opening = ref(false);
  /** The latest request; one that was replaced stops at its next step. */
  let job: { path: string; done: Promise<void> } | null = null;

  async function run(path: string, current: () => boolean) {
    const block = await enter(path);
    if (!current()) return;
    if (block) {
      opening.value = false;
      if (loaded.value !== null) deps.close();
      return;
    }
    if (path !== loaded.value) await deps.prepare(path);
    if (!current()) return;
    const loading = deps.load(path);
    opening.value = false;
    await loading;
    if (current()) await deps.shown(path);
  }

  /** Loads `path`, or closes what is on screen when it may not be used. Joins a load under way. */
  function openRepo(path: string): Promise<void> {
    if (job?.path === path) return job.done;
    const mine = { path, done: Promise.resolve() };
    job = mine;
    opening.value = true;
    mine.done = run(path, () => job === mine).finally(() => {
      if (job === mine) cancel();
    });
    return mine.done;
  }

  function cancel() {
    job = null;
    opening.value = false;
  }

  watch(
    () => [active.value, active.value === null ? null : blockOf(active.value)] as const,
    ([path, block], before) => {
      if (path !== null && job?.path === path) return;
      const switched = path !== before?.[0];
      if (path === null) {
        cancel();
        if (loaded.value !== null) deps.close();
      } else if (path === loaded.value) {
        if (block) deps.close();
        else cancel();
      } else if (switched || !block) void openRepo(path);
    },
    { immediate: true },
  );

  return {
    opening,
    /** Why the active tab shows no repository. */
    blocked: computed(() => (active.value === null || opening.value ? null : blockOf(active.value))),
    openRepo,
  };
}
