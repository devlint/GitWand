# v4 Guardrails per task — design

_2026-12-22. Branch `v4` (read at `fa48edbe`). Status: **decisions taken by the maintainer on 2026-12-28 (`2026-12-22-v4-specs-decisions.md`); spike GR-1 done 2026-12-30; slices 1 and 4 built 2026-12-30; slices 2, 3 and 5 after 4.0 (maintainer, 2026-12-30)**._
_Roadmap: v4.0.0, "Supervise and control agents" — "**Guardrails per task** — what this agent may do without asking: paths it may touch, commands allowed, whether it may commit, whether it may push. Never auto-allow by default; a refusal is structured (principle 6)", and the neighbouring "**Control at the Git boundary first** — … push held until validated, protected branches". Also the instrument list ("guardrails … panels opened beside the task") and the third slice's "left for later: guardrails per task (rules that answer for you)"._

## Why

Today what an agent may do in a task is decided in three unrelated places: the agent's own permission flow (answered in its terminal, or on a `PermissionCard` for Claude Code and for OpenCode runs), the **level** of a background run (`RunLevel` read/write, translated per agent), and the **push block** every run turn gets. An interactive session has none of the last two, the user cannot say "this task stays inside `apps/desktop/`" or "never commit, I commit from Files", and nothing tells them, per agent, which of those wishes GitWand can hold and which are only words in a prompt ("Do not push", `actionCatalog.ts`).

A guardrail is a standing answer of the user for one task. The work of this spec is less the rule editor than being exact about **what is enforced, by which layer, for which agent**, and showing that in the UI.

## Goals

