//! Scratch worktree commands (v2.20.0).
//!
//! A "scratch worktree" is a temporary, isolated git worktree
//! (`gitwand-scratch-<timestamp>`) created as a sibling of the repo so the user
//! can resolve conflicts without touching the active checkout, then bring the
//! result back in one click — with automatic cleanup on merge-back or discard.
//!
//! Builds on the existing worktree plumbing in `commands::ops`
//! (`git_worktree_add` / `git_worktree_remove` / `git_worktree_prune`).
//!
//! Security: every user-supplied path MUST go through `safe_repo_path()` and
//! every git invocation MUST pass discrete `.args([...])` — never string
//! interpolation (see AGENTS.md).

use crate::git::{git_cmd, repo_lock, safe_repo_path};
use crate::repo_registry::RepoDir;
use crate::types::{ScratchMergeBackOutcome, ScratchWorktree};
use crate::worktree::forget::forget;
use crate::worktree::record::{self, Kind, WorktreeRecord};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Run a git command in `dir`, returning trimmed stdout on success or a
/// formatted error (stderr) on failure. All args are passed discretely — never
/// interpolated — per AGENTS.md.
pub(crate) fn git_in(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_cmd()
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git {:?} failed to spawn: {}", args, e))?;
    if !output.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Validate a `cwd` string and return its canonical absolute path. We reuse
/// `safe_repo_path` (with `"."` as the relative component) so the same
/// canonicalisation / traversal guard that protects file ops also protects the
/// repo root we operate on here.
fn canonical_cwd(cwd: &str) -> Result<PathBuf, String> {
    safe_repo_path(cwd, ".")
}

/// Validate that `scratch_path` is a real, on-disk scratch worktree belonging to
/// THIS repo, defending against path traversal / arbitrary-path removal.
///
/// Rather than inlining a bespoke `..` check, we cross-check the caller-supplied
/// path against the authoritative worktree registration list reported by git for
/// `cwd`. A path is only accepted if (a) it canonicalises, (b) git lists it as a
/// worktree of this repo, and (c) its basename matches the `gitwand-scratch-*`
/// naming convention. This makes it impossible to remove a worktree that does
/// not belong to the repo or that GitWand did not create.
fn validate_scratch_path(cwd: &Path, scratch_path: &str) -> Result<PathBuf, String> {
    if scratch_path.trim().is_empty() {
        return Err("scratch_path must not be empty".to_string());
    }
    let candidate = Path::new(scratch_path)
        .canonicalize()
        .map_err(|e| format!("scratch_path does not resolve: {}", e))?;

    let name = candidate
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("scratch_path has no basename")?;

    // Must be registered as a worktree of this repo (porcelain output lists the
    // absolute path on each `worktree ` line).
    let list = git_in(cwd, &["worktree", "list", "--porcelain"])?;
    let registered = list
        .lines()
        .filter_map(|l| l.strip_prefix("worktree "))
        .any(|p| {
            Path::new(p)
                .canonicalize()
                .map(|c| c == candidate)
                .unwrap_or(false)
        });
    if !registered {
        return Err(format!(
            "scratch_path is not a registered worktree of this repo: {}",
            candidate.display()
        ));
    }

    crate::worktree::guard::check_still_linked(cwd, &candidate)?;

    // Either the gitwand-scratch-* convention, or an AI task the worktree
    // service created (v3.13: `<repo>.worktrees/<name>` on `task/<name>`).
    if !name.starts_with("gitwand-scratch-") && recorded_task(cwd, &candidate).is_none() {
        return Err(format!(
            "refusing to operate on a non-scratch worktree: {}",
            name
        ));
    }

    Ok(candidate)
}

/// The worktree service's record for `path`, when it is an AI task.
fn recorded_task(cwd: &Path, path: &Path) -> Option<WorktreeRecord> {
    let common = record::common_dir(cwd).ok()?;
    record::find(&common, path).filter(|r| r.kind == Kind::Task)
}

/// Turn a user-supplied AI-task name into a git-ref-safe slug. Lowercases,
/// replaces every run of non-alphanumeric characters with a single `-`, and
/// trims leading/trailing dashes. Returns `None` when nothing usable remains
/// (e.g. an empty or all-punctuation name) so the caller can fall back to the
/// timestamp. Capped at 48 chars to keep directory/branch names sane.
fn slugify_task_name(name: &str) -> Option<String> {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_end_matches('-');
    let slug: String = slug.chars().take(48).collect();
    let slug = slug.trim_end_matches('-').to_string();
    if slug.is_empty() {
        None
    } else {
        Some(slug)
    }
}

/// Config key holding the commit a task's branch was created from.
fn base_config_key(branch: &str) -> String {
    format!("branch.{}.gitwandBase", branch)
}

/// Config key holding the branch (or commit, if detached) it was created on.
fn source_config_key(branch: &str) -> String {
    format!("branch.{}.gitwandSource", branch)
}

/// Create a sibling worktree based on `source_branch` (defaults to the current
/// HEAD when `None`). The branch/dir is named `gitwand-scratch-<slug>` from the
/// supplied `name`, falling back to `gitwand-scratch-<timestamp>` when no usable
/// name is given. The `gitwand-scratch-` prefix is always preserved so the
/// validation + cleanup paths keep recognising it. Does NOT touch the active
/// checkout. Returns the created scratch descriptor.
#[tauri::command]
pub(crate) async fn scratch_worktree_create(
    cwd: RepoDir,
    source_branch: Option<String>,
    name: Option<String>,
) -> Result<ScratchWorktree, String> {
    scratch_worktree_create_impl(cwd.as_str().to_string(), source_branch, name)
}

/// Synchronous core of `scratch_worktree_create` (git work is blocking; the
/// async command is a thin shim so tests can call this without a runtime).
pub(crate) fn scratch_worktree_create_impl(
    cwd: String,
    source_branch: Option<String>,
    name: Option<String>,
) -> Result<ScratchWorktree, String> {
    let repo_root = canonical_cwd(&cwd)?;

    // Resolve the base ref: explicit source_branch, or the current HEAD symbolic
    // ref name (falling back to the HEAD sha if detached).
    // An explicit source is "Resolve in scratch": the scratch starts from the
    // branch being merged, which merge-back is meant to bring along.
    let (base_ref, from_head) = match source_branch {
        Some(b) if b.trim().starts_with('-') => {
            return Err(format!("source ref does not resolve: {b}"));
        }
        Some(b) if !b.trim().is_empty() => (b, false),
        _ => match git_in(&repo_root, &["symbolic-ref", "--short", "-q", "HEAD"]) {
            Ok(b) if !b.is_empty() => (b, true),
            _ => (git_in(&repo_root, &["rev-parse", "HEAD"])?, true),
        },
    };

    // SECURITY: `base_ref` may come straight from the frontend (`source_branch`).
    // Before passing it to `git worktree add`, verify it actually resolves to a
    // commit. This rejects a leading-dash value (e.g. "--no-checkout", "--detach")
    // — which git would otherwise treat as a flag — as `fatal: invalid reference`.
    // The trailing `--` separator below is a second, defence-in-depth guard.
    let base_commit = git_in(
        &repo_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{}^{{commit}}", base_ref),
        ],
    )
    .map_err(|_| format!("source ref does not resolve to a commit: {}", base_ref))?;

    // Timestamp generated Rust-side so the frontend never has to.
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("clock error: {}", e))?
        .as_secs();

    // Sibling directory of the repo root (same parent dir as the "New task"
    // worktree flow in commands::ops::git_worktree_add).
    let parent = repo_root
        .parent()
        .ok_or("repo root has no parent directory")?;

    // Prefer a slug from the user-supplied name; otherwise fall back to the
    // timestamp. The `gitwand-scratch-` prefix is mandatory (validation +
    // cleanup match on it). If the slugged directory already exists, append the
    // timestamp to keep the worktree path unique without surprising the user.
    let slug = name.as_deref().and_then(slugify_task_name);
    let (scratch_branch, scratch_dir) = match slug {
        Some(s) => {
            let preferred = format!("gitwand-scratch-{}", s);
            let preferred_dir = parent.join(&preferred);
            if preferred_dir.exists() {
                let unique = format!("gitwand-scratch-{}-{}", s, created_at);
                let unique_dir = parent.join(&unique);
                (unique, unique_dir)
            } else {
                (preferred, preferred_dir)
            }
        }
        None => {
            let b = format!("gitwand-scratch-{}", created_at);
            let d = parent.join(&b);
            (b, d)
        }
    };
    let scratch_path = scratch_dir.to_string_lossy().to_string();
    let registry = crate::repo_registry::global();
    let target = registry.new_folder(&scratch_path, true)?;
    registry.check_new_worktree(std::path::Path::new(&cwd), &target)?;

    // Reuse the exact git-worktree add invocation pattern from
    // commands::ops::git_worktree_add: `worktree add -b <new> <path> <base>`.
    // This creates a NEW branch in a NEW directory based on `base_ref` without
    // touching the active checkout.
    let output = git_cmd()
        .arg("worktree")
        .arg("add")
        .arg("-b")
        .arg(&scratch_branch)
        .arg(&scratch_path)
        // `--` separates the commit-ish from the option list so a leading-dash
        // `base_ref` can never be parsed as a flag (argument-injection guard).
        .arg("--")
        .arg(&base_ref)
        .current_dir(&repo_root)
        .output()
        .map_err(|e| format!("Failed to add scratch worktree: {}", e))?;

    if !output.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    // An AI task starts from HEAD: record that commit and its branch for
    // merge-back's base guard. In the branch's config section, so `branch -D`
    // drops them too. Otherwise drop a stale record a same-named branch may
    // have left.
    let keys = [
        base_config_key(&scratch_branch),
        source_config_key(&scratch_branch),
    ];
    if from_head {
        for (key, value) in keys.iter().zip([&base_commit, &base_ref]) {
            if let Err(e) = git_in(&repo_root, &["config", key, value]) {
                let _ = scratch_worktree_discard_impl(cwd, scratch_path);
                return Err(e);
            }
        }
    } else {
        for key in &keys {
            let _ = git_in(&repo_root, &["config", "--unset", key]);
        }
    }

    Ok(ScratchWorktree {
        path: scratch_path,
        branch: scratch_branch,
        source_branch: base_ref,
        created_at,
    })
}

