//! What a task lets its agents do: whether they may push, whether they may
//! commit, which paths they may change, which commands are refused. GitWand
//! holds the first two at the start of each agent tab and of each turn of a
//! background run, through the git wrapper of `run_push_block.rs`; Claude Code
//! asks about the others before each call (`guard_rules.rs`, [`decide`]). A guardrail only tightens: a run never pushes,
//! whatever its task says.
//!
//! The rules live in `{data_local_dir}/gitwand/guardrails.json`, written only
//! here, not in the repository, which an agent writes in. They are keyed by
//! an id kept in the task's git dir, so that a task moved, or whose repository
//! was renamed, keeps its rules. A task without rules of its own
//! follows `defaults`, and with none either, nothing is held. A file that is
//! damaged, or that a newer GitWand wrote, is an error for every reader: an
//! agent does not start rather than start without its rules.
//!
//! What the wrapper refuses reaches GitWand through one file per session
//! ([`GUARD_LOG_ENV`]), read when the page asks (`guardrails_events`). What it
//! did not stop is noticed afterwards, by `guard_moves.rs`.

use super::guard_moves::{Folder, Move};
use super::guard_rules::{self, CommandRule};
use super::identity::{identity_entries, CommitIdentity};
use super::run_push_block::{shim_parent, Guard, GUARD_LOG_ENV};
use crate::repo_registry::RepoDir;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// What this GitWand reads. A file is written as [`Store::version_needed`] says.
const VERSION: u64 = 2;
/// Tasks with rules of their own, over every repository.
const MAX_ENTRIES: usize = 500;
/// Refusals, and moves, kept per folder.
const MAX_REFUSALS: usize = 50;
/// What one read takes from a session's log.
const MAX_LOG_READ: u64 = 64 * 1024;
/// A log no session has written to for this long is a crashed GitWand's.
const STALE_LOG: Duration = Duration::from_secs(24 * 60 * 60);
/// A session is watched just before its process starts: until then, the
/// terminal does not know it. After this long, it did not start.
const STARTING: Duration = Duration::from_secs(60);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Hold {
    /// Left to the agent and its own settings.
    #[default]
    Agent,
    /// The git wrapper refuses it.
    Blocked,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(try_from = "RawRules")]
pub(crate) struct Rules {
    pub push: Hold,
    pub commit: Hold,
    /// What the task may change; `None`: its whole worktree.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    /// The commands refused without asking.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<CommandRule>,
}

/// Rules as they come, from the file or the page.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRules {
    push: Hold,
    commit: Hold,
    #[serde(default)]
    paths: Option<Vec<String>>,
    #[serde(default)]
    deny: Vec<CommandRule>,
}

impl TryFrom<RawRules> for Rules {
    type Error = &'static str;
    fn try_from(r: RawRules) -> Result<Self, Self::Error> {
        if !guard_rules::are_valid(r.paths.as_deref(), &r.deny) {
            return Err("invalid guardrails");
        }
        Ok(Rules {
            push: r.push,
            commit: r.commit,
            paths: r.paths.filter(|p| !p.is_empty()),
            deny: r.deny,
        })
    }
}

impl Rules {
    /// The git wrapper has something to refuse.
    pub(crate) fn holds_git(&self) -> bool {
        self.push == Hold::Blocked || self.commit == Hold::Blocked
    }

    /// Claude Code has something to ask before a call.
    pub(crate) fn decides(&self) -> bool {
        self.paths.is_some() || !self.deny.is_empty()
    }

    /// The block of an agent tab; `None` when nothing is held.
    fn tab_guard(&self) -> Option<Guard> {
        self.holds_git().then_some(Guard {
            push: self.push == Hold::Blocked,
            commit: self.commit == Hold::Blocked,
            tab: true,
        })
    }

    /// The block of a run's turn: a run never pushes.
    fn run_guard(&self) -> Guard {
        Guard {
            commit: self.commit == Hold::Blocked,
            ..Guard::RUN
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Default)]
#[serde(deny_unknown_fields)]
struct Store {
    version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    defaults: Option<Rules>,
    /// By the id in the task's git dir ([`read_id`]).
    #[serde(default)]
    tasks: BTreeMap<String, Entry>,
}

impl Store {
    /// The oldest version whose GitWand holds all of this: one that would not
    /// know `paths` or `deny` must refuse the file.
    fn version_needed(&self) -> u64 {
        let mut all = self
            .defaults
            .iter()
            .chain(self.tasks.values().map(|t| &t.rules));
        if all.any(Rules::decides) {
            2
        } else {
            1
        }
    }

    fn save(&mut self, path: &Path) -> Result<(), String> {
        self.version = self.version_needed();
        super::worktree_trust::save_store(path, self)
    }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    rules: Rules,
    /// Where the task was when they were set: tells the tasks that are gone
    /// when there are too many.
    git_dir: String,
}

/// Serializes read-modify-write of the file within this process.
static LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn store_path() -> PathBuf {
    // Never the user's own file from a test: a run's test would follow it.
    #[cfg(test)]
    return std::env::temp_dir().join("gitwand-tests-have-no-guardrails.json");
    #[cfg(not(test))]
    super::worktree_trust::store_path().with_file_name("guardrails.json")
}

fn read_store(path: &Path) -> Result<Store, String> {
    let fail = |why: String| {
        format!(
            "GitWand could not read the guardrails ({}): {why}. No agent starts in a task until this file is repaired or removed.",
            path.display()
        )
    };
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Store {
                version: VERSION,
                ..Store::default()
            })
        }
        Err(e) => return Err(fail(e.to_string())),
    };
    // The version first: a newer file may hold what this one cannot parse.
    let raw: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| fail("it is damaged".to_string()))?;
    let version = raw.get("version").and_then(serde_json::Value::as_u64);
    if !version.is_some_and(|v| (1..=VERSION).contains(&v)) {
        return Err(fail("it was written by another version".to_string()));
    }
    serde_json::from_value(raw).map_err(|_| fail("it is damaged".to_string()))
}

