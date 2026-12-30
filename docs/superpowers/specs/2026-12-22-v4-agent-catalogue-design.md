# v4 — The agent catalogue (design)

Date: 2026-12-22. Branch: `v4` (read at `fa48edbe`). Status: draft, not reviewed by the maintainer.

Source: `ROADMAP.md`, v4.0.0, "Creation": "Agent picker (… the providers GitWand already
knows), not Claude Code hard-wired", "Antigravity CLI (`agy`) as a first-class agent, early",
"Custom agents by declaration (from Paseo)"; and "Agent status": "ACP, a decision to take
before per-CLI hooks".

## Why

The workspace already starts five agents, but what GitWand knows about each one is written
in some twenty places, in three runtimes (table below), and they have already drifted:
`pnpm dev:web` opens a plain shell for three of the five. A user whose agent is a nightly build, or Claude Code behind a company proxy, has no
way in at all. And the roadmap holds per-CLI hooks back until someone says what ACP is for.

## What the slices already built (checked in the code)

- **The picker exists.** `workspace/TaskLauncher.vue` (`AGENTS`) offers Claude Code, Codex,
  OpenCode, Antigravity and Vibe beside the shell; the "+" menu of
  `components/terminal/TerminalSurface.vue` offers the same five; `workspace/RunAgentPicker.vue`
  offers the four run agents (`RUN_AGENTS` in `workspace/runAgents.ts`). Claude Code is not
  hard-wired. None of the three says whether the CLI is installed: a click on a missing one
  fails with the `Err` of `spawn_session`.
- **Launch.** `terminal_open(agent)` → `SpawnKind::Agent` → a `match` on the name in
  `spawn_session` (`commands/terminal.rs`), one `resolve_<agent>_binary()` each in
  `commands/ai.rs`. An unknown name silently opens a shell.
- **Status.** Hooks for Claude Code only (`agent_args`, `claude_hooks.rs`); OSC 7501 for
  Claude Code, Codex and OpenCode (`agentFromApp` in `utils/agentStatus.ts`); a title reading
  for Claude Code (spinner, `✳`) and one glyph for Antigravity (`✋` → blocked) in `readTitle`.
  Vibe has no entry in either function.
- **Background runs.** Claude Code, Codex, Vibe, OpenCode (`RunAgent` in
  `commands/agent_runs.rs`, `workspace/runReaders/`). Antigravity is not a run agent.
- **Antigravity today**: tab type, icon, label, launcher button, binary resolver, `agy models`
  parser (`antigravity_list_models`), and the headless AI provider (`antigravity_cli_prompt`,
  prompt on stdin in plan mode: `antigravity_prompt_args`).

### Where an agent's facts are spread today

| Fact | Places |
|---|---|
| The list of ids | `TerminalTabType` / `AgentType` (`composables/useTerminalSessions.ts`), `AGENT_KINDS` (`utils/terminalTabRecord.ts`), `AgentIcon.vue` props, `RunAgentId` (`utils/backend-runs.ts`), `parse_agent` (`agent_runs.rs`), `AiCli` (`ai.rs`), `App.vue` (two ternary chains, l. 2321 and 2337) |
| The name shown | `tabTypeLabel` (literals), `AGENT_NAMES` in `TaskRow.vue` and again in `WorkspaceBody.vue`, `AGENTS` in `TaskLauncher.vue`, the menu of `TerminalSurface.vue`; five `terminal.menu*` keys whose value is the same product name in every language |
| Binary name and install paths | five `resolve_*_binary` in `ai.rs` (same shape: PATH, then a list of paths), `resolveBin` in `dev-server.mjs` |
| "Not installed" sentence | in French in `spawn_session` and `detect_*_cli_inner`, in English in `agent_runs.rs` (`INSTALL_SENTENCE`, …), again in `dev-server.mjs` |
| How it reports status | `agentFromApp`, `readTitle`, `agent_args` (hooks: Claude only) |
| What `dev:web` runs as an agent | `/api/terminal-open`: `agent === "claude" || agent === "codex"`, anything else a shell |
| Folder and process detection (classic) | `detect_agent_tool`, `active_cwds_for_tool` (`commands/ops.rs`): `.claude`, `.cursor`, `.windsurf`, `.mcp.json` |
| Run behaviour | `CAPS` in `runAgents.ts` (already one table), `RunAgent` adapters, `runReaders/` |

