# GitWand — app map, by domain

_Generated from commit `5d0c0f52` by `pnpm app-map` (string and import matching, no build). It counts, locates and groups; fates are proposals until marked reviewed. Known limits: a command is "called" when its name appears as a string literal in non-test frontend code; importers are found by import path; bundle weight is not measured here (it needs a build with stats) and, when present, is a separate snapshot. Regenerate with `cd apps/desktop && pnpm app-map`; the declaration is `apps/desktop/map/domains.mjs`._

## Summary

| Domain | Views | Composables | Commands | Commands without route | Files without test | Weight |
| --- | --- | --- | --- | --- | --- | --- |
| repository | 28 | 32 | 72 | 1 | 32 | — |
| history | 10 | 18 | 25 | 0 | 19 | — |
| diff | 9 | 12 | 12 | 0 | 5 | — |
| merge | 11 | 13 | 12 | 1 | 10 | — |
| forges | 15 | 38 | 160 | 97 | 24 | — |
| ai | 6 | 17 | 24 | 4 | 7 | — |
| worktrees | 7 | 6 | 27 | 2 | 7 | — |
| terminal | 2 | 1 | 4 | 0 | 1 | — |
| settings | 3 | 2 | 11 | 1 | 5 | — |
| shell | 12 | 9 | 1 | 0 | 18 | — |
| shared | 4 | 9 | 1 | 0 | 8 | — |

_Commands without route: no dev-server route yet (`GAP`) or absent from the registry; desktop-only commands are not counted. Files without test: views and composables with no test file._

## Repository & status (`repository`)

28 views, 32 composables, 11 other modules, 72 commands (1 without route), 22408 lines.

**Tests**

