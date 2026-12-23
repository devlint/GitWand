<script setup lang="ts">
/**
 * A background run, drawn as steps in a Session tab: what the agent said, the
 * tools it used, the files it changed, what was refused, and how it ended.
 * The agent's words are text, never HTML (`white-space: pre-wrap`): nothing
 * here goes through `v-html`, so there is no sanitising path to get wrong.
 * The store (`useRuns`) owns the state and the feed; this only reads it.
 */
import { computed, nextTick, onMounted, ref, watch } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { defaultTabTitle, type TerminalTab } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RunAgentId } from "../utils/backend-runs";
import { deniedText, durationText, endSentence, exitText, limitText, originLine, stepIcon, usageText, type StepIcon } from "./runChrome";
import type { RunRecord } from "./runRecords";
import { agentCaps } from "./runAgents";
import { exitOutcome, type NoticeCode, type RunStep } from "./runState";
import { useRuns } from "./useRuns";

const props = defineProps<{ scope: string; tab: TerminalTab; shown: boolean }>();
const emit = defineEmits<{ "open-file": [rel: string]; continue: [record: RunRecord] }>();

const runs = useRuns();
const state = computed(() => runs.stateOf(props.scope, props.tab));
const idle = computed(() => props.tab.alive && (props.tab.status === "yourTurn" || props.tab.status === "idle"));
const stoppable = computed(() => props.tab.alive && !idle.value);
const blocked = computed(() => props.tab.alive && props.tab.status === "blocked");
const statusWord = computed(() => {
  const s = props.tab.status;
  return s === "working" || s === "blocked" || s === "yourTurn" || s === "exited" ? tw(`status.${s}`) : "";
});

/** The record is plain data, not reactive: it is read again when the tab's life changes. */
const record = computed<RunRecord | null>(() => {
  void props.tab.alive;
  return runs.records.recordForSession(props.tab.sessionId);
});
const origin = computed(() => originLine(record.value?.origin ?? null));
const endedOutcome = computed(() => record.value?.outcome ?? exitOutcome(state.value, props.tab.exitCode));
const caps = computed(() => agentCaps(state.value.agent));
/** What the run says when its agent cannot ask (null: it can). */
const NO_ASK_KEY: Record<RunAgentId, WorkspaceKey | null> = { claude: null, codex: "run.codexNoAsk", vibe: "run.vibeNoAsk", opencode: null };
/** The note under the follow-up box when the run waits between processes (null: one process). */
const FOLLOW_KEY: Record<RunAgentId, WorkspaceKey | null> = { claude: null, codex: "run.followNoteCodex", vibe: "run.followHintVibe", opencode: null };
/** The head's level chip: Codex's is its sandbox. */
const LEVEL_KEY: Record<RunAgentId, { write: WorkspaceKey; read: WorkspaceKey }> = {
  claude: { write: "run.levelWrite", read: "run.levelRead" },
  codex: { write: "run.sandboxWrite", read: "run.sandboxRead" },
  vibe: { write: "run.levelWrite", read: "run.levelRead" },
  opencode: { write: "run.levelWrite", read: "run.levelRead" },
};
const noAskNote = computed(() => {
  const key = NO_ASK_KEY[state.value.agent];
  return key ? tw(key) : "";
});
const followNote = computed(() => {
  const key = FOLLOW_KEY[state.value.agent];
  return key ? tw(key) : "";
});
const levelChip = computed(() => tw(LEVEL_KEY[state.value.agent][state.value.level === "write" ? "write" : "read"]));
const canContinue = computed(() => !props.tab.alive && record.value !== null && record.value.agentSessionId !== null);

// ── Follow-up ─────────────────────────────────────────────
const draft = ref("");
useTypedDraft(() => props.tab.alive && isTyped(draft.value));
const sending = ref(false);
const sendError = ref<string | null>(null);
const canSend = computed(() => idle.value && !sending.value && draft.value.trim() !== "");

