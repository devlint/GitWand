//! The push block of a background run (D1, rulings R1/R2/R17/R18): every run
//! turn's process gets config entries through its environment only, in
//! `GIT_CONFIG_PARAMETERS` (the env form of `git -c`), appended after any value
//! GitWand inherited so ours come last and win. Any `git push` the run or its
//! children start then fails before any network access. Commits, hooks and
//! fetches are untouched, and nothing is written on disk.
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
//! - `git send-pack <url>`, which reads neither `insteadOf` nor `pushInsteadOf`;
//! - `-c` on the command line, or an agent that clears its environment
//!   (`GIT_CONFIG_PARAMETERS` included);
//! - the Git version checked is GitWand's configured git: another, older `git`
//!   on the agent's PATH may not honour the block (below 2.46, a remote's own
//!   push URL);
//! - a user `pushInsteadOf` rule longer than the empty prefix, or a `pushurl`
//!   added during the run.

use std::collections::HashMap;
use std::path::Path;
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
    let remotes = remotes_with_pushurl(cwd, cmd, inherited)?;
    if !remotes.is_empty() && !git.is_some_and(|v| v >= PUSHURL_RESET_MIN) {
        return Err(OLD_GIT_PUSHURL_SENTENCE.to_string());
    }
    let env = push_block_env(inherited.params.as_deref(), &push_block_entries(&remotes));
    set_env_config(cmd, inherited, Some(&env[0].1));
    Ok(())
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

/// Puts the push block on a run turn's `cmd`, or refuses the turn.
pub(crate) fn apply_push_block(cmd: &mut Command, cwd: &Path) -> Result<(), String> {
    let inherited = inherited_config(cmd, &|k| std::env::var(k).ok())?;
    apply_push_block_with(cmd, cwd, git_version(), &inherited)
}

/// Parity entry (`parity-probe runs`), compared with `dev-push-block.mjs`:
/// - `push-block-env` `{remotes, inherited}` -> `{env: [[k, v]]}`;
/// - `inherited-config` `{env: {k: v}}` -> `{params, count}` (or the refusal);
/// - `git-version` `{text}` -> `{version: [maj, min] | null}`;
/// - `apply-push-block` `{cwd, version, set: {k: v}}` -> `{env: [[k, v]]}`, the
///   env config the child gets (the probe's own environment is GitWand's,
///   `set` the run command's own variables), sorted; or the refusal.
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
    }
}
