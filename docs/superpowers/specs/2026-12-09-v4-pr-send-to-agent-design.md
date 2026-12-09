# v4 fifteenth slice — send review comments to the task's agent

**Status:** design, 2026-12-09. Follows the fourteenth slice (the task's pull request in the
split pane, `docs/superpowers/specs/2026-12-09-v4-pr-pane-design.md`), where this was named
"option C".

## Intent

In the workspace, the PR pane shows the task's pull request and its review threads. Today, to
have the task's agent act on a review comment, you copy it by hand from the pane (or GitHub)
into the agent's terminal. This slice adds a button that puts one unresolved thread, or every
unresolved thread, into the agent's input, formatted, so you only read it over, add to it if you
want, and press Enter.

## Decided with the maintainer

- **Paste, never submit.** The text lands in the agent's input line; nothing presses Enter. If
  the agent is working or waiting on a permission, the text waits in its input; nothing is
  validated in its place.
- **Target:** the task's terminal tab that runs an agent (`agentSeen !== null`, alive); with
  several, the one used last (the task's active tab when it is an agent tab, else the most
  recently active agent tab). The task's centre then switches to Session mode on that tab and
  focuses its terminal, so you see what was pasted.
- **No agent in the task:** the buttons are disabled, with the reason "Start an agent in this
  task". No agent is launched for you (pasting into an agent that is still starting is lost).
