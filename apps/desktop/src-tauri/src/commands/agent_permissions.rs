//! Held `PermissionRequest` hooks: a short summary of the tool call for the
//! card, the decision JSON written back to Claude Code, a canonical form of a
//! tool input, detection of a permission hook that GitWand does not own (we
//! then leave the request alone), the hub of held requests, and the Tauri
//! commands the workspace answers them with.
//!
//! Nothing here does network I/O: the endpoint (`agent_hooks.rs`) holds the
//! connections. `has_foreign_permission_hook` only reads settings files.

use super::claude_hooks::MARKER;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) const DEFAULT_DENY: &str = "Denied from GitWand.";

/// Caps on what a summary carries, counted in chars.
const TEXT_CAP: usize = 16_384;
const JSON_CAP: usize = 4_096;
const REASON_CAP: usize = 500;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PermissionSummary {
    pub text: String,
    pub detail: Option<String>,
    pub truncated: bool,
    pub line_count: Option<u32>,
}

#[derive(Debug, Clone)]
pub(crate) enum Decision {
    Allow,
    Deny(String),
}

/// Keys sorted recursively, compact output.
pub(crate) fn canonical(v: &Value) -> String {
    fn sorted(v: &Value) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                let mut out = Map::new();
                for k in keys {
                    out.insert(k.clone(), sorted(&m[k]));
                }
                Value::Object(out)
            }
            Value::Array(a) => Value::Array(a.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    // Without `preserve_order`, `Map` is already key-sorted; the rebuild keeps
    // that true if the feature is ever enabled.
    sorted(v).to_string()
}

fn cap(s: &str, max: usize) -> (String, bool) {
    match s.char_indices().nth(max) {
        Some((i, _)) => (s[..i].to_string(), true),
        None => (s.to_string(), false),
    }
}

fn str_field<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

pub(crate) fn display_path(path: &str, cwd: Option<&Path>) -> String {
    if let Some(cwd) = cwd {
        if let Ok(rel) = Path::new(path).strip_prefix(cwd) {
            let rel = rel.to_string_lossy();
            if !rel.is_empty() {
                return rel.into_owned();
            }
        }
    }
    path.to_string()
}

pub(crate) fn plain(text: &str, detail: Option<String>) -> PermissionSummary {
    let (text, truncated) = cap(text, TEXT_CAP);
    PermissionSummary {
        text,
        detail,
        truncated,
        line_count: None,
    }
}

pub(crate) fn json_summary(text: String, detail: Option<String>) -> PermissionSummary {
    let (text, t1) = cap(&text, JSON_CAP);
    let (detail, t2) = match detail {
        Some(d) => {
            let (d, t) = cap(&d, JSON_CAP);
            (Some(d), t)
        }
        None => (None, false),
    };
    PermissionSummary {
        text,
        detail,
        truncated: t1 || t2,
        line_count: None,
    }
}

pub(crate) fn summarize(tool_name: &str, input: &Value, cwd: Option<&Path>) -> PermissionSummary {
    match tool_name {
        "Bash" => {
            if let Some(cmd) = str_field(input, "command") {
                let (detail, cut) = match str_field(input, "description") {
                    Some(d) => {
                        let (d, cut) = cap(d, JSON_CAP);
                        (Some(d), cut)
                    }
                    None => (None, false),
                };
                let mut s = plain(cmd, detail);
                s.truncated |= cut;
                return s;
            }
        }
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => {
            let path = str_field(input, "file_path").or_else(|| str_field(input, "notebook_path"));
            if let Some(path) = path {
                let mut s = plain(&display_path(path, cwd), None);
                if tool_name == "Write" {
                    s.line_count = str_field(input, "content")
                        .map(|c| u32::try_from(c.lines().count()).unwrap_or(u32::MAX));
                }
                return s;
            }
        }
        "WebFetch" => {
            if let Some(url) = str_field(input, "url") {
                return plain(url, None);
            }
        }
        "WebSearch" => {
            if let Some(q) = str_field(input, "query") {
                return plain(q, None);
            }
        }
        _ => {}
    }
    if let Some(rest) = tool_name.strip_prefix("mcp__") {
        let (server, tool) = rest.split_once("__").unwrap_or((rest, ""));
        return json_summary(format!("{server} · {tool}"), Some(canonical(input)));
    }
    json_summary(canonical(input), None)
}

/// The deny message sent to an agent: trimmed and capped, or the default.
fn deny_message(reason: &str) -> String {
    let trimmed = reason.trim();
    if trimmed.is_empty() {
        DEFAULT_DENY.to_string()
    } else {
        cap(trimmed, REASON_CAP).0
    }
}

pub(crate) fn decision_json(d: &Decision) -> String {
    let decision = match d {
        Decision::Allow => json!({ "behavior": "allow" }),
        Decision::Deny(reason) => json!({ "behavior": "deny", "message": deny_message(reason) }),
    };
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } })
        .to_string()
}

/// Nearest ancestor of `cwd` (itself included) holding a `.git` file or dir.
fn git_root(cwd: &Path) -> Option<PathBuf> {
    cwd.ancestors()
        .find(|d| d.join(".git").exists())
        .map(Path::to_path_buf)
}

