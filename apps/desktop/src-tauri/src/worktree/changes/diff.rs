//! v4 Files mode — one file's diff since the task started: the working tree
//! against the merge-base, so committed and unsaved edits show as one patch.

use super::{base_mode, git_run, link_text, restored_base_file, write_private, PrivateTempDir};
use crate::commands::read::{repo_relative_path, truncate_diff_output};
use crate::git::{git_cmd, parse::parse_diff_hunks, safe_repo_path, PATCH_CONFIG, PATCH_FLAGS};
use crate::repo_registry::RepoDir;
use crate::types::GitDiff;
use std::ffi::OsStr;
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
/// deletion, an addition, a rename, a binary change. Hunk body lines always
/// start with `+`, `-`, ` ` or `\`, so scanning the whole patch cannot be
/// fooled by file content.
#[derive(Default)]
struct PatchHeader {
    deleted: bool,
    added: bool,
    renamed: bool,
    binary: bool,
}

fn scan_header(patch: &str) -> PatchHeader {
    let mut h = PatchHeader::default();
    for line in patch.lines() {
        if line.starts_with("deleted file mode") {
            h.deleted = true;
        } else if line.starts_with("new file mode") {
            h.added = true;
        } else if line.starts_with("rename from ") {
            h.renamed = true;
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            h.binary = true;
        }
    }
    h
}

