//! `$GIT_COMMON_DIR/gitwand/tasks.json`: the v4 task registry. One entry per
//! worktree the workspace shows as a task (active), or keeps out of sight
//! (archived). Shared by every worktree of the repo, never committed.
//!
//! The file is versioned: an unknown version or an unparsable file is
//! an `Err` for every reader and writer, so a newer or damaged file is never
//! overwritten.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const VERSION: u64 = 1;
const MAX_ARCHIVED: usize = 100;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TaskState {
    Active,
    Archived,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskEntry {
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    pub state: TaskState,
    pub created_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
    #[serde(default)]
    pub removed: bool,
    #[serde(default)]
    pub snapshot_id: Option<String>,
    #[serde(default)]
    pub dismissed_pr: Option<u64>,
    /// Fields a newer GitWand wrote: kept through a rewrite.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct Disk {
    version: u64,
    #[serde(default)]
    tasks: Vec<TaskEntry>,
    /// Top-level fields a newer GitWand wrote: kept through a rewrite.
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}

/// Serializes read-modify-write of the file within this process.
static LOCK: Mutex<()> = Mutex::new(());

/// How long a writer waits for another process's `tasks.lock`.
const LOCK_WAIT: Duration = Duration::from_secs(5);
/// A `tasks.lock` older than this was left by a process that died while
/// writing (a write holds it for milliseconds): it is taken over.
const LOCK_STALE: Duration = Duration::from_secs(30);

fn file(common: &Path) -> PathBuf {
    common.join("gitwand").join("tasks.json")
}

/// `gitwand/tasks.lock`, held by the process writing the registry: a file
/// holding its owner's token (`<pid> <random>`), created only if no lock
/// exists — made whole at once as a hard link of a filled temp file, or, where
/// the filesystem has no hard links, created exclusively and then filled (for
/// an instant it is empty, which no reader takes for its own) — and removed
/// only by its owner. The dev server uses the same protocol, so `dev:web` and
/// the app can share a repository.
struct FileLock {
    path: PathBuf,
    token: String,
}

impl Drop for FileLock {
    fn drop(&mut self) {
        release(&self.path, &self.token);
    }
}

/// Moves the lock at `path` aside under a name of our own: one atomic step,
/// so of two processes doing it to the same file only one gets it.
fn claim(path: &Path) -> Option<PathBuf> {
    let aside = path.with_extension(format!("lock.{}.claim", new_id()));
    std::fs::rename(path, &aside).ok().map(|_| aside)
}

/// Gives a claimed file back as the lock, unless a lock exists again (never
/// clobbers one), then drops the claim. Without hard links, a copy of its
/// content created exclusively.
fn give_back(aside: &Path, path: &Path) {
    if let Ok(token) = std::fs::read_to_string(aside) {
        let _ = create_lock(aside, path, &token);
    }
    let _ = std::fs::remove_file(aside);
}

/// Removes the lock only if it still holds `token`: a holder that outlived
/// the stale delay never removes the lock its successor took. It reads first
/// and leaves someone else's lock alone without touching it.
///
/// Remaining window: if the lock is replaced between that read and the claim
/// (a takeover in those microseconds, only for a holder that stalled past the
/// stale delay), the claimed lock is given back, and `give_back` leaves the
/// path empty for an instant in which a third contender can link a lock of
/// its own; the given-back one is then lost and two processes believe they
/// hold the registry. A no-clobber rename would close it, but it is not
/// portable.
fn release(path: &Path, token: &str) {
    if !std::fs::read_to_string(path).is_ok_and(|t| t == token) {
        return;
    }
    if let Some(aside) = claim(path) {
        if std::fs::read_to_string(&aside).is_ok_and(|t| t == token) {
            let _ = std::fs::remove_file(&aside);
        } else {
            give_back(&aside, path);
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Tests: hard links fail as on exFAT, FAT32 and some network mounts.
    static NO_HARD_LINKS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Tests: writing the token into a freshly created lock fails (disk full).
    static TOKEN_WRITE_FAILS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn write_token(f: &mut std::fs::File, token: &str) -> std::io::Result<()> {
    #[cfg(test)]
    if TOKEN_WRITE_FAILS.with(|c| c.get()) {
        return Err(std::io::Error::other("no space left on device"));
    }
    use std::io::Write;
    f.write_all(token.as_bytes())
}

fn hard_link(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if NO_HARD_LINKS.with(|c| c.get()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "hard links not supported",
        ));
    }
    std::fs::hard_link(from, to)
}

/// Creates the lock holding `token`: a hard link of the filled temp file
/// (the lock appears whole), or, on a filesystem without hard links (exFAT,
/// FAT32, some network mounts), an exclusive create then the token; a token
/// that cannot be written removes that file again, so no empty lock blocks
/// writers until it goes stale. Fails with `AlreadyExists` when a lock is there.
fn create_lock(tmp: &Path, path: &Path, token: &str) -> std::io::Result<()> {
    match hard_link(tmp, path) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?;
            let written = write_token(&mut f, token);
            if written.is_err() {
                drop(f);
                // Ours: created exclusively just above.
                let _ = std::fs::remove_file(path);
            }
            written
        }
        other => other,
    }
}