## Goals

1. **One declaration per agent**: a new built-in agent is one entry plus the code of what is
   really specific to it (an icon, a hook wiring, a run adapter).
2. **The picker says what is installed**, from one read, in its three places.
3. **Antigravity reaches the level of the others** in Session mode, in the app and in `dev:web`.
4. **A custom agent**: an entry that `extends` a built-in one and changes its command and
   environment; from the user's own settings, or from the repository once trusted.
5. **The ACP question answered**, so that per-CLI hooks can be specified.

## Non-goals

- Hooks and permission requests for Codex, OpenCode and Antigravity (unblocked by D12, own spec).
- A custom agent as a background-run agent or as a classic AI provider (`ai.rs`, `AiCli`).
- Choosing an agent in the new-task dialog; a model picker in Session mode.
- Reworking `detect_agent_tool` ("Visibility" in the roadmap owns that).
- Worktree ports, worktree terminals, `.gitwandrc` hooks; guardrails; stop / pause / resume.

## Anti-goals

- A repository that starts a command, or redirects an agent to another server, without the
  user having read and trusted exactly that.
- A secret in a declaration file, in argv, in a log, in the tab record or in telemetry.
- A button for an agent that is known to be absent; "not installed" claimed when the read failed.
- An agent's conversation redrawn by GitWand in place of its terminal.

## Approaches considered

- **A. One data file read by the three runtimes (recommended).** `apps/desktop/agents/builtin.json`
  holds the facts; Rust embeds it, the dev server reads it, the frontend imports it. Behaviour
  stays code, keyed by the entry's id. A custom agent is the same shape with `extends`. Cost: a
  schema to keep small, and a test in each runtime.
- **B. A table in TypeScript and a table in Rust, held together by a parity test.** Less
  plumbing, but it is today's situation with two copies instead of twenty, and the dev server
  makes three. Custom agents would still need a data shape. Rejected.
- **C. ACP as the catalogue**: every agent an ACP server, GitWand the client. One adapter for
  some forty agents, but each conversation is drawn by GitWand; the roadmap names that cost and
  the product's first rule is the agent's own terminal. Rejected for sessions (D12).

## Design

### What exists and is reused

`spawn_session` and its environment order; `hidden_cmd` for `which` / `where`; the trust
mechanism of `commands/worktree_trust.rs` (main worktree only, hash, re-read at use);
`read_gitwandrc_text`; the OS keychain of `commands/credentials.rs`; `AgentIcon.vue`; the
status sources of `useAgentStatus`; `WorkspaceEmpty`, the Action trust dialog's handling of
text written by others (`actionFile.ts`: bidi and control characters shown as `⟨U+XXXX⟩`).

### Decisions

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

