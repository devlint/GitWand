//! v4 — The registry of the repositories the user opened.
//!
//! The webview may not decide which folders the backend works in: a script
//! injected in the page could name any of them. A folder is usable when it
//! belongs to a repository listed here, and an entry is only ever added after
//! a native answer of the user (a picker or a question the page can neither
//! draw nor answer). The list lives in
//! `{data_local_dir}/gitwand/opened-repos.json`, outside any repository.
//!
//! `admit` reads files only: it starts no process, so nothing of a folder's
//! own git configuration runs before the folder is known to be opened.
//! Whatever cannot be read or parsed on the way is a refusal.

use crate::git::submodules::{check_embedded_repo, Embedded, EmbeddedRepo};
use crate::worktree::hooks::{display_path, renamed_without_verbatim};
use crate::worktree::record::record_key;
use serde::{Deserialize, Serialize};
use std::cell::OnceCell;
use std::fmt;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard, Once};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::Runtime;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    /// A repository's main worktree root (a bare repository: its folder).
    Repo,
    /// A folder an older version opened for its `.gitwand-workspace.json`.
    /// Opens nothing; kept so that the file of a user who has one still loads,
    /// and theirs to forget.
    WorkspaceDir,
}

/// How the user gave access.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Via {
    Dialog,
    Clone,
    Migration,
    /// Named by such a file, in an older version. Nothing adds one any more.
    WorkspaceFile,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedRepo {
    /// Canonical, without Windows' verbatim prefix.
    pub path: String,
    pub kind: Kind,
    /// The home directory, a folder containing it, or a filesystem root.
    pub broad: bool,
    pub via: Via,
    /// Seconds since the Unix epoch, like the worktree records.
    pub added_at: u64,
    /// Whether it had a `.git` when it was opened: without it, it is no longer
    /// what the user opened (`is_replaced`). `false` in a file written before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub own_git: bool,
}

/// Why a folder is usable, with the registry entry that makes it so. The
/// entry's `broad` is that of the checkout the folder is in: a linked worktree
/// may cover the home directory when its main worktree does not.
#[derive(Clone, Debug)]
pub enum Admission {
    Root(OpenedRepo),
    Inside(OpenedRepo),
    LinkedWorktree(OpenedRepo),
}

impl Admission {
    pub fn entry(&self) -> &OpenedRepo {
        match self {
            Admission::Root(e) | Admission::Inside(e) | Admission::LinkedWorktree(e) => e,
        }
    }
}

#[derive(Clone, Debug)]
pub enum AdmitError {
    /// The folder does not exist (or cannot be resolved): not a refusal, a
    /// deleted worktree was not "never opened".
    Missing(String),
    /// The canonical folder, which no registry entry covers.
    NotOpened(PathBuf),
}

impl fmt::Display for AdmitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AdmitError::Missing(why) => write!(f, "cwd does not resolve: {why}"),
            // Parsed by the frontend, and identical in the dev-server.
            AdmitError::NotOpened(dir) => write!(f, "repo-not-opened: {}", display_path(dir)),
        }
    }
}

/// Whether a grant outlives this session.
#[derive(Clone, Debug)]
pub enum Saved {
    Persisted,
    /// The grant holds until the app quits; the reason it could not be saved.
    SessionOnly(String),
}

// ─── The process-wide registry ────────────────────────────────

static REGISTRY: LazyLock<Registry> = LazyLock::new(|| Registry::new(dirs::home_dir()));

/// Where the app keeps the registry, `None` when the system names no data
/// folder (the registry then lasts for the session).
pub fn store_path() -> Option<PathBuf> {
    Some(
        dirs::data_local_dir()?
            .join("gitwand")
            .join("opened-repos.json"),
    )
}

/// The registry of this process.
pub fn global() -> &'static Registry {
    &REGISTRY
}

/// Opens `path` for the parity probe, which has no user to ask. The app never
/// calls it, and it refuses a registry that a file backs.
pub fn seed_in_memory(path: &Path) -> Result<(), String> {
    if REGISTRY.state().store.is_some() {
        return Err("the registry is backed by a file".to_string());
    }
    REGISTRY.register(path, Kind::Repo, Via::Dialog).map(|_| ())
}

/// Backs the registry with a file. Called by the app only (`run()`): tests
/// and the parity probe stay in memory and never see the user's file.
pub fn init_store(path: PathBuf) {
    REGISTRY.init_store(path);
}

// ─── Paths ────────────────────────────────────────────────────

/// The canonical path as git, `cmd.exe` and the frontend can use it (no
/// `\\?\` prefix). A path that does not resolve is returned as given.
#[cfg(test)]
pub fn plain_path(p: &Path) -> String {
    display_path(&p.canonicalize().unwrap_or_else(|_| p.to_path_buf()))
}

/// Whether the plain spelling of `canonical` still names that folder.
fn has_plain_spelling(canonical: &Path) -> bool {
    !cfg!(windows) || !renamed_without_verbatim(&canonical.to_string_lossy())
}

/// Comparison key of a canonical path. `None` when it is not UTF-8: a lossy
/// key could equal another folder's.
fn key(canonical: &Path) -> Option<PathBuf> {
    canonical
        .to_str()
        .map(|s| PathBuf::from(record_key(s, cfg!(windows))))
}

/// Whether a repository at `root` covers far more than a project: the home
/// directory, a folder containing it, or a filesystem root.
pub fn is_broad(root: &Path, home: Option<&Path>) -> bool {
    let canonical = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let root = canonical(root);
    if root.parent().is_none() {
        return true;
    }
    let Some(home) = home else {
        static WARNED: Once = Once::new();
        WARNED.call_once(|| {
            eprintln!("[gitwand] no home directory: only filesystem roots count as broad")
        });
        return false;
    };
    let home = canonical(home);
    // The volume that holds the user's files on macOS shows them here again.
    #[cfg(target_os = "macos")]
    let again = home
        .strip_prefix("/")
        .ok()
        .map(|below| Path::new("/System/Volumes/Data").join(below));
    #[cfg(not(target_os = "macos"))]
    let again: Option<PathBuf> = None;
    // A path that is not UTF-8 has no key: compared as it is.
    let form = |p: &Path| key(p).unwrap_or_else(|| p.to_path_buf());
    std::iter::once(&home).chain(&again).any(|home| {
        form(home).starts_with(form(&root)) || home.ancestors().any(|a| same_folder(a, &root))
    })
}

/// Whether two paths reach one folder under names that canonicalizing keeps
/// apart (a bind mount, a macOS firmlink).
#[cfg(unix)]
fn same_folder(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (a.metadata(), b.metadata()) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_folder(_: &Path, _: &Path) -> bool {
    false
}

// ─── Finding a folder's repository by file reads ──────────────

/// The repository a folder belongs to.
struct Located {
    /// Main worktree root; the repository's own folder when it is bare.
    root: PathBuf,
    /// Root of the checkout the folder is in (`root`, or a linked worktree).
    top: PathBuf,
    linked: bool,
    /// The git folder shared by every worktree of the repository.
    git_dir: PathBuf,
    /// See `named_checkouts`.
    named: OnceCell<Vec<PathBuf>>,
}

impl Located {
    /// The checkouts, as keys, that the git folders holding this one point
    /// back at (`core.worktree`), read once for a check: files of its own
    /// repository only.
    fn named_checkouts(&self) -> &[PathBuf] {
        self.named.get_or_init(|| {
            self.git_dir
                .ancestors()
                .filter(|dir| is_git_root(dir))
                .filter_map(|dir| key(&core_worktree(dir)?))
                .collect()
        })
    }
}

/// Main root of the repository containing `dir`, `None` when there is none or
/// its `.git` links do not hold together.
pub fn repo_root_of(dir: &Path) -> Option<PathBuf> {
    locate(&dir.canonicalize().ok()?).map(|l| l.root)
}

/// Root of the checkout containing `dir`: a linked worktree's own folder
/// where `repo_root_of` gives its repository.
pub fn checkout_root_of(dir: &Path) -> Option<PathBuf> {
    locate(&dir.canonicalize().ok()?).map(|l| l.top)
}

/// The folder to open for `dir`: its repository's main root, so that every
/// worktree of it is opened too. A worktree of a submodule has none: git keeps
/// that repository in `.git/modules/`, inside another's git folder. Its own
/// checkout is opened instead.
pub fn root_to_open(dir: &Path) -> Option<PathBuf> {
    let root = repo_root_of(dir)?;
    if root.iter().any(|name| name == ".git") {
        checkout_root_of(dir)
    } else {
        Some(root)
    }
}

fn locate(canonical: &Path) -> Option<Located> {
    for dir in canonical.ancestors() {
        match dir.join(".git").symlink_metadata() {
            Ok(_) => return from_dot_git(dir),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(_) => return None,
        }
        // A `.git` folder belongs to the folder above it.
        if !is_named_dot_git(dir) && git_may_take(dir) {
            let common = dir.join("commondir");
            return Some(Located {
                root: dir.to_path_buf(),
                top: dir.to_path_buf(),
                linked: false,
                git_dir: if is_absent(&common) {
                    dir.to_path_buf()
                } else {
                    resolve_link(dir, &read_link_file(&common).ok()?)?
                },
                named: OnceCell::new(),
            });
        }
    }
    None
}

/// Whether nothing at or above `dir` even looks like a repository. A broken
/// or forged `.git`, or one that cannot be ruled out, does.
pub fn is_outside_any_repository(dir: &Path) -> bool {
    let Ok(dir) = dir.canonicalize() else {
        return false;
    };
    dir.ancestors().all(|d| {
        let absent = d
            .join(".git")
            .symlink_metadata()
            .is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory));
        absent && (is_named_dot_git(d) || !git_may_take(d))
    })
}

fn is_named_dot_git(dir: &Path) -> bool {
    dir.file_name() == Some(".git".as_ref())
}

/// Whether `dir` is a repository's git folder: a `.git`, or a bare root. A
/// folder that has a `.git` of its own is an ordinary checkout, whose tracked
/// files may well be called `HEAD`, `objects/` and `refs/`: they are content
/// anyone can write, not git's data. A `.git` that cannot be ruled out counts.
fn is_git_root(dir: &Path) -> bool {
    let has_no_dot_git = || {
        let found = dir.join(".git").symlink_metadata();
        found.is_err_and(|e| e.kind() == ErrorKind::NotFound)
    };
    is_git_dir(dir) && (is_named_dot_git(dir) || has_no_dot_git())
}

/// Whether `dir` has the files of a git folder.
fn is_git_dir(dir: &Path) -> bool {
    dir.join("HEAD").symlink_metadata().is_ok()
        && dir.join("objects").is_dir()
        && dir.join("refs").is_dir()
}

/// Whether nothing at all is at `path`. What cannot be looked at may be there.
fn is_absent(path: &Path) -> bool {
    path.symlink_metadata()
        .is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
}

/// Whether git run in `dir` may take it for a git folder, whoever wrote its
/// files: they may be tracked ones. More than `is_git_directory` (git's
/// setup.c) accepts, which reads `HEAD` and looks for `objects` and `refs` where
/// `commondir` says: libgit2 takes any `HEAD`, and a wrong yes only means that
/// the folder has to be opened by itself.
pub fn git_may_take(dir: &Path) -> bool {
    let has = |name: &str| !is_absent(&dir.join(name));
    has("HEAD") && (has("commondir") || (has("objects") && has("refs")))
}

/// The repository of the checkout at `top`, `None` when `top` has no `.git` or
/// a broken one.
fn from_dot_git(top: &Path) -> Option<Located> {
    let gitdir = dot_git_target(top)?;
    let itself = Located {
        root: top.to_path_buf(),
        top: top.to_path_buf(),
        linked: false,
        git_dir: gitdir.clone(),
        named: OnceCell::new(),
    };
    if top.join(".git").metadata().ok()?.is_dir() {
        return Some(itself);
    }

    let common = match read_link_file(&gitdir.join("commondir")) {
        Ok(text) => resolve_link(&gitdir, &text)?,
        // A submodule, or a git folder kept elsewhere: its own repository.
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return is_git_root(&gitdir).then_some(itself);
        }
        Err(_) => return None,
    };

    // A linked worktree. `top` wrote the link so far, so it proves nothing:
    // the repository must hold the admin folder, and that folder must point
    // back at `top`.
    if !is_git_root(&common) || gitdir.parent() != Some(common.join("worktrees").as_path()) {
        return None;
    }
    let back = read_link_file(&gitdir.join("gitdir")).ok()?;
    let back = gitdir.join(link_text(&back)?);
    if back.file_name() != Some(".git".as_ref()) || back.parent()?.canonicalize().ok()? != top {
        return None;
    }
    Some(Located {
        root: root_of(&common),
        top: top.to_path_buf(),
        linked: true,
        git_dir: common,
        named: OnceCell::new(),
    })
}

/// The main root of the repository whose git folder is `common`.
fn root_of(common: &Path) -> PathBuf {
    match common.parent() {
        Some(top) if is_named_dot_git(common) => top.to_path_buf(),
        _ => common.to_path_buf(),
    }
}

/// The git folder the `.git` of `top` is, or names.
fn dot_git_target(top: &Path) -> Option<PathBuf> {
    let dot_git = top.join(".git");
    if dot_git.metadata().ok()?.is_dir() {
        return dot_git.canonicalize().ok();
    }
    let text = read_link_file(&dot_git).ok()?;
    resolve_link(top, text.strip_prefix("gitdir: ")?)
}

/// `core.worktree` in the text of a git config.
fn core_worktree_in(text: &str) -> Option<String> {
    let mut in_core = false;
    let mut found = None;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_core = line.eq_ignore_ascii_case("[core]");
        }
        let Some((name, given)) = line.split_once('=').filter(|_| in_core) else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case("worktree") {
            continue;
        }
        let (mut value, mut quoted) = (String::new(), false);
        let mut chars = given.trim().chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => quoted = !quoted,
                '\\' => value.extend(chars.next()),
                '#' | ';' if !quoted => {
                    value.truncate(value.trim_end().len());
                    break;
                }
                c => value.push(c),
            }
        }
        found = Some(value);
    }
    found
}

/// The checkout the config of `git_dir` names (`core.worktree`: git writes it
/// for a submodule). By file reads, like every link here: git does not run in
/// a folder before it is admitted.
fn core_worktree(git_dir: &Path) -> Option<PathBuf> {
    ["config.worktree", "config"].iter().find_map(|name| {
        let text = read_link_file(&git_dir.join(name)).ok()?;
        resolve_link(git_dir, &core_worktree_in(&text)?)
    })
}

/// Whether the git folder `git_dir` works on another folder than `top`, or
/// may: a configuration that cannot be read, or that names a checkout in a way
/// `core_worktree_in` does not follow.
fn works_elsewhere(git_dir: &Path, top: &Path) -> bool {
    ["config", "config.worktree"].iter().any(|name| {
        let file = git_dir.join(name);
        if is_absent(&file) {
            return false;
        }
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return true;
        }
        let Ok(bytes) = std::fs::read(&file) else {
            return true;
        };
        // Only the path has to be readable, not a comment character or a name.
        let text = String::from_utf8_lossy(&bytes);
        let after_a_header = text.lines().any(|line| {
            let key = line.split('=').next().unwrap_or_default();
            key.rsplit_once(']')
                .is_some_and(|(_, key)| key.trim().eq_ignore_ascii_case("worktree"))
        });
        after_a_header
            || core_worktree_in(&text).is_some_and(|named| {
                named.contains(char::REPLACEMENT_CHARACTER)
                    || resolve_link(git_dir, &named).as_deref() != Some(top)
            })
    })
}

// ─── Repositories below an opened folder ──────────────────────

/// What git run in a folder finds before the root of the checkout that holds it.
enum Below {
    /// Nothing: it works in that checkout.
    Nothing,
    /// The checkout there, which has a `.git` of its own.
    Checkout(PathBuf),
    /// A folder it takes for a git folder, or that cannot be told from one.
    GitFolder,
}

