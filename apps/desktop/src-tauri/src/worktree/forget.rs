//! Forgetting one worktree: git keeps a folder for it in `.git/worktrees`,
//! with its index, its HEAD and its reflog, after its own folder is gone.
//!
//! `git worktree prune` does this for every worktree whose folder is absent
//! at that moment, one on a disk that is not connected included. GitWand
//! never runs it: it forgets the worktree it deals with, or the ones the user
//! was shown, and nothing else.

use crate::worktree::hooks::display_path;
use crate::worktree::record::{common_dir, record_key};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// Links followed for one path, as a kernel limits them.
const MAX_LINKS: usize = 40;

/// Where `path` leads, although its end, or what a link names, may not exist:
/// as much of it as exists is canonical. None when that cannot be told.
fn settled(path: &Path) -> Option<PathBuf> {
    let mut at = path.to_path_buf();
    let mut rest = Vec::new();
    let mut links = 0;
    loop {
        let known = at.canonicalize().ok();
        // An absent root is a Windows drive that is not connected.
        if let Some(base) =
            known.or_else(|| (at.has_root() && at.parent().is_none()).then(|| at.clone()))
        {
            return Some(rest.iter().rev().fold(base, |p, name| p.join(name)));
        }
        if let Ok(target) = at.read_link() {
            links += 1;
            if links > MAX_LINKS {
                return None;
            }
            at = at.parent()?.join(target);
            continue;
        }
        rest.push(at.file_name()?.to_os_string());
        at = at.parent()?.to_path_buf();
    }
}

fn key(path: &Path) -> String {
    record_key(&path.to_string_lossy(), cfg!(windows))
}

/// Whether nothing is there. Not being able to look is not an answer.
fn absent(path: &Path) -> bool {
    path.symlink_metadata()
        .is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
}

/// The folder of the worktree that `entry`, in `.git/worktrees`, is about.
fn folder_of(entry: &Path) -> Option<PathBuf> {
    // A link would lead the deletion below somewhere else.
    if !entry.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let text = std::fs::read_to_string(entry.join("gitdir")).ok()?;
    // Relative to the entry with `worktree.useRelativePaths`.
    let dot_git = entry.join(text.trim_end_matches(['\r', '\n']));
    if dot_git.file_name()? != ".git" {
        return None;
    }
    settled(dot_git.parent()?)
}

/// The entries registered at `worktree`, and where that is.
fn entries_at(repo: &Path, worktree: &Path) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let Some(folder) = settled(worktree) else {
        return Ok((worktree.to_path_buf(), Vec::new()));
    };
    let Ok(all) = std::fs::read_dir(common_dir(repo)?.join("worktrees")) else {
        return Ok((folder, Vec::new()));
    };
    let is_at = |entry: &PathBuf| folder_of(entry).is_some_and(|f| key(&f) == key(&folder));
    let found = all.flatten().map(|e| e.path()).filter(is_at).collect();
    Ok((folder, found))
}

/// Deletes an entry, once more after looking: the disk may be back, or the
/// worktree locked, since. Never the folder, which `git worktree remove` would
/// delete if it came back clean, ignored files included; git also refuses one
/// left without its `.git`, and one whose place it no longer resolves.
fn drop_entry(entry: &Path, folder: &Path) -> Result<(), String> {
    let same = folder_of(entry).is_some_and(|f| key(&f) == key(folder));
    if !same || !absent(&entry.join("locked")) || !absent(&folder.join(".git")) {
        return Ok(());
    }
    std::fs::remove_dir_all(entry).map_err(|e| format!("{}: {e}", display_path(entry)))
}

/// Unregisters `worktree`, of the repository `repo`, once its folder or the
/// `.git` in it is gone. Does nothing when it is still there, locked, or not a
/// worktree of this repository. Refuses when another one is registered at the
/// same place: moved by hand, it may still be in use.
pub(crate) fn forget(repo: &Path, worktree: &Path) -> Result<(), String> {
    let (folder, entries) = entries_at(repo, worktree)?;
    match entries.as_slice() {
        [] => Ok(()),
        [entry] => drop_entry(entry, &folder),
        _ => Err(format!("registered twice: {}", display_path(&folder))),
    }
}

