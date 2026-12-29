//! GitWand parity probe — test-only binary (P2.3).
//!
//! Expose quelques commandes Tauri critiques comme un petit binaire CLI,
//! pour qu'un harness Node (`apps/desktop/tests/parity/`) puisse les
//! appeler et comparer leurs sorties à celles du `dev-server.mjs`.
//!
//! Protocole :
//!   parity-probe <command> [--json <stdin-json>]
//!
//!   - `<command>` : nom noyau-style de la commande (`git-status`, `git-log`,
//!     `git-branches`). Tirets, pas underscores — pour matcher les routes
//!     HTTP du dev-server.
//!   - Arguments spécifiques à chaque commande lus depuis STDIN en JSON.
//!     Exemple `git-log` : `{"cwd": "...", "count": 10, "all": false}`.
//!
//! Sortie : JSON sur STDOUT (corps de la valeur retournée, OU `{"error": "..."}`
//! en cas d'échec de la commande). Exit code 0 pour succès, 1 pour erreur de
//! commande, 2 pour erreur d'invocation (args manquants, JSON invalide).
//!
//! Déclaré comme `[[example]]` dans `Cargo.toml` (pas `[[bin]]`) : tauri-bundler
//! auto-découvre toutes les entrées `[[bin]]` et tente de les embarquer dans
//! le bundle — même celles protégées par `required-features`. Les examples
//! sont ignorés par tauri-bundler.
//!
//! Build :
//!   cargo build --example parity-probe
//!
//! Le harness Node attend un binaire pré-compilé à un chemin connu, typiquement
//! `target/debug/examples/parity-probe` (surchargeable via `PARITY_PROBE` env var).

