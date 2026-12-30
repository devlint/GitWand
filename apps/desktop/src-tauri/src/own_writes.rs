//! When GitWand itself was writing commits: what `guard_moves` leaves out of
//! the commits it reports. A command that writes a commit takes an
//! `identity` (AGENTS.md, IPC), so its folder argument opens the window and
//! its end closes it: no command has to say so.

use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

/// Windows kept: those of the commands of the last few polls are enough.
const MAX: usize = 200;

struct Window {
    id: u64,
    from: u64,
    /// `None` while the command runs.
    to: Option<u64>,
}

static WINDOWS: Mutex<(u64, Vec<Window>)> = Mutex::new((0, Vec::new()));

fn windows() -> MutexGuard<'static, (u64, Vec<Window>)> {
    WINDOWS.lock().unwrap_or_else(|e| e.into_inner())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Held for as long as a command that writes commits runs.
#[derive(Debug)]
pub struct OwnWrite(u64);

impl OwnWrite {
    pub fn begin() -> Self {
        let mut w = windows();
        w.0 += 1;
        let id = w.0;
        if w.1.len() >= MAX {
            if let Some(done) = w.1.iter().position(|x| x.to.is_some()) {
                w.1.remove(done);
            }
        }
        let from = now();
        w.1.push(Window { id, from, to: None });
        OwnWrite(id)
    }
}

impl Drop for OwnWrite {
    fn drop(&mut self) {
        let to = now();
        if let Some(w) = windows().1.iter_mut().find(|w| w.id == self.0) {
            w.to = Some(to);
        }
    }
}

/// Whether the call of `command` with `payload` writes commits by GitWand. A
/// terminal and a run take the identity for the commits of their agent.
pub fn writes_commits(command: &str, payload: &serde_json::Value) -> bool {
    payload.get("identity").is_some()
        && !command.starts_with("terminal_")
        && !command.starts_with("run_")
}

/// Whether GitWand was writing at that second.
pub fn covers(second: u64) -> bool {
    windows()
        .1
        .iter()
        .any(|w| w.from <= second && w.to.is_none_or(|to| second <= to))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_window_lasts_as_long_as_its_command() {
        let own = OwnWrite::begin();
        let start = now();
        assert!(covers(start) && covers(start + 3600));
        drop(own);
        assert!(covers(start) && !covers(start + 3600));
    }

    #[test]
    fn a_command_that_takes_an_identity_writes_commits_but_an_agent_does_its_own() {
        // The page sends `null` when no identity was chosen for the project.
        assert!(writes_commits(
            "git_commit",
            &json!({"cwd": "/a", "identity": null})
        ));
        assert!(!writes_commits("git_status", &json!({"cwd": "/a"})));
        assert!(!writes_commits("terminal_open", &json!({"identity": null})));
        assert!(!writes_commits("run_start", &json!({"identity": null})));
    }
}
