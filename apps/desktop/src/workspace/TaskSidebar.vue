<script setup lang="ts">
/**
 * The task sidebar: one group per open repository, one row per worktree, and
 * the footer actions. Presentational: every action goes up as an event.
 */
import ArchivedSection from "./ArchivedSection.vue";
import HeaderLogo from "../components/header/HeaderLogo.vue";
import TaskRow from "./TaskRow.vue";
import { computed } from "vue";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { orderWaitingFirst, type SessionSummary } from "./taskSummary";
import type { ArchivedTask, Task, TaskGroup } from "./useTasks";

const props = defineProps<{
  /** One per open repository; a repository not listed yet has no tasks and is in `loading`. */
  groups: TaskGroup[];
  selected: string | null;
  /** The group the selection belongs to: a path listed under two repositories is selected in one row. */
  selectedRepo: string | null;
  /** Repositories whose first listing has not returned. */
  loading: string[];
  /** Keyed by task path (a path listed in two groups has one summary). */
  summaries: Record<string, SessionSummary>;
  /** Blocked and your-turn tasks first within each group. */
  waitingFirst: boolean;
  /** The clock the waiting minutes are read against. */
  now: number;
  /** Pending permission requests of every task: the Requests button shows while above 0. */
  requestCount: number;
  /** The Requests panel (`#ws-requests-panel`) is open. */
  requestsOpen?: boolean;
  /** Unread activity feed entries: the bell's badge (none at 0, "99+" above 99). */
  activityUnread: number;
  /** The Activity panel (`#ws-activity-panel`) is open. */
  activityOpen?: boolean;
  /** Unread feed entries per task path (a mark on each row). */
  feedUnreadByTask?: ReadonlyMap<string, number>;
  /** Archived ids whose restore failed (Forget only). */
  archiveFailed?: ReadonlySet<string>;
  /** The merged-PR hint of a task (null for none). */
  prHint?: (task: Task) => { number: number; url: string } | null;
  /** Archived ids being restored or forgotten. */
  archiveBusy?: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  /** `repoPath`: the group the row is in (a worktree two repositories list has a row in each). */
  select: [path: string, repoPath: string];
  "new-task": [repoPath: string];
  "close-repo": [repoPath: string];
  "open-repo": [];
  settings: [];
  classic: [];
  "toggle-waiting-first": [];
  /** The Requests button: opens (or closes) the Requests panel. */
  requests: [];
  /** The bell: opens (or closes) the Activity panel. */
  activity: [];
  rename: [task: Task, name: string | null];
  archive: [task: Task];
  dismissPr: [task: Task, number: number];
  restore: [group: TaskGroup, archived: ArchivedTask];
  forget: [group: TaskGroup, archived: ArchivedTask];
}>();

const NONE: ReadonlySet<string> = new Set();

const NO_SESSION: SessionSummary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null };

const activityBadge = computed(() => (props.activityUnread > 99 ? "99+" : String(props.activityUnread)));
const activityLabel = computed(() =>
  props.activityUnread > 0
    ? twJoin([tw("feed.bell"), twCount(props.activityUnread, "feed.unreadOne", "feed.unreadOther")])
    : tw("feed.bell"),
);

function ordered(tasks: TaskGroup["tasks"]) {
  return orderWaitingFirst(tasks, props.summaries, props.waitingFirst);
}
</script>