fn file_has_foreign_permission_hook(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(root) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let Some(groups) = root
        .get("hooks")
        .and_then(|h| h.get("PermissionRequest"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    groups
        .iter()
        .filter_map(|g| g.get("hooks").and_then(Value::as_array))
        .flatten()
        .filter_map(|h| h.get("command").and_then(Value::as_str))
        .any(|c| !c.contains(MARKER))
}

/// True when a settings file Claude Code would read for a session in `cwd`
/// declares a `PermissionRequest` hook that GitWand did not install. Without a
/// config dir (no home) only the project files are read; without a `cwd` only
/// the config dir's.
pub(crate) fn has_foreign_permission_hook(config_dir: Option<&Path>, cwd: Option<&Path>) -> bool {
    let mut files: Vec<PathBuf> = Vec::new();
    if let Some(config_dir) = config_dir {
        files.push(config_dir.join("settings.json"));
        files.push(config_dir.join("settings.local.json"));
    }
    if let Some(cwd) = cwd {
        let mut dirs: Vec<PathBuf> = vec![cwd.to_path_buf()];
        if let Some(root) = git_root(cwd) {
            if root != cwd {
                dirs.push(root);
            }
        }
        for d in dirs {
            files.push(d.join(".claude").join("settings.json"));
            files.push(d.join(".claude").join("settings.local.json"));
        }
    }
    files.iter().any(|f| file_has_foreign_permission_hook(f))
}

const CACHE_TTL: Duration = Duration::from_secs(5);

type CacheKey = (Option<PathBuf>, Option<PathBuf>);

fn cache() -> &'static Mutex<HashMap<CacheKey, (Instant, bool)>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<CacheKey, (Instant, bool)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `has_foreign_permission_hook`, remembered for 5 s per `(config_dir, cwd)`.
pub(crate) fn has_foreign_permission_hook_cached(
    config_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> bool {
    has_foreign_permission_hook_cached_at(config_dir, cwd, Instant::now())
}

fn has_foreign_permission_hook_cached_at(
    config_dir: Option<&Path>,
    cwd: Option<&Path>,
    now: Instant,
) -> bool {
    let key = (
        config_dir.map(Path::to_path_buf),
        cwd.map(Path::to_path_buf),
    );
    if let Ok(map) = cache().lock() {
        if let Some((at, v)) = map.get(&key) {
            if now.saturating_duration_since(*at) < CACHE_TTL {
                return *v;
            }
        }
    }
    let v = has_foreign_permission_hook(config_dir, cwd);
    if let Ok(mut map) = cache().lock() {
        map.retain(|_, (at, _)| now.saturating_duration_since(*at) < CACHE_TTL);
        map.insert(key, (now, v));
    }
    v
}

// ---------------------------------------------------------------------------
// The hub: held requests and how they get resolved. No I/O; the HTTP endpoint
// (Task 3) holds a `Receiver` per request and writes whatever arrives on it.
// ---------------------------------------------------------------------------

/// How long a request is held before it is released with no decision.
pub(crate) const HOLD: Duration = Duration::from_secs(3600);
/// How long the front may stay detached (webview reload) before every held
/// request is released.
pub(crate) const DETACH_GRACE: Duration = Duration::from_secs(30);
/// Most requests held at once; beyond that the hook gets a 204 at once.
pub(crate) const MAX_HELD: usize = 16;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PermissionRequestInfo {
    pub request_id: String,
    pub session_id: u64,
    pub tool_name: String,
    pub summary: PermissionSummary,
    /// Milliseconds since the UNIX epoch.
    pub received_at: u64,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ResolvedBy {
    Gitwand,
    Terminal,
    Exited,
    Timeout,
    Detached,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum PermissionEvent {
    Added {
        request: PermissionRequestInfo,
    },
    Resolved {
        #[serde(rename = "requestId")]
        request_id: String,
        by: ResolvedBy,
    },
}

/// What the held hook connection is told when its request is resolved.
#[derive(Debug)]
pub(crate) enum Outcome {
    /// The JSON body to answer with (HTTP 200).
    Decision(String),
    /// Nothing to write (HTTP 204): the terminal, a timeout, etc. took over.
    NoDecision,
    /// The answer of an agent GitWand answers itself (OpenCode). A deny carries
    /// the message as `decision_json` words it (trimmed, capped, never empty).
    Verdict(Decision),
}

/// How a held request's answer is delivered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AnswerFormat {
    ClaudeHook,
    Verdict,
}

struct Held {
    format: AnswerFormat,
    info: PermissionRequestInfo,
    /// `canonical(tool_input)`, compared with the later `PostToolUse` or
    /// `PostToolUseFailure`.
    input: String,
    held_at: Instant,
    tx: mpsc::Sender<Outcome>,
}

struct HubState {
    held: Vec<Held>, // insertion order = oldest first
    attached: bool,
    detached_since: Option<Instant>,
    /// Events in mutation order: pushed while the state lock is held, so
    /// `Added` always precedes the `Resolved` of the same request.
    queue: VecDeque<PermissionEvent>,
    /// A thread is delivering `queue` to the sink.
    draining: bool,
}

pub(crate) struct PermissionHub {
    state: Mutex<HubState>,
    sink: Box<dyn Fn(PermissionEvent) + Send + Sync>,
}

fn new_request_id() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        // Practically unreachable; keep ids unique even so.
        static N: AtomicU64 = AtomicU64::new(1);
        let n = N.fetch_add(1, Ordering::Relaxed) as u128;
        let t = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes = (t ^ (n << 64) ^ n).to_le_bytes();
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl PermissionHub {
    pub(crate) fn new(sink: impl Fn(PermissionEvent) + Send + Sync + 'static) -> Self {
        PermissionHub {
            state: Mutex::new(HubState {
                held: Vec::new(),
                attached: false,
                detached_since: None,
                queue: VecDeque::new(),
                draining: false,
            }),
            sink: Box::new(sink),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HubState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Deliver queued events to the sink, one thread at a time, in queue
    /// order, never under the state lock. A call made from inside the sink
    /// (re-entrancy) or while another thread is delivering only enqueues: the
    /// active deliverer picks the events up, so nothing deadlocks and the
    /// order is the order of the mutations.
    ///
    /// Consequence: the delivering thread also delivers events queued by other
    /// threads meanwhile. That only costs latency for that thread; the Tauri
    /// sink is a cheap emit.
    fn flush(&self) {
        // Resets `draining` if the sink panics; the normal exit clears it in
        // the same critical section that finds the queue empty.
        struct Guard<'a> {
            hub: &'a PermissionHub,
            finished: bool,
        }
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                if !self.finished {
                    self.hub.lock().draining = false;
                }
            }
        }
        {
            let mut st = self.lock();
            if st.draining || st.queue.is_empty() {
                return;
            }
            st.draining = true;
        }
        let mut guard = Guard {
            hub: self,
            finished: false,
        };
        loop {
            let event = {
                let mut st = self.lock();
                match st.queue.pop_front() {
                    Some(e) => e,
                    None => {
                        st.draining = false;
                        guard.finished = true;
                        return;
                    }
                }
            };
            (self.sink)(event);
        }
    }

    /// Queue the `Resolved` event of a released request (state lock held).
    fn queue_release(st: &mut HubState, h: &Held, by: ResolvedBy) {
        st.queue.push_back(PermissionEvent::Resolved {
            request_id: h.info.request_id.clone(),
            by,
        });
    }

    /// Tell the held connections there is nothing to write. Called with no lock
    /// held; a send fails harmlessly when the connection is gone.
    fn send_no_decision(released: Vec<Held>) {
        for h in released {
            let _ = h.tx.send(Outcome::NoDecision);
        }
    }

    pub(crate) fn attach(&self) {
        let mut st = self.lock();
        st.attached = true;
        st.detached_since = None;
    }

    pub(crate) fn detach(&self, now: Instant) {
        let mut st = self.lock();
        st.attached = false;
        st.detached_since.get_or_insert(now);
    }

    pub(crate) fn is_attached(&self) -> bool {
        self.lock().attached
    }

    /// Hold a request. `None` when no front is attached or `MAX_HELD` is
    /// reached (the caller then answers 204 at once).
    ///
    /// The receiver yields one `Outcome`. If it reports `Disconnected` instead
    /// (the request was closed with `client_gone`), the holder must write
    /// nothing.
    pub(crate) fn hold(
        &self,
        session_id: u64,
        tool_name: &str,
        tool_input: Value,
        summary: PermissionSummary,
        now: Instant,
    ) -> Option<(String, mpsc::Receiver<Outcome>)> {
        self.hold_as(
            AnswerFormat::ClaudeHook,
            session_id,
            tool_name,
            tool_input,
            summary,
            now,
        )
    }

    /// As `hold`, but `answer` sends `Outcome::Verdict` (OpenCode runs).
    pub(crate) fn hold_verdict(
        &self,
        session_id: u64,
        tool_name: &str,
        tool_input: Value,
        summary: PermissionSummary,
        now: Instant,
    ) -> Option<(String, mpsc::Receiver<Outcome>)> {
        self.hold_as(
            AnswerFormat::Verdict,
            session_id,
            tool_name,
            tool_input,
            summary,
            now,
        )
    }

    fn hold_as(
        &self,
        format: AnswerFormat,
        session_id: u64,
        tool_name: &str,
        tool_input: Value,
        summary: PermissionSummary,
        now: Instant,
    ) -> Option<(String, mpsc::Receiver<Outcome>)> {
        let input = canonical(&tool_input);
        let (tx, rx) = mpsc::channel();
        let id = {
            let mut st = self.lock();
            if !st.attached || st.held.len() >= MAX_HELD {
                return None;
            }
            let info = PermissionRequestInfo {
                request_id: new_request_id(),
                session_id,
                tool_name: tool_name.to_string(),
                summary,
                received_at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            };
            let id = info.request_id.clone();
            st.queue.push_back(PermissionEvent::Added {
                request: info.clone(),
            });
            st.held.push(Held {
                format,
                info,
                input,
                held_at: now,
                tx,
            });
            id
        };
        self.flush();
        Some((id, rx))
    }

    /// Answer a held request. `false` when it is not (or no longer) pending.
    pub(crate) fn answer(&self, request_id: &str, d: Decision) -> bool {
        let held = {
            let mut st = self.lock();
            let Some(i) = st.held.iter().position(|h| h.info.request_id == request_id) else {
                return false;
            };
            let h = st.held.remove(i);
            Self::queue_release(&mut st, &h, ResolvedBy::Gitwand);
            h
        };
        let outcome = match held.format {
            AnswerFormat::ClaudeHook => Outcome::Decision(decision_json(&d)),
            AnswerFormat::Verdict => Outcome::Verdict(match d {
                Decision::Allow => Decision::Allow,
                Decision::Deny(reason) => Decision::Deny(deny_message(&reason)),
            }),
        };
        let _ = held.tx.send(outcome);
        self.flush();
        true
    }

    /// A request resolved outside GitWand (another client of the agent):
    /// released as `Terminal`, with nothing to write.
    #[allow(dead_code)] // first caller: the OpenCode driver
    pub(crate) fn resolved_elsewhere(&self, request_id: &str) {
        let held = {
            let mut st = self.lock();
            let Some(i) = st.held.iter().position(|h| h.info.request_id == request_id) else {
                return;
            };
            let h = st.held.remove(i);
            Self::queue_release(&mut st, &h, ResolvedBy::Terminal);
            h
        };
        Self::send_no_decision(vec![held]);
        self.flush();
    }

    /// A hook event of a session: the terminal answered, or moved on. A tool
    /// that ran (answered "Yes" in the terminal) ends with `PostToolUse`, or
    /// `PostToolUseFailure` when it failed: both close the same call.
    pub(crate) fn on_event(&self, session_id: u64, event: &str, call: Option<(&str, &Value)>) {
        let wanted = match event {
            "PostToolUse" | "PostToolUseFailure" => match call {
                Some((name, input)) => Some((name, canonical(input))),
                None => return,
            },
            "UserPromptSubmit" | "Stop" | "SessionEnd" => None,
            _ => return,
        };
        let released = {
            let mut st = self.lock();
            let taken: Vec<Held> = match &wanted {
                Some((name, input)) => {
                    match st.held.iter().position(|h| {
                        h.info.session_id == session_id
                            && h.info.tool_name == *name
                            && h.input == *input
                    }) {
                        Some(i) => vec![st.held.remove(i)],
                        None => return,
                    }
                }
                None => {
                    let (mine, rest): (Vec<Held>, Vec<Held>) = std::mem::take(&mut st.held)
                        .into_iter()
                        .partition(|h| h.info.session_id == session_id);
                    st.held = rest;
                    mine
                }
            };
            for h in &taken {
                Self::queue_release(&mut st, h, ResolvedBy::Terminal);
            }
            taken
        };
        Self::send_no_decision(released);
        self.flush();
    }

    pub(crate) fn has_pending(&self, session_id: u64) -> bool {
        self.lock()
            .held
            .iter()
            .any(|h| h.info.session_id == session_id)
    }

    /// The hook's connection closed while held: the terminal took over. Nothing
    /// is sent; the dropped sender makes the receiver report `Disconnected`.
    pub(crate) fn client_gone(&self, request_id: &str) {
        {
            let mut st = self.lock();
            let Some(i) = st.held.iter().position(|h| h.info.request_id == request_id) else {
                return;
            };
            let h = st.held.remove(i);
            Self::queue_release(&mut st, &h, ResolvedBy::Terminal);
        }
        self.flush();
    }

    /// The session's terminal is gone.
    pub(crate) fn session_exited(&self, session_id: u64) {
        let released = {
            let mut st = self.lock();
            let (mine, rest): (Vec<Held>, Vec<Held>) = std::mem::take(&mut st.held)
                .into_iter()
                .partition(|h| h.info.session_id == session_id);
            st.held = rest;
            for h in &mine {
                Self::queue_release(&mut st, h, ResolvedBy::Exited);
            }
            mine
        };
        Self::send_no_decision(released);
        self.flush();
    }

    /// Periodic housekeeping: expire old holds, and release everything when
    /// the front has been detached for the whole grace.
    pub(crate) fn tick(&self, now: Instant) {
        let released = {
            let mut st = self.lock();
            let detached_out = !st.attached
                && st
                    .detached_since
                    .is_some_and(|t| now.saturating_duration_since(t) >= DETACH_GRACE);
            let mut released = Vec::new();
            let mut keep = Vec::new();
            for h in std::mem::take(&mut st.held) {
                let by = if detached_out {
                    Some(ResolvedBy::Detached)
                } else if now.saturating_duration_since(h.held_at) >= HOLD {
                    Some(ResolvedBy::Timeout)
                } else {
                    None
                };
                match by {
                    Some(by) => {
                        Self::queue_release(&mut st, &h, by);
                        released.push(h);
                    }
                    None => keep.push(h),
                }
            }
            st.held = keep;
            released
        };
        Self::send_no_decision(released);
        self.flush();
    }

    /// Held requests, oldest first.
    pub(crate) fn pending(&self) -> Vec<PermissionRequestInfo> {
        self.lock().held.iter().map(|h| h.info.clone()).collect()
    }
}

pub(crate) static HUB: OnceLock<PermissionHub> = OnceLock::new();

/// The installed hub, for the run drivers that hold requests themselves.
#[allow(dead_code)] // first caller: the OpenCode driver
pub(crate) fn global_hub() -> Option<&'static PermissionHub> {
    HUB.get()
}

pub(crate) fn install_hub(hub: PermissionHub) {
    let _ = HUB.set(hub);
}

/// A PTY session ended: release what it still has held.
pub(crate) fn session_ended(session_id: u64) {
    if let Some(hub) = HUB.get() {
        hub.session_exited(session_id);
    }
}

/// The process-wide hub for tests, with a sink that records every event (see
/// `global_test_events`). Nothing in production code runs under `cfg(test)`,
/// so no other hub is ever installed in a test binary.
#[cfg(test)]
pub(crate) fn global_hub_for_tests() -> &'static PermissionHub {
    HUB.get_or_init(|| {
        PermissionHub::new(|e| {
            global_events()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(e)
        })
    })
}

#[cfg(test)]
fn global_events() -> &'static Mutex<Vec<PermissionEvent>> {
    static EVENTS: OnceLock<Mutex<Vec<PermissionEvent>>> = OnceLock::new();
    EVENTS.get_or_init(|| Mutex::new(Vec::new()))
}

