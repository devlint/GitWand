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

// Nothing calls this module yet. Task 5 of the plan
// (2026-12-22-v4-ipc-repo-registry: `RepoDir` on the commands) removes this.
#![allow(dead_code)]

use crate::worktree::hooks::display_path;
use crate::worktree::record::record_key;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::Runtime;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    /// A repository's main worktree root (a bare repository: its folder).
    Repo,
    /// A folder holding a `.gitwand-workspace.json`. Opens no repository.
    WorkspaceDir,
}

/// How the user gave access.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Via {
    Dialog,
    Clone,
    Migration,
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
}

/// Why a folder is usable, with the registry entry that makes it so.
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

/// Whether the backend may work in `dir`. Starts no process.
pub fn admit(dir: &Path) -> Result<Admission, AdmitError> {
    REGISTRY.admit(dir)
}

/// Gives access to `path`. The caller has the user's native answer, and
/// passes a repository's main root (`repo_root_of`) for `Kind::Repo`.
pub fn register(path: &Path, kind: Kind, via: Via) -> Result<Saved, String> {
    REGISTRY.register(path, kind, via)
}

/// Removes the entries for `path`, `false` when there is none. An error when
/// the file could not be rewritten: the removal then lasts for the session.
pub fn forget(path: &str) -> Result<bool, String> {
    REGISTRY.forget(path)
}

pub fn list() -> Vec<OpenedRepo> {
    REGISTRY.list()
}

/// Whether the repositories known before the registry were already asked about.
pub fn migrated() -> bool {
    REGISTRY.migrated()
}

pub fn set_migrated() {
    REGISTRY.set_migrated();
}

// ─── Paths ────────────────────────────────────────────────────

/// The canonical path as git, `cmd.exe` and the frontend can use it (no
/// `\\?\` prefix). A path that does not resolve is returned as given.
pub fn plain_path(p: &Path) -> String {
    display_path(&p.canonicalize().unwrap_or_else(|_| p.to_path_buf()))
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
    match (key(&root), home.and_then(|h| key(&canonical(h)))) {
        (Some(root), Some(home)) => home.starts_with(root),
        _ => false,
    }
}

// ─── Finding a folder's repository by file reads ──────────────

