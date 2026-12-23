use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ─── Transparent command log ──────────────────────────────────
// A bounded ring buffer (cap = 200) records every git write-command
// that GitWand runs on behalf of the user.  The frontend can fetch it
// via the `get_command_log` Tauri command and display it in the
// Command Log panel (⌘⇧L).

/// One entry in the transparent command log.
#[derive(serde::Serialize, Clone)]
pub(crate) struct CmdLogEntry {
    pub id: u64,
    pub label: String, // human-readable "git push origin HEAD"
    pub cwd: String,
    pub duration_ms: u64,
    pub exit_code: i32,    // 0 = success, -1 = could not be determined
    pub timestamp_ms: u64, // Unix epoch in milliseconds
}

const CMD_LOG_CAP: usize = 200;
static CMD_LOG: OnceLock<Mutex<VecDeque<CmdLogEntry>>> = OnceLock::new();
static CMD_LOG_CTR: AtomicU64 = AtomicU64::new(0);

/// Append one entry to the ring buffer (oldest entry evicted when full).
pub(crate) fn record_cmd(label: &str, cwd: &str, duration_ms: u64, exit_code: i32) {
    let log = CMD_LOG.get_or_init(|| Mutex::new(VecDeque::with_capacity(CMD_LOG_CAP + 1)));
    let id = CMD_LOG_CTR.fetch_add(1, Ordering::Relaxed);
    let timestamp_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut buf = log.lock().unwrap();
    if buf.len() >= CMD_LOG_CAP {
        buf.pop_front();
    }
    buf.push_back(CmdLogEntry {
        id,
        label: label.to_string(),
        cwd: cwd.to_string(),
        duration_ms,
        exit_code,
        timestamp_ms,
    });
}

/// Returns a snapshot (newest first) of the ring buffer.
pub(crate) fn cmd_log_snapshot() -> Vec<CmdLogEntry> {
    let log = CMD_LOG.get_or_init(|| Mutex::new(VecDeque::with_capacity(CMD_LOG_CAP + 1)));
    log.lock().unwrap().iter().cloned().rev().collect()
}

// Windows-only: `creation_flags` is an inherent method added by the
// `CommandExt` trait. Without this `use`, `cmd.creation_flags(...)` at
// `hidden_cmd` below would fail to compile on Windows, defeating the
// CREATE_NO_WINDOW flag and causing visible console windows to flash
// for every spawned subprocess (see issue #6).
//
// This `use` was historically at the top of `lib.rs`. The §3.4 split
// moved `hidden_cmd` into this module but the trait import didn't
// follow — re-imported here so it's collocated with the call site.
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// `cwd` itself, validated as `safe_repo_path(cwd, ".")` does, and required
/// to be a directory. A file is refused first, with one message on every
/// platform: Linux's realpath rejects `file/.` with its own. Not trimmed: a
/// directory name may end with a space.
pub(crate) fn safe_repo_dir(cwd: &str) -> Result<PathBuf, String> {
    let given = Path::new(cwd);
    if given.is_absolute() && given.exists() && !given.is_dir() {
        return Err("not a directory".to_string());
    }
    safe_repo_path(cwd, ".")
}

/// Ensure `rel_path`, resolved under `cwd`, stays inside the canonical `cwd`.
///
/// Rejects empty paths, absolute `rel_path` that would escape the root,
/// and any resolution that lands outside `cwd` (defense against `..` traversal
/// and symlink escapes).
pub(crate) fn safe_repo_path(cwd: &str, rel_path: &str) -> Result<PathBuf, String> {
    if cwd.trim().is_empty() {
        return Err("cwd must not be empty".to_string());
    }
    if rel_path.trim().is_empty() {
        return Err("path must not be empty".to_string());
    }

    let cwd_path = Path::new(cwd);
    if !cwd_path.is_absolute() {
        return Err(format!("cwd must be absolute (got: {})", cwd));
    }

    let cwd_canonical = cwd_path
        .canonicalize()
        .map_err(|e| format!("cwd does not resolve: {}", e))?;

    let joined = cwd_canonical.join(rel_path);

    let resolved = match joined.canonicalize() {
        Ok(p) => p,
        // The path does not exist (a file about to be written, or one whose
        // deletion is being diffed, possibly with its whole directory). Resolve
        // the deepest ancestor that does exist, symlinks included, on the
        // filesystem (never lexically: `linkdir/..` is the parent of the
        // link's target), then append the missing tail. Nothing in that tail
        // exists, so it holds no symlink; it may only be plain names, never
        // `..`, which would be folded against a directory the OS never saw.
        //
        // "Does not exist" must mean exactly that. A dangling, looping or
        // unreadable symlink also fails to canonicalize; skipping over one
        // would accept `dangling/x` as if `dangling` were an ordinary missing
        // directory, so any such failure is a refusal. The last component
        // alone may be a symlink that does not resolve: it is the path itself,
        // and it is not followed here (callers that would follow it, like
        // `write_file`, check for it).
        Err(e) => {
            let unresolvable = || {
                format!(
                    "path does not resolve: {} (dangling, looping or unreadable component)",
                    joined.display()
                )
            };
            let leaf_is_symlink = joined
                .symlink_metadata()
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
            // ENOTDIR: a component on the way is a regular file, e.g. a
            // deleted `secret/x` whose folder was replaced by a file named
            // `secret`. Below a regular file nothing can exist, so that is
            // absent too, checked once the file is found.
            let mut below_a_file = is_not_dir(&joined, &e);
            if !is_absent(&joined, &e) && !below_a_file && !leaf_is_symlink {
                return Err(unresolvable());
            }
            let mut found = None;
            for ancestor in joined.ancestors().skip(1) {
                match ancestor.canonicalize() {
                    Ok(c) => {
                        found = Some((ancestor, c));
                        break;
                    }
                    Err(e) if is_absent(ancestor, &e) => continue,
                    Err(e) if is_not_dir(ancestor, &e) => below_a_file = true,
                    Err(_) => return Err(unresolvable()),
                }
            }
            let (ancestor, base) = found.ok_or("path has no resolvable ancestor")?;
            // Only a regular file: a symlink to a file, in that position, is
            // refused like any other unresolvable component.
            if below_a_file
                && !ancestor
                    .symlink_metadata()
                    .map(|m| m.file_type().is_file())
                    .unwrap_or(false)
            {
                return Err(unresolvable());
            }
            let tail = joined.strip_prefix(ancestor).unwrap_or(&joined);
            let mut resolved = base;
            for component in tail.components() {
                match component {
                    Component::Normal(name) => resolved.push(name),
                    Component::CurDir => {}
                    _ => {
                        return Err(format!(
                            "path does not resolve: {} (`..` below a missing directory)",
                            joined.display()
                        ))
                    }
                }
            }
            resolved
        }
    };

    if !resolved.starts_with(&cwd_canonical) {
        return Err(format!(
            "path escapes cwd (resolved: {}, cwd: {})",
            resolved.display(),
            cwd_canonical.display()
        ));
    }

    Ok(resolved)
}

