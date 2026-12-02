//! Loopback HTTP endpoint that Claude Code hooks `curl` agent status events to.
//!
//! Every PTY session gets `GITWAND_SESSION`, `GITWAND_HOOK_URL` and
//! `GITWAND_HOOK_TOKEN` (see `hook_env`). The endpoint only accepts loopback
//! peers presenting the bearer token, and forwards a validated, trimmed
//! `AgentHookEvent` to its sink (the app emits `agent-hook` to the front).

use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::OnceLock;
use std::time::Duration;

pub(crate) const MAX_BODY: usize = 64 * 1024;
const MAX_HEADERS: usize = 16 * 1024;
const MAX_MESSAGE_CHARS: usize = 500;
const READ_TIMEOUT: Duration = Duration::from_secs(2);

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

/// Environment for a new PTY session; empty when no endpoint is running.
pub(crate) fn hook_env(session_id: u64) -> Vec<(String, String)> {
    match GLOBAL.get() {
        Some(s) => vec![
            ("GITWAND_SESSION".into(), session_id.to_string()),
            (
                "GITWAND_HOOK_URL".into(),
                format!("http://127.0.0.1:{}/hook", s.port),
            ),
            ("GITWAND_HOOK_TOKEN".into(), s.token.clone()),
        ],
        None => Vec::new(),
    }
}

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
    let sink = std::sync::Arc::new(sink);
    let expected = token.clone();
    std::thread::Builder::new()
        .name("agent-hook-accept".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let sink = std::sync::Arc::clone(&sink);
                let expected = expected.clone();
                let _ = std::thread::Builder::new()
                    .name("agent-hook-conn".into())
                    .spawn(move || handle(stream, &expected, &*sink));
            }
        })?;
    Ok(HookServer { port, token })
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
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let status = match process(&mut stream, token) {
        Ok(ev) => {
            sink(ev);
            "204 No Content"
        }
        Err(status) => status,
    };
    respond(&mut stream, status);
}

fn peer_allowed_stream(stream: &TcpStream) -> bool {
    stream
        .peer_addr()
        .map(|a| peer_allowed(&a))
        .unwrap_or(false)
}

/// Reads and validates one request. `Err` carries the HTTP status line.
fn process(stream: &mut TcpStream, token: &str) -> Result<AgentHookEvent, &'static str> {
    // Headers: read until the blank line; any surplus is the start of the body.
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEADERS {
            return Err("431 Request Header Fields Too Large");
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err("400 Bad Request"),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| "400 Bad Request")?;
    let mut request_line = head.split("\r\n").next().unwrap_or("").split(' ');
    let (method, path) = (
        request_line.next().unwrap_or(""),
        request_line.next().unwrap_or(""),
    );
    if method != "POST" {
        return Err("405 Method Not Allowed");
    }
    if path != "/hook" {
        return Err("404 Not Found");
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
        return Err("401 Unauthorized");
    }
    let session_id: u64 = header("x-gitwand-session")
        .and_then(|v| v.parse().ok())
        .ok_or("400 Bad Request")?;
    let event = header("x-gitwand-event")
        .filter(|e| HOOK_EVENTS.contains(e))
        .ok_or("400 Bad Request")?
        .to_string();
    let len: usize = header("content-length")
        .ok_or("411 Length Required")?
        .parse()
        .map_err(|_| "400 Bad Request")?;
    if len > MAX_BODY {
        return Err("413 Payload Too Large");
    }
    let mut body = buf[head_end + 4..].to_vec();
    if body.len() > len {
        body.truncate(len);
    }
    while body.len() < len {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err("400 Bad Request"),
            Ok(n) => body.extend_from_slice(&chunk[..n.min(len - body.len())]),
        }
    }
    let value: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "400 Bad Request")?;
    let obj = value.as_object().ok_or("400 Bad Request")?;
    let text = |k: &str| obj.get(k).and_then(|v| v.as_str()).map(str::to_string);
    Ok(AgentHookEvent {
        session_id,
        event,
        tool_name: text("tool_name"),
        notification_type: text("notification_type"),
        message: text("message").map(|m| m.chars().take(MAX_MESSAGE_CHARS).collect()),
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
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());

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