/// The repository a folder belongs to.
struct Located {
    /// Main worktree root; the repository's own folder when it is bare.
    root: PathBuf,
    /// Root of the checkout the folder is in (`root`, or a linked worktree).
    top: PathBuf,
    linked: bool,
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

fn locate(canonical: &Path) -> Option<Located> {
    for dir in canonical.ancestors() {
        match dir.join(".git").symlink_metadata() {
            Ok(_) => return from_dot_git(dir),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(_) => return None,
        }
        // A `.git` folder looks like a bare repository but belongs to the
        // folder above it.
        if dir.file_name() != Some(".git".as_ref()) && is_git_dir(dir) {
            return Some(Located {
                root: dir.to_path_buf(),
                top: dir.to_path_buf(),
                linked: false,
            });
        }
    }
    None
}

fn is_git_dir(dir: &Path) -> bool {
    dir.join("HEAD").symlink_metadata().is_ok()
        && dir.join("objects").is_dir()
        && dir.join("refs").is_dir()
}

/// The repository of the checkout at `top`, `None` when `top` has no `.git` or
/// a broken one.
fn from_dot_git(top: &Path) -> Option<Located> {
    let itself = Located {
        root: top.to_path_buf(),
        top: top.to_path_buf(),
        linked: false,
    };
    let dot_git = top.join(".git");
    if dot_git.metadata().ok()?.is_dir() {
        return Some(itself);
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let gitdir = resolve_link(top, text.strip_prefix("gitdir: ")?)?;

    let common = match std::fs::read_to_string(gitdir.join("commondir")) {
        Ok(text) => resolve_link(&gitdir, &text)?,
        // A submodule, or a git folder kept elsewhere: its own repository.
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return is_git_dir(&gitdir).then_some(itself);
        }
        Err(_) => return None,
    };

    // A linked worktree. `top` wrote the link so far, so it proves nothing:
    // the repository must hold the admin folder, and that folder must point
    // back at `top`.
    if !is_git_dir(&common) || gitdir.parent() != Some(common.join("worktrees").as_path()) {
        return None;
    }
    let back = std::fs::read_to_string(gitdir.join("gitdir")).ok()?;
    let back = gitdir.join(link_text(&back)?);
    if back.file_name() != Some(".git".as_ref()) || back.parent()?.canonicalize().ok()? != top {
        return None;
    }
    let root = if common.file_name() == Some(".git".as_ref()) {
        common.parent()?.to_path_buf()
    } else {
        common
    };
    Some(Located {
        root,
        top: top.to_path_buf(),
        linked: true,
    })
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

/// The file's shape.
#[derive(Serialize, Deserialize, Default)]
struct StoreFile {
    migrated: bool,
    repos: Vec<OpenedRepo>,
}

/// Enough to notice that another process rewrote the file.
type Stamp = Option<(SystemTime, u64)>;

fn stamp(path: &Path) -> Stamp {
    let meta = path.metadata().ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

#[derive(Default)]
struct State {
    repos: Vec<OpenedRepo>,
    migrated: bool,
    /// Entries of `repos` the file does not have: they survive a re-read.
    unsaved: Vec<OpenedRepo>,
    store: Option<PathBuf>,
    stamp: Stamp,
    /// Why the file must not be written: it exists and could not be read.
    blocked: Option<String>,
}

impl State {
    /// Reads the file again if it may differ from what is in memory.
    /// Returns whether it was read.
    fn refresh(&mut self) -> bool {
        let Some(path) = &self.store else {
            return false;
        };
        let stale = self.blocked.is_some() || stamp(path) != self.stamp;
        if stale {
            self.read();
        }
        stale
    }

    fn read(&mut self) {
        let Some(path) = self.store.clone() else {
            return;
        };
        // Before reading, so that a write in between is noticed next time.
        self.stamp = stamp(&path);
        self.blocked = None;
        let file = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                eprintln!("[gitwand] {} is corrupt: {e}", path.display());
                let aside = path.with_extension("json.corrupt");
                if let Err(e) = std::fs::rename(&path, &aside) {
                    self.blocked = Some(format!("cannot move {} aside: {e}", path.display()));
                }
                self.stamp = stamp(&path);
                StoreFile::default()
            }),
            Err(e) if e.kind() == ErrorKind::NotFound => StoreFile::default(),
            Err(e) => {
                // Maybe only for a moment (another process holds it): what
                // is in memory stays, and the file is neither moved nor
                // overwritten.
                self.blocked = Some(format!("cannot read {}: {e}", path.display()));
                return;
            }
        };
        self.migrated |= file.migrated;
        self.repos = file.repos;
        // An empty path would be a prefix of every folder.
        self.repos.retain(|e| Path::new(&e.path).is_absolute());
        for e in &self.unsaved {
            if !self.repos.iter().any(|r| same_entry(r, e)) {
                self.repos.push(e.clone());
            }
        }
    }

    fn save(&mut self) -> Result<(), String> {
        let Some(path) = &self.store else {
            return Ok(());
        };
        if let Some(why) = &self.blocked {
            return Err(why.clone());
        }
        let file = StoreFile {
            migrated: self.migrated,
            repos: self.repos.clone(),
        };
        crate::commands::worktree_trust::save_store(path, &file)?;
        self.stamp = stamp(path);
        self.unsaved.clear();
        Ok(())
    }
}

fn entry_key(e: &OpenedRepo) -> Option<PathBuf> {
    key(Path::new(&e.path))
}

