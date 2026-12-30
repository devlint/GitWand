# v4 — IPC scoping and the breaking removals (design)

Date: 2026-12-22. Branch: `v4` (read at `fa48edbe`). Status: **slices S2 (D1 to D9) and
S5 are built** (`v4-ipc-registry`, then `v4-ipc-every-command`, not merged); what differs is in "As
built (S2)" and "As built (S5)" below. The native questions for MCP servers and quitting, from the
decisions of 2026-12-23, are built too (`v4-native-questions`, not merged). From S1, only `list_repo_tree` (D14) is gone. S3 is built (`v4-ipc-manifest`, 2026-12-30): "As built (S3)". S4 is not
started. Decisions 1 to 4 taken by the maintainer on 2026-12-22 (see the end); the rest of what is
not built is still the author's draft.

Source: `ROADMAP.md`, v4.0.0, **Security, structural** ("an XSS in the webview still drives
every IPC command: scope commands per window/capability, and give `read_file`/`write_file` a
registry of repositories the user opened rather than the `.git`-ancestor check (a dotfiles repo
at `$HOME` passes it)") and **Remove (breaking)** (`explainOnly`, the "default to GitHub" forge
fallback, `list_repo_tree`). Defensive hardening of our own app; weaknesses are described at the
level needed to fix them.

## As built (S2)

Plan and rulings: `docs/superpowers/plans/2026-12-22-v4-ipc-repo-registry.md`. Where this section and
the design below disagree, this section describes the code.

**The registry and Settings**
- `repo_registry_list` returns `{ repos, setAside }` and no `missing`: one disk that does not answer
  would hold up the whole list. Each row is checked on its own by `repo_admission_check`, 6 at a time,
  10 s each. `setAside` says where a damaged list was moved.
- One row per path in Settings, also when the folder was opened both as a repository and for its
  workspace file; Forget removes both.
- The list is in the **Git** tab of Settings, not beside the AI endpoints: it is about repositories and
  shows with AI off.
- `repo_admission_check(paths, without?)` is added. Most git commands do not refuse yet, so the
  interface asks for a folder's state (`admitted`, `not-opened`, `not-a-repository`, `missing`) rather
  than wait for an error. `without` answers as if one entry had been forgotten, and names the entry
  that still covers the folder.
- **No load on a failed check.** A check that fails or takes more than 10 s is made once more, then the
  folder is "no answer": it is not loaded, and the user tries again by hand.
- Forget asks first when a folder it closes holds unsaved work. Terminals and agents already running go on.

**Admission**
- A home-level root does not cover the repositories below it. "Home-level" also holds for a linked
  worktree placed on the home folder.
- A place this repository lists as a worktree counts only while its `.git` leads back here.
- A linked worktree is also matched through the opened repository's own git folder (submodules, a
  `.git` file naming a git folder inside the repository, or one whose `core.worktree` points back).
  With `git init --separate-git-dir` and no `core.worktree`, a worktree outside the repository's folder
  cannot be told from a forged one: its creation is refused with a message.
- A folder inside an opened repository is refused when git may take it, or one between it and the root,
  for another repository: tracked files that look like a git folder, or a `.git` that leads elsewhere.
