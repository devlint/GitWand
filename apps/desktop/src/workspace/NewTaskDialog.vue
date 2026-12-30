<script setup lang="ts">
/**
 * Asks for the name of a new task (a worktree on `task/<name>`) in a
 * repository. Presentational: the creation is the shell's (`useNewTask`).
 * Only an empty or blank name is refused here; whatever else the worktree
 * service refuses comes back as `error`, the name staying as typed.
 */
import { computed, nextTick, onMounted, ref, useId, watch } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { formatRelativeAge } from "../utils/relativeTime";
import { tw } from "../utils/workspaceStrings";
import type { NewTaskPicker, StartFrom } from "./useNewTaskSource";

const props = defineProps<{
  repoName: string;
  /** Which base the task starts from, translated; null when it could not be resolved. */
  baseLine: string | null;
  /** From Create until the creation settles (trust prompt included). */
  busy: boolean;
  error: string | null;
  /** "Start from": the default base, a branch or a PR (`useNewTaskSource`). */
  picker: NewTaskPicker;
}>();

const emit = defineEmits<{
  create: [name: string];
  cancel: [];
}>();

const { t } = useI18n();
const p = props.picker;
const FROM: readonly StartFrom[] = ["default", "branch", "pr"];
const fromLabel = (f: StartFrom) =>
  f === "default" ? tw("newTaskFromDefault") : f === "branch" ? tw("newTaskFromBranch") : tw("newTaskFromPr");
const inputId = useId();
const baseId = `${inputId}-base`;
const errorId = `${inputId}-error`;
/** The base line and the error, when shown, describe the field. */
const describedBy = computed(
  () => [props.baseLine ? baseId : null, props.error ? errorId : null].filter(Boolean).join(" ") || undefined,
);
const name = ref("");
/** The name was typed: a selection no longer overwrites it. */
const nameEdited = ref(false);
const input = ref<HTMLInputElement | null>(null);
const canCreate = computed(() => !props.busy && name.value.trim() !== "" && p.complete.value);
const filterId = `${inputId}-filter`;
const targetId = `${inputId}-target`;

watch(
  () => p.suggestedName.value,
  (suggested) => {
    if (!nameEdited.value) name.value = suggested;
  },
  // Opened on a PR: the choice is made before the dialog is drawn.
  { immediate: true },
);

const loading = computed(() => (p.from.value === "branch" ? p.branches.value : p.prs.value).status === "loading");
const listError = computed(() => {
  const list = p.from.value === "branch" ? p.branches.value : p.prs.value;
  return list.status === "error" ? list.error : null;
});
/** Why the PR list is not there, when it cannot be. */
const prUnavailable = computed(() =>
  p.from.value !== "pr"
    ? null
    : p.prAvailability.value === "other"
      ? tw("newTaskPrOther")
      : p.prAvailability.value === "none"
        ? tw("newTaskPrNone")
        : null,
);
const age = (iso: string) => formatRelativeAge(iso, t);

/** Which branch the task will be on, and whether it tracks one: said before Create, never implied. */
const targetLine = computed<string | null>(() => {
  if (p.from.value === "branch") {
    const row = p.selectedBranch.value;
    if (!row) return null;
    if (p.branchMode.value === "new") return tw("newTaskTargetNew", row.ref);
    return row.local ? tw("newTaskTargetWorkLocal", row.name) : tw("newTaskTargetWorkRemote", row.name, row.ref);
  }
  if (p.from.value === "pr") {
    const row = p.selectedPr.value;
    if (!row) return null;
    if (row.fork) return tw("newTaskTargetPrFork", `pr-${row.number}`);
    // A PR passed in from a search has no head branch until the list gives its row.
    return row.head ? tw("newTaskTargetPrSame", row.head) : tw("newTaskTargetPrUnknown", row.number);
  }
  return null;
});

function submit() {
  if (canCreate.value) emit("create", name.value.trim());
}

/**
 * Enter submits, except while an input method is composing (it confirms the
 * composition). WebKit reports the confirming Enter with keyCode 229.
 */
function onEnter(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  submit();
}

function onFilterEnter(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  p.chooseFirst();
}

/** Arrow keys move the radio selection of the "Start from" control. */
function onFromKey(e: KeyboardEvent) {
  const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
  if (!step || props.busy) return;
  e.preventDefault();
  const at = FROM.indexOf(p.from.value);
  p.setFrom(FROM[(at + step + FROM.length) % FROM.length]);
}

onMounted(() => {
  // After BaseModal has focused its panel.
  void nextTick(() => input.value?.focus());
});
</script>

