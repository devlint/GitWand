//! Install, remove and check GitWand's Claude Code hooks in a Claude config
//! directory's `settings.json`.
//!
//! The file belongs to the user: only entries carrying `MARKER` are ever
//! touched, every other key and hook keeps its value and its position, a file
//! that does not parse is never rewritten, and writes are atomic (temp file +
//! rename, through a symlink when `settings.json` is one) with a backup of the
//! previous bytes next to it.

use super::agent_hooks::HOOK_EVENTS;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub(crate) const MARKER: &str = "# gitwand-managed-hook";
const SETTINGS: &str = "settings.json";
const BACKUP: &str = "settings.json.gitwand-bak";
const TMP_SUFFIX: &str = ".gitwand-tmp";

/// The one command string used for the per-launch injection and the global
/// install. It exits 0 always, prints nothing, and does nothing outside a
/// GitWand terminal (no `GITWAND_HOOK_URL`).
pub(crate) fn hook_command(event: &str) -> String {
    format!(
        r#"[ -n "$GITWAND_HOOK_URL" ] && curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_TOKEN" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: {event}" --data-binary @- ; exit 0 {MARKER}"#
    )
}

fn gitwand_group(event: &str) -> Value {
    let mut group = Map::new();
    if event == "PreToolUse" || event == "PostToolUse" {
        group.insert("matcher".into(), json!("*"));
    }
    group.insert(
        "hooks".into(),
        json!([{ "type": "command", "command": hook_command(event), "timeout": 5 }]),
    );
    Value::Object(group)
}

/// The `hooks` object GitWand owns: one group per event.
pub(crate) fn gitwand_hooks() -> Value {
    let mut hooks = Map::new();
    for e in HOOK_EVENTS {
        hooks.insert(e.into(), json!([gitwand_group(e)]));
    }
    Value::Object(hooks)
}

pub(crate) fn launch_settings() -> Value {
    json!({ "hooks": gitwand_hooks() })
}

/// `$CLAUDE_CONFIG_DIR` when set and non-empty, else `<home>/.claude`.
pub(crate) fn config_dir(
    env: impl Fn(&str) -> Option<String>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    match env("CLAUDE_CONFIG_DIR") {
        Some(d) if !d.is_empty() => Some(PathBuf::from(d)),
        _ => home.map(|h| h.join(".claude")),
    }
}

fn real_config_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|h| !h.is_empty()))
        .map(PathBuf::from);
    config_dir(|k| std::env::var(k).ok(), home)
        .ok_or_else(|| "cannot locate the Claude config directory".to_string())
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HooksState {
    Installed,
    Outdated,
    Absent,
    Unreadable,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaudeHooksStatus {
    pub state: HooksState,
    pub path: String,
    /// What an install adds (the disclosure shown before consent).
    pub planned: Value,
}

enum Loaded {
    Missing,
    Doc {
        bytes: Vec<u8>,
        root: Map<String, Value>,
    },
    Unreadable,
}

fn load(path: &Path) -> Loaded {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Loaded::Missing,
        Err(_) => return Loaded::Unreadable,
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Loaded::Unreadable;
    };
    if text.trim().is_empty() {
        return Loaded::Doc {
            bytes,
            root: Map::new(),
        };
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(root)) if hooks_shape_ok(&root) => Loaded::Doc { bytes, root },
        _ => Loaded::Unreadable,
    }
}

/// `hooks` must be an object of arrays, else we would have to guess.
fn hooks_shape_ok(root: &Map<String, Value>) -> bool {
    match root.get("hooks") {
        None => true,
        Some(Value::Object(h)) => h.values().all(Value::is_array),
        Some(_) => false,
    }
}

fn is_marked(hook: &Value) -> bool {
    hook.get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| c.contains(MARKER))
}

