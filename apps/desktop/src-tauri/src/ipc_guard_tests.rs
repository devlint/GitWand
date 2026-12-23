//! No command takes a folder without the check (`RepoDir`), and a new one
//! cannot forget it: this scans the sources of every command registered in
//! `generate_handler!`. `src/utils/__tests__/repoGate.test.ts` reads `PENDING`
//! and holds the dev-server to the same list.
//!
//! What it cannot see: a folder in a plain string whose name says nothing of
//! it (`target: String`).

use std::collections::BTreeMap;
use std::path::Path;

/// Commands that still take any folder. Only ever shortened: a new command
/// takes a `RepoDir`.
const PENDING: &[&str] = &[
    // Local writes
    "resolve_tree_conflict",
    "git_stage",
    "git_unstage",
    "git_untrack_paths",
    "git_stage_patch",
    "git_unstage_patch",
    "git_commit",
    "git_amend_commit",
    "git_split_commit",
    "git_merge",
    "git_operation_action",
    "git_bisect_start",
    "git_bisect_mark",
    "git_bisect_reset",
    "git_rebase_onto",
    "stack_set_parent",
    "stack_unset",
    "stack_delete_merged_parent",
    "git_restack",
    "git_discard",
    "git_create_branch",
    "git_switch_branch",
    "git_delete_branch",
    "git_rename_branch",
    "git_stash",
    "git_stash_pop",
    "git_cherry_pick",
    "git_stash_apply",
    "git_stash_drop",
    "git_stash_clear",
    "git_commit_submodule_changes",
    "git_checkout_commit",
    "git_reset_to_commit",
    "git_revert_commit",
    "git_create_tag",
    "git_delete_tag",
    // Push, pull, fetch, submodules
    "git_push",
    "git_pull",
    "git_fast_forward_to_upstream",
    "git_fetch",
    "git_push_branch",
    "git_submodule_check_updates",
    "git_submodule_init",
    "git_submodule_update",
    "git_submodule_update_one",
    "git_submodule_add",
    // Forge writes and checkouts
    "gh_create_pr",
    "gh_create_issue",
    "gh_checkout_pr",
    "gh_merge_pr",
    "gh_enable_auto_merge",
    "gh_disable_auto_merge",
    "gh_issue_add_comment",
    "gh_issue_set_state",
    "gh_add_reaction",
    "gh_delete_reaction",
    "gh_pr_ready",
    "gh_pr_edit",
    "gh_pr_set_base",
    "gh_dismiss_review",
    "gh_pr_create_comment",
    "gh_pr_update_comment",
    "gh_pr_delete_comment",
    "gh_request_reviewers",
    "az_create_pr",
    "az_merge_pr",
    "az_enable_auto_merge",
    "az_disable_auto_merge",
    "az_pr_ready",
    "az_pr_edit",
    "az_checkout_pr",
    "az_pr_create_comment",
    "az_submit_review",
    "az_add_like",
    "az_delete_like",
    "gl_create_mr",
    "gl_merge_mr",
    "gl_enable_auto_merge",
    "gl_disable_auto_merge",
    "gl_checkout_mr",
    "gl_convert_draft_to_ready",
    "gl_mr_edit",
    "gl_mr_create_note",
    "gl_mr_update_note",
    "gl_mr_delete_note",
    "gl_approve_mr",
    "gl_request_reviewers",
    "gl_mr_create_discussion",
    "gl_add_reaction",
    "gl_delete_reaction",
    "bb_create_pr",
    "bb_merge_pr",
    "bb_checkout_pr",
    "bb_create_comment",
    "bb_update_comment",
    "bb_delete_comment",
    "bb_approve_pr",
    "bb_convert_draft_to_ready",
    "bb_pr_edit",
    "gitea_create_comment",
    "gitea_update_comment",
    "gitea_delete_comment",
    "gitea_create_pr",
    "gitea_merge_pr",
    "gitea_checkout_pr",
    "gitea_convert_draft_to_ready",
    "gitea_pr_edit",
    // Reads of a repository's contents
    "get_conflicted_files",
    "get_tree_conflicts",
    "reconstruct_conflict",
    "list_repo_tree",
    "scan_secrets",
    "git_status",
    "git_tracked_ignored",
    "git_repo_state",
    "git_bisect_status",
    "stack_status",
    "stack_restack_plan",
    "preview_restack",
    "git_show",
    "git_combined_diff",
    "git_file_lineage",
    "git_branches",
    "read_gitwandrc",
    "task_changes",
    "task_file_diff",
    "git_ahead_behind",
    "worktree_hooks_trust",
    "preview_merge",
    "preview_rebase",
    "preview_cherry_pick",
    "git_conflict_check",
    "git_stash_list",
    "git_stash_show",
    "detect_monorepo",
    "git_remote_info",
    "git_autocomplete",
    "git_get_user",
    "path_exists",
    "agent_session_list",
    "git_submodule_list",
    "git_submodule_branches",
    "git_file_log",
    "git_file_log_pickaxe",
    "git_file_log_range",
    "git_file_diff",
    "git_blame",
    "git_list_tags",
    "git_merge_base",
    "git_shortlog",
    "git_author_line_stats",
    "git_branch_top_authors",
    "pr_files",
    "git_branch_merged",
    "git_config_identity",
    "read_commit_template",
    "git_rev_count",
    "git_refs_fingerprint",
    // Forge reads
    "gh_list_prs",
    "gh_pr_count",
    "gh_pr_freshness_signal",
    "gh_list_reviewer_candidates",
    "gh_issue_targets",
    "gh_issue_available",
    "gh_list_labels",
    "gh_issue_templates",
    "gh_list_milestones",
    "gh_list_assignees",
    "gh_branches",
    "gh_pr_detail",
    "gh_pr_diff",
    "gh_pr_checks",
    "gh_pr_comments",
    "gh_pr_issue_comments",
    "gh_issue_detail",
    "gh_issue_comments",
    "gh_pr_attachment_urls",
    "gh_list_issues",
    "gh_pr_reviews",
    "gh_check_annotations",
    "gh_job_log_tail",
    "gh_list_reactions",
    "gh_branch_pr",
    "gh_pr_review_threads",
    "gh_fork_info",
    "az_list_prs",
    "az_pr_count",
    "az_pr_detail",
    "az_pr_diff",
    "az_pr_files",
    "az_reviewer_candidates",
    "az_branches",
    "az_pr_comments",
    "az_pr_checks",
    "az_pr_reviews",
    "az_list_likes",
    "detect_glab",
    "gl_list_mrs",
    "gl_list_issues",
    "gl_mr_count",
    "gl_get_mr",
    "gl_mr_diff_refs",
    "gl_mr_diff",
    "gl_mr_pipelines",
    "gl_mr_annotations",
    "gl_mr_notes",
    "gl_list_reviews",
    "gl_current_user",
    "gl_reviewer_candidates",
    "gl_branches",
    "gl_mr_files",
    "gl_list_reactions",
    "bb_list_prs",
    "bb_list_issues",
    "bb_pr_count",
    "bb_get_pr",
    "bb_pr_diff",
    "bb_pr_comments",
    "bb_list_reviews",
    "bb_pr_files",
    "bb_current_user",
    "bb_reviewer_candidates",
    "bb_branches",
    "bb_pr_ci_checks",
    "bb_pr_annotations",
    "gitea_current_user",
    "gitea_list_prs",
    "gitea_pr_count",
    "gitea_get_pr",
    "gitea_pr_diff",
    "gitea_pr_status",
    "gitea_pr_files",
    "gitea_pr_comments",
    "gitea_list_reviews",
    "gitea_list_issues",
    "gitea_reviewer_candidates",
    "gitea_branches",
];

