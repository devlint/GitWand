<script setup lang="ts">
/**
 * TaskCommitPanel — the commit section at the bottom of Files mode's left
 * pane: the task's uncommitted files split into Staged and Changes, a message,
 * and Commit. The commit goes through `useCommitPipeline`, the same gates as
 * the classic interface (fresh secrets scan, Commit Review decision and
 * trailer); this component only wires it to `useTaskCommit` and renders.
 *
 * With the workspace's send service provided (`AGENT_SEND_KEY`), the Commit
 * Review and secrets findings modals offer "Send to agent" (one finding, or
 * all): the text goes to the task's agent through the service; a send that
 * pasted closes the modal (and arms the review's re-review, as v3's "Fix with
 * agent" does); a failed one leaves it open with the failure line.
 *
 * Lazy like FilesMode, its only importer: nothing here may reach the main chunk.
 */
import { computed, defineAsyncComponent, inject, onBeforeUnmount, ref, toRef, watch } from "vue";
import type { RepoFileEntry } from "../composables/useGitRepo";
import { useCommitPipeline } from "../composables/useCommitPipeline";
import { useCommitMessage } from "../composables/useCommitMessage";
import { useAiPromptPresets } from "../composables/useAiPromptPresets";
import { getTemplateLang } from "../composables/useAiTemplates";
import { useSettings } from "../composables/useSettings";
import { useI18n } from "../composables/useI18n";
import { useLogs } from "../composables/useLogs";
import { COMMIT_SIGNATURE } from "../utils/commitSignature";
import { tw, twCount } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import { commitBlocker, setTaskDraftMessage, useTaskCommit, type CommitBlocker } from "./useTaskCommit";
import { useCommitter } from "./useCommitter";
import { buildReviewFixPrompt } from "../utils/reviewFixPrompt";
import type { ReviewFinding } from "../composables/usePrPreReview";
import type { SecretFinding } from "@gitwand/core";
import { AGENT_SEND_KEY } from "./agentSend";
import { secretsFixText } from "./agentWorkText";

const SecretsFindingsModal = defineAsyncComponent(() => import("../components/SecretsFindingsModal.vue"));
const CommitReviewModal = defineAsyncComponent(() => import("../components/CommitReviewModal.vue"));
const CommitReviewDecisionModal = defineAsyncComponent(() => import("../components/CommitReviewDecisionModal.vue"));

const props = defineProps<{
  taskPath: string;
  /** FilesMode's `repoFiles`: the task's git status as entries. */
  entries: RepoFileEntry[];
  /** A live tab of the task has an agent working: Commit asks first. */
  agentWorking: boolean;
  /** Folded; kept by FilesMode (one per task) so it survives switching between Changes and All files. */
  collapsed: boolean;
}>();

const emit = defineEmits<{
  /** Something changed the status: FilesMode reads it (and the changes) again. */
  refresh: [];
  "open-file": [path: string];
  "update:collapsed": [collapsed: boolean];
}>();

const { t, locale } = useI18n();
const { settings } = useSettings();
const { pushLog } = useLogs();

