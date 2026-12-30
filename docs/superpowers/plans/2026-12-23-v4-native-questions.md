# v4 native questions: MCP servers and quitting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status (2026-12-23):** Tasks 1 to 6 are built on `v4-native-questions`, not merged. Of Task 7, the documentation is done; the whole suites, the dev:web QA and the trials in the packaged app are owed. Where the code differs from this plan, the code is right.

**Goal:** no MCP server enters another program's configuration without the user reading its exact command in a native window, and quitting asks once, only when something would be lost.

**Architecture:** both questions are asked by Rust, in the 5 languages. Part A (Tasks 1, 2) puts one inside `mcp_install_server`. Part B (Tasks 3 to 6) gives every way out that GitWand can see one Rust function, `request_quit`. Rust counts sessions and runs itself; the page tells it in advance what typed text it holds, so Rust never waits for a page that may not answer.

**Tech Stack:** Rust / Tauri 2.12.5 (tao 0.37.2, muda 0.20.0), `tauri-plugin-dialog` 2.7.1, `tauri-plugin-updater` 2.14.1, Vue 3, TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-v4-ipc-scoping-removals-design.md` and the maintainer's decisions of 2026-12-23. The two parts are independent of each other and of `docs/superpowers/plans/2026-12-23-v4-ipc-every-command.md`; they can be done before, after or beside it. Start from the head of `v4-ipc-registry`.

## Global Constraints

- **Quitting must never become impossible.** Any failure to ask (no window, dialog error, poisoned lock) quits.
- The webview neither draws nor answers a native question, nor sends a sentence for it: it passes the locale code, counts and flags. Texts in Rust in 5 languages (`en`, `fr`, `es`, `pt-BR`, `zh-CN`).
- No secret in a log, an error or a process argument.
- No new dependency. New frontend code is lazy where it can be.
- Every new command: `backend.ts` wrapper, `commandRegistry.ts` (with the reason it has no dev route), `map/domains.mjs`. `docs/v4/` is not regenerated.
- Tests never touch the user's own MCP configuration files. `cargo fmt` before each Rust commit.

## Rulings

- **`mcp_read_config` is deleted, not filtered.** Its wrapper has no caller; `mcp_detect_configs` already gives the names Settings shows. Nothing needs the other servers' `env`.
- **Only `command`, `args` and `url` can be installed.** They are all that Settings and the registry ever send. An `env` (`NODE_OPTIONS`) runs code as surely as a command, and a header may hold a secret: any other key is refused by name.
- **Cmd+Q cannot be intercepted as it stands.** Both menus use the system's predefined Quit item, which sends `terminate:`. tao answers no `applicationShouldTerminate`, so Tauri gets only `RunEvent::Exit`: no `CloseRequested`, no `ExitRequested`, and today not even the cleanup on `Destroyed`. The item becomes an ordinary one with the same accelerator, handled in Rust, so that it works when the page does not.
- **Who asks, who does not:**

| Way out | What happens |
|---|---|
| Cmd+Q, menu › Quit | question if needed, then cleanup and exit |
| Window's close button (also the last window: there is one) | the same, from `CloseRequested` |
| Tray › Quit | the same |
| Updater | question **before** installing; "Later" keeps the update |
| Dock › Quit, log out, shutdown (macOS) | never asks: tao cannot; cleanup in `RunEvent::Exit` |
| Shutdown (Windows) | never asks: tao does not handle `WM_QUERYENDSESSION`; cleanup in `RunEvent::Exit` |
| Kill, crash | nothing |

- **A second request while the question has been open 2 seconds quits.** So does one when the question could not be shown. An accidental double press does not.
- **Interface switch and Reload Window keep their own questions.** They are not quits.
- **In `dev:web`** a `beforeunload` handler stands in, for typed text only, with the browser's own words: sessions survive a closed page in the dev-server. The native question itself is testable only in the packaged app and in Rust units.

## Review Focus

- An MCP registry entry whose argument holds a line break or a right-to-left mark: it is refused, never shown altered (Task 1).
- A configuration file that is not valid JSON, or whose write fails: it is left as it was, byte for byte (Task 1).
- The page hangs with a terminal running: Cmd+Q, the close button and the tray still quit (Tasks 3, 4).
- The user reloads the window after typing text, then quits: no question about text that no longer exists (Task 5).
- An update is accepted while an agent works: "Later" leaves the agent running and the update offered again (Task 6).

## File Structure

| File | Role |
|---|---|
| `src-tauri/src/commands/native_prompt.rs` (new) | `Prompt`, `ask_native`, `disguises`, `lines_of`, moved out of `repo_registry.rs` |
| `src-tauri/src/commands/mcp_catalog.rs` | the question, the checked entry, the atomic write |
| `src-tauri/src/commands/quit_guard.rs` (new) | what would be lost, the question, `request_quit`, cleanup |
| `src/composables/useQuitReport.ts` (new) | tells Rust what text is unsaved; `beforeunload` in dev |

(Paths under `apps/desktop/`.)

---

## Part A: MCP servers

### Task 1: The question before an install

**Files:** Create `src-tauri/src/commands/native_prompt.rs`; modify `commands/mod.rs`, `commands/repo_registry.rs` (uses the moved helpers), `commands/mcp_catalog.rs`, `lib.rs`.

**Interfaces — Produces:**
```rust
mcp_install_server(window, server_key: String, server_json: String, config_paths: Vec<String>, locale: Option<String>) -> Result<bool, String>; // false: declined
enum Entry { Run { command: String, args: Vec<String> }, Remote { url: String } }
fn parse_entry(server_json: &str) -> Result<Entry, String>;
fn install_prompt(locale: Option<&str>, key: &str, entry: &Entry, files: &[PathBuf], replaced: usize) -> Prompt;
fn install(home: &Path, key: &str, entry: &Entry, files: &[PathBuf], ask: Ask) -> Result<bool, String>;
```
English text: title `Add this MCP server?`; body `{name} will be added to:\n\n{files}\n\nThese programs will run this command, with your rights, the next time they start:\n\n{command}\n\nAdd it only if you know where it comes from.`; for a URL, `These programs will connect to this address: …`; when one is there already, `It replaces a server of the same name.`; buttons `Add` / `Cancel`.

- [ ] **Step 1: failing tests** on `install` with a temporary home and an `ask` that records: the command shown is the exact one, each argument with a space, a quote or nothing in it quoted, so that `["a b"]` and `["a","b"]` read differently; both `command` and `url`, neither, an `env`, `headers` or unknown key, a non-string argument, an empty command: refused with the key's name (never its value), nothing asked; a control, bidirectional or zero-width character in the name, command, argument or URL: refused; a text that would not fit whole in the window: refused, not cut; a URL other than `https:`, or `http:` on localhost: refused; "Cancel" gives `false` and changes no file; "Add" writes every file; an entry of the same name is announced and replaced, other servers and other keys of the file stay; a file changed while the question was open is read again before the write; invalid JSON in one of two files: neither is written; the file's permissions are kept, and a symlinked configuration stays a symlink. Every text exists, differs in the 5 languages and holds the command. The registry's own prompt tests still pass after the move.
- [ ] **Step 2:** `cargo test --lib mcp_catalog` fails. **Step 3: implement,** as `repo_open_dialog` does: one question on screen at a time, on a blocking thread, attached to the window. Writes go through a temporary file and a rename.
- [ ] **Step 4:** pass. Commit `feat(security): ask before an MCP server is added`.

### Task 2: Settings follows; `mcp_read_config` goes

**Files:** Modify `src/utils/backend.ts` (`mcpInstallServer`; delete `mcpReadConfig`), `commandRegistry.ts`, `map/domains.mjs`, `src/components/SettingsMcpTab.vue`, `commands/mcp_catalog.rs`, `lib.rs`, the 5 main locales if a string is needed; `tests/parity/repo-registry.test.mjs`; tests beside them.

- [ ] **Step 1: failing tests:** "Cancel" leaves the server shown as not installed, with no success message and no error; a refusal shows its reason; the button is disabled while the question is open; `buildInstallFragment` gives entries `parse_entry` accepts for each of its forms (npx, uvx, docker, URL, command); no source names `mcp_read_config`.
- [ ] **Step 2:** they fail. **Step 3: implement.** `mcp_uninstall_server` asks nothing: it adds nothing that runs. It gets the same atomic write.
- [ ] **Step 4:** pass, with `vue-tsc`. Commit `feat(security): Settings follows the answer, and other servers' settings are no longer read`.

