/**
 * The app map's hand-written part: which domain each frontend source file and
 * each Tauri command belongs to, how each domain is tested, and the proposed v4
 * fate of every component.
 *
 * Data only — no logic, no imports. `src/__tests__/appMap.test.ts` fails when a
 * file or command under `apps/desktop` is not filed here, is filed twice, or is
 * named here and no longer exists. Design:
 * docs/superpowers/specs/2026-12-01-v4-app-map-second-pass-design.md.
 *
 * - `files`: paths relative to `apps/desktop/src`, exact, or with `*` (any run
 *   of characters except `/`) for a real family of files only. Test files
 *   follow the file they test and are not listed.
 * - `rustModules`: every command of the module. A module whose commands span
 *   domains (`commands/ops.rs`, `read.rs`, `files.rs`, `workspace.rs`) is not
 *   listed there; each of its commands is listed under `commands`.
 * - `shell` frames the app and is replaced by the new workspace shell. `shared`
 *   has no domain of its own and is used by at least two other domains; a file
 *   used by one domain belongs to that domain. A feature that fits no domain is
 *   a decision to raise, not an addition to `shared`.
 * - An AI generator belongs to the feature it serves (commit message →
 *   repository, PR description → forges); `ai` holds the providers, the
 *   templates and the review engine.
 */

