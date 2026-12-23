//! Refusal guards for restacks: `git rebase --update-refs` silently skips a
//! ref that is checked out, or being rebased, in another worktree. These
//! helpers tell the caller which branches are held, and where.

use crate::commands::ops::list_worktrees;
use crate::git::git_cmd;
use crate::worktree::record::common_dir;
use std::path::{Component, Path, PathBuf};

/// `git version 2.39.3 (Apple Git-146)` / `git version 2.45.1.windows.1`
/// → `(2, 39)` / `(2, 45)`.
pub(crate) fn parse_git_version(s: &str) -> Option<(u32, u32)> {
    let rest = s.trim().strip_prefix("git version ")?;
    let mut nums = rest.split('.');
    let major = nums.next()?.parse().ok()?;
    let minor = nums.next()?.parse().ok()?;
    Some((major, minor))
}

pub(crate) fn git_version() -> Option<(u32, u32)> {
    let out = git_cmd().arg("--version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    parse_git_version(&String::from_utf8_lossy(&out.stdout))
}

/// `--update-refs` landed in git 2.38.
pub(crate) fn supports_update_refs(v: Option<(u32, u32)>) -> bool {
    matches!(v, Some(v) if v >= (2, 38))
}

/// A branch held by a worktree: checked out there, or mid-rebase there.
#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Holder {
    pub branch: String,
    pub worktree: PathBuf,
    pub rebasing: bool,
    pub current: bool,
    /// The folder does not lead to this worktree any more: moved, deleted, on
    /// a disk that is not connected, closed to us. The branch is still held,
    /// as for `git branch -f`: the folder may come back and commit on it.
    /// `MISSING` or `REPLACED`.
    pub missing: Option<&'static str>,
}

/// Nothing is at the worktree's place. As `RestackRefusal::detail` too.
pub(crate) const MISSING: &str = "missing";
/// What is there does not lead to the worktree, or cannot be read.
pub(crate) const REPLACED: &str = "replaced";

impl Holder {
    pub(crate) fn how(&self) -> &'static str {
        if self.rebasing {
            "being rebased"
        } else {
            "checked out"
        }
    }

    /// What frees the branch of a missing worktree, to end a message with.
    pub(crate) fn hint(&self) -> &'static str {
        match self.missing {
            None => "",
            Some(MISSING) => " That worktree cannot be found. If it moved, run `git worktree repair <new folder>`. If its disk is not connected, connect it: pruning would forget it. If you deleted it, run `git worktree remove <that folder>`, after `git worktree unlock` if it is locked.",
            Some(_) => " That folder no longer leads to the worktree, or cannot be read. If it moved, run `git worktree repair <new folder>`. If its link is broken, run `git worktree repair`. If you deleted it, move away what is there and run `git worktree remove <that folder>`, after `git worktree unlock` if it is locked.",
        }
    }
}

/// The branches the repository's worktrees hold. Everything is read from this
/// repository (git's list and each worktree's record): a folder may be gone,
/// or hold another repository, so nothing is asked of it but where it leads.
pub(crate) fn branch_holders(repo: &Path) -> Result<Vec<Holder>, String> {
    let own = canonical(Path::new(&git_out(
        repo,
        &["rev-parse", "--absolute-git-dir"],
    )?));
    let common = common_dir(repo)?;
    let records = records(&common)?;
    let mut holders: Vec<Holder> = Vec::new();
    for wt in list_worktrees(&repo.to_string_lossy())? {
        if wt.is_bare {
            continue;
        }
        let worktree = PathBuf::from(&wt.path);
        let cannot = |why: &str| {
            Err(format!(
                "cannot inspect worktree {}: {why}",
                worktree.display()
            ))
        };
        let mut git_dirs: Vec<&Path> = if wt.is_main {
            vec![&common]
        } else {
            let key = path_key(&worktree);
            let named = records.iter().filter(|(_, place)| *place == key);
            named.map(|(dir, _)| dir.as_path()).collect()
        };
        if git_dirs.is_empty() {
            return cannot("its record was not found");
        }
        if wt.branch.is_empty() {
            return cannot("its HEAD cannot be read");
        }
        let branch = Some(&wt.branch).filter(|b| *b != "(detached HEAD)");
        // Several records name one place when another worktree took it: keep
        // the one git speaks of here, or all of them if HEAD does not tell.
        if git_dirs.len() > 1 {
            let on = branch.map(|b| format!("ref: refs/heads/{b}"));
            let same = |dir: &&Path| {
                let head = std::fs::read_to_string(dir.join("HEAD")).unwrap_or_default();
                match &on {
                    Some(on) => head.trim() == on,
                    None => !head.starts_with("ref:"),
                }
            };
            let mine: Vec<&Path> = git_dirs.iter().copied().filter(same).collect();
            if !mine.is_empty() {
                git_dirs = mine;
            }
        }
        for git_dir in git_dirs {
            // By its record, not by its place: another worktree may be there
            // now, or it was moved by hand and is opened where it is.
            let current = canonical(git_dir) == own;
            let missing = (!current && !wt.is_main && !leads_to(&worktree, git_dir))
                .then(|| what_is_at(&worktree));
            let mut hold = |branch: String, rebasing: bool| {
                let holder = Holder {
                    branch,
                    worktree: worktree.clone(),
                    rebasing,
                    current,
                    missing,
                };
                if !holders.contains(&holder) {
                    holders.push(holder);
                }
            };
            // (a) The branch the worktree has checked out.
            if let Some(branch) = branch {
                hold(branch.clone(), false);
            }
            // (b) The branch it is rebasing: HEAD is detached then, the branch
            // survives only in the rebase state's `head-name`.
            for state in ["rebase-merge", "rebase-apply"] {
                let head_name = git_dir.join(state).join("head-name");
                let read = std::fs::read_to_string(&head_name);
                if let Some(branch) = interpret_head_name(&head_name, read)? {
                    hold(branch, true);
                    break;
                }
            }
        }
    }
    Ok(holders)
}