---

## Part B: quitting

### Task 3: What would be lost, and one way to quit

**Files:** Create `src-tauri/src/commands/quit_guard.rs`; modify `commands/mod.rs`, `commands/terminal.rs` (a count), `lib.rs` (`.build(…)?.run(…)`).

**Interfaces — Produces:**
```rust
pub(crate) struct Active { shells: usize, agents: usize, runs: usize }   // terminal.rs: pub(crate) fn active() -> Active
#[serde(rename_all = "camelCase")]
pub(crate) struct UnsavedText { files: u32, merge: bool, pr_text: bool, drafts: u32 }
quit_unsaved_set(unsaved: UnsavedText, locale: Option<String>) -> ()      // command
pub(crate) enum Cause { Quit, Update }
fn quit_prompt(locale: Option<&str>, cause: Cause, active: &Active, unsaved: &UnsavedText) -> Option<Prompt>; // None: nothing to lose
pub(crate) fn request_quit(app: &AppHandle);                             // returns at once
pub(crate) fn cleanup();                                                  // once per process
```
English text: title `Quit GitWand?`; body, only the lines that apply: `Still running, and stopped if you quit: {n} agents, {n} background runs, {n} terminals.` / `Not saved, and lost if you quit: {n} files, a merge in progress, a pull request being written, {n} other texts.`; buttons `Quit` / `Cancel`. For an update: `Install the update and restart?`, `Install` / `Later`.

