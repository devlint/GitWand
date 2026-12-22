use serde::{Deserialize, Serialize};

// ─── Constants ─────────────────────────────────────────────────────

#[cfg(target_os = "windows")]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const DIFF_TRUNCATE_BYTES: usize = 5 * 1024 * 1024;

pub const SKIP_DIRS: &[&str] = &["node_modules", "__pycache__", ".Trash", "target"];

pub const MACOS_TCC_PROTECTED: &[&str] = &[
    "Documents",
    "Desktop",
    "Downloads",
    "Pictures",
    "Movies",
    "Music",
    "Library",
];

pub const CLAUDE_AUTH_OVERRIDE_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "CLAUDE_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
];

pub const HOOK_NAMES: &[&str] = &[
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "pre-push",
    "pre-rebase",
    "post-checkout",
    "post-merge",
    "pre-receive",
    "update",
    "post-receive",
    "post-update",
    "post-rewrite",
    "applypatch-msg",
    "pre-applypatch",
    "post-applypatch",
    "pre-auto-gc",
    "sendemail-validate",
];

// ─── Git status types ──────────────────────────────────────────────

#[derive(Serialize)]
pub struct FileChange {
    pub path: String,
    pub status: String,
    pub old_path: Option<String>,
}

#[derive(Serialize)]
pub struct GitStatus {
    pub branch: String,
    pub remote: Option<String>,
    /// True when a remote-tracking branch matching the current branch exists,
    /// even if no upstream is configured (`@{u}` missing). Lets the UI tell
    /// "never pushed" apart from "pushed but not tracked" so it doesn't offer
    /// to publish an already-published branch.
    pub remote_branch_exists: bool,
    pub ahead: i32,
    pub behind: i32,
    pub main_commit_count: i32,
    pub push_remote: Option<String>,
    pub ahead_push: i32,
    pub staged: Vec<FileChange>,
    pub unstaged: Vec<FileChange>,
    pub untracked: Vec<String>,
    pub conflicted: Vec<String>,
}

// ─── Diff types ────────────────────────────────────────────────────

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct DiffLine {
    pub r#type: String,
    pub content: String,
    pub old_line_no: Option<i32>,
    pub new_line_no: Option<i32>,
    /// The line ends with `\r\n` in git's output (`content` leaves the `\r`
    /// out). A patch rebuilt from these lines needs it to apply.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cr: bool,
    /// `\ No newline at end of file` follows the line.
    #[serde(skip_serializing_if = "std::ops::Not::not", rename = "noNewline")]
    pub no_newline: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: i32,
    pub old_count: i32,
    pub new_start: i32,
    pub new_count: i32,
    pub lines: Vec<DiffLine>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct GitDiff {
    pub path: String,
    pub hunks: Vec<DiffHunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "oldPath")]
    pub old_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "truncatedFromBytes")]
    pub truncated_from_bytes: Option<u64>,
    /// Set when the requested path is a directory rather than a file (an
    /// untracked directory entry from `git status`). There is no diff to show;
    /// the UI renders a folder panel instead. See issue #183.
    #[serde(skip_serializing_if = "Option::is_none", rename = "isDirectory")]
    pub is_directory: Option<bool>,
    /// The untracked files inside that directory, repo-relative.
    #[serde(skip_serializing_if = "Option::is_none", rename = "newFiles")]
    pub new_files: Option<Vec<String>>,
    /// Set when the directory carries its own `.git`. Git never looks inside
    /// such a directory, so `new_files` is empty and the UI shows a dedicated
    /// panel rather than a file list that leads nowhere.
    #[serde(skip_serializing_if = "Option::is_none", rename = "nestedRepo")]
    pub nested_repo: Option<bool>,
    /// `Some(true)` when git printed `Binary files … differ` for the file:
    /// its content changed in a way no hunk describes. Set by
    /// `parse_multi_file_diff_capped` only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
}

