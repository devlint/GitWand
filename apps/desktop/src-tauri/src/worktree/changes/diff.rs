//! v4 Files mode — one file's diff since the task started: the working tree
//! against the merge-base, so committed and unsaved edits show as one patch.

use super::{git_run, git_try, restored_base_file};
use crate::commands::read::{repo_relative_path, truncate_diff_output};
use crate::git::{git_cmd, parse::parse_diff_hunks, safe_repo_path, PATCH_CONFIG, PATCH_FLAGS};
use crate::types::GitDiff;
use std::path::Path;

/// A full object id (SHA-1 or SHA-256). Anything else could be read by git as
/// an option or a revision expression.
fn is_object_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `path` checked against the repo and cleaned to what git is handed.
fn guarded_rel(root: &Path, cwd: &str, path: &str) -> Result<String, String> {
    if path.ends_with('/') {
        return Err(format!("{path} is a directory, it has no diff"));
    }
    let guarded = safe_repo_path(cwd, path)?;
    if guarded == root {
        return Err("path must not be the repository root".to_string());
    }
    Ok(repo_relative_path(cwd, root, path, &guarded))
}

/// What the header lines of a patch say that the hunk parser does not: a
/// deletion, a rename, a binary change. Stops at the first hunk.
#[derive(Default)]
struct PatchHeader {
    deleted: bool,
    renamed: bool,
    binary: bool,
}

fn scan_header(patch: &str) -> PatchHeader {
    let mut h = PatchHeader::default();
    for line in patch.lines() {
        if line.starts_with("@@") {
            break;
        }
        if line.starts_with("deleted file mode") {
            h.deleted = true;
        } else if line.starts_with("rename from ") {
            h.renamed = true;
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            h.binary = true;
        }
    }
    h
}