<template>
  <BaseModal :title="tw('newTaskIn', repoName)" size="md" :closable="!busy" @close="emit('cancel')">
    <div class="ws-newtask">
      <div class="ws-newtask__from" role="radiogroup" :aria-label="tw('newTaskFrom')" @keydown="onFromKey">
        <button
          v-for="f in FROM"
          :key="f"
          type="button"
          role="radio"
          class="ws-newtask__seg"
          :aria-checked="p.from.value === f"
          :tabindex="p.from.value === f ? 0 : -1"
          :disabled="busy"
          @click="p.setFrom(f)"
        >{{ fromLabel(f) }}</button>
      </div>

      <template v-if="p.from.value !== 'default'">
        <p v-if="prUnavailable" class="ws-newtask__note" role="status">{{ prUnavailable }}</p>
        <template v-else>
          <input
            :id="filterId"
            v-model="p.filter.value"
            type="text"
            class="ws-newtask__input"
            autocomplete="off"
            spellcheck="false"
            :readonly="busy"
            :placeholder="p.from.value === 'branch' ? tw('newTaskFilterBranches') : tw('newTaskFilterPrs')"
            :aria-label="p.from.value === 'branch' ? tw('newTaskFilterBranches') : tw('newTaskFilterPrs')"
            @keydown.enter="onFilterEnter"
          />
          <p v-if="loading" class="ws-newtask__note" role="status">
            {{ p.from.value === "branch" ? tw("newTaskLoadingBranches") : tw("newTaskLoadingPrs") }}
          </p>
          <div v-else-if="listError" class="ws-newtask__fail" role="alert">
            <span>{{ tw("newTaskListFailed", listError) }}</span>
            <button type="button" class="bm-btn bm-btn--ghost" @click="p.retry()">{{ tw("newTaskRetry") }}</button>
          </div>
          <template v-if="p.from.value === 'branch' && !loading && !listError">
            <div class="ws-newtask__list" role="listbox" :aria-label="tw('newTaskFromBranch')">
              <button
                v-for="row in p.visibleBranches.value"
                :key="row.ref"
                type="button"
                role="option"
                class="ws-newtask__row"
                :aria-selected="p.selectedBranch.value?.ref === row.ref"
                :disabled="busy"
                @click="p.chooseBranch(row)"
              >
                <span class="ws-newtask__row-main">{{ row.ref }}</span>
                <span v-if="!row.local" class="ws-newtask__tag">{{ tw("newTaskRemoteOnly") }}</span>
                <span v-if="row.openIn" class="ws-newtask__tag ws-newtask__tag--open">{{ tw("newTaskOpenIn", row.openIn) }}</span>
                <span class="ws-newtask__row-meta">{{ age(row.date) }}</span>
              </button>
              <p v-if="!p.visibleBranches.value.length" class="ws-newtask__note">{{ tw("newTaskNoMatch") }}</p>
            </div>
            <div
              v-if="p.selectedBranch.value"
              class="ws-newtask__modes"
              role="radiogroup"
              :aria-label="tw('newTaskModeLabel', p.selectedBranch.value.ref)"
            >
              <label class="ws-newtask__mode" :class="{ 'ws-newtask__mode--off': !!p.selectedBranch.value.openIn }">
                <input
                  type="radio"
                  :name="`${inputId}-mode`"
                  value="work"
                  :checked="p.branchMode.value === 'work'"
                  :disabled="busy || !!p.selectedBranch.value.openIn"
                  @change="p.setBranchMode('work')"
                />
                {{ tw("newTaskModeWork", p.selectedBranch.value.name) }}
              </label>
              <label class="ws-newtask__mode">
                <input
                  type="radio"
                  :name="`${inputId}-mode`"
                  value="new"
                  :checked="p.branchMode.value === 'new'"
                  :disabled="busy"
                  @change="p.setBranchMode('new')"
                />
                {{ tw("newTaskModeNew", p.selectedBranch.value.ref) }}
              </label>
            </div>
          </template>
          <!-- A PR the dialog was opened on is listed (selected) before and without the list. -->
          <template v-else-if="p.from.value === 'pr' && ((!loading && !listError) || p.visiblePrs.value.length)">
            <div class="ws-newtask__list" role="listbox" :aria-label="tw('newTaskFromPr')">
              <button
                v-for="row in p.visiblePrs.value"
                :key="row.number"
                type="button"
                role="option"
                class="ws-newtask__row"
                :aria-selected="p.selectedPr.value?.number === row.number"
                :disabled="busy"
                @click="p.choosePr(row)"
              >
                <span class="ws-newtask__row-num">#{{ row.number }}</span>
                <span class="ws-newtask__row-main">{{ row.title }}</span>
                <span v-if="row.fork" class="ws-newtask__tag ws-newtask__tag--fork">{{ tw("newTaskBadgeFork") }}</span>
                <span v-if="row.draft" class="ws-newtask__tag">{{ tw("newTaskBadgeDraft") }}</span>
                <span class="ws-newtask__row-meta">{{ [row.author, row.head].filter(Boolean).join(" · ") }}</span>
              </button>
              <p v-if="!p.visiblePrs.value.length" class="ws-newtask__note">{{ tw("newTaskNoMatch") }}</p>
            </div>
            <p v-if="p.selectedPr.value?.fork" class="ws-newtask__note ws-newtask__note--fork">{{ tw("newTaskForkNote") }}</p>
            <p v-else-if="p.selectedPr.value?.fork === null" class="ws-newtask__note">{{ tw("newTaskForkMaybeNote") }}</p>
          </template>
        </template>
      </template>

      <label class="ws-newtask__label" :for="inputId">{{ tw("newTaskName") }}</label>
      <input
        :id="inputId"
        ref="input"
        v-model="name"
        type="text"
        class="ws-newtask__input"
        maxlength="64"
        autocomplete="off"
        spellcheck="false"
        :readonly="busy"
        :aria-invalid="error ? 'true' : undefined"
        :aria-describedby="describedBy"
        @input="nameEdited = true"
        @keydown.enter="onEnter"
      />
      <p v-if="baseLine && p.from.value === 'default'" :id="baseId" class="ws-newtask__base">{{ baseLine }}</p>
      <p v-if="targetLine" :id="targetId" class="ws-newtask__base">{{ targetLine }}</p>
      <p v-else-if="p.from.value !== 'default' && !prUnavailable && !loading && !listError" class="ws-newtask__base">{{ tw("newTaskPickHint") }}</p>
      <p v-if="error" :id="errorId" class="ws-newtask__error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('cancel')">
        {{ t("common.cancel") }}
      </button>
      <button type="button" class="bm-btn bm-btn--primary" :disabled="!canCreate" @click="submit">
        {{ busy ? tw("newTaskCreating") : tw("newTaskCreate") }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-newtask {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-newtask__label {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text);
}
.ws-newtask__input {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-size-md);
  color: var(--color-text);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}
