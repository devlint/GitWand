<script setup lang="ts">
/**
 * Session mode's status bar: chips under the terminal, what the workspace
 * knows about the active tab. Only known parts get a chip (the model when the
 * agent reported it, never the context used). With `controls`, Interrupt and Stop
 * follow the agent chip, each only when the tab can have it. The restore-point chip, after the agent chip, is a button that
 * opens the restore view; it exists only for a count the workspace has read.
 * When the view cannot open (`restoreOpens` false: the tool rail is disabled),
 * the count stays, as plain text with the same look, never a dead button.
 *
 * With `freshness` (the shown task's branch, `useBranchFreshness`), the bar says in
 * words where the branch stands (a click checks the remote now) and, with `uncommitted`,
 * the files left to commit. At the right: the target chip (a click opens Integration),
 * the restore points, Pull and Push when offered, with their counts. One line under them
 * for the last clicked action's refusal or failure. A refused or busy
 * button stays focusable (`aria-disabled`), its reason in its tooltip (which the
 * tooltip directive links as its description while shown, on hover or focus).
 * `guard`, when the task's guardrails hold something or refused something, is a button
 * that opens them.
 * `silent`: how many minutes the working agent has shown nothing, once that is unusual.
 * The chips' aria-label and tooltip are one and the same text, so a screen reader
 * reads the state once (the directive skips a tooltip equal to the name).
 */
import { computed } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { useI18n } from "../composables/useI18n";
import { tw, twCount } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import { refusalSentence } from "./integrationRefusal";
import type { RemoteChip } from "./branchFreshness";
import type { StatusChips } from "./sessionChrome";
import type { SessionControls } from "./sessionControl";
import type { FreshnessView } from "./useBranchFreshness";

const props = withDefaults(defineProps<{ chips: StatusChips | null; restoreOpens?: boolean; freshness?: FreshnessView | null; uncommitted?: number | null; controls?: SessionControls | null; guard?: { text: string; label: string } | null; silent?: number | null }>(), {
  restoreOpens: true,
  freshness: null,
  uncommitted: null,
  controls: null,
  guard: null,
  silent: null,
});
const restoreLabel = (n: number) => twCount(n, "statusBar.restoreOne", "statusBar.restoreOther");
const restoreCount = (n: number) => twCount(n, "statusBar.restoreCountOne", "statusBar.restoreCountOther");
const emit = defineEmits<{ restore: []; refresh: []; pull: [anyway: boolean]; push: [anyway: boolean]; openIntegration: []; interrupt: []; stop: []; guardrails: [] }>();

const { locale } = useI18n();
function timeOf(at: number): string {
  const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  try {
    return new Date(at).toLocaleTimeString(locale.value, opts);
  } catch {
    return new Date(at).toLocaleTimeString(undefined, opts);
  }
}

const UNKNOWN_KEY: Record<Extract<RemoteChip, { kind: "unknown" }>["reason"], WorkspaceKey> = {
  "no-fetch-yet": "freshness.state.noFetchYet",
  offline: "freshness.state.offline",
  "no-remote": "freshness.state.noRemote",
  failed: "freshness.state.failed",
  "no-branch": "freshness.state.noBranch",
};

