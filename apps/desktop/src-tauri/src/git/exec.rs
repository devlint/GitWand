//! What `git_exec` runs: the frontend builds its arguments, so they are
//! checked against the few commands it asks for (`exec_allowed.json`, shared
//! with `dev-git-exec.mjs`, the dev-server's twin). An allowlist: git accepts
//! any unambiguous abbreviation of an option, and has too many that name a
//! file or a program, for a list of forbidden ones to hold.

use super::parse::leaves_repository;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Allowed {
    /// Options before the subcommand.
    global: Vec<String>,
    /// Whole values of `-c`: any other could name a program.
    config: Vec<String>,
    commands: HashMap<String, Command>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    /// Options, as written.
    flags: Vec<String>,
    /// Options with their value attached.
    prefixes: Vec<String>,
    /// Options whose value is the next argument.
    values: Vec<String>,
    /// `-5` and `-n5`.
    counts: bool,
    /// What the first name may be (`reflog show`, never `reflog expire`).
    first: Vec<String>,
    /// How many names it takes, options and paths aside.
    max: Option<usize>,
    /// Whether paths may follow a `--`.
    paths: bool,
    /// Whether it starts with an option: without one, the command does
    /// something else (`config <key> <value>` writes).
    needs_option: bool,
    /// `push <remote> refs/tags/<name>` and nothing else.
    pushes_tag: bool,
}

static ALLOWED: LazyLock<Allowed> = LazyLock::new(|| {
    serde_json::from_str(include_str!("exec_allowed.json")).expect("exec_allowed.json")
});

/// Refuses `args` unless they are a command the frontend asks for. `remotes`
/// gives the names of the repository's remotes.
pub(crate) fn check_exec(
    args: &[String],
    remotes: impl FnOnce() -> Result<Vec<String>, String>,
) -> Result<(), String> {
    let refuse = |arg: &str| Err(format!("not allowed through git_exec: {arg}"));
    let has = |list: &[String], arg: &str| list.iter().any(|a| a == arg);
    if args.is_empty() {
        return Err("No arguments provided".to_string());
    }

    let mut args = args.iter().map(String::as_str);
    let name = loop {
        match args.next().unwrap_or("") {
            "-c" => {
                let pin = args.next().unwrap_or("");
                if !has(&ALLOWED.config, pin) {
                    return refuse(&format!("-c {pin}"));
                }
            }
            arg if !arg.starts_with('-') => break arg,
            arg if has(&ALLOWED.global, arg) => {}
            arg => return refuse(arg),
        }
    };
    let Some(command) = ALLOWED.commands.get(name) else {
        return refuse(name);
    };
    let rest: Vec<&str> = args.collect();
    if command.needs_option && !rest.first().is_some_and(|a| a.starts_with('-')) {
        return refuse(name);
    }

    let mut names: Vec<&str> = Vec::new();
    let mut rest = rest.into_iter();
    while let Some(arg) = rest.next() {
        if arg == "--" && command.paths {
            if let Some(outside) = rest.find(|p| leaves_repository(p)) {
                return refuse(outside);
            }
            break;
        }
        if has(&command.values, arg) {
            if rest.next().is_none() {
                return refuse(arg);
            }
        } else if let Some(option) = arg.strip_prefix('-') {
            let number = option.strip_prefix('n').unwrap_or(option);
            let is_count = !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit());
            let known = has(&command.flags, arg)
                || command.prefixes.iter().any(|p| arg.starts_with(p))
                || (command.counts && is_count);
            if !known {
                return refuse(arg);
            }
        } else {
            if leaves_repository(arg) {
                return refuse(arg);
            }
            if names.is_empty() && !command.first.is_empty() && !has(&command.first, arg) {
                return refuse(&format!("{name} {arg}"));
            }
            names.push(arg);
        }
    }
    if command.max.is_some_and(|max| names.len() > max) {
        return refuse(&format!("{name} {}", names[names.len() - 1]));
    }
    if command.pushes_tag {
        // A remote by its name: git would take a path or an address as well,
        // and run what a repository there says.
        let r#ref = names.get(1).copied().unwrap_or("");
        if !r#ref.starts_with("refs/tags/") || r#ref.contains(':') {
            return refuse(&format!("{name} {}", r#ref));
        }
        if !has(&remotes()?, names[0]) {
            return refuse(&format!("{name} {}", names[0]));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(args: &[&str]) -> Result<(), String> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        check_exec(&args, || Ok(vec!["origin".to_string()]))
    }

    // Every call of the frontend, and many it must not make, run against a
    // real repository on both backends in tests/parity/repo-registry.test.mjs.
    #[test]
    fn only_the_listed_commands_run() {
        for ok in [
            &["--no-optional-locks", "status", "--porcelain", "--branch"][..],
            &["-c", "log.showRoot=true", "show", "HEAD"],
            &["log", "-n50", "--format=%H", "HEAD", "--", "-a file"],
            &["push", "--force", "origin", "refs/tags/v1"],
        ] {
            assert_eq!(check(ok), Ok(()), "{ok:?}");
        }
        for no in [
            &[][..],
            &["-c", "core.pager=x", "log"],
            &["-c", "log.showRoot=true;x", "show", "HEAD"],
            // What writes a commit goes through a command that takes the
            // project's identity.
            &["commit", "--fixup=HEAD"],
            &["rebase", "--continue"],
            &["tag", "-f", "-a", "v1", "HEAD", "-m", "x"],
            &["log", "--outpu=x"],
            &["diff", "--", "a", "b/../../c"],
            &["config", "a.b", "c"],
            &["config", "--", "a.b", "c"],
            &["push", "--force", "./origin", "refs/tags/v1"],
            &["push", "--force", "https://h/x", "refs/tags/v1"],
        ] {
            assert!(check(no).is_err(), "{no:?}");
        }
    }
}
