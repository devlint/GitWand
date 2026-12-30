# v4 workspace: see whether a task's branch is up to date, pull and push from Session

Date: 2026-12-15. Status: design, to be approved by the maintainer.

## Intent

The maintainer works on branches shared with colleagues. While watching an agent in Session mode, he needs to know, without leaving the screen, whether he is working on an up-to-date branch:

- has a colleague pushed to this task's branch?
- has the target (usually `main`) moved on with work this branch does not have?

Pull and push are the actions that follow from the answer. This was wish 4 of 2026-12-14 ("Pull and push from the Session tab", ROADMAP v4.0.0, "Asked by the maintainer for the next slices").

## Goals

1. **Two chips in Session's status bar, kept fresh in the background.**
   - **Remote chip**: the task's branch against its remote copy. For example `↓2 ↑3`: 2 commits to pull, 3 to push.
   - **Target chip**: the target's commits the branch lacks. For example `main +5`.
2. **Freshness (option 1, decided).**
   - A fetch of the selected task's repository runs when Session shows the task, then every 30 s while it stays shown.
   - A click on the remote chip fetches at once.
   - A repository's tasks share their remote refs, so one fetch serves every task of that repository.
3. **Pull from Session.**
   - By default a fast-forward only, so no merge and no conflict is created while an agent works.
   - When the branch has diverged (commits on both sides), a rebase pull is offered. It is refused while files are modified or an agent is working, under the same refusal rules as Integration's update.
4. **Push from Session.** The same action as Integration's step 2 (`useIntegrationActions.push`), reused, not rewritten:
   - fetch, re-read;
   - stop on behind or diverged, on nothing to push, or when the branch's push remote is another remote;
   - set the upstream on the first push.
5. **The target chip informs.** A click opens Integration mode on the task: its step 1 already updates from the target, conflicts included. Session does not merge the target.

## Non-goals

- No state on every sidebar row (PR number, CI, freshness for every task). It is a separate follow-up of the design pass: polling every task of every repository.
- No merge of the target from Session.
- No new pull setting: no strategy setting and no autostash, since a dirty tree refuses the rebase instead of stashing.
- No force push.
- No background fetch for tasks or repositories that are not shown.

## Anti-goals (a failure even if it works)

- A background fetch or pull that disturbs the agent's working tree. A fetch only touches remote refs. A pull never runs on its own: it only follows a click.
- A chip that shows a stale state as current. While a count is not known (before the first fetch, offline, fetch failed), it must say so rather than show a 0 that means "up to date".
- A second, divergent push or update path next to Integration's: the same rules must hold in both places.
- Network pressure: one fetch at a time per repository, no overlapping fetch, no fetch while the window is hidden. The last one is my call, following what the classic interface's poller does or should do: the builder checks and aligns.

## What exists (from the recon)

- `GitStatus` (`utils/backend.ts`) carries `ahead`, `behind`, `remote`, `pushRemote`, `aheadPush` and `remoteBranchExists`.
- `pushStanding(status)` (`workspace/pushStanding.ts`) already classifies a branch against its remote: unpublished, untracked, ahead, behind, up-to-date, diverged, with triangular setups handled.
- Integration's push: `useIntegrationActions.push`, with its refusals (`diverged`, `up-to-date`, `push-remote`, …).
- Integration reads the target with `readIntegration` / `mergePlanFor` and `gitAheadBehind` (`workspace/useIntegrationState.ts`, `utils/backend-integration.ts`).
- Fast-forward: `gitFastForwardToUpstream(cwd)` (`utils/backend.ts`) re-checks under the repository write lock (operation, detached, no upstream, conflicts, local commits, tracked edits) and only then runs `merge --ff-only @{upstream}`. A refusal is a result, never a throw. It is the classic interface's opt-in auto fast-forward.
- Rebase pull: `gitPull(cwd, "rebase", autostash)`.
- Refusals: `integrationRefusal.ts` (`agentStateOf`, `isDirty`, `isDetached`, `updateRefusal`).
- Background fetch: `useGitRepo` runs a 30 s fetch in the classic interface. The workspace does not mount `App.vue` and runs no background fetch today.
- Session's status bar: `workspace/SessionStatusBar.vue`. Its chips are the agent and the restore-point count, fed by `sessionChrome.ts` (`StatusChips`).
- Workspace strings live in `locales/workspace/<code>.ts`, in 5 languages (AGENTS.md, i18n third exception).

## Approaches considered (for freshness)

1. **Fetch on show, then every 30 s for the selected task's repository, plus a click to refresh.** Picked by the maintainer: the chips answer "am I up to date?" on their own, for a small network cost (one repository at a time, as the classic interface already does).
2. **Fetch only on click**, with "checked 12 min ago". Cheapest, but it does not warn, which is the opposite of the need.
3. **A continuous fetch for every task of every repository.** It would also feed the sidebar, but it costs a lot of network and is a separate follow-up.

## Decided

