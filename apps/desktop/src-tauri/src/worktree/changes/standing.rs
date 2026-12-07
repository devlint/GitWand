//! v4 Integration mode — a ref's standing against a task's `HEAD`: how many
//! commits each side has that the other lacks, and what the ref says about
//! its upstream and remote. Read-only.

use super::{commit_of, git_ok, git_try, ref_exists};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RefStanding {
    /// The ref's commit id.
    pub(crate) oid: String,
    /// `None` for an unborn `HEAD`.
    pub(crate) head_oid: Option<String>,
    /// Commits in `HEAD` not in the ref.
    pub(crate) ahead: u32,
    /// Commits in the ref not in `HEAD`.
    pub(crate) behind: u32,
    /// `refs/heads/<ref>` exists.
    pub(crate) local_branch: bool,
    /// Local branch: `<ref>@{upstream}` abbreviated, when it resolves to a commit.
    pub(crate) upstream: Option<String>,
    /// Local branch: `branch.<ref>.remote` (`None` when `.` or unset).
    /// Remote-tracking ref: the configured remote whose `<name>/` prefixes it,
    /// longest name first.
    pub(crate) remote: Option<String>,
}

fn count(text: &str) -> Result<u32, String> {
    text.trim()
        .parse()
        .map_err(|_| format!("unexpected rev-list output: {text:?}"))
}

fn valid_ref(r: &str) -> bool {
    !r.is_empty() && !r.starts_with('-') && !r.chars().any(char::is_control)
}

/// `(behind, ahead)` of the ref against `HEAD`.
fn counts(root: &Path, oid: &str, head_oid: Option<&str>) -> Result<(u32, u32), String> {
    let Some(head) = head_oid else {
        let out = git_ok(root, &["rev-list", "--count", oid])?
            .ok_or_else(|| "git rev-list failed".to_string())?;
        return Ok((count(&out)?, 0));
    };
    let range = format!("{oid}...{head}");
    let out = git_ok(root, &["rev-list", "--left-right", "--count", &range])?
        .ok_or_else(|| "git rev-list failed".to_string())?;
    let mut parts = out.split_whitespace();
    let behind = count(parts.next().unwrap_or(""))?;
    let ahead = count(parts.next().unwrap_or(""))?;
    Ok((behind, ahead))
}

fn local_upstream(root: &Path, branch: &str) -> Result<Option<String>, String> {
    let spec = format!("{branch}@{{upstream}}");
    if commit_of(root, &spec)?.is_none() {
        return Ok(None);
    }
    git_ok(root, &["rev-parse", "--abbrev-ref", &spec])
}

fn remote_of_tracking(root: &Path, r: &str) -> Result<Option<String>, String> {
    if !ref_exists(root, &format!("refs/remotes/{r}"))? {
        return Ok(None);
    }
    let names = git_ok(root, &["remote"])?.unwrap_or_default();
    let mut names: Vec<&str> = names
        .lines()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .collect();
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    Ok(names
        .into_iter()
        .find(|n| r.strip_prefix(n).is_some_and(|rest| rest.starts_with('/')))
        .map(str::to_string))
}

