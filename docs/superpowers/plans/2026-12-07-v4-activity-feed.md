# v4 Notification Centre (Activity Feed) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A persistent activity feed in the v4 workspace: every agent and PR / CI event that notifies (or would have) is recorded per task, shown behind a bell with an unread count, and a click goes to the task in the right mode.

**Architecture:** A store (`workspace/activityFeed.ts`, lazy chunk) persisted in `localStorage`. The agent notifier and the PR notifier hand events to it (entry first, then the OS echo, decided as today). A bell in the task sidebar opens an Activity panel; task rows show unread marks; selecting a task reads its entries.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (node by default, `// @vitest-environment jsdom` for DOM tests), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-07-v4-activity-feed-design.md`

## Global Constraints

- Commands run from `apps/desktop`: `pnpm vitest run <files>`, `pnpm exec vue-tsc --noEmit` (needs `pnpm --filter @gitwand/core build` once), `pnpm build && node perf/bundle-check.mjs`.
- Storage key `gitwand-activity-feed`, shape `{ v: 1, entries: FeedEntry[] }`; caps on every write: entries older than **7 days** dropped, then the oldest beyond **500**. Reader never throws: bad JSON, unknown version or malformed entries → keep what is valid, drop the rest.
- Writes debounced **500 ms**, flushed on `pagehide`.
- Every user-visible string in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (keys `feed.*`), read through `tw()` / `twCount()` from `utils/workspaceStrings.ts`; never import those from main-chunk code.
- New files live under `src/workspace/` (lazy chunk) and are declared in `map/domains.mjs`, domain `shell` (a `.vue` file also gets a `FATES` entry); `appMap.test.ts` must pass.
- Main-chunk changes only: the optional sink / gate on `usePrActivityNotifications` and the tab-exit hook in `useTerminalSessions` — a few hundred bytes at most. Budgets are main **1021 KB**, total **5097 KB**; report measured figures, never edit `perf/bundle-check.mjs`.
- The classic interface's notifications and Today are unchanged (no sink passed → today's behaviour exactly).
- OS echo rules unchanged: agents through `notificationFor` (episode flag, OSC cooldown, replay rule); PR / CI through `notifyEventAllowed` and "window hidden"; agent end events never echoed.
- No entry from replayed output, from a title-sourced status, or from a tab the user closed.
- Commits: conventional prefix, no attribution lines. `git commit` runs outside the sandbox (the worktree's index is not writable inside it).

## Review Focus

1. Storage that throws on `setItem` (quota, disabled storage) → no exception, the feed keeps working in memory (Task 1 test `survives a throwing storage`).
2. A user who closes or archives a blocked agent's tab → no "agent ended" entry (Task 2 test `no exit entry for a tab the user closed`).
3. A reload with an agent blocked → no second "blocked" entry from the replay (Task 2 test `replayed change records nothing`).
4. Two open repositories with the same branch name → a PR event goes to the task of its own repository (Task 3 test `routes by repository, not by branch alone`).
5. A repository closed then reopened → its entries are dimmed while closed and clickable again once it is back (Task 4 test `gone task row becomes clickable when the task is back`).

---

### Task 1: The feed store

**Files:**
- Create: `src/workspace/activityFeed.ts`
- Test: `src/workspace/__tests__/activityFeed.test.ts`
- Modify: `map/domains.mjs` (domain `shell`: the file, and the test in its `unit` list)

**Interfaces:**
- Produces:
```ts
export type FeedKind = "blocked" | "your-turn" | "agent-finished" | "agent-failed"
  | "pr-new" | "pr-closed" | "ci-failed" | "ci-passed" | "review-requested" | "review-decided" | "pr-comment";
