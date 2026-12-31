// useGuardrails: the selected task's guardrails, and what they refused.
//   - the rules are read when the selection changes, when the pane opens and on window focus;
//     an answer for a task left since is dropped; a failed read is an error, never "no rules";
//   - the refusals are asked for every GUARD_POLL_MS while an agent session is live, and once
//     more after the last one ended; each new one goes to the activity feed, but not while the
//     same refusal is still unread there;
//   - what the guardrails did not stop (commits, a protected branch that moved) is told the same way;
//   - what was refused before the first answer (a reload) is listed, not announced again.

import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import {
  guardrailsEvents, guardrailsGet, guardrailsSet, guardrailsSetDefaults,
  type GuardEvents, type GuardMove, type GuardRefusal, type GuardRules, type Guardrails,
} from "../utils/backend-guardrails";
import { holdsAnything, sameRules } from "./guardrails";
import { samePath } from "./paths";

export const GUARD_POLL_MS = 5000;

export interface GuardrailsState {
  data: Readonly<Ref<Guardrails | null>>;
  error: Readonly<Ref<string | null>>;
  saving: Readonly<Ref<boolean>>;
  /** The selected task's refusals, newest first. */
  refusals: ComputedRef<GuardRefusal[]>;
  /** What was noticed in the selected task, newest first. */
  moves: ComputedRef<GuardMove[]>;
  /** A live session of the task started with other rules. */
  stale: ComputedRef<boolean>;
  reload(): void;
  set(rules: GuardRules): Promise<void>;
  followDefault(): Promise<void>;
  useAsDefault(): Promise<void>;
  stop(): void;
}

export function useGuardrails(o: {
  selectedPath: Readonly<Ref<string | null>>;
  /** An agent session is live in some task. */
  anyLive: () => boolean;
  /** A refusal nobody was told about yet. */
  announce: (r: GuardRefusal) => void;
  /** The same for what was noticed afterwards. */
  announceMove: (m: GuardMove) => void;
  api?: {
    get: typeof guardrailsGet; set: typeof guardrailsSet; setDefaults: typeof guardrailsSetDefaults; events: typeof guardrailsEvents;
  };
}): GuardrailsState {
  const api = o.api ?? { get: guardrailsGet, set: guardrailsSet, setDefaults: guardrailsSetDefaults, events: guardrailsEvents };
  const data = ref<Guardrails | null>(null);
  const error = ref<string | null>(null);
  const saving = ref(false);
  const events = ref<GuardEvents>({ sessions: [], refusals: [], moves: [] });
  let seq = 0;
  /** The task a save is in flight for: its answer brings the new state. */
  let savingPath: string | null = null;
  let stopped = false;
  let lastSeen: number | null = null;
  let polling = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** Shows `answer` for the selected task, unless it was left, or asked again, meanwhile. */
  async function show(answer: Promise<Guardrails>): Promise<void> {
    const mine = ++seq;
    try {
      const got = await answer;
      if (mine !== seq || stopped) return;
      data.value = got;
      error.value = null;
    } catch (e) {
      if (mine !== seq || stopped) return;
      error.value = e instanceof Error ? e.message : String(e);
    }
  }

  function reload(): void {
    const path = o.selectedPath.value;
    if (path !== null && savingPath !== path) void show(api.get(path));
  }

  async function save(call: (path: string) => Promise<Guardrails>): Promise<void> {
    const path = o.selectedPath.value;
    if (path === null || saving.value) return;
    saving.value = true;
    savingPath = path;
    try {
      await show(call(path));
    } finally {
      saving.value = false;
      savingPath = null;
      // Left and come back to meanwhile: the answer was dropped.
      if (data.value === null && error.value === null) reload();
    }
  }

  async function poll(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      const got = await api.events();
      if (stopped) return;
      events.value = got;
      const last = Math.max(0, ...got.refusals.map((r) => r.id), ...got.moves.map((m) => m.id));
      // A lower id: the backend started again.
      const from = lastSeen === null ? last : last < lastSeen ? 0 : lastSeen;
      for (const r of got.refusals) if (r.id > from) o.announce(r);
      for (const m of got.moves) if (m.id > from) o.announceMove(m);
      lastSeen = last;
    } catch {
      // Asked again at the next turn; the list stays as it was.
    } finally {
      polling = false;
    }
  }

  function schedule(): void {
    if (timer !== null || stopped) return;
    timer = setTimeout(async () => {
      timer = null;
      const live = o.anyLive();
      await poll();
      if (live) schedule();
    }, GUARD_POLL_MS);
  }

  const stopSelection = watch(
    o.selectedPath,
    () => {
      data.value = null;
      error.value = null;
      seq++;
      reload();
    },
    { immediate: true },
  );
  void poll();
  const stopLive = watch(o.anyLive, (live) => live && schedule(), { immediate: true });

  const here = (cwd: string) => o.selectedPath.value !== null && samePath(cwd, o.selectedPath.value);
  return {
    data,
    error,
    saving,
    refusals: computed(() => events.value.refusals.filter((r) => here(r.cwd)).reverse()),
    moves: computed(() => events.value.moves.filter((m) => here(m.cwd)).reverse()),
    stale: computed(() => {
      const now = data.value?.rules;
      return !!now && o.anyLive() && events.value.sessions.some((s) => here(s.cwd) && !sameRules(s.rules, now));
    }),
    reload() {
      reload();
      void poll();
    },
    // Nothing held and no default to differ from: the task keeps no entry of its own.
    set: (rules) => save((path) => api.set(path, holdsAnything(rules) || data.value?.defaults ? rules : null)),
    followDefault: () => save((path) => api.set(path, null)),
    useAsDefault: () =>
      save(async (path) => {
        const rules = data.value?.rules ?? null;
        await api.setDefaults(path, rules);
        // The task follows it from now on, as the others do; its paths are its own.
        return api.set(path, rules?.paths?.length ? rules : null);
      }),
    stop() {
      stopped = true;
      seq++;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      stopSelection();
      stopLive();
    },
  };
}