- [ ] **Step 1: failing tests:**
  - `active()` on real processes: an exited session does not count; on Unix a shell at its prompt does not, a shell running `sleep` does; an agent and a pipe run always do; on Windows every live shell does.
  - `quit_prompt`: `None` for nothing; one line for each kind; singular and plural; the 5 languages.
  - The decision, on a clock given by the test: nothing to lose quits without asking; a second request before 2 s is ignored, after 2 s it quits; "Cancel" allows a new question; an `ask` that fails or panics quits; a poisoned lock quits.
  - `cleanup` runs once however many ways out call it, and has an upper bound even when a process ignores the hang-up signal.
- [ ] **Step 2:** they fail. **Step 3: implement.** The question uses the dialog's callback form: nothing blocks the main thread. `RunEvent::Exit` calls `cleanup`, which takes over what `Destroyed` does. The page's report is cleared when a page starts loading.
- [ ] **Step 4:** pass. Commit `feat: one way to quit, that knows what would be lost`.

### Task 4: Menu, close button, tray

**Files:** Modify `src-tauri/src/lib.rs` (`on_window_event`, app-wide `on_menu_event`), `commands/quit_guard.rs`, `commands/agent_tray.rs` (`quit`), `src/composables/useAppMenu.ts`, `src/workspace/workspaceMenu.ts`, `workspaceMenu.test.ts`, the menu's locale strings (main and workspace).

**Interfaces — Consumes:** `request_quit`. **Produces:** menu id `app:quit`, accelerator `CmdOrCtrl+Q`, with no JavaScript action.

- [ ] **Step 1: spike, on macOS.** A menu item made by the page with an id and no action reaches Rust's `on_menu_event`, also after the page is blocked by an endless loop. If it does not, the whole item is created in Rust; record which in the commit body.
- [ ] **Step 2: failing tests:** neither menu holds a predefined `Quit`; both hold `app:quit` with its label in 5 languages and its accelerator; `app:quit`, `tray:quit` and `CloseRequested` lead to `request_quit`; no other id does.
- [ ] **Step 3: implement.** `CloseRequested` is prevented only when `quit_prompt` has something to say. Tauri's default menu, on screen before the page builds its own, keeps the system item: nothing is typed yet.
- [ ] **Step 4:** pass. Commit `feat: ask before quitting when work would be lost`.

### Task 5: The page says what is not saved

**Files:** Create `src/composables/useQuitReport.ts` and its test; modify `src/utils/unsavedWork.ts` (`Unsaved.drafts`), `src/workspace/useLeaving.ts`, `src/composables/useRepoScreen.ts`, `src/workspace/useTaskCommit.ts`, `src/composables/useGitRepo.ts`, `useCreateIssue.ts`, the run and action forms, the comment boxes of the pull request and issue views, `src/utils/backend.ts` (`quitUnsavedSet`), `commandRegistry.ts`, `map/domains.mjs`, `App.vue`, `WorkspaceBody.vue`.

