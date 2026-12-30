//! v4 Files mode — what a task has changed since it left its target branch.
//!
//! Two questions, answered read-only: which branch is the task's target
//! (`resolve_target`), and which files differ from the merge-base with it,
//! committed or not (`task_changes_at`). When either cannot be answered the
//! list falls back to the uncommitted changes and says why, so it never
//! claims "no changes" for a file that did change.

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub(crate) mod diff;
pub(crate) mod standing;

/// Rows beyond this are dropped and `truncated` is set.
const MAX_FILES: usize = 5000;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum TargetSource {
    StackParent,
    CreatedFrom,
    DefaultBranch,
    Upstream,
    /// Part of the wire contract (`"none"`); the front reads it, Rust never builds it.
    #[allow(dead_code)]
    None,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskTarget {
    #[serde(rename = "ref")]
    pub(crate) ref_name: String,
    pub(crate) source: TargetSource,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskChangedFile {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    /// `A`, `M`, `D`, `R` or `T`.
    pub(crate) status: String,
    pub(crate) additions: u32,
    pub(crate) deletions: u32,
    pub(crate) binary: bool,
    pub(crate) uncommitted: bool,
    pub(crate) conflicted: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskChanges {
    pub(crate) target: Option<TaskTarget>,
    pub(crate) merge_base: Option<String>,
    /// The commit the rows were diffed against: the merge-base in the normal
    /// mode, the resolved `HEAD` in the uncommitted-only mode, `None` for an
    /// unborn `HEAD`. Always serialized (`null`), never skipped.
    pub(crate) diff_base: Option<String>,
    pub(crate) files: Vec<TaskChangedFile>,
    pub(crate) truncated: bool,
    pub(crate) uncommitted_only: bool,
    /// `no-target`, `detached` or `no-merge-base`, when `uncommitted_only`.
    pub(crate) reason: Option<String>,
}

/// Runs git: `Err` when it cannot be spawned, `Ok(None)` when it exits
/// non-zero (an absent ref or config key: a normal answer), `Ok(Some(stdout))`.
fn git_try(root: &Path, args: &[&str]) -> Result<Option<Vec<u8>>, String> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("git {}: {e}", args.first().copied().unwrap_or("")))?;
    Ok(out.status.success().then_some(out.stdout))
}

/// The subcommand of a git argument list, past global options: `-c <k=v>`
/// pairs (the `PATCH_CONFIG` prefix) and flags like `--literal-pathspecs`.
fn git_subcommand<'a>(args: &[&'a str]) -> &'a str {
    let mut it = args.iter().copied();
    while let Some(a) = it.next() {
        if a == "-c" {
            it.next();
        } else if !a.starts_with('-') {
            return a;
        }
    }
    ""
}

/// Runs git, `Err` carrying its trimmed stderr when it fails.
fn git_run(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("git {}: {e}", args.first().copied().unwrap_or("")))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        let name = git_subcommand(args);
        Err(format!(
            "git {name} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

fn git_ok(root: &Path, args: &[&str]) -> Result<Option<String>, String> {
    Ok(git_try(root, args)?
        .map(|o| String::from_utf8_lossy(&o).trim().to_string())
        .filter(|t| !t.is_empty()))
}

fn current_branch(root: &Path) -> Result<Option<String>, String> {
    git_ok(root, &["symbolic-ref", "--short", "-q", "HEAD"])
}

fn commit_of(root: &Path, rev: &str) -> Result<Option<String>, String> {
    if rev.is_empty() || rev.starts_with('-') {
        return Ok(None);
    }
    git_ok(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{commit}}"),
        ],
    )
}

fn ref_exists(root: &Path, full: &str) -> Result<bool, String> {
    Ok(git_try(root, &["show-ref", "--verify", "--quiet", full])?.is_some())
}

/// The repository's default branch as a ref usable here: the local branch
/// when there is one, else its remote-tracking ref. `origin/HEAD`'s target,
/// else `main`, else `master`.
fn default_branch_ref(root: &Path) -> Result<Option<String>, String> {
    let from_head = git_ok(root, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])?
        .and_then(|t| t.strip_prefix("refs/remotes/origin/").map(str::to_string))
        .filter(|n| !n.is_empty());
    let names = from_head
        .into_iter()
        .chain(["main", "master"].map(str::to_string));
    for name in names {
        if ref_exists(root, &format!("refs/heads/{name}"))? {
            return Ok(Some(name));
        }
        if ref_exists(root, &format!("refs/remotes/origin/{name}"))? {
            return Ok(Some(format!("origin/{name}")));
        }
    }
    Ok(None)
}

fn upstream_of(root: &Path) -> Result<Option<String>, String> {
    let Some(up) = git_ok(
        root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )?
    else {
        return Ok(None);
    };
    Ok(commit_of(root, &up)?.map(|_| up))
}

/// The branch the task is compared with, and the rule that chose it. `None`
/// when no rule yields an existing ref. The upstream is only the target of a
/// task that sits on its own target (the main checkout on `main`).
pub(crate) fn resolve_target(root: &Path) -> Result<Option<TaskTarget>, String> {
    let branch = current_branch(root)?;
    let config = |key: &str| -> Result<Option<String>, String> {
        match branch.as_deref() {
            Some(b) => git_ok(root, &["config", "--get", &format!("branch.{b}.{key}")]),
            None => Ok(None),
        }
    };
    let candidates = [
        (TargetSource::StackParent, config("gitwandParent")?),
        (TargetSource::CreatedFrom, config("gitwandSource")?),
        (TargetSource::DefaultBranch, default_branch_ref(root)?),
    ];
    for (source, name) in candidates {
        let Some(name) = name else { continue };
        if commit_of(root, &name)?.is_none() {
            continue;
        }
        if branch.as_deref() == Some(name.as_str()) {
            // What is not pushed yet is what the task changed.
            return Ok(upstream_of(root)?.map(|u| TaskTarget {
                ref_name: u,
                source: TargetSource::Upstream,
            }));
        }
        return Ok(Some(TaskTarget {
            ref_name: name,
            source,
        }));
    }
    Ok(None)
}

/// One `git status --porcelain=v2` entry.
struct StatusEntry {
    path: String,
    old_path: Option<String>,
    /// `X` and `Y` of the entry; `?` for untracked.
    x: char,
    y: char,
    conflicted: bool,
}

/// The one argument list of the status every mode reads. `--renames` (git >=
/// 2.18) pairs like the `diff -M` the counts come from, whatever
/// `status.renames` or `diff.renames` say: `false` would split a rename the
/// numstat pairs, and `copies` would report a copy `diff -M` lists as an
/// addition. Only the `uncommitted` marks of the normal mode still use its
/// pairing; rows come from `diff -M`.
const STATUS_ARGS: [&str; 6] = [
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "-z",
    "--untracked-files=all",
    "--renames",
];

fn parse_status(raw: &[u8]) -> Vec<StatusEntry> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = Vec::new();
    while let Some(tok) = tokens.next() {
        let kind = tok.chars().next();
        let xy = |t: &str| {
            let mut it = t.split(' ').nth(1).unwrap_or("..").chars();
            (it.next().unwrap_or('.'), it.next().unwrap_or('.'))
        };
        match kind {
            Some('1') => {
                let (x, y) = xy(tok);
                if let Some(path) = tok.splitn(9, ' ').nth(8) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x,
                        y,
                        conflicted: false,
                    });
                }
            }
            Some('2') => {
                let (x, y) = xy(tok);
                let old = tokens.next().map(str::to_string);
                if let Some(path) = tok.splitn(10, ' ').nth(9) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: old,
                        x,
                        y,
                        conflicted: false,
                    });
                }
            }
            Some('u') => {
                let (x, y) = xy(tok);
                if let Some(path) = tok.splitn(11, ' ').nth(10) {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x,
                        y,
                        conflicted: true,
                    });
                }
            }
            Some('?') => {
                if let Some(path) = tok.strip_prefix("? ") {
                    out.push(StatusEntry {
                        path: path.to_string(),
                        old_path: None,
                        x: '?',
                        y: '?',
                        conflicted: false,
                    });
                }
            }
            _ => {}
        }
    }
    out
}