// ─── Combined diff ─────────────────────────────────────────────────
// Built by `git_combined_diff` (`combined/replay.rs`).

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CombinedCommit {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    /// Author date, strict ISO 8601 (`%aI`).
    pub date: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CombinedFallbackCommitDiff {
    pub hash: String,
    pub diff: GitDiff,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CombinedFallbackFile {
    pub path: String,
    /// `merge-tree` reported this path conflicted (or it is the other half
    /// of a rename pair with such a path). `false` for a companion that
    /// falls back conservatively (touched by the conflicted commit, carried
    /// by a rename, or under a `merge` attribute driver).
    pub conflicted: bool,
    pub per_commit: Vec<CombinedFallbackCommitDiff>,
    pub blockers: Vec<String>,
}

/// One commit of a file's `--follow` history (`git_file_lineage`): its hash
/// and the file's name there (`None` for a merge, which names nothing).
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileLineageEntry {
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CombinedDiff {
    pub base: Option<String>,
    pub commits: Vec<CombinedCommit>,
    pub diffs: Vec<GitDiff>,
    pub steps: Vec<Vec<GitDiff>>,
    pub fallback: Vec<CombinedFallbackFile>,
    /// The total payload budget (`combined/budget.rs`) cut something: step
    /// entries of some files (no attribution for them) and/or entries made
    /// header-only.
    pub truncated: bool,
    /// The entries the budget made header-only (sorted, unique): their
    /// `truncated_from_bytes` is an estimated payload weight, not a file
    /// size over the per-file cap.
    pub budget_omitted: Vec<CombinedBudgetOmitted>,
}

/// One entry made header-only by the payload budget: a net entry
/// (`commit: None`) or the per-commit fallback section of `commit` — one
/// path can have both, and only some of them cut. Sorted by path, then net
/// entry first, then commit hash.
#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct CombinedBudgetOmitted {
    pub path: String,
    pub commit: Option<String>,
}

// ─── Branch PR lookup ──────────────────────────────────────────────

/// A branch's GitHub PR, as the stacked-branches feature needs it: the base it
/// targets, the head commit (the parent's old tip once merged) and when it
/// merged. Consumed by `gh_branch_pr`.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct BranchPr {
    pub number: i64,
    pub base: String,
    pub head_ref_oid: String,
    pub merged_at: Option<String>,
    pub url: String,
    /// The merge commit on the base, once merged (`None` for an open PR).
    pub merge_commit_oid: Option<String>,
    /// A draft PR (`isDraft` / `draft`; false when the forge says nothing).
    pub is_draft: bool,
}

// ─── Git log types ─────────────────────────────────────────────────

#[derive(Serialize)]
pub struct GitLogEntry {
    pub hash: String,
    pub hash_full: String,
    pub author: String,
    pub email: String,
    pub date: String,
    pub message: String,
    pub body: String,
    pub parents: Vec<String>,
    pub refs: String,
}

// ─── File at revision ──────────────────────────────────────────────

#[derive(Serialize)]
pub struct FileAtRevision {
    pub bytes_base64: String,
    pub byte_length: usize,
    pub mime: String,
    pub absent: bool,
}

// ─── Folder diff types ─────────────────────────────────────────────

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FolderDiffNode {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub status: Option<String>,
    pub old_path: Option<String>,
    pub files_changed: u32,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    pub children: Vec<FolderDiffNode>,
}

pub struct RawFileChange {
    pub new_path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}

// ─── Repo tree types (File Explorer panel) ─────────────────────────

/// One node in the full repo file tree (File Explorer panel). Unlike
/// `FolderDiffNode` this carries no diff-specific fields — it's a plain
/// tracked + untracked (`.gitignore`-aware) directory listing.
#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoTreeNode {
    pub path: String,
    pub name: String,
    pub kind: String, // "folder" | "file"
    pub children: Vec<RepoTreeNode>,
}

/// Result of `list_repo_tree`. `truncated` is set when the repo has more
/// than `MAX_REPO_TREE_ENTRIES` trackable paths and the list was capped.
#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoTreeResult {
    pub root: RepoTreeNode,
    pub truncated: bool,
}

// ─── One working-tree directory (Files view, v3.11.2) ─────────────

/// One entry of `list_repo_dir`. `path` is repo-relative with `/` separators.
/// `ignored` means "matched by an ignore rule and not tracked". `size` is the
/// byte length for files, and 0 for directories and symlinks, which are never
/// followed. The preview reads it to refuse a huge file without reading it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoDirEntry {
    pub name: String,
    pub path: String,
    pub kind: String, // "file" | "dir" | "symlink"
    pub ignored: bool,
    pub size: u64,
}

/// Result of `list_repo_dir`. `truncated` is set when the directory had more
/// than `MAX_REPO_DIR_ENTRIES` listable entries.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepoDirListing {
    pub entries: Vec<RepoDirEntry>,
    pub truncated: bool,
}

// ─── Directory listing types ──────────────────────────────────────

#[derive(Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_git_repo: bool,
}

#[derive(Serialize)]
pub struct ListDirResult {
    pub current: String,
    pub parent: Option<String>,
    pub home: String,
    pub dirs: Vec<DirEntry>,
}

// ─── Split commit ──────────────────────────────────────────────────

#[derive(Serialize)]
pub struct GitSplitCommitResult {
    pub first_hash: String,
    pub second_hash: String,
}

// ─── Push / Pull / Merge result ────────────────────────────────────

