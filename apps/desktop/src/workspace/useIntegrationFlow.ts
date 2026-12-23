// useIntegrationFlow.ts — what steps 2 and 3 of the Integration mode do with a click (v4,
// second slice): Push, Open the PR (its form, prefill and Generate), Ready for review, Merge.
//
// It decides from what the mode has read (the integration snapshot, the PR standing) and
// runs the actions (`useIntegrationActions`, which re-read before acting). Refusals hold
// until what caused them changes; an outcome's sentence holds while the standing it is
// about stays the same. After each action both standings are read again (`refresh`),
// whoever acted meanwhile. Git, the forge, the AI and the dialog are injected.

import { computed, nextTick, reactive, ref, shallowRef, watch, type Ref } from "vue";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { isDetached, mergeRefusal, pushRefusal, type AgentState, type Refusal } from "./integrationRefusal";
import { baseMismatch, mergeBlock, mergeBlockSentence } from "./mergeBlock";
import { isTyped } from "../utils/unsavedWork";
import { createPrForms, formAvailability, mergeConfirmMessage, prBaseOf, prefill, type PrFormState } from "./prDraft";
import { pushStanding } from "./pushStanding";
import type { IntegrationSnapshot } from "./useIntegrationState";
import type { PrStanding } from "./usePrStanding";
import {
  rememberedMethod,
  rememberMethod,
  type ActionOutcome,
  type IntegrationActions,
  type MergeMethod,
  type MethodStorage,
} from "./useIntegrationActions";

export type ConfirmOptions = { title: string; message: string; confirmLabel?: string; danger?: boolean };

export interface IntegrationFlowDeps {
  taskPath(): string;
  repoPath(): string;
  branch(): string;
  /** The task's label: the PR title when the branch adds several commits. */
  label(): string;
  agentState(): AgentState;
  snapshot: Readonly<Ref<IntegrationSnapshot | null>>;
  standing: Readonly<Ref<PrStanding>>;
  actions: IntegrationActions;
  /** The shell's question; false when not asked. */
  ask(o: ConfirmOptions): Promise<boolean>;
  /**
   * The AI PR description of `head` over `base`, read in the repository (`repoPath`: a task's
   * worktree shares its refs), whose AI template and language apply.
   */
  generate(repoPath: string, head: string, base: string): Promise<{ title: string; body: string }>;
  readSubjects(cwd: string, baseRef: string): Promise<string[]>;
  /** Read both standings again. */
  refresh(): Promise<unknown>;
  /** An action that starts CI ran (PR opened, marked ready, pushed): the PR standing expects checks (`usePrStanding.expectChecks`). */
  expectChecks(): void;
  /** A push, an open, a ready or a merge went through (after the standings are read again): the pane's PR view hears of it. */
  prChanged?(): void;
  /** Within the window after such an action where no checks read holds Merge (`usePrStanding.checksStarting`). */
  checksStarting(): boolean;
  /** Where the merge method is remembered (localStorage by default). */
  storage?: MethodStorage | null;
}

export type FormPatch = Partial<Pick<PrFormState, "title" | "body" | "draft">>;

/** `standing`: said about that read only; the next read clears it. */
type Said = { text: string; key: string; standing?: PrStanding } | null;

/** The sentence of each `stopped` outcome (Session's push says the same). */
export const STOPPED_KEYS: Record<Extract<ActionOutcome, { kind: "stopped" }>["reason"], WorkspaceKey> = {
  diverged: "integration.stopped.diverged",
  "up-to-date": "integration.stopped.upToDate",
  "push-remote": "integration.stopped.pushRemote",
  unpushed: "integration.block.unpushed",
  "pr-exists": "integration.stopped.prExists",
  "head-moved": "integration.stopped.changed",
  "state-changed": "integration.stopped.changed",
};

