//! v4: what merging one commit into another would leave in conflict, without
//! touching the repository. `git merge-tree` does the merge; the objects it
//! writes go to a scratch folder that is deleted afterwards.
//!
//! It starts no program of the user's and no network access: a repository with
//! a merge driver is refused, `merge.renormalize` (clean / smudge filters) is
//! off, and a partial clone may not fetch what it lacks.

use crate::combined::supports_combined_diff as supports_merge_tree;
use crate::commands::read::ScratchDir;
use crate::git::{git_cmd, repo_lock};
use crate::repo_registry::RepoDir;
use crate::stack::guard::git_version;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;
use std::process::{Command, Output, Stdio};

/// Past one of these, a file is reported without its content.
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FILES_READ: usize = 200;

#[derive(Serialize, Debug, PartialEq, Eq)]
pub(crate) struct MergePrediction {
    /// `ok`, `git-too-old` (below 2.38) or `merge-driver` (one is configured).
    state: &'static str,
    /// Sorted by path (bytes). Empty with `ok`: it merges cleanly.
    files: Vec<PredictedConflict>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub(crate) struct PredictedConflict {
    path: String,
    /// `text`: `content` holds the diff3 markers. `whole`: a choice between
    /// versions (binary, link, submodule, deleted or moved on one side).
    /// `too-large`: text that was not read.
    kind: &'static str,
    content: String,
}

fn without_files(state: &'static str) -> MergePrediction {
    MergePrediction {
        state,
        files: Vec::new(),
    }
}

fn is_full_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn run(mut cmd: Command, what: &str) -> Result<Output, String> {
    cmd.stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Failed to run git {what}: {e}"))
}

fn failure(what: &str, out: &Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr);
    format!("git {what} failed: {}", stderr.trim())
}

/// A `merge.<name>.driver` in any configuration file: `merge-tree` would run it.
fn has_merge_driver(root: &Path) -> Result<bool, String> {
    let mut cmd = git_cmd();
    cmd.args([
        "config",
        "--name-only",
        "--get-regexp",
        r"^merge\..*\.driver$",
    ])
    .current_dir(root);
    let out = run(cmd, "config")?;
    match out.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(failure("config", &out)),
    }
}

/// The repository, read through a scratch object folder.
struct Scratch<'a> {
    root: &'a Path,
    dir: ScratchDir,
    alternates: String,
}

impl<'a> Scratch<'a> {
    fn new(root: &'a Path) -> Result<Self, String> {
        let mut cmd = git_cmd();
        cmd.args([
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ])
        .current_dir(root);
        let out = run(cmd, "rev-parse")?;
        if !out.status.success() {
            return Err(failure("rev-parse", &out));
        }
        let text = String::from_utf8(out.stdout)
            .map_err(|_| "the object folder's path is not UTF-8".to_string())?;
        let objects = text.trim_end_matches(['\n', '\r']);
        // Quoted: a bare path would be split at the list separator.
        let quoted = objects.replace('\\', "\\\\").replace('"', "\\\"");
        Ok(Scratch {
            root,
            dir: ScratchDir::new("predict-merge")
                .map_err(|e| format!("cannot create a scratch folder: {e}"))?,
            alternates: format!("\"{quoted}\""),
        })
    }

    fn git(&self) -> Command {
        let mut cmd = git_cmd();
        cmd.current_dir(self.root)
            .env("GIT_OBJECT_DIRECTORY", self.dir.path())
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", &self.alternates)
            .env("GIT_NO_LAZY_FETCH", "1")
            // Below git 2.45, which does not know the variable above.
            .env("GIT_ALLOW_PROTOCOL", "none");
        cmd
    }

    /// `git cat-file <mode>` over `input`.
    fn cat_file(&self, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
        use std::io::Write;
        let mut cmd = self.git();
        cmd.arg("cat-file")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to run git cat-file: {e}"))?;
        let mut stdin = child.stdin.take().expect("stdin was piped");
        let input = input.to_vec();
        // On its own thread: git answers while it reads.
        let writer = std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
        let out = child
            .wait_with_output()
            .map_err(|e| format!("Failed to run git cat-file: {e}"))?;
        let _ = writer.join();
        if !out.status.success() {
            return Err(failure("cat-file", &out));
        }
        Ok(out.stdout)
    }
}