/// Folders a command takes under another name, as `command.parameter`, or
/// parameters whose type may hold one, and what checks each one instead.
///
/// `path` beside a `RepoDir` needs no entry: it is a file of that folder
/// (`RepoDir::file`) or, for the commands on worktrees, another worktree or
/// the place of a new one, which the command checks itself.
const EXEMPT: &[(&str, &str)] = &[
    // Checked row by row: one closed folder must not fail the others.
    ("gh_my_prs.repos", ROWS),
    ("gh_my_prs.task_repos", ROWS),
    ("workspace_status_all.repos", ROWS),
    ("workspace_fetch_all.repos", ROWS),
    ("workspace_pull_all.repos", ROWS),
    ("workspace_wip_all.repos", ROWS),
    ("workspace_prs_all.repos", ROWS),
    ("workspace_issues_all.repos", ROWS),
    ("repo_open_dialog.start_dir", PICKER),
    ("repo_pick_parent_dialog.start_dir", PICKER),
    ("repo_admit_listed.paths", REGISTRY),
    ("repo_admit_listed.dir", REGISTRY),
    ("repo_admission_check.paths", REGISTRY),
    ("repo_registry_forget.path", REGISTRY),
    ("git_clone.dest", PICKED_PARENT),
    ("gh_fork.parent_dir", PICKED_PARENT),
    (
        "set_git_config.git_path",
        "a program, not a folder: choose_git checks that it is a git",
    ),
    ("mcp_read_config.path", MCP_FILES),
    ("mcp_install_server.config_paths", MCP_FILES),
    ("mcp_uninstall_server.config_paths", MCP_FILES),
    (
        "workspace_write.workspace",
        "only written in the workspace file; its folders are not opened by it",
    ),
    (
        "tray_set_tasks.tasks",
        "only shown in the tray menu, and given back to the page",
    ),
    (
        "gh_pr_create_comment.params",
        "only sent to the forge, as the comment to create",
    ),
    // Beside a `RepoDir`.
    (
        "list_repo_dir.dir",
        "relative: build_repo_dir_listing keeps it in cwd",
    ),
    ("worktree_create.confirmed_dir", CONFIRMED),
    ("snapshot_restore_as_worktree.confirmed_dir", CONFIRMED),
    (
        "snapshot_capture_turn.worktree",
        "only a label in the snapshot's metadata; the capture runs in cwd",
    ),
    ("scratch_worktree_merge_back.scratch_path", SCRATCH),
    ("scratch_worktree_discard.scratch_path", SCRATCH),
    (
        "git_worktree_repair.paths",
        "has_worktree: the .git file of each leads into this repository's worktrees/",
    ),
];
const ROWS: &str = "each row is a RepoDir of its own, refused in its own answer";
const PICKER: &str = "only where a native picker starts; what the user picks is opened";
const REGISTRY: &str = "the registry itself: it opens nothing without a native answer";
const PICKED_PARENT: &str = "a new folder in a parent picked natively: clone_destination";
const MCP_FILES: &str = "only the known configuration files of the MCP clients";

