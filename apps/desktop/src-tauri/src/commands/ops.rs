use super::identity::{identity_args, CommitIdentity};
use crate::git::*;
use crate::repo_registry::{RepoDir, UNTRACKED};
use crate::types::*;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Take a Time Machine snapshot before a destructive operation (v3.8).
///
/// Best-effort by design: a snapshot failure must never block the operation
/// the user actually asked for, so errors are logged and swallowed. Called
/// from inside commands that already hold the `repo_lock` write guard, which
/// is why it uses the lock-free `*_inner` function rather than the
/// `snapshot_create` command.
///
/// `enabled` carries the frontend's `snapshotsEnabled` setting. `None` means
/// "no opinion" and snapshots; only an explicit `Some(false)` opts out. App
/// settings live in exactly one place (the frontend), as everywhere else in
/// this codebase, so Rust never reads them itself.
pub(crate) fn snapshot_before(
    cwd: &str,
    enabled: Option<bool>,
    kind: &str,
    label: &str,
) -> Option<crate::git::snapshot::SnapshotMeta> {
    if enabled == Some(false) {
        return None;
    }
    match crate::git::snapshot::create_snapshot_inner(cwd, kind, label) {
        Ok(meta) => meta,
        Err(e) => {
            eprintln!("[snapshots] failed to snapshot before {}: {}", kind, e);
            None
        }
    }
}

// ─── Git stage / unstage ─────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_stage(cwd: RepoDir, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let _repo = repo_lock::write(cwd.as_str());
    let mut cmd = git_literal_cmd();
    cmd.arg("add").arg("--").current_dir(cwd.as_str());
    for p in &paths {
        cmd.arg(p);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run git add: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git add failed: {}", stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_unstage(cwd: RepoDir, paths: Vec<String>) -> Result<(), String> {
    // Without a name, `git reset` unstages everything.
    if paths.is_empty() {
        return Ok(());
    }
    let _repo = repo_lock::write(cwd.as_str());
    let mut cmd = git_literal_cmd();
    cmd.arg("reset")
        .arg("HEAD")
        .arg("--")
        .current_dir(cwd.as_str());
    for p in &paths {
        cmd.arg(p);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run git reset: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git reset failed: {}", stderr));
    }
    Ok(())
}

