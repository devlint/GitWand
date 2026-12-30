//! The `worktree.dir` and `worktree.include` settings (spec §4), read from
//! the **main** worktree. Same validity rules as `parseWorktreeConfig` in
//! `packages/core/src/config.ts`: an invalid entry is dropped.

use super::hooks::{display_path, renamed_without_verbatim, strip_verbatim};
use crate::repo_registry::kept_in;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IncludeMode {
    Copy,
    Symlink,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct IncludeEntry {
    pub path: String,
    pub mode: IncludeMode,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WorktreeSettings {
    pub dir: Option<String>,
    pub include: Vec<IncludeEntry>,
}

fn non_blank(v: Option<&serde_json::Value>) -> Option<String> {
    match v {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn include_entry(v: &serde_json::Value) -> Option<IncludeEntry> {
    match v {
        serde_json::Value::String(s) if !s.trim().is_empty() => Some(IncludeEntry {
            path: s.clone(),
            mode: IncludeMode::Copy,
        }),
        serde_json::Value::Object(o) => {
            let path = non_blank(o.get("path"))?;
            let mode = match o.get("mode") {
                None => IncludeMode::Copy,
                Some(serde_json::Value::String(m)) if m == "copy" => IncludeMode::Copy,
                Some(serde_json::Value::String(m)) if m == "symlink" => IncludeMode::Symlink,
                Some(_) => return None,
            };
            Some(IncludeEntry { path, mode })
        }
        _ => None,
    }
}

/// `.worktreeinclude`: one path or pattern per line, `#` comments, blank
/// lines skipped, all copied.
fn parse_worktreeinclude(text: &str) -> Vec<IncludeEntry> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| IncludeEntry {
            path: l.to_string(),
            mode: IncludeMode::Copy,
        })
        .collect()
}

pub(crate) fn read_settings(main_root: &Path) -> WorktreeSettings {
    let text = crate::commands::ops::read_gitwandrc_text(main_root);
    let wt = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("worktree").cloned());
    let dir = non_blank(wt.as_ref().and_then(|w| w.get("dir")));
    let mut include: Vec<IncludeEntry> = wt
        .as_ref()
        .and_then(|w| w.get("include"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(include_entry).collect())
        .unwrap_or_default();
    if let Ok(file) = std::fs::read_to_string(main_root.join(".worktreeinclude")) {
        for e in parse_worktreeinclude(&file) {
            // The `.gitwandrc` entry wins: only it can say `symlink`.
            if !include.iter().any(|x| x.path == e.path) {
                include.push(e);
            }
        }
    }
    WorktreeSettings { dir, include }
}

/// Where new worktrees go: an absolute `dir` as is, a relative one under the
/// main worktree, otherwise the sibling `<main>.worktrees`. A submodule's main root is in the
/// superproject's git folder: its worktrees go beside the outermost one, in
/// `<super>-<sub>.worktrees`.
pub(crate) fn worktrees_dir(main_root: &Path, s: &WorktreeSettings) -> PathBuf {
    match &s.dir {
        Some(d) if Path::new(d).is_absolute() => PathBuf::from(d),
        Some(d) => main_root.join(d),
        None => {
            if let Some((outermost, checkout)) = kept_in(main_root) {
                let below = checkout.strip_prefix(&outermost).unwrap_or(&checkout);
                let names: Vec<_> = outermost
                    .file_name()
                    .into_iter()
                    .chain(below.iter())
                    .map(|n| n.to_string_lossy())
                    .collect();
                let beside = outermost.parent().unwrap_or(&outermost);
                return PathBuf::from(display_path(
                    &beside.join(format!("{}.worktrees", names.join("-"))),
                ));
            }
            let name = main_root
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "repo".to_string());
            main_root
                .parent()
                .unwrap_or(main_root)
                .join(format!("{name}.worktrees"))
        }
    }
}

/// The error of a creation in a folder only the repository's settings chose,
/// followed by that folder. The frontend reads it (`worktreeDirConsent.ts`).
pub(crate) const UNCONFIRMED_DIR: &str = "worktree-dir-unconfirmed: ";

/// A resolved folder as git, `cmd.exe` and the user can read it: without the
/// `\\?\` that `canonicalize` adds on Windows. A name that only that prefix
/// allows is refused: without it, another folder would be used than the one
/// that was checked.
fn plain_spelling(p: &Path, windows: bool) -> Result<PathBuf, String> {
    if !windows {
        return Ok(p.to_path_buf());
    }
    let given = p.to_string_lossy();
    let plain = strip_verbatim(&given);
    if plain != given && renamed_without_verbatim(&given) {
        return Err(format!("Not a usable folder: {plain}"));
    }
    Ok(PathBuf::from(plain))
}

/// Where `d` leads from the main worktree, links followed. What does not
/// exist yet is kept as written: there is no link in it. Looked up and returned
/// in its plain spelling, the one git gets.
fn resolve_dir(main_root: &Path, d: &Path) -> Result<PathBuf, String> {
    let mut out = if d.is_absolute() {
        PathBuf::new()
    } else {
        plain_spelling(main_root, cfg!(windows))?
    };
    for c in d.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Prefix(_) | Component::RootDir => out.push(c),
            Component::Normal(_) => {
                out.push(c);
                match out.symlink_metadata() {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    // A link that leads nowhere is an error here.
                    _ => {
                        let real = out
                            .canonicalize()
                            .map_err(|e| format!("cannot resolve {}: {e}", out.display()))?;
                        out = plain_spelling(&real, cfg!(windows))?;
                    }
                }
            }
        }
    }
    plain_spelling(&out, cfg!(windows))
}

