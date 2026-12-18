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

use crate::git::safe_repo_path;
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
        child: std::process::Child,
    },
}

/// Une session vivante (PTY ou pipes). Le thread lecteur est détaché ; il sort sur EOF.
struct SessionHandle {
    io: SessionIo,
    /// The session's working directory, canonical: what a worktree's
    /// processes are matched by.
    cwd: PathBuf,
    /// The leader's pid, which is also its session id on Unix.
    leader: Option<u32>,
    /// Windows: the Job Object the session's tree runs in.
    #[cfg(windows)]
    job: Option<job::Job>,
}

impl SessionHandle {
    fn pid(&self) -> Option<u32> {
        match &self.io {
            SessionIo::Pty { child, .. } => child.process_id(),
            SessionIo::Pipe { child, .. } => Some(child.id()),
        }
    }

    /// Reaps the leader if it exited, so a zombie does not keep its group alive.
    fn try_reap(&mut self) {
        match &mut self.io {
            SessionIo::Pty { child, .. } => {
                let _ = child.try_wait();
            }
            SessionIo::Pipe { child, .. } => {
                let _ = child.try_wait();
            }
        }
    }

    fn still_running(&mut self) -> bool {
        match &mut self.io {
            SessionIo::Pty { child, .. } => matches!(child.try_wait(), Ok(None)),
            SessionIo::Pipe { child, .. } => matches!(child.try_wait(), Ok(None)),
        }
    }

    #[cfg_attr(unix, allow(dead_code))]
    fn kill_leader(&mut self) {
        match &mut self.io {
            SessionIo::Pty { child, .. } => {
                let _ = child.kill();
            }
            SessionIo::Pipe { child, .. } => {
                let _ = child.kill();
            }
        }
    }

    /// The leader's exit code, waiting at most 2 s (see `exit_code`).
    fn exit_code(&mut self) -> Option<i32> {
        match &mut self.io {
            SessionIo::Pty { child, .. } => exit_code(&mut **child),
            SessionIo::Pipe { child, .. } => {
                let deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => return status.code(),
                        Ok(None) if Instant::now() < deadline => {
                            std::thread::sleep(Duration::from_millis(10))
                        }
                        _ => return None,
                    }
                }
            }
        }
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
    /// A first-class agent CLI (`claude`, `codex`, …), resolved by name.
    Agent(String),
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
    pub kind: SpawnKind,
    /// Checked against `WORKTREE_ENV_ALLOWLIST`.
    pub env: HashMap<String, String>,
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
        TerminalEvent::Exit { code } => {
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
}

/// A session as the pages see it. It lives from the spawn until its exit
/// reaches a sink, it is attached after its exit, it is closed, or it is
/// pruned — so it can outlive its PTY (`sessions()`), which goes at EOF.
struct SessionRecord {
    cwd: PathBuf,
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
    /// Records whose session ended with no page attached, oldest first.
    ended: Vec<(u64, Instant)>,
}

