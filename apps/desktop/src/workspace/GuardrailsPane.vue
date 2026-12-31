<script setup lang="ts">
/**
 * GuardrailsPane: what the task lets its agents do, in the workspace's split
 * pane. Two choices (push, commit) and two lists (files, commands), each with
 * what it does not cover, then what was noticed afterwards and what was
 * refused. Presentational: `useGuardrails` reads and saves, at once; the
 * choices are for the sessions started next.
 */
import { computed, ref, useId } from "vue";
import { useI18n } from "../composables/useI18n";
import { platformName } from "../utils/platform";
import { tw } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { GuardCommand, GuardHold, GuardMove, GuardRefusal, GuardRules, Guardrails } from "../utils/backend-guardrails";
import ToolIcon from "../components/icons/ToolIcon.vue";
import GuardRuleList from "./GuardRuleList.vue";
import { OPEN_RULES, commandRule, gapKeys, moveIds, moveText, pathRule, refusalText, sameRules, withoutPaths } from "./guardrails";
import { RAIL_VIEW_ICON } from "./toolRail";

const props = defineProps<{
  /** The task's folder. */
  root: string;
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
const ROWS: readonly { rule: "push" | "commit"; title: WorkspaceKey; agent: WorkspaceKey; blocked: WorkspaceKey; note: WorkspaceKey }[] = [
  { rule: "push", title: "guard.push", agent: "guard.pushAgent", blocked: "guard.pushBlocked", note: "guard.pushNote" },
  { rule: "commit", title: "guard.commit", agent: "guard.commitAgent", blocked: "guard.commitBlocked", note: "guard.commitNote" },
];
const windows = platformName() === "Windows";
const canBeDefault = computed(() => !!props.data && !sameRules(withoutPaths(props.data.rules), props.data.defaults ?? OPEN_RULES));

function change(some: Partial<GuardRules>) {
  if (props.data && !props.saving) emit("set", { ...props.data.rules, ...some });
}
const pick = (rule: "push" | "commit", hold: GuardHold) => change({ [rule]: hold });

const paths = computed(() => props.data?.rules.paths ?? []);
const deny = computed(() => props.data?.rules.deny ?? []);
const match = ref<GuardCommand["match"]>("prefix");
/** Null when it was added, else why not. */
function addPath(typed: string): string | null {
  const got = pathRule(typed, props.root, paths.value);
  if ("error" in got) return tw(got.error);
  change({ paths: [...paths.value, got.rule] });
  return null;
}
function addCommand(typed: string): string | null {
  const got = commandRule(typed, match.value, deny.value);
  if ("error" in got) return tw(got.error);
  change({ deny: [...deny.value, got.rule] });
  return null;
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
        <GuardRuleList
          data-rule="paths"
          :title="tw('guard.paths')"
          :items="paths.map((text) => ({ text }))"
          :empty="tw('guard.pathsNone')"
          :field="tw('guard.pathField')"
          placeholder="docs/"
          :saving="saving"
          :add="addPath"
          @remove="(i: number) => change({ paths: paths.filter((_, n) => n !== i) })"
        >
          <template #note>
            <p>{{ tw("guard.pathsNote") }}</p>
          </template>
        </GuardRuleList>
        <GuardRuleList
          data-rule="deny"
          :title="tw('guard.commands')"
          :items="deny.map((c) => ({ text: c.text, tag: tw(c.match === 'exact' ? 'guard.exact' : 'guard.prefix') }))"
          :empty="tw('guard.commandsNone')"
          :field="tw('guard.commandField')"
          placeholder="gh pr"
          :saving="saving"
          :add="addCommand"
          @remove="(i: number) => change({ deny: deny.filter((_, n) => n !== i) })"
        >
          <template #before>
            <select v-model="match" class="ws-guard__match" :aria-label="tw('guard.match')">
              <option value="prefix">{{ tw("guard.prefix") }}</option>
              <option value="exact">{{ tw("guard.exact") }}</option>
            </select>
          </template>
          <template #note>
            <p>{{ tw("guard.commandsNote") }}</p>
          </template>
        </GuardRuleList>
        <ul v-if="paths.length + deny.length > 0" class="ws-guard__note ws-guard__gaps">
          <li>{{ tw("guard.gapListsAgents") }}</li>
          <li>{{ tw("guard.gapListsShell") }}</li>
        </ul>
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
.ws-guard__gaps {
  padding-left: var(--space-6);
}
.ws-guard__match {
  flex: none;
  padding: var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-tertiary);
  color: var(--color-text);
  font: inherit;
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