/// Which versions of a path are in conflict, and whether each is a plain file.
#[derive(Default)]
struct Stages {
    ours: Option<bool>,
    theirs: Option<bool>,
}

impl Stages {
    fn is_text_candidate(&self) -> bool {
        self.ours == Some(true) && self.theirs == Some(true)
    }
}

/// `<tree>\0` then `<mode> <oid> <stage>\t<path>\0` per conflicted version.
fn parse_merge_tree(out: &[u8]) -> Result<(String, BTreeMap<Vec<u8>, Stages>), String> {
    let unexpected = || "unexpected git merge-tree output".to_string();
    let mut fields = out.split(|b| *b == 0).filter(|f| !f.is_empty());
    let tree = fields.next().ok_or_else(unexpected)?;
    let tree = String::from_utf8_lossy(tree).trim().to_string();
    if !is_full_oid(&tree) {
        return Err(unexpected());
    }
    let mut paths: BTreeMap<Vec<u8>, Stages> = BTreeMap::new();
    for field in fields {
        let tab = field
            .iter()
            .position(|b| *b == b'\t')
            .ok_or_else(unexpected)?;
        let info = String::from_utf8_lossy(&field[..tab]).into_owned();
        let parts: Vec<&str> = info.split(' ').collect();
        let [mode, _, stage] = parts[..] else {
            return Err(unexpected());
        };
        let plain = Some(mode.starts_with("100"));
        let stages = paths.entry(field[tab + 1..].to_vec()).or_default();
        match stage {
            "1" => {}
            "2" => stages.ours = plain,
            "3" => stages.theirs = plain,
            _ => return Err(unexpected()),
        }
    }
    Ok((tree, paths))
}

/// A file that meets a folder is set aside as `<path>~<commit>`: its own name.
fn shown_path(raw: &[u8], sides: [&str; 2]) -> String {
    let path = String::from_utf8_lossy(raw).into_owned();
    for oid in sides {
        if let Some(bare) = path.strip_suffix(&format!("~{oid}")) {
            return bare.to_string();
        }
    }
    path
}

/// `<oid> <type> <size>`, or `None` for `<name> missing` and the like.
fn blob_header(line: &str) -> Option<(&str, u64)> {
    let parts: Vec<&str> = line.split(' ').collect();
    match parts[..] {
        [oid, "blob", size] if is_full_oid(oid) => Some((oid, size.parse().ok()?)),
        _ => None,
    }
}

/// The merged text of `paths` in `tree`, by path. A path past a limit has none.
fn merged_blobs(
    scratch: &Scratch,
    tree: &str,
    paths: &[&[u8]],
) -> Result<BTreeMap<Vec<u8>, Vec<u8>>, String> {
    let mut found = BTreeMap::new();
    let paths = &paths[..paths.len().min(MAX_FILES_READ)];
    if paths.is_empty() {
        return Ok(found);
    }
    let mut names = Vec::new();
    for path in paths {
        names.extend_from_slice(tree.as_bytes());
        names.push(b':');
        names.extend_from_slice(path);
        names.push(0);
    }
    let checked = scratch.cat_file(&["--batch-check", "-z"], &names)?;
    let checked = String::from_utf8_lossy(&checked);
    let headers: Vec<&str> = checked.lines().collect();
    if headers.len() != paths.len() {
        return Err("unexpected git cat-file output".to_string());
    }
    let mut total = 0;
    let mut wanted: Vec<(&[u8], &str)> = Vec::new();
    for (path, header) in paths.iter().zip(headers) {
        let (oid, size) =
            blob_header(header).ok_or_else(|| "unexpected git cat-file output".to_string())?;
        if size <= MAX_FILE_BYTES && total + size <= MAX_TOTAL_BYTES {
            total += size;
            wanted.push((path, oid));
        }
    }
    if wanted.is_empty() {
        return Ok(found);
    }
    let oids: String = wanted.iter().map(|(_, oid)| format!("{oid}\n")).collect();
    let out = scratch.cat_file(&["--batch"], oids.as_bytes())?;
    let truncated = || "truncated git cat-file output".to_string();
    let mut rest = &out[..];
    for (path, _) in wanted {
        let end = rest
            .iter()
            .position(|b| *b == b'\n')
            .ok_or_else(truncated)?;
        let header = String::from_utf8_lossy(&rest[..end]).into_owned();
        let (_, size) = blob_header(&header).ok_or_else(truncated)?;
        let body = end + 1..end + 1 + size as usize;
        found.insert(
            path.to_vec(),
            rest.get(body.clone()).ok_or_else(truncated)?.to_vec(),
        );
        rest = rest.get(body.end + 1..).ok_or_else(truncated)?;
    }
    Ok(found)
}