export function createIntegrationFlow(d: IntegrationFlowDeps) {
  const forms = createPrForms();
  const form = computed(() => forms.of(d.taskPath()));
  /** Edits typed per task: Generate leaves the form alone when they moved while it ran. */
  const edits = new Map<string, number>();

  const push = computed(() => (d.snapshot.value ? pushStanding(d.snapshot.value.status) : null));
  const prBase = computed(() => {
    const s = d.snapshot.value;
    return s?.plan && s.standing ? prBaseOf(s.plan, s.standing) : null;
  });
  /** The task's HEAD: the standing's with a target, the snapshot's own without one. */
  const localHead = computed(() => {
    const s = d.snapshot.value;
    return (s?.standing ? s.standing.headOid : s?.head) ?? null;
  });
  const block = computed(() =>
    d.standing.value.kind === "pr" ? mergeBlock(d.standing.value, { head: localHead.value, push: push.value }) : null,
  );
  const mismatch = computed(() => {
    const p = d.standing.value;
    const target = d.snapshot.value?.target ?? null;
    if (p.kind !== "pr" || !target || !baseMismatch(p.base, target, prBase.value)) return null;
    return { prBase: p.base, target: prBase.value ?? target.ref };
  });
  const formOffer = computed(() =>
    formAvailability({ pr: d.standing.value, push: push.value, hasTarget: !!d.snapshot.value?.target, base: prBase.value }),
  );
  /** The form holds a title or a description of the user's, for a pull request that does not exist yet. */
  const writing = computed(() => {
    const f = form.value;
    const p = d.standing.value;
    return f.edited && `${f.title}${f.body}`.trim() !== "" && !(p.kind === "pr" && p.state !== "closed");
  });
  /** What Generate wrote, by task. */
  const generated = reactive(new Map<string, { title: string; body: string }>());
  /** `writing`, in the user's own words. */
  const typed = computed(() => {
    const start = generated.get(d.taskPath());
    return writing.value && (isTyped(form.value.title, start?.title) || isTyped(form.value.body, start?.body));
  });
  const method = ref<MergeMethod>(rememberedMethod(d.repoPath(), d.storage));

  // ── Refusals: they go when what caused them changes (sync: a re-check after the
  // merge question sets one after the change that caused it, never before).
  const pushRefused = shallowRef<Refusal | null>(null);
  const mergeRefused = shallowRef<Refusal | null>(null);
  watch(
    [
      () => d.snapshot.value?.repoState.state,
      () => (d.snapshot.value ? isDetached(d.snapshot.value.status.branch) : false),
      () => d.agentState(),
    ],
    () => {
      pushRefused.value = null;
      mergeRefused.value = null;
    },
    { flush: "sync" },
  );
  function refusalInput(anyway: boolean) {
    const s = d.snapshot.value!;
    return { state: s.repoState.state, detached: isDetached(s.status.branch), agent: d.agentState(), anyway };
  }

  // ── Sentences: each holds while the standing it is about is unchanged.
  const prKey = computed(() => {
    const p = d.standing.value;
    if (p.kind === "pr") return `pr:${p.number}:${p.state}:${p.headOid}`;
    return p.kind === "none" ? `none:${p.previous?.number ?? ""}` : p.kind;
  });
  const publishKey = computed(() => `${JSON.stringify(push.value)}|${prKey.value}`);
  const mergeKey = computed(() => `${prKey.value}|${block.value?.kind ?? ""}`);
  const publishErrorSaid = shallowRef<Said>(null);
  const publishNoticeSaid = shallowRef<Said>(null);
  const mergeErrorSaid = shallowRef<Said>(null);
  const shown = (said: Ref<Said>, key: Ref<string>) => computed(() => (said.value && said.value.key === key.value ? said.value.text : ""));
  const publishError = shown(publishErrorSaid, publishKey);
  const publishNotice = shown(publishNoticeSaid, publishKey);
  const mergeError = computed(() => {
    const said = mergeErrorSaid.value;
    if (!said || said.key !== mergeKey.value) return "";
    return said.standing === undefined || said.standing === d.standing.value ? said.text : "";
  });

  function sayPublish(kind: "error" | "notice", text: string) {
    publishErrorSaid.value = kind === "error" ? { text, key: publishKey.value } : null;
    publishNoticeSaid.value = kind === "notice" ? { text, key: publishKey.value } : null;
  }
  function sayMerge(text: string, readOnly = false) {
    mergeErrorSaid.value = { text, key: mergeKey.value, ...(readOnly ? { standing: d.standing.value } : {}) };
  }
  function clearPublish() {
    publishErrorSaid.value = null;
    publishNoticeSaid.value = null;
  }

  /**
   * An action's outcome: both standings read again, then its sentence, keyed to the
   * standing as it then reads. `refresh` settles only once the PR standing holds a read
   * started after it (a poll overtaking it is waited for: `usePrStanding.refresh`), so the
   * key is never one about to be replaced; only a later change clears the sentence.
   * Disposed (the mode is gone) or another action running: nothing. True when done.
   * `startsCi`: a done action starts CI on GitHub (push, open, ready): checks are expected.
   */
  async function report(
    out: ActionOutcome,
    failKey: WorkspaceKey,
    say: (kind: "error" | "notice", text: string, readOnly?: boolean) => void,
    startsCi = false,
  ): Promise<boolean> {
    if (out.kind === "failed" && (out.message === "closed" || out.message === "busy")) return false;
    // GitHub registers the checks a few seconds after a push, an open or a ready.
    if (out.kind === "done" && startsCi) d.expectChecks();
    await d.refresh();
    if (out.kind === "done") d.prChanged?.();
    await nextTick();
    if (out.kind === "failed") say("error", tw(failKey, out.message));
    else if (out.kind === "stopped") say(out.reason === "up-to-date" ? "notice" : "error", tw(STOPPED_KEYS[out.reason]));
    else if (out.kind === "blocked" && block.value?.kind !== out.block.kind) {
      // The merge's own read saw a block the standing, read again, does not show (yet).
      const p = d.standing.value;
      // About this read: a later one (no block, or its own block line) replaces it.
      say("error", mergeBlockSentence(out.block, p.kind === "pr" ? p.base : ""), true);
    }
    return out.kind === "done";
  }

  async function onPush(anyway: boolean): Promise<void> {
    if (!d.snapshot.value || d.actions.busy.value) return;
    clearPublish();
    pushRefused.value = pushRefusal(refusalInput(anyway));
    if (pushRefused.value) return;
    await report(await d.actions.push(), "integration.pushFailed", sayPublish, true);
  }

  async function onCreate(): Promise<void> {
    const base = prBase.value;
    if (!base || formOffer.value !== "form" || d.actions.busy.value) return;
    clearPublish();
    const f = form.value;
    const out = await d.actions.createPr({ title: f.title.trim(), body: f.body, base, draft: f.draft, branch: d.branch() });
    if (await report(out, "integration.createFailed", sayPublish, true)) Object.assign(f, { title: "", body: "", draft: false, edited: false });
  }

  async function onReady(): Promise<void> {
    const p = d.standing.value;
    if (p.kind !== "pr" || p.state !== "draft" || d.actions.busy.value) return;
    clearPublish();
    await report(await d.actions.ready(p.number), "integration.readyFailed", sayPublish, true);
  }

  /** The user's own edits: title and body mark the form edited (the prefill stops), the draft box does not. */
  function setForm(patch: FormPatch): void {
    const path = d.taskPath();
    const f = forms.of(path);
    Object.assign(f, patch);
    if (patch.title !== undefined || patch.body !== undefined) {
      f.edited = true;
      edits.set(path, (edits.get(path) ?? 0) + 1);
    }
  }

  // Its own flag, not usePrDescription's `isGenerating`: that one is module-level, shared
  // by every mounted Integration mode and the classic panel, so it would show one task's
  // Generate running in another's form.
  const generating = ref(false);
  async function onGenerate(): Promise<void> {
    const plan = d.snapshot.value?.plan;
    const path = d.taskPath();
    if (!plan || generating.value) return;
    const f = forms.of(path);
    const replace = {
      title: tw("integration.generateReplaceTitle"),
      message: tw("integration.generateReplaceMessage"),
      confirmLabel: tw("integration.generateReplace"),
    };
    if (f.edited && !(await d.ask(replace))) return;
    clearPublish();
    const before = edits.get(path) ?? 0;
    generating.value = true;
    try {
      const r = await d.generate(d.repoPath(), d.branch(), plan.ref);
      // Typed while it ran: the user's text wins.
      if ((edits.get(path) ?? 0) !== before) return;
      if (r.title) f.title = r.title;
      if (r.body) f.body = r.body;
      const last = generated.get(path);
      generated.set(path, { title: r.title || last?.title || "", body: r.body || last?.body || "" });
      f.edited = true;
    } catch (e) {
      sayPublish("error", tw("integration.generateFailed", e instanceof Error ? e.message : String(e)));
    } finally {
      generating.value = false;
    }
  }

  async function onMerge(anyway: boolean): Promise<void> {
    const p = d.standing.value;
    if (!d.snapshot.value || p.kind !== "pr" || p.state !== "open" || block.value || d.actions.busy.value) return;
    mergeErrorSaid.value = null;
    mergeRefused.value = mergeRefusal(refusalInput(anyway));
    if (mergeRefused.value) return;
    const m = method.value;
    if (!(await d.ask(mergeConfirmMessage({ number: p.number, base: p.base, method: m })))) return;
    // The question may have been open a while: what it was asked about must still hold.
    if (!d.snapshot.value) return;
    mergeRefused.value = mergeRefusal(refusalInput(anyway));
    if (mergeRefused.value) return;
    const now = d.standing.value;
    if (now.kind !== "pr" || now.number !== p.number || now.state !== "open" || now.headOid !== p.headOid || block.value) {
      sayMerge(tw("integration.stopped.changed"));
      return;
    }
    const out = await d.actions.merge({ number: p.number, shownHead: p.headOid, method: m, checksStarting: d.checksStarting() });
    if (await report(out, "integration.mergeFailed", (_k, text, readOnly) => sayMerge(text, readOnly))) rememberMethod(d.repoPath(), m, d.storage);
  }

  // ── The form's prefill: from the branch's commits whenever it shows (or the local
  // HEAD, the task or its label changes) and the user has not typed in it. Only the
  // latest read lands.
  let prefillRun = 0;
  watch(
    [() => formOffer.value === "form", localHead, () => d.taskPath(), () => d.label()],
    async ([on]) => {
      const run = ++prefillRun;
      const plan = d.snapshot.value?.plan;
      const path = d.taskPath();
      const f = forms.of(path);
      if (!on || !plan || f.edited) return;
      let subjects: string[] = [];
      try {
        subjects = await d.readSubjects(path, plan.ref);
      } catch {
        /* unreadable: the label and an empty body */
      }
      if (run !== prefillRun || f.edited) return;
      Object.assign(f, prefill(subjects, d.label() || d.branch()));
    },
    { immediate: true },
  );

  return {
    push,
    prBase,
    block,
    mismatch,
    form,
    formOffer,
    writing,
    method,
    typed,
    generating,
    pushRefused,
    mergeRefused,
    publishError,
    publishNotice,
    mergeError,
    setForm,
    onPush,
    onCreate,
    onReady,
    onGenerate,
    onMerge,
  };
}
