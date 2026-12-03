//! v4 Files mode — what a task has changed since it left its target branch.
//!
//! Two questions, answered read-only: which branch is the task's target
//! (`resolve_target`), and which files differ from the merge-base with it,
//! committed or not (`task_changes_at`). When either cannot be answered the
//! list falls back to the uncommitted changes and says why, so it never
//! claims "no changes" for a file that did change.

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Rows beyond this are dropped and `truncated` is set.
const MAX_FILES: usize = 5000;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum TargetSource {
    StackParent,
    CreatedFrom,
    DefaultBranch,
    Upstream,
    /// Part of the wire contract (`"none"`); the front reads it, Rust never builds it.
    #[allow(dead_code)]
    None,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskTarget {
    #[serde(rename = "ref")]
    pub(crate) ref_name: String,
    pub(crate) source: TargetSource,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskChangedFile {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    /// `A`, `M`, `D`, `R` or `T`.
    pub(crate) status: String,
    pub(crate) additions: u32,
    pub(crate) deletions: u32,
    pub(crate) binary: bool,
    pub(crate) uncommitted: bool,
    pub(crate) conflicted: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskChanges {
    pub(crate) target: Option<TaskTarget>,
    pub(crate) merge_base: Option<String>,
    pub(crate) files: Vec<TaskChangedFile>,
    pub(crate) truncated: bool,
    pub(crate) uncommitted_only: bool,
    /// `no-target`, `detached` or `no-merge-base`, when `uncommitted_only`.
    pub(crate) reason: Option<String>,
}

fn git_raw(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(root)
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn git_ok(root: &Path, args: &[&str]) -> Option<String> {
    let text = String::from_utf8_lossy(&git_raw(root, args)?)
        .trim()
        .to_string();
    (!text.is_empty()).then_some(text)
}

fn current_branch(root: &Path) -> Option<String> {
    git_ok(root, &["symbolic-ref", "--short", "-q", "HEAD"])
}

fn commit_of(root: &Path, rev: &str) -> Option<String> {
    if rev.is_empty() || rev.starts_with('-') {
        return None;
    }
    git_ok(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{commit}}"),
        ],
    )
}

fn ref_exists(root: &Path, full: &str) -> bool {
    git_raw(root, &["show-ref", "--verify", "--quiet", full]).is_some()
}

/// The repository's default branch as a ref usable here: the local branch
/// when there is one, else its remote-tracking ref. `origin/HEAD`'s target,
/// else `main`, else `master`.
fn default_branch_ref(root: &Path) -> Option<String> {
    let from_head = git_ok(root, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
        .and_then(|t| t.strip_prefix("refs/remotes/origin/").map(str::to_string))
        .filter(|n| !n.is_empty());
    let names = from_head
        .into_iter()
        .chain(["main", "master"].map(str::to_string));
    for name in names {
        if ref_exists(root, &format!("refs/heads/{name}")) {
            return Some(name);
        }
        if ref_exists(root, &format!("refs/remotes/origin/{name}")) {
            return Some(format!("origin/{name}"));
        }
    }
    None
}

fn upstream_of(root: &Path) -> Option<String> {
    git_ok(
        root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )
    .filter(|u| commit_of(root, u).is_some())
}

/// The branch the task is compared with, and the rule that chose it. `None`
/// when no rule yields an existing ref.
pub(crate) fn resolve_target(root: &Path) -> Result<Option<TaskTarget>, String> {
    let branch = current_branch(root);
    let config = |key: &str| {
        branch
            .as_deref()
            .and_then(|b| git_ok(root, &["config", "--get", &format!("branch.{b}.{key}")]))
    };
    let candidates = [
        (TargetSource::StackParent, config("gitwandParent")),
        (TargetSource::CreatedFrom, config("gitwandSource")),
        (TargetSource::DefaultBranch, default_branch_ref(root)),
    ];
    for (source, name) in candidates {
        let Some(name) = name else { continue };
        if commit_of(root, &name).is_none() {
            continue;
        }
        if branch.as_deref() == Some(name.as_str()) {
            // The task is on its own target (the main checkout on `main`):
            // what is not pushed yet is what it changed.
            return Ok(upstream_of(root).map(|u| TaskTarget {
                ref_name: u,
                source: TargetSource::Upstream,
            }));
        }
        return Ok(Some(TaskTarget {
            ref_name: name,
            source,
        }));
    }
    Ok(upstream_of(root).map(|u| TaskTarget {
        ref_name: u,
        source: TargetSource::Upstream,
    }))
}

/// One `git status --porcelain=v2` entry.
struct StatusEntry {
    path: String,
    old_path: Option<String>,
    /// `X` and `Y` of the entry; `?` for untracked.
    x: char,
    y: char,
    conflicted: bool,
}

fn parse_status(raw: &[u8]) -> Vec<StatusEntry> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = Vec::new();
    while let Some(tok) = tokens.next() {
        let kind = tok.chars().next();
        let xy = |t: &str| {
            let mut it = t.split(' ').nth(1).unwrap_or("..").chars();
            (it.next().unwrap_or('.'), it.next().unwrap_or('.'))
        };
        match kind {
            Some('1') => {
                let (x, y) = xy(tok);
                if let Some(path) = tok.splitn(9, ' ').nth(8) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x,
                        y,
                        conflicted: false,
                    });
                }
            }
            Some('2') => {
                let (x, y) = xy(tok);
                let old = tokens.next().map(str::to_string);
                if let Some(path) = tok.splitn(10, ' ').nth(9) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: old,
                        x,
                        y,
                        conflicted: false,
                    });
                }
            }
            Some('u') => {
                let (x, y) = xy(tok);
                if let Some(path) = tok.splitn(11, ' ').nth(10) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x,
                        y,
                        conflicted: true,
                    });
                }
            }
            Some('?') => {
                if let Some(path) = tok.strip_prefix("? ") {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x: '?',
                        y: '?',
                        conflicted: false,
                    });
                }
            }
            _ => {}
        }
    }
    out
}

