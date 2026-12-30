# v4: a dev-server that answers in parallel, and Integration without waste

Date: 2026-12-15. Branch to cut from `v4`. Roadmap items: "Clicking a task preloads its Files and Integration screens… find out why first" and "The list of worktrees kept in memory" (v4.0.0, "Asked by the maintainer for the next slices").

## Why

During QA under `pnpm dev:web`, the maintainer finds that opening Files and Integration on a task takes a long time. The roadmap asked to find out why before choosing a fix. The measurement (below) found the cause: the dev-server runs git and gh synchronously. While one child process runs, the server answers no other request, so the front end's parallel calls are served one after another. Integration also wastes reads in a way that costs in the Tauri app too.

Success: during QA, Integration and Files open about as fast as the git commands behind them allow, and coming back to a mode already open does not read everything twice.

## Measurement (2026-12-15, before)

`dev:web`, repository GitWand, task `v4-tool-rail` (471 files changed, 651 commits ahead of `main`). The time is from the click to the last `/api/` answer, read with `performance.getEntriesByType('resource')`.

| Moment | Time | What happens |
|---|---|---|
| Workspace start | 8.6 s before the task list | `git-worktree-list` waits 8.2 s: the six calls before it all end at the same instant (serialized by the server) |
| Click on a task | ~0.35 s | `git-ahead-behind` ×2, `snapshot-list`, `git-worktree-list`, `tasks-sync` |
| Files, first opening | ~1.5 s | ~0.9 s of module loading (dev mode, 42 modules), then `task-changes`, `git-status`, `list-repo-dir` (~0.6 s) |
| Integration, first opening | ~4.1 s | a cascade: `task-changes` (0.4 s) → `git-status` + `git-repo-state` → `git-ahead-behind` ×3, one after another → `preview-merge` (2.15 s) and `gh-branch-pr` (2.1 s), then `gh-branch-pr` again |
| Back to Integration (Session → Integration, same task) | ~3.6 s | everything read twice: `task-changes` ×2, `git-status` ×2, `git-repo-state` ×2, `git-ahead-behind` ×6, `gh-branch-pr` ×2 |

The same commands run directly on that worktree: `git merge-tree --write-tree` 0.13 s, `git status --porcelain=v2` 0.06 s, `git worktree list --porcelain` 0.026 s, `git diff --numstat <base>` 0.17 s, `gh pr list --head …` 0.58 s.

## Goals

1. **The dev-server answers the workspace's requests in parallel.** Every route that the workspace calls in the flows measured above runs its git and gh children asynchronously, so one slow child no longer holds the others back.
2. **Back to a mode, one read.** Showing again a Files or Integration mode that stays mounted reads its state once, not twice.
3. **Integration reads in parallel what does not depend on what came before.** The reads of step 1 that do not need an earlier answer start together.

## Non-goals

- **The other dev-server routes.** About 275 synchronous calls remain over 247 routes. Only the routes the workspace calls in these flows move. The classic interface is not touched.
- **Preloading Files and Integration on a task click.** This comes after a new measurement once this slice is merged, if the openings are still slow.
- **Keeping the worktree list in memory.** The command takes 26 ms, and the 8.2 s at start came from the serialization. The roadmap item is updated with this measurement and stays open: not re-reading the list on each click can come later, as a rendering question rather than a speed one.
- **The merge prediction's cost.** `preview-merge` takes 2.15 s in `dev:web` and is slow in Tauri too. Most of it is in the resolution engine, not in git. It is a separate subject.
- **Running `dev:web` on the real Rust backend.** That is the "Decide what `dev:web` runs" roadmap item.

## Anti-goals (a failure even if it is faster)

- **A route whose answer changes.** The dev-server is the QA's stand-in for the Rust backend. Status codes, JSON, error texts and the stdout/stderr handling stay byte for byte what they were. A route that answers something else makes QA lie, which is worse than slow.
- **A read skipped that was needed.** The catch-up on showing a mode exists because the watcher follows only the task on screen, so events from a hidden task's folder were never seen (`useGatedWatcher.ts`). It stays: one read, not zero.

## Constraints

