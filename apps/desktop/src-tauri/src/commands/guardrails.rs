//! What a task lets its agents do with git: whether they may push, whether
//! they may commit. GitWand holds it at the start of each agent tab and of
//! each turn of a background run, through the git wrapper of
//! `run_push_block.rs`. A guardrail only tightens: a run never pushes,
//! whatever its task says.
//!
//! The rules live in `{data_local_dir}/gitwand/guardrails.json`, written only
//! here, keyed by the repository's common git dir and the task's id: not in
//! the repository, which an agent writes in. A task without rules of its own
//! follows `defaults`, and with none either, nothing is held. A file that is
//! damaged, or that a newer GitWand wrote, is an error for every reader: an
//! agent does not start rather than start without its rules.
//!
//! What the wrapper refuses reaches GitWand through one file per session
//! ([`GUARD_LOG_ENV`]), read when the page asks (`guardrails_events`).

use super::run_push_block::{shim_parent, Guard, GUARD_LOG_ENV};
use crate::repo_registry::RepoDir;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const VERSION: u64 = 1;
/// Tasks with rules of their own, over every repository.
const MAX_ENTRIES: usize = 500;
/// Refusals kept per folder.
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

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rules {
    pub push: Hold,
    pub commit: Hold,
}

impl Rules {
    fn holds(self) -> bool {
        self != Rules::default()
    }

    /// The block of an agent tab; `None` when nothing is held.
    fn tab_guard(self) -> Option<Guard> {
        self.holds().then_some(Guard {
            push: self.push == Hold::Blocked,
            commit: self.commit == Hold::Blocked,
            tab: true,
        })
    }

    /// The block of a run's turn: a run never pushes.
    fn run_guard(self) -> Guard {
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
    /// Common git dir → task id → rules.
    #[serde(default)]
    tasks: BTreeMap<String, BTreeMap<String, Rules>>,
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
    if raw.get("version").and_then(serde_json::Value::as_u64) != Some(VERSION) {
        return Err(fail("it was written by another version".to_string()));
    }
    serde_json::from_value(raw).map_err(|_| fail("it is damaged".to_string()))
}

/// The task `cwd` is: its repository's key, and its id in the registry
/// (`None`: the registry does not list this folder yet).
fn task_of(cwd: &Path) -> Result<(PathBuf, String, Option<String>), String> {
    let common = crate::worktree::record::common_dir(cwd)?;
    let real = common.canonicalize().unwrap_or_else(|_| common.clone());
    let id = crate::worktree::tasks::active_id_at(&common, cwd)?;
    Ok((common, crate::worktree::record::repo_key(&real), id))
}

/// The rules of the task `cwd`, and whether they are its own.
fn rules_at(cwd: &Path, store: &Store) -> Result<(Rules, bool), String> {
    // Nothing set anywhere: no need to know which task this is.
    if store.defaults.is_none() && store.tasks.is_empty() {
        return Ok((Rules::default(), false));
    }
    let (_, key, id) = task_of(cwd)?;
    let own = id.and_then(|id| store.tasks.get(&key)?.get(&id).copied());
    Ok((own.or(store.defaults).unwrap_or_default(), own.is_some()))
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
        let (common, key, id) = task_of(cwd)?;
        let id = id.ok_or("GitWand does not list this folder as a task yet. Try again.")?;
        // Tasks that left the registry take their rules with them.
        let known: Vec<String> = crate::worktree::tasks::load(&common)?
            .into_iter()
            .map(|t| t.id)
            .collect();
        let of_repo = store.tasks.entry(key).or_default();
        of_repo.retain(|id, _| known.contains(id));
        match rules {
            Some(r) => of_repo.insert(id, r),
            None => of_repo.remove(&id),
        };
        store.tasks.retain(|_, t| !t.is_empty());
        if store.tasks.values().map(BTreeMap::len).sum::<usize>() > MAX_ENTRIES {
            return Err(format!(
                "Too many tasks have guardrails of their own ({MAX_ENTRIES} at most)."
            ));
        }
        super::worktree_trust::save_store(path, &store)?;
    }
    get_at(cwd, path)
}

fn set_defaults_at(cwd: &Path, rules: Option<Rules>, path: &Path) -> Result<Guardrails, String> {
    {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut store = read_store(path)?;
        store.defaults = rules.filter(|r| r.holds());
        super::worktree_trust::save_store(path, &store)?;
    }
    get_at(cwd, path)
}

/// The guardrails of the task `cwd`.
#[tauri::command]
pub(crate) async fn guardrails_get(cwd: RepoDir) -> Result<Guardrails, String> {
    get_at(Path::new(cwd.as_str()), &store_path())
}

/// Sets them (`null`: back to the defaults). For the sessions started next.
#[tauri::command]
pub(crate) async fn guardrails_set(
    cwd: RepoDir,
    rules: Option<Rules>,
) -> Result<Guardrails, String> {
    set_at(Path::new(cwd.as_str()), rules, &store_path())
}

