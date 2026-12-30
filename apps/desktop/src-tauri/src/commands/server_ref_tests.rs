//! Names that come from a remote or a forge answer, not from what the user
//! types: git must read them as names, never as an option nor as a refspec.
//! The dev-server's side is `tests/parity/server-ref-names.test.mjs`.

use super::{azure, bitbucket, files, gh, gitea, gitlab, ops, read};
use crate::git::resolve_default_branch;
use crate::repo_registry::RepoDir;
use crate::worktree::base::resolve_default_base;
use crate::worktree::create::{create_worktree, CreateRequest};
use crate::worktree::record::Kind;
use crate::worktree::test_support::{git_at, TempRepo};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::async_runtime::block_on;

const T: Duration = Duration::from_secs(20);

/// Leaves `<sandbox>/ran` behind when git runs it.
#[cfg(unix)]
fn program(repo: &TempRepo) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let marker = repo.sandbox.join("ran");
    let program = repo.sandbox.join("program.sh");
    std::fs::write(
        &program,
        format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker.display()),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    (program, marker)
}

/// `origin/HEAD` points at `branch`, which `origin` really has.
fn origin_head_at(repo: &TempRepo, branch: &str) {
    let head = repo.git(&["rev-parse", "main"]);
    let tracking = format!("refs/remotes/origin/{branch}");
    repo.git(&["push", "-q", "origin", &format!("main:refs/heads/{branch}")]);
    repo.git(&["update-ref", &tracking, &head]);
    repo.git(&["symbolic-ref", "refs/remotes/origin/HEAD", &tracking]);
}

/// `origin` moves `branch` on, unknown to the tracking ref: the new commit.
fn move_on(repo: &TempRepo, branch: &str) -> String {
    let tracking = format!("refs/remotes/origin/{branch}");
    let old = repo.git(&["rev-parse", &tracking]);
    let tree = repo.git(&["rev-parse", "main^{tree}"]);
    let new = repo.git(&["commit-tree", &tree, "-p", &old, "-m", "moved on"]);
    repo.git(&[
        "push",
        "-q",
        "origin",
        &format!("{new}:refs/heads/{branch}"),
    ]);
    repo.git(&["update-ref", &tracking, &old]);
    new
}

fn cwd(repo: &TempRepo) -> String {
    repo.path.to_str().unwrap().to_string()
}

fn opened(repo: &TempRepo) -> RepoDir {
    RepoDir::opened_for_test(&repo.path)
}

fn exists(repo: &TempRepo, name: &str) -> bool {
    Path::new(&repo.path).join(name).exists()
}

#[test]
fn ordinary_names_keep_working() {
    for branch in ["feature/é+1", "a@b", "v1.x"] {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        origin_head_at(&repo, branch);
        let tracking = format!("refs/remotes/origin/{branch}");
        let moved = move_on(&repo, branch);
        let base = resolve_default_base(&repo.path, T).unwrap();
        assert_eq!(base.base_ref, format!("origin/{branch}"));
        assert_eq!(base.fallback_reason, None, "{branch}");
        assert_eq!(base.commit, moved);
        assert_eq!(repo.git(&["rev-parse", &tracking]), moved);
        let moved = move_on(&repo, branch);
        azure::fetch_pr_branches(&cwd(&repo), branch, "main").unwrap();
        assert_eq!(repo.git(&["rev-parse", &tracking]), moved);
        azure::checkout_source(&cwd(&repo), branch).unwrap();
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), branch);
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["branch", "-D", branch]);
        bitbucket::checkout_branch(&cwd(&repo), branch).unwrap();
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), branch);
        block_on(ops::git_delete_remote_branch(
            opened(&repo),
            "origin".into(),
            branch.into(),
        ))
        .unwrap();
        assert_eq!(repo.git(&["ls-remote", "--heads", "origin", branch]), "");
    }
}

#[test]
fn an_ordinary_tag_is_pushed() {
    let repo = TempRepo::new();
    repo.add_bare_origin();
    // A branch of the same name does not make the push ambiguous.
    repo.git(&["branch", "v1"]);
    repo.git(&["tag", "v1"]);
    let push = |tag: &str| {
        block_on(ops::git_push_tags(
            opened(&repo),
            "origin".into(),
            "single".into(),
            Some(tag.into()),
        ))
    };
    push("v1").unwrap();
    assert!(repo
        .git(&["ls-remote", "--tags", "origin"])
        .ends_with("refs/tags/v1"));
}