/// `full`, resolved by `safe_repo_path`, for a write. That resolves a symlink
/// that leads somewhere real, so the path is only still a symlink when it
/// dangles (or loops). Writing through it would create its target, wherever
/// that is, including outside the repo.
pub(crate) fn writable(full: PathBuf, path: &str) -> Result<PathBuf, String> {
    if full.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
        return Err(format!(
            "refusing to write through a symlink that does not resolve: {path}"
        ));
    }
    Ok(full)
}

/// `safe_repo_path` for a path that git handles by its name: its last component
/// may be a symlink, whatever it leads to, since git never follows it. Only its
/// folder has to stay inside `cwd`.
pub(crate) fn safe_repo_entry(cwd: &str, rel_path: &str) -> Result<(), String> {
    let rel = Path::new(rel_path);
    let parent = rel.parent().and_then(|p| p.to_str()).unwrap_or("");
    match rel.file_name() {
        Some(_) => safe_repo_path(cwd, if parent.is_empty() { "." } else { parent }).map(|_| ()),
        // Empty, `..`, or the root.
        None => Err(format!("not a file of the repository: {}", rel_path)),
    }
}

/// Whether `rel_path`, or a folder on the way to it below `cwd`, is a symlink.
pub(crate) fn crosses_symlink(cwd: &str, rel_path: &str) -> bool {
    let mut at = PathBuf::from(cwd);
    Path::new(rel_path).components().any(|c| {
        at.push(c);
        at.symlink_metadata()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
    })
}

/// `true` when `path` failed to canonicalize because a component on the way is
/// not a directory (ENOTDIR), as seen without following a final symlink.
fn is_not_dir(path: &Path, canonicalize_err: &std::io::Error) -> bool {
    canonicalize_err.kind() == std::io::ErrorKind::NotADirectory
        && matches!(path.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotADirectory)
}

