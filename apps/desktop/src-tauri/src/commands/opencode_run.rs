//! OpenCode runs: `opencode serve` arguments, the session's permission
//! rules, the event filter, the permission bridge and the lines GitWand
//! writes itself (pure), then the driver: one private `opencode serve` per
//! run on 127.0.0.1, its events, its permission requests and its turns.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};

use super::agent_permissions::{
    canonical, display_path, global_hub, json_summary, plain, Decision, Outcome, PermissionHub,
    PermissionSummary,
};
use super::agent_runs::{
    agent_login_line, check_agent_session_id, run_command, user_echo_line, LoginKind, RunAgent,
    RunLevel, StartSpec,
};
use super::opencode_http::Loopback;
use super::terminal::{
    self, truncated_marker, EventSink, LineWatch, PipeSpec, WatchAction, RUN_LINE_CAP,
};

/// Flags `opencode serve --help` must list for a run to start.
pub(crate) const OPENCODE_SERVE_FLAGS: [&str; 2] = ["--hostname", "--port"];

/// What GitWand sends when nobody (or nothing) answered a request.
const NOBODY_ANSWERED: &str = "Nobody answered in GitWand.";
const DENIED_FROM_GITWAND: &str = "Denied from GitWand.";

/// Loopback only, a free port chosen by OpenCode.
pub(crate) fn opencode_serve_args() -> Vec<String> {
    ["serve", "--hostname", "127.0.0.1", "--port", "0"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// `opencode --version` text (`opencode v2.4.4`, `1.17.11`) -> its major version.
pub(crate) fn parse_opencode_major(text: &str) -> Option<u32> {
    let word = text.split_whitespace().last()?;
    let word = word.strip_prefix('v').unwrap_or(word);
    let major = word.split('.').next()?;
    if major.is_empty() || !major.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    major.parse().ok()
}

/// `server listening on http://127.0.0.1:50149` -> 50149. Any other host is refused.
pub(crate) fn parse_listening(line: &str) -> Option<u16> {
    let rest = line
        .trim()
        .strip_prefix("server listening on http://127.0.0.1:")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    rest.parse().ok()
}

/// Decision O3: the level as a session ruleset. Never an `allow` for a command,
/// the outside of the worktree or the web. Subagents are denied at both
/// levels: a child session does not inherit these rules, and its requests
/// would not reach GitWand's card (`subagent` is OpenCode 2.x's action for its
/// subagent tool, read from the 2.4.4 binary: its own built-in agents deny it
/// the same way).
pub(crate) fn opencode_rules(level: RunLevel) -> Value {
    let edit = match level {
        RunLevel::Write => "allow",
        RunLevel::Read => "deny",
    };
    let rule =
        |action: &str, effect: &str| json!({ "action": action, "resource": "*", "effect": effect });
    json!([
        rule("edit", edit),
        rule("external_directory", "ask"),
        rule("shell", "ask"),
        rule("bash", "ask"),
        rule("webfetch", "ask"),
        rule("subagent", "deny"),
    ])
}

/// The body of `POST /api/session`.
pub(crate) fn create_session_body(cwd: &Path, title: &str, level: RunLevel) -> Value {
    json!({
        "title": title,
        "location": { "directory": cwd.to_string_lossy() },
        "permissions": opencode_rules(level),
    })
}

/// The body of `PATCH /api/session/<id>` (`session.update`) on a resumed
/// session: the rules of the level this run asked for, which replace the
/// ones the session was created with.
pub(crate) fn update_session_body(level: RunLevel) -> Value {
    json!({ "permissions": opencode_rules(level) })
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PermissionAsk {
    pub id: String,
    pub action: String,
    pub resources: Vec<String>,
    pub metadata: Value,
    pub tool_id: Option<String>,
}

/// What to do with one SSE `data` payload (Decision O4).
#[derive(Debug, PartialEq)]
pub(crate) enum OcEvent {
    /// A line for the session output (`\n` included). `end`: it closes the turn.
    Deliver {
        line: String,
        end: bool,
    },
    Ask(PermissionAsk),
    /// A permission request of another session of the run's private server
    /// (a subagent's): rejected at once, never shown as a card.
    ForeignAsk {
        session: String,
        ask: PermissionAsk,
    },
    Replied {
        request_id: String,
    },
    StepStarted,
    Drop,
}

const KEPT: [&str; 13] = [
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.text.ended",
    "session.tool.input.started",
    "session.tool.called",
    "session.tool.success",
    "session.tool.failed",
    "session.step.ended",
    "session.step.failed",
    "session.usage.updated",
    "session.retry.scheduled",
];

/// `session.execution.succeeded|failed|interrupted`: the turn is over.
pub(crate) fn is_execution_end(typ: &str) -> bool {
    matches!(
        typ,
        "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted"
    )
}

/// The tool call a request comes from, as the run view names its steps:
/// `<messageID>:<id>` (a call id is only unique within its message), or the
/// `id` alone when the message is not named.
fn source_tool_id(body: &Value) -> Option<String> {
    let source = body
        .get("source")
        .filter(|s| s.get("type").and_then(Value::as_str) == Some("tool"))?;
    let id = source.get("id").and_then(Value::as_str)?;
    Some(match source.get("messageID").and_then(Value::as_str) {
        Some(message) => format!("{message}:{id}"),
        None => id.to_string(),
    })
}

/// The `data` of a `permission.asked`, or `None` without an id or action.
fn parse_ask(body: &Value) -> Option<PermissionAsk> {
    let id = body.get("id").and_then(Value::as_str)?;
    let action = body.get("action").and_then(Value::as_str)?;
    let resources = body
        .get("resources")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    Some(PermissionAsk {
        id: id.to_string(),
        action: action.to_string(),
        resources,
        metadata: body.get("metadata").cloned().unwrap_or_else(|| json!({})),
        tool_id: source_tool_id(body),
    })
}

/// Events of other sessions (subagents included), unknown types, deltas and
/// anything not JSON are dropped. An event without the run's `sessionID` is
/// dropped too (fail closed). The one exception is a permission request of
/// another session: the server is private to the run, so it is answered (a
/// `reject`), never left waiting.
pub(crate) fn classify_event(data: &str, session: &str) -> OcEvent {
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return OcEvent::Drop;
    };
    let Some(typ) = v.get("type").and_then(Value::as_str) else {
        return OcEvent::Drop;
    };
    let body = v.get("data").unwrap_or(&Value::Null);
    let of = body.get("sessionID").and_then(Value::as_str);
    if of != Some(session) {
        return match (typ, of, parse_ask(body)) {
            ("permission.asked", Some(other), Some(ask)) => OcEvent::ForeignAsk {
                session: other.to_string(),
                ask,
            },
            _ => OcEvent::Drop,
        };
    }
    match typ {
        "permission.asked" => match parse_ask(body) {
            Some(ask) => OcEvent::Ask(ask),
            None => OcEvent::Drop,
        },
        "permission.replied" => match body.get("requestID").and_then(Value::as_str) {
            Some(id) => OcEvent::Replied {
                request_id: id.to_string(),
            },
            None => OcEvent::Drop,
        },
        "session.step.started" => OcEvent::StepStarted,
        t if KEPT.contains(&t) => {
            let mut line = json!({ "type": t, "data": body }).to_string();
            if line.len() > RUN_LINE_CAP {
                line = truncated_marker(line.len());
            } else {
                line.push('\n');
            }
            OcEvent::Deliver {
                line,
                end: is_execution_end(t),
            }
        }
        _ => OcEvent::Drop,
    }
}

/// The card's summary: paths for `edit` / `external_directory`, the command for
/// `shell` / `bash`, canonical JSON otherwise.
pub(crate) fn opencode_permission_summary(ask: &PermissionAsk, cwd: &Path) -> PermissionSummary {
    match ask.action.as_str() {
        "edit" | "external_directory" => {
            let paths: Vec<String> = ask
                .resources
                .iter()
                .map(|r| display_path(r, Some(cwd)))
                .collect();
            plain(&paths.join("\n"), None)
        }
        "shell" | "bash" => match ask.metadata.get("command").and_then(Value::as_str) {
            Some(cmd) => plain(cmd, None),
            None => plain(&ask.resources.join("\n"), None),
        },
        _ => json_summary(
            canonical(&json!({ "resources": ask.resources, "metadata": ask.metadata })),
            None,
        ),
    }
}

/// `{"decision":"once"}` or a `reject` with a message. Never `always`.
pub(crate) fn reply_body(d: Option<&Decision>) -> Value {
    match d {
        Some(Decision::Allow) => json!({ "decision": "once" }),
        Some(Decision::Deny(reason)) => {
            let reason = reason.trim();
            let message: String = if reason.is_empty() {
                DENIED_FROM_GITWAND.to_string()
            } else {
                reason.chars().take(500).collect()
            };
            json!({ "decision": "reject", "message": message })
        }
        None => json!({ "decision": "reject", "message": NOBODY_ANSWERED }),
    }
}

fn line_of(v: Value) -> String {
    let mut s = v.to_string();
    s.push('\n');
    s
}

pub(crate) fn denied_line(ask: &PermissionAsk, reason: &str) -> String {
    line_of(json!({
        "type": "gitwand/denied",
        "toolId": ask.tool_id,
        "tool": ask.action,
        "reason": reason,
    }))
}

pub(crate) fn session_line(id: &str) -> String {
    line_of(json!({ "type": "gitwand/session", "sessionId": id }))
}

/// `code`: `serverStart`, `sessionGone` or `prompt`.
pub(crate) fn error_line(code: &str, text: &str) -> String {
    line_of(json!({ "type": "gitwand/error", "code": code, "text": text }))
}

/// The step limit of one turn (Decision O6).
pub(crate) struct StepLimit {
    max: u32,
    started: u32,
    stopped: bool,
}

impl StepLimit {
    pub(crate) fn new(max: u32) -> Self {
        Self {
            max,
            started: 0,
            stopped: false,
        }
    }

    /// `Some(marker)` once, when the step past `max` starts (no newline).
    pub(crate) fn step_started(&mut self) -> Option<String> {
        self.started = self.started.saturating_add(1);
        if self.started > self.max && !self.stopped {
            self.stopped = true;
            Some(json!({ "type": "gitwand/limit", "limit": "turns", "max": self.max }).to_string())
        } else {
            None
        }
    }
}

/// `Basic base64("opencode:" + password)`.
pub(crate) fn basic_auth(password: &str) -> String {
    let raw = format!("opencode:{password}");
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    )
}

/// 32 random bytes, hex. Held by the driver, never logged.
pub(crate) fn new_password() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the OS random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ── The run's process environment and worktree check ─────────────────────

/// One change to the inherited environment of `opencode serve`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum EnvOp {
    Set(&'static str),
    /// The run's password (only the driver knows it).
    Password,
    Remove,
}

/// What a run changes in the environment it inherits (Decision O10, as the
/// maintainer ruled on 2026-12-20): OpenCode's other password variable
/// removed, the run's password set, and the worktree's project configuration
/// off (a cloned repository's config is untrusted). The user's own
/// configuration, `OPENCODE_CONFIG_CONTENT` included, is kept, and so are the
/// Anthropic keys: for OpenCode they are an ordinary provider credential (the
/// strip that keeps a Claude run on its subscription does not apply).
pub(crate) fn opencode_run_env() -> Vec<(&'static str, EnvOp)> {
    vec![
        ("OPENCODE_SERVER_PASSWORD", EnvOp::Remove),
        ("OPENCODE_PASSWORD", EnvOp::Password),
        ("OPENCODE_DISABLE_PROJECT_CONFIG", EnvOp::Set("1")),
    ]
}

/// Applies `opencode_run_env` after the inherited environment.
pub(crate) fn apply_opencode_env(cmd: &mut Command, password: &str) {
    for (name, op) in opencode_run_env() {
        match op {
            EnvOp::Set(v) => {
                cmd.env(name, v);
            }
            EnvOp::Password => {
                cmd.env(name, password);
            }
            EnvOp::Remove => {
                cmd.env_remove(name);
            }
        }
    }
}

/// `opencode_run_env` for the parity probe: `{env: [{name, value}]}`, a
/// removal as `null`, the password as `"<password>"`.
pub(crate) fn env_parity() -> Value {
    let env: Vec<Value> = opencode_run_env()
        .into_iter()
        .map(|(name, op)| {
            let value = match op {
                EnvOp::Set(v) => json!(v),
                EnvOp::Password => json!("<password>"),
                EnvOp::Remove => Value::Null,
            };
            json!({ "name": name, "value": value })
        })
        .collect();
    json!({ "env": env })
}

pub(crate) const OPENCODE_PLUGIN_REFUSAL: &str = "OpenCode cannot run in the background in this worktree: it has a `.opencode/plugin`, `.opencode/plugins`, `.opencode/tool` or `.opencode/tools` folder, and a repository's plugins and custom tools run code on your machine.";

/// A worktree that ships OpenCode plugins or custom tools is refused:
/// turning the project configuration off does not stop plugins (`ai.rs`,
/// verified on 1.17.11), and a custom tool runs the repository's code without
/// a card. Any entry by those names counts, a file or a link included (fail
/// closed).
pub(crate) fn opencode_plugin_refusal(cwd: &Path) -> Option<&'static str> {
    let dir = cwd.join(".opencode");
    ["plugin", "plugins", "tool", "tools"]
        .iter()
        .any(|name| std::fs::symlink_metadata(dir.join(name)).is_ok())
        .then_some(OPENCODE_PLUGIN_REFUSAL)
}

/// `GitWand: <the instruction's first non-blank line>`, 60 chars at most.
pub(crate) fn opencode_title(prompt: &str) -> String {
    let first = prompt
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let mut title: String = first.chars().take(TITLE_CAP).collect();
    if first.chars().count() > TITLE_CAP {
        title.push('…');
    }
    format!("GitWand: {title}")
}

const TITLE_CAP: usize = 60;
const MESSAGE_CAP: usize = 500;

/// OpenCode's error text in an answer body (`message`, `data.message` or
/// `error.message`), capped. Never the request.
pub(crate) fn server_message(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let found = [
        v.get("message"),
        v.get("data").and_then(|d| d.get("message")),
        v.get("error").and_then(|d| d.get("message")),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_str)?
    .trim();
    (!found.is_empty()).then(|| found.chars().take(MESSAGE_CAP).collect())
}

/// `per_` and 1 to 64 letters or digits: the only request ids put in a path.
pub(crate) fn is_permission_id(id: &str) -> bool {
    id.strip_prefix("per_").is_some_and(|t| {
        (1..=64).contains(&t.len()) && t.chars().all(|c| c.is_ascii_alphanumeric())
    })
}

// ── The driver ────────────────────────────────────────────────────────────