// ── The panel's own message line: the error log alone (Settings) is not where
// someone committing looks. An error stays until the next action; an info
// line (a clean review) goes by itself. Keyed by task, like the draft.
const NOTICE_INFO_MS = 8000;
const notice = ref<{ cwd: string; level: "error" | "info"; message: string } | null>(null);
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
function clearNotice() {
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  notice.value = null;
}
function report(level: "error" | "info", message: string) {
  pushLog(level, message);
  clearNotice();
  notice.value = { cwd: props.taskPath, level, message };
  if (level === "info") noticeTimer = setTimeout(clearNotice, NOTICE_INFO_MS);
}
onBeforeUnmount(clearNotice);
const shownNotice = computed(() => (notice.value?.cwd === props.taskPath ? notice.value : null));
type Confirm = (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
// No dialog provider: answer "no", so a gate never lets a commit through unasked.
const askConfirm = inject<Confirm | null>("askConfirm", null) ?? (async () => false);

const taskPath = toRef(props, "taskPath");
const taskCommit = useTaskCommit(taskPath, {
  refresh: () => emit("refresh"),
  confirm: askConfirm,
  onError: (msg) => report("error", msg),
});

const staged = computed(() => props.entries.filter((e) => e.section === "staged"));
const changes = computed(() => props.entries.filter((e) => e.section === "unstaged" || e.section === "untracked"));
const conflicted = computed(() => props.entries.filter((e) => e.section === "conflicted").length);
const fileCount = computed(() => new Set(props.entries.map((e) => e.path)).size);
const stagedFingerprint = computed(() =>
  staged.value
    .map((e) => `${e.path}:${e.status}`)
    .sort()
    .join("\n"),
);

const committer = useCommitter(taskPath, stagedFingerprint);

const BLOCKER_KEY: Record<Exclude<CommitBlocker, null>, WorkspaceKey> = {
  nothingStaged: "filesCommitBlockedNothingStaged",
  noSummary: "filesCommitBlockedNoSummary",
  committing: "filesCommitBlockedCommitting",
  conflicts: "filesCommitBlockedConflicts",
};

/** Why a commit cannot be made now, the attempt in flight aside. */
const readyBlocker = () =>
  commitBlocker({
    staged: staged.value.length,
    conflicted: conflicted.value,
    summary: taskCommit.summary.value,
    committing: taskCommit.committing.value,
  });

/**
 * The commit at the end of every gate path, the findings modal's "Commit
 * anyway" included: it re-checks what the button checks, since the state may
 * have changed (or never been met) since the click.
 */
function commitTask(cwd: string, trailers: string): Promise<boolean> {
  // Only the task this panel shows: a decision clicked after the path changed commits nothing.
  if (cwd !== props.taskPath) return Promise.resolve(false);
  const reason = readyBlocker();
  if (reason) {
    report("error", tw(BLOCKER_KEY[reason]));
    return Promise.resolve(false);
  }
  return taskCommit.commit(trailers);
}

const pipeline = useCommitPipeline({
  cwd: () => props.taskPath,
  stagedCount: () => staged.value.length,
  commit: commitTask,
  confirm: askConfirm,
  onError: (msg) => report("error", msg),
  onReviewClean: () => report("info", t("commitReview.summaryClean")),
  settings,
  locale,
  t,
});
const { secretsScanner, commitReview } = pipeline;
const { showSecretsModal, showReviewModal, showDecisionModal } = pipeline;

// Same form as App.vue's watcher: multi-source, so each source is compared by
// value (a single getter returning a fresh array would fire on every re-run).
watch([() => props.taskPath, stagedFingerprint], () => pipeline.onStagedSetChanged(), { immediate: true });
watch(taskPath, () => pipeline.resetDecision());

// ── Commit.
/** From the click until the pipeline returns (the secrets scan, its confirm): no second request. */
const requesting = ref(false);
/** A commit attempt is under way (its questions, the gate, git): the index must hold still. */
const attemptRunning = computed(() => taskCommit.committing.value || requesting.value || pipeline.busy.value);
const blocker = computed<CommitBlocker>(() =>
  commitBlocker({
    staged: staged.value.length,
    conflicted: conflicted.value,
    summary: taskCommit.summary.value,
    committing: attemptRunning.value,
  }),
);
const blockerText = computed(() => (blocker.value ? tw(BLOCKER_KEY[blocker.value]) : ""));

/** An agent working in the task: the commit is a snapshot of a moving tree, say so first. */
async function agentWorkingAccepted(): Promise<boolean> {
  if (!props.agentWorking) return true;
  return askConfirm({
    title: tw("filesCommitAgentWorkingTitle"),
    message: tw("filesCommitAgentWorking"),
    confirmLabel: tw("filesCommitButton"),
  });
}

async function onCommit() {
  if (blocker.value) return;
  clearNotice();
  requesting.value = true;
  try {
    if (!(await agentWorkingAccepted())) return;
    await pipeline.request("");
  } finally {
    requesting.value = false;
  }
}

/** The findings modal's "Commit anyway": the same agent question as the button (declined: the modal stays). */
async function onSecretsCommitAnyway() {
  clearNotice();
  if (!(await agentWorkingAccepted())) return;
  pipeline.secretsCommitAnyway();
}

function onMessageKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    // Ours alone: nothing above (the editor's shortcuts) acts on it.
    e.preventDefault();
    e.stopPropagation();
    void onCommit();
  }
}