#[cfg(unix)]
#[test]
fn the_default_branch_of_a_remote_is_never_an_option() {
    let repo = TempRepo::new();
    repo.add_bare_origin();
    let (program, marker) = program(&repo);
    origin_head_at(&repo, &format!("--upload-pack={}", program.display()));
    let base = resolve_default_base(&repo.path, T).unwrap();
    assert!(!marker.exists(), "git ran the program the remote names");
    // The next step of the search, as when the remote names no branch.
    assert_eq!(base.base_ref, "origin/main");
}

/// A clone takes the name of the remote's HEAD for its own branch too.
#[cfg(unix)]
#[test]
fn the_head_of_a_clone_is_never_an_option() {
    let repo = TempRepo::new();
    let bare = repo.add_bare_origin();
    let (program, marker) = program(&repo);
    let head = format!("refs/heads/--upload-pack={}", program.display());
    git_at(&bare, &["update-ref", &head, "main"]);
    git_at(&bare, &["symbolic-ref", "HEAD", &head]);
    git_at(&bare, &["update-ref", "-d", "refs/heads/main"]);
    git_at(
        &repo.sandbox,
        &["clone", "-q", bare.to_str().unwrap(), "clone"],
    );
    let clone = repo.sandbox.join("clone");
    assert_eq!(git_at(&clone, &["symbolic-ref", "HEAD"]), head);

    let base = resolve_default_base(&clone, T).unwrap();
    assert!(!marker.exists(), "git ran the program the remote names");
    assert_eq!(base.fallback_reason.as_deref(), Some("no-default-branch"));
    // The worktree manager sends this back as the base.
    assert_eq!(base.base_ref, "HEAD");
    let request = CreateRequest {
        name: "task".into(),
        base: None,
        branch: None,
        path: None,
        kind: Kind::Manual,
        source: None,
    };
    let created = create_worktree(&clone, request, T).unwrap();
    assert!(!marker.exists(), "git ran the program the remote names");
    assert_eq!(created.base.commit, git_at(&clone, &["rev-parse", "HEAD"]));
}

#[cfg(unix)]
#[test]
fn the_branch_of_a_pull_request_is_never_an_option() {
    let repo = TempRepo::new();
    repo.add_bare_origin();
    let (program, marker) = program(&repo);
    let branch = format!("--upload-pack={}", program.display());
    let dir = cwd(&repo);
    assert!(azure::fetch_pr_branches(&dir, &branch, "main").is_err());
    assert!(azure::fetch_pr_branches(&dir, "main", &branch).is_err());
    assert!(azure::checkout_source(&dir, &branch).is_err());
    assert!(bitbucket::checkout_branch(&dir, &branch).is_err());
    assert!(!marker.exists(), "git ran the program the forge names");
}

#[test]
fn the_branch_of_a_pull_request_is_never_a_refspec() {
    let repo = TempRepo::new();
    repo.add_bare_origin();
    repo.git(&["push", "-q", "origin", "main:x"]);
    repo.git(&["branch", "work"]);
    repo.commit("a.txt", "a", "second");
    repo.git(&["branch", "-f", "work"]);
    let before = repo.git(&["rev-parse", "work"]);
    let dir = cwd(&repo);
    let spec = "+x:refs/heads/work";
    assert!(azure::fetch_pr_branches(&dir, spec, "main").is_err());
    assert!(azure::checkout_source(&dir, spec).is_err());
    assert!(bitbucket::checkout_branch(&dir, spec).is_err());
    assert_eq!(repo.git(&["rev-parse", "work"]), before);
}

