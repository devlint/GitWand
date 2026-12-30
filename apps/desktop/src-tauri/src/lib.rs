pub(crate) mod combined;
pub(crate) mod commands;
pub mod git;
#[cfg(test)]
mod ipc_guard_tests;
pub(crate) mod keychain;
mod own_writes;
mod page;
pub(crate) mod process_tree;
pub(crate) mod repo_registry;
pub(crate) mod shell_env;
pub(crate) mod stack;
pub(crate) mod types;
mod window_state;
pub(crate) mod worktree;

pub(crate) use crate::types::*;
// Used only by the `#[cfg(test)] mod tests` block below (parse_gh_pr_json,
// parse_gh_issue_json, parse_wip_status reference). Production code in
// lib.rs no longer reaches into `crate::git` after the §3.4h split — all
// callers moved to `commands::read::*`.
#[allow(unused_imports)]
pub(crate) use crate::git::*;

use repo_registry::RepoDir;
use tauri::{Emitter, Manager};
#[cfg(feature = "telemetry")]
use tauri_plugin_aptabase::EventTracker;
use tauri_plugin_global_shortcut::GlobalShortcutExt;

// Release builds MUST be built with `--features telemetry` (see
// release.yml). Without it, `tauri-plugin-aptabase` is entirely absent
// (it's an optional dependency, see Cargo.toml's [features] section), so a
// release shipped without this flag would silently lose all analytics —
// this turns that mistake into a build failure instead.
#[cfg(all(not(debug_assertions), not(feature = "telemetry")))]
compile_error!(
    "release builds must be built with --features telemetry \
     (see release.yml). A release without it silently loses all analytics."
);

// GitWand Desktop — Tauri backend
//
// Most of the resolution logic runs in the frontend via @gitwand/core (TypeScript).
// This Rust backend handles:
// - Native file system access (reading conflicted files, browsing directories)
// - Git command execution
// - Window management
//
// ─── Trust boundaries ──────────────────────────────────────
//
// Tauri commands live on a trust boundary: inputs come from the webview,
// where they may originate from untrusted repo content (READMEs, PR bodies,
// file names). Categories of commands and their security invariants:
//
// 1. **Filesystem read/write** (`read_file`, `write_file`):
//    - `cwd` is a `RepoDir`: a folder the user opened (`repo_registry`).
//    - Paths are constrained under it by `RepoDir::file` (`safe_repo_path`).
//    - No `..` segments may escape the root.
//
// 2. **Git command execution** (`get_conflicted_files`, diff/log/status, etc.):
//    - Arguments are passed mechanically via `.arg()` — never interpolated
//      into a shell string. Safe by construction against command injection.
//    - `cwd` is used as `.current_dir()` for the process, so the git binary
//      itself confines filesystem access to the repo.
//
// 3. **External CLI execution** (`gh`, `claude`, editor): same rules as (2).
//    `claude` runs with API-key env vars stripped to force the OAuth session.
//
// 4. **Window / IPC events**: trusted frontend-only surface.
//
// When adding a new command, classify it against one of these categories and
// reuse the helpers below.

// ─── Git read commands → commands/read.rs ─────────────────────
// (git_status, git_diff, git_log, git_repo_state, git_show,
//  git_file_log{,_pickaxe,_range}, git_blame, preview_merge — §3.4h)
//
// Parity wrappers below remain in lib.rs and route through
// `commands::read::*`. Internal helpers (libgit2_branch_status,
// libgit2_file_statuses, compute_push_remote_via_cli, git_status_cli,
// merge_file_preview) live there alongside their only callers.

// `gh_*` commands (list_prs, create_pr, list_reviewer_candidates,
// checkout_pr, merge_pr, pr_detail, pr_diff, pr_checks) migrated to
// `src/commands/gh.rs` (§3.4e). Handler entries below route to
// `commands::gh::*`.

// `parse_gh_pr_json` + `gh_pr_raw_to_pr` migrated to `src/git/parse.rs`
// as part of §3.4 (lib.rs split). Resolved here via the glob
// `pub(crate) use crate::git::*;` at the top of this file.

// gh_create_pr → commands/gh.rs

// gh_list_reviewer_candidates → commands/gh.rs

// gh_checkout_pr → commands/gh.rs

// gh_merge_pr → commands/gh.rs

// gh_pr_detail → commands/gh.rs

// gh_pr_diff → commands/gh.rs

// gh_pr_checks → commands/gh.rs

// ─── Read .gitwandrc ──────────────────────────────────────

// ─── Claude Code CLI (piggyback on user's local install) ─────
//
// Wraps the official `claude` CLI (Claude Code) so GitWand can use the
// user's existing Claude Max/Pro subscription without implementing OAuth
// ourselves. Inspired by Solo's approach, but headless (no PTY): we only
// need one-shot prompts for commit messages, merge resolution and PR review.

// `ClaudeCliInfo` struct + `CLAUDE_AUTH_OVERRIDE_ENV` const migrated
// to `src/types.rs` as part of §3.4. Resolved here via
// `pub(crate) use crate::types::*;`.

// `strip_claude_auth_env` + `resolve_claude_binary` + `resolve_codex_binary`
// + `resolve_opencode_binary` + `resolve_copilot_binary`
// + `resolve_antigravity_binary` + 15 AI CLI commands
// (detect_claude_cli, claude_cli_prompt, detect_codex_cli, codex_cli_prompt,
// codex_list_models,
// claude_cli_login, detect_opencode_cli, opencode_cli_prompt,
// opencode_list_models, detect_copilot_cli, copilot_cli_prompt, copilot_list_models,
// detect_antigravity_cli, antigravity_cli_prompt, antigravity_list_models)
// migrated to `src/commands/ai.rs` (§3.4f).
// Handler entries below route to `commands::ai::*`.

// ─── Workspaces ───────────────────────────────────────────────

// `WorkspaceRepo` and `WorkspaceConfig` migrated to `src/types.rs` as
// part of §3.4. Resolved here via `pub(crate) use crate::types::*;`.

// `WorkspaceRepoStatus`, `WorkspaceWipItem`, and `WorkspaceRepoPrs`
// migrated to `src/types.rs` as part of §3.4. Resolved here via
// `pub(crate) use crate::types::*;`.

// `Issue`, `GhIssue*` deserialization helpers and `parse_gh_issue_json`
// migrated to `src/types.rs` and `src/git/parse.rs` as part of §3.4.
// Resolved here via
// `pub(crate) use crate::types::*;` and `pub(crate) use crate::git::*;`.

// `workspace_read` migrated to `src/commands/workspace.rs` (§3.4). The
// handler entry below now points to `commands::workspace::*`.

// `libgit2_*` helpers + `format_iso8601` + `unix_to_ymdhms` migrated
// to `src/git/libgit2.rs` (§3.4 / P3.3a).
// `workspace_wip_all` + `workspace_prs_all` migrated to
// `src/commands/workspace.rs` (§3.4). Handler entries below route to
// `commands::workspace::*`.

// detect_claude_cli → commands/ai.rs

// claude_cli_prompt → commands/ai.rs

// ─── Codex CLI provider (v2.0) ─────────────────────────────
//
// OpenAI Codex CLI integration — mirrors the Claude Code CLI flow but
// shells out to `codex exec "<prompt>"` instead of `claude -p`. `codex
// exec` is the official non-interactive entry point (the REPL-style
// `codex` without subcommand would hang waiting for user input). No
// `--quiet` flag — it doesn't exist on `codex exec` and adding one
// fails with `unexpected argument '--quiet'`.
//
// Auth: either OAuth via `codex login` (uses ChatGPT subscription) or
// `OPENAI_API_KEY` env var. The CLI surfaces a clear error at first call
// when neither is set, so detection matches the Claude pattern: tiny ping
// prompt that exits 0 when auth works.

// `CodexCliInfo` migrated to `src/types.rs` as part of §3.4.
// Resolved here via `pub(crate) use crate::types::*;`.

// resolve_codex_binary → commands/ai.rs

// detect_codex_cli → commands/ai.rs

// codex_cli_prompt → commands/ai.rs

// ─── Clone & Fork (v2.0) ───────────────────────────────────
//
// Both commands are synchronous shell-outs that block on completion.
// Real-time progress events are deliberately deferred — they'd require
// introducing async commands + Tauri event emit + SSE on the dev-server,
// which is a chantier of its own. The frontend shows a spinner while
// these run; on a fast network a typical clone is sub-second to a few
// seconds and the spinner is acceptable.

// claude_cli_login → commands/ai.rs

// ─── Parity probe re-exports ───────────────────────────────
//
// `#[tauri::command]` generates a helper `pub struct __cmd__<fn_name>` next
// to the function, and making the wrapped fn itself `pub` collides with that
// helper's name in the macro namespace (E0255). So we keep the Tauri commands
// private and expose tiny `pub fn <name>_parity` wrappers that the
// `parity-probe` example (see `examples/parity_probe.rs`) imports to run the
// *same* code paths as the Tauri handler, without going through a Tauri
// `Invoke`.
//
// These wrappers are always compiled — they're 3-line passthroughs with no
// runtime cost, and keeping them unconditional avoids the "works with this
// feature, breaks without it" class of bugs.

/// Parity entry point — explicitly calls the CLI-backed implementation.
/// The user-facing `git_status` Tauri command uses libgit2 (P3.3b), but
/// parity tests must compare against the CLI implementation that the Node
/// dev-server also uses. Don't redirect this to the libgit2 version.
pub fn git_status_parity(cwd: String) -> Result<GitStatus, String> {
    commands::read::git_status_cli(RepoDir::parse(&cwd)?.as_str().to_string(), None)
}

/// Parity entry point for the home screen's read of your pull requests.
pub fn gh_my_prs_parity(
    repos: Vec<String>,
    task_repos: Vec<String>,
) -> Result<Vec<commands::gh::MyPrsRepo>, String> {
    commands::gh::gh_my_prs_inner(repos, task_repos)
}

/// Bench entry point — calls the libgit2 fast path *in isolation*, so the
/// bench can measure it directly without the CLI fallback masking the
/// numbers. NOT used for parity testing — the libgit2 output may diverge
/// from CLI on edge cases (and the CLI fallback handles those at runtime).
///
/// The bench runs both `git_status_parity` (CLI) and this function
/// (libgit2) on the same fixture so the delta is visible.
pub fn git_status_libgit2_parity(cwd: String) -> Result<GitStatus, String> {
    commands::read::git_status_libgit2(RepoDir::parse(&cwd)?.as_str())
}

pub fn git_log_parity(
    cwd: String,
    count: Option<i32>,
    all: Option<bool>,
    author: Option<String>,
) -> Result<Vec<GitLogEntry>, String> {
    // Command fns are now `async` (run off the UI thread). These `*_parity`
    // wrappers are sync entry points for the parity-probe example, so block on
    // the future here to keep their signatures unchanged.
    tauri::async_runtime::block_on(commands::read::git_log(
        RepoDir::parse(&cwd)?,
        count,
        all,
        author,
        None,
        None,
        None,
        None,
    ))
}

/// Parity entry point for `git_diff`. Exercises the shipped implementation,
/// libgit2 fast path and directory branch included, both of which have drifted
/// from the Node dev-server before: the directory branch (an untracked folder,
/// or a nested repo) lived only in the dev-server for several releases with
/// nothing comparing the two (issue #183), and the v3.10.0 libgit2 fast path
/// has to stay indistinguishable from the CLI output that route produces.
pub fn git_diff_parity(cwd: String, path: String, staged: bool) -> Result<types::GitDiff, String> {
    tauri::async_runtime::block_on(commands::read::git_diff(
        RepoDir::parse(&cwd)?,
        path,
        staged,
    ))
}

/// Parity entry point for `git_show` (multi-file commit diff). Same
/// reasoning as `git_diff_parity`.
pub fn git_show_parity(cwd: String, hash: String) -> Result<Vec<types::GitDiff>, String> {
    tauri::async_runtime::block_on(commands::read::git_show(RepoDir::parse(&cwd)?, hash))
}

/// `budget` overrides the 16 MB payload budget so the parity suite can
/// exercise the cut with small repos; `None` = the production constant. Only
/// the probe calls this — the Tauri command itself has no override.
pub fn git_combined_diff_parity(
    cwd: String,
    hashes: Vec<String>,
    paths: Option<Vec<String>>,
    budget: Option<usize>,
) -> Result<types::CombinedDiff, String> {
    match budget {
        None => tauri::async_runtime::block_on(commands::combined::git_combined_diff(
            RepoDir::parse(&cwd)?,
            hashes,
            paths,
        )),
        Some(b) => combined::replay::combined_diff_with_budget(
            RepoDir::parse(&cwd)?.as_str(),
            &hashes,
            paths.as_deref(),
            b,
        ),
    }
}

/// Parity entry point for `git_file_lineage`.
pub fn git_file_lineage_parity(
    cwd: String,
    path: String,
) -> Result<Vec<types::FileLineageEntry>, String> {
    tauri::async_runtime::block_on(commands::combined::git_file_lineage(
        RepoDir::parse(&cwd)?,
        path,
    ))
}

pub fn git_branches_parity(cwd: String) -> Result<Vec<types::GitBranch>, String> {
    tauri::async_runtime::block_on(commands::ops::git_branches(RepoDir::parse(&cwd)?, None))
}

/// Parity entry point for `git_blame`. Same reasoning as `git_diff_parity`.
pub fn git_blame_parity(
    cwd: String,
    path: String,
    algorithm: Option<String>,
) -> Result<Vec<types::BlameLine>, String> {
    tauri::async_runtime::block_on(commands::read::git_blame(
        RepoDir::parse(&cwd)?,
        path,
        algorithm,
    ))
}

/// Parity entry point for `read_file`. Exposed for the *failure* case above
/// all: `read_file` is `std::fs::read_to_string`, which rejects a file that is
/// not valid UTF-8, while the dev-server used to substitute U+FFFD and return
/// success. That divergence hid a bug where one such file made every conflict
/// in a repository unresolvable in the packaged app, while `pnpm dev:web`
/// loaded it fine, so QA could not reproduce it (issue #188).
pub fn read_file_parity(cwd: String, path: String) -> Result<String, String> {
    tauri::async_runtime::block_on(commands::files::read_file(RepoDir::parse(&cwd)?, path))
}

/// Parity entry point for `read_commit_template`. The path comes from git
/// config on both sides, a leading `~` is expanded from HOME (then
/// USERPROFILE), and only a small regular file is read. The answer is the
/// command's JSON (`{ content, commentPrefix, cleanup, verbose }`, or null
/// when unset).
pub fn read_commit_template_parity(cwd: String) -> Result<serde_json::Value, String> {
    let found = tauri::async_runtime::block_on(commands::read::read_commit_template(
        RepoDir::parse(&cwd)?,
    ))?;
    serde_json::to_value(found).map_err(|e| e.to_string())
}

/// Parity entry point for the Claude Code hooks commands, on an explicit
/// config directory (never the real one). `action` is `install`, `remove` or
/// `status`; the answer is the command's JSON.
pub fn claude_hooks_parity(
    action: String,
    config_dir: String,
) -> Result<serde_json::Value, String> {
    let dir = std::path::Path::new(&config_dir);
    let status = match action.as_str() {
        "install" => commands::claude_hooks::install_in(dir)?,
        "remove" => commands::claude_hooks::remove_in(dir)?,
        "status" => commands::claude_hooks::status_in(dir),
        other => return Err(format!("unknown action: {other}")),
    };
    serde_json::to_value(status).map_err(|e| e.to_string())
}