- Unit: useGitRepo-*, useRepoPoller, useRepoWatcher, useStacks*, useTimeMachine*, useSnapshots, useSyncAction, useForcePush, StashManager-date, the Stack* components; real-repo suites discardPlan.git, pullAutostash.git, upstreamRewrite.git.
- Parity: git-status, git-branches, git-fast-forward, git-pull-autostash, git-push-force, git-remote-info, git-stash-list, git-commit-submodule-changes, git-submodule-branches, git-tracked-ignored, read-commit-template, scan-secrets, snapshot-list, snapshot-restore, stack.
- `dev:web` proves: Status, staging, commit, branches, stash, submodules, stacks, Time Machine and the secrets scan run against a real repository through dev-server routes.
- `dev:web` cannot prove: watch_repo_* are served by the dev-server's own watcher, so the Rust watcher (the #287 Linux reload loop) is not exercised; get_command_log (desktop only) and git_autocomplete have no route; fetch and push to a real remote with credentials are outside the parity suite.
- Packaged app only: The watcher on Linux (#287 reload loop) and Windows; Credential Manager on push (#314); the Windows hook commands through cmd /D /C.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/AdventCard.vue` | 90 | 1 | — | remove (proposed) | Loss of function, maintainer's decision: the Git advent calendar card shipped in v3.13.3 lives only on the Dashboard and goes with it. Alternative: re-home it to the palette if the calendar is wanted next December. |
| `components/BranchDirtySwitchModal.vue` | 115 | 1 | — | keep (proposed) |  |
| `components/BranchNameField.vue` | 130 | 2 | — | keep (proposed) |  |
| `components/CloneModal.vue` | 418 | 1 | yes | rehome → sidebar (proposed) | Guess: adding a repository happens from the task sidebar. |
| `components/CommandLogPanel.vue` | 246 | 1 | — | rehome → instrument (proposed) | Guess: seeing every git command run is control and visibility; could also be a palette entry. |
| `components/DashboardView.vue` | 2614 | 1 | — | remove (proposed) | Loss of function, maintainer's decision: the repository view is no longer a destination and the centre always shows a task, so the dashboard's log, contributors and README panels have no v4 home in this proposal. Alternative: rehome to instrument as a repository overview. |
| `components/MonorepoPanel.vue` | 178 | 0 | — | remove (proposed) | Nothing imports it (ScopePicker took over). |
| `components/RepoSidebar.vue` | 3669 | 1 | — | replace → the Files mode's changed-files list and commit form (proposed) | Guess: the sidebar slot goes to the task list; the changes and the commit form move into the task's Files mode. |
| `components/RestackDialog.vue` | 149 | 1 | yes | keep (proposed) | Guess: stacks are a v4.4 topic; the dialog may join the merge surface since it embeds the merge preview. |
| `components/ScopePicker.vue` | 279 | 1 | — | rehome → files (proposed) | Guess: the monorepo scope narrows the Files tree. |
| `components/SecretsFindingsModal.vue` | 153 | 1 | yes | rehome → instrument (proposed) | The secrets scan is a gate at the Git boundary; its findings are shown with the guardrails instrument. |
| `components/StackBadge.vue` | 90 | 2 | yes | keep (proposed) |  |
| `components/StackBanner.vue` | 204 | 1 | yes | rehome → instrument (proposed) | Guess: the stack's state shown beside the graph instrument. |
| `components/StackBranchMenu.vue` | 116 | 1 | — | keep (proposed) |  |
| `components/StackOnDialog.vue` | 99 | 1 | yes | keep (proposed) |  |
| `components/StackOnHost.vue` | 32 | 1 | yes | keep (proposed) |  |
| `components/StashManager.vue` | 553 | 1 | — | rehome → palette (proposed) |  |
| `components/SubmodulePanel.vue` | 486 | 1 | — | rehome → palette (proposed) |  |
| `components/TimeMachinePanel.vue` | 279 | 1 | — | rehome → instrument (proposed) | The restore points instrument. |
| `components/TrackedIgnoredNotice.vue` | 228 | 1 | — | keep (proposed) | Follows the changed-files list. |
| `components/UndoToast.vue` | 137 | 1 | — | keep (proposed) |  |
| `components/WorkspacePanel.vue` | 709 | 0 | — | remove (proposed) | Nothing imports it. |
| `components/header/BranchDeleteModal.vue` | 158 | 1 | — | keep (proposed) |  |
| `components/header/BranchMenu.vue` | 317 | 1 | — | keep (proposed) | Follows the branch selector. |
| `components/header/BranchRenameModal.vue` | 153 | 1 | — | keep (proposed) |  |
| `components/header/BranchRowActions.vue` | 129 | 1 | — | keep (proposed) | Follows the branch selector. |
| `components/header/BranchSelector.vue` | 1705 | 1 | yes | rehome → palette (proposed) | Guess: switching or creating a branch becomes a palette action once tasks carry their branch; alternative: the graph instrument. |
| `components/header/SyncSplitButton.vue` | 442 | 1 | — | rehome → sidebar (proposed) | Guess: pull and push per task, from its row (push held until validated). |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useAbsorb.ts` | 507 | 1 | — |
| `composables/useAdventCard.ts` | 79 | 1 | yes |
| `composables/useAiPromptPresets.ts` | 113 | 1 | — |
| `composables/useArchivedBranches.ts` | 89 | 2 | — |
| `composables/useAutoFastForward.ts` | 345 | 2 | yes |
| `composables/useBranchName.ts` | 172 | 2 | — |
| `composables/useBranchUpdatePrompt.ts` | 345 | 3 | yes |
| `composables/useCommandLog.ts` | 35 | 1 | — |
| `composables/useCommitMessage.ts` | 215 | 2 | — |
| `composables/useCommitTemplates.ts` | 134 | 2 | yes |
| `composables/useFileTree.ts` | 121 | 1 | yes |
| `composables/useForcePush.ts` | 150 | 1 | yes |
| `composables/useGitRepo.ts` | 2096 | 8 | — |
| `composables/useIdentity.ts` | 175 | 4 | — |
| `composables/usePinnedBranches.ts` | 91 | 3 | — |
| `composables/useRepoPoller.ts` | 233 | 1 | yes |
| `composables/useRepoWatcher.ts` | 139 | 2 | yes |
| `composables/useRestackHost.ts` | 99 | 1 | yes |
| `composables/useSecretsScanner.ts` | 221 | 1 | yes |
| `composables/useSnapshotLabels.ts` | 109 | 1 | yes |
| `composables/useSnapshots.ts` | 102 | 4 | yes |
| `composables/useStackActions.ts` | 148 | 7 | yes |
| `composables/useStacks.ts` | 693 | 12 | yes |
| `composables/useStacksFlow.ts` | 295 | 2 | — |
| `composables/useStashMessage.ts` | 136 | 2 | — |
| `composables/useSyncAction.ts` | 154 | 1 | yes |
| `composables/useTimeMachine.ts` | 238 | 4 | yes |
| `composables/useTrackedIgnored.ts` | 223 | 2 | yes |
| `composables/useUndoStack.ts` | 232 | 2 | — |
| `composables/useUndoToast.ts` | 71 | 5 | yes |
| `composables/useWatcherRefreshQueue.ts` | 79 | 1 | yes |
| `composables/useWorkspaceScope.ts` | 137 | 5 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/branchSort.ts` | 27 | 3 | — |
| `utils/branchSwitchDecision.ts` | 29 | 3 | yes |
| `utils/commitSignature.ts` | 17 | 4 | yes |
| `utils/conflictOperation.ts` | 30 | 1 | yes |
| `utils/discardPlan.ts` | 122 | 1 | yes |
| `utils/fetchRefresh.ts` | 14 | 1 | yes |
| `utils/pullDirtyDecision.ts` | 20 | 2 | yes |
| `utils/refspec.ts` | 85 | 1 | yes |
| `utils/repoStats.ts` | 140 | 1 | yes |
| `utils/restackRefusal.ts` | 43 | 1 | — |
| `utils/stackOnError.ts` | 27 | 1 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `detect_monorepo` | `commands/ops.rs` | route | 1 |
| `get_command_log` | `commands/ops.rs` | desktop only | 1 |
| `git_add_to_gitignore` | `commands/ops.rs` | route | 1 |
| `git_amend_commit` | `commands/ops.rs` | route | 1 |
| `git_author_line_stats` | `commands/ops.rs` | route | 1 |
| `git_autocomplete` | `commands/ops.rs` | GAP (no route) | 1 |
| `git_branch_merged` | `commands/read.rs` | route | 1 |
| `git_branch_top_authors` | `commands/ops.rs` | route | 1 |
| `git_branches` | `commands/ops.rs` | route | 2 |
| `git_clone` | `commands/ops.rs` | route | 1 |
| `git_commit` | `commands/ops.rs` | route | 1 |
| `git_commit_submodule_changes` | `commands/ops.rs` | route | 1 |
| `git_config_identity` | `commands/read.rs` | route | 1 |
| `git_create_branch` | `commands/ops.rs` | route | 1 |
| `git_delete_branch` | `commands/ops.rs` | route | 1 |
| `git_delete_remote_branch` | `commands/ops.rs` | route | 1 |
| `git_discard` | `commands/ops.rs` | route | 1 |
| `git_exec` | `commands/ops.rs` | route | 1 |
| `git_fast_forward_to_upstream` | `commands/ops.rs` | route | 1 |
| `git_fetch` | `commands/ops.rs` | route | 1 |
| `git_get_user` | `commands/ops.rs` | route | 1 |
| `git_pull` | `commands/ops.rs` | route | 1 |
| `git_push` | `commands/ops.rs` | route | 1 |
| `git_push_branch` | `commands/ops.rs` | route | 1 |
| `git_refs_fingerprint` | `commands/read.rs` | route | 1 |
| `git_remote_info` | `commands/ops.rs` | route | 1 |
| `git_rename_branch` | `commands/ops.rs` | route | 1 |
| `git_repo_state` | `commands/read.rs` | route | 1 |
| `git_restack` | `commands/stack.rs` | route | 1 |
| `git_rev_count` | `commands/read.rs` | route | 1 |
| `git_shortlog` | `commands/ops.rs` | route | 1 |
| `git_stage` | `commands/ops.rs` | route | 1 |
| `git_stage_patch` | `commands/ops.rs` | route | 1 |
| `git_stash` | `commands/ops.rs` | route | 1 |
| `git_stash_apply` | `commands/ops.rs` | route | 1 |
| `git_stash_clear` | `commands/ops.rs` | route | 1 |
| `git_stash_drop` | `commands/ops.rs` | route | 1 |
| `git_stash_list` | `commands/ops.rs` | route | 1 |
| `git_stash_pop` | `commands/ops.rs` | route | 1 |
| `git_stash_show` | `commands/ops.rs` | route | 1 |
| `git_status` | `commands/read.rs` | route | 1 |
| `git_submodule_add` | `commands/ops.rs` | route | 1 |
| `git_submodule_branches` | `commands/ops.rs` | route | 1 |
| `git_submodule_check_updates` | `commands/ops.rs` | route | 1 |
| `git_submodule_init` | `commands/ops.rs` | route | 1 |
| `git_submodule_list` | `commands/ops.rs` | route | 1 |
| `git_submodule_update` | `commands/ops.rs` | route | 1 |
| `git_submodule_update_one` | `commands/ops.rs` | route | 1 |
| `git_switch_branch` | `commands/ops.rs` | route | 1 |
| `git_tracked_ignored` | `commands/tracked_ignored.rs` | route | 1 |
| `git_unstage` | `commands/ops.rs` | route | 1 |
| `git_unstage_patch` | `commands/ops.rs` | route | 1 |
| `git_untrack_paths` | `commands/tracked_ignored.rs` | route | 1 |
| `path_exists` | `commands/workspace.rs` | route | 1 |
| `read_commit_template` | `commands/read.rs` | route | 1 |
| `scan_secrets` | `commands/secrets.rs` | route | 1 |
| `snapshot_create` | `commands/snapshots.rs` | route | 1 |
| `snapshot_list` | `commands/snapshots.rs` | route | 1 |
| `snapshot_prune` | `commands/snapshots.rs` | route | 1 |
| `snapshot_restore` | `commands/snapshots.rs` | route | 1 |
| `stack_delete_merged_parent` | `commands/stack.rs` | route | 1 |
| `stack_restack_plan` | `commands/stack.rs` | route | 1 |
| `stack_set_parent` | `commands/stack.rs` | route | 1 |
| `stack_status` | `commands/stack.rs` | route | 1 |
| `stack_unset` | `commands/stack.rs` | route | 1 |
| `watch_repo_start` | `commands/watcher.rs` | route | 1 |
| `watch_repo_stop` | `commands/watcher.rs` | route | 1 |
| `workspace_fetch_all` | `commands/workspace.rs` | route | 1 |
| `workspace_pull_all` | `commands/workspace.rs` | route | 1 |
| `workspace_read` | `commands/workspace.rs` | route | 1 |
| `workspace_status_all` | `commands/workspace.rs` | route | 1 |
| `workspace_write` | `commands/workspace.rs` | route | 1 |

## History & Git Tree (`history`)

10 views, 18 composables, 5 other modules, 25 commands (0 without route), 13763 lines.

**Tests**

- Unit: CommitGraph.* (multi-select, bisect and stack menus, remote dedup), dagLayout, graphLayoutPin, useCommitSelection, useBisectStart, BisectBanner, useFileCompare, useFileHistoryLists, useFileHistoryCombine, useInteractiveRebase-pending-split; real-repo rebaseContinue.git.
- Parity: git-log, git-show, git-blame, git-file-diff, git-bisect-status, git-rebase-onto, git-cherry-pick-wip.
- `dev:web` proves: The Git Tree, file history, blame, interactive rebase, split commit, tags and a guided bisect (bisect.devserver.test.ts) on a real repository.
- `dev:web` cannot prove: AI release notes, squash suggestions and blame context go through the dev-server's spawnSync provider call, which blocks its thread: responsiveness during a call is not representative.
- Packaged app only: None.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/BisectBanner.vue` | 188 | 1 | yes | rehome → palette (proposed) | Bisect starts from the palette; the banner shows while one runs. |
| `components/CherryPickPanel.vue` | 349 | 0 | — | remove (proposed) | Nothing imports it. |
| `components/CommitGraph.vue` | 3428 | 1 | yes | rehome → instrument (proposed) | The graph instrument: every task's branch against the target. |
| `components/CommitLog.vue` | 1489 | 0 | — | remove (proposed) | Nothing imports it (the Git Tree replaced it). |
| `components/EditCommitOverlay.vue` | 196 | 1 | — | keep (proposed) | Follows the graph and the rebase editor. |
| `components/FileHistoryViewer.vue` | 1322 | 1 | — | rehome → files (proposed) | Guess: a file's history opens from the file; could be a graph instrument view instead. |
| `components/RebaseEditor.vue` | 1450 | 1 | — | rehome → integration (proposed) | Guess: reordering and squashing a task's commits before integrating it; alternative: palette. |
| `components/ReleaseNotesModal.vue` | 342 | 3 | — | rehome → palette (proposed) |  |
| `components/SplitCommitModal.vue` | 665 | 1 | — | keep (proposed) |  |
| `components/TagsPanel.vue` | 599 | 1 | — | rehome → palette (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/bisectError.ts` | 26 | 2 | — |
| `composables/releaseNotesState.ts` | 39 | 4 | — |
| `composables/useBisectStart.ts` | 128 | 1 | yes |
| `composables/useBisectStatus.ts` | 174 | 1 | — |
| `composables/useBlameContext.ts` | 167 | 1 | — |
| `composables/useBranchPrSearch.ts` | 104 | 2 | yes |
| `composables/useCommitActions.ts` | 462 | 1 | — |
| `composables/useCommitSearch.ts` | 216 | 2 | — |
| `composables/useCommitSelection.ts` | 129 | 5 | yes |
| `composables/useFileCompare.ts` | 103 | 1 | yes |
| `composables/useFileHistoryCombine.ts` | 79 | 1 | yes |
| `composables/useFileHistoryLists.ts` | 114 | 1 | yes |
| `composables/useInteractiveRebase.ts` | 404 | 3 | — |
| `composables/useReleaseNotes.ts` | 238 | 2 | — |
| `composables/useSplitCommit.ts` | 241 | 3 | — |
| `composables/useSquashSuggestion.ts` | 261 | 1 | — |
| `composables/useStickyWidth.ts` | 48 | 1 | yes |
| `composables/useTagSuggestion.ts` | 134 | 1 | — |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/bisectEndpoints.ts` | 44 | 2 | yes |
| `utils/combinedPaths.ts` | 50 | 1 | yes |
| `utils/dagLayout.ts` | 370 | 2 | yes |
| `utils/fileHistoryNames.ts` | 61 | 1 | yes |
| `utils/graphLayoutPin.ts` | 143 | 1 | yes |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `git_bisect_mark` | `commands/bisect.rs` | route | 1 |
| `git_bisect_reset` | `commands/bisect.rs` | route | 1 |
| `git_bisect_start` | `commands/bisect.rs` | route | 1 |
| `git_bisect_status` | `commands/bisect.rs` | route | 1 |
| `git_blame` | `commands/read.rs` | route | 1 |
| `git_checkout_commit` | `commands/ops.rs` | route | 1 |
| `git_cherry_pick` | `commands/ops.rs` | route | 1 |
| `git_create_tag` | `commands/ops.rs` | route | 1 |
| `git_delete_remote_tag` | `commands/ops.rs` | route | 1 |
| `git_delete_tag` | `commands/ops.rs` | route | 1 |
| `git_file_diff` | `commands/read.rs` | route | 1 |
| `git_file_log` | `commands/read.rs` | route | 1 |
| `git_file_log_pickaxe` | `commands/read.rs` | route | 1 |
| `git_file_log_range` | `commands/read.rs` | route | 1 |
| `git_interactive_rebase` | `commands/ops.rs` | route | 1 |
| `git_list_tags` | `commands/ops.rs` | route | 1 |
| `git_log` | `commands/read.rs` | route | 1 |
| `git_merge_base` | `commands/ops.rs` | route | 1 |
| `git_push_tags` | `commands/ops.rs` | route | 1 |
| `git_rebase_onto` | `commands/ops.rs` | route | 1 |
| `git_reset_to_commit` | `commands/ops.rs` | route | 1 |
| `git_revert_commit` | `commands/ops.rs` | route | 1 |
| `git_show` | `commands/read.rs` | route | 1 |
| `git_split_commit` | `commands/ops.rs` | route | 1 |
| `git_unpushed_tags` | `commands/ops.rs` | route | 1 |

## Diff (`diff`)

9 views, 12 composables, 17 other modules, 12 commands (0 without route), 9670 lines.

**Tests**

- Unit: DiffViewer-*, CommitDiffViewer.*, CombinedDiffBody*, FileExplorerPanel, FileTreePane, useLazyRepoTree, useFilePreview, useDiffEdit, useCodeMirror, useCombinedDiff, combined* utils, unifiedDiff, diffRange.
- Parity: git-diff, git-combined-diff, git-file-lineage, diff-edit-roundtrip, read-file, list-repo-dir, write-failure, write-file-symlink.
- `dev:web` proves: Working-tree and commit diffs, combined diffs, the File Explorer tree, editing and saving a file.
- `dev:web` cannot prove: The dev-server keeps CRLF in diff line content where Rust strips it, and combined @@@ header numbers differ (ROADMAP, 'One diff parser'); open_in_editor has no route (desktop only).
- Packaged app only: Reveal in Finder/Explorer and open in the external editor; read_file/write_file path checks against the real filesystem permissions.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/CodeEditor.vue` | 126 | 2 | — | keep (proposed) | Follows the diff viewer and the merge editor. |
| `components/CombinedDiffBody.vue` | 332 | 1 | yes | keep (proposed) |  |
| `components/CombinedDiffView.vue` | 70 | 1 | — | keep (proposed) | Opened from the graph instrument, as today from the Git Tree. |
| `components/CommitDiffViewer.vue` | 1239 | 2 | yes | keep (proposed) | Follows the graph instrument. |
| `components/DiffViewer.vue` | 1808 | 3 | — | rehome → files (proposed) |  |
| `components/FileExplorerPanel.vue` | 1150 | 1 | yes | rehome → files (proposed) |  |
| `components/FileTreePane.vue` | 451 | 1 | yes | keep (proposed) | Follows the File Explorer into the Files mode. |
| `components/FolderDiffTree.vue` | 513 | 0 | — | remove (proposed) | Nothing imports it; folder_diff has no other caller. |
| `components/ImageDiffViewer.vue` | 747 | 1 | — | rehome → files (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/explorerTabView.ts` | 42 | 1 | yes |
| `composables/fileTreeKeymap.ts` | 116 | 1 | yes |
| `composables/useBlameGutter.ts` | 70 | 1 | yes |
| `composables/useCodeMirror.ts` | 206 | 2 | yes |
| `composables/useCombinedDiff.ts` | 48 | 5 | yes |
| `composables/useCombinedSummary.ts` | 105 | 1 | yes |
| `composables/useDiffEdit.ts` | 145 | 2 | yes |
| `composables/useFileExplorer.ts` | 198 | 2 | yes |
| `composables/useFilePreview.ts` | 215 | 3 | yes |
| `composables/useLazyRepoTree.ts` | 534 | 4 | yes |
| `composables/useLineRange.ts` | 104 | 4 | yes |
| `composables/useTreeScopeRoot.ts` | 59 | 1 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/codemirrorLibs.ts` | 120 | 3 | — |
| `utils/combinedAttribution.ts` | 195 | 3 | yes |
| `utils/combinedCache.ts` | 44 | 3 | — |
| `utils/combinedError.ts` | 40 | 4 | yes |
| `utils/combinedEsc.ts` | 25 | 1 | yes |
| `utils/combinedLoader.ts` | 69 | 1 | yes |
| `utils/commitColors.ts` | 11 | 2 | — |
| `utils/diffLineKey.ts` | 11 | 3 | — |
| `utils/diffMode.ts` | 25 | 11 | — |
| `utils/diffRange.ts` | 111 | 3 | yes |
| `utils/highlight.ts` | 209 | 4 | — |
| `utils/imagePath.ts` | 54 | 2 | — |
| `utils/latestOnly.ts` | 29 | 2 | yes |
| `utils/patchBuilder.ts` | 136 | 3 | — |
| `utils/revealLabel.ts` | 17 | 1 | yes |
| `utils/unifiedDiff.ts` | 126 | 3 | yes |
| `utils/wordDiff.ts` | 170 | 3 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `folder_diff` | `commands/files.rs` | route | 1 |
| `git_combined_diff` | `commands/combined.rs` | route | 1 |
| `git_diff` | `commands/read.rs` | route | 1 |
| `git_file_lineage` | `commands/combined.rs` | route | 1 |
| `list_dir` | `commands/files.rs` | route | 1 |
| `list_repo_dir` | `commands/files.rs` | route | 1 |
| `list_repo_tree` | `commands/files.rs` | route | 1 |
| `open_in_editor` | `commands/ops.rs` | desktop only | 1 |
| `read_file` | `commands/files.rs` | route | 1 |
| `read_file_at_revision` | `commands/files.rs` | route | 1 |
| `reveal_in_file_manager` | `commands/ops.rs` | route | 1 |
| `write_file` | `commands/files.rs` | route | 1 |

## Merge & resolution (`merge`)

11 views, 13 composables, 11 other modules, 12 commands (1 without route), 10107 lines.

**Tests**

- Unit: MergeEditor-*, MergePreviewPanel-*, useGitWand-* (bulk, races, reset, base recovery), useMergePreview-*, useApplyFromPreview, useAiHunkQueue, useConflictHistory, coreEngine, llm-fallback-integration, mergeEditor-cwd-wiring; real-repo mergeAbort.git and operationAction.git. The engine itself is tested in packages/core.
- Parity: preview-merge, preview-rebase, preview-cherry-pick, apply-from-preview, auto-merge-refusal, git-operation-action.
- `dev:web` proves: Conflicts on a real repository, merge preview and apply, the merge editor, resolution with the engine in its Web Worker.
- `dev:web` cannot prove: AI hunk resolution and explanations: the dev-server spawns the provider with spawnSync, so a batch runs serialized and blocks every other request (measured 10.1 s); git_conflict_check and shell_exec (a custom automation's shell step) have no route.
- Packaged app only: The AI hunk queue's responsiveness while a real batch runs (Real-machine checklist, issue #196).

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/ConflictAlert.vue` | 115 | 0 | — | remove (proposed) | Nothing imports it. |
| `components/FileList.vue` | 239 | 0 | — | remove (proposed) | Nothing imports it. |
| `components/LlmTracePanel.vue` | 510 | 1 | yes | keep (proposed) | Guess: lodged inside the merge surface (v4.1) with the merge editor. |
| `components/MergeApplyReport.vue` | 105 | 1 | — | replace → the merge surface (v4.1) (proposed) |  |
| `components/MergeEditor.vue` | 2419 | 1 | yes | replace → the merge surface (v4.1) (proposed) |  |
| `components/MergePreviewPanel.vue` | 845 | 3 | — | replace → the merge surface (v4.1) (proposed) |  |
| `components/MergeSuccessModal.vue` | 178 | 1 | — | replace → the merge surface (v4.1) (proposed) |  |
| `components/RebaseProgressBanner.vue` | 383 | 1 | yes | rehome → integration (proposed) | Guess: an operation in progress is shown where the task is integrated. |
| `components/ResolutionPreviewPanel.vue` | 140 | 1 | yes | replace → the merge surface (v4.1) (proposed) |  |
| `components/ResolveAutoSummaryModal.vue` | 132 | 1 | yes | replace → the merge surface (v4.1) (proposed) |  |
| `components/TokenMergePanel.vue` | 125 | 1 | yes | keep (proposed) | Guess: lodged inside the merge surface (v4.1) with the merge editor. |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useAcceptedReports.ts` | 51 | 1 | yes |
| `composables/useAiHunkQueue.ts` | 304 | 1 | yes |
| `composables/useApplyFromPreview.ts` | 397 | 9 | yes |
| `composables/useConflictEditorSelection.ts` | 58 | 1 | yes |
| `composables/useConflictHistory.ts` | 104 | 2 | yes |
| `composables/useCustomAutomations.ts` | 174 | 2 | — |
| `composables/useGitWand.ts` | 1330 | 4 | — |
| `composables/useHunkExplanation.ts` | 156 | 1 | yes |
| `composables/useMergePreview.ts` | 450 | 7 | — |
| `composables/useMergeRisk.ts` | 157 | 1 | — |
| `composables/useResolutionMemory.ts` | 240 | 3 | — |
| `composables/useResolutionSelection.ts` | 207 | 3 | yes |
| `composables/useTierStats.ts` | 175 | 2 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `locales/explain/es.ts` | 39 | 1 | — |
| `locales/explain/fr.ts` | 39 | 1 | — |
| `locales/explain/pt-BR.ts` | 39 | 1 | — |
| `locales/explain/zh-CN.ts` | 39 | 1 | — |
| `utils/coreEngine.ts` | 142 | 2 | yes |
| `utils/diffHighlight.ts` | 172 | 1 | yes |
| `utils/hunkExplanation.ts` | 103 | 2 | yes |
| `utils/llmFallbackRc.ts` | 64 | 3 | yes |
| `utils/operationKinds.ts` | 40 | 1 | yes |
| `utils/resolutionReport.ts` | 329 | 4 | yes |
| `workers/coreEngine.worker.ts` | 107 | 1 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `get_conflicted_files` | `commands/ops.rs` | route | 1 |
| `get_tree_conflicts` | `commands/ops.rs` | route | 1 |
| `git_conflict_check` | `commands/ops.rs` | GAP (no route) | 1 |
| `git_merge` | `commands/ops.rs` | route | 1 |
| `git_operation_action` | `commands/ops.rs` | route | 1 |
| `preview_cherry_pick` | `commands/read.rs` | route | 1 |
| `preview_merge` | `commands/read.rs` | route | 1 |
| `preview_rebase` | `commands/read.rs` | route | 1 |
| `preview_restack` | `commands/read.rs` | route | 1 |
| `reconstruct_conflict` | `commands/ops.rs` | route | 1 |
| `resolve_tree_conflict` | `commands/ops.rs` | route | 1 |
| `shell_exec` | `commands/ops.rs` | desktop only | 1 |

## Forges & PRs (`forges`)

15 views, 38 composables, 14 other modules, 160 commands (97 without route), 29343 lines.

**Tests**

- Unit: usePrPanel-* (about 20 files), usePrCache-*, useLaunchpad*, LaunchpadView, the forge providers (AzureProvider, GitLabProvider, GiteaProvider, CursorProvider), backend-pr*, backend-gitlab*, backend-gitea, useCreateIssue-*, CreateIssueModal-*, ciChecks, mapCICheck.
- Parity: gitea-remote-info only; the forge commands are compared through the *.devserver.test.ts files instead: ghBranchPr, issues, devPrRepo.
- `dev:web` proves: GitHub through gh: PR list, detail, review, merge, issues and issue creation; Gitea read paths.
- `dev:web` cannot prove: GitLab, Azure DevOps and Bitbucket were never exercised for real (no glab pipeline, no Azure build); most forge commands have no route (none of Azure's, one of Bitbucket's); keychain credentials (credentials.rs) are desktop only.
- Packaged app only: Issue creation (#301) and private-repository attachments (#302) in the packaged app; gh targeting and GitHub Enterprise (#300); the live CI tab on a real GitLab pipeline and an Azure build (#295, #296).

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/CreateIssueModal.vue` | 623 | 1 | yes | rehome → palette (proposed) | New issue is a palette action. |
| `components/ForkModal.vue` | 313 | 1 | — | rehome → palette (proposed) | Guess: forking is occasional. |
| `components/IssueDetailView.vue` | 362 | 1 | — | rehome → instrument (proposed) | Guess: read beside the task with PR & CI; a task can start from an issue. |
| `components/IssueSuggestList.vue` | 95 | 1 | yes | keep (proposed) | Follows the commit field. |
| `components/LaunchpadView.vue` | 2099 | 1 | yes | replace → the task sidebar, across repositories, with what waits for an answer on top (proposed) | Guess: the cross-repository inbox is what the sidebar becomes; alternative: rehome to instrument for PRs that are not tasks. |
| `components/PrCommentThread.vue` | 507 | 1 | — | keep (proposed) | Follows the PR view. |
| `components/PrCreateView.vue` | 1777 | 1 | — | rehome → instrument (proposed) | PR & CI instrument, opened from the task. |
| `components/PrDetailView.vue` | 3599 | 1 | — | rehome → instrument (proposed) | PR & CI instrument. |
| `components/PrInlineDiff.vue` | 1617 | 2 | yes | keep (proposed) | Follows the PR view. |
| `components/PrIntelligencePanel.vue` | 1182 | 2 | — | keep (proposed) | Follows the PR view. |
| `components/PrListSidebar.vue` | 877 | 1 | — | rehome → instrument (proposed) | Guess: the PR state of a task shows in its sidebar row; the list of the repository's other PRs stays in the PR & CI instrument. |
| `components/PrReactions.vue` | 269 | 2 | — | keep (proposed) |  |
| `components/PrReviewModal.vue` | 320 | 2 | — | keep (proposed) |  |
| `components/PullRequestPanel.vue` | 1402 | 0 | — | remove (proposed) | Nothing imports it (PrDetailView took over). |
| `components/SettingsAccountsTab.vue` | 745 | 1 | — | rehome → settings (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/createdIssueToast.ts` | 68 | 1 | yes |
| `composables/forge/AzureProvider.ts` | 218 | 1 | yes |
| `composables/forge/BitbucketProvider.ts` | 294 | 2 | — |
| `composables/forge/CursorProvider.ts` | 212 | 2 | yes |
| `composables/forge/GitHubProvider.ts` | 277 | 2 | — |
| `composables/forge/GitLabProvider.ts` | 401 | 2 | yes |
| `composables/forge/GiteaProvider.ts` | 237 | 2 | yes |
| `composables/forge/index.ts` | 10 | 0 | — |
| `composables/forge/types.ts` | 337 | 19 | — |
| `composables/forge/useForge.ts` | 157 | 9 | — |
| `composables/issueLister.ts` | 21 | 1 | yes |
| `composables/useAccounts.ts` | 258 | 4 | — |
| `composables/useAzureAuth.ts` | 30 | 1 | — |
| `composables/useCreateIssue.ts` | 1149 | 6 | yes |
| `composables/useCredentials.ts` | 184 | 1 | — |
| `composables/useDeviceFlowAuth.ts` | 140 | 2 | — |
| `composables/useGithubAuth.ts` | 32 | 1 | — |
| `composables/useIssuePanel.ts` | 115 | 2 | yes |
| `composables/useIssueSuggest.ts` | 335 | 3 | yes |
| `composables/useLaunchpadInbox.ts` | 334 | 1 | yes |
| `composables/useLaunchpadIssues.ts` | 156 | 2 | yes |
| `composables/useLaunchpadNotifications.ts` | 178 | 1 | yes |
| `composables/useLaunchpadPins.ts` | 124 | 2 | yes |
| `composables/useLaunchpadPoller.ts` | 79 | 1 | — |
| `composables/useLaunchpadPrs.ts` | 94 | 5 | yes |
| `composables/useLaunchpadScope.ts` | 72 | 1 | yes |
| `composables/useLaunchpadTeam.ts` | 126 | 1 | yes |
| `composables/useLaunchpadWip.ts` | 34 | 1 | yes |
| `composables/usePrAttachments.ts` | 328 | 2 | yes |
| `composables/usePrCache.ts` | 371 | 2 | yes |
| `composables/usePrDescription.ts` | 457 | 2 | — |
| `composables/usePrHunkCritique.ts` | 154 | 1 | — |
| `composables/usePrPanel.ts` | 2155 | 7 | yes |
| `composables/usePrReviewKeymap.ts` | 69 | 2 | yes |
| `composables/usePrReviewNav.ts` | 144 | 1 | yes |
| `composables/useRepoActionCards.ts` | 65 | 1 | yes |
| `composables/useRepoRemote.ts` | 87 | 2 | yes |
| `composables/useReviewIntelligence.ts` | 313 | 1 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/backend-bitbucket.ts` | 208 | 1 | — |
| `utils/backend-gitea.ts` | 173 | 1 | yes |
| `utils/backend-gitlab.ts` | 455 | 2 | yes |
| `utils/backend-pr.ts` | 1628 | 7 | yes |
| `utils/ciChecks.ts` | 121 | 2 | yes |
| `utils/forgeNames.ts` | 18 | 2 | — |
| `utils/forgeUrls.ts` | 188 | 2 | yes |
| `utils/githubAttachments.ts` | 122 | 3 | yes |
| `utils/issuePrefill.ts` | 199 | 5 | yes |
| `utils/issueRefs.ts` | 162 | 3 | yes |
| `utils/issueTemplates.ts` | 197 | 1 | yes |
| `utils/prBodyMedia.ts` | 166 | 1 | yes |
| `utils/prCommentThreads.ts` | 90 | 2 | yes |
| `utils/reportGuard.ts` | 14 | 1 | yes |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `az_add_like` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_branches` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_checkout_pr` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_create_pr` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_current_user` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_delete_like` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_disable_auto_merge` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_enable_auto_merge` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_list_likes` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_list_prs` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_merge_pr` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_checks` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_comments` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_count` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_create_comment` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_detail` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_diff` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_edit` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_files` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_ready` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_pr_reviews` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_reviewer_candidates` | `commands/azure.rs` | GAP (no route) | 1 |
| `az_submit_review` | `commands/azure.rs` | GAP (no route) | 1 |
| `azure_device_poll` | `commands/azure.rs` | GAP (no route) | 1 |
| `azure_device_start` | `commands/azure.rs` | GAP (no route) | 1 |
| `azure_sign_out` | `commands/azure.rs` | GAP (no route) | 1 |
| `azure_token_present` | `commands/azure.rs` | GAP (no route) | 1 |
| `bb_approve_pr` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_branches` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_checkout_pr` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_convert_draft_to_ready` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_create_comment` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_create_pr` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_current_user` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_delete_comment` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_get_pr` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_list_issues` | `commands/bitbucket.rs` | route | 1 |
| `bb_list_prs` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_list_reviews` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_merge_pr` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_annotations` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_ci_checks` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_comments` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_count` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_diff` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_edit` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_pr_files` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_reviewer_candidates` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `bb_update_comment` | `commands/bitbucket.rs` | GAP (no route) | 1 |
| `delete_credential` | `commands/credentials.rs` | desktop only | 1 |
| `detect_glab` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `get_credential` | `commands/credentials.rs` | desktop only | 1 |
| `gh_add_reaction` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_branch_pr` | `commands/gh.rs` | route | 1 |
| `gh_branches` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_check_annotations` | `commands/gh.rs` | route | 1 |
| `gh_checkout_pr` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_create_gitwand_issue` | `commands/gh_issues.rs` | route | 1 |
| `gh_create_issue` | `commands/gh_issues.rs` | route | 1 |
| `gh_create_pr` | `commands/gh.rs` | route | 1 |
| `gh_current_user` | `commands/ops.rs` | route | 1 |
| `gh_delete_reaction` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_disable_auto_merge` | `commands/gh.rs` | route | 1 |
| `gh_dismiss_review` | `commands/gh.rs` | route | 1 |
| `gh_enable_auto_merge` | `commands/gh.rs` | route | 1 |
| `gh_fork` | `commands/ops.rs` | route | 1 |
| `gh_fork_info` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_gitwand_writable` | `commands/gh_issues.rs` | route | 1 |
| `gh_issue_add_comment` | `commands/gh.rs` | route | 1 |
| `gh_issue_available` | `commands/gh_issues.rs` | route | 1 |
| `gh_issue_comments` | `commands/gh.rs` | route | 1 |
| `gh_issue_detail` | `commands/gh.rs` | route | 1 |
| `gh_issue_set_state` | `commands/gh.rs` | route | 1 |
| `gh_issue_targets` | `commands/gh_issues.rs` | route | 1 |
| `gh_issue_templates` | `commands/gh_issues.rs` | route | 1 |
| `gh_list_assignees` | `commands/gh_issues.rs` | route | 1 |
| `gh_list_issues` | `commands/gh.rs` | route | 1 |
| `gh_list_labels` | `commands/gh_issues.rs` | route | 1 |
| `gh_list_milestones` | `commands/gh_issues.rs` | route | 1 |
| `gh_list_prs` | `commands/gh.rs` | route | 1 |
| `gh_list_reactions` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_list_reviewer_candidates` | `commands/gh.rs` | route | 1 |
| `gh_merge_pr` | `commands/gh.rs` | route | 1 |
| `gh_pr_attachment_urls` | `commands/gh.rs` | route | 1 |
| `gh_pr_checks` | `commands/gh.rs` | route | 1 |
| `gh_pr_comments` | `commands/gh.rs` | route | 1 |
| `gh_pr_count` | `commands/gh.rs` | route | 1 |
| `gh_pr_create_comment` | `commands/gh.rs` | route | 1 |
| `gh_pr_delete_comment` | `commands/gh.rs` | route | 1 |
| `gh_pr_detail` | `commands/gh.rs` | route | 1 |
| `gh_pr_diff` | `commands/gh.rs` | route | 1 |
| `gh_pr_edit` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_pr_freshness_signal` | `commands/gh.rs` | route | 1 |
| `gh_pr_issue_comments` | `commands/gh.rs` | route | 1 |
| `gh_pr_ready` | `commands/gh.rs` | GAP (no route) | 1 |
| `gh_pr_review_threads` | `commands/gh.rs` | route | 1 |
| `gh_pr_reviews` | `commands/gh.rs` | route | 1 |
| `gh_pr_set_base` | `commands/gh.rs` | route | 1 |
| `gh_pr_update_comment` | `commands/gh.rs` | route | 1 |
| `gh_request_reviewers` | `commands/gh.rs` | route | 1 |
| `gh_set_review_thread_resolved` | `commands/gh.rs` | route | 1 |
| `gitea_branches` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_checkout_pr` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_convert_draft_to_ready` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_create_comment` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_create_pr` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_current_user` | `commands/gitea.rs` | route | 1 |
| `gitea_delete_comment` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_get_pr` | `commands/gitea.rs` | route | 1 |
| `gitea_list_issues` | `commands/gitea.rs` | route | 1 |
| `gitea_list_prs` | `commands/gitea.rs` | route | 1 |
| `gitea_list_reviews` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_merge_pr` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_pr_comments` | `commands/gitea.rs` | route | 1 |
| `gitea_pr_count` | `commands/gitea.rs` | route | 1 |
| `gitea_pr_diff` | `commands/gitea.rs` | route | 1 |
| `gitea_pr_edit` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_pr_files` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_pr_status` | `commands/gitea.rs` | route | 1 |
| `gitea_reviewer_candidates` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_update_comment` | `commands/gitea.rs` | GAP (no route) | 1 |
| `gitea_validate_token` | `commands/gitea.rs` | GAP (no route) | 1 |
| `github_device_poll` | `commands/github_api.rs` | route | 1 |
| `github_device_start` | `commands/github_api.rs` | route | 1 |
| `github_token_present` | `commands/github_api.rs` | route | 1 |
| `gl_add_reaction` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_approve_mr` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_branches` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_checkout_mr` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_convert_draft_to_ready` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_create_mr` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_current_user` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_delete_reaction` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_disable_auto_merge` | `commands/gitlab.rs` | route | 1 |
| `gl_enable_auto_merge` | `commands/gitlab.rs` | route | 1 |
| `gl_get_mr` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_list_issues` | `commands/gitlab.rs` | route | 1 |
| `gl_list_mrs` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_list_reactions` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_list_reviews` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_merge_mr` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_annotations` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_count` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_create_discussion` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_create_note` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_delete_note` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_diff` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_diff_refs` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_edit` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_files` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_notes` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_pipelines` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_mr_update_note` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_request_reviewers` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `gl_reviewer_candidates` | `commands/gitlab.rs` | GAP (no route) | 1 |
| `pr_files` | `commands/ops.rs` | route | 1 |
| `set_credential` | `commands/credentials.rs` | desktop only | 1 |
| `workspace_issues_all` | `commands/workspace.rs` | route | 1 |
| `workspace_prs_all` | `commands/workspace.rs` | route | 1 |
| `workspace_wip_all` | `commands/workspace.rs` | route | 1 |

## AI (`ai`)

6 views, 17 composables, 3 other modules, 24 commands (4 without route), 6833 lines.

**Tests**

- Unit: useAIProvider-* (prompt, opencode, OpenAI-compatible without key), useAiTemplates, useAiApiKey, useAllowedAiEndpoints, useCommitReview, CommitReviewModal, usePrPreReview, usePrReviewQueue, usePrSummary, prAnnotations; Rust commands::ai::tests pins spawn_blocking.
- Parity: ai-http-request, dev-ai-endpoint-gate.
- `dev:web` proves: Every CLI provider and HTTP endpoint can be called for real; templates, endpoint approval and Commit Review findings render.
- `dev:web` cannot prove: The dev-server runs CLI providers with spawnSync on its one thread: concurrency, cancellation and the app's responsiveness during a call are the opposite of Rust's; the MCP catalog commands have no route.
- Packaged app only: The OS keychain for the API key; the window keeps painting during a real AI batch (Real-machine checklist).

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/AiContextButton.vue` | 178 | 3 | — | keep (proposed) |  |
| `components/AiSparkle.vue` | 99 | 19 | — | keep (proposed) |  |
| `components/AiTemplateMenu.vue` | 353 | 4 | — | keep (proposed) |  |
| `components/CommitReviewDecisionModal.vue` | 142 | 1 | yes | rehome → instrument (proposed) | Commit Review is a gate at the Git boundary; its findings are shown with the guardrails instrument. |
| `components/CommitReviewModal.vue` | 274 | 1 | yes | rehome → instrument (proposed) | Commit Review is a gate at the Git boundary; its findings are shown with the guardrails instrument. |
| `components/SettingsMcpTab.vue` | 811 | 1 | — | rehome → settings (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/aiTemplateDefaults.ts` | 196 | 8 | — |
| `composables/commitReviewKeymap.ts` | 49 | 2 | yes |
| `composables/commitReviewState.ts` | 377 | 2 | yes |
| `composables/prAiLocale.ts` | 26 | 8 | yes |
| `composables/prAnnotations.ts` | 124 | 4 | yes |
| `composables/useAIProvider.ts` | 936 | 39 | — |
| `composables/useAiApiKey.ts` | 332 | 3 | yes |
| `composables/useAiExtraContext.ts` | 39 | 4 | yes |
| `composables/useAiTemplates.ts` | 224 | 10 | yes |
| `composables/useAllowedAiEndpoints.ts` | 82 | 1 | yes |
| `composables/useCommitReview.ts` | 811 | 1 | yes |
| `composables/useCommitReviewNav.ts` | 104 | 2 | yes |
| `composables/useMcpRegistry.ts` | 342 | 1 | — |
| `composables/usePrFindingFilter.ts` | 42 | 2 | yes |
| `composables/usePrPreReview.ts` | 296 | 13 | yes |
| `composables/usePrReviewQueue.ts` | 80 | 2 | yes |
| `composables/usePrSummary.ts` | 131 | 2 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/backend-ai.ts` | 691 | 1 | — |
| `utils/reviewFindingsSort.ts` | 27 | 2 | — |
| `utils/reviewFixPrompt.ts` | 67 | 1 | yes |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `ai_allowed_endpoints` | `commands/ai_http.rs` | route | 1 |
| `ai_api_key_hint` | `commands/ai_http.rs` | route | 1 |
| `ai_api_key_set` | `commands/ai_http.rs` | route | 1 |
| `ai_http_request` | `commands/ai_http.rs` | route | 1 |
| `ai_revoke_endpoint` | `commands/ai_http.rs` | route | 1 |
| `antigravity_cli_prompt` | `commands/ai.rs` | route | 1 |
| `antigravity_list_models` | `commands/ai.rs` | route | 1 |
| `claude_cli_login` | `commands/ai.rs` | route | 1 |
| `claude_cli_prompt` | `commands/ai.rs` | route | 1 |
| `codex_cli_prompt` | `commands/ai.rs` | route | 1 |
| `codex_list_models` | `commands/ai.rs` | route | 1 |
| `copilot_cli_prompt` | `commands/ai.rs` | route | 1 |
| `copilot_list_models` | `commands/ai.rs` | route | 1 |
| `detect_antigravity_cli` | `commands/ai.rs` | route | 1 |
| `detect_claude_cli` | `commands/ai.rs` | route | 1 |
| `detect_codex_cli` | `commands/ai.rs` | route | 1 |
| `detect_copilot_cli` | `commands/ai.rs` | route | 1 |
| `detect_opencode_cli` | `commands/ai.rs` | route | 1 |
| `mcp_detect_configs` | `commands/mcp_catalog.rs` | GAP (no route) | 1 |
| `mcp_install_server` | `commands/mcp_catalog.rs` | GAP (no route) | 1 |
| `mcp_read_config` | `commands/mcp_catalog.rs` | GAP (no route) | 1 |
| `mcp_uninstall_server` | `commands/mcp_catalog.rs` | GAP (no route) | 1 |
| `opencode_cli_prompt` | `commands/ai.rs` | route | 1 |
| `opencode_list_models` | `commands/ai.rs` | route | 1 |

## Worktrees & agents (`worktrees`)

7 views, 6 composables, 2 other modules, 27 commands (2 without route), 3594 lines.

**Tests**

- Unit: useWorktreeCreation, useWorktreeRemoval, useWorktreeMergeBack, useWorktreeHookTrust, worktreeBase, worktreeParser, useScratchWorktree, useAiTasks, worktreeCreation-wiring, worktreeHookTrust-wiring.
- Parity: worktree-guard, worktree-merge-back-check, worktree-resolve-base; the service is also checked by worktreeService, worktreeHooksTrust and worktreeProcesses .devserver.test.ts.
- `dev:web` proves: Creation, hook trust, merge-back, removal with teardown and restore as worktree on real repositories (QA 2026-11-07).
- `dev:web` cannot prove: scratch_worktree_discard and scratch_worktree_merge_back have no route; process teardown is the dev-server's, not the Job Object / process-group code of Rust.
- Packaged app only: Windows: hook commands through cmd /D /C, %VAR% expansion, Job Object teardown (Real-machine checklist).

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/AgentSessionsPanel.vue` | 461 | 1 | — | replace → the task sidebar (proposed) | Guess: a list of agent sessions is what the task sidebar shows. |
| `components/AiTaskCloseModal.vue` | 153 | 1 | — | replace → closing a task from the task sidebar (proposed) | Guess: an AI task is a v4 task; its close flow joins the worktree removal of the sidebar. |
| `components/AiTaskNameModal.vue` | 130 | 1 | — | replace → task creation (from a branch, a PR or an issue) (proposed) | Guess: naming an AI task becomes the first step of creating a task. |
| `components/MergeBackDialog.vue` | 262 | 1 | — | replace → the merge surface (v4.1) (proposed) |  |
| `components/WorktreeHookTrustModal.vue` | 112 | 1 | — | rehome → instrument (proposed) | Trusting a repository's worktree commands is a guardrail; asked and revisited from the guardrails instrument. |
| `components/WorktreeManager.vue` | 922 | 1 | — | replace → the worktrees view (proposed) |  |
| `components/WorktreeRemoveDialog.vue` | 236 | 2 | — | keep (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useAiTasks.ts` | 117 | 1 | yes |
| `composables/useScratchWorktree.ts` | 96 | 1 | yes |
| `composables/useWorktreeCreation.ts` | 164 | 2 | yes |
| `composables/useWorktreeHookTrust.ts` | 121 | 4 | yes |
| `composables/useWorktreeMergeBack.ts` | 315 | 2 | yes |
| `composables/useWorktreeRemoval.ts` | 292 | 2 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/worktreeBase.ts` | 52 | 2 | yes |
| `utils/worktreeParser.ts` | 161 | 0 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `agent_session_launch` | `commands/ops.rs` | route | 1 |
| `agent_session_list` | `commands/ops.rs` | route | 1 |
| `git_worktree_add` | `commands/ops.rs` | route | 1 |
| `git_worktree_list` | `commands/ops.rs` | route | 1 |
| `git_worktree_prune` | `commands/ops.rs` | route | 1 |
| `git_worktree_remove` | `commands/ops.rs` | route | 1 |
| `git_worktree_repair` | `commands/ops.rs` | route | 1 |
| `git_worktree_status_all` | `commands/ops.rs` | route | 1 |
| `scratch_worktree_create` | `commands/scratch.rs` | route | 1 |
| `scratch_worktree_discard` | `commands/scratch.rs` | GAP (no route) | 1 |
| `scratch_worktree_merge_back` | `commands/scratch.rs` | GAP (no route) | 1 |
| `snapshot_restore_as_worktree` | `commands/worktree.rs` | route | 1 |
| `worktree_create` | `commands/worktree.rs` | route | 1 |
| `worktree_guard` | `commands/worktree.rs` | route | 1 |
| `worktree_hooks_trust` | `commands/worktree_trust.rs` | route | 1 |
| `worktree_hooks_trust_set` | `commands/worktree_trust.rs` | route | 1 |
| `worktree_merge_back_check` | `commands/worktree.rs` | route | 1 |
| `worktree_merge_back_fast_forward` | `commands/worktree.rs` | route | 1 |
| `worktree_merge_back_prepare` | `commands/worktree.rs` | route | 1 |
| `worktree_merge_back_squash` | `commands/worktree.rs` | route | 1 |
| `worktree_remove` | `commands/worktree.rs` | route | 1 |
| `worktree_remove_prepare` | `commands/worktree.rs` | route | 1 |
| `worktree_resolve_base` | `commands/worktree.rs` | route | 1 |
| `worktree_run_hook` | `commands/worktree.rs` | route | 1 |
| `worktree_stop_processes` | `commands/worktree_processes.rs` | route | 1 |
| `worktree_unlock` | `commands/worktree.rs` | route | 1 |
| `worktree_url` | `commands/worktree.rs` | route | 1 |

## Terminal (`terminal`)

2 views, 1 composable, 6 other modules, 4 commands (0 without route), 4023 lines.

**Tests**

- Unit: DomTerminal, emulator, keys (utils/vt), useTerminalSessions, terminalEvents, terminalShortcuts, AgentIcon, paths.
- Parity: None.
- `dev:web` proves: A real PTY session through the dev-server's terminal routes: rendering, input, resize.
- `dev:web` cannot prove: The Rust PTY and its exit events; long sessions and recovery after a freeze, v4.0's largest risk.
- Packaged app only: ConPTY exit events on Windows (Real-machine checklist); an all-day session in the packaged app.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/AgentIcon.vue` | 43 | 1 | yes | keep (proposed) | Follows the terminal into the Session mode and the task rows. |
| `components/TerminalPanel.vue` | 1256 | 1 | — | rehome → session (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useTerminalSessions.ts` | 356 | 3 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/paths.ts` | 12 | 1 | yes |
| `utils/terminalEvents.ts` | 12 | 1 | yes |
| `utils/vt/DomTerminal.ts` | 963 | 1 | yes |
| `utils/vt/emulator.ts` | 1203 | 1 | yes |
| `utils/vt/keys.ts` | 117 | 1 | yes |
| `utils/vt/wcwidth.ts` | 61 | 1 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `terminal_close` | `commands/terminal.rs` | route | 1 |
| `terminal_open` | `commands/terminal.rs` | route | 1 |
| `terminal_resize` | `commands/terminal.rs` | route | 1 |
| `terminal_write` | `commands/terminal.rs` | route | 1 |

## Settings (`settings`)

3 views, 2 composables, 2 other modules, 11 commands (1 without route), 7718 lines.

**Tests**

- Unit: useSettings-* (AI history, commit review, review AI, WIP tab, browse removed), gitwandHook, secretsHook, llmFallbackRc.
- Parity: read-gitwandrc-cors.
- `dev:web` proves: The panel and its tabs, .gitwandrc read and write, hooks listing and toggling.
- `dev:web` cannot prove: set_git_config has no route; telemetry and the software-rendering switch answer an in-memory toggle (dev:web sends nothing and has no webview to switch).
- Packaged app only: The software-rendering fallback on Linux (#257, only the #135 and #139 reporters can confirm); telemetry against the real endpoint.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/AutomationsPanel.vue` | 692 | 1 | — | rehome → settings (proposed) |  |
| `components/HooksPanel.vue` | 716 | 1 | — | rehome → settings (proposed) |  |
| `components/SettingsPanel.vue` | 5161 | 1 | — | rehome → settings (proposed) | Cut by domain on the way (ROADMAP, 'The largest files'). |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useScheduler.ts` | 196 | 1 | — |
| `composables/useSettings.ts` | 770 | 43 | — |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `utils/gitwandHook.ts` | 145 | 1 | yes |
| `utils/secretsHook.ts` | 38 | 1 | yes |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `git_hook_create` | `commands/ops.rs` | route | 1 |
| `git_hook_delete` | `commands/ops.rs` | route | 1 |
| `git_hook_list` | `commands/ops.rs` | route | 1 |
| `git_hook_toggle` | `commands/ops.rs` | route | 1 |
| `read_gitwandrc` | `commands/ops.rs` | route | 1 |
| `set_git_config` | `commands/ops.rs` | GAP (no route) | 1 |
| `software_rendering_get_state` | `commands/render_fallback.rs` | route | 1 |
| `software_rendering_set_enabled` | `commands/render_fallback.rs` | route | 1 |
| `telemetry_get_state` | `commands/telemetry.rs` | route | 1 |
| `telemetry_set_enabled` | `commands/telemetry.rs` | route | 1 |
| `write_gitwandrc` | `commands/files.rs` | route | 1 |

## Shell (`shell`)

12 views, 9 composables, 1 other module, 1 command (0 without route), 14434 lines.

**Tests**

- Unit: RepoTabStrip, useRepoTabs, useCollapseOnOverflow, connectivity, FolderPicker, csp-connect-src.
- Parity: None.
- `dev:web` proves: The frame renders: header, tabs, dock, palette, help; a repository is opened through the localStorage seed rather than the folder dialog.
- `dev:web` cannot prove: The native macOS menu (useAppMenu), the native folder dialog, OS notifications, the updater.
- Packaged app only: The updater and its manifest, the native menu, the folder dialog (#314), OS notifications.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `App.vue` | 6733 | 1 | — | replace → the workspace shell (proposed) |  |
| `components/AppDock.vue` | 885 | 1 | — | replace → the task sidebar (proposed) |  |
| `components/AppHeader.vue` | 1343 | 1 | — | replace → the task sidebar (proposed) |  |
| `components/EmptyState.vue` | 425 | 1 | — | replace → the workspace's no-repository screen (proposed) | The no-repository welcome survives in v4: open folder / path and clone move to the task sidebar (with FolderPicker and CloneModal), recent folders with them, fork to the palette (ForkModal). |
| `components/FolderPicker.vue` | 586 | 1 | yes | rehome → sidebar (proposed) | Guess: opening a repository adds it to the task sidebar. |
| `components/HelpView.vue` | 585 | 1 | — | rehome → palette (proposed) | Guess: help opens from the palette rather than the dock. |
| `components/RepoTabBar.vue` | 194 | 0 | — | replace → the task sidebar (proposed) | Nothing imports it today. |
| `components/UpdateModal.vue` | 357 | 2 | — | keep (proposed) |  |
| `components/header/HeaderLogo.vue` | 49 | 1 | — | remove (proposed) | Guess: the header it sits in goes; the task sidebar carries no logo. |
| `components/header/RepoTabStrip.vue` | 1203 | 1 | — | replace → the task sidebar (proposed) |  |
| `components/header/SearchPalette.vue` | 436 | 2 | — | rehome → palette (proposed) | It is the palette; it gains stash, tags, submodules, bisect, release notes, new issue. |
| `components/header/SearchTrigger.vue` | 110 | 1 | — | rehome → sidebar (proposed) | Guess: the palette's visible entry point moves to the sidebar. |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/branchPickerBridge.ts` | 59 | 11 | — |
| `composables/useAppMenu.ts` | 402 | 1 | — |
| `composables/useCollapseOnOverflow.ts` | 154 | 1 | yes |
| `composables/useConnectivity.ts` | 273 | 2 | — |
| `composables/useFolderHistory.ts` | 122 | 7 | — |
| `composables/useHeaderAlign.ts` | 63 | 1 | — |
| `composables/useNetworkStatus.ts` | 74 | 1 | — |
| `composables/useOsNotification.ts` | 87 | 1 | — |
| `composables/useRepoTabs.ts` | 288 | 5 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `main.ts` | 6 | 0 | — |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `check_remote_reachable` | `commands/network.rs` | route | 1 |

## Shared (`shared`)

4 views, 9 composables, 25 other modules, 1 command (0 without route), 27244 lines.

**Tests**

- Unit: BaseModal.focus, focusTrap, useI18n, useSafeHtml, markdown, urlSafety, imageProxy, useRemoteImages, useVirtualRows*, tooltip, relativeTime, concurrentMap, idleSchedule, platformToggle, patchArgs.git, commandRegistry and commandRegistry-parse (the route guard).
- Parity: dev-image-proxy.
- `dev:web` proves: Modals, avatars, markdown and remote-image consent render as in the app; the five locales load.
- `dev:web` cannot prove: open_url has no route (desktop only).
- Packaged app only: The gwimg: image proxy protocol under the packaged CSP.

### Views

| View | Lines | Importers | Test | v4 fate | Note |
| --- | --- | --- | --- | --- | --- |
| `components/Avatar.vue` | 112 | 12 | — | keep (proposed) |  |
| `components/BaseModal.vue` | 470 | 40 | yes | keep (proposed) |  |
| `components/ModalCloseButton.vue` | 48 | 2 | — | keep (proposed) |  |
| `components/RemoteImagesNotice.vue` | 75 | 4 | — | keep (proposed) |  |

### Composables

| Composable | Lines | Importers | Test |
| --- | --- | --- | --- |
| `composables/useAvatar.ts` | 106 | 6 | — |
| `composables/useDraggableResizable.ts` | 309 | 2 | — |
| `composables/useI18n.ts` | 150 | 128 | yes |
| `composables/useLogs.ts` | 125 | 6 | — |
| `composables/useRemoteImages.ts` | 99 | 3 | yes |
| `composables/useResizeObserver.ts` | 34 | 2 | — |
| `composables/useSafeHtml.ts` | 321 | 13 | yes |
| `composables/useTheme.ts` | 50 | 6 | — |
| `composables/useVirtualRows.ts` | 77 | 2 | yes |

### Other modules

| Module | Lines | Importers | Test |
| --- | --- | --- | --- |
| `directives/tooltip.ts` | 249 | 1 | yes |
| `locales/en.ts` | 3370 | 8 | — |
| `locales/es.ts` | 3305 | 1 | — |
| `locales/fr.ts` | 3315 | 1 | — |
| `locales/index.ts` | 102 | 16 | — |
| `locales/pt-BR.ts` | 3305 | 1 | — |
| `locales/zh-CN.ts` | 3314 | 1 | — |
| `utils/backend-core.ts` | 327 | 8 | — |
| `utils/backend.ts` | 5334 | 177 | — |
| `utils/commandRegistry.ts` | 873 | 0 | yes |
| `utils/commandRegistryParse.ts` | 261 | 0 | — |
| `utils/concurrentMap.ts` | 63 | 2 | yes |
| `utils/contextMenu.ts` | 13 | 2 | — |
| `utils/editableTarget.ts` | 30 | 6 | yes |
| `utils/escapeHtml.ts` | 12 | 7 | — |
| `utils/escapeRegExp.ts` | 4 | 3 | yes |
| `utils/focusTrap.ts` | 77 | 1 | yes |
| `utils/idleSchedule.ts` | 14 | 2 | yes |
| `utils/imageProxy.ts` | 62 | 4 | yes |
| `utils/markdown.ts` | 1064 | 1 | yes |
| `utils/networkGuard.ts` | 57 | 6 | — |
| `utils/patchArgs.ts` | 38 | 6 | yes |
| `utils/platform.ts` | 17 | 7 | — |
| `utils/relativeTime.ts` | 31 | 5 | yes |
| `utils/urlSafety.ts` | 31 | 2 | yes |

### Commands

| Command | Module | dev:web | Frontend callers |
| --- | --- | --- | --- |
| `open_url` | `commands/ops.rs` | desktop only | 1 |

## Cross-domain imports

_Per domain, how many of its files import at least one file of another domain, by domain imported from. The input for a future lint rule._

| Domain | Imports from |
| --- | --- |
| repository | history 2, merge 5, forges 5, ai 11, worktrees 1, settings 14, shell 2, shared 55 |
| history | repository 4, diff 5, forges 3, ai 12, settings 7, shell 1, shared 27 |
| diff | repository 3, history 2, forges 1, ai 2, settings 1, shell 1, shared 30 |
| merge | repository 2, diff 1, forges 2, ai 6, settings 2, shell 1, shared 21 |
| forges | repository 1, diff 4, merge 2, ai 9, settings 4, shell 2, shared 54 |
| ai | diff 1, terminal 1, settings 4, shell 1, shared 16 |
| worktrees | merge 2, settings 2, shared 14 |
| terminal | ai 1, settings 1, shared 3 |
| settings | repository 2, diff 2, merge 2, forges 1, ai 2, shell 1, shared 4 |
| shell | repository 3, history 2, diff 1, merge 2, forges 2, ai 4, worktrees 1, terminal 1, settings 2, shared 15 |
| shared | forges 2, ai 1, terminal 1, settings 3, shell 1 |

## Unregistered `#[tauri::command]` functions

_Declared with `#[tauri::command]` but not in `generate_handler!`._

- `gl_approve_mr_inner`
- `gl_checkout_mr_inner`
- `gl_merge_mr_inner`
- `gl_mr_notes_inner`

## `shared` files that break the rule

_A file belongs in `shared` only when at least two domains other than `shell` import it. This list is a report, not a failure. Files loaded through one loader or read only by tests (the locale dictionaries, the command registry) are expected here; each carries its reason as a comment in `map/domains.mjs`._

- `components/ModalCloseButton.vue`
- `directives/tooltip.ts`
- `locales/es.ts`
- `locales/fr.ts`
- `locales/pt-BR.ts`
- `locales/zh-CN.ts`
- `utils/commandRegistry.ts`
- `utils/commandRegistryParse.ts`
- `utils/focusTrap.ts`
- `utils/imageProxy.ts`
- `utils/markdown.ts`
- `utils/urlSafety.ts`