const CONFIRMED: &str = "compared with the folder the worktree gets, never used as one";
const SCRATCH: &str = "validate_scratch_path: a registered scratch worktree of the repository";

/// The other types a parameter may have, with why each holds no folder. A
/// new struct is read before it is added; one that holds a folder is not: its
/// parameter goes in `EXEMPT`.
const TYPES: &[(&str, &str)] = &[
    // Tauri's own handles, which the page does not fill.
    ("AppHandle", "the app"),
    ("Page", "the calling page"),
    ("WebviewWindow", "the calling window"),
    ("Channel", "where the answers go: only an id comes in"),
    // `apps/desktop/src-tauri/src`.
    ("CreateIssueInput", "its repo is a forge's owner/repo"),
    ("GitwandIssueInput", "a title and a body"),
    ("MergedParentHint", "a branch, a PR number and commits"),
    ("PreviewedRestack", "commits"),
    ("RemoveOptions", "a snapshot id and the user's answers"),
    ("SecretsScanConfig", "patterns, and globs of files to skip"),
    ("SnapshotSession", "the ids of an agent's session"),
    ("SourceArg", "a branch or a PR number"),
    ("TrayLabels", "texts of the tray menu"),
];

/// Types that hold nothing but what their parameter's name says.
const PLAIN: &[&str] = &[
    "Option", "Vec", "String", "bool", "f64", "i32", "i64", "u16", "u32", "u64", "usize",
];

/// The types whose extraction is the check.
const CHECKED_TYPES: [&str; 2] = ["RepoDir", "RepoOrWorkspaceDir"];

