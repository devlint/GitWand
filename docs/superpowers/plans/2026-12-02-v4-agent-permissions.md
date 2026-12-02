# v4 Permission Requests (Allow / Deny) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code `PermissionRequest` from a GitWand terminal becomes a pending request the user can Allow (once) or Deny (with a reason) from a card in the tab or from a common Requests panel, while the terminal dialog stays answerable and an answer given there removes the card.

**Architecture:** The loopback hook endpoint of the status slice (`agent_hooks.rs`) holds `PermissionRequest` connections instead of answering 204, registers each in a `PermissionHub` (new `agent_permissions.rs`), emits `agent-permission` to the front, and writes the decision JSON back as the HTTP body, which the new `PermissionRequest` hook command prints to Claude. Resolutions come from the front (`agent_permission_answer`), from the hook's socket closing, from later hook events of the same session, from the PTY exiting, from the hold expiring, or from the front staying detached. `dev:web` mirrors it in `dev-agent-hooks.mjs` + `dev-server.mjs`. The front keeps the pending list in a workspace composable and renders it in a card above the active tab and in a sidebar-opened panel.

**Tech Stack:** Rust (std `TcpStream`, `std::sync::mpsc`, `serde_json`), Tauri 2 events/commands, Vue 3 + TypeScript, Vitest, Node dev-server, the parity probe.

**Spec:** `docs/superpowers/specs/2026-12-02-v4-agent-permissions-design.md` (approved 2026-12-02). Also read the status slice spec `docs/superpowers/specs/2026-12-02-v4-agent-status-design.md` for the code this builds on.

## Global Constraints

- Hold: hook `curl -m 3600`, hook `timeout` 3610; server-side hold `HOLD = 3600 s`. Builder confirms Claude accepts `timeout: 3610` (Task 3); if not, lower both, keeping `timeout = hold + 10`.
- Detach grace `30 s`; held cap `MAX_HELD = 16` (beyond: 204 at once); body limit for `PermissionRequest` (always) and `PostToolUse` (only while that session has a pending request) `1 MiB` (1,048,576 bytes); other events keep 64 KiB.
- Summary caps: command / file path / url / query text `16 KiB` (16,384 chars), JSON `4 KiB` (4,096 chars); `truncated: true` when anything was cut → Allow disabled.
- Not held (204 at once, status event still emitted): no attached front; `tool_name` `AskUserQuestion` or `ExitPlanMode`; body over 1 MiB; cap reached; another `PermissionRequest` hook found (see Task 1).
- Decision JSON, exact: allow `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`; deny `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"<reason>"}}}` (serde-escaped, reason trimmed, capped 500 chars, empty → `Denied from GitWand.`). Never `interrupt`, `updatedInput`, `updatedPermissions`.
- HTTP: a decision is `200` with `Content-Type: application/json` and the JSON body; "no decision" is `204`. A held request is answered at most once.
- Tauri event `agent-permission`: `{ kind: "added", request: PermissionRequestInfo }` | `{ kind: "resolved", requestId, by: "gitwand" | "terminal" | "exited" | "timeout" | "detached" }`.
- `PermissionRequestInfo` (camelCase): `{ requestId: string (32 hex), sessionId: number, toolName: string, summary: { text: string, detail: string | null, lineCount: number | null, truncated: boolean }, receivedAt: number (ms since epoch) }`.
- Commands: `agent_permissions_attach()`, `agent_permissions_detach()`, `agent_permissions_pending() -> PermissionRequestInfo[]`, `agent_permission_answer(requestId, decision: "allow" | "deny", reason?: string) -> "answered" | "notPending"`. Dev routes: `POST /api/agent-permissions-attach`, `POST /api/agent-permissions-detach`, `GET /api/agent-permissions-pending`, `POST /api/agent-permission-answer` (JSON body `{ requestId, decision, reason? }`); the dev SSE stream `/api/agent-hook-events` also carries `event: permission` frames.
- The `PermissionRequest` hook command (marked, guard as the others):
  `if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -f -m 3600 -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: PermissionRequest" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook`
  Matcher `*`, `timeout` 3610. The other events keep their command unchanged.
