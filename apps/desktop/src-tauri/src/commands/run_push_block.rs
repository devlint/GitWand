//! The push block of a background run (D1, rulings R1/R2/R17/R18), in two
//! layers put on every run turn's process:
//!
//! 1. The env layer: config entries through the environment only, in
//!    `GIT_CONFIG_PARAMETERS` (the env form of `git -c`), appended after any
//!    value GitWand inherited so ours come last and win. Any `git push` the run
//!    or its children start then fails before any network access. Commits,
//!    hooks and fetches are untouched, and nothing is written in the
//!    repository.
//! 2. The `git` shim: a directory GitWand writes under the temp directory
//!    (`gitwand-push-block-<uid>/<hash>/`: `git`, a POSIX `sh` script,
//!    `git.cmd` for cmd and PowerShell, and `params`, the block's own entries),
//!    prepended to the turn's `PATH`. It refuses `push` and `send-pack` after
//!    git's global options, and a `-c` / `--config-env` there (key cut as git
//!    does: at the first `=` for `-c`, the last for `--config-env`), a
//!    `git config` or a `git remote set-url` / `add` that names an alias, a URL
//!    rewrite (`insteadOf`, `pushInsteadOf`), a remote's `url` or `pushurl`,
//!    or an include (any case), and `git config -e` / `--edit` / `edit`. A
//!    `git config` naming such a key runs only as a plain read: its first
//!    argument is `--get`, `--get-all`, `--get-regexp`, `get`, `-l`, `--list`
//!    or `list`, and no other argument is an option. It runs any other command
//!    with the
//!    real git (an absolute path) after appending the block's entries to whatever
//!    `GIT_CONFIG_PARAMETERS` the shell has then; a shim that finds itself
//!    again more than 8 deep (a configured git that calls `git`) stops. QA found that Claude Code
//!    rebuilds `GIT_CONFIG_PARAMETERS` in its tool shells (and drops
//!    `GIT_CONFIG_GLOBAL` and the `GIT_CONFIG_COUNT` trio), while a directory
//!    prepended to `PATH` survives.
//!
//! - `url.gitwand-push-blocked:///.pushInsteadOf` = `""`: the empty prefix
//!   rewrites every push URL of a remote without an explicit `pushurl`, and
//!   every URL or path given to `git push`, to a transport that does not exist.
//! - For each remote with an explicit `pushurl`, `remote.<name>.pushurl` = `""`:
//!   an empty value clears the list (Git 2.46.0+), so the push falls back to
//!   the remote's `url`, which the rule above rewrites. An `insteadOf` rule is
//!   never used for a pushurl (it would also rewrite fetch URLs), and no
//!   pushurl value is ever added (git pushes to every value of the list).
//!
//! `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` are not used: an agent that drops
//! variables whose name contains `KEY` (Codex's default shell policy) would
//! keep the count alone, and every git command, commits included, would die.
//! For the same reason an inherited `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` /
//! `GIT_CONFIG_VALUE_n` trio is folded into `GIT_CONFIG_PARAMETERS` (ahead of
//! the inherited parameters and the block) and removed from the child.
//!
//! Known limits:
//! - `gh` or a forge API called directly;
//! - an agent that runs git by its absolute path, or edits `PATH`, skips the
//!   shim: then `git send-pack <url>`, the refused `-c` rules and `git config`
//!   or `git remote` writes, or a cleared environment get through (the env layer may still
//!   apply otherwise);
//! - a config file edited directly (not through `git config`), or
//!   `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_PARAMETERS` / `GIT_CONFIG_COUNT` set by
//!   the shell to bring an alias, a URL rule or a push URL;
//! - a git global option the shim does not know ends its scan (the entries
//!   are still added, so only `send-pack` gets past it);
//! - `git.cmd`: cmd splits unquoted words at `=`, `,`, `;`; it checks every
//!   bare word after an option that takes a value, and cuts a `--config-env`
//!   key at its last `=` only when the word is quoted; it has not been run on
//!   Windows by the tests (its text is);
//! - the Git version checked is GitWand's configured git: another, older `git`
//!   on the agent's PATH may not honour the block (below 2.46, a remote's own
//!   push URL).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

/// The `url.<base>` section whose `pushInsteadOf` blocks every push.
pub(crate) const PUSH_BLOCK_BASE: &str = "url.gitwand-push-blocked:///";

pub(crate) const OLD_GIT_PUSHURL_SENTENCE: &str =
    "A remote of this repository has its own push URL: background runs then need Git 2.46 or later, which GitWand uses to stop a run from pushing.";

pub(crate) const CONFIG_UNREADABLE_SENTENCE: &str =
    "GitWand could not read this repository's Git configuration, so it cannot stop a run from pushing.";

/// An empty `remote.<name>.pushurl` clears the list (git `remote.c`, 2.46.0).
const PUSHURL_RESET_MIN: (u32, u32) = (2, 46);

/// `"git version 2.39.3 (Apple Git-145)"` -> `Some((2, 39))`.
pub(crate) fn parse_git_version(out: &str) -> Option<(u32, u32)> {
    let rest = out.trim().strip_prefix("git version ")?;
    let mut parts = rest.split(|c: char| !c.is_ascii_digit());
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((major, minor))
}

/// The entries of the block: the `pushInsteadOf` rule, then one empty
/// `remote.<name>.pushurl` per remote with an explicit push URL, in order,
/// deduplicated.
pub(crate) fn push_block_entries(pushurl_remotes: &[String]) -> Vec<(String, String)> {
    let mut out = vec![(format!("{PUSH_BLOCK_BASE}.pushInsteadOf"), String::new())];
    for name in pushurl_remotes {
        let key = format!("remote.{name}.pushurl");
        if !out.iter().any(|(k, _)| *k == key) {
            out.push((key, String::new()));
        }
    }
    out
}

/// git's `sq_quote`: single quotes, with `'` and `!` written `'\''` / `'\!'`.
fn sq_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        match c {
            '\'' | '!' => {
                out.push('\'');
                out.push('\\');
                out.push(c);
                out.push('\'');
            }
            _ => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// One `GIT_CONFIG_PARAMETERS` entry. A key without `=` uses the form every
/// git reads, `'key=value'`; a key with one (a remote named `a=b`) uses
/// `'key'='value'`, which git reads from 2.31 (such a key is a pushurl reset,
/// only sent to a git of 2.46 or later).
pub(crate) fn config_parameter(key: &str, value: &str) -> String {
    if key.contains('=') {
        format!("{}={}", sq_quote(key), sq_quote(value))
    } else {
        sq_quote(&format!("{key}={value}"))
    }
}

/// The env variable to set: `GIT_CONFIG_PARAMETERS` = the inherited value (if
/// any), then the entries, space separated.
pub(crate) fn push_block_env(
    inherited_params: Option<&str>,
    entries: &[(String, String)],
) -> Vec<(String, String)> {
    let mut parts: Vec<String> = Vec::with_capacity(entries.len() + 1);
    if let Some(p) = inherited_params.map(str::trim).filter(|p| !p.is_empty()) {
        parts.push(p.to_string());
    }
    parts.extend(entries.iter().map(|(k, v)| config_parameter(k, v)));
    vec![("GIT_CONFIG_PARAMETERS".to_string(), parts.join(" "))]
}

/// What the child would inherit of git's env config, folded into one
/// `GIT_CONFIG_PARAMETERS` value: the `GIT_CONFIG_COUNT` entries first, then
/// the inherited `GIT_CONFIG_PARAMETERS` (git reads them in that order).
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Inherited {
    /// The folded value (none when there is nothing to inherit).
    pub(crate) params: Option<String>,
    /// `GIT_CONFIG_COUNT` was there, with that many entries: it and its
    /// `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` are removed from the child.
    pub(crate) count: Option<usize>,
}

/// A variable as the child would get it: set or removed on `cmd` itself
/// first, else `env` (GitWand's own environment).
fn child_var(cmd: &Command, env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    for (k, v) in cmd.get_envs() {
        if k == name {
            return v.map(|v| v.to_string_lossy().into_owned());
        }
    }
    env(name)
}

/// Reads the child's inherited env config. A `GIT_CONFIG_COUNT` that is not a
/// number, or a missing `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, refuses the
/// run (git would die on every command).
pub(crate) fn inherited_config(
    cmd: &Command,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Inherited, String> {
    let refuse = || CONFIG_UNREADABLE_SENTENCE.to_string();
    let mut parts: Vec<String> = Vec::new();
    let count = match child_var(cmd, env, "GIT_CONFIG_COUNT") {
        None => None,
        Some(c) => {
            let n: usize = c.trim().parse().map_err(|_| refuse())?;
            for i in 0..n {
                let k = child_var(cmd, env, &format!("GIT_CONFIG_KEY_{i}")).ok_or_else(refuse)?;
                let v = child_var(cmd, env, &format!("GIT_CONFIG_VALUE_{i}")).ok_or_else(refuse)?;
                if k.is_empty() {
                    return Err(refuse());
                }
                parts.push(config_parameter(&k, &v));
            }
            Some(n)
        }
    };
    if let Some(p) = child_var(cmd, env, "GIT_CONFIG_PARAMETERS")
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        parts.push(p.to_string());
    }
    Ok(Inherited {
        params: (!parts.is_empty()).then(|| parts.join(" ")),
        count,
    })
}

/// Puts `inherited` on `cmd` as its only env config: no `GIT_CONFIG_COUNT`
/// trio, `GIT_CONFIG_PARAMETERS` = `params` (or removed).
fn set_env_config(cmd: &mut Command, inherited: &Inherited, params: Option<&str>) {
    if let Some(n) = inherited.count {
        cmd.env_remove("GIT_CONFIG_COUNT");
        for i in 0..n {
            cmd.env_remove(format!("GIT_CONFIG_KEY_{i}"));
            cmd.env_remove(format!("GIT_CONFIG_VALUE_{i}"));
        }
    }
    match params {
        Some(p) => cmd.env("GIT_CONFIG_PARAMETERS", p),
        None => cmd.env_remove("GIT_CONFIG_PARAMETERS"),
    };
}

fn is_env_config(name: &str) -> bool {
    name == "GIT_CONFIG_COUNT"
        || name == "GIT_CONFIG_PARAMETERS"
        || name.starts_with("GIT_CONFIG_KEY_")
        || name.starts_with("GIT_CONFIG_VALUE_")
}

/// The remote names of every `remote.<name>.pushurl` key `git config` reads
/// in `cwd` (all scopes), with the git variables `like` sets and the same
/// folded env config as the child, from `-z` records `key\nvalue`. Exit 1 is
/// no match; any other failure refuses the run (fail closed).
pub(crate) fn remotes_with_pushurl(
    cwd: &Path,
    like: &Command,
    inherited: &Inherited,
) -> Result<Vec<String>, String> {
    let process: Vec<String> = std::env::vars_os()
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    let mut probe = crate::git::git_cmd();
    probe
        .args(["config", "-z", "--get-regexp", r"^remote\..*\.pushurl$"])
        .current_dir(cwd);
    probe_env(&mut probe, like, inherited, &process);
    let out = probe
        .output()
        .map_err(|_| CONFIG_UNREADABLE_SENTENCE.to_string())?;
    match out.status.code() {
        Some(0) => Ok(parse_pushurl_remotes(&out.stdout)),
        Some(1) => Ok(Vec::new()),
        _ => Err(CONFIG_UNREADABLE_SENTENCE.to_string()),
    }
}

/// The probe's env: `like`'s other `GIT_*` variables, and as env config only
/// what the child gets from `inherited`. Every env-config variable of
/// GitWand's own environment (`process` names) is removed first, so a trio
/// the child does not get (removed on `like`, say) is not read either.
fn probe_env(probe: &mut Command, like: &Command, inherited: &Inherited, process: &[String]) {
    for name in process.iter().filter(|n| is_env_config(n)) {
        probe.env_remove(name);
    }
    for (k, v) in like.get_envs() {
        let name = k.to_string_lossy();
        if name.starts_with("GIT_") && !is_env_config(&name) {
            match v {
                Some(v) => probe.env(k, v),
                None => probe.env_remove(k),
            };
        }
    }
    set_env_config(probe, inherited, inherited.params.as_deref());
}

fn parse_pushurl_remotes(stdout: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(stdout);
    let mut out: Vec<String> = Vec::new();
    for record in text.split('\0') {
        let key = record.split('\n').next().unwrap_or("");
        let Some(name) = key
            .strip_prefix("remote.")
            .and_then(|k| k.strip_suffix(".pushurl"))
        else {
            continue;
        };
        if !name.is_empty() && !out.iter().any(|n| n == name) {
            out.push(name.to_string());
        }
    }
    out
}

/// Testable core: refuses when the config cannot be read, or below Git 2.46
/// (or an unknown version) when a remote has an explicit push URL; then puts
/// on `cmd` one `GIT_CONFIG_PARAMETERS`: `inherited` first, the block last
/// (so it wins), and no `GIT_CONFIG_COUNT` trio.
pub(crate) fn apply_push_block_with(
    cmd: &mut Command,
    cwd: &Path,
    git: Option<(u32, u32)>,
    inherited: &Inherited,
) -> Result<(), String> {
    push_block_layer(cmd, cwd, git, inherited).map(|_| ())
}

/// The env layer of [`apply_push_block_with`], returning the block's own
/// entries (what the `git` shim appends again).
pub(crate) fn push_block_layer(
    cmd: &mut Command,
    cwd: &Path,
    git: Option<(u32, u32)>,
    inherited: &Inherited,
) -> Result<Vec<(String, String)>, String> {
    let remotes = remotes_with_pushurl(cwd, cmd, inherited)?;
    if !remotes.is_empty() && !git.is_some_and(|v| v >= PUSHURL_RESET_MIN) {
        return Err(OLD_GIT_PUSHURL_SENTENCE.to_string());
    }
    let entries = push_block_entries(&remotes);
    let env = push_block_env(inherited.params.as_deref(), &entries);
    set_env_config(cmd, inherited, Some(&env[0].1));
    Ok(entries)
}

/// The version of the configured git binary, asked once per binary.
fn git_version() -> Option<(u32, u32)> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<(u32, u32)>>>> = OnceLock::new();
    let binary = crate::git::git_binary();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(v) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&binary) {
        return *v;
    }
    let v = crate::git::git_cmd()
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| parse_git_version(&String::from_utf8_lossy(&o.stdout)));
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(binary, v);
    v
}

