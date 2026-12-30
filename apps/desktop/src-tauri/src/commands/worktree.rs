//! v3.13.0 — Tauri commands of the worktree service (`crate::worktree`).
//!
//! Thin: the repository is a `RepoDir` (a folder the user opened), a worktree's
//! path one the service finds in that repository's list; the service runs off
//! the UI thread.

use crate::repo_registry::RepoDir;
use crate::worktree::{base, settings};
use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;

/// How long a base fetch may take before GitWand falls back (spec §5.2).
pub(crate) const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

/// The opened folder as a canonical path (with `\\?\` on Windows, like the
/// paths the service compares it with).
fn canonical_cwd(cwd: &RepoDir) -> Result<PathBuf, String> {
    crate::git::safe_repo_path(cwd.as_str(), ".").map_err(|e| format!("invalid cwd: {e}"))
}

#[derive(Serialize, Debug)]
pub struct WorktreeBaseInfo {
    pub base: base::BaseResolution,
    /// Where a new worktree goes by default, for pre-filling the form.
    pub dir: String,
}

pub(crate) fn resolve_base_info(cwd: &RepoDir) -> Result<WorktreeBaseInfo, String> {
    let root = canonical_cwd(cwd)?;
    let main = super::worktree_trust::main_worktree_root(&root.to_string_lossy())?;
    let s = settings::read_settings(&main);
    Ok(WorktreeBaseInfo {
        base: base::resolve_default_base(&main, FETCH_TIMEOUT)?,
        dir: settings::shown_dir(&main, &s),
    })
}

/// The base a new worktree would start from, fetched now, and the default
/// directory (spec §10.1).
#[tauri::command]
pub(crate) async fn worktree_resolve_base(cwd: RepoDir) -> Result<WorktreeBaseInfo, String> {
    tauri::async_runtime::spawn_blocking(move || resolve_base_info(&cwd))
        .await
        .map_err(|e| format!("worktree base resolution failed: {e}"))?
}

/// Where a new task starts, as the New task dialog sends it. Absent: the
/// default base.
#[derive(serde::Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum SourceArg {
    /// `mode` is `"new"` (a `task/<name>` branch cut from `ref`) or `"work"`
    /// (a worktree on `ref`: a local branch, or `<remote>/<branch>`).
    Branch {
        #[serde(rename = "ref")]
        branch_ref: String,
        mode: String,
    },
    /// Work on the head of PR `number` (GitHub).
    Pr { number: i64 },
}

/// The source the service acts on and records. A PR is resolved here, where
/// the forge is: its head branch of `origin`, or a fork's, fetched into the
/// local `pr-<n>` (refused first when that branch is open in another worktree).
fn resolve_source(
    main: &std::path::Path,
    source: SourceArg,
) -> Result<crate::worktree::record::TaskSource, String> {
    use crate::worktree::record::TaskSource;
    match source {
        SourceArg::Branch { branch_ref, mode } => {
            if mode != "new" && mode != "work" {
                return Err(format!("Unknown branch mode: {mode}"));
            }
            Ok(TaskSource {
                kind: "branch".into(),
                branch_ref,
                mode: Some(mode),
                number: None,
                fork: false,
            })
        }
        SourceArg::Pr { number } => {
            if number <= 0 {
                return Err(format!("Not a pull request number: {number}"));
            }
            // A fork's PR moves `pr-<n>` before the worktree exists: refuse
            // up front, when another worktree has it, rather than halfway.
            crate::worktree::create::refuse_if_open(main, &format!("pr-{number}"))?;
            match super::gh::pr_task_start(&main.to_string_lossy(), number)? {
                super::github_api::PrTaskStart::SameRepo { branch } => Ok(TaskSource {
                    kind: "pr".into(),
                    branch_ref: format!("origin/{branch}"),
                    mode: None,
                    number: Some(number),
                    fork: false,
                }),
                super::github_api::PrTaskStart::Fork { local } => Ok(TaskSource {
                    kind: "pr".into(),
                    branch_ref: local,
                    mode: None,
                    number: Some(number),
                    fork: true,
                }),
            }
        }
    }
}

