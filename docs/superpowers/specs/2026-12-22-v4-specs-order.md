# Order of the slices — v4 specs of 2026-12-22

Proposed by the cross-check editor, not reviewed by the maintainer. Specs are named by their slug (`2026-12-22-v4-<slug>-design.md`). Sizes: **S** up to a day, **M** two to four days, **L** a week or more, QA included. Sizes are the editor's estimate from the specs; no author gave one. Checked against `v4` at `fa48edbe`.

## What must not run in parallel

Five groups of slices write the same files. Inside a group, one worktree at a time, in the order given; groups run in parallel with each other.

| Lane | Shared files | Slices, in order |
|---|---|---|
| **A. Agent sessions** | `commands/agent_hooks.rs`, `commands/terminal.rs` (`terminal_open`, `spawn_session`, `agent_args`), `dev-server.mjs` `/api/terminal-open`, `SessionStatusBar.vue` / `sessionChrome.ts`, `TaskRow.vue` | agent-catalogue 1 → session-attribution A → session-control 1 → session-control 2 → task-guardrails 1 → task-guardrails 2 → session-attribution B1 → the rest of the lane |
| **B. Pull requests** | the workspace PR store (`useWorkspacePrs.ts`, `prReads.ts`), `rowPr.ts`, `commands/gh.rs` | sidebar-pr-ci 1 → sidebar-pr-ci 2 → bots-review-comments A |
| **C. Rust plumbing** | `commands/ops.rs`, `git/cmd.rs`, `lib.rs` `generate_handler!`, `commandRegistry.ts` | internals-rebuild S1 → commit-identity 2 → ipc-scoping-removals S2 → S3 → S5 |
| **D. Worktrees and `.gitwandrc`** | `commands/worktree_trust.rs`, `worktree/hooks.rs`, `useWorktreeRemoval.ts`, `afterCreation.ts` | task-environment 1 → 2 → 3; worktrees-view-cleanup 2 after task-environment 1; agent-catalogue 4 after task-environment 2 |
| **E. Styles** | `assets/main.css`, `workspaceTheme.css`, `BaseModal.vue`, the shared components' `<style>` | button-system 0 → 1 → 2 → 3 → 4 → 5 → 6 |

`ChangesList.vue` (session-attribution B1, task-guardrails 4) and `SettingsPanel.vue` (button-system 5, internals-rebuild S6, agent-catalogue 3, ipc-scoping-removals S2) are the two other meeting points: whichever comes second rebases.

## Recommended order

**Wave 0 — needs no decision, unblocks the rest** (all parallel with each other)

| Slice | Size | Depends on | Why first |
|---|---|---|---|
| ipc-scoping-removals S1a: `explainOnly` out of `packages/mcp` | S | nothing | two wrong MCP answers, also in 3.x (bug 1) |
| internals-rebuild S1: split `ops.rs`, pure moves | M | nothing | every later change to `ops.rs` lands in the right module, once |
| button-system 0: inventory and guard | S | nothing | from then on a new local button class fails a test, in every other slice |
| diff-parser 1: corpus, `patch.rs`, `patch.ts`, copies deleted | M | nothing | pins today's behaviour before anything changes |
| commit-identity 1: canonical key, migration, who-commits line | M | nothing | task commits use the project's identity (bug 6); defines the one repository key the registry and the worktrees view reuse |
| task-environment 1: bounded teardown | S | nothing | a hung teardown can no longer hold a dialog, or later a batch |
| sidebar-pr-ci 1: the row on the store as built | M | home slice merged | frontend only |
| agent-catalogue 1: one declaration, installed / not installed, five real agents in `dev:web` | M | nothing | owns every static per-agent fact and the `dev:web` launch fix the other agent specs need |

**Wave 1 — after the decisions of group 1 in 2026-12-22-v4-specs-decisions.md**