/// The status letter of a status entry, relative to `HEAD`.
fn status_letter(e: &StatusEntry) -> &'static str {
    match (e.x, e.y) {
        ('?', _) | ('A', _) | ('.', 'A') => "A",
        ('D', _) | (_, 'D') => "D",
        ('R', _) | (_, 'R') => "R",
        ('T', _) | (_, 'T') => "T",
        _ => "M",
    }
}

#[derive(Default, Clone, Copy)]
struct Counts {
    additions: u32,
    deletions: u32,
    binary: bool,
}

/// `git diff -z --numstat` output: path -> counts. A rename is keyed by its
/// new path.
fn parse_numstat(raw: &[u8]) -> BTreeMap<String, Counts> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = BTreeMap::new();
    while let Some(tok) = tokens.next() {
        let mut parts = tok.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let path = if p.is_empty() {
            let _old = tokens.next();
            tokens.next().unwrap_or("").to_string()
        } else {
            p.to_string()
        };
        let binary = a == "-" && d == "-";
        out.insert(
            path,
            Counts {
                additions: a.parse().unwrap_or(0),
                deletions: d.parse().unwrap_or(0),
                binary,
            },
        );
    }
    out
}

/// `git diff -M -z --name-status` output: (status, path, old path).
fn parse_name_status(raw: &[u8]) -> Vec<(String, String, Option<String>)> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = Vec::new();
    while let Some(st) = tokens.next() {
        let Some(first) = st.chars().next() else {
            continue;
        };
        if first == 'R' || first == 'C' {
            let old = tokens.next().unwrap_or("").to_string();
            let new = tokens.next().unwrap_or("").to_string();
            out.push(("R".to_string(), new, Some(old)));
        } else if let Some(path) = tokens.next() {
            let letter = match first {
                'A' | 'D' | 'T' => first,
                _ => 'M',
            };
            out.push((letter.to_string(), path.to_string(), None));
        }
    }
    out
}

