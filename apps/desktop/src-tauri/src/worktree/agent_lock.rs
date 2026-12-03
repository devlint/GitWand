//! v4 — `git worktree lock` while an agent runs in a worktree. The reason
//! carries the pid of the GitWand instance that took the lock, so a lock
//! left by a crashed instance can be told from a live one and lifted.

use crate::worktree::guard;
use serde::Serialize;
use std::path::Path;

const PREFIX: &str = "GitWand: agent running (pid ";

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LockOutcome {
    Locked,
    Unlocked,
    AlreadyLockedByOther,
    NotLinked,
    Unchanged,
}

pub(crate) fn reason(pid: u32) -> String {
    format!("{PREFIX}{pid})")
}

/// The pid of a reason of exactly `reason()`'s shape; anything else is not ours.
pub(crate) fn parse_pid(reason: &str) -> Option<u32> {
    let digits = reason.strip_prefix(PREFIX)?.strip_suffix(')')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    let Ok(raw) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if raw <= 0 {
        return false;
    }
    // SAFETY: signal 0 only checks that the process exists.
    unsafe {
        libc::kill(raw, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

/// `OpenProcess` refused with this error: the process exists but belongs to
/// someone we may not query (like EPERM on unix), so it is alive.
#[cfg(any(windows, test))]
const ERROR_ACCESS_DENIED_CODE: u32 = 5;

/// What a failed `OpenProcess` says about the process: alive only when the
/// refusal is an access denial.
#[cfg(any(windows, test))]
fn alive_after_open_error(code: u32) -> bool {
    code == ERROR_ACCESS_DENIED_CODE
}

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: the handle is closed on every path.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return alive_after_open_error(GetLastError());
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(h);
        ok
    }
}

fn git_worktree(root: &Path, args: &[&str], path: &Path) -> Result<(), String> {
    let out = crate::git::git_cmd()
        .arg("worktree")
        .args(args)
        .arg(path)
        .current_dir(root)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// The outcome of a failed `lock` once the lock is re-read: someone else
/// holds it (or we do), or `None` when the failure has another cause.
fn lost_race(now: Option<&str>, me: u32) -> Option<LockOutcome> {
    let r = now?;
    Some(if parse_pid(r) == Some(me) {
        LockOutcome::Unchanged
    } else {
        LockOutcome::AlreadyLockedByOther
    })
}

/// Locks (`active`) or unlocks `worktree` for this process. Never touches a
/// lock somebody else took, whatever its reason.
pub(crate) fn set(root: &Path, worktree: &Path, active: bool) -> Result<LockOutcome, String> {
    let Ok(entry) = guard::listed(root, worktree) else {
        return Ok(LockOutcome::NotLinked);
    };
    let me = std::process::id();
    let mine = entry.locked.as_deref().and_then(parse_pid) == Some(me);
    if active {
        if entry.locked.is_some() {
            return Ok(if mine {
                LockOutcome::Unchanged
            } else {
                LockOutcome::AlreadyLockedByOther
            });
        }
        let r = reason(me);
        if let Err(e) = git_worktree(root, &["lock", "--reason", &r], &entry.path) {
            // Another instance may have locked between the read and the lock.
            let now = guard::listed(root, &entry.path).ok().and_then(|l| l.locked);
            return lost_race(now.as_deref(), me).ok_or(e);
        }
        Ok(LockOutcome::Locked)
    } else if mine {
        git_worktree(root, &["unlock"], &entry.path)?;
        Ok(LockOutcome::Unlocked)
    } else {
        Ok(LockOutcome::Unchanged)
    }
}

/// Whether `entry` holds the lock of a GitWand instance that is gone: the
/// reason has `reason()`'s shape, the pid is not this process's, and it is
/// not alive. Any other lock (a person's, a live instance's) is never ours
/// to lift.
fn stale(entry: &guard::Listed, me: u32) -> bool {
    entry
        .locked
        .as_deref()
        .and_then(parse_pid)
        .is_some_and(|pid| pid != me && !pid_alive(pid))
}

/// Lifts `entry`'s lock when a dead GitWand instance left it; true once
/// lifted. A lock of this very process is left to the front's watcher.
pub(crate) fn lift_if_stale(root: &Path, entry: &guard::Listed) -> bool {
    stale(entry, std::process::id()) && git_worktree(root, &["unlock"], &entry.path).is_ok()
}

/// Lifts the locks of dead GitWand instances on every linked worktree of the
/// repository, read from one `git worktree list`. Best effort.
pub(crate) fn cleanup_stale(root: &Path) {
    let Ok(all) = guard::linked(root) else {
        return;
    };
    for entry in &all {
        lift_if_stale(root, entry);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;
    use std::path::PathBuf;

    fn linked(repo: &TempRepo, name: &str) -> PathBuf {
        let p = repo.sandbox.join(name);
        repo.git(&["worktree", "add", "-b", name, p.to_str().unwrap()]);
        p.canonicalize().unwrap()
    }

    fn reason_of(repo: &TempRepo, wt: &Path) -> Option<String> {
        guard::listed(&repo.path, wt).unwrap().locked
    }

    #[test]
    fn reason_round_trips_through_parse_pid() {
        assert_eq!(reason(1234), "GitWand: agent running (pid 1234)");
        assert_eq!(parse_pid(&reason(1234)), Some(1234));
    }

    #[test]
    fn parse_pid_rejects_other_reasons() {
        for r in [
            "GitWand: agent running",
            "busy",
            "GitWand: agent running (pid x)",
            "GitWand: agent running (pid )",
            "GitWand: agent running (pid 12) ",
            "",
        ] {
            assert_eq!(parse_pid(r), None, "{r:?}");
        }
    }

    #[test]
    fn locks_an_unlocked_worktree_with_our_pid() {
        let repo = TempRepo::new();
        let wt = linked(&repo, "a");
        assert_eq!(set(&repo.path, &wt, true).unwrap(), LockOutcome::Locked);
        assert_eq!(
            reason_of(&repo, &wt).as_deref(),
            Some(reason(std::process::id()).as_str())
        );
        assert_eq!(set(&repo.path, &wt, true).unwrap(), LockOutcome::Unchanged);
    }

    #[test]
    fn never_touches_a_lock_with_another_reason() {
        let repo = TempRepo::new();
        let wt = linked(&repo, "a");
        repo.git(&["worktree", "lock", "--reason", "busy", wt.to_str().unwrap()]);
        assert_eq!(
            set(&repo.path, &wt, true).unwrap(),
            LockOutcome::AlreadyLockedByOther
        );
        assert_eq!(set(&repo.path, &wt, false).unwrap(), LockOutcome::Unchanged);
        assert_eq!(reason_of(&repo, &wt).as_deref(), Some("busy"));
    }

    #[test]
    fn unlock_only_lifts_our_own_pid() {
        let repo = TempRepo::new();
        let wt = linked(&repo, "a");
        let other = reason(std::process::id().wrapping_add(1));
        repo.git(&["worktree", "lock", "--reason", &other, wt.to_str().unwrap()]);
        assert_eq!(set(&repo.path, &wt, false).unwrap(), LockOutcome::Unchanged);
        assert_eq!(reason_of(&repo, &wt).as_deref(), Some(other.as_str()));
        repo.git(&["worktree", "unlock", wt.to_str().unwrap()]);
        set(&repo.path, &wt, true).unwrap();
        assert_eq!(set(&repo.path, &wt, false).unwrap(), LockOutcome::Unlocked);
        assert_eq!(reason_of(&repo, &wt), None);
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_lifts_a_dead_pid_lock_and_keeps_a_live_one() {
        let repo = TempRepo::new();
        let dead_wt = linked(&repo, "dead");
        let live_wt = linked(&repo, "live");
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let live = unsafe { libc::getppid() } as u32;
        repo.git(&[
            "worktree",
            "lock",
            "--reason",
            &reason(dead),
            dead_wt.to_str().unwrap(),
        ]);
        repo.git(&[
            "worktree",
            "lock",
            "--reason",
            &reason(live),
            live_wt.to_str().unwrap(),
        ]);
        cleanup_stale(&repo.path);
        assert_eq!(reason_of(&repo, &dead_wt), None);
        assert_eq!(reason_of(&repo, &live_wt), Some(reason(live)));
    }

    #[test]
    fn main_checkout_is_never_locked() {
        let repo = TempRepo::new();
        assert_eq!(
            set(&repo.path, &repo.path, true).unwrap(),
            LockOutcome::NotLinked
        );
        assert!(guard::linked(&repo.path).unwrap().is_empty());
    }

    #[test]
    fn linked_worktree_locks() {
        let repo = TempRepo::new();
        let wt = linked(&repo, "a");
        assert_eq!(set(&repo.path, &wt, true).unwrap(), LockOutcome::Locked);
    }

    #[test]
    fn an_access_denied_process_is_alive() {
        assert!(alive_after_open_error(ERROR_ACCESS_DENIED_CODE));
        // ERROR_INVALID_PARAMETER: no such process.
        assert!(!alive_after_open_error(87));
    }

    #[test]
    fn our_own_and_foreign_locks_are_never_stale() {
        let me = std::process::id();
        let at = |locked: Option<String>| guard::Listed {
            path: PathBuf::from("/x"),
            branch: None,
            locked,
        };
        assert!(!stale(&at(Some(reason(me))), me));
        assert!(!stale(&at(Some("busy".into())), me));
        assert!(!stale(&at(Some(String::new())), me));
        assert!(!stale(&at(None), me));
    }

    #[test]
    fn a_lost_lock_race_maps_to_the_holder() {
        let me = std::process::id();
        assert_eq!(
            lost_race(Some("busy"), me),
            Some(LockOutcome::AlreadyLockedByOther)
        );
        assert_eq!(
            lost_race(Some(""), me),
            Some(LockOutcome::AlreadyLockedByOther)
        );
        assert_eq!(
            lost_race(Some(&reason(me.wrapping_add(1))), me),
            Some(LockOutcome::AlreadyLockedByOther)
        );
        assert_eq!(
            lost_race(Some(&reason(me)), me),
            Some(LockOutcome::Unchanged)
        );
        assert_eq!(lost_race(None, me), None);
    }
}
