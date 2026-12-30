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
//!    `git.cmd` for cmd and PowerShell, `params`, the block's own entries,
//!    `cmds`, the real git's own commands from `git --list-cmds=main,others`
//!    when the shim is written (helpers and the `git-<name>` programs then on
//!    `PATH` included), and, on Unix, `exec/`, the exec-path mirror),
//!    prepended to the turn's `PATH`. After git's global options it runs the
//!    subcommand only when it is in `cmds`, so an alias never runs (git's own
//!    commands always win over an alias of the same name); it refuses `push`,
//!    `send-pack` and `http-push` by name, an unknown global option, and
//!    `--exec-path=<dir>` (it changes where git finds its commands); with no
//!    subcommand (`git --version`, `git --help`, a bare `--exec-path`) git
//!    runs. A git that cannot list its commands (before 2.18) or tell its
//!    exec path refuses the turn (`SHIM_NO_LIST_SENTENCE`). It runs the
//!    command with the real git (an absolute path) after appending the
//!    block's entries to whatever `GIT_CONFIG_PARAMETERS` the shell has then;
//!    a shim that finds itself again more than 8 deep (a configured git that
//!    calls `git`) stops. QA found that Claude Code rebuilds
//!    `GIT_CONFIG_PARAMETERS` in its tool shells (and drops
//!    `GIT_CONFIG_GLOBAL` and the `GIT_CONFIG_COUNT` trio), while a directory
//!    prepended to `PATH` survives.
//! 3. The exec-path mirror (Unix): git puts its exec path ahead of `PATH` for
//!    every program it starts (`rebase --exec`, `bisect run`, `submodule
//!    foreach`, hooks, its own `git` calls), so those found the real git. The
//!    shim runs the real git with `GIT_EXEC_PATH` set to `exec/`, a mirror of
//!    the real exec path (`git --exec-path`): a symlink per entry, except
//!    `git`, a symlink to the shim, and `git-push`, `git-send-pack` and
//!    `git-http-push`, refusing stubs. Every `git` a child of git runs is the
//!    shim again. The exec path and its entries are part of the directory's
//!    hash, so a changed git gets a new mirror.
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
//!   shim: then `git send-pack <url>`, an alias, or a cleared environment get
//!   through (the env layer still applies otherwise);
//! - on Windows there is no mirror (no symlinks without privileges): a
//!   command git itself runs (`rebase --exec`, a hook) finds the real git
//!   first, so only the env layer holds there, and a cleared environment
//!   gets through;
//! - on Windows only (no mirror), `GIT_CONFIG_GLOBAL` /
//!   `GIT_CONFIG_PARAMETERS` / `GIT_CONFIG_COUNT` set by the shell to bring a
//!   URL rule or a push URL to a git that git itself runs; on Unix every
//!   command config can make git run (hooks, editor, credential helper,
//!   `core.sshCommand`, pager) is a child of git, so it meets the mirror;
//! - a `git-<name>` program already on the run's `PATH` when the turn starts
//!   runs, and one that publishes with its own network code (`git lfs push`,
//!   a libgit2 or go-git tool) is not stopped, like `gh`;
//! - a `git-<name>` program added to `PATH` after the turn started is not in
//!   `cmds`: the shim refuses it;
//! - `git.cmd`: cmd splits unquoted words at `=`, `,`, `;` and git does not,
//!   so after an option that takes a value it takes the first command among
//!   the next words as the subcommand: an unquoted value holding one of those
//!   characters and a command name (`-c x.y=status s`) hides the subcommand
//!   git runs, which may be an alias; it has not been run on Windows by the
//!   tests (its text is);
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
    "A remote of this repository has its own push URL: blocking its pushes needs Git 2.46 or later.";

pub(crate) const CONFIG_UNREADABLE_SENTENCE: &str =
    "GitWand could not read this repository's Git configuration, so it cannot hold this session's git commands.";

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
    push_block_layer(cmd, cwd, git, inherited, &[]).map(|_| ())
}

/// What the block holds in a session. A run never pushes; a task's guardrails
/// can hold its commits too, and either of them in its agent tabs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Guard {
    pub(crate) push: bool,
    pub(crate) commit: bool,
    /// An agent tab, not a background run: only the sentences differ.
    pub(crate) tab: bool,
}

impl Guard {
    /// What every background run gets, whatever its task's guardrails say.
    pub(crate) const RUN: Guard = Guard {
        push: true,
        commit: false,
        tab: false,
    };

