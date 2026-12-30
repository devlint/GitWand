# v4 — terminal sessions survive a window reload

Date: 2026-12-07. Approved by Laurent the same day ("parfait"). Roadmap entry:
`ROADMAP.md`, v4, first slice's "Left for later slices" → "sessions surviving a reload,
a freeze or an app restart" (this slice: the reload; the app restart stays later).

## Why

The terminal is the main surface of the workspace, and the roadmap names it the
largest risk of v4: it has to hold up all day, including recovery after a freeze. Today
a reload of the window loses every terminal, and worse, leaks them:

- The PTYs live in Rust's `sessions()` registry (`commands/terminal.rs`).
  `terminal_close_all()` runs only on `WindowEvent::Destroyed` and on the tray's Quit.
- On a reload (`Cmd+R` in devtools, a Vite full reload, `location.reload()`, a webview
  restored after a crash), the shells and agents keep running. `Channel::send` keeps
  succeeding into a document whose callback registry is gone (the comment above
  `watcher::stop_all_for_webview` says why). Their output goes nowhere.
- The new page starts with no tabs. It cannot list the sessions, and they stay alive
  until the app quits. The agent in them keeps working, unseen and unanswerable.

## Goals

1. After a reload, every terminal tab that was open comes back in its place:
   - the same session;
   - its recent output;
   - its live stream;
   - its agent status, permission cards and worktree lock.
2. A session that ended while no page was attached comes back as an exited tab, with
   its output and exit code.
3. No session is killed silently, and none is leaked. A session that no restored tab
   claims is shown and can be closed.
4. The same behaviour in `dev:web`, so manual QA tests what ships.
5. A way to reload the window from the workspace, as the recovery after a freeze.

## Non-goals

- **Surviving an app restart or a crash of the app process.** That needs the PTYs to
  outlive GitWand (a detached daemon, as tmux or dtach do). It is a separate decision
  and stays in the roadmap.
- **Keeping terminals across the classic ↔ workspace switch.** `switchInterface` still
  calls `disposeAll()` after its confirm, as today. The scopes differ: the classic
  interface keys by repository, the workspace by task.
- **Restoring the emulator's exact screen.** The new page rebuilds the screen by
  replaying recent output, then asks the program to redraw (see Replay).

## Anti-goals

- **A replay that writes to the program.** The emulator answers queries (DA1/DA2,
  XTVERSION, DSR, DECRQM, OSC 10/11, the OSC 7501 probe). Replaying old output must
  not send those answers again into the shell or the agent.
- **Replayed records that act.** OSC 7501 records and titles in the replay must not
  raise OS notifications or move the tray.
- **Memory that grows without bound.** Each session's buffer and the number of exited
  sessions kept are capped.

## Design

### Rust: a session outlives its page

**A swappable sink.**
- `spawn_session` today binds `on_chunk` / `on_exit` to the channel given at spawn.
- Instead, each session gets a `SessionOutput` shared between the reader thread and the
  registry. It holds:
  - a replay buffer (see below);
  - the current sink, `Option<Channel<TerminalEvent>>` (or the same boxed sink the
    run-hook path uses);
  - `exit: Option<Option<i32>>`, set once the session ends.
- The reader thread, for each chunk, under the `SessionOutput` lock:
  - appends the chunk to the buffer;
  - sends it to the sink if there is one.
- With no sink, the reader keeps reading: the program never blocks on a full PTY.
- A failed send drops the sink. It no longer stops the reader, as it does today.

**The buffer.**
- The last **1 MiB** of output per session (UTF-8, trimmed on a char boundary).
- When it overflows, the oldest text goes, cut at the next `\n` when there is one in
  the first 4 KiB of what remains. This avoids starting the replay mid-line.

**Detach on reload.**
- `PageLoadEvent::Started` for the `main` webview already reaps watchers and detaches
  permission requests. It now also calls `terminal::detach_all()`, which drops every
  session's sink.
- This is the only reliable signal, for the reason given above.
- `WindowEvent::Destroyed` keeps calling `terminal_close_all()`, unchanged.

**Exit with no page.**
- When a session with no sink ends, its entry moves to an `ended` list:
  - id, cwd, kind, buffer, exit code;
  - at most **16** entries;
  - each kept **10 minutes** or until attached, whichever comes first.
- `agent_permissions::session_ended(id)` still runs at exit, as today.

**Metadata.** The registry already records the canonical cwd. It also records:
- `kind`: `"shell"`, the agent name (`claude`, `codex`, `opencode`, `antigravity`), or
  `"command"` for run-hook sessions;
