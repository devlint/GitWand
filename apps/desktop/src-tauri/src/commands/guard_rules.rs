//! The guardrails Claude Code is asked about before each tool call: which
//! paths a task may change, which commands it refuses. Pure but for the path
//! resolution; mirrored in `dev-guard-rules.mjs`.
//!
//! No shell parsing: a command is cut at the characters that can start another
//! one, and each piece is compared. Refusing too much is accepted, the reason
//! names the rule. A command is never matched against `paths`.

use crate::git::safe_repo_path;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;

const MAX_PATHS: usize = 20;
const MAX_COMMANDS: usize = 50;
const MAX_CHARS: usize = 500;

/// Claude's tools that write a file, and where each names it.
const FILE_TOOLS: [(&str, &str); 4] = [
    ("Edit", "file_path"),
    ("Write", "file_path"),
    ("MultiEdit", "file_path"),
    ("NotebookEdit", "notebook_path"),
];
/// Claude's tools that run a command (`command`).
const COMMAND_TOOLS: [&str; 3] = ["Bash", "PowerShell", "Monitor"];
/// Words that leave the command after them as it is.
const LEADING: [&str; 12] = [
    "!", "{", "then", "do", "else", "time", "sudo", "env", "command", "exec", "nohup", "builtin",
];

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Match {
    /// The whole command.
    Exact,
    /// The command, or a piece of it, starts with the text, at a word's end.
    Prefix,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CommandRule {
    #[serde(rename = "match")]
    pub how: Match,
    pub text: String,
}

/// Control characters, and those that change how a text reads: bidirectional
/// marks and the invisible tag block.
fn is_hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' | '\u{e0000}'..='\u{e007f}')
}

fn is_plain(text: &str) -> bool {
    !text.is_empty()
        && text.trim_matches(' ') == text
        && text.chars().count() <= MAX_CHARS
        && !text.chars().any(is_hidden)
}

/// A folder (`docs/`) or a file, from the worktree's root, written one way
/// only: the page turns what is typed into it.
fn is_rule_path(path: &str) -> bool {
    let bare = path.strip_suffix('/').unwrap_or(path);
    is_plain(path)
        && !bare.contains('\\')
        && !bare.starts_with('~')
        && bare.split('/').all(|c| !matches!(c, "" | "." | ".."))
        && !bare.split('/').next().is_some_and(|c| c.ends_with(':'))
        && !bare
            .split('/')
            .next()
            .is_some_and(|c| c.eq_ignore_ascii_case(".git"))
}

pub(crate) fn are_valid(paths: Option<&[String]>, deny: &[CommandRule]) -> bool {
    paths.is_none_or(|p| p.len() <= MAX_PATHS && p.iter().all(|p| is_rule_path(p)))
        && deny.len() <= MAX_COMMANDS
        && deny.iter().all(|r| is_plain(&r.text))
}

/// A call the rules refuse.
#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct Refused {
    /// `paths` or `deny`.
    pub rule: &'static str,
    /// What the person is shown: the file, or the rule's own text. Never the
    /// command, which can hold a secret.
    pub about: String,
    /// The sentence the agent gets.
    pub reason: String,
}

/// What Claude reads as a refusal of the call.
pub(crate) fn deny_json(reason: &str) -> String {
    let reason = Value::from(reason);
    format!(
        r#"{{"hookSpecificOutput":{{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":{reason}}}}}"#
    )
}

/// `text` as it can be shown: no hidden character, and not too long.
fn shown(text: &str) -> String {
    text.chars()
        .take(MAX_CHARS)
        .map(|c| if is_hidden(c) { '?' } else { c })
        .collect()
}

/// The file a call would write, from the root of the task: `Err` with what to
/// show when it is outside, or cannot be told.
fn target_in(root: &Path, target: &str, cwd: Option<&Path>) -> Result<String, String> {
    let fail = || shown(target);
    // Claude may trim, or read `~` as the home: neither is the file read here.
    if target.is_empty() || target.trim() != target || target.starts_with('~') {
        return Err(fail());
    }
    let absolute = if Path::new(target).is_absolute() {
        target.to_string()
    } else {
        let cwd = cwd.filter(|c| c.is_absolute()).ok_or_else(fail)?;
        cwd.join(target).to_str().ok_or_else(fail)?.to_string()
    };
    let root = root.to_str().ok_or_else(fail)?;
    let base = safe_repo_path(root, ".").map_err(|_| fail())?;
    let file = safe_repo_path(root, &absolute).map_err(|_| fail())?;
    // A link that leads nowhere: writing through it would create its target.
    if file.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
        return Err(fail());
    }
    let rel = file.strip_prefix(&base).map_err(|_| fail())?;
    let parts: Option<Vec<&str>> = rel.iter().map(|p| p.to_str()).collect();
    Ok(parts.ok_or_else(fail)?.join("/"))
}