/// `forget` for a path the user was shown and agreed to: all that is
/// registered there goes, unless part of it is locked.
pub(crate) fn forget_named(repo: &Path, worktree: &Path) -> Result<(), String> {
    let (folder, entries) = entries_at(repo, worktree)?;
    if entries.len() > 1 && !entries.iter().all(|e| absent(&e.join("locked"))) {
        let place = display_path(&folder);
        return Err(format!("registered twice, and locked: {place}"));
    }
    entries.iter().try_for_each(|e| drop_entry(e, &folder))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{Away, TempRepo};

    fn add(repo: &TempRepo, path: &Path) {
        let name = path.file_name().unwrap().to_str().unwrap();
        let args = ["worktree", "add", "-q", "-b", name, path.to_str().unwrap()];
        repo.git(&args);
    }

    /// Forgotten, and its branch free.
    fn assert_forgotten(repo: &TempRepo, name: &str) {
        let list = repo.git(&["worktree", "list"]);
        assert!(!list.contains(&format!("[{name}]")), "{list}");
        repo.git(&["branch", "-D", name]);
    }

    #[test]
    fn a_deleted_folder_is_forgotten_alone() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        let wt = repo.sandbox.join("trees/deep/gone");
        add(&repo, &wt);
        std::fs::remove_dir_all(repo.sandbox.join("trees")).unwrap();
        forget(&repo.path, &wt).unwrap();
        assert_forgotten(&repo, "gone");
        away.assert_survives();
    }

    #[test]
    fn a_folder_without_its_git_file_is_forgotten_and_kept() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        let wt = repo.sandbox.join("half");
        add(&repo, &wt);
        std::fs::remove_file(wt.join(".git")).unwrap();
        forget(&repo.path, &wt).unwrap();
        assert_forgotten(&repo, "half");
        assert!(wt.join("README.md").exists());
        away.assert_survives();
    }

    #[test]
    fn a_relative_registration_is_found() {
        let repo = TempRepo::new();
        for name in ["gone", "half"] {
            let wt = repo.sandbox.join(name);
            add(&repo, &wt);
            let entry = repo.path.join(".git/worktrees").join(name);
            std::fs::write(entry.join("gitdir"), format!("../../../../{name}/.git\n")).unwrap();
            match name {
                "gone" => std::fs::remove_dir_all(&wt).unwrap(),
                _ => std::fs::remove_file(wt.join(".git")).unwrap(),
            }
            forget(&repo.path, &wt).unwrap();
            assert_forgotten(&repo, name);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_path_through_a_link_names_the_same_worktree() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        let trees = repo.sandbox.join("trees");
        let link = repo.sandbox.join("link");
        std::fs::create_dir(&trees).unwrap();
        std::os::unix::fs::symlink("trees", &link).unwrap();
        for (name, with_parent) in [("one", false), ("two", true)] {
            add(&repo, &trees.join(name));
            // With its parent gone, the link leads nowhere.
            let gone = if with_parent {
                trees.clone()
            } else {
                trees.join(name)
            };
            std::fs::remove_dir_all(gone).unwrap();
            forget(&repo.path, &link.join(name)).unwrap();
            assert_forgotten(&repo, name);
        }
        away.assert_survives();
    }

    /// git finds such a worktree by the text it registered only.
    #[cfg(unix)]
    #[test]
    fn a_folder_registered_through_what_is_now_a_broken_link_is_forgotten() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        let d = repo.sandbox.join("d");
        add(&repo, &d.join("wt"));
        std::fs::rename(&d, repo.sandbox.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(repo.sandbox.join("nowhere"), &d).unwrap();
        forget(&repo.path, &d.join("wt")).unwrap();
        assert_forgotten(&repo, "wt");
        assert!(repo.sandbox.join("elsewhere/wt/README.md").exists());
        away.assert_survives();
    }

    /// `one` and `two` registered at one place, with nothing there.
    fn twins(repo: &TempRepo) -> PathBuf {
        for name in ["one", "two"] {
            let wt = repo.sandbox.join(name);
            add(repo, &wt);
            std::fs::remove_dir_all(&wt).unwrap();
        }
        let place = repo.sandbox.join("one");
        let entry = repo.path.join(".git/worktrees/two/gitdir");
        std::fs::write(entry, format!("{}/.git\n", display_path(&place))).unwrap();
        place
    }

    #[test]
    fn two_registered_at_one_place_go_together_when_the_user_named_it() {
        let repo = TempRepo::new();
        let away = Away::new(&repo.path);
        let place = twins(&repo);
        // One of them is not known to be the one GitWand deals with.
        assert!(forget(&repo.path, &place).is_err());
        let locked = repo.path.join(".git/worktrees/two/locked");
        std::fs::write(&locked, "").unwrap();
        assert!(forget_named(&repo.path, &place).is_err());
        assert_eq!(repo.git(&["worktree", "list"]).lines().count(), 4);
        std::fs::remove_file(locked).unwrap();
        forget_named(&repo.path, &place).unwrap();
        assert_forgotten(&repo, "one");
        assert_forgotten(&repo, "two");
        away.assert_survives();
    }

    #[test]
    fn a_folder_back_in_between_keeps_its_entry() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("back");
        add(&repo, &wt);
        std::fs::write(wt.join("ignored.txt"), "mine").unwrap();
        let entry = repo.path.join(".git/worktrees/back");
        drop_entry(&entry, &settled(&wt).unwrap()).unwrap();
        assert!(entry.join("HEAD").exists() && wt.join("ignored.txt").exists());
    }

    #[test]
    fn what_is_there_locked_or_unknown_stays() {
        let repo = TempRepo::new();
        let there = repo.sandbox.join("there");
        add(&repo, &there);
        let mut locked = Vec::new();
        for name in ["locked-gone", "locked-half"] {
            let wt = repo.sandbox.join(name);
            add(&repo, &wt);
            repo.git(&["worktree", "lock", wt.to_str().unwrap()]);
            locked.push(wt);
        }
        std::fs::remove_dir_all(&locked[0]).unwrap();
        std::fs::remove_file(locked[1].join(".git")).unwrap();
        let before = repo.git(&["worktree", "list", "--porcelain"]);
        let main = repo.path.clone();
        let unknown = [main, repo.sandbox.join("nowhere"), PathBuf::from("..")];
        for wt in locked.iter().chain([&there]).chain(&unknown) {
            forget(&repo.path, wt).unwrap();
        }
        assert_eq!(repo.git(&["worktree", "list", "--porcelain"]), before);
        assert!(there.join("README.md").exists());
    }
}
