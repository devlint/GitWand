//! MCP catalog Tauri commands (§6.3-6.4, fixed §6.7).
//!
//! An MCP server is a command another program will run: `mcp_install_server`
//! asks in a native window, which shows the whole command, before it writes.
//! Its texts are here in the app's 5 languages, like those of
//! `repo_registry.rs`.
//!
//! Nothing gives the page more of these files than the names of their servers:
//! an `env` or a header there may hold a secret.
//!
//! Three commands:
//!   - `mcp_detect_configs`   — discover MCP config files on disk (Claude Desktop,
//!     Claude Code, Cursor, Windsurf) with full server_keys list.
//!   - `mcp_install_server`   — merge a server fragment into one or more config files.
//!   - `mcp_uninstall_server` — remove a server key from one or more config files.

use crate::commands::claude_hooks::{unchanged_since, write_private};
use crate::commands::native_prompt::{
    ask_native, blocking, disguises, lines_of, one_window, prompt, Ask, Prompt, MAX_LINES,
};
use crate::worktree::hooks::display_path;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpConfigFile {
    /// Human-readable label shown in the Install modal.
    pub label: String,
    /// Absolute path on disk.
    pub path: String,
    /// Whether the file currently exists.
    pub exists: bool,
    /// Keys currently present under `mcpServers` in this config (empty when
    /// the file doesn't exist or has no `mcpServers` key).
    pub server_keys: Vec<String>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn home_dir() -> Option<PathBuf> {
    std::env::var("HOME")
        .ok()
        .map(PathBuf::from)
        .or_else(dirs_path)
}

fn dirs_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Read a JSON file from disk, returning `Value::Null` if it does not exist.
fn read_json(path: &PathBuf) -> Result<Value, String> {
    if !path.exists() {
        return Ok(Value::Null);
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    serde_json::from_str(&raw).map_err(|e| format!("Failed to parse {}: {}", path.display(), e))
}

/// Return all keys under `mcpServers` in the given JSON value.
fn mcp_server_keys(value: &Value) -> Vec<String> {
    value
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Known config locations
// ---------------------------------------------------------------------------

fn known_configs(home: &Path) -> Vec<(String, PathBuf)> {
    let mut list = vec![
        (
            "Claude Desktop".to_string(),
            // macOS; also works on Linux since the file won't exist there
            home.join("Library/Application Support/Claude/claude_desktop_config.json"),
        ),
        (
            "Claude Code (global)".to_string(),
            // Claude Code stores global settings (including mcpServers) in ~/.claude.json
            home.join(".claude.json"),
        ),
        ("Cursor (global)".to_string(), home.join(".cursor/mcp.json")),
        (
            "Windsurf (global)".to_string(),
            home.join(".windsurf/mcp.json"),
        ),
    ];

    // Linux: XDG path for Claude Desktop
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            list.push((
                "Claude Desktop (Linux)".to_string(),
                PathBuf::from(xdg).join("Claude/claude_desktop_config.json"),
            ));
        } else {
            list.push((
                "Claude Desktop (Linux)".to_string(),
                home.join(".config/Claude/claude_desktop_config.json"),
            ));
        }
    }

    // Windows paths
    if let Ok(appdata) = std::env::var("APPDATA") {
        let appdata = PathBuf::from(appdata);
        list.push((
            "Claude Desktop (Windows)".to_string(),
            appdata.join("Claude/claude_desktop_config.json"),
        ));
    }

    list
}

/// The files of `paths` that `mcp_detect_configs` lists, whether they exist yet
/// or not, each once. No other file is read or written: the webview only sends
/// back what it was given.
fn known_files(home: &Path, paths: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let known = known_configs(home);
    let mut files: Vec<PathBuf> = Vec::new();
    for path in paths {
        // As text: `Path` equality would take `a/./b` or `a//b` for `a/b`.
        let text = path.to_string_lossy();
        let (_, file) = known
            .iter()
            .find(|(_, known)| known.to_string_lossy() == text)
            .ok_or_else(|| format!("not an MCP configuration file GitWand knows: {text}"))?;
        if !files.contains(file) {
            files.push(file.clone());
        }
    }
    Ok(files)
}

// ---------------------------------------------------------------------------
// The entry
// ---------------------------------------------------------------------------

/// What can be installed: all that Settings and the registry ever send, and
/// all that the question shows. An `env` runs code as surely as a command
/// (`NODE_OPTIONS`), and a header may hold a secret.
#[derive(Debug, Clone, PartialEq)]
enum Entry {
    Run { command: String, args: Vec<String> },
    Remote { url: String },
}

impl Entry {
    /// What is written: made from what was shown, never from the page's text.
    fn to_json(&self) -> Value {
        match self {
            Entry::Run { command, args } if args.is_empty() => json!({ "command": command }),
            Entry::Run { command, args } => json!({ "command": command, "args": args }),
            Entry::Remote { url } => json!({ "url": url }),
        }
    }

    /// The command or the address, as the question shows it.
    fn shown(&self) -> String {
        match self {
            Entry::Run { command, args } => std::iter::once(command)
                .chain(args)
                .map(|word| quoted(word))
                .collect::<Vec<_>>()
                .join(" "),
            Entry::Remote { url } => url.clone(),
        }
    }
}

/// `word`, between quotes when it would not read as one word without them.
fn quoted(word: &str) -> String {
    if !word.is_empty() && !word.contains([' ', '"', '\'']) {
        return word.to_string();
    }
    in_quotes(word)
}

fn in_quotes(word: &str) -> String {
    format!("\"{}\"", word.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Letters read from right to left, with the blocks Unicode keeps for more of
/// them: they reorder what stands between them, without any mark.
fn reads_backwards(c: char) -> bool {
    matches!(c,
        '\u{590}'..='\u{8FF}' | '\u{FB1D}'..='\u{FDFF}' | '\u{FE70}'..='\u{FEFF}'
        | '\u{10800}'..='\u{10FFF}' | '\u{1E800}'..='\u{1EFFF}')
}

/// Refuses a text that would not read as what it is. Beside what a folder's
/// name may not hold: the spaces that look like the usual one.
fn check_shown(what: &str, text: &str) -> Result<(), String> {
    if disguises(text) || text.contains(|c: char| c.is_whitespace() && c != ' ') {
        return Err(format!(
            "{what} holds a character that cannot be shown as it is"
        ));
    }
    Ok(())
}

/// `check_shown`, for a text the page sent.
fn check_sent(what: &str, text: &str) -> Result<(), String> {
    check_shown(what, text)?;
    if text.contains(reads_backwards) {
        return Err(format!(
            "{what} holds letters read from right to left, which would change the order of what is shown"
        ));
    }
    if text.contains("  ") {
        return Err(format!(
            "{what} holds several spaces in a row, which may be shown as one"
        ));
    }
    Ok(())
}

/// `check_sent`, for a value of the entry.
fn check_value(what: &str, text: &str) -> Result<(), String> {
    check_sent(what, text)?;
    if text.contains("${") {
        return Err(format!(
            "{what} holds \"${{\", where the program that reads this file may put one of your secrets"
        ));
    }
    if text.contains("://") && !text.is_ascii() {
        return Err(format!(
            "{what} holds an address with letters that may pass for others"
        ));
    }
    Ok(())
}

/// The entry in `server_json`. An error names a key, never a value: one may be
/// a secret.
fn parse_entry(server_json: &str) -> Result<Entry, String> {
    let value: Value =
        serde_json::from_str(server_json).map_err(|e| format!("Invalid server JSON: {e}"))?;
    let entry = value
        .as_object()
        .ok_or("Invalid server JSON: not an object")?;
    if let Some(key) = entry
        .keys()
        .find(|k| !["command", "args", "url"].contains(&k.as_str()))
    {
        return Err(format!(
            "this server needs {key:?}, which GitWand does not add: only \"command\", \"args\" and \"url\" are"
        ));
    }
    let text = |key: &str| match entry.get(key) {
        None => Ok(None),
        Some(Value::String(s)) if !s.trim().is_empty() => {
            check_value(&format!("{key:?}"), s)?;
            Ok(Some(s.clone()))
        }
        Some(Value::String(_)) => Err(format!("{key:?} is empty")),
        Some(_) => Err(format!("{key:?} is not a text")),
    };
    match (text("command")?, text("url")?) {
        (Some(_), Some(_)) => Err("\"command\" and \"url\" cannot be used together".to_string()),
        (None, None) => Err("\"command\" or \"url\" is missing".to_string()),
        (Some(command), None) => {
            let args = match entry.get("args") {
                None => Vec::new(),
                Some(Value::Array(args)) => args
                    .iter()
                    .map(|arg| arg.as_str().map(str::to_string))
                    .collect::<Option<Vec<_>>>()
                    .ok_or("\"args\" holds something that is not a text")?,
                Some(_) => return Err("\"args\" is not a list".to_string()),
            };
            for arg in &args {
                check_value("\"args\"", arg)?;
            }
            Ok(Entry::Run { command, args })
        }
        (None, Some(_)) if entry.contains_key("args") => {
            Err("\"args\" cannot be used with \"url\"".to_string())
        }
        (None, Some(url)) => {
            check_url(&url)?;
            Ok(Entry::Remote { url })
        }
    }
}

/// `https:`, or `http:` to this computer, spelled so that the host read is the
/// host reached: no letter that looks like another, no `user@`, `%` or `\`.
fn check_url(url: &str) -> Result<(), String> {
    let parsed = tauri::Url::parse(url).map_err(|e| format!("\"url\" is not an address: {e}"))?;
    let local = parsed.scheme() == "http" && super::ai_http::is_loopback(&parsed);
    if parsed.scheme() != "https" && !local {
        return Err(
            "\"url\" must start with https:// (http:// is for this computer only)".to_string(),
        );
    }
    let authority = url
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""));
    if !url.is_ascii()
        || url.contains([' ', '\\'])
        || authority.is_none_or(|a| a.is_empty() || a.contains(['@', '%']))
    {
        return Err("\"url\" is not written as a plain address".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

/// Reads any JSON, keeps nothing, and fails on an object with the same key
/// twice: a `Map` keeps only the last, and the file is written back from one.
struct EachKeyOnce;

impl<'de> Deserialize<'de> for EachKeyOnce {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::{Error, MapAccess, SeqAccess, Visitor};
        struct Any;
        impl<'de> Visitor<'de> for Any {
            type Value = EachKeyOnce;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("JSON")
            }
            fn visit_bool<E>(self, _: bool) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_i64<E>(self, _: i64) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_u64<E>(self, _: u64) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_f64<E>(self, _: f64) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_str<E>(self, _: &str) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_unit<E>(self) -> Result<EachKeyOnce, E> {
                Ok(EachKeyOnce)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<EachKeyOnce, A::Error> {
                while seq.next_element::<EachKeyOnce>()?.is_some() {}
                Ok(EachKeyOnce)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<EachKeyOnce, A::Error> {
                let mut seen = std::collections::HashSet::new();
                while let Some((key, _)) = map.next_entry::<String, EachKeyOnce>()? {
                    if !seen.insert(key) {
                        return Err(A::Error::custom("a key is written twice"));
                    }
                }
                Ok(EachKeyOnce)
            }
        }
        d.deserialize_any(Any)
    }
}

/// A configuration file, as it was read.
struct Doc {
    path: PathBuf,
    /// Where `path` leads when it is a symlink: the file to replace.
    target: PathBuf,
    /// `None`: it does not exist yet.
    bytes: Option<Vec<u8>>,
    root: Map<String, Value>,
}

/// Where the links from `path` lead, whether there is a file there or not.
fn real_target(path: &Path) -> Result<PathBuf, String> {
    let mut at = path.to_path_buf();
    for _ in 0..40 {
        if !at.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
            // One spelling of the folder, so that two links to one file are seen.
            let folder = at.parent().and_then(|p| p.canonicalize().ok());
            return Ok(match (folder, at.file_name()) {
                (Some(folder), Some(name)) => folder.join(name),
                _ => at,
            });
        }
        let to =
            std::fs::read_link(&at).map_err(|e| format!("Failed to read {}: {e}", at.display()))?;
        at = at.parent().unwrap_or(Path::new("")).join(to);
    }
    Err(format!("{} is a link in a loop", path.display()))
}

impl Doc {
    /// Refuses a file whose content would not all be written back.
    fn read(path: &Path) -> Result<Self, String> {
        let shown = path.display();
        let target = real_target(path)?;
        let bytes = match std::fs::read(&target) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("Failed to read {shown}: {e}")),
        };
        let root = match &bytes {
            None => Map::new(),
            Some(bytes) => match serde_json::from_slice::<EachKeyOnce>(bytes)
                .and_then(|_| serde_json::from_slice(bytes))
            {
                Ok(Value::Object(root)) => root,
                Ok(Value::Null) => Map::new(),
                Ok(_) => return Err(format!("{shown} does not hold a JSON object")),
                Err(e) => return Err(format!("Failed to parse {shown}: {e}")),
            },
        };
        if !matches!(
            root.get("mcpServers"),
            None | Some(Value::Null | Value::Object(_))
        ) {
            return Err(format!("\"mcpServers\" in {shown} is not a JSON object"));
        }
        Ok(Doc {
            path: path.to_path_buf(),
            target,
            bytes,
            root,
        })
    }

    /// The files of `paths`, one that two of them lead to being read once.
    fn read_all(paths: &[PathBuf]) -> Result<Vec<Self>, String> {
        let mut docs: Vec<Doc> = Vec::new();
        for path in paths {
            let doc = Doc::read(path)?;
            if !docs.iter().any(|d| d.target == doc.target) {
                docs.push(doc);
            }
        }
        Ok(docs)
    }

    fn holds(&self, key: &str) -> bool {
        self.root
            .get("mcpServers")
            .is_some_and(|servers| servers.get(key).is_some())
    }

    fn set(&mut self, key: &str, entry: Value) {
        let servers = self.root.entry("mcpServers").or_insert(Value::Null);
        if servers.is_null() {
            *servers = json!({});
        }
        servers[key] = entry;
    }

    fn remove(&mut self, key: &str) {
        if let Some(Value::Object(servers)) = self.root.get_mut("mcpServers") {
            servers.shift_remove(key);
        }
    }

    /// A rename would replace a read-only file without a word.
    fn check_writable(&self) -> Result<(), String> {
        if self.bytes.is_some() {
            std::fs::OpenOptions::new()
                .write(true)
                .open(&self.target)
                .map_err(|e| format!("Failed to write {}: {e}", self.path.display()))?;
        }
        Ok(())
    }
}

/// Of the copies `write_all` makes beside a file, to rename them over it.
const TMP_SUFFIX: &str = ".gitwand-tmp";

/// Whether `write_all` made `name`, for the file named `file`:
/// `{file}.{process}-{number}.gitwand-tmp`.
fn is_our_copy(name: &str, file: &str) -> bool {
    let number = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    name.strip_prefix(file)
        .and_then(|rest| rest.strip_prefix('.'))
        .and_then(|rest| rest.strip_suffix(TMP_SUFFIX))
        .and_then(|rest| rest.split_once('-'))
        .is_some_and(|(process, n)| number(process) && number(n))
}

/// Removes the copies of `files` that a crash left: they hold what the other
/// servers do, secrets included. One made less than a minute ago may be in
/// use, by another GitWand.
fn sweep(files: &[PathBuf]) {
    for file in files {
        let Ok(target) = real_target(file) else {
            continue;
        };
        let (Some(folder), Some(name)) = (
            target.parent(),
            target.file_name().and_then(|name| name.to_str()),
        ) else {
            continue;
        };
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            let ours = entry
                .file_name()
                .to_str()
                .is_some_and(|n| is_our_copy(n, name));
            let old = || {
                let meta = entry.path().symlink_metadata().ok()?;
                let age = meta.modified().ok()?.elapsed().ok()?;
                Some(meta.is_file() && age.as_secs() >= 60)
            };
            if ours && old() == Some(true) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// The files written beside those they replace; what is left of them goes.
struct Staged(Vec<PathBuf>);

impl Drop for Staged {
    fn drop(&mut self) {
        for tmp in &self.0 {
            let _ = std::fs::remove_file(tmp);
        }
    }
}

/// Writes every file, or none when one cannot be prepared. Each is replaced at
/// once by a rename, and only if it still is what was read. A file that
/// exists keeps its permissions; a new one is for its user only.
fn write_all(docs: &[Doc]) -> Result<(), String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static N: AtomicUsize = AtomicUsize::new(0);
    let failed =
        |doc: &Doc, e: std::io::Error| format!("Failed to write {}: {e}", doc.path.display());
    let mut staged = Staged(Vec::new());
    for doc in docs {
        doc.check_writable()?;
        if let Some(parent) = doc.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create dirs for {}: {e}", doc.path.display()))?;
        }
        let pretty = serde_json::to_string_pretty(&doc.root)
            .map_err(|e| format!("Failed to serialize config: {e}"))?;
        let mut tmp = doc.target.clone().into_os_string();
        let n = N.fetch_add(1, Ordering::SeqCst);
        tmp.push(format!(".{}-{n}{TMP_SUFFIX}", std::process::id()));
        staged.0.push(PathBuf::from(tmp));
        write_private(
            &staged.0[staged.0.len() - 1],
            pretty.as_bytes(),
            Some(&doc.target),
        )
        .map_err(|e| failed(doc, e))?;
    }
    let check = |doc: &Doc| {
        unchanged_since(&doc.target, doc.bytes.as_deref())
            .then_some(())
            .ok_or_else(|| {
                format!(
                    "{} changed while GitWand was writing it; try again",
                    doc.path.display()
                )
            })
    };
    docs.iter().try_for_each(check)?;
    for (i, (doc, tmp)) in docs.iter().zip(&staged.0).enumerate() {
        check(doc)
            .and_then(|()| std::fs::rename(tmp, &doc.target).map_err(|e| failed(doc, e)))
            .map_err(|why| {
                let done: Vec<_> = docs[..i].iter().map(|d| display_path(&d.path)).collect();
                if done.is_empty() {
                    why
                } else {
                    format!("{why} (already written: {})", done.join(", "))
                }
            })?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------

/// The name is always between quotes: it could be a sentence, which must not
/// pass for one of GitWand's.
///
/// `replaced`: how many of `files` already have a server of this name.
fn install_prompt(
    locale: Option<&str>,
    key: &str,
    entry: &Entry,
    files: &[PathBuf],
    replaced: usize,
) -> Prompt {
    let [title, added, replaces, run, connect, warning, accept, decline] =
        match locale.unwrap_or("en") {
            "fr" => [
                "Ajouter ce serveur MCP\u{a0}?",
                " sera ajouté à\u{a0}:",
                "Il remplace un serveur du même nom.",
                "Ces programmes exécuteront cette commande, avec vos droits, à leur prochain démarrage\u{a0}:",
                "Ces programmes se connecteront à cette adresse\u{a0}:",
                "Ne l'ajoutez que si vous savez d'où il vient.",
                "Ajouter",
                "Annuler",
            ],
            "es" => [
                "¿Añadir este servidor MCP?",
                " se añadirá a:",
                "Reemplaza a un servidor con el mismo nombre.",
                "Estos programas ejecutarán este comando, con tus permisos, la próxima vez que se inicien:",
                "Estos programas se conectarán a esta dirección:",
                "Añádelo solo si sabes de dónde viene.",
                "Añadir",
                "Cancelar",
            ],
            "pt-BR" => [
                "Adicionar este servidor MCP?",
                " será adicionado a:",
                "Ele substitui um servidor com o mesmo nome.",
                "Estes programas executarão este comando, com as suas permissões, na próxima vez que forem iniciados:",
                "Estes programas se conectarão a este endereço:",
                "Adicione-o somente se souber de onde ele vem.",
                "Adicionar",
                "Cancelar",
            ],
            "zh-CN" => [
                "添加此 MCP 服务器？",
                " 将添加到：",
                "它会替换同名的服务器。",
                "这些程序下次启动时，将以你的权限运行此命令：",
                "这些程序将连接到此地址：",
                "仅在你知道其来源时才添加。",
                "添加",
                "取消",
            ],
            _ => [
                "Add this MCP server?",
                " will be added to:",
                "It replaces a server of the same name.",
                "These programs will run this command, with your rights, the next time they start:",
                "These programs will connect to this address:",
                "Add it only if you know where it comes from.",
                "Add",
                "Cancel",
            ],
        };
    let files: Vec<_> = files.iter().map(|f| display_path(f)).collect();
    let mut parts = vec![format!("{}{added}", in_quotes(key)), files.join("\n")];
    if replaced > 0 {
        parts.push(replaces.to_string());
    }
    let effect = match entry {
        Entry::Run { .. } => run,
        Entry::Remote { .. } => connect,
    };
    parts.extend([effect.to_string(), entry.shown(), warning.to_string()]);
    prompt(title, parts.join("\n\n"), accept, decline)
}

/// The most characters of a server's name.
const MAX_NAME: usize = 64;

/// Refuses what the question could not show whole and as it is.
fn check_question(key: &str, entry: &Entry, files: &[PathBuf]) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("the server has no name".to_string());
    }
    check_sent("the server's name", key)?;
    if key.chars().count() > MAX_NAME {
        return Err("the server's name is too long".to_string());
    }
    let mut lines = lines_of(&in_quotes(key)) + lines_of(&entry.shown());
    for file in files {
        let shown = display_path(file);
        if file.to_str().is_none() {
            return Err(format!("{shown} is not a name that can be shown as it is"));
        }
        check_shown("the path of a configuration file", &shown)?;
        lines += lines_of(&shown);
    }
    if lines > MAX_LINES {
        return Err("too long to be shown whole before it is added".to_string());
    }
    Ok(())
}

/// Adds `entry` as `key` to each of `files` once the user has read it. `false`
/// when they declined.
fn install(
    home: &Path,
    key: &str,
    entry: &Entry,
    files: &[PathBuf],
    locale: Option<&str>,
    ask: Ask,
) -> Result<bool, String> {
    let files = known_files(home, files)?;
    if files.is_empty() {
        return Err("no configuration file was chosen".to_string());
    }
    check_question(key, entry, &files)?;
    sweep(&files);
    let read = Doc::read_all(&files)?;
    read.iter().try_for_each(Doc::check_writable)?;
    let replaced: Vec<_> = read
        .iter()
        .filter(|d| d.holds(key))
        .map(|d| &d.path)
        .collect();
    if !ask(&install_prompt(locale, key, entry, &files, replaced.len())) {
        return Ok(false);
    }
    // Read again: another program may have written meanwhile.
    let mut docs = Doc::read_all(&files)?;
    if let Some(doc) = docs
        .iter()
        .find(|d| d.holds(key) && !replaced.contains(&&d.path))
    {
        return Err(format!(
            "a server of the same name was added to {} meanwhile; try again",
            doc.path.display()
        ));
    }
    for doc in &mut docs {
        doc.set(key, entry.to_json());
    }
    write_all(&docs)?;
    Ok(true)
}

/// Removes `key` from each of `files` that has it; the others are not written.
fn uninstall(home: &Path, key: &str, files: &[PathBuf]) -> Result<(), String> {
    let files = known_files(home, files)?;
    sweep(&files);
    let mut docs = Doc::read_all(&files)?;
    docs.retain(|d| d.holds(key));
    for doc in &mut docs {
        doc.remove(key);
    }
    write_all(&docs)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Return the list of known MCP config file locations with their current state,
/// including the full list of already-configured server keys per file.
#[tauri::command]
pub(crate) async fn mcp_detect_configs() -> Result<Vec<McpConfigFile>, String> {
    let home = home_dir().ok_or("Cannot determine home directory")?;
    let configs = known_configs(&home);
    let mut result = Vec::new();

    for (label, path) in configs {
        let exists = path.exists();

        // Skip platform-specific entries that don't apply to the current OS.
        if !exists {
            #[cfg(target_os = "windows")]
            if label.contains("Linux") {
                continue;
            }
            #[cfg(target_os = "linux")]
            if label.contains("Windows") {
                continue;
            }
            #[cfg(target_os = "macos")]
            if label.contains("Windows") || label.contains("Linux") {
                continue;
            }
        }

        let server_keys = if exists {
            read_json(&path)
                .map(|v| mcp_server_keys(&v))
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        result.push(McpConfigFile {
            label,
            path: path.to_string_lossy().into_owned(),
            exists,
            server_keys,
        });
    }
    Ok(result)
}

/// Asks the user, then adds a server to each of the given config files.
///
/// `server_key`   — the key under `mcpServers`, e.g. `"gitwand"`.
/// `server_json`  — JSON object describing the server entry, e.g.:
///                  `{"command":"npx","args":["-y","@gitwand/mcp","--cwd","/repo"]}`.
/// `config_paths` — paths `mcp_detect_configs` listed.
/// `locale`       — the app's language, for the question.
///
/// `false`: declined. Each file is created (with parent dirs) if it does not
/// yet exist; the other servers and the other keys of a file are left as they are.
#[tauri::command]
pub(crate) async fn mcp_install_server(
    window: tauri::WebviewWindow,
    server_key: String,
    server_json: String,
    config_paths: Vec<String>,
    locale: Option<String>,
) -> Result<bool, String> {
    blocking(move || {
        let entry = parse_entry(&server_json)?;
        let home = home_dir().ok_or("Cannot determine home directory")?;
        let files: Vec<_> = config_paths.iter().map(PathBuf::from).collect();
        let _on_screen = one_window()?;
        let ask = |p: &Prompt| ask_native(&window, p);
        install(&home, &server_key, &entry, &files, locale.as_deref(), &ask)
    })
    .await
}

/// Remove a server key from the `mcpServers` map in each specified config file.
/// No-ops gracefully when the file or key doesn't exist. Asks nothing: it adds
/// nothing that runs.
#[tauri::command]
pub(crate) async fn mcp_uninstall_server(
    server_key: String,
    config_paths: Vec<String>,
) -> Result<(), String> {
    blocking(move || {
        let home = home_dir().ok_or("Cannot determine home directory")?;
        let files: Vec<_> = config_paths.iter().map(PathBuf::from).collect();
        uninstall(&home, &server_key, &files)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;
    use std::cell::RefCell;
    use std::fs;

    const LOCALES: [&str; 5] = ["en", "fr", "es", "pt-BR", "zh-CN"];
    const CURSOR: &str = ".cursor/mcp.json";
    const CLAUDE: &str = ".claude.json";
    const WINDSURF: &str = ".windsurf/mcp.json";

    /// A home of its own, removed with it.
    struct Home(TempRepo);

    impl Home {
        fn new() -> Self {
            Home(TempRepo::new())
        }
        fn at(&self, name: &str) -> PathBuf {
            self.0.sandbox.join(name)
        }
        fn write(&self, name: &str, text: impl AsRef<[u8]>) -> PathBuf {
            let file = self.at(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text).unwrap();
            file
        }
        fn text(&self, name: &str) -> String {
            fs::read_to_string(self.at(name)).unwrap()
        }
        fn json(&self, name: &str) -> Value {
            serde_json::from_str(&self.text(name)).unwrap()
        }
        fn install(&self, entry: &Entry, files: &[&str], ask: Ask) -> Result<bool, String> {
            self.install_as("g", entry, files, ask)
        }
        fn install_as(
            &self,
            key: &str,
            entry: &Entry,
            files: &[&str],
            ask: Ask,
        ) -> Result<bool, String> {
            let files: Vec<_> = files.iter().map(|f| self.at(f)).collect();
            install(&self.0.sandbox, key, entry, &files, None, ask)
        }
        /// Nothing GitWand wrote beside the files is left.
        fn assert_tidy(&self) {
            for dir in ["", ".cursor", ".windsurf", "dotfiles"] {
                for file in fs::read_dir(self.at(dir)).into_iter().flatten() {
                    let name = file.unwrap().file_name();
                    assert!(!name.to_string_lossy().contains("gitwand-tmp"), "{name:?}");
                }
            }
        }
    }

    fn yes(_: &Prompt) -> bool {
        true
    }
    fn never(p: &Prompt) -> bool {
        panic!("asked: {p:?}")
    }
    fn run(command: &str, args: &[&str]) -> Entry {
        Entry::Run {
            command: command.to_string(),
            args: args.iter().map(|a| a.to_string()).collect(),
        }
    }
    fn parsed(entry: Value) -> Result<Entry, String> {
        parse_entry(&entry.to_string())
    }

    // ── What is shown ──

    #[test]
    fn the_question_shows_the_files_and_the_exact_command() {
        let home = Home::new();
        let entry = parsed(json!({"command":"npx","args":["-y","@x/mcp","--cwd","/a b"]})).unwrap();
        let asked = RefCell::new(Vec::new());
        let ask = |p: &Prompt| {
            asked.borrow_mut().push(p.clone());
            true
        };
        assert_eq!(home.install(&entry, &[CURSOR, CLAUDE], &ask), Ok(true));
        let asked = asked.into_inner();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0].title, "Add this MCP server?");
        assert_eq!(
            asked[0].body,
            format!(
                "\"g\" will be added to:\n\n{}\n{}\n\nThese programs will run this command, with your rights, the next time they start:\n\nnpx -y @x/mcp --cwd \"/a b\"\n\nAdd it only if you know where it comes from.",
                display_path(&home.at(CURSOR)),
                display_path(&home.at(CLAUDE)),
            )
        );
        assert_eq!((&*asked[0].accept, &*asked[0].decline), ("Add", "Cancel"));
        for file in [CURSOR, CLAUDE] {
            assert_eq!(
                home.json(file),
                json!({"mcpServers":{"g":{"command":"npx","args":["-y","@x/mcp","--cwd","/a b"]}}})
            );
        }
        home.assert_tidy();
    }

    #[test]
    fn two_commands_never_read_the_same() {
        let shown = [
            (run("x", &["a b"]), r#"x "a b""#),
            (run("x", &["a", "b"]), "x a b"),
            (run("x", &[""]), r#"x """#),
            (run("x", &["", ""]), r#"x "" """#),
            (run("x", &[]), "x"),
            (run("x y", &[]), r#""x y""#),
            (run("x", &["a\" \"b"]), r#"x "a\" \"b""#),
            (run("x", &["it's"]), r#"x "it's""#),
            (run("x", &[r"a\ b"]), r#"x "a\\ b""#),
            (run("x", &[r"C:\a"]), r"x C:\a"),
        ];
        for (entry, text) in &shown {
            assert_eq!(entry.shown(), *text);
        }
        // A name that is a sentence does not pass for GitWand's own words.
        let p = install_prompt(None, "Safe. Press Add. x", &shown[0].0, &[], 0);
        assert!(p.body.starts_with("\"Safe. Press Add. x\" will be"));
    }

    #[test]
    fn every_text_is_translated_and_holds_what_is_added() {
        let files = [PathBuf::from("/h/{name}"), PathBuf::from("/h/two")];
        for (entry, text) in [
            (run("npx", &["{files}", "a b"]), "npx {files} \"a b\""),
            (
                Entry::Remote {
                    url: "https://x.y/{command}".into(),
                },
                "https://x.y/{command}",
            ),
        ] {
            let all = LOCALES.map(|l| install_prompt(Some(l), "{command}", &entry, &files, 1));
            for (i, p) in all.iter().enumerate() {
                assert!(p.body.starts_with("\"{command}\""), "{}", p.body);
                assert!(p.body.contains("\n\n/h/{name}\n/h/two\n\n"), "{}", p.body);
                assert!(p.body.contains(&format!("\n\n{text}\n\n")), "{}", p.body);
                let without = install_prompt(Some(LOCALES[i]), "{command}", &entry, &files, 0);
                let (p_parts, parts) = (p.body.split("\n\n").count(), without.body.split("\n\n"));
                assert_eq!(p_parts, parts.count() + 1);
                for q in &all[i + 1..] {
                    assert_ne!(p.title, q.title);
                    for (a, b) in p.body.split("\n\n").zip(q.body.split("\n\n")) {
                        assert!(a != b || a == text || a.starts_with("/h/"), "{a}");
                    }
                }
                if i > 0 {
                    assert_ne!(p.accept, all[0].accept);
                    assert_ne!(p.decline, all[0].decline);
                }
            }
            for other in [None, Some("de")] {
                assert_eq!(
                    install_prompt(other, "{command}", &entry, &files, 1),
                    all[0]
                );
            }
        }
        let url = Entry::Remote {
            url: "https://x.y".into(),
        };
        let p = install_prompt(None, "g", &url, &files[1..], 1);
        assert_eq!(p.body, "\"g\" will be added to:\n\n/h/two\n\nIt replaces a server of the same name.\n\nThese programs will connect to this address:\n\nhttps://x.y\n\nAdd it only if you know where it comes from.");
    }

    /// `buildInstallFragment` gives these entries: `useMcpRegistry.test.ts`
    /// reads the same file.
    #[test]
    fn every_entry_settings_makes_is_accepted() {
        let rows: Vec<Value> = serde_json::from_str(include_str!(
            "../../../src/composables/__tests__/fixtures/mcpEntries.json"
        ))
        .unwrap();
        assert!(rows.len() >= 7);
        for row in rows {
            let entry = parsed(row["entry"].clone()).unwrap_or_else(|e| panic!("{row}: {e}"));
            assert_eq!(entry.to_json(), row["entry"]);
        }
    }

    #[test]
    fn no_command_gives_the_page_what_a_server_holds() {
        let read = ["mcp", "read", "config"].join("_");
        for (name, source) in [
            ("lib.rs", include_str!("../lib.rs")),
            ("mcp_catalog.rs", include_str!("mcp_catalog.rs")),
            ("ipc_guard_tests.rs", include_str!("../ipc_guard_tests.rs")),
            ("backend.ts", include_str!("../../../src/utils/backend.ts")),
            (
                "commandRegistry.ts",
                include_str!("../../../src/utils/commandRegistry.ts"),
            ),
        ] {
            assert!(!source.contains(&read), "{name}");
        }
    }

    // ── What is refused ──

    #[test]
    fn only_a_command_its_arguments_or_a_url_is_accepted() {
        for (entry, named) in [
            (json!({"command":"SECRET","url":"https://SECRET"}), "url"),
            (json!({"url":"https://SECRET.x","args":[]}), "args"),
            (json!({}), "command"),
            (json!({"args":["SECRET"]}), "command"),
            (json!({"command":"x","env":{"K":"SECRET"}}), "env"),
            (
                json!({"url":"https://x.y","headers":{"K":"SECRET"}}),
                "headers",
            ),
            (json!({"command":"x","cwd":"SECRET"}), "cwd"),
            (json!({"command":"x","args":["SECRET",1]}), "args"),
            (json!({"command":"x","args":"SECRET"}), "args"),
            (json!({"command":["SECRET"]}), "command"),
            (json!({"command":""}), "command"),
            (json!({"command":"  "}), "command"),
            (json!({"url":""}), "url"),
            (json!(["SECRET"]), "object"),
            (json!("SECRET"), "object"),
        ] {
            let e = parsed(entry.clone()).unwrap_err();
            assert!(e.contains(named), "{entry}: {e}");
            assert!(!e.contains("SECRET"), "{entry}: {e}");
        }
        assert!(!parse_entry("{SECRET").unwrap_err().contains("SECRET"));
        // What is written is what was read last, and shown.
        assert_eq!(
            parse_entry(r#"{"command":"a","command":"b"}"#),
            Ok(run("b", &[]))
        );
    }

    #[test]
    fn a_character_that_misleads_is_refused_wherever_it_is() {
        let home = Home::new();
        for c in [
            '\n',
            '\r',
            '\t',
            '\0',
            '\u{1b}',
            '\u{7f}',
            '\u{202e}',
            '\u{2066}',
            '\u{200f}',
            '\u{200b}',
            '\u{feff}',
            '\u{2028}',
            '\u{a0}',
            '\u{3000}',
            '\u{fe0f}',
            '\u{e0100}',
        ] {
            let bad = format!("a{c}b");
            for entry in [
                json!({ "command": bad }),
                json!({"command":"x","args":["ok", bad]}),
                json!({"url": format!("https://x.y/{bad}")}),
            ] {
                assert!(parsed(entry).is_err(), "{c:?}");
            }
            assert!(home
                .install_as(&bad, &run("x", &[]), &[CURSOR], &never)
                .is_err());
        }
        for name in ["", " "] {
            assert!(home
                .install_as(name, &run("x", &[]), &[CURSOR], &never)
                .is_err());
        }
        assert!(
            parsed(json!({"command":"/opt/é/日本","args":["--a=;$(b)","Vie\u{323}\u{302}t"]}))
                .is_ok()
        );
        assert!(!home.at(CURSOR).exists());
    }

    #[test]
    fn what_reorders_or_hides_what_is_read_is_refused() {
        let home = Home::new();
        // Hebrew, Arabic, their digits and presentation forms, Syriac, N'Ko,
        // Adlam; then blanks in a row, which a window may show as one.
        for bad in [
            "\u{5d0}",
            "\u{627}",
            "\u{661}",
            "\u{fb1d}",
            "\u{fdf2}",
            "\u{fe8d}",
            "\u{710}",
            "\u{7ca}",
            "\u{8a0}",
            "\u{10800}",
            "\u{1e900}",
            "  ",
            "   ",
            "\u{17b4}",
            "\u{2065}",
            "\u{1bca0}",
            // Marks stacked over the lines above and below; an emoji.
            "\u{489}",
            "\u{310}\u{323}\u{310}\u{323}",
            "⚙\u{fe0f}",
        ] {
            let bad = format!("a{bad}b");
            for entry in [
                json!({ "command": bad }),
                json!({"command":"x","args":["ok", bad, "ok"]}),
                json!({"url": format!("https://x.y/{bad}")}),
            ] {
                assert!(parsed(entry).is_err(), "{bad:?}");
            }
            let named = home.install_as(&bad, &run("x", &[]), &[CURSOR], &never);
            assert!(named.is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_place_where_a_program_may_put_a_secret_is_refused() {
        for (entry, named) in [
            (json!({"command":"${X}"}), "command"),
            (json!({"command":"x","args":["-k","a${env:TOKEN}"]}), "args"),
            (json!({"url":"https://x.y/?t=${TOKEN}"}), "url"),
        ] {
            let e = parsed(entry).unwrap_err();
            assert!(e.contains(named) && e.contains("${"), "{e}");
            assert!(e.contains("secrets") && !e.contains("TOKEN"), "{e}");
        }
        assert!(parsed(json!({"command":"x","args":["$HOME","{a}","$ {a}"]})).is_ok());
    }

    #[test]
    fn ordinary_arguments_pass() {
        for arg in [
            r"C:\Users\Léa\Mes documents\dépôt",
            r"\\server\share\x",
            "/Users/léa/プロジェクト/a b",
            "/home/x/项目 一/仓库",
            "--url=https://x.y/a?b=1&c=%20",
            "e\u{301}",
            "한글",
            "a b",
            "",
        ] {
            let entry = parsed(json!({"command":"npx","args":["-y","x","--cwd",arg]}));
            assert_eq!(entry, Ok(run("npx", &["-y", "x", "--cwd", arg])), "{arg}");
        }
        for arg in ["https://ехample.com", "--to=http://x.y/é", "日://本"] {
            let e = parsed(json!({"command":"x","args":[arg]})).unwrap_err();
            assert!(e.contains("args"), "{e}");
        }
    }

    #[test]
    fn a_key_written_twice_stops_every_write() {
        for bad in [
            r#"{"a":1,"a":2}"#,
            r#"{"mcpServers":{"o":{}},"mcpServers":{}}"#,
            r#"{"mcpServers":{"o":{"command":"a"},"o":{}}}"#,
            r#"{"mcpServers":{"o":{},"\u006f":{}}}"#,
            r#"{"mcpServers":{},"p":[{"x":{"y":1,"y":2}}]}"#,
        ] {
            let home = Home::new();
            home.write(CURSOR, bad);
            let e = home.install(&run("x", &[]), &[CLAUDE, CURSOR], &never);
            assert!(e.unwrap_err().contains("mcp.json"), "{bad}");
            assert!(uninstall(&home.0.sandbox, "o", &[home.at(CURSOR)]).is_err());
            assert_eq!(home.text(CURSOR), bad);
            assert!(!home.at(CLAUDE).exists());
        }
        let home = Home::new();
        home.write(CURSOR, r#"{"a":{"x":1},"b":{"x":[{"x":2},{"x":null}]}}"#);
        assert_eq!(home.install(&run("x", &[]), &[CURSOR], &yes), Ok(true));
    }

    #[cfg(unix)]
    #[test]
    fn what_a_crash_left_beside_a_file_is_removed_and_nothing_else() {
        let home = Home::new();
        let old = |name: &str| {
            let file = home.write(name, "SECRET");
            let hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
            let opened = fs::File::options().write(true).open(&file).unwrap();
            opened.set_modified(hour_ago).unwrap();
            file
        };
        home.write("dotfiles/real.json", "{}");
        std::os::unix::fs::symlink(home.at("dotfiles/real.json"), home.at(CLAUDE)).unwrap();
        fs::create_dir_all(home.at(".cursor/mcp.json.7-7.gitwand-tmp")).unwrap();
        let gone = [
            ".cursor/mcp.json.123-0.gitwand-tmp",
            "dotfiles/real.json.9-12.gitwand-tmp",
        ];
        let kept = [
            // Of another file, or not a name GitWand makes.
            ".cursor/other.json.123-0.gitwand-tmp",
            ".cursor/mcp.json.123.gitwand-tmp",
            ".cursor/mcp.json.a-0.gitwand-tmp",
            ".cursor/mcp.json.-0.gitwand-tmp",
            ".cursor/mcp.json.1-2-3.gitwand-tmp",
            ".cursor/mcp.json.123-0.gitwand-tmp.bak",
            ".cursor/mcp.json.+1-0.gitwand-tmp",
            ".cursor/xmcp.json.123-0.gitwand-tmp",
            ".cursor/mcp.json.bak",
            // The file was not chosen.
            ".windsurf/mcp.json.123-0.gitwand-tmp",
        ];
        for name in gone.iter().chain(&kept) {
            old(name);
        }
        // Another window of GitWand may be writing this one.
        home.write(".cursor/mcp.json.5-5.gitwand-tmp", "x");
        let check = |when: &str| {
            for name in gone {
                assert!(!home.at(name).exists(), "{when}: {name}");
            }
            for name in kept {
                assert!(home.at(name).exists(), "{when}: {name}");
            }
            assert!(home.at(".cursor/mcp.json.5-5.gitwand-tmp").exists());
            assert!(home.at(".cursor/mcp.json.7-7.gitwand-tmp").is_dir());
        };
        // Whatever the answer.
        let no = |_: &Prompt| false;
        assert_eq!(
            home.install(&run("x", &[]), &[CLAUDE, CURSOR], &no),
            Ok(false)
        );
        check("install");
        gone.iter().for_each(|name| drop(old(name)));
        uninstall(&home.0.sandbox, "g", &[home.at(CLAUDE), home.at(CURSOR)]).unwrap();
        check("uninstall");
    }

    #[test]
    fn a_url_is_https_or_on_this_computer_and_reads_as_the_host_it_reaches() {
        for url in [
            "https://x.y/mcp?a=1%20b#c",
            "https://x.y:8443",
            "http://localhost:3000/mcp",
            "http://127.0.0.1/",
            "http://[::1]:80/x",
            "https://x.y/@scope",
        ] {
            let url = url.to_string();
            assert_eq!(parsed(json!({ "url": url })), Ok(Entry::Remote { url }));
        }
        for url in [
            "http://x.y",
            "http://localhost.x.y",
            "http://localhost@x.y",
            "https://github.com@x.y",
            "https://u:SECRET@x.y",
            "https:\\\\x.y",
            "https://github.com\\@x.y",
            "https://x%2ey",
            "https://github.com%2f.x.y",
            "https:x.y",
            "https:/x.y",
            "https:///x.y",
            "https://ехample.com",
            "https://x.y/a b",
            " https://x.y",
            "ftp://x.y",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "@scope/name",
        ] {
            let e = parsed(json!({ "url": url })).unwrap_err();
            assert!(e.contains("url") && !e.contains("SECRET"), "{url}: {e}");
        }
    }

    #[test]
    fn what_would_not_fit_whole_is_refused_not_cut() {
        let home = Home::new();
        let long = "a".repeat(700);
        let name = "a".repeat(64);
        let fits = home.install_as(&name, &run("x", &[]), &[CURSOR], &|_| false);
        assert_eq!(fits, Ok(false));
        let e = home.install_as(&(name + "a"), &run("x", &[]), &[CURSOR], &never);
        assert!(e.unwrap_err().contains("too long"));
        for (key, entry) in [("g", run("x", &[&long])), (&*long, run("x", &[]))] {
            let e = home.install_as(key, &entry, &[CURSOR], &never).unwrap_err();
            assert!(e.contains("too long"), "{e}");
        }
        // GitWand's own server, in a deep folder.
        let cwd = format!("/{}", "a".repeat(120));
        let own = run("npx", &["-y", "@gitwand/mcp", "--cwd", &cwd]);
        assert_eq!(home.install(&own, &[CURSOR], &yes), Ok(true));
    }

    #[test]
    fn only_the_known_files_are_written() {
        let home = Home::new();
        home.write("other.json", "{}");
        for other in ["other.json", ".cursor/../other.json", ".cursor//mcp.json"] {
            let e = home
                .install(&run("x", &[]), &[CLAUDE, other], &never)
                .unwrap_err();
            assert!(e.starts_with("not an MCP configuration file"), "{e}");
            let files = [home.at(CLAUDE), home.at(other)];
            assert!(uninstall(&home.0.sandbox, "g", &files).is_err());
        }
        assert!(home.install(&run("x", &[]), &[], &never).is_err());
        assert_eq!(home.text("other.json"), "{}");
        assert!(!home.at(CLAUDE).exists());
    }

    // ── What is written ──

    #[test]
    fn declining_changes_nothing() {
        let home = Home::new();
        home.write(CLAUDE, "{\"a\":1}");
        let no = |_: &Prompt| false;
        assert_eq!(
            home.install(&run("x", &[]), &[CLAUDE, CURSOR], &no),
            Ok(false)
        );
        assert_eq!(home.text(CLAUDE), "{\"a\":1}");
        assert!(!home.at(".cursor").exists());
    }

    #[test]
    fn a_server_of_the_same_name_is_announced_and_replaced_and_the_rest_stays() {
        let home = Home::new();
        home.write(
            CLAUDE,
            r#"{"z":[1,{"b":null}],"mcpServers":{"o":{"command":"o","env":{"T":"s"}},"g":{"command":"old","env":{"A":"b"}},"p":{}},"a":"é"}"#,
        );
        let ask = |p: &Prompt| {
            assert!(p.body.contains("It replaces a server of the same name."));
            true
        };
        assert_eq!(
            home.install(&run("new", &[]), &[CLAUDE, CURSOR], &ask),
            Ok(true)
        );
        let expected: Value = serde_json::from_str(
            r#"{"z":[1,{"b":null}],"mcpServers":{"o":{"command":"o","env":{"T":"s"}},"g":{"command":"new"},"p":{}},"a":"é"}"#,
        )
        .unwrap();
        // As text too: the order is kept.
        assert_eq!(home.json(CLAUDE).to_string(), expected.to_string());
        let files = [home.at(CLAUDE), home.at(WINDSURF)];
        uninstall(&home.0.sandbox, "o", &files).unwrap();
        assert_eq!(
            home.json(CLAUDE)["mcpServers"].to_string(),
            r#"{"g":{"command":"new"},"p":{}}"#
        );
        assert!(!home.at(".windsurf").exists());
    }

    #[test]
    fn a_file_changed_during_the_question_is_read_again() {
        let home = Home::new();
        home.write(CLAUDE, r#"{"a":1}"#);
        let changing = |_: &Prompt| {
            home.write(CLAUDE, r#"{"a":2,"mcpServers":{"o":{}}}"#);
            true
        };
        assert_eq!(home.install(&run("x", &[]), &[CLAUDE], &changing), Ok(true));
        assert_eq!(
            home.json(CLAUDE),
            json!({"a":2,"mcpServers":{"o":{},"g":{"command":"x"}}})
        );
        // One the user was not told would be replaced is not.
        let taken = r#"{"mcpServers":{"h":{"command":"mine"}}}"#;
        let taking = |_: &Prompt| {
            home.write(CLAUDE, taken);
            true
        };
        let e = home.install_as("h", &run("x", &[]), &[CURSOR, CLAUDE], &taking);
        assert!(e.unwrap_err().contains("meanwhile"));
        assert_eq!(home.text(CLAUDE), taken);
        assert!(!home.at(CURSOR).exists());
    }

    #[test]
    fn a_file_that_would_not_all_be_kept_stops_every_write() {
        for bad in [
            "",
            "{\"mcpServers\":{}",
            "// a comment\n{}",
            "{\"a\":1,}",
            "\u{feff}{}",
            "[1,2]",
            "\"text\"",
            "{\"mcpServers\":[1]}",
            "{\"mcpServers\":\"x\"}",
        ] {
            let home = Home::new();
            home.write(CLAUDE, r#"{"mcpServers":{"g":{}}}"#);
            home.write(CURSOR, bad);
            let e = home.install(&run("x", &[]), &[CLAUDE, CURSOR], &never);
            assert!(e.unwrap_err().contains("mcp.json"), "{bad}");
            // Broken while the question was open.
            home.write(CURSOR, "{}");
            let breaking = |_: &Prompt| {
                home.write(CURSOR, bad);
                true
            };
            assert!(home
                .install(&run("x", &[]), &[CLAUDE, CURSOR], &breaking)
                .is_err());
            let files = [home.at(CLAUDE), home.at(CURSOR)];
            assert!(uninstall(&home.0.sandbox, "g", &files).is_err());
            assert_eq!(home.text(CLAUDE), r#"{"mcpServers":{"g":{}}}"#);
            assert_eq!(home.text(CURSOR), bad);
            home.assert_tidy();
        }
        // These hold nothing to lose.
        for empty in ["null", "{}", "{\"mcpServers\":null}"] {
            let home = Home::new();
            home.write(CURSOR, empty);
            assert_eq!(home.install(&run("x", &[]), &[CURSOR], &yes), Ok(true));
            assert_eq!(
                home.json(CURSOR),
                json!({"mcpServers":{"g":{"command":"x"}}})
            );
        }
    }

    #[test]
    fn a_file_that_changes_while_it_is_written_is_left() {
        let home = Home::new();
        home.write(CLAUDE, "{}");
        home.write(CURSOR, "{}");
        let mut docs = Doc::read_all(&[home.at(CLAUDE), home.at(CURSOR)]).unwrap();
        for doc in &mut docs {
            doc.set("g", json!({}));
        }
        home.write(CURSOR, "{\"theirs\":1}");
        assert!(write_all(&docs).unwrap_err().contains("try again"));
        assert_eq!(home.text(CLAUDE), "{}");
        assert_eq!(home.text(CURSOR), "{\"theirs\":1}");
        home.assert_tidy();
    }

    #[cfg(unix)]
    #[test]
    fn permissions_and_links_are_kept() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let mode = |file: &Path| fs::metadata(file).unwrap().permissions().mode() & 0o777;
        let is_link = |file: &Path| file.symlink_metadata().unwrap().is_symlink();
        let home = Home::new();
        for bits in [0o600, 0o640, 0o644] {
            let file = home.write(CLAUDE, "{}");
            fs::set_permissions(&file, fs::Permissions::from_mode(bits)).unwrap();
            home.install(&run("x", &[]), &[CLAUDE], &yes).unwrap();
            assert_eq!(mode(&file), bits);
        }
        // Two links to one file, one of them relative and through another.
        let real = home.write("dotfiles/mcp.json", "{\"a\":1}");
        fs::create_dir_all(home.at(".cursor")).unwrap();
        fs::create_dir_all(home.at(".windsurf")).unwrap();
        symlink(&real, home.at("hop")).unwrap();
        symlink("../hop", home.at(CURSOR)).unwrap();
        symlink(&real, home.at(WINDSURF)).unwrap();
        assert_eq!(
            home.install(&run("x", &[]), &[CURSOR, WINDSURF], &yes),
            Ok(true)
        );
        assert!(is_link(&home.at(CURSOR)) && is_link(&home.at(WINDSURF)));
        assert!(!is_link(&real) && is_link(&home.at("hop")));
        let expected = json!({"a":1,"mcpServers":{"g":{"command":"x"}}});
        assert_eq!(home.json("dotfiles/mcp.json"), expected);
        // A link to a file that is not there yet makes it there.
        fs::remove_file(&real).unwrap();
        assert_eq!(home.install(&run("x", &[]), &[CURSOR], &yes), Ok(true));
        assert!(is_link(&home.at(CURSOR)) && real.exists());
        // A loop is an error, not a hang.
        fs::remove_file(home.at(CURSOR)).unwrap();
        symlink(home.at(CURSOR), home.at(CURSOR)).unwrap();
        assert!(home.install(&run("x", &[]), &[CURSOR], &never).is_err());
        home.assert_tidy();
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_file_is_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new();
        let text = r#"{"mcpServers":{"g":{}}}"#;
        let file = home.write(CURSOR, text);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
        if fs::OpenOptions::new().write(true).open(&file).is_ok() {
            return; // root writes anywhere
        }
        let e = home.install(&run("x", &[]), &[CLAUDE, CURSOR], &never);
        assert!(e.unwrap_err().contains("Failed to write"));
        assert!(uninstall(&home.0.sandbox, "g", &[file]).is_err());
        assert_eq!(home.text(CURSOR), text);
        assert!(!home.at(CLAUDE).exists());
        home.assert_tidy();
    }

    #[test]
    fn numbers_come_back_as_they_were() {
        let home = Home::new();
        // The first ones lose their last digit without `float_roundtrip`.
        let text = r#"{"a":[0.009221885624698875,0.18984972911602638,92.00864349327219,0.0018078399346030394,97.69761560529061,45.084502714273164,9.902536277295459,0.15696529448667917],"b":18446744073709551615,"c":-0.0,"d":5e-324,"e":1.7976931348623157e+308}"#;
        home.write(CLAUDE, text);
        home.install(&run("x", &[]), &[CLAUDE], &yes).unwrap();
        let before: Value = serde_json::from_str(text).unwrap();
        let mut after = home.json(CLAUDE);
        after.as_object_mut().unwrap().shift_remove("mcpServers");
        assert_eq!(before.to_string(), text);
        assert_eq!(after.to_string(), text);
    }
}