| Slice | Size | Depends on |
|---|---|---|
| session-attribution A: model chip, and the three new fields of the hook event | S | — |
| session-control 1: Interrupt and Stop | M | spike SC; agent-catalogue 1 preferred |
| session-control 2: ids, records, Continue | M | agent-catalogue 1, session-attribution A, spike SC |
| session-control 3: silence | S | session-control 1 |
| task-guardrails 1: git layer on agent tabs, commit refusal, pane | L | spike GR-1; decisions 2, 3 |
| diff-parser 2: lossless lines and status | M | diff-parser 1 (bugs 4, 5) |
| diff-parser 3: combined hunks, unreadable diffs, AGENTS.md | M | diff-parser 2 |
| commit-identity 2: GitWand's own commit-creating commands | M | internals-rebuild S1 |
| ipc-scoping-removals S1b, S1c: forge fallback, `list_repo_tree` | M, S | — |
| ipc-scoping-removals S2: registry of opened repositories | L | decision 5; commit-identity 1 (the key); spike IPC |
| worktrees-view-cleanup 1: the view, read-only | L | sidebar-pr-ci 1 (`rowPr`) or writes it |
| task-environment 4: a task from an issue | M | — |
| task-environment 2: services and ports | L | task-environment 1 |
| button-system 1, 2 | M, M | button-system 0; decision 13 |
| internals-rebuild S0: ratchets and the map re-filed | S | decision 14 |
| internals-rebuild S2, S3: one spawner, typed errors | M, M | S1 |

**Wave 2**

| Slice | Size | Depends on |
|---|---|---|
| task-guardrails 2: Claude Code decision layer | L | task-guardrails 1, session-attribution A, spike GR-2 |
| task-guardrails 3: allow rules | M | task-guardrails 2; decision 2 |
| task-guardrails 4: detection | M | task-guardrails 1 |
| session-attribution B1, B2: write ledger, runs | L, S | session-attribution A; after task-guardrails 2 on `agent_hooks.rs` |
| session-attribution C: notification click | M | spike NOTIF |
| commit-identity 3: agents | M | task-guardrails 1 (the wrapper), commit-identity 2 |
| sidebar-pr-ci 2: read by branch | M | sidebar-pr-ci 1; spike RATE |
| bots-review-comments A | L | home slice; decision 1; after sidebar-pr-ci 2 if that is built, else before |
| worktrees-view-cleanup 2: removal and batch | M | view 1, task-environment 1; decision 4 |
| worktrees-view-cleanup 3, 4, 5: disk use, WIP rows, classic fixes | S, S, S | view 1 (5 is independent) |
| task-environment 3: hook events | M | task-environment 2 (trust store) |
| agent-catalogue 2: Antigravity | S | spike AGY |
| agent-catalogue 3: custom agents, user level | M | agent-catalogue 1 |
| ipc-scoping-removals S3: app manifest | M | S2, internals-rebuild S0 |
| button-system 3, 4, 5 | M each | button-system 2 |
| internals-rebuild S4: bridge spike, forges on the bridge | L | S3; decision 8 |
| internals-rebuild S6: settings schema | M | not during button-system 5 |

**Wave 3, or after 4.0**

task-environment 5 (hooks from the committed base, M, decision 6) → agent-catalogue 4 (repository agents, M, decision 7); task-guardrails 5 (OpenCode runs, then Codex, M); bots-review-comments B (named review apps, S); internals-rebuild S5 (`forge_*`, L), S7 (switch domains and delete the Node twins, L per domain), S8 (budgets, M); ipc-scoping-removals S4, S5; button-system 6 (S); agent-catalogue 5 (ACP run adapter: no spec yet).

**Not specified by any of the 13**: hooks and permission requests for Codex, OpenCode and Antigravity (agent-catalogue D12 unblocks them, "own spec"); the time-window Bot (both bots-review-comments and task-guardrails leave it out); other forges by branch (sidebar-pr-ci 3).

## Spikes

**Run by the maintainer, with real agents (they spend tokens):**

