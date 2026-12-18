//! Background runs: the per-CLI seam. Flags, the stream-json message format,
//! argument validation and the login probe live here; the process itself is a
//! pipe session of the terminal registry (`terminal.rs`).
//!
//! Nothing a user types ever goes in argv: the prompt and every follow-up are
//! written on stdin as stream-json user messages.

use serde::Serialize;
use serde_json::{json, Value};

/// The CLI a run drives. Slice 3 adds Codex here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunAgent {
    Claude,
}

/// What a run may do in its worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunLevel {
    Read,
    Write,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RunLimits {
    pub max_turns: u32,
    pub max_budget_usd: Option<f64>,
}

pub(crate) const MAX_PROMPT_BYTES: usize = 256 * 1024;

/// The flags a run needs from `claude --help` (the capability floor).
/// `--max-turns` is not probed: Claude Code accepts it without listing it.
pub(crate) const CLAUDE_RUN_FLAGS: [&str; 5] = [
    "--input-format",
    "--permission-mode",
    "--max-budget-usd",
    "--replay-user-messages",
    "--disallowedTools",
];

pub(crate) fn parse_agent(s: &str) -> Result<RunAgent, String> {
    match s {
        "claude" => Ok(RunAgent::Claude),
        _ => Err("Only Claude Code can run in the background for now.".to_string()),
    }
}

pub(crate) fn parse_level(s: &str) -> Result<RunLevel, String> {
    match s {
        "read" => Ok(RunLevel::Read),
        "write" => Ok(RunLevel::Write),
        _ => Err("Unknown run level.".to_string()),
    }
}

pub(crate) fn check_limits(max_turns: u32, budget: Option<f64>) -> Result<RunLimits, String> {
    if !(1..=200).contains(&max_turns) {
        return Err("The turn limit must be between 1 and 200.".to_string());
    }
    if let Some(b) = budget {
        if !b.is_finite() || !(0.01..=100.0).contains(&b) {
            return Err("The dollar limit must be between 0.01 and 100.".to_string());
        }
    }
    Ok(RunLimits {
        max_turns,
        max_budget_usd: budget,
    })
}

/// A Claude session id: hex and dashes only, so it can never read as a flag.
pub(crate) fn check_resume_id(id: &str) -> Result<(), String> {
    let ok = (8..=64).contains(&id.len())
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if ok {
        Ok(())
    } else {
        Err("That run cannot be continued: its session id is not valid.".to_string())
    }
}

/// NULs stripped, non-blank, bounded.
pub(crate) fn check_message(text: &str) -> Result<String, String> {
    let clean: String = text.chars().filter(|c| *c != '\0').collect();
    if clean.trim().is_empty() {
        return Err("The instruction is empty.".to_string());
    }
    if clean.len() > MAX_PROMPT_BYTES {
        return Err("The instruction is too long.".to_string());
    }
    Ok(clean)
}

/// One stream-json user message, newline-terminated, built with serde_json.
pub(crate) fn user_message_line(text: &str) -> String {
    let clean: String = text.chars().filter(|c| *c != '\0').collect();
    let mut line =
        json!({"type": "user", "message": {"role": "user", "content": clean}}).to_string();
    line.push('\n');
    line
}

