<script setup lang="ts">
/**
 * IntegrationMode — a task's third mode (v4): bring the task up to date with
 * its target, then follow its pull request and CI. One column of three steps:
 *
 * 1. Update from the target: where the task stands (behind / ahead, the merge
 *    predicted), the refusals, the update and its result; during a merge in
 *    progress, the residual view (IntegrationResidual). The state comes from
 *    git (`useIntegrationState`), never from what an update returned.
 * 2. Push the branch, and the branch's PR: its line, Ready for review, or the
 *    form that opens one (IntegrationPublish).
 * 3. The PR's CI and Merge, or why it cannot be merged; once merged, Archive
 *    the task (IntegrationMerge). The PR comes from `usePrStanding` (GitHub
 *    only); what a click does is `useIntegrationFlow`'s, over the actions of
 *    `useIntegrationActions` (which re-read before acting).
 *
 * With the workspace's send service provided (`AGENT_SEND_KEY`), step 3 sends a
 * failing CI to the task's agent and step 2 asks it to open the PR; each step
 * shows its own failure line, cleared by its next send.
 *
 * With the Action service provided (`ACTION_RUN_KEY`), the residual offers "Give
 * the rest to the agent…" (the built-in resolve-conflicts, through the launch
 * form). While a run of it is active in the task (`RUN_ACTIVITY_KEY`, D15) the
 * residual is locked; when the lock lifts, whatever ended the run, the residual
 * is read again from disk and the state refreshed.
 *
 * Mounted like FilesMode (lazy, once its task first shows Integration, then
 * kept): hidden, it reads nothing and polls nothing; shown, everything is read
 * again. Nothing in the main chunk imports it.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, toRef, useId, watch } from "vue";
import IntegrationResidual from "./IntegrationResidual.vue";
import IntegrationPublish from "./IntegrationPublish.vue";
import IntegrationMerge from "./IntegrationMerge.vue";
import IntegrationStanding from "./IntegrationStanding.vue";
import type { TreeWatcher } from "../composables/useLazyRepoTree";
import { useGitWand } from "../composables/useGitWand";
import { gitRemoteInfo } from "../utils/backend";
import { ghBranchPr, ghPrChecks, ghPrDetail, openExternalUrl } from "../utils/backend-pr";
import { usePrDescription } from "../composables/usePrDescription";
import { useAIProvider } from "../composables/useAIProvider";
import { useRepoAdmission } from "../composables/useRepoAdmission";
import { focusIsNowhere } from "../utils/focusVisible";
import { getTemplateLang } from "../composables/useAiTemplates";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { isDetached, isDirty, otherOperation, refusalSentence, updateRefusal, type AgentState, type Refusal } from "./integrationRefusal";
import { readSubjects } from "./prDraft";
import { backendIntegrationActionDeps, createIntegrationActions } from "./useIntegrationActions";
import { createIntegrationFlow, type ConfirmOptions } from "./useIntegrationFlow";
import "./integrationSteps.css";
import { stepStates, type Step1Fact } from "./integrationChrome";
import { useIdentityFact } from "./useIdentityFact";
import { useGatedWatcher } from "./useGatedWatcher";
import { useIntegrationState } from "./useIntegrationState";
import { ASK_MEETING_KEY, meetingFileText, type MeetingFile } from "./taskMeeting";
import type { TaskEncounters } from "./taskPairs";
import { createPrStanding, standingMark } from "./usePrStanding";
import { branchPublished } from "./pushStanding";
import { notifyPrChanged } from "./prPaneSignal";
import { AGENT_SEND_KEY } from "./agentSend";
import { ACTION_RUN_KEY } from "./actionRun";
import { RUN_ACTIVITY_KEY, isResidualLock } from "./runActivity";
import { ciFailureText, openPrText } from "./agentWorkText";
import { needsChoiceText } from "../utils/conflictSettled";
import { backendResidualDeps, createResidual } from "./useResidual";
import { backendTaskUpdateDeps, createTaskUpdate, type UpdateResult } from "./useTaskUpdate";

const props = defineProps<{
  /** The task's worktree (or checkout) path: where git is read and the merge runs. */
  taskPath: string;
  /** The repository the task belongs to: where the forge is asked about the PR. */
  repoPath: string;
  /** The task's branch: the PR's head. */
  branch: string;
  /** Integration mode is the one on screen. While hidden nothing is read or polled. */
  shown: boolean;
  /** The workspace watcher (it follows the task on screen; it may change or arrive after mount). */
  watcher: TreeWatcher | null;
  /** Agents in this task's tabs: working refuses the update, unknown asks first. */
  agentState: AgentState;
  /** Opened from where the focus was lost: the view takes it, then says so (`focused`). */
  takeFocus?: boolean;
  /** The task's label: the PR title when the branch adds several commits (the branch by default). */
  label?: string;
  /** The other tasks this one will conflict with. */
  encounters?: TaskEncounters | null;
}>();

