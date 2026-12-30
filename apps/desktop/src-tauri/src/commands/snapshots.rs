//! Tauri command surface for repo snapshots (v3.8 Time Machine).
//!
//! Every command takes the repo guard and delegates to the lock-free engine
//! in `git::snapshot`. Destructive commands in `ops.rs` call the `*_inner`
//! functions directly instead, because they already hold the guard and
//! `repo_lock` is not reentrant.

use crate::git::repo_lock;
use crate::git::snapshot::{
    capture_agent_turn_inner, compare_snapshot_inner, compare_snapshots_inner,
    create_snapshot_inner, list_snapshots_inner, prune_snapshots_inner, restore_snapshot_inner,
    SnapshotCompare, SnapshotCompareEntry, SnapshotMeta, SnapshotSession, SnapshotWorktree,
    TurnCapture, DEFAULT_TURNS_PER_WORKTREE,
};
use crate::repo_registry::RepoDir;

#[tauri::command]
pub(crate) async fn snapshot_create(
    cwd: RepoDir,
    kind: String,
    label: String,
) -> Result<Option<SnapshotMeta>, String> {
    let _repo = repo_lock::write(cwd.as_str());
    create_snapshot_inner(cwd.as_str(), &kind, &label)
}

#[tauri::command]
pub(crate) async fn snapshot_list(cwd: RepoDir) -> Result<Vec<SnapshotMeta>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    list_snapshots_inner(cwd.as_str())
}

#[tauri::command]
pub(crate) async fn snapshot_restore(cwd: RepoDir, id: String) -> Result<SnapshotMeta, String> {
    let _repo = repo_lock::write(cwd.as_str());
    restore_snapshot_inner(cwd.as_str(), &id)
}

#[tauri::command]
pub(crate) async fn snapshot_prune(
    cwd: RepoDir,
    max_age_days: u32,
    max_count: usize,
    max_turns_per_worktree: Option<usize>,
) -> Result<usize, String> {
    let _repo = repo_lock::write(cwd.as_str());
    prune_snapshots_inner(
        cwd.as_str(),
        max_age_days,
        max_count,
        max_turns_per_worktree.unwrap_or(DEFAULT_TURNS_PER_WORKTREE),
    )
}

/// v4 restore points — snapshot the worktree before an agent turn, or return
/// the latest one of that worktree when nothing changed since (`reused`).
/// The write guard also serialises captures of the same worktree.
#[tauri::command]
pub(crate) async fn snapshot_capture_turn(
    cwd: RepoDir,
    worktree: SnapshotWorktree,
    session: SnapshotSession,
    label: String,
) -> Result<Option<TurnCapture>, String> {
    let _repo = repo_lock::write(cwd.as_str());
    capture_agent_turn_inner(cwd.as_str(), worktree, session, &label)
}

/// v4 restore points — what restoring snapshot `id` would undo.
#[tauri::command]
pub(crate) async fn snapshot_compare(cwd: RepoDir, id: String) -> Result<SnapshotCompare, String> {
    let _repo = repo_lock::read(cwd.as_str());
    compare_snapshot_inner(cwd.as_str(), &id)
}

/// v4 restore points — `snapshot_compare` for every row the restore pane
/// shows, in one call: the live tree is built once, under one read guard,
/// instead of once per row (each row queued behind the next turn capture's
/// write guard otherwise). An unknown id is an entry with `error`.
#[tauri::command]
pub(crate) async fn snapshot_compare_many(
    cwd: RepoDir,
    ids: Vec<String>,
) -> Result<Vec<SnapshotCompareEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    compare_snapshots_inner(cwd.as_str(), &ids)
}