async function send() {
  if (!canSend.value) return;
  sending.value = true;
  sendError.value = null;
  try {
    await runs.sendFollowUp(props.tab, draft.value.trim());
    draft.value = "";
  } catch (e) {
    sendError.value = e instanceof Error ? e.message : String(e);
  } finally {
    sending.value = false;
  }
}

function onDraftKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    void send();
  }
}

async function stop() {
  try {
    await runs.stopRun(props.tab);
  } catch (e) {
    sendError.value = e instanceof Error ? e.message : String(e);
  }
}

// ── Scrolling: pinned to the bottom unless the person scrolled up ─────────
const log = ref<HTMLElement | null>(null);
const pinned = ref(true);
function toBottom() {
  const el = log.value;
  if (el) el.scrollTop = el.scrollHeight;
}
function onScroll() {
  const el = log.value;
  if (el) pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
}
function jump() {
  pinned.value = true;
  toBottom();
}
watch(
  () => state.value.steps.length,
  async () => {
    await nextTick();
    if (pinned.value) toBottom();
  },
);
watch(
  () => props.shown,
  async (on) => {
    if (!on) return;
    await nextTick();
    if (pinned.value) toBottom();
  },
);
onMounted(toBottom);

// ── The polite live line: status changes and each end, never every step ─────
const announcement = ref("");
watch(
  () => props.tab.status,
  () => {
    if (statusWord.value) announcement.value = statusWord.value;
  },
);
watch(
  () => state.value.lastEnd?.id,
  () => {
    const end = state.value.lastEnd;
    if (end) announcement.value = endSentence(end, state.value);
  },
);

// ── Drawing helpers ─────────────────────────────────────
const ICON_PATH: Record<StepIcon, string> = {
  user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8",
  assistant: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  tool: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6",
  denied: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M4.9 4.9l14.2 14.2",
  end: "M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4 12 14.01l-3-3",
  info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 16v-4 M12 8h.01",
  unknown: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3 M12 17h.01",
};

const NOTICE_KEY = {
  cut: "run.noticeCut",
  truncated: "run.noticeTruncated",
  "stderr-cut": "run.noticeStderrCut",
  crashed: "run.noticeCrashed",
} as const;

function noticeText(code: NoticeCode, text: string): string {
  switch (code) {
    case "stderr":
      return text;
    case "mode":
      return tw("run.noticeMode", text);
    case "extraDirs":
      return tw("run.noticeExtraDirs", text);
    case "unbudgetedApiKey":
      return tw("run.noticeUnbudgetedApiKey");
    case "agentError":
      return tw("run.noticeAgentError", text);
    case "serverStart":
      return tw("run.noticeServerStart", text);
    case "sessionGone":
      return tw("run.noticeSessionGone");
    case "retry":
      return tw("run.noticeRetry", text);
    default:
      return tw(NOTICE_KEY[code]);
  }
}

type FileStep = Extract<RunStep, { kind: "file" }>;
const fileText = (s: FileStep) =>
  s.rel === null
    ? tw("run.fileOutside", s.path)
    : s.change === "add"
      ? tw("run.created", s.rel)
      : s.change === "delete"
        ? tw("run.deleted", s.rel)
        : tw("run.changed", s.rel);

const toolMark = (status: Extract<RunStep, { kind: "tool" }>["status"]) =>
  status === "running"
    ? tw("run.toolRunning")
    : status === "done"
      ? tw("run.toolDone")
      : status === "failed"
        ? tw("run.toolFailed")
        : status === "interrupted"
          ? tw("run.toolInterrupted")
          : tw("run.toolDenied");
</script>

