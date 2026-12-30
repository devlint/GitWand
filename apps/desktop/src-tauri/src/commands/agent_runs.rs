//! Background runs: the per-CLI seam. Flags, the stream-json message format,
//! argument validation and the login probe live here; the process itself is a
//! pipe session of the terminal registry (`terminal.rs`).
//!
//! Nothing a user types ever goes in argv: the prompt and every follow-up are
//! written on stdin as stream-json user messages.

use super::ai::{
    ai_cmd, ai_runs_base, binary_identity, help_mentions, output_within, resolve_claude_binary,
    resolve_codex_binary, resolve_opencode_binary, resolve_vibe_binary, stdout_within, AiCli,
    AiRunDir,
};
use super::identity::CommitIdentity;
use super::opencode_run::{self, OcOptions};
use super::terminal::{self, EventSink, PipeSpec, TerminalEvent};
use crate::git::{hidden_cmd, safe_repo_path};
use crate::page::Page;
use crate::repo_registry::RepoDir;
use crate::types::CLAUDE_AUTH_OVERRIDE_ENV;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

/// The CLI a run drives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunAgent {
    Claude,
    Codex,
    Vibe,
    Opencode,
}

impl RunAgent {
    /// The session kind the terminal registry lists the run under.
    pub(crate) fn kind(self) -> &'static str {
        match self {
            RunAgent::Claude => "run:claude",
            RunAgent::Codex => "run:codex",
            RunAgent::Vibe => "run:vibe",
            RunAgent::Opencode => "run:opencode",
        }
    }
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

/// The flags a Codex run needs from `codex exec --help` and
/// `codex exec resume --help` (the capability floor).
pub(crate) const CODEX_EXEC_FLAGS: [&str; 3] = ["--json", "--sandbox", "--config"];
pub(crate) const CODEX_RESUME_FLAGS: [&str; 2] = ["--json", "--config"];

pub(crate) fn parse_agent(s: &str) -> Result<RunAgent, String> {
    match s {
        "claude" => Ok(RunAgent::Claude),
        "codex" => Ok(RunAgent::Codex),
        "vibe" => Ok(RunAgent::Vibe),
        "opencode" => Ok(RunAgent::Opencode),
        _ => Err("This agent cannot run in the background yet.".to_string()),
    }
}

/// Why Codex runs are refused on this platform, if they are: its sandbox is
/// not verified on Windows (decided 2026-12-19). A pure function, so every
/// OS tests it.
pub(crate) fn codex_platform_refusal(windows: bool) -> Option<&'static str> {
    windows.then_some(
        "Codex runs are not available on Windows yet: its sandbox has not been verified there, so GitWand cannot promise that a run stays inside its worktree.",
    )
}

/// Claude and Vibe take a dollar limit; Codex and OpenCode refuse one.
pub(crate) fn check_agent_limits(
    agent: RunAgent,
    max_turns: u32,
    budget: Option<f64>,
) -> Result<RunLimits, String> {
    if budget.is_some() {
        match agent {
            RunAgent::Codex => return Err("Codex takes no dollar limit.".to_string()),
            RunAgent::Opencode => return Err("OpenCode takes no dollar limit.".to_string()),
            RunAgent::Claude | RunAgent::Vibe => {}
        }
    }
    check_limits(max_turns, budget)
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

/// A session id as the agent names it, checked wherever it comes from so it
/// can never read as a flag or reach a URL path unchecked. Claude and Codex:
/// `check_resume_id`. Vibe: a UUID. OpenCode: `ses_` and 1 to 64 letters or digits.
pub(crate) fn check_agent_session_id(agent: RunAgent, id: &str) -> Result<(), String> {
    let ok = match agent {
        RunAgent::Claude | RunAgent::Codex => return check_resume_id(id),
        RunAgent::Vibe => is_uuid(id),
        RunAgent::Opencode => id.strip_prefix("ses_").is_some_and(|t| {
            (1..=64).contains(&t.len()) && t.chars().all(|c| c.is_ascii_alphanumeric())
        }),
    };
    if ok {
        Ok(())
    } else {
        Err("That run cannot be continued: its session id is not valid.".to_string())
    }
}

/// 8-4-4-4-12 hex digits.
fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts)
            .all(|(n, p)| p.len() == *n && p.chars().all(|c| c.is_ascii_hexdigit()))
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

/// `codex login status` prints to stderr, with a masked key for an API-key
/// login. The text is read for its kind and dropped: it is never returned,
/// stored or logged.
pub(crate) fn parse_codex_login(text: &str) -> LoginKind {
    if text.contains("ChatGPT") {
        LoginKind::Subscription
    } else if text.to_ascii_lowercase().contains("api key") {
        LoginKind::ApiKey
    } else {
        LoginKind::Unknown
    }
}

/// Every argument after the binary, in order (the Codex seam). The prompt is
/// the last argument `-`: it is read from stdin, never put in argv.
///
/// - `approval_policy="never"` is a safety flag: with no approval request,
///   nothing can be auto-approved out of the sandbox (a user config with
///   `approvals_reviewer = "auto_review"` would). A refused action fails and
///   the model is told. `exec` has no `--ask-for-approval`.
/// - `exec resume` has no `--sandbox`, so a resumed turn sets the sandbox
///   through `sandbox_mode`.
/// - `sandbox_workspace_write.writable_roots=[]` (write level only) cancels
///   the extra writable roots a user config may add: writes never reach
///   anything outside the task's worktree. Network access is left to the
///   user's Codex config.
/// - Never passed: `--dangerously-*`, `--ephemeral` (resume needs the session
///   file), `--ignore-user-config`, `--skip-git-repo-check`, `-m`.
pub(crate) fn codex_run_args(level: RunLevel, resume: Option<&str>) -> Vec<String> {
    let sandbox = match level {
        RunLevel::Write => "workspace-write",
        RunLevel::Read => "read-only",
    };
    let mut a: Vec<String> = Vec::new();
    match resume {
        None => {
            a.extend(["exec", "--json", "--sandbox", sandbox].map(String::from));
            a.extend(["-c", "approval_policy=\"never\""].map(String::from));
        }
        Some(_) => {
            a.extend(["exec", "resume", "--json"].map(String::from));
            a.extend(["-c", "approval_policy=\"never\""].map(String::from));
            a.push("-c".to_string());
            a.push(format!("sandbox_mode=\"{sandbox}\""));
        }
    }
    if level == RunLevel::Write {
        a.extend(["-c", "sandbox_workspace_write.writable_roots=[]"].map(String::from));
    }
    if let Some(thread) = resume {
        a.push(thread.to_string());
    }
    a.push("-".to_string());
    a
}

/// The most of an instruction the stream's echo keeps.
const ECHO_CAP: usize = 64 * 1024;

/// `{"type":"gitwand/user","text":…}\n`: puts an instruction in the stream
/// (Codex does not echo its prompt), text capped at 64 KiB with `…`.
pub(crate) fn user_echo_line(text: &str) -> String {
    let mut clean: String = text.chars().filter(|c| *c != '\0').collect();
    if clean.len() > ECHO_CAP {
        let mut cut = ECHO_CAP;
        while !clean.is_char_boundary(cut) {
            cut -= 1;
        }
        clean.truncate(cut);
        clean.push('…');
    }
    let mut line = json!({"type": "gitwand/user", "text": clean}).to_string();
    line.push('\n');
    line
}

/// Watches one Codex turn's stdout: the thread id, and the step limit.
///
/// A step is an item of a counted type. When one starts after `max_steps`
/// have completed in this turn, the turn is stopped once.
pub(crate) struct CodexWatch {
    thread_id: Option<String>,
    completed_steps: u32,
    max_steps: u32,
    stopped: bool,
}

/// Lines longer than this are not parsed: the events read are small.
const WATCH_LINE_CAP: usize = 64 * 1024;

fn counted_item(kind: &str) -> bool {
    matches!(
        kind,
        "command_execution" | "file_change" | "mcp_tool_call" | "web_search"
    )
}

impl CodexWatch {
    pub(crate) fn new(max_steps: u32, known_thread: Option<String>) -> Self {
        CodexWatch {
            thread_id: known_thread,
            completed_steps: 0,
            max_steps,
            stopped: false,
        }
    }
}

impl terminal::LineWatch for CodexWatch {
    fn line(&mut self, line: &str) -> terminal::WatchAction {
        use terminal::WatchAction;
        if line.len() > WATCH_LINE_CAP || !line.starts_with('{') {
            return WatchAction::None;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            return WatchAction::None;
        };
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "thread.started" => {
                if self.thread_id.is_none() {
                    // A flag-shaped or odd id is ignored: it never reaches argv.
                    if let Some(t) = v.get("thread_id").and_then(Value::as_str) {
                        if check_resume_id(t).is_ok() {
                            self.thread_id = Some(t.to_string());
                        }
                    }
                }
                WatchAction::None
            }
            "item.completed" | "item.started" => {
                let item_kind = v
                    .get("item")
                    .and_then(|i| i.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !counted_item(item_kind) {
                    return WatchAction::None;
                }
                if kind == "item.completed" {
                    self.completed_steps = self.completed_steps.saturating_add(1);
                    WatchAction::None
                } else if self.completed_steps >= self.max_steps && !self.stopped {
                    self.stopped = true;
                    WatchAction::StopTurn {
                        marker: format!(
                            "{{\"type\":\"gitwand/limit\",\"limit\":\"steps\",\"max\":{}}}\n",
                            self.max_steps
                        ),
                    }
                } else {
                    WatchAction::None
                }
            }
            _ => WatchAction::None,
        }
    }

    fn thread_id(&self) -> Option<String> {
        self.thread_id.clone()
    }
}

/// The flags a Vibe run needs from `vibe --help` (the capability floor).
pub(crate) const VIBE_RUN_FLAGS: [&str; 8] = [
    "--output",
    "--approval-policy",
    "--max-turns",
    "--max-price",
    "--output-dir",
    "--session-id",
    "--resume",
    "--disabled-tools",
];

/// The session a Vibe turn runs in: a new one under a uuid GitWand chose, or
/// the one a follow-up continues.
#[derive(Clone, Copy, Debug)]
pub(crate) enum VibeSession<'a> {
    New(&'a str),
    Resume(&'a str),
}

/// Every argument after the binary, in order (the Vibe seam). The prompt is
/// never in argv: it goes on stdin, so `-p` (which takes an optional text) is
/// last and can swallow nothing.
///
/// - `--output streaming`: one JSON object per session entry, live.
/// - `--approval-policy` on every turn: the write level is `accept-edits`
///   (edits in the worktree run, any other call that would ask is denied and
///   reported); the read level is `ask` (everything that would ask is denied).
///   It is explicit so a user's own default can never widen a run.
/// - `--max-turns`: the run's turn limit; `--max-price` only when a dollar
///   limit is set, always `X.XX`.
/// - `--output-dir`: a private directory per turn, where Vibe writes
///   `export.json` (the only source of a turn's end and usage).
/// - `--session-id` / `--resume`: GitWand names the session, so the thread id
///   is known before the first line and a follow-up resumes it.
/// - `--disabled-tools write_file --disabled-tools edit` (read level): the
///   edit tools are removed, so a user rule allowing them cannot let a write
///   through.
/// - Never passed: `--auto-approve`/`--yolo`, `--smart-approve`, `--trust`,
///   `--worktree`, `--add-dir`, `--agent`, `--model`, `-c`/`--continue`.
pub(crate) fn vibe_run_args(
    level: RunLevel,
    limits: &RunLimits,
    session: VibeSession,
    out_dir: &Path,
) -> Vec<String> {
    let policy = match level {
        RunLevel::Write => "accept-edits",
        RunLevel::Read => "ask",
    };
    let mut a: Vec<String> = ["--output", "streaming", "--approval-policy", policy]
        .map(String::from)
        .to_vec();
    a.push("--max-turns".to_string());
    a.push(limits.max_turns.to_string());
    if let Some(b) = limits.max_budget_usd {
        a.push("--max-price".to_string());
        a.push(format!("{:.2}", b));
    }
    a.push("--output-dir".to_string());
    a.push(out_dir.to_string_lossy().into_owned());
    match session {
        VibeSession::New(u) => a.extend(["--session-id".to_string(), u.to_string()]),
        VibeSession::Resume(u) => a.extend(["--resume".to_string(), u.to_string()]),
    }
    if level == RunLevel::Read {
        a.extend(["--disabled-tools", "write_file", "--disabled-tools", "edit"].map(String::from));
    }
    a.push("-p".to_string());
    a
}

/// How Vibe is logged in, from `$VIBE_HOME/auth_mechanism.json` (text, `None`
/// when absent) and the `VIBE_AUTH_MECHANISM` variable. Only `mechanism` is
/// read; the file holds no secret. An account sign-in (`oidc`) counts as a
/// subscription.
pub(crate) fn parse_vibe_auth(file: Option<&str>, env_override: Option<&str>) -> LoginKind {
    if env_override == Some("api_key") {
        return LoginKind::ApiKey;
    }
    let mechanism = file
        .and_then(|t| serde_json::from_str::<Value>(t).ok())
        .and_then(|v| v.get("mechanism").and_then(Value::as_str).map(String::from));
    match mechanism.as_deref() {
        Some("oidc") => LoginKind::Subscription,
        Some("api_key") => LoginKind::ApiKey,
        _ => LoginKind::Unknown,
    }
}

/// `{"type":"gitwand/agent","login":…}\n`: the login kind, once per session,
/// so a reload of the stream still knows what the run bills.
pub(crate) fn agent_login_line(login: LoginKind) -> String {
    let mut line = json!({"type": "gitwand/agent", "login": login}).to_string();
    line.push('\n');
    line
}

/// The longest error message a Vibe end line carries.
const VIBE_ERROR_CAP: usize = 500;

/// A turn's `export.json` as the one `gitwand/vibe-end` line (no newline), or
/// `None` when it is not JSON or has no `outcome`. Only the named fields
/// leave: never `config`, `warnings`, `subagents` or paths.
pub(crate) fn vibe_end_line(export_json: &str) -> Option<String> {
    let v: Value = serde_json::from_str(export_json).ok()?;
    let outcome = v.get("outcome")?.as_str()?;
    let text = |x: Option<&Value>| match x.and_then(Value::as_str) {
        Some(s) => json!(s),
        None => Value::Null,
    };
    let num = |x: Option<&Value>| match x {
        Some(n) if n.is_number() => n.clone(),
        _ => Value::Null,
    };
    let error = match v
        .get("error")
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
    {
        Some(m) => json!(m.chars().take(VIBE_ERROR_CAP).collect::<String>()),
        None => Value::Null,
    };
    let usage = match v.get("usage").filter(|u| u.is_object()) {
        Some(u) => json!({
            "input": num(u.get("input_tokens")),
            "output": num(u.get("output_tokens")),
            "cachedInput": num(u.get("cached_input_tokens")),
        }),
        None => Value::Null,
    };
    Some(
        json!({
            "type": "gitwand/vibe-end",
            "outcome": outcome,
            "stopReason": text(v.get("stop_reason")),
            "error": error,
            "sessionId": text(v.get("session_id")),
            "usage": usage,
            "costUsd": num(v.get("cost_usd")),
            "steps": num(v.get("steps")),
        })
        .to_string(),
    )
}

/// The most of `export.json` the watcher reads.
const VIBE_EXPORT_CAP: u64 = 1024 * 1024;

/// Watches one Vibe turn: the session's id (GitWand named it; it is confirmed
/// when a line carries it), and, once the process is gone, the end line built
/// from `export.json` in the turn's private directory, which it removes.
pub(crate) struct VibeWatch {
    expected: String,
    seen: bool,
    out_dir: PathBuf,
}

impl VibeWatch {
    pub(crate) fn new(expected: String, out_dir: PathBuf) -> Self {
        VibeWatch {
            expected,
            seen: false,
            out_dir,
        }
    }
}

impl terminal::LineWatch for VibeWatch {
    fn line(&mut self, line: &str) -> terminal::WatchAction {
        // An over-cap line reaches the watcher as a truncated marker: it is
        // ignored, nothing here depends on one.
        if !self.seen && line.len() <= WATCH_LINE_CAP && line.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if v.get("sessionId").and_then(Value::as_str) == Some(self.expected.as_str()) {
                    self.seen = true;
                }
            }
        }
        terminal::WatchAction::None
    }

    fn thread_id(&self) -> Option<String> {
        self.seen.then(|| self.expected.clone())
    }

    fn finish(&mut self, _code: Option<i32>) -> Vec<String> {
        use std::io::Read;
        let path = self.out_dir.join("export.json");
        let text = std::fs::symlink_metadata(&path)
            .ok()
            .filter(|m| m.is_file() && m.len() <= VIBE_EXPORT_CAP)
            .and_then(|_| std::fs::File::open(&path).ok())
            .and_then(|f| {
                let mut s = String::new();
                f.take(VIBE_EXPORT_CAP + 1).read_to_string(&mut s).ok()?;
                (s.len() as u64 <= VIBE_EXPORT_CAP).then_some(s)
            });
        let _ = std::fs::remove_dir_all(&self.out_dir);
        text.and_then(|t| vibe_end_line(&t)).into_iter().collect()
    }
}