#[derive(Serialize)]
pub struct GitPushPullResult {
    pub success: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflicts: Option<bool>,
    /// Fetch only: whether any ref moved. `None` when it could not be told,
    /// which callers treat as "maybe" (#287).
    #[serde(rename = "refsChanged", skip_serializing_if = "Option::is_none")]
    pub refs_changed: Option<bool>,
}

// ─── Repo operation state ──────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RepoOperationState {
    pub state: String,
    pub has_conflict: bool,
    pub operation_head: Option<String>,
    pub target_branch: Option<String>,
    pub step: u32,
    pub total: u32,
}

/// A bisect in progress (`commands::bisect`).
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BisectStatus {
    /// A bisect is in progress (`BISECT_LOG`); false once it has ended, with
    /// every other field empty.
    pub active: bool,
    /// HEAD (BISECT_HEAD for `--no-checkout`), the commit under test.
    pub current: Option<String>,
    /// What `git bisect reset` returns to (`BISECT_START`).
    pub start: Option<String>,
    pub bad: Option<String>,
    pub good: Vec<String>,
    pub skipped: Vec<String>,
    /// `bisect_nr` / `bisect_steps`, once a bad and a good commit are known.
    pub remaining: Option<u32>,
    pub steps: Option<u32>,
    /// Set once git cannot narrow further: one hash is the first bad commit,
    /// several are left by skips.
    pub candidates: Vec<String>,
    /// (bad term, good term).
    pub terms: (String, String),
    /// Subject, author and date of the commit under test and the candidates.
    pub commits: Vec<BisectCommit>,
    /// HEAD is a commit already marked while git still has commits to test:
    /// the last mark was recorded but git could not check out the next one
    /// (uncommitted changes in the way). `next` moves on.
    pub pending_checkout: bool,
}

/// A commit the bisect banner describes.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BisectCommit {
    pub hash: String,
    pub subject: String,
    pub author: String,
    /// Author date, ISO 8601.
    pub date: String,
}

// ─── Git branch ────────────────────────────────────────────────────
#[derive(Serialize)]
pub struct GitBranch {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    pub upstream: Option<String>,
    pub ahead: i32,
    pub behind: i32,
    pub main_commit_count: i32,
    pub last_commit: String,
    pub last_commit_date: String,
}

// ─── Blame types ───────────────────────────────────────────────────

#[derive(Serialize, Debug)]
pub struct BlameLine {
    pub hash: String,
    pub hash_full: String,
    pub final_line: u32,
    pub orig_line: u32,
    pub author: String,
    pub author_date: String,
    pub summary: String,
    pub content: String,
}

// ─── File log types ────────────────────────────────────────────────

#[derive(Serialize)]
pub struct FileLogEntry {
    /// The file's path at this commit, repo-root-relative, as `git log
    /// --follow --name-only` reports it: the old name before a rename.
    /// Only the `--follow` logs (`git_file_log`, `git_file_log_pickaxe`) set
    /// it; omitted elsewhere, so existing payloads are unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub hash_full: String,
    pub hash: String,
    pub author: String,
    pub date: String,
    pub message: String,
    pub body: String,
}

// ─── Conflict risk ─────────────────────────────────────────────────

#[derive(Serialize)]
pub struct ConflictRisk {
    pub branch: String,
    pub overlapping_files: Vec<String>,
    pub current_changed: usize,
    pub target_changed: usize,
}

// ─── Tag types ─────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct TagEntry {
    pub name: String,
    pub hash: String,
    pub is_annotated: bool,
    pub date: String,
    pub message: String,
}

// ─── Stash types ───────────────────────────────────────────────────

#[derive(Serialize)]
pub struct StashEntry {
    pub index: usize,
    pub message: String,
    pub branch: String,
    pub date: String,
    pub hash: String,
}

// ─── Monorepo types ────────────────────────────────────────────────

#[derive(Serialize)]
pub struct MonorepoPackage {
    pub name: String,
    pub path: String,
    pub version: String,
}

#[derive(Serialize)]
pub struct MonorepoInfo {
    pub is_monorepo: bool,
    pub manager: String,
    pub packages: Vec<MonorepoPackage>,
}

// ─── Remote info ───────────────────────────────────────────────────

#[derive(Serialize)]
pub struct RemoteInfo {
    pub name: String,
    pub url: String,
    pub provider: String,
    pub owner: String,
    pub repo: String,
}

// ─── Forge-side auto-merge (v3.11.0) ───────────────────────────────
//
// Two scopes, deliberately separate. `supported` is an administrative
// setting of the repository and does not vary per PR, so resolving it per
// PR would ask N times for one answer. `armed` / `available` are per PR and
// come from payloads each forge module already parses.

