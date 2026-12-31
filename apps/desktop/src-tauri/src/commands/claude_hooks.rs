//! Install, remove and check GitWand's Claude Code hooks in a Claude config
//! directory's `settings.json`.
//!
//! The file belongs to the user: only entries carrying `MARKER` are ever
//! touched, every other key and hook keeps its value and its position, a file
//! that does not parse is never rewritten, and writes are atomic (temp file +
//! rename, through a symlink when `settings.json` is one) with a backup of the
//! previous bytes next to it (owner-only, like the file).
//!
//! Known, accepted: the file is re-pretty-printed on write, integers beyond
//! u64 / exotic float formatting are normalised, and duplicate keys collapse.

use super::agent_hooks::{GUARD_EVENT, HOOK_EVENTS};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub(crate) const MARKER: &str = "# gitwand-managed-hook";
const SETTINGS: &str = "settings.json";
const BACKUP: &str = "settings.json.gitwand-bak";
const TMP_SUFFIX: &str = ".gitwand-tmp";

/// The command string used for the per-launch injection and the global
/// install. It exits 0 always and outside a GitWand terminal (no
/// `GITWAND_HOOK_URL`) only drains stdin, so Claude never gets an EPIPE.
/// `Expect:` (empty) stops curl from waiting for a `100 Continue` before
/// sending a large body.
///
/// Every event but `PermissionRequest` is fire-and-forget: 2 s at most, the
/// response discarded, nothing printed. `PermissionRequest` waits up to an
/// hour (the endpoint holds it until the user answers) and prints the
/// response body, the decision JSON, to Claude; `-f` makes an HTTP error print
/// nothing (no decision).
pub(crate) fn hook_command(event: &str) -> String {
    let curl = if event == "PermissionRequest" {
        "curl -s -f -m 3600"
    } else {
        "curl -s -m 2 -o /dev/null"
    };
    format!(
        r#"if [ -n "$GITWAND_HOOK_URL" ]; then {curl} -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: {event}" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 {MARKER}"#
    )
}

/// The hook of a Claude started in a task with `paths` or `deny` rules: it asks
/// GitWand before each call (`guardrails::decide`) and prints the answer. No
/// answer (GitWand closed, a call above `PERMISSION_MAX_BODY`) is a refusal.
/// Its own entry, beside the status hook: a session without rules has none.
fn guard_command() -> String {
    let refused = super::guard_rules::deny_json(GUARD_UNANSWERED);
    format!(
        r#"if a=$(curl -s -f -m 5 -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: {GUARD_EVENT}" -H "Expect:" --data-binary @-); then printf '%s' "$a"; else cat >/dev/null; printf '%s' '{refused}'; fi; exit 0 {MARKER}"#
    )
}

/// Inside single quotes in [`guard_command`]: no apostrophe.
const GUARD_UNANSWERED: &str = "GitWand guardrail: this task has guardrails and GitWand could not check this call (it is closed, or the call is larger than 1 MiB), so it is refused. Tell the person.";

/// The settings of a guarded launch: all of GitWand's hooks (`all`), or the
/// guard alone when the global install has the others. `onFailure`: a hook that
/// is killed or times out refuses the call too. `disableAllHooks`: a
/// repository's settings, which an agent can write, would turn the guard off.
pub(crate) fn guard_settings(all: bool) -> Value {
    let guard = json!({ "matcher": "*", "hooks": [{
        "type": "command", "command": guard_command(), "timeout": 10, "onFailure": "block",
    }] });
    let mut hooks = if all { gitwand_hooks() } else { json!({}) };
    match hooks.get_mut("PreToolUse").and_then(Value::as_array_mut) {
        Some(groups) => groups.push(guard),
        None => hooks["PreToolUse"] = json!([guard]),
    }
    json!({ "disableAllHooks": false, "hooks": hooks })
}

/// Claude's timeout for the `PermissionRequest` hook: a little above curl's
/// `-m 3600`, so curl ends first and the hook exits 0 with no output.
const PERMISSION_HOOK_TIMEOUT: u64 = 3610;

