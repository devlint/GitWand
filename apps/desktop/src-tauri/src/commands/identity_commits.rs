//! The commits of a task that are not by the project's identity: how many
//! before a push, and the two remedies the user can click.
//!
//! An agent in a terminal commits as git's config says. GitWand never changes
//! that by itself: it says so, and rewrites the committer or writes the
//! repository's config only when asked.

use crate::commands::identity::{committer, identity_args, identity_entries, CommitIdentity};
use crate::git::git_cmd;
use crate::repo_lock;
use crate::repo_registry::RepoDir;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Write;
use std::process::{Command, Stdio};

#[derive(Serialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentityCommits {
    /// The commits no remote has, by another committer than `name <email>`.
    count: usize,
    /// Who git would write as committer with the project's identity.
    name: String,
    email: String,
    /// The branch was pushed: its commits are not rewritten.
    published: bool,
    /// The repository's own config already names this identity.
    in_repo: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub(crate) struct IdentityRewrite {
    rewritten: usize,
}

/// A commit of the task: its hash, its parents, its committer's email.
struct Made {
    oid: String,
    parents: Vec<String>,
    email: String,
}

fn run(cmd: &mut Command, what: &str) -> Result<Vec<u8>, String> {
    let output = cmd
        .output()
        .map_err(|e| format!("cannot run git {what}: {e}"))?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    let why = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(format!("git {what} failed: {why}"))
}

fn git(cwd: &RepoDir, args: &[&str]) -> Command {
    let mut cmd = git_cmd();
    cmd.args(args).current_dir(cwd.as_str());
    cmd
}

/// The first line of a git command that may answer nothing.
fn ask(cwd: &RepoDir, args: &[&str]) -> Option<String> {
    let out = git(cwd, args)
        .output()
        .ok()
        .filter(|o| o.status.success())?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// The commits of `HEAD` that neither `base` nor a remote has, oldest first.
fn unpushed(cwd: &RepoDir, base: &str) -> Result<Vec<Made>, String> {
    if base.is_empty() || base.starts_with('-') {
        return Err(format!("not a commit: {base}"));
    }
    let out = run(
        &mut git(
            cwd,
            &[
                "log",
                "--no-show-signature",
                "--topo-order",
                "--reverse",
                "--format=%H%x00%P%x00%ce",
                "HEAD",
                "--not",
                base,
                "--remotes",
                "--",
            ],
        ),
        "log",
    )?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\0');
            Some(Made {
                oid: parts.next()?.to_string(),
                parents: parts.next()?.split(' ').map(String::from).collect(),
                email: parts.next()?.to_string(),
            })
        })
        .collect())
}

/// Whether a remote has, or had, this branch.
fn published(cwd: &RepoDir, branch: &str) -> bool {
    let merge = ask(cwd, &["config", "--get", &format!("branch.{branch}.merge")]);
    if merge.is_some_and(|m| m == format!("refs/heads/{branch}")) {
        return true;
    }
    ask(cwd, &["remote"]).is_some_and(|remotes| {
        remotes.lines().any(|r| {
            let tracking = format!("refs/remotes/{r}/{branch}");
            ask(cwd, &["rev-parse", "--verify", "--quiet", &tracking]).is_some()
        })
    })
}

fn branch(cwd: &RepoDir) -> Option<String> {
    ask(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
}

fn read(
    cwd: &RepoDir,
    base: &str,
    identity: Option<&CommitIdentity>,
) -> Result<IdentityCommits, String> {
    let entries = identity_entries(identity)?;
    if entries.is_empty() {
        return Ok(IdentityCommits::default());
    }
    // The environment and `committer.*` win over the profile: compared with
    // the profile itself, the commits could never become right.
    let Some(who) = committer(cwd, identity)? else {
        return Ok(IdentityCommits::default());
    };
    let count = unpushed(cwd, base)?
        .iter()
        .filter(|c| !c.email.eq_ignore_ascii_case(&who.email))
        .count();
    Ok(IdentityCommits {
        count,
        published: branch(cwd).is_none_or(|b| published(cwd, &b)),
        in_repo: entries
            .iter()
            .all(|(k, v)| ask(cwd, &["config", "--local", "--get", k]).as_ref() == Some(v)),
        name: who.name,
        email: who.email,
    })
}

/// What `git commit-tree` needs of a commit to make it again.
struct Raw<'a> {
    tree: &'a str,
    author: [String; 3],
    encoding: &'a str,
    message: &'a [u8],
}