/** Commits to pull, then to push: an arrow and a sentence, its count apart to stand out. */
interface Count {
  dir: "pull" | "push";
  count: string;
  before: string;
  after: string;
}
const counts = computed<Count[]>(() => {
  const r = props.freshness?.remote;
  if (r?.kind !== "counts") return [];
  const ref = props.freshness?.remoteRef ?? "";
  const part = (dir: Count["dir"], n: number): Count => {
    const [before, after = ""] = tw(dir === "pull" ? "statusBar.toPull" : "statusBar.toPush", "\u0000", ref).split("\u0000");
    return { dir, count: twCount(n, "statusBar.commitOne", "statusBar.commitOther"), before, after };
  };
  return [...(r.behind > 0 ? [part("pull", r.behind)] : []), ...(r.ahead > 0 ? [part("push", r.ahead)] : [])];
});
/** Where the branch stands, in words, when it is not a count; an ellipsis until the first check. */
const remoteText = computed(() => {
  const f = props.freshness;
  if (!f) return "";
  switch (f.remote.kind) {
    case "counts":
      return "";
    case "up-to-date":
      return tw("statusBar.upToDate", f.remoteRef ?? "");
    case "unpublished":
      return tw("freshness.notPushed");
    case "unknown":
      return f.remote.reason === "no-fetch-yet" ? "…" : tw(UNKNOWN_KEY[f.remote.reason]);
  }
});
const filesText = computed(() => {
  const n = props.uncommitted;
  if (n === null) return "";
  return n === 0 ? tw("statusBar.filesNone") : twCount(n, "statusBar.filesOne", "statusBar.filesOther");
});
const remoteStale = computed(() => {
  const r = props.freshness?.remote;
  return !!r && (r.kind === "counts" || r.kind === "up-to-date") && r.stale;
});
/** What the remote chip says in words: its state, then when it was last checked. */
const remoteWords = computed(() => {
  const r = props.freshness?.remote;
  if (!r) return "";
  const parts: string[] = [];
  switch (r.kind) {
    case "counts":
      for (const c of counts.value) parts.push(tw("statusBar.sentence", c.before + c.count + c.after));
      break;
    case "up-to-date":
      parts.push(tw("statusBar.sentence", remoteText.value));
      break;
    case "unpublished":
      parts.push(tw("freshness.state.notPushed"));
      break;
    case "unknown":
      parts.push(tw(UNKNOWN_KEY[r.reason]));
      break;
  }
  if (r.kind !== "unpublished" && r.lastOk !== null) {
    parts.push(tw(remoteStale.value ? "freshness.lastCheckedFailed" : "freshness.lastChecked", timeOf(r.lastOk)));
  }
  return parts.join(" ");
});
const busy = computed(() => props.freshness?.busy ?? null);
/**
 * The remote chip's state colour: green when up to date, amber with commits to pull. None
 * for a stale count (muted: it may be out of date), for commits to push only (Push says it)
 * and for the other states.
 */
const remoteTone = computed<"ok" | "behind" | null>(() => {
  const r = props.freshness?.remote;
  if (!r || remoteStale.value) return null;
  if (r.kind === "up-to-date") return "ok";
  if (r.kind === "counts" && r.behind > 0) return "behind";
  return null;
});
/**
 * The remote chip's name and tooltip, one text: "Remote: <state> <last check> Click to check now."
 * While an action runs the chip does nothing (aria-disabled): no invitation to click then.
 */
const remoteLabel = computed(() =>
  tw("freshness.remoteLabel", busy.value === null ? `${remoteWords.value} ${tw("freshness.checkNow")}` : remoteWords.value),
);

const pullWhy = computed(() => refusalSentence(props.freshness?.pull.refusal ?? null, "freshness.pullAgentWorking"));
const pushWhy = computed(() => refusalSentence(props.freshness?.push.refusal ?? null, "integration.pushAgentWorking"));
/** The counts on Pull and Push; none when it is not known, or on a button that says something else. */
const pullCount = computed(() => (busy.value !== "pull" && props.freshness?.remote.kind === "counts" && props.freshness.remote.behind) || null);
const pushCount = computed(() => (busy.value !== "push" && props.freshness?.remote.kind === "counts" && props.freshness.remote.ahead) || null);
const pullLabel = computed(() =>
  busy.value === "pull" ? tw("freshness.pulling") : props.freshness?.pull.offer?.kind === "rebase" ? tw("freshness.pullRebase") : tw("freshness.pull"),
);
/** Pull can run now: the primary button. Refused or busy, it stays secondary (and muted). */
const pullReady = computed(() => busy.value === null && !pullWhy.value);
const pullAnyway = computed(() => props.freshness?.pull.offer?.kind === "rebase" && props.freshness.pull.refusal?.kind === "agent-unknown");
const pushAnyway = computed(() => props.freshness?.push.refusal?.kind === "agent-unknown");

/** The target chip's name and tooltip, one text, with the full ref (the chip shows the short name). */
const targetLabel = computed(() => {
  const t = props.freshness?.target;
  if (!t) return "";
  const words = tw("freshness.targetLabel", t.ref, twCount(t.behind, "freshness.targetOne", "freshness.targetOther"));
  return t.stale ? `${words} ${tw("freshness.targetStale")}` : words;
});

const interruptTip = computed(() => {
  const why = props.controls?.interrupt?.why;
  return why ? `${tw("control.interrupt")}. ${why}` : tw("control.interrupt");
});
const stopTip = computed(() => (props.controls?.stop?.busy ? tw("control.stopping") : tw("control.stop")));
function onInterrupt() {
  if (props.controls?.interrupt && !props.controls.interrupt.why) emit("interrupt");
}
function onStop() {
  if (props.controls?.stop && !props.controls.stop.busy) emit("stop");
}

