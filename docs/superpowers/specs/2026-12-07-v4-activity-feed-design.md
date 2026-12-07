# v4 — the notification centre (activity feed)

Source: `ROADMAP.md`, v4, "Notification centre" (asked 2026-12-03). Its two open
decisions were settled by the maintainer on 2026-12-07: persistence = option B (below), and
the feed replaces the Today inbox in the workspace while Today stays in the classic
interface.

## Why

The task sidebar shows each task's state **now**. Nothing shows what happened while you
were away: an agent that blocked and was unblocked, a CI that failed, a review that came
in. An OS notification you missed is lost. The workspace needs one place that keeps what
happened, tied to the task it happened in, and gets you there in one click.

## Goals

1. **One feed of events**, each tied to its task: a bell with an unread count in the task
   sidebar header opens a panel listing time, task and event, newest first.
2. **A click on an entry selects its task in the right mode**: Session (and the tab) for an
   agent event, Files for a PR or CI event (the Integration mode does not exist yet).
3. **Unread marks**: the bell's count, and a mark on the rows of tasks that have unread
   events. Visiting a task reads its events.
4. **One source for both channels.** Every event that sends, or would have sent, an OS
   notification goes into the feed first; the OS notification is its echo, decided in one
   place by today's rules.
5. **Kept across restarts**: the last 7 days, 500 events at most (maintainer, option B).
6. **Only transitions that matter**: blocked, your turn, an agent that ended (finished or
   failed), and the PR / CI events the existing poller already detects. No entry for
   working ↔ idle.

## Non-goals

- **A click on the OS notification selecting its task.** `tauri-plugin-notification` 2.4
  shows desktop notifications fire-and-forget (`notify_rust` `show()`, no click callback;
  action types are mobile-only). It stays in the roadmap; it needs native code per OS.
- **The feed in the classic interface.** Classic keeps Today and its current notifications,
  unchanged.
- **Events while GitWand is closed.** Nothing runs then; the feed records what the running
  app sees.
- **Answering from the feed.** An entry for a blocked agent points to the task and its
  permission card; it does not duplicate Allow / Deny.
- **New event sources** (Codex / opencode hooks, GitLab / Azure PR events beyond what the
  poller already gives, issue events).

## Anti-goals

- **Two inboxes.** In the workspace the feed is the inbox; Today is not added there.
- **Notification spam turned into feed spam.** The same waiting episode makes one entry,
  as it makes one notification today; replayed output after a reload makes none.
