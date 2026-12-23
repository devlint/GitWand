<script setup lang="ts">
/**
 * What can be done about a folder GitWand may not use: open it, or look at it
 * again when it did not answer or waits for the repository around it; nothing
 * when it holds no repository (a submodule is initialized from the one around
 * it). A missing one may have moved: Open finds it where it is now. The look is
 * the parent's to start, which then places the focus.
 */
import { computed } from "vue";
import { useI18n } from "../composables/useI18n";
import { useRepoAdmission, type BlockedState } from "../composables/useRepoAdmission";

const props = defineProps<{ path: string; state: BlockedState }>();
const emit = defineEmits<{ open: []; retry: [] }>();
const { t } = useI18n();
const { isLooking } = useRepoAdmission();
const looking = computed(() => isLooking(props.path));
</script>

<template>
  <button v-if="state === 'not-opened' || state === 'refused' || state === 'unchecked' || state === 'missing'" type="button" @click="emit('open')">{{ t("repoAccess.open") }}</button>
  <!-- Not `disabled` while it looks: the button would lose the focus. -->
  <button v-else-if="state === 'no-answer' || state === 'busy'" type="button" :aria-disabled="looking || undefined" @click="looking || emit('retry')">
    {{ looking ? t("repoAccess.trying") : t("repoAccess.tryAgain") }}
  </button>
</template>