const emit = defineEmits<{
  /** The update is refused on uncommitted changes: show Files mode (its commit section). */
  "show-files": [];
  "open-in-editor": [path: string];
  /** Another task of the repository, in this mode. */
  "show-task": [path: string];
  /** The PR is merged and the user asked to archive the task. */
  archive: [];
  /** What is read of the PR differs from the last read (opened, merged, its checks). */
  "pr-moved": [];
  /** `takeFocus` is settled: the focus was taken, or somebody else has it. */
  focused: [];
}>();

const metId = useId();
const taskPath = toRef(props, "taskPath");
const shown = toRef(props, "shown");

// ── The pieces: one conflict session per mounted mode, shared by the update
// (its apply) and the residual (the decisions after it).
const session = useGitWand({ rememberFolders: false, snapshotOnSave: false });
const updater = createTaskUpdate(() => props.taskPath, backendTaskUpdateDeps(session));
// useIntegrationState takes the watcher as it is at call time: this always-open
// pass-through follows the prop (it may arrive after mount, or change). Gating
// on `shown` is the state's own.
const followedWatcher = useGatedWatcher(toRef(props, "watcher"), ref(true));
const state = useIntegrationState(taskPath, followedWatcher, { active: shown, suspended: updater.running }, { ask: inject(ASK_MEETING_KEY, null) });
const snapshot = state.snapshot;

const askConfirm = inject<((o: ConfirmOptions) => Promise<boolean>) | null>("askConfirm", null);
// The shell's dialog holds one question at a time (a new one answers the open one "no").
const askConfirmBusy = inject<(() => boolean) | null>("askConfirmBusy", null);
/** Another question open, or no provider: not asked means "no". */
const ask = async (o: ConfirmOptions) => (!askConfirm || askConfirmBusy?.() ? false : !!(await askConfirm(o)));

const residual = createResidual(
  () => props.taskPath,
  backendResidualDeps(session, {
    confirm: ask,
    // Neither waits for `residual.sync` (it runs in the residual's queue: it would wait for itself).
    // Finish / Abort move HEAD: the whole state. A decision moves the index and files only.
    refresh: () => state.refresh(),
    refreshSnapshot: () => state.refreshSnapshot(),
  }),
);

/** The task's HEAD: undefined until the state is read, null when unknown (see `localHead` of usePrStanding). */
function localHead(): string | null | undefined {
  const s = snapshot.value;
  if (!s) return undefined;
  return (s.standing ? s.standing.headOid : s.head) ?? null;
}

const { blockOf } = useRepoAdmission();
const pr = createPrStanding({
  repoPath: () => props.repoPath,
  branch: () => props.branch,
  shown,
  blocked: () => blockOf(props.repoPath) !== null,
  isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
  branchPr: ghBranchPr,
  checks: ghPrChecks,
  localHead,
  published: async () => {
    const s = snapshot.value?.status;
    return s ? branchPublished(props.taskPath, s) : null;
  },
  detail: ghPrDetail,
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  hidden: () => document.hidden,
  events: window,
});

// ── Step 1: what the state says.
const merging = computed(() => snapshot.value?.repoState.state === "merge");
const otherOp = computed(() => (snapshot.value ? otherOperation(snapshot.value.repoState.state) : null));
/** Git's conflicted set, never the session's: a file the session dropped may still be unmerged. */
const canFinish = computed(() => merging.value && snapshot.value!.status.conflicted.length === 0);

// The residual follows git's conflicted set whenever the state is read again
// during a merge (not while an update runs: it drives the session itself).
watch(snapshot, (s) => {
  if (!s || updater.running.value || s.repoState.state !== "merge" || !s.target || s.ownTarget) return;
  void residual.sync(s.status.conflicted);
});

/** The residual view, during a merge. */
const residualRef = ref<{ editing: string | null; typed: string | null } | null>(null);
/** The conflicted files with a decision, or text being typed, that is on screen only. */
const withDecided = (path?: string | null) => [...new Set([...residual.unsaved.value, ...(path ? [path] : [])])];
const unsavedFiles = computed(() => withDecided(residualRef.value?.editing));

