# v4 — What a task will run into, against its target: Implementation Plan

> **For agentic workers:** execute task by task (superpowers:executing-plans, or subagent-driven-development). Steps use checkbox (`- [ ]`) syntax.

**Goal:** every task row and the home say, without opening Integration, which files of the task will conflict with its target and how many need a decision.

**Architecture:** one backend command simulates a merge of two commit ids with `git merge-tree` and returns the conflicted files. The frontend passes them through the engine, once per pair of ids. One store holds the results; the row, the home and Integration all read it, so they cannot disagree. The command takes two ids, not `HEAD`: the next slice (task against task) calls it as it is.

**Decided by the maintainer (2026-12-28):** this is the priority of 4.0. GitWand announces what will collide, and where; it does not promise that most of it settles itself (measured 2026-12-22: 16 hunks of 42, at least 9 of them wrong; the two engine defects behind that were fixed in 3.15.3, not measured again).

**Branch:** `v4-task-meets-target`, from `v4`. Merged locally when green; pushing is the maintainer's.

## Not in this slice

Task against task; the merge order; work not committed yet; what the agent is told about a conflict; a journal of what the engine settled.

## Facts checked before writing (git 2.54, scratch repository)

- `git -c merge.conflictStyle=diff3 merge-tree --write-tree -z <ours> <theirs>` lists the same conflicted paths as a real `git merge`: text, binary, symlink, modify/delete, and a file renamed on one side. `preview_merge`, which Integration uses today, pairs files by name and has no notion of a rename.
- Exit code 1 means "conflicts"; the conflicted text, markers and base included, is the blob of that path in the tree it returns. Names are raw with `-z`.
- With `GIT_OBJECT_DIRECTORY` set to a scratch folder and the repository's own objects as `GIT_ALTERNATE_OBJECT_DIRECTORIES`, nothing is added to the repository.
- **`merge-tree` runs a configured merge driver** (`merge.<name>.driver`), a program of the user's choice.

## Global constraints

- **Unknown is never zero.** No target, git too old, a failed read, a pair not computed yet: nothing is drawn, and the reason is available where the user asks (Integration).
- **A prediction starts no program and no network access.** Refuse when a merge driver is configured; pin `merge.renormalize=false` (it would run clean/smudge filters); set `GIT_NO_LAZY_FETCH=1` (a partial clone would fetch).
- Ids reach git only after a full-hex check (40 or 64 digits). Arguments are discrete, never interpolated. `cwd` is a `RepoDir`.
- At most one simulation at a time for the whole workspace, none while the window is hidden, none in a folder that may not be used (`useRepoAdmission`).
- New code is lazy (workspace chunk). Main chunk unchanged; the total budget may be raised to the measured value and reported.
- Every new string in the 5 workspace dictionaries. `docs/v4/` is not regenerated.
- `cargo fmt` before each Rust commit. Parity suites run alone on this Mac, `--maxWorkers=4`.

## Rulings

- **Commits only.** An agent that has not committed is not seen. The row's tooltip says "committed work". Predicting from the restore-point tree is the follow-up if this proves too late in practice.
- **As of the last fetch.** Only the shown task's repository is fetched every 30 s; the others are compared with what was last fetched. No new fetch is added.
- **The unit is the file**, as in Integration today. The number of passages is in the tooltip.
- **The row shows a chip only when at least one file needs a decision.** Conflicts the engine would settle appear in the tooltip and in Integration, not as a chip.
- **A merge already under way wins:** while `TaskStat.conflicts > 0`, no prediction is made or shown.
- **Rename settings are not pinned** (unlike the combined diff): the prediction must match the merge the user would get with their own configuration.

## File structure

