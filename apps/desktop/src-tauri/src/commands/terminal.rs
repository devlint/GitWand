//! Terminal PTY intégré : spawn de shells interactifs dans des PTY,
//! streaming d'output vers le frontend via `tauri::ipc::Channel`.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;

use super::identity::CommitIdentity;
use crate::git::safe_repo_path;
use crate::page::Page;
use crate::repo_registry::RepoDir;
use crate::types::CLAUDE_AUTH_OVERRIDE_ENV;

/// What a live session's leader runs on: a PTY (a terminal), or three pipes
/// (a background run, whose stdin takes stream-json messages only).
enum SessionIo {
    Pty {
        /// Master PTY wrapped in Arc<Mutex> so terminal_resize can clone the Arc,
        /// release the global sessions lock, then call .resize() outside the lock —
        /// preventing the resize ioctl from blocking concurrent terminal_write calls
        /// for all other sessions (fix for the mutex-held-across-ioctl bug).
        master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
        /// Writer wrappé dans son propre Arc<Mutex> pour découpler les I/O du verrou du registre.
        writer: Arc<Mutex<Box<dyn Write + Send>>>,
        child: Box<dyn portable_pty::Child + Send + Sync>,
    },
    Pipe {
        /// Shared so `run_send` can write outside the registry lock.
        stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
        /// `None` between the turns of a per-turn session.
        child: Option<std::process::Child>,
        /// Set for a program that runs one process per turn (Codex).
        turns: Option<PerTurn>,
    },
}

/// How a pipe session's stdin is used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StdinMode {
    /// Stays open for follow-up lines (Claude).
    KeepOpen,
    /// The first write is the whole prompt, then EOF (Codex).
    CloseAfterFirst,
}

/// What a line watcher asks the session to do.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WatchAction {
    None,
    /// Deliver `marker`, then kill this turn's process tree. The session stays.
    StopTurn {
        marker: String,
    },
}

/// Reads one turn's stdout lines (agent-specific, built by `agent_runs`).
pub(crate) trait LineWatch: Send {
    fn line(&mut self, line: &str) -> WatchAction;
    /// The agent's thread id, once the stream named it.
    fn thread_id(&self) -> Option<String>;
    /// Lines to add to the turn's output once its process is gone, with its exit
    /// code (`None` when unknown). Only per-turn sessions (`PipeSpec::turns`)
    /// call it, and not when GitWand stopped the session. The lines come before
    /// `gitwand/turn-exit` (or the session's exit). A line is capped at
    /// `RUN_LINE_CAP`; `\n` is added.
    fn finish(&mut self, _code: Option<i32>) -> Vec<String> {
        Vec::new()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TurnPhase {
    /// A process is running.
    Running,
    /// The reader is closing a turn: the process is gone, the marker is not yet out.
    Finishing,
    /// Between turns: the session waits for `start_next_turn`.
    Idle,
}

type NextCommand = Arc<dyn Fn(&str) -> std::process::Command + Send + Sync>;
type NextWatch = Arc<dyn Fn(Option<String>) -> Box<dyn LineWatch> + Send + Sync>;

/// A session whose program runs one process per turn.
pub(crate) struct PerTurn {
    thread_id: Option<String>,
    /// The command of the next turn, for this thread id.
    next: NextCommand,
    /// A fresh watcher for each turn.
    watch: NextWatch,
    /// Shared with the turn's reader thread.
    phase: Arc<Mutex<TurnPhase>>,
    /// Set from `PipeSpec::stdout_private`, for every later turn.
    stdout_private: bool,
    /// Set from `PipeSpec::identity`, for every later turn.
    identity: Option<CommitIdentity>,
}

impl PerTurn {
    pub(crate) fn new(thread_id: Option<String>, next: NextCommand, watch: NextWatch) -> Self {
        PerTurn {
            identity: None,
            thread_id,
            next,
            watch,
            phase: Arc::new(Mutex::new(TurnPhase::Running)),
            stdout_private: false,
        }
    }
}

fn lock_phase(p: &Mutex<TurnPhase>) -> std::sync::MutexGuard<'_, TurnPhase> {
    p.lock().unwrap_or_else(|e| e.into_inner())
}

/// Une session vivante (PTY ou pipes). Le thread lecteur est détaché ; il sort sur EOF.
struct SessionHandle {
    io: SessionIo,
    /// The session's working directory, canonical: what a worktree's
    /// processes are matched by.
    cwd: PathBuf,
    /// The leader's pid, which is also its session id on Unix.
    leader: Option<u32>,
    /// How many Esc end its turn before it is closed (`escapes_to_end_turn`).
    escapes: usize,
    /// Windows: the Job Object the session's tree runs in.
    #[cfg(windows)]
    job: Option<Arc<job::Job>>,
}

impl SessionHandle {
    fn pid(&self) -> Option<u32> {
        match &self.io {
            SessionIo::Pty { child, .. } => child.process_id(),
            SessionIo::Pipe { child, .. } => child.as_ref().map(|c| c.id()),
        }
    }

    /// Reaps the leader if it exited, so a zombie does not keep its group alive.
    fn try_reap(&mut self) {
        match &mut self.io {
            SessionIo::Pty { child, .. } => {
                let _ = child.try_wait();
            }
            SessionIo::Pipe { child, .. } => {
                if let Some(child) = child {
                    let _ = child.try_wait();
                }
            }
        }
    }

    fn still_running(&mut self) -> bool {
        match &mut self.io {
            SessionIo::Pty { child, .. } => matches!(child.try_wait(), Ok(None)),
            SessionIo::Pipe { child, .. } => child
                .as_mut()
                .is_some_and(|c| matches!(c.try_wait(), Ok(None))),
        }
    }

    #[cfg_attr(unix, allow(dead_code))]
    fn kill_leader(&mut self) {
        match &mut self.io {
            SessionIo::Pty { child, .. } => {
                let _ = child.kill();
            }
            SessionIo::Pipe { child, .. } => {
                if let Some(child) = child {
                    let _ = child.kill();
                }
            }
        }
    }

    /// The leader's exit code, waiting at most 2 s (see `exit_code`).
    fn exit_code(&mut self) -> Option<i32> {
        match &mut self.io {
            SessionIo::Pty { child, .. } => exit_code(&mut **child),
            SessionIo::Pipe { child, .. } => child.as_mut().and_then(wait_pipe_code),
        }
    }

    /// Whether an interactive shell waits for a command: it is itself in its
    /// terminal's foreground. A shell replaced by a program (`exec`) looks the
    /// same. Windows cannot tell: never.
    fn at_its_prompt(&self) -> bool {
        #[cfg(unix)]
        if let (SessionIo::Pty { master, .. }, Some(leader)) = (&self.io, self.leader) {
            // Called on the main thread: a resize that holds it is not waited
            // for, and the shell then counts as busy.
            let master = match master.try_lock() {
                Ok(m) => m,
                Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => return false,
            };
            return master.process_group_leader() == Some(leader as libc::pid_t);
        }
        false
    }

    /// The terminal's foreground process group (a PTY only).
    #[cfg(unix)]
    fn foreground_group(&self) -> Option<libc::pid_t> {
        match &self.io {
            SessionIo::Pty { master, .. } => {
                master.lock().ok().and_then(|m| m.process_group_leader())
            }
            SessionIo::Pipe { .. } => None,
        }
    }
}

fn sessions() -> &'static Mutex<HashMap<u64, SessionHandle>> {
    static S: OnceLock<Mutex<HashMap<u64, SessionHandle>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Verrouille le registre global de sessions en gérant proprement le poison.
fn lock_sessions() -> std::sync::MutexGuard<'static, HashMap<u64, SessionHandle>> {
    sessions().lock().unwrap_or_else(|e| e.into_inner())
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Every session GitWand spawned, as (leader pid = session id, canonical
/// cwd), kept after the session ends: a background job an interactive shell
/// left behind keeps that session id, and stopping a worktree must still
/// recognise it as GitWand's (spec §8: "GitWand records its session id").
/// Bounded: the oldest entries go first.
const SPAWNED_CAP: usize = 256;

fn spawned() -> &'static Mutex<std::collections::VecDeque<(u32, PathBuf)>> {
    static S: OnceLock<Mutex<std::collections::VecDeque<(u32, PathBuf)>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(std::collections::VecDeque::new()))
}

fn record_spawned(sid: u32, cwd: &std::path::Path) {
    let mut list = spawned().lock().unwrap_or_else(|e| e.into_inner());
    if list.len() >= SPAWNED_CAP {
        list.pop_front();
    }
    list.push_back((sid, cwd.to_path_buf()));
}

/// The session ids of every session GitWand spawned in `root` or under it,
/// ended or not.
pub(crate) fn recorded_sessions_under(root: &std::path::Path) -> std::collections::HashSet<u32> {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    spawned()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(_, cwd)| cwd.starts_with(&root))
        .map(|(sid, _)| *sid)
        .collect()
}

/// Résout le shell à lancer : override explicite, sinon $SHELL (Unix) /
/// %ComSpec% ou powershell (Windows).
///
/// Fix 2 — Shell path validation: a relative path with directory components
/// (e.g. `../../bin/evil`) could otherwise reach `CommandBuilder` verbatim.
/// We accept:
///   - bare names like `"zsh"` or `"bash"` (no path separator)
///   - absolute paths like `"/bin/zsh"` or `"C:\\Windows\\System32\\cmd.exe"`
///
/// We reject (fall back to default) any path that contains a separator
/// but is not absolute, to prevent directory-traversal attacks via settings.
fn resolve_shell(shell: &Option<String>) -> String {
    fn default_shell() -> String {
        #[cfg(windows)]
        {
            std::env::var("ComSpec").unwrap_or_else(|_| "powershell.exe".to_string())
        }
        #[cfg(not(windows))]
        {
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
        }
    }

    if let Some(s) = shell {
        let shell = s.trim();
        if !shell.is_empty() {
            let p = std::path::Path::new(shell);
            // Reject relative paths that have directory components (e.g. "../../evil").
            // Bare names (no separator) and absolute paths are both acceptable.
            if p.components().count() > 1 && !p.is_absolute() {
                return default_shell();
            }
            return shell.to_string();
        }
    }
    default_shell()
}

/// Login-shell flag for the resolved shell, if it supports one.
///
/// `-l` is **not** universal: it is correct for the POSIX family
/// (bash/zsh/sh/dash/ksh/fish/tcsh/csh), but other shells (nushell,
/// powershell, xonsh, elvish…) reject it with `unknown option '-l'`,
/// which kills the PTY immediately. For anything we don't recognise we
/// skip the flag — the shell still launches, just not as a login shell.
#[cfg(not(windows))]
fn login_flag(shell_path: &str) -> Option<&'static str> {
    let name = std::path::Path::new(shell_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match name.as_str() {
        "bash" | "zsh" | "sh" | "dash" | "ksh" | "fish" | "tcsh" | "csh" => Some("-l"),
        _ => None,
    }
}

/// The program, arguments and extra environment that run `command` through
/// the user's shell (spec §4): `$SHELL [-l] -c <command>` on Unix,
/// `cmd /D /C` on Windows. Shared by PTY sessions and the captured `url` hook.
pub(crate) fn shell_invocation(
    shell: &Option<String>,
    command: &str,
) -> (String, Vec<String>, Vec<(String, String)>) {
    #[cfg(windows)]
    {
        let _ = shell;
        cmd_invocation(command)
    }
    #[cfg(not(windows))]
    {
        let program = resolve_shell(shell);
        let mut args = Vec::new();
        if let Some(flag) = login_flag(&program) {
            args.push(flag.to_string());
        }
        args.push("-c".to_string());
        args.push(command.to_string());
        (program, args, Vec::new())
    }
}

/// `cmd.exe` cannot be handed a command line as one argument: both std and
/// portable-pty quote it MSVCRT-style (`"` → `\"`), which cmd does not
/// understand. The command travels in an environment variable instead, and
/// the only argument is `%GITWAND_HOOK_COMMAND%` (no space, no quote, passed
/// as is). cmd expands it once, then parses the result as if typed.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn cmd_invocation(command: &str) -> (String, Vec<String>, Vec<(String, String)>) {
    (
        "cmd".to_string(),
        vec![
            "/D".to_string(),
            "/C".to_string(),
            "%GITWAND_HOOK_COMMAND%".to_string(),
        ],
        vec![("GITWAND_HOOK_COMMAND".to_string(), command.to_string())],
    )
}

/// The only environment variables a caller may add to a session (spec §10.2).
/// Anything else is refused: an added variable can then never bring back a
/// secret `CLAUDE_AUTH_OVERRIDE_ENV` stripped.
pub(crate) const WORKTREE_ENV_ALLOWLIST: [&str; 5] = [
    "GITWAND_WORKTREE_NAME",
    "GITWAND_WORKTREE_PATH",
    "GITWAND_WORKTREE_BRANCH",
    "GITWAND_WORKTREE_BASE",
    "GITWAND_REPO_ROOT",
];

/// What a session runs.
pub(crate) enum SpawnKind {
    /// An interactive shell: the override, or the user's default shell.
    Shell(Option<String>),
    /// A first-class agent CLI (`claude`, `codex`, …), resolved by name, and
    /// the arguments that continue a conversation (`resume_args`), if any.
    Agent(String, Vec<String>),
    /// A command line run by the user's shell (`$SHELL [-l] -c`, `cmd /C`).
    /// Rust-internal: no IPC command takes one, so that repository commands
    /// only run through the hook trust gate (`assert_hooks_trusted`).
    Command {
        command: String,
        shell: Option<String>,
    },
}

pub(crate) struct SpawnSpec {
    /// Already validated and canonical (`safe_repo_path`).
    pub cwd: PathBuf,
    /// `cwd` as the page spelled it, which `terminal_list` answers: the page
    /// compares it with its own paths. `None`: `cwd`.
    pub shown: Option<String>,
    /// Who the commits of a guarded agent tab are by. Any other tab gets
    /// nothing: git's config names its committer.
    pub identity: Option<CommitIdentity>,
    pub kind: SpawnKind,
    /// Checked against `WORKTREE_ENV_ALLOWLIST`.
    pub env: HashMap<String, String>,
    /// An agent of a workspace task: it starts with the task's guardrails, or
    /// not at all.
    pub guarded: bool,
    pub cols: u16,
    pub rows: u16,
}

/// What `terminal_open` (and `terminal_attach`) streams on its one channel:
/// for an attach, first one `Replay` of the session's buffer; then output
/// chunks, then one `Exit`, last. One channel, because Tauri only orders
/// messages within a channel (a large payload is fetched, a small one
/// evaluated directly): an
/// exit on a second channel could overtake the last chunk. `code` is `None`
/// when GitWand closed the session, or the status could not be read.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TerminalEvent {
    Chunk {
        data: String,
    },
    /// The session's buffer, sent once by an attach, before any live chunk.
    Replay {
        data: String,
    },
    Exit {
        code: Option<i32>,
        /// GitWand stopped the session after this many seconds, its limit
        /// (`limit_session`).
        #[serde(rename = "timedOutAfter", skip_serializing_if = "Option::is_none")]
        timed_out_after: Option<u64>,
    },
}

/// One ordered consumer of a session's events; returns false once gone.
pub(crate) type EventSink = Box<dyn FnMut(TerminalEvent) -> bool + Send>;

/// Test helper: one sink from a chunk callback and an exit callback. A
/// replay goes to `on_chunk`, like output.
#[cfg(all(test, unix))]
pub(crate) fn split_sink(
    mut on_chunk: impl FnMut(String) -> bool + Send + 'static,
    on_exit: impl FnOnce(Option<i32>) + Send + 'static,
) -> EventSink {
    let mut on_exit = Some(on_exit);
    Box::new(move |event| match event {
        TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => on_chunk(data),
        TerminalEvent::Exit { code, .. } => {
            if let Some(f) = on_exit.take() {
                f(code);
            }
            true
        }
    })
}

/// How much output a session keeps for a page that attaches later (a
/// reload): enough to rebuild a scrollback, small enough for one IPC message.
pub(crate) const REPLAY_CAP: usize = 1 << 20;
/// A trim looks this far for a line start, so a replay rarely starts mid-line.
pub(crate) const TRIM_LINE_WINDOW: usize = 4096;
/// Sessions that ended with no page attached, kept for the next page: at
/// most this many…
pub(crate) const ENDED_MAX: usize = 16;
/// …each for at most this long.
pub(crate) const ENDED_TTL: Duration = Duration::from_secs(600);

/// The last `REPLAY_CAP` bytes of a session's output, always valid UTF-8.
/// A trim only moves `start`; the dead prefix is dropped once it is as big as
/// the cap, so a busy session does not copy 1 MiB for every chunk.
#[derive(Default)]
pub(crate) struct ReplayBuffer {
    buf: String,
    start: usize,
    /// The private modes in force where the kept text starts.
    modes: ModeTracker,
}

/// The private modes (`CSI ? Pm h` / `l`) the frontend emulator implements
/// (`setPrivateModes` in src/utils/vt/emulator.ts) that do not start in the
/// state they are in.
const DEFAULT_ON: [u16; 2] = [7, 25];
/// The on/off ones, in the order a replay prefix sets them.
const FLAG_MODES: [u16; 8] = [1, 6, 7, 25, 1004, 1006, 2004, 2026];
/// The emulator keeps at most this many params per sequence.
const MODE_MAX_PARAMS: usize = 32;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum ModeScan {
    #[default]
    Ground,
    Esc,
    EscIntermediate,
    Csi,
    /// DCS / SOS / PM / APC: the emulator ignores what they hold.
    Str,
    StrEsc,
    /// In a string, after 0xC2: a 0x9C next is U+009C, the C1 string terminator.
    StrC2,
}

/// Follows the private modes over the output a trim drops, so a replay that
/// lost the sequence setting one (bracketed paste, the alternate screen, mouse
/// reporting…) can start by setting it again. Not a VT parser: just enough
/// state to see those sequences where the emulator acts on them, across any
/// split. Mirrored in dev-terminal-sessions.mjs.
#[derive(Clone, Debug)]
pub(crate) struct ModeTracker {
    scan: ModeScan,
    /// 0: no prefix, 1: `?`, 2: any other (the emulator ignores those).
    prefix: u8,
    /// CSI intermediates. 0: none, 1: just `!` (DECSTR), 2: any other.
    inter: u8,
    params: Vec<Option<u16>>,
    cur: Option<u16>,
    /// The mode that entered the alternate screen (47, 1047, 1049), or 0.
    alt: u16,
    /// The mouse tracking mode (9, 1000, 1002, 1003), or 0.
    mouse: u16,
    flags: [bool; FLAG_MODES.len()],
}

impl Default for ModeTracker {
    fn default() -> Self {
        ModeTracker {
            scan: ModeScan::Ground,
            prefix: 0,
            inter: 0,
            params: Vec::new(),
            cur: None,
            alt: 0,
            mouse: 0,
            flags: FLAG_MODES.map(|m| DEFAULT_ON.contains(&m)),
        }
    }
}

impl ModeTracker {
    pub(crate) fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.byte(b);
        }
    }

    fn byte(&mut self, b: u8) {
        use ModeScan::*;
        self.scan = match self.scan {
            Ground => {
                if b == 0x1b {
                    Esc
                } else {
                    Ground
                }
            }
            Esc => match b {
                0x18 | 0x1a => Ground,
                b'[' => {
                    self.params.clear();
                    self.cur = None;
                    self.prefix = 0;
                    self.inter = 0;
                    Csi
                }
                b'P' | b'X' | b'^' | b'_' => Str,
                b'c' => {
                    *self = ModeTracker::default();
                    Ground
                }
                // ESC itself and the other C0 controls leave the escape open.
                0x00..=0x1f => Esc,
                0x20..=0x2f => EscIntermediate,
                _ => Ground,
            },
            EscIntermediate => match b {
                0x20..=0x2f => EscIntermediate,
                _ => Ground,
            },
            Csi => match b {
                b'0'..=b'9' => {
                    let v = u32::from(self.cur.unwrap_or(0)) * 10 + u32::from(b - b'0');
                    self.cur = Some(v.min(0xffff) as u16);
                    Csi
                }
                b';' | b':' => {
                    if self.params.len() < MODE_MAX_PARAMS {
                        self.params.push(self.cur);
                    }
                    self.cur = None;
                    Csi
                }
                0x3c..=0x3f => {
                    if self.params.is_empty() && self.cur.is_none() {
                        self.prefix = if self.prefix == 0 && b == b'?' { 1 } else { 2 };
                    }
                    Csi
                }
                0x40..=0x7e => {
                    if (self.cur.is_some() || !self.params.is_empty())
                        && self.params.len() < MODE_MAX_PARAMS
                    {
                        self.params.push(self.cur);
                    }
                    if self.prefix == 1 && (b == b'h' || b == b'l') {
                        for m in std::mem::take(&mut self.params).into_iter().flatten() {
                            self.set(m, b == b'h');
                        }
                    } else if self.prefix == 0 && self.inter == 1 && b == b'p' {
                        // DECSTR: the tracked modes the emulator's `softReset` resets.
                        for (m, on) in [(1, false), (6, false), (7, true), (25, true)] {
                            self.set(m, on);
                        }
                    }
                    Ground
                }
                0x1b => Esc,
                0x20..=0x2f => {
                    self.inter = if self.inter == 0 && b == b'!' { 1 } else { 2 };
                    Csi
                }
                0x00..=0x2f => Csi,
                _ => Ground,
            },
            // The emulator reads decoded text: U+009C reaches it only as
            // UTF-8 (C2 9C); a lone 0x9C byte was decoded as U+FFFD.
            Str | StrC2 => match b {
                0x1b => StrEsc,
                0x07 => Ground,
                0x9c if self.scan == StrC2 => Ground,
                0xc2 => StrC2,
                _ => Str,
            },
            StrEsc => {
                if b == b'\\' {
                    Ground
                } else {
                    Str
                }
            }
        };
    }

    fn set(&mut self, mode: u16, on: bool) {
        match mode {
            9 | 1000 | 1002 | 1003 => self.mouse = if on { mode } else { 0 },
            47 | 1047 | 1049 => {
                if !on {
                    self.alt = 0;
                } else if self.alt == 0 {
                    self.alt = mode;
                }
            }
            _ => {
                if let Some(i) = FLAG_MODES.iter().position(|&m| m == mode) {
                    self.flags[i] = on;
                }
            }
        }
    }

    /// The sequences that put a fresh emulator in these modes: the alternate
    /// screen, the mouse mode, then each flag not in its default state.
    pub(crate) fn prefix(&self) -> String {
        let mut out = String::new();
        for m in [self.alt, self.mouse] {
            if m != 0 {
                out.push_str(&format!("\x1b[?{m}h"));
            }
        }
        for (i, &m) in FLAG_MODES.iter().enumerate() {
            if self.flags[i] != DEFAULT_ON.contains(&m) {
                let end = if self.flags[i] { 'h' } else { 'l' };
                out.push_str(&format!("\x1b[?{m}{end}"));
            }
        }
        out
    }
}

