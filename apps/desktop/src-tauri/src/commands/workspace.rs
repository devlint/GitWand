//! Workspace Tauri commands (§3.4 migration).
//!
//! Two families:
//!   1. File I/O — `workspace_read` / `workspace_write` handle the
//!      `.gitwand-workspace.json` config descriptor (a named collection
//!      of repo paths).
//!   2. Aggregates — `workspace_*_all` walk every repo in parallel (rayon
//!      via P3.2) and call the libgit2 helpers in `crate::git::libgit2`
//!      (extracted in P3.3a) to produce status / WIP / PR / issue digests
//!      without spawning a single `git` subprocess in the read paths.
//!
//! See `src/git/libgit2.rs` for the per-repo helpers used here.

use crate::commands::{gh, github_api};
use crate::git::*;
use crate::repo_registry::{RepoDir, RepoOrWorkspaceDir};
use crate::types::*;
use rayon::prelude::*;

const WORKSPACE_FILE: &str = ".gitwand-workspace.json";

/// Read a `.gitwand-workspace.json` from the given directory.
#[tauri::command]
pub(crate) async fn workspace_read(path: RepoOrWorkspaceDir) -> Result<WorkspaceConfig, String> {
    let file = path.file(WORKSPACE_FILE)?;
    if !file.exists() {
        return Err(format!("No workspace file found at {}", file.display()));
    }
    let content =
        std::fs::read_to_string(&file).map_err(|e| format!("Failed to read workspace: {}", e))?;
    serde_json::from_str(&content).map_err(|e| format!("Failed to parse workspace: {}", e))
}

/// Write a `.gitwand-workspace.json` to the given directory.
#[tauri::command]
pub(crate) async fn workspace_write(
    path: RepoOrWorkspaceDir,
    workspace: WorkspaceConfig,
) -> Result<(), String> {
    let file = path.file_to_write(WORKSPACE_FILE)?;
    let content = serde_json::to_string_pretty(&workspace)
        .map_err(|e| format!("Failed to serialize workspace: {}", e))?;
    std::fs::write(&file, content).map_err(|e| format!("Failed to write workspace: {}", e))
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

/// The status of `repos` after `git <args of its folder>` in each opened one.
/// What git said of a failure is on that repository's row, beside what could
/// still be read.
fn status_after(repos: Vec<WorkspaceRepo>, args: ArgsFor) -> Vec<WorkspaceRepoStatus> {
    let failures = git_in_opened(&repos, args);
    let mut rows = statuses(repos);
    for (row, failure) in rows.iter_mut().zip(failures) {
        row.error = failure.or(row.error.take());
    }
    rows
}

/// The arguments of the git command to run in a folder.
type ArgsFor = fn(&str) -> &'static [&'static str];

/// Runs git in each opened repository: why it failed, in order.
fn git_in_opened(repos: &[WorkspaceRepo], args: ArgsFor) -> Vec<Option<String>> {
    let run = |repo: &WorkspaceRepo| {
        // Its row says it is refused.
        let dir = RepoDir::parse(&repo.path).ok()?;
        // Per-repo write guard: fetch and pull mutate refs, the index or the
        // worktree, and can collide on `.git/index.lock` with a single-repo view
        // of the same repo. Distinct repos map to distinct locks, so the rayon
        // parallelism is kept.
        let _repo = repo_lock::write(dir.as_str());
        let args = args(dir.as_str());
        match git_cmd().args(args).current_dir(dir.as_str()).output() {
            Ok(out) if out.status.success() => None,
            Ok(out) => {
                let said = String::from_utf8_lossy(&out.stderr).trim().to_string();
                Some(if said.is_empty() {
                    format!("git {} failed ({})", args[0], out.status)
                } else {
                    said
                })
            }
            Err(e) => Some(format!("Failed to run git: {e}")),
        }
    };
    repos.par_iter().map(run).collect()
}

