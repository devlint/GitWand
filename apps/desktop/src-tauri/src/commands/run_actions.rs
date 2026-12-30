//! Actions: a task worktree's saved run instructions, the `.gitwand/actions/*.md`
//! files, and its Bots, `.gitwand/bots/*.md`. This module reads them (never
//! follows a link, bounded size and count) and creates a Bot file (never over an
//! existing one); what a run does with the text is the frontend's business.

use std::io::{Read, Write};
use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::git::safe_repo_path;
use crate::repo_registry::RepoDir;

pub(crate) const ACTIONS_DIR: &str = ".gitwand/actions";
pub(crate) const MAX_ACTION_FILES: usize = 50;
pub(crate) const MAX_ACTION_BYTES: u64 = 32 * 1024;

pub(crate) const BOTS_DIR: &str = ".gitwand/bots";

/// A listed `.gitwand/<x>` folder: its relative path and the two sentences for
/// a link or a non-folder at that path.
struct GitwandDir {
    rel: &'static str,
    link: &'static str,
    not_folder: &'static str,
}

const ACTIONS: GitwandDir = GitwandDir {
    rel: ACTIONS_DIR,
    link: "The .gitwand/actions folder is a link: GitWand does not follow it.",
    not_folder: "The .gitwand/actions path is not a folder.",
};
const BOTS: GitwandDir = GitwandDir {
    rel: BOTS_DIR,
    link: "The .gitwand/bots folder is a link: GitWand does not follow it.",
    not_folder: "The .gitwand/bots path is not a folder.",
};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoActionFile {
    pub name: String,
    pub size: u64,
    /// Lowercase hex SHA-256 of the bytes; `Some` only with text.
    pub hash: Option<String>,
    pub text: Option<String>,
    /// "badName" | "symlink" | "unreadable" | "tooLarge" | "notText"
    pub error: Option<&'static str>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoActionListing {
    pub repo_root: String,
    pub files: Vec<RepoActionFile>,
    pub truncated: bool,
}

/// `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$`
pub(crate) fn valid_action_file_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    let b = stem.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

fn failed(name: &str, size: u64, error: &'static str) -> RepoActionFile {
    RepoActionFile {
        name: name.to_string(),
        size,
        hash: None,
        text: None,
        error: Some(error),
    }
}

#[cfg(test)]
fn read_action(cwd: &Path, name: &str, meta: &std::fs::Metadata) -> RepoActionFile {
    read_action_with(cwd, name, meta, || {})
}

#[cfg(test)]
fn read_action_with(
    cwd: &Path,
    name: &str,
    meta: &std::fs::Metadata,
    between: impl FnOnce(),
) -> RepoActionFile {
    read_file_in(cwd, ACTIONS_DIR, name, meta, between)
}

/// `between` runs after the caller's lstat (`meta`) and before the open: a test
/// seam for a swap in that window.
fn read_file_in(
    cwd: &Path,
    rel: &str,
    name: &str,
    meta: &std::fs::Metadata,
    between: impl FnOnce(),
) -> RepoActionFile {
    let len = meta.len();
    let cwd_str = cwd.to_string_lossy();
    // Validation only (containment); the open below uses the path as written.
    if safe_repo_path(&cwd_str, &format!("{rel}/{name}")).is_err() {
        return failed(name, len, "unreadable");
    }
    between();
    let path = cwd.join(rel).join(name);
    // The entry was checked with lstat a moment ago. The open must not follow
    // a link swapped in since (O_NOFOLLOW, on the un-canonicalised path), nor
    // block on a FIFO (O_NONBLOCK); then the handle must be the very file that
    // was checked (same device and inode). Off unix there is no such flag or
    // identity: the lstat-to-open window remains, narrowed by the
    // regular-file check on the handle.
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match opts.open(&path) {
        Ok(f) => f,
        #[cfg(unix)]
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return failed(name, len, "symlink"),
        Err(_) => return failed(name, len, "unreadable"),
    };
    match file.metadata() {
        Ok(m) if m.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if (m.dev(), m.ino()) != (meta.dev(), meta.ino()) {
                    return failed(name, len, "unreadable");
                }
            }
        }
        _ => return failed(name, len, "unreadable"),
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_ACTION_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return failed(name, len, "unreadable");
    }
    if bytes.len() as u64 > MAX_ACTION_BYTES {
        return failed(name, len.max(bytes.len() as u64), "tooLarge");
    }
    let size = bytes.len() as u64;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    match String::from_utf8(bytes) {
        Ok(text) => RepoActionFile {
            name: name.to_string(),
            size,
            hash: Some(hash),
            text: Some(text),
            error: None,
        },
        Err(_) => failed(name, size, "notText"),
    }
}