/// The linked worktrees this repository recorded: `<common>/worktrees/<id>`
/// and the key of the folder its `gitdir` names. One without a `gitdir` is no
/// worktree to git either; one that cannot be read is an error, since git
/// leaves it out of its list without a word.
fn records(common: &Path) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let all = common.join("worktrees");
    let failed = |p: &Path, e: std::io::Error| format!("cannot read {}: {e}", p.display());
    let entries = match std::fs::read_dir(&all) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r.map_err(|e| failed(&all, e))?,
    };
    let mut out = Vec::new();
    for entry in entries {
        let dir = entry.map_err(|e| failed(&all, e))?.path();
        if !dir.is_dir() {
            continue;
        }
        let gitdir = dir.join("gitdir");
        let raw = match std::fs::read(&gitdir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            r => r.map_err(|e| failed(&gitdir, e))?,
        };
        // Relative (git 2.48 `--relative-paths`): to the record's own folder.
        let link = dir.join(String::from_utf8_lossy(&raw).trim());
        let place = match link.file_name() {
            Some(n) if n == ".git" => link.parent().unwrap_or(&link),
            _ => &link,
        };
        let place = path_key(place);
        out.push((dir, place));
    }
    Ok(out)
}

fn what_is_at(worktree: &Path) -> &'static str {
    match std::fs::symlink_metadata(worktree) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => MISSING,
        _ => REPLACED,
    }
}

/// Whether the `.git` file in `worktree` leads to the record `git_dir`.
fn leads_to(worktree: &Path, git_dir: &Path) -> bool {
    std::fs::read(worktree.join(".git")).is_ok_and(|raw| {
        String::from_utf8_lossy(&raw)
            .strip_prefix("gitdir:")
            .is_some_and(|to| canonical(&worktree.join(to.trim())) == canonical(git_dir))
    })
}

/// An absolute path as a key, the same whether its folder is there or not:
/// `..` folded, then the nearest existing ancestor made canonical.
fn path_key(path: &Path) -> PathBuf {
    let mut folded = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                folded.pop();
            }
            c => folded.push(c),
        }
    }
    for existing in folded.ancestors() {
        if let (Ok(real), Ok(rest)) = (existing.canonicalize(), folded.strip_prefix(existing)) {
            // `join("")` would add a trailing separator.
            return if rest.as_os_str().is_empty() {
                real
            } else {
                real.join(rest)
            };
        }
    }
    folded
}

/// What a rebase state's `head-name` says. Only a missing file means "no
/// rebase here"; any other IO error or unexpected content is an error, since
/// the guard protects user branches and must fail closed.
fn interpret_head_name(
    path: &Path,
    read: std::io::Result<String>,
) -> Result<Option<String>, String> {
    match read {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
        Ok(raw) => match raw.trim() {
            // A rebase started from a detached HEAD holds no branch.
            "detached HEAD" => Ok(None),
            name => match name.strip_prefix("refs/heads/") {
                Some(b) if !b.is_empty() => Ok(Some(b.to_string())),
                _ => Err(format!(
                    "unexpected content in {}: {name:?}",
                    path.display()
                )),
            },
        },
    }
}

