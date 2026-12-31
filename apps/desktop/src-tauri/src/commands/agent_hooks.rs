//! Loopback HTTP endpoint that Claude Code hooks `curl` agent status events to.
//!
//! Every PTY session gets `GITWAND_SESSION`, `GITWAND_HOOK_URL` and
//! `GITWAND_HOOK_NONCE` (see `hook_env`). The endpoint only accepts loopback
//! peers presenting the bearer token, and forwards a validated, trimmed
//! `AgentHookEvent` to its sink (the app emits `agent-hook` to the front).
//!
//! A `PermissionRequest` is not answered at once when a front answers
//! permissions (see `agent_permissions.rs`): the connection is held until the
//! user answers in the app (`200` + the decision JSON, which the hook prints
//! to Claude), or the terminal answers, the hook is killed, the PTY exits, the
//! hold expires (`204`, no decision; nothing at all when the hook is gone).

use super::agent_permissions::{
    has_foreign_permission_hook_cached, summarize, Outcome, PermissionHub, HUB,
};
use serde::Serialize;
use serde_json::{Map, Value};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

pub(crate) const MAX_BODY: usize = 64 * 1024;
/// Body limit for `PermissionRequest` (a `Write` carries the whole file), and
/// for `PostToolUse` / `PostToolUseFailure` while its session has a request
/// held (its input is compared with the held ones).
pub(crate) const PERMISSION_MAX_BODY: usize = 1024 * 1024;
const MAX_HEADERS: usize = 16 * 1024;
const MAX_MESSAGE_CHARS: usize = 500;
const MAX_FIELD_CHARS: usize = 200;
/// Overall budget for reading one request (not per read).
const READ_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CONNECTIONS: usize = 32;
/// How often a held connection looks for its answer and for its client being
/// gone (the hook killed by Esc in the terminal).
const HELD_POLL: Duration = Duration::from_millis(500);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) const HOOK_EVENTS: [&str; 9] = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    // A tool that ran and failed (an answer "Yes" in the terminal, then an
    // error) sends this instead of `PostToolUse`.
    "PostToolUseFailure",
    "Notification",
    "Stop",
    "SessionEnd",
];

/// Not a status: the question a guarded Claude asks before each call, answered
/// by `guardrails::decide`. Same body as `PreToolUse`.
pub(crate) const GUARD_EVENT: &str = "Guard";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHookEvent {
    pub session_id: u64,
    pub event: String,
    pub tool_name: Option<String>,
    pub notification_type: Option<String>,
    pub message: Option<String>,
    /// The model the agent says it uses, as it names it. Never a subagent's.
    pub model: Option<String>,
    /// The agent's own id of the conversation (the body's `session_id`), not
    /// the terminal's `session_id` above. Checked, since it is shown in a command.
    pub agent_session_id: Option<String>,
}

pub(crate) struct HookServer {
    pub port: u16,
    pub token: String,
    /// Connections counted against `MAX_CONNECTIONS` (tests wait on it).
    #[cfg(test)]
    active: Arc<AtomicUsize>,
}

static GLOBAL: OnceLock<HookServer> = OnceLock::new();

pub(crate) fn install_global(server: HookServer) {
    let _ = GLOBAL.set(server);
}

/// The variables `hook_env` sets on every PTY.
pub(crate) const HOOK_ENV_VARS: [&str; 3] =
    ["GITWAND_SESSION", "GITWAND_HOOK_URL", "GITWAND_HOOK_NONCE"];

/// The secret's name before it became `GITWAND_HOOK_NONCE`: a GitWand built
/// before that rename may be the parent process, so it is still dropped.
const LEGACY_HOOK_ENV_VARS: [&str; 1] = ["GITWAND_HOOK_TOKEN"];

/// Drops the hook variables this process inherited (a GitWand started from a
/// GitWand terminal), so nothing it spawns reports to the outer GitWand; each
/// PTY then gets this process's own values from `hook_env`. Call at startup,
/// before any thread or child process exists.
pub(crate) fn clear_inherited_hook_env() {
    for k in HOOK_ENV_VARS.iter().chain(LEGACY_HOOK_ENV_VARS.iter()) {
        std::env::remove_var(k);
    }
}

/// Environment for a new PTY session; empty when no endpoint is running.
pub(crate) fn hook_env(session_id: u64) -> Vec<(String, String)> {
    match GLOBAL.get() {
        Some(s) => vec![
            ("GITWAND_SESSION".into(), session_id.to_string()),
            (
                "GITWAND_HOOK_URL".into(),
                format!("http://127.0.0.1:{}/hook", s.port),
            ),
            ("GITWAND_HOOK_NONCE".into(), s.token.clone()),
        ],
        None => Vec::new(),
    }
}

/// Installs a process-wide endpoint for tests. Every session spawned by any
/// test in the process then also carries the GITWAND_SESSION / GITWAND_HOOK_*
/// variables; no other test inspects them, and callers may not set them (they
/// are outside the env allow-list), so test order does not matter.
#[cfg(test)]
pub(crate) fn ensure_global_for_tests() -> (u16, String) {
    let s = GLOBAL.get_or_init(|| bind(|_| {}).expect("bind loopback"));
    (s.port, s.token.clone())
}

pub(crate) fn peer_allowed(addr: &SocketAddr) -> bool {
    addr.ip().is_loopback()
}

fn random_token() -> std::io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn token_matches(given: &str, expected: &str) -> bool {
    let (a, b) = (given.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Which permission hub the endpoint feeds.
pub(crate) enum HubRef {
    /// The process-wide `HUB`; while none is installed nothing is held.
    Global,
    #[cfg(test)]
    Owned(Arc<PermissionHub>),
}

impl HubRef {
    fn get(&self) -> Option<&PermissionHub> {
        match self {
            HubRef::Global => HUB.get(),
            #[cfg(test)]
            HubRef::Owned(h) => Some(h),
        }
    }
}

/// The user's Claude config dir, read for a `PermissionRequest` hook GitWand
/// does not own. A function so tests point it at a temp dir.
pub(crate) type ConfigDirFn = Box<dyn Fn() -> Option<PathBuf> + Send + Sync>;

struct Ctx {
    token: String,
    sink: Box<dyn Fn(AgentHookEvent) + Send + Sync>,
    hub: HubRef,
    config_dir: ConfigDirFn,
}

pub(crate) fn bind(
    sink: impl Fn(AgentHookEvent) + Send + Sync + 'static,
) -> std::io::Result<HookServer> {
    bind_with(
        sink,
        HubRef::Global,
        Box::new(|| super::claude_hooks::real_config_dir().ok()),
    )
}

pub(crate) fn bind_with(
    sink: impl Fn(AgentHookEvent) + Send + Sync + 'static,
    hub: HubRef,
    config_dir: ConfigDirFn,
) -> std::io::Result<HookServer> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let token = random_token()?;
    let ctx = Arc::new(Ctx {
        token: token.clone(),
        sink: Box::new(sink),
        hub,
        config_dir,
    });
    let active = Arc::new(AtomicUsize::new(0));
    #[cfg(test)]
    let active_seen = Arc::clone(&active);
    std::thread::Builder::new()
        .name("agent-hook-accept".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else {
                    // Repeated accept errors (fd exhaustion…) must not spin.
                    std::thread::sleep(Duration::from_millis(50));
                    continue;
                };
                if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                    active.fetch_sub(1, Ordering::SeqCst);
                    continue; // dropped: closes the connection
                }
                let guard = ConnGuard(Arc::clone(&active));
                let ctx = Arc::clone(&ctx);
                let spawned = std::thread::Builder::new()
                    .name("agent-hook-conn".into())
                    .spawn(move || handle(stream, &ctx, guard));
                // On a failed spawn the closure (and its guard) is dropped.
                let _ = spawned;
            }
        })?;
    Ok(HookServer {
        port,
        token,
        #[cfg(test)]
        active: active_seen,
    })
}