export interface FeedEntry {
  id: string; at: number; kind: FeedKind; repoPath: string; taskPath: string;
  title: string; body: string; read: boolean; sessionId?: number; prNumber?: number;
}
export type NewEntry = Omit<FeedEntry, "id" | "at" | "read">;
export const FEED_KEY = "gitwand-activity-feed";
export const FEED_MAX_ENTRIES = 500;
export const FEED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const FEED_WRITE_DEBOUNCE_MS = 500;
export function pruneEntries(entries: FeedEntry[], now: number): FeedEntry[];   // age then count, newest kept, sorted newest first
export function readFeed(raw: string | null, now: number): FeedEntry[];        // tolerant
export interface ActivityFeed {
  entries: Readonly<Ref<FeedEntry[]>>;              // newest first
  unreadCount: ComputedRef<number>;
  unreadByTask: ComputedRef<ReadonlyMap<string, number>>;  // taskPath → unread
  record(e: NewEntry): FeedEntry;                   // read = seen(e.taskPath)
  markRead(id: string): void;
  markTaskRead(taskPath: string): void;
  markAllRead(): void;
  clear(): void;
  setSeen(fn: ((taskPath: string) => boolean) | null): void;  // "you are looking at this task"
  flush(): void;
}
export function createActivityFeed(deps: {
  storage: Pick<Storage, "getItem" | "setItem">; now(): number;
  setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void;
}): ActivityFeed;
export function useActivityFeed(): ActivityFeed;     // module singleton over window.localStorage, flush on pagehide
export function __resetActivityFeedForTests(): void;
```

- [ ] **Step 1: Write the failing tests** (`activityFeed.test.ts`, fake storage and clock):
  - `records newest first with a unique id and read=false` — two `record` calls; `entries.value[0]` is the second; ids differ; `unreadCount.value === 2`.
  - `seen task records as read` — `setSeen((p) => p === "/r/a")`; record for `/r/a` → `read === true`; for `/r/b` → `false`.
  - `prunes by age then by count` — 501 entries plus one 7 days + 1 ms old → `pruneEntries` returns 500, the oldest gone, the stale one gone.
  - `writes debounced once and on flush` — three `record`s → `setItem` not called; advance 500 ms → called once with `{ v: 1, entries }`; another `record` then `flush()` → written at once.
  - `reads back across instances` — write, new `createActivityFeed` on the same storage → same entries.
  - `tolerant reader` — `readFeed("{bad", now)` → `[]`; `{ v: 2, entries: [...] }` → `[]`; `{ v: 1, entries: [valid, { id: 1 }, null] }` → `[valid]`; non-string `title` or unknown `kind` → dropped.
  - `survives a throwing storage` — `setItem` throws → no throw from `record` / `flush`; `entries` still holds the entry; `getItem` throwing at creation → empty feed.
  - `markRead / markTaskRead / markAllRead / clear` — counts and `unreadByTask` follow; each schedules a write.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/activityFeed.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `activityFeed.ts`. Ids: `${at.toString(36)}-${counter}`. `useActivityFeed` creates the singleton on first call with `window.localStorage`, `Date.now`, global timers, and adds a `pagehide` listener calling `flush()`.
- [ ] **Step 4: Run** the test file — PASS. Run `pnpm vitest run src/__tests__/appMap.test.ts` after declaring the file in `map/domains.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): activity feed store, persisted 7 days / 500 entries`.

---

### Task 2: Agent events — entry first, echo as today; agent end entries

**Files:**
- Modify: `src/workspace/agentAttention.ts` (add `agentEntryFor`)
- Modify: `src/workspace/useAgentAttention.ts` (deps `record`, `agentName`; per-tab `recorded` flag; exit subscription)
- Modify: `src/composables/useTerminalSessions.ts` (`exitCode` on the tab, `onTabExit`)
- Modify: `src/workspace/WorkspaceBody.vue` (pass the new deps)
- Modify: `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Test: `src/workspace/__tests__/agentAttention.test.ts`, `src/workspace/__tests__/useAgentAttention.test.ts` (extend existing files, or create where absent), `src/composables/__tests__/useTerminalSessions.exit.test.ts`

**Interfaces:**
- Consumes: `NewEntry`, `useActivityFeed().record` (Task 1).
- Produces:
```ts
// agentAttention.ts
export function agentEntryFor(
  c: { next: AgentStatus; source: StatusSource | null; replay?: boolean },
  ctx: { recorded: boolean },
): "blocked" | "your-turn" | null;   // hook/osc source, not replay, not recorded, next is blocked|yourTurn
// useTerminalSessions.ts
// TerminalTab gains `exitCode: number | null` (null while alive, or when killed by a signal).
export function onTabExit(cb: (scope: string, tab: TerminalTab, code: number | null) => void): () => void;
// Emitted only for a live exit of a tab still in its list (not after closeTab / disposeScope / archive,
// not for a session that had already ended when it was re-attached after a reload).
// useAgentAttention.ts — AgentNotificationDeps gains:
record(entry: NewEntry): void;
agentName(scope: string, tab: TerminalTab): string;  // AGENT_NAMES[tab.agentSeen]() as WorkspaceBody's agentNameOf does, else tw("perm.agent")
repoOf(scope: string): string | null;               // the task's repository path
```
- Strings (en; translate in the four others): `"feed.blocked": "{0} needs an answer"`, `"feed.yourTurn": "{0} finished its turn"`, `"feed.agentFinished": "{0} exited"`, `"feed.agentFailed": "{0} exited with code {1}"`, `"feed.agentKilled": "{0} was stopped"`.

