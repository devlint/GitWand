//! The push block of a background run (D1, rulings R1/R2): every run turn's
//! process gets config entries through its environment only
//! (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`), so that
//! any `git push` it or its children run fails before any network access.
//! Commits, hooks and fetches are untouched, and nothing is written on disk.
//!
//! - `url.gitwand-push-blocked:///.pushInsteadOf` = `""`: the empty prefix
//!   rewrites every push URL of a remote without an explicit `pushurl`, and
//!   every URL or path given to `git push`, to a transport that does not exist.
//! - For each remote with an explicit `pushurl`, `remote.<name>.pushurl` = `""`:
//!   an empty value clears the list (Git 2.46+), so the push falls back to the
//!   remote's `url`, which the rule above rewrites. An `insteadOf` rule is never
//!   used for a pushurl (it would also rewrite fetch URLs), and no pushurl value
//!   is ever added (git pushes to every value of the list).
//!
//! Known limits: `gh` or a forge API called directly; an agent that clears its
//! own environment or passes `-c`; a user `pushInsteadOf` rule longer than the
//! empty prefix; a `pushurl` added during the run.

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

/// The `url.<base>` section whose `pushInsteadOf` blocks every push.
pub(crate) const PUSH_BLOCK_BASE: &str = "url.gitwand-push-blocked:///";

pub(crate) const OLD_GIT_SENTENCE: &str =
    "Background runs need Git 2.31 or later: GitWand uses it to stop a run from pushing.";

pub(crate) const OLD_GIT_PUSHURL_SENTENCE: &str =
    "A remote of this repository has its own push URL: background runs then need Git 2.46 or later, which GitWand uses to stop a run from pushing.";

/// `GIT_CONFIG_COUNT` and friends.
const ENV_CONFIG_MIN: (u32, u32) = (2, 31);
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

/// The env variables to set: `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` from
/// n = the inherited count (a non-number or absent reads as 0), then
/// `GIT_CONFIG_COUNT` = n + entries.len().
pub(crate) fn push_block_env(
    inherited_count: Option<&str>,
    entries: &[(String, String)],
) -> Vec<(String, String)> {
    let start: usize = inherited_count
        .and_then(|c| c.trim().parse().ok())
        .unwrap_or(0);
    let mut out = Vec::with_capacity(entries.len() * 2 + 1);
    for (i, (k, v)) in entries.iter().enumerate() {
        out.push((format!("GIT_CONFIG_KEY_{}", start + i), k.clone()));
        out.push((format!("GIT_CONFIG_VALUE_{}", start + i), v.clone()));
    }
    out.push((
        "GIT_CONFIG_COUNT".to_string(),
        (start + entries.len()).to_string(),
    ));
    out
}

/// The remote names of every `remote.<name>.pushurl` key `git config` reads
/// in `cwd` (all scopes), from `-z` records `key\nvalue`. Exit 1 (no match)
/// or any error: none.
pub(crate) fn remotes_with_pushurl(cwd: &Path) -> Vec<String> {
    let out = crate::git::git_cmd()
        .args(["config", "-z", "--get-regexp", r"^remote\..*\.pushurl$"])
        .current_dir(cwd)
        .output();
    match out {
        Ok(o) if o.status.success() => parse_pushurl_remotes(&o.stdout),
        _ => Vec::new(),
    }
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

/// Testable core: refuses below Git 2.31 (or an unknown version), and below
/// 2.46 when a remote has an explicit push URL; then sets the env on `cmd`,
/// after `inherited` (the `GIT_CONFIG_COUNT` the process already carries).
pub(crate) fn apply_push_block_with(
    cmd: &mut Command,
    cwd: &Path,
    git: Option<(u32, u32)>,
    inherited: Option<&str>,
) -> Result<(), String> {
    let version = match git {
        Some(v) if v >= ENV_CONFIG_MIN => v,
        _ => return Err(OLD_GIT_SENTENCE.to_string()),
    };
    let remotes = remotes_with_pushurl(cwd);
    if !remotes.is_empty() && version < PUSHURL_RESET_MIN {
        return Err(OLD_GIT_PUSHURL_SENTENCE.to_string());
    }
    for (k, v) in push_block_env(inherited, &push_block_entries(&remotes)) {
        cmd.env(k, v);
    }
    Ok(())
}

/// The version of the configured git binary, asked once per binary.
fn git_version() -> Option<(u32, u32)> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<(u32, u32)>>>> = OnceLock::new();
    let binary = crate::git::git_binary();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(v) = cache.lock().unwrap().get(&binary) {
        return *v;
    }
    let v = crate::git::git_cmd()
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| parse_git_version(&String::from_utf8_lossy(&o.stdout)));
    cache.lock().unwrap().insert(binary, v);
    v
}