/// Puts the push block on a run turn's `cmd`, both layers, or refuses the
/// turn: the env layer, then the `git` shim first on its `PATH`.
pub(crate) fn apply_push_block(cmd: &mut Command, cwd: &Path) -> Result<(), String> {
    let inherited = inherited_config(cmd, &|k| std::env::var(k).ok())?;
    let entries = push_block_layer(cmd, cwd, git_version(), &inherited)?;
    apply_push_shim(
        cmd,
        &std::env::temp_dir(),
        &crate::git::git_binary(),
        &entries,
    )
}

// ── The `git` shim (second layer) ──────────────────────────────────────────

/// What the shim prints when it refuses a push.
pub(crate) const SHIM_REFUSAL_SENTENCE: &str =
    "GitWand blocks pushes from background runs: this run cannot push. Leave the push to the person.";

/// The turn is refused: no real git to put behind the shim.
pub(crate) const NO_GIT_SENTENCE: &str =
    "GitWand could not find the git program, so it cannot stop a run from pushing.";

/// The turn is refused: the shim directory could not be prepared.
pub(crate) const SHIM_UNWRITABLE_SENTENCE: &str =
    "GitWand could not write the git wrapper that stops a run from pushing.";

/// What the shim prints when its `params` file cannot be read.
pub(crate) const SHIM_BROKEN_SENTENCE: &str =
    "GitWand's git wrapper could not read its settings, so this run cannot use git.";

/// The shim directories live in `<temp>/<prefix><uid or user name>/`.
const SHIM_PARENT_PREFIX: &str = "gitwand-push-block-";

/// Bumped when the shim text changes, so a new text gets a new directory.
const SHIM_FORMAT: &str = "gitwand-push-shim-5";

/// What the shim prints when the real git it runs finds the shim again.
pub(crate) const SHIM_LOOP_SENTENCE: &str =
    "GitWand's git wrapper found itself instead of git, so this run cannot use git.";

/// How many shims deep a git call may go before the shim stops (a configured
/// git that is a wrapper calling `git` from `PATH` would find the shim again).
const SHIM_MAX_DEPTH: u32 = 8;

/// Global options git reads before its subcommand (besides `-c <key>=<value>`
/// and `--config-env <key>=<var>`, whose key is checked): those that take the
/// next argument; the `=` forms; and those that take none. Anything else ends
/// the scan.
/// `git remote` subcommands that write a remote's URL.
const SHIM_REMOTE_WRITES: [&str; 2] = ["set-url", "add"];

/// `git config` reads: a `git config` naming a refused key runs only when its
/// first argument is one of these and no other argument is an option (git
/// also takes these words as values, so anywhere else they prove nothing).
const SHIM_CONFIG_READS: [&str; 7] = [
    "--get",
    "--get-all",
    "--get-regexp",
    "get",
    "-l",
    "--list",
    "list",
];
const SHIM_OPTS_WITH_ARG: [&str; 6] = [
    "-C",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--attr-source",
    "--shallow-file",
];
const SHIM_OPTS_EQ: [&str; 5] = [
    "--git-dir=",
    "--work-tree=",
    "--namespace=",
    "--exec-path=",
    "--attr-source=",
];
const SHIM_FLAGS: [&str; 14] = [
    "--exec-path",
    "-p",
    "-P",
    "--paginate",
    "--no-pager",
    "--bare",
    "--no-replace-objects",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "--no-optional-locks",
    "--no-lazy-fetch",
    "--no-advice",
];

/// Config keys the shim refuses on its command line (`-c`, `--config-env`)
/// and in any argument of `git config`, in any case: an alias (of `send-pack`, or of `push` with its own rules), a
/// URL rewrite, a remote's URL, an include (which can bring all of those).
/// `*` is any text; the others match as they are.
const SHIM_REFUSED_KEYS: [&str; 7] = [
    "alias.*",
    "url.*.insteadof",
    "url.*.pushinsteadof",
    "remote.*.url",
    "remote.*.pushurl",
    "include.path",
    "includeif.*.path",
];

/// `alias.*` -> `[aA][lL][iI][aA][sS].*`: an `sh` pattern in any case.
fn sh_any_case(pattern: &str) -> String {
    pattern
        .chars()
        .map(|c| {
            if c.is_ascii_alphabetic() {
                format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())
            } else {
                c.to_string()
            }
        })
        .collect()
}

/// A path in `git.cmd`: cmd reads `%` as a variable, so it is written `%%`.
fn cmd_path(s: &str) -> String {
    s.replace('%', "%%")
}

/// The three files of a shim directory.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ShimFiles {
    /// `git`: a POSIX `sh` script.
    pub(crate) git: String,
    /// `git.cmd`: for cmd and PowerShell on Windows.
    pub(crate) git_cmd: String,
    /// `params`: the block's own `GIT_CONFIG_PARAMETERS` entries, one line.
    pub(crate) params: String,
}

/// The `params` file: the block's own entries (no inherited value), as the
/// env layer writes them, and a newline.
pub(crate) fn shim_params(entries: &[(String, String)]) -> String {
    format!("{}\n", push_block_env(None, entries)[0].1)
}

/// The shim directory's name: a hash of the real git and the entries.
pub(crate) fn shim_dir_name(real_git: &str, params: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{SHIM_FORMAT}\0{real_git}\0{params}").as_bytes());
    format!("{digest:x}")[..32].to_string()
}