// ── The commands ──────────────────────────────────────────────────────────

/// The install sentence the terminal gives when `claude` is missing.
const INSTALL_SENTENCE: &str =
    "Binaire `claude` introuvable. Installez-le avec `npm install -g @anthropic-ai/claude-code`.";

/// The terminal's own sentence for a missing `codex` (`terminal.rs`), kept
/// verbatim: one source per CLI.
const CODEX_INSTALL_SENTENCE: &str =
    "Binaire `codex` introuvable. Installez-le avec `npm install -g @openai/codex`.";

/// The terminal's own sentence for a missing `vibe` (`terminal.rs`).
const VIBE_INSTALL_SENTENCE: &str =
    "Binaire `vibe` introuvable. Installez-le avec `curl -LsSf https://mistral.ai/vibe/install.sh | bash`.";

/// The terminal's own sentence for a missing `opencode` (`terminal.rs`).
const OPENCODE_INSTALL_SENTENCE: &str =
    "Binaire `opencode` introuvable. Installez-le avec `npm install -g opencode-ai` ou via `curl -fsSL https://opencode.ai/install | bash`.";

pub(crate) struct StartSpec {
    /// The page that asked (`terminal::PipeSpec::page`).
    pub page: Option<Page>,
    pub binary: String,
    pub task_path: String,
    /// `task_path` as the page spelled it (`terminal::SpawnSpec::shown`).
    pub shown: Option<String>,
    /// As in `terminal::PipeSpec`.
    pub identity: Option<CommitIdentity>,
    pub agent: RunAgent,
    pub prompt: String,
    pub level: RunLevel,
    /// For Codex, `max_turns` is the step limit.
    pub limits: RunLimits,
    pub resume: Option<String>,
    /// `terminal::agent_args`' result: the per-launch hooks file (Claude only).
    pub settings: Vec<String>,
    /// How the CLI is logged in, written once in the stream (`gitwand/agent`)
    /// by the agents that do not report it themselves (Vibe).
    pub login: LoginKind,
}

/// The cwd a run may use: `safe_repo_path(task_path, ".")`, a directory, and a
/// linked worktree (never the main checkout).
///
/// The task's repository is not needed: a task worktree may live outside the
/// repository folder, where `safe_repo_path(repo, task)` would refuse it.
pub(crate) fn run_cwd(task_path: &str) -> Result<PathBuf, String> {
    let cwd = safe_repo_path(task_path, ".").map_err(|e| format!("invalid task path: {e}"))?;
    if !cwd.is_dir() {
        return Err("The task path is not a directory.".to_string());
    }
    const OWN: &str = "Background runs work in a task's own worktree, not in the main checkout.";
    let out = crate::git::git_cmd()
        .args(["rev-parse", "--path-format=absolute", "--git-dir"])
        .current_dir(&cwd)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if !out.status.success() {
        return Err(OWN.to_string());
    }
    let git_dir = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim().to_string());
    let common = crate::worktree::record::common_dir(&cwd).map_err(|_| OWN.to_string())?;
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    if canon(&git_dir) == canon(&common) {
        return Err(OWN.to_string());
    }
    Ok(cwd)
}

/// The environment of a run's process: the user's own, without the Anthropic
/// keys that would bypass the subscription login (Claude, Codex, Vibe; not
/// OpenCode, for which they are an ordinary provider credential). Claude also
/// gets the hook variables; Codex, Vibe and OpenCode get none (no GitWand
/// hooks for them). Codex's own `OPENAI_API_KEY` / `CODEX_*` are left as the
/// terminal leaves them. OpenCode's own variables are set by
/// `opencode_run::apply_opencode_env`.
pub(crate) fn run_command(
    agent: RunAgent,
    binary: &str,
    id: u64,
    args: &[String],
) -> std::process::Command {
    let mut cmd = hidden_cmd(binary);
    if agent != RunAgent::Opencode {
        for var in CLAUDE_AUTH_OVERRIDE_ENV {
            cmd.env_remove(var);
        }
    }
    if agent == RunAgent::Claude {
        for (k, v) in super::agent_hooks::hook_env(id) {
            cmd.env(k, v);
        }
    }
    cmd.args(args);
    cmd
}

/// The sentences of a failed capability check.
fn floor_refusal(agent: RunAgent, floor: Option<bool>) -> Option<String> {
    match (agent, floor) {
        (_, Some(true)) => None,
        (RunAgent::Claude, Some(false)) => Some(
            "This Claude Code is too old for background runs. Update it (`claude update`) and try again."
                .to_string(),
        ),
        (RunAgent::Claude, None) => {
            Some("GitWand could not check this Claude Code (`claude --help` failed).".to_string())
        }
        (RunAgent::Codex, Some(false)) => Some(
            "Update Codex to run it in the background (`codex update`, or your package manager)."
                .to_string(),
        ),
        (RunAgent::Codex, None) => {
            Some("GitWand could not check this Codex (`codex exec --help` failed).".to_string())
        }
        (RunAgent::Vibe, Some(false)) => {
            Some("Update Vibe to run it in the background (`uv tool upgrade mistral-vibe`).".to_string())
        }
        (RunAgent::Vibe, None) => {
            Some("GitWand could not check this Vibe (`vibe --help` failed).".to_string())
        }
        (RunAgent::Opencode, Some(false)) => {
            Some("Update OpenCode to run it in the background (`opencode upgrade`).".to_string())
        }
        (RunAgent::Opencode, None) => Some(
            "GitWand could not check this OpenCode (`opencode --version` failed).".to_string(),
        ),
    }
}

/// Testable core of `run_start`: the binary is given, and `floor` is the
/// capability check (`Some(true)` = the CLI has every flag a run needs).
pub(crate) fn start_run(
    spec: StartSpec,
    floor: &dyn Fn(&str) -> Option<bool>,
    sink: EventSink,
) -> Result<u64, String> {
    start_run_opts(spec, floor, sink, OcOptions::production())
}

/// `start_run`, with the OpenCode driver's hub and timeouts given (tests).
pub(crate) fn start_run_opts(
    spec: StartSpec,
    floor: &dyn Fn(&str) -> Option<bool>,
    sink: EventSink,
    oc: OcOptions,
) -> Result<u64, String> {
    if spec.agent == RunAgent::Opencode {
        check_agent_limits(
            RunAgent::Opencode,
            spec.limits.max_turns,
            spec.limits.max_budget_usd,
        )?;
    }
    if spec.agent == RunAgent::Codex {
        if let Some(why) = codex_platform_refusal(cfg!(windows)) {
            return Err(why.to_string());
        }
    }
    let cwd = run_cwd(&spec.task_path)?;
    if let Some(refusal) = floor_refusal(spec.agent, floor(&spec.binary)) {
        return Err(refusal);
    }
    let id = terminal::next_session_id();
    match spec.agent {
        RunAgent::Claude => {
            let args = claude_run_args(
                spec.level,
                &spec.limits,
                spec.resume.as_deref(),
                &spec.settings,
            );
            let cmd = run_command(RunAgent::Claude, &spec.binary, id, &args);
            terminal::spawn_pipe_session(
                PipeSpec {
                    page: spec.page.clone(),
                    id,
                    cwd,
                    shown: spec.shown.clone(),
                    identity: spec.identity.clone(),
                    kind: RunAgent::Claude.kind().to_string(),
                    cmd,
                    // The prompt goes on stdin only, never in argv.
                    first_stdin: Some(user_message_line(&spec.prompt)),
                    preamble: None,
                    stdin_mode: terminal::StdinMode::KeepOpen,
                    watch: None,
                    turns: None,
                    stdout_private: false,
                },
                sink,
            )?;
        }
        RunAgent::Codex => {
            let max_steps = spec.limits.max_turns;
            let level = spec.level;
            let binary = spec.binary.clone();
            let args = codex_run_args(level, spec.resume.as_deref());
            let cmd = run_command(RunAgent::Codex, &spec.binary, id, &args);
            // Each later turn is `exec resume` on the thread Rust holds.
            let next: Arc<dyn Fn(&str) -> std::process::Command + Send + Sync> =
                Arc::new(move |thread: &str| {
                    run_command(
                        RunAgent::Codex,
                        &binary,
                        id,
                        &codex_run_args(level, Some(thread)),
                    )
                });
            let watch: Arc<dyn Fn(Option<String>) -> Box<dyn terminal::LineWatch> + Send + Sync> =
                Arc::new(move |known| Box::new(CodexWatch::new(max_steps, known)));
            terminal::spawn_pipe_session(
                PipeSpec {
                    page: spec.page.clone(),
                    id,
                    cwd,
                    shown: spec.shown.clone(),
                    identity: spec.identity.clone(),
                    kind: RunAgent::Codex.kind().to_string(),
                    cmd,
                    // The prompt is plain text on stdin, then EOF; never in argv.
                    first_stdin: Some(spec.prompt.clone()),
                    // Codex does not echo its prompt: put it in the stream.
                    preamble: Some(user_echo_line(&spec.prompt)),
                    stdin_mode: terminal::StdinMode::CloseAfterFirst,
                    watch: Some(watch(spec.resume.clone())),
                    turns: Some(terminal::PerTurn::new(spec.resume.clone(), next, watch)),
                    stdout_private: false,
                },
                sink,
            )?;
        }
        RunAgent::Vibe => {
            if let Some(r) = spec.resume.as_deref() {
                check_agent_session_id(RunAgent::Vibe, r)?;
            }
            let (cmd, first_watch, turns) = vibe_turns(id, &spec)?;
            terminal::spawn_pipe_session(
                PipeSpec {
                    page: spec.page.clone(),
                    id,
                    cwd,
                    shown: spec.shown.clone(),
                    identity: spec.identity.clone(),
                    kind: RunAgent::Vibe.kind().to_string(),
                    cmd,
                    // The prompt goes on stdin, then EOF; never in argv.
                    first_stdin: Some(spec.prompt.clone()),
                    // Vibe echoes the instruction as a user entry; the login
                    // kind is the only line GitWand adds.
                    preamble: Some(agent_login_line(spec.login)),
                    stdin_mode: terminal::StdinMode::CloseAfterFirst,
                    watch: Some(first_watch),
                    turns: Some(turns),
                    stdout_private: false,
                },
                sink,
            )?;
        }
        RunAgent::Opencode => opencode_run::start_opencode(id, cwd, spec, sink, oc)?,
    }
    Ok(id)
}

/// What a Vibe run needs: the first turn's command and watcher, and the
/// per-turn driver for the next ones. A private run directory holds one
/// subdirectory per turn (Vibe's `--output-dir`); the closures own the
/// directory, so it goes with the session handle.
fn vibe_turns(
    id: u64,
    spec: &StartSpec,
) -> Result<
    (
        std::process::Command,
        Box<dyn terminal::LineWatch>,
        terminal::PerTurn,
    ),
    String,