export const DOMAINS = {
  // ─── Repository & status ────────────────────────────────────────────────
  repository: {
    title: "Repository & status",
    files: [
      // The seasonal card lives on the Dashboard and nowhere else.
      "components/AdventCard.vue",
      "components/BranchDirtySwitchModal.vue",
      "components/BranchNameField.vue",
      "components/CloneModal.vue",
      // The log of every git command GitWand ran: repository-wide transparency,
      // not part of the frame.
      "components/CommandLogPanel.vue",
      // The repository overview (log, contributors, README, PRs).
      "components/DashboardView.vue",
      "components/MonorepoPanel.vue",
      "components/RepoSidebar.vue",
      // Stacked branches are branch relationships; the restack preview reuses
      // the merge preview panel but the flow is the stack's.
      "components/RestackDialog.vue",
      "components/ScopePicker.vue",
      "components/SecretsFindingsModal.vue",
      "components/Stack*.vue",
      "components/StashManager.vue",
      "components/SubmodulePanel.vue",
      // Time Machine (snapshots, reflog undo): the restore points.
      "components/TimeMachinePanel.vue",
      "components/TrackedIgnoredNotice.vue",
      "components/UndoToast.vue",
      // Branch pickers and sync live in the header folder but are repository
      // features, not frame.
      "components/header/BranchDeleteModal.vue",
      "components/header/BranchMenu.vue",
      "components/header/BranchRenameModal.vue",
      "components/header/BranchRowActions.vue",
      "components/header/BranchSelector.vue",
      "components/header/SyncSplitButton.vue",
      "composables/useAbsorb.ts",
      "composables/useAdventCard.ts",
      // Named system prompts for the commit message generator, picked in the
      // commit panel.
      "composables/useAiPromptPresets.ts",
      "composables/useArchivedBranches.ts",
      "composables/useAutoFastForward.ts",
      "composables/useBranchName.ts",
      "composables/useBranchUpdatePrompt.ts",
      "composables/useCommandLog.ts",
      "composables/useCommitMessage.ts",
      "composables/useCommitTemplates.ts",
      "composables/useFileTree.ts",
      "composables/useForcePush.ts",
      "composables/useGitRepo.ts",
      // Identity profiles are edited in Settings but applied to every commit.
      "composables/useIdentity.ts",
      "composables/usePinnedBranches.ts",
      // The registry of opened repositories, as the interface sees it.
      "composables/useBlockedRecheck.ts",
      "composables/useRepoAdmission.ts",
      // Its list in Settings, and what is asked before a folder leaves it.
      "components/OpenedReposList.vue",
      "components/OpenedReposSection.vue",
      "composables/useOpenedRepos.ts",
      "utils/unsavedWork.ts",
      // What quitting would lose, told to Rust in advance.
      "composables/useQuitReport.ts",
      // What keeps a repository open when no more tab fits.
      "utils/enabledBots.ts",
      // The classic tab: loads a repository once its folder may be used.
      "composables/useRepoGate.ts",
      "composables/useRepoScreen.ts",
      "composables/useProjectSessions.ts",
      // The folder picker of dev:web, which has no native window.
      "composables/useBrowserFolderPicker.ts",
      "composables/useRepoPoller.ts",
      "composables/useRepoWatcher.ts",
      "composables/useRestackHost.ts",
      "composables/useSecretsScanner.ts",
      "composables/useSnapshotLabels.ts",
      "composables/useSnapshots.ts",
      "composables/useStack*.ts",
      "composables/useStashMessage.ts",
      "composables/useSubmoduleTabs.ts",
      "composables/useSyncAction.ts",
      "composables/useTimeMachine.ts",
      "composables/useTrackedIgnored.ts",
      "composables/useUndoStack.ts",
      "composables/useUndoToast.ts",
      "composables/useWatcherRefreshQueue.ts",
      // Monorepo scope of the sidebar; the File Explorer reads it too.
      "composables/useWorkspaceScope.ts",
      "utils/branchSort.ts",
      "utils/branchSwitchDecision.ts",
      "utils/cloneName.ts",
      "utils/commitSignature.ts",
      // Detects a merge or rebase in progress for the status view.
      "utils/conflictOperation.ts",
      "utils/devReadmit.ts",
      "utils/discardPlan.ts",
      "utils/fetchRefresh.ts",
      "utils/pullDirtyDecision.ts",
      "utils/listedRemote.ts",
      "utils/refspec.ts",
      "utils/repoBlock.ts",
      "utils/repoRefusal.ts",
      "utils/repoStats.ts",
      "utils/restackRefusal.ts",
      "utils/sessionOnly.ts",
      "utils/keptNotice.ts",
      "utils/gitPath.ts",
      "utils/stackOnError.ts",
    ],
    rustModules: [
      // The registry of opened repositories and its native dialogs.
      "commands/repo_registry.rs",
      "commands/identity.rs",
      "commands/secrets.rs",
      // Time Machine, including the v4 restore points (snapshot_capture_turn,
      // snapshot_compare, snapshot_compare_many): filed as a whole module.
      "commands/snapshots.rs",
      "commands/stack.rs",
      "commands/tracked_ignored.rs",
      "commands/watcher.rs",
    ],
    commands: [
      // commands/ops.rs
      "detect_monorepo",
      "get_command_log",
      "git_add_to_gitignore",
      "git_amend_commit",
      "git_author_line_stats",
      // No frontend caller today; branch and tag completion.
      "git_autocomplete",
      "git_branch_top_authors",
      "git_branches",
      "git_clone",
      "git_commit",
      "git_commit_fixup",
      "git_committer_ident",
      "git_commit_submodule_changes",
      "git_create_branch",
      "git_delete_branch",
      "git_delete_remote_branch",
      "git_discard",
      // The generic escape hatch: called from every domain, filed with the
      // repository view that owns the git process.
      "git_exec",
      "git_fast_forward_to_upstream",
      "git_fetch",
      "git_get_user",
      "git_pull",
      "git_push",
      "git_push_branch",
      "git_remote_info",
      // Which project a folder belongs to, whatever the worktree or the spelling.
      "repo_identity_key",
      "git_remote_is_address",
      "git_rename_branch",
      "git_shortlog",
      "git_stage",
      "git_stage_patch",
      "git_stash",
      "git_stash_apply",
      "git_stash_clear",
      "git_stash_drop",
      "git_stash_list",
      "git_stash_pop",
      "git_stash_show",
      "git_check_embedded_repo",
      "git_submodule_add",
      "git_submodule_branches",
      "git_submodule_check_updates",
      "git_submodule_init",
      "git_submodule_list",
      "git_submodule_update",
      "git_submodule_update_one",
      "git_switch_branch",
      "git_unstage",
      "git_unstage_patch",
      // commands/read.rs
      "git_branch_merged",
      "git_config_identity",
      "git_refs_fingerprint",
      "git_repo_state",
      "git_rev_count",
      "git_status",
      "read_commit_template",
      // commands/workspace.rs — the scope
      "path_exists",
      "workspace_read",
    ],
    tests: {
      unit: "useGitRepo-*, useRepoPoller, useRepoWatcher, useStacks*, useTimeMachine*, useSnapshots, useSyncAction, useForcePush, StashManager-date, the Stack* components; real-repo suites discardPlan.git, pullAutostash.git, upstreamRewrite.git.",
      parity: "git-status, git-branches, git-fast-forward, git-pull-autostash, git-push-force, git-remote-info, git-stash-list, git-commit-submodule-changes, git-submodule-branches, git-tracked-ignored, read-commit-template, repo-registry, scan-secrets, snapshot-list, snapshot-restore, stack.",
      devWeb: "Status, staging, commit, branches, stash, submodules, stacks, Time Machine and the secrets scan run against a real repository through dev-server routes.",
      devWebCannot: "A browser has no native dialog: the page is the trust root, so repo-open, repo-pick-parent and repo-admit-listed take the folder the page names without a question (the refusal of a folder nobody opened is the same); watch_repo_* are served by the dev-server's own watcher, so the Rust watcher (the #287 Linux reload loop) is not exercised; get_command_log (desktop only) and git_autocomplete have no route; fetch and push to a real remote with credentials are outside the parity suite.",
      packagedOnly: "The registry's native windows: the folder picker, the questions about a home-level repository, the folders of an earlier version and a workspace file's repositories, their parent window on Windows, and opened-repos.json; the watcher on Linux (#287 reload loop) and Windows; Credential Manager on push (#314); the Windows hook commands through cmd /D /C.",
    },
  },

  // ─── History & Git Tree ─────────────────────────────────────────────────
  history: {
    title: "History & Git Tree",
    files: [
      "components/BisectBanner.vue",
      "components/CherryPickPanel.vue",
      "components/CommitGraph.vue",
      "components/CommitLog.vue",
      "components/EditCommitOverlay.vue",
      "components/FileHistoryViewer.vue",
      "components/RebaseEditor.vue",
      // Release notes are written from the commits between two tags.
      "components/ReleaseNotesModal.vue",
      "components/SplitCommitModal.vue",
      // Tags are refs on commits: created from the Git Tree's context menu.
      "components/TagsPanel.vue",
      "composables/bisectError.ts",
      "composables/releaseNotesState.ts",
      "composables/useBisectStart.ts",
      "composables/useBisectStatus.ts",
      "composables/useBlameContext.ts",
      // `#<n>` in the Git Tree's branch filter resolves a PR to its branch.
      "composables/useBranchPrSearch.ts",
      "composables/useCommitActions.ts",
      "composables/useCommitSearch.ts",
      // The Git Tree's multi-selection, read by the combined diff.
      "composables/useCommitSelection.ts",
      "composables/useFileCompare.ts",
      "composables/useFileHistoryCombine.ts",
      "composables/useFileHistoryLists.ts",
      "composables/useInteractiveRebase.ts",
      "composables/useReleaseNotes.ts",
      "composables/useSplitCommit.ts",
      "composables/useSquashSuggestion.ts",
      "composables/useStickyWidth.ts",
      "composables/useTagSuggestion.ts",
      "utils/bisectEndpoints.ts",
      // Only the file history's combined diff uses it.
      "utils/combinedPaths.ts",
      "utils/dagLayout.ts",
      "utils/fileHistoryNames.ts",
      "utils/graphLayoutPin.ts",
    ],
    rustModules: ["commands/bisect.rs"],
    commands: [
      // commands/ops.rs
      "git_checkout_commit",
      "git_cherry_pick",
      "git_create_tag",
      "git_delete_remote_tag",
      "git_delete_tag",
      "git_interactive_rebase",
      "git_list_tags",
      // The Git Tree's fork point.
      "git_merge_base",
      "git_push_tags",
      "git_rebase_autosquash",
      "git_rebase_onto",
      "git_reset_to_commit",
      "git_revert_commit",
      "git_split_commit",
      "git_unpushed_tags",
      // commands/read.rs
      "git_blame",
      // A file's diff between two of its commits: only the file history
      // viewer calls it, so it follows that viewer rather than the diff domain.
      "git_file_diff",
      "git_file_log",
      "git_file_log_pickaxe",
      "git_file_log_range",
      "git_log",
      "git_show",
    ],
    tests: {
      unit: "CommitGraph.* (multi-select, bisect and stack menus, remote dedup), dagLayout, graphLayoutPin, useCommitSelection, useBisectStart, BisectBanner, useFileCompare, useFileHistoryLists, useFileHistoryCombine, useInteractiveRebase-pending-split; real-repo rebaseContinue.git.",
      parity: "git-log, git-show, git-blame, git-file-diff, git-bisect-status, git-rebase-onto, git-cherry-pick-wip.",
      devWeb: "The Git Tree, file history, blame, interactive rebase, split commit, tags and a guided bisect (bisect.devserver.test.ts) on a real repository.",
      devWebCannot: "AI release notes, squash suggestions and blame context go through the dev-server's spawnSync provider call, which blocks its thread: responsiveness during a call is not representative.",
      packagedOnly: "none",
    },
  },

  // ─── Diff ───────────────────────────────────────────────────────────────
  diff: {
    title: "Diff",
    files: [
      // The File Explorer is filed here with the diff viewer and the editor:
      // together they become the Files mode of v4.0.
      "components/CodeEditor.vue",
      "components/CombinedDiff*.vue",
      "components/CommitDiffViewer.vue",
      "components/DiffViewer.vue",
      "components/FileEditorArea.vue",
      "components/FileExplorerPanel.vue",
      "components/FileTreePane.vue",
      "components/FolderDiffTree.vue",
      "components/ImageDiffViewer.vue",
      "composables/explorerTabView.ts",
      "composables/fileTreeKeymap.ts",
      "composables/useBlameGutter.ts",
      "composables/useCodeMirror.ts",
      "composables/useCombinedDiff.ts",
      "composables/useCombinedSummary.ts",
      "composables/useDiffEdit.ts",
      "composables/useFileExplorer.ts",
      "composables/useFilePreview.ts",
      "composables/useLazyRepoTree.ts",
      // Row ranges in a diff, used by the commit diff, the file history and the
      // PR diff alike.
      "composables/useLineRange.ts",
      "composables/useTreeScopeRoot.ts",
      "utils/codemirrorLibs.ts",
      "utils/combinedAttribution.ts",
      "utils/combinedCache.ts",
      "utils/combinedError.ts",
      // The Escape ladder's combined-diff rung, read by App.vue.
      "utils/combinedEsc.ts",
      "utils/escapeStack.ts",
      "utils/combinedLoader.ts",
      "utils/commitColors.ts",
      "utils/diffLineKey.ts",
      "utils/diffMode.ts",
      "utils/diffRange.ts",
      "utils/highlight.ts",
      "utils/imagePath.ts",
      "utils/latestOnly.ts",
      // Partial staging builds its patch here; the diff viewer is where lines
      // are picked.
      "utils/patchBuilder.ts",
      "utils/revealLabel.ts",
      "utils/revision.ts",
      "utils/unifiedDiff.ts",
      "utils/wordDiff.ts",
    ],
    rustModules: ["commands/combined.rs"],
    commands: [
      // commands/ops.rs
      // Opening a file outside GitWand: called from the diff viewer (and App)
      // and the File Explorer, the two halves of the Files mode.
      "open_in_editor",
      "reveal_in_file_manager",
      // commands/read.rs
      "git_diff",
      // commands/files.rs
      "folder_diff",
      "list_repo_dir",
      "read_file",
      "read_file_at_revision",
      "write_file",
    ],
    tests: {
      unit: "DiffViewer-*, CommitDiffViewer.*, CombinedDiffBody*, FileExplorerPanel, FileTreePane, useLazyRepoTree, useFilePreview, useDiffEdit, useCodeMirror, useCombinedDiff, combined* utils, unifiedDiff, diffRange.",
      parity: "git-diff, git-combined-diff, git-file-lineage, diff-edit-roundtrip, read-file, list-repo-dir, write-failure, write-file-symlink.",
      devWeb: "Working-tree and commit diffs, combined diffs, the File Explorer tree, editing and saving a file.",
      devWebCannot: "The dev-server keeps CRLF in diff line content where Rust strips it, and combined @@@ header numbers differ (ROADMAP, 'One diff parser'); open_in_editor has no route (desktop only).",
      packagedOnly: "Reveal in Finder/Explorer and open in the external editor; read_file/write_file path checks against the real filesystem permissions.",
    },
  },

  // ─── Merge & resolution ─────────────────────────────────────────────────
  merge: {
    title: "Merge & resolution",
    files: [
      "components/ConflictAlert.vue",
      "components/FileList.vue",
      // The LLM trace of a resolution, shown inside the merge editor.
      "components/LlmTracePanel.vue",
      "components/MergeApplyReport.vue",
      "components/MergeEditor.vue",
      "components/MergePreviewPanel.vue",
      "components/MergeSuccessModal.vue",
      // A merge, rebase or cherry-pick in progress: continue / abort.
      "components/RebaseProgressBanner.vue",
      "components/ResolutionPreviewPanel.vue",
      "components/ResolveAutoSummaryModal.vue",
      // The support invitation: offered after a completed merge, its numbers
      // are the engine's resolutions (useTierStats).
      "components/SupportPromptModal.vue",
      "components/TokenMergePanel.vue",
      "composables/useAcceptedReports.ts",
      // The AI queue of the merge editor's hunks.
      "composables/useAiHunkQueue.ts",
      "composables/useApplyFromPreview.ts",
      "composables/rebaseAutoResolve.ts",
      "composables/useConflictEditorSelection.ts",
      "composables/useConflictHistory.ts",
      "composables/useConflictSave.ts",
      // Custom automations fire on a conflicted file; edited in Settings.
      "composables/useCustomAutomations.ts",
      "composables/useGitWand.ts",
      "composables/useHunkExplanation.ts",
      "composables/useMergePreview.ts",
      "composables/useMergeRisk.ts",
      "composables/useMergeUnsaved.ts",
      "composables/useResolutionMemory.ts",
      "composables/useResolutionSelection.ts",
      "composables/useSupportPrompt.ts",
      "composables/useTierStats.ts",
      // Translated conflict explanations, loaded by utils/hunkExplanation.ts.
      "locales/explain/*.ts",
      "utils/coreEngine.ts",
      "utils/previewFiles.ts",
      "utils/diffHighlight.ts",
      "utils/hunkExplanation.ts",
      "utils/llmFallbackRc.ts",
      // Whether a conflicted file is settled by a decision.
      "utils/conflictSettled.ts",
      "utils/operationKinds.ts",
      // Stages only the resolutions that reached the disk.
      "utils/stageSaved.ts",
      // The "report bad resolution" issue body: its content is the resolution.
      "utils/resolutionReport.ts",
      "workers/coreEngine.worker.ts",
    ],
    commands: [
      // commands/ops.rs
      "get_conflicted_files",
      "get_tree_conflicts",
      "git_conflict_check",
      "git_merge",
      "git_operation_action",
      "leftover_conflict_markers",
      "reconstruct_conflict",
      "resolve_tree_conflict",
      // Runs a custom automation's shell step.
      "shell_exec",
      // commands/read.rs
      "preview_cherry_pick",
      "preview_merge",
      "preview_rebase",
      "preview_restack",
    ],
    tests: {
      unit: "MergeEditor-*, MergePreviewPanel-*, useGitWand-* (bulk, races, reset, base recovery), useMergePreview-*, useApplyFromPreview, useAiHunkQueue, useConflictHistory, coreEngine, llm-fallback-integration, mergeEditor-cwd-wiring; real-repo mergeAbort.git and operationAction.git. The engine itself is tested in packages/core.",
      parity: "preview-merge, preview-rebase, preview-cherry-pick, apply-from-preview, auto-merge-refusal, git-operation-action, get-conflicted-files, leftover-conflict-markers.",
      devWeb: "Conflicts on a real repository, merge preview and apply, the merge editor, resolution with the engine in its Web Worker.",
      devWebCannot: "AI hunk resolution and explanations: the dev-server spawns the provider with spawnSync, so a batch runs serialized and blocks every other request (measured 10.1 s); git_conflict_check and shell_exec (a custom automation's shell step) have no route.",
      packagedOnly: "The AI hunk queue's responsiveness while a real batch runs (Real-machine checklist, issue #196).",
    },
  },

  // ─── Forges & PRs ───────────────────────────────────────────────────────
  forges: {
    title: "Forges & PRs",
    files: [
      "components/CreateIssueModal.vue",
      "components/ForkModal.vue",
      "components/IssueDetailView.vue",
      // The `#` issue list under a commit field (#301): forge data.
      "components/IssueSuggestList.vue",
      "components/LaunchpadView.vue",
      "components/Pr*.vue",
      "components/PullRequestPanel.vue",
      // The forge accounts tab of Settings, with its sign-in flows.
      "components/SettingsAccountsTab.vue",
      "composables/createdIssueToast.ts",
      "composables/forge/*.ts",
      "composables/issueLister.ts",
      "composables/useAccounts.ts",
      "composables/useAzureAuth.ts",
      "composables/useCreateIssue.ts",
      "composables/useCredentials.ts",
      "composables/useDeviceFlowAuth.ts",
      "composables/useGithubAuth.ts",
      "composables/useIssuePanel.ts",
      "composables/useIssueSuggest.ts",
      "composables/useLaunchpad*.ts",
      // The background PR-activity poll and its notifications, shared by App.vue and the workspace.
      "composables/usePrActivityNotifications.ts",
      "composables/usePrAttachments.ts",
      // Provided by PrDetailView in the workspace pane so its comment threads hide Apply suggestion; lazy chunk only.
      "composables/usePrPane.ts",
      "composables/usePrCache.ts",
      "composables/usePrDescription.ts",
      "composables/usePrHunkCritique.ts",
      "composables/usePrPanel.ts",
      "composables/usePrReviewKeymap.ts",
      "composables/usePrReviewNav.ts",
      "composables/useRepoActionCards.ts",
      // Each folder's origin remote, read for the issue features (#301).
      "composables/useRepoRemote.ts",
      "composables/useReviewIntelligence.ts",
      "utils/backend-bitbucket.ts",
      "utils/backend-gitea.ts",
      "utils/backend-gitlab.ts",
      "utils/backend-my-prs.ts",
      "utils/backend-pr.ts",
      "utils/ciChecks.ts",
      "utils/forgeNames.ts",
      "utils/forgeUrls.ts",
      "utils/githubAttachments.ts",
      "utils/issuePrefill.ts",
      "utils/issueRefs.ts",
      "utils/issueTemplates.ts",
      "utils/prBodyMedia.ts",
      "utils/prCommentThreads.ts",
      "utils/reportGuard.ts",
    ],
    rustModules: [
      "commands/azure.rs",
      "commands/bitbucket.rs",
      "commands/credentials.rs",
      "commands/gh.rs",
      "commands/gh_issues.rs",
      "commands/gitea.rs",
      "commands/github_api.rs",
      "commands/gitlab.rs",
    ],
    commands: [
      // commands/ops.rs
      "gh_current_user",
      "gh_fork",
      "pr_files",
      // commands/workspace.rs — the Launchpad's cross-repository reads
      "workspace_prs_all",
      "workspace_wip_all",
    ],
    tests: {
      unit: "usePrPanel-* (about 20 files), usePrCache-*, useLaunchpad*, LaunchpadView, the forge providers (AzureProvider, GitLabProvider, GiteaProvider, CursorProvider), backend-pr*, backend-gitlab*, backend-gitea, useCreateIssue-*, CreateIssueModal-*, ciChecks, mapCICheck.",
      parity: "gitea-remote-info, gh-my-prs and gh-task-prs (answers and gh calls against a fake gh); the other forge commands are compared through the *.devserver.test.ts files instead: ghBranchPr, ghMyPrs, issues, devPrRepo.",
      devWeb: "GitHub through gh: PR list, detail, review, merge, issues and issue creation; Gitea read paths.",
      devWebCannot: "GitLab, Azure DevOps and Bitbucket were never exercised for real (no glab pipeline, no Azure build); most forge commands have no route (none of Azure's, one of Bitbucket's); keychain credentials (credentials.rs) are desktop only.",
      packagedOnly: "Issue creation (#301) and private-repository attachments (#302) in the packaged app; gh targeting and GitHub Enterprise (#300); the live CI tab on a real GitLab pipeline and an Azure build (#295, #296).",
    },
  },

  // ─── AI ─────────────────────────────────────────────────────────────────
  ai: {
    title: "AI",
    files: [
      "components/AiContextButton.vue",
      // The AI affordance icon, shown wherever an AI action is offered.
      "components/AiSparkle.vue",
      "components/AiTemplateMenu.vue",
      // Commit Review: the AI review of the staged diff, a gate at commit.
      "components/CommitReviewDecisionModal.vue",
      "components/CommitReviewModal.vue",
      // Installs GitWand's MCP server into agent clients.
      "components/SettingsMcpTab.vue",
      "composables/aiTemplateDefaults.ts",
      "composables/commitReviewKeymap.ts",
      "composables/commitReviewState.ts",
      "composables/prAiLocale.ts",
      // The review engine (pre-review, findings, annotations, summary) serves
      // Commit Review and the PR review alike.
      "composables/prAnnotations.ts",
      "composables/useAIProvider.ts",
      "composables/useAiApiKey.ts",
      "composables/useAiExtraContext.ts",
      "composables/useAiTemplates.ts",
      "composables/useAllowedAiEndpoints.ts",
      "composables/useCommitPipeline.ts",
      "composables/useCommitReview.ts",
      "composables/useCommitReviewNav.ts",
      "composables/useMcpRegistry.ts",
      "composables/usePrFindingFilter.ts",
      "composables/usePrPreReview.ts",
      "composables/usePrReviewQueue.ts",
      "composables/usePrSummary.ts",
      "utils/backend-ai.ts",
      "utils/reviewFindingsSort.ts",
      "utils/reviewFixPrompt.ts",
    ],
    rustModules: ["commands/ai.rs", "commands/ai_http.rs", "commands/mcp_catalog.rs"],
    tests: {
      unit: "useAIProvider-* (prompt, opencode, OpenAI-compatible without key), useAiTemplates, useAiApiKey, useAllowedAiEndpoints, useCommitReview, CommitReviewModal, usePrPreReview, usePrReviewQueue, usePrSummary, prAnnotations; Rust commands::ai::tests pins spawn_blocking.",
      parity: "ai-http-request, dev-ai-endpoint-gate.",
      devWeb: "Every CLI provider and HTTP endpoint can be called for real; templates, endpoint approval and Commit Review findings render.",
      devWebCannot: "The dev-server runs CLI providers with spawnSync on its one thread: concurrency, cancellation and the app's responsiveness during a call are the opposite of Rust's; the MCP catalog commands have no route.",
      packagedOnly: "The OS keychain for the API key; the window keeps painting during a real AI batch (Real-machine checklist).",
    },
  },

  // ─── Worktrees & agents ─────────────────────────────────────────────────
  worktrees: {
    title: "Worktrees & agents",
    files: [
      "components/AgentSessionsPanel.vue",
      // An AI task is a scratch worktree with an agent in it.
      "components/AiTaskCloseModal.vue",
      "components/AiTaskNameModal.vue",
      // Merge-back of a worktree's work (v3.13); its fate is the merge surface.
      "components/MergeBackDialog.vue",
      "components/WorktreeHookTrustModal.vue",
      "components/WorktreeManager.vue",
      "components/WorktreeRemoveDialog.vue",
      "composables/useAiTasks.ts",
      "composables/useScratchWorktree.ts",
      "composables/useWorktree*.ts",
      // Agent status (v4): Claude hooks wrappers and the hook event stream.
      "utils/backend-agent.ts",
      "utils/backend-runs.ts",
      "utils/backend-actions.ts",
      "utils/backend-integration.ts",
      "utils/backend-merge-prediction.ts",
      "utils/backend-task-changes.ts",
      "utils/backend-tasks.ts",
      "utils/worktreeBase.ts",
      // The base line of a creation form, shared by the worktree manager and the
      // workspace's new-task dialog.
      "utils/worktreeBaseLine.ts",
      // The sentence about a .gitwandrc the backend does not use.
      "utils/refusedConfig.ts",
      // The question about a folder the repository's settings chose (lazy).
      "utils/worktreeDirConsent.ts",
      "utils/worktreeParser.ts",
    ],
    rustModules: [
      "commands/agent_permissions.rs",
      "commands/agent_runs.rs",
      "commands/agent_tray.rs",
      "commands/claude_hooks.rs",
      "commands/merge_prediction.rs",
      "commands/run_actions.rs",
      "commands/scratch.rs",
      "commands/identity_commits.rs",
      "commands/task_changes.rs",
      "commands/worktree.rs",
      "commands/worktree_processes.rs",
      "commands/worktree_tasks.rs",
      "commands/guardrails.rs",
      "commands/worktree_trust.rs",
    ],
    commands: [
      // commands/ops.rs
      "agent_session_launch",
      "agent_session_list",
      "git_worktree_add",
      "git_worktree_list",
      "git_worktree_prune",
      "git_worktree_remove",
      "git_worktree_repair",
      "git_worktree_status_all",
    ],
    tests: {
      unit: "useWorktreeCreation, useWorktreeRemoval, useWorktreeMergeBack, useWorktreeHookTrust, worktreeBase, worktreeParser, useScratchWorktree, useAiTasks, worktreeCreation-wiring, worktreeHookTrust-wiring; background runs: backendRuns, and the Rust agent_runs, run_push_block, opencode_run, opencode_http and per-turn terminal tests (cargo test --lib agent_runs, run_push_block, opencode, terminal).",
      parity: "worktree-guard, worktree-prune, worktree-merge-back-check, worktree-resolve-base, run-actions (the listing of .gitwand/actions and, as run-bots-list, of .gitwand/bots), run-push-block (the push block's entries and a real push refused), runs (claude, codex, vibe and opencode arguments and environment, user message line, auth kind, the Codex step watcher, the run routes against a fake claude, a fake codex, a fake vibe and a fake opencode server); the service is also checked by worktreeService, worktreeHooksTrust and worktreeProcesses .devserver.test.ts.",
      devWeb: "Creation, hook trust, merge-back, removal with teardown and restore as worktree on real repositories (QA 2026-11-07).",
      devWebCannot: "scratch_worktree_discard and scratch_worktree_merge_back have no route; process teardown is the dev-server's, not the Job Object / process-group code of Rust.",
      packagedOnly: "Windows: hook commands through cmd /D /C, %VAR% expansion, Job Object teardown (Real-machine checklist).",
    },
  },

  // ─── Terminal ───────────────────────────────────────────────────────────
  terminal: {
    title: "Terminal",
    files: [
      "components/AgentIcon.vue",
      "components/TerminalPanel.vue",
      // One scope's terminals (tab strip, emulator, search), mounted by the
      // classic panel and by the workspace's Session mode.
      "components/terminal/TerminalSurface.vue",
      // Split terminals: a pane's tabs, the bars between panes, a tab's menu, where the panes are.
      "components/terminal/TerminalTabStrip.vue",
      "components/terminal/TerminalPaneSeparators.vue",
      "components/terminal/TerminalTabMenu.vue",
      "composables/terminalLayout.ts",
      "composables/useTerminalLayout.ts",
      "composables/useTabDrag.ts",
      // Keyboard-reached focus (:focus-visible), read by TerminalSurface so a mode bar button focused by keyboard keeps the focus.
      "utils/focusVisible.ts",
      // Output kept for a tab with no surface mounted, replayed on attach.
      "composables/terminalOutput.ts",
      // Lazy: puts the tabs back on the backend's sessions after a window reload.
      "composables/terminalRestore.ts",
      "composables/useAgentStatus.ts",
      "composables/useTerminalSessions.ts",
      "utils/agentPermissions.ts",
      "utils/agentStatus.ts",
      "utils/paths.ts",
      "utils/terminalEvents.ts",
      // The tab record kept in sessionStorage across a reload.
      "utils/terminalTabRecord.ts",
      "utils/vt/*.ts",
    ],
    rustModules: ["commands/terminal.rs"],
    tests: {
      unit: "DomTerminal, emulator, keys (utils/vt), useTerminalSessions, useTerminalSessions.exit (onTabExit), terminalOutput, terminalRestore, terminalTabRecord, terminalEvents, terminalShortcuts, TerminalPanel, AgentIcon, paths; terminalSessions.devserver (the dev-server's replay buffer and mode tracker).",
      parity: "terminal-reattach (replay buffer, its trim and its private-mode prefix, ended-list pruning, a detach / list / attach round trip, Rust vs dev-server); dev-terminal-sessions (the dev-server's list / attach / ended-session routes over real PTYs).",
      devWeb: "A real PTY session through the dev-server's terminal routes: rendering, input, resize, a page reload that re-attaches (the SSE stream closing detaches).",
      devWebCannot: "The Rust PTY and its exit events; the detach on a page load of the main webview and the View › Reload Window menu item (native); agents other than claude, codex, vibe and opencode; long sessions.",
      packagedOnly: "ConPTY exit events on Windows (Real-machine checklist); an all-day session in the packaged app.",
    },
  },

  // ─── Settings ───────────────────────────────────────────────────────────
  settings: {
    title: "Settings",
    files: [
      // Settings tab for the scheduled tasks and the custom automations.
      "components/AutomationsPanel.vue",
      // Settings tab for the repository's git hooks.
      "components/HooksPanel.vue",
      "components/SettingsPanel.vue",
      // Runs the scheduled tasks configured in Settings > Automations.
      "composables/useScheduler.ts",
      // The settings declaration read by every domain; it has a domain.
      "composables/useSettings.ts",
      "utils/gitwandHook.ts",
      "utils/secretsHook.ts",
    ],
    rustModules: ["commands/render_fallback.rs", "commands/telemetry.rs"],
    commands: [
      // commands/ops.rs
      "git_hook_create",
      "git_hook_delete",
      "git_hook_list",
      "git_hook_read_pre_commit",
      "git_hook_toggle",
      "read_gitwandrc",
      // The git binary path setting.
      "set_git_config",
      // commands/files.rs
      "write_gitwandrc",
    ],
    tests: {
      unit: "useSettings-* (AI history, commit review, review AI, WIP tab, browse removed), gitwandHook, secretsHook, llmFallbackRc.",
      parity: "read-gitwandrc-cors.",
      devWeb: "The panel and its tabs, .gitwandrc read and write, hooks listing and toggling.",
      devWebCannot: "set_git_config has no route; telemetry and the software-rendering switch answer an in-memory toggle (dev:web sends nothing and has no webview to switch).",
      packagedOnly: "The software-rendering fallback on Linux (#257, only the #135 and #139 reporters can confirm); telemetry against the real endpoint.",
    },
  },

  // ─── Shell (replaced by the workspace shell) ────────────────────────────
  shell: {
    title: "Shell",
    files: [
      "App.vue",
      // What every root needs before it is mounted, classic or workspace.
      "bootstrap.ts",
      "components/AppDock.vue",
      "components/AppHeader.vue",
      // The welcome screen with no repository open.
      "components/EmptyState.vue",
      // Opening a repository folder.
      "components/RepoNotOpened.vue",
      "components/RepoBlockAction.vue",
      "components/FolderPicker.vue",
      "components/GitWandIllustration.vue",
      "components/HelpView.vue",
      "components/RepoTabBar.vue",
      "components/UpdateModal.vue",
      "components/header/HeaderLogo.vue",
      "components/header/RepoTabStrip.vue",
      "components/header/SearchPalette.vue",
      "components/header/SearchTrigger.vue",
      // Tool icons shared by the palette and the workspace.
      "components/icons/ToolIcon.vue",
      "components/icons/toolIcons.ts",
      // Bridges between the native menu and the popovers it opens.
      "composables/branchPickerBridge.ts",
      "composables/useAppMenu.ts",
      // The in-app updater (check + install), shared by App.vue and the workspace.
      "composables/useUpdateCheck.ts",
      "utils/installUpdate.ts",
      // The external editor opener, shared by App.vue and the workspace's Files mode.
      "utils/openInExternalEditor.ts",
      "composables/useCollapseOnOverflow.ts",
      // Offline detection: the frame's online state, read through
      // utils/networkGuard.ts by the domains that go to the network.
      "composables/useConnectivity.ts",
      "composables/useFolderHistory.ts",
      "composables/useHeaderAlign.ts",
      "composables/useNetworkStatus.ts",
      "composables/useOsNotification.ts",
      "composables/useRepoTabs.ts",
      // The workspace preview's strings, loaded by utils/workspaceStrings.ts
      // (on the model of locales/explain/ and utils/hunkExplanation.ts).
      "locales/workspace/*.ts",
      "main.ts",
      // Which interface main.ts mounts, and the switch between the two (the
      // switch is shown in Settings > General > Preview).
      "utils/interfaceSwitch.ts",
      "utils/interfaceSwitchAction.ts",
      // GitWand 4's launch screen (lazy: main.ts, once) and what it left behind.
      "launch/LaunchPreview.vue",
      "launch/LaunchScreen.vue",
      "launch/runLaunch.ts",
      "utils/launchChoice.ts",
      // "Classic | Workspace": the header, the workspace's sidebar, the launch screen.
      "components/InterfaceToggle.vue",
      // The classic header's side of that toggle (lazy: App.vue imports it on click).
      "utils/headerInterfaceSwitch.ts",
      // The GitWand 4 rollout telemetry: interface opened, switches (lazy).
      "utils/uiTelemetry.ts",
      // Settings > General > Preview, the row that switches (lazy: SettingsPanel only).
      "composables/useWorkspacePreviewRow.ts",
      // Settings > Terminal, the Claude Code hooks row (lazy: SettingsPanel only).
      "composables/useClaudeHooksRow.ts",
      "utils/workspaceStrings.ts",
      // The workspace shell (v4 preview, behind the workspacePreview setting):
      // its own lazy chunk, imported only by main.ts.
      "workspace/ArchivedSection.vue",
      // The activity feed store: persisted notification log (7 days / 500 entries).
      "workspace/activityFeed.ts",
      "workspace/activityChrome.ts",
      "workspace/prFeedSink.ts",
      "workspace/prDiff.ts",
      "workspace/homeItems.ts",
      "workspace/rowPr.ts",
      "workspace/homeOpen.ts",
      "workspace/HomeView.vue",
      "workspace/prReads.ts",
      "workspace/useWorkspacePrs.ts",
      // The bell's panel listing the feed, and where a click on an entry goes.
      "workspace/ActivityPanel.vue",
      "workspace/activityFilter.ts",
      "workspace/feedNavigation.ts",
      // Reading the feed by looking at it: the seen test, read on selection and on focus.
      "workspace/useFeedReading.ts",
      "workspace/ClaudeHooksBanner.vue",
      // Files mode (v4): lazy, mounted per task; the task's changes list and its live data.
      "workspace/ChangesList.vue",
      "workspace/filesChrome.ts",
      "workspace/FilesMode.vue",
      "workspace/useFilesModeWidth.ts",
      "workspace/useGatedWatcher.ts",
      "workspace/useRepoFetchPoller.ts",
      "workspace/useBranchFreshness.ts",
      "workspace/useTaskChanges.ts",
      "workspace/useTaskCommit.ts",
      // The line under its message: who the commit will be by.
      "workspace/useCommitter.ts",
      "workspace/TaskCommitPanel.vue",
      "workspace/useTaskMode.ts",
      // The split pane beside a task: its view (Git Tree or pull request) per task, and the tree's width.
      "workspace/usePaneView.ts",
      "workspace/useTreePaneWidth.ts",
      // When the open pane reloads (watcher, its task's terminal output, window focus).
      "workspace/treePaneRefresh.ts",
      // The pane itself: its own read-only useGitRepo instance and the graph / diffs it shows.
      "workspace/useTreePaneRepo.ts",
      "workspace/GitTreePane.vue",
      "workspace/PrPane.vue",
      "workspace/usePrPaneRepo.ts",
      // The PR pane's unresolved review threads, formatted as the text sent to the task's agent.
      "workspace/agentReviewText.ts",
      "workspace/agentTab.ts",
      // What an agent says of itself (model, conversation id), and Interrupt / Stop on its session.
      "workspace/agentFacts.ts",
      "workspace/sessionControl.ts",
      "workspace/silence.ts",
      "workspace/sessionRecords.ts",
      "workspace/useSessionRecords.ts",
      // What the workspace provides to the PR view: the threads' text, the failure line.
      "workspace/usePrSendToAgent.ts",
      // The one send to the task's agent every sender calls: target, mode switch, paste, in-flight guard.
      "workspace/agentSend.ts",
      // Restore points: the snapshot before each agent turn and before an agent tab's launch.
      "workspace/turnCapture.ts",
      // The restore pane beside a task: its agent-turn points by session, going back to one, the undo.
      "workspace/restorePoints.ts",
      "workspace/useRestorePoints.ts",
      "workspace/RestorePane.vue",
      // The help pane beside a task: its topics (registry) and the pane.
      "workspace/helpTopics.ts",
      "workspace/HelpPane.vue",
      "workspace/GuardrailsPane.vue",
      "workspace/GuardRuleList.vue",
      "workspace/guardrails.ts",
      "workspace/useGuardrails.ts",
      "utils/backend-guardrails.ts",
      // The fixed English texts pasted to the agent: failing CI, secrets to remove, open the PR.
      "workspace/agentWorkText.ts",
      // Polls for a value that appears later (the terminal entry the send waits for).
      "utils/waitFor.ts",
      // The PR view beside a task: its own standing of the task's PR, and Integration's signal that it changed.
      "workspace/usePrPaneStanding.ts",
      "workspace/prPaneSignal.ts",
      "workspace/NewTaskDialog.vue",
      // A permission request's card (above the tab that asked) and the panel listing them all.
      "workspace/PermissionCard.vue",
      "workspace/RequestsPanel.vue",
      "workspace/SessionStatusBar.vue",
      "workspace/TaskLauncher.vue",
      "workspace/WorkspaceEmpty.vue",
      "workspace/RepoNotOpenedRow.vue",
      "workspace/TaskRow.vue",
      "workspace/TaskSidebar.vue",
      // The right-edge tool rail: the v3 tools, the search.
      "workspace/ToolRail.vue",
      "workspace/toolRail.ts",
      // The v3 windows the rail opens, on the selected task's worktree.
      "workspace/ToolWindows.vue",
      "workspace/toolWindows.ts",
      "workspace/RailWindowPane.vue",
      // The command palette in the workspace: its actions, their routing, Cmd/Ctrl+K.
      "workspace/workspacePalette.ts",
      // Terminal sessions from before a reload that no tab took: the sidebar notice.
      "workspace/UnclaimedSessions.vue",
      "workspace/useUnclaimedSessions.ts",
      "workspace/WorkspaceBody.vue",
      "workspace/WorkspaceShell.vue",
      // What follows a worktree's creation (a new task, the worktree manager): one sequence.
      "workspace/afterCreation.ts",
      "workspace/agentAttention.ts",
      "workspace/branchFreshness.ts",
      "workspace/integrationRefusal.ts",
      "workspace/integrationTarget.ts",
      "workspace/mergeBlock.ts",
      "workspace/paths.ts",
      "workspace/permissionAnswers.ts",
      "workspace/prDraft.ts",
      "workspace/pushStanding.ts",
      "workspace/repoAvatar.ts",
      "workspace/sessionChrome.ts",
      "workspace/taskAhead.ts",
      "workspace/taskLabel.ts",
      "workspace/taskNode.ts",
      "workspace/taskMeeting.ts",
      "workspace/taskPairs.ts",
      "workspace/taskStats.ts",
      "workspace/taskSubtitle.ts",
      "workspace/taskSummary.ts",
      "workspace/useAgentAttention.ts",
      "workspace/useAgentLock.ts",
      // Whether an AI provider is usable (release notes), live.
      "workspace/useAiAvailability.ts",
      "workspace/useIntegrationActions.ts",
      "workspace/useIdentityFact.ts",
      "workspace/useIntegrationFlow.ts",
      "workspace/useIntegrationState.ts",
      // Integration mode (v4): lazy, mounted per task; update from target, its residual, PR and CI.
      "workspace/IntegrationMerge.vue",
      "workspace/IntegrationMode.vue",
      "workspace/IntegrationPublish.vue",
      "workspace/IntegrationResidual.vue",
      "workspace/IntegrationStanding.vue",
      "workspace/integrationChrome.ts",
      "workspace/integrationSteps.css",
      "workspace/workspaceTheme.css",
      "workspace/workspaceTerminal.css",
      "workspace/workspaceFiles.css",
      "workspace/useMergedPrHints.ts",
      "workspace/usePrStanding.ts",
      "workspace/useTaskArchive.ts",
      "workspace/useTaskMeetings.ts",
      "workspace/useTaskStats.ts",
      "workspace/useRestoreCount.ts",
      "workspace/fetchListedRemote.ts",
      "workspace/useTaskUpdate.ts",
      "workspace/useResidual.ts",
      "workspace/usePermissionRequests.ts",
      "workspace/usePermissionUi.ts",
      "workspace/useClaudeHooksConsent.ts",
      "workspace/useConfirmDialog.ts",
      "workspace/useLeaving.ts",
      "workspace/useNewTask.ts",
      // "Start from" in the New task dialog: default base, branch or PR.
      // Trimmed Claude run streams the reader's tests read (see their README).
      "workspace/runReaders/__fixtures__/claude/*.jsonl",
      // The Codex ones: the 2026-12-18 spike trimmed, and hand-written streams (their README says which).
      "workspace/runReaders/__fixtures__/codex/*.jsonl",
      // The Vibe ones: the 2026-12-18 spike trimmed, and hand-written streams (their README says which).
      "workspace/runReaders/__fixtures__/vibe/*.jsonl",
      // The OpenCode ones: two trimmed real events and hand-written streams (their README says which).
      "workspace/runReaders/__fixtures__/opencode/*.jsonl",
      "workspace/runReaders/*.ts",
      "workspace/runState.ts",
      "workspace/runAgents.ts",
      "workspace/actionFile.ts",
      "workspace/actionVariables.ts",
      "workspace/actionTrust.ts",
      "workspace/botFile.ts",
      "workspace/botStore.ts",
      "workspace/botCatalog.ts",
      "workspace/botDecide.ts",
      "workspace/botCiSource.ts",
      "workspace/botLaunch.ts",
      "workspace/useBotEngine.ts",
      "workspace/useBotControls.ts",
      "workspace/BotList.vue",
      "workspace/BotEnableDialog.vue",
      "workspace/botNew.ts",
      "workspace/BotCreateDialog.vue",
      "workspace/actionCatalog.ts",
      "workspace/actionResolve.ts",
      "workspace/personalActions.ts",
      "workspace/useActionLaunch.ts",
      "workspace/actionRun.ts",
      "workspace/runRecords.ts",
      "workspace/runActivity.ts",
      "workspace/useRuns.ts",
      "workspace/runLaunch.ts",
      "workspace/RunLaunchForm.vue",
      "workspace/ActionTrustDialog.vue",
      "workspace/ActionEditDialog.vue",
      "workspace/ActionPicker.vue",
      "workspace/RunAgentPicker.vue",
      "workspace/runChrome.ts",
      "workspace/RunView.vue",
      "workspace/RunResumeStrip.vue",
      "workspace/useNewTaskSource.ts",
      "workspace/useSidebarWidth.ts",
      "workspace/useWaitingClock.ts",
      "workspace/useWaitingFirst.ts",
      "workspace/useCollapsedRepos.ts",
      "workspace/useTasks.ts",
      "workspace/useWorkspaceKeymap.ts",
      // Short-lived informational lines beside the errors (an issue created).
      "workspace/useWorkspaceNotices.ts",
      "workspace/workspaceMenu.ts",
    ],
    rustModules: ["commands/network.rs", "commands/quit_guard.rs"],
    tests: {
      unit: "RepoTabStrip, useRepoTabs, useCollapseOnOverflow, connectivity, FolderPicker, csp-connect-src, interfaceSwitch, useWorkspacePreviewRow, mainRoot, workspaceStrings; the workspace: WorkspaceShell, WorkspaceShellBoundary, WorkspaceNewTask, useTasks, useTasksScope, useWorkspaceKeymap, workspaceMenu, useSidebarWidth, useWaitingFirst, useCollapsedRepos, useWaitingClock, taskSummary, paths, PermissionCard, RequestsPanel, permissionAnswers, TaskSidebarRequests, usePermissionUi, useUnclaimedSessions, UnclaimedSessions, activityFeed, activityChrome, activityFeedSingleton, prFeedSink, prDiff, prReads, useWorkspacePrs, homeItems, rowPr, TaskRowPr, homeOpen, HomeView, WorkspaceHome, TaskSidebarHome, ActivityPanel, TaskSidebarActivity, feedNavigation, TaskRowFeed, activityFeedSeen, taskSubtitle, TaskSidebarBrand, workspacePalette, afterCreation, useAiAvailability, taskNode, repoAvatar, taskStats, taskAhead, useTaskStats, taskMeeting, taskPairs, useTaskMeetings, TaskRowMeeting, useRestoreCount, TaskLauncher, WorkspaceEmpty, helpTopics, HelpPane, guardrails, useGuardrails, GuardrailsPane; background runs: runReaders (claude, codex, vibe, opencode, runFixture), runState, runAgents, actionFile, actionVariables, actionTrust, actionCatalog, actionResolve, botFile, botStore, botCatalog, botCiSource, botDecide, botLaunch, useBotEngine, useBotControls, BotList, BotEnableDialog, botNew, BotCreateDialog, WorkspaceBots, personalActions, useSettings-runActions, runRecords, runLaunch, useActionLaunch, actionRun, runActivity, runChrome, useRuns, RunLaunchForm, RunView, RunResumeStrip, WorkspaceRuns, useSettings-runLimits.",
      parity: "none",
      devWeb: "The frame renders: header, tabs, dock, palette, help; a repository is opened through the localStorage seed rather than the folder dialog. Background runs: a real `claude -p` run in a task worktree, steps, permission cards, follow-up, stop, reload and resume (slice 2 QA list); a real `codex exec --json` run (read-only then a follow-up that tries to write, a step limit, a follow-up as a new turn, stop, resume), scenarios in the slice 3 QA list; real Vibe and OpenCode runs (slice 4 QA list V1-V6, O1-O10), owed. Actions (slice 5 QA list A1-A12), owed. Bots (slice 6 QA list Q1-Q12), owed.",
      devWebCannot: "The native macOS menus (useAppMenu, the workspace's workspaceMenu), the native folder dialog, OS notifications, the updater. A run launched from a dev:web started inside Claude Code (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB forces its permission mode back to default). Codex's refusal on Windows (the dev-server refuses on win32, not exercised on macOS). A Vibe permission card (Vibe cannot ask on -p). The dev route reads job logs through the REST API with the token, Rust through `gh api`.",
      packagedOnly: "The updater and its manifest, the native menu, the folder dialog (#314), OS notifications. Background runs: Channel delivery and re-attach after View > Reload Window, the per-launch --settings hooks reaching the Rust endpoint, claude auth status and codex login status from the packaged app's environment; Codex: the per-turn process group kill and the step-limit kill, Windows (refused: codex.cmd and a Job Object per turn are untested, and whether the Codex sandbox is enforced there at all), Linux Landlock from an AppImage, Channel delivery across turns and re-attach after View > Reload Window; Vibe: the per-turn setsid group kill, `vibe.exe` (uv) and its Job Object on Windows; OpenCode: the server tree kill and the quit-time kill, `opencode` on Windows (npm .cmd or native) and its Job Object, the hub's verdict path with real Tauri permission events.",
    },
  },

  // ─── Shared (no domain of its own, used by two domains or more) ─────────
  shared: {
    title: "Shared",
    files: [
      "components/Avatar.vue",
      "components/BaseModal.vue",
      // Part of BaseModal; HelpView borrows it.
      "components/ModalCloseButton.vue",
      "components/RemoteImagesNotice.vue",
      "composables/useAvatar.ts",
      "composables/useDraggableResizable.ts",
      "composables/useI18n.ts",
      "composables/useLogs.ts",
      "composables/useRemoteImages.ts",
      "composables/useResizeObserver.ts",
      "composables/useSafeHtml.ts",
      "composables/useTheme.ts",
      "composables/useVirtualRows.ts",
      // Registered globally in main.ts; used as v-tooltip in every domain.
      "directives/tooltip.ts",
      // The UI strings; locales/index.ts loads the four non-English ones.
      "locales/*.ts",
      // The IPC layer: the wrappers every domain calls, and the registry of
      // their dev-server routes (read by the CI guards).
      "utils/backend-core.ts",
      "utils/backend.ts",
      "utils/commandRegistry.ts",
      "utils/commandRegistryParse.ts",
      "utils/concurrentMap.ts",
      "utils/contextMenu.ts",
      "utils/editableTarget.ts",
      "utils/escapeHtml.ts",
      "utils/escapeRegExp.ts",
      // Part of BaseModal.
      "utils/focusTrap.ts",
      // Part of BaseModal and FolderPicker: the workspace provides where they open.
      "utils/modalScope.ts",
      "utils/idleSchedule.ts",
      // Rewrites remote image URLs for the gwimg: proxy; used by Avatar, useSafeHtml, PrDetailView and usePrAttachments.
      "utils/imageProxy.ts",
      // Part of useSafeHtml, with utils/urlSafety.ts.
      "utils/markdown.ts",
      "utils/networkGuard.ts",
      // git arguments for a patch read through git_exec, by the repository,
      // history and AI generators.
      "utils/patchArgs.ts",
      "utils/platform.ts",
      "utils/relativeTime.ts",
      // Part of useSafeHtml.
      "utils/urlSafety.ts",
    ],
    commands: [
      // commands/ops.rs — opens a link in the browser, from every domain
      "open_url",
    ],
    tests: {
      unit: "BaseModal.focus, focusTrap, useI18n, useSafeHtml, markdown, urlSafety, imageProxy, useRemoteImages, useVirtualRows*, tooltip, relativeTime, concurrentMap, idleSchedule, platformToggle, patchArgs.git, commandRegistry and commandRegistry-parse (the route guard).",
      parity: "dev-image-proxy.",
      devWeb: "Modals, avatars, markdown and remote-image consent render as in the app; the five locales load.",
      devWebCannot: "open_url has no route (desktop only).",
      packagedOnly: "The gwimg: image proxy protocol under the packaged CSP.",
    },
  },
};

