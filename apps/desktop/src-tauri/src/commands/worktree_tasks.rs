//! v4 — Tauri commands of the task registry (`crate::worktree::tasks`): the
//! workspace's list of tasks, one per worktree. Thin: validate `cwd`, then
//! run the registry off the UI thread.

use crate::repo_registry::RepoDir;
use crate::worktree::agent_lock::{self, LockOutcome};
use crate::worktree::record;
use crate::worktree::tasks::{self, TaskEntry};
use serde::Serialize;
use std::path::{Path, PathBuf};

fn canonical_cwd(cwd: &str) -> Result<PathBuf, String> {
    crate::git::safe_repo_path(cwd.trim(), ".").map_err(|e| format!("invalid cwd: {e}"))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TasksSnapshot {
    pub(crate) tasks: Vec<TaskEntry>,
    /// Listed paths that have a `worktrees.json` record (GitWand made them).
    pub(crate) owned: Vec<String>,
    /// The remote's default branch, from `refs/remotes/origin/HEAD`; no network.
    pub(crate) default_branch: Option<String>,
    pub(crate) common_dir: String,
    /// Why the registry could not be read (a newer or damaged file): the
    /// front falls back to the plain worktree list.
    pub(crate) readonly_error: Option<String>,
}

/// `origin/HEAD`'s target without the remote (`origin/main` -> `main`).
fn default_branch(root: &Path) -> Option<String> {
    let out = crate::git::git_cmd()
        .args(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])
        .current_dir(root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let (_, name) = text.split_once('/')?;
    (!name.is_empty()).then(|| name.to_string())
}

pub(crate) fn sync_snapshot(cwd: &str, listed: &[String]) -> Result<TasksSnapshot, String> {
    let root = canonical_cwd(cwd)?;
    let common = record::common_dir(&root)?;
    agent_lock::cleanup_stale(&root);
    let owned = listed
        .iter()
        .filter(|p| record::find(&common, Path::new(p)).is_some())
        .cloned()
        .collect();
    let (tasks, readonly_error) = match tasks::sync(&common, listed) {
        Ok(t) => (t, None),
        Err(e) => (Vec::new(), Some(e)),
    };
    Ok(TasksSnapshot {
        tasks,
        owned,
        default_branch: default_branch(&root),
        common_dir: common.to_string_lossy().to_string(),
        readonly_error,
    })
}

async fn with_common<T: Send + 'static>(
    cwd: RepoDir,
    f: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        f(&record::common_dir(&root)?)
    })
    .await
    .map_err(|e| format!("task registry failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn tasks_sync(cwd: RepoDir, listed: Vec<String>) -> Result<TasksSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || sync_snapshot(cwd.as_str(), &listed))
        .await
        .map_err(|e| format!("task sync failed: {e}"))?
}

/// Locks (`active`) or unlocks a linked worktree for this GitWand instance
/// while an agent runs in it; never touches a lock someone else holds.
#[tauri::command]
pub(crate) async fn worktree_agent_lock(
    cwd: RepoDir,
    path: String,
    active: bool,
) -> Result<LockOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        let p = path.trim();
        if p.is_empty() {
            return Err("invalid path: empty".to_string());
        }
        agent_lock::set(&root, Path::new(p), active)
    })
    .await
    .map_err(|e| format!("agent lock failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn task_rename(
    cwd: RepoDir,
    id: String,
    name: Option<String>,
) -> Result<(), String> {
    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    with_common(cwd, move |c| tasks::rename(c, &id, name)).await
}

/// Hides a task; an owned worktree is archived by `worktree_remove`.
#[tauri::command]
pub(crate) async fn task_archive(cwd: RepoDir, id: String) -> Result<(), String> {
    with_common(cwd, move |c| tasks::archive_id(c, &id)).await
}

/// A hidden task comes back only while git still lists its worktree.
#[tauri::command]
pub(crate) async fn task_restore(cwd: RepoDir, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_cwd(cwd.as_str())?;
        let listed: Vec<String> = crate::worktree::guard::linked(&root)?
            .into_iter()
            .map(|l| l.path.to_string_lossy().to_string())
            .collect();
        tasks::restore(&record::common_dir(&root)?, &id, &listed)
    })
    .await
    .map_err(|e| format!("task registry failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn task_forget(cwd: RepoDir, id: String) -> Result<(), String> {
    with_common(cwd, move |c| tasks::forget(c, &id)).await
}

#[tauri::command]
pub(crate) async fn task_dismiss_pr(cwd: RepoDir, id: String, number: u64) -> Result<(), String> {
    with_common(cwd, move |c| tasks::dismiss_pr(c, &id, number)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::create::{create_worktree, CreateRequest};
    use crate::worktree::record::Kind;
    use crate::worktree::remove::{remove_worktree, RemoveOptions};
    use crate::worktree::restore::restore_as_worktree;
    use crate::worktree::tasks::TaskState;
    use crate::worktree::test_support::TempRepo;
    use std::time::Duration;

    const T: Duration = Duration::from_secs(20);

    fn make(repo: &TempRepo, name: &str) -> PathBuf {
        let c = create_worktree(
            &repo.path,
            CreateRequest {
                name: name.into(),
                base: None,
                branch: None,
                path: None,
                kind: Kind::Task,
                source: None,
            },
            T,
        )
        .unwrap();
        PathBuf::from(c.path)
    }

    fn common(repo: &TempRepo) -> PathBuf {
        record::common_dir(&repo.path).unwrap()
    }

    #[test]
    fn creating_a_worktree_adds_a_named_active_task() {
        let repo = TempRepo::new();
        let wt = make(&repo, "Fix Login");
        let all = tasks::load(&common(&repo)).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name.as_deref(), Some("Fix Login"));
        assert_eq!(all[0].state, TaskState::Active);
        assert_eq!(Path::new(&all[0].path), wt.as_path());
    }

    #[test]
    fn removing_an_owned_worktree_archives_its_task_with_the_snapshot() {
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        let opts = RemoveOptions {
            snapshot_id: Some("s1".into()),
            delete_branch: true,
            ..Default::default()
        };
        let out = remove_worktree(&repo.path, &wt, &opts, |_| vec![]).unwrap();
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        let all = tasks::load(&common(&repo)).unwrap();
        assert_eq!(all.len(), 1);
        let e = &all[0];
        assert_eq!(e.state, TaskState::Archived);
        assert!(e.removed);
        assert_eq!(e.snapshot_id.as_deref(), Some("s1"));
        assert_eq!(e.name.as_deref(), Some("fix"));
    }

    /// What the workspace syncs with: git's list, folder there or not.
    fn listed(repo: &TempRepo) -> Vec<String> {
        let all = crate::commands::ops::list_worktrees(&repo.path.to_string_lossy()).unwrap();
        all.into_iter().map(|w| w.path).collect()
    }

    #[test]
    fn a_task_on_a_disk_that_is_not_connected_keeps_its_entry() {
        let repo = TempRepo::new();
        let cwd = repo.path.to_string_lossy().to_string();
        let away = make(&repo, "Fix login");
        let disk = away.with_file_name("disk");
        let entry = || {
            let c = common(&repo);
            let all = tasks::sync(&c, &listed(&repo)).unwrap();
            let at = all.into_iter().find(|e| Path::new(&e.path) == away);
            at.expect("the task is still there")
        };
        let before = entry();
        std::fs::rename(&away, &disk).unwrap();

        // A creation undone: its record cannot be written.
        let records = common(&repo).join("gitwand/worktrees.json");
        let kept = std::fs::read(&records).unwrap();
        std::fs::remove_file(&records).unwrap();
        std::fs::create_dir(&records).unwrap();
        let req = CreateRequest {
            name: "undone".into(),
            base: None,
            branch: None,
            path: None,
            kind: Kind::Task,
            source: None,
        };
        create_worktree(&repo.path, req, T).unwrap_err();
        std::fs::remove_dir(&records).unwrap();
        std::fs::write(&records, kept).unwrap();
        assert_eq!(entry(), before);

        // A removal, then its folder deleted by a teardown.
        for deleted in [false, true] {
            let wt = make(&repo, "other");
            if deleted {
                std::fs::remove_dir_all(&wt).unwrap();
            }
            remove_worktree(&repo.path, &wt, &RemoveOptions::default(), |_| vec![]).unwrap();
            assert_eq!(entry(), before);
        }

        // A restore undone: a file of the snapshot is lost.
        let wt = make(&repo, "lost");
        std::fs::write(wt.join("a.txt"), "only in the snapshot").unwrap();
        let prepared =
            crate::worktree::remove::prepare_removal(&repo.path, &wt, |_| Ok(vec![])).unwrap();
        let snap = prepared.snapshot.unwrap();
        let opts = RemoveOptions {
            snapshot_id: Some(snap.id.clone()),
            ..Default::default()
        };
        remove_worktree(&repo.path, &wt, &opts, |_| vec![]).unwrap();
        let blob = repo.git(&["rev-parse", &format!("{}:a.txt", snap.commit)]);
        let object = repo.path.join(".git/objects").join(&blob[..2]);
        std::fs::remove_file(object.join(&blob[2..])).unwrap();
        restore_as_worktree(&repo.path, &snap.id, None, &Default::default(), T).unwrap_err();
        assert_eq!(entry(), before);

        // A scratch, discarded then merged back.
        use crate::commands::scratch;
        for merge in [false, true] {
            let s = scratch::scratch_worktree_create_impl(cwd.clone(), None, None).unwrap();
            if merge {
                scratch::scratch_worktree_merge_back_impl(cwd.clone(), s.path, Some(false))
                    .unwrap();
            } else {
                scratch::scratch_worktree_discard_impl(cwd.clone(), s.path).unwrap();
            }
            assert_eq!(entry(), before);
        }

        std::fs::rename(&disk, &away).unwrap();
        assert_eq!(entry(), before);
        assert_eq!(before.name.as_deref(), Some("Fix login"));
        crate::worktree::test_support::git_at(&away, &["status"]);
    }

    #[test]
    fn a_sync_landing_mid_removal_keeps_the_name() {
        let repo = TempRepo::new();
        let wt = make(&repo, "Fix login");
        let c = common(&repo);
        let main_only = vec![repo.path.to_string_lossy().to_string()];
        // A refresh while the removal runs, with the worktree already out of
        // git's listing: the task is archived by then, so it is kept.
        remove_worktree(&repo.path, &wt, &RemoveOptions::default(), |_| {
            tasks::sync(&c, &main_only).unwrap();
            vec![]
        })
        .unwrap();
        let all = tasks::load(&c).unwrap();
        let e = all.iter().find(|e| e.state == TaskState::Archived).unwrap();
        assert_eq!(e.name.as_deref(), Some("Fix login"));
        assert!(e.removed);
    }

    #[test]
    fn a_failed_removal_leaves_the_task_as_it_was() {
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        std::fs::write(wt.join("README.md"), "dirty\n").unwrap();
        let before = tasks::load(&common(&repo)).unwrap();
        // Dirty, no snapshot: git refuses.
        assert!(remove_worktree(&repo.path, &wt, &RemoveOptions::default(), |_| vec![]).is_err());
        assert_eq!(tasks::load(&common(&repo)).unwrap(), before);
        // Refused for running processes: the same.
        let busy = |_: &Path| {
            vec![crate::process_tree::ProcInfo {
                pid: 1,
                ppid: 0,
                name: "vite".into(),
            }]
        };
        assert!(remove_worktree(&repo.path, &wt, &RemoveOptions::default(), busy).is_err());
        assert_eq!(tasks::load(&common(&repo)).unwrap(), before);
    }

    #[test]
    fn a_sync_during_a_refused_removal_leaves_one_task() {
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        let c = common(&repo);
        let before = tasks::load(&c).unwrap();
        let listed = vec![
            repo.path.to_string_lossy().to_string(),
            wt.to_string_lossy().to_string(),
        ];
        // A refresh while the worktree is still listed, then the removal is refused.
        let busy = |_: &Path| {
            tasks::sync(&c, &listed).unwrap();
            vec![crate::process_tree::ProcInfo {
                pid: 1,
                ppid: 0,
                name: "vite".into(),
            }]
        };
        assert!(remove_worktree(&repo.path, &wt, &RemoveOptions::default(), busy).is_err());
        let after = tasks::load(&c).unwrap();
        let at: Vec<_> = after
            .iter()
            .filter(|e| Path::new(&e.path) == wt.as_path())
            .collect();
        assert_eq!(at.len(), 1, "{after:?}");
        assert_eq!(at[0].id, before[0].id);
        assert_eq!(at[0].name.as_deref(), Some("fix"));
    }

    #[cfg(unix)]
    #[test]
    fn a_registry_failure_does_not_fail_the_removal() {
        // A root user writes through a read-only directory: the failure
        // this test provokes cannot happen, so there is nothing to check.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        let dir = common(&repo).join("gitwand");
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let opts = RemoveOptions {
            delete_branch: true,
            ..Default::default()
        };
        let res = remove_worktree(&repo.path, &wt, &opts, |_| vec![]);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
        let out = res.unwrap();
        assert!(!wt.exists());
        assert!(
            out.warnings.iter().any(|w| w.contains("task registry")),
            "{:?}",
            out.warnings
        );
    }

    #[test]
    fn restoring_reactivates_the_task_under_its_name() {
        use crate::worktree::remove::prepare_removal;
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        let id = prepare_removal(&repo.path, &wt, |_| Ok(vec![]))
            .unwrap()
            .snapshot
            .unwrap()
            .id;
        let opts = RemoveOptions {
            snapshot_id: Some(id.clone()),
            delete_branch: true,
            ..Default::default()
        };
        remove_worktree(&repo.path, &wt, &opts, |_| vec![]).unwrap();
        assert_eq!(
            tasks::load(&common(&repo)).unwrap()[0]
                .snapshot_id
                .as_deref(),
            Some(id.as_str())
        );

        let c = restore_as_worktree(&repo.path, &id, None, &Default::default(), T).unwrap();
        assert!(c.warnings.is_empty(), "{:?}", c.warnings);
        let all = tasks::load(&common(&repo)).unwrap();
        assert_eq!(all.len(), 1, "the archived entry is replaced: {all:?}");
        assert_eq!(all[0].state, TaskState::Active);
        assert_eq!(all[0].name.as_deref(), Some("fix"));
        assert_eq!(all[0].path, c.path);
    }

    #[test]
    fn restoring_a_hidden_task_whose_worktree_was_removed_outside_is_refused() {
        let repo = TempRepo::new();
        let wt = make(&repo, "fix");
        let cwd = repo.path.to_string_lossy().to_string();
        let listed = vec![cwd.clone(), wt.to_string_lossy().to_string()];
        let snap = sync_snapshot(&cwd, &listed).unwrap();
        let id = snap
            .tasks
            .iter()
            .find(|t| Path::new(&t.path) == wt.as_path())
            .unwrap()
            .id
            .clone();
        use tauri::async_runtime::block_on;
        let dir = RepoDir::opened_for_test(&repo.path);
        block_on(task_archive(dir.clone(), id.clone())).unwrap();
        // Still listed: it comes back.
        block_on(task_restore(dir.clone(), id.clone())).unwrap();
        block_on(task_archive(dir.clone(), id.clone())).unwrap();
        // `git worktree remove` from a terminal: nothing to come back to.
        repo.git(&["worktree", "remove", "--force", wt.to_str().unwrap()]);
        let err = block_on(task_restore(dir.clone(), id.clone())).unwrap_err();
        assert!(err.contains("is gone"), "{err}");
        let all = tasks::load(&common(&repo)).unwrap();
        let e = all.iter().find(|e| e.id == id).unwrap();
        assert_eq!(e.state, TaskState::Archived);
        assert_eq!(e.name.as_deref(), Some("fix"));
    }

    #[test]
    fn tasks_sync_reports_owned_paths_and_default_branch() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        let owned = make(&repo, "mine");
        let foreign = repo.sandbox.join("foreign");
        repo.git(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "other",
            foreign.to_str().unwrap(),
        ]);
        let listed: Vec<String> = [&repo.path, &owned, &foreign]
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        let snap = sync_snapshot(&repo.path.to_string_lossy(), &listed).unwrap();
        assert_eq!(snap.owned, vec![owned.to_string_lossy().to_string()]);
        assert_eq!(snap.default_branch.as_deref(), Some("main"));
        assert_eq!(snap.tasks.len(), 3);
        assert!(snap.readonly_error.is_none());
        assert!(snap.common_dir.ends_with(".git"), "{}", snap.common_dir);
    }

    #[test]
    fn tasks_sync_on_unknown_version_returns_readonly_error() {
        let repo = TempRepo::new();
        let dir = common(&repo).join("gitwand");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("tasks.json"), r#"{"version":99,"tasks":[]}"#).unwrap();
        let snap = sync_snapshot(&repo.path.to_string_lossy(), &[]).unwrap();
        assert!(snap.tasks.is_empty());
        assert!(snap.readonly_error.unwrap().contains("version 99"));
        assert_eq!(snap.default_branch, None);
    }
}