impl ReplayBuffer {
    pub(crate) fn push(&mut self, s: &str) {
        self.buf.push_str(s);
        if self.buf.len() - self.start <= REPLAY_CAP {
            return;
        }
        let mut cut = self.buf.len() - REPLAY_CAP;
        while !self.buf.is_char_boundary(cut) {
            cut += 1;
        }
        let bytes = self.buf.as_bytes();
        if bytes[cut - 1] != b'\n' {
            let window_end = (cut + TRIM_LINE_WINDOW).min(bytes.len());
            let window = &bytes[cut..window_end];
            if let Some(nl) = window.iter().position(|&b| b == b'\n') {
                // `\n` is one byte: what follows it is a char boundary.
                cut += nl + 1;
            } else if let Some(esc) = window.iter().position(|&b| b == 0x1b) {
                // No line start: a sequence start, so the replay does not
                // open mid-sequence. ESC is one byte, a char boundary.
                cut += esc;
            }
        }
        self.modes.feed(&self.buf.as_bytes()[self.start..cut]);
        self.start = cut;
        if self.start >= REPLAY_CAP {
            self.buf.drain(..self.start);
            self.start = 0;
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.buf[self.start..]
    }

    /// What an attach sends: the modes the trimmed output had set, then the
    /// kept text.
    pub(crate) fn replay(&self) -> String {
        let mut out = self.modes.prefix();
        out.push_str(self.as_str());
        out
    }

    /// Drops the trimmed prefix and the spare capacity: an ended session's
    /// buffer no longer grows, and may wait 10 minutes for an attach.
    pub(crate) fn compact(&mut self) {
        self.buf.drain(..self.start);
        self.start = 0;
        self.buf.shrink_to_fit();
    }
}

/// Pure: given ended (id, ended_at) oldest first, the ids to drop at `now`:
/// those past `ENDED_TTL`, then the oldest beyond `ENDED_MAX`.
pub(crate) fn prune_ended(ended: &[(u64, Instant)], now: Instant) -> Vec<u64> {
    let (expired, kept): (Vec<_>, Vec<_>) = ended
        .iter()
        .partition(|(_, at)| now.saturating_duration_since(*at) >= ENDED_TTL);
    let excess = kept.len().saturating_sub(ENDED_MAX);
    expired
        .into_iter()
        .chain(kept.into_iter().take(excess))
        .map(|(id, _)| id)
        .collect()
}

/// What a page learns about a session it may attach to.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: u64,
    pub cwd: String,
    /// `"shell"`, the agent's name, or `"command"` (run-hook sessions).
    pub kind: String,
    pub alive: bool,
    pub exit_code: Option<i32>,
    pub cols: u16,
    pub rows: u16,
}

/// A session's output, shared by its reader thread and attaches. Its lock
/// orders the buffer, the live stream and the exit, so an attach sees each
/// chunk exactly once: in its replay, or live.
struct SessionOutput {
    buffer: ReplayBuffer,
    sink: Option<EventSink>,
    /// Set once the session ended (`Some(code)`).
    exit: Option<Option<i32>>,
    /// The limit, in seconds, it was stopped for passing.
    limit_passed: Option<u64>,
}

impl SessionOutput {
    /// It may have ended by itself just as its limit passed: then it has a code.
    fn timed_out_after(&self) -> Option<u64> {
        match self.exit {
            Some(None) => self.limit_passed,
            _ => None,
        }
    }
}

/// A session as the pages see it. It lives from the spawn until its exit
/// reaches a sink, it is attached after its exit, it is closed, or it is
/// pruned — so it can outlive its PTY (`sessions()`), which goes at EOF.
struct SessionRecord {
    /// For the pages only (`SpawnSpec::shown`); `SessionHandle` has the real one.
    cwd: String,
    kind: String,
    /// The last (cols, rows) the PTY was given.
    size: Mutex<(u16, u16)>,
    output: Mutex<SessionOutput>,
}

impl SessionRecord {
    fn output(&self) -> std::sync::MutexGuard<'_, SessionOutput> {
        self.output.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Lock order: a record's `output`, then the registry; never the reverse.
#[derive(Default)]
struct Registry {
    records: HashMap<u64, Arc<SessionRecord>>,
    /// The last page that listed the sessions (`terminal_list`). It lists them
    /// once, on load: it never sees a session added later for another page.
    listed_by: Option<Page>,
    /// Records whose session ended with no page attached, oldest first.
    ended: Vec<(u64, Instant)>,
    /// GitWand is quitting: nothing starts any more.
    closing: bool,
}

/// A session whose page was reloaded before it was added.
const PAGE_GONE: &str = "the page that asked for this session was reloaded";

impl Registry {
    /// Whether a page would find a session `page` asked for: `page` itself, or
    /// the one that replaced it, unless it has already listed the sessions.
    fn would_be_found(&self, page: Option<&Page>) -> bool {
        if self.closing {
            return false;
        }
        page.is_none_or(Page::is_current) || !self.listed_by.as_ref().is_some_and(Page::is_current)
    }

    /// Adds a session `page` asked for, or answers false: no page would find
    /// it, and its program would run with no tab. Without its page it is added
    /// with no sink, as `detach_all` leaves the others.
    ///
    /// The registry's lock is the one `detach_all` takes after
    /// `page::replaced`: it finds this session, or the page is gone here.
    fn add(&mut self, id: u64, record: &Arc<SessionRecord>, page: Option<&Page>) -> bool {
        if !self.would_be_found(page) {
            return false;
        }
        if !page.is_none_or(Page::is_current) {
            // Not in the registry yet, so nobody else holds this lock.
            record.output().sink = None;
        }
        self.records.insert(id, Arc::clone(record));
        true
    }

    fn remove(&mut self, id: u64) -> Option<Arc<SessionRecord>> {
        self.ended.retain(|(e, _)| *e != id);
        self.records.remove(&id)
    }

    fn prune(&mut self, now: Instant) {
        for id in prune_ended(&self.ended, now) {
            self.remove(id);
        }
    }

    fn mark_ended(&mut self, id: u64, now: Instant) {
        self.ended.push((id, now));
        self.prune(now);
    }
}

fn lock_registry() -> std::sync::MutexGuard<'static, Registry> {
    static R: OnceLock<Mutex<Registry>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(Registry::default()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn find_record(id: u64) -> Option<Arc<SessionRecord>> {
    lock_registry().records.get(&id).cloned()
}

/// Whether session `id` still runs; `None` when it is not (or no longer) known.
pub(crate) fn session_is_live(id: u64) -> Option<bool> {
    find_record(id).map(|r| r.output().exit.is_none())
}

/// Adds a chunk to the session's buffer and sends it to its sink, if any. A
/// failed send drops the sink; the reader goes on, so the program never
/// blocks on a full PTY.
fn deliver_chunk(record: &SessionRecord, data: String) {
    let mut out = record.output();
    out.buffer.push(&data);
    if let Some(sink) = out.sink.as_mut() {
        if !sink(TerminalEvent::Chunk { data }) {
            out.sink = None;
        }
    }
}

/// The session ended. Under the output lock, so an attach either comes
/// before (its sink gets the exit here) or after (it finds `exit` set). With
/// no sink to take it, a record GitWand did not close waits in `ended`.
/// Once: the end of a session past its limit is not waited for
/// (`limit_session`), and may still come.
fn deliver_exit(id: u64, record: &Arc<SessionRecord>, code: Option<i32>) {
    let mut out = record.output();
    if out.exit.is_some() {
        return;
    }
    #[cfg(test)]
    exit_deliveries::count(id);
    out.exit = Some(code);
    let timed_out_after = out.timed_out_after();
    out.buffer.compact();
    let mut registry = lock_registry();
    let registered = registry.records.contains_key(&id);
    if let Some(mut sink) = out.sink.take() {
        // Gone from the list before the exit is seen.
        registry.remove(id);
        if sink(TerminalEvent::Exit {
            code,
            timed_out_after,
        }) || !registered
        {
            return;
        }
        registry.records.insert(id, Arc::clone(record));
    } else if !registered {
        return;
    }
    registry.mark_ended(id, Instant::now());
}

/// Tests only: how many times a session's exit was delivered (it must be one).
#[cfg(test)]
pub(crate) mod exit_deliveries {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn map() -> &'static Mutex<HashMap<u64, u32>> {
        static M: OnceLock<Mutex<HashMap<u64, u32>>> = OnceLock::new();
        M.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(crate) fn count(id: u64) {
        *map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id)
            .or_insert(0) += 1;
    }

    pub(crate) fn of(id: u64) -> u32 {
        map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .copied()
            .unwrap_or(0)
    }
}

/// The record `id`, once the ended ones past their time are pruned: an
/// expired session is gone even if no list ran since it expired.
fn attachable(registry: &mut Registry, id: u64, now: Instant) -> Option<Arc<SessionRecord>> {
    registry.prune(now);
    registry.records.get(&id).cloned()
}

/// Gives the session's output to `sink`: its buffer as one `Replay`, then
/// either its exit (and the record goes) or the live stream, replacing any
/// previous sink (the last page wins).
pub(crate) fn attach_session(id: u64, mut sink: EventSink) -> Result<(), String> {
    let record = attachable(&mut lock_registry(), id, Instant::now()).ok_or("session not found")?;
    let mut out = record.output();
    let replay = out.buffer.replay();
    if !replay.is_empty() && !sink(TerminalEvent::Replay { data: replay }) {
        return Err("output channel closed".to_string());
    }
    if let Some(code) = out.exit {
        let timed_out_after = out.timed_out_after();
        lock_registry().remove(id);
        let _ = sink(TerminalEvent::Exit {
            code,
            timed_out_after,
        });
    } else {
        out.sink = Some(sink);
    }
    Ok(())
}

/// Drops the session's sink; its output keeps going to the buffer. The app
/// only detaches all at once (a reload); one session is what tests need.
pub(crate) fn detach(id: u64) {
    if let Some(record) = find_record(id) {
        record.output().sink = None;
    }
}

/// Drops every session's sink: the page that held them is going away (a
/// reload), and the next one attaches again.
pub(crate) fn detach_all() {
    let records: Vec<Arc<SessionRecord>> = lock_registry().records.values().cloned().collect();
    for record in records {
        record.output().sink = None;
    }
}

fn shown_cwd(shown: Option<String>, cwd: &std::path::Path) -> String {
    shown.unwrap_or_else(|| cwd.to_string_lossy().into_owned())
}

/// Every session a page can attach to, live or ended, in id order.
pub(crate) fn list_sessions() -> Vec<TerminalSessionInfo> {
    list_sessions_for(None)
}

/// `list_sessions`, for the page that asks.
pub(crate) fn list_sessions_for(page: Option<Page>) -> Vec<TerminalSessionInfo> {
    let mut records: Vec<(u64, Arc<SessionRecord>)> = {
        let mut registry = lock_registry();
        if page.is_some() {
            registry.listed_by = page;
        }
        registry.prune(Instant::now());
        registry
            .records
            .iter()
            .map(|(id, r)| (*id, Arc::clone(r)))
            .collect()
    };
    records.sort_unstable_by_key(|(id, _)| *id);
    records
        .into_iter()
        .map(|(id, r)| {
            let exit = r.output().exit;
            let (cols, rows) = *r.size.lock().unwrap_or_else(|e| e.into_inner());
            TerminalSessionInfo {
                id,
                cwd: r.cwd.clone(),
                kind: r.kind.clone(),
                alive: exit.is_none(),
                exit_code: exit.flatten(),
                cols,
                rows,
            }
        })
        .collect()
}

/// Opens a PTY session and starts streaming its output to `sink`: UTF-8
/// chunks, then exactly one `Exit`, last — unless the sink is dropped
/// (detach) or gone, in which case the output waits in the session's buffer
/// for an attach.
///
/// For no page: a command uses `spawn_session_for`.
pub(crate) fn spawn_session(spec: SpawnSpec, sink: EventSink) -> Result<u64, String> {
    spawn_session_for(None, spec, sink)
}

/// An agent refused by its task's guardrails, not by a missing CLI: the
/// prefix, the same in the dev server, lets the page say so.
fn guard_refused(e: String) -> String {
    format!("guardrails-refused: {e}")
}

/// `spawn_session` for the page that asked. If it was reloaded meanwhile, the
/// session waits for the new page like those the reload detached, or is
/// refused (and its program stopped) when that page would not find it.
pub(crate) fn spawn_session_for(
    page: Option<&Page>,
    spec: SpawnSpec,
    sink: EventSink,
) -> Result<u64, String> {
    // Asked again when it is added: this one starts nothing in vain.
    if !lock_registry().would_be_found(page) {
        return Err(PAGE_GONE.to_string());
    }
    if let Some(key) = spec
        .env
        .keys()
        .find(|k| !WORKTREE_ENV_ALLOWLIST.contains(&k.as_str()))
    {
        return Err(format!(
            "environment variable not allowed for a terminal session: {key}"
        ));
    }

    let kind_label = match &spec.kind {
        SpawnKind::Shell(_) => "shell".to_string(),
        SpawnKind::Agent(agent, _) => agent.clone(),
        SpawnKind::Command { .. } => "command".to_string(),
    };
    let escapes = escapes_to_end_turn(&kind_label);

    // Read before anything starts: guardrails that cannot be read refuse the tab.
    let rules = match spec.kind {
        SpawnKind::Agent(..) if spec.guarded => {
            Some(super::guardrails::tab_rules(&spec.cwd).map_err(guard_refused)?)
        }
        _ => None,
    };

    // First-class agent vs shell resolution. Each agent is resolved via its
    // dedicated binary resolver (same logic as detect_*_cli) rather than
    // relying on the PTY's PATH, which may not include user-local install
    // paths (e.g. ~/.opencode/bin, ~/.claude/local, ~/.local/bin).
    let mut cmd = match &spec.kind {
        SpawnKind::Agent(agent, resume) => {
            let program = match agent.as_str() {
                "claude" => super::ai::resolve_claude_binary()
                    .ok_or_else(|| "Binaire `claude` introuvable. Installez-le avec `npm install -g @anthropic-ai/claude-code`.".to_string())?,
                "codex" => super::ai::resolve_codex_binary()
                    .ok_or_else(|| "Binaire `codex` introuvable. Installez-le avec `npm install -g @openai/codex`.".to_string())?,
                "opencode" => super::ai::resolve_opencode_binary()
                    .ok_or_else(|| "Binaire `opencode` introuvable. Installez-le avec `npm install -g opencode-ai` ou via `curl -fsSL https://opencode.ai/install | bash`.".to_string())?,
                "antigravity" => super::ai::resolve_antigravity_binary()
                    .ok_or_else(|| "Binaire `agy` introuvable. Installez-le avec `curl -fsSL https://antigravity.google/cli/install.sh | bash`.".to_string())?,
                "vibe" => super::ai::resolve_vibe_binary()
                    .ok_or_else(|| "Binaire `vibe` introuvable. Installez-le avec `curl -LsSf https://mistral.ai/vibe/install.sh | bash`.".to_string())?,
                // Unknown agent names keep the historical behavior: a shell.
                _ => return spawn_session_for(
                    page,
                    SpawnSpec { kind: SpawnKind::Shell(None), ..spec },
                    sink,
                ),
            };
            // An agent is never a login shell.
            let mut cmd = CommandBuilder::new(&program);
            if agent == "claude" {
                cmd.args(agent_args(
                    agent,
                    super::claude_hooks::global_hooks_current(),
                    super::claude_hooks::launch_settings_path().as_deref(),
                ));
            }
            cmd.args(resume);
            if let Some(rules) = rules.filter(|_| agent == "codex") {
                let held = super::guardrails::holds(rules);
                let known = super::ai::help_mentions(
                    &program,
                    super::ai::AiCli::Codex,
                    &["--help"],
                    &["--no-daemon"],
                );
                // Nothing held: an unanswered check is no reason to refuse the tab.
                let flag = match known {
                    None if held => return Err(guard_refused("GitWand could not check this Codex (`codex --help` failed), so it cannot hold its guardrails.".to_string())),
                    known => known.unwrap_or(false),
                };
                cmd.args(super::guardrails::agent_tab_args(agent, flag, held));
            }
            cmd
        }
        SpawnKind::Shell(shell) => {
            let program = resolve_shell(shell);
            #[allow(unused_mut)]
            let mut cmd = CommandBuilder::new(&program);
            // Login shell sur Unix pour charger le profil utilisateur (PATH, aliases…).
            // Seulement pour les shells qui acceptent `-l` (cf. login_flag) — sinon
            // le PTY meurt avec `unknown option '-l'`.
            #[cfg(not(windows))]
            if let Some(flag) = login_flag(&program) {
                cmd.arg(flag);
            }
            cmd
        }
        SpawnKind::Command { command, shell } => {
            let (program, args, env) = shell_invocation(shell, command);
            let mut cmd = CommandBuilder::new(&program);
            cmd.args(&args);
            for (k, v) in env {
                cmd.env(k, v);
            }
            cmd
        }
    };

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: spec.rows,
            cols: spec.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    cmd.cwd(&spec.cwd);
    // Strip GitWand's sensitive auth env vars before handing over an interactive
    // PTY. Mirrors strip_claude_auth_env (ai.rs) / claudeSpawnEnv (dev-server):
    // keeps API keys held by the GitWand process from leaking into the terminal,
    // and lets the `claude` agent fall back to its OAuth session instead of being
    // hijacked by a stale ANTHROPIC_API_KEY.
    for var in CLAUDE_AUTH_OVERRIDE_ENV {
        cmd.env_remove(var);
    }
    // PATH enrichment (Homebrew / MacPorts) — shares hidden_cmd's single source
    // of truth so the PTY resolves tools from the same prefixes as every other
    // GitWand subprocess (no divergent copy that drops /usr/local/sbin etc.).
    #[cfg(target_os = "macos")]
    if let Some(extra) = crate::git::macos_enriched_path() {
        cmd.env("PATH", extra);
    }
    // Allow-listed above; applied after the stripping.
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }

    // The id is allocated before the spawn: the hook endpoint needs it in the
    // child's environment. A failed spawn wastes an id, which stays unique.
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    for (k, v) in super::agent_hooks::hook_env(id) {
        cmd.env(k, v);
    }

    if let Some(rules) = rules {
        let path = cmd.get_env("PATH").map(std::ffi::OsStr::to_os_string);
        let shown = spec.shown.clone();
        let shown = shown.unwrap_or_else(|| spec.cwd.to_string_lossy().into_owned());
        for (k, v) in super::guardrails::tab_env(
            id,
            &spec.cwd,
            &shown,
            rules,
            spec.identity.as_ref(),
            path.as_deref(),
        )
        .map_err(guard_refused)?
        {
            match v {
                Some(v) => cmd.env(k, v),
                None => cmd.env_remove(k),
            }
        }
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn shell failed: {e}"))?;
    // Drop our copy of the slave, so the reader sees EOF once the child's
    // side is closed.
    drop(pair.slave);

    // Obtain the reader and writer BEFORE inserting into the registry. If either
    // step fails after spawn_command() succeeded we must kill the child — otherwise
    // it becomes an orphaned process holding a PTY slave indefinitely.
    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("clone reader failed: {e}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => {
            let _ = child.kill();
            return Err(format!("take writer failed: {e}"));
        }
    };

    let leader = child.process_id();
    if let Some(pid) = leader {
        record_spawned(pid, &spec.cwd);
    }
    #[cfg(windows)]
    let job = leader.and_then(|pid| match job::Job::assign(pid) {
        Ok(j) => Some(Arc::new(j)),
        Err(e) => {
            eprintln!("[terminal] Job Object not set up, closing kills the leader only: {e}");
            None
        }
    });
    let master_arc: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>> =
        Arc::new(Mutex::new(pair.master));
    let writer_arc: Arc<Mutex<Box<dyn Write + Send>>> = Arc::new(Mutex::new(writer));

    let record = Arc::new(SessionRecord {
        cwd: shown_cwd(spec.shown, &spec.cwd),
        kind: kind_label,
        size: Mutex::new((spec.cols, spec.rows)),
        output: Mutex::new(SessionOutput {
            buffer: ReplayBuffer::default(),
            sink: Some(sink),
            exit: None,
            limit_passed: None,
        }),
    });
    let handle = SessionHandle {
        io: SessionIo::Pty {
            master: master_arc,
            writer: writer_arc,
            child,
        },
        cwd: spec.cwd,
        leader,
        escapes,
        #[cfg(windows)]
        job,
    };
    if !lock_registry().add(id, &record, page) {
        close_sessions(vec![handle], true);
        super::agent_permissions::session_ended(id);
        return Err(PAGE_GONE.to_string());
    }
    lock_sessions().insert(id, handle);

    // Thread lecteur : pousse les chunks vers le frontend.
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break, // EOF : shell terminé
                Ok(n) => {
                    // Prepend carry bytes from the previous iteration.
                    let data: Vec<u8> = if carry.is_empty() {
                        buf[..n].to_vec()
                    } else {
                        let mut v = std::mem::take(&mut carry);
                        v.extend_from_slice(&buf[..n]);
                        v
                    };

                    // Find the last valid UTF-8 boundary.
                    let (chunk, remainder) = match std::str::from_utf8(&data) {
                        Ok(s) => (s.to_string(), vec![]),
                        Err(e) => {
                            let valid_end = e.valid_up_to();
                            (
                                String::from_utf8_lossy(&data[..valid_end]).to_string(),
                                data[valid_end..].to_vec(),
                            )
                        }
                    };

                    carry = remainder;
                    if !chunk.is_empty() {
                        deliver_chunk(&record, chunk);
                    }
                }
                Err(_) => break, // EIO on Linux once the slave side is closed
            }
        }
        // Flush any remaining carry bytes on EOF.
        if !carry.is_empty() {
            deliver_chunk(&record, String::from_utf8_lossy(&carry).to_string());
        }
        // Nettoyage : retirer la session du registre quand le PTY se ferme,
        // puis lire le code de sortie du leader. Si `terminal_close` l'a déjà
        // retirée, GitWand l'a arrêtée : pas de code.
        let handle = lock_sessions().remove(&id);
        let code = handle.and_then(|mut h| h.exit_code());
        // Its permission requests can no longer be answered in its terminal.
        super::agent_permissions::session_ended(id);
        deliver_exit(id, &record, code);
    });

    Ok(id)
}

/// A pipe leader's exit code, waiting at most 2 s.
fn wait_pipe_code(child: &mut std::process::Child) -> Option<i32> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => return None,
        }
    }
}