/// Creates a worktree through the worktree service (spec §5, §10.1). Does
/// not run `setup`: the frontend opens the setup tab with
/// `worktree_run_hook` once it knows the user's trust answer. `source` is
/// where the task starts from (a branch, or a PR); absent, the default base.
///
/// `confirmed_dir`: the folder the user accepted after a
/// `worktree-dir-unconfirmed` refusal. `path_from_settings`: `path` was filled
/// in from the repository's settings, not by the user.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn worktree_create(
    cwd: RepoDir,
    name: String,
    base: Option<String>,
    branch: Option<String>,
    path: Option<String>,
    kind: String,
    source: Option<SourceArg>,
    confirmed_dir: Option<String>,
    path_from_settings: Option<bool>,
) -> Result<crate::worktree::create::CreatedWorktree, String> {
    let root = canonical_cwd(&cwd)?;
    let kind = match kind.as_str() {
        "task" => crate::worktree::record::Kind::Task,
        "manual" => crate::worktree::record::Kind::Manual,
        other => return Err(format!("Unknown worktree kind: {other}")),
    };
    let consent = settings::DirConsent {
        confirmed: confirmed_dir,
        path_from_settings: path_from_settings.unwrap_or(false),
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::create::check_place(&root, path.as_deref(), &consent)?;
        let source = match source {
            None => None,
            Some(arg) => {
                let main = super::worktree_trust::main_worktree_root(&root.to_string_lossy())?;
                Some(resolve_source(std::path::Path::new(&main), arg)?)
            }
        };
        let req = crate::worktree::create::CreateRequest {
            name,
            base,
            branch,
            path,
            kind,
            source,
        };
        crate::worktree::create::create_worktree_in(&root, req, &consent, FETCH_TIMEOUT)
    })
    .await
    .map_err(|e| format!("worktree creation failed: {e}"))?
}

/// Runs the repository's `setup` or `teardown` hook for `path` in a PTY session streamed on
/// `on_output`, like `terminal_open` (spec §5.4). Refuses unless the hooks
/// still hash to `hash` and that hash is trusted for the repo. `teardown` is
/// stopped past its limit (`teardown_limit`): a removal waits for it.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn worktree_run_hook(
    page: crate::page::Page,
    cwd: RepoDir,
    path: String,
    hook: String,
    hash: String,
    cols: u16,
    rows: u16,
    on_output: tauri::ipc::Channel<super::terminal::TerminalEvent>,
) -> Result<u64, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    let hook = crate::worktree::hooks::Hook::parse(&hook)
        .ok_or_else(|| format!("Unknown worktree hook: {hook}"))?;
    let spec = crate::worktree::hooks::hook_spec(
        &root,
        &worktree,
        hook,
        &hash,
        &super::worktree_trust::store_path(),
        None,
        cols,
        rows,
    )?;
    let limit = (hook == crate::worktree::hooks::Hook::Teardown).then(|| {
        let config = super::worktree_trust::main_worktree_root(&root.to_string_lossy())
            .map(|main| super::ops::read_gitwandrc_text(&main))
            .unwrap_or_default();
        crate::worktree::hooks::teardown_limit(&config)
    });
    let spec = super::terminal::SpawnSpec {
        shown: Some(path),
        ..spec
    };
    let id = super::terminal::spawn_session_for(
        Some(&page),
        spec,
        Box::new(move |event| on_output.send(event).is_ok()),
    )?;
    if let Some(limit) = limit {
        if let Err(e) = super::terminal::limit_session(id, limit) {
            super::terminal::close_session_ids(&[id]);
            return Err(e);
        }
    }
    Ok(id)
}

/// How long `url` may run (spec §10.1).
const URL_TIMEOUT: Duration = Duration::from_secs(10);

/// Runs the repository's `url` hook for `path` and returns the first
/// non-empty line of its output; `None` when the repo defines no `url`.
#[tauri::command]
pub(crate) async fn worktree_url(
    cwd: RepoDir,
    path: String,
    hash: String,
) -> Result<Option<String>, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::hooks::url_for(
            &root,
            &worktree,
            &hash,
            &super::worktree_trust::store_path(),
            None,
            URL_TIMEOUT,
        )
    })
    .await
    .map_err(|e| format!("worktree url failed: {e}"))?
}