#[derive(Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AutoMergeSupport {
    /// This forge, on this repository, can queue a merge at all.
    pub supported: bool,
    /// When it cannot, why, in the forge's own words. Not translated: this
    /// is forge data, not GitWand copy.
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Default, PartialEq, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AutoMergeState {
    /// An auto-merge is queued on this PR right now.
    pub armed: bool,
    /// This PR meets the forge's preconditions for queueing one.
    pub available: bool,
    /// When it does not, why. Forge text, untranslated.
    pub reason: Option<String>,
}

// ─── PR types ──────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PullRequest {
    pub number: i64,
    pub title: String,
    pub state: String,
    pub author: String,
    pub branch: String,
    pub base: String,
    pub draft: bool,
    pub created_at: String,
    pub updated_at: String,
    pub url: String,
    pub additions: i64,
    pub deletions: i64,
    pub labels: Vec<String>,
    pub assignees: Vec<String>,
    pub review_requested: Vec<String>,
    pub review_decision: String,
    pub merge_state_status: String,
    pub checks_rollup: String,
    #[serde(rename = "autoMerge", default)]
    pub auto_merge: AutoMergeState,
    /// Number of issue-comments on the PR. Populated by the enriched
    /// workspace_prs_all path (v2.16) for the Launchpad notification diff;
    /// 0 on the light sidebar list path. `#[serde(default)]` so the
    /// Deserialize impl tolerates older payloads that omit it.
    #[serde(default)]
    pub comment_count: i64,
    /// The head lives in another repository (a fork). Only GitHub says so;
    /// every other forge, and the detail paths, leave it `false`.
    #[serde(rename = "crossRepo", default)]
    pub cross_repo: bool,
}

/// Cheap signal used to detect whether a repo's open-PR list has changed
/// since it was last fully drained and cached (`usePrPanel.ts`'s
/// `PR_LIST_CACHE`), without re-fetching the whole list. Two facts, since
/// neither alone catches every kind of change: the most-recently-updated
/// open PR (catches edits/comments/new PRs) and the open PR count (catches
/// a PR closing, which drops it out of the "state=open" results entirely
/// without changing who's "most recently updated").
#[derive(Serialize)]
pub struct PrFreshnessSignal {
    pub number: i64,
    pub updated_at: String,
    pub open_count: i64,
}

#[derive(Deserialize)]
pub struct GhPrAuthor {
    /// `None` when the original author has been deleted on GitHub, or for
    /// some app-authored PRs (Dependabot, GitHub Actions bot, etc.) where
    /// the GraphQL field is null. Tolerate this so we don't drop the PR.
    #[serde(default)]
    pub login: Option<String>,
}

#[derive(Deserialize)]
pub struct GhPrLabel {
    pub name: String,
}

#[derive(Deserialize)]
pub struct GhPrAssignee {
    #[serde(default)]
    pub login: Option<String>,
}

#[derive(Deserialize)]
pub struct GhPrReviewRequest {
    /// `gh pr list --json reviewRequests` emits each requested reviewer
    /// directly on the element (`{"__typename":"User","login":"…"}`), NOT
    /// nested under `requestedReviewer`. Teams carry no `login` → None.
    #[serde(default)]
    pub login: Option<String>,
}

#[derive(Deserialize)]
pub struct GhPrStatusCheck {
    /// CheckRun outcome (SUCCESS / FAILURE / …). `None` while still running.
    #[serde(default)]
    pub conclusion: Option<String>,
    /// StatusContext outcome (SUCCESS / PENDING / FAILURE / ERROR). Present on
    /// legacy commit-status entries that carry no `conclusion`.
    #[serde(default)]
    pub state: Option<String>,
    /// CheckRun lifecycle (QUEUED / IN_PROGRESS / COMPLETED). Used to detect a
    /// check that is still running (no conclusion yet).
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Deserialize)]
pub struct GhPrDetailRaw {
    pub number: i64,
    pub title: String,
    pub body: String,
    pub state: String,
    pub author: GhPrAuthor,
    #[serde(rename = "headRefName")]
    pub head_ref_name: String,
    #[serde(rename = "headRefOid", default)]
    pub head_ref_oid: String,
    #[serde(rename = "baseRefName")]
    pub base_ref_name: String,
    #[serde(rename = "isDraft")]
    pub is_draft: bool,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "mergedAt")]
    pub merged_at: Option<String>,
    pub url: String,
    #[serde(default)]
    pub additions: i64,
    #[serde(default)]
    pub deletions: i64,
    #[serde(rename = "changedFiles", default)]
    pub changed_files: i64,
    #[serde(default)]
    pub labels: Vec<GhPrLabel>,
    #[serde(rename = "reviewRequests", default)]
    pub review_requests: Vec<GhPrReviewRequest>,
    #[serde(default)]
    pub comments: Vec<serde_json::Value>,
    #[serde(default)]
    pub reviews: Vec<serde_json::Value>,
    #[serde(default)]
    pub mergeable: Option<String>,
    #[serde(rename = "mergeStateStatus", default)]
    pub merge_state_status: Option<String>,
    #[serde(rename = "statusCheckRollup", default)]
    pub status_check_rollup: Vec<GhPrStatusCheck>,
    /// Present and non-null when a forge-side merge is queued on this PR.
    /// `#[serde(default)]` reads as `Value::Null` (not armed) when the field
    /// was never requested from `gh pr view --json`, so a caller that forgets
    /// to add `autoMergeRequest` to its field list fails closed instead of
    /// silently reporting "armed".
    #[serde(rename = "autoMergeRequest", default)]
    pub auto_merge_request: serde_json::Value,
}