/// The git dir of the checkout `cwd`, its own for a linked worktree. It moves
/// with its repository, stays through `git worktree move`, and goes with the
/// worktree.
fn git_dir(cwd: &Path) -> Result<PathBuf, String> {
    let out = crate::git::git_cmd()
        .args(["rev-parse", "--path-format=absolute", "--git-dir"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(PathBuf::from(
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
    ))
}

fn id_file(git_dir: &Path) -> PathBuf {
    git_dir.join("gitwand").join("guardrails-id")
}

/// The id a task's rules are kept under, from its git dir: `None` when it
/// never had any. One that cannot be read is an error, not "no rules".
fn read_id(git_dir: &Path) -> Result<Option<String>, String> {
    let file = id_file(git_dir);
    let fail = || {
        format!(
            "GitWand could not read which guardrails this task has ({}). No agent starts in it until this file is repaired or removed.",
            file.display()
        )
    };
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(fail()),
    };
    let id = text.trim();
    if id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(Some(id.to_string()))
    } else {
        Err(fail())
    }
}

/// The rules of the task `cwd`, and whether they are its own.
fn rules_at(cwd: &Path, store: &Store) -> Result<(Rules, bool), String> {
    // Nothing set anywhere: no need to know which task this is.
    if store.defaults.is_none() && store.tasks.is_empty() {
        return Ok((Rules::default(), false));
    }
    let own = read_id(&git_dir(cwd)?)?.and_then(|id| Some(store.tasks.get(&id)?.rules.clone()));
    let is_own = own.is_some();
    let rules = own.or_else(|| store.defaults.clone()).unwrap_or_default();
    Ok((rules, is_own))
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Guardrails {
    rules: Rules,
    /// The task has rules of its own; else it follows `defaults`.
    own: bool,
    /// What a task without rules of its own follows; `None`: nothing held.
    defaults: Option<Rules>,
}

fn get_at(cwd: &Path, path: &Path) -> Result<Guardrails, String> {
    let store = read_store(path)?;
    let (rules, own) = rules_at(cwd, &store)?;
    Ok(Guardrails {
        rules,
        own,
        defaults: store.defaults,
    })
}

/// Sets the task's own rules, or with `None` gives it back to the defaults.
fn set_at(cwd: &Path, rules: Option<Rules>, path: &Path) -> Result<Guardrails, String> {
    {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut store = read_store(path)?;
        let git_dir = git_dir(cwd)?;
        let id = read_id(&git_dir)?;
        match rules {
            None => {
                if let Some(id) = id {
                    store.tasks.remove(&id);
                }
            }
            Some(rules) => {
                let id = match id {
                    Some(id) => id,
                    None => {
                        let id = uuid::Uuid::new_v4().simple().to_string();
                        let file = id_file(&git_dir);
                        std::fs::create_dir_all(file.parent().unwrap_or(&git_dir))
                            .and_then(|()| std::fs::write(&file, &id))
                            .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
                        id
                    }
                };
                let git_dir = git_dir.to_string_lossy().into_owned();
                store.tasks.insert(id, Entry { rules, git_dir });
                if store.tasks.len() > MAX_ENTRIES {
                    store.tasks.retain(|_, t| Path::new(&t.git_dir).is_dir());
                }
            }
        }
        if store.tasks.len() > MAX_ENTRIES {
            return Err(format!(
                "Too many tasks have guardrails of their own ({MAX_ENTRIES} at most)."
            ));
        }
        store.save(path)?;
    }
    get_at(cwd, path)
}

fn set_defaults_at(cwd: &Path, rules: Option<Rules>, path: &Path) -> Result<Guardrails, String> {
    {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut store = read_store(path)?;
        // Paths are one task's: they never become everyone's.
        store.defaults = rules
            .map(|r| Rules { paths: None, ..r })
            .filter(|r| *r != Rules::default());
        store.save(path)?;
    }
    get_at(cwd, path)
}

/// The guardrails of the task `cwd`.
#[tauri::command]
pub(crate) async fn guardrails_get(cwd: RepoDir) -> Result<Guardrails, String> {
    get_at(Path::new(cwd.as_str()), &store_path())
}

/// Sets them (`null`: back to the defaults). `push` and `commit` for the
/// sessions started next, `paths` and `deny` at once ([`refresh_live`]).
#[tauri::command]
pub(crate) async fn guardrails_set(
    cwd: RepoDir,
    rules: Option<Rules>,
) -> Result<Guardrails, String> {
    let path = store_path();
    let set = set_at(Path::new(cwd.as_str()), rules, &path);
    refresh_live(&path);
    set
}

/// Sets what every task without rules of its own follows. `cwd`: the task
/// whose guardrails are answered.
#[tauri::command]
pub(crate) async fn guardrails_set_defaults(
    cwd: RepoDir,
    rules: Option<Rules>,
) -> Result<Guardrails, String> {
    let path = store_path();
    let set = set_defaults_at(Path::new(cwd.as_str()), rules, &path);
    refresh_live(&path);
    set
}

// ── Sessions ────────────────────────────────────────────────────────────────

/// A session GitWand started for a task, and the log its git wrapper writes.
struct Guarded {
    /// The folder as the page spelled it.
    cwd: String,
    /// The task's worktree.
    root: PathBuf,
    rules: Rules,
    /// Its Claude Code asks GitWand before each call.
    hooked: bool,
    log: Option<PathBuf>,
    read: u64,
    since: Instant,
    /// The terminal has known it: unknown again, it was closed.
    seen: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuardRefusal {
    id: u64,
    session_id: u64,
    cwd: String,
    /// `push`, `commit`, `other` (an alias, an option git does not know),
    /// `paths` or `deny`.
    rule: String,
    /// The refused git command, the file (`paths`), or the rule's own text
    /// (`deny`); empty for `other`.
    command: String,
    /// When GitWand read it, in ms.
    at: u64,
}

/// Commits in a task that holds them, or a protected branch that moved, not
/// from GitWand.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuardMove {
    /// In one sequence with the refusals'.
    id: u64,
    /// A session that was live in the folder; it may not be the one.
    session_id: u64,
    cwd: String,
    #[serde(flatten)]
    what: Move,
    /// When GitWand noticed, in ms.
    at: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuardedSession {
    id: u64,
    cwd: String,
    rules: Rules,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct GuardEvents {
    /// The live sessions, with the rules they started with.
    sessions: Vec<GuardedSession>,
    /// Oldest first.
    refusals: Vec<GuardRefusal>,
    /// Oldest first.
    moves: Vec<GuardMove>,
}

#[derive(Default)]
struct Watch {
    sessions: BTreeMap<u64, Guarded>,
    refusals: HashMap<String, VecDeque<GuardRefusal>>,
    /// The folders with a live session, as the page spelled them.
    folders: BTreeMap<String, Folder>,
    moves: HashMap<String, VecDeque<GuardMove>>,
    next: u64,
}

static WATCH: Mutex<Option<Watch>> = Mutex::new(None);

fn with_watch<T>(f: impl FnOnce(&mut Watch) -> T) -> T {
    let mut w = WATCH.lock().unwrap_or_else(|e| e.into_inner());
    f(w.get_or_insert_with(Watch::default))
}

/// A log of its own for session `id`, in the wrapper's private directory.
fn new_log(temp: &Path, id: u64) -> Result<PathBuf, String> {
    let dir = shim_parent(temp)?;
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let old = entry.metadata().is_ok_and(|m| {
            m.is_file()
                && m.modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|e| e > STALE_LOG)
        });
        if old && name.starts_with("refusals-") && name.ends_with(".log") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(dir.join(format!(
        "refusals-{}-{id}-{}.log",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )))
}

/// The log of session `id`, the same one for every turn of a run.
fn watch_session(
    id: u64,
    at: &Path,
    cwd: &str,
    rules: &Rules,
    hooked: bool,
    logs: bool,
) -> Result<Option<PathBuf>, String> {
    let (known, watched) = with_watch(|w| {
        let log = w.sessions.get(&id).and_then(|s| s.log.clone());
        (log, w.folders.contains_key(cwd))
    });
    let folder = if watched { None } else { Folder::open(at) };
    let log = match known {
        Some(log) => Some(log),
        None if logs => Some(new_log(&std::env::temp_dir(), id)?),
        None => None,
    };
    with_watch(|w| {
        let s = w.sessions.entry(id).or_insert(Guarded {
            cwd: cwd.to_string(),
            root: at.to_path_buf(),
            rules: rules.clone(),
            hooked,
            log: log.clone(),
            read: 0,
            since: Instant::now(),
            seen: false,
        });
        s.rules = rules.clone();
        if let Some(f) = folder {
            w.folders.entry(cwd.to_string()).or_insert(f);
        }
        w.hold_commits();
    });
    Ok(log)
}

/// Puts the task's guardrails on a run's turn: never a push, and no commit
/// when the task holds them. `shown`: `cwd` as the page spelled it. `who`: the
/// project's identity, which its commits are made with.
pub(crate) fn guard_run(
    cmd: &mut std::process::Command,
    id: u64,
    cwd: &Path,
    shown: &str,
    who: Option<&CommitIdentity>,
) -> Result<(), String> {
    guard_run_with(cmd, id, cwd, shown, who, &store_path())
}

fn guard_run_with(
    cmd: &mut std::process::Command,
    id: u64,
    cwd: &Path,
    shown: &str,
    who: Option<&CommitIdentity>,
    store: &Path,
) -> Result<(), String> {
    let (rules, _) = rules_at(cwd, &read_store(store)?)?;
    let hooked = super::claude_hooks::is_guarded_launch(cmd.get_args());
    super::run_push_block::apply_guard(cmd, cwd, rules.run_guard(), &identity_entries(who)?)?;
    if let Some(log) = watch_session(id, cwd, shown, &rules, hooked, true)? {
        cmd.env(GUARD_LOG_ENV, log);
    }
    Ok(())
}

/// The rules an agent tab of the task `cwd` starts with.
pub(crate) fn tab_rules(cwd: &Path) -> Result<Rules, String> {
    Ok(rules_at(cwd, &read_store(&store_path())?)?.0)
}

/// The arguments a workspace tab of `agent` starts with, besides its own.
/// Codex runs its commands in a server its tabs share, with the environment of
/// the tab that started it: each tab has its own server instead, or its
/// commands would carry another tab's `GITWAND_SESSION`. `flag`: this Codex
/// knows `--no-daemon` (an older one has no such server). Its login shell
/// builds `PATH` again, which would hide the wrapper: a tab that `held`
/// something gets a plain shell.
pub(crate) fn agent_tab_args(agent: &str, flag: bool, held: bool) -> Vec<&'static str> {
    if agent != "codex" {
        return Vec::new();
    }
    let mut args = Vec::new();
    if flag {
        args.push("--no-daemon");
    }
    if held {
        args.extend(["-c", "allow_login_shell=false"]);
    }
    args
}

/// The variables an agent tab gets, set (`Some`) or removed (`None`), over
/// `path`, the `PATH` it would have had. Empty when nothing is held: a tab gets
/// the project's identity (`who`) only with the wrapper. `hooked`: it is a
/// Claude Code that asks before each call.
pub(crate) fn tab_env(
    id: u64,
    cwd: &Path,
    shown: &str,
    (rules, hooked): (&Rules, bool),
    who: Option<&CommitIdentity>,
    path: Option<&std::ffi::OsStr>,
) -> Result<Vec<(std::ffi::OsString, Option<std::ffi::OsString>)>, String> {
    let guard = rules.tab_guard();
    let Some(guard) = guard else {
        watch_session(id, cwd, shown, rules, hooked, false)?;
        return Ok(Vec::new());
    };
    // `apply_guard` reads and writes a `Command`; the PTY takes its own kind.
    let mut cmd = std::process::Command::new("git");
    if let Some(p) = path {
        cmd.env("PATH", p);
    }
    super::run_push_block::apply_guard(&mut cmd, cwd, guard, &identity_entries(who)?)?;
    // Only now: a tab that is refused is no session.
    if let Some(log) = watch_session(id, cwd, shown, rules, hooked, true)? {
        cmd.env(GUARD_LOG_ENV, log);
    }
    Ok(cmd
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(std::ffi::OsStr::to_os_string)))
        .collect())
}

