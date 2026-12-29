import { ref, computed, watch, type Ref } from "vue";
import { whenIdle } from "../utils/idleSchedule";
import {
  type RepoStats,
  createRepoStatsMemo,
  stagedFingerprintOf,
} from "../utils/repoStats";
import {
  getGitStatus,
  getGitDiff,
  getGitLog,
  getGitRevCount,
  getGitRefsFingerprint,
  getGitUser,
  gitStage,
  gitUnstage,
  gitCommit,
  gitPush,
  gitPull,
  gitFetch,
  gitMerge,
  gitOperationAction,
  gitRepoState,
  type OperationKind,
  type OperationActionKind,
  gitDiscard,
  gitAmendCommit,
  gitStagePatch,
  gitUnstagePatch,
  getGitShow,
  getGitBranches,
  gitCreateBranch,
  gitSwitchBranch,
  gitDeleteBranch,
  gitDeleteRemoteBranch,
  gitRemoteInfo,
  gitDeleteTag,
  gitDeleteRemoteTag,
  gitRenameBranch,
  gitCherryPick,
  gitStash,
  gitStashPop,
  gitStashList,
  gitStashApply,
  gitStashDrop,
  gitWorktreeList,
  type GitStatus,
  type GitDiff,
  type GitLogEntry,
  type GitUser,
  type FileChange,
  type GitPushPullResult,
  type GitBranch,
  type StashEntry,
  type WorktreeEntry,
  gitAddToGitignore,
} from "../utils/backend";
import { shouldForceLogAfterFetch } from "../utils/fetchRefresh";
import { requireOnline } from "../utils/networkGuard";
import {
  clearUpdatePromptSkip,
  evaluateAutoForcePush,
  isForcePushRemoteMoved,
  forcePushRejectionLine,
  linkedToRemotes,
} from "./useBranchUpdatePrompt";
import { t } from "./useI18n";
import { resolveConflictOperation } from "../utils/conflictOperation";
import { useWorkspaceScope } from "./useWorkspaceScope";
import { useSettings } from "./useSettings";
import { useUndoToast } from "./useUndoToast";
import { commitIdentityFor } from "./useIdentity";
import { COMMIT_SIGNATURE, isTypedMessage } from "../utils/commitSignature";
import { useTypedDraft } from "../utils/unsavedWork";

export type ViewMode =
  | "dashboard"
  | "changes"
  | "history"
  | "graph"
  | "prs"
  | "launchpad"
  | "issue";

/** Modal-based confirmation (App.vue's `askConfirm`), injected to avoid native `confirm()`. */
export type ConfirmFn = (opts: {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}) => Promise<boolean>;

/** Options shared by the abort paths (design §3.1). */
export interface AbortOptions {
  /**
   * True when a successful abort would discard resolution work the user has
   * done, which is what makes the confirmation worth showing. App.vue passes
   * `useGitWand`'s `canUndo`.
   */
  hasResolutionWork?: boolean;
}

export interface RepoFileEntry {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  section: "staged" | "unstaged" | "untracked" | "conflicted";
  /** Path before a rename — set only when `status` is "renamed". */
  oldPath?: string;
}

/** Options of a `useGitRepo` instance; the defaults are v3's behaviour. */
export interface GitRepoOptions {
  confirm?: ConfirmFn;
  /**
   * An instance beside a workspace task (v4 Git Tree pane). It ONLY skips the
   * fetch on open, the classic monorepo scope (no pathspec, no watch) and the
   * force-push divergence probe/preference (no gitwand:fpp:* key read or
   * written). It does NOT disable mutating operations: commit, push, pull,
   * fetch, stage... stay callable; the caller must not expose them. Default
   * false.
   */
  readOnly?: boolean;
}

/**
 * Main composable for the Git repository view.
 * Manages repo status, file changes, diff, log, staging, committing, push/pull.
 */