/// `true` when `path` failed to canonicalize only because nothing exists
/// there: not a dangling or looping symlink, not an unreadable directory.
fn is_absent(path: &Path, canonicalize_err: &std::io::Error) -> bool {
    canonicalize_err.kind() == std::io::ErrorKind::NotFound
        && matches!(path.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

static GIT: GitChoice = GitChoice::new();

/// How long a chosen git has to say its version.
const GIT_WAIT: Duration = Duration::from_secs(5);

/// How long git commands wait for a check in progress, counted from its start.
/// At launch the first ones start with it, and the default git may be missing.
const GIT_GRACE: Duration = Duration::from_secs(1);

/// The git every command runs.
struct GitChoice {
    /// Empty: the default one.
    path: Mutex<String>,
    /// When commands stop waiting for the check in progress, if there is one.
    checking: Mutex<Option<Instant>>,
    checked: Condvar,
    /// Held during a check, so that the last choice wins.
    choosing: Mutex<()>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl GitChoice {
    const fn new() -> Self {
        Self {
            path: Mutex::new(String::new()),
            checking: Mutex::new(None),
            checked: Condvar::new(),
            choosing: Mutex::new(()),
        }
    }

    fn current(&self) -> String {
        let mut checking = locked(&self.checking);
        while let Some(left) =
            checking.and_then(|until| until.checked_duration_since(Instant::now()))
        {
            checking = self
                .checked
                .wait_timeout(checking, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        drop(checking);
        match locked(&self.path).as_str() {
            "" => "git".to_string(),
            path => path.to_string(),
        }
    }

    fn choose(&self, path: &str, wait: Duration, grace: Duration) -> Result<(), String> {
        let _one_at_a_time = locked(&self.choosing);
        let path = match path.trim() {
            "git" => "",
            path => path,
        };
        if path.is_empty() || path == *locked(&self.path) {
            *locked(&self.path) = path.to_string();
            return Ok(());
        }
        *locked(&self.checking) = Some(Instant::now() + grace);
        // On its own thread: a dead network disk may never answer.
        let (tx, rx) = mpsc::channel();
        let asked = path.to_string();
        std::thread::spawn(move || tx.send(check_git(&asked, wait)));
        let answer = rx
            .recv_timeout(wait + Duration::from_secs(1))
            .unwrap_or_else(|_| Err("it did not answer in time".to_string()));
        *locked(&self.path) = if answer.is_ok() { path } else { "" }.to_string();
        *locked(&self.checking) = None;
        self.checked.notify_all();
        answer
    }
}

/// Uses the git the user chose in Settings, or the default one for an empty
/// path. The webview gives the path, so it may not name any program: only a
/// file called `git` that answers as git does. Anything else is refused with
/// the reason, and the default git is used. During the check, commands wait
/// `GIT_GRACE` at most, then run the git they ran before.
pub(crate) fn choose_git(path: &str) -> Result<(), String> {
    GIT.choose(path, GIT_WAIT, GIT_GRACE)
}

/// Whether `path` is a git: by its name before anything runs, then by what it
/// answers. Not resolved first: a package manager's link, or a wrapper, is
/// what the user means.
fn check_git(path: &str, wait: Duration) -> Result<(), String> {
    let file = Path::new(path);
    if !file.is_absolute() {
        return Err("it is not a full path".to_string());
    }
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let named_git = ["git", "git.exe"]
        .iter()
        .any(|git| *git == name || (cfg!(windows) && name.eq_ignore_ascii_case(git)));
    if !named_git {
        return Err("the program is not named git".to_string());
    }
    if !file.is_file() {
        return Err("there is no file there".to_string());
    }
    let mut child = hidden_cmd(path)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("it could not be run: {e}"))?;
    let out = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut said = Vec::new();
        if let Some(out) = out {
            let _ = out.take(256).read_to_end(&mut said);
        }
        tx.send(said)
    });
    let said = rx.recv_timeout(wait);
    let _ = child.kill();
    let _ = child.wait();
    match said {
        Ok(said) if said.starts_with(b"git version ") => Ok(()),
        Ok(_) => Err("it does not answer as git does".to_string()),
        Err(_) => Err("it did not answer in time".to_string()),
    }
}

pub(crate) fn git_binary() -> String {
    GIT.current()
}

/// Environment variables an AppImage's `AppRun` rewrites to point at the
/// bundle's own libraries. Any external process we spawn (`curl`, `gh`,
/// `git`…) inherits them and then loads ABI-incompatible bundled libs — e.g.
/// the system `curl` crashing at TLS init and emitting an empty body, which
/// surfaced as the OAuth "Failed to parse device-code response: EOF" failure
/// in the released Linux AppImage (GitHub issue #48). We undo the pollution
/// for child processes so they pick up the *system* libraries.
const APPIMAGE_POLLUTED_VARS: &[&str] = &[
    "LD_LIBRARY_PATH",
    "LD_PRELOAD",
    "GTK_PATH",
    "GIO_MODULE_DIR",
    "GSETTINGS_SCHEMA_DIR",
    "GDK_PIXBUF_MODULE_FILE",
    "GDK_PIXBUF_MODULEDIR",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_PATH",
    "QT_PLUGIN_PATH",
    "PYTHONPATH",
    "PYTHONHOME",
    "PERLLIB",
];

/// One fix to apply to a spawned child's environment.
#[derive(Debug, PartialEq, Eq)]
enum EnvFix {
    /// Restore the value `AppRun` saved (in `<VAR>_ORIG`) before overriding it.
    Restore(String),
    /// No saved original — drop the override so the system default applies.
    Remove,
}

/// Compute the environment fixes needed so a spawned process uses *system*
/// libraries instead of the AppImage's bundled ones.
///
/// `get` is the environment lookup (injected for testability). Returns no
/// fixes when not running inside an AppImage: on a normal install
/// `LD_LIBRARY_PATH` and friends may be set intentionally and must be left
/// untouched. AppImage's `AppRun` always exports `APPDIR`; `APPIMAGE` points at
/// the `.AppImage` file — either marks the bundled runtime.
fn appimage_env_fixes(get: &dyn Fn(&str) -> Option<String>) -> Vec<(&'static str, EnvFix)> {
    if get("APPDIR").is_none() && get("APPIMAGE").is_none() {
        return Vec::new();
    }
    let mut fixes = Vec::new();
    for &var in APPIMAGE_POLLUTED_VARS {
        match get(&format!("{var}_ORIG")) {
            Some(orig) => fixes.push((var, EnvFix::Restore(orig))),
            None if get(var).is_some() => fixes.push((var, EnvFix::Remove)),
            None => {}
        }
    }
    fixes
}

/// Real-environment lookup for the AppImage fix computations. Passed as a
/// `&dyn Fn` so tests can inject a fixed map (see `lookup` in the test module)
/// instead of touching the process environment.
fn env_get(k: &str) -> Option<String> {
    std::env::var(k).ok()
}

/// Search-path variables AppImage's `AppRun` prepends with `$APPDIR/...`
/// entries. Distinct from `APPIMAGE_POLLUTED_VARS` (library loading): these
/// steer *which binary* an opener resolves (`PATH`) and *where* it looks up the
/// default-handler / mime association (`XDG_DATA_DIRS`, `XDG_CONFIG_DIRS`). Left
/// polluted, a spawned `xdg-open` can resolve a bundled helper or miss the
/// system browser association, then exit 0 without opening anything — the
/// silent failure in the released AppImage (GitHub issue #52, follow-up to #48).
///
/// `allow(dead_code)` off Linux: the only callers live in
/// `#[cfg(target_os = "linux")]` opener code, so this whole helper chain is
/// (legitimately) unused on the macOS/Windows release builds.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const APPIMAGE_SEARCH_PATH_VARS: &[&str] = &["PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"];

/// True when `entry` is `appdir` itself or lives beneath it.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn path_entry_under(entry: &str, appdir: &str) -> bool {
    entry == appdir || entry.starts_with(&format!("{appdir}/"))
}

/// Compute search-path fixes so a spawned opener resolves *system* binaries and
/// mime associations instead of the AppImage's bundled ones. For each variable
/// every `:`-separated entry under `$APPDIR` is dropped, host entries kept in
/// order. Returns the cleaned value to set; a variable is skipped when nothing
/// changed or when stripping would empty it (never hand a child an empty
/// `PATH`). No fixes outside an AppImage — `AppRun` always exports `APPDIR`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn appimage_path_fixes(get: &dyn Fn(&str) -> Option<String>) -> Vec<(&'static str, String)> {
    let Some(appdir) = get("APPDIR").filter(|d| !d.is_empty()) else {
        return Vec::new();
    };
    let mut fixes = Vec::new();
    for &var in APPIMAGE_SEARCH_PATH_VARS {
        let Some(value) = get(var) else { continue };
        let cleaned = value
            .split(':')
            .filter(|e| !e.is_empty() && !path_entry_under(e, &appdir))
            .collect::<Vec<_>>()
            .join(":");
        if cleaned != value && !cleaned.is_empty() {
            fixes.push((var, cleaned));
        }
    }
    fixes
}

/// Apply AppImage search-path de-pollution to a command. No-op outside an
/// AppImage. Pairs with `hidden_cmd`'s library-path de-pollution; kept separate
/// and opt-in because we only want to override binary/mime resolution for the
/// URL openers (issue #52), not for every spawned process.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn sanitize_appimage_search_paths(cmd: &mut std::process::Command) {
    for (var, value) in appimage_path_fixes(&env_get) {
        cmd.env(var, value);
    }
}

/// Builds a `Command` for any binary with CREATE_NO_WINDOW on Windows.
/// Prevents black CMD console windows from flashing when spawning child processes.
///
/// On macOS the app launched from Finder/Dock inherits a minimal PATH
/// (/usr/bin:/bin:/usr/sbin:/sbin) that does not include Homebrew.
/// We extend PATH with the common Homebrew prefixes so that tools like
/// `gh`, `git` (custom path), `claude`, `codex`, etc. are resolvable.
/// Canonical macOS PATH enrichment, shared by every subprocess spawner so they
/// resolve tools from the same set of prefixes. The app launched from
/// Finder/Dock inherits a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin) that
/// excludes Homebrew/MacPorts, so we append the common package-manager prefixes
/// not already present. Returns `None` when nothing needs adding.
///
/// Single source of truth for `hidden_cmd` (above) and the integrated terminal
/// (`commands::terminal`) — keep both on this helper so the prefix list can
/// never drift between them.
#[cfg(target_os = "macos")]
pub(crate) fn macos_enriched_path() -> Option<String> {
    let current_path = std::env::var("PATH").unwrap_or_default();
    let extras = [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/local/sbin",
        "/opt/local/bin",
    ];
    let mut enriched = current_path.clone();
    let mut added = false;
    for extra in extras {
        if !current_path.split(':').any(|p| p == extra) {
            enriched.push(':');
            enriched.push_str(extra);
            added = true;
        }
    }
    if added {
        Some(enriched)
    } else {
        None
    }
}

