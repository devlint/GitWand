//! Repo snapshots (v3.8 Time Machine).
//!
//! A snapshot is a restorable capture of HEAD + index (including conflict
//! stages) + working tree (including untracked, gitignore-respecting) files,
//! written with git plumbing and anchored under `refs/gitwand/snapshots/`.
//!
//! Shape (mirrors `git stash create`, plus untracked files and stages):
//!
//! ```text
//! refs/gitwand/snapshots/<id> ── snapshotCommit   tree = worktreeTree
//!                                 ├─ parent 1 = pre-op HEAD
//!                                 └─ parent 2 = metaCommit  tree = { index-info }
//! ```
//!
//! Discipline: every function here is lock-free. Callers that are already
//! inside a `#[tauri::command]` hold the `repo_lock` write guard; taking a
//! second guard for the same cwd would deadlock.

use super::cmd::git_cmd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Ref namespace for snapshots. Excluded from every `--all` traversal
/// (see `commands/read.rs` and `dev-server.mjs`) so snapshots never show up
/// in the Git Tree, and never pushed by the default refspec.
pub(crate) const SNAPSHOT_REF_PREFIX: &str = "refs/gitwand/snapshots";

/// One snapshot, as stored in the snapshot commit's message (JSON) and
/// returned to the frontend.
///
/// camelCase on the wire: the same serde impl serialises the commit message
/// AND the IPC payload, so the TS `SnapshotMeta` and the dev-server route
/// need no hand-written mapping layer.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    /// Sortable id, also the ref leaf: `<unix_ms>-<short sha>`.
    pub id: String,
    /// Full sha of the snapshot commit.
    pub commit: String,
    /// What triggered it: "manual" | "discard" | "reset" | "checkout" |
    /// "resolution" | "pre-restore".
    pub kind: String,
    /// Short human label ("Discard 3 files").
    pub label: String,
    pub timestamp_ms: u64,
    /// HEAD sha before the operation.
    pub head_sha: String,
    /// Branch short name, or `None` when HEAD was detached.
    pub head_ref: Option<String>,
    /// MERGE_HEAD sha when the snapshot was taken mid-merge.
    pub merge_head: Option<String>,
    /// v3.13 — the worktree this snapshot was taken in, when it was taken
    /// before removing it (spec §9). Absent from older subjects.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<SnapshotWorktree>,
    /// v3.13 — the removed worktree's recorded base, so a restore records
    /// the same one (spec §9).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_base: Option<SnapshotBase>,
    /// v4 restore points — the agent session and turn an `agent-turn`
    /// snapshot was taken before. Absent from every other kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<SnapshotSession>,
}

/// v4 — which agent session (and which of its turns) an `agent-turn`
/// snapshot belongs to.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSession {
    /// The frontend's stable key for the agent tab.
    pub key: String,
    /// The PTY session id, when the tab had one.
    pub pty_session: Option<i64>,
    pub agent: String,
    pub started_at_ms: u64,
    /// 0 for the capture before launch, then 1, 2, … per turn.
    pub turn: u32,
}

/// Result of `capture_agent_turn_inner`: the snapshot, and whether it is an
/// existing one returned because nothing changed since it was taken.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnCapture {
    pub meta: SnapshotMeta,
    pub reused: bool,
}

/// What going back to a snapshot would undo: the live state against it.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotCompare {
    /// Paths that differ between the snapshot's tree and the live worktree
    /// (untracked files included), sorted.
    pub files: Vec<String>,
    pub file_count: usize,
    /// Commits reachable from HEAD and not from the snapshot's HEAD, newest
    /// first, at most `COMPARE_MAX_COMMITS`.
    pub commits: Vec<CompareCommit>,
    pub commit_count: usize,
    /// Set when the restore would put HEAD back on another branch.
    pub branch_change: Option<BranchChange>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompareCommit {
    pub sha: String,
    pub subject: String,
}

/// `from` is the current branch, `to` the snapshot's `headRef`; `None` means
/// a detached HEAD.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BranchChange {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// Kind of the snapshots taken before each agent turn.
pub(crate) const AGENT_TURN_KIND: &str = "agent-turn";
/// Default number of `agent-turn` snapshots kept per worktree.
pub(crate) const DEFAULT_TURNS_PER_WORKTREE: usize = 50;
/// Commit subjects returned by `compare_snapshot_inner`.
const COMPARE_MAX_COMMITS: usize = 20;

/// The base a worktree was created from (`worktree::record`).
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotBase {
    pub base_ref: String,
    pub base_commit: String,
}

/// Which worktree a snapshot comes from, so it can be restored as a new one.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotWorktree {
    pub path: String,
    /// `None` when the worktree's HEAD was detached.
    pub branch: Option<String>,
    pub name: String,
}

/// Run a git command in `cwd` and return trimmed stdout, or the stderr as Err.
fn run(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = git_cmd()
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;
    if !out.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Same as `run`, without trimming stdout (NUL-separated output, where a path
/// may start or end with a space).
fn run_raw(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = git_cmd()
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;
    if !out.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Same as `run`, but with `GIT_INDEX_FILE` pointed at a scratch index.
fn run_with_index(cwd: &str, index: &Path, args: &[&str]) -> Result<String, String> {
    let out = git_cmd()
        .args(args)
        .env("GIT_INDEX_FILE", index)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;
    if !out.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Last timestamp handed out by `stamp_ms`, so ids stay strictly increasing.
static LAST_STAMP_MS: AtomicU64 = AtomicU64::new(0);

/// A snapshot timestamp that never repeats within this process.
///
/// The id (`<ts>-<short sha>`) is what the timeline sorts on. Two snapshots
/// created inside the same millisecond would sort by sha, i.e. arbitrarily,
/// and a bulk operation can plausibly do that. Bumping to `last + 1` costs at
/// most a few milliseconds of drift on the recorded time and buys a stable
/// creation order.
fn stamp_ms() -> u64 {
    let now = now_ms();
    loop {
        let last = LAST_STAMP_MS.load(Ordering::SeqCst);
        let next = if now > last { now } else { last + 1 };
        if LAST_STAMP_MS
            .compare_exchange(last, next, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            return next;
        }
    }
}

/// Absolute path of the git dir for `cwd`. For a linked worktree this is
/// `.git/worktrees/<name>`, which is exactly where that worktree's index and
/// MERGE_HEAD live, so scratch files land in the right place by construction.
fn git_dir(cwd: &str) -> Result<PathBuf, String> {
    Ok(PathBuf::from(run(
        cwd,
        &["rev-parse", "--absolute-git-dir"],
    )?))
}

/// A scratch path under the git dir. Never place scratch files inside the
/// working tree: `git add -A .` would add the scratch file to the snapshot.
///
/// Unique within the process (a sequence number, not only the clock): two
/// compares can run at once under the shared read lock, and two calls in the
/// same millisecond must not share a scratch index.
fn scratch(dir: &Path, tag: &str) -> PathBuf {
    let seq = SCRATCH_SEQ.fetch_add(1, Ordering::SeqCst);
    dir.join(format!(
        "gitwand-snapshot-{}-{}-{}-{}",
        tag,
        std::process::id(),
        now_ms(),
        seq
    ))
}

/// Sequence number of `scratch` names.
static SCRATCH_SEQ: AtomicU64 = AtomicU64::new(0);

/// Capture the current repo state. Returns `Ok(None)` when there is no HEAD
/// (freshly `git init`-ed repo): there is nothing to anchor a snapshot to.
///
/// Lock-free by design, see the module doc.
pub(crate) fn create_snapshot_inner(
    cwd: &str,
    kind: &str,
    label: &str,
) -> Result<Option<SnapshotMeta>, String> {
    create_snapshot_with(cwd, kind, label, None)
}

/// `create_snapshot_inner`, recording the worktree it was taken in.
pub(crate) fn create_snapshot_with(
    cwd: &str,
    kind: &str,
    label: &str,
    worktree: Option<SnapshotWorktree>,
) -> Result<Option<SnapshotMeta>, String> {
    create_snapshot_full(cwd, kind, label, worktree, None)
}

/// `create_snapshot_with`, also recording the worktree's base.
pub(crate) fn create_snapshot_full(
    cwd: &str,
    kind: &str,
    label: &str,
    worktree: Option<SnapshotWorktree>,
    worktree_base: Option<SnapshotBase>,
) -> Result<Option<SnapshotMeta>, String> {
    let Some(state) = capture_state(cwd)? else {
        return Ok(None);
    };
    write_snapshot(cwd, state, kind, label, worktree, worktree_base, None).map(Some)
}

/// The repository state a snapshot records, computed and written as objects
/// but not yet anchored by a commit or a ref.
struct CapturedState {
    head_sha: String,
    head_ref: Option<String>,
    merge_head: Option<String>,
    worktree_tree: String,
    info_blob: String,
    /// The `index-flags` blob (see `flagged_entries`), only when an entry
    /// carries a flag: a snapshot without any keeps the meta tree it always
    /// had.
    flags_blob: Option<String>,
}

/// Copy the index to a scratch path, keeping its modification and access
/// times. `std::fs::copy` gives the copy a fresh mtime on Linux; git then
/// stops treating an entry written in the same second as the index as racy,
/// and an edit that kept the file's size and second-granular mtime is missed
/// by `add -A` (the dev-server hit it about 1 run in 13).
fn copy_index(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::copy(src, dst).map_err(|e| format!("failed to copy index: {}", e))?;
    let meta = std::fs::metadata(src).map_err(|e| format!("failed to read index times: {}", e))?;
    let mut times = std::fs::FileTimes::new();
    if let Ok(m) = meta.modified() {
        times = times.set_modified(m);
    }
    if let Ok(a) = meta.accessed() {
        times = times.set_accessed(a);
    }
    std::fs::File::options()
        .write(true)
        .open(dst)
        .and_then(|f| f.set_times(times))
        .map_err(|e| format!("failed to keep the index times on its copy: {}", e))
}

/// The live worktree as a tree: a copy of the real index, then `add -A`, in a
/// scratch index (the real index is never touched).
fn live_worktree_tree(cwd: &str, dir: &Path) -> Result<String, String> {
    let tmp_index = scratch(dir, "index");
    let real_index = dir.join("index");
    if real_index.exists() {
        copy_index(&real_index, &tmp_index)?;
    }
    let tree = (|| -> Result<String, String> {
        run_with_index(cwd, &tmp_index, &["add", "-A", "."])?;
        run_with_index(cwd, &tmp_index, &["write-tree"])
    })();
    let _ = std::fs::remove_file(&tmp_index);
    tree
}

/// HEAD, merge state, worktree tree and `index-info` blob of `cwd`. `None`
/// when there is no HEAD.
fn capture_state(cwd: &str) -> Result<Option<CapturedState>, String> {
    let head_sha = match run(cwd, &["rev-parse", "HEAD"]) {
        Ok(s) if !s.is_empty() => s,
        _ => return Ok(None),
    };
    let head_ref = run(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .filter(|s| !s.is_empty());
    let merge_head = run(cwd, &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])
        .ok()
        .filter(|s| !s.is_empty());

    let dir = git_dir(cwd)?;

    // ── 1. worktreeTree: a copy of the real index, then `add -A`.
    let worktree_tree = live_worktree_tree(cwd, &dir)?;

    // ── 2. index-info: the blob of `git ls-files -s`.
    //    `write-tree` cannot be used on the real index here: it errors out on
    //    a conflicted index ("a.txt: unmerged"). `ls-files -s` round-trips
    //    stages 1/2/3 through `update-index --index-info` on restore.
    let info_path = scratch(&dir, "info");
    let info = run(cwd, &["ls-files", "-s"])?;
    std::fs::write(&info_path, format!("{}\n", info))
        .map_err(|e| format!("failed to write index-info: {}", e))?;
    let info_blob = run(
        cwd,
        &["hash-object", "-w", info_path.to_str().unwrap_or_default()],
    );
    let _ = std::fs::remove_file(&info_path);
    let info_blob = info_blob?;

    // ── 2b. index-flags: index-info carries no flags, so the skip-worktree
    //    and assume-unchanged entries are recorded beside it (`:/` and
    //    `--full-name`: the whole index, top-level relative, from any cwd).
    let flagged = flagged_entries(&git_bytes(
        cwd,
        None,
        &["ls-files", "-v", "-z", "--full-name", "--", ":/"],
    )?);
    let flags_blob = if flagged.is_empty() {
        None
    } else {
        let flags_path = scratch(&dir, "flags");
        let blob = std::fs::write(&flags_path, &flagged)
            .map_err(|e| format!("failed to write index-flags: {}", e))
            .and_then(|_| {
                run(
                    cwd,
                    &["hash-object", "-w", flags_path.to_str().unwrap_or_default()],
                )
            });
        let _ = std::fs::remove_file(&flags_path);
        Some(blob?)
    };

    Ok(Some(CapturedState {
        head_sha,
        head_ref,
        merge_head,
        worktree_tree,
        info_blob,
        flags_blob,
    }))
}

/// Anchor a captured state: meta commit, snapshot commit, ref.
fn write_snapshot(
    cwd: &str,
    state: CapturedState,
    kind: &str,
    label: &str,
    worktree: Option<SnapshotWorktree>,
    worktree_base: Option<SnapshotBase>,
    session: Option<SnapshotSession>,
) -> Result<SnapshotMeta, String> {
    let dir = git_dir(cwd)?;

    // ── 3. metaTree: { "index-info": <blob> }.
    let meta_index = scratch(&dir, "meta");
    let meta_tree = (|| -> Result<String, String> {
        run_with_index(
            cwd,
            &meta_index,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("100644,{},index-info", state.info_blob),
            ],
        )?;
        if let Some(flags) = &state.flags_blob {
            run_with_index(
                cwd,
                &meta_index,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{},index-flags", flags),
                ],
            )?;
        }
        run_with_index(cwd, &meta_index, &["write-tree"])
    })();
    let _ = std::fs::remove_file(&meta_index);
    let meta_tree = meta_tree?;
    let meta_commit = run(
        cwd,
        &["commit-tree", &meta_tree, "-m", "gitwand-snapshot-meta"],
    )?;

    // ── 4. snapshotCommit + ref.
    let timestamp_ms = stamp_ms();
    let mut meta = SnapshotMeta {
        id: String::new(),
        commit: String::new(),
        kind: kind.to_string(),
        label: label.to_string(),
        timestamp_ms,
        head_sha: state.head_sha.clone(),
        head_ref: state.head_ref,
        merge_head: state.merge_head,
        worktree,
        worktree_base,
        session,
    };
    let message = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    let commit = run(
        cwd,
        &[
            "commit-tree",
            &state.worktree_tree,
            "-p",
            &state.head_sha,
            "-p",
            &meta_commit,
            "-m",
            &message,
        ],
    )?;

    let id = format!("{}-{}", timestamp_ms, &commit[..commit.len().min(8)]);
    run(
        cwd,
        &[
            "update-ref",
            &format!("{}/{}", SNAPSHOT_REF_PREFIX, id),
            &commit,
        ],
    )?;

    meta.id = id;
    meta.commit = commit;
    Ok(meta)
}

/// A worktree path as a grouping key: a trailing separator does not make a
/// different worktree.
fn worktree_key(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        path
    } else {
        trimmed
    }
}

/// The worktree key of a snapshot, `None` when it records no worktree.
fn snapshot_worktree_key(meta: &SnapshotMeta) -> Option<&str> {
    meta.worktree.as_ref().map(|w| worktree_key(&w.path))
}

/// v4 restore points — snapshot `cwd` before an agent turn.
///
/// Dedupe: when HEAD, the merge state, the index (`index-info` blob) and the
/// worktree tree all equal those of the latest `agent-turn` snapshot of the
/// same worktree, that snapshot is returned with `reused: true` and nothing
/// is written. A turn that changed nothing therefore adds no restore point.
///
/// After a new capture, that worktree's `agent-turn` snapshots beyond the
/// `DEFAULT_TURNS_PER_WORKTREE` newest are deleted.
///
/// `Ok(None)` when there is no HEAD. Lock-free by design, see the module doc.
pub(crate) fn capture_agent_turn_inner(
    cwd: &str,
    worktree: SnapshotWorktree,
    session: SnapshotSession,
    label: &str,
) -> Result<Option<TurnCapture>, String> {
    let Some(state) = capture_state(cwd)? else {
        return Ok(None);
    };
    let key = worktree_key(&worktree.path).to_string();

    let all = list_snapshots_inner(cwd)?; // newest first
    let latest = all
        .iter()
        .find(|s| s.kind == AGENT_TURN_KIND && snapshot_worktree_key(s) == Some(key.as_str()));
    if let Some(prev) = latest {
        if same_state(cwd, prev, &state) {
            return Ok(Some(TurnCapture {
                meta: prev.clone(),
                reused: true,
            }));
        }
    }

    let meta = write_snapshot(
        cwd,
        state,
        AGENT_TURN_KIND,
        label,
        Some(worktree),
        None,
        Some(session),
    )?;
    // The snapshot exists at this point: a failed cap must not report the
    // capture as failed. The next prune (repository open) catches up.
    if let Err(e) = cap_turns_of_worktree(cwd, &key, DEFAULT_TURNS_PER_WORKTREE) {
        eprintln!("[snapshot] capping agent turns of {} failed: {}", key, e);
    }
    Ok(Some(TurnCapture {
        meta,
        reused: false,
    }))
}

/// Whether `prev` recorded exactly `state`. Any read that fails counts as a
/// difference: a new snapshot is the safe answer.
fn same_state(cwd: &str, prev: &SnapshotMeta, state: &CapturedState) -> bool {
    // headRef counts: a branch change alone (same sha) must not reuse the old
    // snapshot, or restoring it would put HEAD back on the wrong branch.
    if prev.head_sha != state.head_sha
        || prev.head_ref != state.head_ref
        || prev.merge_head != state.merge_head
    {
        return false;
    }
    let tree = run(cwd, &["rev-parse", &format!("{}^{{tree}}", prev.commit)]);
    if tree.as_deref() != Ok(state.worktree_tree.as_str()) {
        return false;
    }
    let info = run(
        cwd,
        &["rev-parse", &format!("{}^2:index-info", prev.commit)],
    );
    if info.as_deref() != Ok(state.info_blob.as_str()) {
        return false;
    }
    // A change of flags alone is a new state too.
    let flags = run(
        cwd,
        &[
            "rev-parse",
            "--quiet",
            "--verify",
            &format!("{}^2:index-flags", prev.commit),
        ],
    )
    .ok()
    .filter(|s| !s.is_empty());
    flags == state.flags_blob
}

/// Delete the `agent-turn` refs of worktree `key` beyond the `max` newest.
fn cap_turns_of_worktree(cwd: &str, key: &str, max: usize) -> Result<usize, String> {
    let all = list_snapshots_inner(cwd)?; // newest first
    let mut deleted = 0usize;
    for snap in all
        .iter()
        .filter(|s| s.kind == AGENT_TURN_KIND && snapshot_worktree_key(s) == Some(key))
        .skip(max)
    {
        delete_snapshot_ref(cwd, &snap.id)?;
        deleted += 1;
    }
    Ok(deleted)
}

fn delete_snapshot_ref(cwd: &str, id: &str) -> Result<(), String> {
    run(
        cwd,
        &[
            "update-ref",
            "-d",
            &format!("{}/{}", SNAPSHOT_REF_PREFIX, id),
        ],
    )
    .map(|_| ())
}

/// v4 restore points — what restoring snapshot `id` would undo: the files
/// that differ between its tree and the live worktree (untracked included),
/// the commits that would leave HEAD, and the branch HEAD would move to.
///
/// Reads only; the live tree is built in a scratch index (its blobs are
/// written to the object store, as for a capture). Lock-free by design.
pub(crate) fn compare_snapshot_inner(cwd: &str, id: &str) -> Result<SnapshotCompare, String> {
    let target = list_snapshots_inner(cwd)?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("snapshot {} not found", id))?;
    let live = LiveState::read(cwd)?;
    compare_against(cwd, &target, &live)
}