fn git_out(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = git_cmd()
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git {}: {e}", args.first().copied().unwrap_or("")))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// `/var` vs `/private/var` (macOS) and symlinked checkouts compare equal.
fn canonical(p: &Path) -> PathBuf {
    p.canonicalize().unwrap_or_else(|_| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    #[test]
    fn parses_git_version_strings() {
        assert_eq!(
            parse_git_version("git version 2.39.3 (Apple Git-146)"),
            Some((2, 39))
        );
        assert_eq!(
            parse_git_version("git version 2.45.1.windows.1"),
            Some((2, 45))
        );
        assert_eq!(parse_git_version("garbage"), None);
        assert!(!supports_update_refs(Some((2, 37))));
        assert!(supports_update_refs(Some((2, 38))));
        assert!(supports_update_refs(Some((3, 0))));
        assert!(!supports_update_refs(None));
    }

    #[test]
    fn git_version_reads_the_installed_git() {
        assert!(git_version().is_some());
    }

    /// main <- step-2 (b.txt); step-2 is left checked out in `<sandbox>/wt`.
    fn step2_in_worktree(r: &TempRepo) -> PathBuf {
        r.git(&["checkout", "-q", "-b", "step-2"]);
        r.commit("b.txt", "mine\n", "s2");
        r.git(&["checkout", "-q", "main"]);
        let wt = r.sandbox.join("wt");
        r.git(&["worktree", "add", "-q", wt.to_str().unwrap(), "step-2"]);
        wt
    }

    #[test]
    fn holders_report_a_branch_checked_out_in_a_linked_worktree() {
        let r = TempRepo::new();
        step2_in_worktree(&r);
        let h = branch_holders(&r.path).unwrap();
        let x = h.iter().find(|h| h.branch == "step-2").unwrap();
        assert!(!x.current && !x.rebasing);
        assert!(x.worktree.ends_with("wt"));
        assert!(h.iter().any(|h| h.branch == "main" && h.current));
    }

    /// Another repository's worktree is where this one's was.
    #[test]
    fn holders_read_nothing_from_a_repository_that_took_the_place() {
        let r = TempRepo::new();
        let wt = r.sandbox.join("wt");
        r.git(&["worktree", "add", "-q", "-b", "mine", wt.to_str().unwrap()]);
        std::fs::remove_dir_all(&wt).unwrap();
        let other = TempRepo::new();
        other.git(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "theirs",
            wt.to_str().unwrap(),
        ]);
        let state = |repo: &TempRepo, branch: &str| {
            let dir = repo.path.join(".git/worktrees/wt/rebase-merge");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("head-name"), format!("refs/heads/{branch}\n")).unwrap();
        };
        state(&other, "theirs");
        let held = |rebasing: bool| -> Vec<String> {
            let all = branch_holders(&r.path).unwrap();
            let at = all.iter().filter(|h| h.rebasing == rebasing);
            at.map(|h| h.branch.clone()).collect()
        };
        assert_eq!(held(true), Vec::<String>::new());
        assert!(held(false).contains(&"mine".to_string()));
        // What this repository recorded there still counts.
        state(&r, "mine");
        assert_eq!(held(true), ["mine"]);
    }

    #[test]
    fn holders_report_a_branch_being_rebased_in_a_linked_worktree() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        // A conflicting commit on main, then rebase step-2 onto it in wt.
        r.commit("b.txt", "theirs\n", "main b");
        let out = crate::git::git_cmd()
            .args(["rebase", "main"])
            .current_dir(&wt)
            .output()
            .unwrap();
        assert!(!out.status.success(), "rebase should halt on a conflict");
        // Porcelain now shows the worktree detached.
        assert_eq!(git_at(&wt, &["branch", "--show-current"]), "");
        let x = branch_holders(&r.path)
            .unwrap()
            .into_iter()
            .find(|h| h.branch == "step-2")
            .unwrap();
        assert!(x.rebasing && !x.current);
    }

    #[test]
    fn head_name_missing_file_means_no_rebase() {
        let e = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert_eq!(interpret_head_name(Path::new("p"), Err(e)), Ok(None));
    }

    #[test]
    fn head_name_other_io_errors_fail_closed() {
        let e = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(interpret_head_name(Path::new("p"), Err(e)).is_err());
    }

    #[test]
    fn head_name_interprets_branch_detached_and_garbage() {
        let p = Path::new("p");
        assert_eq!(
            interpret_head_name(p, Ok("refs/heads/feat/x\n".into())),
            Ok(Some("feat/x".into()))
        );
        assert_eq!(
            interpret_head_name(p, Ok("detached HEAD\n".into())),
            Ok(None)
        );
        assert!(interpret_head_name(p, Ok("refs/tags/v1\n".into())).is_err());
        assert!(interpret_head_name(p, Ok("refs/heads/\n".into())).is_err());
        assert!(interpret_head_name(p, Ok("".into())).is_err());
    }

    type Lose = fn(&TempRepo, &Path);

    /// Every way git, or GitWand, may lose sight of a worktree's folder.
    fn ways_to_lose() -> Vec<(&'static str, Lose)> {
        #[allow(unused_mut)]
        let mut all: Vec<(&'static str, Lose)> = vec![
            ("deleted", |_, wt| std::fs::remove_dir_all(wt).unwrap()),
            ("moved", |_, wt| {
                std::fs::rename(wt, wt.with_file_name("moved")).unwrap()
            }),
            // As on a disk that is not mounted: git does not call it prunable.
            ("locked and moved", |r, wt| {
                r.git(&["worktree", "lock", wt.to_str().unwrap()]);
                std::fs::rename(wt, wt.with_file_name("moved")).unwrap()
            }),
            ("without its .git", |_, wt| {
                std::fs::remove_file(wt.join(".git")).unwrap()
            }),
            ("with a broken .git", |_, wt| {
                std::fs::write(wt.join(".git"), "gitdir: /nonexistent/gitwand\n").unwrap()
            }),
            ("replaced by another repository", |r, wt| {
                std::fs::rename(wt, wt.with_file_name("moved")).unwrap();
                git_at(
                    &r.sandbox,
                    &["init", "-q", "-b", "theirs", wt.to_str().unwrap()],
                );
            }),
        ];
        // root still enters a closed folder.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } != 0 {
            all.push(("closed", |_, wt| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(wt, std::fs::Permissions::from_mode(0o000)).unwrap()
            }));
        }
        all
    }

    /// A closed folder could not be deleted with the sandbox.
    fn reopen(_wt: &Path) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(_wt, std::fs::Permissions::from_mode(0o755));
        }
    }

    #[test]
    fn a_lost_worktree_still_holds_its_branch() {
        for (how, lose) in ways_to_lose() {
            let r = TempRepo::new();
            let wt = step2_in_worktree(&r);
            lose(&r, &wt);
            let h = branch_holders(&r.path);
            reopen(&wt);
            let h = h.unwrap_or_else(|e| panic!("{how}: {e}"));
            let held: Vec<_> = h.iter().filter(|h| h.missing.is_some()).collect();
            assert_eq!(held.len(), 1, "{how}: {h:?}");
            assert!(
                held[0].branch == "step-2" && !held[0].rebasing && !held[0].current,
                "{how}: {h:?}"
            );
            let gone = ["deleted", "moved", "locked and moved"].contains(&how);
            let state = if gone { MISSING } else { REPLACED };
            assert_eq!(held[0].missing, Some(state), "{how}");
            assert!(h
                .iter()
                .any(|h| h.branch == "main" && h.current && h.missing.is_none()));
        }
    }

    #[test]
    fn a_lost_worktree_still_holds_the_branch_it_rebases() {
        for backend in ["--merge", "--apply"] {
            for (how, lose) in ways_to_lose() {
                let r = TempRepo::new();
                let wt = step2_in_worktree(&r);
                r.commit("b.txt", "theirs\n", "main b");
                let out = git_cmd()
                    .args(["rebase", backend, "main"])
                    .current_dir(&wt)
                    .output()
                    .unwrap();
                assert!(!out.status.success());
                lose(&r, &wt);
                let h = branch_holders(&r.path);
                reopen(&wt);
                let h = h.unwrap_or_else(|e| panic!("{how}: {e}"));
                assert!(
                    h.iter().any(|h| h.branch == "step-2" && h.rebasing),
                    "{backend}, {how}: {h:?}"
                );
            }
        }
    }

    /// `git worktree add --relative-paths` (git 2.48) records `../../../../wt`.
    #[test]
    fn a_relative_record_is_found_once_its_folder_is_gone() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        std::fs::write(
            r.path.join(".git/worktrees/wt/gitdir"),
            format!(
                "../../../../{}/.git\n",
                wt.file_name().unwrap().to_string_lossy()
            ),
        )
        .unwrap();
        if !r
            .git(&["worktree", "list", "--porcelain"])
            .contains(wt.canonicalize().unwrap().to_str().unwrap())
        {
            eprintln!("skipped: this git does not read relative records");
            return;
        }
        std::fs::remove_dir_all(&wt).unwrap();
        let h = branch_holders(&r.path).unwrap();
        assert!(
            h.iter()
                .any(|h| h.branch == "step-2" && h.missing == Some(MISSING)),
            "{h:?}"
        );
    }

    #[test]
    fn a_moved_worktree_opened_where_it_is_now_is_the_current_one() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        let moved = wt.with_file_name("moved");
        std::fs::rename(&wt, &moved).unwrap();
        let h = branch_holders(&moved).unwrap();
        let x = h.iter().find(|h| h.branch == "step-2").unwrap();
        assert!(x.current && x.missing.is_none(), "{h:?}");
        assert!(h.iter().any(|h| h.branch == "main" && !h.current));
    }

    #[test]
    fn a_worktree_whose_place_another_one_took_is_not_the_current_one() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        let other = r.sandbox.join("other");
        r.git(&["branch", "side"]);
        r.git(&["worktree", "add", "-q", other.to_str().unwrap(), "side"]);
        std::fs::rename(&wt, wt.with_file_name("moved")).unwrap();
        std::fs::rename(&other, &wt).unwrap();
        let check = || {
            let h = branch_holders(&wt).unwrap();
            let of = |b: &str| {
                let all: Vec<_> = h.iter().filter(|h| h.branch == b).collect();
                assert_eq!(all.len(), 1, "{h:?}");
                (all[0].current, all[0].missing)
            };
            assert_eq!(of("side"), (true, None));
            assert_eq!(of("step-2"), (false, Some(REPLACED)));
            assert_eq!(of("main"), (false, None));
        };
        check();
        // The new place recorded (`git worktree repair`): listed there twice.
        let record = r.path.join(".git/worktrees/other/gitdir");
        std::fs::write(record, format!("{}/.git\n", wt.display())).unwrap();
        check();
    }

    /// What `hint` says to run does find, or forget, the worktree.
    #[test]
    fn the_advice_given_works() {
        let state = |r: &TempRepo| {
            let h = branch_holders(&r.path).unwrap();
            h.iter().find(|h| h.branch == "step-2").map(|h| h.missing)
        };
        let all = ways_to_lose();
        let lose = |how: &str| all.iter().find(|(h, _)| *h == how).unwrap().1;
        for how in [
            "moved",
            "locked and moved",
            "replaced by another repository",
        ] {
            let r = TempRepo::new();
            let wt = step2_in_worktree(&r);
            lose(how)(&r, &wt);
            r.git(&[
                "worktree",
                "repair",
                wt.with_file_name("moved").to_str().unwrap(),
            ]);
            assert_eq!(state(&r), Some(None), "{how}");
        }
        for how in ["with a broken .git", "without its .git"] {
            let r = TempRepo::new();
            let wt = step2_in_worktree(&r);
            lose(how)(&r, &wt);
            r.git(&["worktree", "repair"]);
            assert_eq!(state(&r), Some(None), "{how}");
        }
        // Deleted, locked, and its place taken.
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        r.git(&["worktree", "lock", wt.to_str().unwrap()]);
        lose("replaced by another repository")(&r, &wt);
        std::fs::remove_dir_all(wt.with_file_name("moved")).unwrap();
        assert_eq!(state(&r), Some(Some(REPLACED)));
        let away = crate::worktree::test_support::Away::new(&r.path);
        let taken = wt.with_file_name("taken");
        std::fs::rename(&wt, &taken).unwrap();
        let place = wt.to_str().unwrap();
        r.git(&["worktree", "unlock", place]);
        r.git(&["worktree", "remove", place]);
        assert_eq!(state(&r), None);
        assert!(taken.exists());
        away.assert_survives();
        // Its `.git` gone: what is there is what is left of it.
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        lose("without its .git")(&r, &wt);
        assert_eq!(state(&r), Some(Some(REPLACED)));
        std::fs::rename(&wt, wt.with_file_name("taken")).unwrap();
        r.git(&["worktree", "remove", wt.to_str().unwrap()]);
        assert_eq!(state(&r), None);
        // Deleted, locked or not: that folder only.
        for locked in [false, true] {
            let r = TempRepo::new();
            let wt = step2_in_worktree(&r);
            let away = crate::worktree::test_support::Away::new(&r.path);
            let place = wt.to_str().unwrap();
            if locked {
                r.git(&["worktree", "lock", place]);
            }
            std::fs::remove_dir_all(&wt).unwrap();
            if locked {
                r.git(&["worktree", "unlock", place]);
            }
            r.git(&["worktree", "remove", place]);
            assert_eq!(state(&r), None);
            away.assert_survives();
        }
    }

    #[test]
    fn a_pruned_worktree_holds_nothing() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        std::fs::remove_dir_all(&wt).unwrap();
        r.git(&["worktree", "prune"]);
        let h = branch_holders(&r.path).unwrap();
        assert!(h.iter().all(|h| h.branch != "step-2"), "{h:?}");
    }

    #[test]
    fn holders_fail_closed_when_a_record_cannot_be_read() {
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        let record = r.path.join(".git/worktrees/wt");
        let refused = |what: &str| {
            let err = branch_holders(&r.path).unwrap_err();
            assert!(err.contains(what), "{err}");
        };
        let head = std::fs::read(record.join("HEAD")).unwrap();
        std::fs::write(record.join("HEAD"), "garbage\n").unwrap();
        refused("cannot inspect worktree");
        std::fs::write(record.join("HEAD"), head).unwrap();
        // Gone or not, a rebase that cannot be read refuses.
        std::fs::create_dir(record.join("rebase-merge")).unwrap();
        std::fs::write(record.join("rebase-merge/head-name"), "garbage\n").unwrap();
        refused("unexpected content in");
        std::fs::remove_dir_all(&wt).unwrap();
        refused("unexpected content in");
        std::fs::remove_dir_all(record.join("rebase-merge")).unwrap();
        // git does not list a worktree whose place it cannot read.
        std::fs::remove_file(record.join("gitdir")).unwrap();
        std::fs::create_dir(record.join("gitdir")).unwrap();
        refused("cannot read");
    }

    #[cfg(unix)]
    #[test]
    fn holders_fail_closed_when_head_name_is_unreadable() {
        use std::os::unix::fs::PermissionsExt;
        let r = TempRepo::new();
        let wt = step2_in_worktree(&r);
        r.commit("b.txt", "theirs\n", "main b");
        let out = git_cmd()
            .args(["rebase", "main"])
            .current_dir(&wt)
            .output()
            .unwrap();
        assert!(!out.status.success());
        let head_name = PathBuf::from(git_at(&wt, &["rev-parse", "--absolute-git-dir"]))
            .join("rebase-merge")
            .join("head-name");
        std::fs::set_permissions(&head_name, std::fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = std::fs::read_to_string(&head_name).is_err();
        let res = branch_holders(&r.path);
        std::fs::set_permissions(&head_name, std::fs::Permissions::from_mode(0o644)).unwrap();
        // root reads a 0o000 file: the precondition cannot be set up there.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("skipped: running as root, a 0o000 head-name stays readable");
            return;
        }
        assert!(unreadable, "precondition: head-name must be unreadable");
        let err = res.unwrap_err();
        assert!(err.contains("cannot read"), "{err}");
    }

    #[test]
    fn rebase_in_the_current_worktree_is_current_and_rebasing() {
        let r = TempRepo::new();
        r.git(&["checkout", "-q", "-b", "step-2"]);
        r.commit("b.txt", "mine\n", "s2");
        r.git(&["checkout", "-q", "main"]);
        r.commit("b.txt", "theirs\n", "main b");
        r.git(&["checkout", "-q", "step-2"]);
        let out = git_cmd()
            .args(["rebase", "main"])
            .current_dir(&r.path)
            .output()
            .unwrap();
        assert!(!out.status.success());
        let h = branch_holders(&r.path).unwrap();
        let x = h.iter().find(|h| h.branch == "step-2").unwrap();
        assert!(x.current && x.rebasing);
    }

    #[test]
    fn bare_entries_are_skipped() {
        let r = TempRepo::new();
        let bare = r.sandbox.join("bare.git");
        git_at(
            &r.sandbox,
            &[
                "clone",
                "-q",
                "--bare",
                r.path.to_str().unwrap(),
                bare.to_str().unwrap(),
            ],
        );
        let wt = r.sandbox.join("bare-wt");
        git_at(
            &bare,
            &["worktree", "add", "-q", wt.to_str().unwrap(), "main"],
        );
        let h = branch_holders(&wt).unwrap();
        assert_eq!(h.len(), 1, "{h:?}");
        assert!(h[0].branch == "main" && h[0].current);
    }
}
