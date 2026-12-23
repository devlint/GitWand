//! Submodules and other repositories below the opened one: which folder is
//! one, and what git says of each, by its exact path.
//!
//! A clone brings any files its author likes, but never one named `.git`. A
//! tracked folder can still look like a git folder: git run in it, or below
//! it, then obeys the `config` that came with it, which names programs.
//! `apps/desktop/dev-submodules.mjs` mirrors this module.

use super::{git_cmd, safe_repo_path};
use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// What is at a path below the opened repository.
#[derive(serde::Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum EmbeddedRepo {
    /// A repository of its own, nested or a submodule.
    Ok,
    /// No `.git` there: git would work in the repository around it.
    NotInitialized,
    /// git would find a repository that the user never chose.
    Refused,
}

/// Whether nothing at all is at `path`. What cannot be looked at may be there.
fn is_absent(path: &Path) -> bool {
    path.symlink_metadata()
        .is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
}

/// Whether git run in `dir` may take it for a git folder, whoever wrote its
/// files. More than `is_git_directory` (git's setup.c) accepts: contents are
/// not read, and libgit2 takes any `HEAD`.
fn git_may_take(dir: &Path) -> bool {
    let has = |name: &str| !is_absent(&dir.join(name));
    has("HEAD") && (has("commondir") || (has("objects") && has("refs")))
}

/// The folder a one-line file of git (`.git`, `commondir`) names, from `dir`.
fn read_link(dir: &Path, name: &str, prefix: &str) -> Option<PathBuf> {
    let file = dir.join(name);
    // Only a regular file: reading a FIFO would never return.
    if !file.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(file).ok()?;
    let target = text.strip_prefix(prefix)?.trim_end_matches(['\r', '\n']);
    if target.is_empty() {
        return None;
    }
    dir.join(target).canonicalize().ok()
}

/// The git folder the worktrees of a repository share.
fn common_dir(git_dir: PathBuf) -> Option<PathBuf> {
    if is_absent(&git_dir.join("commondir")) {
        return Some(git_dir);
    }
    read_link(&git_dir, "commondir", "")
}

/// The `.git` of a folder.
enum DotGit {
    Absent,
    Folder(PathBuf),
    /// A file that leads to this git folder.
    File(PathBuf),
    /// A symbolic link, or one that leads nowhere.
    Unusable,
}

fn dot_git(dir: &Path) -> DotGit {
    let path = dir.join(".git");
    let Ok(meta) = path.symlink_metadata() else {
        return if is_absent(&path) {
            DotGit::Absent
        } else {
            DotGit::Unusable
        };
    };
    if meta.is_dir() {
        // git ignores a `.git` folder that is none, and goes on looking above.
        return if git_may_take(&path) {
            DotGit::Folder(path)
        } else {
            DotGit::Absent
        };
    }
    match read_link(dir, ".git", "gitdir: ") {
        Some(target) if git_may_take(&target) => DotGit::File(target),
        _ => DotGit::Unusable,
    }
}

/// Whether git accepts the `.git` of `dir`. It looks there before it takes
/// `dir` itself for a git folder, but passes over a `.git` folder that is
/// damaged. With `--git-dir`, git looks nowhere else.
fn git_takes_dot_git(dir: &Path) -> bool {
    git_cmd()
        .args(["--git-dir=.git", "rev-parse", "--git-dir"])
        .current_dir(dir)
        .output()
        .is_ok_and(|out| out.status.success())
}

/// The top of the checkout that holds `opened`, and the common git folder of
/// its repository. The user may have opened a folder below the top.
fn checkout_around(opened: &Path) -> (PathBuf, Option<PathBuf>) {
    opened
        .ancestors()
        .find_map(|dir| match dot_git(dir) {
            DotGit::Absent => None,
            DotGit::Folder(git_dir) | DotGit::File(git_dir) => {
                Some((dir.to_path_buf(), common_dir(git_dir)))
            }
            DotGit::Unusable => Some((dir.to_path_buf(), None)),
        })
        .unwrap_or_else(|| (opened.to_path_buf(), None))
}