/// One answer of `compare_snapshots_inner`: the comparison, or why this
/// snapshot could not be compared (unknown id, unreadable objects).
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotCompareEntry {
    pub id: String,
    pub compare: Option<SnapshotCompare>,
    pub error: Option<String>,
}

/// v4 restore points — `compare_snapshot_inner` for several snapshots at
/// once: the snapshot list, the live tree (a full `add -A` into a scratch
/// index), HEAD and the current branch are read ONCE, then each snapshot is
/// diffed against them. One entry per id, in the order given; an unknown id
/// is an entry with `error`, not a failure of the whole batch.
pub(crate) fn compare_snapshots_inner(
    cwd: &str,
    ids: &[String],
) -> Result<Vec<SnapshotCompareEntry>, String> {
    let all = list_snapshots_inner(cwd)?;
    let live = LiveState::read(cwd)?;
    Ok(ids
        .iter()
        .map(|id| {
            let result = all
                .iter()
                .find(|s| &s.id == id)
                .ok_or_else(|| format!("snapshot {} not found", id))
                .and_then(|target| compare_against(cwd, target, &live));
            match result {
                Ok(compare) => SnapshotCompareEntry {
                    id: id.clone(),
                    compare: Some(compare),
                    error: None,
                },
                Err(e) => SnapshotCompareEntry {
                    id: id.clone(),
                    compare: None,
                    error: Some(e),
                },
            }
        })
        .collect())
}

/// What a compare reads from the live repository, shared by every snapshot
/// of a batch.
struct LiveState {
    tree: String,
    head_born: bool,
    branch: Option<String>,
}

impl LiveState {
    fn read(cwd: &str) -> Result<Self, String> {
        let dir = git_dir(cwd)?;
        let tree = live_worktree_tree(cwd, &dir)?;
        // An unborn HEAD (orphan branch) has no commit to leave: the files are
        // still worth listing, the commit side is empty.
        let head_born = run(cwd, &["rev-parse", "--verify", "--quiet", "HEAD"])
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        let branch = run(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .ok()
            .filter(|s| !s.is_empty());
        Ok(LiveState {
            tree,
            head_born,
            branch,
        })
    }
}

/// `target` against the live state `live`.
fn compare_against(
    cwd: &str,
    target: &SnapshotMeta,
    live: &LiveState,
) -> Result<SnapshotCompare, String> {
    let snap_tree = format!("{}^{{tree}}", target.commit);
    let raw = run_raw(
        cwd,
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "--no-ext-diff",
            "-z",
            &snap_tree,
            &live.tree,
        ],
    )?;
    let mut files: Vec<String> = raw
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect();
    files.sort();
    files.dedup();

    let (commits, commit_count) = if live.head_born {
        let not_snap_head = format!("^{}", target.head_sha);
        let commit_count = run(cwd, &["rev-list", "--count", "HEAD", &not_snap_head])?
            .parse::<usize>()
            .map_err(|e| format!("bad rev-list count: {}", e))?;
        let max = format!("-{}", COMPARE_MAX_COMMITS);
        let log = run(
            cwd,
            &["log", &max, "--format=%H%x1f%s", "HEAD", &not_snap_head],
        )?;
        let commits: Vec<CompareCommit> = log
            .lines()
            .filter_map(|line| {
                let (sha, subject) = line.split_once('\u{1f}')?;
                Some(CompareCommit {
                    sha: sha.to_string(),
                    subject: subject.to_string(),
                })
            })
            .collect();
        (commits, commit_count)
    } else {
        (Vec::new(), 0)
    };

    let branch_change = if live.branch != target.head_ref {
        Some(BranchChange {
            from: live.branch.clone(),
            to: target.head_ref.clone(),
        })
    } else {
        None
    };

    Ok(SnapshotCompare {
        file_count: files.len(),
        files,
        commits,
        commit_count,
        branch_change,
    })
}

/// All snapshots for `cwd`, newest first.
pub(crate) fn list_snapshots_inner(cwd: &str) -> Result<Vec<SnapshotMeta>, String> {
    // Unit separator between fields, record separator between refs: the
    // commit body is JSON and may contain anything but these control chars.
    let raw = run(
        cwd,
        &[
            "for-each-ref",
            "--format=%(refname:lstrip=3)%1f%(objectname)%1f%(contents:subject)%1e",
            SNAPSHOT_REF_PREFIX,
        ],
    )?;

    let mut out: Vec<SnapshotMeta> = Vec::new();
    for record in raw.split('\u{1e}') {
        let record = record.trim_matches(['\n', '\r']);
        if record.is_empty() {
            continue;
        }
        let mut parts = record.split('\u{1f}');
        let (id, commit, subject) = match (parts.next(), parts.next(), parts.next()) {
            (Some(a), Some(b), Some(c)) => (a, b, c),
            _ => continue,
        };
        // A ref whose message is not our JSON is ignored rather than fatal:
        // the namespace is user-visible and could hold hand-made refs.
        let Ok(mut meta) = serde_json::from_str::<SnapshotMeta>(subject) else {
            continue;
        };
        meta.id = id.to_string();
        meta.commit = commit.to_string();
        out.push(meta);
    }

    out.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms).then(b.id.cmp(&a.id)));
    Ok(out)
}

/// Restore the repo to the state captured by snapshot `id`.
///
/// A `pre-restore` snapshot is taken first, so the restore is itself
/// undoable: the returned meta is the redo target.
///
/// Uses plumbing (`update-ref` / `read-tree`) rather than `checkout`, so it
/// cannot refuse on a dirty tree, which is the whole point of an undo.
///
/// Lock-free by design, see the module doc.
pub(crate) fn restore_snapshot_inner(cwd: &str, id: &str) -> Result<SnapshotMeta, String> {
    let target = list_snapshots_inner(cwd)?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("snapshot {} not found", id))?;

    // ── 0. A branch checked out in another worktree is refused before
    //    anything is written. `update-ref` + `symbolic-ref` never refuse it
    //    (unlike `checkout`): that worktree's branch would move back under
    //    it, its commits reachable only from the reflog.
    if let Some(branch) = target.head_ref.as_deref() {
        refuse_branch_in_other_worktree(cwd, branch)?;
    }

    let redo = create_snapshot_inner(cwd, "pre-restore", &format!("before restoring {}", id))?
        .ok_or_else(|| "cannot snapshot current state before restore".to_string())?;

    // Listed now, before HEAD moves: a failure here writes nothing.
    let root = run(cwd, &["rev-parse", "--show-toplevel"])?;
    let removal = Removal {
        paths: paths_to_remove(cwd, &target.commit, &redo.commit)?,
        current_tree: Some(format!("{}^{{tree}}", redo.commit)),
        flags: index_flags(&root)?,
        root,
    };

    // ── 1. HEAD. Move the ref, never `checkout`: the worktree is fixed in
    //    step 2 anyway, and `checkout` would refuse on a dirty tree.
    //
    //    Every ref move here is labelled with `-m`. Without it git writes a
    //    reflog entry with an EMPTY message, which shows up as a blank row in
    //    the Time Machine timeline and, worse, as an unexplained line in the
    //    user's own `git reflog`. Caught in manual QA.
    let reason = format!("gitwand: restore snapshot {}", id);
    match target.head_ref.as_deref() {
        Some(branch) => {
            let full = format!("refs/heads/{}", branch);
            run(cwd, &["update-ref", "-m", &reason, &full, &target.head_sha])?;
            run(cwd, &["symbolic-ref", "-m", &reason, "HEAD", &full])?;
        }
        None => {
            run(
                cwd,
                &[
                    "update-ref",
                    "-m",
                    &reason,
                    "--no-deref",
                    "HEAD",
                    &target.head_sha,
                ],
            )?;
        }
    }

    apply_snapshot_state(cwd, &target, &removal)?;

    Ok(redo)
}

/// A path as a comparable key, the same whether it exists or not: `.` and
/// `..` folded lexically, then its nearest existing ancestor canonicalised
/// (symlinks such as macOS's `/var` → `/private/var`, case on
/// case-insensitive volumes) and the missing components appended. So a
/// worktree folder moved away still compares equal to its record, spelled
/// `<common>/worktrees/<name>/../../../wt/.git` or not. Mirrored by
/// `snapshotCanonicalKey` in dev-server.mjs.
///
/// Absolute paths only: a relative one would be resolved against the
/// process's directory, which means nothing here (every caller passes git's
/// absolute output or a path joined to one).
fn canonical_key(path: &str) -> PathBuf {
    use std::path::Component;
    debug_assert!(
        Path::new(path).is_absolute(),
        "canonical_key takes absolute paths only: {}",
        path
    );
    let mut folded = PathBuf::new();
    for c in Path::new(path).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                // `..` above the root stays at the root, as `path.resolve` does.
                if !matches!(
                    folded.components().next_back(),
                    Some(Component::RootDir) | Some(Component::Prefix(_)) | None
                ) {
                    folded.pop();
                }
            }
            other => folded.push(other),
        }
    }
    let mut existing = folded.clone();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&existing) {
            let mut out = real;
            for part in missing.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match existing.file_name() {
            Some(name) => {
                missing.push(name.to_os_string());
                existing.pop();
            }
            None => return folded,
        }
    }
}

