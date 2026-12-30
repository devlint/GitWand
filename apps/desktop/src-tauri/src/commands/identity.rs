//! Which project a folder belongs to, and who its next commit is by.

use crate::commands::worktree_trust::main_worktree_root;
use crate::git::git_cmd;
use crate::repo_registry::RepoDir;
use crate::worktree::hooks::display_path;
use crate::worktree::record::repo_key;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepoIdentityKey {
    /// The same for every spelling of the repository's path and for each of
    /// its worktrees. To compare, not to show or to open.
    key: String,
    /// The main worktree's folder.
    main_root: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub(crate) struct CommitterIdent {
    pub(crate) name: String,
    pub(crate) email: String,
}

/// The profile a command that writes a commit is run with.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommitIdentity {
    name: String,
    email: String,
    signing_key: Option<String>,
}

/// The git settings of a profile. None unless both the name and the email are
/// there. The signing key goes with them: the profile's email signed with the
/// global key shows as Unverified on the forges.
pub(crate) fn identity_entries(
    identity: Option<&CommitIdentity>,
) -> Result<Vec<(String, String)>, String> {
    let Some(identity) = identity else {
        return Ok(Vec::new());
    };
    let (name, email) = (identity.name.trim(), identity.email.trim());
    if name.is_empty() || email.is_empty() {
        return Ok(Vec::new());
    }
    let key = identity.signing_key.as_deref().unwrap_or("").trim();
    let mut entries = Vec::new();
    for (setting, value) in [
        ("user.name", name),
        ("user.email", email),
        ("user.signingkey", key),
    ] {
        if value.contains(['\n', '\r', '\0']) {
            return Err(format!("invalid {setting} in the commit identity"));
        }
        if !value.is_empty() {
            entries.push((setting.to_string(), value.to_string()));
        }
    }
    Ok(entries)
}

/// The `-c` arguments that make a git command use a profile, to put before the
/// subcommand.
///
/// Git forgets them when an operation stops, so its continue takes them again.
pub(crate) fn identity_args(identity: Option<&CommitIdentity>) -> Result<Vec<String>, String> {
    Ok(identity_entries(identity)?
        .into_iter()
        .flat_map(|(setting, value)| ["-c".to_string(), format!("{setting}={value}")])
        .collect())
}

fn key_of(cwd: &RepoDir) -> Result<RepoIdentityKey, String> {
    let root = main_worktree_root(cwd.as_str())?;
    Ok(RepoIdentityKey {
        key: repo_key(&root),
        main_root: display_path(&root),
    })
}

/// `Name <email> 1700000000 +0100`, as `git var` prints it.
fn parse_ident(line: &str) -> Option<CommitterIdent> {
    let (who, _date) = line.trim().rsplit_once("> ")?;
    let (name, email) = who.rsplit_once('<')?;
    Some(CommitterIdent {
        name: name.trim().to_string(),
        email: email.to_string(),
    })
}

pub(crate) fn committer(
    cwd: &RepoDir,
    identity: Option<&CommitIdentity>,
) -> Result<Option<CommitterIdent>, String> {
    let output = git_cmd()
        .args(identity_args(identity)?)
        .args(["var", "GIT_COMMITTER_IDENT"])
        .current_dir(cwd.as_str())
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(parse_ident(&String::from_utf8_lossy(&output.stdout)))
}

#[tauri::command]
pub(crate) async fn repo_identity_key(cwd: RepoDir) -> Result<RepoIdentityKey, String> {
    tauri::async_runtime::spawn_blocking(move || key_of(&cwd))
        .await
        .map_err(|e| e.to_string())?
}