#[derive(Deserialize)]
pub struct GhPrRaw {
    pub number: i64,
    pub title: String,
    pub state: String,
    /// `None` when GitHub returns `null` for the author (deleted user,
    /// some bot accounts). We display an empty author rather than dropping
    /// the PR entirely.
    #[serde(default)]
    pub author: Option<GhPrAuthor>,
    #[serde(rename = "headRefName")]
    pub head_ref_name: String,
    #[serde(rename = "baseRefName")]
    pub base_ref_name: String,
    #[serde(rename = "isDraft")]
    pub is_draft: bool,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub url: String,
    #[serde(default)]
    pub additions: i64,
    #[serde(default)]
    pub deletions: i64,
    #[serde(default)]
    pub labels: Vec<GhPrLabel>,
    #[serde(default)]
    pub assignees: Vec<GhPrAssignee>,
    #[serde(rename = "reviewRequests", default)]
    pub review_requests: Vec<GhPrReviewRequest>,
    #[serde(rename = "reviewDecision")]
    pub review_decision: Option<String>,
    #[serde(rename = "mergeStateStatus")]
    pub merge_state_status: Option<String>,
    #[serde(rename = "statusCheckRollup", default)]
    pub status_check_rollup: Vec<GhPrStatusCheck>,
    /// Issue-comments array — only requested by the enriched workspace_prs_all
    /// path (v2.16). Empty on the light sidebar list. We only need its length.
    #[serde(default)]
    pub comments: Vec<serde_json::Value>,
    /// See `GhPrDetailRaw::auto_merge_request`: same fail-closed default.
    #[serde(rename = "autoMergeRequest", default)]
    pub auto_merge_request: serde_json::Value,
    #[serde(rename = "isCrossRepository", default)]
    pub is_cross_repository: bool,
}

// ─── Pull Request Detail ───────────────────────────────────────────

#[derive(Serialize)]
pub struct PullRequestDetail {
    pub number: i64,
    pub title: String,
    pub body: String,
    pub state: String,
    pub author: String,
    pub branch: String,
    pub base: String,
    pub draft: bool,
    pub created_at: String,
    pub updated_at: String,
    pub merged_at: String,
    pub url: String,
    pub additions: i64,
    pub deletions: i64,
    pub changed_files: i64,
    pub comments: i64,
    pub review_comments: i64,
    pub labels: Vec<String>,
    pub reviewers: Vec<String>,
    pub mergeable: String,
    /// Uppercased merge state (`CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`,
    /// `UNSTABLE`, `DRAFT`, `HAS_HOOKS`); empty when the forge gives none.
    #[serde(default)]
    pub merge_state_status: String,
    pub checks_status: String,
    /// Whether the current viewer has permission to merge this PR.
    /// `None` when the forge does not cheaply expose it (Azure, Bitbucket) —
    /// the UI must treat unknown as "allowed" and gate on errors only, never
    /// disable the merge button on an unknown permission.
    #[serde(default)]
    pub can_merge: Option<bool>,
    /// The PR/MR's current head commit SHA. Empty when a forge can't
    /// cheaply provide one (callers must treat "" as "unknown", v3.6.0).
    #[serde(default)]
    pub head_sha: String,
    #[serde(rename = "autoMerge", default)]
    pub auto_merge: AutoMergeState,
    /// Repository-level auto-merge capability. Detail-only (not on
    /// `PullRequest`): it's a per-repo administrative setting, not a per-PR
    /// fact, so a list refresh has no reason to pay for it per row.
    #[serde(rename = "autoMergeSupport", default)]
    pub auto_merge_support: AutoMergeSupport,
}

