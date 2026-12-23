import { computed, ref, watch, type Ref } from "vue";
import { useRepoAdmission } from "./useRepoAdmission";

/**
 * The classic interface's one way to load a repository: the folder on the
 * active tab is loaded once the backend says it may be used, closed when it no
 * longer may, and loaded again when it is opened. A repository already loaded
 * is not taken from under the user: it stays, with a notice, while its folder
 * is missing or does not answer, and is closed for another reason only once
 * `mayClose` agrees.
 * In the main chunk: keep it small.
 */
export function useRepoGate(deps: {
  /** The active tab's folder. */
  active: Readonly<Ref<string | null>>;
  /** The folder of the repository on screen; set as soon as `load` is called. */
  loaded: Readonly<Ref<string | null>>;
  load(path: string): Promise<void>;
  close(): void;
  /** Asked before another repository than the one on screen is loaded, once its folder may be used. */
  mayLoad(path: string): Promise<boolean>;
  /** Before another repository than the one on screen is loaded. */
  prepare(path: string): Promise<void>;
  /** Once it is loaded, unless the user has gone elsewhere. */
  shown(path: string): Promise<void>;
  /** The repository on screen may be used again: read what it missed. */
  resume(path: string): Promise<void>;
  /** Asked before the repository on screen is closed by a refusal: `false` keeps it there, until it is opened again. */
  mayClose(path: string): boolean | Promise<boolean>;
  /** Asked before it leaves the screen for another one: `false` once the user is back on it. */
  mayLeave(path: string): boolean | Promise<boolean>;
}) {
  const { active, loaded } = deps;
  const { enter, blockOf } = useRepoAdmission();
  /** The folder being checked, before its load starts. */
  const opening = ref(false);
  /** A question about leaving the repository on screen: it is still there. */
  const leaving = ref(false);
  /** The latest request; one that was replaced stops at its next step. */
  let job: { path: string; done: Promise<void> } | null = null;
  /** The repository whose load ended: there may be work in it. */
  let whole: string | null = null;
  /** The folders `mayClose` is being asked about. */
  const asking = new Set<string>();
  /** The one it said "no" for: not asked again until its folder may be used. */
  let kept: string | null = null;

  const isWhole = (path: string) => whole === path && loaded.value === path;

  function close() {
    cancel();
    whole = kept = null;
    if (loaded.value !== null) deps.close();
  }

  /** Whether `path` may not be used, as its state says now; what is on screen is then closed, or held. */
  function stopped(path: string): boolean {
    if (!blockOf(path)) return false;
    if (isWhole(path)) void hold(path);
    else close();
    return true;
  }

  async function hold(path: string) {
    // A disk that went away, or is slow, comes back: nothing is dropped meanwhile.
    const mayComeBack = () => ["missing", "no-answer"].includes(blockOf(path)!);
    if (asking.has(path) || kept === path || mayComeBack()) return;
    asking.add(path);
    const yes = await Promise.resolve(deps.mayClose(path)).finally(() => asking.delete(path));
    if (!blockOf(path) || active.value !== path || !isWhole(path)) return;
    if (!yes) kept = path;
    else if (!mayComeBack()) close();
  }

  async function run(path: string, current: () => boolean) {
    const from = loaded.value;
    if (from !== null && from !== path) {
      leaving.value = true;
      const yes = await deps.mayLeave(from);
      if (!current()) return;
      leaving.value = false;
      if (!yes) return;
    }
    opening.value = true;
    await enter(path);
    if (!current() || stopped(path)) return;
    if (path !== loaded.value) {
      const allowed = await deps.mayLoad(path);
      if (!current() || stopped(path)) return;
      if (!allowed) return close();
      await deps.prepare(path);
      if (!current() || stopped(path)) return;
      whole = kept = null;
    }
    const loading = deps.load(path);
    opening.value = false;
    await loading;
    if (!current() || stopped(path)) return;
    whole = path;
    await deps.shown(path);
  }

  /** Loads `path`, or closes what is on screen when it may not be used. Joins a load under way. */
  function openRepo(path: string): Promise<void> {
    if (job?.path === path) return job.done;
    const mine = { path, done: Promise.resolve() };
    job = mine;
    mine.done = run(path, () => job === mine).finally(() => {
      if (job === mine) cancel();
    });
    return mine.done;
  }

  function cancel() {
    job = null;
    opening.value = leaving.value = false;
  }

  watch(
    () => [active.value, active.value === null ? null : blockOf(active.value)] as const,
    ([path, block], before) => {
      const switched = path !== before?.[0];
      if (path === null) return close();
      // A state that changes during its own check: `run` reads it at each step.
      if (job?.path === path && (!block || opening.value)) return;
      if (path !== loaded.value) {
        if (switched || !block) void openRepo(path);
      } else if (block) stopped(path);
      else {
        kept = null;
        cancel();
        if (!switched && isWhole(path)) void deps.resume(path);
      }
    },
    { immediate: true },
  );

  const block = computed(() => (active.value === null || opening.value || leaving.value ? null : blockOf(active.value)));
  const onScreen = computed(() => active.value === loaded.value);
  return {
    opening,
    /** Why the active tab shows no repository. */
    blocked: computed(() => (onScreen.value ? null : block.value)),
    /** Why the repository on screen cannot be read or written for now. */
    notice: computed(() => (onScreen.value ? block.value : null)),
    openRepo,
  };
}