pub(crate) fn hidden_cmd(bin: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(bin);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(crate::types::CREATE_NO_WINDOW);
    #[cfg(target_os = "macos")]
    if let Some(enriched) = macos_enriched_path() {
        cmd.env("PATH", enriched);
    }
    // Undo AppImage library-path pollution so the spawned binary loads system
    // libs, not the bundle's. No-op unless we're running inside an AppImage
    // (gated by APPDIR/APPIMAGE), so it's safe to run on every platform. See
    // `appimage_env_fixes` — this is the fix for the Linux OAuth failure in
    // GitHub issue #48.
    for (var, fix) in appimage_env_fixes(&env_get) {
        match fix {
            EnvFix::Restore(value) => {
                cmd.env(var, value);
            }
            EnvFix::Remove => {
                cmd.env_remove(var);
            }
        }
    }
    // Defensive: propagate auth tokens explicitly to every subprocess so
    // `gh`/`glab` (and any other CLI that respects these env vars) bypasses
    // the macOS keychain helper, which hangs ≥30s when called from a signed
    // Tauri app due to per-binary ACL trust differences vs the user's
    // terminal. Shell-env preload in `shell_env.rs` populates `GH_TOKEN` and
    // `GITLAB_TOKEN` at app startup (#149 for the glab case — `glab auth
    // login --use-keyring` hits the same ACL mismatch as `gh`). `Command::new`
    // already inherits the parent env by default, but explicit propagation
    // makes it survive any future `env_clear()` or tokio-runtime peculiarity.
    if let Ok(tok) = std::env::var("GH_TOKEN") {
        cmd.env("GH_TOKEN", tok);
    }
    if let Ok(tok) = std::env::var("GITHUB_TOKEN") {
        cmd.env("GITHUB_TOKEN", tok);
    }
    if let Ok(tok) = std::env::var("GITLAB_TOKEN") {
        cmd.env("GITLAB_TOKEN", tok);
    }
    if let Ok(tok) = std::env::var("GITLAB_ACCESS_TOKEN") {
        cmd.env("GITLAB_ACCESS_TOKEN", tok);
    }
    cmd
}

/// Builds a `Command` for the configured Git binary (no console window on Windows).
pub(crate) fn git_cmd() -> std::process::Command {
    hidden_cmd(&git_binary())
}

/// `git_cmd` for a command that changes the files, folders or submodules named
/// by the interface: git would read `*`, `[id]` or `:(top)` in a name as a
/// pattern and act on the neighbours too. Names still count from the current
/// folder, and a folder still stands for what it holds (`.` included).
pub(crate) fn git_literal_cmd() -> std::process::Command {
    let mut cmd = git_cmd();
    cmd.arg("--literal-pathspecs");
    cmd
}

/// Global options (before the subcommand) for a git call whose patch output
/// GitWand parses. Names print literally, never C-quoted with octal escapes,
/// and the headers keep the `a/` `b/` prefixes the parser expects whatever
/// `diff.noprefix`, `diff.mnemonicPrefix` or `diff.srcPrefix` /
/// `diff.dstPrefix` say (a `-c` here outranks every config file).
///
/// The prefixes are pinned as config, not with `--src-prefix` /
/// `--dst-prefix`: `git stash show -p --src-prefix=a/` prints no prefix at
/// all (git 2.54). Older gits ignore the `srcPrefix` keys they do not know.
pub(crate) const PATCH_CONFIG: [&str; 12] = [
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicPrefix=false",
    "-c",
    "diff.srcPrefix=a/",
    "-c",
    "diff.dstPrefix=b/",
    // A submodule bump stays one `-Subproject commit` / `+Subproject commit`
    // section (`log` / `diff` would print a summary or inline its files).
    "-c",
    "diff.submodule=short",
];

/// Diff options for a git call whose patch output GitWand parses: no colour
/// codes (`color.ui=always`), no external diff tool (`diff.external`).
pub(crate) const PATCH_FLAGS: [&str; 2] = ["--no-color", "--no-ext-diff"];

/// Repo config that changes how git prints a patch; tests set all of it and
/// check that a command's result does not change. `log.showSignature` and
/// `log.diffMerges` only matter to `git show`/`log`.
#[cfg(test)]
pub(crate) const HOSTILE_PATCH_CONFIG: [(&str, &str); 13] = [
    ("diff.noprefix", "true"),
    ("diff.mnemonicPrefix", "true"),
    ("diff.srcPrefix", "SRC/"),
    ("diff.dstPrefix", "DST/"),
    ("color.ui", "always"),
    ("color.diff", "always"),
    ("core.quotePath", "true"),
    ("diff.external", "echo EXTERNAL"),
    ("log.showSignature", "true"),
    ("log.diffMerges", "combined"),
    ("log.showRoot", "false"),
    ("diff.submodule", "log"),
    ("stash.showIncludeUntracked", "false"),
];

/// Run `cmd` with a deadline, killing it if it doesn't finish in time.
///
/// Unlike `Command::output()`, this never blocks the caller for longer than
/// `timeout`: on expiry the child is killed and reaped, and `Err` is returned
/// with `ErrorKind::TimedOut`. Generalizes the deadline-poll pattern already
/// used by `try_open_linux` (`commands/ops.rs`).
///
/// stdin is forced to `Stdio::null()` so a child that unexpectedly reads
/// stdin (interactive auth re-prompt, pager, TTY probe) never hangs waiting
/// on input the caller has no way to supply.
pub(crate) fn output_with_timeout(
    cmd: std::process::Command,
    timeout: std::time::Duration,
) -> std::io::Result<std::process::Output> {
    output_with_timeout_input(cmd, timeout, None)
}

/// [`output_with_timeout`] with `input` written to the child's stdin (on its
/// own thread, so a child that prints before draining stdin cannot deadlock
/// against a full stdout pipe). `None` keeps stdin closed.
pub(crate) fn output_with_timeout_input(
    mut cmd: std::process::Command,
    timeout: std::time::Duration,
    input: Option<String>,
) -> std::io::Result<std::process::Output> {
    use std::io::{Read, Write};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        // A child that exits without reading closes the pipe: its exit status
        // is the answer, not this write's error.
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let mut stdout_pipe = child.stdout.take().expect("stdout was piped");
    let mut stderr_pipe = child.stderr.take().expect("stderr was piped");

    let stdout_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait()? {
            Some(status) => {
                let stdout = stdout_thread.join().unwrap_or_default();
                let stderr = stderr_thread.join().unwrap_or_default();
                return Ok(std::process::Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait(); // reap — avoid a zombie
                                      // Do NOT join the reader threads here: a child that spawned a
                                      // grandchild holding the pipe open would never hit EOF, and
                                      // joining would defeat the entire point of the timeout. They
                                      // exit on their own at EOF; just drop the handles.
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("timed out after {}s", timeout.as_secs()),
                ));
            }
            None => std::thread::sleep(Duration::from_millis(25)),
        }
    }
}