/// Where a path that git listed from the opened folder is.
struct Place {
    /// What is below it is judged, down to `target`.
    from: PathBuf,
    target: PathBuf,
    /// The common git folder of the repository `from` is in.
    around: Option<PathBuf>,
}

/// From a folder below the top of the checkout, git lists what is beside it
/// too (`../lib`): such a path is held inside the checkout.
fn locate(cwd: &str, rel: &str) -> Result<Place, String> {
    let opened = safe_repo_path(cwd, ".")?;
    let (top, around) = checkout_around(&opened);
    let (from, target) = match safe_repo_path(cwd, rel) {
        Ok(target) => (opened, target),
        Err(e) => {
            let below = opened.strip_prefix(&top).map_err(|e| e.to_string())?;
            let from_top = below.join(rel);
            match (top.to_str(), from_top.to_str()) {
                (Some(root), Some(path)) if top != opened => {
                    let target = safe_repo_path(root, path)?;
                    (top, target)
                }
                _ => return Err(e),
            }
        }
    };
    Ok(Place {
        from,
        target,
        around,
    })
}

/// No folder on the way may pass for a git folder, and a `.git` file must lead
/// into the git folder of the repository around it, where git puts those of
/// submodules and worktrees, unless `is_open` accepts that checkout. The target may hold files named like those of a
/// git folder, as long as git uses its `.git`.
fn judge(place: &Place, is_open: impl Fn(&Path) -> bool) -> Result<EmbeddedRepo, String> {
    let mut dir = place.from.clone();
    let below = place
        .target
        .strip_prefix(&place.from)
        .map_err(|e| e.to_string())?;
    let mut around = place.around.clone();
    let mut found = EmbeddedRepo::Refused;
    for name in below.components() {
        dir.push(name);
        let looks_like_one = git_may_take(&dir);
        if looks_like_one && dir != place.target {
            return Ok(EmbeddedRepo::Refused);
        }
        let own = dot_git(&dir);
        if looks_like_one && (matches!(own, DotGit::Absent) || !git_takes_dot_git(&dir)) {
            return Ok(EmbeddedRepo::Refused);
        }
        let git_dir = match own {
            DotGit::Absent => {
                found = EmbeddedRepo::NotInitialized;
                continue;
            }
            DotGit::Unusable => return Ok(EmbeddedRepo::Refused),
            DotGit::Folder(git_dir) => git_dir,
            DotGit::File(git_dir) => {
                let is_inside = around
                    .as_ref()
                    .is_some_and(|own| git_dir != *own && git_dir.starts_with(own));
                if !is_inside && !is_open(&dir) {
                    return Ok(EmbeddedRepo::Refused);
                }
                git_dir
            }
        };
        around = common_dir(git_dir);
        found = EmbeddedRepo::Ok;
    }
    Ok(found)
}

/// Looks at `rel`, listed from the opened `cwd`, before git runs there. The
/// opened folder itself is the user's choice and is not judged. `is_open` is
/// the registry's word on a folder, asked first: git is not run, even to look,
/// in one that is not open. For `RepoDir::embedded_repo` and `submodule` only.
pub(crate) fn check_embedded_repo(
    cwd: &str,
    rel: &str,
    is_open: impl Fn(&Path) -> bool,
) -> Result<Embedded, String> {
    let place = locate(cwd, rel)?;
    let is_open_there = is_open(&place.target);
    let state = if is_open_there {
        judge(&place, is_open)?
    } else {
        EmbeddedRepo::Refused
    };
    Ok(Embedded {
        dir: place.target,
        is_open: is_open_there,
        state,
    })
}

/// What `check_embedded_repo` found.
pub(crate) struct Embedded {
    pub dir: PathBuf,
    /// Whether the registry covers it: without that, nothing else was looked at.
    pub is_open: bool,
    pub state: EmbeddedRepo,
}