#[cfg(unix)]
#[test]
fn a_listed_branch_tag_or_remote_is_never_an_option_of_push() {
    let repo = TempRepo::new();
    let bare = repo.add_bare_origin();
    let (program, marker) = program(&repo);
    // With an upstream, a push that names no ref has one to send.
    repo.git(&["branch", "-u", "origin/main"]);
    let receive = format!("--receive-pack={}", program.display());
    let upload = format!("--upload-pack={}", program.display());
    let origin = || "origin".to_string();
    assert!(block_on(ops::git_delete_remote_branch(
        opened(&repo),
        origin(),
        receive.clone()
    ))
    .is_err());
    assert!(block_on(ops::git_push_tags(
        opened(&repo),
        origin(),
        "single".into(),
        Some(receive.clone())
    ))
    .is_err());
    assert!(!marker.exists(), "git ran the program a ref names");
    // Nor what git takes without it being a remote's name.
    let bare = bare.to_str().unwrap().to_string();
    for remote in [receive, upload, String::new(), ".".into(), bare] {
        assert!(
            block_on(ops::git_delete_remote_branch(
                opened(&repo),
                remote.clone(),
                "main".into()
            ))
            .is_err(),
            "{remote}"
        );
        assert!(
            block_on(ops::git_push_tags(
                opened(&repo),
                remote.clone(),
                "all".into(),
                None
            ))
            .is_err(),
            "{remote}"
        );
        assert!(
            block_on(ops::git_delete_remote_tag(
                opened(&repo),
                remote.clone(),
                "v1".into()
            ))
            .is_err(),
            "{remote}"
        );
        repo.git(&["tag", "-f", "v1"]);
        assert!(
            block_on(ops::git_unpushed_tags(opened(&repo), remote.clone())).is_err(),
            "{remote}"
        );
    }
    assert!(!marker.exists());
}

/// `git log`, `git diff` and `git shortlog` write to `--output=<file>`.
#[test]
fn a_branch_is_never_an_option_of_log_or_diff() {
    let repo = TempRepo::new();
    let branch = "--output=written";
    // As a clone whose HEAD has that name leaves it.
    repo.git(&["update-ref", "refs/heads/--output=written", "HEAD"]);
    let name = || branch.to_string();
    assert!(block_on(read::git_log(
        opened(&repo),
        None,
        None,
        None,
        None,
        Some(name()),
        None,
        None
    ))
    .is_err());
    assert!(!exists(&repo, "written"), "log");
    assert!(block_on(read::git_rev_count(opened(&repo), Some(name()), None, None)).is_err());
    assert!(block_on(files::folder_diff(opened(&repo), name(), String::new())).is_err());
    assert!(block_on(files::folder_diff(opened(&repo), "HEAD".into(), name())).is_err());
    assert!(!exists(&repo, "written"), "folder diff");
    assert!(block_on(files::read_file_at_revision(
        opened(&repo),
        name(),
        "README.md".into()
    ))
    .is_err());
    assert!(!exists(&repo, "written:README.md"), "show");
    assert!(block_on(read::preview_merge(opened(&repo), name())).is_err());
    assert!(block_on(ops::git_conflict_check(opened(&repo), name())).is_err());
    let authors = block_on(ops::git_branch_top_authors(
        opened(&repo),
        vec!["main".into(), name()],
        None,
    ))
    .unwrap();
    assert_eq!(
        authors
            .iter()
            .map(|a| a.branch.as_str())
            .collect::<Vec<_>>(),
        ["main"]
    );
    assert!(!exists(&repo, "written"), "top authors");
}

#[test]
fn the_default_branch_is_never_an_option() {
    let repo = TempRepo::new();
    let dir = cwd(&repo);
    // The last step: the current branch, whatever the clone called it.
    repo.git(&["update-ref", "refs/heads/--output=written", "HEAD"]);
    repo.git(&["symbolic-ref", "HEAD", "refs/heads/--output=written"]);
    repo.git(&["branch", "-D", "main"]);
    assert_eq!(resolve_default_branch(&dir, None), "main");
    // Nor a configured name `git rev-parse` would answer as an option.
    assert_eq!(resolve_default_branch(&dir, Some("--all")), "main");
}

/// `origin/-f` is listed like any branch, and switching to it asks for `-f`.
#[test]
fn a_listed_branch_is_never_an_option_of_checkout() {
    let repo = TempRepo::new();
    repo.git(&["update-ref", "refs/heads/-f", "HEAD"]);
    repo.write("README.md", "not committed\n");
    let refused = |r: Result<(), String>, what: &str| {
        let err = r.expect_err(what);
        assert!(err.starts_with("not a revision"), "{what}: {err}");
    };
    let switched = block_on(ops::git_switch_branch(opened(&repo), "-f".into(), None));
    let kept = || std::fs::read_to_string(repo.path.join("README.md")).unwrap();
    assert_eq!(kept(), "not committed\n", "switch");
    refused(switched.map(|_| ()), "switch");
    let checked_out = block_on(ops::git_checkout_commit(opened(&repo), "-f".into(), None));
    assert_eq!(kept(), "not committed\n", "checkout");
    refused(checked_out.map(|_| ()), "checkout");
}

