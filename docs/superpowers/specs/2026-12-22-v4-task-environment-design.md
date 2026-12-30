# v4 — The task's environment, and more hook events — design

_2026-12-22. Branch: `v4` (read at fa48edbe). Status: **slice 1 kept for 4.0 by the maintainer (2026-12-28) and built; the rest is a draft, after 4.0**._
_From ROADMAP "v4.0.0 — The workspace", **Creation** ("… or a Launchpad issue (GitKraken 12.4): branch named after it, issue body as the starting prompt", "Ports per worktree", "Terminals opened with the worktree", "Bounded `teardown`", "Hooks read from the base branch's committed `.gitwandrc` (from Paseo, to weigh)") and **Extensibility** ("More hook events first", "Plugins later, if at all")._
_Builds on: `2026-11-04-v3.13-agent-workspaces-i-design.md` (§4 hooks, trust, §7.2 removal, §10.2 terminal), `2026-12-03-v4-tasks-design.md` (archive), `2026-12-18-v4-new-task-from-branch-or-pr-design.md`, `2026-12-09-v4-send-work-to-agent-design.md` (paste, never submit), `2026-12-18-v4-background-agents-design.md` (text written by others). Paths below are relative to `apps/desktop/`._

## Why

A task's worktree is created, set up and torn down by three commands a repository declares (`worktree.setup`, `teardown`, `url`). That is enough for one agent. With five tasks at once, three things break: every dev server wants `:3000`; the dev server and the log tail are started by hand in each task; a `teardown` that hangs holds the archive dialog for ever. And a task can start from a branch or a PR, but not from the thing most tasks actually come from: an issue.

The same commands are also the only extension point GitWand has. The roadmap's answer to "plugins" is more events on that one mechanism, under the same trust prompt, before any code is loaded into the app.

## Goals

1. Start a task from a GitHub issue: named after it, its text ready as the agent's starting prompt.
2. Named services in `.gitwandrc`: a port each, kept for the worktree's life, and a tab each, opened after `setup`.
3. `teardown` ends within a time limit; past it, the removal stops as a failed teardown does.
4. Five more hook events: task created, task archived, before push, agent started, permission requested.
5. A weighed answer on reading hooks from the committed base instead of the main checkout's working copy.

## Non-goals

- The agent catalogue, custom agents, guardrails, Bots (other specs). A hook that answers a permission request is a guardrail: not here.
- Issues from GitLab, Gitea, Bitbucket, Azure (they have list commands, no detail command: `gh_issue_detail` is the only one, `commands/gh.rs`). Issue comments in the prompt. "Closes #n" in the PR draft (follow-up, `workspace/prDraft.ts`).
- A worktrees view with the environment URL (ROADMAP "Visibility"): `2026-12-22-v4-worktrees-view-cleanup-design.md` D9, which can show a service's URL from `worktree_services` without running anything once slice 2 here exists. Health checks, restart policies, a process supervisor.
- Hook events in the classic interface, or while GitWand is closed. Plugins.
- Installing git hooks. `beforePush` is not git's `pre-push`: it runs only for a push the workspace makes.

## Anti-goals (a failure even if it works)

- An issue's text reaching an agent without the user having seen exactly that text, or being submitted for them.
- A hook from a PR's branch, a fork, or the task's own worktree ever running.
- An upgrade that asks every user to trust their unchanged hooks again.
- A port that changes under a running task, or two live tasks holding the same port.
- A notify hook that delays, blocks or answers what it is told about.
- A timeout reported as "exit code unknown": it is a fact with its own sentence.

## What exists and is reused (checked in the code)

