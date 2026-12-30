// useIdentityFact.ts — the commits of a task that are not by the project's identity, said before
// they are pushed, and the two remedies the user can click (v4 Integration mode, step 2).
//
// An agent in a terminal commits as git's config says. GitWand changes neither its commits nor
// the repository's config by itself: both remedies ask first.

import { computed, ref, shallowRef, watch, type Ref } from "vue";
import { settingsRevision } from "../composables/useSettings";
import { identityCommits, identityRewrite, identityUseInRepo, type IdentityCommits } from "../utils/backend-integration";
import { tw, twCount } from "../utils/workspaceStrings";
import { isDetached, pushRefusal, refusalSentence, type AgentState } from "./integrationRefusal";
import type { IntegrationActions } from "./useIntegrationActions";
import type { ConfirmOptions } from "./useIntegrationFlow";
import type { IntegrationSnapshot } from "./useIntegrationState";

export interface IdentityFact {
  line: string;
  /** Who the commits would be by. */
  name: string;
  /** The branch was never pushed: its commits can be made again. */
  rewrite: boolean;
  /** The repository's config does not name this identity yet. */
  use: boolean;
}

export interface IdentityFactDeps {
  taskPath(): string;
  shown: Readonly<Ref<boolean>>;
  snapshot: Readonly<Ref<IntegrationSnapshot | null>>;
  agentState(): AgentState;
  actions: Pick<IntegrationActions, "busy" | "identity">;
  ask(o: ConfirmOptions): Promise<boolean>;
  refresh(): Promise<unknown>;
  read?: typeof identityCommits;
  rewrite?: typeof identityRewrite;
  useInRepo?: typeof identityUseInRepo;
}

export function useIdentityFact(d: IdentityFactDeps) {
  const read = d.read ?? identityCommits;
  const found = shallowRef<IdentityCommits | null>(null);
  const error = ref("");

  /** What the commits are read from: nothing to read when the task adds none to its target. */
  const range = computed(() => {
    const s = d.snapshot.value;
    if (!s?.plan || !s.standing?.headOid || s.ownTarget || s.standing.ahead === 0) return null;
    return { path: d.taskPath(), base: s.plan.ref, head: s.standing.headOid };
  });

  let run = 0;
  async function load(): Promise<void> {
    const mine = ++run;
    const r = range.value;
    if (!r || !d.shown.value) {
      if (!r) found.value = null;
      return;
    }
    let next: IdentityCommits | null = null;
    try {
      next = await read(r.path, r.base);
    } catch {
      /* unreadable: nothing is claimed about these commits */
    }
    if (mine === run) found.value = next;
  }
  // The status too: a push moves it, not the head. The settings: another identity was chosen.
  watch([() => JSON.stringify(range.value), () => d.snapshot.value?.status, d.shown, settingsRevision], () => void load(), { immediate: true });
  watch(() => d.taskPath(), () => ((found.value = null), (error.value = "")), { flush: "sync" });

  const fact = computed<IdentityFact | null>(() => {
    const f = found.value;
    if (!f || f.count === 0) return null;
    return {
      line: twCount(f.count, "integration.identityOne", "integration.identityOther", `${f.name} <${f.email}>`),
      name: f.name,
      rewrite: !f.published,
      use: !f.inRepo,
    };
  });

  /** Asks, checks that what was asked about still holds, then acts and reads again. */
  async function act(question: ConfirmOptions, body: () => Promise<unknown>): Promise<void> {
    if (d.actions.busy.value) return;
    error.value = "";
    const path = d.taskPath();
    if (!(await d.ask(question)) || path !== d.taskPath()) return;
    const out = await d.actions.identity(body);
    if (out.kind === "failed" && (out.message === "closed" || out.message === "busy")) return;
    await d.refresh();
    await load();
    if (out.kind === "failed" && path === d.taskPath()) error.value = tw("integration.identityFailed", out.message);
  }

  /** The repository is in the middle of something, or an agent may be committing. */
  function refused(): string {
    const s = d.snapshot.value;
    if (!s) return "";
    const why = pushRefusal({ state: s.repoState.state, detached: isDetached(s.status.branch), agent: d.agentState(), anyway: true });
    return refusalSentence(why, "integration.identityAgentWorking");
  }

  async function onRewrite(): Promise<void> {
    const r = range.value;
    const f = found.value;
    if (!r || !f || f.published) return;
    if ((error.value = refused())) return;
    const question = {
      title: tw("integration.identityRewriteTitle"),
      message: tw("integration.identityRewriteMessage", `${f.name} <${f.email}>`),
      confirmLabel: tw("integration.identityRewriteConfirm"),
    };
    await act(question, async () => {
      const why = refused();
      if (why) throw new Error(why);
      // From the head the question was about: git refuses a branch that moved.
      await (d.rewrite ?? identityRewrite)(r.path, r.base, r.head);
    });
  }

  async function onUse(): Promise<void> {
    const f = found.value;
    const path = d.taskPath();
    if (!f) return;
    const question = {
      title: tw("integration.identityUseTitle"),
      message: tw("integration.identityUseMessage", `${f.name} <${f.email}>`),
      confirmLabel: tw("integration.identityUseConfirm"),
    };
    await act(question, () => (d.useInRepo ?? identityUseInRepo)(path));
  }

  return { fact, error, onRewrite, onUse };
}