/// Resolve the repo's mainline branch name for commands that need a "main"
/// reference point (ahead/behind counts, "merged into main" checks, top-author
/// stats per branch). Shared by `commands::ops` and `commands::read` so the
/// fallback chain lives in exactly one place (#136).
///
/// Tried in order, each verified with `git rev-parse --verify <name>` before
/// being accepted:
/// 1. `configured` — the user's Settings > Git > Default Branch, if non-empty.
/// 2. The remote's default branch, via `origin/HEAD`'s symref (handles a
///    mainline like `develop`/`trunk` that isn't named `main`/`master` but
///    that the remote already points at).
/// 3. `main`, `master`, `origin/main`, `origin/master`.
/// 4. The current branch (`rev-parse --abbrev-ref HEAD`) — this always
///    resolves in a non-empty repo, so it replaces the old hardcoded `"main"`
///    literal that caused `fatal: failed to find 'main'` (#136) whenever none
///    of the above candidates existed.
pub(crate) fn resolve_default_branch(cwd: &str, configured: Option<&str>) -> String {
    if let Some(name) = resolve_default_branch_strict(cwd, configured) {
        return name;
    }

    if let Ok(output) = git_cmd()
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(cwd)
        .output()
    {
        if output.status.success() {
            let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !name.is_empty() && name != "HEAD" && !name.starts_with('-') {
                return name;
            }
        }
    }

    "main".to_string()
}

/// Steps 1-3 of [`resolve_default_branch`] only: the configured branch, the
/// remote's default branch, then `main`/`master`/`origin/main`/`origin/master`.
/// Never falls back to the current branch, so `None` means "this repo has no
/// identifiable trunk" (the stacked-branches feature needs that distinction).
pub(crate) fn resolve_default_branch_strict(cwd: &str, configured: Option<&str>) -> Option<String> {
    let verify = |name: &str| -> bool {
        !name.starts_with('-')
            && git_cmd()
                .args(["rev-parse", "--verify", name])
                .current_dir(cwd)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
    };

    if let Some(name) = configured {
        let name = name.trim();
        if !name.is_empty() && verify(name) {
            return Some(name.to_string());
        }
    }

    if let Ok(output) = git_cmd()
        .args(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .current_dir(cwd)
        .output()
    {
        if output.status.success() {
            // e.g. "origin/main" -> "main"
            let short = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if let Some((_, name)) = short.split_once('/') {
                if !name.is_empty() && verify(name) {
                    return Some(name.to_string());
                }
            }
        }
    }

    ["main", "master", "origin/main", "origin/master"]
        .into_iter()
        .find(|name| verify(name))
        .map(str::to_string)
}

/// Returns the list of files that differ between two revs (names only).
/// Shared between `commands::read::preview_merge` and the rebase preview in
/// `commands::ops::*`.
pub(crate) fn git_changed_files(
    git: &str,
    cwd: &str,
    base: &str,
    rev: &str,
) -> Result<Vec<String>, String> {
    let out = hidden_cmd(git)
        .args(["diff", "--name-only", "-z", base, rev])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("diff --name-only failed: {}", e))?;

    Ok(String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect())
}

static GIT_DIR_CACHE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();