/// What the driver uses that tests shorten or replace.
pub(crate) struct OcOptions {
    /// Where permission requests go; `None`: every request is refused.
    pub hub: Option<&'static PermissionHub>,
    /// How long the server has to print its port.
    pub listen_timeout: Duration,
    /// Connect / read bound of one request.
    pub request_timeout: Duration,
    /// How long the event stream may stay silent.
    pub sse_idle: Duration,
    /// How long a follow-up waits for the turn to end.
    pub follow_up_wait: Duration,
    /// How long a turn stopped at its step limit has to end (`LIMIT_END_WAIT`).
    pub limit_end_wait: Duration,
}

impl OcOptions {
    pub(crate) fn production() -> Self {
        OcOptions {
            hub: global_hub(),
            listen_timeout: Duration::from_secs(20),
            request_timeout: Duration::from_secs(5),
            sse_idle: Duration::from_secs(120),
            follow_up_wait: Duration::from_secs(3),
            limit_end_wait: LIMIT_END_WAIT,
        }
    }
}

/// The answer to a permission request of another session (a subagent's).
pub(crate) const FOREIGN_SESSION: &str = "GitWand refused this request: it came from another OpenCode session (a subagent), and a background run only answers its own session.";
/// The notice of a permission request whose id cannot be put in a path.
pub(crate) const BAD_REQUEST_ID: &str =
    "GitWand could not answer this permission request: OpenCode sent an id it does not accept.";
/// The resumed session no longer exists (`GET` or `PATCH` answered 404).
pub(crate) const SESSION_GONE: &str = "OpenCode no longer has this session.";
/// The event stream went while the session was being opened.
pub(crate) const EVENTS_LOST: &str = "OpenCode's event stream ended before the run could start.";
/// A driver thread panicked.
pub(crate) const DRIVER_FAILED: &str = "GitWand's OpenCode driver failed unexpectedly.";
/// A resumed session whose rules could not be set to the run's level.
pub(crate) const RULES_NOT_SET: &str = "OpenCode did not accept this run's permission level for the session, so the session was not continued.";

/// The turn passed its step limit and OpenCode did not end it.
pub(crate) const LIMIT_NOT_STOPPED: &str =
    "OpenCode did not stop the turn at the step limit, so GitWand ended the run.";
/// The event stream came back but the turn's state could not be read.
pub(crate) const STATUS_LOST: &str = "GitWand lost track of OpenCode's turn when its event stream reconnected, so the run was ended.";
/// A permission request of another session that GitWand cannot answer (its id cannot be put in a
/// path): the request would wait, and the run's turn with it, so the run ends.
pub(crate) const FOREIGN_UNANSWERED: &str = "OpenCode sent a permission request from another session that GitWand cannot answer, so the run was ended.";

const STOP_INTERRUPT_TIMEOUT: Duration = Duration::from_secs(1);
/// How long a turn stopped at its step limit has, after its interrupt was
/// accepted, to send its `session.execution.*` end before GitWand ends the run.
/// An interrupt is answered at once and the end follows it within a second on
/// 2.4.4; 5 s leaves room for a slow tool to notice the abort.
const LIMIT_END_WAIT: Duration = Duration::from_secs(5);
const RECONNECT_DELAY: Duration = Duration::from_millis(500);
/// Events kept while the session id is not known yet.
const EARLY_EVENTS_CAP: usize = 256;

#[derive(Default)]
struct Permissions {
    /// OpenCode request id -> the hub's request id, while a card is up.
    held: HashMap<String, String>,
    /// Requests GitWand replied to: their `permission.replied` is ours.
    answered: HashSet<String>,
    /// `permission.replied` for a request GitWand had not held yet (another
    /// client answered first): its card is released as soon as it exists.
    unmatched: HashSet<String>,
}

/// Most unmatched replies remembered.
const UNMATCHED_CAP: usize = 256;

/// One live OpenCode run. The password is not kept: only the two clients
/// hold it, in their `Authorization` header.
struct OcRun {
    id: u64,
    cwd: PathBuf,
    max_turns: u32,
    hub: Option<&'static PermissionHub>,
    follow_up_wait: Duration,
    limit_end_wait: Duration,
    client: OnceLock<Loopback>,
    /// The same server with a 1 s bound, for Stop.
    stop_client: OnceLock<Loopback>,
    session: OnceLock<String>,
    /// A turn is running (or the first prompt is not sent yet).
    busy: AtomicBool,
    /// The turn passed its step limit: its events are dropped until its end.
    dropping: AtomicBool,
    /// Counts the prompts sent: tells a turn's limit watch from the next turn's.
    turn: AtomicU64,
    /// Moves whenever a turn is taken or let go (`send_prompt`, `release`): a
    /// status read after a reconnect acts only if it did not move meanwhile.
    epoch: AtomicU64,
    /// A prompt is out and OpenCode has not answered it yet: until it does,
    /// its "idle" in a status read may predate the prompt, so `resync` acts not.
    prompting: AtomicBool,
    /// Stopped or ended: no reconnect, no new card.
    closed: AtomicBool,
    /// Stopped from GitWand (Stop, close, sweep, quit): a failure after it
    /// is not reported. `closed` alone also covers the driver's own end.
    stopped: AtomicBool,
    /// The event stream is gone for good (set under `events`).
    events_ended: AtomicBool,
    limit: Mutex<StepLimit>,
    /// Events before the session id is known; the lock also orders handling.
    events: Mutex<Vec<String>>,
    perms: Mutex<Permissions>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn oc_runs() -> std::sync::MutexGuard<'static, HashMap<u64, Arc<OcRun>>> {
    static RUNS: OnceLock<Mutex<HashMap<u64, Arc<OcRun>>>> = OnceLock::new();
    lock(RUNS.get_or_init(|| Mutex::new(HashMap::new())))
}

fn oc_run(id: u64) -> Option<Arc<OcRun>> {
    oc_runs().get(&id).cloned()
}

#[cfg(test)]
pub(crate) fn has_run_in(cwd: &Path) -> bool {
    let cwd = cwd.canonicalize().unwrap();
    oc_runs().values().any(|run| run.cwd.starts_with(&cwd))
}

pub(crate) fn is_opencode_run(id: u64) -> bool {
    oc_runs().contains_key(&id)
}

/// Sends the port of the server's startup line, once.
struct ListenWatch {
    tx: Option<mpsc::Sender<u16>>,
}

impl LineWatch for ListenWatch {
    fn line(&mut self, line: &str) -> WatchAction {
        if self.tx.is_some() {
            if let Some(port) = parse_listening(line) {
                if let Some(tx) = self.tx.take() {
                    let _ = tx.send(port);
                }
            }
        }
        WatchAction::None
    }

    fn thread_id(&self) -> Option<String> {
        None
    }
}

fn new_run(id: u64, cwd: PathBuf, max_turns: u32, opts: &OcOptions) -> OcRun {
    OcRun {
        id,
        cwd,
        max_turns,
        hub: opts.hub,
        follow_up_wait: opts.follow_up_wait,
        limit_end_wait: opts.limit_end_wait,
        client: OnceLock::new(),
        stop_client: OnceLock::new(),
        session: OnceLock::new(),
        busy: AtomicBool::new(true),
        dropping: AtomicBool::new(false),
        turn: AtomicU64::new(0),
        epoch: AtomicU64::new(0),
        prompting: AtomicBool::new(false),
        closed: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
        events_ended: AtomicBool::new(false),
        limit: Mutex::new(StepLimit::new(max_turns)),
        events: Mutex::new(Vec::new()),
        perms: Mutex::new(Permissions::default()),
    }
}

/// Starts `opencode serve` for a run as pipe session `id` (Decision O1), and
/// the thread that drives it. `cwd` is already `run_cwd`'s, the floor passed.
pub(crate) fn start_opencode(
    id: u64,
    cwd: PathBuf,
    spec: StartSpec,
    sink: EventSink,
    opts: OcOptions,
) -> Result<(), String> {
    if let Some(why) = opencode_plugin_refusal(&cwd) {
        return Err(why.to_string());
    }
    if let Some(r) = spec.resume.as_deref() {
        check_agent_session_id(RunAgent::Opencode, r)?;
    }
    let password = new_password();
    let (port_tx, port_rx) = mpsc::channel();
    let mut cmd = run_command(RunAgent::Opencode, &spec.binary, id, &opencode_serve_args());
    apply_opencode_env(&mut cmd, &password);
    let run = Arc::new(new_run(id, cwd.clone(), spec.limits.max_turns, &opts));
    // In the registry before the process exists: a follow-up never finds the
    // session without it, so it never reaches the server's stdin.
    oc_runs().insert(id, Arc::clone(&run));
    let spawned = terminal::spawn_pipe_session(
        PipeSpec {
            page: spec.page.clone(),
            id,
            cwd,
            shown: spec.shown.clone(),
            identity: spec.identity.clone(),
            kind: RunAgent::Opencode.kind().to_string(),
            cmd,
            first_stdin: None,
            preamble: Some(agent_login_line(LoginKind::Unknown)),
            stdin_mode: terminal::StdinMode::KeepOpen,
            watch: Some(Box::new(ListenWatch { tx: Some(port_tx) })),
            turns: None,
            // The server's own output is never shown: the driver writes the stream.
            stdout_private: true,
        },
        sink,
    );
    if let Err(e) = spawned {
        oc_runs().remove(&id);
        return Err(e);
    }
    let first = FirstTurn {
        level: spec.level,
        prompt: spec.prompt,
        resume: spec.resume,
    };
    std::thread::spawn(move || guarded(run, move |run| drive(run, port_rx, password, opts, first)));
    Ok(())
}

struct FirstTurn {
    level: RunLevel,
    prompt: String,
    resume: Option<String>,
}

/// Waits for the port, subscribes to the events, opens the session and sends
/// the first prompt. Any failure ends the session with one error line.
fn drive(
    run: Arc<OcRun>,
    port_rx: mpsc::Receiver<u16>,
    password: String,
    opts: OcOptions,
    first: FirstTurn,
) {
    let port = match port_rx.recv_timeout(opts.listen_timeout) {
        Ok(p) => p,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let text = format!(
                "OpenCode's server did not start within {} s.",
                opts.listen_timeout.as_secs_f32().ceil() as u64
            );
            return fail(&run, "serverStart", &text);
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            return fail(
                &run,
                "serverStart",
                "OpenCode's server stopped before it was ready.",
            )
        }
    };
    let _ = run
        .client
        .set(Loopback::new(port, &password).with_timeouts(opts.request_timeout, opts.sse_idle));
    let _ = run
        .stop_client
        .set(Loopback::new(port, &password).with_timeouts(STOP_INTERRUPT_TIMEOUT, opts.sse_idle));
    drop(password);
    if run.closed.load(Ordering::SeqCst) {
        return end(&run);
    }
    // Subscribed before anything else, so nothing of the session is missed.
    let (open_tx, open_rx) = mpsc::channel();
    {
        let run = Arc::clone(&run);
        std::thread::spawn(move || guarded(run, move |run| stream_events(run, open_tx)));
    }
    if open_rx.recv().is_err() {
        return fail(
            &run,
            "serverStart",
            "GitWand could not follow OpenCode's events.",
        );
    }
    let session = match open_session(&run, &first) {
        Ok(s) => s,
        Err((code, text)) => return fail(&run, code, &text),
    };
    // Stopped while the session was opening: no session line, no prompt.
    if run.closed.load(Ordering::SeqCst) {
        return end(&run);
    }
    {
        // Under `events`, as the event thread's own end: either it saw the
        // session and ends the run itself, or the run fails here.
        let mut early = lock(&run.events);
        if run.events_ended.load(Ordering::SeqCst) {
            drop(early);
            return fail(&run, "serverStart", EVENTS_LOST);
        }
        terminal::deliver_line(run.id, session_line(&session));
        let _ = run.session.set(session);
        for data in std::mem::take(&mut *early) {
            handle_event(&run, &data);
        }
    }
    send_prompt(&run, &first.prompt);
}

/// Creates the session with the level's rules, or checks the one to continue.
fn open_session(run: &OcRun, first: &FirstTurn) -> Result<String, (&'static str, String)> {
    let client = run.client.get().ok_or(("serverStart", String::new()))?;
    if let Some(id) = first.resume.as_deref() {
        // Checked by `start_opencode`: letters and digits after `ses_`.
        let path = format!("/api/session/{id}");
        return match client.request("GET", &path, None) {
            // The session keeps the rules of its creation: set this run's
            // level, or the run does not continue (a level never widens).
            Ok((200..=299, _)) => {
                match client.request("PATCH", &path, Some(&update_session_body(first.level))) {
                    Ok((200..=299, _)) => Ok(id.to_string()),
                    Ok((404, _)) => Err(("sessionGone", SESSION_GONE.to_string())),
                    _ => Err(("serverStart", RULES_NOT_SET.to_string())),
                }
            }
            Ok((404, _)) => Err(("sessionGone", SESSION_GONE.to_string())),
            Ok((status, body)) => Err((
                "serverStart",
                server_message(&body).unwrap_or_else(|| {
                    format!("OpenCode could not open the session (HTTP {status}).")
                }),
            )),
            Err(e) => Err(("serverStart", e)),
        };
    }
    let body = create_session_body(&run.cwd, &opencode_title(&first.prompt), first.level);
    match client.request("POST", "/api/session", Some(&body)) {
        Ok((200..=299, text)) => {
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            v.get("data")
                .and_then(|d| d.get("id"))
                .or_else(|| v.get("id"))
                .and_then(Value::as_str)
                .filter(|id| check_agent_session_id(RunAgent::Opencode, id).is_ok())
                .map(String::from)
                .ok_or((
                    "serverStart",
                    "OpenCode answered without a valid session id.".to_string(),
                ))
        }
        Ok((status, text)) => Err((
            "serverStart",
            server_message(&text).unwrap_or_else(|| {
                format!("OpenCode could not create the session (HTTP {status}).")
            }),
        )),
        Err(e) => Err(("serverStart", e)),
    }
}