fn same_entry(a: &OpenedRepo, b: &OpenedRepo) -> bool {
    a.kind == b.kind && entry_key(a) == entry_key(b)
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

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn init_store(&self, path: PathBuf) {
        let mut s = self.state();
        s.unsaved = s.repos.clone();
        s.store = Some(path);
        s.read();
    }

    pub fn admit(&self, dir: &Path) -> Result<Admission, AdmitError> {
        self.resolve(dir).map(|(_, admission)| admission)
    }

    /// `dir` made canonical once, and what admits exactly that folder.
    fn resolve(&self, dir: &Path) -> Result<(PathBuf, Admission), AdmitError> {
        if !dir.is_absolute() {
            return Err(AdmitError::Missing("not an absolute path".to_string()));
        }
        let dir = dir
            .canonicalize()
            .map_err(|e| AdmitError::Missing(e.to_string()))?;
        match self.admit_canonical(&dir) {
            Some(admission) => Ok((dir, admission)),
            None => Err(AdmitError::NotOpened(dir)),
        }
    }

    fn admit_canonical(&self, dir: &Path) -> Option<Admission> {
        // The lock is not held while the folder's files are read: a slow
        // volume must not hold up the other repositories.
        let repos = self.state().repos.clone();
        if let Some(admission) = admission_in(&repos, dir) {
            return Some(admission);
        }
        // Another GitWand process may have registered it meanwhile.
        let mut s = self.state();
        if !s.refresh() {
            return None;
        }
        let repos = s.repos.clone();
        drop(s);
        admission_in(&repos, dir)
    }

    pub fn register(&self, path: &Path, kind: Kind, via: Via) -> Result<Saved, String> {
        let canonical = path
            .canonicalize()
            .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
        if !canonical.is_dir() {
            return Err(format!("not a directory: {}", path.display()));
        }
        if key(&canonical).is_none() {
            return Err(format!("this path is not valid UTF-8: {}", path.display()));
        }
        let entry = OpenedRepo {
            path: display_path(&canonical),
            kind,
            broad: self.is_broad(&canonical),
            via,
            added_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs()),
        };
        let mut s = self.state();
        s.refresh();
        if !s.repos.iter().any(|r| same_entry(r, &entry)) {
            s.repos.push(entry.clone());
            s.unsaved.push(entry);
        }
        if s.store.is_none() {
            return Ok(Saved::SessionOnly("the registry has no file".to_string()));
        }
        Ok(match s.save() {
            Ok(()) => Saved::Persisted,
            Err(why) => Saved::SessionOnly(why),
        })
    }

    pub fn forget(&self, path: &str) -> Result<bool, String> {
        let Some(target) = key(Path::new(path)) else {
            return Ok(false);
        };
        let mut s = self.state();
        s.refresh();
        let before = s.repos.len();
        s.repos.retain(|e| entry_key(e).as_ref() != Some(&target));
        s.unsaved.retain(|e| entry_key(e).as_ref() != Some(&target));
        if s.repos.len() == before {
            return Ok(false);
        }
        s.save().map(|()| true)
    }

    pub fn list(&self) -> Vec<OpenedRepo> {
        let mut s = self.state();
        s.refresh();
        s.repos.clone()
    }

    pub fn has_workspace_dir(&self, canonical: &Path) -> bool {
        self.list()
            .iter()
            .any(|e| e.kind == Kind::WorkspaceDir && entry_key(e) == key(canonical))
    }

    pub fn migrated(&self) -> bool {
        let mut s = self.state();
        s.refresh();
        s.migrated
    }

    pub fn set_migrated(&self) {
        let mut s = self.state();
        s.refresh();
        s.migrated = true;
        if let Err(why) = s.save() {
            eprintln!("[gitwand] the repository migration is not recorded: {why}");
        }
    }

    #[cfg(test)]
    fn store_file(&self) -> Option<PathBuf> {
        self.state().store.clone()
    }
}

/// The entry that covers the canonical folder `dir`, if any.
fn admission_in(repos: &[OpenedRepo], dir: &Path) -> Option<Admission> {
    let dir_key = key(dir)?;
    let mut roots: Vec<(PathBuf, &OpenedRepo)> = repos
        .iter()
        .filter(|e| e.kind == Kind::Repo)
        .filter_map(|e| Some((entry_key(e)?, e)))
        .collect();
    // The nearest root first: a repository registered below a broad one
    // answers for itself, without the broad one's limits.
    roots.sort_by_key(|(k, _)| std::cmp::Reverse(k.components().count()));

    if let Some((_, e)) = roots.iter().find(|(k, _)| *k == dir_key) {
        return Some(Admission::Root((*e).clone()));
    }
    // The checkout the folder is in, the only one a broad root speaks for:
    // it does not cover the repositories below it, or opening the home
    // directory would open every one of them.
    let nearest = locate(dir);
    let is_nearest = |top: &Path| nearest.as_ref().is_some_and(|l| l.top == top);
    for (k, e) in roots.iter().filter(|(k, _)| dir_key.starts_with(k)) {
        let own = || {
            nearest
                .as_ref()
                .is_some_and(|l| !l.linked && key(&l.root).as_ref() == Some(k))
        };
        if !e.broad || own() {
            return Some(Admission::Inside((*e).clone()));
        }
    }
    // Every checkout above the folder, not only the nearest: a submodule or a
    // nested repository in a task's worktree is as open as the worktree.
    dir.ancestors()
        .filter_map(from_dot_git)
        .filter(|l| l.linked)
        .find_map(|l| {
            let root = key(&l.root)?;
            let (_, e) = roots.iter().find(|(k, _)| *k == root)?;
            (!e.broad || is_nearest(&l.top)).then(|| Admission::LinkedWorktree((*e).clone()))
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

/// The folder a command works in, admitted. A command that takes a `RepoDir`
/// cannot run on a folder the user did not open. Not `Deserialize`: this
/// is the only way in, and the refusal reaches the frontend unwrapped.
#[derive(Clone, Debug)]
pub struct RepoDir {
    canonical: String,
    given: String,
    admission: Admission,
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
        })
    }

    /// The canonical folder, usable as a working directory on every platform.
    pub fn as_str(&self) -> &str {
        &self.canonical
    }

    /// What the webview sent: only for a command that stores the path for the
    /// frontend to match later.
    pub fn given(&self) -> &str {
        &self.given
    }

    /// A file of this folder, validated by `safe_repo_path`. In a broad
    /// repository it must also be tracked by git: opening the home directory
    /// as a repository does not open `~/.ssh`. A folder is then refused too.
    pub fn file(&self, rel: &str) -> Result<PathBuf, String> {
        let path = crate::git::safe_repo_path(&self.canonical, rel)?;
        if self.admission.entry().broad && !self.tracks(&path, rel)? {
            return Err(format!(
                "not tracked by git in this home-level repository: {rel}"
            ));
        }
        Ok(path)
    }

    /// Whether `path`, already resolved, is a file of the git index.
    fn tracks(&self, path: &Path, rel: &str) -> Result<bool, String> {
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
        let top = Path::new(&self.canonical)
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
}

impl<'de, R: Runtime> CommandArg<'de, R> for RepoDir {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(RepoDir::parse(&String::from_command(command)?)?)
    }
}