- **Hooks and their gate.** `worktree/hooks.rs`: `HookVars`, `expand` / `expand_with` (`{name}` raw, `{path}` `{branch}` `{base}` quoted, `QuoteStyle::Posix | Cmd`), `env()` (five `GITWAND_*` values), `hook_spec` (setup and teardown as a PTY session), `run_captured` + `url_for` (captured, killed with its process group after `URL_TIMEOUT` = 10 s, `commands/worktree.rs`). Every executor goes through `assert_hooks_trusted_at` (`commands/worktree_trust.rs`), which re-reads the hooks and returns the strings to run.
- **Where hooks are read.** `current_hooks(root)` → `ops::read_gitwandrc_text(main_worktree_root)`: the **main checkout's working copy** (`.gitwandrc`, then `.gitwandrc.json`, then `package.json`'s `gitwand`). `worktree/settings.rs` reads `dir` and `include` from the same text.
- **Trust.** `WorktreeHooks { setup, teardown, url }`; `hooks_hash` = SHA-256 of its canonical JSON, with a test vector shared with `dev-worktree-trust.mjs`; store `{data_local_dir}/gitwand/hook-trust.json`, main root → hash. Frontend: `composables/useWorktreeHookTrust.ts` (`ensureTrusted` → `run | skip | cancel`), asked before anything is created (`useWorktreeCreation.create`).
- **Creation.** `worktree_create(cwd, name, base, branch, path, kind, source)`; `SourceArg` / `TaskSource { kind: "branch" | "pr", ref, mode, number, fork }` (`worktree/record.rs`); branch `task/<slug>` (`worktree/create.rs`, `slug::slugify`: `[a-z0-9-]`, 63 max). Dialog: `workspace/NewTaskDialog.vue`, `useNewTask.ts`, `useNewTaskSource.ts` (`StartFrom = "default" | "branch" | "pr"`, lists loaded when their choice opens). After: `afterCreation.ts` runs `setup` in a read-only tab (`composables/terminalOutput.ts` `runHookTab`).
- **Archive.** `workspace/useTaskArchive.ts` → `composables/useWorktreeRemoval.ts` (phases `teardown`, `teardown-failed` with Retry, Open the log, Remove anyway) → `worktree/remove.rs` (`RemoveOptions.teardown_code`; no code and not skipped ⇒ "teardown: it has not run; the worktree is kept"). **Teardown has no time limit today.**
- **Terminals.** `terminal_open(cwd, shell, agent, cols, rows)` passes `env: HashMap::new()`: **a task's shell and agent tabs get none of the `GITWAND_*` values today**. `SpawnKind::Command` is Rust-internal ("no IPC command takes one"), and `spawn_session` refuses any variable outside `WORKTREE_ENV_ALLOWLIST` (five fixed names). `TerminalEvent::Exit { code }`; a `command` session comes back after a reload as a read-only shell (`composables/terminalRestore.ts`).
- **Issues.** `gh_list_issues(cwd, filter, limit)` and `gh_issue_detail(cwd, number)` → `IssueDetail { body, author, … }` (`utils/backend.ts`), both with dev-server routes (`utils/commandRegistry.ts`). Neither returns the author's association with the repository.
- **Text to an agent.** `workspace/agentSend.ts` (`send`: `sanitizeForPaste`, switch to Session, `TerminalSurface.pasteText`, which refuses unless the app turned bracketed paste on; never a submit). `workspace/actionFile.ts` `markInvisible` (hidden characters as `⟨U+XXXX⟩`). `workspace/runLaunch.ts` `ActionPreset` fills the run form; `needsWriteConfirm` asks before a write-level run of a repository instruction.
- **Signals for the events.** Pushes the workspace makes: `useBranchFreshness.doPush` (Session) and `useIntegrationActions` `push` (Integration), both `gitPush`. Agent present: `hasAgent(tabs)` (`useTaskArchive.ts`), the signal `useAgentLock.ts` debounces. Permission requests: the list of `usePermissionRequests.ts`.

**Roadmap out of date.** (1) The Creation line still reads as planned for branch, remote branch and PR: those are built (`useNewTaskSource.ts`, `resolve_source`). Only the issue is left. (2) "Extends the `url` hook": the workspace shows that URL nowhere; only the classic `WorktreeManager.vue` reads `useWorktreeCreation().states[path].url`. (3) AGENTS.md names `roadmap.md`; the file is `ROADMAP.md`.

## Approaches considered

**A. One section, one gate (recommended).** `.gitwandrc` gains `worktree.services`, `worktree.teardownTimeout` and a top-level `hooks` object. Everything that is a command stays behind `assert_hooks_trusted_at`; the hash covers the new keys only when they are present. Ports come from a machine-wide ledger in app data. Cost: the trust module, its dev-server mirror and the dialog all grow. Gain: one prompt, one store, one place where a repository's commands are read.