/// Decrements the live-connection counter when the connection thread ends.
struct ConnGuard(Arc<AtomicUsize>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn respond(stream: &mut TcpStream, status: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.flush();
}

fn respond_json(stream: &mut TcpStream, body: &str) {
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

/// `guard` counts this connection against `MAX_CONNECTIONS`; a held
/// `PermissionRequest` drops it (the hub's `MAX_HELD` bounds those).
fn handle(mut stream: TcpStream, ctx: &Ctx, guard: ConnGuard) {
    if !peer_allowed_stream(&stream) {
        return;
    }
    let deadline = Instant::now() + READ_TIMEOUT;
    let hub = ctx.hub.get();
    let limit = |event: &str, session_id: u64| body_limit(event, session_id, hub);
    let req = match process(&mut stream, &ctx.token, deadline, &limit) {
        Ok(req) => req,
        Err(Rejected { status, event }) => {
            // No status means the peer is gone: just drop the connection.
            if let Some(status) = status {
                respond(&mut stream, status);
            }
            if let Some(ev) = event {
                deliver(ctx, *ev, None);
            }
            return;
        }
    };
    if req.event == GUARD_EVENT {
        match super::guardrails::decide(req.session_id, &req.body) {
            Some(refusal) => respond_json(&mut stream, &refusal),
            None => respond(&mut stream, "204 No Content"),
        }
        return;
    }
    if req.event == "PermissionRequest" {
        permission_request(stream, ctx, req, guard);
        return;
    }
    let call = if is_post_tool(&req.event) {
        tool_call(&req.body)
    } else {
        None
    };
    let ev = status_event(&req);
    // Answer first: the sink must not delay the hook's curl.
    respond(&mut stream, "204 No Content");
    deliver(ctx, ev, call);
}

/// The events that end a tool call, carrying its `tool_name` and `tool_input`:
/// `PostToolUse` when it succeeded, `PostToolUseFailure` when it failed (with
/// `error` / `is_interrupt`). Observed on claude 2.1.334: their `tool_input`
/// equals the `PermissionRequest`'s for Bash.
pub(crate) fn is_post_tool(event: &str) -> bool {
    matches!(event, "PostToolUse" | "PostToolUseFailure")
}

/// The status event to the sink, then to the hub: a later event of a session
/// can prove its terminal answered (`PostToolUse` / `PostToolUseFailure` of the
/// same call, `UserPromptSubmit`, `Stop`, `SessionEnd`).
fn deliver(ctx: &Ctx, ev: AgentHookEvent, call: Option<(String, Value)>) {
    let (session_id, event) = (ev.session_id, ev.event.clone());
    (ctx.sink)(ev);
    if let Some(hub) = ctx.hub.get() {
        let call = call.as_ref().map(|(name, input)| (name.as_str(), input));
        hub.on_event(session_id, &event, call);
    }
}

fn body_limit(event: &str, session_id: u64, hub: Option<&PermissionHub>) -> usize {
    let wide = matches!(event, "PermissionRequest" | GUARD_EVENT)
        || (is_post_tool(event) && hub.is_some_and(|h| h.has_pending(session_id)));
    if wide {
        PERMISSION_MAX_BODY
    } else {
        MAX_BODY
    }
}

/// `(tool_name, tool_input)` of a tool hook body, when both are there.
fn tool_call(body: &Map<String, Value>) -> Option<(String, Value)> {
    let name = body.get("tool_name")?.as_str()?.to_string();
    let input = body.get("tool_input")?.clone();
    Some((name, input))
}

fn status_event(req: &Request) -> AgentHookEvent {
    let text = |k: &str, max: usize| req.body.get(k).and_then(Value::as_str).map(|v| cut(v, max));
    // Inside a subagent these fields are the subagent's, not the tab's.
    let main_agent = req.body.get("agent_id").is_none_or(Value::is_null);
    AgentHookEvent {
        session_id: req.session_id,
        event: req.event.clone(),
        tool_name: text("tool_name", MAX_FIELD_CHARS),
        notification_type: text("notification_type", MAX_FIELD_CHARS),
        message: text("message", MAX_MESSAGE_CHARS),
        model: main_agent
            .then(|| text("model", MAX_FIELD_CHARS))
            .flatten()
            .filter(|m| !m.is_empty()),
        agent_session_id: req
            .body
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|id| main_agent && super::agent_runs::check_resume_id(id).is_ok())
            .map(str::to_string),
    }
}

/// Emits the status (blocked, with "<tool>: <summary>"), then holds the
/// request when a front answers permissions, else answers 204 at once.
///
/// With another `PermissionRequest` hook in the user's settings no status is
/// emitted either: that hook may answer at once (an auto-approver), and a
/// `blocked` for every call would notify "needs an answer" falsely. When it
/// does not answer, Claude shows its dialog and sends `Notification`
/// (`permission_prompt`), which sets `blocked` as without GitWand's hook.
fn permission_request(mut stream: TcpStream, ctx: &Ctx, req: Request, guard: ConnGuard) {
    let tool = req
        .body
        .get("tool_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let input = req.body.get("tool_input").cloned().unwrap_or(Value::Null);
    let cwd = req
        .body
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let summary = summarize(&tool, &input, cwd.as_deref());
    let message = if tool.is_empty() {
        summary.text.clone()
    } else {
        format!("{tool}: {}", summary.text)
    };
    let holding = holding(ctx, &tool, cwd.as_deref());
    if !matches!(holding, Holding::Foreign) {
        (ctx.sink)(AgentHookEvent {
            session_id: req.session_id,
            event: req.event.clone(),
            tool_name: (!tool.is_empty()).then(|| cut(&tool, MAX_FIELD_CHARS)),
            notification_type: None,
            message: Some(cut(&message, MAX_MESSAGE_CHARS)),
            model: None,
            agent_session_id: None,
        });
    }
    let held = match holding {
        Holding::Hold(hub) => hub
            .hold(req.session_id, &tool, input, summary, Instant::now())
            .map(|held| (hub, held)),
        Holding::Foreign | Holding::No => None,
    };
    let Some((hub, (request_id, rx))) = held else {
        respond(&mut stream, "204 No Content");
        return;
    };
    drop(guard);
    match wait_held(&stream, &rx) {
        HeldEnd::Answer(Outcome::Decision(json)) => respond_json(&mut stream, &json),
        // A hook request is held in the hook format: a verdict is not for it.
        HeldEnd::Answer(Outcome::NoDecision | Outcome::Verdict(_)) => {
            respond(&mut stream, "204 No Content")
        }
        HeldEnd::ClientGone => hub.client_gone(&request_id),
        // Closed by `client_gone`: nothing to write.
        HeldEnd::Released => {}
    }
}

/// Whether a `PermissionRequest` may be held.
enum Holding<'a> {
    /// A front answers permissions, the tool is one Allow / Deny fits, and no
    /// other `PermissionRequest` hook would wait behind ours.
    Hold(&'a PermissionHub),
    /// Holdable but for another `PermissionRequest` hook: not held, and no
    /// status emitted (see `permission_request`).
    Foreign,
    /// Not held for another reason: the status is emitted as always.
    No,
}

/// The checks in order; the foreign hook is looked for last, so only a
/// request that would otherwise be held reads as `Foreign`.
fn holding<'a>(ctx: &'a Ctx, tool: &str, cwd: Option<&Path>) -> Holding<'a> {
    let Some(hub) = ctx.hub.get() else {
        return Holding::No;
    };
    let fits = hub.is_attached()
        // Without a tool name there is nothing to show, nor to match a
        // `PostToolUse` against.
        && !tool.is_empty()
        && !matches!(tool, "AskUserQuestion" | "ExitPlanMode");
    if !fits {
        Holding::No
    } else if has_foreign_permission_hook_cached((ctx.config_dir)().as_deref(), cwd) {
        Holding::Foreign
    } else {
        Holding::Hold(hub)
    }
}