// ── The residual lock (D15): an active run of resolve-conflicts in this task.
const activity = inject(RUN_ACTIVITY_KEY, null);
const residualLocked = computed(() => isResidualLock(activity?.activeOrigin(props.taskPath) ?? null));
// The agent worked on the files: what the session holds is stale, read them all again.
// Hidden, nothing is read (the state's own refresh is not gated): done on the next show.
let reloadOnShow = false;
const reloadResidual = () => void residual.reload().then(() => state.refresh());
watch(residualLocked, (now, was) => {
  if (!was || now) return;
  // A lift seen while shown reloads now: a flag left by an earlier hidden lift is spent.
  reloadOnShow = !shown.value;
  if (shown.value) reloadResidual();
});
watch(shown, (on) => {
  // Locked again meanwhile: its next lift reloads.
  if (!on || !reloadOnShow || residualLocked.value) return;
  reloadOnShow = false;
  reloadResidual();
});

const standingLine = computed(() => {
  const st = snapshot.value?.standing;
  return st ? tw("integration.behindAhead", st.behind, st.ahead) : "";
});

/**
 * "Where the branch stands" beside the steps: only from a standing actually read against the
 * plan's target, and not while step 1 says something else (own target, another operation, a merge).
 */
/** Step 1 can say where the task stands against the plan's target (no own target, no operation, no merge). */
const standingShown = computed(() => !!(snapshot.value?.plan && !snapshot.value.ownTarget && !otherOp.value && !merging.value));
const whereShown = computed(() => standingShown.value && !!snapshot.value?.standing);
/** Its props, read once whereShown holds (the template needs no narrowing). */
const where = computed(() => {
  const s = snapshot.value;
  return whereShown.value && s?.plan && s.standing ? { target: s.plan.ref, ahead: s.standing.ahead, behind: s.standing.behind } : null;
});

const predictionLine = computed(() => {
  const p = state.prediction.value;
  if (!p) return "";
  switch (p.kind) {
    case "up-to-date":
      return tw("integration.upToDate");
    case "pending":
      return tw("integration.predicting");
    case "clean":
      return tw("integration.predictClean");
    case "failed":
      return tw("integration.predictFailed", p.message);
    case "merge-driver":
      return tw("integration.predictDriver");
    case "conflicts": {
      const parts = twJoin([
        p.auto > 0 ? twCount(p.auto, "integration.predictAutoOne", "integration.predictAutoOther") : "",
        p.manual > 0 ? twCount(p.manual, "integration.predictManualOne", "integration.predictManualOther") : "",
      ]);
      const head = twCount(p.files, "integration.predictConflictsOne", "integration.predictConflictsOther");
      return parts ? `${head}${tw("integration.sepDash")}${parts}` : head;
    }
  }
  return "";
});

/** Files listed under the prediction, and under the other tasks; the rest is counted. */
const PREDICTED_SHOWN = 5;
const personFirst = (files: readonly MeetingFile[]) => [...files.filter((f) => f.toDecide > 0), ...files.filter((f) => f.toDecide === 0)];
/** The files predicted to conflict, those that need a person first. */
const predicted = computed(() => {
  const p = state.prediction.value;
  const list = p?.kind === "conflicts" ? (p.list ?? []) : [];
  const ordered = personFirst(list);
  return { shown: ordered.slice(0, PREDICTED_SHOWN), more: Math.max(0, ordered.length - PREDICTED_SHOWN) };
});
/** Every task met is named; its files as long as there is room, the rest is counted. */
const met = computed(() => {
  let room = PREDICTED_SHOWN;
  return (props.encounters?.tasks ?? []).map(({ path, title, files }) => {
    const shown = personFirst(files).slice(0, room);
    room -= shown.length;
    return { path, title, shown, more: files.length - shown.length };
  });
});

// ── Step 1: the update.
const refusal = shallowRef<Refusal | null>(null);
const result = shallowRef<UpdateResult | null>(null);

const upToDate = computed(() => (snapshot.value?.standing?.behind ?? 0) <= 0);
const dirty = computed(() => (snapshot.value ? isDirty(snapshot.value.status) : false));
// A refusal says what stands in the way now: it goes when that changes.
watch([() => props.agentState, dirty], () => {
  refusal.value = null;
});
// A merge in progress shows the residual: an update's "updated" / "up to date" is over,
// but a failure that left the merge in progress (a hook refusing the merge commit, say)
// keeps its reason above it. Once the merge is over, so is everything the update said.
watch(merging, (on) => {
  if (!on || result.value?.kind !== "failed") result.value = null;
});
// "Updated" / "Already up to date" hold until the target moves on: once a state
// read after them says 0 behind, the next one above 0 clears them. A stale read
// still carrying the count from before the update keeps them.
let resultSeenZero = false;
watch(result, () => {
  resultSeenZero = false;
});
watch(snapshot, (s) => {
  const k = result.value?.kind;
  if ((k !== "updated" && k !== "up-to-date") || updater.running.value) return;
  const behind = s?.standing?.behind;
  if (behind === undefined) return;
  if (behind === 0) resultSeenZero = true;
  else if (resultSeenZero) result.value = null;
});