- Never allow without an explicit click; the card and panel never take focus on their own; no keyboard shortcut for Allow.
- Main chunk budget 1,015 KB (`perf/bundle-check.mjs`), ~328 bytes of room: nothing new imported by the main chunk; new UI in the workspace lazy chunk; `TerminalSurface.vue` is not modified.
- Workspace strings in `src/locales/workspace/<code>.ts` via `tw()`, 5 locales (`en`, `fr`, `es`, `pt-BR`, `zh-CN`) in the same commit as the key. English copy fixed here: `perm.asks` "{0} asks to use {1}", `perm.alsoTerminal` "You can also answer in the terminal.", `perm.allow` "Allow", `perm.deny` "Deny", `perm.reason` "Reason (optional)", `perm.confirmDeny` "Deny", `perm.cancel` "Cancel", `perm.tooLong` "Too long to show in full — answer in the terminal.", `perm.notPending` "Already answered.", `perm.requests` "Requests", `perm.goToTab` "Go to tab", `perm.defaultReason` "Denied from GitWand.", `perm.announce` "Permission request: {0}".
- New files and commands filed in `apps/desktop/map/domains.mjs` (domain of the status slice's agent files; a new `.vue` gets a `FATES` entry) in the task that creates them; do not regenerate `docs/v4/`. Every invoked command gets a `src/utils/commandRegistry.ts` entry and a dev route in the same task.
- `cargo fmt` (in `apps/desktop/src-tauri`) before every commit touching Rust.
- Out of scope: "always allow", editing the input, AskUserQuestion/ExitPlanMode answers, Codex/opencode/Antigravity, the classic interface, surviving an app restart.

## Review Focus

1. **Parallel calls in one session** — two pending Bash requests, or one pending while another tool finishes: a `PostToolUse` closes only the request with the same `tool_name` and canonical `tool_input`. → Task 2 (`post_tool_use_closes_only_the_identical_call`).
2. **The hook killed by Esc in the terminal** — the server notices the socket EOF while holding and resolves `terminal` within ~1 s, without writing a decision. → Task 3 (`client_gone_resolves_terminal`).
3. **A webview reload with a request held** — detach then attach within 30 s keeps the request and `pending` returns it; no attach for 30 s releases it with 204. → Task 2 (`detach_grace`), Task 6 (`reloads the pending list on start`).
4. **A deny reason with quotes, newlines or 2,000 chars** — JSON stays valid, reason capped at 500 chars. → Task 1 (`deny_json_escapes_and_caps`).
5. **A click on a request the terminal already answered** — `notPending`, a short note, no decision written. → Task 2 (`answer_twice_is_not_pending`), Task 7 (`stale click shows the note`).

---

### Task 1: Pure permission helpers (Rust)

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/agent_permissions.rs` (module `mod.rs` entry)
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces:**
- Produces:
  - `pub(crate) struct PermissionSummary { pub text: String, pub detail: Option<String>, pub truncated: bool }` (Serialize camelCase)
  - `pub(crate) fn summarize(tool_name: &str, input: &serde_json::Value, cwd: Option<&Path>) -> PermissionSummary`
  - `pub(crate) enum Decision { Allow, Deny(String) }`; `pub(crate) fn decision_json(d: &Decision) -> String`
  - `pub(crate) fn canonical(v: &Value) -> String` (keys sorted recursively, compact)
  - `pub(crate) fn has_foreign_permission_hook(config_dir: &Path, cwd: &Path) -> bool`
  - `pub(crate) const DEFAULT_DENY: &str = "Denied from GitWand.";`

- [ ] **Step 1: Write failing tests** in the module's `#[cfg(test)]`:
  - `bash_summary`: `summarize("Bash", {"command":"npm i","description":"Install"}, None)` → text `"npm i"`, detail `Some("Install")`, not truncated.
  - `file_tools_are_relative_to_cwd`: Edit/MultiEdit/Write/NotebookEdit with `file_path` `/r/src/a.ts`, cwd `/r` → text `src/a.ts`; outside cwd → absolute; Write detail `"12 lines"` for a 12-line `content`.
  - `web_and_mcp`: WebFetch → `url`; WebSearch → `query`; `mcp__srv__do` → text `"srv · do"`, detail = canonical input JSON.
  - `other_tool_is_compact_json`; `long_command_is_truncated` (16,385 chars → 16,384 kept, `truncated: true`); `long_json_is_truncated` (> 4,096).
  - `allow_json_exact` (string equality with the Global Constraints JSON); `deny_json_escapes_and_caps`: reason `"a\"b\nc"` round-trips through `serde_json::from_str`; a 2,000-char reason → message of 500 chars; `"  "` → `DEFAULT_DENY`.
  - `canonical_ignores_key_order`: `{"b":1,"a":{"d":2,"c":3}}` == `{"a":{"c":3,"d":2},"b":1}`.
  - `foreign_hook_detection` (temp dirs): none → false; user `settings.json` with a marked GitWand `PermissionRequest` only → false; an unmarked one in `settings.local.json` of the config dir → true; in `<cwd>/.claude/settings.json` → true; in `<git root>/.claude/settings.local.json` when cwd is a subfolder of the root (root found by walking up to a `.git` file or dir) → true; unparseable file → false.
- [ ] **Step 2:** `cd apps/desktop/src-tauri && cargo test --lib agent_permissions` → FAIL (module missing).
- [ ] **Step 3: Implement.** Truncation counts chars, not bytes. `has_foreign_permission_hook` reads `settings.json` and `settings.local.json` in `config_dir`, then `.claude/settings.json` and `.claude/settings.local.json` in `cwd` and in its git root (deduped); a file counts when `hooks.PermissionRequest[*].hooks[*].command` has any entry without `claude_hooks::MARKER`. Cache results per `(config_dir, cwd)` for 5 s in a `Mutex<HashMap<..>>` (cache is a separate wrapper `has_foreign_permission_hook_cached`; tests call the uncached function).
- [ ] **Step 4:** `cargo test --lib agent_permissions` → PASS.
- [ ] **Step 5:** file the module in `domains.mjs`; `cd apps/desktop && pnpm exec vitest run src/__tests__/appMap.test.ts` → PASS. `cargo fmt`; commit `feat(agent-permissions): summaries, decision JSON, foreign hook detection`.

### Task 2: The permission hub (Rust, no I/O)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_permissions.rs`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `#[derive(Serialize, Clone)] pub(crate) struct PermissionRequestInfo { request_id: String, session_id: u64, tool_name: String, summary: PermissionSummary, received_at: u64 }` (camelCase)
  - `#[derive(Serialize, Clone)] #[serde(tag = "kind", rename_all = "camelCase")] pub(crate) enum PermissionEvent { Added { request: PermissionRequestInfo }, Resolved { request_id: String, by: ResolvedBy } }` with `ResolvedBy` = `gitwand | terminal | exited | timeout | detached` (lowercase strings).
  - `pub(crate) enum Outcome { Decision(String), NoDecision }`
  - `pub(crate) struct PermissionHub` with `new(sink: impl Fn(PermissionEvent) + Send + Sync + 'static)` and:
    - `attach(&self)`, `detach(&self, now: Instant)`, `is_attached(&self) -> bool`
    - `hold(&self, session_id: u64, tool_name: &str, tool_input: Value, summary: PermissionSummary, now: Instant) -> Option<(String, mpsc::Receiver<Outcome>)>` — `None` when not attached or `MAX_HELD` reached; emits `Added`.
    - `answer(&self, request_id: &str, d: Decision) -> bool` (false = not pending) → sends `Outcome::Decision(decision_json)`, emits `Resolved{gitwand}`.
    - `on_event(&self, session_id: u64, event: &str, call: Option<(&str, &Value)>)` — `PostToolUse` with `call` resolves the oldest pending request of that session whose name and `canonical(input)` match; `UserPromptSubmit` / `Stop` / `SessionEnd` resolve all of the session's; each `NoDecision` + `Resolved{terminal}`.
    - `has_pending(&self, session_id: u64) -> bool`
    - `client_gone(&self, request_id: &str)` → `Resolved{terminal}` (nothing sent).
    - `session_exited(&self, session_id: u64)` → `NoDecision` + `Resolved{exited}`.
    - `tick(&self, now: Instant)` — expires requests older than `HOLD` (`timeout`) and, when detached for ≥ 30 s, all held (`detached`).
    - `pending(&self) -> Vec<PermissionRequestInfo>` oldest first.
  - `pub(crate) static HUB: OnceLock<PermissionHub>` + `install_hub(PermissionHub)` (same pattern as `agent_hooks::install_global`).

- [ ] **Step 1: Failing tests** (sink collects events into a `Mutex<Vec>`): `hold_requires_attach`; `hold_emits_added_and_pending_lists_it`; `answer_allow_sends_decision_json`; `answer_twice_is_not_pending`; `post_tool_use_closes_only_the_identical_call` (two pending Bash `{"command":"rm x"}` / `{"command":"ls"}`; `PostToolUse` Bash `{"command":"ls"}` closes the second only; a `PostToolUse` Bash with different input closes none); `stop_closes_all_of_the_session_only` (another session's request stays); `client_gone_sends_nothing`; `session_exited`; `hold_expires_after_3600s` (via `tick` with a fake `Instant` offset); `detach_grace` (detach at t, `tick(t+29s)` keeps, `attach` then `tick(t+40s)` keeps; detach at t, `tick(t+30s)` resolves `detached`); `cap_is_16`; `request_id_is_32_hex_and_unique`; `event_serializes` (exact JSON of `Added` and `Resolved`).
- [ ] **Step 2:** `cargo test --lib agent_permissions` → FAIL.
- [ ] **Step 3: Implement** with one `Mutex` over a `Vec<Held>` (insertion order = oldest first) plus attach state `{ attached: bool, detached_since: Option<Instant> }`. Sink called outside the lock. Request ids from `getrandom` (16 bytes hex).
- [ ] **Step 4:** → PASS. **Step 5:** `cargo fmt`; commit `feat(agent-permissions): hub of held requests and their resolutions`.

### Task 3: Endpoint holds `PermissionRequest`; commands; hook command (Rust)

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/agent_hooks.rs`, `claude_hooks.rs`, `agent_permissions.rs` (commands), `terminal.rs` (exit → `session_exited`), `lib.rs` (hub install, commands, `on_page_load` Started → `detach`, a 1 s ticker thread calling `HUB.tick`)
- Modify: `apps/desktop/src/utils/commandRegistry.ts`, `apps/desktop/map/domains.mjs`, `apps/desktop/src-tauri/examples/parity_probe.rs` if the claude-hooks parity case lists events

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces: `HOOK_EVENTS` gains `"PermissionRequest"` (8 events); `AgentHookEvent` for `PermissionRequest` carries `tool_name` and `message = "<tool>: <summary.text>"` (cut 500); Tauri commands named in Global Constraints; `claude_hooks::hook_command("PermissionRequest")` returns the Global Constraints string; its group has matcher `*` and `timeout` 3610.

- [ ] **Step 1: Failing tests** in `agent_hooks.rs` (a test hub with its own sink; `bind` gains a hub parameter or reads a test hub — builder's choice, keep `bind(sink)` callers compiling):
  - `permission_request_without_front_is_204_at_once`
  - `permission_request_is_held_and_answered_allow` → client reads `200`, `Content-Type: application/json`, body = allow JSON; `agent-hook` sink got `PermissionRequest` with message `"Bash: npm i"`.
  - `deny_reaches_the_client`
  - `client_gone_resolves_terminal` — client connects, sends the request, drops the socket; `Resolved{terminal}` within 1.5 s.
  - `post_tool_use_releases_with_204` — held Bash `ls`; `PostToolUse` body with same `tool_input` (and a 200 KiB `tool_response`) → held client gets `204`.
  - `ask_user_question_not_held`; `body_over_1_mib_not_held_but_status_emitted`; `post_tool_use_over_64k_without_pending_is_413_headers_only` (unchanged behaviour).
  - `foreign_hook_not_held` (config dir and cwd injected through the request's `cwd` field + a test config dir override).
  - In `claude_hooks.rs`: `permission_hook_command_is_exact`; `gitwand_hooks_has_permission_request_with_timeout_3610`; `an_install_without_permission_request_is_outdated`; `the_permission_hook_prints_the_body_through_curl` (real curl against a tiny `TcpListener` answering `200` with a JSON body → hook stdout equals it); `the_permission_hook_prints_nothing_on_204`; existing `inert_outside_gitwand` / drain tests extended to the new command.
  - In `terminal.rs` tests: a PTY exit calls `session_exited` (or a unit seam around it).
- [ ] **Step 2:** `cargo test --lib -- agent_hooks claude_hooks agent_permissions terminal::tests` → FAIL.
- [ ] **Step 3: Implement.** In `process`, read the body limit per event (Global Constraints). For `PermissionRequest`: parse `tool_name`, `tool_input`, `cwd`; emit the status event; decide hold (Global Constraints list); on hold, wait on the `Receiver` with `recv_timeout(500 ms)` in a loop, and between waits check the socket for EOF with `set_read_timeout(1 ms)` + `peek` (`Ok(0)` = gone → `client_gone`); on `Outcome::Decision(json)` write `200` + body; on `NoDecision` write `204`. A held connection does not count in `MAX_CONNECTIONS` once registered (decrement on hold, the hub's cap bounds it). For `PostToolUse` with a pending request of that session, parse `tool_name`/`tool_input` and call `on_event` with the call; for `UserPromptSubmit`/`Stop`/`SessionEnd`, `on_event` without. Commands answer `"answered"` / `"notPending"`.
- [ ] **Step 4:** tests PASS; then check the real limit: `claude --settings <file with timeout 3610>` starts without a settings error (record the observation in the commit message; adjust per Global Constraints if refused).
- [ ] **Step 5:** registry + `domains.mjs` entries; `cd apps/desktop && pnpm exec vitest run src/utils/__tests__/commandRegistry.test.ts src/__tests__/appMap.test.ts` → PASS; `cargo fmt && cargo test --lib`; commit `feat(agent-permissions): hold PermissionRequest hooks and answer them from the app`.

### Task 4: `dev:web` mirror

**Files:**
- Modify: `apps/desktop/dev-agent-hooks.mjs`, `apps/desktop/dev-server.mjs`
- Test: `apps/desktop/src/__tests__/agentHooks.devserver.test.ts` (extend), `apps/desktop/tests/parity/claude-hooks.test.mjs`, new `apps/desktop/tests/parity/agent-permissions.test.mjs` (summaries + decision JSON, Rust via the parity probe vs `dev-agent-hooks.mjs`)

**Interfaces:**
- Consumes: Global Constraints shapes.
- Produces in `dev-agent-hooks.mjs`: `devSummarize(toolName, input, cwd)`, `devDecisionJson(decision, reason)`, `devCanonical(v)`, `devHasForeignPermissionHook(configDir, cwd)`, `createDevPermissionHub(sink)` with the same methods as Task 2 (camelCase). `devHookCommand("PermissionRequest")` = the Rust string. `dev-server.mjs`: the four routes, `event: permission` SSE frames, held `/hook` responses with EOF via `req.socket.on("close")`, PTY exit → `sessionExited`, a 1 s ticker.

- [ ] **Step 1: Failing tests**: dev-server tests mirroring Task 3's endpoint cases (held allow/deny, client close, `PostToolUse` release, no front → 204, AskUserQuestion, foreign hook, double answer → `notPending`, detach grace with fake timers); parity: summaries and decision JSON for the Task 1 fixtures equal Rust's; `devGitwandHooks()` equals Rust's `gitwand_hooks()`.
- [ ] **Step 2:** `cd apps/desktop && pnpm exec vitest run src/__tests__/agentHooks.devserver.test.ts` → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** `pnpm exec vitest run src/__tests__/agentHooks.devserver.test.ts && (cd src-tauri && cargo build --example parity-probe) && pnpm test:parity -- tests/parity/claude-hooks.test.mjs tests/parity/agent-permissions.test.mjs` → PASS.
- [ ] **Step 5:** commit `feat(dev-web): permission requests in the dev server`.

### Task 5: Front model — API, status, pending store

**Files:**
- Modify: `apps/desktop/src/utils/agentStatus.ts` (+ test), `apps/desktop/src/utils/backend-agent.ts`, `apps/desktop/src/composables/useAgentStatus.ts` (+ test)
- Create: `apps/desktop/src/utils/agentPermissions.ts` (types + pure helpers), `apps/desktop/src/workspace/usePermissionRequests.ts`, tests `src/utils/__tests__/agentPermissions.test.ts`, `src/workspace/__tests__/usePermissionRequests.test.ts`
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces:**
- Consumes: Tasks 3–4 commands/events.
- Produces:
  - `agentStatus.ts`: `HookEventName` gains `"PermissionRequest"`; `applyHook` → `blocked` (source hook) for it.
  - `agentPermissions.ts`: `PermissionSummary`, `PermissionRequestInfo`, `PermissionEvent`, `ResolvedBy` types (Global Constraints shapes); `normalizePermission(raw): PermissionRequestInfo` (Rust `null` ↔ dev `undefined` for `detail`); `notificationLine(info): string` = `"<tool>: <first line of text>"` cut to 200 chars.
  - `backend-agent.ts`: `agentPermissionsAttach(): Promise<void>`, `agentPermissionsDetach(): Promise<void>`, `agentPermissionsPending(): Promise<PermissionRequestInfo[]>`, `agentPermissionAnswer(requestId: string, decision: "allow" | "deny", reason?: string): Promise<"answered" | "notPending">`, `onAgentPermission(cb: (e: PermissionEvent) => void): Promise<() => void>` (Tauri `listen("agent-permission")`; dev: `EventSource` on `/api/agent-hook-events`, `addEventListener("permission")`, same instance-id staleness rule as `onAgentHook`).
  - `useAgentStatus.ts`: `noteAnswered(sessionId: number): void` — a `blocked` tab of that session goes `working` (source hook) and emits a status change with `event: null`.
  - `usePermissionRequests.ts`: `startPermissionRequests(deps: { locate(sessionId: number): { scope: string; tabId: number } | null }): PermissionRequestsApi` where `PermissionRequestsApi = { list: ComputedRef<PendingRequest[]>; forTab(scope: string, tabId: number): PendingRequest[]; answer(requestId: string, decision: "allow" | "deny", reason?: string): Promise<"answered" | "notPending" | "error">; stop(): void }` and `PendingRequest = PermissionRequestInfo & { scope: string | null; tabId: number | null }`. On start: attach, subscribe, then load `pending()` (subscribe first, merge by id). `stop`: unsubscribe, detach. `answer` → on `answered` remove + `noteAnswered`; on `notPending` remove after the caller showed its note (caller's timing).

- [ ] **Step 1: Failing tests**: `applyHook` PermissionRequest → blocked; `notificationLine` cuts; `normalizePermission`; store: added → listed, oldest first; resolved → removed; `reloads the pending list on start` (pending returned by the API before any event is listed, an `added` for the same id is not duplicated); `forTab` maps via `locate`; a request whose session has no tab yet gets `scope: null` and is still in `list`, then appears in `forTab` once `locate` finds it (re-evaluated reactively on tab changes — `locate` reads the reactive session store); `answer allow calls noteAnswered`; `stop detaches`.
- [ ] **Step 2:** `cd apps/desktop && pnpm exec vitest run src/utils/__tests__/agentStatus.test.ts src/utils/__tests__/agentPermissions.test.ts src/workspace/__tests__/usePermissionRequests.test.ts src/composables/__tests__/useAgentStatus.test.ts` → FAIL.
- [ ] **Step 3:** implement. **Step 4:** → PASS, plus `src/__tests__/appMap.test.ts`.
- [ ] **Step 5:** commit `feat(workspace): pending permission requests in the front`.

### Task 6: Card in the tab, Requests panel, notification body

**Files:**
- Create: `apps/desktop/src/workspace/PermissionCard.vue`, `apps/desktop/src/workspace/RequestsPanel.vue`, tests `src/workspace/__tests__/PermissionCard.test.ts`, `src/workspace/__tests__/RequestsPanel.test.ts`
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`, `TaskSidebar.vue`, `useAgentAttention.ts` (+ test), `src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`, `src/utils/workspaceStrings.ts` if keys are typed there, `apps/desktop/map/domains.mjs` (+ `FATES` for both `.vue`)

**Interfaces:**
- Consumes: Task 5 (`startPermissionRequests`, `PendingRequest`, `notificationLine`).
- Produces:
  - `PermissionCard.vue` props `{ request: PendingRequest; agentName: string }`, emits `answer(decision: "allow" | "deny", reason?: string)`; exposes nothing. States: idle → (Deny) reason field + Confirm deny / Cancel (Esc cancels) → busy (buttons disabled) → note `perm.notPending` when the parent passes `stale: true` prop. Allow disabled with `perm.tooLong` when `summary.truncated`. Summary in `<pre>`, collapsed past 6 lines with an expand toggle. No `autofocus`, no programmatic focus. A visually hidden `aria-live="polite"` line `perm.announce` on mount.
  - `RequestsPanel.vue` props `{ requests: PendingRequest[]; labelOf(r): { task: string; repo: string; agent: string } ; now: number }`, emits `answer(requestId, decision, reason?)`, `go(scope, tabId)`, `close`. Renders one `PermissionCard`-like row per request (reuse `PermissionCard` with a header slot for task · repo · agent · waiting time) and a **Go to tab** button; closes on Esc and outside click.
  - `TaskSidebar.vue`: prop `requestCount: number`; header button `perm.requests` with the count badge, shown only when `> 0`; emits `requests`.
  - `WorkspaceBody.vue`: starts `startPermissionRequests({ locate: sessions.tabBySession → { scope, tabId } })` (stop on unmount); renders the active tab's `forTab(selectedPath, activeTabId)` cards between `ClaudeHooksBanner` and the surfaces; renders `RequestsPanel` when opened; Go to tab → `tasks.select` + `sessions.setActive` + close.
  - `useAgentAttention.ts`: for a `blocked` change whose event is `PermissionRequest`, the notification body is the event `message` (already `"<tool>: <summary>"`); unchanged otherwise.

- [ ] **Step 1: Failing tests**: card — Allow emits `answer("allow")`; Deny shows the reason field, Confirm emits `answer("deny", "typed reason")`, empty reason emits `answer("deny", undefined)` (the parent fills `perm.defaultReason`); Esc in the reason cancels; truncated → Allow disabled + `perm.tooLong` shown; no element focused after mount (`document.activeElement === document.body`); `stale click shows the note`. Panel — lists oldest first with task/repo/agent; Go to tab emits `go`; Esc emits `close`. Sidebar — no button at 0, badge `2` at 2. Attention — PermissionRequest body is the event message. i18n — `workspaceStrings.test.ts` (all 5 locales carry every `perm.*` key).
- [ ] **Step 2:** `cd apps/desktop && pnpm exec vitest run src/workspace src/utils/__tests__/workspaceStrings.test.ts` → FAIL.
- [ ] **Step 3:** implement with existing tokens/classes (`.btn`, `.btn--primary`, `.btn--danger`, `.btn--sm`); the deny reason default comes from `tw("perm.defaultReason")` in `WorkspaceBody` when the card emits no reason.
- [ ] **Step 4:** `pnpm exec vitest run src/workspace src/utils src/__tests__/appMap.test.ts && pnpm build:core && pnpm exec vue-tsc --noEmit && pnpm build && node perf/bundle-check.mjs` → PASS within 1,015 KB. If the main chunk grows past the budget, find what the lazy chunk pulled from the main chunk (`GITWAND_BUNDLE_STATS=1 pnpm build`) and stop; do not raise the budget without the maintainer.
- [ ] **Step 5:** commit `feat(workspace): answer permission requests from a card or the Requests panel`.

### Task 7: Docs

**Files:**
- Modify: `ROADMAP.md` (v4.0.0: a "Third slice — permission requests (2026-12-02, not published)" paragraph after the second slice, in its style: what it does, what is held and what is not, the spike's facts, "Left for later slices", "Manual QA owed"; remove "Allow / Deny in the app" from the second slice's later list; the bundle line if the budget moved), `CHANGELOG.md` (Unreleased), `apps/desktop/CLAUDE.md` or `AGENTS.md` only if they describe the hook endpoint's events.

- [ ] **Step 1:** write. **Step 2:** `pnpm -r run test`, `cd apps/desktop/src-tauri && cargo fmt --check && cargo test && cargo clippy --all-targets`, `cd apps/desktop && pnpm test:parity` → all PASS.
- [ ] **Step 3:** commit `docs: permission requests slice in the roadmap and changelog`.

### Task 8: QA with a real `claude` (controller, not a subagent)

Not code. Run `dev:web` (outside the sandbox: ports) or the packaged app, workspace on, and in a task's Claude tab check every case of the spec's Testing › Real `claude` list: Allow from the card; Deny with a reason (shown in the terminal); "Yes" in the terminal → card goes on `PostToolUse`; Esc → card goes at once; background task → notification with the command, tray → task → card; reload with a request pending → card back; classic interface → no hold; a `PermissionRequest` hook in `.claude/settings.local.json` → no card; `claude -p` in a shell tab → card, Allow lets it run. Findings become fix commits with tests.