// ─── Fork / PR target info ─────────────────────────────────────────

/// Describes the current repo's GitHub fork relationship, used by the PR
/// create view to offer "open against upstream" for forks.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ForkInfo {
    /// True when `origin` is a fork of another GitHub repo.
    pub is_fork: bool,
    /// `origin` as `owner/repo` (the head side of a cross-fork PR).
    pub origin: String,
    /// Parent/upstream as `owner/repo`, or "" when not a fork.
    pub parent: String,
}

/// GitLab MR diff refs (F1, v3.6.0) — the three SHAs needed to correctly
/// position an inline discussion comment via the Discussions API.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MrDiffRefs {
    pub base_sha: String,
    pub start_sha: String,
    pub head_sha: String,
}

// ─── GitHub OAuth device flow ──────────────────────────────────────

/// Returned by `github_device_start` — the user-facing code + the
/// `device_code` the frontend polls with.
#[derive(Serialize)]
pub struct GithubDeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// `verification_uri` with the user code pre-filled — opening this skips the
    /// manual code-entry step. Empty if GitHub omits it.
    pub verification_uri_complete: String,
    pub expires_in: i64,
    /// Minimum seconds between polls (GitHub-mandated, floored at 5).
    pub interval: i64,
}

/// Returned by `github_device_poll`. `status` ∈
/// `"pending" | "slow_down" | "success" | "error"`. The token itself is never
/// returned — it is stored directly in the OS keychain on success.
#[derive(Serialize)]
pub struct GithubDevicePoll {
    pub status: String,
    pub login: String,
    pub error: String,
}

// ─── CI Check ──────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct CICheck {
    pub name: String,
    pub state: String,
    pub conclusion: String,
    pub details_url: String,
    /// The commit this check ran on, or "" when the forge does not say. After
    /// a push, the frontend compares it to the PR's head to tell the previous
    /// commit's checks from the new one's.
    pub commit_sha: String,
}

// ─── CI Annotation (v2.18) ─────────────────────────────────────────

/// A single check-run / code-quality annotation anchored to a file line.
///
/// Forge-agnostic shape:
///   - GitHub  : check-runs annotations API (`annotation_level`)
///   - GitLab  : codequality report artifact (Code Climate severity)
///   - Bitbucket: Reports API annotations (severity)
#[derive(Serialize)]
pub struct CIAnnotation {
    /// Name of the check-run / job / report that produced the annotation.
    pub check_name: String,
    pub path: String,
    pub start_line: i64,
    pub end_line: i64,
    /// "failure" | "warning" | "notice"
    pub level: String,
    pub title: String,
    pub message: String,
}

// ─── Reviewer candidate ────────────────────────────────────────────

#[derive(Serialize)]
pub struct ReviewerCandidate {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

// ─── Terminal result ───────────────────────────────────────────────

#[derive(Serialize)]
pub struct TerminalResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

// ─── Merge preview ─────────────────────────────────────────────────

#[derive(Serialize, Clone)]
pub struct FileMergePreview {
    pub file_path: String,
    pub conflict_content: String,
    pub has_conflicts: bool,
    pub is_add_delete: bool,
}

// ─── Scratch worktree (v2.20.0) ────────────────────────────────────
//
// A temporary isolated worktree (`gitwand-scratch-<timestamp>`) used to
// resolve conflicts away from the active checkout, then merge the result
// back in one click. See commands::scratch.

#[derive(Serialize, Clone)]
pub struct ScratchWorktree {
    /// Absolute path of the scratch worktree on disk.
    pub path: String,
    /// Branch created for the scratch (`gitwand-scratch-<timestamp>`).
    pub branch: String,
    /// Branch/ref the scratch was based on.
    pub source_branch: String,
    /// Creation time (unix epoch seconds).
    pub created_at: u64,
}

/// Outcome of a successful merge-back: the task's changes are in the main
/// checkout. Removing the scratch afterwards is best-effort; when it fails
/// (locked worktree, Windows file lock) the merge still stands and the
/// failure is reported here instead of as an error.
#[derive(Serialize, Clone, Debug)]
pub struct ScratchMergeBackOutcome {
    pub cleanup_warning: Option<String>,
}

// ─── Claude CLI ────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct ClaudeCliInfo {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub status: String,
    pub detail: String,
}

// ─── Codex CLI ─────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct CodexCliInfo {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub status: String,
    pub detail: String,
}

// ─── opencode CLI (v2.17) ──────────────────────────────────────────

#[derive(Serialize)]
pub struct OpencodeCliInfo {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub status: String,
    pub detail: String,
}

// ─── GitHub Copilot CLI ────────────────────────────────────────────