- the last `cols` / `rows` given to `terminal_resize`.

**New commands** (wrappers in `backend.ts`, entries in `commandRegistry.ts`, declared
in `map/domains.mjs`, terminal domain):
- **`terminal_list() -> Vec<TerminalSessionInfo>`.**
  - `TerminalSessionInfo` = `{ id, cwd, kind, alive, exitCode, cols, rows }`.
  - Covers live sessions and the `ended` list, in id order.
  - `id` is the session id the frontend already calls `sessionId`.
- **`terminal_attach(id, onOutput: Channel<TerminalEvent>) -> Result<(), String>`.**
  Under the session's `SessionOutput` lock:
  1. send one `replay` event (`{"type":"replay","data":…}`) carrying the whole buffer
     (when not empty), so the page knows which text is a replay;
  2. if the session has ended, send its `exit` event and remove it from `ended`;
  3. otherwise set the new channel as the sink.

  The lock makes the replay and the live stream continuous: nothing is lost and
  nothing is sent twice. Attaching a session that already has a sink replaces it (the
  last page wins). An unknown id is an error.
- **`terminal_close(id)` accepts an id in `ended`**, which it removes. Closing an
  unknown id stays a no-op.

`worktree_run_hook` sessions (`kind: "command"`) go through the same `SessionOutput`.
They are listed, and can be attached and closed like any session.

### Frontend: restoring the tabs

**What the page remembers.**
- `useTerminalSessions` writes a small record to `sessionStorage` (key
  `gitwand-terminal-tabs`) whenever its tabs change. The record lists each scope's tabs
  in order:
  - `sessionId`, `type`, `title`, `titleManual`, `readOnly`, `cwd`;
  - which tab is active.
- `sessionStorage` survives a reload of the same webview and is empty in a new window
  or after an app restart. That is the lifetime wanted.
- A tab whose `sessionId` is still `-1` (spawn in flight) is not written.

**Restore.** At startup, before any tab is opened, the store calls `terminal_list()` and
reads the record.
- **In the record and listed:** the tab is recreated in its scope and order, with its
  title, manual title, type and read-only flag. Its `sessionId` is the session's id.
  It is attached with `terminal_attach` through a new `attachSession` path in the store,
  alongside `spawnInto`, feeding the same `onOutput` / `onExit` handlers. An ended
  session comes back as an exited tab.
- **In the record, not listed** (closed meanwhile): dropped.
- **Listed, not in the record:** an **unclaimed** session. This happens when
  `sessionStorage` was lost (a webview restored after a crash) or when the session was
  being spawned during the reload.

Restore runs once per page. Until it finishes, `openTab` waits for it, so a new tab
never takes a slot or a session a restored one owns.

**Unclaimed sessions** (workspace).
- A live unclaimed session whose cwd is a task's path is restored as a tab of that
  task. Its type is its `kind` (`shell` for `command`, read-only), and its title is the
  type's default.
- Anything left (a cwd no open task has, an ended unclaimed session) is listed in a
  notice at the top of the task sidebar: "N terminal sessions from before the reload".
  The notice opens a short list (cwd, kind, alive or exit code) with two actions:
  - **Close** per row and **Close all**, which close through `terminal_close`, after
    one confirm for a live agent;
  - **Open in task**, shown when a task of an open repository contains the cwd.
- The notice goes when the list is empty.

**Unclaimed sessions** (classic interface): restored in the scope of the repository
whose path contains the cwd, once that repository is open. Otherwise they stay running
and are closed with the window, as every session is today.

### Replay

- The attach's `replay` event goes to the tab's output path flagged as a replay; it
  sets no unread dot and triggers no repository refresh. The
  emulator gets it through `emu.write(data, { replay: true })`.
- During a replay write:
  - `respond()` sends nothing;
  - title changes and OSC 7501 records still update the tab's state;
  - the hooks that raise OS notifications and tray entries ignore records that arrive
    in a replay.
- After the replay, the surface does what it does after a spawn: it sends the current
  size and runs `kickResize`, so a full-screen program (Claude Code, Codex) redraws. The
  replay rebuilds the scrollback; the redraw rebuilds the screen.
- The replay arrives in one chunk of up to 1 MiB. The output path already buffers up to
  4 MiB per tab until a surface attaches, so it fits.

### Status, permissions, lock

- **Agent status.** Hook events carry the PTY id, which survives the reload. Once the
  tab has its old `sessionId`, `tabBySession` finds it. `useAgentStatus` already keeps
  unmatched hook events for 5 s; restore runs before the workspace mounts its sessions,
  well inside that. A restored agent tab gets `agentSeen` from its kind. Its status
  comes from the replay's last OSC 7501 record or title, then from the next hook event.
