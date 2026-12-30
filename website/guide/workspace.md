---
title: 'The GitWand Workspace: tasks, agents and integration'
description: 'How the GitWand 4 Workspace works: a folder and a branch per task, coding agents side by side, conflicts announced before the merge, permissions, guardrails, restore points, background runs, Actions and Bots.'
---

# The Workspace

The Workspace is the interface GitWand 4 opens for new installations. It is organised by **task**. A task is one piece of work with its own folder (a Git worktree, that is, a second checkout of the same repository) and its own branch. Several tasks move forward side by side, each with its own terminals and agents, without touching each other's files.

You do not need an agent to use it: a task can be yours.

![The Workspace: the tasks on the left, the files changed by the selected task in the middle, the tools on the right](/screenshots/workspace-files.webp)

## Two interfaces, one app

The [classic interface](/guide/desktop) is still there, with the same repositories and the same settings.

- **After an update from GitWand 3**, the first start shows both and asks which one should open. **Decide later** keeps the classic one.
- **At any time**, use the **Classic | Workspace** switch, at the bottom of the Workspace's sidebar and in the classic header.

Some things are only in the classic interface today, such as interactive rebase and the file history. Both work on the same Git repository, so you can switch in the middle of a piece of work.

## Create a task

1. Open a repository. Its tasks appear in the sidebar. The first one is the **main checkout**, the folder you cloned.
2. Click **New task** and name it. GitWand creates the worktree, on a new or an existing branch, starting from the default base, another branch or a pull request.
3. Select the task, then a mode at the top: **Session**, **Files** or **Integration**.

If your project needs more than a checkout to run (an `.env`, dependencies, containers), describe it once in `.gitwandrc`: see [Worktrees](/reference/config#worktrees). GitWand asks before it runs a repository's commands.

When a task is done, **Archive** in its **…** menu removes the worktree GitWand created, after a snapshot, and lists the task under **Archived**, where you can restore it.

## Session: work, or let an agent work

A task with nothing running offers a shell and the agents: **Claude Code, Codex, OpenCode, Antigravity and Vibe**. GitWand uses the ones installed and signed in on your machine.

The sidebar shows the state of each task's agents: working, waiting for your answer, or your turn. The **Waiting first** switch puts the tasks that wait for you on top.

- **Interrupt** ends the current turn, with the agent's own key. **Stop** ends the agent and keeps its tab.
- **Continue** picks a conversation up after a stop, a crash or a restart, for a day.
- When an agent works but its terminal has shown nothing for five minutes, the status bar says so.

Not every agent offers the same thing. Antigravity has no interrupt, and only Claude Code sends its permission requests to GitWand from a terminal.

### Answer a permission request

When Claude Code asks to run a tool, a card shows the exact command or file. **Allow** accepts it once, **Deny** can carry a reason that is sent to Claude. The terminal still answers too, and GitWand never allows anything on its own.

## Files: review and commit

**Files** lists everything the task changed since it left its target branch, committed or not, with the diff, an editor and the commit panel. The panel shows the name and the email the commit will carry, or says that Git has none.

## Integration: bring it back

**Integration** takes the task to its target branch in three steps:

1. **Update** from the target. GitWand takes a snapshot, merges the target into the task, [settles the conflicts that are not decisions](/guide/conflict-resolution) and leaves the others to you.
2. **Push**, then open the pull request.
3. **CI and merge**: follow the checks, then merge.

Opening and merging pull requests from this mode works on GitHub. On the other forges, use the [classic interface](/guide/desktop#pull-requests-merge-requests).

## Conflicts, before they happen

GitWand simulates merges in memory: each task with its target, and the tasks of a repository two by two. The number beside a task counts the files that will need **your** decision. **Integration** names the files, and the other task.

![Integration names the task that touches the same passage](/screenshots/task-integration.webp)

- Only committed work is compared.
- Up to 25 tasks per repository are compared two by two.
- It needs Git 2.38 or later. When GitWand cannot work a merge out, it does not claim "no conflict".

## Guardrails

Open **Guardrails** in the tool rail to refuse a task's agents `git push`, `git commit`, or both. Nothing is held until you choose it, and **Use as my default** applies the choice to your other tasks. A session already open keeps the rules it started with.

::: warning A protection, not a guarantee
An agent that uses `gh`, a forge's API or Git by its full path gets past it. Vibe's commits are not held, and Antigravity has not been checked. While an agent is open, GitWand lists the commits that got past and any move of the main branch. It undoes nothing.
:::

## Restore points

With the [Time Machine](/guide/desktop#time-machine) on, GitWand saves the task's files before each agent turn. The **Restore points** view takes the task back to one of them. It saves the current state first, so a restore can be undone.

## Background runs

A background run gives an agent one instruction and lets it work without a terminal.

1. In a task, click **Run in background…** and write the instruction.
2. Choose the agent (Claude Code, Codex, Vibe or OpenCode) and what it may do: **Read only**, or **May change files in this task**.
3. Check the limits, then **Start run**.

When the run has finished its turn, ask for more or review the result in **Files**. A run works only in a task with its own worktree, and Git pushes are blocked.

| | Claude Code, OpenCode | Codex | Vibe |
|---|---|---|---|
| Edits in the task | Without asking | Without asking, in a sandbox | Without asking |
| Commands | Ask you first | Run in the sandbox | Refused |

Codex runs are not available on Windows yet.

## Actions

An **Action** is a background run saved under a name. **Fix the CI** and **Address the review comments** come with GitWand, your own stay on your computer, and a repository shares its own in `.gitwand/actions/`:

```md
---
name: Write tests
agent: claude
level: write
maxTurns: 40
---
Write tests for what changed on {branch} against {target}, and make them pass.

{diff}
```

GitWand replaces `{branch}`, `{target}`, `{taskName}`, `{diff}`, `{failingChecks}`, `{prComments}` and `{conflictedFiles}` with what it knows of the task. A repository's Action does not start until you have read it and trusted it, and GitWand asks again when the file changes.

## Bots

A **Bot** starts an Action when the CI fails on a task's pull request, on GitHub, while GitWand is open. It is a file in `.gitwand/bots/`:

```md
---
name: Fix the CI
on: ci-failed
action: fix-ci
perDay: 3
---
Why this Bot exists: failing checks are usually small and mechanical.
```

A Bot is off until you turn it on for the repository, and turns itself off when its file or its Action changes. It starts at most `perDay` runs a day (1 to 10, 3 by default), and never while someone is working in the task.

## Keyboard

| | macOS | Windows, Linux |
|---|---|---|
| Session, Files, Integration | `Ctrl+⌘+1`, `2`, `3` | `Ctrl+Shift+1`, `2`, `3` |
| Command palette | `⌘K` | `Ctrl+K` |

The **Help** view of the tool rail explains all of this beside the task, in the app's five languages.