/// Drops what crashed writers left in `gitwand/` (`tasks.lock.<id>.tmp`,
/// `tasks.lock.<id>.claim`) once older than the stale delay.
fn sweep_leftovers(path: &Path, stale: Duration) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let prefix = format!("{}.", name.to_string_lossy());
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let n = entry.file_name().to_string_lossy().to_string();
        let leftover = n.starts_with(&prefix) && (n.ends_with(".tmp") || n.ends_with(".claim"));
        if leftover && older_than(&entry.path(), stale) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn older_than(path: &Path, stale: Duration) -> bool {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|m| m.elapsed().ok())
        .is_some_and(|age| age > stale)
}

/// Drops a stale lock, one contender at a time: under `tasks.lock.takeover`
/// (held for microseconds; itself dropped once stale), the lock is checked
/// stale again and removed only if what was moved aside is that same stale
/// lock, else given back. Without this, two contenders judging one dead lock
/// stale could each remove what the other then created.
///
/// Remaining window, as in `release`: when what was moved aside is not that
/// stale lock (it was replaced between the read and the claim), `give_back`
/// leaves the path empty for an instant in which a third contender can create
/// a lock of its own; the given-back one is then lost and two processes
/// believe they hold the registry.
fn take_over(path: &Path, stale: Duration) {
    let guard = path.with_extension("lock.takeover");
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&guard)
    {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if older_than(&guard, stale) {
                let _ = std::fs::remove_file(&guard);
            }
            return;
        }
        Err(_) => return,
    }
    if older_than(path, stale) {
        if let Ok(seen) = std::fs::read_to_string(path) {
            if let Some(aside) = claim(path) {
                let same = std::fs::read_to_string(&aside).is_ok_and(|t| t == seen);
                if same && older_than(&aside, stale) {
                    let _ = std::fs::remove_file(&aside);
                } else {
                    give_back(&aside, path);
                }
            }
        }
    }
    let _ = std::fs::remove_file(&guard);
}

fn acquire(path: &Path, wait: Duration, stale: Duration) -> Result<FileLock, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    sweep_leftovers(path, stale);
    let token = format!("{} {}", std::process::id(), new_id());
    let tmp = path.with_extension(format!("lock.{}.tmp", new_id()));
    std::fs::write(&tmp, &token).map_err(|e| format!("cannot lock {}: {e}", path.display()))?;
    let start = Instant::now();
    let result = loop {
        match create_lock(&tmp, path, &token) {
            Ok(()) => {
                break Ok(FileLock {
                    path: path.to_path_buf(),
                    token: token.clone(),
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if older_than(path, stale) {
                    take_over(path, stale);
                    if !path.exists() {
                        continue;
                    }
                }
                // Also while another contender takes a stale lock over.
                if start.elapsed() >= wait {
                    break Err(format!(
                        "the task registry is busy: {} is held by another process",
                        path.display()
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => break Err(format!("cannot lock {}: {e}", path.display())),
        }
    };
    let _ = std::fs::remove_file(&tmp);
    result
}

fn lock_registry(common: &Path) -> Result<FileLock, String> {
    acquire(
        &common.join("gitwand").join("tasks.lock"),
        LOCK_WAIT,
        LOCK_STALE,
    )
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The path with symlinks resolved. A folder that is gone (a removed
/// worktree) is resolved through its nearest existing ancestor, so it keeps
/// the spelling it had while it existed.
///
/// Callers pass absolute paths (git's listing, the registry's entries, the
/// worktree service's paths): a relative one would be resolved against the
/// process's current directory.
fn resolve(path: &Path) -> PathBuf {
    if let Ok(p) = path.canonicalize() {
        return p;
    }
    let comps: Vec<_> = path.components().collect();
    for n in (1..comps.len()).rev() {
        let prefix: PathBuf = comps[..n].iter().collect();
        if let Ok(mut base) = prefix.canonicalize() {
            // The missing tail, normalized lexically (`.` dropped, `..` pops).
            let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
            for c in &comps[n..] {
                match c {
                    std::path::Component::CurDir => {}
                    std::path::Component::ParentDir => {
                        if tail.pop().is_none() {
                            base.pop();
                        }
                    }
                    other => tail.push(other.as_os_str()),
                }
            }
            return tail.into_iter().fold(base, |acc, n| acc.join(n));
        }
    }
    path.to_path_buf()
}

/// The comparison key of a path, through `record_key`.
fn key(raw: &str) -> String {
    crate::worktree::record::record_key(&resolve(Path::new(raw)).to_string_lossy(), cfg!(windows))
}

fn read(common: &Path) -> Result<Disk, String> {
    let path = file(common);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Disk {
                version: VERSION,
                tasks: Vec::new(),
                extra: Default::default(),
            })
        }
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let disk: Disk = serde_json::from_str(&text)
        .map_err(|e| format!("unreadable task registry {}: {e}", path.display()))?;
    if disk.version != VERSION {
        return Err(format!(
            "task registry {} has version {}, this GitWand reads version {VERSION}",
            path.display(),
            disk.version
        ));
    }
    Ok(disk)
}

fn write(common: &Path, disk: &Disk) -> Result<(), String> {
    let path = file(common);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(disk).map_err(|e| e.to_string())?;
    // Unique: two writers never share a temp file.
    let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), new_id()));
    std::fs::write(&tmp, text).map_err(|e| {
        // A failed write (disk full) can leave a partial file behind.
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", tmp.display())
    })?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", path.display())
    })
}

/// What callers read. A missing file is an empty list; an unparsable file or
/// an unknown version is an `Err` (the caller falls back).
// Only the tests read it for now; Task 3 (agent locks) or Task 4 (front) may use it.
#[allow(dead_code)]
pub(crate) fn load(common: &Path) -> Result<Vec<TaskEntry>, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read(common).map(|d| d.tasks)
}