// ─── The scanner ──────────────────────────────────────────────

#[derive(Debug, PartialEq)]
struct Command {
    /// `#[tauri::command(async)]` counts: its arguments, so the check too, are
    /// read off the main thread like those of an `async fn`.
    off_main_thread: bool,
    /// Name and type, without spaces.
    params: Vec<(String, String)>,
}

impl Command {
    fn checked(&self) -> bool {
        self.params.iter().any(|(_, t)| is_checked(t))
    }
}

fn is_checked(ty: &str) -> bool {
    CHECKED_TYPES.contains(&ty.rsplit("::").next().unwrap_or(ty))
}

/// Whether a parameter of this name may hold a folder.
fn names_a_folder(name: &str) -> bool {
    [
        "cwd",
        "dir",
        "folder",
        "repo",
        "root",
        "dest",
        "worktree",
        "checkout",
        "workspace",
        "project",
    ]
    .iter()
    .any(|part| name.contains(part))
        || name.split('_').any(|word| matches!(word, "path" | "paths"))
}

/// A yes or no, or a number: never a folder, whatever its name.
fn is_scalar(ty: &str) -> bool {
    let inner = ty
        .strip_prefix("Option<")
        .and_then(|t| t.strip_suffix('>'))
        .unwrap_or(ty);
    PLAIN.contains(&inner) && !matches!(inner, "Option" | "Vec" | "String")
}

/// Whether a parameter of this type may hold a folder nobody would see:
/// `PathBuf`, any JSON, a raw request, a struct not in `TYPES`.
fn may_hide_a_folder(ty: &str) -> bool {
    let known = |t: &str| {
        let name = t.rsplit("::").next().unwrap_or(t);
        PLAIN.contains(&name) || TYPES.iter().any(|(listed, _)| *listed == name)
    };
    // What a channel sends is no input.
    let outer = ty.split('<').next().unwrap_or(ty);
    if outer.rsplit("::").next() == Some("Channel") {
        return false;
    }
    !ty.split(['<', '>', ','])
        .filter(|t| !t.is_empty())
        .all(known)
}

