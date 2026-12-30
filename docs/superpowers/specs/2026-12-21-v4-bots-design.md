# v4 Bots (background agents, slice 6) — design

_2026-12-21. Parent spec: `2026-12-18-v4-background-agents-design.md` ("Actions and Bots", "Rules for both"). Builds on slice 5, Actions (`docs/superpowers/plans/2026-12-20-v4-actions.md`)._

## Intent

An Action is a saved instruction launched by hand. A **Bot** is the same Action started by an event that happens while the maintainer is doing something else: in this slice, the CI failing on a task's PR (review comments come in a later slice, see "Review comments: a later slice"). The Bot starts a run in that task's worktree, and its result waits in Files and Integration for review. The point is to have a first attempt ready when the maintainer comes back to the task, not to act on their behalf.

Bots are about what arrives **from outside, while nobody is looking**. Events the maintainer causes themself, in front of the screen, get a button instead (see "Decided by the maintainer").

## Goals

- One trigger in this slice: a failing check on a task's PR. The file format reserves `review-comment` for the later slice.
- A Bot is a file in `.gitwand/bots/` that names an Action and a trigger.
- Bots are off by default and enabled per repository, with a daily limit.
- The activity feed says which Bot started a run, and why; and why a Bot did not start one (limit reached, session live, not trusted).
- A hard block on pushing from any run (Action, Bot or plain), not only an instruction.

## Non-goals

- The time-window trigger (postponed: it needs a scheduler and a task created for it).
- The "task created" trigger (removed, see below).
- The "conflicts after an update" trigger (turned into a button, see below).
- Reacting while GitWand is closed (daemon or server-side; a separate decision).
- The `review-comment` trigger (later slice, see below).
- Moving the custom automations (`useCustomAutomations`) under Bots.
- Bots in the classic (3.x) interface.

## Anti-goals

- A Bot that pushes, merges, publishes a comment, replies on a PR or closes anything.
- A Bot that reacts to its own work: the CI failing again on its fix is not a new trigger without end.
- A cloned repository that can start an agent without the user having trusted the files and enabled the Bot.
- A Bot that starts while the maintainer's own agent session runs in the task.

## Decided by the maintainer (2026-12-21)

1. **Format**: one file per Bot in `.gitwand/bots/`, apart from Actions (decided at slice 5).
2. **Triggers kept**: `ci-failed` in this slice; `review-comment` in a later slice (decided after the builder check, see 7). Time window postponed. "Task created" removed from Bots: the worktree setup hooks (v3.13, `afterCreation.ts`) already do the deterministic setup, and the user is in front of the screen when a task is created. (A "launch this Action" option in the new-task dialog was mentioned as the alternative; it is not part of this slice.)
3. **Conflicts**: not a Bot. Conflicts only appear when the user clicks Update in Integration, so they are there. Instead, a **"Give the rest to the agent"** button in Integration, on the files the engine left (`IntegrationResidual`), launching a built-in contextual Action, like "Fix the CI". GitWand's engine has already resolved what it is sure of by then; the agent only gets the residual.
4. **Custom automations stay as they are**: they are not automatic (a button in the classic merge editor), run a shell command, not an agent.
5. **The rules of the parent spec hold**: nothing irreversible, opt-in per repository, 3 runs per Bot per day by default, one Bot run at a time per task, no run while a person's session is live, no loop, trust as for repository Actions, active only while the app is open.
6. The proposals below were approved as a whole ("ok on est bon").
7. **After the builder check (2026-12-21)**: GitWand does not see GitHub PR comments today (`gh pr list` does not request `comments`, the REST list has none, the dev-server sets no count; where a count exists it misses inline review comments), and the poller's event carries the PR's author, not the comment's. So **this slice ships `ci-failed` only**; `review-comment` gets its own slice with a real comment source.
8. **Third-party text without a form**: slice 5 made an Action using `{failingChecks}` or `{prComments}` always open the form. For a Bot, **enabling it at "may change files" counts as consent**, and the enable dialog says so in a sentence (the run will act on CI output without anyone reading it first). For the later `review-comment` slice, only comments from collaborators count.

### Approved proposals