| File | Role |
|---|---|
| `src-tauri/src/commands/merge_prediction.rs` (new) | `predict_merge`, its parsing, its Rust tests |
| `dev-merge-prediction.mjs` (new) + route in `dev-server.mjs` | the Node twin |
| `src/utils/backend-merge-prediction.ts` (new) | typed wrapper |
| `src/utils/previewFiles.ts` (new) | options and classification, moved out of `useMergePreview.ts` |
| `src/workspace/taskMeeting.ts` (new) | pure: key, result of a pair, what the row says |
| `src/workspace/useTaskMeetings.ts` (new) | the store: queue, cache, triggers |
| `useIntegrationState.ts`, `TaskRow.vue`, `TaskSidebar.vue`, `homeItems.ts`, `homeOpen.ts`, `HomeView.vue`, `WorkspaceBody.vue` | readers |
| `commandRegistry.ts`, `map/domains.mjs`, `lib.rs`, `examples/parity_probe.rs` | registration |

Paths are under `apps/desktop/`.

---

### Task 1: `predict_merge` in Rust

```rust
#[derive(Serialize)]
pub(crate) struct MergePrediction {
    /// "ok"; "git-too-old" (< 2.38); "merge-driver" (one is configured).
    state: &'static str,
    files: Vec<PredictedConflict>, // sorted by path; empty: merges cleanly
}
#[derive(Serialize)]
pub(crate) struct PredictedConflict {
    path: String,
    /// "text": `content` holds the diff3 markers. "whole": only a person can
    /// choose (binary, link, submodule, deleted on one side). "too-large".
    kind: &'static str,
    content: String,
}
#[tauri::command]
pub(crate) async fn predict_merge(cwd: RepoDir, ours: String, theirs: String)
    -> Result<MergePrediction, String>
```

- [ ] Tests first, on real repositories (`TempRepo`):
  - clean merge → `ok`, no file; nothing to merge (`theirs` an ancestor) → same;
  - the six cases of "Facts" (text, `é.txt`, binary, link, deleted on one side, renamed on one side): kinds as documented, and the path list equals `git diff --name-only --diff-filter=U -z` after a real merge in a copy;
  - the same file added on both sides → `text`, with an empty base;
  - ids refused: `HEAD`, a branch, `--output=x`, a short id;
  - the repository's object count and `git status` are the same before and after, and the scratch folder is gone, also after an error;
  - a driver that would create a file: `merge-driver`, and the file is not created;
  - unrelated histories → `Err`, not an empty list.
- [ ] Implement: version guard (`combined::supports_combined_diff`), driver check (`git config --get-regexp ^merge\..*\.driver$`, any scope), then `merge-tree` in a `ScratchDir`. Read the blobs with one `git cat-file --batch`, same environment.
- [ ] A path is `text` when stages 2 and 3 are both regular files and its blob in the result tree is valid UTF-8 without NUL; otherwise `whole`. Limits: 1 MB per file, 200 files read; past them `too-large`.
- [ ] `spawn_blocking`; the shared repository lock held only while the merge reads `.gitattributes`, as in `combined/replay.rs`.
- [ ] Register in `generate_handler!`, add `predict_merge_parity` and its probe command. `cargo fmt`, clippy, commit.

### Task 2: the Node twin and parity

- [ ] `GET /api/predict-merge?cwd&ours&theirs`, same shape, same limits, same environment.
- [ ] `tests/parity/predict-merge.test.mjs`: each case of Task 1 returns the same value on both sides, refusals included.
- [ ] Wrapper, `commandRegistry.ts` entry with its route, domain in `map/domains.mjs`. Commit.

### Task 3: one way to classify

- [ ] Move `buildPreviewOptions` and the per-file part of `summarize` from `useMergePreview.ts` to `previewFiles.ts`, unchanged. The existing tests of `useMergePreview` pass without being edited: that is the proof.
- [ ] `taskMeeting.ts`:

```ts
export interface MeetingFile { path: string; passages: number; toDecide: number }
export type Meeting =
  | { kind: "clean" }
  | { kind: "conflicts"; files: MeetingFile[]; toDecide: number /* files */ }
  | { kind: "unavailable"; why: "git-too-old" | "merge-driver" }
  | { kind: "failed"; message: string };
export function meetingKey(headOid: string, targetOid: string): string;
export async function readMeeting(cwd: string, ours: string, theirs: string, deps?): Promise<Meeting>;
```

- [ ] Tests: a `whole` or `too-large` file is one to decide; a file the engine settles entirely is not; an engine error on one file makes that file one to decide, never the whole result "clean". Commit.