- `RepoDir` holds two spellings: `as_str()` (canonical, no `\\?\`) and `given()` (what the page sent).

**The native windows**
- The migration asks several numbered questions when the list is long (12 lines each), all in one call;
  the answer is recorded once. Each listed folder has 5 s to answer, all at the same time; one that
  does not is in no question, is returned in `noAnswer` and is never added late. What is registered is checked again against what
  the question showed.
- `repo_open_dialog` takes a `purpose`: `repo` or `scope` (registers nothing).
- A new clone, fork or worktree is also refused in a git folder and in the home folder's `.config`.
  A worktree may still go anywhere else, after the question of 3.15.5; a native picker for its parent
  is left.
- The workspace-file question and its panel were removed with S5.

**Enforcement, wider than D7**
- Also on `RepoDir`: `shell_exec`, `git_exec` (restricted to `git/exec_allowed.json`), `git_diff`,
  `git_log`, `git_interactive_rebase`, tag push, remote tag and branch deletion, the hook commands,
  `git_add_to_gitignore`, `agent_session_launch`, `worktree_stop_processes`, `worktree_hooks_trust_set`
  and the task records. `workspace_*_all` and `gh_my_prs` check each folder and answer per row.
- **A run checks its folder again at each turn**: the next process of a Codex or Vibe run is a new start.

**Limits, besides the terminal**
- The configuration files `mcp_detect_configs` returns take an MCP server only after a native question
  that shows its command (`docs/superpowers/plans/2026-12-23-v4-native-questions.md`). But `write_file`,
  which the editor uses, can write `.mcp.json`, `.cursor/mcp.json` or `.claude/settings.json` in an opened
  repository, a home-level or dotfiles one included, without a question. The program they name runs,
  outside GitWand, the next time that tool starts there.
- Removing an MCP server does not ask. A page that removes one, then adds another of the same name, gets
  a question that shows the new command but does not say "replaces".
- In a home-level repository the raw file commands accept only tracked files, but `git add` makes a
  file tracked: `git add`, then a read, gets round the rule.
- With `protocol.file.allow=always`, or git before 2.38.1, a `.gitmodules` the page edited can make a
  submodule update copy a local repository.
- A nested repository whose own `.git/config` includes another file: that file is not followed.
- `set_git_config` takes only the full path of an existing file named `git` (or `git.exe`) that
  answers `--version` as git within 5 s; anything else falls back to the default git, in words. An
  executable the page could have placed under that name would pass: the rest is S4.

## As built (S3)

- **No list shared by `build.rs` and `lib.rs`, and no `allow-<command>` entries.** Tauri takes any file
  under `src-tauri/permissions/` as the app's manifest, so one `[[permission]]` per domain with its
  `commands.allow` is enough: 11 files instead of some 800 generated entries, and `build.rs` is unchanged.
  In a capability an app permission is spelled bare (`"repository"`). Permissions are resolved when
  GitWand is compiled, not when it starts.
- `scripts/ipc-permissions.mjs` writes the files from `map/domains.mjs`. It is not part of
  `pnpm app-map`, which a feature branch does not run. `appMap.test.ts` fails when a file is out of date.
- `the_page_may_call_what_the_permissions_list_only` (`ipc_guard_tests.rs`) reads the permissions
  compiled into the app: all 399 commands for the main window; none for another window or a remote page.
- **The shell plugin is removed, not only its permission.** Its script catches every click on a
  `target="_blank"` link and cancels it before asking to open: without the permission those links would
  do nothing. `bootstrap.ts` already opens them through `open_url`, now with Cmd, Ctrl or Shift held too.
- Also gone: `dialog:allow-open` and `allow-save`, the three of `global-shortcut`, and
  `notification:default` (three of its 16 commands are used, each named). `core:default` stays.
- Owed: the installed app on macOS, Windows and Linux (links, update, notifications, clipboard, menus).

## As built (S5)

Plan and rulings: `docs/superpowers/plans/2026-12-23-v4-ipc-every-command.md`.

- Every command that takes a folder takes a `RepoDir`. `ipc_guard_tests.rs` refuses a new one that does
  not; its `EXEMPT` list names each folder taken another way and what checks it.
- In the dev-server, one gate (`devRepoGate.mjs`) checks `cwd` before any route; `repoGate.test.ts`
  asks for any other folder to be in `EXEMPT_FOLDERS`.
- A command that starts something the page owns takes a `Page` first, so that a reload during its start
  leaves nothing running without a tab. The dev-server has no equivalent.
- A remote sent by the page is a name `git remote` lists.
- A refused `.gitwandrc` is said when a worktree is created and before it is removed.

**Accepted limits**
- A terminal in an opened folder is not confined to it.
- In a home-level repository, `git add` followed by a read.
- `git_clone` accepts a local path: a repository of this machine that was never opened can be cloned into
  a folder the user picks in a native window.
- `git worktree repair` when the other repository is temporarily away (unplugged disk): it cannot be told
  from a main repository that moved, so its worktree may be taken over. `git worktree repair` run in the
  other repository gives it back.
- `git_fetch` without a remote, `git_push` and `git_push_branch` follow the addresses of git's own
  configuration: they come from git, not from the page.
- The check of a folder holds a runtime worker while its disk does not answer. Trial owed with a network
  disk that is cut.
- A Bot's run adopted after a reload loses its origin and is not counted in the Bot's daily limit.
- The status reads the push address through libgit2, which does not read `GIT_CONFIG_GLOBAL` nor
  `GIT_CONFIG_COUNT`. The push itself asks git and still stops.

## Why

Measured on `v4` (script over `#[tauri::command]` and `generate_handler!` in `src-tauri/src/lib.rs`):

- **380 commands are registered.** `capabilities/default.json` lists plugin permissions only, and
  `build.rs` is a bare `tauri_build::build()`: there is no app ACL manifest. In Tauri 2.12.5
  (`Cargo.lock`), `webview/mod.rs` checks the ACL only when the command is a plugin's, when the
  app has a manifest (`has_app_acl_manifest`), or when the origin is not local. So today every
  app command is callable by any script running in the local page; remote origins are already
  refused. The capability file bounds nothing of ours.
- **318 of the 380 take a filesystem location from the webview**: 300 a `cwd`, 3 a `task_path`
  (`run_start`, `run_actions_list`, `run_bots_list`), 6 a `repos` list (`workspace_*_all`), 4 a
  bare `path` (`list_dir`, `mcp_read_config`, `workspace_read`, `workspace_write`), 2
  `config_paths` (`mcp_install_server`, `mcp_uninstall_server`), 2 a destination (`git_clone`
  `dest`, `gh_fork` `parent_dir`), 1 an executable (`set_git_config` `git_path`). 62 take none.
- **What guards them.** `safe_repo_path` (`git/cmd.rs`, not `lib.rs` as AGENTS.md says) keeps a
  relative path inside `cwd`; it says nothing about `cwd` itself. 75 call sites in 17 command
  modules use it or `safe_repo_dir`. `require_git_worktree` (same file) is called by exactly two
  commands, `read_file` and `write_file`, and its own comment says it is "not a hard boundary: a
  home directory that is itself a dotfiles repo passes". Every git command passes `cwd` to
  `current_dir` unchecked.
- **The backend never learns that the user chose a folder.** `pickFolder` (`utils/backend.ts`,
  `tauriOpenFolder`) invokes `plugin:dialog|open` from the webview and gets the path back as a
  string; restored tabs come from `localStorage` (`gitwand-open-tabs` in `useRepoTabs.ts`,
  `gitwand-folder-history` in `useFolderHistory.ts`). A path the user picked and a path a script
  made up are indistinguishable to Rust. There is no CLI argument, no deep link, no
  single-instance plugin and no drag-and-drop handler today (`main.rs`, `lib.rs` `run()`,
  `tauri.conf.json`): the dialog and `localStorage` are the only entries.
- **Some commands ignore the path model altogether**: `write_gitwandrc(cwd, …)` writes with no
  guard on `cwd`; `workspace_write(path, …)` creates directories and writes
  `.gitwand-workspace.json` anywhere; `mcp_install_server` writes JSON to any `config_paths`;
  `open_in_editor(cwd, path, editor)` joins `path` without `safe_repo_path` and runs the binary
  named by `editor`; `set_git_config` replaces the binary every git call runs.

The three removals are the roadmap's breaking clean-ups; v4.0 is the major that may break.

## Goals

1. A **registry of opened repositories owned by the backend**: only a native surface the webview
   can neither draw nor answer adds to it.
2. `read_file` / `write_file` and the other raw file commands admit a `cwd` only through that
   registry. `require_git_worktree` is deleted.
3. One typed argument (`RepoDir`) that makes the check impossible to forget, applied in v4.0 to
   every command that writes outside git or starts a process, then to all the others.
4. An **app ACL manifest**: app commands become deny-by-default and the capability file becomes
   the reviewed list of what the window may call. Plugin permissions nobody uses are dropped.
5. `explainOnly`, the GitHub fallback and `list_repo_tree` are gone, with their consumers fixed.

## Non-goals

- Splitting `commands/ops.rs` or renaming commands by domain (roadmap "Commands filed by
  domain", another spec). This spec only asks to be sequenced with it (slice S5).
- Guardrails for agents (what an agent may do in its worktree): another spec.
- Structured errors for every command (roadmap item). One stable refusal is defined here (D8).
- A sandbox for the terminal. See "What this does not close".
- Trust in a repository's own git config (`core.fsmonitor`, hooks): git's `safe.directory` problem.

## Anti-goals

- No registry the webview can write: no `repo_register(path)` command, no seeding from
  `localStorage` without a native answer.
- No prompt per action. One native answer per repository, once.
- No silent drop: a tab or task whose folder is not in the registry stays visible, says why, and
  offers Open. Never an empty list standing for a refusal.
- No second path validator. `safe_repo_path` stays the only one for paths inside a root.
- No git process started in a folder before it is admitted (admission reads files only, D4).

## What this does not close (stated once, plainly)

`terminal_open(cwd, shell, …)` plus `terminal_write`, and `run_start(task_path, agent, prompt, …)`,
execute code by design: they are the product. After this spec they start only in an admitted
folder, but a shell is not confined to its `cwd`. **A script that runs in the webview can still
reach the user's shell.** The registry therefore does not turn an XSS into a harmless event; it
(a) stops everything short of full script execution (a crafted path in stored state, in a
workspace file, in a future deep link; a mistake in our own code), (b) removes every execution
and write primitive that is not the terminal, so the terminal is the one surface left to reason
about, and (c) makes the boundary a fact the backend holds. The first line stays the CSP
(`script-src 'self' 'wasm-unsafe-eval'`, `tauri.conf.json`) and `useSafeHtml`.

## Approaches considered

**A. Tauri capabilities and scopes alone.** Add `AppManifest::commands(…)`, list permissions,
express repositories as a command scope. Rejected as the whole answer: there is one window
(`"windows": ["main"]`, no `WebviewWindowBuilder` in `src-tauri/src`, no `<iframe>` in `src/`),
so legitimate code and an injected script hold the same capability; and scopes are static data
from capability files (`RuntimeAuthority::add_capability` adds at runtime, no removal API found
in 2.12.5), not a list the user edits. Capabilities answer "which commands", not "which folder".

**B. Tauri's isolation pattern** (`app.security.pattern`, `tauri-utils` `config.rs`): every IPC
message passes through a sandboxed frame we own. Rejected: that frame sees the same messages
whether our code or an injected script sent them, so it can validate shape, not origin of
intent; it adds a hop to `terminal_write` and to channels (cost not measured; to verify in a
spike if ever reconsidered).

**C. Backend registry + typed argument + app manifest** (recommended). The folder boundary is
backend state written by native dialogs (precedents: `ask_open_endpoint` in `ai_http.rs`, "a
native dialog, which the webview can neither draw nor answer"; `hook-trust.json` in
`worktree_trust.rs`, kept "outside any repository"). The command boundary is the app manifest.
A does the second half of C; it is kept for that.

## Design

### What exists and is reused

- `safe_repo_path`, `safe_repo_dir` (`git/cmd.rs`): unchanged, still the only validator inside a root.
- `ask_open_endpoint` / `open_endpoint_prompt` (`commands/ai_http.rs`): the pattern for a native
  question with its five translations in Rust, attached to the calling `WebviewWindow`.
- `load_store` / `save_store` (`commands/worktree_trust.rs`): atomic JSON store under
  `{data_local_dir}/gitwand/`.
- `ai_allowed_endpoints` / `ai_revoke_endpoint`: the pattern for "listed and revoked in Settings".
- `tauri_plugin_dialog::DialogExt` (2.7.1): `blocking_pick_folder`, `set_directory`, `set_parent`.
- `map/domains.mjs` + `appMap.test.ts`, `commandRegistry.ts` + its test: the guards new lists hook into.
- dev-server: `requireGitWorktree`, `safeRepoPath`, `rejectCrossOrigin`, `ALLOWED_ORIGINS`.

### Decisions

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

**D1 — The registry.** `{data_local_dir}/gitwand/opened-repos.json`, loaded once into a process
global (like `GIT_BINARY`), written atomically. An entry: `path` (canonical), `kind` (`repo` |
`workspace-dir`), `broad` (D6), `via` (`dialog` | `clone` | `migration` | `workspace-file`),
`added_at`. A `repo` entry is the **main worktree root**, in the canonical form of the one key helper `2026-12-22-v4-commit-identity-design.md` D6 defines (canonicalized, then `record_key`), so the registry, the identity override and the worktrees view agree on what "the same repository" is; that spec's `repo_identity_key` takes its main root from `admit` once this registry exists. Entries are grants on a path, not on an
inode: a moved repository is opened again; a missing path (unplugged volume) stays listed, shown
unavailable, never dropped.

**D2 — Who writes it.** Only these, all in Rust:

| Entry point today | Writer after |
|---|---|
| Folder picker (`pickFolder`) | `repo_open_dialog`: Rust shows the native picker, registers the pick, returns it. The webview no longer calls `plugin:dialog\|open`. |
| Clone, fork (`git_clone` `dest`, `gh_fork` `parent_dir`) | `repo_pick_parent_dialog` returns a parent folder and remembers it **in memory for the session**; `git_clone` / `gh_fork` refuse a destination whose parent was not picked, and register the result on success. |
| Worktrees the app creates (`worktree_create`, `git_worktree_add`, scratch) | No entry: admitted by derivation (D4). The same holds for a worktree an agent creates itself. |
| Restored tabs and folder history (`localStorage`) | One-time `repo_admit_listed("migration", paths)`: a native dialog lists every path in full; the answer registers them (D5). |
| Repositories named by a `.gitwand-workspace.json` | `repo_admit_listed("workspace-file", dir)`: the backend reads the file itself from an admitted `workspace-dir`; same native dialog. |
| CLI argument, deep link, drag-and-drop | Do not exist. Rule for when one is added: an argv path is the user's own act and may register; a deep link or a dropped path is input, and goes through the same native confirmation as a listed path. |

**D3 — `RepoDir`, the typed argument.** A local type that implements `tauri::ipc::CommandArg`
(public trait, `ipc/command.rs`) and not `Deserialize`: it reads the string, canonicalizes,
calls `admit`, and yields the canonical `PathBuf`. A command migrates by changing `cwd: String`
to `cwd: RepoDir`; its body cannot run on an unadmitted folder. A local type implementing
`CommandArg` beside Tauri's blanket impl for `Deserialize` types: to verify in a spike that it
compiles under 2.12.5. Fallback if not: a `Deserialize` impl that reads the same global.
`RepoDirs` does the same for the `repos` lists and answers per repository.

**D4 — Admission** (`admit(dir) -> Root | Inside | LinkedWorktree`), file reads only, no git process:
1. canonical `dir` is a registered root, or lies under one (sub-folders, submodules, nested
   checkouts, `.claude/worktrees/…` inside the repository);
2. else walk up to the nearest `.git`; if it is a file, read its `gitdir:` target and that
   target's `commondir`; the main root so found must be registered **and** its
   `.git/worktrees/<name>/gitdir` must point back at this folder. Both directions, so a folder
   cannot claim a registered repository by writing its own `.git` file.
Anything else is refused (D8). `main_worktree_root` (`worktree_trust.rs`) runs
`git worktree list` in the folder and is therefore not used before admission.

**D5 — Migration.** First v4.0 launch: registry file absent, tabs and history present. The
frontend calls `repo_admit_listed("migration", paths)` once; the dialog ("GitWand will keep
access to these N folders", each path on its own line, Keep / Not now) registers them; a
`migrated` flag in the file makes the call refuse afterwards. At most 25 paths (10 tabs +
15 history entries, `MAX_TABS`, `MAX_ENTRIES`); more is refused. Paths that are broad (D6) are
left out of the list and must be opened through the picker. "Not now" leaves every tab in the
not-opened state with its Open button.

**D6 — Broad roots: the dotfiles case.** A root that is the home directory, an ancestor of it,
or a filesystem root is `broad`. It can only be registered through the picker, after a second
native question that says what it means. Under a broad root, `read_file` / `write_file` and the
editor reach **only paths in the git index** (`git ls-files --error-unmatch`, run after
admission); git commands work as usual. That is what answers the roadmap's `$HOME` example: the
user may open the dotfiles repository, and `~/.ssh` stays out of reach of the raw file commands
unless it is tracked.

**D7 — Enforcement in v4.0** (the rest is slice S5). `RepoDir` on: `read_file`, `write_file`,
`read_file_at_revision`, `list_repo_dir`, `folder_diff`, `write_gitwandrc`, `open_in_editor`
(whose `path` also goes through `safe_repo_path`), `reveal_in_file_manager`, `terminal_open`,
`run_start`, `run_actions_list`, `run_bots_list`, `worktree_create`, `worktree_run_hook`,
`worktree_url`, `watch_repo_start`, and every command of `worktree.rs`, `scratch.rs`,
`snapshots.rs` (they delete or rewrite working trees). Plus four closed without `RepoDir`:
`workspace_read` / `workspace_write` need an admitted `workspace-dir`; `mcp_read_config`,
`mcp_install_server`, `mcp_uninstall_server` accept only paths that `mcp_detect_configs` itself
returns; `list_dir` leaves `generate_handler!` (only `FolderPicker.vue` calls it, and the
packaged app uses the native picker; its dev route stays). A command another spec of this day adds after S2 takes `RepoDir` from its first version: `worktree_overview`, `worktree_disk_usage`, `session_writes`, `guardrails_get` / `_set`, `agent_catalog`, `agent_trust`, `worktree_run_service`, `worktree_event_hook`, `worktree_services`, `gh_pr_review_inbox`, `gh_task_prs`, `repo_identity_key`, and the `guardTask` of `terminal_open`.

**D8 — The refusal is a fact.** One error, `repo-not-opened: <canonical path>`, the same string in
Rust and in the dev-server, parsed by one helper (`utils/repoRefusal.ts`). The classic tab and
the workspace's repository group render "GitWand has not been given this folder on this
machine" with **Open…**, which calls `repo_open_dialog` started at that path. No retry loop, no
guess from an error's wording elsewhere.

**D9 — Settings.** Settings lists the registry (path, how it was added, broad or not, missing or
not) with **Forget**, fed by `repo_registry_list` / `repo_registry_forget`. Forget needs no
native question: it only removes access. No `AppSettings` field is added (the registry is not a
setting), so the `useSettings.ts` / `SettingsPanel.vue` pair is untouched. Closing a tab or
clearing history does not forget.

**D10 — App manifest.** `build.rs` becomes
`tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(APP_COMMANDS)))`
(`tauri-build` 2.7.4, `acl.rs`: generates `allow-<command>` / `deny-<command>`). `APP_COMMANDS`
and `generate_handler!` come from one list file both include. Permission **sets per domain**
(`permissions/domains/<domain>.toml`) are generated from `map/domains.mjs` by `pnpm app-map`
and committed; `capabilities/default.json` names the sets (generated after the map is re-filed by internals-rebuild D10, or regenerated then). `appMap.test.ts` fails when the list,
the handler and the sets disagree, and when any capability file has a `remote` block. How app
permissions are spelled in a capability (bare `allow-git-status` or prefixed): to verify in a
spike. Effect today: a command absent from the sets is refused; the surface is a diff in review.
Effect later: a second window gets a ten-line capability naming only its domains. That is all
"per window" can mean while there is one window; the roadmap line overstates it.

**D11 — Plugin permissions pruned.** `dialog:allow-open` goes (D2). `dialog:allow-save` has no
caller in `src/`. `global-shortcut:allow-register|unregister|is-registered` have none either
(the shortcut is registered in Rust, `lib.rs` `setup`). `shell:allow-open`: no JS import of the
shell plugin and `open_url` is our own command, but the plugin's init script may be what opens
`target="_blank"` links: to verify in a spike before removing. Kept: `core:default`,
`updater:default`, `process:*`, `notification:*`, `clipboard-manager:*` (all have callers).

**D12 — Remove `explainOnly`.** The roadmap says it has "zero consumers in the monorepo". **That
is wrong**: `packages/mcp` passes it five times. Two still publish the structural value the
v3.7.2 fix was about: the `gitwand://repo/conflicts` resource (`resources/index.ts`,
`readConflictsResource`) returns `autoResolvable: result.stats.autoResolved`, always 0, and
`toolExplain` (`tools/index.ts`, the `gitwand_explain_hunk` tool) returns `resolved: hunk.autoResolved`, always false, with the
reason "Explain-only mode…". The other three (`toolApply` and `toolResolvHunkLlm` rechecks,
`readHunkResource`) read only the hunk list or `totalConflicts`. Design: delete the option from
`GitWandOptions` (`types.ts`), `policy.ts` and the short-circuit in `resolveHunk`
(`resolver/index.ts`); the two wrong sites call plain `resolve()` (what `preview.ts` already
does, with a comment saying why); the three counting sites use `resolve()` or
`parseConflictMarkers` (already exported). `resolve()` **throws** when a caller still passes
`explainOnly`, for this major: a JavaScript consumer gets an error, not a silent change from
"classify" to "resolve". Docs to fix: `packages/core/README.md`, `website/reference/core-api.md`,
`website/guide/conflict-resolution.md`. Two tests in `resolver.test.ts` are replaced by the throw.

**D13 — Retire the GitHub fallback.** It lives in more places than the roadmap names:
`getProviderByName` (`?? githubProvider`, also hit for `"unknown"` and until the lazy provider
imports land), `getProviderByUrl`, `useForge`'s `catch` (all `forge/useForge.ts`), and the
pre-resolution computed in `usePrPanel.ts` **and** `PullRequestPanel.vue`. Consumers:
`usePrPanel` (classic panel and the workspace's PR pane through `usePrPaneRepo.ts`),
`useLaunchpadPrs.ts`, `useLaunchpadIssues.ts`, `PrCreateView.vue`, `DashboardView.vue`,
`issueLister.ts` (already refuses `"unknown"` by hand). Design: the three lookups return
`ForgeProvider | null`; `useForge` distinguishes "no remote" from a failed read; `usePrPanel`
exposes `forgeState: "resolving" | "none" | "ready"`. Resolving shows nothing forge-specific;
`none` shows the honest state `CursorProvider.ts` introduced ("not supported yet"), with one
line for the likely case (a GitHub Enterprise host `gh` is not signed in to). The lazy providers
are awaited before a name is looked up. `useCreateIssue({ provider: ref(githubProvider) })` in
`App.vue` and `WorkspaceBody.vue` is not a fallback (GitHub-only feature) and stays. Internals-rebuild S5 later replaces the providers the workspace calls with one `forgeClient`; it builds on the `null` and `forgeState` defined here, so D13 goes first.

**D14 — Remove `list_repo_tree`.** Confirmed dead: `listRepoTree` in `backend.ts` has no importer.
Delete the command, `build_repo_tree`, `MAX_REPO_TREE_ENTRIES`, `RepoTreeResult` (Rust and TS),
the wrapper, `/api/list-repo-tree`, the `commandRegistry.ts` and `domains.mjs` entries. Keep
`TempRepo`, which two other test modules import from `list_repo_tree_tests`: move it. The libgit2
migration the roadmap offers as the alternative has no caller to serve.

### Shape of the code

- `src-tauri/src/repo_registry.rs` (new): `OpenedRepo`, `Admission`, `admit`, `RepoDir`,
  `RepoDirs`, load/save, `register_for_tests` (not a command) for unit tests and the parity probe.
- `src-tauri/src/commands/repo_registry.rs` (new), domain `repository` in `map/domains.mjs`:

| Command | Dev-server route | Note |
|---|---|---|
| `repo_open_dialog(locale, start_dir?)` | `POST /api/repo-open` | dev: takes the path `FolderPicker` chose |
| `repo_pick_parent_dialog(locale)` | `POST /api/repo-pick-parent` | dev: same |
| `repo_admit_listed(reason, paths \| dir, locale)` | `POST /api/repo-admit-listed` | dev: admits without a dialog |
| `repo_registry_list()` | `GET /api/repo-registry` | parity-covered |
| `repo_registry_forget(path)` | `POST /api/repo-registry-forget` | parity-covered |

- **Dev-server.** A browser has no native dialog, so in `dev:web` the page is the trust root and
  says so in each entry's `map/domains.mjs` `packagedOnly` note. What `dev:web` must still prove
  is the refusal path: `dev-server.mjs` keeps the same registry (in memory, seeded by
  `GITWAND_DEV_OPEN_REPOS` for the parity harness), the same `admit` rule, the same
  `repo-not-opened:` string, on the same routes as D7. All five routes go through
  `rejectCrossOrigin`. `requireGitWorktree` is deleted with its Rust twin. If `dev:web` moves to the Rust bridge (`2026-12-22-v4-internals-rebuild-design.md` D6, D7b), the bridge binary serves these same dev variants (no dialog, seeded registry) and the real `admit`; they are never compiled into the app.
- Frontend: `pickFolder` calls `repo_open_dialog`; `utils/repoRefusal.ts`; the not-opened state
  in the classic tab (strings in the 5 main locale files) and in the workspace repository group
  (strings in the 5 workspace dictionaries, lazy); the Settings list. The native dialogs' texts
  live in Rust in 5 languages: AGENTS.md's first i18n exception grows by two dialogs and must
  say so.
- AGENTS.md: correct `safe_repo_path`'s location; add "a command that takes a folder takes a
  `RepoDir`"; add the manifest list to the IPC section.

## Failure and edge cases

- Registry file unreadable or corrupt: empty registry, every folder not-opened, the file is kept
  aside (`.corrupt`), never overwritten blind. A write that fails: the grant holds for the
  session and the dialog result says so (as `ai_http.rs` does for an endpoint).
- Two GitWand processes (installed + `tauri dev`): before refusing, re-read the file if its
  mtime changed.
- A symlink given as `cwd`: canonicalized first; the grant is on the target.
- A repository deleted and another created at the same path: still admitted (path grant). Accepted.
- A bare repository as main: no main worktree root; register the bare directory itself.
- A workspace file naming 40 repositories: the dialog lists 25 and says how many remain; the
  rest are admitted by a second call, never implied.
- The user answers "Not now" at migration, then quits: asked again never (flag set); each tab
  offers Open. No dialog at every launch.
- A run or terminal that survives a reload (`terminal_attach`, `run_send`) addresses an id the
  backend issued: no path, no admission needed.

## What differs by agent and by OS

- **Agents**: nothing agent-specific. `terminal_open` and `run_start` are admitted the same way
  for Claude Code, Codex, OpenCode and Vibe. A worktree an agent creates on its own (inside the
  repository, or beside it with `git worktree add`) is admitted by D4 with no dialog; a clone an
  agent makes elsewhere is a new repository and is not.
- **Windows**: `canonicalize` yields `\\?\` verbatim paths and resolves case; compare canonical
  to canonical only, never to the string the webview sent. UNC and `\\wsl$\` roots: admitted
  like any path, `broad` computed against the profile directory. The folder dialog must have the
  window as parent (`set_parent`), or it can open behind the app (comment in `ask_open_endpoint`).
- **macOS**: `/tmp` and `/var` are symlinks into `/private`; case-insensitive volumes. Same rule.
  The native picker is also what grants TCC access to Documents/Desktop, which `list_dir`'s
  comment already works around.
- **Linux**: the picker is the GTK or portal dialog; under Flatpak a portal path may differ from
  the real one: to verify on a packaged build. True case and verbatim-prefix behaviour on each
  OS: to verify by tests, not assumed.

## Constraints

- No new dependency. No frontend code in the main chunk beyond the `pickFolder` swap and the
  classic tab's refusal strings; the workspace state, the Settings list and `repoRefusal.ts`
  callers stay lazy. Budgets may be raised to the measured value and reported (standing rule).
- 380 `allow-*` entries are resolved at startup: measure the start before and after S3 (the
  qa-speed slice's 0.45 s is the baseline) and report it.
- No behaviour change, for an admitted folder, in a commit that only retypes `cwd` (S5): parity tests are the net. An unadmitted folder is refused from that commit on, which is the point.
- Git arguments stay arrays; no secret in a dialog text or a log line.

## Slices and order

**Ships in v4.0**
- **S1 — the three removals** (D12, D13, D14): three independent PRs, no dependency on the rest.
  D12 first: it fixes two wrong MCP answers.
- **S2 — registry, writers, migration, D7 enforcement, refusal states, Settings list.**
- **S3 — app manifest, domain sets, pruned plugin permissions** (D10, D11). After S2, because S2
  adds commands and removes `list_dir`.

**Can follow v4.0**
- **S4 — executables the webview names**: `set_git_config(git_path)`, `open_in_editor`'s
  `editor`, `terminal_open`'s `shell`, and the `command` of a user-level custom agent
  (`agent_user_save`, `2026-12-22-v4-agent-catalogue-design.md` D9, if built first) become backend-held values set through a native file
  picker or chosen from a detected list.
- **S5 — `RepoDir` on the remaining ~270 `cwd` commands**, file by file, right after the pure
  move of each module in `2026-12-22-v4-internals-rebuild-design.md` S1 (that spec allows nothing but
  moves in its commits, so the retype is a commit of its own: editor's call between the two
  wordings), so each file is opened once. Then a test refuses `cwd: String` in
  any registered command.

## Left to the builder

- Whether `permissions/autogenerated/` is committed or ignored (Tauri regenerates it at build).
- The exact wording of the three dialogs and of the refusal state, in 5 languages (native
  review owed for es, pt-BR, zh-CN, as for the Help pane).
- Where the Settings list sits (beside the allowed AI endpoints is the natural neighbour).
- Whether `software_rendering_*` and other single-OS commands get a capability with `platforms`.
- The list file's form shared by `build.rs` and `lib.rs` (`include!` of a slice, or a macro).

## Tests

- Rust, real temporary repositories: `admit` for a root, a sub-folder, a submodule, a linked
  worktree, a folder with a forged `.git` file naming a registered repository (refused), a
  symlinked `cwd`, a missing path, a bare main, a broad root with a tracked and an untracked
  file; registry load of a corrupt file; migration refused the second time.
- `RepoDir` through a real `invoke` in Tauri's test harness (`tauri::test`): to verify it can
  drive a custom `CommandArg`; otherwise unit-test `from_command`'s inner function.
- `appMap.test.ts`: list = handler = sets; no `remote`; `list_dir` and `list_repo_tree` absent.
- Parity (`tests/parity/`): `read_file` / `write_file` on an unadmitted folder give the same
  `repo-not-opened:` string on both sides; registry list and forget.
- Core: `resolve(…, { explainOnly: true })` throws. MCP: `gitwand://repo/conflicts` and
  `gitwand_explain_hunk` report a resolvable hunk as resolvable on a fixture the engine resolves.
- Frontend: `usePrPanel` with no remote, with `"unknown"`, and before resolution renders no
  GitHub call (assert on the backend mock's call list); `repoRefusal.ts` parsing.

## QA owed

- **dev:web**: open a repository through `FolderPicker`; inject a tab by `localStorage` (the usual
  QA seed) and see the not-opened state, then Open; Forget in Settings and see the tab change;
  PR panel on a repository with no remote and on an unknown host; Files view after
  `list_repo_tree` is gone; MCP `gitwand_status` and the conflicts resource on a conflicted repo.
- **Tauri (packaged)**: migration dialog on a profile with tabs from 3.15; picker, clone and fork
  destinations; a linked worktree outside the repository; a workspace file; the home directory
  as a repository (second question, untracked file refused); external links still open after
  D11; a command removed from the sets is refused; start time; Windows (dialog parent, verbatim
  paths) and Linux (portal).

## Decisions for the maintainer

**Taken on 2026-12-22**, all as recommended: 1 (one native dialog lists the known repositories at
the first 4.0 launch), 2 (a home-level root is allowed after a second native question, raw file
commands limited to tracked paths), 3 (D7 in v4.0, the other ~270 commands with the domain split),
4 (the terminal residual is accepted and documented). 5 to 8 are open; their recommendation applies
until the maintainer says otherwise.

1. **Migration of existing tabs** (D5). Recommended: one native dialog listing them. Otherwise:
   no dialog, every restored tab starts not-opened and is opened one by one through the picker;
   stricter, and a rough first launch of 4.0 for a user with ten tabs.
2. **Broad roots** (D6). Recommended: allowed through the picker with a second question, raw
   file commands limited to tracked paths. Otherwise (a) refuse a home-level root outright,
   which drops dotfiles-repository users, or (b) allow it with the warning only, which leaves
   the roadmap's own example open.
3. **How far enforcement goes in v4.0** (D7 vs S5). Recommended: the file, write and
   process-starting commands now, the ~270 git and forge commands with the domain split.
   Otherwise all 318 in v4.0: one consistent rule at release, at the cost of touching `ops.rs`
   and the forge files twice.
4. **Accepting the terminal residual.** Recommended: accept and document it; the workspace is a
   terminal. Otherwise a native confirmation the first time a terminal opens in a repository,
   which is a prompt on the product's main surface.
5. **S4 after v4.0.** Recommended: after, since the terminal residual makes it second-order.
   Otherwise in v4.0: `git_path` and `editor` stop being webview-controlled at release, and
   Settings needs a native file picker for both.
6. **`explainOnly`: remove, with a throw** (D12). Recommended. Otherwise redefine it as
   "classify and resolve, do not assemble" (the roadmap's second option): no break for external
   callers, but the option keeps a meaning nobody in the monorepo needs.
7. _(Settled by S3: the whole plugin is removed.)_ **`shell:allow-open` and the shell plugin** (D11): remove only if the spike shows links still
   open. No recommendation before that result.
8. **Forget vs history.** Recommended: clearing folder history does not revoke access; only
   Forget does. Otherwise "Clear history" also empties the registry, simpler to explain, and
   every repository must be picked again.

## Found wrong while reading

- ROADMAP, Remove: `explainOnly` has "zero consumers in the monorepo" — five in `packages/mcp`,
  two of them still reporting a structural 0 / false.
- ROADMAP, Rebuild: "86 of the 349 commands" — 380 are registered now (86 in `ops.rs` holds).
- ROADMAP, Security: "per window" — there is one window and one webview.
- ROADMAP, Remove: the GitHub fallback is in five places, not two.
- AGENTS.md and a `dev-server.mjs` comment: `safe_repo_path` is in `git/cmd.rs`, not `lib.rs`.