/// `file` is one of `paths`, or below it. Both from the worktree's root.
fn is_within(file: &str, paths: &[String]) -> bool {
    paths.iter().any(|p| {
        let p = p.strip_suffix('/').unwrap_or(p);
        file.strip_prefix(p)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

fn is_blank(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

fn words(text: &str) -> Vec<&str> {
    text.split(is_blank).filter(|w| !w.is_empty()).collect()
}

/// `NAME=value` before a command.
fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && !name.starts_with(|c: char| c.is_ascii_digit())
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn matches(rule: &CommandRule, command: &str) -> bool {
    let text = words(&rule.text);
    if rule.how == Match::Exact {
        return words(command) == text;
    }
    let starts = |piece: &[&str]| piece.starts_with(&text);
    command
        .replace("\\\r\n", " ")
        .replace("\\\n", " ")
        .split([';', '&', '|', '\n', '\r', '`', '('])
        .any(|piece| {
            let piece = words(piece);
            let lead = piece
                .iter()
                .take_while(|w| LEADING.contains(w) || is_assignment(w))
                .count();
            (0..=lead).any(|n| starts(&piece[n..]))
        })
}

/// What refuses this call, if anything. `root`: the task's worktree. `cwd`:
/// where the agent is. A call that cannot be read is refused by the rule that
/// would have checked it.
pub(crate) fn evaluate(
    paths: Option<&[String]>,
    deny: &[CommandRule],
    root: &Path,
    tool: &str,
    input: &Map<String, Value>,
    cwd: Option<&Path>,
) -> Option<Refused> {
    let field = |k: &str| input.get(k).and_then(Value::as_str);
    if let (Some(paths), Some((_, key))) = (paths, FILE_TOOLS.iter().find(|(t, _)| *t == tool)) {
        let about = match target_in(root, field(key).unwrap_or_default(), cwd) {
            Ok(file) if is_within(&file, paths) => return None,
            Ok(file) => shown(&file),
            Err(target) => target,
        };
        return Some(Refused {
            rule: "paths",
            reason: format!(
                "GitWand guardrail: this task may only change {}. It may not change {}. Leave that file as it is, by any means, and tell the person what you would have changed there.",
                paths.join(", "),
                if about.is_empty() { "this file" } else { &about },
            ),
            about,
        });
    }
    if deny.is_empty() || !COMMAND_TOOLS.contains(&tool) {
        return None;
    }
    let refused = |about: &str, what: String| {
        Refused {
        rule: "deny",
        about: about.to_string(),
        reason: format!("GitWand guardrail: {what}. Do not look for another way to run it: tell the person, who can run it."),
    }
    };
    let Some(command) = field("command") else {
        return Some(refused(
            "",
            "this command could not be read, and this task refuses some".to_string(),
        ));
    };
    let rule = deny.iter().find(|r| matches(r, command))?;
    Some(refused(
        &rule.text,
        match rule.how {
            Match::Exact => format!("this task refuses the command `{}`", rule.text),
            Match::Prefix => {
                format!("this task refuses commands that start with `{}`", rule.text)
            }
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(how: Match, text: &str) -> CommandRule {
        CommandRule {
            how,
            text: text.into(),
        }
    }

    #[test]
    fn a_prefix_is_found_in_any_piece_of_a_command() {
        let r = rule(Match::Prefix, "gh pr");
        for hit in [
            "gh pr",
            "gh pr create",
            "  gh   pr\tcreate ",
            "cd x && gh pr create",
            "true;gh pr create",
            "a || gh pr merge",
            "a & gh pr merge",
            "a | gh pr merge",
            "a\ngh pr merge",
            "gh \\\n pr merge",
            "echo $(gh pr list)",
            "echo `gh pr list`",
            "(gh pr list)",
            "GH_TOKEN=x A=1 gh pr list",
            "if true; then gh pr list; fi",
            "sudo gh pr list",
        ] {
            assert!(matches(&r, hit), "{hit}");
        }
        for miss in [
            "gh",
            "gh prs",
            "gh issue list",
            "echo gh pr",
            "ghx pr",
            "git log",
        ] {
            assert!(!matches(&r, miss), "{miss}");
        }
        // A rule on a leading word itself.
        assert!(matches(&rule(Match::Prefix, "sudo"), "sudo ls"));
    }

    #[test]
    fn exact_is_the_whole_command() {
        let r = rule(Match::Exact, "pnpm test");
        assert!(matches(&r, " pnpm  test\n"));
        for miss in ["pnpm test --run", "cd x && pnpm test", "pnpm"] {
            assert!(!matches(&r, miss), "{miss}");
        }
    }

    #[test]
    fn rules_are_written_one_way() {
        let ok = |p: &str| are_valid(Some(&[p.to_string()]), &[]);
        for p in ["docs/", "README.md", "apps/desktop/", ".github/", "é à/"] {
            assert!(ok(p), "{p}");
        }
        for p in [
            "",
            " docs",
            "/etc",
            "./docs",
            "a//b",
            "a/../b",
            "..",
            ".",
            "/",
            "C:/x",
            "a\\b",
            "~/x",
            ".git/",
            ".GIT",
            "a\u{202e}b",
            "a\nb",
        ] {
            assert!(!ok(p), "{p:?}");
        }
        assert!(!ok(&"a".repeat(501)));
        assert!(!are_valid(Some(&vec!["a".to_string(); 21]), &[]));
        assert!(!are_valid(None, &vec![rule(Match::Exact, "a"); 51]));
        assert!(!are_valid(None, &[rule(Match::Exact, "a\u{7}")]));
        assert!(are_valid(None, &[rule(Match::Exact, "a")]));
    }

    #[test]
    fn a_file_tool_writes_only_within_the_paths() {
        let top = std::env::temp_dir().join(format!(
            "gitwand-guard-rules-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let root = top.join("repo");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("README.md"), "x").unwrap();
        let paths = vec!["docs/".to_string(), "README.md".to_string()];
        let ask = |tool: &str, key: &str, target: &str, cwd: &Path| {
            let input = json!({ key: target });
            let input = input.as_object().unwrap();
            evaluate(Some(&paths), &[], &root, tool, input, Some(cwd)).map(|r| r.about)
        };
        let abs = |p: &str| root.join(p).to_string_lossy().into_owned();
        let write = |target: &str| ask("Write", "file_path", target, &root);
        assert_eq!(write(&abs("docs/new/deep.md")), None);
        assert_eq!(write(&abs("README.md")), None);
        assert_eq!(write("docs/a.md"), None);
        assert_eq!(ask("Edit", "file_path", "a.md", &root.join("docs")), None);
        assert_eq!(
            ask("NotebookEdit", "notebook_path", "docs/a.ipynb", &root),
            None
        );
        assert_eq!(write(&abs("src/a.ts")), Some("src/a.ts".into()));
        assert_eq!(write(&abs("docs2/a.md")), Some("docs2/a.md".into()));
        assert_eq!(write(&abs("README.md.bak")), Some("README.md.bak".into()));
        assert_eq!(write(&abs("docs/../src/a.ts")), Some("src/a.ts".into()));
        for out in ["../other/a.md", "~/a.md", " docs/a.md", ""] {
            assert_eq!(write(out), Some(out.to_string()), "{out}");
        }
        // The wrong field names no file.
        assert!(ask("Edit", "path", "docs/a.md", &root).is_some());
        // Not a tool that writes a file.
        assert_eq!(ask("Read", "file_path", &abs("src/a.ts"), &root), None);
        assert_eq!(ask("Bash", "command", "echo x > src/a.ts", &root), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(root.join("src"), root.join("docs/link")).unwrap();
            symlink(top.join("nowhere"), root.join("docs/dangling")).unwrap();
            assert_eq!(write(&abs("docs/link/a.ts")), Some("src/a.ts".into()));
            assert!(write(&abs("docs/dangling")).is_some());
        }
        std::fs::remove_dir_all(&top).unwrap();
    }

    #[test]
    fn a_refused_command_names_the_rule_and_never_the_command() {
        let deny = [rule(Match::Prefix, "gh pr")];
        let ask = |tool: &str, input: Value| {
            let input = input.as_object().unwrap();
            evaluate(None, &deny, Path::new("/x"), tool, input, None)
        };
        let r = ask("Bash", json!({"command": "S=hunter2 gh pr create"})).unwrap();
        assert_eq!((r.rule, r.about.as_str()), ("deny", "gh pr"));
        assert!(r.reason.contains("`gh pr`") && !r.reason.contains("hunter2"));
        assert!(ask("Monitor", json!({"command": "gh pr checks"})).is_some());
        assert!(ask("Bash", json!({"cmd": "ls"})).is_some());
        assert_eq!(ask("Bash", json!({"command": "ls"})), None);
        assert_eq!(ask("Write", json!({"file_path": "/etc/x"})), None);
    }

    #[test]
    fn the_refusal_is_the_json_claude_reads() {
        let v: Value = serde_json::from_str(&deny_json("a \"b\"")).unwrap();
        assert_eq!(
            v,
            json!({"hookSpecificOutput": {"hookEventName": "PreToolUse",
                "permissionDecision": "deny", "permissionDecisionReason": "a \"b\""}})
        );
    }
}
