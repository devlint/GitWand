//! Git read-only Tauri commands (§3.4h migration).
//!
//! Ten Tauri commands grouped here because they share parsers, helpers and
//! all live on the read side of git (no working-tree mutation):
//!
//!   - `git_status` — porcelain v2 via libgit2 fast path + CLI fallback.
//!   - `git_diff` — per-file diff (working tree or staged).
//!   - `git_log` — commit list (with branch / author filter).
//!   - `git_repo_state` — rebase / merge / cherry-pick / revert / bisect detection.
//!   - `git_show` — multi-file diff for a single commit.
//!   - `git_file_log` / `git_file_log_pickaxe` / `git_file_log_range` —
//!     per-file history with --follow + pickaxe + -L line ranges.
//!   - `git_file_diff` — one file's diff between two commits (history compare).
//!   - `git_blame` — porcelain blame, capped at 10 000 entries.
//!   - `preview_merge` — Phase 8.1 dry-run merge using `git merge-file`.
//!   - `preview_rebase` / `preview_cherry_pick` — v2.20.0 Conflict Predictor
//!     extension: side-effect-free 3-way previews for rebase / cherry-pick,
//!     returning the same `FileMergePreview` shape as `preview_merge`.
//!
//! Private helpers kept alongside their only callers:
//!   - `git_status_libgit2` / `libgit2_branch_status` / `libgit2_file_statuses`
//!     / `compute_push_remote_via_cli` — feed `git_status`.
//!   - `git_status_cli` — parity reference, also fallback for `git_status`.
//!   - `merge_file_preview` — three-way merge driver for the preview commands.
//!   - `build_3way_preview` / `rev_parse_verify` — shared by the rebase /
//!     cherry-pick predictors.
//!
//! All helpers (git_cmd, git_binary, hidden_cmd, resolve_git_dir,
//! read_git_*, has_unresolved_conflicts, parse_diff_hunks,
//! parse_file_log_output, git_changed_files) live in `crate::git::*` and
//! are reached via the glob below.

use crate::git::*;
use crate::repo_registry::{in_git_folder, RepoDir};
use crate::types::*;
use std::path::{Component, Path};

// ─── Git status ───────────────────────────────────────────
//
// The user-facing Tauri command tries the libgit2 implementation first
// (avoids 1-3 git subprocess spawns per call — `git status` was the
// 2-second poll's hottest IPC). On any libgit2 error it falls back to
// the CLI parser, which remains the parity-test reference.
//
// Robustness: libgit2 occasionally chokes on edge-case repo layouts
// (partial clones, exotic submodule configs, malformed configs). The
// fallback ensures we never regress vs. the v2.8 baseline.

#[tauri::command]
pub(crate) async fn git_status(
    cwd: RepoDir,
    pathspec: Option<String>,
) -> Result<GitStatus, String> {
    // Shared guard: block only while a writer mutates this repo (checkout /
    // fetch / submodule update), so a background status refresh can't observe a
    // half-rebuilt working tree — the source of the `os error 2` on git status
    // seen during a submodule-heavy sync. See git::repo_lock. Covers both the
    // libgit2 fast path and the `git_status_cli` fallback below (a plain
    // helper, not a command — it does not re-lock).
    let _repo = repo_lock::read(cwd.as_str());
    // When a pathspec is provided, skip the libgit2 fast path and use the CLI
    // directly — libgit2's status API does not accept a pathspec filter the
    // same way `git status -- <path>` does.
    if let Some(ref p) = pathspec {
        let p = p.trim();
        if !p.is_empty() {
            return git_status_cli(cwd.as_str().to_string(), Some(p.to_string()));
        }
    }
    // No pathspec: try libgit2 fast-path, fall back to CLI (parity reference).
    match git_status_libgit2(cwd.as_str()) {
        Ok(s) => Ok(s),
        Err(e) => {
            // Soft-fail: log but keep going. Don't surface libgit2 errors
            // to the UI when CLI works.
            eprintln!(
                "[git_status] libgit2 fast path failed ({}); falling back to CLI",
                e
            );
            git_status_cli(cwd.as_str().to_string(), None)
        }
    }
}

/// libgit2 implementation of git_status. Mirrors the GitStatus shape that
/// `git_status_cli` produces from `git status --porcelain=v2 --branch`.
///
/// What it covers in-process:
///   - Current branch (HEAD shorthand)
///   - Upstream tracking branch (`origin/main` etc.)
///   - Ahead/behind via `repo.graph_ahead_behind`
///   - Staged / unstaged / untracked / conflicted file lists with
///     rename detection enabled to match porcelain v2 behavior
///
/// What it delegates to git CLI:
///   - Push remote detection (`@{push}`) and ahead-of-push count.
///     This is a rare path (only fires when a triangular workflow is
///     configured) and `@{push}` syntax is git-CLI-only — libgit2 has
///     no direct equivalent. Calling git here for the few users with
///     triangular setups is acceptable; the common case is unaffected.
pub(crate) fn git_status_libgit2(cwd: &str) -> Result<GitStatus, String> {
    let repo = git2::Repository::open(cwd).map_err(|e| format!("git2 open: {}", e))?;

    // ── Branch + upstream + ahead/behind ────────────────────────────────
    let (branch, ahead, behind, remote, remote_branch_exists) = libgit2_branch_status(&repo);

    // ── File status buckets ─────────────────────────────────────────────
    let (staged, unstaged, untracked, conflicted) = libgit2_file_statuses(&repo)?;

    // ── Push remote (triangular workflow) — CLI fallback ────────────────
    let (push_remote, ahead_push, tracked) = compute_push_remote_via_cli(cwd, remote.as_deref());
    let push_to_address = !tracked && libgit2_pushes_to_address(&repo, &branch);

    let main_commit_count = compute_main_commit_count(cwd, &branch);

    Ok(GitStatus {
        branch,
        remote,
        remote_branch_exists,
        ahead,
        behind,
        main_commit_count,
        push_remote,
        push_to_address,
        ahead_push,
        staged,
        unstaged,
        untracked,
        conflicted,
    })
}

/// Branch shorthand + ahead/behind + upstream name (e.g. "origin/main") +
/// whether a matching remote-tracking branch exists.
///
/// Returns ("unknown", 0, 0, None, false) on any failure path so the caller
/// can still produce a valid GitStatus. The trailing bool is
/// `remote_branch_exists`: true whenever an upstream is configured, or — when
/// none is — a remote-tracking ref matching the branch name was found.
fn libgit2_branch_status(repo: &git2::Repository) -> (String, i32, i32, Option<String>, bool) {
    let head = match repo.head() {
        Ok(h) => h,
        Err(_) => return (String::from("unknown"), 0, 0, None, false),
    };
    let branch = head.shorthand().unwrap_or("").to_string();
    let local_oid = match head.target() {
        Some(o) => o,
        None => return (branch, 0, 0, None, false),
    };
    // Detached HEAD (or shorthand resolves to "HEAD") → no local branch object,
    // therefore no upstream. CLI returns the same in that case.
    let local_branch = match repo.find_branch(&branch, git2::BranchType::Local) {
        Ok(b) => b,
        Err(_) => return (branch, 0, 0, None, false),
    };
    let upstream = match local_branch.upstream() {
        Ok(u) => u,
        // No configured upstream. The branch may still live on a remote
        // (pushed without --set-upstream, `gh pr checkout`, fork checkout…).
        // Probe for a matching remote-tracking ref so the UI doesn't offer to
        // "publish" an already-published branch. `remote` stays None (no
        // `@{u}` — a first push still needs --set-upstream), but ahead/behind
        // are computed against the discovered ref and the bool flips to true.
        Err(_) => return detect_untracked_remote_branch(repo, &branch, local_oid),
    };
    // upstream.name() returns Result<Option<&str>>: None when the ref name
    // is non-UTF-8 (extremely rare). Keep ahead/behind=0 in that case.
    let upstream_name = upstream.name().ok().flatten().map(|s| s.to_string());
    let upstream_oid = match upstream.get().target() {
        Some(o) => o,
        None => return (branch, 0, 0, upstream_name, true),
    };
    let (a, b) = match repo.graph_ahead_behind(local_oid, upstream_oid) {
        Ok(pair) => pair,
        Err(_) => return (branch, 0, 0, upstream_name, true),
    };
    (branch, a as i32, b as i32, upstream_name, true)
}

/// When no upstream is configured, look for a remote-tracking branch whose
/// short name is "<remote>/<branch>" (origin preferred). On a match, returns
/// ahead/behind against it with `remote_branch_exists = true`; `remote` is
/// kept None because there is no `@{u}` to push to yet. No match → all-zero
/// counts and false.
fn detect_untracked_remote_branch(
    repo: &git2::Repository,
    branch: &str,
    local_oid: git2::Oid,
) -> (String, i32, i32, Option<String>, bool) {
    if branch.is_empty() {
        return (branch.to_string(), 0, 0, None, false);
    }
    for candidate in remote_tracking_candidates(repo, branch) {
        if let Ok(rb) = repo.find_branch(&candidate, git2::BranchType::Remote) {
            if let Some(remote_oid) = rb.get().target() {
                let (a, b) = repo
                    .graph_ahead_behind(local_oid, remote_oid)
                    .unwrap_or((0, 0));
                return (branch.to_string(), a as i32, b as i32, None, true);
            }
        }
    }
    (branch.to_string(), 0, 0, None, false)
}

/// Candidate remote-tracking short names for `branch`, origin first so the
/// canonical remote wins when several carry the same branch name.
fn remote_tracking_candidates(repo: &git2::Repository, branch: &str) -> Vec<String> {
    let mut candidates = vec![format!("origin/{}", branch)];
    if let Ok(remotes) = repo.remotes() {
        for name in remotes.iter().flatten() {
            if name == "origin" {
                continue;
            }
            candidates.push(format!("{}/{}", name, branch));
        }
    }
    candidates
}

/// (staged, unstaged, untracked, conflicted) file lists.
type FileStatusesResult =
    Result<(Vec<FileChange>, Vec<FileChange>, Vec<String>, Vec<String>), String>;

/// Build (staged, unstaged, untracked, conflicted) from `repo.statuses()`.
/// Mirrors the porcelain v2 logic in `git_status_cli`: a single file with
/// both index and worktree changes appears in BOTH `staged` and `unstaged`.
fn libgit2_file_statuses(repo: &git2::Repository) -> FileStatusesResult {
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true)
        // List every file inside a brand-new directory instead of the
        // directory itself (issue #181). Without this, libgit2 reports
        // `newfolder/` as a single entry, like git's default
        // `--untracked-files=normal`, and the sidebar tree renders it as one
        // opaque leaf row, so the folder's contents only became visible once
        // staged. `git_status_cli` passes `--untracked-files=all` for the
        // same reason.
        .recurse_untracked_dirs(true)
        .include_ignored(false)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .renames_from_rewrites(true);

    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| format!("git2 statuses: {}", e))?;

    let mut staged: Vec<FileChange> = Vec::new();
    let mut unstaged: Vec<FileChange> = Vec::new();
    let mut untracked: Vec<String> = Vec::new();
    let mut conflicted: Vec<String> = Vec::new();

    for entry in statuses.iter() {
        let s = entry.status();
        let path = entry.path().unwrap_or("").to_string();
        if path.is_empty() {
            continue;
        }

        // Conflicted is mutually exclusive with the other buckets in the CLI
        // output (porcelain v2 emits `u` lines that the CLI parser routes to
        // `conflicted`, never to staged/unstaged).
        if s.contains(git2::Status::CONFLICTED) {
            conflicted.push(path);
            continue;
        }

        if s.contains(git2::Status::WT_NEW) {
            // Untracked. CLI also uses a separate bucket here.
            untracked.push(path);
            continue;
        }

        // Index (staged) side — pick the most specific status, with the same
        // priority order the CLI parser applies:
        //   A > M > D > R > TypeChange (mapped to "modified")
        let staged_kind = if s.contains(git2::Status::INDEX_NEW) {
            Some("added")
        } else if s.contains(git2::Status::INDEX_MODIFIED) {
            Some("modified")
        } else if s.contains(git2::Status::INDEX_DELETED) {
            Some("deleted")
        } else if s.contains(git2::Status::INDEX_RENAMED) {
            Some("renamed")
        } else if s.contains(git2::Status::INDEX_TYPECHANGE) {
            Some("modified")
        } else {
            None
        };

        if let Some(kind) = staged_kind {
            let old_path = if kind == "renamed" {
                entry
                    .head_to_index()
                    .and_then(|d| d.old_file().path().map(|p| p.to_string_lossy().to_string()))
            } else {
                None
            };
            staged.push(FileChange {
                path: path.clone(),
                status: kind.to_string(),
                old_path,
            });
        }

        // Worktree (unstaged) side — same priority logic.
        let unstaged_kind = if s.contains(git2::Status::WT_MODIFIED) {
            Some("modified")
        } else if s.contains(git2::Status::WT_DELETED) {
            Some("deleted")
        } else if s.contains(git2::Status::WT_RENAMED) {
            Some("renamed")
        } else if s.contains(git2::Status::WT_TYPECHANGE) {
            Some("modified")
        } else {
            None
        };

        if let Some(kind) = unstaged_kind {
            let old_path = if kind == "renamed" {
                entry
                    .index_to_workdir()
                    .and_then(|d| d.old_file().path().map(|p| p.to_string_lossy().to_string()))
            } else {
                None
            };
            unstaged.push(FileChange {
                path,
                status: kind.to_string(),
                old_path,
            });
        }
    }

    Ok((staged, unstaged, untracked, conflicted))
}

/// Triangular-workflow detection — uses git CLI for `@{push}` resolution
/// since libgit2 has no first-class equivalent. Returns (push_remote_ref,
/// ahead_count) only when the push remote differs from the upstream;
/// otherwise (None, 0) so the UI shows a single ahead badge. The last one says
/// whether `@{push}` resolved, which it never does to an address.
fn compute_push_remote_via_cli(cwd: &str, upstream: Option<&str>) -> (Option<String>, i32, bool) {
    let push_out = git_cmd()
        .args(["rev-parse", "--abbrev-ref", "@{push}"])
        .current_dir(cwd)
        .output();
    let push_ref = match push_out {
        Ok(p) if p.status.success() => String::from_utf8_lossy(&p.stdout).trim().to_string(),
        _ => return (None, 0, false),
    };
    if push_ref.is_empty() || Some(push_ref.as_str()) == upstream {
        return (None, 0, !push_ref.is_empty());
    }
    let count_out = git_cmd()
        .args(["rev-list", "--count", &format!("{}..HEAD", push_ref)])
        .current_dir(cwd)
        .output();
    let ahead_push = match count_out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout)
            .trim()
            .parse()
            .unwrap_or(0),
        _ => 0,
    };
    (Some(push_ref), ahead_push, true)
}

/// Whether `branch` is configured to push to an address instead of one of the
/// remotes (`gh pr checkout` of a fork writes one): git keeps no copy of what
/// is there, so its counts would describe another branch. True as well when
/// the configuration cannot be read. The plain name of a remote this
/// repository does not have (a global `remote.pushDefault`) is no address,
/// unless git makes one of it (`plain_name_is_address`).
fn pushes_to_address(cwd: &str, branch: &str) -> bool {
    match git2::Repository::open(cwd) {
        Ok(repo) => libgit2_pushes_to_address(&repo, branch),
        Err(_) => pushes_to_address_via_cli(cwd, branch),
    }
}

/// `pushes_to_address` without a git process, but for the plain name of no
/// remote: the status runs all the time.
fn libgit2_pushes_to_address(repo: &git2::Repository, branch: &str) -> bool {
    read_push_address(repo, branch).unwrap_or(true)
}

