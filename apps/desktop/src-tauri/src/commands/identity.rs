//! Which project a folder belongs to, and who its next commit is by.

use crate::commands::worktree_trust::main_worktree_root;
use crate::git::git_cmd;
use crate::repo_registry::RepoDir;
use crate::worktree::hooks::display_path;
use crate::worktree::record::repo_key;
use serde::Serialize;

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
    name: String,
    email: String,
}

/// The `-c` arguments that make a git command use a profile, to put before the
/// subcommand. None unless both the name and the email are there. The signing
/// key goes with them: the profile's email signed with the global key shows as
/// Unverified on the forges.
pub(crate) fn identity_args(
    name: Option<&str>,
    email: Option<&str>,
    signing_key: Option<&str>,
) -> Vec<String> {
    let given = |v: Option<&str>| v.map(str::trim).filter(|v| !v.is_empty()).map(String::from);
    let (Some(name), Some(email)) = (given(name), given(email)) else {
        return Vec::new();
    };
    let mut entries = vec![format!("user.name={name}"), format!("user.email={email}")];
    entries.extend(given(signing_key).map(|key| format!("user.signingkey={key}")));
    entries
        .into_iter()
        .flat_map(|entry| ["-c".to_string(), entry])
        .collect()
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

fn committer(
    cwd: &RepoDir,
    name: Option<&str>,
    email: Option<&str>,
) -> Result<Option<CommitterIdent>, String> {
    let output = git_cmd()
        .args(identity_args(name, email, None))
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
    identity_name: Option<String>,
    identity_email: Option<String>,
) -> Result<Option<CommitterIdent>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        committer(&cwd, identity_name.as_deref(), identity_email.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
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

    #[test]
    fn a_profile_needs_a_name_and_an_email() {
        let none: Vec<String> = Vec::new();
        assert_eq!(identity_args(Some("Jo"), Some("  "), Some("K")), none);
        assert_eq!(identity_args(None, Some("jo@x"), None), none);
        assert_eq!(
            identity_args(Some(" Jo "), Some("jo@x"), Some(" K ")),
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
    fn the_committer_is_the_profile_unless_the_repository_names_one() {
        let r = TempRepo::new();
        let dir = RepoDir::opened_for_test(&r.path);
        let who = |name, email| {
            let c = committer(&dir, name, email).unwrap().unwrap();
            (c.name, c.email)
        };
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(who(None, None), pair("Test", "test@example.com"));
        assert_eq!(who(Some("Jo"), Some("jo@x")), pair("Jo", "jo@x"));
        r.git(&["config", "committer.name", "Release Bot"]);
        assert_eq!(who(Some("Jo"), Some("jo@x")), pair("Release Bot", "jo@x"));
    }

    #[test]
    fn nobody_to_name_is_no_committer() {
        let r = TempRepo::new();
        r.git(&["config", "user.name", ""]);
        r.git(&["config", "user.email", ""]);
        r.git(&["config", "user.useConfigOnly", "true"]);
        let dir = RepoDir::opened_for_test(&r.path);
        assert_eq!(committer(&dir, None, None).unwrap(), None);
    }
}