/// `(event, command)` of every marked hook.
fn marked_commands(root: &Map<String, Value>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(Value::Object(hooks)) = root.get("hooks") else {
        return out;
    };
    for (event, groups) in hooks {
        for group in groups.as_array().into_iter().flatten() {
            let list = group.get("hooks").and_then(Value::as_array);
            for hook in list.into_iter().flatten() {
                if is_marked(hook) {
                    let cmd = hook.get("command").and_then(Value::as_str).unwrap_or("");
                    out.push((event.clone(), cmd.to_string()));
                }
            }
        }
    }
    out
}

fn state_of(root: &Map<String, Value>) -> HooksState {
    let marked = marked_commands(root);
    if marked.is_empty() {
        return HooksState::Absent;
    }
    let current = HOOK_EVENTS.iter().all(|e| {
        let mine: Vec<_> = marked.iter().filter(|(ev, _)| ev == e).collect();
        mine.len() == 1 && mine[0].1 == hook_command(e)
    }) && marked
        .iter()
        .all(|(ev, _)| HOOK_EVENTS.contains(&ev.as_str()));
    if current {
        HooksState::Installed
    } else {
        HooksState::Outdated
    }
}

/// Removes every marked hook. A group left with no hooks because of that, an
/// event array left empty because of that, and a `hooks` object left empty
/// because of that are dropped; anything that was already empty is kept.
fn strip_marked(root: &mut Map<String, Value>) {
    let Some(Value::Object(hooks)) = root.get_mut("hooks") else {
        return;
    };
    let mut emptied = Vec::new();
    for (event, groups) in hooks.iter_mut() {
        let Value::Array(groups) = groups else {
            continue;
        };
        let mut changed = false;
        groups.retain_mut(|group| {
            let Some(Value::Array(list)) = group.get_mut("hooks") else {
                return true;
            };
            let before = list.len();
            list.retain(|h| !is_marked(h));
            if list.len() == before {
                return true;
            }
            changed = true;
            !list.is_empty()
        });
        if changed && groups.is_empty() {
            emptied.push(event.clone());
        }
    }
    let touched = !emptied.is_empty();
    for e in &emptied {
        hooks.shift_remove(e);
    }
    if touched && hooks.is_empty() {
        root.shift_remove("hooks");
    }
}

fn add_gitwand(root: &mut Map<String, Value>) {
    let hooks = root.entry("hooks").or_insert_with(|| json!({}));
    let Value::Object(hooks) = hooks else {
        return;
    };
    for e in HOOK_EVENTS {
        let slot = hooks.entry(e).or_insert_with(|| json!([]));
        if let Value::Array(groups) = slot {
            groups.push(gitwand_group(e));
        }
    }
}

fn status(dir: &Path, state: HooksState) -> ClaudeHooksStatus {
    ClaudeHooksStatus {
        state,
        path: dir.join(SETTINGS).to_string_lossy().into_owned(),
        planned: gitwand_hooks(),
    }
}

pub(crate) fn status_in(dir: &Path) -> ClaudeHooksStatus {
    let state = match load(&dir.join(SETTINGS)) {
        Loaded::Missing => HooksState::Absent,
        Loaded::Unreadable => HooksState::Unreadable,
        Loaded::Doc { root, .. } => state_of(&root),
    };
    status(dir, state)
}