/// Parity entry point for the pure parts of the permission requests (see
/// `tests/parity/agent-permissions.test.mjs`). `args` per action:
/// `summarize { toolName, input (JSON text), cwd? }` → the summary;
/// `canonical { input }` → the canonical string; `decision { decision,
/// reason? }` → the decision JSON string; `foreign { configDir?, cwd? }` →
/// bool; `hooks {}` → `gitwand_hooks()`.
pub fn agent_permissions_parity(
    action: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    use commands::agent_permissions as ap;
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let input = || -> Result<serde_json::Value, String> {
        serde_json::from_str(&s("input").ok_or("missing input")?).map_err(|e| e.to_string())
    };
    match action.as_str() {
        "summarize" => {
            let tool = s("toolName").ok_or("missing toolName")?;
            let cwd = s("cwd").map(std::path::PathBuf::from);
            let summary = ap::summarize(&tool, &input()?, cwd.as_deref());
            serde_json::to_value(summary).map_err(|e| e.to_string())
        }
        "canonical" => Ok(serde_json::Value::String(ap::canonical(&input()?))),
        "decision" => {
            let d = match s("decision").as_deref() {
                Some("allow") => ap::Decision::Allow,
                Some("deny") => ap::Decision::Deny(s("reason").unwrap_or_default()),
                other => return Err(format!("unknown decision: {other:?}")),
            };
            Ok(serde_json::Value::String(ap::decision_json(&d)))
        }
        // Hold a request in the verdict format, answer it, and report what the
        // holder receives: `{ kind: "verdict", decision, reason }`.
        "verdict-answer" => {
            let d = match s("decision").as_deref() {
                Some("allow") => ap::Decision::Allow,
                Some("deny") => ap::Decision::Deny(s("reason").unwrap_or_default()),
                other => return Err(format!("unknown decision: {other:?}")),
            };
            let hub = ap::PermissionHub::new(|_| {});
            hub.attach();
            let summary = ap::summarize("bash", &serde_json::json!({}), None);
            let (id, rx) = hub
                .hold_verdict(
                    1,
                    "bash",
                    serde_json::json!({}),
                    summary,
                    std::time::Instant::now(),
                )
                .ok_or("not held")?;
            if !hub.answer(&id, d) {
                return Err("not pending".into());
            }
            match rx.try_recv() {
                Ok(ap::Outcome::Verdict(ap::Decision::Allow)) => {
                    Ok(serde_json::json!({ "kind": "verdict", "decision": "allow", "reason": "" }))
                }
                Ok(ap::Outcome::Verdict(ap::Decision::Deny(reason))) => Ok(
                    serde_json::json!({ "kind": "verdict", "decision": "deny", "reason": reason }),
                ),
                other => Err(format!("unexpected outcome: {other:?}")),
            }
        }
        "foreign" => {
            let cfg = s("configDir").map(std::path::PathBuf::from);
            let cwd = s("cwd").map(std::path::PathBuf::from);
            Ok(serde_json::Value::Bool(ap::has_foreign_permission_hook(
                cfg.as_deref(),
                cwd.as_deref(),
            )))
        }
        "hooks" => Ok(commands::claude_hooks::gitwand_hooks()),
        other => Err(format!("unknown action: {other}")),
    }
}

/// `terminal { action, ...args }`: see `commands::terminal::parity`.
pub fn terminal_parity(
    action: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    commands::terminal::parity(&action, args)
}

/// `runs { action, ...args }`: see `commands::agent_runs::parity`.
pub fn runs_parity(action: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    commands::agent_runs::parity(&action, args)
}

/// Parity entry point for `ai_http_request`. Its open-endpoint gate, whose
/// native question the dev-server cannot mirror (and says so), is replaced by
/// a loopback-only one: the gate lets loopback through without asking, and
/// the probe refuses every other origin rather than reach it unasked. Only
/// `auth: "none"`, so no key is read from the keychain. Answers
/// `{ status, body }`, as the command.
pub fn ai_http_request_parity(
    method: String,
    url: String,
    body: Option<String>,
    auth: String,
    timeout_secs: Option<u64>,
) -> Result<serde_json::Value, String> {
    // Never reach for the user's stored key from a test binary.
    if auth != "none" {
        return Err("parity probe: ai_http_request only runs with auth \"none\"".to_string());
    }
    let res = commands::ai_http::ai_http_request_inner(
        &method,
        &url,
        body.as_deref(),
        &auth,
        timeout_secs,
        |target| {
            if commands::ai_http::is_loopback(target) {
                Ok(())
            } else {
                Err("parity probe: ai_http_request only reaches loopback".to_string())
            }
        },
    )?;
    serde_json::to_value(res).map_err(|e| e.to_string())
}

/// Parity entry point for `list_repo_dir` (v3.11.2). Rust classifies ignored
/// entries in process with libgit2; the dev-server shells out to
/// `git check-ignore`. Two mechanisms answering one question is exactly what
/// parity coverage exists for.
pub fn list_repo_dir_parity(
    cwd: String,
    dir: String,
    include_ignored: bool,
) -> Result<types::RepoDirListing, String> {
    tauri::async_runtime::block_on(commands::files::list_repo_dir(
        RepoDir::parse(&cwd)?,
        dir,
        include_ignored,
    ))
}

/// Parity entry points for the three Conflict Predictor commands. Until
/// v3.11.0 the dev-server had no route for any of them: `previewMerge` POSTed
/// to a path that did not exist and swallowed the failure into `[]`, and the
/// other two were Tauri-only stubs returning `[]`. The whole predictor was
/// therefore invisible under `pnpm dev:web`, reporting every merge as clean.
/// Parity entry point for `git_rebase_onto` (v3.11). Destructive, so its
/// parity test drives two independent fixture clones rather than comparing two
/// runs against one working tree.
pub fn git_rebase_onto_parity(cwd: String, onto: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::block_on(commands::ops::git_rebase_onto(
        RepoDir::parse(&cwd)?,
        onto,
        None,
    ))
    .map(|r| serde_json::json!({ "conflict": r.conflict }))
}

/// Parity entry point for `git_operation_action`. Destructive, so its parity
/// test drives two independent fixture repos rather than comparing two runs
/// against one working tree.
pub fn git_operation_action_parity(
    cwd: String,
    operation: String,
    action: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::block_on(commands::ops::git_operation_action(
        RepoDir::parse(&cwd)?,
        operation,
        action,
        None,
    ))
    .map(|r| serde_json::json!({ "halted": r.halted }))
}