// ── AI message, as the classic form (RepoSidebar.onGenerateCommitMessage).
const commitMessage = useCommitMessage();
const { activePreset } = useAiPromptPresets(() => props.taskPath);
const generating = computed(
  () => commitMessage.isGenerating.value && commitMessage.generatingCwd.value === props.taskPath,
);

async function onGenerate() {
  if (generating.value) return;
  const cwd = props.taskPath;
  clearNotice();
  try {
    const msg = await commitMessage.generate(cwd, {
      locale: getTemplateLang("commit", cwd),
      systemPromptOverride: activePreset.value?.systemPrompt,
    });
    const [summary, ...rest] = msg.split("\n");
    let body = rest.join("\n").trim();
    if (settings.value.commitSignature !== false) body = body ? `${body}\n\n${COMMIT_SIGNATURE}` : COMMIT_SIGNATURE;
    setTaskDraftMessage(cwd, summary.trim(), body);
  } catch (err) {
    const message = commitMessage.lastError.value ?? (err instanceof Error ? err.message : String(err));
    // The answer may come after a switch: the line belongs to the task it was asked for.
    pushLog("error", message);
    clearNotice();
    notice.value = { cwd, level: "error", message };
  }
}

// ── Rows.
const STATUS_LETTER: Record<RepoFileEntry["status"], "A" | "M" | "D" | "R"> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
};
const STATUS_KEY: Record<"A" | "M" | "D" | "R", WorkspaceKey> = {
  A: "filesModeStatusA",
  M: "filesModeStatusM",
  D: "filesModeStatusD",
  R: "filesModeStatusR",
};
const fileName = (path: string) => path.split("/").pop() ?? path;
const folder = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};

function discard(sectionKey: "staged" | "changes", paths: string[]) {
  clearNotice();
  void taskCommit.discard(props.entries, sectionKey, paths);
}
function stage(paths: string[]) {
  clearNotice();
  void taskCommit.stage(paths);
}
function unstage(paths: string[]) {
  clearNotice();
  void taskCommit.unstage(paths);
}
function reviewStaged() {
  clearNotice();
  void pipeline.reviewStaged();
}

// ── Modals.
function onJump(id: string) {
  const finding = commitReview.findings.value.find((f) => f.id === id);
  if (!finding) return;
  showReviewModal.value = false;
  emit("open-file", finding.path);
}

// ── Send findings to the task's agent (the service does the paste, the switch and the guard).
const agentSend = inject(AGENT_SEND_KEY, null);
const reviewSendError = ref("");
const secretsSendError = ref("");
// A failure line goes with its modal: closed (or another task shown), it is gone.
watch(showReviewModal, (open) => {
  if (!open) reviewSendError.value = "";
});
watch(showSecretsModal, (open) => {
  if (!open) secretsSendError.value = "";
});
watch(taskPath, () => {
  reviewSendError.value = "";
  secretsSendError.value = "";
});

/** Read in a computed: the reason follows the task's agent tabs appearing and exiting. */
function agentSendProp(error: () => string) {
  return computed(() =>
    agentSend
      ? {
          one: tw("commit.send.one"),
          all: tw("commit.send.all"),
          titleOne: tw("commit.send.oneTitle"),
          titleAll: tw("commit.send.allTitle"),
          reason: agentSend.disabledReason(props.taskPath),
          error: error(),
        }
      : null,
  );
}
const reviewAgentSend = agentSendProp(() => reviewSendError.value);
const secretsAgentSend = agentSendProp(() => secretsSendError.value);

/**
 * One send from a modal. A click the service would ignore (a send running) leaves
 * the line as it is. A paste runs `onPasted` whatever became of the modal (the
 * agent has the text); closing it or marking it failed happens only while it is
 * still open on the same task: a late answer never touches a modal it was not about.
 */