/// Bring the task's changes from the scratch worktree back into the main
/// checkout, then remove + prune the scratch.
///
/// Mechanism: the scratch worktree shares the repo's object database. Once the
/// guards below pass, we commit the outstanding work in the scratch — which
/// also concludes a merge the user resolved there ("Resolve in scratch") — then
/// squash-merge that commit into the main checkout. The result lands as
/// staged, uncommitted changes for the user to review.
///
/// Until v3.12.x this overlaid the whole scratch tree (`checkout <branch> -- .`
/// after `git rm`-ing everything absent from it). Once `main` had moved, that
/// reverted what `main` changed, deleted what it added and overwrote
/// uncommitted edits. Now the main checkout is only written when all of this
/// holds; every guard but the last runs before anything is written, the
/// scratch included:
///
/// - no unmerged entry, and no rebase, `git am`, merge, cherry-pick, revert or
///   bisect in progress, in the main checkout;
/// - no unresolved conflict in the scratch: as everywhere in git, a conflict
///   is resolved once staged;
/// - the main checkout's `HEAD` is in the scratch branch's history (or in the
///   scratch's pending `MERGE_HEAD`), so the squash is a fast-forward carrying
///   exactly the task's work;
/// - for a task created from `HEAD` (an AI task), that commit is in `HEAD`'s
///   history: had the main checkout moved to an ancestor branch since, the
///   squash would also bring the commits between the two. Recorded at
///   creation; tasks created before v3.12.x have no record and skip this;
/// - git accepts the squash (`--ff-only`). `git merge` checks the whole change
///   set before writing, so it refuses rather than overwrite an uncommitted
///   edit, an untracked or ignored file (`--no-overwrite-ignore`; Time Machine
///   cannot restore those), files in a file/directory swap or a case-only
///   rename. A refusal there leaves the scratch commit, which loses nothing.
///
/// A Time Machine snapshot (`merge-back`) is taken right before the squash,
/// unless `snapshots_enabled` is `Some(false)`, there is nothing to bring, or a
/// dry run shows git would refuse it.
///
/// Once the squash is done, the merge-back has succeeded: failing to remove
/// the scratch afterwards is reported as `cleanup_warning`, not as an error.
#[tauri::command]
pub(crate) async fn scratch_worktree_merge_back(
    cwd: RepoDir,
    scratch_path: String,
    snapshots_enabled: Option<bool>,
    cleanup: Option<bool>,
) -> Result<ScratchMergeBackOutcome, String> {
    let _repo = repo_lock::write(cwd.as_str());
    scratch_worktree_merge_back_inner(
        cwd.as_str().to_string(),
        scratch_path,
        snapshots_enabled,
        cleanup.unwrap_or(true),
    )
}

/// The worktree service's guards (spec §7.1), for the scratch paths:
/// nothing merges back into or discards an untouchable worktree. A
/// worktree whose teardown must run first is refused when this path
/// would remove it: the removal flow runs teardown, these do not. So is one
/// whose config is not used: the removal dialog says it, these do not.
fn guard_scratch(repo_root: &Path, scratch: &Path, removes: bool) -> Result<(), String> {
    let report = crate::worktree::guard::guard(repo_root, scratch)?;
    crate::worktree::guard::refuse_untouchable(&report, scratch)?;
    if removes && report.teardown_required {
        return Err(
            "teardown: this worktree has a teardown hook; remove it from the removal dialog so teardown runs."
                .to_string(),
        );
    }
    if let (true, Some(refused)) = (removes, &report.refused_config) {
        return Err(format!(
            "teardown: {} is not used, so no teardown runs; remove this worktree from the removal dialog.",
            refused.file
        ));
    }
    Ok(())
}

/// `git status --porcelain` XY codes of an unmerged (conflicted) path.
const CONFLICT_CODES: &[&str] = &["UU", "AA", "DD", "AU", "UA", "DU", "UD"];

pub(crate) fn has_unmerged_entries(dir: &Path) -> Result<bool, String> {
    Ok(git_in(dir, &["status", "--porcelain"])?
        .lines()
        .any(|l| l.len() >= 2 && CONFLICT_CODES.contains(&&l[..2])))
}

/// Paths with an unmerged index entry in `dir`, i.e. conflicts not yet
/// resolved by staging them. Covers conflicts that leave no marker in any
/// file (binary, modify/delete).
fn unresolved_conflicts(dir: &Path) -> Result<Vec<String>, String> {
    let output = git_cmd()
        .args(["diff", "--name-only", "--diff-filter=U", "-z"])
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git diff failed to spawn: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect())
}

/// The git operation in progress in `dir`, if any, from the state files git
/// keeps for it. `--git-path` resolves them for linked worktrees too.
pub(crate) fn operation_in_progress(dir: &Path) -> Result<Option<&'static str>, String> {
    const STATES: &[(&str, &str)] = &[
        ("rebase-merge", "a rebase"),
        ("rebase-apply", "a rebase or `git am`"),
        ("MERGE_HEAD", "a merge"),
        ("CHERRY_PICK_HEAD", "a cherry-pick"),
        ("REVERT_HEAD", "a revert"),
        ("BISECT_LOG", "a bisect (`git bisect reset` ends it)"),
    ];
    for (name, op) in STATES {
        let path = git_in(dir, &["rev-parse", "--git-path", name])?;
        if dir.join(path).exists() {
            return Ok(Some(op));
        }
    }
    Ok(None)
}

#[cfg(test)]
pub(crate) fn scratch_worktree_merge_back_impl(
    cwd: String,
    scratch_path: String,
    snapshots_enabled: Option<bool>,
) -> Result<ScratchMergeBackOutcome, String> {
    scratch_worktree_merge_back_inner(cwd, scratch_path, snapshots_enabled, true)
}