- [ ] **Step 1: Write the failing tests**
  - `agentEntryFor`: `{next:"blocked",source:"hook"}` → `"blocked"`; `source:"osc"` → `"blocked"`; `source:"title"` → `null`; `replay:true` → `null`; `recorded:true` → `null`; `next:"yourTurn"` → `"your-turn"`; `next:"working"` → `null`.
  - notifier: `entry even with notifications off` — `enabled()` false, a hook change to blocked → `record` called once with `kind:"blocked"`, `title: tw("feed.blocked","Claude Code")`, `sessionId` = the tab's, `taskPath` = scope, `repoPath` = `repoOf(scope)`; `notify` not called.
  - `one entry per episode` — blocked, blocked again, working, blocked → 2 entries.
  - `echo unchanged` — the existing notification tests pass unchanged (same `notify` calls for the same inputs); a change that makes no entry (title source, recorded) never notifies.
  - `OSC cooldown limits entries` — two OSC blocked episodes 5 s apart → 1 entry; 11 s apart → 2.
  - `replayed change records nothing` — `replay:true` blocked → no `record`, no `notify`; then the same state live → no entry (episode counted).
  - `unknown scope records nothing` — `label()` null → no `record`.
  - tab exit: `exit entry for an agent tab` — an `onTabExit` with an agent tab (agentSeen "claude"), code 0 → `kind:"agent-finished"`, `title: tw("feed.agentFinished","Claude Code")`; code 2 → `"agent-failed"` with `tw("feed.agentFailed","Claude Code",2)`; code null → `"agent-failed"` with `feed.agentKilled`; a plain shell tab (agentSeen null, type shell) → nothing.
  - `useTerminalSessions`: `no exit entry for a tab the user closed` — `closeTab` then the session's exit callback fires → `onTabExit` not called; a live exit of a listed tab → called once with its code and `tab.exitCode === code`; an attach of an already-ended session after a reload → not called.