> {
    use std::sync::atomic::{AtomicU32, Ordering};
    let run_dir = Arc::new(AiRunDir::create(&ai_runs_base()?, false)?);
    let counter = Arc::new(AtomicU32::new(0));
    // The turn directory is made here and read by the watcher built just after.
    let current = Arc::new(Mutex::new(PathBuf::new()));
    let new_turn_dir = {
        let (run_dir, counter, current) = (
            Arc::clone(&run_dir),
            Arc::clone(&counter),
            Arc::clone(&current),
        );
        move || -> PathBuf {
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            let dir = run_dir.path().join(format!("turn-{n}"));
            // Vibe makes the directory when it can; a failure here shows as
            // a turn without an end line.
            let _ = std::fs::create_dir(&dir);
            *current.lock().unwrap_or_else(|e| e.into_inner()) = dir.clone();
            dir
        }
    };
    let uuid = spec
        .resume
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (level, limits, binary) = (spec.level, spec.limits.clone(), spec.binary.clone());
    let first_dir = new_turn_dir();
    let session = match spec.resume.as_deref() {
        Some(r) => VibeSession::Resume(r),
        None => VibeSession::New(&uuid),
    };
    let cmd = run_command(
        RunAgent::Vibe,
        &binary,
        id,
        &vibe_run_args(level, &limits, session, &first_dir),
    );
    let first_watch: Box<dyn terminal::LineWatch> =
        Box::new(VibeWatch::new(uuid.clone(), first_dir));
    let next: Arc<dyn Fn(&str) -> std::process::Command + Send + Sync> = {
        let run_dir = Arc::clone(&run_dir);
        Arc::new(move |thread: &str| {
            let _keep = &run_dir;
            let dir = new_turn_dir();
            run_command(
                RunAgent::Vibe,
                &binary,
                id,
                &vibe_run_args(level, &limits, VibeSession::Resume(thread), &dir),
            )
        })
    };
    let watch: Arc<dyn Fn(Option<String>) -> Box<dyn terminal::LineWatch> + Send + Sync> = {
        let (uuid, current) = (uuid.clone(), Arc::clone(&current));
        Arc::new(move |_known| {
            let dir = current.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Box::new(VibeWatch::new(uuid.clone(), dir))
        })
    };
    Ok((
        cmd,
        first_watch,
        terminal::PerTurn::new(spec.resume.clone(), next, watch),
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunAgentInfo {
    installed: bool,
    supported: bool,
    login: LoginKind,
    /// Codex runs are refused on this platform (Windows).
    platform_refused: bool,
}

fn claude_floor(binary: &str) -> Option<bool> {
    help_mentions(binary, AiCli::Claude, &["--help"], &CLAUDE_RUN_FLAGS)
}

fn vibe_floor(binary: &str) -> Option<bool> {
    help_mentions(binary, AiCli::Vibe, &["--help"], &VIBE_RUN_FLAGS)
}

/// OpenCode 2 or later (`opencode --version`, 10 s), whose `serve --help`
/// lists the loopback flags. `None` when the version could not be read.
fn opencode_floor(binary: &str) -> Option<bool> {
    let mut cmd = ai_cmd(binary, AiCli::Opencode);
    cmd.arg("--version");
    let major = opencode_run::parse_opencode_major(&stdout_within(cmd, Duration::from_secs(10))?)?;
    if major < 2 {
        return Some(false);
    }
    help_mentions(
        binary,
        AiCli::Opencode,
        &["serve", "--help"],
        &opencode_run::OPENCODE_SERVE_FLAGS,
    )
}

/// Both probes of the Codex floor: `exec` and `exec resume`.
fn codex_floor(binary: &str) -> Option<bool> {
    let exec = help_mentions(binary, AiCli::Codex, &["exec", "--help"], &CODEX_EXEC_FLAGS);
    let resume = help_mentions(
        binary,
        AiCli::Codex,
        &["exec", "resume", "--help"],
        &CODEX_RESUME_FLAGS,
    );
    match (exec, resume) {
        (Some(true), Some(true)) => Some(true),
        (Some(false), _) | (_, Some(false)) => Some(false),
        _ => None,
    }
}

/// Vibe's login, read from its own files and environment (no process): the
/// `auth_mechanism.json` of `$VIBE_HOME` (`~/.vibe` by default), 64 KiB at most.
fn vibe_login() -> LoginKind {
    let home = std::env::var_os("VIBE_HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".vibe")));
    vibe_login_in(home, std::env::var("VIBE_AUTH_MECHANISM").ok())
}

/// `vibe_login` for a given Vibe home and `VIBE_AUTH_MECHANISM` value.
fn vibe_login_in(home: Option<PathBuf>, env: Option<String>) -> LoginKind {
    use std::io::Read;
    let file = home.and_then(|h| {
        let path = h.join("auth_mechanism.json");
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() > 64 * 1024 {
            return None;
        }
        let mut s = String::new();
        std::fs::File::open(&path)
            .ok()?
            .take(64 * 1024)
            .read_to_string(&mut s)
            .ok()?;
        Some(s)
    });
    parse_vibe_auth(file.as_deref(), env.as_deref())
}

/// How the CLI is logged in, with the run's environment, 10 s at most, cached
/// 5 minutes per binary identity and agent. Only the kind leaves this
/// function: Claude's `authMethod` and `apiProvider`, or the words of
/// `codex login status` (whose text may hold a masked key, and is dropped).
/// Vibe is read from its files, no process is spawned.
fn login_kind(agent: RunAgent, binary: &str) -> LoginKind {
    type Key = (RunAgent, (String, u64, Option<std::time::SystemTime>));
    static CACHE: Mutex<Vec<(Key, LoginKind, Instant)>> = Mutex::new(Vec::new());
    const TTL: Duration = Duration::from_secs(5 * 60);
    let key: Key = (agent, binary_identity(binary));
    {
        let mut c = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        c.retain(|(_, _, at)| at.elapsed() < TTL);
        if let Some((_, kind, _)) = c.iter().find(|(k, _, _)| *k == key) {
            return *kind;
        }
    }
    let kind = match agent {
        RunAgent::Claude => {
            let mut cmd = run_command(
                agent,
                binary,
                0,
                &["auth".into(), "status".into(), "--json".into()],
            );
            // No session variables: this is a probe, not a run.
            for (k, _) in super::agent_hooks::hook_env(0) {
                cmd.env_remove(k);
            }
            stdout_within(cmd, Duration::from_secs(10))
                .map(|out| parse_auth_status(&out))
                .unwrap_or(LoginKind::Unknown)
        }
        RunAgent::Codex => {
            let cmd = run_command(agent, binary, 0, &["login".into(), "status".into()]);
            // It prints on stderr.
            output_within(cmd, Duration::from_secs(10), true)
                .map(|out| parse_codex_login(&out))
                .unwrap_or(LoginKind::Unknown)
        }
        RunAgent::Vibe => vibe_login(),
        RunAgent::Opencode => LoginKind::Unknown,
    };
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push((key, kind, Instant::now()));
    kind
}

/// `run_agent_info` for a resolved binary (`None`: not installed).
fn agent_info(agent: RunAgent, binary: Option<String>) -> RunAgentInfo {
    let platform_refused =
        agent == RunAgent::Codex && codex_platform_refusal(cfg!(windows)).is_some();
    let Some(binary) = binary else {
        return RunAgentInfo {
            installed: false,
            supported: false,
            login: LoginKind::Unknown,
            platform_refused,
        };
    };
    if platform_refused {
        return RunAgentInfo {
            installed: true,
            supported: false,
            login: LoginKind::Unknown,
            platform_refused,
        };
    }
    let floor = match agent {
        RunAgent::Claude => claude_floor(&binary),
        RunAgent::Codex => codex_floor(&binary),
        RunAgent::Vibe => vibe_floor(&binary),
        RunAgent::Opencode => opencode_floor(&binary),
    };
    RunAgentInfo {
        installed: true,
        supported: floor == Some(true),
        login: login_kind(agent, &binary),
        platform_refused,
    }
}

/// Whether the agent is installed, new enough, and how it is logged in.
#[tauri::command]
pub(crate) async fn run_agent_info(agent: String) -> Result<RunAgentInfo, String> {
    let agent = parse_agent(&agent)?;
    tauri::async_runtime::spawn_blocking(move || {
        let binary = match agent {
            RunAgent::Claude => resolve_claude_binary(),
            RunAgent::Codex => resolve_codex_binary(),
            RunAgent::Vibe => resolve_vibe_binary(),
            RunAgent::Opencode => resolve_opencode_binary(),
        };
        agent_info(agent, binary)
    })
    .await
    .map_err(|e| format!("run_agent_info failed: {e}"))
}

/// Starts a background run in a task's worktree. Every value is checked
/// here; the instruction travels on stdin.
/// The agent's binary, its settings arguments and its version floor check.
type AgentLaunch = (String, Vec<String>, fn(&str) -> Option<bool>);

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_start(
    page: Page,
    task_path: RepoDir,
    agent: String,
    prompt: String,
    level: String,
    max_turns: u32,
    max_budget_usd: Option<f64>,
    resume: Option<String>,
    identity: Option<CommitIdentity>,
    on_output: Channel<TerminalEvent>,
) -> Result<u64, String> {
    let agent = parse_agent(&agent)?;
    if agent == RunAgent::Codex {
        if let Some(why) = codex_platform_refusal(cfg!(windows)) {
            return Err(why.to_string());
        }
    }
    let level = parse_level(&level)?;
    let limits = check_agent_limits(agent, max_turns, max_budget_usd)?;
    let prompt = check_message(&prompt)?;
    if let Some(r) = resume.as_deref() {
        check_agent_session_id(agent, r)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (binary, settings, floor): AgentLaunch = match agent {
            RunAgent::Claude => (
                resolve_claude_binary().ok_or_else(|| INSTALL_SENTENCE.to_string())?,
                terminal::agent_args(
                    "claude",
                    super::claude_hooks::global_hooks_current(),
                    super::claude_hooks::launch_settings_path().as_deref(),
                ),
                claude_floor,
            ),
            RunAgent::Codex => (
                resolve_codex_binary().ok_or_else(|| CODEX_INSTALL_SENTENCE.to_string())?,
                Vec::new(),
                codex_floor,
            ),
            RunAgent::Vibe => (
                resolve_vibe_binary().ok_or_else(|| VIBE_INSTALL_SENTENCE.to_string())?,
                Vec::new(),
                vibe_floor,
            ),
            RunAgent::Opencode => (
                resolve_opencode_binary().ok_or_else(|| OPENCODE_INSTALL_SENTENCE.to_string())?,
                Vec::new(),
                opencode_floor,
            ),
        };
        let login = login_kind(agent, &binary);
        start_run(
            StartSpec {
                page: Some(page),
                binary,
                task_path: task_path.as_str().to_string(),
                shown: Some(task_path.given().to_string()),
                identity,
                agent,
                prompt,
                level,
                limits,
                resume,
                settings,
                login,
            },
            &floor,
            Box::new(move |event| on_output.send(event).is_ok()),
        )
    })
    .await
    .map_err(|e| format!("run_start failed: {e}"))?
}

/// A follow-up. A Claude run takes one stream-json user message on its
/// stdin; a Codex or Vibe run starts its next process on the same thread; an
/// OpenCode run gets another prompt on its server. OpenCode comes first: its
/// server is a pipe session whose stdin must never receive a line.
pub(crate) fn send_follow_up(id: u64, text: &str) -> Result<(), String> {
    let text = check_message(text)?;
    if let Some(sent) = opencode_run::opencode_follow_up(id, &text) {
        return sent;
    }
    if terminal::session_kind(id).as_deref() == Some(RunAgent::Opencode.kind()) {
        return Err("The run has ended.".to_string());
    }
    if terminal::is_per_turn(id) {
        // Vibe puts the instruction in the stream itself (a user entry).
        let echo = if terminal::session_kind(id).as_deref() == Some(RunAgent::Vibe.kind()) {
            String::new()
        } else {
            user_echo_line(&text)
        };
        terminal::start_next_turn(id, echo, text)
    } else {
        terminal::write_pipe_stdin(id, &user_message_line(&text))
    }
}

/// A follow-up (see `send_follow_up`). Async because a Codex run may wait up
/// to 3 s for its turn to end: that never blocks the event loop.
#[tauri::command]
pub(crate) async fn run_send(id: u64, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || send_follow_up(id, &text))
        .await
        .map_err(|e| format!("run_send failed: {e}"))?
}

/// Stops the run's whole process tree and keeps its record, so the exit
/// reaches the tab. An OpenCode run is first told to interrupt its turn (1 s,
/// best effort, off the event loop), so OpenCode records it as interrupted.
#[tauri::command]
pub(crate) async fn run_stop(id: u64) -> Result<(), String> {
    if opencode_run::is_opencode_run(id) {
        tauri::async_runtime::spawn_blocking(move || opencode_run::stop_opencode(id))
            .await
            .map_err(|e| format!("run_stop failed: {e}"))?;
    }
    terminal::stop_session(id).await
}

/// Parity entry (`parity-probe runs`): the pure parts, compared with
/// `dev-runs.mjs`.
pub(crate) fn parity(action: &str, args: Value) -> Result<Value, String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    match action {
        "claude-args" => {
            let level = parse_level(s("level").ok_or("missing level")?)?;
            let limits = check_limits(
                args.get("maxTurns")
                    .and_then(Value::as_u64)
                    .ok_or("missing maxTurns")? as u32,
                args.get("maxBudgetUsd").and_then(Value::as_f64),
            )?;
            let settings: Vec<String> = args
                .get("settings")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "args": claude_run_args(level, &limits, s("resume"), &settings) }))
        }
        "user-message" => {
            Ok(json!({ "line": user_message_line(s("text").ok_or("missing text")?) }))
        }
        "auth-kind" => Ok(json!({ "login": parse_auth_status(s("json").ok_or("missing json")?) })),
        "codex-args" => {
            let level = parse_level(s("level").ok_or("missing level")?)?;
            Ok(json!({ "args": codex_run_args(level, s("resume")) }))
        }
        "codex-login" => {
            Ok(json!({ "login": parse_codex_login(s("text").ok_or("missing text")?) }))
        }
        "user-echo" => Ok(json!({ "line": user_echo_line(s("text").ok_or("missing text")?) })),
        "codex-watch" => {
            let max = args
                .get("maxSteps")
                .and_then(Value::as_u64)
                .ok_or("missing maxSteps")? as u32;
            let lines = args
                .get("lines")
                .and_then(Value::as_array)
                .ok_or("missing lines")?;
            let mut w = CodexWatch::new(max, None);
            let mut stops = Vec::new();
            for (i, l) in lines.iter().enumerate() {
                let l = l.as_str().ok_or("lines must be strings")?;
                if let terminal::WatchAction::StopTurn { .. } = terminal::LineWatch::line(&mut w, l)
                {
                    stops.push(i);
                }
            }
            Ok(json!({ "threadId": terminal::LineWatch::thread_id(&w), "stops": stops }))
        }
        "vibe-args" => {
            let level = parse_level(s("level").ok_or("missing level")?)?;
            let limits = check_limits(
                args.get("maxTurns")
                    .and_then(Value::as_u64)
                    .ok_or("missing maxTurns")? as u32,
                args.get("maxBudgetUsd").and_then(Value::as_f64),
            )?;
            let session = args.get("session").ok_or("missing session")?;
            let session = match (
                session.get("new").and_then(Value::as_str),
                session.get("resume").and_then(Value::as_str),
            ) {
                (Some(u), None) => VibeSession::New(u),
                (None, Some(u)) => VibeSession::Resume(u),
                _ => return Err("session needs `new` or `resume`".to_string()),
            };
            let out = s("outDir").ok_or("missing outDir")?;
            Ok(json!({ "args": vibe_run_args(level, &limits, session, Path::new(out)) }))
        }
        "vibe-auth" => Ok(json!({ "login": parse_vibe_auth(s("file"), s("env")) })),
        "agent-session-id" => {
            let agent = parse_agent(s("agent").ok_or("missing agent")?)?;
            let id = s("id").ok_or("missing id")?;
            Ok(json!({ "ok": check_agent_session_id(agent, id).is_ok() }))
        }
        "vibe-end" => Ok(json!({ "line": vibe_end_line(s("export").ok_or("missing export")?) })),
        "agent-login" => {
            let login = match s("login").ok_or("missing login")? {
                "subscription" => LoginKind::Subscription,
                "apiKey" => LoginKind::ApiKey,
                "unknown" => LoginKind::Unknown,
                other => return Err(format!("unknown login: {other}")),
            };
            Ok(json!({ "line": agent_login_line(login) }))
        }
        "vibe-watch" => {
            let expected = s("expected").ok_or("missing expected")?;
            let lines = args
                .get("lines")
                .and_then(Value::as_array)
                .ok_or("missing lines")?;
            let mut w = VibeWatch::new(expected.to_string(), PathBuf::from("/nowhere"));
            for l in lines {
                terminal::LineWatch::line(&mut w, l.as_str().ok_or("lines must be strings")?);
            }
            Ok(json!({ "threadId": terminal::LineWatch::thread_id(&w) }))
        }
        action if action.starts_with("opencode-") => opencode_run::parity(action, &args),
        "push-block-env" | "inherited-config" | "git-version" | "apply-push-block"
        | "push-shim" | "push-mirror" => super::run_push_block::parity(action, &args),
        guard if guard.starts_with("guard-") => {
            super::guardrails::parity(&guard["guard-".len()..], &args)
        }
        other => Err(format!("unknown action: {other}")),
    }
}