/**
 * Proposed v4 fate of every component. All `reviewed: false`: the maintainer
 * flips each one after reading it.
 *
 * - keep: used as it is, with no new host to choose (shared pieces, children
 *   that follow their parent).
 * - rehome: the same component, lodged in `to`: sidebar, session, files,
 *   integration, integrate, instrument, palette or settings.
 * - replace: its job stays, a new v4 component (`by`) does it.
 * - remove: the function itself goes (`note` says why).
 */
export const FATES = {
  "App.vue": { fate: "replace", by: "the workspace shell", reviewed: false },
  "components/AdventCard.vue": {
    fate: "remove",
    note: "Loss of function, maintainer's decision: the Git advent calendar card shipped in v3.13.3 lives only on the Dashboard and goes with it. Alternative: re-home it to the palette if the calendar is wanted next December.",
    reviewed: false,
  },
  "components/AgentIcon.vue": { fate: "keep", note: "Follows the terminal into the Session mode and the task rows.", reviewed: false },
  "components/AgentSessionsPanel.vue": {
    fate: "replace",
    by: "the task sidebar",
    note: "Guess: a list of agent sessions is what the task sidebar shows.",
    reviewed: false,
  },
  "components/AiContextButton.vue": { fate: "keep", reviewed: false },
  "components/AiSparkle.vue": { fate: "keep", reviewed: false },
  "components/AiTaskCloseModal.vue": {
    fate: "replace",
    by: "closing a task from the task sidebar",
    note: "Guess: an AI task is a v4 task; its close flow joins the worktree removal of the sidebar.",
    reviewed: false,
  },
  "components/AiTaskNameModal.vue": {
    fate: "replace",
    by: "task creation (from a branch, a PR or an issue)",
    note: "Guess: naming an AI task becomes the first step of creating a task.",
    reviewed: false,
  },
  "components/AiTemplateMenu.vue": { fate: "keep", reviewed: false },
  "components/AppDock.vue": { fate: "replace", by: "the task sidebar", reviewed: false },
  "components/AppHeader.vue": { fate: "replace", by: "the task sidebar", reviewed: false },
  "components/AutomationsPanel.vue": { fate: "rehome", to: "settings", reviewed: false },
  "components/Avatar.vue": { fate: "keep", reviewed: false },
  "components/BaseModal.vue": { fate: "keep", reviewed: false },
  "components/BisectBanner.vue": { fate: "rehome", to: "palette", note: "Bisect starts from the palette; the banner shows while one runs.", reviewed: false },
  "components/BranchDirtySwitchModal.vue": { fate: "keep", reviewed: false },
  "components/BranchNameField.vue": { fate: "keep", reviewed: false },
  "components/CherryPickPanel.vue": { fate: "remove", note: "Nothing imports it.", reviewed: false },
  "components/CloneModal.vue": {
    fate: "rehome",
    to: "sidebar",
    note: "Guess: adding a repository happens from the task sidebar.",
    reviewed: false,
  },
  "components/CodeEditor.vue": { fate: "keep", note: "Follows the diff viewer and the merge editor.", reviewed: false },
  "components/CombinedDiffBody.vue": { fate: "keep", reviewed: false },
  "components/CombinedDiffView.vue": { fate: "keep", note: "Opened from the graph instrument, as today from the Git Tree.", reviewed: false },
  "components/CommandLogPanel.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Guess: seeing every git command run is control and visibility; could also be a palette entry.",
    reviewed: false,
  },
  "components/CommitDiffViewer.vue": { fate: "keep", note: "Follows the graph instrument.", reviewed: false },
  "components/CommitGraph.vue": { fate: "rehome", to: "instrument", note: "The graph instrument: every task's branch against the target.", reviewed: false },
  "components/CommitLog.vue": { fate: "remove", note: "Nothing imports it (the Git Tree replaced it).", reviewed: false },
  "components/CommitReviewDecisionModal.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Commit Review is a gate at the Git boundary; its findings are shown with the guardrails instrument.",
    reviewed: false,
  },
  "components/CommitReviewModal.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Commit Review is a gate at the Git boundary; its findings are shown with the guardrails instrument.",
    reviewed: false,
  },
  "components/ConflictAlert.vue": { fate: "remove", note: "Nothing imports it.", reviewed: false },
  "components/CreateIssueModal.vue": { fate: "rehome", to: "palette", note: "New issue is a palette action.", reviewed: false },
  "components/DashboardView.vue": {
    fate: "remove",
    note: "Loss of function, maintainer's decision: the repository view is no longer a destination and the centre always shows a task, so the dashboard's log, contributors and README panels have no v4 home in this proposal. Alternative: rehome to instrument as a repository overview.",
    reviewed: false,
  },
  "components/DiffViewer.vue": { fate: "rehome", to: "files", reviewed: false },
  "components/EditCommitOverlay.vue": { fate: "keep", note: "Follows the graph and the rebase editor.", reviewed: false },
  "components/EmptyState.vue": {
    fate: "replace",
    by: "the workspace's no-repository screen",
    note: "The no-repository welcome survives in v4: open folder / path and clone move to the task sidebar (with FolderPicker and CloneModal), recent folders with them, fork to the palette (ForkModal).",
    reviewed: false,
  },
  "components/FileEditorArea.vue": { fate: "rehome", to: "files", reviewed: false },
  "components/FileExplorerPanel.vue": { fate: "rehome", to: "files", reviewed: false },
  "components/FileHistoryViewer.vue": {
    fate: "rehome",
    to: "files",
    note: "Guess: a file's history opens from the file; could be a graph instrument view instead.",
    reviewed: false,
  },
  "components/FileList.vue": { fate: "remove", note: "Nothing imports it.", reviewed: false },
  "components/FileTreePane.vue": { fate: "keep", note: "Follows the File Explorer into the Files mode.", reviewed: false },
  "components/FolderDiffTree.vue": { fate: "remove", note: "Nothing imports it; folder_diff has no other caller.", reviewed: false },
  "components/FolderPicker.vue": {
    fate: "rehome",
    to: "sidebar",
    note: "Guess: opening a repository adds it to the task sidebar.",
    reviewed: false,
  },
  "components/ForkModal.vue": { fate: "rehome", to: "palette", note: "Guess: forking is occasional.", reviewed: false },
  "components/GitWandIllustration.vue": { fate: "keep", reviewed: false },
  "components/HelpView.vue": { fate: "rehome", to: "palette", note: "Guess: help opens from the palette rather than the dock.", reviewed: false },
  "components/HooksPanel.vue": { fate: "rehome", to: "settings", reviewed: false },
  "components/ImageDiffViewer.vue": { fate: "rehome", to: "files", reviewed: false },
  "components/IssueDetailView.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Guess: read beside the task with PR & CI; a task can start from an issue.",
    reviewed: false,
  },
  "components/IssueSuggestList.vue": { fate: "keep", note: "Follows the commit field.", reviewed: false },
  "components/LaunchpadView.vue": {
    fate: "replace",
    by: "the task sidebar, across repositories, with what waits for an answer on top",
    note: "Guess: the cross-repository inbox is what the sidebar becomes; alternative: rehome to instrument for PRs that are not tasks.",
    reviewed: false,
  },
  "components/LlmTracePanel.vue": { fate: "keep", note: "Guess: lodged inside the merge surface (v4.1) with the merge editor.", reviewed: false },
  "components/MergeApplyReport.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/MergeBackDialog.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/MergeEditor.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/MergePreviewPanel.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/MergeSuccessModal.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/ModalCloseButton.vue": { fate: "keep", reviewed: false },
  "components/MonorepoPanel.vue": { fate: "remove", note: "Nothing imports it (ScopePicker took over).", reviewed: false },
  "components/OpenedReposSection.vue": { fate: "keep", note: "Settings: loads the list of opened folders, and says so when it cannot; both interfaces.", reviewed: false },
  "components/OpenedReposList.vue": { fate: "keep", note: "Settings: the folders GitWand may use, and Forget; both interfaces.", reviewed: false },
  "components/PrCommentThread.vue": { fate: "keep", note: "Follows the PR view.", reviewed: false },
  "components/PrCreateView.vue": { fate: "rehome", to: "instrument", note: "PR & CI instrument, opened from the task.", reviewed: false },
  "components/PrDetailView.vue": { fate: "rehome", to: "instrument", note: "PR & CI instrument.", reviewed: false },
  "components/PrInlineDiff.vue": { fate: "keep", note: "Follows the PR view.", reviewed: false },
  "components/PrIntelligencePanel.vue": { fate: "keep", note: "Follows the PR view.", reviewed: false },
  "components/PrListSidebar.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Guess: the PR state of a task shows in its sidebar row; the list of the repository's other PRs stays in the PR & CI instrument.",
    reviewed: false,
  },
  "components/PrReactions.vue": { fate: "keep", reviewed: false },
  "components/PrReviewModal.vue": { fate: "keep", reviewed: false },
  "components/PullRequestPanel.vue": { fate: "remove", note: "Nothing imports it (PrDetailView took over).", reviewed: false },
  "components/RebaseEditor.vue": {
    fate: "rehome",
    to: "integration",
    note: "Guess: reordering and squashing a task's commits before integrating it; alternative: palette.",
    reviewed: false,
  },
  "components/RebaseProgressBanner.vue": {
    fate: "rehome",
    to: "integration",
    note: "Guess: an operation in progress is shown where the task is integrated.",
    reviewed: false,
  },
  "components/ReleaseNotesModal.vue": { fate: "rehome", to: "palette", reviewed: false },
  "components/RemoteImagesNotice.vue": { fate: "keep", reviewed: false },
  "components/RepoBlockAction.vue": { fate: "keep", note: "Open, or Try again, on a folder GitWand may not use; both interfaces.", reviewed: false },
  "components/RepoNotOpened.vue": {
    fate: "replace",
    by: "the row of the repository in the task sidebar (RepoNotOpenedRow)",
    note: "A tab whose folder GitWand may not use: why, and Open.",
    reviewed: false,
  },
  "components/RepoSidebar.vue": {
    fate: "replace",
    by: "the Files mode's changed-files list and commit form",
    note: "Guess: the sidebar slot goes to the task list; the changes and the commit form move into the task's Files mode.",
    reviewed: false,
  },
  "components/RepoTabBar.vue": { fate: "replace", by: "the task sidebar", note: "Nothing imports it today.", reviewed: false },
  "components/ResolutionPreviewPanel.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/ResolveAutoSummaryModal.vue": { fate: "replace", by: "the merge surface (v4.1)", reviewed: false },
  "components/RestackDialog.vue": {
    fate: "keep",
    note: "Guess: stacks are a v4.4 topic; the dialog may join the merge surface since it embeds the merge preview.",
    reviewed: false,
  },
  "components/ScopePicker.vue": {
    fate: "rehome",
    to: "files",
    note: "Guess: the monorepo scope narrows the Files tree.",
    reviewed: false,
  },
  "components/SecretsFindingsModal.vue": {
    fate: "rehome",
    to: "instrument",
    note: "The secrets scan is a gate at the Git boundary; its findings are shown with the guardrails instrument.",
    reviewed: false,
  },
  "components/SettingsAccountsTab.vue": { fate: "rehome", to: "settings", reviewed: false },
  "components/SettingsMcpTab.vue": { fate: "rehome", to: "settings", reviewed: false },
  "components/SettingsPanel.vue": {
    fate: "rehome",
    to: "settings",
    note: "Cut by domain on the way (ROADMAP, 'The largest files').",
    reviewed: false,
  },
  "components/SplitCommitModal.vue": { fate: "keep", reviewed: false },
  "components/StackBadge.vue": { fate: "keep", reviewed: false },
  "components/StackBanner.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Guess: the stack's state shown beside the graph instrument.",
    reviewed: false,
  },
  "components/StackBranchMenu.vue": { fate: "keep", reviewed: false },
  "components/StackOnDialog.vue": { fate: "keep", reviewed: false },
  "components/StackOnHost.vue": { fate: "keep", reviewed: false },
  "components/StashManager.vue": { fate: "rehome", to: "palette", reviewed: false },
  "components/SubmodulePanel.vue": { fate: "rehome", to: "palette", reviewed: false },
  "components/SupportPromptModal.vue": {
    fate: "keep",
    note: "The merge surface (v4.1) calls useSupportPrompt().offerAfterMerge() where MergeSuccessModal is dismissed today.",
    reviewed: false,
  },
  "components/TagsPanel.vue": { fate: "rehome", to: "palette", reviewed: false },
  "components/TerminalPanel.vue": { fate: "rehome", to: "session", reviewed: false },
  "components/TimeMachinePanel.vue": { fate: "rehome", to: "instrument", note: "The restore points instrument.", reviewed: false },
  "components/TokenMergePanel.vue": { fate: "keep", note: "Guess: lodged inside the merge surface (v4.1) with the merge editor.", reviewed: false },
  "components/TrackedIgnoredNotice.vue": { fate: "keep", note: "Follows the changed-files list.", reviewed: false },
  "components/UndoToast.vue": { fate: "keep", reviewed: false },
  "components/UpdateModal.vue": { fate: "keep", reviewed: false },
  "components/WorktreeHookTrustModal.vue": {
    fate: "rehome",
    to: "instrument",
    note: "Trusting a repository's worktree commands is a guardrail; asked and revisited from the guardrails instrument.",
    reviewed: false,
  },
  "components/WorktreeManager.vue": { fate: "replace", by: "the worktrees view", reviewed: false },
  "components/WorktreeRemoveDialog.vue": { fate: "keep", reviewed: false },
  "components/header/BranchDeleteModal.vue": { fate: "keep", reviewed: false },
  "components/header/BranchMenu.vue": { fate: "keep", note: "Follows the branch selector.", reviewed: false },
  "components/header/BranchRenameModal.vue": { fate: "keep", reviewed: false },
  "components/header/BranchRowActions.vue": { fate: "keep", note: "Follows the branch selector.", reviewed: false },
  "components/header/BranchSelector.vue": {
    fate: "rehome",
    to: "palette",
    note: "Guess: switching or creating a branch becomes a palette action once tasks carry their branch; alternative: the graph instrument.",
    reviewed: false,
  },
  "components/header/HeaderLogo.vue": {
    fate: "remove",
    note: "Guess: the header it sits in goes; the task sidebar carries no logo.",
    reviewed: false,
  },
  "components/header/RepoTabStrip.vue": { fate: "replace", by: "the task sidebar", reviewed: false },
  "components/icons/ToolIcon.vue": { fate: "keep", reviewed: false },
  "components/header/SearchPalette.vue": { fate: "rehome", to: "palette", note: "It is the palette; it gains stash, tags, submodules, bisect, release notes, new issue.", reviewed: false },
  "components/header/SearchTrigger.vue": {
    fate: "rehome",
    to: "sidebar",
    note: "Guess: the palette's visible entry point moves to the sidebar.",
    reviewed: false,
  },
  "components/header/SyncSplitButton.vue": {
    fate: "rehome",
    to: "sidebar",
    note: "Guess: pull and push per task, from its row (push held until validated).",
    reviewed: false,
  },
  "components/terminal/TerminalPaneSeparators.vue": { fate: "keep", note: "The bars between a task's terminal panes.", reviewed: false },
  "components/terminal/TerminalTabMenu.vue": { fate: "keep", note: "A terminal tab's right-click menu: move it to a pane, a new shell beside it.", reviewed: false },
  "components/terminal/TerminalTabStrip.vue": { fate: "keep", note: "One strip of terminal tabs: the surface's, or one per pane.", reviewed: false },
  "components/terminal/TerminalSurface.vue": { fate: "keep", note: "Already the Session mode's surface in the workspace preview.", reviewed: false },
  "workspace/NewTaskDialog.vue": { fate: "keep", reviewed: false },
  "workspace/ActionTrustDialog.vue": { fate: "keep", note: "Asks once per repository before its Actions can start, showing their files.", reviewed: false },
  "workspace/ActionPicker.vue": { fate: "keep", note: "Lists the repository's, your own and the built-in Actions for a task.", reviewed: false },
  "workspace/BotList.vue": { fate: "keep", note: "Lists a task's Bots in the Action picker, with their state and today's runs.", reviewed: false },
  "workspace/BotCreateDialog.vue": { fate: "keep", note: "Creates a Bot file in the task's worktree: name, Action, daily limit.", reviewed: false },
  "workspace/BotEnableDialog.vue": { fate: "keep", note: "Turns a Bot on: shows its file and its Action, and the level its runs get.", reviewed: false },
  "workspace/ActionEditDialog.vue": { fate: "keep", note: "Creates or edits one of your Actions.", reviewed: false },
  "workspace/RunLaunchForm.vue": { fate: "keep", note: "Starts or continues a background run in a task.", reviewed: false },
  "workspace/RunAgentPicker.vue": { fate: "keep", note: "The agent radio group, shared by the run form and the Action editor.", reviewed: false },
  "workspace/RunView.vue": { fate: "keep", note: "A background run drawn as steps, in a Session tab.", reviewed: false },
  "workspace/RunResumeStrip.vue": { fate: "keep", note: "Runs of the task whose process is gone, to continue with --resume.", reviewed: false },
  "workspace/SessionStatusBar.vue": { fate: "keep", note: "Session mode: chips under the terminal, what the workspace knows about the active tab.", reviewed: false },
  "workspace/TaskLauncher.vue": { fate: "keep", reviewed: false },
  "workspace/WorkspaceEmpty.vue": { fate: "keep", note: "The workspace's empty state: an accent icon, one sentence, at most one main action.", reviewed: false },
  "workspace/TaskRow.vue": { fate: "keep", reviewed: false },
  "workspace/ActivityPanel.vue": { fate: "keep", note: "The activity feed, newest first by day, from the sidebar's bell.", reviewed: false },
  "workspace/ArchivedSection.vue": { fate: "keep", note: "Archived tasks, restorable, under the task list.", reviewed: false },
  "workspace/ClaudeHooksBanner.vue": { fate: "keep", reviewed: false },
  "workspace/ChangesList.vue": { fate: "keep", note: "Files mode: what the task changed since its target, virtualized.", reviewed: false },
  "workspace/FilesMode.vue": { fate: "keep", note: "A task's Files mode: changes list or tree, plus the editor area (lazy).", reviewed: false },
  "workspace/GitTreePane.vue": { fate: "keep", note: "The read-only Git Tree beside a task: the graph, a commit's diff, the combined diff.", reviewed: false },
  "workspace/PrPane.vue": { fate: "keep", note: "The task's own pull request beside it, read and answered.", reviewed: false },
  "workspace/RepoNotOpenedRow.vue": { fate: "keep", note: "A repository whose folder GitWand may not use: why, and Open, in place of its tasks.", reviewed: false },
  "workspace/RestorePane.vue": { fate: "keep", note: "The task's restore points beside it: before each agent turn, go back, undo.", reviewed: false },
  "components/InterfaceToggle.vue": { fate: "keep", note: "Classic | Workspace, wherever the interface is switched.", reviewed: false },
  "launch/LaunchPreview.vue": { fate: "keep", note: "The launch screen's drawing of each interface.", reviewed: false },
  "launch/LaunchScreen.vue": { fate: "keep", note: "GitWand 4's launch screen, shown once.", reviewed: false },
  "workspace/HomeView.vue": { fate: "keep", note: "The workspace home: Resume, For you, Running, Since your last visit, Quiet.", reviewed: false },
  "workspace/GuardrailsPane.vue": { fate: "keep", note: "What a task lets its agents do, and what was refused.", reviewed: false },
  "workspace/GuardRuleList.vue": { fate: "keep", note: "The files a task may change, or the commands it refuses, in the guardrails pane.", reviewed: false },
  "workspace/HelpPane.vue": { fate: "keep", note: "Help beside a task: the topic list and each topic's page.", reviewed: false },
  "workspace/IntegrationMode.vue": { fate: "keep", note: "A task's Integration mode: update from target, the task's PR and CI (lazy).", reviewed: false },
  "workspace/IntegrationMerge.vue": { fate: "keep", note: "Integration mode, step 3: the PR's CI, Merge with its method or why not, Archive once merged.", reviewed: false },
  "workspace/IntegrationPublish.vue": { fate: "keep", note: "Integration mode, step 2: Push, the branch's PR (Ready for review) and the form that opens one.", reviewed: false },
  "workspace/IntegrationResidual.vue": { fate: "keep", note: "Integration mode: the conflicts an update left, the merge editor, Finish and Abort.", reviewed: false },
  "workspace/IntegrationStanding.vue": { fate: "keep", note: "Integration mode: where the task's branch stands against its target, as two lanes.", reviewed: false },
  "workspace/TaskCommitPanel.vue": { fate: "keep", note: "Files mode: stage, discard and commit a task's changes through the classic commit gates.", reviewed: false },
  "workspace/PermissionCard.vue": { fate: "keep", note: "Allow / Deny a held permission request, above the tab that asked.", reviewed: false },
  "workspace/RequestsPanel.vue": { fate: "keep", note: "Every pending permission request, from the sidebar's Requests button.", reviewed: false },
  "workspace/ToolRail.vue": { fate: "keep", note: "The tool rail: stash, tags, worktrees, submodules, issue, release notes, search.", reviewed: false },
  "workspace/ToolWindows.vue": { fate: "keep", note: "Chooses the v3 window the tool rail opened (stash, tags, worktrees, submodules, release notes), in the pane or as the fallback modal.", reviewed: false },
  "workspace/RailWindowPane.vue": { fate: "keep", note: "The split pane's frame for a rail window: the rail icon, the title, ✕, and the v3 window inline below.", reviewed: false },
  "workspace/TaskSidebar.vue": { fate: "keep", note: "The task sidebar's first slice.", reviewed: false },
  "workspace/UnclaimedSessions.vue": { fate: "keep", note: "Terminal sessions from before a reload that no tab took, at the top of the task sidebar.", reviewed: false },
  "workspace/WorkspaceBody.vue": { fate: "keep", reviewed: false },
  "workspace/WorkspaceShell.vue": { fate: "keep", note: "The workspace shell's first slice; App.vue's replacement.", reviewed: false },
};