#[test]
fn a_listed_branch_is_never_an_option_of_the_branch_commands() {
    let repo = TempRepo::new();
    repo.git(&["branch", "work"]);
    let refused = |r: Result<(), String>, what: &str| {
        let err = r.expect_err(what);
        assert!(err.starts_with("not a revision"), "{what}: {err}");
    };
    let opt = || "--quiet".to_string();
    let merged = block_on(ops::git_merge(opened(&repo), opt(), None, None));
    refused(merged.map(|_| ()), "merge");
    for checkout in [false, true] {
        for (name, start) in [("new".to_string(), Some(opt())), (opt(), None)] {
            let made = block_on(ops::git_create_branch(opened(&repo), name, checkout, start));
            refused(made, "create");
        }
    }
    let deleted = block_on(ops::git_delete_branch(opened(&repo), opt(), true));
    refused(deleted, "delete");
    for (old, new) in [(opt(), "work2".to_string()), ("work".to_string(), opt())] {
        refused(
            block_on(ops::git_rename_branch(opened(&repo), old, new)),
            "rename",
        );
    }
    let rebased = block_on(ops::git_interactive_rebase(
        opened(&repo),
        "--exec=touch ran".into(),
        vec!["noop".into()],
        None,
    ));
    refused(rebased.map(|_| ()), "rebase");
    let tree = repo.sandbox.join("tree").to_string_lossy().to_string();
    let added = block_on(ops::git_worktree_add(opened(&repo), tree, opt(), None));
    refused(added.map(|_| ()), "worktree add");
    assert_eq!(
        repo.git(&["branch", "--format=%(refname:short)"]),
        "main\nwork"
    );
}

/// Set for the child half of the test below.
#[cfg(unix)]
const CHECKOUT_CHILD: &str = "GITWAND_FORGE_CHECKOUT_CHILD";