/// The leader's exit code, waiting at most 2 s: the PTY reached EOF, so the
/// leader has exited or is about to, unless a process it left behind closed
/// the terminal last.
fn exit_code(child: &mut (dyn portable_pty::Child + Send + Sync)) -> Option<i32> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status.exit_code() as i32),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => return None,
        }
    }
}

// ── Pipe sessions (background runs) ───────────────────────────────────────

/// One stdout line of a run is kept up to this size. A longer one is replaced
/// by a marker: a 1 MiB line would push the whole history out of the 1 MiB
/// replay buffer.
pub(crate) const RUN_LINE_CAP: usize = 256 * 1024;
const STDERR_LINE_CAP: usize = 2048;
const STDERR_MAX_LINES: usize = 200;

/// What a pipe session starts from. `cmd` carries the program, its argument
/// array and its environment (built by the caller, secrets stripped).
pub(crate) struct PipeSpec {
    /// The page that asked, as `spawn_session_for`'s.
    pub page: Option<Page>,
    /// Allocated by `next_session_id`: the hook environment needs it.
    pub id: u64,
    /// Already validated and canonical.
    pub cwd: PathBuf,
    /// As in `SpawnSpec`.
    pub shown: Option<String>,
    /// Who the run's commits are by; `None`: whoever git's config names.
    pub identity: Option<CommitIdentity>,
    pub kind: String,
    pub cmd: std::process::Command,
    /// Written on stdin at once, from its own thread.
    pub first_stdin: Option<String>,
    /// A line put in the session's output before the process's own (the
    /// instruction, for an agent that does not echo it).
    pub preamble: Option<String>,
    pub stdin_mode: StdinMode,
    /// Reads the first turn's stdout lines.
    pub watch: Option<Box<dyn LineWatch>>,
    /// Set for a program that runs one process per turn.
    pub turns: Option<PerTurn>,
    /// The stdout lines go to `watch` only, never to the session's output (the
    /// driver delivers what it wants with `deliver_line` or `finish`). Stderr
    /// is delivered as usual.
    pub stdout_private: bool,
}

/// An id for a session about to be spawned.
pub(crate) fn next_session_id() -> u64 {
    NEXT_ID.fetch_add(1, Ordering::SeqCst)
}

/// One line without its `\n`: the first `cap` bytes of it, and its full
/// length. The rest of an over-cap line is read and dropped. `None` at EOF
/// with nothing read. A final line with no newline is returned as is; a `\r`
/// is content.
pub(crate) fn read_capped_line(
    r: &mut impl std::io::BufRead,
    cap: usize,
) -> std::io::Result<Option<(Vec<u8>, usize)>> {
    let mut kept: Vec<u8> = Vec::new();
    let mut total = 0usize;
    let mut any = false;
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            return Ok(any.then_some((kept, total)));
        }
        any = true;
        let (content, consumed, done) = match buf.iter().position(|&b| b == b'\n') {
            Some(i) => (i, i + 1, true),
            None => (buf.len(), buf.len(), false),
        };
        let room = cap.saturating_sub(kept.len());
        kept.extend_from_slice(&buf[..content.min(room)]);
        total += content;
        r.consume(consumed);
        if done {
            return Ok(Some((kept, total)));
        }
    }
}

/// The marker standing for a stdout line over the cap.
pub(crate) fn truncated_marker(bytes: usize) -> String {
    format!("{{\"type\":\"gitwand/truncated\",\"bytes\":{bytes}}}\n")
}

/// A turn's process, started and not yet read.
struct Launched {
    child: std::process::Child,
    pid: u32,
    #[cfg(windows)]
    job: Option<Arc<job::Job>>,
    stdin: Option<std::process::ChildStdin>,
    stdout: std::process::ChildStdout,
    stderr: std::process::ChildStderr,
}

/// Spawns `cmd` with three pipes, in its own session (Unix `setsid`) or in a
/// kill-on-close Job Object (Windows), so a stop takes the whole tree.
/// Every turn of every run gets the push block first (D2), and the task's
/// guardrails: a refusal (a config
/// git cannot read, or a git too old for a remote's own push URL) is the
/// spawn error.
fn launch_turn(
    mut cmd: std::process::Command,
    id: u64,
    cwd: &std::path::Path,
    shown: &str,
    who: Option<&CommitIdentity>,
) -> Result<Launched, String> {
    use std::process::Stdio;
    super::guardrails::guard_run(&mut cmd, id, cwd, shown, who)?;
    cmd.current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe, and nothing else runs between
        // fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    let pid = child.id();
    record_spawned(pid, cwd);
    #[cfg(windows)]
    let job = match job::Job::assign(pid) {
        Ok(j) => Some(Arc::new(j)),
        Err(e) => {
            eprintln!("[terminal] Job Object not set up, closing kills the leader only: {e}");
            None
        }
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (Some(stdout), Some(stderr)) = (stdout, stderr) else {
        let _ = child.kill();
        return Err("failed to open the process pipes".to_string());
    };
    Ok(Launched {
        child,
        pid,
        #[cfg(windows)]
        job,
        stdin,
        stdout,
        stderr,
    })
}

/// What the reader of one turn needs to kill that turn's tree.
#[derive(Clone)]
struct TurnKill {
    pid: u32,
    #[cfg(windows)]
    job: Option<Arc<job::Job>>,
}

/// Kills one turn's whole process tree and keeps the session: SIGHUP, 500 ms,
/// SIGKILL on Unix (as `close_sessions`), the Job Object on Windows.
fn kill_turn(id: u64, kill: &TurnKill) {
    #[cfg(unix)]
    {
        let groups = [kill.pid as libc::pid_t];
        let leaders: std::collections::HashSet<u32> = [kill.pid].into_iter().collect();
        let mut members = members_of_leaders(&leaders);
        members.extend(descendants_of(&leaders, &members));
        stop_groups(&groups, &members, Duration::from_millis(500), || {
            // Reap the leader, so a zombie does not keep its group alive.
            if let Some(h) = lock_sessions().get_mut(&id) {
                h.try_reap();
            }
        });
    }
    #[cfg(windows)]
    {
        if let Some(job) = &kill.job {
            job.terminate();
        }
        if let Some(h) = lock_sessions().get_mut(&id) {
            h.kill_leader();
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (id, kill);
    }
}

/// The stdin writer and the stdout / stderr readers of one turn. The child is
/// already in the session handle, so a fast exit finds it there.
#[allow(clippy::too_many_arguments)]
fn start_turn_io(
    id: u64,
    record: &Arc<SessionRecord>,
    stdout: std::process::ChildStdout,
    stderr: std::process::ChildStderr,
    owned_stdin: Option<std::process::ChildStdin>,
    kept_stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    first_stdin: Option<String>,
    mut watch: Option<Box<dyn LineWatch>>,
    per_turn: bool,
    stdout_private: bool,
    kill: TurnKill,
) {
    if let Some(first) = first_stdin {
        if let Some(mut w) = owned_stdin {
            // The thread owns the pipe: EOF ends the prompt.
            std::thread::spawn(move || {
                use std::io::Write;
                let _ = w.write_all(first.as_bytes()).and_then(|_| w.flush());
            });
        } else {
            std::thread::spawn(move || {
                use std::io::Write;
                let mut guard = kept_stdin.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(w) = guard.as_mut() {
                    // A process that exits without reading closes the pipe: its
                    // exit is the answer to report, not this write error.
                    let _ = w.write_all(first.as_bytes()).and_then(|_| w.flush());
                }
            });
        }
    }

    let (err_done_tx, err_done_rx) = std::sync::mpsc::channel::<()>();
    let err_record = Arc::clone(record);
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut lines = 0usize;
        while let Ok(Some((bytes, _))) = read_capped_line(&mut reader, STDERR_LINE_CAP) {
            lines += 1;
            if lines <= STDERR_MAX_LINES {
                let line = String::from_utf8_lossy(&bytes).into_owned();
                let mut data =
                    serde_json::json!({"type": "gitwand/stderr", "line": line}).to_string();
                data.push('\n');
                deliver_chunk(&err_record, data);
            } else if lines == STDERR_MAX_LINES + 1 {
                deliver_chunk(
                    &err_record,
                    "{\"type\":\"gitwand/stderr-cut\"}\n".to_string(),
                );
            }
            // Past the cap the pipe is still drained, so the process never blocks.
        }
        let _ = err_done_tx.send(());
    });

    let record = Arc::clone(record);
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        let mut reported_thread = false;
        // Once the limit marker is out the turn is over: what the killed process
        // still prints (the end of the step it was in) is read, so the pipe never
        // blocks, and dropped, or it would read as work after the end.
        let mut stopped = false;
        while let Ok(Some((bytes, total))) = read_capped_line(&mut reader, RUN_LINE_CAP) {
            if stopped {
                continue;
            }
            let mut data = if total > RUN_LINE_CAP {
                truncated_marker(total)
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            if !data.ends_with('\n') {
                data.push('\n');
            }
            let action = watch
                .as_mut()
                .map(|w| w.line(data.trim_end_matches('\n')))
                .unwrap_or(WatchAction::None);
            if !stdout_private {
                deliver_chunk(&record, data);
            }
            if per_turn && !reported_thread {
                if let Some(t) = watch.as_ref().and_then(|w| w.thread_id()) {
                    reported_thread = true;
                    if let Some(SessionIo::Pipe {
                        turns: Some(turns), ..
                    }) = lock_sessions().get_mut(&id).map(|h| &mut h.io)
                    {
                        turns.thread_id = Some(t);
                    }
                }
            }
            if let WatchAction::StopTurn { marker } = action {
                stopped = true;
                deliver_chunk(&record, marker);
                kill_turn(id, &kill);
            }
        }
        // The last stderr lines come before the exit.
        let _ = err_done_rx.recv_timeout(Duration::from_secs(1));
        if !per_turn {
            // If `stop_session` or a close already took the handle, GitWand
            // stopped it: no code.
            let handle = lock_sessions().remove(&id);
            let code = handle.and_then(|mut h| h.exit_code());
            super::agent_permissions::session_ended(id);
            deliver_exit(id, &record, code);
            return;
        }
        end_turn(id, &record, watch);
    });
}

/// EOF of a per-turn session's stdout. The session ends exactly once: the
/// handle is the token, whoever removes it delivers the exit.
fn end_turn(id: u64, record: &Arc<SessionRecord>, mut watch: Option<Box<dyn LineWatch>>) {
    enum Ended {
        /// GitWand stopped or closed the session.
        Gone,
        /// The turn named no thread: it cannot be resumed.
        Whole(Box<SessionHandle>),
        Turn(Option<std::process::Child>),
    }
    // 1. Under the lock: is the session still ours? Take the child out.
    let ended = {
        let mut map = lock_sessions();
        let has_thread = map.get(&id).map(
            |h| matches!(&h.io, SessionIo::Pipe { turns: Some(t), .. } if t.thread_id.is_some()),
        );
        match has_thread {
            None => Ended::Gone,
            Some(false) => match map.remove(&id) {
                Some(h) => Ended::Whole(Box::new(h)),
                None => Ended::Gone,
            },
            Some(true) => match map.get_mut(&id).map(|h| &mut h.io) {
                Some(SessionIo::Pipe {
                    child,
                    turns: Some(t),
                    ..
                }) => {
                    *lock_phase(&t.phase) = TurnPhase::Finishing;
                    Ended::Turn(child.take())
                }
                _ => Ended::Gone,
            },
        }
    };
    // 2. Outside the lock: the process's code.
    let code = match ended {
        Ended::Gone => {
            super::agent_permissions::session_ended(id);
            deliver_exit(id, record, None);
            return;
        }
        Ended::Whole(mut h) => {
            let code = h.exit_code();
            deliver_finish(record, &mut watch, code);
            super::agent_permissions::session_ended(id);
            deliver_exit(id, record, code);
            return;
        }
        Ended::Turn(child) => child.and_then(|mut c| wait_pipe_code(&mut c)),
    };
    // 3. The turn is over; the session stays. The watcher's lines come first.
    deliver_finish(record, &mut watch, code);
    let mut marker = serde_json::json!({"type": "gitwand/turn-exit", "code": code}).to_string();
    marker.push('\n');
    deliver_chunk(record, marker);
    // 4. Idle, unless a stop came during steps 2 and 3.
    let still_there = {
        let mut map = lock_sessions();
        match map.get_mut(&id) {
            Some(h) => {
                h.leader = None;
                #[cfg(windows)]
                {
                    h.job = None;
                }
                if let SessionIo::Pipe { turns: Some(t), .. } = &h.io {
                    *lock_phase(&t.phase) = TurnPhase::Idle;
                }
                true
            }
            None => false,
        }
    };
    if !still_there {
        super::agent_permissions::session_ended(id);
        deliver_exit(id, record, None);
    }
}

/// The watcher's closing lines for a turn, capped, each ending with `\n`.
fn deliver_finish(
    record: &SessionRecord,
    watch: &mut Option<Box<dyn LineWatch>>,
    code: Option<i32>,
) {
    let Some(w) = watch.as_mut() else { return };
    for line in w.finish(code) {
        let mut data = if line.len() > RUN_LINE_CAP {
            truncated_marker(line.len())
        } else {
            line
        };
        if !data.ends_with('\n') {
            data.push('\n');
        }
        deliver_chunk(record, data);
    }
}

/// Puts one line in a session's output (sink and replay), for a driver thread
/// that is not in the registry. False when the session is gone.
pub(crate) fn deliver_line(id: u64, line: String) -> bool {
    match find_record(id) {
        Some(record) => {
            deliver_chunk(&record, line);
            true
        }
        None => false,
    }
}

/// Spawns `spec.cmd` with three pipes, as a session of the registry: its
/// stdout lines reach `sink` one chunk each (`\n` included), its stderr as
/// JSON lines, then one `Exit`. The leader is its own session (Unix
/// `setsid`) or in a kill-on-close Job Object (Windows), so a stop takes the
/// whole tree.
///
/// A per-turn session (`spec.turns`) outlives its process: see `end_turn`
/// and `start_next_turn`.
///
/// If the page that asked was reloaded meanwhile: as `spawn_session_for`.
pub(crate) fn spawn_pipe_session(spec: PipeSpec, sink: EventSink) -> Result<(), String> {
    let PipeSpec {
        page,
        id,
        cwd,
        shown,
        identity,
        kind,
        cmd,
        first_stdin,
        preamble,
        stdin_mode,
        watch,
        mut turns,
        stdout_private,
    } = spec;
    // As in `spawn_session_for`: asked again when the session is added.
    if !lock_registry().would_be_found(page.as_ref()) {
        return Err(PAGE_GONE.to_string());
    }
    if let Some(t) = turns.as_mut() {
        t.stdout_private = stdout_private;
    }
    let Launched {
        child,
        pid,
        #[cfg(windows)]
        job,
        stdin,
        stdout,
        stderr,
    } = launch_turn(
        cmd,
        id,
        &cwd,
        shown.as_deref().unwrap_or(&cwd.to_string_lossy()),
        identity.as_ref(),
    )?;
    if let Some(t) = turns.as_mut() {
        t.identity = identity;
    }
    let per_turn = turns.is_some();
    let (kept, owned) = match stdin_mode {
        StdinMode::KeepOpen => (stdin, None),
        StdinMode::CloseAfterFirst => (None, stdin),
    };
    let kept_stdin = Arc::new(Mutex::new(kept));
    let record = Arc::new(SessionRecord {
        cwd: shown_cwd(shown, &cwd),
        kind,
        size: Mutex::new((0, 0)),
        output: Mutex::new(SessionOutput {
            buffer: ReplayBuffer::default(),
            sink: Some(sink),
            exit: None,
            limit_passed: None,
        }),
    });
    let handle = SessionHandle {
        io: SessionIo::Pipe {
            stdin: Arc::clone(&kept_stdin),
            child: Some(child),
            turns,
        },
        cwd,
        leader: Some(pid),
        escapes: 0,
        #[cfg(windows)]
        job: job.clone(),
    };
    if !lock_registry().add(id, &record, page.as_ref()) {
        // The instruction was not written yet: the agent has done nothing.
        close_sessions(vec![handle], true);
        super::agent_permissions::session_ended(id);
        return Err(PAGE_GONE.to_string());
    }
    if let Some(line) = preamble {
        deliver_chunk(&record, line);
    }
    lock_sessions().insert(id, handle);
    start_turn_io(
        id,
        &record,
        stdout,
        stderr,
        owned,
        kept_stdin,
        first_stdin,
        watch,
        per_turn,
        stdout_private,
        TurnKill {
            pid,
            #[cfg(windows)]
            job,
        },
    );
    Ok(())
}

/// The kind a session was started with (`run:vibe`, …), `None` when unknown.
pub(crate) fn session_kind(id: u64) -> Option<String> {
    find_record(id).map(|r| r.kind.clone())
}

/// Whether a session takes its follow-ups as new turns (one process per turn).
pub(crate) fn is_per_turn(id: u64) -> bool {
    matches!(
        lock_sessions().get(&id).map(|h| &h.io),
        Some(SessionIo::Pipe { turns: Some(_), .. })
    )
}

/// Puts a claimed phase back to Idle (a follow-up that could not start).
fn release_turn(id: u64) {
    if let Some(SessionIo::Pipe { turns: Some(t), .. }) =
        lock_sessions().get_mut(&id).map(|h| &mut h.io)
    {
        *lock_phase(&t.phase) = TurnPhase::Idle;
    }
}