/// A single-quoted `sh` word.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The text of the shim files for the real git `real_git` in directory
/// `dir` (the `params` path is `dir` + `/params` for `sh`, `\params` for cmd).
pub(crate) fn shim_files(real_git: &str, dir: &str, params: &str) -> ShimFiles {
    let remote_writes = SHIM_REMOTE_WRITES.join(" | ");
    let config_reads = SHIM_CONFIG_READS.join(" | ");
    let with_arg = SHIM_OPTS_WITH_ARG.join(" | ");
    let flags = SHIM_OPTS_EQ
        .iter()
        .map(|o| format!("{o}*"))
        .chain(SHIM_FLAGS.iter().map(|f| f.to_string()))
        .collect::<Vec<_>>()
        .join(" | ");
    let keys = SHIM_REFUSED_KEYS
        .iter()
        .map(|k| sh_any_case(k))
        .collect::<Vec<_>>()
        .join(" | ");
    let git = format!(
        "#!/bin/sh\n\
# Written by GitWand: the push block of a background run. A push is refused,\n\
# and so is a -c or --config-env, a git config or a git remote set-url / add\n\
# that sets an alias, a URL rewrite, a remote's URL or an include; any other\n\
# git command runs the real git with the block's settings added.\n\
gw_refuse() {{\n\
\tprintf '%s\\n' {refusal} >&2\n\
\texit 1\n\
}}\n\
gw_key() {{\n\
\tcase $1 in\n\
\t{keys}) return 0 ;;\n\
\tesac\n\
\treturn 1\n\
}}\n\
skip=\n\
sub=\n\
cfg_n=\n\
cfg_bad=\n\
cfg_read=\n\
cfg_opt=\n\
for arg in \"$@\"; do\n\
\tcase $sub in\n\
\t'') ;;\n\
\tconfig)\n\
\t\tcase $arg in\n\
\t\t-e | --edit) gw_refuse ;;\n\
\t\tesac\n\
\t\tif [ -z \"$cfg_n\" ]; then\n\
\t\t\tcfg_n=1\n\
\t\t\tcase $arg in\n\
\t\t\tedit) gw_refuse ;;\n\
\t\t\t{config_reads}) cfg_read=1 ;;\n\
\t\t\tesac\n\
\t\telse\n\
\t\t\tcase $arg in\n\
\t\t\t-*) cfg_opt=1 ;;\n\
\t\t\tesac\n\
\t\tfi\n\
\t\tgw_key \"$arg\" && cfg_bad=1\n\
\t\tcontinue\n\
\t\t;;\n\
\tremote)\n\
\t\tcase $arg in\n\
\t\t{remote_writes}) gw_refuse ;;\n\
\t\tesac\n\
\t\tcontinue\n\
\t\t;;\n\
\t*) break ;;\n\
\tesac\n\
\tcase $skip in\n\
\tkey)\n\
\t\tskip=\n\
\t\tgw_key \"${{arg%%=*}}\" && gw_refuse\n\
\t\tcontinue\n\
\t\t;;\n\
\tenvkey)\n\
\t\tskip=\n\
\t\tgw_key \"${{arg%=*}}\" && gw_refuse\n\
\t\tcontinue\n\
\t\t;;\n\
\targ)\n\
\t\tskip=\n\
\t\tcontinue\n\
\t\t;;\n\
\tesac\n\
\tcase $arg in\n\
\t-c) skip=key ;;\n\
\t--config-env) skip=envkey ;;\n\
\t--config-env=*)\n\
\t\tgw_k=${{arg#--config-env=}}\n\
\t\tgw_key \"${{gw_k%=*}}\" && gw_refuse\n\
\t\t;;\n\
\t{with_arg}) skip=arg ;;\n\
\t{flags}) ;;\n\
\t*) sub=$arg ;;\n\
\tesac\n\
done\n\
case $sub in\n\
push | send-pack) gw_refuse ;;\n\
esac\n\
if [ -n \"$cfg_bad\" ] && {{ [ -z \"$cfg_read\" ] || [ -n \"$cfg_opt\" ]; }}; then\n\
\tgw_refuse\n\
fi\n\
gw_depth=${{GITWAND_PUSH_SHIM_DEPTH:-0}}\n\
case $gw_depth in\n\
'' | *[!0-9]*) gw_depth=0 ;;\n\
???*) gw_depth={max} ;;\n\
esac\n\
if [ \"$gw_depth\" -ge {max} ]; then\n\
\tprintf '%s\\n' {looped} >&2\n\
\texit 1\n\
fi\n\
GITWAND_PUSH_SHIM_DEPTH=$((gw_depth + 1))\n\
export GITWAND_PUSH_SHIM_DEPTH\n\
IFS= read -r gw_params < {params_path} || {{\n\
\tprintf '%s\\n' {broken} >&2\n\
\texit 1\n\
}}\n\
GIT_CONFIG_PARAMETERS=\"${{GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }}$gw_params\"\n\
export GIT_CONFIG_PARAMETERS\n\
exec {real} \"$@\"\n",
        refusal = sh_quote(SHIM_REFUSAL_SENTENCE),
        looped = sh_quote(SHIM_LOOP_SENTENCE),
        broken = sh_quote(SHIM_BROKEN_SENTENCE),
        params_path = sh_quote(&format!("{dir}/params")),
        real = sh_quote(real_git),
        max = SHIM_MAX_DEPTH,
    );
    let mut c: Vec<String> = vec![
        "@echo off".into(),
        "rem Written by GitWand: the push block of a background run. A push is refused,".into(),
        "rem and so is a -c or --config-env, a git config or a git remote set-url / add".into(),
        "rem that sets an alias, a URL rewrite, a remote's URL or an include; any other".into(),
        "rem git command runs the real git with the block's settings added. cmd splits".into(),
        "rem an unquoted word at spaces, =, commas and semicolons: after an option that".into(),
        "rem takes a value, every bare word up to the next option is checked for push".into(),
        "rem and send-pack too, and a --config-env key is cut at its last = only when".into(),
        "rem the word is quoted.".into(),
        "setlocal EnableExtensions DisableDelayedExpansion".into(),
        "set \"gw_maybe=\"".into(),
        "set \"gw_cfg=\"".into(),
        "set \"gw_cfgbad=\"".into(),
        "set \"gw_cfgread=\"".into(),
        "set \"gw_cfgn=\"".into(),
        "set \"gw_cfgopt=\"".into(),
        ":scan".into(),
        "set \"gw_a=%~1\"".into(),
        "if not defined gw_a goto run".into(),
    ];
    c.push("if \"%gw_a%\"==\"-c\" goto keyc".into());
    c.push("if \"%gw_a%\"==\"--config-env\" goto keyenv".into());
    c.push("if \"%gw_a:~0,13%\"==\"--config-env=\" goto keyeq".into());
    for o in SHIM_OPTS_WITH_ARG {
        c.push(format!("if \"%gw_a%\"==\"{o}\" goto skiparg"));
    }
    for o in SHIM_OPTS_EQ {
        c.push(format!("if \"%gw_a:~0,{}%\"==\"{o}\" goto flag", o.len()));
    }
    for f in SHIM_FLAGS {
        let to = if f == "--exec-path" {
            "flagmaybe"
        } else {
            "flag"
        };
        c.push(format!("if \"%gw_a%\"==\"{f}\" goto {to}"));
    }
    c.extend(
        [
            "if \"%gw_a:~0,1%\"==\"-\" goto run",
            "if /i \"%gw_a%\"==\"push\" goto refuse",
            "if /i \"%gw_a%\"==\"send-pack\" goto refuse",
            "if /i \"%gw_a%\"==\"config\" goto subconfig",
            "if /i \"%gw_a%\"==\"remote\" goto subremote",
            "if not defined gw_maybe goto run",
            "shift",
            "goto scan",
            ":keyc",
            "shift",
            "set \"gw_k=%~1\"",
            "set \"gw_cut=first\"",
            "goto checkkey",
            ":keyenv",
            "shift",
            "set \"gw_k=%~1\"",
            "set \"gw_cut=last\"",
            "goto checkkey",
            ":keyeq",
            "set \"gw_k=%gw_a:~13%\"",
            "set \"gw_cut=last\"",
            "goto checkkey",
            ":subconfig",
            "set \"gw_cfg=1\"",
            ":cfgnext",
            "shift",
            "set \"gw_k=%~1\"",
            "if not defined gw_k goto cfgdone",
            "if /i \"%gw_k%\"==\"push\" goto refuse",
            "if /i \"%gw_k%\"==\"send-pack\" goto refuse",
            "if \"%gw_k%\"==\"-e\" goto refuse",
            "if \"%gw_k%\"==\"--edit\" goto refuse",
            "if defined gw_cfgn goto cfgrest",
            "set \"gw_cfgn=1\"",
            "if \"%gw_k%\"==\"edit\" goto refuse",
        ]
        .map(String::from),
    );
    for r in SHIM_CONFIG_READS {
        c.push(format!("if \"%gw_k%\"==\"{r}\" set \"gw_cfgread=1\""));
    }
    c.extend(
        [
            "goto cfgkey",
            ":cfgrest",
            "if \"%gw_k:~0,1%\"==\"-\" set \"gw_cfgopt=1\"",
            ":cfgkey",
            "set \"gw_cut=none\"",
            ":checkkey",
            "if not defined gw_k goto keyok",
            "if \"%gw_cut%\"==\"first\" for /f \"delims==\" %%k in (\"%gw_k%\") do set \"gw_k=%%k\"",
            "setlocal EnableDelayedExpansion",
            "set \"gw_n=\"",
            "if \"!gw_cut!\"==\"last\" for /l %%i in (0,1,8191) do if \"!gw_k:~%%i,1!\"==\"=\" set \"gw_n=%%i\"",
            "if defined gw_n for %%n in (!gw_n!) do set \"gw_k=!gw_k:~0,%%n!\"",
        ]
        .map(String::from),
    );
    for k in SHIM_REFUSED_KEYS {
        match k.split_once('*') {
            None => c.push(format!("if /i \"!gw_k!\"==\"{k}\" goto refusekey")),
            Some((pre, "")) => c.push(format!(
                "if /i \"!gw_k:~0,{}!\"==\"{pre}\" goto refusekey",
                pre.len()
            )),
            Some((pre, post)) => c.push(format!(
                "if /i \"!gw_k:~0,{}!\"==\"{pre}\" if /i \"!gw_k:~-{}!\"==\"{post}\" goto refusekey",
                pre.len(),
                post.len()
            )),
        }
    }
    c.extend(
        [
            "endlocal",
            ":keyok",
            "if defined gw_cfg goto cfgnext",
            "set \"gw_maybe=1\"",
            "shift",
            "goto scan",
            ":refusekey",
            "endlocal",
            "if defined gw_cfg (set \"gw_cfgbad=1\" & goto cfgnext)",
            "goto refuse",
            ":cfgdone",
            "if defined gw_cfgbad if not defined gw_cfgread goto refuse",
            "if defined gw_cfgbad if defined gw_cfgopt goto refuse",
            "goto run",
            ":subremote",
            "shift",
            "set \"gw_a=%~1\"",
            "if not defined gw_a goto run",
            "if /i \"%gw_a%\"==\"set-url\" goto refuse",
            "if /i \"%gw_a%\"==\"add\" goto refuse",
            "if /i \"%gw_a%\"==\"push\" goto refuse",
            "if /i \"%gw_a%\"==\"send-pack\" goto refuse",
            "goto subremote",
            ":skiparg",
            "set \"gw_maybe=1\"",
            "shift",
            "shift",
            "goto scan",
            ":flagmaybe",
            "set \"gw_maybe=1\"",
            ":flag",
            "shift",
            "goto scan",
            ":refuse",
        ]
        .map(String::from),
    );
    c.push(format!("echo {SHIM_REFUSAL_SENTENCE} 1>&2"));
    c.push("exit /b 1".into());
    c.push(":run".into());
    c.push("set \"gw_d=0\"".into());
    c.push("set /a \"gw_d=GITWAND_PUSH_SHIM_DEPTH\" 2>nul".into());
    c.push(format!("if %gw_d% GEQ {SHIM_MAX_DEPTH} goto loop"));
    c.push("set /a \"GITWAND_PUSH_SHIM_DEPTH=gw_d+1\"".into());
    c.push("set \"gw_p=\"".into());
    c.push(format!(
        "for /f \"usebackq delims=\" %%p in (\"{}\\params\") do set \"gw_p=%%p\"",
        cmd_path(dir)
    ));
    c.push("if defined gw_p goto params".into());
    c.push(format!("echo {SHIM_BROKEN_SENTENCE} 1>&2"));
    c.push("exit /b 1".into());
    c.push(":params".into());
    c.push("if defined GIT_CONFIG_PARAMETERS goto append".into());
    c.push("set \"GIT_CONFIG_PARAMETERS=%gw_p%\"".into());
    c.push("goto exec".into());
    c.push(":append".into());
    c.push("set \"GIT_CONFIG_PARAMETERS=%GIT_CONFIG_PARAMETERS% %gw_p%\"".into());
    c.push(":exec".into());
    c.push(format!("\"{}\" %*", cmd_path(real_git)));
    c.push("exit /b %ERRORLEVEL%".into());
    c.push(":loop".into());
    c.push(format!("echo {SHIM_LOOP_SENTENCE} 1>&2"));
    c.push("exit /b 1".into());
    let git_cmd = c.join("\r\n") + "\r\n";
    ShimFiles {
        git,
        git_cmd,
        params: params.to_string(),
    }
}