/** Clicks: nothing while an action runs; a refused button only says why (its tooltip). */
function onRefresh() {
  if (busy.value === null) emit("refresh");
}
function onPull(anyway: boolean) {
  if (busy.value === null && (anyway || !pullWhy.value)) emit("pull", anyway);
}
function onPush(anyway: boolean) {
  if (busy.value === null && (anyway || !pushWhy.value)) emit("push", anyway);
}
</script>

<template>
  <div class="ws-statusbar" role="group" :aria-label="tw('statusBar.label')">
    <span v-if="chips?.agent" class="ws-statusbar__chip ws-statusbar__agent">
      <AgentIcon :agent="chips.agent.type" :size="14" />
      <span>{{ chips.agent.name }}</span>
      <span v-if="chips.agent.status" class="ws-statusbar__status"><span aria-hidden="true">·</span> {{ chips.agent.status }}</span>
      <span v-if="chips.agent.model" class="ws-statusbar__model" v-tooltip="chips.agent.model"><span class="ws-statusbar__sr">{{ tw("statusBar.model") }}</span> {{ chips.agent.model }}</span>
    </span>
    <span v-if="silent !== null" class="ws-statusbar__chip ws-statusbar__silent" v-tooltip="tw('statusBar.silentTip')">{{ tw("statusBar.silent", silent) }}</span>
    <span v-if="controls?.interrupt || controls?.stop" class="ws-statusbar__controls">
      <button
        v-if="controls.interrupt"
        type="button"
        class="ws-statusbar__action ws-statusbar__icon ws-statusbar__interrupt"
        :aria-label="interruptTip"
        :aria-disabled="controls.interrupt.why ? 'true' : undefined"
        v-tooltip="interruptTip"
        @click="onInterrupt"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <path d="M5.5 3.5v9M10.5 3.5v9" />
        </svg>
      </button>
      <button
        v-if="controls.stop"
        type="button"
        class="ws-statusbar__action ws-statusbar__icon ws-statusbar__stop"
        :aria-label="stopTip"
        :aria-disabled="controls.stop.busy ? 'true' : undefined"
        :aria-busy="controls.stop.busy ? 'true' : undefined"
        v-tooltip="stopTip"
        @click="onStop"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
          <path d="M4 4h8v8H4z" />
        </svg>
      </button>
    </span>
    <template v-if="freshness">
      <span class="ws-statusbar__state">
        <button
          type="button"
          class="ws-statusbar__action ws-statusbar__remote"
          :class="[{ 'ws-statusbar__chip--stale': remoteStale }, remoteTone && `ws-statusbar__remote--${remoteTone}`]"
          :aria-label="remoteLabel"
          :aria-disabled="busy !== null ? 'true' : undefined"
          :aria-busy="busy === 'fetch' ? 'true' : undefined"
          v-tooltip="remoteLabel"
          @click="onRefresh"
        >
          <template v-if="counts.length > 0">
            <span v-for="c in counts" :key="c.dir" class="ws-statusbar__part" :class="`ws-statusbar__part--${c.dir}`" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path :d="c.dir === 'pull' ? 'M8 3v10M4 9l4 4 4-4' : 'M8 13V3M4 7l4-4 4 4'" />
              </svg>
              <span class="ws-statusbar__words">{{ c.before }}<b>{{ c.count }}</b>{{ c.after }}</span>
            </span>
          </template>
          <span v-else class="ws-statusbar__part" aria-hidden="true">
            <svg v-if="freshness.remote.kind === 'up-to-date'" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3.5 8.5l3 3 6-7" />
            </svg>
            <span class="ws-statusbar__words">{{ remoteText }}</span>
          </span>
        </button>
        <span v-if="filesText" class="ws-statusbar__files">{{ filesText }}</span>
      </span>
    </template>
    <span v-if="freshness || guard || (chips && chips.restorePoints !== null)" class="ws-statusbar__end">
      <button
        v-if="guard && restoreOpens"
        type="button"
        class="ws-statusbar__chip ws-statusbar__restore ws-statusbar__guard"
        :aria-label="guard.label"
        v-tooltip="guard.label"
        @click="emit('guardrails')"
      >
        <ToolIcon name="guardrails" :size="14" />
        <span aria-hidden="true">{{ guard.text }}</span>
      </button>
      <template v-if="freshness">
        <button
          v-if="freshness.target"
          type="button"
          class="ws-statusbar__chip ws-statusbar__action ws-statusbar__target"
          :class="{ 'ws-statusbar__chip--stale': freshness.target.stale }"
          :aria-label="targetLabel"
          v-tooltip="targetLabel"
          @click="emit('openIntegration')"
        >
          <span aria-hidden="true">{{ freshness.target.label }} +{{ freshness.target.behind }}</span>
        </button>
      </template>
      <template v-if="chips && chips.restorePoints !== null">
        <button
          v-if="restoreOpens"
          type="button"
          class="ws-statusbar__chip ws-statusbar__restore"
          :aria-label="restoreLabel(chips.restorePoints)"
          v-tooltip="restoreLabel(chips.restorePoints)"
          @click="$emit('restore')"
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.07" />
            <path d="M2.5 2.5v3h3" />
            <path d="M8 5v3.2l2 1.3" />
          </svg>
          <span aria-hidden="true">{{ chips.restorePoints }}</span>
        </button>
        <span
          v-else
          class="ws-statusbar__chip ws-statusbar__restore ws-statusbar__restore--static"
          v-tooltip="restoreCount(chips.restorePoints)"
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.07" />
            <path d="M2.5 2.5v3h3" />
            <path d="M8 5v3.2l2 1.3" />
          </svg>
          <span aria-hidden="true">{{ chips.restorePoints }}</span>
          <span class="ws-statusbar__sr">{{ restoreCount(chips.restorePoints) }}</span>
        </span>
      </template>
      <template v-if="freshness">
        <button
          v-if="freshness.pull.offer"
          type="button"
          class="btn ws-btn--sm ws-statusbar__action ws-statusbar__pull"
          :class="pullReady ? 'ws-btn--primary' : 'ws-btn--secondary'"
          :aria-disabled="busy !== null || pullWhy ? 'true' : undefined"
          v-tooltip="pullWhy || undefined"
          @click="onPull(false)"
        >{{ pullLabel }}<span v-if="pullCount" class="ws-statusbar__count">{{ pullCount }}</span></button>
        <button
          v-if="pullAnyway"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm ws-statusbar__action ws-statusbar__anyway"
          :aria-disabled="busy !== null ? 'true' : undefined"
          @click="onPull(true)"
        >{{ tw("freshness.pullAnyway") }}</button>
        <button
          v-if="freshness.push.offered"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm ws-statusbar__action ws-statusbar__push"
          :aria-disabled="busy !== null || pushWhy ? 'true' : undefined"
          v-tooltip="pushWhy || undefined"
          @click="onPush(false)"
        >{{ busy === "push" ? tw("integration.pushing") : tw("integration.push") }}<span v-if="pushCount" class="ws-statusbar__count">{{ pushCount }}</span></button>
        <button
          v-if="pushAnyway"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm ws-statusbar__action ws-statusbar__anyway"
          :aria-disabled="busy !== null ? 'true' : undefined"
          @click="onPush(true)"
        >{{ tw("integration.pushAnyway") }}</button>
      </template>
    </span>
    <template v-if="freshness">
      <!-- Keyed by its kind: a switch between status and alert is a new live region, announced. -->
      <p
        v-if="freshness.line"
        :key="freshness.line.kind"
        class="ws-statusbar__line"
        :class="{ 'ws-statusbar__line--error': freshness.line.kind === 'error' }"
        :role="freshness.line.kind === 'error' ? 'alert' : 'status'"
      >{{ freshness.line.text }}</p>
    </template>
    <p v-if="controls?.line" class="ws-statusbar__line" role="status">{{ controls.line }}</p>
  </div>