/// `Err` when `refs/heads/<branch>` is checked out in a worktree other than
/// the one of `cwd`, naming that worktree as `git worktree list` gives it.
/// Like `git checkout`, a branch another worktree is rebasing or bisecting
/// (its HEAD detached meanwhile) counts too: `rebase-merge/head-name` or
/// `rebase-apply/head-name` naming the branch, or `BISECT_START` holding it.
pub(crate) fn refuse_branch_in_other_worktree(cwd: &str, branch: &str) -> Result<(), String> {
    let own = canonical_key(&run(cwd, &["rev-parse", "--show-toplevel"])?);
    let raw = run(cwd, &["worktree", "list", "--porcelain"])?;
    let wanted = format!("refs/heads/{}", branch);
    let common = common_git_dir(cwd)?;
    for (index, block) in raw.split("\n\n").enumerate() {
        let mut path: Option<&str> = None;
        let mut on_branch = false;
        let mut detached = false;
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                path = Some(p);
            } else if line.strip_prefix("branch ") == Some(wanted.as_str()) {
                on_branch = true;
            } else if line == "detached" {
                detached = true;
            }
        }
        let Some(p) = path else { continue };
        if (!on_branch && !detached) || canonical_key(p) == own {
            continue;
        }
        if on_branch {
            return Err(format!(
                "branch {} is checked out in another worktree ({})",
                branch, p
            ));
        }
        // The first block is always the main worktree, whose git dir is the
        // common dir itself.
        let dir = if index == 0 {
            Some(common.clone())
        } else {
            linked_git_dir(&common, p)
        };
        if let Some(what) = dir.and_then(|d| operation_on_branch(&d, branch, &wanted)) {
            return Err(format!(
                "branch {} is being {} in another worktree ({})",
                branch, what, p
            ));
        }
    }
    Ok(())
}

/// The repository's common git dir (the main worktree's git dir), absolute.
fn common_git_dir(cwd: &str) -> Result<PathBuf, String> {
    let raw = run(cwd, &["rev-parse", "--git-common-dir"])?;
    Ok(Path::new(cwd).join(raw))
}

/// The git dir of the linked worktree recorded at `path`, found as git finds
/// it: the `<common>/worktrees/<name>` whose `gitdir` file points at
/// `<path>/.git`. Never by running git in `path`, whose folder may be gone,
/// moved, or now hold another repository. A relative `gitdir` (git >= 2.48
/// `--relative-paths`) is relative to its `worktrees/<name>` directory. Both
/// sides are compared through `canonical_key`: `..` folded, the nearest
/// existing ancestor canonicalised and the missing components appended, so a
/// folder gone or moved still matches its record.
pub(crate) fn linked_git_dir(common: &Path, path: &str) -> Option<PathBuf> {
    let want = canonical_key(&Path::new(path).join(".git").to_string_lossy());
    std::fs::read_dir(common.join("worktrees"))
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|dir| {
            // Relative (git >= 2.48 `--relative-paths`) means relative to
            // this `worktrees/<name>` directory, not to the process.
            std::fs::read_to_string(dir.join("gitdir"))
                .map(|g| canonical_key(&dir.join(g.trim()).to_string_lossy()) == want)
                .unwrap_or(false)
        })
}

/// `Some("rebased")` / `Some("bisected")` when the worktree whose git dir is
/// `dir` is rebasing or bisecting `wanted` (`refs/heads/<branch>`), as git
/// itself reads it (`is_worktree_being_rebased` / `_bisected`).
fn operation_on_branch(dir: &Path, branch: &str, wanted: &str) -> Option<&'static str> {
    let read = |rel: &str| {
        std::fs::read_to_string(dir.join(rel))
            .ok()
            .map(|s| s.trim().to_string())
    };
    for rel in ["rebase-merge/head-name", "rebase-apply/head-name"] {
        if read(rel).as_deref() == Some(wanted) {
            return Some("rebased");
        }
    }
    // BISECT_START holds the branch's short name (or a sha when detached).
    match read("BISECT_START") {
        Some(s) if s == branch || s == wanted => Some("bisected"),
        _ => None,
    }
}

/// The files a restore removes: paths in the `pre-restore` capture's tree
/// (`redo`) that the target snapshot's tree lacks. Taken from the capture
/// itself, so every one of them is held by the undo, whatever the ignore
/// rules were then or are now, and a file created after the capture is never
/// touched. Root-relative paths (`--no-relative` against a `diff.relative`
/// config). Computed before anything is written.
fn paths_to_remove(cwd: &str, target: &str, redo: &str) -> Result<Vec<String>, String> {
    let out = run_raw(
        cwd,
        &[
            "diff",
            "--no-relative",
            "--no-renames",
            "--name-only",
            "-z",
            "--diff-filter=A",
            &format!("{}^{{tree}}", target),
            &format!("{}^{{tree}}", redo),
        ],
    )?;
    Ok(out
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect())
}

/// Remove `paths` (relative to `root`) BEFORE `read-tree` rewrites the
/// worktree, while each one still names the file the capture took: after
/// it, a parent restored as a symlink would send the unlink outside the repo,
/// and on a case-insensitive volume `foo.txt` would be the `Foo.txt` just
/// written. Files and symlinks only (a nested repository's folder stays);
/// a path with a symlink among its parents is skipped. Then every folder
/// this emptied goes, up to `root`; one that was already empty stays. Best
/// effort: a file left behind loses nothing.
fn remove_paths(root: &Path, paths: &[String]) {
    let mut parents: Vec<PathBuf> = Vec::new();
    for rel in paths {
        let full = root.join(rel);
        let mut parent_ok = true;
        let mut d = full.parent();
        while let Some(dir) = d {
            if dir == root || !dir.starts_with(root) {
                break;
            }
            match std::fs::symlink_metadata(dir) {
                Ok(m) if m.is_dir() => {}
                _ => {
                    parent_ok = false;
                    break;
                }
            }
            d = dir.parent();
        }
        if !parent_ok {
            continue;
        }
        let is_file = std::fs::symlink_metadata(&full)
            .map(|m| !m.is_dir())
            .unwrap_or(false);
        if is_file && std::fs::remove_file(&full).is_ok() {
            if let Some(parent) = full.parent() {
                parents.push(parent.to_path_buf());
            }
        }
    }
    // Each folder once, deepest first, so a child goes before its parent.
    parents.sort();
    parents.dedup();
    parents.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    for dir in parents {
        let mut d = dir.as_path();
        while d != root && d.starts_with(root) {
            // `remove_dir` refuses a non-empty folder: that is the check.
            if std::fs::remove_dir(d).is_err() {
                break;
            }
            match d.parent() {
                Some(p) => d = p,
                None => break,
            }
        }
    }
}

/// Runs git in `cwd`, on the index file `index` when given; raw stdout.
fn git_bytes(cwd: &str, index: Option<&Path>, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = git_cmd();
    cmd.args(args).current_dir(cwd);
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;
    if !out.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

/// Index flags a restore must carry over, as index-info carries no flags:
/// the paths whose entry is skip-worktree (local edits git does not look
/// at, that no snapshot holds: `add -A` takes the index blob) and those that
/// are assume-unchanged (a speed hint; `read-tree -u --reset` still checks
/// their file, as `git reset --hard` does).
#[derive(Default)]
pub(crate) struct IndexFlags {
    pub skip_worktree: Vec<Vec<u8>>,
    pub assume_unchanged: Vec<Vec<u8>>,
}

/// The live index's `IndexFlags` (`ls-files -v`: tag `S`/`s` for
/// skip-worktree, a lowercase tag for assume-unchanged), relative to the
/// worktree's top level `top` (run there: from a subfolder, `ls-files` lists
/// only what is under it), as raw bytes: a name that is not UTF-8 must reach
/// `update-index` unchanged.
pub(crate) fn index_flags(top: &str) -> Result<IndexFlags, String> {
    Ok(parse_index_flags(&git_bytes(
        top,
        None,
        &["ls-files", "-v", "-z"],
    )?))
}

/// The tag of an `ls-files -v -z` entry, when it carries a flag.
fn flag_tag(entry: &[u8]) -> Option<u8> {
    match (entry.first(), entry.get(1)) {
        (Some(&tag), Some(b' ')) if tag.is_ascii_lowercase() || tag == b'S' => Some(tag),
        _ => None,
    }
}

/// The `ls-files -v -z` entries that carry a flag, each NUL-terminated: the
/// `index-flags` blob of a snapshot, read back by `parse_index_flags`.
fn flagged_entries(listing: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for e in listing.split(|b| *b == 0).filter(|e| flag_tag(e).is_some()) {
        out.extend_from_slice(e);
        out.push(0);
    }
    out
}

fn parse_index_flags(listing: &[u8]) -> IndexFlags {
    let mut flags = IndexFlags::default();
    for e in listing.split(|b| *b == 0) {
        let Some(tag) = flag_tag(e) else { continue };
        let path = e[2..].to_vec();
        if tag.is_ascii_lowercase() {
            flags.assume_unchanged.push(path.clone());
        }
        if tag.eq_ignore_ascii_case(&b'S') {
            flags.skip_worktree.push(path);
        }
    }
    flags
}

/// `rel` (raw bytes, top-level relative) under `top`.
fn rel_path(top: &str, rel: &[u8]) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Path::new(top).join(std::ffi::OsStr::from_bytes(rel))
    }
    #[cfg(not(unix))]
    {
        Path::new(top).join(String::from_utf8_lossy(rel).as_ref())
    }
}

/// The flags `target` recorded (`index-flags`), none for a snapshot that
/// recorded none or predates them.
fn recorded_flags(cwd: &str, target: &SnapshotMeta) -> IndexFlags {
    git_bytes(
        cwd,
        None,
        &[
            "cat-file",
            "blob",
            &format!("{}^2:index-flags", target.commit),
        ],
    )
    .map(|b| parse_index_flags(&b))
    .unwrap_or_default()
}

/// Runs `update-index <flag> -z --stdin` in `top` on the index file `index`
/// (the live one when `None`) for `paths`.
fn update_index_paths(
    top: &str,
    index: Option<&Path>,
    flag: &str,
    paths: &[&[u8]],
) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut input: Vec<u8> = Vec::new();
    for p in paths {
        input.extend_from_slice(p);
        input.push(0);
    }
    update_index_stdin(top, index, &[flag, "-z", "--stdin"], &input)
}

/// Runs `update-index <args>` in `top` on the index file `index` (the live
/// one when `None`), `input` fed from a scratch file: a pipe written while
/// its stderr fills up could block both processes.
fn update_index_stdin(
    top: &str,
    index: Option<&Path>,
    args: &[&str],
    input: &[u8],
) -> Result<(), String> {
    let mut full = vec!["update-index"];
    full.extend_from_slice(args);
    git_stdin(top, index, &full, input).map(|_| ())
}

/// Runs `git <args>` in `top` on the index file `index` (the live one when
/// `None`), `input` fed from a scratch file (a pipe written while its stderr
/// fills up could block both processes); its stdout.
fn git_stdin(
    top: &str,
    index: Option<&Path>,
    args: &[&str],
    input: &[u8],
) -> Result<Vec<u8>, String> {
    let list = scratch(&git_dir(top)?, "restore-paths");
    let run_it = (|| -> Result<Vec<u8>, String> {
        std::fs::write(&list, input)
            .map_err(|e| format!("failed to write the path list: {}", e))?;
        let file = std::fs::File::open(&list)
            .map_err(|e| format!("failed to open the path list: {}", e))?;
        let mut cmd = git_cmd();
        cmd.args(args).current_dir(top).stdin(Stdio::from(file));
        if let Some(index) = index {
            cmd.env("GIT_INDEX_FILE", index);
        }
        let out = cmd
            .output()
            .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;
        if !out.status.success() {
            return Err(format!(
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(out.stdout)
    })();
    let _ = std::fs::remove_file(&list);
    run_it
}

/// Gives each of the skip-worktree `paths` that `tree` holds as a file the
/// entry `tree` has, its bit set, in the live index: `read-tree -u --reset
/// tree` then finds the entry already right and leaves the file alone, its
/// local edits with it, whatever the tree holds and even when the path is
/// untracked now (an undo puts back a skip-worktree file that the restore
/// had taken out of the index).
fn pin_skip_worktree(top: &str, tree: &str, paths: &[&[u8]]) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let wanted: std::collections::HashSet<&[u8]> = paths.iter().copied().collect();
    let listing = git_bytes(top, None, &["ls-tree", "-r", "-z", "--full-tree", tree])?;
    let mut info: Vec<u8> = Vec::new();
    let mut pinned: Vec<&[u8]> = Vec::new();
    // `<mode> <type> <sha>\t<path>`: split at the first tab.
    for e in listing.split(|b| *b == 0) {
        let Some(tab) = e.iter().position(|b| *b == b'\t') else {
            continue;
        };
        let (head, path) = (&e[..tab], &e[tab + 1..]);
        let mut parts = head.split(|b| *b == b' ');
        let (Some(mode), Some(b"blob"), Some(sha)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let Some(p) = wanted.get(path) {
            info.extend_from_slice(mode);
            info.push(b' ');
            info.extend_from_slice(sha);
            info.push(b'\t');
            info.extend_from_slice(path);
            info.push(0);
            pinned.push(p);
        }
    }
    if info.is_empty() {
        return Ok(());
    }
    update_index_stdin(top, None, &["-z", "--index-info"], &info)?;
    update_index_paths(top, None, "--skip-worktree", &pinned)
}

/// Sets `flags` again, in the index file `index` (the live one when
/// `None`), on each path (top-level relative) that it holds at stage 0: a
/// path the restored state lacks, or holds as a conflict, is left as it is.
fn mark_index_flags(top: &str, index: Option<&Path>, flags: &IndexFlags) -> Result<(), String> {
    if flags.skip_worktree.is_empty() && flags.assume_unchanged.is_empty() {
        return Ok(());
    }
    let listed = git_bytes(top, index, &["ls-files", "-s", "-z"])?;
    // `<mode> <sha> <stage>\t<path>`: split at the first tab, the path may
    // hold more. Each stage-0 path with its blob.
    let blobs: std::collections::HashMap<&[u8], &[u8]> = listed
        .split(|b| *b == 0)
        .filter_map(|e| {
            let tab = e.iter().position(|b| *b == b'\t')?;
            let head = &e[..tab];
            if !head.ends_with(b" 0") {
                return None;
            }
            let sha = head.split(|b| *b == b' ').nth(1)?;
            Some((&e[tab + 1..], sha))
        })
        .collect();
    let held: std::collections::HashSet<&[u8]> = blobs.keys().copied().collect();
    fn held_of<'a>(paths: &'a [Vec<u8>], held: &std::collections::HashSet<&[u8]>) -> Vec<&'a [u8]> {
        paths
            .iter()
            .map(Vec::as_slice)
            .filter(|p| held.contains(p))
            .collect()
    }
    update_index_paths(
        top,
        index,
        "--skip-worktree",
        &held_of(&flags.skip_worktree, &held),
    )?;
    // Assume-unchanged only where the file is the entry's blob: on a file
    // the restore wrote with an unstaged edit, the bit would hide the edit
    // from status, `add -A` and the next snapshot.
    let assumed = held_of(&flags.assume_unchanged, &held);
    let assumed: Vec<&[u8]> = matching_blobs(top, &assumed, &blobs);
    update_index_paths(top, index, "--assume-unchanged", &assumed)
}

/// The `paths` whose file on disk hashes to their blob in `blobs`. None when
/// they cannot be hashed: the bit is then left off, which hides nothing.
fn matching_blobs<'a>(
    top: &str,
    paths: &[&'a [u8]],
    blobs: &std::collections::HashMap<&[u8], &[u8]>,
) -> Vec<&'a [u8]> {
    // `--stdin-paths` takes one path a line: a file, not a newline in its name.
    let files: Vec<&[u8]> = paths
        .iter()
        .copied()
        .filter(|p| !p.contains(&b'\n') && rel_path(top, p).is_file())
        .collect();
    if files.is_empty() {
        return Vec::new();
    }
    let mut input = Vec::new();
    for p in &files {
        input.extend_from_slice(p);
        input.push(b'\n');
    }
    let Ok(out) = git_stdin(top, None, &["hash-object", "--stdin-paths"], &input) else {
        return Vec::new();
    };
    files
        .into_iter()
        .zip(out.split(|b| *b == b'\n'))
        .filter(|(p, sha)| blobs.get(p) == Some(sha))
        .map(|(p, _)| p)
        .collect()
}