/// Resolve the `.git` directory for a given cwd, with caching (P2.3).
/// Handles worktrees (where `.git` is a file pointing elsewhere) via the
/// authoritative `git rev-parse --git-dir`.
pub(crate) fn resolve_git_dir(cwd: &str) -> Result<PathBuf, String> {
    let cache = GIT_DIR_CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    if let Some(cached) = cache.lock().unwrap().get(cwd) {
        return Ok(cached.clone());
    }

    let out = git_cmd()
        .args(["rev-parse", "--git-dir"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("rev-parse --git-dir failed: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "rev-parse --git-dir failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let rel = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let path = if rel.starts_with('/') || (rel.len() > 2 && rel.chars().nth(1) == Some(':')) {
        PathBuf::from(&rel)
    } else {
        Path::new(cwd).join(&rel)
    };

    cache.lock().unwrap().insert(cwd.to_string(), path.clone());
    Ok(path)
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn timeout_with_input_feeds_stdin() {
        let out = output_with_timeout_input(
            std::process::Command::new("cat"),
            std::time::Duration::from_secs(5),
            Some("x".repeat(200_000)),
        )
        .unwrap();
        assert_eq!(out.stdout.len(), 200_000);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_with_input_kills_a_hung_child() {
        let mut cmd = std::process::Command::new("sleep");
        cmd.arg("5");
        let err = output_with_timeout_input(
            cmd,
            std::time::Duration::from_millis(100),
            Some("ignored".to_string()),
        )
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    }

    use super::*;
    use std::collections::HashMap;

    /// Build an env-lookup closure backed by a fixed map (no global state).
    fn lookup<'a>(map: &'a HashMap<&'a str, &'a str>) -> impl Fn(&str) -> Option<String> + 'a {
        move |k: &str| map.get(k).map(|s| s.to_string())
    }

    // ── resolve_default_branch (#136) ──────────────────────────────────────

    mod resolve_default_branch_tests {
        use super::super::resolve_default_branch;
        use std::path::PathBuf;
        use std::process::Command;
        use std::sync::atomic::{AtomicU64, Ordering};

        static COUNTER: AtomicU64 = AtomicU64::new(0);

        struct TempRepo {
            path: PathBuf,
        }
        impl Drop for TempRepo {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.path);
            }
        }
        impl TempRepo {
            /// A fresh repo whose only branch is `trunk` — neither `main` nor
            /// `master` exist, and there is no remote.
            fn new_trunk() -> Self {
                let n = COUNTER.fetch_add(1, Ordering::SeqCst);
                let pid = std::process::id();
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos();
                let dir = std::env::temp_dir().join(format!(
                    "gitwand-resolve-default-branch-test-{}-{}-{}",
                    pid, n, nanos
                ));
                std::fs::create_dir_all(&dir).unwrap();
                let repo = TempRepo { path: dir };
                repo.git_ok(&["init", "-q", "-b", "trunk"]);
                repo.git_ok(&["config", "user.name", "Test"]);
                repo.git_ok(&["config", "user.email", "test@example.com"]);
                repo.git_ok(&["config", "commit.gpgsign", "false"]);
                repo.write("README.md", "hello\n");
                repo.git_ok(&["add", "-A"]);
                repo.git_ok(&["commit", "-q", "-m", "init"]);
                repo
            }
            fn cwd(&self) -> String {
                self.path.to_str().unwrap().to_string()
            }
            fn write(&self, rel: &str, content: &str) {
                std::fs::write(self.path.join(rel), content).unwrap();
            }
            fn git(&self, args: &[&str]) -> std::process::Output {
                Command::new(crate::git::cmd::git_binary())
                    .args(args)
                    .current_dir(&self.path)
                    .output()
                    .unwrap_or_else(|e| panic!("git {:?} spawn: {}", args, e))
            }
            fn git_ok(&self, args: &[&str]) {
                let out = self.git(args);
                assert!(
                    out.status.success(),
                    "git {:?} failed: {}",
                    args,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
        }

        #[test]
        fn falls_back_to_current_branch_when_nothing_matches() {
            // No "main"/"master", no remote, no configured setting — must
            // resolve to the actual current branch ("trunk"), never the
            // hardcoded literal "main" (#136: this used to make the
            // subsequent `git branch --format=...%(ahead-behind:main)`
            // fail with "fatal: failed to find 'main'").
            let repo = TempRepo::new_trunk();
            assert_eq!(resolve_default_branch(&repo.cwd(), None), "trunk");
        }

        #[test]
        fn prefers_configured_branch_when_it_resolves() {
            // Even with "main" also present, an explicitly configured
            // default branch (Settings > Git > Default Branch) wins.
            let repo = TempRepo::new_trunk();
            repo.git_ok(&["branch", "main"]);
            assert_eq!(resolve_default_branch(&repo.cwd(), Some("trunk")), "trunk");
        }

        #[test]
        fn ignores_configured_branch_that_does_not_exist() {
            // A stale/mistyped setting must not be trusted blindly — fall
            // through to the rest of the chain (here: current branch).
            let repo = TempRepo::new_trunk();
            assert_eq!(
                resolve_default_branch(&repo.cwd(), Some("does-not-exist")),
                "trunk"
            );
        }

        #[test]
        fn prefers_main_over_current_branch_when_main_exists() {
            // Baseline: unchanged behavior when "main" is a real branch and
            // nothing is explicitly configured.
            let repo = TempRepo::new_trunk();
            repo.git_ok(&["branch", "main"]);
            assert_eq!(resolve_default_branch(&repo.cwd(), None), "main");
        }

        #[test]
        fn empty_configured_string_is_treated_as_unset() {
            let repo = TempRepo::new_trunk();
            assert_eq!(resolve_default_branch(&repo.cwd(), Some("  ")), "trunk");
        }
    }

    // ── safe_repo_path: paths that do not exist ────────────────────────────

    mod safe_repo_path_missing_tests {
        use super::super::safe_repo_path;
        use std::path::PathBuf;

        /// A canonical temp dir, removed on drop.
        struct Dir(PathBuf);
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        fn dir() -> Dir {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let p = std::env::temp_dir().join(format!(
                "gitwand-safe-repo-path-{}-{}",
                std::process::id(),
                nanos
            ));
            std::fs::create_dir_all(&p).unwrap();
            Dir(p.canonicalize().unwrap())
        }

        #[test]
        fn accepts_a_missing_file_under_missing_directories() {
            // A deleted file whose whole directory went with it.
            let d = dir();
            let cwd = d.0.to_str().unwrap();
            assert_eq!(
                safe_repo_path(cwd, "gone/deep/f.txt").unwrap(),
                d.0.join("gone/deep/f.txt")
            );
        }

        // Unix only: on Windows the canonical cwd is a verbatim `\\?\` path,
        // and `PathBuf::push` onto one folds `..` lexically, so the
        // "`..` below a missing directory" branch never fires there (the
        // folded path is still checked against cwd).
        #[cfg(unix)]
        #[test]
        fn refuses_dotdot_below_a_missing_directory() {
            let d = dir();
            let cwd = d.0.to_str().unwrap();
            for rel in ["gone/../../x", "gone/../x"] {
                let err = safe_repo_path(cwd, rel).unwrap_err();
                assert_eq!(
                    err,
                    format!(
                        "path does not resolve: {}/{} (`..` below a missing directory)",
                        cwd, rel
                    )
                );
            }
        }

        /// `<root>/repo` (the cwd) next to `<root>/out` (outside it).
        #[cfg(unix)]
        fn repo_and_outside() -> (Dir, String, PathBuf) {
            let d = dir();
            let repo = d.0.join("repo");
            let out = d.0.join("out");
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(&out).unwrap();
            let cwd = repo.to_str().unwrap().to_string();
            (d, cwd, out)
        }

        #[cfg(unix)]
        #[test]
        fn refuses_a_missing_tail_below_a_symlink_leading_outside() {
            let (_d, cwd, out) = repo_and_outside();
            std::os::unix::fs::symlink(&out, format!("{cwd}/linkdir")).unwrap();
            let err = safe_repo_path(&cwd, "linkdir/newfile").unwrap_err();
            assert!(err.starts_with("path escapes cwd"), "{err}");
        }

        /// `linkdir/..` is the parent of the symlink's TARGET, not the repo:
        /// folding `..` lexically would judge `linkdir/../secret` as the
        /// repo's own `secret`.
        #[cfg(unix)]
        #[test]
        fn refuses_dotdot_after_a_symlink_leading_outside() {
            let (d, cwd, out) = repo_and_outside();
            let sub = out.join("sub");
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(out.join("secret"), "s").unwrap();
            std::fs::write(format!("{cwd}/secret"), "in-repo").unwrap();
            std::os::unix::fs::symlink(&sub, format!("{cwd}/linkdir")).unwrap();
            let err = safe_repo_path(&cwd, "linkdir/../secret").unwrap_err();
            assert!(err.starts_with("path escapes cwd"), "{err}");
            let err = safe_repo_path(&cwd, "linkdir/../missing").unwrap_err();
            assert!(err.starts_with("path escapes cwd"), "{err}");
            drop(d);
        }

        #[cfg(unix)]
        #[test]
        fn refuses_paths_below_a_dangling_or_looping_symlink() {
            let (_d, cwd, out) = repo_and_outside();
            std::os::unix::fs::symlink(out.join("nope"), format!("{cwd}/dangling")).unwrap();
            std::os::unix::fs::symlink(format!("{cwd}/loop"), format!("{cwd}/loop")).unwrap();
            for rel in ["dangling/x", "dangling/a/b", "loop/x"] {
                let err = safe_repo_path(&cwd, rel).unwrap_err();
                assert!(err.starts_with("path does not resolve"), "{rel}: {err}");
            }
        }

        #[cfg(unix)]
        #[test]
        fn refuses_paths_below_an_unreadable_symlink() {
            use std::os::unix::fs::PermissionsExt;
            let (_d, cwd, out) = repo_and_outside();
            let locked = out.join("locked");
            std::fs::create_dir_all(locked.join("inner")).unwrap();
            std::os::unix::fs::symlink(locked.join("inner"), format!("{cwd}/lockedlink")).unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
            let res = safe_repo_path(&cwd, "lockedlink/x");
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            let err = res.unwrap_err();
            assert!(err.starts_with("path does not resolve"), "{err}");
        }

        /// A deleted `secret/x` whose folder was later replaced by a regular
        /// file named `secret`: resolving fails with ENOTDIR, not ENOENT, and
        /// the path is still just a missing file inside the repo.
        #[cfg(unix)]
        #[test]
        fn accepts_a_missing_path_below_a_regular_file() {
            let (_d, cwd, _out) = repo_and_outside();
            std::fs::write(format!("{cwd}/secret"), "now a file").unwrap();
            for rel in ["secret/x", "secret/a/b"] {
                assert_eq!(
                    safe_repo_path(&cwd, rel).unwrap(),
                    PathBuf::from(format!("{cwd}/{rel}")),
                    "{rel}"
                );
            }
        }

        /// The ENOTDIR allowance is for a regular file only: a symlink to a
        /// file (inside or outside the repo) in that position is refused.
        #[cfg(unix)]
        #[test]
        fn refuses_a_missing_path_below_a_symlink_to_a_file() {
            let (_d, cwd, out) = repo_and_outside();
            std::fs::write(out.join("f"), "out").unwrap();
            std::fs::write(format!("{cwd}/f"), "in").unwrap();
            std::os::unix::fs::symlink(out.join("f"), format!("{cwd}/outlink")).unwrap();
            std::os::unix::fs::symlink(format!("{cwd}/f"), format!("{cwd}/inlink")).unwrap();
            for rel in ["outlink/x", "inlink/x"] {
                assert!(safe_repo_path(&cwd, rel).is_err(), "{rel}");
            }
        }

        /// A dangling symlink as the LAST component is not followed: a
        /// tracked symlink whose target is missing must still be diffable.
        /// (`write_file` refuses to write through one on its own.)
        #[cfg(unix)]
        #[test]
        fn accepts_a_dangling_leaf_symlink_as_itself() {
            let (_d, cwd, out) = repo_and_outside();
            std::os::unix::fs::symlink(out.join("nope"), format!("{cwd}/leaf")).unwrap();
            assert_eq!(
                safe_repo_path(&cwd, "leaf").unwrap(),
                PathBuf::from(format!("{cwd}/leaf"))
            );
        }

        #[test]
        fn refuses_a_missing_path_outside_cwd() {
            let d = dir();
            let cwd = d.0.to_str().unwrap();
            let err = safe_repo_path(cwd, "../no-such-dir/x").unwrap_err();
            assert!(err.starts_with("path escapes cwd"), "{err}");
            let err = safe_repo_path(cwd, "/no-such-dir/x").unwrap_err();
            assert!(err.starts_with("path escapes cwd"), "{err}");
        }
    }

    #[test]
    fn appimage_env_fixes_left_alone_outside_appimage() {
        // No APPDIR/APPIMAGE → a legitimately-set LD_LIBRARY_PATH is untouched.
        let env: HashMap<&str, &str> = [("LD_LIBRARY_PATH", "/usr/lib/x86_64-linux-gnu")]
            .into_iter()
            .collect();
        assert!(appimage_env_fixes(&lookup(&env)).is_empty());
    }

    #[test]
    fn appimage_env_fixes_removes_polluted_var_without_orig() {
        // Inside an AppImage, a bundled LD_LIBRARY_PATH with no saved original
        // is dropped so the child falls back to the system default.
        let env: HashMap<&str, &str> = [
            ("APPDIR", "/tmp/.mount_app"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_app/usr/lib"),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            appimage_env_fixes(&lookup(&env)),
            vec![("LD_LIBRARY_PATH", EnvFix::Remove)]
        );
    }

    #[test]
    fn appimage_env_fixes_restores_apprun_saved_original() {
        // AppRun stashes the pre-override value in <VAR>_ORIG; restore it.
        let env: HashMap<&str, &str> = [
            ("APPIMAGE", "/home/u/GitWand.AppImage"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_app/usr/lib"),
            ("LD_LIBRARY_PATH_ORIG", "/usr/lib:/usr/local/lib"),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            appimage_env_fixes(&lookup(&env)),
            vec![(
                "LD_LIBRARY_PATH",
                EnvFix::Restore("/usr/lib:/usr/local/lib".to_string())
            )]
        );
    }

    #[test]
    fn appimage_path_fixes_noop_outside_appimage() {
        // No APPDIR → a legitimately-set PATH is left untouched.
        let env: HashMap<&str, &str> = [("PATH", "/usr/bin:/bin")].into_iter().collect();
        assert!(appimage_path_fixes(&lookup(&env)).is_empty());
    }

    #[test]
    fn appimage_path_fixes_strips_appdir_entries() {
        // Inside an AppImage, $APPDIR entries are dropped so the opener resolves
        // system binaries and the system mime/browser association.
        let env: HashMap<&str, &str> = [
            ("APPDIR", "/tmp/.mount_app"),
            ("PATH", "/tmp/.mount_app/usr/bin:/usr/bin:/bin"),
            ("XDG_DATA_DIRS", "/tmp/.mount_app/usr/share:/usr/share"),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            appimage_path_fixes(&lookup(&env)),
            vec![
                ("PATH", "/usr/bin:/bin".to_string()),
                ("XDG_DATA_DIRS", "/usr/share".to_string()),
            ]
        );
    }

    #[test]
    fn appimage_path_fixes_leaves_clean_path_alone() {
        // Inside an AppImage but a host-only PATH → nothing to strip.
        let env: HashMap<&str, &str> = [("APPDIR", "/tmp/.mount_app"), ("PATH", "/usr/bin:/bin")]
            .into_iter()
            .collect();
        assert!(appimage_path_fixes(&lookup(&env)).is_empty());
    }

    // ── output_with_timeout (#149) ─────────────────────────────────────────
    //
    // Real subprocesses per AGENTS.md § Testing — gated #[cfg(unix)] since
    // they rely on `sleep`, `false`, `head`, `/dev/zero` (CI's Rust matrix is
    // Linux/macOS, per .github/workflows/ci.yml).

    #[cfg(unix)]
    mod output_with_timeout_tests {
        use super::super::output_with_timeout;
        use std::io::ErrorKind;
        use std::process::Command;
        use std::time::{Duration, Instant};

        #[test]
        fn returns_output_for_a_fast_command() {
            let mut cmd = Command::new("echo");
            cmd.arg("hi");
            let out = output_with_timeout(cmd, Duration::from_secs(5)).unwrap();
            assert!(out.status.success());
            assert_eq!(out.stdout, b"hi\n");
        }

        #[test]
        fn kills_and_errors_when_the_command_exceeds_the_timeout() {
            let mut cmd = Command::new("sleep");
            cmd.arg("30");
            let start = Instant::now();
            let err = output_with_timeout(cmd, Duration::from_millis(300)).unwrap_err();
            // This is the actual regression assertion for #149: the call
            // returns promptly instead of blocking for the child's full
            // lifetime.
            assert!(start.elapsed() < Duration::from_secs(5));
            assert_eq!(err.kind(), ErrorKind::TimedOut);
            assert!(err.to_string().contains("timed out"));
        }

        #[test]
        fn captures_large_stdout_without_deadlocking() {
            // Guards the pipe-buffer deadlock: without dedicated drain
            // threads, a child writing more than the OS pipe buffer (~64 KB)
            // blocks on write() forever and this test hangs until the
            // timeout, then fails.
            let mut cmd = Command::new("head");
            cmd.args(["-c", "2000000", "/dev/zero"]);
            let out = output_with_timeout(cmd, Duration::from_secs(10)).unwrap();
            assert_eq!(out.stdout.len(), 2_000_000);
        }

        #[test]
        fn propagates_nonzero_exit_status() {
            let cmd = Command::new("false");
            let out = output_with_timeout(cmd, Duration::from_secs(5)).unwrap();
            assert!(!out.status.success());
        }

        #[test]
        fn spawn_failure_error_text_is_preserved() {
            let cmd = Command::new("gitwand-no-such-binary-149");
            let err = output_with_timeout(cmd, Duration::from_secs(5)).unwrap_err();
            assert!(
                err.kind() == ErrorKind::NotFound
                    || err.to_string().contains("No such file or directory"),
                "unexpected error: {}",
                err
            );
        }
    }

    #[test]
    fn appimage_path_fixes_never_empties_a_var() {
        // All entries under $APPDIR → skip rather than hand the child an empty
        // PATH (which would make it unable to resolve anything).
        let env: HashMap<&str, &str> = [
            ("APPDIR", "/tmp/.mount_app"),
            ("PATH", "/tmp/.mount_app/usr/bin:/tmp/.mount_app/bin"),
        ]
        .into_iter()
        .collect();
        assert!(appimage_path_fixes(&lookup(&env)).is_empty());
    }
}

#[cfg(all(test, unix))]
mod chosen_git_tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;
    use std::os::unix::fs::PermissionsExt;

    const WAIT: Duration = Duration::from_secs(10);

    fn using(path: &str) -> GitChoice {
        let git = GitChoice::new();
        *git.path.lock().unwrap() = path.to_string();
        git
    }

    fn program(dir: &Path, name: &str, script: &str) -> String {
        let file = dir.join(name);
        std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file.to_str().unwrap().to_string()
    }

    #[test]
    fn a_wrapper_named_git_is_used_as_it_is() {
        let repo = TempRepo::new();
        let dir = repo.sandbox.as_path();
        let wrapper = program(dir, "git", "exec git \"$@\"");
        let git = using("");
        git.choose(&format!("  {wrapper} "), WAIT, GIT_GRACE)
            .unwrap();
        assert_eq!(git.current(), wrapper);
        // A link named git, as package managers make.
        let link = dir.join("bin");
        std::fs::create_dir(&link).unwrap();
        let link = link.join("git");
        std::os::unix::fs::symlink(&wrapper, &link).unwrap();
        git.choose(link.to_str().unwrap(), WAIT, GIT_GRACE).unwrap();
        assert_eq!(git.current(), link.to_str().unwrap());
        for default in ["", "  ", "git"] {
            git.choose(default, WAIT, GIT_GRACE).unwrap();
            assert_eq!(git.current(), "git");
        }
    }

    #[test]
    fn anything_else_is_refused_with_the_reason_and_the_default_git_is_back() {
        let repo = TempRepo::new();
        let dir = repo.sandbox.as_path();
        let other = dir.join("other");
        std::fs::create_dir(&other).unwrap();
        let ran = dir.join("ran");
        let mark = format!("touch '{}'; echo git version 2", ran.display());
        std::fs::create_dir_all(dir.join("folder/git")).unwrap();
        for (path, why) in [
            ("/bin/sh".to_string(), "not named git"),
            (program(dir, "gitx", &mark), "not named git"),
            ("bin/git".to_string(), "not a full path"),
            (dir.join("none/git").display().to_string(), "no file"),
            (dir.join("folder/git").display().to_string(), "no file"),
            (
                program(&other, "git", "echo hello"),
                "does not answer as git",
            ),
        ] {
            let git = using("/before/git");
            let said = git.choose(&path, WAIT, GIT_GRACE).unwrap_err();
            assert!(said.contains(why), "{path}: {said}");
            assert_eq!(git.current(), "git", "{path}");
        }
        assert!(!ran.exists());
    }

    /// Runs `during` while `git` is asked about a program that says its
    /// version after `secs`.
    fn while_checked(git: &GitChoice, secs: &str, grace: Duration, during: impl FnOnce(&str)) {
        let repo = TempRepo::new();
        let dir = repo.sandbox.as_path();
        let asked = dir.join("asked");
        let script = format!(
            "touch '{}'; sleep {secs}; echo git version 2",
            asked.display()
        );
        let slow = program(dir, "git", &script);
        std::thread::scope(|s| {
            let choice = s.spawn(|| git.choose(&slow, Duration::from_secs(2), grace));
            while !asked.exists() && !choice.is_finished() {
                std::thread::sleep(Duration::from_millis(5));
            }
            during(&slow);
        });
    }

    #[test]
    fn a_check_without_an_answer_holds_up_no_git_command() {
        let git = using("/before/git");
        let grace = Duration::from_millis(200);
        while_checked(&git, "30", grace, |_| {
            let start = Instant::now();
            for _ in 0..20 {
                assert_eq!(git.current(), "/before/git");
            }
            // Together: the wait is counted from the start of the check.
            assert!(start.elapsed() < Duration::from_secs(1));
        });
        assert_eq!(git.current(), "git");
    }

    #[test]
    fn the_first_commands_run_the_git_being_checked() {
        let git = using("");
        while_checked(&git, "0.3", WAIT, |chosen| {
            assert_eq!(git.current(), chosen);
        });
    }

    #[test]
    fn one_that_never_answers_is_given_up_on() {
        let repo = TempRepo::new();
        let dir = repo.sandbox.as_path();
        let slow = program(dir, "git", "exec sleep 30");
        let git = using("");
        let start = std::time::Instant::now();
        let said = git
            .choose(&slow, Duration::from_millis(300), GIT_GRACE)
            .unwrap_err();
        assert!(said.contains("did not answer"), "{said}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