</template>

<style scoped>
.ws-statusbar {
  container: ws-statusbar / inline-size;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  flex: none;
  padding: 8px 12px;
  background: var(--ws-inset);
  border: 1px solid var(--ws-inset-border);
  border-top-color: var(--ws-line);
  border-radius: 0 0 var(--ws-radius-frame) var(--ws-radius-frame);
  color: var(--ws-text-secondary);
  font-size: var(--font-size-sm);
}
.ws-statusbar__chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: var(--ws-radius-sm);
  background: var(--ws-chip-bg);
  box-shadow: var(--ws-chip-shadow);
}
.ws-statusbar__model {
  position: relative;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  color: var(--ws-text-muted);
}
.ws-statusbar__silent {
  color: var(--ws-waiting-text);
}
.ws-statusbar__controls {
  display: inline-flex;
  gap: 4px;
}
button.ws-statusbar__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: var(--ws-radius-sm);
  background: transparent;
  color: var(--ws-text-secondary);
  cursor: pointer;
}
button.ws-statusbar__icon:hover:not([aria-disabled="true"]) {
  background: var(--ws-chip-bg);
  color: var(--ws-text);
}
button.ws-statusbar__icon[aria-disabled="true"] {
  color: var(--ws-text-muted);
  cursor: not-allowed;
}
.ws-statusbar__restore {
  border: 0;
  font: inherit;
  color: inherit;
}
button.ws-statusbar__restore {
  cursor: pointer;
}
button.ws-statusbar__restore:hover {
  color: var(--ws-text);
}
/* The count as text when the restore view cannot open: the same chip, no pointer. */
.ws-statusbar__restore--static {
  position: relative;
  cursor: default;
}
.ws-statusbar__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
button.ws-statusbar__restore:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}