fn cap_archived(entries: &mut Vec<TaskEntry>) {
    let mut archived: Vec<(usize, u64)> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.state == TaskState::Archived)
        .map(|(i, e)| (i, e.archived_at.unwrap_or(0)))
        .collect();
    if archived.len() <= MAX_ARCHIVED {
        return;
    }
    // Oldest first; the surplus is the head.
    archived.sort_by_key(|&(i, at)| (at, i));
    let surplus = archived.len() - MAX_ARCHIVED;
    let drop: std::collections::HashSet<usize> =
        archived[..surplus].iter().map(|&(i, _)| i).collect();
    let mut i = 0;
    entries.retain(|_| {
        let keep = !drop.contains(&i);
        i += 1;
        keep
    });
}

/// One active entry per path: of several (left by a race), the named one is
/// kept, else the oldest (`created_at`, then the first listed). Archived
/// entries are untouched; the order of what stays is kept.
fn dedupe_active(entries: Vec<TaskEntry>) -> Vec<TaskEntry> {
    let keys: Vec<String> = entries.iter().map(|e| key(&e.path)).collect();
    let mut best: std::collections::HashMap<&str, usize> = Default::default();
    for (i, e) in entries.iter().enumerate() {
        if e.state != TaskState::Active {
            continue;
        }
        let rank = |j: usize| (entries[j].name.is_none(), entries[j].created_at, j);
        best.entry(keys[i].as_str())
            .and_modify(|b| {
                if rank(i) < rank(*b) {
                    *b = i;
                }
            })
            .or_insert(i);
    }
    let keep: Vec<bool> = entries
        .iter()
        .enumerate()
        .map(|(i, e)| e.state != TaskState::Active || best.get(keys[i].as_str()) == Some(&i))
        .collect();
    entries
        .into_iter()
        .zip(keep)
        .filter_map(|(e, k)| k.then_some(e))
        .collect()
}

/// Pure: lines the registry up with the worktrees `git` lists.
pub(crate) fn reconcile(entries: &mut Vec<TaskEntry>, listed: &[String], now: u64) {
    let listed_keys: Vec<String> = listed.iter().map(|p| key(p)).collect();
    // One key per entry, computed once.
    let mut known: Vec<String> = Vec::new();
    let mut kept = Vec::new();
    for e in entries.drain(..) {
        let k = key(&e.path);
        if e.state == TaskState::Archived || listed_keys.contains(&k) {
            // A removed task no longer claims its path: a worktree listed
            // there now (re-created outside GitWand) is a new task. The
            // archived entry stays for its snapshot.
            if !(e.state == TaskState::Archived && e.removed) {
                known.push(k);
            }
            kept.push(e);
        }
    }
    *entries = dedupe_active(kept);
    for (path, k) in listed.iter().zip(listed_keys) {
        if known.contains(&k) {
            continue;
        }
        known.push(k);
        entries.push(TaskEntry {
            id: new_id(),
            path: path.clone(),
            name: None,
            state: TaskState::Active,
            created_at: now,
            archived_at: None,
            removed: false,
            snapshot_id: None,
            dismissed_pr: None,
            extra: Default::default(),
        });
    }
    cap_archived(entries);
}

/// Read-modify-write under the lock (this process's mutex, then the file
/// lock other processes honour); writes only when `f` reports a change.
/// A file that cannot be read (unknown version, corrupt) is never written.
fn mutate<T>(
    common: &Path,
    f: impl FnOnce(&mut Vec<TaskEntry>) -> Result<(bool, T), String>,
) -> Result<T, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _file = lock_registry(common)?;
    let mut disk = read(common)?;
    let (changed, out) = f(&mut disk.tasks)?;
    if changed {
        write(common, &disk)?;
    }
    Ok(out)
}

pub(crate) fn sync(common: &Path, listed: &[String]) -> Result<Vec<TaskEntry>, String> {
    mutate(common, |tasks| {
        let before = tasks.clone();
        reconcile(tasks, listed, now());
        // Also write on first sight, so the file exists with its version.
        let changed = *tasks != before || !file(common).exists();
        Ok((changed, tasks.clone()))
    })
}

fn find_mut<'a>(tasks: &'a mut [TaskEntry], id: &str) -> Result<&'a mut TaskEntry, String> {
    tasks
        .iter_mut()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("unknown task {id}"))
}

pub(crate) fn rename(common: &Path, id: &str, name: Option<String>) -> Result<(), String> {
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        let changed = e.name != name;
        e.name = name;
        Ok((changed, ()))
    })
}

/// What `archive` changed, so a removal that then fails can put it back.
#[derive(Debug, Clone)]
pub(crate) struct Archived {
    id: String,
    /// The entry as it was; `None` when `archive` created it.
    before: Option<TaskEntry>,
}

