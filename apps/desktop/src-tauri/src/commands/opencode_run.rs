//! The pure parts of OpenCode runs: `opencode serve` arguments, the session's
//! permission rules, the event filter, the permission bridge and the lines
//! GitWand writes itself. The driver (spawn, SSE, replies) lives elsewhere.

#![allow(dead_code)] // first caller: the OpenCode driver (Task 7)

use std::path::Path;

use base64::Engine;
use serde_json::{json, Value};

use super::agent_permissions::{
    canonical, display_path, json_summary, plain, Decision, PermissionSummary,
};
use super::agent_runs::RunLevel;
use super::terminal::{truncated_marker, RUN_LINE_CAP};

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
/// the outside of the worktree or the web.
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

/// Events of other sessions (subagents included), unknown types, deltas and
/// anything not JSON are dropped. An event without the run's `sessionID` is
/// dropped too (fail closed).
pub(crate) fn classify_event(data: &str, session: &str) -> OcEvent {
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return OcEvent::Drop;
    };
    let Some(typ) = v.get("type").and_then(Value::as_str) else {
        return OcEvent::Drop;
    };
    let body = v.get("data").unwrap_or(&Value::Null);
    if body.get("sessionID").and_then(Value::as_str) != Some(session) {
        return OcEvent::Drop;
    }
    match typ {
        "permission.asked" => {
            let (Some(id), Some(action)) = (
                body.get("id").and_then(Value::as_str),
                body.get("action").and_then(Value::as_str),
            ) else {
                return OcEvent::Drop;
            };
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
            let tool_id = body
                .get("source")
                .filter(|s| s.get("type").and_then(Value::as_str) == Some("tool"))
                .and_then(|s| s.get("id"))
                .and_then(Value::as_str)
                .map(String::from);
            OcEvent::Ask(PermissionAsk {
                id: id.to_string(),
                action: action.to_string(),
                resources,
                metadata: body.get("metadata").cloned().unwrap_or_else(|| json!({})),
                tool_id,
            })
        }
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
        assert!(matches!(classify_event(&data, "ses_other"), OcEvent::Drop));
    }

    #[test]
    fn ask_carries_the_tool_id_of_its_source() {
        let data = ev(
            "permission.asked",
            json!({"id":"per_2","sessionID":SESSION,"action":"shell","resources":["ls"],
                   "source":{"type":"tool","messageID":"msg_1","id":"call_9"}}),
        );
        match classify_event(&data, SESSION) {
            OcEvent::Ask(a) => assert_eq!(a.tool_id.as_deref(), Some("call_9")),
            _ => panic!("expected an ask"),
        }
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