.ws-newtask__input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.ws-newtask__input[readonly] {
  opacity: 0.6;
}
.ws-newtask__base {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  line-height: 1.5;
}
.ws-newtask__from {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  align-self: flex-start;
  background: var(--ws-track);
  border-radius: 9px;
}
.ws-newtask__seg {
  padding: 5px 11px;
  white-space: nowrap;
  border: none;
  border-radius: var(--ws-radius-sm);
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
  background: transparent;
}
.ws-newtask__seg[aria-checked="true"] {
  background: var(--ws-seg-on-bg);
  color: var(--ws-text);
}
.ws-newtask__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 220px;
  overflow-y: auto;
  padding: 3px;
  background: var(--ws-inset);
  border: 1px solid var(--ws-inset-border);
  border-radius: var(--ws-radius-sm);
}
.ws-newtask__row {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  padding: 5px 8px;
  text-align: left;
  border: none;
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
  color: var(--ws-text);
  background: transparent;
}
.ws-newtask__row:hover { background: var(--ws-hover); }
.ws-newtask__row[aria-selected="true"] { background: var(--ws-sel-bg); box-shadow: inset 0 0 0 1px var(--ws-sel-ring); }
.ws-newtask__row-main { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ws-newtask__row-num { color: var(--ws-text-muted); font-family: var(--font-mono); }
.ws-newtask__row-meta { flex-shrink: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-xs); color: var(--ws-text-muted); }
.ws-newtask__tag {
  flex-shrink: 0;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  color: var(--ws-text-secondary);
  background: var(--ws-raised);
}
.ws-newtask__tag--open { color: var(--ws-waiting-text); }
.ws-newtask__tag--fork { color: var(--ws-link); }
.ws-newtask__modes { display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--font-size-sm); }
.ws-newtask__mode { display: flex; align-items: center; gap: var(--space-2); color: var(--ws-text); }
.ws-newtask__mode--off { color: var(--ws-text-muted); }
.ws-newtask__note { margin: 0; font-size: var(--font-size-sm); color: var(--ws-text-muted); line-height: 1.5; }
.ws-newtask__note--fork { color: var(--ws-waiting-text); }
.ws-newtask__fail { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); font-size: var(--font-size-sm); color: var(--color-danger); }
.ws-newtask__error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  line-height: 1.5;
}
</style>