/// `dir` and the folders above it, up to `root` (left out).
fn up_to<'a>(dir: &'a Path, root: &Path) -> impl Iterator<Item = &'a Path> {
    let levels = dir.components().count();
    dir.ancestors()
        .take(levels.saturating_sub(root.components().count()))
}

/// Whether git uses the `.git` of `dir`. It ignores a folder that is no git
/// folder, and goes on looking.
fn has_dot_git(dir: &Path) -> bool {
    let dot_git = dir.join(".git");
    match dot_git.symlink_metadata() {
        Ok(meta) if meta.is_dir() => git_may_take(&dot_git),
        Ok(_) => true,
        Err(_) => !is_absent(&dot_git),
    }
}

/// What git reads of a `HEAD`: its first 255 bytes. Only a regular file.
fn start_of(head: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    if !head.metadata().ok()?.is_file() {
        return None;
    }
    let mut start = Vec::new();
    let file = std::fs::File::open(head).ok()?;
    file.take(255).read_to_end(&mut start).ok()?;
    Some(start)
}

/// Whether git passes over the `.git` of `dir`, a folder that is damaged, and
/// goes on with `dir` itself, then above. libgit2 may still use it. `HEAD` is
/// judged as `validate_headref` (git's setup.c) does, on the bytes it reads:
/// what it refuses must never be taken for sound here, or the folder around
/// would go unseen. A `.git` file that leads to a damaged folder stops git.
fn is_passed_over(dir: &Path) -> bool {
    let dot_git = dir.join(".git");
    if !dot_git.is_dir() {
        return false;
    }
    let head = dot_git.join("HEAD");
    let is_space = |b: &u8| b" \t\r\n".contains(b);
    let names_a_commit = match std::fs::read_link(&head) {
        Ok(target) => target.to_str().is_some_and(|t| t.starts_with("refs/")),
        Err(_) => start_of(&head).is_some_and(|text| match text.strip_prefix(b"ref:") {
            Some(name) => {
                let at = name.iter().position(|b| !is_space(b)).unwrap_or(0);
                name[at..].starts_with(b"refs/")
            }
            None => {
                let end = text.iter().position(is_space).unwrap_or(text.len());
                let (id, rest) = text.split_at(end);
                matches!(id.len(), 40 | 64)
                    && id.iter().all(u8::is_ascii_hexdigit)
                    && rest.iter().all(is_space)
            }
        }),
    };
    // Entered, not only seen: git asks for that too.
    let can_enter = |name: &str| {
        let folder = dot_git.join(name);
        folder.is_dir()
            && folder
                .join("x")
                .symlink_metadata()
                .map_or_else(|e| e.kind() == ErrorKind::NotFound, |_| true)
    };
    !(names_a_commit && can_enter("objects") && can_enter("refs"))
}

/// `root` is not looked at: it is what was opened.
fn found_below(dir: &Path, root: &Path) -> Below {
    // The first checkout, when its `.git` is damaged.
    let mut damaged = None;
    for d in up_to(dir, root) {
        if has_dot_git(d) {
            if !is_passed_over(d) {
                // Two repositories, one for git and one for libgit2.
                return if damaged.is_some() {
                    Below::GitFolder
                } else {
                    Below::Checkout(d.to_path_buf())
                };
            }
            damaged.get_or_insert_with(|| d.to_path_buf());
        }
        // A `.git` folder belongs to the folder above it.
        if !is_named_dot_git(d) && git_may_take(d) {
            return Below::GitFolder;
        }
    }
    damaged.map_or(Below::Nothing, Below::Checkout)
}

/// Whether the checkout at `top`, below the opened `root`, is as open as it: a
/// nested repository, a submodule, or a linked worktree of an opened
/// repository. Not a `.git` that leads to another repository or another folder.
///
/// No tracked file is ever named `.git` and no command writes one, so a page
/// or a clone cannot make such a checkout; this holds whoever made it.
fn is_open_below(
    repos: &[OpenedRepo],
    top: &Path,
    root: &Path,
    home: Option<&Path>,
    depth: u8,
) -> bool {
    let Some(git_dir) = dot_git_target(top) else {
        return false;
    };
    if !is_absent(&git_dir.join("commondir")) {
        return from_dot_git(top).is_some_and(|found| {
            found.linked && is_worktree_below(repos, &found, root, home, depth)
        });
    }
    if !git_may_take(&git_dir) || works_elsewhere(&git_dir, top) {
        return false;
    }
    if git_dir.starts_with(top) {
        // `git-new-workdir` links these to another repository's.
        return ["config", "objects", "refs"].iter().all(|name| {
            let part = git_dir.join(name).symlink_metadata();
            !part.is_ok_and(|m| m.file_type().is_symlink())
        });
    }
    // A submodule: its git folder is in that of the checkout around it.
    let levels = top.components().count() - root.components().count();
    let around = top
        .ancestors()
        .skip(1)
        .take(levels)
        .find(|dir| has_dot_git(dir));
    around.is_some_and(|around| {
        dot_git_target(around).is_some_and(|own| git_dir.starts_with(own.join("modules")))
            && (up_to(around, root).next().is_none()
                || is_open_below(repos, around, root, home, depth))
    })
}

/// Whether the linked worktree `found`, below the opened `root`, is one of the
/// repository of `root`, of another opened one, or of one below an opened one.
fn is_worktree_below(
    repos: &[OpenedRepo],
    found: &Located,
    root: &Path,
    home: Option<&Path>,
    depth: u8,
) -> bool {
    let is_owner = |e: &OpenedRepo| {
        e.kind == Kind::Repo && !e.broad && owns(e, found) && !is_broad(Path::new(&e.path), home)
    };
    if locate(root).is_some_and(|l| l.git_dir == found.git_dir) || repos.iter().any(is_owner) {
        return true;
    }
    let main = if is_named_dot_git(&found.git_dir) {
        Some(found.root.clone())
    } else {
        core_worktree(&found.git_dir)
            .filter(|main| dot_git_target(main).as_ref() == Some(&found.git_dir))
    };
    // Worktrees that hold each other's repository would never end.
    depth < 4
        && main.is_some_and(|main| {
            admission_at(repos, &main, home, depth + 1).is_some_and(|a| !a.entry().broad)
        })
}

/// Whether the linked checkout `found` is one of the repository opened at
/// `entry`: git reports the root of a submodule, or of a git folder kept under
/// another name, as that folder. The entry's own `.git` may name it, but anyone
/// can write such a file: the folder must be inside the entry, or point back at
/// it. A repository also speaks for the submodules in its git folder, unless it
/// is home-level.
///
/// The entry's stored path decides first: nothing is read of an entry it rules
/// out, whose disk may not answer. What it lets through is checked in full.
fn owns(entry: &OpenedRepo, found: &Located) -> bool {
    let Some(stored) = entry_key(entry) else {
        return false;
    };
    if key(&found.root).as_ref() == Some(&stored) {
        return true;
    }
    let holds = key(&found.git_dir).is_some_and(|dir| dir.starts_with(&stored));
    if !holds && !found.named_checkouts().contains(&stored) {
        return false;
    }
    let Ok(top) = Path::new(&entry.path).canonicalize() else {
        return false;
    };
    let Some(own) = dot_git_target(&top) else {
        return false;
    };
    let is_common = own
        .join("commondir")
        .symlink_metadata()
        .is_err_and(|e| e.kind() == ErrorKind::NotFound);
    if !is_git_root(&own) || !is_common {
        return false;
    }
    if !own.starts_with(&top) && core_worktree(&own).as_ref() != Some(&top) {
        return false;
    }
    if found.git_dir == own {
        return true;
    }
    let Ok(below) = found.git_dir.strip_prefix(&own) else {
        return false;
    };
    let names: Vec<_> = below.iter().collect();
    let is = |at: usize, name: &str| names.get(at).is_some_and(|n| *n == name);
    !entry.broad && (is(0, "modules") || (is(0, "worktrees") && is(2, "modules")))
}

/// For the main root git reports as a git folder (a submodule's): the
/// outermost repository that keeps it, and its checkout.
pub fn kept_in(main_root: &Path) -> Option<(PathBuf, PathBuf)> {
    let git_dir = main_root.canonicalize().ok()?;
    if !is_git_root(&git_dir) {
        return None;
    }
    let checkout = core_worktree(&git_dir)?;
    let outermost = checkout
        .ancestors()
        .filter(|dir| dot_git_target(dir).is_some_and(|own| git_dir.starts_with(own)))
        .last()?
        .to_path_buf();
    Some((outermost, checkout))
}

fn is_dot_git(name: &std::ffi::OsStr) -> bool {
    let mut name = name.to_string_lossy().to_lowercase();
    if cfg!(windows) {
        // `.git::$INDEX_ALLOCATION`, `.git.` and `.git ` are `.git` there.
        name.truncate(name.find(':').unwrap_or(name.len()));
        name.truncate(name.trim_end_matches(['.', ' ']).len());
    }
    name == ".git"
}

/// Whether `dir` is a task GitWand 3.x made from a submodule: beside its git
/// folder, so in the superproject's (`.git/modules/<sub>.worktrees/<task>`,
/// or below `.git/worktrees/<w>/` for the submodule of a task).
fn is_task_in_git_folder(dir: &Path) -> bool {
    let Some(store) = dir.parent() else {
        return false;
    };
    let mut names = store.iter().skip_while(|name| !is_dot_git(name));
    // `nth` drops the `.git` itself, then the name of the task's worktree.
    let place = match names.nth(1) {
        Some(name) if name == "worktrees" => names.nth(1),
        name => name,
    };
    if place != Some("modules".as_ref()) {
        return false;
    }
    from_dot_git(dir).is_some_and(|l| {
        let mut expected = l.git_dir.into_os_string();
        expected.push(".worktrees");
        l.linked && expected == store.as_os_str()
    })
}

/// Whether the `.git` file of `path` names a worktree of the repository `repo`
/// is in. That git lists the place is not enough: when the folder was moved or
/// deleted by hand, another repository may be there now.
pub fn is_worktree_of(repo: &Path, path: &Path) -> bool {
    let admin_folder = || {
        let file = path.join(".git").canonicalize().ok()?;
        let text = read_link_file(&file).ok()?;
        let named = resolve_link(file.parent()?, text.strip_prefix("gitdir: ")?)?;
        let own = locate(&repo.canonicalize().ok()?)?.git_dir;
        Some(named.parent()? == own.join("worktrees"))
    };
    admin_folder().unwrap_or(false)
}

/// Reads one of git's link files. Only a regular file: reading a FIFO put in
/// its place would never return.
fn read_link_file(path: &Path) -> std::io::Result<String> {
    if path.metadata()?.is_file() {
        std::fs::read_to_string(path)
    } else {
        Err(ErrorKind::InvalidInput.into())
    }
}

/// Whether a resolved path is git's own: in a `.git`, in a bare repository,
/// or in a git folder kept under another name. Whoever writes there decides
/// what git runs, and which folders pass for linked worktrees.
pub fn in_git_folder(path: &Path) -> bool {
    in_git_folder_with(path, None)
}

/// `checkout`: `path` itself when a worktree is about to be made there.
fn in_git_folder_with<'a>(path: &'a Path, mut checkout: Option<&'a Path>) -> bool {
    // Such a task is the user's: only what is git's below it is refused.
    let task = path.ancestors().find(|dir| is_task_in_git_folder(dir));
    let below = task.and_then(|t| path.strip_prefix(t).ok()).unwrap_or(path);
    if below.iter().any(is_dot_git) {
        return true;
    }
    // A bare repository's worktrees are often checked out inside it: their
    // files are not git's, unless the checkout sits where git keeps its own.
    const GIT_OWN: [&str; 7] = [
        "worktrees",
        "modules",
        "hooks",
        "objects",
        "refs",
        "info",
        "logs",
    ];
    // A folder with a working `.git` is no git folder, whatever it contains.
    // A stray `.git` does not count: git ignores an empty one, and still uses
    // the folder around it as a bare repository.
    let is_checkout = |dir: &Path| {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            is_git_dir(&dot_git)
        } else {
            from_dot_git(dir).is_some()
        }
    };
    for dir in path.ancestors() {
        if Some(dir) == task {
            return false;
        }
        if is_checkout(dir) {
            checkout = checkout.or(Some(dir));
        } else if git_may_take(dir) {
            let place = checkout
                .and_then(|top| top.strip_prefix(dir).ok())
                .and_then(|below| below.iter().next());
            match place {
                Some(name) if !GIT_OWN.iter().any(|own| name.eq_ignore_ascii_case(own)) => {}
                _ => return true,
            }
        }
    }
    false
}

/// The path in a git link file, without its line ending.
fn link_text(text: &str) -> Option<&str> {
    let text = text.trim_end_matches(['\n', '\r']);
    (!text.is_empty()).then_some(text)
}

/// A git link, absolute or relative to `base` (the folder of its file).
fn resolve_link(base: &Path, text: &str) -> Option<PathBuf> {
    base.join(link_text(text)?).canonicalize().ok()
}

// ─── Registry ─────────────────────────────────────────────────

/// The file's shape. The entries are read one by one: one that this version
/// does not know (a later `kind` or `via`) must not discard the others.
#[derive(Serialize, Deserialize, Default)]
struct StoreFile {
    migrated: bool,
    repos: Vec<serde_json::Value>,
}

/// Enough to notice that another process rewrote the file.
type Stamp = Option<(SystemTime, u64)>;

fn stamp(path: &Path) -> Stamp {
    stamp_of(&path.metadata().ok()?)
}

fn stamp_of(meta: &std::fs::Metadata) -> Stamp {
    Some((meta.modified().ok()?, meta.len()))
}

/// Whether the file system has no locks at all (some network homes).
fn lock_unsupported(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    if let Some(code) = e.raw_os_error() {
        if [libc::ENOTSUP, libc::EOPNOTSUPP, libc::ENOSYS].contains(&code) {
            return true;
        }
    }
    e.kind() == ErrorKind::Unsupported
}

/// Holds the store's lock until dropped; `None` where locks do not exist.
type StoreLock = Option<std::fs::File>;

/// How long a change waits for another process to finish its own.
const LOCK_WAIT: Duration = Duration::from_secs(2);

/// Takes the lock that serializes the changes of every GitWand process. The
/// system releases it when the returned file is closed, crash included, so
/// the lock file left behind means nothing.
fn lock_store(store: &Path, wait: Duration) -> Result<StoreLock, String> {
    let path = store.with_extension("json.lock");
    let failed = |e: std::io::Error| format!("cannot lock {}: {e}", path.display());
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(failed)?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(failed)?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(std::fs::TryLockError::Error(e)) if lock_unsupported(&e) => return Ok(None),
            Err(e) => return Err(failed(e.into())),
        }
    }
}

/// What a read may do about the lock, which it needs only to move a corrupt
/// file aside.
#[derive(Clone, Copy, PartialEq)]
enum Lock {
    Held,
    /// Take it if it is free, without waiting.
    Try,
    /// It was just refused.
    Refused,
}

#[derive(Default)]
struct State {
    repos: Vec<OpenedRepo>,
    migrated: bool,
    /// Entries of the file this version cannot read, saved back as they are.
    unknown: Vec<serde_json::Value>,
    /// Entries of `repos` the file does not have: they survive a re-read.
    unsaved: Vec<OpenedRepo>,
    /// Why the last save failed: what keeps `unsaved` out of the file.
    unsaved_why: String,
    /// Keys of the forgotten paths the file may still have.
    forgotten: Vec<PathBuf>,
    store: Option<PathBuf>,
    stamp: Stamp,
    /// Why the file must not be written: it exists and could not be read.
    blocked: Option<String>,
    /// Where a corrupt file went, until a new list replaces it.
    set_aside: Option<PathBuf>,
}

/// The names a corrupt `store` is given, in order: an earlier one stays.
fn aside_names(store: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    let first = store.with_extension("json.corrupt");
    let next = |n: u32| store.with_extension(format!("json.corrupt-{n}"));
    std::iter::once(first).chain((2..).map(next))
}