- [ ] **Step 2: Run** those files — FAIL.
- [ ] **Step 3: Implement.** In `startAgentNotifications`: on each status change compute `agentEntryFor` with the tab's `recorded` flag (WeakMap, cleared when the tab leaves both waiting states, set on replay of a waiting state as `notified` is today); apply the OSC cooldown before recording (the cooldown timestamp now moves on entry); `record` the entry; then compute `notificationFor` exactly as today and `notify`. Subscribe `onTabExit` in `startAgentNotifications` and unsubscribe in its stop function. In `useTerminalSessions`, `markExited(tab, code)` sets `exitCode`; the spawn and live-attach `onExit` paths emit `onTabExit` only when the tab is still in its scope's list; the restore path passes the session's `alive` so an already-ended session emits nothing.
- [ ] **Step 4: Run** the files plus `pnpm vitest run src/workspace src/composables/__tests__/useTerminalSessions*` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): agent events recorded in the activity feed, OS echo unchanged`.

---

### Task 3: PR / CI events into the feed

**Files:**
- Modify: `src/composables/usePrActivityNotifications.ts` (options `isEnabled?`, `onEvents?`; export `notifyBody`)
- Create: `src/workspace/prFeedSink.ts`
- Modify: `src/workspace/WorkspaceBody.vue`
- Test: `src/composables/__tests__/usePrActivityNotifications.test.ts` (extend or create), `src/workspace/__tests__/prFeedSink.test.ts`
- Modify: `map/domains.mjs`

**Interfaces:**
- Consumes: `record` (Task 1); `LaunchpadEvent`, `PrWithRepo` (`repoPath`, `branch`, `url`); `TaskGroup` / `Task` from `useTasks`.
- Produces:
```ts
// usePrActivityNotifications options gain:
isEnabled?: () => boolean;   // replaces the default gate when given
onEvents?: (events: LaunchpadEvent[], prs: readonly PrWithRepo[]) => void;
// With onEvents: events filtered by notifyEventAllowed are logged as today, then handed to onEvents;
// no osNotify inside (the sink echoes). Without onEvents: today's behaviour, byte for byte.
export function notifyBody(ev: LaunchpadEvent): string;
// prFeedSink.ts
export function feedKindOf(ev: LaunchpadEvent): FeedKind;  // ci-flip FAILURE→ci-failed, SUCCESS→ci-passed, others 1:1 (new-pr→pr-new, closed→pr-closed, new-comment→pr-comment)
export function createPrFeedSink(deps: {
  groups(): TaskGroup[];
  record(e: NewEntry): void;
  echo(title: string, body: string): void;   // the workspace passes: settings.notifications && document.hidden → osNotify
}): (events: LaunchpadEvent[], prs: readonly PrWithRepo[]) => void;
// Routing: find the PR by ev.prUrl in prs, else in the sink's memory of the previous call's prs;
// task = the task of that repoPath whose branch === pr.branch, else that repository's main task;
// no repository match → the event is skipped. Entry: title = notifyBody(ev), body = ev.repoName, prNumber.
// Echo: echo(ev.repoName, notifyBody(ev)) — today's title and body.
```
- Workspace gate: `isEnabled: () => settings.value.notificationLevel !== "none" && !isOffline.value`.

- [ ] **Step 1: Write the failing tests**
  - `classic unchanged` — without `onEvents`, a FAILURE flip with the window hidden → `osNotify(repoName, body)` and a log line, as today (existing test kept green).
  - `sink receives filtered events and no osNotify` — with `onEvents`, level `"ci"`, two events (ci FAILURE, new comment) → `onEvents` gets only the FAILURE; `osNotify` not called; log line written.
  - `isEnabled overrides the default gate` — notifications off, `isEnabled` true → the poller ticks.
  - sink: `routes to the branch's task` — groups with repo `/r` tasks main (branch main) and `/r-wt` (branch feat) ; PR `branch:"feat"` → entry `taskPath:"/r-wt"`, `repoPath:"/r"`.
  - `falls back to the main task` — no task on that branch → `taskPath:"/r"`.
  - `routes by repository, not by branch alone` — repos `/a` and `/b` both with a task on branch `feat`; PR of `/b` → `/b`'s task.
  - `closed PR uses the previous tick` — first call with the PR in `prs`, second call `closed` event with `prs` empty → routed as before.
  - `unknown repository skipped` — no group for the PR's repoPath → no `record`, no `echo`.
  - `kinds` — `feedKindOf` table for all six event kinds, both CI details.
  - `echo` — every recorded event calls `echo(repoName, notifyBody(ev))` once; the sink records before echoing.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; in `WorkspaceBody.vue` pass `isEnabled` and `onEvents: createPrFeedSink({ groups, record: feed.record, echo: (t, b) => { if (settings.value.notifications && document.hidden) void osNotify(t, b); } })`.