/// A link is checked on the path as written (`safe_repo_path` resolves links,
/// so it would never see one). `Ok(false)`: the path does not exist.
fn folder_state(path: &Path, label: &str, is_leaf: bool, dir: &GitwandDir) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Cannot read the {label} folder: {e}")),
        // H1: a link at .gitwand or at actions gives the folder-link sentence.
        Ok(m) if m.file_type().is_symlink() => Err(dir.link.to_string()),
        Ok(m) if !m.is_dir() => Err(if is_leaf {
            dir.not_folder.to_string()
        } else {
            format!("The {label} path is not a folder.")
        }),
        Ok(_) => Ok(true),
    }
}

pub(crate) fn list_actions_at(cwd: &Path) -> Result<RepoActionListing, String> {
    list_gitwand_dir_at(cwd, &ACTIONS)
}

pub(crate) fn list_bots_at(cwd: &Path) -> Result<RepoActionListing, String> {
    list_gitwand_dir_at(cwd, &BOTS)
}

fn list_gitwand_dir_at(cwd: &Path, d: &GitwandDir) -> Result<RepoActionListing, String> {
    let rel = d.rel;
    let cwd_str = cwd.to_string_lossy().into_owned();
    let repo_root = super::worktree_trust::main_worktree_root(&cwd_str)?
        .to_string_lossy()
        .into_owned();
    let empty = |repo_root: String| RepoActionListing {
        repo_root,
        files: Vec::new(),
        truncated: false,
    };
    if !folder_state(&cwd.join(".gitwand"), ".gitwand", false, d)?
        || !folder_state(&cwd.join(rel), rel, true, d)?
    {
        return Ok(empty(repo_root));
    }
    let dir = safe_repo_path(&cwd_str, rel)?;
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("Cannot read {rel}: {e}"))?;
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".md"))
        .collect();
    names.sort();
    let mut files = Vec::new();
    let mut truncated = false;
    for name in names {
        let Ok(meta) = std::fs::symlink_metadata(cwd.join(rel).join(&name)) else {
            continue;
        };
        if !meta.file_type().is_symlink() && !meta.is_file() {
            continue;
        }
        if files.len() >= MAX_ACTION_FILES {
            truncated = true;
            break;
        }
        let file = if meta.file_type().is_symlink() {
            failed(&name, 0, "symlink")
        } else if !valid_action_file_name(&name) {
            failed(&name, meta.len(), "badName")
        } else if meta.len() > MAX_ACTION_BYTES {
            failed(&name, meta.len(), "tooLarge")
        } else {
            read_file_in(cwd, rel, &name, &meta, || {})
        };
        files.push(file);
    }
    Ok(RepoActionListing {
        repo_root,
        files,
        truncated,
    })
}