// Les `_parity` sont des wrappers publics qui délèguent aux `#[tauri::command]`
// privés de lib.rs. On ne peut pas importer les commandes directement : la
// proc-macro de Tauri génère une aide `__cmd__<name>` qui entre en conflit si
// la fn elle-même est `pub`. Voir le bloc "Parity probe re-exports" dans lib.rs.
use gitwand_desktop_lib::git::snapshot::{SnapshotSession, SnapshotWorktree};
use gitwand_desktop_lib::{
    agent_lock_parse_pid_parity, agent_lock_reason_parity, agent_permissions_parity,
    ai_http_request_parity, claude_hooks_parity, command_parity, get_conflicted_files_parity,
    gh_disable_auto_merge_parity, gh_enable_auto_merge_parity, gh_my_prs_parity,
    gh_task_prs_parity, git_ahead_behind_parity, git_bisect_status_parity, git_blame_parity,
    git_branches_parity, git_combined_diff_parity, git_commit_submodule_changes_parity,
    git_diff_parity, git_file_lineage_parity, git_log_parity, git_operation_action_parity,
    git_rebase_onto_parity, git_remote_info_parity, git_show_parity, git_stash_list_parity,
    git_status_libgit2_parity, git_status_parity, git_submodule_branches_parity,
    gl_disable_auto_merge_parity, gl_enable_auto_merge_parity, job_log_tail_cut_parity,
    list_repo_dir_parity, predict_merge_parity, preview_cherry_pick_parity, preview_merge_parity,
    preview_rebase_parity, read_commit_template_parity, read_file_parity, run_actions_list_parity,
    run_bots_list_parity, runs_parity, scan_secrets_parity, seed_opened_repos_parity,
    snapshot_capture_turn_parity, snapshot_compare_many_parity, snapshot_compare_parity,
    snapshot_create_parity, snapshot_list_parity, snapshot_prune_parity, snapshot_restore_parity,
    task_changes_parity, task_file_diff_parity, tasks_mutation_parity, tasks_sync_parity,
    terminal_parity, worktree_agent_lock_parity, worktree_guard_parity,
    worktree_merge_back_check_parity, worktree_resolve_base_parity,
};
use serde_json::{json, Value};
use std::io::{self, Read};
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: parity-probe <command>");
        eprintln!("commands: command-parity, git-operation-action, git-status, git-status-fast, git-log, git-branches, git-diff, git-show, git-combined-diff, git-file-lineage, git-blame, read-file, read-commit-template, ai-http-request, list-repo-dir, git-stash-list, git-bisect-status, get-conflicted-files, git-submodule-branches, git-commit-submodule-changes, scan-secrets, gh-enable-auto-merge, gh-disable-auto-merge, gl-enable-auto-merge, gl-disable-auto-merge, gh-my-prs, claude-hooks, agent-permissions, terminal, tasks-sync, task-changes, git-ahead-behind, predict-merge, task-file-diff, worktree-agent-lock, lock-reason, parse-pid, snapshot-list, snapshot-create, snapshot-restore, snapshot-prune, snapshot-capture-turn, snapshot-compare, snapshot-compare-many");
        return ExitCode::from(2);
    }

    let command = &args[1];

    // The folders this process may work in: nobody can answer a dialog here.
    // Same variable as the dev-server; in memory only.
    if let Some(list) = std::env::var_os("GITWAND_DEV_OPEN_REPOS") {
        if let Err(e) = seed_opened_repos_parity(&list) {
            eprintln!("GITWAND_DEV_OPEN_REPOS: {e}");
            return ExitCode::from(2);
        }
    }

    // An empty store instead of the user's keychain, for a suite of commands
    // that would read an account's token there.
    if std::env::var_os("GITWAND_PROBE_NO_KEYCHAIN").is_some() {
        match keyring_core::mock::Store::new() {
            Ok(empty) => keyring_core::set_default_store(empty),
            Err(e) => {
                eprintln!("GITWAND_PROBE_NO_KEYCHAIN: {e}");
                return ExitCode::from(2);
            }
        }
    }

    // Corps JSON depuis stdin — vide autorisé si la commande n'attend rien
    // (mais toutes les commandes actuelles attendent au minimum un `cwd`).
    let mut raw = String::new();
    if io::stdin().read_to_string(&mut raw).is_err() {
        eprintln!("failed to read stdin");
        return ExitCode::from(2);
    }
    let input: Value = if raw.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("invalid JSON on stdin: {}", e);
                return ExitCode::from(2);
            }
        }
    };

    // Helper : extrait un String obligatoire du JSON d'entrée.
    let must_str = |key: &str| -> Result<String, ExitCode> {
        match input.get(key).and_then(|v| v.as_str()) {
            Some(s) => Ok(s.to_string()),
            None => {
                eprintln!("missing required arg: {}", key);
                Err(ExitCode::from(2))
            }
        }
    };

    // Helper : extrait un i64 obligatoire du JSON d'entrée.
    let must_i64 = |key: &str| -> Result<i64, ExitCode> {
        match input.get(key).and_then(|v| v.as_i64()) {
            Some(n) => Ok(n),
            None => {
                eprintln!("missing required arg: {}", key);
                Err(ExitCode::from(2))
            }
        }
    };

    // Dispatch + sérialisation uniforme. Chaque branche convertit un
    // `Result<T, String>` en JSON pour stdout et détermine l'exit code.
    let (payload, exit) = match command.as_str() {
        "git-status" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_status_parity(cwd))
        }
        // Bench-only: libgit2 fast path in isolation. NOT used for parity
        // testing — the libgit2 output may diverge from CLI on edge cases.
        // The bench in `apps/desktop/perf/bench.mjs` runs both `git-status`
        // (CLI) and `git-status-fast` (libgit2) on the same fixture so the
        // delta is visible in the results table.
        "git-status-fast" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_status_libgit2_parity(cwd))
        }
        "git-diff" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let staged = input
                .get("staged")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            to_json(git_diff_parity(cwd, path, staged))
        }
        "git-show" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let hash = match must_str("hash") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_show_parity(cwd, hash))
        }
        "git-combined-diff" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let strings = |key: &str| -> Option<Vec<String>> {
                input.get(key).and_then(|v| v.as_array()).map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
            };
            let Some(hashes) = strings("hashes") else {
                eprintln!("missing required arg: hashes");
                return ExitCode::from(2);
            };
            // Test-only override of the payload budget, read by this probe
            // and by dev-server.mjs alike (never by the shipped app).
            let budget = match std::env::var("GITWAND_COMBINED_BUDGET_BYTES") {
                Ok(v) => match v.parse::<usize>() {
                    Ok(n) => Some(n),
                    Err(_) => {
                        eprintln!("invalid GITWAND_COMBINED_BUDGET_BYTES: {v}");
                        return ExitCode::from(2);
                    }
                },
                Err(_) => None,
            };
            to_json(git_combined_diff_parity(
                cwd,
                hashes,
                strings("paths"),
                budget,
            ))
        }
        "git-file-lineage" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_file_lineage_parity(cwd, path))
        }
        "git-log" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let count = input
                .get("count")
                .and_then(|v| v.as_i64())
                .map(|v| v as i32);
            let all = input.get("all").and_then(|v| v.as_bool());
            let author = input
                .get("author")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            to_json(git_log_parity(cwd, count, all, author))
        }
        "git-branches" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_branches_parity(cwd))
        }
        "git-rebase-onto" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let onto = match must_str("onto") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_rebase_onto_parity(cwd, onto))
        }
        // `must_str` reads from the JSON body the probe took on stdin — the
        // probe has no CLI flags beyond the command name.
        "git-operation-action" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let operation = match must_str("operation") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_operation_action_parity(cwd, operation, action))
        }
        // Generic dispatch: `{ "command": "git_merge", "args": { … } }`.
        // One arm instead of a wrapper-plus-arm pair per command.
        "command-parity" => {
            let name = match must_str("command") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let args = input.get("args").cloned().unwrap_or_else(|| json!({}));
            to_json(command_parity(name, args))
        }
        "preview-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let source_branch = match must_str("sourceBranch") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(preview_merge_parity(cwd, source_branch))
        }
        "preview-rebase" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let onto = match must_str("onto") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(preview_rebase_parity(cwd, onto))
        }
        "preview-cherry-pick" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let commit = match must_str("commit") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(preview_cherry_pick_parity(cwd, commit))
        }
        "read-file" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(read_file_parity(cwd, path))
        }
        "claude-hooks" => {
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let config_dir = match must_str("configDir") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(claude_hooks_parity(action, config_dir))
        }
        // `{ action, ...args }`: see `agent_permissions_parity`.
        "agent-permissions" => {
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(agent_permissions_parity(action, input.clone()))
        }
        // `{ action, ...args }`: see `terminal_parity`.
        "terminal" => {
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(terminal_parity(action, input.clone()))
        }
        // `{ action, ...args }`: see `runs_parity`.
        "runs" => {
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(runs_parity(action, input.clone()))
        }
        "read-commit-template" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            // The dev route's shape: `{ content: null }` when unset.
            to_json(read_commit_template_parity(cwd).map(|found| {
                if found.is_null() {
                    json!({ "content": null })
                } else {
                    found
                }
            }))
        }
        "ai-http-request" => {
            let method = match must_str("method") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let url = match must_str("url") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let auth = match must_str("auth") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let body = input
                .get("body")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let timeout_secs = input.get("timeoutSecs").and_then(|v| v.as_u64());
            to_json(ai_http_request_parity(
                method,
                url,
                body,
                auth,
                timeout_secs,
            ))
        }
        "list-repo-dir" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let dir = input
                .get("dir")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let include_ignored = input
                .get("includeIgnored")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            to_json(list_repo_dir_parity(cwd, dir, include_ignored))
        }
        "git-blame" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let algorithm = input
                .get("algorithm")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            to_json(git_blame_parity(cwd, path, algorithm))
        }
        "git-remote-info" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_remote_info_parity(cwd))
        }
        "worktree-resolve-base" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(worktree_resolve_base_parity(cwd))
        }
        "gh-task-prs" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let branches: Vec<String> = input
                .get("branches")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            to_json(gh_task_prs_parity(cwd, branches))
        }
        "gh-my-prs" => {
            let strings = |key: &str| -> Vec<String> {
                input
                    .get(key)
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            to_json(gh_my_prs_parity(strings("repos"), strings("taskRepos")))
        }
        "tasks-sync" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let listed: Vec<String> = input
                .get("listed")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            to_json(tasks_sync_parity(cwd, listed))
        }
        "task-changes" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(task_changes_parity(cwd))
        }
        "job-log-tail-cut" => {
            let text = match must_str("text") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let cap = match must_i64("cap") {
                Ok(v) => v.max(0) as usize,
                Err(code) => return code,
            };
            to_json(Ok::<_, String>(job_log_tail_cut_parity(text, cap)))
        }
        "run-actions-list" => {
            let task_path = match must_str("taskPath") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(run_actions_list_parity(task_path))
        }
        "run-bots-list" => {
            let task_path = match must_str("taskPath") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(run_bots_list_parity(task_path))
        }
        "git-ahead-behind" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let r#ref = match must_str("ref") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_ahead_behind_parity(cwd, r#ref))
        }
        "predict-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let ours = match must_str("ours") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let theirs = match must_str("theirs") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(predict_merge_parity(cwd, ours, theirs))
        }
        "task-file-diff" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let merge_base = match must_str("mergeBase") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let old_path = input
                .get("oldPath")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            to_json(task_file_diff_parity(cwd, path, merge_base, old_path))
        }
        "tasks-mutate" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let action = match must_str("action") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(tasks_mutation_parity(action, cwd, input.clone()))
        }
        "worktree-agent-lock" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let active = input
                .get("active")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            to_json(worktree_agent_lock_parity(cwd, path, active))
        }
        "lock-reason" => {
            let pid = input.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            to_json(Ok::<_, String>(agent_lock_reason_parity(pid)))
        }
        "parse-pid" => {
            let reason = input.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            to_json(Ok::<_, String>(agent_lock_parse_pid_parity(reason)))
        }
        "worktree-guard" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(worktree_guard_parity(cwd, path))
        }
        "worktree-merge-back-check" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let target = input
                .get("target")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            to_json(worktree_merge_back_check_parity(cwd, path, target))
        }
        "git-bisect-status" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_bisect_status_parity(cwd))
        }
        "get-conflicted-files" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(get_conflicted_files_parity(cwd))
        }
        "git-stash-list" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_stash_list_parity(cwd))
        }
        "snapshot-list" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(snapshot_list_parity(cwd))
        }
        "snapshot-restore" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let id = match must_str("id") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(snapshot_restore_parity(cwd, id))
        }
        "snapshot-prune" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let days = input
                .get("maxAgeDays")
                .and_then(|v| v.as_u64())
                .unwrap_or(14) as u32;
            let count = input
                .get("maxCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(200) as usize;
            let turns = input
                .get("maxTurnsPerWorktree")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize);
            to_json(snapshot_prune_parity(cwd, days, count, turns))
        }
        "snapshot-capture-turn" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let label = match must_str("label") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let worktree = input.get("worktree").cloned().unwrap_or(Value::Null);
            let worktree: SnapshotWorktree = match serde_json::from_value(worktree) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("invalid arg worktree: {}", e);
                    return ExitCode::from(2);
                }
            };
            let session = input.get("session").cloned().unwrap_or(Value::Null);
            let session: SnapshotSession = match serde_json::from_value(session) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("invalid arg session: {}", e);
                    return ExitCode::from(2);
                }
            };
            to_json(snapshot_capture_turn_parity(cwd, worktree, session, label))
        }
        "snapshot-compare" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let id = match must_str("id") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(snapshot_compare_parity(cwd, id))
        }
        "snapshot-compare-many" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let ids = input.get("ids").cloned().unwrap_or(Value::Null);
            let ids: Vec<String> = match serde_json::from_value(ids) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("invalid arg ids: {}", e);
                    return ExitCode::from(2);
                }
            };
            to_json(snapshot_compare_many_parity(cwd, ids))
        }
        "snapshot-create" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let kind = match must_str("kind") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let label = match must_str("label") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(snapshot_create_parity(cwd, kind, label))
        }
        "git-submodule-branches" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let path = match must_str("path") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_submodule_branches_parity(cwd, path))
        }
        "git-commit-submodule-changes" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(git_commit_submodule_changes_parity(cwd))
        }
        "scan-secrets" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let config = input.get("config").cloned().unwrap_or_else(|| json!({}));
            to_json(scan_secrets_parity(cwd, config))
        }
        "gh-enable-auto-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let number = match must_i64("number") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let method = input
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or("merge")
                .to_string();
            to_json(gh_enable_auto_merge_parity(cwd, number, method))
        }
        "gh-disable-auto-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let number = match must_i64("number") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(gh_disable_auto_merge_parity(cwd, number))
        }
        "gl-enable-auto-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let iid = match must_i64("iid") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let method = input
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or("merge")
                .to_string();
            to_json(gl_enable_auto_merge_parity(cwd, iid, method))
        }
        "gl-disable-auto-merge" => {
            let cwd = match must_str("cwd") {
                Ok(v) => v,
                Err(code) => return code,
            };
            let iid = match must_i64("iid") {
                Ok(v) => v,
                Err(code) => return code,
            };
            to_json(gl_disable_auto_merge_parity(cwd, iid))
        }
        other => {
            eprintln!("unknown command: {}", other);
            return ExitCode::from(2);
        }
    };

    println!("{}", payload);
    exit
}

/// Projection uniforme : succès → valeur sérialisée, erreur → `{"error": msg}`.
/// Les deux aboutissent à du JSON parseable ; l'exit code distingue.
fn to_json<T: serde::Serialize>(r: Result<T, String>) -> (String, ExitCode) {
    match r {
        Ok(v) => match serde_json::to_string(&v) {
            Ok(s) => (s, ExitCode::from(0)),
            Err(e) => (
                json!({"error": format!("serialize failure: {}", e)}).to_string(),
                ExitCode::from(1),
            ),
        },
        Err(e) => (json!({"error": e}).to_string(), ExitCode::from(1)),
    }
}