/// Whether the checked-out branch has no upstream in the configuration, a
/// detached HEAD included: a normal state, with nothing to pull. An upstream
/// that is gone is one all the same, and so is anything git cannot tell: the
/// pull then says why.
fn has_no_upstream(cwd: &str) -> bool {
    // Git's "no such value", as opposed to a failure.
    const NONE: Option<i32> = Some(1);
    let ask = |args: &[&str]| git_cmd().args(args).current_dir(cwd).output().ok();
    let Some(head) = ask(&["symbolic-ref", "-q", "--short", "HEAD"]) else {
        return false;
    };
    if !head.status.success() {
        return head.status.code() == NONE;
    }
    let branch = String::from_utf8_lossy(&head.stdout);
    let key = format!("branch.{}.merge", branch.trim_end());
    ask(&["config", "--get", &key]).is_some_and(|out| out.status.code() == NONE)
}

/// Whether a plain `git fetch` would end well and fetch nothing: without an
/// upstream git takes `origin`, or the only remote there is.
fn has_no_default_remote(cwd: &str) -> bool {
    let Ok(out) = git_cmd().arg("remote").current_dir(cwd).output() else {
        return false;
    };
    let names = String::from_utf8_lossy(&out.stdout);
    names.lines().count() > 1 && !names.lines().any(|name| name == "origin")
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

/// Get the status of all repos in a workspace (branch, ahead/behind, modified count).
///
/// Each repo runs through libgit2 (P3.3a) with rayon parallelism (P3.2).
/// Order is preserved by `into_par_iter().map(...).collect::<Vec<_>>()`
/// because `Vec<T>::into_par_iter()` is an `IndexedParallelIterator`.
#[tauri::command]
pub(crate) async fn workspace_status_all(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceRepoStatus> {
    statuses(repos)
}

fn statuses(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceRepoStatus> {
    let row = |repo: WorkspaceRepo| WorkspaceRepoStatus {
        path: repo.path,
        name: repo.name,
        branch: String::new(),
        ahead: 0,
        behind: 0,
        has_upstream: false,
        modified: 0,
        conflicted: 0, // non calculé dans la vue workspace (libgit2 ne distingue pas les conflits ici)
        error: None,
    };
    let unread = |repo: WorkspaceRepo, e| WorkspaceRepoStatus {
        error: Some(e),
        ..row(repo)
    };
    rows(repos, unread, |repo, cwd| {
        let read = || {
            let git = git2::Repository::open(cwd)?;
            libgit2_check_head(&git)?;
            Ok((libgit2_branch_ab(&git), libgit2_modified_count(&git)?))
        };
        match read().map_err(libgit2_said) {
            Ok(((branch, ahead, behind, no_upstream), modified)) => WorkspaceRepoStatus {
                branch,
                ahead,
                behind,
                has_upstream: !no_upstream,
                modified,
                ..row(repo)
            },
            Err(e) => unread(repo, e),
        }
    })
}

/// Run `git fetch` on all repos in a workspace (errors captured per-repo).
///
/// Network operations parallelized via rayon (P3.2): for a workspace with
/// N repos, total wall-clock is ~max(per-repo) instead of sum(per-repo).
#[tauri::command]
pub(crate) async fn workspace_fetch_all(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceRepoStatus> {
    status_after(repos, |_| &["fetch", "--all", "--prune"])
}

/// Run `git pull --ff-only` on all repos (errors captured per-repo).
///
/// Parallelized via rayon (P3.2). Each repo's pull is independent — different
/// remotes, different working dirs — so concurrent execution is safe.
/// Without an upstream only the fetch of that pull is made: `git pull` would
/// end as a failure, and a remote that cannot be reached is still said.
#[tauri::command]
pub(crate) async fn workspace_pull_all(repos: Vec<WorkspaceRepo>) -> Vec<WorkspaceRepoStatus> {
    status_after(repos, |cwd| {
        if !has_no_upstream(cwd) {
            &["pull", "--ff-only"]
        } else if has_no_default_remote(cwd) {
            &["fetch", "--all"]
        } else {
            &["fetch"]
        }
    })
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

/// Aggregate open GitHub Issues from all repos in a workspace (via `gh issue list`).
/// TypeScript wrapper: `workspaceIssuesAll` in `backend.ts`.
/// `filter` controls which issues are fetched:
///   ""          — all open issues (no additional flag)
///   "assigned"  — issues assigned to the authenticated user (--assignee @me)
///   "mentioned" — issues mentioning the user (--search mentions:@me)
///   "created"   — issues created by the user (--author @me)
/// Best-effort: gh failures per repo are captured in the `error` field.
///
/// Parallelized via rayon (P3.2). `filter` is captured by-ref and read-only
/// so it's safe to share across threads.
#[tauri::command]
pub(crate) async fn workspace_issues_all(
    repos: Vec<WorkspaceRepo>,
    filter: String,
) -> Vec<WorkspaceRepoIssues> {
    // OAuth/REST path (#73): same routing rule as `workspace_prs_all`. The
    // assigned/created/mentioned filters map `@me` to a concrete login, so we
    // resolve the authenticated user once (a single REST round-trip) and pass it
    // into every per-repo call rather than re-resolving N times.
    let rest_token = rest_token_for(&repos);
    let me = match (rest_token.as_deref(), filter.as_str()) {
        (Some(tok), "assigned" | "created" | "mentioned") => {
            github_api::rest_current_user(tok).unwrap_or_default()
        }
        _ => String::new(),
    };

    let refused = |repo: WorkspaceRepo, e| WorkspaceRepoIssues {
        repo_path: repo.path,
        repo_name: repo.name,
        issues: vec![],
        filter: filter.clone(),
        error: Some(e),
    };
    rows(repos, refused, |repo, cwd| {
        let repo_path = repo.path;
        let repo_name = repo.name;

        // REST when signed in under Settings; a repo whose organization
        // refuses the GitWand token falls through to `gh`.
        if let Some(r) = github_api::with_rest_using(cwd, rest_token.as_deref(), |tok| {
            github_api::rest_list_issues(cwd, &filter, &me, 100, tok)
        }) {
            return match r {
                Ok(issues) => WorkspaceRepoIssues {
                    repo_path,
                    repo_name,
                    issues,
                    filter: filter.clone(),
                    error: None,
                },
                Err(e) => WorkspaceRepoIssues {
                    repo_path,
                    repo_name,
                    issues: vec![],
                    filter: filter.clone(),
                    error: Some(e),
                },
            };
        }

        let mut args: Vec<String> = vec![
            "issue".to_string(),
            "list".to_string(),
            "--state".to_string(),
            "open".to_string(),
            "--json".to_string(),
            "number,title,state,author,assignees,labels,url,createdAt,updatedAt,milestone"
                .to_string(),
            "--limit".to_string(),
            "100".to_string(),
        ];
        match filter.as_str() {
            "assigned" => {
                args.push("--assignee".to_string());
                args.push("@me".to_string());
            }
            "created" => {
                args.push("--author".to_string());
                args.push("@me".to_string());
            }
            "mentioned" => {
                args.push("--search".to_string());
                args.push("mentions:@me".to_string());
            }
            _ => {} // "" or unknown = no extra filter
        }

        // The base repo, not `gh`'s remote-name guess (#298): a fork's
        // issues are its parent's.
        let mut cmd = match gh::gh_base_cmd(cwd) {
            Ok(cmd) => cmd,
            Err(e) => {
                return WorkspaceRepoIssues {
                    repo_path,
                    repo_name,
                    issues: vec![],
                    filter: filter.clone(),
                    error: Some(e),
                }
            }
        };
        cmd.args(&args);
        let output = cmd.current_dir(cwd).output();

        match output {
            Err(e) => WorkspaceRepoIssues {
                repo_path,
                repo_name,
                issues: vec![],
                filter: filter.clone(),
                error: Some(format!("gh not available: {}", e)),
            },
            Ok(out) if !out.status.success() => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                WorkspaceRepoIssues {
                    repo_path,
                    repo_name,
                    issues: vec![],
                    filter: filter.clone(),
                    error: Some(format!("gh issue list failed: {}", stderr.trim())),
                }
            }
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                match parse_gh_issue_json(&stdout) {
                    Ok(issues) => WorkspaceRepoIssues {
                        repo_path,
                        repo_name,
                        issues,
                        filter: filter.clone(),
                        error: None,
                    },
                    Err(e) => WorkspaceRepoIssues {
                        repo_path,
                        repo_name,
                        issues: vec![],
                        filter: filter.clone(),
                        error: Some(e),
                    },
                }
            }
        }
    })
}