/// Backup, then temp file + rename over the real target (a symlinked
/// `settings.json` stays a symlink; the file it points to is replaced).
fn write_settings(
    dir: &Path,
    previous: Option<&[u8]>,
    root: &Map<String, Value>,
) -> Result<(), String> {
    let link = dir.join(SETTINGS);
    let target = match std::fs::symlink_metadata(&link) {
        Ok(m) if m.file_type().is_symlink() => std::fs::canonicalize(&link)
            .map_err(|e| format!("settings.json is a broken link: {e}"))?,
        _ => link,
    };
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if let Some(bytes) = previous {
        std::fs::write(dir.join(BACKUP), bytes)
            .map_err(|e| format!("cannot write the backup: {e}"))?;
    }
    let mut text = serde_json::to_string_pretty(root).map_err(|e| e.to_string())?;
    text.push('\n');
    let mut tmp = target.clone().into_os_string();
    tmp.push(TMP_SUFFIX);
    let tmp = PathBuf::from(tmp);
    let result = (|| {
        std::fs::write(&tmp, text)?;
        if let Ok(meta) = std::fs::metadata(&target) {
            let _ = std::fs::set_permissions(&tmp, meta.permissions());
        }
        std::fs::rename(&tmp, &target)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

pub(crate) fn install_in(dir: &Path) -> Result<ClaudeHooksStatus, String> {
    let (previous, mut root) = match load(&dir.join(SETTINGS)) {
        Loaded::Unreadable => return Ok(status(dir, HooksState::Unreadable)),
        Loaded::Missing => (None, Map::new()),
        Loaded::Doc { bytes, root } => {
            if state_of(&root) == HooksState::Installed {
                return Ok(status(dir, HooksState::Installed));
            }
            (Some(bytes), root)
        }
    };
    strip_marked(&mut root);
    add_gitwand(&mut root);
    write_settings(dir, previous.as_deref(), &root)?;
    Ok(status_in(dir))
}

pub(crate) fn remove_in(dir: &Path) -> Result<ClaudeHooksStatus, String> {
    match load(&dir.join(SETTINGS)) {
        Loaded::Unreadable => Ok(status(dir, HooksState::Unreadable)),
        Loaded::Missing => Ok(status(dir, HooksState::Absent)),
        Loaded::Doc { bytes, mut root } => {
            if state_of(&root) == HooksState::Absent {
                return Ok(status(dir, HooksState::Absent));
            }
            strip_marked(&mut root);
            write_settings(dir, Some(&bytes), &root)?;
            Ok(status_in(dir))
        }
    }
}

#[tauri::command]
pub(crate) fn claude_hooks_status() -> Result<ClaudeHooksStatus, String> {
    Ok(status_in(&real_config_dir()?))
}

#[tauri::command]
pub(crate) fn claude_hooks_install() -> Result<ClaudeHooksStatus, String> {
    install_in(&real_config_dir()?)
}

#[tauri::command]
pub(crate) fn claude_hooks_remove() -> Result<ClaudeHooksStatus, String> {
    remove_in(&real_config_dir()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[cfg(unix)]
    use std::time::{Duration, Instant};

    fn temp_dir() -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!(
            "gitwand-claude-hooks-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(dir: &Path, text: &str) {
        std::fs::write(dir.join(SETTINGS), text).unwrap();
    }

    fn read(dir: &Path) -> String {
        std::fs::read_to_string(dir.join(SETTINGS)).unwrap()
    }

    fn read_json(dir: &Path) -> Value {
        serde_json::from_str(&read(dir)).unwrap()
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(TMP_SUFFIX))
            .collect()
    }

    fn marked_count(v: &Value) -> usize {
        marked_commands(v.as_object().unwrap()).len()
    }

    #[test]
    fn hook_command_is_the_specs_string() {
        assert_eq!(
            hook_command("Stop"),
            r#"[ -n "$GITWAND_HOOK_URL" ] && curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_TOKEN" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: Stop" --data-binary @- ; exit 0 # gitwand-managed-hook"#
        );
    }

    #[test]
    fn gitwand_hooks_shape() {
        let h = gitwand_hooks();
        assert_eq!(h.as_object().unwrap().len(), HOOK_EVENTS.len());
        assert_eq!(h["PreToolUse"][0]["matcher"], "*");
        assert_eq!(h["PostToolUse"][0]["matcher"], "*");
        assert!(h["Stop"][0].get("matcher").is_none());
        assert_eq!(h["Stop"][0]["hooks"][0]["timeout"], 5);
        assert_eq!(launch_settings()["hooks"], h);
    }

    #[test]
    fn config_dir_follows_claude_config_dir() {
        let home = Some(PathBuf::from("/h"));
        let set = config_dir(|_| Some("/x/cfg".into()), home.clone());
        assert_eq!(set, Some(PathBuf::from("/x/cfg")));
        assert_eq!(
            config_dir(|_| None, home.clone()),
            Some(PathBuf::from("/h/.claude"))
        );
        assert_eq!(
            config_dir(|_| Some(String::new()), home),
            Some(PathBuf::from("/h/.claude"))
        );
        assert_eq!(config_dir(|_| None, None), None);
    }

    #[test]
    fn install_creates_a_missing_file() {
        let d = temp_dir().join("fresh");
        assert_eq!(status_in(&d).state, HooksState::Absent);
        let st = install_in(&d).unwrap();
        assert_eq!(st.state, HooksState::Installed);
        assert_eq!(read_json(&d), json!({ "hooks": gitwand_hooks() }));
        assert!(read(&d).ends_with("}\n"));
        assert!(!d.join(BACKUP).exists());
    }

    #[test]
    fn install_keeps_other_keys_hooks_and_order() {
        let d = temp_dir();
        let fixture = r#"{"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]},"zz":1}"#;
        write(&d, fixture);
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
        let text = read(&d);
        let m = text.find("\"model\"").unwrap();
        let h = text.find("\"hooks\"").unwrap();
        let z = text.find("\"zz\"").unwrap();
        assert!(m < h && h < z);
        let v = read_json(&d);
        let stop = v["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2);
        assert_eq!(stop[0]["hooks"][0]["command"], "say done");
        assert_eq!(stop[1], gitwand_group("Stop"));
        assert_eq!(std::fs::read_to_string(d.join(BACKUP)).unwrap(), fixture);
        // Idempotent: a second install changes nothing.
        let before = read(&d);
        install_in(&d).unwrap();
        assert_eq!(read(&d), before);
    }

    #[test]
    fn install_replaces_outdated_entries() {
        let d = temp_dir();
        write(
            &d,
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"old # gitwand-managed-hook"}]}],"Legacy":[{"hooks":[{"type":"command","command":"x # gitwand-managed-hook"}]}]}}"#,
        );
        assert_eq!(status_in(&d).state, HooksState::Outdated);
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
        let v = read_json(&d);
        assert_eq!(marked_count(&v), HOOK_EVENTS.len());
        assert!(v["hooks"].get("Legacy").is_none());
        assert_eq!(v["hooks"]["Stop"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn unreadable_file_is_never_written() {
        for bad in [
            "{ not json",
            "[]",
            r#"{"hooks":[]}"#,
            r#"{"hooks":{"Stop":{}}}"#,
        ] {
            let d = temp_dir();
            write(&d, bad);
            assert_eq!(status_in(&d).state, HooksState::Unreadable, "{bad}");
            assert_eq!(install_in(&d).unwrap().state, HooksState::Unreadable);
            assert_eq!(remove_in(&d).unwrap().state, HooksState::Unreadable);
            assert_eq!(read(&d), bad);
            assert!(!d.join(BACKUP).exists());
            assert!(leftovers(&d).is_empty());
        }
    }

    #[test]
    fn remove_drops_only_what_it_emptied() {
        let d = temp_dir();
        let mut hooks = gitwand_hooks();
        // A pre-existing empty array on an event GitWand also uses.
        let mut end = vec![gitwand_group("SessionEnd")];
        end.insert(0, json!({ "hooks": [] }));
        hooks["SessionEnd"] = Value::Array(end);
        hooks
            .as_object_mut()
            .unwrap()
            .insert("Custom".into(), json!([]));
        write(&d, &json!({ "hooks": hooks }).to_string());
        assert_eq!(remove_in(&d).unwrap().state, HooksState::Absent);
        let v = read_json(&d);
        assert_eq!(marked_count(&v), 0);
        // The user's own empty group and empty array survive; GitWand-only
        // event arrays are gone.
        assert_eq!(v["hooks"]["SessionEnd"], json!([{ "hooks": [] }]));
        assert_eq!(v["hooks"]["Custom"], json!([]));
        assert_eq!(v["hooks"].as_object().unwrap().len(), 2);
    }

    #[test]
    fn remove_keeps_a_users_hook_in_a_shared_group() {
        let d = temp_dir();
        write(
            &d,
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"},{"type":"command","command":"old # gitwand-managed-hook"}]}]}}"#,
        );
        remove_in(&d).unwrap();
        assert_eq!(
            read_json(&d),
            json!({"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}})
        );
    }

    #[test]
    fn remove_after_install_restores_the_original_content() {
        let d = temp_dir();
        write(&d, r#"{"model":"opus","env":{"A":"1"}}"#);
        install_in(&d).unwrap();
        assert_eq!(remove_in(&d).unwrap().state, HooksState::Absent);
        assert_eq!(read_json(&d), json!({"model":"opus","env":{"A":"1"}}));
    }

    #[cfg(unix)]
    #[test]
    fn install_keeps_a_symlinked_settings_file() {
        let d = temp_dir();
        let other = temp_dir();
        std::fs::write(other.join("real.json"), r#"{"model":"opus"}"#).unwrap();
        std::os::unix::fs::symlink(other.join("real.json"), d.join(SETTINGS)).unwrap();
        install_in(&d).unwrap();
        let meta = std::fs::symlink_metadata(d.join(SETTINGS)).unwrap();
        assert!(meta.file_type().is_symlink());
        let real = std::fs::read_to_string(other.join("real.json")).unwrap();
        let real: Value = serde_json::from_str(&real).unwrap();
        assert_eq!(real["model"], "opus");
        assert_eq!(real["hooks"], gitwand_hooks());
        assert!(leftovers(&d).is_empty() && leftovers(&other).is_empty());
    }

    #[test]
    fn writes_are_atomic() {
        let d = temp_dir();
        write(&d, "{}");
        install_in(&d).unwrap();
        assert!(leftovers(&d).is_empty());
        assert!(!d.join("settings.json.gitwand-tmp").exists());
    }

    #[test]
    fn an_empty_file_counts_as_an_empty_object() {
        let d = temp_dir();
        write(&d, "  \n");
        assert_eq!(status_in(&d).state, HooksState::Absent);
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
    }

    #[cfg(unix)]
    fn have_curl() -> bool {
        Command::new("curl")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_reaches_the_endpoint_through_curl() {
        use std::io::Write;
        use std::sync::mpsc;
        if !have_curl() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        let server = super::super::agent_hooks::bind(move |ev| {
            let _ = tx.lock().unwrap().send(ev);
        })
        .unwrap();
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(hook_command("Stop"))
            .env(
                "GITWAND_HOOK_URL",
                format!("http://127.0.0.1:{}/hook", server.port),
            )
            .env("GITWAND_HOOK_TOKEN", &server.token)
            .env("GITWAND_SESSION", "3")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(br#"{"hook_event_name":"Stop"}"#)
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        assert!(out.stdout.is_empty());
        let ev = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!((ev.session_id, ev.event.as_str()), (3, "Stop"));
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_is_inert_outside_gitwand() {
        let t = Instant::now();
        let out = Command::new("sh")
            .arg("-c")
            .arg(hook_command("Stop"))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(out.status.success());
        assert!(out.stdout.is_empty());
        assert!(t.elapsed() < Duration::from_millis(500));
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_survives_a_closed_endpoint() {
        if !have_curl() {
            return;
        }
        let port = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            l.local_addr().unwrap().port()
        };
        let t = Instant::now();
        let out = Command::new("sh")
            .arg("-c")
            .arg(hook_command("Stop"))
            .env("GITWAND_HOOK_URL", format!("http://127.0.0.1:{port}/hook"))
            .env("GITWAND_HOOK_TOKEN", "x")
            .env("GITWAND_SESSION", "1")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(out.status.success());
        assert!(out.stdout.is_empty());
        assert!(t.elapsed() < Duration::from_secs(3));
    }
}
