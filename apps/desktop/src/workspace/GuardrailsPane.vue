<script setup lang="ts">
/**
 * GuardrailsPane: what the task lets its agents do with git, in the
 * workspace's split pane. Two choices (push, commit), each with what it does
 * not cover, then what was noticed afterwards and what was refused. Presentational: `useGuardrails` reads and
 * saves; a choice is saved at once, for the sessions started next.
 */
import { computed, useId } from "vue";
import { useI18n } from "../composables/useI18n";
import { platformName } from "../utils/platform";
import { tw } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { GuardHold, GuardMove, GuardRefusal, GuardRules, Guardrails } from "../utils/backend-guardrails";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { OPEN_RULES, gapKeys, moveIds, moveText, refusalText, sameRules } from "./guardrails";
import { RAIL_VIEW_ICON } from "./toolRail";

const props = defineProps<{
  data: Guardrails | null;
  error: string | null;
  saving: boolean;
  /** Newest first. */
  refusals: readonly GuardRefusal[];
  /** Newest first. */
  moves: readonly GuardMove[];
  /** A live session started with other rules. */
  stale: boolean;
}>();
const emit = defineEmits<{ set: [rules: GuardRules]; followDefault: []; useAsDefault: []; retry: []; help: []; close: [] }>();

const id = useId();
const { locale } = useI18n();
const ROWS: readonly { rule: keyof GuardRules; title: WorkspaceKey; agent: WorkspaceKey; blocked: WorkspaceKey; note: WorkspaceKey }[] = [
  { rule: "push", title: "guard.push", agent: "guard.pushAgent", blocked: "guard.pushBlocked", note: "guard.pushNote" },
  { rule: "commit", title: "guard.commit", agent: "guard.commitAgent", blocked: "guard.commitBlocked", note: "guard.commitNote" },
];
const windows = platformName() === "Windows";
const canBeDefault = computed(() => !!props.data && !sameRules(props.data.rules, props.data.defaults ?? OPEN_RULES));

function pick(rule: keyof GuardRules, hold: GuardHold) {
  if (props.data && !props.saving) emit("set", { ...props.data.rules, [rule]: hold });
}
function timeOf(at: number): string {
  const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  try {
    return new Date(at).toLocaleTimeString(locale.value, opts);
  } catch {
    return new Date(at).toLocaleTimeString(undefined, opts);
  }
}
</script>