**Interfaces — Consumes:** `unsavedWork()`, the one count both interfaces already offer. **Produces:**
```ts
export function useTypedDraft(typed: () => boolean): void;  // registers a text for as long as its component lives
export function useQuitReport(): void;                      // one watcher; sends on change, at most every 300 ms
```

- [ ] **Step 1: failing tests:** a commit message typed in either interface counts, one that is only the default signature does not, and a committed one no longer does; so do a prompt for an agent or a run, an issue, a comment; pull request review comments do not, as `usePrCache` already keeps them; a closed form stops counting; the report is sent at start, on a change, on a language change, and not on each key; a failed call is retried at the next change; in `dev:web`, `beforeunload` is prevented while something is typed and only then, and never in the app.
- [ ] **Step 2:** they fail. **Step 3: implement.** The questions of `unsavedWork` about closing a repository or reloading do not change: `drafts` is read by the quit report alone.
- [ ] **Step 4:** pass, with `vue-tsc` and the bundle check. Commit `feat: count typed text before quitting`.

### Task 6: The update asks before it installs

**Files:** Modify `src/utils/backend.ts` (`installUpdate`), `src/composables/useUpdateCheck.ts`, `src/components/UpdateModal.vue`, `commands/quit_guard.rs`, `commandRegistry.ts`, `map/domains.mjs`, the 5 main locales; tests beside them.

**Interfaces — Produces:** `quit_confirm_update(window) -> bool`, `true` at once when nothing would be lost. `installUpdate` becomes `download()`, the question, `install()`, `relaunch()`.

- [ ] **Step 1: failing tests:** the order of the four calls; "Later" installs nothing, keeps the downloaded update and offers it again without a second download; a failure to ask installs; a yes is not asked again by the restart; the manual download path is unchanged.
- [ ] **Step 2:** they fail. **Step 3: implement.** On Windows the installer ends the process without `RunEvent::Exit`, so a yes runs `cleanup` before `install()`. On other systems cleanup waits for the exit, so that a failed install leaves the sessions alive.
- [ ] **Step 4:** pass. Commit `feat: an update asks before it stops running work`.

### Task 7: Documentation, whole checks, QA

**Files:** `AGENTS.md`, `ROADMAP.md`, `CHANGELOG.md` (Unreleased), the spec's status line, the Help text if it mentions quitting, the bundle budgets if needed.

- [ ] **Step 1:** AGENTS.md: the first i18n exception covers these two questions; a text field whose content is lost on quit registers with `useTypedDraft`. ROADMAP: the accepted limit "a script can plant an MCP server" is closed, except through a terminal; Dock › Quit and shutdown do not ask.
- [ ] **Step 2:** run each alone: `cargo test`, `pnpm -r run build`, the app suite, `pnpm test:parity`. Expected: green, except the 2 known keychain failures of `auto-merge-refusal`.
- [ ] **Step 3: dev:web QA:** close the tab with and without typed text, in both interfaces; Settings › MCP still lists its servers.
- [ ] **Step 4:** commit `docs: native questions for MCP servers and quitting`. **Owed in the packaged app,** on macOS, Windows and Linux: add, cancel and replace an MCP server, with a long command and in each language; Cmd+Q, close button, tray and Dock with nothing, an idle shell, a running agent, typed text; the same with the page blocked by an endless loop; quit twice; log out and shut down with an agent running; no process left after each; an update from an older build, "Later" then "Install".

---

## Size of each task

| Task | Size |
|---|---|
| 1 MCP question | medium |
| 2 MCP Settings | small |
| 3 Quit guard | large |
| 4 Menu, close, tray | medium |
| 5 Typed text | large |
| 6 Updater | medium |
| 7 Docs and QA | medium; most of it in the packaged app |

## The maintainer's answers (2026-12-23)

1. A shell waiting at its prompt does not count on macOS and Linux; it does on Windows, where it cannot be told apart.
2. Dock › Quit, log out and shutdown do not ask in 4.0; the processes are still stopped.
3. All typed text that is not kept on disk counts, commit messages and agent prompts included.
4. An MCP server that needs `env` or headers is refused.
5. Removing an MCP server does not ask.