fn predict(cwd: &RepoDir, ours: &str, theirs: &str) -> Result<MergePrediction, String> {
    if !is_full_oid(ours) || !is_full_oid(theirs) {
        return Err("invalid commit id".to_string());
    }
    let root = Path::new(cwd.as_str());
    if !supports_merge_tree(git_version()) {
        return Ok(without_files("git-too-old"));
    }
    if has_merge_driver(root)? {
        return Ok(without_files("merge-driver"));
    }
    let scratch = Scratch::new(root)?;
    let mut cmd = scratch.git();
    cmd.args([
        "-c",
        "merge.conflictStyle=diff3",
        "-c",
        "merge.renormalize=false",
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "-z",
        ours,
        theirs,
    ]);
    let out = {
        // `.gitattributes` is read from the working tree.
        let _repo = repo_lock::read(cwd.as_str());
        run(cmd, "merge-tree")?
    };
    let conflicted = match out.status.code() {
        Some(0) => return Ok(without_files("ok")),
        Some(1) => &out.stdout,
        _ => return Err(failure("merge-tree", &out)),
    };
    let (tree, paths) = parse_merge_tree(conflicted)?;
    if paths.is_empty() {
        return Err("git merge-tree reported a conflict without a file".to_string());
    }
    // A name with a line break cannot be told apart in cat-file's answers.
    let texts: Vec<&[u8]> = paths
        .iter()
        .filter(|(p, s)| s.is_text_candidate() && !p.contains(&b'\n'))
        .map(|(p, _)| p.as_slice())
        .collect();
    let mut blobs = merged_blobs(&scratch, &tree, &texts)?;
    let files = paths
        .iter()
        .map(|(raw, stages)| {
            let (kind, content) = if !stages.is_text_candidate() || raw.contains(&b'\n') {
                ("whole", String::new())
            } else {
                match blobs.remove(raw) {
                    None => ("too-large", String::new()),
                    Some(bytes) => match String::from_utf8(bytes) {
                        Ok(text) if !text.contains('\0') => ("text", text),
                        _ => ("whole", String::new()),
                    },
                }
            };
            PredictedConflict {
                path: shown_path(raw, [ours, theirs]),
                kind,
                content,
            }
        })
        .collect();
    Ok(MergePrediction { state: "ok", files })
}