fn parse_raw(raw: &[u8]) -> Option<Raw<'_>> {
    let end = raw.windows(2).position(|w| w == b"\n\n")?;
    let header = |name: &str| {
        raw[..end]
            .split(|b| *b == b'\n')
            .find_map(|l| l.strip_prefix(name.as_bytes()))
    };
    // A name git cannot read as UTF-8 is refused, not written another way.
    let author = std::str::from_utf8(header("author ")?).ok()?;
    let (who, date) = author.rsplit_once("> ")?;
    let (name, email) = who.split_once(" <")?;
    Some(Raw {
        tree: std::str::from_utf8(header("tree ")?).ok()?,
        author: [name.to_string(), email.to_string(), format!("@{date}")],
        encoding: header("encoding ")
            .and_then(|e| std::str::from_utf8(e).ok())
            .unwrap_or("UTF-8"),
        message: &raw[end + 2..],
    })
}

/// Makes `commit` again on `parents`, by the committer of `who`.
fn remake(
    cwd: &RepoDir,
    commit: &str,
    parents: &[String],
    who: &[String],
    sign: bool,
) -> Result<String, String> {
    let raw = run(&mut git(cwd, &["cat-file", "commit", commit]), "cat-file")?;
    let c = parse_raw(&raw).ok_or_else(|| format!("cannot read the commit {commit}"))?;
    let mut cmd = git_cmd();
    cmd.args(who)
        .args(["-c", &format!("i18n.commitEncoding={}", c.encoding)])
        .args(["commit-tree", c.tree]);
    for p in parents {
        cmd.args(["-p", p]);
    }
    if sign {
        cmd.arg("-S");
    }
    let [name, email, date] = &c.author;
    let mut child = cmd
        .env("GIT_AUTHOR_NAME", name)
        .env("GIT_AUTHOR_EMAIL", email)
        .env("GIT_AUTHOR_DATE", date)
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(cwd.as_str())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run git commit-tree: {e}"))?;
    // Closed on drop, which ends the message. A git that stopped early says
    // why on its stderr.
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(c.message);
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("cannot run git commit-tree: {e}"))?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("git commit-tree failed: {why}"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Makes the task's commits again with the project's committer. Each keeps its
/// author, its message, its content and its place, merges included: nothing is
/// merged again, so nothing can conflict, and the files are not touched. The
/// branch moves once all of them are made, and only from `head`.
fn rewrite(
    cwd: &RepoDir,
    base: &str,
    head: &str,
    identity: Option<&CommitIdentity>,
) -> Result<IdentityRewrite, String> {
    let _repo = repo_lock::write(cwd.as_str());
    let args = identity_args(identity)?;
    let who = committer(cwd, identity)?.filter(|_| !args.is_empty());
    let who = who.ok_or("this project has no identity")?;
    let branch = branch(cwd).ok_or("HEAD is not on a branch")?;
    if published(cwd, &branch) {
        return Err(format!("{branch} was pushed: its commits stay as they are"));
    }
    if ask(cwd, &["rev-parse", "--verify", "--quiet", "HEAD"]).as_deref() != Some(head) {
        return Err("the branch has moved".to_string());
    }
    let sign = ask(cwd, &["config", "--type=bool", "--get", "commit.gpgsign"])
        .is_some_and(|v| v == "true");
    let mut made: HashMap<String, String> = HashMap::new();
    for c in unpushed(cwd, base)? {
        let parents: Vec<String> = c
            .parents
            .iter()
            .filter(|p| !p.is_empty())
            .map(|p| made.get(p).unwrap_or(p).clone())
            .collect();
        let moved = c.parents.iter().any(|p| made.contains_key(p));
        if moved || !c.email.eq_ignore_ascii_case(&who.email) {
            let new = remake(cwd, &c.oid, &parents, &args, sign)?;
            made.insert(c.oid, new);
        }
    }
    if let Some(new) = made.get(head) {
        run(
            git_cmd()
                .args(&args)
                .args(["update-ref", "-m", "gitwand: committer rewritten"])
                .args([&format!("refs/heads/{branch}"), new, head])
                .current_dir(cwd.as_str()),
            "update-ref",
        )?;
    }
    Ok(IdentityRewrite {
        rewritten: made.len(),
    })
}

fn use_in_repo(cwd: &RepoDir, identity: Option<&CommitIdentity>) -> Result<(), String> {
    let _repo = repo_lock::write(cwd.as_str());
    let entries = identity_entries(identity)?;
    if entries.is_empty() {
        return Err("this project has no identity".to_string());
    }
    for (setting, value) in &entries {
        let args = ["config", "--local", "--replace-all", setting, value];
        run(&mut git(cwd, &args), "config")?;
    }
    Ok(())
}

/// How many commits of the task, not pushed yet, are not by the project's
/// identity. Nothing to say without one.
#[tauri::command]
pub(crate) async fn identity_commits(
    cwd: RepoDir,
    base: String,
    identity: Option<CommitIdentity>,
) -> Result<IdentityCommits, String> {
    tauri::async_runtime::spawn_blocking(move || read(&cwd, &base, identity.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Rewrites them (`rewrite`), refused during an operation: git would continue
/// it from commits the branch no longer has.
#[tauri::command]
pub(crate) async fn identity_rewrite(
    cwd: RepoDir,
    base: String,
    head: String,
    identity: Option<CommitIdentity>,
) -> Result<IdentityRewrite, String> {
    let state = super::read::git_repo_state(cwd.clone()).await?.state;
    if state != "clean" {
        return Err(format!(
            "the repository is in the middle of an operation: {state}"
        ));
    }
    tauri::async_runtime::spawn_blocking(move || rewrite(&cwd, &base, &head, identity.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Writes the project's identity in the repository's own config, for every git
/// that runs there: a terminal, an agent, a worktree.
#[tauri::command]
pub(crate) async fn identity_use_in_repo(
    cwd: RepoDir,
    identity: Option<CommitIdentity>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || use_in_repo(&cwd, identity.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    fn jo() -> CommitIdentity {
        serde_json::from_value(serde_json::json!({ "name": "Jo", "email": "jo@x" })).unwrap()
    }

    /// `main`, then a task: a commit by Zoe, `main` merged with a conflict
    /// settled by hand, a last commit.
    fn task() -> (TempRepo, RepoDir) {
        let r = TempRepo::new();
        let commit = |file: &str, text: &str| {
            r.write(file, text);
            r.git(&["add", "-A"]);
            r.git(&["commit", "-q", "-m", &format!("{file}: {text}\n\nbody\n\n")]);
        };
        commit("a", "base");
        r.git(&["branch", "-M", "main"]);
        r.git(&["switch", "-qc", "task"]);
        r.write("a", "zoe");
        r.git(&[
            "-c",
            "user.name=Zoé <3",
            "-c",
            "user.email=zoe@x",
            "commit",
            "-qam",
            "by zoe",
            "--date=@1000000000 +0530",
        ]);
        r.git(&["switch", "-q", "main"]);
        commit("a", "main");
        r.git(&["switch", "-q", "task"]);
        r.git(&["merge", "-q", "-s", "ours", "-m", "settled", "main"]);
        commit("b", "last");
        let dir = RepoDir::opened_for_test(&r.path);
        (r, dir)
    }

    fn head(r: &TempRepo) -> String {
        r.git(&["rev-parse", "HEAD"])
    }

    #[test]
    fn only_the_committer_changes() {
        let (r, dir) = task();
        r.write("b", "not committed");
        let kept = "--format=%T|%an|%ae|%ad|%B|%s";
        let shape = |f: &str| r.git(&["log", "--topo-order", "--date=raw", f, "main..HEAD"]);
        let before = shape(kept);
        let graph = r.git(&["rev-list", "--count", "--merges", "main..HEAD"]);
        let main = r.git(&["rev-parse", "main"]);

        let who = jo();
        let said = read(&dir, "main", Some(&who)).unwrap();
        assert_eq!(
            (said.count, said.published, said.in_repo),
            (3, false, false)
        );
        assert_eq!((said.name.as_str(), said.email.as_str()), ("Jo", "jo@x"));
        let out = rewrite(&dir, "main", &head(&r), Some(&who)).unwrap();
        assert_eq!(out.rewritten, 3);

        assert_eq!(shape(kept), before);
        assert_eq!(shape("--format=%cn %ce"), "Jo jo@x\nJo jo@x\nJo jo@x");
        assert_eq!(graph, "1");
        assert_eq!(
            r.git(&["rev-list", "--count", "--merges", "main..HEAD"]),
            graph
        );
        assert_eq!(r.git(&["rev-parse", "main"]), main);
        assert_eq!(r.git(&["symbolic-ref", "--short", "HEAD"]), "task");
        assert_eq!(r.git(&["status", "--porcelain"]).trim(), "M b");
        assert_eq!(read(&dir, "main", Some(&who)).unwrap().count, 0);
        // Nothing left to do: the branch stays where it is.
        let now = head(&r);
        assert_eq!(
            rewrite(&dir, "main", &now, Some(&who)).unwrap().rewritten,
            0
        );
        assert_eq!(head(&r), now);
    }

    #[test]
    fn a_pushed_or_moved_branch_is_left_alone() {
        let (r, dir) = task();
        let at = head(&r);
        assert!(rewrite(&dir, "main", &"0".repeat(40), Some(&jo())).is_err());
        assert!(rewrite(&dir, "main", &at, None).is_err());
        assert!(rewrite(&dir, "--all", &at, Some(&jo())).is_err());
        let bare = r.sandbox.join("remote.git");
        let bare = bare.to_str().unwrap();
        r.git(&["init", "-q", "--bare", bare]);
        r.git(&["remote", "add", "origin", bare]);
        r.git(&["push", "-q", "origin", "task"]);
        r.git(&["commit", "-q", "--allow-empty", "-m", "after the push"]);
        let said = read(&dir, "main", Some(&jo())).unwrap();
        // What a remote has is no longer a question before the push.
        assert_eq!((said.count, said.published), (1, true));
        let at = head(&r);
        let refused = rewrite(&dir, "main", &at, Some(&jo())).unwrap_err();
        assert!(refused.contains("was pushed"), "{refused}");
        assert_eq!(head(&r), at);
    }

    #[test]
    fn the_repository_takes_the_identity_only_when_asked() {
        let (r, dir) = task();
        read(&dir, "main", Some(&jo())).unwrap();
        assert_eq!(
            r.git(&["config", "--local", "user.email"]),
            "test@example.com"
        );
        assert!(use_in_repo(&dir, None).is_err());
        use_in_repo(&dir, Some(&jo())).unwrap();
        assert!(read(&dir, "main", Some(&jo())).unwrap().in_repo);
        r.git(&["commit", "-q", "--allow-empty", "-m", "from a terminal"]);
        assert_eq!(r.git(&["log", "-1", "--format=%cn %ce"]), "Jo jo@x");
    }

    #[test]
    fn without_an_identity_nothing_is_said() {
        let (_r, dir) = task();
        assert_eq!(
            read(&dir, "main", None).unwrap(),
            IdentityCommits::default()
        );
    }
}
