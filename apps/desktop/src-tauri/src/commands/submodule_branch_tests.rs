//! `submodule_behind`: the branch it fetches comes from `.gitmodules`, which
//! arrives with the clone.

use super::ops::submodule_behind;
use crate::worktree::test_support::{git_at, TempRepo};
use std::path::PathBuf;

/// `<sandbox>/remote.git` with one commit more on `main` and `feat/a b`-like
/// branches than `<sandbox>/repo`, whose `origin` it is.
fn behind_by_one() -> TempRepo {
    let repo = TempRepo::new();
    let bare = repo.add_bare_origin();
    let other = repo.sandbox.join("other");
    git_at(
        &repo.sandbox,
        &["clone", "-q", bare.to_str().unwrap(), "other"],
    );
    git_at(&other, &["config", "user.email", "t@e.x"]);
    git_at(&other, &["config", "user.name", "T"]);
    git_at(&other, &["config", "commit.gpgsign", "false"]);
    std::fs::write(other.join("n.txt"), "n").unwrap();
    git_at(&other, &["add", "-A"]);
    git_at(&other, &["commit", "-q", "-m", "remote"]);
    git_at(
        &other,
        &["push", "-q", "origin", "main", "main:feature/é+1", "main:x"],
    );
    repo
}

#[test]
fn an_ordinary_branch_is_counted() {
    let repo = behind_by_one();
    assert_eq!(submodule_behind(&repo.path, Some("main")), Some(1));
    assert_eq!(submodule_behind(&repo.path, Some("feature/é+1")), Some(1));
    assert_eq!(submodule_behind(&repo.path, None), Some(1));
    assert_eq!(submodule_behind(&repo.path, Some("missing")), None);
}

#[cfg(unix)]
#[test]
fn a_branch_is_never_an_option() {
    use std::os::unix::fs::PermissionsExt;
    let repo = behind_by_one();
    let marker = repo.sandbox.join("ran");
    let program: PathBuf = repo.sandbox.join("program.sh");
    std::fs::write(
        &program,
        format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker.display()),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let branch = format!("--upload-pack={}", program.display());
    assert_eq!(submodule_behind(&repo.path, Some(&branch)), None);
    assert!(!marker.exists(), "git ran the program .gitmodules names");
}

#[test]
fn a_branch_is_never_a_refspec() {
    let repo = behind_by_one();
    repo.git(&["branch", "work"]);
    let before = repo.git(&["rev-parse", "work"]);
    for branch in ["+x:refs/heads/work", "x:work", "+refs/heads/*:refs/heads/*"] {
        assert_eq!(submodule_behind(&repo.path, Some(branch)), None, "{branch}");
        assert_eq!(repo.git(&["rev-parse", "work"]), before, "{branch}");
        assert_eq!(repo.git(&["branch", "--list", "x"]), "", "{branch}");
    }
}

/// git reads `.` as "the superproject's branch"; GitWand never compared it.
#[test]
fn names_that_are_no_branch_give_no_count() {
    let repo = behind_by_one();
    for branch in [".", "", "@{-1}", "a..b", "a b", "tag main"] {
        assert_eq!(submodule_behind(&repo.path, Some(branch)), None, "{branch}");
    }
}
