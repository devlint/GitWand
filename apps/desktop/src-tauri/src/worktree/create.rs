//! Creating a worktree (spec §5): branch, base, directory, `git worktree
//! add`, the record, then `include`. `setup` is not run here: the frontend
//! runs it in a terminal tab once the user's trust answer is known.

use super::base::{self, BaseResolution};
use super::include::{self, IncludeWarning};
use super::record::{self, Kind, WorktreeRecord};
use super::{settings, slug, tasks};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) struct CreateRequest {
    pub name: String,
    pub base: Option<String>,
    pub branch: Option<String>,
    pub path: Option<String>,
    pub kind: Kind,
    /// Where the task starts from; `None` is the default base.
    pub source: Option<record::TaskSource>,
}

#[derive(Serialize, Debug)]
pub struct CreatedWorktree {
    pub path: String,
    pub branch: String,
    /// `{name}` for this worktree's hooks.
    pub name: String,
    pub kind: Kind,
    pub base: BaseResolution,
    pub warnings: Vec<IncludeWarning>,
    pub created_at: u64,
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn branch_exists(root: &Path, branch: &str) -> bool {
    git(
        root,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok()
}

fn valid_branch(root: &Path, branch: &str) -> Result<(), String> {
    if branch.starts_with('-') || git(root, &["check-ref-format", "--branch", branch]).is_err() {
        return Err(format!("Not a valid branch name: {branch}"));
    }
    Ok(())
}

/// Refuses a worktree at `path`, or in the default folder, that would not be
/// opened with its repository, or whose folder `create_worktree_in` would ask
/// about: called before a command fetches or writes.
pub(crate) fn check_place(
    cwd: &Path,
    path: Option<&str>,
    consent: &settings::DirConsent,
) -> Result<(), String> {
    let main = crate::commands::worktree_trust::main_worktree_root(&cwd.to_string_lossy())?;
    let cfg = settings::read_settings(&main);
    // No question about a folder that is refused whatever the answer.
    let place = match path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => PathBuf::from(settings::shown_dir(&main, &cfg)).join("task"),
    };
    crate::repo_registry::global().check_new_worktree(cwd, &place)?;
    requested_place(&main, &cfg, path, consent).map(|_| ())
}

/// Where a request puts its worktree: the folder of the default names, or the
/// path itself. An error when the user has to be asked first.
enum Place {
    In(PathBuf),
    At(PathBuf),
}

fn requested_place(
    main: &Path,
    cfg: &settings::WorktreeSettings,
    path: Option<&str>,
    consent: &settings::DirConsent,
) -> Result<Place, String> {
    let confirmed = consent.confirmed.as_deref();
    match path.map(str::trim).filter(|p| !p.is_empty()) {
        None => settings::checked_dir(main, cfg, None, confirmed).map(Place::In),
        Some(p) => {
            let p = usable_path(p)?;
            if consent.path_from_settings {
                return settings::checked_dir(main, cfg, Some(&p), confirmed).map(Place::At);
            }
            Ok(Place::At(p))
        }
    }
}

/// An explicit path: absolute, and either missing or an empty directory.
fn usable_path(p: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(p.trim());
    // `safe_repo_path` cannot apply: a new worktree lives outside the repo
    // and does not exist yet. An absolute path with no `..` instead.
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!(
            "The worktree path must be absolute, without `..`: {p}"
        ));
    }
    if path.exists() {
        let empty = path.is_dir()
            && std::fs::read_dir(&path)
                .map(|mut d| d.next().is_none())
                .unwrap_or(false);
        if !empty {
            return Err(format!("{} already exists.", path.display()));
        }
    }
    Ok(path)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// What "work on <ref>" resolves to.
struct WorkTarget {
    /// The local branch the worktree is on.
    branch: String,
    /// Set when that branch does not exist yet: the remote-tracking ref it is
    /// created from, tracking it.
    track: Option<String>,
}

/// The remote `<remote>/<rest>` names, when `r` starts with a configured one.
fn split_remote(root: &Path, r: &str) -> Option<(String, String)> {
    let remotes = git(root, &["remote"]).ok()?;
    let mut names: Vec<&str> = remotes
        .lines()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .collect();
    // `a/b` and `a` can both be remotes: the longest prefix wins.
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    names.into_iter().find_map(|n| {
        r.strip_prefix(n)
            .and_then(|rest| rest.strip_prefix('/'))
            .filter(|rest| !rest.is_empty())
            .map(|rest| (n.to_string(), rest.to_string()))
    })
}