/// The diff of `path` between `merge_base` and the working tree (committed
/// and unsaved edits together). `old_path` is where the file came from when
/// the list reported a rename. A file git does not track has no blob at the
/// merge-base: it is shown as a whole-file addition.
pub(crate) fn task_file_diff_at(
    root: &Path,
    path: &str,
    merge_base: &str,
    old_path: Option<&str>,
) -> Result<GitDiff, String> {
    if !is_object_id(merge_base) {
        return Err("invalid merge base: expected a full object id".to_string());
    }
    let cwd = root.to_string_lossy();
    let root = root
        .canonicalize()
        .map_err(|e| format!("cwd does not resolve: {e}"))?;
    let git_path = guarded_rel(&root, &cwd, path)?;
    let git_old = old_path.map(|p| guarded_rel(&root, &cwd, p)).transpose()?;

    // Untracked: on disk but not in the index. A file gone from both (a
    // committed file the task deleted) is a deletion, diffed against the blob.
    let untracked = root.join(&git_path).symlink_metadata().is_ok()
        && git_try(&root, &["ls-files", "--error-unmatch", "--", &git_path])?.is_none();
    // Deleted by a task commit, then recreated: the list shows it against its
    // blob at the merge-base, so the diff does too. The temp file only names
    // the old side; hunks carry no paths.
    let restored = untracked
        && git_try(
            &root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{merge_base}:{git_path}"),
            ],
        )?
        .is_some();
    let base_file = if restored {
        restored_base_file(&root, merge_base, &git_path)?
    } else {
        None
    };
    let raw: Vec<u8> = if restored {
        match &base_file {
            // `--no-index` exits 1 when the files differ: only stdout matters.
            Some((_dir, tmp)) => {
                git_cmd()
                    .args(PATCH_CONFIG)
                    .args(["diff", "--no-index", "--no-textconv"])
                    .args(PATCH_FLAGS)
                    .arg("--")
                    .arg(tmp)
                    .arg(&git_path)
                    .current_dir(&root)
                    .output()
                    .map_err(|e| format!("git diff: {e}"))?
                    .stdout
            }
            // Same content as at the merge-base: nothing changed.
            None => Vec::new(),
        }
    } else if untracked {
        // `--no-index` exits 1 when the files differ: only stdout matters.
        git_cmd()
            .args(PATCH_CONFIG)
            .args(["diff", "--no-index", "--no-textconv"])
            .args(PATCH_FLAGS)
            .args(["--", "/dev/null", &git_path])
            .current_dir(&root)
            .output()
            .map_err(|e| format!("git diff: {e}"))?
            .stdout
    } else {
        let mut args: Vec<&str> = PATCH_CONFIG.to_vec();
        args.extend(["diff", "-M", "--no-textconv"]);
        args.extend(PATCH_FLAGS);
        args.extend([merge_base, "--"]);
        if let Some(old) = git_old.as_deref() {
            args.push(old);
        }
        args.push(&git_path);
        git_run(&root, &args)?
    };

    let (kept, truncated_from_bytes) = truncate_diff_output(&raw);
    let patch = String::from_utf8_lossy(kept);
    let (hunks, parsed_status) = parse_diff_hunks(&patch);
    let header = scan_header(&patch);
    let (status, old_path) = if header.renamed {
        ("renamed".to_string(), git_old)
    } else if header.deleted {
        ("deleted".to_string(), None)
    } else if restored {
        ("modified".to_string(), None)
    } else if let Some(s) = parsed_status {
        (s, None)
    } else {
        ("modified".to_string(), None)
    };

    Ok(GitDiff {
        path: path.to_string(),
        hunks,
        status: Some(status),
        old_path,
        truncated_from_bytes,
        is_directory: None,
        new_files: None,
        nested_repo: None,
        binary: header.binary.then_some(true),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::DIFF_TRUNCATE_BYTES;
    use crate::worktree::test_support::TempRepo;

    /// A repo whose `main` holds `f.txt` and a task branch cut from it.
    /// Returns the repo and the merge-base (the fork point).
    fn task_repo() -> (TempRepo, String) {
        let repo = TempRepo::new();
        repo.commit("f.txt", "one\ntwo\nthree\n", "f");
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        (repo, mb)
    }

    fn diff(repo: &TempRepo, mb: &str, path: &str) -> GitDiff {
        task_file_diff_at(&repo.path, path, mb, None).unwrap()
    }

    fn lines_of(d: &GitDiff, kind: &str) -> Vec<String> {
        d.hunks
            .iter()
            .flat_map(|h| &h.lines)
            .filter(|l| l.r#type == kind)
            .map(|l| l.content.clone())
            .collect()
    }

    #[test]
    fn diff_of_committed_only_file() {
        let (repo, mb) = task_repo();
        repo.commit("f.txt", "one\nTWO\nthree\n", "edit");
        let d = diff(&repo, &mb, "f.txt");
        assert_eq!(lines_of(&d, "add"), vec!["TWO"]);
        assert_eq!(lines_of(&d, "delete"), vec!["two"]);
        assert_eq!(d.path, "f.txt");
    }

    #[test]
    fn diff_of_uncommitted_only_file() {
        let (repo, mb) = task_repo();
        repo.write("f.txt", "one\ntwo\nthree\nfour\n");
        let d = diff(&repo, &mb, "f.txt");
        assert_eq!(lines_of(&d, "add"), vec!["four"]);
        assert!(lines_of(&d, "delete").is_empty());
    }

    #[test]
    fn diff_mixes_commits_and_working_tree() {
        let (repo, mb) = task_repo();
        let tail: String = (4..=20).map(|i| format!("{i}\n")).collect();
        repo.commit("f.txt", &format!("one\ntwo\nthree\n{tail}"), "commit");
        repo.write("f.txt", &format!("one\ntwo\nthree\n{tail}unsaved\n"));
        let d = diff(&repo, &mb, "f.txt");
        let added = lines_of(&d, "add");
        assert!(added.contains(&"4".to_string()), "{added:?}");
        assert!(added.contains(&"unsaved".to_string()), "{added:?}");
    }

    #[test]
    fn renamed_file_diff_has_old_path() {
        let repo = TempRepo::new();
        let body: String = (0..20).map(|i| format!("line {i}\n")).collect();
        repo.commit("a", &body, "a");
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["mv", "a", "b"]);
        repo.write("b", &format!("{body}extra\n"));
        let d = task_file_diff_at(&repo.path, "b", &mb, Some("a")).unwrap();
        assert_eq!(d.status.as_deref(), Some("renamed"));
        assert_eq!(d.old_path.as_deref(), Some("a"));
        assert_eq!(lines_of(&d, "add"), vec!["extra"]);
    }

    #[test]
    fn deleted_file_diff_is_all_removals() {
        let (repo, mb) = task_repo();
        repo.git(&["rm", "-q", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "drop"]);
        let d = diff(&repo, &mb, "f.txt");
        assert_eq!(d.status.as_deref(), Some("deleted"));
        assert_eq!(lines_of(&d, "delete"), vec!["one", "two", "three"]);
        assert!(lines_of(&d, "add").is_empty());
    }

    #[test]
    fn untracked_file_is_whole_file_addition() {
        let (repo, mb) = task_repo();
        repo.write("new.txt", "x\ny\n");
        let d = diff(&repo, &mb, "new.txt");
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(lines_of(&d, "add"), vec!["x", "y"]);
        assert_eq!(d.path, "new.txt");
    }

    #[test]
    fn path_outside_repo_is_refused() {
        let (repo, mb) = task_repo();
        assert!(task_file_diff_at(&repo.path, "../x", &mb, None).is_err());
        assert!(task_file_diff_at(&repo.path, "f.txt", &mb, Some("../x")).is_err());
        assert!(task_file_diff_at(&repo.path, ".", &mb, None).is_err());
    }

    #[test]
    fn non_hex_merge_base_is_refused() {
        let (repo, _mb) = task_repo();
        for bad in ["HEAD; rm", "HEAD", "--output=x", "abc", ""] {
            let e = task_file_diff_at(&repo.path, "f.txt", bad, None).unwrap_err();
            assert!(e.contains("merge base"), "{bad:?}: {e}");
        }
    }

    #[test]
    fn binary_file_is_flagged() {
        let (repo, mb) = task_repo();
        std::fs::write(repo.path.join("b.bin"), [0u8, 1, 2, 0, 3]).unwrap();
        repo.git(&["add", "b.bin"]);
        let d = diff(&repo, &mb, "b.bin");
        assert_eq!(d.binary, Some(true));
        assert!(d.hunks.is_empty());
    }

    #[test]
    fn large_diff_is_truncated() {
        let (repo, mb) = task_repo();
        let big = "0123456789abcdef\n".repeat(DIFF_TRUNCATE_BYTES / 16 + 1000);
        repo.commit("big.txt", &big, "big");
        let d = diff(&repo, &mb, "big.txt");
        assert!(d.truncated_from_bytes.unwrap() > DIFF_TRUNCATE_BYTES as u64);
        // And an untracked one, through the --no-index path.
        repo.write("big2.txt", &big);
        let d = diff(&repo, &mb, "big2.txt");
        assert!(d.truncated_from_bytes.is_some());
    }

    #[test]
    fn awkward_paths_and_directories() {
        let (repo, mb) = task_repo();
        repo.commit("dir with space/é \"q\".txt", "a\n", "odd");
        repo.write("dir with space/é \"q\".txt", "a\nb\n");
        repo.write("dir with space/new é.txt", "n\n");
        let d = diff(&repo, &mb, "dir with space/é \"q\".txt");
        assert_eq!(lines_of(&d, "add"), vec!["a", "b"]);
        let d = diff(&repo, &mb, "dir with space/new é.txt");
        assert_eq!(lines_of(&d, "add"), vec!["n"]);
        let e = task_file_diff_at(&repo.path, "dir with space/", &mb, None).unwrap_err();
        assert!(e.contains("directory"), "{e}");
    }

    #[test]
    fn deleted_then_restored_diff_is_against_base() {
        let (repo, mb) = task_repo();
        repo.git(&["rm", "-q", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "drop"]);
        repo.write("f.txt", "one\nTWO\nthree\nfour\n");
        let d = diff(&repo, &mb, "f.txt");
        assert_eq!(d.status.as_deref(), Some("modified"));
        assert_eq!(lines_of(&d, "add"), vec!["TWO", "four"]);
        assert_eq!(lines_of(&d, "delete"), vec!["two"]);
        // Same numbers as the row the list shows for it.
        let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
        let row = c.files.iter().find(|f| f.path == "f.txt").unwrap();
        assert_eq!(row.status, "M");
        assert_eq!(
            (row.additions as usize, row.deletions as usize),
            (lines_of(&d, "add").len(), lines_of(&d, "delete").len())
        );
        // Restored identically: nothing to show.
        repo.write("f.txt", "one\ntwo\nthree\n");
        assert!(diff(&repo, &mb, "f.txt").hunks.is_empty());
    }
}
