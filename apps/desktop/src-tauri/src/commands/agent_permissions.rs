//! Pure helpers for held `PermissionRequest` hooks: a short summary of the
//! tool call for the card, the decision JSON written back to Claude Code, a
//! canonical form of a tool input, and detection of a permission hook that
//! GitWand does not own (we then leave the request alone).
//!
//! Nothing here does I/O except `has_foreign_permission_hook`, which only
//! reads settings files.

// Tasks 2 and 3 consume these items; Task 3 removes this allow.
#![allow(dead_code)]

use super::claude_hooks::MARKER;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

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

fn display_path(path: &str, cwd: Option<&Path>) -> String {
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

fn plain(text: &str, detail: Option<String>) -> PermissionSummary {
    let (text, truncated) = cap(text, TEXT_CAP);
    PermissionSummary {
        text,
        detail,
        truncated,
        line_count: None,
    }
}

fn json_summary(text: String, detail: Option<String>) -> PermissionSummary {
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

pub(crate) fn decision_json(d: &Decision) -> String {
    let decision = match d {
        Decision::Allow => json!({ "behavior": "allow" }),
        Decision::Deny(reason) => {
            let trimmed = reason.trim();
            let message = if trimmed.is_empty() {
                DEFAULT_DENY.to_string()
            } else {
                cap(trimmed, REASON_CAP).0
            };
            json!({ "behavior": "deny", "message": message })
        }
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
/// declares a `PermissionRequest` hook that GitWand did not install.
pub(crate) fn has_foreign_permission_hook(config_dir: &Path, cwd: &Path) -> bool {
    let mut files: Vec<PathBuf> = vec![
        config_dir.join("settings.json"),
        config_dir.join("settings.local.json"),
    ];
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
    files.iter().any(|f| file_has_foreign_permission_hook(f))
}

const CACHE_TTL: Duration = Duration::from_secs(5);

type CacheKey = (PathBuf, PathBuf);

fn cache() -> &'static Mutex<HashMap<CacheKey, (Instant, bool)>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<CacheKey, (Instant, bool)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `has_foreign_permission_hook`, remembered for 5 s per `(config_dir, cwd)`.
pub(crate) fn has_foreign_permission_hook_cached(config_dir: &Path, cwd: &Path) -> bool {
    has_foreign_permission_hook_cached_at(config_dir, cwd, Instant::now())
}

fn has_foreign_permission_hook_cached_at(config_dir: &Path, cwd: &Path, now: Instant) -> bool {
    let key = (config_dir.to_path_buf(), cwd.to_path_buf());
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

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
            summarize("WebSearch", &json!({"query":"rust"}), None).text,
            "rust"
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

        assert!(!has_foreign_permission_hook(&cfg, &cwd));

        put(&cfg.join("settings.json"), &ours);
        assert!(!has_foreign_permission_hook(&cfg, &cwd));

        put(&cfg.join("settings.local.json"), &foreign);
        assert!(has_foreign_permission_hook(&cfg, &cwd));
        std::fs::remove_file(cfg.join("settings.local.json")).unwrap();
        assert!(!has_foreign_permission_hook(&cfg, &cwd));

        put(&cwd.join(".claude/settings.json"), &foreign);
        assert!(has_foreign_permission_hook(&cfg, &cwd));
        std::fs::remove_file(cwd.join(".claude/settings.json")).unwrap();

        put(&proj.join(".claude/settings.local.json"), &foreign);
        assert!(has_foreign_permission_hook(&cfg, &cwd));
        put(&proj.join(".claude/settings.local.json"), "{ not json");
        assert!(!has_foreign_permission_hook(&cfg, &cwd));

        // A `.git` file (worktree) also marks the root.
        let wt = temp_dir();
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere").unwrap();
        std::fs::create_dir_all(wt.join("a")).unwrap();
        put(&wt.join(".claude/settings.json"), &foreign);
        assert!(has_foreign_permission_hook(&cfg, &wt.join("a")));
    }

    #[test]
    fn cwd_equal_to_git_root_still_detects() {
        let cfg = temp_dir();
        let proj = temp_dir();
        std::fs::create_dir_all(proj.join(".git")).unwrap();
        assert!(!has_foreign_permission_hook(&cfg, &proj));
        put(
            &proj.join(".claude/settings.json"),
            &perm_settings("my-hook.sh"),
        );
        assert!(has_foreign_permission_hook(&cfg, &proj));
    }

    #[test]
    fn cached_answer_holds_for_the_ttl() {
        let cfg = temp_dir();
        let proj = temp_dir();
        let t0 = Instant::now();
        assert!(!has_foreign_permission_hook_cached_at(&cfg, &proj, t0));
        put(&cfg.join("settings.json"), &perm_settings("my-hook.sh"));
        let t1 = t0 + Duration::from_secs(4);
        assert!(!has_foreign_permission_hook_cached_at(&cfg, &proj, t1));
        let t2 = t0 + Duration::from_secs(6);
        assert!(has_foreign_permission_hook_cached_at(&cfg, &proj, t2));
    }
}