- **A feed that disagrees with the notifications.** No event may notify without being in
  the feed (the ROADMAP's "one source for both channels").
- **Unbounded storage.** 7 days and 500 entries, enforced on every write.

## Decisions (maintainer)

- **Persistence: option B** — `localStorage`, the last 7 days, at most 500 entries (the
  oldest dropped first). Not a Rust file: no command, no dev-server route, no parity.
- **Today**: replaced by the feed in the workspace; stays in the classic interface.
- **Approach 1**: the feed is the single sink. The agent notifier and the PR notifier no
  longer call `osNotify` themselves in the workspace: they hand an event to the feed, which
  stores it and decides the OS echo with today's rules.

## Approaches considered

1. **The feed as the single sink** (chosen). Sources hand events to the feed; the feed
   stores them and echoes some to the OS. One rule set, so the feed and the notifications
   cannot diverge.
2. **The feed as a parallel listener.** The feed subscribes to the same status changes and
   PR events; notifications stay where they are. Less existing code touched, but two rule
   sets that drift apart (an event notified and missing from the feed, or the reverse),
   which is what the ROADMAP rules out.

## Design

### The store (`workspace/useActivityFeed.ts`, lazy, workspace chunk)

An entry:

```ts
interface FeedEntry {
  id: string;            // unique, stable (time + counter)
  at: number;            // epoch ms
  kind: FeedKind;        // see below
  repoPath: string;      // the task's repository
  taskPath: string;      // the task (worktree path); the repository's main checkout when no task matches
  title: string;         // one line, already translated at record time
  body: string;          // one line, may be empty
  read: boolean;
  sessionId?: number;    // agent events: the PTY id, to activate the tab
  prNumber?: number;     // PR / CI events
}
type FeedKind = "blocked" | "your-turn" | "agent-finished" | "agent-failed"
  | "pr-new" | "pr-closed" | "ci-failed" | "ci-passed" | "review-requested"
  | "review-decided" | "pr-comment";
```

- Stored under `localStorage["gitwand-activity-feed"]` as `{ v: 1, entries }`. A reader that
  meets an unknown version, bad JSON or a malformed entry drops what it cannot read and
  keeps the rest; it never throws.
- **Caps on every write**: entries older than 7 days are dropped, then the oldest beyond
  500. Writes are debounced (a burst of PR events is one write) and flushed on `pagehide`.
- Texts are translated when recorded (workspace locales). An entry keeps the language it was
  recorded in; changing the UI language does not rewrite history (my call: storing keys and
  arguments would need every past event's arguments to stay valid).
- One store per window (module singleton). Two windows on the same `localStorage` are not a
  case today (the workspace has one window); last write wins.

### Recording

`record(event, echo)`:

1. Adds the entry (read immediately when its task is the selected task, it is shown, and the
   window has focus: you were looking at it).
2. If `echo` says so, sends the OS notification (`osNotify`) with the entry's title and body.
   `echo` is the decision today's code already makes, moved, not changed:
   - agent `blocked` / `your-turn`: `notificationFor(...)` from `useAgentAttention`, with its
     episode flag, the OSC cooldown and the replay rule — unchanged;
   - PR / CI: `notifyEventAllowed(ev, settings)` and "window hidden" — unchanged;
   - `agent-finished` / `agent-failed`: never echoed (no notification today; my call: the
     feed is enough, and a finished agent is usually followed by "your turn").

**What makes an entry**

| Source | Event | Entry |
|---|---|---|
| Agent status (`onStatusChange`, live only) | → `blocked` | one per waiting episode, whether or not the OS is notified (the episode flag decides "new episode", not the echo) |
| | → `yourTurn` | same (hook or OSC source only; see "Entry decision") |
| Agent tab exit (a tab with `agentSeen` or an agent type) | code 0 | `agent-finished` |
| | code ≠ 0 or killed | `agent-failed` |
| PR poller diff | `new-pr`, `closed`, `ci-flip` (SUCCESS / FAILURE), `review-requested`, `review-decided`, `new-comment` | one entry each, filtered by `notificationLevel` and "by people" as today |

**Entry decision vs echo decision (my call).** Today `notificationFor` (`agentAttention.ts`)
mixes "is this a new waiting episode" with "should the OS be told", and the `notified`
flag is only set when a notification is sent (so with Notifications off it never sets).
This slice splits it in two:

- **Entry** (`agentEntryFor`): a live change into `blocked` or `yourTurn` from a hook or an
  OSC record, for a tab whose episode has no entry yet. Its own per-tab `recorded` flag,
  set when the entry is made, cleared when the tab leaves both waiting states — independent
  of the Notifications switch, of focus and of the echo.
  - A status read from the **terminal title** makes no entry, as it makes no notification
    today: the title is a heuristic, and the feed must not record guesses.
  - The **OSC cooldown** (one per tab every 10 s) applies to the entry too: it is the guard
    against an agent that flips its own reports, and an entry it suppresses would be the
    spam the anti-goals rule out. Cost: an agent that blocks twice within 10 s makes one
    entry.
  - A change whose scope is not a known task (null label) makes no entry.
- **Echo** (`notificationFor`, otherwise unchanged): decided only for a change that made an
  entry, with today's inputs (enabled, focused, shown, source); the existing `notified`
  flag keeps its meaning for the echo.

**PR events: repository and branch (my call).** `LaunchpadEvent` carries `prUrl` but no
repository path or branch. The workspace sink receives the events with the poller's PR list
(`allPrs`, `PrWithRepo` has `repoPath` and `branch`) and looks each event up by `prUrl`;
`diffLaunchpad` is not extended, which keeps the main-chunk change to the optional sink. An
event whose PR is not in the list (closed and dropped) uses the snapshot's last known
`repoPath` and branch, which the sink keeps from the previous tick. A worktree listed under
two repository groups is selected in the group of the entry's `repoPath`.

- **Replayed output never records** (the reload slice's `replay` flag), so a reload does not
  duplicate entries; restored tabs are already in the feed from before.
- **A tab closed by the user** (`terminal_close`, Close all, archive) makes no exit entry: you
  ended it. Only an exit the process chose records.
- The agent notifier stays in charge of the episode logic; it now calls `record` instead of
  `notify`. The tray is unchanged.

**PR / CI events in the workspace**

- The poller currently runs only when Settings › Notifications is on, the level is not
  "none" and the Launchpad (Today) is in the dock. In the workspace the feed is that
  surface, so there the gate becomes: **level is not "none" and not offline** (my call). The
  Notifications switch then only governs the OS echo, as for agents.
  Cost: a user with OS notifications off but the workspace open now polls PRs (the same
  cross-repo poll Today does in classic).
- An event goes to the task whose branch is the PR's `branch` in that repository; else to
  the repository's main checkout task. The entry stores the path at record time.
- Events still go to Settings › Logs as today.
- Classic is unchanged: `usePrActivityNotifications` gets an optional `onEvents` sink; without
  it (classic) it behaves exactly as now.

### The bell and the panel

- **Bell button** in the task sidebar header, next to Requests: an icon with the unread
  count (hidden at 0, "99+" above 99). It toggles the **Activity panel**
  (`#ws-activity-panel`), placed and dismissed like the Requests panel (same pattern,
  Escape and outside click close it, focus returns to the bell).
- **Panel**: newest first, grouped by day ("Today", "Yesterday", then the date). A row:
  time, task label (its name, else branch), an icon per kind, title and body on one line
  each, unread rows emphasised. Header actions: **Mark all read**, **Clear** (asks first).
  Empty state: "Nothing yet".
- **Click on a row**: marks it read; selects its task (the row in the sidebar, its repository
  group); sets the mode (Session for agent kinds, Files for PR / CI kinds); for agent kinds
  activates the tab with that `sessionId` when it is still open. Closes the panel.
- **A task that is gone** (archived, worktree removed, repository closed): the row shows the
  task label dimmed with "no longer open" and is not clickable; Clear and the 7-day cap
  remove it in time.

### Unread on task rows

- A task row shows a small bell mark with its unread count when it has unread feed entries
  and is not selected. It is distinct from the existing output dot (unread terminal output),
  which stays.
- **Selecting a task reads its entries** (all of them, at selection, and every new entry
  while it stays selected with the window focused). Opening the panel reads nothing by
  itself.

### Settings

- No new setting. The feed records whatever the level filter lets through; the
  Notifications switch governs only the OS echo. (If a setting is wanted later: "Record PR
  activity in the feed".)

### Strings and bundle

- All texts in `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts` (`feed.*`), read through `tw()`.
- The store, the panel and the bell live in the workspace's lazy chunk. The only main-chunk
  change is the optional sink on `usePrActivityNotifications`: the main chunk must not grow by
  more than a few hundred bytes.

## Testing

- Store: record / read / caps (7 days, 500, oldest first) / debounce and `pagehide` flush /
  tolerant reader (bad JSON, unknown version, malformed entries) / read-on-record when shown.
- Recording rules: one entry per waiting episode, entries even when the OS echo is off, no
  entry on replay, exit entries for agent tabs only, none on a user close, PR events routed
  to the branch's task else the main task, level and "by people" filters.
- Echo: the same OS notifications as before for the same inputs (port today's
  `notificationFor` and PR tests, asserting through `record`).
- Panel and bell: count, 99+, grouping by day, click selects task + mode + tab, gone task not
  clickable, Mark all read, Clear asks, Escape / outside click / focus return.
- Row mark: shown when unread and not selected, cleared on selection.
- QA `dev:web`: an agent blocked in an unselected task (entry, row mark, bell), click to it;
  a reload (no duplicates); a restart of the dev page with `localStorage` kept (entries
  back); a PR event through the dev forge stub or a real PR on the QA repository
  (`devlint/gitwant-git-tests`); Notifications off (entries still recorded, no OS echo).
- **Owed after the slice**: packaged Tauri (OS echo unchanged, the bell with real agents),
  Windows, Linux.

## Decisions (my call)

- Texts stored translated at record time.
- Agent end events never echoed to the OS.
- In the workspace the PR poll no longer depends on the Notifications switch or on Today being
  in the dock; it depends on the level and on being online.
- A user close makes no exit entry.
- Read on selection; the panel itself reads nothing.
- Entry and echo decided separately; title-sourced statuses make no entry; the OSC cooldown
  limits entries too.
- PR events located through the poller's PR list by URL, not by extending the diff layer.
- No new setting.

## What is left to the builder

- The icon set per kind, within the workspace's existing icons.
- The exact look of the panel and the row mark, within the sidebar and Requests panel styles.
- How the exit code reaches the recorder (the store's `onExit` path currently passes the code
  to the spawner's callback only).
- The debounce delay (around 500 ms).