/// Refuse a patch that would write U+FFFD to the index. The diff the UI works
/// on is text: a byte that is not UTF-8 (a Latin-1 accent) is shown as U+FFFD,
/// and git would store that character instead of the byte. `written` is the
/// sign of the lines that get written: `+`, or `-` for a patch applied in
/// reverse. (A lossy line on the other side only makes git refuse the patch.)
fn refuse_lossy_patch(patch: &str, written: char) -> Result<(), String> {
    if patch
        .lines()
        .any(|l| l.starts_with(written) && l.contains('\u{FFFD}'))
    {
        return Err(
            "The selection has characters that are not valid UTF-8, and staging part of the file \
             would alter them. Stage or unstage the whole file instead."
                .to_string(),
        );
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stage_patch(cwd: RepoDir, patch: String) -> Result<(), String> {
    refuse_lossy_patch(&patch, '+')?;
    let _repo = repo_lock::write(cwd.as_str());
    let mut cmd = git_cmd();
    cmd.args([
        "apply",
        "--cached",
        "--unidiff-zero",
        "--whitespace=nowarn",
        "-",
    ])
    .current_dir(cwd.as_str())
    .stdin(std::process::Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run git apply: {}", e))?;
    if let Some(ref mut stdin) = child.stdin {
        use std::io::Write;
        stdin
            .write_all(patch.as_bytes())
            .map_err(|e| format!("Failed to write patch: {}", e))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for git apply: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git apply failed: {}", stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_unstage_patch(cwd: RepoDir, patch: String) -> Result<(), String> {
    refuse_lossy_patch(&patch, '-')?;
    let _repo = repo_lock::write(cwd.as_str());
    let mut cmd = git_cmd();
    cmd.args([
        "apply",
        "--cached",
        "--reverse",
        "--unidiff-zero",
        "--whitespace=nowarn",
        "-",
    ])
    .current_dir(cwd.as_str())
    .stdin(std::process::Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run git apply: {}", e))?;
    if let Some(ref mut stdin) = child.stdin {
        use std::io::Write;
        stdin
            .write_all(patch.as_bytes())
            .map_err(|e| format!("Failed to write patch: {}", e))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for git apply: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git apply --reverse failed: {}", stderr));
    }
    Ok(())
}

// ─── Git commit ──────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_commit(
    cwd: RepoDir,
    message: String,
    identity: Option<CommitIdentity>,
) -> Result<String, String> {
    let identity = identity_args(identity.as_ref())?;
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(["commit", "-m", &message])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git commit: {}", e))?;
    record_cmd(
        &format!("git commit -m {:?}", message),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git commit failed: {}", stderr));
    }

    // Return the new commit hash
    let log_output = git_cmd()
        .args(["rev-parse", "--short", "HEAD"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to get commit hash: {}", e))?;

    let hash = String::from_utf8_lossy(&log_output.stdout)
        .trim()
        .to_string();
    Ok(hash)
}

#[tauri::command]
pub(crate) async fn git_amend_commit(
    cwd: RepoDir,
    message: String,
    identity: Option<CommitIdentity>,
) -> Result<String, String> {
    let identity = identity_args(identity.as_ref())?;
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(["commit", "--amend", "-m", &message])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git commit --amend: {}", e))?;
    record_cmd(
        &format!("git commit --amend -m {:?}", message),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git commit --amend failed: {}", stderr));
    }

    let log_output = git_cmd()
        .args(["rev-parse", "--short", "HEAD"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to get commit hash: {}", e))?;

    let hash = String::from_utf8_lossy(&log_output.stdout)
        .trim()
        .to_string();
    Ok(hash)
}

#[tauri::command]
pub(crate) async fn git_split_commit(
    cwd: RepoDir,
    first_patch: String,
    first_message: String,
    second_message: String,
    identity: Option<CommitIdentity>,
) -> Result<GitSplitCommitResult, String> {
    refuse_lossy_patch(&first_patch, '+')?;
    let identity = identity_args(identity.as_ref())?;

    // Step 1: save original HEAD SHA for rollback
    let original_sha = {
        let output = git_cmd()
            .args(["rev-parse", "HEAD"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read HEAD: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git rev-parse HEAD failed: {}", stderr));
        }
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };

    // Helper: rollback on failure. Best-effort — we surface the original error.
    let rollback = |cwd: &str, sha: &str| {
        let _ = git_cmd()
            .args(["reset", "--hard", sha])
            .current_dir(cwd)
            .output();
    };

    // Precondition: working tree must be clean. Otherwise reset --mixed HEAD^
    // would blend unstaged changes with the commit being split.
    {
        let output = git_cmd()
            .args(["status", "--porcelain"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read status: {}", e))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !stdout.trim().is_empty() {
            return Err("Working tree must be clean before splitting a commit — \
                 commit, stash, or discard your changes first."
                .to_string());
        }
    }

    // Precondition: HEAD must be a non-merge commit. `git reset --mixed HEAD^`
    // on a merge would silently follow the first-parent only and drop the
    // second parent from history — flattening the merge. Refuse outright.
    {
        let output = git_cmd()
            .args(["rev-list", "--parents", "-n", "1", "HEAD"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read HEAD parents: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git rev-list failed: {}", stderr));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        // Output format: "<sha> <parent1> [<parent2> …]" — one commit per line.
        let tokens: Vec<&str> = stdout.split_whitespace().collect();
        let parent_count = tokens.len().saturating_sub(1);
        if parent_count == 0 {
            return Err(
                "Cannot split the root commit — it has no parent to reset onto.".to_string(),
            );
        }
        if parent_count > 1 {
            return Err(
                "Cannot split a merge commit — splitting would flatten the merge \
                 and drop one of its parents from history."
                    .to_string(),
            );
        }
    }

    // Both halves stay by the author of the commit, at its date: whoever splits
    // it is their committer, as for an amend or a rebase.
    let author = {
        let output = git_cmd()
            .args([
                "show",
                "-s",
                "--no-show-signature",
                "--date=raw",
                "--format=%an%x00%ae%x00%ad",
                "HEAD",
            ])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read the commit's author: {}", e))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut fields = stdout.trim_end().splitn(3, '\0');
        match (fields.next(), fields.next(), fields.next()) {
            (Some(name), Some(email), Some(date)) if output.status.success() => [
                ("GIT_AUTHOR_NAME", name.to_string()),
                ("GIT_AUTHOR_EMAIL", email.to_string()),
                ("GIT_AUTHOR_DATE", format!("@{date}")),
            ],
            _ => return Err("Failed to read the commit's author".to_string()),
        }
    };

    // Step 2: reset --mixed HEAD^ — changes from the commit become unstaged
    {
        let output = git_cmd()
            .args(["reset", "--mixed", "HEAD^"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to run git reset: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "git reset --mixed HEAD^ failed (does the commit have a parent?): {}",
                stderr
            ));
        }
    }

    // Step 3: stage the first patch (selected hunks)
    {
        let mut cmd = git_cmd();
        cmd.args([
            "apply",
            "--cached",
            "--unidiff-zero",
            "--whitespace=nowarn",
            "-",
        ])
        .current_dir(cwd.as_str())
        .stdin(std::process::Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                rollback(cwd.as_str(), &original_sha);
                return Err(format!("Failed to run git apply: {}", e));
            }
        };
        if let Some(ref mut stdin) = child.stdin {
            use std::io::Write;
            if let Err(e) = stdin.write_all(first_patch.as_bytes()) {
                rollback(cwd.as_str(), &original_sha);
                return Err(format!("Failed to write patch: {}", e));
            }
        }
        let output = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                rollback(cwd.as_str(), &original_sha);
                return Err(format!("Failed to wait for git apply: {}", e));
            }
        };
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            rollback(cwd.as_str(), &original_sha);
            return Err(format!(
                "git apply failed while staging first patch: {}",
                stderr
            ));
        }
    }

    // Step 4: create commit A
    let first_hash = {
        let output = git_cmd()
            .args(&identity)
            .args(["commit", "-m", &first_message])
            .envs(author.clone())
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| {
                rollback(cwd.as_str(), &original_sha);
                format!("Failed to run git commit (first): {}", e)
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            rollback(cwd.as_str(), &original_sha);
            return Err(format!("git commit failed (first): {}", stderr));
        }
        let hash_output = git_cmd()
            .args(["rev-parse", "--short", "HEAD"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read first hash: {}", e))?;
        String::from_utf8_lossy(&hash_output.stdout)
            .trim()
            .to_string()
    };

    // Step 5: stage everything remaining (working tree ↔ index = inverse of first_patch)
    {
        let output = git_cmd()
            .args(["add", "-A", "."])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| {
                rollback(cwd.as_str(), &original_sha);
                format!("Failed to run git add: {}", e)
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            rollback(cwd.as_str(), &original_sha);
            return Err(format!("git add -A failed: {}", stderr));
        }
    }

    // Step 6: create commit B with the remaining hunks
    let second_hash = {
        let output = git_cmd()
            .args(&identity)
            .args(["commit", "-m", &second_message])
            .envs(author.clone())
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| {
                rollback(cwd.as_str(), &original_sha);
                format!("Failed to run git commit (second): {}", e)
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            rollback(cwd.as_str(), &original_sha);
            return Err(format!("git commit failed (second): {}", stderr));
        }
        let hash_output = git_cmd()
            .args(["rev-parse", "--short", "HEAD"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read second hash: {}", e))?;
        String::from_utf8_lossy(&hash_output.stdout)
            .trim()
            .to_string()
    };

    Ok(GitSplitCommitResult {
        first_hash,
        second_hash,
    })
}

// ─── Git push / pull / merge ─────────────────────────────────

/// Build `--force-with-lease=refs/heads/<branch>:<sha>`: the push is refused
/// unless the remote branch still sits exactly on `sha`. Both parts are
/// validated — the sha must be a full hex object name, the branch free of
/// characters git forbids in ref names (and of a leading `-`).
fn force_with_lease_arg(branch: &str, sha: &str) -> Result<String, String> {
    let sha_ok = matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit());
    if !sha_ok {
        return Err("invalid lease sha".to_string());
    }
    let branch_ok = !branch.is_empty()
        && !branch.starts_with('-')
        && !branch.starts_with('/')
        && !branch.ends_with('/')
        && !branch.ends_with('.')
        && !branch.contains("..")
        && !branch.contains("//")
        && !branch.contains("@{")
        && !branch
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c));
    if !branch_ok {
        return Err("invalid lease branch".to_string());
    }
    Ok(format!("--force-with-lease=refs/heads/{}:{}", branch, sha))
}

/// The checked-out branch's name (without `refs/heads/`); `None` on a
/// detached HEAD. Not `--short`, which prints `heads/<b>` when a tag shares
/// the name.
fn head_branch(cwd: &str) -> Option<String> {
    let out = git_cmd()
        .args(["symbolic-ref", "-q", "HEAD"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .strip_prefix("refs/heads/")
        .filter(|b| !b.is_empty())
        .map(str::to_string)
}

/// Refusal when a force push's destination cannot be read.
const UNMAPPED_PUSH_DEST: &str = "force push refused: the remote branch this push updates \
     cannot be read (a custom fetch refspec), so it cannot be leased; force push from a terminal";

/// `--force-if-includes` landed in git 2.30.
fn supports_force_if_includes(v: Option<(u32, u32)>) -> bool {
    matches!(v, Some(v) if v >= (2, 30))
}

/// Where a plain `git push` from a branch goes.
#[derive(Debug, PartialEq, Eq)]
enum PushDest {
    /// git names no destination (no push remote, nothing to push to yet).
    None,
    /// The remote branch it updates, e.g. `topic` for a local `feature`
    /// tracking `origin/topic` under `push.default=upstream`.
    Branch(String),
    /// git names one, but its tracking ref does not spell the remote branch
    /// (a non-default fetch refspec): the remote branch cannot be read.
    Unmapped,
}

/// Read from `%(push)`, the remote-tracking ref of the push destination
/// (`refs/remotes/origin/topic`), mapped back through the remote's fetch
/// refspecs (`remote_branch_of`); `%(push:remoteref)` stays empty without an
/// explicit push refspec.
fn push_destination(cwd: &str, branch: &str) -> PushDest {
    let refname = format!("refs/heads/{branch}");
    // A for-each-ref pattern also matches `refs/heads/<branch>/…`: keep the
    // exact ref's line only. Ref and remote names hold no space.
    let Ok(out) = git_cmd()
        .args([
            "for-each-ref",
            "--format=%(refname) %(push:remotename) %(push)",
            &refname,
        ])
        .current_dir(cwd)
        .output()
    else {
        return PushDest::None;
    };
    if !out.status.success() {
        return PushDest::None;
    }
    let prefix = format!("{refname} ");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let Some(rest) = stdout.lines().find_map(|l| l.strip_prefix(&prefix)) else {
        return PushDest::None;
    };
    let Some((remote, tracking)) = rest.split_once(' ') else {
        return PushDest::None;
    };
    if tracking.is_empty() {
        return PushDest::None;
    }
    if remote.is_empty() || remote.starts_with('-') {
        return PushDest::Unmapped;
    }
    let key = format!("remote.{remote}.fetch");
    let refspecs = git_cmd()
        .args(["config", "--get-all", &key])
        .current_dir(cwd)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    match remote_branch_of(&refspecs, tracking) {
        Some(name) => PushDest::Branch(name),
        None => PushDest::Unmapped,
    }
}

/// The remote branch whose remote-tracking ref is `tracking`, read back
/// through the remote's fetch refspecs (`remote.<r>.fetch`, one per line):
/// the default `+refs/heads/*:refs/remotes/origin/*`, a single-branch clone's
/// `+refs/heads/main:refs/remotes/origin/main`, or a custom
/// `refs/heads/*:refs/remotes/origin/heads/*`. git has no command for this
/// reverse mapping. `None` when no refspec maps a branch onto `tracking`.
fn remote_branch_of(refspecs: &str, tracking: &str) -> Option<String> {
    // A negative refspec (`^refs/heads/wip`, `^refs/heads/tmp-*`) excludes
    // the branch: git never fetches it, so a tracking ref by that name is
    // stale, never the remote's tip.
    let excluded = |full: &str| {
        refspecs.lines().any(|l| {
            let Some(neg) = l.trim().strip_prefix('^') else {
                return false;
            };
            match neg.split_once('*') {
                Some((pre, suf)) => {
                    full.len() >= pre.len() + suf.len()
                        && full.starts_with(pre)
                        && full.ends_with(suf)
                }
                None => neg == full,
            }
        })
    };
    let name = refspecs.lines().find_map(|line| {
        let spec = line.trim().trim_start_matches('+');
        if spec.starts_with('^') {
            return None; // a negative refspec maps nothing
        }
        let (src, dst) = spec.split_once(':')?;
        let full = match (src.split_once('*'), dst.split_once('*')) {
            (Some((src_pre, src_suf)), Some((dst_pre, dst_suf))) => {
                let mid = tracking.strip_prefix(dst_pre)?.strip_suffix(dst_suf)?;
                format!("{src_pre}{mid}{src_suf}")
            }
            (None, None) if dst == tracking => src.to_string(),
            _ => return None,
        };
        (!excluded(&full)).then_some(full)
    })?;
    name.strip_prefix("refs/heads/")
        .filter(|b| !b.is_empty())
        .map(str::to_string)
}

#[tauri::command]
pub(crate) async fn git_push(
    cwd: RepoDir,
    set_upstream: Option<bool>,
    force: Option<bool>,
    lease_branch: Option<String>,
    lease_sha: Option<String>,
) -> Result<GitPushPullResult, String> {
    // Explicit lease (branch + the remote tip the user was shown). Validated
    // before anything runs: a malformed value must never degrade into a bare
    // `--force-with-lease`, which trusts whatever the last fetch brought in.
    match (lease_branch.as_deref(), lease_sha.as_deref()) {
        (None, None) => {}
        (Some(branch), Some(sha)) => {
            force_with_lease_arg(branch, sha)?;
        }
        _ => return Err("lease_branch and lease_sha must be given together".to_string()),
    }
    // Push guard: network-bound, touches only refs (not the index/worktree),
    // so it stays concurrent with reads — but it must not overlap a writer
    // (checkout/pull/rebase) mutating the refs it publishes, nor another push
    // to the same repo (concurrent first-publish create → "reference already
    // exists"). See `repo_lock::push`.
    let _repo = repo_lock::push(cwd.as_str());
    // The lease names the branch the push actually updates on the remote,
    // which `push.default=upstream` can name differently from the local one.
    let lease_arg = match (lease_branch.as_deref(), lease_sha.as_deref()) {
        // A lease only means something on a force push (as in the dev-server).
        _ if !force.unwrap_or(false) => None,
        // A publish pushes `HEAD` to origin under the local name.
        (Some(branch), Some(sha)) if set_upstream.unwrap_or(false) => {
            Some(force_with_lease_arg(branch, sha)?)
        }
        (Some(branch), Some(sha)) => Some(force_with_lease_arg(
            &match push_destination(cwd.as_str(), branch) {
                PushDest::Branch(dest) => dest,
                PushDest::None => branch.to_string(),
                // Leasing the local name would lease nothing: git pushes the
                // other ref without force and refuses it as non-fast-forward.
                PushDest::Unmapped => return Err(UNMAPPED_PUSH_DEST.to_string()),
            },
            sha,
        )?),
        _ => None,
    };
    let mut args: Vec<&str> = vec!["push"];
    if set_upstream.unwrap_or(false) {
        args.extend(["--set-upstream", "origin", "HEAD"]);
    }
    if force.unwrap_or(false) {
        match lease_arg.as_deref() {
            Some(lease) => args.push(lease),
            None => {
                // A bare lease only compares with the remote-tracking ref,
                // which the background fetch keeps current: alone it would
                // overwrite a commit someone pushed since the user's last
                // pull. `--force-if-includes` also requires that tip to have
                // been part of the local branch at some point (its reflog).
                //
                // The app passes an explicit lease whenever it can read the
                // push destination; this path is the fallback. git checks the
                // reflog of the local branch *named like the destination*, so
                // a branch pushed under another name (`push.default=upstream`)
                // would always be refused: no `--force-if-includes` there.
                args.push("--force-with-lease");
                let renamed = match head_branch(cwd.as_str())
                    .map(|b| (push_destination(cwd.as_str(), &b), b))
                {
                    Some((PushDest::Branch(d), b)) => d != b,
                    // A destination git names but whose branch cannot be
                    // read: neither the reflog check nor a lease can be
                    // trusted, so no force push at all.
                    Some((PushDest::Unmapped, _)) => return Err(UNMAPPED_PUSH_DEST.to_string()),
                    _ => false,
                };
                let if_includes = supports_force_if_includes(crate::stack::guard::git_version());
                if renamed {
                    // `push.useForceIfIncludes=true` would turn it back on.
                    if if_includes {
                        args.push("--no-force-if-includes");
                    }
                    eprintln!(
                        "[git_push] pushed under another name: no --force-if-includes, \
                         the force push only checks the last fetched remote tip"
                    );
                } else if if_includes {
                    args.push("--force-if-includes");
                } else {
                    eprintln!(
                        "[git_push] git < 2.30: no --force-if-includes, the force push \
                         only checks the last fetched remote tip"
                    );
                }
            }
        }
    }
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git push: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();

    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() {
            let trimmed_out = stdout.trim();
            if trimmed_out.is_empty() {
                stderr.trim().to_string()
            } else {
                trimmed_out.to_string()
            }
        } else {
            stderr.trim().to_string()
        },
        conflicts: None,
        refs_changed: None,
    })
}

/// Force-push one local branch to its configured upstream, guarded by the
/// remote tip the user was shown (`lease_sha`). The branch need not be checked
/// out: the refspec names it explicitly. Used after a restack, which rewrites
/// branches that sit below the one checked out.
#[tauri::command]
pub(crate) async fn git_push_branch(
    cwd: RepoDir,
    branch: String,
    lease_sha: String,
) -> Result<GitPushPullResult, String> {
    crate::stack::meta::validate_branch_name(&branch)?;
    let lease_for = |remote_branch: &str| force_with_lease_arg(remote_branch, &lease_sha);
    // Same guard as `git_push`: refs only, so concurrent with reads, but
    // serialized against writers and other pushes.
    let _repo = repo_lock::push(cwd.as_str());
    let config = |var: &str| -> Result<Option<String>, String> {
        let key = format!("branch.{branch}.{var}");
        let out = git_cmd()
            .args(["config", "--get", &key])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to read {key}: {e}"))?;
        match out.status.code() {
            Some(0) => Ok(
                Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
                    .filter(|v| !v.is_empty()),
            ),
            // Exit 1: the key is not set. Anything else is a failure we
            // cannot evaluate, which must not read as "no upstream".
            Some(1) => Ok(None),
            _ => Err(format!(
                "git config {key}: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )),
        }
    };
    let (Some(remote), Some(merge)) = (config("remote")?, config("merge")?) else {
        return Err(format!("{branch} has no upstream"));
    };
    if remote.starts_with('-') {
        return Err(format!("invalid remote: {remote}"));
    }
    let Some(remote_branch) = merge.strip_prefix("refs/heads/").map(str::to_string) else {
        return Err(format!("{branch} has no upstream branch under refs/heads/"));
    };
    // C-1: a layer tracking a local branch or another-named remote branch
    // would be force-pushed onto that branch.
    if let Some(block) = crate::stack::restack::push_block(&branch, &remote, &merge) {
        return Err(block);
    }
    let lease = lease_for(&remote_branch)?;
    let refspec = format!("refs/heads/{branch}:refs/heads/{remote_branch}");
    let args = ["push", lease.as_str(), remote.as_str(), refspec.as_str()];
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git push: {}", e))?;
    record_cmd(
        "git push (branch)",
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() && !stdout.is_empty() {
            stdout
        } else {
            stderr
        },
        conflicts: None,
        refs_changed: None,
    })
}

/// Fetch from remote, streaming `git fetch --progress`'s stderr over
/// `on_progress` (v3.10.0). Reuses `CloneProgress`/`parse_clone_progress`
/// from the clone path rather than a second shape — see the doc comment on
/// `CloneProgress`. Callers that don't need live updates (the background
/// poller) pass a `Channel` whose `onmessage` handler is a no-op; either way
/// the fetch itself still runs and returns the same `GitPushPullResult`.
///
/// stdout is discarded (`Stdio::null()`), mirroring `git_clone`: `git fetch`
/// writes its summary to stderr, not stdout, and piping both without
/// draining them concurrently risks a deadlock once stderr's OS pipe buffer
/// fills with progress lines.
#[tauri::command]
pub(crate) async fn git_fetch(
    cwd: RepoDir,
    on_progress: tauri::ipc::Channel<CloneProgress>,
    remote: Option<String>,
) -> Result<GitPushPullResult, String> {
    // `remote`: fetch that one (a force push's push remote) instead of the
    // default.
    if let Some(remote) = &remote {
        listed_remote(cwd.as_str(), remote)?;
    }
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();

    let refs_before = crate::git::libgit2::ref_fingerprint(cwd.as_str());
    let mut child = git_cmd()
        .args(["fetch", "--prune", "--progress"])
        .args(remote.as_deref())
        .current_dir(cwd.as_str())
        .stderr(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to run git fetch: {}", e))?;

    let all_stderr = if let Some(mut stderr) = child.stderr.take() {
        stream_progress(&mut stderr, &on_progress)
    } else {
        Vec::new()
    };

    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for git fetch: {}", e))?;
    record_cmd(
        "git fetch --prune --progress",
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        status.code().unwrap_or(-1),
    );

    let stderr = String::from_utf8_lossy(&all_stderr).to_string();

    if status.success() {
        let _ = on_progress.send(CloneProgress {
            stage: "done".into(),
            percent: 100.0,
            message: "Fetch complete".to_string(),
        });
    }

    // Whether the fetch moved any ref, so the caller only forces a full log
    // reload when it did (#287).
    let refs_changed = match (
        refs_before,
        crate::git::libgit2::ref_fingerprint(cwd.as_str()),
    ) {
        (Some(before), Some(after)) => Some(before != after),
        _ => None,
    };

    Ok(GitPushPullResult {
        success: status.success(),
        message: if status.success() {
            String::new()
        } else {
            stderr.trim().to_string()
        },
        conflicts: None,
        refs_changed,
    })
}

#[tauri::command]
pub(crate) async fn git_merge(
    cwd: RepoDir,
    branch: String,
    no_ff: Option<bool>,
    identity: Option<CommitIdentity>,
) -> Result<GitPushPullResult, String> {
    check_revision(&branch)?;
    let identity = identity_args(identity.as_ref())?;
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let mut args: Vec<&str> = vec!["merge", &branch];
    if no_ff.unwrap_or(false) {
        // --no-ff always creates a merge commit, which otherwise opens an
        // editor for the commit message; --no-edit keeps it non-interactive.
        args.push("--no-ff");
        args.push("--no-edit");
    }
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git merge: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let combined = format!("{}{}", stderr, stdout);
    let is_conflict = combined.contains("CONFLICT") || combined.contains("Automatic merge failed");

    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() {
            stdout.trim().to_string()
        } else if is_conflict {
            "Merge conflicts detected".to_string()
        } else {
            stderr.trim().to_string()
        },
        conflicts: if is_conflict { Some(true) } else { None },
        refs_changed: None,
    })
}

#[tauri::command]
pub(crate) async fn git_pull(
    cwd: RepoDir,
    strategy: String,
    autostash: Option<bool>,
    identity: Option<CommitIdentity>,
) -> Result<GitPushPullResult, String> {
    let identity = identity_args(identity.as_ref())?;
    let _t0 = Instant::now();
    // Pass the strategy flag EXPLICITLY so the user's pull-mode choice is
    // authoritative. A bare `git pull` defers to the ambient `pull.rebase`
    // git config, which means a user with `pull.rebase=true` would silently
    // get a rebase even when they picked "merge" in GitWand (and vice-versa).
    // "ff-only" (post-checkout "Update branch" flow) must never create a
    // merge/rebase — it only advances a non-diverged local branch, and
    // refuses cleanly if the state went stale.
    let strategy = match strategy.as_str() {
        "rebase" => "--rebase",
        "ff-only" => "--ff-only",
        _ => "--no-rebase",
    };
    let mut args: Vec<&str> = vec!["pull", strategy];
    if autostash.unwrap_or(false) {
        args.push("--autostash");
    }
    let _repo = repo_lock::write(cwd.as_str());
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git pull: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();

    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        },
        conflicts: None,
        refs_changed: None,
    })
}

// ─── Auto fast-forward (opt-in, background) ────────────────────

/// Outcome of `git_fast_forward_to_upstream`. `reason` uses the same keys as
/// the TypeScript `AutoFfBlockReason` (`detached`, `noUpstream`, `operation`,
/// `conflicts`, `localCommits`, `trackedEdits`, `gitRefused`) plus `upToDate`
/// for "nothing to do". A refusal is a normal result, never an `Err`: the
/// caller is a background action and must not raise a modal.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FastForwardResult {
    pub fast_forwarded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr: Option<String>,
    /// Commits the branch advanced by (or was behind by when refused).
    pub behind: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

fn ff_refused(reason: &str, behind: u32) -> FastForwardResult {
    FastForwardResult {
        fast_forwarded: false,
        reason: Some(reason.to_string()),
        stderr: None,
        behind,
        branch: None,
    }
}

/// Porcelain v1 XY codes of an unmerged path.
const FF_UNMERGED: &[&str] = &["DD", "AU", "UD", "UA", "DU", "AA", "UU"];

/// Re-check, then fast-forward. Caller holds the repo write lock.
///
/// Conditions are evaluated in a fixed order and the first failing one is the
/// reported reason (same order as `evaluateAutoFastForward` in the frontend,
/// minus `busy`, which only the frontend can know). The sole write is
/// `merge --ff-only`: it cannot create a merge commit, rebase or stash.
pub(crate) fn fast_forward_to_upstream_locked(cwd: &str) -> Result<FastForwardResult, String> {
    let run = |args: &[&str]| -> Result<std::process::Output, String> {
        git_cmd()
            .args(args)
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("Failed to run git {}: {}", args.join(" "), e))
    };

    // An operation in progress: merge, rebase, cherry-pick, revert, bisect.
    // Checked first: a rebase detaches HEAD, and "a rebase is running" is the
    // cause worth naming, not the "detached" it produces.
    let git_dir = resolve_git_dir(cwd)?;
    if [
        "rebase-merge",
        "rebase-apply",
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_LOG",
    ]
    .iter()
    .any(|f| git_dir.join(f).exists())
    {
        return Ok(ff_refused("operation", 0));
    }

    if !run(&["symbolic-ref", "-q", "HEAD"])?.status.success() {
        return Ok(ff_refused("detached", 0));
    }
    let up = run(&[
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        "@{upstream}",
    ])?;
    if !up.status.success() || String::from_utf8_lossy(&up.stdout).trim().is_empty() {
        return Ok(ff_refused("noUpstream", 0));
    }

    let counts = run(&["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])?;
    let (mut ahead, mut behind) = (0u32, 0u32);
    if counts.status.success() {
        let text = String::from_utf8_lossy(&counts.stdout).to_string();
        let mut it = text
            .split_whitespace()
            .map(|n| n.parse::<u32>().unwrap_or(0));
        ahead = it.next().unwrap_or(0);
        behind = it.next().unwrap_or(0);
    }
    if behind == 0 {
        return Ok(ff_refused("upToDate", 0));
    }

    // `--no-optional-locks`: this runs on a background tick and must not
    // rewrite the index (see the note in useRepoPoller).
    let status = run(&[
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "--untracked-files=no",
    ])?;
    let status_out = String::from_utf8_lossy(&status.stdout).to_string();
    let mut tracked_edits = !status.status.success(); // unreadable is not "clean"
    let mut conflicts = false;
    for line in status_out.lines().filter(|l| l.len() >= 3) {
        tracked_edits = true;
        if FF_UNMERGED.contains(&&line[..2]) {
            conflicts = true;
        }
    }
    if conflicts {
        return Ok(ff_refused("conflicts", behind));
    }
    if ahead > 0 {
        return Ok(ff_refused("localCommits", behind));
    }
    if tracked_edits {
        return Ok(ff_refused("trackedEdits", behind));
    }

    let branch = run(&["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty());
    let merge = run(&["merge", "--ff-only", "--no-stat", "@{upstream}"])?;
    if merge.status.success() {
        return Ok(FastForwardResult {
            fast_forwarded: true,
            reason: None,
            stderr: None,
            behind,
            branch,
        });
    }
    let stderr = String::from_utf8_lossy(&merge.stderr).trim().to_string();
    Ok(FastForwardResult {
        fast_forwarded: false,
        reason: Some("gitRefused".to_string()),
        stderr: Some(if stderr.is_empty() {
            String::from_utf8_lossy(&merge.stdout).trim().to_string()
        } else {
            stderr
        }),
        behind,
        branch,
    })
}

/// Opt-in auto fast-forward (background, after the periodic fetch).
///
/// Takes the repo write lock, re-checks every repo-side condition under it,
/// and only then runs `git merge --ff-only --no-stat @{upstream}`. Holding the
/// lock is the point: multi-step write commands (snapshot then reset, …)
/// serialize on it, and a background merge must not interleave inside one.
#[tauri::command]
pub(crate) async fn git_fast_forward_to_upstream(
    cwd: RepoDir,
) -> Result<FastForwardResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _repo = repo_lock::write(cwd.as_str());
        fast_forward_to_upstream_locked(cwd.as_str())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ─── Git rebase ────────────────────────────────────────────────

/// Result of an operation action. `halted` is true when git did its work and
/// stopped on a further conflict — progress, not failure (design §3).
#[derive(serde::Serialize)]
pub(crate) struct OperationActionResult {
    pub halted: bool,
}

/// Map an (operation, action) pair to git's argument vector.
///
/// Pure and separately tested: it is the whitelist, so nothing reaches git that
/// is not one of these exact strings. `merge` has no `--skip` — git answers
/// "unknown option" — so that pair is refused here rather than producing a
/// confusing error from git itself.
fn operation_action_args(operation: &str, action: &str) -> Result<Vec<&'static str>, String> {
    let op = match operation {
        "merge" => "merge",
        "cherry_pick" => "cherry-pick",
        "revert" => "revert",
        "rebase" => "rebase",
        _ => return Err(format!("Unknown operation '{}'", operation)),
    };
    let act = match action {
        "continue" => "--continue",
        "abort" => "--abort",
        "skip" => "--skip",
        _ => return Err(format!("Unknown action '{}'", action)),
    };
    if op == "merge" && act == "--skip" {
        return Err("git merge has no --skip".to_string());
    }
    Ok(vec![op, act])
}

/// Continue, abort or skip the operation in progress.
///
/// Replaces `git_merge_abort`, `git_merge_continue`, `git_cherry_pick_abort`,
/// `git_cherry_pick_continue` and `git_rebase_action`, which carried three
/// different error conventions between them (design §1).
///
/// Three outcomes, not two: `Ok(halted: false)` when the operation finished,
/// `Ok(halted: true)` when git stopped on a further conflict, `Err` only when
/// git actually refused. `LC_ALL=C` is pinned because the halted check matches
/// git's own words, and whether git translates them depends on how it was
/// built (design §3).
#[tauri::command]
pub(crate) async fn git_operation_action(
    cwd: RepoDir,
    operation: String,
    action: String,
    identity: Option<CommitIdentity>,
) -> Result<OperationActionResult, String> {
    let identity = identity_args(identity.as_ref())?;
    let args = operation_action_args(&operation, &action)?;
    let label = format!("git {} {}", args[0], args[1]);

    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .env("GIT_EDITOR", "true")
        .env("EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("LANGUAGE", "")
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run {}: {}", label, e))?;
    record_cmd(
        &label,
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    if output.status.success() {
        return Ok(OperationActionResult { halted: false });
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stderr.contains("CONFLICT")
        || stderr.contains("could not apply")
        || stdout.contains("CONFLICT")
        || stdout.contains("could not apply")
    {
        return Ok(OperationActionResult { halted: true });
    }
    let msg = if stderr.is_empty() { stdout } else { stderr };
    Err(format!("{} failed: {}", label, msg))
}

/// Result of starting an interactive rebase. `conflict` is true when the rebase
/// halted on a merge conflict (the frontend then drives continue/abort/skip).
#[derive(serde::Serialize)]
pub(crate) struct InteractiveRebaseResult {
    pub conflict: bool,
}

fn is_commit_hash(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Refuses a line of an interactive rebase the interface does not write:
/// git's other verbs run a command (`exec`) or move refs (`update-ref`).
fn check_rebase_step(line: &str) -> Result<(), String> {
    const VERBS: [&str; 6] = ["pick", "reword", "edit", "squash", "fixup", "drop"];
    // What follows the commit is its subject, which git ignores.
    let mut words = line.splitn(3, ' ');
    let verb = words.next().unwrap_or("");
    let commit = words.next().unwrap_or("");
    if !VERBS.contains(&verb) || !is_commit_hash(commit) || line.contains('\n') {
        return Err(format!("not a rebase step: {line}"));
    }
    Ok(())
}

/// Start an interactive rebase with a caller-supplied todo list.
///
/// Git's interactive rebase normally opens `$GIT_SEQUENCE_EDITOR` on the todo
/// file. We bypass the editor by pointing `GIT_SEQUENCE_EDITOR` at a `cp`/`copy`
/// command that overwrites the todo file with `todo_lines` (written to a temp
/// file we control). `GIT_EDITOR=true` neutralises any reword/commit-message
/// editor so the command never blocks waiting for input.
///
/// Security: `base` and the todo content are passed as discrete args / file
/// content — never interpolated into a shell. The only shell string is
/// `GIT_SEQUENCE_EDITOR`, and the path it embeds is a temp file *we* generate
/// (pid + nanos), not user input, so there is no injection surface.
#[tauri::command]
pub(crate) async fn git_interactive_rebase(
    cwd: RepoDir,
    base: String,
    todo_lines: Vec<String>,
    identity: Option<CommitIdentity>,
) -> Result<InteractiveRebaseResult, String> {
    check_revision(&base)?;
    let identity = identity_args(identity.as_ref())?;
    for line in &todo_lines {
        check_rebase_step(line)?;
    }
    let cwd = cwd.as_str();
    use std::time::{SystemTime, UNIX_EPOCH};

    let _repo = repo_lock::write(cwd);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_file = std::env::temp_dir().join(format!(
        "gitwand-rebase-todo-{}-{}.txt",
        std::process::id(),
        nanos
    ));

    let mut content = todo_lines.join("\n");
    content.push('\n');
    std::fs::write(&tmp_file, &content)
        .map_err(|e| format!("Failed to write rebase todo file: {}", e))?;

    // GIT_SEQUENCE_EDITOR is invoked as `<editor> <todo-path>`. Use cp/copy to
    // overwrite the sequencer's todo file with ours.
    let tmp_str = tmp_file.to_string_lossy();
    let editor_cmd = if cfg!(windows) {
        format!("copy /Y \"{}\"", tmp_str)
    } else {
        format!("cp \"{}\"", tmp_str)
    };

    let _t0 = Instant::now();
    let result = git_cmd()
        .args(&identity)
        .args(["rebase", "-i", &base])
        .env("GIT_SEQUENCE_EDITOR", &editor_cmd)
        .env("GIT_EDITOR", "true")
        .env("EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(cwd)
        .output();

    // Best-effort cleanup; the temp file holds no secrets but shouldn't linger.
    let _ = std::fs::remove_file(&tmp_file);

    let output = result.map_err(|e| format!("Failed to run git rebase -i: {}", e))?;
    record_cmd(
        "git rebase -i",
        cwd,
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    if output.status.success() {
        return Ok(InteractiveRebaseResult { conflict: false });
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stderr.contains("CONFLICT")
        || stderr.contains("could not apply")
        || stdout.contains("CONFLICT")
        || stdout.contains("could not apply")
    {
        return Ok(InteractiveRebaseResult { conflict: true });
    }
    let msg = if stderr.is_empty() { stdout } else { stderr };
    Err(format!("git rebase -i failed: {}", msg))
}

/// Rebase the current branch onto `onto`, non-interactively.
///
/// v3.11 — added for apply-from-preview, which needs to run the operation the
/// Conflict Predictor simulated. `ops.rs` already had `git_pull` (which can
/// rebase), `git_rebase_action` (continue/skip/abort on an *in-progress*
/// rebase) and `git_interactive_rebase`, but no plain `git rebase <onto>`.
///
/// Returns `conflict: true` when the rebase halts on a conflict, exactly like
/// `git_interactive_rebase`, so the frontend drives continue/skip/abort
/// through the same path afterwards.
///
/// `GIT_EDITOR=true` keeps git from opening an editor on a halt, and
/// `GIT_TERMINAL_PROMPT=0` makes a credential prompt fail fast instead of
/// hanging a headless process forever.
#[tauri::command]
pub(crate) async fn git_rebase_onto(
    cwd: RepoDir,
    onto: String,
    identity: Option<CommitIdentity>,
) -> Result<InteractiveRebaseResult, String> {
    let identity = identity_args(identity.as_ref())?;
    let target = onto.trim().to_string();
    if target.is_empty() {
        return Err("rebase target must not be empty".to_string());
    }
    // A ref starting with `-` would be read by git as an option. Every other
    // argument is passed positionally, never interpolated into a shell string.
    if target.starts_with('-') {
        return Err(format!("invalid rebase target: {}", target));
    }

    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(["rebase", &target])
        .env("GIT_EDITOR", "true")
        .env("EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        // The conflict check below matches git's own words; pin the locale so
        // it does not depend on how git was built (design §3).
        .env("LC_ALL", "C")
        .env("LANGUAGE", "")
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git rebase: {}", e))?;
    record_cmd(
        "git rebase",
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    if output.status.success() {
        return Ok(InteractiveRebaseResult { conflict: false });
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stderr.contains("CONFLICT")
        || stderr.contains("could not apply")
        || stdout.contains("CONFLICT")
        || stdout.contains("could not apply")
    {
        return Ok(InteractiveRebaseResult { conflict: true });
    }
    let msg = if stderr.is_empty() { stdout } else { stderr };
    Err(format!("git rebase failed: {}", msg))
}

// ─── .gitignore ────────────────────────────────────────────────

/// Append `path` to the repo's `.gitignore`, once.
///
/// `backend.ts` has invoked this command since the context-menu action
/// shipped, but only the Node dev-server route existed, so the action worked
/// under `dev:web` and threw in the packaged app (issue #183). Semantics
/// mirror `/api/git-gitignore`: create the file if absent, skip an entry that
/// is already there, and always leave a trailing newline.
#[tauri::command]
pub(crate) async fn git_add_to_gitignore(cwd: RepoDir, path: String) -> Result<(), String> {
    let entry = path.trim().to_string();
    if entry.is_empty() {
        return Err("gitignore entry must not be empty".to_string());
    }
    // The entry becomes one line of a config file. A newline inside it would
    // silently add rules the user never asked for.
    if entry.contains('\n') || entry.contains('\r') {
        return Err("gitignore entry must be a single line".to_string());
    }

    let _repo = repo_lock::write(cwd.as_str());
    // Not `RepoDir::file`: ignoring a first path in a home-level repository
    // creates this very file, which git does not track yet.
    let file = writable(safe_repo_path(cwd.as_str(), ".gitignore")?, ".gitignore")?;
    // Bytes, not text: a file that is not UTF-8 must not read as empty, or the
    // write below would replace everything it holds.
    let mut next = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("Failed to read .gitignore: {}", e)),
    };

    if next
        .split(|b| *b == b'\n')
        .any(|l| l.strip_suffix(b"\r").unwrap_or(l) == entry.as_bytes())
    {
        return Ok(());
    }

    if !next.is_empty() && !next.ends_with(b"\n") {
        next.push(b'\n');
    }
    next.extend_from_slice(entry.as_bytes());
    next.push(b'\n');

    std::fs::write(&file, next).map_err(|e| format!("Failed to write .gitignore: {}", e))
}

// ─── Git discard ───────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_discard(
    cwd: RepoDir,
    paths: Vec<String>,
    untracked: bool,
    snapshots_enabled: Option<bool>,
) -> Result<Option<crate::git::snapshot::SnapshotMeta>, String> {
    // Without a name, `git clean -f` deletes every untracked file.
    if paths.is_empty() {
        return Ok(None);
    }
    let _repo = repo_lock::write(cwd.as_str());
    let snapshot = snapshot_before(
        cwd.as_str(),
        snapshots_enabled,
        "discard",
        &format!("Discard {} file(s)", paths.len()),
    );
    if untracked {
        let mut cmd = git_literal_cmd();
        cmd.arg("clean")
            .arg("-f")
            .arg("--")
            .current_dir(cwd.as_str());
        for p in &paths {
            cmd.arg(p);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run git clean: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git clean failed: {}", stderr));
        }
    } else {
        let mut cmd = git_literal_cmd();
        cmd.arg("checkout").arg("--").current_dir(cwd.as_str());
        for p in &paths {
            cmd.arg(p);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run git checkout: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git checkout failed: {}", stderr));
        }

        // `git checkout -- <submodule>` restores the gitlink in the index tree
        // but does NOT move the submodule's checked-out HEAD, so a submodule
        // pointer change would survive the discard. For any discarded path that
        // is a declared submodule, run `git submodule update --force` so its
        // working HEAD is reset to the SHA recorded in the superproject index.
        let sub_paths = declared_submodule_paths(cwd.as_str());
        let to_reset: Vec<&String> = paths.iter().filter(|p| sub_paths.contains(*p)).collect();
        if !to_reset.is_empty() {
            let mut cmd = git_literal_cmd();
            cmd.args(["submodule", "update", "--force", "--"])
                .current_dir(cwd.as_str());
            for p in &to_reset {
                cmd.arg(p);
            }
            let output = cmd
                .output()
                .map_err(|e| format!("Failed to run git submodule update: {}", e))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(format!("git submodule update failed: {}", stderr));
            }
        }
    }
    Ok(snapshot)
}

/// Paths of submodules declared in `.gitmodules`, relative to the repo root.
/// Returns an empty set when there are no submodules.
fn declared_submodule_paths(cwd: &str) -> std::collections::HashSet<String> {
    if !std::path::Path::new(cwd).join(".gitmodules").exists() {
        return std::collections::HashSet::new();
    }
    submodules::gitmodules_entries(cwd)
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, key, path)| key == "path" && !path.is_empty())
        .map(|(_, _, path)| path)
        .collect()
}

// ─── Git branches ──────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_branches(
    cwd: RepoDir,
    default_branch: Option<String>,
) -> Result<Vec<GitBranch>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let main_name = resolve_default_branch(cwd.as_str(), default_branch.as_deref());
    let output = git_cmd()
        .args([
            "branch", "-a",
            // KEEP IN SYNC with the same format/parse in dev-server.mjs
            // (handleRequest branch listing). Field order is positional — any
            // field add/reorder must be mirrored there and in the parser below.
            &format!("--format=%(HEAD)%(refname)\x1f%(upstream:short)\x1f%(upstream:track,nobracket)\x1f%(objectname:short) %(subject)\x1f%(committerdate:iso-strict)\x1f%(ahead-behind:{})\x1f%(symref)", main_name),
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git branch: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git branch failed: {}", stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut branches_raw: Vec<(GitBranch, Option<String>)> = Vec::new();
    let mut main_counts: std::collections::HashMap<String, i32> = std::collections::HashMap::new();

    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }

        let is_current = line.starts_with('*');
        let line = if is_current { &line[1..] } else { line };

        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 3 {
            continue;
        }

        let full_ref = parts[0];
        let upstream = if parts[1].is_empty() {
            None
        } else {
            Some(parts[1].to_string())
        };
        let track_info = parts[2];

        let mut ahead: i32 = 0;
        let mut behind: i32 = 0;
        if !track_info.is_empty() {
            for part in track_info.split(", ") {
                if part.starts_with("ahead ") {
                    ahead = part
                        .strip_prefix("ahead ")
                        .unwrap_or("0")
                        .parse()
                        .unwrap_or(0);
                } else if part.starts_with("behind ") {
                    behind = part
                        .strip_prefix("behind ")
                        .unwrap_or("0")
                        .parse()
                        .unwrap_or(0);
                }
            }
        }

        let last_commit = if parts.len() > 3 {
            parts[3].to_string()
        } else {
            String::new()
        };
        let last_commit_date = if parts.len() > 4 {
            parts[4].trim().to_string()
        } else {
            String::new()
        };

        let main_count = if parts.len() > 5 {
            let ab = parts[5].split_whitespace().next().unwrap_or("0");
            ab.parse::<i32>().unwrap_or(0)
        } else {
            0
        };

        // Skip symbolic refs (`refs/remotes/<remote>/HEAD`) — not branches.
        if parts.get(6).is_some_and(|s| !s.is_empty()) {
            continue;
        }

        // Classify from the full refname (any remote, not only "origin") and
        // strip it to the display name: refs/heads/x → x, refs/remotes/o/x → o/x.
        let (clean_name, is_remote) = match full_ref.strip_prefix("refs/remotes/") {
            Some(n) => (n.to_string(), true),
            None => (
                full_ref
                    .strip_prefix("refs/heads/")
                    .unwrap_or(full_ref)
                    .to_string(),
                false,
            ),
        };

        main_counts.insert(clean_name.clone(), main_count);

        branches_raw.push((
            GitBranch {
                name: clean_name,
                is_current,
                is_remote,
                upstream: upstream.clone(),
                ahead,
                behind,
                main_commit_count: 0, // Fill later
                last_commit,
                last_commit_date,
            },
            upstream,
        ));
    }

    let mut branches = Vec::new();
    for (mut b, upstream) in branches_raw {
        if b.is_remote {
            b.main_commit_count = *main_counts.get(&b.name).unwrap_or(&0);
        } else if let Some(ref u) = upstream {
            // For local branches, use the count of their upstream
            b.main_commit_count = *main_counts.get(u).unwrap_or(&0);
        } else {
            // No upstream -> 0 pushed commits
            b.main_commit_count = 0;
        }
        branches.push(b);
    }

    Ok(branches)
}

#[tauri::command]
pub(crate) async fn git_create_branch(
    cwd: RepoDir,
    name: String,
    checkout: bool,
    start_point: Option<String>,
) -> Result<(), String> {
    check_revision(&name)?;
    if let Some(start) = &start_point {
        check_revision(start)?;
    }
    let _repo = repo_lock::write(cwd.as_str());
    if checkout {
        let mut args = vec!["checkout", "-b", &name];
        if let Some(ref sp) = start_point {
            args.push(sp);
        }
        let _t0 = Instant::now();
        let output = git_cmd()
            .args(&args)
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to create branch: {}", e))?;
        record_cmd(
            &format!("git {}", args.join(" ")),
            cwd.as_str(),
            _t0.elapsed().as_millis() as u64,
            output.status.code().unwrap_or(-1),
        );
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git checkout -b failed: {}", stderr));
        }
    } else {
        let mut args = vec!["branch", &name];
        if let Some(ref sp) = start_point {
            args.push(sp);
        }
        let _t0 = Instant::now();
        let output = git_cmd()
            .args(&args)
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to create branch: {}", e))?;
        record_cmd(
            &format!("git {}", args.join(" ")),
            cwd.as_str(),
            _t0.elapsed().as_millis() as u64,
            output.status.code().unwrap_or(-1),
        );
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git branch failed: {}", stderr));
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_switch_branch(
    cwd: RepoDir,
    name: String,
    snapshots_enabled: Option<bool>,
) -> Result<Option<crate::git::snapshot::SnapshotMeta>, String> {
    // `origin/-f` is listed as `-f`, which drops uncommitted changes.
    check_revision(&name)?;
    let _repo = repo_lock::write(cwd.as_str());
    let snapshot = snapshot_before(
        cwd.as_str(),
        snapshots_enabled,
        "checkout",
        &format!("Switch to {}", name),
    );
    let _t0 = Instant::now();
    let output = git_cmd()
        // `--`: without a branch of that name, git would restore a file of it.
        .args(["checkout", &name, "--"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to switch branch: {}", e))?;
    record_cmd(
        &format!("git checkout {}", name),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git checkout failed: {}", stderr));
    }
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn git_delete_branch(
    cwd: RepoDir,
    name: String,
    force: bool,
) -> Result<(), String> {
    check_revision(&name)?;
    let _repo = repo_lock::write(cwd.as_str());
    let flag = if force { "-D" } else { "-d" };
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(["branch", flag, &name])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to delete branch: {}", e))?;
    record_cmd(
        &format!("git branch {} {}", flag, name),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git branch {} failed: {}", flag, stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_delete_remote_branch(
    cwd: RepoDir,
    remote: String,
    name: String,
) -> Result<(), String> {
    listed_remote(cwd.as_str(), &remote)?;
    // The remote chose this name.
    crate::stack::meta::validate_branch_name(&name)?;
    let cwd = cwd.as_str();
    // Outbound push (deletes a remote ref): serialize against other pushes to
    // this repo, stay concurrent with reads. See `repo_lock::push`.
    let _repo = repo_lock::push(cwd);
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(["push", &remote, "--delete", &format!("refs/heads/{name}")])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to delete remote branch: {}", e))?;
    record_cmd(
        &format!("git push {} --delete {}", remote, name),
        cwd,
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git push --delete failed: {}", stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_rename_branch(
    cwd: RepoDir,
    old_name: String,
    new_name: String,
) -> Result<(), String> {
    check_revision(&old_name)?;
    check_revision(&new_name)?;
    let output = git_cmd()
        .args(["branch", "-m", &old_name, &new_name])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to rename branch: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git branch -m failed: {}", stderr));
    }
    Ok(())
}

// ─── Absorb ───────────────────────────────────────────────

/// Commit what is staged as a fixup of `target`.
#[tauri::command]
pub(crate) async fn git_commit_fixup(
    cwd: RepoDir,
    target: String,
    identity: Option<CommitIdentity>,
) -> Result<(), String> {
    if !is_commit_hash(&target) {
        return Err(format!("not a commit: {target}"));
    }
    let identity = identity_args(identity.as_ref())?;
    run_absorb_step(
        &cwd,
        &identity,
        &["commit", &format!("--fixup={target}")],
        "git commit --fixup",
    )
}

/// Fold the fixup commits made since `base` into the commits they fix. A
/// conflict is an error, with the rebase left in progress.
#[tauri::command]
pub(crate) async fn git_rebase_autosquash(
    cwd: RepoDir,
    base: String,
    identity: Option<CommitIdentity>,
) -> Result<(), String> {
    if !is_commit_hash(&base) {
        return Err(format!("not a commit: {base}"));
    }
    let identity = identity_args(identity.as_ref())?;
    // Without `-i`, git before 2.44 ignores `--autosquash`.
    run_absorb_step(
        &cwd,
        &identity,
        &["rebase", "-i", "--autosquash", &base],
        "git rebase --autosquash",
    )
}

fn run_absorb_step(
    cwd: &RepoDir,
    identity: &[String],
    args: &[&str],
    label: &str,
) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(identity)
        .args(args)
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("GIT_EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run {label}: {e}"))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if output.status.success() {
        return Ok(());
    }
    // A commit with nothing staged says so on stdout.
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let said = [stderr.trim(), stdout.trim()]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("no output");
    Err(format!("{label} failed: {said}"))
}

// ─── Git stash ────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_stash(
    cwd: RepoDir,
    message: Option<String>,
    identity: Option<CommitIdentity>,
) -> Result<(), String> {
    let identity = identity_args(identity.as_ref())?;
    let _repo = repo_lock::write(cwd.as_str());
    let mut args: Vec<&str> = vec!["stash", "push", "--include-untracked"];
    let trimmed = message.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(m) = trimmed {
        args.push("-m");
        args.push(m);
    }
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git stash: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git stash failed: {}", stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stash_pop(cwd: RepoDir) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(["stash", "pop"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git stash pop: {}", e))?;
    record_cmd(
        "git stash pop",
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git stash pop failed: {}", stderr));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stash_list(cwd: RepoDir) -> Result<Vec<StashEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let output = git_cmd()
        .args(["stash", "list", "--format=%H%x00%gd%x00%gs%x00%aI"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to list stashes: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries = Vec::new();

    for (i, line) in stdout.lines().enumerate() {
        let parts: Vec<&str> = line.split('\0').collect();
        if parts.len() >= 4 {
            let subject = parts[2];
            // Skip internal untracked-files commits created by --include-untracked.
            if subject.starts_with("untracked files on ") {
                continue;
            }
            let (branch, message) = if subject.starts_with("On ") {
                // "On <branch>: <custom-message>"
                if let Some(colon_pos) = subject.find(": ") {
                    (
                        subject[3..colon_pos].to_string(),
                        subject[colon_pos + 2..].to_string(),
                    )
                } else {
                    (String::new(), subject.to_string())
                }
            } else if subject.starts_with("WIP on ") {
                // "WIP on <branch>: <sha> <commit-msg>"
                if let Some(colon_pos) = subject.find(": ") {
                    let branch = subject[7..colon_pos].to_string();
                    // drop the leading "<sha> " from the commit message portion
                    let rest = &subject[colon_pos + 2..];
                    let msg = rest
                        .split_once(' ')
                        .map(|x| x.1)
                        .unwrap_or(rest)
                        .to_string();
                    (branch, msg)
                } else {
                    (String::new(), subject.to_string())
                }
            } else {
                (String::new(), subject.to_string())
            };

            entries.push(StashEntry {
                index: i,
                message,
                branch,
                date: parts[3].to_string(),
                hash: parts[0].to_string(),
            });
        }
    }

    Ok(entries)
}

#[tauri::command]
pub(crate) async fn git_stash_apply(cwd: RepoDir, index: usize) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let stash_ref = format!("stash@{{{}}}", index);
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(["stash", "apply", &stash_ref])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to apply stash: {}", e))?;
    record_cmd(
        &format!("git stash apply {}", stash_ref),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        return Err(format!(
            "git stash apply failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stash_drop(cwd: RepoDir, index: usize) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let stash_ref = format!("stash@{{{}}}", index);
    let output = git_cmd()
        .args(["stash", "drop", &stash_ref])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to drop stash: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git stash drop failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stash_clear(cwd: RepoDir) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let output = git_cmd()
        .args(["stash", "clear"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git stash clear: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git stash clear failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_stash_show(cwd: RepoDir, index: usize) -> Result<String, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let stash_ref = format!("stash@{{{}}}", index);
    let output = git_cmd()
        .args(PATCH_CONFIG)
        // GitWand stashes with `--include-untracked`: show those files too,
        // whatever the user's config (older gits ignore the key).
        .args(["-c", "stash.showIncludeUntracked=true"])
        .args(["stash", "show", "-p", "--no-textconv"])
        .args(PATCH_FLAGS)
        .arg(&stash_ref)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to show stash: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git stash show failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

// ─── Cherry-pick ─────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_cherry_pick(
    cwd: RepoDir,
    hashes: Vec<String>,
    no_commit: Option<bool>,
    identity: Option<CommitIdentity>,
) -> Result<GitPushPullResult, String> {
    let identity = identity_args(identity.as_ref())?;
    for hash in &hashes {
        check_revision(hash)?;
    }
    let _repo = repo_lock::write(cwd.as_str());
    let git = git_binary();
    let mut args = vec!["cherry-pick".to_string()];
    // `--no-commit` lands the picked changes in the index and working tree
    // instead of committing them ("cherry-pick as WIP"), so the user can
    // reshape them before committing. Git records no CHERRY_PICK_HEAD in this
    // mode, so there is no operation left in progress afterwards — even on a
    // conflict: the conflicted files are left to resolve as plain WIP, and
    // `cherry-pick --continue/--abort` has nothing to act on.
    if no_commit.unwrap_or(false) {
        args.push("--no-commit".to_string());
    }
    args.extend(hashes);

    let _t0 = Instant::now();
    let output = hidden_cmd(&git)
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git cherry-pick: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let has_conflicts = stderr.contains("CONFLICT") || stderr.contains("conflict");

    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() {
            stdout
        } else {
            stderr
        },
        conflicts: Some(has_conflicts),
        refs_changed: None,
    })
}

// ─── Commit context menu operations ─────────────────────────

#[tauri::command]
pub(crate) async fn git_checkout_commit(
    cwd: RepoDir,
    sha: String,
    snapshots_enabled: Option<bool>,
) -> Result<Option<crate::git::snapshot::SnapshotMeta>, String> {
    check_revision(&sha)?;
    let _repo = repo_lock::write(cwd.as_str());
    let snapshot = snapshot_before(
        cwd.as_str(),
        snapshots_enabled,
        "checkout",
        &format!("Checkout {}", sha),
    );
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(["checkout", &sha, "--"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to checkout commit: {}", e))?;
    record_cmd(
        &format!("git checkout {}", sha),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        return Err(format!(
            "git checkout failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(snapshot)
}

/// Prefix of the error `git_reset_to_commit` returns when `--keep` refuses
/// because a local edit would be overwritten. What follows is the blocking
/// paths, one per line; the frontend turns it into a translated message.
pub(crate) const RESET_KEEP_BLOCKED_PREFIX: &str = "reset-keep-blocked:";

/// Paths git named when `reset --keep` refused, or None when the failure is
/// something else. Understands both the `Entry '…' not uptodate` and the
/// `Your local changes to the following files would be overwritten` forms.
fn reset_keep_blocked_files(stderr: &str) -> Option<Vec<String>> {
    let mut files: Vec<String> = Vec::new();
    let mut blocked = false;
    let mut in_list = false;
    for line in stderr.lines() {
        if let Some(rest) = line.strip_prefix("error: Entry '") {
            if let Some(end) = rest.rfind("' ") {
                blocked = true;
                in_list = false;
                files.push(rest[..end].to_string());
                continue;
            }
        }
        if line.starts_with("error: Your local changes to the following files would be overwritten")
            || line.starts_with(
                "error: The following untracked working tree files would be overwritten",
            )
        {
            blocked = true;
            in_list = true;
            continue;
        }
        if in_list {
            if let Some(path) = line.strip_prefix('\t') {
                files.push(path.to_string());
            } else {
                in_list = false;
            }
        }
    }
    if blocked {
        Some(files)
    } else {
        None
    }
}

#[tauri::command]
pub(crate) async fn git_reset_to_commit(
    cwd: RepoDir,
    sha: String,
    mode: String,
    snapshots_enabled: Option<bool>,
) -> Result<Option<crate::git::snapshot::SnapshotMeta>, String> {
    check_revision(&sha)?;
    let flag = match mode.as_str() {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        "keep" => "--keep",
        other => return Err(format!("Unknown reset mode: {}", other)),
    };
    let _repo = repo_lock::write(cwd.as_str());
    let snapshot = snapshot_before(
        cwd.as_str(),
        snapshots_enabled,
        "reset",
        &format!("Reset {} to {}", mode, sha),
    );
    let _t0 = Instant::now();
    let mut cmd = git_cmd();
    cmd.args(["reset", flag, &sha, "--"])
        .current_dir(cwd.as_str());
    if flag == "--keep" {
        // The --keep stderr parser matches git's English wording, so pin the
        // locale there only; other modes keep the user's translated messages.
        cmd.env("LC_ALL", "C").env("LANGUAGE", "");
    }
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to reset: {}", e))?;
    record_cmd(
        &format!("git reset {} {}", flag, sha),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if flag == "--keep" {
            if let Some(files) = reset_keep_blocked_files(&stderr) {
                return Err(format!("{}{}", RESET_KEEP_BLOCKED_PREFIX, files.join("\n")));
            }
        }
        return Err(format!("git reset {} failed: {}", flag, stderr));
    }
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn git_revert_commit(
    cwd: RepoDir,
    sha: String,
    mainline: Option<u32>,
    identity: Option<CommitIdentity>,
) -> Result<GitPushPullResult, String> {
    let identity = identity_args(identity.as_ref())?;
    check_revision(&sha)?;
    let _repo = repo_lock::write(cwd.as_str());
    let mut args = vec!["revert".to_string(), "--no-edit".to_string()];
    if let Some(m) = mainline {
        args.push("-m".to_string());
        args.push(m.to_string());
    }
    args.push(sha);
    let _t0 = Instant::now();
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to revert commit: {}", e))?;
    record_cmd(
        &format!("git {}", args.join(" ")),
        cwd.as_str(),
        _t0.elapsed().as_millis() as u64,
        output.status.code().unwrap_or(-1),
    );
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let has_conflicts = stderr.contains("CONFLICT") || stdout.contains("CONFLICT");
    Ok(GitPushPullResult {
        success: output.status.success(),
        message: if output.status.success() {
            stdout
        } else {
            stderr
        },
        conflicts: Some(has_conflicts),
        refs_changed: None,
    })
}

// ─── Git tags ──────────────────────────────────────────────────

/// Tag `sha`, annotated when there is a message, and push the tag. `force`
/// moves a tag that exists, here and on the remote.
#[tauri::command]
pub(crate) async fn git_create_tag(
    cwd: RepoDir,
    name: String,
    sha: String,
    message: Option<String>,
    force: Option<bool>,
    identity: Option<CommitIdentity>,
) -> Result<(), String> {
    let identity = identity_args(identity.as_ref())?;
    check_revision(&name)?;
    check_revision(&sha)?;
    let tag_name = name.clone();
    let trimmed = message.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let force = force.unwrap_or(false);
    let mut args = vec!["tag".to_string()];
    if force {
        args.push("-f".into());
    }
    if trimmed.is_some() {
        args.push("-a".into());
    }
    args.extend([name, sha]);
    if let Some(m) = trimmed {
        args.extend(["-m".into(), m.to_string()]);
    }
    let output = git_cmd()
        .args(&identity)
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to create tag: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git tag failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    // Auto-push to remote directly as requested (v2.16)
    // We try 'origin' first, then fall back to the first available remote.
    let remote = match git_cmd()
        .args(["remote"])
        .current_dir(cwd.as_str())
        .output()
    {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let remotes: Vec<&str> = stdout.lines().collect();
            if remotes.contains(&"origin") {
                Some("origin".to_string())
            } else {
                remotes.first().map(|s| s.to_string())
            }
        }
        _ => None,
    };

    if let Some(r) = remote {
        // We ignore push failure if we're offline, as the local tag was already successfully created.
        let mut push = git_cmd();
        push.arg("push");
        if force {
            push.arg("--force");
        }
        let _ = push
            .args([&r, &format!("refs/tags/{}", tag_name)])
            .current_dir(cwd.as_str())
            .output();
    }

    Ok(())
}

#[tauri::command]
pub(crate) async fn git_list_tags(cwd: RepoDir) -> Result<Vec<TagEntry>, String> {
    let sep = "\x1f";
    let fmt = format!(
        "%(refname:short){s}%(objecttype){s}%(objectname:short){s}%(*objectname:short){s}%(taggerdate:iso-strict){s}%(creatordate:iso-strict){s}%(contents:subject)",
        s = sep
    );
    let output = git_cmd()
        .args([
            "tag",
            "-l",
            "--sort=-version:refname",
            "--sort=-creatordate",
            &format!("--format={}", fmt),
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to list tags: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git tag failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut tags = Vec::new();
    for line in stdout.lines() {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 7 {
            continue;
        }
        let name = parts[0].trim().to_string();
        if name.is_empty() {
            continue;
        }
        let obj_type = parts[1].trim();
        let is_annotated = obj_type == "tag";
        let hash = if is_annotated && !parts[3].trim().is_empty() {
            parts[3].trim().to_string()
        } else {
            parts[2].trim().to_string()
        };
        let date = if is_annotated && !parts[4].trim().is_empty() {
            parts[4].trim().to_string()
        } else {
            parts[5].trim().to_string()
        };
        let message = parts[6].trim().to_string();
        tags.push(TagEntry {
            name,
            hash,
            is_annotated,
            date,
            message,
        });
    }
    Ok(tags)
}

#[tauri::command]
pub(crate) async fn git_delete_tag(cwd: RepoDir, name: String) -> Result<(), String> {
    check_revision(&name)?;
    let output = git_cmd()
        .args(["tag", "-d", &name])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to delete tag: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git tag -d failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_push_tags(
    cwd: RepoDir,
    remote: String,
    mode: String,
    tag_name: Option<String>,
) -> Result<(), String> {
    listed_remote(cwd.as_str(), &remote)?;
    let cwd = cwd.as_str();
    // Outbound push (tags): serialize against other pushes to this repo, stay
    // concurrent with reads. See `repo_lock::push`.
    let _repo = repo_lock::push(cwd);
    let mut args = vec!["push".to_string(), remote.clone()];
    match mode.as_str() {
        "single" => {
            if let Some(name) = tag_name {
                check_revision(&name)?;
                args.push(format!("refs/tags/{name}"));
            } else {
                return Err("tag_name required for mode=single".into());
            }
        }
        "follow" => args.push("--follow-tags".to_string()),
        _ => args.push("--tags".to_string()),
    }
    let output = git_cmd()
        .args(&args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to push tags: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git push tags failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_unpushed_tags(cwd: RepoDir, remote: String) -> Result<Vec<String>, String> {
    listed_remote(cwd.as_str(), &remote)?;
    let cwd = cwd.as_str();
    // Local tags
    let local_out = git_cmd()
        .args(["tag", "-l"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git tag: {}", e))?;
    let local_tags: HashSet<String> = String::from_utf8_lossy(&local_out.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    if local_tags.is_empty() {
        return Ok(vec![]);
    }

    // Remote tags (git ls-remote --tags --refs <remote>)
    let remote_out = git_cmd()
        .args(["ls-remote", "--tags", "--refs", &remote])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git ls-remote: {}", e))?;
    let remote_tags: HashSet<String> = String::from_utf8_lossy(&remote_out.stdout)
        .lines()
        .filter_map(|l| {
            let r = l.split('\t').nth(1)?;
            Some(r.trim_start_matches("refs/tags/").trim().to_string())
        })
        .filter(|s| !s.is_empty())
        .collect();

    let mut unpushed: Vec<String> = local_tags.difference(&remote_tags).cloned().collect();
    unpushed.sort();
    Ok(unpushed)
}

#[tauri::command]
pub(crate) async fn git_delete_remote_tag(
    cwd: RepoDir,
    remote: String,
    name: String,
) -> Result<(), String> {
    listed_remote(cwd.as_str(), &remote)?;
    let cwd = cwd.as_str();
    let output = git_cmd()
        .args(["push", &remote, "--delete", &format!("refs/tags/{}", name)])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to delete remote tag: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git push --delete failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

// ─── Git conflict check ─────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_conflict_check(
    cwd: RepoDir,
    target_branch: String,
) -> Result<ConflictRisk, String> {
    check_revision(&target_branch)?;
    let git = git_binary();

    let base_out = hidden_cmd(&git)
        .args(["merge-base", "HEAD", &target_branch])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("merge-base failed: {}", e))?;
    if !base_out.status.success() {
        return Err(format!(
            "Cannot find merge-base between HEAD and {}: {}",
            target_branch,
            String::from_utf8_lossy(&base_out.stderr)
        ));
    }
    let base = String::from_utf8_lossy(&base_out.stdout).trim().to_string();

    let ours_files = crate::git::git_changed_files(&git, cwd.as_str(), &base, "HEAD")?;
    let theirs_files = crate::git::git_changed_files(&git, cwd.as_str(), &base, &target_branch)?;

    let ours_set: HashSet<&String> = ours_files.iter().collect();
    let overlapping: Vec<String> = theirs_files
        .iter()
        .filter(|f| ours_set.contains(f))
        .cloned()
        .collect();

    Ok(ConflictRisk {
        branch: target_branch,
        overlapping_files: overlapping,
        current_changed: ours_files.len(),
        target_changed: theirs_files.len(),
    })
}

// ─── Git submodules ─────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_submodule_list(cwd: RepoDir) -> Result<Vec<SubmoduleEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let gitmodules = std::path::Path::new(cwd.as_str()).join(".gitmodules");
    if !gitmodules.exists() {
        return Ok(Vec::new());
    }

    let declared = submodules::gitmodules_entries(cwd.as_str())?;
    let mut urls = submodules::by_path(&declared, "url");
    let mut branches = submodules::by_path(&declared, "branch");
    Ok(submodules::submodule_states(cwd.as_str())?
        .into_iter()
        .map(|state| SubmoduleEntry {
            url: urls.remove(&state.path).unwrap_or_default(),
            branch: branches.remove(&state.path),
            status: match state.mark {
                '-' => "uninitialized",
                '+' => "modified",
                _ => "clean",
            }
            .to_string(),
            path: state.path,
            sha: state.sha,
        })
        .collect())
}

/// What is at `path` below the repository, before it is opened as a tab of its
/// own: opening runs git there. See `git::submodules`.
#[tauri::command]
pub(crate) async fn git_check_embedded_repo(
    cwd: RepoDir,
    path: String,
) -> Result<submodules::EmbeddedRepo, String> {
    // A look waits for a fetch as long as it lasts: not on a worker of the async
    // runtime, or as many looks as workers would stop every other command.
    super::native_prompt::blocking(move || {
        let _repo = repo_lock::read(cwd.as_str());
        cwd.embedded_repo(&path)
    })
    .await
}

/// Fetch each initialized submodule's remote and report those whose tracked
/// branch tip is ahead of the currently checked-out commit ("New update").
///
/// This performs network I/O (one `git fetch` per submodule). `App.vue` calls
/// it each time a repository is opened, and on an explicit refresh, never on a
/// poll: what `.gitmodules` says reaches git without the user asking.
/// Submodules that are offline / unreachable are skipped silently.
#[tauri::command]
pub(crate) async fn git_submodule_check_updates(
    cwd: RepoDir,
) -> Result<Vec<SubmoduleUpdate>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let gitmodules = std::path::Path::new(cwd.as_str()).join(".gitmodules");
    if !gitmodules.exists() {
        return Ok(Vec::new());
    }

    let path_branch = submodules::by_path(&submodules::gitmodules_entries(cwd.as_str())?, "branch");
    let paths: Vec<String> = submodules::submodule_states(cwd.as_str())?
        .into_iter()
        .filter(|state| state.mark != '-')
        .map(|state| state.path)
        .collect();

    let updates: Vec<SubmoduleUpdate> = paths
        .into_par_iter()
        .filter_map(|path| {
            let sub_dir = cwd.submodule(&path).ok()??;
            let configured = path_branch.get(&path).cloned();
            submodule_behind(&sub_dir, configured.as_deref())
                .filter(|&behind| behind > 0)
                .map(|behind| SubmoduleUpdate {
                    path,
                    behind,
                    branch: configured,
                })
        })
        .collect();

    Ok(updates)
}

/// Fetch a submodule's remote and return how many commits `HEAD` is behind the
/// tracked branch tip. Returns `None` when the comparison can't be made
/// (offline, no remote, detached with no tracking branch, etc.).
pub(super) fn submodule_behind(
    sub_dir: &std::path::Path,
    configured_branch: Option<&str>,
) -> Option<u32> {
    // Per-submodule write guard: a submodule is a separate working tree with its
    // own `.git/index.lock`. Two concurrent `git_submodule_updates` polls would
    // otherwise race the same submodule's fetch. Keyed on the submodule path, so
    // distinct submodules still fetch in parallel under the caller's rayon loop.
    let _repo = repo_lock::write(&sub_dir.to_string_lossy());
    // Resolve the upstream ref to compare against.
    let upstream: String = match configured_branch {
        Some(b) => {
            // `.gitmodules` comes with the clone.
            crate::stack::meta::validate_branch_name(b).ok()?;
            // Fetch just the configured branch, then compare to origin/<branch>.
            let _ = git_cmd()
                .args(["fetch", "--quiet", "origin", &format!("refs/heads/{b}")])
                .current_dir(sub_dir)
                .output()
                .ok()?;
            format!("origin/{}", b)
        }
        None => {
            // No configured branch: fetch the default remote and use its HEAD.
            let _ = git_cmd()
                .args(["fetch", "--quiet", "origin"])
                .current_dir(sub_dir)
                .output()
                .ok()?;
            let head = git_cmd()
                .args(["rev-parse", "--abbrev-ref", "origin/HEAD"])
                .current_dir(sub_dir)
                .output()
                .ok()?;
            if !head.status.success() {
                return None;
            }
            String::from_utf8_lossy(&head.stdout).trim().to_string()
        }
    };

    if upstream.is_empty() {
        return None;
    }

    // Count commits reachable from the upstream tip but not from HEAD.
    let count = git_cmd()
        .args(["rev-list", "--count", &format!("HEAD..{}", upstream)])
        .current_dir(sub_dir)
        .output()
        .ok()?;
    if !count.status.success() {
        return None;
    }
    String::from_utf8_lossy(&count.stdout)
        .trim()
        .parse::<u32>()
        .ok()
}

#[tauri::command]
pub(crate) async fn git_submodule_init(cwd: RepoDir) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let output = git_cmd()
        .args(["submodule", "init"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to init submodules: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git submodule init failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_submodule_update(
    cwd: RepoDir,
    init: bool,
    recursive: bool,
) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let mut cmd = git_cmd();
    cmd.arg("submodule").arg("update");
    if init {
        cmd.arg("--init");
    }
    if recursive {
        cmd.arg("--recursive");
    }

    let output = cmd
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to update submodules: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git submodule update failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

/// Pull the latest commits on a single submodule's tracked branch via rebase.
/// Runs `git submodule update --remote --rebase --init -- <path>`, which fetches
/// the branch tip and rebases the submodule's checked-out branch onto it (rather
/// than a detached checkout), for just that submodule.
#[tauri::command]
pub(crate) async fn git_submodule_update_one(cwd: RepoDir, path: String) -> Result<(), String> {
    // Validate the submodule path stays inside the repo before passing it on.
    safe_repo_path(cwd.as_str(), &path)?;
    let _repo = repo_lock::write(cwd.as_str());
    cwd.submodule(&path)?;

    let output = git_literal_cmd()
        .args([
            "submodule",
            "update",
            "--remote",
            "--rebase",
            "--init",
            "--",
            &path,
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to update submodule: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git submodule update failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

/// Whether git reads `url` as a folder of this computer: `file://`, or no
/// address of a server at all (`url_is_local_not_ssh` in git's connect.c).
fn is_local_url(url: &str) -> bool {
    let host = url.split(['/', '\\']).next().unwrap_or_default();
    let is_drive = cfg!(windows) && host.len() == 2;
    !host.contains(':') || is_drive || host.to_ascii_lowercase().starts_with("file:")
}

/// How many folders the path of a server's address has: `a/b` in
/// `https://host/a/b` and in `host:a/b`.
fn url_depth(url: &str) -> usize {
    let path = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('/').map_or("", |(_, path)| path),
        None => url.split_once(':').map_or("", |(_, path)| path),
    };
    path.split('/').filter(|name| !name.is_empty()).count()
}

/// The address git resolves a submodule's relative one against: that of the
/// current branch's remote, or since git 2.51 of the only remote, or of `origin`
/// (`repo_default_remote` in git's remote.c). `None`: git takes the folder of
/// the repository.
fn submodule_base_url(cwd: &str) -> Option<String> {
    let ask = |args: &[&str]| {
        let out = git_cmd().args(args).current_dir(cwd).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (out.status.success() && !text.is_empty()).then_some(text)
    };
    let remote = ask(&["symbolic-ref", "--short", "-q", "HEAD"])
        .and_then(|branch| ask(&["config", "--get", &format!("branch.{branch}.remote")]))
        .or_else(|| {
            let knows = crate::stack::guard::git_version().is_some_and(|v| v >= (2, 51));
            let keys = ask(&[
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^remote\.",
            ])
            .filter(|_| knows)?;
            // Any setting makes a remote; a name may hold dots, not start with `/`.
            let names: HashSet<&str> = keys
                .split('\0')
                .filter_map(|key| Some(key.strip_prefix("remote.")?.rsplit_once('.')?.0))
                .filter(|name| !name.starts_with('/'))
                .collect();
            let mut names = names.into_iter();
            names
                .next()
                .filter(|_| names.next().is_none())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "origin".to_string());
    ask(&["config", "--get", &format!("remote.{remote}.url")])
}

/// Refuses to add a submodule from a folder of this computer: git would copy a
/// repository nobody opened, where it is old or `protocol.file.allow` says so.
fn check_submodule_url(cwd: &str, url: &str) -> Result<(), String> {
    let mut up = 0;
    let mut rest = url;
    while let Some(next) = rest.strip_prefix("../").or_else(|| rest.strip_prefix("./")) {
        up += usize::from(rest.starts_with(".."));
        rest = next;
    }
    let is_local = if rest.len() < url.len() {
        // Above the server's root, git goes on with a folder of the repository.
        submodule_base_url(cwd).is_none_or(|base| is_local_url(&base) || up > url_depth(&base))
    } else {
        // Whatever it looks like, git first looks for a folder of that name.
        let root = Path::new(cwd);
        is_local_url(url)
            || ["", ".git", ".bundle"]
                .iter()
                .any(|end| root.join(format!("{url}{end}")).exists())
    };
    if is_local {
        return Err(format!(
            "a submodule is added from a server's address, not from a folder of this computer: {url}"
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_submodule_add(
    cwd: RepoDir,
    url: String,
    path: String,
) -> Result<(), String> {
    for (what, arg) in [("url", &url), ("path", &path)] {
        if arg.starts_with('-') {
            return Err(format!("invalid submodule {what}: {arg}"));
        }
    }
    check_new_folder_name(&path)?;
    check_submodule_url(cwd.as_str(), &url)?;
    let _repo = repo_lock::write(cwd.as_str());
    let output = git_literal_cmd()
        .args(["submodule", "add", "--", &url, &path])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to add submodule: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git submodule add failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

/// Whether the index of the repository holds a submodule at `path`.
fn is_gitlink(cwd: &str, path: &str) -> Result<bool, String> {
    let out = git_cmd()
        .args(["--literal-pathspecs", "ls-files", "-s", "-z", "--", path])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to read the index: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git ls-files failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    // `<mode> <oid> <stage>\t<path>`: a folder lists what is in it instead.
    let listed = String::from_utf8_lossy(&out.stdout);
    Ok(listed.split('\0').any(|entry| {
        entry.starts_with("160000 ") && entry.split_once('\t').is_some_and(|(_, p)| p == path)
    }))
}

/// List the local branches of a submodule. `submodule_path` is relative to `cwd`.
/// Used by the branch picker's "Submodules" section (v2.15.1).
#[tauri::command]
pub(crate) async fn git_submodule_branches(
    cwd: RepoDir,
    submodule_path: String,
) -> Result<Vec<SubmoduleBranch>, String> {
    // Lock on the superproject cwd (same key submodule mutations use) so this
    // read can't race a concurrent `submodule update` rebuilding sub_dir.
    let _repo = repo_lock::read(cwd.as_str());
    let sub_dir = cwd.submodule(&submodule_path)?;
    if !Path::new(cwd.as_str()).join(&submodule_path).exists() {
        return Ok(Vec::new());
    }
    // Any other folder of a repository, a home above all, may hold a
    // repository of its own that nobody opened.
    if !is_gitlink(cwd.as_str(), &submodule_path)? {
        return Err(format!(
            "not a submodule of this repository: {submodule_path}"
        ));
    }
    let Some(sub_dir) = sub_dir else {
        return Ok(Vec::new());
    };

    let output = git_cmd()
        .args(["branch", "--format=%(HEAD)%(refname:short)"])
        .current_dir(&sub_dir)
        .output()
        .map_err(|e| format!("Failed to list submodule branches: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git branch (submodule) failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let mut branches: Vec<SubmoduleBranch> = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let line = line.trim_end();
        if line.is_empty() {
            continue;
        }
        // `%(HEAD)` emits "*" for the current branch, a space otherwise.
        let is_current = line.starts_with('*');
        let name = line.trim_start_matches('*').trim().to_string();
        if name.is_empty() {
            continue;
        }
        branches.push(SubmoduleBranch { name, is_current });
    }

    Ok(branches)
}

/// Map of commit SHA → submodule pointer changes introduced by that commit.
/// Only commits that touch a declared submodule path are returned, so the
/// scan stays cheap even on large histories (v2.15.1). Used to badge commits
/// in the Git Tree with the submodule SHA they point to.
#[tauri::command]
pub(crate) async fn git_commit_submodule_changes(
    cwd: RepoDir,
) -> Result<HashMap<String, Vec<CommitSubmoduleChange>>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    let gitmodules = std::path::Path::new(cwd.as_str()).join(".gitmodules");
    if !gitmodules.exists() {
        return Ok(HashMap::new());
    }

    let sub_paths = declared_submodule_paths(cwd.as_str());
    if sub_paths.is_empty() {
        return Ok(HashMap::new());
    }

    // `git log --raw -z -- <paths>` emits, per commit, a header we control via
    // --format, then for each change its modes and hashes and its exact path,
    // all ended by a NUL. Gitlink changes look like:
    //   :160000 160000 <oldsha> <newsha> M\0<path>\0
    let mut args: Vec<String> = vec![
        "--literal-pathspecs".into(),
        "log".into(),
        "--format=GWCOMMIT:%H".into(),
        "--raw".into(),
        "-z".into(),
        "--no-abbrev".into(),
        "--no-renames".into(),
    ];
    args.push("--".into());
    for p in &sub_paths {
        args.push(p.clone());
    }

    let out = git_cmd()
        .args(&args)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to scan submodule changes: {}", e))?;

    if !out.status.success() {
        return Err(format!(
            "git log (submodule changes) failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }

    let mut map: HashMap<String, Vec<CommitSubmoduleChange>> = HashMap::new();
    let mut current: Option<String> = None;

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut tokens = stdout.split('\0');
    while let Some(token) = tokens.next() {
        // A line feed separates a commit's header from its changes.
        let meta = token.trim_start_matches('\n');
        if let Some(sha) = meta.strip_prefix("GWCOMMIT:") {
            current = Some(sha.to_string());
            continue;
        }
        if !meta.starts_with(':') {
            continue;
        }
        let Some(path) = tokens.next().map(str::to_string) else {
            break;
        };
        let fields: Vec<&str> = meta.trim_start_matches(':').split_whitespace().collect();
        if fields.len() < 4 {
            continue;
        }
        let src_mode = fields[0];
        let dst_mode = fields[1];
        // A submodule (gitlink) has mode 160000 on either side.
        if src_mode != "160000" && dst_mode != "160000" {
            continue;
        }
        let new_sha = fields[3];
        // Skip deletions (all-zero destination SHA).
        if new_sha.chars().all(|c| c == '0') {
            continue;
        }
        if let Some(ref sha) = current {
            map.entry(sha.clone())
                .or_default()
                .push(CommitSubmoduleChange {
                    path,
                    pointed_sha: new_sha.to_string(),
                });
        }
    }

    Ok(map)
}

// ─── Worktrees ────────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_worktree_list(cwd: RepoDir) -> Result<Vec<WorktreeEntry>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    list_worktrees(cwd.as_str())
}

/// Plain (non-command) worktree enumeration shared by `git_worktree_list` and
/// its in-process callers (`git_worktree_status_all`, `agent_session_list`).
///
/// Deliberately takes no repo lock: the caller owns whatever guard it needs.
/// Factoring this out keeps the "command bodies never call one another"
/// invariant true (see `git/repo_lock.rs`) so the non-reentrant `RwLock` can
/// never be re-acquired on the same repo from a single command.
pub(crate) fn list_worktrees(cwd: &str) -> Result<Vec<WorktreeEntry>, String> {
    let output = git_cmd()
        .args(["worktree", "list", "--porcelain"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to list worktrees: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git worktree list failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries: Vec<WorktreeEntry> = Vec::new();
    let mut current: Option<WorktreeEntry> = None;

    for line in stdout.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(e) = current.take() {
                entries.push(e);
            }
            let path = path.to_string();
            current = Some(WorktreeEntry {
                path,
                branch: String::new(),
                head: String::new(),
                is_main: false,
                is_locked: false,
                lock_reason: None,
                is_bare: false,
                is_prunable: false,
                prunable_reason: None,
            });
        } else if let Some(ref mut e) = current {
            if line == "main" {
                // Attribut explicite depuis git 2.36
                e.is_main = true;
            } else if let Some(head) = line.strip_prefix("HEAD ") {
                e.head = head.to_string();
            } else if let Some(full) = line.strip_prefix("branch ") {
                e.branch = full.strip_prefix("refs/heads/").unwrap_or(full).to_string();
            } else if line == "bare" {
                e.is_bare = true;
            } else if let Some(rest) = line.strip_prefix("locked") {
                e.is_locked = true;
                // Format : "locked" seul ou "locked <raison>" avec raison inline
                let reason = rest.trim();
                if !reason.is_empty() {
                    e.lock_reason = Some(reason.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("prunable") {
                e.is_prunable = true;
                let reason = rest.trim();
                if !reason.is_empty() {
                    e.prunable_reason = Some(reason.to_string());
                }
            } else if line == "detached" {
                e.branch = "(detached HEAD)".to_string();
            }
        }
    }
    if let Some(e) = current.take() {
        entries.push(e);
    }

    // Fallback pour git < 2.36 : l'attribut "main" n'existait pas.
    // Si aucune entrée n'est marquée is_main, on marque la première.
    if !entries.is_empty() && entries.iter().all(|e| !e.is_main) {
        entries[0].is_main = true;
    }

    Ok(entries)
}

#[tauri::command]
pub(crate) async fn git_worktree_add(
    cwd: RepoDir,
    path: String,
    branch: String,
    new_branch: Option<String>,
) -> Result<WorktreeEntry, String> {
    let new_branch = new_branch.filter(|b| !b.is_empty());
    for rev in new_branch.iter().chain([&branch]) {
        check_revision(rev)?;
    }
    let registry = crate::repo_registry::global();
    let target = registry.new_folder(&path, true)?;
    registry.check_new_worktree(Path::new(cwd.as_str()), &target)?;
    // Note, create folders if they dont exist.
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create worktree base directory: {}", e))?;
    }

    let mut cmd = git_cmd();
    cmd.args(["worktree", "add"]);
    if let Some(nb) = &new_branch {
        cmd.arg("-b").arg(nb);
    }
    cmd.arg("--")
        .arg(crate::worktree::hooks::display_path(&target))
        .arg(&branch);

    let output = cmd
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to add worktree: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let resolved_branch = new_branch.as_deref().unwrap_or(&branch).to_string();

    // Récupérer le SHA HEAD réel depuis le nouveau worktree
    let head = git_cmd()
        .args(["rev-parse", "HEAD"])
        .current_dir(&path)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    Ok(WorktreeEntry {
        path,
        branch: resolved_branch,
        head,
        is_main: false,
        is_locked: false,
        lock_reason: None,
        is_bare: false,
        is_prunable: false,
        prunable_reason: None,
    })
}

#[tauri::command]
pub(crate) async fn git_worktree_remove(
    cwd: RepoDir,
    path: String,
    force: Option<bool>,
) -> Result<(), String> {
    git_worktree_remove_impl(cwd.as_str(), &path, force)
}

/// Kept for compatibility; the app removes through `worktree_remove`. Still
/// refuses an untouchable worktree (v3.13, spec §7.1).
pub(crate) fn git_worktree_remove_impl(
    cwd: &str,
    path: &str,
    force: Option<bool>,
) -> Result<(), String> {
    // Git would look for a relative one among the names of the worktrees.
    if !std::path::Path::new(path).is_absolute() {
        return Err(format!("the worktree path must be absolute: {path}"));
    }
    if let (Ok(root), Ok(wt)) = (
        crate::git::safe_repo_path(cwd, "."),
        crate::git::safe_repo_path(path.trim(), "."),
    ) {
        if let Ok(report) = crate::worktree::guard::guard(&root, &wt) {
            crate::worktree::guard::refuse_untouchable(&report, &wt)?;
        }
    }
    let mut cmd = git_cmd();
    cmd.arg("worktree").arg("remove");
    if force.unwrap_or(false) {
        cmd.arg("--force");
    }
    cmd.arg("--").arg(path);

    let output = cmd
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to remove worktree: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git worktree remove failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

/// Forgets the worktrees of `paths` whose folder is gone: the ones the user was
/// shown, never every absent one as `git worktree prune` does. One that came
/// back or was locked since stays.
#[tauri::command]
pub(crate) async fn git_worktree_prune(cwd: RepoDir, paths: Vec<String>) -> Result<(), String> {
    if !cwd.is_checkout() {
        return Err(format!(
            "worktrees are forgotten from the repository or one of its worktrees, \
             not from a folder in it: {}",
            cwd.as_str()
        ));
    }
    if let Some(p) = paths
        .iter()
        .find(|p| !std::path::Path::new(p).is_absolute())
    {
        return Err(format!("the worktree path must be absolute: {p}"));
    }
    let failed: Vec<String> = paths
        .iter()
        .filter_map(|p| {
            crate::worktree::forget::forget_named(cwd.as_str().as_ref(), p.as_ref()).err()
        })
        .collect();
    if failed.is_empty() {
        Ok(())
    } else {
        Err(failed.join("\n"))
    }
}

#[tauri::command]
pub(crate) async fn git_worktree_status_all(
    cwd: RepoDir,
) -> Result<Vec<WorkspaceRepoStatus>, String> {
    let worktrees = list_worktrees(cwd.as_str())?;

    let statuses = worktrees
        .into_par_iter()
        .map(|wt| {
            let path = wt.path.clone();
            let name = wt.branch.trim_start_matches("refs/heads/").to_string();
            if !wt.is_main {
                // A folder that is gone gets the empty status it always had.
                let folder = Path::new(&path);
                let taken =
                    crate::worktree::guard::check_still_linked(Path::new(cwd.as_str()), folder);
                if let (true, Err(error)) = (folder.exists(), taken) {
                    return WorkspaceRepoStatus {
                        path,
                        name,
                        branch: String::new(),
                        ahead: 0,
                        behind: 0,
                        has_upstream: false,
                        modified: 0,
                        conflicted: 0,
                        error: Some(error),
                    };
                }
            }

            let branch = git_cmd()
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(&path)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();

            // Upstream : détecter si une remote est configurée, et extraire ahead/behind
            let upstream_out = git_cmd()
                .args(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
                .current_dir(&path)
                .output()
                .ok()
                .filter(|o| o.status.success());

            let has_upstream = upstream_out.is_some();
            let (ahead, behind) = upstream_out
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .and_then(|s| {
                    let parts: Vec<&str> = s.split_whitespace().collect();
                    if parts.len() == 2 {
                        Some((
                            parts[0].parse::<u32>().unwrap_or(0),
                            parts[1].parse::<u32>().unwrap_or(0),
                        ))
                    } else {
                        None
                    }
                })
                .unwrap_or((0, 0));

            // Status : séparer les fichiers en conflit (UU/AA/DD/AU/UA/DU/UD) des simples modifiés
            let status_out = git_cmd()
                .args(["status", "--porcelain", "--untracked-files=no"])
                .current_dir(&path)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .unwrap_or_default();

            const CONFLICT_CODES: &[&str] = &["UU", "AA", "DD", "AU", "UA", "DU", "UD"];
            let conflicted = status_out
                .lines()
                .filter(|l| l.len() >= 2 && CONFLICT_CODES.contains(&&l[..2]))
                .count() as u32;
            let modified = status_out
                .lines()
                .filter(|l| l.len() >= 2 && !CONFLICT_CODES.contains(&&l[..2]))
                .count() as u32;

            WorkspaceRepoStatus {
                path,
                name,
                branch,
                ahead,
                behind,
                has_upstream,
                modified,
                conflicted,
                error: None,
            }
        })
        .collect();

    Ok(statuses)
}

/// Only from the repository's own folder or a linked worktree of it: a folder
/// inside may hold a repository of its own (tracked files that look like one),
/// whose links git would write wherever they say.
#[tauri::command]
pub(crate) async fn git_worktree_repair(cwd: RepoDir, paths: Vec<String>) -> Result<(), String> {
    if !cwd.is_checkout() {
        return Err(format!(
            "worktrees are repaired from the repository or one of its worktrees, \
             not from a folder in it: {}",
            cwd.as_str()
        ));
    }
    let mut cmd = git_cmd();
    cmd.args(["worktree", "repair", "--"]);
    for p in &paths {
        if !std::path::Path::new(p).is_absolute() {
            return Err(format!("the worktree path must be absolute: {p}"));
        }
        if !cwd.has_worktree(std::path::Path::new(p)) {
            return Err(format!("not a worktree of this repository: {p}"));
        }
        cmd.arg(p);
    }
    if let Some(place) = cwd.place_taken(&paths)? {
        return Err(format!(
            "another worktree is now at a place this repository still lists, \
             repairing would take it over: {place}"
        ));
    }
    let output = cmd
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to repair worktrees: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git worktree repair failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

// ─── Git clone / fork ─────────────────────────────────────────

// ─── Clone progress helpers ──────────────────────────────────
//
// `git clone --progress` (and, since v3.10.0, `git fetch --progress`) writes
// progress lines to stderr, mostly terminated by \r (carriage return) for
// in-place updates, not \n. We read stderr in raw chunks, split on both \r
// and \n, and forward each meaningful line over a per-invoke
// `tauri::ipc::Channel<CloneProgress>` (v3.10.0) so CloneModal.vue and the
// header's fetch indicator can render a live progress bar. This replaced a
// global `app_handle.emit("clone-progress", ...)` broadcast, which had no
// way to tell two concurrent operations' streams apart.

/// One progress update sent over an IPC `Channel`. Shared by `git_clone` and
/// `git_fetch`: `git fetch --progress` emits the same "Receiving objects /
/// Resolving deltas" vocabulary as clone, so `parse_clone_progress` handles
/// both without a second shape.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloneProgress {
    stage: String, // "init" | "counting" | "compressing" | "receiving" | "resolving" | "done" | "info"
    percent: f32,  // 0 – 100
    message: String, // raw trimmed line
}

fn extract_percent(line: &str) -> f32 {
    // "Receiving objects:  56% (456/812) ..."
    if let Some(pct_pos) = line.find('%') {
        let before = line[..pct_pos].trim_end();
        if let Some(start) = before.rfind(|c: char| c.is_whitespace()) {
            if let Ok(v) = before[start + 1..].parse::<f32>() {
                return v.clamp(0.0, 100.0);
            }
        }
    }
    0.0
}

fn parse_clone_progress(line: &str) -> Option<CloneProgress> {
    let l = line.trim();
    if l.is_empty() {
        return None;
    }
    if l.starts_with("Cloning into") {
        return Some(CloneProgress {
            stage: "init".into(),
            percent: 0.0,
            message: l.to_string(),
        });
    }
    if l.starts_with("remote: Counting") || l.starts_with("remote: Enumerating") {
        return Some(CloneProgress {
            stage: "counting".into(),
            percent: extract_percent(l),
            message: l.to_string(),
        });
    }
    if l.starts_with("remote: Compressing") {
        return Some(CloneProgress {
            stage: "compressing".into(),
            percent: extract_percent(l),
            message: l.to_string(),
        });
    }
    if l.starts_with("Receiving objects:") {
        return Some(CloneProgress {
            stage: "receiving".into(),
            percent: extract_percent(l),
            message: l.to_string(),
        });
    }
    if l.starts_with("Resolving deltas:") {
        return Some(CloneProgress {
            stage: "resolving".into(),
            percent: extract_percent(l),
            message: l.to_string(),
        });
    }
    if l.contains("done") || l.contains("complete") {
        return Some(CloneProgress {
            stage: "done".into(),
            percent: 100.0,
            message: l.to_string(),
        });
    }
    // Emit unknown lines too so the modal can show them
    Some(CloneProgress {
        stage: "info".into(),
        percent: 0.0,
        message: l.to_string(),
    })
}

/// Reads a child process's piped stderr to completion, parsing each
/// progress line via `parse_clone_progress` and forwarding it over
/// `on_progress`. Splits on both `\r` and `\n` because git rewrites
/// progress lines in place with `\r`. Returns the raw stderr bytes so the
/// caller can build an error message if the process fails.
///
/// Buffers raw bytes (not decoded strings) across reads: a multi-byte UTF-8
/// character can land right on a chunk boundary, and decoding each chunk
/// independently via `from_utf8_lossy` before concatenating would mangle
/// both halves into replacement characters even though the full byte
/// sequence is valid once assembled. `\r`/`\n` are single-byte ASCII values
/// that can never appear inside a multi-byte sequence, so splitting on raw
/// bytes here never itself corrupts a character — only a complete line's
/// bytes are ever decoded, as a whole.
fn stream_progress(
    stderr: &mut impl std::io::Read,
    on_progress: &tauri::ipc::Channel<CloneProgress>,
) -> Vec<u8> {
    let mut all_stderr: Vec<u8> = Vec::new();
    let mut buf = [0u8; 512];
    let mut carry: Vec<u8> = Vec::new();
    loop {
        match stderr.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                all_stderr.extend_from_slice(&buf[..n]);
                carry.extend_from_slice(&buf[..n]);
                let mut line_start = 0;
                for i in 0..carry.len() {
                    if carry[i] == b'\r' || carry[i] == b'\n' {
                        let line = String::from_utf8_lossy(&carry[line_start..i]);
                        if let Some(prog) = parse_clone_progress(&line) {
                            let _ = on_progress.send(prog);
                        }
                        line_start = i + 1;
                    }
                }
                carry.drain(..line_start);
            }
        }
    }
    if let Some(prog) = parse_clone_progress(&String::from_utf8_lossy(&carry)) {
        let _ = on_progress.send(prog);
    }
    all_stderr
}

#[tauri::command]
pub(crate) async fn git_clone(
    url: String,
    dest: String,
    on_progress: tauri::ipc::Channel<CloneProgress>,
) -> Result<String, String> {
    let url_trim = url.trim().to_string();
    let dest_trim = dest.trim().to_string();
    if url_trim.is_empty() {
        return Err("Empty URL".to_string());
    }
    if dest_trim.is_empty() {
        return Err("Empty destination".to_string());
    }
    // A URL starting with `-` lands in an argv slot git parses as an option
    // (`--upload-pack=<cmd>` executes a command for the local and ssh
    // transports). `--` below closes option parsing; this rejects the input
    // outright so a mistyped or pasted `-`-prefixed URL can never reach it.
    if url_trim.starts_with('-') {
        return Err("Invalid URL".to_string());
    }

    let target = crate::commands::repo_registry::clone_destination(&dest_trim)?;

    let _t0 = Instant::now();

    // --progress forces git to emit progress even when stderr is not a tty.
    // `--` keeps a `-`-prefixed URL or destination positional.
    let mut child = git_cmd()
        .args(["clone", "--progress", "--", &url_trim])
        .arg(crate::worktree::hooks::display_path(&target))
        .stderr(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn git clone: {}", e))?;

    let all_stderr = if let Some(mut stderr) = child.stderr.take() {
        stream_progress(&mut stderr, &on_progress)
    } else {
        Vec::new()
    };

    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for git clone: {}", e))?;
    record_cmd(
        &format!("git clone {}", url_trim),
        &dest_trim,
        _t0.elapsed().as_millis() as u64,
        status.code().unwrap_or(-1),
    );

    if !status.success() {
        let stderr_text = String::from_utf8_lossy(&all_stderr).trim().to_string();
        return Err(if stderr_text.is_empty() {
            "git clone failed".to_string()
        } else {
            stderr_text
        });
    }

    // Before "done": the frontend opens the folder as soon as it hears it.
    crate::commands::repo_registry::register_clone(&target);

    // Send final "done" event
    let _ = on_progress.send(CloneProgress {
        stage: "done".into(),
        percent: 100.0,
        message: "Clone complete".to_string(),
    });

    Ok(dest_trim)
}

#[cfg(test)]
mod clone_fetch_channel_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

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
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "gitwand-clone-fetch-channel-test-{}-{}-{}",
                pid, n, nanos
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git_ok(&["init", "-q", "-b", "main"]);
            repo.git_ok(&["config", "user.name", "Test"]);
            repo.git_ok(&["config", "user.email", "test@example.com"]);
            repo.git_ok(&["config", "commit.gpgsign", "false"]);
            repo
        }
        fn cwd(&self) -> String {
            self.path.to_str().unwrap().to_string()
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
        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
    }

    fn make_bare_remote() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gitwand-clone-fetch-channel-bare-{}-{}-{}",
            pid, n, nanos
        ));
        let out = Command::new(git_binary())
            .args(["init", "--bare", "-q", "-b", "main"])
            .arg(&dir)
            .output()
            .expect("git init --bare spawn");
        assert!(
            out.status.success(),
            "git init --bare failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        dir
    }

    /// Collects every `CloneProgress` sent over a Channel into a shared Vec,
    /// decoding via `serde_json::Value` rather than adding a test-only
    /// `Deserialize` impl to the production struct.
    fn collecting_channel() -> (
        tauri::ipc::Channel<CloneProgress>,
        Arc<Mutex<Vec<serde_json::Value>>>,
    ) {
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_clone = received.clone();
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
                    received_clone.lock().unwrap().push(v);
                }
            }
            Ok(())
        });
        (channel, received)
    }

    #[test]
    fn a_look_that_waits_for_a_write_holds_no_worker() {
        use std::future::Future;
        let repo = TempRepo::new();
        let cwd = RepoDir::opened_for_test(&repo.path);
        let write = repo_lock::write(cwd.as_str());
        let (told, polled) = std::sync::mpsc::channel();
        let look = std::thread::spawn(move || {
            let mut look = Box::pin(git_check_embedded_repo(cwd, "none".to_string()));
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            let is_pending = look.as_mut().poll(&mut cx).is_pending();
            let _ = told.send(is_pending);
            if is_pending {
                let _ = tauri::async_runtime::block_on(look);
            }
        });
        let pending = polled.recv_timeout(std::time::Duration::from_secs(5));
        drop(write);
        look.join().unwrap();
        assert_eq!(pending, Ok(true), "it waited on the thread that polls it");
    }

    #[test]
    fn git_fetch_streams_progress_and_advances_remote_tracking_ref() {
        let bare = make_bare_remote();

        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "origin", "main"]);

        // A second working copy pushes a new commit to the shared remote so
        // `repo`'s upcoming fetch has objects to transfer.
        let pusher = TempRepo::new();
        pusher.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        pusher.git_ok(&["fetch", "-q", "origin", "main"]);
        pusher.git_ok(&["reset", "-q", "--hard", "origin/main"]);
        pusher.write("b.txt", "2");
        pusher.commit_all("c2");
        pusher.git_ok(&["push", "-q", "origin", "main"]);
        let expected_sha = String::from_utf8_lossy(&pusher.git(&["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();

        let (channel, received) = collecting_channel();
        let result = tauri::async_runtime::block_on(git_fetch(
            RepoDir::opened_for_test(&repo.path),
            channel,
            None,
        ))
        .expect("git_fetch failed");
        assert!(result.success, "fetch should succeed: {}", result.message);

        let new_sha = String::from_utf8_lossy(&repo.git(&["rev-parse", "origin/main"]).stdout)
            .trim()
            .to_string();
        assert_eq!(
            new_sha, expected_sha,
            "origin/main must advance to the pushed commit after fetch"
        );

        let msgs = received.lock().unwrap();
        assert!(
            !msgs.is_empty(),
            "expected at least the synthetic 'done' progress event"
        );
        assert!(
            msgs.iter()
                .any(|m| m.get("stage").and_then(|s| s.as_str()) == Some("done")),
            "expected a 'done' stage event on success, got {:?}",
            *msgs
        );

        let _ = std::fs::remove_dir_all(&bare);
    }

    /// A `Read` impl that yields exactly one caller-supplied chunk per
    /// `read()` call — used to force `stream_progress` to see a multi-byte
    /// UTF-8 character split across two separate reads, which a real pipe
    /// can do at any byte offset regardless of character boundaries.
    struct ChunkedReader {
        chunks: std::collections::VecDeque<Vec<u8>>,
    }
    impl std::io::Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.chunks.pop_front() {
                Some(chunk) => {
                    let n = chunk.len().min(buf.len());
                    buf[..n].copy_from_slice(&chunk[..n]);
                    Ok(n)
                }
                None => Ok(0),
            }
        }
    }

    /// Regression for the multi-byte UTF-8 chunk-boundary corruption
    /// (adversarial review of PR #178, Minor 2): decoding each raw chunk
    /// independently via `String::from_utf8_lossy` before concatenating with
    /// the carry buffer mangles a character split across the boundary into
    /// replacement characters, even though the full byte sequence is valid
    /// UTF-8 once assembled.
    #[test]
    fn stream_progress_handles_multibyte_utf8_split_across_chunks() {
        let line = "remote: 日本語ブランチ\n";
        let bytes = line.as_bytes();
        // "remote: " is 8 ASCII bytes; "日" is E6 97 A5. Split after the
        // second byte of that 3-byte sequence, mid-character.
        let split_at = 8 + 2;
        let (first, second) = bytes.split_at(split_at);

        let mut reader = ChunkedReader {
            chunks: std::collections::VecDeque::from(vec![first.to_vec(), second.to_vec()]),
        };
        let (channel, received) = collecting_channel();

        stream_progress(&mut reader, &channel);

        let msgs = received.lock().unwrap();
        assert!(
            msgs.iter()
                .any(|m| { m.get("message").and_then(|s| s.as_str()) == Some(line.trim()) }),
            "expected the multi-byte line to decode intact, got {:?}",
            *msgs
        );
        assert!(
            !msgs.iter().any(|m| {
                m.get("message")
                    .and_then(|s| s.as_str())
                    .is_some_and(|s| s.contains('\u{FFFD}'))
            }),
            "no message should contain a UTF-8 replacement character, got {:?}",
            *msgs
        );
    }

    /// #287 follow-up: the 30 s background fetch forced a log reload every
    /// time, which cut the Git Tree back to the viewed depth and refilled it,
    /// even when the fetch brought nothing. `refs_changed` tells the caller.
    #[test]
    fn git_fetch_reports_whether_refs_changed() {
        let bare = make_bare_remote();
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "origin", "main"]);
        repo.git_ok(&["fetch", "-q", "origin"]);

        let (channel, _) = collecting_channel();
        let idle = tauri::async_runtime::block_on(git_fetch(
            RepoDir::opened_for_test(&repo.path),
            channel,
            None,
        ))
        .unwrap();
        assert!(idle.success, "{}", idle.message);
        assert_eq!(
            idle.refs_changed,
            Some(false),
            "a fetch that brings nothing changes no ref"
        );

        let pusher = TempRepo::new();
        pusher.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        pusher.git_ok(&["fetch", "-q", "origin", "main"]);
        pusher.git_ok(&["reset", "-q", "--hard", "origin/main"]);
        pusher.write("b.txt", "2");
        pusher.commit_all("c2");
        pusher.git_ok(&["push", "-q", "origin", "main"]);

        let (channel, _) = collecting_channel();
        let moved = tauri::async_runtime::block_on(git_fetch(
            RepoDir::opened_for_test(&repo.path),
            channel,
            None,
        ))
        .unwrap();
        assert!(moved.success, "{}", moved.message);
        assert_eq!(moved.refs_changed, Some(true), "origin/main moved");

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_fetch_reports_failure_without_a_done_event() {
        let repo = TempRepo::new();
        // A remote pointing at a path that isn't a git repository — `git
        // fetch` must fail cleanly rather than hang, and must not claim
        // success via a "done" event. (An unconfigured `origin` is not
        // enough to exercise this: `git fetch` with no remotes at all is a
        // silent no-op that exits 0.)
        repo.git_ok(&["remote", "add", "origin", "/no/such/path"]);
        let (channel, received) = collecting_channel();
        let result = tauri::async_runtime::block_on(git_fetch(
            RepoDir::opened_for_test(&repo.path),
            channel,
            None,
        ))
        .expect("git_fetch command itself should not error");
        assert!(!result.success, "fetch with no remote must fail");
        assert!(!result.message.is_empty(), "failure must carry a message");

        let msgs = received.lock().unwrap();
        assert!(
            !msgs
                .iter()
                .any(|m| m.get("stage").and_then(|s| s.as_str()) == Some("done")),
            "a failed fetch must not send a 'done' event, got {:?}",
            *msgs
        );
    }

    #[test]
    fn git_clone_streams_progress_and_returns_dest() {
        let bare = make_bare_remote();
        let seed = TempRepo::new();
        seed.write("a.txt", "1");
        seed.commit_all("c1");
        seed.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        seed.git_ok(&["push", "-q", "origin", "main"]);

        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dest = std::env::temp_dir().join(format!(
            "gitwand-clone-fetch-channel-dest-{}-{}",
            std::process::id(),
            n
        ));

        crate::commands::repo_registry::remember_parent(&std::env::temp_dir()).unwrap();
        let (channel, received) = collecting_channel();
        let result = tauri::async_runtime::block_on(git_clone(
            bare.to_str().unwrap().to_string(),
            dest.to_str().unwrap().to_string(),
            channel,
        ));
        assert!(result.is_ok(), "git_clone failed: {:?}", result.err());
        assert_eq!(result.unwrap(), dest.to_str().unwrap());
        assert!(
            dest.join("a.txt").exists(),
            "cloned repo should contain a.txt"
        );

        let msgs = received.lock().unwrap();
        assert!(
            msgs.iter()
                .any(|m| m.get("stage").and_then(|s| s.as_str()) == Some("done")),
            "expected a 'done' stage event, got {:?}",
            *msgs
        );

        let _ = std::fs::remove_dir_all(&bare);
        let _ = std::fs::remove_dir_all(&dest);
    }

    /// How the process-wide registry holds exactly `dir`, if it does.
    fn opened_via(dir: &std::path::Path) -> Option<crate::repo_registry::Via> {
        let path = crate::repo_registry::plain_path(dir);
        crate::repo_registry::global()
            .list()
            .into_iter()
            .find(|e| e.path == path)
            .map(|e| e.via)
    }

    #[test]
    fn git_clone_writes_and_opens_only_under_a_picked_parent() {
        use crate::repo_registry::Via;
        let source = crate::worktree::test_support::TempRepo::new();
        let parent = source.sandbox.join("parent");
        std::fs::create_dir(&parent).unwrap();
        let clone = |url: &std::path::Path, name: &str| {
            tauri::async_runtime::block_on(git_clone(
                url.to_str().unwrap().to_string(),
                parent.join(name).to_str().unwrap().to_string(),
                collecting_channel().0,
            ))
        };

        let err = clone(&source.path, "new").unwrap_err();
        assert!(err.contains("was not picked in this session"), "{err}");
        assert!(!parent.join("new").exists());

        crate::commands::repo_registry::remember_parent(&parent).unwrap();
        clone(&source.path, "new").unwrap();
        assert_eq!(opened_via(&parent.join("new")), Some(Via::Clone));

        // A failed clone opens nothing, even over an empty folder.
        std::fs::create_dir(parent.join("failed")).unwrap();
        clone(&source.sandbox.join("absent"), "failed").unwrap_err();
        assert_eq!(opened_via(&parent.join("failed")), None);
    }

    #[test]
    fn gh_fork_writes_and_opens_only_under_a_picked_parent() {
        use crate::repo_registry::Via;
        let source = crate::worktree::test_support::TempRepo::new();
        let parent = source.sandbox.join("parent");
        std::fs::create_dir(&parent).unwrap();
        let given = parent.to_str().unwrap();
        // Stands for `gh`: clones what the URL names into its working folder.
        let gh = |url: &str, cwd: &str| {
            Command::new(git_binary())
                .args(["clone", "-q", "--", url])
                .current_dir(cwd)
                .output()
        };
        let never = |_: &str, _: &str| -> std::io::Result<std::process::Output> {
            panic!("gh was started")
        };
        let url = source.path.to_str().unwrap();

        let err = gh_fork_inner(url, given, never).unwrap_err();
        assert!(err.contains("was not picked in this session"), "{err}");

        crate::commands::repo_registry::remember_parent(&parent).unwrap();
        assert!(gh_fork_inner("--help/x", given, never).is_err());
        for name in [".GIT", "git~1"] {
            let err = gh_fork_inner(&format!("https://h/o/{name}"), given, never).unwrap_err();
            assert!(err.contains("reserved by Git"), "{err}");
        }
        assert!(gh_fork_inner("https://h/..", given, never).is_err());
        gh_fork_inner("/gitwand-nope/failed", given, gh).unwrap_err();
        assert_eq!(opened_via(&parent.join("failed")), None);

        let dest = gh_fork_inner(url, given, gh).unwrap();
        assert_eq!(dest, format!("{given}/repo"));
        assert_eq!(opened_via(&parent.join("repo")), Some(Via::Clone));
        // Already there: `gh` could only clone elsewhere.
        assert!(gh_fork_inner(url, given, never).is_err());
    }

    /// A repository whose tracked files are the inside of a git folder,
    /// cloned as `<parent>/.git`, makes every plain folder below `<parent>` a
    /// working tree of it: git then runs the commands its `config` names.
    #[test]
    fn git_clone_refuses_to_make_a_git_folder() {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let parent = std::env::temp_dir().join(format!(
            "gitwand-clone-git-folder-{}-{}",
            std::process::id(),
            n
        ));
        std::fs::create_dir_all(parent.join("plain")).unwrap();
        let parent = TempRepo { path: parent };
        let parent = parent.path.as_path();
        let marker = parent.join("ran");
        let seed = TempRepo::new();
        seed.write("HEAD", "ref: refs/heads/main\n");
        seed.write(
            "config",
            &format!(
                "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = \"touch '{}'; false\"\n",
                marker.display().to_string().replace('\\', "/")
            ),
        );
        seed.write("objects/keep", "");
        seed.write("refs/keep", "");
        seed.commit_all("looks like a git folder");

        let mut names = vec![".git", ".GIT", ".git/", ".git/sub"];
        if cfg!(windows) {
            names.extend([".git.", ".git ", "git~1", ".git::$INDEX_ALLOCATION"]);
        }
        for name in names {
            let dest = format!("{}/{}", parent.display(), name);
            let (channel, _) = collecting_channel();
            let result =
                tauri::async_runtime::block_on(git_clone(seed.cwd(), dest.clone(), channel));
            // What the user would do next, in a neighbouring plain folder.
            let _ = git_cmd()
                .args(["status"])
                .current_dir(parent.join("plain"))
                .output();
            assert!(!marker.exists(), "git ran the cloned config for {dest}");
            let err = result.expect_err(&dest);
            assert!(err.contains("reserved by Git"), "{dest}: {err}");
            assert!(!parent.join(".git").exists(), "{dest} was created");
        }
    }

    #[test]
    fn local_addresses_of_submodules() {
        for (url, local) in [
            ("https://h/a.git", false),
            ("git@h:a/b.git", false),
            ("ssh://git@h/a", false),
            ("/a/b", true),
            ("a/b:c", true),
            ("file:///a", true),
            ("File://h/a", true),
            ("C:/a", cfg!(windows)),
        ] {
            assert_eq!(is_local_url(url), local, "{url}");
        }
        for (url, depth) in [
            ("https://h/a/b.git", 2),
            ("https://h", 0),
            ("git@h:a/b/", 2),
            ("h:a", 1),
        ] {
            assert_eq!(url_depth(url), depth, "{url}");
        }
    }

    #[test]
    fn submodules_and_worktrees_refuse_a_git_folder_name() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");
        let err = tauri::async_runtime::block_on(git_submodule_add(
            RepoDir::opened_for_test(&repo.path),
            repo.cwd(),
            "sub/.git".to_string(),
        ))
        .unwrap_err();
        assert!(err.contains("reserved by Git"), "{err}");
        let err = tauri::async_runtime::block_on(git_worktree_add(
            crate::repo_registry::RepoDir::opened_for_test(&repo.path),
            repo.path.join("wt/.GIT").to_string_lossy().into_owned(),
            "main".to_string(),
            Some("b".to_string()),
        ))
        .err()
        .unwrap();
        assert!(err.contains("reserved by Git"), "{err}");
        assert!(!repo.path.join("sub").exists() && !repo.path.join("wt").exists());
        assert!(check_new_folder_name("/r/.git/tree").is_ok());
    }

    #[test]
    fn git_folder_names() {
        for name in [
            ".git",
            ".GIT",
            ".Git",
            ".git.",
            ".git ",
            ".git. .",
            "git~1",
            "GIT~1",
            ".git::$INDEX_ALLOCATION",
            ".git:x",
            ".g\u{200c}it",
            "\u{feff}.git",
        ] {
            assert!(is_git_folder_name(name), "{name:?}");
        }
        for name in [
            "git",
            ".github",
            ".gitignore",
            "repo.git",
            "git~2",
            "my.git",
            ".gitwand",
            "",
            ".",
        ] {
            assert!(!is_git_folder_name(name), "{name:?}");
        }
    }
}

/// A folder name without what a disk ignores in it: its case, the Windows
/// spellings of the same folder (trailing dots and spaces, an alternate
/// stream) and the invisible characters HFS+ ignores.
fn plain_folder_name(name: &str) -> String {
    let visible: String = name
        .chars()
        .filter(|c| {
            !matches!(*c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}')
        })
        .collect();
    let base = visible.split(':').next().unwrap_or_default();
    base.trim_end_matches(['.', ' ']).to_lowercase()
}

/// True for a folder name git could take for its own `.git`, in any spelling,
/// `git~1` (its short name on Windows) included.
pub(crate) fn is_git_folder_name(name: &str) -> bool {
    let base = plain_folder_name(name);
    base == ".git" || base == "git~1"
}

/// Refuse to create a submodule named like a git folder: the
/// plain folders beside it would become its working tree.
fn check_new_folder_name(path: &str) -> Result<(), String> {
    match std::path::Path::new(path).file_name() {
        Some(n) if is_git_folder_name(&n.to_string_lossy()) => {
            Err(format!("This folder name is reserved by Git: {path}"))
        }
        _ => Ok(()),
    }
}

/// Refuse a destination that is, or is inside, a git folder.
pub(crate) fn check_clone_destination(dest: &str) -> Result<(), String> {
    let reserved = std::path::Path::new(dest).components().any(|c| match c {
        std::path::Component::Normal(n) => is_git_folder_name(&n.to_string_lossy()),
        _ => false,
    });
    if reserved {
        Err(format!("This folder name is reserved by Git: {dest}"))
    } else {
        Ok(())
    }
}

/// True for a spelling of `.config`: git reads `~/.config/git/config`, and
/// runs what it says in every repository.
pub(crate) fn is_config_folder_name(name: &str) -> bool {
    // APFS reads the one letter `U+FB01` as `fi`.
    let base = plain_folder_name(name).replace('\u{fb01}', "fi");
    base == ".config" || base == "config~1"
}

/// True for a spelling of `git`, the folder of git's settings in `~/.config`.
pub(crate) fn is_git_settings_folder_name(name: &str) -> bool {
    plain_folder_name(name) == "git"
}

#[tauri::command]
pub(crate) async fn gh_fork(url: String, parent_dir: String) -> Result<String, String> {
    gh_fork_inner(&url, &parent_dir, |url, parent| {
        hidden_cmd("gh")
            .args(["repo", "fork", url, "--clone", "--remote-name=upstream"])
            .current_dir(parent)
            .output()
    })
}

/// `fork` runs `gh` for a URL in a folder (a stand-in in the tests).
fn gh_fork_inner(
    url: &str,
    parent_dir: &str,
    fork: impl FnOnce(&str, &str) -> std::io::Result<std::process::Output>,
) -> Result<String, String> {
    let url_trim = url.trim();
    let parent_trim = parent_dir.trim();
    if url_trim.is_empty() {
        return Err("Empty URL".to_string());
    }
    if parent_trim.is_empty() {
        return Err("Empty destination".to_string());
    }

    // Never let gh parse the URL as an option, as in `git_clone`.
    if url_trim.starts_with('-') {
        return Err("Invalid URL".to_string());
    }

    let repo_name = repo_name_from_url(url_trim)
        .ok_or_else(|| "Could not derive repo name from URL".to_string())?;
    let dest = format!("{}/{}", parent_trim.trim_end_matches('/'), repo_name);
    let target = crate::commands::repo_registry::clone_destination(&dest)?;
    let parent = target
        .parent()
        .map(crate::worktree::hooks::display_path)
        .ok_or_else(|| "Invalid destination".to_string())?;

    let output = fork(url_trim, &parent)
        .map_err(|e| format!("Failed to spawn gh: {} (is GitHub CLI installed?)", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            "gh repo fork failed".to_string()
        };
        return Err(detail);
    }

    crate::commands::repo_registry::register_clone(&target);
    Ok(dest)
}

// ─── Git hooks ─────────────────────────────────────────────

/// The pre-commit hook's text, `None` when there is none (a linked worktree
/// has no hooks folder of its own). Its own command because `RepoDir::file`
/// never gives a file of the git folder: this one path, and no other.
#[tauri::command]
pub(crate) async fn git_hook_read_pre_commit(cwd: RepoDir) -> Result<Option<String>, String> {
    let hook = safe_repo_path(cwd.as_str(), ".git/hooks/pre-commit")?;
    if !hook.is_file() {
        return Ok(None);
    }
    std::fs::read_to_string(&hook)
        .map(Some)
        .map_err(|e| format!("Failed to read the pre-commit hook: {e}"))
}

/// The hooks folder, which may be a link inside the repository only.
fn hooks_dir(cwd: &RepoDir) -> Result<PathBuf, String> {
    safe_repo_path(cwd.as_str(), ".git/hooks")
}

fn check_hook_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.contains(['/', '\\', '.']) {
        return Err(format!("Invalid hook name: {}", name));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_hook_list(cwd: RepoDir) -> Result<Vec<HookEntry>, String> {
    let hooks_dir = hooks_dir(&cwd)?;

    if !hooks_dir.exists() {
        return Ok(Vec::new());
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut entries: Vec<HookEntry> = Vec::new();

    let read_dir = std::fs::read_dir(&hooks_dir)
        .map_err(|e| format!("Failed to read hooks directory: {}", e))?;

    for entry in read_dir.flatten() {
        let fname = entry.file_name().to_string_lossy().to_string();

        if fname.ends_with(".sample") {
            continue;
        }

        let (name, enabled) = if fname.ends_with(".disabled") {
            (fname[..fname.len() - ".disabled".len()].to_string(), false)
        } else {
            (fname.clone(), true)
        };

        if seen.contains(&name) {
            continue;
        }
        seen.insert(name.clone());

        let path = hooks_dir.join(&fname);

        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(&path)
                .map(|m| m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
        };
        #[cfg(not(unix))]
        let executable = true;

        // A link out of the repository is listed, but what it holds is not
        // shown.
        let preview = safe_repo_path(cwd.as_str(), &format!(".git/hooks/{fname}"))
            .and_then(|p| std::fs::read_to_string(p).map_err(|e| e.to_string()))
            .unwrap_or_default()
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .chars()
            .take(80)
            .collect();

        entries.push(HookEntry {
            name,
            enabled,
            executable,
            preview,
        });
    }

    entries.sort_by(|a, b| {
        let ai = HOOK_NAMES.iter().position(|&n| n == a.name);
        let bi = HOOK_NAMES.iter().position(|&n| n == b.name);
        match (ai, bi) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.name.cmp(&b.name),
        }
    });

    Ok(entries)
}

#[tauri::command]
pub(crate) async fn git_hook_toggle(
    cwd: RepoDir,
    name: String,
    enabled: bool,
) -> Result<(), String> {
    check_hook_name(&name)?;
    let hooks_dir = hooks_dir(&cwd)?;

    let enabled_path = hooks_dir.join(&name);
    let disabled_path = hooks_dir.join(format!("{}.disabled", name));

    if enabled {
        if disabled_path.exists() {
            std::fs::rename(&disabled_path, &enabled_path)
                .map_err(|e| format!("Failed to enable hook: {}", e))?;
        }
    } else {
        if enabled_path.exists() {
            std::fs::rename(&enabled_path, &disabled_path)
                .map_err(|e| format!("Failed to disable hook: {}", e))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_hook_create(
    cwd: RepoDir,
    name: String,
    content: String,
) -> Result<(), String> {
    check_hook_name(&name)?;
    let hooks_dir = hooks_dir(&cwd)?;

    std::fs::create_dir_all(&hooks_dir)
        .map_err(|e| format!("Failed to create hooks directory: {}", e))?;

    let hook_path = writable(
        safe_repo_path(cwd.as_str(), &format!(".git/hooks/{name}"))?,
        &name,
    )?;

    let script = if content.starts_with("#!") {
        content.clone()
    } else {
        format!("#!/usr/bin/env bash\n{}", content)
    };

    std::fs::write(&hook_path, script).map_err(|e| format!("Failed to write hook: {}", e))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&hook_path)
            .map_err(|e| format!("Failed to read hook metadata: {}", e))?
            .permissions();
        perms.set_mode(perms.mode() | 0o755);
        std::fs::set_permissions(&hook_path, perms)
            .map_err(|e| format!("Failed to set hook permissions: {}", e))?;
    }

    Ok(())
}

#[tauri::command]
pub(crate) async fn git_hook_delete(cwd: RepoDir, name: String) -> Result<(), String> {
    check_hook_name(&name)?;
    let hooks_dir = hooks_dir(&cwd)?;

    let enabled_path = hooks_dir.join(&name);
    let disabled_path = hooks_dir.join(format!("{}.disabled", name));

    if enabled_path.exists() {
        std::fs::remove_file(&enabled_path).map_err(|e| format!("Failed to delete hook: {}", e))?;
    }
    if disabled_path.exists() {
        let _ = std::fs::remove_file(&disabled_path);
    }

    Ok(())
}

// ─── Agent sessions ───────────────────────────────────────────

fn active_cwds_for_tool(tool_name: &str) -> HashSet<String> {
    let mut cwds = HashSet::new();

    // ── lsof approach ───────────────────────────────────────
    let lsof = std::process::Command::new("lsof")
        .args(["-a", "-d", "cwd", "-c", tool_name, "-F", "n"])
        .output();
    if let Ok(out) = lsof {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Some(path) = line.strip_prefix('n') {
                    cwds.insert(path.to_string());
                }
            }
            return cwds; // lsof succeeded — done
        }
    }

    // ── Linux /proc fallback ─────────────────────────────────
    #[cfg(target_os = "linux")]
    if let Ok(entries) = std::fs::read_dir("/proc") {
        for entry in entries.flatten() {
            let pid_path = entry.path();
            if !entry
                .file_name()
                .to_string_lossy()
                .chars()
                .all(|c| c.is_ascii_digit())
            {
                continue;
            }
            let exe_path = pid_path.join("exe");
            if let Ok(exe) = std::fs::read_link(&exe_path) {
                let basename = exe.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if !basename
                    .to_lowercase()
                    .starts_with(&tool_name.to_lowercase())
                {
                    continue;
                }
            } else {
                continue;
            }
            if let Ok(cwd) = std::fs::read_link(pid_path.join("cwd")) {
                if let Some(s) = cwd.to_str() {
                    cwds.insert(s.to_string());
                }
            }
        }
    }

    cwds
}

fn detect_agent_tool(worktree_path: &str) -> Option<String> {
    let base = std::path::Path::new(worktree_path);
    if base.join(".claude").is_dir() {
        return Some("claude".to_string());
    }
    if base.join(".cursor").is_dir() {
        return Some("cursor".to_string());
    }
    if base.join(".windsurf").is_dir() {
        return Some("windsurf".to_string());
    }
    if base.join(".mcp.json").exists() {
        return Some("other".to_string());
    }
    None
}

#[tauri::command]
pub(crate) async fn agent_session_list(cwd: RepoDir) -> Result<Vec<AgentSession>, String> {
    let path = PathBuf::from(cwd.as_str());
    let worktrees = list_worktrees(&path.to_string_lossy())?;

    let mut cwds_cache: HashMap<String, HashSet<String>> = HashMap::new();

    let sessions: Vec<AgentSession> = worktrees
        .into_iter()
        // Another repository may be at a place this one still lists.
        .filter(|wt| wt.is_main || cwd.has_worktree(Path::new(&wt.path)))
        .filter_map(|wt| {
            let tool = detect_agent_tool(&wt.path)?;

            let active_cwds = cwds_cache
                .entry(tool.clone())
                .or_insert_with(|| active_cwds_for_tool(&tool));
            let active = active_cwds.contains(&wt.path);

            let branch = git_cmd()
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(&wt.path)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| wt.branch.trim_start_matches("refs/heads/").to_string());

            let (ahead, behind) = git_cmd()
                .args(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
                .current_dir(&wt.path)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .and_then(|s| {
                    let v: Vec<&str> = s.split_whitespace().collect();
                    if v.len() == 2 {
                        Some((
                            v[0].parse::<u32>().unwrap_or(0),
                            v[1].parse::<u32>().unwrap_or(0),
                        ))
                    } else {
                        None
                    }
                })
                .unwrap_or((0, 0));

            let modified = git_cmd()
                .args(["status", "--porcelain", "--untracked-files=no"])
                .current_dir(&wt.path)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.lines().filter(|l| !l.is_empty()).count() as u32)
                .unwrap_or(0);

            Some(AgentSession {
                path: wt.path,
                branch,
                tool,
                active,
                ahead,
                behind,
                modified,
            })
        })
        .collect();

    Ok(sessions)
}

#[tauri::command]
pub(crate) async fn agent_session_launch(cwd: RepoDir, tool: String) -> Result<(), String> {
    let binary = match tool.as_str() {
        "cursor" => "cursor",
        "windsurf" => "windsurf",
        _ => "claude",
    };

    hidden_cmd(binary)
        .current_dir(cwd.as_str())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to launch {}: {}", binary, e))?;

    Ok(())
}

// ─── Shortlog ────────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_shortlog(cwd: RepoDir) -> Result<Vec<ShortlogEntry>, String> {
    let output = git_cmd()
        // `--all` (not HEAD): count every author's commits across all branches,
        // independent of the checked-out branch — matches the dashboard's
        // all-branches contributor totals.
        // `--exclude` before `--all`: Time Machine snapshot refs (v3.8) are
        // authored by the app, not by a contributor.
        .args([
            "shortlog",
            "-sne",
            "--exclude=refs/gitwand/snapshots/*",
            "--all",
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git shortlog: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut entries: Vec<ShortlogEntry> = stdout.lines().filter_map(parse_shortlog_line).collect();
    entries.sort_by_key(|b| std::cmp::Reverse(b.count));
    Ok(entries)
}

/// Per-author line churn across all branches: sum of insertions and deletions
/// over every non-merge commit. Uses `--numstat` with a NUL-prefixed author
/// email marker line per commit (`%x00%ae`) so the two output shapes never
/// collide — an author email can otherwise look like a numstat path.
///
/// Binary files render as `-\t-` in numstat and parse to 0/0, so they're
/// ignored. Keyed by raw email; the frontend folds these into the same merged
/// identities the contributor cards use.
#[tauri::command]
pub(crate) async fn git_author_line_stats(cwd: RepoDir) -> Result<Vec<AuthorLineStat>, String> {
    let output = git_cmd()
        .args([
            "log",
            // Same exclusion as the shortlog above: a snapshot commit's tree
            // would otherwise register as churn against its author.
            "--exclude=refs/gitwand/snapshots/*",
            "--all",
            "--no-merges",
            "--numstat",
            "--pretty=format:%x00%ae",
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git log --numstat: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut totals: HashMap<String, (u64, u64)> = HashMap::new();
    let mut current = String::new();
    for line in stdout.lines() {
        if let Some(email) = line.strip_prefix('\0') {
            current = email.to_string();
            continue;
        }
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let added = parts
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let deleted = parts
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if added == 0 && deleted == 0 {
            continue;
        }
        let e = totals.entry(current.clone()).or_insert((0, 0));
        e.0 += added;
        e.1 += deleted;
    }

    let mut stats: Vec<AuthorLineStat> = totals
        .into_iter()
        .map(|(email, (added, deleted))| AuthorLineStat {
            email,
            added,
            deleted,
        })
        .collect();
    stats.sort_by_key(|b| std::cmp::Reverse(b.added + b.deleted));
    Ok(stats)
}

/// Top author (most commits) on each branch — counting only the commits that
/// are unique to the branch, i.e. the `<base>..<branch>` range where `<base>`
/// is the repo's main branch. This is the person who did most of the work *on
/// that branch*, not the most prolific author across its whole history.
///
/// For the base branch itself (or any branch with no commits ahead of base)
/// the range is empty, so we fall back to the branch's full history.
///
/// Branches are processed in parallel (rayon) since each is an independent
/// `git` spawn — invoked on-demand when the branch picker opens, not on a hot
/// path, but the fan-out keeps it snappy on repos with many branches. Branches
/// with no resolvable author are omitted.
#[tauri::command]
pub(crate) async fn git_branch_top_authors(
    cwd: RepoDir,
    branches: Vec<String>,
    default_branch: Option<String>,
) -> Result<Vec<BranchTopAuthor>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = resolve_default_branch(cwd.as_str(), default_branch.as_deref());
        let results: Vec<BranchTopAuthor> = branches
            .into_par_iter()
            .filter_map(|branch| {
                check_revision(&branch).ok()?;
                // Commits unique to this branch first; fall back to the branch's
                // full history when that range is empty (the base branch itself,
                // or a branch with nothing ahead of base).
                let range = format!("{}..{}", base, branch);
                let top = shortlog_top(cwd.as_str(), &range)
                    .or_else(|| shortlog_top(cwd.as_str(), &branch))?;
                Some(BranchTopAuthor {
                    branch,
                    name: top.name,
                    email: top.email,
                    count: top.count,
                })
            })
            .collect();
        Ok(results)
    })
    .await
    .map_err(|e| format!("git_branch_top_authors join error: {}", e))?
}

/// Author with the most commits in a `git shortlog -sne <revspec>`, or None if
/// the spec resolves to no commits / fails.
fn shortlog_top(cwd: &str, revspec: &str) -> Option<ShortlogEntry> {
    let output = git_cmd()
        .args(["shortlog", "-sne", revspec])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(parse_shortlog_line)
        .max_by_key(|e| e.count)
}

// ─── Git exec / autocomplete ─────────────────────────────────

/// The names of the repository's remotes.
pub(crate) fn remote_names(cwd: &str) -> Result<Vec<String>, String> {
    let out = git_cmd()
        .arg("remote")
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to list the remotes: {e}"))?;
    let names = String::from_utf8_lossy(&out.stdout);
    Ok(names.lines().map(str::to_string).collect())
}

/// Refuses a remote that is not one of the repository's, by its name: git
/// would also take an address, a folder or a program to run (`ext::…`). A
/// listed name is refused too when git would read it as an option.
fn listed_remote(cwd: &str, name: &str) -> Result<(), String> {
    let reads_as_name = !name.is_empty() && !name.starts_with('-');
    if reads_as_name && remote_names(cwd)?.iter().any(|n| n == name) {
        return Ok(());
    }
    Err(format!(
        "not a remote of this repository: {}",
        shown_remote(name)
    ))
}

/// What a refusal may repeat of `given`: a plain name. Anything else may be an
/// address, with a password or a token anywhere in it.
fn shown_remote(given: &str) -> &str {
    let plain = |c: char| c.is_ascii_alphanumeric() || "._-/".contains(c);
    if given.chars().all(plain) {
        given
    } else {
        "it is an address, not a name"
    }
}

// Async + spawn_blocking: a synchronous Tauri command runs on the webview main
// thread, so a slow `git` invocation (e.g. `status` on a large repo, ~1.3s)
// freezes the UI. Offloading the blocking process spawn keeps the UI responsive.
#[tauri::command]
pub(crate) async fn git_exec(cwd: RepoDir, args: Vec<String>) -> Result<TerminalResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::git::exec::check_exec(&args, || remote_names(cwd.as_str()))?;
        // Without a repository `git diff` compares any two files it is given.
        let is_diff = args.iter().any(|a| a == "diff");
        if is_diff && crate::repo_registry::repo_root_of(Path::new(cwd.as_str())).is_none() {
            return Err(format!("not a git repository: {}", cwd.as_str()));
        }

        let output = git_cmd()
            .args(&args)
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("Failed to execute git command: {}", e))?;

        Ok(TerminalResult {
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
            exit_code: output.status.code().unwrap_or(-1),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn git_autocomplete(cwd: RepoDir, partial: String) -> Result<Vec<String>, String> {
    let mut suggestions = Vec::new();

    if !partial.contains(' ') {
        let subcommands = [
            "add",
            "bisect",
            "blame",
            "branch",
            "checkout",
            "cherry-pick",
            "clone",
            "commit",
            "config",
            "diff",
            "fetch",
            "grep",
            "init",
            "log",
            "merge",
            "mv",
            "pull",
            "push",
            "rebase",
            "remote",
            "reset",
            "restore",
            "revert",
            "rm",
            "show",
            "stash",
            "status",
            "switch",
            "tag",
        ];
        for cmd in &subcommands {
            if cmd.starts_with(&partial) {
                suggestions.push(cmd.to_string());
            }
        }
    } else {
        let parts: Vec<&str> = partial.splitn(2, ' ').collect();
        let arg_prefix = if parts.len() > 1 {
            parts[1].split_whitespace().last().unwrap_or("")
        } else {
            ""
        };

        let output = git_cmd()
            .args([
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/heads/",
                "refs/tags/",
            ])
            .current_dir(cwd.as_str())
            .output();

        if let Ok(out) = output {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for name in stdout.lines() {
                if name.starts_with(arg_prefix) {
                    suggestions.push(name.to_string());
                }
            }
        }
    }

    Ok(suggestions)
}

// ─── Git config ────────────────────────────────────────────

/// Sets the git every command runs (see `choose_git`). An error says why the
/// default one is used instead.
#[tauri::command]
pub(crate) async fn set_git_config(git_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::git::cmd::choose_git(&git_path))
        .await
        .map_err(|e| e.to_string())?
}

// ─── Conflicted files ──────────────────────────────────────

#[tauri::command]
pub(crate) async fn get_conflicted_files(cwd: RepoDir) -> Result<Vec<String>, String> {
    let _repo = repo_lock::read(cwd.as_str());
    // `-z` => NUL-terminated, verbatim paths; `core.quotePath=false` too, so a
    // non-ASCII name matches the one `git status` gives ("café.txt", not
    // `"caf\303\251.txt"`), whatever the user's config.
    let output = git_cmd()
        .args([
            "-c",
            "core.quotePath=false",
            "diff",
            "--name-only",
            "-z",
            "--diff-filter=U",
        ])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git: {}", e))?;

    if !output.status.success() {
        return Ok(vec![]);
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let files: Vec<String> = stdout
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();

    Ok(files)
}

// ─── Tree conflicts (markerless: modify/delete, both-deleted) ─────

/// Parse `git status --porcelain=v2` and return unmerged paths that are *tree*
/// conflicts (not pure content conflicts). A porcelain-v2 unmerged line looks like:
///   u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
/// where m1/m2/m3 are the octal modes for stages 1/2/3 ("000000" when the stage
/// is absent) and mW is the worktree mode. We treat a path as a tree conflict
/// when NOT (stage2 && stage3), i.e. at least one of ours/theirs is missing —
/// modify/delete, both-deleted, add/delete. Pure content conflicts (UU, AA)
/// have both stages and carry `<<<<<<<` markers, so the existing content flow
/// handles them.
fn collect_tree_conflicts(cwd: &str) -> Result<Vec<crate::types::TreeConflict>, String> {
    let output = git_cmd()
        // `-z` => NUL-terminated records with verbatim (un-C-quoted) paths, so a
        // path containing a quote, newline or non-ASCII byte parses correctly.
        .args(["status", "--porcelain=v2", "-z", "--untracked-files=no"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git status: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git status failed: {}", stderr));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut result = Vec::new();
    for record in stdout.split('\0') {
        // Unmerged entries start with "u ".
        let Some(rest) = record.strip_prefix("u ") else {
            continue;
        };
        // Porcelain-v2 unmerged format (10 space-separated tokens):
        //   XY sub m1 m2 m3 mW h1 h2 h3 path
        // splitn(10, ' ') puts path at index 9.
        let mut parts = rest.splitn(10, ' ');
        let code = parts.next().unwrap_or("").to_string(); // XY
        let _sub = parts.next(); // submodule state
        let m1 = parts.next().unwrap_or("000000"); // stage 1 (base)
        let m2 = parts.next().unwrap_or("000000"); // stage 2 (ours)
        let m3 = parts.next().unwrap_or("000000"); // stage 3 (theirs)
        let _mw = parts.next(); // worktree mode
        let _h1 = parts.next();
        let _h2 = parts.next();
        let _h3 = parts.next();
        let path = parts.next().unwrap_or("").to_string(); // remainder = path
        if path.is_empty() {
            continue;
        }
        let has_base = m1 != "000000";
        let has_ours = m2 != "000000";
        let has_theirs = m3 != "000000";
        let kind = if m2 == "160000" || m3 == "160000" {
            Some("submodule")
        } else if m2 == "120000" || m3 == "120000" {
            Some("symlink")
        } else {
            None
        };
        // At least one side missing, or no text to merge.
        if has_ours && has_theirs && kind.is_none() {
            continue;
        }
        result.push(crate::types::TreeConflict {
            path,
            code,
            has_base,
            has_ours,
            has_theirs,
            kind,
        });
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn get_tree_conflicts(
    cwd: RepoDir,
) -> Result<Vec<crate::types::TreeConflict>, String> {
    collect_tree_conflicts(cwd.as_str())
}

// ─── Tree conflict resolution ────────────────────────────────

/// Run a git command (args array, no shell interpolation, paths taken literally)
/// in `cwd`, mapping failure to a message.
fn run_git_checked(cwd: &str, args: &[&str], what: &str) -> Result<(), String> {
    let output = git_literal_cmd()
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git {}: {}", what, e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git {} failed: {}", what, stderr.trim()));
    }
    Ok(())
}

/// The commit a side of a conflicted submodule records; `None` for a file.
fn submodule_side(cwd: &str, path: &str, stage: &str) -> Option<String> {
    let out = git_literal_cmd()
        .args(["ls-files", "-u", "-z", "--", path])
        .current_dir(cwd)
        .output()
        .ok()?;
    let listed = String::from_utf8_lossy(&out.stdout).to_string();
    // <mode> <sha> <stage>\t<path>
    listed.split('\0').find_map(|entry| {
        let (meta, name) = entry.split_once('\t')?;
        let mut parts = meta.split(' ');
        let (mode, sha, n) = (parts.next()?, parts.next()?, parts.next()?);
        (name == path && mode == "160000" && n == stage).then(|| sha.to_string())
    })
}

/// Synchronous implementation — tested directly to avoid async test runtimes.
fn apply_tree_resolution(cwd: &str, path: &str, choice: &str) -> Result<(), String> {
    // Guard against path traversal; we still pass the *relative* path to git.
    safe_repo_entry(cwd, path)?;
    // `checkout --theirs` leaves a submodule where it is, and `add` would then
    // record the commit checked out in it, whichever side was chosen. Its folder
    // is not touched: "update" in the submodule list brings it there.
    let stage = if choice == "ours" { "2" } else { "3" };
    if matches!(choice, "ours" | "theirs") {
        if let Some(sha) = submodule_side(cwd, path, stage) {
            let info = format!("160000,{sha},{path}");
            return run_git_checked(
                cwd,
                &["update-index", "--add", "--cacheinfo", &info],
                "update-index",
            );
        }
    }
    match choice {
        "ours" => {
            run_git_checked(cwd, &["checkout", "--ours", "--", path], "checkout --ours")?;
            run_git_checked(cwd, &["add", "--", path], "add")?;
        }
        "theirs" => {
            run_git_checked(
                cwd,
                &["checkout", "--theirs", "--", path],
                "checkout --theirs",
            )?;
            run_git_checked(cwd, &["add", "--", path], "add")?;
        }
        "delete" => {
            run_git_checked(cwd, &["rm", "-f", "--", path], "rm")?;
        }
        other => return Err(format!("unknown choice: {}", other)),
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn resolve_tree_conflict(
    cwd: RepoDir,
    path: String,
    choice: String,
) -> Result<(), String> {
    apply_tree_resolution(cwd.as_str(), &path, &choice)
}

// ─── Conflict markers left on disk ───────────────────────────

/// The length of the markers git writes in `path`: `conflict-marker-size` of
/// .gitattributes, 7 when it is not a positive number.
fn conflict_marker_size(cwd: &str, path: &str) -> Result<usize, String> {
    let out = git_cmd()
        .args(["check-attr", "-z", "conflict-marker-size", "--", path])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git check-attr: {}", why.trim()));
    }
    // <path> NUL <attribute> NUL <value> NUL
    let value = out.stdout.split(|b| *b == 0).nth(2).unwrap_or_default();
    let digits = value.iter().take_while(|b| b.is_ascii_digit()).count();
    let size = std::str::from_utf8(&value[..digits])
        .ok()
        .and_then(|n| n.parse::<i32>().ok());
    Ok(size.filter(|n| *n > 0).map_or(7, |n| n as usize))
}

/// Whether a line of `bytes` opens or closes a conflict in a file whose markers
/// are `size` long now. Git may have written it with the default length, when
/// the merge itself brought `size`, and writes one character more when both
/// sides renamed the file.
fn has_marker_line(bytes: &[u8], size: usize) -> bool {
    // Without its NULs, UTF-16 reads like the rest.
    let bytes: Vec<u8> = bytes.iter().copied().filter(|b| *b != 0).collect();
    bytes.split(|b| *b == b'\n').any(|line| {
        let Some(c) = line.first().filter(|c| matches!(c, b'<' | b'>')) else {
            return false;
        };
        let n = line.iter().take_while(|b| *b == c).count();
        [7, 8, size, size + 1].contains(&n)
            && matches!(line.get(n), None | Some(b' ' | b'\t' | b'\r'))
    })
}

/// Those of `paths`, named from the root of the checkout as
/// `get_conflicted_files` does, whose file on disk still holds conflict markers.
/// From a sub-folder the root has to be opened too: an error otherwise. In their
/// bytes: `git diff --check` skips a file declared `-diff`, as lockfiles and
/// snapshots often are. A file that is there and cannot be read is an error,
/// not a file without markers.
#[tauri::command]
pub(crate) async fn leftover_conflict_markers(
    cwd: RepoDir,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let _repo = repo_lock::read(cwd.as_str());
    let top = RepoDir::parse(&crate::combined::replay::toplevel(cwd.as_str())?)?;
    let mut left = Vec::new();
    for path in paths {
        safe_repo_entry(top.as_str(), &path)?;
        match std::path::Path::new(top.as_str())
            .join(&path)
            .symlink_metadata()
        {
            // Neither a link nor a submodule holds markers of its own.
            Ok(m) if !m.is_file() => continue,
            Ok(_) => {}
            Err(e) if matches!(e.kind(), NotFound | NotADirectory) => continue,
            Err(e) => return Err(format!("{path}: {e}")),
        }
        let bytes = std::fs::read(top.file(&path)?).map_err(|e| format!("{path}: {e}"))?;
        if has_marker_line(&bytes, conflict_marker_size(top.as_str(), &path)?) {
            left.push(path);
        }
    }
    Ok(left)
}

// ─── Reconstruct content conflict from index stages ──────────

use crate::types::ReconstructedConflict;

/// Read the blob bytes for a given index stage of `path`, or empty if the stage is absent.
fn read_stage_blob(cwd: &str, stage: u8, path: &str) -> Vec<u8> {
    let spec = format!(":{}:{}", stage, path);
    match git_cmd().args(["show", &spec]).current_dir(cwd).output() {
        Ok(o) if o.status.success() => o.stdout,
        _ => Vec::new(),
    }
}

/// Whether .gitattributes declares `path` as `binary`. An attribute that cannot
/// be read is one that is not set.
fn declared_binary(cwd: &str, path: &str) -> bool {
    git_cmd()
        .args(["check-attr", "-z", "binary", "--", path])
        .current_dir(cwd)
        .output()
        // <path> NUL <attribute> NUL <value> NUL
        .is_ok_and(|o| o.status.success() && o.stdout.split(|b| *b == 0).nth(2) == Some(b"set"))
}

/// Reconstruct a content conflict from the index stages. Sync so it is unit-testable
/// without an async runtime; the #[tauri::command] is a thin wrapper.
fn reconstruct_conflict_impl(cwd: &str, path: &str) -> Result<ReconstructedConflict, String> {
    let _ = safe_repo_path(cwd, path)?; // traversal guard

    let base = read_stage_blob(cwd, 1, path); // may be empty (add/add)
    let ours = read_stage_blob(cwd, 2, path);
    let theirs = read_stage_blob(cwd, 3, path);
    if ours.is_empty() && theirs.is_empty() {
        return Err(format!("no index stages for {}", path));
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("gitwand-recon-{}-{}", std::process::id(), nanos));
    std::fs::create_dir_all(&dir).map_err(|e| format!("temp dir: {}", e))?;

    let write_tmp = |name: &str, data: &[u8]| -> Result<std::path::PathBuf, String> {
        let p = dir.join(name);
        std::fs::File::create(&p)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(data)
            })
            .map_err(|e| format!("write {}: {}", name, e))?;
        Ok(p)
    };

    let result = (|| -> Result<String, String> {
        let ours_p = write_tmp("ours", &ours)?;
        let base_p = write_tmp("base", &base)?;
        let theirs_p = write_tmp("theirs", &theirs)?;
        let out = git_cmd()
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
                ours_p.to_str().ok_or("bad temp path")?,
                base_p.to_str().ok_or("bad temp path")?,
                theirs_p.to_str().ok_or("bad temp path")?,
            ])
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("git merge-file: {}", e))?;
        // exit 255 = real error; 0/N = clean/conflicts (stdout is the merged content either way)
        if out.status.code() == Some(255) {
            return Err(format!(
                "git merge-file error: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        // Strict, like `read_file`: this text gets resolved and written back.
        String::from_utf8(out.stdout).map_err(|_| format!("{} is not valid UTF-8", path))
    })();

    let _ = std::fs::remove_dir_all(&dir); // always clean up
    let content = result?;

    let wt = std::fs::read(safe_repo_path(cwd, path)?).unwrap_or_default();
    let wt_matches_side = (!ours.is_empty() && wt == ours) || (!theirs.is_empty() && wt == theirs);

    Ok(ReconstructedConflict {
        content,
        wt_matches_side,
        declared_binary: declared_binary(cwd, path),
    })
}

#[tauri::command]
pub(crate) async fn reconstruct_conflict(
    cwd: RepoDir,
    path: String,
) -> Result<ReconstructedConflict, String> {
    reconstruct_conflict_impl(cwd.as_str(), &path)
}

// ─── Git remote info ─────────────────────────────────────────

/// Timeout for the `glab`/`gh` `auth status` probes below — best-effort,
/// bounded so a missing or hanging CLI degrades to "unknown" instead of
/// blocking remote-info resolution.
const FORGE_AUTH_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Fallback provider detection for a remote host `detect_provider` couldn't
/// classify from the URL text alone (e.g. a self-hosted GitLab instance whose
/// hostname doesn't contain "gitlab" — GitHub issue #168).
///
/// Runs `<bin> auth status --hostname <host>` from `cwd` for each forge CLI in
/// turn; whichever one reports that exact host as authenticated wins. Reusing
/// `hidden_cmd` means this picks up the same `GH_TOKEN`/`GITLAB_TOKEN`
/// ambient-env fallback the rest of the app already relies on (#149), so it
/// works even when the CLI's own keychain lookup would hang.
/// `glab` and `gh` are the programs to run, stand-ins in the tests.
fn detect_provider_via_cli_auth(cwd: &str, host: &str, [glab, gh]: [&str; 2]) -> &'static str {
    let authenticated_for_host = |bin: &str| -> bool {
        let mut cmd = hidden_cmd(bin);
        cmd.args(["auth", "status", "--hostname", host])
            .current_dir(cwd);
        let Ok(output) = output_with_timeout(cmd, FORGE_AUTH_PROBE_TIMEOUT) else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        // Guard against a CLI that ignores an unknown --hostname and silently
        // reports its default host's status instead of erroring.
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        combined.contains(host)
    };

    if authenticated_for_host(glab) {
        "gitlab"
    } else if authenticated_for_host(gh) {
        "github"
    } else {
        "unknown"
    }
}

#[tauri::command]
pub(crate) async fn git_remote_info(cwd: RepoDir) -> Result<RemoteInfo, String> {
    tauri::async_runtime::spawn_blocking(move || remote_info(cwd.as_str(), ["glab", "gh"]))
        .await
        .map_err(|e| e.to_string())?
}

fn remote_info(cwd: &str, clis: [&str; 2]) -> Result<RemoteInfo, String> {
    let output = git_cmd()
        .args(["remote", "-v"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to get remote info: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    // Prefer `origin` (the canonical remote) over whatever sorts first.
    // `git remote -v` lists remotes alphabetically, so a `fork` remote
    // would otherwise shadow `origin` and make every origin-targeted
    // operation (unpushed-tag detection, PR lookups, connectivity probe…)
    // point at the wrong repository.
    let mut first: Option<(String, String)> = None;
    let mut origin: Option<(String, String)> = None;
    for line in stdout.lines() {
        if !line.contains("(fetch)") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 2 {
            continue;
        }
        let name = parts[0].to_string();
        let url = parts[1].to_string();
        if name == "origin" {
            origin = Some((name, url));
            break;
        }
        if first.is_none() {
            first = Some((name, url));
        }
    }

    if let Some((name, url)) = origin.or(first) {
        let mut provider = detect_provider(&url);
        if provider == "unknown" {
            if let Some(host) = extract_remote_host(&url) {
                provider = detect_provider_via_cli_auth(cwd, &host, clis);
            }
        }

        let (owner, repo) = parse_remote_owner_repo(&url);

        return Ok(RemoteInfo {
            name,
            url,
            provider: provider.to_string(),
            owner,
            repo,
        });
    }

    Err("No remote found".to_string())
}

// ─── Git user ────────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn git_get_user(cwd: RepoDir) -> Result<serde_json::Value, String> {
    let name_out = git_cmd()
        .args(["config", "user.name"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git config: {}", e))?;
    let email_out = git_cmd()
        .args(["config", "user.email"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run git config: {}", e))?;
    let name = String::from_utf8_lossy(&name_out.stdout).trim().to_string();
    let email = String::from_utf8_lossy(&email_out.stdout)
        .trim()
        .to_string();
    Ok(serde_json::json!({ "name": name, "email": email }))
}

// ─── Monorepo detection ──────────────────────────────────────

/// Detect monorepo workspaces.
///
/// Precedence: pnpm > Cargo > go.work > nx > turbo > npm/yarn
#[tauri::command]
pub(crate) async fn detect_monorepo(cwd: RepoDir) -> Result<MonorepoInfo, String> {
    // `None` when there is no such file, or none this repository shows.
    let read = |name: &str| {
        shown_file(&cwd, Path::new(name))
            .map(|path| std::fs::read_to_string(path).unwrap_or_default())
    };
    let found = |manager: &str, packages| {
        Ok(MonorepoInfo {
            is_monorepo: true,
            manager: manager.to_string(),
            packages,
        })
    };

    if let Some(content) = read("pnpm-workspace.yaml") {
        return found("pnpm", find_workspace_packages(&cwd, &content, "pnpm"));
    }
    if let Some(content) = read("Cargo.toml").filter(|c| c.contains("[workspace]")) {
        return found("cargo", find_workspace_packages(&cwd, &content, "cargo"));
    }
    if let Some(content) = read("go.work") {
        return found("go", find_workspace_packages(&cwd, &content, "go"));
    }
    if let Some(content) = read("nx.json") {
        return found("nx", find_workspace_packages(&cwd, &content, "nx"));
    }
    if read("turbo.json").is_some() {
        // turbo defers workspace layout to package.json
        let content = read("package.json").unwrap_or_default();
        return found("turbo", find_workspace_packages(&cwd, &content, "turbo"));
    }
    if let Some(content) = read("package.json").filter(|c| c.contains("\"workspaces\"")) {
        let packages = find_workspace_packages(&cwd, &content, "npm");
        if !packages.is_empty() {
            let yarn = shown_file(&cwd, Path::new("yarn.lock")).is_some();
            return found(if yarn { "yarn" } else { "npm" }, packages);
        }
    }

    Ok(MonorepoInfo {
        is_monorepo: false,
        manager: String::new(),
        packages: Vec::new(),
    })
}

// ─── Read .gitwandrc ─────────────────────────────────────────

/// Raw text of the repository's GitWand config (`gitwandrc_text`).
#[tauri::command]
pub(crate) async fn read_gitwandrc(cwd: RepoDir) -> Result<String, String> {
    gitwandrc_text(Path::new(cwd.as_str()), |name| {
        match cwd.file(name) {
            // Many homes hold one, which says nothing about GitWand.
            Err(e) if name == "package.json" && e.starts_with(UNTRACKED) => Ok(None),
            file => file.map(Some),
        }
    })
}

/// `gitwandrc_text` of a main worktree, where a config that cannot be read, or
/// that `read_gitwandrc` refuses, counts as none: its hooks, its `worktree.dir`
/// and its includes are then absent, and a worktree is made without them.
pub(crate) fn read_gitwandrc_text(root: &std::path::Path) -> String {
    let open = |name: &str| crate::repo_registry::file_of_main_worktree(root, name).map(Some);
    gitwandrc_text(root, open).unwrap_or_default()
}

/// A configuration that is there and that GitWand does not use.
#[derive(serde::Serialize, Debug, Clone, PartialEq, Eq)]
pub struct RefusedConfig {
    /// `.gitwandrc` or `.gitwandrc.json`.
    pub file: String,
    /// `"outside"` (a link out of the repository), `"untracked"` (in a
    /// home-level one) or `"unreadable"`.
    pub reason: String,
}

/// The config of a main worktree that `read_gitwandrc_text` counts as none
/// although it is there. Never a `package.json`: that one says nothing about
/// GitWand by being there.
pub(crate) fn refused_gitwandrc(root: &std::path::Path) -> Option<RefusedConfig> {
    let file = [".gitwandrc", ".gitwandrc.json"]
        .into_iter()
        .find(|name| root.join(name).symlink_metadata().is_ok())?;
    let reason = match crate::repo_registry::file_of_main_worktree(root, file) {
        Ok(path) if std::fs::read_to_string(&path).is_ok() => return None,
        Err(e) if e.starts_with(UNTRACKED) => "untracked",
        Err(e) if e.starts_with("path escapes cwd") => "outside",
        _ => "unreadable",
    };
    Some(RefusedConfig {
        file: file.to_string(),
        reason: reason.to_string(),
    })
}

/// Raw text of a directory's GitWand config: `.gitwandrc`, then
/// `.gitwandrc.json`, then the `gitwand` object of `package.json`. Empty when
/// none exists; one that is there but cannot be read is an error, or a caller
/// that writes the config back would lose what it holds. `open` gives the path
/// of one that is there, or `None` to pass it over.
fn gitwandrc_text(
    root: &std::path::Path,
    open: impl Fn(&str) -> Result<Option<PathBuf>, String>,
) -> Result<String, String> {
    use std::io::ErrorKind;
    for name in [".gitwandrc", ".gitwandrc.json", "package.json"] {
        // The link itself: one that leads nowhere is there.
        let found = root.join(name).symlink_metadata();
        if found.is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
        {
            continue;
        }
        let Some(path) = open(name)? else {
            continue;
        };
        let text =
            std::fs::read_to_string(&path).map_err(|e| format!("Failed to read {name}: {e}"))?;
        if name != "package.json" {
            return Ok(text);
        }
        if let Some(config) = find_json_key_value_start(&text, "gitwand") {
            return Ok(config);
        }
    }
    Ok(String::new())
}

// ─── Shell exec ──────────────────────────────────────────────

/// Run an arbitrary shell command in `cwd` and return combined stdout+stderr.
///
/// Security: the command string is NOT constructed from user-repo content —
/// it is authored explicitly by the user in the Settings UI and stored in
/// localStorage. It runs through `/bin/sh -c`, so the user has full shell
/// access, which is intentional (same model as git hooks).
#[tauri::command]
pub(crate) async fn shell_exec(cwd: RepoDir, command: String) -> Result<String, String> {
    if command.trim().is_empty() {
        return Err("command must not be empty".to_string());
    }
    let output = hidden_cmd("/bin/sh")
        .arg("-c")
        .arg(&command)
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to spawn shell: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let combined = if stderr.is_empty() {
        stdout
    } else if stdout.is_empty() {
        stderr
    } else {
        format!("{}\n{}", stdout, stderr)
    };

    if output.status.success() {
        Ok(combined)
    } else {
        let code = output.status.code().unwrap_or(-1);
        Err(format!("Exit {}: {}", code, combined.trim()))
    }
}

// ─── GitHub CLI ──────────────────────────────────────────────

/// Returns the GitHub login of the currently authenticated `gh` user.
/// Calls `gh api user --jq .login` — fast, no repo context needed.
#[tauri::command]
pub(crate) async fn gh_current_user() -> Result<String, String> {
    // Settings-managed token present → resolve via REST (no `gh` needed).
    if let Some(tok) = crate::commands::github_api::settings_github_token() {
        return crate::commands::github_api::rest_current_user(&tok);
    }
    // GH_TOKEN propagation: centralized in `hidden_cmd` (cf. git/cmd.rs).
    let output = hidden_cmd("gh")
        .args(["api", "user", "--jq", ".login"])
        .output()
        .map_err(|e| format!("Failed to run gh: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("gh api user failed: {}", stderr.trim()));
    }
    let login = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if login.is_empty() {
        return Err("gh returned empty login — run `gh auth login`".to_string());
    }
    Ok(login)
}

/// Returns the list of file paths changed by a given PR number.
/// Calls `gh pr view <number> --json files --jq '[.files[].path]'`.
//
// Naming note: `pr_files` lacks the `gh_` prefix used by sibling commands
// (gh_list_prs, gh_create_pr, etc.) for historical reasons. The TS wrapper
// `ghPrFiles` re-introduces the prefix for consistency on the consumer side.
// Renaming the Tauri command would be a breaking change for any external
// caller (e.g. parity probes); not worth it. Documented here so future
// readers don't think it's missing the prefix by accident.
#[tauri::command]
pub(crate) async fn pr_files(cwd: RepoDir, number: i64) -> Result<Vec<String>, String> {
    if let Some(r) = crate::commands::github_api::with_rest_pr(cwd.as_str(), |tok| {
        crate::commands::github_api::rest_pr_files(cwd.as_str(), number, tok)
    }) {
        return r;
    }
    // The base repo, not `gh`'s remote-name guess (#298).
    let mut cmd = crate::commands::gh::gh_base_cmd(cwd.as_str())?;
    cmd.args([
        "pr",
        "view",
        &number.to_string(),
        "--json",
        "files",
        "--jq",
        "[.files[].path]",
    ]);
    let output = cmd
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("Failed to run gh pr view: {}", e))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let json = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str::<Vec<String>>(json.trim()).map_err(|e| e.to_string())
}

// ─── Fork Point (v2.11) ──────────────────────────────────────
//
// `git merge-base ref1 ref2` returns the best common ancestor of two refs.
// Used by CommitGraph.vue to determine which commits are "before the fork
// point" (shared history) and dim them visually, making the branch's unique
// commits stand out.
//
// Returns the full SHA of the merge-base commit, or "" when there is no
// common ancestor (unrelated histories, empty repo).

#[tauri::command]
pub(crate) async fn git_merge_base(
    cwd: RepoDir,
    ref1: String,
    ref2: String,
) -> Result<String, String> {
    check_revision(&ref1)?;
    check_revision(&ref2)?;
    let output = git_cmd()
        .args(["merge-base", &ref1, &ref2])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("git merge-base failed: {}", e))?;
    if !output.status.success() {
        // Exit code 1 means no common ancestor — not an error worth surfacing.
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

// ─── Open a URL in the system browser ────────────────────────
//
// The webview's `window.open` is a no-op in Tauri, so external links must be
// handed to the OS default handler. Restricted to http(s) to avoid opening
// arbitrary schemes (file://, etc.).

#[tauri::command]
pub(crate) async fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Refusing to open non-http(s) URL".to_string());
    }
    // Reject whitespace and control characters. A real URL percent-encodes
    // these; their presence signals a malformed or hostile value. Notably this
    // blocks any newline that could be reinterpreted by a handler.
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Refusing to open URL with whitespace or control characters".to_string());
    }

    // macOS/Windows fire-and-forget on purpose: `open`/`explorer` are single,
    // always-present launchers with no fallback chain to try, and neither
    // platform has the AppImage env pollution that made the Linux opener (and
    // its delegated helper) die silently — so the exit-status handling below is
    // Linux-only by design, not an oversight.
    #[cfg(target_os = "macos")]
    {
        hidden_cmd("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Failed to open URL: {}", e))?;
        Ok(())
    }

    // Windows: invoke `explorer.exe <url>` directly rather than `cmd /C start`.
    // `cmd.exe` re-parses its command line and treats `& | ^ < >` as shell
    // metacharacters, so a link like `https://x/&calc` (legitimate query
    // strings use `&`) would split into a second command and execute it.
    // `explorer.exe` is not a shell — it receives the URL as a single argv
    // entry via the standard CommandLineToArgvW rules, with no `&` splitting.
    #[cfg(target_os = "windows")]
    {
        hidden_cmd("explorer")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Failed to open URL: {}", e))?;
        Ok(())
    }

    // Linux: a single fire-and-forget `xdg-open` swallowed every failure — in
    // the released AppImage the spawned opener (and the Qt/KDE or GTK helper it
    // delegates to) inherited `AppRun`'s `LD_LIBRARY_PATH`/`QT_PLUGIN_PATH`
    // pollution, loaded ABI-incompatible bundled libs, and died before any
    // browser appeared, with no error surfaced (issue #48 family). We now:
    //   1. spawn through `hidden_cmd`, which de-pollutes the child env inside an
    //      AppImage (see `git::cmd::appimage_env_fixes`);
    //   2. try a chain of openers so one broken handler can't sink the click;
    //   3. inspect the exit status instead of ignoring it, so a real failure
    //      becomes a loud error rather than a silent no-op.
    #[cfg(target_os = "linux")]
    {
        // (binary, prefix-args). `xdg-open` first to honour the user's default;
        // `gio open` (GTK/portal — matches our bundled stack) and `kde-open5`
        // as fallbacks for the common desktops.
        let openers: [(&str, &[&str]); 3] =
            [("xdg-open", &[]), ("gio", &["open"]), ("kde-open5", &[])];
        let mut errors: Vec<String> = Vec::new();
        for (bin, prefix) in openers {
            let mut cmd = hidden_cmd(bin);
            cmd.args(prefix).arg(&url);
            // De-pollute PATH/XDG_* so the opener resolves the *system*
            // binary and mime/browser association, not the AppImage's bundled
            // ones — the silent no-open in issue #52.
            sanitize_appimage_search_paths(&mut cmd);
            match try_open_linux(cmd, bin) {
                Ok(()) => return Ok(()),
                Err(e) => errors.push(e),
            }
        }
        // Last resort: an explicit `$BROWSER`.
        if let Ok(browser) = std::env::var("BROWSER") {
            let browser = browser.trim().to_string();
            if !browser.is_empty() {
                let mut cmd = hidden_cmd(&browser);
                cmd.arg(&url);
                sanitize_appimage_search_paths(&mut cmd);
                match try_open_linux(cmd, "$BROWSER") {
                    Ok(()) => return Ok(()),
                    Err(e) => errors.push(e),
                }
            }
        }
        Err(format!(
            "Failed to open URL via system openers: {}",
            errors.join("; ")
        ))
    }
}

/// Spawn an opener and decide success without hanging the caller.
///
/// System openers (`xdg-open`, `gio open`, `kde-open5`) hand the URL to the
/// desktop and exit promptly — a non-zero exit means the open genuinely failed
/// (e.g. a Qt helper crashing on AppImage lib pollution), which we surface.
/// A graphical browser launched directly via `$BROWSER` may instead stay in the
/// foreground; if the child is still alive after a short grace period we treat
/// that as a successful hand-off rather than blocking on it.
#[cfg(target_os = "linux")]
fn try_open_linux(mut cmd: std::process::Command, label: &str) -> Result<(), String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::Duration;
    let start = Instant::now();
    // Capture stderr so a downstream failure (e.g. a Qt/GTK helper crashing on
    // AppImage lib mismatch) is surfaced instead of swallowed; record each
    // attempt's exit code in the command log (⌘⇧L) so a silent no-open in the
    // released build is still diagnosable. See issue #52.
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{}: failed to spawn: {}", label, e))?;
    let log = |code: i32| {
        record_cmd(
            &format!("open_url[{}]", label),
            "",
            start.elapsed().as_millis() as u64,
            code,
        );
    };
    let deadline = start + Duration::from_millis(400);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let code = status.code().unwrap_or(-1);
                log(code);
                if status.success() {
                    return Ok(());
                }
                let mut stderr = String::new();
                if let Some(mut e) = child.stderr.take() {
                    let _ = e.read_to_string(&mut stderr);
                }
                let stderr = stderr.trim();
                return Err(if stderr.is_empty() {
                    format!("{}: exited with status {}", label, code)
                } else {
                    format!("{}: exited with status {} ({})", label, code, stderr)
                });
            }
            // Still alive after the grace period: a foreground browser launched
            // directly. Treat as a successful hand-off, but drain its stderr in a
            // detached thread so a chatty child can't block on a full pipe buffer.
            Ok(None) if Instant::now() >= deadline => {
                log(0);
                if let Some(mut e) = child.stderr.take() {
                    // O(1) memory: discard as it arrives. A foreground browser
                    // can run for hours and log megabytes — never buffer it.
                    std::thread::spawn(move || {
                        let _ = std::io::copy(&mut e, &mut std::io::sink());
                    });
                }
                return Ok(());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(format!("{}: wait failed: {}", label, e)),
        }
    }
}

// ─── Open in external editor ─────────────────────────────────

#[tauri::command]
pub(crate) async fn open_in_editor(
    cwd: RepoDir,
    path: String,
    editor: String,
) -> Result<(), String> {
    // Without `\\?\`, which few Windows editors understand.
    let full_path = crate::worktree::hooks::display_path(&cwd.file(&path)?);
    let editor_cmd = if editor.trim().is_empty() {
        "code".to_string()
    } else {
        editor.trim().to_string()
    };
    hidden_cmd(&editor_cmd)
        .arg(&full_path)
        .spawn()
        .map_err(|e| format!("Failed to open editor '{}': {}", editor_cmd, e))?;
    Ok(())
}

// ─── Reveal in the OS file manager (Files view, v3.11.2) ─────

/// What `reveal_in_file_manager` opens, after `RepoDir::file`: a path that
/// exists inside the repo. A symlink leading out of the repo canonicalizes
/// outside it and is refused like any other escape.
fn reveal_target(cwd: &RepoDir, path: &str) -> Result<std::path::PathBuf, String> {
    let full = cwd.file(path)?;
    if !full.exists() {
        return Err(format!("Path not found: {}", path));
    }
    Ok(full)
}

/// The forge tokens `hidden_cmd` hands to every child (for `gh`/`glab`). A
/// file manager has no use for them, so reveal strips them (AGENTS.md: pass
/// only the env a child process needs).
const FORGE_TOKEN_VARS: [&str; 4] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    "GITLAB_ACCESS_TOKEN",
];

fn strip_forge_tokens(cmd: &mut std::process::Command) -> &mut std::process::Command {
    for var in FORGE_TOKEN_VARS {
        cmd.env_remove(var);
    }
    cmd
}

/// Show a working-tree path in the OS file manager. macOS and Windows select
/// the item; Linux has no portable "select", so it opens the parent folder
/// through the same opener chain as `open_url` (AppImage-safe env, exit
/// status checked).
#[tauri::command]
pub(crate) async fn reveal_in_file_manager(cwd: RepoDir, path: String) -> Result<(), String> {
    let target = reveal_target(&cwd, &path)?;

    #[cfg(target_os = "macos")]
    {
        strip_forge_tokens(&mut hidden_cmd("open"))
            .arg("-R")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to reveal {}: {}", path, e))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // `canonicalize` yields a verbatim `\\?\C:\…` path, which Explorer
        // does not understand.
        let raw = target.to_string_lossy().to_string();
        let plain = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{}", rest)
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            rest.to_string()
        } else {
            raw
        };
        // Explorer parses its own command line: `/select,` must be followed by
        // the quoted path inside the same argument, which `arg()` would wrap
        // in quotes as a whole. A Windows path cannot contain `"`.
        strip_forge_tokens(&mut hidden_cmd("explorer"))
            .raw_arg(format!("/select,\"{}\"", plain))
            .spawn()
            .map_err(|e| format!("Failed to reveal {}: {}", path, e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let dir = target.parent().unwrap_or(&target).to_path_buf();
        let openers: [(&str, &[&str]); 3] =
            [("xdg-open", &[]), ("gio", &["open"]), ("kde-open5", &[])];
        let mut errors: Vec<String> = Vec::new();
        for (bin, prefix) in openers {
            let mut cmd = hidden_cmd(bin);
            strip_forge_tokens(&mut cmd).args(prefix).arg(&dir);
            sanitize_appimage_search_paths(&mut cmd);
            match try_open_linux(cmd, bin) {
                Ok(()) => return Ok(()),
                Err(e) => errors.push(e),
            }
        }
        Err(format!("Failed to reveal {}: {}", path, errors.join("; ")))
    }
}

// ─── Transparent command log ──────────────────────────────────

#[tauri::command]
pub(crate) async fn get_command_log() -> Vec<crate::git::cmd::CmdLogEntry> {
    crate::git::cmd::cmd_log_snapshot()
}

#[cfg(all(test, target_os = "linux"))]
mod open_url_tests {
    use super::try_open_linux;
    use std::process::Command;

    #[test]
    fn opener_exiting_zero_is_success() {
        assert!(try_open_linux(Command::new("true"), "true").is_ok());
    }

    #[test]
    fn opener_exiting_nonzero_is_error() {
        let err = try_open_linux(Command::new("false"), "false").unwrap_err();
        assert!(err.contains("false"), "error should name the opener: {err}");
        assert!(
            err.contains("status"),
            "error should report the exit: {err}"
        );
    }

    #[test]
    fn missing_opener_is_error() {
        let err =
            try_open_linux(Command::new("gitwand-no-such-opener-binary"), "ghost").unwrap_err();
        assert!(err.contains("ghost"), "error should name the opener: {err}");
    }

    #[test]
    fn long_running_opener_is_treated_as_handed_off() {
        // A handler still alive after the grace window (like a foreground
        // browser) must not hang the caller — it counts as a successful open.
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        assert!(try_open_linux(cmd, "sleep").is_ok());
    }
}

#[cfg(test)]
mod tree_conflict_tests {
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
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir =
                std::env::temp_dir().join(format!("gitwand-tree-test-{}-{}-{}", pid, n, nanos));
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
                .unwrap_or_else(|e| panic!("git {:?} spawn: {}", args, e));
            out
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
        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
    }

    /// Build a modify/delete conflict: main deletes the file, feature modifies it,
    /// then merge main into feature → "UD" (modified by us / deleted by them).
    fn make_modify_delete(repo: &TempRepo) {
        repo.write("doomed.txt", "original\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("doomed.txt", "MODIFIED by feature\n");
        repo.commit_all("feature modifies");
        repo.git_ok(&["checkout", "-q", "main"]);
        repo.git_ok(&["rm", "-q", "doomed.txt"]);
        repo.commit_all("main deletes");
        repo.git_ok(&["checkout", "-q", "feature"]);
        // Merge main into feature — conflicts, returns non-zero; ignore status.
        let _ = repo.git(&["merge", "--no-edit", "main"]);
    }

    // ── .gitignore append (issue #183) ────────────────────────
    //
    // `backend.ts` has invoked a `git_add_to_gitignore` Tauri command since
    // the context-menu action shipped, but no such command existed: only the
    // Node dev-server had the route. The action therefore worked under
    // dev:web and threw in the packaged app. Semantics mirror
    // `/api/git-gitignore`: append once, keep a trailing newline, never
    // duplicate an entry.

    #[test]
    fn gitignore_append_creates_the_file_when_absent() {
        let repo = TempRepo::new();
        tauri::async_runtime::block_on(git_add_to_gitignore(
            RepoDir::opened_for_test(&repo.path),
            "build/".to_string(),
        ))
        .expect("git_add_to_gitignore failed");

        let content = std::fs::read_to_string(repo.path.join(".gitignore")).unwrap();
        assert_eq!(content, "build/\n");
    }

    #[test]
    fn gitignore_append_does_not_duplicate_an_existing_entry() {
        let repo = TempRepo::new();
        repo.write(".gitignore", "node_modules/\nbuild/\n");

        tauri::async_runtime::block_on(git_add_to_gitignore(
            RepoDir::opened_for_test(&repo.path),
            "build/".to_string(),
        ))
        .expect("git_add_to_gitignore failed");

        let content = std::fs::read_to_string(repo.path.join(".gitignore")).unwrap();
        assert_eq!(content, "node_modules/\nbuild/\n", "entry already present");
    }

    #[test]
    fn gitignore_append_separates_from_a_file_with_no_trailing_newline() {
        let repo = TempRepo::new();
        repo.write(".gitignore", "node_modules/");

        tauri::async_runtime::block_on(git_add_to_gitignore(
            RepoDir::opened_for_test(&repo.path),
            "build/".to_string(),
        ))
        .expect("git_add_to_gitignore failed");

        let content = std::fs::read_to_string(repo.path.join(".gitignore")).unwrap();
        assert_eq!(content, "node_modules/\nbuild/\n");
    }

    #[test]
    fn gitignore_append_rejects_a_path_carrying_a_newline() {
        let repo = TempRepo::new();
        let err = tauri::async_runtime::block_on(git_add_to_gitignore(
            RepoDir::opened_for_test(&repo.path),
            "build/\n*.key".to_string(),
        ))
        .expect_err("a multi-line entry must be refused");
        assert!(
            err.contains("single line"),
            "error should explain the constraint, got: {}",
            err
        );
        assert!(
            !repo.path.join(".gitignore").exists(),
            "nothing should be written on refusal"
        );
    }

    #[test]
    fn detects_modify_delete_as_tree_conflict() {
        let repo = TempRepo::new();
        make_modify_delete(&repo);
        let conflicts = collect_tree_conflicts(&repo.cwd()).expect("collect_tree_conflicts failed");
        let tc = conflicts
            .iter()
            .find(|c| c.path == "doomed.txt")
            .expect("doomed.txt is a tree conflict");
        assert!(tc.has_ours, "feature (ours) modified it → stage 2 present");
        assert!(!tc.has_theirs, "main (theirs) deleted it → stage 3 absent");
        assert_eq!(tc.code, "UD");
    }

    #[test]
    fn detects_modify_delete_with_spaced_path() {
        // Locks in the `-z` parsing: a path containing a space must still be
        // captured whole (porcelain v2 only C-quotes paths in non-`-z` mode).
        let repo = TempRepo::new();
        repo.write("my doomed file.txt", "original\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("my doomed file.txt", "MODIFIED by feature\n");
        repo.commit_all("feature modifies");
        repo.git_ok(&["checkout", "-q", "main"]);
        repo.git_ok(&["rm", "-q", "my doomed file.txt"]);
        repo.commit_all("main deletes");
        repo.git_ok(&["checkout", "-q", "feature"]);
        let _ = repo.git(&["merge", "--no-edit", "main"]);
        let conflicts = collect_tree_conflicts(&repo.cwd()).expect("collect_tree_conflicts failed");
        let tc = conflicts
            .iter()
            .find(|c| c.path == "my doomed file.txt")
            .expect("spaced path is captured verbatim");
        assert!(tc.has_ours && !tc.has_theirs);
    }

    #[test]
    fn resolve_keep_ours_stages_modified_version() {
        let repo = TempRepo::new();
        make_modify_delete(&repo); // feature(ours) modified doomed.txt, main(theirs) deleted it
        apply_tree_resolution(&repo.cwd(), "doomed.txt", "ours").unwrap();
        // No longer unmerged:
        assert!(collect_tree_conflicts(&repo.cwd())
            .unwrap()
            .iter()
            .all(|c| c.path != "doomed.txt"));
        // Working tree keeps the modified version:
        assert_eq!(
            std::fs::read_to_string(repo.path.join("doomed.txt")).unwrap(),
            "MODIFIED by feature\n"
        );
    }

    #[test]
    fn resolve_delete_removes_the_file() {
        let repo = TempRepo::new();
        make_modify_delete(&repo);
        apply_tree_resolution(&repo.cwd(), "doomed.txt", "delete").unwrap();
        assert!(collect_tree_conflicts(&repo.cwd())
            .unwrap()
            .iter()
            .all(|c| c.path != "doomed.txt"));
        assert!(
            !repo.path.join("doomed.txt").exists(),
            "file removed from working tree"
        );
    }

    #[test]
    fn resolve_takes_the_side_of_a_submodule() {
        for (choice, side) in [("ours", "main"), ("theirs", "topic")] {
            let repo = TempRepo::new();
            repo.write("a.txt", "a\n");
            repo.commit_all("base");
            let out = |args: &[&str]| String::from_utf8(repo.git(args).stdout).unwrap();
            let link = |branch: &str, message: &str| {
                repo.git_ok(&["checkout", "-q", "-B", branch]);
                repo.git_ok(&["commit", "-q", "--allow-empty", "-m", message]);
                let sha = out(&["rev-parse", "HEAD"]).trim().to_string();
                let info = format!("160000,{sha},sub");
                repo.git_ok(&["update-index", "--add", "--cacheinfo", &info]);
                repo.git_ok(&["commit", "-q", "-m", "link"]);
                sha
            };
            link("main", "one");
            let theirs = link("topic", "two");
            repo.git_ok(&["checkout", "-q", "main"]);
            let ours = link("main", "three");
            let _ = repo.git(&["merge", "--no-edit", "topic"]);
            assert!(out(&["ls-files", "-u"]).contains("sub"));

            apply_tree_resolution(&repo.cwd(), "sub", choice).unwrap();

            let sha = if side == "main" { &ours } else { &theirs };
            assert_eq!(
                out(&["ls-files", "-s", "--", "sub"]).trim(),
                format!("160000 {sha} 0\tsub"),
                "{choice}"
            );
        }
    }

    /// Wherever it leads: a file of the repository, nothing, or out of it.
    #[cfg(unix)]
    #[test]
    fn resolve_takes_the_side_of_a_symlink() {
        let outside = std::env::temp_dir().to_string_lossy().to_string();
        for (ours, theirs) in [("t2", "t3"), ("no2", "no3"), (outside.as_str(), "t3")] {
            for (choice, target) in [("ours", ours), ("theirs", theirs)] {
                let repo = TempRepo::new();
                let link = |to: &str, message: &str| {
                    let at = repo.path.join("link");
                    let _ = std::fs::remove_file(&at);
                    std::os::unix::fs::symlink(to, &at).unwrap();
                    repo.commit_all(message);
                };
                repo.write("t2", "two");
                repo.write("t3", "three");
                link("t1", "base");
                repo.git_ok(&["checkout", "-q", "-b", "topic"]);
                link(theirs, "theirs");
                repo.git_ok(&["checkout", "-q", "main"]);
                link(ours, "ours");
                let _ = repo.git(&["merge", "--no-edit", "topic"]);

                apply_tree_resolution(&repo.cwd(), "link", choice).unwrap();

                let at = std::fs::read_link(repo.path.join("link")).unwrap();
                assert_eq!(at, std::path::Path::new(target), "{choice}");
                assert!(repo.git(&["ls-files", "-u"]).stdout.is_empty());
                let text = |p: &str| std::fs::read_to_string(repo.path.join(p)).unwrap();
                assert_eq!((text("t2"), text("t3")), ("two".into(), "three".into()));
            }
        }
    }

    /// From a sub-folder too: always from the root, as `git diff` names them.
    #[test]
    fn conflicted_files_are_named_exactly() {
        let repo = TempRepo::new();
        std::fs::create_dir_all(repo.path.join("sub")).unwrap();
        let files = ["café.ts", "sp ace.txt", "sub/été.txt"];
        let commit = |text: &str| {
            for f in files {
                repo.write(f, text);
            }
            repo.commit_all(text);
        };
        commit("base\n");
        repo.git_ok(&["checkout", "-q", "-b", "topic"]);
        commit("theirs\n");
        repo.git_ok(&["checkout", "-q", "main"]);
        commit("ours\n");
        repo.git_ok(&["config", "core.quotePath", "true"]);
        let _ = repo.git(&["merge", "--no-edit", "topic"]);

        for cwd in [repo.path.clone(), repo.path.join("sub")] {
            let cwd = RepoDir::opened_for_test(&cwd);
            let named = tauri::async_runtime::block_on(get_conflicted_files(cwd)).unwrap();
            assert_eq!(named, files);
        }
        // The status under a scope, which goes through the CLI.
        let status = crate::commands::read::git_status_cli(repo.cwd(), Some("sub".into())).unwrap();
        assert_eq!(status.conflicted, ["sub/été.txt"]);
        // And the prediction of a conflict.
        let changed = crate::git::git_changed_files(&git_binary(), &repo.cwd(), "main", "topic");
        assert_eq!(changed.unwrap(), files);
    }

    #[test]
    fn resolve_rejects_unknown_choice() {
        let repo = TempRepo::new();
        make_modify_delete(&repo);
        let err = apply_tree_resolution(&repo.cwd(), "doomed.txt", "bogus");
        assert!(err.is_err(), "unknown choice must error");
    }

    #[test]
    fn excludes_pure_content_conflict() {
        let repo = TempRepo::new();
        repo.write("shared.txt", "a\nb\nc\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "a\nFEATURE\nc\n");
        repo.commit_all("feature");
        repo.git_ok(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "a\nMAIN\nc\n");
        repo.commit_all("main");
        repo.git_ok(&["checkout", "-q", "feature"]);
        let _ = repo.git(&["merge", "--no-edit", "main"]);
        let conflicts = collect_tree_conflicts(&repo.cwd()).expect("collect_tree_conflicts failed");
        assert!(
            conflicts.iter().all(|c| c.path != "shared.txt"),
            "content conflict (UU) must NOT be reported as a tree conflict"
        );
    }

    /// Build a UU content conflict on `shared.txt`, leaving markers in the working tree.
    fn make_content_conflict(repo: &TempRepo) {
        repo.write("shared.txt", "line1\nbase\nline3\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "line1\nFEATURE\nline3\n");
        repo.commit_all("feature");
        repo.git_ok(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "line1\nMAIN\nline3\n");
        repo.commit_all("main");
        repo.git_ok(&["checkout", "-q", "feature"]);
        let _ = repo.git(&["merge", "--no-edit", "main"]); // conflicts; non-zero status expected
    }

    #[test]
    fn reconstruct_produces_markers_and_matches_side_after_checkout_ours() {
        let repo = TempRepo::new();
        make_content_conflict(&repo);
        // Remove markers, leave working tree == ours (stage 2).
        repo.git_ok(&["checkout", "--ours", "--", "shared.txt"]);
        let rec = reconstruct_conflict_impl(&repo.cwd(), "shared.txt").unwrap();
        assert!(
            rec.content.contains("<<<<<<<"),
            "reconstructed content must carry conflict markers"
        );
        assert!(rec.content.contains(">>>>>>>"));
        assert!(rec.wt_matches_side, "working tree == ours → matches a side");
    }

    #[test]
    fn reconstruct_flags_manual_edit_when_wt_matches_no_side() {
        let repo = TempRepo::new();
        make_content_conflict(&repo);
        // Working tree is a distinct manual resolution (matches neither ours nor theirs).
        repo.write("shared.txt", "line1\nMANUAL RESOLUTION\nline3\n");
        let rec = reconstruct_conflict_impl(&repo.cwd(), "shared.txt").unwrap();
        assert!(rec.content.contains("<<<<<<<"));
        assert!(
            !rec.wt_matches_side,
            "working tree matches neither side → manual edit"
        );
    }

    /// The rebuilt text is resolved and written back, so a side that is not
    /// UTF-8 is an error, never U+FFFD (the working tree itself can be valid).
    #[test]
    fn reconstruct_refuses_a_side_that_is_not_utf8() {
        let repo = TempRepo::new();
        repo.write(".gitattributes", "*.txt -merge\n");
        repo.write("f.txt", "a\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "side"]);
        std::fs::write(repo.path.join("f.txt"), b"th\xe9\n").unwrap();
        repo.commit_all("theirs");
        repo.git_ok(&["checkout", "-q", "-"]);
        repo.write("f.txt", "ours\n");
        repo.commit_all("ours");
        let _ = Command::new(git_binary())
            .args(["merge", "side"])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        let err = reconstruct_conflict_impl(&repo.cwd(), "f.txt")
            .err()
            .expect("a Latin-1 side must be refused");
        assert!(err.contains("UTF-8"), "{err}");
    }

    // ── Remote selection + unpushed-tag detection ─────────────
    //
    // Reproduces the "push modal lists already-pushed tags" bug: with two
    // remotes (`fork` + `origin`), `git remote -v` sorts `fork` first, so the
    // old code probed the fork (which has no tags) and reported every local
    // tag as unpushed.

    fn make_bare_remote() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("gitwand-ops-bare-{}-{}-{}", pid, n, nanos));
        let out = Command::new(git_binary())
            .args(["init", "--bare", "-q", "-b", "main"])
            .arg(&dir)
            .output()
            .expect("git init --bare spawn");
        assert!(
            out.status.success(),
            "git init --bare failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        dir
    }

    #[test]
    fn git_remote_info_prefers_origin_over_alphabetically_first() {
        let repo = TempRepo::new();
        // `fork` sorts before `origin` in `git remote -v`.
        repo.git_ok(&["remote", "add", "fork", "git@github.com:someone/fork.git"]);
        repo.git_ok(&["remote", "add", "origin", "git@github.com:owner/repo.git"]);

        let info =
            tauri::async_runtime::block_on(git_remote_info(RepoDir::opened_for_test(&repo.path)))
                .expect("git_remote_info failed");
        assert_eq!(
            info.name, "origin",
            "origin must win over an alphabetically-earlier remote"
        );
    }

    #[test]
    fn git_remote_info_falls_back_to_sole_remote() {
        let repo = TempRepo::new();
        repo.git_ok(&["remote", "add", "upstream", "git@github.com:up/stream.git"]);

        let info =
            tauri::async_runtime::block_on(git_remote_info(RepoDir::opened_for_test(&repo.path)))
                .expect("git_remote_info failed");
        assert_eq!(info.name, "upstream", "the only remote is the answer");
    }

    // Self-hosted GitLab issue #168: a remote host with no recognizable
    // substring (unlike "gitlab.example.com") falls through `detect_provider`
    // and is asked to `glab`/`gh auth status --hostname`. Stand-ins answer
    // here: the real ones would read the user's accounts.
    #[test]
    #[cfg(unix)]
    fn git_remote_info_asks_the_forge_clis_about_an_unknown_host() {
        use std::os::unix::fs::PermissionsExt;
        let repo = TempRepo::new();
        let host = "definitely-not-a-real-forge-host.invalid";
        let url = format!("git@{host}:acme/checkout.git");
        repo.git_ok(&["remote", "add", "origin", &url]);
        let log = repo.path.join("asked");
        let cli = |name: &str, last: &str| {
            let path = repo.path.join(name);
            let script = format!("#!/bin/sh\necho {name} $* >> '{}'\n{last}\n", log.display());
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path.to_str().unwrap().to_string()
        };
        let no = cli("no", "exit 1");
        // Ignores the host and answers for its default one.
        let other = cli("other", "echo Logged in to github.com");
        let yes = cli("yes", "echo Logged in to $4");
        let cwd = repo.path.to_str().unwrap();
        let ask = |glab: &str, gh: &str| remote_info(cwd, [glab, gh]).unwrap().provider;

        // Neither knows it, nor when they are not installed: no error, and no
        // provider claimed.
        assert_eq!(ask(&no, &other), "unknown");
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            format!("no auth status --hostname {host}\nother auth status --hostname {host}\n")
        );
        assert_eq!(ask("/nowhere/glab", "/nowhere/gh"), "unknown");
        assert_eq!(ask(&yes, &yes), "gitlab");
        assert_eq!(ask(&no, &yes), "github");
    }

    #[test]
    fn git_unpushed_tags_reflects_what_the_remote_actually_has() {
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1");
        let bare = make_bare_remote();
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "origin", "main"]);

        // A tag that lives on origin must NOT be reported as unpushed.
        repo.git_ok(&["tag", "v1.0.0"]);
        repo.git_ok(&["push", "-q", "origin", "v1.0.0"]);
        let unpushed = tauri::async_runtime::block_on(git_unpushed_tags(
            RepoDir::opened_for_test(&repo.path),
            "origin".to_string(),
        ))
        .expect("git_unpushed_tags failed");
        assert!(
            unpushed.is_empty(),
            "v1.0.0 is on origin, expected none unpushed, got {:?}",
            unpushed
        );

        // A local-only tag IS unpushed.
        repo.git_ok(&["tag", "v2.0.0"]);
        let unpushed2 = tauri::async_runtime::block_on(git_unpushed_tags(
            RepoDir::opened_for_test(&repo.path),
            "origin".to_string(),
        ))
        .expect("git_unpushed_tags failed");
        assert_eq!(
            unpushed2,
            vec!["v2.0.0".to_string()],
            "only the local-only tag is unpushed"
        );

        let _ = std::fs::remove_dir_all(&bare);
    }

    // ── Publish-push recovery: "reference already exists" ───────────────
    //
    // The raw error the user hit:
    //   ! [remote rejected] HEAD -> feat
    //     (cannot lock ref 'refs/heads/feat': reference already exists)
    //
    // Root cause is a concurrent-push race: two --set-upstream pushes of the
    // same brand-new branch both read the remote advertisement *before* either
    // commits its ref, so both send a *create* (old-oid 0000…). One wins; the
    // other's create hits an already-existing ref and is rejected. GitWand's
    // frontend recovers by fetching (which populates the remote-tracking ref)
    // then retrying — git then sends an *update* instead of a create.
    //
    // These tests drive the real `git_push` / `git_fetch` commands the
    // recovery orchestrates, against real repos + a bare remote.

    fn remote_sha(bare: &std::path::Path, rev: &str) -> String {
        let out = Command::new(git_binary())
            .args(["rev-parse", rev])
            .current_dir(bare)
            .output()
            .expect("git rev-parse spawn");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A bare remote whose pre-receive hook sleeps, widening the race window so
    /// two concurrent pushes both read the advertisement before either commits.
    #[cfg(unix)]
    fn make_slow_bare_remote() -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let bare = make_bare_remote();
        let hook = bare.join("hooks/pre-receive");
        std::fs::write(&hook, "#!/bin/sh\nsleep 2\nexit 0\n").expect("write hook");
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755))
            .expect("chmod hook");
        bare
    }

    /// Clone `bare`, configure identity, and create an identical `feat` commit
    /// (fixed author/committer dates → deterministic, identical SHA across
    /// clones, mirroring the same branch double-pushed). Returns the clone path.
    #[cfg(unix)]
    fn clone_with_identical_feat(bare: &std::path::Path, name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gitwand-race-{}-{}-{}",
            std::process::id(),
            name,
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let run_in = |cwd: &PathBuf, args: &[&str]| {
            let out = Command::new(git_binary())
                .args(args)
                .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00")
                .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00")
                .current_dir(cwd)
                .output()
                .unwrap_or_else(|e| panic!("git {:?} spawn: {}", args, e));
            assert!(
                out.status.success(),
                "git {:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        let out = Command::new(git_binary())
            .args(["clone", "-q", bare.to_str().unwrap(), dir.to_str().unwrap()])
            .output()
            .expect("clone spawn");
        assert!(
            out.status.success(),
            "clone: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        run_in(&dir, &["config", "user.name", "Test"]);
        run_in(&dir, &["config", "user.email", "test@example.com"]);
        run_in(&dir, &["config", "commit.gpgsign", "false"]);
        run_in(&dir, &["checkout", "-q", "-b", "feat"]);
        std::fs::write(dir.join("feat.txt"), "feature\n").unwrap();
        run_in(&dir, &["add", "-A"]);
        run_in(&dir, &["commit", "-q", "-m", "feat commit"]);
        dir
    }

    #[cfg(unix)]
    #[test]
    fn publish_push_recovers_from_concurrent_ref_already_exists() {
        let bare = make_slow_bare_remote();
        // Seed main so the remote is non-empty and both clones share a base.
        let seed = TempRepo::new();
        seed.write("a.txt", "1");
        seed.commit_all("c1 base");
        seed.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        seed.git_ok(&["push", "-q", "origin", "main"]);

        let a = clone_with_identical_feat(&bare, "A");
        let b = clone_with_identical_feat(&bare, "B");
        let feat_sha = remote_sha(&a, "HEAD"); // identical in both clones

        // Fire both --set-upstream pushes concurrently. The sleeping hook keeps
        // both in-flight until after they've read the (feat-less) advertisement,
        // so both attempt a create. Exactly one wins.
        let (ca, cb) = (RepoDir::opened_for_test(&a), RepoDir::opened_for_test(&b));
        let (ra, rb) = std::thread::scope(|s| {
            let ta = s.spawn(move || {
                tauri::async_runtime::block_on(git_push(ca, Some(true), None, None, None))
            });
            let tb = s.spawn(move || {
                tauri::async_runtime::block_on(git_push(cb, Some(true), None, None, None))
            });
            (ta.join().unwrap().unwrap(), tb.join().unwrap().unwrap())
        });

        // One push won, one lost with the ref-exists rejection.
        let winners = [&ra, &rb].iter().filter(|r| r.success).count();
        let loser = [(&ra, &a), (&rb, &b)].into_iter().find(|(r, _)| !r.success);
        assert_eq!(
            winners, 1,
            "exactly one concurrent push must win (a: success={} '{}', b: success={} '{}')",
            ra.success, ra.message, rb.success, rb.message
        );
        let (loser_res, loser_dir) = loser.expect("one push must lose the race");
        assert!(
            loser_res
                .message
                .to_lowercase()
                .contains("reference already exists"),
            "loser must fail with the ref-exists rejection, got: {}",
            loser_res.message
        );
        assert_eq!(
            remote_sha(&bare, "feat"),
            feat_sha,
            "the winner published feat"
        );

        // Recovery: fetch populates the tracking ref, retry becomes a no-op
        // update (identical SHA) and succeeds.
        let loser_cwd = || RepoDir::opened_for_test(loser_dir);
        tauri::async_runtime::block_on(git_fetch(
            loser_cwd(),
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        ))
        .expect("git_fetch failed");
        let retry =
            tauri::async_runtime::block_on(git_push(loser_cwd(), Some(true), None, None, None))
                .expect("retry git_push command failed");
        assert!(
            retry.success,
            "retry after fetch must succeed, got: {}",
            retry.message
        );
        assert_eq!(
            remote_sha(&bare, "feat"),
            feat_sha,
            "feat still published, unchanged"
        );

        let _ = std::fs::remove_dir_all(&bare);
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_same_repo_pushes_are_serialized_and_both_succeed() {
        // The in-process fix: `git_push` holds a per-repo push mutex, so two
        // pushes to the *same* repo can't race into a create collision. Fire
        // two --set-upstream pushes of the same branch concurrently against a
        // slow remote — with the mutex they serialize (the second sees the ref
        // the first published and no-ops), so BOTH succeed. Without it, one
        // would fail with "reference already exists".
        let bare = make_slow_bare_remote();
        let seed = TempRepo::new();
        seed.write("a.txt", "1");
        seed.commit_all("c1 base");
        seed.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        seed.git_ok(&["push", "-q", "origin", "main"]);

        let repo = clone_with_identical_feat(&bare, "same");
        let feat_sha = remote_sha(&repo, "HEAD");

        let (r1, r2) = std::thread::scope(|s| {
            let c1 = RepoDir::opened_for_test(&repo);
            let c2 = RepoDir::opened_for_test(&repo);
            let t1 = s.spawn(move || {
                tauri::async_runtime::block_on(git_push(c1, Some(true), None, None, None))
            });
            let t2 = s.spawn(move || {
                tauri::async_runtime::block_on(git_push(c2, Some(true), None, None, None))
            });
            (t1.join().unwrap().unwrap(), t2.join().unwrap().unwrap())
        });

        assert!(
            r1.success && r2.success,
            "both same-repo pushes must succeed (serialized): r1 success={} '{}', r2 success={} '{}'",
            r1.success, r1.message, r2.success, r2.message
        );
        assert_eq!(remote_sha(&bare, "feat"), feat_sha, "feat published");

        let _ = std::fs::remove_dir_all(&bare);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn publish_push_retry_after_fetch_never_clobbers_a_diverged_remote() {
        // Safety guard on the recovery: the retry reuses the caller's `force`
        // flag (here false), so a remote branch that diverged is still rejected
        // as non-fast-forward after the fetch — nothing is silently overwritten.
        let repo = TempRepo::new();
        repo.write("a.txt", "1");
        repo.commit_all("c1 base");
        let bare = make_bare_remote();
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["checkout", "-q", "-b", "feat"]);
        repo.write("b.txt", "2");
        repo.commit_all("c2 feat");
        repo.git_ok(&["push", "-q", "-u", "origin", "feat"]);

        // Advance origin/feat from a second clone so it diverges from local.
        let other = make_bare_remote(); // reuse unique-dir helper for a temp path
        let _ = std::fs::remove_dir_all(&other);
        Command::new(git_binary())
            .args([
                "clone",
                "-q",
                bare.to_str().unwrap(),
                other.to_str().unwrap(),
            ])
            .output()
            .expect("clone spawn");
        let run = |args: &[&str]| {
            let out = Command::new(git_binary())
                .args(args)
                .current_dir(&other)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["config", "user.name", "Other"]);
        run(&["config", "user.email", "other@example.com"]);
        run(&["config", "commit.gpgsign", "false"]);
        run(&["checkout", "-q", "feat"]);
        std::fs::write(other.join("remote-only.txt"), "x").unwrap();
        run(&["add", "-A"]);
        run(&["commit", "-q", "-m", "remote diverges"]);
        run(&["push", "-q", "origin", "feat"]);
        let diverged = remote_sha(&bare, "feat");

        // Local: lose tracking, add a conflicting local commit → non-ff.
        repo.git_ok(&["branch", "--unset-upstream", "feat"]);
        repo.git_ok(&["update-ref", "-d", "refs/remotes/origin/feat"]);
        repo.write("c.txt", "3");
        repo.commit_all("c3 local-only");

        // fetch → retry (non-force) must stay rejected, remote preserved.
        tauri::async_runtime::block_on(git_fetch(
            RepoDir::opened_for_test(&repo.path),
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        ))
        .unwrap();
        let retry = tauri::async_runtime::block_on(git_push(
            RepoDir::opened_for_test(&repo.path),
            Some(true),
            None,
            None,
            None,
        ))
        .unwrap();
        assert!(
            !retry.success,
            "non-fast-forward retry must stay rejected, not clobber"
        );
        assert_eq!(
            remote_sha(&bare, "feat"),
            diverged,
            "remote branch preserved — nothing lost"
        );

        let _ = std::fs::remove_dir_all(&bare);
        let _ = std::fs::remove_dir_all(&other);
    }
}

#[cfg(test)]
mod interactive_rebase_tests {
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
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir =
                std::env::temp_dir().join(format!("gitwand-rebase-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.com"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            repo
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
        fn write(&self, rel: &str, content: &str) {
            std::fs::write(self.path.join(rel), content).unwrap();
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
        fn sha(&self, rev: &str) -> String {
            String::from_utf8_lossy(&self.git(&["rev-parse", rev]).stdout)
                .trim()
                .to_string()
        }
        fn log_subjects(&self) -> String {
            String::from_utf8_lossy(&self.git(&["log", "--format=%s"]).stdout).to_string()
        }
    }

    fn run(
        repo: &TempRepo,
        base: &str,
        todo: Vec<String>,
    ) -> Result<InteractiveRebaseResult, String> {
        tauri::async_runtime::block_on(git_interactive_rebase(
            RepoDir::opened_for_test(&repo.path),
            base.to_string(),
            todo,
            None,
        ))
    }

    #[test]
    fn applies_an_injected_todo_and_drops_a_commit() {
        let repo = TempRepo::new();
        repo.write("a.txt", "a\n");
        repo.commit_all("A base");
        repo.write("b.txt", "b\n");
        repo.commit_all("B drop me");
        repo.write("c.txt", "c\n");
        repo.commit_all("C keep");

        // Rebase the two commits after the base, dropping the middle one.
        let base = repo.sha("HEAD~2");
        let todo = vec![
            format!("drop {} B drop me", repo.sha("HEAD~1")),
            format!("pick {} C keep", repo.sha("HEAD")),
        ];
        let res = run(&repo, &base, todo).expect("clean rebase should succeed");

        assert!(!res.conflict, "a clean drop must not report a conflict");
        let subjects = repo.log_subjects();
        assert!(
            !subjects.contains("B drop me"),
            "dropped commit should be gone: {subjects}"
        );
        assert!(subjects.contains("C keep"), "kept commit should remain");
        assert!(
            !repo.path.join("b.txt").exists(),
            "dropped commit's file must be absent"
        );
        assert!(
            repo.path.join("c.txt").exists(),
            "kept commit's file remains"
        );
    }

    #[test]
    fn reports_conflict_when_a_reorder_clashes() {
        let repo = TempRepo::new();
        repo.write("f.txt", "line1\n");
        repo.commit_all("base");
        repo.write("f.txt", "line1-v2\n");
        repo.commit_all("v2");
        repo.write("f.txt", "line1-v3\n");
        repo.commit_all("v3");

        // Swap the two edits to the same line — replaying them out of order
        // forces a 3-way conflict, which the command must surface.
        let base = repo.sha("HEAD~2");
        let todo = vec![
            format!("pick {} v3", repo.sha("HEAD")),
            format!("pick {} v2", repo.sha("HEAD~1")),
        ];
        let res = run(&repo, &base, todo).expect("a conflict is a normal result, not an error");

        assert!(res.conflict, "a clashing reorder must report a conflict");
        // The repo is left mid-rebase; TempRepo's Drop cleans it up.
        let _ = repo.git(&["rebase", "--abort"]);
    }
}

/// Regression coverage for #136: repos whose mainline is neither `main` nor
/// `master` used to make `git_branches`/`git_branch_top_authors` fail with
/// `fatal: failed to find 'main'`. These exercise the full Tauri commands
/// end-to-end (not just the `resolve_default_branch` helper) against a
/// "trunk"-only repo.
#[cfg(test)]
mod default_branch_setting_tests {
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
                "gitwand-default-branch-test-{}-{}-{}",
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
    fn git_branches_no_longer_fails_when_mainline_is_not_main_or_master() {
        let repo = TempRepo::new_trunk();
        // Previously: hardcoded "main" fallback -> `%(ahead-behind:main)` ->
        // `fatal: failed to find 'main'` -> Err(...) surfaced to the UI as a
        // notification (#136). Must now succeed.
        let branches = tauri::async_runtime::block_on(git_branches(
            RepoDir::opened_for_test(&repo.path),
            None,
        ))
        .expect("git_branches must not fail when the mainline isn't main/master");
        assert!(branches.iter().any(|b| b.name == "trunk"));
    }

    fn make_bare_remote(dir_name_prefix: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{}-{}-{}-{}", dir_name_prefix, pid, n, nanos));
        let out = Command::new(git_binary())
            .args(["init", "--bare", "-q", "-b", "trunk"])
            .arg(&dir)
            .output()
            .expect("git init --bare spawn");
        assert!(
            out.status.success(),
            "git init --bare failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        dir
    }

    #[test]
    fn git_branches_uses_the_configured_default_branch() {
        let repo = TempRepo::new_trunk();
        let bare = make_bare_remote("gitwand-default-branch-bare");
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "-u", "origin", "trunk"]);
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("a.txt", "2\n");
        repo.commit_all("feature work");
        repo.git_ok(&["push", "-q", "-u", "origin", "feature"]);

        // With "trunk" configured explicitly (Settings > Git > Default Branch),
        // feature's ahead-count relative to trunk must be 1.
        let branches = tauri::async_runtime::block_on(git_branches(
            RepoDir::opened_for_test(&repo.path),
            Some("trunk".to_string()),
        ))
        .expect("git_branches with a configured default branch must succeed");
        let feature = branches
            .iter()
            .find(|b| b.name == "feature")
            .expect("feature branch present");
        assert_eq!(feature.main_commit_count, 1);

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_branches_skips_remote_head_symref() {
        let repo = TempRepo::new_trunk();
        let bare = make_bare_remote("gitwand-remote-head-bare");
        repo.git_ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "-u", "origin", "trunk"]);
        // Creates refs/remotes/origin/HEAD -> origin/trunk, which
        // `%(refname:short)` renders as the bare "origin".
        repo.git_ok(&["remote", "set-head", "origin", "trunk"]);

        let branches = tauri::async_runtime::block_on(git_branches(
            RepoDir::opened_for_test(&repo.path),
            None,
        ))
        .expect("git_branches must succeed");
        assert!(
            !branches
                .iter()
                .any(|b| b.name == "origin" || b.name == "origin/HEAD"),
            "remote HEAD symref must not be listed as a branch: {:?}",
            branches.iter().map(|b| &b.name).collect::<Vec<_>>()
        );
        assert!(branches
            .iter()
            .any(|b| b.is_remote && b.name == "origin/trunk"));

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_branches_flags_non_origin_remote_branches_as_remote() {
        let repo = TempRepo::new_trunk();
        let bare = make_bare_remote("gitwand-upstream-remote-bare");
        repo.git_ok(&["remote", "add", "upstream", bare.to_str().unwrap()]);
        repo.git_ok(&["push", "-q", "upstream", "trunk"]);
        repo.git_ok(&["fetch", "-q", "upstream"]);

        let branches = tauri::async_runtime::block_on(git_branches(
            RepoDir::opened_for_test(&repo.path),
            None,
        ))
        .expect("git_branches must succeed");
        let up = branches
            .iter()
            .find(|b| b.name == "upstream/trunk")
            .expect("upstream/trunk listed");
        assert!(
            up.is_remote,
            "branch of a non-origin remote must be flagged remote"
        );
        let local = branches
            .iter()
            .find(|b| b.name == "trunk")
            .expect("trunk listed");
        assert!(!local.is_remote);

        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn git_branch_top_authors_no_longer_fails_when_mainline_is_not_main_or_master() {
        let repo = TempRepo::new_trunk();
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("a.txt", "2\n");
        repo.commit_all("feature work");

        let authors = tauri::async_runtime::block_on(git_branch_top_authors(
            RepoDir::opened_for_test(&repo.path),
            vec!["feature".to_string()],
            None,
        ))
        .expect("git_branch_top_authors must not fail when the mainline isn't main/master");
        assert_eq!(authors.len(), 1);
        assert_eq!(authors[0].branch, "feature");
        assert_eq!(authors[0].name, "Test");
    }
}

/// Regression coverage for #151: `git_stash_list` used git's lenient `%ai`
/// ("2026-08-11 09:16:44 +0200"), which JavaScriptCore — the webview on the
/// macOS/Linux builds — refuses to parse, so the Stash Manager rendered
/// "Invalid Date" for every entry. The date must be strict ISO 8601 (`%aI`).
#[cfg(test)]
mod stash_and_tag_date_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use regex::Regex;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// `%aI` / `:iso-strict` emit a bare `Z` for UTC commits and `±HH:MM`
    /// otherwise — both are accepted by `new Date()` in every JS engine.
    const STRICT_ISO: &str = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$";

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
            let dir =
                std::env::temp_dir().join(format!("gitwand-date-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git_ok(&["init", "-q", "-b", "main"]);
            repo.git_ok(&["config", "user.name", "Test"]);
            repo.git_ok(&["config", "user.email", "test@example.com"]);
            repo.git_ok(&["config", "commit.gpgsign", "false"]);
            repo.git_ok(&["config", "tag.gpgsign", "false"]);
            repo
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
        fn write(&self, rel: &str, content: &str) {
            std::fs::write(self.path.join(rel), content).unwrap();
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
    }

    #[test]
    fn stash_show_ignores_user_patch_config() {
        let repo = TempRepo::new();
        repo.write("é t.txt", "v1\n");
        repo.commit_all("base");
        repo.write("é t.txt", "v2\n");
        repo.write("untracked.txt", "u\n");
        repo.git_ok(&["stash", "push", "-q", "-u", "-m", "s"]);
        let show = || {
            tauri::async_runtime::block_on(git_stash_show(RepoDir::opened_for_test(&repo.path), 0))
                .unwrap()
        };
        let clean = show();
        assert!(clean.contains("diff --git a/é t.txt b/é t.txt"), "{clean}");
        assert!(clean.contains("untracked.txt"), "{clean}");
        for (k, v) in crate::git::HOSTILE_PATCH_CONFIG {
            repo.git_ok(&["config", k, v]);
        }
        assert_eq!(show(), clean);
    }

    #[test]
    fn stash_list_dates_are_strict_iso_8601() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("base");

        repo.write("a.txt", "v2\n");
        repo.git_ok(&["stash", "push", "-q", "-m", "first stash"]);
        repo.write("a.txt", "v3\n");
        repo.git_ok(&["stash", "push", "-q", "-m", "second stash"]);

        let entries =
            tauri::async_runtime::block_on(git_stash_list(RepoDir::opened_for_test(&repo.path)))
                .expect("git_stash_list must succeed on a repo with stashes");

        assert_eq!(entries.len(), 2, "both stashes must be listed");
        let re = Regex::new(STRICT_ISO).unwrap();
        for e in &entries {
            assert!(
                re.is_match(&e.date),
                "stash date {:?} is not strict ISO 8601 — the webview will render \
                 \"Invalid Date\" (#151)",
                e.date
            );
            // A space separator or a colon-less offset is exactly the %ai shape
            // this test exists to keep out.
            assert!(
                !e.date.contains(' '),
                "date must not contain a space: {:?}",
                e.date
            );
        }
        // Sanity: the rest of the entry is still parsed correctly.
        assert_eq!(entries[0].message, "second stash");
        assert_eq!(entries[0].branch, "main");
        assert_eq!(entries[1].message, "first stash");
    }

    #[test]
    fn stash_list_date_round_trips_to_the_commit_timestamp() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("base");
        repo.write("a.txt", "v2\n");
        repo.git_ok(&["stash", "push", "-q", "-m", "anchored"]);

        let entries =
            tauri::async_runtime::block_on(git_stash_list(RepoDir::opened_for_test(&repo.path)))
                .unwrap();
        assert_eq!(entries.len(), 1);

        // The reported date must equal git's own iso-strict rendering of the
        // stash commit — guards against a future "reformat it ourselves" change
        // silently shifting the timezone.
        let iso_strict_from_git = String::from_utf8_lossy(
            &repo
                .git(&[
                    "log",
                    "-1",
                    "--date=iso-strict",
                    "--format=%ad",
                    &entries[0].hash,
                ])
                .stdout,
        )
        .trim()
        .to_string();
        assert_eq!(
            entries[0].date, iso_strict_from_git,
            "date must equal git's own iso-strict rendering of the stash commit"
        );
    }

    #[test]
    fn tag_list_dates_are_strict_iso_8601() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("base");
        // Annotated tag → taggerdate; lightweight tag → creatordate. git_list_tags
        // picks one or the other (ops.rs), so both paths need coverage.
        repo.git_ok(&["tag", "-a", "v1.0.0", "-m", "release 1.0.0"]);
        repo.git_ok(&["tag", "lightweight"]);

        let tags =
            tauri::async_runtime::block_on(git_list_tags(RepoDir::opened_for_test(&repo.path)))
                .expect("git_list_tags must succeed");
        assert_eq!(tags.len(), 2, "both tags must be listed");

        let re = Regex::new(STRICT_ISO).unwrap();
        for t in &tags {
            assert!(
                re.is_match(&t.date),
                "tag {:?} date {:?} is not strict ISO 8601 — TagsPanel.relativeDate \
                 renders \"NaN years ago\" (#151, sibling of the stash bug)",
                t.name,
                t.date
            );
        }
        assert!(
            tags.iter().any(|t| t.name == "v1.0.0" && t.is_annotated),
            "the annotated tag must be flagged is_annotated"
        );
    }
}

/// v3.8 Time Machine: every destructive command must leave a restorable
/// snapshot behind, and a snapshot failure must never block the operation
/// the user actually asked for.
#[cfg(test)]
mod snapshot_hook_tests {
    use super::*;
    use crate::git::cmd::git_binary;
    use crate::git::snapshot::{list_snapshots_inner, restore_snapshot_inner};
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
                "gitwand-snapshot-hook-test-{}-{}-{}",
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

        fn cwd(&self) -> String {
            self.path.to_str().unwrap().to_string()
        }

        fn opened(&self) -> RepoDir {
            RepoDir::opened_for_test(&self.path)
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
    }

    #[test]
    fn discard_takes_a_snapshot_first() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "unsaved work\n");

        tauri::async_runtime::block_on(git_discard(
            repo.opened(),
            vec!["a.txt".to_string()],
            false,
            None,
        ))
        .expect("discard failed");

        // The discard happened…
        assert_eq!(repo.read("a.txt"), "v1\n");

        // …and it is undoable.
        let snaps = list_snapshots_inner(&repo.cwd()).unwrap();
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].kind, "discard");

        restore_snapshot_inner(&repo.cwd(), &snaps[0].id).unwrap();
        assert_eq!(repo.read("a.txt"), "unsaved work\n");
    }

    #[test]
    fn hard_reset_takes_a_snapshot_first() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "v2\n");
        repo.commit_all("c2");

        tauri::async_runtime::block_on(git_reset_to_commit(
            repo.opened(),
            "HEAD~1".to_string(),
            "hard".to_string(),
            None,
        ))
        .expect("reset failed");

        let snaps = list_snapshots_inner(&repo.cwd()).unwrap();
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].kind, "reset");

        restore_snapshot_inner(&repo.cwd(), &snaps[0].id).unwrap();
        assert_eq!(repo.read("a.txt"), "v2\n");
    }

    #[test]
    fn keep_reset_moves_head_and_preserves_unrelated_local_edit() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.write("b.txt", "b1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "v2\n");
        repo.commit_all("c2");
        // Local edit on a file the reset does not touch.
        repo.write("b.txt", "local edit\n");

        tauri::async_runtime::block_on(git_reset_to_commit(
            repo.opened(),
            "HEAD~1".to_string(),
            "keep".to_string(),
            Some(false),
        ))
        .expect("keep reset should succeed");

        assert_eq!(repo.read("a.txt"), "v1\n");
        assert_eq!(repo.read("b.txt"), "local edit\n");
    }

    #[test]
    fn keep_reset_refuses_and_discards_nothing_when_an_edit_would_be_overwritten() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "v2\n");
        repo.commit_all("c2");
        repo.write("a.txt", "local edit\n");
        let head_before = repo.git(&["rev-parse", "HEAD"]).stdout;

        let err = tauri::async_runtime::block_on(git_reset_to_commit(
            repo.opened(),
            "HEAD~1".to_string(),
            "keep".to_string(),
            Some(false),
        ))
        .expect_err("keep reset must refuse");

        assert!(
            err.starts_with(RESET_KEEP_BLOCKED_PREFIX),
            "unexpected error: {err}"
        );
        assert!(err.contains("a.txt"), "must name the file: {err}");
        assert_eq!(repo.read("a.txt"), "local edit\n");
        assert_eq!(repo.git(&["rev-parse", "HEAD"]).stdout, head_before);
    }

    #[test]
    fn reset_rejects_an_unknown_mode() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        let err = tauri::async_runtime::block_on(git_reset_to_commit(
            repo.opened(),
            "HEAD".to_string(),
            "bogus".to_string(),
            Some(false),
        ))
        .expect_err("unknown mode must be refused");
        assert!(err.contains("bogus"), "{err}");
    }

    #[test]
    fn reset_keep_blocked_files_parses_git_stderr() {
        let a = "error: Entry 'a.txt' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision 'HEAD~1'.\n";
        assert_eq!(reset_keep_blocked_files(a), Some(vec!["a.txt".to_string()]));
        let b = "error: Your local changes to the following files would be overwritten by reset:\n\tx/y.txt\n\tz.txt\nPlease commit your changes or stash them before you reset.\nAborting\n";
        assert_eq!(
            reset_keep_blocked_files(b),
            Some(vec!["x/y.txt".to_string(), "z.txt".to_string()])
        );
        assert_eq!(reset_keep_blocked_files("fatal: bad revision 'zz'\n"), None);
    }

    #[test]
    fn switch_branch_takes_a_snapshot_first() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.git(&["branch", "other"]);

        tauri::async_runtime::block_on(git_switch_branch(repo.opened(), "other".to_string(), None))
            .expect("switch failed");

        let snaps = list_snapshots_inner(&repo.cwd()).unwrap();
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].kind, "checkout");
        // The snapshot records where we came FROM, which is what makes it
        // useful as an undo target.
        assert_eq!(snaps[0].head_ref.as_deref(), Some("main"));
    }

    #[test]
    fn snapshots_are_skipped_when_the_setting_is_off() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "unsaved work\n");

        tauri::async_runtime::block_on(git_discard(
            repo.opened(),
            vec!["a.txt".to_string()],
            false,
            Some(false),
        ))
        .expect("discard failed");

        // The discard still happened, it just left no safety net.
        assert_eq!(repo.read("a.txt"), "v1\n");
        assert!(list_snapshots_inner(&repo.cwd()).unwrap().is_empty());
    }

    #[test]
    fn snapshot_failure_never_blocks_the_operation() {
        // A repo with no HEAD cannot be snapshotted (`create_snapshot_inner`
        // returns None), but the operation must still run.
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.git(&["add", "-A"]);

        let res = tauri::async_runtime::block_on(git_reset_to_commit(
            repo.opened(),
            "HEAD".to_string(),
            "mixed".to_string(),
            None,
        ));

        // `git reset` on a headless repo fails on its own terms, not because
        // of snapshots — what matters is that we reached it at all.
        assert!(list_snapshots_inner(&repo.cwd()).unwrap().is_empty());
        let _ = res;
    }
}

#[cfg(test)]
mod merge_no_ff_tests {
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
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir =
                std::env::temp_dir().join(format!("gitwand-noff-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git_ok(&["init", "-q", "-b", "main"]);
            repo.git_ok(&["config", "user.name", "Test"]);
            repo.git_ok(&["config", "user.email", "test@example.com"]);
            repo.git_ok(&["config", "commit.gpgsign", "false"]);
            repo
        }
        fn opened(&self) -> RepoDir {
            RepoDir::opened_for_test(&self.path)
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
        fn write(&self, rel: &str, content: &str) {
            std::fs::write(self.path.join(rel), content).unwrap();
        }
        fn commit_all(&self, msg: &str) {
            self.git_ok(&["add", "-A"]);
            self.git_ok(&["commit", "-q", "-m", msg]);
        }
        fn parent_count_of_head(&self) -> usize {
            let out = self.git(&["rev-list", "--parents", "-n", "1", "HEAD"]);
            let line = String::from_utf8_lossy(&out.stdout);
            line.split_whitespace().count().saturating_sub(1)
        }
    }

    /// `feature` branches off `main` and gets one extra commit; `main` gets
    /// none, so merging `feature` into `main` is fast-forwardable.
    fn make_fast_forwardable(repo: &TempRepo) {
        repo.write("a.txt", "base\n");
        repo.commit_all("base");
        repo.git_ok(&["checkout", "-q", "-b", "feature"]);
        repo.write("a.txt", "feature change\n");
        repo.commit_all("feature commit");
        repo.git_ok(&["checkout", "-q", "main"]);
    }

    #[test]
    fn no_ff_true_creates_merge_commit_even_when_fast_forward_possible() {
        let repo = TempRepo::new();
        make_fast_forwardable(&repo);

        let result = tauri::async_runtime::block_on(git_merge(
            repo.opened(),
            "feature".to_string(),
            Some(true),
            None,
        ))
        .expect("merge must succeed");

        assert!(result.success, "merge failed: {}", result.message);
        assert_eq!(
            repo.parent_count_of_head(),
            2,
            "--no-ff must produce a merge commit with 2 parents even on a fast-forwardable branch"
        );
    }

    #[test]
    fn no_ff_false_fast_forwards_when_possible() {
        let repo = TempRepo::new();
        make_fast_forwardable(&repo);

        let result = tauri::async_runtime::block_on(git_merge(
            repo.opened(),
            "feature".to_string(),
            Some(false),
            None,
        ))
        .expect("merge must succeed");

        assert!(result.success, "merge failed: {}", result.message);
        assert_eq!(
            repo.parent_count_of_head(),
            1,
            "default merge must fast-forward (1 parent) when possible"
        );
    }
}

#[cfg(test)]
mod operation_action_tests {
    use super::operation_action_args;

    #[test]
    fn builds_args_for_each_supported_pair() {
        assert_eq!(
            operation_action_args("merge", "abort").unwrap(),
            vec!["merge", "--abort"]
        );
        assert_eq!(
            operation_action_args("merge", "continue").unwrap(),
            vec!["merge", "--continue"]
        );
        assert_eq!(
            operation_action_args("cherry_pick", "abort").unwrap(),
            vec!["cherry-pick", "--abort"]
        );
        assert_eq!(
            operation_action_args("cherry_pick", "skip").unwrap(),
            vec!["cherry-pick", "--skip"]
        );
        assert_eq!(
            operation_action_args("revert", "continue").unwrap(),
            vec!["revert", "--continue"]
        );
        assert_eq!(
            operation_action_args("rebase", "skip").unwrap(),
            vec!["rebase", "--skip"]
        );
    }

    #[test]
    fn refuses_merge_skip_because_git_has_no_such_option() {
        assert!(operation_action_args("merge", "skip").is_err());
    }

    #[test]
    fn refuses_unknown_operation_or_action() {
        assert!(operation_action_args("bisect", "abort").is_err());
        assert!(operation_action_args("merge", "quit").is_err());
        // An argument that would be read as an option must never reach git.
        assert!(operation_action_args("--upload-pack=evil", "abort").is_err());
    }
}

#[cfg(test)]
mod reveal_tests {
    use super::{reveal_target, strip_forge_tokens, RepoDir, FORGE_TOKEN_VARS};

    #[test]
    fn strip_forge_tokens_removes_every_forge_token_from_the_child_env() {
        let mut cmd = std::process::Command::new("true");
        for var in FORGE_TOKEN_VARS {
            cmd.env(var, "secret");
        }
        strip_forge_tokens(&mut cmd);
        let envs: Vec<_> = cmd.get_envs().collect();
        for var in FORGE_TOKEN_VARS {
            assert!(
                envs.contains(&(std::ffi::OsStr::new(var), None)),
                "{} still reaches the child",
                var
            );
        }
        assert_eq!(
            FORGE_TOKEN_VARS,
            [
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "GITLAB_TOKEN",
                "GITLAB_ACCESS_TOKEN"
            ]
        );
    }

    fn temp_repo(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gitwand-reveal-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("a.rs"), "").unwrap();
        dir
    }

    #[test]
    fn reveal_target_resolves_an_existing_path_inside_the_repo() {
        let repo = temp_repo("ok");
        let cwd = RepoDir::opened_for_test(&repo);
        let target = reveal_target(&cwd, "src/a.rs").unwrap();
        assert!(target.ends_with("src/a.rs"));
        assert!(target.is_absolute());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn reveal_target_refuses_paths_outside_the_repo() {
        let repo = temp_repo("escape");
        let cwd = RepoDir::opened_for_test(&repo);
        let err = reveal_target(&cwd, "../").unwrap_err();
        assert!(err.contains("path escapes cwd"), "{err}");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(std::env::temp_dir(), repo.join("link-out")).unwrap();
            let err = reveal_target(&cwd, "link-out").unwrap_err();
            assert!(err.contains("path escapes cwd"), "{err}");
        }
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn reveal_target_reports_a_missing_path() {
        let repo = temp_repo("missing");
        let cwd = RepoDir::opened_for_test(&repo);
        assert_eq!(
            reveal_target(&cwd, "src/gone.rs").unwrap_err(),
            "Path not found: src/gone.rs"
        );
        let _ = std::fs::remove_dir_all(&repo);
    }
}

#[cfg(test)]
mod force_with_lease_tests {
    use super::force_with_lease_arg;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn builds_an_explicit_lease() {
        assert_eq!(
            force_with_lease_arg("feat/x", SHA).unwrap(),
            format!("--force-with-lease=refs/heads/feat/x:{SHA}")
        );
    }

    #[test]
    fn rejects_bad_sha() {
        assert!(force_with_lease_arg("feat", "HEAD").is_err());
        assert!(force_with_lease_arg("feat", &SHA[..39]).is_err());
        assert!(force_with_lease_arg("feat", &SHA.replace('0', "g")).is_err());
    }

    #[test]
    fn rejects_bad_branch() {
        for b in [
            "", "-f", "a b", "a:b", "a..b", "a~1", "a\\b", "a\nb", "x/", "a@{1}",
        ] {
            assert!(force_with_lease_arg(b, SHA).is_err(), "{b:?}");
        }
    }
}

#[cfg(test)]
mod git_push_force_tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    /// `feature` published from `repo` (tracking `origin/feature`), plus a
    /// second clone (`<sandbox>/mate`) of the same remote, as a collaborator.
    fn published() -> (TempRepo, PathBuf, PathBuf) {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.commit("f.txt", "1\n", "feature 1");
        repo.git(&["push", "-q", "-u", "origin", "feature"]);
        git_at(
            &repo.sandbox,
            &[
                "clone",
                "-q",
                "-b",
                "feature",
                bare.to_str().unwrap(),
                "mate",
            ],
        );
        let mate = repo.sandbox.join("mate");
        git_at(&mate, &["config", "user.name", "Mate"]);
        git_at(&mate, &["config", "user.email", "mate@example.com"]);
        git_at(&mate, &["config", "commit.gpgsign", "false"]);
        (repo, bare, mate)
    }

    fn force_push(repo: &TempRepo, lease: Option<(&str, &str)>) -> GitPushPullResult {
        tauri::async_runtime::block_on(git_push(
            RepoDir::opened_for_test(&repo.path),
            None,
            Some(true),
            lease.map(|l| l.0.to_string()),
            lease.map(|l| l.1.to_string()),
        ))
        .unwrap()
    }

    fn has_force_if_includes() -> bool {
        supports_force_if_includes(crate::stack::guard::git_version())
    }

    #[test]
    fn force_if_includes_needs_git_2_30() {
        assert!(!supports_force_if_includes(None));
        assert!(!supports_force_if_includes(Some((2, 29))));
        assert!(supports_force_if_includes(Some((2, 30))));
        assert!(supports_force_if_includes(Some((3, 0))));
    }

    /// The background fetch brought a collaborator's commit into
    /// `origin/feature`; the user rewrote their branch without ever pulling
    /// it. A bare `--force-with-lease` would compare with the fetched tip and
    /// overwrite it.
    #[test]
    fn refuses_to_overwrite_a_fetched_commit_never_integrated() {
        if !has_force_if_includes() {
            return;
        }
        let (repo, bare, mate) = published();
        std::fs::write(mate.join("m.txt"), "mate\n").unwrap();
        git_at(&mate, &["add", "-A"]);
        git_at(&mate, &["commit", "-q", "-m", "mate"]);
        git_at(&mate, &["push", "-q", "origin", "feature"]);
        let theirs = git_at(&bare, &["rev-parse", "feature"]);
        repo.git(&["fetch", "-q", "origin"]);
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "feature 1 amended"]);

        let r = force_push(&repo, None);
        assert!(!r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "feature"]), theirs);
    }

    /// Rewriting one's own published commits (amend, rebase) still pushes.
    #[test]
    fn force_pushes_a_rewrite_of_the_users_own_commits() {
        let (repo, bare, _mate) = published();
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "feature 1 amended"]);
        let local = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["fetch", "-q", "origin"]);

        let r = force_push(&repo, None);
        assert!(r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "feature"]), local);
    }

    /// `push.default=upstream` with an upstream named differently: the
    /// explicit lease must name the branch the push updates (`topic`), not the
    /// local one (`feature`), which the remote does not have.
    #[test]
    fn an_explicit_lease_names_the_push_destination() {
        let (repo, bare, _mate) = published();
        repo.git(&["push", "-q", "origin", "feature:topic"]);
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["branch", "-q", "--set-upstream-to=origin/topic"]);
        repo.git(&["config", "push.default", "upstream"]);
        let judged = repo.git(&["rev-parse", "origin/topic"]);
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "amended"]);
        let local = repo.git(&["rev-parse", "HEAD"]);
        assert_eq!(
            push_destination(repo.path.to_str().unwrap(), "feature"),
            PushDest::Branch("topic".to_string())
        );

        let r = force_push(&repo, Some(("feature", &judged)));
        assert!(r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "topic"]), local);
    }

    /// A publish (`--set-upstream origin HEAD`) of a branch already on origin
    /// leases the tip the user was shown, under the local name.
    #[test]
    fn a_publish_force_push_leases_the_local_name_on_origin() {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        repo.git(&["checkout", "-q", "-b", "fresh"]);
        repo.commit("f.txt", "1\n", "fresh 1");
        repo.git(&["push", "-q", "origin", "fresh"]);
        repo.git(&["fetch", "-q", "origin"]);
        let shown = repo.git(&["rev-parse", "origin/fresh"]);
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "fresh amended"]);
        let local = repo.git(&["rev-parse", "HEAD"]);
        let publish = |sha: &str| {
            tauri::async_runtime::block_on(git_push(
                RepoDir::opened_for_test(&repo.path),
                Some(true),
                Some(true),
                Some("fresh".to_string()),
                Some(sha.to_string()),
            ))
            .unwrap()
        };
        let stale = publish(&"0".repeat(40));
        assert!(!stale.success, "{}", stale.message);
        let r = publish(&shown);
        assert!(r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "fresh"]), local);
    }

    /// Without a lease, a branch pushed under another name still force
    /// pushes: `--force-if-includes` would read the reflog of a local
    /// `topic` that does not exist and always refuse.
    #[test]
    fn a_bare_force_push_under_another_name_is_not_always_refused() {
        let (repo, bare, _mate) = published();
        repo.git(&["push", "-q", "origin", "feature:topic"]);
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["branch", "-q", "--set-upstream-to=origin/topic"]);
        repo.git(&["config", "push.default", "upstream"]);
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "amended"]);
        let local = repo.git(&["rev-parse", "HEAD"]);

        // Even with the check turned on in config.
        repo.git(&["config", "push.useForceIfIncludes", "true"]);
        let r = force_push(&repo, None);
        assert!(r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "topic"]), local);
    }

    /// The explicit lease still refuses once the destination moved past the
    /// sha it was judged against.
    #[test]
    fn an_explicit_lease_refuses_a_moved_destination() {
        let (repo, bare, mate) = published();
        let judged = repo.git(&["rev-parse", "origin/feature"]);
        std::fs::write(mate.join("m.txt"), "mate\n").unwrap();
        git_at(&mate, &["add", "-A"]);
        git_at(&mate, &["commit", "-q", "-m", "mate"]);
        git_at(&mate, &["push", "-q", "origin", "feature"]);
        let theirs = git_at(&bare, &["rev-parse", "feature"]);
        repo.write("f.txt", "2\n");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "amended"]);

        let r = force_push(&repo, Some(("feature", &judged)));
        assert!(!r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "feature"]), theirs);
    }

    /// Custom and single-branch fetch refspecs: the tracking ref is mapped
    /// back to the branch, so the lease and the rename check stay right.
    #[test]
    fn push_destination_reads_custom_and_single_branch_refspecs() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&[
            "config",
            "--replace-all",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/heads/*",
        ]);
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["branch", "-q", "--set-upstream-to=origin/heads/main"]);
        repo.git(&["config", "push.default", "upstream"]);
        let cwd = repo.path.to_str().unwrap();
        assert_eq!(
            push_destination(cwd, "main"),
            PushDest::Branch("main".to_string())
        );

        repo.git(&[
            "config",
            "--replace-all",
            "remote.origin.fetch",
            "+refs/heads/main:refs/remotes/origin/main",
        ]);
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["branch", "-q", "--set-upstream-to=origin/main"]);
        assert_eq!(
            push_destination(cwd, "main"),
            PushDest::Branch("main".to_string())
        );
    }

    #[test]
    fn remote_branch_of_reads_refspecs_back() {
        let glob = "+refs/heads/*:refs/remotes/origin/*";
        assert_eq!(
            remote_branch_of(glob, "refs/remotes/origin/feat/x").as_deref(),
            Some("feat/x")
        );
        assert_eq!(remote_branch_of(glob, "refs/remotes/fork/feat"), None);
        let custom = "+refs/heads/*:refs/remotes/origin/heads/*";
        assert_eq!(
            remote_branch_of(custom, "refs/remotes/origin/heads/main").as_deref(),
            Some("main")
        );
        let single =
            "+refs/heads/main:refs/remotes/origin/main\n+refs/heads/dev:refs/remotes/origin/dev";
        assert_eq!(
            remote_branch_of(single, "refs/remotes/origin/dev").as_deref(),
            Some("dev")
        );
        assert_eq!(remote_branch_of(single, "refs/remotes/origin/other"), None);
        // Not a branch, a negative refspec, or nothing configured: unmapped.
        assert_eq!(
            remote_branch_of(
                "+refs/tags/*:refs/remotes/origin/*",
                "refs/remotes/origin/v1"
            ),
            None
        );
        assert_eq!(
            remote_branch_of("^refs/heads/x", "refs/remotes/origin/x"),
            None
        );
        // Excluded by a negative refspec: a stale tracking ref, not a tip.
        let neg = "+refs/heads/*:refs/remotes/origin/*\n^refs/heads/wip\n^refs/heads/tmp-*";
        assert_eq!(remote_branch_of(neg, "refs/remotes/origin/wip"), None);
        assert_eq!(remote_branch_of(neg, "refs/remotes/origin/tmp-1"), None);
        assert_eq!(
            remote_branch_of(neg, "refs/remotes/origin/main").as_deref(),
            Some("main")
        );
        assert_eq!(remote_branch_of("", "refs/remotes/origin/main"), None);
    }

    /// A tag named like the branch makes `symbolic-ref --short` print
    /// `heads/<b>`; the branch name must come out plain.
    #[test]
    fn head_branch_is_plain_when_a_tag_shares_the_name() {
        let repo = TempRepo::new();
        repo.git(&["tag", "main"]);
        assert_eq!(
            head_branch(repo.path.to_str().unwrap()).as_deref(),
            Some("main")
        );
    }

    #[test]
    fn push_destination_ignores_a_longer_branch_sharing_the_prefix() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "-q", "feat/x"]);
        repo.git(&["config", "branch.feat/x.remote", "origin"]);
        repo.git(&["config", "branch.feat/x.merge", "refs/heads/other"]);
        repo.git(&["config", "push.default", "upstream"]);
        assert_eq!(
            push_destination(repo.path.to_str().unwrap(), "feat"),
            PushDest::None
        );
        assert_eq!(
            push_destination(repo.path.to_str().unwrap(), "feat/x"),
            PushDest::Branch("other".to_string())
        );
    }
}

#[cfg(test)]
mod push_branch_tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    /// `step-2` published with `-u`, then amended while `main` is checked out.
    /// Returns (repo, bare, old origin/step-2 sha, local step-2 sha).
    fn amended_step2() -> (TempRepo, std::path::PathBuf, String, String) {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        repo.git(&["checkout", "-q", "-b", "step-2"]);
        repo.commit("b.txt", "1", "step 2");
        repo.git(&["push", "-q", "-u", "origin", "step-2"]);
        let old = git_at(&bare, &["rev-parse", "step-2"]);
        repo.write("b.txt", "2");
        repo.git(&["commit", "-q", "-a", "--amend", "-m", "step 2 amended"]);
        let local = repo.git(&["rev-parse", "step-2"]);
        repo.git(&["checkout", "-q", "main"]);
        (repo, bare, old, local)
    }

    fn push(repo: &TempRepo, branch: &str, lease: &str) -> Result<GitPushPullResult, String> {
        tauri::async_runtime::block_on(git_push_branch(
            RepoDir::opened_for_test(&repo.path),
            branch.to_string(),
            lease.to_string(),
        ))
    }

    #[test]
    fn push_branch_force_pushes_a_non_checked_out_branch_with_its_lease() {
        let (repo, bare, old, local) = amended_step2();
        let r = push(&repo, "step-2", &old).unwrap();
        assert!(r.success, "{}", r.message);
        assert_eq!(git_at(&bare, &["rev-parse", "step-2"]), local);
    }

    #[test]
    fn push_branch_refuses_a_stale_lease() {
        let (repo, bare, old, _local) = amended_step2();
        let r = push(&repo, "step-2", &"0".repeat(40)).unwrap();
        assert!(!r.success);
        assert_eq!(git_at(&bare, &["rev-parse", "step-2"]), old);
    }

    #[test]
    fn push_branch_without_upstream_errors() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "step-3"]);
        let err = push(&repo, "step-3", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "step-3 has no upstream");
    }

    #[test]
    fn push_branch_refuses_a_dash_name() {
        let repo = TempRepo::new();
        let err = push(&repo, "-f", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "invalid branch name: -f");
    }

    #[test]
    fn push_branch_refuses_a_merge_ref_outside_refs_heads() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "step-4"]);
        repo.git(&["config", "branch.step-4.remote", "origin"]);
        repo.git(&["config", "branch.step-4.merge", "refs/tags/x"]);
        let err = push(&repo, "step-4", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "step-4 has no upstream branch under refs/heads/");
    }

    #[test]
    fn push_branch_refuses_a_remote_starting_with_a_dash() {
        let repo = TempRepo::new();
        repo.git(&["branch", "step-5"]);
        repo.git(&["config", "branch.step-5.remote", "--upload-pack=x"]);
        repo.git(&["config", "branch.step-5.merge", "refs/heads/step-5"]);
        let err = push(&repo, "step-5", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "invalid remote: --upload-pack=x");
    }

    /// C-1: `git switch -c step-2 origin/main` makes step-2 track main. A
    /// layer pushed to its upstream would land on the remote main.
    #[test]
    fn push_branch_refuses_an_upstream_with_another_name() {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        let remote_main = git_at(&bare, &["rev-parse", "main"]);
        repo.git(&["switch", "-q", "-c", "step-2", "origin/main"]);
        repo.commit("b.txt", "2", "step 2");
        repo.git(&["checkout", "-q", "main"]);
        let err = push(&repo, "step-2", &remote_main).err().unwrap();
        assert_eq!(
            err,
            "step-2 tracks origin/main, not origin/step-2: push it yourself"
        );
        assert_eq!(git_at(&bare, &["rev-parse", "main"]), remote_main);
    }

    /// C-1: `--track step-1` gives step-2 the remote "." — a push would
    /// overwrite the local step-1.
    #[test]
    fn push_branch_refuses_a_local_upstream() {
        let repo = TempRepo::new();
        repo.git(&["branch", "step-1"]);
        repo.git(&["switch", "-q", "-c", "step-2", "--track", "step-1"]);
        repo.commit("b.txt", "2", "step 2");
        repo.git(&["checkout", "-q", "main"]);
        let step1 = repo.git(&["rev-parse", "step-1"]);
        let err = push(&repo, "step-2", &step1).err().unwrap();
        assert_eq!(
            err,
            "step-2 tracks a local branch, not a remote: push it yourself"
        );
        assert_eq!(repo.git(&["rev-parse", "step-1"]), step1);
    }

    #[test]
    fn push_branch_with_half_an_upstream_errors() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "only-remote"]);
        repo.git(&["config", "branch.only-remote.remote", "origin"]);
        let err = push(&repo, "only-remote", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "only-remote has no upstream");
        repo.git(&["branch", "only-merge"]);
        repo.git(&["config", "branch.only-merge.merge", "refs/heads/only-merge"]);
        let err = push(&repo, "only-merge", &"0".repeat(40)).err().unwrap();
        assert_eq!(err, "only-merge has no upstream");
    }
}

/// `get_conflicted_files` names paths exactly as `git status` does: with the
/// default `core.quotePath=true`, `git diff --name-only` prints `"caf\303\251.txt"`,
/// which no caller could match against the status list.
#[cfg(test)]
mod conflicted_files_tests {
    use super::*;
    use crate::git::git_binary;
    use crate::worktree::test_support::TempRepo;

    fn conflicted_repo(names: &[&str]) -> TempRepo {
        let repo = TempRepo::new();
        for n in names {
            repo.write(n, "base\n");
        }
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "base"]);
        repo.git(&["checkout", "-q", "-b", "side"]);
        for n in names {
            repo.write(n, "side\n");
        }
        repo.git(&["commit", "-q", "-am", "side"]);
        repo.git(&["checkout", "-q", "main"]);
        for n in names {
            repo.write(n, "main\n");
        }
        repo.git(&["commit", "-q", "-am", "main"]);
        let merge = std::process::Command::new(git_binary())
            .args(["merge", "side"])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        assert!(!merge.status.success(), "the merge must conflict");
        repo
    }

    fn conflicted(repo: &TempRepo) -> Vec<String> {
        let cwd = RepoDir::opened_for_test(&repo.path);
        let mut files = tauri::async_runtime::block_on(get_conflicted_files(cwd)).unwrap();
        files.sort();
        files
    }

    #[test]
    fn names_a_non_ascii_conflicted_path_unquoted() {
        let repo = conflicted_repo(&["café.txt", "plain.txt"]);
        repo.git(&["config", "core.quotePath", "true"]);
        assert_eq!(conflicted(&repo), vec!["café.txt", "plain.txt"]);
    }

    #[cfg(not(windows))]
    #[test]
    fn names_a_path_git_would_c_quote_exactly() {
        let repo = conflicted_repo(&["a\"b.txt", "sp ace.txt"]);
        assert_eq!(conflicted(&repo), vec!["a\"b.txt", "sp ace.txt"]);
    }
}