/// Untracked files above this size are listed with 0 lines.
const MAX_COUNT_BYTES: u64 = 5 * 1024 * 1024;

/// Lines of an untracked file as `git diff` would count them: every line is
/// an addition. A NUL byte in the first 8000 bytes (git's own test) makes it
/// binary. Not a regular file, unreadable or over 5 MiB: 0.
fn count_untracked(root: &Path, rel: &str) -> Counts {
    let path = root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Counts::default();
    };
    if !meta.is_file() || meta.len() > MAX_COUNT_BYTES {
        return Counts::default();
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return Counts::default();
    };
    if bytes[..bytes.len().min(8000)].contains(&0) {
        return Counts {
            binary: true,
            ..Counts::default()
        };
    }
    let newlines = bytes.iter().filter(|b| **b == b'\n').count();
    let unterminated = bytes.last().is_some_and(|b| *b != b'\n');
    Counts {
        additions: (newlines + usize::from(unterminated)) as u32,
        ..Counts::default()
    }
}

fn uncommitted_only(
    target: Option<TaskTarget>,
    merge_base: Option<String>,
    reason: &str,
    root: &Path,
) -> Result<TaskChanges, String> {
    let status = git_raw(
        root,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
        ],
    )
    .ok_or("git status failed")?;
    let entries = parse_status(&status);
    let counts = if commit_of(root, "HEAD").is_some() {
        git_raw(root, &["diff", "-M", "-z", "--numstat", "HEAD"])
            .map(|o| parse_numstat(&o))
            .unwrap_or_default()
    } else {
        BTreeMap::new()
    };
    let files = entries
        .iter()
        .map(|e| {
            let c = if e.x == '?' {
                count_untracked(root, &e.path)
            } else {
                counts.get(&e.path).copied().unwrap_or_default()
            };
            TaskChangedFile {
                path: e.path.clone(),
                old_path: e.old_path.clone(),
                status: if e.conflicted {
                    "M".to_string()
                } else {
                    status_letter(e).to_string()
                },
                additions: c.additions,
                deletions: c.deletions,
                binary: c.binary,
                uncommitted: true,
                conflicted: e.conflicted,
            }
        })
        .collect();
    Ok(finish(
        target,
        merge_base,
        files,
        Some(reason.to_string()),
        true,
    ))
}

fn finish(
    target: Option<TaskTarget>,
    merge_base: Option<String>,
    mut files: Vec<TaskChangedFile>,
    reason: Option<String>,
    uncommitted_only: bool,
) -> TaskChanges {
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let truncated = files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    TaskChanges {
        target,
        merge_base,
        files,
        truncated,
        uncommitted_only,
        reason,
    }
}