**B. Separate files, like Actions and Bots** (`.gitwand/hooks/*.sh`, trust per file in `actionTrust.ts`'s localStorage store). Familiar after slices 5 and 6, and a script is nicer than a JSON string. Rejected: two trust stores for commands (one in app data checked by Rust, one in the webview), and hooks would be read from the task's worktree, which an agent can rewrite; that is exactly what v3.13 §4 ruled out.

**C. Ports by convention, no ledger** (`base + hash(worktree path) % range`). No state, nothing to free. Rejected: collisions are silent and a port in use elsewhere cannot be avoided; "five dev servers stop fighting" must be a guarantee, not a probability.

## Design

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

### D1 — The declaration

```jsonc
{
  "worktree": {
    "setup": "bin/up {name}", "teardown": "bin/down {name}", "url": "bin/url {name}",
    "teardownTimeout": 60,
    "services": {
      "web":  { "command": "pnpm dev --port $GITWAND_PORT_WEB", "port": true, "url": "http://localhost:{port}" },
      "logs": { "command": "tail -f log/development.log" },
      "db":   { "port": true }
    }
  },
  "hooks": {
    "taskCreated": "bin/ticket start",
    "beforePush": { "command": "pnpm test", "timeout": 300 },
    "taskArchived": "…", "agentStarted": "…", "permissionRequested": "…"
  }
}
```

A service name is `[a-z][a-z0-9-]{0,23}`, at most 8 services. Each has a `command`, a `port`, or both; `url` needs `port`. `@gitwand/core`'s `parseWorktreeConfig` (`packages/core/src/config.ts`) and Rust's `hooks_from_rc_text` apply the same validity rule, as today. An entry that is dropped as invalid is named in the trust dialog: it is never silently absent.

### D2 — Trust covers every command, and nobody is asked again for nothing

`WorktreeHooks` gains `services` (name → `{command, port, url}`, a `BTreeMap` for a stable order) and `events` (the five, each `{command, timeout}`), both `#[serde(skip_serializing_if = …)]` when empty. A repository with only `setup` / `teardown` / `url` therefore keeps today's canonical JSON and today's hash: no prompt on upgrade. The shared test vector stays, and a second one covers the extended form. `teardownTimeout` is not hashed (it is not a command). The dialog lists every command under its trigger, in plain words ("Before a push from the workspace", "Each time an agent asks for a permission"). One hash for the lot: trusting `setup` and not `beforePush` is not offered (see Decisions).

**The `agents` section (editor's call).** `2026-12-22-v4-agent-catalogue-design.md` D11 lets `.gitwandrc` declare agents under "the same trust rules as hooks" (ROADMAP). It uses this module, this store and this dialog: one trust model for everything the file can run. It keeps a hash of its own beside this one, so that a hook edit does not un-trust the agents: the store's value for a root becomes `{ hooks, agents }`, and a plain string still reads as the hooks hash. The dialog shows one section per hash. Whether that should be one prompt for the whole file is decision 4.

### D3 — Ports: allocated once, kept, freed with the worktree

- **Ledger**: `{data_local_dir}/gitwand/ports.json`, beside `hook-trust.json`: `{ v: 1, ports: { "<port>": { worktree, service } } }`. Machine-wide, because a port is a machine resource: two repositories must not get the same one. Written under a lock file with temp-file-then-rename (`save_store`'s pattern); the dev-server writes the same file, as it already does for the trust store.
- **Allocation** happens in `create_worktree` (and the snapshot restore), after `git worktree add`, for each service with `port: true`: the lowest port of the range that is not in the ledger and that binds on `127.0.0.1` and `::1` (bind, then drop). Loopback only: a wildcard bind could raise the macOS firewall prompt _(to verify in a spike)_. No port free ⇒ the creation succeeds with a warning in `CreatedWorktree.warnings` and the service has no port; nothing is invented.
- **Range**: an app setting, `worktreePortRange`, default `21000–21999`, both ends ≥ 1024 (added to `AppSettings` in `useSettings.ts` and to `SettingsPanel.vue` together). Below the usual ephemeral ranges (Linux 32768–60999, macOS and Windows 49152–65535; _to verify per OS in the spike_). Not a `.gitwandrc` key: the machine's ports are the user's, not the repository's.
- **Kept**: never re-probed, never moved while the ledger entry stands. A worktree created before its repository declared services gets its ports at the next setup retry or "Start services".
- **Freed**: by `remove_worktree` with the record; and lazily, at the next allocation, for entries whose worktree directory no longer exists. A restored task is a new worktree: new allocation, and `setup` runs again anyway.
- **Passed on** (position in the spawn environment: agent-catalogue D14): `GITWAND_PORT_<NAME>` (upper case, `-` → `_`), digits only, to `setup`, `teardown`, `url`, the services, the event hooks, and to **every terminal and run of the task**. For that, Rust derives the environment from the session's `cwd` (`hooks::vars_for` + the ledger) inside `terminal_open` and the run spawn (`commands/agent_runs.rs`); the frontend still passes no variable. `WORKTREE_ENV_ALLOWLIST` becomes a predicate: the five names, or `GITWAND_PORT_[A-Z0-9_]{1,24}` with a value of 1–5 digits. A terminal opened in the main checkout gets nothing new.
- **URL**: a service's `url` is a template, not a command: `{port}` and `{name}` only, and it must parse as `http:` or `https:`. Shown, with its host in full, as a chip in `SessionStatusBar.vue` ("web :21003 ↗"); the v3.13 `url` hook's result gets the same chip, which gives it its first place in the workspace.

### D4 — Services open as tabs after setup

`worktree_run_service(cwd, path, service, hash, cols, rows, on_output)`: the gate, then a `SpawnKind::Command` session in the worktree, like `worktree_run_hook`. `afterCreation.ts` starts every service with a `command` once `setup` ended with 0, or when there is no `setup`; not after a failed or skipped one. Tabs are read-only, titled with the service name, never selected over the agent's tab. They are not restarted when they exit and not started when GitWand launches (twenty tasks would start twenty dev servers): the tab menu lists the services with **Start**. Archive closes them through the existing `disposeTabs` and process sweep.

### D5 — Teardown is bounded, in Rust

`worktree_run_hook` for `teardown` starts a watchdog: after `teardownTimeout` seconds (default 60, clamped 5–3600) it closes the session through the path `terminal_close` uses (process tree, Job Object on Windows). `TerminalEvent::Exit` gains `reason: Option<"timeout">` (`2026-12-22-v4-session-control-design.md` adds `terminal_stop` on the same close path and keeps its own "stopped" in a record; the batch cleanup of `2026-12-22-v4-worktrees-view-cleanup-design.md` relies on this limit, since a teardown has none today). `useWorktreeRemoval` goes to `teardown-failed` with its own sentence ("Teardown did not finish in 60 s and was stopped") and the same three buttons; `remove_worktree` is unchanged, since a missing code already keeps the worktree. In Rust and not in the webview, so a reload cannot leave it running unbounded. `setup` and services are not bounded.

**As built (2026-12-30).** `terminal::limit_session`. `Exit` carries `timedOutAfter`, the limit in seconds, rather than a `reason`: the sentence needs the number. The exit is delivered 2 s after the stop at the latest, even when a process that left the session still holds the terminal open. It covers every removal that runs a teardown, the classic interface's too. A process that calls `setsid` itself survives, as with `terminal_close`.

### D6 — Five events: one may block

| Event | Fires when | Kind | Runs |
|---|---|---|---|
| `taskCreated` | after `setup` ended with 0, or there is none | notify | captured |
| `taskArchived` | after the archive is done (removed or hidden) | notify | captured, in the main checkout if the worktree is gone |
| `beforePush` | before `gitPush` from Session or Integration | **blocks** | read-only tab, bounded (default 300 s) |
| `agentStarted` | `hasAgent` goes false → true on a task (the lock's debounced edge), or a run starts | notify | captured |
| `permissionRequested` | a request enters `usePermissionRequests`' list | notify | captured |

- **Notify** = `run_captured` (generalised from `url`), default timeout 30 s, killed past it. The result never changes what GitWand does next. A failure or a timeout is one line in the activity feed with the last 5 lines of stderr; a success is silent. Per task and event: one running, one queued, the rest dropped and counted in that line.
- **`beforePush` blocks**: non-zero or timeout ⇒ no push, and a structured refusal (`{ event, code | timeout, tabId }`) shown where the push was asked, with Open the log and Retry. It runs after GitWand's own refusals (agent working, nothing to push), so it never runs for a push that would not happen. It does not cover an agent's own `git push`, the classic interface, tag or stack pushes; the trust dialog's line says "from the workspace". An agent's push is the subject of `2026-12-22-v4-task-guardrails-design.md` (the git wrapper, `push: "blocked"`, its D12): that wrapper refuses and runs no hook, so the two never overlap. Only in a task whose guardrail blocks the agent's push does every push go through this hook; the Help text says so.
- **`permissionRequested` only watches.** It cannot allow, deny or delay; the card and the terminal behave as without it.
- **Facts go in the environment, and no free text does**: `GITWAND_EVENT`, `GITWAND_TASK_ID`, `GITWAND_TASK_SOURCE` (`default | branch | pr | issue`), `GITWAND_TASK_NUMBER`, `GITWAND_AGENT`, `GITWAND_TOOL` (kept only if `[A-Za-z0-9_.:-]{1,64}`), plus the five and the ports. Never the task's display name, an issue title, a tool's input or a command line: on Windows, `expand_percent_vars` writes `%VAR%` values into the `cmd` line, so a value somebody else wrote would be code there.
- **Skip hooks this time** (the trust prompt's second choice) skips the events too, for that operation.
- One command, `worktree_event_hook(cwd, path, event, hash, facts)` → `{ code, timedOut, tail }`, for the four notify events; `beforePush` is a third value of `hooks::Hook` in `worktree_run_hook`.

### D7 — Where hooks are read: the committed default base (to weigh; see Decisions)

Today's hash already guarantees that nothing unseen runs. What it does not give: the hooks depend on whichever branch the main checkout happens to be on, and an agent working in the main checkout can edit them, which costs a prompt each time and trains the click.

Proposed rule, for `setup`, `teardown`, `url`, services, events, `dir`, `include` and the catalogue's `agents` section alike (one source per fact):

1. Read `.gitwandrc` (then `.gitwandrc.json`, then `package.json`) from the **repository's default base**, the ref `worktree_resolve_base` gives (`worktree/base.rs`), as it stands locally: `git ls-tree` then `git cat-file blob`, regular files only (a symlink entry is "no config"), 64 KiB at most. No fetch of its own; creation already fetches.
2. **Never from the task's source.** A PR's head, a fork's `pr-<n>`, a "work on" branch are text written by others: they do not choose what runs.
3. If the base has no config and the working copy has one, the working copy is read, as today, and the dialog says "not committed".
4. If both exist and differ, the base wins, and the dialog offers **Use my working copy** (for whoever is writing the hooks), remembered per repository and shown on every later prompt.
5. The trust store stays keyed by main root; a plain string value still reads as today's entry.

`HookTrustStatus` gains `source: "base" | "workingCopy"` and `baseRef`. This sits beside the hash, as the roadmap says, and does not replace it.

### D8 — A task from an issue

- **Dialog**: a fourth `StartFrom`, `"issue"`, GitHub only (the rule of `PrAvailability` in `useNewTaskSource.ts`). List: `gh_list_issues(cwd, "open", 50)`, filter by number, title, author, label. Name pre-filled `<number> <title>`, so the branch is `task/<number>-<slug>` with no backend rule added.
- **Backend**: `SourceArg` / `TaskSource` take `kind: "issue"` with `number`; the worktree starts from the default base; the record lets the row say "Issue #12".
- **The text**: `gh_issue_detail` on selection. The prompt is a fixed English frame built by a pure `issuePromptText` (new, beside `agentWorkText.ts`): one line naming the issue and its URL, one line saying the text below was written by `<author>` and describes a problem to solve, then the body. Body: `markInvisible`, `sanitizeForPaste`, CRLF folded, cut at 16 000 characters with a line saying so. HTML comments (`<!-- … -->`), which GitHub's page hides, are removed and counted ("2 hidden comments removed"); see Decisions.
- **Seen before used**: the dialog shows the prompt as raw text, never rendered markdown, in an editable field, with the author and, when it can be read, their association with the repository (REST `author_association`; `gh issue view --json` has no such field in gh 2.103.3, checked with `--help`; _to verify in a spike_). An author whose association, as the forge states it, is not `OWNER`, `MEMBER` or `COLLABORATOR` gets a warning line. An unread association shows nothing, not "member". The association says how the account relates to the repository, not that it can write to it (an organisation member or a read-only collaborator passes); here it only words a warning, because the user reads and edits the text before any agent does. Where a third party's text is acted on unread, the rule has to be stricter: `2026-12-22-v4-bots-review-comments-design.md` D4 and M2.
- **Used by a click, never submitted**: the text is kept as the task's _starting prompt_ (webview storage, keyed by task id; dropped when used or dismissed). The launcher (`TaskLauncher.vue`) shows it. Starting an agent pastes it once the tab accepts a paste (`agentSend.send`), without Enter; if the agent never turns bracketed paste on, the strip stays with **Paste**. Starting a run fills the form through `ActionPreset` with a new `source: "issue"`, for which `needsWriteConfirm` is true.
- No trust is stored per issue. Nothing is posted to the issue.

### Shape of the code

| Piece | Where | Dev-server |
|---|---|---|
| `WorktreeHooks` extension, hash, source (D2, D7) | `commands/worktree_trust.rs` | `dev-worktree-trust.mjs` |
| Port ledger, pure `pick_port(range, taken, probe)` | new `worktree/ports.rs` | new `dev-worktree-ports.mjs` |
| `worktree_run_service`, `worktree_event_hook`, `worktree_services(cwd, path)` → names, ports, URLs | `commands/worktree.rs` | `/api/worktree-run-service`, `/api/worktree-event-hook`, `/api/worktree-services` |
| `Exit.reason`, watchdog, env predicate, env from `cwd` | `commands/terminal.rs`, `worktree/hooks.rs` | `dev-terminal-sessions.mjs` |
| `source.kind = "issue"` | `commands/worktree.rs`, `worktree/record.rs` | `/api/worktree-create` |
| Frontend (all lazy, workspace chunk) | `workspace/useTaskServices.ts`, `useTaskEvents.ts`, `issuePromptText.ts`, `useStartingPrompt.ts`; edits to `useNewTaskSource.ts`, `NewTaskDialog.vue`, `afterCreation.ts`, `useBranchFreshness.ts`, `useIntegrationActions.ts`, `SessionStatusBar.vue`, `TaskLauncher.vue` | |

Each new command gets its wrapper in `utils/backend.ts`, its `commandRegistry.ts` entry and its domain in `map/domains.mjs`. Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route. Parity: the hash vectors and `pick_port` on a fixed ledger. Strings in the five `locales/workspace/` dictionaries; the trust dialog is shared with the classic interface, so its new lines go in the main locale files.

## Failure and edge cases

- Ledger unreadable: no allocation, a warning, services start without a port. Never a guessed port.
- A port taken by an outside program after allocation: the dev server's own error, in its tab. Not re-allocated.
- `dev:web` and the app open at once: same ledger, same lock.
- Hooks changed between the prompt and an event: `STALE_HOOKS`, as today; the event does not run and the feed says "hooks changed, review them" once per task.
- `beforePush` while the agent works: the push was already refused upstream. The task archived during the hook: the tab's exit is ignored (`still()`).
- `taskArchived` for a removed worktree: no ports in the environment (already freed), cwd is the main checkout.
- Issue deleted, body empty, or `gh` failing: the choice shows its error and Retry; an empty body gives a prompt with the title only, said as such.
- Trust skipped at creation: no setup, no services, no `taskCreated`; ports are still allocated (they are not commands).

## By agent and by OS

- **Claude Code, Codex, OpenCode, Vibe, Antigravity**: the environment reaches all of them through the PTY. Claude Code removes variables matching `*TOKEN/KEY/SECRET/AUTH*` from its hook processes (found in the second slice): `GITWAND_PORT_*` does not match.
- **Starting prompt**: needs bracketed paste; in use with Claude Code since slice 15; _to verify_ for Codex, OpenCode, Vibe and Antigravity. Runs: the four of `RUN_AGENTS`.
- **`agentStarted`**: as good as the status source (hooks for Claude Code, OSC 7501 for Codex and OpenCode, the title otherwise); an agent typed by hand into a shell tab fires late or not at all.
- **`permissionRequested`**: Claude Code (interactive and runs) and OpenCode runs, the agents with `canAsk` (`workspace/runAgents.ts`). Codex and Vibe never fire it. An OSC 7501 `blocked` state is a status, not a request: it does not fire.
- **Windows**: commands through `cmd /D /C` with `%GITWAND_PORT_WEB%` expanded by `expand_percent_vars` (digits, safe); `$GITWAND_PORT_WEB` in a `.gitwandrc` shared across OSes will not expand there, which is the existing `%VAR%` vs `$VAR` split, to document. Excluded port ranges (Hyper-V) fail the bind probe and are skipped _(to verify on a real machine, with the v3.13 Windows items still owed)_. The watchdog relies on the Job Object teardown that CI only compiles.

## Constraints

No main-chunk growth; workspace code lazy. Git through argument arrays; every path through `safe_repo_path`. No secret in a hook's environment (`CLAUDE_AUTH_OVERRIDE_ENV` stays removed). No new poll: events are edge-triggered from signals that exist. The classic interface changes in one place only: the trust dialog lists more.

## Proposed slices

1. **Bounded teardown** (D5). Small, independent. _Built 2026-12-30._
2. **Services and ports** (D1, D2, D3, D4) with the status-bar chip.
3. **Hook events** (D6), `beforePush` last within it.
4. **Task from an issue** (D8). Independent of 1–3.
5. **Committed base** (D7), only if the maintainer says yes.

## Left to the builder

The lock file's form; the tab menu's wording for services; how a service tab keeps its title after a reload (`TerminalSessionInfo` has no title); the debounce for `agentStarted` (reuse the lock's); where the starting-prompt strip sits in the launcher; whether `worktree_services` is folded into the task listing.

## Tests

- **Rust, real temporary repositories**: both hash vectors (old form unchanged); invalid services dropped and reported; `pick_port` (taken, busy, exhausted); allocation on create, release on remove, stale entry reclaimed; env predicate (a non-digit value refused); teardown killed at the limit with `reason: "timeout"` and the worktree kept; `worktree_event_hook` gate, timeout, tail; D7: base read, symlink entry ignored, PR source never read, working-copy fallback.
- **Dev-server**: the same on each route; ledger shared with Rust's format.
- **Frontend**: service start rules after setup (0, failed, skipped, none); `beforePush` refusal blocks both push paths and Retry re-asks trust; notify queue (one running, one queued, dropped count); `issuePromptText` (hidden characters marked, comments removed and counted, cut said); starting prompt pasted once, never submitted, kept when paste is refused; run preset asks before write.

## QA owed

- **`dev:web`**, on `devlint/gitwant-git-tests`: three tasks with a `web` service, three different ports, three chips; archive one, create another, the port is reused; a `teardown` of `sleep 600` stopped at the limit; `beforePush` failing then passing, from Session and from Integration; each notify event with a hook that writes a file; a task from an issue whose body carries an HTML comment and a zero-width character; paste into Claude Code, and a run.
- **Tauri (packaged macOS)**: the same, plus a relaunch (ports kept, services not started), the watchdog on a real PTY, the firewall prompt absent. **Windows**: `%GITWAND_PORT_*%`, the bind probe, the Job Object kill at the limit.

## Decisions for the maintainer

None of these is decided anywhere I could find; each is my recommendation.

1. **Read hooks from the committed default base (D7)?** Recommendation: yes, as the last slice, with the working-copy fallback and the explicit "Use my working copy". If no: hooks stay read from the main checkout's working copy, slice 5 is dropped, and rule 2 of D7 (never from a PR's branch) already holds by construction.
2. **Does `beforePush` get a "Push anyway"?** Recommendation: no button; the way past a failing hook is "Skip hooks this time" at the next trust prompt, or fixing it. If yes: a second-click override like teardown's "Remove anyway", and the hook becomes advice.
3. **`beforePush` covers workspace pushes only.** Recommendation: yes, and say so in the dialog. The other answer (classic interface, tags, stack pushes) changes the classic interface and needs its own QA.
4. **One trust for all commands, or per event?** (Also covers the `agents` section of agent-catalogue D11, which the edited D2 gives a second hash in the same store and dialog; "one prompt for the whole file" would fold it into this hash.) Recommendation: one hash, one prompt. Per event means a store migration and a dialog with checkboxes; it would let someone trust `setup` and refuse `permissionRequested`.
5. **Remove HTML comments from an issue's text?** Recommendation: remove and count them. Otherwise they stay, visible in the raw preview: nothing is hidden, but issue templates' reporter instructions reach the agent.
6. **Warn on an author the forge does not report as owner, member or collaborator, or refuse?** Recommendation: warn only; the user sees and edits the text. Refusing makes public-repository issues unusable as prompts.
7. **Port range as an app setting, not a `.gitwandrc` key.** Recommendation: app setting. As a repository key, a team could pin its range, and two repositories could then collide unless the ledger still arbitrates.
8. **Ports and `GITWAND_*` in agent terminals and runs.** Recommendation: yes; it is what makes an agent's own `pnpm dev` land on the right port. It changes the environment of every task terminal, which v3.13 kept empty.