/// The status letter of a status entry, relative to `HEAD`.
fn status_letter(e: &StatusEntry) -> &'static str {
    if e.conflicted {
        return "M";
    }
    match (e.x, e.y) {
        ('?', _) | ('A', _) | ('.', 'A') => "A",
        ('D', _) | (_, 'D') => "D",
        ('R', _) | (_, 'R') => "R",
        ('T', _) | (_, 'T') => "T",
        _ => "M",
    }
}

#[derive(Default, Clone, Copy)]
struct Counts {
    additions: u32,
    deletions: u32,
    binary: bool,
}

/// `git diff -z --numstat` output: path -> counts. A rename is keyed by its
/// new path.
fn parse_numstat(raw: &[u8]) -> BTreeMap<String, Counts> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = BTreeMap::new();
    while let Some(tok) = tokens.next() {
        let mut parts = tok.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let path = if p.is_empty() {
            let _old = tokens.next();
            tokens.next().unwrap_or("").to_string()
        } else {
            p.to_string()
        };
        let binary = a == "-" && d == "-";
        out.insert(
            path,
            Counts {
                additions: a.parse().unwrap_or(0),
                deletions: d.parse().unwrap_or(0),
                binary,
            },
        );
    }
    out
}

/// `git diff -M -z --name-status` output: (status, path, old path).
fn parse_name_status(raw: &[u8]) -> Vec<(String, String, Option<String>)> {
    let text = String::from_utf8_lossy(raw);
    let mut tokens = text.split('\0');
    let mut out = Vec::new();
    while let Some(st) = tokens.next() {
        let Some(first) = st.chars().next() else {
            continue;
        };
        // `diff -M` never emits `C` (not even with `diff.renames=copies`):
        // the arm is a defensive guard, a copy would be listed as a rename.
        if first == 'R' || first == 'C' {
            let old = tokens.next().unwrap_or("").to_string();
            let new = tokens.next().unwrap_or("").to_string();
            out.push(("R".to_string(), new, Some(old)));
        } else if let Some(path) = tokens.next() {
            let letter = match first {
                'A' | 'D' | 'T' => first,
                _ => 'M',
            };
            out.push((letter.to_string(), path.to_string(), None));
        }
    }
    out
}

/// Untracked files above this size are listed with 0 lines.
const MAX_COUNT_BYTES: u64 = 5 * 1024 * 1024;

#[cfg(test)]
thread_local! {
    /// How many untracked files `count_untracked` looked at, on this thread.
    static COUNT_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Lines of an untracked file as `git diff` would count them: every line is
/// an addition. A NUL byte in the first 8000 bytes (git's own test) makes it
/// binary. A symlink is one line (its target), as git has it. Anything that
/// is not a regular file, is unreadable or is over 5 MiB: 0. Streamed, never
/// loaded whole.
fn count_untracked(root: &Path, rel: &str) -> Counts {
    use std::io::Read;
    #[cfg(test)]
    COUNT_CALLS.with(|c| c.set(c.get() + 1));
    let path = root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Counts::default();
    };
    if meta.file_type().is_symlink() {
        return Counts {
            additions: 1,
            ..Counts::default()
        };
    }
    if !meta.is_file() || meta.len() > MAX_COUNT_BYTES {
        return Counts::default();
    }
    let Ok(file) = std::fs::File::open(&path) else {
        return Counts::default();
    };
    let mut reader = std::io::BufReader::new(file);
    let mut buf = [0u8; 8192];
    let mut seen = 0usize;
    let mut newlines = 0usize;
    let mut last = None;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Counts::default(),
        };
        let chunk = &buf[..n];
        let sniff = 8000usize.saturating_sub(seen).min(n);
        if chunk[..sniff].contains(&0) {
            return Counts {
                binary: true,
                ..Counts::default()
            };
        }
        seen += n;
        newlines += chunk.iter().filter(|b| **b == b'\n').count();
        last = chunk.last().copied();
    }
    let unterminated = last.is_some_and(|b| b != b'\n');
    Counts {
        additions: (newlines + usize::from(unterminated)) as u32,
        ..Counts::default()
    }
}

fn changed_file(
    path: String,
    old_path: Option<String>,
    status: &str,
    c: Counts,
    uncommitted: bool,
    conflicted: bool,
) -> TaskChangedFile {
    TaskChangedFile {
        path,
        old_path,
        status: status.to_string(),
        additions: c.additions,
        deletions: c.deletions,
        binary: c.binary,
        uncommitted,
        conflicted,
    }
}

/// Sorts, caps, then (only for the rows kept) counts the lines of the
/// untracked files: the cap limits the work as well as the result.
fn finish(
    root: &Path,
    target: Option<TaskTarget>,
    merge_base: Option<String>,
    diff_base: Option<String>,
    mut files: Vec<TaskChangedFile>,
    untracked: &BTreeSet<String>,
    reason: Option<String>,
) -> TaskChanges {
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let truncated = files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    for f in files.iter_mut().filter(|f| untracked.contains(&f.path)) {
        let c = count_untracked(root, &f.path);
        f.additions = c.additions;
        f.binary = c.binary;
        if c.binary {
            f.deletions = 0;
        }
    }
    TaskChanges {
        target,
        merge_base,
        diff_base,
        files,
        truncated,
        uncommitted_only: reason.is_some(),
        reason,
    }
}

fn untracked_paths(entries: &[StatusEntry]) -> BTreeSet<String> {
    entries
        .iter()
        .filter(|e| e.x == '?')
        .map(|e| e.path.clone())
        .collect()
}

/// The uncommitted changes alone, with the reason. With a `HEAD`, the rows are
/// the ones of the normal mode against `HEAD` (`diff -M HEAD` pairs
/// `HEAD` -> working tree, whatever `status.renameLimit` says); without a
/// commit there is nothing to diff against and the status is the whole answer.
fn uncommitted_only(
    target: Option<TaskTarget>,
    merge_base: Option<String>,
    reason: &str,
    root: &Path,
) -> Result<TaskChanges, String> {
    // Resolved once: a commit landing between the git calls cannot make
    // them read different trees, nor `HEAD:<path>` of a newer commit.
    if let Some(head) = commit_of(root, "HEAD")? {
        return changes_since(
            root,
            &head,
            target,
            merge_base,
            Some(reason.to_string()),
            true,
        );
    }
    let entries = parse_status(&git_run(root, &STATUS_ARGS)?);
    let files = entries
        .iter()
        .map(|e| {
            changed_file(
                e.path.clone(),
                e.old_path.clone(),
                status_letter(e),
                Counts::default(),
                true,
                e.conflicted,
            )
        })
        .collect();
    Ok(finish(
        root,
        target,
        merge_base,
        None,
        files,
        &untracked_paths(&entries),
        Some(reason.to_string()),
    ))
}