/// Creates one new Bot file. `Ok(false)`: a file of that name exists, untouched.
/// The folders are checked as the listing checks them (never through a link) and
/// made when missing; the open is exclusive, so it neither overwrites nor
/// follows a link at the file's own name.
pub(crate) fn create_bot_at(cwd: &Path, name: &str, text: &str) -> Result<bool, String> {
    if !valid_action_file_name(name) {
        return Err("A Bot file name uses letters, digits, - and _, and ends in .md.".to_string());
    }
    if text.len() as u64 > MAX_ACTION_BYTES {
        return Err("A Bot file is at most 32 KiB.".to_string());
    }
    for (rel, is_leaf) in [(".gitwand", false), (BOTS_DIR, true)] {
        let path = cwd.join(rel);
        if !folder_state(&path, rel, is_leaf, &BOTS)? {
            std::fs::create_dir(&path).map_err(|e| format!("Cannot create {rel}: {e}"))?;
        }
    }
    let dir = safe_repo_path(&cwd.to_string_lossy(), BOTS_DIR)?;
    let path = dir.join(name);
    let mut file = match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(format!("Cannot create {BOTS_DIR}/{name}: {e}")),
    };
    if let Err(e) = file.write_all(text.as_bytes()) {
        drop(file);
        // Ours, made just above: a half-written Bot is not left behind.
        let _ = std::fs::remove_file(&path);
        return Err(format!("Cannot write {BOTS_DIR}/{name}: {e}"));
    }
    Ok(true)
}

/// Creates `.gitwand/bots/<name>` in a task's worktree; false when it exists.
#[tauri::command]
pub(crate) async fn run_bot_create(
    task_path: RepoDir,
    name: String,
    text: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = super::agent_runs::run_cwd(task_path.as_str())?;
        create_bot_at(&cwd, &name, &text)
    })
    .await
    .map_err(|e| format!("run_bot_create failed: {e}"))?
}

/// The `.gitwand/actions/*.md` files of a task's worktree.
#[tauri::command]
pub(crate) async fn run_actions_list(task_path: RepoDir) -> Result<RepoActionListing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = super::agent_runs::run_cwd(task_path.as_str())?;
        list_actions_at(&cwd)
    })
    .await
    .map_err(|e| format!("run_actions_list failed: {e}"))?
}

/// The `.gitwand/bots/*.md` files of a task's worktree.
#[tauri::command]
pub(crate) async fn run_bots_list(task_path: RepoDir) -> Result<RepoActionListing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = super::agent_runs::run_cwd(task_path.as_str())?;
        list_bots_at(&cwd)
    })
    .await
    .map_err(|e| format!("run_bots_list failed: {e}"))?
}