/// Sets what every task without rules of its own follows. `cwd`: the task
/// whose guardrails are answered.
#[tauri::command]
pub(crate) async fn guardrails_set_defaults(
    cwd: RepoDir,
    rules: Option<Rules>,
) -> Result<Guardrails, String> {
    set_defaults_at(Path::new(cwd.as_str()), rules, &store_path())
}

// ── Sessions ────────────────────────────────────────────────────────────────

/// A session GitWand started for a task, and the log its git wrapper writes.
struct Guarded {
    /// The folder as the page spelled it.
    cwd: String,
    rules: Rules,
    log: Option<PathBuf>,
    read: u64,
    since: Instant,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuardRefusal {
    id: u64,
    session_id: u64,
    cwd: String,
    /// `push`, `commit`, or `other` (an alias, an option git does not know).
    rule: String,
    /// The refused git command; empty for `other`.
    command: String,
    /// When GitWand read it, in ms.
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
}

#[derive(Default)]
struct Watch {
    sessions: BTreeMap<u64, Guarded>,
    refusals: HashMap<String, VecDeque<GuardRefusal>>,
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
fn watch_session(id: u64, cwd: &str, rules: Rules, logs: bool) -> Result<Option<PathBuf>, String> {
    let known = with_watch(|w| w.sessions.get(&id).and_then(|s| s.log.clone()));
    let log = match known {
        Some(log) => Some(log),
        None if logs => Some(new_log(&std::env::temp_dir(), id)?),
        None => None,
    };
    with_watch(|w| {
        let s = w.sessions.entry(id).or_insert(Guarded {
            cwd: cwd.to_string(),
            rules,
            log: log.clone(),
            read: 0,
            since: Instant::now(),
        });
        s.rules = rules;
    });
    Ok(log)
}

/// Puts the task's guardrails on a run's turn: never a push, and no commit
/// when the task holds them.
pub(crate) fn guard_run(
    cmd: &mut std::process::Command,
    id: u64,
    cwd: &Path,
) -> Result<(), String> {
    guard_run_with(cmd, id, cwd, &store_path())
}

fn guard_run_with(
    cmd: &mut std::process::Command,
    id: u64,
    cwd: &Path,
    store: &Path,
) -> Result<(), String> {
    let (rules, _) = rules_at(cwd, &read_store(store)?)?;
    super::run_push_block::apply_guard(cmd, cwd, rules.run_guard())?;
    if let Some(log) = watch_session(id, &cwd.to_string_lossy(), rules, true)? {
        cmd.env(GUARD_LOG_ENV, log);
    }
    Ok(())
}

/// The rules an agent tab of the task `cwd` starts with.
pub(crate) fn tab_rules(cwd: &Path) -> Result<Rules, String> {
    Ok(rules_at(cwd, &read_store(&store_path())?)?.0)
}

/// The arguments a guarded tab of `agent` needs for the wrapper to reach its
/// shell. Codex runs its commands in a server its tabs share, with the
/// environment of the tab that started it, and through a login shell, which
/// builds `PATH` again: a guarded tab has its own server and a plain shell.
/// `flag`: this Codex knows `--no-daemon` (an older one has no such server).
pub(crate) fn agent_guard_args(agent: &str, flag: bool) -> Vec<&'static str> {
    if agent != "codex" {
        return Vec::new();
    }
    let mut args = Vec::new();
    if flag {
        args.push("--no-daemon");
    }
    args.extend(["-c", "allow_login_shell=false"]);
    args
}

/// The variables an agent tab gets, set (`Some`) or removed (`None`), over
/// `path`, the `PATH` it would have had. Empty when nothing is held.
pub(crate) fn tab_env(
    id: u64,
    cwd: &Path,
    shown: &str,
    rules: Rules,
    path: Option<&std::ffi::OsStr>,
) -> Result<Vec<(std::ffi::OsString, Option<std::ffi::OsString>)>, String> {
    let guard = rules.tab_guard();
    let log = watch_session(id, shown, rules, guard.is_some())?;
    let Some(guard) = guard else {
        return Ok(Vec::new());
    };
    // `apply_guard` reads and writes a `Command`; the PTY takes its own kind.
    let mut cmd = std::process::Command::new("git");
    if let Some(p) = path {
        cmd.env("PATH", p);
    }
    super::run_push_block::apply_guard(&mut cmd, cwd, guard)?;
    if let Some(log) = log {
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

impl Watch {
    /// Reads every log; the log of a session that ended (`live`: `None` for a
    /// session the terminal does not know) is read a last time, then removed.
    fn drain(&mut self, live: impl Fn(u64) -> Option<bool>, now: u64) -> GuardEvents {
        let mut ended = Vec::new();
        for (id, s) in &mut self.sessions {
            let over = !live(*id).unwrap_or(s.since.elapsed() < STARTING);
            if let Some(log) = &s.log {
                let (lines, read) = read_new(log, s.read);
                s.read = read;
                for (rule, command) in lines {
                    self.next += 1;
                    let list = self.refusals.entry(s.cwd.clone()).or_default();
                    list.push_back(GuardRefusal {
                        id: self.next,
                        session_id: *id,
                        cwd: s.cwd.clone(),
                        rule,
                        command,
                        at: now,
                    });
                    if list.len() > MAX_REFUSALS {
                        list.pop_front();
                    }
                }
                if over {
                    let _ = std::fs::remove_file(log);
                }
            }
            if over {
                ended.push(*id);
            }
        }
        for id in ended {
            self.sessions.remove(&id);
        }
        let mut refusals: Vec<GuardRefusal> = self.refusals.values().flatten().cloned().collect();
        refusals.sort_unstable_by_key(|r| r.id);
        GuardEvents {
            sessions: self
                .sessions
                .iter()
                .map(|(id, s)| GuardedSession {
                    id: *id,
                    cwd: s.cwd.clone(),
                    rules: s.rules,
                })
                .collect(),
            refusals,
        }
    }
}

/// The live sessions of every task with the rules they started with, and what
/// their git wrapper refused.
#[tauri::command]
pub(crate) async fn guardrails_events() -> GuardEvents {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    with_watch(|w| w.drain(super::terminal::session_is_live, now))
}

/// Parity entry, compared with `dev-guardrails.mjs`: `agent-args` `{agent,
/// flag}`, `parse-line` `{line}`, and with a `store` path `get` `{cwd}`, `set`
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
            Ok(json!(agent_guard_args(text("agent")?, flag)))
        }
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
    };
    const NOTHING: Rules = Rules {
        push: Hold::Blocked,
        commit: Hold::Blocked,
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
            r.sync();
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
        fn sync(&self) {
            let common = crate::worktree::record::common_dir(&self.cwd()).unwrap();
            crate::worktree::tasks::sync(&common, &[self.cwd().to_string_lossy().into_owned()])
                .unwrap();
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
            r#"{"version":2,"tasks":{}}"#,
            r#"{"version":1,"defaults":{"push":"never","commit":"agent"}}"#,
        ] {
            std::fs::write(&r.store, text).unwrap();
            assert!(get_at(&r.cwd(), &r.store).is_err(), "{text}");
            assert!(set_at(&r.cwd(), Some(NOTHING), &r.store).is_err(), "{text}");
            assert_eq!(std::fs::read_to_string(&r.store).unwrap(), text);
            let mut cmd = std::process::Command::new("git");
            assert!(guard_run_with(&mut cmd, u64::MAX, &r.cwd(), &r.store).is_err());
        }
    }

