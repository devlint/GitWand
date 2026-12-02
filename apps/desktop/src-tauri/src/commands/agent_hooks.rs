//! Loopback HTTP endpoint that Claude Code hooks `curl` agent status events to.
//!
//! Every PTY session gets `GITWAND_SESSION`, `GITWAND_HOOK_URL` and
//! `GITWAND_HOOK_NONCE` (see `hook_env`). The endpoint only accepts loopback
//! peers presenting the bearer token, and forwards a validated, trimmed
//! `AgentHookEvent` to its sink (the app emits `agent-hook` to the front).

use serde::Serialize;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

pub(crate) const MAX_BODY: usize = 64 * 1024;
const MAX_HEADERS: usize = 16 * 1024;
const MAX_MESSAGE_CHARS: usize = 500;
const MAX_FIELD_CHARS: usize = 200;
/// Overall budget for reading one request (not per read).
const READ_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CONNECTIONS: usize = 32;

pub(crate) const HOOK_EVENTS: [&str; 7] = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Notification",
    "Stop",
    "SessionEnd",
];

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHookEvent {
    pub session_id: u64,
    pub event: String,
    pub tool_name: Option<String>,
    pub notification_type: Option<String>,
    pub message: Option<String>,
}

pub(crate) struct HookServer {
    pub port: u16,
    pub token: String,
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

pub(crate) fn bind(
    sink: impl Fn(AgentHookEvent) + Send + Sync + 'static,
) -> std::io::Result<HookServer> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let token = random_token()?;
    let sink = Arc::new(sink);
    let expected = token.clone();
    let active = Arc::new(AtomicUsize::new(0));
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
                let sink = Arc::clone(&sink);
                let expected = expected.clone();
                let spawned = std::thread::Builder::new()
                    .name("agent-hook-conn".into())
                    .spawn(move || {
                        let _guard = guard;
                        handle(stream, &expected, &*sink)
                    });
                // On a failed spawn the closure (and its guard) is dropped.
                let _ = spawned;
            }
        })?;
    Ok(HookServer { port, token })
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

fn handle(mut stream: TcpStream, token: &str, sink: &dyn Fn(AgentHookEvent)) {
    if !peer_allowed_stream(&stream) {
        return;
    }
    let deadline = Instant::now() + READ_TIMEOUT;
    let (status, event) = match process(&mut stream, token, deadline) {
        Ok(ev) => (Some("204 No Content"), Some(ev)),
        Err(Rejected { status, event }) => (status, event),
    };
    // Answer first: the sink must not delay the hook's curl. No status means
    // the peer is gone: just drop the connection.
    if let Some(status) = status {
        respond(&mut stream, status);
    }
    if let Some(ev) = event {
        sink(ev);
    }
}

/// A refused request. `event` is set when the headers were valid and
/// authenticated but the body was not usable (too large): the front still
/// learns the transition from the headers alone.
struct Rejected {
    status: Option<&'static str>,
    event: Option<AgentHookEvent>,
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

fn cut(v: String, max: usize) -> String {
    v.chars().take(max).collect()
}

fn peer_allowed_stream(stream: &TcpStream) -> bool {
    stream
        .peer_addr()
        .map(|a| peer_allowed(&a))
        .unwrap_or(false)
}

/// Reads and validates one request. `Err` carries the HTTP status line.
fn process(
    stream: &mut TcpStream,
    token: &str,
    deadline: Instant,
) -> Result<AgentHookEvent, Rejected> {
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
        .filter(|e| HOOK_EVENTS.contains(e))
        .ok_or(Rejected::from("400 Bad Request"))?
        .to_string();
    let len: usize = header("content-length")
        .ok_or(Rejected::from("411 Length Required"))?
        .parse()
        .map_err(|_| Rejected::from("400 Bad Request"))?;
    if len > MAX_BODY {
        // Authenticated, so the transition is real; the body (a tool's input
        // or response) is never read.
        return Err(Rejected {
            status: Some("413 Payload Too Large"),
            event: Some(AgentHookEvent {
                session_id,
                event,
                tool_name: None,
                notification_type: None,
                message: None,
            }),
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
    let value: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| Rejected::from("400 Bad Request"))?;
    let obj = value.as_object().ok_or(Rejected::from("400 Bad Request"))?;
    let text = |k: &str, max: usize| {
        obj.get(k)
            .and_then(|v| v.as_str())
            .map(|v| cut(v.to_string(), max))
    };
    Ok(AgentHookEvent {
        session_id,
        event,
        tool_name: text("tool_name", MAX_FIELD_CHARS),
        notification_type: text("notification_type", MAX_FIELD_CHARS),
        message: text("message", MAX_MESSAGE_CHARS),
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

    fn server() -> (HookServer, mpsc::Receiver<AgentHookEvent>) {
        let (tx, rx) = mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        let s = bind(move |ev| {
            let _ = tx.lock().unwrap().send(ev);
        })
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
            }
        );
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
    fn event_serializes_camel_case() {
        let ev = AgentHookEvent {
            session_id: 3,
            event: "Stop".into(),
            tool_name: None,
            notification_type: None,
            message: None,
        };
        assert_eq!(
            serde_json::to_value(&ev).unwrap(),
            serde_json::json!({"sessionId":3,"event":"Stop","toolName":null,"notificationType":null,"message":null})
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
        c.set_read_timeout(Some(Duration::from_secs(6))).unwrap();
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
            c.set_read_timeout(Some(Duration::from_millis(10))).unwrap();
            if c.read(&mut b).is_ok() {
                closed = true;
                break;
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
