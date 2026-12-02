//! `$GIT_COMMON_DIR/gitwand/tasks.json`: the v4 task registry. One entry per
//! worktree the workspace shows as a task (active), or keeps out of sight
//! (archived). Shared by every worktree of the repo, never committed.
//!
//! The file is versioned: an unknown version or an unparsable file is
//! read-only, so a newer or damaged file is never overwritten.

// Nothing calls the registry until the worktree service and the Tauri commands
// are wired in (next tasks); drop this then.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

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

#[derive(Debug)]
pub(crate) struct TaskList {
    pub readonly: bool,
    pub tasks: Vec<TaskEntry>,
}

#[derive(Deserialize)]
struct Disk {
    version: u64,
    #[serde(default)]
    tasks: Vec<TaskEntry>,
}

/// Serializes read-modify-write of the file within this process.
static LOCK: Mutex<()> = Mutex::new(());

fn file(common: &Path) -> PathBuf {
    common.join("gitwand").join("tasks.json")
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

/// The comparison key of a path, through `record_key` (and canonicalize
/// when the folder exists).
fn key(raw: &str) -> String {
    let p = Path::new(raw);
    let resolved = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    crate::worktree::record::record_key(&resolved.to_string_lossy(), cfg!(windows))
}

fn read(common: &Path) -> Result<Vec<TaskEntry>, String> {
    let path = file(common);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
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
    Ok(disk.tasks)
}

fn write(common: &Path, tasks: &[TaskEntry]) -> Result<(), String> {
    let path = file(common);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let disk = serde_json::json!({ "version": VERSION, "tasks": tasks });
    let text = serde_json::to_string_pretty(&disk).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

/// What callers read. A missing file is an empty, writable list; an
/// unparsable file or an unknown version is an `Err` (the caller falls back).
pub(crate) fn load(common: &Path) -> Result<TaskList, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read(common).map(|tasks| TaskList {
        readonly: false,
        tasks,
    })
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

/// Pure: lines the registry up with the worktrees `git` lists.
pub(crate) fn reconcile(entries: &mut Vec<TaskEntry>, listed: &[String], now: u64) {
    let listed_keys: Vec<String> = listed.iter().map(|p| key(p)).collect();
    entries.retain(|e| e.state == TaskState::Archived || listed_keys.contains(&key(&e.path)));
    let mut known: Vec<String> = entries.iter().map(|e| key(&e.path)).collect();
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

/// Read-modify-write under the lock; writes only when `f` reports a change.
/// A file that cannot be read (unknown version, corrupt) is never written.
fn mutate<T>(
    common: &Path,
    f: impl FnOnce(&mut Vec<TaskEntry>) -> Result<(bool, T), String>,
) -> Result<T, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut tasks = read(common)?;
    let (changed, out) = f(&mut tasks)?;
    if changed {
        write(common, &tasks)?;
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
        find_mut(tasks, id)?.name = name;
        Ok((true, ()))
    })
}

/// Archives the entry at `path`; creates an archived one when none exists
/// (a worktree made before the registry).
pub(crate) fn archive(
    common: &Path,
    path: &Path,
    removed: bool,
    snapshot_id: Option<String>,
) -> Result<(), String> {
    let shown = crate::worktree::hooks::display_path(path);
    let k = key(&shown);
    mutate(common, |tasks| {
        let at = now();
        match tasks.iter_mut().find(|e| key(&e.path) == k) {
            Some(e) => {
                e.state = TaskState::Archived;
                e.archived_at = Some(at);
                e.removed = removed;
                e.snapshot_id = snapshot_id;
            }
            None => tasks.push(TaskEntry {
                id: new_id(),
                path: shown,
                name: None,
                state: TaskState::Archived,
                created_at: at,
                archived_at: Some(at),
                removed,
                snapshot_id,
                dismissed_pr: None,
                extra: Default::default(),
            }),
        }
        cap_archived(tasks);
        Ok((true, ()))
    })
}

/// Hides a still-existing worktree (the user archived it).
pub(crate) fn archive_id(common: &Path, id: &str) -> Result<(), String> {
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        e.state = TaskState::Archived;
        e.archived_at = Some(now());
        cap_archived(tasks);
        Ok((true, ()))
    })
}

/// Hidden to active. A removed task has no worktree to come back to.
pub(crate) fn restore(common: &Path, id: &str) -> Result<(), String> {
    mutate(common, |tasks| {
        let e = find_mut(tasks, id)?;
        if e.removed {
            return Err("this task's worktree was removed; it cannot be restored".into());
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

pub(crate) fn dismiss_pr(common: &Path, id: &str, number: u64) -> Result<(), String> {
    mutate(common, |tasks| {
        find_mut(tasks, id)?.dismissed_pr = Some(number);
        Ok((true, ()))
    })
}

/// A worktree GitWand just created: a new active entry, replacing any at
/// that path (an archived one from an earlier life of the same folder).
pub(crate) fn upsert_created(
    common: &Path,
    path: &Path,
    name: Option<String>,
) -> Result<(), String> {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let shown = crate::worktree::hooks::display_path(&resolved);
    let k = key(&shown);
    mutate(common, |tasks| {
        tasks.retain(|e| key(&e.path) != k);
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
            .tasks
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
        let tasks = load(&common).unwrap().tasks;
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
        let tasks = load(&common).unwrap().tasks;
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
        let tasks = load(&common).unwrap().tasks;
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
        assert_eq!(load(&common).unwrap().tasks.len(), 1);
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
        let id = load(&common).unwrap().tasks[0].id.clone();
        assert!(restore(&common, &id).is_err());
        assert_eq!(load(&common).unwrap().tasks[0].state, TaskState::Archived);
    }

    #[test]
    fn restore_brings_a_hidden_task_back() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        archive_id(&common, &all[0].id).unwrap();
        restore(&common, &all[0].id).unwrap();
        let t = &load(&common).unwrap().tasks[0];
        assert_eq!(t.state, TaskState::Active);
        assert_eq!(t.archived_at, None);
    }

    #[test]
    fn forget_and_dismiss_pr() {
        let (repo, common) = setup();
        let a = dir(&repo, "a");
        let all = sync(&common, &[s(&a)]).unwrap();
        dismiss_pr(&common, &all[0].id, 42).unwrap();
        assert_eq!(load(&common).unwrap().tasks[0].dismissed_pr, Some(42));
        forget(&common, &all[0].id).unwrap();
        assert!(load(&common).unwrap().tasks.is_empty());
    }
}