- The two chips, both (option C), in Session's status bar.
- Freshness by approach 1.
- Pull is a fast-forward only. On a diverged branch a rebase pull is offered, refused when the tree is dirty or an agent is working.
- Push is Integration's push, reused.
- A click on the target chip opens Integration (step 1). Session never merges the target.
- **While an agent is working in the task, Pull is blocked** (the fast-forward as well as the rebase). It is disabled, and its tooltip gives the reason ("an agent is working in this task"), as Integration's update does. Push follows Integration's own rule, `pushRefusal` (found while planning: one rule for the push in both places, per the anti-goals): while an agent is working it is refused with Integration's sentence, with no way around it; "Push anyway" is offered only when the agent's state is unknown (`agent-unknown`), exactly as in Integration. The working state follows `agentStateOf`'s "working". An "unknown" agent state does not block the fast-forward, which can never conflict. The rebase keeps `updateRefusal`'s rules as they are, including its "anyway" path.

## My calls (open to the maintainer's review)

- **Remote chip states:**
  - unpublished: "Not pushed" plus a Push action;
  - up to date: a check;
  - behind / ahead / diverged: `↓n` / `↑n` / both;
  - unknown: a neutral "…" with the last fetch time in its tooltip.
- **Pull and Push sit beside the remote chip** and show only when they apply:
  - Pull when behind > 0;
  - Push when there is something to push or the branch is unpublished.
  - A diverged branch shows "Pull (rebase)".
- **The target chip** uses the target Integration would merge into (`mergePlanFor`). It shows only when behind > 0, so with nothing to report it shows nothing.
- **A refusal or error** (refused fast-forward, rebase refused, push stopped, offline) shows as one line in the status bar, reusing Integration's refusal texts where they exist. No modal.
- **After a pull or push**, the chips are re-read at once.
- **Rebase stopped by a conflict:** git leaves the rebase in progress. Session says so in one line and points to Integration / Files, where the conflict tools already are. Session gets no conflict UI.

### My calls after the builder check

- **Scope.**
  - Pull, push and the chips act on the selected task's own worktree (its cwd). The remote chip counts that worktree's branch against its upstream.
  - A fetch is per repository: one in-flight fetch per repository at a time, shared, because every worktree of a repository shares the remote refs. A fetch therefore refreshes the chips of every task of that repository the next time they are read.
  - Only the shown task's chips are read.
- **"Unknown" and stale.**
  - Before the first successful fetch of a repository in this session, the remote chip is "…" (unknown), with no count.
  - After a later fetch fails, the last count stays, marked stale: muted, and the tooltip says "last checked HH:MM, fetch failed". It never becomes a bare 0.
  - A tick's failure is not written to the status line. Only an action the user clicked (pull, push, a chip click) reports its failure there.
  - Offline or no remote: the chip stays unknown, and the tooltip says why.
- **The target.**
  - The target chip compares the branch with the ref Integration would merge into (`mergePlanFor`). When that is a remote-tracking ref, for example `origin/main`, the repository fetch refreshes it.
  - The chip is hidden in three cases: when the target is the branch itself, when the target cannot be resolved, and when behind is 0. Nothing is wrong in those cases, so nothing is shown.
- **The rebase pull**:
  - reuses `updateRefusal` as is (operation in progress, detached HEAD, agent, dirty tree with `isDirty`: staged, unstaged or conflicted);
  - runs `gitPull(cwd, "rebase", false)`, with no autostash;
  - untracked files do not refuse it, as in Integration.
- **Timer.**
  - It runs only while Session shows the task and the window is visible (`document.visibilityState`).
  - Coming back to visible fetches at once if the last fetch is older than 30 s.
  - Switching task or mode stops it.
  - The classic interface's poller is left alone.
- **Chip click.** A click on the remote chip only fetches, then re-reads. Pull and Push are separate buttons, including Push in the unpublished state.
- **Ordering.**
  - Pull and Push wait for an in-flight poller fetch before they start, through the same per-repository promise.
  - Push then does its own fetch and re-read, as in Integration, unchanged: Integration's code does not have to expose a lock.
  - After an action, the chips re-read the status and the target standing, with no extra fetch.
- **Routes.** The builder checks that the dev-server has routes for `gitFastForwardToUpstream` and `gitAheadBehind`, with the same result shapes as Rust. If one is missing or differs, adding it (route, registry, parity where deterministic) is in scope.
- **Budget.** Main must not grow. The total-assets budget is raised to the measured size and reported (the maintainer's standing permission).

## Constraints

- AGENTS.md: arguments as arrays, never a shell string; tests on real temporary git repositories; strings in the 5 workspace dictionaries; `backend.ts` for every IPC.
- A new source file under `apps/desktop/src` gets its domain in `map/domains.mjs`, and a new `.vue` gets its `FATES` entry.
- No new Tauri command is expected: fetch, status, fast-forward, pull and push exist with their dev-server routes. If one is needed, it goes in `backend.ts` and `commandRegistry.ts`, with a dev-server route.
- New code is lazy (in the workspace chunks). The main bundle must not grow.
- `dev:web` must behave like Tauri for these routes: they exist in the dev-server, and parity covers the deterministic ones.

## Left to the builder

- The exact layout of the chips and the action buttons in `SessionStatusBar`, within the "Git rails" visual language (slice 4 styles).
- Where the fetch timer lives: a workspace composable per shown repository, likely next to `useIntegrationState` or `usePrStanding`. Wherever it lives, it must stop when Session is hidden or the task changes.
- How the target chip gets the target: reuse `task-changes`' target or `readIntegration`, without a second network read.
- Fetch errors, offline and no remote: the chip says "unknown", with no error spam on every 30 s tick.
- The tests: chip states, the timer start/stop rules, the ff refusal, the rebase refusal on dirty / agent working, push reuse, and a real-repo test of fetch → behind → pull.
