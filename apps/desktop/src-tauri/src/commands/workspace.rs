//! Reads over several repositories, and the older workspace file.
//!
//!   1. `workspace_read` reads a repository's `.gitwand-workspace.json`, where
//!      an older version kept the monorepo scope. Nothing writes it any more.
//!   2. `workspace_wip_all` and `workspace_prs_all` give the Launchpad one row
//!      per repository, in parallel (rayon), the first through the libgit2
//!      helpers of `src/git/libgit2.rs`, without a `git` process.

use crate::commands::{gh, github_api};
use crate::git::*;
use crate::repo_registry::RepoDir;
use crate::types::*;
use rayon::prelude::*;

const WORKSPACE_FILE: &str = ".gitwand-workspace.json";

/// Read the `.gitwand-workspace.json` of an opened repository.
#[tauri::command]
pub(crate) async fn workspace_read(path: RepoDir) -> Result<WorkspaceConfig, String> {
    let file = path.file(WORKSPACE_FILE)?;
    if !file.exists() {
        return Err(format!("No workspace file found at {}", file.display()));
    }
    let content =
        std::fs::read_to_string(&file).map_err(|e| format!("Failed to read workspace: {}", e))?;
    serde_json::from_str(&content).map_err(|e| format!("Failed to parse workspace: {}", e))
}

/// Check whether `rel`, resolved under `cwd`, exists on disk.
///
/// Validates the path through `safe_repo_path()` (rejecting traversal /
/// escaping paths by returning `false` rather than erroring). Used by the
/// monorepo scope feature (v2.21.0) to validate a persisted scope still exists.
#[tauri::command]
pub(crate) async fn path_exists(cwd: RepoDir, rel: String) -> Result<bool, String> {
    match safe_repo_path(cwd.as_str(), &rel) {
        Ok(p) => Ok(p.exists()),
        // An escaping / invalid path simply doesn't count as existing.
        Err(_) => Ok(false),
    }
}

/// One row per repository, in order: `read` in the folder of an opened one,
/// `refused` with the reason for any other, in which nothing runs.
fn rows<T: Send>(
    repos: Vec<WorkspaceRepo>,
    refused: impl Fn(WorkspaceRepo, String) -> T + Sync,
    read: impl Fn(WorkspaceRepo, &str) -> T + Sync,
) -> Vec<T> {
    repos
        .into_par_iter()
        .map(|repo| match RepoDir::parse(&repo.path) {
            Ok(dir) => read(repo, dir.as_str()),
            Err(e) => refused(repo, e),
        })
        .collect()
}

fn libgit2_said(e: git2::Error) -> String {
    e.message().to_string()
}

/// The GitWand account's token, not read when no repository of the list is opened.
fn rest_token_for(repos: &[WorkspaceRepo]) -> Option<String> {
    repos
        .iter()
        .any(|repo| RepoDir::parse(&repo.path).is_ok())
        .then(github_api::settings_github_token)
        .flatten()
}