/// What was there before the restore, all read before HEAD moves. Step 2a
/// of `apply_snapshot_state` removes root-relative `paths` under the
/// worktree's top level `root`; step 2 primes the index with `current_tree`,
/// the `pre-restore` capture's tree, so it rewrites only what differs;
/// the `flags` paths (see `IndexFlags`) keep their file and their bit.
/// `Removal::none()` for a fresh worktree, where nothing was there before.
pub(crate) struct Removal {
    pub root: String,
    pub paths: Vec<String>,
    pub current_tree: Option<String>,
    pub flags: IndexFlags,
}

impl Removal {
    pub(crate) fn none() -> Self {
        Removal {
            root: String::new(),
            paths: Vec::new(),
            current_tree: None,
            flags: IndexFlags::default(),
        }
    }
}

/// Steps 2–4 of a restore: the working tree, the exact index (conflict
/// stages included) and the merge state of `target`, in `cwd`. HEAD is the
/// caller's. Shared by the in-place restore and, v3.13, the restore into a
/// new worktree (`worktree::restore`).
pub(crate) fn apply_snapshot_state(
    cwd: &str,
    target: &SnapshotMeta,
    remove: &Removal,
) -> Result<(), String> {
    // A skip-worktree file holds local edits git does not look at and no
    // snapshot captures (see `IndexFlags`): the restore must not write over
    // it nor delete it, and step 3's index, rebuilt from index-info, which
    // carries no flags, must keep its bit (and the assume-unchanged ones
    // theirs), or the undo writes over it next. The flags are those of the
    // live index and, for a path it does not track, those `target` recorded
    // (an undo: the restore took the file out of the index). A path the live
    // index tracks without a flag keeps none: the user cleared it, and the
    // file's edits are what the restore must undo. In a fresh worktree
    // (`current_tree` none) none apply: it is a full checkout written from
    // the snapshot's tree, with no local edits to keep, and a sparse
    // checkout's bits would hide every edit outside its cone. Index commands
    // run from the top level, which these paths are relative to.
    let top = if remove.root.is_empty() {
        cwd
    } else {
        remove.root.as_str()
    };
    // Only an undo's: the target is the `pre-restore` capture of a restore,
    // which may have taken a skip-worktree file out of the index. In any
    // other snapshot, an untracked file now at a recorded path is not that
    // file, and the target's content is written.
    let mut owned = if remove.current_tree.is_some() && target.kind == "pre-restore" {
        recorded_flags(cwd, target)
    } else {
        IndexFlags::default()
    };
    if !(owned.skip_worktree.is_empty() && owned.assume_unchanged.is_empty()) {
        // Unreadable, the live index cannot say which paths it no longer
        // tracks: then no recorded flag applies.
        let listed = git_bytes(top, None, &["ls-files", "-z"]);
        if listed.is_err() {
            owned = IndexFlags::default();
        }
        let listed = listed.unwrap_or_default();
        let tracked: std::collections::HashSet<&[u8]> = listed.split(|b| *b == 0).collect();
        owned
            .assume_unchanged
            .retain(|p| !tracked.contains(p.as_slice()));
        // A recorded skip-worktree path keeps its file only if there is one:
        // pinned without a file, the bit would hide that `read-tree` never
        // wrote the target's (the file deleted since the snapshot).
        owned.skip_worktree.retain(|p| {
            !tracked.contains(p.as_slice()) && rel_path(top, p).symlink_metadata().is_ok()
        });
    }
    // A live skip-worktree path with no file, outside a sparse checkout (where
    // that is the point of the bit): the user deleted it. Its bit goes, so
    // `read-tree` writes the target's file instead of the bit hiding it
    // missing.
    let sparse = run(top, &["config", "--bool", "core.sparseCheckout"]).as_deref() == Ok("true");
    let (live_skip, unskip): (Vec<Vec<u8>>, Vec<Vec<u8>>) = remove
        .flags
        .skip_worktree
        .iter()
        .cloned()
        .partition(|p| sparse || rel_path(top, p).symlink_metadata().is_ok());
    owned.skip_worktree.extend(live_skip);
    owned
        .assume_unchanged
        .extend(remove.flags.assume_unchanged.iter().cloned());
    let flags = &owned;
    let dir = git_dir(cwd)?;
    let target_tree = format!("{}^{{tree}}", target.commit);

    // ── 2p. Prime the live index with the state before the restore, so step
    //    2 rewrites only what differs. `read-tree -u` rewrites every path
    //    whose index entry does not match the file on disk: against the live
    //    index as it is, that is every untracked file (the index does not
    //    hold them) and, after an earlier restore, every file (step 3's index
    //    has no stat data). A restore, or its undo, gave unchanged files a
    //    new mtime (QA 2026-12-11), which editors, watchers and incremental
    //    builds read as an edit. `read-tree -m <pre-restore tree>` keeps the
    //    stat data and the flags of every entry whose content matches and
    //    takes the untracked files in; the refresh then hashes only those and
    //    what changed. `-m` refuses an index with conflicts or a file with
    //    unstaged edits (the usual case with an agent at work): then
    //    `read-tree --reset` (the index only) reads the tree, its flags set
    //    again, and the refresh hashes every file.
    //
    //    Best effort, all of it: HEAD has already moved, so nothing here may
    //    stop the restore. If it cannot be primed, step 2 runs against the
    //    index as it is, as before this priming. Step 3 replaces the index
    //    anyway; if step 2 fails, the index as it was before the priming
    //    (kept in `backup`) goes back, so the untracked files it took in do
    //    not read as staged.
    let mut keep_files: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut backup: Option<PathBuf> = None;
    // No priming without a backup to put back. An index that does not exist
    // yet has none: a failure removes the one the priming made.
    let mut had_no_index = false;
    let current = remove.current_tree.as_deref().filter(|_| {
        let live = dir.join("index");
        if !live.exists() {
            had_no_index = true;
            return true;
        }
        let copy = scratch(&dir, "restore-backup");
        if copy_index(&live, &copy).is_ok() {
            backup = Some(copy);
            true
        } else {
            let _ = std::fs::remove_file(&copy);
            false
        }
    });
    let may_touch_index = current.is_some();
    if let Some(current) = current {
        // The index is replaced once either read succeeds; setting the
        // flags again after `--reset` is best effort.
        let primed = git_bytes(top, None, &["read-tree", "-m", current]).is_ok()
            || (git_bytes(top, None, &["read-tree", "--reset", current]).is_ok() && {
                let _ = mark_index_flags(top, None, flags);
                true
            });
        if primed {
            // Exit status ignored: a stale entry is simply written by step 2.
            // After `--reset` this hashes every file, untracked ones too: no
            // more than before the priming, when `read-tree -u` wrote each
            // one the target holds (step 2a deletes the others).
            // `--really-refresh`: assume-unchanged entries too, whose stale
            // stat data otherwise makes `read-tree -u` refuse the restore
            // ("not uptodate") when the target changes their file.
            let _ = git_bytes(top, None, &["update-index", "-q", "--really-refresh"]);
        }
    }

    // ── 2s. Skip-worktree files, primed or not (their local edits are in no
    //    snapshot). One the target does not track: `read-tree -u` refuses to
    //    delete it while it holds local edits, and step 2a would delete them.
    //    Out of the index instead, it stays on disk, untracked, as the target
    //    has it. One the target tracks gets the target's entry, its bit set:
    //    its file stays as it is. `remove.paths` are decoded lossily
    //    (`paths_to_remove`): the flag paths, raw bytes, are compared the
    //    same way. Best effort.
    //    Without a backup of the index (priming skipped), the index is not
    //    touched: the files the target lacks are only kept out of step 2a,
    //    and `read-tree -u` refuses to delete or overwrite one with local
    //    edits: the restore then fails with nothing lost.
    if remove.current_tree.is_some() {
        if may_touch_index {
            let unskip: Vec<&[u8]> = unskip.iter().map(Vec::as_slice).collect();
            let _ = update_index_paths(top, None, "--no-skip-worktree", &unskip);
        }
        let removing: std::collections::HashSet<&str> =
            remove.paths.iter().map(String::as_str).collect();
        let (gone, kept): (Vec<&[u8]>, Vec<&[u8]>) = flags
            .skip_worktree
            .iter()
            .map(Vec::as_slice)
            .partition(|p| removing.contains(String::from_utf8_lossy(p).as_ref()));
        if !may_touch_index || update_index_paths(top, None, "--force-remove", &gone).is_ok() {
            keep_files.extend(gone.iter().map(|p| String::from_utf8_lossy(p).into_owned()));
        }
        if may_touch_index {
            let _ = pin_skip_worktree(top, &target_tree, &kept);
        }
    }

    // ── 2a. Files the snapshot does not have. `read-tree -u` only rewrites
    //    paths it knows, so a file created after the snapshot would survive
    //    the restore, while the confirmation (built from `compare_snapshot`,
    //    which counts it) says it goes away. See `paths_to_remove` and
    //    `remove_paths` for why the list comes from the `pre-restore`
    //    capture and why they go before `read-tree`.
    let to_remove: Vec<String> = remove
        .paths
        .iter()
        .filter(|p| !keep_files.contains(p.as_str()))
        .cloned()
        .collect();
    remove_paths(Path::new(&remove.root), &to_remove);

    // ── 2. Working tree + index from the snapshot's tree. The live index
    //    then matches the HEAD and files just written, even if step 3 fails.
    let read = run(cwd, &["read-tree", "-u", "--reset", &target_tree]);
    if let Some(copy) = backup {
        if read.is_err() {
            let _ = std::fs::rename(&copy, dir.join("index"));
        }
        let _ = std::fs::remove_file(&copy);
    } else if had_no_index && read.is_err() {
        let _ = std::fs::remove_file(dir.join("index"));
    }
    read?;

    // ── 3. Exact index, including conflict stages 1/2/3.
    //
    //    Built in a SCRATCH index and moved into place only once
    //    `update-index` has succeeded. Emptying the live index first and
    //    repopulating it in place is the obvious shape, but it leaves the
    //    repo with a wiped index whenever the second step fails (truncated
    //    meta blob, a mode git rejects, an aggressive `gc --prune=now`,
    //    disk full): every tracked file then reads as deleted-from-index,
    //    with no rollback and no obvious recovery for the user.
    //
    //    A scratch `GIT_INDEX_FILE` that does not exist yet starts out empty,
    //    so no explicit `read-tree --empty` is needed. The final `rename` is
    //    within the git dir, hence same-filesystem and atomic. It bypasses
    //    git's `index.lock` protocol, which is acceptable here because the
    //    caller holds the repo write guard for the whole restore; the
    //    alternative (`write-tree` on the scratch index) is not available,
    //    since `write-tree` refuses an index carrying conflict stages.
    let info_path = scratch(&dir, "restore");
    let staged_index = scratch(&dir, "restore-index");
    let info = run(
        cwd,
        &[
            "cat-file",
            "blob",
            &format!("{}^2:index-info", target.commit),
        ],
    )?;
    std::fs::write(&info_path, format!("{}\n", info))
        .map_err(|e| format!("failed to write index-info: {}", e))?;
    let applied = (|| -> Result<(), String> {
        let file = std::fs::File::open(&info_path)
            .map_err(|e| format!("failed to open index-info: {}", e))?;
        let out = git_cmd()
            .args(["update-index", "--index-info"])
            .env("GIT_INDEX_FILE", &staged_index)
            .stdin(Stdio::from(file))
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("failed to run git update-index: {}", e))?;
        if !out.status.success() {
            return Err(format!(
                "git update-index --index-info failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        // Best effort: HEAD and the files are the snapshot's already, and
        // an index without these bits beats the one step 2 left.
        let _ = mark_index_flags(top, Some(&staged_index), flags);
        std::fs::rename(&staged_index, dir.join("index"))
            .map_err(|e| format!("failed to install the restored index: {}", e))
    })();
    let _ = std::fs::remove_file(&info_path);
    let _ = std::fs::remove_file(&staged_index);
    applied?;

    // ── 4. Merge state, made to MATCH the snapshot in both directions.
    //
    //    `read-tree` restores index stages but knows nothing about MERGE_HEAD,
    //    so this has to be driven explicitly. Writing it when the snapshot had
    //    one is the obvious half; clearing it when the snapshot did NOT is the
    //    half that matters just as much. Rewinding past the start of a merge
    //    while leaving MERGE_HEAD on disk makes `git status` report "you are
    //    still merging" over a tree that no longer contains the merge, and
    //    turns the next commit into a merge commit that silently re-merges the
    //    branch the user just undid.
    let merge_head_path = dir.join("MERGE_HEAD");
    match target.merge_head {
        Some(ref mh) => {
            std::fs::write(&merge_head_path, format!("{}\n", mh))
                .map_err(|e| format!("failed to restore MERGE_HEAD: {}", e))?;
        }
        None => {
            if merge_head_path.exists() {
                std::fs::remove_file(&merge_head_path)
                    .map_err(|e| format!("failed to clear MERGE_HEAD: {}", e))?;
            }
            // MERGE_MSG is git's prefilled merge commit message. Left behind,
            // it silently becomes the default message for the user's next,
            // unrelated commit.
            let merge_msg_path = dir.join("MERGE_MSG");
            if merge_msg_path.exists() {
                std::fs::remove_file(&merge_msg_path)
                    .map_err(|e| format!("failed to clear MERGE_MSG: {}", e))?;
            }
        }
    }

    Ok(())
}

/// Delete snapshot refs older than `max_age_days`, beyond `max_count`, or,
/// for `agent-turn` snapshots, beyond `max_turns_per_worktree` in their
/// worktree; newest kept. Returns the number of refs deleted.
///
/// `max_count` counts every kind but `agent-turn`, so agent turns never push
/// out the user's other snapshots; `agent-turn` snapshots are capped per
/// `worktree.path` instead. The age limit applies to all.
///
/// Only refs are deleted; the objects are reclaimed by git's own `gc`, which
/// is why a snapshot costs nothing once pruned.
pub(crate) fn prune_snapshots_inner(
    cwd: &str,
    max_age_days: u32,
    max_count: usize,
    max_turns_per_worktree: usize,
) -> Result<usize, String> {
    // Refuse the degenerate retention rather than obey it. A 0-day or 0-count
    // cap means "delete every snapshot", which is never what someone
    // configuring a safety net intends, and this is the last layer before the
    // refs actually go. The frontend clamps at the input and guards again in
    // `useSnapshots.prune`; both of those are one edit away from regressing,
    // and a hand-edited settings file bypasses them entirely.
    if max_age_days < 1 || max_count < 1 || max_turns_per_worktree < 1 {
        return Err(format!(
            "refusing a retention that would delete every snapshot \
             (max_age_days={}, max_count={}, max_turns_per_worktree={})",
            max_age_days, max_count, max_turns_per_worktree
        ));
    }

    let all = list_snapshots_inner(cwd)?; // newest first
    let cutoff = now_ms().saturating_sub(u64::from(max_age_days) * 86_400_000);

    let mut deleted = 0usize;
    let mut others = 0usize;
    let mut turns_per_worktree: std::collections::HashMap<&str, usize> =
        std::collections::HashMap::new();
    for snap in &all {
        let too_many = if snap.kind == AGENT_TURN_KIND {
            let seen = turns_per_worktree
                .entry(snapshot_worktree_key(snap).unwrap_or(""))
                .or_insert(0);
            *seen += 1;
            *seen > max_turns_per_worktree
        } else {
            others += 1;
            others > max_count
        };
        let too_old = snap.timestamp_ms < cutoff;
        if !too_many && !too_old {
            continue;
        }
        delete_snapshot_ref(cwd, &snap.id)?;
        deleted += 1;
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    impl TempRepo {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "gitwand-snapshot-test-{}-{}-{}",
                std::process::id(),
                n,
                nanos
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.com"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            repo
        }

        fn cwd(&self) -> &str {
            self.path.to_str().unwrap()
        }

        fn git(&self, args: &[&str]) -> std::process::Output {
            let out = Command::new(git_binary())
                .args(args)
                .current_dir(&self.path)
                .output()
                .unwrap_or_else(|e| panic!("git {:?} failed to spawn: {}", args, e));
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            out
        }

        /// Like `git`, but with `GIT_INDEX_FILE` pointed at a scratch index.
        fn git_with_index(&self, index: &std::path::Path, args: &[&str]) -> String {
            let out = Command::new(git_binary())
                .args(args)
                .env("GIT_INDEX_FILE", index)
                .current_dir(&self.path)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }

        /// Like `git`, but tolerates a non-zero exit (merge conflicts).
        fn git_may_fail(&self, args: &[&str]) {
            let _ = Command::new(git_binary())
                .args(args)
                .current_dir(&self.path)
                .output();
        }

        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }
    }

    #[test]
    fn snapshot_keeps_worktree_metadata() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        let wt = SnapshotWorktree {
            path: "/x/repo.worktrees/fix".into(),
            branch: Some("task/fix".into()),
            name: "fix".into(),
        };
        let meta = create_snapshot_with(repo.cwd(), "removal", "Remove fix", Some(wt.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(meta.worktree.as_ref(), Some(&wt));
        let listed = list_snapshots_inner(repo.cwd()).unwrap();
        assert_eq!(listed[0].worktree.as_ref(), Some(&wt));
        // A subject written before v3.13 has no `worktree` and still parses.
        let old = r#"{"id":"","commit":"","kind":"manual","label":"x","timestampMs":1,"headSha":"a","headRef":null,"mergeHead":null}"#;
        let parsed: SnapshotMeta = serde_json::from_str(old).unwrap();
        assert!(parsed.worktree.is_none());
        // And one without worktree metadata does not write the key.
        let plain = create_snapshot_inner(repo.cwd(), "manual", "p")
            .unwrap()
            .unwrap();
        assert!(!serde_json::to_string(&plain).unwrap().contains("worktree"));
    }

    #[test]
    fn create_captures_untracked_and_unstaged() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("a.txt", "v2\n");
        repo.write("u.txt", "untracked\n");

        let meta = create_snapshot_inner(repo.cwd(), "manual", "test")
            .expect("snapshot failed")
            .expect("expected a snapshot");

        assert_eq!(meta.kind, "manual");
        assert_eq!(meta.head_ref.as_deref(), Some("main"));

        // Both the modified tracked file and the untracked file are in the tree.
        let listing = String::from_utf8_lossy(
            &repo
                .git(&[
                    "ls-tree",
                    "--name-only",
                    &format!("{}^{{tree}}", meta.commit),
                ])
                .stdout,
        )
        .to_string();
        assert!(listing.contains("a.txt"), "listing: {}", listing);
        assert!(listing.contains("u.txt"), "listing: {}", listing);

        // No temp index leaked into the tree.
        assert!(
            !listing.contains("gitwand-snapshot"),
            "listing: {}",
            listing
        );
    }

    #[test]
    fn create_works_on_a_conflicted_index() {
        let repo = TempRepo::new();
        repo.write("a.txt", "base\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "base"]);
        repo.git(&["checkout", "-qb", "feat"]);
        repo.write("a.txt", "theirs\n");
        repo.git(&["commit", "-qam", "theirs"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "ours\n");
        repo.git(&["commit", "-qam", "ours"]);
        repo.git_may_fail(&["merge", "feat"]);

        let meta = create_snapshot_inner(repo.cwd(), "resolution", "pre-resolve")
            .expect("snapshot failed on conflicted index")
            .expect("expected a snapshot");

        assert!(meta.merge_head.is_some(), "MERGE_HEAD should be recorded");

        // The meta commit carries the three unmerged stages verbatim.
        let info = String::from_utf8_lossy(
            &repo
                .git(&["cat-file", "blob", &format!("{}^2:index-info", meta.commit)])
                .stdout,
        )
        .to_string();
        assert!(info.contains(" 1\ta.txt"), "info: {}", info);
        assert!(info.contains(" 2\ta.txt"), "info: {}", info);
        assert!(info.contains(" 3\ta.txt"), "info: {}", info);
    }

    #[test]
    fn create_on_repo_without_head_returns_none() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        assert_eq!(
            create_snapshot_inner(repo.cwd(), "manual", "x").unwrap(),
            None
        );
    }

    #[test]
    fn list_returns_newest_first() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);

        repo.write("a.txt", "v2\n");
        let first = create_snapshot_inner(repo.cwd(), "discard", "one")
            .unwrap()
            .unwrap();
        repo.write("a.txt", "v3\n");
        let second = create_snapshot_inner(repo.cwd(), "reset", "two")
            .unwrap()
            .unwrap();

        let list = list_snapshots_inner(repo.cwd()).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, second.id);
        assert_eq!(list[0].label, "two");
        assert_eq!(list[1].id, first.id);
        assert_eq!(list[1].kind, "discard");
    }

    #[test]
    fn restore_brings_back_worktree_untracked_and_deleted_files() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.write("k.txt", "keep\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("a.txt", "dirty\n");
        repo.write("u.txt", "untracked\n");

        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();

        // Destructive op: clobber the tracked file, delete both the untracked
        // file and a tracked one.
        repo.write("a.txt", "clobbered\n");
        std::fs::remove_file(repo.path.join("u.txt")).unwrap();
        std::fs::remove_file(repo.path.join("k.txt")).unwrap();

        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(redo.kind, "pre-restore");

        assert_eq!(
            std::fs::read_to_string(repo.path.join("a.txt")).unwrap(),
            "dirty\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path.join("u.txt")).unwrap(),
            "untracked\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path.join("k.txt")).unwrap(),
            "keep\n"
        );
    }

    #[test]
    fn restore_removes_untracked_files_the_snapshot_does_not_have() {
        let repo = TempRepo::new();
        repo.write(".gitignore", "*.log\n");
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("kept.txt", "in the snapshot\n");

        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();

        // After the snapshot: new untracked files (one in a new folder), and
        // an ignored one, which no snapshot ever holds.
        repo.write("new.txt", "after\n");
        repo.write("dir/deep.txt", "after\n");
        repo.write("build.log", "ignored\n");

        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        assert!(!repo.path.join("new.txt").exists());
        assert!(!repo.path.join("dir").exists());
        assert_eq!(
            std::fs::read_to_string(repo.path.join("kept.txt")).unwrap(),
            "in the snapshot\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path.join("build.log")).unwrap(),
            "ignored\n"
        );

        // The undo brings them back.
        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("new.txt")).unwrap(),
            "after\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path.join("dir/deep.txt")).unwrap(),
            "after\n"
        );
    }

    #[test]
    fn restore_keeps_files_ignored_now_but_not_in_the_snapshot_rules() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        // The snapshot predates the ignore rules.
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();

        repo.write(".gitignore", ".env\nnode_modules/\n");
        repo.git(&["add", ".gitignore"]);
        repo.git(&["commit", "-qm", "ignore"]);
        repo.write(".env", "SECRET=1\n");
        repo.write("node_modules/m/index.js", "x\n");
        std::fs::create_dir(repo.path.join("empty-before")).unwrap();

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        // The snapshot's tree has no .gitignore: both files would read as
        // untracked under its rules, yet no capture holds them.
        assert!(!repo.path.join(".gitignore").exists());
        assert_eq!(
            std::fs::read_to_string(repo.path.join(".env")).unwrap(),
            "SECRET=1\n"
        );
        assert!(repo.path.join("node_modules/m/index.js").exists());
        // An empty folder no capture could restore is left alone.
        assert!(repo.path.join("empty-before").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn restore_never_removes_through_a_symlink_it_brings_back() {
        let repo = TempRepo::new();
        let outside = repo.path.with_extension("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("x.txt"), "PRECIOUS\n").unwrap();
        repo.write("a.txt", "v1\n");
        std::os::unix::fs::symlink(&outside, repo.path.join("lib")).unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();

        // `lib` becomes a real folder holding a new file of the same name.
        repo.git(&["rm", "-q", "lib"]);
        repo.git(&["commit", "-qm", "real lib"]);
        repo.write("lib/x.txt", "mine\n");

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        assert_eq!(
            std::fs::read_to_string(outside.join("x.txt")).unwrap(),
            "PRECIOUS\n"
        );
        assert!(std::fs::symlink_metadata(repo.path.join("lib"))
            .unwrap()
            .file_type()
            .is_symlink());
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn restore_keeps_a_snapshot_file_whose_name_differs_only_in_case() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("Foo.txt", "snap\n");
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        std::fs::remove_file(repo.path.join("Foo.txt")).unwrap();
        repo.write("foo.txt", "now\n");
        // Only meaningful on a case-insensitive volume (macOS default).
        let insensitive = repo.path.join("FOO.TXT").exists();

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        let names: Vec<String> = std::fs::read_dir(&repo.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.eq_ignore_ascii_case("foo.txt"))
            .collect();
        assert_eq!(
            names,
            vec!["Foo.txt".to_string()],
            "insensitive={insensitive}"
        );
        assert_eq!(
            std::fs::read_to_string(repo.path.join("Foo.txt")).unwrap(),
            "snap\n"
        );
    }

    #[test]
    fn restore_rebuilds_conflict_stages() {
        let repo = TempRepo::new();
        repo.write("a.txt", "base\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "base"]);
        repo.git(&["checkout", "-qb", "feat"]);
        repo.write("a.txt", "theirs\n");
        repo.git(&["commit", "-qam", "theirs"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "ours\n");
        repo.git(&["commit", "-qam", "ours"]);
        repo.git_may_fail(&["merge", "feat"]);

        let snap = create_snapshot_inner(repo.cwd(), "resolution", "pre-resolve")
            .unwrap()
            .unwrap();

        // Simulate an auto-resolution: clean content, staged, stages gone.
        repo.write("a.txt", "resolved\n");
        repo.git(&["add", "a.txt"]);
        assert!(
            String::from_utf8_lossy(&repo.git(&["ls-files", "-u"]).stdout)
                .trim()
                .is_empty()
        );

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        let staged = String::from_utf8_lossy(&repo.git(&["ls-files", "-u"]).stdout).to_string();
        assert!(staged.contains(" 1\ta.txt"), "stages: {}", staged);
        assert!(staged.contains(" 2\ta.txt"), "stages: {}", staged);
        assert!(staged.contains(" 3\ta.txt"), "stages: {}", staged);

        let content = std::fs::read_to_string(repo.path.join("a.txt")).unwrap();
        assert!(content.contains("<<<<<<<"), "content: {}", content);
    }

    #[test]
    fn restore_clears_a_merge_started_after_the_snapshot() {
        let repo = TempRepo::new();
        repo.write("a.txt", "base\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "base"]);
        repo.git(&["checkout", "-qb", "feat"]);
        repo.write("a.txt", "theirs\n");
        repo.git(&["commit", "-qam", "theirs"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "ours\n");
        repo.git(&["commit", "-qam", "ours"]);

        // Snapshot taken with NO merge in progress.
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before merge")
            .unwrap()
            .unwrap();
        assert!(snap.merge_head.is_none());

        // The user then starts a merge that conflicts.
        repo.git_may_fail(&["merge", "feat"]);
        let dir = repo.path.join(".git");
        assert!(
            dir.join("MERGE_HEAD").exists(),
            "setup: merge should be in progress"
        );

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        // Rewinding past the merge must also rewind the merge STATE. Leaving
        // MERGE_HEAD behind makes `git status` say "you are still merging" and
        // turns the next commit into a merge commit that silently re-merges
        // the branch the user just undid.
        assert!(
            !dir.join("MERGE_HEAD").exists(),
            "MERGE_HEAD survived a restore to a pre-merge snapshot"
        );
        assert!(!dir.join("MERGE_MSG").exists(), "MERGE_MSG survived too");
        assert_eq!(
            std::fs::read_to_string(repo.path.join("a.txt")).unwrap(),
            "ours\n"
        );
    }

    #[test]
    fn restore_brings_back_a_merge_that_was_concluded() {
        let repo = TempRepo::new();
        repo.write("a.txt", "base\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "base"]);
        repo.git(&["checkout", "-qb", "feat"]);
        repo.write("a.txt", "theirs\n");
        repo.git(&["commit", "-qam", "theirs"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "ours\n");
        repo.git(&["commit", "-qam", "ours"]);
        repo.git_may_fail(&["merge", "feat"]);

        // Snapshot taken mid-merge, then the user concludes the merge.
        let snap = create_snapshot_inner(repo.cwd(), "resolution", "mid-merge")
            .unwrap()
            .unwrap();
        assert!(snap.merge_head.is_some());
        repo.write("a.txt", "resolved\n");
        repo.git(&["add", "a.txt"]);
        repo.git(&["commit", "-qm", "merged"]);
        let dir = repo.path.join(".git");
        assert!(!dir.join("MERGE_HEAD").exists(), "setup: merge concluded");

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        assert!(
            dir.join("MERGE_HEAD").exists(),
            "restoring a mid-merge snapshot must put the merge back in progress"
        );
    }

    /// QA 2026-12-11: a restore, then its undo, rewrote files neither of them
    /// changes (new mtime, same content). The live index does not hold the
    /// untracked files, and the one step 3 installs has no stat data, so
    /// `read-tree -u` took every such file for changed. A file the target and
    /// the current state agree on must keep its mtime.
    #[test]
    fn a_restore_and_its_undo_leave_unchanged_files_untouched() {
        let repo = TempRepo::new();
        repo.write("tracked.txt", "same\n");
        repo.write("edited.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        // An unstaged edit, the usual state with an agent at work: it makes
        // `read-tree -m` refuse, so the priming takes its other path.
        repo.write("edited.txt", "unstaged edit\n");
        repo.write("turn1.txt", "untracked, made in turn 1\n");
        let before_turn2 = create_snapshot_inner(repo.cwd(), "agent-turn", "turn 2")
            .unwrap()
            .unwrap();
        repo.write("turn2.txt", "made in turn 2\n");

        let stamp = |name: &str| {
            std::fs::metadata(repo.path.join(name))
                .unwrap()
                .modified()
                .unwrap()
        };
        let tracked = stamp("tracked.txt");
        let turn1 = stamp("turn1.txt");
        let edited = stamp("edited.txt");
        // A rewrite within the same second could keep the mtime.
        std::thread::sleep(std::time::Duration::from_millis(1100));

        let redo = restore_snapshot_inner(repo.cwd(), &before_turn2.id).unwrap();
        assert!(!repo.path.join("turn2.txt").exists());
        assert_eq!(stamp("tracked.txt"), tracked, "restore rewrote tracked.txt");
        assert_eq!(stamp("turn1.txt"), turn1, "restore rewrote turn1.txt");
        assert_eq!(stamp("edited.txt"), edited, "restore rewrote edited.txt");

        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        assert!(repo.path.join("turn2.txt").exists());
        assert_eq!(stamp("tracked.txt"), tracked, "undo rewrote tracked.txt");
        assert_eq!(stamp("turn1.txt"), turn1, "undo rewrote turn1.txt");
        assert_eq!(stamp("edited.txt"), edited, "undo rewrote edited.txt");
    }

    /// A skip-worktree file holds local edits git does not look at, and no
    /// snapshot captures them: a restore, and its undo, must neither write
    /// over the file nor drop its bit.
    #[test]
    fn a_restore_and_its_undo_keep_a_skip_worktree_file_and_its_bit() {
        let repo = TempRepo::new();
        repo.write("local.yml", "committed\n");
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        repo.write("local.yml", "my local edit\n");
        let snap = create_snapshot_inner(repo.cwd(), "agent-turn", "turn 2")
            .unwrap()
            .unwrap();
        repo.write("a.txt", "v2\n");

        let skipped = || {
            String::from_utf8_lossy(&repo.git(&["ls-files", "-t", "local.yml"]).stdout)
                .starts_with("S ")
        };
        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "my local edit\n"
        );
        assert!(skipped(), "restore dropped the skip-worktree bit");

        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "my local edit\n"
        );
        assert!(skipped(), "undo dropped the skip-worktree bit");
        assert_eq!(
            std::fs::read_to_string(repo.path.join("a.txt")).unwrap(),
            "v2\n"
        );
    }

    /// A skip-worktree file tracked after the snapshot: the target does not
    /// track it, so it leaves the index, but its local edits stay on disk
    /// (step 2a used to delete them); the undo, from the flags its snapshot
    /// recorded, puts the entry and its bit back without touching the file.
    #[test]
    fn a_restore_keeps_a_skip_worktree_file_the_target_does_not_track() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.write("local.yml", "committed\n");
        repo.git(&["add", "local.yml"]);
        repo.git(&["commit", "-qm", "c2"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        repo.write("local.yml", "my local edit\n");

        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "my local edit\n"
        );
        let tracked = String::from_utf8_lossy(&repo.git(&["ls-files", "local.yml"]).stdout)
            .trim()
            .to_string();
        assert_eq!(tracked, "", "the target does not track local.yml");

        // The undo puts it back in the index, skip-worktree, the file as it is.
        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "my local edit\n",
            "the undo wrote over the local edits"
        );
        let tag =
            String::from_utf8_lossy(&repo.git(&["ls-files", "-t", "local.yml"]).stdout).to_string();
        assert!(tag.starts_with("S "), "the undo dropped the bit: {tag:?}");
    }

    /// An assume-unchanged entry keeps its bit through a restore and its
    /// undo (index-info carries no flags), also when an unstaged edit
    /// elsewhere sends the priming down its `--reset` path. Its file is not
    /// protected: `read-tree -u --reset` checks it ignoring the bit, as
    /// `git reset --hard` does (git documents assume-unchanged as a speed
    /// hint, skip-worktree as the way to keep local edits).
    #[test]
    fn a_restore_and_its_undo_keep_the_assume_unchanged_bit() {
        let repo = TempRepo::new();
        repo.write("settings.json", "committed\n");
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.git(&["update-index", "--assume-unchanged", "settings.json"]);
        repo.write("a.txt", "unstaged\n");
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.write("b.txt", "after\n");

        let assumed = || {
            String::from_utf8_lossy(&repo.git(&["ls-files", "-v", "settings.json"]).stdout)
                .starts_with("h ")
        };
        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert!(assumed(), "restore dropped the assume-unchanged bit");
        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        assert!(assumed(), "undo dropped the assume-unchanged bit");
        assert!(repo.path.join("b.txt").exists());
    }

    /// A skip-worktree file whose committed content changed since the
    /// snapshot: the restore gives it the snapshot's entry and keeps the bit
    /// and the local edits (it used to write the snapshot's blob over them).
    #[test]
    fn a_restore_keeps_a_skip_worktree_file_whose_blob_differs_in_the_target() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        // Not only skip-worktree paths: `add -A .` refuses a pathspec that
        // matches nothing else.
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.write("local.yml", "v2\n");
        repo.git(&["commit", "-qam", "c2"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        repo.write("local.yml", "my local edit\n");

        let redo = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        let state = || {
            (
                std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
                String::from_utf8_lossy(&repo.git(&["ls-files", "-t", "local.yml"]).stdout)
                    .to_string(),
            )
        };
        let (file, tag) = state();
        assert_eq!(file, "my local edit\n");
        assert!(tag.starts_with("S "), "restore dropped the bit: {tag:?}");
        let staged =
            String::from_utf8_lossy(&repo.git(&["ls-files", "-s", "local.yml"]).stdout).to_string();
        let v1 = String::from_utf8_lossy(&repo.git(&["rev-parse", "HEAD:local.yml"]).stdout)
            .trim()
            .to_string();
        assert!(
            staged.contains(&v1),
            "the entry is not the snapshot's: {staged}"
        );

        restore_snapshot_inner(repo.cwd(), &redo.id).unwrap();
        let (file, tag) = state();
        assert_eq!(file, "my local edit\n");
        assert!(tag.starts_with("S "), "undo dropped the bit: {tag:?}");
    }

    /// A bit the snapshot recorded but the user has cleared since: the file's
    /// edits are undone like any other, and the bit does not come back.
    #[test]
    fn a_restore_ignores_a_recorded_bit_the_live_index_has_cleared() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.git(&["update-index", "--no-skip-worktree", "local.yml"]);
        repo.write("local.yml", "agent edit\n");

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "v1\n",
            "the edit survived the restore"
        );
        let tag =
            String::from_utf8_lossy(&repo.git(&["ls-files", "-t", "local.yml"]).stdout).to_string();
        assert!(tag.starts_with("H "), "the cleared bit came back: {tag:?}");
    }

    /// A file recorded skip-worktree, deleted since: the restore writes it
    /// back instead of pinning an entry whose bit would hide it missing.
    #[test]
    fn a_restore_writes_back_a_recorded_skip_worktree_file_deleted_since() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.git(&["update-index", "--no-skip-worktree", "local.yml"]);
        repo.git(&["rm", "-q", "local.yml"]);
        repo.git(&["commit", "-qm", "c2"]);

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "v1\n"
        );
    }

    /// An untracked file now at a path a (non-undo) snapshot recorded as
    /// skip-worktree is not that file: the snapshot's content comes back.
    #[test]
    fn a_recorded_bit_does_not_pin_an_unrelated_untracked_file() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.git(&["update-index", "--no-skip-worktree", "local.yml"]);
        repo.git(&["rm", "-q", "--cached", "local.yml"]);
        repo.git(&["commit", "-qm", "c2"]);
        repo.write("local.yml", "generated\n");

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "v1\n"
        );
    }

    /// A skip-worktree file the user deleted (no sparse checkout): the
    /// restore writes it back and drops the bit, which would hide it missing.
    #[test]
    fn a_restore_writes_back_a_deleted_skip_worktree_file() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.git(&["update-index", "--skip-worktree", "local.yml"]);
        std::fs::remove_file(repo.path.join("local.yml")).unwrap();

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("local.yml")).unwrap(),
            "v1\n"
        );
        let tag =
            String::from_utf8_lossy(&repo.git(&["ls-files", "-t", "local.yml"]).stdout).to_string();
        assert!(tag.starts_with("H "), "the bit still hides it: {tag:?}");
    }

    /// The assume-unchanged bit is not set again on a file the restore wrote
    /// with an unstaged edit: it would hide the edit.
    #[test]
    fn a_restore_leaves_assume_unchanged_off_a_file_with_a_restored_edit() {
        let repo = TempRepo::new();
        repo.write("settings.json", "committed\n");
        repo.write("a.txt", "a\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("settings.json", "unstaged edit\n");
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.write("settings.json", "committed\n");
        repo.git(&["update-index", "--assume-unchanged", "settings.json"]);

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.path.join("settings.json")).unwrap(),
            "unstaged edit\n"
        );
        let tag = String::from_utf8_lossy(&repo.git(&["ls-files", "-v", "settings.json"]).stdout)
            .to_string();
        assert!(
            tag.starts_with("H "),
            "the bit hides the restored edit: {tag:?}"
        );
    }

    #[test]
    fn restore_moves_head_back_after_a_reset() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("a.txt", "v2\n");
        repo.git(&["commit", "-qam", "c2"]);
        let before = String::from_utf8_lossy(&repo.git(&["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();

        let snap = create_snapshot_inner(repo.cwd(), "reset", "before reset")
            .unwrap()
            .unwrap();
        repo.git(&["reset", "--hard", "HEAD~1"]);

        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();

        let after = String::from_utf8_lossy(&repo.git(&["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();
        assert_eq!(after, before);
        // Still on the branch, not detached.
        let head_ref =
            String::from_utf8_lossy(&repo.git(&["symbolic-ref", "--short", "HEAD"]).stdout)
                .trim()
                .to_string();
        assert_eq!(head_ref, "main");
    }

    #[test]
    fn a_failing_index_restore_leaves_an_index_matching_the_restored_tree() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.write("b.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        repo.write("b.txt", "staged edit\n");
        repo.git(&["add", "b.txt"]);
        let before = String::from_utf8_lossy(&repo.git(&["ls-files", "-s"]).stdout).to_string();
        assert!(!before.trim().is_empty(), "setup: index must not be empty");

        // Hand-build a snapshot whose meta blob is NOT valid index-info, which
        // is what a truncated blob or an aggressive `gc --prune=now` looks
        // like from the restore's point of view.
        let worktree_tree = String::from_utf8_lossy(&repo.git(&["write-tree"]).stdout)
            .trim()
            .to_string();
        repo.write("garbage-info", "this is not index-info\n");
        let bad_blob =
            String::from_utf8_lossy(&repo.git(&["hash-object", "-w", "garbage-info"]).stdout)
                .trim()
                .to_string();
        std::fs::remove_file(repo.path.join("garbage-info")).unwrap();
        let meta_index = repo.path.join(".git").join("test-meta-index");
        repo.git_with_index(
            &meta_index,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("100644,{},index-info", bad_blob),
            ],
        );
        let meta_tree = repo.git_with_index(&meta_index, &["write-tree"]);
        let _ = std::fs::remove_file(&meta_index);
        let meta_commit =
            String::from_utf8_lossy(&repo.git(&["commit-tree", &meta_tree, "-m", "meta"]).stdout)
                .trim()
                .to_string();
        let head = String::from_utf8_lossy(&repo.git(&["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();
        let meta_json = format!(
            r#"{{"id":"","commit":"","kind":"manual","label":"bad","timestampMs":1,"headSha":"{}","headRef":"main","mergeHead":null}}"#,
            head
        );
        let bad_commit = String::from_utf8_lossy(
            &repo
                .git(&[
                    "commit-tree",
                    &worktree_tree,
                    "-p",
                    &head,
                    "-p",
                    &meta_commit,
                    "-m",
                    &meta_json,
                ])
                .stdout,
        )
        .trim()
        .to_string();
        repo.git(&[
            "update-ref",
            "refs/gitwand/snapshots/1-deadbeef",
            &bad_commit,
        ]);

        // The live index now differs from the snapshot's tree (b.txt unstaged).
        repo.git(&["reset", "-q", "b.txt"]);

        let res = restore_snapshot_inner(repo.cwd(), "1-deadbeef");
        assert!(
            res.is_err(),
            "restore should fail on an unusable index-info"
        );

        // HEAD and files are the snapshot's by then: the index must match its
        // tree. Never wiped (every tracked file would look deleted), and never
        // the pre-restore index either (the undone work would read as staged
        // in reverse, and the next commit would bring it back).
        let after = String::from_utf8_lossy(&repo.git(&["ls-files", "-s"]).stdout).to_string();
        assert_eq!(
            after, before,
            "the failed restore left an index that is not the restored tree"
        );
    }

    #[test]
    fn prune_respects_count_cap_and_keeps_newest() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);

        let mut ids = Vec::new();
        for i in 0..5 {
            repo.write("a.txt", &format!("v{}\n", i));
            ids.push(
                create_snapshot_inner(repo.cwd(), "manual", "x")
                    .unwrap()
                    .unwrap()
                    .id,
            );
        }

        let deleted = prune_snapshots_inner(repo.cwd(), 365, 2, 50).unwrap();
        assert_eq!(deleted, 3);

        let list = list_snapshots_inner(repo.cwd()).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, ids[4]);
        assert_eq!(list[1].id, ids[3]);
    }

    #[test]
    fn prune_refuses_a_retention_that_would_delete_everything() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        create_snapshot_inner(repo.cwd(), "manual", "keep me")
            .unwrap()
            .unwrap();

        for (days, count) in [(0u32, 200usize), (14, 0), (0, 0)] {
            assert!(
                prune_snapshots_inner(repo.cwd(), days, count, 50).is_err(),
                "days={} count={} should be refused",
                days,
                count
            );
        }
        assert_eq!(
            list_snapshots_inner(repo.cwd()).unwrap().len(),
            1,
            "the refused prune must not have deleted anything"
        );
    }

    #[test]
    fn prune_respects_age_cap() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
        create_snapshot_inner(repo.cwd(), "manual", "x")
            .unwrap()
            .unwrap();

        // Backdate the snapshot's ref message so it reads as older than the
        // cap, rather than using a 0-day cap, which is now refused outright.
        let snaps = list_snapshots_inner(repo.cwd()).unwrap();
        let old_meta = format!(
            r#"{{"id":"","commit":"","kind":"manual","label":"old","timestampMs":1,"headSha":"{}","headRef":"main","mergeHead":null}}"#,
            snaps[0].head_sha
        );
        let tree = format!("{}^{{tree}}", snaps[0].commit);
        let backdated = String::from_utf8_lossy(
            &repo
                .git(&[
                    "commit-tree",
                    &tree,
                    "-p",
                    &snaps[0].head_sha,
                    "-m",
                    &old_meta,
                ])
                .stdout,
        )
        .trim()
        .to_string();
        repo.git(&[
            "update-ref",
            "-d",
            &format!("refs/gitwand/snapshots/{}", snaps[0].id),
        ]);
        repo.git(&["update-ref", "refs/gitwand/snapshots/1-oldsnap", &backdated]);

        let deleted = prune_snapshots_inner(repo.cwd(), 1, 100, 50).unwrap();
        assert_eq!(deleted, 1);
        assert!(list_snapshots_inner(repo.cwd()).unwrap().is_empty());
    }

    // ── v4 restore points: agent-turn capture, dedupe, prune, compare ──

    fn commit_base(repo: &TempRepo) {
        repo.write("a.txt", "v1\n");
        repo.write("b.txt", "b1\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-qm", "c1"]);
    }

    fn wt_of(path: &str) -> SnapshotWorktree {
        SnapshotWorktree {
            path: path.to_string(),
            branch: Some("main".into()),
            name: "main".into(),
        }
    }

    fn session(turn: u32) -> SnapshotSession {
        SnapshotSession {
            key: "tab-1".into(),
            pty_session: Some(7),
            agent: "claude".into(),
            started_at_ms: 1_000,
            turn,
        }
    }

    fn turn(repo: &TempRepo, n: u32) -> TurnCapture {
        capture_agent_turn_inner(
            repo.cwd(),
            wt_of(repo.cwd()),
            session(n),
            &format!("Claude Code turn {}", n),
        )
        .unwrap()
        .unwrap()
    }

    fn stdout(repo: &TempRepo, args: &[&str]) -> String {
        String::from_utf8_lossy(&repo.git(args).stdout)
            .trim()
            .to_string()
    }

    #[test]
    fn capture_turn_writes_session_and_worktree() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let cap = turn(&repo, 1);
        assert!(!cap.reused);
        let list = list_snapshots_inner(repo.cwd()).unwrap();
        assert_eq!(list.len(), 1);
        let s = &list[0];
        assert_eq!(s.kind, "agent-turn");
        assert_eq!(s.label, "Claude Code turn 1");
        assert_eq!(s.id, cap.meta.id);
        assert_eq!(s.session.as_ref().map(|x| x.turn), Some(1));
        assert_eq!(s.session.as_ref(), Some(&session(1)));
        assert_eq!(
            s.worktree.as_ref().map(|w| w.path.as_str()),
            Some(repo.cwd())
        );
        // camelCase on the wire.
        let json = serde_json::to_string(&cap).unwrap();
        assert!(json.contains("\"ptySession\":7"), "{}", json);
        assert!(json.contains("\"startedAtMs\":1000"), "{}", json);
        assert!(json.contains("\"reused\":false"), "{}", json);
    }

    #[test]
    fn capture_turn_on_repo_without_head_returns_none() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        let out = capture_agent_turn_inner(repo.cwd(), wt_of(repo.cwd()), session(1), "x").unwrap();
        assert!(out.is_none());
    }

    #[test]
    fn capture_turn_reuses_when_nothing_changed() {
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.write("a.txt", "dirty\n");
        let first = turn(&repo, 1);
        let second = turn(&repo, 2);
        assert!(second.reused);
        assert_eq!(second.meta.id, first.meta.id);
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), 1);
    }

    #[test]
    fn capture_turn_new_on_any_change() {
        let repo = TempRepo::new();
        commit_base(&repo);
        turn(&repo, 1);
        // (a) an edit to a tracked file
        repo.write("a.txt", "v2\n");
        assert!(!turn(&repo, 2).reused, "tracked edit");
        // (b) a new untracked file
        repo.write("new.txt", "n\n");
        assert!(!turn(&repo, 3).reused, "untracked file");
        // (c) index only: the worktree is unchanged, only the stage moves
        repo.git(&["add", "a.txt"]);
        assert!(!turn(&repo, 4).reused, "index only");
        // (d) a commit (HEAD)
        repo.git(&["commit", "-qm", "c2"]);
        assert!(!turn(&repo, 5).reused, "HEAD moved");
        // (e) a branch change alone: same sha, same tree, same index. Reusing
        // turn 5 would restore "before turn 6" onto the old branch.
        repo.git(&["checkout", "-qb", "feature"]);
        let branch_only = turn(&repo, 6);
        assert!(!branch_only.reused, "branch changed");
        assert_eq!(branch_only.meta.head_ref.as_deref(), Some("feature"));
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), 6);
    }

    #[test]
    fn capture_turn_dedupes_per_worktree_only() {
        /// Removes the linked worktree's directory even when an assert panics.
        struct DirGuard(String);
        impl Drop for DirGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let repo = TempRepo::new();
        commit_base(&repo);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = DirGuard(linked.clone());
        // Both checkouts detached at the same commit, so HEAD, headRef, tree
        // and index are all equal: only the worktree key tells them apart.
        repo.git(&["worktree", "add", "-q", "--detach", &linked]);
        repo.git(&["checkout", "-q", "--detach"]);
        let in_linked = capture_agent_turn_inner(
            &linked,
            wt_of(&format!("{}/", linked)),
            session(1),
            "linked",
        )
        .unwrap()
        .unwrap();
        assert!(!in_linked.reused);
        assert_eq!(in_linked.meta.head_ref, None);
        // Same worktree, trailing separator aside: reused.
        let again = capture_agent_turn_inner(&linked, wt_of(&linked), session(2), "linked 2")
            .unwrap()
            .unwrap();
        assert!(
            again.reused,
            "trailing separator must not defeat the dedupe"
        );
        // The main checkout has identical state, but its own key.
        let main = turn(&repo, 1);
        assert!(!main.reused, "another worktree's turn must not dedupe");
    }

    #[test]
    fn prune_caps_turns_per_worktree() {
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.write("a.txt", "discarded\n");
        let discard = create_snapshot_inner(repo.cwd(), "discard", "d")
            .unwrap()
            .unwrap();
        for i in 0..55u32 {
            repo.write("a.txt", &format!("turn {}\n", i));
            assert!(!turn(&repo, i + 1).reused);
        }
        let list = list_snapshots_inner(repo.cwd()).unwrap();
        let turns: Vec<_> = list.iter().filter(|s| s.kind == "agent-turn").collect();
        assert_eq!(turns.len(), 50);
        // The newest are the ones kept.
        assert_eq!(turns[0].session.as_ref().unwrap().turn, 55);
        assert_eq!(turns[49].session.as_ref().unwrap().turn, 6);
        assert!(list.iter().any(|s| s.id == discard.id), "discard kept");
    }

    #[test]
    fn prune_global_cap_ignores_turns() {
        let repo = TempRepo::new();
        commit_base(&repo);
        for i in 0..2 {
            repo.write("a.txt", &format!("d{}\n", i));
            create_snapshot_inner(repo.cwd(), "discard", "d")
                .unwrap()
                .unwrap();
        }
        for i in 0..3u32 {
            repo.write("a.txt", &format!("t{}\n", i));
            turn(&repo, i + 1);
        }
        let deleted = prune_snapshots_inner(repo.cwd(), 365, 1, 50).unwrap();
        assert_eq!(deleted, 1);
        let list = list_snapshots_inner(repo.cwd()).unwrap();
        assert_eq!(list.iter().filter(|s| s.kind == "discard").count(), 1);
        assert_eq!(list.iter().filter(|s| s.kind == "agent-turn").count(), 3);
    }

    #[test]
    fn prune_caps_turns_with_the_parameter_and_refuses_zero() {
        let repo = TempRepo::new();
        commit_base(&repo);
        for i in 0..4u32 {
            repo.write("a.txt", &format!("t{}\n", i));
            turn(&repo, i + 1);
        }
        assert!(prune_snapshots_inner(repo.cwd(), 14, 200, 0).is_err());
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), 4);
        assert_eq!(prune_snapshots_inner(repo.cwd(), 14, 200, 2).unwrap(), 2);
        let list = list_snapshots_inner(repo.cwd()).unwrap();
        let turns: Vec<u32> = list
            .iter()
            .map(|s| s.session.as_ref().unwrap().turn)
            .collect();
        assert_eq!(turns, vec![4, 3]);
    }

    #[test]
    fn compare_lists_files_commits_and_branch() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        repo.write("b.txt", "b2\n");
        repo.write("a.txt", "v2\n");
        repo.git(&["commit", "-qam", "first"]);
        repo.write("c.txt", "c\n");
        repo.git(&["add", "c.txt"]);
        repo.git(&["commit", "-qm", "second"]);
        repo.git(&["rm", "-q", "c.txt"]);
        repo.git(&["commit", "-qm", "third undoes c"]);
        repo.git(&["checkout", "-qb", "feature"]);
        let newest = stdout(&repo, &["rev-parse", "HEAD"]);

        let cmp = compare_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(cmp.files, vec!["a.txt".to_string(), "b.txt".to_string()]);
        assert_eq!(cmp.file_count, 2);
        assert_eq!(cmp.commit_count, 3);
        assert_eq!(cmp.commits.len(), 3);
        assert_eq!(cmp.commits[0].sha, newest);
        assert_eq!(cmp.commits[0].subject, "third undoes c");
        assert_eq!(cmp.commits[2].subject, "first");
        assert_eq!(
            cmp.branch_change,
            Some(BranchChange {
                from: Some("feature".into()),
                to: Some("main".into()),
            })
        );
        let json = serde_json::to_string(&cmp).unwrap();
        assert!(json.contains("\"fileCount\":2"), "{}", json);
        assert!(json.contains("\"branchChange\""), "{}", json);
    }

    #[test]
    fn compare_sees_untracked_files_and_no_branch_change() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        let cmp = compare_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert!(cmp.files.is_empty());
        assert_eq!(cmp.commit_count, 0);
        assert_eq!(cmp.branch_change, None);
        repo.write("dir/untracked file.txt", "u\n");
        let cmp = compare_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(cmp.files, vec!["dir/untracked file.txt".to_string()]);
        // The compare never touched the live index.
        assert!(stdout(&repo, &["diff", "--cached", "--name-only"]).is_empty());
    }

    #[test]
    fn compare_caps_commits_at_20() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        for i in 0..25 {
            repo.git(&["commit", "-q", "--allow-empty", "-m", &format!("c{}", i)]);
        }
        let cmp = compare_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(cmp.commits.len(), 20);
        assert_eq!(cmp.commit_count, 25);
        assert_eq!(cmp.commits[0].subject, "c24");
    }

    #[test]
    fn compare_on_an_unborn_head_lists_files_without_commits() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "before")
            .unwrap()
            .unwrap();
        // An orphan branch: HEAD names a branch with no commit yet.
        repo.git(&["checkout", "-q", "--orphan", "fresh"]);
        repo.write("n.txt", "n\n");
        let cmp = compare_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(cmp.files, vec!["n.txt".to_string()]);
        assert_eq!(cmp.commit_count, 0);
        assert!(cmp.commits.is_empty());
        assert_eq!(
            cmp.branch_change,
            Some(BranchChange {
                from: Some("fresh".into()),
                to: Some("main".into()),
            })
        );
    }

    #[test]
    fn scratch_names_are_unique_within_a_millisecond() {
        let dir = std::path::Path::new("/x");
        let a = scratch(dir, "index");
        let b = scratch(dir, "index");
        assert_ne!(a, b);
    }

    #[test]
    fn scratch_index_copy_keeps_the_source_mtime() {
        // A fresh mtime on the copy makes git stop treating an entry edited
        // in the same second as racy, and a same-size edit then vanishes
        // from the snapshot tree. The copy must carry the source's times.
        let repo = TempRepo::new();
        commit_base(&repo);
        let src = repo.path.join(".git").join("index");
        let past = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options()
            .write(true)
            .open(&src)
            .unwrap()
            .set_times(
                std::fs::FileTimes::new()
                    .set_modified(past)
                    .set_accessed(past),
            )
            .unwrap();
        let dst = repo.path.join(".git").join("test-scratch-index");
        copy_index(&src, &dst).unwrap();
        let got = std::fs::metadata(&dst).unwrap().modified().unwrap();
        let _ = std::fs::remove_file(&dst);
        assert_eq!(got, past);
    }

    #[test]
    fn compare_unknown_id_errors() {
        let repo = TempRepo::new();
        commit_base(&repo);
        assert!(compare_snapshot_inner(repo.cwd(), "nope").is_err());
    }

    /// Removes a linked worktree's directory even when an assert panics.
    struct LinkedDir(String);
    impl Drop for LinkedDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn restore_refuses_a_branch_checked_out_in_another_worktree() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "on main")
            .unwrap()
            .unwrap();
        // main moves on, the main checkout leaves it, another worktree takes it.
        repo.write("a.txt", "v2\n");
        repo.git(&["commit", "-qam", "c2"]);
        let main_tip = stdout(&repo, &["rev-parse", "main"]);
        repo.git(&["checkout", "-qb", "side"]);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = LinkedDir(linked.clone());
        repo.git(&["worktree", "add", "-q", &linked, "main"]);
        repo.write("dirty.txt", "keep me\n");
        let before = list_snapshots_inner(repo.cwd()).unwrap().len();

        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch main is checked out in another worktree ("),
            "{}",
            err
        );
        // Nothing written: no pre-restore, main not moved, still on side,
        // the dirty file untouched.
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), before);
        assert_eq!(stdout(&repo, &["rev-parse", "main"]), main_tip);
        assert_eq!(stdout(&repo, &["symbolic-ref", "--short", "HEAD"]), "side");
        assert!(repo.path.join("dirty.txt").exists());
    }

    #[test]
    fn restore_allows_its_own_worktree_branch_from_a_linked_worktree() {
        // The check compares canonical paths: the linked worktree restoring
        // the branch it has checked out itself is not refused, even through a
        // path spelled with a trailing separator.
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.git(&["branch", "feature"]);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = LinkedDir(linked.clone());
        repo.git(&["worktree", "add", "-q", &linked, "feature"]);
        let spelled = format!("{}/", linked);
        let snap = create_snapshot_inner(&spelled, "manual", "on feature")
            .unwrap()
            .unwrap();
        std::fs::write(format!("{}/a.txt", linked), "changed\n").unwrap();
        restore_snapshot_inner(&spelled, &snap.id).unwrap();
        assert_eq!(
            std::fs::read_to_string(format!("{}/a.txt", linked)).unwrap(),
            "v1\n"
        );
    }

    #[test]
    fn compare_many_reads_each_id_and_reports_unknown_ones() {
        let repo = TempRepo::new();
        commit_base(&repo);
        let first = turn(&repo, 1).meta;
        repo.write("a.txt", "v2\n");
        repo.git(&["commit", "-qam", "c2"]);
        let second = turn(&repo, 2).meta;
        repo.write("new.txt", "n\n");

        let ids = vec![second.id.clone(), "nope".to_string(), first.id.clone()];
        let got = compare_snapshots_inner(repo.cwd(), &ids).unwrap();
        assert_eq!(
            got.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec![second.id.as_str(), "nope", first.id.as_str()]
        );
        // Each entry equals the single compare of the same snapshot.
        assert_eq!(
            got[0].compare.as_ref(),
            Some(&compare_snapshot_inner(repo.cwd(), &second.id).unwrap())
        );
        assert_eq!(
            got[2].compare.as_ref(),
            Some(&compare_snapshot_inner(repo.cwd(), &first.id).unwrap())
        );
        assert_eq!(got[2].compare.as_ref().unwrap().commit_count, 1);
        assert_eq!(got[0].compare.as_ref().unwrap().files, vec!["new.txt"]);
        assert!(got[0].error.is_none());
        assert_eq!(got[1].compare, None);
        assert_eq!(got[1].error.as_deref(), Some("snapshot nope not found"));
        // camelCase on the wire.
        let json = serde_json::to_string(&got[1]).unwrap();
        assert_eq!(
            json,
            r#"{"id":"nope","compare":null,"error":"snapshot nope not found"}"#
        );
        // An empty batch is an empty answer.
        assert!(compare_snapshots_inner(repo.cwd(), &[]).unwrap().is_empty());
    }

    fn git_in(dir: &str, args: &[&str]) -> std::process::Output {
        Command::new(git_binary())
            .args(args)
            .env("GIT_EDITOR", "true")
            .current_dir(dir)
            .output()
            .unwrap()
    }

    /// main has a snapshot on `feature`; a linked worktree has `feature`
    /// checked out, three commits ahead of where main diverged.
    fn feature_in_linked_worktree(repo: &TempRepo) -> (SnapshotMeta, String, LinkedDir) {
        commit_base(repo);
        repo.git(&["checkout", "-qb", "feature"]);
        for i in 1..=3 {
            repo.write("a.txt", &format!("feature {}\n", i));
            repo.git(&["commit", "-qam", &format!("f{}", i)]);
        }
        let snap = create_snapshot_inner(repo.cwd(), "manual", "on feature")
            .unwrap()
            .unwrap();
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "main side\n");
        repo.git(&["commit", "-qam", "m2"]);
        let linked = format!("{}-wt", repo.cwd());
        let guard = LinkedDir(linked.clone());
        repo.git(&["worktree", "add", "-q", &linked, "feature"]);
        (snap, linked, guard)
    }

    #[test]
    fn restore_refuses_a_branch_another_worktree_is_rebasing() {
        let repo = TempRepo::new();
        let (snap, linked, _guard) = feature_in_linked_worktree(&repo);
        // Stops on a conflict: that worktree's HEAD is detached, the branch
        // named in rebase-merge/head-name.
        assert!(!git_in(&linked, &["rebase", "main"]).status.success());
        let tip = stdout(&repo, &["rev-parse", "feature"]);
        let before = list_snapshots_inner(repo.cwd()).unwrap().len();
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being rebased in another worktree ("),
            "{}",
            err
        );
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), before);
        assert_eq!(stdout(&repo, &["rev-parse", "feature"]), tip);
        assert_eq!(stdout(&repo, &["symbolic-ref", "--short", "HEAD"]), "main");
    }

    #[test]
    fn restore_refuses_a_branch_another_worktree_is_bisecting() {
        let repo = TempRepo::new();
        let (snap, linked, _guard) = feature_in_linked_worktree(&repo);
        let out = git_in(&linked, &["bisect", "start", "feature", "feature~3"]);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being bisected in another worktree ("),
            "{}",
            err
        );
        // Bisect over: the branch is back, checked out there.
        git_in(&linked, &["bisect", "reset"]);
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.contains("is checked out in another worktree"),
            "{}",
            err
        );
    }

    #[test]
    fn restore_ignores_another_worktree_detached_with_no_operation() {
        let repo = TempRepo::new();
        let (snap, linked, _guard) = feature_in_linked_worktree(&repo);
        assert!(git_in(&linked, &["checkout", "-q", "--detach"])
            .status
            .success());
        restore_snapshot_inner(repo.cwd(), &snap.id).unwrap();
        assert_eq!(
            stdout(&repo, &["symbolic-ref", "--short", "HEAD"]),
            "feature"
        );
    }

    #[test]
    fn restore_refuses_a_rebased_branch_even_when_that_worktree_folder_moved() {
        let repo = TempRepo::new();
        let (snap, linked, _guard) = feature_in_linked_worktree(&repo);
        assert!(!git_in(&linked, &["rebase", "main"]).status.success());
        // The folder moved away (git still records the old path, as for a
        // removed one): git checkout still refuses the branch, so must we.
        let moved = format!("{}-moved", linked);
        let _moved_guard = LinkedDir(moved.clone());
        std::fs::rename(&linked, &moved).unwrap();
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being rebased in another worktree ("),
            "{}",
            err
        );
        // And when another repository now sits at that path.
        std::fs::create_dir_all(&linked).unwrap();
        git_in(&linked, &["init", "-q"]);
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.contains("is being rebased in another worktree"),
            "{}",
            err
        );
    }

    #[test]
    fn restore_refuses_a_branch_the_main_worktree_is_rebasing() {
        // Restoring from the linked worktree while the MAIN one rebases it.
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.git(&["checkout", "-qb", "feature"]);
        repo.write("a.txt", "feature\n");
        repo.git(&["commit", "-qam", "f1"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "main\n");
        repo.git(&["commit", "-qam", "m2"]);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = LinkedDir(linked.clone());
        repo.git(&["worktree", "add", "-q", &linked, "feature"]);
        let snap = create_snapshot_inner(&linked, "manual", "on feature")
            .unwrap()
            .unwrap();
        assert!(git_in(&linked, &["checkout", "-q", "--detach"])
            .status
            .success());
        repo.git(&["checkout", "-q", "feature"]);
        assert!(!git_in(repo.cwd(), &["rebase", "main"]).status.success());
        let err = restore_snapshot_inner(&linked, &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being rebased in another worktree ("),
            "{}",
            err
        );
    }

    #[test]
    fn restore_refuses_a_rebased_branch_in_a_worktree_recorded_with_relative_paths() {
        // git >= 2.48: `worktree add --relative-paths` writes a gitdir file
        // relative to `.git/worktrees/<name>`.
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.git(&["checkout", "-qb", "feature"]);
        repo.write("a.txt", "feature\n");
        repo.git(&["commit", "-qam", "f1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "on feature")
            .unwrap()
            .unwrap();
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "main\n");
        repo.git(&["commit", "-qam", "m2"]);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = LinkedDir(linked.clone());
        repo.git(&[
            "worktree",
            "add",
            "-q",
            "--relative-paths",
            &linked,
            "feature",
        ]);
        let recorded = std::fs::read_dir(repo.path.join(".git").join("worktrees"))
            .unwrap()
            .flatten()
            .map(|e| std::fs::read_to_string(e.path().join("gitdir")).unwrap())
            .next()
            .unwrap();
        assert!(
            !Path::new(recorded.trim()).is_absolute(),
            "expected a relative gitdir, got {}",
            recorded
        );
        assert!(!git_in(&linked, &["rebase", "main"]).status.success());
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being rebased in another worktree ("),
            "{}",
            err
        );
    }

    #[test]
    fn canonical_key_is_the_same_for_a_path_whether_it_exists_or_not() {
        let repo = TempRepo::new();
        let real = std::fs::canonicalize(&repo.path).unwrap();
        // Missing tail, spelled through `..`: the existing part canonicalised
        // (macOS /var → /private/var), the rest appended, `..` folded.
        let spelled = format!("{}/x/y/../../gone/.git", repo.cwd());
        assert_eq!(canonical_key(&spelled), real.join("gone").join(".git"));
        assert_eq!(canonical_key(&format!("{}/./", repo.cwd())), real);
    }

    #[test]
    fn restore_refuses_a_rebase_in_a_relative_paths_worktree_whose_folder_moved() {
        let repo = TempRepo::new();
        commit_base(&repo);
        repo.git(&["checkout", "-qb", "feature"]);
        repo.write("a.txt", "feature\n");
        repo.git(&["commit", "-qam", "f1"]);
        let snap = create_snapshot_inner(repo.cwd(), "manual", "on feature")
            .unwrap()
            .unwrap();
        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "main\n");
        repo.git(&["commit", "-qam", "m2"]);
        let linked = format!("{}-wt", repo.cwd());
        let _guard = LinkedDir(linked.clone());
        repo.git(&[
            "worktree",
            "add",
            "-q",
            "--relative-paths",
            &linked,
            "feature",
        ]);
        assert!(!git_in(&linked, &["rebase", "main"]).status.success());
        let moved = format!("{}-moved", linked);
        let _moved_guard = LinkedDir(moved.clone());
        std::fs::rename(&linked, &moved).unwrap();
        let tip = stdout(&repo, &["rev-parse", "feature"]);
        let before = list_snapshots_inner(repo.cwd()).unwrap().len();
        let err = restore_snapshot_inner(repo.cwd(), &snap.id).unwrap_err();
        assert!(
            err.starts_with("branch feature is being rebased in another worktree ("),
            "{}",
            err
        );
        assert_eq!(list_snapshots_inner(repo.cwd()).unwrap().len(), before);
        assert_eq!(stdout(&repo, &["rev-parse", "feature"]), tip);
        assert_eq!(stdout(&repo, &["symbolic-ref", "--short", "HEAD"]), "main");
    }
}