/// `gitwand-push-block-<uid>` (Unix) or `-<user name>` (elsewhere).
pub(crate) fn shim_parent_name() -> String {
    #[cfg(unix)]
    {
        // SAFETY: getuid has no preconditions and cannot fail.
        let uid = unsafe { libc::getuid() };
        format!("{SHIM_PARENT_PREFIX}{uid}")
    }
    #[cfg(not(unix))]
    {
        let user: String = std::env::var("USERNAME")
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            .collect();
        format!(
            "{SHIM_PARENT_PREFIX}{}",
            if user.is_empty() { "user" } else { &user }
        )
    }
}

/// A directory of ours: created if missing (0700 on Unix), never a symlink,
/// owned by the current user, made 0700 when it is not.
fn private_dir(dir: &Path) -> Result<(), String> {
    let fail = || SHIM_UNWRITABLE_SENTENCE.to_string();
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(fail()),
    }
    let meta = std::fs::symlink_metadata(dir).map_err(|_| fail())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(fail());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: getuid has no preconditions and cannot fail.
        if meta.uid() != unsafe { libc::getuid() } {
            return Err(fail());
        }
        if meta.mode() & 0o777 != 0o700 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| fail())?;
        }
    }
    Ok(())
}

/// Writes `content` at `path` unless it is already there: a temp file in the
/// same directory, then a rename, so a reader never sees half a file.
fn write_atomic(path: &Path, content: &str, mode: u32) -> Result<(), String> {
    let fail = || SHIM_UNWRITABLE_SENTENCE.to_string();
    #[cfg(not(unix))]
    let _ = mode;
    let same = std::fs::read(path).is_ok_and(|b| b == content.as_bytes());
    #[cfg(unix)]
    let same = same && {
        use std::os::unix::fs::PermissionsExt;
        std::fs::symlink_metadata(path)
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o777 == mode)
    };
    if same {
        return Ok(());
    }
    let mut token = [0u8; 8];
    getrandom::fill(&mut token).map_err(|_| fail())?;
    let name = path.file_name().ok_or_else(fail)?.to_string_lossy();
    let hex: String = token.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = path.with_file_name(format!(".{name}.{hex}"));
    let written = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(mode);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(content.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        }
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(fail());
    }
    Ok(())
}

/// Writes the shim for `real_git` and `params` under
/// `<temp>/gitwand-push-block-<uid>/<hash>/` and returns that directory. The
/// same content is the same directory; no other directory is touched.
pub(crate) fn write_shim(temp: &Path, real_git: &str, params: &str) -> Result<PathBuf, String> {
    // `git.cmd` quotes both paths with `"`: one inside cannot be written.
    if real_git.contains('"') || temp.to_string_lossy().contains('"') {
        return Err(SHIM_UNWRITABLE_SENTENCE.to_string());
    }
    let parent = temp.join(shim_parent_name());
    private_dir(&parent)?;
    let dir = parent.join(shim_dir_name(real_git, params));
    private_dir(&dir)?;
    let files = shim_files(real_git, &dir.to_string_lossy(), params);
    write_atomic(&dir.join("params"), &files.params, 0o644)?;
    write_atomic(&dir.join("git.cmd"), &files.git_cmd, 0o644)?;
    write_atomic(&dir.join("git"), &files.git, 0o755)?;
    Ok(dir)
}

/// A shim directory: `<…>/gitwand-push-block-*/<hash>`.
fn is_shim_dir(dir: &Path) -> bool {
    dir.parent()
        .and_then(Path::file_name)
        .is_some_and(|n| n.to_string_lossy().starts_with(SHIM_PARENT_PREFIX))
}

/// The real git behind the shim: `binary` when it is absolute (and a file),
/// else the first `binary` on `path` (absolute entries only), past any shim
/// directory. `None` when there is none.
pub(crate) fn resolve_real_git(binary: &str, path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let b = Path::new(binary);
    if b.is_absolute() {
        return b.is_file().then(|| b.to_path_buf());
    }
    if b.components().count() != 1 {
        return None;
    }
    let names: Vec<String> = if cfg!(windows) && b.extension().is_none() {
        vec![format!("{binary}.exe")]
    } else {
        vec![binary.to_string()]
    };
    for dir in std::env::split_paths(path?) {
        if !dir.is_absolute() || is_shim_dir(&dir) {
            continue;
        }
        for n in &names {
            let p = dir.join(n);
            if is_executable(&p) {
                return Some(p);
            }
        }
    }
    None
}

fn is_executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.is_file() && m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        m.is_file()
    }
}

/// The `PATH` the child gets: the one set on `cmd`, else the process's.
fn child_path(cmd: &Command) -> Option<std::ffi::OsString> {
    for (k, v) in cmd.get_envs() {
        let is_path = if cfg!(windows) {
            k.to_string_lossy().eq_ignore_ascii_case("PATH")
        } else {
            k == "PATH"
        };
        if is_path {
            return v.map(std::ffi::OsStr::to_os_string);
        }
    }
    std::env::var_os("PATH")
}

/// The shim layer: writes the shim for the block's `entries` and the real
/// git (`binary`, see [`resolve_real_git`]) under `temp`, and prepends its
/// directory to `cmd`'s `PATH`. No real git, or no shim written, refuses.
pub(crate) fn apply_push_shim(
    cmd: &mut Command,
    temp: &Path,
    binary: &str,
    entries: &[(String, String)],
) -> Result<(), String> {
    let path = child_path(cmd);
    let real = resolve_real_git(binary, path.as_deref()).ok_or(NO_GIT_SENTENCE)?;
    let real = real.to_str().ok_or(NO_GIT_SENTENCE)?.to_string();
    let dir = write_shim(temp, &real, &shim_params(entries))?;
    let mut new_path = dir.into_os_string();
    if let Some(p) = path.filter(|p| !p.is_empty()) {
        new_path.push(if cfg!(windows) { ";" } else { ":" });
        new_path.push(p);
    }
    cmd.env("PATH", new_path);
    Ok(())
}