- **Permission requests.** The page already re-attaches the permission hub within its
  30 s grace and reads `agentPermissionsPending()`. Cards are placed through
  `deps.locate(sessionId)`. When restore has not finished, `locate` waits for it rather
  than dropping the card.
- **Worktree lock.** `pagehide` still lifts the locks the page set. Once restore puts
  the agent tabs back, `createAgentLock` takes them again (after its debounce). The
  lock's reason names the GitWand pid, which a reload does not change.

### Recovery from a freeze

- The workspace's macOS menu gets **View › Reload Window** (`Cmd+Shift+R`).
- Elsewhere (no native menu, and the workspace has no command palette) the same
  action is the chord `Ctrl+Shift+R`.
- It calls `location.reload()` without disposing anything, with no confirm: what it
  reloads comes back. Unsaved file tabs (Files mode) do not, so when there are any it
  asks first, with the same warning as Back to classic.
- The classic interface's menu is unchanged.

### dev:web

`dev-server.mjs` keeps a node-pty per session (`devPtys`) and kills it when the SSE
request closes. It moves to the Rust model:
- The SSE close drops the sink and keeps the PTY.
- Each `devPtys` entry gets the same 1 MiB buffer, `kind`, last size, and the same
  `ended` list, with the same caps.
- New routes:
  - `GET /api/terminal-list`;
  - `GET /api/terminal-attach?id=` (SSE, same events as `terminal-open`: the buffer as
    one chunk, then live, or then `eof` for an ended session).
- `/api/terminal-close` accepts an ended id.
- A `devPtys` entry with no sink and no attach for 10 minutes is killed, since the dev
  server has no window to tie it to.

`dev:web` runs `claude` and `codex` only; that does not change.

## Testing

- **Rust (`terminal.rs` tests):**
  - output with no sink is buffered and the program does not block;
  - the buffer cap and its trim on a line;
  - `detach_all` then `terminal_attach` gives buffer + live with no gap and no
    duplicate (a session printing a counter);
  - a session that ends detached is listed with its exit code, attach gives buffer then
    `exit`, and it is then gone;
  - the 16-entry and 10-minute caps of `ended`;
  - close of an ended id;
  - attach of an unknown id is an error;
  - a failed send keeps the reader going;
  - run-hook sessions are listed with `kind: "command"`.
- **Parity:** `terminal-list` / `terminal-attach` between Rust and `dev-server.mjs` on a
  `/bin/sh` session that prints a known line, then detach, then attach (same buffer,
  same `kind`, same `alive`).
- **Vitest:**
  - the `sessionStorage` record (written on change, without in-flight tabs);
  - restore (claimed, dropped, unclaimed by task path, unclaimed left for the notice);
  - `openTab` waiting for restore;
  - the emulator sending no response during a replay write (DA1, DSR, OSC 11, OSC 7501
    probe in the replayed text);
  - no OS notification from a replayed blocked record;
  - `locate` waiting for restore;
  - the notice's Close / Close all / Open in task;
  - the menu entry.
- **QA `dev:web`:**
  - two tasks, a shell with a long output and a running `claude` and `codex` each;
    reload:
    - tabs, titles, active tab and output are back;
    - status follows;
    - a pending permission card is still answerable;
    - the lock is back in `git worktree list`;
  - a session that exits during the reload comes back exited;
  - a cleared `sessionStorage` before reload shows the unclaimed path;
  - the classic interface reloads with its terminal tabs.
- **Owed after the slice:** the packaged Tauri app (`Cmd+Shift+R`, a webview reload
  from devtools), Windows, Linux.

## Decisions (my call)

- Reload only; restart left for the daemon decision.
- **1 MiB replay per session; ended sessions kept 16 at most, 10 minutes each.**
  1 MiB covers several screens of a busy agent while bounding 10 tabs to 10 MiB.
- **`sessionStorage` for the tab record, Rust for the truth.** The page remembers how
  its tabs looked; Rust says which sessions exist. Neither alone is enough.
- **The interface switch still closes terminals.** It already confirms, and the two
  interfaces key tabs differently.
- **Unclaimed sessions are shown, never killed.**
- **A reload entry in the workspace menu**, with no confirm unless file tabs are
  unsaved (they do not come back).

## What is left to the builder

- The exact shape of `SessionOutput` and how the run-hook path shares it.
- Where the replay flag travels from `backend.ts` to the emulator.
- The notice's look, within the sidebar's existing styles.
- The texts, in the workspace locales (all five).