/// Every file that differs between `base` and the working tree. `status` only
/// adds what `diff` cannot say: the untracked files, the unmerged paths and
/// which rows are uncommitted (`all_uncommitted`: all of them, when `base` is
/// `HEAD`). `target`, `merge_base` and `reason` are reported as given.
fn changes_since(
    root: &Path,
    base: &str,
    target: Option<TaskTarget>,
    merge_base: Option<String>,
    reason: Option<String>,
    all_uncommitted: bool,
) -> Result<TaskChanges, String> {
    // `--`: `base` is a revision, never a path, even with a file named like
    // the id on disk (`git diff <id>` would call it ambiguous).
    let name_status = git_run(root, &["diff", "-M", "-z", "--name-status", base, "--"])?;
    let numstat = git_run(root, &["diff", "-M", "-z", "--numstat", base, "--"])?;
    let entries = parse_status(&git_run(root, &STATUS_ARGS)?);

    let counts = parse_numstat(&numstat);
    // A path or the old path of a rename git status pairs is uncommitted,
    // even when `diff <base>` does not pair them.
    let dirty: BTreeSet<&str> = entries
        .iter()
        .flat_map(|e| std::iter::once(e.path.as_str()).chain(e.old_path.as_deref()))
        .collect();
    let conflicted: BTreeSet<&str> = entries
        .iter()
        .filter(|e| e.conflicted)
        .map(|e| e.path.as_str())
        .collect();

    let mut rows: BTreeMap<String, TaskChangedFile> = BTreeMap::new();
    let mut restored: BTreeSet<String> = BTreeSet::new();
    for (st, path, old) in parse_name_status(&name_status) {
        let c = counts.get(&path).copied().unwrap_or_default();
        let d = all_uncommitted
            || dirty.contains(path.as_str())
            || old.as_deref().is_some_and(|o| dirty.contains(o));
        let cf = conflicted.contains(path.as_str());
        rows.insert(path.clone(), changed_file(path, old, &st, c, d, cf));
    }
    // The source of a rename: the base had it, `diff -M` has no row for it.
    // An untracked file at that path is the source recreated.
    let rename_sources: BTreeSet<String> = rows
        .values()
        .filter(|r| r.status == "R")
        .filter_map(|r| r.old_path.clone())
        .collect();
    for e in &entries {
        if e.x == '?' {
            match rows.get_mut(&e.path) {
                // Deleted since the base, back on disk as an untracked file:
                // `diff <base>` calls it deleted, but it exists.
                Some(r) => {
                    if r.status == "D" {
                        r.status = "M".to_string();
                        restored.insert(e.path.clone());
                    }
                    r.uncommitted = true;
                }
                // A rename source recreated: the base had a blob there, so it
                // is a modification against it, as the diff of the path says.
                None if rename_sources.contains(&e.path) => {
                    rows.insert(
                        e.path.clone(),
                        changed_file(e.path.clone(), None, "M", Counts::default(), true, false),
                    );
                    restored.insert(e.path.clone());
                }
                None => {
                    rows.insert(
                        e.path.clone(),
                        changed_file(e.path.clone(), None, "A", Counts::default(), true, false),
                    );
                }
            }
        } else if e.conflicted && !rows.contains_key(&e.path) {
            // An unmerged path the diff left out.
            rows.insert(
                e.path.clone(),
                changed_file(e.path.clone(), None, "M", Counts::default(), true, true),
            );
        }
    }
    let untracked: BTreeSet<String> = untracked_paths(&entries)
        .difference(&restored)
        .cloned()
        .collect();
    let mut changes = finish(
        root,
        target,
        merge_base,
        Some(base.to_string()),
        rows.into_values().collect(),
        &untracked,
        reason,
    );
    // After the cap, like the untracked counts: exact numbers for the files
    // the task deleted and that are back on disk, and no row when the file
    // is identical to the base's.
    let mut kept = Vec::with_capacity(changes.files.len());
    for mut f in changes.files {
        if restored.contains(&f.path) {
            match restored_counts(root, base, &f.path)? {
                None => continue,
                Some((c, typechange)) => {
                    f.additions = c.additions;
                    f.deletions = c.deletions;
                    f.binary = c.binary;
                    if typechange {
                        f.status = "T".to_string();
                    }
                }
            }
        }
        kept.push(f);
    }
    changes.files = kept;
    Ok(changes)
}

/// Every file the task changed since the merge-base with its target, the
/// uncommitted ones marked; the uncommitted changes alone, with the reason,
/// when no target or merge-base can be found.
pub(crate) fn task_changes_at(root: &Path) -> Result<TaskChanges, String> {
    if commit_of(root, "HEAD")?.is_none() {
        return uncommitted_only(None, None, "no-target", root);
    }
    if current_branch(root)?.is_none() {
        return uncommitted_only(None, None, "detached", root);
    }
    let Some(target) = resolve_target(root)? else {
        return uncommitted_only(None, None, "no-target", root);
    };
    let base = match commit_of(root, &target.ref_name)? {
        Some(_) => git_ok(root, &["merge-base", "HEAD", &target.ref_name])?,
        None => None,
    };
    let Some(base) = base else {
        return uncommitted_only(Some(target), None, "no-merge-base", root);
    };
    changes_since(root, &base, Some(target), Some(base.clone()), None, false)
}

static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A private (0700 on unix) directory made with `create_dir`, which never
/// follows a pre-existing path, removed on drop whatever the exit.
struct PrivateTempDir(std::path::PathBuf);