/// What merging `theirs` into `ours` (two commit ids) leaves in conflict.
#[tauri::command]
pub(crate) async fn predict_merge(
    cwd: RepoDir,
    ours: String,
    theirs: String,
) -> Result<MergePrediction, String> {
    tauri::async_runtime::spawn_blocking(move || predict(&cwd, &ours, &theirs))
        .await
        .map_err(|e| format!("merge prediction failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    fn predicted(r: &TempRepo, ours: &str, theirs: &str) -> Result<MergePrediction, String> {
        let dir = RepoDir::opened_for_test(&r.path);
        predict(&dir, ours, theirs)
    }

    /// `(path, kind)` of merging `main` into `task`.
    fn kinds(r: &TempRepo) -> Vec<(String, &'static str)> {
        let p = predicted(
            r,
            &r.git(&["rev-parse", "task"]),
            &r.git(&["rev-parse", "main"]),
        )
        .unwrap();
        assert_eq!(p.state, "ok");
        p.files.into_iter().map(|f| (f.path, f.kind)).collect()
    }

    /// The conflicted paths of the real merge, which is then aborted.
    fn really(r: &TempRepo) -> Vec<String> {
        r.git(&["checkout", "-q", "task"]);
        let _ = git_cmd()
            .args(["merge", "main"])
            .current_dir(&r.path)
            .output();
        let out = r.git(&["diff", "--name-only", "--diff-filter=U", "-z"]);
        r.git(&["merge", "--abort"]);
        out.split('\0')
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect()
    }

    /// `base` committed on `main`, then `task` and `main` each change it.
    fn diverged(
        base: &dyn Fn(&TempRepo),
        task: &dyn Fn(&TempRepo),
        main: &dyn Fn(&TempRepo),
    ) -> TempRepo {
        let r = TempRepo::new();
        let commit = |msg: &str| {
            r.git(&["add", "-A"]);
            r.git(&["commit", "-q", "-m", msg]);
        };
        base(&r);
        commit("base");
        r.git(&["checkout", "-q", "-b", "task"]);
        task(&r);
        commit("task");
        r.git(&["checkout", "-q", "main"]);
        main(&r);
        commit("main");
        r
    }

    fn one_line(name: &'static str) -> TempRepo {
        diverged(
            &|r| r.write(name, "a\nb\nc\n"),
            &|r| r.write(name, "a\nT\nc\n"),
            &|r| r.write(name, "a\nM\nc\n"),
        )
    }

    fn owned(want: &[(&str, &'static str)]) -> Vec<(String, &'static str)> {
        want.iter().map(|(p, k)| (p.to_string(), *k)).collect()
    }

    #[test]
    fn a_text_conflict_carries_its_base() {
        let r = one_line("é b.txt");
        let ids = [r.git(&["rev-parse", "task"]), r.git(&["rev-parse", "main"])];
        let p = predicted(&r, &ids[0], &ids[1]).unwrap();
        assert_eq!(p.files.len(), 1);
        assert_eq!(
            (p.files[0].path.as_str(), p.files[0].kind),
            ("é b.txt", "text")
        );
        let text = &p.files[0].content;
        for part in ["<<<<<<<", "\nT\n|||||||", "\nb\n=======\nM\n>>>>>>>"] {
            assert!(text.contains(part), "{part:?} in {text}");
        }
    }

    #[test]
    fn every_kind_of_conflict_is_the_one_git_reports() {
        let r = diverged(
            &|r| {
                r.write("text", "a\nb\nc\nd\ne\n");
                r.write("moved", "1\n2\n3\n4\n5\n6\n7\n");
                r.write("gone", "k\n");
                std::fs::write(r.path.join("bin"), b"\0\x01").unwrap();
            },
            &|r| {
                r.write("text", "a\nT\nc\nd\ne\n");
                r.git(&["mv", "moved", "moved2"]);
                r.write("moved2", "1\n2\n3\nT\n5\n6\n7\n");
                r.write("gone", "k2\n");
                r.write("both", "t\n");
                std::fs::write(r.path.join("bin"), b"\0\x02").unwrap();
            },
            &|r| {
                r.write("text", "a\nM\nc\nd\ne\n");
                r.write("moved", "1\n2\n3\nM\n5\n6\n7\n");
                std::fs::remove_file(r.path.join("gone")).unwrap();
                r.write("both", "m\n");
                std::fs::write(r.path.join("bin"), b"\0\x03").unwrap();
            },
        );
        let got = kinds(&r);
        assert_eq!(
            got,
            owned(&[
                ("bin", "whole"),
                ("both", "text"),
                ("gone", "whole"),
                ("moved2", "text"),
                ("text", "text"),
            ])
        );
        assert_eq!(got.into_iter().map(|f| f.0).collect::<Vec<_>>(), really(&r));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_a_choice_between_versions() {
        let link = |to: &'static str| {
            move |r: &TempRepo| {
                let at = r.path.join("ln");
                let _ = std::fs::remove_file(&at);
                std::os::unix::fs::symlink(to, at).unwrap();
            }
        };
        let r = diverged(&link("a"), &link("b"), &link("c"));
        assert_eq!(kinds(&r), owned(&[("ln", "whole")]));
        assert_eq!(really(&r), ["ln"]);
    }

    #[test]
    fn a_file_that_meets_a_folder_keeps_its_name() {
        let r = diverged(
            &|r| r.write("x", "x\n"),
            &|r| r.write("df", "file\n"),
            &|r| r.write("df/in", "folder\n"),
        );
        assert_eq!(kinds(&r), owned(&[("df", "whole")]));
    }

    #[test]
    fn a_clean_merge_and_nothing_to_merge_have_no_file() {
        let r = diverged(&|r| r.write("x", "x\n"), &|r| r.write("t", "t\n"), &|r| {
            r.write("m", "m\n")
        });
        assert_eq!(kinds(&r), vec![]);
        let (base, main) = (
            r.git(&["rev-parse", "main~1"]),
            r.git(&["rev-parse", "main"]),
        );
        assert_eq!(predicted(&r, &main, &base).unwrap(), without_files("ok"));
    }

    #[test]
    fn a_file_too_large_is_named_without_its_content() {
        let big = |line: &str| format!("{line}\n{}", "0123456789\n".repeat(110_000));
        let r = diverged(
            &|r| r.write("big", &big("b")),
            &|r| r.write("big", &big("t")),
            &|r| r.write("big", &big("m")),
        );
        assert_eq!(kinds(&r), owned(&[("big", "too-large")]));
    }

    #[test]
    fn only_full_commit_ids_reach_git() {
        let r = one_line("f");
        let main = r.git(&["rev-parse", "main"]);
        for bad in ["", "HEAD", "main", "--output=x", &main[..12]] {
            let refused = Err("invalid commit id".to_string());
            assert_eq!(predicted(&r, bad, &main), refused, "{bad}");
            assert_eq!(predicted(&r, &main, bad), refused, "{bad}");
        }
        // Well formed, but no such commit.
        assert!(predicted(&r, &main, &"01".repeat(20)).is_err());
    }

    #[test]
    fn unrelated_histories_are_an_error_not_a_clean_merge() {
        let r = one_line("f");
        let main = r.git(&["rev-parse", "main"]);
        r.git(&["checkout", "-q", "--orphan", "alone"]);
        r.git(&["commit", "-q", "-m", "alone"]);
        let alone = r.git(&["rev-parse", "alone"]);
        let err = predicted(&r, &alone, &main).unwrap_err();
        assert!(err.contains("unrelated histories"), "{err}");
    }

    #[test]
    fn the_repository_is_left_as_it_was() {
        // `:` and `"` are special in the list of object folders.
        let r = one_line("f");
        #[cfg(unix)]
        let r = {
            let mut r = r;
            let odd = r.sandbox.join("a:b \"c\"");
            std::fs::rename(&r.path, &odd).unwrap();
            r.path = odd;
            r
        };
        let state = || {
            (
                r.git(&["count-objects", "-v"]),
                r.git(&["status", "--porcelain"]),
                r.git(&["for-each-ref"]),
            )
        };
        let before = state();
        assert_eq!(kinds(&r), owned(&[("f", "text")]));
        assert_eq!(state(), before);
    }

    #[cfg(unix)]
    #[test]
    fn a_merge_driver_is_never_started() {
        let r = one_line("f");
        let ran = r.sandbox.join("ran");
        r.write(".git/info/attributes", "* merge=mine\n");
        let driver = format!("touch '{}'; false", ran.display());
        r.git(&["config", "merge.mine.driver", &driver]);
        let (task, main) = (r.git(&["rev-parse", "task"]), r.git(&["rev-parse", "main"]));
        assert_eq!(
            predicted(&r, &task, &main).unwrap(),
            without_files("merge-driver")
        );
        assert!(!ran.exists());
    }
}