async function sendFromModal(
  text: string,
  open: typeof showReviewModal,
  error: typeof reviewSendError,
  onPasted: () => void,
): Promise<void> {
  if (!agentSend || agentSend.busy() || text === "") return;
  const cwd = props.taskPath;
  error.value = "";
  const out = await agentSend.send(cwd, text);
  if (out === "pasted") onPasted();
  if (cwd !== props.taskPath || !open.value) return;
  if (out === "pasted") open.value = false;
  else if (out === "failed") error.value = tw("pr.send.failed");
}

function onReviewSend(finding: ReviewFinding | null) {
  const chosen = finding === null ? commitReview.findings.value : [finding];
  if (chosen.length === 0) return;
  void sendFromModal(buildReviewFixPrompt(chosen), showReviewModal, reviewSendError, () => commitReview.armReReview());
}

function onSecretsSend(finding: SecretFinding | null) {
  const chosen = finding === null ? secretsScanner.activeFindings.value : [finding];
  if (chosen.length === 0) return;
  // Nothing is committed: the commit stays the user's, through the gate.
  void sendFromModal(secretsFixText(chosen), showSecretsModal, secretsSendError, () => {});
}

const reviewBadgeTooltip = computed(() => {
  const base = t("commitReview.badgeTooltip", commitReview.findings.value.length);
  if (!commitReview.iterations.value) return base;
  return `${base} · ${t("commitReview.iterations", commitReview.iterations.value)} · ${t("commitReview.coverage", commitReview.coverage.value)}`;
});
</script>