async function onUpdate(anyway = false) {
  const s = snapshot.value;
  if (!s?.plan || updater.running.value) return;
  result.value = null;
  // Checked here too (the update checks again from git): a refusal never reaches git.
  refusal.value = updateRefusal({
    state: s.repoState.state,
    detached: isDetached(s.status.branch),
    agent: props.agentState,
    dirty: isDirty(s.status),
    anyway,
  });
  if (refusal.value) return;
  const p = state.prediction.value;
  const out = await updater.update({
    plan: s.plan,
    agent: props.agentState,
    anyway,
    estimate: p?.kind === "conflicts" ? p.estimate : 0,
  });
  if (out.kind === "closed") return;
  // The state read after the update is what shows its outcome (the merge view, say).
  stateAtResult = snapshot.value;
  if (out.kind === "refused") {
    refusal.value = out.refusal;
    return;
  }
  result.value = out;
  if (out.kind === "updated") void pr.refresh();
}

const refusalLine = computed(() => refusalSentence(refusal.value, "integration.agentWorking"));

const resultLine = computed(() => {
  const r = result.value;
  if (!r) return "";
  switch (r.kind) {
    case "fetch-failed":
      return tw("integration.fetchFailed", r.remote, r.message);
    case "up-to-date":
      return tw("integration.alreadyUpToDate");
    case "updated":
      return twJoin([
        twCount(r.commits, "integration.updatedOne", "integration.updatedOther"),
        r.resolvedFiles > 0 ? twCount(r.resolvedFiles, "integration.resolvedOne", "integration.resolvedOther") : "",
      ]);
    case "failed":
      return tw("integration.failed", r.message);
    default:
      return ""; // a residual shows itself through the state
  }
});
/** The files only the user can settle: no count of conflicts left says it. */
const choiceLine = computed(() => needsChoiceText(session.files.value));
const resultFailed = computed(() => result.value?.kind === "fetch-failed" || result.value?.kind === "failed");

const runningLine = computed(() => {
  const remote = snapshot.value?.plan?.fetchRemote;
  return updater.stage.value === "fetching" && remote ? tw("integration.fetching", remote) : tw("integration.updating");
});

// ── Focus: an Update / Update anyway button that had the focus may leave the
// DOM (the refusal goes, the merge view replaces step 1): the focus then moves
// to the step's status line, or to the merge view's heading.
const statusEl = ref<HTMLElement | null>(null);
const mergeHeadingEl = ref<HTMLElement | null>(null);
const step1HeadingEl = ref<HTMLElement | null>(null);
/** The button that had the focus when clicked; null once its click has played out. */
let focusOwner: EventTarget | null = null;
/** The state when the update answered (undefined: no update since the click); settled once it changes. */
let stateAtResult: unknown = undefined;
function noteFocus(e: Event) {
  focusOwner = document.activeElement === e.currentTarget ? e.currentTarget : null;
  stateAtResult = undefined;
}
function onFocusIn(e: FocusEvent) {
  if (focusOwner && e.target !== focusOwner) focusOwner = null;
}
watch(
  [merging, () => updater.running.value, refusal, result, snapshot],
  () => {
    if (!focusOwner || !props.shown) return;
    if (focusIsNowhere()) {
      const target = merging.value ? mergeHeadingEl.value : statusEl.value;
      if (!target) return;
      target.focus();
      focusOwner = null;
      return;
    }
    // The click has played out (no update running, the state after it read):
    // a button still holding the focus keeps it, and nothing pulls it later.
    if (!updater.running.value && (stateAtResult === undefined || snapshot.value !== stateAtResult)) focusOwner = null;
  },
  { flush: "post" },
);
// Opened from the home, whose focused line is gone: the view itself (a named
// group) has the focus while it loads, then its first heading. Never taken from an element.
function takeFocus() {
  const root = rootRef.value;
  if (!props.takeFocus || !props.shown || !root) return;
  const free = focusIsNowhere() || document.activeElement === root;
  if (free) (step1HeadingEl.value ?? root).focus();
  if (!free || step1HeadingEl.value || snapshot.value || state.error.value) emit("focused");
}
onMounted(takeFocus);
watch([() => props.takeFocus, shown, snapshot, state.error], takeFocus, { flush: "post" });
// Hidden with the keyboard focus inside, it gives the focus up, as FilesMode
// does: WebKit does not reliably blur a `display: none` subtree.
const rootRef = ref<HTMLElement | null>(null);
watch(shown, (on) => {
  if (on) return;
  focusOwner = null;
  const el = document.activeElement as HTMLElement | null;
  if (el && rootRef.value?.contains(el)) el.blur();
});