#[cfg(test)]
pub(crate) mod tests {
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

    // ── Codex ─────────────────────────────────────────────────────────────

    #[test]
    fn codex_write_args() {
        assert_eq!(
            codex_run_args(RunLevel::Write, None),
            v(&[
                "exec",
                "--json",
                "--sandbox",
                "workspace-write",
                "-c",
                "approval_policy=\"never\"",
                "-c",
                "sandbox_workspace_write.writable_roots=[]",
                "-"
            ])
        );
    }

    #[test]
    fn codex_read_args() {
        assert_eq!(
            codex_run_args(RunLevel::Read, None),
            v(&[
                "exec",
                "--json",
                "--sandbox",
                "read-only",
                "-c",
                "approval_policy=\"never\"",
                "-"
            ])
        );
    }

    #[test]
    fn codex_resume_write_args() {
        assert_eq!(
            codex_run_args(RunLevel::Write, Some("0b1f2c3d-4e5f")),
            v(&[
                "exec",
                "resume",
                "--json",
                "-c",
                "approval_policy=\"never\"",
                "-c",
                "sandbox_mode=\"workspace-write\"",
                "-c",
                "sandbox_workspace_write.writable_roots=[]",
                "0b1f2c3d-4e5f",
                "-"
            ])
        );
    }

    #[test]
    fn codex_resume_read_args() {
        assert_eq!(
            codex_run_args(RunLevel::Read, Some("0b1f2c3d-4e5f")),
            v(&[
                "exec",
                "resume",
                "--json",
                "-c",
                "approval_policy=\"never\"",
                "-c",
                "sandbox_mode=\"read-only\"",
                "0b1f2c3d-4e5f",
                "-"
            ])
        );
    }

    #[test]
    fn codex_args_never_bypass() {
        for level in [RunLevel::Read, RunLevel::Write] {
            for resume in [None, Some("0b1f2c3d-4e5f")] {
                let a = codex_run_args(level, resume);
                for bad in [
                    "dangerously",
                    "--ephemeral",
                    "--trust",
                    "--ask-for-approval",
                    "danger-full-access",
                    "--ignore-user-config",
                ] {
                    assert!(!a.iter().any(|x| x.contains(bad)), "{bad} in {a:?}");
                }
                assert_eq!(a.last().map(String::as_str), Some("-"));
                assert!(a.iter().any(|x| x == "approval_policy=\"never\""));
            }
        }
    }

    #[test]
    fn codex_resume_id_is_before_the_dash() {
        for level in [RunLevel::Read, RunLevel::Write] {
            let a = codex_run_args(level, Some("0b1f2c3d-4e5f"));
            assert_eq!(a[a.len() - 2], "0b1f2c3d-4e5f");
        }
    }

    #[test]
    fn parse_agent_codex() {
        assert_eq!(parse_agent("codex"), Ok(RunAgent::Codex));
        assert_eq!(RunAgent::Codex.kind(), "run:codex");
        assert_eq!(RunAgent::Claude.kind(), "run:claude");
        assert_eq!(
            parse_agent("x"),
            Err("This agent cannot run in the background yet.".to_string())
        );
    }

    #[test]
    fn codex_refuses_a_budget() {
        assert_eq!(
            check_agent_limits(RunAgent::Codex, 30, Some(2.0)),
            Err("Codex takes no dollar limit.".to_string())
        );
        assert!(check_agent_limits(RunAgent::Codex, 30, None).is_ok());
        assert!(check_agent_limits(RunAgent::Claude, 30, Some(2.0)).is_ok());
        assert!(check_agent_limits(RunAgent::Codex, 0, None).is_err());
    }

    #[test]
    fn codex_is_refused_on_windows_only() {
        let why = codex_platform_refusal(true).unwrap();
        assert!(why.contains("Windows"));
        assert_eq!(codex_platform_refusal(false), None);
        #[cfg(windows)]
        assert!(codex_platform_refusal(cfg!(windows)).is_some());
    }

    #[test]
    fn codex_login_kind() {
        assert_eq!(
            parse_codex_login("Logged in using ChatGPT"),
            LoginKind::Subscription
        );
        assert_eq!(
            parse_codex_login("Logged in using an API key - sk-***abcd"),
            LoginKind::ApiKey
        );
        assert_eq!(parse_codex_login("Not logged in"), LoginKind::Unknown);
        assert_eq!(parse_codex_login(""), LoginKind::Unknown);
    }