- Rules in `AGENTS.md` and `apps/desktop/CLAUDE.md`: arguments as arrays, no shell; no secret in arguments; `safeRepoPath` still guards every path.
- The existing async helpers in `dev-server.mjs` are used rather than a new kind: `gitSpawn` and `gitSpawnBytes` (reject on a non-zero exit) and `gitSpawnInput` (`{ code, stdout, stdoutBytes, stderr }`, never rejects on the exit code: the async twin of a `spawnSync` that reads `status`). For gh, an equivalent helper beside them, if none exists.
- A route that moves keeps its comment saying which Rust command it mirrors.
- **What "the same answer" means (my call, after the builder check).** On success, the JSON is identical to the old route's. On failure:
  - the status code and the message's source stay the same (`stderr`, else the error's message);
  - a gh call keeps its 20 s timeout, and the timeout kills the child;
  - Node's own artefacts that the Rust command does not have are not rebuilt: the 1 MiB `maxBuffer` of `execSync`, and the "Command failed: …" wording of a Node error when git wrote no stderr;
  - an existing explicit cap (`git-exec`'s 20 MiB) is kept.
- **Shared synchronous helpers (my call, after the builder check).** What makes the server serial is a child that runs long, not a short one.
  - Converted: a child that is slow or repeated on these flows (`git worktree list` on a big repository, `git diff`, `merge-tree`, `status`, every gh call).
  - May stay synchronous: a helper that only spawns a short child (`rev-parse --git-common-dir`, a `config` read) and is shared with routes outside these flows (`getRepoNwo`, `devGhBaseNwo`, `devCommonDir`, `devListLinked`, `devListedWorktree`, `devFindRecord`). Such a helper is converted only if the after-measurement shows it still holds others back. No async copy of a helper is kept next to its sync version.
  - Helper modules used only by these routes (`dev-task-changes.mjs`) become async with them, and their tests follow.
- **The task registry stays synchronous.** `tasks-sync` shares its handler with six mutating routes, and the registry's file lock (`devAcquireTasksLock`, a synchronous spin) must never be held across an `await`: a second request in the same process would spin on it and freeze the server. Only the `git worktree list` that `tasks-sync`'s caller needs may move, outside the lock.
- Parity tests (`pnpm test:parity`) pass on every route that has them.
- The front-end corrections change no behaviour other than the number and order of reads. The existing tests of `useIntegrationState`, `useGatedWatcher`, `useWatchedLoad` and `IntegrationMode` stay green.

## Approaches considered

- **A. Move the routes the workspace calls to async (chosen by the maintainer)**: about 25 to 30 routes, measured before and after; parity tests as the net.
- B. A pool of `worker_threads` for read routes, no route rewritten: the dev-server keeps state (terminals, watchers, pending permissions, caches), and an error in what can go to a worker would make QA lie. Rejected.
- C. Convert all 275 calls: a very large diff on a 12,000-line file, for routes nobody waits on. Rejected.

The maintainer picked A, with the two front-end corrections (goals 2 and 3).

## Design

### 1. Dev-server routes

The list is the routes the measurement saw, plus those of the same flows it did not trigger:

- **start**: `claude-cli-detect`, `ai-api-key`, `terminal-list`, `agent-permissions-attach`, `agent-permissions-pending`, `gh-gitwand-writable`, `claude-hooks-status`, `git-worktree-list`, `tasks-sync`, `snapshot-list`, `gh-issue-available`, `git-remote-info`;
- **task click**: `git-ahead-behind`;
- **Files**: `task-changes`, `task-file-diff`, `git-status`, `list-repo-dir`, `read-gitwandrc`, `scan-secrets`;
- **Integration**: `git-repo-state`, `preview-merge`, `gh-branch-pr`, `gh-pr-checks`, `gh-pr-detail`, `git-exec`.

A route that already does no blocking I/O is left as it is. A route the builder finds in these flows and that is not listed is added, and named in the PR.

Small synchronous file reads (`readFileSync` of a small config, `statSync`) are not the cause and may stay. Only child processes move.

### 2. Back to a mode, one read

When a Files or Integration mode is shown again, the measurement shows two rounds of reads. The builder check found both sources:

- the `active` watch of `useGatedWatcher` calls `catchUp()` as soon as the mode is shown;
- the watch is restarted, because `watchedFolderFor` (`useTaskMode.ts`) watches the repository in Session and the task's folder in Files and Integration. Once the new watch is healthy, `WorkspaceBody` (`watch(repoWatcher.healthy, …)`) calls `catchUp()` again. A load already in flight absorbs it by running exactly one more afterwards (`useWatchedLoad`), hence the second round.

Both reads have a reason. The first covers the case where no watch comes (the live watcher off). The second covers a write between the first read's git snapshot and the watch going up, which neither would see. **The single read that stays is the one after the watch is healthy (my call, after the builder check):**

- when showing the mode restarts the watch, the catch-up on showing is held, and only the one at `healthy` runs;
- when no restart is coming (the live watcher off, or the same folder already watched and healthy), the catch-up on showing runs at once, as today;
- when the watch fails or never becomes healthy, the held catch-up runs anyway (on the watcher's error, or after a short deadline the builder chooses), so the mode is never left unread.

A test drives the return to a mode and counts the reads: one `task-changes`, one `git-status`, one `git-repo-state`, one round of `git-ahead-behind`, at most one `gh-branch-pr`. Tests also cover the three cases above.

Files mode follows the same rule, since it is fed by the same two calls.

### 3. Integration, step 1 in parallel

In `readIntegration` (`useIntegrationState.ts`):

- the standing of the task's branch (the upstream, for `isOwnTarget`) does not depend on the target's standing. It starts together with it, still only when the answer is not already decided;
- the standing against `plan.ref` stays after the target's, since `plan` depends on it.

Whether `git-status` and `git-repo-state` can start before `task-changes` answers (today the snapshot waits for the target, which comes from `task-changes`) is left to the builder. It is done only if the snapshot keeps the behaviour its comment requires: no "no target" flash while loading.

## Acceptance

- The measurement table, redone with the same scenario, before and after, goes in the PR. Expected order of magnitude: the start no longer waits seconds for the task list; Integration's first opening in `dev:web` close to its longest chain (`preview-merge` + the rest of step 1); the return to a mode with one round of reads.
- `pnpm test` and `pnpm test:parity` green; `vue-tsc` clean.
- A dev-server test that two slow requests to moved routes overlap in time (one does not wait for the other to finish).

## Left to the builder

- The exact list of routes once the flows are read (additions named in the PR).
- The gh helper, if none exists.
- How the catch-up on showing is held while a watch restart is pending, and the deadline after which it runs anyway (see 2).
- Whether `git-status` / `git-repo-state` can start before `task-changes` (see 3).
- The order of commits: the dev-server routes first (the largest share of the gain in QA), then the front end.