fn read_push_address(repo: &git2::Repository, branch: &str) -> Result<bool, git2::Error> {
    // No such branch (detached, unborn): nothing is pushed.
    if repo.find_branch(branch, git2::BranchType::Local).is_err() {
        return Ok(false);
    }
    let config = repo.config()?.snapshot()?;
    // As git's `pushremote_for_branch`: the first one that is set, even empty.
    let mut to = None;
    for key in [
        format!("branch.{branch}.pushRemote"),
        "remote.pushDefault".to_string(),
        format!("branch.{branch}.remote"),
    ] {
        match config.get_string(&key) {
            Ok(value) => {
                to = Some(value);
                break;
            }
            Err(e) if e.code() == git2::ErrorCode::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    let Some(to) = to.filter(|to| !matches!(to.as_str(), "" | ".")) else {
        return Ok(false);
    };
    // A remote may be named `team/eu`. As `git remote`, any key names it.
    let prefix = format!("remote.{to}.");
    let mut named = false;
    config.entries(Some("^remote\\..*"))?.for_each(|entry| {
        named |= entry
            .name()
            .and_then(|key| key.strip_prefix(&prefix))
            .is_some_and(|variable| !variable.contains('.'));
    })?;
    if may_be_address(&to) {
        return Ok(!named || to.starts_with('/'));
    }
    Ok(!named && plain_name_is_address(repo, &to))
}

/// `pushes_to_address` as git itself reads the configuration: the reference,
/// and for a repository libgit2 cannot open.
fn pushes_to_address_via_cli(cwd: &str, branch: &str) -> bool {
    let out = git_cmd()
        .args(["for-each-ref", "--format=%(push:remotename)"])
        .arg(format!("refs/heads/{branch}"))
        .current_dir(cwd)
        .output();
    let Ok(out) = out else { return true };
    let to = String::from_utf8_lossy(&out.stdout);
    let to = to.trim_end_matches(['\n', '\r']);
    remote_is_address(cwd, to).unwrap_or(true)
}

/// Whether what git's configuration calls a remote is an address: no remote
/// has that name, and git would go somewhere with it.
fn remote_is_address(cwd: &str, remote: &str) -> Result<bool, String> {
    if matches!(remote, "" | ".") || super::ops::remote_names(cwd)?.iter().any(|n| n == remote) {
        return Ok(false);
    }
    Ok(may_be_address(remote)
        || git2::Repository::discover(cwd)
            .map_or(true, |repo| plain_name_is_address(&repo, remote)))
}

/// Whether git makes an address of a plain name no remote has: through
/// `url.<address>.insteadOf` (`git ls-remote --get-url` contacts nothing) or
/// `pushInsteadOf`, or because a repository of that name is in the worktree,
/// where git pushes from. True when it cannot be read.
fn plain_name_is_address(repo: &git2::Repository, name: &str) -> bool {
    let top = repo.workdir().unwrap_or_else(|| repo.path());
    let is_repository = |dir: std::path::PathBuf| {
        dir.join(".git").exists()
            || (dir.join("HEAD").exists() && dir.join("objects").exists())
            || crate::repo_registry::git_may_take(&dir)
    };
    if is_repository(top.join(name)) || is_repository(top.join(format!("{name}.git"))) {
        return true;
    }
    let rewritten_to_push = || -> Result<bool, git2::Error> {
        let config = repo.config()?.snapshot()?;
        let mut found = false;
        config
            .entries(Some(r"^url\..*\.pushinsteadof$"))?
            .for_each(|e| found |= e.value().is_some_and(|start| name.starts_with(start)))?;
        Ok(found)
    };
    if rewritten_to_push().unwrap_or(true) {
        return true;
    }
    let out = git_cmd()
        .args(["ls-remote", "--get-url", "--", name])
        .current_dir(top)
        .output();
    !out.is_ok_and(|out| {
        out.status.success()
            && String::from_utf8_lossy(&out.stdout).trim_end_matches(['\n', '\r']) == name
    })
}

/// Whether a push or a fetch to `remote`, as git's configuration names it,
/// goes to an address instead of a remote of the repository.
#[tauri::command]
pub(crate) async fn git_remote_is_address(cwd: RepoDir, remote: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || remote_is_address(cwd.as_str(), &remote))
        .await
        .map_err(|e| e.to_string())?
}

/// Whether what git's configuration calls a remote may be an address: not the
/// plain name of one. Mirrored by `mayBeAddress` (dev-remote-address.mjs).
fn may_be_address(remote: &str) -> bool {
    remote == ".." || remote.contains(['/', '\\', ':'])
}

/// CLI-backed implementation of `git_status`. Kept as the reference for the
/// parity tests (`tests/parity/git-status.test.mjs` compares Rust output
/// against the Node dev-server, both calling `git status --porcelain=v2`).
///
/// The user-facing Tauri command `git_status` (above) routes to the libgit2
/// implementation `git_status_libgit2` instead, with this CLI version as a
/// fallback on libgit2 errors.
pub(crate) fn git_status_cli(cwd: String, pathspec: Option<String>) -> Result<GitStatus, String> {
    // `--no-optional-locks`: a read-only status must never rewrite
    // `.git/index`. Git refreshes the index's stat cache (and takes
    // `index.lock` to write it back) whenever an entry's stat data is stale
    // but its content is unchanged: a `touch`, a save-then-undo, a checkout,
    // or just coarse mtime granularity on a network mount. The v3.10.0
    // filesystem watcher classifies that write as an `index` change and
    // refreshes the repo, which reads status again: GitWand feeding its own
    // watcher. Must stay in sync with the dev-server's `/api/git-status`
    // route, which the parity harness compares this against.
    // `core.quotePath=false`: "café.ts" as libgit2 names it, not
    // `"caf\303\251.ts"`. No `-z`: it would name the paths from the root.
    let mut args: Vec<String> = vec![
        "-c".to_string(),
        "core.quotePath=false".to_string(),
        "--no-optional-locks".to_string(),
        "status".to_string(),
        "--porcelain=v2".to_string(),
        "--branch".to_string(),
        // Recurse into untracked directories (issue #181). git's default
        // (`normal`) collapses a never-staged directory into a single
        // `newfolder/` entry, which the sidebar tree cannot expand. Passing
        // the flag explicitly also aligns this path with the libgit2 fast
        // path, which reports untracked files regardless of a repo-local
        // `status.showUntrackedFiles`.
        "--untracked-files=all".to_string(),
    ];
    if let Some(ref p) = pathspec {
        let p = p.trim();
        if !p.is_empty() {
            args.push("--".to_string());
            args.push(p.to_string());
        }
    }
    let output = git_cmd()
        .args(&args)
        .current_dir(&cwd)
        .output()
        .map_err(|e| format!("Failed to run git status: {}", e))?;

    if !output.status.success() {
        return Err("git status failed".to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut branch = String::from("unknown");
    let mut remote: Option<String> = None;
    let mut ahead: i32 = 0;
    let mut behind: i32 = 0;
    let mut staged: Vec<FileChange> = Vec::new();
    let mut unstaged: Vec<FileChange> = Vec::new();
    let mut untracked: Vec<String> = Vec::new();
    let mut conflicted: Vec<String> = Vec::new();

    // `# branch.ab` comes only with an upstream that resolves: without it, the
    // configured upstream is gone (deleted on the remote, pruned) and counts as
    // none, as libgit2's `upstream()` does in `git_status_libgit2`.
    let mut saw_ab = false;
    for line in stdout.lines() {
        if line.starts_with("# branch.head ") {
            branch = line
                .strip_prefix("# branch.head ")
                .unwrap_or("unknown")
                .to_string();
        } else if line.starts_with("# branch.ab ") {
            saw_ab = true;
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 4 {
                ahead = parts[2]
                    .strip_prefix('+')
                    .unwrap_or("0")
                    .parse()
                    .unwrap_or(0);
                behind = parts[3]
                    .strip_prefix('-')
                    .unwrap_or("0")
                    .parse()
                    .unwrap_or(0);
            }
        } else if line.starts_with("# branch.oid ") {
            // track oid if needed
        } else if line.starts_with("# branch.upstream ") {
            remote = Some(
                line.strip_prefix("# branch.upstream ")
                    .unwrap_or("")
                    .to_string(),
            );
        } else if line.starts_with("u ") {
            // unmerged (conflicted) — porcelain v2 format:
            // u <xy> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            // All fields separated by spaces (no tabs)
            let parts: Vec<&str> = line.splitn(11, ' ').collect();
            if parts.len() >= 11 {
                conflicted.push(parts[10].to_string());
            }
        } else if line.starts_with("1 ") {
            // ordinary changed entry — porcelain v2 format:
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            // All fields separated by spaces (no tabs)
            let fields: Vec<&str> = line.splitn(9, ' ').collect();
            if fields.len() < 9 {
                continue;
            }
            let xy = fields[1];
            let path = fields[8].to_string();

            if xy.len() < 2 {
                continue;
            }

            let staged_char = xy.chars().next().unwrap();
            let unstaged_char = xy.chars().nth(1).unwrap();

            // Staged changes
            if staged_char != '.' {
                let status = match staged_char {
                    'A' => "added",
                    'M' => "modified",
                    'D' => "deleted",
                    'R' => "renamed",
                    _ => "modified",
                }
                .to_string();
                staged.push(FileChange {
                    path: path.clone(),
                    status,
                    old_path: None,
                });
            }

            // Unstaged changes
            if unstaged_char != '.' {
                let status = match unstaged_char {
                    'M' => "modified",
                    'D' => "deleted",
                    _ => "modified",
                }
                .to_string();
                unstaged.push(FileChange {
                    path,
                    status,
                    old_path: None,
                });
            }
        } else if line.starts_with("2 ") {
            // renamed/copied entry — porcelain v2 format:
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\t<origPath>
            // Fields separated by spaces, but path and origPath separated by tab
            let tab_idx = line.find('\t');
            let meta_part = if let Some(idx) = tab_idx {
                &line[..idx]
            } else {
                line
            };
            let fields: Vec<&str> = meta_part.split_whitespace().collect();
            if fields.len() < 10 {
                continue;
            }
            let xy = fields[1];
            let path = fields[9].to_string();
            let old_path = tab_idx.map(|idx| line[idx + 1..].to_string());

            if xy.len() < 2 {
                continue;
            }

            let staged_char = xy.chars().next().unwrap();
            let unstaged_char = xy.chars().nth(1).unwrap();

            // Staged changes
            if staged_char != '.' {
                let status = match staged_char {
                    'A' => "added",
                    'M' => "modified",
                    'D' => "deleted",
                    'R' => "renamed",
                    _ => "modified",
                }
                .to_string();
                staged.push(FileChange {
                    path: path.clone(),
                    status,
                    old_path: old_path.clone(),
                });
            }

            // Unstaged changes
            if unstaged_char != '.' {
                let status = match unstaged_char {
                    'M' => "modified",
                    'D' => "deleted",
                    _ => "modified",
                }
                .to_string();
                unstaged.push(FileChange {
                    path,
                    status,
                    old_path,
                });
            }
        } else if line.starts_with("? ") {
            // untracked
            let path = line.strip_prefix("? ").unwrap_or("").to_string();
            if !path.is_empty() {
                untracked.push(path);
            }
        }
    }

    if !saw_ab {
        remote = None;
    }

    // If upstream exists but ahead/behind are 0, try rev-list as fallback
    if remote.is_some() && ahead == 0 && behind == 0 {
        if let Ok(rev_output) = git_cmd()
            .args(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
            .current_dir(&cwd)
            .output()
        {
            if rev_output.status.success() {
                let rev_str = String::from_utf8_lossy(&rev_output.stdout);
                let nums: Vec<i32> = rev_str
                    .split_whitespace()
                    .filter_map(|s| s.parse().ok())
                    .collect();
                if nums.len() >= 2 {
                    ahead = nums[0];
                    behind = nums[1];
                }
            }
        }
    }

    // ── Remote branch existence (no upstream configured) ─────────────────────
    // Mirror the libgit2 path: when there is no `@{u}`, the branch may still be
    // on a remote. Detect a matching remote-tracking ref and compute ahead/
    // behind against it so the UI doesn't offer to "publish" an already-pushed
    // branch. `remote` stays None — a first push still needs --set-upstream.
    let mut remote_branch_exists = remote.is_some();
    if remote.is_none() && !branch.is_empty() && branch != "unknown" {
        if let Some(remote_ref) = find_untracked_remote_ref_cli(&cwd, &branch) {
            remote_branch_exists = true;
            if let Ok(rl) = git_cmd()
                .args([
                    "rev-list",
                    "--left-right",
                    "--count",
                    &format!("{}...HEAD", remote_ref),
                ])
                .current_dir(&cwd)
                .output()
            {
                if rl.status.success() {
                    let nums: Vec<i32> = String::from_utf8_lossy(&rl.stdout)
                        .split_whitespace()
                        .filter_map(|s| s.parse().ok())
                        .collect();
                    if nums.len() >= 2 {
                        // left = commits on the remote ref not in HEAD (behind),
                        // right = commits on HEAD not on the remote ref (ahead).
                        behind = nums[0];
                        ahead = nums[1];
                    }
                }
            }
        }
    }

    // ── Triangular / fork workflow ───────────────────────────────────────────
    // When push.default = "upstream" or a fork is set up, the push remote may
    // differ from the upstream (fetch) remote. Detect this and compute a
    // separate ahead count so the UI can show two distinct badges.
    let mut push_remote: Option<String> = None;
    let mut ahead_push: i32 = 0;
    let mut tracked = false;

    let push_ref_out = git_cmd()
        .args(["rev-parse", "--abbrev-ref", "@{push}"])
        .current_dir(&cwd)
        .output();

    if let Ok(p) = push_ref_out {
        if p.status.success() {
            let push_ref = String::from_utf8_lossy(&p.stdout).trim().to_string();
            let upstream_ref = remote.as_deref().unwrap_or("");
            tracked = !push_ref.is_empty();
            // Only proceed if push remote is set AND differs from upstream
            if !push_ref.is_empty() && push_ref != upstream_ref {
                // ahead of push remote (how many commits would be pushed)
                let rl = git_cmd()
                    .args(["rev-list", "--count", &format!("{}..HEAD", push_ref)])
                    .current_dir(&cwd)
                    .output();
                if let Ok(o) = rl {
                    if o.status.success() {
                        ahead_push = String::from_utf8_lossy(&o.stdout)
                            .trim()
                            .parse()
                            .unwrap_or(0);
                    }
                }
                push_remote = Some(push_ref);
            }
        }
    }

    let push_to_address = !tracked && pushes_to_address(&cwd, &branch);
    let main_commit_count = compute_main_commit_count(&cwd, &branch);

    Ok(GitStatus {
        branch,
        remote,
        remote_branch_exists,
        ahead,
        behind,
        main_commit_count,
        push_remote,
        push_to_address,
        ahead_push,
        staged,
        unstaged,
        untracked,
        conflicted,
    })
}

/// Find a remote-tracking ref "<remote>/<branch>" (origin preferred) when no
/// upstream is configured. Returns the short ref name (e.g.
/// "origin/feature") or None. Uses exact `rev-parse --verify` lookups so a
/// branch named "x" never matches an unrelated "remote/foo/x".
fn find_untracked_remote_ref_cli(cwd: &str, branch: &str) -> Option<String> {
    let remotes_out = git_cmd().args(["remote"]).current_dir(cwd).output().ok()?;
    if !remotes_out.status.success() {
        return None;
    }
    let remotes_raw = String::from_utf8_lossy(&remotes_out.stdout);
    let names: Vec<String> = remotes_raw
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // origin first, then the rest in declared order.
    let ordered = std::iter::once("origin")
        .filter(|o| names.iter().any(|n| n == o))
        .map(|s| s.to_string())
        .chain(names.iter().filter(|n| *n != "origin").cloned());

    for remote_name in ordered {
        let candidate = format!("{}/{}", remote_name, branch);
        if let Ok(o) = git_cmd()
            .args([
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/remotes/{}", candidate),
            ])
            .current_dir(cwd)
            .output()
        {
            if o.status.success() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Helper to compute the number of commits the *remote-tracking* branch
/// (origin/branch) is ahead of the "main" branch. Used to disable
/// merge/rebase actions when the branch is fresh/empty (v2.15).
///
/// Checks in order: main, master, origin/main, origin/master.
fn compute_main_commit_count(cwd: &str, branch: &str) -> i32 {
    let remote_ref = format!("origin/{}", branch);
    for base in ["main", "master", "origin/main", "origin/master"] {
        if let Ok(output) = git_cmd()
            .args(["rev-list", "--count", &format!("{}..{}", base, remote_ref)])
            .current_dir(cwd)
            .output()
        {
            if output.status.success() {
                let s = String::from_utf8_lossy(&output.stdout);
                if let Ok(count) = s.trim().parse::<i32>() {
                    return count;
                }
            }
        }
    }
    // Default to 1 so we don't accidentally disable actions if we can't
    // find a base branch to compare against, or if the remote branch doesn't exist yet.
    1
}

// ─── Git diff ────────────────────────────────────────────────

/// Defensive truncation of raw `git diff` output at `DIFF_TRUNCATE_BYTES`.
/// Slices at the last newline within the cap so the parser never sees a hunk
/// header (or line) split mid-way. Returns the kept bytes and, when cut, the
/// original size for `GitDiff::truncated_from_bytes`.
pub(crate) fn truncate_diff_output(raw: &[u8]) -> (&[u8], Option<u64>) {
    if raw.len() <= DIFF_TRUNCATE_BYTES {
        return (raw, None);
    }
    let mut cut = DIFF_TRUNCATE_BYTES;
    // Walk back to the last \n so the parser sees complete lines.
    while cut > 0 && raw[cut - 1] != b'\n' {
        cut -= 1;
    }
    (&raw[..cut], Some(raw.len() as u64))
}

#[tauri::command]
pub(crate) async fn git_diff(cwd: RepoDir, path: String, staged: bool) -> Result<GitDiff, String> {
    let dir = cwd;
    let cwd = dir.as_str().to_string();
    // Every mode below hands `path` to git, and the untracked fallback runs
    // `git diff --no-index`, which reads whatever file it names. Refuse
    // anything that resolves outside the repo (`..`, absolute, or through a
    // symlink) before spawning anything. git keeps getting the repo-relative
    // path; the resolved one is only the proof that it stays inside.
    let guarded = safe_repo_path(&cwd, &path)?;
    let root = Path::new(&cwd)
        .canonicalize()
        .map_err(|e| format!("cwd does not resolve: {}", e))?;
    if guarded == root {
        return Err("path must not be the repository root".to_string());
    }
    if in_git_folder(&guarded) {
        return Err(format!("inside the git folder: {path}"));
    }
    let _repo = repo_lock::read(&cwd);
    // A trailing slash means the sidebar handed us an untracked *directory*
    // entry, which has no diff. List what is inside instead so the UI can
    // render a folder panel. Mirrors `/api/git-diff` in dev-server.mjs, whose
    // behavior the Rust side used to lack entirely (issue #183). It must stay
    // ahead of the libgit2 fast path below: a directory is not a blob, so the
    // fast path would error, fall back to the CLI and hand the UI an empty
    // diff, which is exactly the bug #183 fixed.
    if path.ends_with('/') {
        return git_diff_directory(&cwd, path);
    }

    // What git (and libgit2, which panics on anything else) is handed: a
    // clean repo-relative path. The response still echoes `path` as given.
    let git_path = repo_relative_path(&cwd, &root, &path, &guarded);

    // libgit2 fast path (v3.10.0): avoids a git subprocess on the hottest read
    // path in the app. Any error falls back to the CLI, which stays the
    // reference implementation for the parity harness.
    let raw: Vec<u8> = match libgit2_diff_patch(&cwd, &git_path, staged) {
        Ok(patch) => patch.into_bytes(),
        Err(e) => {
            eprintln!("[git_diff] libgit2 fast path failed ({e}); falling back to CLI");
            // Raw content like libgit2's patch: no textconv, and the user's
            // patch config pinned away.
            let mut cmd = git_literal_cmd();
            cmd.args(PATCH_CONFIG).arg("diff");
            if staged {
                cmd.arg("--cached");
            }
            cmd.arg("--no-textconv")
                .args(PATCH_FLAGS)
                .arg("--")
                .arg(&git_path)
                .current_dir(&cwd);
            cmd.output()
                .map_err(|e| format!("Failed to run git diff: {}", e))?
                .stdout
        }
    };

    let (stdout_slice, mut truncated_from_bytes) = truncate_diff_output(&raw);
    let stdout = String::from_utf8_lossy(stdout_slice);
    let (mut hunks, mut status) = parse_diff_hunks(&stdout);

    // Untracked (not-yet-staged) files produce no output from `git diff`.
    // Fall back to `git diff --no-index -- /dev/null <path>` which generates
    // a proper "new file" diff with every line shown as an addition.
    // Note: --no-index always exits with code 1 when files differ, so we
    // ignore the exit status and only look at stdout.
    //
    // Guard: only fall back for genuinely UNTRACKED files. A tracked file
    // whose change is already staged also yields an empty unstaged `git diff`;
    // without this check the --no-index fallback would render the entire file
    // as an addition (all green) instead of showing no unstaged change.
    let is_untracked = !staged
        && hunks.is_empty()
        && truncated_from_bytes.is_none()
        && !git_literal_cmd()
            .args(["ls-files", "--error-unmatch", "--", &git_path])
            .current_dir(&cwd)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

    // Deleted, from the index too: nothing left to read.
    if is_untracked && root.join(&git_path).symlink_metadata().is_ok() {
        // `--no-index` reads the file itself: the rules of `read_file`.
        dir.file(&path)?;
        if let Ok(fb) = git_cmd()
            .args(PATCH_CONFIG)
            .args(["diff", "--no-index", "--no-textconv"])
            .args(PATCH_FLAGS)
            .args(["--", "/dev/null", &git_path])
            .current_dir(&cwd)
            .output()
        {
            // Same cap as the plain diff: a huge new file must not stream
            // its whole content over IPC.
            let (fb_slice, fb_truncated) = truncate_diff_output(&fb.stdout);
            let fb_stdout = String::from_utf8_lossy(fb_slice);
            let (fb_hunks, fb_status) = parse_diff_hunks(&fb_stdout);
            if !fb_hunks.is_empty() {
                hunks = fb_hunks;
                status = fb_status.or(Some("added".to_string()));
                truncated_from_bytes = fb_truncated;
            }
        }
    }

    Ok(GitDiff {
        path,
        hunks,
        status,
        old_path: None,
        truncated_from_bytes,
        is_directory: None,
        new_files: None,
        nested_repo: None,
        binary: None,
    })
}

/// `path` as a clean repo-relative path, `/`-separated: no `./`, and an
/// absolute path inside the repo made relative. libgit2 panics on either form
/// (`path_to_repo_path(..).unwrap()` in git2's index lookup).
///
/// `guarded` is what `safe_repo_path` resolved `path` to. It is only used when
/// `path` cannot be cleaned lexically (an absolute path under another spelling
/// of the repo root, or a `..` component), because it has symlinks resolved:
/// for a symlink as last component it names the target, not the link.
/// Either way the `--no-index` fallback reads the file the guard checked.
pub(crate) fn repo_relative_path(cwd: &str, root: &Path, path: &str, guarded: &Path) -> String {
    let p = Path::new(path);
    let rel = if p.is_absolute() {
        p.strip_prefix(cwd).or_else(|_| p.strip_prefix(root)).ok()
    } else {
        Some(p)
    };
    let mut parts: Vec<String> = Vec::new();
    if let Some(rel) = rel {
        for c in rel.components() {
            match c {
                Component::Normal(n) => parts.push(n.to_string_lossy().into_owned()),
                Component::CurDir => {}
                _ => {
                    parts.clear();
                    break;
                }
            }
        }
    }
    if parts.is_empty() {
        let fallback = guarded.strip_prefix(root).unwrap_or(guarded);
        parts = fallback
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
    }
    parts.join("/")
}

/// `git_diff` for a directory path: the untracked files inside it.
///
/// A directory carrying its own `.git` is reported as a nested repo with no
/// file list. Git never looks inside one, so `ls-files --others` answers with
/// the directory itself; listing that would hand the UI a row which reopens
/// this very panel. Since `git status --untracked-files=all` (issue #181), a
/// nested repo is in fact the only directory entry the sidebar can still
/// produce.
fn git_diff_directory(cwd: &str, path: String) -> Result<GitDiff, String> {
    let dir = safe_repo_path(cwd, &path)?;

    let raw: Vec<String> = git_literal_cmd()
        .args(["ls-files", "--others", "--exclude-standard", "--"])
        .arg(&dir)
        .current_dir(cwd)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| l.to_string())
                .collect()
        })
        .unwrap_or_default();

    // Two independent signals, either is enough: an own `.git` (a directory
    // for a plain clone, a file for a worktree or an absorbed submodule), or
    // git answering with the directory instead of its contents.
    let nested = dir.join(".git").exists() || raw == [path.clone()];

    Ok(GitDiff {
        path,
        hunks: Vec::new(),
        status: None,
        old_path: None,
        truncated_from_bytes: None,
        is_directory: Some(true),
        new_files: Some(if nested { Vec::new() } else { raw }),
        nested_repo: if nested { Some(true) } else { None },
        binary: None,
    })
}

// ─── Git log ─────────────────────────────────────────────────

// This signature is the Tauri IPC contract (see `backend.ts`); regrouping
// its optional filters into a params struct is a frontend+backend API-shape
// change, not a mechanical clippy fix. Deferred out of this chore(ci) PR —
// see PR1 clippy cleanup notes.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn git_log(
    cwd: RepoDir,
    count: Option<i32>,
    all: Option<bool>,
    author: Option<String>,
    offset: Option<i32>,
    branch: Option<String>,
    pathspec: Option<String>,
    since: Option<String>,
) -> Result<Vec<GitLogEntry>, String> {
    if let Some(branch) = &branch {
        check_revision(branch)?;
    }
    let cwd = cwd.as_str();
    let _repo = repo_lock::read(cwd);
    let limit = count.unwrap_or(100);
    let skip = offset.unwrap_or(0).max(0);
    // Default: current branch only (like `git log`). Pass `all: true` to include all refs.
    let include_all = all.unwrap_or(false);

    // Use unit separator (ASCII 0x1f) to delimit fields
    let format = "%h%x1f%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f%P%x1f%D%x1e";

    let mut args: Vec<String> = vec!["log".to_string()];
    if include_all {
        // `--exclude` scopes the NEXT `--all`: without it, Time Machine
        // snapshot refs (v3.8) walk into the Git Tree as real commits.
        args.push(format!(
            "--exclude={}/*",
            crate::git::snapshot::SNAPSHOT_REF_PREFIX
        ));
        args.push("--all".to_string());
    }
    if let Some(ref author_filter) = author {
        if !author_filter.is_empty() {
            args.push(format!("--author={}", author_filter));
        }
    }
    // Date lower bound (e.g. the heatmap's 6-month window). git accepts ISO
    // dates and relative forms like "27.weeks". Passed as one arg, no shell.
    if let Some(ref s) = since {
        if !s.is_empty() {
            args.push(format!("--since={}", s));
        }
    }
    if skip > 0 {
        args.push(format!("--skip={}", skip));
    }
    args.push(format!("-n{}", limit));
    if let Some(ref b) = branch {
        if !b.is_empty() {
            args.push(b.clone());
        }
    }
    args.push(format!("--format={}", format));

    // stash@{1+} are only in the reflog, not reachable via --all alone.
    // Add every stash commit hash as an extra starting point so all stashes appear.
    if include_all {
        if let Ok(stash_out) = git_cmd()
            .args(["stash", "list", "--format=%H"])
            .current_dir(cwd)
            .output()
        {
            for hash in String::from_utf8_lossy(&stash_out.stdout).lines() {
                let hash = hash.trim();
                if !hash.is_empty() {
                    args.push(hash.to_string());
                }
            }
        }
    }

    // Pathspec: append `-- <path>` as discrete args (no string interpolation).
    if let Some(ref p) = pathspec {
        let p = p.trim();
        if !p.is_empty() {
            args.push("--".to_string());
            args.push(p.to_string());
        }
    }

    let output = git_cmd()
        .args(&args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git log: {}", e))?;

    if !output.status.success() {
        return Err("git log failed".to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries: Vec<GitLogEntry> = Vec::new();

    // Split by record separator (0x1e)
    for record in stdout.split('\x1e') {
        let record = record.trim();
        if record.is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 9 {
            continue;
        }

        let parents: Vec<String> = fields[7]
            .split_whitespace()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();

        entries.push(GitLogEntry {
            hash: fields[0].to_string(),
            hash_full: fields[1].to_string(),
            author: fields[2].to_string(),
            email: fields[3].to_string(),
            date: fields[4].to_string(),
            message: fields[5].to_string(),
            body: fields[6].trim().to_string(),
            parents,
            refs: fields[8].trim().to_string(),
        });
    }

    entries.retain(|e| {
        !e.message.starts_with("index on ") && !e.message.starts_with("untracked files on ")
    });

    Ok(entries)
}

// ─── Git rev count ───────────────────────────────────────────

/// Count reachable commits, mirroring git_log's ref selection.
///
/// - `all: Some(true)` → `--all`
/// - `branch: Some(b)` → specific branch ref; otherwise HEAD
/// - `pathspec: Some(p)` → limit to commits touching that sub-tree via `-- <p>`
///
/// Returns the commit count as a `usize`. Stash commits are excluded (they are
/// unreachable from normal refs / --all without explicit reflog traversal).
#[tauri::command]
pub(crate) async fn git_rev_count(
    cwd: RepoDir,
    branch: Option<String>,
    all: Option<bool>,
    pathspec: Option<String>,
) -> Result<usize, String> {
    if let Some(branch) = &branch {
        check_revision(branch)?;
    }
    let include_all = all.unwrap_or(false);

    let mut args: Vec<String> = vec!["rev-list".to_string(), "--count".to_string()];

    if include_all {
        // `--exclude` scopes the NEXT `--all`: without it, Time Machine
        // snapshot refs (v3.8) walk into the Git Tree as real commits.
        args.push(format!(
            "--exclude={}/*",
            crate::git::snapshot::SNAPSHOT_REF_PREFIX
        ));
        args.push("--all".to_string());
    } else if let Some(ref b) = branch {
        if !b.is_empty() {
            args.push(b.clone());
        } else {
            args.push("HEAD".to_string());
        }
    } else {
        args.push("HEAD".to_string());
    }

    // Pathspec: discrete args, never interpolated
    if let Some(ref p) = pathspec {
        let p = p.trim();
        if !p.is_empty() {
            args.push("--".to_string());
            args.push(p.to_string());
        }
    }

    let output = git_cmd()
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git rev-list --count: {}", e))?;

    if !output.status.success() {
        // On an empty repo git rev-list HEAD fails; treat as 0
        return Ok(0);
    }

    let count_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let count: usize = count_str.parse().unwrap_or(0);
    Ok(count)
}

// ─── Refs fingerprint ────────────────────────────────────────

/// A fingerprint of what the all-refs Git Tree log (`git_log`) starts from
/// and decorates: every ref with its target (Time Machine snapshot refs
/// excluded, as in `git_log`), the HEAD of every worktree with the branch it
/// is on (`git log --all` walks the other worktrees' HEADs too; an unborn
/// branch still has its name), and the stash entries `git_log` adds as start
/// points. A watcher `refs`/`head` event that leaves it unchanged (a second
/// batch for one `git branch`, a snapshot ref, a read) needs no log reload.
///
/// Only compared for equality, in one process: not stable across versions.
#[tauri::command]
pub(crate) async fn git_refs_fingerprint(cwd: RepoDir) -> Result<String, String> {
    let _repo = repo_lock::read(cwd.as_str());
    refs_fingerprint(cwd.as_str())
}

fn refs_fingerprint(cwd: &str) -> Result<String, String> {
    use std::hash::{Hash, Hasher};

    let refs = git_cmd()
        // %(symref): a symbolic ref (`origin/HEAD`) can change target
        // without changing commit.
        .args([
            "for-each-ref",
            "--format=%(objectname) %(refname) %(symref)",
        ])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git for-each-ref: {}", e))?;
    if !refs.status.success() {
        return Err(String::from_utf8_lossy(&refs.stderr).trim().to_string());
    }
    // HEAD and branch of every worktree, this one included (an unborn HEAD
    // reads as zeros, with its branch name).
    let worktrees = git_cmd()
        .args(["worktree", "list", "--porcelain"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git worktree list: {}", e))?;
    if !worktrees.status.success() {
        return Err(String::from_utf8_lossy(&worktrees.stderr)
            .trim()
            .to_string());
    }
    // Older stash entries are log start points too; no stash is an error.
    let stashes = git_cmd()
        .args(["stash", "list", "--format=%H"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git stash list: {}", e))?;

    let snapshots = format!("{}/", crate::git::snapshot::SNAPSHOT_REF_PREFIX);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for line in String::from_utf8_lossy(&refs.stdout).lines() {
        let refname = line.split_once(' ').map_or(line, |(_, r)| r);
        if !refname.starts_with(&snapshots) {
            line.hash(&mut hasher);
        }
    }
    String::from_utf8_lossy(&worktrees.stdout).hash(&mut hasher);
    if stashes.status.success() {
        String::from_utf8_lossy(&stashes.stdout).hash(&mut hasher);
    }
    Ok(format!("{:016x}", hasher.finish()))
}

// ─── Git repo state (rebase / merge in progress) ─────────────

/// The marks a `BISECT_LOG` records: its `git bisect <term> <hash>` lines
/// (comments and `git bisect start` aside).
fn bisect_marks(log: &str) -> u32 {
    log.lines()
        .filter(|l| l.starts_with("git bisect ") && !l.starts_with("git bisect start"))
        .count() as u32
}

/// Returns the current operation state of the repository by inspecting the
/// .git directory directly — more reliable than parsing locale-dependent
/// `git status` messages.
#[tauri::command]
pub(crate) async fn git_repo_state(cwd: RepoDir) -> Result<RepoOperationState, String> {
    let git_dir = resolve_git_dir(cwd.as_str())?;

    // ── Plain or interactive rebase (git >= 2.26: rebase-merge dir) ───────
    let rebase_merge = git_dir.join("rebase-merge");
    if rebase_merge.exists() {
        let is_interactive = rebase_merge.join("interactive").exists();
        let step = read_git_u32(&rebase_merge.join("msgnum"));
        let total = read_git_u32(&rebase_merge.join("end"));
        let head = read_git_file(&git_dir.join("REBASE_HEAD"));
        let branch = read_git_file(&rebase_merge.join("head-name"))
            .map(|s| s.trim_start_matches("refs/heads/").to_string());
        return Ok(RepoOperationState {
            state: if is_interactive {
                "rebase_interactive".into()
            } else {
                "rebase".into()
            },
            has_conflict: has_unresolved_conflicts(cwd.as_str()),
            operation_head: head,
            target_branch: branch,
            step,
            total,
        });
    }

    // ── Old-style rebase-apply (git am / old --apply) ─────────────────────
    let rebase_apply = git_dir.join("rebase-apply");
    if rebase_apply.exists() {
        let step = read_git_u32(&rebase_apply.join("next"));
        let total = read_git_u32(&rebase_apply.join("last"));
        let head = read_git_file(&git_dir.join("REBASE_HEAD"));
        let branch = read_git_file(&rebase_apply.join("head-name"))
            .map(|s| s.trim_start_matches("refs/heads/").to_string());
        return Ok(RepoOperationState {
            state: "rebase".into(),
            has_conflict: has_unresolved_conflicts(cwd.as_str()),
            operation_head: head,
            target_branch: branch,
            step,
            total,
        });
    }

    // ── Merge in progress ─────────────────────────────────────────────────
    let merge_head = git_dir.join("MERGE_HEAD");
    if merge_head.exists() {
        return Ok(RepoOperationState {
            state: "merge".into(),
            has_conflict: has_unresolved_conflicts(cwd.as_str()),
            operation_head: read_git_file(&merge_head),
            target_branch: None,
            step: 0,
            total: 0,
        });
    }

    // ── Cherry-pick in progress ───────────────────────────────────────────
    let cherry_head = git_dir.join("CHERRY_PICK_HEAD");
    if cherry_head.exists() {
        return Ok(RepoOperationState {
            state: "cherry_pick".into(),
            has_conflict: has_unresolved_conflicts(cwd.as_str()),
            operation_head: read_git_file(&cherry_head),
            target_branch: None,
            step: 0,
            total: 0,
        });
    }

    // ── Revert in progress ────────────────────────────────────────────────
    let revert_head = git_dir.join("REVERT_HEAD");
    if revert_head.exists() {
        return Ok(RepoOperationState {
            state: "revert".into(),
            has_conflict: has_unresolved_conflicts(cwd.as_str()),
            operation_head: read_git_file(&revert_head),
            target_branch: None,
            step: 0,
            total: 0,
        });
    }

    // ── Bisect in progress (after the operations above, which take
    // precedence: a merge or cherry-pick can run inside a bisect) ─────────
    if let Ok(log) = std::fs::read_to_string(git_dir.join("BISECT_LOG")) {
        // `--no-checkout` bisects move BISECT_HEAD, not HEAD. Read through
        // libgit2: this runs after every status poll, no process spawned.
        let head_ref = if git_dir.join("BISECT_HEAD").exists() {
            "BISECT_HEAD"
        } else {
            "HEAD"
        };
        // `discover`, as git does: `cwd` may be a subdirectory of the worktree.
        let head = git2::Repository::discover(cwd.as_str())
            .ok()
            .and_then(|r| r.revparse_single(head_ref).ok().map(|o| o.id().to_string()));
        return Ok(RepoOperationState {
            state: "bisect".into(),
            has_conflict: false,
            operation_head: head,
            target_branch: None,
            // Marks so far (every `git bisect <term>` git logged): it moves
            // with each mark, from GitWand or a terminal, whatever the ref
            // backend, so the banner reloads on it even when HEAD stays.
            step: bisect_marks(&log),
            total: 0,
        });
    }

    // ── Clean ─────────────────────────────────────────────────────────────
    Ok(RepoOperationState {
        state: "clean".into(),
        has_conflict: false,
        operation_head: None,
        target_branch: None,
        step: 0,
        total: 0,
    })
}

// ─── Git show (commit diff) ──────────────────────────────────

#[tauri::command]
pub(crate) async fn git_show(cwd: RepoDir, hash: String) -> Result<Vec<GitDiff>, String> {
    validate_revision("hash", &hash)?;
    let _repo = repo_lock::read(cwd.as_str());
    // `--no-show-signature`: `log.showSignature=true` would print gpg output
    // into the patch even with an empty `--format=`. `log.diffMerges`: an
    // explicit `-m` takes its mode from there (git 2.31+), so `combined` or
    // `off` would print `diff --cc` sections or nothing for a merge.
    // `log.showRoot=false` would print nothing for a root commit.
    // `validate_revision` keeps `hash` from reading as an option (no
    // `--end-of-options`, which gits before 2.24 take for a revision).
    let output = git_cmd()
        .args(PATCH_CONFIG)
        .args([
            "-c",
            "log.diffMerges=first-parent",
            "-c",
            "log.showRoot=true",
        ])
        .args([
            "show",
            "-m",
            "--first-parent",
            "--format=",
            "--no-show-signature",
            "--no-textconv",
        ])
        .args(PATCH_FLAGS)
        .arg(&hash)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git show: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_multi_file_diff(&stdout))
}

/// Split a multi-file diff on its `diff --git` lines and parse each file
/// section with the same `parse_diff_hunks` that `git_diff` uses, so the two
/// commands cannot drift in hunk shaping or line classification. Splitting
/// there is safe: every hunk line carries a `+`/`-`/` ` prefix (or is `""`),
/// so none can start with `diff --git `.
pub(crate) fn parse_multi_file_diff(stdout: &str) -> Vec<GitDiff> {
    parse_multi_file_diff_capped(stdout, None)
}

/// [`parse_multi_file_diff`] with a per-file size cap: a file section longer
/// than `cap` bytes keeps its header (path, status, rename) but no hunks, and
/// reports its size in `truncated_from_bytes` — the same contract as
/// `git_diff`'s `DIFF_TRUNCATE_BYTES` cut, so a huge file never crosses IPC.
pub(crate) fn parse_multi_file_diff_capped(stdout: &str, cap: Option<usize>) -> Vec<GitDiff> {
    // Lines keep their `\r`: `parse_diff_hunks` reads it. Header lines have none.
    let mut sections: Vec<Vec<&str>> = Vec::new();
    for line in stdout.split_terminator('\n') {
        if line.starts_with("diff --git ") {
            sections.push(vec![line]);
        } else if let Some(section) = sections.last_mut() {
            section.push(line);
        }
    }

    let mut diffs: Vec<GitDiff> = Vec::new();
    for section in sections {
        // Extended headers — only before the first hunk, where they cannot be
        // confused with a hunk line.
        let mut status: Option<String> = None;
        let mut old_path: Option<String> = None;
        let mut rename_to: Option<String> = None;
        let mut minus: Option<String> = None;
        let mut plus: Option<String> = None;
        let mut binary = false;
        for line in section.iter().skip(1).take_while(|l| !l.starts_with("@@")) {
            if line.starts_with("Binary files ") {
                binary = true;
            } else if line.starts_with("new file mode") {
                status = Some("added".to_string());
            } else if line.starts_with("deleted file mode") {
                status = Some("deleted".to_string());
            } else if let Some(rest) = line.strip_prefix("rename from ") {
                status = Some("renamed".to_string());
                old_path = unquote_header_name(rest);
            } else if let Some(rest) = line.strip_prefix("rename to ") {
                if status.is_none() {
                    status = Some("renamed".to_string());
                }
                rename_to = unquote_header_name(rest);
            } else if let Some(rest) = line.strip_prefix("copy to ") {
                rename_to = unquote_header_name(rest);
            } else if let Some(rest) = line.strip_prefix("--- ") {
                minus = file_line_name(rest, "a/");
            } else if let Some(rest) = line.strip_prefix("+++ ") {
                plus = file_line_name(rest, "b/");
            }
        }
        // The new name, from the least ambiguous source: `rename to`, then
        // `+++ b/…`, `--- a/…` (one is `/dev/null` for an added or deleted
        // file), else the two identical halves of `diff --git a/P b/P`. A
        // name holding ` b/` or one git C-quotes defeats a split on ` b/`.
        let Some(path) = rename_to
            .or(plus)
            .or(minus)
            .or_else(|| symmetric_git_header_name(section[0]))
        else {
            continue;
        };

        // Bytes of the section as git printed it (one `\n` per line).
        let size: usize = section.iter().map(|l| l.len() + 1).sum();
        let (hunks, truncated_from_bytes) = match cap {
            Some(cap) if size > cap => (Vec::new(), Some(size as u64)),
            // Terminated like git's output: a last blank context line
            // printed as `""` would be lost without the final `\n`.
            _ => (parse_diff_hunks(&(section.join("\n") + "\n")).0, None),
        };
        diffs.push(GitDiff {
            path,
            hunks,
            status,
            old_path,
            // P2.4 — `git_show` passes no cap (it is not the polled
            // `git_diff` that `pollStatus` re-fires); `git_combined_diff`
            // caps each file at `DIFF_TRUNCATE_BYTES`.
            truncated_from_bytes,
            // Directory entries only reach the single-file `git_diff`.
            is_directory: None,
            new_files: None,
            nested_repo: None,
            binary: binary.then_some(true),
        });
    }
    diffs
}

/// Reads a C-quoted name (`"a/\303\251 \"x\".txt"`) at the start of `s`:
/// the unquoted name (escapes and octal bytes decoded, UTF-8) and what
/// follows the closing quote. `None` when `s` is not a well-formed quoted name.
fn read_c_quoted(s: &str) -> Option<(String, &str)> {
    let body = s.strip_prefix('"')?;
    let bytes = body.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((String::from_utf8_lossy(&out).into_owned(), &body[i + 1..])),
            b'\\' => {
                let c = *bytes.get(i + 1)?;
                i += 2;
                match c {
                    b'a' => out.push(0x07),
                    b'b' => out.push(0x08),
                    b't' => out.push(b'\t'),
                    b'n' => out.push(b'\n'),
                    b'v' => out.push(0x0b),
                    b'f' => out.push(0x0c),
                    b'r' => out.push(b'\r'),
                    b'"' => out.push(b'"'),
                    b'\\' => out.push(b'\\'),
                    b'0'..=b'3' => {
                        let d1 = *bytes.get(i)?;
                        let d2 = *bytes.get(i + 1)?;
                        if !(b'0'..=b'7').contains(&d1) || !(b'0'..=b'7').contains(&d2) {
                            return None;
                        }
                        out.push((c - b'0') * 64 + (d1 - b'0') * 8 + (d2 - b'0'));
                        i += 2;
                    }
                    _ => return None,
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    None
}

/// A name from `rename from`/`rename to`/`copy to`: C-quoted or verbatim.
fn unquote_header_name(s: &str) -> Option<String> {
    if s.starts_with('"') {
        match read_c_quoted(s)? {
            (name, "") => Some(name),
            _ => None,
        }
    } else {
        Some(s.to_string())
    }
}

/// The name on a `--- a/P` / `+++ b/P` line, without `prefix`. `None` for
/// `/dev/null` or a line this parser cannot read. Git ends the line with a
/// tab when the name holds a space; an unquoted name never holds a tab.
pub(crate) fn file_line_name(s: &str, prefix: &str) -> Option<String> {
    let name = if s.starts_with('"') {
        match read_c_quoted(s)? {
            (name, "" | "\t") => name,
            _ => return None,
        }
    } else {
        let s = s.strip_suffix('\t').unwrap_or(s);
        if s == "/dev/null" {
            return None;
        }
        s.to_string()
    };
    name.strip_prefix(prefix).map(str::to_string)
}

/// The name of `diff --git a/P b/P` when both halves name the same file —
/// any section but a rename or a copy, whose names come from their own
/// headers.
fn symmetric_git_header_name(line: &str) -> Option<String> {
    let rest = line.strip_prefix("diff --git ")?;
    if rest.starts_with('"') {
        let (a, after) = read_c_quoted(rest)?;
        let (b, end) = read_c_quoted(after.strip_prefix(' ')?)?;
        let (a, b) = (a.strip_prefix("a/")?, b.strip_prefix("b/")?);
        return (end.is_empty() && a == b).then(|| a.to_string());
    }
    // `a/P b/P`: 2·len(P) + 5 bytes.
    let len = rest.len().checked_sub(5)?;
    if len % 2 != 0 {
        return None;
    }
    let p = rest.get(2..2 + len / 2)?;
    (rest.starts_with("a/") && rest[2 + len / 2..] == format!(" b/{p}")).then(|| p.to_string())
}

// ─── File log (v1.9) — pickaxe + line-range ──────────────

#[tauri::command]
pub(crate) async fn git_file_log(
    cwd: RepoDir,
    path: String,
    count: Option<u32>,
) -> Result<Vec<FileLogEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let n = count.unwrap_or(50).to_string();
    // `--name-only -z`: each entry also carries the file's name at that
    // commit, which the history compare hands back to `git_file_diff` — the
    // one place a rename is resolved. Literal pathspec: `a[1].txt` is a name.
    let output = git_cmd()
        .args([
            // `diff.relative` would make the names relative to `cwd`. Set
            // as config, not `--no-relative`: that flag needs git 2.28, while
            // an unknown config key is ignored by older git.
            "-c",
            "diff.relative=false",
            "--literal-pathspecs",
            "log",
            "--follow",
            "--name-only",
            "-z",
            "-n",
            &n,
            FILE_LOG_NAMED_FORMAT,
            "--",
            &path,
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("git log failed: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git log failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(parse_file_log_named(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

/// Pickaxe: find commits that added or removed `search` string.
/// mode: "S" (literal string) | "G" (regex)
#[tauri::command]
pub(crate) async fn git_file_log_pickaxe(
    cwd: RepoDir,
    path: String,
    search: String,
    mode: String,
) -> Result<Vec<FileLogEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let flag = if mode == "G" { "-G" } else { "-S" };
    // Same output as `git_file_log`, names included, so a pickaxe result can
    // be compared like any other history entry.
    let output = git_cmd()
        .args([
            "-c",
            "diff.relative=false",
            "--literal-pathspecs",
            "log",
            "--follow",
            "--name-only",
            "-z",
            flag,
            &search,
            FILE_LOG_NAMED_FORMAT,
            "--",
            &path,
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("git log pickaxe failed: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git log pickaxe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(parse_file_log_named(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

/// Line-range history: commits that touched lines [start..end] in path.
/// Uses git log -L <start>,<end>:<path> (no --follow; incompatible with -L).
#[tauri::command]
pub(crate) async fn git_file_log_range(
    cwd: RepoDir,
    path: String,
    start_line: u32,
    end_line: u32,
) -> Result<Vec<FileLogEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let range = format!("{},{}:{}", start_line, end_line, path);
    let fmt = "%H\n%h\n%an\n%aI\n%s\n%b\n---END---";
    let output = git_cmd()
        .args(["log", "-L", &range, &format!("--format={}", fmt)])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("git log -L failed: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git log -L failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(parse_file_log_output(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

// ─── File diff between two commits (time-travel compare) ─────

/// A revision handed to git as a positional argument. Anything starting with
/// `-` would be read as an option, and a control character (a newline above
/// all) would split the `cat-file --batch-check` request below, so both are
/// refused rather than passed on.
fn validate_revision(name: &str, rev: &str) -> Result<(), String> {
    if rev.trim().is_empty() {
        return Err(format!("{} must not be empty", name));
    }
    if rev.starts_with('-') || rev.chars().any(|c| c.is_control()) {
        return Err(format!("invalid {}: {}", name, rev));
    }
    Ok(())
}

/// A `fromPath` / `toPath`: the file's name at a past commit, repo-root
/// relative, as `git_file_log` reported it. git reads it as `<commit>:<path>`,
/// never from today's working tree, so it is checked lexically — a directory
/// that has since become a symlink out of the repo says nothing about what
/// the commit held. Not empty, not absolute, no `..`, no NUL, not the root;
/// `.` segments and repeated slashes are dropped.
fn historical_path(name: &str, p: &str) -> Result<String, String> {
    if p.contains('\0') {
        return Err(format!("{} must not contain NUL", name));
    }
    let bytes = p.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if p.starts_with('/') || p.starts_with('\\') || drive {
        return Err(format!("{} must be relative to the repository root", name));
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => return Err(format!("{} must not contain `..`", name)),
            s => parts.push(s),
        }
    }
    if parts.is_empty() {
        return Err(format!("{} must not be the repository root", name));
    }
    Ok(parts.join("/"))
}

/// One `git cat-file --batch-check` answer: `(oid, type)`, or `None` for a
/// `missing` / `ambiguous` object. A found object's line ends with its size,
/// a missing one's with the word, whatever the echoed name contains.
fn batch_check_line(line: &str) -> Option<(String, String)> {
    if line.ends_with(" missing") || line.ends_with(" ambiguous") {
        return None;
    }
    let mut it = line.split(' ');
    match (it.next(), it.next()) {
        (Some(oid), Some(kind)) => Some((oid.to_string(), kind.to_string())),
        _ => None,
    }
}

/// Resolve both revisions to commits and look up the file at each, in one
/// `cat-file --batch-check` (`<rev>^{commit}` peels a tag; the `:<path>`
/// after it is taken literally from the root). Returns the two commit
/// hashes and the object type at each side (`None`: absent there).
///
/// A name holding a newline cannot travel in the line-based request; such a
/// side is looked up on its own with `cat-file -t`.
fn resolve_sides(
    top: &str,
    revs: [&str; 2],
    names: [&str; 2],
) -> Result<([String; 2], [Option<String>; 2]), String> {
    let mut request = String::new();
    for rev in revs {
        request.push_str(&format!("{}^{{commit}}\n", rev));
    }
    for (i, name) in names.iter().enumerate() {
        if !name.contains('\n') {
            request.push_str(&format!("{}^{{commit}}:{}\n", revs[i], name));
        }
    }
    let mut child = git_cmd()
        .args(["cat-file", "--batch-check"])
        .current_dir(top)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run git cat-file: {}", e))?;
    {
        use std::io::Write;
        let mut stdin = child.stdin.take().ok_or("git cat-file: no stdin")?;
        stdin
            .write_all(request.as_bytes())
            .map_err(|e| format!("git cat-file: {}", e))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("git cat-file failed: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "git cat-file failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();

    let mut commits: [String; 2] = Default::default();
    for (i, rev) in revs.iter().enumerate() {
        match lines.next().and_then(batch_check_line) {
            Some((oid, kind)) if kind == "commit" => commits[i] = oid,
            _ => return Err(format!("unknown revision: {}", rev)),
        }
    }
    let mut types: [Option<String>; 2] = Default::default();
    for (i, name) in names.iter().enumerate() {
        types[i] = if name.contains('\n') {
            let o = git_cmd()
                .args(["cat-file", "-t", &format!("{}:{}", commits[i], name)])
                .current_dir(top)
                .output()
                .map_err(|e| format!("Failed to run git cat-file: {}", e))?;
            o.status
                .success()
                .then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
        } else {
            lines
                .next()
                .and_then(batch_check_line)
                .map(|(_, kind)| kind)
        };
    }
    Ok((commits, types))
}

/// Diff of one file between two commits, for the "Compare" tab of the file
/// history viewer. Mirrors `/api/git-file-diff` in dev-server.mjs, step for
/// step, and returns the same `{ path, hunks }` shape.
///
/// Renames are not resolved here. The viewer's commits come from
/// `git_file_log`, whose `--follow` walk already says what the file was called
/// at each commit; the viewer passes those names back as `from_path` /
/// `to_path` (repo-root-relative, defaulting to `path`). Same name on both
/// sides → `git diff <from> <to> -- <name>`; different names, both present →
/// blob to blob, `git diff <from>:<old> <to>:<new>`, so the hunks are the
/// content change rather than "everything added". A side where the file is
/// absent makes it all additions or all deletions; absent from both is an
/// error. A directory is refused: this is a single-file view. Identical
/// revisions give no hunks; a revision git cannot resolve is an error, not an
/// empty diff that would read as "no differences".
///
/// Three git processes: `rev-parse` for the top level and prefix, one
/// `cat-file --batch-check` for both revisions and both names, the diff.
/// Everything runs at the top level, from the path git prints (never a
/// canonicalised one, which is a verbatim `\\?\` path on Windows), with
/// literal pathspecs, and the user's external diff, colour and textconv
/// settings switched off: the output is parsed, never shown as is.
#[tauri::command]
pub(crate) async fn git_file_diff(
    cwd: RepoDir,
    path: String,
    from_hash: String,
    to_hash: String,
    from_path: Option<String>,
    to_path: Option<String>,
) -> Result<GitDiff, String> {
    validate_revision("fromHash", &from_hash)?;
    validate_revision("toHash", &to_hash)?;
    // `path` names the file today, relative to `cwd`: the same guard as
    // `git_diff` (inside the repo, not its root; a missing file is fine). Only
    // commits are read below, so the index may not have it any more. The
    // response echoes it as given.
    let guarded = cwd.path_in_commits(&path)?;
    let root = Path::new(cwd.as_str())
        .canonicalize()
        .map_err(|e| format!("cwd does not resolve: {}", e))?;
    if guarded == root {
        return Err("path must not be the repository root".to_string());
    }
    let git_path = repo_relative_path(cwd.as_str(), &root, &path, &guarded);
    let from_name = from_path
        .as_deref()
        .map(|p| historical_path("fromPath", p))
        .transpose()?;
    let to_name = to_path
        .as_deref()
        .map(|p| historical_path("toPath", p))
        .transpose()?;
    let _repo = repo_lock::read(cwd.as_str());

    // `path` is relative to `cwd`, the log's names to the top level.
    let out = git_cmd()
        .args(["rev-parse", "--show-toplevel", "--show-prefix"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git rev-parse: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "not a git repository: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.split('\n');
    let top = lines.next().unwrap_or_default().to_string();
    let own_path = format!("{}{}", lines.next().unwrap_or_default(), git_path);
    let from_name = from_name.unwrap_or_else(|| own_path.clone());
    let to_name = to_name.unwrap_or(own_path);

    let ([from, to], [from_type, to_type]) =
        resolve_sides(&top, [&from_hash, &to_hash], [&from_name, &to_name])?;
    if from_type.is_none() && to_type.is_none() {
        return Err(format!("{} not found at either commit", path));
    }
    if from_type.as_deref() == Some("tree") || to_type.as_deref() == Some("tree") {
        return Err(format!("{} is a directory, not a file", path));
    }

    let mut cmd = git_cmd();
    cmd.args(PATCH_CONFIG)
        .args(["--literal-pathspecs", "diff", "--no-textconv"])
        .args(PATCH_FLAGS);
    if from_name != to_name && from_type.is_some() && to_type.is_some() {
        cmd.arg(format!("{}:{}", from, from_name))
            .arg(format!("{}:{}", to, to_name));
    } else {
        // One name, or only one side holds the file: a plain pathspec diff.
        let name = if from_type.is_some() {
            &from_name
        } else {
            &to_name
        };
        cmd.args([from.as_str(), to.as_str(), "--", name.as_str()]);
    }
    let output = cmd
        .current_dir(&top)
        .output()
        .map_err(|e| format!("Failed to run git diff: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    // Two distant commits can differ by a whole-file rewrite: same cap as the
    // working-tree `git_diff`, so a huge diff does not stream over IPC whole.
    let (stdout_slice, truncated_from_bytes) = truncate_diff_output(&output.stdout);
    let stdout = String::from_utf8_lossy(stdout_slice);
    let (hunks, _status) = parse_diff_hunks(&stdout);

    Ok(GitDiff {
        path,
        hunks,
        status: None,
        old_path: None,
        truncated_from_bytes,
        is_directory: None,
        new_files: None,
        nested_repo: None,
        binary: None,
    })
}

/// Run `git blame --porcelain` on a file.
/// algorithm: "histogram" | "patience" | "minimal" | "myers" (default "histogram").
#[tauri::command]
pub(crate) async fn git_blame(
    cwd: RepoDir,
    path: String,
    algorithm: Option<String>,
) -> Result<Vec<BlameLine>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let algo = algorithm.as_deref().unwrap_or("histogram");
    // Limit to 10 000 blame entries to cap memory & runtime on huge files.
    const BLAME_MAX_ENTRIES: usize = 10_000;

    // The libgit2 fast path (`libgit2_blame`, v3.10.0) is CLI-only for blame:
    // `blame_attribution_matches_the_cli_on_a_moved_block` proved a real,
    // git-version-dependent attribution divergence between libgit2's bundled
    // xdiff (Myers) and the CLI's histogram blame on a moved block (it passed
    // locally against git 2.50.1 but failed in CI against git 2.55.0 — see
    // PR #178 CI run). Blame attribution is user-visible, so per the plan's
    // documented fallback (git/libgit2.rs `libgit2_blame` doc comment) this
    // stays CLI-only. `libgit2_blame` and its tests remain as a regression
    // guard against re-enabling this without re-verifying the divergence.

    let diff_algo_flag = format!("--diff-algorithm={}", algo);
    let output = git_cmd()
        .args(["blame", "--porcelain", &diff_algo_flag, "--", &path])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git blame: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git blame failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    Ok(parse_blame_porcelain(&raw, BLAME_MAX_ENTRIES))
}

// ─── Merge Preview (Phase 8.1) ───────────────────────────
//
// Calcule un aperçu "sans effet de bord" de ce qui se passerait
// si on mergait `source_branch` dans HEAD.
//
// Algorithme :
//   1. git merge-base HEAD <branch>  → ancêtre commun
//   2. git diff --name-only <base> HEAD   → fichiers modifiés côté ours
//   3. git diff --name-only <base> <branch> → fichiers modifiés côté theirs
//   4. intersection → fichiers potentiellement en conflit
//   5. Pour chaque fichier : git show <ref>:<file> pour les 3 versions
//   6. git merge-file -p (dans un répertoire temp) → contenu avec marqueurs
//   7. Retourner la liste brute — le résolveur tourne côté frontend (TypeScript)

#[tauri::command]
pub(crate) async fn preview_merge(
    cwd: RepoDir,
    source_branch: String,
) -> Result<Vec<FileMergePreview>, String> {
    check_revision(&source_branch)?;
    let git = git_binary();

    // 1. Merge-base
    let base_out = hidden_cmd(&git)
        .args(["merge-base", "HEAD", &source_branch])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("merge-base failed: {}", e))?;
    if !base_out.status.success() {
        return Err(format!(
            "Cannot find merge-base: {}",
            String::from_utf8_lossy(&base_out.stderr)
        ));
    }
    let base = String::from_utf8_lossy(&base_out.stdout).trim().to_string();

    // 2. Fichiers modifiés dans HEAD depuis base
    let ours_files = git_changed_files(&git, cwd.as_str(), &base, "HEAD")?;
    // 3. Fichiers modifiés dans source_branch depuis base
    let theirs_files = git_changed_files(&git, cwd.as_str(), &base, &source_branch)?;

    // 4. Intersection : modifiés des deux côtés
    let ours_set: std::collections::HashSet<&String> = ours_files.iter().collect();
    let both_modified: Vec<&String> = theirs_files
        .iter()
        .filter(|f| ours_set.contains(f))
        .collect();

    // 5. Fichiers supprimés/ajoutés unilatéralement
    let theirs_set: std::collections::HashSet<&String> = theirs_files.iter().collect();
    let only_ours: Vec<&String> = ours_files
        .iter()
        .filter(|f| !theirs_set.contains(f))
        .collect();
    let only_theirs: Vec<&String> = theirs_files
        .iter()
        .filter(|f| !ours_set.contains(f))
        .collect();

    // Scratch propre à cet appel, supprimé au Drop : deux previews simultanées
    // ne doivent jamais partager un fichier temporaire (cf. `ScratchDir`).
    let scratch = ScratchDir::new("preview-merge")
        .map_err(|e| format!("preview_merge: cannot create scratch dir: {}", e))?;
    let tmp = scratch.path();
    let mut results: Vec<FileMergePreview> = Vec::new();

    // 6. Pour chaque fichier modifié des deux côtés → tenter git merge-file
    for file_path in both_modified {
        let preview = merge_file_preview(
            &git,
            cwd.as_str(),
            &base,
            "HEAD",
            &source_branch,
            file_path,
            tmp,
        );
        results.push(preview);
    }

    // Fichiers seulement modifiés côté ours → pas de conflit
    for file_path in only_ours {
        results.push(FileMergePreview {
            file_path: file_path.clone(),
            conflict_content: String::new(),
            has_conflicts: false,
            is_add_delete: false,
        });
    }

    // Fichiers seulement modifiés côté theirs → pas de conflit (theirs gagne)
    for file_path in only_theirs {
        results.push(FileMergePreview {
            file_path: file_path.clone(),
            conflict_content: String::new(),
            has_conflicts: false,
            is_add_delete: false,
        });
    }

    // Trier : conflits en premier, puis par chemin
    results.sort_by(|a, b| {
        b.has_conflicts
            .cmp(&a.has_conflicts)
            .then(a.file_path.cmp(&b.file_path))
    });

    Ok(results)
}

// ─── Conflict Predictor — rebase & cherry-pick (v2.20.0) ──
//
// Generalize the side-effect-free predictor to simulate a rebase and a
// cherry-pick without mutating the working tree. Both return the same
// `Vec<FileMergePreview>` shape as `preview_merge` so the frontend resolver
// path is reused verbatim; the per-operation risk level is derived frontend-side.
//
// Implementation reuses `merge_file_preview` with the operation's ancestor:
//   - rebase: 3-way preview against merge-base(HEAD, onto)
//   - cherry-pick: 3-way merge with `commit^` as ancestor, HEAD ours, commit theirs
//
// Scaffolding stubs — see design spec
// docs/superpowers/specs/2026-06-16-v2.20.0-scratch-worktree-design.md

/// Resolve a ref to a full commit SHA, returning a clear error if unknown.
/// Used by the rebase / cherry-pick predictors to fail fast on bad refs.
fn rev_parse_verify(git: &str, cwd: &str, rev: &str) -> Result<String, String> {
    // `<rev>^{commit}` forces resolution to a commit object and fails on
    // tags pointing at non-commits, on missing refs, etc.
    let spec = format!("{}^{{commit}}", rev);
    let out = hidden_cmd(git)
        .args(["rev-parse", "--verify", "--quiet", &spec])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("rev-parse failed: {}", e))?;
    if !out.status.success() {
        return Err(format!("Unknown or invalid ref: {}", rev));
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        return Err(format!("Unknown or invalid ref: {}", rev));
    }
    Ok(sha)
}

/// Run the per-file 3-way preview over the intersection of changed files,
/// then append the unilaterally-changed files (no conflict) — mirroring the
/// structure of `preview_merge` so the frontend resolver contract is identical.
///
/// `ancestor` is the merge base / common ancestor, `ours_ref` is the side the
/// work lands on, `theirs_ref` is the side being applied.
fn build_3way_preview(
    git: &str,
    cwd: &str,
    ancestor: &str,
    ours_ref: &str,
    theirs_ref: &str,
) -> Result<Vec<FileMergePreview>, String> {
    let ours_files = git_changed_files(git, cwd, ancestor, ours_ref)?;
    let theirs_files = git_changed_files(git, cwd, ancestor, theirs_ref)?;

    let ours_set: std::collections::HashSet<&String> = ours_files.iter().collect();
    let theirs_set: std::collections::HashSet<&String> = theirs_files.iter().collect();

    let both_modified: Vec<&String> = theirs_files
        .iter()
        .filter(|f| ours_set.contains(f))
        .collect();
    let only_ours: Vec<&String> = ours_files
        .iter()
        .filter(|f| !theirs_set.contains(f))
        .collect();
    let only_theirs: Vec<&String> = theirs_files
        .iter()
        .filter(|f| !ours_set.contains(f))
        .collect();

    // Scratch propre à cet appel, supprimé au Drop (cf. `ScratchDir`).
    let scratch = ScratchDir::new("preview-3way")
        .map_err(|e| format!("preview: cannot create scratch dir: {}", e))?;
    let tmp = scratch.path();
    let mut results: Vec<FileMergePreview> = Vec::new();

    for file_path in both_modified {
        results.push(merge_file_preview(
            git, cwd, ancestor, ours_ref, theirs_ref, file_path, tmp,
        ));
    }
    for file_path in only_ours {
        results.push(FileMergePreview {
            file_path: file_path.clone(),
            conflict_content: String::new(),
            has_conflicts: false,
            is_add_delete: false,
        });
    }
    for file_path in only_theirs {
        results.push(FileMergePreview {
            file_path: file_path.clone(),
            conflict_content: String::new(),
            has_conflicts: false,
            is_add_delete: false,
        });
    }

    results.sort_by(|a, b| {
        b.has_conflicts
            .cmp(&a.has_conflicts)
            .then(a.file_path.cmp(&b.file_path))
    });

    Ok(results)
}

/// Simulate rebasing HEAD onto `onto` without modifying the working tree.
///
/// Orientation: `git rebase` replays HEAD's commits on top of `onto`. During a
/// real rebase, the index being built starts from `onto`, and each replayed
/// commit from HEAD is applied on top — so on a conflict git labels the `onto`
/// side as "ours" (HEAD of the rebased-onto state) and the replayed commit as
/// "theirs". We mirror that here per commit:
///   - ancestor = parent of the commit being replayed
///   - ours  = onto  (the target base the work lands on)
///   - theirs = commit (the individual commit being replayed)
///
/// Each commit in the stack `merge_base..HEAD` is replayed individually
/// (oldest-first via `rev-list --reverse`). If the same file appears in
/// multiple commits, the entry with the most conflicts is kept so that
/// intermediate conflicts are not silently dropped.
#[tauri::command]
pub(crate) async fn preview_rebase(
    cwd: RepoDir,
    onto: String,
) -> Result<Vec<FileMergePreview>, String> {
    check_revision(&onto)?;
    let git = git_binary();

    // Fail fast on an unknown / invalid `onto` ref.
    let onto_sha = rev_parse_verify(&git, cwd.as_str(), &onto)?;
    let head_sha = rev_parse_verify(&git, cwd.as_str(), "HEAD")?;

    // Common ancestor of the current branch and the rebase target.
    let base_out = hidden_cmd(&git)
        .args(["merge-base", &head_sha, &onto_sha])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("merge-base failed: {}", e))?;
    if !base_out.status.success() {
        return Err(format!(
            "Cannot find merge-base between HEAD and {}: {}",
            onto,
            String::from_utf8_lossy(&base_out.stderr).trim()
        ));
    }
    let merge_base = String::from_utf8_lossy(&base_out.stdout).trim().to_string();
    if merge_base.is_empty() {
        return Err(format!("No common ancestor between HEAD and {}", onto));
    }

    replay_preview(&git, cwd.as_str(), &onto_sha, &merge_base, &head_sha)
}

/// The replay core shared by `preview_rebase` and `preview_restack`: replay
/// each commit of `upstream_sha..tip_sha` (oldest first) onto `onto_sha`,
/// ancestor = the commit's parent, ours = onto, theirs = the commit. Entries
/// are deduplicated per file (the one with the most conflict signal wins) and
/// sorted conflicts first, then by path.
pub(crate) fn replay_preview(
    git: &str,
    cwd: &str,
    onto_sha: &str,
    upstream_sha: &str,
    tip_sha: &str,
) -> Result<Vec<FileMergePreview>, String> {
    // Get commits oldest-first: upstream..tip
    let rev_range = format!("{}..{}", upstream_sha, tip_sha);
    let commits_out = hidden_cmd(git)
        .args(["rev-list", "--reverse", &rev_range])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("rev-list failed: {}", e))?;
    if !commits_out.status.success() {
        return Err(format!(
            "rev-list failed: {}",
            String::from_utf8_lossy(&commits_out.stderr).trim()
        ));
    }
    let commits_str = String::from_utf8_lossy(&commits_out.stdout);
    let commits: Vec<&str> = commits_str
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();

    // Replay each commit individually. ours = onto, theirs = commit.
    // Accumulate all per-commit previews, then deduplicate by file path,
    // keeping the entry with the most conflicts for each file.
    let mut all_previews: Vec<FileMergePreview> = Vec::new();
    for commit in &commits {
        let parent_spec = format!("{}^", commit);
        let parent = match rev_parse_verify(git, cwd, &parent_spec) {
            Ok(p) => p,
            Err(_) => continue, // root commit — skip (no parent to diff against)
        };
        let mut per_commit = build_3way_preview(git, cwd, &parent, onto_sha, commit)?;
        all_previews.append(&mut per_commit);
    }

    // Deduplicate: for each file path keep the entry with the most conflicts.
    // Conflicting entries (has_conflicts=true) beat clean ones.
    let mut by_file: std::collections::HashMap<String, FileMergePreview> =
        std::collections::HashMap::new();
    for preview in all_previews {
        let key = preview.file_path.clone();
        let keep = match by_file.get(&key) {
            None => true,
            Some(existing) => {
                // Prefer the entry with more conflict signal:
                // is_add_delete > has_conflicts (with markers) > clean.
                let new_score = if preview.is_add_delete {
                    2u8
                } else if preview.has_conflicts {
                    1
                } else {
                    0
                };
                let old_score = if existing.is_add_delete {
                    2u8
                } else if existing.has_conflicts {
                    1
                } else {
                    0
                };
                new_score > old_score
            }
        };
        if keep {
            by_file.insert(key, preview);
        }
    }

    let mut results: Vec<FileMergePreview> = by_file.into_values().collect();
    results.sort_by(|a, b| {
        b.has_conflicts
            .cmp(&a.has_conflicts)
            .then(a.file_path.cmp(&b.file_path))
    });

    Ok(results)
}

/// Preview a restack: replay only `upstream..branch` onto `onto` — the layer's
/// own commits, never the merged parent's (which a plain `preview_rebase`
/// from the merge-base would replay and report as phantom conflicts).
#[tauri::command]
pub(crate) async fn preview_restack(
    cwd: RepoDir,
    onto: String,
    upstream: String,
    branch: String,
) -> Result<Vec<FileMergePreview>, String> {
    for r in [&onto, &upstream, &branch] {
        if r.starts_with('-') {
            return Err(format!("invalid ref: {r}"));
        }
    }
    let git = git_binary();
    let onto_sha = rev_parse_verify(&git, cwd.as_str(), &onto)?;
    let upstream_sha = rev_parse_verify(&git, cwd.as_str(), &upstream)?;
    let tip_sha = rev_parse_verify(&git, cwd.as_str(), &branch)?;
    replay_preview(&git, cwd.as_str(), &onto_sha, &upstream_sha, &tip_sha)
}

/// Simulate cherry-picking `commit` onto HEAD without modifying the working tree.
///
/// Orientation matches `git cherry-pick`: it applies the diff `commit^..commit`
/// onto HEAD. The 3-way is therefore:
///   - ancestor = commit^ (the cherry-picked commit's parent)
///   - ours  = HEAD   (where it is being applied)
///   - theirs = commit (the change being picked)
#[tauri::command]
pub(crate) async fn preview_cherry_pick(
    cwd: RepoDir,
    commit: String,
) -> Result<Vec<FileMergePreview>, String> {
    check_revision(&commit)?;
    let git = git_binary();

    // Resolve the commit and ensure HEAD exists (clear error on a fresh repo).
    let commit_sha = rev_parse_verify(&git, cwd.as_str(), &commit)?;
    rev_parse_verify(&git, cwd.as_str(), "HEAD")?;

    // Parent of the cherry-picked commit. A root commit has no parent — we
    // cannot compute a 3-way ancestor, so report a clear error.
    let parent_spec = format!("{}^", commit_sha);
    let parent = rev_parse_verify(&git, cwd.as_str(), &parent_spec).map_err(|_| {
        format!(
            "Cannot preview cherry-pick of root commit {} (no parent to diff against)",
            commit
        )
    })?;

    // ancestor = commit^, ours = HEAD, theirs = commit.
    build_3way_preview(&git, cwd.as_str(), &parent, "HEAD", &commit_sha)
}

/// Tente de merger les trois versions d'un fichier avec git merge-file.
/// Retourne le contenu résultant (avec ou sans marqueurs de conflit).
/// A uniquely named scratch directory, removed when it goes out of scope.
///
/// The preview drivers write the three sides of a simulated merge to disk for
/// `git merge-file`. Those scratch files used to be named after the file path
/// alone (`src_app_ts_ours.tmp`) directly in the shared temp dir, so two
/// previews running at once on the same path in *different* repositories wrote
/// and read the very same three files. That did not merely race: it returned a
/// three-way merge assembled from two unrelated repositories.
pub(crate) struct ScratchDir(std::path::PathBuf);

impl ScratchDir {
    pub(crate) fn new(tag: &str) -> std::io::Result<Self> {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "gitwand-{}-{}-{}-{}",
            tag,
            std::process::id(),
            n,
            nanos
        ));
        std::fs::create_dir_all(&dir)?;
        Ok(ScratchDir(dir))
    }

    pub(crate) fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn merge_file_preview(
    git: &str,
    cwd: &str,
    base_ref: &str,
    ours_ref: &str,
    theirs_ref: &str,
    file_path: &str,
    tmp: &std::path::Path,
) -> FileMergePreview {
    /// Lire le contenu d'un fichier à une révision donnée. Retourne None si absent.
    fn git_show_file(git: &str, cwd: &str, rev: &str, path: &str) -> Option<Vec<u8>> {
        let spec = format!("{}:{}", rev, path);
        let out = hidden_cmd(git)
            .args(["show", &spec])
            .current_dir(cwd)
            .output()
            .ok()?;
        if out.status.success() {
            Some(out.stdout)
        } else {
            None
        }
    }

    let base_bytes = git_show_file(git, cwd, base_ref, file_path);
    let ours_bytes = git_show_file(git, cwd, ours_ref, file_path);
    let theirs_bytes = git_show_file(git, cwd, theirs_ref, file_path);

    // Si un côté n'a pas le fichier → add/delete conflict
    match (&ours_bytes, &theirs_bytes) {
        (None, _) | (_, None) => {
            return FileMergePreview {
                file_path: file_path.to_string(),
                conflict_content: String::new(),
                has_conflicts: true,
                is_add_delete: true,
            };
        }
        _ => {}
    }

    // Écrire les trois versions dans des fichiers temporaires.
    //
    // Le nom vient d'un compteur, pas du chemin : `a/b.ts` et `a.b.ts`
    // se réduisaient tous deux à `a_b_ts`. Le compteur garde aussi ce driver
    // correct si la boucle appelante devient un jour parallèle (rayon).
    static FILE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = FILE_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let tmp_base = tmp.join(format!("{}.base", seq));
    let tmp_ours = tmp.join(format!("{}.ours", seq));
    let tmp_theirs = tmp.join(format!("{}.theirs", seq));

    let write_or_empty = |path: &std::path::Path, bytes: &Option<Vec<u8>>| {
        let content = bytes.as_deref().unwrap_or(b"");
        std::fs::write(path, content)
    };

    if write_or_empty(&tmp_base, &base_bytes).is_err()
        || write_or_empty(&tmp_ours, &ours_bytes).is_err()
        || write_or_empty(&tmp_theirs, &theirs_bytes).is_err()
    {
        return FileMergePreview {
            file_path: file_path.to_string(),
            conflict_content: String::new(),
            has_conflicts: true,
            is_add_delete: false,
        };
    }

    // git merge-file -p <ours> <base> <theirs>  (note: ordre ours/base/theirs)
    //
    // `-L` est obligatoire : sans lui git étiquette chaque côté avec le nom du
    // fichier qu'on lui passe, donc le chemin absolu du scratch se retrouve
    // dans les marqueurs que l'utilisateur lit et recopie. Mêmes libellés que
    // la route `/api/reconstruct-conflict` du dev-server, pour la parité.
    let merge_out = git_cmd()
        .args([
            "merge-file",
            "-p",
            "--diff3",
            "-L",
            "ours",
            "-L",
            "base",
            "-L",
            "theirs",
            tmp_ours.to_str().unwrap_or(""),
            tmp_base.to_str().unwrap_or(""),
            tmp_theirs.to_str().unwrap_or(""),
        ])
        .output();

    // Nettoyer
    let _ = std::fs::remove_file(&tmp_base);
    let _ = std::fs::remove_file(&tmp_ours);
    let _ = std::fs::remove_file(&tmp_theirs);

    match merge_out {
        Ok(out) => {
            let content = String::from_utf8_lossy(&out.stdout).to_string();
            // git merge-file retourne exit code 1 si conflit, 0 si merge propre
            let has_conflicts = !out.status.success() || content.contains("<<<<<<<");
            FileMergePreview {
                file_path: file_path.to_string(),
                conflict_content: content,
                has_conflicts,
                is_add_delete: false,
            }
        }
        Err(_) => FileMergePreview {
            file_path: file_path.to_string(),
            conflict_content: String::new(),
            has_conflicts: true,
            is_add_delete: false,
        },
    }
}

// ─── v2.12 Branch Management & Identity ──────────────────────────────────────

/// Return the names of local branches fully merged into the repo's default branch.
/// Excludes the current branch and the default branch itself.
/// Equivalent to `git branch --merged <default_branch> --format="%(refname:short)"`.
#[tauri::command]
pub(crate) async fn git_branch_merged(
    cwd: RepoDir,
    default_branch: Option<String>,
) -> Result<Vec<String>, String> {
    use crate::git::cmd::{git_cmd, resolve_default_branch};

    let _repo = repo_lock::read(cwd.as_str());
    // Resolve default branch (configured setting / main / master / trunk / …
    // via the remote's HEAD / current branch — see #136).
    let default_branch = resolve_default_branch(cwd.as_str(), default_branch.as_deref());

    // Current branch name (to exclude)
    let cur_out = git_cmd()
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| e.to_string())?;
    let current_branch = String::from_utf8_lossy(&cur_out.stdout).trim().to_string();

    let output = git_cmd()
        .args([
            "branch",
            "--merged",
            &default_branch,
            "--format=%(refname:short)",
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("git branch --merged failed: {}", e))?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).to_string());
    }

    let merged: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|name| !name.is_empty() && name != &default_branch && name != &current_branch)
        .collect();

    Ok(merged)
}

/// Return the effective git user.name and user.email for the given repo.
#[tauri::command]
pub(crate) async fn git_config_identity(cwd: RepoDir) -> Result<(String, String), String> {
    use crate::git::cmd::git_cmd;

    let name_out = git_cmd()
        .args(["config", "user.name"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| e.to_string())?;
    let email_out = git_cmd()
        .args(["config", "user.email"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| e.to_string())?;

    let name = String::from_utf8_lossy(&name_out.stdout).trim().to_string();
    let email = String::from_utf8_lossy(&email_out.stdout)
        .trim()
        .to_string();

    if name.is_empty() || email.is_empty() {
        return Err("git user.name or user.email is not configured".to_string());
    }
    Ok((name, email))
}

/// Upper bound on a commit template read by `read_commit_template`. Real
/// templates are a few lines; anything bigger is not one.
const MAX_COMMIT_TEMPLATE_BYTES: u64 = 64 * 1024;

/// A commit template as `git commit` would load it.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitTemplateFile {
    /// The file's text, as read.
    pub content: String,
    /// What starts a comment line for `git commit`: `core.commentChar` /
    /// `core.commentString` (`#` when unset). `None` for `auto`, where git
    /// picks a character no line of the message starts with: no line of the
    /// template is a comment, nor a scissors line.
    pub comment_prefix: Option<String>,
    /// `commit.cleanup` as `git commit` applies it to an edited template:
    /// `strip` (also for `default` or unset: comment lines dropped),
    /// `whitespace` or `verbatim` (kept), `scissors` (kept, and the message
    /// cut at the scissors line).
    pub cleanup: String,
    /// `commit.verbose` (true, or a number above 0): `git commit` then cuts
    /// the edited message at the scissors line whatever the cleanup mode.
    pub verbose: bool,
}

/// Read the commit.template configured for the repo. `None` when unset.
///
/// The template usually lives outside the repository (`~/.gitmessage`), which
/// `read_file` refuses — it only reads inside a git working tree. Resolving the
/// path here, from git config, means the webview never names an arbitrary file
/// to read: only the one git itself points at.
///
/// Several git processes in a row (the repository's base, the template's
/// path, its comment and cleanup config): run off the async runtime's workers.
#[tauri::command]
pub(crate) async fn read_commit_template(
    cwd: RepoDir,
) -> Result<Option<CommitTemplateFile>, String> {
    tauri::async_runtime::spawn_blocking(move || read_commit_template_inner(cwd.as_str()))
        .await
        .map_err(|e| e.to_string())?
}

fn read_commit_template_inner(cwd: &str) -> Result<Option<CommitTemplateFile>, String> {
    let Some((path, config_dir)) = commit_template_path_inner(cwd)? else {
        return Ok(None);
    };
    use std::io::Read;

    let fail = |e: std::io::Error| format!("Failed to read commit template {}: {}", path, e);
    let not_small = || format!("Commit template is not a small regular file: {}", path);
    // Opened once, then checked and read through that handle: a file swapped
    // or grown after the check is not read past the cap. Non-blocking on Unix,
    // so a FIFO put in its place does not hang the open.
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(&path).map_err(fail)?;
    let meta = file.metadata().map_err(fail)?;
    if !meta.is_file() || meta.len() > MAX_COMMIT_TEMPLATE_BYTES {
        return Err(not_small());
    }
    let mut bytes = Vec::new();
    file.take(MAX_COMMIT_TEMPLATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(fail)?;
    if bytes.len() as u64 > MAX_COMMIT_TEMPLATE_BYTES {
        return Err(not_small());
    }
    // As `read_to_string`: a file that is not valid UTF-8 is refused.
    let content = String::from_utf8(bytes).map_err(|_| {
        fail(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "stream did not contain valid UTF-8",
        ))
    })?;
    let (comment_prefix, verbose, cleanup) = template_cleanup_inner(&config_dir, &content)?;
    Ok(Some(CommitTemplateFile {
        content,
        comment_prefix,
        cleanup,
        verbose,
    }))
}

/// Every entry of the git config keys matching `pattern` (an extended regex
/// on the lowercase key), read in `dir`, in git's order (the last one wins):
/// its key, and its value's bytes as git holds them, which need not be UTF-8
/// (`None` for a key written with no value). `git commit` checks each of them
/// as it reads its config, not only the last one.
fn config_entries(dir: &str, pattern: &str) -> Result<Vec<ConfigItem>, String> {
    use crate::git::cmd::git_cmd;

    // `-z`: each entry is `key\nvalue\0`, or `key\0` for a key with no value.
    let output = git_cmd()
        .args(["config", "-z", "--get-regexp", pattern])
        .current_dir(dir)
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        if output.status.code() == Some(1) {
            return Ok(Vec::new());
        }
        return Err(git_config_failure(&output));
    }
    Ok(output
        .stdout
        .split(|b| *b == 0)
        .filter(|e| !e.is_empty())
        .map(|entry| match entry.iter().position(|b| *b == b'\n') {
            Some(nl) => (
                String::from_utf8_lossy(&entry[..nl]).into_owned(),
                Some(entry[nl + 1..].to_vec()),
            ),
            None => (String::from_utf8_lossy(entry).into_owned(), None),
        })
        .collect())
}

/// `commit.verbose` as `git commit` reads it (a bool or a number, the last one
/// set; above 0 is verbose), normalized by `git config --bool-or-int`
/// (the spelling older gits know too; `--type=` is git 2.18+), whose error is
/// git's for a value it cannot read.
fn commit_verbose_inner(dir: &str) -> Result<bool, String> {
    use crate::git::cmd::git_cmd;

    let output = git_cmd()
        .args(["config", "--bool-or-int", "--get", "commit.verbose"])
        .current_dir(dir)
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        if output.status.code() == Some(1) {
            return Ok(false);
        }
        return Err(git_config_failure(&output));
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(match value.as_str() {
        "true" => true,
        "false" => false,
        n => n.parse::<i64>().is_ok_and(|n| n > 0),
    })
}

/// The error of a `git config` that failed otherwise than "unset" (exit 1):
/// git's stderr, never an empty message (the Settings import shows it). The
/// dev-server's `devGitConfigFailure` words it the same.
fn git_config_failure(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    match output.status.code() {
        Some(code) => format!("git config exited with {code}"),
        None => "git config was killed by a signal".to_string(),
    }
}

/// A git config entry as [`config_entries`] answers it: key, value bytes.
type ConfigItem = (String, Option<Vec<u8>>);

/// One entry, or none when the keys are unset.
type ConfigEntry = Option<ConfigItem>;

/// The comment prefix `git commit` reads from the last comment key set
/// (`entry`), for a git that knows `core.commentString` (`modern`, 2.45+:
/// the two keys are aliases taking a string) or not (`core.commentChar`
/// only, one byte long). `#` when unset, `None` for `auto` (any case); git's
/// error for a value it refuses. Read on the value's bytes, as git does; a
/// prefix that is not UTF-8 starts no line of a template (read as UTF-8), so
/// it is answered as none. Pure, so the old-git rules are unit-tested even
/// where the machine's git is recent.
fn comment_prefix_from(entry: ConfigEntry, modern: bool) -> Result<Option<String>, String> {
    match entry {
        None => Ok(Some("#".to_string())),
        Some((key, None)) => Err(format!("missing value for '{key}'")),
        Some((_, Some(value))) if value.eq_ignore_ascii_case(b"auto") => Ok(None),
        Some((key, Some(value))) => {
            if !modern && value.len() != 1 {
                return Err("core.commentChar should only be one character".to_string());
            }
            if value.is_empty() {
                return Err(format!("{key} must have at least one character"));
            }
            if value.contains(&b'\n') {
                return Err(format!("{key} cannot contain newline"));
            }
            Ok(String::from_utf8(value).ok())
        }
    }
}

/// The comment keys a git reads: both from 2.45, `core.commentChar` only
/// before.
fn comment_keys_pattern(modern: bool) -> &'static str {
    if modern {
        r"^core\.comment(char|string)$"
    } else {
        r"^core\.commentchar$"
    }
}

/// The version of the git GitWand runs, asked once per git binary name (it
/// can be changed in Settings). Its answer is kept, even one that does not
/// parse (`None`); a git that could not be run is asked again. A git
/// upgraded in place under the same name is seen after a restart.
fn cached_git_version() -> Option<(u32, u32)> {
    use std::sync::{Mutex, OnceLock};
    /// The git binary's name and the version it answered.
    type Seen = Option<(String, Option<(u32, u32)>)>;
    static SEEN: OnceLock<Mutex<Seen>> = OnceLock::new();

    let binary = crate::git::cmd::git_binary();
    let seen = SEEN.get_or_init(|| Mutex::new(None));
    if let Some((bin, version)) = seen.lock().unwrap().as_ref() {
        if *bin == binary {
            return *version;
        }
    }
    let output = crate::git::cmd::git_cmd().arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let version = crate::stack::guard::parse_git_version(&String::from_utf8_lossy(&output.stdout));
    *seen.lock().unwrap() = Some((binary, version));
    version
}

/// The comment prefix, `commit.verbose` and the cleanup mode `git commit`
/// applies to an edited template in this repository, read where the
/// template's path was (see [`CommitTemplateFile`]).
///
/// From git 2.45, `core.commentChar` and `core.commentString` are aliases
/// taking a string, the last one set wins; an older git (`git_version`
/// below 2.45) reads `core.commentChar` only (see [`comment_prefix_from`]).
/// A `git --version` that does not parse is taken as a current git: the
/// formats GitWand meets (`2.39.3 (Apple Git-146)`, `2.45.1.windows.1`)
/// parse, so one that does not is a newer or custom build, not an old one.
///
/// Each key's entries are checked in git's order, the last one wins; across
/// keys the order is fixed (comment keys, `commit.verbose`, `commit.cleanup`),
/// so with two bad keys the error named may be another than git's first one.
fn template_cleanup_inner(
    dir: &str,
    content: &str,
) -> Result<(Option<String>, bool, String), String> {
    let modern = cached_git_version().is_none_or(|v| v >= (2, 45));
    // The comment prefix first: git reads it with the rest of its config,
    // before the cleanup mode is checked.
    let mut prefix = comment_prefix_from(None, modern)?;
    let mut auto = false;
    for entry in config_entries(dir, comment_keys_pattern(modern))? {
        auto = entry
            .1
            .as_deref()
            .is_some_and(|v| v.eq_ignore_ascii_case(b"auto"));
        prefix = comment_prefix_from(Some(entry), modern)?;
    }
    // Read with the rest of git's config too, before the cleanup mode.
    let verbose = commit_verbose_inner(dir)?;
    // A key with no value is refused wherever it is; only the last value's
    // mode is checked, as `git commit` reads it once the config is read.
    let entries = config_entries(dir, r"^commit\.cleanup$")?;
    if let Some((key, _)) = entries.iter().find(|(_, value)| value.is_none()) {
        return Err(format!("missing value for '{key}'"));
    }
    let cleanup = match entries.into_iter().last() {
        None => "strip".to_string(),
        Some((key, None)) => return Err(format!("missing value for '{key}'")),
        Some((_, Some(mode))) => match String::from_utf8_lossy(&mode).as_ref() {
            // A template is loaded for the editor, where `default` strips.
            "default" | "strip" => "strip".to_string(),
            mode @ ("whitespace" | "verbatim" | "scissors") => mode.to_string(),
            mode => return Err(format!("Invalid cleanup mode {mode}")),
        },
    };
    // `auto` picks its character once the config is read, from the template.
    if auto && !auto_comment_char_free(content) {
        return Err(
            "unable to select a comment character that is not used\nin the current commit message"
                .to_string(),
        );
    }
    Ok((prefix, verbose, cleanup))
}

/// Whether `core.commentChar=auto` finds a character for `message`, as git's
/// `adjust_comment_line_char` does: `#` when the message holds none, else the
/// first of `#;@!$%^&|:` that starts no line (git stops on none left).
fn auto_comment_char_free(message: &str) -> bool {
    const CANDIDATES: &[u8] = b"#;@!$%^&|:";
    let bytes = message.as_bytes();
    if !bytes.contains(&b'#') {
        return true;
    }
    let mut used = [false; CANDIDATES.len()];
    let mut mark = |b: u8| {
        if let Some(i) = CANDIDATES.iter().position(|c| *c == b) {
            used[i] = true;
        }
    };
    if let Some(&first) = bytes.first() {
        mark(first);
    }
    for pair in bytes.windows(2) {
        if pair[0] == b'\n' || pair[0] == b'\r' {
            mark(pair[1]);
        }
    }
    used.iter().any(|u| !u)
}

#[cfg(test)]
fn opened(folder: impl AsRef<Path>) -> RepoDir {
    RepoDir::opened_for_test(folder.as_ref())
}

#[cfg(test)]
mod comment_prefix_tests {
    use super::*;

    fn entry(key: &str, value: Option<&str>) -> ConfigEntry {
        Some((key.to_string(), value.map(|v| v.as_bytes().to_vec())))
    }

    #[test]
    fn auto_finds_a_character_unless_every_candidate_starts_a_line() {
        assert!(auto_comment_char_free("Subject\n; no hash at all\n"));
        assert!(auto_comment_char_free("# hint\nSubject\n"));
        let all = "Subject\n# a\n; b\n@ c\n! d\n$ e\n% f\n^ g\n& h\n| i\n: j\n";
        assert!(!auto_comment_char_free(all));
        // After a CR too, as git reads it.
        assert!(!auto_comment_char_free(&all.replace('\n', "\r\n")));
        // A candidate inside a line does not count.
        assert!(auto_comment_char_free(&all.replace("\n: j", "\nj :")));
    }

    #[test]
    fn a_prefix_that_is_not_utf8_starts_no_line_on_both_rules() {
        // One Latin-1 byte (`§`): git accepts it, no UTF-8 line starts with it.
        for modern in [true, false] {
            let raw = Some(("core.commentchar".to_string(), Some(vec![0xa7])));
            assert_eq!(comment_prefix_from(raw, modern), Ok(None));
        }
    }

    #[test]
    fn both_rules_read_unset_auto_and_one_character_alike() {
        for modern in [true, false] {
            assert_eq!(comment_prefix_from(None, modern), Ok(Some("#".into())));
            assert_eq!(
                comment_prefix_from(entry("core.commentchar", Some("AUTO")), modern),
                Ok(None)
            );
            assert_eq!(
                comment_prefix_from(entry("core.commentchar", Some(";")), modern),
                Ok(Some(";".into()))
            );
            assert_eq!(
                comment_prefix_from(entry("core.commentchar", None), modern),
                Err("missing value for 'core.commentchar'".into())
            );
        }
    }

    #[test]
    fn a_current_git_takes_a_string_and_refuses_empty_or_newline() {
        assert_eq!(
            comment_prefix_from(entry("core.commentstring", Some("//")), true),
            Ok(Some("//".into()))
        );
        assert_eq!(
            comment_prefix_from(entry("core.commentchar", Some("")), true),
            Err("core.commentchar must have at least one character".into())
        );
        assert_eq!(
            comment_prefix_from(entry("core.commentstring", Some("a\nb")), true),
            Err("core.commentstring cannot contain newline".into())
        );
    }

    #[test]
    fn an_older_git_takes_one_byte_and_reads_comment_char_only() {
        let one = Err("core.commentChar should only be one character".to_string());
        assert_eq!(
            comment_prefix_from(entry("core.commentchar", Some("//")), false),
            one
        );
        assert_eq!(
            comment_prefix_from(entry("core.commentchar", Some("")), false),
            one
        );
        // One character, two bytes: git before 2.45 counts bytes.
        assert_eq!(
            comment_prefix_from(entry("core.commentchar", Some("é")), false),
            one
        );
        assert_eq!(comment_keys_pattern(false), r"^core\.commentchar$");
        assert_eq!(comment_keys_pattern(true), r"^core\.comment(char|string)$");
    }
}

/// `s` without the one line ending git prints after a value (`\n` or
/// `\r\n`): a path's own spaces, even trailing ones, are kept.
fn without_line_end(s: &str) -> &str {
    match s.strip_suffix('\n') {
        Some(s) => s.strip_suffix('\r').unwrap_or(s),
        None => s,
    }
}

/// The commit template's path as git itself resolves it.
///
/// `git config --path` expands `~/` and `~user/` the way `git commit` does
/// (`~user` is that user's home, not `$HOME` + `user`). A relative path is
/// relative to the top of the working tree, where `git commit` runs from, not
/// to the app's working directory. Exit status 1 means the key is unset; any
/// other failure (a `~user` that does not exist) is an error, as it is for
/// `git commit`. Returned with the directory git config was read from, where
/// the rest of the template's config is read too.
fn commit_template_path_inner(cwd: &str) -> Result<Option<(String, String)>, String> {
    use crate::git::cmd::{git_cmd, safe_repo_dir};

    // The webview names the repository; it must be an existing absolute path.
    // (The template itself may live outside it: that is the point, see
    // `read_commit_template`.)
    let canon = safe_repo_dir(cwd).map_err(|e| format!("invalid cwd: {e}"))?;
    // Without Windows' `\\?\` prefix, which git does not take (and which the
    // bare-repository fallback below would otherwise return).
    let cwd_display = crate::worktree::hooks::display_path(&canon);
    let cwd = cwd_display.as_str();

    // The directory a relative template is relative to: the top of the
    // working tree, or a bare repository's own directory
    // (`--absolute-git-dir`, not the cwd, which may be a subfolder of it).
    // Any other failure (dubious ownership, a cwd inside `.git`) is git's
    // error, used only if the template turns out to be relative.
    let base = repo_base_dir(cwd);

    // `git config --path` runs from that base: an `:(optional)` relative
    // value is checked there (where `git commit` resolves it), not in a
    // subfolder the webview happened to name.
    let config_dir = base.as_deref().unwrap_or(cwd).to_string();
    let output = git_cmd()
        .args(["config", "--path", "commit.template"])
        .current_dir(&config_dir)
        .output()
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        if output.status.code() == Some(1) {
            // Unset, or an `:(optional)` file that does not exist: nothing to import.
            return Ok(None);
        }
        return Err(git_config_failure(&output));
    }

    // Only the line ending git prints: spaces of a quoted value are the path's.
    let raw = without_line_end(&String::from_utf8_lossy(&output.stdout)).to_string();
    if raw.is_empty() {
        return Ok(None);
    }

    let path = std::path::Path::new(&raw);
    if path.is_absolute() {
        return Ok(Some((raw, config_dir)));
    }
    let base = base?;
    Ok(Some((
        std::path::Path::new(&base)
            .join(path)
            .to_string_lossy()
            .into_owned(),
        config_dir,
    )))
}

/// The top of the working tree, or a bare repository's own directory; git's
/// error otherwise.
fn repo_base_dir(cwd: &str) -> Result<String, String> {
    use crate::git::cmd::git_cmd;

    let toplevel = git_cmd()
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(cwd)
        .output()
        .map_err(|e| e.to_string())?;
    let shown = without_line_end(&String::from_utf8_lossy(&toplevel.stdout)).to_string();
    if toplevel.status.success() && !shown.is_empty() {
        return Ok(shown);
    }
    let bare = git_cmd()
        .args(["rev-parse", "--is-bare-repository"])
        .current_dir(cwd)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "true");
    let git_dir = git_cmd()
        .args(["rev-parse", "--absolute-git-dir"])
        .current_dir(cwd)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| without_line_end(&String::from_utf8_lossy(&o.stdout)).to_string())
        .filter(|d| !d.is_empty());
    match (bare, git_dir) {
        (true, Some(dir)) => Ok(dir),
        _ => {
            let stderr = String::from_utf8_lossy(&toplevel.stderr).trim().to_string();
            Err(if stderr.is_empty() {
                "git rev-parse --show-toplevel failed".to_string()
            } else {
                stderr
            })
        }
    }
}

// ─── Tests — Conflict Predictor (rebase / cherry-pick) ───────────────
//
// Per AGENTS.md these run against REAL temporary git repositories (no git
// layer mocking). They exercise the sync helpers (`rev_parse_verify`,
// `build_3way_preview`) that the async Tauri commands delegate to, on repos
// with a *known* rebase conflict and a *known* cherry-pick conflict, and they
// assert the working tree is left untouched.
#[cfg(test)]
mod predictor_tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// A throwaway git repo under the system temp dir, removed on drop.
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
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("gitwand-predictor-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git(&["init", "-q", "-b", "main"]);
            // Deterministic identity so commits succeed in CI.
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

        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }

        fn read(&self, rel: &str) -> String {
            std::fs::read_to_string(self.path.join(rel)).unwrap()
        }

        fn commit_all(&self, msg: &str) {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
        }

        fn head_sha(&self) -> String {
            let out = self.git(&["rev-parse", "HEAD"]);
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
    }

    /// Snapshot the working-tree state via `git status --porcelain` so tests can
    /// assert the predictor never mutated anything.
    fn porcelain(repo: &TempRepo) -> String {
        let out = repo.git(&["status", "--porcelain"]);
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    fn conflicting(previews: &[FileMergePreview]) -> Vec<String> {
        let mut v: Vec<String> = previews
            .iter()
            .filter(|p| p.has_conflicts)
            .map(|p| p.file_path.clone())
            .collect();
        v.sort();
        v
    }

    fn ref_sha(repo: &TempRepo, r: &str) -> String {
        let out = repo.git(&["rev-parse", r]);
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn merge_base(repo: &TempRepo, a: &str, b: &str) -> String {
        let out = repo.git(&["merge-base", a, b]);
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    // ── rebase ────────────────────────────────────────────────

    #[test]
    fn preview_rebase_predicts_known_conflict() {
        let repo = TempRepo::new();
        repo.write("shared.txt", "line1\nline2\nline3\n");
        repo.commit_all("base");

        // feature branch (HEAD) edits line2 one way.
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "line1\nFEATURE\nline3\n");
        repo.commit_all("feature edit");

        // main edits line2 a conflicting way.
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "line1\nMAIN\nline3\n");
        repo.commit_all("main edit");

        // Rebase feature (HEAD) onto main.
        repo.git(&["checkout", "-q", "feature"]);
        let head_before = repo.head_sha();
        let status_before = porcelain(&repo);

        let git = git_binary();
        let cwd = repo.cwd();
        rev_parse_verify(&git, cwd, "main").unwrap();
        let base = merge_base(&repo, "HEAD", "main");
        // Orientation: ours = onto (main), theirs = HEAD (feature).
        let previews = build_3way_preview(&git, cwd, &base, "main", "HEAD").unwrap();

        assert_eq!(
            conflicting(&previews),
            vec!["shared.txt".to_string()],
            "expected shared.txt to be predicted as conflicting"
        );

        // Working tree + HEAD must be untouched.
        assert_eq!(repo.head_sha(), head_before, "HEAD moved during preview");
        assert_eq!(
            porcelain(&repo),
            status_before,
            "working tree mutated during preview"
        );
        assert_eq!(repo.read("shared.txt"), "line1\nFEATURE\nline3\n");
    }

    #[test]
    fn preview_rebase_no_conflict_on_disjoint_changes() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.write("b.txt", "b\n");
        repo.commit_all("base");

        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("a.txt", "a-feature\n");
        repo.commit_all("feature edits a");

        repo.git(&["checkout", "-q", "main"]);
        repo.write("b.txt", "b-main\n");
        repo.commit_all("main edits b");

        repo.git(&["checkout", "-q", "feature"]);
        let git = git_binary();
        let cwd = repo.cwd();
        let base = merge_base(&repo, "HEAD", "main");
        let previews = build_3way_preview(&git, cwd, &base, "main", "HEAD").unwrap();

        assert!(
            conflicting(&previews).is_empty(),
            "disjoint changes must not be predicted as conflicting: {:?}",
            conflicting(&previews)
        );
    }

    #[test]
    fn preview_rebase_unknown_ref_errors() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.commit_all("base");

        let git = git_binary();
        let err = rev_parse_verify(&git, repo.cwd(), "does-not-exist");
        assert!(err.is_err(), "unknown ref should produce an Err");
    }

    /// Two commits on the feature branch each modify `shared.txt` in ways that
    /// conflict with `main`. The per-commit replay must surface the conflict even
    /// though both commits touch the same file. A squash of the two commits would
    /// produce the same net diff, so this test validates that the per-commit loop
    /// fires `build_3way_preview` twice and the deduplication keeps the
    /// conflicting entry.
    #[test]
    fn preview_rebase_two_commit_stack_reports_conflict() {
        let repo = TempRepo::new();
        repo.write("shared.txt", "line1\nline2\nline3\n");
        repo.commit_all("base");

        // Build a 2-commit feature branch, each touching shared.txt differently.
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "line1\nFEATURE-A\nline3\n");
        repo.commit_all("feature commit 1");
        repo.write("shared.txt", "line1\nFEATURE-B\nline3\n");
        repo.commit_all("feature commit 2");

        // main conflicts on the same line.
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "line1\nMAIN\nline3\n");
        repo.commit_all("main edit");

        // HEAD is now on feature (2 commits ahead of merge-base).
        repo.git(&["checkout", "-q", "feature"]);
        let head_before = repo.head_sha();
        let status_before = porcelain(&repo);

        let git = git_binary();
        let cwd = repo.cwd();
        // Simulate: gitwand preview_rebase --onto main
        let head_sha = rev_parse_verify(&git, cwd, "HEAD").unwrap();
        let onto_sha = rev_parse_verify(&git, cwd, "main").unwrap();
        let base_out = Command::new(git_binary())
            .args(["merge-base", &head_sha, &onto_sha])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        assert!(base_out.status.success(), "merge-base failed");
        let merge_base = String::from_utf8_lossy(&base_out.stdout).trim().to_string();

        // Collect commits oldest-first and replay.
        let rev_range = format!("{}..{}", merge_base, head_sha);
        let commits_out = Command::new(git_binary())
            .args(["rev-list", "--reverse", &rev_range])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        let commits_str = String::from_utf8_lossy(&commits_out.stdout);
        let commits: Vec<&str> = commits_str
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        assert_eq!(
            commits.len(),
            2,
            "should have exactly 2 commits in the stack"
        );

        let mut all_previews: Vec<FileMergePreview> = Vec::new();
        for commit in &commits {
            let parent_spec = format!("{}^", commit);
            let parent = rev_parse_verify(&git, cwd, &parent_spec).unwrap();
            let mut pp = build_3way_preview(&git, cwd, &parent, &onto_sha, commit).unwrap();
            all_previews.append(&mut pp);
        }
        // At least one entry for shared.txt must have has_conflicts = true.
        let conflict_files: Vec<String> = all_previews
            .iter()
            .filter(|p| p.has_conflicts)
            .map(|p| p.file_path.clone())
            .collect();
        assert!(
            conflict_files.iter().any(|f| f == "shared.txt"),
            "2-commit stack: shared.txt must be predicted conflicting; got: {:?}",
            conflict_files
        );

        // Repo must be completely untouched.
        assert_eq!(repo.head_sha(), head_before, "HEAD moved during preview");
        assert_eq!(porcelain(&repo), status_before, "working tree mutated");
    }

    // ── cherry-pick ───────────────────────────────────────────

    #[test]
    fn preview_cherry_pick_predicts_known_conflict() {
        let repo = TempRepo::new();
        repo.write("shared.txt", "x\ncommon\nz\n");
        repo.commit_all("base");

        // topic branch: a commit that rewrites `common`.
        repo.git(&["checkout", "-q", "-b", "topic"]);
        repo.write("shared.txt", "x\nTOPIC\nz\n");
        repo.commit_all("topic edit");
        let topic_commit = repo.head_sha();

        // main diverges, editing the same line differently.
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "x\nMAIN\nz\n");
        repo.commit_all("main edit");

        let head_before = repo.head_sha();
        let status_before = porcelain(&repo);

        let git = git_binary();
        let cwd = repo.cwd();
        // ancestor = topic^, ours = HEAD (main), theirs = topic commit.
        let parent = ref_sha(&repo, &format!("{}^", topic_commit));
        let previews = build_3way_preview(&git, cwd, &parent, "HEAD", &topic_commit).unwrap();

        assert_eq!(
            conflicting(&previews),
            vec!["shared.txt".to_string()],
            "expected shared.txt to be predicted as conflicting on cherry-pick"
        );

        assert_eq!(repo.head_sha(), head_before, "HEAD moved during preview");
        assert_eq!(
            porcelain(&repo),
            status_before,
            "working tree mutated during preview"
        );
        assert_eq!(repo.read("shared.txt"), "x\nMAIN\nz\n");
    }

    #[test]
    fn preview_cherry_pick_clean_when_no_overlap() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.commit_all("base");

        repo.git(&["checkout", "-q", "-b", "topic"]);
        repo.write("newfile.txt", "brand new\n");
        repo.commit_all("topic adds a new file");
        let topic_commit = repo.head_sha();

        repo.git(&["checkout", "-q", "main"]);
        repo.write("a.txt", "a-changed\n");
        repo.commit_all("main edits a");

        let git = git_binary();
        let cwd = repo.cwd();
        let parent = ref_sha(&repo, &format!("{}^", topic_commit));
        let previews = build_3way_preview(&git, cwd, &parent, "HEAD", &topic_commit).unwrap();

        assert!(
            conflicting(&previews).is_empty(),
            "non-overlapping cherry-pick must be clean: {:?}",
            conflicting(&previews)
        );
    }

    /// The conflict markers a user reads must be labelled `ours` / `base` /
    /// `theirs`, never the absolute path of a scratch file. `git merge-file`
    /// labels each side with the filename it was handed unless `-L` says
    /// otherwise, so without explicit labels the markers leak
    /// `/var/folders/.../src_foo_ts_ours.tmp` into content the user copies.
    #[test]
    fn preview_markers_are_labelled_and_leak_no_temp_path() {
        let repo = TempRepo::new();
        repo.write("src/app.ts", "shared\n");
        repo.commit_all("base");
        let base = repo.head_sha();

        repo.git(&["checkout", "-q", "-b", "topic"]);
        repo.write("src/app.ts", "from topic\n");
        repo.commit_all("topic edits");
        let topic = repo.head_sha();

        repo.git(&["checkout", "-q", "main"]);
        repo.write("src/app.ts", "from main\n");
        repo.commit_all("main edits");

        let git = git_binary();
        let previews = build_3way_preview(&git, repo.cwd(), &base, "HEAD", &topic).unwrap();
        let p = previews
            .iter()
            .find(|p| p.file_path == "src/app.ts")
            .expect("conflicting file must be reported");
        assert!(p.has_conflicts, "the file really does conflict");

        assert!(
            p.conflict_content.contains("<<<<<<< ours"),
            "ours side must be labelled: {:?}",
            p.conflict_content
        );
        assert!(
            p.conflict_content.contains("||||||| base"),
            "base side must be labelled: {:?}",
            p.conflict_content
        );
        assert!(
            p.conflict_content.contains(">>>>>>> theirs"),
            "theirs side must be labelled: {:?}",
            p.conflict_content
        );

        let tmp_root = std::env::temp_dir();
        let tmp_root = tmp_root.to_str().unwrap();
        assert!(
            !p.conflict_content.contains(tmp_root),
            "no scratch path may leak into the markers (temp root {:?}): {:?}",
            tmp_root,
            p.conflict_content
        );
        assert!(
            !p.conflict_content.contains(".tmp"),
            "no scratch filename may leak into the markers: {:?}",
            p.conflict_content
        );
    }

    /// Two previews running at once must not read each other's scratch files.
    /// The scratch names used to be derived from the file path alone, in the
    /// shared temp dir, so two concurrent previews of the same path in
    /// different repos raced on the very same three files.
    #[test]
    fn concurrent_previews_of_the_same_path_do_not_race() {
        /// Build a repo whose `src/app.ts` conflicts, with side content that
        /// identifies which repo it came from.
        fn make(tag: &str) -> (TempRepo, String, String) {
            let repo = TempRepo::new();
            repo.write("src/app.ts", format!("shared-{}\n", tag).as_str());
            repo.commit_all("base");
            let base = repo.head_sha();
            repo.git(&["checkout", "-q", "-b", "topic"]);
            repo.write("src/app.ts", format!("topic-{}\n", tag).as_str());
            repo.commit_all("topic edits");
            let topic = repo.head_sha();
            repo.git(&["checkout", "-q", "main"]);
            repo.write("src/app.ts", format!("main-{}\n", tag).as_str());
            repo.commit_all("main edits");
            (repo, base, topic)
        }

        let (repo_a, base_a, topic_a) = make("aaa");
        let (repo_b, base_b, topic_b) = make("bbb");

        let cwd_a = repo_a.path.clone();
        let cwd_b = repo_b.path.clone();

        // Hammer both previews from two threads so the scratch writes interleave.
        let ha = std::thread::spawn(move || {
            let git = git_binary();
            let cwd = cwd_a.to_str().unwrap().to_string();
            (0..12)
                .map(|_| {
                    let pv = build_3way_preview(&git, &cwd, &base_a, "HEAD", &topic_a).unwrap();
                    pv.into_iter()
                        .find(|p| p.file_path == "src/app.ts")
                        .unwrap()
                        .conflict_content
                })
                .collect::<Vec<_>>()
        });
        let hb = std::thread::spawn(move || {
            let git = git_binary();
            let cwd = cwd_b.to_str().unwrap().to_string();
            (0..12)
                .map(|_| {
                    let pv = build_3way_preview(&git, &cwd, &base_b, "HEAD", &topic_b).unwrap();
                    pv.into_iter()
                        .find(|p| p.file_path == "src/app.ts")
                        .unwrap()
                        .conflict_content
                })
                .collect::<Vec<_>>()
        });

        for content in ha.join().unwrap() {
            assert!(
                content.contains("aaa") && !content.contains("bbb"),
                "repo A preview picked up repo B's scratch content: {:?}",
                content
            );
        }
        for content in hb.join().unwrap() {
            assert!(
                content.contains("bbb") && !content.contains("aaa"),
                "repo B preview picked up repo A's scratch content: {:?}",
                content
            );
        }
    }

    /// Paths that mangle to the same scratch prefix (`a/b.ts` and `a.b.ts`
    /// both became `a_b_ts`) must still be previewed independently.
    #[test]
    fn paths_that_mangle_alike_do_not_collide() {
        let repo = TempRepo::new();
        repo.git(&["config", "core.precomposeunicode", "true"]);
        std::fs::create_dir_all(repo.path.join("a")).unwrap();
        repo.write("a/b.ts", "slashed base\n");
        repo.write("a.b.ts", "dotted base\n");
        repo.commit_all("base");
        let base = repo.head_sha();

        repo.git(&["checkout", "-q", "-b", "topic"]);
        repo.write("a/b.ts", "slashed topic\n");
        repo.write("a.b.ts", "dotted topic\n");
        repo.commit_all("topic edits");
        let topic = repo.head_sha();

        repo.git(&["checkout", "-q", "main"]);
        repo.write("a/b.ts", "slashed main\n");
        repo.write("a.b.ts", "dotted main\n");
        repo.commit_all("main edits");

        let git = git_binary();
        let previews = build_3way_preview(&git, repo.cwd(), &base, "HEAD", &topic).unwrap();

        let slashed = previews.iter().find(|p| p.file_path == "a/b.ts").unwrap();
        let dotted = previews.iter().find(|p| p.file_path == "a.b.ts").unwrap();

        assert!(
            slashed.conflict_content.contains("slashed")
                && !slashed.conflict_content.contains("dotted"),
            "a/b.ts must not be built from a.b.ts's scratch: {:?}",
            slashed.conflict_content
        );
        assert!(
            dotted.conflict_content.contains("dotted")
                && !dotted.conflict_content.contains("slashed"),
            "a.b.ts must not be built from a/b.ts's scratch: {:?}",
            dotted.conflict_content
        );
    }

    #[test]
    fn rev_parse_verify_root_commit_has_no_parent() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.commit_all("root");
        let root = repo.head_sha();

        let git = git_binary();
        let parent_spec = format!("{}^", root);
        // The very first commit has no parent — predictor must surface an error.
        assert!(
            rev_parse_verify(&git, repo.cwd(), &parent_spec).is_err(),
            "root commit parent must not resolve"
        );
    }

    /// The two-commit fixture of `preview_rebase_two_commit_stack_reports_conflict`,
    /// with one extra file per side so the Vec has a conflicting entry, a
    /// deduplicated one and clean ones on both sides. HEAD is on `feature`.
    fn two_commit_stack_fixture() -> TempRepo {
        let repo = TempRepo::new();
        repo.write("shared.txt", "line1\nline2\nline3\n");
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "line1\nFEATURE-A\nline3\n");
        repo.write("feature.txt", "f\n");
        repo.commit_all("feature commit 1");
        repo.write("shared.txt", "line1\nFEATURE-B\nline3\n");
        repo.commit_all("feature commit 2");
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "line1\nMAIN\nline3\n");
        repo.write("main.txt", "m\n");
        repo.commit_all("main edit");
        repo.git(&["checkout", "-q", "feature"]);
        repo
    }

    /// `preview_rebase`'s output on this fixture, recorded before its replay
    /// loop was extracted into `replay_preview` (Task 4 of the stacked-branches
    /// plan). The extraction must not change a byte of it.
    const PREVIEW_REBASE_BEFORE_EXTRACTION: &str = r#"[{"file_path":"shared.txt","conflict_content":"line1\n<<<<<<< ours\nMAIN\n||||||| base\nline2\n=======\nFEATURE-A\n>>>>>>> theirs\nline3\n","has_conflicts":true,"is_add_delete":false},{"file_path":"feature.txt","conflict_content":"","has_conflicts":false,"is_add_delete":false},{"file_path":"main.txt","conflict_content":"","has_conflicts":false,"is_add_delete":false}]"#;

    #[test]
    fn preview_rebase_output_is_unchanged_by_the_extraction() {
        let repo = two_commit_stack_fixture();
        let before: serde_json::Value =
            serde_json::from_str(PREVIEW_REBASE_BEFORE_EXTRACTION).unwrap();
        let after =
            tauri::async_runtime::block_on(preview_rebase(opened(repo.cwd()), "main".into()))
                .unwrap();
        assert_eq!(serde_json::to_value(&after).unwrap(), before);
        // The shared core, called the way `preview_rebase` calls it.
        let git = git_binary();
        let onto = ref_sha(&repo, "main");
        let head = repo.head_sha();
        let base = merge_base(&repo, "HEAD", "main");
        let direct = replay_preview(&git, repo.cwd(), &onto, &base, &head).unwrap();
        assert_eq!(serde_json::to_value(&direct).unwrap(), before);
    }

    // ── restack ───────────────────────────────────────────────

    use crate::worktree::test_support::TempRepo as StackRepo;

    /// main <- step-1 (two commits on a.txt) <- step-2 (b.txt) <- step-3
    /// (c.txt); step-1 squash-merged on origin/main, local main left behind.
    /// Returns the old step-1 tip.
    fn squashed_stack() -> (StackRepo, String) {
        let r = StackRepo::new();
        r.add_bare_origin();
        r.git(&["checkout", "-q", "-b", "step-1"]);
        r.commit("a.txt", "1\n", "s1");
        let old_tip = r.commit("a.txt", "1\n2\n", "s1 second");
        r.git(&["checkout", "-q", "-b", "step-2"]);
        r.commit("b.txt", "2\n", "s2");
        r.git(&["checkout", "-q", "-b", "step-3"]);
        r.commit("c.txt", "3\n", "s3");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--squash", "step-1"]);
        r.git(&["commit", "-q", "-m", "step 1 (squash)"]);
        r.git(&["push", "-q", "origin", "main"]);
        r.git(&["reset", "-q", "--hard", "HEAD~1"]);
        r.git(&["checkout", "-q", "step-3"]);
        (r, old_tip)
    }

    fn restack(
        r: &StackRepo,
        onto: &str,
        upstream: &str,
        branch: &str,
    ) -> Result<Vec<FileMergePreview>, String> {
        tauri::async_runtime::block_on(preview_restack(
            opened(&r.path),
            onto.into(),
            upstream.into(),
            branch.into(),
        ))
    }

    #[test]
    fn preview_restack_replays_only_the_layers_commits() {
        let (r, old_tip) = squashed_stack();
        // A plain rebase would replay step-1's first commit onto the squash
        // and conflict on a.txt.
        let plain =
            tauri::async_runtime::block_on(preview_rebase(opened(&r.path), "origin/main".into()))
                .unwrap();
        assert!(plain
            .iter()
            .any(|p| p.file_path == "a.txt" && (p.has_conflicts || p.is_add_delete)));
        let v = restack(&r, "origin/main", &old_tip, "step-3").unwrap();
        let mut files: Vec<&str> = v.iter().map(|p| p.file_path.as_str()).collect();
        files.sort();
        assert!(!files.contains(&"a.txt"), "{files:?}");
        assert!(
            files.contains(&"b.txt") && files.contains(&"c.txt"),
            "{files:?}"
        );
        assert!(v.iter().all(|p| !p.has_conflicts && !p.is_add_delete));
    }

    #[test]
    fn preview_restack_refuses_option_like_and_unknown_refs() {
        let (r, old_tip) = squashed_stack();
        assert_eq!(
            restack(&r, "--exec=x", &old_tip, "step-3").err().unwrap(),
            "invalid ref: --exec=x"
        );
        assert_eq!(
            restack(&r, "origin/main", "-x", "step-3").err().unwrap(),
            "invalid ref: -x"
        );
        assert_eq!(
            restack(&r, "origin/main", &old_tip, "-b").err().unwrap(),
            "invalid ref: -b"
        );
        assert_eq!(
            restack(&r, "origin/main", &old_tip, "nope").err().unwrap(),
            "Unknown or invalid ref: nope"
        );
    }
}