#[cfg(test)]
pub(crate) fn global_test_events() -> Vec<PermissionEvent> {
    global_events()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// `agent_permission_answer` on a given hub. `Err` only for a decision that is
/// neither `allow` nor `deny`; a request no longer held is `notPending`.
fn answer_on(
    hub: Option<&PermissionHub>,
    request_id: &str,
    decision: &str,
    reason: Option<String>,
) -> Result<&'static str, String> {
    let d = match decision {
        "allow" => Decision::Allow,
        "deny" => Decision::Deny(reason.unwrap_or_default()),
        other => return Err(format!("unknown decision: {other}")),
    };
    Ok(match hub {
        Some(hub) if hub.answer(request_id, d) => "answered",
        _ => "notPending",
    })
}

/// The workspace answers permission requests: hold them from now on.
#[tauri::command]
pub(crate) fn agent_permissions_attach() {
    if let Some(hub) = HUB.get() {
        hub.attach();
    }
}

/// The workspace went away. What is held stays for `DETACH_GRACE`.
#[tauri::command]
pub(crate) fn agent_permissions_detach() {
    if let Some(hub) = HUB.get() {
        hub.detach(Instant::now());
    }
}

/// Held requests, oldest first (a reloaded workspace shows them again).
#[tauri::command]
pub(crate) fn agent_permissions_pending() -> Vec<PermissionRequestInfo> {
    HUB.get().map(PermissionHub::pending).unwrap_or_default()
}