fn is_there(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

impl State {
    /// Reads the file again if it may differ from what is in memory.
    /// Returns whether it was read.
    fn refresh(&mut self, lock: Lock) -> bool {
        let Some(path) = &self.store else {
            return false;
        };
        let stale = self.blocked.is_some() || stamp(path) != self.stamp;
        if stale {
            self.read(lock);
        }
        stale
    }

    /// Applies `change` and saves it, with the answer of `lock_store` (`None`
    /// without a store). It always applies in memory; an error says why the
    /// file does not have it.
    fn update(
        &mut self,
        lock: Option<Result<StoreLock, String>>,
        change: impl FnOnce(&mut State),
    ) -> Result<(), String> {
        let saved = match lock {
            None => {
                change(self);
                Ok(())
            }
            Some(Ok(_lock)) => {
                self.read(Lock::Held);
                change(self);
                self.save()
            }
            Some(Err(why)) => {
                self.refresh(Lock::Refused);
                change(self);
                Err(why)
            }
        };
        if let Err(why) = &saved {
            self.unsaved_why = why.clone();
        }
        saved
    }

    fn read(&mut self, lock: Lock) {
        let Some(path) = self.store.clone() else {
            return;
        };
        // Before reading, so that a write in between is noticed next time.
        self.stamp = stamp(&path);
        self.blocked = None;
        let file = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<StoreFile>(&bytes) {
                Ok(file) => file,
                // Moved aside under the lock only, or it could be a good file
                // that another process has just put there.
                Err(e) if lock != Lock::Held => {
                    let why = match lock {
                        Lock::Try => match lock_store(&path, Duration::ZERO) {
                            Ok(_lock) => return self.read(Lock::Held),
                            Err(why) => why,
                        },
                        _ => format!("{} is corrupt: {e}", path.display()),
                    };
                    self.blocked = Some(why);
                    StoreFile::default()
                }
                Err(e) => {
                    eprintln!("[gitwand] {} is corrupt: {e}", path.display());
                    let aside = aside_names(&path).find(|p| !is_there(p));
                    let aside = aside.unwrap_or_else(|| path.with_extension("json.corrupt"));
                    match std::fs::rename(&path, &aside) {
                        Ok(()) => self.set_aside = Some(aside),
                        Err(e) => {
                            self.blocked =
                                Some(format!("cannot move {} aside: {e}", path.display()));
                        }
                    }
                    self.stamp = None;
                    StoreFile::default()
                }
            },
            Err(e) if e.kind() == ErrorKind::NotFound => {
                // Moved by an earlier start, or by another process.
                let moved = aside_names(&path).take_while(|p| is_there(p)).last();
                self.set_aside = moved.or(self.set_aside.take());
                StoreFile::default()
            }
            Err(e) => {
                // Maybe only for a moment (another process holds it): what
                // is in memory stays, and the file is neither moved nor
                // overwritten.
                self.blocked = Some(format!("cannot read {}: {e}", path.display()));
                return;
            }
        };
        self.migrated |= file.migrated;
        self.repos.clear();
        self.unknown.clear();
        for raw in file.repos {
            match OpenedRepo::deserialize(&raw) {
                // An empty path would be a prefix of every folder.
                Ok(e) if !Path::new(&e.path).is_absolute() => {}
                Ok(e) => self.repos.push(e),
                Err(_) => self.unknown.push(raw),
            }
        }
        for target in std::mem::take(&mut self.forgotten) {
            self.remove(&target);
        }
        // What the file has by now (another process saved it) is saved.
        let repos = &self.repos;
        self.unsaved.retain(|e| {
            !repos
                .iter()
                .any(|r| same_entry(r, e) && r.own_git == e.own_git)
        });
        for e in self.unsaved.clone() {
            self.remove_unknown(entry_key(&e).as_ref());
            self.repos.retain(|r| !same_entry(r, &e));
            self.repos.push(e);
        }
    }

    fn add(&mut self, entry: OpenedRepo) {
        let k = entry_key(&entry);
        self.forgotten.retain(|f| Some(f) != k.as_ref());
        let replaced = self.remove_unknown(k.as_ref());
        // Opened again after it was replaced: the choice is about what is there now.
        let is_it = |r: &OpenedRepo| same_entry(r, &entry) && r.own_git == entry.own_git;
        let known = self.repos.iter().any(is_it);
        if !known {
            self.repos.retain(|r| !same_entry(r, &entry));
            self.repos.push(entry.clone());
        }
        let waiting = self.unsaved.iter().any(is_it);
        if (replaced || !known) && !waiting {
            self.unsaved.retain(|e| !same_entry(e, &entry));
            self.unsaved.push(entry);
        }
    }

    /// Removes what is recorded for a path, until the file has it no more.
    fn remove(&mut self, target: &PathBuf) -> bool {
        let before = self.repos.len();
        self.repos.retain(|e| entry_key(e).as_ref() != Some(target));
        self.unsaved
            .retain(|e| entry_key(e).as_ref() != Some(target));
        let removed = self.remove_unknown(Some(target)) || self.repos.len() < before;
        if removed {
            self.forgotten.push(target.clone());
        }
        removed
    }

    /// Removes the entries of a path that this version cannot read.
    fn remove_unknown(&mut self, target: Option<&PathBuf>) -> bool {
        let before = self.unknown.len();
        self.unknown.retain(|raw| {
            let path = raw.get("path").and_then(|p| p.as_str());
            let path = path.and_then(|p| key(Path::new(p)));
            path.is_none() || path.as_ref() != target
        });
        self.unknown.len() < before
    }

    /// Writes the file. The caller holds the lock and has just read it.
    fn save(&mut self) -> Result<(), String> {
        let Some(path) = &self.store else {
            return Ok(());
        };
        if let Some(why) = &self.blocked {
            return Err(why.clone());
        }
        let mut repos = Vec::new();
        for e in &self.repos {
            repos.push(serde_json::to_value(e).map_err(|e| e.to_string())?);
        }
        repos.extend(self.unknown.iter().cloned());
        let file = StoreFile {
            migrated: self.migrated,
            repos,
        };
        let written = crate::commands::worktree_trust::write_store(path, &file)?;
        self.stamp = stamp_of(&written);
        self.unsaved.clear();
        self.forgotten.clear();
        Ok(())
    }
}

fn entry_key(e: &OpenedRepo) -> Option<PathBuf> {
    key(Path::new(&e.path))
}

fn same_entry(a: &OpenedRepo, b: &OpenedRepo) -> bool {
    a.kind == b.kind && entry_key(a) == entry_key(b)
}

/// Why nothing is saved without a data folder.
const NO_FILE: &str = "the registry has no file";

/// A repository as a native window named it.
#[derive(Clone, Debug)]
pub struct Shown {
    /// The folder to open, canonical (from `root_to_open`).
    pub root: PathBuf,
    /// The folder that led to it: the one picked, or `root`.
    pub dir: PathBuf,
    /// The home-level folder the user was asked about, if any.
    pub broad: Option<PathBuf>,
}

pub struct Registry {
    home: Option<PathBuf>,
    state: Mutex<State>,
}

impl Registry {
    pub fn new(home: Option<PathBuf>) -> Self {
        Registry {
            home,
            state: Mutex::default(),
        }
    }

    /// `is_broad` against this registry's home directory.
    pub fn is_broad(&self, root: &Path) -> bool {
        is_broad(root, self.home.as_deref())
    }

    /// Whether the canonical `dir` is the `.config` of the home directory,
    /// where git reads `git/config`: by its place, or because the one of the
    /// home directory is a link to it.
    pub fn is_home_config(&self, dir: &Path) -> bool {
        let by_place = dir.parent().is_some_and(|p| self.is_broad(p))
            && dir
                .file_name()
                .is_some_and(|n| crate::commands::ops::is_config_folder_name(&n.to_string_lossy()));
        by_place
            || self
                .home
                .as_deref()
                .and_then(|home| home.join(".config").canonicalize().ok())
                .is_some_and(|config| config == dir)
    }

    /// Where a command may make the new folder `dest`, resolved: the check
    /// every clone and every new worktree goes through, before anything is
    /// created. A bare repository takes its worktrees inside its folder
    /// (`worktree`), but no clone.
    pub fn new_folder(&self, dest: &str, worktree: bool) -> Result<PathBuf, String> {
        use crate::commands::ops;

        let path = Path::new(dest);
        if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
            return Err(format!(
                "the destination must be absolute, without `..`: {dest}"
            ));
        }
        ops::check_clone_destination(dest)?;
        let target = destination(path)?;
        if in_git_folder_with(&target, worktree.then_some(&target)) {
            return Err(format!("the destination is inside a git folder: {dest}"));
        }
        let is_settings = |dir: &Path| {
            dir.parent().is_some_and(|p| self.is_home_config(p))
                && dir
                    .file_name()
                    .is_some_and(|n| ops::is_git_settings_folder_name(&n.to_string_lossy()))
        };
        if self.is_home_config(&target) || target.ancestors().any(is_settings) {
            return Err(format!(
                "git reads its own settings from .config in the home folder: {dest}"
            ));
        }
        Ok(target)
    }

    /// Refuses a new worktree at `dest` of the repository opened at `cwd` when
    /// it would not be opened with it, before anything is made.
    pub fn check_new_worktree(&self, cwd: &Path, dest: &Path) -> Result<(), String> {
        let repo = cwd
            .canonicalize()
            .ok()
            .filter(|dir| self.admit_canonical(dir).is_some())
            .and_then(|dir| locate(&dir));
        // A relative path is refused where it is used.
        let Some(repo) = repo.filter(|_| dest.is_absolute()) else {
            return Ok(());
        };
        let target = destination(dest)?;
        let place = key(&target);
        let found = Located {
            root: root_of(&repo.git_dir),
            top: target,
            linked: true,
            git_dir: repo.git_dir,
            named: OnceCell::new(),
        };
        let repos = self.state().repos.clone();
        let covers = |e: &OpenedRepo| {
            let holds = || {
                let (Some(place), Some(root)) = (&place, entry_key(e)) else {
                    return false;
                };
                let opened = || Path::new(&e.path).canonicalize().ok();
                place.starts_with(root)
                    && opened().is_some_and(|root| {
                        is_worktree_below(&repos, &found, &root, self.home.as_deref(), 0)
                    })
            };
            (!e.broad && holds()) || owns(e, &found)
        };
        if repos.iter().any(|e| e.kind == Kind::Repo && covers(e)) {
            return Ok(());
        }
        // A worktree of a submodule can be opened alone (`root_to_open`): the
        // repository that would open the new one is not.
        let main = core_worktree(&found.git_dir)
            .filter(|main| repo.linked && dot_git_target(main).as_ref() == Some(&found.git_dir));
        if let Some(main) = main {
            return Err(format!(
                "the worktree could not be opened with its repository: only the linked worktree {} is opened. Open the repository itself: {}",
                display_path(&repo.top),
                display_path(&main)
            ));
        }
        Err(format!(
            "the worktree could not be opened with its repository: its git folder {} does not name {} (core.worktree). Create it inside the repository's folder instead",
            display_path(&found.git_dir),
            display_path(&repo.top)
        ))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn init_store(&self, path: PathBuf) {
        crate::commands::worktree_trust::remove_stale_temps(&path, Duration::from_secs(3600));
        let mut s = self.state();
        s.unsaved = s.repos.clone();
        s.store = Some(path);
        s.read(Lock::Try);
    }

    /// Changes the registry and its file as one step for every process: what
    /// another one saved meanwhile is read first.
    fn update(&self, change: impl FnOnce(&mut State)) -> Result<(), String> {
        let lock = self.lock_file();
        self.state().update(lock, change)
    }

    /// The file's lock, taken before the one of `state`: admissions go on
    /// while this waits for another process. `None` without a file.
    fn lock_file(&self) -> Option<Result<StoreLock, String>> {
        let store = self.state().store.clone();
        store.map(|path| lock_store(&path, LOCK_WAIT))
    }

    pub fn admit(&self, dir: &Path) -> Result<Admission, AdmitError> {
        self.resolve(dir).map(|(_, admission)| admission)
    }

    /// `dir` made canonical once, and what admits exactly that folder.
    pub fn resolve(&self, dir: &Path) -> Result<(PathBuf, Admission), AdmitError> {
        if !dir.is_absolute() {
            return Err(AdmitError::Missing("not an absolute path".to_string()));
        }
        let dir = dir
            .canonicalize()
            .map_err(|e| AdmitError::Missing(e.to_string()))?;
        match self.admit_canonical(&dir) {
            Some(admission) if has_plain_spelling(&dir) => Ok((dir, admission)),
            _ => Err(AdmitError::NotOpened(dir)),
        }
    }

    fn admit_canonical(&self, dir: &Path) -> Option<Admission> {
        // Another GitWand process may have opened it, or forgotten it. The
        // lock is not held while the folder's files are read: a slow volume
        // must not hold up the other repositories.
        let mut s = self.state();
        s.refresh(Lock::Try);
        let repos = s.repos.clone();
        drop(s);
        admission_in(&repos, dir, self.home.as_deref())
    }

    /// Gives access to `path`. For a repository, `register_all` also checks
    /// that it is still what the user was shown.
    pub fn register(&self, path: &Path, kind: Kind, via: Via) -> Result<Saved, String> {
        let canonical = path
            .canonicalize()
            .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
        let entry = self.entry_for(&canonical, kind, via)?;
        let saved = self.update(|s| s.add(entry));
        Ok(self.outcome(saved))
    }

    /// Opens what a native window has just shown, with a result for each, and
    /// saves the file once. Each folder is checked again here, after the
    /// answer and after the wait for the file's lock: a folder replaced
    /// meanwhile is not the one the user accepted. `migrated` records in the
    /// same save that the migration took place.
    pub fn register_all(
        &self,
        shown: &[Shown],
        via: Via,
        migrated: bool,
    ) -> (Vec<Result<(), String>>, Saved) {
        let lock = self.lock_file();
        let entries: Vec<_> = shown.iter().map(|s| self.entry_shown(s, via)).collect();
        let saved = self.state().update(lock, |s| {
            s.migrated |= migrated;
            for entry in entries.iter().flatten() {
                s.add(entry.clone());
            }
        });
        let results = entries.into_iter().map(|e| e.map(|_| ())).collect();
        (results, self.outcome(saved))
    }

    /// Saves the grants that could not be saved before, if any.
    /// `session_only` tells which ones still are not.
    pub fn save_again(&self) {
        if !self.state().unsaved.is_empty() {
            let _ = self.update(|_| {});
        }
    }

    /// Why access through `entry` ends when the app quits, `None` when the
    /// file has it.
    pub fn session_only(&self, entry: &OpenedRepo) -> Option<String> {
        let s = self.state();
        if s.store.is_none() {
            return Some(NO_FILE.to_string());
        }
        let unsaved = s.unsaved.iter().any(|e| same_entry(e, entry));
        unsaved.then(|| s.unsaved_why.clone())
    }

    fn outcome(&self, saved: Result<(), String>) -> Saved {
        match saved {
            _ if self.state().store.is_none() => Saved::SessionOnly(NO_FILE.to_string()),
            Ok(()) => Saved::Persisted,
            Err(why) => Saved::SessionOnly(why),
        }
    }

    /// The home-level folder that opening `root` for `dir` would cover, if
    /// any: the repository itself, or the worktree `dir` is in.
    pub fn broad_folder(&self, root: &Path, dir: &Path) -> Option<PathBuf> {
        [Some(root.to_path_buf()), checkout_root_of(dir)]
            .into_iter()
            .flatten()
            .find(|folder| self.is_broad(folder))
    }

    fn entry_shown(&self, s: &Shown, via: Via) -> Result<OpenedRepo, String> {
        let same = s.root.canonicalize().is_ok_and(|now| now == s.root)
            && root_to_open(&s.dir).as_ref() == Some(&s.root)
            && self.broad_folder(&s.root, &s.dir) == s.broad;
        if !same {
            return Err(format!(
                "this folder changed since it was shown: {}",
                display_path(&s.root)
            ));
        }
        self.entry_for(&s.root, Kind::Repo, via)
    }

    fn entry_for(&self, canonical: &Path, kind: Kind, via: Via) -> Result<OpenedRepo, String> {
        let path = display_path(canonical);
        if !canonical.is_dir() {
            return Err(format!("not a directory: {path}"));
        }
        if key(canonical).is_none() {
            return Err(format!("this path is not valid UTF-8: {path}"));
        }
        if !has_plain_spelling(canonical) {
            return Err(format!("a folder name ends with a dot or a space: {path}"));
        }
        Ok(OpenedRepo {
            path,
            kind,
            broad: self.is_broad(canonical),
            via,
            added_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs()),
            own_git: !is_absent(&canonical.join(".git")),
        })
    }

    pub fn forget(&self, path: &str) -> Result<bool, String> {
        let Some(target) = key(Path::new(path)) else {
            return Ok(false);
        };
        let mut known = false;
        let saved = self.update(|s| {
            // Forgotten before, but the file may still have it: known too.
            known = s.store.is_some() && s.forgotten.contains(&target);
            known |= s.remove(&target);
        });
        if known {
            saved.map(|()| true)
        } else {
            Ok(false)
        }
    }

    pub fn list(&self) -> Vec<OpenedRepo> {
        let mut s = self.state();
        s.refresh(Lock::Try);
        s.repos.clone()
    }

    /// `list` for the user to read: an error when the file cannot be read,
    /// where what is in memory would pass for the whole list.
    pub fn list_saved(&self) -> Result<Vec<OpenedRepo>, String> {
        let mut s = self.state();
        s.refresh(Lock::Try);
        match &s.blocked {
            Some(why) => Err(why.clone()),
            None => Ok(s.repos.clone()),
        }
    }

    /// Where a list that could not be read was moved.
    pub fn set_aside(&self) -> Option<String> {
        self.state().set_aside.as_deref().map(display_path)
    }

    /// What this registry would admit had `path` been forgotten: a copy with
    /// no file, which changes nothing here.
    pub fn without(&self, path: &str) -> Self {
        let mut repos = self.list();
        let target = key(Path::new(path));
        repos.retain(|e| entry_key(e) != target);
        self.copy_of(repos)
    }

    /// This registry as it is now, with no file: for a look that may end long
    /// after its answer stopped being waited for.
    pub fn snapshot(&self) -> Self {
        self.copy_of(self.list())
    }

    fn copy_of(&self, repos: Vec<OpenedRepo>) -> Self {
        Registry {
            home: self.home.clone(),
            state: Mutex::new(State {
                repos,
                ..State::default()
            }),
        }
    }

    /// Whether the repositories known before the registry were already asked
    /// about.
    pub fn migrated(&self) -> bool {
        let mut s = self.state();
        s.refresh(Lock::Try);
        s.migrated
    }

    #[cfg(test)]
    fn set_migrated(&self) {
        if let Err(why) = self.update(|s| s.migrated = true) {
            eprintln!("[gitwand] the repository migration is not recorded: {why}");
        }
    }

    #[cfg(test)]
    fn store_file(&self) -> Option<PathBuf> {
        self.state().store.clone()
    }
}