<template>
  <section class="tcp" :class="{ 'tcp--collapsed': collapsed }" :aria-label="tw('filesCommitTitle')">
    <button
      type="button"
      class="tcp__head"
      :aria-expanded="!collapsed"
      :aria-label="collapsed ? tw('filesCommitExpand') : tw('filesCommitCollapse')"
      @click="emit('update:collapsed', !collapsed)"
    >
      <span class="tcp__chevron" aria-hidden="true">{{ collapsed ? "▸" : "▾" }}</span>
      <span class="tcp__title">{{ tw("filesCommitTitle") }}</span>
      <span class="tcp__count">{{ twCount(fileCount, "filesModeCountOne", "filesModeCountOther") }}</span>
    </button>

    <div v-if="!collapsed" class="tcp__body">
      <div class="tcp__lists">
        <p v-if="fileCount === 0" class="tcp__empty">{{ tw("filesCommitNothing") }}</p>
        <template v-for="section in (['staged', 'changes'] as const)" :key="section">
          <div
            v-if="(section === 'staged' ? staged : changes).length"
            class="tcp__section"
            :data-section="section"
          >
            <div class="tcp__section-head">
              <span class="tcp__section-title">
                {{ section === "staged" ? tw("filesCommitStaged") : tw("filesCommitChanges") }}
                <span class="tcp__section-count">{{ (section === "staged" ? staged : changes).length }}</span>
              </span>
              <!-- Icons with a tooltip: the words did not fit the list's width beside the title. -->
              <span class="tcp__section-actions">
                <button
                  type="button"
                  class="tcp__tool tcp__tool--danger"
                  data-action="discard-all"
                  :disabled="attemptRunning"
                  :aria-label="tw('filesCommitDiscardAll')"
                  v-tooltip="tw('filesCommitDiscardAll')"
                  @click="discard(section, (section === 'staged' ? staged : changes).map((e) => e.path))"
                ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6" /><path d="M21 17a9 9 0 0 0-15-6.7L3 13" /></svg></button>
                <button
                  v-if="section === 'staged'"
                  type="button"
                  class="tcp__tool"
                  data-action="unstage-all"
                  :disabled="attemptRunning"
                  :aria-label="tw('filesCommitUnstageAll')"
                  v-tooltip="tw('filesCommitUnstageAll')"
                  @click="unstage(staged.map((e) => e.path))"
                ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /></svg></button>
                <button
                  v-else
                  type="button"
                  class="tcp__tool tcp__tool--accent"
                  data-action="stage-all"
                  :disabled="attemptRunning"
                  :aria-label="tw('filesCommitStageAll')"
                  v-tooltip="tw('filesCommitStageAll')"
                  @click="stage(changes.map((e) => e.path))"
                ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg></button>
              </span>
            </div>
            <ul class="tcp__rows">
              <li
                v-for="e in (section === 'staged' ? staged : changes)"
                :key="`${e.section}:${e.path}`"
                class="tcp__row"
                :data-path="e.path"
              >
                <button type="button" class="tcp__open" :title="e.path" @click="emit('open-file', e.path)">
                  <span class="tcp__status" :data-status="STATUS_LETTER[e.status]" :title="tw(STATUS_KEY[STATUS_LETTER[e.status]])">{{ STATUS_LETTER[e.status] }}</span>
                  <span class="tcp__name">{{ fileName(e.path) }}</span>
                  <span class="tcp__folder">{{ folder(e.path) }}</span>
                </button>
                <span class="tcp__row-actions">
                  <button
                    type="button"
                    class="tcp__icon tcp__icon--danger"
                    data-action="discard"
                    :disabled="attemptRunning"
                    :aria-label="tw('filesCommitDiscard', e.path)"
                    v-tooltip="tw('filesCommitDiscard', e.path)"
                    @click="discard(section, [e.path])"
                  ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6" /><path d="M21 17a9 9 0 0 0-15-6.7L3 13" /></svg></button>
                  <button
                    v-if="section === 'staged'"
                    type="button"
                    class="tcp__icon"
                    data-action="unstage"
                    :disabled="attemptRunning"
                    :aria-label="tw('filesCommitUnstage', e.path)"
                    v-tooltip="tw('filesCommitUnstage', e.path)"
                    @click="unstage([e.path])"
                  ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /></svg></button>
                  <button
                    v-else
                    type="button"
                    class="tcp__icon"
                    data-action="stage"
                    :disabled="attemptRunning"
                    :aria-label="tw('filesCommitStage', e.path)"
                    v-tooltip="tw('filesCommitStage', e.path)"
                    @click="stage([e.path])"
                  ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg></button>
                </span>
              </li>
            </ul>
          </div>
        </template>
      </div>

      <div class="tcp__form">
        <input
          v-model="taskCommit.summary.value"
          class="tcp__summary"
          type="text"
          :placeholder="tw('filesCommitSummary')"
          :aria-label="tw('filesCommitSummary')"
          :readonly="taskCommit.committing.value"
          @keydown="onMessageKeydown"
        >
        <textarea
          v-model="taskCommit.description.value"
          class="tcp__description"
          rows="3"
          :placeholder="tw('filesCommitDescription')"
          :aria-label="tw('filesCommitDescription')"
          :readonly="taskCommit.committing.value"
          @keydown="onMessageKeydown"
        />
        <p v-if="committer" class="tcp__committer" :title="committer.email ? `${committer.name} <${committer.email}>` : undefined">{{
          committer.email ? tw("filesCommitAs", committer.name, committer.email) : tw("filesCommitNobody")
        }}</p>
        <p
          v-if="shownNotice"
          class="tcp__notice"
          :class="`tcp__notice--${shownNotice.level}`"
          :role="shownNotice.level === 'error' ? 'alert' : 'status'"
        >{{ shownNotice.message }}</p>
        <div class="tcp__actions">
          <button
            v-if="secretsScanner.activeFindings.value.length > 0"
            type="button"
            class="btn ws-btn--secondary ws-btn--sm tcp__warn"
            data-action="secrets"
            :title="t('secrets.badgeTooltip', secretsScanner.activeFindings.value.length)"
            :aria-label="t('secrets.badgeTooltip', secretsScanner.activeFindings.value.length)"
            @click="showSecretsModal = true"
          >⚠ {{ secretsScanner.activeFindings.value.length }}</button>
          <button
            v-if="commitReview.effectiveEnabled.value && staged.length > 0"
            type="button"
            class="btn ws-btn--secondary ws-btn--sm"
            data-action="review"
            :disabled="commitReview.running.value"
            @click="reviewStaged"
          >{{
            commitReview.running.value
              ? t("commitReview.reviewButtonRunning", commitReview.progress.value.done, commitReview.progress.value.total)
              : t("commitReview.reviewButton")
          }}</button>
          <button
            v-if="commitReview.findings.value.length > 0"
            type="button"
            class="btn ws-btn--secondary ws-btn--sm"
            data-action="review-findings"
            :title="reviewBadgeTooltip"
            :aria-label="reviewBadgeTooltip"
            @click="showReviewModal = true"
          >● {{ commitReview.findings.value.length }}</button>
          <button
            type="button"
            class="btn ws-btn--secondary ws-btn--sm"
            data-action="generate"
            :disabled="generating || staged.length === 0"
            :title="generating ? tw('filesCommitGenerating') : tw('filesCommitGenerate')"
            @click="onGenerate"
          >{{ generating ? tw("filesCommitGenerating") : tw("filesCommitGenerate") }}</button>
          <button
            type="button"
            class="btn ws-btn--primary ws-btn--sm"
            data-action="commit"
            :disabled="blocker !== null"
            :title="blockerText || undefined"
            @click="onCommit"
          >{{ staged.length > 0 ? twCount(staged.length, "filesCommitButtonOne", "filesCommitButtonOther") : tw("filesCommitButton") }}</button>
        </div>
      </div>
    </div>

    <SecretsFindingsModal
      v-if="showSecretsModal"
      :findings="secretsScanner.activeFindings.value"
      :agent-send="secretsAgentSend"
      @send-to-agent="onSecretsSend"
      @dismiss="secretsScanner.dismiss($event)"
      @ignore="pipeline.secretsIgnore"
      @commit-anyway="onSecretsCommitAnyway"
      @close="showSecretsModal = false"
    />
    <!-- No v3 "Fix with agent" picker here: the fix goes to the task's own agent ("Send to agent"). -->
    <CommitReviewModal
      v-if="showReviewModal"
      :findings="commitReview.findings.value"
      :summary="commitReview.summary.value"
      :truncated="commitReview.truncated.value"
      :iterations="commitReview.iterations.value"
      :coverage="commitReview.coverage.value"
      :allow-fix-with-agent="false"
      :agent-send="reviewAgentSend"
      @send-to-agent="onReviewSend"
      @jump="onJump"
      @dismiss="commitReview.dismiss($event)"
      @close="showReviewModal = false"
    />
    <CommitReviewDecisionModal
      v-if="showDecisionModal"
      :findings-count="commitReview.findings.value.length"
      :iterations="commitReview.iterations.value"
      :coverage="commitReview.coverage.value"
      :risk-count="pipeline.unresolvedRisks.value"
      @review-now="pipeline.decisionReviewNow"
      @vouch="pipeline.decisionVouch"
      @skip="pipeline.decisionSkip"
      @close="pipeline.decisionCancel"
    />
  </section>
