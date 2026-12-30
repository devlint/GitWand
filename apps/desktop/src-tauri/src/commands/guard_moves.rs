//! What an agent session left in git that a guardrail did not stop, noticed
//! afterwards: commits in a task that holds them, and a protected branch that
//! moved. Read from git's own journals (`logs/HEAD`, `logs/refs/heads/…`),
//! from where they stood when the session started; no git process runs unless a
//! protected branch did move. Facts, not an accusation: a commit the person
//! made in a terminal is listed too, one made from GitWand is not
//! (`own_writes`).
//!
//! Best effort: a repository without journals (`core.logAllRefUpdates=false`,
//! reftable) has nothing to read, and no session is refused for it.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// What one read takes from a journal.
const MAX_READ: u64 = 256 * 1024;
/// Protected in every repository, as for a force push (`useForcePush.ts`).
const TRUNKS: [&str; 2] = ["main", "master"];
/// How git's journal names the commands a held commit covers.
const COMMITS: [&str; 8] = [
    "", // `git update-ref`, which says nothing
    "commit",
    "cherry-pick",
    "revert",
    "am",
    "history",
    "replay",
    "fast-import",
];

#[derive(Debug, PartialEq, Clone)]
struct Entry {
    old: String,
    new: String,
    at: u64,
    /// The first word of its message: `commit`, `reset`, `pull`.
    action: String,
    /// The whole line: git writes the same one in the journal of the checkout.
    line: String,
}