/// The committer git would write with this profile: the environment and
/// `committer.name` win over it. `None` when git has nobody to name, and would
/// refuse the commit.
#[tauri::command]
pub(crate) async fn git_committer_ident(
    cwd: RepoDir,
    identity: Option<CommitIdentity>,
) -> Result<Option<CommitterIdent>, String> {
    tauri::async_runtime::spawn_blocking(move || committer(&cwd, identity.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::ops::git_split_commit;
    use crate::worktree::test_support::TempRepo;
    use std::path::Path;

    fn key(path: &Path) -> RepoIdentityKey {
        key_of(&RepoDir::opened_for_test(path)).unwrap()
    }

    #[test]
    fn a_linked_worktree_has_the_key_of_its_repository() {
        let r = TempRepo::new();
        let linked = r.sandbox.join("task");
        r.git(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "task",
            linked.to_str().unwrap(),
        ]);
        std::fs::create_dir_all(linked.join("src")).unwrap();
        let main = key(&r.path);
        assert_eq!(key(&linked), main);
        assert_eq!(key(&linked.join("src")), main);
        assert_eq!(main.main_root, display_path(&r.path));
        assert_ne!(key(&TempRepo::new().path), main);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_the_repository_has_its_key() {
        let r = TempRepo::new();
        let link = r.sandbox.join("link");
        std::os::unix::fs::symlink(&r.path, &link).unwrap();
        assert_eq!(key(&link), key(&r.path));
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn another_case_of_the_path_has_its_key() {
        let r = TempRepo::new();
        let other = r.sandbox.join("REPO");
        // A volume can be case-sensitive.
        if other.exists() {
            assert_eq!(key(&other), key(&r.path));
        }
    }

    #[test]
    fn a_folder_without_a_main_worktree_has_no_key() {
        let r = TempRepo::new();
        let bare = r.sandbox.join("bare.git");
        r.git(&["clone", "-q", "--bare", ".", bare.to_str().unwrap()]);
        assert!(key_of(&RepoDir::opened_for_test(&bare)).is_err());
    }

    fn profile(name: &str, email: &str, key: Option<&str>) -> CommitIdentity {
        CommitIdentity {
            name: name.into(),
            email: email.into(),
            signing_key: key.map(String::from),
        }
    }

    #[test]
    fn a_profile_needs_a_name_and_an_email() {
        let args = |p: CommitIdentity| identity_args(Some(&p)).unwrap();
        let none: Vec<String> = Vec::new();
        assert_eq!(identity_args(None).unwrap(), none);
        assert_eq!(args(profile("Jo", "  ", Some("K"))), none);
        assert_eq!(args(profile("", "jo@x", None)), none);
        assert_eq!(
            args(profile(" Jo ", "jo@x", Some(" K "))),
            [
                "-c",
                "user.name=Jo",
                "-c",
                "user.email=jo@x",
                "-c",
                "user.signingkey=K"
            ]
        );
    }

    #[test]
    fn a_profile_of_several_lines_is_refused() {
        for p in [
            profile("Jo\nEve", "jo@x", None),
            profile("Jo", "jo@x\r\ny", None),
            profile("Jo", "jo@x", Some("K\0")),
        ] {
            assert!(identity_args(Some(&p)).is_err(), "{p:?}");
        }
    }

    #[test]
    fn the_committer_is_the_profile_unless_the_repository_names_one() {
        let r = TempRepo::new();
        let dir = RepoDir::opened_for_test(&r.path);
        let who = |p: Option<CommitIdentity>| {
            let c = committer(&dir, p.as_ref()).unwrap().unwrap();
            (c.name, c.email)
        };
        let jo = || Some(profile("Jo", "jo@x", None));
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(who(None), pair("Test", "test@example.com"));
        assert_eq!(who(jo()), pair("Jo", "jo@x"));
        r.git(&["config", "committer.name", "Release Bot"]);
        assert_eq!(who(jo()), pair("Release Bot", "jo@x"));
    }

    // Each command that writes a commit is run with a profile, on both
    // backends, in tests/parity/identity.test.mjs.
    #[test]
    fn a_split_commit_stays_by_its_author() {
        let r = TempRepo::new();
        r.write("a.txt", "a\n");
        r.write("b.txt", "b\n");
        r.git(&["add", "-A"]);
        r.git(&[
            "-c",
            "user.name=Zoé <3",
            "-c",
            "user.email=zoe@x",
            "commit",
            "-q",
            "-m",
            "both",
            "--date=@1000000000 +0530",
        ]);
        let author = "--format=%an|%ae|%ad";
        let before = r.git(&["log", "-1", "--date=raw", author]);
        let patch = r.git(&["show", "--format=", "HEAD", "--", "a.txt"]) + "\n";
        tauri::async_runtime::block_on(git_split_commit(
            RepoDir::opened_for_test(&r.path),
            patch,
            "one".into(),
            "two".into(),
            Some(profile("Jo", "jo@x", None)),
        ))
        .unwrap();
        let after = r.git(&["log", "-2", "--date=raw", author]);
        assert_eq!(after, format!("{before}\n{before}"));
        let by = r.git(&["log", "-2", "--format=%s %cn"]);
        assert_eq!(by, "two Jo\none Jo");
    }

    #[test]
    fn nobody_to_name_is_no_committer() {
        let r = TempRepo::new();
        r.git(&["config", "user.name", ""]);
        r.git(&["config", "user.email", ""]);
        r.git(&["config", "user.useConfigOnly", "true"]);
        let dir = RepoDir::opened_for_test(&r.path);
        assert_eq!(committer(&dir, None).unwrap(), None);
    }
}
