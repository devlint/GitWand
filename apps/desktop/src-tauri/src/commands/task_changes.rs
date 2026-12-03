//! v4 Files mode — Tauri command over `crate::worktree::changes`: what a
//! task changed since it left its target branch. Read-only.

use crate::git::repo_lock;
use crate::worktree::changes::{self, TaskChanges};
use std::path::PathBuf;

fn canonical_cwd(cwd: &str) -> Result<PathBuf, String> {
    crate::git::safe_repo_path(cwd.trim(), ".").map_err(|e| format!("invalid cwd: {e}"))
}

#[tauri::command]
pub(crate) async fn task_changes(cwd: String) -> Result<TaskChanges, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(&cwd)?;
        let _repo = repo_lock::read(&root.to_string_lossy());
        changes::task_changes_at(&root)
    })
    .await
    .map_err(|e| format!("task changes failed: {e}"))?
}