// ─── Tests: Steps 3, 4, 5 (git_log pathspec, git_rev_count, scoped git_status) ─

#[cfg(test)]
mod pathspec_tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER2: AtomicU64 = AtomicU64::new(0);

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
            let n = COUNTER2.fetch_add(1, Ordering::SeqCst);
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir =
                std::env::temp_dir().join(format!("gitwand-pathspec-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.com"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            repo
        }

        fn cwd(&self) -> String {
            self.path.to_str().unwrap().to_string()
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

        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }

        fn commit_all(&self, msg: &str) {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
        }
    }

    // ── Step 3: git_log pathspec ──────────────────────────────

    #[test]
    fn git_log_pathspec_filters_correctly() {
        let repo = TempRepo::new();

        // Commit touching packages/a
        repo.write("packages/a/file.txt", "hello");
        repo.commit_all("add packages/a");

        // Commit touching packages/b
        repo.write("packages/b/file.txt", "world");
        repo.commit_all("add packages/b");

        // Commit touching both
        repo.write("packages/a/other.txt", "more");
        repo.write("packages/b/other.txt", "more");
        repo.commit_all("touch both");

        let all_entries = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ))
        .expect("git_log(all) failed");

        let scoped_a = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            None,
            None,
            None,
            None,
            None,
            Some("packages/a".to_string()),
            None,
        ))
        .expect("git_log(pathspec=a) failed");

        let scoped_b = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            None,
            None,
            None,
            None,
            None,
            Some("packages/b".to_string()),
            None,
        ))
        .expect("git_log(pathspec=b) failed");

        // All: 3 commits
        assert_eq!(all_entries.len(), 3, "expected 3 unscoped commits");
        // packages/a: commits 1 (add a) + 3 (touch both) = 2
        assert_eq!(
            scoped_a.len(),
            2,
            "expected 2 commits for packages/a, got {:?}",
            scoped_a.iter().map(|e| &e.message).collect::<Vec<_>>()
        );
        // packages/b: commits 2 (add b) + 3 (touch both) = 2
        assert_eq!(
            scoped_b.len(),
            2,
            "expected 2 commits for packages/b, got {:?}",
            scoped_b.iter().map(|e| &e.message).collect::<Vec<_>>()
        );
    }

    #[test]
    fn git_log_no_pathspec_returns_all() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root commit");

        let entries = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ))
        .expect("git_log failed");

        assert_eq!(entries.len(), 1);
    }

    // ── Step 4: git_rev_count ──────────────────────────────────

    #[test]
    fn git_rev_count_matches_git_log_len() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");
        repo.write("a.txt", "2");
        repo.commit_all("c2");
        repo.write("a.txt", "3");
        repo.commit_all("c3");

        let count =
            tauri::async_runtime::block_on(git_rev_count(opened(&repo.path), None, None, None))
                .expect("git_rev_count failed");

        let log = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            Some(1000),
            None,
            None,
            None,
            None,
            None,
            None,
        ))
        .expect("git_log failed");

        assert_eq!(
            count,
            log.len(),
            "rev_count ({}) should match log len ({})",
            count,
            log.len()
        );
    }

    #[test]
    fn git_rev_count_scoped_matches_scoped_log() {
        let repo = TempRepo::new();
        // 2 commits only in packages/a
        repo.write("packages/a/f.txt", "v1");
        repo.commit_all("a1");
        repo.write("packages/a/f.txt", "v2");
        repo.commit_all("a2");
        // 1 commit only in packages/b
        repo.write("packages/b/f.txt", "b1");
        repo.commit_all("b1");

        let count_a = tauri::async_runtime::block_on(git_rev_count(
            opened(&repo.path),
            None,
            None,
            Some("packages/a".to_string()),
        ))
        .expect("git_rev_count(a) failed");

        let log_a = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            Some(1000),
            None,
            None,
            None,
            None,
            Some("packages/a".to_string()),
            None,
        ))
        .expect("git_log(a) failed");

        assert_eq!(
            count_a,
            log_a.len(),
            "scoped rev_count ({}) should match scoped log len ({})",
            count_a,
            log_a.len()
        );
        assert_eq!(count_a, 2, "packages/a has 2 commits");
    }

    #[test]
    fn git_rev_count_empty_repo_returns_zero() {
        let repo = TempRepo::new();
        // fresh repo — HEAD doesn't exist yet
        let count =
            tauri::async_runtime::block_on(git_rev_count(opened(&repo.path), None, None, None))
                .expect("git_rev_count on empty repo failed");
        assert_eq!(count, 0);
    }

    // ── Push to an address ────────────────────────────────────

    /// The status reads it through libgit2: git's own answer, case by case.
    #[test]
    fn an_address_to_push_to_is_read_as_git_reads_it() {
        let repo = TempRepo::new();
        repo.write("f", "1");
        repo.commit_all("one");
        repo.git(&["checkout", "-q", "-B", "team/patch"]);
        repo.git(&["remote", "add", "origin", "https://example.invalid/a.git"]);
        repo.git(&["remote", "add", "team/eu", "https://example.invalid/eu.git"]);
        // A name only another variable gives: `git remote` lists it.
        repo.git(&["config", "remote.team/us.prune", "true"]);
        repo.git(&[
            "config",
            "remote.team/a.b.url",
            "https://example.invalid/b.git",
        ]);
        let both = |context: &str| {
            let opened = git2::Repository::open(&repo.path).unwrap();
            let fast = libgit2_pushes_to_address(&opened, "team/patch");
            let git = pushes_to_address_via_cli(&repo.cwd(), "team/patch");
            assert_eq!(fast, git, "{context}");
            fast
        };
        assert!(!both("linked to nothing"));
        let keys = [
            "branch.team/patch.remote",
            "remote.pushDefault",
            "branch.team/patch.pushRemote",
        ];
        let values = [
            ("https://example.invalid/f.git", true),
            ("git@example.invalid:f.git", true),
            ("../fork", true),
            ("..", true),
            ("/fork", true),
            ("team/a", true),
            ("C:fork", true),
            (".", false),
            ("", false),
            ("origin", false),
            ("mine", false),
            ("team/eu", false),
            ("team/us", false),
            ("team/a.b", false),
        ];
        for key in keys {
            for (value, address) in values {
                repo.git(&["config", key, value]);
                assert_eq!(both(&format!("{key}={value}")), address, "{key}={value}");
            }
            repo.git(&["config", "--unset", key]);
        }
        // Which of the three wins, and the last value of one.
        let address = "https://example.invalid/f.git";
        for (i, key) in keys.iter().enumerate() {
            repo.git(&["config", key, if i % 2 == 0 { address } else { "" }]);
            assert_eq!(both(key), i % 2 == 0, "{key} wins");
        }
        repo.git(&["config", "--add", keys[2], "origin"]);
        assert!(!both("the last value"));
        // What git makes of a plain name that no remote has.
        repo.git(&["config", "--unset-all", keys[2]]);
        repo.git(&["config", keys[2], "mine"]);
        assert!(!both("no remote"));
        std::fs::create_dir(repo.path.join("mine")).unwrap();
        assert!(!both("an ordinary folder"));
        for (key, value) in [
            ("url.https://example.invalid/.insteadOf", "mi"),
            ("url.https://example.invalid/.pushInsteadOf", "mine"),
        ] {
            repo.git(&["config", key, value]);
            assert!(both(key));
            repo.git(&["config", key, "other"]);
            assert!(!both(key));
        }
        repo.git(&["init", "-q", "mine"]);
        assert!(both("a repository of that name"));
        std::fs::remove_dir_all(repo.path.join("mine")).unwrap();
        repo.git(&["init", "-q", "--bare", "mine.git"]);
        assert!(both("a bare one"));
        std::fs::remove_dir_all(repo.path.join("mine.git")).unwrap();
        // A worktree's own configuration and an included file.
        repo.git(&["config", "--unset-all", keys[2]]);
        repo.git(&["config", "extensions.worktreeConfig", "true"]);
        repo.git(&["config", "--worktree", "remote.pushDefault", address]);
        assert!(both("config.worktree"));
        repo.git(&["config", "--worktree", "--unset", "remote.pushDefault"]);
        repo.write("more", &format!("[remote]\n\tpushDefault = {address}\n"));
        repo.git(&["config", "include.path", "../more"]);
        assert!(both("include.path"));
        repo.git(&["checkout", "-q", "--detach"]);
        assert!(!git_status_libgit2(&repo.cwd()).unwrap().push_to_address);
    }

    // ── Step 5: scoped git_status ─────────────────────────────

    #[test]
    fn git_status_scoped_reports_only_subtree_changes() {
        let repo = TempRepo::new();
        // Initial commit so HEAD exists
        repo.write("root.txt", "root");
        repo.commit_all("root");

        // Dirty files in packages/a and packages/b (unstaged)
        repo.write("packages/a/dirty.txt", "dirty a");
        repo.write("packages/b/dirty.txt", "dirty b");

        // Scoped to packages/a: should see only packages/a/dirty.txt
        let status_a = git_status_cli(repo.cwd(), Some("packages/a".to_string()))
            .expect("git_status_cli(a) failed");

        let untracked_a: Vec<&str> = status_a.untracked.iter().map(|s| s.as_str()).collect();
        assert!(
            untracked_a.iter().any(|p| p.contains("packages/a")),
            "expected packages/a in untracked: {:?}",
            untracked_a
        );
        assert!(
            !untracked_a.iter().any(|p| p.contains("packages/b")),
            "packages/b should NOT appear in packages/a scope: {:?}",
            untracked_a
        );
    }

    #[test]
    fn git_status_no_pathspec_reports_all() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");
        repo.write("packages/a/dirty.txt", "dirty a");
        repo.write("packages/b/dirty.txt", "dirty b");

        let status = git_status_cli(repo.cwd(), None).expect("git_status_cli(None) failed");

        let all_paths: Vec<&str> = status.untracked.iter().map(|s| s.as_str()).collect();
        // Both subtrees should appear
        let has_a = all_paths
            .iter()
            .any(|p| p.contains("packages/a") || p.contains("packages/"));
        assert!(
            has_a,
            "unscoped status should show all changes: {:?}",
            all_paths
        );
    }

    // ── Upstream deleted on the remote ─────────────────────────
    //
    // `branch.<b>.remote/merge` still set, `refs/remotes/<remote>/<b>` gone
    // (the remote branch was deleted, then fetched with prune). Porcelain v2
    // prints `# branch.upstream` but no `# branch.ab`; libgit2's `upstream()`
    // fails. Both paths must say "no upstream, no remote branch", or the CLI
    // path reads 0/0 as "up to date with the remote".

    #[test]
    fn git_status_treats_a_gone_upstream_as_none() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");
        repo.git(&["remote", "add", "origin", "https://example.invalid/r.git"]);
        repo.git(&["config", "branch.main.remote", "origin"]);
        repo.git(&["config", "branch.main.merge", "refs/heads/main"]);

        for (name, s) in [
            (
                "CLI",
                git_status_cli(repo.cwd(), None).expect("git_status_cli failed"),
            ),
            (
                "libgit2",
                git_status_libgit2(&repo.cwd()).expect("git_status_libgit2 failed"),
            ),
        ] {
            assert_eq!(s.remote, None, "{name}: a gone upstream is no upstream");
            assert!(!s.remote_branch_exists, "{name}: no remote branch");
            assert_eq!((s.ahead, s.behind), (0, 0), "{name}: no counts");
        }
    }

    // A local upstream (`branch.<b>.remote = .`) resolves: porcelain prints
    // `# branch.ab`, so the CLI path keeps it, as libgit2 does.
    #[test]
    fn git_status_keeps_a_local_upstream() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");
        repo.git(&["branch", "base"]);
        repo.git(&["config", "branch.main.remote", "."]);
        repo.git(&["config", "branch.main.merge", "refs/heads/base"]);
        repo.write("more.txt", "more");
        repo.commit_all("more");

        let cli = git_status_cli(repo.cwd(), None).expect("git_status_cli failed");
        let lg2 = git_status_libgit2(&repo.cwd()).expect("git_status_libgit2 failed");
        assert_eq!(
            cli.remote.as_deref(),
            Some("base"),
            "CLI keeps a local upstream"
        );
        assert_eq!((cli.ahead, cli.behind), (1, 0));
        assert_eq!(lg2.remote, cli.remote, "libgit2 agrees");
        assert_eq!((lg2.ahead, lg2.behind), (1, 0));
    }

    // ── Untracked directories (issue #181) ────────────────────
    //
    // git's default `--untracked-files=normal` collapses a brand-new
    // directory into a single `newfolder/` entry. The sidebar tree builder
    // renders such a trailing-slash path as one opaque leaf row, so neither
    // the folder nor the files inside it were visible until the user staged
    // them. Both status implementations must therefore recurse into
    // untracked directories.

    #[test]
    fn git_status_lists_files_inside_untracked_directory() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");

        // Brand-new, never-staged directory, with a nested subdirectory.
        repo.write("newfolder/a.txt", "a");
        repo.write("newfolder/sub/b.txt", "b");

        let expected = vec![
            "newfolder/a.txt".to_string(),
            "newfolder/sub/b.txt".to_string(),
        ];

        let cli = git_status_cli(repo.cwd(), None).expect("git_status_cli failed");
        let mut cli_untracked = cli.untracked.clone();
        cli_untracked.sort();
        assert_eq!(
            cli_untracked, expected,
            "CLI: untracked dir should be listed file-by-file, got {:?}",
            cli.untracked
        );

        let lg2 = git_status_libgit2(&repo.cwd()).expect("git_status_libgit2 failed");
        let mut lg2_untracked = lg2.untracked.clone();
        lg2_untracked.sort();
        assert_eq!(
            lg2_untracked, expected,
            "libgit2: untracked dir should be listed file-by-file, got {:?}",
            lg2.untracked
        );
    }

    // ── git_diff on a directory path (issue #183) ─────────────
    //
    // The sidebar can hand `git_diff` a path ending in "/" (an untracked
    // directory entry from `git status`). Only the Node dev-server handled
    // that: it listed the files inside and answered `isDirectory: true`, which
    // `DiffViewer` renders as a "new folder" panel. Rust returned an ordinary
    // empty diff, so the packaged app showed nothing where dev:web worked.

    #[test]
    fn git_diff_on_an_untracked_directory_lists_the_files_inside() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");
        repo.write("newfolder/a.txt", "a");
        repo.write("newfolder/sub/b.txt", "b");

        let diff = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "newfolder/".to_string(),
            false,
        ))
        .expect("git_diff on a directory failed");

        assert_eq!(
            diff.is_directory,
            Some(true),
            "should be flagged a directory"
        );
        assert_eq!(
            diff.nested_repo, None,
            "a plain folder is not a nested repo"
        );
        assert!(diff.hunks.is_empty(), "a directory has no hunks");
        let mut files = diff.new_files.clone().unwrap_or_default();
        files.sort();
        assert_eq!(
            files,
            vec![
                "newfolder/a.txt".to_string(),
                "newfolder/sub/b.txt".to_string()
            ],
            "expected the files inside the directory, got {:?}",
            diff.new_files
        );
    }

    // A nested git repo is the one directory entry that survives
    // `--untracked-files=all`: git refuses to look inside it. `git ls-files
    // --others` then answers with the directory itself, so listing its
    // "contents" would hand the UI a row that reopens the same panel. It is
    // reported as a nested repo instead, with no file list.

    #[test]
    fn git_diff_on_an_untracked_nested_repo_reports_it_as_nested() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("root");

        // A second, independent repo living inside the working tree.
        let inner = repo.path.join("inner");
        std::fs::create_dir_all(&inner).unwrap();
        let out = Command::new(git_binary())
            .args(["init", "-q", "-b", "main"])
            .current_dir(&inner)
            .output()
            .expect("git init (inner) failed to spawn");
        assert!(out.status.success(), "git init (inner) failed");
        std::fs::write(inner.join("c.txt"), "c").unwrap();

        let diff = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "inner/".to_string(),
            false,
        ))
        .expect("git_diff on a nested repo failed");

        assert_eq!(
            diff.is_directory,
            Some(true),
            "should be flagged a directory"
        );
        assert_eq!(
            diff.nested_repo,
            Some(true),
            "should be flagged a nested repo"
        );
        assert!(
            diff.new_files.clone().unwrap_or_default().is_empty(),
            "a nested repo's files belong to the other repo, got {:?}",
            diff.new_files
        );
    }

    // Guard against the directory branch swallowing ordinary files: a real
    // file must still produce hunks.

    #[test]
    fn git_diff_on_a_file_is_unaffected_by_the_directory_branch() {
        let repo = TempRepo::new();
        repo.write("a.txt", "one\n");
        repo.commit_all("a");
        repo.write("a.txt", "two\n");

        let diff = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "a.txt".to_string(),
            false,
        ))
        .expect("git_diff on a file failed");

        assert_eq!(diff.is_directory, None, "a file is not a directory");
        assert_eq!(diff.nested_repo, None);
        assert!(!diff.hunks.is_empty(), "expected hunks for a modified file");
    }

    // ── Remote branch existence without configured upstream ───────
    //
    // Reproduces the "GitWand offers to publish an already-published branch"
    // bug: a branch that lives on the remote but lost its `@{u}` tracking
    // config (pushed without -u, `gh pr checkout`, fork checkout…).

    /// Create a bare repo to act as `origin`. Returns its path; caller removes.
    fn init_bare_remote() -> PathBuf {
        let n = COUNTER2.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("gitwand-bare-remote-{}-{}-{}", pid, n, nanos));
        let out = Command::new(git_binary())
            .args(["init", "--bare", "-q", "-b", "main"])
            .arg(&dir)
            .output()
            .expect("git init --bare failed to spawn");
        assert!(out.status.success(), "git init --bare failed");
        dir
    }

    #[test]
    fn git_status_detects_remote_branch_when_upstream_unset() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");

        let bare = init_bare_remote();
        repo.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
        // Publish, then drop the tracking config — the exact user scenario.
        repo.git(&["push", "-q", "-u", "origin", "main"]);
        repo.git(&["branch", "--unset-upstream"]);
        // One local commit ahead of what the remote ref points at.
        repo.write("b.txt", "2");
        repo.commit_all("c2");

        // libgit2 fast path
        let s = tauri::async_runtime::block_on(git_status(opened(&repo.path), None))
            .expect("git_status failed");
        assert_eq!(s.remote, None, "no upstream should be configured");
        assert!(
            s.remote_branch_exists,
            "remote-tracking ref should be detected"
        );
        assert_eq!(s.ahead, 1, "one local commit ahead of origin/main");
        assert_eq!(s.behind, 0);

        // CLI fallback path must agree.
        let c = git_status_cli(repo.cwd(), None).expect("git_status_cli failed");
        assert_eq!(c.remote, None);
        assert!(
            c.remote_branch_exists,
            "CLI path should also detect the remote ref"
        );
        assert_eq!(c.ahead, 1);
        assert_eq!(c.behind, 0);

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_status_no_remote_branch_means_unpublished() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");

        let bare = init_bare_remote();
        repo.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
        // A branch that was never pushed: genuinely "to publish".
        repo.git(&["checkout", "-q", "-b", "feature/new"]);
        repo.write("c.txt", "3");
        repo.commit_all("c2");

        let s = tauri::async_runtime::block_on(git_status(opened(&repo.path), None))
            .expect("git_status failed");
        assert_eq!(s.remote, None);
        assert!(
            !s.remote_branch_exists,
            "unpushed branch must not look published"
        );

        let c = git_status_cli(repo.cwd(), None).expect("git_status_cli failed");
        assert!(
            !c.remote_branch_exists,
            "CLI path agrees: branch is unpublished"
        );

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_status_tracked_branch_reports_remote_exists() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");

        let bare = init_bare_remote();
        repo.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git(&["push", "-q", "-u", "origin", "main"]); // keeps upstream

        let s = tauri::async_runtime::block_on(git_status(opened(&repo.path), None))
            .expect("git_status failed");
        assert_eq!(s.remote.as_deref(), Some("origin/main"));
        assert!(
            s.remote_branch_exists,
            "configured upstream implies it exists"
        );

        let _ = std::fs::remove_dir_all(&bare);
    }

    // ── v3.8: Time Machine snapshot refs must stay out of history ──

    #[test]
    fn git_log_all_excludes_snapshot_refs() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1");
        repo.commit_all("c1");
        repo.write("a.txt", "dirty");

        let snap = crate::git::snapshot::create_snapshot_inner(&repo.cwd(), "manual", "snap")
            .expect("snapshot failed")
            .expect("expected a snapshot");

        let entries = tauri::async_runtime::block_on(git_log(
            RepoDir::opened_for_test(&repo.path),
            None,
            Some(true), // --all
            None,
            None,
            None,
            None,
            None,
        ))
        .expect("git_log(all) failed");

        assert!(
            !entries.iter().any(|e| e.hash_full == snap.commit),
            "snapshot commit leaked into git log --all"
        );
        assert_eq!(entries.len(), 1, "only the real commit should be listed");
    }

    fn repo_state(cwd: &str) -> RepoOperationState {
        tauri::async_runtime::block_on(git_repo_state(opened(cwd))).expect("git_repo_state")
    }

    fn three_commits(repo: &TempRepo) {
        for i in 1..=3 {
            repo.write("a.txt", &format!("v{i}"));
            repo.commit_all(&format!("c{i}"));
        }
    }

    #[test]
    fn repo_state_reports_bisect() {
        let repo = TempRepo::new();
        three_commits(&repo);
        repo.git(&["bisect", "start"]);
        let head = String::from_utf8(repo.git(&["rev-parse", "HEAD"]).stdout).unwrap();
        let st = repo_state(&repo.cwd());
        assert_eq!(st.state, "bisect");
        assert_eq!(st.operation_head.as_deref(), Some(head.trim()));
        assert!(!st.has_conflict);
        repo.git(&["bisect", "reset"]);
        assert_eq!(repo_state(&repo.cwd()).state, "clean");
    }

    #[test]
    fn repo_state_reports_the_commit_under_test_of_a_no_checkout_bisect() {
        let repo = TempRepo::new();
        three_commits(&repo);
        let out = |args: &[&str]| {
            String::from_utf8(repo.git(args).stdout)
                .unwrap()
                .trim()
                .to_string()
        };
        let (bad, good) = (
            out(&["rev-parse", "HEAD"]),
            out(&["rev-list", "--max-parents=0", "HEAD"]),
        );
        repo.git(&["bisect", "start", "--no-checkout", &bad, &good]);
        let tested = out(&["rev-parse", "BISECT_HEAD"]);
        assert_ne!(tested, bad);
        assert_eq!(
            repo_state(&repo.cwd()).operation_head.as_deref(),
            Some(tested.as_str())
        );
    }

    #[test]
    fn repo_state_counts_the_bisect_marks() {
        let repo = TempRepo::new();
        three_commits(&repo);
        let out = |args: &[&str]| {
            String::from_utf8(repo.git(args).stdout)
                .unwrap()
                .trim()
                .to_string()
        };
        let (bad, good) = (
            out(&["rev-parse", "HEAD"]),
            out(&["rev-list", "--max-parents=0", "HEAD"]),
        );
        repo.git(&["bisect", "start", &bad, &good]);
        let before = repo_state(&repo.cwd()).step;
        repo.git(&["bisect", "good"]);
        assert_eq!(repo_state(&repo.cwd()).step, before + 1);
    }

    #[test]
    fn repo_state_prefers_merge_over_bisect() {
        let repo = TempRepo::new();
        three_commits(&repo);
        repo.git(&["bisect", "start"]);
        let head = String::from_utf8(repo.git(&["rev-parse", "HEAD"]).stdout).unwrap();
        std::fs::write(repo.path.join(".git/MERGE_HEAD"), head).unwrap();
        assert_eq!(repo_state(&repo.cwd()).state, "merge");
    }

    #[test]
    fn repo_state_sees_bisect_in_linked_worktree_only() {
        let repo = TempRepo::new();
        three_commits(&repo);
        let wt = format!("{}/wt", repo.cwd());
        repo.git(&["worktree", "add", "-q", "--detach", &wt]);
        let out = Command::new(git_binary())
            .args(["bisect", "start"])
            .current_dir(&wt)
            .output()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(repo_state(&wt).state, "bisect");
        assert_eq!(repo_state(&repo.cwd()).state, "clean");
    }

    #[test]
    fn refs_fingerprint_follows_refs_and_head_but_not_snapshots() {
        let repo = TempRepo::new();
        let fp = || refs_fingerprint(&repo.cwd()).expect("fingerprint failed");
        // Unborn HEAD: still a fingerprint, and it follows the branch name.
        let unborn = fp();
        repo.git(&["checkout", "-q", "--orphan", "other"]);
        assert_ne!(fp(), unborn);
        repo.git(&["checkout", "-q", "--orphan", "main"]);
        assert_eq!(fp(), unborn);
        repo.write("a.txt", "v1");
        repo.commit_all("c1");
        let first = fp();
        assert_ne!(first, unborn);
        // Nothing moved: same fingerprint.
        assert_eq!(fp(), first);

        // A new branch on the same commit changes it.
        repo.git(&["branch", "side"]);
        let branched = fp();
        assert_ne!(branched, first);

        // HEAD moving to another branch on the same commit changes it.
        repo.git(&["checkout", "-q", "side"]);
        let on_side = fp();
        assert_ne!(on_side, branched);

        // Detaching HEAD at the same commit changes it too.
        repo.git(&["checkout", "-q", "--detach"]);
        assert_ne!(fp(), on_side);
        repo.git(&["checkout", "-q", "side"]);
        assert_eq!(fp(), on_side);

        // A Time Machine snapshot ref does not.
        repo.write("a.txt", "dirty");
        crate::git::snapshot::create_snapshot_inner(&repo.cwd(), "manual", "snap")
            .expect("snapshot failed")
            .expect("expected a snapshot");
        assert_eq!(fp(), on_side);

        // A tag does.
        repo.git(&["tag", "v1"]);
        let tagged = fp();
        assert_ne!(tagged, on_side);

        // So does a second stash entry (only refs/stash is a ref).
        repo.git(&["stash", "-q"]);
        let one_stash = fp();
        assert_ne!(one_stash, tagged);
        repo.write("a.txt", "dirty again");
        repo.git(&["stash", "-q"]);
        let two = fp();
        assert_ne!(two, one_stash);
        repo.git(&["stash", "drop", "-q", "stash@{1}"]);
        assert_ne!(fp(), two);

        // And a commit on another worktree's detached HEAD.
        // Inside the temporary repo, so it goes away with it.
        let wt = format!("{}/wt", repo.cwd());
        repo.git(&["worktree", "add", "-q", "--detach", &wt]);
        let with_wt = fp();
        let out = std::process::Command::new(git_binary())
            .args(["commit", "-q", "--allow-empty", "-m", "detached"])
            .current_dir(&wt)
            .output()
            .unwrap();
        assert!(out.status.success());
        assert_ne!(fp(), with_wt);

        // A symbolic ref changing target on the same commit.
        repo.git(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/heads/main",
        ]);
        let sym = fp();
        repo.git(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/heads/side",
        ]);
        assert_ne!(fp(), sym);
    }

    #[test]
    fn git_rev_count_all_excludes_snapshot_refs() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1");
        repo.commit_all("c1");
        repo.write("a.txt", "dirty");

        crate::git::snapshot::create_snapshot_inner(&repo.cwd(), "manual", "snap")
            .expect("snapshot failed")
            .expect("expected a snapshot");

        let count = tauri::async_runtime::block_on(git_rev_count(
            opened(&repo.path),
            None,
            Some(true),
            None,
        ))
        .expect("git_rev_count(all) failed");

        // The snapshot commit and its meta commit must not be counted.
        assert_eq!(count, 1);
    }

    // ── Phase D: git_diff libgit2 fast path ───────────────────

    #[test]
    fn git_diff_reports_an_unstaged_edit_via_the_fast_path() {
        let repo = TempRepo::new();
        repo.write("a.txt", "one\ntwo\nthree\n");
        repo.commit_all("init");
        repo.write("a.txt", "one\nTWO\nthree\n");

        let d = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "a.txt".to_string(),
            false,
        ))
        .expect("git_diff failed");
        assert_eq!(d.path, "a.txt");
        assert_eq!(d.hunks.len(), 1);
        assert!(d.hunks[0]
            .lines
            .iter()
            .any(|l| l.r#type == "delete" && l.content == "two"));
        assert!(d.hunks[0]
            .lines
            .iter()
            .any(|l| l.r#type == "add" && l.content == "TWO"));
        assert!(d.truncated_from_bytes.is_none());
    }

    #[test]
    fn git_diff_still_renders_an_untracked_file_as_all_additions() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("init");
        repo.write("new.txt", "hello\nworld\n");

        let d = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "new.txt".to_string(),
            false,
        ))
        .expect("git_diff failed");
        assert_eq!(d.status.as_deref(), Some("added"));
        assert!(d.hunks[0].lines.iter().all(|l| l.r#type == "add"));
    }

    /// The untracked `--no-index` fallback is capped like the plain diff: a
    /// huge new file must not stream its whole content over IPC.
    #[test]
    fn git_diff_truncates_an_oversized_untracked_file() {
        let repo = TempRepo::new();
        repo.write("root.txt", "root");
        repo.commit_all("init");
        let lines = 600_000; // 10 bytes each: 6 MB on disk, ~6.6 MB of diff
        repo.write("big.txt", &"xxxxxxxxx\n".repeat(lines));

        let d = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "big.txt".to_string(),
            false,
        ))
        .expect("git_diff failed");
        let from = d
            .truncated_from_bytes
            .expect("an untracked diff over the cap must report truncation");
        assert!(from > DIFF_TRUNCATE_BYTES as u64);
        assert_eq!(d.status.as_deref(), Some("added"));
        let shown: usize = d.hunks.iter().map(|h| h.lines.len()).sum();
        assert!(shown > 0);
        assert!(shown < lines, "hunks must be capped, got {shown} lines");
        // Each shown line is "+xxxxxxxxx\n": the kept output fits the cap.
        assert!(shown * 11 <= DIFF_TRUNCATE_BYTES);
        assert!(d
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .all(|l| l.r#type == "add"));
    }

    /// Regression test: a TRACKED file whose only change is already staged
    /// also yields an empty unstaged `git diff`. Without the `is_untracked`
    /// guard, the `--no-index` fallback would misfire and render the whole
    /// file as a fresh addition instead of showing no unstaged change (the
    /// same bug independently found and fixed in dev-server.mjs's mirror
    /// route during the v3.10.0 libgit2 migration).
    #[test]
    fn git_diff_unstaged_is_empty_for_a_tracked_file_with_only_a_staged_change() {
        let repo = TempRepo::new();
        repo.write("b.txt", "alpha\nbeta\n");
        repo.commit_all("init b");
        repo.write("b.txt", "alpha\nBETA\n");
        Command::new(git_binary())
            .args(["add", "--", "b.txt"])
            .current_dir(repo.cwd())
            .output()
            .expect("git add failed");

        let d = tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            "b.txt".to_string(),
            false,
        ))
        .expect("git_diff failed");
        assert!(
            d.hunks.is_empty(),
            "expected no unstaged hunks for a fully-staged tracked file, got {} hunk(s)",
            d.hunks.len()
        );
    }

    /// The untracked file's `--no-index` diff (always the CLI) ignores the
    /// user's patch config and textconv, like the libgit2 path.
    #[test]
    fn git_diff_of_an_untracked_file_ignores_user_patch_config() {
        let repo = TempRepo::new();
        repo.write("é new.json", "{\"a\": 1}\n");
        let diff = || {
            tauri::async_runtime::block_on(git_diff(
                RepoDir::opened_for_test(&repo.path),
                "é new.json".to_string(),
                false,
            ))
            .expect("git_diff")
        };
        let clean = serde_json::to_value(diff()).unwrap();
        assert_eq!(clean["hunks"][0]["lines"][0]["content"], "{\"a\": 1}");
        for (k, v) in crate::git::HOSTILE_PATCH_CONFIG {
            Command::new(git_binary())
                .args(["config", k, v])
                .current_dir(repo.cwd())
                .output()
                .unwrap();
        }
        repo.write(".gitattributes", "*.json diff=upper\n");
        Command::new(git_binary())
            .args(["config", "diff.upper.textconv", "tr a-z A-Z <"])
            .current_dir(repo.cwd())
            .output()
            .unwrap();
        assert_eq!(serde_json::to_value(diff()).unwrap(), clean);
    }

    // ── git_diff path boundary (safe_repo_path) ───────────────
    //
    // The untracked `--no-index` fallback reads whatever file `path` names,
    // so before `git_diff` validated `path` a `../` or absolute path rendered
    // any readable file outside the repository.

    const OUTSIDE_SECRET: &str = "outside-secret-content";

    /// A file next to the repo (outside it), removed on drop.
    struct OutsideFile {
        path: PathBuf,
    }
    impl Drop for OutsideFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
    impl OutsideFile {
        fn next_to(repo: &TempRepo) -> Self {
            let name = format!(
                "{}-outside.txt",
                repo.path.file_name().unwrap().to_str().unwrap()
            );
            let path = repo.path.parent().unwrap().join(name);
            std::fs::write(&path, format!("{OUTSIDE_SECRET}\n")).unwrap();
            OutsideFile { path }
        }
        fn name(&self) -> String {
            self.path.file_name().unwrap().to_str().unwrap().to_string()
        }
    }

    fn diff(repo: &TempRepo, path: &str, staged: bool) -> Result<GitDiff, String> {
        tauri::async_runtime::block_on(git_diff(
            RepoDir::opened_for_test(&repo.path),
            path.to_string(),
            staged,
        ))
    }

    fn assert_refused_without_leak(res: Result<GitDiff, String>) {
        match res {
            Err(e) => assert!(
                e.starts_with("path escapes cwd"),
                "expected the safe_repo_path refusal, got: {e}"
            ),
            Ok(d) => panic!(
                "git_diff must refuse a path outside the repo; leaked content: {}",
                d.hunks
                    .iter()
                    .flat_map(|h| &h.lines)
                    .any(|l| l.content.contains(OUTSIDE_SECRET))
            ),
        }
    }

    fn committed_repo() -> TempRepo {
        let repo = TempRepo::new();
        repo.write("root.txt", "root\n");
        repo.commit_all("init");
        repo
    }

    #[test]
    fn git_diff_refuses_a_dotdot_path_outside_the_repo() {
        let repo = committed_repo();
        let outside = OutsideFile::next_to(&repo);
        assert_refused_without_leak(diff(&repo, &format!("../{}", outside.name()), false));
        assert_refused_without_leak(diff(&repo, &format!("../{}", outside.name()), true));
    }

    #[test]
    fn git_diff_refuses_an_absolute_path_outside_the_repo() {
        let repo = committed_repo();
        let outside = OutsideFile::next_to(&repo);
        assert_refused_without_leak(diff(&repo, outside.path.to_str().unwrap(), false));
    }

    #[cfg(unix)]
    #[test]
    fn git_diff_refuses_an_untracked_symlink_pointing_outside() {
        let repo = committed_repo();
        let outside = OutsideFile::next_to(&repo);
        let outside_dir = repo.path.parent().unwrap().join(format!(
            "{}-outdir",
            repo.path.file_name().unwrap().to_str().unwrap()
        ));
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(outside_dir.join("s.txt"), format!("{OUTSIDE_SECRET}\n")).unwrap();
        std::os::unix::fs::symlink(&outside.path, repo.path.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(&outside_dir, repo.path.join("linkdir")).unwrap();

        assert_refused_without_leak(diff(&repo, "link.txt", false));
        assert_refused_without_leak(diff(&repo, "linkdir/s.txt", false));
        assert_refused_without_leak(diff(&repo, "linkdir/", false));
        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn git_diff_still_diffs_a_staged_edit() {
        let repo = committed_repo();
        repo.write("root.txt", "ROOT\n");
        repo.git(&["add", "--", "root.txt"]);
        let d = diff(&repo, "root.txt", true).expect("staged diff");
        assert_eq!(d.hunks.len(), 1);
    }

    #[test]
    fn git_diff_still_diffs_a_deleted_tracked_file() {
        let repo = TempRepo::new();
        repo.write("gone.txt", "bye\n");
        repo.write("old/deep/nested.txt", "deep\n");
        repo.commit_all("init");
        std::fs::remove_file(repo.path.join("gone.txt")).unwrap();
        // The whole directory goes too: no ancestor of the path exists below
        // the repo root, which `safe_repo_path` must still accept.
        std::fs::remove_dir_all(repo.path.join("old")).unwrap();

        for p in ["gone.txt", "old/deep/nested.txt"] {
            let d = diff(&repo, p, false).unwrap_or_else(|e| panic!("unstaged {p}: {e}"));
            assert_eq!(d.hunks.len(), 1, "unstaged {p}");
            assert!(d.hunks[0].lines.iter().all(|l| l.r#type == "delete"));
        }

        repo.git(&["add", "-A"]);
        for p in ["gone.txt", "old/deep/nested.txt"] {
            let d = diff(&repo, p, true).unwrap_or_else(|e| panic!("staged {p}: {e}"));
            assert_eq!(d.hunks.len(), 1, "staged {p}");
            assert!(d.hunks[0].lines.iter().all(|l| l.r#type == "delete"));
        }
    }

    /// The deleted file's folder was replaced by a regular file of the same
    /// name: the path no longer resolves (ENOTDIR), the deletion must still
    /// be diffable.
    #[test]
    fn git_diff_still_diffs_a_deleted_file_whose_folder_is_now_a_file() {
        let repo = TempRepo::new();
        repo.write("secret/x", "gone\n");
        repo.commit_all("init");
        std::fs::remove_dir_all(repo.path.join("secret")).unwrap();
        std::fs::write(repo.path.join("secret"), "now a file\n").unwrap();
        let d = diff(&repo, "secret/x", false).expect("deleted below a file");
        assert_eq!(d.hunks.len(), 1);
        assert!(d.hunks[0].lines.iter().all(|l| l.r#type == "delete"));
    }

    #[test]
    fn git_diff_still_lists_an_untracked_directory() {
        let repo = committed_repo();
        repo.write("newdir/a.txt", "a\n");
        let d = diff(&repo, "newdir/", false).expect("directory diff");
        assert_eq!(d.is_directory, Some(true));
        assert_eq!(d.new_files, Some(vec!["newdir/a.txt".to_string()]));
    }

    /// `./x` and an absolute path inside the repo pass the guard; they used to
    /// reach libgit2 as-is and panic inside git2 ("should not start with
    /// '.'" / "should be relative").
    #[test]
    fn git_diff_accepts_dot_slash_and_absolute_forms_of_a_repo_path() {
        let repo = committed_repo();
        repo.write("root.txt", "ROOT\n");
        let abs = repo.path.join("root.txt");
        let hunks = |d: GitDiff| serde_json::to_value(d.hunks).unwrap();
        let want = hunks(diff(&repo, "root.txt", false).expect("plain"));
        assert_eq!(want.as_array().unwrap().len(), 1);
        for p in ["./root.txt", abs.to_str().unwrap()] {
            let d = diff(&repo, p, false).unwrap_or_else(|e| panic!("{p}: {e}"));
            assert_eq!(d.path, p, "the response echoes the path as given");
            assert_eq!(hunks(d), want, "{p}");
        }
        repo.git(&["add", "--", "root.txt"]);
        let want = hunks(diff(&repo, "root.txt", true).expect("staged"));
        assert_eq!(
            hunks(diff(&repo, "./root.txt", true).expect("./ staged")),
            want
        );
    }

    #[test]
    fn git_diff_refuses_the_repository_root() {
        let repo = committed_repo();
        repo.write("root.txt", "ROOT\n");
        for p in [".", "./", repo.cwd().as_str()] {
            match diff(&repo, p, false) {
                Ok(_) => panic!("{p}: the repository root is not a file to diff"),
                Err(err) => assert_eq!(err, "path must not be the repository root", "{p}"),
            }
        }
    }

    #[test]
    fn git_diff_handles_a_path_with_a_space_and_an_accent() {
        let repo = committed_repo();
        repo.write("dossier é/fichier é.txt", "un\n");
        repo.commit_all("accent");
        repo.write("dossier é/fichier é.txt", "deux\n");
        let d = diff(&repo, "dossier é/fichier é.txt", false).expect("tracked accent");
        assert_eq!(d.hunks.len(), 1);

        repo.write("dossier é/nouveau é.txt", "neuf\n");
        let d = diff(&repo, "dossier é/nouveau é.txt", false).expect("untracked accent");
        assert_eq!(d.status.as_deref(), Some("added"));
    }

    // ── Hunk lines whose content starts with `--` / `++` ──────────────
    //
    // A removed SQL comment `-- old` is the diff line `--- old`, an added
    // `++x` is `+++x`. The parsers used to drop both as `---`/`+++` file
    // headers, leaving a hunk with only its context lines.

    const SQL_BEFORE: &str = "SELECT 1;\n-- old comment\nSELECT 2;\n--- x\nSELECT 3;\n";
    const SQL_AFTER: &str = "SELECT 1;\n++x\nSELECT 2;\n+++ y\nSELECT 3;\n";

    /// `(type, content, old_line_no, new_line_no)` of every line of `hunk`.
    fn shape(hunk: &DiffHunk) -> Vec<(String, String, Option<i32>, Option<i32>)> {
        hunk.lines
            .iter()
            .map(|l| {
                (
                    l.r#type.clone(),
                    l.content.clone(),
                    l.old_line_no,
                    l.new_line_no,
                )
            })
            .collect()
    }

    fn expected_sql_shape() -> Vec<(String, String, Option<i32>, Option<i32>)> {
        [
            ("context", "SELECT 1;", Some(1), Some(1)),
            ("delete", "-- old comment", Some(2), None),
            ("add", "++x", None, Some(2)),
            ("context", "SELECT 2;", Some(3), Some(3)),
            ("delete", "--- x", Some(4), None),
            ("add", "+++ y", None, Some(4)),
            ("context", "SELECT 3;", Some(5), Some(5)),
        ]
        .into_iter()
        .map(|(t, c, o, n)| (t.to_string(), c.to_string(), o, n))
        .collect()
    }

    #[test]
    fn git_diff_keeps_lines_starting_with_dash_dash_or_plus_plus() {
        let repo = TempRepo::new();
        repo.write("q.sql", SQL_BEFORE);
        repo.commit_all("init");
        repo.write("q.sql", SQL_AFTER);

        for staged in [false, true] {
            if staged {
                repo.git(&["add", "q.sql"]);
            }
            let d = diff(&repo, "q.sql", staged).expect("tracked sql diff");
            assert_eq!(d.hunks.len(), 1, "staged={staged}");
            let h = &d.hunks[0];
            assert_eq!(
                (h.old_start, h.old_count, h.new_start, h.new_count),
                (1, 5, 1, 5)
            );
            assert_eq!(shape(h), expected_sql_shape(), "staged={staged}");
        }
    }

    // With `diff.suppressBlankEmpty=true` git prints a blank context line as
    // "" instead of " ". Inside a hunk it must still count as context, or the
    // later line numbers shift and a rebuilt patch fails `git apply`.
    const BLANK_BEFORE: &str = "a\n\nb\n";
    const BLANK_AFTER: &str = "a\n\nB\n";

    fn expected_blank_shape() -> Vec<(String, String, Option<i32>, Option<i32>)> {
        [
            ("context", "a", Some(1), Some(1)),
            ("context", "", Some(2), Some(2)),
            ("delete", "b", Some(3), None),
            ("add", "B", None, Some(3)),
        ]
        .into_iter()
        .map(|(t, c, o, n)| (t.to_string(), c.to_string(), o, n))
        .collect()
    }

    #[test]
    fn git_diff_counts_a_suppressed_blank_context_line() {
        let repo = TempRepo::new();
        repo.git(&["config", "diff.suppressBlankEmpty", "true"]);
        repo.write("f.txt", BLANK_BEFORE);
        repo.commit_all("init");
        repo.write("f.txt", BLANK_AFTER);

        // The CLI really prints "" here (the precondition of this test).
        let raw = repo.git(&["diff", "--", "f.txt"]);
        assert!(
            String::from_utf8_lossy(&raw.stdout).contains("\n a\n\n-b\n"),
            "git did not suppress the blank context line"
        );

        for staged in [false, true] {
            if staged {
                repo.git(&["add", "f.txt"]);
            }
            let d = diff(&repo, "f.txt", staged).expect("diff");
            assert_eq!(d.hunks.len(), 1, "staged={staged}");
            assert_eq!(
                shape(&d.hunks[0]),
                expected_blank_shape(),
                "staged={staged}"
            );
        }
    }

    #[test]
    fn git_show_counts_a_suppressed_blank_context_line() {
        let repo = TempRepo::new();
        repo.git(&["config", "diff.suppressBlankEmpty", "true"]);
        repo.write("f.txt", BLANK_BEFORE);
        repo.write("g.txt", "x\n");
        repo.commit_all("init");
        repo.write("f.txt", BLANK_AFTER);
        repo.write("g.txt", "y\n");
        repo.commit_all("edit");

        let diffs =
            tauri::async_runtime::block_on(git_show(opened(&repo.path), "HEAD".to_string()))
                .expect("git show");
        let paths: Vec<&str> = diffs.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, ["f.txt", "g.txt"]);
        assert_eq!(shape(&diffs[0].hunks[0]), expected_blank_shape());
    }

    #[test]
    fn git_show_keeps_dash_dash_lines_and_still_parses_every_file_header() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.write("q.sql", SQL_BEFORE);
        repo.write("z.txt", "one\ntwo\n");
        repo.commit_all("init");
        repo.write("a.txt", "a\n--- not a header\n");
        repo.write("q.sql", SQL_AFTER);
        repo.write("z.txt", "one\n++ two\n");
        repo.commit_all("edit");

        let diffs =
            tauri::async_runtime::block_on(git_show(opened(&repo.path), "HEAD".to_string()))
                .expect("git show");
        let paths: Vec<&str> = diffs.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, ["a.txt", "q.sql", "z.txt"]);

        // a.txt: an added `--- not a header` line (diff line `+--- …`) is the
        // last line of a hunk, right before the next file's `---`/`+++`.
        assert_eq!(
            shape(&diffs[0].hunks[0]),
            vec![
                ("context".to_string(), "a".to_string(), Some(1), Some(1)),
                (
                    "add".to_string(),
                    "--- not a header".to_string(),
                    None,
                    Some(2)
                ),
            ]
        );
        assert_eq!(diffs[1].hunks.len(), 1);
        assert_eq!(shape(&diffs[1].hunks[0]), expected_sql_shape());
        assert_eq!(
            shape(&diffs[2].hunks[0]),
            vec![
                ("context".to_string(), "one".to_string(), Some(1), Some(1)),
                ("delete".to_string(), "two".to_string(), Some(2), None),
                ("add".to_string(), "++ two".to_string(), None, Some(2)),
            ]
        );
    }
}

/// Regression coverage for #136: `git_branch_merged` used to hardcode a
/// `"main"` fallback (via a local symbolic-ref lookup) whenever the repo had
/// no `origin/HEAD`, which broke `git branch --merged main` on repos whose
/// mainline is neither `main` nor `master`.
#[cfg(test)]
mod branch_merged_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempRepo {
        path: PathBuf,
    }
    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
    impl TempRepo {
        /// A repo whose only branch is `trunk` — no `main`/`master`, no remote.
        fn new_trunk() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "gitwand-branch-merged-test-{}-{}-{}",
                pid, n, nanos
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git_ok(&["init", "-q", "-b", "trunk"]);
            repo.git_ok(&["config", "user.name", "Test"]);
            repo.git_ok(&["config", "user.email", "test@example.com"]);
            repo.git_ok(&["config", "commit.gpgsign", "false"]);
            repo.write("a.txt", "1\n");
            repo.commit_all("base");
            repo
        }
        fn write(&self, rel: &str, content: &str) {
            std::fs::write(self.path.join(rel), content).unwrap();
        }
        fn git(&self, args: &[&str]) -> std::process::Output {
            Command::new(git_binary())
                .args(args)
                .current_dir(&self.path)
                .output()
                .unwrap_or_else(|e| panic!("git {:?} spawn: {}", args, e))
        }
        fn git_ok(&self, args: &[&str]) {
            let out = self.git(args);
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
    }

    #[test]
    fn no_longer_fails_when_mainline_is_not_main_or_master() {
        let repo = TempRepo::new_trunk();
        repo.git_ok(&["checkout", "-q", "-b", "merged-feature"]);
        // No new commits: merged-feature is fully merged into trunk.
        repo.git_ok(&["checkout", "-q", "trunk"]);

        let merged = tauri::async_runtime::block_on(git_branch_merged(opened(&repo.path), None))
            .expect("git_branch_merged must not fail when the mainline isn't main/master");
        assert!(merged.contains(&"merged-feature".to_string()));
    }

    #[test]
    fn uses_the_configured_default_branch() {
        let repo = TempRepo::new_trunk();
        repo.git_ok(&["checkout", "-q", "-b", "unmerged-feature"]);
        repo.write("a.txt", "2\n");
        repo.commit_all("feature work");
        repo.git_ok(&["checkout", "-q", "trunk"]);

        let merged = tauri::async_runtime::block_on(git_branch_merged(
            opened(&repo.path),
            Some("trunk".to_string()),
        ))
        .expect("git_branch_merged with a configured default branch must succeed");
        assert!(
            !merged.contains(&"unmerged-feature".to_string()),
            "a branch with unmerged commits must not be reported as merged"
        );
    }
}

/// `git status` must never rewrite `.git/index` (v3.10.0 Live Repo watcher).
///
/// Git refreshes the index's stat cache, taking `index.lock` and writing the
/// index back, whenever an entry's recorded stat data no longer matches the
/// file but its content does. The watcher classifies that write as an `index`
/// change and refreshes the repo, which reads status again: a refresh loop
/// with GitWand as the only writer. `--no-optional-locks` is what suppresses
/// the write-back.
#[cfg(test)]
mod status_no_optional_locks_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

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
                "gitwand-status-locks-test-{}-{}-{}",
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
            std::fs::write(repo.path.join("a.txt"), "one\n").unwrap();
            repo.git(&["add", "-A"]);
            repo.git(&["commit", "-q", "-m", "base"]);
            repo
        }
        fn cwd(&self) -> String {
            self.path.to_str().unwrap().to_string()
        }
        fn git(&self, args: &[&str]) -> std::process::Output {
            let out = Command::new(git_binary())
                .args(args)
                .current_dir(&self.path)
                .output()
                .unwrap_or_else(|e| panic!("git {:?} spawn: {}", args, e));
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            out
        }
        /// Make `a.txt`'s stat data stale while leaving its content identical:
        /// exactly what a `touch`, a save-then-undo, a checkout or a coarse
        /// mtime granularity produces, and the only case where git wants to
        /// write the index back from a read-only status.
        fn backdate_a_txt(&self) {
            let out = Command::new("touch")
                .args(["-t", "202001010000", "a.txt"])
                .current_dir(&self.path)
                .output()
                .expect("touch spawn");
            assert!(out.status.success(), "touch failed");
        }
        fn index_bytes(&self) -> Vec<u8> {
            std::fs::read(self.path.join(".git").join("index")).expect("read .git/index")
        }
    }

    #[test]
    fn git_status_cli_does_not_rewrite_the_index() {
        let repo = TempRepo::new();
        repo.backdate_a_txt();
        let before = repo.index_bytes();

        git_status_cli(repo.cwd(), None).expect("git status must succeed");

        assert_eq!(
            before,
            repo.index_bytes(),
            "git_status_cli rewrote .git/index; the watcher would classify that \
             as an `index` change and refresh, which reads status again"
        );
    }

    /// Guard on the premise: without `--no-optional-locks` the very same repo
    /// state *does* get its index rewritten. If git ever stops doing this, the
    /// test above would pass for the wrong reason.
    #[test]
    fn a_plain_status_does_rewrite_the_index() {
        let repo = TempRepo::new();
        repo.backdate_a_txt();
        let before = repo.index_bytes();

        repo.git(&["status", "--porcelain=v2", "--branch"]);

        assert_ne!(
            before,
            repo.index_bytes(),
            "premise broken: a plain `git status` no longer refreshes the index \
             stat cache, so --no-optional-locks is no longer what prevents it"
        );
    }
}