<template>
  <nav class="ws-sidebar" :aria-label="tw('tasks')">
    <div class="ws-sidebar__brand"><HeaderLogo /></div>
    <div class="ws-sidebar__tools">
      <!-- Notices above the tools (the sessions no tab took after a reload). -->
      <slot />
      <button
        type="button"
        class="btn btn--ghost btn--sm ws-sidebar__waiting"
        :class="{ 'ws-sidebar__waiting--on': waitingFirst }"
        :aria-pressed="waitingFirst"
        @click="emit('toggle-waiting-first')"
      >
        <svg v-if="waitingFirst" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
        <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
        </svg>
        {{ tw("waitingFirst") }}
      </button>
      <button
        type="button"
        class="btn btn--ghost btn--sm ws-sidebar__activity"
        data-activity-toggle
        aria-controls="ws-activity-panel"
        :aria-expanded="activityOpen === true"
        :aria-label="activityLabel"
        @click="emit('activity')"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        <span class="ws-sidebar__activity-label" aria-hidden="true">{{ tw("feed.bell") }}</span>
        <span v-if="activityUnread > 0" class="ws-sidebar__activity-badge" aria-hidden="true">{{ activityBadge }}</span>
      </button>
      <button
        v-if="requestCount > 0"
        type="button"
        class="btn btn--ghost btn--sm ws-sidebar__requests"
        data-requests-toggle
        aria-controls="ws-requests-panel"
        :aria-expanded="requestsOpen === true"
        @click="emit('requests')"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" />
        </svg>
        <span class="ws-sidebar__requests-label">{{ tw("perm.requests") }}</span>
        <span class="ws-sidebar__badge">{{ requestCount }}</span>
      </button>
    </div>
    <div class="ws-sidebar__groups">
      <section v-for="group in groups" :key="group.repoPath" class="ws-group" :data-repo="group.repoPath">
        <header class="ws-group__head">
          <span class="ws-group__name">{{ group.name }}</span>
          <button
            type="button"
            class="btn btn--icon ws-group__action"
            v-tooltip="tw('newTaskIn', group.name)"
            @click="emit('new-task', group.repoPath)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            class="btn btn--icon ws-group__action"
            v-tooltip="tw('closeRepoNamed', group.name)"
            @click="emit('close-repo', group.repoPath)"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </header>
        <p v-if="loading.includes(group.repoPath)" class="ws-group__loading">{{ tw("loadingTasks") }}</p>
        <ul v-else class="ws-group__tasks">
          <li v-for="task in ordered(group.tasks)" :key="group.repoPath + '\n' + task.path">
            <TaskRow
              :task="task"
              :selected="task.path === selected && group.repoPath === selectedRepo"
              :summary="summaries[task.path] ?? NO_SESSION"
              :now="now"
              :feed-unread="feedUnreadByTask?.get(task.path) ?? 0"
              @select="emit('select', task.path, group.repoPath)"
              @rename="(name) => emit('rename', task, name)"
              :pr-merged="prHint?.(task) ?? null"
              @archive="emit('archive', task)"
              @dismiss-pr="(n) => emit('dismissPr', task, n)"
            />
          </li>
        </ul>
        <ArchivedSection
          v-if="group.showsArchive && group.archived.length > 0 && !loading.includes(group.repoPath)"
          :archived="group.archived"
          :failed="archiveFailed ?? NONE"
          :busy="archiveBusy ?? NONE"
          @restore="(a) => emit('restore', group, a)"
          @forget="(a) => emit('forget', group, a)"
        />
      </section>
    </div>

    <footer class="ws-sidebar__footer">
      <button type="button" class="btn btn--ghost btn--sm ws-sidebar__action ws-sidebar__open" @click="emit('open-repo')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
        {{ tw("openRepo") }}
      </button>
      <button type="button" class="btn btn--ghost btn--sm ws-sidebar__action ws-sidebar__settings" @click="emit('settings')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </svg>
        {{ tw("settings") }}
      </button>
      <button type="button" class="btn btn--ghost btn--sm ws-sidebar__action ws-sidebar__classic" @click="emit('classic')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="15 18 9 12 15 6" />
        </svg>
        {{ tw("backToClassic") }}
      </button>
    </footer>
  </nav>
</template>

<style scoped>
.ws-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  background: var(--color-bg-secondary);
}
/* GitWand's mark and name, as in the classic header. */
.ws-sidebar__brand {
  display: flex;
  align-items: center;
  padding: var(--space-5) var(--space-5) var(--space-3);
  color: var(--color-text);
}
.ws-sidebar__tools {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: 0 var(--space-3);
}
.ws-sidebar__requests {
  width: 100%;
  justify-content: flex-start;
  color: var(--color-text);
  font-weight: var(--font-weight-semibold);
}
.ws-sidebar__requests-label,
.ws-sidebar__activity-label {
  flex: 1;
  text-align: left;
}
.ws-sidebar__badge {
  min-width: 18px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-warning);
  color: var(--color-bg);
  font-size: var(--font-size-sm);
  line-height: 18px;
  text-align: center;
}
.ws-sidebar__activity {
  width: 100%;
  justify-content: flex-start;
  color: var(--color-text-muted);
}
.ws-sidebar__activity-badge {
  min-width: 18px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-accent);
  color: var(--color-bg);
  font-size: var(--font-size-sm);
  line-height: 18px;
  text-align: center;
}
.ws-sidebar__waiting {
  width: 100%;
  justify-content: flex-start;
  color: var(--color-text-muted);
}
.ws-sidebar__waiting--on,
.ws-sidebar__waiting--on:hover:not(:disabled) {
  background: var(--color-accent-soft);
  color: var(--color-text);
  font-weight: var(--font-weight-semibold);
}
.ws-sidebar__groups {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-4) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}
.ws-group__head {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: 0 var(--space-1) var(--space-2) var(--space-4);
}
.ws-group__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* The classic Today section labels ("Repository status"). */
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.ws-group__action {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-group__loading {
  margin: 0;
  padding: var(--space-2) var(--space-4);
  font-size: var(--font-size-sm);
  color: var(--color-text-subtle);
}
.ws-group__tasks {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-sidebar__footer {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-4) var(--space-3);
  border-top: 1px solid var(--color-border);
}
.ws-sidebar__action {
  justify-content: flex-start;
  width: 100%;
}
</style>
