<script setup lang="ts">
/**
 * Session mode's status bar: chips under the terminal, what the workspace
 * knows about the active tab. Only known parts get a chip (no model, context,
 * pause or stop). The restore-point chip, after the agent chip, is a button that
 * opens the restore view; it exists only for a count the workspace has read.
 * When the view cannot open (`restoreOpens` false: the tool rail is disabled),
 * the count stays, as plain text with the same look, never a dead button.
 *
 * With `freshness` (the shown task's branch, `useBranchFreshness`), the git group
 * follows, at the right: the remote chip (a click checks the remote now), Pull and
 * Push when offered, the target chip (a click opens Integration), and one line under
 * the chips for the last clicked action's refusal or failure. A refused or busy
 * button stays focusable (`aria-disabled`), its reason in its tooltip (which the
 * tooltip directive links as its description while shown, on hover or focus).
 * The chips' aria-label and tooltip are one and the same text, so a screen reader
 * reads the state once (the directive skips a tooltip equal to the name).
 */
import { computed } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { useI18n } from "../composables/useI18n";
import { tw, twCount } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import { refusalSentence } from "./integrationRefusal";
import type { RemoteChip } from "./branchFreshness";
import type { StatusChips } from "./sessionChrome";
import type { FreshnessView } from "./useBranchFreshness";

const props = withDefaults(defineProps<{ chips: StatusChips | null; restoreOpens?: boolean; freshness?: FreshnessView | null }>(), {
  restoreOpens: true,
  freshness: null,
});
const restoreLabel = (n: number) => twCount(n, "statusBar.restoreOne", "statusBar.restoreOther");
const restoreCount = (n: number) => twCount(n, "statusBar.restoreCountOne", "statusBar.restoreCountOther");
const emit = defineEmits<{ restore: []; refresh: []; pull: [anyway: boolean]; push: [anyway: boolean]; openIntegration: [] }>();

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

/** The remote chip's visible text: counts (non-zero parts only), "Not pushed", "…"; "" for the check. */
const remoteText = computed(() => {
  const r = props.freshness?.remote;
  if (!r) return "";
  switch (r.kind) {
    case "counts":
      return [r.behind > 0 ? `↓${r.behind}` : "", r.ahead > 0 ? `↑${r.ahead}` : ""].filter(Boolean).join(" ");
    case "unpublished":
      return tw("freshness.notPushed");
    case "unknown":
      return "…";
    case "up-to-date":
      return "";
  }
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
      if (r.behind > 0) parts.push(twCount(r.behind, "freshness.state.behindOne", "freshness.state.behindOther"));
      if (r.ahead > 0) parts.push(twCount(r.ahead, "freshness.state.aheadOne", "freshness.state.aheadOther"));
      break;
    case "up-to-date":
      parts.push(tw("freshness.state.upToDate"));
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
    </span>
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
      <span class="ws-statusbar__git">
        <button
          type="button"
          class="ws-statusbar__chip ws-statusbar__action ws-statusbar__remote"
          :class="[{ 'ws-statusbar__chip--stale': remoteStale }, remoteTone && `ws-statusbar__remote--${remoteTone}`]"
          :aria-label="remoteLabel"
          :aria-disabled="busy !== null ? 'true' : undefined"
          :aria-busy="busy === 'fetch' ? 'true' : undefined"
          v-tooltip="remoteLabel"
          @click="onRefresh"
        >
          <svg v-if="freshness.remote.kind === 'up-to-date'" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
          <span v-if="freshness.remote.kind === 'up-to-date'" class="ws-statusbar__remote-word" aria-hidden="true">{{ tw("freshness.upToDate") }}</span>
          <span v-else aria-hidden="true">{{ remoteText }}</span>
        </button>
        <button
          v-if="freshness.pull.offer"
          type="button"
          class="btn ws-btn--sm ws-statusbar__action ws-statusbar__pull"
          :class="pullReady ? 'ws-btn--primary' : 'ws-btn--secondary'"
          :aria-disabled="busy !== null || pullWhy ? 'true' : undefined"
          v-tooltip="pullWhy || undefined"
          @click="onPull(false)"
        >{{ pullLabel }}</button>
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
        >{{ busy === "push" ? tw("integration.pushing") : tw("integration.push") }}</button>
        <button
          v-if="pushAnyway"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm ws-statusbar__action ws-statusbar__anyway"
          :aria-disabled="busy !== null ? 'true' : undefined"
          @click="onPush(true)"
        >{{ tw("integration.pushAnyway") }}</button>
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
      </span>
      <!-- Keyed by its kind: a switch between status and alert is a new live region, announced. -->
      <p
        v-if="freshness.line"
        :key="freshness.line.kind"
        class="ws-statusbar__line"
        :class="{ 'ws-statusbar__line--error': freshness.line.kind === 'error' }"
        :role="freshness.line.kind === 'error' ? 'alert' : 'status'"
      >{{ freshness.line.text }}</p>
    </template>
  </div>
</template>

<style scoped>
.ws-statusbar {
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

/* ─── Branch freshness: at the right of the agent and restore chips ─── */
.ws-statusbar__git {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
button.ws-statusbar__remote,
button.ws-statusbar__target {
  border: 0;
  font: inherit;
  font-variant-numeric: tabular-nums;
  color: var(--ws-text-secondary);
  cursor: pointer;
}
button.ws-statusbar__remote:hover:not([aria-disabled="true"]),
button.ws-statusbar__target:hover {
  color: var(--ws-text);
}
button.ws-statusbar__target {
  font-family: var(--font-mono);
}
/* State colours, the theme's contrast-checked pairs: up to date in green, commits to pull
   in amber. Hover keeps them (a brighter text would leave the pair). */
button.ws-statusbar__remote.ws-statusbar__remote--ok,
button.ws-statusbar__remote.ws-statusbar__remote--ok:hover:not([aria-disabled="true"]) {
  color: var(--ws-pr-text);
}
.ws-statusbar__remote--ok {
  color: var(--ws-pr-text);
  background: var(--ws-pr-chip-bg);
}
button.ws-statusbar__remote.ws-statusbar__remote--behind,
button.ws-statusbar__remote.ws-statusbar__remote--behind:hover:not([aria-disabled="true"]) {
  color: var(--ws-waiting-counter-text);
}
.ws-statusbar__remote--behind {
  color: var(--ws-waiting-counter-text);
  background: var(--ws-waiting-counter-bg);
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
/* The remote chip while an action runs: the same muted colour and cursor, on the plain chip
   background (muted text on a state colour would fall under 4.5:1). */
button.ws-statusbar__remote[aria-disabled="true"] {
  color: var(--ws-text-muted);
  background: var(--ws-chip-bg);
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
}
.ws-statusbar__line--error {
  color: var(--ws-danger-text);
}
</style>