// ── Steps 2 and 3: push, the PR, merge (what a click does is the flow's).
const standing = pr.standing;
// The first answer about a branch is not news: the rows read it on their own clock.
let lastMark: string | null = null;
watch(() => props.branch, () => (lastMark = null), { flush: "sync" });
watch(
  () => standingMark(standing.value),
  (mark) => {
    if (mark === null) return;
    if (lastMark !== null && mark !== lastMark) emit("pr-moved");
    lastMark = mark;
  },
  { immediate: true },
);
// A merged PR is not polled: a new local commit must read it again (it is no longer
// the task's), or "merged / Archive" would stay until a focus event. The first read of
// the state counts too (undefined to a head, or to null): the standing waits for it.
// Hidden: nothing (showing the mode reads at once).
watch(localHead, () => {
  if (shown.value) void pr.refresh();
});
const actions = createIntegrationActions(() => props.taskPath, () => props.repoPath, backendIntegrationActionDeps());
const describer = usePrDescription();
const ai = useAIProvider();
const flow = createIntegrationFlow({
  taskPath: () => props.taskPath,
  repoPath: () => props.repoPath,
  branch: () => props.branch,
  label: () => props.label ?? "",
  agentState: () => props.agentState,
  snapshot,
  standing,
  actions,
  ask,
  generate: (repoPath, head, base) => describer.generate(repoPath, head, base, { locale: getTemplateLang("pr", repoPath) }),
  readSubjects: (cwd, baseRef) => readSubjects(cwd, baseRef),
  refresh: () => Promise.allSettled([state.refresh(), pr.refresh()]),
  expectChecks: () => pr.expectChecks(),
  prChanged: () => notifyPrChanged(props.taskPath),
  checksStarting: () => pr.checksStarting(),
});
const { push, prBase, block, mismatch, form, formOffer, method, generating, pushRefused, mergeRefused, publishError, publishNotice, mergeError } = flow;

const identity = useIdentityFact({
  taskPath: () => props.taskPath,
  shown,
  snapshot,
  agentState: () => props.agentState,
  actions,
  ask,
  refresh: () => state.refresh(),
});
const { fact: identityFact, error: identityError } = identity;

// ── The steps' states (done / current / open / later): what the rail and the cards draw.
/**
 * What step 1 can say. A merge outside this task (no target, or into the target itself) is
 * "blocked", never "merging"; "up-to-date" only from a standing actually read.
 */
const step1Fact = computed<Step1Fact>(() => {
  const s = snapshot.value;
  if (!s) return "unknown";
  if (merging.value) return !s.target || s.ownTarget ? "blocked" : "merging";
  if (!s.plan || !s.standing || s.ownTarget || otherOp.value) return "blocked";
  return s.standing.behind > 0 ? "behind" : "up-to-date";
});
const steps = computed(() => stepStates({ step1: step1Fact.value, push: push.value, pr: standing.value }));

// Retry after the checks could not be read: the button says it is reading meanwhile.
const retrying = ref(false);
async function onRetry(): Promise<void> {
  if (retrying.value) return;
  retrying.value = true;
  try {
    await pr.refresh();
  } finally {
    retrying.value = false;
  }
}

// ── Send work to the task's agent (the service does the paste, the switch and the guard).
const agentSend = inject(AGENT_SEND_KEY, null);
/** Read in a computed: the reason follows the task's agent tabs appearing and exiting. */
const agent = computed(() => (agentSend ? { reason: agentSend.disabledReason(props.taskPath) } : null));
/** "Ask the agent to open the PR": also refused when the base is the branch itself ("into X" from X). */
const askAgent = computed(() =>
  agent.value
    ? { reason: agent.value.reason ?? (prBase.value !== null && prBase.value === props.branch ? tw("integration.askAgentSameBase") : null) }
    : null,
);
// ── Run an Action from the contextual button (the service opens the form, never starts directly).
const actionRun = inject(ACTION_RUN_KEY, null);
const fixCiPending = ref(false);
const actionRunState = computed(() => (actionRun ? { reason: actionRun.disabledReason(props.taskPath), pending: fixCiPending.value } : null));
/** The CI rollup on screen is failing. */
const ciFailing = () => standing.value.kind === "pr" && standing.value.ci?.kind === "failing";