/// A worktree path from the frontend. `safe_repo_path` when it exists; a
/// path whose directory is gone (a teardown may delete it) is accepted
/// as is, since the removal service only goes on with a path git itself
/// lists as a worktree of this repo, and only runs git on it.
fn worktree_arg(path: &str) -> Result<PathBuf, String> {
    let p = path.trim();
    if p.is_empty() {
        return Err("invalid path: empty".to_string());
    }
    if std::path::Path::new(p).exists() {
        return crate::git::safe_repo_path(p, ".").map_err(|e| format!("invalid path: {e}"));
    }
    let raw = PathBuf::from(p);
    if !raw.is_absolute() {
        return Err(format!("invalid path: {p}"));
    }
    Ok(raw)
}

/// What GitWand may do to a worktree (spec §7.1).
#[tauri::command]
pub(crate) async fn worktree_guard(
    cwd: RepoDir,
    path: String,
) -> Result<crate::worktree::guard::GuardReport, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree = worktree_arg(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::guard::guard_with_ignored(&root, &worktree)
    })
    .await
    .map_err(|e| format!("worktree guard failed: {e}"))?
}

/// Removal steps 1–3 (spec §7.2): guards, stop the processes, snapshot.
#[tauri::command]
pub(crate) async fn worktree_remove_prepare(
    cwd: RepoDir,
    path: String,
    kill_foreign: bool,
) -> Result<crate::worktree::remove::Prepared, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::remove::prepare_removal(&root, &worktree, |wt| {
            super::worktree_processes::stop_processes_in(&root, wt, kill_foreign)
        })
    })
    .await
    .map_err(|e| format!("worktree removal failed: {e}"))?
}

/// Removal steps 1 and 5–7 (spec §7.2), once teardown ran, was skipped,
/// or the user chose "Remove anyway".
#[tauri::command]
pub(crate) async fn worktree_remove(
    cwd: RepoDir,
    path: String,
    opts: crate::worktree::remove::RemoveOptions,
) -> Result<crate::worktree::remove::RemoveOutcome, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree = worktree_arg(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::remove::remove_worktree(
            &root,
            &worktree,
            &opts,
            super::worktree_processes::still_running,
        )
    })
    .await
    .map_err(|e| format!("worktree removal failed: {e}"))?
}

/// `git worktree unlock`: the only action offered on a locked worktree.
#[tauri::command]
pub(crate) async fn worktree_unlock(cwd: RepoDir, path: String) -> Result<(), String> {
    let root = canonical_cwd(&cwd)?;
    let worktree = worktree_arg(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::worktree::guard::listed(&root, &worktree)?;
        let out = crate::git::git_cmd()
            .args(["worktree", "unlock"])
            .arg(&entry.path)
            .current_dir(&root)
            .output()
            .map_err(|e| format!("cannot run git: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("worktree unlock failed: {e}"))?
}

/// Merge-back steps 1–2 (spec §6.1), read-only: the task, the target and
/// whether the main checkout can take the work now.
#[tauri::command]
pub(crate) async fn worktree_merge_back_check(
    cwd: RepoDir,
    path: String,
    target: Option<String>,
) -> Result<crate::worktree::merge_back::MergeBackCheck, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::merge_back::check(&root, &worktree, target.as_deref())
    })
    .await
    .map_err(|e| format!("merge-back check failed: {e}"))?
}

/// Merge-back steps 3–5: stop the task's processes, commit its outstanding
/// work, snapshot both sides. Preview and apply go through the existing
/// commands.
#[tauri::command]
pub(crate) async fn worktree_merge_back_prepare(
    cwd: RepoDir,
    path: String,
    target: String,
    identity: Option<super::identity::CommitIdentity>,
) -> Result<crate::worktree::merge_back::Prepared, String> {
    let identity = super::identity::identity_args(identity.as_ref())?;
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        // Same lock as the scratch merge-back: no other GitWand write to the
        // repo while the task is committed and both sides snapshotted.
        let _repo = crate::git::repo_lock::write(&root.to_string_lossy());
        crate::worktree::merge_back::prepare(&root, &worktree, &target, &identity, |wt| {
            super::worktree_processes::stop_processes_in(&root, wt, false)
        })
    })
    .await
    .map_err(|e| format!("merge-back preparation failed: {e}"))?
}