- **Two buttons:** "Send to agent" on each unresolved thread (in the Diff tab's inline threads
  and in the Info tab's comment list), and "Send all to agent" in the Diff tab's bar, which sends
  every unresolved thread of the whole PR at once, every file included (not only the file the
  Diff tab shows), ordered by file then line.
- **The pasted text is English** (agents work best in it; review text often is), a short
  instruction then one numbered item per thread, each with file, line and the whole exchange
  (first comment and replies, each with its author):

  ```
  Address these review comments on PR #14 (task/qa9-quick):

  1. qa14.txt:1 — devlint:
     QA thread on line 1
     ↳ devlint:
       Reply from the workspace PR pane
  2. qa14.txt:3 — devlint:
     QA thread on line 3
  ```

  A single thread uses the same shape with one item ("Address this review comment…"). (The
  maintainer approved the quoted one-line form; bodies are put on their own indented lines
  instead, my call, so a multi-line body or one with quotes stays unambiguous — every body line
  is indented under its author.)
- **Sending changes nothing on the forge or in GitWand's state:** it does not resolve the thread,
  post anything, or mark the thread as sent. Resolving stays your act, once the work is done.
- **Approach 1** (below): a function provided by the workspace, injected by the PR components.

## Goals

1. "Send to agent" on each unresolved review thread, and "Send all to agent", in the PR pane only.
2. The text is pasted through the terminal's own paste path, so the agent's bracketed-paste mode
   is honoured and a multi-line text arrives as one paste, not as several submitted lines.
3. Session mode on the target tab, terminal focused, after sending.
4. Disabled with its reason when the task has no live agent tab.

## Non-goals

- Submitting (Enter), queueing until the agent is idle, or any automatic follow-up.
- Launching an agent.
- Resolving, replying or marking threads.
- Sending a non-review comment (the PR's conversation comments), the PR description, CI
  failures or a diff selection — possible later, not now.
- v3's PR view: no button there.
- Forges other than GitHub (the pane itself is GitHub-only).

## Anti-goals

- Anything that presses Enter in the agent's terminal, or writes into a tab that is not an
  agent's.
- Writing raw into the PTY so that each newline submits a line.
- Changing v3 behaviour, or growing the main chunk (its budget has no margin).

## Constraints

- AGENTS.md: strings of the workspace preview through `tw()` in `locales/workspace/<code>.ts`,
  5 languages; never import `utils/workspaceStrings.ts` statically from code in the main chunk
  (`PrDetailView` and `PrCommentThread` are in a lazy chunk — check where each new string lives).
  New files declared in `map/domains.mjs` (a `.vue` also in `FATES`).
- The pasted text itself is not translated (English, decided above); the button labels and the
  disabled reason are.
- Budgets: main chunk 1,021 KB with no margin; total assets 5,266 KB (5,263 measured). Any raise
  needs the maintainer.
- `usePrPanel.ts` unchanged; v3's `PrDetailView` / `PrCommentThread` behaviour unchanged (the
  buttons only exist when the injected function is present, as with `PR_PANE_KEY`).
- Review text is untrusted: it is pasted as text into the agent, never run by GitWand. Strip
  control characters (C0 except `\n` and `\t`, and C1, including ESC) from every comment body,
  author and path before pasting, so a comment cannot end the bracketed paste or inject terminal
  sequences.

## Approaches

1. **A function provided by the workspace — chosen.** `WorkspaceBody` provides, under a new key
   (like the fourteenth slice's `PR_PANE_KEY`), a "send to the task's agent" function and its
   availability (enabled, or the disabled reason). `PrCommentThread` and the Diff tab's bar show
   the buttons only when it is provided. The function picks the tab, switches to Session mode,
   and pastes through `TerminalSurface`'s paste path, which gains "paste this text" next to its
   existing "paste the clipboard" (`pasteInto`).
2. **Events up the tree.** New emits through `PrCommentThread` → `PrInlineDiff` → `PrDetailView`
   → `PrPane` → `WorkspaceBody`. Same result, more v3 code and bytes for nothing.
3. **Clipboard.** Copy the formatted text, switch to Session and focus; you press ⌘V then
   Enter. Simplest, but one more keystroke and your clipboard is overwritten.

## What exists that this builds on

- `components/terminal/TerminalSurface.vue` `pasteInto(tabId)`: pastes the clipboard through the
  tab's terminal (bracketed paste honoured), then `onData` → `sessions.write`. One
  `TerminalSurface` per task path stays mounted under `v-show` in `WorkspaceBody`.
- `composables/useTerminalSessions.ts`: tabs per scope with `alive`, `agentSeen`, `status`;
  `activeTabId(scope)`.
- `workspace/useTaskMode.ts` `setMode(path, "session")`.
- The PR panel's comments (`usePrPanel`): review comments carry path, line, author, body, a
  thread link (`in_reply_to` / thread id) and `resolved`. The fourteenth slice's pane picks the
  first tab from `resolved === false`.

## Calls made after the builder check (mine, not the maintainer's)

1. **Sendable thread:** a thread whose first comment's `resolved` is not `true` (GitHub, the
   pane's only forge, always sets it; `undefined` is shown rather than hidden). Replies are
   grouped under their thread as the Diff tab already groups them.
2. **Line shown:** `line`, else `original_line` followed by ` (outdated)`; a range `start-end`
   when `start_line` is set; ` (old side)` for a comment on the old side of the diff. A thread
   with neither line is sent with its file only.
3. **"Used last":** `useTerminalSessions` tabs gain a `lastActiveAt` time, set whenever a tab
   becomes the scope's active tab; the target is the live agent tab with the greatest one. An
   exited agent tab (`alive === false`) does not count: with no live agent tab, the buttons are
   disabled.
4. **Never a raw write:** the paste always goes through the tab's terminal (`term.paste`, which
   wraps it in bracketed paste when the agent asked for it). After switching to Session mode the
   send waits for that tab's terminal to exist (a few frames, bounded at about 2 s); if it never
   does, nothing is written and an error line says so. `pasteInto`'s raw `sendInput` fallback is
   never used by this feature.
5. **Nothing to send:** "Send all to agent" is disabled with "No unresolved review comments";
   the per-thread button exists only on sendable threads.
6. **Failure:** a send that writes nothing (tab gone, terminal never ready, session closed) shows
   a short error line in the PR pane ("Could not paste into the agent's terminal"), cleared by
   the next send.
7. **Sanitising is tested:** the formatter is a pure function, tested with a body containing
   `\x1b[201~`, other ESC sequences, C1 characters and CR; CR is dropped, `\n` and `\t` kept.
8. **Strings:** the injected object carries the labels and the disabled reason, already
   translated by the workspace through `tw()`, so `PrCommentThread` and `PrDetailView` import no
   workspace strings.

### Amendments made during execution (2026-12-09)

- **Call 3, where "used last" is recorded:** `useTerminalSessions` tabs did not gain
  `lastActiveAt`. The main chunk had no room, so the last-active record moved to a lazy tracker
  in `workspace/agentTab.ts` (`createActiveTracker`); the rule itself (the live agent tab
  activated last) is unchanged.
- **Call 4, bracketed paste required (final review):** `term.paste` only brackets the text when
  the app turned bracketed paste on; otherwise its newlines reach the app as Enter, which would
  submit lines (a shell tab whose agent was quit, or an agent still starting). The send now
  fails closed: a terminal without bracketed paste gets nothing, and the failure line of call 6
  shows ("Could not paste into the agent's terminal").
- **Call 2, outdated comments (final review):** when `line` is null, `original_line` is written
  alone with ` (outdated)` and no range, since `start_line` belongs to the current diff and the
  API gives no original start line.

## Left to the builder

- How the provided function reaches `TerminalSurface`'s paste (an exposed method on the
  surface, or a small registry per task path) and how it waits for the surface after switching
  to Session mode.
- The exact grouping of comments into threads from what `usePrPanel` exposes (the formatter
  works on the PR's full comment list, not the Diff tab's per-file view).
- Where "Send to agent" sits in the Info tab's comment list and the thread's action row, and the
  button's look (the workspace's `btn btn--ghost btn--sm` convention).

## Manual QA owed

dev:web on `devlint/gitwant-git-tests` (a task with a PR and threads, an agent tab running
Claude Code): one thread, all threads, a multi-line comment arrives as one paste, nothing
submitted, disabled without an agent, v3's PR view unchanged. Tauri (packaged macOS), Windows
and Linux after.