#[derive(Serialize)]
pub struct CopilotCliInfo {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub status: String,
    pub detail: String,
}

// ─── Antigravity CLI ───────────────────────────────────────────────

#[derive(Serialize)]
pub struct AntigravityCliInfo {
    pub found: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub status: String,
    pub detail: String,
}

/// One entry of `agy models`: the `--model` id and its human-readable name
/// (e.g. `gemini-3.8-flash-high` / `Gemini 3.8 Flash (High)`).
#[derive(Serialize)]
pub struct AntigravityModel {
    pub id: String,
    pub name: String,
}

/// One entry of Codex's model catalog (`codex debug models`): the `--model`
/// slug, its display name, and the reasoning efforts it accepts.
#[derive(Serialize)]
pub struct CodexModel {
    pub id: String,
    pub name: String,
    pub efforts: Vec<String>,
}

// ─── Git hooks ─────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct HookEntry {
    pub name: String,
    pub enabled: bool,
    pub executable: bool,
    pub preview: String,
}

// ─── Workspace types ───────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone)]
pub struct WorkspaceRepo {
    pub path: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct WorkspaceConfig {
    pub name: String,
    pub repos: Vec<WorkspaceRepo>,
    /// Active monorepo scope — a repo-relative directory path (v2.21.0).
    /// Optional + skipped when None so older config files round-trip unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

#[derive(Serialize)]
pub struct WorkspaceRepoStatus {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub ahead: u32,
    pub behind: u32,
    pub has_upstream: bool,
    pub modified: u32,
    pub conflicted: u32,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWipItem {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub ahead: u32,
    pub behind: u32,
    pub staged_count: u32,
    pub unstaged_count: u32,
    pub untracked_count: u32,
    pub last_commit_at: String,
    pub has_no_upstream: bool,
    pub error: Option<String>,
    pub changed_files: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRepoPrs {
    pub repo_path: String,
    pub repo_name: String,
    pub prs: Vec<PullRequest>,
    pub error: Option<String>,
}

// ─── Issue types ───────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub number: i64,
    pub title: String,
    pub state: String,
    pub author: String,
    pub assignees: Vec<String>,
    pub labels: Vec<String>,
    pub url: String,
    pub created_at: String,
    pub updated_at: String,
    pub milestone: String,
}

#[derive(Deserialize)]
pub struct GhIssueAuthor {
    pub login: String,
}

#[derive(Deserialize)]
pub struct GhIssueAssignee {
    pub login: String,
}

#[derive(Deserialize)]
pub struct GhIssueLabel {
    pub name: String,
}

#[derive(Deserialize)]
pub struct GhIssueMilestone {
    pub title: String,
}

#[derive(Deserialize)]
pub struct GhIssueRaw {
    pub number: i64,
    pub title: String,
    pub state: String,
    pub author: GhIssueAuthor,
    #[serde(default)]
    pub assignees: Vec<GhIssueAssignee>,
    #[serde(default)]
    pub labels: Vec<GhIssueLabel>,
    pub url: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub milestone: Option<GhIssueMilestone>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRepoIssues {
    pub repo_path: String,
    pub repo_name: String,
    pub issues: Vec<Issue>,
    pub filter: String,
    pub error: Option<String>,
}

/// Detailed view of a single GitHub issue (body + comment count) — backs the
/// in-app IssueDetailView. Mirrors `Issue` plus `body` and `comments` (count).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetail {
    pub number: i64,
    pub title: String,
    pub body: String,
    pub state: String,
    pub author: String,
    pub assignees: Vec<String>,
    pub labels: Vec<String>,
    pub url: String,
    pub created_at: String,
    pub updated_at: String,
    pub milestone: String,
    /// Number of conversation comments on the issue.
    pub comments: i64,
}

/// Raw `gh issue view --json …` shape for the detail endpoint.
#[derive(Deserialize)]
pub struct GhIssueDetailRaw {
    pub number: i64,
    pub title: String,
    #[serde(default)]
    pub body: String,
    pub state: String,
    pub author: GhIssueAuthor,
    #[serde(default)]
    pub assignees: Vec<GhIssueAssignee>,
    #[serde(default)]
    pub labels: Vec<GhIssueLabel>,
    pub url: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub milestone: Option<GhIssueMilestone>,
    /// `gh issue view --json comments` returns the full comment array; we only
    /// need its length for the detail header badge.
    #[serde(default)]
    pub comments: Vec<serde_json::Value>,
}

// ─── Worktree types ────────────────────────────────────────────────

#[derive(Serialize, Clone)]
pub struct WorktreeEntry {
    pub path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_bare: bool,
    pub is_prunable: bool,
    pub prunable_reason: Option<String>,
}

// ─── Agent session types ──────────────────────────────────────────

#[derive(Serialize, Clone)]
pub struct AgentSession {
    pub path: String,
    pub branch: String,
    pub tool: String,
    pub active: bool,
    pub ahead: u32,
    pub behind: u32,
    pub modified: u32,
}

// ─── Submodule types ───────────────────────────────────────────────

#[derive(Serialize, Clone)]
pub struct SubmoduleEntry {
    pub path: String,
    pub url: String,
    pub sha: String,
    pub branch: Option<String>,
    pub status: String,
}

#[derive(Serialize, Clone)]
pub struct SubmoduleUpdate {
    pub path: String,
    /// Number of commits the checked-out submodule commit is behind its
    /// tracked branch tip after fetching. Only entries with `behind > 0` are
    /// returned.
    pub behind: u32,
    pub branch: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct SubmoduleBranch {
    pub name: String,
    pub is_current: bool,
}

#[derive(Serialize, Clone)]
pub struct CommitSubmoduleChange {
    pub path: String,
    pub pointed_sha: String,
}

// ─── Shortlog types ────────────────────────────────────────────────

#[derive(Serialize)]
pub struct ShortlogEntry {
    pub name: String,
    pub email: String,
    pub count: u32,
}

/// Per-author line churn across all branches — insertions + deletions summed
/// over every non-merge commit. Keyed by raw author email so the frontend can
/// fold it into the same merged-identity clusters the contributor cards use.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorLineStat {
    pub email: String,
    pub added: u64,
    pub deleted: u64,
}

/// Top contributor (most commits) for a single branch. Powers the
/// per-branch contributor avatar in the branch picker.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchTopAuthor {
    pub branch: String,
    pub name: String,
    pub email: String,
    pub count: u32,
}

// ─── Tree conflict types ───────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeConflict {
    pub path: String,
    /// git short-status code, e.g. "UD", "DU", "DD", "AU", "UA"
    pub code: String,
    pub has_base: bool,
    pub has_ours: bool,
    pub has_theirs: bool,
}

// ─── Reconstructed conflict (content conflict from index stages) ────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconstructedConflict {
    /// 3-way merge of the index stages, with diff3 conflict markers.
    pub content: String,
    /// Whether the current working-tree bytes equal stage 2 (ours) or stage 3 (theirs).
    pub wt_matches_side: bool,
}