/// `(name, key, value)` of each `submodule.<name>.<key>` of `.gitmodules`.
pub(crate) fn gitmodules_entries(cwd: &str) -> Result<Vec<(String, String, String)>, String> {
    let out = git_cmd()
        .args(["config", "--file", ".gitmodules", "-z", "--list"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("Failed to read .gitmodules: {}", e))?;
    if !out.status.success() {
        return Ok(Vec::new());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter_map(|entry| {
            let (key, value) = entry.split_once('\n')?;
            let (name, key) = key.strip_prefix("submodule.")?.rsplit_once('.')?;
            Some((name.to_string(), key.to_string(), value.to_string()))
        })
        .collect())
}

/// The value of `key` for each submodule, by its path in `.gitmodules`.
pub(crate) fn by_path(
    entries: &[(String, String, String)],
    wanted: &str,
) -> HashMap<String, String> {
    let values: HashMap<&str, &str> = entries
        .iter()
        .filter(|(_, key, _)| key == wanted)
        .map(|(name, _, value)| (name.as_str(), value.as_str()))
        .collect();
    entries
        .iter()
        .filter(|(_, key, _)| key == "path")
        .filter_map(|(name, _, path)| Some((path.clone(), values.get(name.as_str())?.to_string())))
        .collect()
}

/// One submodule, as `git submodule status` tells it.
pub(crate) struct SubmoduleState {
    pub path: String,
    pub sha: String,
    /// `-` not initialised, `+` on another commit, `U` in conflict, or a space.
    pub mark: char,
}

/// `git submodule status` prints `<mark><sha> <path> (<describe>)`, where
/// nothing tells the end of the path. The index has the same submodules in the
/// same order, with their exact paths. Both are told from `cwd`, for the whole
/// checkout: `ls-files` alone would stop at the opened folder.
pub(crate) fn submodule_states(cwd: &str) -> Result<Vec<SubmoduleState>, String> {
    let run = |args: &[&str]| {
        git_cmd()
            .args(args)
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("Failed to get submodule status: {}", e))
    };
    let index = run(&["ls-files", "--stage", "-z", "--", ":/"])?;
    let status = run(&["submodule", "status"])?;
    Ok(parse_states(&index.stdout, &status.stdout))
}