/// One turn: the instruction in the stream, then `POST …/prompt`. The caller
/// holds `busy`. A refusal is an error line, and the run waits at your turn;
/// after a Stop from GitWand nothing is sent or reported.
fn send_prompt(run: &OcRun, text: &str) {
    run.dropping.store(false, Ordering::SeqCst);
    run.turn.fetch_add(1, Ordering::SeqCst);
    run.epoch.fetch_add(1, Ordering::SeqCst);
    *lock(&run.limit) = StepLimit::new(run.max_turns);
    let (Some(client), Some(session)) = (run.client.get(), run.session.get()) else {
        release(run);
        return;
    };
    if run.closed.load(Ordering::SeqCst) {
        release(run);
        return;
    }
    terminal::deliver_line(run.id, user_echo_line(text));
    run.prompting.store(true, Ordering::SeqCst);
    let sent = client.request(
        "POST",
        &format!("/api/session/{session}/prompt"),
        Some(&json!({ "text": text })),
    );
    // OpenCode has the prompt now: a status read sent before this answer may not show it.
    // The epoch moves before the flag drops, so a resync that misses one sees the other.
    run.epoch.fetch_add(1, Ordering::SeqCst);
    run.prompting.store(false, Ordering::SeqCst);
    let refusal = match sent {
        Ok((200..=299, _)) => return,
        Ok((status, body)) => server_message(&body)
            .unwrap_or_else(|| format!("OpenCode refused the instruction (HTTP {status}).")),
        Err(e) => e,
    };
    if !run.stopped.load(Ordering::SeqCst) {
        terminal::deliver_line(run.id, error_line("prompt", &refusal));
    }
    release(run);
}

/// The turn is over: a follow-up may take the run.
fn release(run: &OcRun) {
    run.epoch.fetch_add(1, Ordering::SeqCst);
    run.busy.store(false, Ordering::SeqCst);
}

/// What `resync` writes when OpenCode lists the session as idle: the reader
/// ends the turn on it (its end went with the old stream).
const IDLE_LINE: &str = "{\"type\":\"gitwand/idle\"}\n";

/// Reads `/api/event` until the server goes: one reconnect after 500 ms,
/// then the driver ends. `open_tx` is told once the first stream is up; if
/// none ever opens, `drive` reports it.
fn stream_events(run: Arc<OcRun>, open_tx: mpsc::Sender<()>) {
    let Some(client) = run.client.get() else {
        return;
    };
    let mut open_tx = Some(open_tx);
    for attempt in 0..2 {
        if attempt > 0 {
            std::thread::sleep(RECONNECT_DELAY);
        }
        if run.closed.load(Ordering::SeqCst) {
            break;
        }
        let _ = client.sse_with_open(
            "/api/event",
            &mut || {
                if let Some(tx) = open_tx.take() {
                    let _ = tx.send(());
                } else if attempt > 0 {
                    resync(&run, client);
                }
            },
            &mut |data| {
                if run.closed.load(Ordering::SeqCst) {
                    return false;
                }
                let mut early = lock(&run.events);
                if run.session.get().is_none() {
                    if early.len() < EARLY_EVENTS_CAP {
                        early.push(data.to_string());
                    }
                } else {
                    handle_event(&run, data);
                }
                true
            },
        );
    }
    let known = {
        let _order = lock(&run.events);
        run.events_ended.store(true, Ordering::SeqCst);
        run.session.get().is_some()
    };
    if open_tx.is_some() || !known {
        return; // still starting: `drive` ends the run with its error line
    }
    end(&run);
}

/// After a reconnect (the new stream is open, so no later event is missed):
/// the turn's end may have gone with the old stream, so OpenCode's list of
/// running sessions says whether the turn is still on. Idle writes
/// `gitwand/idle` (the reader ends the turn on it; not after a limit's marker,
/// which already did) and clears `busy` and a limit's drop, unless a turn was
/// taken or let go while the request was out, or a prompt is still unanswered; a list that cannot be read ends
/// the run rather than leave it waiting for an end that will never come.
fn resync(run: &OcRun, client: &Loopback) {
    let Some(session) = run.session.get() else {
        return; // still starting: nothing was sent yet
    };
    // Read before the request: an answer about a turn taken or let go since is not used.
    let busy_before = run.busy.load(Ordering::SeqCst);
    let epoch_before = run.epoch.load(Ordering::SeqCst);
    let running = match client.request("GET", "/api/session/active", None) {
        Ok((200..=299, body)) => serde_json::from_str::<Value>(&body).ok().and_then(|v| {
            v.get("data")
                .and_then(Value::as_object)
                .map(|d| d.contains_key(session))
        }),
        _ => None,
    };
    match running {
        Some(true) => {}
        Some(false) => {
            let _order = lock(&run.events);
            if !busy_before
                || !run.busy.load(Ordering::SeqCst)
                || run.prompting.load(Ordering::SeqCst)
                || run.epoch.load(Ordering::SeqCst) != epoch_before
            {
                // no turn was on, a prompt is still out, or a turn started since the request
                return;
            }
            // A turn stopped at its limit already ended for the reader (its marker).
            let limit_ended = run.dropping.swap(false, Ordering::SeqCst);
            if !limit_ended && !run.closed.load(Ordering::SeqCst) {
                terminal::deliver_line(run.id, IDLE_LINE.to_string());
            }
            release(run);
        }
        None => {
            if !run.closed.load(Ordering::SeqCst) {
                fail(run, "events", STATUS_LOST);
            }
        }
    }
}

/// One event of the stream (called under `run.events`, so in order).
fn handle_event(run: &Arc<OcRun>, data: &str) {
    let Some(session) = run.session.get() else {
        return;
    };
    match classify_event(data, session) {
        OcEvent::Deliver { line, end } => {
            if run.dropping.load(Ordering::SeqCst) {
                if end {
                    run.dropping.store(false, Ordering::SeqCst);
                    release(run);
                } else if is_usage(data) {
                    // the turn's cost still reaches the end block
                    terminal::deliver_line(run.id, line);
                }
                return;
            }
            terminal::deliver_line(run.id, line);
            if end {
                release(run);
            }
        }
        OcEvent::StepStarted => {
            if run.dropping.load(Ordering::SeqCst) {
                return;
            }
            let marker = lock(&run.limit).step_started();
            if let Some(mut marker) = marker {
                marker.push('\n');
                run.dropping.store(true, Ordering::SeqCst);
                terminal::deliver_line(run.id, marker);
                let run = Arc::clone(run);
                let turn = run.turn.load(Ordering::SeqCst);
                std::thread::spawn(move || stop_at_limit(&run, turn));
            }
        }
        OcEvent::Ask(ask) => {
            // Not guarded: a panic here loses one reply, and the card it may
            // hold is released by the run's end like any other.
            let run = Arc::clone(run);
            std::thread::spawn(move || answer_ask(&run, ask));
        }
        OcEvent::ForeignAsk { session, ask } => {
            let run = Arc::clone(run);
            std::thread::spawn(move || answer_foreign(&run, &session, &ask));
        }
        OcEvent::Replied { request_id } => replied(run, &request_id),
        OcEvent::Drop => {}
    }
}

/// A request of another session of the run's server: `reject` at once, and
/// the run says so. An id that cannot be put in a path gets no call: its
/// denied line says why, and the run ends (the request, and the run's turn
/// behind it, would otherwise wait for ever).
fn answer_foreign(run: &OcRun, session: &str, ask: &PermissionAsk) {
    let quiet = run.closed.load(Ordering::SeqCst) || run.dropping.load(Ordering::SeqCst);
    let addressable =
        is_permission_id(&ask.id) && check_agent_session_id(RunAgent::Opencode, session).is_ok();
    if addressable {
        if let Some(client) = run.client.get() {
            let _ = client.request(
                "POST",
                &format!("/api/session/{session}/permission/{}/reply", ask.id),
                Some(&json!({ "decision": "reject", "message": FOREIGN_SESSION })),
            );
        }
    }
    if !quiet {
        let reason = if addressable {
            FOREIGN_SESSION
        } else {
            BAD_REQUEST_ID
        };
        terminal::deliver_line(run.id, denied_line(ask, reason));
    }
    if !addressable && !run.closed.load(Ordering::SeqCst) {
        // No reply can be sent: the request would wait, and the run's turn with it.
        fail(run, "permission", FOREIGN_UNANSWERED);
    }
}

/// `session.usage.updated`, the one event a dropped turn still delivers.
fn is_usage(data: &str) -> bool {
    serde_json::from_str::<Value>(data)
        .ok()
        .is_some_and(|v| v.get("type").and_then(Value::as_str) == Some("session.usage.updated"))
}

/// The turn `turn` passed its step limit: OpenCode is asked to interrupt it.
/// If it refuses, or the turn has not ended `limit_end_wait` later, the run
/// ends (one error line): a turn is never left running past its limit.
fn stop_at_limit(run: &OcRun, turn: u64) {
    let still_dropping = || {
        !run.closed.load(Ordering::SeqCst)
            && run.dropping.load(Ordering::SeqCst)
            && run.turn.load(Ordering::SeqCst) == turn
    };
    let accepted = match (run.client.get(), run.session.get()) {
        (Some(client), Some(session)) => matches!(
            client.request("POST", &format!("/api/session/{session}/interrupt"), None),
            Ok((200..=299, _))
        ),
        _ => false,
    };
    if accepted {
        let deadline = Instant::now() + run.limit_end_wait;
        while still_dropping() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    if still_dropping() {
        fail(run, "limit", LIMIT_NOT_STOPPED);
    }
}

/// `POST …/interrupt`, best effort.
fn interrupt(run: &OcRun, client: Option<&Loopback>) {
    if let (Some(client), Some(session)) = (client, run.session.get()) {
        let _ = client.request("POST", &format!("/api/session/{session}/interrupt"), None);
    }
}

/// A permission request of the run's session: the card, then OpenCode's
/// reply. Only a click allows (`once`); anything else is a `reject`.
fn answer_ask(run: &OcRun, ask: PermissionAsk) {
    let stopped = || run.closed.load(Ordering::SeqCst) || run.dropping.load(Ordering::SeqCst);
    if !is_permission_id(&ask.id) {
        // Never put in a path, so never answered: the run says why it waits.
        lock(&run.perms).unmatched.remove(&ask.id);
        if !stopped() {
            terminal::deliver_line(run.id, denied_line(&ask, BAD_REQUEST_ID));
        }
        return;
    }
    let (Some(client), Some(session)) = (run.client.get(), run.session.get()) else {
        return;
    };
    if lock(&run.perms).unmatched.remove(&ask.id) {
        return; // already answered by another client of OpenCode
    }
    let mut decision = None;
    if !stopped() {
        let held = run.hub.and_then(|hub| {
            hub.hold_verdict(
                run.id,
                &ask.action,
                json!({ "resources": ask.resources, "metadata": ask.metadata }),
                opencode_permission_summary(&ask, &run.cwd),
                Instant::now(),
            )
            .map(|h| (hub, h))
        });
        if let Some((hub, (hub_id, rx))) = held {
            {
                // A reply that came while the card was being made releases it.
                let mut perms = lock(&run.perms);
                if perms.unmatched.remove(&ask.id) {
                    drop(perms);
                    hub.resolved_elsewhere(&hub_id);
                    return;
                }
                perms.held.insert(ask.id.clone(), hub_id);
            }
            // Ended meanwhile: `end` may have released the session before
            // this card existed.
            if run.closed.load(Ordering::SeqCst) {
                hub.session_exited(run.id);
            }
            let outcome = rx.recv();
            let mut perms = lock(&run.perms);
            if perms.held.remove(&ask.id).is_none() {
                return; // answered by another client of OpenCode
            }
            perms.answered.insert(ask.id.clone());
            drop(perms);
            if let Ok(Outcome::Verdict(d)) = outcome {
                decision = Some(d);
            }
        }
    }
    lock(&run.perms).answered.insert(ask.id.clone());
    let body = reply_body(decision.as_ref());
    let _ = client.request(
        "POST",
        &format!("/api/session/{session}/permission/{}/reply", ask.id),
        Some(&body),
    );
    if body["decision"] == "reject" && !stopped() {
        let reason = body["message"].as_str().unwrap_or(NOBODY_ANSWERED);
        terminal::deliver_line(run.id, denied_line(&ask, reason));
    }
}

/// `permission.replied`: ours is dropped; one GitWand still holds was
/// answered elsewhere, and its card goes.
fn replied(run: &OcRun, request_id: &str) {
    let hub_id = {
        let mut perms = lock(&run.perms);
        if perms.answered.remove(request_id) {
            return;
        }
        let held = perms.held.remove(request_id);
        // An id GitWand would never answer is not kept (it never leaves).
        if held.is_none() && is_permission_id(request_id) && perms.unmatched.len() < UNMATCHED_CAP {
            perms.unmatched.insert(request_id.to_string());
        }
        held
    };
    if let (Some(hub), Some(hub_id)) = (run.hub, hub_id) {
        hub.resolved_elsewhere(&hub_id);
    }
}

/// An error line, then the end of the session. After a Stop from GitWand
/// there is no error to report, so nothing is written.
fn fail(run: &OcRun, code: &str, text: &str) {
    if !run.stopped.load(Ordering::SeqCst) {
        terminal::deliver_line(run.id, error_line(code, text));
    }
    end(run);
}

/// Runs a driver thread's body; a panic ends the session (stopped, child
/// reaped) rather than leaving it without a driver.
fn guarded(run: Arc<OcRun>, body: impl FnOnce(Arc<OcRun>)) {
    let keep = Arc::clone(&run);
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| body(run))).is_err() {
        if !keep.stopped.load(Ordering::SeqCst) && !keep.closed.load(Ordering::SeqCst) {
            terminal::deliver_line(keep.id, error_line("serverStart", DRIVER_FAILED));
        }
        end(&keep);
    }
}

/// The driver is done: the run leaves the registry, its cards go, and the
/// session stops (its one exit comes from the terminal registry).
fn end(run: &OcRun) {
    run.closed.store(true, Ordering::SeqCst);
    {
        let mut runs = oc_runs();
        if runs
            .get(&run.id)
            .is_some_and(|r| std::ptr::eq(Arc::as_ptr(r), run))
        {
            runs.remove(&run.id);
        }
    }
    if let Some(hub) = run.hub {
        hub.session_exited(run.id);
    }
    let _ = tauri::async_runtime::block_on(terminal::stop_session(run.id));
}