</template>

<style scoped>
.tcp { display: flex; flex-direction: column; min-height: 0; border-top: none; font-size: var(--font-size-xs); }
.tcp__head { display: flex; align-items: center; gap: var(--space-2); width: 100%; padding: var(--space-1) var(--space-3); background: transparent; color: var(--ws-text); text-align: left; border-radius: var(--radius-sm); }
.tcp__head:hover { background: var(--ws-hover); }
.tcp__chevron { width: 10px; color: var(--ws-text-muted); }
.tcp__title { font-weight: 600; }
.tcp__count { color: var(--ws-text-muted); }
.tcp__body { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.tcp__lists { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.tcp__empty { margin: var(--space-2) var(--space-3); color: var(--ws-text-muted); }
/* One line at any list width: the title ellipsizes before the icon actions move. */
.tcp__section-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: var(--space-2); padding: 6px var(--space-2) 4px var(--space-3); background: var(--ws-inset); }
.tcp__section-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ws-text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.tcp__section-count { margin-left: var(--space-1); padding: 0 5px; border-radius: 5px; background: var(--ws-seg-count-bg); font-variant-numeric: tabular-nums; }
.tcp__section-actions { display: inline-flex; gap: 2px; flex: none; }
.tcp__tool { width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: var(--ws-radius-sm); background: transparent; color: var(--ws-text-muted); cursor: pointer; transition: background var(--transition-base), color var(--transition-base); }
.tcp__tool:hover:not(:disabled) { background: var(--ws-hover); color: var(--ws-text); }
.tcp__tool--accent { color: var(--ws-link); }
.tcp__tool--accent:hover:not(:disabled) { background: var(--ws-accent-soft); color: var(--ws-link); }
.tcp__tool--danger:hover:not(:disabled) { color: var(--ws-danger-text); }
.tcp__tool:focus-visible { outline: 2px solid var(--ws-focus); outline-offset: 1px; }
.tcp__tool:disabled { opacity: 0.4; cursor: default; }
.tcp__rows { list-style: none; margin: 0; padding: 0; }
.tcp__row { display: flex; align-items: center; gap: var(--space-1); margin: 0 6px; padding: 0 var(--space-1) 0 0; min-width: 0; border-radius: 6px; transition: background var(--transition-base); }
.tcp__open { display: flex; flex: 1; align-items: center; gap: var(--space-2); min-width: 0; padding: 4px 0 4px 6px; background: transparent; color: inherit; font: inherit; text-align: left; border-radius: var(--radius-sm); cursor: pointer; }
.tcp__row:hover { background: var(--ws-hover); }
/* Badge text colours, no box: the rows are dense. */
.tcp__status { width: 12px; flex-shrink: 0; font-family: var(--font-mono); color: var(--ws-text-muted); }
.tcp__status[data-status="M"] { color: var(--ws-badge-m-text); }
.tcp__status[data-status="A"] { color: var(--ws-badge-a-text); }
.tcp__status[data-status="D"] { color: var(--ws-badge-d-text); }
.tcp__status[data-status="R"] { color: var(--ws-badge-r-text); }
.tcp__name { flex-shrink: 0; max-width: 60%; font-family: var(--font-mono); color: var(--ws-text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tcp__folder { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ws-text-muted); }
/* Hidden by opacity, not display: the buttons stay in the tab order. */
.tcp__row-actions { display: inline-flex; gap: 2px; flex-shrink: 0; opacity: 0; transition: opacity var(--transition-base); }
.tcp__row:hover .tcp__row-actions, .tcp__row:focus-within .tcp__row-actions, .tcp__row-actions:has(:focus-visible) { opacity: 1; }
.tcp__icon--danger:hover:not(:disabled) { color: var(--ws-danger-text); }
.tcp__icon { width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; border-radius: var(--radius-sm); background: transparent; color: var(--ws-text-muted); }
.tcp__icon:hover { background: var(--ws-hover); color: var(--ws-text); }
.tcp__icon:disabled { opacity: 0.4; cursor: default; }
.tcp__form { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-top: 1px solid var(--ws-inset-border); }
.tcp__summary, .tcp__description { width: 100%; box-sizing: border-box; padding: 8px 10px; font: inherit; color: var(--ws-text); background: var(--ws-field-bg); border: 1px solid var(--ws-field-border); border-radius: var(--ws-radius-btn); }
.tcp__summary::placeholder, .tcp__description::placeholder { color: var(--ws-text-muted); opacity: 1; }
.tcp__description { resize: vertical; min-height: 48px; }
.tcp__summary[readonly], .tcp__description[readonly] { opacity: 0.6; }
.tcp__committer { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ws-text-muted); }
.tcp__notice { margin: 0; color: var(--ws-text-muted); }
.tcp__notice--error { color: var(--ws-danger-text); }
.tcp__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 8px; }
/* (0,3,0) with the scope attribute: above `.btn.ws-btn--secondary`'s colour by specificity, not by load order. */
.tcp__actions .tcp__warn { color: var(--ws-waiting-text); }
</style>