/// Every argument after the binary, in order. `settings` is the result of
/// `terminal::agent_args` (the per-launch hooks file).
pub(crate) fn claude_run_args(
    level: RunLevel,
    limits: &RunLimits,
    resume: Option<&str>,
    settings: &[String],
) -> Vec<String> {
    let mut a: Vec<String> = [
        // headless, one JSON object per line both ways
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        // puts the instruction and each follow-up back in the stream, so a replay has them
        "--replay-user-messages",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    match level {
        // edits inside the cwd go through; everything else asks, and the ask reaches the hook
        RunLevel::Write => a.extend(["--permission-mode", "acceptEdits"].map(String::from)),
        // edits are refused outright; commands still ask
        RunLevel::Read => a.extend(
            [
                "--permission-mode",
                "default",
                "--disallowedTools",
                "Edit",
                "Write",
                "MultiEdit",
                "NotebookEdit",
            ]
            .map(String::from),
        ),
    }
    a.push("--max-turns".to_string());
    a.push(limits.max_turns.to_string());
    if let Some(b) = limits.max_budget_usd {
        a.push("--max-budget-usd".to_string());
        a.push(format!("{:.2}", b));
    }
    if let Some(id) = resume {
        a.push("--resume".to_string());
        a.push(id.to_string());
    }
    a.extend(settings.iter().cloned());
    a
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LoginKind {
    Subscription,
    ApiKey,
    Unknown,
}

/// From `claude auth status --json`. Only `authMethod` and `apiProvider` are read.
pub(crate) fn parse_auth_status(json: &str) -> LoginKind {
    let Ok(v) = serde_json::from_str::<Value>(json) else {
        return LoginKind::Unknown;
    };
    let method = v.get("authMethod").and_then(Value::as_str);
    let provider = v.get("apiProvider").and_then(Value::as_str);
    match (method, provider) {
        (Some("claude.ai"), Some("firstParty")) => LoginKind::Subscription,
        (Some(_), _) => LoginKind::ApiKey,
        _ => LoginKind::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lim(budget: Option<f64>) -> RunLimits {
        RunLimits {
            max_turns: 30,
            max_budget_usd: budget,
        }
    }
    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }
    const BASE: [&str; 7] = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--replay-user-messages",
    ];

    #[test]
    fn write_level_args() {
        let mut want = v(&BASE);
        want.extend(v(&[
            "--permission-mode",
            "acceptEdits",
            "--max-turns",
            "30",
        ]));
        assert_eq!(
            claude_run_args(RunLevel::Write, &lim(None), None, &[]),
            want
        );
        want.extend(v(&["--max-budget-usd", "2.00"]));
        assert_eq!(
            claude_run_args(RunLevel::Write, &lim(Some(2.0)), None, &[]),
            want
        );
    }

    #[test]
    fn read_level_args() {
        let mut want = v(&BASE);
        want.extend(v(&[
            "--permission-mode",
            "default",
            "--disallowedTools",
            "Edit",
            "Write",
            "MultiEdit",
            "NotebookEdit",
            "--max-turns",
            "30",
        ]));
        assert_eq!(claude_run_args(RunLevel::Read, &lim(None), None, &[]), want);
        want.extend(v(&["--max-budget-usd", "0.50"]));
        assert_eq!(
            claude_run_args(RunLevel::Read, &lim(Some(0.5)), None, &[]),
            want
        );
    }

    #[test]
    fn budget_has_two_decimals() {
        let a = claude_run_args(RunLevel::Write, &lim(Some(2.0)), None, &[]);
        assert!(a.contains(&"2.00".to_string()));
    }

    #[test]
    fn resume_goes_before_settings() {
        let s = v(&["--settings", "/x/s.json"]);
        let a = claude_run_args(RunLevel::Write, &lim(None), Some("abcd1234-ef"), &s);
        let n = a.len();
        assert_eq!(
            &a[n - 4..],
            &v(&["--resume", "abcd1234-ef", "--settings", "/x/s.json"])[..]
        );
    }

    #[test]
    fn no_bare_and_no_prompt_in_args() {
        for level in [RunLevel::Read, RunLevel::Write] {
            let a = claude_run_args(level, &lim(Some(1.0)), Some("abcd1234"), &[]);
            for bad in [
                "--bare",
                "--allowedTools",
                "--permission-prompts",
                "--permission-prompt-tool",
            ] {
                assert!(!a.iter().any(|x| x == bad), "{bad}");
            }
        }
    }

    #[test]
    fn user_message_line_is_one_json_line() {
        let line = user_message_line("a\n\"b\"\u{0}c");
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let v: Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(
            v,
            json!({"type":"user","message":{"role":"user","content":"a\n\"b\"c"}})
        );
    }

    #[test]
    fn resume_id_check() {
        assert!(check_resume_id("0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d").is_ok());
        for bad in [
            "",
            "-x",
            "--settings",
            "a b",
            &"a".repeat(65),
            "abcd123",
            "-abcdef12",
        ] {
            assert!(check_resume_id(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn limits_check() {
        assert!(check_limits(1, None).is_ok());
        assert!(check_limits(200, Some(100.0)).is_ok());
        assert!(check_limits(0, None).is_err());
        assert!(check_limits(201, None).is_err());
        assert!(check_limits(5, Some(f64::NAN)).is_err());
        assert!(check_limits(5, Some(-1.0)).is_err());
        assert!(check_limits(5, Some(100.01)).is_err());
    }

    #[test]
    fn message_check() {
        assert!(check_message("  \n").is_err());
        assert!(check_message(&"a".repeat(MAX_PROMPT_BYTES + 1)).is_err());
        assert_eq!(check_message("hi\u{0}").unwrap(), "hi");
    }

    #[test]
    fn auth_status() {
        assert_eq!(
            parse_auth_status(r#"{"authMethod":"claude.ai","apiProvider":"firstParty"}"#),
            LoginKind::Subscription
        );
        assert_eq!(
            parse_auth_status(r#"{"authMethod":"api_key"}"#),
            LoginKind::ApiKey
        );
        assert_eq!(
            parse_auth_status(r#"{"authMethod":"claude.ai","apiProvider":"bedrock"}"#),
            LoginKind::ApiKey
        );
        assert_eq!(parse_auth_status("garbage"), LoginKind::Unknown);
    }
}
