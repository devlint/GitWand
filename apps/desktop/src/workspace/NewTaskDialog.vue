<script setup lang="ts">
/**
 * Asks for the name of a new task (a worktree on `task/<name>`) in a
 * repository. Presentational: the creation is the shell's (`useNewTask`).
 * Only an empty or blank name is refused here; whatever else the worktree
 * service refuses comes back as `error`, the name staying as typed.
 */
import { computed, nextTick, onMounted, ref, useId } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { tw } from "../utils/workspaceStrings";

const props = defineProps<{
  repoName: string;
  /** Which base the task starts from, translated; null when it could not be resolved. */
  baseLine: string | null;
  /** From Create until the creation settles (trust prompt included). */
  busy: boolean;
  error: string | null;
}>();

const emit = defineEmits<{
  create: [name: string];
  cancel: [];
}>();

const { t } = useI18n();
const inputId = useId();
const name = ref("");
const input = ref<HTMLInputElement | null>(null);
const canCreate = computed(() => !props.busy && name.value.trim() !== "");

function submit() {
  if (canCreate.value) emit("create", name.value.trim());
}

onMounted(() => {
  // After BaseModal has focused its panel.
  void nextTick(() => input.value?.focus());
});
</script>

<template>
  <BaseModal :title="tw('newTaskIn', repoName)" size="sm" :closable="!busy" @close="emit('cancel')">
    <div class="ws-newtask">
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
        @keydown.enter.prevent="submit"
      />
      <p v-if="baseLine" class="ws-newtask__base">{{ baseLine }}</p>
      <p v-if="error" class="ws-newtask__error" role="alert">{{ error }}</p>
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
.ws-newtask__error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  line-height: 1.5;
}
</style>