/* ─── The branch, in words: gives way (an ellipsis; its tooltip says all) before the buttons ─── */
/* Takes the room left (no basis of its own), so a narrow bar cuts the words, not the line. */
.ws-statusbar__state {
  flex: 1 1 0;
  min-width: 140px;
  display: inline-flex;
  align-items: center;
  gap: 12px;
}
button.ws-statusbar__remote {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
  padding: 3px 0;
  border: 0;
  border-radius: var(--ws-radius-sm);
  background: transparent;
  font: inherit;
  font-variant-numeric: tabular-nums;
  color: var(--ws-text-secondary);
  cursor: pointer;
}
.ws-statusbar__part {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ws-statusbar__part svg {
  flex: none;
}
.ws-statusbar__words {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-statusbar__words b {
  font-weight: 600;
}
.ws-statusbar__files {
  flex: 0 3 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-left: 12px;
  border-left: 1px solid var(--ws-line-strong);
  color: var(--ws-text-muted);
}
/* A narrow bar with commits both ways has no room left for the files: Files mode counts them. */
@container ws-statusbar (max-width: 640px) {
  .ws-statusbar__remote:has(.ws-statusbar__part--pull ~ .ws-statusbar__part--push) ~ .ws-statusbar__files {
    display: none;
  }
}
.ws-statusbar__end {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.ws-statusbar__count {
  margin-left: 6px;
  font-variant-numeric: tabular-nums;
}
button.ws-statusbar__target {
  border: 0;
  font: inherit;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--ws-text-secondary);
  cursor: pointer;
}
button.ws-statusbar__remote:hover:not([aria-disabled="true"]),
button.ws-statusbar__target:hover {
  color: var(--ws-text);
}
/* State colours, contrast-checked on the bar: up to date in green, commits to pull in
   amber (those to push beside them are not). Hover keeps them. */
button.ws-statusbar__remote.ws-statusbar__remote--ok,
button.ws-statusbar__remote.ws-statusbar__remote--ok:hover:not([aria-disabled="true"]) {
  color: var(--ws-pr-text);
}
.ws-statusbar__remote--behind:not([aria-disabled="true"]) .ws-statusbar__part--pull {
  color: var(--ws-waiting-text);
}
/* A count kept from before a failed fetch: muted by colour (the same on hover). */
.ws-statusbar__chip--stale {
  color: var(--ws-text-muted);
}
button.ws-statusbar__chip--stale:hover {
  color: var(--ws-text-muted);
}
/* Refused or busy: muted by colour, never opacity, and no hover tint. Scoped, (0,5,0) beats
   the shared .btn.ws-btn--secondary:hover:not(:disabled) (0,4,0). */
.ws-statusbar__action[aria-disabled="true"] {
  cursor: default;
}
/* The branch's words while an action runs: the same muted colour and cursor. */
button.ws-statusbar__remote.ws-statusbar__action[aria-disabled="true"] {
  color: var(--ws-text-muted);
  cursor: not-allowed;
}
.btn.ws-btn--secondary.ws-statusbar__action[aria-disabled="true"] {
  color: var(--ws-text-muted);
  background: var(--ws-btn-secondary-bg);
  cursor: not-allowed;
}
.ws-statusbar__action:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
/* The last clicked action's sentence: its own row under the chips. */
.ws-statusbar__line {
  flex-basis: 100%;
  margin: 0;
  color: var(--ws-text-muted);
  overflow-wrap: anywhere;
  /* It may hold a command to copy. */
  user-select: text;
}
.ws-statusbar__line--error {
  color: var(--ws-danger-text);
}
</style>