// On Unix only, like the test repository it borrows from `agent_runs`.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::commands::agent_runs::tests::commands::{repo, Repo};
    use std::fs;

    fn actions(r: &Repo) -> std::path::PathBuf {
        let d = r.task.join(ACTIONS_DIR);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn list(r: &Repo) -> RepoActionListing {
        list_actions_at(&r.task).unwrap()
    }

    #[test]
    fn lists_md_files_sorted_with_text_and_hash() {
        let r = repo("act-sorted");
        let d = actions(&r);
        fs::write(d.join("b.md"), "bee").unwrap();
        fs::write(d.join("a.md"), "hi\n").unwrap();
        let l = list(&r);
        let names: Vec<_> = l.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["a.md", "b.md"]);
        assert_eq!(l.files[0].text.as_deref(), Some("hi\n"));
        assert_eq!(l.files[0].size, 3);
        assert_eq!(
            l.files[0].hash.as_deref(),
            Some("98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4")
        );
        assert!(!l.truncated);
    }

    #[test]
    fn missing_folder_is_an_empty_list() {
        let r = repo("act-missing");
        assert!(list(&r).files.is_empty());
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        assert!(list(&r).files.is_empty());
    }

    #[test]
    fn the_main_checkout_is_refused_with_the_run_sentence() {
        let r = repo("act-main");
        let err =
            tauri::async_runtime::block_on(run_actions_list(RepoDir::opened_for_test(&r.main)))
                .unwrap_err();
        assert!(err.contains("not in the main checkout"), "{err}");
    }

    #[test]
    fn dotdot_task_path_is_refused() {
        let r = repo("act-dotdot");
        let sneaky = RepoDir::opened_for_test(&r.task.join("../main"));
        assert!(tauri::async_runtime::block_on(run_actions_list(sneaky)).is_err());
    }

    #[test]
    fn non_md_files_and_subfolders_are_skipped() {
        let r = repo("act-skip");
        let d = actions(&r);
        fs::write(d.join("ok.md"), "x").unwrap();
        fs::write(d.join("note.txt"), "x").unwrap();
        fs::write(d.join("x.MD"), "x").unwrap();
        fs::create_dir_all(d.join("sub.md")).unwrap();
        fs::create_dir_all(d.join("sub")).unwrap();
        let l = list(&r);
        assert_eq!(l.files.len(), 1);
        assert_eq!(l.files[0].name, "ok.md");
    }

    #[test]
    fn bad_names_are_listed_unread() {
        let r = repo("act-badname");
        let d = actions(&r);
        for n in ["Bad Name.md", ".hidden.md", "a.b.md", "x.MD"] {
            fs::write(d.join(n), "secret").unwrap();
        }
        let l = list(&r);
        let names: Vec<_> = l.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, [".hidden.md", "Bad Name.md", "a.b.md"]);
        for f in &l.files {
            assert_eq!(f.error, Some("badName"));
            assert!(f.text.is_none() && f.hash.is_none());
        }
    }

    #[test]
    fn a_file_over_32_kib_is_too_large_and_unread() {
        let r = repo("act-large");
        let d = actions(&r);
        fs::write(d.join("fits.md"), vec![b'a'; 32768]).unwrap();
        fs::write(d.join("big.md"), vec![b'a'; 32769]).unwrap();
        let l = list(&r);
        let big = &l.files[0];
        assert_eq!(
            (big.name.as_str(), big.error, big.size),
            ("big.md", Some("tooLarge"), 32769)
        );
        assert!(big.text.is_none() && big.hash.is_none());
        let fits = &l.files[1];
        assert_eq!(fits.error, None);
        assert_eq!(fits.text.as_ref().unwrap().len(), 32768);
    }

    #[test]
    fn invalid_utf8_is_not_text() {
        let r = repo("act-utf8");
        fs::write(actions(&r).join("bin.md"), [0xff, 0xfe, 0x00]).unwrap();
        let f = &list(&r).files[0];
        assert_eq!(f.error, Some("notText"));
        assert!(f.text.is_none() && f.hash.is_none());
    }

    #[test]
    fn crlf_is_kept_raw_and_hashed_raw() {
        let r = repo("act-crlf");
        fs::write(actions(&r).join("w.md"), "a\r\nb\r\n").unwrap();
        let f = &list(&r).files[0];
        assert_eq!(f.text.as_deref(), Some("a\r\nb\r\n"));
        assert_eq!(
            f.hash.as_deref(),
            Some(format!("{:x}", Sha256::digest(b"a\r\nb\r\n")).as_str())
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_file_is_listed_never_followed() {
        use std::os::unix::fs::symlink;
        let r = repo("act-symfile");
        let d = actions(&r);
        fs::write(d.join("real.md"), "real").unwrap();
        symlink("/etc/hosts", d.join("hosts.md")).unwrap();
        symlink(d.join("real.md"), d.join("sib.md")).unwrap();
        let l = list(&r);
        for n in ["hosts.md", "sib.md"] {
            let f = l.files.iter().find(|f| f.name == n).unwrap();
            assert_eq!(f.error, Some("symlink"));
            assert!(f.text.is_none() && f.hash.is_none());
        }
        assert_eq!(
            l.files.iter().find(|f| f.name == "real.md").unwrap().error,
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_actions_folder_is_an_error() {
        use std::os::unix::fs::symlink;
        let r = repo("act-symdir");
        // A link inside the worktree: actions -> ../docs.
        fs::create_dir_all(r.task.join("docs")).unwrap();
        fs::write(r.task.join("docs/x.md"), "x").unwrap();
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        symlink("../docs", r.task.join(ACTIONS_DIR)).unwrap();
        assert_eq!(list_actions_at(&r.task).unwrap_err(), ACTIONS.link);
        // A link outside the worktree.
        fs::remove_file(r.task.join(ACTIONS_DIR)).unwrap();
        symlink("/etc", r.task.join(ACTIONS_DIR)).unwrap();
        assert_eq!(list_actions_at(&r.task).unwrap_err(), ACTIONS.link);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_gitwand_folder_is_an_error() {
        use std::os::unix::fs::symlink;
        let r = repo("act-symgw");
        fs::create_dir_all(r.task.join("elsewhere/actions")).unwrap();
        symlink("elsewhere", r.task.join(".gitwand")).unwrap();
        assert_eq!(list_actions_at(&r.task).unwrap_err(), ACTIONS.link);
    }

    #[test]
    fn an_actions_path_that_is_a_file_is_an_error() {
        let r = repo("act-file");
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        fs::write(r.task.join(ACTIONS_DIR), "x").unwrap();
        assert_eq!(list_actions_at(&r.task).unwrap_err(), ACTIONS.not_folder);
    }

    #[test]
    fn more_than_50_files_are_truncated() {
        let r = repo("act-many");
        let d = actions(&r);
        for i in 0..51 {
            fs::write(d.join(format!("f{i:02}.md")), "x").unwrap();
        }
        let l = list(&r);
        assert_eq!(l.files.len(), 50);
        assert!(l.truncated);
        assert_eq!(l.files[0].name, "f00.md");
    }

    #[test]
    fn the_51st_file_is_not_read() {
        let r = repo("act-51st");
        let d = actions(&r);
        for i in 0..50 {
            fs::write(d.join(format!("f{i:02}.md")), "x").unwrap();
        }
        // Sorts last; if it were read it would be listed as an error or text.
        fs::write(d.join("zz.md"), vec![b'a'; 32769]).unwrap();
        let l = list(&r);
        assert_eq!(l.files.len(), 50);
        assert!(l.truncated);
        assert!(l.files.iter().all(|f| f.name != "zz.md"));
    }

    #[test]
    fn a_gitwand_path_that_is_a_file_names_gitwand() {
        let r = repo("act-gw-file");
        fs::write(r.task.join(".gitwand"), "x").unwrap();
        let err = list_actions_at(&r.task).unwrap_err();
        assert!(
            err.contains(".gitwand") && !err.contains("actions"),
            "{err}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_is_skipped_and_never_blocks() {
        let r = repo("act-fifo");
        let d = actions(&r);
        let st = std::process::Command::new("mkfifo")
            .arg(d.join("pipe.md"))
            .status()
            .unwrap();
        assert!(st.success());
        fs::write(d.join("ok.md"), "x").unwrap();
        let l = list(&r);
        assert_eq!(l.files.len(), 1);
        assert_eq!(l.files[0].name, "ok.md");
    }

    #[cfg(unix)]
    #[test]
    fn reading_a_fifo_is_refused_without_blocking() {
        let r = repo("act-fifo-read");
        let d = actions(&r);
        let fifo = d.join("pipe.md");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        // The loop would skip it; ask the open path directly, with the
        // metadata of a regular file standing in for the checked entry.
        fs::write(d.join("real.md"), "x").unwrap();
        let meta = fs::symlink_metadata(d.join("real.md")).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let cwd = r.task.clone();
        std::thread::spawn(move || {
            let _ = tx.send(read_action(&cwd, "pipe.md", &meta));
        });
        let f = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the read blocked on a FIFO");
        assert_eq!(f.error, Some("unreadable"));
        assert!(f.text.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_swapped_in_after_the_check_is_not_followed() {
        use std::os::unix::fs::symlink;
        let r = repo("act-swap-link");
        let d = actions(&r);
        fs::write(d.join("a.md"), "mine").unwrap();
        fs::write(r.task.join("secret.txt"), "secret").unwrap();
        let meta = fs::symlink_metadata(d.join("a.md")).unwrap();
        let f = read_action_with(&r.task, "a.md", &meta, || {
            fs::remove_file(d.join("a.md")).unwrap();
            symlink(r.task.join("secret.txt"), d.join("a.md")).unwrap();
        });
        assert_eq!(f.error, Some("symlink"));
        assert!(f.text.is_none() && f.hash.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_different_file_swapped_in_after_the_check_is_refused() {
        let r = repo("act-swap-file");
        let d = actions(&r);
        fs::write(d.join("a.md"), "mine").unwrap();
        let meta = fs::symlink_metadata(d.join("a.md")).unwrap();
        let f = read_action_with(&r.task, "a.md", &meta, || {
            fs::write(d.join("other"), "other").unwrap();
            fs::rename(d.join("other"), d.join("a.md")).unwrap();
        });
        assert_eq!(f.error, Some("unreadable"));
        assert!(f.text.is_none());
    }

    #[test]
    fn exactly_50_files_are_not_truncated() {
        let r = repo("act-fifty");
        let d = actions(&r);
        for i in 0..50 {
            fs::write(d.join(format!("f{i:02}.md")), "x").unwrap();
        }
        let l = list(&r);
        assert_eq!(l.files.len(), 50);
        assert!(!l.truncated);
    }

    #[test]
    fn repo_root_is_the_main_worktree_canonical_root() {
        let r = repo("act-root");
        let l = list(&r);
        let want =
            crate::commands::worktree_trust::main_worktree_root(r.task.to_str().unwrap()).unwrap();
        assert_eq!(l.repo_root, want.to_string_lossy());
        assert_eq!(Path::new(&l.repo_root), r.main.canonicalize().unwrap());
    }

    #[test]
    fn valid_names() {
        for ok in [
            "a.md",
            "A1.md",
            "a_b-c.md",
            &format!("{}.md", "a".repeat(64)),
        ] {
            assert!(valid_action_file_name(ok), "{ok}");
        }
        for bad in [
            ".md",
            "-a.md",
            "_a.md",
            "a b.md",
            "a.b.md",
            "a.MD",
            &format!("{}.md", "a".repeat(65)),
        ] {
            assert!(!valid_action_file_name(bad), "{bad}");
        }
    }

    fn bots(r: &Repo) -> std::path::PathBuf {
        let d = r.task.join(BOTS_DIR);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn bots_lists_md_files_sorted_with_text_and_hash() {
        let r = repo("bot-sorted");
        let d = bots(&r);
        fs::write(d.join("b.md"), "bee").unwrap();
        fs::write(d.join("a.md"), "hi\n").unwrap();
        let l = list_bots_at(&r.task).unwrap();
        let names: Vec<_> = l.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["a.md", "b.md"]);
        assert_eq!(l.files[0].text.as_deref(), Some("hi\n"));
        assert_eq!(
            l.files[0].hash.as_deref(),
            Some("98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4")
        );
        assert!(!l.truncated);
    }

    #[test]
    fn bots_missing_folder_is_an_empty_list() {
        let r = repo("bot-missing");
        assert!(list_bots_at(&r.task).unwrap().files.is_empty());
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        assert!(list_bots_at(&r.task).unwrap().files.is_empty());
    }

    #[test]
    fn bots_main_checkout_is_refused_with_the_run_sentence() {
        let r = repo("bot-main");
        let a = tauri::async_runtime::block_on(run_actions_list(RepoDir::opened_for_test(&r.main)))
            .unwrap_err();
        let b = tauri::async_runtime::block_on(run_bots_list(RepoDir::opened_for_test(&r.main)))
            .unwrap_err();
        assert_eq!(a, b);
        assert_eq!(
            b,
            "Background runs work in a task's own worktree, not in the main checkout."
        );
    }

    #[test]
    fn bots_file_over_32_kib_is_too_large() {
        let r = repo("bot-big");
        let d = bots(&r);
        fs::write(d.join("ok.md"), vec![b'a'; 32768]).unwrap();
        fs::write(d.join("big.md"), vec![b'a'; 32769]).unwrap();
        let l = list_bots_at(&r.task).unwrap();
        let big = l.files.iter().find(|f| f.name == "big.md").unwrap();
        let ok = l.files.iter().find(|f| f.name == "ok.md").unwrap();
        assert_eq!(big.error, Some("tooLarge"));
        assert!(big.text.is_none());
        assert!(ok.error.is_none() && ok.text.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn bots_symlinked_folder_is_an_error() {
        use std::os::unix::fs::symlink;
        let r = repo("bot-link");
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        fs::create_dir_all(r.task.join("docs")).unwrap();
        symlink("../docs", r.task.join(BOTS_DIR)).unwrap();
        assert_eq!(
            list_bots_at(&r.task).unwrap_err(),
            "The .gitwand/bots folder is a link: GitWand does not follow it."
        );
    }

    #[test]
    fn bots_path_that_is_a_file_is_an_error() {
        let r = repo("bot-file");
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        fs::write(r.task.join(BOTS_DIR), "x").unwrap();
        assert_eq!(
            list_bots_at(&r.task).unwrap_err(),
            "The .gitwand/bots path is not a folder."
        );
    }

    #[test]
    fn bots_more_than_50_files_are_truncated() {
        let r = repo("bot-many");
        let d = bots(&r);
        for i in 0..51 {
            fs::write(d.join(format!("f{i:02}.md")), "x").unwrap();
        }
        let l = list_bots_at(&r.task).unwrap();
        assert_eq!(l.files.len(), 50);
        assert!(l.truncated);
    }

    #[test]
    fn create_bot_makes_the_folders_and_never_overwrites() {
        let r = repo("bot-create");
        assert!(create_bot_at(&r.task, "fix-ci.md", "one\n").unwrap());
        assert!(!create_bot_at(&r.task, "fix-ci.md", "two\n").unwrap());
        let l = list_bots_at(&r.task).unwrap();
        assert_eq!(l.files.len(), 1);
        assert_eq!(l.files[0].text.as_deref(), Some("one\n"));
    }

    #[test]
    fn create_bot_refuses_bad_names_and_big_texts() {
        let r = repo("bot-create-bad");
        for n in ["../x.md", "a/b.md", ".md", "x.txt", "a b.md", ""] {
            assert!(create_bot_at(&r.task, n, "x").is_err(), "{n}");
        }
        assert!(create_bot_at(&r.task, "big.md", &"a".repeat(32769)).is_err());
        assert!(!r.task.join(".gitwand").exists());
    }

    #[test]
    fn create_bot_refuses_the_main_checkout() {
        let r = repo("bot-create-main");
        let err = tauri::async_runtime::block_on(run_bot_create(
            RepoDir::opened_for_test(&r.main),
            "x.md".into(),
            "x".into(),
        ))
        .unwrap_err();
        assert!(err.contains("not in the main checkout"), "{err}");
        assert!(!r.main.join(".gitwand").exists());
    }

    #[cfg(unix)]
    #[test]
    fn create_bot_never_writes_through_a_link() {
        use std::os::unix::fs::symlink;
        let r = repo("bot-create-link");
        fs::create_dir_all(r.task.join("docs")).unwrap();
        // The folder is a link.
        fs::create_dir_all(r.task.join(".gitwand")).unwrap();
        symlink("../docs", r.task.join(BOTS_DIR)).unwrap();
        assert_eq!(create_bot_at(&r.task, "x.md", "x").unwrap_err(), BOTS.link);
        fs::remove_file(r.task.join(BOTS_DIR)).unwrap();
        // The file is a dangling link: it exists, and its target is not made.
        symlink(r.task.join("docs/target.md"), bots(&r).join("x.md")).unwrap();
        assert!(!create_bot_at(&r.task, "x.md", "x").unwrap());
        assert_eq!(fs::read_dir(r.task.join("docs")).unwrap().count(), 0);
    }

    #[test]
    fn bots_and_actions_are_read_apart() {
        let r = repo("bot-apart");
        fs::write(actions(&r).join("act.md"), "a").unwrap();
        assert!(list_bots_at(&r.task).unwrap().files.is_empty());
        fs::write(bots(&r).join("bot.md"), "b").unwrap();
        let b = list_bots_at(&r.task).unwrap();
        assert_eq!(b.files.len(), 1);
        assert_eq!(b.files[0].name, "bot.md");
        assert_eq!(list(&r).files[0].name, "act.md");
    }
}