impl PrivateTempDir {
    fn new() -> Result<Self, String> {
        for _ in 0..16 {
            let n = TMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir()
                .join(format!("gitwand-base-{}-{n}-{nanos:x}", std::process::id()));
            let mut b = std::fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
            match b.create(&dir) {
                Ok(()) => return Ok(Self(dir)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("temp dir: {e}")),
            }
        }
        Err("temp dir: no free name".to_string())
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The object id of `path` as git would store it: a symlink is its link text
/// (`hash-object -- <path>` follows it, and fails on a dangling link or a link
/// to a directory), a file its content through the clean filters.
fn working_object_id(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    let abs = root.join(path);
    let is_link = std::fs::symlink_metadata(&abs)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !is_link {
        return git_run(root, &["hash-object", "--", path]);
    }
    let bytes = link_text(&abs).map_err(|e| format!("read link {path}: {e}"))?;
    let mut child = crate::git::git_cmd()
        .args(["hash-object", "--stdin"])
        .current_dir(root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("git hash-object: {e}"))?;
    // A write error (EPIPE: git exited early) is not the answer: git's own
    // message is, once it is waited for.
    let written = {
        use std::io::Write;
        let mut stdin = child.stdin.take().ok_or("git hash-object: no stdin")?;
        stdin.write_all(&bytes)
    };
    let out = child
        .wait_with_output()
        .map_err(|e| format!("git hash-object: {e}"))?;
    if !out.status.success() {
        Err(format!(
            "git hash-object failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    } else if let Err(e) = written {
        Err(format!("git hash-object: {e}"))
    } else {
        Ok(out.stdout)
    }
}

/// The text of the symlink at `abs` as git stores it (bytes preserved on
/// unix; on Windows `\` as `/`, verbatim prefix dropped).
fn link_text(abs: &Path) -> std::io::Result<Vec<u8>> {
    let target = std::fs::read_link(abs)?;
    #[cfg(unix)]
    let bytes = std::os::unix::ffi::OsStrExt::as_bytes(target.as_os_str()).to_vec();
    #[cfg(not(unix))]
    let bytes = windows_link_text(&target.to_string_lossy()).into_bytes();
    Ok(bytes)
}

/// A Windows link target as git stores it: the `\\?\` verbatim prefix
/// `read_link` may add dropped (`\\?\UNC\srv\x` is `\\srv\x`), then `\` as `/`.
#[cfg(any(not(unix), test))]
fn windows_link_text(target: &str) -> String {
    let t = match target.strip_prefix("\\\\?\\UNC\\") {
        Some(rest) => format!("\\\\{rest}"),
        None => target.strip_prefix("\\\\?\\").unwrap_or(target).to_string(),
    };
    t.replace('\\', "/")
}

/// Whether git on this repo makes symlinks as such (`core.symlinks`, true
/// when unset). Off, a link in the base is checked out as a plain file, and
/// a file against a link is not a type change.
fn symlinks_enabled(root: &Path) -> Result<bool, String> {
    Ok(git_try(root, &["config", "--bool", "core.symlinks"])?
        .map(|o| String::from_utf8_lossy(&o).trim() != "false")
        .unwrap_or(true))
}

/// The mode of the entry of `path` at `base` (`100644`, `120000`, `160000`
/// for a gitlink, `040000` for a tree), empty when `ls-tree` lists nothing.
fn base_mode(root: &Path, base: &str, path: &str) -> Result<String, String> {
    let out = git_run(
        root,
        &["--literal-pathspecs", "ls-tree", "-z", base, "--", path],
    )?;
    let end = out.iter().position(|b| *b == b' ').unwrap_or(0);
    Ok(String::from_utf8_lossy(&out[..end]).into_owned())
}

/// The base side of a restored path. A link is never handed to `git diff
/// --no-index` (it follows links to decide whether a side is a directory, and
/// fails when only one side is): the base blob is always a regular file in a
/// private temp dir, and a link on disk is copied there too as its text, so
/// links are compared as text. A regular file on disk is diffed in place.
struct RestoredBase {
    _dir: Option<PrivateTempDir>,
    /// The base blob, in a temp file; empty for an `opaque` base.
    old: std::path::PathBuf,
    /// The disk side as a temp file; `None`: the working path itself.
    new: Option<std::path::PathBuf>,
    /// The path changed type (file <-> link, or a gitlink / tree became a
    /// file or link) since the base.
    typechange: bool,
    /// The base entry is a gitlink or a tree: it has no blob to compare, only
    /// a type change.
    opaque: bool,
}

impl RestoredBase {
    /// The disk side as `git diff --no-index` is handed it.
    fn new_side(&self, path: &str) -> std::ffi::OsString {
        match &self.new {
            Some(p) => p.as_os_str().to_os_string(),
            None => std::ffi::OsString::from(path),
        }
    }
}

fn write_private(file: &Path, bytes: &[u8], path: &str, what: &str) -> Result<(), String> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .map_err(|e| format!("{what} of {path}: {e}"))?;
    f.write_all(bytes)
        .map_err(|e| format!("{what} of {path}: {e}"))
}

/// The blob of `path` at `base`, for a file on disk that was deleted and
/// recreated; `None` when the working file is the same content and the same
/// type. Identity is decided by object id (the working file hashed through
/// the repo's clean filters), so a mode difference or a line-ending filter
/// cannot make an identical file look changed. A link against a file with the
/// same text has the same id and still is a type change. A link on disk is a
/// link even when `core.symlinks` is off (git stores it as 120000); only a
/// base link checked out as a plain file is excused then.
fn restored_base_file(root: &Path, base: &str, path: &str) -> Result<Option<RestoredBase>, String> {
    let mode = base_mode(root, base, path)?;
    if !matches!(mode.as_str(), "" | "100644" | "100755" | "120000") {
        // A gitlink: nothing to read, whatever is on disk now is a different
        // kind of entry. (A tree is never restored: the list is name-status,
        // which only lists blobs, and `task_file_diff` checks the mode first.)
        return Ok(Some(RestoredBase {
            _dir: None,
            old: std::path::PathBuf::new(),
            new: None,
            typechange: true,
            opaque: true,
        }));
    }
    let spec = format!("{base}:{path}");
    let want = git_run(root, &["rev-parse", "--verify", &spec])?;
    let have = working_object_id(root, path)?;
    let enabled = symlinks_enabled(root)?;
    let base_link = mode == "120000";
    let abs = root.join(path);
    let disk_link = std::fs::symlink_metadata(&abs)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    let typechange = base_link != disk_link && !(base_link && !disk_link && !enabled);
    if !typechange && String::from_utf8_lossy(&want).trim() == String::from_utf8_lossy(&have).trim()
    {
        return Ok(None);
    }
    let blob = git_run(root, &["cat-file", "blob", &spec])?;
    let dir = PrivateTempDir::new()?;
    let old = dir.0.join("base");
    write_private(&old, &blob, path, "base blob")?;
    // Only a link on disk needs a copy (its text). A regular file is diffed
    // in place, whatever the base entry: git sees no link on either side, so
    // nothing is read into memory.
    let new = if disk_link {
        let bytes = link_text(&abs).map_err(|e| format!("read link {path}: {e}"))?;
        let new = dir.0.join("work");
        write_private(&new, &bytes, path, "working copy")?;
        Some(new)
    } else {
        None
    };
    Ok(Some(RestoredBase {
        _dir: Some(dir),
        old,
        new,
        typechange,
        opaque: false,
    }))
}

/// `+a -d` of the file on disk against its blob at `base`, and whether it is
/// a type change; `None` when they are the same content and type. A `git
/// diff` that failed (exit 1, nothing on stdout, a message on stderr) is not
/// "same content": the row stays, with no numbers.
fn restored_counts(root: &Path, base: &str, path: &str) -> Result<Option<(Counts, bool)>, String> {
    // An error of the restored-base step (a file the process cannot read) keeps
    // the row with no numbers, like an unreadable untracked file: it must not
    // fail the whole list. `task_file_diff` still reports it.
    let rb = match restored_base_file(root, base, path) {
        Ok(Some(rb)) => rb,
        Ok(None) => return Ok(None),
        Err(_) => return Ok(Some((Counts::default(), false))),
    };
    if rb.opaque {
        return Ok(Some((Counts::default(), true)));
    }
    let out = crate::git::git_cmd()
        .args(["diff", "--no-index", "--numstat", "-z", "--"])
        .arg(&rb.old)
        .arg(rb.new_side(path))
        .current_dir(root)
        .output()
        .map_err(|e| format!("git diff: {e}"))?;
    match out.status.code() {
        Some(0) => Ok(rb.typechange.then(|| (Counts::default(), true))),
        Some(1) if out.stdout.is_empty() && !out.stderr.is_empty() => {
            Ok(Some((Counts::default(), rb.typechange)))
        }
        Some(1) => {
            let c = parse_numstat(&out.stdout).into_values().next();
            if rb.typechange {
                // Listed whatever the numbers (a link and a file of the same
                // text are 0 0, as `git diff` says).
                return Ok(Some((c.unwrap_or_default(), true)));
            }
            // No numbers, or a text file with none changed (a mode-only
            // difference): nothing differs in content.
            Ok(c.filter(|c| c.binary || c.additions > 0 || c.deletions > 0)
                .map(|c| (c, false)))
        }
        _ => Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    #[test]
    fn error_label_names_the_subcommand() {
        let mut args = vec!["--literal-pathspecs"];
        args.extend(crate::git::PATCH_CONFIG);
        args.extend(["diff", "-M", "--no-color", "abc", "--", "f"]);
        assert_eq!(git_subcommand(&args), "diff");
        assert_eq!(git_subcommand(&["rev-parse", "--verify", "x"]), "rev-parse");
        assert_eq!(git_subcommand(&["-c", "a=b"]), "");
        let repo = TempRepo::new();
        let e = git_run(
            &repo.path,
            &[
                "--literal-pathspecs",
                "-c",
                "core.quotePath=false",
                "cat-file",
                "-p",
                "deadbeef",
            ],
        )
        .unwrap_err();
        assert!(e.starts_with("git cat-file failed"), "{e}");
    }

    fn on_branch(repo: &TempRepo, name: &str) {
        repo.git(&["checkout", "-q", "-b", name]);
    }

    fn target(repo: &TempRepo) -> Option<(String, TargetSource)> {
        resolve_target(&repo.path)
            .unwrap()
            .map(|t| (t.ref_name, t.source))
    }

    fn row<'a>(c: &'a TaskChanges, path: &str) -> &'a TaskChangedFile {
        c.files
            .iter()
            .find(|f| f.path == path)
            .unwrap_or_else(|| panic!("{path} not listed in {:?}", c.files))
    }

    #[test]
    fn target_prefers_stack_parent_then_source_then_default() {
        let repo = TempRepo::new();
        repo.git(&["branch", "parent"]);
        repo.git(&["branch", "origin-ish"]);
        on_branch(&repo, "task");
        assert_eq!(
            target(&repo),
            Some(("main".into(), TargetSource::DefaultBranch))
        );
        repo.git(&["config", "branch.task.gitwandSource", "origin-ish"]);
        assert_eq!(
            target(&repo),
            Some(("origin-ish".into(), TargetSource::CreatedFrom))
        );
        repo.git(&["config", "branch.task.gitwandParent", "parent"]);
        assert_eq!(
            target(&repo),
            Some(("parent".into(), TargetSource::StackParent))
        );
    }

    #[test]
    fn default_branch_from_origin_head_else_main_else_master() {
        // origin/HEAD names `trunk`, which wins over main.
        let repo = TempRepo::new();
        repo.git(&["branch", "trunk"]);
        repo.add_bare_origin();
        repo.git(&["fetch", "-q", "origin"]);
        repo.git(&["update-ref", "refs/remotes/origin/trunk", "main"]);
        repo.git(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
        ]);
        on_branch(&repo, "task");
        assert_eq!(
            default_branch_ref(&repo.path).unwrap(),
            Some("trunk".into())
        );

        // No origin/HEAD: main.
        let repo = TempRepo::new();
        assert_eq!(default_branch_ref(&repo.path).unwrap(), Some("main".into()));

        // No main: master.
        let repo = TempRepo::new();
        repo.git(&["branch", "-m", "main", "master"]);
        assert_eq!(
            default_branch_ref(&repo.path).unwrap(),
            Some("master".into())
        );

        // Only a remote-tracking branch: its remote ref.
        let repo = TempRepo::new();
        repo.add_bare_origin();
        on_branch(&repo, "task");
        repo.git(&["branch", "-D", "main"]);
        assert_eq!(
            default_branch_ref(&repo.path).unwrap(),
            Some("origin/main".into())
        );
    }

    #[test]
    fn target_equal_to_branch_uses_upstream() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        repo.git(&["branch", "--set-upstream-to=origin/main", "main"]);
        assert_eq!(
            target(&repo),
            Some(("origin/main".into(), TargetSource::Upstream))
        );
        // No upstream: nothing to compare with.
        repo.git(&["branch", "--unset-upstream", "main"]);
        assert_eq!(target(&repo), None);
    }