impl Registry {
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
fn deliver_exit(id: u64, record: &Arc<SessionRecord>, code: Option<i32>) {
    let mut out = record.output();
    out.exit = Some(code);
    out.buffer.compact();
    let mut registry = lock_registry();
    let registered = registry.records.contains_key(&id);
    if let Some(mut sink) = out.sink.take() {
        // Gone from the list before the exit is seen.
        registry.remove(id);
        if sink(TerminalEvent::Exit { code }) || !registered {
            return;
        }
        registry.records.insert(id, Arc::clone(record));
    } else if !registered {
        return;
    }
    registry.mark_ended(id, Instant::now());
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
        lock_registry().remove(id);
        let _ = sink(TerminalEvent::Exit { code });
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

/// Every session a page can attach to, live or ended, in id order.
pub(crate) fn list_sessions() -> Vec<TerminalSessionInfo> {
    let mut records: Vec<(u64, Arc<SessionRecord>)> = {
        let mut registry = lock_registry();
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
                cwd: r.cwd.to_string_lossy().into_owned(),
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
pub(crate) fn spawn_session(spec: SpawnSpec, sink: EventSink) -> Result<u64, String> {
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
        SpawnKind::Agent(agent) => agent.clone(),
        SpawnKind::Command { .. } => "command".to_string(),
    };

    // First-class agent vs shell resolution. Each agent is resolved via its
    // dedicated binary resolver (same logic as detect_*_cli) rather than
    // relying on the PTY's PATH, which may not include user-local install
    // paths (e.g. ~/.opencode/bin, ~/.claude/local, ~/.local/bin).
    let mut cmd = match &spec.kind {
        SpawnKind::Agent(agent) => {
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
                _ => return spawn_session(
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
        Ok(j) => Some(j),
        Err(e) => {
            eprintln!("[terminal] Job Object not set up, closing kills the leader only: {e}");
            None
        }
    });
    let master_arc: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>> =
        Arc::new(Mutex::new(pair.master));
    let writer_arc: Arc<Mutex<Box<dyn Write + Send>>> = Arc::new(Mutex::new(writer));

    let record = Arc::new(SessionRecord {
        cwd: spec.cwd.clone(),
        kind: kind_label,
        size: Mutex::new((spec.cols, spec.rows)),
        output: Mutex::new(SessionOutput {
            buffer: ReplayBuffer::default(),
            sink: Some(sink),
            exit: None,
        }),
    });
    lock_registry().records.insert(id, Arc::clone(&record));
    lock_sessions().insert(
        id,
        SessionHandle {
            io: SessionIo::Pty {
                master: master_arc,
                writer: writer_arc,
                child,
            },
            cwd: spec.cwd,
            leader,
            #[cfg(windows)]
            job,
        },
    );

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
    /// Allocated by `next_session_id`: the hook environment needs it.
    pub id: u64,
    /// Already validated and canonical.
    pub cwd: PathBuf,
    pub kind: String,
    pub cmd: std::process::Command,
    /// Written on stdin at once, from its own thread. Stdin then stays open.
    pub first_stdin: Option<String>,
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
fn truncated_marker(bytes: usize) -> String {
    format!("{{\"type\":\"gitwand/truncated\",\"bytes\":{bytes}}}\n")
}

/// Spawns `spec.cmd` with three pipes, as a session of the registry: its
/// stdout lines reach `sink` one chunk each (`\n` included), its stderr as
/// JSON lines, then one `Exit`. The leader is its own session (Unix
/// `setsid`) or in a kill-on-close Job Object (Windows), so a stop takes the
/// whole tree.
pub(crate) fn spawn_pipe_session(spec: PipeSpec, sink: EventSink) -> Result<(), String> {
    use std::process::Stdio;
    let PipeSpec {
        id,
        cwd,
        kind,
        mut cmd,
        first_stdin,
    } = spec;
    cmd.current_dir(&cwd)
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
    record_spawned(pid, &cwd);
    #[cfg(windows)]
    let job = match job::Job::assign(pid) {
        Ok(j) => Some(j),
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
    let stdin_arc = Arc::new(Mutex::new(stdin));

    let record = Arc::new(SessionRecord {
        cwd: cwd.clone(),
        kind,
        size: Mutex::new((0, 0)),
        output: Mutex::new(SessionOutput {
            buffer: ReplayBuffer::default(),
            sink: Some(sink),
            exit: None,
        }),
    });
    lock_registry().records.insert(id, Arc::clone(&record));
    lock_sessions().insert(
        id,
        SessionHandle {
            io: SessionIo::Pipe {
                stdin: Arc::clone(&stdin_arc),
                child,
            },
            cwd,
            leader: Some(pid),
            #[cfg(windows)]
            job,
        },
    );

    if let Some(first) = first_stdin {
        let stdin_arc = Arc::clone(&stdin_arc);
        std::thread::spawn(move || {
            use std::io::Write;
            let mut guard = stdin_arc.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(w) = guard.as_mut() {
                // A process that exits without reading closes the pipe: its
                // exit is the answer to report, not this write error.
                let _ = w.write_all(first.as_bytes()).and_then(|_| w.flush());
            }
        });
    }

    let (err_done_tx, err_done_rx) = std::sync::mpsc::channel::<()>();
    let err_record = Arc::clone(&record);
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

    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        while let Ok(Some((bytes, total))) = read_capped_line(&mut reader, RUN_LINE_CAP) {
            let mut data = if total > RUN_LINE_CAP {
                truncated_marker(total)
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            if !data.ends_with('\n') {
                data.push('\n');
            }
            deliver_chunk(&record, data);
        }
        // The last stderr lines come before the exit.
        let _ = err_done_rx.recv_timeout(Duration::from_secs(1));
        // If `stop_session` or a close already took the handle, GitWand
        // stopped it: no code.
        let handle = lock_sessions().remove(&id);
        let code = handle.and_then(|mut h| h.exit_code());
        super::agent_permissions::session_ended(id);
        deliver_exit(id, &record, code);
    });
    Ok(())
}

/// Writes one stream-json line on a run's stdin. The session must be a live
/// pipe session.
pub(crate) fn write_pipe_stdin(id: u64, line: &str) -> Result<(), String> {
    use std::io::Write;
    let stdin = {
        let map = lock_sessions();
        match map.get(&id).map(|h| &h.io) {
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
    let handle = {
        let mut map = lock_sessions();
        match map.get(&id).map(|h| &h.io) {
            Some(SessionIo::Pipe { .. }) => map.remove(&id),
            Some(SessionIo::Pty { .. }) => return Err("not a run".to_string()),
            None => None,
        }
    };
    if let Some(h) = handle {
        tauri::async_runtime::spawn_blocking(move || close_sessions(vec![h], true))
            .await
            .map_err(|e| format!("stop failed: {e}"))?;
    }
    Ok(())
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
            let canon = safe_repo_path(cwd, ".").map_err(|e| format!("invalid cwd: {e}"))?;
            let seen = Arc::new(Mutex::new((String::new(), Instant::now())));
            let sink_seen = Arc::clone(&seen);
            let id = spawn_session(
                SpawnSpec {
                    cwd: canon,
                    kind: SpawnKind::Shell(Some("/bin/sh".to_string())),
                    env: HashMap::new(),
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

#[tauri::command]
pub(crate) fn terminal_open(
    cwd: String,
    shell: Option<String>,
    agent: Option<String>,
    cols: u16,
    rows: u16,
    on_output: Channel<TerminalEvent>,
) -> Result<u64, String> {
    // Validate and canonicalize cwd through the single audited guard (AGENTS.md:
    // "every file-system operation on user-supplied paths must go through
    // safe_repo_path()"). Using "." as the relative component mirrors the
    // pattern in scratch.rs:canonical_cwd — safe_repo_path(cwd, ".") resolves
    // and traversal-guards the directory itself, keeping this in sync with any
    // future improvements to the shared guard.
    let canon = safe_repo_path(cwd.trim(), ".").map_err(|e| format!("invalid cwd: {e}"))?;
    if !canon.is_dir() {
        return Err("cwd is not a directory".to_string());
    }
    let kind = match agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(a) => SpawnKind::Agent(a.to_string()),
        None => SpawnKind::Shell(shell),
    };
    spawn_session(
        SpawnSpec {
            cwd: canon,
            kind,
            env: HashMap::new(),
            cols,
            rows,
        },
        Box::new(move |event| on_output.send(event).is_ok()),
    )
}

/// Every session a page can attach to: live ones, and those that ended with
/// no page attached (kept `ENDED_MAX` at most, `ENDED_TTL` each).
#[tauri::command]
pub(crate) fn terminal_list() -> Vec<TerminalSessionInfo> {
    list_sessions()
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

/// Tue toutes les sessions (appelé au quit de l'app, sur le thread de la
/// boucle d'événements) : grâce SIGHUP courte (100 ms au total, pas par
/// session), sans attendre les leaders ensuite.
pub(crate) fn terminal_close_all() {
    *lock_registry() = Registry::default();
    let handles: Vec<SessionHandle> = lock_sessions().drain().map(|(_, h)| h).collect();
    close_sessions(handles, false);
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
    #[cfg(unix)]
    {
        let groups: Vec<libc::pid_t> = handles.iter().flat_map(session_groups).collect();
        let members = session_members(&handles);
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

#[cfg(all(test, unix))]
mod tests {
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
            kind,
            env,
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
            matches!(last, TerminalEvent::Exit { code: Some(4) }),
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

        stop_groups(&[leader_pid], &[], Duration::from_millis(500), || {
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
    fn collecting_sink() -> (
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
            [TerminalEvent::Replay { data }, TerminalEvent::Exit { code: Some(0) }] => {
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
            [TerminalEvent::Replay { data }, TerminalEvent::Exit { code: Some(5) }] => {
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
            cwd: PathBuf::from("/x"),
            kind: "command".into(),
            size: Mutex::new((80, 24)),
            output: Mutex::new(SessionOutput {
                buffer: ReplayBuffer::default(),
                sink: None,
                exit: Some(Some(0)),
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
                id,
                cwd: dir.to_path_buf(),
                kind: "run:test".into(),
                cmd,
                first_stdin: first.map(String::from),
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
                TerminalEvent::Exit { code } => return (chunks, code),
            }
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
                id,
                cwd: dir,
                kind: "run:test".into(),
                cmd,
                first_stdin: None,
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