fn gitwand_group(event: &str) -> Value {
    let mut group = Map::new();
    if matches!(
        event,
        "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "PermissionRequest"
    ) {
        group.insert("matcher".into(), json!("*"));
    }
    let timeout = if event == "PermissionRequest" {
        PERMISSION_HOOK_TIMEOUT
    } else {
        5
    };
    group.insert(
        "hooks".into(),
        json!([{ "type": "command", "command": hook_command(event), "timeout": timeout }]),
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

/// The home as Claude Code resolves it (Node's `os.homedir()`): on Windows the
/// profile folder, not a `HOME` that Git Bash or a user may have set.
pub(crate) fn real_config_dir() -> Result<PathBuf, String> {
    config_dir(|k| std::env::var(k).ok(), dirs::home_dir())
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
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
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
    // Whole group, matcher and timeout included, not only the command.
    let current = HOOK_EVENTS.iter().all(|e| {
        let one = marked.iter().filter(|(ev, _)| ev == e).count() == 1;
        let groups = root
            .get("hooks")
            .and_then(|h| h.get(*e))
            .and_then(Value::as_array);
        one && groups.is_some_and(|g| g.contains(&gitwand_group(e)))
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

const BOM: &[u8] = b"\xEF\xBB\xBF";

/// Creates `path` fresh (a symlink or file already there is removed, never
/// written through) with the owner-only mode, fills it, then gives it `mode`.
pub(crate) fn write_private(
    path: &Path,
    bytes: &[u8],
    mode_of: Option<&Path>,
) -> std::io::Result<()> {
    use std::io::Write;
    if std::fs::symlink_metadata(path).is_ok() {
        std::fs::remove_file(path)?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    if let Some(src) = mode_of {
        if let Ok(meta) = std::fs::metadata(src) {
            let _ = std::fs::set_permissions(path, meta.permissions());
        }
    }
    Ok(())
}

/// Whether the target still holds exactly the bytes we loaded (`None`: still
/// absent). Checked right before the rename so a concurrent edit is not lost.
pub(crate) fn unchanged_since(target: &Path, previous: Option<&[u8]>) -> bool {
    match (std::fs::read(target), previous) {
        (Ok(now), Some(before)) => now == before,
        (Err(e), None) => e.kind() == std::io::ErrorKind::NotFound,
        _ => false,
    }
}

/// Backup, then temp file + rename over the real target (a symlinked
/// `settings.json` stays a symlink; the file it points to is replaced).
fn write_settings(
    dir: &Path,
    previous: Option<&[u8]>,
    root: &Map<String, Value>,
) -> Result<(), String> {
    write_settings_with(dir, previous, root, || {})
}

fn write_settings_with(
    dir: &Path,
    previous: Option<&[u8]>,
    root: &Map<String, Value>,
    before_rename: impl FnOnce(),
) -> Result<(), String> {
    let link = dir.join(SETTINGS);
    let target = match std::fs::symlink_metadata(&link) {
        Ok(m) if m.file_type().is_symlink() => std::fs::canonicalize(&link)
            .map_err(|e| format!("settings.json is a broken link: {e}"))?,
        _ => link,
    };
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if let Some(bytes) = previous {
        write_private(&dir.join(BACKUP), bytes, Some(&target))
            .map_err(|e| format!("cannot write the backup: {e}"))?;
    }
    let mut out = Vec::new();
    if previous.is_some_and(|p| p.starts_with(BOM)) {
        out.extend_from_slice(BOM);
    }
    out.extend(
        serde_json::to_string_pretty(root)
            .map_err(|e| e.to_string())?
            .into_bytes(),
    );
    out.push(b'\n');
    let mut tmp = target.clone().into_os_string();
    tmp.push(TMP_SUFFIX);
    let tmp = PathBuf::from(tmp);
    let result = (|| {
        write_private(&tmp, &out, Some(&target)).map_err(|e| e.to_string())?;
        before_rename();
        if !unchanged_since(&target, previous) {
            return Err(
                "settings.json changed while GitWand was writing it; try again".to_string(),
            );
        }
        std::fs::rename(&tmp, &target).map_err(|e| e.to_string())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

const LAUNCH_FILE: &str = "claude-hooks.json";

/// Whether the launch file can be trusted as is: a regular file (no symlink),
/// not writable by group or others, holding exactly `bytes`.
fn launch_file_ok(path: &Path, bytes: &[u8]) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() {
        return false;
    }
    #[cfg(unix)]
    if std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o022 != 0 {
        return false;
    }
    std::fs::read(path).is_ok_and(|now| now == bytes)
}

/// Creates `dir` (and missing parents); a directory GitWand creates is 0700
/// on Unix, an existing one keeps its mode.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    if dir.exists() {
        return Ok(());
    }
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir)
}

/// Writes `value` (a per-launch `--settings` file) as `name` in `dir` when
/// absent, stale, a symlink or writable by others, and returns its path.
/// Written owner-only to a uniquely named temp file and renamed into place,
/// so a launch never reads a half-written file and two launches at once do
/// not collide. `None` on any I/O error.
fn write_launch_file(dir: &Path, name: &str, value: &Value) -> Option<PathBuf> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static N: AtomicUsize = AtomicUsize::new(0);
    let path = dir.join(name);
    let bytes = serde_json::to_vec_pretty(value).ok()?;
    if launch_file_ok(&path, &bytes) {
        return Some(path);
    }
    create_private_dir(dir).ok()?;
    let mut tmp = path.clone().into_os_string();
    tmp.push(format!(
        ".{}-{}{TMP_SUFFIX}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    let tmp = PathBuf::from(tmp);
    let done = write_private(&tmp, &bytes, None).and_then(|_| std::fs::rename(&tmp, &path));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
        // A racing launch may have put the same content in place.
        return launch_file_ok(&path, &bytes).then_some(path);
    }
    Some(path)
}

pub(crate) fn launch_settings_path_in(dir: &Path) -> Option<PathBuf> {
    write_launch_file(dir, LAUNCH_FILE, &launch_settings())
}

fn launch_dir() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("gitwand"))
}

/// The files of a guarded launch: with all of GitWand's hooks, and with the
/// guard alone.
const GUARD_FILES: [&str; 2] = ["claude-guard.json", "claude-guard-only.json"];

fn guard_args_in(dir: Option<&Path>, all: bool) -> Result<Vec<String>, String> {
    let file = dir
        .and_then(|d| write_launch_file(d, GUARD_FILES[usize::from(!all)], &guard_settings(all)))
        .ok_or("GitWand could not write the settings that hold this task's guardrails.")?;
    Ok(vec![
        "--settings".to_string(),
        file.to_string_lossy().into_owned(),
    ])
}

/// The settings a `claude` starts with. `guarded`: its task has rules it must
/// ask about, and it does not start without them. Otherwise GitWand's hooks,
/// unless the global install has them.
pub(crate) fn launch_args(guarded: bool) -> Result<Vec<String>, String> {
    let current = global_hooks_current();
    if guarded {
        return guard_args_in(launch_dir().as_deref(), !current);
    }
    Ok(super::terminal::agent_args(
        "claude",
        current,
        launch_dir()
            .and_then(|d| launch_settings_path_in(&d))
            .as_deref(),
    ))
}

/// Whether these are the arguments of a guarded launch.
pub(crate) fn is_guarded_launch<'a>(args: impl Iterator<Item = &'a std::ffi::OsStr>) -> bool {
    args.filter_map(|a| Path::new(a).file_name()?.to_str())
        .any(|n| GUARD_FILES.contains(&n))
}

/// Whether the global hooks in `dir` are installed and current.
pub(crate) fn global_hooks_current_in(dir: &Path) -> bool {
    status_in(dir).state == HooksState::Installed
}

/// Whether the global hooks are installed and current, so a launch must not
/// add them a second time.
pub(crate) fn global_hooks_current() -> bool {
    real_config_dir().is_ok_and(|d| global_hooks_current_in(&d))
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

    /// A temp directory removed when dropped.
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
            "gitwand-claude-hooks-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        TempDir(d)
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

    #[test]
    fn launch_file_holds_the_launch_settings() {
        let d = temp_dir();
        let p = launch_settings_path_in(&d).unwrap();
        let v: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
        assert_eq!(v, launch_settings());
        std::fs::write(&p, "{\"stale\":1}").unwrap();
        let p = launch_settings_path_in(&d).unwrap();
        let v: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
        assert_eq!(v, launch_settings());
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
    }

    #[cfg(unix)]
    #[test]
    fn launch_file_is_private_and_never_written_through_a_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let d = temp_dir();
        let p = launch_settings_path_in(&d).unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o077,
            0
        );
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o666)).unwrap();
        launch_settings_path_in(&d).unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o077,
            0
        );
        let victim = d.join("victim");
        std::fs::write(&victim, "mine").unwrap();
        std::fs::remove_file(&p).unwrap();
        symlink(&victim, &p).unwrap();
        launch_settings_path_in(&d).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "mine");
        assert!(std::fs::symlink_metadata(&p).unwrap().file_type().is_file());
    }

    #[test]
    fn concurrent_launches_both_get_the_file() {
        let d = temp_dir();
        let dir = d.join("gw");
        let hs: Vec<_> = (0..8)
            .map(|_| {
                let dir = dir.clone();
                std::thread::spawn(move || launch_settings_path_in(&dir))
            })
            .collect();
        for h in hs {
            assert_eq!(h.join().unwrap(), Some(dir.join(LAUNCH_FILE)));
        }
        assert!(leftovers(&dir).is_empty(), "{:?}", leftovers(&dir));
    }

    #[cfg(unix)]
    #[test]
    fn a_new_launch_dir_is_private_an_existing_one_is_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let d = temp_dir();
        let fresh = d.join("fresh");
        launch_settings_path_in(&fresh).unwrap();
        assert_eq!(
            std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let old = d.join("old");
        std::fs::create_dir(&old).unwrap();
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o755)).unwrap();
        launch_settings_path_in(&old).unwrap();
        assert_eq!(
            std::fs::metadata(&old).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    #[test]
    fn launch_file_failure_is_none() {
        let d = temp_dir();
        let blocker = d.join("f");
        std::fs::write(&blocker, "x").unwrap();
        assert!(launch_settings_path_in(&blocker.join("sub")).is_none());
    }

    #[test]
    fn global_current_only_when_installed() {
        let d = temp_dir();
        let current = global_hooks_current_in;
        assert!(!current(&d));
        write(&d, "{ nope");
        assert!(!current(&d));
        write(&d, "{}");
        install_in(&d).unwrap();
        assert!(current(&d));
        let mut v = read_json(&d);
        v["hooks"]["Stop"][0]["hooks"][0]["command"] = json!("# gitwand-managed-hook old");
        write(&d, &v.to_string());
        assert!(!current(&d));
    }

    fn marked_count(v: &Value) -> usize {
        marked_commands(v.as_object().unwrap()).len()
    }

    #[test]
    fn hook_command_is_the_global_constraints_string() {
        assert_eq!(
            hook_command("Stop"),
            r#"if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: Stop" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook"#
        );
    }

    #[test]
    fn permission_hook_command_is_exact() {
        assert_eq!(
            hook_command("PermissionRequest"),
            r#"if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -f -m 3600 -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: PermissionRequest" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook"#
        );
    }

    #[test]
    fn gitwand_hooks_has_permission_request_with_timeout_3610() {
        let h = gitwand_hooks();
        assert_eq!(HOOK_EVENTS.len(), 9);
        assert_eq!(h["PermissionRequest"][0]["matcher"], "*");
        assert_eq!(h["PermissionRequest"][0]["hooks"][0]["timeout"], 3610);
        assert_eq!(
            h["PermissionRequest"][0]["hooks"][0]["command"],
            hook_command("PermissionRequest")
        );
        assert_eq!(h["PermissionRequest"].as_array().unwrap().len(), 1);
        assert_eq!(
            launch_settings()["hooks"]["PermissionRequest"],
            h["PermissionRequest"]
        );
    }

    #[test]
    fn an_install_without_permission_request_is_outdated() {
        let d = temp_dir();
        let mut hooks = gitwand_hooks();
        hooks
            .as_object_mut()
            .unwrap()
            .shift_remove("PermissionRequest");
        write(&d, &json!({ "hooks": hooks }).to_string());
        assert_eq!(status_in(&d).state, HooksState::Outdated);
        assert!(!global_hooks_current_in(&d));
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
        assert_eq!(read_json(&d)["hooks"], gitwand_hooks());
    }

    #[test]
    fn an_install_without_post_tool_use_failure_is_outdated_and_refreshed() {
        let d = temp_dir();
        let mut hooks = gitwand_hooks();
        hooks
            .as_object_mut()
            .unwrap()
            .shift_remove("PostToolUseFailure");
        write(&d, &json!({ "hooks": hooks }).to_string());
        assert_eq!(status_in(&d).state, HooksState::Outdated);
        assert!(!global_hooks_current_in(&d));
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
        assert_eq!(read_json(&d)["hooks"], gitwand_hooks());
        assert!(global_hooks_current_in(&d));
    }

    #[test]
    fn hook_command_reads_the_secret_from_a_name_claude_code_keeps() {
        let cmd = hook_command("Stop");
        assert!(cmd.contains("$GITWAND_HOOK_NONCE"));
        assert!(forbidden_var_names(&cmd).is_empty());
        assert!(forbidden_var_names(&hook_command("PermissionRequest")).is_empty());
        assert_eq!(
            forbidden_var_names("x ${GITWAND_HOOK_TOKEN} y"),
            ["GITWAND_HOOK_TOKEN"]
        );
        assert_eq!(forbidden_var_names("x $MY_SECRET y"), ["MY_SECRET"]);
    }

    /// Variables a shell command reads (`$NAME` or `${NAME}`) whose names contain a word
    /// Claude Code strips from hook environments.
    fn forbidden_var_names(cmd: &str) -> Vec<String> {
        cmd.split('$')
            .skip(1)
            .map(|var| {
                var.trim_start_matches('{')
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect::<String>()
                    .to_uppercase()
            })
            .filter(|name| {
                ["TOKEN", "KEY", "SECRET", "AUTH", "PASS", "CREDENTIAL"]
                    .iter()
                    .any(|w| name.contains(w))
            })
            .collect()
    }

    #[test]
    fn gitwand_hooks_shape() {
        let h = gitwand_hooks();
        assert_eq!(h.as_object().unwrap().len(), HOOK_EVENTS.len());
        assert_eq!(h["PreToolUse"][0]["matcher"], "*");
        assert_eq!(h["PostToolUse"][0]["matcher"], "*");
        assert!(h["Stop"][0].get("matcher").is_none());
        // A failed tool: fire-and-forget, as PostToolUse.
        assert_eq!(
            h["PostToolUseFailure"],
            json!([{ "matcher": "*", "hooks": [{
                "type": "command",
                "command": hook_command("PostToolUseFailure"),
                "timeout": 5,
            }] }])
        );
        assert!(hook_command("PostToolUseFailure").contains("curl -s -m 2 -o /dev/null"));
        assert!(hook_command("PostToolUseFailure")
            .contains(r#"-H "X-GitWand-Event: PostToolUseFailure""#));
        assert_eq!(h["Stop"][0]["hooks"][0]["timeout"], 5);
        assert_eq!(launch_settings()["hooks"], h);
    }

    #[test]
    fn a_guarded_launch_asks_before_each_call_and_cannot_be_switched_off() {
        let all = guard_settings(true);
        assert_eq!(all["disableAllHooks"], false);
        let pre = all["hooks"]["PreToolUse"].as_array().unwrap();
        // The status hook as it always was, then the guard.
        assert_eq!(pre[0], gitwand_hooks()["PreToolUse"][0]);
        assert_eq!(pre[1]["matcher"], "*");
        assert_eq!(pre[1]["hooks"][0]["onFailure"], "block");
        assert_eq!(all["hooks"]["Stop"], gitwand_hooks()["Stop"]);
        // With the global hooks, only the guard: no event arrives twice.
        assert_eq!(
            guard_settings(false)["hooks"],
            json!({ "PreToolUse": [pre[1]] })
        );
        assert_eq!(GUARD_UNANSWERED.find('\''), None);

        let d = std::env::temp_dir().join(format!("gitwand-guard-{}", uuid::Uuid::new_v4()));
        for all in [true, false] {
            let args = guard_args_in(Some(&d), all).unwrap();
            assert_eq!(args[0], "--settings");
            let text = std::fs::read(&args[1]).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&text).unwrap(),
                guard_settings(all)
            );
            let args: Vec<std::ffi::OsString> = args.into_iter().map(Into::into).collect();
            assert!(is_guarded_launch(args.iter().map(|a| a.as_os_str())));
        }
        let plain = [
            std::ffi::OsStr::new("--settings"),
            "/x/claude-hooks.json".as_ref(),
        ];
        assert!(!is_guarded_launch(plain.into_iter()));
        std::fs::remove_dir_all(&d).unwrap();
        // Not written: not started.
        assert!(guard_args_in(None, true).is_err());
    }

    /// The real command, GitWand gone: the call is refused.
    #[cfg(unix)]
    #[test]
    fn a_guard_nobody_answers_refuses() {
        use std::io::Write;
        for url in [Some("http://127.0.0.1:9/hook"), None] {
            let mut c = std::process::Command::new("sh");
            c.args(["-c", &guard_command()])
                .env_remove("GITWAND_HOOK_URL")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped());
            if let Some(url) = url {
                c.env("GITWAND_HOOK_URL", url);
            }
            let mut child = c.spawn().unwrap();
            let body = vec![b'x'; 200_000];
            child.stdin.take().unwrap().write_all(&body).unwrap();
            let o = child.wait_with_output().unwrap();
            assert!(o.status.success());
            let v: Value = serde_json::from_slice(&o.stdout).unwrap();
            assert_eq!(v["hookSpecificOutput"]["permissionDecision"], "deny");
        }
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
    fn config_dir_uses_the_given_home() {
        // The home comes from the caller only (`real_config_dir` passes
        // `dirs::home_dir()`, as Claude Code uses os.homedir()); `config_dir`
        // reads nothing but CLAUDE_CONFIG_DIR from the environment, so a HOME
        // or USERPROFILE there (Git Bash's HOME on Windows) changes nothing.
        // `real_config_dir` itself is not covered here.
        let env = |k: &str| match k {
            "HOME" => Some("/c/Users/me/bash-home".to_string()),
            "USERPROFILE" => Some(r"C:\Users\other".to_string()),
            _ => None,
        };
        let home = Some(PathBuf::from(r"C:\Users\me"));
        assert_eq!(
            config_dir(env, home.clone()),
            home.map(|h| h.join(".claude"))
        );
    }

    #[test]
    fn install_creates_a_missing_file() {
        let t = temp_dir();
        let d = t.join("fresh");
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

    /// Intended: an empty array or object of the user's and an absent one mean
    /// the same to Claude Code, so install then remove does not bring them back.
    #[test]
    fn install_then_remove_drops_a_users_empty_containers_by_design() {
        let d = temp_dir();
        write(&d, r#"{"model":"opus","hooks":{"SessionEnd":[]}}"#);
        install_in(&d).unwrap();
        remove_in(&d).unwrap();
        assert_eq!(read_json(&d), json!({"model":"opus"}));
        write(&d, r#"{"hooks":{}}"#);
        install_in(&d).unwrap();
        remove_in(&d).unwrap();
        assert_eq!(read_json(&d), json!({}));
    }

    #[test]
    fn a_changed_timeout_or_matcher_is_outdated() {
        for edit in [
            |h: &mut Value| h["Stop"][0]["hooks"][0]["timeout"] = json!(30),
            |h: &mut Value| h["PreToolUse"][0]["matcher"] = json!("Bash"),
        ] {
            let d = temp_dir();
            let mut hooks = gitwand_hooks();
            edit(&mut hooks);
            write(&d, &json!({ "hooks": hooks }).to_string());
            assert_eq!(status_in(&d).state, HooksState::Outdated);
            assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
            assert_eq!(read_json(&d)["hooks"], gitwand_hooks());
        }
    }

    #[test]
    fn a_bom_file_is_read_and_keeps_its_bom() {
        let d = temp_dir();
        std::fs::write(d.join(SETTINGS), b"\xEF\xBB\xBF{\"model\":\"opus\"}").unwrap();
        assert_eq!(status_in(&d).state, HooksState::Absent);
        assert_eq!(install_in(&d).unwrap().state, HooksState::Installed);
        let bytes = std::fs::read(d.join(SETTINGS)).unwrap();
        assert!(bytes.starts_with(BOM));
        let v: Value = serde_json::from_slice(&bytes[3..]).unwrap();
        assert_eq!(v["model"], "opus");
    }

    #[test]
    fn a_concurrent_edit_is_not_overwritten() {
        let d = temp_dir();
        write(&d, r#"{"model":"opus"}"#);
        let Loaded::Doc { bytes, mut root } = load(&d.join(SETTINGS)) else {
            panic!("readable")
        };
        add_gitwand(&mut root);
        let err = write_settings_with(&d, Some(&bytes), &root, || {
            write(&d, r#"{"model":"sonnet"}"#);
        })
        .unwrap_err();
        assert!(err.contains("changed while GitWand was writing"));
        assert_eq!(read(&d), r#"{"model":"sonnet"}"#);
        assert!(leftovers(&d).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn the_backup_has_the_sources_mode() {
        use std::os::unix::fs::PermissionsExt;
        let d = temp_dir();
        write(&d, r#"{"env":{"KEY":"secret"}}"#);
        std::fs::set_permissions(d.join(SETTINGS), std::fs::Permissions::from_mode(0o600)).unwrap();
        install_in(&d).unwrap();
        let mode = |n: &str| std::fs::metadata(d.join(n)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(BACKUP), 0o600);
        assert_eq!(mode(SETTINGS), 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_backup_is_not_written_through() {
        let d = temp_dir();
        let victim = temp_dir();
        std::fs::write(victim.join("v"), "keep").unwrap();
        std::os::unix::fs::symlink(victim.join("v"), d.join(BACKUP)).unwrap();
        write(&d, r#"{"model":"opus"}"#);
        install_in(&d).unwrap();
        assert_eq!(std::fs::read_to_string(victim.join("v")).unwrap(), "keep");
        assert_eq!(
            std::fs::read_to_string(d.join(BACKUP)).unwrap(),
            r#"{"model":"opus"}"#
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
            .env("GITWAND_HOOK_NONCE", &server.token)
            // Far above any PTY session id a test spawns: this `Stop` reaches
            // the global permission hub too.
            .env("GITWAND_SESSION", "900003")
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
        assert_eq!((ev.session_id, ev.event.as_str()), (900003, "Stop"));
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_is_inert_outside_gitwand() {
        for event in ["Stop", "PermissionRequest"] {
            let t = Instant::now();
            let out = Command::new("sh")
                .arg("-c")
                .arg(hook_command(event))
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .stdin(Stdio::null())
                .output()
                .unwrap();
            assert!(out.status.success(), "{event}");
            assert!(out.stdout.is_empty(), "{event}");
            assert!(t.elapsed() < Duration::from_millis(500), "{event}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_drains_stdin_outside_gitwand() {
        use std::io::Write;
        for event in ["PostToolUse", "PermissionRequest"] {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(hook_command(event))
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            let payload = vec![b'x'; 200 * 1024];
            stdin.write_all(&payload).expect("no EPIPE while writing");
            drop(stdin);
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "{event}");
            assert!(out.stdout.is_empty(), "{event}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_hook_command_drains_stdin_when_curl_is_missing() {
        use std::io::Write;
        // A PATH holding only `cat`: curl is not found, so it never reads stdin.
        let bin = temp_dir();
        let cat = ["/bin/cat", "/usr/bin/cat"]
            .into_iter()
            .find(|p| Path::new(p).exists())
            .expect("a cat binary");
        std::os::unix::fs::symlink(cat, bin.join("cat")).unwrap();
        for event in ["PostToolUse", "PermissionRequest"] {
            let mut child = Command::new("/bin/sh")
                .arg("-c")
                .arg(hook_command(event))
                .env_clear()
                .env("PATH", &*bin)
                .env("GITWAND_HOOK_URL", "http://127.0.0.1:9/hook")
                .env("GITWAND_HOOK_NONCE", "x")
                .env("GITWAND_SESSION", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(&vec![b'x'; 200 * 1024])
                .expect("no EPIPE while writing");
            drop(stdin);
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "{event}");
            assert!(out.stdout.is_empty(), "{event}");
        }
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
        for event in ["Stop", "PermissionRequest"] {
            let t = Instant::now();
            let out = Command::new("sh")
                .arg("-c")
                .arg(hook_command(event))
                .env("GITWAND_HOOK_URL", format!("http://127.0.0.1:{port}/hook"))
                .env("GITWAND_HOOK_NONCE", "x")
                .env("GITWAND_SESSION", "1")
                .stdin(Stdio::null())
                .output()
                .unwrap();
            assert!(out.status.success(), "{event}");
            assert!(out.stdout.is_empty(), "{event}");
            assert!(t.elapsed() < Duration::from_secs(3), "{event}");
        }
    }

    /// Runs the `PermissionRequest` hook against a one-shot server answering
    /// `status` with `body`; returns (what the server read, the hook's stdout).
    #[cfg(unix)]
    fn run_permission_hook(status: &str, body: &str) -> (String, Vec<u8>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut got = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = s.read(&mut chunk).unwrap();
                got.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&got).into_owned();
                if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                    let len: usize = head
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse().ok())?
                        })
                        .unwrap_or(0);
                    if rest.len() >= len {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            s.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&got).into_owned()
        });
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(hook_command("PermissionRequest"))
            .env("GITWAND_HOOK_URL", format!("http://127.0.0.1:{port}/hook"))
            .env("GITWAND_HOOK_NONCE", "n0nce")
            .env("GITWAND_SESSION", "4")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(br#"{"tool_name":"Bash"}"#)
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        (server.join().unwrap(), out.stdout)
    }

    #[cfg(unix)]
    #[test]
    fn the_permission_hook_prints_the_body_through_curl() {
        if !have_curl() {
            return;
        }
        let body = r#"{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}"#;
        let (request, stdout) = run_permission_hook("200 OK", body);
        assert_eq!(String::from_utf8(stdout).unwrap(), body);
        assert!(request.contains("X-GitWand-Event: PermissionRequest\r\n"));
        assert!(request.contains("X-GitWand-Session: 4\r\n"));
        assert!(request.contains("Authorization: Bearer n0nce\r\n"));
        assert!(request.ends_with(r#"{"tool_name":"Bash"}"#));
    }

    #[cfg(unix)]
    #[test]
    fn the_permission_hook_prints_nothing_on_204() {
        if !have_curl() {
            return;
        }
        let (_, stdout) = run_permission_hook("204 No Content", "");
        assert!(stdout.is_empty());
        // `-f`: an HTTP error prints nothing either.
        let (_, stdout) = run_permission_hook("401 Unauthorized", "nope");
        assert!(stdout.is_empty());
    }
}