- **D1. The built-in declaration.** One entry per agent in `agents/builtin.json`:
  `id`, `label` (a product name, not translated), `binary`, `paths` (per OS, `~` allowed),
  `install` (a URL and the command line the vendor documents), `processNames`, `oscApp`
  (the `app=` of OSC 7501, or null), `title` (code points → status), and two fields for
  `2026-12-22-v4-session-control-design.md` (its D2 and D5): `interruptKey` (the bytes that end a turn)
  and `resume` (the argv form that continues a conversation by id, the one for "the most
  recent", and the launch flag that names a session), each null until that spec's spike has
  observed it. The catalogue is the one owner of static per-agent facts (editor's call: three
  specs written apart each listed some); a runtime value (a conversation id, a model) is not
  catalogue data and stays with session-control and `2026-12-22-v4-session-attribution-design.md`.
  `processNames` is also what `2026-12-22-v4-worktrees-view-cleanup-design.md` (D7) matches to name an
  agent running outside GitWand. Order of the file is the
  order of the picker. The five `terminal.menu*` keys go away with their last reader.
- **D2. Id and family.** A built-in id is its own family. A custom agent has its own id and
  the family it extends. `AgentType` stays the closed union of families: icon, status reading,
  hooks and run code key on the family; a tab gains `agentId` (the catalogue id) beside
  `agentSeen` (the family). `TerminalSessionInfo.kind` stays the family and gains `agent_id`,
  so `AGENT_KINDS` and `typeForKind` (`terminalRestore.ts`) keep working unchanged.
- **D3. What stays code**, keyed by family and typed so a missing family does not compile:
  the icon, `agent_args` (Claude's hooks), `CAPS` and the run adapters (`runAgents.ts` stays
  the one source for runs), the AI-provider environment rules of `ai_env_allowed_for`.
- **D4. One resolver.** `resolve_agent_binary(entry)` replaces the five functions (PATH first,
  then `paths`), used by sessions, runs and the classic `detect_*_cli`. `resolve_copilot_binary`
  is untouched (Copilot is an AI provider, not a terminal agent).
- **D5. One read: `agent_catalog(cwd)`.** Returns, in order, the built-ins, the user's agents
  and the repository's: `{ id, family, label, source: "builtin" | "user" | "repository",
  found, path, state: "ready" | "untrusted" | "changed" | "invalid", problem }`. Detection is
  the resolver only (no `--version`), cached 30 s per binary in the backend. The whole call is
  off the main thread.
- **D6. The picker.** `TaskLauncher`, the "+" menu and `RunAgentPicker` read the catalogue
  through one lazy composable. Found agents are buttons, as today. Agents not found are listed
  under "Not installed", each with its install link; no launch button. While the catalogue is
  loading the built-ins show without a claim; if the read fails, the built-ins stay launchable
  and the launcher says the list could not be read (never "not installed" on a failed read).
  A user can hide an agent in Settings › Agents.
- **D7. No silent shell.** `terminal_open` with an id the catalogue does not hold is refused
  (`Err("unknown agent: <id>")`), in Rust and in `dev:web`; today both open a shell. The dev
  server launches every built-in through the same file, so the three agents it ran as shells
  become real sessions. This spec owns that change (slice 1): session-control found the same
  gap and depends on this slice instead of fixing it.
- **D8. Antigravity.** Already launchable; what this adds: `dev:web` (D7), `processNames:
  ["agy"]`, and its status facts. `agy` 1.5.29 (`--help`, this machine) has `--mode`
  (accept-edits, auto, plan), `--model`, `--effort`, `--agent`, `--conversation` / `--continue`,
  `--sandbox`, `--settings` ("a JSON object of settings.json keys"), print mode with
  `--output-format stream-json` and `--input-format stream-json`, and the subcommands `acp`,
  `models`, `agents`, `mcp`, `plugin`. Its hooks (antigravity.google/docs/hooks, CLI tab):
  `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`, read
  from `.agents/hooks.json` in the project and `~/.gemini/config/hooks.json`; the page says
  hooks in `settings.json` are not loaded, so `--settings` probably cannot carry them (to verify
  in a spike). There is no permission-request event, and a hook that fails or times out is
  ignored (fail-open). **A spike, in a real PTY, before the slice**: which titles `agy` sets
  while working and idle, whether it emits OSC 7501 and under which `app=`. Only what the spike
  observes goes into the entry; nothing is guessed.
- **D9. A custom agent, user level.** Stored by the backend in
  `{config_dir}/gitwand/agents.json`, edited in a new Settings › Agents section (workspace and
  classic, since the "+" menu is shared). Shape:
  `{ "id": "claude-proxy", "extends": "claude", "label": "Claude (proxy)",
  "command": ["/opt/claude-nightly/claude", "--model", "x"], "env": { "ANTHROPIC_BASE_URL":
  "https://…" } }`. `id` matches `^[a-z][a-z0-9-]{0,31}$` and cannot be a built-in id;
  `extends` is a built-in id; `command` is an argv array (never a shell line), its first
  element resolved like a binary; omitted, the family's binary is used. `env` names match
  `^[A-Za-z_][A-Za-z0-9_]*$`; `GITWAND_*` names are refused. No `models` key in this version:
  Session mode passes no model today, so the key would have no reader; a fixed model is an
  argument of `command`. `agent_user_save` lets the webview store the path of a program:
  it belongs to the class `2026-12-22-v4-ipc-scoping-removals-design.md` lists in its S4 (`git_path`,
  `editor`, `shell`) and follows what that slice decides.
- **D10. Secrets.** An `env` value is either a literal, kept in the file, or a secret, kept
  in the OS keychain (`gitwand:agent-env`, account `<id>:<NAME>`) and written in the file as
  `{ "secret": true }`. The Settings field is write-only: the backend never returns a secret to
  the webview, only "set". The backend resolves it at spawn. A secret is never interpolated
  into `command`. A keychain read that fails refuses the launch, naming the variable.
- **D11. A custom agent from the repository.** An `agents` array in `.gitwandrc`, same shape,
  literals only (a committed file holds no secret; a `secret` value there makes the entry
  `invalid`). Rules of the worktree hooks, as the roadmap asks: read from the **main** worktree
  only; nothing launches until the user has trusted the exact entries; the hash of the canonical
  `agents` section is kept per repository root in the existing `hook-trust.json`, through
  `worktree_trust.rs`, as a second hash beside the hooks' one (its own hash, so editing a hook
  does not un-trust the agents, nor the reverse; but one store, one module and one dialog for
  everything `.gitwandrc` can run. Editor's call: this draft had a separate
  `agent-trust.json`, and `2026-12-22-v4-task-environment-design.md` D2 extends the same store for
  services and hook events). Where the file is read follows that spec's D7 for the whole
  file: the main worktree today, the committed default base if D7 is accepted;
  `terminal_open` re-reads and re-hashes at launch and refuses a changed section. The dialog
  shows each entry whole: label, family, the full argv, every variable with its value, in the
  escaped form of the Action trust dialog; it says in one sentence that the command runs with
  the user's environment, and marks any variable that changes where the agent connects or how
  it authenticates. A repository entry cannot take the id of a built-in or of a user agent
  (`invalid`, with the reason). In the picker it carries the repository's name.
- **D12. ACP (recommendation, see Decisions).** No agent goes through ACP in Session mode:
  the five have a terminal interface, and status comes from hooks, OSC 7501 and titles. ACP is
  kept for the one place where GitWand already draws the conversation itself, background runs
  (`RunView`, `runReaders/`): a single ACP run adapter, in a later slice with its own spec,
  first for Antigravity (`agy acp`), then for a custom entry with `extends: "acp"`. The four
  existing run adapters are not rewritten. Checked on this machine: `agy acp` (1.5.29),
  `opencode acp` (the installed `opencode --help`) and a `vibe-acp` binary (Vibe 3.2.4) exist; `codex` 0.177.4 and
  `claude` 2.1.354 have no ACP subcommand. Per-CLI hooks for Codex, OpenCode and Antigravity
  are therefore no longer waiting on this.
- **D13. What a custom agent inherits.** Status reading and, for the Claude family, the hooks
  arguments, appended after the declared arguments (a wrapper script must forward `"$@"`; if it
  does not, the hooks never speak and the status falls back to OSC and titles, as for a
  hand-typed `claude`). Permission cards follow from the hooks, unchanged.
- **D14. Environment order in `spawn_session`**: inherited environment, minus
  `CLAUDE_AUTH_OVERRIDE_ENV`; macOS `PATH`; the declaration's `env` (so an explicit
  `ANTHROPIC_AUTH_TOKEN` for a proxy holds); the allow-listed worktree variables (with the
  `GITWAND_PORT_*` of task-environment D3); the git layer of a guarded task
  (`2026-12-22-v4-task-guardrails-design.md` D3: its shim first on `PATH`, its `GIT_CONFIG_PARAMETERS`
  entries appended, `GITWAND_GUARD`), applied after the declaration so a declared `PATH`
  cannot step over it; `hook_env`
  last, which a declaration can therefore never replace. This list is the one place the order
  is written; the other specs add their layer at the position named here.
- **D15. What leaves the machine.** Telemetry and the activity feed carry the family, never a
  custom id, label, command or variable name.

### Shape of the code

- `apps/desktop/agents/builtin.json`; `src-tauri/src/agents/` (`mod.rs`: `include_str!`, parse
  once; `custom.rs`: user file, `.gitwandrc` section, validation, hash; `resolve.rs`).
- Tauri commands, each with its `backend-agents.ts` wrapper (lazy, not re-exported from
  `backend.ts`), `commandRegistry.ts` entry and `map/domains.mjs` domain ("Worktrees & agents"):
  `agent_catalog(cwd)` → `/api/agent-catalog`; `agent_user_save(entries)` →
  `/api/agent-user-save`; `agent_trust(cwd)` → `/api/agent-trust`; `agent_trust_set(cwd, hash)`
  → `/api/agent-trust-set`; `agent_secret_set(id, name, value)` and `agent_secret_delete`:
  `desktopOnly` (the keychain, as `set_credential`).
- `terminal_open` gains nothing from this spec: `agent` is now a catalogue id. (Session-control
  adds `conversation`, task-guardrails `guardTask`; `agent_args` builds the resume argv from
  the entry's `resume` field.) Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route.
- Frontend: `utils/agentCatalog.ts` (built-in facts from the JSON: `agentFromApp`, `readTitle`,
  `tabTypeLabel`, `AGENT_KINDS` derive from it), `workspace/useAgentCatalog.ts` (the read),
  `workspace/AgentTrustDialog.vue`, a Settings › Agents section (no `AppSettings` field except
  the hidden list, added to both `useSettings.ts` and `SettingsPanel.vue`).
- Parity: `agent-catalog` on a real repository with an `agents` section (built-ins, an invalid
  entry, untrusted then trusted, changed), and the hash of a section, Rust against dev server.

## Failure and edge cases

- `.gitwandrc` unreadable or not JSON: no repository agents, as for hooks; the catalogue says
  the file could not be read rather than showing an empty list as if none were declared.
- A user agent whose `command` no longer exists: `found: false`, listed with its path.
- A live session whose custom agent is deleted: the session goes on; its tab keeps the family.
  After a reload, `agent_id` unknown to the catalogue → label of the family.
- A repository section changed while a session runs: nothing happens to the session; the next
  launch asks again.
- Two repositories open with the same repository id: fine, the catalogue is per `cwd`.
- A linked worktree's own `.gitwandrc` (an agent can rewrite it) is never read for agents.
- `agents.json` corrupt: the user's agents read as "could not be read", the file is not
  overwritten until the user saves from Settings.

## By agent and by OS

| | Binary | OSC 7501 `app` | Title | Hooks | Run | Native ACP |
|---|---|---|---|---|---|---|
| Claude Code | `claude` | `claude-code` | spinner, `✳` | wired | yes | no |
| Codex | `codex` | `codex` | none read | not wired | yes (refused on Windows, `runLaunch.ts`) | no |
| OpenCode | `opencode` | `opencode` | none read | not wired | yes | `opencode acp` |
| Vibe | `vibe` | none mapped | none read | not wired | yes | `vibe-acp` |
| Antigravity | `agy` | spike | `✋` blocked; rest: spike | exist, not wired | no | `agy acp` |

- **Windows**: `paths` carries the `.cmd` shims the resolvers list today; a custom `command`
  whose first element is a `.cmd` goes through the same spawn path as `claude.cmd` (still owed
  in the second slice's QA: the builder checks it rather than assumes it). Secrets in Windows
  Credential Manager. Where `agy` installs on Windows: to verify.
- **Linux**: a machine without a secret service refuses the secret with the keychain's error;
  literals still work.
- **`dev:web`**: everything except secrets; an agent with a secret variable is refused there
  with that reason.

## Constraints

Workspace code stays lazy; `utils/agentCatalog.ts` is read by `useTerminalSessions`, so the
builder measures the main chunk and, if the JSON costs more than the literals it replaces,
imports a projection without `paths` and `install`. Strings in the five workspace dictionaries
(Settings › Agents, if rendered in the classic panel, in the main locale files). Backend errors
in English. No interpolation: argv arrays end to end. Buttons not pill-shaped.

## Proposed slices

1. **Catalogue**: D1–D7, no custom agents. Visible: installed / not installed, five real agents in `dev:web`.
2. **Antigravity**: the spike, then D8.
3. **Custom agents, user level**: D9, D10, D13–D15.
4. **Custom agents from the repository**: D11.
5. **ACP run adapter**: its own spec, after a spike on `agy acp` (login, permission requests, cancel).

## Left to the builder

The exact JSON schema and its validator; whether a resolver has logic a path list cannot hold;
the cache's invalidation on window focus; the layout of Settings › Agents and of "Not
installed"; which variable names the trust dialog marks (at least `*_BASE_URL`, `*_API_KEY`,
`*TOKEN*`, `*_PROXY`); the wording, with the maintainer.

## Tests

- Rust: the schema (every built-in parses, ids unique, families cover `AgentType`); resolver on
  a fake binary in a temp dir; validation of each refusal of D9 and D11; hash stability; trust
  refused on a stale hash and on an untrusted one, on a real repository with a linked worktree
  whose `.gitwandrc` differs; environment order of D14 (a declared `GITWAND_HOOK_NONCE` is
  refused, a declared auth variable survives the stripping); a secret never in the catalogue's
  JSON.
- Frontend: the derived `agentFromApp` / `readTitle` give today's answers; the picker's three
  states (found, not found, read failed); the trust dialog escapes bidi and control characters.
- Dev server: unknown id refused; the five built-ins spawn by the catalogue. Parity as above.

## QA owed

- `dev:web`: each built-in opens its own CLI, not a shell; uninstall one (rename the binary) →
  "Not installed", no button; a user agent with a literal variable; a repository agent:
  untrusted, trusted, edited then refused, edited in a linked worktree and ignored.
- Tauri (macOS, then Windows and Linux): a secret set, used by a session (`env` inside the
  agent shows it), absent from `agents.json`; a wrapper script with and without `"$@"` for the
  Claude family (status and cards); reload with a custom agent's session alive.

## Decisions for the maintainer

1. **ACP.** Recommended: no agent through ACP in Session mode; ACP only as a run adapter,
   later, Antigravity first (D12). If instead some agents are driven through ACP in sessions,
   GitWand needs a conversation view, slices 2 and the per-CLI hooks spec change shape, and
   the "terminal first" rule gets an exception to write down.
2. **Repository agents in 4.0 at all.** Recommended: yes, as slice 4, after the user-level
   ones (and after task-environment's trust-store change, which it shares: one prompt per
   section of `.gitwandrc` or one for the whole file is that spec's decision 4). If no: D11 and the trust store are dropped, and a team shares an agent by documenting
   the entry to paste in Settings.
3. **What a repository entry may set.** Recommended: command and literal variables, behind
   the trust dialog, base URLs included (the roadmap's own example); forbidding variable names
   would protect nothing, since `command` is already an arbitrary program. The other answer:
   a repository entry may only change `label` and arguments of the family's own binary, which
   removes the proxy use case from repositories.
4. **Where a secret lives.** Recommended: the OS keychain (D10). The other answer, plain text
   in `agents.json`, works in `dev:web` and on a Linux without a secret service, and puts a
   token in a file.
5. **No `models` key yet.** The roadmap line names a model list; nothing in Session mode reads
   one. Recommended: leave it out until a model picker exists. If it must be there now, it
   needs that picker specified first.
6. **Agents that are not installed.** Recommended: listed under "Not installed" with a link.
   The other answer: hidden entirely, and the launcher shows only what is on the machine.
7. **An unknown agent id is refused instead of opening a shell** (D7), in the classic panel
   too. If the shell fallback must stay, `dev:web` keeps a way to test something other than
   what ships.

## Found wrong or out of date

- `ROADMAP.md` l. 398 says Antigravity's two hardening items "come first": both shipped in
  3.15.1 (l. 62; `antigravity_prompt_args`). Only `search_web` in plan mode is unchecked (l. 65).
- The "Agent picker" line is not marked done, and names "Gemini": there is no Gemini CLI in the
  code. Copilot is an AI provider only.
- `/api/terminal-open` runs only `claude` and `codex` as agents: any `dev:web` QA of a
  Vibe, OpenCode or Antigravity session exercised a shell (the code comment there says so).
- The "not installed" errors of `spawn_session` and `detect_*_cli_inner` are in French, against
  AGENTS.md (backend errors in English).
- The agent-status spec lists a title fallback for Codex and OpenCode; `readTitle` reads none.