- **P1. A Bot carries no instruction.** Its file says the trigger (`on:`), the Action it starts (`action:`, the key of a repository or built-in Action) and an optional `perDay`. The instruction lives in the Action: one file to trust and to read, and an Action is tried by hand before it is automated.
- **P2. The level is chosen when enabling the Bot.** A repository Action at write level asks for confirmation at each launch; nobody is there to confirm a Bot. Enabling a Bot in a repository is that confirmation: the user picks "read" or "may change files" once, per Bot, and can disable or lower it at any time. The Action's level stays a suggestion, shown in the enable dialog.
- **P3. Where events come from**: CI state the webview already polls (`statusCheckRollup` on the `gh` path, check-runs on REST), not a new backend process: "only while the app is open" follows by construction. Refined after the builder check, see "Builder's calls" B1-B2.
- **P4. Prerequisites first**: the hard push block, and the origin (Action or Bot, and the event) recorded on the run (`RunRecord`) and shown in the feed. Both were left open by slice 5 (its follow-ups (a) and (f)).
- **P5. Debounce comments** (for the later slice): comments on the same PR within a quiet minute are one trigger, one run.
- **P6. An event while a session is live is dropped, not queued.** The feed entry stays, with a line saying the Bot did not start and a button to launch the Action by hand.

## Approaches considered

- **Chosen: a Bot engine in the webview, on the existing poller.** Events already arrive there, the run machinery (`useRuns`) and the catalog/trust are there. Works only while the app is open, which is the rule.
- **A Rust backend watcher.** Would survive a closed window only if the app keeps running, adds a second source of PR state and duplicates trust and catalog logic. Rejected.
- **Bots as an `on:` key in Action files.** One file fewer, but mixes "what to do" and "when to do it", and a repository Action then becomes automatic by a commit. Rejected at slice 5 (separate files).

## The Bot file

`.gitwand/bots/<name>.md`, read from the task worktree like Actions (same limits: at most 50 files, 32 KiB each, symlinks refused, hashed over raw bytes; same parser rules: strict keys, no YAML library, invisible/bidi characters and lone CR refused).

```
---
name: Fix the CI
on: ci-failed
action: fix-ci
perDay: 3
---
Optional free text: why this Bot exists. Shown, never sent to the agent.
```