/// A follow-up on an OpenCode run (`None`: `id` is not one). Waits for the
/// turn to end, then sends the next prompt.
pub(crate) fn opencode_follow_up(id: u64, text: &str) -> Option<Result<(), String>> {
    let run = oc_run(id)?;
    let deadline = Instant::now() + run.follow_up_wait;
    loop {
        if run.closed.load(Ordering::SeqCst) {
            return Some(Err("The run has ended.".to_string()));
        }
        if run
            .busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            break;
        }
        if Instant::now() >= deadline {
            return Some(Err("The run is still working on its turn.".to_string()));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    send_prompt(&run, text);
    Some(Ok(()))
}

/// Stop, before the session itself is stopped: the run leaves the registry,
/// OpenCode is asked to interrupt the turn (1 s, best effort), and the run's
/// cards go (each is answered `reject`). Blocking.
pub(crate) fn stop_opencode(id: u64) {
    let Some(run) = oc_runs().remove(&id) else {
        return;
    };
    run.stopped.store(true, Ordering::SeqCst);
    run.closed.store(true, Ordering::SeqCst);
    interrupt(&run, run.stop_client.get());
    if let Some(hub) = run.hub {
        hub.session_exited(id);
    }
}

/// Parity entry for the OpenCode actions of `agent_runs::parity`.
pub(crate) fn parity(action: &str, args: &Value) -> Result<Value, String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    let level = || -> Result<RunLevel, String> {
        super::agent_runs::parse_level(s("level").ok_or("missing level")?)
    };
    match action {
        "opencode-rules" => Ok(json!({ "rules": opencode_rules(level()?) })),
        "opencode-session" => {
            let cwd = s("cwd").ok_or("missing cwd")?;
            let prompt = s("prompt").ok_or("missing prompt")?;
            Ok(
                json!({ "body": create_session_body(Path::new(cwd), &opencode_title(prompt), level()?) }),
            )
        }
        "opencode-event" => {
            let data = s("data").ok_or("missing data")?;
            let session = s("session").ok_or("missing session")?;
            Ok(match classify_event(data, session) {
                OcEvent::Deliver { line, end } => {
                    json!({ "kind": "deliver", "line": line, "end": end })
                }
                OcEvent::Ask(a) => json!({
                    "kind": "ask",
                    "id": a.id,
                    "action": a.action,
                    "resources": a.resources,
                    "metadata": a.metadata,
                    "toolId": a.tool_id,
                }),
                OcEvent::ForeignAsk { session, ask: a } => json!({
                    "kind": "foreignAsk",
                    "session": session,
                    "id": a.id,
                    "action": a.action,
                    "resources": a.resources,
                    "metadata": a.metadata,
                    "toolId": a.tool_id,
                }),
                OcEvent::Replied { request_id } => {
                    json!({ "kind": "replied", "requestId": request_id })
                }
                OcEvent::StepStarted => json!({ "kind": "stepStarted" }),
                OcEvent::Drop => json!({ "kind": "drop" }),
            })
        }
        "opencode-reply" => {
            let d = match s("decision") {
                Some("allow") => Some(Decision::Allow),
                Some("deny") => Some(Decision::Deny(s("reason").unwrap_or("").to_string())),
                None => None,
                Some(other) => return Err(format!("unknown decision: {other}")),
            };
            Ok(json!({ "body": reply_body(d.as_ref()) }))
        }
        "opencode-listening" => {
            Ok(json!({ "port": parse_listening(s("line").ok_or("missing line")?) }))
        }
        "opencode-summary" => {
            let strings = |k: &str| -> Vec<String> {
                args.get(k)
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let ask = PermissionAsk {
                id: String::new(),
                // Not `action`: the probe's own key names the parity action.
                action: s("permission").ok_or("missing permission")?.to_string(),
                resources: strings("resources"),
                metadata: args.get("metadata").cloned().unwrap_or_else(|| json!({})),
                tool_id: None,
            };
            let cwd = s("cwd").ok_or("missing cwd")?;
            Ok(json!({ "summary": opencode_permission_summary(&ask, Path::new(cwd)) }))
        }
        "opencode-steps" => {
            let n = |k: &str| {
                args.get(k)
                    .and_then(Value::as_u64)
                    .ok_or(format!("missing {k}"))
            };
            let mut limit = StepLimit::new(n("max")? as u32);
            let markers: Vec<Option<String>> = (0..n("n")?.min(1000))
                .map(|_| limit.step_started())
                .collect();
            Ok(json!({ "markers": markers }))
        }
        "opencode-update" => Ok(json!({ "body": update_session_body(level()?) })),
        "opencode-env" => Ok(env_parity()),
        "opencode-error" => Ok(json!({
            "line": error_line(s("code").ok_or("missing code")?, s("text").ok_or("missing text")?)
        })),
        other => Err(format!("unknown action: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    const SESSION: &str = "ses_FixtureSession000000000001";

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/workspace/runReaders/__fixtures__/opencode")
            .join(name);
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .to_string()
    }

    fn ev(typ: &str, data: serde_json::Value) -> String {
        json!({ "id": "evt_1", "type": typ, "location": { "directory": "/repo" }, "data": data })
            .to_string()
    }

    fn ask() -> PermissionAsk {
        PermissionAsk {
            id: "per_1".into(),
            action: "edit".into(),
            resources: vec!["/repo/a.txt".into()],
            metadata: json!({}),
            tool_id: Some("call_1".into()),
        }
    }

    #[test]
    fn serve_args_are_loopback_port_zero() {
        assert_eq!(
            opencode_serve_args(),
            ["serve", "--hostname", "127.0.0.1", "--port", "0"]
        );
        for flag in OPENCODE_SERVE_FLAGS {
            assert!(opencode_serve_args().iter().any(|a| a == flag));
        }
    }

    #[test]
    fn parse_listening_accepts_loopback_only() {
        assert_eq!(
            parse_listening("server listening on http://127.0.0.1:50149"),
            Some(50149)
        );
        assert_eq!(
            parse_listening("server listening on http://0.0.0.0:1"),
            None
        );
        assert_eq!(
            parse_listening("server listening on http://example.com:1"),
            None
        );
        assert_eq!(
            parse_listening("server listening on http://127.0.0.1:65536"),
            None
        );
        assert_eq!(parse_listening(""), None);
    }

    #[test]
    fn major_version_is_read() {
        assert_eq!(parse_opencode_major("opencode v2.4.4"), Some(2));
        assert_eq!(parse_opencode_major("1.17.11"), Some(1));
        assert_eq!(parse_opencode_major(""), None);
    }

    #[test]
    fn rules_follow_decision_o3() {
        assert_eq!(
            opencode_rules(RunLevel::Write),
            json!([
                {"action":"edit","resource":"*","effect":"allow"},
                {"action":"external_directory","resource":"*","effect":"ask"},
                {"action":"shell","resource":"*","effect":"ask"},
                {"action":"bash","resource":"*","effect":"ask"},
                {"action":"webfetch","resource":"*","effect":"ask"},
                {"action":"subagent","resource":"*","effect":"deny"},
            ])
        );
        assert_eq!(
            opencode_rules(RunLevel::Read),
            json!([
                {"action":"edit","resource":"*","effect":"deny"},
                {"action":"external_directory","resource":"*","effect":"ask"},
                {"action":"shell","resource":"*","effect":"ask"},
                {"action":"bash","resource":"*","effect":"ask"},
                {"action":"webfetch","resource":"*","effect":"ask"},
                {"action":"subagent","resource":"*","effect":"deny"},
            ])
        );
        for level in [RunLevel::Read, RunLevel::Write] {
            for rule in opencode_rules(level).as_array().unwrap() {
                if rule["action"] != "edit" {
                    assert_ne!(rule["effect"], "allow");
                }
            }
        }
    }

    #[test]
    fn session_body_holds_directory_title_and_rules() {
        let body = create_session_body(Path::new("/work/tree"), "GitWand: fix", RunLevel::Read);
        assert_eq!(body["location"]["directory"], "/work/tree");
        assert_eq!(body["title"], "GitWand: fix");
        assert_eq!(body["permissions"], opencode_rules(RunLevel::Read));
    }

    #[test]
    fn observed_session_created_is_dropped() {
        let data = fixture("observed-session-created.jsonl");
        assert!(matches!(classify_event(&data, SESSION), OcEvent::Drop));
    }

    #[test]
    fn observed_permission_asked_is_an_ask() {
        let data = fixture("observed-permission-asked.jsonl");
        match classify_event(&data, SESSION) {
            OcEvent::Ask(a) => {
                assert!(a.id.starts_with("per_"));
                assert_eq!(a.action, "edit");
                assert_eq!(a.resources, vec!["foo.txt".to_string()]);
                assert_eq!(a.metadata["filepath"], "foo.txt");
                assert_eq!(a.tool_id, None);
            }
            _ => panic!("expected an ask"),
        }
        // seen by a run of another session: answered as a foreign ask
        assert!(matches!(
            classify_event(&data, "ses_other"),
            OcEvent::ForeignAsk { .. }
        ));
    }

    #[test]
    fn ask_carries_the_tool_id_of_its_source() {
        let data = ev(
            "permission.asked",
            json!({"id":"per_2","sessionID":SESSION,"action":"shell","resources":["ls"],
                   "source":{"type":"tool","messageID":"msg_1","id":"call_9"}}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::Ask(a) => assert_eq!(a.tool_id.as_deref(), Some("msg_1:call_9")),
            _ => panic!("expected an ask"),
        }
    }

    #[test]
    fn ask_tool_id_is_scoped_by_its_message() {
        let data = ev(
            "permission.asked",
            json!({"id":"per_2","sessionID":SESSION,"action":"shell","resources":["ls"],
                   "source":{"type":"tool","id":"call_9"}}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::Ask(a) => assert_eq!(a.tool_id.as_deref(), Some("call_9")),
            _ => panic!("expected an ask"),
        }
    }

    #[test]
    fn an_ask_of_another_session_is_a_foreign_ask() {
        let data = ev(
            "permission.asked",
            json!({"id":"per_3","sessionID":"ses_Child01","action":"edit","resources":["/r/a"],
                   "source":{"type":"tool","messageID":"msg_c","id":"call_c"}}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::ForeignAsk { session, ask } => {
                assert_eq!(session, "ses_Child01");
                assert_eq!(ask.id, "per_3");
                assert_eq!(ask.action, "edit");
                assert_eq!(ask.tool_id.as_deref(), Some("msg_c:call_c"));
            }
            other => panic!("expected a foreign ask, got {other:?}"),
        }
        // without a session it cannot be answered: dropped
        let none = ev("permission.asked", json!({"id":"per_4","action":"edit"}));
        assert!(matches!(classify_event(&none, SESSION), OcEvent::Drop));
        // other foreign events stay dropped
        let replied = ev(
            "permission.replied",
            json!({"sessionID":"ses_Child01","requestID":"per_3"}),
        );
        assert!(matches!(classify_event(&replied, SESSION), OcEvent::Drop));
    }

    #[test]
    fn replied_is_matched_on_the_session() {
        let ours = ev(
            "permission.replied",
            json!({"sessionID":SESSION,"requestID":"per_1","reply":"reject"}),
        );
        match classify_event(&ours, SESSION) {
            OcEvent::Replied { request_id } => assert_eq!(request_id, "per_1"),
            _ => panic!("expected replied"),
        }
        assert!(matches!(classify_event(&ours, "ses_other"), OcEvent::Drop));
    }

    #[test]
    fn kept_events_are_delivered_without_location() {
        let data = ev(
            "session.text.ended",
            json!({"sessionID":SESSION,"text":"hello"}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::Deliver { line, end } => {
                assert!(!end);
                assert!(line.ends_with('\n'));
                assert!(!line.contains("location"));
                let v: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
                assert_eq!(v["type"], "session.text.ended");
                assert_eq!(v["data"]["text"], "hello");
            }
            _ => panic!("expected deliver"),
        }
    }

    #[test]
    fn execution_ends_are_delivered_with_end_set() {
        for t in ["succeeded", "failed", "interrupted"] {
            let typ = format!("session.execution.{t}");
            let data = ev(&typ, json!({"sessionID":SESSION}));
            match classify_event(&data, SESSION) {
                OcEvent::Deliver { end, .. } => assert!(end, "{t}"),
                _ => panic!("expected deliver"),
            }
            assert!(is_execution_end(&typ));
        }
        let started = ev("session.execution.started", json!({"sessionID":SESSION}));
        match classify_event(&started, SESSION) {
            OcEvent::Deliver { end, .. } => assert!(!end),
            _ => panic!("expected deliver"),
        }
        assert!(!is_execution_end("session.text.ended"));
    }

    #[test]
    fn deltas_foreign_sessions_and_junk_are_dropped() {
        let delta = ev(
            "session.text.delta",
            json!({"sessionID":SESSION,"delta":"x"}),
        );
        assert!(matches!(classify_event(&delta, SESSION), OcEvent::Drop));
        let other = ev(
            "session.text.ended",
            json!({"sessionID":"ses_other","text":"x"}),
        );
        assert!(matches!(classify_event(&other, SESSION), OcEvent::Drop));
        assert!(matches!(classify_event("not json", SESSION), OcEvent::Drop));
        assert!(matches!(classify_event("{}", SESSION), OcEvent::Drop));
        let fs = ev("filesystem.changed", json!({}));
        assert!(matches!(classify_event(&fs, SESSION), OcEvent::Drop));
    }

    #[test]
    fn step_started_is_not_delivered() {
        let data = ev("session.step.started", json!({"sessionID":SESSION}));
        assert!(matches!(
            classify_event(&data, SESSION),
            OcEvent::StepStarted
        ));
    }

    #[test]
    fn a_huge_event_becomes_a_truncated_marker() {
        let data = ev(
            "session.tool.success",
            json!({"sessionID":SESSION,"id":"c","content":"x".repeat(300 * 1024)}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::Deliver { line, .. } => {
                let v: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
                assert_eq!(v["type"], "gitwand/truncated");
                assert!(v["bytes"].as_u64().unwrap() > 300 * 1024);
                assert!(line.len() < 100);
            }
            _ => panic!("expected deliver"),
        }
    }

    #[test]
    fn replies_never_say_always() {
        let allow = reply_body(Some(&Decision::Allow));
        assert_eq!(allow, json!({"decision":"once"}));
        let deny = reply_body(Some(&Decision::Deny("x".into())));
        assert_eq!(deny, json!({"decision":"reject","message":"x"}));
        let blank = reply_body(Some(&Decision::Deny("  ".into())));
        assert_eq!(blank["message"], "Denied from GitWand.");
        let none = reply_body(None);
        assert_eq!(
            none,
            json!({"decision":"reject","message":"Nobody answered in GitWand."})
        );
        for b in [allow, deny, blank, none] {
            assert!(!b.to_string().contains("always"));
        }
    }

    #[test]
    fn summary_lists_edit_resources_relative_to_the_cwd() {
        let a = PermissionAsk {
            resources: vec!["/repo/src/a.txt".into(), "/repo/b.txt".into()],
            ..ask()
        };
        let s = opencode_permission_summary(&a, Path::new("/repo"));
        assert!(s.text.contains("src/a.txt"));
        assert!(s.text.contains("b.txt"));
        assert!(!s.text.contains("/repo"));
    }

    #[test]
    fn summary_shows_the_shell_command() {
        let a = PermissionAsk {
            action: "shell".into(),
            resources: vec!["git *".into()],
            metadata: json!({"command":"git status"}),
            ..ask()
        };
        assert_eq!(
            opencode_permission_summary(&a, Path::new("/repo")).text,
            "git status"
        );
    }

    #[test]
    fn summary_of_an_unknown_action_is_canonical_json() {
        let a = PermissionAsk {
            action: "mystery".into(),
            resources: vec!["r".into()],
            metadata: json!({"b":1,"a":2}),
            ..ask()
        };
        let s = opencode_permission_summary(&a, Path::new("/repo"));
        assert_eq!(s.text, r#"{"metadata":{"a":2,"b":1},"resources":["r"]}"#);
    }

    #[test]
    fn gitwand_lines() {
        let a = ask();
        let v: serde_json::Value = serde_json::from_str(denied_line(&a, "no").trim_end()).unwrap();
        assert_eq!(
            v,
            json!({"type":"gitwand/denied","toolId":"call_1","tool":"edit","reason":"no"})
        );
        let none = PermissionAsk {
            tool_id: None,
            ..ask()
        };
        let v: serde_json::Value =
            serde_json::from_str(denied_line(&none, "no").trim_end()).unwrap();
        assert!(v["toolId"].is_null());
        assert!(denied_line(&a, "no").ends_with('\n'));
        assert_eq!(
            session_line("ses_abc"),
            "{\"type\":\"gitwand/session\",\"sessionId\":\"ses_abc\"}\n"
        );
        let e: serde_json::Value =
            serde_json::from_str(error_line("serverStart", "boom").trim_end()).unwrap();
        assert_eq!(
            e,
            json!({"type":"gitwand/error","code":"serverStart","text":"boom"})
        );
        assert!(error_line("prompt", "x").ends_with('\n'));
    }

    #[test]
    fn step_limit_marks_once_past_the_max() {
        let mut l = StepLimit::new(2);
        assert_eq!(l.step_started(), None);
        assert_eq!(l.step_started(), None);
        assert_eq!(
            l.step_started().as_deref(),
            Some(r#"{"type":"gitwand/limit","limit":"turns","max":2}"#)
        );
        assert_eq!(l.step_started(), None);
    }

    #[test]
    fn password_is_64_hex_chars_and_differs() {
        let p = new_password();
        assert_eq!(p.len(), 64);
        assert!(p.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(p, new_password());
    }

    #[test]
    fn basic_auth_encodes_opencode_user() {
        assert_eq!(basic_auth("p"), "Basic b3BlbmNvZGU6cA==");
    }
}

/// The driver against a fake `opencode serve`: an in-test HTTP server whose
/// port a fake `sh` `opencode` prints.
#[cfg(all(test, unix))]
mod driver_tests {
    use super::*;
    use crate::commands::agent_permissions::{PermissionEvent, PermissionHub, ResolvedBy};
    use crate::commands::agent_runs::tests::commands::{
        collecting, fake, ok, repo, PushProbe, Repo,
    };
    use crate::commands::agent_runs::{
        run_stop, send_follow_up, start_run, start_run_opts, LoginKind, RunAgent, RunLimits,
        StartSpec,
    };
    use crate::commands::terminal::{exit_deliveries, TerminalEvent};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    const SID: &str = "ses_TestSession0001";

    #[derive(Clone, Debug)]
    struct Req {
        method: String,
        path: String,
        auth: Option<String>,
        body: String,
    }

    type Reply = (u16, String, Vec<Value>);
    /// The script sees each request, and the open event streams (to push
    /// before it answers).
    type Script = dyn Fn(&Req, &Mutex<Vec<TcpStream>>) -> Option<Reply> + Send + Sync;

    /// A scripted `opencode serve`: Basic auth checked against the password
    /// the fake binary wrote, default routes, events pushed on every open
    /// `/api/event` stream.
    struct FakeServer {
        port: u16,
        log: Arc<Mutex<Vec<Req>>>,
        streams: Arc<Mutex<Vec<TcpStream>>>,
        /// `/api/event` is refused (the server is going away).
        refuse_events: Arc<AtomicBool>,
        stopped: Arc<AtomicBool>,
    }

    /// The streams close with the test, so the run's event thread ends too.
    impl Drop for FakeServer {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::SeqCst);
            self.close_streams();
            // wakes `accept`, which then sees `stopped`
            let _ = TcpStream::connect(("127.0.0.1", self.port));
        }
    }

    fn event(typ: &str, data: Value) -> Value {
        json!({"id":"evt_t","type":typ,"location":{"directory":"/x"},"data":data})
    }

    fn mine(typ: &str, mut data: Value) -> Value {
        data["sessionID"] = json!(SID);
        event(typ, data)
    }

    fn push_to(streams: &Mutex<Vec<TcpStream>>, ev: &Value) {
        let payload = format!("data: {ev}\n\n");
        let frame = format!("{:x}\r\n{payload}\r\n", payload.len());
        for s in streams.lock().unwrap().iter_mut() {
            let _ = s.write_all(frame.as_bytes());
            let _ = s.flush();
        }
    }

    fn read_req(s: &mut TcpStream) -> Option<(Req, String)> {
        s.set_read_timeout(Some(Duration::from_secs(5))).ok();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = s.read(&mut buf).ok()?;
            if n == 0 {
                return None;
            }
            got.extend_from_slice(&buf[..n]);
            let t = String::from_utf8_lossy(&got).into_owned();
            if let Some(i) = t.find("\r\n\r\n") {
                let head = &t[..i];
                let len = head
                    .lines()
                    .find_map(|l| l.strip_prefix("Content-Length: "))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if got.len() >= i + 4 + len {
                    let mut first = head.lines().next()?.split(' ');
                    let method = first.next()?.to_string();
                    let path = first.next()?.to_string();
                    let auth = head
                        .lines()
                        .find_map(|l| l.strip_prefix("Authorization: "))
                        .map(String::from);
                    let body = t[i + 4..].to_string();
                    return Some((
                        Req {
                            method,
                            path,
                            auth,
                            body,
                        },
                        t,
                    ));
                }
            }
        }
    }

    fn default_reply(req: &Req) -> Reply {
        let session = format!("/api/session/{SID}");
        match (req.method.as_str(), req.path.as_str()) {
            ("POST", "/api/session") => (200, json!({"data":{"id":SID}}).to_string(), vec![]),
            // no session is running (OpenCode lists the busy ones only)
            ("GET", "/api/session/active") => (200, json!({"data":{}}).to_string(), vec![]),
            ("GET", p) if p == session => (200, json!({"data":{"id":SID}}).to_string(), vec![]),
            ("GET", p) if p.starts_with("/api/session/") => (
                404,
                json!({"message":"Session not found"}).to_string(),
                vec![],
            ),
            ("POST", p) if p.ends_with("/prompt") => (200, json!({"data":{}}).to_string(), vec![]),
            ("POST", p) if p.ends_with("/interrupt") => (
                200,
                json!({"data":{"interrupted":true}}).to_string(),
                vec![],
            ),
            ("POST", p) if p.ends_with("/reply") => (204, String::new(), vec![]),
            ("PATCH", p) if p == session => (204, String::new(), vec![]),
            _ => (404, String::new(), vec![]),
        }
    }

    impl FakeServer {
        fn start(
            pwfile: PathBuf,
            script: impl Fn(&Req, &Mutex<Vec<TcpStream>>) -> Option<Reply> + Send + Sync + 'static,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let log = Arc::new(Mutex::new(Vec::new()));
            let streams = Arc::new(Mutex::new(Vec::<TcpStream>::new()));
            let script: Arc<Script> = Arc::new(script);
            let refuse_events = Arc::new(AtomicBool::new(false));
            let stopped = Arc::new(AtomicBool::new(false));
            let (log2, streams2, refuse2, stopped2) = (
                Arc::clone(&log),
                Arc::clone(&streams),
                Arc::clone(&refuse_events),
                Arc::clone(&stopped),
            );
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    if stopped2.load(Ordering::SeqCst) {
                        return;
                    }
                    let Ok(mut s) = conn else { continue };
                    let (log, streams, script, pwfile, refuse) = (
                        Arc::clone(&log2),
                        Arc::clone(&streams2),
                        Arc::clone(&script),
                        pwfile.clone(),
                        Arc::clone(&refuse2),
                    );
                    std::thread::spawn(move || {
                        let Some((req, _)) = read_req(&mut s) else {
                            return;
                        };
                        log.lock().unwrap().push(req.clone());
                        let pw = std::fs::read_to_string(&pwfile).unwrap_or_default();
                        if req.auth.as_deref() != Some(basic_auth(pw.trim()).as_str()) {
                            let _ = s.write_all(
                                b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n",
                            );
                            return;
                        }
                        if req.method == "GET" && req.path == "/api/event" {
                            if refuse.load(Ordering::SeqCst) {
                                return; // closed without an answer
                            }
                            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n");
                            let _ = s.flush();
                            streams.lock().unwrap().push(s);
                            return;
                        }
                        let (status, body, after) =
                            script(&req, &streams).unwrap_or_else(|| default_reply(&req));
                        let head = format!(
                            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = s.write_all(head.as_bytes());
                        let _ = s.write_all(body.as_bytes());
                        let _ = s.flush();
                        drop(s);
                        for ev in after {
                            push_to(&streams, &ev);
                        }
                    });
                }
            });
            FakeServer {
                port,
                log,
                streams,
                refuse_events,
                stopped,
            }
        }

        fn push(&self, ev: Value) {
            push_to(&self.streams, &ev);
        }

        /// Ends every open event stream (a clean EOF for the client).
        fn close_streams(&self) {
            for s in self.streams.lock().unwrap().drain(..) {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
        }

        fn event_subscriptions(&self) -> usize {
            self.requests()
                .iter()
                .filter(|q| q.path == "/api/event")
                .count()
        }

        fn requests(&self) -> Vec<Req> {
            self.log.lock().unwrap().clone()
        }

        fn wait_req(&self, what: &str, pred: impl Fn(&Req) -> bool) -> Req {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(r) = self.requests().into_iter().find(|r| pred(r)) {
                    return r;
                }
                assert!(Instant::now() < deadline, "the server never saw {what}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    /// Files the fake `opencode` writes.
    struct Files {
        pw: PathBuf,
        argv: PathBuf,
        env: PathBuf,
        stdin: PathBuf,
    }

    fn files(r: &Repo) -> Files {
        Files {
            pw: r.root.join("pw.txt"),
            argv: r.root.join("argv.txt"),
            env: r.root.join("env.txt"),
            stdin: r.root.join("stdin.txt"),
        }
    }

    /// `listen`: print the startup line (else nothing, and wait).
    fn fake_opencode(r: &Repo, port: u16, listen: bool) -> String {
        fake_opencode_with(r, port, listen, "")
    }

    /// `fake_opencode` running `prefix` (shell) first.
    fn fake_opencode_with(r: &Repo, port: u16, listen: bool, prefix: &str) -> String {
        let f = files(r);
        let listening = if listen {
            format!("echo 'server listening on http://127.0.0.1:{port}'")
        } else {
            String::new()
        };
        fake(
            &r.root,
            "opencode",
            &format!(
                "{prefix}printf '%s\\n' \"$@\" > '{argv}'\nprintf '%s' \"$OPENCODE_PASSWORD\" > '{pw}'\nprintf '%s' \"${{OPENCODE_DISABLE_PROJECT_CONFIG:-unset}}\" > '{env}'\n{listening}\ncat > '{stdin}'",
                argv = f.argv.display(),
                pw = f.pw.display(),
                env = f.env.display(),
                stdin = f.stdin.display(),
            ),
        )
    }

    fn oc_spec(binary: &str, task: &Path, prompt: &str, max_turns: u32) -> StartSpec {
        StartSpec {
            page: None,
            binary: binary.to_string(),
            task_path: task.to_string_lossy().into_owned(),
            shown: None,
            identity: None,
            agent: RunAgent::Opencode,
            prompt: prompt.to_string(),
            level: RunLevel::Write,
            limits: RunLimits {
                max_turns,
                max_budget_usd: None,
            },
            resume: None,
            settings: Vec::new(),
            login: LoginKind::Unknown,
        }
    }

    fn opts(hub: Option<&'static PermissionHub>) -> OcOptions {
        OcOptions {
            hub,
            listen_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(3),
            sse_idle: Duration::from_secs(60),
            follow_up_wait: Duration::from_secs(3),
            limit_end_wait: Duration::from_secs(5),
        }
    }

    /// A hub of its own (the global one is shared by every test), recording
    /// its events.
    fn test_hub(attached: bool) -> (&'static PermissionHub, Arc<Mutex<Vec<PermissionEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let rec = Arc::clone(&events);
        let hub: &'static PermissionHub = Box::leak(Box::new(PermissionHub::new(move |e| {
            rec.lock().unwrap().push(e)
        })));
        if attached {
            hub.attach();
        }
        (hub, events)
    }

    fn wait_until(what: &str, cond: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !cond() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Chunks until one contains `needle` (included).
    fn lines_until(rx: &mpsc::Receiver<TerminalEvent>, needle: &str) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(TerminalEvent::Chunk { data }) | Ok(TerminalEvent::Replay { data }) => {
                    let hit = data.contains(needle);
                    out.push(data);
                    if hit {
                        return out;
                    }
                }
                Ok(TerminalEvent::Exit { code, .. }) => {
                    panic!("exit {code:?} before {needle:?}: {out:?}")
                }
                Err(_) => panic!("no {needle:?} in {out:?}"),
            }
        }
    }

    /// Every chunk until the exit, and the exit count after a short grace.
    fn rest_until_exit(rx: &mpsc::Receiver<TerminalEvent>) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut out = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left).expect("no exit") {
                TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => out.push(data),
                TerminalEvent::Exit { .. } => return out,
            }
        }
    }

    fn stop(id: u64) {
        tauri::async_runtime::block_on(run_stop(id)).unwrap();
    }

    fn kind_of(line: &str) -> String {
        serde_json::from_str::<Value>(line.trim_end())
            .ok()
            .and_then(|v| v.get("type").and_then(Value::as_str).map(String::from))
            .unwrap_or_default()
    }

    fn prompt_count(server: &FakeServer) -> usize {
        server
            .requests()
            .iter()
            .filter(|r| r.path.ends_with("/prompt"))
            .count()
    }

    /// A server whose prompts answer with `events`.
    fn server_with(r: &Repo, events: Vec<Value>) -> FakeServer {
        FakeServer::start(files(r).pw, move |req, _| {
            req.path
                .ends_with("/prompt")
                .then(|| (200, json!({"data":{}}).to_string(), events.clone()))
        })
    }

    fn turn_end() -> Vec<Value> {
        vec![
            mine("session.text.ended", json!({"text":"hello there"})),
            mine("session.execution.succeeded", json!({})),
        ]
    }

    #[test]
    fn opencode_run_cannot_push() {
        let r = repo("oc-nopush");
        let p = PushProbe::new(&r);
        let server = server_with(&r, turn_end());
        let bin = fake_opencode_with(&r, server.port, true, &p.prefix());
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "session.execution.succeeded");
        p.assert_blocked(1);
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_start_creates_a_session_with_the_level_rules_and_sends_the_prompt() {
        let r = repo("oc-start");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let prompt = "Add a line to README\nand more";
        let id = start_run_opts(oc_spec(&bin, &r.task, prompt, 5), &ok, sink, opts(None)).unwrap();
        let lines = lines_until(&rx, "session.execution.succeeded");
        let kinds: Vec<String> = lines.iter().map(|l| kind_of(l)).collect();
        assert_eq!(
            kinds,
            [
                "gitwand/agent",
                "gitwand/session",
                "gitwand/user",
                "session.text.ended",
                "session.execution.succeeded"
            ],
            "{lines:?}"
        );
        let agent: Value = serde_json::from_str(lines[0].trim_end()).unwrap();
        assert_eq!(agent["login"], "unknown");
        assert_eq!(lines[1], session_line(SID));
        let user: Value = serde_json::from_str(lines[2].trim_end()).unwrap();
        assert_eq!(user["text"], prompt);
        assert!(lines.iter().all(|l| !l.contains("location")), "{lines:?}");
        let create = server.wait_req("the session", |q| {
            q.method == "POST" && q.path == "/api/session"
        });
        let body: Value = serde_json::from_str(&create.body).unwrap();
        assert_eq!(
            body["location"]["directory"],
            r.task.to_string_lossy().as_ref()
        );
        assert_eq!(body["permissions"], opencode_rules(RunLevel::Write));
        assert_eq!(body["title"], "GitWand: Add a line to README");
        let sent = server.wait_req("the prompt", |q| {
            q.path == format!("/api/session/{SID}/prompt")
        });
        assert_eq!(
            serde_json::from_str::<Value>(&sent.body).unwrap(),
            json!({"text": prompt})
        );
        // the stream was subscribed before the session was made
        let reqs = server.requests();
        let at = |p: &str| reqs.iter().position(|q| q.path == p).unwrap();
        assert!(at("/api/event") < at("/api/session"));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_password_stays_out_of_argv_and_lines() {
        let r = repo("oc-password");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        let mut lines = lines_until(&rx, "session.execution.succeeded");
        stop(id);
        lines.extend(rest_until_exit(&rx));
        let f = files(&r);
        let pw = std::fs::read_to_string(&f.pw).unwrap();
        assert_eq!(pw.len(), 64, "the fake got the password");
        let argv = std::fs::read_to_string(&f.argv).unwrap();
        assert_eq!(argv, "serve\n--hostname\n127.0.0.1\n--port\n0\n");
        assert!(!argv.contains(&pw));
        for l in &lines {
            assert!(!l.contains(&pw), "{l}");
        }
        let reqs = server.requests();
        assert!(reqs.len() >= 3, "{reqs:?}");
        for q in reqs {
            assert_eq!(
                q.auth.as_deref(),
                Some(basic_auth(&pw).as_str()),
                "{}",
                q.path
            );
            assert!(!q.body.contains(&pw));
        }
    }

    #[test]
    fn opencode_run_disables_project_config() {
        let r = repo("oc-project-config");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "gitwand/session");
        assert_eq!(std::fs::read_to_string(files(&r).env).unwrap(), "1");
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_other_sessions_are_dropped() {
        let r = repo("oc-other");
        let other = json!({"sessionID":"ses_OtherSession01","text":"not mine"});
        let server = server_with(
            &r,
            vec![
                event("session.text.ended", other),
                event("session.text.ended", json!({"text":"no session"})),
                mine("session.text.ended", json!({"text":"mine"})),
                mine("session.execution.succeeded", json!({})),
            ],
        );
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        let lines = lines_until(&rx, "session.execution.succeeded");
        assert!(lines.iter().any(|l| l.contains("\"mine\"")), "{lines:?}");
        assert!(!lines
            .iter()
            .any(|l| l.contains("not mine") || l.contains("no session")));
        stop(id);
        rest_until_exit(&rx);
    }

    fn asked(per: &str) -> Value {
        mine(
            "permission.asked",
            json!({"id":per,"action":"shell","resources":["ls"],"metadata":{"command":"ls -la"},
                   "source":{"type":"tool","messageID":"msg_1","id":"call_1"}}),
        )
    }

    fn reply_of(server: &FakeServer, per: &str) -> Value {
        let path = format!("/api/session/{SID}/permission/{per}/reply");
        let q = server.wait_req("the reply", |q| q.path == path);
        assert_eq!(q.method, "POST");
        serde_json::from_str(&q.body).unwrap()
    }

    #[test]
    fn opencode_permission_allow_replies_once() {
        let r = repo("oc-allow");
        let (hub, _) = test_hub(true);
        let server = server_with(&r, vec![asked("per_Allow0001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        wait_until("a card", || hub.has_pending(id));
        let card = hub.pending().remove(0);
        assert_eq!(card.session_id, id);
        assert_eq!(card.tool_name, "shell");
        assert_eq!(card.summary.text, "ls -la");
        assert!(hub.answer(&card.request_id, Decision::Allow));
        assert_eq!(
            reply_of(&server, "per_Allow0001"),
            json!({"decision":"once"})
        );
        // OpenCode then reports the reply GitWand sent: nothing more happens.
        server.push(mine(
            "permission.replied",
            json!({"requestID":"per_Allow0001","reply":"once"}),
        ));
        server.push(mine("session.execution.succeeded", json!({})));
        let lines = lines_until(&rx, "session.execution.succeeded");
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/denied")),
            "{lines:?}"
        );
        assert!(!server.requests().iter().any(|q| q.body.contains("always")));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_deny_replies_reject_and_draws_a_denial() {
        let r = repo("oc-deny");
        let (hub, _) = test_hub(true);
        let server = server_with(&r, vec![asked("per_Deny0001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        wait_until("a card", || hub.has_pending(id));
        let card = hub.pending().remove(0);
        assert!(hub.answer(&card.request_id, Decision::Deny("not now".into())));
        assert_eq!(
            reply_of(&server, "per_Deny0001"),
            json!({"decision":"reject","message":"not now"})
        );
        let lines = lines_until(&rx, "gitwand/denied");
        let denied: Value = serde_json::from_str(lines.last().unwrap().trim_end()).unwrap();
        assert_eq!(
            denied,
            json!({"type":"gitwand/denied","toolId":"msg_1:call_1","tool":"shell","reason":"not now"})
        );
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_of_another_session_is_rejected_at_once() {
        let r = repo("oc-foreign");
        let (hub, events) = test_hub(true);
        let child = "ses_ChildSession01";
        let foreign = event(
            "permission.asked",
            json!({"sessionID":child,"id":"per_Child0001","action":"edit","resources":["/x/a"],
                   "source":{"type":"tool","messageID":"msg_c","id":"call_c"}}),
        );
        let server = server_with(&r, vec![foreign]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        let path = format!("/api/session/{child}/permission/per_Child0001/reply");
        let q = server.wait_req("the reply", |q| q.path == path);
        assert_eq!(
            serde_json::from_str::<Value>(&q.body).unwrap(),
            json!({"decision":"reject","message":FOREIGN_SESSION})
        );
        let lines = lines_until(&rx, "gitwand/denied");
        let denied: Value = serde_json::from_str(lines.last().unwrap().trim_end()).unwrap();
        assert_eq!(
            denied,
            json!({"type":"gitwand/denied","toolId":"msg_c:call_c","tool":"edit","reason":FOREIGN_SESSION})
        );
        std::thread::sleep(Duration::from_millis(200));
        assert!(events.lock().unwrap().is_empty()); // no card
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_unanswerable_foreign_ask_ends_the_run() {
        // No reply can be sent (no path is built from an odd id): the child would wait,
        // and its parent turn with it, so the run ends, visibly.
        let r = repo("oc-foreign-odd");
        let (hub, events) = test_hub(true);
        let bad = event(
            "permission.asked",
            json!({"sessionID":"ses_../x","id":"per_Child0002","action":"edit"}),
        );
        let server = server_with(&r, vec![bad]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        let lines = rest_until_exit(&rx);
        let parsed: Vec<Value> = lines
            .iter()
            .filter_map(|l| serde_json::from_str(l.trim_end()).ok())
            .collect();
        assert!(parsed.contains(&json!({"type":"gitwand/denied","toolId":null,"tool":"edit","reason":BAD_REQUEST_ID})), "{lines:?}");
        assert!(
            parsed.contains(
                &json!({"type":"gitwand/error","code":"permission","text":FOREIGN_UNANSWERED})
            ),
            "{lines:?}"
        );
        assert!(events.lock().unwrap().is_empty());
        assert!(!server.requests().iter().any(|q| q.path.contains("ses_..")));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_permission_without_a_front_is_rejected() {
        let r = repo("oc-nofront");
        let (hub, events) = test_hub(false);
        let server = server_with(&r, vec![asked("per_NoFront01")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        assert_eq!(
            reply_of(&server, "per_NoFront01"),
            json!({"decision":"reject","message":"Nobody answered in GitWand."})
        );
        let lines = lines_until(&rx, "gitwand/denied");
        assert!(lines
            .last()
            .unwrap()
            .contains("Nobody answered in GitWand."));
        assert!(events.lock().unwrap().is_empty(), "no card without a front");
        stop(id);
        rest_until_exit(&rx);
        // No hub at all: the same.
        let r = repo("oc-nohub");
        let server = server_with(&r, vec![asked("per_NoHub0001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        assert_eq!(reply_of(&server, "per_NoHub0001")["decision"], "reject");
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_with_a_bad_request_id_gets_no_call() {
        let r = repo("oc-badper");
        let (hub, _) = test_hub(true);
        let server = server_with(
            &r,
            vec![
                asked("per_../../x"),
                asked("nope_1"),
                mine("session.execution.succeeded", json!({})),
            ],
        );
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        // The run says why it stalls; no call carries the odd id.
        for _ in 0..2 {
            let lines = lines_until(&rx, "gitwand/denied");
            let v: Value = serde_json::from_str(lines.last().unwrap().trim_end()).unwrap();
            assert_eq!(v["reason"], BAD_REQUEST_ID);
            assert_eq!(v["tool"], "shell");
        }
        std::thread::sleep(Duration::from_millis(200));
        assert!(!hub.has_pending(id));
        assert!(!server
            .requests()
            .iter()
            .any(|q| q.path.contains("/permission/")));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_replied_elsewhere_releases_the_card() {
        let r = repo("oc-elsewhere");
        let (hub, events) = test_hub(true);
        let server = server_with(&r, vec![asked("per_Else00001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        wait_until("a card", || hub.has_pending(id));
        let card = hub.pending().remove(0);
        server.push(mine(
            "permission.replied",
            json!({"requestID":"per_Else00001","reply":"once"}),
        ));
        wait_until("the release", || !hub.has_pending(id));
        assert!(events.lock().unwrap().contains(&PermissionEvent::Resolved {
            request_id: card.request_id,
            by: ResolvedBy::Terminal
        }));
        std::thread::sleep(Duration::from_millis(200));
        assert!(!server.requests().iter().any(|q| q.path.ends_with("/reply")));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_released_when_the_run_stops() {
        let r = repo("oc-release");
        let (hub, _) = test_hub(true);
        let server = server_with(&r, vec![asked("per_Held00001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        wait_until("a card", || hub.has_pending(id));
        stop(id);
        rest_until_exit(&rx);
        wait_until("the release", || !hub.has_pending(id));
        assert!(hub.pending().is_empty());
        for q in server.requests() {
            if q.path.ends_with("/reply") {
                assert_eq!(
                    serde_json::from_str::<Value>(&q.body).unwrap()["decision"],
                    "reject"
                );
            }
        }
    }

    #[test]
    fn opencode_step_limit_interrupts_and_drops_the_rest() {
        let r = repo("oc-limit");
        let n = Arc::new(Mutex::new(0usize));
        let server = FakeServer::start(files(&r).pw, move |req, _| {
            if !req.path.ends_with("/prompt") {
                return None;
            }
            let mut n = n.lock().unwrap();
            *n += 1;
            let events = if *n == 1 {
                vec![
                    mine("session.step.started", json!({})),
                    mine("session.text.ended", json!({"text":"first step"})),
                    mine("session.step.started", json!({})),
                    mine("session.text.ended", json!({"text":"after the limit"})),
                    mine(
                        "session.usage.updated",
                        json!({"cost":0.5,"tokens":{"input":7}}),
                    ),
                    mine("session.execution.interrupted", json!({})),
                ]
            } else {
                vec![
                    mine("session.text.ended", json!({"text":"second turn"})),
                    mine("session.execution.succeeded", json!({})),
                ]
            };
            Some((200, json!({"data":{}}).to_string(), events))
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 1), &ok, sink, opts(None)).unwrap();
        let lines = lines_until(&rx, "gitwand/limit");
        assert!(lines.iter().any(|l| l.contains("first step")));
        assert_eq!(
            lines.last().unwrap(),
            "{\"type\":\"gitwand/limit\",\"limit\":\"turns\",\"max\":1}\n"
        );
        server.wait_req("the interrupt", |q| {
            q.method == "POST" && q.path == format!("/api/session/{SID}/interrupt")
        });
        // The interrupted end clears the turn: a follow-up goes at once.
        wait_until("the follow-up", || send_follow_up(id, "again").is_ok());
        let lines = lines_until(&rx, "second turn");
        assert!(
            !lines.iter().any(|l| l.contains("after the limit")),
            "{lines:?}"
        );
        // the turn's cost still reaches the end block
        assert!(
            lines.iter().any(|l| l.contains("session.usage.updated")),
            "{lines:?}"
        );
        assert!(
            !lines.iter().any(|l| l.contains("execution.interrupted")),
            "{lines:?}"
        );
        stop(id);
        rest_until_exit(&rx);
    }

    /// A turn past its limit whose interrupt is answered `status` and never
    /// ends: the run ends on its own, with one error line and one exit.
    fn limit_ignored(status: u16) {
        let r = repo(&format!("oc-limit-ignored-{status}"));
        let server = FakeServer::start(files(&r).pw, move |req, _| {
            if req.path.ends_with("/interrupt") {
                return Some((status, json!({"data":{}}).to_string(), vec![]));
            }
            req.path.ends_with("/prompt").then(|| {
                (
                    200,
                    json!({"data":{}}).to_string(),
                    vec![
                        mine("session.step.started", json!({})),
                        mine("session.step.started", json!({})),
                    ],
                )
            })
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut o = opts(None);
        o.limit_end_wait = Duration::from_millis(600);
        let started = Instant::now();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 1), &ok, sink, o).unwrap();
        let lines = rest_until_exit(&rx);
        assert!(started.elapsed() < Duration::from_secs(8));
        server.wait_req("the interrupt", |q| q.path.ends_with("/interrupt"));
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["code"], "limit");
        assert_eq!(v["text"], LIMIT_NOT_STOPPED);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
        assert!(send_follow_up(id, "more").is_err());
    }

    #[test]
    fn opencode_limit_ends_the_run_when_the_interrupt_is_ignored() {
        limit_ignored(200);
    }

    #[test]
    fn opencode_limit_ends_the_run_when_the_interrupt_is_refused() {
        limit_ignored(500);
    }

    #[test]
    fn opencode_reconnect_reads_the_session_status() {
        // idle: the turn's end was lost with the stream, the run takes a follow-up
        let r = repo("oc-resync-idle");
        let server = server_with(&r, vec![]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "gitwand/user");
        wait_until("the prompt", || prompt_count(&server) == 1);
        server.close_streams();
        server.wait_req("the status", |q| {
            q.method == "GET" && q.path == "/api/session/active"
        });
        // the view learns the turn is over: one idle line, read as the turn's end
        let lines = lines_until(&rx, "gitwand/idle");
        assert_eq!(lines.last().unwrap(), "{\"type\":\"gitwand/idle\"}\n");
        let t = Instant::now();
        wait_until("the follow-up", || send_follow_up(id, "next").is_ok());
        assert!(t.elapsed() < Duration::from_secs(2));
        stop(id);
        rest_until_exit(&rx);

        // busy: still working, a follow-up waits
        let r = repo("oc-resync-busy");
        let server = FakeServer::start(files(&r).pw, |req, _| {
            (req.path == "/api/session/active")
                .then(|| (200, json!({"data":{SID:{}}}).to_string(), vec![]))
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut o = opts(None);
        o.follow_up_wait = Duration::from_millis(300);
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, o).unwrap();
        lines_until(&rx, "gitwand/user");
        wait_until("the prompt", || prompt_count(&server) == 1);
        server.close_streams();
        server.wait_req("the status", |q| q.path == "/api/session/active");
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            send_follow_up(id, "next").unwrap_err(),
            "The run is still working on its turn."
        );
        stop(id);
        rest_until_exit(&rx);

        // unknown: the run ends rather than stay stuck
        let r = repo("oc-resync-fail");
        let server = FakeServer::start(files(&r).pw, |req, _| {
            (req.path == "/api/session/active").then(|| (500, String::new(), vec![]))
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "gitwand/user");
        wait_until("the prompt", || prompt_count(&server) == 1);
        server.close_streams();
        let lines = rest_until_exit(&rx);
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["text"], STATUS_LOST);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_reconnect_status_leaves_a_turn_started_meanwhile() {
        // The status request goes out while no turn runs; a follow-up starts one before
        // the (now stale) "idle" answer comes back: that turn stays busy, no idle line.
        let r = repo("oc-resync-race");
        let prompts = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&prompts);
        let server = FakeServer::start(files(&r).pw, move |req, _| {
            if req.path.ends_with("/prompt") {
                let n = seen.fetch_add(1, Ordering::SeqCst);
                let events = if n == 0 { turn_end() } else { vec![] };
                return Some((200, json!({"data":{}}).to_string(), events));
            }
            if req.path == "/api/session/active" {
                let deadline = Instant::now() + Duration::from_secs(5);
                while seen.load(Ordering::SeqCst) < 2 && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                return Some((200, json!({"data":{}}).to_string(), vec![]));
            }
            None
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut o = opts(None);
        o.follow_up_wait = Duration::from_millis(300);
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, o).unwrap();
        lines_until(&rx, "session.execution.succeeded");
        server.close_streams();
        server.wait_req("the status", |q| q.path == "/api/session/active");
        send_follow_up(id, "next").unwrap();
        wait_until("the second prompt", || prompt_count(&server) == 2);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            send_follow_up(id, "third").unwrap_err(),
            "The run is still working on its turn."
        );
        stop(id);
        let lines = rest_until_exit(&rx);
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/idle")),
            "{lines:?}"
        );
    }

    #[test]
    fn opencode_reconnect_status_leaves_a_prompt_in_flight() {
        // The follow-up's prompt is out but not answered yet; the status request goes out
        // after it and OpenCode answers "idle" before it registers the prompt: that turn
        // stays busy, no idle line.
        let r = repo("oc-resync-inflight");
        let prompts = Arc::new(AtomicUsize::new(0));
        let answered = Arc::new(AtomicBool::new(false));
        let (seen, done) = (Arc::clone(&prompts), Arc::clone(&answered));
        let server = FakeServer::start(files(&r).pw, move |req, _| {
            if req.path.ends_with("/prompt") {
                let n = seen.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    return Some((200, json!({"data":{}}).to_string(), turn_end()));
                }
                // held until the status was answered, and the run had time to act on it
                let deadline = Instant::now() + Duration::from_secs(5);
                while !done.load(Ordering::SeqCst) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(300));
                return Some((200, json!({"data":{}}).to_string(), vec![]));
            }
            if req.path == "/api/session/active" {
                done.store(true, Ordering::SeqCst);
                return Some((200, json!({"data":{}}).to_string(), vec![]));
            }
            None
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut o = opts(None);
        o.follow_up_wait = Duration::from_millis(300);
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, o).unwrap();
        lines_until(&rx, "session.execution.succeeded");
        let follow = std::thread::spawn(move || send_follow_up(id, "next"));
        wait_until("the second prompt", || prompt_count(&server) == 2);
        server.close_streams();
        server.wait_req("the status", |q| q.path == "/api/session/active");
        follow.join().unwrap().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(
            send_follow_up(id, "third").unwrap_err(),
            "The run is still working on its turn."
        );
        stop(id);
        let lines = rest_until_exit(&rx);
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/idle")),
            "{lines:?}"
        );
    }

    #[test]
    fn opencode_stop_while_the_prompt_is_sent_writes_no_error() {
        let r = repo("oc-stop-prompt");
        let interrupted = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&interrupted);
        let server = FakeServer::start(files(&r).pw, move |req, _| {
            if req.path.ends_with("/interrupt") {
                seen.store(true, Ordering::SeqCst);
                // Stop waits for this answer: the prompt's answer comes first
                std::thread::sleep(Duration::from_millis(600));
                return Some((200, json!({"data":{}}).to_string(), vec![]));
            }
            if req.path.ends_with("/prompt") {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !seen.load(Ordering::SeqCst) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                return Some((500, json!({"message":"late"}).to_string(), vec![]));
            }
            None
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        server.wait_req("the prompt", |q| q.path.ends_with("/prompt"));
        stop(id);
        let lines = rest_until_exit(&rx);
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/error")),
            "{lines:?}"
        );
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_follow_up_waits_for_the_turn() {
        let r = repo("oc-follow");
        let server = server_with(&r, vec![]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "first", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "gitwand/user");
        wait_until("the first prompt", || prompt_count(&server) == 1);
        let t = Instant::now();
        let err = send_follow_up(id, "next").unwrap_err();
        assert_eq!(err, "The run is still working on its turn.");
        assert!(t.elapsed() >= Duration::from_millis(2500));
        assert_eq!(prompt_count(&server), 1);
        server.push(mine("session.execution.succeeded", json!({})));
        lines_until(&rx, "session.execution.succeeded");
        send_follow_up(id, "next").unwrap();
        let lines = lines_until(&rx, "gitwand/user");
        let user: Value = serde_json::from_str(lines.last().unwrap().trim_end()).unwrap();
        assert_eq!(user["text"], "next");
        let second = server.wait_req("the second prompt", |q| {
            q.path.ends_with("/prompt") && q.body.contains("next")
        });
        assert_eq!(
            serde_json::from_str::<Value>(&second.body).unwrap(),
            json!({"text":"next"})
        );
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_follow_up_never_writes_serve_stdin() {
        let r = repo("oc-stdin");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        // At once, before the server is known: refused or posted, never on stdin.
        let _ = send_follow_up(id, "early");
        lines_until(&rx, "session.execution.succeeded");
        send_follow_up(id, "later").unwrap();
        server.wait_req("the later prompt", |q| q.body.contains("later"));
        stop(id);
        rest_until_exit(&rx);
        // An ended run is not written to either.
        assert!(send_follow_up(id, "after").is_err());
        assert_eq!(
            std::fs::read_to_string(files(&r).stdin).unwrap_or_default(),
            ""
        );
    }

    #[test]
    fn opencode_resume_checks_the_session() {
        let r = repo("oc-resume");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "go on", 5);
        spec.resume = Some(SID.to_string());
        let id = start_run_opts(spec, &ok, sink, opts(None)).unwrap();
        let lines = lines_until(&rx, "session.execution.succeeded");
        assert!(lines.contains(&session_line(SID)));
        server.wait_req("the check", |q| {
            q.method == "GET" && q.path == format!("/api/session/{SID}")
        });
        assert!(!server.requests().iter().any(|q| q.path == "/api/session"));
        stop(id);
        rest_until_exit(&rx);

        let (sink, rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "go on", 5);
        spec.resume = Some("ses_GoneSession01".to_string());
        let id = start_run_opts(spec, &ok, sink, opts(None)).unwrap();
        let lines = rest_until_exit(&rx);
        let gone = lines
            .iter()
            .find(|l| l.contains("gitwand/error"))
            .expect("an error line");
        let v: Value = serde_json::from_str(gone.trim_end()).unwrap();
        assert_eq!(v["code"], "sessionGone");
        assert_eq!(v["text"], "OpenCode no longer has this session.");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_resume_refuses_a_bad_session_id() {
        let r = repo("oc-resume-bad");
        let bin = fake(&r.root, "opencode", "exit 0");
        let (sink, _rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "x", 5);
        spec.resume = Some("0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d".to_string());
        let err = start_run(spec, &ok, sink).unwrap_err();
        assert!(err.contains("session id is not valid"), "{err}");
    }

    #[test]
    fn opencode_server_that_never_listens_ends_the_run() {
        let r = repo("oc-nolisten");
        let bin = fake_opencode(&r, 1, false);
        let (sink, rx) = collecting();
        let mut o = opts(None);
        o.listen_timeout = Duration::from_millis(500);
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, o).unwrap();
        let lines = rest_until_exit(&rx);
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["code"], "serverStart");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_stop_ends_once() {
        let r = repo("oc-stop-once");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let mut ids = Vec::new();
        for _ in 0..20 {
            let (sink, rx) = collecting();
            let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
            stop(id);
            rest_until_exit(&rx);
            ids.push(id);
        }
        std::thread::sleep(Duration::from_millis(500));
        for id in ids {
            assert_eq!(exit_deliveries::of(id), 1, "session {id}");
        }
    }

    #[test]
    fn opencode_stop_while_the_session_opens_sends_no_prompt() {
        let r = repo("oc-stop-opening");
        let server = FakeServer::start(files(&r).pw, |req, _| {
            if req.method == "POST" && req.path == "/api/session" {
                std::thread::sleep(Duration::from_millis(1200));
                return Some((200, json!({"data":{"id":SID}}).to_string(), vec![]));
            }
            req.path
                .ends_with("/prompt")
                .then(|| (200, json!({"data":{}}).to_string(), turn_end()))
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        server.wait_req("the create call", |q| {
            q.method == "POST" && q.path == "/api/session"
        });
        stop(id);
        let lines = rest_until_exit(&rx);
        // The create answers after the stop: the driver must not go on.
        std::thread::sleep(Duration::from_millis(1800));
        assert!(
            !server
                .requests()
                .iter()
                .any(|q| q.path.ends_with("/prompt")),
            "{:?}",
            server.requests()
        );
        assert!(!lines.iter().any(|l| l.contains("gitwand/session")));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_resume_sets_the_level_rules_before_the_prompt() {
        let r = repo("oc-resume-rules");
        let server = server_with(&r, turn_end());
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "go on", 5);
        spec.level = RunLevel::Read;
        spec.resume = Some(SID.to_string());
        let id = start_run_opts(spec, &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "session.execution.succeeded");
        let reqs = server.requests();
        let session = format!("/api/session/{SID}");
        let patch = reqs
            .iter()
            .position(|q| q.method == "PATCH" && q.path == session)
            .expect("a PATCH of the session");
        let prompt = reqs
            .iter()
            .position(|q| q.path.ends_with("/prompt"))
            .unwrap();
        let get = reqs
            .iter()
            .position(|q| q.method == "GET" && q.path == session)
            .unwrap();
        assert!(get < patch && patch < prompt, "{reqs:?}");
        assert_eq!(
            serde_json::from_str::<Value>(&reqs[patch].body).unwrap(),
            json!({"permissions": opencode_rules(RunLevel::Read)})
        );
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_resume_refused_when_the_rules_cannot_be_set() {
        let r = repo("oc-resume-norules");
        let server = FakeServer::start(files(&r).pw, |req, _| {
            (req.method == "PATCH")
                .then(|| (400, json!({"message":"bad body"}).to_string(), vec![]))
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "go on", 5);
        spec.resume = Some(SID.to_string());
        let id = start_run_opts(spec, &ok, sink, opts(None)).unwrap();
        let lines = rest_until_exit(&rx);
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["code"], "serverStart");
        assert_eq!(v["text"], RULES_NOT_SET);
        assert!(!lines.iter().any(|l| l.contains("gitwand/user")));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
        assert!(!server
            .requests()
            .iter()
            .any(|q| q.path.ends_with("/prompt")));
    }

    /// A pipe session that only sleeps, and a run on it (no server).
    fn bare_run(r: &Repo) -> (Arc<OcRun>, mpsc::Receiver<TerminalEvent>) {
        let id = terminal::next_session_id();
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "exec sleep 30"]);
        let (sink, rx) = collecting();
        terminal::spawn_pipe_session(
            PipeSpec {
                page: None,
                id,
                cwd: r.task.clone(),
                shown: None,
                identity: None,
                kind: RunAgent::Opencode.kind().to_string(),
                cmd,
                first_stdin: None,
                preamble: None,
                stdin_mode: terminal::StdinMode::KeepOpen,
                watch: None,
                turns: None,
                stdout_private: true,
            },
            sink,
        )
        .unwrap();
        (Arc::new(new_run(id, r.task.clone(), 5, &opts(None))), rx)
    }

    #[test]
    fn opencode_failure_after_stop_writes_nothing() {
        let r = repo("oc-fail-closed");
        let (run, rx) = bare_run(&r);
        run.stopped.store(true, Ordering::SeqCst);
        run.closed.store(true, Ordering::SeqCst);
        fail(
            &run,
            "serverStart",
            "OpenCode's server stopped before it was ready.",
        );
        let lines = rest_until_exit(&rx);
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/error")),
            "{lines:?}"
        );
    }

    #[test]
    fn opencode_stream_lost_while_opening_the_session_still_reports() {
        for status in [500u16, 200] {
            let r = repo(&format!("oc-lost-open-{status}"));
            let refuse: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));
            let refuse2 = Arc::clone(&refuse);
            let server = FakeServer::start(files(&r).pw, move |req, streams| {
                if req.method != "POST" || req.path != "/api/session" {
                    return None;
                }
                // The event stream goes for good, then the answer comes late.
                if let Some(flag) = refuse2.lock().unwrap().as_ref() {
                    flag.store(true, Ordering::SeqCst);
                }
                for s in streams.lock().unwrap().drain(..) {
                    let _ = s.shutdown(std::net::Shutdown::Both);
                }
                std::thread::sleep(Duration::from_millis(1500));
                Some(if status == 500 {
                    (500, json!({"message":"boom"}).to_string(), vec![])
                } else {
                    (200, json!({"data":{"id":SID}}).to_string(), vec![])
                })
            });
            *refuse.lock().unwrap() = Some(Arc::clone(&server.refuse_events));
            let bin = fake_opencode(&r, server.port, true);
            let (sink, rx) = collecting();
            let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
            let lines = rest_until_exit(&rx);
            let errors: Vec<&String> = lines
                .iter()
                .filter(|l| l.contains("gitwand/error"))
                .collect();
            assert_eq!(errors.len(), 1, "{status}: {lines:?}");
            let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
            assert_eq!(v["code"], "serverStart");
            if status == 500 {
                assert_eq!(v["text"], "boom");
            } else {
                assert_eq!(v["text"], EVENTS_LOST);
            }
            assert!(!server
                .requests()
                .iter()
                .any(|q| q.path.ends_with("/prompt")));
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(exit_deliveries::of(id), 1);
        }
    }

    #[test]
    fn opencode_driver_panic_ends_the_run_with_a_reason() {
        let r = repo("oc-panic");
        let (run, rx) = bare_run(&r);
        guarded(run, |_| panic!("injected"));
        let lines = rest_until_exit(&rx);
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["code"], "serverStart");
        assert_eq!(v["text"], DRIVER_FAILED);
        // A stopped run's panic stays quiet.
        let r = repo("oc-panic-stopped");
        let (run, rx) = bare_run(&r);
        run.stopped.store(true, Ordering::SeqCst);
        guarded(run, |_| panic!("injected"));
        let lines = rest_until_exit(&rx);
        assert!(
            !lines.iter().any(|l| l.contains("gitwand/error")),
            "{lines:?}"
        );
    }

    #[test]
    fn opencode_resume_patch_404_is_session_gone() {
        let r = repo("oc-resume-patch404");
        let server = FakeServer::start(files(&r).pw, |req, _| {
            (req.method == "PATCH").then(|| {
                (
                    404,
                    json!({"message":"Session not found"}).to_string(),
                    vec![],
                )
            })
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "go on", 5);
        spec.resume = Some(SID.to_string());
        let id = start_run_opts(spec, &ok, sink, opts(None)).unwrap();
        let lines = rest_until_exit(&rx);
        let errors: Vec<&String> = lines
            .iter()
            .filter(|l| l.contains("gitwand/error"))
            .collect();
        assert_eq!(errors.len(), 1, "{lines:?}");
        let v: Value = serde_json::from_str(errors[0].trim_end()).unwrap();
        assert_eq!(v["code"], "sessionGone");
        assert_eq!(v["text"], SESSION_GONE);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
        assert!(!server
            .requests()
            .iter()
            .any(|q| q.path.ends_with("/prompt")));
    }

    #[test]
    fn unmatched_replies_keep_valid_ids_only() {
        let r = repo("oc-unmatched");
        let (run, rx) = bare_run(&r);
        replied(&run, "per_../../x");
        replied(&run, "not-an-id");
        replied(&run, &format!("per_{}", "a".repeat(65)));
        assert!(lock(&run.perms).unmatched.is_empty());
        replied(&run, "per_Valid0001");
        assert!(lock(&run.perms).unmatched.contains("per_Valid0001"));
        tauri::async_runtime::block_on(terminal::stop_session(run.id)).unwrap();
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_permission_replied_before_the_card_still_releases_it() {
        let r = repo("oc-replied-early");
        let (hub, _) = test_hub(true);
        let server = server_with(
            &r,
            vec![
                asked("per_Early0001"),
                mine(
                    "permission.replied",
                    json!({"requestID":"per_Early0001","reply":"once"}),
                ),
            ],
        );
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        lines_until(&rx, "gitwand/user");
        std::thread::sleep(Duration::from_millis(500));
        wait_until("no card", || !hub.has_pending(id));
        assert!(!server.requests().iter().any(|q| q.path.ends_with("/reply")));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_event_stream_reconnects_once_then_ends() {
        let r = repo("oc-reconnect");
        let server = server_with(&r, vec![]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        lines_until(&rx, "gitwand/user");
        server.close_streams();
        wait_until("the reconnect", || server.event_subscriptions() == 2);
        wait_until("the new stream", || {
            !server.streams.lock().unwrap().is_empty()
        });
        server.push(mine("session.text.ended", json!({"text":"still here"})));
        lines_until(&rx, "still here");
        server.close_streams();
        rest_until_exit(&rx);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(server.event_subscriptions(), 2);
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_events_before_the_session_is_known_are_replayed() {
        let r = repo("oc-early");
        let server = FakeServer::start(files(&r).pw, |req, streams| {
            if req.method == "POST" && req.path == "/api/session" {
                // before the answer: the driver does not know the id yet
                push_to(
                    streams,
                    &mine("session.text.ended", json!({"text":"early bird"})),
                );
                std::thread::sleep(Duration::from_millis(100));
            }
            None
        });
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id = start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(None)).unwrap();
        let lines = lines_until(&rx, "gitwand/user");
        let kinds: Vec<String> = lines.iter().map(|l| kind_of(l)).collect();
        assert_eq!(
            kinds,
            [
                "gitwand/agent",
                "gitwand/session",
                "session.text.ended",
                "gitwand/user"
            ],
            "{lines:?}"
        );
        assert!(lines[2].contains("early bird"));
        stop(id);
        rest_until_exit(&rx);
    }

    #[test]
    fn opencode_server_gone_releases_a_held_card_and_ends_once() {
        let r = repo("oc-gone");
        let (hub, events) = test_hub(true);
        let server = server_with(&r, vec![asked("per_Gone00001")]);
        let bin = fake_opencode(&r, server.port, true);
        let (sink, rx) = collecting();
        let id =
            start_run_opts(oc_spec(&bin, &r.task, "x", 5), &ok, sink, opts(Some(hub))).unwrap();
        wait_until("a card", || hub.has_pending(id));
        server.refuse_events.store(true, Ordering::SeqCst);
        server.close_streams();
        rest_until_exit(&rx);
        wait_until("the release", || !hub.has_pending(id));
        assert!(events.lock().unwrap().iter().any(|e| matches!(
            e,
            PermissionEvent::Resolved {
                by: ResolvedBy::Exited,
                ..
            }
        )));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(exit_deliveries::of(id), 1);
    }

    #[test]
    fn opencode_start_refuses_a_budget() {
        let r = repo("oc-budget");
        let bin = fake(&r.root, "opencode", "exit 0");
        let (sink, _rx) = collecting();
        let mut spec = oc_spec(&bin, &r.task, "x", 5);
        spec.limits.max_budget_usd = Some(1.0);
        assert_eq!(
            start_run(spec, &ok, sink).unwrap_err(),
            "OpenCode takes no dollar limit."
        );
    }

    #[test]
    fn opencode_start_refuses_the_main_checkout() {
        let r = repo("oc-main");
        let bin = fake(&r.root, "opencode", "exit 0");
        let (sink, _rx) = collecting();
        let err = start_run(oc_spec(&bin, &r.main, "x", 5), &ok, sink).unwrap_err();
        assert!(err.contains("own worktree"), "{err}");
    }

    #[test]
    fn opencode_start_refuses_an_old_cli() {
        let r = repo("oc-old");
        let bin = fake(&r.root, "opencode", "exit 0");
        let (sink, _rx) = collecting();
        let err = start_run(oc_spec(&bin, &r.task, "x", 5), &|_| Some(false), sink).unwrap_err();
        assert_eq!(
            err,
            "Update OpenCode to run it in the background (`opencode upgrade`)."
        );
        let (sink, _rx) = collecting();
        let err = start_run(oc_spec(&bin, &r.task, "x", 5), &|_| None, sink).unwrap_err();
        assert_eq!(
            err,
            "GitWand could not check this OpenCode (`opencode --version` failed)."
        );
    }

    #[test]
    fn opencode_start_refuses_a_worktree_with_plugins() {
        for dir in ["plugin", "plugins", "tool", "tools"] {
            let r = repo(&format!("oc-plugins-{dir}"));
            std::fs::create_dir_all(r.task.join(".opencode").join(dir)).unwrap();
            let bin = fake(&r.root, "opencode", "exit 0");
            let (sink, _rx) = collecting();
            let err = start_run(oc_spec(&bin, &r.task, "x", 5), &ok, sink).unwrap_err();
            assert_eq!(err, OPENCODE_PLUGIN_REFUSAL);
        }
    }

    #[test]
    fn plugin_refusal_reads_the_worktree() {
        let r = repo("oc-plugin-fn");
        assert_eq!(opencode_plugin_refusal(&r.task), None);
        std::fs::create_dir_all(r.task.join(".opencode")).unwrap();
        std::fs::write(r.task.join(".opencode/opencode.json"), "{}").unwrap();
        assert_eq!(opencode_plugin_refusal(&r.task), None);
        std::fs::write(r.task.join(".opencode/plugins"), "").unwrap();
        assert_eq!(
            opencode_plugin_refusal(&r.task),
            Some(OPENCODE_PLUGIN_REFUSAL)
        );
        std::fs::remove_file(r.task.join(".opencode/plugins")).unwrap();
        std::os::unix::fs::symlink(&r.root, r.task.join(".opencode/plugin")).unwrap();
        assert_eq!(
            opencode_plugin_refusal(&r.task),
            Some(OPENCODE_PLUGIN_REFUSAL)
        );
        std::fs::remove_file(r.task.join(".opencode/plugin")).unwrap();
        assert_eq!(opencode_plugin_refusal(&r.task), None);
        // custom tools run the repository's code too
        std::fs::write(r.task.join(".opencode/tool"), "").unwrap();
        assert_eq!(
            opencode_plugin_refusal(&r.task),
            Some(OPENCODE_PLUGIN_REFUSAL)
        );
        std::fs::remove_file(r.task.join(".opencode/tool")).unwrap();
        std::fs::create_dir(r.task.join(".opencode/tools")).unwrap();
        assert_eq!(
            opencode_plugin_refusal(&r.task),
            Some(OPENCODE_PLUGIN_REFUSAL)
        );
        assert!(OPENCODE_PLUGIN_REFUSAL.contains(".opencode/tool"));
    }
}

#[cfg(test)]
mod run_parts_tests {
    use super::*;

    #[test]
    fn run_env_disables_project_config_and_hides_the_password() {
        let env = opencode_run_env();
        let find = |k: &str| env.iter().find(|(n, _)| *n == k).map(|(_, op)| op.clone());
        assert_eq!(
            find("OPENCODE_DISABLE_PROJECT_CONFIG"),
            Some(EnvOp::Set("1"))
        );
        assert_eq!(find("OPENCODE_PASSWORD"), Some(EnvOp::Password));
        assert_eq!(find("OPENCODE_SERVER_PASSWORD"), Some(EnvOp::Remove));
        // R-F1: for OpenCode an Anthropic key is an ordinary provider credential
        for k in crate::types::CLAUDE_AUTH_OVERRIDE_ENV {
            assert_eq!(find(k), None, "{k}");
        }
        // the user's own inline config is kept
        assert_eq!(find("OPENCODE_CONFIG_CONTENT"), None);
        let mut cmd = std::process::Command::new("true");
        apply_opencode_env(&mut cmd, "pw-123");
        let got: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(got.contains(&("OPENCODE_PASSWORD".into(), Some("pw-123".into()))));
        assert!(got.contains(&("OPENCODE_DISABLE_PROJECT_CONFIG".into(), Some("1".into()))));
        assert!(got.contains(&("OPENCODE_SERVER_PASSWORD".into(), None)));
        // The whole command of a run, as `start_opencode` builds it: the
        // Claude keys are inherited, not removed.
        let mut run = super::super::agent_runs::run_command(
            RunAgent::Opencode,
            "true",
            7,
            &opencode_serve_args(),
        );
        apply_opencode_env(&mut run, "pw-123");
        let names: Vec<String> = run
            .get_envs()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        for k in crate::types::CLAUDE_AUTH_OVERRIDE_ENV {
            assert!(!names.iter().any(|n| n == k), "{k} must be inherited");
        }
        let shown = env_parity();
        assert!(!shown.to_string().contains("pw-123"));
        assert!(shown.to_string().contains("<password>"));
    }

    #[test]
    fn title_is_the_first_line_capped() {
        assert_eq!(opencode_title("  \nFix it\nmore"), "GitWand: Fix it");
        let long = "x".repeat(100);
        let t = opencode_title(&long);
        assert_eq!(t.chars().count(), "GitWand: ".len() + 60 + 1);
        assert!(t.ends_with('…'));
        assert_eq!(opencode_title(""), "GitWand: ");
    }

    #[test]
    fn server_message_reads_opencode_errors() {
        assert_eq!(
            server_message(r#"{"message":"bad"}"#).as_deref(),
            Some("bad")
        );
        assert_eq!(
            server_message(r#"{"data":{"message":"inner"}}"#).as_deref(),
            Some("inner")
        );
        assert_eq!(
            server_message(r#"{"error":{"message":"err"}}"#).as_deref(),
            Some("err")
        );
        assert_eq!(server_message("not json"), None);
        assert_eq!(server_message(r#"{"message":"  "}"#), None);
        let long = format!(r#"{{"message":"{}"}}"#, "y".repeat(900));
        assert_eq!(server_message(&long).unwrap().chars().count(), 500);
    }

    #[test]
    fn permission_ids_are_checked() {
        assert!(is_permission_id("per_Abc123"));
        for bad in [
            "per_",
            "per_a/b",
            "per_../x",
            "ses_abc",
            "per_a b",
            &format!("per_{}", "a".repeat(65)),
        ] {
            assert!(!is_permission_id(bad), "{bad}");
        }
    }
}