const ciSendError = ref("");
const prSendError = ref("");
// A failure line goes with what it was about: the CI no longer failing, the offer changed (a PR opened, say).
watch(
  ciFailing,
  (failing) => {
    if (!failing) ciSendError.value = "";
  },
);
watch(formOffer, () => {
  prSendError.value = "";
});

/**
 * A send's failure line is set only while `stillHolds()` (what it was about is still on
 * screen): a late "failed" never brings back a line the watches above cleared. A click
 * the service would ignore (a send running) leaves the line as it is.
 */
async function sendToAgent(text: string, error: typeof ciSendError, stillHolds: () => boolean): Promise<void> {
  if (!agentSend || agentSend.busy()) return;
  error.value = "";
  const out = await agentSend.send(props.taskPath, text);
  if (out === "failed" && stillHolds()) error.value = tw("pr.send.failed");
}

function onSendCi(): void {
  const p = standing.value;
  if (p.kind !== "pr" || p.ci?.kind !== "failing") return;
  void sendToAgent(ciFailureText({ number: p.number, branch: props.branch, failed: p.ci.failed }), ciSendError, ciFailing);
}

async function onFixCiRun(): Promise<void> {
  const p = standing.value;
  if (!actionRun || fixCiPending.value || p.kind !== "pr" || p.ci?.kind !== "failing") return;
  if (actionRun.disabledReason(props.taskPath) !== null) return;
  fixCiPending.value = true;
  ciSendError.value = "";
  try {
    const refusal = await actionRun.runByKey(props.taskPath, "fix-ci", { prNumber: p.number, prUrl: p.url, failed: p.ci.failed });
    if (refusal && ciFailing()) ciSendError.value = refusal;
  } finally {
    fixCiPending.value = false;
  }
}

// ── Give the rest to the agent (step 1, during a merge).
const residualAgentPending = ref(false);
const residualAgentError = ref("");
const residualAgentRun = computed(() =>
  actionRun ? { reason: actionRun.disabledReason(props.taskPath), pending: residualAgentPending.value } : null,
);
// A refusal goes with the merge it was about.
watch(merging, (m) => {
  if (!m) residualAgentError.value = "";
});

async function onGiveToAgent(): Promise<void> {
  const s = snapshot.value;
  if (!actionRun || residualAgentPending.value || residualLocked.value || !s || s.repoState.state !== "merge") return;
  if (actionRun.disabledReason(props.taskPath) !== null) return;
  residualAgentPending.value = true;
  residualAgentError.value = "";
  try {
    // Hunk choices in a file with conflicts left live in the session only: the agent would not
    // see them, and the reload after its run drops them. Asked first; no answer launches nothing.
    const unsaved = unsavedFiles.value.length;
    if (unsaved > 0) {
      // Not asked is not declined: say why nothing started.
      if (!askConfirm || askConfirmBusy?.()) {
        residualAgentError.value = tw("integration.giveCannotAsk");
        return;
      }
      const ok = await ask({
        title: tw("integration.giveUnsavedTitle"),
        message: unsaved === 1 ? tw("integration.giveUnsavedOne") : tw("integration.giveUnsavedOther", unsaved),
        confirmLabel: tw("integration.giveUnsavedConfirm"),
        danger: true,
      });
      if (!ok || !merging.value || residualLocked.value) return;
    }
    // Read after the question: git's set may have moved while it was open.
    const conflicted = snapshot.value?.status.conflicted ?? s.status.conflicted;
    // The conflicted set as git reports it: the resolver does not read it again (R5).
    const refusal = await actionRun.runByKey(props.taskPath, "resolve-conflicts", { conflicted });
    if (refusal && merging.value) residualAgentError.value = refusal;
  } finally {
    residualAgentPending.value = false;
  }
}

function onAskPr(): void {
  const base = prBase.value;
  if (base === null || base === props.branch) return;
  const offer = formOffer.value;
  // The Draft box counts only where it is shown (the form), never when the push comes first.
  const draft = offer === "form" && form.value.draft;
  void sendToAgent(openPrText({ branch: props.branch, base, draft }), prSendError, () => formOffer.value === offer);
}

function openLink(url: string) {
  void openExternalUrl(url);
}

onBeforeUnmount(() => {
  updater.dispose();
  actions.dispose();
  pr.stop();
});

defineExpose({
  /** A new watch is up: read the state again (nothing while hidden). */
  catchUp(): void {
    state.catchUp();
  },
  /** Conflicted files whose decisions, or the text typed in them, exist on screen only. */
  unsavedFiles: () => unsavedFiles.value,
  /** A pull request's title or description is on screen only. */
  writingPr: () => flow.writing.value,
  /** What quitting would lose of both: decided or typed, not merely open or written by the AI. */
  lost: () => ({ files: withDecided(residualRef.value?.typed), prText: flow.typed.value }),
});
</script>