- `on`: `ci-failed`. Required. `review-comment` is read as "not supported yet" (listed with its sentence, not enable-able) until its slice.
- `action`: an Action key from the catalog (repository, built-in; not personal: a repository file must not depend on one user's settings). Required. An unknown key makes the Bot listed with its sentence and not enable-able.
- `perDay`: 1–10, default 3.
- `name`, `description`: as for Actions.
- No `level`, `agent`, `maxTurns`, `startWithoutAsking`: those come from the Action and from the enable choice (P2). An unknown key is an error, as for Actions.

Trust covers the Bot file and the Action file it names: a Bot can be enabled only when both are trusted, and becomes "changed since you trusted it" (and stops) if either changes.

## Enabling

- Per repository, per Bot, stored in the webview's localStorage beside Action trust, keyed by repository root and Bot file name, with the chosen level and the content hashes of both files at enable time.
- A changed hash disables the Bot until trusted and enabled again.
- The dialog states that the run acts on CI output nobody reads first (decision 8).
- Where: a "Bots" list in the Actions area (picker or Help-adjacent pane — builder's call), each Bot with its state (off, on at read, on at write, changed, error) and an enable dialog showing the trigger, the Action's full text, the suggested level and the level choice.

## When a Bot fires

On a routed event for task T on PR P:

1. Match enabled Bots of T's repository whose `on` matches. Main task (main checkout) is never a target: no Bot runs there.
2. Skip, with a feed line, when: the Bot is not trusted/enabled; its daily count is reached ("stops for the day", once per day in the feed); any run (Bot, Action or plain) is already active in T (B3); a person's agent session is live in T (P6); the event was caused by the Bot's own run (see loops).
4. Start the Action as a run in T at the enabled level, with the Action's agent and limits, its variables filled in (`{failingChecks}`, `{prComments}`…), with no form. The run records its origin (bot name, trigger, PR, event).
5. Feed entry: "Bot <name> started a run on <task>: <reason>", linking to the run.

### No loops

- A run started by a Bot never pushes (hard block), so the CI cannot run on its commits unless the user pushes them. When the user pushes and the CI fails again, that is a new event and counts against the daily limit: it is not suppressed, only limited.
- One failure state fires once: the same failing head commit does not fire again on the next poll; a new head commit that fails again is a new event.
- Daily counts are per Bot and repository, by local calendar day, persisted so a reload does not reset them.

## Hard push block (prerequisite)

Every run (not only Bot runs) gets a git environment in which `git push` fails, instead of relying on the instruction and the permission cards. Constraint: it must not disable the repository's own hooks or change the worktree's config on disk. The mechanism is the builder's (for example process-level `GIT_CONFIG_COUNT` entries that make every push URL unusable, or a `pushInsteadOf` to an invalid scheme), checked for all four agents (Claude, Codex, Vibe, OpenCode). Known limit, to state in the help text and the spec: an agent that calls `gh` or the forge API directly is not stopped by a git-level block; publishing through `gh` stays forbidden by the instruction and, for Claude, by the permission cards.

## Origin on the run (prerequisite)

`RunRecord` gains an optional origin: `{ kind: "action", key, source }` or `{ kind: "bot", bot, trigger, prUrl, eventId }`. Shown in the run's header and in the feed. Used by the engine for "one Bot run at a time per task" and for loop checks.

## Builder's calls (after the builder check, mine, to check)

- **B1. Independent of notification settings.** The workspace poller stops at notification level "none", drops CI events at level "reviews", and with "by people" drops events on PRs opened by bots. Bots must not depend on that: the engine reads CI state before those filters (or from its own light check), and keeps polling while at least one Bot is enabled.
- **B2. Task PRs, not the Launchpad list.** The Launchpad poller looks at the 10 newest open PRs per repository, skips snoozed PRs and runs only while the workspace is mounted. The engine checks the PR of each task of a repository with an enabled Bot (found by the task's branch), whatever its rank or snooze.
- **B3. Any active run blocks.** Two agents in one worktree is never right, whatever started the first.
- **B4. The residual is locked while the agent works on it.** During a "Give the rest to the agent" run, Integration's merge editor, Finish and Abort are disabled, with a line saying why; the residual is read again when the run ends.
- **B5. Permission cards with nobody there.** A Bot run that asks (Claude at write level) waits on its card as any run does; the feed says the Bot's run is waiting for an answer, and the task rises in the sidebar as for any waiting agent. No automatic answer.

## Review comments: a later slice

What it needs, found by the builder check: a comment source per forge (conversation comments, inline review comments, review bodies), each with its author and id; the signed-in user's login, to ignore their own comments; only collaborators' comments counted (decision 8); a quiet minute before firing (P5); dev-server routes and parity. Extra API calls per poll, to measure against rate limits.

## The conflicts button

In Integration, on the residual (files GitWand's engine left after an update), a "Give the rest to the agent" button. It launches a new built-in Action, `resolve-conflicts`, whose instruction lists the conflicted files left and asks the agent to resolve them in the worktree, without committing the merge and without pushing; the user finishes the merge in Integration. It opens the launch form like the other contextual buttons. Replaceable by a repository or personal Action with the same key, as the built-ins are.

## i18n, help

- All strings in `locales/workspace/<code>.ts` (5 languages).
- The Help pane gets a "Bots" topic: the trigger that exists, that Bots are off by default, the daily limit, that they never push, and that they only react while GitWand is open.

## Creating a Bot (added 2026-12-29)

Until then a Bot file was written by hand only, and an empty list did not say how to begin.

- "Create a Bot…" in the Bots section opens a form: name, Action, runs a day. The trigger is `ci-failed`, the only one supported.
- The file name comes from the name (no accents, `-2`, `-3`… past the names taken) and is shown before the write.
- Offered Actions: repository and built-in ones a Bot can start. Left out: personal Actions, files in error, `{prComments}` (P1, consent) and `{conflictedFiles}` (a failing CI leaves none).
- `run_bot_create` creates one new file in the task's worktree: exclusive open, never over a file, never through a link. No commit is made.
- Creating is not turning on: the Bot is off, nothing is trusted, and the enable dialog still shows both texts.
- Not included: editing or deleting a Bot from GitWand, and the note under the header.

## Left to the builder

- The push-block mechanism (above), and its tests per agent.
- Where the Bots list and enable dialog sit in the UI.
- How "a person's agent session is live in the task" is read (terminal sessions of the task with an agent running, `agentAttention`/`useTerminalSessions`).
- The dev-server route for listing `.gitwand/bots/` (registry + parity, as for `run_actions_list`).
- Exact feed kinds and their texts.

## QA to plan

- dev:web on `devlint/gitwant-git-tests`: a Bot on `ci-failed` with a failing workflow on a task PR (also with notifications at "none", and on a PR beyond the 10 newest); the same failing commit not firing twice; the limit reached; a running Action blocking the Bot; a waiting permission card shown in the feed; a live session (dropped, button in the feed); an edited Bot or Action file (disabled); push attempt from a run refused; the conflicts button after an update with a residual.
- Tauri packaged: the push block with each agent.
