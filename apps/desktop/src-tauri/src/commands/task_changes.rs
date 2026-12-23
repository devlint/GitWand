//! v4 Files mode — Tauri command over `crate::worktree::changes`: what a
//! task changed since it left its target branch. Read-only.

use crate::git::repo_lock;
use crate::repo_registry::RepoDir;
use crate::types::GitDiff;
use crate::worktree::changes::{
    self,
    diff::task_file_diff_at,
    standing::{ref_standing_at, RefStanding},
    TaskChanges,
};
use std::path::PathBuf;

fn canonical_cwd(cwd: &str) -> Result<PathBuf, String> {
    crate::git::safe_repo_path(cwd.trim(), ".").map_err(|e| format!("invalid cwd: {e}"))
}

#[tauri::command]
pub(crate) async fn task_changes(cwd: RepoDir) -> Result<TaskChanges, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        let _repo = repo_lock::read(&root.to_string_lossy());
        changes::task_changes_at(&root)
    })
    .await
    .map_err(|e| format!("task changes failed: {e}"))?
}

/// One file's diff between the task's merge-base (`task_changes`'s
/// `mergeBase`) and the working tree.
#[tauri::command]
pub(crate) async fn task_file_diff(
    cwd: RepoDir,
    path: String,
    merge_base: String,
    old_path: Option<String>,
) -> Result<GitDiff, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        let _repo = repo_lock::read(&root.to_string_lossy());
        task_file_diff_at(&cwd, &path, &merge_base, old_path.as_deref())
    })
    .await
    .map_err(|e| format!("task file diff failed: {e}"))?
}

/// A ref's standing against the task's `HEAD`: commits each side has that the
/// other lacks, plus the upstream and remote facts of the ref.
#[tauri::command]
pub(crate) async fn git_ahead_behind(cwd: RepoDir, r#ref: String) -> Result<RefStanding, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        let _repo = repo_lock::read(&root.to_string_lossy());
        ref_standing_at(&root, &r#ref)
    })
    .await
    .map_err(|e| format!("git ahead behind failed: {e}"))?
}