/// Get detailed WIP status for all repos in a workspace.
/// Returns staged/unstaged/untracked counts, last commit timestamp, and upstream presence.
///
/// P3.3: every git subprocess (4 per repo) replaced by libgit2 in-process calls.
/// Combined with rayon parallelization (P3.2), a 5-repo workspace listing
/// went from ~750 ms wall-clock to ~30 ms in the typical case.
#[tauri::command]
pub(crate) async fn workspace_wip_all(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceWipItem> {
    let row = |repo: WorkspaceRepo| WorkspaceWipItem {
        path: repo.path,
        name: repo.name,
        branch: String::new(),
        ahead: 0,
        behind: 0,
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        last_commit_at: String::new(),
        has_no_upstream: false,
        error: None,
        changed_files: Vec::new(),
    };
    let unread = |repo: WorkspaceRepo, e| WorkspaceWipItem {
        error: Some(e),
        ..row(repo)
    };
    rows(repos, unread, |repo, cwd| {
        let read = || {
            let git = git2::Repository::open(cwd)?;
            libgit2_check_head(&git)?;
            let last_commit_at = libgit2_last_commit_at(&git);
            Ok((
                libgit2_branch_ab(&git),
                libgit2_wip_status(&git)?,
                last_commit_at,
            ))
        };
        match read().map_err(libgit2_said) {
            Ok((
                (branch, ahead, behind, has_no_upstream),
                (staged_count, unstaged_count, untracked_count, changed_files),
                last_commit_at,
            )) => WorkspaceWipItem {
                branch,
                ahead,
                behind,
                staged_count,
                unstaged_count,
                untracked_count,
                last_commit_at,
                has_no_upstream,
                changed_files,
                ..row(repo)
            },
            Err(e) => unread(repo, e),
        }
    })
}

/// Aggregate open PRs from all repos in a workspace (via `gh pr list`).
/// Best-effort: gh failures per repo are captured in the `error` field.
///
/// Parallelized via rayon (P3.2). Each repo's `gh pr list` is independent.
/// Note: GitHub API rate-limits per token; in practice 5–20 concurrent calls
/// from a single user fit well within the 5000 req/h authenticated budget.
#[tauri::command]
pub(crate) async fn workspace_prs_all(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceRepoPrs> {
    // OAuth/REST path (#73): when a Settings-managed GitHub token exists, drive
    // the Launchpad through the REST API instead of spawning `gh` — so users who
    // signed in via Settings > Accounts (and have no `gh` binary installed) get a
    // working dashboard instead of "gh not available" on every row. Mirrors the
    // routing rule used by the sidebar `gh_*` commands (see `github_api`).
    let rest_token = rest_token_for(&repos);

    let refused = |repo: WorkspaceRepo, e| WorkspaceRepoPrs {
        repo_path: repo.path,
        repo_name: repo.name,
        prs: vec![],
        error: Some(e),
    };
    rows(repos, refused, |repo, cwd| {
        let repo_path = repo.path;
        let repo_name = repo.name;

        // `rest_list_prs` returns the same enriched `Vec<PullRequest>` the
        // notification diff consumes (CI rollup + mergeable state). Per-repo
        // errors (non-GitHub remote, network) are captured, not fatal. A repo
        // whose organization refuses the GitWand token falls through to `gh`;
        // on a fork, the parent's refusal is remembered for the parent
        // (`with_rest_pr_using`), not for the fork's own calls.
        if let Some(r) = github_api::with_rest_pr_using(cwd, rest_token.as_deref(), |tok| {
            github_api::rest_list_prs(cwd, "open", 10, 0, tok)
        }) {
            return match r {
                Ok(prs) => WorkspaceRepoPrs {
                    repo_path,
                    repo_name,
                    prs,
                    error: None,
                },
                Err(e) => WorkspaceRepoPrs {
                    repo_path,
                    repo_name,
                    prs: vec![],
                    error: Some(e),
                },
            };
        }

        // GH_TOKEN propagation: centralized in `hidden_cmd` (cf. git/cmd.rs).
        // v2.16: the Launchpad notification diff (useLaunchpadNotifications)
        // needs CI / review / comment fields to detect flips, review requests
        // and new comments. We re-enrich the workspace PR list here — unlike
        // the sidebar `gh_list_prs` (kept light for boot perf), this path runs
        // on the background Launchpad poller (~60 s), so the extra cost is
        // acceptable. `statusCheckRollup`/`reviewDecision`/`reviewRequests`/
        // `comments` are exactly the diff inputs.
        // The base repo, not `gh`'s remote-name guess (#298).
        let mut cmd = match gh::gh_base_cmd(cwd) {
            Ok(cmd) => cmd,
            Err(e) => {
                return WorkspaceRepoPrs {
                    repo_path,
                    repo_name,
                    prs: vec![],
                    error: Some(e),
                }
            }
        };
        cmd.args([
            "pr", "list",
            "--state", "open",
            "--json", "number,title,state,author,headRefName,baseRefName,isDraft,createdAt,updatedAt,url,labels,assignees,reviewRequests,reviewDecision,mergeStateStatus,statusCheckRollup,comments",
            "--limit", "10",
        ]);
        let output = cmd.current_dir(cwd).output();

        match output {
            Err(e) => WorkspaceRepoPrs {
                repo_path,
                repo_name,
                prs: vec![],
                error: Some(format!("gh not available: {}", e)),
            },
            Ok(out) if !out.status.success() => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                WorkspaceRepoPrs {
                    repo_path,
                    repo_name,
                    prs: vec![],
                    error: Some(format!("gh pr list failed: {}", stderr.trim())),
                }
            }
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                match parse_gh_pr_json(&stdout) {
                    Ok(prs) => WorkspaceRepoPrs {
                        repo_path,
                        repo_name,
                        prs,
                        error: None,
                    },
                    Err(e) => WorkspaceRepoPrs {
                        repo_path,
                        repo_name,
                        prs: vec![],
                        error: Some(e),
                    },
                }
            }
        }
    })
}