/// Starts the next turn of a per-turn session on its thread. `echo` is the
/// line that puts the instruction in the stream (built by the caller, so this
/// file stays agent-blind; empty when the agent echoes the instruction itself),
/// `prompt` goes on the new process's stdin.
pub(crate) fn start_next_turn(id: u64, echo: String, prompt: String) -> Result<(), String> {
    // Wait for the phase to be Idle, claiming it atomically.
    let deadline = Instant::now() + Duration::from_secs(3);
    let (thread_id, next, watch, cwd, private, identity) = loop {
        {
            let mut map = lock_sessions();
            let Some(h) = map.get_mut(&id) else {
                return Err("session not found".to_string());
            };
            let cwd = h.cwd.clone();
            match &mut h.io {
                SessionIo::Pty { .. } => return Err("not a run".to_string()),
                SessionIo::Pipe { turns: None, .. } => {
                    return Err("This run takes follow-ups on its stdin.".to_string())
                }
                SessionIo::Pipe { turns: Some(t), .. } => {
                    let mut phase = lock_phase(&t.phase);
                    if *phase == TurnPhase::Idle {
                        let Some(thread) = t.thread_id.clone() else {
                            return Err(
                                "This run cannot take a follow-up: Codex gave no thread id."
                                    .to_string(),
                            );
                        };
                        *phase = TurnPhase::Running;
                        break (
                            thread,
                            Arc::clone(&t.next),
                            Arc::clone(&t.watch),
                            cwd,
                            t.stdout_private,
                            t.identity.clone(),
                        );
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err("The run is still working on its turn.".to_string());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let Some(record) = find_record(id) else {
        release_turn(id);
        return Err("session not found".to_string());
    };
    // A new process: the folder may have been forgotten since the last one.
    if let Err(refused) = crate::repo_registry::RepoDir::parse(&cwd.to_string_lossy()) {
        release_turn(id);
        return Err(refused);
    }
    let cmd = (next)(&thread_id);
    let Launched {
        child,
        pid,
        #[cfg(windows)]
        job,
        stdin,
        stdout,
        stderr,
    } = match launch_turn(cmd, id, &cwd, &record.cwd, identity.as_ref()) {
        Ok(l) => l,
        Err(e) => {
            release_turn(id);
            return Err(e);
        }
    };
    if !echo.is_empty() {
        deliver_chunk(&record, echo);
    }
    // The child goes in the handle before anything reads it, so a fast exit
    // finds it there.
    let orphan = {
        let mut map = lock_sessions();
        match map.get_mut(&id) {
            Some(h) => {
                if let SessionIo::Pipe { child: slot, .. } = &mut h.io {
                    *slot = Some(child);
                }
                h.leader = Some(pid);
                #[cfg(windows)]
                {
                    h.job = job.clone();
                }
                None
            }
            // Stopped while spawning: the turn is killed below, and its
            // reader delivers the exit.
            None => Some(child),
        }
    };
    let kill = TurnKill {
        pid,
        #[cfg(windows)]
        job,
    };
    start_turn_io(
        id,
        &record,
        stdout,
        stderr,
        stdin,
        Arc::new(Mutex::new(None)),
        Some(prompt),
        Some((watch)(Some(thread_id))),
        true,
        private,
        kill.clone(),
    );
    if let Some(mut orphan) = orphan {
        #[cfg(unix)]
        signal_groups(&[kill.pid as libc::pid_t], libc::SIGKILL);
        #[cfg(windows)]
        if let Some(job) = &kill.job {
            job.terminate();
        }
        let _ = orphan.kill();
        let _ = orphan.wait();
    }
    Ok(())
}

/// Writes one stream-json line on a run's stdin. The session must be a live
/// pipe session that keeps its stdin open.
pub(crate) fn write_pipe_stdin(id: u64, line: &str) -> Result<(), String> {
    use std::io::Write;
    let stdin = {
        let map = lock_sessions();
        match map.get(&id).map(|h| &h.io) {
            Some(SessionIo::Pipe { turns: Some(_), .. }) => {
                return Err("This run takes follow-ups as new turns.".to_string())
            }
            Some(SessionIo::Pipe { stdin, .. }) => Arc::clone(stdin),
            Some(SessionIo::Pty { .. }) => return Err("not a run".to_string()),
            None => return Err("session not found".to_string()),
        }
    };
    let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
    let w = guard.as_mut().ok_or("the run has ended")?;
    w.write_all(line.as_bytes())
        .and_then(|_| w.flush())
        .map_err(|e| format!("write failed: {e}"))
}

/// Stops a run's whole process tree but keeps its record, so the exit still
/// reaches the sink (or a later attach). Refuses a PTY session. An unknown or
/// already ended id is not an error.
pub(crate) async fn stop_session(id: u64) -> Result<(), String> {
    stop_keeping_record(id, false).await
}

/// Stops the session of a terminal tab, as `terminal_close` does, but keeps its
/// record: the tab stays and gets its exit, with no code. Refuses a run (its
/// Stop is `run_stop`). An unknown or already ended id is not an error.
#[tauri::command]
pub(crate) async fn terminal_stop(id: u64) -> Result<(), String> {
    stop_keeping_record(id, true).await
}

async fn stop_keeping_record(id: u64, pty: bool) -> Result<(), String> {
    let (handle, deliver_here) = {
        let mut map = lock_sessions();
        match map.get(&id).map(|h| matches!(h.io, SessionIo::Pty { .. })) {
            Some(is_pty) if is_pty == pty => {
                let h = map.remove(&id);
                let idle = h.as_ref().is_some_and(between_turns);
                (h, idle)
            }
            Some(true) => return Err("not a run".to_string()),
            Some(false) => return Err("a run is stopped through run_stop".to_string()),
            None => (None, false),
        }
    };
    if deliver_here {
        deliver_stop(id);
    }
    if let Some(h) = handle {
        tauri::async_runtime::spawn_blocking(move || close_sessions(vec![h], true))
            .await
            .map_err(|e| format!("stop failed: {e}"))?;
    }
    Ok(())
}

/// How long a session past its limit has to end once it is stopped.
const STOP_WAIT: Duration = Duration::from_secs(2);

/// Stops session `id` as `terminal_stop` does if it still runs after `limit`.
/// Here and not in the page, which may be reloaded or gone. Its exit then says
/// so, and always comes: a process that left the session may hold the terminal
/// open for ever.
pub(crate) fn limit_session(id: u64, limit: Duration) -> Result<(), String> {
    let watch = move || {
        let start = Instant::now();
        while let Some(left) = limit.checked_sub(start.elapsed()) {
            std::thread::sleep(left.min(Duration::from_millis(500)));
            if session_is_live(id) != Some(true) {
                return;
            }
        }
        // Closed meanwhile: nobody waits for it.
        let Some(record) = find_record(id) else {
            return;
        };
        record.output().limit_passed = Some(limit.as_secs());
        if let Err(e) = tauri::async_runtime::block_on(stop_keeping_record(id, true)) {
            eprintln!("[terminal] session past its limit not stopped: {e}");
        }
        let stopped = Instant::now();
        while record.output().exit.is_none() {
            if stopped.elapsed() > STOP_WAIT {
                return deliver_stop(id);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    std::thread::Builder::new()
        .name("session-limit".into())
        .spawn(watch)
        .map(|_| ())
        .map_err(|e| format!("cannot limit the session: {e}"))
}

/// Parity probe entry (`parity-probe terminal`): the buffer rule, the ended
/// list rule and a detach/list/attach round trip, for comparison with
/// `dev-terminal-sessions.mjs`.
///
/// `replay-buffer { chunks }` → `{ text }`; `prune-ended { ages }` (seconds
/// before now, oldest first) → `{ drop }` (indexes); `reattach { cwd, line }`
/// → `{ listed, replayHasLine, events }`.
pub(crate) fn parity(action: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
    use serde_json::json;
    match action {
        "replay-buffer" => {
            let chunks = args
                .get("chunks")
                .and_then(|v| v.as_array())
                .ok_or("missing chunks")?;
            let mut buffer = ReplayBuffer::default();
            for c in chunks {
                buffer.push(c.as_str().ok_or("chunk is not a string")?);
            }
            Ok(json!({ "text": buffer.as_str(), "replay": buffer.replay() }))
        }
        "resume-args" => {
            let text = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or_default();
            resume_args(text("agent"), text("resume")).map(|a| json!(a))
        }
        "teardown-limit" => {
            let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
            Ok(json!(crate::worktree::hooks::teardown_limit(text).as_secs()))
        }
        "escapes" => {
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            Ok(json!(escapes_to_end_turn(kind)))
        }
        "prune-ended" => {
            let ages = args
                .get("ages")
                .and_then(|v| v.as_array())
                .ok_or("missing ages")?;
            // `now` is pushed forward so that no age can underflow `Instant`.
            let now = Instant::now() + Duration::from_secs(100_000);
            let ended: Vec<(u64, Instant)> = ages
                .iter()
                .enumerate()
                .map(|(i, a)| {
                    let secs = a.as_f64().ok_or("age is not a number")?;
                    Ok((i as u64, now - Duration::from_secs_f64(secs)))
                })
                .collect::<Result<_, String>>()?;
            Ok(json!({ "drop": prune_ended(&ended, now) }))
        }
        "reattach" => {
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .ok_or("missing cwd")?;
            let line = args
                .get("line")
                .and_then(|v| v.as_str())
                .ok_or("missing line")?;
            let cwd = RepoDir::parse(cwd)?;
            let seen = Arc::new(Mutex::new((String::new(), Instant::now())));
            let sink_seen = Arc::clone(&seen);
            let id = spawn_session(
                SpawnSpec {
                    cwd: session_cwd(&cwd)?,
                    shown: Some(cwd.given().to_string()),
                    identity: None,
                    kind: SpawnKind::Shell(Some("/bin/sh".to_string())),
                    env: HashMap::new(),
                    guarded: false,
                    cols: 80,
                    rows: 24,
                },
                Box::new(move |event| {
                    if let TerminalEvent::Chunk { data } = event {
                        let mut seen = sink_seen.lock().unwrap_or_else(|e| e.into_inner());
                        seen.0.push_str(&data);
                        seen.1 = Instant::now();
                    }
                    true
                }),
            )?;
            let result = (|| {
                // The empty quotes make the shell's echo of this command differ
                // from its output: only the output holds `line`.
                let (head, tail) = line.split_at(line.chars().next().map_or(0, char::len_utf8));
                terminal_write(id, format!("printf '%s\\n' {head}''{tail}\n"))?;
                let deadline = Instant::now() + Duration::from_secs(5);
                while !seen
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .0
                    .contains(line)
                {
                    if Instant::now() > deadline {
                        return Err("timed out waiting for the line".to_string());
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                // Wait for the output to go quiet (150 ms, capped at 3 s), so
                // a late login-shell prompt cannot land after the detach.
                let cap = Instant::now() + Duration::from_secs(3);
                while Instant::now() < cap
                    && seen.lock().unwrap_or_else(|e| e.into_inner()).1.elapsed()
                        < Duration::from_millis(150)
                {
                    std::thread::sleep(Duration::from_millis(20));
                }
                detach(id);
                let listed = list_sessions().into_iter().find(|s| s.id == id);
                let replay = Arc::new(Mutex::new(String::new()));
                let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
                let (r, e) = (Arc::clone(&replay), Arc::clone(&events));
                attach_session(
                    id,
                    Box::new(move |event| {
                        let kind = match event {
                            TerminalEvent::Replay { data } => {
                                r.lock().unwrap_or_else(|e| e.into_inner()).push_str(&data);
                                "replay"
                            }
                            TerminalEvent::Chunk { .. } => "chunk",
                            TerminalEvent::Exit { .. } => "exit",
                        };
                        e.lock().unwrap_or_else(|e| e.into_inner()).push(kind);
                        true
                    }),
                )?;
                // No event marks "nothing more is coming": a bounded collect.
                std::thread::sleep(Duration::from_millis(300));
                let replay_has_line = replay
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(line);
                let events = events.lock().unwrap_or_else(|e| e.into_inner()).clone();
                Ok(json!({
                    "listed": listed.map(|s| json!({
                        "cwd": s.cwd,
                        "kind": s.kind,
                        "alive": s.alive,
                        "exitCode": s.exit_code,
                        "cols": s.cols,
                        "rows": s.rows,
                    })),
                    "replayHasLine": replay_has_line,
                    "events": events,
                }))
            })();
            close_session_ids(&[id]);
            result
        }
        other => Err(format!("unknown terminal parity action: {other}")),
    }
}

/// The opened folder as `sessions_under` compares it (`\\?\` on Windows).
fn session_cwd(cwd: &RepoDir) -> Result<PathBuf, String> {
    safe_repo_path(cwd.as_str(), ".").map_err(|e| format!("invalid cwd: {e}"))
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn terminal_open(
    page: Page,
    cwd: RepoDir,
    shell: Option<String>,
    agent: Option<String>,
    resume: Option<String>,
    guarded: bool,
    identity: Option<CommitIdentity>,
    cols: u16,
    rows: u16,
    on_output: Channel<TerminalEvent>,
) -> Result<u64, String> {
    let kind = match agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(a) => {
            let resume = resume.as_deref().map(|r| resume_args(a, r)).transpose()?;
            SpawnKind::Agent(a.to_string(), resume.unwrap_or_default())
        }
        None => SpawnKind::Shell(shell),
    };
    spawn_session_for(
        Some(&page),
        SpawnSpec {
            cwd: session_cwd(&cwd)?,
            shown: Some(cwd.given().to_string()),
            identity,
            kind,
            env: HashMap::new(),
            guarded,
            cols,
            rows,
        },
        Box::new(move |event| on_output.send(event).is_ok()),
    )
}

/// Every session a page can attach to: live ones, and those that ended with
/// no page attached (kept `ENDED_MAX` at most, `ENDED_TTL` each).
#[tauri::command]
pub(crate) fn terminal_list(page: Page) -> Vec<TerminalSessionInfo> {
    list_sessions_for(Some(page))
}

/// Streams a session to a new page: its buffer as one `replay` event, then
/// its exit or its live output. An unknown id is an error.
#[tauri::command]
pub(crate) fn terminal_attach(id: u64, on_output: Channel<TerminalEvent>) -> Result<(), String> {
    attach_session(id, Box::new(move |event| on_output.send(event).is_ok()))
}

#[tauri::command]
pub(crate) fn terminal_write(id: u64, data: String) -> Result<(), String> {
    // Clone l'Arc sous le verrou du registre, puis relâche immédiatement ce verrou
    // avant d'effectuer l'écriture bloquante, évitant de bloquer toutes les autres
    // commandes terminal si le buffer PTY du noyau est plein.
    let writer_arc = {
        let map = lock_sessions();
        match map.get(&id).map(|h| &h.io) {
            Some(SessionIo::Pty { writer, .. }) => Arc::clone(writer),
            // Raw bytes can never reach a stream-json stdin.
            Some(SessionIo::Pipe { .. }) => {
                return Err("a run takes messages through run_send".to_string())
            }
            None => return Err("session not found".to_string()),
        }
    };
    let mut writer = writer_arc.lock().unwrap_or_else(|e| e.into_inner());
    writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    writer.flush().map_err(|e| format!("flush failed: {e}"))
}

#[tauri::command]
pub(crate) fn terminal_resize(id: u64, cols: u16, rows: u16) -> Result<(), String> {
    // Clone the Arc under the sessions lock, then release the lock before the
    // resize ioctl. This mirrors terminal_write's pattern: holding the global
    // sessions lock across a blocking kernel call would stall terminal_write
    // (and any other command) for ALL sessions during every resize event.
    let master_arc = {
        let map = lock_sessions();
        match map.get(&id).map(|h| &h.io) {
            Some(SessionIo::Pty { master, .. }) => Arc::clone(master),
            Some(SessionIo::Pipe { .. }) => return Err("not a terminal".to_string()),
            None => return Err("session not found".to_string()),
        }
    };
    let result = master_arc
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"));
    if result.is_ok() {
        if let Some(record) = find_record(id) {
            *record.size.lock().unwrap_or_else(|e| e.into_inner()) = (cols, rows);
        }
    }
    result
}

/// Async, with the shutdown on a blocking thread: it waits for the processes.
#[tauri::command]
pub(crate) async fn terminal_close(id: u64) -> Result<(), String> {
    // The record first: a session GitWand closed never waits in `ended`. An
    // ended one has no PTY left; removing its record is the whole close.
    lock_registry().remove(id);
    let handle = lock_sessions().remove(&id);
    if let Some(h) = handle {
        tauri::async_runtime::spawn_blocking(move || close_sessions(vec![h], true))
            .await
            .map_err(|e| format!("terminal close failed: {e}"))?;
    }
    Ok(())
}

/// What quitting would stop.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Active {
    pub(crate) shells: usize,
    pub(crate) agents: usize,
    pub(crate) runs: usize,
}

/// The sessions with something running in them.
pub(crate) fn active() -> Active {
    active_among(|_| true)
}

fn active_among(wanted: impl Fn(u64) -> bool) -> Active {
    // The registry first, and alone: never held with the sessions.
    let kinds: HashMap<u64, String> = lock_registry()
        .records
        .iter()
        .map(|(id, r)| (*id, r.kind.clone()))
        .collect();
    let mut active = Active::default();
    for (id, h) in lock_sessions().iter_mut().filter(|(id, _)| wanted(**id)) {
        // A run between two turns has no process, and still is a run.
        if matches!(&h.io, SessionIo::Pipe { turns: Some(_), .. }) {
            active.runs += 1;
            continue;
        }
        if !h.still_running() {
            continue;
        }
        match (&h.io, kinds.get(id).map(String::as_str)) {
            (SessionIo::Pipe { .. }, _) => active.runs += 1,
            (SessionIo::Pty { .. }, Some("shell")) if h.at_its_prompt() => {}
            (SessionIo::Pty { .. }, Some("shell" | "command") | None) => active.shells += 1,
            (SessionIo::Pty { .. }, Some(_)) => active.agents += 1,
        }
    }
    active
}

/// The open sessions whose working directory is `root` or inside it
/// (component-wise).
pub(crate) fn sessions_under(root: &std::path::Path) -> Vec<u64> {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let mut ids: Vec<u64> = lock_sessions()
        .iter()
        .filter(|(_, h)| h.cwd.starts_with(&root))
        .map(|(id, _)| *id)
        .collect();
    ids.sort_unstable();
    ids
}

/// Closes these sessions like `terminal_close`, and returns their leaders'
/// pids (their session ids on Unix).
pub(crate) fn close_session_ids(ids: &[u64]) -> std::collections::HashSet<u32> {
    {
        let mut registry = lock_registry();
        for id in ids {
            registry.remove(*id);
        }
    }
    let handles: Vec<SessionHandle> = {
        let mut map = lock_sessions();
        ids.iter().filter_map(|id| map.remove(id)).collect()
    };
    let leaders = handles.iter().filter_map(|h| h.leader).collect();
    close_sessions(handles, true);
    leaders
}

/// Stops every session, because GitWand is quitting: nothing starts after it.
/// A short grace period (100 ms in all, not for each; up to 0.5 s more when
/// Codex or OpenCode is open, `end_shared_turns`), and no wait for the leaders
/// after it. Called by `quit_guard::cleanup` only.
pub(crate) fn terminal_close_all() {
    *lock_registry() = Registry {
        closing: true,
        ..Registry::default()
    };
    let drain = || lock_sessions().drain().map(|(_, h)| h).collect::<Vec<_>>();
    close_sessions(drain(), false);
    // One that was being added meanwhile.
    close_sessions(drain(), false);
}

/// Stops every session as `run_stop` does, for an update about to end GitWand
/// (Windows). Others can still start: should the install fail, GitWand goes on.
pub(crate) fn terminal_stop_all() {
    stop_among(|_| true);
}

fn stop_among(wanted: impl Fn(u64) -> bool) {
    let mut stopped: Vec<(u64, SessionHandle)> = {
        let mut map = lock_sessions();
        let ids: Vec<u64> = map.keys().copied().filter(|id| wanted(*id)).collect();
        ids.into_iter()
            .filter_map(|id| Some((id, map.remove(&id)?)))
            .collect()
    };
    for (id, _) in stopped.iter().filter(|(_, h)| between_turns(h)) {
        deliver_stop(*id);
    }
    close_sessions(stopped.drain(..).map(|(_, h)| h).collect(), false);
}

/// Between two turns nothing will reach EOF: who stops the run delivers its
/// exit (`deliver_stop`). While a turn runs or is being closed (Finishing), its
/// reader delivers it.
fn between_turns(h: &SessionHandle) -> bool {
    match &h.io {
        SessionIo::Pipe {
            child: None,
            turns: Some(t),
            ..
        } => *lock_phase(&t.phase) == TurnPhase::Idle,
        _ => false,
    }
}

fn deliver_stop(id: u64) {
    if let Some(record) = find_record(id) {
        super::agent_permissions::session_ended(id);
        deliver_exit(id, &record, None);
    }
}

/// How many Esc end the turn of an agent that runs it in a server shared by its
/// terminals (Codex's app-server daemon, OpenCode's service), where it goes on,
/// and is paid for, once the terminal is gone. 0 for the others: their turn
/// ends with them. OpenCode's first Esc only asks for a second one.
fn escapes_to_end_turn(kind: &str) -> usize {
    match kind {
        "codex" => 1,
        "opencode" => 2,
        _ => 0,
    }
}

/// Between two Esc: OpenCode takes a second one this close as the confirmation.
const ESCAPE_GAP: Duration = Duration::from_millis(150);

/// From the last Esc to the end of the terminal. Checked on Codex 0.180 and
/// OpenCode 2.4.4 (2026-12-30): with none the turn goes on, 100 ms is enough.
const TURN_END: Duration = Duration::from_millis(250);

/// Ends the turns that would outlive their terminal. Without knowing whether one
/// runs: an agent that waits ignores the key, and is about to be closed. All at
/// once, and bounded: a write blocks on a program that does not read.
fn end_shared_turns(handles: &mut [SessionHandle]) {
    let (done, all_done) = std::sync::mpsc::channel::<()>();
    let mut longest = Duration::ZERO;
    for h in handles.iter_mut().filter(|h| h.escapes > 0) {
        if !h.still_running() {
            continue;
        }
        let SessionIo::Pty { writer, .. } = &h.io else {
            continue;
        };
        let (writer, escapes, done) = (Arc::clone(writer), h.escapes, done.clone());
        longest = longest.max(ESCAPE_GAP * (escapes as u32 - 1) + TURN_END);
        // No thread to be had: closed without it, as before.
        let _ = std::thread::Builder::new().spawn(move || {
            let _done = done;
            for i in 0..escapes {
                if i > 0 {
                    std::thread::sleep(ESCAPE_GAP);
                }
                let mut w = writer.lock().unwrap_or_else(|e| e.into_inner());
                if w.write_all(b"\x1b").and_then(|_| w.flush()).is_err() {
                    return;
                }
            }
            std::thread::sleep(TURN_END);
        });
    }
    drop(done);
    if !longest.is_zero() {
        // Disconnected once every thread is over.
        let _ = all_done.recv_timeout(longest + Duration::from_millis(100));
    }
}

/// Stop sessions' processes, not only their leaders, and reap the leaders:
/// once this returns they no longer write anywhere (merge-back of an AI task
/// reads the scratch right after). SIGHUP first, as a terminal hanging up
/// does, so shells save their history and agents their session; SIGKILL for
/// whatever is left after a grace period. `wait_leaders` then waits for the
/// leaders, bounded, for a process stuck in an uninterruptible syscall.
///
/// Unix: besides the groups, every process still in a leader's session is
/// signalled one by one, which reaches the shell's background jobs (their
/// own group) and an orphaned foreground job; only a process that called
/// `setsid` itself escapes, and the worktree sweep catches it by cwd.
/// Windows: the session's Job Object is terminated, which takes its whole
/// tree; without one (assignment failed), only the leader is killed.
fn close_sessions(mut handles: Vec<SessionHandle>, wait_leaders: bool) {
    if handles.is_empty() {
        return;
    }
    end_shared_turns(&mut handles);
    #[cfg(unix)]
    {
        let groups: Vec<libc::pid_t> = handles.iter().flat_map(session_groups).collect();
        let mut members = session_members(&handles);
        // A run's agent may start its commands in sessions of their own (Codex
        // does, with `setsid`): those are reached through the parent chain. A
        // terminal is left as it was: a job its user detached there may stay.
        let run_leaders: std::collections::HashSet<u32> = handles
            .iter()
            .filter(|h| matches!(h.io, SessionIo::Pipe { .. }))
            .filter_map(|h| h.leader)
            .collect();
        members.extend(descendants_of(&run_leaders, &members));
        let grace = Duration::from_millis(if wait_leaders { 500 } else { 100 });
        stop_groups(&groups, &members, grace, || {
            // Reap the leaders, so a zombie doesn't keep its group alive.
            for h in &mut handles {
                h.try_reap();
            }
        });
    }
    #[cfg(windows)]
    for h in &mut handles {
        if let Some(job) = &h.job {
            job.terminate();
        }
        h.kill_leader();
    }
    #[cfg(not(any(unix, windows)))]
    for h in &mut handles {
        h.kill_leader();
    }
    if !wait_leaders {
        return;
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    for h in &mut handles {
        while h.still_running() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// The process groups of a session. The leader runs in its own session and
/// group (portable-pty `setsid`s it); what it spawns stays in that group,
/// except jobs an interactive shell moves to their own, of which the
/// foreground one is the terminal's group — taken only while its leader is
/// still in this session, so a stale, reused id is never signalled. Survive:
/// a background job of the shell, a process that called `setsid`, and a
/// foreground job whose leader already exited.
#[cfg(unix)]
fn session_groups(h: &SessionHandle) -> Vec<libc::pid_t> {
    let Some(leader) = h.pid().map(|p| p as libc::pid_t) else {
        return Vec::new();
    };
    let mut groups = vec![leader];
    let foreground = h.foreground_group();
    if let Some(fg) = foreground {
        // SAFETY: plain syscall, no memory is shared with it.
        if fg != leader && unsafe { libc::getsid(fg) } == leader {
            groups.push(fg);
        }
    }
    groups
}

/// The processes still in the sessions' sessions, leaders excluded (their
/// group already covers them). Never pid ≤ 1, GitWand itself or a member of
/// GitWand's group.
#[cfg(unix)]
fn session_members(handles: &[SessionHandle]) -> Vec<libc::pid_t> {
    let leaders: std::collections::HashSet<u32> = handles.iter().filter_map(|h| h.leader).collect();
    members_of_leaders(&leaders)
}

/// The processes in the sessions the `leaders` lead, leaders excluded.
#[cfg(unix)]
fn members_of_leaders(leaders: &std::collections::HashSet<u32>) -> Vec<libc::pid_t> {
    if leaders.is_empty() {
        return Vec::new();
    }
    let own = std::process::id();
    // SAFETY: plain syscall.
    let own_group = unsafe { libc::getpgrp() };
    crate::process_tree::list_processes()
        .into_iter()
        .map(|p| p.pid)
        .filter(|&pid| pid > 1 && pid != own && !leaders.contains(&pid))
        .filter(|&pid| {
            crate::process_tree::session_of(pid).is_some_and(|sid| leaders.contains(&sid))
        })
        .filter_map(|pid| libc::pid_t::try_from(pid).ok())
        // SAFETY: plain syscall.
        .filter(|&pid| unsafe { libc::getpgid(pid) } != own_group)
        .collect()
}

/// The descendants of `leaders` (through the parent chain), leaders and
/// `already` excluded: an agent's commands started in sessions of their own,
/// which `members_of_leaders` does not see. Read before any signal, while the
/// chain is whole. Never pid ≤ 1, GitWand itself or a member of its group.
#[cfg(unix)]
fn descendants_of(
    leaders: &std::collections::HashSet<u32>,
    already: &[libc::pid_t],
) -> Vec<libc::pid_t> {
    if leaders.is_empty() {
        return Vec::new();
    }
    let own = std::process::id();
    // SAFETY: plain syscall.
    let own_group = unsafe { libc::getpgrp() };
    let procs = crate::process_tree::list_processes();
    procs
        .iter()
        .map(|p| p.pid)
        .filter(|&pid| pid > 1 && pid != own && !leaders.contains(&pid))
        .filter(|&pid| crate::process_tree::is_descendant(pid, leaders, &procs))
        .filter_map(|pid| libc::pid_t::try_from(pid).ok())
        .filter(|pid| !already.contains(pid))
        // SAFETY: plain syscall.
        .filter(|&pid| unsafe { libc::getpgid(pid) } != own_group)
        .collect()
}

/// SIGHUP `groups` and `pids`, give them up to `grace` to be gone, then
/// SIGKILL what is left. Every group member counts, not only the leaders: an
/// agent still saving its session after its shell exited gets the whole
/// grace period. `reap` runs before each check, for the caller to reap its
/// own children. An emptied group, or a pid gone, is not signalled again:
/// its id is free for reuse.
#[cfg(unix)]
fn stop_groups(
    groups: &[libc::pid_t],
    pids: &[libc::pid_t],
    grace: Duration,
    mut reap: impl FnMut(),
) {
    signal_groups(groups, libc::SIGHUP);
    signal_pids(pids, libc::SIGHUP);
    let deadline = Instant::now() + grace;
    let mut alive: Vec<libc::pid_t> = groups.to_vec();
    let mut alive_pids: Vec<libc::pid_t> = pids.to_vec();
    loop {
        reap();
        alive.retain(|&g| group_alive(g));
        alive_pids.retain(|&p| pid_alive(p));
        if (alive.is_empty() && alive_pids.is_empty()) || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    signal_groups(&alive, libc::SIGKILL);
    signal_pids(&alive_pids, libc::SIGKILL);
}

#[cfg(unix)]
fn pid_alive(pid: libc::pid_t) -> bool {
    // SAFETY: signal 0 only checks the pid exists. EPERM is a live process.
    let probed = unsafe { libc::kill(pid, 0) };
    probed == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(unix)]
fn signal_pids(pids: &[libc::pid_t], signal: libc::c_int) {
    let own = std::process::id() as libc::pid_t;
    for &pid in pids {
        // Never 0/-1 (groups, everyone), init or GitWand itself.
        if pid > 1 && pid != own {
            // SAFETY: plain syscall, no memory is shared with it.
            unsafe {
                libc::kill(pid, signal);
            }
        }
    }
}

#[cfg(unix)]
fn group_alive(pgid: libc::pid_t) -> bool {
    // SAFETY: signal 0 only checks the group has a member. Only ESRCH means
    // empty: EPERM (a setuid member, `sudo`) is a member still running.
    let probed = unsafe { libc::killpg(pgid, 0) };
    probed == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(unix)]
fn signal_groups(groups: &[libc::pid_t], signal: libc::c_int) {
    for &pgid in groups {
        // Never 0 (our own group), 1 (init's) or GitWand's own group.
        // SAFETY: plain syscalls, no memory is shared with them.
        if pgid > 1 && pgid != unsafe { libc::getpgrp() } {
            unsafe {
                libc::killpg(pgid, signal);
            }
        }
    }
}

/// A Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: every process the
/// session's leader starts stays in it, and terminating or closing it kills
/// the whole tree, grandchildren included (spec §8).
#[cfg(windows)]
pub(crate) mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    pub(crate) struct Job(HANDLE);

    // SAFETY: a job handle is a kernel object reference, usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// Creates a kill-on-close job and puts `pid` in it.
        pub(crate) fn assign(pid: u32) -> Result<Job, String> {
            // SAFETY: plain Win32 calls; every handle opened here is closed
            // on each path (the job's by `Drop`).
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return Err(format!(
                        "CreateJobObjectW: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let job = Job(handle);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err(format!(
                        "SetInformationJobObject: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err(format!("OpenProcess: {}", std::io::Error::last_os_error()));
                }
                let assigned = AssignProcessToJobObject(job.0, process);
                let err = std::io::Error::last_os_error();
                CloseHandle(process);
                if assigned == 0 {
                    return Err(format!("AssignProcessToJobObject: {err}"));
                }
                Ok(job)
            }
        }

        pub(crate) fn terminate(&self) {
            // SAFETY: the handle is open until `Drop`.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closed once, here. Kill-on-close ends what is left.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// Extra arguments for a first-class agent: Claude gets GitWand's hooks for
/// this launch only (`--settings`), unless the global install already has
/// them, so events never arrive twice.
pub(crate) fn agent_args(
    agent: &str,
    global_current: bool,
    settings: Option<&std::path::Path>,
) -> Vec<String> {
    match (agent, global_current, settings) {
        ("claude", false, Some(p)) => {
            vec!["--settings".to_string(), p.to_string_lossy().into_owned()]
        }
        _ => Vec::new(),
    }
}

/// The arguments that continue an agent's conversation: `resume` is the
/// agent's own id of it, or `last` for the agents whose id GitWand cannot
/// know, which find the most recent one of the folder themselves. Checked on
/// the real CLIs (2026-12-30). OpenCode has no `last`: its `--continue` takes
/// the repository's, which can be another worktree's.
pub(crate) fn resume_args(agent: &str, resume: &str) -> Result<Vec<String>, String> {
    use super::agent_runs::{check_agent_session_id, RunAgent};
    let by_id = |known: RunAgent, flag: &str| {
        check_agent_session_id(known, resume)
            .map(|()| vec![flag.to_string(), resume.to_string()])
            .map_err(|_| "That conversation cannot be continued: its id is not valid.".to_string())
    };
    match (agent, resume) {
        ("claude", _) => by_id(RunAgent::Claude, "--resume"),
        ("opencode", _) => by_id(RunAgent::Opencode, "--session"),
        ("codex", "last") => Ok(vec!["resume".to_string(), "--last".to_string()]),
        ("vibe", "last") => Ok(vec!["--continue".to_string()]),
        _ => Err("GitWand cannot continue this agent's conversations.".to_string()),
    }
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;

    use std::io::BufRead;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    #[test]
    fn agent_args_only_for_claude_without_current_global_hooks() {
        let p = std::path::Path::new("/d/claude-hooks.json");
        assert_eq!(
            agent_args("claude", false, Some(p)),
            vec!["--settings".to_string(), "/d/claude-hooks.json".into()]
        );
        assert!(agent_args("claude", true, Some(p)).is_empty());
        assert!(agent_args("claude", false, None).is_empty());
        assert!(agent_args("codex", false, Some(p)).is_empty());
    }

    #[test]
    fn resume_args_take_a_checked_id_or_the_folders_last() {
        let ok = |a, r| resume_args(a, r).unwrap().join(" ");
        assert_eq!(ok("claude", "0b1f2c3d-4e5f"), "--resume 0b1f2c3d-4e5f");
        assert_eq!(ok("opencode", "ses_d393Aff"), "--session ses_d393Aff");
        assert_eq!(ok("codex", "last"), "resume --last");
        assert_eq!(ok("vibe", "last"), "--continue");
        for (a, r) in [
            ("claude", "last"),
            ("claude", "--dangerously-skip-permissions"),
            ("opencode", "last"),
            ("opencode", "ses_a b"),
            ("codex", "0b1f2c3d-4e5f"),
            ("vibe", "--trust"),
            ("antigravity", "last"),
            ("zsh", "last"),
        ] {
            assert!(resume_args(a, r).is_err(), "{a} {r}");
        }
    }

    fn alive(pid: libc::pid_t) -> bool {
        // SAFETY: signal 0 only checks the pid exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// A leader in its own group, with a child that outlives a plain kill of
    /// the leader, like an agent's subprocess. Returns (leader, child pid).
    fn spawn_group(script: &str) -> (std::process::Child, libc::pid_t) {
        let mut leader = Command::new("sh")
            .args(["-c", script])
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufReader::new(leader.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let child: libc::pid_t = line.trim().parse().unwrap();
        assert!(alive(child));
        (leader, child)
    }

    pub(crate) fn scratch_dir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("gitwand-term-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    fn spec(cwd: &std::path::Path, kind: SpawnKind, env: HashMap<String, String>) -> SpawnSpec {
        SpawnSpec {
            cwd: cwd.to_path_buf(),
            shown: None,
            identity: None,
            kind,
            env,
            guarded: false,
            cols: 80,
            rows: 24,
        }
    }

    fn sh(command: &str) -> SpawnKind {
        SpawnKind::Command {
            command: command.into(),
            shell: Some("/bin/sh".into()),
        }
    }

    /// Runs a session to its end: (all output, exit code).
    fn run(name: &str, kind: SpawnKind, env: HashMap<String, String>) -> (String, Option<i32>) {
        let dir = scratch_dir(name);
        let out = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&out);
        let (tx, rx) = std::sync::mpsc::channel();
        spawn_session(
            spec(&dir, kind, env),
            split_sink(
                move |c| {
                    sink.lock().unwrap().push_str(&c);
                    true
                },
                move |code| {
                    let _ = tx.send(code);
                },
            ),
        )
        .unwrap();
        let code = rx.recv_timeout(Duration::from_secs(10)).expect("no exit");
        let out = out.lock().unwrap().clone();
        (out, code)
    }

    #[test]
    fn command_exit_code_arrives_after_output() {
        let (out, code) = run("exit3", sh("printf hello; exit 3"), HashMap::new());
        assert!(out.contains("hello"), "output: {out:?}");
        assert_eq!(code, Some(3));
        let (_, code) = run("exit7", sh("exit 7"), HashMap::new());
        assert_eq!(code, Some(7));
    }

    /// What `terminal_open` sends on its one channel: chunks, then exactly
    /// one exit, last — one channel, so IPC keeps that order.
    #[test]
    fn channel_events_end_with_the_exit() {
        let dir = scratch_dir("events");
        let events = Arc::new(Mutex::new(Vec::<TerminalEvent>::new()));
        let (tx, rx) = std::sync::mpsc::channel();
        let sink = Arc::clone(&events);
        spawn_session(
            spec(&dir, sh("printf out; exit 4"), HashMap::new()),
            Box::new(move |e: TerminalEvent| {
                let exit = matches!(e, TerminalEvent::Exit { .. });
                sink.lock().unwrap().push(e);
                if exit {
                    let _ = tx.send(());
                }
                true
            }),
        )
        .unwrap();
        rx.recv_timeout(Duration::from_secs(10)).expect("no exit");
        let events = events.lock().unwrap();
        let (last, chunks) = events.split_last().unwrap();
        assert!(
            matches!(last, TerminalEvent::Exit { code: Some(4), .. }),
            "{last:?}"
        );
        assert!(chunks
            .iter()
            .all(|e| matches!(e, TerminalEvent::Chunk { .. })));
        assert_eq!(
            serde_json::to_string(last).unwrap(),
            r#"{"type":"exit","code":4}"#
        );
    }

    #[test]
    fn command_sees_allowlisted_env() {
        let env = HashMap::from([("GITWAND_WORKTREE_NAME".to_string(), "fix login".to_string())]);
        let (out, code) = run("env", sh("printf %s \"$GITWAND_WORKTREE_NAME\""), env);
        assert!(out.contains("fix login"), "output: {out:?}");
        assert_eq!(code, Some(0));
    }

    fn live_record() -> Arc<SessionRecord> {
        Arc::new(SessionRecord {
            cwd: "/repo".to_string(),
            kind: "shell".to_string(),
            size: Mutex::new((80, 24)),
            output: Mutex::new(SessionOutput {
                buffer: ReplayBuffer::default(),
                sink: Some(Box::new(|_| true)),
                exit: None,
                limit_passed: None,
            }),
        })
    }

    /// `terminal_open` runs off the main thread: a reload may come before its
    /// session is added, and `detach_all` has then already run.
    #[test]
    fn a_session_added_after_a_reload_waits_for_the_new_page() {
        let label = "terminal-reload-add";
        let mut registry = Registry::default();
        let old = Page::of(label);
        registry.listed_by = Some(old.clone());
        let (before, after) = (live_record(), live_record());
        assert!(registry.add(1, &before, Some(&old)));
        assert!(before.output().sink.is_some());

        crate::page::replaced(label);
        // The old page listed the sessions, the new one has not yet.
        assert!(registry.add(2, &after, Some(&old)));
        assert!(after.output().sink.is_none(), "the old page's channel");
        assert!(registry.records.contains_key(&2));
    }

    #[test]
    fn a_session_no_page_would_find_is_not_added() {
        let label = "terminal-reload-listed";
        let mut registry = Registry::default();
        let old = Page::of(label);
        crate::page::replaced(label);
        let new = Page::of(label);
        registry.listed_by = Some(new.clone());
        assert!(!registry.add(1, &live_record(), Some(&old)));
        assert!(registry.records.is_empty());
        assert!(registry.add(2, &live_record(), Some(&new)));
        assert!(registry.add(3, &live_record(), None));
    }

    /// The registry is global and remembers one listing page: a test that lists
    /// for a page holds this, and starts with none.
    pub(crate) fn page_listing() -> std::sync::MutexGuard<'static, ()> {
        static ONE: Mutex<()> = Mutex::new(());
        let guard = ONE.lock().unwrap_or_else(|e| e.into_inner());
        lock_registry().listed_by = None;
        guard
    }

    /// The two outcomes with real programs, and the reload in the middle of
    /// the spawn.
    #[test]
    fn a_reload_during_a_spawn_leaves_no_program_without_a_tab() {
        let _listing = page_listing();
        let label = "terminal-reload-spawn";
        let dir = scratch_dir("reload-spawn");
        let sleep = || spec(&dir, sh("sleep 30"), HashMap::new());
        let open = |page: &Page| spawn_session_for(Some(page), sleep(), Box::new(|_| true));

        let old = Page::of(label);
        crate::page::replaced(label);
        let waiting = open(&old).unwrap();
        assert!(find_record(waiting).unwrap().output().sink.is_none());
        let new = Page::of(label);
        assert!(list_sessions_for(Some(new.clone()))
            .iter()
            .any(|s| s.id == waiting));

        // Listed: too late for the old page, whenever its session comes.
        assert_eq!(open(&old).unwrap_err(), PAGE_GONE);
        for sid in recorded_sessions_under(&dir) {
            let kept = lock_sessions().values().any(|h| h.leader == Some(sid));
            assert!(kept || unsafe { libc::kill(sid as libc::pid_t, 0) } != 0);
        }
        let live = open(&new).unwrap();
        assert!(find_record(live).unwrap().output().sink.is_some());

        close_session_ids(&[waiting, live]);
        assert!(sessions_under(&dir).is_empty());
    }

    #[test]
    fn session_env_carries_the_hook_variables() {
        let (port, token) = crate::commands::agent_hooks::ensure_global_for_tests();
        let dir = scratch_dir("hook-env");
        let out = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&out);
        let (tx, rx) = std::sync::mpsc::channel();
        let id = spawn_session(
            spec(
                &dir,
                sh("printf '%s|%s|%s' \"$GITWAND_SESSION\" \"$GITWAND_HOOK_URL\" \"$GITWAND_HOOK_NONCE\""),
                HashMap::new(),
            ),
            split_sink(
                move |c| {
                    sink.lock().unwrap().push_str(&c);
                    true
                },
                move |code| {
                    let _ = tx.send(code);
                },
            ),
        )
        .unwrap();
        rx.recv_timeout(Duration::from_secs(10)).expect("no exit");
        let out = out.lock().unwrap().clone();
        assert!(
            out.contains(&format!("{id}|http://127.0.0.1:{port}/hook|{token}")),
            "output: {out:?}"
        );
    }

    #[test]
    fn a_pty_exit_releases_its_held_permission_requests() {
        use crate::commands::agent_permissions::{
            global_hub_for_tests, global_test_events, summarize, Outcome, PermissionEvent,
            ResolvedBy,
        };
        let hub = global_hub_for_tests();
        hub.attach();
        let dir = scratch_dir("perm-exit");
        let (tx, rx) = std::sync::mpsc::channel();
        let id = spawn_session(
            spec(&dir, sh("sleep 1"), HashMap::new()),
            split_sink(
                |_| true,
                move |code| {
                    let _ = tx.send(code);
                },
            ),
        )
        .unwrap();
        let input = serde_json::json!({ "command": "ls" });
        let (request_id, held) = hub
            .hold(
                id,
                "Bash",
                input.clone(),
                summarize("Bash", &input, None),
                Instant::now(),
            )
            .expect("held");
        rx.recv_timeout(Duration::from_secs(10)).expect("no exit");
        assert!(matches!(
            held.recv_timeout(Duration::from_secs(2)),
            Ok(Outcome::NoDecision)
        ));
        let seen = global_test_events();
        // The global hub outlives this test: left attached, any later test
        // posting a PermissionRequest through `bind` would see it held.
        hub.detach(Instant::now());
        assert!(
            seen.contains(&PermissionEvent::Resolved {
                request_id,
                by: ResolvedBy::Exited
            }),
            "{seen:?}"
        );
    }

    #[test]
    fn callers_cannot_set_the_hook_variables() {
        let dir = scratch_dir("hook-env-refused");
        let env = HashMap::from([("GITWAND_HOOK_URL".to_string(), "http://evil".to_string())]);
        let err =
            spawn_session(spec(&dir, sh("true"), env), split_sink(|_| true, |_| {})).unwrap_err();
        assert!(err.contains("GITWAND_HOOK_URL"), "{err}");
    }

    #[test]
    fn env_outside_allowlist_is_refused() {
        let dir = scratch_dir("env-refused");
        let env = HashMap::from([("ANTHROPIC_API_KEY".to_string(), "x".to_string())]);
        let err =
            spawn_session(spec(&dir, sh("true"), env), split_sink(|_| true, |_| {})).unwrap_err();
        assert!(err.contains("ANTHROPIC_API_KEY"), "{err}");
    }

    #[test]
    fn session_records_canonical_cwd_and_leader() {
        let dir = scratch_dir("leader");
        let id = spawn_session(
            spec(&dir, sh("sleep 5"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        let handle = lock_sessions().remove(&id).expect("session registered");
        assert_eq!(handle.cwd, dir);
        assert!(handle.leader.is_some());
        close_sessions(vec![handle], true);
    }

    #[test]
    fn close_kills_background_job_in_own_group() {
        let dir = scratch_dir("bgjob");
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let id = spawn_session(
            spec(
                &dir,
                sh("set -m; sleep 300 & echo BG:$!; wait"),
                HashMap::new(),
            ),
            split_sink(move |c| tx.send(c).is_ok(), |_| {}),
        )
        .unwrap();
        let mut out = String::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        let bg: libc::pid_t = loop {
            if let Some(rest) = out.split("BG:").nth(1) {
                let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
                if rest.len() > digits.len() && !digits.is_empty() {
                    break digits.parse().unwrap();
                }
            }
            assert!(Instant::now() < deadline, "no BG pid in {out:?}");
            if let Ok(c) = rx.recv_timeout(Duration::from_millis(100)) {
                out.push_str(&c);
            }
        };
        let leader = lock_sessions().get(&id).unwrap().leader.unwrap() as libc::pid_t;
        assert!(alive(bg));
        // SAFETY: plain syscall.
        assert_ne!(
            unsafe { libc::getpgid(bg) },
            leader,
            "job control must move it"
        );

        let leaders = close_session_ids(&[id]);
        assert!(leaders.contains(&(leader as u32)));
        assert!(wait_gone(bg), "the background job must be stopped too");
    }

    fn count_of(id: u64) -> Active {
        active_among(|other| other == id)
    }

    fn until(what: &str, mut ok: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !ok() {
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    const SHELL: Active = Active {
        shells: 1,
        agents: 0,
        runs: 0,
    };
    const AGENT: Active = Active {
        shells: 0,
        agents: 1,
        runs: 0,
    };
    const RUN: Active = Active {
        shells: 0,
        agents: 0,
        runs: 1,
    };

    #[test]
    fn a_shell_counts_while_it_runs_something_and_not_at_its_prompt() {
        let dir = scratch_dir("active-shell");
        let shell = SpawnKind::Shell(Some("/bin/sh".into()));
        let (tx, rx) = std::sync::mpsc::channel();
        let sink = split_sink(move |c| tx.send(c).is_ok(), |_| {});
        let id = spawn_session(spec(&dir, shell, HashMap::new()), sink).unwrap();
        // The answer, not the echo of what is typed.
        let ready = |mark: &str| {
            let mut seen = String::new();
            until(mark, || {
                seen.extend(rx.try_iter());
                seen.contains(mark)
            });
        };
        terminal_write(id, "echo re''ady\n".into()).unwrap();
        ready("ready");
        until("idle at the prompt", || count_of(id) == Active::default());
        terminal_write(id, "sleep 60\n".into()).unwrap();
        until("busy", || count_of(id) == SHELL);
        terminal_write(id, "\u{3}".into()).unwrap();
        until("idle again", || count_of(id) == Active::default());
        close_session_ids(&[id]);
        assert_eq!(count_of(id), Active::default());
    }

    #[test]
    fn agents_commands_and_runs_always_count_until_they_exit() {
        let dir = scratch_dir("active-others");
        // A hook's command has no prompt: its shell is in the foreground.
        let id = spawn_session(
            spec(&dir, sh("sleep 60"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        assert_eq!(count_of(id), SHELL);
        // The same session, had it been opened for an agent.
        {
            let mut registry = lock_registry();
            let old = registry.records.remove(&id).unwrap();
            let agent = SessionRecord {
                cwd: old.cwd.clone(),
                kind: "claude".to_string(),
                size: Mutex::new((80, 24)),
                output: Mutex::new(SessionOutput {
                    buffer: ReplayBuffer::default(),
                    sink: None,
                    exit: None,
                    limit_passed: None,
                }),
            };
            registry.records.insert(id, Arc::new(agent));
        }
        assert_eq!(count_of(id), AGENT);
        // The leader is gone, and something else keeps the terminal open.
        let leader = lock_sessions()[&id].leader.unwrap() as libc::pid_t;
        signal_pids(&[leader], libc::SIGKILL);
        until("an exited session", || count_of(id) == Active::default());
        close_session_ids(&[id]);

        let (run, spec) = pipe_spec(&dir, "sleep 60", None);
        spawn_pipe_session(spec, split_sink(|_| true, |_| {})).unwrap();
        assert_eq!(count_of(run), RUN);
        close_session_ids(&[run]);
        assert_eq!(count_of(run), Active::default());
    }

    #[test]
    fn quitting_does_not_wait_for_a_process_that_ignores_the_hang_up() {
        let dir = scratch_dir("quit-stubborn");
        let (tx, rx) = std::sync::mpsc::channel();
        let id = spawn_session(
            spec(
                &dir,
                sh("trap '' HUP; echo pid $$; while :; do sleep 1; done"),
                HashMap::new(),
            ),
            split_sink(move |c| tx.send(c).is_ok(), |_| {}),
        )
        .unwrap();
        let mut seen = String::new();
        until("its pid", || {
            seen.extend(rx.try_iter());
            seen.contains("pid ")
        });
        let handle = lock_sessions().remove(&id).unwrap();
        let leader = handle.leader.unwrap() as libc::pid_t;
        let start = Instant::now();
        close_sessions(vec![handle], false);
        assert!(start.elapsed() < Duration::from_secs(2));
        // Killed, and still to be reaped: nothing waited for it.
        let mut status = 0;
        // SAFETY: `leader` is a child of this process, not reaped yet.
        assert_eq!(unsafe { libc::waitpid(leader, &mut status, 0) }, leader);
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGKILL);
        lock_registry().remove(id);
    }

    #[test]
    fn nothing_starts_once_gitwand_is_quitting() {
        let mut registry = Registry {
            closing: true,
            ..Registry::default()
        };
        assert!(!registry.would_be_found(None));
        assert!(!registry.add(1, &live_record(), None));
        assert!(registry.records.is_empty());
    }

    #[test]
    fn sessions_under_matches_by_cwd() {
        let a = scratch_dir("under-a");
        let ab = scratch_dir("under-a-b");
        let open = |d: &std::path::Path| {
            spawn_session(
                spec(d, sh("sleep 30"), HashMap::new()),
                split_sink(|_| true, |_| {}),
            )
            .unwrap()
        };
        let (ia, iab) = (open(&a), open(&ab));
        assert_eq!(sessions_under(&a), vec![ia]);
        assert_eq!(sessions_under(&ab), vec![iab]);
        close_session_ids(&[ia, iab]);
        assert!(sessions_under(&a).is_empty());
    }

    fn wait_gone(pid: libc::pid_t) -> bool {
        // An orphan is reaped by init, asynchronously.
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        !alive(pid)
    }

    #[test]
    fn stopping_the_group_takes_the_leaders_children_too() {
        // The child ignores SIGHUP: only the SIGKILL that follows stops it.
        let (mut leader, child) = spawn_group("(trap '' HUP; sleep 30) & echo $!; wait");
        let leader_pid = leader.id() as libc::pid_t;

        stop_groups(&[leader_pid], &[], Duration::from_millis(500), || {
            let _ = leader.try_wait();
        });
        leader.wait().unwrap();
        assert!(wait_gone(child), "the leader's child must be killed too");
    }

    #[test]
    fn stopping_the_group_gives_children_the_grace_period_too() {
        // The leader exits at once on SIGHUP; its child needs 200 ms to
        // "save" before exiting, like an agent writing its session.
        let marker =
            std::env::temp_dir().join(format!("gitwand-term-grace-{}", std::process::id()));
        // The child prints its pid only once its trap is set.
        let script = format!(
            r#"sh -c 'trap "sleep 0.2; echo saved > {}; exit 0" HUP; echo $$; while :; do sleep 0.05; done' & trap 'exit 0' HUP; wait"#,
            marker.display()
        );
        let (mut leader, child) = spawn_group(&script);
        let leader_pid = leader.id() as libc::pid_t;

        // Far above the 200 ms: a busy machine needs more than 500 ms for it.
        // The wait ends as soon as the group is gone.
        stop_groups(&[leader_pid], &[], Duration::from_secs(10), || {
            let _ = leader.try_wait();
        });
        let _ = leader.wait();
        assert!(wait_gone(child));
        assert_eq!(
            std::fs::read_to_string(&marker).unwrap_or_default(),
            "saved\n",
            "the child must get to finish before SIGKILL"
        );
        let _ = std::fs::remove_file(marker);
    }

    #[test]
    fn stopping_the_group_hangs_up_before_killing() {
        let marker = std::env::temp_dir().join(format!("gitwand-term-hup-{}", std::process::id()));
        let script = format!(
            "trap 'echo hup > {}; exit 0' HUP; sleep 30 & echo $!; wait",
            marker.display()
        );
        let (mut leader, child) = spawn_group(&script);
        let leader_pid = leader.id() as libc::pid_t;

        let mut status = None;
        stop_groups(&[leader_pid], &[], Duration::from_millis(500), || {
            if status.is_none() {
                status = leader.try_wait().unwrap();
            }
        });
        let status = status.or_else(|| leader.wait().ok()).unwrap();
        assert!(status.success(), "the leader exits on its own on SIGHUP");
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "hup\n");
        assert!(wait_gone(child));
        let _ = std::fs::remove_file(marker);
    }

    // --- Sessions that outlive their page ---------------------------------

    #[test]
    fn replay_buffer_keeps_the_last_mib() {
        let mut b = ReplayBuffer::default();
        let chunk = "x".repeat(8 * 1024);
        for _ in 0..(3 * REPLAY_CAP / 2 / chunk.len()) {
            b.push(&chunk);
        }
        assert_eq!(b.as_str().len(), REPLAY_CAP);
    }

    #[test]
    fn replay_buffer_trims_to_the_next_line() {
        let line = format!("L{}\n", ".".repeat(98));
        assert_eq!(line.len(), 100);
        let mut b = ReplayBuffer::default();
        // About 50 bytes over the cap: the byte cut falls inside the first line.
        let lines = (REPLAY_CAP + 50) / 100;
        for _ in 0..lines {
            b.push(&line);
        }
        assert!(lines * 100 > REPLAY_CAP);
        assert!(b.as_str().starts_with('L'), "{:?}", &b.as_str()[..20]);
        assert_eq!(b.as_str().len(), (lines - 1) * 100);

        // No `\n` in the first 4 KiB of what remains: the byte cut stays.
        let mut b = ReplayBuffer::default();
        let mut text = "z".repeat(50);
        text.push_str(&"x".repeat(TRIM_LINE_WINDOW + 1000));
        text.push('\n');
        text.push_str(&"x".repeat(REPLAY_CAP - TRIM_LINE_WINDOW - 1001));
        assert_eq!(text.len(), REPLAY_CAP + 50);
        b.push(&text);
        assert_eq!(b.as_str().len(), REPLAY_CAP);
        assert!(b.as_str().starts_with('x'));
    }

    #[test]
    fn replay_buffer_cuts_on_a_char_boundary() {
        let mut b = ReplayBuffer::default();
        b.push(&"é".repeat(REPLAY_CAP / 2));
        // 1 MiB + 1 byte: the byte cut falls inside the first `é`.
        b.push("a");
        let s = b.as_str();
        assert!(std::str::from_utf8(s.as_bytes()).is_ok());
        assert!(s.len() <= REPLAY_CAP);
        assert!(s.starts_with('é') && s.ends_with('a'));
    }

    #[test]
    fn prune_ended_caps_count_and_age() {
        let now = Instant::now() + Duration::from_secs(3600);
        let fresh: Vec<(u64, Instant)> = (1..=17).map(|i| (i, now)).collect();
        assert_eq!(prune_ended(&fresh, now), vec![1]);
        let old = [
            (1, now - Duration::from_secs(601)),
            (2, now - Duration::from_secs(599)),
        ];
        assert_eq!(prune_ended(&old, now), vec![1]);
    }

    /// Collects a sink's events; `rx` sees each one as it arrives.
    pub(crate) fn collecting_sink() -> (
        EventSink,
        Arc<Mutex<Vec<TerminalEvent>>>,
        std::sync::mpsc::Receiver<TerminalEvent>,
    ) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let store = Arc::clone(&events);
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: EventSink = Box::new(move |e: TerminalEvent| {
            store.lock().unwrap().push(e.clone());
            let _ = tx.send(e);
            true
        });
        (sink, events, rx)
    }

    /// A sink whose consumer is gone from the first event on.
    fn gone_sink() -> EventSink {
        Box::new(|_| false)
    }

    fn info(id: u64) -> Option<TerminalSessionInfo> {
        list_sessions().into_iter().find(|s| s.id == id)
    }

    fn wait_ended(id: u64) -> TerminalSessionInfo {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(s) = info(id).filter(|s| !s.alive) {
                return s;
            }
            assert!(Instant::now() < deadline, "session {id} never ended");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_exit(rx: &std::sync::mpsc::Receiver<TerminalEvent>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(TerminalEvent::Exit { .. }) => return,
                Ok(_) => {}
                Err(_) => panic!("no exit"),
            }
        }
    }

    #[test]
    fn output_without_sink_is_buffered_and_never_blocks() {
        let dir = scratch_dir("no-sink");
        let id = spawn_session(
            spec(
                &dir,
                sh("head -c 3145728 /dev/zero | tr '\\000' x; echo DONE"),
                HashMap::new(),
            ),
            gone_sink(),
        )
        .unwrap();
        let ended = wait_ended(id);
        assert_eq!(ended.exit_code, Some(0));
        let (sink, events, rx) = collecting_sink();
        attach_session(id, sink).unwrap();
        wait_exit(&rx);
        let events = events.lock().unwrap();
        match &events[..] {
            [TerminalEvent::Replay { data }, TerminalEvent::Exit { code: Some(0), .. }] => {
                assert!(
                    data.trim_end().ends_with("DONE"),
                    "{:?}",
                    &data[data.len() - 20..]
                );
                assert!(data.len() <= REPLAY_CAP);
            }
            other => panic!("{:?}", other.len()),
        }
    }

    #[test]
    fn reattach_has_no_gap_and_no_duplicate() {
        let dir = scratch_dir("reattach");
        let (sink_a, _, rx_a) = collecting_sink();
        let id = spawn_session(
            spec(
                &dir,
                sh("i=0; while [ $i -lt 2000 ]; do echo $i; i=$((i+1)); done; sleep 1"),
                HashMap::new(),
            ),
            sink_a,
        )
        .unwrap();
        rx_a.recv_timeout(Duration::from_secs(10)).expect("a chunk");
        detach(id);
        let (sink_b, events_b, rx_b) = collecting_sink();
        attach_session(id, sink_b).unwrap();
        wait_exit(&rx_b);
        let events = events_b.lock().unwrap();
        let mut text = String::new();
        let mut exits = 0;
        for (i, e) in events.iter().enumerate() {
            match e {
                TerminalEvent::Replay { data } => {
                    assert_eq!(i, 0, "the replay comes first");
                    text.push_str(data);
                }
                TerminalEvent::Chunk { data } => text.push_str(data),
                TerminalEvent::Exit { .. } => exits += 1,
            }
        }
        assert_eq!(exits, 1);
        assert!(matches!(events.last(), Some(TerminalEvent::Exit { .. })));
        let got: Vec<String> = text
            .lines()
            .map(|l| l.trim_end_matches('\r').to_string())
            .filter(|l| !l.is_empty())
            .collect();
        let want: Vec<String> = (0..2000).map(|i| i.to_string()).collect();
        assert_eq!(got, want);
    }

    #[test]
    fn ended_session_is_listed_then_gone_after_attach() {
        let dir = scratch_dir("ended-listed");
        let id = spawn_session(
            spec(&dir, sh("printf out; exit 5"), HashMap::new()),
            gone_sink(),
        )
        .unwrap();
        let ended = wait_ended(id);
        assert_eq!(ended.exit_code, Some(5));
        assert_eq!(ended.kind, "command");
        assert_eq!(ended.cwd, dir.to_string_lossy());
        let (sink, events, _rx) = collecting_sink();
        attach_session(id, sink).unwrap();
        let events = events.lock().unwrap().clone();
        match &events[..] {
            [TerminalEvent::Replay { data }, TerminalEvent::Exit { code: Some(5), .. }] => {
                assert!(data.starts_with("out"), "{data:?}");
            }
            other => panic!("{other:?}"),
        }
        assert!(info(id).is_none());
        let (sink, _, _) = collecting_sink();
        assert_eq!(
            attach_session(id, sink),
            Err("session not found".to_string())
        );
    }

    #[test]
    fn close_removes_an_ended_session() {
        let dir = scratch_dir("close-ended");
        let id = spawn_session(
            spec(&dir, sh("printf out; exit 5"), HashMap::new()),
            gone_sink(),
        )
        .unwrap();
        wait_ended(id);
        tauri::async_runtime::block_on(terminal_close(id)).unwrap();
        assert!(info(id).is_none());
        assert_eq!(
            tauri::async_runtime::block_on(terminal_close(u64::MAX)),
            Ok(())
        );
    }

    #[test]
    fn attach_unknown_id_is_an_error() {
        let (sink, _, _) = collecting_sink();
        assert_eq!(
            attach_session(u64::MAX, sink),
            Err("session not found".to_string())
        );
    }

    #[test]
    fn failed_send_keeps_the_reader_going() {
        let dir = scratch_dir("failed-send");
        let id = spawn_session(
            spec(
                &dir,
                sh("printf BEFORE; sleep 0.3; printf AFTER"),
                HashMap::new(),
            ),
            gone_sink(),
        )
        .unwrap();
        wait_ended(id);
        let (sink, events, _rx) = collecting_sink();
        attach_session(id, sink).unwrap();
        let events = events.lock().unwrap();
        match events.first() {
            Some(TerminalEvent::Replay { data }) => {
                assert!(data.contains("AFTER"), "{data:?}")
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn run_hook_sessions_are_listed_as_command() {
        let dir = scratch_dir("listed-live");
        let id = spawn_session(
            spec(&dir, sh("sleep 30"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        let s = info(id).expect("listed");
        assert_eq!(
            (s.kind.as_str(), s.alive, s.exit_code, s.cols, s.rows),
            ("command", true, None, 80, 24)
        );
        terminal_resize(id, 100, 30).unwrap();
        let s = info(id).expect("listed");
        assert_eq!((s.cols, s.rows), (100, 30));
        close_session_ids(&[id]);
        assert!(info(id).is_none());
    }

    #[test]
    fn exit_and_attach_race_never_loses_the_session() {
        let dir = scratch_dir("race");
        for i in 0..50 {
            let id = spawn_session(spec(&dir, sh("exit 0"), HashMap::new()), gone_sink()).unwrap();
            // Every other iteration forces the window: the output lock is held
            // until the reader is past EOF (its PTY handle gone, so it waits
            // in `deliver_exit`) and the attach has looked the record up, so
            // both contend for the lock at once.
            // The program prints nothing: the reader never needs this lock
            // before EOF.
            let held = (i % 2 == 0).then(|| find_record(id).expect("registered"));
            let guard = held.as_ref().map(|record| record.output());
            if guard.is_some() {
                let deadline = Instant::now() + Duration::from_secs(10);
                while lock_sessions().contains_key(&id) {
                    assert!(Instant::now() < deadline, "reader never reached EOF");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
            let events = Arc::new(Mutex::new(Vec::<TerminalEvent>::new()));
            let (tx, rx) = std::sync::mpsc::channel();
            let store = Arc::clone(&events);
            let attacher = std::thread::spawn(move || loop {
                let (store, tx) = (Arc::clone(&store), tx.clone());
                let sink: EventSink = Box::new(move |e: TerminalEvent| {
                    store.lock().unwrap().push(e.clone());
                    let _ = tx.send(e);
                    true
                });
                if attach_session(id, sink).is_ok() {
                    return;
                }
                std::thread::yield_now();
            });
            if guard.is_some() {
                // Let the attach reach the lock, then release both at once.
                std::thread::sleep(Duration::from_millis(20));
                drop(guard);
            }
            attacher.join().unwrap();
            wait_exit(&rx);
            let exits = events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| matches!(e, TerminalEvent::Exit { .. }))
                .count();
            assert_eq!(exits, 1);
            assert!(info(id).is_none());
        }
    }

    #[test]
    fn replay_buffer_compact_keeps_the_text_and_drops_the_rest() {
        let mut b = ReplayBuffer::default();
        b.push(&"x".repeat(REPLAY_CAP / 2));
        b.push(&"y".repeat(REPLAY_CAP / 2 + 1000));
        let before = b.as_str().to_string();
        assert!(b.buf.len() > REPLAY_CAP, "a trim leaves a dead prefix");
        b.compact();
        assert_eq!(b.as_str(), before);
        assert!(b.buf.capacity() <= REPLAY_CAP + 64, "{}", b.buf.capacity());
    }

    fn ended_record() -> Arc<SessionRecord> {
        Arc::new(SessionRecord {
            cwd: "/x".into(),
            kind: "command".into(),
            size: Mutex::new((80, 24)),
            output: Mutex::new(SessionOutput {
                buffer: ReplayBuffer::default(),
                sink: None,
                exit: Some(Some(0)),
                limit_passed: None,
            }),
        })
    }

    /// A local registry: pruning the global one with a far `now` would drop
    /// the ended sessions of tests running in parallel.
    #[test]
    fn an_expired_ended_record_is_not_attachable() {
        let now = Instant::now() + Duration::from_secs(3600);
        let mut registry = Registry::default();
        registry.records.insert(1, ended_record());
        registry.records.insert(2, ended_record());
        registry
            .ended
            .push((1, now - ENDED_TTL - Duration::from_secs(1)));
        registry.ended.push((2, now - Duration::from_secs(1)));
        assert!(attachable(&mut registry, 1, now).is_none());
        assert!(attachable(&mut registry, 2, now).is_some());
        assert!(!registry.records.contains_key(&1));
    }

    #[test]
    fn terminal_event_serializes_replay() {
        assert_eq!(
            serde_json::to_string(&TerminalEvent::Replay { data: "a".into() }).unwrap(),
            r#"{"type":"replay","data":"a"}"#
        );
        let info = TerminalSessionInfo {
            id: 1,
            cwd: "/x".into(),
            kind: "shell".into(),
            alive: false,
            exit_code: Some(2),
            cols: 80,
            rows: 24,
        };
        assert_eq!(
            serde_json::to_string(&info).unwrap(),
            r#"{"id":1,"cwd":"/x","kind":"shell","alive":false,"exitCode":2,"cols":80,"rows":24}"#
        );
    }

    // --- Private modes a trim drops ---------------------------------------

    fn modes_after(chunks: &[&str]) -> String {
        let mut t = ModeTracker::default();
        for c in chunks {
            t.feed(c.as_bytes());
        }
        t.prefix()
    }

    #[test]
    fn mode_tracker_prefixes_the_modes_not_in_their_default_state() {
        assert_eq!(modes_after(&[]), "");
        assert_eq!(
            modes_after(&["\x1b[?2004h\x1b[?1049h\x1b[?25l\x1b[?1002h"]),
            "\x1b[?1049h\x1b[?1002h\x1b[?25l\x1b[?2004h"
        );
        // Every tracked flag, in the fixed order.
        assert_eq!(
            modes_after(&["\x1b[?2026;2004;1006;1004;25;7;6;1h"]),
            "\x1b[?1h\x1b[?6h\x1b[?1004h\x1b[?1006h\x1b[?2004h\x1b[?2026h"
        );
        assert_eq!(modes_after(&["\x1b[?7l"]), "\x1b[?7l");
    }

    #[test]
    fn mode_tracker_reads_several_params_and_sequences_split_across_feeds() {
        assert_eq!(
            modes_after(&["\x1b", "[", "?10", "00;10", "06h"]),
            "\x1b[?1000h\x1b[?1006h"
        );
        assert_eq!(
            modes_after(&["\x1b[?1000;1006h", "\x1b[?1000l"]),
            "\x1b[?1006h"
        );
    }

    #[test]
    fn mode_tracker_set_then_reset_leaves_nothing() {
        assert_eq!(modes_after(&["\x1b[?2004h", "text", "\x1b[?2004l"]), "");
        assert_eq!(modes_after(&["\x1b[?1049h\x1b[?47l"]), "");
        // A second alt-screen set while on keeps the first (the emulator ignores it).
        assert_eq!(modes_after(&["\x1b[?47h\x1b[?1049h"]), "\x1b[?47h");
        assert_eq!(modes_after(&["\x1b[?1000h\x1b[?1003h"]), "\x1b[?1003h");
        assert_eq!(modes_after(&["\x1b[?1003h\x1b[?1000l"]), "");
    }

    #[test]
    fn mode_tracker_ignores_what_the_emulator_ignores() {
        // Not private, another prefix, an untracked mode.
        assert_eq!(
            modes_after(&["\x1b[2004h\x1b[>2004h\x1b[??2004h\x1b[?1015h"]),
            ""
        );
        // Inside a DCS string.
        assert_eq!(modes_after(&["\x1bP\x1b[?2004h\x1b\\"]), "");
        // A full reset (RIS) puts every mode back.
        assert_eq!(modes_after(&["\x1b[?2004h\x1b[?1049h\x1bc"]), "");
        // An OSC body ends at the ESC that starts the next sequence.
        assert_eq!(modes_after(&["\x1b]0;title\x07\x1b[?2004h"]), "\x1b[?2004h");
    }

    #[test]
    fn mode_tracker_follows_a_soft_reset_as_the_emulator_does() {
        // DECSTR resets 1, 6, 7 and 25 (emulator `softReset`), nothing else.
        assert_eq!(
            modes_after(&["\x1b[?1;6;2004;1000;1049h\x1b[?7;25l", "\x1b[!p"]),
            "\x1b[?1049h\x1b[?1000h\x1b[?2004h"
        );
        // Split, and with a param: still DECSTR.
        assert_eq!(modes_after(&["\x1b[?25l\x1b[", "!", "p"]), "");
        assert_eq!(modes_after(&["\x1b[?25l\x1b[0!p"]), "");
        // Another prefix or intermediate is not DECSTR.
        assert_eq!(
            modes_after(&["\x1b[?25l\x1b[?!p\x1b[!!p\x1b[ !p"]),
            "\x1b[?25l"
        );
    }

    #[test]
    fn mode_tracker_ends_a_dcs_at_the_c1_string_terminator() {
        // U+009C as the emulator gets it: UTF-8 C2 9C, possibly split.
        assert_eq!(modes_after(&["\x1bPq\u{9c}\x1b[?2004h"]), "\x1b[?2004h");
        let mut t = ModeTracker::default();
        t.feed(b"\x1bPq\xc2");
        t.feed(b"\x9c\x1b[?2004h");
        assert_eq!(t.prefix(), "\x1b[?2004h");
        // A 0x9C continuation byte of another char does not end it.
        assert_eq!(modes_after(&["\x1bP\u{71c}\x1b[?2004h"]), "");
    }

    #[test]
    fn replay_starts_with_the_modes_set_before_the_cut() {
        let mut b = ReplayBuffer::default();
        b.push("\x1b[?1049h");
        b.push(&"x".repeat(REPLAY_CAP));
        // Set after the cut: in the replay itself, not in the prefix.
        b.push("\x1b[?2004h");
        assert!(b.as_str().ends_with("\x1b[?2004h"));
        assert_eq!(b.replay(), format!("\x1b[?1049h{}", b.as_str()));
        // Under the cap nothing was dropped: no prefix.
        let mut b = ReplayBuffer::default();
        b.push("\x1b[?1049hx");
        assert_eq!(b.replay(), "\x1b[?1049hx");
    }

    #[test]
    fn replay_buffer_trims_to_an_escape_when_no_line_starts_in_the_window() {
        let mut b = ReplayBuffer::default();
        let mut text = "z".repeat(50);
        text.push_str(&"x".repeat(1000));
        text.push_str("\x1b[31m");
        text.push_str(&"x".repeat(REPLAY_CAP - 1005));
        assert_eq!(text.len(), REPLAY_CAP + 50);
        b.push(&text);
        assert!(b.as_str().starts_with("\x1b[31m"), "{:?}", &b.as_str()[..8]);

        // A line start in the window still wins over an earlier escape.
        let mut b = ReplayBuffer::default();
        let mut text = "z".repeat(50);
        text.push_str("ab\x1b[1mcd\nline");
        text.push_str(&"x".repeat(REPLAY_CAP - 12));
        b.push(&text);
        assert!(b.as_str().starts_with("line"), "{:?}", &b.as_str()[..8]);

        // An escape past the window: the byte cut stays.
        let mut b = ReplayBuffer::default();
        let mut text = "z".repeat(50);
        text.push_str(&"x".repeat(TRIM_LINE_WINDOW));
        text.push_str("\x1b[31m");
        text.push_str(&"x".repeat(REPLAY_CAP - TRIM_LINE_WINDOW - 5));
        b.push(&text);
        assert_eq!(b.as_str().len(), REPLAY_CAP);
    }

    // ── pipe sessions ─────────────────────────────────────────────────────

    fn pipe_spec(dir: &std::path::Path, script: &str, first: Option<&str>) -> (u64, PipeSpec) {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        let id = next_session_id();
        (
            id,
            PipeSpec {
                page: None,
                id,
                cwd: dir.to_path_buf(),
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd,
                first_stdin: first.map(String::from),
                preamble: None,
                stdin_mode: StdinMode::KeepOpen,
                watch: None,
                turns: None,
                stdout_private: false,
            },
        )
    }

    fn chunks_until_exit(
        rx: &std::sync::mpsc::Receiver<TerminalEvent>,
    ) -> (Vec<String>, Option<i32>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut chunks = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left).expect("no exit") {
                TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => chunks.push(data),
                TerminalEvent::Exit { code, .. } => return (chunks, code),
            }
        }
    }

    /// The page is reloaded, and the new one lists the sessions, while the
    /// program is being launched: past the first check, before it is added.
    #[test]
    fn a_reload_during_a_pipe_launch_stops_the_program() {
        use std::io::{Read, Write};
        use std::os::fd::AsRawFd;
        use std::os::unix::net::UnixStream;
        use std::os::unix::process::CommandExt;

        let _listing = page_listing();
        let label = "terminal-reload-pipe";
        let dir = scratch_dir("reload-pipe");
        let (id, mut s) = pipe_spec(&dir, "exec sleep 30", None);
        s.page = Some(Page::of(label));

        // The child waits before its exec, and the launch waits for the exec.
        let (mut ours, theirs) = UnixStream::pair().unwrap();
        let fd = theirs.as_raw_fd();
        // SAFETY: read and write are async-signal-safe; `theirs` outlives the spawn.
        unsafe {
            s.cmd.pre_exec(move || {
                let mut byte = [0u8; 1];
                libc::write(fd, byte.as_ptr().cast(), 1);
                libc::read(fd, byte.as_mut_ptr().cast(), 1);
                Ok(())
            });
        }
        let reload = std::thread::spawn(move || {
            let mut byte = [0u8; 1];
            ours.read_exact(&mut byte).unwrap();
            crate::page::replaced(label);
            let listed = list_sessions_for(Some(Page::of(label)));
            ours.write_all(&byte).unwrap();
            listed.iter().any(|s| s.id == id)
        });
        let (sink, _, _rx) = collecting_sink();
        let started = spawn_pipe_session(s, sink);
        assert!(!reload.join().unwrap(), "listed before it was added");
        drop(theirs);

        let left = sessions_under(&dir);
        close_session_ids(&left);
        assert_eq!(started.unwrap_err(), PAGE_GONE);
        assert!(left.is_empty());
        assert!(find_record(id).is_none());
        let spawned = recorded_sessions_under(&dir);
        assert_eq!(spawned.len(), 1, "the program was started");
        for pid in spawned {
            assert_ne!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0);
        }
    }

    #[test]
    fn pipe_session_delivers_lines_in_order_then_exit() {
        let dir = scratch_dir("pipe-lines");
        let (_, s) = pipe_spec(&dir, "echo one; echo two; echo three", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let (chunks, code) = chunks_until_exit(&rx);
        assert_eq!(chunks, vec!["one\n", "two\n", "three\n"]);
        assert_eq!(code, Some(0));
    }

    #[test]
    fn pipe_session_writes_first_stdin() {
        let dir = scratch_dir("pipe-stdin");
        let (_, s) = pipe_spec(&dir, "read l; printf '%s\\n' \"$l\"", Some("hello there\n"));
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let (chunks, _) = chunks_until_exit(&rx);
        assert_eq!(chunks, vec!["hello there\n"]);
    }

    #[test]
    fn over_cap_line_becomes_truncated_marker() {
        let dir = scratch_dir("pipe-cap");
        let (_, s) = pipe_spec(
            &dir,
            "head -c 300000 /dev/zero | tr '\\000' a; echo; echo ok",
            None,
        );
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let (chunks, _) = chunks_until_exit(&rx);
        assert_eq!(
            chunks,
            vec![
                "{\"type\":\"gitwand/truncated\",\"bytes\":300000}\n".to_string(),
                "ok\n".to_string()
            ]
        );
    }

    #[test]
    fn stderr_lines_are_forwarded_as_json() {
        let dir = scratch_dir("pipe-stderr");
        let (_, s) = pipe_spec(&dir, "echo warn >&2; echo out", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let (chunks, _) = chunks_until_exit(&rx);
        let warn = chunks
            .iter()
            .find(|c| c.contains("gitwand/stderr"))
            .expect("a stderr chunk");
        let v: serde_json::Value = serde_json::from_str(warn.trim_end()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"type":"gitwand/stderr","line":"warn"})
        );
        assert!(chunks.contains(&"out\n".to_string()));
    }

    #[test]
    fn stderr_is_capped_at_200_lines() {
        let dir = scratch_dir("pipe-stderr-cap");
        let (_, s) = pipe_spec(
            &dir,
            "i=0; while [ $i -lt 250 ]; do echo e$i >&2; i=$((i+1)); done",
            None,
        );
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let (chunks, _) = chunks_until_exit(&rx);
        let lines = chunks
            .iter()
            .filter(|c| c.contains("\"gitwand/stderr\""))
            .count();
        let cuts = chunks.iter().filter(|c| c.contains("stderr-cut")).count();
        assert_eq!((lines, cuts), (200, 1));
    }

    #[test]
    fn terminal_write_and_resize_refuse_a_run() {
        let dir = scratch_dir("pipe-refuse");
        let (id, s) = pipe_spec(&dir, "sleep 30", None);
        let (sink, _, _rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        assert!(terminal_write(id, "x".into())
            .unwrap_err()
            .contains("run_send"));
        assert_eq!(
            terminal_resize(id, 80, 24),
            Err("not a terminal".to_string())
        );
        close_session_ids(&[id]);
    }

    #[test]
    fn the_leader_is_its_own_session() {
        let dir = scratch_dir("pipe-setsid");
        let (id, s) = pipe_spec(&dir, "sleep 300 & echo $!; wait", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let _ = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let leader = lock_sessions().get(&id).unwrap().leader.unwrap() as libc::pid_t;
        // SAFETY: plain syscall.
        assert_eq!(unsafe { libc::getsid(leader) }, leader);
        assert!(recorded_sessions_under(&dir).contains(&(leader as u32)));
        close_session_ids(&[id]);
    }

    /// Waits for the pid a script printed (`echo $!`).
    fn grandchild_pid(rx: &std::sync::mpsc::Receiver<TerminalEvent>) -> libc::pid_t {
        match rx.recv_timeout(Duration::from_secs(10)).expect("a pid") {
            TerminalEvent::Chunk { data } => data.trim().parse().unwrap(),
            e => panic!("{e:?}"),
        }
    }

    #[test]
    fn stopping_a_pipe_session_kills_its_grandchild() {
        let dir = scratch_dir("pipe-stop");
        let (id, s) = pipe_spec(&dir, "sleep 300 & echo $!; wait", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let gc = grandchild_pid(&rx);
        assert!(alive(gc));
        // Detached, so the exit waits in the record.
        detach(id);
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
        assert!(wait_gone(gc), "the grandchild must die with the run");
        let ended = wait_ended(id);
        assert!(!ended.alive);
        assert_eq!(ended.exit_code, None);
        assert_eq!(ended.kind, "run:test");
        // Stopping again is harmless.
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
    }

    #[test]
    fn stop_delivers_exit_with_no_code_to_an_attached_sink() {
        let dir = scratch_dir("pipe-stop-sink");
        let (id, s) = pipe_spec(&dir, "sleep 300 & echo $!; wait", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let _ = grandchild_pid(&rx);
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
        let (_, code) = chunks_until_exit(&rx);
        assert_eq!(code, None);
    }

    /// The exit of a session, and what it says of a limit.
    fn exit_of(rx: &std::sync::mpsc::Receiver<TerminalEvent>) -> (Option<i32>, Option<u64>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if let TerminalEvent::Exit {
                code,
                timed_out_after,
            } = rx.recv_timeout(left).expect("no exit")
            {
                return (code, timed_out_after);
            }
        }
    }

    #[test]
    fn a_session_past_its_limit_is_stopped_and_says_so() {
        let dir = scratch_dir("pty-limit");
        let start = |script: &str| {
            let (sink, _, rx) = collecting_sink();
            let id = spawn_session(spec(&dir, sh(script), HashMap::new()), sink).unwrap();
            (id, rx)
        };
        let (slow, slow_rx) = start("sleep 300 & echo $!; wait");
        let child = grandchild_pid(&slow_rx);
        limit_session(slow, Duration::from_secs(1)).unwrap();
        // One that ends in time keeps its code.
        let (quick, quick_rx) = start("sleep 0.2; exit 3");
        limit_session(quick, Duration::from_secs(1)).unwrap();
        // One no page listens to any more says it to the next.
        let (alone, _rx) = start("sleep 300");
        detach(alone);
        limit_session(alone, Duration::from_secs(1)).unwrap();

        assert_eq!(exit_of(&quick_rx), (Some(3), None));
        assert_eq!(exit_of(&slow_rx), (None, Some(1)));
        assert!(wait_gone(child), "what the hook started must die with it");
        assert_eq!(wait_ended(alone).exit_code, None);
        let (sink, _, rx) = collecting_sink();
        attach_session(alone, sink).unwrap();
        assert_eq!(exit_of(&rx), (None, Some(1)));
        // Stopped by hand, it is not a limit.
        let (stopped, rx) = start("sleep 300");
        limit_session(stopped, Duration::from_secs(60)).unwrap();
        tauri::async_runtime::block_on(terminal_stop(stopped)).unwrap();
        assert_eq!(exit_of(&rx), (None, None));
    }

    #[test]
    fn an_exit_is_delivered_once() {
        let record = live_record();
        let id = next_session_id();
        lock_registry().records.insert(id, Arc::clone(&record));
        record.output().limit_passed = Some(5);
        deliver_exit(id, &record, None);
        deliver_exit(id, &record, Some(0));
        assert_eq!(exit_deliveries::of(id), 1);
        assert_eq!(record.output().exit, Some(None));
    }

    #[test]
    fn terminal_stop_ends_the_tree_and_the_tab_gets_its_exit() {
        let dir = scratch_dir("pty-stop");
        let (sink, _, rx) = collecting_sink();
        let id = spawn_session(
            spec(&dir, sh("sleep 300 & echo $!; wait"), HashMap::new()),
            sink,
        )
        .unwrap();
        let gc = grandchild_pid(&rx);
        assert!(alive(gc));
        tauri::async_runtime::block_on(terminal_stop(id)).unwrap();
        assert!(wait_gone(gc), "what the agent started must die with it");
        // Attached: the exit has no code, which is what keeps the tab.
        let (_, code) = chunks_until_exit(&rx);
        assert_eq!(code, None);
        // Stopping again is harmless.
        tauri::async_runtime::block_on(terminal_stop(id)).unwrap();
    }

    /// Every way a terminal ends goes through `close_sessions`: the agent gets
    /// its Esc first, and time to act on it, also when GitWand quits.
    #[test]
    fn an_agent_whose_turn_outlives_its_terminal_is_interrupted_first() {
        assert_eq!(
            [
                "codex",
                "opencode",
                "claude",
                "vibe",
                "antigravity",
                "shell"
            ]
            .map(escapes_to_end_turn),
            [1, 2, 0, 0, 0, 0]
        );
        for wait_leaders in [true, false] {
            for escapes in [0usize, 1, 2] {
                let dir = scratch_dir(&format!("escapes-{escapes}-{wait_leaders}"));
                let (sink, _, rx) = collecting_sink();
                let script = "stty raw -echo; echo ready; \
                    while c=$(head -c 1 | od -An -tx1) && [ -n \"$c\" ]; do echo $c >> got; done";
                let id = spawn_session(spec(&dir, sh(script), HashMap::new()), sink).unwrap();
                loop {
                    match rx.recv_timeout(Duration::from_secs(10)).expect("ready") {
                        TerminalEvent::Chunk { data } if data.contains("ready") => break,
                        TerminalEvent::Chunk { .. } => {}
                        e => panic!("{e:?}"),
                    }
                }
                let mut h = lock_sessions().remove(&id).unwrap();
                h.escapes = escapes;
                close_sessions(vec![h], wait_leaders);
                let got = std::fs::read_to_string(dir.join("got")).unwrap_or_default();
                let escs = got.lines().filter(|l| l.trim() == "1b").count();
                assert_eq!(escs, escapes, "{got:?}");
                lock_registry().remove(id);
            }
        }
    }

    /// A program that reads nothing must not hold the close.
    #[test]
    fn a_blocked_write_does_not_hold_the_close() {
        let dir = scratch_dir("escapes-blocked");
        let (sink, _, _rx) = collecting_sink();
        let id = spawn_session(spec(&dir, sh("sleep 300"), HashMap::new()), sink).unwrap();
        let mut h = lock_sessions().remove(&id).unwrap();
        h.escapes = 2;
        let SessionIo::Pty { writer, .. } = &h.io else {
            unreachable!()
        };
        let writer = Arc::clone(writer);
        let held = writer.lock().unwrap();
        let start = Instant::now();
        close_sessions(vec![h], false);
        assert!(start.elapsed() < Duration::from_secs(1));
        drop(held);
        lock_registry().remove(id);
    }

    #[test]
    fn terminal_stop_keeps_the_record_for_a_page_that_comes_back() {
        let dir = scratch_dir("pty-stop-detached");
        let id = spawn_session(
            spec(&dir, sh("sleep 300"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        detach(id);
        tauri::async_runtime::block_on(terminal_stop(id)).unwrap();
        let ended = wait_ended(id);
        assert!(!ended.alive);
        assert_eq!(ended.exit_code, None);
        close_session_ids(&[id]);
    }

    #[test]
    fn terminal_stop_refuses_a_run() {
        let dir = scratch_dir("pty-stop-run");
        let (id, s) = pipe_spec(&dir, "sleep 30", None);
        let (sink, _, _rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        assert!(tauri::async_runtime::block_on(terminal_stop(id))
            .unwrap_err()
            .contains("run_stop"));
        close_session_ids(&[id]);
    }

    #[test]
    fn stop_session_refuses_a_pty_session() {
        let dir = scratch_dir("pipe-stop-pty");
        let id = spawn_session(
            spec(&dir, sh("sleep 30"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        assert_eq!(
            tauri::async_runtime::block_on(stop_session(id)),
            Err("not a run".to_string())
        );
        close_session_ids(&[id]);
    }

    #[test]
    fn sessions_under_lists_a_pipe_session_and_close_kills_it() {
        let dir = scratch_dir("pipe-under");
        let (id, s) = pipe_spec(&dir, "sleep 300 & echo $!; wait", None);
        let (sink, _, rx) = collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let gc = grandchild_pid(&rx);
        assert_eq!(sessions_under(&dir), vec![id]);
        let leaders = close_session_ids(&[id]);
        assert_eq!(leaders.len(), 1);
        assert!(wait_gone(gc));
        assert!(sessions_under(&dir).is_empty());
    }

    #[test]
    fn reattach_a_pipe_session_replays_its_lines() {
        let dir = scratch_dir("pipe-reattach");
        let (id, s) = pipe_spec(
            &dir,
            "echo l1; echo l2; read x; echo l3; echo l4; read y",
            Some("go\n"),
        );
        let (sink_a, _, rx_a) = collecting_sink();
        spawn_pipe_session(s, sink_a).unwrap();
        // Two lines seen, then the page goes away.
        for _ in 0..2 {
            rx_a.recv_timeout(Duration::from_secs(10)).unwrap();
        }
        detach(id);
        // l3 and l4 arrive after the detach (the script waits for the first stdin).
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let replay = find_record(id).unwrap().output().buffer.replay();
            if replay.contains("l4") {
                break;
            }
            assert!(Instant::now() < deadline, "no l4");
            std::thread::sleep(Duration::from_millis(20));
        }
        let (sink_b, events_b, rx_b) = collecting_sink();
        attach_session(id, sink_b).unwrap();
        write_pipe_stdin(id, "done\n").unwrap();
        wait_exit(&rx_b);
        let events = events_b.lock().unwrap();
        let mut text = String::new();
        for e in events.iter() {
            if let TerminalEvent::Replay { data } | TerminalEvent::Chunk { data } = e {
                text.push_str(data);
            }
        }
        assert_eq!(text, "l1\nl2\nl3\nl4\n");
    }

    #[test]
    fn write_pipe_stdin_refuses_a_pty_and_an_unknown_id() {
        let dir = scratch_dir("pipe-write-pty");
        let id = spawn_session(
            spec(&dir, sh("sleep 30"), HashMap::new()),
            split_sink(|_| true, |_| {}),
        )
        .unwrap();
        assert_eq!(write_pipe_stdin(id, "x\n"), Err("not a run".to_string()));
        assert_eq!(
            write_pipe_stdin(u64::MAX, "x\n"),
            Err("session not found".to_string())
        );
        close_session_ids(&[id]);
    }

    #[test]
    fn capped_line_exact_cap_and_one_over() {
        use std::io::Cursor;
        let mut c = Cursor::new(b"abcd\nabcde\nabcdef".to_vec());
        assert_eq!(
            read_capped_line(&mut c, 4).unwrap(),
            Some((b"abcd".to_vec(), 4))
        );
        assert_eq!(
            read_capped_line(&mut c, 4).unwrap(),
            Some((b"abcd".to_vec(), 5))
        );
        // No final newline.
        assert_eq!(
            read_capped_line(&mut c, 4).unwrap(),
            Some((b"abcd".to_vec(), 6))
        );
        assert_eq!(read_capped_line(&mut c, 4).unwrap(), None);
    }

    #[test]
    fn capped_line_keeps_crlf_and_blank_lines() {
        use std::io::Cursor;
        let mut c = Cursor::new(b"a\r\n\nz".to_vec());
        assert_eq!(
            read_capped_line(&mut c, 10).unwrap(),
            Some((b"a\r".to_vec(), 2))
        );
        assert_eq!(read_capped_line(&mut c, 10).unwrap(), Some((Vec::new(), 0)));
        assert_eq!(
            read_capped_line(&mut c, 10).unwrap(),
            Some((b"z".to_vec(), 1))
        );
        assert_eq!(read_capped_line(&mut c, 10).unwrap(), None);
    }

    #[test]
    fn capped_line_spans_small_buffers() {
        use std::io::{BufReader, Cursor};
        let mut r = BufReader::with_capacity(3, Cursor::new(b"abcdefgh\nij\n".to_vec()));
        assert_eq!(
            read_capped_line(&mut r, 5).unwrap(),
            Some((b"abcde".to_vec(), 8))
        );
        assert_eq!(
            read_capped_line(&mut r, 5).unwrap(),
            Some((b"ij".to_vec(), 2))
        );
    }
}

/// Windows: a pipe session ends when its Job Object is terminated.
#[cfg(all(test, windows))]
mod pipe_windows_tests {
    use super::*;

    #[test]
    fn a_pipe_session_ends_when_stopped() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
        let id = next_session_id();
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: EventSink = Box::new(move |e| {
            let _ = tx.send(e);
            true
        });
        spawn_pipe_session(
            PipeSpec {
                page: None,
                id,
                cwd: dir,
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd,
                first_stdin: None,
                preamble: None,
                stdin_mode: StdinMode::KeepOpen,
                watch: None,
                turns: None,
                stdout_private: false,
            },
            sink,
        )
        .unwrap();
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if let TerminalEvent::Exit { .. } = rx.recv_timeout(left).expect("no exit") {
                break;
            }
        }
    }
}

/// Per-turn pipe sessions: one process per turn, one session for the run.
#[cfg(all(test, unix))]
mod per_turn_tests {
    use super::tests::scratch_dir;
    use super::*;
    use std::process::Command;
    use std::sync::mpsc::Receiver;

    const THREAD: &str = "0000aaaa-0000-4000-8000-000000000001";

    /// Reads `thread_id` lines and asks to stop a turn on one given line.
    struct TestWatch {
        thread: Option<String>,
        stop_on: &'static str,
    }

    impl LineWatch for TestWatch {
        fn line(&mut self, line: &str) -> WatchAction {
            if let Some(i) = line.find("\"thread_id\":\"") {
                let rest = &line[i + 13..];
                if let Some(j) = rest.find('"') {
                    self.thread.get_or_insert_with(|| rest[..j].to_string());
                }
            }
            if line == self.stop_on {
                return WatchAction::StopTurn {
                    marker: "{\"type\":\"gitwand/limit\"}\n".to_string(),
                };
            }
            WatchAction::None
        }
        fn thread_id(&self) -> Option<String> {
            self.thread.clone()
        }
    }

    fn thread_line() -> String {
        format!("{{\"type\":\"thread.started\",\"thread_id\":\"{THREAD}\"}}")
    }

    fn sh(script: &str) -> Command {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(script);
        c
    }

    /// `next_script(thread)` is the script of every later turn.
    fn start(
        dir: &std::path::Path,
        script: &str,
        first: Option<&str>,
        stop_on: &'static str,
        next_script: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> (u64, Receiver<TerminalEvent>) {
        crate::repo_registry::seed_in_memory(dir).unwrap();
        let id = next_session_id();
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: EventSink = Box::new(move |e| {
            let _ = tx.send(e);
            true
        });
        let turns = PerTurn::new(
            None,
            Arc::new(move |t: &str| sh(&next_script(t))),
            Arc::new(move |known| {
                Box::new(TestWatch {
                    thread: known,
                    stop_on,
                })
            }),
        );
        spawn_pipe_session(
            PipeSpec {
                page: None,
                id,
                cwd: dir.to_path_buf(),
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd: sh(script),
                first_stdin: first.map(String::from),
                preamble: None,
                stdin_mode: StdinMode::CloseAfterFirst,
                watch: Some(Box::new(TestWatch {
                    thread: None,
                    stop_on,
                })),
                turns: Some(turns),
                stdout_private: false,
            },
            sink,
        )
        .unwrap();
        (id, rx)
    }

    /// Chunks up to and including the first one containing `needle`.
    fn until(rx: &Receiver<TerminalEvent>, needle: &str) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left).expect("event") {
                TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                    let hit = data.contains(needle);
                    out.push(data);
                    if hit {
                        return out;
                    }
                }
                TerminalEvent::Exit { code, .. } => panic!("unexpected exit {code:?}: {out:?}"),
            }
        }
    }

    fn no_exit_for(rx: &Receiver<TerminalEvent>, ms: u64) {
        let deadline = Instant::now() + Duration::from_millis(ms);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Err(_) => return,
                Ok(TerminalEvent::Exit { .. }) => panic!("an exit arrived"),
                Ok(_) => {}
            }
        }
    }

    fn stop(id: u64) {
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
    }

    fn alive(id: u64) -> bool {
        list_sessions().iter().any(|s| s.id == id && s.alive)
    }

    fn wait_gone(pid: libc::pid_t) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            // SAFETY: signal 0 only checks the pid exists.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    fn quick_turn(_: &str) -> String {
        "echo '{\"type\":\"turn.started\"}'".to_string()
    }

    #[test]
    fn per_turn_session_stays_alive_after_a_turn() {
        let dir = scratch_dir("pt-alive");
        let script = format!(
            "echo '{}'; echo '{{\"type\":\"turn.completed\"}}'",
            thread_line()
        );
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        let chunks = until(&rx, "gitwand/turn-exit");
        assert_eq!(chunks.len(), 3, "{chunks:?}");
        assert_eq!(chunks[2], "{\"type\":\"gitwand/turn-exit\",\"code\":0}\n");
        no_exit_for(&rx, 300);
        assert!(alive(id));
        stop(id);
    }

    #[test]
    fn per_turn_stdin_is_closed_after_the_prompt() {
        let dir = scratch_dir("pt-stdin");
        let script = format!("cat; echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, Some("hello there\n"), "", quick_turn);
        let chunks = until(&rx, "gitwand/turn-exit");
        assert_eq!(chunks[0], "hello there\n");
        assert!(chunks[1].contains("thread.started"), "{chunks:?}");
        stop(id);
    }

    #[test]
    fn start_next_turn_spawns_with_the_thread_id() {
        let dir = scratch_dir("pt-next");
        let argv = dir.join("argv.txt");
        let argv2 = argv.clone();
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", move |t| {
            format!(
                "printf '%s\\n' '{t}' > '{}'; cat; echo '{{\"type\":\"turn.started\"}}'",
                argv2.display()
            )
        });
        until(&rx, "gitwand/turn-exit");
        start_next_turn(
            id,
            "{\"type\":\"gitwand/user\",\"text\":\"again\"}\n".into(),
            "again\n".into(),
        )
        .unwrap();
        let chunks = until(&rx, "gitwand/turn-exit");
        assert!(chunks[0].contains("gitwand/user"), "{chunks:?}");
        assert_eq!(chunks[1], "again\n");
        assert!(chunks[2].contains("turn.started"), "{chunks:?}");
        assert_eq!(std::fs::read_to_string(&argv).unwrap().trim(), THREAD);
        stop(id);
    }

    #[test]
    fn start_next_turn_with_an_empty_echo_delivers_no_echo() {
        let dir = scratch_dir("pt-empty-echo");
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", |_| {
            "cat; echo '{\"type\":\"turn.started\"}'".to_string()
        });
        until(&rx, "gitwand/turn-exit");
        start_next_turn(id, String::new(), "again\n".into()).unwrap();
        let chunks = until(&rx, "gitwand/turn-exit");
        // the prompt goes through cat first: no blank echo chunk before it
        assert_eq!(chunks[0], "again\n", "{chunks:?}");
        assert!(chunks.iter().all(|c| !c.trim().is_empty()), "{chunks:?}");
        stop(id);
    }

    #[test]
    fn start_next_turn_starts_nothing_in_a_forgotten_folder() {
        let dir = scratch_dir("pt-forgotten");
        let ran = dir.join("ran");
        let mark = ran.clone();
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", move |_| {
            format!(
                "touch '{}'; echo '{{\"type\":\"turn.started\"}}'",
                mark.display()
            )
        });
        until(&rx, "gitwand/turn-exit");
        let registry = crate::repo_registry::global();
        assert!(registry.forget(dir.to_str().unwrap()).unwrap());
        let err = start_next_turn(id, "e\n".into(), "x".into()).unwrap_err();
        assert_eq!(err, format!("repo-not-opened: {}", dir.display()));
        no_exit_for(&rx, 200);
        assert!(!ran.exists());
        // The run waits at its turn: opened again, it goes on.
        crate::repo_registry::seed_in_memory(&dir).unwrap();
        start_next_turn(id, "e\n".into(), "x".into()).unwrap();
        until(&rx, "turn.started");
        assert!(ran.exists());
        stop(id);
    }

    #[test]
    fn start_next_turn_refuses_while_working() {
        let dir = scratch_dir("pt-busy");
        let script = format!("echo '{}'; sleep 5", thread_line());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        until(&rx, "thread.started");
        let t = Instant::now();
        let err = start_next_turn(id, "e\n".into(), "x".into()).unwrap_err();
        assert!(err.contains("still working"), "{err}");
        assert!(
            t.elapsed() >= Duration::from_millis(2500),
            "{:?}",
            t.elapsed()
        );
        stop(id);
    }

    #[test]
    fn thread_less_turn_ends_the_session() {
        let dir = scratch_dir("pt-nothread");
        let (id, rx) = start(&dir, "exit 3", None, "", quick_turn);
        match rx.recv_timeout(Duration::from_secs(10)).unwrap() {
            TerminalEvent::Exit { code, .. } => assert_eq!(code, Some(3)),
            e => panic!("{e:?}"),
        }
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn limit_kills_the_turns_grandchild_and_keeps_the_session_alive() {
        let dir = scratch_dir("pt-limit");
        let script = format!(
            "echo '{}'; sleep 300 & echo $!; echo STOP; wait",
            thread_line()
        );
        let (id, rx) = start(&dir, &script, None, "STOP", quick_turn);
        let chunks = until(&rx, "gitwand/turn-exit");
        let pid: libc::pid_t = chunks[1].trim().parse().unwrap();
        assert!(
            chunks.iter().any(|c| c.contains("gitwand/limit")),
            "{chunks:?}"
        );
        assert!(wait_gone(pid), "the grandchild survived");
        assert!(alive(id));
        start_next_turn(id, "e\n".into(), "x".into()).unwrap();
        until(&rx, "turn.started");
        stop(id);
    }

    /// A child that puts itself in a session of its own, as Codex does for each
    /// command, and prints its pid, then creates `child-up` in the turn's folder.
    fn setsid_child() -> &'static str {
        "python3 -c 'import os,sys,time\nif os.fork()==0:\n os.setsid(); print(os.getpid(), flush=True); open(\"child-up\",\"w\").close(); time.sleep(300)\nelse:\n time.sleep(300)' &"
    }

    #[test]
    fn limit_kills_a_command_in_a_session_of_its_own() {
        let dir = scratch_dir("pt-limit-setsid");
        // STOP only once the pid is out, however slow python is to start; the
        // count ends the loop if it never does.
        let script = format!(
            "echo '{}'; {} n=0; while [ ! -e child-up ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done; echo STOP; wait",
            thread_line(),
            setsid_child()
        );
        let (id, rx) = start(&dir, &script, None, "STOP", quick_turn);
        let chunks = until(&rx, "gitwand/turn-exit");
        let pid: libc::pid_t = chunks
            .iter()
            .find_map(|c| c.trim().parse().ok())
            .expect("the child's pid");
        assert!(wait_gone(pid), "the setsid child survived");
        stop(id);
    }

    #[test]
    fn stop_kills_a_command_in_a_session_of_its_own() {
        let dir = scratch_dir("pt-stop-setsid");
        let script = format!("echo '{}'; {} wait", thread_line(), setsid_child());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        let pid: libc::pid_t = loop {
            match rx.recv_timeout(Duration::from_secs(10)).expect("event") {
                TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                    if let Some(p) = data.lines().find_map(|l| l.trim().parse().ok()) {
                        break p;
                    }
                }
                e => panic!("{e:?}"),
            }
        };
        stop(id);
        assert!(wait_gone(pid), "the setsid child survived the stop");
    }

    #[test]
    fn nothing_of_the_turn_is_sent_after_the_limit_marker() {
        let dir = scratch_dir("pt-limit-after");
        let script = format!("echo '{}'; echo STOP; echo AFTER", thread_line());
        let (id, rx) = start(&dir, &script, None, "STOP", quick_turn);
        let chunks = until(&rx, "gitwand/turn-exit");
        let at = chunks
            .iter()
            .position(|c| c.contains("gitwand/limit"))
            .expect("the marker");
        assert!(
            chunks[at + 1..]
                .iter()
                .all(|c| c.contains("gitwand/turn-exit")),
            "{chunks:?}"
        );
        assert!(!chunks.iter().any(|c| c.contains("AFTER")), "{chunks:?}");
        stop(id);
    }

    #[test]
    fn stop_while_idle_delivers_exit() {
        let dir = scratch_dir("pt-idle-stop");
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        until(&rx, "gitwand/turn-exit");
        // Let the reader reach the idle phase.
        std::thread::sleep(Duration::from_millis(100));
        stop(id);
        match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
            TerminalEvent::Exit { code, .. } => assert_eq!(code, None),
            e => panic!("{e:?}"),
        }
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn an_update_stops_sessions_says_so_once_and_lets_others_start() {
        let dir = scratch_dir("pt-update");
        let script = format!("echo '{}'", thread_line());
        let (idle, idle_rx) = start(&dir, &script, None, "", quick_turn);
        until(&idle_rx, "gitwand/turn-exit");
        std::thread::sleep(Duration::from_millis(100));
        let (busy, busy_rx) = start(&dir, "sleep 60", None, "", quick_turn);
        stop_among(|id| id == idle || id == busy);
        for (id, rx) in [(idle, idle_rx), (busy, busy_rx)] {
            let exit = |e| matches!(e, TerminalEvent::Exit { code: None, .. });
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if exit(rx.recv_timeout(left).expect("no exit")) {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(60));
            assert_eq!(exit_deliveries::of(id), 1);
        }
        assert!(sessions_under(&dir).is_empty());
        let (after, after_rx) = start(&dir, &script, None, "", quick_turn);
        until(&after_rx, "gitwand/turn-exit");
        stop(after);
    }

    #[test]
    fn stop_racing_a_turn_end_delivers_one_exit() {
        let dir = scratch_dir("pt-race");
        for _ in 0..50 {
            let script = format!("echo '{}'", thread_line());
            let (id, rx) = start(&dir, &script, None, "", quick_turn);
            stop(id);
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if let TerminalEvent::Exit { .. } = rx.recv_timeout(left).expect("no exit") {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(60));
            assert_eq!(exit_deliveries::of(id), 1);
        }
    }

    #[test]
    fn terminal_close_and_sessions_under_take_an_idle_run() {
        let dir = scratch_dir("pt-close");
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        until(&rx, "gitwand/turn-exit");
        std::thread::sleep(Duration::from_millis(100));
        assert!(sessions_under(&dir).contains(&id));
        close_session_ids(&[id]);
        assert!(!list_sessions().iter().any(|s| s.id == id));
    }

    #[test]
    fn write_pipe_stdin_refuses_a_per_turn_session() {
        let dir = scratch_dir("pt-write");
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        until(&rx, "thread.started");
        let err = write_pipe_stdin(id, "x\n").unwrap_err();
        assert!(err.contains("new turns"), "{err}");
        stop(id);
    }

    #[test]
    fn reattach_replays_every_turn() {
        let dir = scratch_dir("pt-replay");
        let script = format!("echo '{}'", thread_line());
        let (id, rx) = start(&dir, &script, None, "", quick_turn);
        until(&rx, "gitwand/turn-exit");
        detach(id);
        std::thread::sleep(Duration::from_millis(100));
        start_next_turn(id, "{\"type\":\"gitwand/user\"}\n".into(), "x".into()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let (tx, rx2) = std::sync::mpsc::channel();
            let sink: EventSink = Box::new(move |e| {
                let _ = tx.send(e);
                true
            });
            attach_session(id, sink).unwrap();
            if let Ok(TerminalEvent::Replay { data }) = rx2.recv_timeout(Duration::from_secs(1)) {
                if data.matches("gitwand/turn-exit").count() == 2 {
                    let lines: Vec<&str> = data.lines().collect();
                    assert!(lines[0].contains("thread.started"), "{lines:?}");
                    assert!(lines[1].contains("turn-exit"), "{lines:?}");
                    assert!(lines[2].contains("gitwand/user"), "{lines:?}");
                    assert!(lines[3].contains("turn.started"), "{lines:?}");
                    assert!(lines[4].contains("turn-exit"), "{lines:?}");
                    break;
                }
            }
            assert!(Instant::now() < deadline, "second turn never replayed");
            std::thread::sleep(Duration::from_millis(30));
        }
        stop(id);
    }
}

/// The seams a run driver builds on: `finish` lines, a private stdout and
/// `deliver_line`.
#[cfg(all(test, unix))]
mod driver_seam_tests {
    use super::tests::scratch_dir;
    use super::*;
    use std::process::Command;

    fn sh(script: &str) -> Command {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(script);
        c
    }

    /// Records the lines it reads, and returns `finish_out` at the end of a turn.
    struct SeamWatch {
        seen: Arc<Mutex<Vec<String>>>,
        thread: Option<String>,
        finish_out: Vec<String>,
        finish_code: Arc<Mutex<Option<Option<i32>>>>,
    }

    impl LineWatch for SeamWatch {
        fn line(&mut self, line: &str) -> WatchAction {
            self.seen.lock().unwrap().push(line.to_string());
            WatchAction::None
        }
        fn thread_id(&self) -> Option<String> {
            self.thread.clone()
        }
        fn finish(&mut self, code: Option<i32>) -> Vec<String> {
            *self.finish_code.lock().unwrap() = Some(code);
            std::mem::take(&mut self.finish_out)
        }
    }

    fn seam_watch(finish_out: Vec<String>) -> (SeamWatch, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        (
            SeamWatch {
                seen: Arc::clone(&seen),
                // Names a thread from the start: the session stays a per-turn one.
                thread: Some("0000aaaa-0000-4000-8000-000000000002".into()),
                finish_out,
                finish_code: Arc::new(Mutex::new(None)),
            },
            seen,
        )
    }

    fn events_until_end(
        rx: &std::sync::mpsc::Receiver<TerminalEvent>,
        needle: &str,
    ) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left).expect("event") {
                TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                    let hit = data.contains(needle);
                    out.push(data);
                    if hit {
                        return out;
                    }
                }
                TerminalEvent::Exit { code, .. } => {
                    out.push(format!("EXIT {code:?}"));
                    return out;
                }
            }
        }
    }

    fn spec(
        dir: &std::path::Path,
        script: &str,
        watch: SeamWatch,
        per_turn: bool,
        private: bool,
    ) -> (u64, PipeSpec) {
        let id = next_session_id();
        let turns = per_turn.then(|| {
            PerTurn::new(
                None,
                Arc::new(|_: &str| sh("true")),
                Arc::new(|_| {
                    let (w, _) = seam_watch(Vec::new());
                    Box::new(w)
                }),
            )
        });
        (
            id,
            PipeSpec {
                page: None,
                id,
                cwd: dir.to_path_buf(),
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd: sh(script),
                first_stdin: None,
                preamble: None,
                stdin_mode: StdinMode::CloseAfterFirst,
                watch: Some(Box::new(watch)),
                turns,
                stdout_private: private,
            },
        )
    }

    #[test]
    fn finish_lines_come_before_the_turn_exit() {
        let dir = scratch_dir("seam-finish");
        let (w, _) = seam_watch(vec!["{\"type\":\"x\"}".into()]);
        let code = Arc::clone(&w.finish_code);
        // The seam watch names its thread up front, so the session stays a
        // per-turn one and the turn ends with a marker, not an exit.
        let (id, s) = spec(&dir, "echo thread-line; exit 3", w, true, false);
        let (sink, _, rx) = tests::collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let chunks = events_until_end(&rx, "gitwand/turn-exit");
        assert_eq!(
            chunks,
            vec![
                "thread-line\n".to_string(),
                "{\"type\":\"x\"}\n".to_string(),
                "{\"type\":\"gitwand/turn-exit\",\"code\":3}\n".to_string(),
            ]
        );
        assert_eq!(*code.lock().unwrap(), Some(Some(3)));
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
    }

    #[test]
    fn finish_lines_come_before_exit_when_thread_less() {
        let dir = scratch_dir("seam-finish-plain");
        let (mut w, _) = seam_watch(vec!["{\"type\":\"x\"}".into()]);
        w.thread = None;
        let code = Arc::clone(&w.finish_code);
        let (_, s) = spec(&dir, "echo plain; exit 3", w, true, false);
        let (sink, _, rx) = tests::collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let chunks = events_until_end(&rx, "never-matches");
        assert_eq!(
            chunks,
            vec![
                "plain\n".to_string(),
                "{\"type\":\"x\"}\n".to_string(),
                "EXIT Some(3)".to_string(),
            ]
        );
        assert_eq!(*code.lock().unwrap(), Some(Some(3)));
    }

    #[test]
    fn a_second_turn_keeps_the_private_stdout_and_finishes_with_its_own_watch() {
        let dir = scratch_dir("seam-turn2");
        let (w, _) = seam_watch(Vec::new());
        let second_seen = Arc::new(Mutex::new(Vec::new()));
        let second_code = Arc::new(Mutex::new(None));
        let (seen2, code2) = (Arc::clone(&second_seen), Arc::clone(&second_code));
        let id = next_session_id();
        let turns = PerTurn::new(
            None,
            Arc::new(|_: &str| sh("echo turn2-secret; exit 4")),
            Arc::new(move |_| {
                Box::new(SeamWatch {
                    seen: Arc::clone(&seen2),
                    thread: Some("0000aaaa-0000-4000-8000-000000000002".into()),
                    finish_out: vec!["{\"type\":\"y\"}".into()],
                    finish_code: Arc::clone(&code2),
                })
            }),
        );
        let (sink, _, rx) = tests::collecting_sink();
        crate::repo_registry::seed_in_memory(&dir).unwrap();
        spawn_pipe_session(
            PipeSpec {
                page: None,
                id,
                cwd: dir.clone(),
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd: sh("echo turn1-secret"),
                first_stdin: None,
                preamble: None,
                stdin_mode: StdinMode::CloseAfterFirst,
                watch: Some(Box::new(w)),
                turns: Some(turns),
                stdout_private: true,
            },
            sink,
        )
        .unwrap();
        events_until_end(&rx, "gitwand/turn-exit");
        start_next_turn(id, String::new(), "p\n".into()).unwrap();
        let chunks = events_until_end(&rx, "gitwand/turn-exit");
        assert_eq!(
            chunks,
            vec![
                "{\"type\":\"y\"}\n".to_string(),
                "{\"type\":\"gitwand/turn-exit\",\"code\":4}\n".to_string(),
            ]
        );
        assert_eq!(
            *second_seen.lock().unwrap(),
            vec!["turn2-secret".to_string()]
        );
        assert_eq!(*second_code.lock().unwrap(), Some(Some(4)));
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
    }

    #[test]
    fn an_over_cap_finish_line_is_replaced_by_a_marker() {
        let dir = scratch_dir("seam-finish-cap");
        let (mut w, _) = seam_watch(vec!["a".repeat(RUN_LINE_CAP + 10)]);
        w.thread = None;
        let (_, s) = spec(&dir, "true", w, true, false);
        let (sink, _, rx) = tests::collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let chunks = events_until_end(&rx, "never-matches");
        assert_eq!(chunks[0], truncated_marker(RUN_LINE_CAP + 10));
    }

    #[test]
    fn private_stdout_reaches_the_watch_only() {
        let dir = scratch_dir("seam-private");
        let (w, seen) = seam_watch(Vec::new());
        let (_, mut s) = spec(&dir, "echo secret-line; echo oops >&2", w, false, true);
        s.turns = None;
        let (sink, events, rx) = tests::collecting_sink();
        spawn_pipe_session(s, sink).unwrap();
        let chunks = events_until_end(&rx, "never-matches");
        assert_eq!(*seen.lock().unwrap(), vec!["secret-line".to_string()]);
        assert!(
            chunks.iter().all(|c| !c.contains("secret-line")),
            "{chunks:?}"
        );
        assert!(chunks.iter().any(|c| c.contains("oops")), "{chunks:?}");
        let exits = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, TerminalEvent::Exit { .. }))
            .count();
        assert_eq!(exits, 1);
    }

    #[test]
    fn deliver_line_reaches_the_sink_and_the_replay() {
        let dir = scratch_dir("seam-deliver");
        let id = next_session_id();
        let (sink, _, rx) = tests::collecting_sink();
        spawn_pipe_session(
            PipeSpec {
                page: None,
                id,
                cwd: dir.clone(),
                shown: None,
                identity: None,
                kind: "run:test".into(),
                cmd: sh("cat"),
                first_stdin: None,
                preamble: None,
                stdin_mode: StdinMode::KeepOpen,
                watch: None,
                turns: None,
                stdout_private: false,
            },
            sink,
        )
        .unwrap();
        assert!(deliver_line(id, "driver line\n".to_string()));
        assert_eq!(events_until_end(&rx, "driver line"), vec!["driver line\n"]);
        let replay = find_record(id)
            .unwrap()
            .output()
            .buffer
            .as_str()
            .to_string();
        assert!(replay.contains("driver line"), "{replay:?}");
        tauri::async_runtime::block_on(stop_session(id)).unwrap();
    }

    #[test]
    fn deliver_line_on_unknown_id_is_false() {
        assert!(!deliver_line(u64::MAX - 7, "x\n".to_string()));
    }
}