| Spike | What to observe | Blocks |
|---|---|---|
| **SC** | interrupt key of Codex, OpenCode, Vibe; whether each repaints while working; OpenCode with a client-made `--session` id; where Codex's conversation id can be read; what each does on resume after a kill mid-turn; whether a Claude subagent's hook events carry the parent's `session_id` | session-control 1 (other agents than Claude), 2, 3 |
| **GR-1** | whether a `PATH` entry and `GIT_CONFIG_PARAMETERS` survive in each agent's interactive tool shells (known for runs only); a refusal file per session | task-guardrails 1, commit-identity 3 |
| **GR-2** | a `PreToolUse` deny honoured in `acceptEdits`, `auto`, `bypassPermissions` and `-p`; a deny against another hook that allows; the hook timeout; a `Write` over 64 KiB | task-guardrails 2 |
| **GR-5** | OpenCode per-path `edit` rules in a session ruleset; Codex hooks under `codex exec` and their trust review | task-guardrails 5 |
| **AGY** | the titles `agy` sets while working and idle, OSC 7501 and its `app=`, whether `--settings` carries hooks | agent-catalogue 2 |
| **PASTE** | bracketed paste turned on by Codex, OpenCode, Vibe, Antigravity | task-environment 4 (starting prompt) |
| **PROC** | `ps -o comm=` of a running `claude`, `codex`, `opencode`, `vibe` (a `node` process?) | worktrees-view-cleanup 1 (outside-GitWand line) |
| **HOOKBODY** | `NotebookEdit` / `MultiEdit` hook fields, from a captured fixture | session-attribution B1 |

**Run by the maintainer, no agent, but accounts or packaged builds:** **REVIEW** (a second GitHub account: does `updatedAt` move on a lone reply; which rights the permission read needs; decision 1) for bots-review-comments A. **NOTIF** (click on a notification on packaged macOS, Windows, GNOME, KDE) for session-attribution C. **RATE** (`gh api rate_limit` before and after one store tick, 5 repositories, 20 tasks) for sidebar-pr-ci 2.

**A builder can run alone (compile or read only):** a local type implementing `CommandArg`, how app permissions are spelled, links after `shell:allow-open` is removed (ipc-scoping-removals); `tauri::test` with 380 commands and a `Channel`, a Job Object inside the app's job (internals-rebuild); `rebase --no-ff` re-committing and re-signing (commit-identity); the macOS firewall prompt on a loopback bind (task-environment 2).

## Live bugs

Each read in the code on `v4` (`fa48edbe`); "3.x" compares with `git show main:<path>` (main is 3.15.2). Reproductions with git 2.54.0 in a scratch repository where noted.