/// Merge-back; `cleanup` removes the worktree afterwards. The AI-task
/// flow passes `false` and runs the removal flow next, so teardown runs.
pub(crate) fn scratch_worktree_merge_back_inner(
    cwd: String,
    scratch_path: String,
    snapshots_enabled: Option<bool>,
    cleanup: bool,
) -> Result<ScratchMergeBackOutcome, String> {
    let repo_root = canonical_cwd(&cwd)?;
    let scratch = validate_scratch_path(&repo_root, &scratch_path)?;
    guard_scratch(&repo_root, &scratch, cleanup)?;

    // GUARD: the main checkout is not mid-operation, conflicted or not (a
    // rebase paused at `edit` has no unmerged entry): the task would be folded
    // into whatever that operation commits next.
    if has_unmerged_entries(&repo_root)? {
        return Err(
            "the main checkout has unresolved conflicting changes; resolve or abort them before merging back the scratch worktree"
                .to_string(),
        );
    }
    if let Some(op) = operation_in_progress(&repo_root)? {
        return Err(format!(
            "the main checkout is in the middle of {}; finish or abort it before merging back the scratch worktree",
            op
        ));
    }

    // Full ref: `--short` answers `heads/<branch>` when a tag has the same name.
    let scratch_ref = git_in(&scratch, &["symbolic-ref", "-q", "HEAD"]).map_err(|_| {
        "the scratch worktree is not on a branch; nothing was changed. Check out its branch in it, then merge back".to_string()
    })?;
    let scratch_branch = scratch_ref
        .strip_prefix("refs/heads/")
        .unwrap_or(&scratch_ref)
        .to_string();

    // GUARD: no unresolved conflict in the scratch.
    let unresolved = unresolved_conflicts(&scratch)?;
    if !unresolved.is_empty() {
        return Err(format!(
            "{} has unresolved conflicts; nothing was changed. Resolve and stage them in the scratch first: {}",
            scratch_branch,
            unresolved.join(", ")
        ));
    }

    // GUARD: the main checkout's HEAD must be in the task's history. Otherwise
    // `main` moved since the task was created (or the scratch started from
    // another branch and the current one was never merged into it), and
    // bringing the scratch tree over would undo `main`'s side. A merge pending
    // in the scratch counts: the commit concluding it has MERGE_HEAD as parent.
    let head = git_in(&repo_root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let in_task_history =
        |rev: &str| git_in(&repo_root, &["merge-base", "--is-ancestor", "HEAD", rev]).is_ok();
    let scratch_merge_head = git_in(&scratch, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok();
    if !in_task_history(&scratch_ref) && !scratch_merge_head.as_deref().is_some_and(in_task_history)
    {
        return Err(format!(
            "{h} is not in the history of {b}: {h} moved since {b} was created, or {b} started from another branch. Nothing was changed. Merge {h} into {b} first, then merge back",
            h = head,
            b = scratch_branch
        ));
    }

    // GUARD: the main checkout contains the commit the task started from,
    // or is still on the branch it started from. Otherwise it moved to
    // another branch (an ancestor, say, even with that branch since merged
    // into the task), and the squash would also bring the task's source
    // branch commits. Staying on the source branch is fine even if the base
    // was rewritten since (rebase, amend): the user merges it into the task.
    let base = git_in(
        &repo_root,
        &["config", "--get", &base_config_key(&scratch_branch)],
    );
    let source = git_in(
        &repo_root,
        &["config", "--get", &source_config_key(&scratch_branch)],
    );
    if let (Ok(base), Ok(source)) = (base, source) {
        let contains_base =
            git_in(&repo_root, &["merge-base", "--is-ancestor", &base, "HEAD"]).is_ok();
        if !contains_base && head != source {
            // v3.13 tasks start from a remote-tracking ref (`origin/main`):
            // checking it out would detach HEAD, so say to update the branch.
            let remote_base = git_in(
                &repo_root,
                &[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    &format!("refs/remotes/{source}"),
                ],
            )
            .is_ok();
            if remote_base {
                return Err(format!(
                    "{b} was created from {s} ({base:.7}), which {h} does not contain yet: merging back would also bring {s}'s commits. Nothing was changed. Update {h} to {s} (pull, or fast-forward), then merge back",
                    b = scratch_branch,
                    s = source,
                    base = base,
                    h = head
                ));
            }
            return Err(format!(
                "{b} was created from {s} ({base:.7}), which {h} does not contain: merging back would also bring {s}'s commits. Nothing was changed. Check out {s}, then merge back",
                b = scratch_branch,
                s = source,
                base = base,
                h = head
            ));
        }
    }

    // Commit any outstanding work in the scratch so its tree is a durable
    // object in the shared DB. A pending merge is concluded even when the
    // index shows no change (the user kept only the scratch side): left open,
    // the scratch branch lacks HEAD and the squash could not fast-forward.
    // That commit records the user's resolution, so the squash does undo
    // HEAD's side where they chose to. It is GitWand's own bookkeeping: no
    // hooks at all (`--no-verify` alone still runs prepare-commit-msg and
    // post-commit; a reformatting or tty-wanting hook would change or block
    // what is brought back), no signing (it could prompt or fail).
    git_in(&scratch, &["add", "-A"])?;
    let scratch_status = git_in(&scratch, &["status", "--porcelain"])?;
    if !scratch_status.trim().is_empty() || scratch_merge_head.is_some() {
        git_in(
            &scratch,
            &[
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
                "commit",
                "--no-verify",
                "-q",
                "-m",
                "gitwand: scratch resolution",
            ],
        )?;
    }

    // Pin the task to a commit: what is diffed and squashed is exactly this,
    // whatever the branch does next or a same-named tag says.
    let task = git_in(
        &repo_root,
        &[
            "rev-parse",
            "--verify",
            &format!("{}^{{commit}}", scratch_ref),
        ],
    )?;

    if git_in(&repo_root, &["diff", "--quiet", "HEAD", &task]).is_err() {
        // Dry run first, so a refusal leaves no snapshot behind: the same
        // two-tree checkout the fast-forward does, which refuses on the same
        // uncommitted edits and untracked or ignored files (ignored ones are
        // protected without `--exclude-per-directory`). Refresh the stat
        // info first, as `git merge` does, so a touched file isn't "dirty".
        let _ = git_in(&repo_root, &["update-index", "-q", "--refresh"]);
        let dry_run = git_cmd()
            .args(["read-tree", "-n", "-m", "-u", "HEAD", &task])
            .current_dir(&repo_root)
            .output()
            .map_err(|e| format!("git read-tree failed to spawn: {}", e))?;
        if !dry_run.status.success() {
            return Err(format!(
                "git refused to merge back {}: {}",
                scratch_branch,
                String::from_utf8_lossy(&dry_run.stderr).trim()
            ));
        }

        crate::commands::ops::snapshot_before(
            &repo_root.to_string_lossy(),
            snapshots_enabled,
            "merge-back",
            &format!("Merge back {}", scratch_branch),
        );

        // Explicit flags so the user's merge config can't change the meaning:
        // `--ff-only` (merge.ff=false would reject --squash, and git refuses
        // rather than run a 3-way merge), `--no-autostash` (merge.autoStash
        // would move their edits aside and replay them), `--no-verify-signatures`
        // (the scratch commit is never signed).
        let output = git_cmd()
            .args([
                "merge",
                "--squash",
                "--ff-only",
                "--no-autostash",
                "--no-verify-signatures",
                "--no-overwrite-ignore",
                "--quiet",
                &task,
            ])
            .current_dir(&repo_root)
            .output()
            .map_err(|e| format!("git merge failed to spawn: {}", e))?;
        if !output.status.success() {
            return Err(format!(
                "git refused to merge back {}: {}",
                scratch_branch,
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
    }

    if !cleanup {
        return Ok(ScratchMergeBackOutcome {
            cleanup_warning: None,
        });
    }
    // The task is merged by now, so a cleanup failure is only a warning.
    let cleanup_warning = remove_scratch(&repo_root, &scratch, Some(&scratch_branch), true).err();
    Ok(ScratchMergeBackOutcome { cleanup_warning })
}

/// Remove the scratch worktree and its registration, then delete the
/// scratch branch: only one GitWand created, the user may have switched the
/// scratch to theirs. Returns git's message when the removal fails (locked
/// worktree, Windows file lock).
///
/// `release_on_failure` (merge-back, whose work is already merged): when the
/// removal fails, what is left is detached first, so the branch still goes —
/// no `gitwand-scratch-*` branch survives to collide with a later task, and
/// the leftover is a plain worktree no merge-back can target. Detaching keeps
/// the files. Discard keeps both instead, for a retry once unlocked.
fn remove_scratch(
    repo_root: &Path,
    scratch: &Path,
    scratch_branch: Option<&str>,
    release_on_failure: bool,
) -> Result<(), String> {
    let recorded = recorded_task(repo_root, scratch);
    let output = git_cmd()
        .args(["worktree", "remove", "--force"])
        .arg(scratch)
        .current_dir(repo_root)
        .output()
        .map_err(|e| format!("git worktree remove failed to spawn: {}", e))?;
    let removed = if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    };
    if removed.is_err() {
        if !release_on_failure {
            return removed;
        }
        // Only while the scratch is still a worktree: once removal deleted
        // its `.git`, git would walk up and detach an enclosing repository.
        // `forget` then unregisters it, which frees the branch all the same.
        // No hooks: bookkeeping, like the scratch commit.
        if scratch.join(".git").is_file() {
            let _ = git_in(
                scratch,
                &[
                    "-c",
                    "core.hooksPath=/dev/null",
                    "checkout",
                    "-q",
                    "--detach",
                ],
            );
        }
        let _ = forget(repo_root, scratch);
    }
    let ours = |b: &&str| {
        b.starts_with("gitwand-scratch-") || recorded.as_ref().is_some_and(|r| r.branch == *b)
    };
    if let Some(branch) = scratch_branch.filter(ours) {
        let _ = git_in(repo_root, &["branch", "-D", branch]);
    }
    if recorded.is_some() {
        if let Ok(common) = record::common_dir(repo_root) {
            let _ = record::remove(&common, scratch);
            // Keep the task as archived (its worktree is gone). Not worth
            // failing a removal that happened: the registry catches up on
            // the next sync.
            if removed.is_ok() {
                if let Err(e) = crate::worktree::tasks::archive(&common, scratch, true, None) {
                    eprintln!("task registry not updated: {e}");
                }
            }
        }
    }
    removed
}

/// Abandon the scratch worktree: `git worktree remove --force`. Leaves no
/// dangling worktree registration.
#[tauri::command]
pub(crate) async fn scratch_worktree_discard(
    cwd: RepoDir,
    scratch_path: String,
) -> Result<(), String> {
    scratch_worktree_discard_impl(cwd.as_str().to_string(), scratch_path)
}

pub(crate) fn scratch_worktree_discard_impl(
    cwd: String,
    scratch_path: String,
) -> Result<(), String> {
    let repo_root = canonical_cwd(&cwd)?;
    let scratch = validate_scratch_path(&repo_root, &scratch_path)?;
    guard_scratch(&repo_root, &scratch, true)?;

    // Capture the branch name before removal so we can delete it afterwards.
    // Full ref: `--short` answers `heads/<branch>` when a tag has the same name.
    let scratch_branch = git_in(&scratch, &["symbolic-ref", "-q", "HEAD"])
        .ok()
        .and_then(|r| r.strip_prefix("refs/heads/").map(str::to_string));

    remove_scratch(&repo_root, &scratch, scratch_branch.as_deref(), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::git_binary;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// A throwaway git repo under the system temp dir, removed on drop.
    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            // The parent, not only `repo/`: the scratch worktrees a test
            // creates are its siblings and would be left in the temp dir.
            let parent = self.path.parent().unwrap_or(&self.path);
            let _ = std::fs::remove_dir_all(parent);
        }
    }

    impl TempRepo {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let pid = std::process::id();
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            // Nest under a dedicated parent dir so sibling scratch worktrees are
            // created inside our temp sandbox, not the real system temp root.
            let parent =
                std::env::temp_dir().join(format!("gitwand-scr-test-{}-{}-{}", pid, n, nanos));
            std::fs::create_dir_all(&parent).unwrap();
            let dir = parent.join("repo");
            std::fs::create_dir_all(&dir).unwrap();
            let repo = TempRepo { path: dir };
            repo.git(&["init", "-q", "-b", "main"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.com"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            repo
        }

        fn cwd(&self) -> String {
            self.path.to_string_lossy().to_string()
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

        fn worktree_list(&self) -> String {
            let out = self.git(&["worktree", "list", "--porcelain"]);
            String::from_utf8_lossy(&out.stdout).to_string()
        }
    }

    #[test]
    fn a_scratch_merged_or_discarded_forgets_no_other_worktree() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let away = crate::worktree::test_support::Away::new(&repo.path);
        for merge in [true, false] {
            let s = scratch_worktree_create_impl(repo.cwd(), None, None).unwrap();
            if merge {
                scratch_worktree_merge_back_impl(repo.cwd(), s.path.clone(), Some(false)).unwrap();
            } else {
                scratch_worktree_discard_impl(repo.cwd(), s.path.clone()).unwrap();
            }
            assert!(!repo.worktree_list().contains(&s.branch));
            let left = repo.git(&["branch", "--list", &s.branch]);
            assert!(left.stdout.is_empty());
        }
        away.assert_survives();
    }

    #[test]
    fn a_scratch_half_removed_is_forgotten_alone() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let away = crate::worktree::test_support::Away::new(&repo.path);
        let s = scratch_worktree_create_impl(repo.cwd(), None, None).unwrap();
        // What a file held open on Windows leaves of a removal.
        std::fs::remove_file(Path::new(&s.path).join(".git")).unwrap();
        remove_scratch(&repo.path, Path::new(&s.path), Some(&s.branch), true).unwrap_err();
        assert!(!repo.worktree_list().contains(&s.branch));
        let left = repo.git(&["branch", "--list", &s.branch]);
        assert!(left.stdout.is_empty());
        away.assert_survives();
    }

    #[test]
    fn create_then_merge_back_brings_resolution_and_cleans_up() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.write("stale.txt", "to be deleted\n");
        repo.commit_all("base");

        // Create the scratch worktree off the current HEAD.
        let scratch =
            scratch_worktree_create_impl(repo.cwd(), None, None).expect("create should succeed");

        assert!(scratch.branch.starts_with("gitwand-scratch-"));
        assert_eq!(scratch.source_branch, "main");
        assert!(Path::new(&scratch.path).exists(), "scratch dir must exist");
        // Sibling of the repo, not inside it.
        assert_ne!(scratch.path, repo.cwd());

        // The main checkout is untouched.
        assert_eq!(repo.read("file.txt"), "original\n");

        // Write a "resolution" inside the scratch worktree: edit a file, add a
        // new file, and DELETE a tracked file — the deletion must propagate.
        let scratch_dir = PathBuf::from(&scratch.path);
        std::fs::write(scratch_dir.join("file.txt"), "resolved\n").unwrap();
        std::fs::write(scratch_dir.join("new.txt"), "added\n").unwrap();
        std::fs::remove_file(scratch_dir.join("stale.txt")).unwrap();

        // Merge back.
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), None)
            .expect("merge_back should succeed");

        // The main checkout received the resolution.
        assert_eq!(repo.read("file.txt"), "resolved\n");
        assert_eq!(repo.read("new.txt"), "added\n");
        // The deletion was transferred: the stale file is gone from the main
        // checkout (working tree) — merge-back is a faithful tree transfer.
        assert!(
            !repo.path.join("stale.txt").exists(),
            "file deleted in the scratch must be removed from the main checkout"
        );

        // The scratch directory is gone.
        assert!(
            !Path::new(&scratch.path).exists(),
            "scratch dir must be removed"
        );

        // No dangling worktree registration remains.
        // The scratch worktree must no longer be registered. (We check branch
        // refs rather than substring-matching the porcelain paths, because the
        // test's own temp parent dir is named "gitwand-scratch-test-…".)
        let list = repo.worktree_list();
        assert!(
            !list
                .lines()
                .any(|l| l.starts_with("branch refs/heads/gitwand-scratch-")),
            "no scratch worktree should remain registered, got: {}",
            list
        );
    }

    #[test]
    fn merge_back_refused_when_main_has_conflict() {
        let repo = TempRepo::new();
        repo.write("file.txt", "base\n");
        repo.commit_all("base");

        // Build a real unmerged index in the main checkout via a conflicting merge.
        repo.git(&["checkout", "-q", "-b", "other"]);
        repo.write("file.txt", "other-change\n");
        repo.commit_all("other");
        repo.git(&["checkout", "-q", "main"]);
        repo.write("file.txt", "main-change\n");
        repo.commit_all("main");
        // This merge conflicts and leaves unmerged entries (non-zero exit expected).
        let _ = Command::new(git_binary())
            .args(["merge", "other"])
            .current_dir(&repo.path)
            .output()
            .unwrap();

        let scratch =
            scratch_worktree_create_impl(repo.cwd(), None, None).expect("create should succeed");

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), None)
            .expect_err("merge_back must be refused on a conflicted main checkout");
        assert!(
            err.contains("conflicting"),
            "error should mention the conflicting state, got: {}",
            err
        );

        // Clean up the scratch we created.
        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn create_then_discard_leaves_clean_state() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");

        let scratch =
            scratch_worktree_create_impl(repo.cwd(), None, None).expect("create should succeed");
        assert!(Path::new(&scratch.path).exists());

        scratch_worktree_discard_impl(repo.cwd(), scratch.path.clone())
            .expect("discard should succeed");

        // Directory removed, no dangling registration.
        assert!(!Path::new(&scratch.path).exists());
        // The scratch worktree must no longer be registered. (We check branch
        // refs rather than substring-matching the porcelain paths, because the
        // test's own temp parent dir is named "gitwand-scratch-test-…".)
        let list = repo.worktree_list();
        assert!(
            !list
                .lines()
                .any(|l| l.starts_with("branch refs/heads/gitwand-scratch-")),
            "no scratch worktree should remain registered, got: {}",
            list
        );
        // Main checkout untouched.
        assert_eq!(repo.read("file.txt"), "original\n");
    }

    #[test]
    fn discard_refused_for_a_locked_scratch() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).unwrap();
        repo.git(&["worktree", "lock", &scratch.path]);
        let err = scratch_worktree_discard_impl(repo.cwd(), scratch.path.clone()).unwrap_err();
        assert!(err.starts_with("untouchable:"), "{err}");
        assert!(Path::new(&scratch.path).exists());
    }

    #[test]
    fn merge_back_refused_for_a_keep_file_scratch() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).unwrap();
        std::fs::write(Path::new(&scratch.path).join(".worktree-keep"), "").unwrap();
        std::fs::write(Path::new(&scratch.path).join("file.txt"), "resolved\n").unwrap();
        let err =
            scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), None).unwrap_err();
        assert!(err.starts_with("untouchable:"), "{err}");
        assert_eq!(repo.read("file.txt"), "original\n");
        assert!(Path::new(&scratch.path).join(".worktree-keep").exists());
    }

    #[test]
    fn merge_back_without_cleanup_keeps_the_worktree() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).unwrap();
        std::fs::write(Path::new(&scratch.path).join("file.txt"), "resolved\n").unwrap();
        let out = scratch_worktree_merge_back_inner(repo.cwd(), scratch.path.clone(), None, false)
            .unwrap();
        assert!(out.cleanup_warning.is_none());
        assert_eq!(repo.read("file.txt"), "resolved\n");
        assert!(
            Path::new(&scratch.path).exists(),
            "the removal flow removes it"
        );
    }

    #[test]
    fn discard_refused_for_a_recorded_task_with_teardown() {
        let repo = TempRepo::new();
        repo.write(".gitwandrc", r#"{"worktree":{"teardown":"echo bye"}}"#);
        repo.commit_all("base");
        let created = crate::worktree::create::create_worktree(
            Path::new(&repo.cwd()),
            crate::worktree::create::CreateRequest {
                name: "agent".into(),
                base: None,
                branch: None,
                path: None,
                kind: Kind::Task,
                source: None,
            },
            std::time::Duration::from_secs(20),
        )
        .unwrap();
        let err = scratch_worktree_discard_impl(repo.cwd(), created.path.clone()).unwrap_err();
        assert!(err.starts_with("teardown:"), "{err}");
        assert!(Path::new(&created.path).exists());

        // The config is no longer used: only the removal dialog says so.
        #[cfg(unix)]
        {
            let other = TempRepo::new();
            let out = Path::new(&other.cwd()).join("rc");
            let rc = Path::new(&repo.cwd()).join(".gitwandrc");
            std::fs::rename(&rc, &out).unwrap();
            std::os::unix::fs::symlink(&out, &rc).unwrap();
            let err = scratch_worktree_discard_impl(repo.cwd(), created.path.clone()).unwrap_err();
            assert!(err.contains(".gitwandrc is not used"), "{err}");
            assert!(Path::new(&created.path).exists());
        }
    }

    #[test]
    fn slugify_produces_ref_safe_names_or_none() {
        assert_eq!(
            slugify_task_name("Fix login bug"),
            Some("fix-login-bug".to_string())
        );
        assert_eq!(
            slugify_task_name("  Refactor!! API  "),
            Some("refactor-api".to_string())
        );
        assert_eq!(
            slugify_task_name("feature/foo@bar"),
            Some("feature-foo-bar".to_string())
        );
        // All-punctuation / empty → no usable slug.
        assert_eq!(slugify_task_name("   "), None);
        assert_eq!(slugify_task_name("!!!"), None);
        assert_eq!(slugify_task_name(""), None);
        // Length cap, with no trailing dash left behind.
        let long = "a".repeat(80);
        let slug = slugify_task_name(&long).unwrap();
        assert_eq!(slug.len(), 48);
        assert!(!slug.ends_with('-'));
    }

    #[test]
    fn create_with_name_uses_slug_in_branch_and_dir() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");

        let scratch =
            scratch_worktree_create_impl(repo.cwd(), None, Some("Fix Login Bug".to_string()))
                .expect("create should succeed");

        assert_eq!(scratch.branch, "gitwand-scratch-fix-login-bug");
        let base = Path::new(&scratch.path)
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(base, "gitwand-scratch-fix-login-bug");

        // Still recognised + removable by the validated cleanup path.
        scratch_worktree_discard_impl(repo.cwd(), scratch.path.clone())
            .expect("discard should succeed");
    }

    #[test]
    fn create_with_colliding_name_appends_timestamp() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");

        let first = scratch_worktree_create_impl(repo.cwd(), None, Some("dupe".to_string()))
            .expect("first create");
        assert_eq!(first.branch, "gitwand-scratch-dupe");

        let second = scratch_worktree_create_impl(repo.cwd(), None, Some("dupe".to_string()))
            .expect("second create");
        assert_ne!(second.branch, first.branch);
        assert!(second.branch.starts_with("gitwand-scratch-dupe-"));

        let _ = scratch_worktree_discard_impl(repo.cwd(), first.path);
        let _ = scratch_worktree_discard_impl(repo.cwd(), second.path);
    }

    #[test]
    fn discard_rejects_non_scratch_and_traversal_paths() {
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");

        // A path that is not a registered worktree must be rejected.
        let bogus = repo.path.parent().unwrap().to_string_lossy().to_string();
        assert!(scratch_worktree_discard_impl(repo.cwd(), bogus).is_err());

        // The repo root itself is not a gitwand-scratch worktree.
        assert!(scratch_worktree_discard_impl(repo.cwd(), repo.cwd()).is_err());
    }

    /// Write `content` to `rel` inside the scratch worktree.
    fn write_in(scratch: &ScratchWorktree, rel: &str, content: &str) {
        std::fs::write(Path::new(&scratch.path).join(rel), content).unwrap();
    }

    #[test]
    fn merge_back_refused_when_main_moved_since_the_task_was_created() {
        // The 2026-10-08 audit reproduction: fork, advance main, commit in the
        // scratch, merge back. The old overlay reverted `shared.txt` and deleted
        // `main-only.txt`.
        let repo = TempRepo::new();
        repo.write("shared.txt", "v1\n");
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");

        repo.write("shared.txt", "v2 from main\n");
        repo.write("main-only.txt", "added on main\n");
        repo.commit_all("main moves on");

        write_in(&scratch, "task.txt", "agent edit\n");
        let scratch_dir = PathBuf::from(&scratch.path);
        Command::new(git_binary())
            .args(["commit", "-qam", "agent"])
            .current_dir(&scratch_dir)
            .output()
            .unwrap();

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must refuse once main has moved");
        assert!(
            err.contains(&scratch.branch),
            "error should name the task branch: {}",
            err
        );

        // Nothing was touched: main keeps its commit, the task keeps its work.
        assert_eq!(repo.read("shared.txt"), "v2 from main\n");
        assert_eq!(repo.read("main-only.txt"), "added on main\n");
        assert_eq!(repo.read("task.txt"), "v1\n");
        assert!(
            scratch_dir.join("task.txt").exists(),
            "scratch must be kept"
        );

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_keeps_unrelated_uncommitted_edits() {
        let repo = TempRepo::new();
        repo.write("mine.txt", "v1\n");
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("mine.txt", "my unsaved edit\n");
        repo.write("notes.txt", "untracked, unrelated\n");
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back should succeed");

        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert_eq!(repo.read("mine.txt"), "my unsaved edit\n");
        assert_eq!(repo.read("notes.txt"), "untracked, unrelated\n");
    }

    #[test]
    fn merge_back_refused_when_an_uncommitted_edit_overlaps() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("task.txt", "my unsaved edit\n");
        write_in(&scratch, "task.txt", "agent edit\n");

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not overwrite an uncommitted edit");
        assert!(
            err.contains("task.txt"),
            "error should list the path: {}",
            err
        );
        assert_eq!(repo.read("task.txt"), "my unsaved edit\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_refused_when_an_untracked_file_would_be_overwritten() {
        let repo = TempRepo::new();
        repo.write("base.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("new.txt", "mine, untracked\n");
        write_in(&scratch, "new.txt", "agent's\n");

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not overwrite an untracked file");
        assert!(
            err.contains("new.txt"),
            "error should list the path: {}",
            err
        );
        assert_eq!(repo.read("new.txt"), "mine, untracked\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_takes_a_snapshot_first_unless_disabled() {
        use crate::git::snapshot::list_snapshots_inner;

        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "agent edit\n");
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, None).expect("merge-back");

        let snaps = list_snapshots_inner(&repo.cwd()).unwrap();
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].kind, "merge-back");

        repo.commit_all("take the task");
        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "second edit\n");
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("merge-back");
        assert_eq!(list_snapshots_inner(&repo.cwd()).unwrap().len(), 1);
    }

    #[test]
    fn merge_back_refused_when_an_ignored_file_would_be_overwritten() {
        // Time Machine skips ignored files, so a clobbered one is gone for good.
        let repo = TempRepo::new();
        repo.write(".gitignore", "secret.env\n");
        repo.commit_all("base");
        repo.write("secret.env", "real secret\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, ".gitignore", "");
        write_in(&scratch, "secret.env", "TEMPLATE\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not overwrite an ignored file");
        assert_eq!(repo.read("secret.env"), "real secret\n");
        assert_eq!(repo.read(".gitignore"), "secret.env\n", "all or nothing");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_refused_when_a_directory_with_untracked_files_would_become_a_file() {
        let repo = TempRepo::new();
        repo.write("foo/a.txt", "tracked\n");
        repo.commit_all("base");
        repo.write("foo/notes.txt", "mine, untracked\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        let scratch_dir = PathBuf::from(&scratch.path);
        std::fs::remove_dir_all(scratch_dir.join("foo")).unwrap();
        write_in(&scratch, "foo", "now a file\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not delete untracked files under a replaced directory");
        assert_eq!(repo.read("foo/notes.txt"), "mine, untracked\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_refused_when_an_untracked_file_would_become_a_directory() {
        let repo = TempRepo::new();
        repo.write("base.txt", "v1\n");
        repo.commit_all("base");
        repo.write("cfg", "mine, untracked\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        std::fs::create_dir_all(Path::new(&scratch.path).join("cfg")).unwrap();
        write_in(&scratch, "cfg/x.toml", "agent's\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not replace an untracked file with a directory");
        assert_eq!(repo.read("cfg"), "mine, untracked\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_never_overwrites_an_untracked_file_differing_only_in_case() {
        // On a case-insensitive filesystem (macOS, Windows) `notes.md` and
        // `NOTES.md` are the same file: merge-back must refuse. On a
        // case-sensitive one both coexist. Either way, ours is intact.
        let repo = TempRepo::new();
        repo.write("base.txt", "v1\n");
        repo.commit_all("base");
        repo.write("NOTES.md", "mine, untracked\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "notes.md", "agent's\n");

        let res = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false));
        assert_eq!(repo.read("NOTES.md"), "mine, untracked\n");
        if res.is_err() {
            let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
        }
    }

    #[test]
    fn merge_back_concludes_a_merge_resolved_but_not_committed_in_the_scratch() {
        // "Resolve in scratch": the scratch starts from the previewed branch,
        // the user merges the current branch into it and resolves, then merges
        // back without committing.
        let repo = TempRepo::new();
        repo.write("shared.txt", "base\n");
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "feature\n");
        repo.write("feature.txt", "feature only\n");
        repo.commit_all("feature");
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "main\n");
        repo.write("main.txt", "main only\n");
        repo.commit_all("main");

        let scratch = scratch_worktree_create_impl(repo.cwd(), Some("feature".to_string()), None)
            .expect("create");
        let scratch_dir = PathBuf::from(&scratch.path);
        // Conflicts, as expected: non-zero exit.
        let _ = Command::new(git_binary())
            .args(["merge", "main"])
            .current_dir(&scratch_dir)
            .output()
            .unwrap();
        write_in(&scratch, "shared.txt", "resolved\n");
        // Staging is what marks a conflict resolved, as everywhere in git.
        git_in(&scratch_dir, &["add", "shared.txt"]).unwrap();

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back should conclude the pending merge and apply it");
        assert_eq!(repo.read("shared.txt"), "resolved\n");
        assert_eq!(repo.read("feature.txt"), "feature only\n");
        assert_eq!(repo.read("main.txt"), "main only\n");
    }

    #[test]
    fn merge_back_keeps_an_unrelated_staged_edit() {
        let repo = TempRepo::new();
        repo.write("mine.txt", "v1\n");
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("mine.txt", "staged edit\n");
        repo.git(&["add", "mine.txt"]);
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back should succeed");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert_eq!(repo.read("mine.txt"), "staged edit\n");
        let staged = repo.git(&["diff", "--cached", "--name-only"]);
        assert!(String::from_utf8_lossy(&staged.stdout).contains("mine.txt"));
    }

    #[test]
    fn merge_back_with_nothing_to_bring_takes_no_snapshot() {
        use crate::git::snapshot::list_snapshots_inner;

        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), None)
            .expect("merge-back");
        assert!(list_snapshots_inner(&repo.cwd()).unwrap().is_empty());
        assert!(
            !Path::new(&scratch.path).exists(),
            "scratch still cleaned up"
        );
    }

    #[test]
    fn merge_back_refused_while_the_scratch_has_unresolved_conflicts() {
        let repo = TempRepo::new();
        repo.write("shared.txt", "base\n");
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("shared.txt", "feature\n");
        repo.commit_all("feature");
        repo.git(&["checkout", "-q", "main"]);
        repo.write("shared.txt", "main\n");
        repo.commit_all("main");

        let scratch = scratch_worktree_create_impl(repo.cwd(), Some("feature".to_string()), None)
            .expect("create");
        let _ = Command::new(git_binary())
            .args(["merge", "main"])
            .current_dir(&scratch.path)
            .output()
            .unwrap();

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("an unresolved conflict must not reach the main checkout");
        assert!(err.contains("unresolved conflicts"), "got: {}", err);
        assert!(err.contains("shared.txt"), "should list the path: {}", err);
        assert_eq!(repo.read("shared.txt"), "main\n");
        // The refusal must not end the user's merge in the scratch.
        assert_eq!(
            scratch_state(&scratch),
            ("UU shared.txt".to_string(), true),
            "the scratch's merge must still be in progress"
        );

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_ignores_the_users_merge_config() {
        let repo = TempRepo::new();
        repo.write("mine.txt", "v1\n");
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");
        repo.git(&["config", "merge.ff", "false"]);
        repo.git(&["config", "merge.autoStash", "true"]);

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("mine.txt", "my unsaved edit\n");
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back should succeed whatever merge.ff says");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert_eq!(repo.read("mine.txt"), "my unsaved edit\n");
        let stashes = repo.git(&["stash", "list"]);
        assert!(stashes.stdout.is_empty(), "nothing left in the stash");
    }

    /// `git status --porcelain` of the scratch, and whether a merge is pending.
    fn scratch_state(scratch: &ScratchWorktree) -> (String, bool) {
        let dir = Path::new(&scratch.path);
        let status = git_in(dir, &["status", "--porcelain"]).unwrap();
        let merging = git_in(dir, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok();
        (status, merging)
    }

    #[test]
    fn merge_back_refusal_leaves_the_scratch_untouched() {
        // A refused merge-back must not commit the agent's work in progress.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("main.txt", "main moves on\n");
        repo.commit_all("main moves on");
        write_in(&scratch, "task.txt", "work in progress\n");

        let dir = Path::new(&scratch.path);
        let head_before = git_in(dir, &["rev-parse", "HEAD"]).unwrap();
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("main moved");
        assert_eq!(git_in(dir, &["rev-parse", "HEAD"]).unwrap(), head_before);
        assert_eq!(scratch_state(&scratch), ("M task.txt".to_string(), false));

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    /// Two branches that conflict on `f.txt`: `feature` and `main` (checked out).
    fn conflicting_branches(repo: &TempRepo, base: &[u8], feature: &[u8], main: &[u8]) {
        std::fs::write(repo.path.join("f.txt"), base).unwrap();
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        std::fs::write(repo.path.join("f.txt"), feature).unwrap();
        repo.commit_all("feature");
        repo.git(&["checkout", "-q", "main"]);
        std::fs::write(repo.path.join("f.txt"), main).unwrap();
        repo.commit_all("main");
    }

    fn git_at(dir: &str, args: &[&str]) -> std::process::Output {
        Command::new(git_binary())
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap()
    }

    #[test]
    fn merge_back_concludes_a_pending_merge_with_no_visible_change() {
        // "Resolve in scratch" keeping only the scratch side: the index equals
        // HEAD, but MERGE_HEAD is there. Unconcluded, the squash became a real
        // 3-way merge that left conflict markers in the main checkout.
        let repo = TempRepo::new();
        conflicting_branches(&repo, b"base\n", b"feature side\n", b"main side\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), Some("feature".to_string()), None)
            .expect("create");
        let _ = git_at(&scratch.path, &["merge", "--no-commit", "main"]);
        git_at(&scratch.path, &["checkout", "--ours", "--", "f.txt"]);
        git_at(&scratch.path, &["add", "f.txt"]);
        assert_eq!(scratch_state(&scratch), (String::new(), true));

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back should conclude the merge and apply it");
        assert_eq!(repo.read("f.txt"), "feature side\n");
        let status = repo.git(&["status", "--porcelain"]);
        assert!(
            !String::from_utf8_lossy(&status.stdout).contains("UU"),
            "no conflict left in the main checkout"
        );
    }

    #[test]
    fn merge_back_refused_while_main_is_mid_rebase() {
        let repo = TempRepo::new();
        repo.write("a.txt", "v1\n");
        repo.commit_all("c1");
        repo.write("a.txt", "v2\n");
        repo.commit_all("c2");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "agent\n");

        // A rebase stopped by a failing exec: in progress, no unmerged entry.
        let _ = git_at(&repo.cwd(), &["rebase", "-x", "exit 1", "HEAD~1"]);
        assert!(
            repo.path.join(".git/rebase-merge").exists(),
            "rebase paused"
        );

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must not land inside a paused rebase");
        assert!(err.contains("rebase"), "should name the operation: {}", err);
        assert!(!repo.path.join("task.txt").exists());

        let _ = git_at(&repo.cwd(), &["rebase", "--abort"]);
        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_skips_commit_hooks_and_signing_in_the_scratch() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");
        // Hooks live in the common git dir: they also run in the scratch.
        // `--no-verify` alone skips only pre-commit and commit-msg; a
        // prepare-commit-msg hook (husky + commitizen wants a tty) still ran.
        // Each hook leaves a trace before failing: git ignores post-commit's
        // exit code, so only the trace shows whether it ran.
        let trace = repo.path.parent().unwrap().join("hooks-ran");
        let trace_sh = trace.to_string_lossy().replace('\\', "/");
        for name in [
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
        ] {
            let hook = repo.path.join(".git/hooks").join(name);
            let script = format!("#!/bin/sh\necho {} >> \"{}\"\nexit 1\n", name, trace_sh);
            std::fs::write(&hook, script).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        repo.git(&["config", "commit.gpgsign", "true"]);
        repo.git(&["config", "gpg.program", "gitwand-no-such-gpg"]);

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("the internal scratch commit must not run hooks or sign");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert!(
            !trace.exists(),
            "no hook may run: {}",
            std::fs::read_to_string(&trace).unwrap_or_default()
        );
    }

    #[test]
    fn merge_back_keeps_a_branch_that_is_not_a_scratch_branch() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        git_at(&scratch.path, &["checkout", "-q", "-b", "my-work"]);
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("merge-back");
        assert!(
            git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", "my-work"])
                .status
                .success(),
            "the user's own branch must survive the cleanup"
        );
    }

    #[test]
    fn merge_back_refused_on_an_unresolved_conflict_without_markers() {
        // A modify/delete conflict leaves no marker in any file: only the
        // index says it is unresolved. Concluding it would silently pick a side.
        let repo = TempRepo::new();
        repo.write("m.txt", "base\n");
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.git(&["rm", "-q", "m.txt"]);
        repo.git(&["commit", "-q", "-m", "feature deletes"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.write("m.txt", "main edit\n");
        repo.commit_all("main edits");

        let scratch = scratch_worktree_create_impl(repo.cwd(), Some("feature".to_string()), None)
            .expect("create");
        let _ = git_at(&scratch.path, &["merge", "main"]);

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("a modify/delete conflict must be resolved first");
        assert!(err.contains("m.txt"), "should list the path: {}", err);
        assert_eq!(repo.read("m.txt"), "main edit\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_accepts_a_resolved_file_that_contains_marker_lines() {
        // Docs and test fixtures about git legitimately hold `<<<<<<<` lines.
        let repo = TempRepo::new();
        conflicting_branches(&repo, b"base\n", b"feature\n", b"main\n");

        let scratch = scratch_worktree_create_impl(repo.cwd(), Some("feature".to_string()), None)
            .expect("create");
        let _ = git_at(&scratch.path, &["merge", "main"]);
        let fixture = "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n";
        write_in(&scratch, "f.txt", fixture);
        git_at(&scratch.path, &["add", "f.txt"]);

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("a staged resolution is resolved, whatever its content");
        assert_eq!(repo.read("f.txt"), fixture);
    }

    #[test]
    fn merge_back_works_when_a_tag_is_named_like_the_scratch_branch() {
        // `symbolic-ref --short` then answers `heads/<branch>`.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.git(&["tag", &scratch.branch]);
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect("an ambiguous name must not break merge-back");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        let branch_ref = format!("refs/heads/{}", scratch.branch);
        assert!(
            !git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", &branch_ref])
                .status
                .success(),
            "the scratch branch is still cleaned up"
        );
    }

    #[test]
    fn discard_deletes_the_branch_when_a_tag_is_named_like_it() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.git(&["tag", &scratch.branch]);

        scratch_worktree_discard_impl(repo.cwd(), scratch.path.clone()).expect("discard");
        let branch_ref = format!("refs/heads/{}", scratch.branch);
        assert!(
            !git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", &branch_ref])
                .status
                .success(),
            "the scratch branch must not be left behind"
        );
    }

    #[test]
    fn merge_back_takes_no_snapshot_when_git_refuses() {
        use crate::git::snapshot::list_snapshots_inner;

        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("task.txt", "my unsaved edit\n");
        write_in(&scratch, "task.txt", "agent edit\n");

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), None)
            .expect_err("merge-back must not overwrite an uncommitted edit");
        assert!(err.contains("task.txt"), "should list the path: {}", err);
        assert!(
            list_snapshots_inner(&repo.cwd()).unwrap().is_empty(),
            "a refused merge-back must not leave a snapshot behind"
        );
        assert_eq!(repo.read("task.txt"), "my unsaved edit\n");

        let _ = scratch_worktree_discard_impl(repo.cwd(), scratch.path);
    }

    #[test]
    fn merge_back_refused_once_main_is_behind_the_task_base() {
        // Task created from `feature`, then the main checkout switched to
        // `main`, an ancestor of it: HEAD is still in the task's history, but
        // the squash would bring `feature`'s own commits along.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");
        repo.git(&["checkout", "-q", "-b", "feature"]);
        repo.write("feature.txt", "feature work\n");
        repo.commit_all("feature");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.git(&["checkout", "-q", "main"]);
        write_in(&scratch, "task.txt", "agent edit\n");

        let err = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("merge-back must refuse when HEAD is behind the task's base");
        assert!(
            err.contains(&scratch.branch),
            "should name the task: {}",
            err
        );
        assert!(!repo.path.join("feature.txt").exists());
        assert_eq!(repo.read("task.txt"), "v1\n");

        // Merging main into the task, as the history guard asks once main
        // moved, must not get around it.
        repo.write("main-only.txt", "main moves on\n");
        repo.commit_all("main moves on");
        assert!(git_at(&scratch.path, &["commit", "-qam", "agent"])
            .status
            .success());
        assert!(git_at(&scratch.path, &["merge", "-q", "--no-edit", "main"])
            .status
            .success());
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
            .expect_err("still another branch than the task's source");
        assert!(!repo.path.join("feature.txt").exists());

        // Back on the branch the task started from, it goes through.
        repo.git(&["checkout", "-q", "feature"]);
        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("merge-back from the task's own base");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
    }

    #[test]
    fn merge_back_accepts_main_moved_then_merged_into_the_task() {
        // HEAD differs from the recorded base, but contains it: fine.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("main-only.txt", "added on main\n");
        repo.commit_all("main moves on");
        write_in(&scratch, "task.txt", "agent edit\n");
        assert!(git_at(&scratch.path, &["commit", "-qam", "agent"])
            .status
            .success());
        assert!(git_at(&scratch.path, &["merge", "-q", "--no-edit", "main"])
            .status
            .success());

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("main merged into the task");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert_eq!(repo.read("main-only.txt"), "added on main\n");
    }

    #[test]
    fn merge_back_without_a_recorded_base_still_works() {
        // A task created before the base was recorded.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        let key = format!("branch.{}.gitwandBase", scratch.branch);
        repo.git(&["config", "--unset", &key]);
        write_in(&scratch, "task.txt", "agent edit\n");

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("merge-back");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
    }

    #[test]
    #[cfg(unix)]
    fn merge_back_reports_a_cleanup_failure_as_a_warning() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "agent edit\n");
        // A read-only directory resists `worktree remove --force` (a locked
        // worktree is refused up front since v3.13, spec §7.1).
        let ro = Path::new(&scratch.path).join("ro");
        std::fs::create_dir_all(&ro).unwrap();
        std::fs::write(ro.join("f.txt"), "x\n").unwrap();
        set_mode(&ro, 0o555);

        let outcome =
            scratch_worktree_merge_back_impl(repo.cwd(), scratch.path.clone(), Some(false))
                .expect("the merge itself succeeded");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        let warning = outcome.cleanup_warning.expect("cleanup failure reported");
        assert!(warning.contains("ermission denied"), "got: {}", warning);

        // The task is closed: its branch is gone, the leftover is detached.
        let branch_ref = format!("refs/heads/{}", scratch.branch);
        assert!(
            !git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", &branch_ref])
                .status
                .success()
        );
        assert!(!git_at(&scratch.path, &["symbolic-ref", "-q", "HEAD"])
            .status
            .success());
        // git deleted what it could before failing on `ro/`; the work is
        // merged already, so nothing is lost.
        set_mode(&ro, 0o755);
    }

    #[cfg(unix)]
    fn set_mode(p: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn merge_back_cleanup_leaves_no_warning() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        write_in(&scratch, "task.txt", "agent edit\n");
        let outcome = scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("merge-back");
        assert!(outcome.cleanup_warning.is_none());
        // `branch -D` drops the branch's config section, recorded base included.
        assert!(
            !git_at(
                &repo.cwd(),
                &["config", "--get-regexp", "^branch\\.gitwand-scratch-"]
            )
            .status
            .success(),
            "no leftover branch config"
        );
    }

    #[test]
    fn merge_back_accepts_a_base_rewritten_since_once_merged_into_the_task() {
        // The task's base is amended on the main checkout: HEAD is no longer
        // a descendant of it, but not behind it either.
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");
        repo.write("wip.txt", "v1\n");
        repo.commit_all("wip");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.write("wip.txt", "v1, amended\n");
        repo.git(&["commit", "-qa", "--amend", "-m", "wip, amended"]);
        write_in(&scratch, "task.txt", "agent edit\n");
        assert!(git_at(&scratch.path, &["commit", "-qam", "agent"])
            .status
            .success());
        let merged = git_at(&scratch.path, &["merge", "-q", "--no-edit", "main"]);
        if !merged.status.success() {
            // wip.txt conflicts: take main's side, as the user would.
            assert!(git_at(&scratch.path, &["checkout", "--theirs", "wip.txt"])
                .status
                .success());
            assert!(git_at(&scratch.path, &["commit", "-qam", "merge main"])
                .status
                .success());
        }

        scratch_worktree_merge_back_impl(repo.cwd(), scratch.path, Some(false))
            .expect("a rewritten base must not dead-end the task");
        assert_eq!(repo.read("task.txt"), "agent edit\n");
        assert_eq!(repo.read("wip.txt"), "v1, amended\n");
    }

    #[test]
    fn a_failed_discard_keeps_the_branch_for_a_retry() {
        let repo = TempRepo::new();
        repo.write("task.txt", "v1\n");
        repo.commit_all("base");

        let scratch = scratch_worktree_create_impl(repo.cwd(), None, None).expect("create");
        repo.git(&["worktree", "lock", &scratch.path]);
        let err = scratch_worktree_discard_impl(repo.cwd(), scratch.path.clone())
            .expect_err("a locked worktree resists removal");
        assert!(
            !err.contains("[\""),
            "git's message, not our debug list: {}",
            err
        );
        let branch_ref = format!("refs/heads/{}", scratch.branch);
        assert!(
            git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", &branch_ref])
                .status
                .success()
        );

        repo.git(&["worktree", "unlock", &scratch.path]);
        scratch_worktree_discard_impl(repo.cwd(), scratch.path).expect("retry once unlocked");
        assert!(
            !git_at(&repo.cwd(), &["rev-parse", "--verify", "-q", &branch_ref])
                .status
                .success()
        );
    }

    #[test]
    fn removing_a_recorded_scratch_archives_its_task() {
        use crate::worktree::create::{create_worktree, CreateRequest};
        use crate::worktree::tasks::{self, TaskState};
        let repo = TempRepo::new();
        repo.write("file.txt", "original\n");
        repo.commit_all("base");
        let c = create_worktree(
            &repo.path,
            CreateRequest {
                name: "Agent Job".into(),
                base: None,
                branch: None,
                path: None,
                kind: Kind::Task,
                source: None,
            },
            std::time::Duration::from_secs(20),
        )
        .unwrap();
        remove_scratch(&repo.path, Path::new(&c.path), Some(&c.branch), false).unwrap();
        let common = record::common_dir(&repo.path).unwrap();
        let all = tasks::load(&common).unwrap();
        assert_eq!(all.len(), 1, "{all:?}");
        assert_eq!(all[0].state, TaskState::Archived);
        assert!(all[0].removed);
        assert_eq!(all[0].name.as_deref(), Some("Agent Job"));
    }
}