/// The folder `path` will be once made, its existing part resolved.
fn destination(path: &Path) -> Result<PathBuf, String> {
    // Only what does not exist at all is taken as written: a link that
    // leads nowhere yet would have the folder made at its target.
    let is_absent = |p: &Path| {
        p.symlink_metadata()
            .is_err_and(|e| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
    };
    let base = path.ancestors().find(|p| !is_absent(p)).unwrap_or(path);
    let mut target = base
        .canonicalize()
        .map_err(|e| format!("the destination does not resolve: {} ({e})", path.display()))?;
    // One name at a time: joining an empty rest would end it with a `/`.
    target.extend(path.strip_prefix(base).unwrap_or(Path::new("")));
    Ok(target)
}

/// Whether the opened `root` lost the `.git` it had, and git now takes the
/// folder itself, or one above it, for the repository. In a submodule's place,
/// an upstream commit can put tracked files that look like a git folder. With
/// no repository at all there, it is still the folder the user opened.
fn is_replaced(entry: &OpenedRepo, root: &Path) -> bool {
    entry.own_git && is_absent(&root.join(".git")) && !is_outside_any_repository(root)
}

/// The entry that covers the canonical folder `dir`, if any.
fn admission_in(repos: &[OpenedRepo], dir: &Path, home: Option<&Path>) -> Option<Admission> {
    admission_at(repos, dir, home, 0)
}

/// `depth`: how many repositories were followed from the folder asked about.
fn admission_at(
    repos: &[OpenedRepo],
    dir: &Path,
    home: Option<&Path>,
    depth: u8,
) -> Option<Admission> {
    let dir_key = key(dir)?;
    // The entry as it holds for the checkout at `top`.
    let entry_at = |e: &OpenedRepo, top: &Path| OpenedRepo {
        broad: e.broad || is_broad(top, home),
        ..e.clone()
    };
    let mut roots: Vec<(PathBuf, &OpenedRepo)> = repos
        .iter()
        .filter(|e| e.kind == Kind::Repo)
        .filter_map(|e| Some((entry_key(e)?, e)))
        .collect();
    // The nearest root first: a repository registered below a broad one
    // answers for itself, without the broad one's limits.
    roots.sort_by_key(|(k, _)| std::cmp::Reverse(k.components().count()));

    let exact = roots.iter().find(|(k, _)| *k == dir_key);
    if let Some((_, e)) = exact.filter(|(_, e)| !is_replaced(e, dir)) {
        return Some(Admission::Root(entry_at(e, dir)));
    }
    // What git finds between the folder and the root is not always the root's.
    for (k, e) in roots.iter().filter(|(k, _)| dir_key.starts_with(k)) {
        // `dir` may be spelled otherwise than the entry (Windows).
        let root = dir.ancestors().nth(up_to(dir, k).count())?;
        if is_replaced(e, root) {
            continue;
        }
        let e = entry_at(e, Path::new(&e.path));
        let is_open = match found_below(dir, root) {
            // A broad root speaks for its own checkout only, and not for the
            // repositories below it, or opening the home directory would open
            // every one of them.
            Below::Nothing => {
                !e.broad
                    || locate(root).is_some_and(|l| !l.linked && key(&l.root).as_ref() == Some(k))
            }
            Below::Checkout(top) => !e.broad && is_open_below(repos, &top, root, home, depth),
            Below::GitFolder => false,
        };
        if is_open {
            return Some(Admission::Inside(e));
        }
    }
    // Every checkout above the folder, not only the nearest: a submodule or a
    // nested repository in a task's worktree is as open as the worktree.
    dir.ancestors()
        .filter_map(from_dot_git)
        .filter(|l| l.linked)
        .find_map(|l| {
            let root = key(&l.root)?;
            let (_, e) = roots
                .iter()
                .find(|(k, _)| *k == root)
                .or_else(|| roots.iter().find(|(_, e)| owns(e, &l)))?;
            let e = entry_at(e, &l.top);
            let is_open = match found_below(dir, &l.top) {
                Below::Nothing => true,
                Below::Checkout(top) => !e.broad && is_open_below(repos, &top, &l.top, home, depth),
                Below::GitFolder => false,
            };
            is_open.then_some(Admission::LinkedWorktree(e))
        })
}

// ─── Command arguments ────────────────────────────────────────

/// `given` as a path, refused with the messages of `safe_repo_path` when it
/// is blank or relative. Not trimmed: a folder's name may end with a space.
fn absolute(given: &str) -> Result<&Path, String> {
    let dir = Path::new(given);
    if given.trim().is_empty() {
        Err("cwd must not be empty".to_string())
    } else if !dir.is_absolute() {
        Err(format!("cwd must be absolute (got: {given})"))
    } else {
        Ok(dir)
    }
}

/// The plain spelling of an admitted canonical path, which must be a folder.
fn existing_dir(dir: &Path) -> Result<String, String> {
    if dir.is_dir() {
        Ok(display_path(dir))
    } else {
        Err("not a directory".to_string())
    }
}

/// Start of `RepoDir::file`'s refusal of a file git does not track.
pub const UNTRACKED: &str = "not tracked by git in this home-level repository";

/// The folder a command works in, admitted. A command that takes a `RepoDir`
/// cannot run on a folder the user did not open. Not `Deserialize`: this
/// is the only way in, and the refusal reaches the frontend unwrapped.
#[derive(Clone, Debug)]
pub struct RepoDir {
    canonical: String,
    given: String,
    admission: Admission,
    /// Held while a command that writes commits runs: they are GitWand's.
    #[allow(dead_code)]
    own: Option<std::sync::Arc<crate::own_writes::OwnWrite>>,
}

impl RepoDir {
    pub fn parse(given: &str) -> Result<Self, String> {
        Self::parse_in(&REGISTRY, given)
    }

    fn parse_in(registry: &Registry, given: &str) -> Result<Self, String> {
        let (dir, admission) = registry
            .resolve(absolute(given)?)
            .map_err(|e| e.to_string())?;
        Ok(RepoDir {
            canonical: existing_dir(&dir)?,
            given: given.to_string(),
            admission,
            own: None,
        })
    }

    /// `folder`, opened in a registry of its own: a test never touches the
    /// one of the process.
    #[cfg(test)]
    pub fn opened_for_test(folder: &Path) -> Self {
        let registry = Registry::new(None);
        registry.register(folder, Kind::Repo, Via::Dialog).unwrap();
        Self::parse_in(&registry, folder.to_str().unwrap()).unwrap()
    }

    /// The canonical folder, usable as a working directory on every platform.
    pub fn as_str(&self) -> &str {
        &self.canonical
    }

    /// Whether git may rewrite the worktree links of the opened repository
    /// from here. A folder inside it may hold tracked files that look like a
    /// repository of their own, whose links git would write wherever they
    /// say. A worktree of the opened one is told by the repository itself,
    /// whose admin folder points back at it (`from_dot_git`).
    pub fn is_checkout(&self) -> bool {
        let Admission::Inside(entry) = &self.admission else {
            return true;
        };
        let dir = Path::new(&self.canonical).canonicalize();
        dir.ok()
            .and_then(|dir| from_dot_git(&dir))
            .is_some_and(|l| l.linked && owns(entry, &l))
    }

    /// Whether the `.git` file of `path` names a worktree of the repository
    /// this folder is in. `git worktree repair` rewrites the folder that file
    /// names, in whichever repository it is. The file is resolved first: git
    /// reads a relative link from where the file really is.
    pub fn has_worktree(&self, path: &Path) -> bool {
        is_worktree_of(Path::new(&self.canonical), path)
    }

    /// The place, still listed by this repository, where another worktree is
    /// now: `git worktree repair` rewrites the `.git` it finds at each place,
    /// whoever it belongs to. One that leads nowhere is what a repair is for
    /// (the main repository moved). `paths` are the worktrees to repair, by
    /// default this folder: git first relinks each to where it is, so the
    /// place its entry had no longer counts.
    pub fn place_taken(&self, paths: &[String]) -> Result<Option<String>, String> {
        let failed = |what: &Path, e: std::io::Error| {
            format!("cannot check the worktree at {}: {e}", display_path(what))
        };
        let gone =
            |e: &std::io::Error| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory);
        // The admin folder that the `.git` file at `link` names.
        let named = |link: &Path| -> std::io::Result<Option<PathBuf>> {
            let file = match link.canonicalize() {
                Err(e) if gone(&e) => return Ok(None),
                file => file?,
            };
            if file.is_dir() {
                return Ok(None);
            }
            let text = read_link_file(&file)?;
            let target = text.strip_prefix("gitdir: ").and_then(link_text);
            let (Some(target), Some(base)) = (target, file.parent()) else {
                return Ok(None);
            };
            match base.join(target).canonicalize() {
                Err(e) if gone(&e) => Ok(None),
                target => target.map(Some),
            }
        };

        let own = Path::new(&self.canonical)
            .canonicalize()
            .ok()
            .and_then(|dir| locate(&dir))
            .ok_or_else(|| format!("no repository found: {}", self.canonical))?
            .git_dir
            .join("worktrees");
        let entries = match std::fs::read_dir(&own) {
            Err(e) if gone(&e) => return Ok(None),
            entries => entries.map_err(|e| failed(&own, e))?,
        };
        let itself = [self.canonical.clone()];
        let moved = if paths.is_empty() { &itself } else { paths };
        let relinked: Vec<PathBuf> = moved
            .iter()
            .filter_map(|p| named(&Path::new(p).join(".git")).ok()?)
            .collect();
        for entry in entries {
            let entry = entry.map_err(|e| failed(&own, e))?.path();
            let admin = entry.canonicalize().map_err(|e| failed(&entry, e))?;
            if relinked.contains(&admin) {
                continue;
            }
            let text = match read_link_file(&admin.join("gitdir")) {
                // No place at all: git skips the entry.
                Err(e) if gone(&e) || e.kind() == ErrorKind::InvalidInput => continue,
                text => text.map_err(|e| failed(&admin, e))?,
            };
            let Some(link) = link_text(&text).map(|t| admin.join(t)) else {
                continue;
            };
            let there = named(&link).map_err(|e| failed(&link, e))?;
            if there.is_some_and(|there| there != admin) {
                let place = link.parent().unwrap_or(&link);
                let place = place.canonicalize().unwrap_or_else(|_| place.to_path_buf());
                return Ok(Some(display_path(&place)));
            }
        }
        Ok(None)
    }

    /// What is at `rel`, a path git listed from this folder: a submodule, a
    /// repository nested there, or neither. That the index has a submodule at a
    /// place says nothing of what is there. It must be as open as its checkout,
    /// or opened itself, and what git finds there must be told from tracked
    /// files that look like a repository (`git::submodules`).
    fn embedded(&self, rel: &str) -> Result<Embedded, String> {
        let own = Path::new(&self.canonical)
            .canonicalize()
            .ok()
            .and_then(|own| locate(&own))
            .ok_or_else(|| AdmitError::NotOpened(PathBuf::from(&self.canonical)).to_string())?;
        let repos = REGISTRY.state().repos.clone();
        let home = REGISTRY.home.as_deref();
        check_embedded_repo(&self.canonical, rel, |dir| {
            let is_open = match found_below(dir, &own.top) {
                Below::Nothing => true,
                Below::Checkout(top) => is_open_below(&repos, &top, &own.top, home, 0),
                Below::GitFolder => false,
            };
            is_open || REGISTRY.admit(dir).is_ok()
        })
    }

    /// What is at `rel`, before the page opens it as a repository of its own.
    pub fn embedded_repo(&self, rel: &str) -> Result<EmbeddedRepo, String> {
        Ok(self.embedded(rel)?.state)
    }

    /// The folder of a submodule, for a command that runs git there: `None`
    /// when it is not initialised, an error when git would find a repository
    /// that is not opened.
    pub fn submodule(&self, rel: &str) -> Result<Option<PathBuf>, String> {
        let found = self.embedded(rel)?;
        match found.state {
            EmbeddedRepo::Ok => Ok(Some(found.dir)),
            EmbeddedRepo::NotInitialized => Ok(None),
            EmbeddedRepo::Refused if !found.is_open => {
                Err(AdmitError::NotOpened(found.dir).to_string())
            }
            EmbeddedRepo::Refused => Err(format!(
                "submodule not opened: git would find another repository at {rel}"
            )),
        }
    }

    /// What the webview sent: only for a command that stores the path for the
    /// frontend to match later.
    pub fn given(&self) -> &str {
        &self.given
    }

    /// A file of this folder, validated by `safe_repo_path`, and never one of
    /// git's own (`in_git_folder`). In a broad
    /// repository it must also be tracked by git: opening the home directory
    /// as a repository does not open `~/.ssh`. A folder is then refused too.
    pub fn file(&self, rel: &str) -> Result<PathBuf, String> {
        file_in(&self.canonical, self.admission.entry().broad, rel)
    }

    /// `file` without asking that the index has it: only for a name that git
    /// alone looks up, in commits. What is at that path now must not be read.
    pub fn path_in_commits(&self, rel: &str) -> Result<PathBuf, String> {
        path_in(&self.canonical, rel)
    }

    /// `file` for a write: see `writable`.
    pub fn file_to_write(&self, rel: &str) -> Result<PathBuf, String> {
        crate::git::writable(self.file(rel)?, rel)
    }
}