    #[test]
    fn missing_target_ref_falls_through() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        repo.git(&["config", "branch.task.gitwandSource", "gone"]);
        repo.git(&["config", "branch.task.gitwandParent", "also-gone"]);
        assert_eq!(
            target(&repo),
            Some(("main".into(), TargetSource::DefaultBranch))
        );
    }

    #[test]
    fn detached_head_is_uncommitted_only() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "--detach"]);
        repo.write("new.txt", "x\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("detached"));
        assert!(c.target.is_none());
        assert!(c.merge_base.is_none());
        // Rows are diffed against the resolved HEAD.
        assert_eq!(c.diff_base, Some(repo.git(&["rev-parse", "HEAD"])));
        assert_eq!(row(&c, "new.txt").status, "A");
    }

    #[test]
    fn copy_on_detached_head_is_an_addition() {
        let repo = TempRepo::new();
        repo.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "a");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["config", "status.renames", "copies"]);
        // Copy detection takes a modified file as a source.
        repo.write("c.txt", "one\ntwo\nthree\nfour\nfive\n");
        repo.write("a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        repo.git(&["add", "-A"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        // Like `diff -M` in the other mode: an addition with no old path.
        let copy = row(&c, "c.txt");
        assert_eq!(copy.old_path, None, "{:?}", c.files);
        assert_eq!(copy.status, "A");
        assert_eq!(copy.additions, 5);
    }

    #[test]
    fn renames_off_in_config_still_pairs_on_detached_head() {
        let repo = TempRepo::new();
        repo.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "a");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["config", "status.renames", "false"]);
        repo.git(&["config", "diff.renames", "false"]);
        repo.git(&["mv", "a.txt", "b.txt"]);
        repo.write("b.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        repo.git(&["add", "-A"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.files.len(), 1, "{:?}", c.files);
        let b = row(&c, "b.txt");
        assert_eq!(b.status, "R");
        assert_eq!(b.old_path.as_deref(), Some("a.txt"));
        assert_eq!((b.additions, b.deletions), (1, 0));
    }

    fn numbered(prefix: &str, n: usize) -> String {
        (1..=n).map(|i| format!("{prefix}{i}\n")).collect()
    }

    #[test]
    fn rename_limit_in_status_config_does_not_split_renames_on_detached_head() {
        let repo = TempRepo::new();
        repo.commit("a.txt", &numbered("a", 20), "a");
        repo.commit("b.txt", &numbered("b", 20), "b");
        repo.git(&["checkout", "-q", "--detach"]);
        // `status` reads `status.renameLimit`, `diff -M` does not.
        repo.git(&["config", "status.renameLimit", "1"]);
        repo.git(&["mv", "a.txt", "a2.txt"]);
        repo.git(&["mv", "b.txt", "b2.txt"]);
        repo.write("a2.txt", &format!("{}extra\n", numbered("a", 20)));
        repo.write("b2.txt", &format!("{}extra\n", numbered("b", 20)));
        repo.git(&["add", "-A"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.files.len(), 2, "{:?}", c.files);
        for (new, old) in [("a2.txt", "a.txt"), ("b2.txt", "b.txt")] {
            let r = row(&c, new);
            assert_eq!(r.status, "R", "{:?}", c.files);
            assert_eq!(r.old_path.as_deref(), Some(old));
            assert_eq!((r.additions, r.deletions), (1, 0));
            assert!(r.uncommitted);
        }
    }

    #[test]
    fn staged_rename_then_rewritten_in_worktree_is_listed_as_diff_head_sees_it() {
        let repo = TempRepo::new();
        repo.commit("a.txt", &numbered("a", 20), "a");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["mv", "a.txt", "a2.txt"]);
        // Status pairs HEAD -> index (R100); `diff -M HEAD` pairs HEAD ->
        // working tree, where the two files are unrelated.
        repo.write("a2.txt", &numbered("z", 31));
        let c = task_changes_at(&repo.path).unwrap();
        let old = row(&c, "a.txt");
        assert_eq!(old.status, "D", "{:?}", c.files);
        assert_eq!((old.additions, old.deletions), (0, 20));
        let new = row(&c, "a2.txt");
        assert_eq!(new.status, "A");
        assert_eq!(new.old_path, None);
        assert_eq!((new.additions, new.deletions), (31, 0));
        assert!(old.uncommitted && new.uncommitted);
    }

    #[test]
    fn removed_from_index_but_identical_on_disk_is_not_listed_on_detached_head() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "one\ntwo\n", "f");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["rm", "-q", "--cached", "f.txt"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert!(c.files.is_empty(), "{:?}", c.files);
    }

    #[test]
    fn removed_from_index_and_edited_on_disk_is_modified_on_detached_head() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "one\ntwo\n", "f");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.git(&["rm", "-q", "--cached", "f.txt"]);
        repo.write("f.txt", "one\ntwo\nthree\n");
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "f.txt");
        assert_eq!(c.files.len(), 1, "{:?}", c.files);
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("M", 1, 0));
        assert!(f.uncommitted);
    }

    #[test]
    fn conflict_on_detached_head_is_flagged() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "base\n", "f");
        repo.git(&["checkout", "-q", "-b", "other"]);
        repo.commit("f.txt", "theirs\n", "theirs");
        repo.git(&["checkout", "-q", "--detach", "main"]);
        repo.commit("f.txt", "ours\n", "ours");
        let out = std::process::Command::new(crate::git::git_binary())
            .args(["merge", "other"])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        assert!(!out.status.success(), "merge should conflict");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        let f = row(&c, "f.txt");
        assert!(f.conflicted, "{:?}", c.files);
        assert_eq!(c.files.iter().filter(|r| r.path == "f.txt").count(), 1);
    }

    #[test]
    fn a_tracked_file_named_head_does_not_break_the_list() {
        let repo = TempRepo::new();
        repo.commit("HEAD", "h\n", "a file named HEAD");
        repo.git(&["checkout", "-q", "--detach"]);
        repo.write("HEAD", "h\nh2\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "HEAD").additions, 1);
    }

    #[test]
    fn unrelated_histories_are_uncommitted_only() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "--orphan", "other"]);
        repo.git(&["rm", "-rfq", "."]);
        repo.commit("o.txt", "o\n", "orphan");
        repo.write("dirty.txt", "d\n");
        repo.git(&["config", "branch.other.gitwandSource", "main"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("no-merge-base"));
        assert_eq!(c.target.as_ref().map(|t| t.ref_name.as_str()), Some("main"));
        assert!(c.merge_base.is_none());
        assert_eq!(c.diff_base, Some(repo.git(&["rev-parse", "HEAD"])));
        assert_eq!(c.files.len(), 1);
        assert_eq!(c.files[0].path, "dirty.txt");
    }

    #[test]
    fn no_target_is_uncommitted_only() {
        let repo = TempRepo::new();
        // On main with no upstream: nothing to compare with.
        repo.write("dirty.txt", "d\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.reason.as_deref(), Some("no-target"));
        assert!(c.merge_base.is_none());
        assert_eq!(c.diff_base, Some(repo.git(&["rev-parse", "HEAD"])));
        assert_eq!(c.files.len(), 1);
    }

    #[test]
    fn lists_committed_staged_unstaged_untracked_deleted() {
        let repo = TempRepo::new();
        repo.commit("staged.txt", "1\n", "base");
        repo.commit("unstaged.txt", "1\n", "base");
        repo.commit("gone.txt", "1\n", "base");
        on_branch(&repo, "task");
        repo.commit("committed.txt", "a\nb\n", "work");
        repo.write("staged.txt", "1\n2\n");
        repo.git(&["add", "staged.txt"]);
        repo.write("unstaged.txt", "1\n2\n3\n");
        std::fs::remove_file(repo.path.join("gone.txt")).unwrap();
        repo.write("untracked.txt", "u\n");

        let c = task_changes_at(&repo.path).unwrap();
        assert!(!c.uncommitted_only);
        assert_eq!(
            c.target,
            Some(TaskTarget {
                ref_name: "main".into(),
                source: TargetSource::DefaultBranch
            })
        );
        assert_eq!(c.merge_base, Some(repo.git(&["rev-parse", "main"])));
        assert_eq!(c.diff_base, c.merge_base);
        let paths: Vec<_> = c.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "committed.txt",
                "gone.txt",
                "staged.txt",
                "unstaged.txt",
                "untracked.txt"
            ]
        );
        let committed = row(&c, "committed.txt");
        assert_eq!(
            (
                committed.status.as_str(),
                committed.uncommitted,
                committed.additions
            ),
            ("A", false, 2)
        );
        assert_eq!(row(&c, "staged.txt").status, "M");
        assert!(row(&c, "staged.txt").uncommitted);
        assert_eq!(row(&c, "staged.txt").additions, 1);
        assert!(row(&c, "unstaged.txt").uncommitted);
        assert_eq!(row(&c, "unstaged.txt").additions, 2);
        let gone = row(&c, "gone.txt");
        assert_eq!((gone.status.as_str(), gone.uncommitted), ("D", true));
        let untracked = row(&c, "untracked.txt");
        assert_eq!(
            (untracked.status.as_str(), untracked.uncommitted),
            ("A", true)
        );
    }

    #[test]
    fn rename_is_one_row_with_old_path() {
        let repo = TempRepo::new();
        repo.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "a");
        on_branch(&repo, "task");
        repo.git(&["mv", "a.txt", "b.txt"]);
        repo.write("b.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "rename"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.files.len(), 1, "{:?}", c.files);
        let f = &c.files[0];
        assert_eq!(f.status, "R");
        assert_eq!(f.path, "b.txt");
        assert_eq!(f.old_path.as_deref(), Some("a.txt"));
        assert_eq!((f.additions, f.deletions), (1, 0));
    }

    #[test]
    fn binary_file_has_binary_flag_and_zero_counts() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        std::fs::write(repo.path.join("img.bin"), [0u8, 159, 146, 150, 0, 1, 2]).unwrap();
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "bin"]);
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "img.bin");
        assert!(f.binary);
        assert_eq!((f.additions, f.deletions), (0, 0));
    }

    #[test]
    fn conflicted_file_is_flagged() {
        let repo = TempRepo::new();
        repo.commit("c.txt", "base\n", "base");
        on_branch(&repo, "task");
        repo.commit("c.txt", "task\n", "task side");
        repo.git(&["checkout", "-q", "main"]);
        repo.commit("c.txt", "main\n", "main side");
        repo.git(&["checkout", "-q", "task"]);
        let out = std::process::Command::new(crate::git::git_binary())
            .args(["merge", "main"])
            .current_dir(&repo.path)
            .output()
            .unwrap();
        assert!(!out.status.success(), "merge should conflict");
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "c.txt");
        assert!(f.conflicted);
        assert!(f.uncommitted);
        assert_eq!(c.files.iter().filter(|f| f.path == "c.txt").count(), 1);
    }

    #[test]
    fn odd_paths_survive() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        let mut names = vec!["sp ace.txt", "é.txt"];
        if cfg!(unix) {
            names.push("q\"uote.txt");
            names.push("new\nline.txt");
        }
        for n in &names {
            repo.write(n, "x\n");
        }
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "odd"]);
        repo.write("untracked é.txt", "y\n");
        let c = task_changes_at(&repo.path).unwrap();
        names.push("untracked é.txt");
        for n in &names {
            let hits: Vec<_> = c.files.iter().filter(|f| f.path == *n).collect();
            assert_eq!(hits.len(), 1, "{n:?} in {:?}", c.files);
            assert_eq!(hits[0].status, "A", "{n:?}");
        }
    }

    #[test]
    fn ignored_files_are_not_listed() {
        let repo = TempRepo::new();
        repo.commit(".gitignore", "*.log\n", "ignore");
        on_branch(&repo, "task");
        repo.write("debug.log", "noise\n");
        repo.write("real.txt", "x\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "debug.log"));
        assert!(c.files.iter().any(|f| f.path == "real.txt"));
    }

    #[test]
    fn list_is_capped_at_5000() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        let dir = repo.path.join("many");
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5001 {
            std::fs::write(dir.join(format!("f{i:05}.txt")), "x").unwrap();
        }
        COUNT_CALLS.with(|n| n.set(0));
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(c.files.len(), 5000);
        assert!(c.truncated);
        // Only the rows kept are read, not the 5,001 untracked files.
        assert_eq!(COUNT_CALLS.with(|n| n.get()), 5000);
        assert_eq!(c.files[0].additions, 1);
    }

    #[test]
    fn untracked_file_counts_its_lines() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        repo.write("three.txt", "a\nb\nc\n");
        repo.write("unterminated.txt", "a\nb");
        repo.write("empty.txt", "");
        std::fs::write(repo.path.join("bin.dat"), [1u8, 0, 2]).unwrap();
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "three.txt").additions, 3);
        assert_eq!(row(&c, "unterminated.txt").additions, 2);
        assert_eq!(row(&c, "empty.txt").additions, 0);
        let bin = row(&c, "bin.dat");
        assert!(bin.binary);
        assert_eq!((bin.additions, bin.deletions), (0, 0));
        assert_eq!(row(&c, "three.txt").deletions, 0);

        // Same in uncommitted-only mode.
        repo.git(&["checkout", "-q", "--detach"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(row(&c, "three.txt").additions, 3);
        assert!(row(&c, "bin.dat").binary);
    }

    #[test]
    fn branch_tracking_upstream_with_no_default_is_no_target() {
        let repo = TempRepo::new();
        repo.add_bare_origin();
        on_branch(&repo, "task");
        repo.git(&["push", "-q", "origin", "task"]);
        repo.git(&["branch", "--set-upstream-to=origin/task", "task"]);
        repo.git(&["branch", "-D", "main"]);
        repo.git(&["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
        repo.git(&["update-ref", "-d", "refs/remotes/origin/main"]);
        assert_eq!(target(&repo), None);
        repo.write("dirty.txt", "d\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("no-target"));
        assert!(c.target.is_none());
    }

    #[test]
    fn staged_rename_git_status_pairs_marks_the_old_path_uncommitted() {
        let repo = TempRepo::new();
        repo.commit("a.txt", "one\ntwo\nthree\nfour\nfive\n", "a");
        on_branch(&repo, "task");
        // Rewritten and committed: against the base, a.txt and b.txt are
        // unrelated; against HEAD the staged move is a pure rename.
        repo.commit("a.txt", "x1\nx2\nx3\nx4\nx5\nx6\n", "rewrite");
        repo.git(&["mv", "a.txt", "b.txt"]);
        let c = task_changes_at(&repo.path).unwrap();
        let old = row(&c, "a.txt");
        assert_eq!(old.status, "D");
        assert!(old.uncommitted, "{:?}", c.files);
        assert!(row(&c, "b.txt").uncommitted);
    }

    #[test]
    fn deleted_then_untracked_again_is_modified() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "old\n", "f");
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "drop f"]);
        repo.write("f.txt", "new1\nnew2\nnew3\n");
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "f.txt");
        assert_eq!(f.status, "M");
        assert!(f.uncommitted);
        assert_eq!((f.additions, f.deletions), (3, 1));
        assert_eq!(c.files.iter().filter(|f| f.path == "f.txt").count(), 1);
    }

    #[test]
    fn unborn_head_with_staged_and_untracked_is_no_target() {
        let repo = TempRepo::new();
        let fresh = repo.sandbox.join("unborn");
        std::fs::create_dir_all(&fresh).unwrap();
        crate::worktree::test_support::git_at(&fresh, &["init", "-q", "-b", "main"]);
        std::fs::write(fresh.join("staged.txt"), "s\n").unwrap();
        crate::worktree::test_support::git_at(&fresh, &["add", "staged.txt"]);
        std::fs::write(fresh.join("loose.txt"), "1\n2\n3\n").unwrap();
        let c = task_changes_at(&fresh).unwrap();
        assert!(c.uncommitted_only);
        assert_eq!(c.reason.as_deref(), Some("no-target"));
        assert!(c.target.is_none());
        // Nothing to diff against: null, serialized as such.
        assert!(c.merge_base.is_none() && c.diff_base.is_none());
        let json = serde_json::to_value(&c).unwrap();
        assert!(json.get("diffBase").is_some_and(|v| v.is_null()));
        let paths: Vec<_> = c.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["loose.txt", "staged.txt"]);
        let loose = row(&c, "loose.txt");
        assert_eq!((loose.status.as_str(), loose.additions), ("A", 3));
        let staged = row(&c, "staged.txt");
        assert_eq!((staged.status.as_str(), staged.additions), ("A", 0));
        assert!(c.files.iter().all(|f| f.uncommitted));
    }

    /// A task deleted `l` (a symlink to `target`) and it is back on disk,
    /// untracked: a restored row, whatever the link points at.
    #[cfg(unix)]
    fn restored_symlink(target: &str, back_to: &str) -> TempRepo {
        let repo = TempRepo::new();
        std::os::unix::fs::symlink(target, repo.path.join("l")).unwrap();
        repo.git(&["add", "l"]);
        repo.git(&["commit", "-q", "-m", "link"]);
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "l"]);
        repo.git(&["commit", "-q", "-m", "drop link"]);
        std::os::unix::fs::symlink(back_to, repo.path.join("l")).unwrap();
        repo
    }

    #[cfg(unix)]
    #[test]
    fn restored_dangling_symlink_does_not_break_the_list() {
        // Identical link, dangling: same object id, so no row.
        let c = task_changes_at(&restored_symlink("missing", "missing").path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "l"), "{:?}", c.files);
        // Another dangling target: one modified row.
        let c = task_changes_at(&restored_symlink("missing", "gone").path).unwrap();
        let l = row(&c, "l");
        assert_eq!((l.status.as_str(), l.additions, l.deletions), ("M", 1, 1));
    }

    #[cfg(unix)]
    #[test]
    fn restored_symlink_to_a_directory_does_not_break_the_list() {
        let repo = restored_symlink("d", "d");
        std::fs::create_dir(repo.path.join("d")).unwrap();
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "l"), "{:?}", c.files);
    }

    #[test]
    fn a_file_named_like_the_base_id_does_not_break_the_list() {
        let repo = TempRepo::new();
        repo.git(&["checkout", "-q", "--detach"]);
        let head = repo.git(&["rev-parse", "HEAD"]);
        repo.write(&head, "x\n");
        repo.write("README.md", "hello\nmore\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "README.md").additions, 1);
        assert_eq!(row(&c, &head).status, "A");
    }

    #[cfg(unix)]
    #[test]
    fn untracked_symlink_counts_one_addition() {
        let repo = TempRepo::new();
        on_branch(&repo, "task");
        std::os::unix::fs::symlink("README.md", repo.path.join("link")).unwrap();
        let c = task_changes_at(&repo.path).unwrap();
        let l = row(&c, "link");
        assert_eq!((l.status.as_str(), l.additions, l.binary), ("A", 1, false));
    }

    #[test]
    fn deleted_then_restored_identical_is_not_listed() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "same\n", "f");
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "drop f"]);
        repo.write("f.txt", "same\n");
        repo.write("other.txt", "o\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "f.txt"), "{:?}", c.files);
        assert!(c.files.iter().any(|f| f.path == "other.txt"));
    }

    #[test]
    fn deleted_then_restored_edited_counts_exactly() {
        let repo = TempRepo::new();
        repo.commit("f.txt", "a\nb\nc\n", "f");
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "f.txt"]);
        repo.git(&["commit", "-q", "-m", "drop f"]);
        repo.write("f.txt", "a\nB\nc\nd\n");
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "f.txt");
        assert_eq!(f.status, "M");
        assert!(f.uncommitted);
        assert_eq!((f.additions, f.deletions, f.binary), (2, 1, false));
    }

    #[cfg(unix)]
    #[test]
    fn deleted_then_restored_identical_executable_is_not_listed() {
        use std::os::unix::fs::PermissionsExt;
        let repo = TempRepo::new();
        repo.commit("run.sh", "#!/bin/sh\necho hi\n", "script");
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "run.sh"]);
        repo.git(&["commit", "-q", "-m", "drop script"]);
        repo.write("run.sh", "#!/bin/sh\necho hi\n");
        std::fs::set_permissions(
            repo.path.join("run.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        repo.write("other.txt", "o\n");
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "run.sh"), "{:?}", c.files);
        assert!(c.files.iter().any(|f| f.path == "other.txt"));
    }

    #[cfg(unix)]
    #[derive(Clone, Copy)]
    enum Entry {
        File(&'static str),
        Link(&'static str),
    }

    #[cfg(unix)]
    fn put(repo: &TempRepo, e: Entry) {
        match e {
            Entry::File(t) => repo.write("f", t),
            Entry::Link(t) => std::os::unix::fs::symlink(t, repo.path.join("f")).unwrap(),
        }
    }

    /// `f` is `base` at the merge-base, the task deletes it in a commit, and
    /// `back` is on disk, untracked.
    #[cfg(unix)]
    fn restored_typed(base: Entry, back: Entry) -> TempRepo {
        let repo = TempRepo::new();
        put(&repo, base);
        repo.git(&["add", "f"]);
        repo.git(&["commit", "-q", "-m", "f"]);
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "f"]);
        repo.git(&["commit", "-q", "-m", "drop f"]);
        put(&repo, back);
        repo
    }

    #[cfg(unix)]
    #[test]
    fn restored_file_back_as_a_link_of_the_same_text_is_a_typechange() {
        let repo = restored_typed(Entry::File("target"), Entry::Link("target"));
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "f");
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("T", 0, 0));
        assert!(f.uncommitted);
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_back_as_a_file_of_the_same_text_is_a_typechange() {
        let repo = restored_typed(Entry::Link("target"), Entry::File("target"));
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "f").status, "T");
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_with_other_text_is_modified_and_file_link_swaps_are_typechanges() {
        let c = task_changes_at(&restored_typed(Entry::Link("a"), Entry::Link("b")).path).unwrap();
        let f = row(&c, "f");
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("M", 1, 1));
        let c =
            task_changes_at(&restored_typed(Entry::File("one\n"), Entry::Link("b")).path).unwrap();
        assert_eq!(row(&c, "f").status, "T");
        let c =
            task_changes_at(&restored_typed(Entry::Link("a"), Entry::File("two\n")).path).unwrap();
        assert_eq!(row(&c, "f").status, "T");
        let c = task_changes_at(&restored_typed(Entry::File("one\n"), Entry::File("two\n")).path)
            .unwrap();
        assert_eq!(row(&c, "f").status, "M");
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_as_a_file_with_core_symlinks_off_is_not_a_typechange() {
        let repo = restored_typed(Entry::Link("target"), Entry::File("target"));
        repo.git(&["config", "core.symlinks", "false"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert!(c.files.iter().all(|f| f.path != "f"), "{:?}", c.files);
        std::fs::write(repo.path.join("f"), "other").unwrap();
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "f").status, "M");
    }

    #[test]
    fn windows_link_targets_lose_the_verbatim_prefix() {
        assert_eq!(windows_link_text("\\\\?\\C:\\x\\y"), "C:/x/y");
        assert_eq!(
            windows_link_text("\\\\?\\UNC\\srv\\share\\y"),
            "//srv/share/y"
        );
        assert_eq!(windows_link_text("..\\a\\b"), "../a/b");
    }

    /// `docs` is a link to a directory at the base; the task removes it in a
    /// commit and `back` (a link or a file) is on disk, untracked.
    #[cfg(unix)]
    fn restored_dir_link(base_text: &str, back: Entry) -> TempRepo {
        let repo = TempRepo::new();
        repo.write("shared/a.txt", "a\n");
        repo.write("shared2/b.txt", "b\n");
        std::os::unix::fs::symlink(base_text, repo.path.join("docs")).unwrap();
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "docs"]);
        on_branch(&repo, "task");
        repo.git(&["rm", "-q", "docs"]);
        repo.git(&["commit", "-q", "-m", "drop docs"]);
        match back {
            Entry::File(t) => repo.write("docs", t),
            Entry::Link(t) => std::os::unix::fs::symlink(t, repo.path.join("docs")).unwrap(),
        }
        repo
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_to_a_directory_pointing_at_another_directory_is_listed() {
        let repo = restored_dir_link("shared", Entry::Link("shared2"));
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "docs");
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("M", 1, 1));
    }

    #[cfg(unix)]
    #[test]
    fn restored_link_whose_base_text_is_an_absolute_directory_is_compared_as_text() {
        let probe = TempRepo::new();
        let abs = |n: &str| probe.path.join(n).to_string_lossy().into_owned();
        // As another link.
        let repo = restored_dir_link(&abs("shared"), Entry::Link("shared2"));
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "docs");
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("M", 1, 1));
        // As a regular file.
        let repo = restored_dir_link(&abs("shared"), Entry::File("plain\n"));
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "docs").status, "T");
        // Dot and dot-dot link texts.
        for t in [".", ".."] {
            let repo = restored_dir_link(t, Entry::Link("shared2"));
            let c = task_changes_at(&repo.path).unwrap();
            assert_eq!(row(&c, "docs").status, "M", "{t}");
        }
    }

    /// `sub` is a gitlink at the merge-base; the task removes it and a
    /// regular file `sub` is on disk.
    fn restored_gitlink() -> TempRepo {
        let repo = TempRepo::new();
        let id = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{id},sub"),
        ]);
        repo.git(&["commit", "-q", "-m", "gitlink"]);
        on_branch(&repo, "task");
        repo.git(&["update-index", "--force-remove", "sub"]);
        repo.git(&["commit", "-q", "-m", "drop sub"]);
        repo.write("sub", "now a file\n");
        repo
    }

    #[test]
    fn restored_gitlink_replaced_by_a_file_is_a_typechange_without_failing_the_list() {
        let repo = restored_gitlink();
        let c = task_changes_at(&repo.path).unwrap();
        let f = row(&c, "sub");
        assert_eq!((f.status.as_str(), f.additions, f.deletions), ("T", 0, 0));
        assert!(c.files.iter().any(|f| f.path == "sub"));
    }

    #[cfg(unix)]
    #[test]
    fn a_real_link_replacing_a_file_is_a_typechange_even_with_core_symlinks_off() {
        let repo = restored_typed(Entry::File("target"), Entry::Link("target"));
        repo.git(&["config", "core.symlinks", "false"]);
        let c = task_changes_at(&repo.path).unwrap();
        assert_eq!(row(&c, "f").status, "T");
    }
}