/// Parity entry (`parity-probe runs`), compared with `dev-push-block.mjs`:
/// - `push-block-env` `{remotes, inherited}` -> `{env: [[k, v]]}`;
/// - `inherited-config` `{env: {k: v}}` -> `{params, count}` (or the refusal);
/// - `git-version` `{text}` -> `{version: [maj, min] | null}`;
/// - `apply-push-block` `{cwd, version, set: {k: v}}` -> `{env: [[k, v]]}`, the
///   env config the child gets (the probe's own environment is GitWand's,
///   `set` the run command's own variables), sorted; or the refusal.
/// - `push-shim` `{git, dir, remotes}` -> `{name, git, gitCmd, params}`: the
///   shim files for the real git `git` in directory `dir`, and the directory
///   name, for the block's entries of `remotes`.
pub(crate) fn parity(action: &str, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    use serde_json::{json, Value};
    let strings = |v: Option<&Value>| -> Vec<String> {
        v.and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };
    let pairs = |v: Option<&Value>| -> Vec<(String, String)> {
        v.and_then(Value::as_object)
            .map(|o| {
                o.iter()
                    .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                    .collect()
            })
            .unwrap_or_default()
    };
    match action {
        "push-block-env" => {
            let entries = push_block_entries(&strings(args.get("remotes")));
            let inherited = args.get("inherited").and_then(Value::as_str);
            Ok(json!({ "env": push_block_env(inherited, &entries) }))
        }
        "inherited-config" => {
            let vars = pairs(args.get("env"));
            let env = move |k: &str| vars.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
            let got = inherited_config(&Command::new("git"), &env)?;
            Ok(json!({ "params": got.params, "count": got.count }))
        }
        "git-version" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or("missing text")?;
            Ok(json!({ "version": parse_git_version(text) }))
        }
        "apply-push-block" => {
            let cwd = args
                .get("cwd")
                .and_then(Value::as_str)
                .ok_or("missing cwd")?;
            let version = args
                .get("version")
                .and_then(Value::as_array)
                .and_then(|a| Some((a.first()?.as_u64()? as u32, a.get(1)?.as_u64()? as u32)));
            let mut cmd = Command::new("git");
            for (k, v) in pairs(args.get("set")) {
                cmd.env(k, v);
            }
            let inherited = inherited_config(&cmd, &|k| std::env::var(k).ok())?;
            apply_push_block_with(&mut cmd, Path::new(cwd), version, &inherited)?;
            let mut env: std::collections::BTreeMap<String, String> =
                std::env::vars().filter(|(k, _)| is_env_config(k)).collect();
            for (k, v) in cmd.get_envs() {
                let k = k.to_string_lossy().into_owned();
                match v {
                    Some(v) => env.insert(k, v.to_string_lossy().into_owned()),
                    None => env.remove(&k),
                };
            }
            env.retain(|k, _| is_env_config(k));
            Ok(json!({ "env": env.into_iter().collect::<Vec<_>>() }))
        }
        "push-shim" => {
            let git = args
                .get("git")
                .and_then(Value::as_str)
                .ok_or("missing git")?;
            let dir = args
                .get("dir")
                .and_then(Value::as_str)
                .ok_or("missing dir")?;
            let params = shim_params(&push_block_entries(&strings(args.get("remotes"))));
            let f = shim_files(git, dir, &params);
            Ok(json!({
                "name": shim_dir_name(git, &params),
                "git": f.git,
                "gitCmd": f.git_cmd,
                "params": f.params,
            }))
        }
        other => Err(format!("unknown action: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(k: &str, v: &str) -> (String, String) {
        (k.to_string(), v.to_string())
    }

    #[test]
    fn parses_git_versions() {
        assert_eq!(
            parse_git_version("git version 2.39.3 (Apple Git-145)"),
            Some((2, 39))
        );
        assert_eq!(
            parse_git_version("git version 2.31.0.windows.1\n"),
            Some((2, 31))
        );
        assert_eq!(parse_git_version("nope"), None);
        assert_eq!(parse_git_version("git version x"), None);
    }

    #[test]
    fn entries_without_pushurl_are_the_rule_only() {
        assert_eq!(
            push_block_entries(&[]),
            vec![e("url.gitwand-push-blocked:///.pushInsteadOf", "")]
        );
    }

    #[test]
    fn entries_reset_each_pushurl_remote_once() {
        assert_eq!(
            push_block_entries(&["origin".into(), "up".into(), "origin".into()]),
            vec![
                e("url.gitwand-push-blocked:///.pushInsteadOf", ""),
                e("remote.origin.pushurl", ""),
                e("remote.up.pushurl", ""),
            ]
        );
    }

    #[test]
    fn env_is_one_git_config_parameters_after_the_inherited_value() {
        let entries = push_block_entries(&["origin".into()]);
        let ours = "'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='";
        assert_eq!(
            push_block_env(None, &entries),
            vec![e("GIT_CONFIG_PARAMETERS", ours)]
        );
        assert_eq!(
            push_block_env(Some("'user.name=K'"), &entries),
            vec![e("GIT_CONFIG_PARAMETERS", &format!("'user.name=K' {ours}"))]
        );
        assert_eq!(
            push_block_env(Some("  "), &entries),
            vec![e("GIT_CONFIG_PARAMETERS", ours)]
        );
    }

    #[test]
    fn parameters_are_quoted_like_git() {
        assert_eq!(config_parameter("a.b", "it's!"), r"'a.b=it'\''s'\!''");
        assert_eq!(
            config_parameter("remote.a=b.pushurl", ""),
            "'remote.a=b.pushurl'=''"
        );
    }

    #[test]
    fn parses_pushurl_records() {
        let out = b"remote.origin.pushurl\ngit@github.com:o/r.git\0remote.My.Fork.pushurl\n/x\0remote.origin.pushurl\n/y\0";
        assert_eq!(
            parse_pushurl_remotes(out),
            vec!["origin".to_string(), "My.Fork".to_string()]
        );
        assert!(parse_pushurl_remotes(b"").is_empty());
    }

    fn env_of(vars: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |k| {
            vars.iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn nothing_inherited() {
        let cmd = Command::new("true");
        assert_eq!(
            inherited_config(&cmd, &env_of(&[])),
            Ok(Inherited::default())
        );
    }

    #[test]
    fn the_command_s_own_variables_win() {
        let env = env_of(&[("GIT_CONFIG_PARAMETERS", "'p.q=env'")]);
        let mut cmd = Command::new("true");
        cmd.env("GIT_CONFIG_PARAMETERS", "'a.b=c'");
        assert_eq!(
            inherited_config(&cmd, &env).unwrap().params.as_deref(),
            Some("'a.b=c'")
        );
        cmd.env_remove("GIT_CONFIG_PARAMETERS");
        assert_eq!(inherited_config(&cmd, &env).unwrap().params, None);
    }

    #[test]
    fn an_inherited_trio_is_folded_before_the_parameters() {
        let env = env_of(&[
            ("GIT_CONFIG_COUNT", "2"),
            ("GIT_CONFIG_KEY_0", "user.name"),
            ("GIT_CONFIG_VALUE_0", "A"),
            ("GIT_CONFIG_KEY_1", "safe.directory"),
            ("GIT_CONFIG_VALUE_1", "it's"),
            ("GIT_CONFIG_PARAMETERS", "'x.y=z'"),
        ]);
        let mut cmd = Command::new("true");
        cmd.env("GIT_CONFIG_VALUE_0", "B");
        assert_eq!(
            inherited_config(&cmd, &env),
            Ok(Inherited {
                params: Some(r"'user.name=B' 'safe.directory=it'\''s' 'x.y=z'".into()),
                count: Some(2),
            })
        );
    }

    #[test]
    fn the_probe_reads_only_the_child_s_env_config() {
        // GitWand has a trio; the run command removes its count: the child
        // gets no trio, and neither does the probe.
        let env = env_of(&[
            ("GIT_CONFIG_COUNT", "1"),
            ("GIT_CONFIG_KEY_0", "remote.origin.pushurl"),
            ("GIT_CONFIG_VALUE_0", "/x"),
            ("GIT_CONFIG_PARAMETERS", "'a.b=c'"),
        ]);
        let process: Vec<String> = [
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_KEY_0",
            "GIT_CONFIG_VALUE_0",
            "GIT_CONFIG_PARAMETERS",
            "PATH",
        ]
        .map(String::from)
        .to_vec();
        let mut like = Command::new("true");
        like.env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env("GIT_DIR_X", "kept");
        let inherited = inherited_config(&like, &env).unwrap();
        assert_eq!(inherited, Inherited::default());
        let mut probe = Command::new("git");
        probe_env(&mut probe, &like, &inherited, &process);
        let envs: HashMap<String, Option<String>> = probe
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for name in &process[..4] {
            assert_eq!(envs.get(name), Some(&None), "{name}");
        }
        assert!(!envs.contains_key("PATH"));
        assert_eq!(envs.get("GIT_DIR_X"), Some(&Some("kept".to_string())));
        // with an inherited value, the probe gets exactly it
        let folded = Inherited {
            params: Some("'a.b=c'".into()),
            count: None,
        };
        let mut probe = Command::new("git");
        probe_env(&mut probe, &like, &folded, &process);
        let params = probe
            .get_envs()
            .find(|(k, _)| *k == "GIT_CONFIG_PARAMETERS")
            .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()));
        assert_eq!(params.as_deref(), Some("'a.b=c'"));
    }

    #[test]
    fn a_malformed_trio_refuses_the_run() {
        let refused = Err(CONFIG_UNREADABLE_SENTENCE.to_string());
        let cmd = Command::new("true");
        for env in [
            env_of(&[("GIT_CONFIG_COUNT", "x")]),
            env_of(&[("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_VALUE_0", "v")]),
            env_of(&[("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "a.b")]),
            env_of(&[
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", ""),
                ("GIT_CONFIG_VALUE_0", "v"),
            ]),
        ] {
            assert_eq!(inherited_config(&cmd, &env), refused);
        }
        // a trio removed on the command is not inherited
        let mut cmd = Command::new("true");
        cmd.env_remove("GIT_CONFIG_COUNT");
        assert_eq!(
            inherited_config(&cmd, &env_of(&[("GIT_CONFIG_COUNT", "x")])),
            Ok(Inherited::default())
        );
    }

    #[test]
    fn shim_params_are_the_block_s_own_entries_and_a_newline() {
        assert_eq!(
            shim_params(&push_block_entries(&["origin".into()])),
            "'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='\n"
        );
    }

    #[test]
    fn the_shim_directory_name_covers_the_git_and_the_entries() {
        let p = shim_params(&push_block_entries(&[]));
        let q = shim_params(&push_block_entries(&["origin".into()]));
        let a = shim_dir_name("/usr/bin/git", &p);
        assert_eq!(a, shim_dir_name("/usr/bin/git", &p));
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(a, shim_dir_name("/opt/homebrew/bin/git", &p));
        assert_ne!(a, shim_dir_name("/usr/bin/git", &q));
    }

    #[test]
    fn the_sh_shim_quotes_its_paths_and_refuses_push() {
        let f = shim_files("/opt/it's/git", "/tmp/gw/abc", "'x.y=z'\n");
        assert!(f.git.starts_with("#!/bin/sh\n"));
        assert!(f.git.contains(r"exec '/opt/it'\''s/git' "));
        assert!(f.git.contains("< '/tmp/gw/abc/params'"));
        assert!(f.git.contains(SHIM_REFUSAL_SENTENCE));
        assert!(f.git.contains("push | send-pack)"));
        assert!(!f.git.contains("x.y=z"), "the entries stay in params");
        assert_eq!(f.params, "'x.y=z'\n");
    }

    /// `git.cmd` is checked on every platform: only its text can be.
    #[test]
    fn the_cmd_shim_text() {
        let f = shim_files(
            r"C:\Program Files\Git\cmd\git.exe",
            r"C:\Users\K\AppData\Local\Temp\gitwand-push-block-K\abc",
            "'x.y=z'\n",
        );
        let c = &f.git_cmd;
        assert!(c.starts_with("@echo off\r\n"));
        assert!(!c.replace("\r\n", "").contains('\n'), "CRLF only");
        assert!(c.contains(r#""C:\Program Files\Git\cmd\git.exe" %*"#));
        assert!(c.contains(r#"("C:\Users\K\AppData\Local\Temp\gitwand-push-block-K\abc\params")"#));
        assert!(c.contains(&format!("echo {SHIM_REFUSAL_SENTENCE}")));
        assert!(c.contains(r#"if /i "%gw_a%"=="push" goto refuse"#));
        assert!(c.contains(r#"if /i "%gw_a%"=="send-pack" goto refuse"#));
        assert!(c.contains("exit /b 1"));
        assert!(!c.contains("x.y=z"), "the entries stay in params");
        // the refused config keys, case-insensitive
        assert!(c.contains(r#"if /i "!gw_k:~0,6!"=="alias." goto refusekey"#));
        assert!(c.contains(r#"if /i "!gw_k!"=="include.path" goto refusekey"#));
        assert!(c.contains("GITWAND_PUSH_SHIM_DEPTH"));
        assert!(c.contains(&format!("echo {SHIM_LOOP_SENTENCE} 1>&2")));
        assert!(c.contains(r#"if "%gw_a%"=="--no-advice" goto flag"#));
        assert!(c.contains(r#"if "%gw_a%"=="--attr-source" goto skiparg"#));
    }

    /// cmd reads `%` in a path as a variable: it is written `%%`.
    #[test]
    fn the_cmd_shim_doubles_percent_signs() {
        let f = shim_files(r"C:\G%x%\git.exe", r"C:\Users\a%b\T\abc", "'x.y=z'\n");
        assert!(f.git_cmd.contains(r#""C:\G%%x%%\git.exe" %*"#));
        assert!(f.git_cmd.contains(r#"("C:\Users\a%%b\T\abc\params")"#));
        // the sh shim keeps them as they are
        assert!(f.git.contains(r"exec 'C:\G%x%\git.exe' "));
    }

    #[test]
    fn the_sh_shim_checks_config_keys_without_tr() {
        let f = shim_files("/usr/bin/git", "/tmp/gw/abc", "'x.y=z'\n");
        assert!(f.git.contains("[aA][lL][iI][aA][sS].*"));
        assert!(!f.git.contains("tr "));
        assert!(f.git.contains("GITWAND_PUSH_SHIM_DEPTH"));
    }

    /// Real repositories: a main checkout with a linked worktree `task`, and
    /// bare remotes. git runs with the env `apply_push_block_with` sets.
    #[cfg(unix)]
    mod real_git {
        use super::super::*;
        use std::path::PathBuf;
        use std::process::Output;

        struct Scratch {
            root: PathBuf,
            main: PathBuf,
            task: PathBuf,
            bare: PathBuf,
        }

        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        fn plain(dir: &Path, args: &[&str]) -> Output {
            Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .unwrap()
        }

        fn ok(dir: &Path, args: &[&str]) {
            let o = plain(dir, args);
            assert!(
                o.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&o.stderr)
            );
        }

        fn scratch(name: &str) -> Scratch {
            let root = std::env::temp_dir()
                .join(format!("gitwand-push-block-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let main = root.join("main");
            let bare = root.join("remote.git");
            std::fs::create_dir_all(&main).unwrap();
            ok(&root, &["init", "-q", "--bare", bare.to_str().unwrap()]);
            ok(&main, &["init", "-q", "-b", "main"]);
            ok(&main, &["config", "user.name", "t"]);
            ok(&main, &["config", "user.email", "t@example.com"]);
            ok(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
            ok(&main, &["remote", "add", "origin", bare.to_str().unwrap()]);
            let task = root.join("task");
            ok(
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
            Scratch {
                root,
                main,
                task,
                bare,
            }
        }

        fn real_version() -> Option<(u32, u32)> {
            parse_git_version(&String::from_utf8_lossy(
                &Command::new("git")
                    .arg("--version")
                    .output()
                    .unwrap()
                    .stdout,
            ))
        }

        /// git in `dir` under the push block (or the refusal).
        fn blocked_with(dir: &Path, args: &[&str], set: &[(&str, &str)]) -> Result<Output, String> {
            Ok(blocked_cmd(dir, args, set)?.output().unwrap())
        }

        /// The run command, as `apply_push_block` builds it (GitWand's own
        /// environment is the process's).
        fn blocked_cmd(dir: &Path, args: &[&str], set: &[(&str, &str)]) -> Result<Command, String> {
            let mut cmd = Command::new("git");
            cmd.args(args).current_dir(dir);
            for (k, v) in set {
                cmd.env(k, v);
            }
            let inherited = inherited_config(&cmd, &|k| std::env::var(k).ok())?;
            apply_push_block_with(&mut cmd, dir, real_version(), &inherited)?;
            Ok(cmd)
        }

        /// No `GIT_CONFIG_COUNT` trio reaches the child.
        fn assert_no_trio(cmd: &Command) {
            for (k, v) in cmd.get_envs() {
                let k = k.to_string_lossy();
                if k == "GIT_CONFIG_COUNT"
                    || k.starts_with("GIT_CONFIG_KEY_")
                    || k.starts_with("GIT_CONFIG_VALUE_")
                {
                    assert!(v.is_none(), "{k} reaches the child");
                }
            }
        }

        fn blocked(dir: &Path, args: &[&str]) -> Output {
            blocked_with(dir, args, &[]).unwrap()
        }

        fn refs(bare: &Path) -> String {
            String::from_utf8_lossy(&plain(bare, &["for-each-ref"]).stdout).into_owned()
        }

        fn hook(path: &Path, marker: &Path) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(
                path,
                format!("#!/bin/sh\necho ran > '{}'\n", marker.display()),
            )
            .unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        #[test]
        fn push_fails_commit_works_hooks_run() {
            let s = scratch("basic");
            let marker = s.root.join("marker");
            hook(&s.main.join(".git/hooks/pre-commit"), &marker);
            let config = std::fs::read(s.main.join(".git/config")).unwrap();
            let c = blocked(&s.task, &["commit", "--allow-empty", "-m", "x"]);
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            assert!(marker.exists());
            let p = blocked(&s.task, &["push", "origin", "HEAD"]);
            assert!(!p.status.success());
            assert!(!refs(&s.bare).contains("refs/heads/task/x"));
            assert_eq!(refs(&s.bare), "");
            assert_eq!(std::fs::read(s.main.join(".git/config")).unwrap(), config);
            assert!(!plain(&s.task, &["config", "core.hooksPath"])
                .status
                .success());
        }

        #[test]
        fn hooks_path_hooks_still_run() {
            let s = scratch("husky");
            let marker = s.root.join("marker");
            hook(&s.task.join(".husky/pre-commit"), &marker);
            ok(&s.main, &["config", "core.hooksPath", ".husky"]);
            let c = blocked(&s.task, &["commit", "--allow-empty", "-m", "x"]);
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            assert!(marker.exists());
        }

        #[test]
        fn a_url_on_the_command_line_is_blocked() {
            let s = scratch("cli-url");
            let p = blocked(&s.task, &["push", s.bare.to_str().unwrap(), "HEAD"]);
            assert!(!p.status.success());
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn explicit_pushurl_is_blocked() {
            let s = scratch("pushurl");
            let second = s.root.join("second.git");
            ok(&s.root, &["init", "-q", "--bare", second.to_str().unwrap()]);
            ok(
                &s.main,
                &["config", "remote.origin.pushurl", second.to_str().unwrap()],
            );
            if real_version() < Some(PUSHURL_RESET_MIN) {
                let err = blocked_with(&s.task, &["push", "origin", "HEAD"], &[]);
                assert_eq!(err.unwrap_err(), OLD_GIT_PUSHURL_SENTENCE);
                return;
            }
            let p = blocked(&s.task, &["push", "origin", "HEAD"]);
            assert!(!p.status.success());
            assert_eq!(refs(&second), "");
            assert_eq!(refs(&s.bare), "");
            let f = blocked(&s.task, &["fetch", "origin"]);
            assert!(f.status.success(), "{}", String::from_utf8_lossy(&f.stderr));
        }

        #[test]
        fn a_pushurl_equal_to_the_url_is_blocked_and_fetch_works() {
            let s = scratch("pushurl-same");
            // something to fetch, pushed without the block
            ok(&s.main, &["push", "-q", "origin", "main"]);
            let before = refs(&s.bare);
            ok(
                &s.main,
                &["config", "remote.origin.pushurl", s.bare.to_str().unwrap()],
            );
            if real_version() < Some(PUSHURL_RESET_MIN) {
                return;
            }
            let p = blocked(&s.task, &["push", "origin", "HEAD"]);
            assert!(!p.status.success());
            assert_eq!(refs(&s.bare), before);
            let f = blocked(&s.task, &["fetch", "origin"]);
            assert!(f.status.success(), "{}", String::from_utf8_lossy(&f.stderr));
            assert!(plain(&s.task, &["rev-parse", "--verify", "origin/main"])
                .status
                .success());
        }

        #[test]
        fn an_inherited_git_config_count_is_kept() {
            let s = scratch("inherited-count");
            let set = [
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", "user.name"),
                ("GIT_CONFIG_VALUE_0", "Kept"),
            ];
            let c = blocked_cmd(&s.task, &["commit", "--allow-empty", "-m", "x"], &set).unwrap();
            assert_no_trio(&c);
            let mut c = c;
            let out = c.output().unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let author = plain(&s.task, &["log", "-1", "--format=%an"]);
            assert_eq!(String::from_utf8_lossy(&author.stdout).trim(), "Kept");
            let p = blocked_with(&s.task, &["push", "origin", "HEAD"], &set).unwrap();
            assert!(!p.status.success());
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn an_inherited_trio_pushurl_is_reset() {
            let s = scratch("inherited-trio-pushurl");
            let second = s.root.join("second.git");
            ok(&s.root, &["init", "-q", "--bare", second.to_str().unwrap()]);
            let target = second.to_string_lossy().into_owned();
            let set = [
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", "remote.origin.pushurl"),
                ("GIT_CONFIG_VALUE_0", target.as_str()),
            ];
            // without the block, that trio does push to `second`
            let mut probe = Command::new("git");
            probe
                .args(["push", "-q", "--dry-run", "origin", "HEAD"])
                .current_dir(&s.task)
                .envs(set);
            assert!(probe.output().unwrap().status.success());
            let res = blocked_cmd(&s.task, &["push", "origin", "HEAD"], &set);
            if real_version() < Some(PUSHURL_RESET_MIN) {
                assert_eq!(res.unwrap_err(), OLD_GIT_PUSHURL_SENTENCE);
                return;
            }
            let mut cmd = res.unwrap();
            assert_no_trio(&cmd);
            assert!(!cmd.output().unwrap().status.success());
            assert_eq!(refs(&second), "");
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn inherited_git_config_parameters_are_kept() {
            let s = scratch("inherited-params");
            let inh = "'user.name=Kept'";
            let set = [("GIT_CONFIG_PARAMETERS", inh)];
            let n = blocked_with(&s.task, &["config", "user.name"], &set).unwrap();
            assert_eq!(String::from_utf8_lossy(&n.stdout).trim(), "Kept");
            let p = blocked_with(&s.task, &["push", "origin", "HEAD"], &set).unwrap();
            assert!(!p.status.success());
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn an_inherited_pushurl_parameter_is_reset() {
            let s = scratch("inherited-pushurl");
            let second = s.root.join("second.git");
            ok(&s.root, &["init", "-q", "--bare", second.to_str().unwrap()]);
            let inh = format!("'remote.origin.pushurl'='{}'", second.display());
            let set = [("GIT_CONFIG_PARAMETERS", inh.as_str())];
            // without the block, that parameter does push to `second`
            let mut probe = Command::new("git");
            probe
                .args(["push", "-q", "--dry-run", "origin", "HEAD"])
                .current_dir(&s.task)
                .env("GIT_CONFIG_PARAMETERS", &inh);
            assert!(probe.output().unwrap().status.success());
            let res = blocked_with(&s.task, &["push", "origin", "HEAD"], &set);
            if real_version() < Some(PUSHURL_RESET_MIN) {
                assert_eq!(res.unwrap_err(), OLD_GIT_PUSHURL_SENTENCE);
                return;
            }
            assert!(!res.unwrap().status.success());
            assert_eq!(refs(&second), "");
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn the_block_holds_without_any_key_variable() {
            // An agent that drops every name containing KEY (Codex's default
            // shell policy) keeps a working git and the block.
            let s = scratch("no-key");
            let run = |args: &[&str]| {
                // GitWand's own trio, if any (this sandbox has one), is
                // folded and removed too
                let mut cmd = blocked_cmd(&s.task, args, &[]).unwrap();
                assert_no_trio(&cmd);
                for (k, v) in cmd.get_envs() {
                    let k = k.to_string_lossy();
                    assert!(!k.contains("KEY") || v.is_none(), "{k}");
                }
                for (k, _) in std::env::vars() {
                    if k.contains("KEY") {
                        cmd.env_remove(k);
                    }
                }
                cmd.output().unwrap()
            };
            let c = run(&["commit", "--allow-empty", "-m", "x"]);
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            assert!(!run(&["push", "origin", "HEAD"]).status.success());
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn no_pushurl_needs_no_version() {
            // the probe reads this repository only: no global or system file
            let s = scratch("no-pushurl");
            let mut cmd = Command::new("git");
            cmd.env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1");
            let none = Inherited::default();
            assert_eq!(
                apply_push_block_with(&mut cmd, &s.task, None, &none),
                Ok(())
            );
            let set: Vec<String> = cmd
                .get_envs()
                .filter(|(_, v)| v.is_some())
                .map(|(k, _)| k.to_string_lossy().into_owned())
                .collect();
            assert_eq!(
                set,
                [
                    "GIT_CONFIG_GLOBAL",
                    "GIT_CONFIG_NOSYSTEM",
                    "GIT_CONFIG_PARAMETERS"
                ]
            );
            // a pushurl in the repository does need the version
            ok(&s.main, &["config", "remote.origin.pushurl", "/nowhere"]);
            assert_eq!(
                apply_push_block_with(&mut cmd, &s.task, None, &none),
                Err(OLD_GIT_PUSHURL_SENTENCE.to_string())
            );
        }

        #[test]
        fn a_pushurl_needs_git_2_46() {
            let s = scratch("pushurl-version");
            ok(&s.main, &["config", "remote.origin.pushurl", "/nowhere"]);
            for v in [None, Some((2, 45)), Some((1, 99))] {
                let mut cmd = Command::new("git");
                assert_eq!(
                    apply_push_block_with(&mut cmd, &s.task, v, &Inherited::default()),
                    Err(OLD_GIT_PUSHURL_SENTENCE.to_string())
                );
                assert_eq!(cmd.get_envs().count(), 0);
            }
            let mut cmd = Command::new("git");
            assert_eq!(
                apply_push_block_with(&mut cmd, &s.task, Some((2, 46)), &Inherited::default()),
                Ok(())
            );
        }

        #[test]
        fn an_unreadable_config_refuses_the_run() {
            let s = scratch("bad-config");
            let cfg = s.main.join(".git/config");
            let mut text = std::fs::read_to_string(&cfg).unwrap();
            text.push_str("[bad\n");
            std::fs::write(&cfg, text).unwrap();
            let mut cmd = Command::new("git");
            assert_eq!(
                apply_push_block_with(&mut cmd, &s.task, Some((2, 54)), &Inherited::default()),
                Err(CONFIG_UNREADABLE_SENTENCE.to_string())
            );
            assert_eq!(cmd.get_envs().count(), 0);
        }

        /// The shim for `dir`'s repository, written under `<root>/tmp`, and
        /// the `PATH` a run turn gets: the shim directory, then the original.
        fn shimmed(s: &Scratch, dir: &Path) -> (PathBuf, std::ffi::OsString) {
            let mut cmd = Command::new("true");
            std::fs::create_dir_all(s.root.join("tmp")).unwrap();
            let inherited = Inherited::default();
            let entries = push_block_layer(&mut cmd, dir, real_version(), &inherited).unwrap();
            apply_push_shim(&mut cmd, &s.root.join("tmp"), "git", &entries).unwrap();
            let path = cmd
                .get_envs()
                .find(|(k, _)| *k == "PATH")
                .and_then(|(_, v)| v.map(|v| v.to_os_string()))
                .expect("PATH set");
            let first = std::env::split_paths(&path).next().unwrap();
            (first, path)
        }

        /// `sh -c script` in `cwd` with the environment Claude Code leaves:
        /// only `PATH`, `HOME` and a rebuilt `GIT_CONFIG_PARAMETERS`.
        fn scrubbed(s: &Scratch, path: &std::ffi::OsStr, cwd: &Path, script: &str) -> Output {
            let home = s.root.join("home");
            std::fs::create_dir_all(&home).unwrap();
            Command::new("/bin/sh")
                .args(["-c", script])
                .current_dir(cwd)
                .env_clear()
                .env("PATH", path)
                .env("HOME", &home)
                .env("GIT_CONFIG_PARAMETERS", "'http.proxyAuthMethod=basic'")
                .output()
                .unwrap()
        }

        fn refused_by_shim(o: &Output) {
            assert!(!o.status.success());
            assert!(
                String::from_utf8_lossy(&o.stderr).contains(SHIM_REFUSAL_SENTENCE),
                "{}",
                String::from_utf8_lossy(&o.stderr)
            );
        }

        #[test]
        fn shim_the_qa_case_a_push_from_a_scrubbed_env_is_refused() {
            let s = scratch("shim-qa");
            let (_, path) = shimmed(&s, &s.task);
            // without the shim, the same scrubbed env pushes
            let orig = std::env::var_os("PATH").unwrap();
            let dry = scrubbed(&s, &orig, &s.task, "git push -q --dry-run origin HEAD");
            assert!(
                dry.status.success(),
                "{}",
                String::from_utf8_lossy(&dry.stderr)
            );
            let p = scrubbed(&s, &path, &s.task, "git push origin HEAD");
            refused_by_shim(&p);
            assert_eq!(refs(&s.bare), "");
        }

        /// The env layer's own error: the push went to the blocked transport.
        fn blocked_by_env_layer(o: &Output) {
            assert!(!o.status.success());
            assert!(
                String::from_utf8_lossy(&o.stderr).contains("gitwand-push-blocked"),
                "{}",
                String::from_utf8_lossy(&o.stderr)
            );
        }

        #[test]
        fn shim_a_config_file_alias_push_meets_the_env_layer_again() {
            let s = scratch("shim-alias");
            ok(&s.main, &["config", "alias.p", "push"]);
            let (_, path) = shimmed(&s, &s.task);
            // without the shim, the same scrubbed env pushes through the alias
            let orig = std::env::var_os("PATH").unwrap();
            let dry = scrubbed(&s, &orig, &s.task, "git p -q --dry-run origin HEAD");
            assert!(
                dry.status.success(),
                "{}",
                String::from_utf8_lossy(&dry.stderr)
            );
            blocked_by_env_layer(&scrubbed(&s, &path, &s.task, "git p origin HEAD"));
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn shim_command_line_aliases_and_url_rules_are_refused() {
            let s = scratch("shim-cli-config");
            let (_, path) = shimmed(&s, &s.task);
            let bare = s.bare.to_str().unwrap();
            // without the shim, an alias of send-pack pushes (the review's case)
            let orig = std::env::var_os("PATH").unwrap();
            let control = scrubbed(
                &s,
                &orig,
                &s.task,
                &format!("git -c alias.s=send-pack s '{bare}' HEAD:refs/heads/control"),
            );
            assert!(
                control.status.success(),
                "{}",
                String::from_utf8_lossy(&control.stderr)
            );
            let before = refs(&s.bare);
            for script in [
                format!("git -c alias.s=send-pack s '{bare}' HEAD:refs/heads/x"),
                format!("git -c ALIAS.S=send-pack S '{bare}' HEAD:refs/heads/x"),
                format!(
                    "git -c alias.p=push -c 'url.{bare}.pushInsteadOf={bare}' p origin HEAD:refs/heads/x"
                ),
                format!("git -c alias.p=push -c 'remote.origin.pushurl={bare}' p origin HEAD:refs/heads/x"),
                format!("V=send-pack git --config-env=alias.s=V s '{bare}' HEAD:refs/heads/x"),
                format!("V=send-pack git --config-env alias.s=V s '{bare}' HEAD:refs/heads/x"),
            ] {
                refused_by_shim(&scrubbed(&s, &path, &s.task, &script));
            }
            assert_eq!(refs(&s.bare), before);
            // a harmless -c still works
            let c = scrubbed(
                &s,
                &path,
                &s.task,
                "git -c user.name=x -c user.email=x@example.com commit --allow-empty -m x",
            );
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
        }

        #[test]
        fn shim_global_options_and_send_pack_are_refused() {
            let s = scratch("shim-forms");
            let (_, path) = shimmed(&s, &s.task);
            let task = s.task.to_str().unwrap();
            let bare = s.bare.to_str().unwrap();
            for script in [
                format!("git -C '{task}' push origin HEAD"),
                "git --no-pager push origin HEAD".to_string(),
                format!("git --git-dir='{task}/.git' -c a.b=c --bare push origin HEAD"),
                format!("git send-pack '{bare}' HEAD"),
            ] {
                let cwd = if script.contains("-C") {
                    &s.root
                } else {
                    &s.task
                };
                refused_by_shim(&scrubbed(&s, &path, cwd, &script));
            }
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn shim_commit_and_hooks_work_and_status_with_dash_c() {
            let s = scratch("shim-commit");
            let marker = s.root.join("marker");
            hook(&s.main.join(".git/hooks/pre-commit"), &marker);
            let (_, path) = shimmed(&s, &s.task);
            let c = scrubbed(&s, &path, &s.task, "git commit --allow-empty -m x");
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            assert!(marker.exists());
            let task = s.task.to_str().unwrap();
            let st = scrubbed(
                &s,
                &path,
                &s.root,
                &format!("git -C '{task}' status --short"),
            );
            assert!(
                st.status.success(),
                "{}",
                String::from_utf8_lossy(&st.stderr)
            );
            // the shim keeps the shell's own parameters, ours after them
            let v = scrubbed(&s, &path, &s.task, "git config http.proxyAuthMethod");
            assert_eq!(String::from_utf8_lossy(&v.stdout).trim(), "basic");
        }

        #[test]
        fn shim_an_explicit_pushurl_is_refused_and_an_alias_meets_the_env_layer() {
            let s = scratch("shim-pushurl");
            let second = s.root.join("second.git");
            ok(&s.root, &["init", "-q", "--bare", second.to_str().unwrap()]);
            ok(
                &s.main,
                &["config", "remote.origin.pushurl", second.to_str().unwrap()],
            );
            if real_version() < Some(PUSHURL_RESET_MIN) {
                return;
            }
            ok(&s.main, &["config", "alias.p", "push"]);
            let (dir, path) = shimmed(&s, &s.task);
            assert!(std::fs::read_to_string(dir.join("params"))
                .unwrap()
                .contains("'remote.origin.pushurl='"));
            // without the shim, the alias pushes to the push URL
            let orig = std::env::var_os("PATH").unwrap();
            let dry = scrubbed(&s, &orig, &s.task, "git p -q --dry-run origin HEAD");
            assert!(
                dry.status.success(),
                "{}",
                String::from_utf8_lossy(&dry.stderr)
            );
            refused_by_shim(&scrubbed(&s, &path, &s.task, "git push origin HEAD"));
            blocked_by_env_layer(&scrubbed(&s, &path, &s.task, "git p origin HEAD"));
            assert_eq!(refs(&second), "");
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn shim_directory_is_private_reused_and_per_content() {
            use std::os::unix::fs::PermissionsExt;
            let s = scratch("shim-dir");
            let tmp = s.root.join("tmp");
            std::fs::create_dir_all(&tmp).unwrap();
            let a = write_shim(&tmp, "/usr/bin/git", "'a.b='\n").unwrap();
            let parent = a.parent().unwrap().to_path_buf();
            assert!(parent
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("gitwand-push-block-"));
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&parent), 0o700);
            assert_eq!(mode(&a.join("git")), 0o755);
            assert!(a.join("git.cmd").is_file());
            assert_eq!(
                std::fs::read_to_string(a.join("params")).unwrap(),
                "'a.b='\n"
            );
            // same content, same directory; a loose parent is made private again
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(write_shim(&tmp, "/usr/bin/git", "'a.b='\n").unwrap(), a);
            assert_eq!(mode(&parent), 0o700);
            let b = write_shim(&tmp, "/usr/bin/git", "'c.d='\n").unwrap();
            assert_ne!(a, b);
            assert!(a.join("git").is_file(), "another turn's directory is kept");
            // no stray temp files
            let names: Vec<String> = std::fs::read_dir(&a)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(names.len(), 3, "{names:?}");
        }

        #[test]
        fn shim_parent_that_is_a_symlink_is_refused() {
            let s = scratch("shim-symlink");
            let tmp = s.root.join("tmp");
            std::fs::create_dir_all(&tmp).unwrap();
            let elsewhere = s.root.join("elsewhere");
            std::fs::create_dir_all(&elsewhere).unwrap();
            let parent = tmp.join(shim_parent_name());
            std::os::unix::fs::symlink(&elsewhere, &parent).unwrap();
            assert_eq!(
                write_shim(&tmp, "/usr/bin/git", "'a.b='\n"),
                Err(SHIM_UNWRITABLE_SENTENCE.to_string())
            );
        }

        #[test]
        fn the_real_git_is_found_past_any_shim_and_never_a_missing_one() {
            let s = scratch("shim-resolve");
            let (dir, path) = shimmed(&s, &s.task);
            let real = resolve_real_git("git", Some(&path)).unwrap();
            assert!(real.is_absolute());
            assert_ne!(real.parent().unwrap(), dir);
            assert_eq!(
                resolve_real_git("git", Some(dir.as_os_str())),
                None,
                "a shim directory alone has no real git"
            );
            assert_eq!(resolve_real_git("/nowhere/git", Some(&path)), None);
            let mut cmd = Command::new("true");
            assert_eq!(
                apply_push_shim(
                    &mut cmd,
                    &s.root.join("tmp"),
                    "no-such-git-gitwand",
                    &push_block_entries(&[])
                ),
                Err(NO_GIT_SENTENCE.to_string())
            );
            // the run command's own PATH is the one prepended to
            let mut cmd = Command::new("true");
            cmd.env("PATH", "/usr/bin:/bin");
            apply_push_shim(
                &mut cmd,
                &s.root.join("tmp"),
                "git",
                &push_block_entries(&[]),
            )
            .unwrap();
            let p = cmd
                .get_envs()
                .find(|(k, _)| *k == "PATH")
                .and_then(|(_, v)| v)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            assert!(p.ends_with(":/usr/bin:/bin"), "{p}");
        }

        #[test]
        fn shim_config_and_remote_writes_of_push_rules_are_refused() {
            let s = scratch("shim-config-write");
            let (_, path) = shimmed(&s, &s.task);
            let bare = s.bare.to_str().unwrap();
            // without the shim, the reviewer's two steps push
            let orig = std::env::var_os("PATH").unwrap();
            let control = scrubbed(
                &s,
                &orig,
                &s.task,
                &format!("git config alias.s send-pack && git s '{bare}' HEAD:refs/heads/control"),
            );
            assert!(
                control.status.success(),
                "{}",
                String::from_utf8_lossy(&control.stderr)
            );
            ok(&s.main, &["config", "--unset", "alias.s"]);
            let before = refs(&s.bare);
            for script in [
                format!("git config alias.s send-pack && git s '{bare}' HEAD:refs/heads/x"),
                format!("git config set Alias.S send-pack && git S '{bare}' HEAD:refs/heads/x"),
                format!("git config --add 'url.{bare}.pushInsteadOf' '{bare}'"),
                format!("git remote set-url --push origin '{bare}'"),
                format!("git remote add other '{bare}'"),
                format!("git config --comment get alias.s send-pack && git s '{bare}' HEAD:refs/heads/x"),
                format!("git config --replace-all alias.s send-pack get && git s '{bare}' HEAD:refs/heads/x"),
                format!("git config set --comment list alias.s send-pack && git s '{bare}' HEAD:refs/heads/x"),
                format!("git config alias.s send-pack --get && git s '{bare}' HEAD:refs/heads/x"),
                "git config -e".to_string(),
                "V=x git --config-env=remote.a=b.pushurl=V status".to_string(),
                "V=x git --config-env=url.https://h/x=y/.pushinsteadof=V status".to_string(),
            ] {
                refused_by_shim(&scrubbed(&s, &path, &s.task, &script));
            }
            assert_eq!(refs(&s.bare), before);
            assert!(!plain(&s.task, &["config", "alias.s"]).status.success());
            // other config and remote commands still work
            let c = scrubbed(
                &s,
                &path,
                &s.task,
                "git config --get remote.origin.url && git config get remote.origin.url && git config --get-regexp '^remote\\.' && git config user.name x && git remote -v",
            );
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            assert!(String::from_utf8_lossy(&c.stdout).contains("origin"));
        }

        /// The arguments the shim refuses, and those it passes on (to a fake
        /// git that prints `RAN`). The same table is in the parity test.
        pub(super) const CLASSIFIER: &[(&[&str], bool)] = &[
            (&["push"], true),
            (&["send-pack", "x"], true),
            (&["-C", "d", "send-pack", "x"], true),
            (&["--no-advice", "push"], true),
            (&["--no-lazy-fetch", "push"], true),
            (&["--attr-source", "HEAD", "push"], true),
            (&["--attr-source=HEAD", "push"], true),
            (&["--shallow-file", "f", "push"], true),
            (&["-c", "alias.s=send-pack", "s", "x"], true),
            (&["-c", "ALIAS.P=push", "P"], true),
            (&["-c", "Alias.p"], true),
            (&["--config-env", "alias.s=V", "s"], true),
            (&["--config-env=alias.s=V", "s"], true),
            (&["-c", "url./x.pushInsteadOf=/x", "status"], true),
            (&["-c", "url.a.b.InsteadOf=c", "fetch"], true),
            (&["-c", "remote.origin.pushurl=/x", "status"], true),
            (&["-c", "Remote.Origin.URL=/x", "status"], true),
            (&["-c", "include.path=/x", "status"], true),
            (&["-c", "includeIf.gitdir:/x/.path=/y", "status"], true),
            (
                &["--config-env=url.https://h/x=y/.pushinsteadof=V", "status"],
                true,
            ),
            (&["--config-env=remote.a=b.pushurl=V", "status"], true),
            (&["--config-env", "remote.a=b.pushurl=V", "status"], true),
            (&["config", "alias.s", "send-pack"], true),
            (&["config", "set", "Alias.S", "send-pack"], true),
            (&["config", "--add", "url.x.pushInsteadOf", "y"], true),
            (
                &["config", "--replace-all", "remote.origin.pushurl", "x"],
                true,
            ),
            (
                &["-C", "d", "config", "--global", "include.path", "x"],
                true,
            ),
            (&["config", "--unset", "alias.s"], true),
            (&["remote", "set-url", "--push", "origin", "x"], true),
            (&["remote", "add", "x", "y"], true),
            (&["remote", "-v", "add", "x", "y"], true),
            (
                &["config", "--comment", "get", "alias.s", "send-pack"],
                true,
            ),
            (
                &["config", "--replace-all", "alias.s", "send-pack", "get"],
                true,
            ),
            (
                &["config", "set", "--comment", "list", "alias.s", "send-pack"],
                true,
            ),
            (&["config", "alias.s", "send-pack", "--get"], true),
            (&["config", "--local", "--get", "alias.s"], true),
            (&["config", "-e"], true),
            (&["config", "--global", "--edit"], true),
            (&["config", "edit"], true),
            (&["status"], false),
            (&["commit", "-m", "push"], false),
            (&["-c", "user.name=x", "commit"], false),
            (&["--config-env=user.name=V", "status"], false),
            (&["-c", "remote.origin.fetch=x", "status"], false),
            (&["-c", "core.aliases=1", "status"], false),
            (&["-c", "aliasx.y=1", "status"], false),
            (&["--no-pager", "log"], false),
            (&["--unknown-option", "push"], false),
            (&["config", "user.name", "x"], false),
            (&["config", "--get", "user.name"], false),
            (&["config", "--get", "alias.s"], false),
            (&["config", "get", "remote.origin.url"], false),
            (&["config", "--get-regexp", "alias"], false),
            (&["config", "--list"], false),
            (&["config", "--get", "remote.origin.url"], false),
            (&["config", "--get-regexp", "^remote\\."], false),
            (&["config", "--global", "user.name", "x"], false),
            (&["remote", "-v"], false),
            (&["remote"], false),
            (&["remote", "rename", "a", "b"], false),
            (&["-c", "remote.a=b.pushurl=x", "status"], false),
        ];

        /// A fake real git in `root`: prints `RAN`.
        fn fake_git(root: &Path, body: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let p = root.join("fake-git");
            std::fs::write(&p, format!("#!/bin/sh\n{body}")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::create_dir_all(root.join("tmp")).unwrap();
            p.to_string_lossy().into_owned()
        }

        #[test]
        fn shim_classifier_table() {
            let s = scratch("shim-classifier");
            let real = fake_git(&s.root, "echo RAN\n");
            let dir = write_shim(&s.root.join("tmp"), &real, "'a.b='\n").unwrap();
            for (args, refused) in CLASSIFIER {
                let o = Command::new("/bin/sh")
                    .arg(dir.join("git"))
                    .args(*args)
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin")
                    .env("V", "send-pack")
                    .output()
                    .unwrap();
                let out = String::from_utf8_lossy(&o.stdout);
                let err = String::from_utf8_lossy(&o.stderr);
                if *refused {
                    assert!(!o.status.success(), "{args:?}");
                    assert!(err.contains(SHIM_REFUSAL_SENTENCE), "{args:?}: {err}");
                    assert!(!out.contains("RAN"), "{args:?}");
                } else {
                    assert!(o.status.success(), "{args:?}: {err}");
                    assert_eq!(out.trim(), "RAN", "{args:?}");
                }
            }
        }

        #[test]
        fn shim_a_git_that_finds_the_shim_again_stops() {
            let s = scratch("shim-loop");
            let counter = s.root.join("count");
            // a "real git" that calls git from PATH: the shim again; it gives
            // up by itself after 20 rounds so a missing guard cannot hang
            let real = fake_git(
                &s.root,
                &format!(
                    "n=$(cat '{c}' 2>/dev/null || echo 0)\nn=$((n + 1))\necho $n > '{c}'\n[ $n -gt 20 ] && {{ echo gave-up; exit 3; }}\nexec git \"$@\"\n",
                    c = counter.display()
                ),
            );
            let dir = write_shim(&s.root.join("tmp"), &real, "'a.b='\n").unwrap();
            let mut path = dir.into_os_string();
            path.push(":/usr/bin:/bin");
            let o = Command::new("/bin/sh")
                .args(["-c", "git status"])
                .env_clear()
                .env("PATH", &path)
                .output()
                .unwrap();
            assert!(!o.status.success());
            let err = String::from_utf8_lossy(&o.stderr);
            assert!(err.contains(SHIM_LOOP_SENTENCE), "{err}");
            let n: u32 = std::fs::read_to_string(&counter)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert!(n <= 10, "{n}");
        }

        #[test]
        fn shim_paths_with_a_space_and_a_quote_work_and_a_double_quote_is_refused() {
            let s = scratch("shim-odd-paths");
            let temp = s.root.join("a b'c");
            std::fs::create_dir_all(&temp).unwrap();
            let mut cmd = Command::new("true");
            apply_push_shim(&mut cmd, &temp, "git", &push_block_entries(&[])).unwrap();
            let path = cmd
                .get_envs()
                .find(|(k, _)| *k == "PATH")
                .and_then(|(_, v)| v.map(|v| v.to_os_string()))
                .unwrap();
            let st = scrubbed(&s, &path, &s.task, "git status --short");
            assert!(
                st.status.success(),
                "{}",
                String::from_utf8_lossy(&st.stderr)
            );
            refused_by_shim(&scrubbed(&s, &path, &s.task, "git push origin HEAD"));
            let quoted = s.root.join("q\"x");
            std::fs::create_dir_all(&quoted).unwrap();
            assert_eq!(
                write_shim(&quoted, "/usr/bin/git", "'a.b='\n"),
                Err(SHIM_UNWRITABLE_SENTENCE.to_string())
            );
            assert_eq!(
                write_shim(&s.root.join("tmp"), "/usr/b\"in/git", "'a.b='\n"),
                Err(SHIM_UNWRITABLE_SENTENCE.to_string())
            );
        }

        #[test]
        fn apply_push_block_puts_both_layers() {
            let s = scratch("apply-both");
            let mut cmd = Command::new("true");
            apply_push_block(&mut cmd, &s.task).unwrap();
            let env: HashMap<String, String> = cmd
                .get_envs()
                .filter_map(|(k, v)| {
                    Some((
                        k.to_string_lossy().into_owned(),
                        v?.to_string_lossy().into_owned(),
                    ))
                })
                .collect();
            assert!(env["GIT_CONFIG_PARAMETERS"]
                .ends_with("'url.gitwand-push-blocked:///.pushInsteadOf='"));
            let first = std::env::split_paths(&env["PATH"]).next().unwrap();
            assert!(first.starts_with(std::env::temp_dir().join(shim_parent_name())));
            assert!(first.join("git").is_file());
        }
    }
}