/// `"answered"` or `"notPending"`.
#[tauri::command]
pub(crate) fn agent_permission_answer(
    request_id: String,
    decision: String,
    reason: Option<String>,
) -> Result<&'static str, String> {
    answer_on(HUB.get(), &request_id, &decision, reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct TempDir(PathBuf);
    impl std::ops::Deref for TempDir {
        type Target = PathBuf;
        fn deref(&self) -> &PathBuf {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn temp_dir() -> TempDir {
        static N: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!(
            "gitwand-agent-perms-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        TempDir(d)
    }

    #[test]
    fn bash_summary() {
        let s = summarize(
            "Bash",
            &json!({"command":"npm i","description":"Install"}),
            None,
        );
        assert_eq!(s.text, "npm i");
        assert_eq!(s.detail.as_deref(), Some("Install"));
        assert!(!s.truncated);
        assert_eq!(s.line_count, None);
    }

    #[test]
    fn long_description_is_truncated() {
        let s = summarize(
            "Bash",
            &json!({"command":"ls","description":"d".repeat(5_000)}),
            None,
        );
        assert_eq!(s.detail.unwrap().chars().count(), 4_096);
        assert!(s.truncated);
    }

    #[test]
    fn file_tools_are_relative_to_cwd() {
        let cwd = Path::new("/r");
        for tool in ["Edit", "MultiEdit", "Write", "NotebookEdit"] {
            let s = summarize(tool, &json!({"file_path":"/r/src/a.ts"}), Some(cwd));
            assert_eq!(s.text, "src/a.ts", "{tool}");
            assert_eq!(s.line_count, None, "{tool}");
            let s = summarize(tool, &json!({"file_path":"/other/a.ts"}), Some(cwd));
            assert_eq!(s.text, "/other/a.ts", "{tool}");
        }
        let content = "l\n".repeat(12);
        let s = summarize(
            "Write",
            &json!({"file_path":"/r/a","content":content}),
            Some(cwd),
        );
        assert_eq!(s.detail, None);
        assert_eq!(s.line_count, Some(12));
    }

    #[test]
    fn web_and_mcp() {
        assert_eq!(
            summarize("WebFetch", &json!({"url":"https://x.dev"}), None).text,
            "https://x.dev"
        );
        assert_eq!(
            summarize("WebFetch", &json!({"url":"https://x.dev"}), None).line_count,
            None
        );
        assert_eq!(
            summarize("WebSearch", &json!({"query":"rust"}), None).text,
            "rust"
        );
        assert_eq!(
            summarize("WebSearch", &json!({"query":"rust"}), None).line_count,
            None
        );
        let input = json!({"b":1,"a":2});
        let s = summarize("mcp__srv__do", &input, None);
        assert_eq!(s.text, "srv · do");
        assert_eq!(s.detail, Some(canonical(&input)));
        assert_eq!(s.line_count, None);
    }

    #[test]
    fn other_tool_is_compact_json() {
        let s = summarize("Glob", &json!({"pattern":"*.rs","path":"/x"}), None);
        assert_eq!(s.text, r#"{"path":"/x","pattern":"*.rs"}"#);
        assert!(!s.truncated);
        assert_eq!(s.line_count, None);
    }

    #[test]
    fn long_command_is_truncated() {
        let cmd = "é".repeat(16_385);
        let s = summarize("Bash", &json!({ "command": cmd }), None);
        assert_eq!(s.text.chars().count(), 16_384);
        assert!(s.truncated);
    }

    #[test]
    fn long_json_is_truncated() {
        let s = summarize("Glob", &json!({"pattern":"x".repeat(5_000)}), None);
        assert_eq!(s.text.chars().count(), 4_096);
        assert!(s.truncated);
        assert_eq!(s.line_count, None);
    }

    #[test]
    fn allow_json_exact() {
        assert_eq!(
            decision_json(&Decision::Allow),
            r#"{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}"#
        );
    }

    #[test]
    fn deny_json_escapes_and_caps() {
        let v: Value =
            serde_json::from_str(&decision_json(&Decision::Deny("a\"b\nc".into()))).unwrap();
        assert_eq!(v["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert_eq!(v["hookSpecificOutput"]["decision"]["message"], "a\"b\nc");
        let v: Value =
            serde_json::from_str(&decision_json(&Decision::Deny("x".repeat(2_000)))).unwrap();
        let m = v["hookSpecificOutput"]["decision"]["message"]
            .as_str()
            .unwrap();
        assert_eq!(m.chars().count(), 500);
        let v: Value =
            serde_json::from_str(&decision_json(&Decision::Deny("é".repeat(600)))).unwrap();
        let m = v["hookSpecificOutput"]["decision"]["message"]
            .as_str()
            .unwrap();
        assert_eq!(m.chars().count(), 500);
        let v: Value = serde_json::from_str(&decision_json(&Decision::Deny("  ".into()))).unwrap();
        assert_eq!(v["hookSpecificOutput"]["decision"]["message"], DEFAULT_DENY);
    }

    #[test]
    fn canonical_ignores_key_order() {
        assert_eq!(
            canonical(&json!({"b":1,"a":{"d":2,"c":3}})),
            canonical(&json!({"a":{"c":3,"d":2},"b":1}))
        );
        assert_eq!(
            canonical(&json!({"b":1,"a":{"d":2,"c":3}})),
            r#"{"a":{"c":3,"d":2},"b":1}"#
        );
    }

    fn perm_settings(command: &str) -> String {
        json!({"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"command","command":command}]}]}})
            .to_string()
    }

    fn put(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn foreign_hook_detection() {
        let cfg = temp_dir();
        let proj = temp_dir();
        let cwd = proj.join("pkg/sub");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(proj.join(".git")).unwrap();
        let foreign = perm_settings("my-hook.sh");
        let ours = perm_settings(&format!("curl x {MARKER}"));

        assert!(!has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));

        put(&cfg.join("settings.json"), &ours);
        assert!(!has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));

        put(&cfg.join("settings.local.json"), &foreign);
        assert!(has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));
        std::fs::remove_file(cfg.join("settings.local.json")).unwrap();
        assert!(!has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));

        put(&cwd.join(".claude/settings.json"), &foreign);
        assert!(has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));
        std::fs::remove_file(cwd.join(".claude/settings.json")).unwrap();

        put(&proj.join(".claude/settings.local.json"), &foreign);
        assert!(has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));
        put(&proj.join(".claude/settings.local.json"), "{ not json");
        assert!(!has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(cwd.as_path())
        ));

        // A `.git` file (worktree) also marks the root.
        let wt = temp_dir();
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere").unwrap();
        std::fs::create_dir_all(wt.join("a")).unwrap();
        put(&wt.join(".claude/settings.json"), &foreign);
        assert!(has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(wt.join("a").as_path())
        ));
    }

    #[test]
    fn cwd_equal_to_git_root_still_detects() {
        let cfg = temp_dir();
        let proj = temp_dir();
        std::fs::create_dir_all(proj.join(".git")).unwrap();
        assert!(!has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(proj.as_path())
        ));
        put(
            &proj.join(".claude/settings.json"),
            &perm_settings("my-hook.sh"),
        );
        assert!(has_foreign_permission_hook(
            Some(cfg.as_path()),
            Some(proj.as_path())
        ));
    }

    #[test]
    fn cached_answer_holds_for_the_ttl() {
        let cfg = temp_dir();
        let proj = temp_dir();
        let t0 = Instant::now();
        assert!(!has_foreign_permission_hook_cached_at(
            Some(cfg.as_path()),
            Some(proj.as_path()),
            t0
        ));
        put(&cfg.join("settings.json"), &perm_settings("my-hook.sh"));
        let t1 = t0 + Duration::from_secs(4);
        assert!(!has_foreign_permission_hook_cached_at(
            Some(cfg.as_path()),
            Some(proj.as_path()),
            t1
        ));
        let t2 = t0 + Duration::from_secs(6);
        assert!(has_foreign_permission_hook_cached_at(
            Some(cfg.as_path()),
            Some(proj.as_path()),
            t2
        ));
    }

    // ---- hub ----

    type Events = Arc<Mutex<Vec<PermissionEvent>>>;

    fn hub() -> (PermissionHub, Events) {
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let h = PermissionHub::new(move |e| sink.lock().unwrap().push(e));
        (h, events)
    }

    fn summ() -> PermissionSummary {
        plain("x", None)
    }

    fn hold(
        h: &PermissionHub,
        sid: u64,
        tool: &str,
        input: Value,
        t: Instant,
    ) -> (String, mpsc::Receiver<Outcome>) {
        h.hold(sid, tool, input, summ(), t).expect("held")
    }

    fn resolved(events: &Events) -> Vec<(String, ResolvedBy)> {
        events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                PermissionEvent::Resolved { request_id, by } => Some((request_id.clone(), *by)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn hold_requires_attach() {
        let (h, events) = hub();
        let t = Instant::now();
        assert!(h.hold(1, "Bash", json!({}), summ(), t).is_none());
        assert!(events.lock().unwrap().is_empty());
        h.attach();
        assert!(h.is_attached());
        assert!(h.hold(1, "Bash", json!({}), summ(), t).is_some());
    }

    #[test]
    fn hold_emits_added_and_pending_lists_it() {
        let (h, events) = hub();
        h.attach();
        let (id, _rx) = hold(&h, 7, "Bash", json!({"command":"ls"}), Instant::now());
        let p = h.pending();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].request_id, id);
        assert_eq!(p[0].session_id, 7);
        assert_eq!(p[0].tool_name, "Bash");
        assert!(p[0].received_at > 1_700_000_000_000);
        assert!(h.has_pending(7));
        assert!(!h.has_pending(8));
        let ev = events.lock().unwrap();
        assert_eq!(ev.len(), 1);
        match &ev[0] {
            PermissionEvent::Added { request } => assert_eq!(request.request_id, id),
            _ => panic!("expected Added"),
        }
    }

    #[test]
    fn answer_allow_sends_decision_json() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert!(h.answer(&id, Decision::Allow));
        match rx.try_recv().unwrap() {
            Outcome::Decision(j) => assert_eq!(j, decision_json(&Decision::Allow)),
            _ => panic!("expected a decision"),
        }
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Gitwand)]);
        assert!(h.pending().is_empty());
    }

    fn hold_v(h: &PermissionHub, sid: u64, t: Instant) -> (String, mpsc::Receiver<Outcome>) {
        h.hold_verdict(sid, "bash", json!({}), summ(), t)
            .expect("held")
    }

    #[test]
    fn verdict_hold_answers_a_decision() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold_v(&h, 1, Instant::now());
        assert!(h.answer(&id, Decision::Allow));
        assert!(matches!(
            rx.try_recv().unwrap(),
            Outcome::Verdict(Decision::Allow)
        ));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Gitwand)]);
        let (id, rx) = hold_v(&h, 1, Instant::now());
        assert!(h.answer(&id, Decision::Deny("no".into())));
        match rx.try_recv().unwrap() {
            Outcome::Verdict(Decision::Deny(r)) => assert_eq!(r, "no"),
            other => panic!("expected a deny verdict, got {other:?}"),
        }
        let (id, rx) = hold_v(&h, 1, Instant::now());
        assert!(h.answer(&id, Decision::Deny("  ".into())));
        match rx.try_recv().unwrap() {
            Outcome::Verdict(Decision::Deny(r)) => assert_eq!(r, DEFAULT_DENY),
            other => panic!("expected a deny verdict, got {other:?}"),
        }
    }

    #[test]
    fn verdict_hold_times_out_to_no_decision() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let (id, rx) = hold_v(&h, 1, t);
        h.tick(t + HOLD);
        assert!(matches!(rx.try_recv().unwrap(), Outcome::NoDecision));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Timeout)]);
    }

    #[test]
    fn verdict_hold_released_when_the_session_exits() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold_v(&h, 4, Instant::now());
        h.session_exited(4);
        assert!(matches!(rx.try_recv().unwrap(), Outcome::NoDecision));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Exited)]);
    }

    #[test]
    fn resolved_elsewhere_queues_terminal_and_releases() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold_v(&h, 1, Instant::now());
        h.resolved_elsewhere(&id);
        assert!(matches!(rx.try_recv().unwrap(), Outcome::NoDecision));
        assert_eq!(resolved(&events), vec![(id.clone(), ResolvedBy::Terminal)]);
        assert!(h.pending().is_empty());
        // Unknown or already resolved: nothing happens.
        h.resolved_elsewhere(&id);
        h.resolved_elsewhere("nope");
        assert_eq!(resolved(&events).len(), 1);
    }

    #[test]
    fn answer_twice_is_not_pending() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert!(h.answer(&id, Decision::Deny("no".into())));
        assert!(!h.answer(&id, Decision::Allow));
        assert!(!h.answer("nope", Decision::Allow));
        assert!(matches!(rx.try_recv().unwrap(), Outcome::Decision(_)));
        assert!(rx.try_recv().is_err());
        assert_eq!(resolved(&events).len(), 1);
    }

    #[test]
    fn answer_with_dropped_receiver_still_counts() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        drop(rx);
        assert!(h.answer(&id, Decision::Allow));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Gitwand)]);
    }

    #[test]
    fn post_tool_use_closes_only_the_identical_call() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let (_a, rx_a) = hold(&h, 1, "Bash", json!({"command":"rm x"}), t);
        let (b, rx_b) = hold(&h, 1, "Bash", json!({"command":"ls"}), t);
        let other = json!({"command":"echo"});
        h.on_event(1, "PostToolUse", Some(("Bash", &other)));
        assert!(resolved(&events).is_empty());
        let ls = json!({"command":"ls"});
        h.on_event(1, "PostToolUse", Some(("Read", &ls)));
        assert!(resolved(&events).is_empty());
        h.on_event(1, "PostToolUse", Some(("Bash", &ls)));
        assert_eq!(resolved(&events), vec![(b, ResolvedBy::Terminal)]);
        assert!(matches!(rx_b.try_recv().unwrap(), Outcome::NoDecision));
        assert!(rx_a.try_recv().is_err());
        assert_eq!(h.pending().len(), 1);
    }

    #[test]
    fn post_tool_use_failure_closes_the_identical_call_too() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let (a, _ra) = hold(&h, 1, "Bash", json!({"command":"rm x"}), t);
        let (b, rx_b) = hold(&h, 1, "Bash", json!({"command":"ls"}), t);
        h.on_event(1, "PostToolUseFailure", None);
        h.on_event(
            1,
            "PostToolUseFailure",
            Some(("Read", &json!({"command":"ls"}))),
        );
        h.on_event(
            2,
            "PostToolUseFailure",
            Some(("Bash", &json!({"command":"ls"}))),
        );
        assert!(resolved(&events).is_empty());
        h.on_event(
            1,
            "PostToolUseFailure",
            Some(("Bash", &json!({"command":"ls"}))),
        );
        assert_eq!(resolved(&events), vec![(b, ResolvedBy::Terminal)]);
        assert!(matches!(rx_b.try_recv().unwrap(), Outcome::NoDecision));
        assert_eq!(h.pending()[0].request_id, a);
    }

    #[test]
    fn post_tool_use_closes_the_oldest_of_two_identical_calls() {
        let (h, _events) = hub();
        h.attach();
        let t = Instant::now();
        let (a, _ra) = hold(&h, 1, "Bash", json!({"command":"ls"}), t);
        let (b, _rb) = hold(&h, 1, "Bash", json!({"command":"ls"}), t);
        h.on_event(1, "PostToolUse", Some(("Bash", &json!({"command":"ls"}))));
        let p = h.pending();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].request_id, b);
        assert_ne!(a, b);
    }

    #[test]
    fn stop_closes_all_of_the_session_only() {
        for ev_name in ["UserPromptSubmit", "Stop", "SessionEnd"] {
            let (h, events) = hub();
            h.attach();
            let t = Instant::now();
            let (a, ra) = hold(&h, 1, "Bash", json!({"c":1}), t);
            let (b, _rb) = hold(&h, 1, "Edit", json!({"c":2}), t);
            let (c, _rc) = hold(&h, 2, "Bash", json!({"c":1}), t);
            h.on_event(1, ev_name, None);
            assert_eq!(
                resolved(&events),
                vec![(a, ResolvedBy::Terminal), (b, ResolvedBy::Terminal)],
                "{ev_name}"
            );
            assert!(matches!(ra.try_recv().unwrap(), Outcome::NoDecision));
            let p = h.pending();
            assert_eq!(p.len(), 1);
            assert_eq!(p[0].request_id, c);
        }
    }

    #[test]
    fn unrelated_events_close_nothing() {
        let (h, events) = hub();
        h.attach();
        hold(&h, 1, "Bash", json!({}), Instant::now());
        h.on_event(1, "PostToolUse", None);
        h.on_event(1, "Notification", None);
        assert!(resolved(&events).is_empty());
    }

    #[test]
    fn client_gone_sends_nothing() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        h.client_gone(&id);
        assert!(matches!(
            rx.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        assert_eq!(resolved(&events), vec![(id.clone(), ResolvedBy::Terminal)]);
        assert!(!h.answer(&id, Decision::Allow));
    }

    #[test]
    fn session_exited() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let (a, ra) = hold(&h, 1, "Bash", json!({}), t);
        let (_b, _rb) = hold(&h, 2, "Bash", json!({}), t);
        h.session_exited(1);
        assert!(matches!(ra.try_recv().unwrap(), Outcome::NoDecision));
        assert_eq!(resolved(&events), vec![(a, ResolvedBy::Exited)]);
        assert_eq!(h.pending().len(), 1);
    }

    #[test]
    fn hold_expires_after_3600s() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), t);
        h.tick(t + Duration::from_secs(3599));
        assert!(resolved(&events).is_empty());
        h.tick(t + Duration::from_secs(3600));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Timeout)]);
        assert!(matches!(rx.try_recv().unwrap(), Outcome::NoDecision));
        assert!(h.pending().is_empty());
    }

    #[test]
    fn detach_grace() {
        let t = Instant::now();
        let (h, events) = hub();
        h.attach();
        let (_id, _rx) = hold(&h, 1, "Bash", json!({}), t);
        h.detach(t);
        assert!(!h.is_attached());
        h.tick(t + Duration::from_secs(29));
        assert!(resolved(&events).is_empty());
        h.attach();
        h.tick(t + Duration::from_secs(40));
        assert!(resolved(&events).is_empty());
        assert_eq!(h.pending().len(), 1);

        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), t);
        h.detach(t);
        h.tick(t + Duration::from_secs(30));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Detached)]);
        assert!(matches!(rx.try_recv().unwrap(), Outcome::NoDecision));
        assert!(!h.is_attached());
    }

    #[test]
    fn second_detach_keeps_the_first_time() {
        let t = Instant::now();
        let (h, events) = hub();
        h.attach();
        hold(&h, 1, "Bash", json!({}), t);
        h.detach(t);
        h.detach(t + Duration::from_secs(20));
        h.tick(t + Duration::from_secs(30));
        assert_eq!(resolved(&events).len(), 1);
    }

    #[test]
    fn cap_is_16() {
        let (h, events) = hub();
        h.attach();
        let t = Instant::now();
        let mut keep = Vec::new();
        for i in 0..16 {
            keep.push(hold(&h, 1, "Bash", json!({ "i": i }), t));
        }
        let before = events.lock().unwrap().len();
        assert!(h.hold(1, "Bash", json!({}), summ(), t).is_none());
        assert_eq!(events.lock().unwrap().len(), before);
        let (id, _) = &keep[0];
        assert!(h.answer(id, Decision::Allow));
        assert!(h.hold(1, "Bash", json!({}), summ(), t).is_some());
    }

    #[test]
    fn request_id_is_32_hex_and_unique() {
        let (h, _events) = hub();
        h.attach();
        let t = Instant::now();
        let (a, _ra) = hold(&h, 1, "Bash", json!({}), t);
        let (b, _rb) = hold(&h, 1, "Bash", json!({}), t);
        for id in [&a, &b] {
            assert_eq!(id.len(), 32);
            assert!(id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        }
        assert_ne!(a, b);
    }

    #[test]
    fn event_serializes() {
        let req = PermissionRequestInfo {
            request_id: "ab".into(),
            session_id: 3,
            tool_name: "Bash".into(),
            summary: PermissionSummary {
                text: "ls".into(),
                detail: None,
                truncated: false,
                line_count: None,
            },
            received_at: 12,
        };
        assert_eq!(
            serde_json::to_string(&PermissionEvent::Added { request: req }).unwrap(),
            r#"{"kind":"added","request":{"requestId":"ab","sessionId":3,"toolName":"Bash","summary":{"text":"ls","detail":null,"truncated":false,"lineCount":null},"receivedAt":12}}"#
        );
        for (by, s) in [
            (ResolvedBy::Gitwand, "gitwand"),
            (ResolvedBy::Terminal, "terminal"),
            (ResolvedBy::Exited, "exited"),
            (ResolvedBy::Timeout, "timeout"),
            (ResolvedBy::Detached, "detached"),
        ] {
            assert_eq!(
                serde_json::to_string(&PermissionEvent::Resolved {
                    request_id: "ab".into(),
                    by
                })
                .unwrap(),
                format!(r#"{{"kind":"resolved","requestId":"ab","by":"{s}"}}"#)
            );
        }
    }

    #[test]
    fn sink_may_call_back_into_the_hub() {
        let slot: Arc<OnceLock<Arc<PermissionHub>>> = Arc::new(OnceLock::new());
        let seen = Arc::new(AtomicUsize::new(0));
        let (slot2, seen2) = (slot.clone(), seen.clone());
        let h = Arc::new(PermissionHub::new(move |_e| {
            if let Some(h) = slot2.get() {
                let _ = h.pending();
                seen2.fetch_add(1, Ordering::SeqCst);
            }
        }));
        let _ = slot.set(h.clone());
        h.attach();
        let (id, _rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        h.answer(&id, Decision::Allow);
        assert_eq!(seen.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn hold_works_after_a_detach_past_the_grace() {
        let t = Instant::now();
        let (h, _events) = hub();
        h.attach();
        h.detach(t);
        h.tick(t + Duration::from_secs(31));
        h.attach();
        assert!(h
            .hold(1, "Bash", json!({}), summ(), t + Duration::from_secs(32))
            .is_some());
        h.tick(t + Duration::from_secs(100));
        assert_eq!(h.pending().len(), 1);
    }

    #[test]
    fn sink_may_answer_from_inside_and_order_holds() {
        let slot: Arc<OnceLock<Arc<PermissionHub>>> = Arc::new(OnceLock::new());
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let (slot2, ev2) = (slot.clone(), events.clone());
        let h = Arc::new(PermissionHub::new(move |e| {
            ev2.lock().unwrap().push(e.clone());
            if let (Some(h), PermissionEvent::Added { request }) = (slot2.get(), &e) {
                assert!(h.answer(&request.request_id, Decision::Allow));
            }
        }));
        let _ = slot.set(h.clone());
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert!(matches!(rx.try_recv().unwrap(), Outcome::Decision(_)));
        let ev = events.lock().unwrap();
        assert!(matches!(&ev[0], PermissionEvent::Added { .. }));
        assert_eq!(
            ev[1],
            PermissionEvent::Resolved {
                request_id: id,
                by: ResolvedBy::Gitwand
            }
        );
    }

    #[test]
    fn concurrent_hold_and_stop_never_resolve_before_added() {
        for _ in 0..200 {
            let (h, events) = hub();
            let h = Arc::new(h);
            h.attach();
            let t = Instant::now();
            let mut handles = Vec::new();
            for _ in 0..4 {
                let h = h.clone();
                handles.push(std::thread::spawn(move || {
                    for i in 0..4 {
                        let _ = h.hold(1, "Bash", json!({ "i": i }), summ(), t);
                    }
                }));
            }
            for _ in 0..2 {
                let h = h.clone();
                handles.push(std::thread::spawn(move || {
                    for _ in 0..4 {
                        h.on_event(1, "Stop", None);
                        h.session_exited(1);
                    }
                }));
            }
            for j in handles {
                j.join().unwrap();
            }
            let mut added = std::collections::HashSet::new();
            for e in events.lock().unwrap().iter() {
                match e {
                    PermissionEvent::Added { request } => {
                        added.insert(request.request_id.clone());
                    }
                    PermissionEvent::Resolved { request_id, .. } => {
                        assert!(added.contains(request_id), "Resolved before Added");
                    }
                }
            }
        }
    }

    #[test]
    fn a_blocked_sink_delays_delivery_not_the_mutation_and_keeps_order() {
        use std::sync::atomic::AtomicBool;
        use std::sync::mpsc::{channel, RecvTimeoutError};
        let (entered_tx, entered_rx) = channel::<()>();
        let (release_tx, release_rx) = channel::<()>();
        let release_rx = Mutex::new(release_rx);
        let first = AtomicBool::new(true);
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let ev2 = events.clone();
        let h = Arc::new(PermissionHub::new(move |e| {
            if matches!(e, PermissionEvent::Added { .. }) && first.swap(false, Ordering::SeqCst) {
                entered_tx.send(()).unwrap();
                release_rx.lock().unwrap().recv().unwrap();
            }
            // Recorded on completion: a Resolved delivered while Added is
            // still blocked would land before it.
            ev2.lock().unwrap().push(e);
        }));
        h.attach();
        let holder = {
            let h = h.clone();
            std::thread::spawn(move || h.hold(1, "Bash", json!({}), summ(), Instant::now()))
        };
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let (done_tx, done_rx) = channel::<()>();
        let stopper = {
            let h = h.clone();
            std::thread::spawn(move || {
                h.on_event(1, "Stop", None);
                done_tx.send(()).unwrap();
            })
        };
        // Stop returns while the sink is still blocked on Added.
        match done_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(()) => {}
            Err(RecvTimeoutError::Timeout) => panic!("Stop blocked behind the sink"),
            Err(e) => panic!("{e:?}"),
        }
        assert!(events.lock().unwrap().is_empty());
        assert!(h.pending().is_empty());
        release_tx.send(()).unwrap();
        stopper.join().unwrap();
        let (id, _rx) = holder.join().unwrap().expect("held");
        let ev = events.lock().unwrap();
        assert_eq!(ev.len(), 2);
        assert!(matches!(&ev[0], PermissionEvent::Added { request } if request.request_id == id));
        assert_eq!(
            ev[1],
            PermissionEvent::Resolved {
                request_id: id,
                by: ResolvedBy::Terminal
            }
        );
    }

    #[test]
    fn answer_command() {
        let (h, events) = hub();
        h.attach();
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert!(answer_on(Some(&h), &id, "maybe", None).is_err());
        assert!(h.has_pending(1));
        assert_eq!(answer_on(Some(&h), &id, "deny", None), Ok("answered"));
        match rx.try_recv().unwrap() {
            Outcome::Decision(j) => assert_eq!(j, decision_json(&Decision::Deny(String::new()))),
            _ => panic!("expected a decision"),
        }
        assert_eq!(answer_on(Some(&h), &id, "allow", None), Ok("notPending"));
        assert_eq!(answer_on(None, &id, "allow", None), Ok("notPending"));
        assert_eq!(resolved(&events), vec![(id, ResolvedBy::Gitwand)]);

        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert_eq!(
            answer_on(Some(&h), &id, "deny", Some("not now".into())),
            Ok("answered")
        );
        match rx.try_recv().unwrap() {
            Outcome::Decision(j) => assert_eq!(j, decision_json(&Decision::Deny("not now".into()))),
            _ => panic!("expected a decision"),
        }
        let (id, rx) = hold(&h, 1, "Bash", json!({}), Instant::now());
        assert_eq!(
            answer_on(Some(&h), &id, "allow", Some("ignored".into())),
            Ok("answered")
        );
        assert!(
            matches!(rx.try_recv().unwrap(), Outcome::Decision(j) if j == decision_json(&Decision::Allow))
        );
    }

    #[test]
    fn foreign_hook_without_cwd_checks_the_config_dir_only() {
        let cfg = temp_dir();
        assert!(!has_foreign_permission_hook(Some(cfg.as_path()), None));
        assert!(!has_foreign_permission_hook(None, None));
        put(&cfg.join("settings.json"), &perm_settings("my-hook.sh"));
        assert!(has_foreign_permission_hook(Some(cfg.as_path()), None));
        let proj = temp_dir();
        put(
            &proj.join(".claude/settings.json"),
            &perm_settings("my-hook.sh"),
        );
        assert!(has_foreign_permission_hook(None, Some(proj.as_path())));
    }

    #[test]
    fn a_panicking_sink_does_not_wedge_delivery() {
        use std::panic::{catch_unwind, AssertUnwindSafe};
        use std::sync::atomic::AtomicBool;
        let first = AtomicBool::new(true);
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let ev2 = events.clone();
        let h = PermissionHub::new(move |e| {
            if first.swap(false, Ordering::SeqCst) {
                panic!("sink panics once");
            }
            ev2.lock().unwrap().push(e);
        });
        h.attach();
        let t = Instant::now();
        let r = catch_unwind(AssertUnwindSafe(|| h.hold(1, "Bash", json!({}), summ(), t)));
        assert!(r.is_err());
        let (id, _rx) = hold(&h, 1, "Bash", json!({"a":1}), t);
        let ev = events.lock().unwrap();
        assert!(ev
            .iter()
            .any(|e| matches!(e, PermissionEvent::Added { request } if request.request_id == id)));
    }
}
