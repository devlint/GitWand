<script setup lang="ts">
/**
 * The v3 window the tool rail opened, on the folder it was opened with. Each
 * is lazy, as in App.vue; their events go to `windows.handlers`.
 * TagsPanel's `create-tag` is not offered (v3's tag dialog is App.vue's own):
 * `hide-create` removes its entries. WorktreeManager hands a removal to the
 * workspace's archive (`remove-externally`) and lists a retried setup under
 * the worktree's own task (`setup-scope`).
 * `where` says which open window this instance draws: the split pane's
 * (inside RailWindowPane, embedded) or the fallback modal's.
 */
import { computed, defineAsyncComponent } from "vue";
import type { GitBranch } from "../utils/backend";
import type { ToolWindows } from "./toolWindows";

const StashManager = defineAsyncComponent(() => import("../components/StashManager.vue"));
const TagsPanel = defineAsyncComponent(() => import("../components/TagsPanel.vue"));
const WorktreeManager = defineAsyncComponent(() => import("../components/WorktreeManager.vue"));
const SubmodulePanel = defineAsyncComponent(() => import("../components/SubmodulePanel.vue"));
const ReleaseNotesModal = defineAsyncComponent(() => import("../components/ReleaseNotesModal.vue"));

const props = defineProps<{
  windows: ToolWindows;
  branches: GitBranch[];
  updates: Record<string, number>;
  /** Which open window this instance renders: the pane's (embedded) or the fallback modal. */
  where: "pane" | "modal";
}>();

const open = computed(() => (props.windows.open.value?.where === props.where ? props.windows.open.value : null));
const on = props.windows.handlers;
const close = () => props.windows.close();
</script>

<template>
  <template v-if="open">
    <StashManager v-if="open.action === 'stash'" :key="open.cwd" :cwd="open.cwd" @close="close" @refresh="on.stashRefresh()" />
    <TagsPanel
      v-else-if="open.action === 'tags'"
      :key="open.cwd"
      :cwd="open.cwd"
      hide-create
      @close="close"
      @refresh="on.tagsRefresh()"
    />
    <WorktreeManager
      v-else-if="open.action === 'worktrees'"
      :key="open.cwd"
      :cwd="open.cwd"
      :branches="branches"
      remove-externally
      :setup-scope="on.worktreeSetupScope"
      @close="close"
      @load-branches="on.worktreeLoadBranches()"
      @open-tab="on.worktreeOpenTab"
      @created="on.worktreeCreated"
      @open-setup-log="(p) => on.worktreeOpenSetupLog(p.repoPath, p.tabId)"
      @merge-back="(p) => on.worktreeMergeBack(p.path)"
      @request-remove="on.worktreeRemove"
    />
    <SubmodulePanel
      v-else-if="open.action === 'submodules'"
      :key="open.cwd"
      :cwd="open.cwd"
      :updates="updates"
      @close="close"
      @refresh-updates="on.submoduleRefreshUpdates()"
      @open-tab="on.submoduleOpenTab"
    />
    <ReleaseNotesModal v-else-if="open.action === 'release-notes'" :key="open.cwd" :cwd="open.cwd" @close="close" />
  </template>
</template>