/// The checkouts of a pull request still work in an opened repository. They run
/// in a child process, whose `PATH` and keychain can be replaced: nothing here
/// reaches a forge, a real tool of one, or an account.
#[cfg(unix)]
#[test]
fn a_pull_request_is_checked_out_in_an_opened_repository() {
    use std::os::unix::fs::PermissionsExt;
    let repo = TempRepo::new();
    let bin = repo.sandbox.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let checkout = r#"[ "$2" = checkout ] && exec git checkout -q work; exit 1"#;
    // One answer for every request of the child: a pull request, and a list.
    let answer = r#"{"source":{"branch":{"name":"work"},"commit":{"hash":"abc"}},"sourceRefName":"refs/heads/work","targetRefName":"refs/heads/main","nickname":"me","values":[{"uuid":"1","id":5,"title":"lint","path":"a.rs","line":3,"severity":"HIGH","new":{"path":"a.rs"}}]}"#;
    let curl = format!("cat >/dev/null; printf '%s\\n__GW_HTTP_STATUS__200' '{answer}'");
    for (tool, script) in [
        ("gh", checkout),
        ("glab", checkout),
        ("az", "exit 1"),
        ("curl", &curl),
    ] {
        let path = bin.join(tool);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = std::env::var("PATH").unwrap_or_default();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    for token in [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GITLAB_TOKEN",
        "GITLAB_ACCESS_TOKEN",
    ] {
        child.env_remove(token);
    }
    let name = "commands::server_ref_tests::checkouts_of_the_child";
    let out = child
        .args(["--exact", name, "--nocapture"])
        .env(CHECKOUT_CHILD, "1")
        .env("PATH", format!("{}:{path}", bin.display()))
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success() && said.contains("1 passed"),
        "{said}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// An account for Azure and Bitbucket, none for GitHub (its `gh` path).
#[cfg(unix)]
struct TestKeychain;

#[cfg(unix)]
impl keyring_core::api::CredentialStoreApi for TestKeychain {
    fn vendor(&self) -> String {
        "gitwand tests".to_string()
    }

    fn id(&self) -> String {
        "gitwand tests".to_string()
    }

    fn build(
        &self,
        service: &str,
        user: &str,
        _modifiers: Option<&std::collections::HashMap<&str, &str>>,
    ) -> keyring_core::Result<keyring_core::Entry> {
        let empty = keyring_core::mock::Store::new()?;
        let entry = empty.build(service, user, None)?;
        if service != crate::commands::github_api::GH_SERVICE {
            entry.set_password("user:secret")?;
        }
        Ok(entry)
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// Does nothing unless the test above started it.
#[cfg(unix)]
#[test]
fn checkouts_of_the_child() {
    if std::env::var_os(CHECKOUT_CHILD).is_none() {
        return;
    }
    keyring_core::set_default_store(std::sync::Arc::new(TestKeychain));
    let repo = TempRepo::new();
    let bare = repo.add_bare_origin();
    repo.git(&["push", "-q", "origin", "main:work"]);
    git_at(&bare, &["update-ref", "refs/pull/1/head", "main"]);
    let checked_out = |what: &str, branch: &str, done: Result<(), String>| {
        done.unwrap_or_else(|e| panic!("{what}: {e}"));
        let head = repo.git(&["symbolic-ref", "--short", "HEAD"]);
        assert_eq!(head, branch, "{what}");
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["branch", "-q", "-D", branch]);
    };
    let dir = || opened(&repo);

    // `gh` and `glab` do the checkout themselves.
    repo.git(&["fetch", "-q", "origin"]);
    checked_out("GitHub", "work", block_on(gh::gh_checkout_pr(dir(), 1)));
    checked_out("GitLab", "work", block_on(gitlab::gl_checkout_mr(dir(), 1)));
    let checkout = gitea::gitea_checkout_pr(dir(), 1);
    checked_out("Gitea", "pr-1", block_on(checkout));

    // Local folders whose paths read as an address of each forge.
    let origin_at = |path: &str| {
        let forge = repo.sandbox.join(path);
        std::fs::create_dir_all(forge.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&bare, &forge).unwrap();
        repo.git(&["remote", "set-url", "origin", forge.to_str().unwrap()]);
    };
    origin_at("ssh.dev.azure.com:v3/org/project/app");
    let checkout = azure::az_checkout_pr(dir(), 1);
    checked_out("Azure", "work", block_on(checkout));
    // The reads that fetch the pull request's branches first.
    let read = repo.sandbox.join("elsewhere");
    git_at(
        &repo.sandbox,
        &[
            "clone",
            "-q",
            "-b",
            "work",
            bare.to_str().unwrap(),
            "elsewhere",
        ],
    );
    std::fs::write(read.join("new.txt"), "new\n").unwrap();
    git_at(&read, &["add", "."]);
    git_at(
        &read,
        &[
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "new",
        ],
    );
    git_at(&read, &["push", "-q", "origin", "work"]);
    assert_eq!(block_on(azure::az_pr_files(dir(), 1)).unwrap(), ["new.txt"]);
    let diff = block_on(azure::az_pr_diff(dir(), 1)).unwrap();
    assert!(diff.contains("+++ b/new.txt"), "{diff}");
    origin_at("bitbucket.org/team/app");
    let checkout = bitbucket::bb_checkout_pr(dir(), 1);
    checked_out("Bitbucket", "work", block_on(checkout));
    assert_eq!(
        block_on(bitbucket::bb_pr_files(dir(), 1)).unwrap(),
        ["a.rs"]
    );
    let found = block_on(bitbucket::bb_pr_annotations(dir(), 1)).unwrap();
    assert_eq!((found.len(), found[0].start_line), (1, 3));
    let issues = bitbucket::bb_list_issues(dir(), "created".into(), None);
    assert_eq!(block_on(issues).unwrap()[0].number, 5);
}

/// A token may be in the query of the address, which git repeats.
#[test]
fn a_failed_fetch_of_azure_does_not_repeat_the_query_of_the_address() {
    let repo = TempRepo::new();
    repo.git(&["remote", "add", "origin", "x"]);
    for query in ["token=s3cret", "a='s3cret", "a=b c's3cret'd", "a?s3cret"] {
        let address = format!("file:///nowhere/acme/app?{query}");
        repo.git(&["remote", "set-url", "origin", &address]);
        let refused = azure::fetch_pr_branches(&cwd(&repo), "work", "main").unwrap_err();
        assert!(!refused.contains("s3cret"), "{address}: {refused}");
        // The rest of git's words stays.
        assert!(refused.contains("/nowhere/acme/app"), "{refused}");
        assert!(
            refused.contains("does not appear to be a git repository"),
            "{refused}"
        );
    }
}