/// Whether a resolved folder is git's own: named like one, or below a folder
/// laid out like one (a bare repository).
fn in_git_folder(dir: &Path) -> bool {
    dir.components().any(|c| match c {
        Component::Normal(n) => crate::commands::ops::is_git_folder_name(&n.to_string_lossy()),
        _ => false,
    }) || dir
        .ancestors()
        .any(|a| a.join("HEAD").is_file() && a.join("objects").is_dir() && a.join("refs").is_dir())
}

/// The usual places, which need no question: inside the main worktree, or a
/// visible folder directly beside it.
fn is_usual_place(main_root: &Path, dir: &Path) -> bool {
    dir.starts_with(main_root)
        || (dir.parent().is_some()
            && dir.parent() == main_root.parent()
            && dir
                .file_name()
                .is_some_and(|n| !n.to_string_lossy().starts_with('.')))
}

/// `worktrees_dir` as the frontend shows it and fills a path in from it:
/// links and `..` resolved, so the user reads where it really is.
pub(crate) fn shown_dir(main_root: &Path, s: &WorktreeSettings) -> String {
    let resolved = s
        .dir
        .as_ref()
        .and_then(|d| resolve_dir(main_root, Path::new(d)).ok());
    match resolved {
        Some(dir) => display_path(&dir),
        None => display_path(&worktrees_dir(main_root, s)),
    }
}

/// What a creation request says about the folder of the settings.
#[derive(Debug, Default)]
pub(crate) struct DirConsent {
    /// The folder the user accepted, as the refusal gave it.
    pub confirmed: Option<String>,
    /// The request's path was filled in from the settings, not by the user.
    pub path_from_settings: bool,
}