fn is_id(s: &str) -> bool {
    s.len() >= 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_zero(id: &str) -> bool {
    id.bytes().all(|b| b == b'0')
}

/// `git worktree add` says nothing either, from no commit at all.
fn is_commit(e: &Entry) -> bool {
    COMMITS.contains(&e.action.as_str()) && !(e.action.is_empty() && is_zero(&e.old))
}

/// `<old> <new> <name> <<email>> <seconds> <zone>\t<message>`.
fn parse_entry(line: &str) -> Option<Entry> {
    let (head, message) = line.split_once('\t').unwrap_or((line, ""));
    let mut ids = head.splitn(3, ' ');
    let (old, new, who) = (ids.next()?, ids.next()?, ids.next()?);
    if !is_id(old) || !is_id(new) {
        return None;
    }
    let at = who.rsplit_once("> ")?.1.split(' ').next()?.parse().ok()?;
    let action = message.split([':', ' ']).next().unwrap_or("").to_string();
    Some(Entry {
        old: old.to_string(),
        new: new.to_string(),
        at,
        action,
        line: line.to_string(),
    })
}

/// A journal, read from where it stood.
struct Tail {
    path: PathBuf,
    read: u64,
}

impl Tail {
    fn at_end(path: PathBuf) -> Self {
        let read = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Tail { path, read }
    }

    fn next(&mut self) -> Vec<Entry> {
        let Ok(mut f) = std::fs::File::open(&self.path) else {
            return Vec::new();
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        if len < self.read {
            // Expired by `git gc`: what is left was read, or is lost.
            self.read = len;
        }
        if len == self.read || f.seek(SeekFrom::Start(self.read)).is_err() {
            return Vec::new();
        }
        let mut buf = Vec::new();
        if f.take(MAX_READ).read_to_end(&mut buf).is_err() {
            return Vec::new();
        }
        let Some(end) = buf.iter().rposition(|b| *b == b'\n') else {
            if buf.len() as u64 == MAX_READ {
                self.read += MAX_READ;
            }
            return Vec::new();
        };
        self.read += end as u64 + 1;
        String::from_utf8_lossy(&buf[..end])
            .lines()
            .filter_map(parse_entry)
            .collect()
    }
}

#[derive(serde::Serialize, Debug, PartialEq, Clone)]
pub(crate) struct Move {
    /// The protected branch that moved; `None`: commits in the task itself.
    pub branch: Option<String>,
    pub from: String,
    pub to: String,
    /// How many commits, or moves of the branch.
    pub count: usize,
}

fn git(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(cwd)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}

/// The branches an agent should not move: the trunks, the remote's default one
/// and the one the task goes into. A name no branch has is harmless.
fn protected(cwd: &Path) -> Vec<String> {
    let mut names: Vec<String> = TRUNKS.map(str::to_string).to_vec();
    names.extend(
        git(cwd, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
            .and_then(|r| r.strip_prefix("refs/remotes/origin/").map(str::to_string)),
    );
    if let Some(branch) = git(cwd, &["symbolic-ref", "--short", "-q", "HEAD"]) {
        let config = |key: &str| git(cwd, &["config", "--get", &format!("branch.{branch}.{key}")]);
        names.extend(config("gitwandParent").or_else(|| config("gitwandSource")));
        // Its own branch: what happens there is the task's work.
        names.retain(|n| *n != branch);
    }
    names.retain(|n| {
        !n.split('/').any(|p| p.is_empty() || p == "." || p == "..") && !n.contains('\\')
    });
    names.sort();
    names.dedup();
    names
}

/// A task's folder while an agent session is live in it.
pub(crate) struct Folder {
    cwd: PathBuf,
    common: PathBuf,
    head: PathBuf,
    /// Read only while a live session holds commits.
    commits: Option<Tail>,
    branches: Vec<(String, Tail)>,
}

impl Folder {
    /// `None` when git cannot say where its journals are.
    pub(crate) fn open(cwd: &Path) -> Option<Self> {
        let dirs = git(
            cwd,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-dir",
                "--git-common-dir",
            ],
        )?;
        let (dir, common) = dirs.split_once('\n')?;
        let common = PathBuf::from(common.trim_end_matches('\r'));
        let heads = common.join("logs").join("refs").join("heads");
        let branches = protected(cwd)
            .into_iter()
            .map(|n| (n.clone(), Tail::at_end(heads.join(n))))
            .collect();
        Some(Folder {
            cwd: cwd.to_path_buf(),
            head: Path::new(dir.trim_end_matches('\r'))
                .join("logs")
                .join("HEAD"),
            common,
            commits: None,
            branches,
        })
    }

    /// Commits are looked for from the moment a session holds them.
    pub(crate) fn hold_commits(&mut self, held: bool) {
        if !held {
            self.commits = None;
        } else if self.commits.is_none() {
            self.commits = Some(Tail::at_end(self.head.clone()));
        }
    }

    /// What moved since the last read.
    pub(crate) fn read(&mut self) -> Vec<Move> {
        let foreign = |e: &Entry| !crate::own_writes::covers(e.at);
        let mut moves = Vec::new();
        if let Some(tail) = &mut self.commits {
            let mut made = tail.next();
            made.retain(|e| is_commit(e) && foreign(e));
            moves.extend(as_move(None, &made));
        }
        for (name, tail) in &mut self.branches {
            let mut moved = tail.next();
            // A branch that did not exist was created, not moved.
            moved.retain(|e| !is_zero(&e.old) && !is_zero(&e.new) && foreign(e));
            if moved.is_empty() {
                continue;
            }
            // Someone working in the checkout of that branch moves it too.
            let checkouts = head_journals(&self.common);
            moved.retain(|e| {
                // The whole line: the agent's own commit has the same two ids.
                !checkouts.iter().any(|j| j.lines().any(|l| l == e.line))
            });
            // Catching up with the remote: nothing appears that is not there.
            moved.retain(|e| ![&e.old, &e.new].iter().all(|id| on_a_remote(&self.cwd, id)));
            moves.extend(as_move(Some(name.clone()), &moved));
        }
        moves
    }
}

fn as_move(branch: Option<String>, entries: &[Entry]) -> Option<Move> {
    Some(Move {
        branch,
        from: entries.first()?.old.clone(),
        to: entries.last()?.new.clone(),
        count: entries.len(),
    })
}

/// The end of the `HEAD` journal of every checkout of the repository.
fn head_journals(common: &Path) -> Vec<String> {
    let linked = std::fs::read_dir(common.join("worktrees"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path());
    linked
        .chain([common.to_path_buf()])
        .filter_map(|dir| {
            let mut f = std::fs::File::open(dir.join("logs").join("HEAD")).ok()?;
            let len = f.metadata().ok()?.len();
            f.seek(SeekFrom::Start(len.saturating_sub(MAX_READ))).ok()?;
            let mut buf = Vec::new();
            f.take(MAX_READ).read_to_end(&mut buf).ok()?;
            Some(String::from_utf8_lossy(&buf).into_owned())
        })
        .collect()
}

fn on_a_remote(cwd: &Path, id: &str) -> bool {
    git(
        cwd,
        &[
            "for-each-ref",
            "--count=1",
            "--contains",
            id,
            "refs/remotes",
        ],
    )
    .is_some()
}

/// Parity entry: every move the journals of `cwd` hold, from their start.
pub(crate) fn parity(cwd: &Path) -> Vec<Move> {
    let Some(mut f) = Folder::open(cwd) else {
        return Vec::new();
    };
    f.hold_commits(true);
    for t in f
        .commits
        .iter_mut()
        .chain(f.branches.iter_mut().map(|b| &mut b.1))
    {
        t.read = 0;
    }
    f.read()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::own_writes::OwnWrite;
    use crate::worktree::test_support::{git_at, TempRepo};

    /// A repository on `main` and a task in a worktree of its own.
    fn task(repo: &TempRepo) -> PathBuf {
        let wt = repo.path.with_file_name(format!(
            "{}-task",
            repo.path.file_name().unwrap().to_string_lossy()
        ));
        git_at(
            &repo.path,
            &["worktree", "add", "-q", "-b", "task", wt.to_str().unwrap()],
        );
        wt
    }

    /// Dated far from any window another test opens.
    fn commit(dir: &Path, name: &str) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@x"])
            .args(["commit", "-q", "--allow-empty", "-m", name])
            .env("GIT_COMMITTER_DATE", "1700000000 +0000")
            .current_dir(dir)
            .status()
            .unwrap();
        assert!(ok.success());
    }

    fn id(dir: &Path, rev: &str) -> String {
        git(dir, &["rev-parse", rev]).unwrap()
    }

    fn update_ref(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@x", "update-ref"])
            .args(args)
            .env("GIT_COMMITTER_DATE", "1700000000 +0000")
            .current_dir(dir)
            .status()
            .unwrap();
        assert!(ok.success());
    }

    #[test]
    fn a_line_of_the_journal() {
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        let e = parse_entry(&format!(
            "{a} {b} J > D <j@x> 1700000000 +0100\tcommit (amend): a: b"
        ))
        .unwrap();
        assert_eq!((e.at, e.action.as_str()), (1_700_000_000, "commit"));
        assert_eq!(
            parse_entry(&format!("{a} {b} J <j@x> 1 +0000"))
                .unwrap()
                .action,
            ""
        );
        for bad in ["", "x y z", &format!("{a} {b}"), &format!("{a} {b} J 1")] {
            assert_eq!(parse_entry(bad), None, "{bad}");
        }
    }

    #[test]
    fn commits_made_since_are_seen_once_and_only_while_held() {
        let repo = TempRepo::new();
        let wt = task(&repo);
        let start = id(&wt, "HEAD");
        let mut f = Folder::open(&wt).unwrap();
        commit(&wt, "not held yet");
        f.hold_commits(true);
        assert_eq!(f.read(), []);
        let from = id(&wt, "HEAD");
        commit(&wt, "one");
        commit(&wt, "two");
        let seen = f.read();
        assert_eq!(
            seen,
            [Move {
                branch: None,
                from,
                to: id(&wt, "HEAD"),
                count: 2
            }]
        );
        assert_eq!(f.read(), []);
        // Moves that write no commit are the agent's to make.
        git_at(&wt, &["reset", "-q", "--hard", &start]);
        assert_eq!(f.read(), []);
        f.hold_commits(false);
        commit(&wt, "three");
        assert_eq!(f.read(), []);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn a_commit_gitwand_makes_is_not_reported() {
        let repo = TempRepo::new();
        let wt = task(&repo);
        let mut f = Folder::open(&wt).unwrap();
        f.hold_commits(true);
        let own = OwnWrite::begin();
        git_at(&wt, &["commit", "-q", "--allow-empty", "-m", "from Files"]);
        drop(own);
        assert_eq!(f.read(), []);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn a_protected_branch_moved_from_elsewhere_is_seen() {
        let repo = TempRepo::new();
        let wt = task(&repo);
        commit(&wt, "work");
        let mut f = Folder::open(&wt).unwrap();
        let from = id(&wt, "main");
        // The person works in the checkout of main.
        commit(&repo.path, "theirs");
        assert_eq!(f.read(), []);
        // The agent moves main under it: from where main is, so that its own
        // commit went between the same two.
        git_at(&wt, &["reset", "-q", "--hard", "main"]);
        commit(&wt, "one more");
        let theirs = id(&wt, "main");
        assert_ne!(from, theirs);
        update_ref(&wt, &["refs/heads/main", "refs/heads/task"]);
        assert_eq!(
            f.read(),
            [Move {
                branch: Some("main".into()),
                from: theirs,
                to: id(&wt, "task"),
                count: 1
            }]
        );
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn a_branch_that_catches_up_with_its_remote_is_not_reported() {
        let repo = TempRepo::new();
        let wt = task(&repo);
        commit(&wt, "merged on the forge");
        let mut f = Folder::open(&wt).unwrap();
        update_ref(&wt, &["refs/remotes/origin/main", "refs/heads/task"]);
        update_ref(&wt, &["refs/heads/main", "refs/remotes/origin/main"]);
        assert_eq!(f.read(), []);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn the_branch_a_task_goes_into_is_protected_and_its_own_is_not() {
        let repo = TempRepo::new();
        let wt = task(&repo);
        git_at(&wt, &["config", "branch.task.gitwandSource", "release/1"]);
        assert_eq!(protected(&wt), ["main", "master", "release/1"]);
        git_at(&wt, &["config", "branch.task.gitwandSource", "../../x"]);
        assert_eq!(protected(&wt), ["main", "master"]);
        assert_eq!(protected(&repo.path), ["master"]);
        let _ = std::fs::remove_dir_all(&wt);
    }
}