/// `src` with comments removed and literals emptied, so that what is left is
/// code.
fn code_of(src: &str) -> String {
    let s: Vec<char> = src.chars().collect();
    let at = |i: usize| s.get(i).copied().unwrap_or('\0');
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    while i < s.len() {
        let starts_word = i == 0 || !is_word(s[i - 1]);
        // `r"…"`, `r#"…"#`, `br"…"`.
        if starts_word && (at(i) == 'r' || (at(i) == 'b' && at(i + 1) == 'r')) {
            let open = i + if at(i) == 'b' { 2 } else { 1 };
            let hashes = s[open..].iter().take_while(|c| **c == '#').count();
            if at(open + hashes) == '"' {
                i = open + hashes + 1;
                while i < s.len() && !(s[i] == '"' && (1..=hashes).all(|h| at(i + h) == '#')) {
                    i += 1;
                }
                i += 1 + hashes;
                out.push_str("\"\"");
                continue;
            }
        }
        match (s[i], at(i + 1)) {
            ('/', '/') => {
                while i < s.len() && s[i] != '\n' {
                    i += 1;
                }
            }
            ('/', '*') => {
                let mut depth = 0;
                while i < s.len() {
                    match (s[i], at(i + 1)) {
                        ('/', '*') => depth += 1,
                        ('*', '/') => depth -= 1,
                        _ => {
                            i += 1;
                            continue;
                        }
                    }
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                }
                out.push(' ');
            }
            ('"', _) => {
                i += 1;
                while i < s.len() && s[i] != '"' {
                    i += if s[i] == '\\' { 2 } else { 1 };
                }
                i += 1;
                out.push_str("\"\"");
            }
            // A character, not a lifetime: `'x'`, `'\n'`, `'\u{1F600}'`.
            ('\'', next) if next == '\\' || at(i + 2) == '\'' => {
                i += if next == '\\' { 3 } else { 2 };
                while i < s.len() && s[i] != '\'' {
                    i += 1;
                }
                i += 1;
                out.push_str("' '");
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// Splits what follows an opening bracket at the one that closes it.
fn until_closed(s: &str) -> (&str, &str) {
    let mut depth = 1;
    for (i, c) in s.char_indices() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return (&s[..i], &s[i + 1..]);
        }
    }
    panic!("a bracket is never closed: {}", s.get(..80).unwrap_or(s));
}

/// `s` without the attributes it starts with.
fn after_attributes(s: &str) -> &str {
    let mut s = s.trim_start();
    while let Some(rest) = s.strip_prefix("#[") {
        s = until_closed(rest).1.trim_start();
    }
    s
}

/// The parts of a list, cut at the commas that are in no bracket.
fn items(list: &str) -> Vec<&str> {
    let (mut parts, mut depth, mut from, mut before) = (Vec::new(), 0, 0, ' ');
    for (i, c) in list.char_indices() {
        match c {
            '(' | '[' | '{' | '<' => depth += 1,
            '>' if before == '-' => {}
            ')' | ']' | '}' | '>' => depth -= 1,
            ',' if depth == 0 => {
                parts.push(&list[from..i]);
                from = i + 1;
            }
            _ => {}
        }
        before = c;
    }
    parts.push(&list[from..]);
    parts.retain(|p| !p.trim().is_empty());
    parts
}

/// The commands `generate_handler!` registers, by the name the page calls.
fn registered(lib: &str) -> Vec<String> {
    let code = code_of(lib);
    let (_, rest) = code
        .split_once("generate_handler![")
        .expect("no generate_handler! in this source");
    items(until_closed(rest).0)
        .into_iter()
        .map(|entry| {
            let path = after_attributes(entry).trim();
            path.rsplit("::").next().unwrap_or(path).trim().to_string()
        })
        .collect()
}

/// Every `#[tauri::command]` function of a source. A name comes twice when a
/// platform has a version of its own.
fn commands_of(src: &str) -> Vec<(String, Command)> {
    let code = code_of(src);
    let mut found = Vec::new();
    let mut rest = code.as_str();
    while let Some((_, after)) = rest.split_once("#[tauri::command") {
        let (args, after) = until_closed(after);
        rest = after;
        let (head, signature) = after_attributes(after)
            .split_once("fn ")
            .expect("no function after #[tauri::command]");
        // A generic parameter may hold brackets of its own (`F: Fn(A)`).
        let name_end = signature.find(['(', '<']).expect("no parameter list");
        let (name, mut list) = signature.split_at(name_end);
        if list.starts_with('<') {
            let (mut depth, mut end, mut before) = (0, 0, ' ');
            for (i, c) in list.char_indices() {
                match c {
                    '<' => depth += 1,
                    '>' if before != '-' => depth -= 1,
                    _ => {}
                }
                before = c;
                if depth == 0 {
                    end = i + 1;
                    break;
                }
            }
            list = list[end..].trim_start();
        }
        let list = until_closed(list.strip_prefix('(').expect("no parameter list")).0;
        let params = items(list)
            .into_iter()
            .map(|param| {
                let (name, ty) = after_attributes(param)
                    .split_once(':')
                    .expect("a parameter without a type");
                let name = name.trim();
                let name = name.strip_prefix("mut ").unwrap_or(name).trim();
                let ty = ty.split_whitespace().collect();
                (name.to_string(), ty)
            })
            .collect();
        let off_main_thread = head.split_whitespace().any(|word| word == "async")
            || args
                .split(|c: char| !c.is_alphanumeric())
                .any(|word| word == "async");
        found.push((
            name.trim().to_string(),
            Command {
                off_main_thread,
                params,
            },
        ));
    }
    found
}

type Commands = BTreeMap<String, Vec<Command>>;

/// What is wrong with the registered commands, given the two lists.
fn problems(
    names: &[String],
    defined: &Commands,
    pending: &[&str],
    exempt: &[(&str, &str)],
) -> Vec<String> {
    let mut wrong = Vec::new();
    let mut used = Vec::new();
    for name in names {
        let Some(versions) = defined.get(name) else {
            wrong.push(format!(
                "{name}: registered, but its function was not found"
            ));
            continue;
        };
        for command in versions {
            let unchecked = || command.params.iter().filter(|(_, ty)| !is_checked(ty));
            if command.checked() && !command.off_main_thread {
                wrong.push(format!(
                    "{name}: its folder is checked on the main thread; make it async"
                ));
            }
            let page = command.params.iter().position(|(_, ty)| {
                ty.rsplit("::").next() == Some("Page") // src/page.rs
            });
            if page.is_some_and(|at| at > 0) {
                wrong.push(format!(
                    "{name}: its Page comes first, before an argument that takes time"
                ));
            }
            let mut explained = |param: &str| {
                let key = format!("{name}.{param}");
                let listed = exempt.iter().any(|(listed, _)| *listed == key);
                used.push(key);
                listed
            };
            let plain_cwd = unchecked().any(|(param, _)| param == "cwd");
            if plain_cwd == pending.contains(&name.as_str()) {
                for (param, ty) in unchecked().filter(|(_, ty)| may_hide_a_folder(ty)) {
                    if !explained(param) {
                        wrong.push(format!(
                            "{name}.{param}: a {ty} may hold a folder; list it in TYPES if it \
                             cannot, or say in EXEMPT what checks it"
                        ));
                    }
                }
            }
            match (plain_cwd, pending.contains(&name.as_str())) {
                (true, true) => continue,
                (true, false) => {
                    wrong.push(format!("{name}: takes any folder; declare `cwd: RepoDir`"));
                    continue;
                }
                (false, true) => wrong.push(format!(
                    "{name}: in PENDING, but takes no plain cwd any more; remove it"
                )),
                (false, false) => {}
            }
            let named = |(param, ty): &&(String, String)| {
                names_a_folder(param)
                    && !is_scalar(ty)
                    && !may_hide_a_folder(ty)
                    && !(command.checked() && param == "path")
            };
            for (param, _) in unchecked().filter(named) {
                if !explained(param) {
                    wrong.push(format!(
                        "{name}.{param}: may be a folder; take a RepoDir, or say in EXEMPT what \
                         checks it"
                    ));
                }
            }
        }
    }
    for name in pending {
        if !names.iter().any(|known| known == name) {
            wrong.push(format!("{name}: in PENDING, but no such command"));
        }
    }
    for (key, reason) in exempt {
        if !used.iter().any(|known| known == key) {
            wrong.push(format!("{key}: in EXEMPT, but nothing needs it any more"));
        }
        if reason.split_whitespace().count() < 5 {
            wrong.push(format!("{key}: say in EXEMPT what checks this folder"));
        }
    }
    wrong
}

// ─── The guard ────────────────────────────────────────────────

fn read_sources(dir: &Path, defined: &mut Commands) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            read_sources(&path, defined);
        } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with(file_name()) {
            for (name, command) in commands_of(&std::fs::read_to_string(&path).unwrap()) {
                defined.entry(name).or_default().push(command);
            }
        }
    }
}