/// `worktree.dir` comes with the clone: resolves it, and refuses a git folder,
/// or an unusual place the user has not confirmed. `filled` is a worktree path
/// filled in from the setting: it is checked and returned instead of the
/// folder. Without the setting, which may be gone since, a `filled` path is
/// checked against the default folder; that one is not the repository's choice.
pub(crate) fn checked_dir(
    main_root: &Path,
    s: &WorktreeSettings,
    filled: Option<&Path>,
    confirmed: Option<&str>,
) -> Result<PathBuf, String> {
    let main_root = &plain_spelling(main_root, cfg!(windows))?;
    if s.dir.is_none() && filled.is_none() {
        return Ok(worktrees_dir(main_root, s));
    }
    let dir = match &s.dir {
        Some(d) => resolve_dir(main_root, Path::new(d))?,
        None => resolve_dir(main_root, &worktrees_dir(main_root, s))?,
    };
    let path = match filled {
        Some(p) => resolve_dir(main_root, p)?,
        None => dir.clone(),
    };
    // One question for the whole folder, unless a link below it leads out.
    let place = match path.parent() {
        Some(parent) if !path.starts_with(&dir) => parent,
        _ => &dir,
    };
    let default = s.dir.is_none() && place == dir;
    // The default folder may already be in one when the repository itself is;
    // the registry says whether it can be used.
    if in_git_folder(&path) && !(default && in_git_folder(&dir)) {
        return Err(format!(
            "The worktree folder set by this repository is in a git folder: {}",
            display_path(place)
        ));
    }
    let asked = display_path(place);
    if !default && !is_usual_place(main_root, place) && confirmed != Some(asked.as_str()) {
        return Err(format!("{UNCONFIRMED_DIR}{asked}"));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    #[test]
    fn settings_reads_dir_and_include_and_worktreeinclude() {
        let repo = TempRepo::new();
        repo.write(
            ".gitwandrc",
            r#"{"worktree":{"dir":"wt","include":[".env",{"path":"a","mode":"symlink"},{"path":"b","mode":"bad"},3]}}"#,
        );
        repo.write(".worktreeinclude", "# c\n\n.env\nsecrets/\n");
        let s = read_settings(&repo.path);
        assert_eq!(s.dir.as_deref(), Some("wt"));
        assert_eq!(
            s.include,
            vec![
                IncludeEntry {
                    path: ".env".into(),
                    mode: IncludeMode::Copy
                },
                IncludeEntry {
                    path: "a".into(),
                    mode: IncludeMode::Symlink
                },
                IncludeEntry {
                    path: "secrets/".into(),
                    mode: IncludeMode::Copy
                },
            ]
        );
    }

    #[test]
    fn worktrees_dir_defaults_to_sibling() {
        let main = Path::new("/x/repo");
        assert_eq!(
            worktrees_dir(main, &WorktreeSettings::default()),
            PathBuf::from("/x/repo.worktrees")
        );
        let rel = WorktreeSettings {
            dir: Some("wt".into()),
            include: vec![],
        };
        assert_eq!(worktrees_dir(main, &rel), PathBuf::from("/x/repo/wt"));
        let abs = WorktreeSettings {
            dir: Some("/abs".into()),
            include: vec![],
        };
        assert_eq!(worktrees_dir(main, &abs), PathBuf::from("/abs"));
    }

    fn with_dir(dir: &str) -> WorktreeSettings {
        WorktreeSettings {
            dir: Some(dir.into()),
            include: vec![],
        }
    }

    fn check(repo: &TempRepo, dir: &str) -> Result<PathBuf, String> {
        checked_dir(&repo.path, &with_dir(dir), None, None)
    }

    #[test]
    fn usual_places_need_no_question() {
        let repo = TempRepo::new();
        let sibling = repo.sandbox.join("trees");
        for (dir, expected) in [
            ("wt", repo.path.join("wt")),
            (".worktrees/a b/é", repo.path.join(".worktrees/a b/é")),
            ("missing/../wt", repo.path.join("wt")),
            (".", repo.path.clone()),
            ("../trees", sibling.clone()),
            (sibling.to_str().unwrap(), sibling.clone()),
            ("../repo", repo.path.clone()),
        ] {
            assert_eq!(check(&repo, dir), Ok(expected), "{dir}");
        }
        let default = checked_dir(&repo.path, &WorktreeSettings::default(), None, None);
        assert_eq!(default, Ok(repo.sandbox.join("repo.worktrees")));
    }

    #[test]
    fn other_places_are_refused_until_confirmed() {
        let repo = TempRepo::new();
        let sandbox = &repo.sandbox;
        for (dir, folder) in [
            ("..", sandbox.clone()),
            ("../.hidden", sandbox.join(".hidden")),
            ("../a/b", sandbox.join("a/b")),
            ("wt/../../a/b", sandbox.join("a/b")),
            (sandbox.join("a/b").to_str().unwrap(), sandbox.join("a/b")),
        ] {
            let shown = display_path(&folder);
            assert_eq!(
                check(&repo, dir),
                Err(format!("worktree-dir-unconfirmed: {shown}")),
                "{dir}"
            );
            let s = with_dir(dir);
            let ok = checked_dir(&repo.path, &s, None, Some(&shown));
            assert_eq!(ok, Ok(folder), "{dir}");
            let other = checked_dir(&repo.path, &s, None, Some("/elsewhere"));
            assert!(other.is_err(), "{dir}");
        }
    }

    #[test]
    fn git_folders_are_refused_even_confirmed() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        for (dir, folder) in [
            (".git", repo.path.join(".git")),
            (".git/hooks", repo.path.join(".git/hooks")),
            ("wt/.GIT/x", repo.path.join("wt/.GIT/x")),
            ("../remote.git", repo.sandbox.join("remote.git")),
            ("../remote.git/x", repo.sandbox.join("remote.git/x")),
        ] {
            let err = checked_dir(
                &repo.path,
                &with_dir(dir),
                None,
                Some(&display_path(&folder)),
            )
            .unwrap_err();
            assert!(err.contains("is in a git folder"), "{dir}: {err}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed() {
        use std::os::unix::fs::symlink;
        let repo = TempRepo::new();
        let outside = repo.sandbox.join("a/b/c");
        std::fs::create_dir_all(&outside).unwrap();
        symlink(&outside, repo.path.join("out")).unwrap();
        symlink(".git", repo.path.join("meta")).unwrap();
        symlink("nowhere", repo.path.join("dead")).unwrap();
        for dir in ["out", "out/x"] {
            let folder = outside.join(dir.strip_prefix("out/").unwrap_or(""));
            let folder = folder.components().collect::<PathBuf>();
            assert_eq!(
                check(&repo, dir),
                Err(format!("worktree-dir-unconfirmed: {}", folder.display()))
            );
        }
        // `..` after a link starts from where the link leads.
        assert_eq!(
            check(&repo, "out/../../../c/d"),
            Err(format!(
                "worktree-dir-unconfirmed: {}",
                repo.sandbox.join("c/d").display()
            ))
        );
        assert!(check(&repo, "meta/x")
            .unwrap_err()
            .contains("in a git folder"));
        assert!(check(&repo, "dead").is_err());

        // A path filled in from a usual folder, through a link below it.
        std::fs::create_dir_all(repo.path.join("wt")).unwrap();
        symlink(&outside, repo.path.join("wt/feature")).unwrap();
        let filled =
            |p: &str| checked_dir(&repo.path, &with_dir("wt"), Some(&repo.path.join(p)), None);
        assert_eq!(filled("wt/fix/x"), Ok(repo.path.join("wt/fix/x")));
        assert_eq!(
            filled("wt/feature/x"),
            Err(format!("worktree-dir-unconfirmed: {}", outside.display()))
        );
        assert_eq!(
            filled("wt/feature"),
            Err(format!(
                "worktree-dir-unconfirmed: {}",
                repo.sandbox.join("a/b").display()
            ))
        );
    }

    /// The setting may be gone since the path was filled in from it.
    #[test]
    fn a_filled_path_is_checked_without_the_setting() {
        let repo = TempRepo::new();
        let none = WorktreeSettings::default();
        let filled = |p: &Path| checked_dir(&repo.path, &none, Some(p), None);
        for path in [
            repo.sandbox.join("repo.worktrees/feature/x"),
            repo.path.join("wt/x"),
        ] {
            assert_eq!(filled(&path), Ok(path));
        }
        let folder = repo.sandbox.join("a/b");
        let path = folder.join("x");
        let shown = display_path(&folder);
        assert_eq!(
            filled(&path),
            Err(format!("worktree-dir-unconfirmed: {shown}"))
        );
        assert_eq!(
            checked_dir(&repo.path, &none, Some(&path), Some(&shown)),
            Ok(path)
        );
        assert!(filled(&repo.path.join(".git/x"))
            .unwrap_err()
            .contains("in a git folder"));
    }

    /// A submodule's main root is in the git folder of the repository above:
    /// its default folder is beside that repository, and needs no question.
    #[test]
    fn a_submodule_keeps_its_default_folder_and_never_uses_a_git_folder() {
        let lib = TempRepo::new();
        let repo = TempRepo::new();
        let url = lib.path.to_str().unwrap();
        let allow = "protocol.file.allow=always";
        repo.git(&["-c", allow, "submodule", "add", "-q", url, "libs/sub"]);
        let root = repo.path.join(".git/modules/libs/sub");
        let none = WorktreeSettings::default();
        let dir = repo.sandbox.join("repo-libs-sub.worktrees");
        assert_eq!(checked_dir(&root, &none, None, None), Ok(dir.clone()));
        let path = dir.join("x");
        assert_eq!(checked_dir(&root, &none, Some(&path), None), Ok(path));
        assert_eq!(PathBuf::from(shown_dir(&root, &none)), dir);
        for inside in [".git/hooks/x", ".git/modules/libs/sub.worktrees/x"] {
            let p = repo.path.join(inside);
            let folder = display_path(p.parent().unwrap());
            let err = checked_dir(&root, &none, Some(&p), Some(&folder)).unwrap_err();
            assert!(err.contains("is in a git folder"), "{inside}: {err}");
        }
        // A relative setting starts from the main root, a git folder here.
        let err = checked_dir(&root, &with_dir("wt"), None, None).unwrap_err();
        assert!(err.contains("is in a git folder"), "{err}");
    }

    /// The user's own link, not one of the repository's.
    #[cfg(unix)]
    #[test]
    fn the_default_folder_may_be_a_link() {
        let repo = TempRepo::new();
        let elsewhere = repo.sandbox.join("disk/trees");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let default = repo.sandbox.join("repo.worktrees");
        std::os::unix::fs::symlink(&elsewhere, &default).unwrap();
        let none = WorktreeSettings::default();
        assert_eq!(
            checked_dir(&repo.path, &none, Some(&default.join("x")), None),
            Ok(elsewhere.join("x"))
        );
    }

    #[test]
    fn a_resolved_folder_has_no_verbatim_prefix() {
        let plain = |p: &str| plain_spelling(Path::new(p), true);
        for (given, expected) in [
            (r"\\?\C:\r\wt", r"C:\r\wt"),
            (r"\\?\UNC\srv\share\wt", r"\\srv\share\wt"),
            (r"C:\r\wt", r"C:\r\wt"),
            (r"\\srv\share\wt", r"\\srv\share\wt"),
        ] {
            assert_eq!(plain(given), Ok(PathBuf::from(expected)));
        }
        // Without the prefix, Windows would name another folder.
        assert!(plain(r"\\?\C:\r\link.").is_err());
        assert!(plain(r"\\?\C:\r\a \b").is_err());
        let unix = Path::new("/r/a ./b");
        assert_eq!(plain_spelling(unix, false), Ok(unix.to_path_buf()));
    }

    #[test]
    fn a_filled_path_asks_about_the_whole_folder() {
        let repo = TempRepo::new();
        let folder = repo.sandbox.join("a/b");
        let s = with_dir("../a/b");
        let path = folder.join("feature/x");
        assert_eq!(
            checked_dir(&repo.path, &s, Some(&path), None),
            Err(format!(
                "worktree-dir-unconfirmed: {}",
                display_path(&folder)
            ))
        );
        assert_eq!(
            checked_dir(&repo.path, &s, Some(&path), Some(&display_path(&folder))),
            Ok(path)
        );
    }
}