/// The `GIT_CONFIG_COUNT` the child would inherit: the one set on `cmd`
/// itself if any (a removal reads as none), else GitWand's own.
fn inherited_count(cmd: &Command) -> Option<String> {
    for (k, v) in cmd.get_envs() {
        if k == "GIT_CONFIG_COUNT" {
            return v.map(|v| v.to_string_lossy().into_owned());
        }
    }
    std::env::var("GIT_CONFIG_COUNT").ok()
}

/// Puts the push block on a run turn's `cmd`, or refuses the turn.
pub(crate) fn apply_push_block(cmd: &mut Command, cwd: &Path) -> Result<(), String> {
    let inherited = inherited_count(cmd);
    apply_push_block_with(cmd, cwd, git_version(), inherited.as_deref())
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
    fn env_starts_after_the_inherited_count() {
        let entries = vec![e("a.b", ""), e("c.d", "x")];
        assert_eq!(
            push_block_env(None, &entries),
            vec![
                e("GIT_CONFIG_KEY_0", "a.b"),
                e("GIT_CONFIG_VALUE_0", ""),
                e("GIT_CONFIG_KEY_1", "c.d"),
                e("GIT_CONFIG_VALUE_1", "x"),
                e("GIT_CONFIG_COUNT", "2"),
            ]
        );
        let two = push_block_env(Some("2"), &entries);
        assert_eq!(two[0], e("GIT_CONFIG_KEY_2", "a.b"));
        assert_eq!(two.last().unwrap(), &e("GIT_CONFIG_COUNT", "4"));
        let bad = push_block_env(Some("x"), &entries);
        assert_eq!(bad[0], e("GIT_CONFIG_KEY_0", "a.b"));
        assert_eq!(bad.last().unwrap(), &e("GIT_CONFIG_COUNT", "2"));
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

    #[test]
    fn refuses_an_old_or_unknown_git() {
        let dir = std::env::temp_dir();
        let mut cmd = Command::new("true");
        assert_eq!(
            apply_push_block_with(&mut cmd, &dir, Some((2, 30)), None),
            Err(OLD_GIT_SENTENCE.to_string())
        );
        assert_eq!(
            apply_push_block_with(&mut cmd, &dir, None, None),
            Err(OLD_GIT_SENTENCE.to_string())
        );
        assert_eq!(cmd.get_envs().count(), 0);
        assert_eq!(
            apply_push_block_with(&mut cmd, &dir, Some((2, 31)), None),
            Ok(())
        );
    }

    #[test]
    fn the_inherited_count_of_the_command_wins() {
        let mut cmd = Command::new("true");
        cmd.env("GIT_CONFIG_COUNT", "3");
        assert_eq!(inherited_count(&cmd).as_deref(), Some("3"));
        cmd.env_remove("GIT_CONFIG_COUNT");
        assert_eq!(inherited_count(&cmd), None);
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
        fn blocked_with(
            dir: &Path,
            args: &[&str],
            set: &[(&str, &str)],
            inherited: Option<&str>,
        ) -> Result<Output, String> {
            let mut cmd = Command::new("git");
            cmd.args(args).current_dir(dir);
            for (k, v) in set {
                cmd.env(k, v);
            }
            apply_push_block_with(&mut cmd, dir, real_version(), inherited)?;
            Ok(cmd.output().unwrap())
        }

        fn blocked(dir: &Path, args: &[&str]) -> Output {
            blocked_with(dir, args, &[], None).unwrap()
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
                let err = blocked_with(&s.task, &["push", "origin", "HEAD"], &[], None);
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
            let s = scratch("inherited");
            let set = [
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", "user.name"),
                ("GIT_CONFIG_VALUE_0", "Kept"),
            ];
            let n = blocked_with(&s.task, &["config", "user.name"], &set, Some("1")).unwrap();
            assert_eq!(String::from_utf8_lossy(&n.stdout).trim(), "Kept");
            let p = blocked_with(&s.task, &["push", "origin", "HEAD"], &set, Some("1")).unwrap();
            assert!(!p.status.success());
            assert_eq!(refs(&s.bare), "");
        }
    }
}