/// This file: its sample sources are no commands.
fn file_name() -> &'static str {
    "ipc_guard_tests.rs"
}

#[test]
fn no_command_takes_a_folder_without_the_check() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let names = registered(&std::fs::read_to_string(src.join("lib.rs")).unwrap());
    // A scan that stops matching must not pass for a clean one.
    assert!(names.len() >= 380, "only {} commands found", names.len());
    let mut defined = Commands::new();
    read_sources(&src, &mut defined);
    let mut wrong = problems(&names, &defined, PENDING, EXEMPT);
    for (ty, _) in TYPES {
        let is_it = |t: &str| t.split(['<', '>', ',', ':']).any(|part| part == *ty);
        let mut params = names.iter().flat_map(|name| &defined[name]);
        if !params.any(|c| c.params.iter().any(|(_, t)| is_it(t))) {
            wrong.push(format!("{ty}: in TYPES, but no command takes it any more"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

// ─── The scanner's own tests ──────────────────────────────────

fn one(src: &str) -> (String, Command) {
    let mut found = commands_of(src);
    assert_eq!(found.len(), 1, "{found:?}");
    found.remove(0)
}

/// What is wrong with a source whose every command is registered.
fn problems_in(src: &str, pending: &[&str], exempt: &[(&str, &str)]) -> Vec<String> {
    let mut defined = Commands::new();
    for (name, command) in commands_of(src) {
        defined.entry(name).or_default().push(command);
    }
    let names: Vec<String> = defined.keys().cloned().collect();
    problems(&names, &defined, pending, exempt)
}

#[test]
fn a_signature_is_read_whatever_its_layout() {
    let (name, command) = one(r##"
        /// Doc, with a ( and a "quote.
        #[tauri::command(rename_all = "snake_case")]
        #[allow(clippy::too_many_arguments)]
        pub(crate) async fn many<R: Runtime, F: Fn(u8) -> u8>(
            window: tauri::WebviewWindow<R>, // , cwd: String
            mut cwd: String,
            #[allow(unused)] rows: Option<Vec<(String, u8)>>,
            /* paths: Vec<String>, */
            on_event: Channel<HashMap<String, u8>>,
        ) -> Result<String, String> { Ok("fn x(".into()) }
    "##);
    assert_eq!(name, "many");
    assert!(command.off_main_thread);
    let want = [
        ("window", "tauri::WebviewWindow<R>"),
        ("cwd", "String"),
        ("rows", "Option<Vec<(String,u8)>>"),
        ("on_event", "Channel<HashMap<String,u8>>"),
    ];
    assert_eq!(command.params, want.map(|(n, t)| (n.into(), t.into())));
}

#[test]
fn a_command_in_a_comment_or_a_string_is_none() {
    let src = r##"
        // #[tauri::command]
        // fn a(cwd: String) {}
        /* #[tauri::command] /* nested */ fn b(cwd: String) {} */
        const S: &str = "#[tauri::command] fn c(cwd: String) {}";
        const R: &str = r#"" #[tauri::command] fn d(cwd: String) {}"#;
        const Q: [char; 3] = ['"', '\'', '\u{22}'];
        fn e<'a>(cwd: &'a str) {}
        #[tauri::command]
        fn real() {}
    "##;
    assert_eq!(one(src).0, "real");
}

#[test]
fn registered_names_skip_comments_and_attributes() {
    let lib = "/// generate_handler![no]\n.invoke_handler(tauri::generate_handler![\n\
               commands::a::one,\n// commands::a::gone,\n\
               #[cfg(all(unix, test))]\ncommands::b::two,\nthree\n])";
    assert_eq!(registered(lib), ["one", "two", "three"]);
}

#[test]
fn a_plain_cwd_must_be_pending_and_a_pending_one_plain() {
    let plain = "#[tauri::command] async fn a(mut cwd: String, path: String) {}";
    let checked =
        "#[tauri::command] async fn a(cwd: crate::repo_registry::RepoDir, path: String) {}";
    assert!(problems_in(plain, &[], &[])[0].contains("takes any folder"));
    assert!(problems_in(plain, &["a"], &[]).is_empty());
    assert!(problems_in(checked, &[], &[]).is_empty());
    assert!(problems_in(checked, &["a"], &[])[0].contains("remove it"));
    assert!(problems_in(checked, &["b"], &[])[0].contains("no such command"));
    // Neither an optional folder nor a borrowed one passes for a checked one.
    for ty in ["Option<String>", "PathBuf", "Option<RepoDir>"] {
        let src = format!("#[tauri::command] async fn a(cwd: {ty}) {{}}");
        assert_eq!(problems_in(&src, &[], &[]).len(), 1, "{ty}");
    }
}

#[test]
fn a_folder_under_another_name_needs_a_reason() {
    for param in [
        "dest: String",
        "parent_dir: Option<String>",
        "folder: String",
        "task_repos: Vec<String>",
        "repo_root: String",
        "path: String",
        "config_paths: Option<Vec<String>>",
        "repos: Vec<WorkspaceRepo>",
    ] {
        let src = format!("#[tauri::command] async fn a({param}) {{}}");
        let key = format!("a.{}", param.split(':').next().unwrap());
        let why = "one of the folders the user picked";
        assert_eq!(problems_in(&src, &[], &[]).len(), 1, "{param}");
        assert!(problems_in(&src, &[], &[(&key, why)]).is_empty(), "{param}");
        assert!(problems_in(&src, &[], &[(&key, "checked")])[0].contains("say in EXEMPT"));
    }
    for param in ["name: String", "path: RepoOrWorkspaceDir", "in_root: bool"] {
        let src = format!("#[tauri::command] async fn a({param}) {{}}");
        assert!(problems_in(&src, &[], &[]).is_empty(), "{param}");
        let stale = problems_in(
            &src,
            &[],
            &[("a.path", "one of the folders the user picked")],
        );
        assert!(stale[0].contains("nothing needs it"), "{param}");
    }
}

#[test]
fn a_second_folder_beside_a_checked_one_needs_a_reason() {
    for param in [
        "worktree: String",
        "checkout_dir: String",
        "workspace: String",
        "project: Option<String>",
        "scratch_path: String",
        "paths: Vec<String>",
    ] {
        let src = format!("#[tauri::command] async fn a(cwd: RepoDir, {param}) {{}}");
        let key = format!("a.{}", param.split(':').next().unwrap());
        assert_eq!(problems_in(&src, &[], &[]).len(), 1, "{param}");
        let exempt = [(&*key, "one of the folders the user picked")];
        assert!(problems_in(&src, &[], &exempt).is_empty(), "{param}");
    }
    for param in ["path: String", "worktrees: usize", "checkout: bool"] {
        let src = format!("#[tauri::command] async fn a(cwd: RepoDir, {param}) {{}}");
        assert!(problems_in(&src, &[], &[]).is_empty(), "{param}");
    }
}

#[test]
fn a_type_that_may_hold_a_folder_needs_a_reason() {
    for ty in [
        "PathBuf",
        "Option<std::path::PathBuf>",
        "serde_json::Value",
        "tauri::ipc::Request<'_>",
        "Vec<TrayTask>",
        "crate::types::NewInput",
        "HashMap<String, String>",
    ] {
        for before in ["", "cwd: RepoDir, ", "cwd: String, "] {
            let src = format!("#[tauri::command] async fn a({before}item: {ty}) {{}}");
            let pending: &[&str] = if before.contains("String") {
                &["a"]
            } else {
                &[]
            };
            let wrong = problems_in(&src, pending, &[]);
            assert_eq!(wrong.len(), 1, "{before}{ty}: {wrong:?}");
            assert!(wrong[0].contains("a.item"), "{ty}: {wrong:?}");
            let exempt = [("a.item", "one of the folders the user picked")];
            assert!(problems_in(&src, pending, &exempt).is_empty(), "{ty}");
        }
    }
    for ty in [
        "Option<Vec<String>>",
        "Option<u64>",
        "tauri::ipc::Channel<HashMap<String, Value>>",
        "tauri::WebviewWindow",
        "crate::worktree::remove::RemoveOptions",
    ] {
        let src = format!("#[tauri::command] async fn a(item: {ty}) {{}}");
        assert!(problems_in(&src, &[], &[]).is_empty(), "{ty}");
    }
}

#[test]
fn the_check_never_runs_on_the_main_thread() {
    let on_main = "#[tauri::command] fn a(cwd: RepoDir) {}";
    assert!(problems_in(on_main, &[], &[])[0].contains("main thread"));
    for off in [
        "#[tauri::command] async fn a(cwd: RepoDir) {}",
        "#[tauri::command(async)] fn a(cwd: RepoDir) {}",
    ] {
        assert!(problems_in(off, &[], &[]).is_empty(), "{off}");
    }
}

#[test]
fn the_page_is_read_before_the_folder() {
    let first = "#[tauri::command] async fn a(page: crate::page::Page, cwd: RepoDir) {}";
    let last = "#[tauri::command] async fn a(cwd: RepoDir, page: Page) {}";
    assert!(problems_in(first, &[], &[]).is_empty());
    assert!(problems_in(last, &[], &[])[0].contains("comes first"));
}

#[test]
fn a_registered_command_without_a_function_is_a_problem() {
    let wrong = problems(&["gone".to_string()], &Commands::new(), &[], &[]);
    assert!(wrong[0].contains("was not found"));
}