/// `RepoDir::file` for the main worktree of an opened repository, which git
/// names and which may not be opened itself: the same limits, whatever the
/// folder it was reached from.
pub fn file_of_main_worktree(root: &Path, rel: &str) -> Result<PathBuf, String> {
    file_in(&display_path(root), global().is_broad(root), rel)
}

/// `RepoDir::file` in the canonical folder `dir`.
fn file_in(dir: &str, broad: bool, rel: &str) -> Result<PathBuf, String> {
    let path = path_in(dir, rel)?;
    if broad && !tracks(dir, &path, rel)? {
        return Err(format!("{UNTRACKED}: {rel}"));
    }
    Ok(path)
}

/// `RepoDir::path_in_commits` in the canonical folder `dir`.
fn path_in(dir: &str, rel: &str) -> Result<PathBuf, String> {
    let path = crate::git::safe_repo_path(dir, rel)?;
    // `safe_repo_path` resolves the folder again: it must still be the one
    // that was admitted, not a symlink put in its place.
    if !Path::new(&display_path(&path)).starts_with(dir) {
        return Err(format!("cwd changed since it was checked: {dir}"));
    }
    if in_git_folder(&path) {
        return Err(format!("inside the git folder: {rel}"));
    }
    Ok(path)
}

/// Whether `path`, already resolved in `dir`, is a file of the git index.
fn tracks(dir: &str, path: &Path, rel: &str) -> Result<bool, String> {
    let failed = |why: String| format!("cannot check that git tracks {rel}: {why}");
    // A symlink left here leads nowhere yet; writing to it would create
    // its target, which is not the tracked file. A folder may be a nested
    // repository's (a tracked gitlink).
    let kind = path.symlink_metadata().map(|m| m.file_type());
    if kind.is_ok_and(|k| k.is_symlink() || k.is_dir()) {
        return Ok(false);
    }
    // The index is that of the checkout: the broad root's own, or that of
    // its linked worktree.
    let top = Path::new(dir)
        .canonicalize()
        .ok()
        .and_then(|dir| locate(&dir))
        .ok_or_else(|| failed("no repository found".to_string()))?
        .top;
    let in_top = path.strip_prefix(&top).map_err(|e| failed(e.to_string()))?;
    let out = crate::git::git_cmd()
        .args(["--literal-pathspecs", "ls-files", "--error-unmatch", "--"])
        .arg(in_top)
        .current_dir(display_path(&top))
        .output()
        .map_err(|e| failed(e.to_string()))?;
    match out.status.code() {
        // A deleted folder still matches the tracked files it had, all
        // of them deeper than the path itself. One line per match (git
        // quotes a line break in a name), so counting `/` is enough.
        Some(0) => {
            let depth = in_top.components().count();
            Ok(out
                .stdout
                .split(|b| *b == b'\n')
                .filter(|line| !line.is_empty())
                .all(|line| line.iter().filter(|b| **b == b'/').count() + 1 == depth))
        }
        Some(1) => Ok(false),
        _ => Err(failed(
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        )),
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for RepoDir {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let own = matches!(command.message.payload(), tauri::ipc::InvokeBody::Json(p)
            if crate::own_writes::writes_commits(command.name, p));
        let mut dir = RepoDir::parse(&String::from_command(command)?)?;
        if own {
            dir.own = Some(std::sync::Arc::new(crate::own_writes::OwnWrite::begin()));
        }
        Ok(dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::{git_at, TempRepo};

    /// A memory-only registry: no test goes through the process-wide one.
    fn registry() -> Registry {
        Registry::new(None)
    }

    fn with_repo(repo: &TempRepo) -> Registry {
        let r = registry();
        open(&r, &repo.path);
        r
    }

    fn open(r: &Registry, path: &Path) {
        r.register(path, Kind::Repo, Via::Dialog).unwrap();
    }

    fn assert_not_opened(got: Result<Admission, AdmitError>, dir: &Path) {
        match got {
            Err(AdmitError::NotOpened(p)) => assert_eq!(p, dir.canonicalize().unwrap()),
            other => panic!("expected NotOpened for {}, got {other:?}", dir.display()),
        }
    }

    fn init_repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git_at(dir, &["init", "-q", "-b", "main"]);
    }

    #[test]
    fn an_opened_checkout_replaced_by_a_git_folder_is_refused_until_opened_again() {
        let around = TempRepo::new();
        let sub = around.path.join("mods/sub");
        init_repo(&sub);
        let store = around.path.parent().unwrap().join(format!(
            "{}-opened.json",
            around.path.file_name().unwrap().to_string_lossy()
        ));
        let r = registry();
        r.init_store(store.clone());
        open(&r, &sub);
        assert!(matches!(r.admit(&sub), Ok(Admission::Root(_))));

        let look_alike = |dir: &Path| {
            for name in ["objects", "refs"] {
                std::fs::create_dir_all(dir.join(name)).unwrap();
            }
            std::fs::write(dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        };
        // The folder itself, or one above it: git would take either.
        std::fs::remove_dir_all(sub.join(".git")).unwrap();
        look_alike(&around.path.join("mods"));
        assert_not_opened(r.admit(&sub), &sub);
        look_alike(&sub);
        assert_not_opened(r.admit(&sub), &sub);
        assert_not_opened(r.admit(&sub.join("refs")), &sub.join("refs"));
        // Also after a restart, and with the repository around it opened.
        let again = registry();
        again.init_store(store.clone());
        assert_not_opened(again.admit(&sub), &sub);
        open(&again, &around.path);
        assert_not_opened(again.admit(&sub), &sub);

        // Opened again, as it is now; the file remembers that too.
        open(&again, &sub);
        assert!(matches!(again.admit(&sub), Ok(Admission::Root(_))));
        assert!(matches!(r.admit(&sub), Ok(Admission::Root(_))));
        assert_eq!(again.list().len(), 2);
        let _ = std::fs::remove_file(store.with_extension("json.lock"));
        let _ = std::fs::remove_file(store);
    }

    #[test]
    fn a_choice_made_again_holds_when_it_cannot_be_saved() {
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        std::fs::remove_dir_all(repo.path.join(".git")).unwrap();
        for name in ["objects", "refs"] {
            std::fs::create_dir_all(repo.path.join(name)).unwrap();
        }
        std::fs::write(repo.path.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let mut s = State {
            repos: r.list(),
            ..State::default()
        };
        let entry = r.entry_for(&repo.path.canonicalize().unwrap(), Kind::Repo, Via::Dialog);
        s.add(entry.unwrap());
        assert_eq!(s.repos.len(), 1);
        assert_eq!(s.unsaved.len(), 1, "to be saved again");
    }

    /// The sandbox as the home directory, itself a registered repository.
    fn broad_home() -> (TempRepo, Registry) {
        let repo = TempRepo::new();
        let r = Registry::new(Some(repo.path.clone()));
        open(&r, &repo.path);
        assert!(r.list()[0].broad);
        (repo, r)
    }

    #[test]
    fn root_is_admitted() {
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        match r.admit(&repo.path) {
            Ok(Admission::Root(e)) => {
                assert_eq!(e.path, plain_path(&repo.path));
                assert_eq!((e.kind, e.via, e.broad), (Kind::Repo, Via::Dialog, false));
                assert!(e.added_at > 0);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn subfolder_and_submodule_are_inside() {
        let repo = TempRepo::new();
        let lib = TempRepo::new();
        repo.write("src/deep/a.txt", "a");
        repo.git(&[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            lib.path.to_str().unwrap(),
            "sub",
        ]);
        let r = with_repo(&repo);
        for dir in ["src/deep", "sub"] {
            assert!(
                matches!(r.admit(&repo.path.join(dir)), Ok(Admission::Inside(_))),
                "{dir}"
            );
        }
    }

    #[test]
    fn linked_worktree_outside_is_admitted() {
        let repo = TempRepo::new();
        repo.commit("src/a.txt", "a", "a");
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let r = with_repo(&repo);
        for dir in [wt.clone(), wt.join("src")] {
            match r.admit(&dir) {
                Ok(Admission::LinkedWorktree(e)) => assert_eq!(e.path, plain_path(&repo.path)),
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(repo_root_of(&wt), Some(repo.path.clone()));
    }

    #[test]
    fn linked_worktree_with_relative_links_is_admitted() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        // What `worktree.useRelativePaths` writes (git 2.48+).
        std::fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
        std::fs::write(
            repo.path.join(".git/worktrees/wt/gitdir"),
            "../../../../wt/.git\n",
        )
        .unwrap();
        let r = with_repo(&repo);
        assert!(matches!(r.admit(&wt), Ok(Admission::LinkedWorktree(_))));
    }

    #[test]
    fn forged_git_file_is_refused() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let r = with_repo(&repo);
        let evil = repo.sandbox.join("evil");
        std::fs::create_dir_all(&evil).unwrap();

        // A real worktree's own `.git`, and the main gitdir itself.
        for target in [".git/worktrees/wt", ".git"] {
            let gitdir = repo.path.join(target);
            std::fs::write(evil.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
            assert_not_opened(r.admit(&evil), &evil);
            // Picking such a folder must not open the repository it names.
            assert_ne!(repo_root_of(&evil), Some(repo.path.clone()));
        }
    }

    #[test]
    fn core_worktree_is_read_as_git_writes_it() {
        for (config, want) in [
            ("[core]\n\tworktree = ../../sub\n", Some("../../sub")),
            ("[CORE]\r\n\tWorkTree=a b\r\n", Some("a b")),
            ("[core]\nworktree = \"a;b\\\\c\" ; note\n", Some("a;b\\c")),
            ("[core]\nworktree = a\nworktree = b # last\n", Some("b")),
            ("[other]\nworktree = a\n[core \"x\"]\nworktree = a\n", None),
            ("[core]\nbare = false\n", None),
        ] {
            assert_eq!(core_worktree_in(config).as_deref(), want, "{config:?}");
        }
    }

    #[test]
    fn a_separate_git_folder_needs_a_link_back() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let apart = repo.sandbox.join("apart.git");
        repo.git(&[
            "init",
            "-q",
            &format!("--separate-git-dir={}", apart.display()),
        ]);
        let r = with_repo(&repo);
        assert_not_opened(r.admit(&wt), &wt);
        repo.git(&["config", "core.worktree", repo.path.to_str().unwrap()]);
        assert!(matches!(r.admit(&wt), Ok(Admission::LinkedWorktree(_))));

        // Another folder naming the same git folder gets nothing from it.
        let evil = repo.sandbox.join("evil");
        std::fs::create_dir_all(&evil).unwrap();
        std::fs::write(evil.join(".git"), format!("gitdir: {}\n", apart.display())).unwrap();
        let r = registry();
        open(&r, &evil);
        assert_not_opened(r.admit(&wt), &wt);
    }

    /// The stored path decides first: nothing is read of an entry it rules
    /// out, whose disk may not answer. Seen here through a link put at that
    /// path, which reading it would follow to the owner.
    #[cfg(unix)]
    #[test]
    fn an_entry_ruled_out_by_its_path_is_not_read() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let apart = repo.sandbox.join("apart.git");
        let separate = format!("--separate-git-dir={}", apart.display());
        repo.git(&["init", "-q", &separate]);
        repo.git(&["config", "core.worktree", repo.path.to_str().unwrap()]);
        let r = with_repo(&repo);
        assert!(matches!(r.admit(&wt), Ok(Admission::LinkedWorktree(_))));
        let moved = repo.sandbox.join("moved");
        std::fs::rename(&repo.path, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &repo.path).unwrap();
        git_at(
            &moved,
            &["config", "core.worktree", moved.to_str().unwrap()],
        );
        assert_not_opened(r.admit(&wt), &wt);
    }

    #[test]
    fn forged_admin_folder_outside_the_repository_is_refused() {
        // Both links agree, but the worktree's admin folder is the forger's
        // own, not one under the registered repository's `.git/worktrees`.
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        let evil = repo.sandbox.join("evil");
        let admin = evil.join("admin");
        std::fs::create_dir_all(&admin).unwrap();
        std::fs::write(evil.join(".git"), "gitdir: admin\n").unwrap();
        std::fs::write(admin.join("gitdir"), "../.git\n").unwrap();
        let common = repo.path.join(".git");
        std::fs::write(admin.join("commondir"), common.to_str().unwrap()).unwrap();
        assert_not_opened(r.admit(&evil), &evil);
        assert_eq!(repo_root_of(&evil), None);
    }

    #[test]
    fn broken_worktree_links_are_refused() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let r = with_repo(&repo);
        let back = repo.path.join(".git/worktrees/wt/gitdir");
        let link = std::fs::read(wt.join(".git")).unwrap();

        std::fs::write(wt.join(".git"), "not a link").unwrap();
        assert_not_opened(r.admit(&wt), &wt);
        std::fs::write(wt.join(".git"), b"gitdir: \xff\xfe").unwrap();
        assert_not_opened(r.admit(&wt), &wt);
        std::fs::write(wt.join(".git"), &link).unwrap();
        assert!(r.admit(&wt).is_ok());

        std::fs::remove_file(&back).unwrap();
        assert_not_opened(r.admit(&wt), &wt);
    }

    #[test]
    fn submodule_and_nested_repo_in_a_linked_worktree_are_admitted() {
        let repo = TempRepo::new();
        let lib = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        git_at(
            &wt,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                lib.path.to_str().unwrap(),
                "sub",
            ],
        );
        assert!(wt.join("sub/.git").is_file());
        init_repo(&wt.join("nested"));
        std::fs::create_dir_all(wt.join("nested/src")).unwrap();
        let r = with_repo(&repo);
        for dir in ["sub", "nested", "nested/src"] {
            match r.admit(&wt.join(dir)) {
                Ok(Admission::LinkedWorktree(e)) => assert_eq!(e.path, plain_path(&repo.path)),
                other => panic!("{dir}: {other:?}"),
            }
        }
    }

    #[test]
    fn nested_repo_in_a_worktree_of_a_broad_root_is_refused() {
        let (home, r) = broad_home();
        home.commit("conf/a.txt", "a", "a");
        let wt = home.sandbox.join("wt");
        home.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let nested = wt.join("nested");
        init_repo(&nested);
        std::fs::create_dir_all(nested.join("src")).unwrap();
        for dir in [&wt, &wt.join("conf")] {
            assert!(matches!(r.admit(dir), Ok(Admission::LinkedWorktree(_))));
        }
        for dir in [&nested, &nested.join("src")] {
            assert_not_opened(r.admit(dir), dir);
        }
    }

    #[test]
    fn forged_git_file_in_an_ancestor_is_refused() {
        let repo = TempRepo::new();
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        let r = with_repo(&repo);
        let evil = repo.sandbox.join("evil");
        init_repo(&evil.join("nested"));
        std::fs::create_dir_all(evil.join("plain")).unwrap();
        std::fs::copy(wt.join(".git"), evil.join(".git")).unwrap();
        for dir in [evil.join("nested"), evil.join("plain")] {
            assert_not_opened(r.admit(&dir), &dir);
        }
    }

    #[test]
    fn linked_worktree_of_unregistered_repo_is_refused() {
        let repo = TempRepo::new();
        let other = TempRepo::new();
        let wt = other.sandbox.join("wt");
        other.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        assert_not_opened(with_repo(&repo).admit(&wt), &wt);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_dir_is_admitted() {
        let repo = TempRepo::new();
        let link = repo.sandbox.join("link");
        std::os::unix::fs::symlink(&repo.path, &link).unwrap();
        assert!(matches!(
            with_repo(&repo).admit(&link),
            Ok(Admission::Root(_))
        ));
        // And registering through the link grants the target.
        let r = registry();
        open(&r, &link);
        assert_eq!(r.list()[0].path, plain_path(&repo.path));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_leading_out_of_a_registered_repository_is_refused() {
        let repo = TempRepo::new();
        let outside = repo.sandbox.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, repo.path.join("out")).unwrap();
        assert_not_opened(with_repo(&repo).admit(&repo.path.join("out")), &outside);
    }

    #[test]
    fn missing_path_is_missing() {
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        for dir in [repo.path.join("gone"), PathBuf::from("relative")] {
            match r.admit(&dir) {
                Err(e @ AdmitError::Missing(_)) => {
                    assert!(e.to_string().starts_with("cwd does not resolve: "), "{e}")
                }
                other => panic!("{other:?}"),
            }
        }
    }

    #[test]
    fn bare_repository_is_its_own_root() {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        let wt = repo.sandbox.join("bare-wt");
        git_at(
            &bare,
            &["worktree", "add", "-q", wt.to_str().unwrap(), "main"],
        );
        for dir in [bare.clone(), bare.join("refs"), wt.clone()] {
            assert_eq!(repo_root_of(&dir), Some(bare.clone()), "{}", dir.display());
        }
        let r = registry();
        assert_not_opened(r.admit(&bare), &bare);
        open(&r, &bare);
        assert!(matches!(r.admit(&bare), Ok(Admission::Root(_))));
        assert!(matches!(r.admit(&wt), Ok(Admission::LinkedWorktree(_))));
    }

    #[test]
    fn repo_root_of_plain_folders() {
        let repo = TempRepo::new();
        repo.write("src/a.txt", "a");
        assert_eq!(
            repo_root_of(&repo.path.join("src")),
            Some(repo.path.clone())
        );
        assert_eq!(repo_root_of(&repo.path.join("gone")), None);
        assert_eq!(repo_root_of(&repo.sandbox), None);
    }

    #[test]
    fn sibling_with_same_prefix_is_refused() {
        let repo = TempRepo::new();
        let app = repo.sandbox.join("app");
        let app2 = repo.sandbox.join("app-2");
        init_repo(&app);
        init_repo(&app2);
        let r = registry();
        open(&r, &app);
        assert!(r.admit(&app).is_ok());
        assert_not_opened(r.admit(&app2), &app2);
        assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
    }

    #[test]
    fn workspace_dir_entry_admits_no_repository() {
        let repo = TempRepo::new();
        let r = registry();
        r.register(&repo.sandbox, Kind::WorkspaceDir, Via::Dialog)
            .unwrap();
        assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
        assert_not_opened(r.admit(&repo.path), &repo.path);
    }

    /// Versions with a workspace panel saved such entries: they open nothing,
    /// and are the user's to forget.
    #[test]
    fn a_stored_workspace_dir_entry_is_kept_and_ignored() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let ws = repo.sandbox.join("ws");
        init_repo(&ws);
        let entry = |via: &str| {
            serde_json::json!({
                "path": plain_path(&ws), "kind": "workspace-dir", "broad": false,
                "via": via, "addedAt": 1,
            })
        };
        for via in ["dialog", "workspace-file"] {
            let text = serde_json::json!({ "migrated": true, "repos": [entry(via)] });
            std::fs::write(&store, text.to_string()).unwrap();
            let r = registry();
            r.init_store(store.clone());
            assert_eq!(r.set_aside(), None);
            assert!(r.migrated());
            assert_not_opened(r.admit(&ws), &ws);
            assert!(parse(&r, &ws).unwrap_err().starts_with("repo-not-opened:"));
            open(&r, &repo.path);
            let saved: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&store).unwrap()).unwrap();
            assert_eq!(saved["repos"].as_array().unwrap().len(), 2);
            assert_eq!(saved["repos"][0], entry(via));
            assert_not_opened(r.admit(&ws), &ws);
        }
    }

    #[test]
    fn broad_root_does_not_admit_nested_repo() {
        let (home, r) = broad_home();
        home.write("notes/a.txt", "a");
        let nested = home.path.join("Projects/x");
        init_repo(&nested);
        std::fs::create_dir_all(nested.join("src")).unwrap();
        let bare = home.path.join("mirror.git");
        std::fs::create_dir_all(&bare).unwrap();
        git_at(&bare, &["init", "-q", "--bare"]);

        assert!(matches!(r.admit(&home.path), Ok(Admission::Root(_))));
        assert!(matches!(
            r.admit(&home.path.join("notes")),
            Ok(Admission::Inside(_))
        ));
        for dir in [nested.clone(), nested.join("src"), bare] {
            assert_not_opened(r.admit(&dir), &dir);
        }
    }

    #[test]
    fn nested_repo_under_broad_root_is_admitted_once_registered() {
        let (home, r) = broad_home();
        let nested = home.path.join("Projects/x");
        init_repo(&nested);
        std::fs::create_dir_all(nested.join("src")).unwrap();
        open(&r, &nested);
        match (r.admit(&nested), r.admit(&nested.join("src"))) {
            (Ok(Admission::Root(a)), Ok(Admission::Inside(b))) => {
                assert!(!a.broad);
                assert_eq!(a.path, plain_path(&nested));
                assert_eq!(b.path, a.path);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn is_broad_covers_home_and_what_contains_it() {
        let repo = TempRepo::new();
        let home = repo.sandbox.join("users/me");
        let project = home.join("Projects/x");
        std::fs::create_dir_all(&project).unwrap();
        let h = Some(home.as_path());
        assert!(is_broad(&home, h));
        assert!(is_broad(home.parent().unwrap(), h));
        assert!(!is_broad(&project, h));
        let fs_root = repo.sandbox.ancestors().last().unwrap();
        assert!(is_broad(fs_root, h));
        assert!(is_broad(fs_root, None));
        assert!(!is_broad(&home, None));
    }

    #[test]
    fn store_round_trip_and_file_shape() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("data/opened-repos.json");
        let r = registry();
        r.init_store(store.clone());
        assert!(!r.migrated());
        for _ in 0..2 {
            // The second time finds the entry of the first.
            assert!(matches!(
                r.register(&repo.path, Kind::Repo, Via::Dialog),
                Ok(Saved::Persisted)
            ));
        }
        r.register(&repo.sandbox, Kind::WorkspaceDir, Via::WorkspaceFile)
            .unwrap();
        r.set_migrated();

        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&store).unwrap()).unwrap();
        assert_eq!(json["migrated"], true);
        assert_eq!(json["repos"].as_array().unwrap().len(), 2);
        assert_eq!(json["repos"][0]["path"], plain_path(&repo.path));
        assert_eq!(json["repos"][0]["kind"], "repo");
        assert!(json["repos"][0]["addedAt"].is_u64());
        assert_eq!(json["repos"][1]["kind"], "workspace-dir");
        assert_eq!(json["repos"][1]["via"], "workspace-file");

        let again = registry();
        again.init_store(store.clone());
        assert!(again.migrated());
        assert!(again.admit(&repo.path).is_ok());

        assert!(again.forget(&plain_path(&repo.path)).unwrap());
        assert!(!again.forget(&plain_path(&repo.path)).unwrap());
        assert_not_opened(again.admit(&repo.path), &repo.path);
        let third = registry();
        third.init_store(store);
        assert_eq!(third.list().len(), 1);
    }

    #[test]
    fn missing_repository_stays_listed_and_can_be_forgotten() {
        let repo = TempRepo::new();
        let gone = repo.sandbox.join("gone");
        init_repo(&gone);
        let r = registry();
        open(&r, &gone);
        let path = plain_path(&gone);
        std::fs::remove_dir_all(&gone).unwrap();
        assert_eq!(r.list()[0].path, path);
        assert!(matches!(r.admit(&gone), Err(AdmitError::Missing(_))));
        assert!(r.forget(&path).unwrap());
        assert!(r.list().is_empty());
    }

    #[test]
    fn corrupt_file_is_kept_aside() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        std::fs::write(&store, b"{oops \xff").unwrap();
        let r = registry();
        r.init_store(store.clone());
        assert!(r.list().is_empty());
        assert_not_opened(r.admit(&repo.path), &repo.path);
        let aside = repo.sandbox.join("opened-repos.json.corrupt");
        assert_eq!(std::fs::read(&aside).unwrap(), b"{oops \xff");
        // The next grant starts a new file and leaves the old bytes alone.
        open(&r, &repo.path);
        assert!(store.is_file());
        assert_eq!(std::fs::read(&aside).unwrap(), b"{oops \xff");
    }

    #[test]
    fn forget_removes_a_path_whatever_it_was_opened_as() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let r = registry();
        r.init_store(store.clone());
        r.register(&repo.path, Kind::Repo, Via::Dialog).unwrap();
        r.register(&repo.path, Kind::WorkspaceDir, Via::WorkspaceFile)
            .unwrap();
        assert_eq!(r.list().len(), 2);
        assert!(r.forget(repo.path.to_str().unwrap()).unwrap());
        assert!(r.list().is_empty());
        let again = registry();
        again.init_store(store);
        assert!(again.list().is_empty());
    }

    #[test]
    fn a_second_corrupt_file_leaves_the_first_one_alone() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        for text in ["one", "two", "three"] {
            std::fs::write(&store, text).unwrap();
            let r = registry();
            r.init_store(store.clone());
            // A child that another test is just starting shares the lock's
            // descriptor until it execs: moved at the next read, then.
            let start = Instant::now();
            while store.exists() && start.elapsed() < Duration::from_secs(5) {
                assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let read = |name: &str| std::fs::read_to_string(repo.sandbox.join(name)).unwrap();
        assert_eq!(read("opened-repos.json.corrupt"), "one");
        assert_eq!(read("opened-repos.json.corrupt-2"), "two");
        assert_eq!(read("opened-repos.json.corrupt-3"), "three");
        assert!(!store.exists());
    }

    #[test]
    fn stored_entry_without_an_absolute_path_is_ignored() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        std::fs::write(
            &store,
            r#"{"migrated":true,"repos":[{"path":"","kind":"repo","broad":false,"via":"dialog","addedAt":1}]}"#,
        )
        .unwrap();
        let r = registry();
        r.init_store(store);
        assert!(r.migrated());
        assert_not_opened(r.admit(&repo.path), &repo.path);
    }

    #[test]
    fn write_failure_keeps_the_grant() {
        let repo = TempRepo::new();
        // The store's folder is a regular file: it can be neither read nor made.
        let blocker = repo.sandbox.join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        let r = registry();
        r.init_store(blocker.join("opened-repos.json"));
        match r.register(&repo.path, Kind::Repo, Via::Clone) {
            Ok(Saved::SessionOnly(why)) => assert!(!why.is_empty()),
            other => panic!("{other:?}"),
        }
        assert!(r.admit(&repo.path).is_ok());

        // Still held when the file is read again, and saved once it can be.
        std::fs::remove_file(&blocker).unwrap();
        let other = TempRepo::new();
        assert!(r.admit(&other.path).is_err());
        assert!(r.admit(&repo.path).is_ok());
        open(&r, &other.path);
        let again = registry();
        again.init_store(blocker.join("opened-repos.json"));
        assert_eq!(again.list().len(), 2);
    }

    #[test]
    fn file_changed_by_another_process_is_reread_before_refusing() {
        let repo = TempRepo::new();
        let second = repo.sandbox.join("second");
        init_repo(&second);
        let store = repo.sandbox.join("opened-repos.json");
        let (a, b) = (registry(), registry());
        a.init_store(store.clone());
        b.init_store(store);
        assert_not_opened(a.admit(&repo.path), &repo.path);
        open(&b, &repo.path);
        assert!(a.admit(&repo.path).is_ok());
        // Writing does not drop what the other process added meanwhile.
        open(&b, &second);
        a.set_migrated();
        assert_eq!(a.list().len(), 2);
    }

    #[test]
    fn a_folder_another_process_forgot_is_refused_at_once() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let (a, b) = (registry(), registry());
        a.init_store(store.clone());
        open(&a, &repo.path);
        b.init_store(store);
        assert!(b.admit(&repo.path).is_ok());
        assert!(a.forget(&plain_path(&repo.path)).unwrap());
        assert_not_opened(b.admit(&repo.path), &repo.path);
    }

    #[test]
    fn no_store_means_no_file() {
        let repo = TempRepo::new();
        let before = std::fs::read_dir(&repo.sandbox).unwrap().count();
        let r = with_repo(&repo);
        r.set_migrated();
        assert!(r.migrated());
        assert!(r.admit(&repo.path).is_ok());
        assert!(r.forget(&plain_path(&repo.path)).unwrap());
        assert_eq!(std::fs::read_dir(&repo.sandbox).unwrap().count(), before);
        assert_eq!(r.store_file(), None);
    }

    #[test]
    fn errors_have_their_fixed_strings() {
        let repo = TempRepo::new();
        let e = registry().admit(&repo.path).unwrap_err();
        assert_eq!(
            e.to_string(),
            format!("repo-not-opened: {}", plain_path(&repo.path))
        );
    }

    // ─── Several at once ──────────────────────────────────────

    fn shown(root: &Path) -> Shown {
        Shown {
            root: root.canonicalize().unwrap(),
            dir: root.to_path_buf(),
            broad: None,
        }
    }

    #[test]
    fn a_list_is_saved_once_with_the_migration() {
        let repo = TempRepo::new();
        let (a, b) = (repo.sandbox.join("a"), repo.sandbox.join("b"));
        init_repo(&a);
        init_repo(&b);
        let store = repo.sandbox.join("opened-repos.json");
        let r = registry();
        r.init_store(store.clone());
        let mut list = [&a, &repo.path, &b].map(|p| shown(p));
        // Never what the question said: this one covers the home directory.
        list[1].broad = Some(repo.path.clone());
        let (results, saved) = r.register_all(&list, Via::Migration, true);
        assert!(results[0].is_ok() && results[2].is_ok());
        assert!(results[1].as_ref().unwrap_err().contains("changed"));
        assert!(matches!(saved, Saved::Persisted));
        let again = registry();
        again.init_store(store.clone());
        assert!(again.migrated());
        assert_eq!(again.list().len(), 2);

        // One wait for the lock, not one for each folder.
        let r = registry();
        r.init_store(repo.sandbox.join("other").join("opened-repos.json"));
        let held = lock_store(&repo.sandbox.join("other/opened-repos.json"), LOCK_WAIT).unwrap();
        let start = Instant::now();
        let list = [&a, &repo.path, &b].map(|p| shown(p));
        let (results, saved) = r.register_all(&list, Via::Migration, true);
        assert!(start.elapsed() < LOCK_WAIT * 2);
        drop(held);
        assert!(results.iter().all(Result::is_ok));
        assert!(matches!(saved, Saved::SessionOnly(_)));
        assert!(r.migrated() && r.list().len() == 3);
        assert!(r.session_only(&r.list()[0]).is_some());
        r.save_again();
        assert!(r.list().iter().all(|e| r.session_only(e).is_none()));
    }

    // ─── RepoDir ──────────────────────────────────────────────

    fn parse(r: &Registry, dir: &Path) -> Result<RepoDir, String> {
        RepoDir::parse_in(r, dir.to_str().unwrap())
    }

    fn untracked(rel: &str) -> String {
        format!("not tracked by git in this home-level repository: {rel}")
    }

    #[test]
    fn parse_refuses_with_the_fixed_string() {
        let repo = TempRepo::new();
        let spelled = repo.path.join("..").join("repo");
        assert_eq!(
            parse(&registry(), &spelled).unwrap_err(),
            format!("repo-not-opened: {}", plain_path(&repo.path))
        );
    }

    #[test]
    fn parse_missing_keeps_todays_message() {
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        let gone = repo.path.join("gone");
        let e = parse(&r, &gone).unwrap_err();
        assert!(e.starts_with("cwd does not resolve:"), "{e}");
        for given in [gone.to_str().unwrap(), "", " ", "relative"] {
            assert_eq!(
                RepoDir::parse_in(&r, given).unwrap_err(),
                crate::git::safe_repo_path(given, ".").unwrap_err()
            );
        }
    }

    #[test]
    fn parse_refuses_a_file() {
        let repo = TempRepo::new();
        let e = parse(&with_repo(&repo), &repo.path.join("README.md")).unwrap_err();
        assert_eq!(e, "not a directory");
    }

    #[test]
    fn repo_dir_holds_both_spellings() {
        let repo = TempRepo::new();
        let spelled = repo.path.join("..").join("repo");
        let dir = parse(&with_repo(&repo), &spelled).unwrap();
        assert_eq!(dir.as_str(), plain_path(&repo.path));
        assert_eq!(dir.given(), spelled.to_str().unwrap());
    }

    #[test]
    fn file_stays_inside_the_folder() {
        let repo = TempRepo::new();
        repo.write("new.txt", "untracked");
        let dir = parse(&with_repo(&repo), &repo.path).unwrap();
        // Not a broad root: an untracked file is as good as any.
        assert_eq!(dir.file("new.txt").unwrap(), repo.path.join("new.txt"));
        assert!(dir.file("../outside").unwrap_err().contains("escapes cwd"));
    }

    #[test]
    fn broad_root_reaches_tracked_files_only() {
        let (home, r) = broad_home();
        home.commit("conf/app.toml", "a", "a");
        home.write("conf/secret", "s");
        home.write(".ssh/config", "s");
        let dir = parse(&r, &home.path).unwrap();
        assert_eq!(
            dir.file("conf/app.toml").unwrap(),
            home.path.join("conf/app.toml")
        );
        for rel in [
            "conf/secret",
            ".ssh/config",
            "missing",
            // A folder is not a tracked file, even with tracked files below.
            "conf",
            ".",
        ] {
            assert_eq!(dir.file(rel).unwrap_err(), untracked(rel));
        }
        // Tracked, then deleted: it can still be written back.
        std::fs::remove_file(home.path.join("conf/app.toml")).unwrap();
        assert!(dir.file("conf/app.toml").is_ok());
        // Its folder is gone too: a file in place of it was never tracked.
        std::fs::remove_dir_all(home.path.join("conf")).unwrap();
        assert_eq!(dir.file("conf").unwrap_err(), untracked("conf"));
    }

    #[test]
    fn broad_root_rule_holds_from_a_subfolder() {
        let (home, r) = broad_home();
        home.commit("conf/README.md", "a", "a");
        home.write("notes/README.md", "untracked, but tracked at the root");
        assert!(parse(&r, &home.path.join("conf"))
            .unwrap()
            .file("README.md")
            .is_ok());
        assert_eq!(
            parse(&r, &home.path.join("notes"))
                .unwrap()
                .file("README.md")
                .unwrap_err(),
            untracked("README.md")
        );
    }

    #[test]
    fn broad_root_rule_holds_in_its_linked_worktrees() {
        let (home, r) = broad_home();
        let wt = home.sandbox.join("wt");
        home.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        std::fs::write(wt.join("secret"), "s").unwrap();
        let dir = parse(&r, &wt).unwrap();
        assert_eq!(dir.file("README.md").unwrap(), wt.join("README.md"));
        assert_eq!(dir.file("secret").unwrap_err(), untracked("secret"));
    }

    #[cfg(unix)]
    #[test]
    fn broad_root_refuses_a_tracked_symlink_to_an_untracked_file() {
        use std::os::unix::fs::symlink;
        let (home, r) = broad_home();
        home.write(".ssh/config", "s");
        symlink(".ssh/config", home.path.join("link")).unwrap();
        symlink(".ssh/new-key", home.path.join("dangling")).unwrap();
        symlink("README.md", home.path.join("readme")).unwrap();
        home.git(&["add", "link", "dangling", "readme"]);
        let dir = parse(&r, &home.path).unwrap();
        for rel in ["link", "dangling"] {
            assert_eq!(dir.file(rel).unwrap_err(), untracked(rel));
        }
        assert_eq!(dir.file("readme").unwrap(), home.path.join("README.md"));
    }

    #[test]
    fn broad_root_accepts_a_conflicted_file() {
        let (home, r) = broad_home();
        home.git(&["checkout", "-q", "-b", "other"]);
        home.commit("README.md", "theirs\n", "theirs");
        home.git(&["checkout", "-q", "main"]);
        home.commit("README.md", "ours\n", "ours");
        let merge = crate::git::git_cmd()
            .args(["merge", "other"])
            .current_dir(&home.path)
            .output()
            .unwrap();
        assert!(!merge.status.success());
        assert!(!home.git(&["ls-files", "-u"]).is_empty());
        assert!(parse(&r, &home.path).unwrap().file("README.md").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn broad_root_takes_names_literally() {
        let (home, r) = broad_home();
        home.write(":(top)x", "tracked");
        home.git(&["--literal-pathspecs", "add", ":(top)x"]);
        // As pathspecs, both would match the tracked README.md.
        home.write(":(top)README.md", "s");
        home.write("*.md", "s");
        let dir = parse(&r, &home.path).unwrap();
        assert_eq!(dir.file(":(top)x").unwrap(), home.path.join(":(top)x"));
        for rel in [":(top)README.md", "*.md"] {
            assert_eq!(dir.file(rel).unwrap_err(), untracked(rel));
        }
    }

    #[test]
    fn a_new_folder_is_neither_in_a_git_folder_nor_over_gits_settings() {
        let repo = TempRepo::new();
        let home = repo.sandbox.canonicalize().unwrap();
        let r = Registry::new(Some(home.clone()));
        let new = |rel: &str, worktree| r.new_folder(home.join(rel).to_str().unwrap(), worktree);
        for rel in ["wt", "a/b/c", ".config/other", "git"] {
            assert_eq!(new(rel, true).unwrap(), home.join(rel), "{rel}");
        }
        for rel in [".config", ".config/git", ".config/git/x/y", ".CONFIG/Git"] {
            let err = new(rel, true).unwrap_err();
            assert!(
                err.starts_with("git reads its own settings"),
                "{rel}: {err}"
            );
        }
        std::fs::create_dir_all(home.join("bare/objects")).unwrap();
        std::fs::create_dir_all(home.join("bare/refs")).unwrap();
        std::fs::write(home.join("bare/HEAD"), "ref: refs/heads/main\n").unwrap();
        assert!(new("bare/main", true).is_ok());
        for (rel, worktree) in [("bare/main", false), ("bare/hooks/x", true), ("bare", true)] {
            assert!(
                new(rel, worktree).unwrap_err().contains("git folder"),
                "{rel}"
            );
        }
        assert!(new(".git/x", true).unwrap_err().contains("reserved by Git"));
        assert!(new("../x", true).unwrap_err().contains("absolute"));
        assert!(r.new_folder("x", true).unwrap_err().contains("absolute"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(home.join("bare/hooks"), home.join("way")).unwrap();
            assert!(new("way/x", true).unwrap_err().contains("does not resolve"));
            std::fs::create_dir(home.join("bare/hooks")).unwrap();
            assert!(new("way/x", true).unwrap_err().contains("git folder"));
            // The settings folder under another name.
            std::fs::create_dir(home.join("dotfiles")).unwrap();
            std::os::unix::fs::symlink(home.join("dotfiles"), home.join(".config")).unwrap();
            assert!(new("dotfiles/git", true).unwrap_err().contains("settings"));
        }
    }

    /// What the page gets of `cmd`, through a real `invoke` and so through the
    /// process-wide registry: a test registers only its own temporary folder,
    /// which no other test uses.
    fn invoked<T: serde::de::DeserializeOwned>(
        app: &tauri::App<tauri::test::MockRuntime>,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<T, serde_json::Value> {
        use tauri::Manager;
        let webview = app.get_webview_window("main").unwrap_or_else(|| {
            tauri::WebviewWindowBuilder::new(app, "main", Default::default())
                .build()
                .unwrap()
        });
        let url = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: body.into(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(|b| b.deserialize::<T>().unwrap())
    }

    #[test]
    fn workspace_read_takes_an_opened_repository_only() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![
                crate::commands::workspace::workspace_read
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let repo = TempRepo::new();
        let path = plain_path(&repo.path);
        let config = serde_json::json!({ "name": "w", "repos": [], "scope": "packages/a" });
        std::fs::write(
            repo.path.join(".gitwand-workspace.json"),
            config.to_string(),
        )
        .unwrap();
        let read = || {
            let body = serde_json::json!({ "path": path });
            invoked::<serde_json::Value>(&app, "workspace_read", body)
        };
        let refused = Err(format!("repo-not-opened: {path}").into());
        assert_eq!(read(), refused);
        // The folder of a workspace file is not an opened repository.
        REGISTRY
            .register(&repo.path, Kind::WorkspaceDir, Via::Dialog)
            .unwrap();
        assert_eq!(read(), refused);
        REGISTRY
            .register(&repo.path, Kind::Repo, Via::Dialog)
            .unwrap();
        assert_eq!(read(), Ok(config));
        assert!(REGISTRY.forget(&path).unwrap());
    }

    static BODY_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    #[tauri::command]
    fn repo_dir_probe(cwd: RepoDir) -> String {
        BODY_RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        cwd.as_str().to_string()
    }

    #[test]
    fn command_body_does_not_run_when_refused() {
        use std::sync::atomic::Ordering;
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![repo_dir_probe])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let invoke = |cwd: serde_json::Value| {
            invoked::<String>(&app, "repo_dir_probe", serde_json::json!({ "cwd": cwd }))
        };

        let repo = TempRepo::new();
        let path = plain_path(&repo.path);
        // The frontend gets the string itself, not wrapped in Tauri's
        // "invalid args" message.
        assert_eq!(
            invoke(path.clone().into()),
            Err(format!("repo-not-opened: {path}").into())
        );
        assert!(invoke(serde_json::Value::Null).is_err());
        assert_eq!(BODY_RUNS.load(Ordering::SeqCst), 0);

        REGISTRY
            .register(&repo.path, Kind::Repo, Via::Dialog)
            .unwrap();
        assert_eq!(invoke(path.clone().into()), Ok(path.clone()));
        assert_eq!(BODY_RUNS.load(Ordering::SeqCst), 1);
        assert!(REGISTRY.forget(&path).unwrap());
    }

    // ─── Home-level checkouts and git folders ─────────────────

    /// `dot` (not broad) with a linked worktree on the home directory.
    fn worktree_on_home() -> (TempRepo, PathBuf, Registry) {
        let dot = TempRepo::new();
        let home = dot.sandbox.join("home");
        dot.git(&["worktree", "add", "-q", home.to_str().unwrap()]);
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join(".ssh/config"), "s").unwrap();
        std::fs::create_dir_all(home.join("notes")).unwrap();
        init_repo(&home.join("Projects/x"));
        let r = Registry::new(Some(home.clone()));
        open(&r, &dot.path);
        assert!(!r.list()[0].broad);
        (dot, home, r)
    }

    #[test]
    fn linked_worktree_on_home_is_broad() {
        let (_dot, home, r) = worktree_on_home();
        for dir in [&home, &home.join("notes")] {
            match r.admit(dir) {
                Ok(a @ Admission::LinkedWorktree(_)) => assert!(a.entry().broad),
                other => panic!("{other:?}"),
            }
        }
        let nested = home.join("Projects/x");
        assert_not_opened(r.admit(&nested), &nested);
        let dir = parse(&r, &home).unwrap();
        assert_eq!(
            dir.file(".ssh/config").unwrap_err(),
            untracked(".ssh/config")
        );
        assert_eq!(dir.file("README.md").unwrap(), home.join("README.md"));
    }

    #[test]
    fn linked_worktree_above_home_is_broad() {
        let (dot, home, _) = worktree_on_home();
        let inner = home.join("users/me");
        std::fs::create_dir_all(&inner).unwrap();
        let r = Registry::new(Some(inner));
        open(&r, &dot.path);
        assert!(r.admit(&home).unwrap().entry().broad);
    }

    fn assert_in_git_folder(dir: &RepoDir, rels: &[&str]) {
        for rel in rels {
            assert_eq!(
                dir.file(rel).unwrap_err(),
                format!("inside the git folder: {rel}")
            );
        }
    }

    #[test]
    fn file_refuses_the_git_folder_of_a_normal_root() {
        let repo = TempRepo::new();
        repo.write(".gitignore", "x");
        repo.write("sub/a.txt", "a");
        let dir = parse(&with_repo(&repo), &repo.path).unwrap();
        assert_in_git_folder(
            &dir,
            &[
                ".git",
                ".git/config",
                ".git/worktrees/evil/gitdir",
                ".GIT/config",
                "sub/.git",
                "sub/.Git/config",
                "sub/../.git/HEAD",
            ],
        );
        for rel in [".gitignore", ".github/x", "x.git", "sub/a.txt", "HEAD"] {
            assert!(dir.file(rel).is_ok(), "{rel}");
        }
        // The folder a command works in may be the git folder itself.
        let dir = parse(&with_repo(&repo), &repo.path.join(".git")).unwrap();
        assert_in_git_folder(&dir, &["config", "worktrees/evil/gitdir"]);
    }

    #[test]
    fn forged_back_pointer_cannot_be_written_through_file() {
        let repo = TempRepo::new();
        let victim = repo.sandbox.join("victim");
        std::fs::create_dir_all(&victim).unwrap();
        let r = with_repo(&repo);
        let dir = parse(&r, &repo.path).unwrap();
        for (name, text) in [
            // Without an index, git's background upkeep prunes the folder.
            ("index", String::new()),
            ("HEAD", "ref: refs/heads/main\n".to_string()),
            ("commondir", "../..\n".to_string()),
            ("gitdir", format!("{}\n", victim.join(".git").display())),
        ] {
            if let Ok(path) = dir.file(&format!(".git/worktrees/evil/{name}")) {
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, text).unwrap();
            }
        }
        repo.git(&["worktree", "repair"]);
        assert_not_opened(r.admit(&victim), &victim);
    }

    #[test]
    fn file_refuses_a_bare_root_but_not_a_checkout_in_it() {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        let wt = bare.join("main");
        git_at(
            &bare,
            &["worktree", "add", "-q", wt.to_str().unwrap(), "main"],
        );
        let admin_wt = bare.join("worktrees/evil");
        git_at(
            &bare,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "evil",
                admin_wt.to_str().unwrap(),
            ],
        );
        let r = registry();
        open(&r, &bare);
        let dir = parse(&r, &bare).unwrap();
        assert_in_git_folder(
            &dir,
            &[
                "config",
                "hooks/pre-commit",
                "worktrees/x/gitdir",
                ".GIT/config",
                ".",
                // A checkout put where git keeps its own files.
                "worktrees/evil/gitdir",
            ],
        );
        let dir = parse(&r, &wt).unwrap();
        assert_eq!(dir.file("README.md").unwrap(), wt.join("README.md"));
        assert!(dir.file(".gitignore").is_ok());
        assert_in_git_folder(&dir, &[".git"]);
    }

    #[test]
    fn file_refuses_a_separate_git_dir() {
        let repo = TempRepo::new();
        let root = repo.sandbox.join("separate");
        std::fs::create_dir_all(root.join("meta")).unwrap();
        git_at(
            &root,
            &["init", "-q", "--separate-git-dir", "meta/store", "."],
        );
        assert!(root.join("meta/store/config").is_file());
        let r = registry();
        open(&r, &root);
        let dir = parse(&r, &root).unwrap();
        assert_in_git_folder(
            &dir,
            &[
                "meta/store/config",
                "meta/store/worktrees/x/gitdir",
                ".git",
                ".GIT/config",
            ],
        );
        for rel in [".gitignore", ".github/x", "meta/other"] {
            assert!(dir.file(rel).is_ok(), "{rel}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn is_broad_sees_an_alias_of_home() {
        let repo = TempRepo::new();
        let home = repo.sandbox.join("home");
        std::fs::create_dir_all(home.join("x")).unwrap();
        let data = Path::new("/System/Volumes/Data");
        let alias = data.join(home.strip_prefix("/").unwrap());
        assert!(alias.is_dir());
        let h = Some(home.as_path());
        for root in [&alias, alias.parent().unwrap(), data, Path::new("/System")] {
            assert!(is_broad(root, h), "{}", root.display());
        }
        assert!(!is_broad(&alias.join("x"), h));
    }

    #[cfg(unix)]
    #[test]
    fn is_broad_compares_paths_that_are_not_utf8() {
        use std::os::unix::ffi::OsStrExt;
        let home = Path::new(std::ffi::OsStr::from_bytes(b"/nowhere/\xff/me"));
        for root in [home, home.parent().unwrap(), Path::new("/nowhere")] {
            assert!(is_broad(root, Some(home)), "{}", root.display());
        }
        let other = Path::new(std::ffi::OsStr::from_bytes(b"/nowhere/\xfe"));
        assert!(!is_broad(other, Some(home)));
    }

    #[test]
    fn two_registries_on_one_file_lose_nothing() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let dirs = |name: &str| -> Vec<PathBuf> {
            (0..25)
                .map(|i| {
                    let d = repo.sandbox.join(format!("{name}{i}"));
                    std::fs::create_dir_all(&d).unwrap();
                    d
                })
                .collect()
        };
        let (old, new) = (dirs("old"), dirs("new"));
        let (a, b) = (registry(), registry());
        a.init_store(store.clone());
        for d in &old {
            open(&a, d);
        }
        b.init_store(store.clone());
        std::thread::scope(|t| {
            t.spawn(|| {
                for d in &new {
                    let saved = a.register(d, Kind::Repo, Via::Dialog);
                    assert!(matches!(saved, Ok(Saved::Persisted)), "{saved:?}");
                }
            });
            t.spawn(|| {
                for d in &old {
                    assert!(b.forget(&plain_path(d)).unwrap());
                }
            });
        });
        let c = registry();
        c.init_store(store);
        let got: Vec<String> = c.list().into_iter().map(|e| e.path).collect();
        let want: Vec<String> = new.iter().map(|d| plain_path(d)).collect();
        assert_eq!(got, want);
        // Both see the same thing, without a restart.
        assert_eq!(a.list().len(), want.len());
        assert_eq!(b.list().len(), want.len());
    }

    #[cfg(unix)]
    #[test]
    fn forget_that_cannot_be_saved_holds_and_is_saved_later() {
        use std::os::unix::fs::PermissionsExt;
        let repo = TempRepo::new();
        let data = repo.sandbox.join("data");
        let store = data.join("opened-repos.json");
        let r = registry();
        r.init_store(store.clone());
        open(&r, &repo.path);
        let mode = |m| std::fs::set_permissions(&data, PermissionsExt::from_mode(m)).unwrap();
        mode(0o500);
        let saved = r.forget(&plain_path(&repo.path));
        mode(0o700);
        if saved.is_ok() {
            return; // Root ignores the mode.
        }
        // Asked again, it is not "never opened": the file still has it.
        mode(0o500);
        assert!(r.forget(&plain_path(&repo.path)).is_err());
        mode(0o700);
        // Read again: the entry is still in the file, and still forgotten.
        let text = std::fs::read_to_string(&store).unwrap();
        std::fs::write(&store, text + "\n").unwrap();
        assert!(r.list().is_empty());
        assert_not_opened(r.admit(&repo.path), &repo.path);
        r.set_migrated();
        let again = registry();
        again.init_store(store);
        assert!(again.list().is_empty());
    }

    #[test]
    fn entry_of_a_later_version_is_skipped_and_kept() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let later = serde_json::json!([
            { "path": "/later/kind", "kind": "volume", "broad": false, "via": "dialog", "addedAt": 1, "extra": [1] },
            { "path": "/later/via", "kind": "repo", "broad": false, "via": "deep-link", "addedAt": 2 },
        ]);
        let mut repos = later.as_array().unwrap().clone();
        repos.insert(
            1,
            serde_json::json!({ "path": plain_path(&repo.path), "kind": "repo", "broad": false, "via": "dialog", "addedAt": 3 }),
        );
        let file = serde_json::json!({ "migrated": true, "repos": repos });
        std::fs::write(&store, file.to_string()).unwrap();
        let r = registry();
        r.init_store(store.clone());
        assert_eq!(r.list().len(), 1);
        assert!(r.migrated() && r.admit(&repo.path).is_ok());

        open(&r, &repo.sandbox);
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&store).unwrap()).unwrap();
        for e in later.as_array().unwrap() {
            assert!(saved["repos"].as_array().unwrap().contains(e), "{saved}");
        }
        // Forgetting a path removes whatever is recorded for it.
        assert!(r.forget("/later/via").unwrap());
        assert!(!std::fs::read_to_string(&store)
            .unwrap()
            .contains("/later/via"));
    }

    #[cfg(unix)]
    #[test]
    fn file_refuses_a_folder_replaced_since_it_was_admitted() {
        let repo = TempRepo::new();
        let app = repo.sandbox.join("app");
        let other = repo.sandbox.join("other");
        init_repo(&app);
        init_repo(&other);
        let r = registry();
        open(&r, &app);
        let dir = parse(&r, &app).unwrap();
        assert!(dir.file("a").is_ok());
        std::fs::rename(&app, repo.sandbox.join("moved")).unwrap();
        std::os::unix::fs::symlink(&other, &app).unwrap();
        let e = dir.file("a").unwrap_err();
        assert!(e.starts_with("cwd changed since it was checked"), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn git_link_is_read_only_from_a_regular_file() {
        let repo = TempRepo::new();
        let dir = repo.sandbox.join("fifo");
        std::fs::create_dir_all(&dir).unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(dir.join(".git"))
            .status()
            .unwrap();
        assert!(made.success());
        // Reading a FIFO nobody writes to never returns.
        let (tx, rx) = std::sync::mpsc::channel();
        let target = dir.clone();
        std::thread::spawn(move || tx.send(registry().admit(&target)));
        let got = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("admit is stuck on the FIFO");
        assert_not_opened(got, &dir);
    }

    // ─── A repository's own files are not a git folder ────────

    /// What makes a folder look like a bare repository.
    fn write_git_dir_files(dir: &Path) {
        for sub in ["objects", "refs"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
            std::fs::write(dir.join(sub).join("keep"), "").unwrap();
        }
        std::fs::write(dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn tracked_files_cannot_stand_for_a_git_folder() {
        let repo = TempRepo::new();
        let victim = repo.sandbox.join("victim");
        std::fs::create_dir_all(&victim).unwrap();
        write_git_dir_files(&repo.path);
        for (name, text) in [
            ("index", String::new()),
            ("HEAD", "ref: refs/heads/main\n".to_string()),
            ("commondir", "../..\n".to_string()),
            ("gitdir", format!("{}\n", victim.join(".git").display())),
        ] {
            repo.write(&format!("worktrees/evil/{name}"), &text);
        }
        let fake = repo.path.join("fake");
        write_git_dir_files(&fake);
        std::os::unix::fs::symlink("../worktrees", fake.join("worktrees")).unwrap();
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "layout"]);
        let r = with_repo(&repo);

        git_at(&fake, &["worktree", "repair"]);
        assert!(victim.join(".git").is_file(), "the attack is not set up");
        assert_not_opened(r.admit(&victim), &victim);
        assert_eq!(repo_root_of(&victim), None);

        // An ordinary repository, whatever its files are called.
        assert_eq!(repo_root_of(&repo.path), Some(repo.path.clone()));
        init_repo(&repo.path.join("refs/nested"));
        let dir = parse(&r, &repo.path).unwrap();
        for rel in ["HEAD", "refs/keep", "refs/nested/a"] {
            assert!(dir.file(rel).is_ok(), "{rel}");
        }
    }

    /// `tests/parity/embedded-repository.test.mjs` runs what this prevents.
    #[test]
    fn a_tracked_folder_git_may_take_is_not_the_repository() {
        let repo = TempRepo::new();
        let victim = repo.sandbox.join("victim");
        init_repo(&victim);
        write_git_dir_files(&repo.path.join("x"));
        repo.write("z/HEAD", "ref: refs/heads/main\n");
        repo.write(
            "z/commondir",
            &format!("{}\n", victim.join(".git").display()),
        );
        repo.write("notes/HEAD", "of the department\n");
        repo.write("z/below/a.txt", "a");
        let wt = repo.sandbox.join("wt");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "layout"]);
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        for home in [None, Some(repo.path.clone())] {
            let r = Registry::new(home);
            open(&r, &repo.path);
            for top in [&repo.path, &wt] {
                assert!(r.admit(&top.join("notes")).is_ok());
                for name in ["x", "x/refs", "z", "z/below"] {
                    let dir = top.join(name);
                    assert_not_opened(r.admit(&dir), &dir);
                }
            }
            // Picked, it is a repository of its own.
            for name in ["x", "z"] {
                let dir = repo.path.join(name);
                assert_eq!(root_to_open(&dir), Some(dir.clone()));
                open(&r, &dir);
                assert!(matches!(r.admit(&dir), Ok(Admission::Root(_))));
            }
            assert!(r.admit(&repo.path.join("x/refs")).is_ok());
        }
    }

    #[test]
    fn a_dot_git_below_the_root_leads_nowhere_else() {
        let repo = TempRepo::new();
        let r = with_repo(&repo);
        let victim = repo.sandbox.join("victim");
        init_repo(&victim);
        let file = repo.path.join("file");
        std::fs::create_dir_all(&file).unwrap();
        let link = format!("gitdir: {}\n", victim.join(".git").display());
        std::fs::write(file.join(".git"), link).unwrap();
        assert_not_opened(r.admit(&file), &file);

        let nested = repo.path.join("nested");
        init_repo(&nested);
        assert!(matches!(r.admit(&nested), Ok(Admission::Inside(_))));
        for config in ["[core]\n\tworktree = ", "[core] worktree = "] {
            let config = format!("{config}{}\n", victim.display());
            std::fs::write(nested.join(".git/config"), config).unwrap();
            assert_not_opened(r.admit(&nested), &nested);
        }
        std::fs::remove_file(nested.join(".git/config")).unwrap();
        assert!(r.admit(&nested).is_ok());
        std::fs::write(nested.join(".git/commondir"), "../../.git\n").unwrap();
        assert_not_opened(r.admit(&nested), &nested);
    }

    #[cfg(unix)]
    #[test]
    fn dangling_dot_git_is_no_bare_root() {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        let wt = repo.sandbox.join("bare-wt");
        git_at(
            &bare,
            &["worktree", "add", "-q", wt.to_str().unwrap(), "main"],
        );
        let r = registry();
        open(&r, &bare);
        assert!(matches!(r.admit(&wt), Ok(Admission::LinkedWorktree(_))));
        let dir = parse(&r, &bare).unwrap();
        std::os::unix::fs::symlink("nowhere", bare.join(".git")).unwrap();
        assert_not_opened(r.admit(&wt), &wt);
        assert_eq!(repo_root_of(&bare), None);
        // Its files stay git's own, a stray `.git` or not.
        assert_in_git_folder(&dir, &["hooks/pre-commit"]);
        std::fs::remove_file(bare.join(".git")).unwrap();
        std::fs::create_dir(bare.join(".git")).unwrap();
        assert_in_git_folder(&dir, &["hooks/pre-commit"]);
    }

    /// Another process holding the store's lock.
    fn hold_lock(store: &Path) -> std::fs::File {
        let file = std::fs::File::create(store.with_extension("json.lock")).unwrap();
        file.lock().unwrap();
        file
    }

    #[test]
    fn admissions_do_not_wait_for_the_file_lock() {
        let repo = TempRepo::new();
        let new = repo.sandbox.join("new");
        std::fs::create_dir_all(&new).unwrap();
        let store = repo.sandbox.join("opened-repos.json");
        let r = registry();
        r.init_store(store.clone());
        open(&r, &repo.path);
        let held = hold_lock(&store);
        std::thread::scope(|t| {
            let saving = t.spawn(|| r.register(&new, Kind::Repo, Via::Dialog));
            std::thread::sleep(Duration::from_millis(300));
            let start = Instant::now();
            assert!(r.admit(&repo.path).is_ok());
            assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
            assert!(start.elapsed() < Duration::from_millis(1000));
            let saved = saving.join().unwrap();
            assert!(matches!(saved, Ok(Saved::SessionOnly(_))), "{saved:?}");
        });
        assert!(r.admit(&new).is_ok());

        // Corrupt as well: nobody waits, and it is moved aside once free.
        std::fs::write(&store, "{oops").unwrap();
        let start = Instant::now();
        for _ in 0..3 {
            assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
        }
        assert!(start.elapsed() < Duration::from_millis(1000));
        assert_eq!(std::fs::read_to_string(&store).unwrap(), "{oops");
        let start = Instant::now();
        assert!(r.forget(&plain_path(&new)).is_err());
        assert!(start.elapsed() < Duration::from_millis(3500));
        drop(held);
        // Each refusal tries once. A child that another test is just starting
        // shares the lock's descriptor until it execs: hence the loop.
        let aside = repo.sandbox.join("opened-repos.json.corrupt");
        let start = Instant::now();
        while !aside.is_file() && start.elapsed() < Duration::from_secs(5) {
            assert_not_opened(r.admit(&repo.sandbox), &repo.sandbox);
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(aside.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn only_an_unsupported_lock_is_done_without() {
        let unsupported = |code| lock_unsupported(&std::io::Error::from_raw_os_error(code));
        for code in [libc::ENOTSUP, libc::EOPNOTSUPP, libc::ENOSYS] {
            assert!(unsupported(code), "{code}");
        }
        for code in [libc::EIO, libc::EACCES, libc::EWOULDBLOCK, libc::ENOLCK] {
            assert!(!unsupported(code), "{code}");
        }
    }

    #[test]
    fn init_removes_only_its_old_temp_files() {
        let repo = TempRepo::new();
        let data = repo.sandbox.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let file = |name: &str, age_secs: u64| {
            let f = std::fs::File::create(data.join(name)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(age_secs))
                .unwrap();
        };
        let kept = [
            "hook-trust.json.12-0.tmp",
            "opened-repos.json.12-0.tmp.bak",
            "opened-repos.json.a-0.tmp",
            "opened-repos.json.corrupt",
            "opened-repos.json.tmp",
        ];
        for name in kept {
            file(name, 7200);
        }
        file("opened-repos.json.12-0.tmp", 7200);
        file("opened-repos.json.345-67.tmp", 7200);
        file("opened-repos.json.12-1.tmp", 60);
        registry().init_store(data.join("opened-repos.json"));
        let mut left: Vec<String> = std::fs::read_dir(&data)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        let mut want = kept.map(String::from).to_vec();
        want.push("opened-repos.json.12-1.tmp".to_string());
        want.sort();
        assert_eq!(left, want);
    }

    #[test]
    fn registering_replaces_the_unknown_entry_of_the_path() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        let later = |path: &str| serde_json::json!({ "path": path, "kind": "volume", "via": "x" });
        let file = serde_json::json!({
            "migrated": false,
            "repos": [later(&plain_path(&repo.path)), later("/later")],
        });
        std::fs::write(&store, file.to_string()).unwrap();
        let r = registry();
        r.init_store(store.clone());
        // Not saved the first time: still replaced once it can be.
        let held = hold_lock(&store);
        let saved = r.register(&repo.path, Kind::Repo, Via::Dialog).unwrap();
        assert!(matches!(saved, Saved::SessionOnly(_)));
        drop(held);
        r.set_migrated();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&store).unwrap()).unwrap();
        let repos = saved["repos"].as_array().unwrap();
        assert_eq!(repos.len(), 2, "{saved}");
        assert_eq!(repos[0]["kind"], "repo");
        assert_eq!(repos[1], later("/later"));
    }
}