<template>
  <section class="ws-runview" :aria-label="tw('run.log')">
    <header class="ws-runview__head">
      <AgentIcon :agent="state.agent" :size="16" />
      <span class="ws-runview__title">{{ tw("run.headTitle", defaultTabTitle(state.agent)) }}</span>
      <span v-if="state.levelKnown" class="ws-runview__chip">{{ levelChip }}</span>
      <span class="ws-runview__chip ws-runview__chip--mono">{{ limitText(state) }}</span>
      <span v-if="statusWord" class="ws-runview__status" :class="'ws-runview__status--' + tab.status">{{ statusWord }}</span>
      <span class="ws-runview__grow" />
      <button v-if="stoppable" type="button" class="ws-runview__btn ws-runview__btn--danger" @click="stop">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
        {{ tw("run.stop") }}
      </button>
    </header>
    <p v-if="origin" class="ws-runview__origin">{{ origin }}</p>

    <div ref="log" class="ws-runview__log" role="log" @scroll="onScroll">
      <template v-for="step in state.steps" :key="step.id">
        <div v-if="step.kind === 'message' && step.role === 'user'" class="ws-runview__you">
          <span class="ws-runview__you-label">{{ tw("run.you") }}</span>
          <p class="ws-runview__text">{{ step.text }}</p>
        </div>
        <p v-else-if="step.kind === 'message'" class="ws-runview__text ws-runview__text--agent">{{ step.text }}</p>

        <div v-else-if="step.kind === 'tool'" class="ws-runview__tool">
          <div class="ws-runview__row">
            <svg class="ws-runview__icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="ICON_PATH[stepIcon(step)]" /></svg>
            <span class="ws-runview__tool-name">{{ step.name }}</span>
            <span class="ws-runview__mono ws-runview__summary">{{ step.summary }}</span>
            <span class="ws-runview__mark" :class="'ws-runview__mark--' + step.status">{{ toolMark(step.status) }}</span>
          </div>
          <details v-if="step.output" class="ws-runview__output">
            <summary>{{ tw("run.output") }}</summary>
            <pre class="ws-runview__pre">{{ step.output }}</pre>
            <p v-if="step.outputTruncated" class="ws-runview__muted">{{ tw("run.outputCut") }}</p>
          </details>
        </div>

        <div v-else-if="step.kind === 'file'" class="ws-runview__row">
          <svg class="ws-runview__icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="ICON_PATH.file" /></svg>
          <button v-if="step.rel !== null" type="button" class="ws-runview__link ws-runview__mono" @click="emit('open-file', step.rel)">{{ fileText(step) }}</button>
          <span v-else class="ws-runview__mono ws-runview__muted">{{ fileText(step) }}</span>
        </div>

        <div v-else-if="step.kind === 'denied'" class="ws-runview__row ws-runview__denied">
          <svg class="ws-runview__icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="ICON_PATH.denied" /></svg>
          <span>{{ tw("run.deniedLine", step.tool, step.reason) }}</span>
        </div>

        <div v-else-if="step.kind === 'end'" class="ws-runview__end" :class="'ws-runview__end--' + step.outcome">
          <svg class="ws-runview__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="ICON_PATH.end" /></svg>
          <div class="ws-runview__end-body">
            <strong>{{ endSentence(step, state) }}</strong>
            <span v-if="step.durationMs !== null" class="ws-runview__muted"> · {{ durationText(step.durationMs) }}</span>
            <p v-if="usageText(step, state.apiKeySource, state.rateLimit, state.agent)" class="ws-runview__muted ws-runview__usage">
              {{ usageText(step, state.apiKeySource, state.rateLimit, state.agent) }}
            </p>
            <p v-if="step.denials > 0" class="ws-runview__muted ws-runview__usage">{{ deniedText(step.denials) }}</p>
          </div>
        </div>

        <div v-else-if="step.kind === 'notice'" class="ws-runview__row ws-runview__muted">
          <svg class="ws-runview__icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="ICON_PATH.info" /></svg>
          <span>{{ noticeText(step.code, step.text) }}</span>
        </div>

        <div v-else class="ws-runview__unknown ws-runview__muted">
          <span>{{ step.type ? tw("run.unknownStep", step.type) : tw("run.unknownStepBare") }}</span>
          <details>
            <summary class="ws-runview__sr">{{ step.type ?? "" }}</summary>
            <pre class="ws-runview__pre">{{ step.raw }}</pre>
          </details>
        </div>
      </template>
    </div>
    <button v-if="!pinned" type="button" class="ws-runview__jump" @click="jump">{{ tw("run.jumpLatest") }}</button>

    <p v-if="!caps.canAsk && noAskNote" class="ws-runview__muted ws-runview__note ws-runview__codex-no-ask">{{ noAskNote }}</p>
    <p v-if="blocked && caps.canAsk" class="ws-runview__blocked" role="status">{{ tw("run.blockedLine") }}</p>

    <footer class="ws-runview__foot">
      <template v-if="tab.alive">
        <div class="ws-runview__compose">
          <textarea
            v-model="draft"
            class="ws-runview__input"
            rows="2"
            spellcheck="false"
            :disabled="!idle"
            :placeholder="tw('run.followPlaceholder')"
            :aria-label="tw('run.followPlaceholder')"
            @keydown="onDraftKey"
          />
          <button type="button" class="ws-runview__btn ws-runview__btn--primary" :disabled="!canSend" @click="send">
            {{ tw("run.send") }}
          </button>
        </div>
        <p v-if="!idle && (!blocked || !caps.canAsk)" class="ws-runview__muted ws-runview__note">{{ caps.perTurn ? tw("run.workingLineCodex") : tw("run.workingLine") }}</p>
        <p v-else-if="idle && caps.perTurn && followNote" class="ws-runview__muted ws-runview__note">{{ followNote }}</p>
      </template>
      <div v-else class="ws-runview__ended">
        <span>{{ tw("run.endedLine", exitText(endedOutcome)) }}</span>
        <button v-if="canContinue && record" type="button" class="ws-runview__btn" @click="emit('continue', record)">
          {{ tw("run.continue") }}
        </button>
      </div>
      <p v-if="sendError" class="ws-runview__error" role="alert">{{ sendError }}</p>
    </footer>

    <span class="ws-runview__sr" aria-live="polite" role="status">{{ announcement }}</span>
  </section>