fn parse_states(index: &[u8], status: &[u8]) -> Vec<SubmoduleState> {
    let mut paths: Vec<&[u8]> = index
        .split(|b| *b == 0)
        .filter(|entry| entry.starts_with(b"160000 "))
        .filter_map(|entry| {
            let tab = entry.iter().position(|b| *b == b'\t')?;
            Some(&entry[tab + 1..])
        })
        .collect();
    // One in conflict has an entry per side.
    paths.dedup();

    let mut states = Vec::new();
    let mut rest = status;
    for path in paths {
        let Some(space) = rest.iter().skip(1).position(|b| *b == b' ') else {
            break;
        };
        let (head, tail) = rest.split_at(space + 1);
        let Some(after) = tail[1..].strip_prefix(path) else {
            break;
        };
        if !(after.starts_with(b"\n") || after.starts_with(b" (")) {
            break;
        }
        states.push(SubmoduleState {
            path: String::from_utf8_lossy(path).into_owned(),
            sha: String::from_utf8_lossy(&head[1..]).into_owned(),
            mark: head[0] as char,
        });
        let end = after.iter().position(|b| *b == b'\n');
        rest = end.map_or(&[], |end| &after[end + 1..]);
    }
    states
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    fn check(repo: &TempRepo, rel: &str) -> EmbeddedRepo {
        look(&repo.path, rel).unwrap()
    }

    /// With the registry's word left out: it has its own tests.
    fn look(cwd: &Path, rel: &str) -> Result<EmbeddedRepo, String> {
        judge(&locate(cwd.to_str().unwrap(), rel)?, |_| false)
    }

    /// `tests/parity/submodule-open.test.mjs` runs what this prevents.
    #[test]
    fn a_folder_git_may_take_is_refused_with_all_below_it() {
        let repo = TempRepo::new();
        repo.write("x/HEAD", "ref: refs/heads/main\n");
        repo.write("x/objects/keep", "");
        repo.write("x/refs/keep", "");
        repo.write("x/sub/a", "");
        repo.write("z/HEAD", "ref: refs/heads/main\n");
        repo.write("z/commondir", "../x\n");
        repo.write("notes/HEAD", "of the department\n");
        // A repository below it changes nothing.
        git_at(&repo.path, &["init", "-q", "x/nested"]);
        for rel in ["x", "x/sub", "x/nested", "x/missing", "z", ".", ".git"] {
            assert_eq!(check(&repo, rel), EmbeddedRepo::Refused, "{rel}");
        }
        for rel in ["notes", "missing", "missing/below", "README.md"] {
            assert_eq!(check(&repo, rel), EmbeddedRepo::NotInitialized, "{rel}");
        }
        assert!(look(&repo.path, "../out").is_err());
    }

    #[test]
    fn a_dot_git_leads_into_the_repository_around_it() {
        let repo = TempRepo::new();
        let other = TempRepo::new();
        git_at(&repo.path, &["init", "-q", "nested"]);
        git_at(&repo.path, &["init", "-q", "nested/again"]);
        repo.git(&["worktree", "add", "-q", "wt"]);
        assert_eq!(check(&repo, "nested"), EmbeddedRepo::Ok);
        assert_eq!(check(&repo, "nested/again"), EmbeddedRepo::Ok);
        assert_eq!(check(&repo, "wt"), EmbeddedRepo::Ok);
        // A folder of the opened checkout is opened alone.
        repo.write("dir/a", "");
        let gitdir = |dir: &Path| format!("gitdir: {}\n", dir.display());
        let module = repo.path.join(".git/modules/m");
        git_at(
            &repo.path,
            &["init", "-q", "--bare", module.to_str().unwrap()],
        );
        repo.write("dir/m/.git", &gitdir(&module));
        let dir = repo.path.join("dir");
        assert_eq!(look(&dir, "m"), Ok(EmbeddedRepo::Ok));
        // Not elsewhere, nor to a module from another nested repository.
        repo.write("out/.git", &gitdir(&other.path.join(".git")));
        repo.write("nested/m/.git", &gitdir(&module));
        repo.write("self/.git", "gitdir: ../.git\n");
        repo.write("broken/.git", "gitdir: ../.git/modules/none\n");
        for rel in ["out", "nested/m", "self", "broken"] {
            assert_eq!(check(&repo, rel), EmbeddedRepo::Refused, "{rel}");
        }
    }

    /// libgit2 has its own search: it must prefer `.git` too.
    #[test]
    fn a_target_that_looks_like_a_git_folder_is_opened_through_its_dot_git() {
        let repo = TempRepo::new();
        git_at(&repo.path, &["init", "-q", "m"]);
        repo.write("m/HEAD", "ref: refs/heads/main\n");
        repo.write("m/objects/keep", "");
        repo.write("m/refs/keep", "");
        git_at(&repo.path, &["init", "-q", "m/below"]);
        assert_eq!(check(&repo, "m"), EmbeddedRepo::Ok);
        assert_eq!(check(&repo, "m/below"), EmbeddedRepo::Refused);
        let dir = repo.path.join("m");
        let opened = git2::Repository::open(&dir).unwrap();
        assert_eq!(opened.workdir().unwrap(), dir);
        assert!(opened.path().ends_with("m/.git"));
        // git passes over a damaged `.git` folder, and would take `m` itself.
        repo.write("m/.git/HEAD", "damaged\n");
        assert_eq!(check(&repo, "m"), EmbeddedRepo::Refused);
    }

    #[test]
    fn paths_are_not_cut() {
        let sha = "29bc0eadd5afff4d4f0201841877f452bf9948ac";
        let entry = |path: &str, stage: u8| format!("160000 {sha} {stage}\t{path}\0");
        let index = [
            format!("100644 {sha} 0\t.gitmodules\0"),
            entry("x", 0),
            entry("x (y)", 0),
            entry("in\nconflict", 2),
            entry("in\nconflict", 3),
            entry("not read", 0),
        ]
        .concat();
        // The first line is `x`, described as `y) (v1`: only the order tells.
        let status = format!(" {sha} x (y) (v1)\n+{sha} x (y)\nU{sha} in\nconflict\n");
        let states = parse_states(index.as_bytes(), status.as_bytes());
        let found: Vec<_> = states.iter().map(|s| (s.mark, s.path.as_str())).collect();
        assert_eq!(found, [(' ', "x"), ('+', "x (y)"), ('U', "in\nconflict")]);
        assert!(states.iter().all(|s| s.sha == sha));
    }
}