fn parity_opt(args: &serde_json::Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

fn parity_arg<T: serde::de::DeserializeOwned>(
    args: &serde_json::Value,
    key: &str,
) -> Result<T, String> {
    serde_json::from_value(args.get(key).cloned().unwrap_or_default())
        .map_err(|e| format!("invalid arg '{key}': {e}"))
}

fn parity_json<T: serde::Serialize>(value: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn parity_merged_parents(
    args: &serde_json::Value,
) -> Result<Vec<crate::stack::MergedParentHint>, String> {
    match args.get("mergedParents") {
        None | Some(serde_json::Value::Null) => Ok(vec![]),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| format!("invalid arg 'mergedParents': {e}")),
    }
}

/// Collapse any success payload to a marker.
///
/// A closure cannot do this job: it would be monomorphised on its first use,
/// and these commands return several different `Ok` types — `()` for some,
/// `Option<SnapshotMeta>` for the ones that can take a snapshot. The tests
/// assert on the repository, never on the payload.
fn parity_ok_marker<T>(_: T) -> serde_json::Value {
    serde_json::json!({ "ok": true })
}

/// Opens the probe's own folders, which no user picked: `list` is separated
/// like `PATH`. Memory-only, and never called by the app: it refuses a
/// registry backed by the user's file.
pub fn seed_opened_repos_parity(list: &std::ffi::OsStr) -> Result<(), String> {
    std::env::split_paths(list)
        .filter(|p| !p.as_os_str().is_empty())
        .try_for_each(|p| repo_registry::seed_in_memory(&p))
}

/// Parity entry point for commands that would otherwise each need their own
/// wrapper and probe arm.
///
/// The probe already takes JSON on stdin, so one dispatcher keyed on the
/// command name covers many commands with short arms instead of as many
/// wrapper-plus-arm pairs. Only commands the parity suite actually drives are
/// listed; an unknown name is an error, never a silent no-op, because a test
/// that quietly exercises nothing is worse than a missing test.
pub fn command_parity(
    command: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let s = |key: &str| -> Result<String, String> {
        args.get(key)
            .and_then(|v| v.as_str())
            .map(|v| v.to_string())
            .ok_or_else(|| format!("missing required arg '{}' for {}", key, command))
    };

    let identity = || parity_arg::<Option<commands::identity::CommitIdentity>>(&args, "identity");
    // A command's folder, refused as Tauri refuses its argument.
    let dir = |key: &str| RepoDir::parse(&s(key)?);
    let number = || {
        args["number"]
            .as_i64()
            .ok_or_else(|| format!("missing required arg 'number' for {command}"))
    };
    // `paths`, or the one `path`.
    let paths = || -> Result<Vec<String>, String> {
        match args.get("paths") {
            Some(v) => serde_json::from_value(v.clone()).map_err(|e| e.to_string()),
            None => Ok(vec![s("path")?]),
        }
    };

    // Signatures verified against commands/ops.rs. `snapshots_enabled` is
    // forced to Some(false) everywhere it exists: a snapshot writes into the
    // repository, and two independently built repositories would then differ
    // for a reason that has nothing to do with the refusal under test.
    match command.as_str() {
        "git_merge" => tauri::async_runtime::block_on(commands::ops::git_merge(
            dir("cwd")?,
            s("branch")?,
            args["noFf"].as_bool(),
            identity()?,
        ))
        .map(|r| serde_json::json!({ "success": r.success, "message": r.message })),
        "git_cherry_pick" => tauri::async_runtime::block_on(commands::ops::git_cherry_pick(
            dir("cwd")?,
            vec![s("hash")?],
            None,
            identity()?,
        ))
        .map(|r| serde_json::json!({ "success": r.success, "message": r.message })),
        "git_revert_commit" => tauri::async_runtime::block_on(commands::ops::git_revert_commit(
            dir("cwd")?,
            s("hash")?,
            None,
            identity()?,
        ))
        .map(|r| serde_json::json!({ "success": r.success, "message": r.message })),
        "git_reset_to_commit" => tauri::async_runtime::block_on(
            commands::ops::git_reset_to_commit(dir("cwd")?, s("hash")?, s("mode")?, Some(false)),
        )
        .map(parity_ok_marker),
        "git_discard" => tauri::async_runtime::block_on(commands::ops::git_discard(
            dir("cwd")?,
            paths()?,
            args.get("untracked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            Some(false),
        ))
        .map(parity_ok_marker),
        "git_stash" => {
            tauri::async_runtime::block_on(commands::ops::git_stash(dir("cwd")?, None, identity()?))
                .map(parity_ok_marker)
        }
        // Takes no index, unlike git_stash_apply.
        "git_stash_pop" => {
            tauri::async_runtime::block_on(commands::ops::git_stash_pop(dir("cwd")?))
                .map(parity_ok_marker)
        }
        "git_stash_apply" => tauri::async_runtime::block_on(commands::ops::git_stash_apply(
            dir("cwd")?,
            args.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
        ))
        .map(parity_ok_marker),
        "git_checkout_commit" => tauri::async_runtime::block_on(
            commands::ops::git_checkout_commit(dir("cwd")?, s("hash")?, Some(false)),
        )
        .map(parity_ok_marker),
        "git_switch_branch" => tauri::async_runtime::block_on(commands::ops::git_switch_branch(
            dir("cwd")?,
            s("branch")?,
            Some(false),
        ))
        .map(parity_ok_marker),
        "git_add_to_gitignore" => tauri::async_runtime::block_on(
            commands::ops::git_add_to_gitignore(dir("cwd")?, s("path")?),
        )
        .map(parity_ok_marker),
        "git_rebase_onto" => tauri::async_runtime::block_on(commands::ops::git_rebase_onto(
            dir("cwd")?,
            s("onto")?,
            identity()?,
        ))
        .map(|r| serde_json::json!({ "conflict": r.conflict })),
        "git_operation_action" => {
            tauri::async_runtime::block_on(commands::ops::git_operation_action(
                dir("cwd")?,
                s("operation")?,
                s("action")?,
                identity()?,
            ))
            .map(|r| serde_json::json!({ "halted": r.halted }))
        }
        "git_commit_fixup" => tauri::async_runtime::block_on(commands::ops::git_commit_fixup(
            dir("cwd")?,
            s("target")?,
            identity()?,
        ))
        .map(parity_ok_marker),
        "git_rebase_autosquash" => tauri::async_runtime::block_on(
            commands::ops::git_rebase_autosquash(dir("cwd")?, s("base")?, identity()?),
        )
        .map(parity_ok_marker),
        "git_amend_commit" => tauri::async_runtime::block_on(commands::ops::git_amend_commit(
            dir("cwd")?,
            s("message")?,
            identity()?,
        ))
        .map(parity_ok_marker),
        "git_commit" => tauri::async_runtime::block_on(commands::ops::git_commit(
            dir("cwd")?,
            s("message")?,
            identity()?,
        ))
        .map(parity_ok_marker),
        "git_create_branch" => tauri::async_runtime::block_on(commands::ops::git_create_branch(
            dir("cwd")?,
            s("name")?,
            args["checkout"].as_bool().unwrap_or(false),
            parity_opt(&args, "startPoint"),
        ))
        .map(parity_ok_marker),
        "gh_checkout_pr" => {
            tauri::async_runtime::block_on(commands::gh::gh_checkout_pr(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "gh_pr_diff" => {
            tauri::async_runtime::block_on(commands::gh::gh_pr_diff(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "gl_mr_diff" => {
            tauri::async_runtime::block_on(commands::gitlab::gl_mr_diff(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "az_pr_diff" => {
            tauri::async_runtime::block_on(commands::azure::az_pr_diff(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "az_pr_files" => {
            tauri::async_runtime::block_on(commands::azure::az_pr_files(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "bb_list_issues" => tauri::async_runtime::block_on(commands::bitbucket::bb_list_issues(
            dir("cwd")?,
            s("filter")?,
            None,
        ))
        .map(parity_ok_marker),
        "bb_pr_diff" => {
            tauri::async_runtime::block_on(commands::bitbucket::bb_pr_diff(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "bb_pr_files" => {
            tauri::async_runtime::block_on(commands::bitbucket::bb_pr_files(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "bb_pr_annotations" => tauri::async_runtime::block_on(
            commands::bitbucket::bb_pr_annotations(dir("cwd")?, number()?),
        )
        .map(parity_ok_marker),
        "gitea_pr_diff" => {
            tauri::async_runtime::block_on(commands::gitea::gitea_pr_diff(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "gl_checkout_mr" => {
            tauri::async_runtime::block_on(commands::gitlab::gl_checkout_mr(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "gitea_checkout_pr" => tauri::async_runtime::block_on(commands::gitea::gitea_checkout_pr(
            dir("cwd")?,
            number()?,
        ))
        .map(parity_ok_marker),
        "az_checkout_pr" => {
            tauri::async_runtime::block_on(commands::azure::az_checkout_pr(dir("cwd")?, number()?))
                .map(parity_ok_marker)
        }
        "bb_checkout_pr" => tauri::async_runtime::block_on(commands::bitbucket::bb_checkout_pr(
            dir("cwd")?,
            number()?,
        ))
        .map(parity_ok_marker),
        "git_delete_branch" => tauri::async_runtime::block_on(commands::ops::git_delete_branch(
            dir("cwd")?,
            s("name")?,
            false,
        ))
        .map(parity_ok_marker),
        "git_interactive_rebase" => {
            tauri::async_runtime::block_on(commands::ops::git_interactive_rebase(
                dir("cwd")?,
                s("base")?,
                parity_arg::<Option<_>>(&args, "todoLines")?.unwrap_or_default(),
                identity()?,
            ))
            .map(|r| serde_json::json!({ "conflict": r.conflict }))
        }
        "git_pull" => tauri::async_runtime::block_on(commands::ops::git_pull(
            dir("cwd")?,
            s("strategy")?,
            Some(false),
            identity()?,
        ))
        .map(|r| serde_json::json!({ "success": r.success, "message": r.message })),
        // As the interface calls it for a background fetch: no progress shown.
        "git_fetch" => tauri::async_runtime::block_on(commands::ops::git_fetch(
            dir("cwd")?,
            tauri::ipc::Channel::new(|_| Ok(())),
            parity_opt(&args, "remote"),
        ))
        .and_then(parity_json),
        "git_push" => {
            let opt = |k: &str| args.get(k).and_then(|v| v.as_str()).map(str::to_string);
            tauri::async_runtime::block_on(commands::ops::git_push(
                dir("cwd")?,
                args.get("setUpstream").and_then(|v| v.as_bool()),
                args.get("force").and_then(|v| v.as_bool()),
                opt("leaseBranch"),
                opt("leaseSha"),
            ))
            .map(|r| serde_json::json!({ "success": r.success, "message": r.message }))
        }
        "git_stash_show" => tauri::async_runtime::block_on(commands::ops::git_stash_show(
            dir("cwd")?,
            args.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
        ))
        .map(|d| serde_json::json!({ "diff": d })),
        "git_fast_forward_to_upstream" => {
            tauri::async_runtime::block_on(commands::ops::git_fast_forward_to_upstream(dir("cwd")?))
                .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
        }
        "git_stage" => {
            tauri::async_runtime::block_on(commands::ops::git_stage(dir("cwd")?, paths()?))
                .map(parity_ok_marker)
        }
        "git_unstage" => {
            tauri::async_runtime::block_on(commands::ops::git_unstage(dir("cwd")?, paths()?))
                .map(parity_ok_marker)
        }
        "git_file_log" => tauri::async_runtime::block_on(commands::read::git_file_log(
            dir("cwd")?,
            s("path")?,
            args.get("count").and_then(|v| v.as_u64()).map(|n| n as u32),
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "git_file_diff" => tauri::async_runtime::block_on(commands::read::git_file_diff(
            dir("cwd")?,
            s("path")?,
            s("fromHash")?,
            s("toHash")?,
            s("fromPath").ok(),
            s("toPath").ok(),
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "git_tracked_ignored" => tauri::async_runtime::block_on(
            commands::tracked_ignored::git_tracked_ignored(dir("cwd")?),
        )
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "git_untrack_paths" => {
            let paths: Vec<String> = args
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|p| p.as_str().map(str::to_string))
                        .collect()
                })
                .ok_or_else(|| "missing required arg 'paths' for git_untrack_paths".to_string())?;
            tauri::async_runtime::block_on(commands::tracked_ignored::git_untrack_paths(
                dir("cwd")?,
                paths,
            ))
            .map(parity_ok_marker)
        }
        "git_stage_patch" => {
            tauri::async_runtime::block_on(commands::ops::git_stage_patch(dir("cwd")?, s("patch")?))
                .map(parity_ok_marker)
        }
        "git_unstage_patch" => tauri::async_runtime::block_on(commands::ops::git_unstage_patch(
            dir("cwd")?,
            s("patch")?,
        ))
        .map(parity_ok_marker),
        "git_split_commit" => tauri::async_runtime::block_on(commands::ops::git_split_commit(
            dir("cwd")?,
            s("firstPatch")?,
            s("firstMessage")?,
            s("secondMessage")?,
            identity()?,
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "git_stash_clear" => {
            tauri::async_runtime::block_on(commands::ops::git_stash_clear(dir("cwd")?))
                .map(parity_ok_marker)
        }
        "git_stash_drop" => tauri::async_runtime::block_on(commands::ops::git_stash_drop(
            dir("cwd")?,
            args.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
        ))
        .map(parity_ok_marker),
        "git_submodule_add" => tauri::async_runtime::block_on(commands::ops::git_submodule_add(
            dir("cwd")?,
            s("url")?,
            s("path")?,
        ))
        .map(parity_ok_marker),
        "git_submodule_init" => {
            tauri::async_runtime::block_on(commands::ops::git_submodule_init(dir("cwd")?))
                .map(parity_ok_marker)
        }
        "git_submodule_update" => tauri::async_runtime::block_on(
            commands::ops::git_submodule_update(dir("cwd")?, false, false),
        )
        .map(parity_ok_marker),
        "git_submodule_update_one" => tauri::async_runtime::block_on(
            commands::ops::git_submodule_update_one(dir("cwd")?, s("path")?),
        )
        .map(parity_ok_marker),
        // The commands that take an opened folder (`repo_registry`), here so
        // that their refusal is compared with the dev-server's.
        "read_file" => {
            tauri::async_runtime::block_on(commands::files::read_file(dir("cwd")?, s("path")?))
                .and_then(parity_json)
        }
        "write_file" => tauri::async_runtime::block_on(commands::files::write_file(
            dir("cwd")?,
            s("path")?,
            s("content")?,
            args.get("noFollow").and_then(|v| v.as_bool()),
        ))
        .map(parity_ok_marker),
        "read_file_at_revision" => tauri::async_runtime::block_on(
            commands::files::read_file_at_revision(dir("cwd")?, s("rev")?, s("path")?),
        )
        .and_then(parity_json),
        "list_repo_dir" => tauri::async_runtime::block_on(commands::files::list_repo_dir(
            dir("cwd")?,
            s("dir")?,
            false,
        ))
        .and_then(parity_json),
        "folder_diff" => tauri::async_runtime::block_on(commands::files::folder_diff(
            dir("cwd")?,
            s("refA")?,
            s("refB")?,
        ))
        .and_then(parity_json),
        "write_gitwandrc" => tauri::async_runtime::block_on(commands::files::write_gitwandrc(
            dir("cwd")?,
            s("content")?,
        ))
        .map(parity_ok_marker),
        // Reads of a repository: the command itself, where the arm of the same
        // name in the probe calls an inner function (`git-status`).
        "git_status" => {
            tauri::async_runtime::block_on(commands::read::git_status(dir("cwd")?, None))
                .and_then(parity_json)
        }
        "git_repo_state" => {
            tauri::async_runtime::block_on(commands::read::git_repo_state(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_refs_fingerprint" => {
            tauri::async_runtime::block_on(commands::read::git_refs_fingerprint(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_file_log_pickaxe" => tauri::async_runtime::block_on(
            commands::read::git_file_log_pickaxe(dir("cwd")?, s("path")?, s("search")?, s("mode")?),
        )
        .and_then(parity_json),
        "git_file_log_range" => tauri::async_runtime::block_on(commands::read::git_file_log_range(
            dir("cwd")?,
            s("path")?,
            parity_arg(&args, "startLine")?,
            parity_arg(&args, "endLine")?,
        ))
        .and_then(parity_json),
        "get_tree_conflicts" => {
            tauri::async_runtime::block_on(commands::ops::get_tree_conflicts(dir("cwd")?))
                .and_then(parity_json)
        }
        "leftover_conflict_markers" => tauri::async_runtime::block_on(
            commands::ops::leftover_conflict_markers(dir("cwd")?, paths()?),
        )
        .and_then(parity_json),
        "reconstruct_conflict" => tauri::async_runtime::block_on(
            commands::ops::reconstruct_conflict(dir("cwd")?, s("path")?),
        )
        .and_then(parity_json),
        "git_list_tags" => {
            tauri::async_runtime::block_on(commands::ops::git_list_tags(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_check_embedded_repo" => tauri::async_runtime::block_on(
            commands::ops::git_check_embedded_repo(dir("cwd")?, s("path")?),
        )
        .and_then(parity_json),
        "git_submodule_branches" => tauri::async_runtime::block_on(
            commands::ops::git_submodule_branches(dir("cwd")?, s("path")?),
        )
        .and_then(parity_json),
        "git_commit_submodule_changes" => {
            tauri::async_runtime::block_on(commands::ops::git_commit_submodule_changes(dir("cwd")?))
                .and_then(parity_json)
        }
        "resolve_tree_conflict" => tauri::async_runtime::block_on(
            commands::ops::resolve_tree_conflict(dir("cwd")?, s("path")?, s("choice")?),
        )
        .map(parity_ok_marker),
        "git_submodule_list" => {
            tauri::async_runtime::block_on(commands::ops::git_submodule_list(dir("cwd")?))
                .and_then(parity_json)
        }
        "repo_identity_key" => {
            tauri::async_runtime::block_on(commands::identity::repo_identity_key(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_committer_ident" => tauri::async_runtime::block_on(
            commands::identity::git_committer_ident(dir("cwd")?, identity()?),
        )
        .and_then(parity_json),
        "identity_commits" => tauri::async_runtime::block_on(
            commands::identity_commits::identity_commits(dir("cwd")?, s("base")?, identity()?),
        )
        .and_then(parity_json),
        "identity_rewrite" => {
            tauri::async_runtime::block_on(commands::identity_commits::identity_rewrite(
                dir("cwd")?,
                s("base")?,
                s("head")?,
                identity()?,
            ))
            .and_then(parity_json)
        }
        "identity_use_in_repo" => tauri::async_runtime::block_on(
            commands::identity_commits::identity_use_in_repo(dir("cwd")?, identity()?),
        )
        .map(parity_ok_marker),
        "git_get_user" => tauri::async_runtime::block_on(commands::ops::git_get_user(dir("cwd")?))
            .and_then(parity_json),
        "git_autocomplete" => tauri::async_runtime::block_on(commands::ops::git_autocomplete(
            dir("cwd")?,
            s("partial")?,
        ))
        .and_then(parity_json),
        "git_shortlog" => tauri::async_runtime::block_on(commands::ops::git_shortlog(dir("cwd")?))
            .and_then(parity_json),
        "git_author_line_stats" => {
            tauri::async_runtime::block_on(commands::ops::git_author_line_stats(dir("cwd")?))
                .and_then(parity_json)
        }
        "agent_session_list" => {
            tauri::async_runtime::block_on(commands::ops::agent_session_list(dir("cwd")?))
                .and_then(parity_json)
        }
        "detect_monorepo" => {
            tauri::async_runtime::block_on(commands::ops::detect_monorepo(dir("cwd")?))
                .and_then(parity_json)
        }
        "pr_files" => {
            tauri::async_runtime::block_on(commands::ops::pr_files(dir("cwd")?, number()?))
                .and_then(parity_json)
        }
        "path_exists" => {
            tauri::async_runtime::block_on(commands::workspace::path_exists(dir("cwd")?, s("rel")?))
                .and_then(parity_json)
        }
        "git_remote_is_address" => tauri::async_runtime::block_on(
            commands::read::git_remote_is_address(dir("cwd")?, s("remote")?),
        )
        .and_then(parity_json),
        "worktree_hooks_trust" => tauri::async_runtime::block_on(
            commands::worktree_trust::worktree_hooks_trust(dir("cwd")?),
        )
        .and_then(parity_json),
        "read_gitwandrc" => {
            tauri::async_runtime::block_on(commands::ops::read_gitwandrc(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_hook_read_pre_commit" => {
            tauri::async_runtime::block_on(commands::ops::git_hook_read_pre_commit(dir("cwd")?))
                .and_then(parity_json)
        }
        "open_in_editor" => tauri::async_runtime::block_on(commands::ops::open_in_editor(
            dir("cwd")?,
            s("path")?,
            s("editor")?,
        ))
        .map(parity_ok_marker),
        "reveal_in_file_manager" => tauri::async_runtime::block_on(
            commands::ops::reveal_in_file_manager(dir("cwd")?, s("path")?),
        )
        .map(parity_ok_marker),
        "workspace_wip_all" => parity_json(tauri::async_runtime::block_on(
            commands::workspace::workspace_wip_all(parity_arg(&args, "repos")?),
        )),
        "workspace_prs_all" => parity_json(tauri::async_runtime::block_on(
            commands::workspace::workspace_prs_all(parity_arg(&args, "repos")?),
        )),
        "gh_my_prs" => commands::gh::gh_my_prs_inner(
            parity_arg(&args, "repos")?,
            parity_arg(&args, "taskRepos")?,
        )
        .and_then(parity_json),
        "gh_task_prs" => {
            commands::gh::gh_task_prs_inner(dir("cwd")?.as_str(), parity_arg(&args, "branches")?)
                .and_then(parity_json)
        }
        "workspace_read" => {
            tauri::async_runtime::block_on(commands::workspace::workspace_read(dir("path")?))
                .and_then(parity_json)
        }
        "git_log" => tauri::async_runtime::block_on(commands::read::git_log(
            dir("cwd")?,
            None,
            Some(false),
            None,
            None,
            parity_opt(&args, "branch"),
            None,
            None,
        ))
        .and_then(parity_json),
        "git_rev_count" => tauri::async_runtime::block_on(commands::read::git_rev_count(
            dir("cwd")?,
            parity_opt(&args, "branch"),
            None,
            None,
        ))
        .and_then(parity_json),
        "git_branch_merged" => {
            tauri::async_runtime::block_on(commands::read::git_branch_merged(dir("cwd")?, None))
                .and_then(parity_json)
        }
        "git_merge_base" => tauri::async_runtime::block_on(commands::ops::git_merge_base(
            dir("cwd")?,
            s("ref1")?,
            s("ref2")?,
        ))
        .and_then(parity_json),
        "git_conflict_check" => tauri::async_runtime::block_on(commands::ops::git_conflict_check(
            dir("cwd")?,
            s("branch")?,
        ))
        .and_then(parity_json),
        "git_branch_top_authors" => tauri::async_runtime::block_on(
            commands::ops::git_branch_top_authors(dir("cwd")?, vec![s("branches")?], None),
        )
        .and_then(parity_json),
        "git_push_tags" => tauri::async_runtime::block_on(commands::ops::git_push_tags(
            dir("cwd")?,
            s("remote")?,
            s("mode")?,
            parity_opt(&args, "tagName"),
        ))
        .map(parity_ok_marker),
        "git_unpushed_tags" => tauri::async_runtime::block_on(commands::ops::git_unpushed_tags(
            dir("cwd")?,
            s("remote")?,
        ))
        .and_then(parity_json),
        "git_delete_remote_tag" => tauri::async_runtime::block_on(
            commands::ops::git_delete_remote_tag(dir("cwd")?, s("remote")?, s("name")?),
        )
        .map(parity_ok_marker),
        "git_delete_remote_branch" => tauri::async_runtime::block_on(
            commands::ops::git_delete_remote_branch(dir("cwd")?, s("remote")?, s("name")?),
        )
        .map(parity_ok_marker),
        "git_create_tag" => tauri::async_runtime::block_on(commands::ops::git_create_tag(
            dir("cwd")?,
            s("name")?,
            s("sha")?,
            parity_opt(&args, "message"),
            args["force"].as_bool(),
            identity()?,
        ))
        .map(parity_ok_marker),
        "git_delete_tag" => {
            tauri::async_runtime::block_on(commands::ops::git_delete_tag(dir("cwd")?, s("name")?))
                .map(parity_ok_marker)
        }
        "git_rename_branch" => tauri::async_runtime::block_on(commands::ops::git_rename_branch(
            dir("cwd")?,
            s("oldName")?,
            s("newName")?,
        ))
        .map(parity_ok_marker),
        "git_submodule_check_updates" => {
            tauri::async_runtime::block_on(commands::ops::git_submodule_check_updates(dir("cwd")?))
                .and_then(parity_json)
        }
        "preview_merge" => tauri::async_runtime::block_on(commands::read::preview_merge(
            dir("cwd")?,
            s("sourceBranch")?,
        ))
        .and_then(parity_json),
        "preview_rebase" => {
            tauri::async_runtime::block_on(commands::read::preview_rebase(dir("cwd")?, s("onto")?))
                .and_then(parity_json)
        }
        "preview_cherry_pick" => tauri::async_runtime::block_on(
            commands::read::preview_cherry_pick(dir("cwd")?, s("commit")?),
        )
        .and_then(parity_json),
        "git_exec" => tauri::async_runtime::block_on(commands::ops::git_exec(
            dir("cwd")?,
            parity_arg(&args, "args")?,
        ))
        .and_then(parity_json),
        "git_diff" => tauri::async_runtime::block_on(commands::read::git_diff(
            dir("cwd")?,
            s("path")?,
            parity_arg(&args, "staged")?,
        ))
        .and_then(parity_json),
        "git_hook_list" => {
            tauri::async_runtime::block_on(commands::ops::git_hook_list(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_hook_create" => tauri::async_runtime::block_on(commands::ops::git_hook_create(
            dir("cwd")?,
            s("name")?,
            s("content")?,
        ))
        .map(parity_ok_marker),
        "git_hook_toggle" => tauri::async_runtime::block_on(commands::ops::git_hook_toggle(
            dir("cwd")?,
            s("name")?,
            parity_arg(&args, "enabled")?,
        ))
        .map(parity_ok_marker),
        "git_hook_delete" => {
            tauri::async_runtime::block_on(commands::ops::git_hook_delete(dir("cwd")?, s("name")?))
                .map(parity_ok_marker)
        }
        "agent_session_launch" => tauri::async_runtime::block_on(
            commands::ops::agent_session_launch(dir("cwd")?, s("tool")?),
        )
        .map(parity_ok_marker),
        "shell_exec" => {
            tauri::async_runtime::block_on(commands::ops::shell_exec(dir("cwd")?, s("command")?))
                .and_then(parity_json)
        }
        "worktree_stop_processes" => {
            tauri::async_runtime::block_on(commands::worktree_processes::worktree_stop_processes(
                dir("cwd")?,
                s("path")?,
                parity_arg(&args, "killForeign")?,
            ))
            .and_then(parity_json)
        }
        "worktree_hooks_trust_set" => tauri::async_runtime::block_on(
            commands::worktree_trust::worktree_hooks_trust_set(dir("cwd")?, s("hash")?),
        )
        .map(parity_ok_marker),
        "tasks_sync" => tauri::async_runtime::block_on(commands::worktree_tasks::tasks_sync(
            dir("cwd")?,
            parity_arg(&args, "listed")?,
        ))
        .and_then(parity_json),
        "worktree_agent_lock" => {
            tauri::async_runtime::block_on(commands::worktree_tasks::worktree_agent_lock(
                dir("cwd")?,
                s("path")?,
                parity_arg(&args, "active")?,
            ))
            .and_then(parity_json)
        }
        "task_rename" => tauri::async_runtime::block_on(commands::worktree_tasks::task_rename(
            dir("cwd")?,
            s("id")?,
            parity_opt(&args, "name"),
        ))
        .map(parity_ok_marker),
        "task_archive" => tauri::async_runtime::block_on(commands::worktree_tasks::task_archive(
            dir("cwd")?,
            s("id")?,
        ))
        .map(parity_ok_marker),
        "task_restore" => tauri::async_runtime::block_on(commands::worktree_tasks::task_restore(
            dir("cwd")?,
            s("id")?,
        ))
        .map(parity_ok_marker),
        "task_forget" => tauri::async_runtime::block_on(commands::worktree_tasks::task_forget(
            dir("cwd")?,
            s("id")?,
        ))
        .map(parity_ok_marker),
        "task_dismiss_pr" => {
            tauri::async_runtime::block_on(commands::worktree_tasks::task_dismiss_pr(
                dir("cwd")?,
                s("id")?,
                parity_arg(&args, "number")?,
            ))
            .map(parity_ok_marker)
        }
        "git_worktree_list" => {
            tauri::async_runtime::block_on(commands::ops::git_worktree_list(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_worktree_status_all" => {
            tauri::async_runtime::block_on(commands::ops::git_worktree_status_all(dir("cwd")?))
                .and_then(parity_json)
        }
        "git_worktree_add" => tauri::async_runtime::block_on(commands::ops::git_worktree_add(
            dir("cwd")?,
            s("path")?,
            s("branch")?,
            parity_opt(&args, "newBranch"),
        ))
        .and_then(parity_json),
        "git_worktree_remove" => tauri::async_runtime::block_on(
            commands::ops::git_worktree_remove(dir("cwd")?, s("path")?, args["force"].as_bool()),
        )
        .map(parity_ok_marker),
        "git_worktree_prune" => {
            tauri::async_runtime::block_on(commands::ops::git_worktree_prune(dir("cwd")?, paths()?))
                .map(parity_ok_marker)
        }
        "git_worktree_repair" => tauri::async_runtime::block_on(
            commands::ops::git_worktree_repair(dir("cwd")?, parity_arg(&args, "paths")?),
        )
        .map(parity_ok_marker),
        "worktree_resolve_base" => {
            tauri::async_runtime::block_on(commands::worktree::worktree_resolve_base(dir("cwd")?))
                .and_then(parity_json)
        }
        "worktree_create" => tauri::async_runtime::block_on(commands::worktree::worktree_create(
            dir("cwd")?,
            s("name")?,
            parity_opt(&args, "base"),
            parity_opt(&args, "branch"),
            parity_opt(&args, "path"),
            s("kind")?,
            match args.get("source") {
                None | Some(serde_json::Value::Null) => None,
                Some(_) => Some(parity_arg(&args, "source")?),
            },
            parity_opt(&args, "confirmedDir"),
            args.get("pathFromSettings").and_then(|v| v.as_bool()),
        ))
        .and_then(parity_json),
        "worktree_url" => tauri::async_runtime::block_on(commands::worktree::worktree_url(
            dir("cwd")?,
            s("path")?,
            s("hash")?,
        ))
        .and_then(parity_json),
        "worktree_guard" => tauri::async_runtime::block_on(commands::worktree::worktree_guard(
            dir("cwd")?,
            s("path")?,
        ))
        .and_then(parity_json),
        "worktree_remove_prepare" => tauri::async_runtime::block_on(
            commands::worktree::worktree_remove_prepare(dir("cwd")?, s("path")?, false),
        )
        .and_then(parity_json),
        "worktree_remove" => tauri::async_runtime::block_on(commands::worktree::worktree_remove(
            dir("cwd")?,
            s("path")?,
            parity_arg(&args, "opts")?,
        ))
        .and_then(parity_json),
        "worktree_unlock" => tauri::async_runtime::block_on(commands::worktree::worktree_unlock(
            dir("cwd")?,
            s("path")?,
        ))
        .map(parity_ok_marker),
        "worktree_merge_back_check" => tauri::async_runtime::block_on(
            commands::worktree::worktree_merge_back_check(dir("cwd")?, s("path")?, None),
        )
        .and_then(parity_json),
        "worktree_merge_back_prepare" => {
            tauri::async_runtime::block_on(commands::worktree::worktree_merge_back_prepare(
                dir("cwd")?,
                s("path")?,
                s("target")?,
                identity()?,
            ))
            .and_then(parity_json)
        }
        "worktree_merge_back_squash" => tauri::async_runtime::block_on(
            commands::worktree::worktree_merge_back_squash(dir("cwd")?, s("path")?, s("target")?),
        )
        .and_then(parity_json),
        "worktree_merge_back_fast_forward" => {
            tauri::async_runtime::block_on(commands::worktree::worktree_merge_back_fast_forward(
                dir("cwd")?,
                s("path")?,
                s("target")?,
            ))
            .and_then(parity_json)
        }
        "snapshot_restore_as_worktree" => {
            tauri::async_runtime::block_on(commands::worktree::snapshot_restore_as_worktree(
                dir("cwd")?,
                s("id")?,
                None,
                parity_opt(&args, "confirmedDir"),
            ))
            .and_then(parity_json)
        }
        "scratch_worktree_create" => {
            tauri::async_runtime::block_on(commands::scratch::scratch_worktree_create(
                dir("cwd")?,
                parity_opt(&args, "sourceBranch"),
                parity_opt(&args, "name"),
            ))
            .and_then(parity_json)
        }
        "scratch_worktree_merge_back" => {
            tauri::async_runtime::block_on(commands::scratch::scratch_worktree_merge_back(
                dir("cwd")?,
                s("scratchPath")?,
                None,
                None,
            ))
            .and_then(parity_json)
        }
        "scratch_worktree_discard" => tauri::async_runtime::block_on(
            commands::scratch::scratch_worktree_discard(dir("cwd")?, s("scratchPath")?),
        )
        .map(parity_ok_marker),
        "snapshot_list" => {
            tauri::async_runtime::block_on(commands::snapshots::snapshot_list(dir("cwd")?))
                .and_then(parity_json)
        }
        "snapshot_restore" => tauri::async_runtime::block_on(
            commands::snapshots::snapshot_restore(dir("cwd")?, s("id")?),
        )
        .and_then(parity_json),
        "snapshot_prune" => tauri::async_runtime::block_on(commands::snapshots::snapshot_prune(
            dir("cwd")?,
            1,
            1,
            None,
        ))
        .and_then(parity_json),
        "snapshot_capture_turn" => {
            tauri::async_runtime::block_on(commands::snapshots::snapshot_capture_turn(
                dir("cwd")?,
                parity_arg(&args, "worktree")?,
                parity_arg(&args, "session")?,
                s("label")?,
            ))
            .and_then(parity_json)
        }
        "snapshot_compare" => tauri::async_runtime::block_on(
            commands::snapshots::snapshot_compare(dir("cwd")?, s("id")?),
        )
        .and_then(parity_json),
        "snapshot_compare_many" => tauri::async_runtime::block_on(
            commands::snapshots::snapshot_compare_many(dir("cwd")?, parity_arg(&args, "ids")?),
        )
        .and_then(parity_json),
        "run_actions_list" => tauri::async_runtime::block_on(
            commands::run_actions::run_actions_list(dir("taskPath")?),
        )
        .and_then(parity_json),
        "run_bots_list" => {
            tauri::async_runtime::block_on(commands::run_actions::run_bots_list(dir("taskPath")?))
                .and_then(parity_json)
        }
        "run_bot_create" => tauri::async_runtime::block_on(commands::run_actions::run_bot_create(
            dir("taskPath")?,
            s("name")?,
            s("text")?,
        ))
        .and_then(parity_json),
        "run_start" => tauri::async_runtime::block_on(commands::agent_runs::run_start(
            page::Page::of("parity"),
            dir("taskPath")?,
            s("agent")?,
            s("prompt")?,
            s("level")?,
            5,
            None,
            None,
            identity()?,
            tauri::ipc::Channel::new(|_| Ok(())),
        ))
        .and_then(parity_json),
        "terminal_open" => commands::terminal::terminal_open(
            page::Page::of("parity"),
            dir("cwd")?,
            parity_opt(&args, "shell"),
            None,
            None,
            false,
            identity()?,
            80,
            24,
            tauri::ipc::Channel::new(|_| Ok(())),
        )
        .and_then(parity_json),
        "worktree_run_hook" => commands::worktree::worktree_run_hook(
            page::Page::of("parity"),
            dir("cwd")?,
            s("path")?,
            s("hook")?,
            s("hash")?,
            80,
            24,
            tauri::ipc::Channel::new(|_| Ok(())),
        )
        .and_then(parity_json),
        "mcp_detect_configs" => {
            tauri::async_runtime::block_on(commands::mcp_catalog::mcp_detect_configs())
                .and_then(parity_json)
        }
        "mcp_uninstall_server" => {
            tauri::async_runtime::block_on(commands::mcp_catalog::mcp_uninstall_server(
                s("serverKey")?,
                parity_arg(&args, "configPaths")?,
            ))
            .map(parity_ok_marker)
        }
        "snapshot_create" => tauri::async_runtime::block_on(commands::snapshots::snapshot_create(
            dir("cwd")?,
            s("kind")?,
            s("label")?,
        ))
        .map(parity_ok_marker),
        // Read commands, reachable here so a 404 found by the registry audit
        // can be pinned at parity rather than merely fixed.
        "git_config_identity" => {
            tauri::async_runtime::block_on(commands::read::git_config_identity(dir("cwd")?))
                .map(|(name, email)| serde_json::json!([name, email]))
        }
        // Stacked branches. Optional `trunk`; `mergedParents` / `previewed`
        // carry the serde shapes of `MergedParentHint` / `PreviewedRestack`.
        "stack_status" => tauri::async_runtime::block_on(commands::stack::stack_status(
            dir("cwd")?,
            parity_opt(&args, "trunk"),
            parity_merged_parents(&args)?,
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "stack_set_parent" => tauri::async_runtime::block_on(commands::stack::stack_set_parent(
            dir("cwd")?,
            s("branch")?,
            s("parent")?,
            parity_opt(&args, "trunk"),
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "stack_delete_merged_parent" => tauri::async_runtime::block_on(
            commands::stack::stack_delete_merged_parent(dir("cwd")?, s("branch")?, s("tip")?),
        )
        .map(parity_ok_marker),
        "stack_unset" => {
            tauri::async_runtime::block_on(commands::stack::stack_unset(dir("cwd")?, s("branch")?))
                .map(parity_ok_marker)
        }
        "stack_restack_plan" => {
            tauri::async_runtime::block_on(commands::stack::stack_restack_plan(
                dir("cwd")?,
                s("branch")?,
                parity_opt(&args, "trunk"),
                parity_merged_parents(&args)?,
            ))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
        }
        "git_restack" => {
            let previewed = serde_json::from_value(
                args.get("previewed")
                    .cloned()
                    .ok_or_else(|| format!("missing required arg 'previewed' for {}", command))?,
            )
            .map_err(|e| format!("invalid arg 'previewed': {e}"))?;
            tauri::async_runtime::block_on(commands::stack::git_restack(
                dir("cwd")?,
                s("branch")?,
                parity_opt(&args, "trunk"),
                parity_merged_parents(&args)?,
                previewed,
                identity()?,
            ))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
        }
        // Pushes to the branch's own upstream: the tests point it at a local
        // bare origin, never a network remote.
        "git_push_branch" => tauri::async_runtime::block_on(commands::ops::git_push_branch(
            dir("cwd")?,
            s("branch")?,
            s("leaseSha")?,
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "preview_restack" => tauri::async_runtime::block_on(commands::read::preview_restack(
            dir("cwd")?,
            s("onto")?,
            s("upstream")?,
            s("branch")?,
        ))
        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "repo_registry_list" => {
            tauri::async_runtime::block_on(commands::repo_registry::repo_registry_list())
                .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
        }
        // The probe runs one command per process: the list is read here too.
        "repo_registry_forget" => tauri::async_runtime::block_on(async {
            let forgotten = commands::repo_registry::repo_registry_forget(s("path")?).await?;
            let left = commands::repo_registry::repo_registry_list().await?;
            Ok(serde_json::json!({ "forgotten": forgotten, "left": left }))
        }),
        "repo_admission_check" => {
            let paths = args
                .get("paths")
                .cloned()
                .ok_or_else(|| format!("missing required arg 'paths' for {}", command))?;
            let paths =
                serde_json::from_value(paths).map_err(|e| format!("invalid arg 'paths': {e}"))?;
            let without = args.get("without").and_then(|v| v.as_str());
            let without = without.map(str::to_string);
            tauri::async_runtime::block_on(commands::repo_registry::repo_admission_check(
                paths, without,
            ))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
        }
        other => Err(format!("command-parity does not know '{}'", other)),
    }
}

pub fn preview_merge_parity(
    cwd: String,
    source_branch: String,
) -> Result<Vec<types::FileMergePreview>, String> {
    tauri::async_runtime::block_on(commands::read::preview_merge(
        RepoDir::parse(&cwd)?,
        source_branch,
    ))
}

pub fn preview_rebase_parity(
    cwd: String,
    onto: String,
) -> Result<Vec<types::FileMergePreview>, String> {
    tauri::async_runtime::block_on(commands::read::preview_rebase(RepoDir::parse(&cwd)?, onto))
}

pub fn preview_cherry_pick_parity(
    cwd: String,
    commit: String,
) -> Result<Vec<types::FileMergePreview>, String> {
    tauri::async_runtime::block_on(commands::read::preview_cherry_pick(
        RepoDir::parse(&cwd)?,
        commit,
    ))
}

pub fn worktree_resolve_base_parity(
    cwd: String,
) -> Result<commands::worktree::WorktreeBaseInfo, String> {
    tauri::async_runtime::block_on(commands::worktree::worktree_resolve_base(RepoDir::parse(
        &cwd,
    )?))
}

pub fn worktree_guard_parity(
    cwd: String,
    path: String,
) -> Result<worktree::guard::GuardReport, String> {
    tauri::async_runtime::block_on(commands::worktree::worktree_guard(
        RepoDir::parse(&cwd)?,
        path,
    ))
}

pub fn worktree_merge_back_check_parity(
    cwd: String,
    path: String,
    target: Option<String>,
) -> Result<worktree::merge_back::MergeBackCheck, String> {
    tauri::async_runtime::block_on(commands::worktree::worktree_merge_back_check(
        RepoDir::parse(&cwd)?,
        path,
        target,
    ))
}

pub fn git_remote_info_parity(cwd: String) -> Result<types::RemoteInfo, String> {
    tauri::async_runtime::block_on(commands::ops::git_remote_info(RepoDir::parse(&cwd)?))
}

pub fn git_stash_list_parity(cwd: String) -> Result<Vec<types::StashEntry>, String> {
    tauri::async_runtime::block_on(commands::ops::git_stash_list(RepoDir::parse(&cwd)?))
}

/// Parity entry point for `git_bisect_status` (range, skips, candidates and
/// scope, ported to `dev-bisect.mjs`).
pub fn git_bisect_status_parity(cwd: String) -> Result<types::BisectStatus, String> {
    tauri::async_runtime::block_on(commands::bisect::git_bisect_status(RepoDir::parse(&cwd)?))
}

/// Parity entry point for `get_conflicted_files` (`/api/conflicted-files`).
pub fn get_conflicted_files_parity(cwd: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::block_on(commands::ops::get_conflicted_files(RepoDir::parse(&cwd)?))
}

/// Parity entry point for `gh_enable_auto_merge`. Only a repo with no forge
/// remote is checkable here (see the refusal test in `tests/parity/`): no
/// test arms an auto-merge on a live PR.
pub fn gh_enable_auto_merge_parity(cwd: String, number: i64, method: String) -> Result<(), String> {
    tauri::async_runtime::block_on(commands::gh::gh_enable_auto_merge(
        RepoDir::parse(&cwd)?,
        number,
        method,
    ))
}

/// Parity entry point for `gh_disable_auto_merge`.
pub fn gh_disable_auto_merge_parity(cwd: String, number: i64) -> Result<(), String> {
    tauri::async_runtime::block_on(commands::gh::gh_disable_auto_merge(
        RepoDir::parse(&cwd)?,
        number,
    ))
}

/// Parity entry point for `gl_enable_auto_merge`. Only a repo with no forge
/// remote is checkable here (see the refusal test in `tests/parity/`): no
/// test arms an auto-merge on a live MR.
pub fn gl_enable_auto_merge_parity(cwd: String, iid: i64, method: String) -> Result<(), String> {
    tauri::async_runtime::block_on(commands::gitlab::gl_enable_auto_merge(
        RepoDir::parse(&cwd)?,
        iid,
        method,
    ))
}

/// Parity entry point for `gl_disable_auto_merge`.
pub fn gl_disable_auto_merge_parity(cwd: String, iid: i64) -> Result<(), String> {
    tauri::async_runtime::block_on(commands::gitlab::gl_disable_auto_merge(
        RepoDir::parse(&cwd)?,
        iid,
    ))
}

pub fn snapshot_list_parity(cwd: String) -> Result<Vec<git::snapshot::SnapshotMeta>, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_list(RepoDir::parse(&cwd)?))
}

pub fn snapshot_create_parity(
    cwd: String,
    kind: String,
    label: String,
) -> Result<Option<git::snapshot::SnapshotMeta>, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_create(
        RepoDir::parse(&cwd)?,
        kind,
        label,
    ))
}

pub fn snapshot_restore_parity(
    cwd: String,
    id: String,
) -> Result<git::snapshot::SnapshotMeta, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_restore(
        RepoDir::parse(&cwd)?,
        id,
    ))
}

pub fn snapshot_prune_parity(
    cwd: String,
    max_age_days: u32,
    max_count: usize,
    max_turns_per_worktree: Option<usize>,
) -> Result<usize, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_prune(
        RepoDir::parse(&cwd)?,
        max_age_days,
        max_count,
        max_turns_per_worktree,
    ))
}

pub fn snapshot_capture_turn_parity(
    cwd: String,
    worktree: git::snapshot::SnapshotWorktree,
    session: git::snapshot::SnapshotSession,
    label: String,
) -> Result<Option<git::snapshot::TurnCapture>, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_capture_turn(
        RepoDir::parse(&cwd)?,
        worktree,
        session,
        label,
    ))
}

pub fn snapshot_compare_parity(
    cwd: String,
    id: String,
) -> Result<git::snapshot::SnapshotCompare, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_compare(
        RepoDir::parse(&cwd)?,
        id,
    ))
}

pub fn snapshot_compare_many_parity(
    cwd: String,
    ids: Vec<String>,
) -> Result<Vec<git::snapshot::SnapshotCompareEntry>, String> {
    tauri::async_runtime::block_on(commands::snapshots::snapshot_compare_many(
        RepoDir::parse(&cwd)?,
        ids,
    ))
}

pub fn git_submodule_branches_parity(
    cwd: String,
    submodule_path: String,
) -> Result<Vec<types::SubmoduleBranch>, String> {
    tauri::async_runtime::block_on(commands::ops::git_submodule_branches(
        RepoDir::parse(&cwd)?,
        submodule_path,
    ))
}

pub fn git_commit_submodule_changes_parity(
    cwd: String,
) -> Result<std::collections::HashMap<String, Vec<types::CommitSubmoduleChange>>, String> {
    tauri::async_runtime::block_on(commands::ops::git_commit_submodule_changes(RepoDir::parse(
        &cwd,
    )?))
}

/// v3.5.0 — secrets scanner parity entry point. `config` is accepted as a raw
/// `serde_json::Value` (deserialized internally) rather than the `pub(crate)`
/// `types::SecretsScanConfig` type directly, so `parity_probe.rs` never needs to name a
/// crate-private type across the crate boundary.
pub fn scan_secrets_parity(
    cwd: String,
    config: serde_json::Value,
) -> Result<Vec<types::SecretFinding>, String> {
    let config: types::SecretsScanConfig = serde_json::from_value(config)
        .map_err(|e| format!("invalid secrets scan config: {}", e))?;
    tauri::async_runtime::block_on(commands::secrets::scan_secrets(
        RepoDir::parse(&cwd)?,
        config,
    ))
}

// ─── Tauri entry point ─────────────────────────────────────

/// Aptabase App Key for anonymous launch telemetry. This is a public client
/// identifier (format `A-EU-*` / `A-US-*`), not a secret — same trust model
/// as the previous public Umami website ID. Only used in release builds
/// compiled with `--features telemetry`.
#[cfg(feature = "telemetry")]
const APTABASE_APP_KEY: &str = "A-EU-3954664786";

#[cfg(feature = "telemetry")]
/// Returns the anonymous install ID, creating it on first launch.
///
/// Stored at `{data_local_dir}/gitwand/install_id` as a plain UUID v4.
/// Random, not derived from hardware — not personal data under GDPR.
fn get_or_create_install_id() -> String {
    let path = dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("gitwand")
        .join("install_id");

    if let Ok(id) = std::fs::read_to_string(&path) {
        let id = id.trim().to_string();
        if !id.is_empty() {
            return id;
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&path, &id);
    id
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Linux renders with the GPU. Setups where WebKitGTK can't get an EGL
    // display abort at startup (#135, #139); a launch sentinel detects that and
    // switches the next launch to software rendering. Deprecation note and
    // details in commands/render_fallback.rs.
    #[cfg(target_os = "linux")]
    commands::render_fallback::prepare_launch();

    // WebKitGTK's DMA-BUF renderer is always turned off, GPU or not: on NVIDIA
    // under Wayland it kills the process at startup with `Error 71 (Protocol
    // error) dispatching to Wayland display`. Rendering stays on the GPU; only
    // the hand-off of finished frames goes through shared memory. Tried and
    // rejected on an RTX 3090 / Wayland: `__NV_DISABLE_EXPLICIT_SYNC=1` (no
    // crash, but the window flickers non-stop) and `GDK_BACKEND=x11` (window
    // does not come up properly). Never override a value the user set
    // deliberately.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // macOS GUI apps launched from Finder/Dock get a minimal launchd env
    // (no SSH_AUTH_SOCK, GH_TOKEN, XDG_*, or anything from ~/.zshrc).
    // Subprocess like `gh`, `claude`, `codex` then hang on auth/network
    // lookups they can't complete. Spawn a login shell once, read its env,
    // propagate to the current process so all subsequent subprocess
    // (`hidden_cmd` in git/cmd.rs) inherit the enriched env automatically.
    // No-op on Linux/Windows. See shell_env.rs for the full rationale.
    shell_env::init_login_shell_env();

    // A GitWand started inside a GitWand terminal inherits that terminal's
    // hook variables (also through the login shell read above): drop them, or
    // its agents would report to the outer GitWand.
    commands::agent_hooks::clear_inherited_hook_env();

    let builder = tauri::Builder::default()
        // First: see there.
        .plugin(commands::quit_guard::cleanup_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Remote images, fetched by the backend (`img-src` stays closed).
        .register_asynchronous_uri_scheme_protocol(
            commands::image_proxy::SCHEME,
            |_ctx, request, responder| {
                // A few dedicated workers, not a thread per image nor the
                // shared blocking pool (see image_proxy::enqueue).
                commands::image_proxy::enqueue(request.uri().to_string(), move |r| {
                    responder.respond(r)
                });
            },
        );

    // Anonymous launch telemetry (release builds with --features telemetry
    // only). Registered conditionally because APTABASE_APP_KEY and the
    // tauri-plugin-aptabase dependency itself are both compiled out unless
    // the `telemetry` feature is enabled.
    #[cfg(feature = "telemetry")]
    let builder = builder.plugin(tauri_plugin_aptabase::Builder::new(APTABASE_APP_KEY).build());

    builder
        .setup(|app| {
            #[cfg(target_os = "macos")]
            commands::quit_guard::watch_quit_key(app.handle());

            // Hidden until it is back where it was left. Before anything that
            // could fail: nothing else shows it.
            if let Some(window) = app.get_webview_window("main") {
                window_state::restore(&window, window_state::store_path());
            }

            // The repositories the user opened. First, so that no command
            // can ask before the file is read.
            if let Some(path) = repo_registry::store_path() {
                repo_registry::init_store(path);
            }
            // What a crash left of the hook trust file's writes.
            commands::worktree_trust::remove_stale_temps(
                &commands::worktree_trust::store_path(),
                std::time::Duration::from_secs(3600),
            );

            // Tag the window title in dev builds so a `tauri dev` window can be
            // told apart from an installed GitWand. Compiled out of release builds.
            #[cfg(debug_assertions)]
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(title) = window.title() {
                    let _ = window.set_title(&format!("{} (DEV)", title));
                }
            }

            // Register Cmd+Shift+G (macOS) / Ctrl+Shift+G (Linux/Windows)
            // to bring GitWand to the foreground from anywhere.
            // Non-fatal: another process may already own the hotkey (e.g. a
            // prod GitWand running next to `tauri dev`, or an unrelated app).
            use tauri_plugin_global_shortcut::ShortcutState;
            let handle = app.handle().clone();
            if let Err(e) = app.global_shortcut().on_shortcut(
                "CmdOrCtrl+Shift+G",
                move |_app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        // Show + focus the main window
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                        // Emit event so frontend can react (e.g. open folder picker)
                        let _ = handle.emit("global-shortcut-activate", ());
                    }
                },
            ) {
                eprintln!(
                    "[gitwand] global shortcut CmdOrCtrl+Shift+G not registered: {}",
                    e
                );
            }

            // Permission requests the endpoint holds for the workspace, and a
            // 1 s ticker that expires them (hold over, front gone too long).
            {
                let perm_handle = app.handle().clone();
                commands::agent_permissions::install_hub(
                    commands::agent_permissions::PermissionHub::new(move |ev| {
                        let _ = perm_handle.emit("agent-permission", ev);
                    }),
                );
                let ticker = std::thread::Builder::new()
                    .name("agent-permission-tick".into())
                    .spawn(|| loop {
                        std::thread::sleep(std::time::Duration::from_secs(1));
                        if let Some(hub) = commands::agent_permissions::HUB.get() {
                            hub.tick(std::time::Instant::now());
                        }
                    });
                if let Err(e) = ticker {
                    eprintln!("[gitwand] permission ticker not started: {}", e);
                }
            }

            // Loopback endpoint Claude Code hooks post agent status events to.
            // Non-fatal: without it terminals just get no hook environment.
            {
                let hook_handle = app.handle().clone();
                match commands::agent_hooks::bind(move |ev| {
                    let _ = hook_handle.emit("agent-hook", ev);
                }) {
                    Ok(server) => commands::agent_hooks::install_global(server),
                    Err(e) => eprintln!("[gitwand] agent hook endpoint not started: {}", e),
                }
            }

            // Anonymous launch telemetry via Aptabase — fire-and-forget.
            // Replaced Umami: Umami Cloud filters non-browser User-Agents and
            // silently dropped every event (HTTP 200 + `{"beep":"boop"}` decoy,
            // nothing recorded), and spoofing a browser UA to bypass it was
            // rejected as fragile / against Umami's ToS. Aptabase authenticates
            // by App Key, so there is no UA/bot filtering. No personal data:
            // install_id is a random UUID (not hardware-derived). The plugin
            // auto-captures OS, app version and locale, so only install_id is
            // sent as a custom property. track_event runs in the background.
            // Skipped unless built with --features telemetry.
            // Honours the user's opt-out and DO_NOT_TRACK (commands/telemetry.rs).
            #[cfg(feature = "telemetry")]
            if commands::telemetry::telemetry_allowed() {
                let install_id = get_or_create_install_id();
                let _ = app.track_event(
                    "launch",
                    Some(serde_json::json!({ "install_id": install_id })),
                );
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ops::get_conflicted_files,
            commands::ops::get_tree_conflicts,
            commands::ops::leftover_conflict_markers,
            commands::ops::resolve_tree_conflict,
            commands::ops::reconstruct_conflict,
            commands::files::read_file,
            commands::files::write_file,
            commands::files::write_gitwandrc,
            commands::files::read_file_at_revision,
            commands::files::folder_diff,
            commands::files::list_repo_dir,
            commands::secrets::scan_secrets,
            commands::read::git_status,
            commands::read::git_diff,
            commands::read::git_log,
            commands::ops::git_stage,
            commands::ops::git_unstage,
            commands::tracked_ignored::git_tracked_ignored,
            commands::tracked_ignored::git_untrack_paths,
            commands::ops::git_stage_patch,
            commands::ops::git_unstage_patch,
            commands::ops::git_commit,
            commands::ops::git_amend_commit,
            commands::ops::git_commit_fixup,
            commands::ops::git_rebase_autosquash,
            commands::ops::git_split_commit,
            commands::ops::git_push,
            commands::ops::git_pull,
            commands::ops::git_fast_forward_to_upstream,
            commands::ops::git_fetch,
            commands::ops::git_merge,
            commands::ops::git_operation_action,
            commands::read::git_repo_state,
            commands::bisect::git_bisect_status,
            commands::bisect::git_bisect_start,
            commands::bisect::git_bisect_mark,
            commands::bisect::git_bisect_reset,
            commands::ops::git_interactive_rebase,
            commands::ops::git_rebase_onto,
            commands::ops::git_push_branch,
            commands::stack::stack_status,
            commands::stack::stack_set_parent,
            commands::stack::stack_unset,
            commands::stack::stack_delete_merged_parent,
            commands::stack::stack_restack_plan,
            commands::stack::git_restack,
            commands::read::preview_restack,
            commands::ops::git_add_to_gitignore,
            commands::ops::git_discard,
            commands::read::git_show,
            commands::combined::git_combined_diff,
            commands::combined::git_file_lineage,
            commands::ops::git_branches,
            commands::ops::git_create_branch,
            commands::ops::git_switch_branch,
            commands::ops::git_delete_branch,
            commands::ops::git_delete_remote_branch,
            commands::ops::git_rename_branch,
            commands::ops::git_stash,
            commands::ops::git_stash_pop,
            commands::ops::open_in_editor,
            commands::ops::open_url,
            commands::ops::reveal_in_file_manager,
            commands::ops::set_git_config,
            commands::ops::read_gitwandrc,
            commands::worktree::worktree_create,
            commands::worktree::worktree_resolve_base,
            commands::worktree::worktree_run_hook,
            commands::worktree::worktree_url,
            commands::worktree::worktree_guard,
            commands::worktree::worktree_remove_prepare,
            commands::worktree::worktree_remove,
            commands::worktree::worktree_unlock,
            commands::worktree::worktree_merge_back_check,
            commands::worktree::worktree_merge_back_prepare,
            commands::worktree::worktree_merge_back_squash,
            commands::worktree::worktree_merge_back_fast_forward,
            commands::worktree::snapshot_restore_as_worktree,
            commands::worktree_processes::worktree_stop_processes,
            commands::worktree_tasks::tasks_sync,
            commands::worktree_tasks::worktree_agent_lock,
            commands::worktree_tasks::task_rename,
            commands::worktree_tasks::task_archive,
            commands::worktree_tasks::task_restore,
            commands::worktree_tasks::task_forget,
            commands::worktree_tasks::task_dismiss_pr,
            commands::task_changes::task_changes,
            commands::task_changes::task_file_diff,
            commands::task_changes::git_ahead_behind,
            commands::identity::git_committer_ident,
            commands::identity_commits::identity_commits,
            commands::identity_commits::identity_rewrite,
            commands::identity_commits::identity_use_in_repo,
            commands::identity::repo_identity_key,
            commands::merge_prediction::predict_merge,
            commands::run_actions::run_actions_list,
            commands::run_actions::run_bots_list,
            commands::run_actions::run_bot_create,
            commands::worktree_trust::worktree_hooks_trust,
            commands::worktree_trust::worktree_hooks_trust_set,
            commands::guardrails::guardrails_get,
            commands::guardrails::guardrails_set,
            commands::guardrails::guardrails_set_defaults,
            commands::guardrails::guardrails_events,
            commands::read::preview_merge,
            commands::read::preview_rebase,
            commands::read::preview_cherry_pick,
            commands::scratch::scratch_worktree_create,
            commands::scratch::scratch_worktree_merge_back,
            commands::scratch::scratch_worktree_discard,
            commands::ops::git_conflict_check,
            commands::ops::git_cherry_pick,
            commands::ops::git_stash_list,
            commands::ops::git_stash_apply,
            commands::ops::git_stash_drop,
            commands::ops::git_stash_clear,
            commands::ops::git_stash_show,
            commands::ops::detect_monorepo,
            commands::ops::git_remote_info,
            commands::read::git_remote_is_address,
            commands::gh::gh_list_prs,
            commands::gh::gh_my_prs,
            commands::gh::gh_task_prs,
            commands::gh::gh_pr_count,
            commands::gh::gh_pr_freshness_signal,
            commands::gh::gh_create_pr,
            commands::gh::gh_list_reviewer_candidates,
            commands::gh_issues::gh_issue_targets,
            commands::gh_issues::gh_issue_available,
            commands::gh_issues::gh_create_issue,
            commands::gh_issues::gh_create_gitwand_issue,
            commands::gh_issues::gh_gitwand_writable,
            commands::gh_issues::gh_list_labels,
            commands::gh_issues::gh_issue_templates,
            commands::gh_issues::gh_list_milestones,
            commands::gh_issues::gh_list_assignees,
            commands::gh::gh_branches,
            commands::gh::gh_checkout_pr,
            commands::gh::gh_merge_pr,
            commands::gh::gh_enable_auto_merge,
            commands::gh::gh_disable_auto_merge,
            commands::gh::gh_pr_detail,
            commands::gh::gh_pr_diff,
            commands::gh::gh_pr_checks,
            commands::gh::gh_pr_comments,
            commands::gh::gh_pr_issue_comments,
            commands::gh::gh_issue_detail,
            commands::gh::gh_issue_comments,
            commands::gh::gh_pr_attachment_urls,
            commands::gh::gh_issue_add_comment,
            commands::gh::gh_issue_set_state,
            commands::gh::gh_list_issues,
            commands::gh::gh_pr_reviews,
            commands::gh::gh_check_annotations,
            commands::gh::gh_job_log_tail,
            commands::gh::gh_list_reactions,
            commands::gh::gh_add_reaction,
            commands::gh::gh_delete_reaction,
            commands::gh::gh_pr_ready,
            commands::gh::gh_pr_edit,
            commands::gh::gh_branch_pr,
            commands::gh::gh_pr_set_base,
            commands::gh::gh_dismiss_review,
            commands::gh::gh_pr_review_threads,
            commands::gh::gh_pr_create_comment,
            commands::gh::gh_pr_update_comment,
            commands::gh::gh_pr_delete_comment,
            commands::gh::gh_set_review_thread_resolved,
            commands::gh::gh_request_reviewers,
            commands::gh::gh_fork_info,
            commands::github_api::github_device_start,
            commands::github_api::github_device_poll,
            commands::github_api::github_token_present,
            commands::azure::azure_device_start,
            commands::azure::azure_device_poll,
            commands::azure::azure_token_present,
            commands::azure::azure_sign_out,
            commands::azure::az_current_user,
            commands::azure::az_list_prs,
            commands::azure::az_pr_count,
            commands::azure::az_pr_detail,
            commands::azure::az_pr_diff,
            commands::azure::az_pr_files,
            commands::azure::az_reviewer_candidates,
            commands::azure::az_branches,
            commands::azure::az_create_pr,
            commands::azure::az_merge_pr,
            commands::azure::az_enable_auto_merge,
            commands::azure::az_disable_auto_merge,
            commands::azure::az_pr_ready,
            commands::azure::az_pr_edit,
            commands::azure::az_checkout_pr,
            commands::azure::az_pr_comments,
            commands::azure::az_pr_create_comment,
            commands::azure::az_pr_checks,
            commands::azure::az_pr_reviews,
            commands::azure::az_submit_review,
            commands::azure::az_list_likes,
            commands::azure::az_add_like,
            commands::azure::az_delete_like,
            commands::ops::git_exec,
            commands::ops::git_autocomplete,
            commands::ops::git_get_user,
            commands::ai::detect_claude_cli,
            commands::ai::claude_cli_prompt,
            commands::ai::claude_cli_login,
            commands::ops::git_hook_list,
            commands::ops::git_hook_read_pre_commit,
            commands::ops::git_hook_toggle,
            commands::ops::git_hook_create,
            commands::ops::git_hook_delete,
            commands::ops::shell_exec,
            commands::repo_registry::repo_open_dialog,
            commands::repo_registry::repo_pick_parent_dialog,
            commands::repo_registry::repo_admit_listed,
            commands::repo_registry::repo_admission_check,
            commands::repo_registry::repo_registry_list,
            commands::repo_registry::repo_registry_forget,
            commands::workspace::workspace_read,
            commands::workspace::path_exists,
            commands::workspace::workspace_wip_all,
            commands::workspace::workspace_prs_all,
            commands::ops::git_worktree_status_all,
            commands::ops::git_worktree_list,
            commands::ops::git_worktree_add,
            commands::ops::git_worktree_remove,
            commands::ops::git_worktree_prune,
            commands::ops::git_worktree_repair,
            commands::ops::agent_session_list,
            commands::ops::agent_session_launch,
            commands::ops::git_check_embedded_repo,
            commands::ops::git_submodule_list,
            commands::ops::git_submodule_check_updates,
            commands::ops::git_submodule_init,
            commands::ops::git_submodule_update,
            commands::ops::git_submodule_update_one,
            commands::ops::git_submodule_add,
            commands::ops::git_submodule_branches,
            commands::ops::git_commit_submodule_changes,
            commands::read::git_file_log,
            commands::read::git_file_log_pickaxe,
            commands::read::git_file_log_range,
            commands::read::git_file_diff,
            commands::read::git_blame,
            commands::ops::git_checkout_commit,
            commands::ops::git_reset_to_commit,
            commands::snapshots::snapshot_create,
            commands::snapshots::snapshot_list,
            commands::snapshots::snapshot_restore,
            commands::snapshots::snapshot_prune,
            commands::snapshots::snapshot_capture_turn,
            commands::snapshots::snapshot_compare,
            commands::snapshots::snapshot_compare_many,
            commands::ops::git_revert_commit,
            commands::ops::git_create_tag,
            commands::ops::git_list_tags,
            commands::ops::git_delete_tag,
            commands::ops::git_push_tags,
            commands::ops::git_unpushed_tags,
            commands::ops::git_delete_remote_tag,
            commands::ops::git_merge_base,
            commands::ops::git_clone,
            commands::ops::gh_fork,
            commands::ops::git_shortlog,
            commands::ops::git_author_line_stats,
            commands::ops::git_branch_top_authors,
            commands::ops::gh_current_user,
            commands::ops::pr_files,
            commands::ai::detect_codex_cli,
            commands::ai::codex_cli_prompt,
            commands::ai::codex_list_models,
            commands::ai::detect_opencode_cli,
            commands::ai::opencode_cli_prompt,
            commands::ai::opencode_list_models,
            commands::ai::detect_copilot_cli,
            commands::ai::copilot_cli_prompt,
            commands::ai::copilot_list_models,
            commands::ai::detect_antigravity_cli,
            commands::ai::antigravity_cli_prompt,
            commands::ai::antigravity_list_models,
            commands::network::check_remote_reachable,
            commands::gitlab::gl_list_mrs,
            commands::gitlab::gl_list_issues,
            commands::gitlab::gl_mr_count,
            commands::gitlab::gl_get_mr,
            commands::gitlab::gl_mr_diff_refs,
            commands::gitlab::gl_mr_diff,
            commands::gitlab::gl_mr_pipelines,
            commands::gitlab::gl_mr_annotations,
            commands::gitlab::gl_create_mr,
            commands::gitlab::gl_merge_mr,
            commands::gitlab::gl_enable_auto_merge,
            commands::gitlab::gl_disable_auto_merge,
            commands::gitlab::gl_checkout_mr,
            commands::gitlab::gl_convert_draft_to_ready,
            commands::gitlab::gl_mr_edit,
            commands::gitlab::gl_mr_notes,
            commands::gitlab::gl_mr_create_note,
            commands::gitlab::gl_mr_update_note,
            commands::gitlab::gl_mr_delete_note,
            commands::gitlab::gl_approve_mr,
            commands::gitlab::gl_list_reviews,
            commands::gitlab::gl_current_user,
            commands::gitlab::gl_reviewer_candidates,
            commands::gitlab::gl_request_reviewers,
            commands::gitlab::gl_branches,
            commands::gitlab::gl_mr_files,
            commands::gitlab::gl_mr_create_discussion,
            commands::gitlab::gl_list_reactions,
            commands::gitlab::gl_add_reaction,
            commands::gitlab::gl_delete_reaction,
            // ── Credentials (OS keychain) ──
            commands::credentials::set_credential,
            commands::credentials::get_credential,
            commands::credentials::delete_credential,
            commands::ai_http::ai_api_key_set,
            commands::ai_http::ai_api_key_hint,
            commands::ai_http::ai_allowed_endpoints,
            commands::ai_http::ai_revoke_endpoint,
            commands::ai_http::ai_http_request,
            commands::telemetry::telemetry_get_state,
            commands::telemetry::telemetry_set_enabled,
            commands::telemetry::telemetry_track_ui,
            commands::render_fallback::software_rendering_get_state,
            commands::render_fallback::software_rendering_set_enabled,
            // ── Bitbucket Cloud REST v2 ──
            commands::bitbucket::bb_list_prs,
            commands::bitbucket::bb_list_issues,
            commands::bitbucket::bb_pr_count,
            commands::bitbucket::bb_get_pr,
            commands::bitbucket::bb_pr_diff,
            commands::bitbucket::bb_create_pr,
            commands::bitbucket::bb_merge_pr,
            commands::bitbucket::bb_checkout_pr,
            commands::bitbucket::bb_pr_comments,
            commands::bitbucket::bb_create_comment,
            commands::bitbucket::bb_update_comment,
            commands::bitbucket::bb_delete_comment,
            commands::bitbucket::bb_list_reviews,
            commands::bitbucket::bb_approve_pr,
            commands::bitbucket::bb_pr_files,
            commands::bitbucket::bb_current_user,
            commands::bitbucket::bb_reviewer_candidates,
            commands::bitbucket::bb_branches,
            commands::bitbucket::bb_pr_ci_checks,
            commands::bitbucket::bb_pr_annotations,
            commands::bitbucket::bb_convert_draft_to_ready,
            commands::bitbucket::bb_pr_edit,
            commands::gitea::gitea_current_user,
            commands::gitea::gitea_validate_token,
            commands::gitea::gitea_list_prs,
            commands::gitea::gitea_pr_count,
            commands::gitea::gitea_get_pr,
            commands::gitea::gitea_pr_diff,
            commands::gitea::gitea_pr_status,
            commands::gitea::gitea_pr_files,
            commands::gitea::gitea_pr_comments,
            commands::gitea::gitea_create_comment,
            commands::gitea::gitea_update_comment,
            commands::gitea::gitea_delete_comment,
            commands::gitea::gitea_list_reviews,
            commands::gitea::gitea_list_issues,
            commands::gitea::gitea_reviewer_candidates,
            commands::gitea::gitea_branches,
            commands::gitea::gitea_create_pr,
            commands::gitea::gitea_merge_pr,
            commands::gitea::gitea_checkout_pr,
            commands::gitea::gitea_convert_draft_to_ready,
            commands::gitea::gitea_pr_edit,
            // ── MCP catalog ──
            commands::mcp_catalog::mcp_detect_configs,
            commands::mcp_catalog::mcp_install_server,
            commands::mcp_catalog::mcp_uninstall_server,
            // ── Transparent command log ──
            commands::ops::get_command_log,
            // ── v2.12 Branch Management & Identity ──
            commands::read::git_branch_merged,
            commands::read::git_config_identity,
            commands::read::read_commit_template,
            // ── v2.21.0 Monorepo Scope ──
            commands::read::git_rev_count,
            commands::read::git_refs_fingerprint,
            commands::terminal::terminal_open,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_close,
            commands::terminal::terminal_stop,
            commands::terminal::terminal_list,
            commands::terminal::terminal_attach,
            // ── v4 background runs ──
            commands::agent_runs::run_agent_info,
            commands::agent_runs::run_start,
            commands::agent_runs::run_send,
            commands::agent_runs::run_stop,
            // ── v4 agent status: Claude Code hooks ──
            commands::claude_hooks::claude_hooks_status,
            commands::claude_hooks::claude_hooks_install,
            commands::claude_hooks::claude_hooks_remove,
            // ── v4 agent status: tray menu (macOS, Windows) ──
            commands::agent_tray::tray_set_tasks,
            // ── v4: what quitting would lose ──
            commands::quit_guard::quit_unsaved_set,
            commands::quit_guard::quit_confirm_update,
            commands::quit_guard::quit_update_installing,
            commands::quit_guard::quit_update_failed,
            commands::quit_guard::app_menu_add_quit,
            // ── v4 agent permissions: held PermissionRequest hooks ──
            commands::agent_permissions::agent_permissions_attach,
            commands::agent_permissions::agent_permissions_detach,
            commands::agent_permissions::agent_permissions_pending,
            commands::agent_permissions::agent_permission_answer,
            // ── v3.10.0 Live Repo FS watcher ──
            commands::watcher::watch_repo_start,
            commands::watcher::watch_repo_stop,
        ])
        // A reload (Vite full reload in dev, location.reload(), a restored
        // crashed webview) leaves the previous document's watcher
        // subscriptions behind: its `onUnmounted` never runs, so nothing calls
        // `watch_repo_stop`, and the channel keeps "sending" into a document
        // whose callback registry is gone. Reap them the moment the new page
        // starts loading, before it re-subscribes.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                // First: what the old page's commands still add is refused,
                // or found by the cleanups below.
                page::replaced(webview.label());
                commands::watcher::stop_all_for_webview(webview.label());
                // The new page creates the tray again if it is the workspace.
                commands::agent_tray::remove(webview.app_handle());
                // A reload of the main window, the only one that runs the
                // workspace: it attaches again on mount; until then held
                // permission requests wait out the detach grace.
                if webview.label() == "main" {
                    if let Some(hub) = commands::agent_permissions::HUB.get() {
                        hub.detach(std::time::Instant::now());
                    }
                    // A reload keeps its sessions; the new page re-attaches.
                    // Until then their output goes to their replay buffers.
                    commands::terminal::detach_all();
                    // The text it held is gone.
                    commands::quit_guard::page_replaced();
                }
            }
            // The webview came up: this launch got past the EGL abort.
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                commands::render_fallback::launch_succeeded();
            }
        })
        .on_menu_event(|app, event| commands::quit_guard::on_menu_event(app, event.id().as_ref()))
        .on_window_event(window_state::on_event)
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                if commands::quit_guard::keeps_open(window.app_handle()) {
                    api.prevent_close();
                }
            }
            // What it held is stopped by the exit that follows, below.
            tauri::WindowEvent::Destroyed => page::replaced(window.label()),
            _ => {}
        })
        .build(app_context())
        .expect("error while running GitWand")
        .run(|_app, _event| {});
}

// `parse_wip_status` lives in `src/git/parse.rs`. Tests below import it via
// `use super::*` + the glob `pub(crate) use crate::git::*;` re-export at the
// top of this file.

/// The configuration and the permissions built into the app. Apart from `run`
/// so that a test reads the permissions the app really ships.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_empty_pr_list() {
        let result = parse_gh_pr_json("[]").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn parse_empty_string() {
        let result = parse_gh_pr_json("").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn parse_single_basic_pr() {
        let json = r#"[{
          "number": 42,
          "title": "Add feature",
          "state": "OPEN",
          "author": {"login": "alice"},
          "headRefName": "feature/foo",
          "baseRefName": "main",
          "isDraft": false,
          "createdAt": "2026-01-01T00:00:00Z",
          "updatedAt": "2026-01-02T00:00:00Z",
          "url": "https://github.com/org/repo/pull/42",
          "additions": 10,
          "deletions": 3,
          "labels": [{"name": "bug"}],
          "assignees": [{"login": "bob"}],
          "reviewRequests": [{"__typename": "User", "login": "carol"}],
          "reviewDecision": "REVIEW_REQUIRED",
          "mergeStateStatus": "BLOCKED",
          "statusCheckRollup": [{"conclusion": "SUCCESS"}]
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 1);
        let pr = &prs[0];
        assert_eq!(pr.number, 42);
        assert_eq!(pr.title, "Add feature");
        assert_eq!(pr.author, "alice");
        assert_eq!(pr.branch, "feature/foo");
        assert_eq!(pr.base, "main");
        assert!(!pr.draft);
        assert_eq!(pr.labels, vec!["bug"]);
        assert_eq!(pr.assignees, vec!["bob"]);
        assert_eq!(pr.review_requested, vec!["carol"]);
        assert_eq!(pr.review_decision, "REVIEW_REQUIRED");
        assert_eq!(pr.merge_state_status, "BLOCKED");
        assert_eq!(pr.checks_rollup, "SUCCESS");
    }

    #[test]
    fn checks_rollup_is_red_when_any_check_fails() {
        // Regression: the old parser read only the *first* check's conclusion,
        // so a green first check masked a later failure → green dot on a red PR.
        let json = r#"[{
          "number": 7, "title": "x", "state": "OPEN", "author": {"login": "a"},
          "headRefName": "h", "baseRefName": "main", "isDraft": false,
          "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
          "url": "u", "additions": 0, "deletions": 0, "labels": [], "assignees": [],
          "reviewRequests": [], "reviewDecision": null, "mergeStateStatus": null,
          "statusCheckRollup": [
            {"conclusion": "SUCCESS"},
            {"conclusion": "FAILURE"},
            {"conclusion": "SUCCESS"}
          ]
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs[0].checks_rollup, "FAILURE");
    }

    #[test]
    fn checks_rollup_is_pending_while_a_check_runs() {
        // A still-running CheckRun (status IN_PROGRESS, conclusion null) and a
        // legacy StatusContext (state PENDING) both yield a yellow rollup.
        let json = r#"[{
          "number": 8, "title": "x", "state": "OPEN", "author": {"login": "a"},
          "headRefName": "h", "baseRefName": "main", "isDraft": false,
          "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
          "url": "u", "additions": 0, "deletions": 0, "labels": [], "assignees": [],
          "reviewRequests": [], "reviewDecision": null, "mergeStateStatus": null,
          "statusCheckRollup": [
            {"conclusion": "SUCCESS"},
            {"status": "IN_PROGRESS", "conclusion": null},
            {"state": "PENDING"}
          ]
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs[0].checks_rollup, "PENDING");
    }

    #[test]
    fn checks_rollup_green_only_when_all_pass() {
        let json = r#"[{
          "number": 9, "title": "x", "state": "OPEN", "author": {"login": "a"},
          "headRefName": "h", "baseRefName": "main", "isDraft": false,
          "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
          "url": "u", "additions": 0, "deletions": 0, "labels": [], "assignees": [],
          "reviewRequests": [], "reviewDecision": null, "mergeStateStatus": null,
          "statusCheckRollup": [
            {"conclusion": "SUCCESS"},
            {"conclusion": "SKIPPED"},
            {"state": "SUCCESS"}
          ]
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs[0].checks_rollup, "SUCCESS");
    }

    #[test]
    fn parse_pr_with_braces_in_title_does_not_silently_drop() {
        // Regression test: the old char-scanning parser broke when PR titles
        // or branch names contained '{' or '}', silently producing 0 results.
        let json = r#"[{
          "number": 1,
          "title": "Fix {broken} thing",
          "state": "OPEN",
          "author": {"login": "alice"},
          "headRefName": "fix/{broken}",
          "baseRefName": "main",
          "isDraft": false,
          "createdAt": "2026-01-01T00:00:00Z",
          "updatedAt": "2026-01-01T00:00:00Z",
          "url": "https://github.com/org/repo/pull/1",
          "additions": 1,
          "deletions": 1,
          "labels": [],
          "assignees": [],
          "reviewRequests": [],
          "reviewDecision": null,
          "mergeStateStatus": null,
          "statusCheckRollup": []
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 1, "PR with braces in title must not be dropped");
        assert_eq!(prs[0].title, "Fix {broken} thing");
        assert_eq!(prs[0].branch, "fix/{broken}");
        assert_eq!(prs[0].review_decision, "");
        assert_eq!(prs[0].merge_state_status, "");
        assert_eq!(prs[0].checks_rollup, "");
    }

    #[test]
    fn parse_multiple_prs_all_parsed() {
        let json = r#"[
          {"number":1,"title":"A","state":"OPEN","author":{"login":"x"},
           "headRefName":"a","baseRefName":"main","isDraft":false,
           "createdAt":"","updatedAt":"","url":"","additions":0,"deletions":0,
           "labels":[],"assignees":[],"reviewRequests":[],
           "reviewDecision":null,"mergeStateStatus":null,"statusCheckRollup":[]},
          {"number":2,"title":"B","state":"OPEN","author":{"login":"y"},
           "headRefName":"b","baseRefName":"main","isDraft":true,
           "createdAt":"","updatedAt":"","url":"","additions":5,"deletions":2,
           "labels":[{"name":"wip"}],"assignees":[],"reviewRequests":[],
           "reviewDecision":"APPROVED","mergeStateStatus":"CLEAN","statusCheckRollup":[]}
        ]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 2);
        assert_eq!(prs[0].number, 1);
        assert_eq!(prs[1].number, 2);
        assert!(prs[1].draft);
        assert_eq!(prs[1].review_decision, "APPROVED");
    }

    #[test]
    fn parse_pr_with_null_author_does_not_drop_list() {
        // §B2 regression: when a PR has `author: null` (deleted GitHub user
        // or some bot accounts) we must keep the rest of the list.
        let json = r#"[
          {"number":1,"title":"From a ghost","state":"OPEN","author":null,
           "headRefName":"feat/x","baseRefName":"main","isDraft":false,
           "createdAt":"","updatedAt":"","url":"","additions":0,"deletions":0,
           "labels":[],"assignees":[],"reviewRequests":[],
           "reviewDecision":null,"mergeStateStatus":null,"statusCheckRollup":[]},
          {"number":2,"title":"Normal","state":"OPEN","author":{"login":"alice"},
           "headRefName":"b","baseRefName":"main","isDraft":false,
           "createdAt":"","updatedAt":"","url":"","additions":0,"deletions":0,
           "labels":[],"assignees":[],"reviewRequests":[],
           "reviewDecision":null,"mergeStateStatus":null,"statusCheckRollup":[]}
        ]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 2, "null author must not drop other PRs");
        assert_eq!(prs[0].author, "", "null author becomes empty string");
        assert_eq!(prs[1].author, "alice");
    }

    #[test]
    fn parse_pr_with_null_assignee_login_keeps_others() {
        // Assignees with null login (deleted users) must not break the PR.
        let json = r#"[{
          "number":3,"title":"x","state":"OPEN","author":{"login":"alice"},
          "headRefName":"a","baseRefName":"main","isDraft":false,
          "createdAt":"","updatedAt":"","url":"","additions":0,"deletions":0,
          "labels":[],
          "assignees":[{"login":null},{"login":"bob"}],
          "reviewRequests":[],
          "reviewDecision":null,"mergeStateStatus":null,"statusCheckRollup":[]
        }]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 1);
        assert_eq!(prs[0].assignees, vec!["bob"]);
    }

    #[test]
    fn parse_pr_list_skips_unparseable_entry() {
        // §B2 robustness: if one entry is structurally broken, skip just
        // that entry — don't drop the whole list (the historical silent
        // empty-list bug).
        let json = r#"[
          {"number":1,"title":"good","state":"OPEN","author":{"login":"a"},
           "headRefName":"a","baseRefName":"main","isDraft":false,
           "createdAt":"","updatedAt":"","url":"","additions":0,"deletions":0,
           "labels":[],"assignees":[],"reviewRequests":[],
           "reviewDecision":null,"mergeStateStatus":null,"statusCheckRollup":[]},
          {"number":"not-a-number","this":"is broken"}
        ]"#;
        let prs = parse_gh_pr_json(json).unwrap();
        assert_eq!(prs.len(), 1, "broken entry must be skipped, others kept");
        assert_eq!(prs[0].number, 1);
    }

    #[test]
    fn wip_status_empty() {
        let (s, u, t) = parse_wip_status("");
        assert_eq!((s, u, t), (0, 0, 0));
    }

    #[test]
    fn wip_status_untracked_only() {
        let out = "?? new_file.rs\n?? another.txt\n";
        let (s, u, t) = parse_wip_status(out);
        assert_eq!(s, 0, "no staged");
        assert_eq!(u, 0, "no unstaged");
        assert_eq!(t, 2, "two untracked");
    }

    #[test]
    fn wip_status_staged_only() {
        // Format: "XY filename" — X=index status, Y=worktree status, space before filename
        // "A " = X=A (added to index), Y=' ' (clean worktree) → staged only
        // "M " = X=M (modified in index), Y=' ' (clean worktree) → staged only
        // The double space: XY + separator space = "A  filename"
        let out = "A  staged_new.rs\nM  staged_mod.rs\n";
        let (s, u, t) = parse_wip_status(out);
        assert_eq!(s, 2, "two staged");
        assert_eq!(u, 0, "no unstaged");
        assert_eq!(t, 0, "no untracked");
    }

    #[test]
    fn wip_status_unstaged_only() {
        // " M" = clean index, modified worktree
        let out = " M worktree_mod.rs\n D deleted_worktree.rs\n";
        let (s, u, t) = parse_wip_status(out);
        assert_eq!(s, 0, "no staged");
        assert_eq!(u, 2, "two unstaged");
        assert_eq!(t, 0, "no untracked");
    }

    #[test]
    fn wip_status_mixed() {
        // MM = both staged and unstaged modifications to same file
        let out = "MM both.rs\nA  staged.rs\n?? untracked.rs\n M unstaged.rs\n";
        let (s, u, t) = parse_wip_status(out);
        // "MM": X=M (staged), Y=M (unstaged)
        // "A ": X=A (staged), Y=' ' (not unstaged)
        // "??": untracked
        // " M": X=' ' (not staged), Y=M (unstaged)
        assert_eq!(s, 2, "MM + A = 2 staged");
        assert_eq!(u, 2, "MM + M = 2 unstaged");
        assert_eq!(t, 1, "one untracked");
    }

    #[test]
    fn wip_status_whitespace_only() {
        // git status --porcelain may emit a trailing newline with no content lines
        let out = "\n";
        let (s, u, t) = parse_wip_status(out);
        assert_eq!((s, u, t), (0, 0, 0), "trailing newline only = empty");
    }

    #[test]
    fn wip_status_conflicts() {
        // Merge-conflict codes (UU, AA, etc.) count in both staged and unstaged
        // because U != ' '/'?'/'!' for both X and Y.
        // This is intentional: conflict files show up as "active" in both dimensions.
        let out = "UU conflict.rs\nAA added_both.rs\n";
        let (s, u, t) = parse_wip_status(out);
        assert_eq!(s, 2, "UU and AA both staged (X = U or A)");
        assert_eq!(u, 2, "UU and AA both unstaged (Y = U or A)");
        assert_eq!(t, 0, "no untracked");
    }

    #[test]
    fn workspace_repo_prs_serializes_camel_case_fields() {
        let item = WorkspaceRepoPrs {
            repo_path: "/path/to/repo".to_string(),
            repo_name: "my-repo".to_string(),
            prs: vec![],
            error: None,
        };
        let json = serde_json::to_string(&item).unwrap();
        // #[serde(rename_all = "camelCase")] must produce camelCase keys
        assert!(
            json.contains("\"repoPath\""),
            "repo_path should serialize as repoPath, got: {}",
            json
        );
        assert!(
            json.contains("\"repoName\""),
            "repo_name should serialize as repoName, got: {}",
            json
        );
        assert!(
            !json.contains("\"repo_path\""),
            "snake_case must not appear: {}",
            json
        );
        assert!(
            !json.contains("\"repo_name\""),
            "snake_case must not appear: {}",
            json
        );
        assert!(
            json.contains("\"prs\""),
            "prs field must appear in JSON, got: {}",
            json
        );
    }

    #[test]
    fn workspace_repo_prs_error_serializes() {
        let item = WorkspaceRepoPrs {
            repo_path: "/path".to_string(),
            repo_name: "repo".to_string(),
            prs: vec![],
            error: Some("gh: command not found".to_string()),
        };
        let json = serde_json::to_string(&item).unwrap();
        assert!(
            json.contains("\"gh: command not found\""),
            "error message must appear in JSON"
        );
        // error field itself should be camelCase (it's a single word, stays "error")
        assert!(
            json.contains("\"error\":\"gh: command not found\""),
            "error key+value must appear together: {}",
            json
        );
    }

    #[test]
    fn parse_empty_issue_list() {
        let result = parse_gh_issue_json("[]").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn parse_empty_issue_string() {
        let result = parse_gh_issue_json("").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn parse_single_issue_all_fields() {
        let json = r#"[{
          "number": 7,
          "title": "Fix crash on startup",
          "state": "OPEN",
          "author": {"login": "alice"},
          "assignees": [{"login": "bob"}],
          "labels": [{"name": "bug"}, {"name": "urgent"}],
          "url": "https://github.com/org/repo/issues/7",
          "createdAt": "2026-03-01T10:00:00Z",
          "updatedAt": "2026-03-02T12:00:00Z",
          "milestone": {"title": "v2.9.0"}
        }]"#;
        let issues = parse_gh_issue_json(json).unwrap();
        assert_eq!(issues.len(), 1);
        let issue = &issues[0];
        assert_eq!(issue.number, 7);
        assert_eq!(issue.title, "Fix crash on startup");
        assert_eq!(issue.state, "OPEN");
        assert_eq!(issue.author, "alice");
        assert_eq!(issue.assignees, vec!["bob"]);
        assert_eq!(issue.labels, vec!["bug", "urgent"]);
        assert_eq!(issue.url, "https://github.com/org/repo/issues/7");
        assert_eq!(issue.created_at, "2026-03-01T10:00:00Z");
        assert_eq!(issue.updated_at, "2026-03-02T12:00:00Z");
        assert_eq!(issue.milestone, "v2.9.0");
    }

    #[test]
    fn parse_issue_without_milestone() {
        let json = r#"[{
          "number": 1,
          "title": "Simple issue",
          "state": "OPEN",
          "author": {"login": "alice"},
          "url": "https://github.com/org/repo/issues/1",
          "createdAt": "2026-01-01T00:00:00Z",
          "updatedAt": "2026-01-01T00:00:00Z"
        }]"#;
        let issues = parse_gh_issue_json(json).unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(
            issues[0].milestone, "",
            "milestone should be empty string when absent"
        );
        assert!(issues[0].assignees.is_empty());
        assert!(issues[0].labels.is_empty());
    }

    #[test]
    fn test_changed_files_extraction() {
        // Helper that mirrors the changed_files extraction logic in get_workspace_wip
        fn extract(status_out: &str) -> Vec<String> {
            let mut seen = std::collections::HashSet::new();
            for line in status_out.lines() {
                if line.len() < 4 {
                    continue;
                }
                if &line[0..2] == "??" {
                    continue;
                }
                let path_part = &line[3..];
                let path = if path_part.contains(" -> ") {
                    path_part.split(" -> ").last().unwrap_or(path_part).trim()
                } else {
                    path_part.trim()
                };
                let path = path.trim_matches('"');
                if !path.is_empty() {
                    seen.insert(path.to_string());
                }
            }
            let mut v: Vec<String> = seen.into_iter().collect();
            v.sort();
            v
        }

        // Normal modified file
        assert_eq!(extract(" M src/main.rs\n"), vec!["src/main.rs"]);

        // Untracked file is skipped
        assert_eq!(extract("?? untracked.rs\n"), Vec::<String>::new());

        // Rename: take the new path
        assert_eq!(extract("R  old.rs -> new.rs\n"), vec!["new.rs"]);

        // File with spaces: quotes stripped
        assert_eq!(extract(" M \"new file.ts\"\n"), vec!["new file.ts"]);

        // Rename with spaces: new path, quotes stripped
        assert_eq!(
            extract("R  \"old file.ts\" -> \"new file.ts\"\n"),
            vec!["new file.ts"]
        );

        // Deduplication
        assert_eq!(
            extract(" M src/auth.ts\nM  src/auth.ts\n"),
            vec!["src/auth.ts"]
        );

        // Mixed: modified + untracked
        assert_eq!(
            extract(" M src/auth.ts\n?? ignored.ts\n"),
            vec!["src/auth.ts"]
        );
    }
}

#[cfg(test)]
mod command_parity_tests {
    use super::command_parity;

    #[test]
    fn refuses_a_command_it_does_not_know() {
        let err = command_parity(
            "git_not_a_command".to_string(),
            serde_json::json!({ "cwd": "/tmp" }),
        )
        .unwrap_err();
        assert!(
            err.contains("git_not_a_command"),
            "error names the command: {err}"
        );
    }

    /// Reaches the command: it answers Ok, or the command's own error,
    /// which must contain `expected` (never an argument-parsing error).
    fn assert_reaches_command(
        r: Result<serde_json::Value, String>,
        what: &str,
        expected: Option<&str>,
    ) {
        match (r, expected) {
            (Ok(_), None) => {}
            (Ok(v), Some(want)) => {
                panic!("{what}: expected the command to err with {want:?}, got {v}")
            }
            (Err(e), want) => {
                assert!(
                    !e.contains("missing required arg") && !e.contains("invalid arg"),
                    "{what}: argument parsing failed: {e}"
                );
                let want = want.unwrap_or_else(|| panic!("{what}: unexpected error: {e}"));
                assert!(e.contains(want), "{what}: {e:?} does not contain {want:?}");
            }
        }
    }

    #[test]
    fn stack_arms_parse_their_arguments_and_reach_the_command() {
        let repo = crate::worktree::test_support::TempRepo::new();
        crate::repo_registry::seed_in_memory(&repo.path).unwrap();
        let cwd = repo.path.to_str().unwrap();
        let sha = "0".repeat(40);
        let r = command_parity(
            "stack_status".into(),
            serde_json::json!({
                "cwd": cwd,
                "trunk": "main",
                "mergedParents": [{ "branch": "a", "number": 7, "head_ref_oid": sha }],
            }),
        );
        assert!(r.is_ok(), "{r:?}");
        let r = command_parity(
            "git_restack".into(),
            serde_json::json!({
                "cwd": cwd,
                "branch": "nope",
                "mergedParents": [],
                "previewed": {
                    "onto_sha": sha, "upstream_sha": sha, "top_sha": sha, "moving": ["nope"],
                },
            }),
        );
        assert_reaches_command(r, "git_restack", Some("not a stacked branch: nope"));
        let r = command_parity(
            "stack_restack_plan".into(),
            serde_json::json!({ "cwd": cwd, "branch": "nope" }),
        );
        assert_reaches_command(r, "stack_restack_plan", Some("not a stacked branch: nope"));
        let r = command_parity(
            "stack_set_parent".into(),
            serde_json::json!({ "cwd": cwd, "branch": "x", "parent": "y" }),
        );
        assert_reaches_command(r, "stack_set_parent", Some("Unknown local branch: x"));
        let r = command_parity(
            "stack_unset".into(),
            serde_json::json!({ "cwd": cwd, "branch": "x" }),
        );
        assert_reaches_command(r, "stack_unset", None);
        let r = command_parity(
            "stack_delete_merged_parent".into(),
            serde_json::json!({ "cwd": cwd, "branch": "gone", "tip": "a".repeat(40) }),
        );
        assert_reaches_command(
            r,
            "stack_delete_merged_parent",
            Some("gone changed since the restack: not deleted"),
        );
        let r = command_parity(
            "preview_restack".into(),
            serde_json::json!({ "cwd": cwd, "onto": "main", "upstream": "main", "branch": "main" }),
        );
        assert_reaches_command(r, "preview_restack", None);
        let bad = command_parity(
            "stack_status".into(),
            serde_json::json!({ "cwd": cwd, "mergedParents": "oops" }),
        );
        assert!(bad.unwrap_err().contains("mergedParents"));
    }

    #[test]
    fn command_parity_knows_the_stack_commands() {
        for c in [
            "stack_status",
            "stack_set_parent",
            "stack_unset",
            "stack_delete_merged_parent",
            "stack_restack_plan",
            "git_restack",
            "preview_restack",
            "git_push_branch",
        ] {
            let err = command_parity(c.into(), serde_json::json!({})).unwrap_err();
            assert!(!err.contains("does not know"), "{c}: {err}");
        }
    }

    #[test]
    fn refuses_a_call_missing_a_required_argument() {
        // `git_merge` needs a branch; the dispatcher must say so rather than
        // passing an empty string to git.
        let repo = crate::worktree::test_support::TempRepo::new();
        crate::repo_registry::seed_in_memory(&repo.path).unwrap();
        let err = command_parity(
            "git_merge".to_string(),
            serde_json::json!({ "cwd": repo.path }),
        )
        .unwrap_err();
        assert!(err.contains("branch"), "error names the missing arg: {err}");
    }
}

/// Parity entry point for `tasks_sync`. `tasks.json` is rewritten, so the
/// parity test drives two independent fixture repos with the same seed file.
pub fn tasks_sync_parity(
    cwd: String,
    listed: Vec<String>,
) -> Result<commands::worktree_tasks::TasksSnapshot, String> {
    tauri::async_runtime::block_on(commands::worktree_tasks::tasks_sync(
        RepoDir::parse(&cwd)?,
        listed,
    ))
}

/// Parity entry point for `task_changes`. Read-only: both backends can be
/// pointed at the same fixture repo.
///
/// Returns the serialized value: `TaskChanges` stays crate-private.
pub fn task_changes_parity(cwd: String) -> Result<serde_json::Value, String> {
    let changes = tauri::async_runtime::block_on(commands::task_changes::task_changes(
        RepoDir::parse(&cwd)?,
    ))?;
    serde_json::to_value(changes).map_err(|e| format!("serialize failure: {e}"))
}

/// Parity entry point for the pure cut of `gh_job_log_tail`.
pub fn job_log_tail_cut_parity(text: String, cap: usize) -> serde_json::Value {
    let (text, truncated) = commands::gh::log_tail(text.as_bytes(), cap);
    serde_json::json!({ "text": text, "truncated": truncated })
}

/// Parity entry point for `run_actions_list`.
pub fn run_actions_list_parity(task_path: String) -> Result<serde_json::Value, String> {
    let listing = tauri::async_runtime::block_on(commands::run_actions::run_actions_list(
        RepoDir::parse(&task_path)?,
    ))?;
    serde_json::to_value(listing).map_err(|e| format!("serialize failure: {e}"))
}

/// Parity entry point for `run_bots_list`.
pub fn run_bots_list_parity(task_path: String) -> Result<serde_json::Value, String> {
    let listing = tauri::async_runtime::block_on(commands::run_actions::run_bots_list(
        RepoDir::parse(&task_path)?,
    ))?;
    serde_json::to_value(listing).map_err(|e| format!("serialize failure: {e}"))
}

/// Parity entry point for `run_bot_create`.
pub fn run_bot_create_parity(
    task_path: String,
    name: String,
    text: String,
) -> Result<bool, String> {
    tauri::async_runtime::block_on(commands::run_actions::run_bot_create(
        RepoDir::parse(&task_path)?,
        name,
        text,
    ))
}

/// Parity entry point for `task_file_diff`.
pub fn task_file_diff_parity(
    cwd: String,
    path: String,
    merge_base: String,
    old_path: Option<String>,
) -> Result<types::GitDiff, String> {
    tauri::async_runtime::block_on(commands::task_changes::task_file_diff(
        RepoDir::parse(&cwd)?,
        path,
        merge_base,
        old_path,
    ))
}

/// Parity entry point for `git_ahead_behind`.
pub fn git_ahead_behind_parity(cwd: String, r#ref: String) -> Result<serde_json::Value, String> {
    let standing = tauri::async_runtime::block_on(commands::task_changes::git_ahead_behind(
        RepoDir::parse(&cwd)?,
        r#ref,
    ))?;
    serde_json::to_value(standing).map_err(|e| format!("serialize failure: {e}"))
}

/// Parity entry point for `predict_merge`.
pub fn predict_merge_parity(
    cwd: String,
    ours: String,
    theirs: String,
) -> Result<serde_json::Value, String> {
    let prediction = tauri::async_runtime::block_on(commands::merge_prediction::predict_merge(
        RepoDir::parse(&cwd)?,
        ours,
        theirs,
    ))?;
    serde_json::to_value(prediction).map_err(|e| format!("serialize failure: {e}"))
}

/// Parity entry point for `worktree_agent_lock`. The lock reason carries the
/// pid of the calling process, so the test normalizes it.
pub fn worktree_agent_lock_parity(
    cwd: String,
    path: String,
    active: bool,
) -> Result<worktree::agent_lock::LockOutcome, String> {
    tauri::async_runtime::block_on(commands::worktree_tasks::worktree_agent_lock(
        RepoDir::parse(&cwd)?,
        path,
        active,
    ))
}

/// Parity entry point for `agent_lock::reason`.
pub fn agent_lock_reason_parity(pid: u32) -> String {
    worktree::agent_lock::reason(pid)
}

/// Parity entry point for `agent_lock::parse_pid`.
pub fn agent_lock_parse_pid_parity(reason: &str) -> Option<u32> {
    worktree::agent_lock::parse_pid(reason)
}

/// Parity entry point for the task mutations. `rename`, `archive` (by id),
/// `restore`, `forget` and `dismissPr` run the Tauri commands; `archiveRemoved`,
/// `forgetActiveAt`, `forgetSnapshot`, `upsertCreated` and `putBack` run the
/// registry functions the worktree service calls.
pub fn tasks_mutation_parity(
    action: String,
    cwd: String,
    args: serde_json::Value,
) -> Result<(), String> {
    use commands::worktree_tasks as t;
    use worktree::tasks as reg;
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let id = || s("id").ok_or_else(|| "missing id".to_string());
    let path = || s("path").ok_or_else(|| "missing path".to_string());
    let common = || -> Result<std::path::PathBuf, String> {
        worktree::record::common_dir(std::path::Path::new(&cwd))
    };
    match action.as_str() {
        "rename" => {
            tauri::async_runtime::block_on(t::task_rename(RepoDir::parse(&cwd)?, id()?, s("name")))
        }
        "archive" => tauri::async_runtime::block_on(t::task_archive(RepoDir::parse(&cwd)?, id()?)),
        "restore" => tauri::async_runtime::block_on(t::task_restore(RepoDir::parse(&cwd)?, id()?)),
        "forget" => tauri::async_runtime::block_on(t::task_forget(RepoDir::parse(&cwd)?, id()?)),
        "dismissPr" => {
            let n = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or("missing number")?;
            tauri::async_runtime::block_on(t::task_dismiss_pr(RepoDir::parse(&cwd)?, id()?, n))
        }
        "archiveRemoved" => reg::archive(
            &common()?,
            std::path::Path::new(&path()?),
            true,
            s("snapshotId"),
        )
        .map(|_| ()),
        "putBack" => {
            let entries: Vec<reg::TaskEntry> = serde_json::from_value(
                args.get("entries")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
            )
            .map_err(|e| format!("invalid entries: {e}"))?;
            reg::put_back(&common()?, &entries)
        }
        "forgetActiveAt" => reg::forget_active_at(&common()?, std::path::Path::new(&path()?)),
        "forgetSnapshot" => {
            reg::forget_snapshot(&common()?, &s("snapshotId").ok_or("missing snapshotId")?)
        }
        "upsertCreated" => {
            reg::upsert_created(&common()?, std::path::Path::new(&path()?), s("name"))
        }
        other => Err(format!("unknown tasks mutation: {other}")),
    }
}