</template>

<style scoped>
.ws-runview {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--ws-inset);
  color: var(--ws-text);
  font-size: var(--font-size-md);
}
.ws-runview__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: 8px 12px;
  border-bottom: 1px solid var(--ws-line);
}
.ws-runview__origin {
  margin: 0;
  padding: 4px 12px;
  font-size: var(--font-size-sm);
  color: var(--ws-muted, inherit);
  border-bottom: 1px solid var(--ws-line);
}
.ws-runview__title {
  font-weight: var(--font-weight-medium);
}
.ws-runview__grow {
  flex: 1;
}
.ws-runview__chip {
  padding: 1px 8px;
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  color: var(--ws-text-secondary);
  background: var(--ws-raised);
}
.ws-runview__chip--mono {
  font-family: var(--font-mono);
}
.ws-runview__status {
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
}
.ws-runview__status--working {
  color: var(--ws-working);
}
.ws-runview__status--blocked {
  color: var(--ws-waiting-text);
}
.ws-runview__status--yourTurn {
  color: var(--ws-you);
}
.ws-runview__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border: 1px solid var(--ws-btn-secondary-border);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
  color: var(--ws-btn-secondary-text);
  background: var(--ws-btn-secondary-bg);
}
.ws-runview__btn:hover:not(:disabled) {
  background: var(--ws-btn-secondary-hover);
}
.ws-runview__btn:disabled {
  opacity: 0.5;
}
.ws-runview__btn--primary {
  border-color: transparent;
  color: var(--ws-on-accent);
  background: var(--ws-accent);
}
.ws-runview__btn--primary:hover:not(:disabled) {
  background: var(--ws-accent-hover);
}
.ws-runview__btn--danger {
  color: var(--ws-danger-text);
  background: var(--ws-danger-bg);
  border-color: var(--ws-danger-border);
}
.ws-runview__log {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
}
.ws-runview__text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.55;
}
.ws-runview__text--agent {
  color: var(--ws-text);
}
.ws-runview__you {
  padding: 8px 10px;
  border-radius: var(--ws-radius-row);
  background: var(--ws-sel-bg);
}
.ws-runview__you-label {
  display: block;
  margin-bottom: 2px;
  font-size: var(--font-size-xs);
  color: var(--ws-you);
}
.ws-runview__row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  font-size: var(--font-size-sm);
}
.ws-runview__icon {
  flex-shrink: 0;
  align-self: center;
  color: var(--ws-text-muted);
}
.ws-runview__tool-name {
  flex-shrink: 0;
  font-weight: var(--font-weight-medium);
}
.ws-runview__mono {
  font-family: var(--font-mono);
}
.ws-runview__summary {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ws-text-secondary);
}
.ws-runview__mark {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
}
.ws-runview__mark--done {
  color: var(--ws-add);
}
.ws-runview__mark--failed,
.ws-runview__mark--denied {
  color: var(--ws-danger-text);
}
.ws-runview__output {
  margin: 4px 0 0 21px;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
}
.ws-runview__pre {
  margin: 4px 0 0;
  max-height: 260px;
  overflow: auto;
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--ws-ground);
  color: var(--ws-text-secondary);
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ws-runview__link {
  padding: 0;
  border: none;
  background: none;
  color: var(--ws-link);
  text-align: left;
}
.ws-runview__link:hover {
  text-decoration: underline;
}
.ws-runview__denied {
  padding: 6px 10px;
  border: 1px solid var(--ws-danger-border);
  border-radius: var(--radius-sm);
  color: var(--ws-danger-text);
  background: var(--ws-danger-bg);
}
.ws-runview__end {
  display: flex;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--ws-line-strong);
  border-radius: var(--ws-radius-row);
  background: var(--ws-tile);
}
.ws-runview__end--limit-turns,
.ws-runview__end--limit-budget {
  border-color: var(--ws-waiting-ring);
}
.ws-runview__end--error {
  border-color: var(--ws-danger-border);
}
.ws-runview__end-body {
  min-width: 0;
}
.ws-runview__usage {
  margin: 2px 0 0;
}
.ws-runview__muted {
  color: var(--ws-text-muted);
  font-size: var(--font-size-sm);
}
.ws-runview__unknown {
  font-size: var(--font-size-sm);
}
.ws-runview__jump {
  position: absolute;
  right: 16px;
  bottom: 120px;
  padding: 3px 10px;
  border: 1px solid var(--ws-line-strong);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  color: var(--ws-link);
  background: var(--ws-raised);
}
.ws-runview__blocked {
  margin: 0;
  padding: 8px 12px;
  font-size: var(--font-size-sm);
  color: var(--ws-waiting-text);
  background: var(--ws-waiting-counter-bg);
}
.ws-runview__foot {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-top: 1px solid var(--ws-line);
}
.ws-runview__compose {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.ws-runview__input {
  flex: 1;
  box-sizing: border-box;
  resize: none;
  padding: 6px 10px;
  font: inherit;
  color: var(--ws-text);
  background: var(--ws-ground);
  border: 1px solid var(--ws-line-strong);
  border-radius: var(--radius-sm);
}
.ws-runview__input:focus {
  outline: none;
  border-color: var(--ws-accent);
}
.ws-runview__input:disabled {
  opacity: 0.6;
}
.ws-runview__note {
  margin: 0;
}
.ws-runview__ended {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  font-size: var(--font-size-sm);
  color: var(--ws-text-secondary);
}
.ws-runview__error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--ws-danger-text);
}
.ws-runview__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