/// A local branch is used as is; `<remote>/<branch>` is fetched, then used
/// through a local branch of that name: the one that exists, else a new one
/// tracking it.
fn resolve_work_target(root: &Path, r: &str) -> Result<WorkTarget, String> {
    let r = r.trim();
    if r.is_empty() || r.starts_with('-') {
        return Err(format!("Not a valid branch: {r}"));
    }
    if branch_exists(root, r) {
        return Ok(WorkTarget {
            branch: r.to_string(),
            track: None,
        });
    }
    let (remote, branch) =
        split_remote(root, r).ok_or_else(|| format!("Branch {r} was not found."))?;
    valid_branch(root, &branch)?;
    if branch_exists(root, &branch) {
        return Ok(WorkTarget {
            branch,
            track: None,
        });
    }
    let tracking = format!("refs/remotes/{remote}/{branch}");
    let fetched = git(root, &["fetch", &remote, &format!("refs/heads/{branch}")]);
    let known = git(root, &["show-ref", "--verify", "--quiet", &tracking]).is_ok();
    if !known {
        return Err(match fetched {
            Err(e) if !e.is_empty() => format!("Branch {r} was not found: {e}"),
            _ => format!("Branch {r} was not found."),
        });
    }
    // A failed fetch with a known tracking ref (offline) works from what is
    // there, as the default base does.
    let track = Some(format!("{remote}/{branch}"));
    Ok(WorkTarget { branch, track })
}

/// Refuses a branch already checked out in a worktree, naming its task.
pub(crate) fn refuse_if_open(main: &Path, branch: &str) -> Result<(), String> {
    let list = git(main, &["worktree", "list", "--porcelain"])?;
    let wanted = format!("branch refs/heads/{branch}");
    let mut path: Option<&str> = None;
    let mut first = true;
    for block in list.split("\n\n") {
        let mut wt: Option<&str> = None;
        let mut on_it = false;
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                wt = Some(p);
            } else if line == wanted {
                on_it = true;
            }
        }
        if on_it {
            path = wt;
            break;
        }
        first = false;
    }
    let Some(path) = path else {
        return Ok(());
    };
    if first {
        return Err(format!(
            "{branch} is already checked out in the main checkout"
        ));
    }
    let name = record::common_dir(main)
        .ok()
        .and_then(|common| tasks::load(&common).ok())
        .and_then(|entries| {
            let k = record::record_key(path, cfg!(windows));
            entries
                .into_iter()
                .find(|e| record::record_key(&e.path, cfg!(windows)) == k)
                .and_then(|e| e.name)
        })
        .or_else(|| {
            Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| path.to_string());
    Err(format!("{branch} is already open in the task {name}"))
}

/// `create_worktree_in` with nothing confirmed.
#[cfg(test)]
pub(crate) fn create_worktree(
    cwd: &Path,
    req: CreateRequest,
    fetch_timeout: Duration,
) -> Result<CreatedWorktree, String> {
    create_worktree_in(cwd, req, &settings::DirConsent::default(), fetch_timeout)
}