enum HeldEnd {
    Answer(Outcome),
    /// The hook's connection closed while held.
    ClientGone,
    /// The hub dropped the request without an outcome.
    Released,
}

fn wait_held(stream: &TcpStream, rx: &Receiver<Outcome>) -> HeldEnd {
    loop {
        match rx.recv_timeout(HELD_POLL) {
            Ok(outcome) => return HeldEnd::Answer(outcome),
            Err(RecvTimeoutError::Disconnected) => return HeldEnd::Released,
            Err(RecvTimeoutError::Timeout) => {
                if client_gone(stream) {
                    return HeldEnd::ClientGone;
                }
            }
        }
    }
}

/// EOF (or an error) on a connection whose request was read in full: the hook
/// process is gone. Never blocks: a non-blocking peek, then the socket is put
/// back in blocking mode before anything is written (a timed-out receive
/// would leave a Winsock socket in an indeterminate state).
///
/// Assumes a curl-like client: it never half-closes its sending side while
/// waiting for the answer, and sends nothing past Content-Length. A client
/// that half-closes would read as gone; one that sends extra bytes would
/// never read as gone (its hold then ends on the hub's timeout).
fn client_gone(stream: &TcpStream) -> bool {
    if stream.set_nonblocking(true).is_err() {
        return true;
    }
    let mut b = [0u8; 1];
    let gone = loop {
        break match stream.peek(&mut b) {
            Ok(0) => true,
            Ok(_) => false,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => e.kind() != ErrorKind::WouldBlock,
        };
    };
    stream.set_nonblocking(false).is_err() || gone
}

/// A refused request. `event` is set when the headers were valid and
/// authenticated but the body was not usable (too large): the front still
/// learns the transition from the headers alone.
struct Rejected {
    status: Option<&'static str>,
    event: Option<Box<AgentHookEvent>>,
}

impl From<&'static str> for Rejected {
    fn from(status: &'static str) -> Self {
        Rejected {
            status: Some(status),
            event: None,
        }
    }
}

/// Why a bounded read produced no data.
enum ReadEnd {
    /// The overall deadline is spent (or the socket timed out).
    Timeout,
    /// The peer closed or the read failed: nothing to answer.
    Closed,
}

impl From<ReadEnd> for Rejected {
    fn from(end: ReadEnd) -> Self {
        match end {
            ReadEnd::Timeout => "408 Request Timeout".into(),
            ReadEnd::Closed => Rejected {
                status: None,
                event: None,
            },
        }
    }
}

/// One read bounded by the overall deadline.
fn read_before(
    stream: &mut TcpStream,
    buf: &mut [u8],
    deadline: Instant,
) -> Result<usize, ReadEnd> {
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or(ReadEnd::Timeout)?;
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|_| ReadEnd::Closed)?;
        return match stream.read(buf) {
            Ok(0) => Err(ReadEnd::Closed),
            Ok(n) => Ok(n),
            // A signal interrupted the read: try again, still within the deadline.
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                Err(ReadEnd::Timeout)
            }
            Err(_) => Err(ReadEnd::Closed),
        };
    }
}

fn cut(v: &str, max: usize) -> String {
    v.chars().take(max).collect()
}

fn peer_allowed_stream(stream: &TcpStream) -> bool {
    stream
        .peer_addr()
        .map(|a| peer_allowed(&a))
        .unwrap_or(false)
}

/// An authenticated request with a JSON object body.
struct Request {
    session_id: u64,
    event: String,
    body: Map<String, Value>,
}

/// Reads and validates one request. `Err` carries the HTTP status line.
/// `limit` gives the body limit of an event of a session.
fn process(
    stream: &mut TcpStream,
    token: &str,
    deadline: Instant,
    limit: &dyn Fn(&str, u64) -> usize,
) -> Result<Request, Rejected> {
    // Headers: read until the blank line; any surplus is the start of the body.
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEADERS {
            return Err("431 Request Header Fields Too Large".into());
        }
        let n = read_before(stream, &mut chunk, deadline)?;
        buf.extend_from_slice(&chunk[..n]);
    };
    let head =
        std::str::from_utf8(&buf[..head_end]).map_err(|_| Rejected::from("400 Bad Request"))?;
    let mut request_line = head.split("\r\n").next().unwrap_or("").split(' ');
    let (method, path) = (
        request_line.next().unwrap_or(""),
        request_line.next().unwrap_or(""),
    );
    if method != "POST" {
        return Err("405 Method Not Allowed".into());
    }
    if path != "/hook" {
        return Err("404 Not Found".into());
    }
    let header = |name: &str| -> Option<&str> {
        lines_iter(head).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim())
        })
    };
    let authorized = header("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| token_matches(t, token));
    if !authorized {
        return Err("401 Unauthorized".into());
    }
    let session_id: u64 = header("x-gitwand-session")
        .and_then(|v| v.parse().ok())
        .ok_or(Rejected::from("400 Bad Request"))?;
    let event = header("x-gitwand-event")
        .filter(|e| HOOK_EVENTS.contains(e) || *e == GUARD_EVENT)
        .ok_or(Rejected::from("400 Bad Request"))?
        .to_string();
    let len: usize = header("content-length")
        .ok_or(Rejected::from("411 Length Required"))?
        .parse()
        .map_err(|_| Rejected::from("400 Bad Request"))?;
    if len > limit(&event, session_id) {
        // The guard's hook refuses the call on any error.
        if event == GUARD_EVENT {
            return Err("413 Payload Too Large".into());
        }
        // Authenticated, so the transition is real; the body (a tool's input
        // or response) is never read. A `PermissionRequest` gets no decision
        // (204): the terminal answers it.
        let status = if event == "PermissionRequest" {
            "204 No Content"
        } else {
            "413 Payload Too Large"
        };
        return Err(Rejected {
            status: Some(status),
            event: Some(Box::new(AgentHookEvent {
                session_id,
                event,
                tool_name: None,
                notification_type: None,
                message: None,
                model: None,
                agent_session_id: None,
            })),
        });
    }
    let mut body = buf[head_end + 4..].to_vec();
    if body.len() > len {
        body.truncate(len);
    }
    while body.len() < len {
        let n = read_before(stream, &mut chunk, deadline)?;
        body.extend_from_slice(&chunk[..n.min(len - body.len())]);
    }
    let value: Value =
        serde_json::from_slice(&body).map_err(|_| Rejected::from("400 Bad Request"))?;
    let Value::Object(body) = value else {
        return Err("400 Bad Request".into());
    };
    Ok(Request {
        session_id,
        event,
        body,
    })
}