/// `git_file_diff`, the file history viewer's compare tab: the frontend
/// invoked it for months while it did not exist on the Rust side, so the
/// desktop app's compare always failed and only `dev:web` worked.
#[cfg(test)]
mod file_diff_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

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
                "gitwand-file-diff-test-{}-{}-{}",
                std::process::id(),
                n,
                nanos
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo {
                path: dir.canonicalize().unwrap(),
            };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.com"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            repo
        }
        fn cwd(&self) -> String {
            self.path.to_str().unwrap().to_string()
        }
        fn git(&self, args: &[&str]) -> String {
            let out = Command::new(git_binary())
                .args(args)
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
        /// Write `rel` (or delete it when `content` is None), commit, return the hash.
        fn commit(&self, rel: &str, content: Option<&str>, msg: &str) -> String {
            let p = self.path.join(rel);
            match content {
                Some(c) => {
                    if let Some(parent) = p.parent() {
                        std::fs::create_dir_all(parent).unwrap();
                    }
                    std::fs::write(&p, c).unwrap();
                }
                None => std::fs::remove_file(&p).unwrap(),
            }
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
            self.git(&["rev-parse", "HEAD"])
        }
    }

    fn diff(repo: &TempRepo, path: &str, from: &str, to: &str) -> Result<GitDiff, String> {
        tauri::async_runtime::block_on(git_file_diff(
            opened(&repo.path),
            path.to_string(),
            from.to_string(),
            to.to_string(),
            None,
            None,
        ))
    }

    type Line = (String, String, Option<i32>, Option<i32>);

    /// (type, content, old_line_no, new_line_no) for every line of every hunk.
    fn lines(d: &GitDiff) -> Vec<Line> {
        d.hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| {
                (
                    l.r#type.clone(),
                    l.content.clone(),
                    l.old_line_no,
                    l.new_line_no,
                )
            })
            .collect()
    }

    fn line(t: &str, c: &str, old: Option<i32>, new: Option<i32>) -> Line {
        (t.to_string(), c.to_string(), old, new)
    }

    #[test]
    fn diffs_one_file_between_two_commits_with_line_numbers() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("one\ntwo\n\nthree\n"), "a");
        repo.commit("other.txt", Some("noise\n"), "unrelated");
        let b = repo.commit("f.txt", Some("one\nTWO\n\nthree\n"), "b");

        let d = diff(&repo, "f.txt", &a, &b).unwrap();
        assert_eq!(d.path, "f.txt");
        assert_eq!(d.hunks.len(), 1);
        let h = &d.hunks[0];
        assert_eq!(
            (h.old_start, h.old_count, h.new_start, h.new_count),
            (1, 4, 1, 4)
        );
        // The blank source line is a real context line (" "), and nothing else
        // is: no phantom context line from the output's trailing newline.
        assert_eq!(
            lines(&d),
            vec![
                line("context", "one", Some(1), Some(1)),
                line("delete", "two", Some(2), None),
                line("add", "TWO", None, Some(2)),
                line("context", "", Some(3), Some(3)),
                line("context", "three", Some(4), Some(4)),
            ]
        );
        assert!(d.truncated_from_bytes.is_none());
        assert!(d.status.is_none());
    }

    #[test]
    fn only_the_requested_file_is_diffed() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let b = repo.commit("other.txt", Some("changed\n"), "b");
        let d = diff(&repo, "f.txt", &a, &b).unwrap();
        assert!(d.hunks.is_empty(), "f.txt did not change between a and b");
    }

    #[test]
    fn identical_revisions_give_no_hunks() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let d = diff(&repo, "f.txt", &a, &a).unwrap();
        assert!(d.hunks.is_empty());
    }

    #[test]
    fn file_absent_at_the_older_revision_is_all_additions() {
        let repo = TempRepo::new();
        let root = repo.commit("seed.txt", Some("seed\n"), "root");
        let b = repo.commit("f.txt", Some("l1\nl2\n"), "add f");
        let d = diff(&repo, "f.txt", &root, &b).unwrap();
        assert_eq!(
            lines(&d),
            vec![
                line("add", "l1", None, Some(1)),
                line("add", "l2", None, Some(2)),
            ]
        );
        assert_eq!((d.hunks[0].old_start, d.hunks[0].old_count), (0, 0));
    }

    #[test]
    fn file_deleted_since_and_missing_from_the_working_tree_still_diffs() {
        let repo = TempRepo::new();
        let a = repo.commit("gone/f.txt", Some("bye\n"), "add");
        let b = repo.commit("gone/f.txt", None, "delete");
        // Its whole directory is gone too, so the path resolves through no
        // existing component below the repo root.
        std::fs::remove_dir(repo.path.join("gone")).unwrap();
        let d = diff(&repo, "gone/f.txt", &a, &b).unwrap();
        assert_eq!(lines(&d), vec![line("delete", "bye", Some(1), None)]);
    }

    #[test]
    fn accepts_short_hashes_and_refs() {
        let repo = TempRepo::new();
        repo.commit("f.txt", Some("1\n"), "a");
        repo.commit("f.txt", Some("2\n"), "b");
        let short = repo.git(&["rev-parse", "--short", "HEAD~1"]);
        let d = diff(&repo, "f.txt", &short, "HEAD").unwrap();
        assert_eq!(d.hunks.len(), 1);
    }

    #[test]
    fn refuses_a_revision_that_git_would_read_as_an_option() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        for (from, to) in [("--output=/tmp/pwn", a.as_str()), (a.as_str(), "-R")] {
            let err = diff(&repo, "f.txt", from, to).expect_err("refused");
            assert!(err.contains("invalid"), "{err}");
        }
        assert!(diff(&repo, "f.txt", "", &a)
            .expect_err("refused")
            .contains("empty"));
    }

    #[test]
    fn refuses_a_path_outside_the_repo() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        assert!(diff(&repo, "../escape.txt", &a, &a).is_err());
    }

    #[test]
    fn an_unknown_revision_is_an_error_not_an_empty_diff() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let err = diff(
            &repo,
            "f.txt",
            &a,
            "0000000000000000000000000000000000000bad",
        )
        .expect_err("refused");
        assert!(err.contains("unknown revision"), "{err}");
    }

    // ── Renames: resolved once, by `git_file_log`'s `--follow` walk ──

    /// `old.txt` edited twice, renamed to `new.txt`, edited again.
    /// Returns (a1, a2, renamed, b).
    fn renamed_history(repo: &TempRepo) -> (String, String, String, String) {
        let a1 = repo.commit("old.txt", Some("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n"), "a1");
        let a2 = repo.commit("old.txt", Some("1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n"), "a2");
        repo.git(&["mv", "old.txt", "new.txt"]);
        repo.git(&["commit", "-q", "-m", "rename"]);
        let renamed = repo.git(&["rev-parse", "HEAD"]);
        let b = repo.commit("new.txt", Some("1\nTWO\n3\n4\n5\n6\n7\n8\n9\nTEN\n"), "b");
        (a1, a2, renamed, b)
    }

    fn log(cwd: String, path: &str) -> Vec<FileLogEntry> {
        tauri::async_runtime::block_on(git_file_log(opened(cwd), path.to_string(), None)).unwrap()
    }

    /// What the viewer does: the two entries' names from the file log.
    fn compare(cwd: String, path: &str, from: &str, to: &str) -> GitDiff {
        let entries = log(cwd.clone(), path);
        let name = |h: &str| {
            entries
                .iter()
                .find(|e| e.hash_full == h)
                .and_then(|e| e.path.clone())
        };
        tauri::async_runtime::block_on(git_file_diff(
            opened(cwd),
            path.to_string(),
            from.to_string(),
            to.to_string(),
            name(from),
            name(to),
        ))
        .unwrap()
    }

    fn changed(d: &GitDiff) -> Vec<Line> {
        lines(d).into_iter().filter(|l| l.0 != "context").collect()
    }

    #[test]
    fn the_file_log_reports_the_name_at_each_commit() {
        let repo = TempRepo::new();
        let (a1, a2, renamed, b) = renamed_history(&repo);
        let names: Vec<(String, Option<String>)> = log(repo.cwd(), "new.txt")
            .into_iter()
            .map(|e| (e.hash_full, e.path))
            .collect();
        let s = |p: &str| Some(p.to_string());
        assert_eq!(
            names,
            vec![
                (b, s("new.txt")),
                (renamed, s("new.txt")),
                (a2, s("old.txt")),
                (a1, s("old.txt")),
            ]
        );
    }

    #[test]
    fn the_file_log_keeps_its_other_fields() {
        let repo = TempRepo::new();
        repo.commit(
            "f.txt",
            Some("x\n"),
            "subject line\n\nbody line one\nbody line two",
        );
        let e = &log(repo.cwd(), "f.txt")[0];
        assert_eq!(e.message, "subject line");
        assert_eq!(e.body, "body line one\nbody line two");
        assert_eq!(e.author, "Test");
        assert_eq!(e.hash_full.len(), 40);
        assert!(e.hash_full.starts_with(&e.hash));
    }

    #[test]
    fn the_file_log_pathspec_is_literal() {
        let repo = TempRepo::new();
        repo.commit("a1.txt", Some("decoy\n"), "decoy");
        repo.commit("a[1].txt", Some("real\n"), "real");
        let entries = log(repo.cwd(), "a[1].txt");
        assert_eq!(entries.len(), 1, "a glob would also match a1.txt");
        assert_eq!(entries[0].message, "real");
    }

    #[test]
    fn two_commits_both_before_a_rename_diff_the_old_name() {
        let repo = TempRepo::new();
        let (a1, a2, _, _) = renamed_history(&repo);
        let d = compare(repo.cwd(), "new.txt", &a1, &a2);
        assert_eq!(d.path, "new.txt");
        assert_eq!(
            changed(&d),
            vec![
                line("delete", "2", Some(2), None),
                line("add", "TWO", None, Some(2)),
            ]
        );
    }

    #[test]
    fn one_commit_on_each_side_of_a_rename_diffs_content_not_all_added() {
        let repo = TempRepo::new();
        let (a1, a2, renamed, b) = renamed_history(&repo);
        assert_eq!(
            changed(&compare(repo.cwd(), "new.txt", &a2, &b)),
            vec![
                line("delete", "10", Some(10), None),
                line("add", "TEN", None, Some(10)),
            ]
        );
        // A pure rename changes no line.
        assert!(compare(repo.cwd(), "new.txt", &a2, &renamed)
            .hunks
            .is_empty());
        // And both edits show across the whole span.
        assert_eq!(changed(&compare(repo.cwd(), "new.txt", &a1, &b)).len(), 4);
    }

    #[test]
    fn opened_from_a_subdirectory_names_resolve_from_the_repo_root() {
        let repo = TempRepo::new();
        let a1 = repo.commit("sub/old.txt", Some("1\n2\n3\n"), "a1");
        repo.git(&["mv", "sub/old.txt", "sub/new.txt"]);
        repo.git(&["commit", "-q", "-m", "rename"]);
        let b = repo.commit("sub/new.txt", Some("1\n2\nTHREE\n"), "b");
        let sub = format!("{}/sub", repo.cwd());
        // The log, run from `sub`, reports root-relative names.
        let names: Vec<Option<String>> = log(sub.clone(), "new.txt")
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(names.last().unwrap().as_deref(), Some("sub/old.txt"));
        assert_eq!(
            changed(&compare(sub.clone(), "new.txt", &a1, &b)),
            vec![
                line("delete", "3", Some(3), None),
                line("add", "THREE", None, Some(3)),
            ]
        );
        // Without names, `path` is taken relative to `sub` as well.
        let plain = tauri::async_runtime::block_on(git_file_diff(
            opened(sub),
            "new.txt".to_string(),
            "HEAD~1".to_string(),
            "HEAD".to_string(),
            None,
            None,
        ))
        .unwrap();
        assert_eq!(changed(&plain).len(), 2);
    }

    #[test]
    fn user_patch_config_does_not_change_the_diff() {
        let repo = TempRepo::new();
        let a = repo.commit("é t.txt", Some("1\n2\n"), "a");
        let b = repo.commit("é t.txt", Some("1\nTWO\n"), "b");
        let (r1, _, _, r2) = renamed_history(&repo);
        let run = || {
            (
                serde_json::to_value(diff(&repo, "é t.txt", &a, &b).unwrap()).unwrap(),
                serde_json::to_value(compare(repo.cwd(), "new.txt", &r1, &r2)).unwrap(),
            )
        };
        let clean = run();
        assert_eq!(clean.0["path"], "é t.txt");
        assert!(!clean.0["hunks"].as_array().unwrap().is_empty());
        assert!(!clean.1["hunks"].as_array().unwrap().is_empty());
        for (k, v) in crate::git::HOSTILE_PATCH_CONFIG {
            repo.git(&["config", k, v]);
        }
        assert_eq!(run(), clean);
    }

    #[test]
    fn refuses_a_directory() {
        let repo = TempRepo::new();
        let a = repo.commit("dir/f.txt", Some("x\n"), "a");
        let b = repo.commit("dir/f.txt", Some("y\n"), "b");
        let err = diff(&repo, "dir", &a, &b).expect_err("refused");
        assert!(err.contains("directory"), "{err}");
    }

    #[test]
    fn refuses_side_paths_outside_the_repo_or_at_its_root() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        for (from_path, to_path, needle) in [
            (Some("../x"), None, "fromPath"),
            (None, Some("."), "toPath must not be the repository root"),
        ] {
            let err = tauri::async_runtime::block_on(git_file_diff(
                opened(&repo.path),
                "f.txt".to_string(),
                a.clone(),
                a.clone(),
                from_path.map(str::to_string),
                to_path.map(str::to_string),
            ))
            .expect_err("refused");
            assert!(err.contains(needle), "{err}");
        }
    }

    #[test]
    fn parses_the_named_log_exactly_as_git_writes_it() {
        // git writes `\x1e`, NUL, one `\n`, the name, NUL. Only that one `\n`
        // is the separator: a name may start with its own, or hold a `\x1e`.
        let h = "a".repeat(40);
        for name in ["new.txt", "\nstarts-with-newline", "has\x1eseparator"] {
            let raw = format!(
                "\x01{h}\x1fabc\x1fA\x1f2024-01-01T00:00:00Z\x1fsubj\x1fbody\n\x1e\0\n{name}\0\x01{h}\x1fabc\x1fA\x1fd\x1fmerge\x1f\x1e\0"
            );
            let e = parse_file_log_named(&raw);
            assert_eq!(e.len(), 2, "{name:?}");
            assert_eq!(e[0].path.as_deref(), Some(name), "{name:?}");
            assert_eq!(e[0].body, "body");
            assert_eq!(e[1].path, None, "a merge lists no name");
        }
    }

    #[test]
    fn a_name_with_a_newline_and_a_separator_survives_log_and_diff() {
        let repo = TempRepo::new();
        let name = "\nodd\x1ename.txt";
        let a = repo.commit(name, Some("a\n"), "a");
        let b = repo.commit(name, Some("b\n"), "b");
        let entries = log(repo.cwd(), name);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.path.as_deref() == Some(name)));
        // The newline keeps it out of the batch request: looked up on its own.
        let d = compare(repo.cwd(), name, &a, &b);
        assert_eq!(
            lines(&d),
            vec![
                line("delete", "a", Some(1), None),
                line("add", "b", None, Some(1))
            ]
        );
    }

    #[test]
    fn diff_relative_config_does_not_make_log_names_cwd_relative() {
        let repo = TempRepo::new();
        let a = repo.commit("sub/old.txt", Some("1\n2\n"), "a");
        repo.git(&["mv", "sub/old.txt", "sub/new.txt"]);
        repo.git(&["commit", "-q", "-m", "rename"]);
        let b = repo.commit("sub/new.txt", Some("1\nTWO\n"), "b");
        repo.git(&["config", "diff.relative", "true"]);
        let sub = format!("{}/sub", repo.cwd());
        let names: Vec<Option<String>> = log(sub.clone(), "new.txt")
            .into_iter()
            .map(|e| e.path)
            .collect();
        let s = |p: &str| Some(p.to_string());
        assert_eq!(
            names,
            vec![s("sub/new.txt"), s("sub/new.txt"), s("sub/old.txt")]
        );
        assert_eq!(changed(&compare(sub, "new.txt", &a, &b)).len(), 2);
    }

    #[test]
    fn a_historical_name_under_a_dir_that_is_now_a_symlink_out_is_still_read() {
        // `assets/` held the file; it moved to the root and `assets` is now a
        // symlink pointing outside the repo. The old name is a path inside a
        // past commit, not on today's disk, so it must not be refused.
        let repo = TempRepo::new();
        let a = repo.commit("assets/logo.txt", Some("v1\n"), "a");
        repo.git(&["mv", "assets/logo.txt", "logo.txt"]);
        repo.git(&["commit", "-q", "-m", "move"]);
        let b = repo.commit("logo.txt", Some("v2\n"), "b");
        let outside = std::env::temp_dir().join(format!("gw-outside-{}", std::process::id()));
        std::fs::create_dir_all(&outside).unwrap();
        let _ = std::fs::remove_dir_all(repo.path.join("assets"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo.path.join("assets")).unwrap();
        let d = tauri::async_runtime::block_on(git_file_diff(
            opened(&repo.path),
            "logo.txt".to_string(),
            a,
            b,
            Some("assets/logo.txt".to_string()),
            Some("logo.txt".to_string()),
        ))
        .unwrap();
        let _ = std::fs::remove_dir_all(&outside);
        assert_eq!(
            lines(&d),
            vec![
                line("delete", "v1", Some(1), None),
                line("add", "v2", None, Some(1))
            ]
        );
    }

    #[test]
    fn side_paths_are_checked_lexically() {
        for (p, needle) in [
            ("", "must not be the repository root"),
            ("./", "must not be the repository root"),
            ("/etc/passwd", "relative to the repository root"),
            ("C:/x", "relative to the repository root"),
            ("a/../b", "`..`"),
            ("a\0b", "NUL"),
        ] {
            let err = historical_path("fromPath", p).expect_err(p);
            assert!(err.contains(needle), "{p:?}: {err}");
        }
        assert_eq!(historical_path("toPath", "./a//b/./c").unwrap(), "a/b/c");
    }

    #[test]
    fn a_file_absent_from_both_commits_is_an_error() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let b = repo.commit("f.txt", Some("y\n"), "b");
        let err = diff(&repo, "never.txt", &a, &b).expect_err("refused");
        assert!(
            err.contains("never.txt not found at either commit"),
            "{err}"
        );
    }

    #[test]
    fn a_control_character_in_a_revision_is_refused() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let err = diff(&repo, "f.txt", &format!("{a}\nHEAD"), &a).expect_err("refused");
        assert!(err.contains("invalid fromHash"), "{err}");
    }

    #[test]
    fn names_which_revision_is_unknown() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let err = diff(&repo, "f.txt", "nope", &a).expect_err("refused");
        assert_eq!(err, "unknown revision: nope");
        let err = diff(&repo, "f.txt", &a, "nada").expect_err("refused");
        assert_eq!(err, "unknown revision: nada");
    }

    #[test]
    fn batch_check_lines_parse() {
        assert_eq!(
            batch_check_line("abc123 blob 12"),
            Some(("abc123".to_string(), "blob".to_string()))
        );
        assert_eq!(batch_check_line("HEAD:x missing"), None);
        assert_eq!(batch_check_line("ab ambiguous"), None);
        assert_eq!(batch_check_line(""), None);
    }

    // ── Paths are literal, normalised, and never the repo root ──

    #[test]
    fn a_glob_character_in_the_name_is_not_a_pattern() {
        let repo = TempRepo::new();
        repo.commit("a1.txt", Some("decoy\n"), "decoy");
        let a = repo.commit("a[1].txt", Some("real\n"), "a");
        repo.commit("a1.txt", Some("decoy changed\n"), "decoy edit");
        let b = repo.commit("a[1].txt", Some("real changed\n"), "b");
        let d = diff(&repo, "a[1].txt", &a, &b).unwrap();
        assert_eq!(
            lines(&d),
            vec![
                line("delete", "real", Some(1), None),
                line("add", "real changed", None, Some(1)),
            ]
        );
    }

    #[test]
    fn a_colon_prefixed_name_is_not_pathspec_magic() {
        let repo = TempRepo::new();
        repo.commit("x.txt", Some("decoy\n"), "decoy");
        let a = repo.commit(":x.txt", Some("real\n"), "a");
        repo.commit("x.txt", Some("decoy changed\n"), "decoy edit");
        let b = repo.commit(":x.txt", Some("real changed\n"), "b");
        let d = diff(&repo, ":x.txt", &a, &b).unwrap();
        assert_eq!(
            lines(&d),
            vec![
                line("delete", "real", Some(1), None),
                line("add", "real changed", None, Some(1)),
            ]
        );
    }

    #[test]
    fn a_dot_slash_path_is_normalised_and_echoed_as_given() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let b = repo.commit("f.txt", Some("y\n"), "b");
        let d = diff(&repo, "./f.txt", &a, &b).unwrap();
        assert_eq!(d.path, "./f.txt");
        assert_eq!(d.hunks.len(), 1);
    }

    #[test]
    fn refuses_the_repository_root() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let b = repo.commit("f.txt", Some("y\n"), "b");
        let err = diff(&repo, ".", &a, &b).expect_err("refused");
        assert!(err.contains("repository root"), "{err}");
    }

    // ── User config must not change what is parsed ──

    #[test]
    fn ignores_external_diff_color_and_textconv_config() {
        let repo = TempRepo::new();
        repo.commit(".gitattributes", Some("*.txt diff=upper\n"), "attrs");
        let a = repo.commit("f.txt", Some("x\n"), "a");
        let b = repo.commit("f.txt", Some("y\n"), "b");
        // Each of these alone breaks or rewrites a plain `git diff`.
        repo.git(&["config", "diff.external", "false"]);
        repo.git(&["config", "color.ui", "always"]);
        repo.git(&["config", "diff.upper.textconv", "tr a-z A-Z"]);
        let d = diff(&repo, "f.txt", &a, &b).unwrap();
        assert_eq!(
            lines(&d),
            vec![
                line("delete", "x", Some(1), None),
                line("add", "y", None, Some(1)),
            ]
        );
    }

    #[test]
    fn serializes_to_the_shape_the_frontend_wrapper_reads() {
        let repo = TempRepo::new();
        let a = repo.commit("f.txt", Some("a\n"), "a");
        let b = repo.commit("f.txt", Some("b\n"), "b");
        let v = serde_json::to_value(diff(&repo, "f.txt", &a, &b).unwrap()).unwrap();
        let mut keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, vec!["hunks", "path"]);
        assert_eq!(v["hunks"][0]["old_start"], 1);
        let first = &v["hunks"][0]["lines"][0];
        assert_eq!(first["type"], "delete");
        assert_eq!(first["old_line_no"], 1);
        assert!(first["new_line_no"].is_null());
    }

    // ── Hunk lines that look like file headers, blank context lines ──
    //
    // A removed `-- x` is the diff line `--- x`, an added `++x` is `+++x`;
    // with `diff.suppressBlankEmpty=true` a blank context line is "". All of
    // them belong to the hunk, in the plain and the blob-to-blob form alike.

    const DASH_BEFORE: &str = "SELECT 1;\n-- x\n\nSELECT 2;\n--- x\nSELECT 3;\n";
    const DASH_AFTER: &str = "SELECT 1;\n++x\n\nSELECT 2;\n+++ y\nSELECT 3;\n";

    fn dash_lines() -> Vec<Line> {
        vec![
            line("context", "SELECT 1;", Some(1), Some(1)),
            line("delete", "-- x", Some(2), None),
            line("add", "++x", None, Some(2)),
            line("context", "", Some(3), Some(3)),
            line("context", "SELECT 2;", Some(4), Some(4)),
            line("delete", "--- x", Some(5), None),
            line("add", "+++ y", None, Some(5)),
            line("context", "SELECT 3;", Some(6), Some(6)),
        ]
    }

    #[test]
    fn keeps_dash_dash_and_plus_plus_lines_and_a_suppressed_blank_line() {
        for suppress in ["false", "true"] {
            let repo = TempRepo::new();
            repo.git(&["config", "diff.suppressBlankEmpty", suppress]);
            let a = repo.commit("q.sql", Some(DASH_BEFORE), "a");
            let b = repo.commit("q.sql", Some(DASH_AFTER), "b");
            let d = diff(&repo, "q.sql", &a, &b).unwrap();
            assert_eq!(d.hunks.len(), 1, "suppress={suppress}");
            assert_eq!(lines(&d), dash_lines(), "suppress={suppress}");
        }
    }

    #[test]
    fn keeps_dash_dash_and_plus_plus_lines_across_a_rename_blob_to_blob() {
        for suppress in ["false", "true"] {
            let repo = TempRepo::new();
            repo.git(&["config", "diff.suppressBlankEmpty", suppress]);
            let a = repo.commit("old.sql", Some(DASH_BEFORE), "a");
            repo.git(&["mv", "old.sql", "new.sql"]);
            repo.git(&["commit", "-q", "-m", "rename"]);
            let b = repo.commit("new.sql", Some(DASH_AFTER), "b");
            let d = tauri::async_runtime::block_on(git_file_diff(
                opened(&repo.path),
                "new.sql".to_string(),
                a,
                b,
                Some("old.sql".to_string()),
                Some("new.sql".to_string()),
            ))
            .unwrap();
            assert_eq!(d.hunks.len(), 1, "suppress={suppress}");
            assert_eq!(lines(&d), dash_lines(), "suppress={suppress}");
        }
    }
}