/// Archives the entry at `path`; creates an archived one when none exists
/// (a worktree made before the registry). Among several entries at that
/// path, the one still claiming it (not removed) is the one archived.
pub(crate) fn archive(
    common: &Path,
    path: &Path,
    removed: bool,
    snapshot_id: Option<String>,
) -> Result<Archived, String> {
    let resolved = resolve(path);
    let shown = crate::worktree::hooks::display_path(&resolved);
    let k = key(&shown);
    mutate(common, |tasks| {
        let at = now();
        let keys: Vec<String> = tasks.iter().map(|e| key(&e.path)).collect();
        let found = (0..tasks.len())
            .find(|&i| keys[i] == k && !tasks[i].removed)
            .or_else(|| keys.iter().position(|x| *x == k));
        let done = match found {
            Some(i) => {
                let before = tasks[i].clone();
                let e = &mut tasks[i];
                e.state = TaskState::Archived;
                e.archived_at = Some(at);
                e.removed = removed;
                e.snapshot_id = snapshot_id;
                Archived {
                    id: e.id.clone(),
                    before: Some(before),
                }
            }
            None => {
                let id = new_id();
                tasks.push(TaskEntry {
                    id: id.clone(),
                    path: shown,
                    name: None,
                    state: TaskState::Archived,
                    created_at: at,
                    archived_at: Some(at),
                    removed,
                    snapshot_id,
                    dismissed_pr: None,
                    extra: Default::default(),
                });
                Archived { id, before: None }
            }
        };
        cap_archived(tasks);
        Ok((true, done))
    })
}

/// Undoes `archive`: the entry comes back as it was, or goes when `archive`
/// created it. Later edits to that entry are lost with it.
pub(crate) fn unarchive(common: &Path, done: &Archived) -> Result<(), String> {
    mutate(common, |tasks| {
        let Some(i) = tasks.iter().position(|e| e.id == done.id) else {
            return Ok((false, ()));
        };
        match &done.before {
            Some(before) => {
                tasks[i] = before.clone();
                // A sync while it was archived may have made a fresh active
                // entry at that path: the original is back, that one goes.
                if before.state == TaskState::Active {
                    let k = key(&before.path);
                    let id = before.id.clone();
                    tasks.retain(|e| {
                        e.id == id || e.state != TaskState::Active || key(&e.path) != k
                    });
                }
            }
            None => {
                tasks.remove(i);
            }
        }
        Ok((true, ()))
    })
}

/// Hides a still-existing worktree (the user archived it). An entry that is
/// already archived is left as it is.
pub(crate) fn archive_id(common: &Path, id: &str) -> Result<(), String> {
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        if e.state == TaskState::Archived {
            return Ok((false, ()));
        }
        e.state = TaskState::Archived;
        e.archived_at = Some(now());
        cap_archived(tasks);
        Ok((true, ()))
    })
}

/// Hidden to active. A removed task has no worktree to come back to, nor
/// does one whose worktree is no longer in `listed` (git's current listing)
/// or on disk: made active, the next sync would drop it, name and all.
pub(crate) fn restore(common: &Path, id: &str, listed: &[String]) -> Result<(), String> {
    let listed_keys: Vec<String> = listed.iter().map(|p| key(p)).collect();
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        if e.removed {
            return Err("this task's worktree was removed; it cannot be restored".into());
        }
        if e.state == TaskState::Active {
            return Ok((false, ()));
        }
        if !listed_keys.contains(&key(&e.path)) || !Path::new(&e.path).exists() {
            return Err("this task's worktree is gone; it cannot be restored".into());
        }
        e.state = TaskState::Active;
        e.archived_at = None;
        Ok((true, ()))
    })
}

pub(crate) fn forget(common: &Path, id: &str) -> Result<(), String> {
    mutate(common, |tasks| {
        let before = tasks.len();
        tasks.retain(|e| e.id != id);
        Ok((tasks.len() != before, ()))
    })
}

/// Drops the active entry at `path`: a worktree that was created and then
/// rolled back. An archived entry at that path stays.
pub(crate) fn forget_active_at(common: &Path, path: &Path) -> Result<(), String> {
    let shown = crate::worktree::hooks::display_path(&resolve(path));
    let k = key(&shown);
    mutate(common, |tasks| {
        let before = tasks.len();
        tasks.retain(|e| !(e.state == TaskState::Active && key(&e.path) == k));
        Ok((tasks.len() != before, ()))
    })
}

/// The id of the active task at `path`, if the registry lists one.
pub(crate) fn active_id_at(common: &Path, path: &Path) -> Result<Option<String>, String> {
    let k = key(&crate::worktree::hooks::display_path(&resolve(path)));
    Ok(load(common)?
        .into_iter()
        .find(|e| e.state == TaskState::Active && key(&e.path) == k)
        .map(|e| e.id))
}

/// Drops the archived entries that hold `snapshot_id`: the snapshot was
/// restored as a new worktree, which has its own entry.
pub(crate) fn forget_snapshot(common: &Path, snapshot_id: &str) -> Result<(), String> {
    mutate(common, |tasks| {
        let before = tasks.len();
        tasks.retain(|e| e.snapshot_id.as_deref() != Some(snapshot_id));
        Ok((tasks.len() != before, ()))
    })
}

/// Puts back the entries of `entries` that are no longer in the registry
/// (by id), as they were: a restore that failed gives back the archived
/// entries holding its snapshot, whatever the attempt replaced.
pub(crate) fn put_back(common: &Path, entries: &[TaskEntry]) -> Result<(), String> {
    mutate(common, |tasks| {
        let missing: Vec<TaskEntry> = entries
            .iter()
            .filter(|e| !tasks.iter().any(|t| t.id == e.id))
            .cloned()
            .collect();
        let changed = !missing.is_empty();
        tasks.extend(missing);
        Ok((changed, ()))
    })
}

pub(crate) fn dismiss_pr(common: &Path, id: &str, number: u64) -> Result<(), String> {
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        let changed = e.dismissed_pr != Some(number);
        e.dismissed_pr = Some(number);
        Ok((changed, ()))
    })
}

