# v4 — What two tasks will run into, against each other: Implementation Plan

> **For agentic workers:** execute task by task (superpowers:executing-plans, or subagent-driven-development). Steps use checkbox (`- [ ]`) syntax.

**Goal:** before either lands, a task says which other tasks of its repository it will conflict with, on which files, and how many need a decision: "meets *Fix login* in `useRepo.ts`".

**Architecture:** no new backend command. The store of the previous slice (`useTaskMeetings`) also simulates pairs of tasks with `predict_merge`, once per pair of commits, after the reads against the target. A pure function then removes what is not about the pair. The row and Integration read that one result.

**Follows:** `2026-12-28-v4-task-meets-target.md` (merged in `v4`, 62ac9aec). Its constraints and rulings hold here: unknown is never zero, no program and no network access, commits only, as of the last fetch, the unit is the file, one simulation at a time, none while the window is hidden.

**Branch:** `v4-task-meets-task`, from `v4`. Merged locally when green; pushing is the maintainer's.

## Not in this slice

The merge order; telling an agent about a conflict; an activity feed entry; tasks of different repositories; uncommitted work.

## Measured before writing (2026-12-28)

- **A plain pair accuses the wrong task.** A is up to date with `main`, B is behind and conflicts with `main` in `shared`; A never touched `shared`. Merging B into A still reports `shared`.
- **The rule that fixes it:** drop from a pair every file that either task already meets its own target on. On 349 random pairs, 94 conflicted when compared plainly, and 41 of those named at least one wrong file. With the rule, none was wrong and none was missed, against the reference (A lands in the target, then B is merged, minus B's own conflicts with the target). In 24 further cases A itself conflicts with the target, so there is no reference to compare with.
- **What the rule gives up:** a file that meets both the target and another task is announced against the target only.
- **Cost of git:** 24 ms per pair (median), 63 ms at most, on 260 pairs of this repository. Ten tasks are 45 pairs, about 1 s of git; a commit in one task costs nine.
- The merges of this repository since June hold no conflict between branches replayed at their final state, nor at the state they had when the first one landed: they say nothing about the wording or the noise. The 2026-12-22 report, with its own sampling, found 19 conflicting pairs of 107.

## Rulings

- **Which tasks are compared:** same repository (`commonDir`), a branch, at least one commit of its own (`ahead > 0`), not its own target, no merge under way, and a known meeting with its target (`clean` or `conflicts`). If that meeting is unknown, so are the task's pairs: the rule cannot be applied.
- **Which pairs are not simulated:** same commit; one task's target is the other's branch (a stack: the target's meeting already says it).
- **One order per pair**, by commit id, with the `.gitwandrc` of the first: both rows show the same numbers.
- **25 tasks per repository** (300 pairs). Past that, the selected task and the first ones listed are compared (a stable choice: by recent reads, tasks would come and go); Integration says how many were not.
- **The target comes first.** A pair is simulated only when no read against a target is due.
- **One chip on the row.** Its number is the distinct files that need a decision, target and tasks together; its tooltip has one sentence per source. No second chip.
- **Not on the home, not in the badge.** Until one of the two lands there is nothing to do, and once it lands the existing line against the target takes over. Confirmed by the maintainer, 2026-12-28.

## File structure

Paths are under `apps/desktop/src/`.

| File | Role |
|---|---|
| `workspace/taskPairs.ts` (new) | pure: tasks to compare, pairs, the rule, what a task meets |
| `workspace/useTaskMeetings.ts` | keeps each task's head; queues and caches the pairs |
| `workspace/taskMeeting.ts` | the row's text and number, with the other tasks |
| `TaskRow.vue`, `TaskSidebar.vue`, `IntegrationMode.vue`, `WorkspaceBody.vue` | readers |
| `locales/workspace/*.ts`, `map/domains.mjs` | strings, declaration |

---

### Task 1: the pure part

```ts
export interface PairTask {
  path: string; repo: string; branch: string; head: string;
  targetBranch: string | null;
  /** Against its target; the task is not compared without one. */
  meeting: Extract<Meeting, { kind: "clean" | "conflicts" }>;
}
export interface TaskPair { a: PairTask; b: PairTask } // a.head < b.head
export function pairsOf(tasks: readonly PairTask[], first: string | null): { pairs: TaskPair[]; left: number };
/** What is about the pair: without the files either task meets its target on. */
export function ownFiles(pair: TaskPair, meeting: Meeting): MeetingFile[];
export interface TaskEncounter { path: string; files: MeetingFile[]; toDecide: number }
```

- [x] Tests first: each ruling above on which tasks and pairs; the same result whichever order the tasks come in; the 25 limit, with the selected task always in.
- [x] A test on real repositories runs the case "A accused for B's conflict", and the same case with a real conflict in another file, which stays. Commit.

### Task 2: the store

`useTaskMeetings` also returns `encounters: ReadonlyMap<path, TaskEncounter[]>` and `notCompared: ReadonlyMap<repo, number>`.

- [x] Keep the head and `ahead` that `readTargetFacts` already returns: no new git read.
- [x] Pairs are recomputed when a head or a target meeting changes. Order of work: what Integration asks, the reads against a target that are due, the pairs of the selected task, the other pairs.
- [x] A cache of its own, 1000 results: sharing the 200 of the targets would drop them. Same 60 s before a failed pair is tried again.
- [x] A task whose head moved loses its encounters at once, on both rows. A removed or archived task leaves the others' lists.
- [x] A failed pair is absent, never "no conflict".
- [x] Tests with a fake clock and fake readers: ten tasks cost 45 simulations, one commit costs 9 more, a target that moves without changing heads costs none; never two at once; hidden window; an answer that arrives after a head moved. Commit.

### Task 3: the row

- [x] The chip's number: distinct paths to decide, target and encounters together. Tooltip and spoken text add one sentence per task: "Will conflict with the task Fix login (committed work): 1 file needs your decision, useRepo.ts". Two tasks at most, then "and N more".
- [x] A task with an encounter only (nothing against its target) shows the chip.
- [x] Strings in the 5 dictionaries, component tests, accessible name. Commit.

### Task 4: Integration

- [x] Below the prediction against the target, a list "With other tasks": the task's name, a button that selects it, then its files with what each needs (`meetingFileText`), five at most in all, then "and N more". Nothing is drawn when the list is empty.
- [x] When tasks were left out by the limit, one line says how many.
- [x] Test: the number on the row and in Integration comes from the same object. Keyboard and focus. Commit.

### Task 5: proof, QA, documents

- [x] **Does it tell the truth?** Scratch repository: for 50 random pairs, land A in the target with a real `git merge`, then merge B. Files in conflict must be the encounter's plus B's own against the target. Each difference is explained in the merge note.
- [x] **Does it stay cheap?** Ten tasks on a clone of this repository: a cold pass, then one commit, engine included. If the cold pass exceeds 15 s, stop and report.
- [x] QA in `dev:web` on scratch repositories: two tasks that meet, a third that does not; one lands and the chip moves to the target; a stack; a removed task; keyboard, spoken names, both themes.
- [x] Whole suites once (cargo, vitest in parts, parity), type check, bundle check.
- [x] `CHANGELOG.md` (Unreleased), `ROADMAP.md`, the Help pane's sentence. Merge locally into `v4`.

## Review focus

- A conflict with the target is never blamed on another task (Task 1).
- Pairs never delay the reads against the target (Task 2).
- A pair that was not computed is never read as "no conflict" (Tasks 2 to 4).
- Both rows of a pair, and Integration, say the same thing (Tasks 1, 3, 4).

## As built (2026-12-28)

- **Truth:** 61 random pairs (files edited and deleted, one side up to date or not) landed with real merges: the announced files are git's, 0 difference. 12 more had a first task that conflicts with the target itself.
- **Cost:** ten tasks that all conflict, each in several of four large files: 13.9 s for the cold pass (310 ms a pair, engine included, through the dev-server's Node code), 2.3 s for one commit. This is close to the 15 s limit and the worst case; pairs that do not conflict cost git's 24 ms.
- **QA in `dev:web`:** two tasks that meet, a stack, one landing (the mark moves to the target), a file that meets both, focus after a link used from the keyboard, both themes.