pub(crate) fn ref_standing_at(root: &Path, r#ref: &str) -> Result<RefStanding, String> {
    if !valid_ref(r#ref) {
        return Err("invalid ref".to_string());
    }
    // A branch wins over a same-named tag, so `oid` agrees with `local_branch`.
    let full = format!("refs/heads/{}", r#ref);
    let local_branch = ref_exists(root, &full)?;
    let rev = if local_branch { full.as_str() } else { r#ref };
    let oid = commit_of(root, rev)?.ok_or_else(|| format!("unknown ref: {}", r#ref))?;
    let head_oid = commit_of(root, "HEAD")?;
    let (behind, ahead) = counts(root, &oid, head_oid.as_deref())?;
    let (upstream, remote) = if local_branch {
        let key = format!("branch.{}.remote", r#ref);
        let remote = git_try(root, &["config", "--get", &key])?
            .map(|o| String::from_utf8_lossy(&o).trim().to_string())
            .filter(|r| !r.is_empty() && r != ".");
        (local_upstream(root, r#ref)?, remote)
    } else {
        (None, remote_of_tracking(root, r#ref)?)
    };

    Ok(RefStanding {
        oid,
        head_oid,
        ahead,
        behind,
        local_branch,
        upstream,
        remote,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    fn is_hex40(s: &str) -> bool {
        s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
    }

    #[test]
    fn counts_both_sides() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "-b", "task"]);
        for i in 1..=3 {
            repo.commit(&format!("t{i}"), "x", &format!("t{i}"));
        }
        repo.git(&["checkout", "-q", "main"]);
        for i in 1..=2 {
            repo.commit(&format!("m{i}"), "x", &format!("m{i}"));
        }
        repo.git(&["checkout", "-q", "task"]);
        let s = ref_standing_at(&repo.path, "main").unwrap();
        assert_eq!((s.behind, s.ahead), (2, 3));
        assert!(is_hex40(&s.oid));
        assert!(is_hex40(s.head_oid.as_deref().unwrap()));
        assert!(s.local_branch);
    }

    #[test]
    fn local_branch_reports_upstream_and_remote() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "-u", "origin/main", "main"]);
        let s = ref_standing_at(&repo.path, "main").unwrap();
        assert!(s.local_branch);
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!(s.remote.as_deref(), Some("origin"));
    }

    #[test]
    fn local_branch_without_upstream() {
        let repo = TempRepo::new();
        let s = ref_standing_at(&repo.path, "main").unwrap();
        assert!(s.local_branch);
        assert_eq!((s.upstream, s.remote), (None, None));
    }

    #[test]
    fn local_upstream_has_no_remote() {
        let repo = TempRepo::new();
        repo.git(&["branch", "task"]);
        repo.git(&["config", "branch.task.remote", "."]);
        repo.git(&["config", "branch.task.merge", "refs/heads/main"]);
        let s = ref_standing_at(&repo.path, "task").unwrap();
        assert_eq!(s.upstream.as_deref(), Some("main"));
        assert_eq!(s.remote, None);
    }

    #[test]
    fn remote_tracking_ref_reports_its_remote() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        let s = ref_standing_at(&repo.path, "origin/main").unwrap();
        assert!(!s.local_branch);
        assert_eq!(s.upstream, None);
        assert_eq!(s.remote.as_deref(), Some("origin"));
    }

    #[test]
    fn remote_name_with_slash_matches_longest() {
        let repo = TempRepo::new();
        let bare = repo.sandbox.join("ab.git");
        git_at(
            &repo.sandbox,
            &[
                "clone",
                "-q",
                "--bare",
                repo.path.to_str().unwrap(),
                "ab.git",
            ],
        );
        // `git remote add` refuses a name nested in another; the config does not.
        for name in ["a", "a/b"] {
            repo.git(&[
                "config",
                &format!("remote.{name}.url"),
                bare.to_str().unwrap(),
            ]);
            repo.git(&[
                "config",
                &format!("remote.{name}.fetch"),
                &format!("+refs/heads/*:refs/remotes/{name}/*"),
            ]);
        }
        repo.git(&["fetch", "-q", "a/b"]);
        let s = ref_standing_at(&repo.path, "a/b/main").unwrap();
        assert_eq!(s.remote.as_deref(), Some("a/b"));
    }

    #[test]
    fn linked_worktree_counts_from_its_own_head() {
        let repo = TempRepo::new();
        repo.commit("m1", "x", "m1");
        let dir = repo.sandbox.join("wt");
        repo.git(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "wt",
            dir.to_str().unwrap(),
            "main~1",
        ]);
        git_at(&dir, &["config", "user.name", "Test"]);
        git_at(&dir, &["config", "user.email", "test@example.com"]);
        std::fs::write(dir.join("w1"), "x").unwrap();
        git_at(&dir, &["add", "-A"]);
        git_at(&dir, &["commit", "-q", "-m", "w1"]);
        let s = ref_standing_at(&dir, "main").unwrap();
        assert_eq!((s.behind, s.ahead), (1, 1));
    }

    #[test]
    fn unborn_head_counts_behind_only() {
        let repo = TempRepo::new();
        repo.commit("m1", "x", "m1");
        repo.git(&["checkout", "-q", "--orphan", "fresh"]);
        repo.git(&["rm", "-rf", "-q", "."]);
        let s = ref_standing_at(&repo.path, "main").unwrap();
        assert_eq!(s.head_oid, None);
        assert_eq!((s.behind, s.ahead), (2, 0));
    }

    #[test]
    fn refuses_option_like_and_empty_refs() {
        let repo = TempRepo::new();
        // `-HEAD` would otherwise resolve to nothing, but `HEAD` would: the
        // refusal must come from the shape check, not from git.
        for bad in ["--all", "", "a\nb", "-HEAD"] {
            assert_eq!(
                ref_standing_at(&repo.path, bad),
                Err("invalid ref".to_string()),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn branch_wins_over_same_named_tag() {
        let repo = TempRepo::new();
        let first = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["branch", "dup"]);
        repo.git(&["tag", "dup"]);
        repo.commit("m1", "x", "m1");
        repo.git(&["checkout", "-q", "dup"]);
        repo.commit("d1", "x", "d1");
        let branch_oid = repo.git(&["rev-parse", "refs/heads/dup"]);
        repo.git(&["checkout", "-q", "main"]);
        let s = ref_standing_at(&repo.path, "dup").unwrap();
        assert!(s.local_branch);
        assert_eq!(s.oid, branch_oid);
        assert_ne!(s.oid, first);
    }

    #[test]
    fn unknown_ref_is_refused() {
        let repo = TempRepo::new();
        let err = ref_standing_at(&repo.path, "nope").unwrap_err();
        assert!(err.starts_with("unknown ref: nope"), "{err}");
    }
}