    #[test]
    fn user_echo_is_one_capped_json_line() {
        let line = user_echo_line("a\n\"b\"\u{0}c");
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let parsed: Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed, json!({"type":"gitwand/user","text":"a\n\"b\"c"}));
        let big = user_echo_line(&"x".repeat(70 * 1024));
        let parsed: Value = serde_json::from_str(big.trim_end()).unwrap();
        let text = parsed["text"].as_str().unwrap();
        assert_eq!(text.len(), 64 * 1024 + '…'.len_utf8());
        assert!(text.ends_with('…'));
    }

    fn watch_line(w: &mut CodexWatch, line: &str) -> terminal::WatchAction {
        terminal::LineWatch::line(w, line)
    }

    const THREAD_LINE: &str =
        r#"{"type":"thread.started","thread_id":"01a28976-d710-71a3-9592-d3a6a54d2b54"}"#;

    #[test]
    fn watch_takes_the_thread_id() {
        let mut w = CodexWatch::new(30, None);
        assert_eq!(terminal::LineWatch::thread_id(&w), None);
        watch_line(&mut w, THREAD_LINE);
        assert_eq!(
            terminal::LineWatch::thread_id(&w).as_deref(),
            Some("01a28976-d710-71a3-9592-d3a6a54d2b54")
        );
        // the first one only
        watch_line(
            &mut w,
            r#"{"type":"thread.started","thread_id":"ffffffff-0000"}"#,
        );
        assert_eq!(
            terminal::LineWatch::thread_id(&w).as_deref(),
            Some("01a28976-d710-71a3-9592-d3a6a54d2b54")
        );
    }

    #[test]
    fn watch_ignores_a_flag_shaped_id() {
        for bad in ["--settings", "a b", "-abcdef12"] {
            let mut w = CodexWatch::new(30, None);
            watch_line(
                &mut w,
                &format!(r#"{{"type":"thread.started","thread_id":"{bad}"}}"#),
            );
            assert_eq!(terminal::LineWatch::thread_id(&w), None, "{bad}");
        }
    }

    fn item(kind: &str, what: &str) -> String {
        format!(r#"{{"type":"item.{kind}","item":{{"id":"i","type":"{what}"}}}}"#)
    }

    #[test]
    fn watch_stops_at_the_step_after_the_limit() {
        let mut w = CodexWatch::new(2, None);
        for _ in 0..2 {
            assert_eq!(
                watch_line(&mut w, &item("started", "command_execution")),
                terminal::WatchAction::None
            );
            assert_eq!(
                watch_line(&mut w, &item("completed", "command_execution")),
                terminal::WatchAction::None
            );
        }
        assert_eq!(
            watch_line(&mut w, &item("started", "command_execution")),
            terminal::WatchAction::StopTurn {
                marker: "{\"type\":\"gitwand/limit\",\"limit\":\"steps\",\"max\":2}\n".into()
            }
        );
        // once
        assert_eq!(
            watch_line(&mut w, &item("started", "file_change")),
            terminal::WatchAction::None
        );
    }

    #[test]
    fn watch_counts_every_step_type_and_no_message() {
        for kind in ["file_change", "mcp_tool_call", "web_search"] {
            let mut w = CodexWatch::new(1, None);
            watch_line(&mut w, &item("completed", kind));
            assert!(
                matches!(
                    watch_line(&mut w, &item("started", kind)),
                    terminal::WatchAction::StopTurn { .. }
                ),
                "{kind}"
            );
        }
        let mut w = CodexWatch::new(1, None);
        for _ in 0..5 {
            assert_eq!(
                watch_line(&mut w, &item("completed", "agent_message")),
                terminal::WatchAction::None
            );
            assert_eq!(
                watch_line(&mut w, &item("started", "agent_message")),
                terminal::WatchAction::None
            );
        }
    }

    #[test]
    fn watch_does_not_parse_a_long_line() {
        let mut w = CodexWatch::new(30, None);
        let pad = "x".repeat(70 * 1024);
        watch_line(
            &mut w,
            &format!(
                r#"{{"type":"thread.started","thread_id":"01a28976-d710-71a3-9592-d3a6a54d2b54","pad":"{pad}"}}"#
            ),
        );
        assert_eq!(terminal::LineWatch::thread_id(&w), None);
    }

    #[test]
    fn watch_keeps_a_known_thread() {
        let w = CodexWatch::new(30, Some("abcd1234-ef".into()));
        assert_eq!(
            terminal::LineWatch::thread_id(&w).as_deref(),
            Some("abcd1234-ef")
        );
    }

    // ── commands, on real repositories ────────────────────────────────────

    // ── Vibe and OpenCode (slice 4) ────────────────────────────────────────

    const VIBE_U: &str = "00000000-0000-4000-8000-000000000001";
    const VIBE_OTHER_U: &str = "00000000-0000-4000-8000-000000000002";
    /// The first line of the spike's capture (trimmed: session id fixed, no user names).
    const SPIKE_FIRST_LINE: &str = r#"{"id":"message-5c4a7d2158dc40e967605add","sessionId":"00000000-0000-4000-8000-000000000001","turnId":"turn-9bef2dc305cb1d0280d55f35183eff23","inputEntryId":null,"createdAt":1797602627103,"updatedAt":1797602627103,"generationStatus":"completed","relatedEntryId":null,"type":"message","role":"user","content":[{"type":"text","text":"Lis le fichier hello.txt, puis crée world.txt contenant le même texte. Réponds en une phrase."}],"source":"turn_start","userDisplayContent":null,"outcome":null}"#;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gitwand-vibe-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn vibe_login_reads_the_vibe_home() {
        let home = scratch("login");
        let file = home.join("auth_mechanism.json");
        // missing file: unknown
        assert_eq!(vibe_login_in(Some(home.clone()), None), LoginKind::Unknown);
        std::fs::write(&file, r#"{"version":1,"mechanism":"oidc"}"#).unwrap();
        assert_eq!(
            vibe_login_in(Some(home.clone()), None),
            LoginKind::Subscription
        );
        assert_eq!(
            vibe_login_in(Some(home.clone()), Some("api_key".into())),
            LoginKind::ApiKey
        );
        std::fs::write(&file, r#"{"mechanism":"api_key"}"#).unwrap();
        assert_eq!(vibe_login_in(Some(home.clone()), None), LoginKind::ApiKey);
        // over 64 KiB: not read
        let big = format!(
            r#"{{"mechanism":"oidc","pad":"{}"}}"#,
            "x".repeat(64 * 1024)
        );
        std::fs::write(&file, big).unwrap();
        assert_eq!(vibe_login_in(Some(home.clone()), None), LoginKind::Unknown);
        // a directory by that name: not read
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert_eq!(vibe_login_in(Some(home.clone()), None), LoginKind::Unknown);
        // no home at all
        assert_eq!(vibe_login_in(None, None), LoginKind::Unknown);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn vibe_args_vectors() {
        let d = Path::new("/D");
        assert_eq!(
            vibe_run_args(RunLevel::Write, &lim(None), VibeSession::New(VIBE_U), d),
            v(&[
                "--output",
                "streaming",
                "--approval-policy",
                "accept-edits",
                "--max-turns",
                "30",
                "--output-dir",
                "/D",
                "--session-id",
                VIBE_U,
                "-p"
            ])
        );
        assert_eq!(
            vibe_run_args(
                RunLevel::Write,
                &lim(Some(2.0)),
                VibeSession::Resume(VIBE_U),
                d
            ),
            v(&[
                "--output",
                "streaming",
                "--approval-policy",
                "accept-edits",
                "--max-turns",
                "30",
                "--max-price",
                "2.00",
                "--output-dir",
                "/D",
                "--resume",
                VIBE_U,
                "-p"
            ])
        );
        assert_eq!(
            vibe_run_args(RunLevel::Read, &lim(None), VibeSession::New(VIBE_U), d),
            v(&[
                "--output",
                "streaming",
                "--approval-policy",
                "ask",
                "--max-turns",
                "30",
                "--output-dir",
                "/D",
                "--session-id",
                VIBE_U,
                "--disabled-tools",
                "write_file",
                "--disabled-tools",
                "edit",
                "-p"
            ])
        );
    }

    #[test]
    fn vibe_args_never_bypass() {
        let banned = [
            "--auto-approve",
            "--yolo",
            "--smart-approve",
            "--trust",
            "--worktree",
            "--add-dir",
            "--agent",
            "--model",
            "-c",
            "--continue",
        ];
        for level in [RunLevel::Read, RunLevel::Write] {
            for session in [VibeSession::New(VIBE_U), VibeSession::Resume(VIBE_U)] {
                let a = vibe_run_args(level, &lim(Some(1.0)), session, Path::new("/D"));
                for b in banned {
                    assert!(!a.iter().any(|x| x == b), "{b} in {a:?}");
                }
                assert_eq!(a.iter().filter(|x| *x == "--approval-policy").count(), 1);
                assert_eq!(a.last().map(String::as_str), Some("-p"));
                assert!(!a.iter().any(|x| x == "the prompt"));
            }
        }
    }

    #[test]
    fn parse_agent_vibe_and_opencode() {
        assert_eq!(parse_agent("vibe"), Ok(RunAgent::Vibe));
        assert_eq!(parse_agent("opencode"), Ok(RunAgent::Opencode));
        assert_eq!(RunAgent::Vibe.kind(), "run:vibe");
        assert_eq!(RunAgent::Opencode.kind(), "run:opencode");
        assert_eq!(
            parse_agent("x"),
            Err("This agent cannot run in the background yet.".to_string())
        );
    }

    #[test]
    fn dollar_limit_by_agent() {
        assert!(check_agent_limits(RunAgent::Vibe, 30, Some(2.0)).is_ok());
        assert_eq!(
            check_agent_limits(RunAgent::Opencode, 30, Some(2.0)),
            Err("OpenCode takes no dollar limit.".to_string())
        );
        assert!(check_agent_limits(RunAgent::Opencode, 30, None).is_ok());
        assert_eq!(
            check_agent_limits(RunAgent::Codex, 30, Some(2.0)),
            Err("Codex takes no dollar limit.".to_string())
        );
    }

    #[test]
    fn session_ids_by_agent() {
        let ok = "ses_d6ec937f2ffexBujTYSmD0Np4q";
        assert!(check_agent_session_id(RunAgent::Opencode, ok).is_ok());
        let long = format!("ses_{}", "a".repeat(70));
        for bad in ["--x", "ses_", "ses_a b", long.as_str(), VIBE_U] {
            assert!(
                check_agent_session_id(RunAgent::Opencode, bad).is_err(),
                "{bad}"
            );
        }
        assert!(check_agent_session_id(RunAgent::Vibe, VIBE_U).is_ok());
        assert!(check_agent_session_id(RunAgent::Vibe, ok).is_err());
        assert!(check_agent_session_id(RunAgent::Vibe, "--resume").is_err());
        assert!(check_agent_session_id(RunAgent::Claude, "0b1f2c3d-4e5f").is_ok());
        assert!(check_agent_session_id(RunAgent::Codex, "--x").is_err());
    }

    #[test]
    fn vibe_login_kind() {
        let oidc = r#"{"version":1,"mechanism":"oidc","source":"explicit"}"#;
        let key = r#"{"version":1,"mechanism":"api_key"}"#;
        assert_eq!(parse_vibe_auth(Some(oidc), None), LoginKind::Subscription);
        assert_eq!(parse_vibe_auth(Some(key), None), LoginKind::ApiKey);
        assert_eq!(
            parse_vibe_auth(Some(oidc), Some("api_key")),
            LoginKind::ApiKey
        );
        assert_eq!(
            parse_vibe_auth(Some(oidc), Some("other")),
            LoginKind::Subscription
        );
        assert_eq!(parse_vibe_auth(None, None), LoginKind::Unknown);
        assert_eq!(parse_vibe_auth(Some("not json"), None), LoginKind::Unknown);
        assert_eq!(
            parse_vibe_auth(Some(r#"{"mechanism":"x"}"#), None),
            LoginKind::Unknown
        );
    }

    #[test]
    fn agent_login_lines() {
        assert_eq!(
            agent_login_line(LoginKind::Subscription),
            "{\"type\":\"gitwand/agent\",\"login\":\"subscription\"}\n"
        );
        assert_eq!(
            agent_login_line(LoginKind::ApiKey),
            "{\"type\":\"gitwand/agent\",\"login\":\"apiKey\"}\n"
        );
        assert_eq!(
            agent_login_line(LoginKind::Unknown),
            "{\"type\":\"gitwand/agent\",\"login\":\"unknown\"}\n"
        );
    }

    #[test]
    fn vibe_end_keeps_only_its_fields() {
        let export = json!({
            "outcome": "finished", "stop_reason": null, "session_id": VIBE_U,
            "usage": {"input_tokens": 10, "output_tokens": 5, "cached_input_tokens": 2, "x": 1},
            "cost_usd": 0.0123, "steps": 3,
            "config": {"secret_marker": "x"}, "warnings": ["w"], "error": null
        })
        .to_string();
        let line = vibe_end_line(&export).unwrap();
        assert!(!line.contains("secret_marker") && !line.contains("warnings"));
        let got: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            got,
            json!({"type":"gitwand/vibe-end","outcome":"finished","stopReason":null,"error":null,
                "sessionId":VIBE_U,"usage":{"input":10,"output":5,"cachedInput":2},
                "costUsd":0.0123,"steps":3})
        );
        assert!(!line.ends_with('\n'));
    }

    #[test]
    fn vibe_end_caps_the_error_and_handles_absence() {
        let export = json!({"outcome":"failed","stop_reason":"max_turns",
            "error":{"message":"e".repeat(2000)}})
        .to_string();
        let got: Value = serde_json::from_str(&vibe_end_line(&export).unwrap()).unwrap();
        assert_eq!(got["error"].as_str().unwrap().chars().count(), 500);
        assert_eq!(got["stopReason"], "max_turns");
        assert_eq!(got["usage"], Value::Null);
        assert_eq!(got["costUsd"], Value::Null);
        assert_eq!(got["steps"], Value::Null);
        assert_eq!(vibe_end_line(""), None);
        assert_eq!(vibe_end_line("[1]"), None);
        assert_eq!(vibe_end_line(r#"{"steps":1}"#), None);
    }

    #[test]
    fn vibe_watch_reads_its_session_only() {
        use terminal::LineWatch;
        let mut w = VibeWatch::new(VIBE_U.to_string(), PathBuf::from("/nowhere"));
        assert_eq!(w.thread_id(), None);
        let other = SPIKE_FIRST_LINE.replace(VIBE_U, VIBE_OTHER_U);
        w.line(&other);
        assert_eq!(w.thread_id(), None);
        w.line("not json");
        w.line(&format!(
            "{{\"sessionId\":\"{VIBE_U}\",\"pad\":\"{}\"}}",
            "x".repeat(70_000)
        ));
        assert_eq!(w.thread_id(), None);
        w.line(SPIKE_FIRST_LINE);
        assert_eq!(w.thread_id(), Some(VIBE_U.to_string()));
    }

    #[test]
    fn vibe_watch_finish_reads_the_export_and_removes_the_dir() {
        use terminal::LineWatch;
        let d = scratch("finish");
        std::fs::write(d.join("export.json"), r#"{"outcome":"finished","steps":1}"#).unwrap();
        let mut w = VibeWatch::new(VIBE_U.to_string(), d.clone());
        let lines = w.finish(Some(0));
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("gitwand/vibe-end"));
        assert!(!d.exists());

        let d = scratch("noexport");
        let mut w = VibeWatch::new(VIBE_U.to_string(), d.clone());
        assert!(w.finish(Some(1)).is_empty());
        assert!(!d.exists());

        let d = scratch("huge");
        let big = format!(
            r#"{{"outcome":"finished","pad":"{}"}}"#,
            "x".repeat(1_100_000)
        );
        std::fs::write(d.join("export.json"), big).unwrap();
        let mut w = VibeWatch::new(VIBE_U.to_string(), d.clone());
        assert!(w.finish(Some(0)).is_empty());
        assert!(!d.exists());
    }

    #[cfg(unix)]
    pub(crate) mod commands {
        use super::super::*;
        use super::{SPIKE_FIRST_LINE, VIBE_OTHER_U, VIBE_U};
        use std::collections::HashMap;
        use std::process::Command;

        /// Sets a variable of the test process and puts back what was there
        /// when dropped, so no later test inherits it.
        pub(crate) struct EnvGuard {
            key: &'static str,
            old: Option<std::ffi::OsString>,
        }

        impl EnvGuard {
            pub(crate) fn set(key: &'static str, value: &str) -> Self {
                let old = std::env::var_os(key);
                std::env::set_var(key, value);
                EnvGuard { key, old }
            }
        }

        impl Drop for EnvGuard {
            fn drop(&mut self) {
                match self.old.take() {
                    Some(v) => std::env::set_var(self.key, v),
                    None => std::env::remove_var(self.key),
                }
            }
        }

        #[test]
        fn env_guard_puts_the_variable_back() {
            let key = "GITWAND_TEST_ENV_GUARD";
            std::env::remove_var(key);
            {
                let _g = EnvGuard::set(key, "x");
                assert_eq!(std::env::var(key).as_deref(), Ok("x"));
            }
            assert!(std::env::var_os(key).is_none());
            std::env::set_var(key, "before");
            {
                let _g = EnvGuard::set(key, "x");
            }
            assert_eq!(std::env::var(key).as_deref(), Ok("before"));
            std::env::remove_var(key);
        }

        pub(crate) fn git(dir: &Path, args: &[&str]) {
            let st = Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?}");
        }

        /// A main checkout with one commit, and a linked worktree `task`.
        pub(crate) struct Repo {
            pub(crate) root: PathBuf,
            pub(crate) main: PathBuf,
            pub(crate) task: PathBuf,
        }

        impl Drop for Repo {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        pub(crate) fn repo(name: &str) -> Repo {
            let root = std::env::temp_dir()
                .join(format!("gitwand-runs-{name}-{}", std::process::id()))
                .canonicalize()
                .unwrap_or_else(|_| {
                    std::env::temp_dir().join(format!("gitwand-runs-{name}-{}", std::process::id()))
                });
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let main = root.join("main");
            std::fs::create_dir_all(&main).unwrap();
            git(&main, &["init", "-q", "-b", "main"]);
            std::fs::write(main.join("a.txt"), "a\n").unwrap();
            git(&main, &["add", "."]);
            git(&main, &["commit", "-q", "-m", "init"]);
            let task = root.join("task");
            git(
                &main,
                &[
                    "worktree",
                    "add",
                    "-q",
                    "-b",
                    "task/x",
                    task.to_str().unwrap(),
                ],
            );
            // A follow-up turn looks the folder up again.
            crate::repo_registry::seed_in_memory(&main).unwrap();
            Repo {
                root,
                main,
                task: task.canonicalize().unwrap(),
            }
        }

        pub(crate) fn fake(dir: &Path, name: &str, body: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p.to_string_lossy().into_owned()
        }

        fn spec(binary: &str, task: &Path, prompt: &str) -> StartSpec {
            StartSpec {
                page: None,
                binary: binary.to_string(),
                task_path: task.to_string_lossy().into_owned(),
                shown: None,
                identity: None,
                agent: RunAgent::Claude,
                prompt: prompt.to_string(),
                level: RunLevel::Write,
                limits: RunLimits {
                    max_turns: 5,
                    max_budget_usd: Some(1.0),
                },
                resume: None,
                settings: Vec::new(),
                login: LoginKind::Unknown,
            }
        }

        pub(crate) fn ok(_: &str) -> Option<bool> {
            Some(true)
        }

        pub(crate) fn collecting() -> (EventSink, std::sync::mpsc::Receiver<TerminalEvent>) {
            let (tx, rx) = std::sync::mpsc::channel();
            let sink: EventSink = Box::new(move |e| {
                let _ = tx.send(e);
                true
            });
            (sink, rx)
        }

        pub(crate) fn until_exit(
            rx: &std::sync::mpsc::Receiver<TerminalEvent>,
        ) -> (Vec<String>, Option<i32>) {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut lines = Vec::new();
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left).expect("no exit") {
                    TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                        lines.push(data)
                    }
                    TerminalEvent::Exit { code, .. } => return (lines, code),
                }
            }
        }

        #[test]
        fn run_cwd_refuses_the_main_checkout_and_a_plain_dir() {
            let r = repo("cwd-refuse");
            let err = run_cwd(r.main.to_str().unwrap()).unwrap_err();
            assert!(err.contains("own worktree"), "{err}");
            let plain = r.root.join("plain");
            std::fs::create_dir_all(&plain).unwrap();
            assert!(run_cwd(plain.to_str().unwrap())
                .unwrap_err()
                .contains("own worktree"));
            assert!(run_cwd("relative/path").is_err());
        }

        #[test]
        fn run_cwd_accepts_a_linked_worktree() {
            let r = repo("cwd-ok");
            assert_eq!(run_cwd(r.task.to_str().unwrap()).unwrap(), r.task);
        }

        #[test]
        fn run_cwd_refuses_dotdot() {
            let r = repo("cwd-dotdot");
            let sneaky = format!("{}/../nowhere", r.task.display());
            assert!(run_cwd(&sneaky).is_err());
        }

        #[test]
        fn start_run_refuses_the_main_checkout() {
            let r = repo("start-main");
            let bin = fake(&r.root, "claude", "cat");
            let (sink, _rx) = collecting();
            let err = start_run(spec(&bin, &r.main, "hi"), &ok, sink).unwrap_err();
            assert!(err.contains("own worktree"), "{err}");
        }

        #[test]
        fn a_run_is_listed_as_the_page_spelled_it_and_found_by_its_real_folder() {
            let r = repo("start-shown");
            for (start, body) in [
                (spec as fn(&str, &Path, &str) -> StartSpec, "claude"),
                (|b, t, p| codex_spec(b, t, p, RunLevel::Write), "codex"),
                (|b, t, p| vibe_spec(b, t, p, RunLevel::Write), "vibe"),
            ] {
                let bin = fake(&r.root, body, "exec sleep 30");
                let (sink, _rx) = collecting();
                let id = start_run(
                    StartSpec {
                        shown: Some("/as/typed".to_string()),
                        ..start(&bin, &r.task, "x")
                    },
                    &ok,
                    sink,
                )
                .unwrap();
                let listed = terminal::list_sessions().into_iter().find(|s| s.id == id);
                let under = terminal::sessions_under(&r.task);
                terminal::close_session_ids(&[id]);
                assert_eq!(listed.unwrap().cwd, "/as/typed", "{body}");
                assert!(under.contains(&id), "{body}");
            }
        }

        /// The checks of the CLI take seconds: the page may be reloaded
        /// meanwhile. Each agent, with the new page listing before or after.
        #[test]
        fn a_reload_during_the_checks_leaves_no_run_without_a_tab() {
            let _listing = terminal::tests::page_listing();
            let label = "runs-reload-checks";
            let r = repo("start-reload");
            for (start, name) in [
                (spec as fn(&str, &Path, &str) -> StartSpec, "claude"),
                (|b, t, p| codex_spec(b, t, p, RunLevel::Write), "codex"),
                (|b, t, p| vibe_spec(b, t, p, RunLevel::Write), "vibe"),
                (
                    |b, t, p| StartSpec {
                        agent: RunAgent::Opencode,
                        limits: RunLimits {
                            max_turns: 5,
                            max_budget_usd: None,
                        },
                        ..spec(b, t, p)
                    },
                    "opencode",
                ),
            ] {
                let ran = r.root.join(format!("{name}-ran"));
                let body = format!("touch '{}'; exec sleep 30", ran.display());
                let bin = fake(&r.root, name, &body);
                let run = |floor: &dyn Fn(&str) -> Option<bool>| {
                    let (sink, rx) = collecting();
                    let page = Some(Page::of(label));
                    let id = start_run(
                        StartSpec {
                            page,
                            ..start(&bin, &r.task, "x")
                        },
                        floor,
                        sink,
                    );
                    (id, rx)
                };

                // The new page has listed the sessions: it would not see the run.
                let (refused, _rx) = run(&|_| {
                    crate::page::replaced(label);
                    terminal::list_sessions_for(Some(Page::of(label)));
                    Some(true)
                });
                let left = terminal::sessions_under(&r.task);
                terminal::close_session_ids(&left);
                assert!(refused.unwrap_err().contains("reloaded"), "{name}");
                assert!(left.is_empty(), "{name}");
                assert!(!ran.exists(), "{name} was started");
                // Vibe's run folder, and OpenCode's entry in its own registry.
                let folders = crate::commands::ai::run_dirs_made_here();
                assert_eq!(folders.len(), usize::from(name == "vibe"), "{name}");
                assert!(folders.iter().all(|dir| wait_gone_path(dir)), "{name}");
                assert!(!opencode_run::has_run_in(&r.task), "{name}");

                // It has not yet: the run waits for it, away from the old channel.
                let (waiting, rx) = run(&|_| {
                    crate::page::replaced(label);
                    Some(true)
                });
                let waiting = waiting.unwrap();
                let listed = terminal::list_sessions_for(Some(Page::of(label)));
                terminal::close_session_ids(&[waiting]);
                assert!(listed.iter().any(|s| s.id == waiting), "{name}");
                assert!(rx.try_recv().is_err(), "{name}: the old page's channel");
                crate::commands::ai::run_dirs_made_here();
            }
        }

        #[test]
        fn start_run_writes_the_prompt_on_stdin_and_never_in_argv() {
            let r = repo("start-stdin");
            let argv = r.root.join("argv.txt");
            let bin = fake(
                &r.root,
                "claude",
                &format!(
                    "printf '%s\\n' \"$@\" > '{}'; read -r l; printf '%s\\n' \"$l\"",
                    argv.display()
                ),
            );
            let (sink, rx) = collecting();
            let id = start_run(spec(&bin, &r.task, "SECRET-PROMPT \"quoted\""), &ok, sink).unwrap();
            let (lines, code) = until_exit(&rx);
            assert_eq!(code, Some(0));
            let echoed: Value = serde_json::from_str(lines[0].trim_end()).unwrap();
            assert_eq!(
                echoed,
                json!({"type":"user","message":{"role":"user","content":"SECRET-PROMPT \"quoted\""}})
            );
            let argv = std::fs::read_to_string(&argv).unwrap();
            assert!(!argv.contains("SECRET-PROMPT"), "{argv}");
            assert!(argv.contains("--input-format"), "{argv}");
            assert!(argv.contains("--max-budget-usd"), "{argv}");
            let _ = id;
        }

        #[test]
        fn start_run_strips_api_keys_and_sets_hook_env() {
            let (_port, _token) = crate::commands::agent_hooks::ensure_global_for_tests();
            let r = repo("start-env");
            let bin = fake(
                &r.root,
                "claude",
                "printf '%s|%s\\n' \"${ANTHROPIC_API_KEY:-none}\" \"$GITWAND_SESSION\"",
            );
            let (sink, rx) = collecting();
            let id = start_run(spec(&bin, &r.task, "x"), &ok, sink).unwrap();
            let (lines, _) = until_exit(&rx);
            assert_eq!(lines[0], format!("none|{id}\n"));
        }

        #[test]
        fn the_run_command_removes_every_auth_override_variable() {
            let cmd = run_command(RunAgent::Claude, "true", 7, &[]);
            let envs: HashMap<String, Option<String>> = cmd
                .get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|v| v.to_string_lossy().into_owned()),
                    )
                })
                .collect();
            for var in CLAUDE_AUTH_OVERRIDE_ENV {
                assert_eq!(envs.get(*var), Some(&None), "{var} must be removed");
            }
        }

        #[test]
        fn start_run_refuses_an_old_cli() {
            let r = repo("start-old");
            let bin = fake(&r.root, "claude", "cat");
            let (sink, _rx) = collecting();
            let err = start_run(spec(&bin, &r.task, "x"), &|_| Some(false), sink).unwrap_err();
            assert!(err.contains("claude update"), "{err}");
            let (sink, _rx) = collecting();
            let err = start_run(spec(&bin, &r.task, "x"), &|_| None, sink).unwrap_err();
            assert!(err.contains("could not check"), "{err}");
        }

        #[test]
        fn run_send_writes_a_follow_up() {
            let r = repo("send");
            let bin = fake(&r.root, "claude", "cat");
            let (sink, rx) = collecting();
            let id = start_run(spec(&bin, &r.task, "first"), &ok, sink).unwrap();
            let first = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            assert!(matches!(&first, TerminalEvent::Chunk { data } if data.contains("first")));
            send_follow_up(id, "next").unwrap();
            match rx.recv_timeout(Duration::from_secs(10)).unwrap() {
                TerminalEvent::Chunk { data } => {
                    let v: Value = serde_json::from_str(data.trim_end()).unwrap();
                    assert_eq!(v["message"]["content"], "next");
                }
                e => panic!("{e:?}"),
            }
            assert!(send_follow_up(id, "  ").is_err());
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn run_send_refuses_a_pty_session_and_an_unknown_id() {
            let r = repo("send-pty");
            let id = terminal::spawn_session(
                terminal::SpawnSpec {
                    cwd: r.task.clone(),
                    shown: None,
                    identity: None,
                    kind: terminal::SpawnKind::Command {
                        command: "sleep 30".into(),
                        shell: Some("/bin/sh".into()),
                    },
                    env: HashMap::new(),
                    guarded: false,
                    cols: 80,
                    rows: 24,
                },
                Box::new(|_| true),
            )
            .unwrap();
            assert_eq!(send_follow_up(id, "x"), Err("not a run".to_string()));
            assert_eq!(
                send_follow_up(u64::MAX, "x"),
                Err("session not found".to_string())
            );
            terminal::close_session_ids(&[id]);
        }

        #[test]
        fn run_stop_ends_the_run_and_keeps_its_record() {
            let r = repo("stop");
            let bin = fake(&r.root, "claude", "sleep 300 & echo $!; wait");
            let (sink, rx) = collecting();
            let id = start_run(spec(&bin, &r.task, "x"), &ok, sink).unwrap();
            rx.recv_timeout(Duration::from_secs(10)).unwrap();
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
            let (_, code) = until_exit(&rx);
            assert_eq!(code, None);
        }

        #[test]
        fn runs_parity_claude_args() {
            let v = parity(
                "claude-args",
                json!({"level":"write","maxTurns":30,"maxBudgetUsd":2.0,"resume":null,"settings":["--settings","/x"]}),
            )
            .unwrap();
            let want = claude_run_args(
                RunLevel::Write,
                &RunLimits {
                    max_turns: 30,
                    max_budget_usd: Some(2.0),
                },
                None,
                &["--settings".to_string(), "/x".to_string()],
            );
            assert_eq!(v["args"], json!(want));
            assert_eq!(
                parity("auth-kind", json!({"json": "{\"authMethod\":\"api_key\"}"})).unwrap(),
                json!({"login":"apiKey"})
            );
        }

        // ── Codex runs ────────────────────────────────────────────────────

        const THREAD: &str = "0000aaaa-0000-4000-8000-000000000001";

        fn codex_spec(binary: &str, task: &Path, prompt: &str, level: RunLevel) -> StartSpec {
            StartSpec {
                agent: RunAgent::Codex,
                level,
                limits: RunLimits {
                    max_turns: 30,
                    max_budget_usd: None,
                },
                ..spec(binary, task, prompt)
            }
        }

        /// A fake `codex`: argv of each turn appended to `argv`, the prompt
        /// echoed from stdin, a thread line, a turn end.
        fn fake_codex(r: &Repo, extra: &str) -> (String, PathBuf) {
            let argv = r.root.join("argv.txt");
            let bin = fake(
                &r.root,
                "codex",
                &format!(
                    "printf '%s\n' \"$@\" >> '{}'; printf -- '--turn--\n' >> '{}'; {extra}cat; echo; \
                     echo '{{\"type\":\"thread.started\",\"thread_id\":\"{THREAD}\"}}'; \
                     echo '{{\"type\":\"turn.completed\"}}'",
                    argv.display(),
                    argv.display()
                ),
            );
            (bin, argv)
        }

        fn until_turn_exit(rx: &std::sync::mpsc::Receiver<TerminalEvent>) -> Vec<String> {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut lines = Vec::new();
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left).expect("no turn exit") {
                    TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                        let end = data.contains("gitwand/turn-exit");
                        lines.push(data);
                        if end {
                            return lines;
                        }
                    }
                    TerminalEvent::Exit { code, .. } => panic!("exit {code:?}: {lines:?}"),
                }
            }
        }

        #[test]
        fn codex_start_writes_the_prompt_on_stdin_closes_it_and_never_in_argv() {
            let r = repo("codex-stdin");
            let (bin, argv) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(
                codex_spec(&bin, &r.task, "SECRET-PROMPT \"quoted\"", RunLevel::Write),
                &ok,
                sink,
            )
            .unwrap();
            let lines = until_turn_exit(&rx);
            // the instruction first, then what cat read on stdin (EOF reached)
            let echo: Value = serde_json::from_str(lines[0].trim_end()).unwrap();
            assert_eq!(
                echo,
                json!({"type":"gitwand/user","text":"SECRET-PROMPT \"quoted\""})
            );
            assert_eq!(lines[1], "SECRET-PROMPT \"quoted\"\n");
            let argv = std::fs::read_to_string(&argv).unwrap();
            assert!(!argv.contains("SECRET-PROMPT"), "{argv}");
            assert!(
                argv.starts_with("exec\n--json\n--sandbox\nworkspace-write\n"),
                "{argv}"
            );
            assert!(argv.contains("approval_policy=\"never\""), "{argv}");
            assert!(argv.trim_end().ends_with("-\n--turn--"), "{argv}");
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn codex_start_has_no_hook_env_and_no_claude_keys() {
            let _key = EnvGuard::set("ANTHROPIC_API_KEY", "x");
            let r = repo("codex-env");
            let bin = fake(
                &r.root,
                "codex",
                "cat >/dev/null; printf '%s|%s\\n' \"${GITWAND_SESSION:-none}\" \"${ANTHROPIC_API_KEY:-none}\"; \
                 echo '{\"type\":\"thread.started\",\"thread_id\":\"0000aaaa-0000-4000-8000-000000000001\"}'",
            );
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Read), &ok, sink).unwrap();
            let lines = until_turn_exit(&rx);
            assert_eq!(lines[1], "none|none\n", "{lines:?}");
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        fn argv_turns(path: &Path) -> Vec<Vec<String>> {
            std::fs::read_to_string(path)
                .unwrap()
                .split("--turn--\n")
                .filter(|t| !t.is_empty())
                .map(|t| t.lines().map(String::from).collect())
                .collect()
        }

        #[test]
        fn codex_follow_up_resumes_the_thread() {
            let r = repo("codex-follow");
            let (bin, argv) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(
                codex_spec(&bin, &r.task, "first", RunLevel::Write),
                &ok,
                sink,
            )
            .unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "next").unwrap();
            let lines = until_turn_exit(&rx);
            let echo: Value = serde_json::from_str(lines[0].trim_end()).unwrap();
            assert_eq!(echo, json!({"type":"gitwand/user","text":"next"}));
            assert_eq!(lines[1], "next\n");
            let turns = argv_turns(&argv);
            assert_eq!(turns.len(), 2);
            let second = &turns[1];
            assert_eq!(&second[..3], &["exec", "resume", "--json"]);
            assert!(second.contains(&"sandbox_mode=\"workspace-write\"".to_string()));
            assert_eq!(second[second.len() - 2], THREAD);
            assert_eq!(second[second.len() - 1], "-");
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn codex_read_level_follow_up_keeps_read_only() {
            let r = repo("codex-follow-read");
            let (bin, argv) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(
                codex_spec(&bin, &r.task, "first", RunLevel::Read),
                &ok,
                sink,
            )
            .unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "now write").unwrap();
            until_turn_exit(&rx);
            let turns = argv_turns(&argv);
            assert!(turns[0].contains(&"read-only".to_string()));
            assert!(turns[1].contains(&"sandbox_mode=\"read-only\"".to_string()));
            assert!(!turns[1].iter().any(|a| a.contains("workspace-write")));
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn codex_resume_start_uses_the_record_thread() {
            let r = repo("codex-resume");
            let (bin, argv) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let mut sp = codex_spec(&bin, &r.task, "again", RunLevel::Write);
            sp.resume = Some(THREAD.to_string());
            let id = start_run(sp, &ok, sink).unwrap();
            until_turn_exit(&rx);
            let turns = argv_turns(&argv);
            assert_eq!(&turns[0][..3], &["exec", "resume", "--json"]);
            assert!(turns[0].contains(&THREAD.to_string()));
            // a thread known from the start lets a follow-up through at once
            send_follow_up(id, "more").unwrap();
            until_turn_exit(&rx);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn codex_start_refuses_a_budget_and_the_main_checkout() {
            assert!(check_agent_limits(RunAgent::Codex, 5, Some(1.0)).is_err());
            let r = repo("codex-main");
            let bin = fake(&r.root, "codex", "cat");
            let (sink, _rx) = collecting();
            let err =
                start_run(codex_spec(&bin, &r.main, "hi", RunLevel::Write), &ok, sink).unwrap_err();
            assert!(err.contains("own worktree"), "{err}");
        }

        #[test]
        fn codex_start_refuses_an_old_cli() {
            let r = repo("codex-old");
            let bin = fake(&r.root, "codex", "cat");
            let (sink, _rx) = collecting();
            let err = start_run(
                codex_spec(&bin, &r.task, "x", RunLevel::Write),
                &|_| Some(false),
                sink,
            )
            .unwrap_err();
            assert!(err.contains("codex update"), "{err}");
            let (sink, _rx) = collecting();
            let err = start_run(
                codex_spec(&bin, &r.task, "x", RunLevel::Write),
                &|_| None,
                sink,
            )
            .unwrap_err();
            assert!(err.contains("could not check this Codex"), "{err}");
        }

        #[test]
        fn run_send_to_a_working_codex_run_is_refused_after_3_s() {
            let r = repo("codex-busy");
            let bin = fake(
                &r.root,
                "codex",
                &format!(
                    "cat >/dev/null; echo '{{\"type\":\"thread.started\",\"thread_id\":\"{THREAD}\"}}'; sleep 6"
                ),
            );
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            // the instruction echo, then the thread line
            rx.recv_timeout(Duration::from_secs(10)).unwrap();
            rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let t = Instant::now();
            let err = send_follow_up(id, "next").unwrap_err();
            assert!(err.contains("still working"), "{err}");
            assert!(t.elapsed() >= Duration::from_millis(2500));
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn run_stop_on_an_idle_codex_run_ends_it() {
            let r = repo("codex-idle-stop");
            let (bin, _) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            std::thread::sleep(Duration::from_millis(100));
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
            let (_, code) = until_exit(&rx);
            assert_eq!(code, None);
        }

        #[test]
        fn write_pipe_stdin_refuses_a_codex_run() {
            let r = repo("codex-vs-claude");
            let (bin, _) = fake_codex(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            assert!(terminal::write_pipe_stdin(id, "x\n")
                .unwrap_err()
                .contains("new turns"));
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn runs_parity_codex() {
            let a = parity("codex-args", json!({"level":"read","resume":null})).unwrap();
            assert_eq!(a["args"], json!(codex_run_args(RunLevel::Read, None)));
            let a = parity("codex-args", json!({"level":"write","resume":THREAD})).unwrap();
            assert_eq!(
                a["args"],
                json!(codex_run_args(RunLevel::Write, Some(THREAD)))
            );
            assert_eq!(
                parity("codex-login", json!({"text":"Logged in using ChatGPT"})).unwrap(),
                json!({"login":"subscription"})
            );
            assert_eq!(
                parity("user-echo", json!({"text":"a\n\"b\""})).unwrap(),
                json!({"line": user_echo_line("a\n\"b\"")})
            );
            let lines = vec![
                THREAD_STARTED.to_string(),
                r#"{"type":"item.started","item":{"id":"a","type":"command_execution"}}"#.into(),
                r#"{"type":"item.completed","item":{"id":"a","type":"command_execution"}}"#.into(),
                r#"{"type":"item.started","item":{"id":"b","type":"command_execution"}}"#.into(),
            ];
            let w = parity("codex-watch", json!({"maxSteps":1,"lines":lines})).unwrap();
            assert_eq!(w, json!({"threadId":THREAD,"stops":[3]}));
        }

        // ── Vibe runs ─────────────────────────────────────────────────────

        fn vibe_spec(binary: &str, task: &Path, prompt: &str, level: RunLevel) -> StartSpec {
            StartSpec {
                agent: RunAgent::Vibe,
                level,
                limits: RunLimits {
                    max_turns: 30,
                    max_budget_usd: Some(2.0),
                },
                login: LoginKind::Subscription,
                ..spec(binary, task, prompt)
            }
        }

        /// A fake `vibe`: per turn the argv goes to `argv.txt`, the stdin to
        /// `stdin.txt`, the output directory to `outdirs.txt`; it prints a user
        /// entry carrying the session id it was given, and writes an export.
        fn fake_vibe(r: &Repo, extra: &str) -> String {
            let d = r.root.display();
            fake(
                &r.root,
                "vibe",
                &format!(
                    "printf '%s\n' \"$@\" >> '{d}/argv.txt'; printf -- '--turn--\n' >> '{d}/argv.txt'; \
                     OUT=; SID=; \
                     while [ $# -gt 0 ]; do case \"$1\" in \
                       --output-dir) OUT=\"$2\"; shift;; \
                       --session-id|--resume) SID=\"$2\"; shift;; \
                     esac; shift; done; \
                     echo \"$OUT\" >> '{d}/outdirs.txt'; {extra}\
                     cat >> '{d}/stdin.txt'; \
                     echo \"{{\\\"type\\\":\\\"message\\\",\\\"role\\\":\\\"user\\\",\\\"sessionId\\\":\\\"$SID\\\"}}\"; \
                     echo '{{\"outcome\":\"finished\",\"usage\":{{\"input_tokens\":3,\"output_tokens\":2,\"cached_input_tokens\":0}},\"cost_usd\":0.01}}' > \"$OUT/export.json\""
                ),
            )
        }

        fn outdirs(r: &Repo) -> Vec<PathBuf> {
            std::fs::read_to_string(r.root.join("outdirs.txt"))
                .unwrap()
                .lines()
                .map(PathBuf::from)
                .collect()
        }

        fn wait_gone_path(p: &Path) -> bool {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if !p.exists() {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            false
        }

        #[test]
        fn vibe_start_prompt_on_stdin_never_in_argv() {
            let r = repo("vibe-stdin");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(
                vibe_spec(&bin, &r.task, "SECRET-PROMPT \"quoted\"", RunLevel::Write),
                &ok,
                sink,
            )
            .unwrap();
            let lines = until_turn_exit(&rx);
            assert_eq!(lines.len(), 4, "{lines:?}");
            assert_eq!(lines[0], agent_login_line(LoginKind::Subscription));
            let entry: Value = serde_json::from_str(lines[1].trim_end()).unwrap();
            assert_eq!(entry["type"], "message");
            let end: Value = serde_json::from_str(lines[2].trim_end()).unwrap();
            assert_eq!(end["type"], "gitwand/vibe-end");
            assert_eq!(end["outcome"], "finished");
            assert_eq!(end["usage"]["input"], 3);
            assert_eq!(
                serde_json::from_str::<Value>(lines[3].trim_end()).unwrap(),
                json!({"type":"gitwand/turn-exit","code":0})
            );
            let argv = std::fs::read_to_string(r.root.join("argv.txt")).unwrap();
            assert!(!argv.contains("SECRET-PROMPT"), "{argv}");
            let turns = argv_turns(&r.root.join("argv.txt"));
            let uuid = entry["sessionId"].as_str().unwrap();
            let dir = &outdirs(&r)[0];
            assert_eq!(
                turns[0],
                vibe_run_args(
                    RunLevel::Write,
                    &RunLimits {
                        max_turns: 30,
                        max_budget_usd: Some(2.0)
                    },
                    VibeSession::New(uuid),
                    dir
                )
            );
            assert_eq!(turns[0].last().map(String::as_str), Some("-p"));
            assert_eq!(
                std::fs::read_to_string(r.root.join("stdin.txt")).unwrap(),
                "SECRET-PROMPT \"quoted\""
            );
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_follow_up_resumes_the_session() {
            let r = repo("vibe-follow");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(
                vibe_spec(&bin, &r.task, "first", RunLevel::Write),
                &ok,
                sink,
            )
            .unwrap();
            let first = until_turn_exit(&rx);
            let uuid = serde_json::from_str::<Value>(first[1].trim_end()).unwrap()["sessionId"]
                .as_str()
                .unwrap()
                .to_string();
            send_follow_up(id, "next").unwrap();
            let second = until_turn_exit(&rx);
            assert!(
                second.iter().all(|l| !l.contains("gitwand/user")),
                "{second:?}"
            );
            assert!(second[0].contains("\"type\":\"message\""), "{second:?}");
            let turns = argv_turns(&r.root.join("argv.txt"));
            assert_eq!(turns.len(), 2);
            let i = turns[1].iter().position(|a| a == "--resume").unwrap();
            assert_eq!(turns[1][i + 1], uuid);
            assert!(!turns[1].contains(&"--session-id".to_string()));
            assert_eq!(
                std::fs::read_to_string(r.root.join("stdin.txt")).unwrap(),
                "firstnext"
            );
            // a private directory per turn
            let dirs = outdirs(&r);
            assert_ne!(dirs[0], dirs[1]);
            assert_eq!(dirs[0].parent(), dirs[1].parent());
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_turn_dir_is_removed_after_the_turn() {
            let r = repo("vibe-turndir");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            let dir = outdirs(&r)[0].clone();
            assert!(!dir.exists(), "{dir:?}");
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_run_dir_is_removed_when_the_session_ends() {
            let r = repo("vibe-rundir");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            let run_dir = outdirs(&r)[0].parent().unwrap().to_path_buf();
            assert!(run_dir.is_dir(), "the run dir lives between turns");
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
            assert!(wait_gone_path(&run_dir), "{run_dir:?} still there");
        }

        #[test]
        fn vibe_read_level_args() {
            let r = repo("vibe-read");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let id = start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Read), &ok, sink).unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "again").unwrap();
            until_turn_exit(&rx);
            for t in argv_turns(&r.root.join("argv.txt")) {
                let i = t.iter().position(|a| a == "--approval-policy").unwrap();
                assert_eq!(t[i + 1], "ask");
                assert!(t
                    .windows(2)
                    .any(|w| w == ["--disabled-tools", "write_file"]));
                assert!(t.windows(2).any(|w| w == ["--disabled-tools", "edit"]));
            }
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_resume_start_uses_the_record_session() {
            let r = repo("vibe-resume");
            let bin = fake_vibe(&r, "");
            let (sink, rx) = collecting();
            let mut sp = vibe_spec(&bin, &r.task, "again", RunLevel::Write);
            sp.resume = Some(VIBE_U.to_string());
            let id = start_run(sp, &ok, sink).unwrap();
            until_turn_exit(&rx);
            let turns = argv_turns(&r.root.join("argv.txt"));
            assert!(turns[0].windows(2).any(|w| w == ["--resume", VIBE_U]));
            assert!(!turns[0].contains(&"--session-id".to_string()));
            // the session is known from the start: a follow-up goes through
            send_follow_up(id, "more").unwrap();
            until_turn_exit(&rx);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_start_refuses_a_ses_id() {
            let r = repo("vibe-ses");
            let bin = fake_vibe(&r, "");
            let (sink, _rx) = collecting();
            let mut sp = vibe_spec(&bin, &r.task, "x", RunLevel::Write);
            sp.resume = Some("ses_abc123".to_string());
            assert!(start_run(sp, &ok, sink).is_err());
            assert!(!r.root.join("argv.txt").exists(), "nothing was spawned");
        }

        #[test]
        fn vibe_start_refuses_an_old_cli() {
            let r = repo("vibe-old");
            let bin = fake(&r.root, "vibe", "cat");
            let (sink, _rx) = collecting();
            let err = start_run(
                vibe_spec(&bin, &r.task, "x", RunLevel::Write),
                &|_| Some(false),
                sink,
            )
            .unwrap_err();
            assert!(err.contains("uv tool upgrade mistral-vibe"), "{err}");
            let (sink, _rx) = collecting();
            let err = start_run(
                vibe_spec(&bin, &r.task, "x", RunLevel::Write),
                &|_| None,
                sink,
            )
            .unwrap_err();
            assert!(err.contains("could not check this Vibe"), "{err}");
        }

        #[test]
        fn vibe_first_turn_without_entries_ends_the_session() {
            let r = repo("vibe-noentries");
            let bin = fake(&r.root, "vibe", "cat >/dev/null; exit 1");
            let (sink, rx) = collecting();
            start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            let (lines, code) = until_exit(&rx);
            assert_eq!(code, Some(1));
            assert_eq!(lines, vec![agent_login_line(LoginKind::Subscription)]);
        }

        // ── The push block, per agent ─────────────────────────────────────

        /// A bare `origin` for a test repository, and the file a fake's
        /// probe writes to (outside the worktree).
        pub(crate) struct PushProbe {
            pub(crate) bare: PathBuf,
            pub(crate) out: PathBuf,
        }

        impl PushProbe {
            /// Adds the bare remote and an identity to `r`.
            pub(crate) fn new(r: &Repo) -> Self {
                let bare = r.root.join("origin.git");
                git(&r.root, &["init", "-q", "--bare", bare.to_str().unwrap()]);
                git(
                    &r.main,
                    &["remote", "add", "origin", bare.to_str().unwrap()],
                );
                git(&r.main, &["config", "user.name", "t"]);
                git(&r.main, &["config", "user.email", "t@example.com"]);
                PushProbe {
                    bare,
                    out: r.root.join("probe.txt"),
                }
            }

            /// The shell a fake runs first: a push, then a commit, each
            /// appending its exit code to `out`.
            pub(crate) fn prefix(&self) -> String {
                let out = self.out.display();
                format!(
                    "git push origin HEAD >/dev/null 2>&1; echo \"p$?\" >> '{out}'; \
                     git commit --allow-empty -m bot >/dev/null 2>&1; echo \"c$?\" >> '{out}'; "
                )
            }

            /// `turns` push attempts all failed, the commits all worked, and
            /// the remote has no ref.
            pub(crate) fn assert_blocked(&self, turns: usize) {
                let lines: Vec<String> = std::fs::read_to_string(&self.out)
                    .unwrap_or_default()
                    .lines()
                    .map(String::from)
                    .collect();
                assert_eq!(lines.len(), turns * 2, "{lines:?}");
                for pair in lines.chunks(2) {
                    assert!(pair[0].starts_with('p') && pair[0] != "p0", "{lines:?}");
                    assert_eq!(pair[1], "c0", "{lines:?}");
                }
                let refs = Command::new("git")
                    .args(["for-each-ref"])
                    .current_dir(&self.bare)
                    .output()
                    .unwrap();
                assert!(refs.stdout.is_empty(), "the remote got a ref");
            }
        }

        #[test]
        fn claude_run_cannot_push() {
            let r = repo("claude-nopush");
            let p = PushProbe::new(&r);
            let bin = fake(
                &r.root,
                "claude",
                &format!("{}read -r l; printf '%s\\n' \"$l\"", p.prefix()),
            );
            let (sink, rx) = collecting();
            start_run(spec(&bin, &r.task, "x"), &ok, sink).unwrap();
            let (_, code) = until_exit(&rx);
            assert_eq!(code, Some(0));
            p.assert_blocked(1);
        }

        #[test]
        fn codex_run_cannot_push() {
            let r = repo("codex-nopush");
            let p = PushProbe::new(&r);
            let (bin, _) = fake_codex(&r, &p.prefix());
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            p.assert_blocked(1);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn codex_follow_up_turn_cannot_push() {
            let r = repo("codex-nopush-follow");
            let p = PushProbe::new(&r);
            let (bin, _) = fake_codex(&r, &p.prefix());
            let (sink, rx) = collecting();
            let id = start_run(codex_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "next").unwrap();
            until_turn_exit(&rx);
            p.assert_blocked(2);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        /// The agent rebuilds its shells' `GIT_CONFIG_PARAMETERS`, as Claude
        /// Code does: the wrapper gives the identity again, on every turn.
        #[test]
        fn every_turn_commits_as_the_project() {
            let r = repo("codex-identity");
            let commit = "(unset GIT_CONFIG_PARAMETERS; git commit -q --allow-empty -m x)\n";
            let (bin, _) = fake_codex(&r, commit);
            let who = json!({"name": "Zoé d'Est", "email": "zoe@work"});
            let (sink, rx) = collecting();
            let id = start_run(
                StartSpec {
                    identity: Some(serde_json::from_value(who).unwrap()),
                    ..codex_spec(&bin, &r.task, "x", RunLevel::Write)
                },
                &ok,
                sink,
            )
            .unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "next").unwrap();
            until_turn_exit(&rx);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
            let by = hidden_cmd("git")
                .args(["log", "-2", "--format=%an %ae %cn"])
                .current_dir(&r.task)
                .output()
                .unwrap();
            let line = "Zoé d'Est zoe@work Zoé d'Est\n";
            assert_eq!(String::from_utf8_lossy(&by.stdout), line.repeat(2));
        }

        #[test]
        fn vibe_run_cannot_push() {
            let r = repo("vibe-nopush");
            let p = PushProbe::new(&r);
            let bin = fake_vibe(&r, &p.prefix());
            let (sink, rx) = collecting();
            let id = start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            p.assert_blocked(1);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_follow_up_turn_cannot_push() {
            let r = repo("vibe-nopush-follow");
            let p = PushProbe::new(&r);
            let bin = fake_vibe(&r, &p.prefix());
            let (sink, rx) = collecting();
            let id = start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Write), &ok, sink).unwrap();
            until_turn_exit(&rx);
            send_follow_up(id, "next").unwrap();
            until_turn_exit(&rx);
            p.assert_blocked(2);
            tauri::async_runtime::block_on(run_stop(id)).unwrap();
        }

        #[test]
        fn vibe_has_no_hook_env_and_no_claude_keys() {
            let _key = EnvGuard::set("ANTHROPIC_API_KEY", "x");
            let r = repo("vibe-env");
            let bin = fake(
                &r.root,
                "vibe",
                "cat >/dev/null; printf '%s|%s\\n' \"${GITWAND_SESSION:-none}\" \"${ANTHROPIC_API_KEY:-none}\"",
            );
            let (sink, rx) = collecting();
            start_run(vibe_spec(&bin, &r.task, "x", RunLevel::Read), &ok, sink).unwrap();
            let (lines, _) = until_exit(&rx);
            assert_eq!(lines[1], "none|none\n", "{lines:?}");
        }

        #[test]
        fn runs_parity_vibe_args() {
            for (level, budget, session) in [
                ("write", Some(2.0), json!({"new": VIBE_U})),
                ("read", None, json!({"resume": VIBE_U})),
            ] {
                let got = parity(
                    "vibe-args",
                    json!({"level":level,"maxTurns":30,"maxBudgetUsd":budget,"session":session,"outDir":"/D"}),
                )
                .unwrap();
                let sess = if level == "write" {
                    VibeSession::New(VIBE_U)
                } else {
                    VibeSession::Resume(VIBE_U)
                };
                let want = vibe_run_args(
                    parse_level(level).unwrap(),
                    &RunLimits {
                        max_turns: 30,
                        max_budget_usd: budget,
                    },
                    sess,
                    Path::new("/D"),
                );
                assert_eq!(got, json!({ "args": want }));
            }
        }

        #[test]
        fn runs_parity_vibe_auth_end_login_watch() {
            let oidc = r#"{"mechanism":"oidc"}"#;
            assert_eq!(
                parity("vibe-auth", json!({"file":oidc,"env":null})).unwrap(),
                json!({"login":"subscription"})
            );
            assert_eq!(
                parity("vibe-auth", json!({"file":oidc,"env":"api_key"})).unwrap(),
                json!({"login":"apiKey"})
            );
            assert_eq!(
                parity("vibe-auth", json!({"file":null,"env":null})).unwrap(),
                json!({"login":"unknown"})
            );
            let export = r#"{"outcome":"finished","steps":2}"#;
            assert_eq!(
                parity("vibe-end", json!({"export":export})).unwrap(),
                json!({"line": vibe_end_line(export)})
            );
            assert_eq!(
                parity("vibe-end", json!({"export":"nope"})).unwrap(),
                json!({"line": null})
            );
            assert_eq!(
                parity("agent-login", json!({"login":"apiKey"})).unwrap(),
                json!({"line": agent_login_line(LoginKind::ApiKey)})
            );
            let w = parity(
                "vibe-watch",
                json!({"expected":VIBE_U,"lines":["not json", SPIKE_FIRST_LINE]}),
            )
            .unwrap();
            assert_eq!(w, json!({"threadId":VIBE_U}));
            let w = parity(
                "vibe-watch",
                json!({"expected":VIBE_OTHER_U,"lines":[SPIKE_FIRST_LINE]}),
            )
            .unwrap();
            assert_eq!(w, json!({"threadId":null}));
        }

        #[test]
        fn opencode_floor_reads_the_version_and_the_serve_flags() {
            let r = repo("oc-floor");
            let mk = |name: &str, version: &str, help: &str| {
                fake(
                    &r.root,
                    name,
                    &format!("case \"$1\" in --version) {version};; serve) printf '{help}';; esac"),
                )
            };
            let flags = "  --hostname  host\\n  --port  port\\n";
            let good = mk("oc-good", "echo 'opencode v2.4.4'", flags);
            assert_eq!(opencode_floor(&good), Some(true));
            let old = mk("oc-old", "echo '1.17.11'", flags);
            assert_eq!(opencode_floor(&old), Some(false));
            let noflags = mk("oc-noflags", "echo '2.4.4'", "  --cors\\n");
            assert_eq!(opencode_floor(&noflags), Some(false));
            let broken = mk("oc-broken", "exit 1", flags);
            assert_eq!(opencode_floor(&broken), None);
            let junk = mk("oc-junk", "echo 'what'", flags);
            assert_eq!(opencode_floor(&junk), None);
        }

        #[test]
        fn run_agent_info_answers_for_opencode() {
            let r = repo("oc-info");
            let bin = fake(
                &r.root,
                "opencode",
                "case \"$1\" in --version) echo 'opencode v2.4.4';; serve) printf '  --hostname h\\n  --port p\\n';; esac",
            );
            let info = agent_info(RunAgent::Opencode, Some(bin));
            assert!(info.installed && info.supported && !info.platform_refused);
            assert_eq!(info.login, LoginKind::Unknown);
            let none = agent_info(RunAgent::Opencode, None);
            assert!(!none.installed && !none.supported);
        }

        const THREAD_STARTED: &str =
            r#"{"type":"thread.started","thread_id":"0000aaaa-0000-4000-8000-000000000001"}"#;
    }

    #[test]
    fn runs_parity_opencode_pure_parts() {
        use super::super::opencode_run as oc;
        use std::path::Path;
        assert_eq!(
            parity("opencode-rules", json!({"level":"read"})).unwrap(),
            json!({"rules": oc::opencode_rules(RunLevel::Read)})
        );
        let body = parity(
            "opencode-session",
            json!({"cwd":"/w","prompt":"Fix\nit","level":"write"}),
        )
        .unwrap();
        assert_eq!(
            body,
            json!({"body": oc::create_session_body(Path::new("/w"), "GitWand: Fix", RunLevel::Write)})
        );
        let s = "ses_Abc12345";
        let text =
            json!({"type":"session.text.ended","data":{"sessionID":s,"text":"hi"}}).to_string();
        let line = match oc::classify_event(&text, s) {
            oc::OcEvent::Deliver { line, .. } => line,
            _ => unreachable!(),
        };
        assert_eq!(
            parity("opencode-event", json!({"data":text,"session":s})).unwrap(),
            json!({"kind":"deliver","line":line,"end":false})
        );
        let end = json!({"type":"session.execution.failed","data":{"sessionID":s}}).to_string();
        assert_eq!(
            parity("opencode-event", json!({"data":end,"session":s})).unwrap()["end"],
            true
        );
        let ask =
            json!({"type":"permission.asked","data":{"sessionID":s,"id":"per_1","action":"edit",
            "resources":["a"],"metadata":{"k":1},"source":{"type":"tool","id":"call_1"}}})
            .to_string();
        assert_eq!(
            parity("opencode-event", json!({"data":ask,"session":s})).unwrap(),
            json!({"kind":"ask","id":"per_1","action":"edit","resources":["a"],"metadata":{"k":1},"toolId":"call_1"})
        );
        let replied =
            json!({"type":"permission.replied","data":{"sessionID":s,"requestID":"per_1"}})
                .to_string();
        assert_eq!(
            parity("opencode-event", json!({"data":replied,"session":s})).unwrap(),
            json!({"kind":"replied","requestId":"per_1"})
        );
        let step = json!({"type":"session.step.started","data":{"sessionID":s}}).to_string();
        assert_eq!(
            parity("opencode-event", json!({"data":step,"session":s})).unwrap(),
            json!({"kind":"stepStarted"})
        );
        assert_eq!(
            parity("opencode-event", json!({"data":"x","session":s})).unwrap(),
            json!({"kind":"drop"})
        );
        assert_eq!(
            parity("opencode-reply", json!({"decision":"allow"})).unwrap(),
            json!({"body":{"decision":"once"}})
        );
        assert_eq!(
            parity("opencode-reply", json!({"decision":"deny","reason":"no"})).unwrap(),
            json!({"body":{"decision":"reject","message":"no"}})
        );
        assert_eq!(
            parity("opencode-reply", json!({})).unwrap(),
            json!({"body": oc::reply_body(None)})
        );
        assert_eq!(
            parity(
                "opencode-listening",
                json!({"line":"server listening on http://127.0.0.1:4242"})
            )
            .unwrap(),
            json!({"port":4242})
        );
        assert_eq!(
            parity("opencode-listening", json!({"line":"nope"})).unwrap(),
            json!({"port":null})
        );
        let a = oc::PermissionAsk {
            id: "per_1".into(),
            action: "shell".into(),
            resources: vec!["ls".into()],
            metadata: json!({"command":"ls -la"}),
            tool_id: None,
        };
        assert_eq!(
            parity(
                "opencode-summary",
                json!({"permission":"shell","resources":["ls"],"metadata":{"command":"ls -la"},"cwd":"/w"})
            )
            .unwrap(),
            json!({"summary": oc::opencode_permission_summary(&a, Path::new("/w"))})
        );
        assert_eq!(
            parity("opencode-steps", json!({"max":1,"n":3})).unwrap(),
            json!({"markers":[null, r#"{"type":"gitwand/limit","limit":"turns","max":1}"#, null]})
        );
        let env = parity("opencode-env", json!({})).unwrap();
        assert_eq!(env, oc::env_parity());
        assert!(env
            .to_string()
            .contains("\"OPENCODE_DISABLE_PROJECT_CONFIG\""));
        assert_eq!(
            parity("opencode-update", json!({"level":"read"})).unwrap(),
            json!({"body": {"permissions": oc::opencode_rules(RunLevel::Read)}})
        );
        assert_eq!(
            parity("opencode-error", json!({"code":"prompt","text":"boom"})).unwrap(),
            json!({"line": oc::error_line("prompt", "boom")})
        );
    }
}
