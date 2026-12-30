<script setup lang="ts">
/**
 * The task sidebar: one group per open repository, one row per worktree, and
 * the footer actions. Presentational: every action goes up as an event.
 */
import ArchivedSection from "./ArchivedSection.vue";
import HeaderLogo from "../components/header/HeaderLogo.vue";
import RepoNotOpenedRow from "./RepoNotOpenedRow.vue";
import TaskRow from "./TaskRow.vue";
import type { TaskControls } from "./sessionControl";
import { blockedLine } from "../utils/repoBlock";
import { computed } from "vue";
import { repoAvatarHue, repoInitials } from "./repoAvatar";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { orderWaitingFirst, type SessionSummary } from "./taskSummary";
import { useCollapsedRepos } from "./useCollapsedRepos";
import type { RowPr } from "./rowPr";
import type { TaskMeeting } from "./taskMeeting";
import type { TaskEncounters } from "./taskPairs";
import type { TaskStat } from "./taskStats";
import { newTaskRepoOf, type ArchivedTask, type Task, type TaskGroup } from "./useTasks";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { IS_MAC } from "../utils/platform";

const props = defineProps<{
  /** One per open repository; a repository not listed yet has no tasks and is in `loading`. */
  groups: TaskGroup[];
  /** The home is shown: its row is the current one. */
  homeShown: boolean;
  /** What waits for the user on the home; pull requests join it once they are read. */
  homeCount: number;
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
  /** Lines added / removed per task path (absent while unknown). */
  stats?: ReadonlyMap<string, TaskStat>;
  /** What each task will run into against its target, by path. */
  meetings?: ReadonlyMap<string, TaskMeeting>;
  /** The other tasks each one will conflict with, by path. */
  encounters?: ReadonlyMap<string, TaskEncounters>;
  /** Archived ids whose restore failed (Forget only). */
  archiveFailed?: ReadonlySet<string>;
  /** What is known of a task's pull request (null for nothing). */
  prOf?: (task: Task, group: TaskGroup) => RowPr | null;
  /** How many of a task's agents can be interrupted and stopped now. */
  controlsOf?: (task: Task) => TaskControls;
  /** Minutes its working agent has shown nothing, once that is unusual. */
  silenceOf?: (task: Task) => number | null;
  /** Repositories whose pull requests could not be read. */
  prFailed?: ReadonlySet<string>;
  /** Archived ids being restored or forgotten. */
  archiveBusy?: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  /** `repoPath`: the group the row is in (a worktree two repositories list has a row in each). */
  select: [path: string, repoPath: string, keyboard?: true];
  /** The Home row. */
  home: [];
  "new-task": [repoPath: string];
  "close-repo": [repoPath: string];
  "open-repo": [];
  /** Open, on a repository whose folder is not opened. */
  "open-blocked": [repoPath: string];
  /** Try again, on a repository whose folder did not answer. */
  "retry-blocked": [repoPath: string];
  settings: [];
  classic: [];
  "toggle-waiting-first": [];
  /** The Requests button: opens (or closes) the Requests panel. */
  requests: [];
  /** The bell: opens (or closes) the Activity panel. */
  activity: [];
  rename: [task: Task, name: string | null];
  archive: [task: Task];
  "run-action": [task: Task];
  "interrupt-agents": [task: Task];
  "stop-agents": [task: Task];
  "show-pr": [task: Task, repoPath: string, pr: RowPr];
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

const homeBadge = computed(() => (props.homeCount > 99 ? "99+" : String(props.homeCount)));
/** With a count, the row is named in words; without, its visible text is its name. */
const homeLabel = computed(() =>
  props.homeCount > 0
    ? twJoin([tw("home.row"), twCount(props.homeCount, "home.countOne", "home.countOther")])
    : undefined,
);
const homeTip = computed(() => tw("home.rowTip", IS_MAC ? "⌘0" : "Ctrl+0"));

/** New task opens on the selected task's repository, else the first one that can take it. */
const newTaskRepo = computed(() => newTaskRepoOf(props.groups, props.selectedRepo));
const newTaskRepoName = computed(
  () => props.groups.find((g) => g.repoPath === newTaskRepo.value)?.name ?? "",
);
const newTaskTip = computed(() =>
  newTaskRepoName.value ? tw("newTaskIn", newTaskRepoName.value) : tw("sidebar.newTask"),
);

const { collapsed, toggle: toggleCollapsed } = useCollapsedRepos();

/** Tasks of a group waiting on the user (blocked or their turn): a folded group still says so. */
function waitingCount(group: TaskGroup): number {
  return group.tasks.filter((t) => {
    const status = props.summaries[t.path]?.status;
    return status === "blocked" || status === "yourTurn";
  }).length;
}

function onShowPr(task: Task, group: TaskGroup): void {
  const pr = props.prOf?.(task, group);
  if (pr) emit("show-pr", task, group.repoPath, pr);
}

function groupId(index: number): string {
  return `ws-group-tasks-${index}`;
}

function ordered(tasks: TaskGroup["tasks"]) {
  return orderWaitingFirst(tasks, props.summaries, props.waitingFirst);
}
</script>

<template>
  <nav class="ws-sidebar" :aria-label="tw('tasks')">
    <div class="ws-sidebar__brand">
      <HeaderLogo />
      <button
        type="button"
        class="btn btn--icon ws-sidebar__activity"
        data-activity-toggle
        aria-controls="ws-activity-panel"
        :aria-expanded="activityOpen === true"
        :aria-label="activityLabel"
        @click="emit('activity')"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        <span v-if="activityUnread > 0" class="ws-sidebar__activity-badge" aria-hidden="true">{{ activityBadge }}</span>
      </button>
    </div>
    <div class="ws-sidebar__tools">
      <!-- With no repository there is no home to show. -->
      <button
        v-if="groups.length > 0"
        type="button"
        class="btn btn--ghost btn--sm ws-sidebar__home"
        :class="{ 'ws-sidebar__home--current': homeShown }"
        :aria-current="homeShown ? 'page' : undefined"
        :aria-label="homeLabel"
        v-tooltip="homeTip"
        @click="emit('home')"
      >
        <ToolIcon name="home" :size="13" />
        <span class="ws-sidebar__home-label">{{ tw("home.row") }}</span>
        <span v-if="homeCount > 0" class="ws-sidebar__badge ws-sidebar__home-badge" aria-hidden="true">{{ homeBadge }}</span>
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
      <!-- Notices below the requests row (the sessions no tab took after a reload). -->
      <slot />
    </div>
    <div class="ws-sidebar__groups">
      <section
        v-for="(group, gi) in groups"
        :key="group.repoPath"
        class="ws-group"
        :class="{ 'ws-group--collapsed': collapsed.has(group.repoPath) }"
        :data-repo="group.repoPath"
      >
        <header class="ws-group__head">
          <button
            type="button"
            class="ws-group__toggle"
            :aria-expanded="!collapsed.has(group.repoPath)"
            :aria-controls="groupId(gi)"
            v-tooltip="tw(collapsed.has(group.repoPath) ? 'sidebar.expandRepo' : 'sidebar.collapseRepo', group.name)"
            @click="toggleCollapsed(group.repoPath)"
          >
            <svg class="ws-group__chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9" />
            </svg>
            <span
              class="ws-group__avatar"
              :style="{ background: repoAvatarHue(group.name) }"
              aria-hidden="true"
            >{{ repoInitials(group.name) }}</span>
            <span class="ws-group__name">{{ group.name }}</span>
            <span v-if="prFailed?.has(group.repoPath)" class="ws-group__prs" role="img" :aria-label="tw('home.prsFailed', group.name)" v-tooltip="tw('home.prsFailed', group.name)">
              <!-- A pull request, struck out. -->
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="6" cy="6" r="2.6" /><circle cx="6" cy="18" r="2.6" /><circle cx="18" cy="18" r="2.6" /><path d="M6 8.6v6.8M12 6h3a3 3 0 0 1 3 3v6.4M3 21 21 3" />
              </svg>
            </span>
            <template v-if="collapsed.has(group.repoPath) && !loading.includes(group.repoPath)">
              <span
                v-if="waitingCount(group) > 0"
                class="ws-group__waiting"
                :aria-label="twCount(waitingCount(group), 'sidebar.waitingOne', 'sidebar.waitingOther')"
              >{{ waitingCount(group) }}</span>
              <span v-if="group.blocked" class="ws-group__blocked" role="img" :aria-label="blockedLine(group.blocked)" v-tooltip="blockedLine(group.blocked)">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              </span>
              <span v-else class="ws-group__count" :aria-label="twCount(group.tasks.length, 'sidebar.taskCountOne', 'sidebar.taskCountOther')">{{ group.tasks.length }}</span>
            </template>
          </button>
          <button
            type="button"
            class="btn btn--icon ws-group__action"
            :class="{ 'btn--disabled': group.blocked }"
            :aria-disabled="group.blocked ? 'true' : undefined"
            v-tooltip="tw(group.blocked ? 'access.noNewTask' : 'newTaskIn', group.name)"
            @click="group.blocked || emit('new-task', group.repoPath)"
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
        <template v-if="!collapsed.has(group.repoPath)">
        <p v-if="loading.includes(group.repoPath)" :id="groupId(gi)" class="ws-group__loading">{{ tw("loadingTasks") }}</p>
        <RepoNotOpenedRow
          v-if="group.blocked"
          :id="group.tasks.length === 0 ? groupId(gi) : undefined"
          :path="group.repoPath"
          :name="group.name"
          :state="group.blocked"
          @open="emit('open-blocked', group.repoPath)"
          @retry="emit('retry-blocked', group.repoPath)"
        />
        <ul v-if="!loading.includes(group.repoPath) && !(group.blocked && group.tasks.length === 0)" :id="groupId(gi)" class="ws-group__tasks">
          <li v-for="task in ordered(group.tasks)" :key="group.repoPath + '\n' + task.path">
            <TaskRow
              :task="task"
              :selected="task.path === selected && group.repoPath === selectedRepo"
              :summary="summaries[task.path] ?? NO_SESSION"
              :now="now"
              :feed-unread="feedUnreadByTask?.get(task.path) ?? 0"
              :stat="stats?.get(task.path) ?? null"
              :meeting="meetings?.get(task.path) ?? null"
              :encounters="encounters?.get(task.path) ?? null"
              :pr="prOf?.(task, group) ?? null"
              @select="(k) => (k ? emit('select', task.path, group.repoPath, k) : emit('select', task.path, group.repoPath))"
              @rename="(name) => emit('rename', task, name)"
              @archive="emit('archive', task)"
              :controls="controlsOf?.(task) ?? null"
              :silent="silenceOf?.(task) ?? null"
              @run-action="emit('run-action', task)"
              @interrupt-agents="emit('interrupt-agents', task)"
              @stop-agents="emit('stop-agents', task)"
              @show-pr="onShowPr(task, group)"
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
        </template>
      </section>
    </div>

    <footer class="ws-sidebar__footer">
      <button
        type="button"
        class="ws-sidebar__newtask"
        :disabled="newTaskRepo === null"
        v-tooltip="newTaskTip"
        @click="newTaskRepo !== null && emit('new-task', newTaskRepo)"
      >
        <span aria-hidden="true">＋</span> {{ tw("sidebar.newTask") }}
      </button>
      <div class="ws-sidebar__tiles">
        <button
          type="button"
          class="btn btn--icon ws-sidebar__tile ws-sidebar__open"
          :aria-label="tw('openRepo')"
          v-tooltip="tw('openRepo')"
          @click="emit('open-repo')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
        </button>
        <button
          type="button"
          class="btn btn--icon ws-sidebar__tile ws-sidebar__waiting"
          :aria-pressed="waitingFirst"
          :aria-label="tw('waitingFirst')"
          v-tooltip="tw('waitingFirst')"
          @click="emit('toggle-waiting-first')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
          </svg>
          <!-- Not colour alone: a check mark in the corner while pressed. -->
          <svg v-if="waitingFirst" class="ws-sidebar__tile-check" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </button>
        <button
          type="button"
          class="btn btn--icon ws-sidebar__tile ws-sidebar__settings"
          :aria-label="tw('settings')"
          v-tooltip="tw('settings')"
          @click="emit('settings')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        </button>
        <button
          type="button"
          class="btn btn--icon ws-sidebar__tile ws-sidebar__classic"
          :aria-label="tw('backToClassic')"
          v-tooltip="tw('backToClassic')"
          @click="emit('classic')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      </div>
    </footer>
  </nav>
</template>

<style scoped>
.ws-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  padding: 8px 6px;
  background: transparent;
}
/* GitWand's mark and name, and the bell. */
.ws-sidebar__brand {
  display: flex;
  align-items: center;
  padding: var(--space-3) var(--space-3) var(--space-3);
  color: var(--ws-text);
}
.ws-sidebar__tools {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: 0 var(--space-3);
}
.ws-sidebar__home {
  width: 100%;
  justify-content: flex-start;
  border-radius: var(--ws-radius-row);
}
/* As a selected task row. */
.ws-sidebar__home--current,
.ws-sidebar__home--current:hover:not(:disabled) {
  background: var(--ws-sel-bg);
  color: var(--ws-text);
  box-shadow: var(--ws-sel-shadow);
  font-weight: var(--font-weight-semibold);
}
.ws-sidebar__home-label {
  flex: 1;
  text-align: left;
}
.ws-sidebar__requests {
  width: 100%;
  justify-content: flex-start;
  color: var(--ws-waiting-text);
  font-weight: var(--font-weight-semibold);
}
.ws-sidebar__requests-label {
  flex: 1;
  text-align: left;
}
.ws-sidebar__badge {
  min-width: 18px;
  padding: 0 var(--space-2);
  border-radius: 5px;
  background: var(--ws-waiting-counter-bg);
  color: var(--ws-waiting-counter-text);
  font-size: var(--font-size-sm);
  line-height: 18px;
  text-align: center;
}
.ws-sidebar__activity {
  position: relative;
  width: 30px;
  height: 30px;
  margin-left: auto;
  border-radius: var(--ws-radius-btn);
  background: var(--ws-tile);
  box-shadow: var(--ws-tile-shadow);
  color: var(--ws-text-secondary);
}
.ws-sidebar__activity-badge {
  position: absolute;
  top: -3px;
  right: -3px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 5px;
  background: var(--ws-waiting);
  color: var(--ws-badge-text);
  font-size: var(--font-size-xs);
  line-height: 16px;
  text-align: center;
  box-shadow: 0 0 0 2px var(--ws-ground);
}
.ws-sidebar__groups {
  /* What a row shows depends on it (TaskRow). */
  container: ws-rows / inline-size;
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
  gap: var(--space-2);
  padding: 0 var(--space-1) var(--space-2) var(--space-2);
}
/* The avatar and name fold the group: a chevron says which way. */
.ws-group__toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 0 calc(-1 * var(--space-1));
  padding: 3px var(--space-1);
  border: 0;
  border-radius: var(--ws-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-base);
}
.ws-group__toggle:hover {
  background: var(--ws-hover);
}
.ws-group__toggle:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 1px;
}
.ws-group__chevron {
  flex: none;
  color: var(--ws-text-muted);
  transition: transform var(--transition-base);
}
.ws-group--collapsed .ws-group__chevron {
  transform: rotate(-90deg);
}
.ws-group__blocked {
  display: inline-flex;
  margin-left: auto;
  color: var(--ws-waiting-text);
}
/* Its pull requests could not be read. */
.ws-group__prs {
  flex: none;
  display: inline-flex;
  color: var(--ws-waiting-text);
}
.ws-group__count,
.ws-group__waiting {
  flex: none;
  min-width: 18px;
  padding: 0 5px;
  border-radius: 5px;
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  line-height: 18px;
  text-align: center;
}
.ws-group__count {
  background: var(--ws-tile);
  color: var(--ws-text-muted);
}
.ws-group__waiting {
  background: var(--ws-waiting-counter-bg);
  color: var(--ws-waiting-counter-text);
}
.ws-group__avatar {
  flex: none;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--ws-radius-sm);
  color: #fff;
  font-size: var(--font-size-xs);
  font-weight: 800;
  line-height: 1;
}
.ws-group__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-base);
  font-weight: 600;
  color: var(--ws-text);
}
.ws-group__action {
  width: 22px;
  height: 22px;
  border-radius: var(--ws-radius-sm);
  color: var(--ws-text-muted);
}
.ws-group--collapsed .ws-group__head {
  padding-bottom: 0;
}
.ws-group__loading {
  margin: 0;
  padding: var(--space-2) var(--space-4);
  font-size: var(--font-size-sm);
  color: var(--color-text-subtle);
}
/* The repository's trunk: its tasks hang on it as nodes. */
.ws-group__tasks {
  list-style: none;
  margin: 0 0 18px 16px;
  padding: 0 0 0 18px;
  border-left: 2px solid var(--ws-trunk);
  display: flex;
  flex-direction: column;
}
.ws-sidebar__footer {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
}
.ws-sidebar__newtask {
  width: 100%;
  padding: 10px;
  border: 1px solid var(--ws-btn-secondary-border);
  border-radius: var(--ws-radius-row);
  background: var(--ws-btn-secondary-bg);
  color: var(--ws-btn-secondary-text);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.ws-sidebar__newtask:hover:not(:disabled) {
  background: var(--ws-btn-secondary-hover);
}
.ws-sidebar__newtask:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 2px;
}
.ws-sidebar__newtask:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ws-sidebar__tiles {
  display: flex;
  gap: var(--space-2);
}
.ws-sidebar__tile {
  width: 30px;
  height: 30px;
  border-radius: var(--ws-radius-btn);
  background: var(--ws-tile);
  box-shadow: var(--ws-tile-shadow);
  color: var(--ws-text-secondary);
}
.ws-sidebar__tile-check {
  position: absolute;
  top: 3px;
  right: 3px;
}
.ws-sidebar__waiting {
  position: relative;
}
.ws-sidebar__waiting[aria-pressed="true"] {
  background: var(--ws-accent-soft);
  color: var(--ws-link);
}
.ws-sidebar__classic {
  margin-left: auto;
}
</style>