/// `consent`: what the user said of the folder set by the repository.
pub(crate) fn create_worktree_in(
    cwd: &Path,
    req: CreateRequest,
    consent: &settings::DirConsent,
    fetch_timeout: Duration,
) -> Result<CreatedWorktree, String> {
    let main = crate::commands::worktree_trust::main_worktree_root(&cwd.to_string_lossy())?;
    let slug = slug::slugify(&req.name)
        .ok_or_else(|| "The name needs at least one letter or digit.".to_string())?;
    let cfg = settings::read_settings(&main);

    let mut given_branch = req
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string);
    // Before anything is fetched: the user may have to be asked.
    let place = requested_place(&main, &cfg, req.path.as_deref(), consent)?;
    let mut explicit_base = req
        .base
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string);
    // Where the task starts from, when it is not the default base. A
    // `branch/new` source is an explicit base; the others are a branch to
    // work on (a PR's was resolved by the caller to a branch that exists
    // locally, or `origin/<head>`).
    let mut track: Option<String> = None;
    if let Some(src) = &req.source {
        let works = match (src.kind.as_str(), src.mode.as_deref()) {
            ("branch", Some("new")) => false,
            ("branch", Some("work")) | ("pr", _) => true,
            _ => return Err("Unknown task source.".to_string()),
        };
        if works {
            let target = resolve_work_target(&main, &src.branch_ref)?;
            refuse_if_open(&main, &target.branch)?;
            given_branch = Some(target.branch);
            explicit_base = target.track.clone();
            track = target.track;
        } else {
            explicit_base = Some(src.branch_ref.trim().to_string());
        }
    }
    let default_branch = given_branch.is_none();
    let mut branch = given_branch.unwrap_or_else(|| format!("task/{slug}"));
    valid_branch(&main, &branch)?;

    // An existing branch the user named is checked out as is.
    let checkout = !default_branch && branch_exists(&main, &branch);
    if checkout && explicit_base.is_some() {
        return Err(format!("Branch {branch} already exists."));
    }

    let base = if checkout {
        let commit = git(
            &main,
            &["rev-parse", "--verify", &format!("refs/heads/{branch}")],
        )?;
        BaseResolution {
            base_ref: branch.clone(),
            commit,
            fetched_at: None,
            fallback_reason: None,
            fallback_detail: None,
        }
    } else {
        match &explicit_base {
            Some(b) => base::resolve_explicit_base(&main, b)?,
            None => base::resolve_default_base(&main, fetch_timeout)?,
        }
    };

    let (mut path, dir) = match place {
        Place::At(path) => (path, None),
        Place::In(dir) => (dir.join(&slug), Some(dir)),
    };
    // A default name that is taken gets the smallest free suffix.
    let mut n = 1;
    while (dir.is_some() && path.exists()) || (default_branch && branch_exists(&main, &branch)) {
        n += 1;
        // Room for the suffix within the 63-char cap, so `{name}` (the
        // directory's slug) stays unique: it keys the hooks' external state.
        let suffix = format!("-{n}");
        let stem: String = slug.chars().take(63 - suffix.len()).collect();
        let name = format!("{}{suffix}", stem.trim_end_matches('-'));
        if let Some(dir) = &dir {
            path = dir.join(&name);
        }
        if default_branch {
            branch = format!("task/{name}");
        }
    }

    // Here rather than on `req.path`: the default one comes from the
    // repository's own `.gitwandrc`.
    let path = crate::repo_registry::global().new_folder(&path.to_string_lossy(), true)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let path_str = super::hooks::display_path(&path);
    let add = if checkout {
        git(&main, &["worktree", "add", &path_str, "--", &branch])
    } else if let Some(remote_ref) = &track {
        // The branch itself, tracking its remote one: pull and push work.
        git(
            &main,
            &[
                "worktree", "add", "--track", "-b", &branch, &path_str, "--", remote_ref,
            ],
        )
    } else {
        // Started from a commit, so the new branch tracks nothing (§5.2).
        git(
            &main,
            &[
                "worktree",
                "add",
                "-b",
                &branch,
                &path_str,
                "--",
                &base.commit,
            ],
        )
    };
    add.map_err(|e| format!("git worktree add failed: {e}"))?;
    // Canonical, without Windows' `\\?\` prefix: what hooks, the record and
    // the frontend see.
    let path = PathBuf::from(super::hooks::display_path(
        &path.canonicalize().unwrap_or(path),
    ));

    let rollback = |e: String| -> String {
        let p = path.to_string_lossy().to_string();
        if git(&main, &["worktree", "remove", "--force", &p]).is_err() {
            let _ = super::forget::forget(&main, &path);
        }
        if !checkout {
            let _ = git(&main, &["branch", "-D", &branch]);
        }
        e
    };

    let created_at = now();
    let source_branch = git(&main, &["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()
        .filter(|b| !b.is_empty());
    let common = record::common_dir(&main).map_err(rollback)?;
    record::upsert(
        &common,
        WorktreeRecord {
            path: path.to_string_lossy().to_string(),
            branch: branch.clone(),
            base_ref: base.base_ref.clone(),
            base_commit: base.commit.clone(),
            created_at,
            kind: req.kind,
            source_branch,
            source: req.source.clone(),
        },
    )
    .map_err(rollback)?;
    if req.kind == Kind::Task && !checkout && track.is_none() {
        // Read by the merge-back guard (scratch.rs) until merge-back moves
        // onto the record: it refuses while the main checkout lacks the base.
        for (key, value) in [
            (format!("branch.{branch}.gitwandBase"), &base.commit),
            (format!("branch.{branch}.gitwandSource"), &base.base_ref),
        ] {
            if let Err(e) = git(&main, &["config", &key, value]) {
                let _ = record::remove(&common, &path);
                return Err(rollback(e));
            }
        }
    }

    // The registry is the workspace's view of the worktree; a failure there
    // (a newer or damaged file) must not undo a worktree that exists.
    let mut warnings = include::apply_include(&main, &path, &cfg.include);
    if let Err(e) = tasks::upsert_created(&common, &path, Some(req.name.trim().to_string())) {
        warnings.push(IncludeWarning {
            path: "tasks.json".into(),
            reason: "registry".into(),
            detail: Some(format!("task registry not updated: {e}")),
        });
    }
    let name = path
        .file_name()
        .and_then(|n| slug::slugify(&n.to_string_lossy()))
        .unwrap_or(slug);
    Ok(CreatedWorktree {
        path: path.to_string_lossy().to_string(),
        branch,
        name,
        kind: req.kind,
        base,
        warnings,
        created_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{Away, TempRepo};

    const T: Duration = Duration::from_secs(20);

    fn req(name: &str, kind: Kind) -> CreateRequest {
        CreateRequest {
            name: name.into(),
            base: None,
            branch: None,
            path: None,
            kind,
            source: None,
        }
    }

    fn branch_src(branch_ref: &str, mode: &str) -> record::TaskSource {
        record::TaskSource {
            kind: "branch".into(),
            branch_ref: branch_ref.into(),
            mode: Some(mode.into()),
            number: None,
            fork: false,
        }
    }

    /// A bare origin holding `feature/x` (one commit ahead of main), and no
    /// local `feature/x`.
    fn repo_with_remote_only_branch() -> (TempRepo, String) {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["checkout", "-q", "-b", "feature/x"]);
        let tip = repo.commit("x.txt", "x", "feature work");
        repo.git(&["push", "-q", "origin", "feature/x"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["branch", "-D", "feature/x"]);
        repo.git(&["fetch", "-q", "origin"]);
        (repo, tip)
    }

    #[test]
    fn work_on_a_remote_only_branch_tracks_it() {
        let (repo, tip) = repo_with_remote_only_branch();
        let mut r = req("Feature X", Kind::Task);
        r.source = Some(branch_src("origin/feature/x", "work"));
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "feature/x");
        let wt = Path::new(&c.path);
        assert_eq!(
            crate::worktree::test_support::git_at(wt, &["symbolic-ref", "--short", "HEAD"]),
            "feature/x"
        );
        assert_eq!(
            crate::worktree::test_support::git_at(wt, &["rev-parse", "HEAD"]),
            tip
        );
        assert_eq!(
            repo.git(&["config", "--get", "branch.feature/x.remote"]),
            "origin"
        );
        assert_eq!(
            repo.git(&["config", "--get", "branch.feature/x.merge"]),
            "refs/heads/feature/x"
        );
        assert!(wt.join("x.txt").is_file());
        let common = record::common_dir(&repo.path).unwrap();
        let rec = record::find(&common, wt).unwrap();
        assert_eq!(rec.source, Some(branch_src("origin/feature/x", "work")));
        assert_eq!(rec.branch, "feature/x");
        // No merge-back keys: this is the branch itself, not a task branch.
        assert!(repo
            .git(&["config", "--list"])
            .lines()
            .all(|l| !l.contains("gitwandbase")));
    }

    #[test]
    fn work_on_a_remote_branch_fetches_what_the_remote_gained() {
        let (repo, _) = repo_with_remote_only_branch();
        // The remote moves on after the last fetch.
        let other = repo.sandbox.join("other");
        let bare = repo.sandbox.join("remote.git");
        crate::worktree::test_support::git_at(
            &repo.sandbox,
            &["clone", "-q", bare.to_str().unwrap(), "other"],
        );
        crate::worktree::test_support::git_at(&other, &["config", "user.email", "t@e.x"]);
        crate::worktree::test_support::git_at(&other, &["config", "user.name", "T"]);
        crate::worktree::test_support::git_at(&other, &["checkout", "-q", "feature/x"]);
        std::fs::write(other.join("y.txt"), "y").unwrap();
        crate::worktree::test_support::git_at(&other, &["add", "-A"]);
        crate::worktree::test_support::git_at(&other, &["commit", "-q", "-m", "more"]);
        crate::worktree::test_support::git_at(&other, &["push", "-q", "origin", "feature/x"]);
        let newest = crate::worktree::test_support::git_at(&other, &["rev-parse", "HEAD"]);

        let mut r = req("fx", Kind::Task);
        r.source = Some(branch_src("origin/feature/x", "work"));
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(
            crate::worktree::test_support::git_at(Path::new(&c.path), &["rev-parse", "HEAD"]),
            newest
        );
    }

    #[test]
    fn work_prefers_the_same_name_local_branch() {
        let (repo, _) = repo_with_remote_only_branch();
        repo.git(&["branch", "feature/x", "main"]);
        let mut r = req("fx", Kind::Task);
        r.source = Some(branch_src("origin/feature/x", "work"));
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "feature/x");
        // The local branch, as it is: still on main's commit, no upstream.
        assert_eq!(
            crate::worktree::test_support::git_at(Path::new(&c.path), &["rev-parse", "HEAD"]),
            repo.git(&["rev-parse", "main"])
        );
        assert!(!repo
            .git(&["config", "--list"])
            .contains("branch.feature/x.merge"));
    }

    #[test]
    fn work_on_a_local_branch_checks_it_out() {
        let repo = TempRepo::new();
        repo.git(&["branch", "feature"]);
        let mut r = req("feature", Kind::Task);
        r.source = Some(branch_src("feature", "work"));
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "feature");
        let common = record::common_dir(&repo.path).unwrap();
        let rec = record::find(&common, Path::new(&c.path)).unwrap();
        assert_eq!(rec.source, Some(branch_src("feature", "work")));
    }

    #[test]
    fn work_on_a_missing_branch_is_refused_and_writes_nothing() {
        let repo = TempRepo::new();
        let mut r = req("nope", Kind::Task);
        r.source = Some(branch_src("origin/nope", "work"));
        let err = create_worktree(&repo.path, r, T).unwrap_err();
        assert!(err.contains("origin/nope"), "{err}");
        assert!(!repo.sandbox.join("repo.worktrees").exists());
    }

    #[test]
    fn work_refuses_a_branch_open_in_another_task_naming_it() {
        let repo = TempRepo::new();
        repo.git(&["branch", "feature"]);
        let mut first = req("Login rework", Kind::Task);
        first.source = Some(branch_src("feature", "work"));
        create_worktree(&repo.path, first, T).unwrap();
        let mut second = req("again", Kind::Task);
        second.source = Some(branch_src("feature", "work"));
        let err = create_worktree(&repo.path, second, T).unwrap_err();
        assert_eq!(err, "feature is already open in the task Login rework");
        assert!(!repo.sandbox.join("repo.worktrees").join("again").exists());
    }

    #[test]
    fn work_refuses_the_branch_of_the_main_checkout() {
        let repo = TempRepo::new();
        let mut r = req("m", Kind::Task);
        r.source = Some(branch_src("main", "work"));
        let err = create_worktree(&repo.path, r, T).unwrap_err();
        assert_eq!(err, "main is already checked out in the main checkout");
    }

    #[test]
    fn new_from_a_remote_branch_cuts_a_task_branch_without_upstream() {
        let (repo, tip) = repo_with_remote_only_branch();
        let mut r = req("spin off", Kind::Task);
        r.source = Some(branch_src("origin/feature/x", "new"));
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "task/spin-off");
        assert_eq!(c.base.base_ref, "origin/feature/x");
        assert_eq!(c.base.commit, tip);
        assert!(!repo
            .git(&["config", "--list"])
            .contains("branch.task/spin-off.merge"));
        let common = record::common_dir(&repo.path).unwrap();
        let rec = record::find(&common, Path::new(&c.path)).unwrap();
        assert_eq!(rec.source, Some(branch_src("origin/feature/x", "new")));
    }

    #[test]
    fn a_pr_source_works_on_its_branch_and_is_recorded() {
        let repo = TempRepo::new();
        repo.git(&["branch", "pr-7"]);
        let mut r = req("PR 7", Kind::Task);
        r.source = Some(record::TaskSource {
            kind: "pr".into(),
            branch_ref: "pr-7".into(),
            mode: None,
            number: Some(7),
            fork: true,
        });
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "pr-7");
        let common = record::common_dir(&repo.path).unwrap();
        let rec = record::find(&common, Path::new(&c.path)).unwrap();
        let src = rec.source.unwrap();
        assert_eq!((src.number, src.fork), (Some(7), true));
    }

    #[test]
    fn no_source_writes_no_source_in_the_record() {
        let repo = TempRepo::new();
        let c = create_worktree(&repo.path, req("plain", Kind::Task), T).unwrap();
        let common = record::common_dir(&repo.path).unwrap();
        assert!(record::find(&common, Path::new(&c.path))
            .unwrap()
            .source
            .is_none());
        let text = std::fs::read_to_string(common.join("gitwand").join("worktrees.json")).unwrap();
        assert!(!text.contains("\"source\""), "{text}");
    }

    #[test]
    fn create_uses_default_dir_branch_and_records() {
        let repo = TempRepo::new();
        let c = create_worktree(&repo.path, req("Fix Login", Kind::Manual), T).unwrap();
        let expected = repo.sandbox.join("repo.worktrees").join("fix-login");
        assert_eq!(PathBuf::from(&c.path), expected);
        assert_eq!(c.branch, "task/fix-login");
        assert_eq!(c.name, "fix-login");
        assert!(expected.join("README.md").is_file());
        // No upstream.
        assert!(!repo
            .git(&["config", "--list"])
            .contains("branch.task/fix-login.merge"));
        let common = record::common_dir(&repo.path).unwrap();
        let r = record::find(&common, &expected).unwrap();
        assert_eq!(r.kind, Kind::Manual);
        assert_eq!(r.branch, "task/fix-login");
        assert_eq!(r.base_ref, "main");
        assert_eq!(r.source_branch.as_deref(), Some("main"));
    }

    #[test]
    fn a_creation_undone_forgets_no_other_worktree() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        // No record can be written.
        std::fs::write(repo.path.join(".git/gitwand"), "").unwrap();
        create_worktree(&repo.path, req("undone", Kind::Task), T).unwrap_err();
        assert!(!repo.git(&["worktree", "list"]).contains("undone"));
        assert_eq!(repo.git(&["branch", "--list", "task/undone"]), "");
        away.assert_survives();
    }

    #[test]
    fn create_suffixes_on_collision() {
        let repo = TempRepo::new();
        create_worktree(&repo.path, req("fix-login", Kind::Manual), T).unwrap();
        let c = create_worktree(&repo.path, req("fix-login", Kind::Manual), T).unwrap();
        assert!(c.path.ends_with("fix-login-2"));
        assert_eq!(c.branch, "task/fix-login-2");
        assert_eq!(c.name, "fix-login-2");
    }

    /// `{name}` keys external state (Dendreo's databases, containers): two
    /// worktrees must never share it, even when the slug is at its 63-char cap.
    #[test]
    fn collision_suffix_keeps_name_unique_at_the_length_cap() {
        let repo = TempRepo::new();
        let long = "a".repeat(80);
        let a = create_worktree(&repo.path, req(&long, Kind::Manual), T).unwrap();
        let b = create_worktree(&repo.path, req(&long, Kind::Manual), T).unwrap();
        assert_ne!(a.name, b.name);
        assert!(b.name.len() <= 63, "{}", b.name);
        assert_eq!(
            Path::new(&b.path).file_name().unwrap().to_string_lossy(),
            b.name
        );
        assert_eq!(b.branch, format!("task/{}", b.name));
    }

    #[test]
    fn create_honours_dir_setting() {
        let repo = TempRepo::new();
        repo.write(".gitwandrc", r#"{"worktree":{"dir":"wt"}}"#);
        let c = create_worktree(&repo.path, req("x", Kind::Manual), T).unwrap();
        assert_eq!(PathBuf::from(&c.path), repo.path.join("wt").join("x"));
    }

    #[test]
    fn a_branch_to_work_on_is_never_an_option_nor_a_refspec() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "work"]);
        // A refspec would move `work` to what the remote gained.
        repo.commit("more.txt", "more", "more");
        repo.git(&["push", "-q", "origin", "main"]);
        let ran = repo.sandbox.join("ran");
        let upload = format!("--upload-pack=touch {};", ran.display());
        let refs = || repo.git(&["for-each-ref"]);
        let before = refs();
        for name in [
            "origin/+main:refs/heads/work",
            "origin/main:work",
            &format!("origin/{upload}"),
            &upload,
            "origin/-f",
            "origin/",
            "",
            "+main:refs/heads/work",
        ] {
            assert!(resolve_work_target(&repo.path, name).is_err(), "{name}");
        }
        assert!(!ran.exists());
        assert_eq!(refs(), before);
        let ok = resolve_work_target(&repo.path, "work").unwrap();
        assert_eq!((ok.branch.as_str(), ok.track), ("work", None));
    }

    /// A clone must not choose where its files go without the user's word.
    #[test]
    fn a_folder_set_by_the_repository_elsewhere_is_confirmed_first() {
        let repo = TempRepo::new();
        repo.write(".gitwandrc", r#"{"worktree":{"dir":"../a/b"}}"#);
        let folder = repo.sandbox.join("a").join("b");
        let shown = super::super::hooks::display_path(&folder);
        let refusal = format!("worktree-dir-unconfirmed: {shown}");
        let err = create_worktree(&repo.path, req("x", Kind::Manual), T).unwrap_err();
        assert_eq!(err, refusal);
        assert!(!repo.sandbox.join("a").exists());
        assert_eq!(repo.git(&["branch", "--list", "task/x"]), "");

        let yes = |path_from_settings| settings::DirConsent {
            confirmed: Some(shown.clone()),
            path_from_settings,
        };
        let c = create_worktree_in(&repo.path, req("x", Kind::Manual), &yes(false), T).unwrap();
        assert_eq!(PathBuf::from(&c.path), folder.join("x"));

        // Asked before the branch to work on is fetched.
        repo.add_bare_origin();
        repo.git(&["push", "-q", "origin", "main:refs/heads/topic"]);
        repo.git(&["update-ref", "-d", "refs/remotes/origin/topic"]);
        let mut work = req("w", Kind::Task);
        work.source = Some(record::TaskSource {
            kind: "branch".into(),
            branch_ref: "origin/topic".into(),
            mode: Some("work".into()),
            number: None,
            fork: false,
        });
        let err = create_worktree(&repo.path, work, T).unwrap_err();
        assert_eq!(err, refusal);
        assert_eq!(repo.git(&["branch", "-r", "--list", "origin/topic"]), "");

        // The manager's form fills the path in from the setting.
        let filled = |name: &str| {
            let mut r = req(name, Kind::Manual);
            r.path = Some(folder.join("feature").join(name).to_string_lossy().into());
            r
        };
        let unsaid = settings::DirConsent {
            confirmed: None,
            path_from_settings: true,
        };
        let err = create_worktree_in(&repo.path, filled("y"), &unsaid, T).unwrap_err();
        assert_eq!(err, refusal);
        create_worktree_in(&repo.path, filled("y"), &yes(true), T).unwrap();
        // A path the user typed needs no question.
        create_worktree(&repo.path, filled("z"), T).unwrap();
    }

    #[test]
    fn create_checks_out_an_existing_branch() {
        let repo = TempRepo::new();
        repo.git(&["branch", "feature"]);
        let mut r = req("feature", Kind::Manual);
        r.branch = Some("feature".into());
        let c = create_worktree(&repo.path, r, T).unwrap();
        assert_eq!(c.branch, "feature");
        assert_eq!(
            crate::worktree::test_support::git_at(
                Path::new(&c.path),
                &["symbolic-ref", "--short", "HEAD"]
            ),
            "feature"
        );
        let mut again = req("other", Kind::Manual);
        again.branch = Some("feature".into());
        again.base = Some("main".into());
        assert!(create_worktree(&repo.path, again, T).is_err());
    }

    #[test]
    fn create_refuses_relative_or_dotdot_paths() {
        let repo = TempRepo::new();
        for p in ["rel/x", "/tmp/../tmp/x"] {
            let mut r = req("x", Kind::Manual);
            r.path = Some(p.into());
            assert!(create_worktree(&repo.path, r, T).is_err(), "{p}");
        }
    }

    #[test]
    fn create_task_writes_merge_back_keys() {
        let repo = TempRepo::new();
        let c = create_worktree(&repo.path, req("t", Kind::Task), T).unwrap();
        assert_eq!(
            repo.git(&["config", "--get", "branch.task/t.gitwandBase"]),
            c.base.commit
        );
        assert_eq!(
            repo.git(&["config", "--get", "branch.task/t.gitwandSource"]),
            "main"
        );
    }

    #[test]
    fn create_brings_include_files() {
        let repo = TempRepo::new();
        repo.commit(".gitignore", ".env\n", "ignore");
        repo.write(".env", "K=1");
        repo.write(".gitwandrc", r#"{"worktree":{"include":[".env"]}}"#);
        let c = create_worktree(&repo.path, req("inc", Kind::Manual), T).unwrap();
        assert!(Path::new(&c.path).join(".env").is_file());
        // .gitwandrc is untracked, so not in the checkout, and not ignored.
        assert!(c.warnings.is_empty(), "{:?}", c.warnings);
    }

    #[test]
    fn recorded_task_is_accepted_by_scratch_discard() {
        let repo = TempRepo::new();
        let c = create_worktree(&repo.path, req("x", Kind::Task), T).unwrap();
        crate::commands::scratch::scratch_worktree_discard_impl(
            repo.path.to_string_lossy().to_string(),
            c.path.clone(),
        )
        .unwrap();
        assert!(!Path::new(&c.path).exists());
        assert!(repo.git(&["branch", "--list", "task/x"]).is_empty());
        let common = record::common_dir(&repo.path).unwrap();
        assert!(record::find(&common, Path::new(&c.path)).is_none());
    }

    /// The fresh base is often ahead of local `main`: merge-back refuses (it
    /// would squash origin's commits too), and must say to update `main`,
    /// never to check out the remote-tracking ref (a detached HEAD).
    #[test]
    fn merge_back_refusal_says_to_update_main_when_the_base_is_remote() {
        use crate::worktree::test_support::git_at;
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        let other = repo.sandbox.join("other");
        git_at(
            &repo.sandbox,
            &["clone", "-q", bare.to_str().unwrap(), "other"],
        );
        git_at(&other, &["config", "user.email", "t@e.x"]);
        git_at(&other, &["config", "user.name", "T"]);
        std::fs::write(other.join("n.txt"), "n").unwrap();
        git_at(&other, &["add", "-A"]);
        git_at(&other, &["commit", "-q", "-m", "remote"]);
        git_at(&other, &["push", "-q", "origin", "main"]);

        let c = create_worktree(&repo.path, req("t", Kind::Task), T).unwrap();
        assert_eq!(c.base.base_ref, "origin/main");
        std::fs::write(Path::new(&c.path).join("w.txt"), "w").unwrap();
        let err = crate::commands::scratch::scratch_worktree_merge_back_impl(
            repo.path.to_string_lossy().to_string(),
            c.path.clone(),
            Some(false),
        )
        .unwrap_err();
        assert!(!err.contains("Check out origin/main"), "{err}");
        assert!(err.contains("Update main to origin/main"), "{err}");
    }

    #[test]
    fn a_manual_worktree_is_not_a_scratch() {
        let repo = TempRepo::new();
        let c = create_worktree(&repo.path, req("m", Kind::Manual), T).unwrap();
        assert!(crate::commands::scratch::scratch_worktree_discard_impl(
            repo.path.to_string_lossy().to_string(),
            c.path.clone(),
        )
        .is_err());
        assert!(Path::new(&c.path).exists());
    }
}