/// `<rule>\t<command>` as the wrapper writes it. Anything else is dropped:
/// the agent can write in this file.
fn parse_line(line: &str) -> Option<(String, String)> {
    let (rule, command) = line.trim_end_matches('\r').split_once('\t')?;
    let known = match rule {
        "push" | "commit" => {
            !command.is_empty()
                && command.len() <= 20
                && command.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
        }
        "other" => command.is_empty(),
        _ => false,
    };
    known.then(|| (rule.to_string(), command.to_string()))
}

/// The complete lines added since `from`, and where the next read starts.
fn read_new(log: &Path, from: u64) -> (Vec<(String, String)>, u64) {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(log) else {
        return (Vec::new(), from);
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = if len < from { 0 } else { from };
    if len == from || f.seek(SeekFrom::Start(from)).is_err() {
        return (Vec::new(), from);
    }
    let mut buf = Vec::new();
    if f.take(MAX_LOG_READ).read_to_end(&mut buf).is_err() {
        return (Vec::new(), from);
    }
    let Some(end) = buf.iter().rposition(|b| *b == b'\n') else {
        // No line in a full read is not the wrapper's writing: skipped.
        let skip = if buf.len() as u64 == MAX_LOG_READ {
            buf.len() as u64
        } else {
            0
        };
        return (Vec::new(), from + skip);
    };
    let lines = String::from_utf8_lossy(&buf[..end])
        .lines()
        .filter_map(parse_line)
        .collect();
    (lines, from + end as u64 + 1)
}

/// Gives the live sessions Claude Code asks for the `paths` and `deny` of
/// their task, as they are now. What the wrapper holds was fixed at the start.
fn refresh_live(path: &Path) {
    // One at a time: the last to read the file is the last to apply it.
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let hooked: Vec<(u64, PathBuf)> = with_watch(|w| {
        let s = w.sessions.iter().filter(|(_, s)| s.hooked);
        s.map(|(id, s)| (*id, s.root.clone())).collect()
    });
    if hooked.is_empty() {
        return;
    }
    // A file that cannot be read any more: the sessions keep what they have.
    let Ok(store) = read_store(path) else { return };
    for (id, root) in hooked {
        let Ok((now, _)) = rules_at(&root, &store) else {
            continue;
        };
        with_watch(|w| {
            if let Some(s) = w.sessions.get_mut(&id) {
                s.rules.paths = now.paths;
                s.rules.deny = now.deny;
            }
        });
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// What Claude Code is told before a call of session `id` (`body`: what its
/// hook sent): the refusal's JSON, or nothing when no rule is against it. A
/// call that cannot be tied to rules is refused: only a session with rules asks.
pub(crate) fn decide(id: u64, body: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
    use serde_json::Value;
    let session = with_watch(|w| {
        let s = w.sessions.get(&id)?;
        Some((s.root.clone(), s.rules.clone()))
    });
    let tool = body.get("tool_name").and_then(Value::as_str);
    let (Some((root, rules)), Some(tool)) = (session, tool) else {
        return Some(guard_rules::deny_json(
            "GitWand guardrail: this call could not be checked, so it is refused. Tell the person.",
        ));
    };
    let none = serde_json::Map::new();
    let input = body.get("tool_input").and_then(Value::as_object);
    let cwd = body.get("cwd").and_then(Value::as_str).map(Path::new);
    let refused = guard_rules::evaluate(
        rules.paths.as_deref(),
        &rules.deny,
        &root,
        tool,
        input.unwrap_or(&none),
        cwd,
    )?;
    with_watch(|w| w.refuse(id, refused.rule.to_string(), refused.about, now_ms()));
    Some(guard_rules::deny_json(&refused.reason))
}

impl Watch {
    /// Lists a refusal of session `id`; the oldest of its folder makes room.
    fn refuse(&mut self, id: u64, rule: String, command: String, now: u64) {
        let Some(cwd) = self.sessions.get(&id).map(|s| s.cwd.clone()) else {
            return;
        };
        self.next += 1;
        let list = self.refusals.entry(cwd.clone()).or_default();
        list.push_back(GuardRefusal {
            id: self.next,
            session_id: id,
            cwd,
            rule,
            command,
            at: now,
        });
        if list.len() > MAX_REFUSALS {
            list.pop_front();
        }
    }

    /// Each folder looks for commits while one of its sessions holds them.
    fn hold_commits(&mut self) {
        for (cwd, f) in &mut self.folders {
            f.hold_commits(
                self.sessions
                    .values()
                    .any(|s| s.cwd == *cwd && s.rules.commit == Hold::Blocked),
            );
        }
    }

    /// Reads what moved in each folder, a last time for one whose sessions ended.
    fn read_moves(&mut self, now: u64) {
        for (cwd, f) in &mut self.folders {
            let session = self.sessions.iter().rev().find(|(_, s)| s.cwd == *cwd);
            let Some((&session_id, _)) = session else {
                continue;
            };
            for what in f.read() {
                self.next += 1;
                let list = self.moves.entry(cwd.clone()).or_default();
                list.push_back(GuardMove {
                    id: self.next,
                    session_id,
                    cwd: cwd.clone(),
                    what,
                    at: now,
                });
                if list.len() > MAX_REFUSALS {
                    list.pop_front();
                }
            }
        }
    }

    /// Reads every log; the log of a session that ended (`live`: `None` for a
    /// session the terminal does not know) is read a last time, then removed.
    fn drain(&mut self, live: impl Fn(u64) -> Option<bool>, now: u64) -> GuardEvents {
        let mut ended = Vec::new();
        let mut refused = Vec::new();
        for (id, s) in &mut self.sessions {
            let known = live(*id);
            let over = !known.unwrap_or(!s.seen && s.since.elapsed() < STARTING);
            s.seen |= known.is_some();
            if let Some(log) = &s.log {
                let (lines, read) = read_new(log, s.read);
                s.read = read;
                refused.extend(
                    lines
                        .into_iter()
                        .map(|(rule, command)| (*id, rule, command)),
                );
                if over {
                    let _ = std::fs::remove_file(log);
                }
            }
            if over {
                ended.push(*id);
            }
        }
        for (id, rule, command) in refused {
            self.refuse(id, rule, command, now);
        }
        self.read_moves(now);
        for id in ended {
            self.sessions.remove(&id);
        }
        let live: Vec<&String> = self.sessions.values().map(|s| &s.cwd).collect();
        self.folders.retain(|cwd, _| live.contains(&cwd));
        self.hold_commits();
        let mut moves: Vec<GuardMove> = self.moves.values().flatten().cloned().collect();
        moves.sort_unstable_by_key(|m| m.id);
        let mut refusals: Vec<GuardRefusal> = self.refusals.values().flatten().cloned().collect();
        refusals.sort_unstable_by_key(|r| r.id);
        GuardEvents {
            sessions: self
                .sessions
                .iter()
                .map(|(id, s)| GuardedSession {
                    id: *id,
                    cwd: s.cwd.clone(),
                    rules: s.rules.clone(),
                })
                .collect(),
            refusals,
            moves,
        }
    }
}

/// The live sessions of every task with the rules they started with, and what
/// their git wrapper refused or did not stop.
#[tauri::command]
pub(crate) async fn guardrails_events() -> GuardEvents {
    with_watch(|w| w.drain(super::terminal::session_is_live, now_ms()))
}

/// Parity entry, compared with `dev-guardrails.mjs`: `agent-args` `{agent,
/// flag, held}`, `parse-line` `{line}`, `moves` `{cwd}`, `evaluate` `{rules,
/// root, tool, input, cwd}`, `launch` `{all}` (a guarded Claude's settings), and with a `store` path `get` `{cwd}`, `set`
/// and `set-defaults` `{cwd, rules}`.
pub(crate) fn parity(action: &str, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    use serde_json::{json, Value};
    let text = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .ok_or(format!("missing {k}"))
    };
    let rules = || -> Result<Option<Rules>, String> {
        serde_json::from_value(args.get("rules").cloned().unwrap_or(Value::Null))
            .map_err(|_| "invalid guardrails".to_string())
    };
    let answer = |g: Guardrails| serde_json::to_value(g).map_err(|e| e.to_string());
    match action {
        "agent-args" => {
            let flag = args.get("flag").and_then(Value::as_bool).unwrap_or(false);
            let held = args.get("held").and_then(Value::as_bool).unwrap_or(false);
            Ok(json!(agent_tab_args(text("agent")?, flag, held)))
        }
        "moves" => serde_json::to_value(super::guard_moves::parity(Path::new(text("cwd")?)))
            .map_err(|e| e.to_string()),
        "evaluate" => {
            let rules = rules()?.unwrap_or_default();
            let input = args.get("input").and_then(Value::as_object);
            let refused = guard_rules::evaluate(
                rules.paths.as_deref(),
                &rules.deny,
                Path::new(text("root")?),
                text("tool")?,
                input.ok_or("missing input")?,
                args.get("cwd").and_then(Value::as_str).map(Path::new),
            );
            serde_json::to_value(refused).map_err(|e| e.to_string())
        }
        "launch" => Ok(super::claude_hooks::guard_settings(
            args.get("all").and_then(Value::as_bool).unwrap_or(false),
        )),
        "parse-line" => Ok(json!(parse_line(text("line")?))),
        "get" => answer(get_at(Path::new(text("cwd")?), Path::new(text("store")?))?),
        "set" => answer(set_at(
            Path::new(text("cwd")?),
            rules()?,
            Path::new(text("store")?),
        )?),
        "set-defaults" => answer(set_defaults_at(
            Path::new(text("cwd")?),
            rules()?,
            Path::new(text("store")?),
        )?),
        other => Err(format!("unknown action: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NO_COMMIT: Rules = Rules {
        push: Hold::Agent,
        commit: Hold::Blocked,
        paths: None,
        deny: Vec::new(),
    };
    const NOTHING: Rules = Rules {
        push: Hold::Blocked,
        commit: Hold::Blocked,
        paths: None,
        deny: Vec::new(),
    };

    struct Repo {
        root: PathBuf,
        store: PathBuf,
    }

    impl Repo {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "gitwand-guardrails-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(root.join("repo")).unwrap();
            let r = Repo {
                store: root.join("store").join("guardrails.json"),
                root: root.canonicalize().unwrap(),
            };
            r.git(&["init", "-q", "-b", "main"]);
            r.git(&["config", "user.name", "T"]);
            r.git(&["config", "user.email", "t@example.com"]);
            r.git(&["commit", "-q", "--allow-empty", "-m", "first"]);
            r
        }
        fn cwd(&self) -> PathBuf {
            self.root.join("repo")
        }
        fn git(&self, args: &[&str]) {
            let o = std::process::Command::new("git")
                .args(args)
                .current_dir(self.cwd())
                .output()
                .unwrap();
            assert!(o.status.success(), "{args:?}");
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn nothing_is_held_until_something_is_set() {
        let r = Repo::new();
        let g = get_at(&r.cwd(), &r.store).unwrap();
        assert_eq!(
            (g.rules, g.own, g.defaults),
            (Rules::default(), false, None)
        );
        assert_eq!(Rules::default().tab_guard(), None);
        assert_eq!(Rules::default().run_guard(), Guard::RUN);
    }

    #[test]
    fn a_task_keeps_its_own_rules_and_the_others_follow_the_defaults() {
        let r = Repo::new();
        let g = set_defaults_at(&r.cwd(), Some(NO_COMMIT), &r.store).unwrap();
        assert_eq!((g.rules, g.own), (NO_COMMIT, false));
        let g = set_at(&r.cwd(), Some(Rules::default()), &r.store).unwrap();
        assert_eq!((g.rules, g.own), (Rules::default(), true));
        let g = set_at(&r.cwd(), None, &r.store).unwrap();
        assert_eq!((g.rules, g.own), (NO_COMMIT, false));
        let g = set_defaults_at(&r.cwd(), None, &r.store).unwrap();
        assert_eq!((g.rules, g.defaults), (Rules::default(), None));
    }

    #[test]
    fn a_run_never_pushes_whatever_the_task_says() {
        assert!(Rules::default().run_guard().push);
        assert!(NO_COMMIT.run_guard().push && NO_COMMIT.run_guard().commit);
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error_not_no_rules() {
        let r = Repo::new();
        std::fs::create_dir_all(r.store.parent().unwrap()).unwrap();
        for text in [
            "{",
            "{}",
            r#"{"version":3,"tasks":{}}"#,
            r#"{"version":2,"defaults":{"push":"agent","commit":"agent","paths":["../x"]}}"#,
            r#"{"version":1,"defaults":{"push":"never","commit":"agent"}}"#,
        ] {
            std::fs::write(&r.store, text).unwrap();
            assert!(get_at(&r.cwd(), &r.store).is_err(), "{text}");
            assert!(set_at(&r.cwd(), Some(NOTHING), &r.store).is_err(), "{text}");
            assert_eq!(std::fs::read_to_string(&r.store).unwrap(), text);
            let mut cmd = std::process::Command::new("git");
            assert!(guard_run_with(&mut cmd, u64::MAX, &r.cwd(), "/a", None, &r.store).is_err());
        }
    }

    #[test]
    fn a_task_keeps_its_rules_when_it_or_its_repository_moves() {
        let r = Repo::new();
        r.git(&["worktree", "add", "-q", "../wt"]);
        let own = |cwd: &Path| {
            let g = get_at(cwd, &r.store).unwrap();
            (g.rules, g.own)
        };
        set_at(&r.root.join("wt"), Some(NO_COMMIT), &r.store).unwrap();
        assert_eq!(own(&r.cwd()), (Rules::default(), false));
        r.git(&["worktree", "move", "../wt", "../wt2"]);
        assert_eq!(own(&r.root.join("wt2")), (NO_COMMIT, true));
        set_at(&r.cwd(), Some(NOTHING), &r.store).unwrap();
        std::fs::rename(r.cwd(), r.root.join("renamed")).unwrap();
        assert_eq!(own(&r.root.join("renamed")), (NOTHING, true));
        // Another task at the place of one that is gone has none of its rules.
        std::fs::rename(r.root.join("renamed"), r.cwd()).unwrap();
        r.git(&["worktree", "repair", "../wt2"]);
        r.git(&["worktree", "remove", "../wt2"]);
        r.git(&["worktree", "add", "-q", "--detach", "../wt2"]);
        assert_eq!(own(&r.root.join("wt2")), (Rules::default(), false));
    }

    #[test]
    fn a_damaged_id_is_an_error_not_no_rules() {
        let r = Repo::new();
        set_at(&r.cwd(), Some(NOTHING), &r.store).unwrap();
        std::fs::write(id_file(&git_dir(&r.cwd()).unwrap()), "x").unwrap();
        assert!(get_at(&r.cwd(), &r.store).is_err());
    }

    #[test]
    fn the_tasks_that_are_gone_make_room() {
        let r = Repo::new();
        let mut store = read_store(&r.store).unwrap();
        for n in 0..MAX_ENTRIES {
            store.tasks.insert(
                format!("{n:032x}"),
                Entry {
                    rules: NOTHING,
                    git_dir: "/nowhere/at/all".into(),
                },
            );
        }
        super::super::worktree_trust::save_store(&r.store, &store).unwrap();
        set_at(&r.cwd(), Some(NO_COMMIT), &r.store).unwrap();
        assert_eq!(read_store(&r.store).unwrap().tasks.len(), 1);
    }

    #[test]
    fn codex_gets_its_own_server_and_a_plain_shell() {
        assert_eq!(
            agent_tab_args("codex", true, true),
            ["--no-daemon", "-c", "allow_login_shell=false"]
        );
        assert_eq!(
            agent_tab_args("codex", false, true),
            ["-c", "allow_login_shell=false"]
        );
        // Nothing held: its own server, and the shell as the user has it.
        assert_eq!(agent_tab_args("codex", true, false), ["--no-daemon"]);
        assert!(agent_tab_args("codex", false, false).is_empty());
        assert!(agent_tab_args("claude", true, true).is_empty());
    }

    #[test]
    fn only_the_wrappers_lines_are_read() {
        assert_eq!(
            parse_line("push\tsend-pack"),
            Some(("push".into(), "send-pack".into()))
        );
        assert_eq!(
            parse_line("other\t\r"),
            Some(("other".into(), String::new()))
        );
        for bad in ["", "push", "push\t", "commit\trm -rf", "other\tx", "x\ty"] {
            assert_eq!(parse_line(bad), None, "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_tab_that_cannot_push_commits_as_the_project() {
        let r = Repo::new();
        let who = serde_json::json!({"name": "Jo", "email": "jo@x"});
        let who: CommitIdentity = serde_json::from_value(who).unwrap();
        let no_push = Rules {
            push: Hold::Blocked,
            ..Rules::default()
        };
        let by = |rules: Rules, id: u64| {
            let env = tab_env(id, &r.cwd(), "/shown", (&rules, false), Some(&who), None).unwrap();
            let mut c = std::process::Command::new("sh");
            c.args([
                "-c",
                "unset GIT_CONFIG_PARAMETERS; git var GIT_COMMITTER_IDENT",
            ])
            .envs(env.iter().filter_map(|(k, v)| Some((k, v.as_ref()?))))
            .current_dir(r.cwd());
            String::from_utf8(c.output().unwrap().stdout).unwrap()
        };
        assert!(by(no_push, u64::MAX - 7).starts_with("Jo <jo@x>"));
        // Nothing held, no wrapper: git's config names the committer.
        assert!(!by(Rules::default(), u64::MAX - 8).starts_with("Jo"));
        with_watch(|w| {
            w.sessions.remove(&(u64::MAX - 7));
            w.sessions.remove(&(u64::MAX - 8));
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_guarded_tab_cannot_commit_and_gitwand_reads_why() {
        let r = Repo::new();
        let id = u64::MAX - 1;
        let env = tab_env(id, &r.cwd(), "/shown", (&NO_COMMIT, false), None, None).unwrap();
        let run = |args: &[&str]| {
            let mut c = std::process::Command::new("sh");
            c.args(["-c", "exec git \"$@\"", "sh"])
                .args(args)
                .current_dir(r.cwd());
            for (k, v) in &env {
                match v {
                    Some(v) => c.env(k, v),
                    None => c.env_remove(k),
                };
            }
            c.output().unwrap()
        };
        assert!(run(&["status"]).status.success());
        for args in [
            &["commit", "--allow-empty", "-m", "x"][..],
            &["-C", ".", "cherry-pick", "HEAD"],
            &["-c", "alias.x=commit", "x"],
            &["history", "reword", "HEAD"],
            &["cherry-pick", "HEAD", "--quit", "HEAD"],
        ] {
            let o = run(args);
            assert!(!o.status.success(), "{args:?}");
            assert!(
                String::from_utf8_lossy(&o.stderr).contains("GitWand guardrail"),
                "{args:?}"
            );
        }
        // Leaving a cherry-pick commits nothing: git itself answers.
        assert!(run(&["cherry-pick", "--quit"]).status.success());
        // Pushes are the agent's here: the wrapper lets git answer.
        let o = run(&["push"]);
        assert!(!String::from_utf8_lossy(&o.stderr).contains("GitWand"));

        let mut w = Watch::default();
        let s = with_watch(|w| w.sessions.remove(&id)).unwrap();
        let log = s.log.clone().unwrap();
        w.sessions.insert(id, s);
        let e = w.drain(|_| Some(true), 7);
        let seen: Vec<_> = e
            .refusals
            .iter()
            .map(|r| (r.rule.as_str(), r.command.as_str()))
            .collect();
        assert_eq!(
            seen,
            [
                ("commit", "commit"),
                ("commit", "cherry-pick"),
                ("other", ""),
                ("commit", "history"),
                ("commit", "cherry-pick")
            ]
        );
        assert_eq!(e.refusals[0].cwd, "/shown");
        assert_eq!(e.sessions.len(), 1);
        // Read once; kept in the list; the log goes with the session.
        let e = w.drain(|_| Some(false), 8);
        assert_eq!(e.refusals.len(), 5);
        assert!(!log.exists());
        assert!(w.drain(|_| None, 9).sessions.is_empty());
    }

    #[test]
    fn a_commit_nothing_stopped_is_listed_until_the_session_ends() {
        let r = Repo::new();
        let mut w = Watch::default();
        w.sessions.insert(
            3,
            Guarded {
                cwd: "/shown".into(),
                root: r.cwd(),
                hooked: false,
                rules: NO_COMMIT,
                log: None,
                read: 0,
                since: Instant::now(),
                seen: false,
            },
        );
        w.folders
            .insert("/shown".into(), Folder::open(&r.cwd()).unwrap());
        w.hold_commits();
        let commit = || {
            let o = std::process::Command::new("git")
                .args(["commit", "-q", "--allow-empty", "-m", "x"])
                .env("GIT_COMMITTER_DATE", "1700000000 +0000")
                .current_dir(r.cwd())
                .output()
                .unwrap();
            assert!(o.status.success());
        };
        commit();
        let e = w.drain(|_| Some(true), 7);
        assert_eq!(e.moves.len(), 1);
        assert_eq!(
            serde_json::to_value(&e.moves[0]).unwrap(),
            serde_json::json!({"id": 1, "sessionId": 3, "cwd": "/shown", "branch": null,
                "from": e.moves[0].what.from, "to": e.moves[0].what.to, "count": 1, "at": 7})
        );
        // The last ones too, in the read that sees the session ended.
        commit();
        assert_eq!(w.drain(|_| Some(false), 8).moves.len(), 2);
        assert!(w.folders.is_empty());
        commit();
        assert_eq!(w.drain(|_| None, 9).moves.len(), 2);
    }

    fn rules(v: serde_json::Value) -> Rules {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn an_older_gitwand_refuses_only_a_file_with_rules_it_does_not_know() {
        let r = Repo::new();
        let version = || {
            let text = std::fs::read_to_string(&r.store).unwrap();
            serde_json::from_str::<serde_json::Value>(&text).unwrap()["version"].clone()
        };
        set_at(&r.cwd(), Some(NO_COMMIT), &r.store).unwrap();
        assert_eq!(version(), 1);
        let docs = rules(serde_json::json!({"push": "agent", "commit": "agent",
            "paths": ["docs/"], "deny": [{"match": "prefix", "text": "gh"}]}));
        assert_eq!(
            set_at(&r.cwd(), Some(docs.clone()), &r.store)
                .unwrap()
                .rules,
            docs
        );
        assert_eq!(version(), 2);
        // The default takes the commands, not the paths.
        let g = set_defaults_at(&r.cwd(), Some(docs.clone()), &r.store).unwrap();
        assert_eq!(
            g.defaults,
            Some(Rules {
                paths: None,
                ..docs
            })
        );
        set_defaults_at(&r.cwd(), None, &r.store).unwrap();
        set_at(&r.cwd(), None, &r.store).unwrap();
        assert_eq!(version(), 1);
        // No path at all is no rule.
        let none = rules(serde_json::json!({"push": "agent", "commit": "agent", "paths": []}));
        assert_eq!(none, Rules::default());
    }

    #[test]
    fn a_hooked_session_follows_the_rules_live_and_lists_what_is_refused() {
        let r = Repo::new();
        let (id, other) = (u64::MAX - 20, u64::MAX - 21);
        let gh = rules(serde_json::json!({"push": "agent", "commit": "agent",
            "deny": [{"match": "prefix", "text": "gh"}]}));
        set_at(&r.cwd(), Some(gh.clone()), &r.store).unwrap();
        assert!(tab_env(id, &r.cwd(), "/live", (&gh, true), None, None)
            .unwrap()
            .is_empty());
        tab_env(other, &r.cwd(), "/live", (&gh, false), None, None).unwrap();
        let ask = |id: u64, tool: &str, input: serde_json::Value| {
            let body = serde_json::json!({"tool_name": tool, "tool_input": input, "cwd": r.cwd()});
            decide(id, body.as_object().unwrap())
        };
        assert!(ask(id, "Bash", serde_json::json!({"command": "gh pr list"})).is_some());
        assert_eq!(ask(id, "Bash", serde_json::json!({"command": "ls"})), None);
        assert_eq!(
            ask(id, "Write", serde_json::json!({"file_path": "a.txt"})),
            None
        );

        let docs =
            rules(serde_json::json!({"push": "blocked", "commit": "agent", "paths": ["docs/"]}));
        set_at(&r.cwd(), Some(docs), &r.store).unwrap();
        refresh_live(&r.store);
        assert_eq!(
            ask(id, "Bash", serde_json::json!({"command": "gh pr list"})),
            None
        );
        assert!(ask(id, "Write", serde_json::json!({"file_path": "a.txt"})).is_some());

        let (seen, started, untouched) = with_watch(|w| {
            let seen: Vec<_> = w
                .refusals
                .remove("/live")
                .unwrap()
                .into_iter()
                .map(|r| (r.rule, r.command))
                .collect();
            let a = w.sessions.remove(&id).unwrap().rules;
            let b = w.sessions.remove(&other).unwrap().rules;
            w.folders.remove("/live");
            (seen, a, b)
        });
        assert_eq!(
            seen,
            [
                ("deny".into(), "gh".into()),
                ("paths".to_string(), "a.txt".to_string())
            ]
        );
        // What the wrapper holds stays as it started.
        assert_eq!(started.push, Hold::Agent);
        assert_eq!(untouched, gh);
        // A session GitWand does not know, or a call without a tool: refused.
        assert!(ask(id, "Bash", serde_json::json!({"command": "ls"})).is_some());
    }

    #[test]
    fn a_folder_keeps_its_last_refusals() {
        let log = std::env::temp_dir().join(format!(
            "gitwand-guard-log-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&log, "push\tpush\n".repeat(60) + "push\tpu").unwrap();
        let mut w = Watch::default();
        w.sessions.insert(
            1,
            Guarded {
                cwd: "/a".into(),
                root: "/a".into(),
                hooked: false,
                rules: NOTHING,
                log: Some(log),
                read: 0,
                since: Instant::now(),
                seen: false,
            },
        );
        let e = w.drain(|_| Some(false), 1);
        assert_eq!(e.refusals.len(), MAX_REFUSALS);
        assert_eq!(e.refusals.last().unwrap().id, 60);
    }
}