| # | Bug | File | In released 3.x | Smallest fix |
|---|---|---|---|---|
| 1 | **Confirmed.** MCP resource `gitwand://repo/conflicts` reports `autoResolvable: 0` always, and the `gitwand_explain_hunk` tool `resolved: false` always: both read the result of `resolve(…, { explainOnly: true })`, which resolves nothing | `packages/mcp/src/resources/index.ts:75,79`; `packages/mcp/src/tools/index.ts:983,1007` | **yes**, same lines | call `resolve(content, file)` without the option at those two sites (as lines 524, 722 and 872 of `tools/index.ts` already do). A 3.15.x fix, independent of v4 |
| 2 | **Confirmed.** `git_worktree_status_all` ignores untracked files (`--untracked-files=no`) and turns a failed git call into `0 / 0` ahead-behind and `0` modified | `apps/desktop/src-tauri/src/commands/ops.rs:3251–3311`, read by `WorktreeManager.vue` | **yes** | leave a worktree out of the result when a call fails (check first that the manager tolerates a missing status) and count untracked files; dev-server twin and parity |
| 3 | **Confirmed (found by the editor).** Removing a worktree deletes its ignored files with no trace: the removal snapshot is `git add -A` in a scratch index, which never holds them, and `--force` is passed once that snapshot exists | `src-tauri/src/git/snapshot.rs` (`live_worktree_tree`), `src-tauri/src/worktree/remove.rs:186–194` | **yes** | name the count of ignored files in the removal confirmation (`git status --ignored`); 2026-12-22-v4-specs-decisions.md, item 4 |
| 4 | **Confirmed as described, not a loss.** Removal never checks unpushed commits. The branch is kept unless "Also delete branch" is ticked or the task branch is an ancestor of its local source branch (then its commits are on that branch). So "the branch is always kept" is false, but no commit is dropped | `worktree/remove.rs:202–227` | **yes** | name the count of commits on no remote in the confirmation (worktrees-view-cleanup D11) |
| 5 | **Confirmed, reproduced.** Staging a hunk or a line of a file stored with CRLF fails ("patch does not apply"): both backends strip `\r` from line content and `buildPatch` rebuilds the patch without it | `src/utils/patchBuilder.ts`; `src-tauri/src/git/parse.rs:247` (`lines()`), `commands/read.rs:3056` | **yes** | carry a `cr` flag per line and re-emit `\r` in `buildPatch` (diff-parser 2, D1 and D5 only) |
| 6 | **Confirmed, reproduced.** Same failure for a hunk touching the last line of a file with no final newline: every parser drops `\ No newline at end of file` | same files | **yes** | carry `noNewline` and write the marker back (same slice) |
| 7 | **Confirmed by reading.** A task commit from Files ignores the project's identity override: the override is stored under the repository's path, the commit looks it up under the task worktree's path | `src/workspace/useTaskCommit.ts:206`, `src/composables/useIdentity.ts`, `normaliseCwd` in `useSettings.ts:645` | the workspace commit is **not** in 3.x; the classic commit has the same lookup when a linked worktree is opened as its own tab (`useGitRepo.ts:1331`), where the sidebar shows which identity applies | resolve the key through the main worktree root (commit-identity 1) |
| 8 | **Refuted as a live bug.** "`rebase --continue` forgets the `-c` identity" is git's behaviour (reproduced: committer is the config identity after a halted `git -c … rebase`), but no rebase command of the app passes an identity today, so nothing regresses. It is a constraint on commit-identity 2: continue and skip must carry the identity | `commands/ops.rs` (`git_operation_action`) | n/a | none now |
| 9 | **Confirmed.** `{prComments}` from the launcher or the task menu includes resolved threads: that path calls `ghPrComments`, whose rows have no `resolved` field, and the filter keeps everything that is not `resolved === true` | `src/workspace/actionResolve.ts:190`, `agentReviewText.ts:19` | no (Actions are not released) | overlay the thread state there as `GitHubProvider.listComments` does (`ghPrReviewThreads` + `withThreadState`); bots-review-comments D15 |
| 10 | **Confirmed.** Only the first 100 inline review comments of a PR are read (one page, no pagination), on both the `gh` and the REST path | `src-tauri/src/commands/gh.rs:2643`; `dev-server.mjs:9052` | **yes** (`gh.rs:2483` on main) | paginate; meanwhile say "first 100" where the list is cut |
| 11 | **Confirmed.** When the review-thread read fails, the PR view shows every thread as unresolved: the failure is swallowed into an empty list | `src/composables/forge/GitHubProvider.ts:217` | **yes**, same line | keep "state unknown" apart from "unresolved" and say the state could not be read |
| 12 | **Confirmed, dev only.** `pnpm dev:web` opens a plain shell for OpenCode, Antigravity and Vibe: every browser QA of those sessions exercised a shell | `apps/desktop/dev-server.mjs:13136` | dev tool, same on main | agent-catalogue 1 (D7); a three-line change if wanted sooner |
| 13 | **Unconfirmed.** Hunk staging on a deleted file would stage an empty file instead of a deletion: `git_diff`'s parser reports only `added`, so `buildPatch` writes a "modified" header. Read in the code; whether the classic Changes view offers hunk staging on a deleted file was not checked in the app | `git/parse.rs:258`, `utils/patchBuilder.ts` | same code | check in the app first; fixed by diff-parser 2 |

**Not bugs, but wrong text or drift, for a housekeeping commit:** the comment "paginated — up to 200" above one page of 100 (`dev-server.mjs:9051`); AGENTS.md names `roadmap.md` (the file is `ROADMAP.md`) and places `safe_repo_path` in `lib.rs` (it is in `git/cmd.rs:104`); backend error strings in French in `spawn_session` (`commands/terminal.rs:955–963`, also on main), against AGENTS.md; `bm-btn--sm` used at `WorktreeManager.vue:468` and defined nowhere (also on main); `launchpadScopePaths` is in `AppSettings` and missing from `SettingsPanel.vue`'s `Settings` type (the value survives a save through the spread; the types have drifted); the home spec (`2026-12-21-v4-home-design.md`) says the REST path has no CI rollup and that a GitLab task shows no CI item: both are wrong in the code, so a GitLab task with a red pipeline will get a CI item on the home.

**Future bug avoided at spec time:** task-guardrails would have denied every `Write` over 64 KiB in a guarded session (the hook endpoint's body limit); the spec now raises the limit for a guarded `PreToolUse`.