/// Squash mode: `git merge --squash <task>` in the main checkout.
#[tauri::command]
pub(crate) async fn worktree_merge_back_squash(
    cwd: RepoDir,
    path: String,
    target: String,
) -> Result<crate::worktree::merge_back::StepResult, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::merge_back::squash(&root, &worktree, &target)
    })
    .await
    .map_err(|e| format!("merge-back squash failed: {e}"))?
}

/// Rebase mode, last step: `git merge --ff-only <task>` in the main checkout.
#[tauri::command]
pub(crate) async fn worktree_merge_back_fast_forward(
    cwd: RepoDir,
    path: String,
    target: String,
) -> Result<crate::worktree::merge_back::StepResult, String> {
    let root = canonical_cwd(&cwd)?;
    let worktree =
        crate::git::safe_repo_path(path.trim(), ".").map_err(|e| format!("invalid path: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::worktree::merge_back::fast_forward(&root, &worktree, &target)
    })
    .await
    .map_err(|e| format!("merge-back fast-forward failed: {e}"))?
}

/// Restores a `removal` or `merge-back-task` snapshot as a new worktree
/// (spec §9). Does not run `setup`: the frontend does, as after any creation.
#[tauri::command]
pub(crate) async fn snapshot_restore_as_worktree(
    cwd: RepoDir,
    id: String,
    name: Option<String>,
    confirmed_dir: Option<String>,
) -> Result<crate::worktree::create::CreatedWorktree, String> {
    let root = canonical_cwd(&cwd)?;
    let consent = settings::DirConsent {
        confirmed: confirmed_dir,
        path_from_settings: false,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _repo = crate::git::repo_lock::write(&root.to_string_lossy());
        crate::worktree::create::check_place(&root, None, &consent)?;
        crate::worktree::restore::restore_as_worktree(
            &root,
            &id,
            name.as_deref(),
            &consent,
            FETCH_TIMEOUT,
        )
    })
    .await
    .map_err(|e| format!("restore as worktree failed: {e}"))?
}

#[cfg(test)]
mod source_tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    #[test]
    fn the_dialog_payload_deserializes() {
        let b: SourceArg =
            serde_json::from_str(r#"{"kind":"branch","ref":"origin/x","mode":"work"}"#).unwrap();
        assert!(matches!(b, SourceArg::Branch { ref branch_ref, ref mode }
            if branch_ref == "origin/x" && mode == "work"));
        let p: SourceArg = serde_json::from_str(r#"{"kind":"pr","number":7}"#).unwrap();
        assert!(matches!(p, SourceArg::Pr { number: 7 }));
        assert!(serde_json::from_str::<SourceArg>(r#"{"kind":"tag","ref":"v1"}"#).is_err());
    }

    #[test]
    fn a_branch_source_is_recorded_as_given_and_a_bad_mode_is_refused() {
        let repo = TempRepo::new();
        let ok = resolve_source(
            &repo.path,
            SourceArg::Branch {
                branch_ref: "origin/x".into(),
                mode: "new".into(),
            },
        )
        .unwrap();
        assert_eq!(ok.kind, "branch");
        assert_eq!(ok.mode.as_deref(), Some("new"));
        let err = resolve_source(
            &repo.path,
            SourceArg::Branch {
                branch_ref: "x".into(),
                mode: "both".into(),
            },
        )
        .unwrap_err();
        assert!(err.contains("both"), "{err}");
    }

    #[test]
    fn a_pr_whose_branch_is_open_elsewhere_is_refused_before_any_fetch() {
        let repo = TempRepo::new();
        // `pr-7` open in the main checkout: no network, no forge needed to refuse.
        repo.git(&["checkout", "-q", "-b", "pr-7"]);
        let err = resolve_source(&repo.path, SourceArg::Pr { number: 7 }).unwrap_err();
        assert_eq!(err, "pr-7 is already checked out in the main checkout");
        let err = resolve_source(&repo.path, SourceArg::Pr { number: 0 }).unwrap_err();
        assert!(err.contains("Not a pull request number"), "{err}");
    }
}