fn lines_iter(head: &str) -> impl Iterator<Item = &str> {
    head.split("\r\n").skip(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    const SECS_2: Duration = Duration::from_secs(2);

    #[test]
    fn the_cleared_variables_are_exactly_the_injected_ones() {
        ensure_global_for_tests();
        let mut injected: Vec<String> = hook_env(1).into_iter().map(|(k, _)| k).collect();
        injected.sort();
        let mut cleared: Vec<String> = HOOK_ENV_VARS.iter().map(|k| k.to_string()).collect();
        cleared.sort();
        assert_eq!(injected, cleared);
    }

    // Claude Code strips variables whose names contain these words from hook environments.
    const STRIPPED_WORDS: [&str; 6] = ["TOKEN", "KEY", "SECRET", "AUTH", "PASS", "CREDENTIAL"];

    #[test]
    fn no_injected_variable_name_is_one_claude_code_strips() {
        ensure_global_for_tests();
        assert!(!hook_env(1).is_empty());
        for (name, _) in hook_env(1) {
            let up = name.to_uppercase();
            for w in STRIPPED_WORDS {
                assert!(!up.contains(w), "{name} contains {w}");
            }
        }
    }

    /// A server with a hub of its own (never attached) and no Claude config
    /// dir: the global hub, which other tests hold requests on, never sees its
    /// events.
    fn server() -> (HookServer, mpsc::Receiver<AgentHookEvent>) {
        let (tx, rx) = mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        let s = bind_with(
            move |ev| {
                let _ = tx.lock().unwrap().send(ev);
            },
            HubRef::Owned(Arc::new(PermissionHub::new(|_| {}))),
            Box::new(|| None),
        )
        .unwrap();
        (s, rx)
    }

    fn send(port: u16, raw: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(SECS_2)).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    fn post(
        port: u16,
        path: &str,
        auth: Option<&str>,
        session: &str,
        event: &str,
        body: &str,
    ) -> String {
        let auth = auth
            .map(|t| format!("Authorization: Bearer {t}\r\n"))
            .unwrap_or_default();
        send(
            port,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: x\r\n{auth}X-GitWand-Session: {session}\r\n\
                 X-GitWand-Event: {event}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        )
    }

    #[test]
    fn accepts_a_good_event_and_answers_204() {
        let (s, rx) = server();
        let body = r#"{"session_id":"abc","transcript_path":"/x","notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}"#;
        let res = post(s.port, "/hook", Some(&s.token), "7", "Notification", body);
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert_eq!(
            rx.recv_timeout(SECS_2).unwrap(),
            AgentHookEvent {
                session_id: 7,
                event: "Notification".into(),
                tool_name: None,
                notification_type: Some("permission_prompt".into()),
                message: Some("Claude needs your permission to use Bash".into()),
                model: None,
                agent_session_id: None,
            }
        );
    }

    #[test]
    fn a_guard_question_is_answered_and_is_no_status() {
        let (s, rx) = server();
        // No session has this id: refused, with a body a status could not have.
        let body = format!(r#"{{"tool_name":"Bash","x":"{}"}}"#, "a".repeat(100_000));
        let res = post(s.port, "/hook", Some(&s.token), "987654321", "Guard", &body);
        assert!(res.starts_with("HTTP/1.1 200"), "{res}");
        assert!(res.contains(r#""permissionDecision":"deny""#), "{res}");
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 1\r\n\
             X-GitWand-Event: Guard\r\nContent-Length: {}\r\n\r\n",
            s.token,
            PERMISSION_MAX_BODY + 1
        );
        assert!(send(s.port, &raw).starts_with("HTTP/1.1 413"));
        assert!(
            post(s.port, "/hook", Some(&s.token), "1", "Guard", "x").starts_with("HTTP/1.1 400")
        );
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
    }

    #[test]
    fn message_is_cut_to_500_chars() {
        let (s, rx) = server();
        let body = format!(r#"{{"message":"{}"}}"#, "é".repeat(800));
        let res = post(s.port, "/hook", Some(&s.token), "1", "Notification", &body);
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        let ev = rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(ev.message.unwrap().chars().count(), 500);
    }

    #[test]
    fn model_and_conversation_id_are_the_main_agents_only() {
        let (s, rx) = server();
        let id = "0b1f2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
        let facts = |body: serde_json::Value| {
            post(
                s.port,
                "/hook",
                Some(&s.token),
                "7",
                "Stop",
                &body.to_string(),
            );
            let ev = rx.recv_timeout(SECS_2).unwrap();
            (ev.model, ev.agent_session_id)
        };
        assert_eq!(
            facts(serde_json::json!({"session_id": id, "model": "claude-opus-4-8[1m]"})),
            (Some("claude-opus-4-8[1m]".into()), Some(id.into()))
        );
        assert_eq!(
            facts(
                serde_json::json!({"session_id": id, "model": "claude-haiku-4-5", "agent_id": "a1"})
            ),
            (None, None)
        );
        // An id that could read as a flag, and fields of another type.
        assert_eq!(
            facts(serde_json::json!({"session_id": "--resume", "model": 3})),
            (None, None)
        );
        assert_eq!(
            facts(serde_json::json!({"model": "m".repeat(MAX_FIELD_CHARS + 50)}))
                .0
                .map(|m| m.chars().count()),
            Some(MAX_FIELD_CHARS)
        );
    }

    #[test]
    fn event_serializes_camel_case() {
        let ev = AgentHookEvent {
            session_id: 3,
            event: "Stop".into(),
            tool_name: None,
            notification_type: None,
            message: None,
            model: None,
            agent_session_id: None,
        };
        assert_eq!(
            serde_json::to_value(&ev).unwrap(),
            serde_json::json!({"sessionId":3,"event":"Stop","toolName":null,"notificationType":null,"message":null,"model":null,"agentSessionId":null})
        );
    }

    #[test]
    fn wrong_or_missing_token_is_401_and_emits_nothing() {
        let (s, rx) = server();
        let wrong = post(s.port, "/hook", Some("nope"), "7", "Stop", "{}");
        assert!(wrong.starts_with("HTTP/1.1 401"), "{wrong}");
        let missing = post(s.port, "/hook", None, "7", "Stop", "{}");
        assert!(missing.starts_with("HTTP/1.1 401"), "{missing}");
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn body_over_64_kib_is_413() {
        let (s, rx) = server();
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 1\r\n\
             X-GitWand-Event: Stop\r\nContent-Length: 65537\r\n\r\n",
            s.token
        );
        let res = send(s.port, &raw);
        assert!(res.starts_with("HTTP/1.1 413"), "{res}");
        // Authenticated: the transition still reaches the sink, headers only.
        assert_eq!(
            rx.recv_timeout(SECS_2).unwrap(),
            AgentHookEvent {
                session_id: 1,
                event: "Stop".into(),
                tool_name: None,
                notification_type: None,
                message: None,
                model: None,
                agent_session_id: None,
            }
        );

        let pad = "a".repeat(MAX_BODY - r#"{"message":""}"#.len());
        let body = format!(r#"{{"message":"{pad}"}}"#);
        assert_eq!(body.len(), MAX_BODY);
        let ok = post(s.port, "/hook", Some(&s.token), "1", "Stop", &body);
        assert!(
            ok.starts_with("HTTP/1.1 204"),
            "{}",
            &ok[..ok.len().min(40)]
        );
        assert!(rx.recv_timeout(SECS_2).is_ok());
    }

    #[test]
    fn oversized_unauthenticated_stays_401_without_event() {
        let (s, rx) = server();
        let raw = "POST /hook HTTP/1.1\r\nAuthorization: Bearer nope\r\nX-GitWand-Session: 1\r\n\
                   X-GitWand-Event: PreToolUse\r\nContent-Length: 70000\r\n\r\n";
        let res = send(s.port, raw);
        assert!(res.starts_with("HTTP/1.1 401"), "{res}");
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn oversized_pre_tool_use_reaches_the_sink_headers_only() {
        let (s, rx) = server();
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 4\r\n\
             X-GitWand-Event: PreToolUse\r\nContent-Length: 200000\r\n\r\n",
            s.token
        );
        let res = send(s.port, &raw);
        assert!(res.starts_with("HTTP/1.1 413"), "{res}");
        let ev = rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(ev.event, "PreToolUse");
        assert_eq!(ev.session_id, 4);
        assert_eq!(ev.tool_name, None);
    }

    #[test]
    fn tool_name_and_notification_type_are_cut_to_200_chars() {
        let (s, rx) = server();
        let long = "x".repeat(900);
        let body = format!(r#"{{"tool_name":"{long}","notification_type":"{long}"}}"#);
        let res = post(s.port, "/hook", Some(&s.token), "1", "PreToolUse", &body);
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        let ev = rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(ev.tool_name.unwrap().chars().count(), 200);
        assert_eq!(ev.notification_type.unwrap().chars().count(), 200);
    }

    #[test]
    fn a_slow_client_is_dropped_at_the_overall_deadline() {
        let (s, rx) = server();
        let mut c = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        // Set once, while the connection is open: macOS answers EINVAL on a socket
        // the server has already closed.
        c.set_read_timeout(Some(Duration::from_millis(10))).unwrap();
        c.write_all(b"POST /hook HTTP/1.1\r\n").unwrap();
        let start = Instant::now();
        // One byte every 1.5 s keeps every single read under the old per-read
        // timeout; the overall deadline must still close the connection.
        let mut closed = false;
        for _ in 0..4 {
            std::thread::sleep(Duration::from_millis(1500));
            if c.write_all(b"X").is_err() {
                closed = true;
                break;
            }
            let mut b = [0u8; 64];
            // A timeout means still open; an answer, EOF or a reset, closed.
            match c.read(&mut b) {
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                _ => {
                    closed = true;
                    break;
                }
            }
        }
        assert!(closed, "connection still open after {:?}", start.elapsed());
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
    }

    #[test]
    fn connections_above_the_cap_are_dropped() {
        let (s, _rx) = server();
        let held: Vec<TcpStream> = (0..MAX_CONNECTIONS)
            .map(|_| TcpStream::connect(("127.0.0.1", s.port)).unwrap())
            .collect();
        std::thread::sleep(Duration::from_millis(300));
        // The 33rd is accepted by the OS then closed by the server: EOF, no reply.
        let mut extra = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        extra
            .set_read_timeout(Some(Duration::from_millis(1000)))
            .unwrap();
        let mut b = [0u8; 16];
        // Closed by the server: EOF or a reset. A timeout means it was NOT dropped.
        match extra.read(&mut b) {
            Ok(0) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                ) => {}
            other => panic!("over-cap connection was not dropped: {other:?}"),
        }
        drop(held);
        // Slots free up again: a real request now works.
        std::thread::sleep(Duration::from_millis(300));
        let ok = post(s.port, "/hook", Some(&s.token), "1", "Stop", "{}");
        assert!(ok.starts_with("HTTP/1.1 204"), "{ok}");
    }

    #[test]
    fn bad_requests() {
        let (s, rx) = server();
        let t = s.token.clone();
        let get = send(
            s.port,
            &format!("GET /hook HTTP/1.1\r\nAuthorization: Bearer {t}\r\n\r\n"),
        );
        assert!(get.starts_with("HTTP/1.1 405"), "{get}");
        let other = post(s.port, "/other", Some(&t), "1", "Stop", "{}");
        assert!(other.starts_with("HTTP/1.1 404"), "{other}");
        let bad_session = post(s.port, "/hook", Some(&t), "x", "Stop", "{}");
        assert!(bad_session.starts_with("HTTP/1.1 400"), "{bad_session}");
        let bad_event = post(s.port, "/hook", Some(&t), "1", "Foo", "{}");
        assert!(bad_event.starts_with("HTTP/1.1 400"), "{bad_event}");
        let no_len = send(
            s.port,
            &format!(
                "POST /hook HTTP/1.1\r\nAuthorization: Bearer {t}\r\nX-GitWand-Session: 1\r\n\
                 X-GitWand-Event: Stop\r\n\r\n"
            ),
        );
        assert!(no_len.starts_with("HTTP/1.1 411"), "{no_len}");
        let not_object = post(s.port, "/hook", Some(&t), "1", "Stop", "[1]");
        assert!(not_object.starts_with("HTTP/1.1 400"), "{not_object}");
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    // ---- held PermissionRequest ----

    use super::super::agent_permissions::{
        decision_json, Decision, PermissionEvent, PermissionHub, ResolvedBy, MAX_HELD,
    };
    use std::path::PathBuf;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn temp_dir() -> TempDir {
        static N: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!(
            "gitwand-agent-hooks-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        TempDir(d)
    }

    struct PermServer {
        s: HookServer,
        rx: mpsc::Receiver<AgentHookEvent>,
        hub: Arc<PermissionHub>,
        perm: mpsc::Receiver<PermissionEvent>,
        cfg: TempDir,
    }

    /// A server with its own hub and an empty Claude config dir.
    fn perm_server() -> PermServer {
        let (tx, rx) = mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        let (ptx, perm) = mpsc::channel();
        let ptx = std::sync::Mutex::new(ptx);
        let hub = Arc::new(PermissionHub::new(move |e| {
            let _ = ptx.lock().unwrap().send(e);
        }));
        let cfg = temp_dir();
        let dir = cfg.0.clone();
        let s = bind_with(
            move |ev| {
                let _ = tx.lock().unwrap().send(ev);
            },
            HubRef::Owned(hub.clone()),
            Box::new(move || Some(dir.clone())),
        )
        .unwrap();
        PermServer {
            s,
            rx,
            hub,
            perm,
            cfg,
        }
    }

    fn perm_raw(token: &str, session: u64, body: &str) -> String {
        format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {token}\r\nX-GitWand-Session: {session}\r\n\
             X-GitWand-Event: PermissionRequest\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    /// Sends a request on a thread; the response arrives on the receiver.
    fn send_async(port: u16, raw: String) -> mpsc::Receiver<String> {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            s.write_all(raw.as_bytes()).unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out);
            let _ = tx.send(out);
        });
        rx
    }

    fn added_id(perm: &mpsc::Receiver<PermissionEvent>) -> String {
        match perm.recv_timeout(SECS_2).expect("no Added event") {
            PermissionEvent::Added { request } => request.request_id,
            other => panic!("expected Added, got {other:?}"),
        }
    }

    const BASH_NPM: &str = r#"{"tool_name":"Bash","tool_input":{"command":"npm i"}}"#;

    #[test]
    fn permission_request_without_front_is_204_at_once() {
        let p = perm_server();
        let t = Instant::now();
        let res = send(p.s.port, &perm_raw(&p.s.token, 2, BASH_NPM));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert!(t.elapsed() < Duration::from_secs(1));
        let ev = p.rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(ev.event, "PermissionRequest");
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn permission_request_is_held_and_answered_allow() {
        let p = perm_server();
        p.hub.attach();
        let res = send_async(p.s.port, perm_raw(&p.s.token, 5, BASH_NPM));
        let id = added_id(&p.perm);
        assert_eq!(
            p.rx.recv_timeout(SECS_2).unwrap(),
            AgentHookEvent {
                session_id: 5,
                event: "PermissionRequest".into(),
                tool_name: Some("Bash".into()),
                notification_type: None,
                message: Some("Bash: npm i".into()),
                model: None,
                agent_session_id: None,
            }
        );
        // Still held: no response yet.
        assert!(res.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(p.hub.answer(&id, Decision::Allow));
        let res = res.recv_timeout(SECS_2).unwrap();
        assert!(res.starts_with("HTTP/1.1 200"), "{res}");
        assert!(res.contains("Content-Type: application/json\r\n"), "{res}");
        let (_, body) = res.split_once("\r\n\r\n").unwrap();
        assert_eq!(body, decision_json(&Decision::Allow));
    }

    #[test]
    fn deny_reaches_the_client() {
        let p = perm_server();
        p.hub.attach();
        let res = send_async(p.s.port, perm_raw(&p.s.token, 5, BASH_NPM));
        let id = added_id(&p.perm);
        assert!(p.hub.answer(&id, Decision::Deny("not \"now\"".into())));
        let res = res.recv_timeout(SECS_2).unwrap();
        assert!(res.starts_with("HTTP/1.1 200"), "{res}");
        let (_, body) = res.split_once("\r\n\r\n").unwrap();
        assert_eq!(body, decision_json(&Decision::Deny("not \"now\"".into())));
    }

    #[test]
    fn client_gone_resolves_terminal() {
        let p = perm_server();
        p.hub.attach();
        let mut c = TcpStream::connect(("127.0.0.1", p.s.port)).unwrap();
        c.write_all(perm_raw(&p.s.token, 6, BASH_NPM).as_bytes())
            .unwrap();
        let id = added_id(&p.perm);
        let t = Instant::now();
        drop(c);
        match p.perm.recv_timeout(Duration::from_millis(1500)) {
            Ok(PermissionEvent::Resolved { request_id, by }) => {
                assert_eq!(request_id, id);
                assert_eq!(by, ResolvedBy::Terminal);
            }
            other => panic!("expected Resolved(terminal), got {other:?}"),
        }
        assert!(t.elapsed() < Duration::from_millis(1500));
        assert!(p.hub.pending().is_empty());
    }

    #[test]
    fn post_tool_use_releases_with_204() {
        let p = perm_server();
        p.hub.attach();
        let held = send_async(
            p.s.port,
            perm_raw(
                &p.s.token,
                8,
                r#"{"tool_name":"Bash","tool_input":{"command":"ls"}}"#,
            ),
        );
        let id = added_id(&p.perm);
        let big = "x".repeat(200 * 1024);
        let body = format!(
            r#"{{"tool_name":"Bash","tool_input":{{"command":"ls"}},"tool_response":"{big}"}}"#
        );
        let res = post(
            p.s.port,
            "/hook",
            Some(&p.s.token),
            "8",
            "PostToolUse",
            &body,
        );
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        let held = held.recv_timeout(SECS_2).unwrap();
        assert!(held.starts_with("HTTP/1.1 204"), "{held}");
        assert_eq!(
            p.perm.recv_timeout(SECS_2).unwrap(),
            PermissionEvent::Resolved {
                request_id: id,
                by: ResolvedBy::Terminal
            }
        );
    }

    #[test]
    fn stop_releases_the_sessions_requests() {
        let p = perm_server();
        p.hub.attach();
        let held = send_async(p.s.port, perm_raw(&p.s.token, 9, BASH_NPM));
        added_id(&p.perm);
        let res = post(p.s.port, "/hook", Some(&p.s.token), "9", "Stop", "{}");
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        let held = held.recv_timeout(SECS_2).unwrap();
        assert!(held.starts_with("HTTP/1.1 204"), "{held}");
    }

    #[test]
    fn ask_user_question_not_held() {
        let p = perm_server();
        p.hub.attach();
        for tool in ["AskUserQuestion", "ExitPlanMode"] {
            let body = format!(r#"{{"tool_name":"{tool}","tool_input":{{}}}}"#);
            let res = send(p.s.port, &perm_raw(&p.s.token, 1, &body));
            assert!(res.starts_with("HTTP/1.1 204"), "{res}");
            assert_eq!(
                p.rx.recv_timeout(SECS_2).unwrap().event,
                "PermissionRequest"
            );
        }
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn body_over_1_mib_not_held_but_status_emitted() {
        let p = perm_server();
        p.hub.attach();
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 3\r\n\
             X-GitWand-Event: PermissionRequest\r\nContent-Length: 1048577\r\n\r\n",
            p.s.token
        );
        let res = send(p.s.port, &raw);
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert_eq!(
            p.rx.recv_timeout(SECS_2).unwrap(),
            AgentHookEvent {
                session_id: 3,
                event: "PermissionRequest".into(),
                tool_name: None,
                notification_type: None,
                message: None,
                model: None,
                agent_session_id: None,
            }
        );
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());

        // Exactly 1 MiB is read and held.
        let pad = "a".repeat(PERMISSION_MAX_BODY - BASH_NPM.len() - r#","p":"""#.len());
        let body = format!(r#"{},"p":"{pad}"}}"#, &BASH_NPM[..BASH_NPM.len() - 1]);
        assert_eq!(body.len(), PERMISSION_MAX_BODY);
        let held = send_async(p.s.port, perm_raw(&p.s.token, 3, &body));
        let id = added_id(&p.perm);
        assert!(p.hub.answer(&id, Decision::Allow));
        assert!(held
            .recv_timeout(SECS_2)
            .unwrap()
            .starts_with("HTTP/1.1 200"));
    }

    #[test]
    fn post_tool_use_over_64k_without_pending_is_413_headers_only() {
        let p = perm_server();
        p.hub.attach();
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 4\r\n\
             X-GitWand-Event: PostToolUse\r\nContent-Length: 65537\r\n\r\n",
            p.s.token
        );
        let res = send(p.s.port, &raw);
        assert!(res.starts_with("HTTP/1.1 413"), "{res}");
        let ev = p.rx.recv_timeout(SECS_2).unwrap();
        assert_eq!((ev.event.as_str(), ev.tool_name), ("PostToolUse", None));
    }

    #[test]
    fn foreign_hook_not_held() {
        let foreign = r#"{"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"command","command":"my-hook.sh"}]}]}}"#;
        // In the Claude config dir.
        let p = perm_server();
        p.hub.attach();
        std::fs::write(p.cfg.0.join("settings.json"), foreign).unwrap();
        let res = send(p.s.port, &perm_raw(&p.s.token, 1, BASH_NPM));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        // No status either: the user's hook may have answered it already.
        assert!(p.rx.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());
        // Other events of the session still reach the sink.
        let stop = post(p.s.port, "/hook", Some(&p.s.token), "1", "Stop", "{}");
        assert!(stop.starts_with("HTTP/1.1 204"), "{stop}");
        assert_eq!(p.rx.recv_timeout(SECS_2).unwrap().event, "Stop");

        // In the project of the request's `cwd`.
        let p = perm_server();
        p.hub.attach();
        let proj = temp_dir();
        std::fs::create_dir_all(proj.0.join(".claude")).unwrap();
        std::fs::write(proj.0.join(".claude/settings.local.json"), foreign).unwrap();
        let body = format!(
            r#"{{"tool_name":"Bash","tool_input":{{"command":"ls"}},"cwd":{}}}"#,
            serde_json::to_string(&proj.0.to_string_lossy()).unwrap()
        );
        let res = send(p.s.port, &perm_raw(&p.s.token, 1, &body));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert!(p.rx.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());

        // The same project without the foreign hook: held.
        let clean = temp_dir();
        let body = format!(
            r#"{{"tool_name":"Bash","tool_input":{{"command":"ls"}},"cwd":{}}}"#,
            serde_json::to_string(&clean.0.to_string_lossy()).unwrap()
        );
        let held = send_async(p.s.port, perm_raw(&p.s.token, 1, &body));
        let id = added_id(&p.perm);
        assert_eq!(
            p.rx.recv_timeout(SECS_2).unwrap().event,
            "PermissionRequest"
        );
        p.hub.answer(&id, Decision::Allow);
        assert!(held
            .recv_timeout(SECS_2)
            .unwrap()
            .starts_with("HTTP/1.1 200"));
    }

    #[test]
    fn a_foreign_hook_keeps_the_status_when_not_held_for_another_reason() {
        let foreign = r#"{"hooks":{"PermissionRequest":[{"hooks":[{"type":"command","command":"my-hook.sh"}]}]}}"#;
        let p = perm_server();
        std::fs::write(p.cfg.0.join("settings.json"), foreign).unwrap();
        // No front attached: the status goes out as without the foreign hook.
        let res = send(p.s.port, &perm_raw(&p.s.token, 1, BASH_NPM));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert_eq!(
            p.rx.recv_timeout(SECS_2).unwrap().event,
            "PermissionRequest"
        );
        // Attached, but a tool Allow / Deny does not fit: same.
        p.hub.attach();
        let body = r#"{"tool_name":"AskUserQuestion","tool_input":{}}"#;
        let res = send(p.s.port, &perm_raw(&p.s.token, 1, body));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        assert_eq!(
            p.rx.recv_timeout(SECS_2).unwrap().event,
            "PermissionRequest"
        );
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn post_tool_use_failure_releases_with_204() {
        let p = perm_server();
        p.hub.attach();
        let held = send_async(
            p.s.port,
            perm_raw(
                &p.s.token,
                8,
                r#"{"tool_name":"Bash","tool_input":{"command":"ls"}}"#,
            ),
        );
        let id = added_id(&p.perm);
        // Over 64 KiB: the wide limit applies while the session has one held.
        let big = "x".repeat(200 * 1024);
        let body = format!(
            r#"{{"tool_name":"Bash","tool_input":{{"command":"ls"}},"error":"{big}","is_interrupt":false}}"#
        );
        let res = post(
            p.s.port,
            "/hook",
            Some(&p.s.token),
            "8",
            "PostToolUseFailure",
            &body,
        );
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        let held = held.recv_timeout(SECS_2).unwrap();
        assert!(held.starts_with("HTTP/1.1 204"), "{held}");
        assert_eq!(
            p.perm.recv_timeout(SECS_2).unwrap(),
            PermissionEvent::Resolved {
                request_id: id,
                by: ResolvedBy::Terminal
            }
        );
        let ev = p.rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(ev.event, "PermissionRequest");
        let ev = p.rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(
            (ev.event.as_str(), ev.tool_name.as_deref()),
            ("PostToolUseFailure", Some("Bash"))
        );
    }

    #[test]
    fn post_tool_use_failure_over_64k_without_pending_is_413_headers_only() {
        let p = perm_server();
        p.hub.attach();
        let raw = format!(
            "POST /hook HTTP/1.1\r\nAuthorization: Bearer {}\r\nX-GitWand-Session: 4\r\n\
             X-GitWand-Event: PostToolUseFailure\r\nContent-Length: 65537\r\n\r\n",
            p.s.token
        );
        let res = send(p.s.port, &raw);
        assert!(res.starts_with("HTTP/1.1 413"), "{res}");
        let ev = p.rx.recv_timeout(SECS_2).unwrap();
        assert_eq!(
            (ev.event.as_str(), ev.tool_name),
            ("PostToolUseFailure", None)
        );
    }

    #[test]
    fn a_request_without_tool_name_is_not_held() {
        let p = perm_server();
        p.hub.attach();
        for body in [
            r#"{"tool_input":{"command":"ls"}}"#,
            r#"{"tool_name":"","tool_input":{"command":"ls"}}"#,
        ] {
            let res = send(p.s.port, &perm_raw(&p.s.token, 1, body));
            assert!(res.starts_with("HTTP/1.1 204"), "{res}");
            let ev = p.rx.recv_timeout(SECS_2).unwrap();
            assert_eq!(
                (ev.event.as_str(), ev.tool_name),
                ("PermissionRequest", None)
            );
        }
        assert!(p.perm.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(p.hub.pending().is_empty());
    }

    #[cfg(unix)]
    fn have_curl() -> bool {
        std::process::Command::new("curl")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    /// A running hook (sh + curl) in its own process group. Dropped while it
    /// still runs (a test failed before answering or killing it), its group is
    /// killed and reaped: no `curl -m 3600` outlives the test.
    #[cfg(unix)]
    struct HookChild(std::process::Child);

    #[cfg(unix)]
    impl HookChild {
        /// SIGKILL to the whole group (sh and curl), then reap sh. Only while
        /// sh has not been reaped, so the group id cannot have been reused.
        fn kill_group(&mut self) {
            if matches!(self.0.try_wait(), Ok(None)) {
                // SAFETY: signals the group of a child we spawned with
                // `process_group(0)` and have not reaped.
                unsafe { libc::killpg(self.0.id() as libc::pid_t, libc::SIGKILL) };
            }
            let _ = self.0.wait();
        }

        /// Waits for the hook to end; (exit success, stdout).
        fn output(&mut self) -> (bool, Vec<u8>) {
            let mut out = Vec::new();
            if let Some(mut stdout) = self.0.stdout.take() {
                stdout.read_to_end(&mut out).unwrap();
            }
            let ok = self.0.wait().unwrap().success();
            (ok, out)
        }
    }

    #[cfg(unix)]
    impl Drop for HookChild {
        fn drop(&mut self) {
            self.kill_group();
        }
    }

    /// The real `PermissionRequest` hook command (sh + curl), in its own
    /// process group, posting a Bash `npm i` call to `p`.
    #[cfg(unix)]
    fn spawn_permission_hook(p: &PermServer) -> HookChild {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        let child = Command::new("sh")
            .arg("-c")
            .arg(super::super::claude_hooks::hook_command(
                "PermissionRequest",
            ))
            .env(
                "GITWAND_HOOK_URL",
                format!("http://127.0.0.1:{}/hook", p.s.port),
            )
            .env("GITWAND_HOOK_NONCE", &p.s.token)
            .env("GITWAND_SESSION", "11")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut child = HookChild(child);
        child
            .0
            .stdin
            .take()
            .unwrap()
            .write_all(BASH_NPM.as_bytes())
            .unwrap();
        child
    }

    #[cfg(unix)]
    #[test]
    fn real_curl_held_past_a_poll_then_allowed_prints_the_allow_json() {
        if !have_curl() {
            return;
        }
        let p = perm_server();
        p.hub.attach();
        let mut child = spawn_permission_hook(&p);
        let id = added_id(&p.perm);
        // Past at least one EOF probe: a live curl must not read as gone.
        std::thread::sleep(Duration::from_millis(1200));
        assert_eq!(p.hub.pending().len(), 1);
        assert!(p.hub.answer(&id, Decision::Allow));
        let (ok, stdout) = child.output();
        assert!(ok);
        assert_eq!(
            String::from_utf8(stdout).unwrap(),
            decision_json(&Decision::Allow)
        );
    }

    #[cfg(unix)]
    #[test]
    fn real_curl_killed_while_held_resolves_terminal() {
        if !have_curl() {
            return;
        }
        let p = perm_server();
        p.hub.attach();
        let mut child = spawn_permission_hook(&p);
        let id = added_id(&p.perm);
        std::thread::sleep(Duration::from_millis(600));
        let t = Instant::now();
        child.kill_group();
        match p.perm.recv_timeout(Duration::from_millis(1500)) {
            Ok(PermissionEvent::Resolved { request_id, by }) => {
                assert_eq!(request_id, id);
                assert_eq!(by, ResolvedBy::Terminal);
            }
            other => panic!("expected Resolved(terminal), got {other:?}"),
        }
        assert!(t.elapsed() < Duration::from_millis(1500));
    }

    /// Waits until `cond` holds, polling (bounded): no fixed delay to guess.
    fn wait_until(what: &str, cond: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn held_connections_do_not_count_against_the_connection_cap() {
        let p = perm_server();
        p.hub.attach();
        let active = || p.s.active.load(Ordering::SeqCst);
        let mut held = Vec::new();
        for i in 0..MAX_HELD {
            let body = format!(r#"{{"tool_name":"Bash","tool_input":{{"i":{i}}}}}"#);
            held.push(send_async(p.s.port, perm_raw(&p.s.token, 1, &body)));
            added_id(&p.perm);
        }
        // Every held request has given its slot back.
        wait_until("held requests to leave the count", || active() == 0);
        // 32 idle connections fill every slot while the 16 are held: each is
        // counted at accept, and stays open while it sends nothing, until the
        // read deadline (`READ_TIMEOUT`, 2 s from its accept; a constant, not
        // a `bind_with` seam). That is the only time bound here: the count is
        // awaited, then the 33rd connects at once, far inside those 2 s.
        let idle: Vec<TcpStream> = (0..MAX_CONNECTIONS)
            .map(|_| TcpStream::connect(("127.0.0.1", p.s.port)).unwrap())
            .collect();
        wait_until("32 idle connections to be counted", || {
            active() == MAX_CONNECTIONS
        });
        // The 33rd is accepted by the OS then closed by the server.
        let mut extra = TcpStream::connect(("127.0.0.1", p.s.port)).unwrap();
        extra.set_read_timeout(Some(SECS_2)).unwrap();
        let mut b = [0u8; 16];
        match extra.read(&mut b) {
            Ok(0) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                ) => {}
            other => panic!("over-cap connection was not dropped: {other:?}"),
        }
        assert_eq!(p.hub.pending().len(), MAX_HELD);
        drop(idle);
        wait_until("the idle connections to end", || active() == 0);
        // The 17th is beyond MAX_HELD: 204 at once.
        let res = send(p.s.port, &perm_raw(&p.s.token, 1, BASH_NPM));
        assert!(res.starts_with("HTTP/1.1 204"), "{res}");
        p.hub.session_exited(1);
        for h in held {
            assert!(h.recv_timeout(SECS_2).unwrap().starts_with("HTTP/1.1 204"));
        }
    }

    #[test]
    fn what_serde_json_refuses_is_400_without_event() {
        let p = perm_server();
        p.hub.attach();
        for event in ["Stop", "PermissionRequest"] {
            for body in [r#"{"a":"\ud800"}"#, r#"{"\udc00":1}"#, r#"{"a":1e400}"#] {
                let res = post(p.s.port, "/hook", Some(&p.s.token), "1", event, body);
                assert!(res.starts_with("HTTP/1.1 400"), "{event} {body}: {res}");
            }
        }
        assert!(p.rx.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(p.perm.recv_timeout(Duration::from_millis(100)).is_err());
    }

    #[test]
    fn peer_allowed_is_loopback_only() {
        assert!(peer_allowed(&"127.0.0.1:5".parse().unwrap()));
        assert!(peer_allowed(&"[::1]:5".parse().unwrap()));
        assert!(!peer_allowed(&"192.168.1.2:5".parse().unwrap()));
    }

    #[test]
    fn token_is_64_hex_and_differs_per_bind() {
        let (a, _ra) = server();
        let (b, _rb) = server();
        assert_eq!(a.token.len(), 64);
        assert!(a.token.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.token, b.token);
    }
}