/// An admitted repository folder, or a folder opened for its workspace file
/// (that folder itself, not what it contains).
#[derive(Clone, Debug)]
pub struct RepoOrWorkspaceDir(PathBuf);

impl RepoOrWorkspaceDir {
    pub fn parse(given: &str) -> Result<Self, String> {
        Self::parse_in(&REGISTRY, given)
    }

    fn parse_in(registry: &Registry, given: &str) -> Result<Self, String> {
        let dir = match registry.resolve(absolute(given)?) {
            Ok((dir, _)) => dir,
            Err(AdmitError::NotOpened(dir)) if registry.has_workspace_dir(&dir) => dir,
            Err(e) => return Err(e.to_string()),
        };
        Ok(RepoOrWorkspaceDir(existing_dir(&dir)?.into()))
    }

    pub fn as_path(&self) -> &Path {
        &self.0
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for RepoOrWorkspaceDir {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(RepoOrWorkspaceDir::parse(&String::from_command(command)?)?)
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
            ".git/config",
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
    fn workspace_dir_argument_accepts_a_repository_or_an_entry() {
        let repo = TempRepo::new();
        let ws = repo.sandbox.join("ws");
        std::fs::create_dir_all(ws.join("below")).unwrap();
        let r = with_repo(&repo);
        r.register(&ws, Kind::WorkspaceDir, Via::Dialog).unwrap();
        let parse = |p: &Path| RepoOrWorkspaceDir::parse_in(&r, p.to_str().unwrap());
        for dir in [&repo.path, &ws] {
            assert_eq!(parse(dir).unwrap().as_path(), Path::new(&plain_path(dir)));
        }
        // The entry is the folder itself, not what it contains.
        for dir in [&ws.join("below"), &repo.sandbox] {
            assert_eq!(
                parse(dir).unwrap_err(),
                format!("repo-not-opened: {}", plain_path(dir))
            );
        }
        assert!(parse(&ws.join("gone"))
            .unwrap_err()
            .starts_with("cwd does not resolve:"));
    }

    static BODY_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    #[tauri::command]
    fn repo_dir_probe(cwd: RepoDir) -> String {
        BODY_RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        cwd.as_str().to_string()
    }

    /// Through a real `invoke`, so through the process-wide registry: this
    /// test registers only its own temporary folder, which no other test uses.
    #[test]
    fn command_body_does_not_run_when_refused() {
        use std::sync::atomic::Ordering;
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![repo_dir_probe])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let invoke = |cwd: serde_json::Value| {
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: "repo_dir_probe".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: serde_json::json!({ "cwd": cwd }).into(),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
            .map(|b| b.deserialize::<String>().unwrap())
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

        register(&repo.path, Kind::Repo, Via::Dialog).unwrap();
        assert_eq!(invoke(path.clone().into()), Ok(path.clone()));
        assert_eq!(BODY_RUNS.load(Ordering::SeqCst), 1);
        assert!(forget(&path).unwrap());
    }
}