/// File names in the `diff --git` sections of `parse_multi_file_diff`: a name
/// holding ` b/` and names git C-quotes must come out exactly as git stores
/// them — the combined diff's fallback filter matches them by name.
#[cfg(test)]
mod multi_file_header_tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    fn names(diffs: &[GitDiff]) -> Vec<(String, Option<String>, Option<String>)> {
        diffs
            .iter()
            .map(|d| (d.path.clone(), d.old_path.clone(), d.status.clone()))
            .collect()
    }

    fn n(
        path: &str,
        old: Option<&str>,
        status: Option<&str>,
    ) -> (String, Option<String>, Option<String>) {
        (
            path.to_string(),
            old.map(str::to_string),
            status.map(str::to_string),
        )
    }

    #[test]
    fn parses_names_with_b_slash_quotes_and_escapes() {
        // `git show` output (core.quotePath=true, the default).
        let raw = concat!(
            "diff --git a/plan b/f.txt b/plan b/f.txt\n",
            "index d00491f..0cfbf08 100644\n",
            "--- a/plan b/f.txt\t\n",
            "+++ b/plan b/f.txt\t\n",
            "@@ -1 +1 @@\n",
            "-1\n",
            "+2\n",
            "diff --git a/sp ace b/x b/sp ace b/x\n",
            "new file mode 100644\n",
            "index 0000000..e69de29\n",
            "diff --git \"a/we\\\"ird.txt\" \"b/we\\\"ird.txt\"\n",
            "deleted file mode 100644\n",
            "index 587be6b..0000000\n",
            "--- \"a/we\\\"ird.txt\"\n",
            "+++ /dev/null\n",
            "@@ -1 +0,0 @@\n",
            "-x\n",
            "diff --git \"a/back\\\\slash.txt\" \"b/ta\\tb.txt\"\n",
            "similarity index 100%\n",
            "rename from \"back\\\\slash.txt\"\n",
            "rename to \"ta\\tb.txt\"\n",
            "diff --git \"a/\\303\\251.txt\" \"b/\\303\\251.txt\"\n",
            "index 587be6b..b77b4eb 100644\n",
            "--- \"a/\\303\\251.txt\"\n",
            "+++ \"b/\\303\\251.txt\"\n",
            "@@ -1 +1,2 @@\n",
            " x\n",
            "+y\n",
            "diff --git \"a/sp \\\"q\\\" b/x\" \"b/sp \\\"q\\\" b/x\"\n",
            "new file mode 100644\n",
            "index 0000000..587be6b\n",
            "--- /dev/null\n",
            "+++ \"b/sp \\\"q\\\" b/x\"\t\n",
            "@@ -0,0 +1 @@\n",
            "+x\n",
        );
        let diffs = parse_multi_file_diff(raw);
        assert_eq!(
            names(&diffs),
            vec![
                n("plan b/f.txt", None, None),
                n("sp ace b/x", None, Some("added")),
                n("we\"ird.txt", None, Some("deleted")),
                n("ta\tb.txt", Some("back\\slash.txt"), Some("renamed")),
                n("é.txt", None, None),
                n("sp \"q\" b/x", None, Some("added")),
            ]
        );
        assert_eq!(diffs[0].hunks.len(), 1);
        assert_eq!(diffs[4].hunks.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn git_show_names_files_exactly() {
        let repo = TempRepo::new();
        repo.write("plan b/f.txt", "1\n");
        repo.write("we\"ird.txt", "w\n");
        repo.write("back\\slash.txt", "b\n");
        repo.write("ta\tb.txt", "t\n");
        repo.write("é.txt", "e\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "base"]);
        repo.write("plan b/f.txt", "2\n");
        repo.write("we\"ird.txt", "w2\n");
        repo.write("back\\slash.txt", "b2\n");
        repo.write("ta\tb.txt", "t2\n");
        repo.write("é.txt", "e2\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "edit"]);

        let diffs =
            tauri::async_runtime::block_on(git_show(opened(&repo.path), "HEAD".to_string()))
                .expect("git show");
        let mut paths: Vec<&str> = diffs.iter().map(|d| d.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            [
                "back\\slash.txt",
                "plan b/f.txt",
                "ta\tb.txt",
                "we\"ird.txt",
                "é.txt"
            ]
        );
        assert!(diffs.iter().all(|d| d.hunks.len() == 1));
    }

    /// User config that changes how git prints a patch must not change what
    /// `git_show` returns.
    #[test]
    fn git_show_ignores_user_patch_config() {
        let repo = TempRepo::new();
        repo.write("é t.txt", "1\n");
        repo.write("plain.txt", "a\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "base"]);
        repo.write("é t.txt", "2\n");
        repo.write("plain.txt", "b\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "edit"]);
        let show_rev = |rev: &str| {
            tauri::async_runtime::block_on(git_show(opened(&repo.path), rev.to_string()))
                .expect("git show")
        };
        let show = || show_rev("HEAD");
        let root = repo.git(&["rev-list", "--max-parents=0", "HEAD"]);
        let clean_root = serde_json::to_value(show_rev(root.trim())).unwrap();
        assert!(!clean_root.as_array().unwrap().is_empty());
        let clean = serde_json::to_value(show()).unwrap();
        for (k, v) in crate::git::HOSTILE_PATCH_CONFIG {
            repo.git(&["config", k, v]);
        }
        repo.write(".git/info/attributes", "*.txt diff=upper\n");
        repo.git(&["config", "diff.upper.textconv", "tr a-z A-Z <"]);
        let hostile = serde_json::to_value(show()).unwrap();
        assert_eq!(hostile, clean);
        assert_eq!(
            serde_json::to_value(show_rev(root.trim())).unwrap(),
            clean_root
        );
        let paths: Vec<&str> = clean
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, ["plain.txt", "é t.txt"]);
    }

    /// A merge commit shows its first-parent diff whatever `log.diffMerges`
    /// says (`combined` would print `diff --cc`, `off` nothing).
    #[test]
    fn git_show_of_a_merge_ignores_log_diff_merges() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "base"]);
        repo.git(&["checkout", "-q", "-b", "side"]);
        repo.write("b.txt", "side\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "side"]);
        repo.git(&["checkout", "-q", "-"]);
        repo.write("a.txt", "2\n");
        repo.git(&["commit", "-q", "-am", "main"]);
        repo.git(&["merge", "-q", "--no-ff", "-m", "merge", "side"]);
        let show = || {
            tauri::async_runtime::block_on(git_show(opened(&repo.path), "HEAD".to_string()))
                .expect("git show")
        };
        let clean = show();
        assert_eq!(
            clean.iter().map(|d| d.path.as_str()).collect::<Vec<_>>(),
            ["b.txt"]
        );
        for mode in ["combined", "dense-combined", "off", "separate"] {
            repo.git(&["config", "log.diffMerges", mode]);
            assert_eq!(
                serde_json::to_value(show()).unwrap(),
                serde_json::to_value(&clean).unwrap(),
                "log.diffMerges={mode}"
            );
        }
    }

    #[test]
    fn git_show_refuses_an_option_as_hash() {
        let repo = TempRepo::new();
        repo.write("f.txt", "1\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "base"]);
        let err = tauri::async_runtime::block_on(git_show(
            opened(&repo.path),
            "--output=/tmp/gitwand-pwn".to_string(),
        ))
        .expect_err("refused");
        assert!(err.contains("invalid"), "{err}");
    }
}