    #[test]
    fn rules_of_tasks_that_are_gone_are_dropped() {
        let r = Repo::new();
        set_at(&r.cwd(), Some(NOTHING), &r.store).unwrap();
        let mut store = read_store(&r.store).unwrap();
        let of_repo = store.tasks.values_mut().next().unwrap();
        of_repo.insert("gone".to_string(), NOTHING);
        super::super::worktree_trust::save_store(&r.store, &store).unwrap();
        set_at(&r.cwd(), Some(NO_COMMIT), &r.store).unwrap();
        let store = read_store(&r.store).unwrap();
        assert_eq!(store.tasks.values().next().unwrap().len(), 1);
    }

    #[test]
    fn codex_gets_its_own_server_and_a_plain_shell() {
        assert_eq!(
            agent_guard_args("codex", true),
            ["--no-daemon", "-c", "allow_login_shell=false"]
        );
        assert_eq!(
            agent_guard_args("codex", false),
            ["-c", "allow_login_shell=false"]
        );
        assert!(agent_guard_args("claude", true).is_empty());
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
    fn a_guarded_tab_cannot_commit_and_gitwand_reads_why() {
        let r = Repo::new();
        let id = u64::MAX - 1;
        let env = tab_env(id, &r.cwd(), "/shown", NO_COMMIT, None).unwrap();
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
        ] {
            let o = run(args);
            assert!(!o.status.success(), "{args:?}");
            assert!(
                String::from_utf8_lossy(&o.stderr).contains("GitWand guardrail"),
                "{args:?}"
            );
        }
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
                ("other", "")
            ]
        );
        assert_eq!(e.refusals[0].cwd, "/shown");
        assert_eq!(e.sessions.len(), 1);
        // Read once; kept in the list; the log goes with the session.
        let e = w.drain(|_| Some(false), 8);
        assert_eq!(e.refusals.len(), 3);
        assert!(!log.exists());
        assert!(w.drain(|_| None, 9).sessions.is_empty());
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
                rules: NOTHING,
                log: Some(log),
                read: 0,
                since: Instant::now(),
            },
        );
        let e = w.drain(|_| Some(false), 1);
        assert_eq!(e.refusals.len(), MAX_REFUSALS);
        assert_eq!(e.refusals.last().unwrap().id, 60);
    }
}
