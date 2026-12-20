//! Background runs: the per-CLI seam. Flags, the stream-json message format,
//! argument validation and the login probe live here; the process itself is a
//! pipe session of the terminal registry (`terminal.rs`).
//!
//! Nothing a user types ever goes in argv: the prompt and every follow-up are
//! written on stdin as stream-json user messages.

use super::ai::{
    binary_identity, help_mentions, output_within, resolve_claude_binary, resolve_codex_binary,
    stdout_within, AiCli,
};
use super::terminal::{self, EventSink, PipeSpec, TerminalEvent};
use crate::git::{hidden_cmd, safe_repo_path};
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
}

impl RunAgent {
    /// The session kind the terminal registry lists the run under.
    pub(crate) fn kind(self) -> &'static str {
        match self {
            RunAgent::Claude => "run:claude",
            RunAgent::Codex => "run:codex",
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

/// Codex: no dollar limit. Claude: unchanged (`check_limits`).
pub(crate) fn check_agent_limits(
    agent: RunAgent,
    max_turns: u32,
    budget: Option<f64>,
) -> Result<RunLimits, String> {
    if agent == RunAgent::Codex && budget.is_some() {
        return Err("Codex takes no dollar limit.".to_string());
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

// ── The commands ──────────────────────────────────────────────────────────

/// The install sentence the terminal gives when `claude` is missing.
const INSTALL_SENTENCE: &str =
    "Binaire `claude` introuvable. Installez-le avec `npm install -g @anthropic-ai/claude-code`.";

/// The terminal's own sentence for a missing `codex` (`terminal.rs`), kept
/// verbatim: one source per CLI.
const CODEX_INSTALL_SENTENCE: &str =
    "Binaire `codex` introuvable. Installez-le avec `npm install -g @openai/codex`.";

pub(crate) struct StartSpec {
    pub binary: String,
    pub task_path: String,
    pub agent: RunAgent,
    pub prompt: String,
    pub level: RunLevel,
    /// For Codex, `max_turns` is the step limit.
    pub limits: RunLimits,
    pub resume: Option<String>,
    /// `terminal::agent_args`' result: the per-launch hooks file (Claude only).
    pub settings: Vec<String>,
}

/// The cwd a run may use: `safe_repo_path(task_path, ".")`, a directory, and a
/// linked worktree (never the main checkout).
///
/// The task's repository is not needed: a task worktree may live outside the
/// repository folder, where `safe_repo_path(repo, task)` would refuse it.
pub(crate) fn run_cwd(task_path: &str) -> Result<PathBuf, String> {
    let cwd =
        safe_repo_path(task_path.trim(), ".").map_err(|e| format!("invalid task path: {e}"))?;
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

/// The environment of a run's process: the user's own, without the API keys
/// that would bypass the subscription login. Claude also gets the hook
/// variables; Codex gets none (no GitWand hooks for Codex runs). Codex's own
/// `OPENAI_API_KEY` / `CODEX_*` are left as the terminal leaves them.
fn run_command(agent: RunAgent, binary: &str, id: u64, args: &[String]) -> std::process::Command {
    let mut cmd = hidden_cmd(binary);
    for var in CLAUDE_AUTH_OVERRIDE_ENV {
        cmd.env_remove(var);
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
    }
}

/// Testable core of `run_start`: the binary is given, and `floor` is the
/// capability check (`Some(true)` = the CLI has every flag a run needs).
pub(crate) fn start_run(
    spec: StartSpec,
    floor: &dyn Fn(&str) -> Option<bool>,
    sink: EventSink,
) -> Result<u64, String> {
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
                    id,
                    cwd,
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
                    id,
                    cwd,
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
    }
    Ok(id)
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

/// How the CLI is logged in, with the run's environment, 10 s at most, cached
/// 5 minutes per binary identity and agent. Only the kind leaves this
/// function: Claude's `authMethod` and `apiProvider`, or the words of
/// `codex login status` (whose text may hold a masked key, and is dropped).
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
    };
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push((key, kind, Instant::now()));
    kind
}

/// Whether the agent is installed, new enough, and how it is logged in.
#[tauri::command]
pub(crate) async fn run_agent_info(agent: String) -> Result<RunAgentInfo, String> {
    let agent = parse_agent(&agent)?;
    tauri::async_runtime::spawn_blocking(move || {
        let binary = match agent {
            RunAgent::Claude => resolve_claude_binary(),
            RunAgent::Codex => resolve_codex_binary(),
        };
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
        };
        RunAgentInfo {
            installed: true,
            supported: floor == Some(true),
            login: login_kind(agent, &binary),
            platform_refused,
        }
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
    task_path: String,
    agent: String,
    prompt: String,
    level: String,
    max_turns: u32,
    max_budget_usd: Option<f64>,
    resume: Option<String>,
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
        check_resume_id(r)?;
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
        };
        start_run(
            StartSpec {
                binary,
                task_path,
                agent,
                prompt,
                level,
                limits,
                resume,
                settings,
            },
            &floor,
            Box::new(move |event| on_output.send(event).is_ok()),
        )
    })
    .await
    .map_err(|e| format!("run_start failed: {e}"))?
}

/// A follow-up. A Claude run takes one stream-json user message on its
/// stdin; a Codex run starts its next process on the same thread.
pub(crate) fn send_follow_up(id: u64, text: &str) -> Result<(), String> {
    let text = check_message(text)?;
    if terminal::is_per_turn(id) {
        terminal::start_next_turn(id, user_echo_line(&text), text)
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
/// reaches the tab.
#[tauri::command]
pub(crate) async fn run_stop(id: u64) -> Result<(), String> {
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
        other => Err(format!("unknown action: {other}")),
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
            parse_agent("vibe"),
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

    #[cfg(unix)]
    mod commands {
        use super::super::*;
        use std::collections::HashMap;
        use std::process::Command;

        fn git(dir: &Path, args: &[&str]) {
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
        struct Repo {
            root: PathBuf,
            main: PathBuf,
            task: PathBuf,
        }

        impl Drop for Repo {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        fn repo(name: &str) -> Repo {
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
            Repo {
                root,
                main,
                task: task.canonicalize().unwrap(),
            }
        }

        fn fake(dir: &Path, name: &str, body: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p.to_string_lossy().into_owned()
        }

        fn spec(binary: &str, task: &Path, prompt: &str) -> StartSpec {
            StartSpec {
                binary: binary.to_string(),
                task_path: task.to_string_lossy().into_owned(),
                agent: RunAgent::Claude,
                prompt: prompt.to_string(),
                level: RunLevel::Write,
                limits: RunLimits {
                    max_turns: 5,
                    max_budget_usd: Some(1.0),
                },
                resume: None,
                settings: Vec::new(),
            }
        }

        fn ok(_: &str) -> Option<bool> {
            Some(true)
        }

        fn collecting() -> (EventSink, std::sync::mpsc::Receiver<TerminalEvent>) {
            let (tx, rx) = std::sync::mpsc::channel();
            let sink: EventSink = Box::new(move |e| {
                let _ = tx.send(e);
                true
            });
            (sink, rx)
        }

        fn until_exit(rx: &std::sync::mpsc::Receiver<TerminalEvent>) -> (Vec<String>, Option<i32>) {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut lines = Vec::new();
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left).expect("no exit") {
                    TerminalEvent::Chunk { data } | TerminalEvent::Replay { data } => {
                        lines.push(data)
                    }
                    TerminalEvent::Exit { code } => return (lines, code),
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
                    kind: terminal::SpawnKind::Command {
                        command: "sleep 30".into(),
                        shell: Some("/bin/sh".into()),
                    },
                    env: HashMap::new(),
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
                    TerminalEvent::Exit { code } => panic!("exit {code:?}: {lines:?}"),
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
            std::env::set_var("ANTHROPIC_API_KEY", "x");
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

        const THREAD_STARTED: &str =
            r#"{"type":"thread.started","thread_id":"0000aaaa-0000-4000-8000-000000000001"}"#;
    }
}