- [ ] **Step 4: Run** the files and `pnpm vitest run src/composables src/workspace` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): PR and CI events recorded in the activity feed`.

---

### Task 4: Bell and Activity panel

**Files:**
- Create: `src/workspace/ActivityPanel.vue`
- Modify: `src/workspace/TaskSidebar.vue` (bell button), `src/workspace/WorkspaceBody.vue` (panel, open state, go-to)
- Modify: `src/locales/workspace/*.ts`, `map/domains.mjs` (file + `FATES` entry, fate `keep`)
- Test: `src/workspace/__tests__/ActivityPanel.test.ts`, `src/workspace/__tests__/TaskSidebarActivity.test.ts` (jsdom)

**Interfaces:**
- Consumes: `useActivityFeed()` (Task 1).
- Produces:
```ts
// TaskSidebar props/emits gain:
activityUnread: number; activityOpen?: boolean;   // emits: activity: []
// ActivityPanel props / emits:
props: { entries: readonly FeedEntry[]; labelOf(e: FeedEntry): { task: string; gone: boolean }; now: number }
emits: { go: [entry: FeedEntry]; markAllRead: []; clear: []; close: [] }
// WorkspaceBody: goToEntry(e: FeedEntry): marks it read; tasks.select(e.taskPath, { repoPath: e.repoPath });
//   setMode(e.taskPath, agent kinds ? "session" : "files"); for agent kinds with sessionId, the tab whose
//   sessionId matches → sessions.setActive + markRead; closes the panel.
```
- Strings: `"feed.bell": "Activity"`, `"feed.unreadOne": "{0} unread event"`, `"feed.unreadOther": "{0} unread events"` (read through `twCount(n, "feed.unreadOne", "feed.unreadOther")`), `"feed.title": "Activity"`, `"feed.markAllRead": "Mark all as read"`, `"feed.clear": "Clear"`, `"feed.clearTitle": "Clear the activity?"`, `"feed.clearMessageOne": "{0} event will be removed."`, `"feed.clearMessageOther": "{0} events will be removed."`, `"feed.clearConfirm": "Clear"`, `"feed.empty": "Nothing yet"`, `"feed.today": "Today"`, `"feed.yesterday": "Yesterday"`, `"feed.gone": "no longer open"`.

- [ ] **Step 1: Write the failing tests**
  - sidebar: the bell always shows; badge hidden at 0, `"3"` at 3, `"99+"` at 100; `aria-label` = `tw("feed.bell")` plus the unread text; `aria-expanded` follows `activityOpen`; click emits `activity`.
  - panel: newest first; day headers `Today` / `Yesterday` / a locale date for older entries; unread rows carry the unread class; each row shows time, task label, title, body (body omitted when empty).
  - `click goes` — click a row → emits `go` with the entry; a gone row (`labelOf().gone`) is not a button and emits nothing, shows `feed.gone`.
  - `gone task row becomes clickable when the task is back` — re-render with `gone:false` → a button.
  - `Mark all read` emits `markAllRead`; `Clear` emits `clear` (the confirm lives in WorkspaceBody: test there that `clear()` runs only after the confirm resolves true, with `twCount(n, "feed.clearMessageOne", "feed.clearMessageOther")`).
  - Escape / outside click emit `close`; focus returns to the bell (same behaviour and tests shape as `RequestsPanel` / `TaskSidebarRequests`).
  - empty → `feed.empty`.
  - WorkspaceBody `goToEntry`: an agent entry whose tab is open → task selected, mode session, tab active; a PR entry → mode files; an agent entry whose tab is gone → task selected, mode session, no error.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** following `RequestsPanel.vue`'s placement, dismissal and focus handling; one icon per kind from the workspace's existing inline SVGs.
- [ ] **Step 4: Run** the files, `src/__tests__/appMap.test.ts`, and `pnpm exec vue-tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): activity bell and panel`.

---

### Task 5: Unread marks on task rows, read on selection

**Files:**
- Modify: `src/workspace/TaskRow.vue` (prop `feedUnread: number`), `src/workspace/TaskSidebar.vue` (pass it), `src/workspace/WorkspaceBody.vue` (seen + read on selection)
- Modify: `src/locales/workspace/*.ts`
- Test: `src/workspace/__tests__/TaskRowFeed.test.ts` (jsdom), `src/workspace/__tests__/activityFeedSeen.test.ts`

**Interfaces:**
- Consumes: `unreadByTask`, `markTaskRead`, `setSeen` (Task 1).
- Produces: `TaskRow` prop `feedUnread: number`; the mark (`.ws-row__feed`) shows its count when `feedUnread > 0 && !selected`, with `aria-label` `twCount(n, "feed.unreadOne", "feed.unreadOther")`, distinct from `.ws-row__unread` (output dot, unchanged).
- WorkspaceBody: `feed.setSeen((p) => p === selectedPath.value && document.hasFocus())`; `watch(selectedPath, (p) => p && feed.markTaskRead(p), { immediate: true })`; on window `focus`, `markTaskRead(selectedPath)`; `setSeen(null)` on unmount.

- [ ] **Step 1: Write the failing tests**
  - row: mark shown with `2` when `feedUnread:2`, not selected; hidden when selected; hidden at 0; the output dot is independent.
  - seen: an entry recorded for the selected task with the window focused is read; for another task, unread; selecting that task reads it; focus returning reads the selected task's new entries; with the window unfocused an entry for the selected task stays unread until focus.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run src/workspace` and `pnpm exec vue-tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): unread activity marks on task rows`.

---

### Task 6: Controller checks (not dispatched)

- Full `pnpm vitest run` twice, `vue-tsc`, `pnpm build && node perf/bundle-check.mjs` (report main / total).
- QA `dev:web` per the spec's Testing section.
- ROADMAP eighth→ninth slice block and the "Notification centre" entry marked done; the second slice's "a click on a notification selecting its task" stays left for later with the plugin reason; CHANGELOG Unreleased.