/// A worktree GitWand just created: a new active entry, replacing any at
/// that path (an archived one from an earlier life of the same folder).
pub(crate) fn upsert_created(
    common: &Path,
    path: &Path,
    name: Option<String>,
) -> Result<(), String> {
    let shown = crate::worktree::hooks::display_path(&resolve(path));
    let k = key(&shown);
    mutate(common, |tasks| {
        let mut i = 0;
        let keys: Vec<String> = tasks.iter().map(|e| key(&e.path)).collect();
        tasks.retain(|_| {
            let keep = keys[i] != k;
            i += 1;
            keep
        });
        tasks.push(TaskEntry {
            id: new_id(),
            path: shown,
            name,
            state: TaskState::Active,
            created_at: now(),
            archived_at: None,
            removed: false,
            snapshot_id: None,
            dismissed_pr: None,
            extra: Default::default(),
        });
        Ok((true, ()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    fn setup() -> (TempRepo, PathBuf) {
        let repo = TempRepo::new();
        let common = crate::worktree::record::common_dir(&repo.path).unwrap();
        (repo, common)
    }

    fn dir(repo: &TempRepo, name: &str) -> PathBuf {
        let p = repo.sandbox.join(name);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    fn entry(path: &str, state: TaskState, archived_at: Option<u64>) -> TaskEntry {
        TaskEntry {
            id: new_id(),
            path: path.into(),
            name: None,
            state,
            created_at: 1,
            archived_at,
            removed: false,
            snapshot_id: None,
            dismissed_pr: None,
            extra: Default::default(),
        }
    }

    #[test]
    fn sync_adds_listed_worktrees_as_active() {
        let (repo, common) = setup();
        let (a, b) = (dir(&repo, "a"), dir(&repo, "b"));
        let all = sync(&common, &[s(&a), s(&b)]).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|e| e.state == TaskState::Active));
        assert_ne!(all[0].id, all[1].id);
        let text = std::fs::read_to_string(common.join("gitwand").join("tasks.json")).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["version"], 1);
        assert_eq!(v["tasks"][0]["state"], "active");
        assert!(v["tasks"][0]["createdAt"].is_u64());
    }

    #[test]
    fn sync_drops_active_entries_no_longer_listed_and_keeps_archived() {
        let (repo, common) = setup();
        let (a, b, c) = (dir(&repo, "a"), dir(&repo, "b"), dir(&repo, "c"));
        sync(&common, &[s(&a), s(&b), s(&c)]).unwrap();
        let id_b = load(&common)
            .unwrap()
            .iter()
            .find(|e| e.path == s(&b))
            .unwrap()
            .id
            .clone();
        archive_id(&common, &id_b).unwrap();
        let all = sync(&common, &[s(&a)]).unwrap();
        let paths: Vec<_> = all.iter().map(|e| e.path.clone()).collect();
        assert_eq!(paths, vec![s(&a), s(&b)]);
        assert_eq!(all[1].state, TaskState::Archived);
    }

    #[test]
    fn archived_foreign_worktree_stays_hidden_when_listed_again() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive_id(&common, &all[0].id).unwrap();
        let all = sync(&common, &[s(&a)]).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].state, TaskState::Archived);
        assert!(all[0].archived_at.is_some());
    }

    #[test]
    fn upsert_created_replaces_an_archived_entry_at_that_path() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive_id(&common, &all[0].id).unwrap();
        upsert_created(&common, &a, Some("Fix login".into())).unwrap();
        let tasks = load(&common).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_ne!(tasks[0].id, all[0].id);
        assert_eq!(tasks[0].state, TaskState::Active);
        assert_eq!(tasks[0].name.as_deref(), Some("Fix login"));
        assert_eq!(tasks[0].archived_at, None);
    }

    #[test]
    fn archive_creates_an_entry_when_none_exists() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        archive(&common, &a, true, Some("snap1".into())).unwrap();
        let tasks = load(&common).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].state, TaskState::Archived);
        assert!(tasks[0].removed);
        assert_eq!(tasks[0].snapshot_id.as_deref(), Some("snap1"));
        assert!(tasks[0].archived_at.is_some());
    }

    #[test]
    fn archive_marks_an_existing_entry() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive(&common, &a, true, None).unwrap();
        let tasks = load(&common).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, all[0].id);
        assert_eq!(tasks[0].state, TaskState::Archived);
    }

    #[test]
    fn archived_entries_are_capped_at_100() {
        let mut entries: Vec<TaskEntry> = (0..101)
            .map(|i| entry(&format!("/gone/{i}"), TaskState::Archived, Some(1000 + i)))
            .collect();
        reconcile(&mut entries, &[], 5000);
        assert_eq!(entries.len(), 100);
        assert!(!entries.iter().any(|e| e.archived_at == Some(1000)));
        assert!(entries.iter().any(|e| e.archived_at == Some(1001)));
    }

    #[test]
    fn a_cap_tie_on_archived_at_drops_the_earliest_listed() {
        let mut entries: Vec<TaskEntry> = (0..101)
            .map(|i| entry(&format!("/gone/{i}"), TaskState::Archived, Some(5)))
            .collect();
        let first = entries[0].id.clone();
        reconcile(&mut entries, &[], 5000);
        assert_eq!(entries.len(), 100);
        assert!(!entries.iter().any(|e| e.id == first));
        assert_eq!(entries[0].path, "/gone/1");
    }

    #[test]
    fn archiving_past_the_cap_drops_the_oldest() {
        let (_repo, common) = setup();
        for i in 0..101 {
            archive(&common, Path::new(&format!("/gone/{i}")), true, None).unwrap();
        }
        let all = load(&common).unwrap();
        assert_eq!(all.len(), 100);
        // Same second for all: the tie drops the earliest listed.
        assert!(!all.iter().any(|e| e.path == "/gone/0"));
        assert!(all.iter().any(|e| e.path == "/gone/100"));
    }

    #[test]
    fn unknown_fields_survive_a_rewrite() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        std::fs::write(
            common.join("gitwand").join("tasks.json"),
            r#"{"version":1,"tasks":[{"id":"t1","path":"/x","name":null,"state":"active","createdAt":1,"archivedAt":null,"removed":false,"snapshotId":null,"dismissedPr":null,"color":"red"}]}"#,
        )
        .unwrap();
        rename(&common, "t1", Some("New".into())).unwrap();
        let text = std::fs::read_to_string(common.join("gitwand").join("tasks.json")).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["tasks"][0]["color"], "red");
        assert_eq!(v["tasks"][0]["name"], "New");
    }

    #[test]
    fn unknown_version_is_read_only() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        let f = common.join("gitwand").join("tasks.json");
        let body = r#"{"version":2,"tasks":[]}"#;
        std::fs::write(&f, body).unwrap();
        assert!(load(&common).is_err());
        assert!(rename(&common, "t1", None).is_err());
        assert!(sync(&common, &["/x".into()]).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), body);
    }

    #[test]
    fn corrupt_file_is_an_error_not_an_empty_list() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        let f = common.join("gitwand").join("tasks.json");
        std::fs::write(&f, "{ not json").unwrap();
        assert!(load(&common).is_err());
        assert!(sync(&common, &[]).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{ not json");
    }

    #[cfg(not(windows))]
    #[test]
    fn paths_match_through_record_key() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let link = repo.sandbox.join("link");
        std::os::unix::fs::symlink(&a, &link).unwrap();
        sync(&common, &[s(&a)]).unwrap();
        // The same folder under another spelling is the same task.
        let all = sync(&common, &[s(&link)]).unwrap();
        assert_eq!(all.len(), 1);
        upsert_created(&common, &link, None).unwrap();
        assert_eq!(load(&common).unwrap().len(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn paths_match_through_record_key() {
        let mut entries = vec![entry("C:/x", TaskState::Active, None)];
        reconcile(&mut entries, &[r"c:\x".to_string()], 1);
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn restore_refuses_a_removed_task() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        archive(&common, &a, true, None).unwrap();
        let id = load(&common).unwrap()[0].id.clone();
        assert!(restore(&common, &id, &[s(&a)]).is_err());
        assert_eq!(load(&common).unwrap()[0].state, TaskState::Archived);
    }

    #[test]
    fn restore_brings_a_hidden_task_back() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive_id(&common, &all[0].id).unwrap();
        restore(&common, &all[0].id, &[s(&a)]).unwrap();
        let t = &load(&common).unwrap()[0];
        assert_eq!(t.state, TaskState::Active);
        assert_eq!(t.archived_at, None);
    }

    #[test]
    fn restore_refuses_a_hidden_task_whose_worktree_is_gone() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive_id(&common, &all[0].id).unwrap();
        // No longer listed by git.
        let err = restore(&common, &all[0].id, &[]).unwrap_err();
        assert_eq!(err, "this task's worktree is gone; it cannot be restored");
        // Listed, but its folder is gone.
        std::fs::remove_dir_all(&a).unwrap();
        assert!(restore(&common, &all[0].id, &[s(&a)]).is_err());
        let t = &load(&common).unwrap()[0];
        assert_eq!(t.state, TaskState::Archived);
    }

    #[test]
    fn a_removed_task_no_longer_claims_its_path() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        rename(&common, &all[0].id, Some("Old".into())).unwrap();
        archive(&common, &a, true, Some("snap".into())).unwrap();
        // A worktree re-created at that path outside GitWand is a new task.
        let all = sync(&common, &[s(&a)]).unwrap();
        assert_eq!(all.len(), 2, "{all:?}");
        assert_eq!(all[0].state, TaskState::Archived);
        assert_eq!(all[0].snapshot_id.as_deref(), Some("snap"));
        assert_eq!(all[1].state, TaskState::Active);
        assert_eq!(all[1].name, None);
        // Stable: the next sync adds nothing.
        assert_eq!(sync(&common, &[s(&a)]).unwrap(), all);
        // Archiving that path again takes the new task, not the old one.
        archive(&common, &a, true, Some("snap2".into())).unwrap();
        let all = load(&common).unwrap();
        assert_eq!(all[0].snapshot_id.as_deref(), Some("snap"));
        assert_eq!(all[1].snapshot_id.as_deref(), Some("snap2"));
    }

    #[test]
    fn a_hidden_task_still_claims_its_path() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive(&common, &a, false, None).unwrap();
        assert_eq!(sync(&common, &[s(&a)]).unwrap().len(), all.len());
    }

    #[test]
    fn unarchive_puts_the_entry_back_or_drops_the_one_it_made() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        rename(&common, &all[0].id, Some("Keep".into())).unwrap();
        let before = load(&common).unwrap();
        let done = archive(&common, &a, true, Some("s".into())).unwrap();
        unarchive(&common, &done).unwrap();
        assert_eq!(load(&common).unwrap(), before);
        let made = archive(&common, Path::new("/gone/x"), true, None).unwrap();
        assert_eq!(load(&common).unwrap().len(), 2);
        unarchive(&common, &made).unwrap();
        assert_eq!(load(&common).unwrap(), before);
    }

    #[test]
    fn unarchive_drops_the_fresh_entry_a_sync_made_meanwhile() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        rename(&common, &all[0].id, Some("Keep".into())).unwrap();
        let done = archive(&common, &a, true, Some("s".into())).unwrap();
        // A refresh while the removal runs: the path is still listed.
        assert_eq!(sync(&common, &[s(&a)]).unwrap().len(), 2);
        unarchive(&common, &done).unwrap();
        let after = load(&common).unwrap();
        assert_eq!(after.len(), 1, "{after:?}");
        assert_eq!(after[0].id, all[0].id);
        assert_eq!(after[0].name.as_deref(), Some("Keep"));
    }

    #[test]
    fn sync_keeps_one_active_entry_per_path() {
        let mut named = entry("/x", TaskState::Active, None);
        named.created_at = 9;
        named.name = Some("Named".into());
        let older = entry("/x", TaskState::Active, None);
        let oldest_unnamed = entry("/y", TaskState::Active, None);
        let mut later_unnamed = entry("/y", TaskState::Active, None);
        later_unnamed.created_at = 5;
        let hidden = entry("/x", TaskState::Archived, Some(3));
        let mut entries = vec![
            older.clone(),
            named.clone(),
            hidden.clone(),
            later_unnamed,
            oldest_unnamed.clone(),
        ];
        reconcile(&mut entries, &["/x".into(), "/y".into()], 10);
        let ids: Vec<&str> = entries.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                named.id.as_str(),
                hidden.id.as_str(),
                oldest_unnamed.id.as_str()
            ]
        );
    }

    #[test]
    fn a_release_never_removes_a_successors_lock() {
        let (_repo, common) = setup();
        let lock = common.join("gitwand").join("tasks.lock");
        let held = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60)).unwrap();
        // Taken over meanwhile (this holder outlived the stale delay).
        std::fs::remove_file(&lock).unwrap();
        std::fs::write(&lock, "4242 successor").unwrap();
        drop(held);
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), "4242 successor");
        let left: Vec<String> = std::fs::read_dir(lock.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("tasks.lock."))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn without_hard_links_the_registry_still_locks() {
        let (_repo, common) = setup();
        NO_HARD_LINKS.with(|c| c.set(true));
        let lock = common.join("gitwand").join("tasks.lock");
        let res = (|| {
            archive(&common, Path::new("/gone/a"), true, None)?;
            let held = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60))?;
            let token = std::fs::read_to_string(&lock).map_err(|e| e.to_string())?;
            let busy = acquire(&lock, Duration::from_millis(30), Duration::from_secs(60)).is_err();
            drop(held);
            Ok::<_, String>((token, busy))
        })();
        NO_HARD_LINKS.with(|c| c.set(false));
        let (token, busy) = res.unwrap();
        assert_eq!(load(&common).unwrap().len(), 1);
        assert!(
            token.starts_with(&format!("{} ", std::process::id())),
            "{token}"
        );
        assert!(busy);
        assert!(!lock.exists());
    }

    #[test]
    fn a_token_that_cannot_be_written_leaves_no_empty_lock() {
        let (_repo, common) = setup();
        let lock = common.join("gitwand").join("tasks.lock");
        NO_HARD_LINKS.with(|c| c.set(true));
        TOKEN_WRITE_FAILS.with(|c| c.set(true));
        let failed = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60)).is_err();
        TOKEN_WRITE_FAILS.with(|c| c.set(false));
        let after = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60));
        NO_HARD_LINKS.with(|c| c.set(false));
        assert!(failed);
        // Nothing left to wait 30 s for: the next writer gets the lock at once.
        drop(after.unwrap());
        assert!(!lock.exists());
    }

    #[test]
    fn crash_leftovers_are_swept_once_stale() {
        let (_repo, common) = setup();
        let dir = common.join("gitwand");
        std::fs::create_dir_all(&dir).unwrap();
        let age = |p: &Path| {
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - Duration::from_secs(120))
                .unwrap()
        };
        for n in [
            "tasks.lock.old1.tmp",
            "tasks.lock.old2.claim",
            "tasks.lock.fresh.tmp",
            "other.tmp",
        ] {
            std::fs::write(dir.join(n), "x").unwrap();
        }
        age(&dir.join("tasks.lock.old1.tmp"));
        age(&dir.join("tasks.lock.old2.claim"));
        age(&dir.join("other.tmp"));
        drop(
            acquire(
                &dir.join("tasks.lock"),
                Duration::from_millis(50),
                Duration::from_secs(60),
            )
            .unwrap(),
        );
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(left, vec!["other.tmp", "tasks.lock.fresh.tmp"]);
    }

    #[test]
    fn contenders_for_a_stale_lock_hold_it_one_at_a_time() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let (_repo, common) = setup();
        let lock = common.join("gitwand").join("tasks.lock");
        std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
        std::fs::write(&lock, "1 dead").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(120))
            .unwrap();
        let inside = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let (lock, inside, most) = (lock.clone(), inside.clone(), most.clone());
                std::thread::spawn(move || {
                    let held =
                        acquire(&lock, Duration::from_secs(10), Duration::from_secs(60)).unwrap();
                    let n = inside.fetch_add(1, Ordering::SeqCst) + 1;
                    most.fetch_max(n, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(5));
                    inside.fetch_sub(1, Ordering::SeqCst);
                    drop(held);
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(most.load(Ordering::SeqCst), 1);
        assert!(!lock.exists());
    }

    #[test]
    fn put_back_adds_only_the_missing_entries() {
        let (_repo, common) = setup();
        archive(&common, Path::new("/gone/a"), true, Some("s1".into())).unwrap();
        let holders = load(&common).unwrap();
        put_back(&common, &holders).unwrap();
        assert_eq!(load(&common).unwrap(), holders);
        forget_snapshot(&common, "s1").unwrap();
        put_back(&common, &holders).unwrap();
        assert_eq!(load(&common).unwrap(), holders);
    }

    #[test]
    fn a_write_waits_for_another_process_lock() {
        let (_repo, common) = setup();
        let lock = common.join("gitwand").join("tasks.lock");
        std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
        std::fs::write(&lock, "1").unwrap();
        let held = lock.clone();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::fs::remove_file(held).unwrap();
        });
        let start = Instant::now();
        archive(&common, Path::new("/gone/a"), true, None).unwrap();
        assert!(start.elapsed() >= Duration::from_millis(150));
        release.join().unwrap();
        assert_eq!(load(&common).unwrap().len(), 1);
        assert!(!lock.exists(), "released after the write");
    }

    #[test]
    fn a_held_lock_is_busy_and_a_stale_one_is_taken_over() {
        let (_repo, common) = setup();
        let lock = common.join("gitwand").join("tasks.lock");
        std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
        std::fs::write(&lock, "1").unwrap();
        let err = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60))
            .err()
            .unwrap();
        assert!(err.contains("busy"), "{err}");
        // Older than the stale delay: its writer died.
        std::fs::File::options()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(120))
            .unwrap();
        let held = acquire(&lock, Duration::from_millis(50), Duration::from_secs(60)).unwrap();
        drop(held);
        assert!(!lock.exists());
    }

    #[test]
    fn writes_use_their_own_temp_file() {
        let (_repo, common) = setup();
        // What a fixed temp name would collide with.
        std::fs::create_dir_all(common.join("gitwand").join("tasks.json.tmp")).unwrap();
        archive(&common, Path::new("/gone/a"), true, None).unwrap();
        assert_eq!(load(&common).unwrap().len(), 1);
        let left: Vec<String> = std::fs::read_dir(common.join("gitwand"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp") && n != "tasks.json.tmp")
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn forget_and_dismiss_pr() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        dismiss_pr(&common, &all[0].id, 42).unwrap();
        assert_eq!(load(&common).unwrap()[0].dismissed_pr, Some(42));
        forget(&common, &all[0].id).unwrap();
        assert!(load(&common).unwrap().is_empty());
    }

    #[test]
    fn archiving_a_deleted_folder_finds_the_entry_stored_under_another_spelling() {
        let (repo, common) = setup();
        let real = dir(&repo, "real");
        let link = repo.sandbox.join("link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &link).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&real, &link).unwrap();
        let wt = real.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        upsert_created(&common, &wt, None).unwrap();
        let id = load(&common).unwrap()[0].id.clone();
        std::fs::remove_dir_all(&wt).unwrap();
        // The folder is gone: only the spelling is left to match on.
        archive(&common, &link.join("wt"), true, Some("snap".into())).unwrap();
        let tasks = load(&common).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, id);
        assert_eq!(tasks[0].state, TaskState::Archived);
        assert!(tasks[0].removed);
    }

    #[test]
    fn unknown_top_level_fields_survive_a_rewrite() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        let f = common.join("gitwand").join("tasks.json");
        std::fs::write(
            &f,
            r#"{"version":1,"tasks":[{"id":"t1","path":"/x","state":"active","createdAt":1}],"theme":"dark"}"#,
        )
        .unwrap();
        rename(&common, "t1", Some("N".into())).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["version"], 1);
    }

    #[test]
    fn archive_id_leaves_an_already_archived_entry_unchanged() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        std::fs::write(
            common.join("gitwand").join("tasks.json"),
            r#"{"version":1,"tasks":[{"id":"t1","path":"/x","state":"archived","createdAt":1,"archivedAt":50}]}"#,
        )
        .unwrap();
        archive_id(&common, "t1").unwrap();
        assert_eq!(load(&common).unwrap()[0].archived_at, Some(50));
    }

    #[test]
    fn unchanged_rename_and_dismiss_do_not_rewrite_the_file() {
        let (_repo, common) = setup();
        std::fs::create_dir_all(common.join("gitwand")).unwrap();
        let f = common.join("gitwand").join("tasks.json");
        // Compact on purpose: a rewrite would pretty-print it.
        let body = r#"{"version":1,"tasks":[{"id":"t1","path":"/x","name":"A","state":"active","createdAt":1,"dismissedPr":7}]}"#;
        std::fs::write(&f, body).unwrap();
        rename(&common, "t1", Some("A".into())).unwrap();
        dismiss_pr(&common, "t1", 7).unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), body);
    }

    #[test]
    fn a_deleted_path_with_dot_components_still_matches() {
        let (repo, common) = setup();
        let wt = dir(&repo, "wt");
        upsert_created(&common, &wt, None).unwrap();
        let id = load(&common).unwrap()[0].id.clone();
        std::fs::remove_dir_all(&wt).unwrap();
        // `x` exists: `x/..` is a real traversal, resolved through it.
        dir(&repo, "x");
        let odd = repo.sandbox.join("x").join("..").join(".").join("wt");
        archive(&common, &odd, true, None).unwrap();
        let tasks = load(&common).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, id);
        assert_eq!(tasks[0].state, TaskState::Archived);
    }
}