- One small rule set per task: push, commit, paths, commands refused, commands allowed without asking.
- Each rule compiled to the layers that can hold it, and the pane says, per agent, **enforced / partly enforced (with the gap) / noticed afterwards / not available**. Never "protected" when it is a request.
- The Git boundary (the run's `git` wrapper) extended to interactive agent tabs GitWand launches, and to commits.
- A refusal is a recorded fact (rule, layer, tool, target, time), told to the agent in one sentence and shown to the user in the feed and on the task; it is not a question.
- "Allow without asking" exists only as rules the user wrote, one by one; the default set allows nothing.

## Non-goals

- Stopping, pausing or resuming an agent; PR state in the sidebar; Bot triggers (other specs).
- A sandbox of GitWand's own (seatbelt, containers), network rules, spending limits (runs have theirs). Limits for a time-window Bot: `2026-12-22-v4-bots-review-comments-design.md` defers that trigger to "the guardrails work", but nothing here bounds a scheduler; it needs a spec of its own.
- Running a repository hook before a push: `beforePush` in `2026-12-22-v4-task-environment-design.md` (D6), which covers the pushes the workspace makes and not an agent's (D12 below).
- Guardrails in the classic interface, or for a terminal the classic interface opens.
- `AskUserQuestion` / `ExitPlanMode` from GitWand, editing a command before allowing, a card surviving an app restart (still later slices of permissions).
- A repository-committed guardrail file (see M5), organisation policy, signed rules.

## Anti-goals

- A rule that allows something by default, by a repository file, an Action, a Bot or the agent itself.
- An allow rule that makes a push, a merge or a published comment happen without a click.
- A guardrail that loosens a run: the run's level and its push block stay the floor.
- A badge that says "enforced" for a rule a shell one-liner walks around, without saying so.
- A second place that guesses: a refusal carries only what the layer computed (the path, the command, the rule), never "this looked dangerous".
- Rules stored where the agent's own worktree can rewrite them.

## Approaches considered

- **A. Git boundary only.** Extend the wrapper (`run_push_block.rs`) to commits and to interactive tabs. Works for every CLI and both OSes, as the roadmap says. But it holds two of the four roadmap items (commit, push); paths and commands would stay prompt text.
- **B. Translate to each agent's own configuration at launch** (Claude `permissions.allow/deny` in `--settings` or `--allowedTools`/`--disallowedTools`, Codex sandbox and execpolicy `.rules`, OpenCode session rules, Vibe `--disabled-tools`). Enforced by the agent even if GitWand dies; but fixed at launch, four dialects with different gaps and matchers, GitWand never learns a refusal happened (no structured fact), and it does nothing for a `claude` the user types in a task's shell tab.
- **C. GitWand decides, per call, where the agent lets it** (Claude Code's `PreToolUse` and `PermissionRequest` hooks, already installed; OpenCode's permission bridge for runs), **on top of A.** One rule model, one evaluator in Rust, live edits, every refusal recorded. Costs a synchronous local hook call per tool call in a guarded Claude session and must fail closed. Agents without a decision point (Codex, Vibe, Antigravity, interactive OpenCode) get A plus detection only, and the pane says so.

**Recommended: C over A**, with B used only where a run already uses it (the levels, unchanged). Slice 1 is A alone, so the "any CLI" promise ships first.

## Design

### What exists and is reused

- **Permission requests**: `commands/agent_permissions.rs` (`PermissionHub`, `Held`, `AnswerFormat::{ClaudeHook, Verdict}`, `decision_json`, `summarize`, `canonical`, `MAX_HELD`, `HOLD`), the endpoint `commands/agent_hooks.rs` (`permission_request`, `holding` → `Holding::{Hold, Foreign, No}`), `usePermissionRequests.ts`, `permissionAnswers.ts` (`ALLOW_ARM_MS`), `PermissionCard.vue`, `RequestsPanel.vue`. The hook body carries `tool_name`, `tool_input`, `cwd` (read in `permission_request`).
- **Claude hooks**: `claude_hooks.rs` `hook_command(event)` — `PreToolUse` is already installed with matcher `*`, but fire-and-forget (`curl -s -m 2 -o /dev/null`, response discarded, hook timeout 5 s); only `PermissionRequest` prints its response. Every PTY session and every Claude run has `GITWAND_SESSION` / `GITWAND_HOOK_URL` / `GITWAND_HOOK_NONCE` (`agent_hooks::hook_env`; `agent_runs::run_command`).
- **Run levels**: `agent_runs.rs` `claude_run_args` (`acceptEdits`, or `default` + `--disallowedTools Edit Write MultiEdit NotebookEdit`), `codex_run_args` (`--sandbox workspace-write|read-only`, `approval_policy="never"`, `writable_roots=[]`), `vibe_run_args` (`accept-edits`/`ask`, `--disabled-tools`), `opencode_run::opencode_rules` (session ruleset: edit allow/deny, `bash`/`shell`/`external_directory`/`webfetch` ask, `subagent` deny). `runAgents.ts` `agentCaps` (`canAsk`, `hooksReportAsks`) and `LEVEL_HINT_KEY` already tell the truth per agent.
- **Push block**: `run_push_block.rs` (`apply_push_block`: `GIT_CONFIG_PARAMETERS` layer + `git` shim first on `PATH` + exec-path mirror on Unix; `SHIM_REFUSAL_SENTENCE`; the "Known limits" list in its header). Applied in one place only: `terminal.rs` `launch_turn`, i.e. **run turns, never PTY sessions**. The refusal is a sentence on the agent's stderr; GitWand records nothing.
- **Agent tabs**: `terminal.rs` `SpawnKind::Agent` builds the agent's `CommandBuilder` directly ("An agent is never a login shell"), so a `PATH` entry and env put there reach the agent; a shell tab is a login shell (`login_flag`) whose profile rebuilds `PATH`.
- **Trust precedents**: `worktree_trust.rs` (hooks read from the **main** worktree, trust in `{data_local_dir}/gitwand/hook-trust.json`, outside any repository), `actionTrust.ts` (localStorage, by content hash). The task registry is `$GIT_COMMON_DIR/gitwand/tasks.json` (`worktree/tasks.rs`), which an agent working in the worktree can write.
- **Gates on GitWand's own actions**: the commit panel's review and secrets scan (`useTaskCommit.ts`, `TaskCommitPanel.vue`), Integration's refusals (`integrationRefusal.ts` `Refusal`, `useIntegrationFlow.ts` `pushRefused`), `PROTECTED_TRUNKS` (`composables/useForcePush.ts`: `main`, `master`, force-push only). An agent's own `git commit` passes none of them.
- **Surfaces**: `toolRail.ts` `RailView` (`tree | pr | restore | help`) and `usePaneView.ts` for a view beside the task; `activityFeed.ts` `FeedKind`; `SessionStatusBar.vue`; `ChangesList.vue` / `useTaskChanges.ts` for the files a task changed; `useAgentLock.ts` (worktree lock while an agent runs — untouched here).

### Spike GR-1 (2026-12-30, macOS, interactive tabs)

The real CLIs, each driven in a PTY with isolated settings and a local fake model that asks for one shell command. The command ran `git push` and `git commit` and wrote a line beside the shim.

| Tab | Env entries reach the tool shell | Shim is the `git` it finds | `git push` | Writes beside the shim | `GITWAND_SESSION` |
|---|---|---|---|---|---|
| Claude Code 2.1.358 | yes | yes | refused by the shim | yes | its own |
| OpenCode 2.4.4, background service or `--standalone` | yes | yes | refused by the shim | yes | its own |
| Codex 0.180.0 as launched today | **no** | no | **went through** | n/a | **another tab's** |
| Codex `--no-daemon` | yes | no: a login shell rebuilds `PATH` | refused by the env layer | n/a | its own |
| Codex `--no-daemon -c allow_login_shell=false` | yes | yes | refused by the shim | yes (`workspace-write`) | its own |
| Vibe 3.2.9 | yes | **no**: it rebuilds `PATH`, and ignores `SHELL` | refused by the env layer | n/a | its own |
| Antigravity | not checked: it asks to save a trust decision for the folder | | | | |

- Codex runs its tools in a server shared by its tabs, with the environment of the tab that started it. A guarded Codex tab must have its own (`--no-daemon`) and no login shell; a guarded tab must not start the shared one either, or its block would reach other tabs.
- Vibe: a push is held, a commit is not. The pane says so.
- A `~/.zshenv` that puts another `git` first on `PATH` hides the shim from any agent: the env layer still holds a push.
- One shim directory per content is enough: `GITWAND_SESSION` reaches the shim wherever the shim is reached, so a refusal can name its session.

### Spike GR-2 (2026-12-31, macOS, Claude Code 2.1.358)

The real CLI with isolated settings and a local fake model that asks for one `Bash` or `Write` call; the test is whether the file it writes exists afterwards. `PreToolUse` hook passed with `--settings`. One run per case.

| Case | Result |
|---|---|
| No hook: `bypassPermissions`, `auto` (`Bash`), `acceptEdits` (`Write`), in `-p` | the call runs (control) |
| Deny, in `-p`: `bypassPermissions`, `acceptEdits`, `auto`, `default` | refused in all four; the agent reads the reason |
| Deny, interactive tab: `bypassPermissions` (`Bash`), `acceptEdits` (`Write`) | refused; without the hook both run |
| Deny beside another hook that answers `allow` | the deny wins |
| Hook past its `timeout`, or failing (exit 1) | **the call runs**; with `onFailure: "block"` it is refused |
| `Write` of 200,000 characters | the hook receives the whole body (200,765 bytes) |
| `disableAllHooks: true` in the repository's `.claude/settings.json` | **the hook never runs and the call goes through** |
| The same, with `disableAllHooks: false` in the launch's `--settings` | refused |

What slice 2 must do because of it:

- set `onFailure: "block"` on a guarded launch's `PreToolUse` hook, besides the deny printed when the endpoint cannot be reached (D6);
- set `disableAllHooks: false` in the `--settings` of a guarded launch: an agent can write the repository's settings, so without it a task could lift its own guardrails at the next session;
- give a guarded `PreToolUse` the 1 MiB body limit (D6);
- take `paths` and `deny` as not enforced where GitWand does not pass `--settings` (a `claude` typed in a shell tab): the same setting turns the installed hooks off. The pane says so.

Not checked: `disableAllHooks` written while a session is open, managed settings (they rank above `--settings`), subagents, Windows and Linux.

### Decisions

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

**D1. The rule set.** Small and closed; no expression language.

```ts
interface Guardrails {
  v: 1;
  push: "agent" | "blocked";     // "agent": left to the agent's own flow, as today
  commit: "agent" | "blocked";
  paths: string[] | null;        // null: the whole worktree. Else directory prefixes or files, relative to the worktree root
  deny: CommandRule[];           // refused without asking
  allow: CommandRule[];          // answered "allow" without a card. Empty unless the user adds one
}
interface CommandRule { match: "exact" | "prefix"; text: string }
```

`paths` are prefixes (`apps/desktop/`, `README.md`), not globs: one matcher, written once in Rust and once in TS, with parity. Limits: 20 paths, 50 rules per list, 500 chars each; control and bidi characters refused (as Action files do).

**D2. Defaults: nothing changes until the user sets something.** A task with no guardrails behaves exactly as today: `push: "agent"`, `commit: "agent"`, `paths: null`, no rule. Runs keep their hard push block whatever the task says (Bots spec, goal 5: "a hard block on pushing from any run"); a task's `push: "agent"` never lifts it. A guardrail can only tighten a run (M2 asks whether interactive agent tabs should default to `push: "blocked"`).

**D3. Three layers, one compiler.** `guard_plan(rules, agent, session_kind, os)` (pure, Rust; mirrored in TS for the pane) returns what each layer does and the support level of each rule:

1. **Git layer** (any agent, at spawn): the existing wrapper, generalised. `push: "blocked"` = today's block. `commit: "blocked"` = the shim also refuses `commit`, `commit-tree`, `cherry-pick`, `revert`, `am` by name, and the mirror gets refusing stubs for their `git-<name>` programs. `merge`, `pull` and `rebase` are not refused (they integrate commits that exist, and the residual Action needs `merge`); stated as a gap. Applied to run turns (exists) and now to **agent tabs** (`SpawnKind::Agent`), not to shell tabs.
2. **Decision layer** (Claude Code, both session kinds; OpenCode runs): GitWand's Rust evaluator answers the agent's own decision point. `deny` rules and `paths` are answered at **`PreToolUse`** (so they also stop calls the agent's settings or `acceptEdits` would let through); `allow` rules are answered only at **`PermissionRequest`**, i.e. only to a question the agent was already going to ask — GitWand never pre-empts the user's own deny rules or the agent's mode.
3. **Detection** (every agent, afterwards): facts GitWand reads itself. Files changed outside `paths` are marked in Files; with `commit: "blocked"`, a branch tip that moved during an agent session is reported with the two commits. This is the only layer for a shell command that writes a file, and the pane says so.

**D4. Where rules live.** `{data_local_dir}/gitwand/guardrails.json`, written only by Rust commands, keyed by the repository's common dir and the task id (`TaskEntry.id`), plus one `defaults` entry (the user's template for new tasks, M4). Not in `tasks.json`: the common dir is writable from the worktree. A live session's rules are held in Rust memory, set at spawn and changed only by `guardrails_set`: an agent that edits the file does not change its own session (it could change the next one; an unsandboxed agent can write anywhere the user can, and the Help topic says that in one sentence). Entries of tasks gone from the registry are dropped at `sync_snapshot`; 500 entries at most. The common dir in the key is canonical, through the one key helper `2026-12-22-v4-commit-identity-design.md` D6 defines (also used by the opened-repository registry and the worktrees view).

**D5. Which sessions are guarded.** Only sessions the workspace spawns for a task (`spawn` gains `guardTask: { cwd, taskPath } | null`, set by the workspace's callers only). Rust resolves the rules itself from the store; the webview never sends rules at spawn. The classic interface passes nothing and is unchanged. A custom agent (`2026-12-22-v4-agent-catalogue-design.md` D2) is guarded as its family; the git layer's place in the spawn environment is fixed by that spec's D14. A shell tab of a guarded task is registered for the decision layer (a `claude` typed there has `GITWAND_SESSION` and, when the hooks are installed globally, reaches the evaluator) but gets no git layer.

**D6. The Claude hook answers, and fails closed.** `hook_command("PreToolUse")` becomes: when `GITWAND_GUARD` is set in the environment (guarded sessions only), wait for the endpoint's answer (`curl -s -f -m 5`) and print it; if the call fails, print a `PreToolUse` deny whose reason says GitWand could not be reached and this task has guardrails. Without `GITWAND_GUARD` the command behaves byte-for-byte as today (2 s, nothing printed), so unguarded and classic sessions pay nothing. The endpoint answers `204` (no decision) when no rule matches. Deny body: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}` (format checked in Claude Code's hooks reference, code.claude.com/docs/en/hooks, 2026-12-22). GitWand never prints a `PreToolUse` `allow`. The installed global entries are refreshed silently, as the third slice did. To verify in a spike with the installed `claude` 2.1.354: a deny is honoured in `acceptEdits`, `auto` and `bypassPermissions` and in `-p`; a deny wins when another hook of the user's says nothing or allows; the 5 s hook timeout and what a timeout does (the reference says a timed-out hook does not block unless `onFailure: "block"`: then set it for guarded launches, or keep the hook's own timeout above curl's). **Body size (found by the editor):** a `PreToolUse` of `Write` carries the file's content, and the endpoint refuses a body over `MAX_BODY` (64 KiB) for every event but `PermissionRequest` (`body_limit`, `agent_hooks.rs`); with "a `PreToolUse` the endpoint cannot read is denied" every large write would be refused in a guarded session. A guarded session's `PreToolUse` therefore gets the 1 MiB limit, as one more row of the table `2026-12-22-v4-session-attribution-design.md` D8 makes of `body_limit`; above it the deny says the call is too large to check.

**D7. Matching, with no shell parsing.**
- *Paths* (Claude tools `Edit`, `Write`, `MultiEdit`, `NotebookEdit`; OpenCode `edit` asks): the target is made absolute against the hook's `cwd`, its parent resolved through `safe_repo_path` against the task's worktree; outside the worktree or outside every prefix → refused; unresolvable → refused. `Bash` is never matched against `paths`.
- *Deny rules* (Claude `Bash`, OpenCode `bash`/`shell`): `exact` compares the whole command after trimming; `prefix` matches when the command, or any segment of it split at `;`, `&&`, `||`, `|`, newline, `$(`, a backtick or `(`, starts with the text at a word boundary. Over-matching a deny is acceptable; it is a refusal, and the user can read which rule fired.
- *Allow rules*: `exact` only compares the whole command. `prefix` (if M1 keeps it) matches only a command that contains none of those separators nor `>`, `<`, `$`, `&`; anything else falls through to the card. Deny is evaluated first and wins.

**D8. Allow rules and "never auto-allow by default".** The default is the empty list, so by default nothing is auto-allowed and every ask reaches a card or the terminal as today. An allow rule exists only because the user wrote it, in the pane or from a card's menu ("Always allow exactly this command in this task", a second control, never the primary button; the `ALLOW_ARM_MS` rule and the "expanded before Allow" rule apply to it, and it is absent when the summary was cut). It is per task, never copied from a repository, never part of `defaults`' first value. An allow rule cannot be created for a command whose program is `git` with `push`/`send-pack`/`http-push`, or `gh`, `glab`, `tea`, `az`: the app does not publish on a standing answer. That list is a list of known publishers, not a proof (`npm publish` is not in it); the pane says "commands that publish are yours to click" and M1 decides how wide allow may be. Every automatic allow is a feed line and counts on the task ("3 allowed by your rules"), with the rule that matched. A foreign `PermissionRequest` hook (`Holding::Foreign`) keeps its priority: no automatic allow in that session, and the pane says why. **A run started by a Bot (raised by the editor, part of M1):** nobody is there, and for a `review-comment` Bot the text that leads the agent is a third party's (`2026-12-22-v4-bots-review-comments-design.md`). Until M1 says otherwise, allow rules do not answer in a run whose origin is a Bot: its asks wait on their card, as today.

**D9. A refusal is a fact, in three places.** `GuardRefusal { id, sessionId, taskId, layer: "git" | "hook" | "bridge", rule: "push" | "commit" | "paths" | "deny" | "unreachable", ruleText: string | null, tool: string | null, target: string, at }`.
- *To the agent*: one English sentence naming the rule and what to do instead ("GitWand guardrail: this task does not commit. Leave the changes uncommitted; the person commits."), like `SHIM_REFUSAL_SENTENCE`.
- *To the user*: a feed entry (`guard-refused`, grouped per task and rule while unread: "Refused 4 times: `git push`"), a count on the task's status bar that opens the pane, and the list in the pane (last 50 per task, in memory; not persisted). No card, no notification sound: nothing waits for an answer. The line offers what the user can do: "Push from Integration", "Commit from Files", "Edit this guardrail".
- *How the git layer reports*: the shim appends one line to a `refusals` file in its own directory and Rust reads it when a turn ends and on a timer while a guarded session is live. To verify in the slice-1 spike that the directory can be per session without breaking the hash-by-content reuse; if not, git-layer refusals are counted per task only.
An automatic allow is the same shape (`GuardAllowed`), in the same list.

**D10. The pane.** A new `RailView` `"guardrails"` (the roadmap's instrument list names it), per task. Top: the four subjects as rows (Push, Commit, Paths, Commands), each with its control and, under it, the support line for the agent chosen in a small agent switch (default: the task's live agent, else the launcher's): `enforced` / `partly: <gap sentence>` / `noticed afterwards` / `not available for <agent>`. Bottom: the refusals and automatic allows. A line "Applies to the next session" on Push and Commit while a session started before the change is live (the git layer is fixed at spawn; the decision layer is live). The run launch form shows one read-only line when the task has guardrails ("This task: no commits, 2 paths, 1 command refused") with a link to the pane. No placeholder rows: a subject with nothing set shows its control, not an empty state.

**D11. Protected branches, in this spec's reach.** The set is `PROTECTED_TRUNKS` ∪ the remote default branch (`TasksSnapshot.default_branch`) ∪ the task's integration target (`integrationTarget.ts`). What holds it today and after slice 1: an agent that cannot push cannot move them on the remote, and `pushInsteadOf` also rewrites a local path given to `git push`. What does not: `git branch -f main`, `git update-ref`, `git fetch . x:main` from the worktree. Slice 4 adds detection only (their values read before and after a guarded session; a move GitWand did not make is a feed fact with both commits and a link to Restore). "May push, but only its own branch" would need the shim to read refspecs; not proposed (M3).

**D12. "Push held until validated".** With `push: "blocked"` the agent's work reaches the remote only by the user's click in Integration or the Session bar, where the existing refusals apply. This spec adds no new validation step there; it adds the hold. The repository's own step is `beforePush` (task-environment D6), and the two never overlap: the wrapper refuses an agent's `git push` and runs no hook; `beforePush` runs only before a push the workspace makes and never sees an agent's. So with `push: "blocked"` every push of the task passes `beforePush`; with `push: "agent"` an agent's push passes neither. Git's own `pre-push` hook is untouched by both. Scanning the outgoing commits for secrets before that click (an agent's own commits skipped the commit panel's scan) belongs to Integration and is listed as a follow-up, not designed here.

### Shape of the code

- Rust: `commands/guardrails.rs` (store, `Guardrails`, `guard_plan`, matchers, the evaluator `evaluate(session, event, tool, input, cwd) -> Verdict`, the refusal log, commands); `run_push_block.rs` gains a `BlockSet { push, commit }` parameter (name kept or the file renamed `git_guard.rs`: builder's call); `agent_hooks.rs` `handle` routes a guarded `PreToolUse` to the evaluator, and `permission_request` asks it before `hub.hold`; `opencode_run.rs` asks it where a `permission.asked` is put on the hub; `claude_hooks.rs` `hook_command`; `terminal.rs` `SpawnKind::Agent` and `launch_turn`. Shared files, each with a named order: `agent_hooks.rs` (session-attribution slice A adds the event's fields, its B1 the `body_limit` table; this spec's slice 2 comes after A); `run_push_block.rs` (`2026-12-22-v4-commit-identity-design.md` D7 adds the identity entries to the shim's `params`, after slice 1 here); `terminal_open` (see `2026-12-22-v4-session-control-design.md`, Shape of the code, for the five changes to its arguments).
- Commands (each with a typed wrapper in a new `utils/backend-guardrails.ts`, a `commandRegistry.ts` entry and a dev-server route in a new `dev-guardrails.mjs`): `guardrails_get` (`/api/guardrails-get`), `guardrails_set` (`/api/guardrails-set`), `guardrails_defaults_get` / `_set`, `guardrails_events` (`/api/guardrails-events`, the list since an id) and a `guard-event` emit. Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route. Parity (`guardrails` action beside `run-push-block`): path and command matchers on a fixture table, `guard_plan` for every agent × kind × OS, the shim text with the commit refusal and a real `git commit` refused in a temp repository, the `PreToolUse` deny JSON, the new `hook_command("PreToolUse")` string.
- Front (all lazy, workspace chunk): `workspace/guardrails.ts` (types, `guardSupport` table, summary sentence, validation), `workspace/useGuardrails.ts`, `workspace/GuardrailsPane.vue`, `workspace/guardFeed.ts`; edits to `toolRail.ts`, `usePaneView.ts`, `activityFeed.ts` (`guard-refused`, `guard-allowed`), `PermissionCard.vue` (the second control), `ChangesList.vue` (outside-paths mark), `SessionStatusBar.vue`, `RunLaunchForm.vue`, `helpTopics.ts` (a "Guardrails" topic). `map/domains.mjs`: new files and commands in the workspace domain that holds permissions, `FATES` for the pane.
- Strings: `locales/workspace/<code>.ts`, 5 languages. The sentences sent to the agent stay English in Rust, like `DEFAULT_DENY`.

### As built, slice 1 (2026-12-30, branch `v4-task-guardrails`)

Where it departs from the text around it, this section holds.

- **Rules**: `{push, commit}`, each `agent` or `blocked`. A task without rules of its own follows the personal default live; it is not copied when the task is created. The rules are keyed by an id in the task's own git dir (`gitwand/guardrails-id`), not by its path or its id in the task list: they survive a moved worktree and a renamed repository. An id that cannot be read starts no agent. A task archived then restored is a new worktree, without rules of its own. 500 entries at most; past that, those of tasks that are gone make room.
- **Start**: `terminal_open` takes `guarded: bool`, true from the workspace; the tab's folder is the task. The classic interface sends nothing.
- **Refusals are read, not pushed**: each session's wrapper adds a line to its own file (`GITWAND_GUARD_LOG`); the page asks `guardrails_events` every 5 s while an agent is live. The last 50 per folder, in memory.
- **Commands held as commits**: `commit`, `commit-tree`, `cherry-pick`, `revert`, `am`, `history`, `replay`, `fast-import`. `cherry-pick`, `revert` and `am` with `--abort` or `--quit` alone pass (not through `git.cmd`).
- **The wrapper's files** are in GitWand's data folder: the system empties the temp folder while a tab may be open. The refusal log stays in temp, where a sandboxed agent may write.
- **Runs**: push always held; commit held too when the task holds it.
- **Fail closed**: a store that is damaged or newer refuses every agent tab and run (`guardrails-refused: …`, shown as is, not as a missing CLI).
- **While something is held**, git aliases and options the wrapper does not know are refused: either could hide a commit. A rebase step that starts `git commit` itself (reword) is refused as well.
- **Codex**: every agent tab of the workspace gets `--no-daemon` (when its `--help` lists it), guarded or not; a guarded one also gets `-c allow_login_shell=false`. When `codex --help` does not answer, a guarded tab is refused and another starts as before.
- **Support**, which corrects the table below:

| Agent | Push held | Commit held |
|---|---|---|
| Claude Code, Codex, OpenCode | yes | yes |
| Vibe | yes (git's own settings; refusals are not listed) | **no**: it uses the system's git |
| Antigravity | not checked | not checked |

- **Windows**: only the first git of a command is held, not one git starts itself. Not tried there.
- **Why every Codex tab**: tabs that share the server run their commands with the first tab's `GITWAND_SESSION`. Tried on 0.180.0 with a fake local model, a shared server running beside: two `--no-daemon` tabs each kept their own, and hanging up mid-turn dropped the model's request in under 0.1 s, with no Esc before. Closing still sends Esc first, for an older Codex. Left out: a `codex` typed in a shell tab, and the classic interface.

### As built, slice 4 (detection, 2026-12-30, branch `v4-guard-detection`)

- **Two facts**, in `guardrails_events` as `moves`: commits in a task while a live session holds them; a protected branch that moved while any agent session of the workspace is live. Each has the ids before and after, and a count per read (every 5 s).
- **Not built**: the mark on files outside `paths`. There is no `paths` rule before slice 2, so nothing to compare with.
- **Read from git's journals** (`logs/HEAD`, `logs/refs/heads/<name>`), from where they stood when the session started: `guard_moves.rs`, `dev-guard-moves.mjs`. No git process runs unless a protected branch moved. Without journals (reftable, `core.logAllRefUpdates=false`) nothing is seen.
- **GitWand's own commits are left out** by the time they were made: a command that takes `identity` opens a window for as long as it runs (`own_writes.rs`, opened by `RepoDir`; the gate of the dev-server). A commit the person makes in a terminal is listed: the sentence says "by an agent, or by you in a terminal".
- **Protected**: `main`, `master`, the target of `origin/HEAD`, and the branch the task was created from or is stacked on; never the task's own. Left out: a move made in a checkout of that branch (the person, or an agent, working there), a new branch, and a move between two commits a remote already has.
- **Known limits**: a commit made in the same second as one of GitWand's; an agent that goes and works in the checkout of `main`; a shell tab, whose agent is not a session of the guardrails.

### As built, slice 2 (2026-12-31, branch `v4-guardrails-claude`)

- **A hook of its own, not the status hook.** Departs from D6: the installed `PreToolUse` status hook is untouched. A Claude session started while its task has `paths` or `deny` rules gets a second `PreToolUse` hook, in the file its `--settings` names (`claude-guard.json`, or `claude-guard-only.json` when the hooks are installed globally). No environment variable, no refresh of an existing install, nothing changes for a task without such rules.
- **Fails closed.** No answer within 5 s, a refused or oversized request: the call is denied, and the sentence says GitWand did not answer. A session whose settings file cannot be written does not start.
- **`paths`**: `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, on the canonical target. **`deny`**: `Bash`, `PowerShell`, `Monitor`, exact or prefix, on each piece of a compound command. A refusal shown to the person names the file or the rule, never the command, which may hold a secret.
- **Live**: a change applies at once to a session that has the hook. One started without any such rule gets it at its next start, and the pane says so.
- **Store**: `paths` never go into the defaults. The file is version 2 only once such a rule exists, so that 4.0 refuses it rather than ignore a rule.
- **Files outside `paths`** are marked in Files (left over from slice 4), whoever wrote them.
- **Tried** with the real CLI 2.1.358 against a fake local API, through the dev-server: a run, a tab, hooks installed globally, a repository that sets `disableAllHooks`, a 200 kB write, a rule lifted during the session. Not tried: the packaged app, Windows, Linux.
- **Not held**: a script or `bash -c`, a shell command that writes elsewhere, a `claude` typed in a terminal or started by an agent, the four other agents.

## What differs by agent and by OS

| | Push / commit (git layer) | Paths | Commands refused | Allowed without asking |
|---|---|---|---|---|
| **Claude Code**, tab or run | enforced; gaps = the wrapper's known limits | file tools enforced; a shell command is only noticed afterwards | enforced at `PreToolUse` | yes, at `PermissionRequest`; not with a foreign permission hook |
| **OpenCode run** | enforced | to verify in a spike: per-path `edit` rules in the session ruleset (`opencode_rules`), else noticed afterwards | enforced through the bridge (`bash`/`shell` always ask) | yes, through the bridge |
| **OpenCode tab** | enforced | noticed afterwards | not available | not available (its own TUI asks) |
| **Codex run** | enforced; the sandbox already confines writes to the worktree | noticed afterwards | not available in v1 | not applicable (`approval_policy="never"`, it cannot ask) |
| **Codex tab** | enforced | noticed afterwards | not available | not available |
| **Vibe run** | enforced | noticed afterwards | moot: a run refuses every command (`run.levelWriteHintVibe`) | not available |
| **Vibe / Antigravity tab** | enforced | noticed afterwards | not available | not available |

- Codex has hooks of the same shape (`PreToolUse` deny, covering shell and `apply_patch`; learn.chatgpt.com/docs/hooks, read 2026-12-22) and execpolicy `.rules` (`codex exec --help` 0.177.4 lists `--ignore-rules`). Using them needs either a hook the user trusts through Codex's own review, or `--dangerously-bypass-hook-trust`, which the run arguments' "never passed: `--dangerously-*`" rule excludes. Whether hooks run under `codex exec`: to verify in a spike. A later slice, with its own decision.
- **Windows**: the git layer is the `git.cmd` shim without the exec-path mirror, so a command git itself starts finds the real git (the file's known limits); the pane's gap sentence is the Windows one. The Claude hook runs through Git Bash with `curl` (third slice's QA note); the fail-closed branch must be checked there. Codex runs are refused on Windows (`codex_platform_refusal`).
- An agent the user starts by hand in a shell tab: decision layer only, and only for Claude Code with globally installed hooks.

## Failure and edge cases

- Store unreadable, newer version or damaged: `guardrails_get` returns the error; the pane shows it and no controls; guarded spawns for that task are **refused** with the sentence (never "no rules" on a failed read). A task that never had rules is not affected by another task's entry.
- Git layer cannot be set up (`CONFIG_UNREADABLE_SENTENCE`, `OLD_GIT_PUSHURL_SENTENCE`, `SHIM_UNWRITABLE_SENTENCE`): the agent tab does not start and says why, as a run turn already does.
- GitWand quits while a guarded Claude session lives (dev:web, or a run outliving the page): the hook denies ("unreachable") until the endpoint is back. A webview reload does not matter: the evaluator is in Rust.
- More than `MAX_HELD` requests, a body over the cap, a tool with no name: an allow rule is not applied (the request is not held, as today); a `PreToolUse` the endpoint cannot read is denied in a guarded session.
- A task renamed or moved keeps its id; a worktree recreated at the same path is a new task and starts with `defaults`.
- Rules changed while a card is up: the card stays; the next request is evaluated with the new rules.
- Two tabs of one task: one rule set, refusals attributed by session.
- `commit: "blocked"` during "Give the rest to the agent": consistent with that Action ("Do not commit the merge").
- A path rule and a file moved by the agent: the destination is what is checked.
- The Main task: guardrails apply to its agent tabs; runs never start there (`run_cwd`).

## Constraints

Lazy chunk only, main chunk unchanged; no pill-shaped buttons; classic interface untouched (D5, D6); git arguments as arrays; every path through `safe_repo_path`; secrets never in the refusal log (a command is stored as the hook gave it, capped at `REASON_CAP`-like 500 chars, and never sent to telemetry); the hook command must not read a variable Claude Code strips (names with `TOKEN`/`KEY`/`SECRET`/`AUTH`: `GITWAND_GUARD` is safe).

## Proposed slices

1. **Git layer**: `BlockSet`, commit refusal, agent tabs, the store with `push`/`commit` only, the pane with those two rows and honest gaps, refusal count. Spike first: `PATH` and `GIT_CONFIG_PARAMETERS` survival in each agent's interactive tool shells (known for runs only), per-session refusal file.
2. **Claude decision layer**: `PreToolUse` answering, fail closed, `paths` and `deny`, refusals in the feed. Spike: D6's list.
3. **Allow rules** (if M1 says yes): evaluator at `PermissionRequest`, the card's second control, feed lines.
4. **Detection**: outside-paths mark in Files, branch-moved and protected-branch facts.
5. **OpenCode runs** through the bridge; then Codex hooks after their own spike and decision.

## Left to the builder

The exact refused-command list for commit and whether `merge --no-ff` needs a word in the gap sentence; the refusal file's format and reading cadence; whether `run_push_block.rs` is renamed; the pane's layout within the visual language; the summary sentence's wording; how `defaults` is edited (a "Use as my default" action in the pane is enough); dev-server storage location for the store.

## Tests

- Rust unit: matchers (table-driven, including separators, quoting, Unicode, bidi), `guard_plan` exhaustively, store versioning and the "failed read is an error" rule, evaluator order (deny before allow, foreign hook, unnamed tool), shim text and stubs; real temp repositories for commit/push refusals per blocked command, with the repository's own hooks still running.
- Endpoint: a guarded `PreToolUse` gets the deny JSON, an unguarded one gets today's response; the real hook command with the endpoint down prints the deny.
- Parity as listed. Vitest: `guardSupport`, validation, feed grouping, `usePermissionRequests` unaffected by automatic answers, pane states (error, no session, next-session note). `commandRegistry.test.ts` and `appMap.test.ts` cover the additions.

## QA owed

- **dev:web**, on `devlint/gitwant-git-tests`: push and commit blocked in a Claude tab and in a run (refusal sentence seen by the agent, count and feed line seen by the user, the repository's pre-commit hook still runs when commit is allowed); a path rule refusing an `Edit` and a shell write showing the mark in Files; a deny rule on a compound command; an allow rule answering without a card and leaving its feed line; a foreign permission hook; rules edited mid-session; the dev-server stopped under a guarded session (denied, then recovers); the store made unreadable.
- **Tauri packaged**, macOS then Windows and Linux: the git layer in an interactive tab of each agent (Claude, Codex, OpenCode, Vibe, Antigravity); the Windows gap as described; the fail-closed hook through Git Bash; reload with refusals listed.

## Decisions for the maintainer

- **M1. Does "allowed without asking" ship, and how wide?** Recommended: yes, exact commands only, per task, created from a card or the pane, never for known publishing commands. If prefix rules are wanted (`pnpm test` with any arguments), the matcher in D7 applies and the risk is an argument that runs code. If the answer is no, slices 1, 2 and 4 stand alone and guardrails only ever refuse. Part of the same answer: whether an allow rule may answer in a run a Bot started (D8; recommended: no).
- **M2. Default for push in interactive agent tabs.** Recommended: unchanged (`"agent"`, the agent asks as today), with `"blocked"` one click away and settable as the personal default. The other answer makes "push held until validated" true out of the box for every CLI, at the price of changing what existing sessions do and of a block whose Windows form is weaker.
- **M3. "May push its own branch, never a protected one."** Recommended: not built; push is all or nothing per task, protected branches get detection (D11). The other answer needs refspec parsing in the shim and a spike on what it cannot see.
- **M4. A personal default set for new tasks.** Recommended: yes, one template (`defaults`), which may hold push, commit and deny rules but no allow rule. Without it every task starts open and guardrails are set task by task.
- **M5. A repository file (`.gitwand/guardrails`)?** Recommended: not in this spec. If wanted later: read from the main worktree, able only to tighten (never an allow, never lifting a block), shown with its origin; whether a tightening-only file needs trust is the question to settle then.
- **M6. Fail closed when GitWand cannot be reached (D6).** Recommended: yes, for guarded sessions only. The other answer (fail open) keeps a crashed GitWand from stalling an agent but makes every hook-layer rule conditional on the app being up, and the pane would have to say so.
- **M7. Codex and the `--dangerously-bypass-hook-trust` flag.** Recommended: never pass it; Codex stays at git layer + sandbox + detection until a spike shows a trusted-hook path. The other answer gives Codex runs command and path refusals sooner, against the standing "never `--dangerously-*`" rule in `codex_run_args`.
- **M8. Commit blocked: refuse by name, or detect only?** Recommended: both (D3: refuse the five commands, report a moved tip). Detect-only is simpler and never breaks an agent mid-flow, but then "may it commit" is not enforced for any agent.