/// `git diff --no-index <old> <new>` with the patch options pinned. Exit 1
/// means "they differ"; a failure (an unreadable path, a directory) is exit
/// 128, or exit 1 with nothing on stdout and a message on stderr.
fn no_index_diff(root: &Path, old: &OsStr, new: &OsStr) -> Result<Vec<u8>, String> {
    let out = git_cmd()
        .arg("--literal-pathspecs")
        .args(PATCH_CONFIG)
        .args(["diff", "--no-index", "--no-textconv"])
        .args(PATCH_FLAGS)
        .arg("--")
        .arg(old)
        .arg(new)
        .current_dir(root)
        .output()
        .map_err(|e| format!("git diff: {e}"))?;
    let failed = match out.status.code() {
        Some(0) => false,
        Some(1) => out.stdout.is_empty() && !out.stderr.is_empty(),
        _ => true,
    };
    if failed {
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

/// The diff of `path` between `merge_base` and the working tree (committed
/// and unsaved edits together). `old_path` is where the file came from when
/// the list reported a rename. A file git does not track has no blob at the
/// merge-base: it is shown as a whole-file addition.
pub(crate) fn task_file_diff_at(
    dir: &RepoDir,
    path: &str,
    merge_base: &str,
    old_path: Option<&str>,
) -> Result<GitDiff, String> {
    if !is_object_id(merge_base) {
        return Err("invalid merge base: expected a full object id".to_string());
    }
    let cwd = dir.as_str();
    let root = Path::new(cwd)
        .canonicalize()
        .map_err(|e| format!("cwd does not resolve: {e}"))?;
    let git_path = guarded_rel(&root, cwd, path)?;
    let git_old = old_path.map(|p| guarded_rel(&root, cwd, p)).transpose()?;

    // Untracked: on disk and listed by git status, so not ignored (an ignored
    // file the task untracked is a deletion in the list). A file gone from
    // both (a committed file the task deleted) is a deletion too, diffed
    // against the blob.
    let untracked = root.join(&git_path).symlink_metadata().is_ok()
        && !git_run(
            &root,
            &[
                "--literal-pathspecs",
                "ls-files",
                "-o",
                "--exclude-standard",
                "-z",
                "--",
                &git_path,
            ],
        )?
        .is_empty();
    if untracked {
        // Read from the disk, not from git: the rules of `read_file`.
        dir.file(path)?;
    }
    // Deleted by a task commit, then recreated: the list shows it against its
    // blob at the merge-base, so the diff does too. The temp file only names
    // the old side; hunks carry no paths.
    // A tree at the base (a directory the task removed, a file now at its
    // path) is not restored: the list is name-status, which lists blobs only,
    // and calls it an addition.
    let restored = untracked
        && matches!(
            base_mode(&root, merge_base, &git_path)?.as_str(),
            "100644" | "100755" | "120000" | "160000"
        );
    let base_file = if restored {
        restored_base_file(&root, merge_base, &git_path)?
    } else {
        None
    };
    let raw: Vec<u8> = if restored {
        match &base_file {
            // A gitlink at the base: nothing to compare, only a type change.
            Some(rb) if rb.opaque => Vec::new(),
            Some(rb) => no_index_diff(&root, rb.old.as_os_str(), &rb.new_side(&git_path))?,
            // Same content as at the merge-base: nothing changed.
            None => Vec::new(),
        }
    } else if untracked {
        let abs = root.join(&git_path);
        let is_link = abs
            .symlink_metadata()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if is_link {
            // `--no-index` follows a link (to a directory it fails): diff its
            // text, as a copy in a private temp dir.
            let bytes = link_text(&abs).map_err(|e| format!("read link {git_path}: {e}"))?;
            let dir = PrivateTempDir::new()?;
            let work = dir.0.join("work");
            write_private(&work, &bytes, &git_path, "working copy")?;
            no_index_diff(&root, OsStr::new("/dev/null"), work.as_os_str())?
        } else {
            no_index_diff(&root, OsStr::new("/dev/null"), OsStr::new(&git_path))?
        }
    } else {
        // Both paths when the list reported a rename. If git does not pair
        // them the output would carry the old file's section too: ask again
        // for the file alone.
        let tracked_diff = |specs: &[&str]| -> Result<Vec<u8>, String> {
            let mut args: Vec<&str> = vec!["--literal-pathspecs"];
            args.extend(PATCH_CONFIG);
            args.extend(["diff", "-M", "--no-textconv"]);
            args.extend(PATCH_FLAGS);
            args.extend([merge_base, "--"]);
            args.extend(specs);
            git_run(&root, &args)
        };
        match git_old.as_deref() {
            Some(old) => {
                let paired = tracked_diff(&[old, &git_path])?;
                if scan_header(&String::from_utf8_lossy(&paired)).renamed {
                    paired
                } else {
                    tracked_diff(&[&git_path])?
                }
            }
            None => tracked_diff(&[&git_path])?,
        }
    };

    let (kept, truncated_from_bytes) = truncate_diff_output(&raw);
    let patch = String::from_utf8_lossy(kept);
    let (hunks, parsed_status) = parse_diff_hunks(&patch);
    let header = scan_header(&patch);
    let (status, old_path) = if let Some(rb) = &base_file {
        // A restored path: the types are known, not read off the patch (a
        // link against a link is one `modified` section, a file against a
        // link a deletion and an addition). The list's `T` / `M` row.
        let s = if rb.typechange {
            "typechange"
        } else {
            "modified"
        };
        (s.to_string(), None)
    } else if header.deleted && header.added {
        // File to symlink or back: git prints a deletion and an addition of
        // the same path, both kept (old side first). The list's `T` row.
        ("typechange".to_string(), None)
    } else if header.renamed {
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
        task_file_diff_at(&RepoDir::opened_for_test(&repo.path), path, mb, None).unwrap()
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
        let d =
            task_file_diff_at(&RepoDir::opened_for_test(&repo.path), "b", &mb, Some("a")).unwrap();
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
        assert!(
            task_file_diff_at(&RepoDir::opened_for_test(&repo.path), "../x", &mb, None).is_err()
        );
        assert!(task_file_diff_at(
            &RepoDir::opened_for_test(&repo.path),
            "f.txt",
            &mb,
            Some("../x")
        )
        .is_err());
        assert!(task_file_diff_at(&RepoDir::opened_for_test(&repo.path), ".", &mb, None).is_err());
    }

    #[test]
    fn non_hex_merge_base_is_refused() {
        let (repo, _mb) = task_repo();
        for bad in ["HEAD; rm", "HEAD", "--output=x", "abc", ""] {
            let e = task_file_diff_at(&RepoDir::opened_for_test(&repo.path), "f.txt", bad, None)
                .unwrap_err();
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
        let e = task_file_diff_at(
            &RepoDir::opened_for_test(&repo.path),
            "dir with space/",
            &mb,
            None,
        )
        .unwrap_err();
        assert!(e.contains("directory"), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn restored_dangling_symlink_diff_is_against_base() {
        let (repo, _) = task_repo();
        std::os::unix::fs::symlink("missing", repo.path.join("l")).unwrap();
        repo.git(&["add", "l"]);
        repo.git(&["commit", "-q", "-m", "link"]);
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["rm", "-q", "l"]);
        repo.git(&["commit", "-q", "-m", "drop link"]);
        std::os::unix::fs::symlink("gone", repo.path.join("l")).unwrap();
        let d = diff(&repo, &mb, "l");
        assert_eq!(d.status.as_deref(), Some("modified"));
        assert_eq!(lines_of(&d, "delete"), vec!["missing"]);
        assert_eq!(lines_of(&d, "add"), vec!["gone"]);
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

    #[test]
    fn glob_characters_in_name_diff_only_that_file() {
        let (repo, _) = task_repo();
        repo.commit("[ab].txt", "x\n", "glob");
        repo.commit("a.txt", "x\n", "a");
        repo.commit("b.txt", "x\n", "b");
        let base = repo.git(&["rev-parse", "HEAD"]);
        for f in ["[ab].txt", "a.txt", "b.txt"] {
            repo.write(f, &format!("x\nchanged {f}\n"));
        }
        let d = diff(&repo, &base, "[ab].txt");
        assert_eq!(lines_of(&d, "add"), vec!["changed [ab].txt"]);
    }

    #[test]
    fn untracked_glob_name_is_detected_as_untracked() {
        let (repo, _) = task_repo();
        let mb = repo.commit("a.txt", "tracked\n", "a");
        repo.write("[ab].txt", "new\n");
        let d = diff(&repo, &mb, "[ab].txt");
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(lines_of(&d, "add"), vec!["new"]);
    }

    #[test]
    fn unpaired_old_path_falls_back_to_path_alone() {
        let (repo, _) = task_repo();
        let mb = repo.commit("old.txt", "completely\ndifferent\ncontent\nhere\n", "old");
        repo.git(&["rm", "-q", "old.txt"]);
        repo.write("new.txt", "nothing\nin\ncommon\nat all\n");
        repo.git(&["add", "new.txt"]);
        let d = task_file_diff_at(
            &RepoDir::opened_for_test(&repo.path),
            "new.txt",
            &mb,
            Some("old.txt"),
        )
        .unwrap();
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(
            lines_of(&d, "add"),
            vec!["nothing", "in", "common", "at all"]
        );
        assert!(lines_of(&d, "delete").is_empty());
        assert_eq!(d.old_path, None);
    }

    #[cfg(unix)]
    #[test]
    fn file_to_symlink_is_a_typechange() {
        let (repo, mb) = task_repo();
        repo.git(&["rm", "-q", "f.txt"]);
        std::os::unix::fs::symlink("README.md", repo.path.join("f.txt")).unwrap();
        repo.git(&["add", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "link"]);
        let d = diff(&repo, &mb, "f.txt");
        assert_eq!(d.status.as_deref(), Some("typechange"));
        assert_eq!(lines_of(&d, "delete"), vec!["one", "two", "three"]);
        assert_eq!(lines_of(&d, "add"), vec!["README.md"]);
        let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
        assert_eq!(
            c.files.iter().find(|f| f.path == "f.txt").unwrap().status,
            "T"
        );
    }

    #[test]
    fn untracked_directory_without_slash_is_an_error() {
        let (repo, mb) = task_repo();
        repo.write("dir/inner.txt", "x\n");
        let e =
            task_file_diff_at(&RepoDir::opened_for_test(&repo.path), "dir", &mb, None).unwrap_err();
        assert!(e.contains("git diff failed"), "{e}");
    }

    #[test]
    fn hostile_patch_config_does_not_change_the_diff() {
        let (repo, mb) = task_repo();
        repo.commit("f.txt", "one\nTWO\nthree\n", "edit");
        repo.write("f.txt", "one\nTWO\nthree\nfour\n");
        repo.write("é new.txt", "n\n");
        let clean = (diff(&repo, &mb, "f.txt"), diff(&repo, &mb, "é new.txt"));
        for (k, v) in crate::git::HOSTILE_PATCH_CONFIG {
            repo.git(&["config", k, v]);
        }
        repo.write(".gitattributes", "*.txt diff=upper\n");
        repo.git(&["config", "diff.upper.textconv", "tr a-z A-Z <"]);
        let hostile = (diff(&repo, &mb, "f.txt"), diff(&repo, &mb, "é new.txt"));
        assert_eq!(
            serde_json::to_value(&hostile).unwrap(),
            serde_json::to_value(&clean).unwrap()
        );
    }

    #[cfg(unix)]
    fn restored_typed(base: Option<&str>, back: Option<&str>) -> (TempRepo, String) {
        // `Some("-> t")`-style: a leading `>` marks a link to what follows.
        let put = |repo: &TempRepo, what: &str| match what.strip_prefix('>') {
            Some(t) => std::os::unix::fs::symlink(t, repo.path.join("f")).unwrap(),
            None => repo.write("f", what),
        };
        let repo = TempRepo::new();
        put(&repo, base.unwrap());
        repo.git(&["add", "f"]);
        repo.git(&["commit", "-q", "-m", "f"]);
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["rm", "-q", "f"]);
        repo.git(&["commit", "-q", "-m", "drop f"]);
        put(&repo, back.unwrap());
        (repo, mb)
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_to_link_is_modified_and_compares_links() {
        let (repo, mb) = restored_typed(Some(">a"), Some(">b"));
        let d = diff(&repo, &mb, "f");
        assert_eq!(d.status.as_deref(), Some("modified"));
        assert_eq!(lines_of(&d, "delete"), vec!["a"]);
        assert_eq!(lines_of(&d, "add"), vec!["b"]);
        // The patch itself: one section, both sides regular files holding the link texts.
        let rb = restored_base_file(&repo.path, &mb, "f").unwrap().unwrap();
        let raw = no_index_diff(&repo.path, rb.old.as_os_str(), &rb.new_side("f")).unwrap();
        let raw = String::from_utf8_lossy(&raw);
        assert!(!raw.contains("120000"), "{raw}");
        assert!(raw.contains("100644"), "{raw}");
    }

    #[cfg(unix)]
    #[test]
    fn restored_diff_status_agrees_with_the_list_row() {
        let cases: [(&str, &str, &str, &str); 6] = [
            (">a", ">b", "modified", "M"),
            ("one\n", ">b", "typechange", "T"),
            (">a", "two\n", "typechange", "T"),
            ("target", ">target", "typechange", "T"),
            (">target", "target", "typechange", "T"),
            ("one\n", "two\n", "modified", "M"),
        ];
        for (base, back, want, letter) in cases {
            let (repo, mb) = restored_typed(Some(base), Some(back));
            let d = diff(&repo, &mb, "f");
            assert_eq!(d.status.as_deref(), Some(want), "{base:?} -> {back:?}");
            let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
            let row = c.files.iter().find(|f| f.path == "f").unwrap();
            assert_eq!(row.status, letter, "{base:?} -> {back:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_to_a_directory_is_diffed_as_link_text() {
        let repo = TempRepo::new();
        repo.write("shared/a.txt", "a\n");
        repo.write("shared2/b.txt", "b\n");
        std::os::unix::fs::symlink("shared", repo.path.join("docs")).unwrap();
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "docs"]);
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["rm", "-q", "docs"]);
        repo.git(&["commit", "-q", "-m", "drop docs"]);
        std::os::unix::fs::symlink("shared2", repo.path.join("docs")).unwrap();
        let d = diff(&repo, &mb, "docs");
        assert_eq!(d.status.as_deref(), Some("modified"));
        assert_eq!(d.path, "docs");
        assert_eq!(lines_of(&d, "delete"), vec!["shared"]);
        assert_eq!(lines_of(&d, "add"), vec!["shared2"]);
    }

    #[test]
    fn restored_gitlink_diff_is_a_typechange_with_no_hunks() {
        let repo = TempRepo::new();
        let id = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{id},sub"),
        ]);
        repo.git(&["commit", "-q", "-m", "gitlink"]);
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["update-index", "--force-remove", "sub"]);
        repo.git(&["commit", "-q", "-m", "drop sub"]);
        repo.write("sub", "now a file\n");
        let d = diff(&repo, &mb, "sub");
        assert_eq!(d.status.as_deref(), Some("typechange"));
        assert!(d.hunks.is_empty());
    }

    #[test]
    fn a_tree_at_the_base_is_not_restored() {
        let repo = TempRepo::new();
        repo.write("docs/x", "x\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "docs"]);
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["rm", "-q", "-r", "docs"]);
        repo.git(&["commit", "-q", "-m", "drop docs"]);
        repo.write("docs", "one\ntwo\n");
        let d = diff(&repo, &mb, "docs");
        // Whatever the untracked path returns, and what the list says: an addition.
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(lines_of(&d, "add"), vec!["one", "two"]);
        let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
        let row = c.files.iter().find(|f| f.path == "docs").unwrap();
        assert_eq!(
            (row.status.as_str(), row.additions, row.deletions),
            ("A", 2, 0)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_regular_file_over_a_base_link_is_not_copied() {
        let (repo, mb) = restored_typed(Some(">a"), Some("one\ntwo\n"));
        let rb = restored_base_file(&repo.path, &mb, "f").unwrap().unwrap();
        assert!(rb.new.is_none(), "the real working path is diffed");
        assert!(rb.typechange);
        let d = diff(&repo, &mb, "f");
        assert_eq!(d.status.as_deref(), Some("typechange"));
        assert_eq!(lines_of(&d, "delete"), vec!["a"]);
        assert_eq!(lines_of(&d, "add"), vec!["one", "two"]);
        // A link on disk still is copied, as text.
        let (repo, mb) = restored_typed(Some("one\n"), Some(">b"));
        let rb = restored_base_file(&repo.path, &mb, "f").unwrap().unwrap();
        assert!(rb.new.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_restored_file_fails_the_diff_not_the_list() {
        use std::os::unix::fs::PermissionsExt;
        let (repo, mb) = restored_typed(Some("one\n"), Some("two\n"));
        let f = repo.path.join("f");
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&f).is_ok() {
            return; // root reads anything
        }
        let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
        let row = c.files.iter().find(|f| f.path == "f").unwrap();
        assert_eq!((row.additions, row.deletions), (0, 0));
        assert_eq!(row.status, "M");
        assert!(task_file_diff_at(&RepoDir::opened_for_test(&repo.path), "f", &mb, None).is_err());
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
    }

    fn list_row(repo: &TempRepo, path: &str) -> crate::worktree::changes::TaskChangedFile {
        let c = crate::worktree::changes::task_changes_at(&repo.path).unwrap();
        c.files.into_iter().find(|f| f.path == path).unwrap()
    }

    #[test]
    fn a_committed_file_the_task_untracked_and_ignored_is_a_deletion() {
        let repo = TempRepo::new();
        repo.commit("fa", "one\ntwo\n", "fa");
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["rm", "-q", "--cached", "fa"]);
        repo.write(".gitignore", "fa\n");
        repo.git(&["add", ".gitignore"]);
        repo.git(&["commit", "-q", "-m", "ignore fa"]);
        let row = list_row(&repo, "fa");
        assert_eq!((row.status.as_str(), row.deletions), ("D", 2));
        let d = diff(&repo, &mb, "fa");
        assert_eq!(d.status.as_deref(), Some("deleted"));
        assert_eq!(lines_of(&d, "delete"), vec!["one", "two"]);
    }

    /// `f` renamed to `g` in a commit, then a new untracked `f`.
    fn rename_source_recreated() -> (TempRepo, String) {
        let repo = TempRepo::new();
        repo.commit("f", "1\n2\n3\n4\n5\n", "f");
        let mb = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "-b", "task"]);
        repo.git(&["mv", "f", "g"]);
        repo.git(&["commit", "-q", "-m", "mv"]);
        repo.write("f", "new\n");
        (repo, mb)
    }

    fn assert_row_matches_diff(repo: &TempRepo, mb: &str) {
        let row = list_row(repo, "f");
        let d = diff(repo, mb, "f");
        assert_eq!(d.status.as_deref(), Some("modified"));
        assert_eq!(row.status, "M");
        assert_eq!(row.additions as usize, lines_of(&d, "add").len());
        assert_eq!(row.deletions as usize, lines_of(&d, "delete").len());
        assert_eq!((row.additions, row.deletions), (1, 5));
        let g = list_row(repo, "g");
        assert_eq!((g.status.as_str(), g.old_path.as_deref()), ("R", Some("f")));
    }

    #[test]
    fn a_recreated_rename_source_is_listed_as_the_diff_shows_it() {
        let (repo, mb) = rename_source_recreated();
        assert_row_matches_diff(&repo, &mb);
    }

    #[test]
    fn a_recreated_rename_source_on_a_detached_head() {
        let repo = TempRepo::new();
        repo.commit("f", "1\n2\n3\n4\n5\n", "f");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["mv", "f", "g"]);
        repo.write("f", "new\n");
        let mb = repo.git(&["rev-parse", "HEAD"]);
        assert_row_matches_diff(&repo, &mb);
    }

    #[cfg(unix)]
    #[test]
    fn an_untracked_link_to_a_directory_is_added_with_its_text() {
        let (repo, mb) = task_repo();
        repo.write("d/x.txt", "x\n");
        repo.git(&["add", "d"]);
        repo.git(&["commit", "-q", "-m", "d"]);
        std::os::unix::fs::symlink("d", repo.path.join("lnk")).unwrap();
        let row = list_row(&repo, "lnk");
        assert_eq!((row.status.as_str(), row.additions), ("A", 1));
        let d = diff(&repo, &mb, "lnk");
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(d.path, "lnk");
        assert_eq!(lines_of(&d, "add"), vec!["d"]);
        // A link to a regular file reads the same way.
        std::os::unix::fs::symlink("f.txt", repo.path.join("lf")).unwrap();
        let d = diff(&repo, &mb, "lf");
        assert_eq!(d.status.as_deref(), Some("added"));
        assert_eq!(lines_of(&d, "add"), vec!["f.txt"]);
    }
}