    /// The rule that refuses the git command `name`, if one does.
    fn refuses(self, name: &str) -> Option<&'static str> {
        if self.push && PUSH_COMMANDS.contains(&name) {
            Some("push")
        } else if self.commit && COMMIT_COMMANDS.contains(&name) {
            Some("commit")
        } else {
            None
        }
    }

    /// `(rule, its commands)` for each rule that holds.
    fn refused(self) -> Vec<(&'static str, &'static [&'static str])> {
        let mut out: Vec<(&'static str, &'static [&'static str])> = Vec::new();
        if self.push {
            out.push(("push", &PUSH_COMMANDS));
        }
        if self.commit {
            out.push(("commit", &COMMIT_COMMANDS));
        }
        out
    }

    /// What the agent reads when `rule` refuses it (`other`: an alias or an
    /// option git does not know).
    pub(crate) fn sentence(self, rule: &str) -> &'static str {
        match rule {
            "commit" => COMMIT_REFUSAL_SENTENCE,
            "push" if self.tab => PUSH_REFUSAL_SENTENCE,
            "push" => SHIM_REFUSAL_SENTENCE,
            _ if self.tab || !self.push => OTHER_REFUSAL_SENTENCE,
            _ => SHIM_REFUSAL_SENTENCE,
        }
    }
}

/// The env layer of [`apply_push_block_with`], returning the block's own
/// entries (what the `git` shim appends again). `who`: the project's identity
/// (`identity_entries`). On Windows it stays in the environment: a name in the
/// `params` file would go through cmd, its code page and its quoting.
pub(crate) fn push_block_layer(
    cmd: &mut Command,
    cwd: &Path,
    git: Option<(u32, u32)>,
    inherited: &Inherited,
    who: &[(String, String)],
) -> Result<Vec<(String, String)>, String> {
    let remotes = remotes_with_pushurl(cwd, cmd, inherited)?;
    if !remotes.is_empty() && !git.is_some_and(|v| v >= PUSHURL_RESET_MIN) {
        return Err(OLD_GIT_PUSHURL_SENTENCE.to_string());
    }
    let block = push_block_entries(&remotes);
    let entries = [who, block.as_slice()].concat();
    let env = push_block_env(inherited.params.as_deref(), &entries);
    set_env_config(cmd, inherited, Some(&env[0].1));
    Ok(if cfg!(windows) { block } else { entries })
}

/// The version each git binary gave, by its path.
type GitVersions = HashMap<String, Option<(u32, u32)>>;

/// The version of the configured git binary, asked once per binary.
fn git_version() -> Option<(u32, u32)> {
    static CACHE: OnceLock<Mutex<GitVersions>> = OnceLock::new();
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

/// Puts the block `guard` on `cmd`, both layers, or refuses the session: the
/// env layer when pushes are held, then the `git` shim first on its `PATH`.
/// Without it only commits are held: there is nobody to name them by `who`.
pub(crate) fn apply_guard(
    cmd: &mut Command,
    cwd: &Path,
    guard: Guard,
    who: &[(String, String)],
) -> Result<(), String> {
    let entries = if guard.push {
        let inherited = inherited_config(cmd, &|k| std::env::var(k).ok())?;
        push_block_layer(cmd, cwd, git_version(), &inherited, who)?
    } else {
        Vec::new()
    };
    apply_push_shim(
        cmd,
        &shim_home()?,
        &crate::git::git_binary(),
        &entries,
        guard,
    )
}

/// Where the shims are: GitWand's own data, not the temp folder, which the
/// system empties of files unused for a few days while a tab may still be open.
/// Without its files, a session would find the system's git.
fn shim_home() -> Result<PathBuf, String> {
    #[cfg(test)]
    return Ok(std::env::temp_dir());
    #[cfg(not(test))]
    {
        let store = super::guardrails::store_path();
        let home = store.parent().ok_or(SHIM_UNWRITABLE_SENTENCE)?;
        std::fs::create_dir_all(home).map_err(|_| SHIM_UNWRITABLE_SENTENCE)?;
        Ok(home.to_path_buf())
    }
}

// ── The `git` shim (second layer) ──────────────────────────────────────────

/// What the shim prints when it refuses a push.
pub(crate) const SHIM_REFUSAL_SENTENCE: &str =
    "GitWand blocks pushes from background runs: this run cannot push. Leave the push to the person.";

/// What the shim prints when it refuses a push in an agent tab.
pub(crate) const PUSH_REFUSAL_SENTENCE: &str =
    "GitWand guardrail: this task does not push. Leave the push to the person.";

/// What the shim prints when it refuses a command that commits.
pub(crate) const COMMIT_REFUSAL_SENTENCE: &str =
    "GitWand guardrail: this task does not commit. Leave the changes uncommitted: the person commits.";

/// What the shim prints for an alias, or an option it cannot read past.
pub(crate) const OTHER_REFUSAL_SENTENCE: &str =
    "GitWand guardrail: git runs only its own commands in this session, not an alias or an option GitWand does not know.";

/// The file a session's shim adds a line to when it refuses:
/// `<rule>\t<command>`, the command only when it is one refused by name.
pub(crate) const GUARD_LOG_ENV: &str = "GITWAND_GUARD_LOG";

/// The turn is refused: no real git to put behind the shim.
pub(crate) const NO_GIT_SENTENCE: &str =
    "GitWand could not find the git program, so it cannot hold this session's git commands.";

/// The turn is refused: the shim directory could not be prepared.
pub(crate) const SHIM_UNWRITABLE_SENTENCE: &str =
    "GitWand could not write the git wrapper that holds this session's git commands.";

/// What the shim prints when its `params` file cannot be read.
pub(crate) const SHIM_BROKEN_SENTENCE: &str =
    "GitWand's git wrapper could not read its settings, so this session cannot use git.";

/// The shim directories live in `<GitWand's data>/<prefix><uid or user name>/`,
/// the refusal logs in the folder of that name in the temp folder, where a
/// sandboxed agent may write.
const SHIM_PARENT_PREFIX: &str = "gitwand-push-block-";

/// Bumped when the shim text changes, so a new text gets a new directory.
const SHIM_FORMAT: &str = "gitwand-push-shim-9";

/// What the shim prints when the real git it runs finds the shim again.
pub(crate) const SHIM_LOOP_SENTENCE: &str =
    "GitWand's git wrapper found itself instead of git, so this session cannot use git.";

/// The turn is refused: the real git could not list its own commands.
pub(crate) const SHIM_NO_LIST_SENTENCE: &str =
    "GitWand could not list the commands of this git, so it cannot hold this session's git commands.";

/// How many shims deep a git call may go before the shim stops (a configured
/// git that is a wrapper calling `git` from `PATH` would find the shim again).
const SHIM_MAX_DEPTH: u32 = 8;

/// What the real git is asked for: its commands, without aliases. Helpers
/// (`submodule--helper`, `checkout--worker`, …) are kept: git runs them
/// through `git`, which is the shim again for its children (the mirror).
pub(crate) const SHIM_LIST_CMDS: &str = "--list-cmds=main,others";

/// Global options git reads before its subcommand: those that take the next
/// argument; the `=` forms; and those that take none (`--exec-path` alone
/// prints a path; `--exec-path=<dir>` is refused, it changes where git finds
/// its commands). Anything else that starts with `-` is refused, except the
/// options that run no command ([`SHIM_NO_COMMAND`]).
const SHIM_OPTS_WITH_ARG: [&str; 8] = [
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
    "--attr-source",
    "--shallow-file",
];
const SHIM_OPTS_EQ: [&str; 6] = [
    "--git-dir=",
    "--work-tree=",
    "--namespace=",
    "--config-env=",
    "--attr-source=",
    // git before 2.40 passes it to its own submodule commands
    "--super-prefix=",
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

/// Options in place of a subcommand that run no command of the user's.
const SHIM_NO_COMMAND: [&str; 8] = [
    "--version",
    "-v",
    "--help",
    "-h",
    "--html-path",
    "--man-path",
    "--info-path",
    "--list-cmds=*",
];

/// Commands refused by name when pushes are held, and left out of `cmds`. The remote helpers (`remote-https`, …) stay: git runs them
/// through `git` to fetch, and they push only through `git send-pack`.
const PUSH_COMMANDS: [&str; 3] = ["push", "send-pack", "http-push"];

/// Commands refused by name when commits are held. `merge`, `pull` and
/// `rebase` are not: they integrate commits that exist. A step of theirs that
/// starts `git commit` itself (a reworded commit) is refused.
const COMMIT_COMMANDS: [&str; 8] = [
    "commit",
    "commit-tree",
    "cherry-pick",
    "revert",
    "am",
    "history",
    "replay",
    "fast-import",
];

/// Of them, those that leave an operation without committing anything, alone
/// after the command: not refused (`sh` wrapper only).
const COMMIT_UNDO: [&str; 3] = ["cherry-pick", "revert", "am"];

/// One entry of the exec-path mirror: a symlink to `target`, or the refusing
/// stub ([`mirror_stub`]).
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum MirrorEntry {
    Link(String),
    Refuse,
}

/// The exec-path mirror for the real git's exec path `exec_path`, whose
/// entries are `names`: each name a symlink to its entry, except `git`, a
/// symlink to the shim `shim_git` (there even when the exec path has none),
/// and the commands `guard` refuses, refusing stubs. Sorted by name.
pub(crate) fn mirror_plan(
    exec_path: &str,
    names: &[String],
    shim_git: &str,
    guard: Guard,
) -> Vec<(String, MirrorEntry)> {
    let mut names: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| !n.is_empty() && *n != "." && *n != ".." && !n.contains(['/', '\\']))
        .collect();
    if !names.contains(&"git") {
        names.push("git");
    }
    names.sort_unstable();
    names.dedup();
    names
        .into_iter()
        .map(|n| {
            let entry = if n == "git" {
                MirrorEntry::Link(shim_git.to_string())
            } else if n
                .strip_prefix("git-")
                .is_some_and(|c| guard.refuses(c).is_some())
            {
                MirrorEntry::Refuse
            } else {
                MirrorEntry::Link(format!("{exec_path}/{n}"))
            };
            (n.to_string(), entry)
        })
        .collect()
}

/// The `sh` lines that refuse: the log's line (`$1` rule, `$2` command) when
/// the session has a log, then the sentence `$3`, then exit 1.
const SH_REFUSE: &str = "\
gw_refuse() {\n\
\tif [ -n \"${GITWAND_GUARD_LOG:-}\" ]; then\n\
\t\t{ printf '%s\\t%s\\n' \"$1\" \"$2\" >>\"$GITWAND_GUARD_LOG\"; } 2>/dev/null\n\
\tfi\n\
\tprintf '%s\\n' \"$3\" >&2\n\
\texit 1\n\
}\n";

/// The refusing stub of the mirror for `name` (`git-push` called by its
/// dashed name).
pub(crate) fn mirror_stub(name: &str, guard: Guard) -> String {
    let command = name.strip_prefix("git-").unwrap_or(name);
    let rule = guard.refuses(command).unwrap_or("other");
    format!(
        "#!/bin/sh\n{SH_REFUSE}gw_refuse {rule} {command} {}\n",
        sh_quote(guard.sentence(rule))
    )
}

/// What the mirror adds to the shim directory's hash: the exec path and its
/// entries (empty without a mirror).
pub(crate) fn mirror_key(exec_path: &str, names: &[String]) -> String {
    let mut n: Vec<&str> = names.iter().map(String::as_str).collect();
    n.sort_unstable();
    format!("{exec_path}\0{}", n.join("\n"))
}

/// The `cmds` file from the real git's `--list-cmds` output: each name made
/// of `A-Z a-z 0-9 . _ -`, not refused by `guard`, once, in order, one per line.
pub(crate) fn shim_cmds(list_output: &str, guard: Guard) -> String {
    let mut seen: Vec<&str> = Vec::new();
    for name in list_output.lines().map(str::trim) {
        let plain = !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        if plain && guard.refuses(name).is_none() && !seen.contains(&name) {
            seen.push(name);
        }
    }
    seen.iter().map(|n| format!("{n}\n")).collect()
}

/// A path in `git.cmd`: cmd reads `%` as a variable, so it is written `%%`.
fn cmd_path(s: &str) -> String {
    s.replace('%', "%%")
}

/// The four files of a shim directory.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ShimFiles {
    /// `git`: a POSIX `sh` script.
    pub(crate) git: String,
    /// `git.cmd`: for cmd and PowerShell on Windows.
    pub(crate) git_cmd: String,
    /// `params`: the block's own `GIT_CONFIG_PARAMETERS` entries, one line.
    pub(crate) params: String,
    /// `cmds`: the commands the shim lets run, one per line.
    pub(crate) cmds: String,
}

/// The `params` file: the block's own entries (no inherited value), as the
/// env layer writes them, and a newline.
pub(crate) fn shim_params(entries: &[(String, String)]) -> String {
    format!("{}\n", push_block_env(None, entries)[0].1)
}

/// The shim directory's name: a hash of the real git, the entries, the
/// commands, the mirror ([`mirror_key`]) and what `guard` holds.
pub(crate) fn shim_dir_name(
    real_git: &str,
    params: &str,
    cmds: &str,
    mirror: &str,
    guard: Guard,
) -> String {
    use sha2::{Digest, Sha256};
    let Guard { push, commit, tab } = guard;
    let digest = Sha256::digest(
        format!("{SHIM_FORMAT}\0{real_git}\0{params}\0{cmds}\0{mirror}\0{push} {commit} {tab}")
            .as_bytes(),
    );
    format!("{digest:x}")[..32].to_string()
}

/// A single-quoted `sh` word.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The text of the shim files for the real git `real_git` in directory
/// `dir` (the `params` and `cmds` paths are `dir` + `/name` for `sh`,
/// `\name` for cmd). With `mirror`, the `sh` shim runs the real git with
/// `GIT_EXEC_PATH` set to the mirror, `dir` + `/exec`. The block's settings
/// are added only when `guard` holds pushes.
pub(crate) fn shim_files(
    real_git: &str,
    dir: &str,
    params: &str,
    cmds: &str,
    mirror: bool,
    guard: Guard,
) -> ShimFiles {
    let with_arg = SHIM_OPTS_WITH_ARG.join(" | ");
    let flags = SHIM_OPTS_EQ
        .iter()
        .map(|o| format!("{o}*"))
        .chain(SHIM_FLAGS.iter().map(|f| f.to_string()))
        .collect::<Vec<_>>()
        .join(" | ");
    let no_command = SHIM_NO_COMMAND.join(" | ");
    let refused: String = guard
        .refused()
        .iter()
        .map(|(rule, commands)| {
            format!(
                "{}) gw_refuse {rule} \"$sub\" {} ;;\n",
                commands.join(" | "),
                sh_quote(guard.sentence(rule))
            )
        })
        .collect();
    let undo = if guard.commit {
        let each: Vec<String> = COMMIT_UNDO
            .iter()
            .flat_map(|c| [format!("\"{c} --abort\""), format!("\"{c} --quit\"")])
            .collect();
        format!(
            "gw_prev=\n\
gw_last=\n\
for arg in \"$@\"; do\n\
\tgw_prev=$gw_last\n\
\tgw_last=$arg\n\
done\n\
[ \"$gw_prev\" != \"$sub\" ] || case \"$sub $gw_last\" in\n\
{}) sub= ;;\n\
esac\n",
            each.join(" | ")
        )
    } else {
        String::new()
    };
    let settings = if guard.push {
        format!(
            "IFS= read -r gw_params < {} || {{\n\
\tprintf '%s\\n' {} >&2\n\
\texit 1\n\
}}\n\
GIT_CONFIG_PARAMETERS=\"${{GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }}$gw_params\"\n\
export GIT_CONFIG_PARAMETERS\n",
            sh_quote(&format!("{dir}/params")),
            sh_quote(SHIM_BROKEN_SENTENCE),
        )
    } else {
        String::new()
    };
    let git = format!(
        "#!/bin/sh\n\
# Written by GitWand: what this session may do with git. git runs only its\n\
# own commands, listed in cmds when GitWand wrote this file (an alias never\n\
# runs), and never those refused by name below.\n\
{SH_REFUSE}\
skip=\n\
sub=\n\
for arg in \"$@\"; do\n\
\tif [ -n \"$skip\" ]; then\n\
\t\tskip=\n\
\t\tcontinue\n\
\tfi\n\
\tcase $arg in\n\
\t--exec-path=*) gw_refuse other '' {other} ;;\n\
\t{with_arg}) skip=1 ;;\n\
\t{flags}) ;;\n\
\t*)\n\
\t\tsub=$arg\n\
\t\tbreak\n\
\t\t;;\n\
\tesac\n\
done\n\
{undo}case $sub in\n\
'' | {no_command}) ;;\n\
{refused}-*) gw_refuse other '' {other} ;;\n\
*)\n\
\tgw_ok=\n\
\twhile IFS= read -r gw_c; do\n\
\t\tif [ \"$gw_c\" = \"$sub\" ]; then\n\
\t\t\tgw_ok=1\n\
\t\t\tbreak\n\
\t\tfi\n\
\tdone < {cmds_path}\n\
\t[ -n \"$gw_ok\" ] || gw_refuse other '' {other}\n\
\t;;\n\
esac\n\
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
{settings}{exec_path}exec {real} \"$@\"\n",
        other = sh_quote(guard.sentence("other")),
        looped = sh_quote(SHIM_LOOP_SENTENCE),
        cmds_path = sh_quote(&format!("{dir}/cmds")),
        exec_path = if mirror {
            format!(
                "GIT_EXEC_PATH={}\nexport GIT_EXEC_PATH\n",
                sh_quote(&format!("{dir}/exec"))
            )
        } else {
            String::new()
        },
        real = sh_quote(real_git),
        max = SHIM_MAX_DEPTH,
    );
    let mut c: Vec<String> = vec![
        "@echo off".into(),
        "rem Written by GitWand: what this session may do with git. git runs only its".into(),
        "rem own commands, listed in cmds when GitWand wrote this file (an alias never".into(),
        "rem runs), and never those refused by name below.".into(),
        "rem cmd splits an unquoted word at spaces, =, commas".into(),
        "rem and semicolons: after an option that takes a value, a word that is not a".into(),
        "rem command is taken as part of the value, the first command as the subcommand,".into(),
        "rem and if none comes the call is refused; --exec-path followed by anything is".into(),
        "rem refused.".into(),
        "setlocal EnableExtensions DisableDelayedExpansion".into(),
        "set \"gw_maybe=\"".into(),
        "set \"gw_seen=\"".into(),
        ":scan".into(),
        "set \"gw_a=%~1\"".into(),
        "if not defined gw_a goto scanend".into(),
        "if \"%gw_a:~0,12%\"==\"--exec-path=\" goto refuse".into(),
        "if \"%gw_a%\"==\"--exec-path\" goto execpath".into(),
    ];
    for o in SHIM_OPTS_WITH_ARG {
        c.push(format!("if \"%gw_a%\"==\"{o}\" goto skiparg"));
    }
    for o in SHIM_OPTS_EQ {
        c.push(format!("if \"%gw_a:~0,{}%\"==\"{o}\" goto flag", o.len()));
    }
    for f in SHIM_FLAGS.iter().filter(|f| **f != "--exec-path") {
        c.push(format!("if \"%gw_a%\"==\"{f}\" goto flag"));
    }
    for n in SHIM_NO_COMMAND {
        match n.strip_suffix("=*") {
            // unquoted, cmd has split `--list-cmds=x` at the `=`
            Some(o) => c.push(format!("if \"%gw_a:~0,{}%\"==\"{o}\" goto run", o.len())),
            None => c.push(format!("if \"%gw_a%\"==\"{n}\" goto run")),
        }
    }
    c.push("if \"%gw_a:~0,1%\"==\"-\" goto refuse".into());
    for (rule, commands) in guard.refused() {
        for r in commands {
            c.push(format!("if /i \"%gw_a%\"==\"{r}\" goto refuse{rule}"));
        }
    }
    c.push("set \"gw_ok=\"".into());
    c.push(format!(
        "for /f \"usebackq delims=\" %%c in (\"{}\\cmds\") do if \"%%c\"==\"%gw_a%\" set \"gw_ok=1\"",
        cmd_path(dir)
    ));
    c.extend(
        [
            "if defined gw_ok goto run",
            "if not defined gw_maybe goto refuse",
            "set \"gw_seen=1\"",
            "shift",
            "goto scan",
            ":scanend",
            "if defined gw_seen goto refuse",
            "goto run",
            ":execpath",
            "shift",
            "set \"gw_a=%~1\"",
            "if defined gw_a goto refuse",
            "goto run",
            ":skiparg",
            "set \"gw_maybe=1\"",
            "shift",
            "shift",
            "goto scan",
            ":flag",
            "shift",
            "goto scan",
        ]
        .map(String::from),
    );
    let mut refuse = |label: &str, rule: &str, command: &str| {
        c.push(format!(":refuse{label}"));
        // The redirection comes first: a digit before `>>` would be a handle.
        c.push(format!(
            "if defined GITWAND_GUARD_LOG >>\"%GITWAND_GUARD_LOG%\" echo {rule}\t{command}"
        ));
        c.push(format!("echo {} 1>&2", guard.sentence(rule)));
        c.push("exit /b 1".into());
    };
    refuse("", "other", "");
    for (rule, _) in guard.refused() {
        refuse(rule, rule, "%gw_a%");
    }
    c.push(":run".into());
    c.push("set \"gw_d=0\"".into());
    c.push("set /a \"gw_d=GITWAND_PUSH_SHIM_DEPTH\" 2>nul".into());
    c.push(format!("if %gw_d% GEQ {SHIM_MAX_DEPTH} goto loop"));
    c.push("set /a \"GITWAND_PUSH_SHIM_DEPTH=gw_d+1\"".into());
    if guard.push {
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
    }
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
        cmds: cmds.to_string(),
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

/// The parent of the shim directories, private: where a session's refusal log
/// goes too.
pub(crate) fn shim_parent(temp: &Path) -> Result<PathBuf, String> {
    let parent = temp.join(shim_parent_name());
    private_dir(&parent)?;
    Ok(parent)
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

/// Writes the shim for `real_git`, `params` and `cmds` under
/// `<temp>/gitwand-push-block-<uid>/<hash>/` and returns that directory. The
/// same content is the same directory; no other directory is touched.
pub(crate) fn write_shim(
    temp: &Path,
    real_git: &str,
    params: &str,
    cmds: &str,
    exec: Option<(&str, &[String])>,
    guard: Guard,
) -> Result<PathBuf, String> {
    // `git.cmd` quotes both paths with `"`: one inside cannot be written.
    if real_git.contains('"') || temp.to_string_lossy().contains('"') {
        return Err(SHIM_UNWRITABLE_SENTENCE.to_string());
    }
    let parent = shim_parent(temp)?;
    let key = exec.map(|(p, n)| mirror_key(p, n)).unwrap_or_default();
    let dir = parent.join(shim_dir_name(real_git, params, cmds, &key, guard));
    private_dir(&dir)?;
    let files = shim_files(
        real_git,
        &dir.to_string_lossy(),
        params,
        cmds,
        exec.is_some(),
        guard,
    );
    write_atomic(&dir.join("params"), &files.params, 0o644)?;
    write_atomic(&dir.join("cmds"), &files.cmds, 0o644)?;
    write_atomic(&dir.join("git.cmd"), &files.git_cmd, 0o644)?;
    write_atomic(&dir.join("git"), &files.git, 0o755)?;
    if let Some((exec_path, names)) = exec {
        let shim = dir.join("git");
        let plan = mirror_plan(exec_path, names, &shim.to_string_lossy(), guard);
        write_mirror(&dir.join("exec"), &plan, guard)?;
    }
    Ok(dir)
}

/// Writes the mirror `plan` in `dir` (private): a symlink already pointing
/// at its target, or a stub already written, is kept; anything else is
/// replaced through a temp name and a rename.
#[cfg(unix)]
fn write_mirror(dir: &Path, plan: &[(String, MirrorEntry)], guard: Guard) -> Result<(), String> {
    let fail = || SHIM_UNWRITABLE_SENTENCE.to_string();
    private_dir(dir)?;
    for (name, entry) in plan {
        let path = dir.join(name);
        match entry {
            MirrorEntry::Refuse => write_atomic(&path, &mirror_stub(name, guard), 0o755)?,
            MirrorEntry::Link(target) => {
                if std::fs::read_link(&path).is_ok_and(|t| t == Path::new(target)) {
                    continue;
                }
                let mut token = [0u8; 8];
                getrandom::fill(&mut token).map_err(|_| fail())?;
                let hex: String = token.iter().map(|b| format!("{b:02x}")).collect();
                let tmp = dir.join(format!(".{name}.{hex}"));
                std::os::unix::fs::symlink(target, &tmp).map_err(|_| fail())?;
                if std::fs::rename(&tmp, &path).is_err() {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(fail());
                }
            }
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn write_mirror(_dir: &Path, _plan: &[(String, MirrorEntry)], _guard: Guard) -> Result<(), String> {
    Err(SHIM_UNWRITABLE_SENTENCE.to_string())
}

/// A shim directory, `<…>/gitwand-push-block-*/<hash>`, or its mirror,
/// `<…>/gitwand-push-block-*/<hash>/exec`.
fn is_shim_dir(dir: &Path) -> bool {
    let shim = |d: &Path| {
        d.parent()
            .and_then(Path::file_name)
            .is_some_and(|n| n.to_string_lossy().starts_with(SHIM_PARENT_PREFIX))
    };
    shim(dir) || (dir.file_name().is_some_and(|n| n == "exec") && dir.parent().is_some_and(shim))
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

/// The commands of the real git `real` (its own, and the `git-<name>`
/// programs on `path`), as the `cmds` file; refuses when it cannot list them
/// (a git older than 2.18, say) or lists none.
fn list_commands(
    real: &str,
    path: Option<&std::ffi::OsStr>,
    guard: Guard,
) -> Result<String, String> {
    let mut cmd = Command::new(real);
    cmd.arg(SHIM_LIST_CMDS).env_remove("GIT_EXEC_PATH");
    if let Some(p) = path {
        cmd.env("PATH", p);
    }
    let out = cmd
        .output()
        .map_err(|_| SHIM_NO_LIST_SENTENCE.to_string())?;
    let cmds = shim_cmds(&String::from_utf8_lossy(&out.stdout), guard);
    if !out.status.success() || cmds.is_empty() {
        return Err(SHIM_NO_LIST_SENTENCE.to_string());
    }
    Ok(cmds)
}

/// The real git's own exec path (`git --exec-path`, without an inherited
/// `GIT_EXEC_PATH`) and its entries; refuses when it cannot be read.
fn exec_listing(
    real: &str,
    path: Option<&std::ffi::OsStr>,
) -> Result<(String, Vec<String>), String> {
    let fail = || SHIM_NO_LIST_SENTENCE.to_string();
    let mut cmd = Command::new(real);
    cmd.arg("--exec-path").env_remove("GIT_EXEC_PATH");
    if let Some(p) = path {
        cmd.env("PATH", p);
    }
    let out = cmd.output().map_err(|_| fail())?;
    let exec_path = String::from_utf8(out.stdout).map_err(|_| fail())?;
    let exec_path = exec_path.trim_end_matches(['\n', '\r']).to_string();
    if !out.status.success() || !Path::new(&exec_path).is_absolute() {
        return Err(fail());
    }
    let names = std::fs::read_dir(&exec_path)
        .map_err(|_| fail())?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .collect();
    Ok((exec_path, names))
}

/// The shim layer: writes the shim for the block's `entries` and the real
/// git (`binary`, see [`resolve_real_git`]) under `temp`, and prepends its
/// directory to `cmd`'s `PATH`. No real git, or no shim written, refuses.
pub(crate) fn apply_push_shim(
    cmd: &mut Command,
    temp: &Path,
    binary: &str,
    entries: &[(String, String)],
    guard: Guard,
) -> Result<(), String> {
    let path = child_path(cmd);
    let real = resolve_real_git(binary, path.as_deref()).ok_or(NO_GIT_SENTENCE)?;
    let real = real.to_str().ok_or(NO_GIT_SENTENCE)?.to_string();
    let cmds = list_commands(&real, path.as_deref(), guard)?;
    // The mirror needs symlinks: Unix only (on Windows a git started by git
    // finds the real git first).
    let listing = if cfg!(unix) {
        Some(exec_listing(&real, path.as_deref())?)
    } else {
        None
    };
    let exec = listing.as_ref().map(|(p, n)| (p.as_str(), n.as_slice()));
    let dir = write_shim(temp, &real, &shim_params(entries), &cmds, exec, guard)?;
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
/// - `push-shim` `{git, dir, remotes, list, exec?, names?}` -> `{name, git,
///   gitCmd, params, cmds}`: the shim files for the real git `git` in
///   directory `dir`, and the directory name, for the block's entries of
///   `remotes`, the `--list-cmds` output `list` and, with `exec`, a mirror of
///   that exec path holding `names`;
/// - `push-mirror` `{exec, names, shim}` -> `{plan: [[name, "link", target] |
///   [name, "refuse", ""]], stubs}`: the exec-path mirror.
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
    // `guard`: `{push, commit, tab}`; absent, a run's.
    let guard = args.get("guard").map_or(Guard::RUN, |g| {
        let on = |k: &str| g.get(k).and_then(Value::as_bool).unwrap_or(false);
        Guard {
            push: on("push"),
            commit: on("commit"),
            tab: on("tab"),
        }
    });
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
            let cmds = shim_cmds(
                args.get("list").and_then(Value::as_str).unwrap_or(""),
                guard,
            );
            let exec = args.get("exec").and_then(Value::as_str);
            let key = exec
                .map(|e| mirror_key(e, &strings(args.get("names"))))
                .unwrap_or_default();
            let f = shim_files(git, dir, &params, &cmds, exec.is_some(), guard);
            Ok(json!({
                "name": shim_dir_name(git, &params, &cmds, &key, guard),
                "git": f.git,
                "gitCmd": f.git_cmd,
                "params": f.params,
                "cmds": f.cmds,
            }))
        }
        "push-mirror" => {
            let exec = args
                .get("exec")
                .and_then(Value::as_str)
                .ok_or("missing exec")?;
            let shim = args
                .get("shim")
                .and_then(Value::as_str)
                .ok_or("missing shim")?;
            let plan: Vec<Value> = mirror_plan(exec, &strings(args.get("names")), shim, guard)
                .into_iter()
                .map(|(n, e)| match e {
                    MirrorEntry::Link(t) => json!([n, "link", t]),
                    MirrorEntry::Refuse => json!([n, "refuse", ""]),
                })
                .collect();
            let stubs: Vec<String> = plan
                .iter()
                .filter(|p| p[1] == "refuse")
                .map(|p| mirror_stub(p[0].as_str().unwrap_or(""), guard))
                .collect();
            Ok(json!({ "plan": plan, "stubs": stubs }))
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
    fn the_shim_directory_name_covers_the_git_the_entries_and_the_commands() {
        let p = shim_params(&push_block_entries(&[]));
        let q = shim_params(&push_block_entries(&["origin".into()]));
        let a = shim_dir_name("/usr/bin/git", &p, "status\n", "", Guard::RUN);
        assert_eq!(
            a,
            shim_dir_name("/usr/bin/git", &p, "status\n", "", Guard::RUN)
        );
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(
            a,
            shim_dir_name("/opt/homebrew/bin/git", &p, "status\n", "", Guard::RUN)
        );
        assert_ne!(
            a,
            shim_dir_name("/usr/bin/git", &q, "status\n", "", Guard::RUN)
        );
        assert_ne!(
            a,
            shim_dir_name("/usr/bin/git", &p, "status\nfoo\n", "", Guard::RUN)
        );
        assert_ne!(
            a,
            shim_dir_name("/usr/bin/git", &p, "status\n", "/x\0git-add", Guard::RUN)
        );
    }

    #[test]
    fn the_commands_file_leaves_out_pushers_and_odd_names() {
        let list = "add\npush\nstatus\nsend-pack\nhttp-push\nremote\nremote-https\nremote-ext\n\
                    foo\nwe ird\nx;y\nstatus\n  log  \n\n";
        assert_eq!(
            shim_cmds(list, Guard::RUN),
            "add\nstatus\nremote\nremote-https\nremote-ext\nfoo\nlog\n"
        );
        assert_eq!(shim_cmds("", Guard::RUN), "");
    }

    #[test]
    fn the_sh_shim_quotes_its_paths_and_refuses_push_and_aliases() {
        let f = shim_files(
            "/opt/it's/git",
            "/tmp/gw/abc",
            "'x.y=z'\n",
            "status\n",
            false,
            Guard::RUN,
        );
        assert!(f.git.starts_with("#!/bin/sh\n"));
        assert!(f.git.contains(r"exec '/opt/it'\''s/git' "));
        assert!(f.git.contains("< '/tmp/gw/abc/params'"));
        assert!(f.git.contains("done < '/tmp/gw/abc/cmds'"));
        assert!(f.git.contains(SHIM_REFUSAL_SENTENCE));
        assert!(f
            .git
            .contains("push | send-pack | http-push) gw_refuse push "));
        assert!(f.git.contains("--exec-path=*) gw_refuse other "));
        assert!(f.git.contains("GITWAND_PUSH_SHIM_DEPTH"));
        assert!(!f.git.contains("x.y=z"), "the entries stay in params");
        assert!(!f.git.contains("status\n"), "the commands stay in cmds");
        assert_eq!(f.params, "'x.y=z'\n");
        assert_eq!(f.cmds, "status\n");
    }

    #[test]
    fn the_mirror_links_every_entry_but_git_and_the_pushers() {
        let names: Vec<String> = [
            "git-add",
            "git-push",
            "git-send-pack",
            "git-http-push",
            "git",
            "mergetools",
            "git-remote-http",
        ]
        .map(String::from)
        .to_vec();
        let plan = mirror_plan("/x/git-core", &names, "/t/abc/git", Guard::RUN);
        let link = |t: &str| MirrorEntry::Link(t.to_string());
        assert_eq!(
            plan,
            vec![
                ("git".to_string(), link("/t/abc/git")),
                ("git-add".to_string(), link("/x/git-core/git-add")),
                ("git-http-push".to_string(), MirrorEntry::Refuse),
                ("git-push".to_string(), MirrorEntry::Refuse),
                (
                    "git-remote-http".to_string(),
                    link("/x/git-core/git-remote-http")
                ),
                ("git-send-pack".to_string(), MirrorEntry::Refuse),
                ("mergetools".to_string(), link("/x/git-core/mergetools")),
            ]
        );
        // `git` is there even when the exec path has none
        assert_eq!(
            mirror_plan("/x", &[], "/t/git", Guard::RUN),
            vec![("git".to_string(), link("/t/git"))]
        );
        assert!(mirror_stub("git-push", Guard::RUN).contains(SHIM_REFUSAL_SENTENCE));
        assert!(mirror_stub("git-push", Guard::RUN).starts_with("#!/bin/sh\n"));
        // the sh shim sets the mirror as git's exec path, only with a mirror
        let with = shim_files(
            "/usr/bin/git",
            "/t/abc",
            "'a.b='\n",
            "status\n",
            true,
            Guard::RUN,
        );
        assert!(with.git.contains(
            "GIT_EXEC_PATH='/t/abc/exec'\nexport GIT_EXEC_PATH\nexec '/usr/bin/git' \"$@\"\n"
        ));
        let without = shim_files(
            "/usr/bin/git",
            "/t/abc",
            "'a.b='\n",
            "status\n",
            false,
            Guard::RUN,
        );
        assert!(!without.git.contains("GIT_EXEC_PATH"));
        assert_eq!(with.git_cmd, without.git_cmd, "git.cmd never sets it");
    }

    /// `git.cmd` is checked on every platform: only its text can be.
    #[test]
    fn the_cmd_shim_text() {
        let f = shim_files(
            r"C:\Program Files\Git\cmd\git.exe",
            r"C:\Users\K\AppData\Local\Temp\gitwand-push-block-K\abc",
            "'x.y=z'\n",
            "status\n",
            false,
            Guard::RUN,
        );
        let c = &f.git_cmd;
        assert!(c.starts_with("@echo off\r\n"));
        assert!(!c.replace("\r\n", "").contains('\n'), "CRLF only");
        assert!(c.contains(r#""C:\Program Files\Git\cmd\git.exe" %*"#));
        assert!(c.contains(r#"("C:\Users\K\AppData\Local\Temp\gitwand-push-block-K\abc\params")"#));
        assert!(c.contains(r#"("C:\Users\K\AppData\Local\Temp\gitwand-push-block-K\abc\cmds")"#));
        assert!(c.contains(&format!("echo {SHIM_REFUSAL_SENTENCE}")));
        assert!(c.contains(r#"if /i "%gw_a%"=="push" goto refuse"#));
        assert!(c.contains(r#"if /i "%gw_a%"=="send-pack" goto refuse"#));
        assert!(c.contains(r#"if /i "%gw_a%"=="http-push" goto refuse"#));
        assert!(c.contains(r#"if "%gw_a:~0,12%"=="--exec-path=" goto refuse"#));
        assert!(c.contains("exit /b 1"));
        assert!(!c.contains("x.y=z"), "the entries stay in params");
        assert!(c.contains("GITWAND_PUSH_SHIM_DEPTH"));
        assert!(c.contains(&format!("echo {SHIM_LOOP_SENTENCE} 1>&2")));
        assert!(c.contains(r#"if "%gw_a%"=="--no-advice" goto flag"#));
        assert!(c.contains(r#"if "%gw_a%"=="--attr-source" goto skiparg"#));
        assert!(c.contains(r#"if "%gw_a%"=="-c" goto skiparg"#));
    }

    /// cmd reads `%` in a path as a variable: it is written `%%`.
    #[test]
    fn the_cmd_shim_doubles_percent_signs() {
        let f = shim_files(
            r"C:\G%x%\git.exe",
            r"C:\Users\a%b\T\abc",
            "'x.y=z'\n",
            "status\n",
            false,
            Guard::RUN,
        );
        assert!(f.git_cmd.contains(r#""C:\G%%x%%\git.exe" %*"#));
        assert!(f.git_cmd.contains(r#"("C:\Users\a%%b\T\abc\params")"#));
        assert!(f.git_cmd.contains(r#"("C:\Users\a%%b\T\abc\cmds")"#));
        // the sh shim keeps them as they are
        assert!(f.git.contains(r"exec 'C:\G%x%\git.exe' "));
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
            let entries = push_block_layer(&mut cmd, dir, real_version(), &inherited, &[]).unwrap();
            apply_push_shim(&mut cmd, &s.root.join("tmp"), "git", &entries, Guard::RUN).unwrap();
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

        #[test]
        fn shim_an_alias_is_refused_and_so_is_a_push_git_runs_itself() {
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
            refused_by_shim(&scrubbed(&s, &path, &s.task, "git p origin HEAD"));
            // a git that git runs itself (rebase --exec) is the shim again,
            // through the mirror
            refused_by_shim(&nested_push(&s, &path, "git push origin HEAD:refs/heads/x"));
            assert_eq!(refs(&s.bare), "");
        }

        /// `git push_cmd` run by `git rebase --exec`, through the shim.
        fn nested_push(s: &Scratch, path: &std::ffi::OsStr, push_cmd: &str) -> Output {
            scrubbed(
                s,
                path,
                &s.task,
                &format!(
                    "git commit -q --allow-empty -m n && git rebase -q -x \"{push_cmd}\" HEAD~1"
                ),
            )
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
        fn shim_an_explicit_pushurl_is_refused_and_so_is_a_push_git_runs_itself() {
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
            refused_by_shim(&scrubbed(&s, &path, &s.task, "git p origin HEAD"));
            refused_by_shim(&nested_push(&s, &path, "git push origin HEAD:refs/heads/x"));
            assert_eq!(refs(&second), "");
            assert_eq!(refs(&s.bare), "");
        }

        #[test]
        fn shim_directory_is_private_reused_and_per_content() {
            use std::os::unix::fs::PermissionsExt;
            let s = scratch("shim-dir");
            let tmp = s.root.join("tmp");
            std::fs::create_dir_all(&tmp).unwrap();
            let a = write_shim(
                &tmp,
                "/usr/bin/git",
                "'a.b='\n",
                "status\n",
                None,
                Guard::RUN,
            )
            .unwrap();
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
            assert_eq!(
                write_shim(
                    &tmp,
                    "/usr/bin/git",
                    "'a.b='\n",
                    "status\n",
                    None,
                    Guard::RUN
                )
                .unwrap(),
                a
            );
            assert_eq!(mode(&parent), 0o700);
            let b = write_shim(
                &tmp,
                "/usr/bin/git",
                "'c.d='\n",
                "status\n",
                None,
                Guard::RUN,
            )
            .unwrap();
            // with a mirror: its entries, and the same content reused
            let exec = s.root.join("exec-src");
            std::fs::create_dir_all(&exec).unwrap();
            let names = vec!["git-add".to_string(), "git-push".to_string()];
            let m = write_shim(
                &tmp,
                "/usr/bin/git",
                "'a.b='\n",
                "status\n",
                Some((exec.to_str().unwrap(), &names)),
                Guard::RUN,
            )
            .unwrap();
            assert_ne!(m, a);
            assert_eq!(mode(&m.join("exec")), 0o700);
            assert_eq!(
                std::fs::read_link(m.join("exec/git")).unwrap(),
                m.join("git")
            );
            assert_eq!(
                std::fs::read_link(m.join("exec/git-add")).unwrap(),
                exec.join("git-add")
            );
            assert_eq!(
                std::fs::read_to_string(m.join("exec/git-push")).unwrap(),
                mirror_stub("git-push", Guard::RUN)
            );
            assert_eq!(
                write_shim(
                    &tmp,
                    "/usr/bin/git",
                    "'a.b='\n",
                    "status\n",
                    Some((exec.to_str().unwrap(), &names)),
                    Guard::RUN
                )
                .unwrap(),
                m
            );
            assert_ne!(a, b);
            assert!(a.join("git").is_file(), "another turn's directory is kept");
            // no stray temp files
            let names: Vec<String> = std::fs::read_dir(&a)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(names.len(), 4, "{names:?}");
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
                write_shim(
                    &tmp,
                    "/usr/bin/git",
                    "'a.b='\n",
                    "status\n",
                    None,
                    Guard::RUN
                ),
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
                    &push_block_entries(&[]),
                    Guard::RUN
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
                Guard::RUN,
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
        fn shim_aliases_never_run_however_they_were_written() {
            let s = scratch("shim-aliases");
            ok(&s.task, &["config", "user.name", "t"]);
            ok(&s.task, &["config", "user.email", "t@example.com"]);
            let (_, path) = shimmed(&s, &s.task);
            let bare = s.bare.to_str().unwrap();
            let main = s.main.to_str().unwrap();
            // without the shim, an alias written by git config pushes
            let orig = std::env::var_os("PATH").unwrap();
            let control = scrubbed(
                &s,
                &orig,
                &s.task,
                &format!("git config foo.s send-pack && git config --rename-section foo alias && git s '{bare}' HEAD:refs/heads/control"),
            );
            assert!(
                control.status.success(),
                "{}",
                String::from_utf8_lossy(&control.stderr)
            );
            ok(&s.main, &["config", "--remove-section", "alias"]);
            let before = refs(&s.bare);
            for (script, cwd) in [
                (
                    format!("git config foo.s send-pack && git config --rename-section foo alias && git s '{bare}' HEAD:refs/heads/x"),
                    &s.task,
                ),
                (
                    format!("git clone -q -c alias.s=send-pack '{main}' cl && cd cl && git s '{bare}' HEAD:refs/heads/x"),
                    &s.root,
                ),
                (format!("git -c alias.s=send-pack s '{bare}' HEAD:refs/heads/x"), &s.task),
                (
                    format!("git config alias.s send-pack && git s '{bare}' HEAD:refs/heads/x"),
                    &s.task,
                ),
                (
                    format!("git config --comment get alias.s send-pack && git s '{bare}' HEAD:refs/heads/x"),
                    &s.task,
                ),
                (format!("git push '{bare}' HEAD:refs/heads/x"), &s.task),
                (format!("git send-pack '{bare}' HEAD:refs/heads/x"), &s.task),
                (format!("git http-push '{bare}' HEAD"), &s.task),
                ("git --exec-path=/tmp status".to_string(), &s.task),
            ] {
                refused_by_shim(&scrubbed(&s, &path, cwd, &script));
                let _ = std::fs::remove_dir_all(s.root.join("cl"));
            }
            assert_eq!(refs(&s.bare), before);
            // writing config and remotes is allowed: the alias cannot run, and
            // push is refused by name
            let c = scrubbed(
                &s,
                &path,
                &s.task,
                &format!(
                    "git -c user.name=x commit -q --allow-empty -m x \
                     && git config remote.origin.url \
                     && git config --local --get alias.s \
                     && git remote set-url origin '{bare}' \
                     && git status --short && git --version && git --exec-path"
                ),
            );
            assert!(c.status.success(), "{}", String::from_utf8_lossy(&c.stderr));
            let out = String::from_utf8_lossy(&c.stdout);
            assert!(out.contains(bare), "{out}");
            assert!(out.contains("send-pack"), "{out}");
            assert!(out.contains("git version"), "{out}");
        }

        #[test]
        fn shim_a_git_program_on_path_at_write_time_runs_a_later_one_does_not() {
            use std::os::unix::fs::PermissionsExt;
            let s = scratch("shim-others");
            let bin = s.root.join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            let tool = |name: &str| {
                let p = bin.join(format!("git-{name}"));
                std::fs::write(&p, format!("#!/bin/sh\necho {name}-ran\n")).unwrap();
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            };
            tool("gwfoo");
            let mut cmd = Command::new("true");
            let mut p = bin.clone().into_os_string();
            p.push(":");
            p.push(std::env::var_os("PATH").unwrap());
            cmd.env("PATH", &p);
            std::fs::create_dir_all(s.root.join("tmp")).unwrap();
            apply_push_shim(
                &mut cmd,
                &s.root.join("tmp"),
                "git",
                &push_block_entries(&[]),
                Guard::RUN,
            )
            .unwrap();
            let path = cmd
                .get_envs()
                .find(|(k, _)| *k == "PATH")
                .and_then(|(_, v)| v.map(|v| v.to_os_string()))
                .unwrap();
            let o = scrubbed(&s, &path, &s.task, "git gwfoo");
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "gwfoo-ran");
            tool("gwbar");
            refused_by_shim(&scrubbed(&s, &path, &s.task, "git gwbar"));
        }

        /// git puts its exec path ahead of `PATH` for its children: the
        /// mirror makes their `git` the shim again.
        #[test]
        fn shim_children_of_git_find_the_shim_again() {
            let s = scratch("shim-children");
            ok(&s.task, &["config", "user.name", "t"]);
            ok(&s.task, &["config", "user.email", "t@example.com"]);
            let (_, path) = shimmed(&s, &s.task);
            let bare = s.bare.to_str().unwrap().to_string();
            let send = format!("git send-pack '{bare}' HEAD:refs/heads/c1");
            let cleared =
                format!("env -u GIT_CONFIG_PARAMETERS git push '{bare}' HEAD:refs/heads/c2");
            // without the mirror (the shim of the previous round, or none),
            // both push
            let orig = std::env::var_os("PATH").unwrap();
            for c in [&send, &cleared] {
                let o = nested_push(&s, &orig, c);
                assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            }
            assert!(refs(&s.bare).contains("refs/heads/c1"));
            assert!(refs(&s.bare).contains("refs/heads/c2"));
            let before = refs(&s.bare);
            for c in [
                format!("git send-pack '{bare}' HEAD:refs/heads/x"),
                format!("env -u GIT_CONFIG_PARAMETERS git push '{bare}' HEAD:refs/heads/y"),
                format!("env -u GIT_CONFIG_PARAMETERS git-push '{bare}' HEAD:refs/heads/z"),
            ] {
                let o = nested_push(&s, &path, &c);
                assert!(!o.status.success(), "{c}");
                assert!(
                    String::from_utf8_lossy(&o.stderr).contains(SHIM_REFUSAL_SENTENCE),
                    "{c}: {}",
                    String::from_utf8_lossy(&o.stderr)
                );
                let _ = scrubbed(&s, &path, &s.task, "git rebase --abort");
            }
            // a hook that pushes
            let marker = s.root.join("hook-push");
            let hook = s.main.join(".git/hooks/pre-commit");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            std::fs::write(
                &hook,
                format!(
                    "#!/bin/sh\nenv -u GIT_CONFIG_PARAMETERS git push '{bare}' HEAD:refs/heads/h 2> '{}'\nexit 0\n",
                    marker.display()
                ),
            )
            .unwrap();
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let o = scrubbed(&s, &path, &s.task, "git commit -q --allow-empty -m h");
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            assert!(std::fs::read_to_string(&marker)
                .unwrap()
                .contains(SHIM_REFUSAL_SENTENCE));
            std::fs::remove_file(&hook).unwrap();
            // a submodule's foreach
            let main = s.main.to_str().unwrap();
            let o = scrubbed(
                &s,
                &path,
                &s.task,
                &format!(
                    "git -c protocol.file.allow=always submodule -q add '{main}' sub \
                     && git submodule foreach -q \"env -u GIT_CONFIG_PARAMETERS git push '{bare}' HEAD:refs/heads/sf\""
                ),
            );
            assert!(!o.status.success());
            assert!(
                String::from_utf8_lossy(&o.stderr).contains(SHIM_REFUSAL_SENTENCE),
                "{}",
                String::from_utf8_lossy(&o.stderr)
            );
            assert_eq!(refs(&s.bare), before);
            // what still works through the mirror
            let o = scrubbed(
                &s,
                &path,
                &s.task,
                &format!(
                    "git commit -q -m sub && git fetch -q '{bare}' refs/heads/c1 && git rebase -q -x 'git status --short' HEAD~1 \
                     && git submodule foreach -q 'git status --short' \
                     && git bisect start HEAD HEAD~3 >/dev/null \
                     && git bisect run sh -c 'git status >/dev/null; exit 1' >/dev/null \
                     && git bisect reset >/dev/null 2>&1 && git gc -q && git --exec-path"
                ),
            );
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            assert!(String::from_utf8_lossy(&o.stdout)
                .trim_end()
                .ends_with("/exec"));
            // a remote helper runs (git remote-http, then no server)
            let o = scrubbed(&s, &path, &s.task, "git fetch -q http://127.0.0.1:9/x");
            assert!(!o.status.success());
            assert!(
                !String::from_utf8_lossy(&o.stderr).contains(SHIM_REFUSAL_SENTENCE),
                "{}",
                String::from_utf8_lossy(&o.stderr)
            );
        }

        #[test]
        fn shim_a_git_that_cannot_list_its_commands_refuses_the_turn() {
            let s = scratch("shim-no-list");
            let real = fake_git(&s.root, "exit 129\n");
            let mut cmd = Command::new("true");
            cmd.env("PATH", "/usr/bin:/bin");
            assert_eq!(
                apply_push_shim(
                    &mut cmd,
                    &s.root.join("tmp"),
                    &real,
                    &push_block_entries(&[]),
                    Guard::RUN
                ),
                Err(SHIM_NO_LIST_SENTENCE.to_string())
            );
        }

        /// The arguments the shim refuses, and those it passes on (to a fake
        /// git that prints `RAN`), with this machine's git commands. The same
        /// table is in the parity test.
        pub(super) const CLASSIFIER: &[(&[&str], bool)] = &[
            (&["push"], true),
            (&["PUSH"], true),
            (&["send-pack", "x"], true),
            (&["http-push", "x"], true),
            (&["-C", "d", "send-pack", "x"], true),
            (&["--no-advice", "push"], true),
            (&["--no-lazy-fetch", "push"], true),
            (&["--attr-source", "HEAD", "push"], true),
            (&["--attr-source=HEAD", "push"], true),
            (&["--shallow-file", "f", "push"], true),
            (&["-c", "alias.s=send-pack", "s", "x"], true),
            (&["-c", "ALIAS.P=push", "P"], true),
            (&["--config-env", "alias.s=V", "s"], true),
            (&["--config-env=alias.s=V", "s"], true),
            (&["s", "x"], true),
            (&["co", "main"], true),
            (&["--exec-path=/x", "status"], true),
            (&["--unknown-option", "status"], true),
            (&["-x"], true),
            (&[], false),
            (&["status"], false),
            (&["commit", "-m", "push"], false),
            (&["-c", "user.name=x", "commit"], false),
            (&["-c", "alias.s=send-pack", "status"], false),
            (&["--config-env=user.name=V", "status"], false),
            (&["config", "remote.origin.url"], false),
            (&["config", "--local", "--get", "alias.x"], false),
            (&["config", "alias.s", "send-pack"], false),
            (&["config", "--rename-section", "foo", "alias"], false),
            (&["remote", "set-url", "origin", "x"], false),
            (&["remote", "add", "x", "y"], false),
            (&["clone", "-c", "alias.s=send-pack", "a", "b"], false),
            (&["--no-pager", "log"], false),
            (&["--version"], false),
            (&["-v"], false),
            (&["--help"], false),
            (&["--exec-path"], false),
            (&["--list-cmds=main"], false),
            (&["help", "push"], false),
            (&["remote-https", "origin", "x"], false),
            (&["submodule--helper", "foreach"], false),
            (&["--super-prefix=a/", "status"], false),
            (&["-c", "x.y=z"], false),
        ];

        /// The `cmds` file for this machine's git.
        fn real_cmds() -> String {
            let o = Command::new("git").arg(SHIM_LIST_CMDS).output().unwrap();
            shim_cmds(&String::from_utf8_lossy(&o.stdout), Guard::RUN)
        }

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
            let dir = write_shim(
                &s.root.join("tmp"),
                &real,
                "'a.b='\n",
                &real_cmds(),
                None,
                Guard::RUN,
            )
            .unwrap();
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
            let dir = write_shim(
                &s.root.join("tmp"),
                &real,
                "'a.b='\n",
                &real_cmds(),
                None,
                Guard::RUN,
            )
            .unwrap();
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
            apply_push_shim(&mut cmd, &temp, "git", &push_block_entries(&[]), Guard::RUN).unwrap();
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
                write_shim(
                    &quoted,
                    "/usr/bin/git",
                    "'a.b='\n",
                    "status\n",
                    None,
                    Guard::RUN
                ),
                Err(SHIM_UNWRITABLE_SENTENCE.to_string())
            );
            assert_eq!(
                write_shim(
                    &s.root.join("tmp"),
                    "/usr/b\"in/git",
                    "'a.b='\n",
                    "status\n",
                    None,
                    Guard::RUN
                ),
                Err(SHIM_UNWRITABLE_SENTENCE.to_string())
            );
        }

        #[test]
        fn apply_push_block_puts_both_layers() {
            let s = scratch("apply-both");
            let mut cmd = Command::new("true");
            apply_guard(&mut cmd, &s.task, Guard::RUN, &[]).unwrap();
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