export function useGitRepo(opts: GitRepoOptions = {}) {
  const folderPath = ref<string | null>(null);
  const status = ref<GitStatus | null>(null);
  const selectedFilePath = ref<string | null>(null);
  const selectedFileStaged = ref(false);
  const diff = ref<GitDiff | null>(null);
  const log = ref<GitLogEntry[]>([]);
  // Author filter: "all" → no filter, "mine" → only commits by the current git user
  const logAuthorFilter = ref<"all" | "mine">("all");
  // Branch filter: "all" → --all refs, "current" → HEAD branch only
  const logBranchFilter = ref<"all" | "current">("all");
  const currentGitUser = ref<GitUser | null>(null);
  /** True when the last page returned a full page of results — more may exist. */
  const logHasMore = ref(false);
  /** Set to true while loadMoreLog() is fetching. */
  const logLoadingMore = ref(false);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const successMessage = ref<string | null>(null);
  const viewMode = ref<ViewMode>("dashboard");
  const forcePushPreferred = ref(false);
  /**
   * Set only while `forcePushPreferred` was switched on by the divergence probe
   * (not by a reset / rebase the user ran): the `@{upstream}` sha it judged
   * safe to overwrite. Drives re-validation and the explicit push lease.
   */
  const autoForcePushSha = ref<string | null>(null);
  let settingAutoForcePush = false;
  // Any other way of changing the preference makes it the user's own choice
  // (or turns it off): the auto record no longer applies.
  watch(
    forcePushPreferred,
    () => {
      if (!settingAutoForcePush) autoForcePushSha.value = null;
    },
    { flush: "sync" },
  );

  // ── Monorepo scope (v2.21.0) ────────────────────────────────────────────
  // Read-only: a scope that is never set, so every read (pathspecs, rev
  // counts, the hidden badge) sees the whole repo and its watch never fires.
  const readOnly = opts.readOnly;
  const activeScope: Ref<string | null> = readOnly
    ? ref<string | null>(null)
    : useWorkspaceScope().activeScope;
  const { settings } = useSettings();
  /** Total commits across all refs, ignoring scope. Drives the hidden badge. */
  const totalUnscopedCount = ref(0);
  /** Total commits across all refs touching the active scope sub-tree. */
  const scopedTotalCount = ref(0);

  /**
   * Number of commits hidden by the active scope.
   * Locked decision: unscopedTotal − scopedTotal (stable across pagination),
   * NOT scoped.length. Zero when no scope is active.
   */
  const hiddenCommitCount = computed(() =>
    activeScope.value
      ? Math.max(0, totalUnscopedCount.value - scopedTotalCount.value)
      : 0,
  );

  /**
   * Authoritative total commit count for the current log scope — the paging
   * ceiling. Scoped total when a monorepo scope is active, otherwise the
   * unscoped all-refs total. Drives `logHasMore` in all-refs mode where the
   * page length is unreliable (see loadLog).
   */
  function effectiveTotalCount(): number {
    return activeScope.value
      ? scopedTotalCount.value
      : totalUnscopedCount.value;
  }

  /** Refresh the unscoped + scoped rev counts for the hidden-commit badge. */
  async function loadRevCounts() {
    if (!folderPath.value) return;
    try {
      totalUnscopedCount.value = await getGitRevCount(
        folderPath.value,
        undefined,
        true,
      );
      scopedTotalCount.value = activeScope.value
        ? await getGitRevCount(
            folderPath.value,
            undefined,
            true,
            activeScope.value,
          )
        : totalUnscopedCount.value;
    } catch {
      // Non-fatal — the badge just won't update. Don't surface to the user.
    }
  }

  function forcePushKey(): string | null {
    const path = folderPath.value;
    const branch = status.value?.branch;
    if (!path || !branch) return null;
    return `gitwand:fpp:${path}:${branch}`;
  }

  // Read-only: no divergence probe, and the stored gitwand:fpp:* preference
  // is neither restored nor written.
  if (!readOnly) {
    // Persist forcePushPreferred to localStorage so it survives app reloads.
    // An auto-detected preference is stored as `auto:<sha>` so a restart keeps
    // the lease it was judged against; an explicit one stays "1".
    watch([forcePushPreferred, autoForcePushSha], ([val, sha]) => {
      const key = forcePushKey();
      if (!key) return;
      if (val) localStorage.setItem(key, sha ? `auto:${sha}` : "1");
      else localStorage.removeItem(key);
    });

    // Restore from localStorage when status (and thus branch) becomes known.
    watch(
      () => status.value?.branch,
      (branch) => {
        if (!branch) return;
        const key = forcePushKey();
        const stored = key ? localStorage.getItem(key) : null;
        const autoSha = stored?.startsWith("auto:") ? stored.slice(5) : null;
        settingAutoForcePush = true;
        try {
          forcePushPreferred.value = stored === "1" || !!autoSha;
          autoForcePushSha.value = autoSha || null;
        } finally {
          settingAutoForcePush = false;
        }
      },
    );

    // Diverged because local history was rewritten (a rebase from the CLI, a
    // flow that doesn't flag it…): prefer force push without relying on every
    // rewriting entry point to set the flag. The verdict is re-evaluated on every
    // status refresh — origin/<branch> can move under us (auto-fetch) and a
    // verdict about the old tip says nothing about the new one — and an
    // auto-detected preference is dropped as soon as the probe turns negative or
    // `@{upstream}` is no longer the sha it was judged against. Explicit
    // preferences (reset, rebase run in-app) are never revoked here.
    let forcePushProbeSeq = 0;
    watch(status, async (s) => {
      const seq = ++forcePushProbeSeq;
      const path = folderPath.value;
      if (!s || !path || !s.branch) return;
      const diverged = s.ahead > 0 && s.behind > 0;
      const startPreferred = forcePushPreferred.value;
      const startAutoSha = autoForcePushSha.value;
      // Nothing to judge or invalidate: not diverged and no auto record.
      if (!diverged && startAutoSha === null) return;
      const verdict = await evaluateAutoForcePush(path, s.branch, {
        preferred: startPreferred,
        autoSha: startAutoSha,
      });
      // The answer is only good for the exact repo / branch / divergence it was
      // asked about, and only if nothing newer or the user changed the state.
      const cur = status.value;
      if (
        seq !== forcePushProbeSeq ||
        folderPath.value !== path ||
        !cur ||
        cur.branch !== s.branch ||
        cur.ahead !== s.ahead ||
        cur.behind !== s.behind ||
        forcePushPreferred.value !== startPreferred ||
        autoForcePushSha.value !== startAutoSha
      ) {
        return;
      }
      settingAutoForcePush = true;
      try {
        if (verdict.action === "set") {
          if (diverged) {
            forcePushPreferred.value = true;
            autoForcePushSha.value = verdict.upstream;
          } else if (verdict.upstream !== startAutoSha) {
            // Not diverged: a "set" here would flip every plain ahead-only branch.
            // The only thing to do is drop a record for an upstream that moved.
            forcePushPreferred.value = false;
            autoForcePushSha.value = null;
          }
        } else if (verdict.action === "clear") {
          forcePushPreferred.value = false;
          autoForcePushSha.value = null;
        }
      } finally {
        settingAutoForcePush = false;
      }
    });
  }

  // Commit editor state
  const commitSummary = ref("");

  function getCommitSignatureDefault(): string {
    try {
      const raw = localStorage.getItem("gitwand-settings");
      if (raw) {
        const s = JSON.parse(raw);
        if (s.commitSignature === false) return "";
      }
    } catch {
      /* ignore */
    }
    return COMMIT_SIGNATURE;
  }

  const commitDescription = ref(getCommitSignatureDefault());
  /** The message as the AI wrote it. */
  const generatedMessage = ref({ subject: "", body: "" });
  const messageTyped = () =>
    isTypedMessage(commitSummary.value, commitDescription.value, [...(settings.value.commitTemplates ?? []), generatedMessage.value]);
  useTypedDraft(messageTyped);
  /** Fills the message from the AI. `translated`: it says what was there, still the user's if they typed it. */
  function setGeneratedMessage(subject: string, body: string, translated = false) {
    generatedMessage.value = translated && messageTyped() ? { subject: "", body: "" } : { subject, body };
    commitSummary.value = subject;
    commitDescription.value = body;
  }
  const isCommitting = ref(false);
  const isPushing = ref(false);
  const isPulling = ref(false);
  const lastCommitHash = ref<string | null>(null);

  // Branch state
  const branches = ref<GitBranch[]>([]);
  const branchesLoading = ref(false);
  const isSwitchingBranch = ref(false);
  const isMerging = ref(false);

  // Worktree state
  const worktrees = ref<WorktreeEntry[]>([]);
  const worktreeBranches = computed(() => {
    const set = new Set<string>();
    for (const wt of worktrees.value) {
      if (wt.branch && !wt.is_main) set.add(wt.branch);
    }
    return set;
  });

  // Commit diff state (for history view)
  const selectedCommitHash = ref<string | null>(null);
  const commitDiffs = ref<GitDiff[]>([]);
  /** The commit `commitDiffs` belong to: while a newly selected commit
   *  loads, the previous one's are still shown (#301 files lines by it). */
  const commitDiffsHash = ref<string | null>(null);
  /** The one way to set the commit diffs: the diffs and the commit they
   *  belong to move together, and only for the commit still selected.
   *  The workspace pane's `clearSelectedCommit` (src/workspace/useTreePaneRepo.ts)
   *  writes the same three refs by hand (kept out of the main chunk for its
   *  budget) and must follow if this grows a field. */
  function setCommitDiffs(hash: string | null, diffs: GitDiff[]) {
    if (hash !== null && selectedCommitHash.value !== hash) return;
    commitDiffs.value = diffs;
    commitDiffsHash.value = hash;
  }

  /**
   * Search-palette invalidation on active-repo change.
   *
   * `openRepo` / `closeRepo` already clear `branches` and `log`, but that
   * only covers code paths that go through those two functions. Any future
   * code path that mutates `folderPath` directly (or a hot-reload scenario
   * mid-session) would leave stale branches in the palette — the user
   * opens repo B and sees branches from repo A on Cmd/Ctrl+K (bug §B1).
   *
   * This watch is the single source of truth for "active repo changed →
   * forget the palette's source data". It fires for null↔path↔path
   * transitions. Not `immediate: true` — initial mount has nothing to
   * invalidate, and we don't want to clobber the very first hydration.
   */
  watch(folderPath, () => {
    branches.value = [];
    log.value = [];
    _logViewAnchor = null;
    // A page in flight for the previous repo must not land in this one, nor
    // its pending force carry over.
    _logGen++;
    _logForcePending = false;
    logLoadingMore.value = false;
  });

  /**
   * Monorepo scope changed → re-fetch the scoped log, status and rev counts.
   *
   * Shallow watch on the ref only — never `{ deep: true }` (perf rule: deep
   * tracking on reactive structures is exponential). `activeScope` is a plain
   * `Ref<string | null>`, so identity change is all we need to react to.
   */
  watch(activeScope, () => {
    if (!folderPath.value) return;
    void loadStatus(folderPath.value);
    void reloadLogForViewChange();
    void loadRevCounts();
  });

  /** Whether a repo is loaded. */
  const hasRepo = computed(() => !!folderPath.value && !!status.value);

  /** Branch display text. */
  const branchDisplay = computed(() => {
    if (!status.value) return "";
    const s = status.value;
    let text = s.branch;
    if (s.ahead > 0 || s.behind > 0) {
      const parts: string[] = [];
      if (s.ahead > 0) parts.push(`\u2191${s.ahead}`);
      if (s.behind > 0) parts.push(`\u2193${s.behind}`);
      text += ` ${parts.join(" ")}`;
    }
    return text;
  });

  /** Is the repo clean (no changes at all)? */
  /** Is the currently selected file in conflicted state? */
  const isSelectedFileConflicted = computed(() => {
    if (!selectedFilePath.value || !status.value) return false;
    return status.value.conflicted.includes(selectedFilePath.value);
  });

  /** Are there unresolved merge conflicts? */
  const hasConflicts = computed(() => {
    return (status.value?.conflicted.length ?? 0) > 0;
  });

  const isClean = computed(() => {
    if (!status.value) return true;
    const s = status.value;
    return (
      s.staged.length === 0 &&
      s.unstaged.length === 0 &&
      s.untracked.length === 0 &&
      s.conflicted.length === 0
    );
  });

  /** Flattened list of all changed files for the sidebar. */
  const allFiles = computed<RepoFileEntry[]>(() => {
    if (!status.value) return [];
    const s = status.value;
    const result: RepoFileEntry[] = [];

    for (const f of s.conflicted) {
      result.push({ path: f, status: "modified", section: "conflicted" });
    }
    for (const f of s.staged) {
      result.push({ path: f.path, status: f.status, section: "staged", oldPath: f.oldPath });
    }
    for (const f of s.unstaged) {
      result.push({ path: f.path, status: f.status, section: "unstaged", oldPath: f.oldPath });
    }
    for (const f of s.untracked) {
      result.push({ path: f, status: "added", section: "untracked" });
    }
    return result;
  });

  /**
   * Quick stats for the header and graph.
   *
   * v3.7.0 fix (finding #1, CRITICAL): the computation itself lives in the
   * pure `utils/repoStats.ts` module and is wrapped in a memoizing view
   * (`createRepoStatsMemo`) so a structurally identical recomputation (a
   * routine status poll that changed nothing) returns the SAME object
   * reference instead of a fresh literal. That reference stability is what
   * stops this `computed` from notifying its subscribers on a no-op poll --
   * previously every poll tick reassigned `status.value` to a brand-new
   * object, and the old body here always returned a fresh literal, so Vue's
   * `hasChanged(new, old)` was always true and every downstream `watch`
   * fired unconditionally every 2s (see `App.vue`'s staged-set watcher and
   * `docs/superpowers/plans/2026-08-19-v3.7.0-commit-review-review-fixes.md`,
   * Task 1, for the full trace).
   */
  const repoStatsMemo = createRepoStatsMemo();
  const repoStats = computed<RepoStats>(() => repoStatsMemo(status.value));

  /**
   * Primitive identity of the staged SET (paths + statuses), safe to `watch`
   * directly. Fires on files entering/leaving the index or changing status,
   * including unstage-A + stage-B which a bare staged COUNT misses. It cannot
   * see a content-only restage of an already-staged file: `git status` carries
   * no content hash. Consumers that need that must recompute at commit time.
   */
  const stagedFingerprint = computed(() => stagedFingerprintOf(status.value));

  /** How many commits ahead / behind the remote tracking branch. */
  const aheadCount = computed(() => status.value?.ahead ?? 0);
  const behindCount = computed(() => status.value?.behind ?? 0);
  const mainCommitCount = computed(() => status.value?.mainCommitCount ?? 1);
  /** Push remote when it differs from upstream (fork / triangular workflow). */
  const pushRemote = computed(() => status.value?.pushRemote ?? null);
  /** Commits ahead of the push remote (fork setup only). */
  const aheadPushCount = computed(() => status.value?.aheadPush ?? 0);

  /** Can we commit? (staged files + non-empty summary) */
  const canCommit = computed(() => {
    return (
      repoStats.value.staged > 0 &&
      commitSummary.value.trim().length > 0 &&
      !isCommitting.value
    );
  });

  /**
   * True when the current branch has no upstream configured (`@{u}`).
   * A push then must use `--set-upstream` to link it to the remote — whether
   * or not the branch already exists there. Drives the push command, NOT the
   * "Publish" UI (see `needsPublish`).
   */
  const needsUpstream = computed(() => {
    if (!status.value) return false;
    return !status.value.remote;
  });

  /**
   * True only when the branch has genuinely never been pushed — no upstream
   * AND no matching remote-tracking ref. This is what gates the "Publish"
   * banner/primary action. A branch that exists on the remote but lost its
   * tracking config (pushed without `-u`, `gh pr checkout`, fork checkout…)
   * is NOT "to publish": it shows normal ahead/behind and pushes with
   * `--set-upstream` under the hood.
   */
  const needsPublish = computed(() => {
    if (!status.value) return false;
    return !status.value.remote && !status.value.remoteBranchExists;
  });

  /**
   * Can we push?
   * - Yes when we have local commits ahead of the upstream.
   * - Yes when the branch has no upstream yet (first push publishes it).
   */
  const canPush = computed(() => {
    if (!status.value) return false;
    if (isPushing.value) return false;
    return status.value.ahead > 0 || needsPublish.value;
  });

  /** Can we pull? Enabled whenever a remote is configured. */
  const canPull = computed(() => {
    if (!status.value) return false;
    return !!status.value.remote && !isPulling.value;
  });

  /**
   * Load the status of a repo.
   */
  async function loadStatus(cwd: string) {
    try {
      // When a monorepo scope is active, scope the status to the sub-tree so
      // repoStats reflects only the scoped changes. None → libgit2 fast path.
      const read = await getGitStatus(cwd, activeScope.value ?? undefined);
      // Closed, or another repository opened meanwhile.
      if (folderPath.value === cwd) status.value = read;
    } catch (err: any) {
      if (folderPath.value !== cwd) return;
      error.value = `git status: ${err?.message ?? err}`;
    }
  }

  const isFetching = ref(false);
  // v3.10.0 — 0-100 while a user-initiated fetch streams progress over its
  // IPC channel; stays 0 for the silent background poll tick (full=false),
  // which passes no progress callback so the UI never flickers.
  const fetchPercent = ref(0);

  /**
   * Fetch from remote (background, non-blocking).
   * Updates tracking refs so ahead/behind counts become accurate.
   * Used by both manual user action and the consolidated useRepoPoller.
   */
  /**
   * @param full When true, also reload every cached collection (branches,
   *   stashes, worktrees) on top of status + log. Used by the manual "up to
   *   date" / sync click so one gesture refreshes the whole view. The 30s
   *   background poll leaves it false to stay off the hot path (per the perf
   *   invariants — no extra process spawns on the polling tick), and doubles
   *   as the signal to fetch silently rather than surface progress (v3.10.0).
   */
  async function fetchRemote(full = false) {
    // Skip fetch during merge operations to avoid git lock conflicts
    if (
      !folderPath.value ||
      isFetching.value ||
      isMerging.value ||
      hasConflicts.value
    )
      return;
    // F1 — Mode hors-ligne: short-circuit before hitting the IPC so we
    // can never hang on the 5-min NETWORK timeout when the link is dead.
    if (!(await requireOnline("fetch"))) return;
    isFetching.value = true;
    fetchPercent.value = 0;
    try {
      const fetched = await gitFetch(
        folderPath.value,
        // Clamp monotonically: parse_clone_progress's catch-all "info" branch
        // (remote summary lines, ref-update lines) reports percent 0, which
        // would otherwise yank the bar backward mid-fetch between the real
        // counting/compressing percentages and the final "done" event.
        full ? (p) => { fetchPercent.value = Math.max(fetchPercent.value, p.percent); } : undefined,
      );
      // Always refresh status after fetch attempt to get updated ahead/behind
      await loadStatus(folderPath.value);
      // v2.14 — Refresh log so clicking "Up to date" or periodic fetch
      // updates the Git Tree / History view with new remote commits.
      // Force when the fetch moved a ref: it moves remote-tracking refs
      // without moving local HEAD, so the canonical fast path would otherwise
      // keep stale origin/* labels. Not when it moved nothing — a forced
      // reload cuts the Git Tree back to the viewed depth and refills it,
      // which every 30 s made the scrollbar jump (#287).
      await loadLog(undefined, shouldForceLogAfterFetch(fetched, full));
      // Manual sync: refresh the rest of the cached view so a deleted/renamed
      // remote branch, a pruned ref, or a new tag surfaces without a reopen.
      if (full) {
        await Promise.all([loadBranches(), loadStashes(), loadWorktrees()]);
      }
    } catch (err) {
      console.warn("[GitWand] fetch failed:", err);
    } finally {
      isFetching.value = false;
      fetchPercent.value = 0;
    }
  }

  /**
   * Open a repository folder. A read-only instance does not fetch.
   */
  async function openRepo(path: string) {
    loading.value = true;
    error.value = null;
    folderPath.value = path;
    _refsSeen = null;

    // Reset previous repo state
    selectedCommitHash.value = null;
    setCommitDiffs(null, []);
    log.value = [];
    branches.value = []; // ← reset so the palette doesn't show stale branches from the previous repo
    selectedFilePath.value = null;
    diff.value = null;

    try {
      await loadStatus(path);
    } catch (err: any) {
      error.value = err?.message ?? err;
    } finally {
      loading.value = false;
    }

    // Background fetch then refresh status — awaited so UI updates before user interacts
    if (!readOnly) fetchRemote();
    loadWorktrees();
  }

  /**
   * Close the currently-open repository and reset all derived state so
   * the app returns to its empty/landing screen.
   *
   * This is called when the last repo tab is closed (see App.vue's
   * `activeTabId` watcher). Polling is stopped by useRepoPoller's
   * watch on repoFolderPath.
   */
  function closeRepo() {
    folderPath.value = null;
    _refsSeen = null;
    status.value = null;
    selectedFilePath.value = null;
    selectedFileStaged.value = false;
    diff.value = null;
    log.value = [];
    selectedCommitHash.value = null;
    setCommitDiffs(null, []);
    branches.value = [];
    worktrees.value = [];
    error.value = null;
    successMessage.value = null;
    // Don't reset commit draft / viewMode — keeping them lets the user
    // reopen a repo without losing their in-progress commit message and
    // keeps the default view (dashboard) they expect.
  }

  /**
   * Refresh status (e.g. after a commit or stage operation).
   * v2.14 — Now also refreshes the commit log so the Git Tree and History
   * views stay in sync with the repository state.
   */
  async function refresh(forceLog = false) {
    await refreshWith(forceLog, null);
  }

  /** `refresh`, with a refs fingerprint already read before it (see `loadLog`). */
  async function refreshWith(forceLog: boolean, refsFp: string | null) {
    if (!folderPath.value) return;
    await Promise.all([
      loadStatus(folderPath.value),
      loadLog(undefined, forceLog, false, refsFp),
    ]);
    // Also refresh diff if a file is selected
    if (selectedFilePath.value) {
      await loadDiff(selectedFilePath.value, selectedFileStaged.value);
    }
  }

  /**
   * Refresh after a watcher `head`/`refs` event. Such an event usually means
   * decorations changed, possibly below the first page a plain refresh
   * compares, so it forces the log (#266) — unless the refs fingerprint is
   * the one the last forced reload saw: then the log cannot have changed (a
   * second event batch for one `git branch`, an in-app action that already
   * reloaded it, a Time Machine snapshot ref), and a forced reload would only
   * restart the full-history prefetch for nothing. Status is still reloaded:
   * an action that forced only the log (deleting a remote branch) leaves the
   * upstream and ahead/behind to this event.
   */
  async function refreshOnRefsEvent() {
    const repo = folderPath.value;
    if (!repo) return;
    // Pages started after this point read refs at least as new as `fp`.
    const pagesBeforeRead = _pageSeq;
    let fp: string | null = null;
    try {
      fp = await getGitRefsFingerprint(repo);
    } catch {
      // Unknown: reload, as before.
    }
    if (folderPath.value !== repo) return;
    if (
      fp !== null &&
      _logLoadsInFlight === 0 &&
      _refsSeen?.repo === repo &&
      _refsSeen.fp === fp
    ) {
      // A scroll or prefetch page still in flight may have been read with
      // refs that have moved and come back since: fetch it again.
      refetchPageInFlight(pagesBeforeRead);
      await loadStatus(repo);
      if (selectedFilePath.value) await loadDiff(selectedFilePath.value, selectedFileStaged.value);
      return;
    }
    // Read before the log that follows: loadLog can use it as its own.
    await refreshWith(true, fp);
  }

  /**
   * Select a file and load its diff.
   */
  async function selectFile(path: string, staged: boolean = false) {
    selectedFilePath.value = path;
    selectedFileStaged.value = staged;
    await loadDiff(path, staged);
  }

  /** The side `diff` was read from. */
  let shownStaged = false;

  /**
   * Load diff for a file.
   */
  async function loadDiff(path: string, staged: boolean) {
    if (!folderPath.value) return;
    try {
      const read = await getGitDiff(folderPath.value, path, staged);
      diff.value = read;
      shownStaged = staged;
    } catch (err: any) {
      // Read again in vain (a disk that went away): a hunk may be open in it.
      if (diff.value?.path === path && shownStaged === staged) return;
      // No diff (new file, etc.) — show empty
      diff.value = { path, hunks: [] };
      shownStaged = staged;
    }
  }

  /**
   * Load the commit log. Honors `logScope` (current branch vs all refs)
   * and `logAuthorFilter` (all authors vs current user only).
   */
  // Page size used for both initial load and subsequent pages.
  const LOG_PAGE = 100;

  // ── Full-history background prefetch + per-repo session cache ────────────
  // The graph anchors every branch on main/master and wants a smooth
  // scroll-to-root, so instead of a bounded trunk seek we lazily page the whole
  // history in the background (idle-scheduled, cancellable) and cache it per
  // repo. Re-opening the repo restores the full log instantly.
  //
  // Only the canonical view (all refs, all authors, no monorepo scope) is
  // prefetched/cached — filtered views stay on-demand.
  const LOG_CACHE = new Map<string, GitLogEntry[]>();
  const BG_PAGE = 500; // larger background page → fewer layout recomputes
  // Ceiling on the automatic background prefetch. Beyond this the graph stays
  // usable and scroll-loading still reaches older history on demand — we just
  // stop eagerly pulling the whole DAG into memory / re-laying it out. A log
  // capped here is NOT cached as complete, so `logHasMore` stays true and
  // scroll pagination continues past the ceiling.
  const PREFETCH_CEILING = 5000;
  let _prefetchToken = 0;
  // Bumped whenever the log *view* changes (branch/author filter, monorepo
  // scope). An in-flight page fetched for the previous view must not land in
  // the new one, so loadLog/loadMoreLog drop results whose epoch is stale.
  let _logViewEpoch = 0;
  // Bumped whenever `log.value` is replaced wholesale (view change, or a
  // loadLog that takes fresh entries). An in-flight loadMoreLog computed its
  // `--skip` offset against the old log: appending its page onto the new one
  // would leave a gap that prefetchAllPages then caches (#266). It drops its
  // page when this moved.
  let _logGen = 0;
  // Bumped at each loadLog entry: only the latest request may apply its result.
  let _logRequest = 0;
  // Set by a forced loadLog until a request applies; a superseded forced
  // reload thus hands its force to the request that supersedes it.
  let _logForcePending = false;
  // Refs fingerprint (`getGitRefsFingerprint`) read before the last forced
  // reload that replaced the log (`recordRefs`): the log shows exactly those
  // refs. Any other replacement of the log forgets it (`replaceLog`), and a
  // superseded or failed forced reload records nothing. A watcher
  // refs/head event that finds the same fingerprint has nothing to reload
  // (`refreshOnRefsEvent`).
  let _refsSeen: { repo: string; fp: string } | null = null;
  // loadLog calls running. One started before an event may apply rows read
  // with refs the event's fingerprint no longer shows (a checkout and back):
  // an event never skips while one runs (`refreshOnRefsEvent`).
  let _logLoadsInFlight = 0;
  // Scroll/prefetch pages started so far, and the latest one's number and
  // size: `refetchPageInFlight` refetches it at the same size, and only when
  // it started before the fingerprint it is judged against was read.
  let _pageSeq = 0;
  let _pageInFlight = { seq: 0, size: LOG_PAGE };

  /**
   * The log just took changed rows: a ref may have moved, and the Git Tree
   * resolves its labels against `branches` too. Reload them — only when they
   * were already loaded (the list is lazy) — so the poller path, which never
   * calls loadBranches itself, doesn't leave stale labels (#266).
   */
  function refreshLoadedBranches() {
    if (branches.value.length > 0) void loadBranches();
  }

  /**
   * A forced reload replaced the log with rows read after `fp` was; `null`
   * (no fingerprint) leaves nothing recorded, never an older one.
   */
  function recordRefs(repo: string, fp: string | null) {
    _refsSeen = fp === null ? null : { repo, fp };
  }

  /**
   * Drop a scroll or prefetch page still in flight (read with refs that may
   * no longer hold) and fetch it again at the same offset. Without the new
   * request, the list components, which ask for a page only when the log's
   * length changes, would never ask again in a filtered view or past the
   * prefetch ceiling.
   */
  function refetchPageInFlight(startedBy = Infinity) {
    if (!logLoadingMore.value || _pageInFlight.seq > startedBy) return;
    _logGen++; // the dropped page's `finally` no longer owns the flag
    logLoadingMore.value = false;
    void loadMoreLog(_pageInFlight.size);
  }

  /**
   * Replace the whole log and invalidate in-flight pagination against the old
   * one. Forgets the recorded refs: the new rows may show other refs than the
   * record (a forced reload records its own right after).
   */
  function replaceLog(entries: GitLogEntry[]) {
    _refsSeen = null;
    _logGen++;
    _prefetchToken++;
    logLoadingMore.value = false;
    log.value = entries;
  }

  /**
   * True when `held` starts with exactly the rows of `fresh`: same hash and
   * same decoration (`%D`) at every position of the fresh page. O(page).
   */
  function samePageDecorations(held: GitLogEntry[], fresh: GitLogEntry[]): boolean {
    if (held.length < fresh.length) return false;
    for (let i = 0; i < fresh.length; i++) {
      if (held[i].hashFull !== fresh[i].hashFull || held[i].refs !== fresh[i].refs) return false;
    }
    return true;
  }
  // Hash of the deepest row the graph currently shows (reported on scroll).
  // A forced reload keeps the log at least this deep so it doesn't shrink
  // under a user who scrolled far down; otherwise it fetches the first page
  // only and lets the background prefetch refill the rest.
  let _logViewAnchor: string | null = null;

  function setLogViewAnchor(hash: string | null) {
    _logViewAnchor = hash;
  }

  /** Rows a forced reload must refetch up front: the viewed depth plus a page of margin. */
  function forcedReloadDepth(): number {
    const viewed = _logViewAnchor
      ? log.value.findIndex((e) => e.hashFull === _logViewAnchor) + 1
      : 0;
    return Math.max(LOG_PAGE, Math.min(log.value.length, viewed + LOG_PAGE));
  }

  function isCanonicalLogView(): boolean {
    return (
      logBranchFilter.value === "all" &&
      logAuthorFilter.value === "all" &&
      !activeScope.value
    );
  }

  /**
   * Lazily page the rest of the history in the background, appending as it
   * goes, then cache the complete log. Cancels if the repo changes, the view
   * leaves canonical, or a newer prefetch supersedes this one.
   */
  async function prefetchAllPages() {
    if (!isCanonicalLogView()) return;
    const token = ++_prefetchToken;
    const repo = folderPath.value;
    if (!repo) return;
    const live = () =>
      folderPath.value === repo &&
      token === _prefetchToken &&
      isCanonicalLogView();
    while (live() && logHasMore.value && log.value.length < PREFETCH_CEILING) {
      await whenIdle();
      if (!live()) return;
      await loadMoreLog(BG_PAGE);
    }
    // Cache only a fully-paged log (reached the end before the ceiling). A
    // ceiling-capped log keeps `logHasMore` true and is left uncached so
    // scroll-loading can still fetch the rest.
    if (live() && !logHasMore.value) {
      LOG_CACHE.set(repo, log.value.slice());
    }
  }

  /**
   * @param force When true, bypass the canonical fast-paths (the in-memory
   *   keep and the `LOG_CACHE` restore) and refetch fresh. Those fast paths
   *   already compare the fresh first page by hash and decoration, so a ref
   *   moving within that page is caught without `force` (#266); `force` still
   *   matters for changes they can't see from one page (a ref moving deeper in
   *   history). Refetches only down to what the user is viewing (see
   *   `forcedReloadDepth`) — not the whole prefetched history — and the
   *   background prefetch refills the rest.
   * @param viewChanged True when the filter/scope just changed: fetch only the
   *   first page (the current depth belongs to the old view — up to the whole
   *   prefetched history) and never keep the old view's entries.
   * @param refsFpBefore A refs fingerprint the caller read just before this
   *   call, used instead of reading one again (`refreshOnRefsEvent`).
   */
  async function loadLog(
    count?: number,
    force = false,
    viewChanged = false,
    refsFpBefore: string | null = null,
  ) {
    if (!folderPath.value) return;
    const epoch = _logViewEpoch;
    // Captured before the awaits: a repo switch while this fetch is in flight
    // must not apply (or invalidate the cache of) the new repo with this result.
    const repo = folderPath.value;
    // Concurrent loadLog calls (poller + watcher) carry no ordering: an older
    // result landing after a newer one would reinstate stale decorations.
    const req = ++_logRequest;
    if (force) _logForcePending = true;
    const current = () =>
      req === _logRequest && epoch === _logViewEpoch && folderPath.value === repo;
    _logLoadsInFlight++;
    try {
      // A forced reload (or one inheriting a force) records the refs it saw,
      // read BEFORE the log so the log is at least as new as the fingerprint.
      // Known gap: a ref that moves and comes back between that read and the
      // log's (two checkouts within milliseconds) leaves the log showing the
      // intermediate state with the original fingerprint recorded, so the
      // events for both moves are skipped. Reading again after the log cannot
      // see it either; the next real ref move or manual refresh corrects it.
      let refsFp: string | null = null;
      if (_logForcePending) {
        refsFp = refsFpBefore;
        if (refsFp === null) {
          try {
            refsFp = await getGitRefsFingerprint(repo);
          } catch {
            // No fingerprint: the next refs event reloads, as before.
          }
        }
      }
      const authorEmail =
        logAuthorFilter.value === "mine"
          ? (currentGitUser.value?.email ?? "")
          : undefined;
      const isCurrentBranchOnly = logBranchFilter.value === "current";
      const isCanon = isCanonicalLogView();
      // Canonical view is backed by the cache + background prefetch, so a poll
      // only needs a cheap first-page probe to detect HEAD movement. Filtered
      // views reload at least what's visible so polling doesn't collapse a
      // paginated log back to page 1.
      const pageSize = viewChanged
        ? LOG_PAGE
        : isCanon
        ? force
          ? forcedReloadDepth()
          : LOG_PAGE
        : (count ?? Math.max(LOG_PAGE, log.value.length));
      const entries = await getGitLog(
        repo,
        pageSize,
        !isCurrentBranchOnly, // all refs (false when branch-only)
        authorEmail,
        0,
        isCurrentBranchOnly ? (status.value?.branch ?? undefined) : undefined,
        activeScope.value ?? undefined, // pathspec (monorepo scope)
      );
      // Refresh the hidden-commit badge counts alongside the scoped log.
      await loadRevCounts();
      // A newer view change, a repo switch or a newer loadLog superseded this
      // fetch — its result is stale.
      if (!current()) return;
      // A superseded forced reload hands its force to whichever request
      // applies, so concurrent calls never lose it.
      const forced = force || _logForcePending;
      _logForcePending = false;

      if (isCanon) {
        const cached = LOG_CACHE.get(repo);
        // The fast paths compare the fresh first page against what they would
        // keep, hashes AND decorations (#266): a ref moving without the top
        // commit changing (reset main onto origin/main, a new branch on an
        // existing commit, checkout of a previous branch) must not be kept.
        const haveSamePage =
          !forced &&
          !viewChanged &&
          samePageDecorations(log.value, entries);
        if (haveSamePage) {
          // Poll while we already hold this page (or the full log / an in-flight
          // prefetch) and nothing in it moved — keep it, don't collapse. Resume
          // the prefetch if it was interrupted.
          if (logHasMore.value) void prefetchAllPages();
        } else if (
          !forced &&
          cached &&
          samePageDecorations(cached, entries)
        ) {
          // Nothing moved since we cached the full history — restore instantly.
          replaceLog(cached);
          logHasMore.value = false;
        } else {
          // Fresh repo, HEAD moved, or a ref/decoration change: drop the stale
          // cache and show fresh entries. The background prefetch below
          // re-caches the full history with current decorations.
          LOG_CACHE.delete(repo);
          let fresh = entries;
          // A non-forced reload only probed one page. If the user scrolled
          // deeper, refetch down to what they're viewing — as a forced reload
          // would — so the graph doesn't shrink under them. Only on an actual
          // change, never on an idle poll.
          const depth = forcedReloadDepth();
          if (!viewChanged && depth > pageSize) {
            fresh = await getGitLog(repo, depth, true, undefined, 0);
            if (!current()) {
              // Superseded meanwhile: the newer request decides, keeping the force.
              if (forced) _logForcePending = true;
              return;
            }
          }
          replaceLog(fresh);
          if (forced) recordRefs(repo, refsFp);
          logHasMore.value = log.value.length < effectiveTotalCount();
          void prefetchAllPages();
          if (!viewChanged) refreshLoadedBranches();
        }
      } else {
        // A forced reload consumed in a filtered view still means refs may
        // have moved anywhere: the canonical view's cached history is stale.
        if (forced) LOG_CACHE.delete(repo);
        // Same rows as held (an idle poll): keep the array so an in-flight
        // scroll page, fetched at a still-valid offset, isn't dropped.
        const unchanged =
          !viewChanged &&
          log.value.length === entries.length &&
          samePageDecorations(log.value, entries);
        if (!unchanged) {
          replaceLog(entries);
          if (!viewChanged) refreshLoadedBranches();
        }
        if (forced) recordRefs(repo, refsFp);
        // hasMore: in branch-only mode a full page is exactly `pageSize`. In
        // all-refs mode the backend appends stash start-points and filters the
        // `index on`/`untracked files on` pseudo-commits, so a full page returns
        // FEWER than `pageSize` — `entries.length >= pageSize` would wrongly read
        // false and kill infinite scroll. Use the authoritative rev-count there.
        logHasMore.value = isCurrentBranchOnly
          ? entries.length >= pageSize
          : log.value.length < effectiveTotalCount();
        // Same rows, recorded as showing the current refs: a scroll page still
        // in flight was read with older ones and is fetched again.
        if (unchanged && forced) refetchPageInFlight();
      }
      // If a commit was selected but its diffs were lost, reload them
      if (selectedCommitHash.value && commitDiffs.value.length === 0) {
        const hash = selectedCommitHash.value;
        setCommitDiffs(hash, await getGitShow(folderPath.value, hash));
      }
    } catch (err: any) {
      error.value = `git log: ${err?.message ?? err}`;
    } finally {
      _logLoadsInFlight--;
    }
  }

  /**
   * Append the next page of commits to the log.
   * Called when the CommitLog scroll list emits `load-more`.
   */
  async function loadMoreLog(pageSize: number = LOG_PAGE) {
    if (!folderPath.value || !logHasMore.value || logLoadingMore.value) return;
    logLoadingMore.value = true;
    _pageInFlight = { seq: ++_pageSeq, size: pageSize };
    const epoch = _logViewEpoch;
    const gen = _logGen;
    try {
      const authorEmail =
        logAuthorFilter.value === "mine"
          ? (currentGitUser.value?.email ?? "")
          : undefined;
      const offset = log.value.length;
      const isCurrentBranchOnly = logBranchFilter.value === "current";
      const next = await getGitLog(
        folderPath.value,
        pageSize,
        !isCurrentBranchOnly,
        authorEmail,
        offset,
        isCurrentBranchOnly ? (status.value?.branch ?? undefined) : undefined,
        activeScope.value ?? undefined,
      );
      // The view changed while this page was in flight — it belongs to the
      // old filter/scope, don't append it to the new log. Same when the log was
      // replaced meanwhile: the page was fetched at the old log's `--skip`
      // offset, so appending it would leave a gap (#266).
      if (epoch !== _logViewEpoch || gen !== _logGen) return;
      // Dedupe: in all-refs mode the `--skip` offset counts filtered-out stash
      // pseudo-commits, so consecutive pages can overlap by a few commits.
      // Drop any hash we already have before appending.
      const seen = new Set(log.value.map((e) => e.hashFull));
      const added = next.filter((e) => !seen.has(e.hashFull));
      if (added.length > 0) {
        log.value = [...log.value, ...added];
      }
      // Stop when a page adds nothing new (end of history, guards against an
      // offset-drift infinite loop) or once we've reached the total. Branch-only
      // mode has no stash pollution, so a short page also means the end.
      logHasMore.value =
        added.length > 0 &&
        (isCurrentBranchOnly
          ? next.length >= pageSize
          : log.value.length < effectiveTotalCount());
    } catch (err: any) {
      error.value = `git log (page): ${err?.message ?? err}`;
    } finally {
      // A view change or log replacement already reset the flag; don't clear
      // a newer page's.
      if (epoch === _logViewEpoch && gen === _logGen) logLoadingMore.value = false;
    }
  }

  async function setLogBranchFilter(filter: "all" | "current") {
    if (logBranchFilter.value === filter) return;
    logBranchFilter.value = filter;
    await reloadLogForViewChange();
  }

  /**
   * Reload the log after the filter/scope changed. Cancels the canonical
   * background prefetch and invalidates in-flight pages, then fetches the
   * first page of the new view (or restores the cached full log when back on
   * the canonical view).
   */
  async function reloadLogForViewChange() {
    _logViewEpoch++;
    _logGen++;
    _prefetchToken++;
    _logViewAnchor = null;
    logLoadingMore.value = false;
    await loadLog(undefined, false, true);
  }

  /**
   * Toggle the author filter between "all" and "mine" and reload the log.
   * Fetches the current git user the first time "mine" is requested.
   */
  async function setLogAuthorFilter(filter: "all" | "mine") {
    if (logAuthorFilter.value === filter) return;
    if (filter === "mine" && !currentGitUser.value && folderPath.value) {
      currentGitUser.value = await getGitUser(folderPath.value);
    }
    logAuthorFilter.value = filter;
    await reloadLogForViewChange();
  }

  /**
   * Select a commit and load its diffs.
   */
  async function selectCommit(hash: string) {
    if (!folderPath.value) return;
    selectedCommitHash.value = hash;
    try {
      const diffs = await getGitShow(folderPath.value, hash);
      // Stashes are pushed with --include-untracked: those files live in the
      // stash commit's 3rd parent, which `git show --first-parent` never sees.
      if (stashes.value.some((s) => s.hash === hash)) {
        try {
          diffs.push(...(await getGitShow(folderPath.value, `${hash}^3`)));
        } catch {
          // No untracked part in this stash.
        }
      }
      setCommitDiffs(hash, diffs);
    } catch (err: any) {
      // A commit the user has since left must not wipe the one shown now.
      if (selectedCommitHash.value !== hash) return;
      setCommitDiffs(hash, []);
      error.value = `git show: ${err?.message ?? err}`;
    }
  }

  // ─── Staging operations ─────────────────────────────────

  /**
   * Stage specific files.
   */
  async function stageFiles(paths: string[]) {
    if (!folderPath.value) return;
    try {
      await gitStage(folderPath.value, paths);
      await refresh();
    } catch (err: any) {
      error.value = `git add: ${err?.message ?? err}`;
    }
  }

  /**
   * Stage all unstaged + untracked files.
   */
  async function stageAll() {
    if (!folderPath.value || !status.value) return;
    const paths = [
      ...status.value.unstaged.map((f) => f.path),
      ...status.value.untracked,
    ];
    if (paths.length === 0) return;
    await stageFiles(paths);
  }

  /**
   * Unstage specific files.
   */
  async function unstageFiles(paths: string[]) {
    if (!folderPath.value) return;
    try {
      await gitUnstage(folderPath.value, paths);
      await refresh();
    } catch (err: any) {
      error.value = `git reset: ${err?.message ?? err}`;
    }
  }

  /**
   * Unstage all staged files.
   */
  async function unstageAll() {
    if (!folderPath.value || !status.value) return;
    const paths = status.value.staged.map((f) => f.path);
    if (paths.length === 0) return;
    await unstageFiles(paths);
  }

  /**
   * Stage a partial diff patch (hunk/line level).
   */
  async function stagePatch(patch: string) {
    if (!folderPath.value) return;
    try {
      await gitStagePatch(folderPath.value, patch);
      await refresh();
    } catch (err: any) {
      error.value = `git apply: ${err?.message ?? err}`;
    }
  }

  /**
   * Unstage a partial diff patch (hunk/line level).
   */
  async function unstagePatch(patch: string) {
    if (!folderPath.value) return;
    try {
      await gitUnstagePatch(folderPath.value, patch);
      await refresh();
    } catch (err: any) {
      error.value = `git apply --reverse: ${err?.message ?? err}`;
    }
  }

  // ─── Commit ─────────────────────────────────────────────

  /**
   * Commit staged changes with the current message.
   */
  async function commit(trailers = "") {
    const cwd = folderPath.value;
    if (!cwd || !canCommit.value) return;
    isCommitting.value = true;
    try {
      const desc = commitDescription.value.trim();
      let fullMessage = desc
        ? `${commitSummary.value.trim()}\n\n${desc}`
        : commitSummary.value.trim();
      // Append trailers (Signed-off-by, Reviewed-by…) as a separate paragraph.
      // git trailer convention: one blank line before the trailer block.
      const trailerBlock = trailers.trim();
      if (trailerBlock) fullMessage += `\n\n${trailerBlock}`;
      const hash = await gitCommit(cwd, fullMessage, await commitIdentityFor(cwd));
      lastCommitHash.value = hash;
      commitSummary.value = "";
      commitDescription.value = getCommitSignatureDefault();
      // Clear the diff viewer: the committed file is no longer in the
      // working tree, so keeping it selected would show a stale/empty diff.
      selectedFilePath.value = null;
      selectedFileStaged.value = false;
      diff.value = null;
      await refresh();
    } catch (err: any) {
      error.value = `commit: ${err?.message ?? err}`;
    } finally {
      isCommitting.value = false;
    }
  }

  /**
   * Amend the HEAD commit message (only works on unpushed HEAD).
   */
  async function amendCommit(summary: string, description: string) {
    if (!folderPath.value) return;
    const fullMessage = description.trim()
      ? `${summary.trim()}\n\n${description.trim()}`
      : summary.trim();
    try {
      await gitAmendCommit(folderPath.value, fullMessage);
      // Reset the diff viewer — the amended file(s) are no longer in the
      // working tree, so the previously selected diff would be stale.
      selectedFilePath.value = null;
      selectedFileStaged.value = false;
      diff.value = null;
      // Force: amending rewrites HEAD, which may not be the log's top commit.
      await refresh(true);
    } catch (err: any) {
      error.value = `amend: ${err?.message ?? err}`;
    }
  }

  // ─── Push / Pull ────────────────────────────────────────

  /**
   * True when a push failed because the remote rejected a *create* for a ref
   * that already exists there — the "cannot lock ref …: reference already
   * exists" case that happens on a --set-upstream push with no local tracking
   * ref. Matches git's English rejection text, which is stable across versions.
   */
  /** An error a push reported (raw, or one of its localized refusals). */
  function isPushError(message: string | null): boolean {
    if (!message) return false;
    return (
      message.startsWith("push: ") ||
      message.startsWith(t("header.forcePushRemoteMoved")) ||
      message.startsWith(t("header.forcePushUnmapped")) ||
      message.startsWith(t("header.pushToAddress"))
    );
  }

  function isRefAlreadyExistsError(message: string): boolean {
    return /reference already exists/i.test(message);
  }

  /**
   * `decidedLeaseSha`: for a force push, the remote tip the user was shown
   * when they chose to force push (`forcePushTarget`), or `null` when that
   * decision found none to lease. It wins over the auto-detected one, which
   * only applies when it is `undefined` (no decision made).
   */
  async function push(force: boolean = false, decidedLeaseSha?: string | null) {
    if (!folderPath.value) return;
    if (!(await requireOnline("push"))) return;
    isPushing.value = true;
    try {
      // If the current branch has no upstream, push it with --set-upstream —
      // this covers both a genuine first publish and a branch that exists on
      // the remote but lost its tracking config.
      const publish = needsUpstream.value;
      // No upstream because the branch is linked to an address (a fork's):
      // publishing would send it to origin instead, and link it there.
      const cwd = folderPath.value;
      if (publish && !(await linkedToRemotes(cwd))) {
        if (folderPath.value === cwd) error.value = t("header.pushToAddress");
        return;
      }
      if (folderPath.value !== cwd) return;
      // A force push leases the remote tip it was judged against (by the user,
      // or by the divergence probe), so it is refused if the remote moved since.
      // `undefined`: no decision was made, the auto-detected lease applies
      // (never on a publish, which pushes to `origin HEAD`, not `@{push}`).
      // `null`: decided, with no lease (the backend falls back).
      const leaseSha = !force
        ? null
        : decidedLeaseSha !== undefined
          ? decidedLeaseSha
          : publish
            ? null
            : autoForcePushSha.value;
      const leaseBranch = status.value?.branch;
      const lease = leaseSha && leaseBranch ? { branch: leaseBranch, sha: leaseSha } : undefined;
      let result = await gitPush(folderPath.value, publish, force, lease);
      // A --set-upstream push with no local remote-tracking ref sends a *create*
      // command (old-oid 0000…). If the branch actually exists on the remote
      // (pushed from another machine, tracking ref pruned, `gh pr checkout`…),
      // the remote rejects it: "cannot lock ref …: reference already exists".
      // `remoteBranchExists` only sees local refs, so we can't predict this.
      // Recover: fetch to populate the tracking ref, then retry once — git now
      // computes the real old-oid and sends an *update* (still fast-forward-
      // guarded, so a diverged branch is safely rejected, never clobbered).
      if (!result.success && publish && isRefAlreadyExistsError(result.message)) {
        await gitFetch(folderPath.value);
        result = await gitPush(folderPath.value, true, force, lease);
      }
      if (!result.success) {
        // The plain-words reason, plus git's own rejection line, which says
        // which ref moved (or that it is gone).
        error.value =
          force && isForcePushRemoteMoved(result.message)
            ? `${t("header.forcePushRemoteMoved")} (${forcePushRejectionLine(result.message)})`
            : `push: ${result.message}`;
      } else {
        successMessage.value = "push-done";
        forcePushPreferred.value = false;
        // A previous push's refusal no longer holds: drop its banner (and
        // only that kind of error, not an unrelated one).
        if (isPushError(error.value)) error.value = null;
      }
      // Force: push advances origin/<branch> but not local HEAD, so the log's
      // remote label must be re-pulled to move off the pre-push commit.
      await refresh(true);
      // Publishing sets the branch upstream — reload branches so consumers
      // (e.g. the PR-create publish guard) see the new tracking state.
      await loadBranches();
    } catch (err: any) {
      const message = String(err?.message ?? err);
      // The backend's UNMAPPED_PUSH_DEST refusal (ops.rs), in the user's language.
      error.value = message.includes("the remote branch this push updates cannot be read")
        ? t("header.forcePushUnmapped")
        : `push: ${message}`;
    } finally {
      isPushing.value = false;
    }
  }

  async function pull(rebase: boolean = false, autostash: boolean = false) {
    if (!folderPath.value) return;
    if (!(await requireOnline("pull"))) return;
    isPulling.value = true;
    let probeAutostash = false;
    try {
      // Fetch all branches first (updates origin/master, etc.)
      await gitFetch(folderPath.value);
      const result = await gitPull(folderPath.value, rebase ? "rebase" : "merge", autostash);
      if (!result.success) {
        error.value = `pull: ${result.message}`;
      } else {
        // Show success feedback
        const msg = (result.message || "").trim();
        if (
          msg.includes("Already up to date") ||
          msg.includes("Already up-to-date")
        ) {
          successMessage.value = "already-up-to-date";
        } else {
          successMessage.value = "sync-done";
        }
        forcePushPreferred.value = false;
        probeAutostash = autostash;
        // The user chose to update — an earlier "continue on local branch"
        // mute for this branch is obsolete, re-enable its prompt.
        if (status.value?.branch) {
          clearUpdatePromptSkip(folderPath.value, status.value.branch);
        }
      }
    } catch (err: any) {
      error.value = `pull: ${err?.message ?? err}`;
    } finally {
      isPulling.value = false;
      // Force: a pull updates remote-tracking refs and may fast-forward without
      // the fast path noticing the decoration change.
      await refresh(true);
      if (probeAutostash) await settleAutostash();
    }
  }

  /**
   * `git pull --autostash` exits 0 even when re-applying the parked WIP hit
   * conflicts, so a plain success check reports "Sync completed" over a tree
   * full of markers. A conflicted file with NO merge/rebase in progress can
   * only come from an autostash apply, which is how we tell the two apart
   * without grepping git's (localized) output.
   *
   * A rebase still in progress is NOT an error: git holds the autostash in
   * .git/rebase-merge/autostash and applies it itself on `rebase --continue`
   * or `--abort`. We only tell the user their WIP is parked.
   */
  async function settleAutostash() {
    if (!folderPath.value) return;
    const st = await gitRepoState(folderPath.value).catch(() => null);
    if (!st) return;
    if (st.state === "rebase" || st.state === "rebase_interactive" || st.state === "merge") {
      successMessage.value = "autostash-parked";
      return;
    }
    if ((status.value?.conflicted.length ?? 0) > 0) {
      successMessage.value = null;
      error.value = t("header.pullAutostashConflict");
      viewMode.value = "changes";
    }
  }

  /**
   * Post-checkout "Update branch": stash-if-dirty → pull → pop.
   *
   * - `"ff-only"` — the prompt for a behind-only branch (behind > 0, ahead == 0).
   *   `--ff-only` fetches and fast-forwards atomically and refuses anything
   *   non-fast-forward, so a stale ahead/behind status (race since the last
   *   fetch) degrades into a clean error, never a merge.
   * - `"rebase"` — the prompt for a branch whose upstream was rewritten and
   *   that has no commits of its own (`isUpstreamRewriteOnly`, #223).
   *   `pull --rebase` uses the fork-point, so it drops the old upstream commits
   *   and lands exactly on the rewritten branch; a merge would conflict.
   *
   * Returns:
   * - "ok"           — branch updated (WIP restored if it was stashed)
   * - "pop-conflict" — branch updated but the stash pop hit conflicts; git
   *                    keeps the stash and leaves markers in the tree
   * - "failed"       — nothing changed (WIP restored if it was stashed);
   *                    `message` carries the raw git error for the caller
   *                    to surface
   */
  async function updateBranchToUpstream(mode: "ff-only" | "rebase" = "ff-only"): Promise<{
    status: "ok" | "pop-conflict" | "failed";
    message?: string;
  }> {
    if (!folderPath.value) return { status: "failed" };
    if (!(await requireOnline("pull"))) return { status: "failed" };
    isPulling.value = true;
    const s = status.value;
    const dirty = !isClean.value;
    try {
      if (dirty) await gitStash(folderPath.value, "GitWand: update branch");
      const result = await gitPull(folderPath.value, mode);
      if (!result.success) {
        // The tree hasn't moved — the pop applies cleanly, restoring the WIP.
        if (dirty) await gitStashPop(folderPath.value).catch(() => {});
        return { status: "failed", message: result.message };
      }
      if (dirty) {
        try {
          await gitStashPop(folderPath.value);
        } catch {
          // Pop conflict: git keeps the stash and leaves conflict markers.
          return { status: "pop-conflict" };
        }
      }
      successMessage.value = "sync-done";
      if (s?.branch) clearUpdatePromptSkip(folderPath.value, s.branch);
      return { status: "ok" };
    } catch (err: any) {
      return { status: "failed", message: `${err?.message ?? err}` };
    } finally {
      isPulling.value = false;
      // Force: an ff moves refs without the fast path noticing — same as pull().
      await refresh(true);
    }
  }

  // ─── Merge ──────────────────────────────────────────────

  async function mergeBranch(branchName: string, noFf: boolean = false) {
    if (!folderPath.value || !branchName) return;
    isMerging.value = true;
    try {
      const result = await gitMerge(folderPath.value, branchName, noFf);
      // Force: a fast-forward merge moves refs without a new merge commit.
      await refresh(true);

      // Detect conflicts from both the server response and the git status
      const hasConflictedFiles =
        status.value && status.value.conflicted.length > 0;
      const serverSaysConflicts = result.conflicts === true;

      if (hasConflictedFiles) {
        // Conflicts found in status → switch to changes view and select first conflict
        viewMode.value = "changes";
        await selectFile(status.value!.conflicted[0], false);
      } else if (serverSaysConflicts) {
        // Server detected conflicts but status didn't catch them yet — reload status and retry
        if (folderPath.value) {
          await loadStatus(folderPath.value);
        }
        if (status.value && status.value.conflicted.length > 0) {
          viewMode.value = "changes";
          await selectFile(status.value.conflicted[0], false);
        } else {
          // Fallback: still show changes view so user can see the state
          viewMode.value = "changes";
          error.value = `merge: ${result.message || "unknown error"}`;
        }
      } else if (!result.success) {
        error.value = `merge: ${result.message || "unknown error"}`;
      } else {
        successMessage.value = "merge-done";
      }
    } catch (err: any) {
      error.value = `merge: ${err?.message || String(err) || "unknown error"}`;
    } finally {
      isMerging.value = false;
    }
  }

  /**
   * Continue, abort or skip whatever operation the repository is in.
   *
   * The operation is read from the repository, never from a frontend flag:
   * that is the lesson of #201, where `isCherryPicking` did not survive
   * opening a repo already mid-cherry-pick.
   *
   * @returns true when git did the thing — including when it halted on a
   *   further conflict, which is progress, not failure (design §3).
   */
  async function runOperationAction(
    action: OperationActionKind,
    abortOpts: AbortOptions = {},
  ): Promise<boolean> {
    if (!folderPath.value) return false;

    let operation: OperationKind | null = null;
    try {
      const state = await gitRepoState(folderPath.value);
      operation = resolveConflictOperation(state.state);
    } catch {
      operation = null;
    }
    if (!operation) return false;

    // Only an abort destroys work, and only then is a modal worth showing.
    if (action === "abort" && abortOpts.hasResolutionWork && opts.confirm) {
      const ok = await opts.confirm({
        title: t("header.abortConfirmTitle"),
        message: t("header.abortConfirmMessage"),
        confirmLabel: t("header.abortConfirmLabel"),
        danger: true,
      });
      if (!ok) return false;
    }

    try {
      await gitOperationAction(folderPath.value, operation, action);
      // refresh() before any assignment to `error`: loadStatus() writes its own
      // failures into the same ref and would overwrite git's reason (#201).
      await refresh();
      successMessage.value = `${operation}-${action}`;
      return true;
    } catch (err: any) {
      await refresh();
      error.value = `${operation} --${action}: ${err?.message || String(err)}`;
      return false;
    }
  }

  // ─── Cherry-pick (Phase 8.2) ─────────────────────────────


  /**
   * Start a cherry-pick.
   *
   * No mode flag is kept: the repository records the operation itself
   * (`CHERRY_PICK_HEAD`), and `gitRepoState` is what reads it. The old
   * `isCherryPicking` ref could not survive a reload or a repo opened while
   * already mid-cherry-pick, which is what #201 had to work around.
   */
  async function cherryPick(hashes: string[], opts: { noCommit?: boolean } = {}) {
    if (!folderPath.value || hashes.length === 0) return;
    try {
      const result = await gitCherryPick(folderPath.value, hashes, opts.noCommit ?? false);
      // Force: in the all-refs log the new commit may not land on top.
      await refresh(true);

      const hasConflictedFiles =
        status.value && status.value.conflicted.length > 0;
      const serverSaysConflicts = result.conflicts === true;

      if (hasConflictedFiles) {
        viewMode.value = "changes";
        await selectFile(status.value!.conflicted[0], false);
        return;
      } else if (serverSaysConflicts) {
        if (folderPath.value) await loadStatus(folderPath.value);
        if (status.value && status.value.conflicted.length > 0) {
          viewMode.value = "changes";
          await selectFile(status.value.conflicted[0], false);
          return;
        } else {
          viewMode.value = "changes";
          error.value = `cherry-pick: ${result.message || "unknown error"}`;
        }
      } else if (!result.success) {
        error.value = `cherry-pick: ${result.message || "unknown error"}`;
      } else if (opts.noCommit) {
        // WIP pick: nothing was committed — show the picked files so the user
        // can manage them before committing.
        viewMode.value = "changes";
        successMessage.value = "cherry-pick-wip-done";
      } else {
        successMessage.value = "cherry-pick-done";
      }
    } catch (err: any) {
      error.value = `cherry-pick: ${err?.message ?? err}`;
    }
  }

  // ─── Stash Manager (Phase 8.2) ─────────────────────────

  const stashes = ref<StashEntry[]>([]);
  const stashesLoading = ref(false);

  async function loadStashes() {
    if (!folderPath.value) return;
    stashesLoading.value = true;
    try {
      stashes.value = await gitStashList(folderPath.value);
    } catch (err: any) {
      error.value = `stash list: ${err?.message ?? err}`;
    } finally {
      stashesLoading.value = false;
    }
  }

  async function applyStash(index: number) {
    if (!folderPath.value) return;
    try {
      await gitStashApply(folderPath.value, index);
      await refresh(true);
    } catch (err: any) {
      error.value = `stash apply: ${err?.message ?? err}`;
    }
  }

  async function popStash(index: number) {
    if (!folderPath.value) return;
    try {
      await gitStashApply(folderPath.value, index);
      await gitStashDrop(folderPath.value, index);
      // Force: popping drops the stash ref, which the all-refs log renders.
      await refresh(true);
      await loadStashes();
    } catch (err: any) {
      error.value = `stash pop: ${err?.message ?? err}`;
    }
  }

  async function dropStash(index: number) {
    if (!folderPath.value) return;
    try {
      await gitStashDrop(folderPath.value, index);
      await loadStashes();
      // Force: the dropped stash ref is gone but HEAD is untouched, so the
      // canonical fast path would keep showing it in the all-refs log.
      await loadLog(undefined, true);
    } catch (err: any) {
      error.value = `stash drop: ${err?.message ?? err}`;
    }
  }

  // ─── Discard ────────────────────────────────────────────

  // ─── Branches ────────────────────────────────────────────

  async function loadBranches() {
    if (!folderPath.value) return;
    const repo = folderPath.value;
    branchesLoading.value = true;
    try {
      const list = await getGitBranches(repo, settings.value.defaultBranch);
      // A repo switch while this was in flight: don't show A's branches in B.
      if (folderPath.value !== repo) return;
      branches.value = list;
    } catch (err: any) {
      error.value = `branches: ${err?.message ?? err}`;
    } finally {
      branchesLoading.value = false;
    }
  }

  async function loadWorktrees() {
    if (!folderPath.value) return;
    try {
      worktrees.value = await gitWorktreeList(folderPath.value);
    } catch {
      // Ignore errors for worktrees
    }
  }

  async function createBranch(name: string): Promise<boolean> {
    if (!folderPath.value) return false;
    // Same busy flag as switchBranch: creating checks the new branch out.
    isSwitchingBranch.value = true;
    try {
      await gitCreateBranch(folderPath.value, name, true);
      // Force: the new branch ref sits on the current HEAD, so the log's
      // decorations change without the top commit moving.
      await refresh(true);
      await loadBranches();
      return true;
    } catch (err: any) {
      error.value = `create branch: ${err?.message ?? err}`;
      return false;
    } finally {
      isSwitchingBranch.value = false;
    }
  }

  async function switchBranch(name: string): Promise<boolean> {
    if (!folderPath.value) return false;
    isSwitchingBranch.value = true;
    try {
      const snapshot = await gitSwitchBranch(
        folderPath.value,
        name,
        settings.value.snapshotsEnabled,
      );
      if (settings.value.snapshotsEnabled) {
        useUndoToast().show(t("timeMachine.toastCheckout", name), snapshot?.id);
      }
      forcePushPreferred.value = false;
      // Force: switching to a branch pointing at the same commit moves the
      // HEAD marker without moving the top commit hash.
      await refresh(true);
      await loadBranches();
      await loadWorktrees();
      return true;
    } catch (err: any) {
      if ((err?.message ?? String(err)).includes("already used by worktree")) {
        error.value = t("branches.switchWorktree");
      } else {
        error.value = `switch branch: ${err?.message ?? err}`;
      }
      return false;
    } finally {
      isSwitchingBranch.value = false;
    }
  }

  /**
   * Switch to (or create) a branch, carrying uncommitted WIP across.
   *
   * First tries a plain switch/create, which git allows when the WIP doesn't
   * collide with the files differing between the two branches. If git refuses
   * (it would overwrite local changes), falls back to stash → switch → pop so
   * the WIP still follows the user to the target branch.
   *
   * On failure leaves `error.value` set to the underlying git error (prefixed
   * "switch branch: " / "create branch: " / "switch (stash): ") and returns
   * false; callers map that to their own user-facing message.
   */
  async function carryChangesToBranch(
    name: string,
    isCreate: boolean,
  ): Promise<boolean> {
    if (!folderPath.value) return false;
    const direct = isCreate
      ? await createBranch(name)
      : await switchBranch(name);
    if (direct) return true;
    isSwitchingBranch.value = true;
    try {
      await gitStash(folderPath.value);
      const switched = isCreate
        ? await createBranch(name)
        : await switchBranch(name);
      await gitStashPop(folderPath.value);
      return switched;
    } catch (err: any) {
      error.value = `switch (stash): ${err?.message ?? err}`;
      return false;
    } finally {
      isSwitchingBranch.value = false;
    }
  }

  async function deleteBranch(name: string, force = false) {
    if (!folderPath.value) return;
    try {
      await gitDeleteBranch(folderPath.value, name, force);
      await loadBranches();
      // Force: the branch ref is gone but HEAD hasn't moved, so its label must
      // be dropped from the log.
      await loadLog(undefined, true);
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      // `git branch -d` refuses to drop a branch that isn't fully merged
      // (e.g. squash-merged or cherry-picked work). Offer a forced `-D` after
      // explicit confirmation instead of dead-ending on the error.
      if (!force && /not fully merged/i.test(msg) && opts.confirm) {
        const ok = await opts.confirm({
          title: t("branchMenu.deleteModalTitle"),
          message: t("branchMenu.forceDeleteConfirm", name),
          confirmLabel: t("branchMenu.deleteModalConfirm"),
          danger: true,
        });
        if (ok) await deleteBranch(name, true);
        return;
      }
      error.value = `delete branch: ${msg}`;
    }
  }

  async function deleteRemoteBranch(remote: string, name: string) {
    if (!folderPath.value) return;
    try {
      await gitDeleteRemoteBranch(folderPath.value, remote, name);
      await loadBranches();
      // Force: refs change without HEAD moving.
      await loadLog(undefined, true);
    } catch (err: any) {
      error.value = `delete remote branch: ${err?.message ?? err}`;
    }
  }

  /**
   * The remote that holds `name` under the same name, or null. A branch that
   * tracks another one (a feature based on `origin/main`) has no copy of its
   * own there: its upstream must never be deleted in its place.
   */
  async function remoteHolding(cwd: string, name: string): Promise<string | null> {
    const upstream = branches.value.find((b) => !b.isRemote && b.name === name)?.upstream;
    const primary = (await gitRemoteInfo(cwd).catch(() => null))?.name;
    let remote = primary;
    if (upstream && upstream !== `${primary}/${name}`) {
      const slash = upstream.indexOf("/");
      remote = upstream.slice(slash + 1) === name ? upstream.slice(0, slash) : undefined;
    }
    if (!remote) return null;
    return branches.value.some((b) => b.isRemote && b.name === `${remote}/${name}`) ? remote : null;
  }

  /**
   * Cleanup after a merge: the local branch, and its copy on the remote when
   * asked. Throws when the local branch stays, and then leaves the remote alone.
   */
  async function deleteMergedBranch(name: string, alsoRemote: boolean) {
    const cwd = folderPath.value;
    if (!cwd) return;
    // Read before the local branch goes, and its upstream with it.
    const remote = alsoRemote ? await remoteHolding(cwd, name) : null;
    await gitDeleteBranch(cwd, name, false);
    if (!remote) return;
    try {
      await gitDeleteRemoteBranch(cwd, remote, name);
    } catch (err: any) {
      error.value = `delete remote branch: ${err?.message ?? err}`;
    }
  }

  async function deleteTag(name: string) {
    if (!folderPath.value) return;
    try {
      await gitDeleteTag(folderPath.value, name);
      // Force: the tag ref is gone but HEAD hasn't moved.
      await loadLog(undefined, true);
    } catch (err: any) {
      error.value = `delete tag: ${err?.message ?? err}`;
    }
  }

  async function deleteRemoteTag(remote: string, name: string) {
    if (!folderPath.value) return;
    try {
      await gitDeleteRemoteTag(folderPath.value, remote, name);
      // Force: refs change without HEAD moving.
      await loadLog(undefined, true);
    } catch (err: any) {
      error.value = `delete remote tag: ${err?.message ?? err}`;
    }
  }

  async function renameBranch(oldName: string, newName: string) {
    if (!folderPath.value) return;
    const trimmed = newName.trim();
    if (!trimmed || trimmed === oldName) return;
    try {
      await gitRenameBranch(folderPath.value, oldName, trimmed);
      await loadBranches();
      // If we just renamed the current branch, refresh status so branchDisplay updates.
      if (status.value?.branch === oldName) {
        await loadStatus(folderPath.value);
      }
      // Force: renaming swaps the branch label in place without moving HEAD.
      await loadLog(undefined, true);
    } catch (err: any) {
      error.value = `rename branch: ${err?.message ?? err}`;
    }
  }

  // ─── Discard ────────────────────────────────────────────

  async function discardFiles(paths: string[], untracked = false) {
    if (!folderPath.value) return;
    const snapshots = settings.value.snapshotsEnabled;
    try {
      const snapshot = await gitDiscard(folderPath.value, paths, untracked, snapshots);
      // v3.8: the backend took the snapshot; this is the affordance that
      // tells the user it exists, and teaches ⌘Z. Success only — a failed
      // discard has nothing to undo — and never when snapshots are off,
      // since the offer would then be a lie.
      if (snapshots) {
        useUndoToast().show(t("timeMachine.toastDiscard", paths.length), snapshot?.id);
      }
    } catch (err: any) {
      error.value = `discard: ${err?.message ?? err}`;
    } finally {
      // `gitDiscard` can partially succeed (e.g. the checkout lands but a
      // submodule reset fails afterward) — refresh regardless so the file
      // list never goes stale relative to what's actually on disk.
      await refresh();
    }
  }

  async function addToGitignore(path: string) {
    if (!folderPath.value) return;
    try {
      await gitAddToGitignore(folderPath.value, path);
      await refresh();
    } catch (err: any) {
      error.value = `gitignore: ${err?.message ?? err}`;
    }
  }

  return {
    // State
    folderPath,
    status,
    selectedFilePath,
    selectedFileStaged,
    diff,
    log,
    logAuthorFilter,
    logBranchFilter,
    logHasMore,
    logLoadingMore,
    currentGitUser,
    loading,
    error,
    successMessage,
    viewMode,
    forcePushPreferred,
    isCommitting,
    isPushing,
    isPulling,
    isFetching,
    fetchPercent,
    lastCommitHash,
    branches,
    branchesLoading,
    isSwitchingBranch,
    isMerging,
    worktreeBranches,
    selectedCommitHash,
    commitDiffs,
    commitDiffsHash,
    // Computed
    hasRepo,
    branchDisplay,
    isClean,
    hasConflicts,
    isSelectedFileConflicted,
    allFiles,
    repoStats,
    stagedFingerprint,
    commitSummary,
    commitDescription,
    setGeneratedMessage,
    canCommit,
    canPush,
    canPull,
    needsPublish,
    aheadCount,
    behindCount,
    mainCommitCount,
    pushRemote,
    aheadPushCount,
    // Monorepo scope (v2.21.0)
    activeScope,
    totalUnscopedCount,
    scopedTotalCount,
    hiddenCommitCount,
    loadRevCounts,
    // Actions
    openRepo,
    closeRepo,
    refresh,
    refreshOnRefsEvent,
    selectFile,
    loadLog,
    loadMoreLog,
    setLogAuthorFilter,
    setLogBranchFilter,
    setLogViewAnchor,
    stageFiles,
    stageAll,
    unstageFiles,
    unstageAll,
    stagePatch,
    unstagePatch,
    commit,
    amendCommit,
    push,
    pull,
    updateBranchToUpstream,
    fetch: fetchRemote,
    mergeBranch,
    discardFiles,
    addToGitignore,
    selectCommit,
    loadBranches,
    loadWorktrees,
    createBranch,
    switchBranch,
    carryChangesToBranch,
    deleteBranch,
    deleteRemoteBranch,
    deleteMergedBranch,
    deleteTag,
    deleteRemoteTag,
    renameBranch,
    // Cherry-pick (Phase 8.2)
    cherryPick,
    runOperationAction,
    // Stash Manager (Phase 8.2)
    stashes,
    stashesLoading,
    loadStashes,
    applyStash,
    popStash,
    dropStash,
  };
}