/// Every file the task changed since the merge-base with its target, the
/// uncommitted ones marked; the uncommitted changes alone, with the reason,
/// when no target or merge-base can be found.
pub(crate) fn task_changes_at(root: &Path) -> Result<TaskChanges, String> {
    if commit_of(root, "HEAD").is_none() {
        return uncommitted_only(None, None, "no-target", root);
    }
    if current_branch(root).is_none() {
        return uncommitted_only(None, None, "detached", root);
    }
    let Some(target) = resolve_target(root)? else {
        return uncommitted_only(None, None, "no-target", root);
    };
    let Some(base) = commit_of(root, &target.ref_name)
        .and_then(|_| git_ok(root, &["merge-base", "HEAD", &target.ref_name]))
    else {
        return uncommitted_only(Some(target), None, "no-merge-base", root);
    };

    let name_status =
        git_raw(root, &["diff", "-M", "-z", "--name-status", &base]).ok_or("git diff failed")?;
    let numstat =
        git_raw(root, &["diff", "-M", "-z", "--numstat", &base]).ok_or("git diff failed")?;
    let status = git_raw(
        root,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
        ],
    )
    .ok_or("git status failed")?;

    let counts = parse_numstat(&numstat);
    let entries = parse_status(&status);
    let dirty: BTreeSet<&str> = entries.iter().map(|e| e.path.as_str()).collect();
    let conflicted: BTreeSet<&str> = entries
        .iter()
        .filter(|e| e.conflicted)
        .map(|e| e.path.as_str())
        .collect();

    let mut rows: BTreeMap<String, TaskChangedFile> = BTreeMap::new();
    let mut add =
        |path: String, old_path: Option<String>, st: String, c: Counts, dirty_now: bool| {
            let conflicted = conflicted.contains(path.as_str());
            rows.entry(path.clone()).or_insert(TaskChangedFile {
                path,
                old_path,
                status: st,
                additions: c.additions,
                deletions: c.deletions,
                binary: c.binary,
                uncommitted: dirty_now,
                conflicted,
            });
        };
    for (st, path, old) in parse_name_status(&name_status) {
        let c = counts.get(&path).copied().unwrap_or_default();
        let d = dirty.contains(path.as_str()) || old.as_deref().is_some_and(|o| dirty.contains(o));
        add(path, old, st, c, d);
    }
    // Untracked files are not in the diff; an unmerged path may be missing.
    for e in &entries {
        if e.x == '?' || e.conflicted {
            let st = if e.conflicted { "M" } else { "A" };
            let c = if e.x == '?' {
                count_untracked(root, &e.path)
            } else {
                Counts::default()
            };
            add(e.path.clone(), None, st.to_string(), c, true);
        }
    }
    Ok(finish(
        Some(target),
        Some(base),
        rows.into_values().collect(),
        None,
        false,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    fn on_branch(repo: &TempRepo, name: &str) {
        repo.git(&["checkout", "-q", "-b", name]);
    }

    fn target(repo: &TempRepo) -> Option<(String, TargetSource)> {
        resolve_target(&repo.path)
            .unwrap()
            .map(|t| (t.ref_name, t.source))
    }

    fn row<'a>(c: &'a TaskChanges, path: &str) -> &'a TaskChangedFile {
        c.files
            .iter()
            .find(|f| f.path == path)
            .unwrap_or_else(|| panic!("{path} not listed in {:?}", c.files))
    }

    #[test]
    fn target_prefers_stack_parent_then_source_then_default() {
        let repo = TempRepo::new();
        repo.git(&["branch", "parent"]);
        repo.git(&["branch", "origin-ish"]);
        on_branch(&repo, "task");
        assert_eq!(
            target(&repo),
            Some(("main".into(), TargetSource::DefaultBranch))
        );
        repo.git(&["config", "branch.task.gitwandSource", "origin-ish"]);
        assert_eq!(
            target(&repo),
            Some(("origin-ish".into(), TargetSource::CreatedFrom))
        );
        repo.git(&["config", "branch.task.gitwandParent", "parent"]);
        assert_eq!(
            target(&repo),
            Some(("parent".into(), TargetSource::StackParent))
        );
    }

    #[test]
    fn default_branch_from_origin_head_else_main_else_master() {
        // origin/HEAD names `trunk`, which wins over main.
        let repo = TempRepo::new();
        repo.git(&["branch", "trunk"]);
        repo.add_bare_origin();
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["update-ref", "refs/remotes/origin/trunk", "main"]);
        repo.git(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
        ]);
        on_branch(&repo, "task");
        assert_eq!(default_branch_ref(&repo.path), Some("trunk".into()));

        // No origin/HEAD: main.
        let repo = TempRepo::new();
        assert_eq!(default_branch_ref(&repo.path), Some("main".into()));

        // No main: master.
        let repo = TempRepo::new();
        repo.git(&["branch", "-m", "main", "master"]);
        assert_eq!(default_branch_ref(&repo.path), Some("master".into()));

        // Only a remote-tracking branch: its remote ref.
        let repo = TempRepo::new();
        repo.add_bare_origin();
        on_branch(&repo, "task");
        repo.git(&["branch", "-D", "main"]);
        assert_eq!(default_branch_ref(&repo.path), Some("origin/main".into()));
    }

    #[test]
    fn target_equal_to_branch_uses_upstream() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "--set-upstream-to=origin/main", "main"]);
        assert_eq!(
            target(&repo),
            Some(("origin/main".into(), TargetSource::Upstream))
        );
        // No upstream: nothing to compare with.
        repo.git(&["branch", "--unset-upstream", "main"]);
        assert_eq!(target(&repo), None);
    }

    #[test]
    fn missing_target_ref_falls_through() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        repo.git(&["config", "branch.task.gitwandSource", "gone"]);
        repo.git(&["config", "branch.task.gitwandParent", "also-gone"]);
        assert_eq!(
            target(&repo),
            Some(("main".into(), TargetSource::DefaultBranch))
        );
    }

    #[test]
    fn detached_head_is_uncommitted_only() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "--detach"]);
        repo.write("new.txt", "x\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("detached"));
        assert!(c.target.is_none());
        assert_eq!(row(&c, "new.txt").status, "A");
    }

    #[test]
    fn unrelated_histories_are_uncommitted_only() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "--orphan", "other"]);
        repo.git(&["rm", "-rfq", "."]);
        repo.commit("o.txt", "o\n", "orphan");
        repo.write("dirty.txt", "d\n");
        repo.git(&["config", "branch.other.gitwandSource", "main"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("no-merge-base"));
        assert_eq!(c.target.as_ref().map(|t| t.ref_name.as_str()), Some("main"));
        assert!(c.merge_base.is_none());
        assert_eq!(c.files.len(), 1);
        assert_eq!(c.files[0].path, "dirty.txt");
    }

    #[test]
    fn no_target_is_uncommitted_only() {
        let repo = TempRepo::new();
        // On main with no upstream: nothing to compare with.
        repo.write("dirty.txt", "d\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.reason.as_deref(), Some("no-target"));
        assert_eq!(c.files.len(), 1);
    }

    #[test]
    fn lists_committed_staged_unstaged_untracked_deleted() {
        let repo = TempRepo::new();
        repo.commit("staged.txt", "1\n", "base");
        repo.commit("unstaged.txt", "1\n", "base");
        repo.commit("gone.txt", "1\n", "base");
        on_branch(&repo, "task");
        repo.commit("committed.txt", "a\nb\n", "work");
        repo.write("staged.txt", "1\n2\n");
        repo.git(&["add", "staged.txt"]);
        repo.write("unstaged.txt", "1\n2\n3\n");
        std::fs::remove_file(repo.path.join("gone.txt")).unwrap();
        repo.write("untracked.txt", "u\n");

        let c = task_changes_at(&repo.path).unwrap();
        assert!(!c.uncommitted_only);
        assert_eq!(
            c.target,
            Some(TaskTarget {
                ref_name: "main".into(),
                source: TargetSource::DefaultBranch
            })
        );
        assert_eq!(c.merge_base, Some(repo.git(&["rev-parse", "main"])));
        let paths: Vec<_> = c.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "committed.txt",
                "gone.txt",
                "staged.txt",
                "unstaged.txt",
                "untracked.txt"
            ]
        );
        let committed = row(&c, "committed.txt");
        assert_eq!(
            (
                committed.status.as_str(),
                committed.uncommitted,
                committed.additions
            ),
            ("A", false, 2)
        );
        assert_eq!(row(&c, "staged.txt").status, "M");
        assert!(row(&c, "staged.txt").uncommitted);
        assert_eq!(row(&c, "staged.txt").additions, 1);
        assert!(row(&c, "unstaged.txt").uncommitted);
        assert_eq!(row(&c, "unstaged.txt").additions, 2);
        let gone = row(&c, "gone.txt");
        assert_eq!((gone.status.as_str(), gone.uncommitted), ("D", true));
        let untracked = row(&c, "untracked.txt");
        assert_eq!(
            (untracked.status.as_str(), untracked.uncommitted),
            ("A", true)
        );
    }

    #[test]
    fn rename_is_one_row_with_old_path() {
        let repo = TempRepo::new();
        repo.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "a");
        on_branch(&repo, "task");
        repo.git(&["mv", "a.txt", "b.txt"]);
        repo.write("b.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "rename"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.files.len(), 1, "{:?}", c.files);
        let f = &c.files[0];
        assert_eq!(f.status, "R");
        assert_eq!(f.path, "b.txt");
        assert_eq!(f.old_path.as_deref(), Some("a.txt"));
        assert_eq!((f.additions, f.deletions), (1, 0));
    }

    #[test]
    fn binary_file_has_binary_flag_and_zero_counts() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        std::fs::write(repo.path.join("img.bin"), [0u8, 159, 146, 150, 0, 1, 2]).unwrap();
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "bin"]);
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "img.bin");
        assert!(f.binary);
        assert_eq!((f.additions, f.deletions), (0, 0));
    }

    #[test]
    fn conflicted_file_is_flagged() {
        let repo = TempRepo::new();
        repo.commit("c.txt", "base\n", "base");
        on_branch(&repo, "task");
        repo.commit("c.txt", "task\n", "task side");
        repo.git(&["checkout", "-q", "main"]);
        repo.commit("c.txt", "main\n", "main side");
        repo.git(&["checkout", "-q", "task"]);
        let out = std::process::Command::new(crate::git::git_binary())
            .args(["merge", "main"])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        assert!(!out.status.success(), "merge should conflict");
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "c.txt");
        assert!(f.conflicted);
        assert!(f.uncommitted);
        assert_eq!(c.files.iter().filter(|f| f.path == "c.txt").count(), 1);
    }

    #[test]
    fn odd_paths_survive() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        let mut names = vec!["sp ace.txt", "é.txt", "q\"uote.txt"];
        if cfg!(unix) {
            names.push("new\nline.txt");
        }
        for n in &names {
            repo.write(n, "x\n");
        }
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "odd"]);
        repo.write("untracked é.txt", "y\n");
        let c = task_changes_at(&repo.path).unwrap();
        for n in &names {
            assert!(
                c.files.iter().any(|f| f.path == *n),
                "{n:?} in {:?}",
                c.files
            );
        }
        assert!(c.files.iter().any(|f| f.path == "untracked é.txt"));
    }

    #[test]
    fn ignored_files_are_not_listed() {
        let repo = TempRepo::new();
        repo.commit(".gitignore", "*.log\n", "ignore");
        on_branch(&repo, "task");
        repo.write("debug.log", "noise\n");
        repo.write("real.txt", "x\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "debug.log"));
        assert!(c.files.iter().any(|f| f.path == "real.txt"));
    }

    #[test]
    fn list_is_capped_at_5000() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        let dir = repo.path.join("many");
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5001 {
            std::fs::write(dir.join(format!("f{i:05}.txt")), "x").unwrap();
        }
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.files.len(), 5000);
        assert!(c.truncated);
    }

    #[test]
    fn untracked_file_counts_its_lines() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        repo.write("three.txt", "a\nb\nc\n");
        repo.write("unterminated.txt", "a\nb");
        repo.write("empty.txt", "");
        std::fs::write(repo.path.join("bin.dat"), [1u8, 0, 2]).unwrap();
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "three.txt").additions, 3);
        assert_eq!(row(&c, "unterminated.txt").additions, 2);
        assert_eq!(row(&c, "empty.txt").additions, 0);
        let bin = row(&c, "bin.dat");
        assert!(bin.binary);
        assert_eq!((bin.additions, bin.deletions), (0, 0));
        assert_eq!(row(&c, "three.txt").deletions, 0);

        // Same in uncommitted-only mode.
        repo.git(&["checkout", "-q", "--detach"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(row(&c, "three.txt").additions, 3);
        assert!(row(&c, "bin.dat").binary);
    }
}