### Task 4: the store

`useTaskMeetings({ groups, stats, … })` returns `meetings: ReadonlyMap<path, Meeting>`, plus `onRefs()`, `onFocus()`, `ensure(path, headOid, targetOid)` and `stop()`.

- [ ] Extract from `readIntegration` the part that finds the ref to merge, its standing and `ownTarget`; both callers use it. Its tests stay as they are.
- [ ] A task is read when its `TaskStat` changes, when refs move in its repository, and on window focus. Skipped without a simulation: no target, own target, `behind === 0` (`clean`), HEAD unborn, `stat.conflicts > 0`.
- [ ] One simulation at a time, the selected task first. Results cached by `meetingKey` (200 at most, oldest dropped), so an unchanged pair costs no simulation, and two tasks on the same pair cost one.
- [ ] `.gitwandrc` changes how the engine decides: its text is part of the cache key.
- [ ] A task whose key moved loses its old value at once. A failure is retried on the same key after 60 s, not before.
- [ ] Tests with a fake clock and fake readers: the queue order, hidden window, a repository that may not be used, a removed task's result dropped, an answer that arrives after its key moved, ten tasks → never two simulations at once. Commit.

### Task 5: Integration reads the same store

- [ ] `useIntegrationState`'s prediction comes from `ensure(…)`. `git-too-old` falls back to today's `preview_merge` path; `merge-driver` shows "No prediction: this repository uses its own merge program (`merge.<name>.driver`)".
- [ ] Below the prediction line, the list of files with what each needs, five at most, then "and N more".
- [ ] Test: for one snapshot, the number in Integration and on the row are the same object. Commit.

### Task 6: the row and the home

- [ ] `TaskRow.vue`: a chip after the PR chip when `toDecide > 0`, with an icon and the number; tooltip and spoken text, for example "Will conflict with main (committed work): 2 files need your decision, 1 settled by GitWand" then up to three file names. Not on colour alone.
- [ ] `homeItems.ts`: a `TaskItem` `{ kind: "meeting"; toDecide; targetRef }`, in the last tier, after real conflicts; its button opens the task in Integration (`homeOpen.ts`). It counts in the sidebar badge like the others.
- [ ] A PR already shown as `conflicts` for the same task: one line only, the meeting's (it names the files).
- [ ] Strings in the 5 dictionaries; component tests; the row's accessible name. Commit.

### Task 7: proof, QA, documents

- [ ] **Does it tell the truth?** A script in the scratchpad replays the merges of `main` and `v4` since 2026-06 in a throwaway clone: predicted paths against those of a real `git merge`. Expected: identical. Each difference is explained in the merge note.
- [ ] **Does it stay cheap?** Same clone, 10 tasks: time of a cold pass and of one commit, beside the 85 to 215 ms per simulation measured on 2026-12-22. If a cold pass exceeds 15 s, stop and report.
- [ ] Measure the engine again on the 42 hunks of 2026-12-22 (`.superpowers/analysis-2026-12-22/h1/`), now that 3.15.3 is in. The result decides whether the words "settled by GitWand" stay in the tooltip.
- [ ] QA in `dev:web` on `devlint/gitwant-git-tests`: two tasks, `main` moves; the chip appears after the fetch, goes away after the update; a real conflict replaces it; keyboard and screen-reader names; both themes.
- [ ] Whole suites once (cargo, vitest, parity), `cargo deny`, bundle check.
- [ ] `CHANGELOG.md` (Unreleased), `ROADMAP.md`, a sentence in the Help pane. Merge locally into `v4`.

## Review focus

- A repository whose driver or filter would run a program: nothing runs (Tasks 1, 2).
- A read that fails: the row is silent, never "no conflict" (Tasks 3, 4, 6).
- The target moves while a simulation runs: the old answer is not shown (Task 4).
- The row and Integration never show two different numbers (Task 5).

## Next slice

The same command and cache for each pair of tasks of a repository: "meets *Fix login* in `useRepo.ts`". Its own plan, after this one is in use.