// ─── Secrets scanner (v3.5.0) ───────────────────────────────────────
//
// Mirrors `packages/core/src/secrets/types.ts` — kept in sync by the parity
// test (apps/desktop/tests/parity/scan-secrets.test.mjs). Any shape change
// here must be reflected there.

/// One user-supplied detector from `.gitwandrc` `secrets.patterns[]`.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SecretPatternInput {
    pub id: String,
    /// Common Rust+JS regex subset — no lookaround / backreferences.
    pub regex: String,
    /// "high" | "medium" | "low"
    pub severity: String,
    pub description: String,
}

/// Effective scan config: app setting + `.gitwandrc` `secrets` block, resolved by the caller.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SecretsScanConfig {
    pub enabled: bool,
    pub extra_patterns: Vec<SecretPatternInput>,
    pub ignore: Vec<String>,
    pub entropy_threshold: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    pub file: String,
    pub line: u32,
    /// Built-in id, user pattern id, or "high_entropy".
    pub pattern_id: String,
    /// "high" | "medium" | "low"
    pub severity: String,
    /// Middle-masked excerpt — NEVER the raw secret value.
    pub redacted_excerpt: String,
}

// ─── Live Repo watcher types (v3.10.0) ─────────────────────────────

/// One coalesced batch of filesystem changes inside a watched repo.
///
/// `kinds` is the deduplicated, sorted set of change categories in the batch
/// (see `commands::watcher::classify_path`). `paths` carries the repo-relative
/// paths that changed, capped at `EVENT_PATH_CAP`; `truncated` is true when the
/// batch exceeded the cap, in which case a consumer must assume "everything
/// may have changed" rather than trusting `paths` as exhaustive.
///
/// `closed` is a terminal sentinel (v3.10.0 Phase C): true exactly once, on
/// the final event a subscriber ever receives on a given `Channel`, when the
/// underlying OS watch died unexpectedly (not via an explicit
/// `watch_repo_stop`). `kinds`/`paths` are empty and `truncated` is false on a
/// `closed` event; a consumer must treat it as "stop trusting this
/// subscription", not as a change to react to.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoChangeEvent {
    pub kinds: Vec<String>,
    pub paths: Vec<String>,
    pub truncated: bool,
    pub closed: bool,
}