<template>
  <section class="ws-guard" :aria-label="tw('rail.view.guardrails')">
    <header class="ws-guard__head ws-pane-head">
      <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon :name="RAIL_VIEW_ICON.guardrails" :size="14" /></span>
      <h2 class="ws-guard__title ws-pane-head__title">{{ tw("rail.view.guardrails") }}</h2>
      <button type="button" class="btn btn--icon ws-pane-head__close ws-guard__close" :aria-label="tw('guard.close')" :title="tw('guard.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div class="ws-guard__body">
      <p class="ws-guard__note">
        {{ tw("guard.intro") }}
        <button type="button" class="btn ws-btn--link ws-btn--sm ws-guard__help" @click="emit('help')">{{ tw("guard.more") }}</button>
      </p>
      <div v-if="error" class="ws-guard__error" role="alert">
        <p>{{ error }}</p>
        <button type="button" class="btn ws-btn--secondary ws-btn--sm ws-guard__retry" @click="emit('retry')">{{ tw("guard.retry") }}</button>
      </div>
      <template v-else-if="data">
        <fieldset v-for="row in ROWS" :key="row.rule" class="ws-guard__rule" :data-rule="row.rule" :aria-describedby="data.rules[row.rule] === 'blocked' ? `${id}-${row.rule}-note` : undefined">
          <legend>{{ tw(row.title) }}</legend>
          <label v-for="hold in (['agent', 'blocked'] as const)" :key="hold" class="ws-guard__choice">
            <input
              type="radio"
              :name="`${id}-${row.rule}`"
              :value="hold"
              :checked="data.rules[row.rule] === hold"
              :aria-disabled="saving ? 'true' : undefined"
              @change="pick(row.rule, hold)"
            />
            <span>{{ tw(hold === "agent" ? row.agent : row.blocked) }}</span>
          </label>
          <div v-if="data.rules[row.rule] === 'blocked'" :id="`${id}-${row.rule}-note`" class="ws-guard__note">
            <p>{{ tw(row.note) }}</p>
            <ul>
              <li v-for="k in gapKeys(row.rule, windows)" :key="k">{{ tw(k) }}</li>
            </ul>
          </div>
        </fieldset>
        <p v-if="stale" class="ws-guard__stale" role="status">{{ tw("guard.nextSession") }}</p>
        <p v-if="!data.own && data.defaults" class="ws-guard__note ws-guard__following">{{ tw("guard.following") }}</p>
        <div v-if="canBeDefault || (data.own && data.defaults)" class="ws-guard__actions">
          <button v-if="canBeDefault" type="button" class="btn ws-btn--secondary ws-btn--sm ws-guard__default" :title="tw('guard.useAsDefaultTip')" @click="emit('useAsDefault')">{{ tw("guard.useAsDefault") }}</button>
          <button v-if="data.own && data.defaults" type="button" class="btn ws-btn--secondary ws-btn--sm ws-guard__follow" @click="emit('followDefault')">{{ tw("guard.followDefault") }}</button>
        </div>
      </template>
      <p v-else class="ws-guard__note" role="status">{{ tw("guard.loading") }}</p>
      <section v-if="moves.length > 0" class="ws-guard__refusals ws-guard__moves">
        <h3>{{ tw("guard.moves") }}</h3>
        <p class="ws-guard__note">{{ tw("guard.movesNote") }}</p>
        <ul>
          <li v-for="m in moves" :key="m.id">
            <span>{{ moveText(m, tw) }} <code>{{ moveIds(m) }}</code></span>
            <time :datetime="new Date(m.at).toISOString()">{{ timeOf(m.at) }}</time>
          </li>
        </ul>
      </section>
      <section v-if="refusals.length > 0" class="ws-guard__refusals">
        <h3>{{ tw("guard.refusals") }}</h3>
        <ul>
          <li v-for="r in refusals" :key="r.id">
            <span>{{ refusalText(r, tw) }}</span>
            <time :datetime="new Date(r.at).toISOString()">{{ timeOf(r.at) }}</time>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* v4 visual language: a pane view like the restore points. Workspace variables only. */
.ws-guard {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--ws-panel);
}
.ws-guard__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  padding: var(--space-4) var(--space-5);
  color: var(--ws-text);
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
}
.ws-guard__body p,
.ws-guard__body ul {
  margin: 0;
  overflow-wrap: anywhere;
}
.ws-guard__note {
  color: var(--ws-text-muted);
}
.ws-guard__note ul {
  margin-top: var(--space-2);
  padding-left: var(--space-6);
}
.ws-guard__rule {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
.ws-guard__rule legend,
.ws-guard__refusals h3 {
  margin: 0 0 var(--space-2);
  padding: 0;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}
.ws-guard__choice {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  cursor: pointer;
}
.ws-guard__choice input {
  flex: none;
  margin: 3px 0 0;
  accent-color: var(--ws-focus);
}
.ws-guard__rule .ws-guard__note {
  padding-left: calc(13px + var(--space-3));
}
.ws-guard__error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  color: var(--ws-danger-text);
}
.ws-guard__stale {
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--ws-inset-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-inset);
}
.ws-guard__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.ws-guard__refusals ul {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0;
  list-style: none;
}
.ws-guard__refusals li {
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
}
.ws-guard__moves > .ws-guard__note {
  margin-bottom: var(--space-2);
}
.ws-guard__moves code {
  font-family: var(--font-mono);
  color: var(--ws-text-muted);
  user-select: text;
}
.ws-guard__refusals time {
  flex: none;
  color: var(--ws-text-muted);
}
</style>