<template>
  <div ref="rootRef" v-show="shown" class="im" role="group" :aria-label="tw('modeIntegration')" tabindex="-1" :data-scope="taskPath" @focusin="onFocusIn">
    <header class="im__head">
      <span v-if="snapshot?.plan" class="im__target">{{ tw("integration.target", snapshot.plan.ref) }}</span>
    </header>

    <div class="im__body">
      <div class="im__steps">
        <!-- Step 1 -->
        <section
          class="im__step"
          :data-state="steps[0]"
          :aria-current="steps[0] === 'current' ? 'step' : undefined"
          :aria-labelledby="snapshot?.plan ? 'im-step1' : undefined"
        >
          <div class="im__rail" aria-hidden="true">
            <span class="im__dot"><svg v-if="steps[0] === 'done'" class="im__dot-check" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5l2.5 2.5L11 4.5" /></svg><template v-else>1</template></span>
            <span class="im__rail-line" />
          </div>
          <div class="im__card">
            <div class="im__step-head">
              <!-- No plan (no target yet, or none): the step's sentence stands alone. -->
              <h2 v-if="snapshot?.plan" id="im-step1" ref="step1HeadingEl" class="im__title" tabindex="-1">{{ tw("integration.step1", snapshot.plan.ref) }}<span v-if="steps[0] === 'done'" class="im__sr">{{ tw("integration.stepDone") }}</span></h2>
              <span v-if="standingShown" class="im__value">{{ standingLine }}</span>
            </div>
            <div class="im__step-body">
              <p v-if="state.error.value" class="im__alert" role="alert">{{ state.error.value }}</p>
              <p v-if="!snapshot" class="im__muted" role="status">{{ tw("integration.loading") }}</p>
              <!-- A merge with no target, or into the target itself (a conflicted pull): not this mode's to decide. -->
              <p v-else-if="merging && (!snapshot.target || snapshot.ownTarget)" class="im__muted">{{ tw("integration.mergeElsewhere") }}</p>
              <p v-else-if="!snapshot.target" class="im__muted">{{ tw("integration.noTarget") }}</p>
              <p v-else-if="snapshot.ownTarget" class="im__muted">{{ tw("integration.ownTarget") }}</p>
              <p v-else-if="otherOp" class="im__muted">{{ tw("integration.otherOp", tw(`integration.op.${otherOp}`)) }}</p>
              <template v-else-if="merging">
                <h3 ref="mergeHeadingEl" class="im__line im__subhead" tabindex="-1">{{ tw("integration.mergeInProgress") }}</h3>
                <p v-if="resultFailed" class="im__line im__alert" role="alert">{{ resultLine }}</p>
                <p v-if="choiceLine" class="im__line im__choice" role="status">{{ choiceLine }}</p>
                <IntegrationResidual
                  ref="residualRef"
                  :files="session.files.value"
                  :selected="session.selectedFile.value?.path ?? null"
                  :cwd="taskPath"
                  :can-finish="canFinish"
                  :busy="residual.busy.value"
                  :error="residual.error.value"
                  :unreadable="residual.unreadable.value"
                  :locked="residualLocked"
                  :agent-run="residualAgentRun"
                  @select="(p: string) => session.selectFile(p)"
                  @resolve="residual.acceptProposal"
                  @resolve-hunk="residual.resolveHunk"
                  @resolve-hunk-custom="residual.resolveHunkCustom"
                  @resolve-file-bulk="residual.resolveFileBulk"
                  @apply-file-memory="residual.applyMemory"
                  @resolve-tree-conflict="residual.resolveTree"
                  @keep-working-tree="residual.keepWorkingTree"
                  @reconstruct-conflict="residual.reconstruct"
                  @open-externally="(p: string) => emit('open-in-editor', p)"
                  @finish="residual.finish"
                  @abort="residual.abort"
                  @give-to-agent="void onGiveToAgent()"
                />
                <p v-if="residualAgentError" class="im__line im__alert" role="alert">{{ residualAgentError }}</p>
              </template>
              <template v-else-if="snapshot.plan">
                <p v-if="predictionLine" class="im__line">{{ predictionLine }}</p>
                <ul v-if="predicted.shown.length > 0" class="im__predicted" :aria-label="tw('meeting.list')">
                  <li v-for="f in predicted.shown" :key="f.path"><span class="im__predicted-path">{{ f.path }}</span> <span :class="f.toDecide > 0 ? 'im__warn' : 'im__muted'">{{ meetingFileText(f) }}</span></li>
                  <li v-if="predicted.more > 0" class="im__muted">{{ tw("meeting.more", predicted.more) }}</li>
                </ul>
                <template v-if="encounters">
                  <template v-if="met.length > 0">
                    <h4 :id="metId" class="im__line im__subhead">{{ tw("meeting.tasks") }}</h4>
                    <ul class="im__met" :aria-labelledby="metId">
                      <li v-for="other in met" :key="other.path">
                        <button type="button" class="im__met-task" @click="emit('show-task', other.path)">{{ other.title }}</button>
                        <ul class="im__predicted">
                          <li v-for="f in other.shown" :key="f.path"><span class="im__predicted-path">{{ f.path }}</span> <span :class="f.toDecide > 0 ? 'im__warn' : 'im__muted'">{{ meetingFileText(f) }}</span></li>
                          <li v-if="other.more > 0" class="im__muted">{{ tw("meeting.more", other.more) }}</li>
                        </ul>
                      </li>
                    </ul>
                  </template>
                  <p v-if="encounters.left > 0" class="im__muted">{{ twCount(encounters.left, "meeting.notComparedOne", "meeting.notComparedOther") }}</p>
                </template>
                <!-- Where the focus goes when the button that had it leaves (tabindex -1: not a tab stop). -->
                <div ref="statusEl" class="im__status" tabindex="-1">
                  <p v-if="refusalLine" class="im__line im__refusal" role="status">
                    {{ refusalLine }}
                    <button
                      v-if="refusal?.kind === 'agent-unknown'"
                      type="button"
                      class="btn ws-btn--secondary ws-btn--sm"
                      @click="(e: MouseEvent) => { noteFocus(e); void onUpdate(true); }"
                    >{{ tw("integration.updateAnyway") }}</button>
                    <button v-if="refusal?.kind === 'dirty'" type="button" class="btn ws-btn--link ws-btn--sm" @click="emit('show-files')">{{ tw("integration.openFiles") }}</button>
                  </p>
                  <p v-if="updater.running.value" class="im__line im__muted" role="status">{{ runningLine }}</p>
                  <p v-else-if="resultLine" class="im__line" :class="{ im__alert: resultFailed }" :role="resultFailed ? 'alert' : 'status'">{{ resultLine }}</p>
                </div>
                <div>
                  <button
                    type="button"
                    class="btn"
                    :class="[steps[0] === 'current' ? 'ws-btn--primary' : 'ws-btn--secondary', 'ws-btn--sm', 'im__update']"
                    :disabled="updater.running.value || (upToDate && !snapshot.plan.fetchRemote)"
                    @click="(e: MouseEvent) => { noteFocus(e); void onUpdate(false); }"
                  >{{ tw("integration.update", snapshot.plan.ref) }}</button>
                </div>
              </template>
            </div>
          </div>
        </section>

        <IntegrationPublish
          :step="steps[1]"
          :push="push"
          :dirty="dirty"
          :pr="standing"
          :target="snapshot?.target ?? null"
          :base="prBase"
          :form="form"
          :busy="actions.busy.value"
          :error="publishError"
          :notice="publishNotice"
          :refusal="pushRefused"
          :ai-available="ai.isAvailable.value"
          :generating="generating"
          :mismatch="mismatch"
          :agent="askAgent"
          :identity="identityFact"
          :identity-error="identityError"
          @rewrite-committer="identity.onRewrite"
          @use-identity="identity.onUse"
          :agent-error="prSendError"
          @update:form="flow.setForm"
          @push="(anyway: boolean) => void flow.onPush(anyway)"
          @create="flow.onCreate"
          @ready="flow.onReady"
          @generate="flow.onGenerate"
          @ask-pr="onAskPr"
          @show-files="emit('show-files')"
          @open="openLink"
        />
        <IntegrationMerge
          v-model:method="method"
          :step="steps[2]"
          :pr="standing"
          :block="block"
          :busy="actions.busy.value"
          :error="mergeError"
          :refusal="mergeRefused"
          :agent="agent"
          :agent-error="ciSendError"
          :action-run="actionRunState"
          @send-ci="onSendCi"
          @fix-ci-run="void onFixCiRun()"
          @merge="flow.onMerge(false)"
          @merge-anyway="flow.onMerge(true)"
          @archive="emit('archive')"
          @open="openLink"
          :retrying="retrying"
          @retry="onRetry"
        />
      </div>
      <IntegrationStanding v-if="where" :branch="branch" v-bind="where" />
    </div>
  </div>
</template>
