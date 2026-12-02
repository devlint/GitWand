# v4 Agent Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every terminal session gets a status (working / blocked / your turn / idle / exited / unknown), from Claude Code hooks when GitWand launched or tracks the agent and from the terminal title otherwise, shown on tabs and task rows, ordered "waiting first" on demand, notified when a background agent starts waiting, and listed in a macOS/Windows tray menu.

**Architecture:** The Rust backend binds a loopback HTTP endpoint (per-run token) and injects `GITWAND_HOOK_URL` / `GITWAND_HOOK_TOKEN` / `GITWAND_SESSION` into every PTY; Claude Code hooks (passed per launch with `--settings`, or installed in `~/.claude/settings.json` with consent) `curl` their events there, and Rust emits `agent-hook` to the front. The front keeps the status on `TerminalTab` (main chunk: fields only); the reducer, the hook subscription, the UI, notifications and the tray sync all live in lazy chunks. `dev:web` mirrors everything in `dev-server.mjs` (a `/hook` endpoint plus an SSE stream).

**Tech Stack:** Rust (std `TcpListener`, `serde_json`, Tauri 2 `tray-icon`), Vue 3 + TypeScript, Vitest, Node dev-server (`dev-server.mjs` + a `dev-agent-hooks.mjs` module), the parity probe.

**Spec:** `docs/superpowers/specs/2026-12-02-v4-agent-status-design.md` (approved 2026-12-02; its decisions are not reopened here).

## Global Constraints

- Statuses: `"working" | "blocked" | "yourTurn" | "idle" | "exited" | "unknown"`; sources: `"hook" | "title" | "process"`. "Waiting" = `blocked` or `yourTurn`.
- Endpoint: binds `127.0.0.1:0`; token = 32 random bytes, hex (64 chars), for the life of the process; `POST /hook` with `Authorization: Bearer <token>`; rejects wrong token (401), non-loopback peers, bodies > 64 KiB (65,536 bytes); answers `204` at once, never holds.
- Tauri event `agent-hook` payload `{ sessionId, event, toolName?, notificationType?, message? }` — nothing else from the hook body is forwarded.
- Env set by the backend on every PTY, after the `WORKTREE_ENV_ALLOWLIST` check (`src-tauri/src/commands/terminal.rs:187-193`), never by callers: `GITWAND_HOOK_URL` (`http://127.0.0.1:<port>/hook`), `GITWAND_HOOK_TOKEN`, `GITWAND_SESSION`.
- The hook command, identical for `--settings` and the global install (only `<Event>` varies):
  `if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_TOKEN" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: <Event>" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook`
- Marker: `# gitwand-managed-hook`. Backup: `settings.json.gitwand-bak`. Settings file: `$CLAUDE_CONFIG_DIR/settings.json` if set, else `~/.claude/settings.json`. A file that does not parse is never rewritten (status `unreadable`).
- Commands: `claude_hooks_install`, `claude_hooks_remove`, `claude_hooks_status` (`installed | outdated | absent | unreadable`), `tray_set_tasks`; Rust → front event `tray-select { taskPath, tabId }`.
- Front dedupe: same session + same event within 250 ms is dropped.
- Notifications only from a hook-sourced status, never from the title or silence; at most one per session per waiting episode. Claude's idle reminder (`Notification` idle kind) is ignored.
- Copy fixed by the spec: "‹task label› — Claude Code needs an answer", "‹task label› — Claude Code finished", "Track Claude Code sessions started by hand", banner buttons **Install** / **Not now** / **Never**, "Waiting first", tray sections **Waiting** / **Working**, fixed items *Mark all as read*, *Show window*, *Settings…*, *Quit GitWand*, row assistive text "needs an answer" / "your turn".
- Main chunk budget `main_max_kb: 1014` (`apps/desktop/perf/bundle-check.mjs`), measured at 1,038,318 bytes: about 530 bytes of room. `useTerminalSessions.ts` gains fields and one lookup only; everything else is in lazy chunks. No budget raise without the maintainer.
- Workspace strings in `apps/desktop/src/locales/workspace/<code>.ts` through `tw()`, all 5 locales (`en`, `fr`, `es`, `pt-BR`, `zh-CN`) in the same commit as the key.
- Every new file under `apps/desktop/src` and every new Tauri command is filed in `apps/desktop/map/domains.mjs` in the task that creates it (a new `.vue` also gets a `FATES` entry); do not regenerate `docs/v4/`.
- Every invoked command gets a `src/utils/commandRegistry.ts` entry and a dev-server route in the same task.
- `cargo fmt` (in `apps/desktop/src-tauri`) before every commit that touches Rust. No hand-edited versions. Tray: macOS and Windows only (Linux: no tray, the command is a no-op).
- Out of this slice: Allow / Deny, Codex hooks, status surviving a restart, notification click-through, tray on Linux.

## Review Focus

Inputs the spec implies but does not test, most likely to bite first; each has a test in its owning task.

1. **`settings.json` is a symlink** (dotfiles managers) — install/remove write through to the link's target and leave the symlink in place; an atomic rename must not replace the link with a regular file. → Task 3 (`install_keeps_a_symlinked_settings_file`), Task 5 (dev mirror).
2. **A matcher group holding both a user's hook and GitWand's** — removal takes GitWand's hook object out of the group and keeps the group with the user's command; only groups/arrays emptied *by the removal* are dropped. → Task 3 (`remove_keeps_a_users_hook_in_a_shared_group`), Task 5 parity fixture `mixed-group`.
3. **A hook event that arrives before the tab knows its session id** (`SessionStart` racing `terminalOpen`'s resolution) — the event is applied once the tab gets that id, within 5 s; later it is dropped. → Task 6 (`applies an event that arrived before the tab had its session id`).
4. **A late `Stop` / `Notification` after the process exited** (curl latency) — `exited` stays, no notification fires. → Task 1 (`exited is final`), Task 8 (`never notifies for an exited tab`).
5. **A renamed tab** (`titleManual: true`) — `setTitleFromShell` drops the shell's title, but the title fallback must still read it for status. → Task 6 (`a renamed tab still gets its status from the title`).

## Decisions this plan takes (builder's calls in the spec, or forced by the code)

- `--settings` gets a **file path** (`dirs::data_local_dir()/gitwand/claude-hooks.json`, rewritten when its content differs), not inline JSON: `claude` is an npm `claude.cmd` batch shim on Windows, where quoted JSON through `cmd` is fragile.
- The endpoint starts **eagerly** in `setup` (a loopback bind costs nothing).
- **`serde_json` gets `preserve_order`**, so the user's key order survives a rewrite (today `mcp_catalog.rs:227` reorders keys); Task 3 stops and reports if that changes any existing test.
- New wrappers go in a new **`src/utils/backend-agent.ts`**, never re-exported from `backend.ts` (which is in the main chunk; `backend.ts:5206-5210` re-exports the other `backend-*.ts`). `commandRegistry.test.ts` scans every `backend*.ts` (`src/utils/__tests__/commandRegistry.test.ts:29-31`).
- Status strings use **`tw()` also in `TerminalSurface.vue`** and Settings (both lazy: `App.vue:80`, `WorkspaceBody.vue:44`), not the main locales the spec's Constraints name for the classic panel: `locales/en.ts` is in the main chunk, which has ~530 bytes left.
- "Never" for the banner and the "Waiting first" toggle are **localStorage keys** (`gitwand-claude-hooks-never`, `gitwand-workspace-waiting-first`), not `AppSettings` fields (those live in the main chunk and need the `SettingsPanel.vue` twin).
- The outdated-hooks silent reinstall runs from the workspace on mount (one code path for Tauri and `dev:web`).
- The tray is created on the first `tray_set_tasks` and removed on page load start (`lib.rs:1347-1355`), so switching back to classic (a reload) drops it.

---

### Task 1: Pure status model

**Files:**
- Create: `apps/desktop/src/utils/agentStatus.ts`
- Modify: `apps/desktop/src/composables/useTerminalSessions.ts:44` (add `export type AgentType = Exclude<TerminalTabType, "shell" | "setup">;`)
- Modify: `apps/desktop/src/workspace/taskSummary.ts:3` (replace the local alias with `export type { AgentType } from "../composables/useTerminalSessions";`)
- Modify: `apps/desktop/map/domains.mjs:598-610` (terminal `files`: add `"utils/agentStatus.ts"`)
- Test: `apps/desktop/src/utils/__tests__/agentStatus.test.ts`

**Interfaces:**
- Consumes: `AgentType` from `useTerminalSessions.ts` (type only).
- Produces (all in `utils/agentStatus.ts`):
  - `type AgentStatus = "working" | "blocked" | "yourTurn" | "idle" | "exited" | "unknown"`
  - `type StatusSource = "hook" | "title" | "process"`
  - `type HookEventName = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Notification" | "Stop" | "SessionEnd"`
  - `interface AgentHookEvent { sessionId: number; event: HookEventName; toolName?: string; notificationType?: string; message?: string }`
  - `interface StatusState { status: AgentStatus; statusSource: StatusSource | null; statusSince: number; hooked: boolean }`
  - `interface TitleReading { status: "working" | "idle" | "blocked" | null; agent: AgentType | null }`
  - `function readTitle(title: string): TitleReading`
  - `function applyHook(s: StatusState, ev: AgentHookEvent, now: number): StatusState` — returns `s` itself when nothing changes
  - `function applyTitle(s: StatusState, r: TitleReading, now: number): StatusState` — same identity rule
  - `function createDeduper(windowMs?: number): (ev: AgentHookEvent, now: number) => boolean` — `true` = keep; default 250
  - `function isWaiting(s: AgentStatus): boolean`

- [ ] **Step 1: Write the failing tests**

```ts
const S0: StatusState = { status: "unknown", statusSource: null, statusSince: 0, hooked: false };
const ev = (event: HookEventName, extra: Partial<AgentHookEvent> = {}): AgentHookEvent => ({ sessionId: 1, event, ...extra });
const at = (status: AgentStatus, hooked = true): StatusState => ({ status, statusSource: "hook", statusSince: 0, hooked });

it("maps each hook event", () => {
  expect(applyHook(S0, ev("SessionStart"), 1).status).toBe("idle");
  expect(applyHook(S0, ev("UserPromptSubmit"), 1).status).toBe("working");
  expect(applyHook(S0, ev("PreToolUse", { toolName: "Bash" }), 1).status).toBe("working");
  expect(applyHook(S0, ev("PreToolUse", { toolName: "AskUserQuestion" }), 1).status).toBe("blocked");
  expect(applyHook(S0, ev("PreToolUse", { toolName: "ExitPlanMode" }), 1).status).toBe("blocked");
  expect(applyHook(S0, ev("PostToolUse"), 1).status).toBe("working");
  expect(applyHook(S0, ev("Stop"), 1).status).toBe("yourTurn");
  expect(applyHook(S0, ev("Stop"), 7)).toMatchObject({ statusSource: "hook", statusSince: 7, hooked: true });
});
it("Notification: only the allow-listed types block (R1, final fix wave)", () => {
  const working = at("working"), done = at("yourTurn");
  for (const t of ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input", "worker_permission_prompt"]) {
    expect(applyHook(working, ev("Notification", { notificationType: t }), 2).status).toBe("blocked");
  }
  for (const t of ["idle_prompt", "auth_success", "agent_completed", "push_notification", "computer_use_enter", "computer_use_exit", "something_new"]) {
    expect(applyHook(done, ev("Notification", { notificationType: t }), 2)).toBe(done);
  }
  expect(applyHook(done, ev("Notification", {}), 2)).toBe(done); // absent type
  expect(applyHook(done, ev("Notification", { message: "Claude needs your permission" }), 2)).toBe(done);
});
it("UserPromptSubmit from yourTurn goes back to working", () => {
  expect(applyHook(at("yourTurn"), ev("UserPromptSubmit"), 3).status).toBe("working");
});
it("SessionEnd goes idle and releases the title fallback", () => {
  const s = applyHook(at("working"), ev("SessionEnd"), 5);
  expect(s).toMatchObject({ status: "idle", hooked: false });
  expect(applyTitle(s, { status: "working", agent: "codex" }, 6).status).toBe("working");
});
it("a title never sets working or a waiting state on a hooked tab", () => {
  const idle = at("idle");
  expect(applyTitle(idle, { status: "working", agent: "claude" }, 9)).toBe(idle);
  expect(applyTitle(idle, { status: "blocked", agent: "antigravity" }, 9)).toBe(idle);
});
it("an idle title clears working or blocked only when changed and 1.5 s after the hook (R2, final fix wave)", () => {
  expect(applyTitle(at("yourTurn"), { status: "idle", agent: "claude" }, 9000, true).status).toBe("yourTurn"); // never
  expect(applyTitle(at("blocked"), { status: "idle", agent: "claude" }, 9000, false).status).toBe("blocked"); // same text
  expect(applyTitle(at("blocked"), { status: "idle", agent: "claude" }, 1500, true).status).toBe("blocked"); // too soon
  for (const st of ["working", "blocked"] as const) {
    expect(applyTitle(at(st), { status: "idle", agent: "claude" }, 1501, true)).toMatchObject({ status: "idle", statusSource: "title", hooked: true });
  }
});
it("an unhooked tab follows the title, the ✋ glyph included", () => {
  expect(applyTitle(S0, { status: "working", agent: "codex" }, 4)).toMatchObject({ status: "working", statusSource: "title" });
  expect(applyTitle(S0, { status: "blocked", agent: "antigravity" }, 4).status).toBe("blocked");
  expect(applyTitle(S0, { status: null, agent: null }, 4)).toBe(S0);
});
it("exited is final", () => {  // Review Focus 4
  const gone: StatusState = { status: "exited", statusSource: "process", statusSince: 1, hooked: true };
  expect(applyHook(gone, ev("Stop"), 2)).toBe(gone);
  expect(applyHook(gone, ev("Notification", { notificationType: "permission_prompt" }), 2)).toBe(gone);
  expect(applyTitle(gone, { status: "working", agent: "claude" }, 2)).toBe(gone);
});
it("reads Claude's titles", () => {
  expect(readTitle("⠂ Fix the login form")).toEqual({ status: "working", agent: "claude" });
  expect(readTitle("✳ Fix the login form")).toEqual({ status: "idle", agent: "claude" });
  expect(readTitle("zsh — ~/repo")).toEqual({ status: null, agent: null });
});
it("dedupes the same session, event and tool within 250 ms only", () => {
  const keep = createDeduper();
  expect(keep(ev("PreToolUse", { toolName: "Bash" }), 0)).toBe(true);
  expect(keep(ev("PreToolUse", { toolName: "Bash" }), 249)).toBe(false);
  expect(keep(ev("PreToolUse", { toolName: "AskUserQuestion" }), 260)).toBe(true); // other tool
  expect(keep({ ...ev("PreToolUse", { toolName: "AskUserQuestion" }), sessionId: 2 }, 261)).toBe(true);
  expect(keep(ev("PreToolUse", { toolName: "Bash" }), 520)).toBe(true);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/utils/__tests__/agentStatus.test.ts`
Expected: FAIL, cannot resolve `../agentStatus`.

- [ ] **Step 3: Implement `utils/agentStatus.ts` with the signatures above**

`Notification` blocks only for an allow-listed `notificationType` (`permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog`, `agent_needs_input`, `worker_permission_prompt`); any other, unknown or absent type changes nothing, whatever the message (R1, final fix wave; it replaced an "unknown counts as blocked" rule with an idle-message fallback). Dedupe key: `sessionId|event|toolName|notificationType`. Title glyphs: braille block U+2800–U+28FF first character → Claude working; `✳` → Claude idle; `✋` → blocked, agent `antigravity`. **Verify against the installed CLIs before finalizing**: run `claude`, `codex`, `agy` in a GitWand terminal with a temporary `console.debug` in `onTitleChange` and record the real titles; add each observed glyph set as a `readTitle` test case (Codex and Antigravity working/idle glyphs are unknown until then; no guess goes in untested). Also check the exact `notification_type` values and idle message in the installed Claude Code (`claude --version`, its hooks docs) and correct the test literals if they differ. The plan pins names as hypotheses, not facts.

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop && pnpm exec vitest run src/utils/__tests__/agentStatus.test.ts src/workspace/__tests__/taskSummary.test.ts src/__tests__/appMap.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/utils/agentStatus.ts apps/desktop/src/utils/__tests__/agentStatus.test.ts apps/desktop/src/composables/useTerminalSessions.ts apps/desktop/src/workspace/taskSummary.ts apps/desktop/map/domains.mjs
git commit -m "feat(terminal): agent status model, hook events and title fallback"
```

---

### Task 2: Rust hook endpoint and PTY env injection

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/agent_hooks.rs` (no Tauri command: not listed in `domains.mjs`, whose `rustModules` require one, `map/resolve.mjs:132-135`)
- Modify: `apps/desktop/src-tauri/src/commands/mod.rs:1-35` (`pub(crate) mod agent_hooks;`)
- Modify: `apps/desktop/src-tauri/src/commands/terminal.rs:342-377` — allocate `id` (`NEXT_ID.fetch_add`, today at :373, *after* `spawn_command` at :347) before the spawn, and apply `agent_hooks::hook_env(id)` after the allow-listed `spec.env` (:343-345)
- Modify: `apps/desktop/src-tauri/src/lib.rs:924-981` (`setup`: start the endpoint with a sink that does `handle.emit("agent-hook", ev)`; on bind failure `eprintln!` and continue)
- Modify: `apps/desktop/src-tauri/Cargo.toml:46-116` (`getrandom = "0.4"` — already compiled via `uuid`, `Cargo.lock` has 0.4.3; check the API name, `getrandom::fill`)
- Test: `#[cfg(test)]` in `agent_hooks.rs`; `terminal.rs` `mod tests` (:847)

**Interfaces:**
- Produces:
  - `pub(crate) const MAX_BODY: usize = 64 * 1024;`
  - `#[derive(Serialize, Clone, Debug, PartialEq)] #[serde(rename_all = "camelCase")] pub(crate) struct AgentHookEvent { pub session_id: u64, pub event: String, pub tool_name: Option<String>, pub notification_type: Option<String>, pub message: Option<String> }` (`message` cut to 500 chars)
  - `pub(crate) const HOOK_EVENTS: [&str; 7] = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SessionEnd"];`
  - `pub(crate) struct HookServer { pub port: u16, pub token: String }` with `pub(crate) fn bind(sink: impl Fn(AgentHookEvent) + Send + Sync + 'static) -> std::io::Result<HookServer>` (accept thread; one short-lived thread per connection; 2 s read timeout)
  - `pub(crate) fn install_global(server: HookServer)` / `pub(crate) fn hook_env(session_id: u64) -> Vec<(String, String)>` (empty when nothing is installed)
  - `pub(crate) fn peer_allowed(addr: &std::net::SocketAddr) -> bool`
  - `#[cfg(test)] pub(crate) fn ensure_global_for_tests() -> (u16, String)`

- [ ] **Step 1: Write the failing tests** (real sockets, raw HTTP/1.1 written with `TcpStream`)

```rust
#[test] fn accepts_a_good_event_and_answers_204() {
    // bind with an mpsc sink; POST /hook, Bearer <token>, X-GitWand-Session: 7, X-GitWand-Event: Notification,
    // body {"session_id":"abc","transcript_path":"/x","notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}
    assert!(response.starts_with("HTTP/1.1 204"));
    assert_eq!(rx.recv_timeout(SECS_2).unwrap(), AgentHookEvent { session_id: 7, event: "Notification".into(), tool_name: None,
        notification_type: Some("permission_prompt".into()), message: Some("Claude needs your permission to use Bash".into()) });
}
#[test] fn wrong_or_missing_token_is_401_and_emits_nothing() { /* both cases: starts_with("HTTP/1.1 401"), rx empty after 300 ms */ }
#[test] fn body_over_64_kib_is_413() { /* Content-Length 65537 → 413, no event; 65536 bytes of valid JSON padding → 204 */ }
#[test] fn bad_requests() { /* GET /hook → 405; POST /other → 404; session "x" → 400; event "Foo" → 400; no Content-Length → 411; no event in any case */ }
#[test] fn peer_allowed_is_loopback_only() {
    assert!(peer_allowed(&"127.0.0.1:5".parse().unwrap()));
    assert!(peer_allowed(&"[::1]:5".parse().unwrap()));
    assert!(!peer_allowed(&"192.168.1.2:5".parse().unwrap()));
}
#[test] fn token_is_64_hex_and_differs_per_bind() { /* two binds: len 64, all ascii hexdigit, a != b */ }
// terminal.rs tests:
#[test] fn session_env_carries_the_hook_variables() {
    let (port, token) = crate::commands::agent_hooks::ensure_global_for_tests();
    // spawn_session(sh("printf '%s|%s|%s' \"$GITWAND_SESSION\" \"$GITWAND_HOOK_URL\" \"$GITWAND_HOOK_TOKEN\"")) → id
    assert!(out.contains(&format!("{id}|http://127.0.0.1:{port}/hook|{token}")));
}
#[test] fn callers_cannot_set_the_hook_variables() {
    // env {"GITWAND_HOOK_URL": "http://evil"} → Err containing "GITWAND_HOOK_URL"
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop/src-tauri && cargo test --lib -- agent_hooks session_env_carries callers_cannot_set`
Expected: compile error, module `agent_hooks` not found.

- [ ] **Step 3: Implement `agent_hooks.rs` and the `terminal.rs` / `lib.rs` changes**

Token compare in constant time (xor fold). Only `tool_name`, `notification_type`, `message` are read from the body (`serde_json::Value`); a body that is not a JSON object → 400. Peer checked with `peer_allowed` before reading. Emission uses `tauri::Emitter`.

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop/src-tauri && cargo test --lib -- agent_hooks terminal::tests`
Expected: PASS, the existing terminal tests included.

- [ ] **Step 5: Commit**

```bash
cd apps/desktop/src-tauri && cargo fmt && cd -
git add apps/desktop/src-tauri/src/commands/agent_hooks.rs apps/desktop/src-tauri/src/commands/mod.rs apps/desktop/src-tauri/src/commands/terminal.rs apps/desktop/src-tauri/src/lib.rs apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.lock
git commit -m "feat(terminal): loopback hook endpoint and hook env on every session"
```

---

### Task 3: Claude Code hooks: command, settings merge, install / remove / status

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/claude_hooks.rs`
- Modify: `apps/desktop/src-tauri/src/commands/mod.rs` (`pub(crate) mod claude_hooks;`)
- Modify: `apps/desktop/src-tauri/src/lib.rs:1333-1336` (register the three commands after `terminal_close`) and near `:301` (add `pub fn claude_hooks_parity(action: String, config_dir: String) -> Result<serde_json::Value, String>`, `action` ∈ `install | remove | status`)
- Modify: `apps/desktop/src-tauri/Cargo.toml` (`serde_json = { version = "1", features = ["preserve_order"] }`)
- Modify: `apps/desktop/map/domains.mjs:569-574` (worktrees `rustModules`: add `"commands/claude_hooks.rs"`)
- Test: `#[cfg(test)]` in `claude_hooks.rs` (temp dirs)

**Interfaces:**
- Consumes: `HookServer::bind`, `HOOK_EVENTS` (Task 2).
- Produces:
  - `pub(crate) const MARKER: &str = "# gitwand-managed-hook";`
  - `pub(crate) fn hook_command(event: &str) -> String`
  - `pub(crate) fn gitwand_hooks() -> serde_json::Value` — the `hooks` object: per event, one group `{ "hooks": [{ "type": "command", "command": hook_command(e), "timeout": 5 }] }`, plus `"matcher": "*"` on `PreToolUse` / `PostToolUse`
  - `pub(crate) fn launch_settings() -> serde_json::Value` = `{ "hooks": gitwand_hooks() }`
  - `pub(crate) fn config_dir(env: impl Fn(&str) -> Option<String>, home: Option<PathBuf>) -> Option<PathBuf>`
  - `#[derive(Serialize, Clone, Copy, Debug, PartialEq)] #[serde(rename_all = "camelCase")] pub(crate) enum HooksState { Installed, Outdated, Absent, Unreadable }`
  - `#[derive(Serialize, Clone, Debug)] #[serde(rename_all = "camelCase")] pub(crate) struct ClaudeHooksStatus { pub state: HooksState, pub path: String, pub planned: serde_json::Value }` (`planned` = `gitwand_hooks()`, the disclosure)
  - `pub(crate) fn install_in(dir: &Path) -> Result<ClaudeHooksStatus, String>`, `remove_in(dir: &Path) -> Result<ClaudeHooksStatus, String>`, `status_in(dir: &Path) -> ClaudeHooksStatus`
  - `#[tauri::command] pub(crate) fn claude_hooks_status() -> Result<ClaudeHooksStatus, String>`, `claude_hooks_install()`, `claude_hooks_remove()` (same return; `Err` only when no config dir can be found)

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn hook_command_is_the_specs_string() {
    assert_eq!(hook_command("Stop"), r#"if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_TOKEN" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: Stop" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook"#);
}
#[test] fn config_dir_follows_claude_config_dir() { /* set → that dir; unset or "" → home/.claude */ }
#[test] fn install_creates_a_missing_file() { /* state Installed; file == {"hooks": gitwand_hooks()}; no .gitwand-bak */ }
#[test] fn install_keeps_other_keys_hooks_and_order() {
    // fixture {"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]},"zz":1}
    // → "model" still before "hooks" before "zz" in the written text; Stop = [user group, gitwand group]; backup == fixture bytes
}
#[test] fn install_replaces_outdated_entries() { /* fixture with a marked older command → status Outdated before; after: exactly one marked hook per event, Installed */ }
#[test] fn unreadable_file_is_never_written() {
    // "{ not json" and "[]" → status Unreadable; install_in → Ok(state Unreadable); bytes unchanged; no backup, no temp file
}
#[test] fn remove_drops_only_what_it_emptied() {
    // fixture: GitWand hooks + a pre-existing "SessionEnd": [] → after remove: no marked hook anywhere, "SessionEnd": [] still there,
    // the other GitWand-only event arrays gone; state Absent
}
#[test] fn remove_keeps_a_users_hook_in_a_shared_group() {  // Review Focus 2
    // {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"},{"type":"command","command":"old # gitwand-managed-hook"}]}]}}
    // → {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}
}
#[cfg(unix)] #[test] fn install_keeps_a_symlinked_settings_file() {  // Review Focus 1
    // dir/settings.json -> other/real.json; install → symlink_metadata(settings.json).file_type().is_symlink(); real.json holds the hooks
}
#[test] fn writes_are_atomic() { /* after install: no "settings.json.gitwand-tmp" in dir */ }
#[cfg(unix)] #[test] fn the_hook_command_reaches_the_endpoint_through_curl() {
    // skip (return) if `curl` is not on PATH. HookServer::bind(mpsc); sh -c hook_command("Stop") with env URL/token/GITWAND_SESSION=3,
    // stdin {"hook_event_name":"Stop"} → exit 0, stdout empty, event { session_id: 3, event: "Stop" }
}
#[cfg(unix)] #[test] fn the_hook_command_is_inert_outside_gitwand() { /* env_clear + PATH: exit 0, empty stdout, < 500 ms */ }
#[cfg(unix)] #[test] fn the_hook_command_survives_a_closed_endpoint() { /* URL to a freed port: exit 0, < 3 s */ }
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop/src-tauri && cargo test --lib claude_hooks`
Expected: compile error, module not found.

- [ ] **Step 3: Implement `claude_hooks.rs`, register the commands, enable `preserve_order`**

Write = resolve the target (`std::fs::canonicalize` when the path is a symlink), write `<target>.gitwand-tmp` next to it, rename over the target; backup = previous bytes to `settings.json.gitwand-bak` in the config dir. Output: `serde_json::to_string_pretty` plus a trailing `\n`. Create the config dir when missing. **Verify with the installed `claude`** that this settings shape loads (`claude --debug` lists the hooks) and whether hooks are awaited; if awaited on `PreToolUse`, lower `-m 2` only after asking the maintainer (it is the spec's value).

- [ ] **Step 4: Run to verify they pass, then the whole Rust suite for `preserve_order`**

Run: `cd apps/desktop/src-tauri && cargo test --lib claude_hooks && cargo test`
Expected: PASS. If an existing test fails only because of key order, stop and report it to the maintainer before going on.

- [ ] **Step 5: Commit**

```bash
cd apps/desktop/src-tauri && cargo fmt && cd -
git add apps/desktop/src-tauri apps/desktop/map/domains.mjs
git commit -m "feat(agents): install, remove and check GitWand's Claude Code hooks"
```

---

### Task 4: `--settings` for Claude sessions GitWand launches

**Files:**
- Modify: `apps/desktop/src-tauri/src/commands/terminal.rs:271-291` (the `"claude"` arm: add the args from `agent_args`)
- Modify: `apps/desktop/src-tauri/src/commands/claude_hooks.rs` (launch file, current-global check)
- Test: `claude_hooks.rs` and `terminal.rs` tests

**Interfaces:**
- Consumes: `launch_settings`, `status_in`, `config_dir` (Task 3).
- Produces:
  - `pub(crate) fn launch_settings_path_in(dir: &Path) -> Option<PathBuf>` (writes `claude-hooks.json` = `launch_settings()` when absent or different; `None` on I/O error) and `launch_settings_path() -> Option<PathBuf>` on `dirs::data_local_dir()/gitwand`
  - `pub(crate) fn global_hooks_current() -> bool` (= `status_in(config dir).state == Installed`)
  - `pub(crate) fn agent_args(agent: &str, global_current: bool, settings: Option<&Path>) -> Vec<String>` in `terminal.rs`

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn agent_args_only_for_claude_without_current_global_hooks() {
    let p = Path::new("/d/claude-hooks.json");
    assert_eq!(agent_args("claude", false, Some(p)), vec!["--settings".to_string(), "/d/claude-hooks.json".into()]);
    assert!(agent_args("claude", true, Some(p)).is_empty());
    assert!(agent_args("claude", false, None).is_empty());
    assert!(agent_args("codex", false, Some(p)).is_empty());
}
#[test] fn launch_file_holds_the_launch_settings() {
    // launch_settings_path_in(tmp) → file parses to launch_settings(); a stale file is rewritten
}
#[test] fn global_current_only_when_installed() { /* Installed → true; Outdated, Absent, Unreadable → false (via a status_in-based helper on a temp dir) */ }
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop/src-tauri && cargo test --lib -- agent_args launch_file global_current`
Expected: compile errors.

- [ ] **Step 3: Implement**, calling `global_hooks_current()` and `launch_settings_path()` only in the `"claude"` arm (one small file read per Claude launch).

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop/src-tauri && cargo test --lib -- claude_hooks terminal::tests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
cd apps/desktop/src-tauri && cargo fmt && cd -
git add apps/desktop/src-tauri/src/commands
git commit -m "feat(agents): Claude sessions launched by GitWand get its hooks with --settings"
```

---

### Task 5: Dev-server mirror, wrappers and parity

**Files:**
- Create: `apps/desktop/dev-agent-hooks.mjs` (shared with `dev-server.mjs`, like `dev-worktree-processes.mjs`)
- Create: `apps/desktop/src/utils/backend-agent.ts`
- Modify: `apps/desktop/dev-server.mjs` — a token at startup (`randomBytes(32).toString("hex")`); `POST /hook` (outside `/api`, before the `/api` routes); `GET /api/agent-hook-events` (SSE, a `Set` of open responses, no `{id}` first message); `GET /api/claude-hooks-status`, `POST /api/claude-hooks-install`, `POST /api/claude-hooks-remove` (the two POSTs behind `rejectCrossOrigin`, `:2727`; config dir read from `process.env` at request time); PTY env in `/api/terminal-open` (`:11729`) and `/api/worktree-run-hook` (`:11778`) gets the three `GITWAND_*` vars; `/api/terminal-open` passes `["--settings", path]` for `agent === "claude"` unless the global hooks are installed
- Modify: `apps/desktop/src/utils/commandRegistry.ts:316` (three entries with their routes)
- Modify: `apps/desktop/src-tauri/examples/parity_probe.rs:35-56,302` (`claude-hooks` subcommand: `{ action, configDir }` → `claude_hooks_parity`; add it to the usage list)
- Modify: `apps/desktop/map/domains.mjs:548-568` (worktrees `files`: `"utils/backend-agent.ts"`)
- Test: `apps/desktop/src/__tests__/agentHooks.devserver.test.ts`, `apps/desktop/tests/parity/claude-hooks.test.mjs`

**Interfaces:**
- Consumes: Rust `hook_command`, `claude_hooks_parity` (Task 3); `AgentHookEvent` (Task 1).
- Produces:
  - `dev-agent-hooks.mjs`: `HOOK_MARKER`, `HOOK_EVENTS`, `devHookCommand(event: string): string`, `devGitwandHooks(): object`, `devClaudeConfigDir(env?, home?): string`, `devClaudeHooksStatus(dir)`, `devClaudeHooksInstall(dir)`, `devClaudeHooksRemove(dir)` (same `{ state, path, planned }` as Rust), `devLaunchSettingsPath(dir): string | null`, `devHookOutcome({ method, path, headers, body, token, remoteAddress }): { status: number, event?: AgentHookEvent }`
  - `backend-agent.ts`: `type ClaudeHooksState = "installed" | "outdated" | "absent" | "unreadable"`, `interface ClaudeHooksStatus { state: ClaudeHooksState; path: string; planned: Record<string, unknown> }`, `claudeHooksStatus(): Promise<ClaudeHooksStatus>`, `claudeHooksInstall(): Promise<ClaudeHooksStatus>`, `claudeHooksRemove(): Promise<ClaudeHooksStatus>`, `onAgentHook(cb: (ev: AgentHookEvent) => void): Promise<() => void>` (Tauri: dynamic `import("@tauri-apps/api/event")` + `listen("agent-hook")`, as `WorkspaceBody.vue:322`; dev: `EventSource` on `/api/agent-hook-events`)

- [ ] **Step 1: Write the failing tests**

```ts
// agentHooks.devserver.test.ts
it("builds the same command as Rust", () => {
  expect(devHookCommand("Stop")).toBe(`if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_TOKEN" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: Stop" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook`);
});
it("answers the hook like Rust", () => {
  const ok = devHookOutcome({ method: "POST", path: "/hook", token: "t", remoteAddress: "127.0.0.1",
    headers: { authorization: "Bearer t", "x-gitwand-session": "7", "x-gitwand-event": "Stop" }, body: '{"transcript_path":"/x"}' });
  expect(ok).toEqual({ status: 204, event: { sessionId: 7, event: "Stop" } });
  expect(devHookOutcome({ ...base, headers: { ...h, authorization: "Bearer nope" } }).status).toBe(401);
  expect(devHookOutcome({ ...base, body: "x".repeat(65537) }).status).toBe(413);
  expect(devHookOutcome({ ...base, method: "GET" }).status).toBe(405);
  expect(devHookOutcome({ ...base, remoteAddress: "192.168.1.2" }).status).toBe(403);
});
it("never rewrites an unreadable file, keeps a symlink and a shared group", () => { /* the Task 3 fixtures, on temp dirs */ });
it("keeps backend-agent out of the main chunk", () => {
  expect(readFileSync(resolve(__dirname, "../utils/backend.ts"), "utf-8")).not.toMatch(/backend-agent/);
});
```

```js
// tests/parity/claude-hooks.test.mjs — one dev-server started with CLAUDE_CONFIG_DIR=devDir; probe env CLAUDE_CONFIG_DIR=probeDir
// fixtures: absent, "{}", other-hooks, outdated, invalid ("{ not json"), mixed-group
for (const f of FIXTURES) it(`install, status, remove: ${f.name}`, async () => {
  // copy fixture into both dirs → POST /api/claude-hooks-install vs runProbe("claude-hooks", { action: "install", configDir: probeDir })
  // expect same state; byte-identical settings.json and settings.json.gitwand-bak (or both absent)
  // then status (same state), then remove → byte-identical settings.json
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/__tests__/agentHooks.devserver.test.ts`
Expected: FAIL, `dev-agent-hooks.mjs` not found.

- [ ] **Step 3: Implement the module, the routes, the wrappers, the registry entries and the probe subcommand**

Pretty-print with `JSON.stringify(v, null, 2) + "\n"` (matches `to_string_pretty`; keep fixtures free of floats). `devHookOutcome` returns 403 for a non-loopback peer (Rust drops the connection: the parity is "no event").

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop && pnpm exec vitest run src/__tests__/agentHooks.devserver.test.ts src/utils/__tests__/commandRegistry.test.ts src/__tests__/appMap.test.ts && (cd src-tauri && cargo build --example parity-probe) && pnpm test:parity -- tests/parity/claude-hooks.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
cd apps/desktop/src-tauri && cargo fmt && cd -
git add apps/desktop/dev-agent-hooks.mjs apps/desktop/dev-server.mjs apps/desktop/src/utils/backend-agent.ts apps/desktop/src/utils/commandRegistry.ts apps/desktop/src/__tests__/agentHooks.devserver.test.ts apps/desktop/tests/parity/claude-hooks.test.mjs apps/desktop/src-tauri/examples/parity_probe.rs apps/desktop/map/domains.mjs
git commit -m "feat(agents): dev-server hook endpoint, Claude hooks routes and parity"
```

---

### Task 6: Status on terminal tabs (shared session store)

**Files:**
- Modify: `apps/desktop/src/composables/useTerminalSessions.ts:67-79` (fields), `:166-176` (initial values), `:206-209` (exit → `exited`/`process`), new `tabBySession`, `:401-420` (return it). Type imports only (`import type`).
- Create: `apps/desktop/src/composables/useAgentStatus.ts` (lazy: imported by `TerminalSurface.vue` only)
- Modify: `apps/desktop/src/components/terminal/TerminalSurface.vue` (setup: `void startAgentStatus()`; `:305-307`: also `applyTitleToTab(props.scope, tab.id, title)`)
- Modify: `apps/desktop/map/domains.mjs:598-610` (terminal `files`: `"composables/useAgentStatus.ts"`)
- Test: `apps/desktop/src/composables/__tests__/useTerminalSessions.test.ts`, `apps/desktop/src/composables/__tests__/useAgentStatus.test.ts` (mock `../../utils/backend-agent`'s `onAgentHook` to capture the callback, and the terminal wrappers as the existing test does at `:4-9`)

**Interfaces:**
- Consumes: Task 1 (`applyHook`, `applyTitle`, `readTitle`, `createDeduper`, types); Task 5 (`onAgentHook`).
- Produces:
  - `TerminalTab` gains `status: AgentStatus; statusSource: StatusSource | null; statusSince: number; agentSeen: AgentType | null; hooked: boolean` (agent tabs: `agentSeen` = their type at open; shell/setup: `null`; `status: "unknown"`)
  - `tabBySession(sessionId: number): { scope: string; tab: TerminalTab } | null` on `useTerminalSessions()`
  - `useAgentStatus.ts`: `startAgentStatus(): Promise<void>` (idempotent), `handleHookEvent(ev: AgentHookEvent, now?: number): void`, `applyTitleToTab(scope: string, tabId: number, title: string): void`, `interface StatusChange { scope: string; tab: TerminalTab; prev: AgentStatus; event: AgentHookEvent | null }`, `onStatusChange(cb: (c: StatusChange) => void): () => void`, `__resetAgentStatusForTests(): void`
  - A hook event naming a shell tab sets `agentSeen: "claude"`; a title reading with an agent sets it when still `null`.

- [ ] **Step 1: Write the failing tests**

```ts
it("starts unknown and knows its agent", async () => {
  const c = await s.openTab("/r", "/r", () => {}, { type: "claude" });
  expect(c).toMatchObject({ status: "unknown", statusSource: null, agentSeen: "claude", hooked: false });
  expect((await s.openTab("/r", "/r", () => {})).agentSeen).toBeNull();
});
it("an exit makes it exited, from the process", () => { /* spawn option calling onExit(0) → status "exited", statusSource "process" */ });
it("finds a tab by session id", async () => {
  const t = await s.openTab("/r", "/r", () => {}); // terminalOpen mock → 42
  expect(s.tabBySession(42)).toEqual({ scope: "/r", tab: t });
  expect(s.tabBySession(7)).toBeNull();
});
// useAgentStatus.test.ts
it("applies a hook event and tells listeners once per change", () => {
  handleHookEvent({ sessionId: 42, event: "UserPromptSubmit" }, 1000);
  handleHookEvent({ sessionId: 42, event: "UserPromptSubmit" }, 1100); // deduped
  expect(tab).toMatchObject({ status: "working", statusSource: "hook", hooked: true });
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ scope: "/r", prev: "unknown", event: { event: "UserPromptSubmit" } });
});
it("a Claude hook in a shell tab marks it as Claude", () => { /* agentSeen "claude" */ });
it("applies an event that arrived before the tab had its session id", () => {  // Review Focus 3
  vi.useFakeTimers();
  handleHookEvent({ sessionId: 99, event: "SessionStart" }, Date.now());
  // then a tab whose spawn resolves with 99 after 800 ms → after advancing 1 s: status "idle"
  // an event for session 100 with no tab: dropped after 5 s (a tab getting 100 at 6 s stays "unknown")
});
it("a renamed tab still gets its status from the title", () => {  // Review Focus 5
  s.renameTab("/r", tab.id, "mine");
  applyTitleToTab("/r", tab.id, "⠂ Working on it");
  expect(tab).toMatchObject({ title: "mine", status: "working", statusSource: "title" });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/composables/__tests__/useTerminalSessions.test.ts src/composables/__tests__/useAgentStatus.test.ts`
Expected: FAIL (`tabBySession` undefined, module missing).

- [ ] **Step 3: Implement**

Pending events: a module `Map<sessionId, {ev, at}>`, retried by one 500 ms timer that runs only while the map is non-empty, entries dropped after 5 s. `startAgentStatus` subscribes once (`onAgentHook`) and never throws (a failed subscribe logs and leaves the title fallback).

- [ ] **Step 4: Run to verify they pass, and measure the main chunk now**

Run: `cd apps/desktop && pnpm exec vitest run src/composables src/utils/__tests__/agentStatus.test.ts src/__tests__/appMap.test.ts && pnpm build:core && pnpm build && node perf/bundle-check.mjs`
Expected: PASS; `Main: … KB (budget 1014 KB)` passes. If not, stop and report the byte count (do not raise the budget).

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/composables apps/desktop/src/components/terminal/TerminalSurface.vue apps/desktop/map/domains.mjs
git commit -m "feat(terminal): sessions carry a status from hooks, the title and the process"
```

---

### Task 7: Status in the workspace: tab mark, task rows, "Waiting first"

**Files:**
- Modify: `apps/desktop/src/workspace/taskSummary.ts:5-26` (summary gains status), add `orderWaitingFirst`, `waitingMinutes`
- Create: `apps/desktop/src/workspace/useWaitingFirst.ts`, `apps/desktop/src/workspace/useWaitingClock.ts`
- Modify: `apps/desktop/src/workspace/TaskRow.vue:35-42,59-64` (mark, minutes, spoken text), `apps/desktop/src/workspace/TaskSidebar.vue:33,37-73` (toggle in the groups' top, ordering per group), `apps/desktop/src/workspace/WorkspaceBody.vue:99-101,421-434` (clock, props)
- Modify: `apps/desktop/src/components/terminal/TerminalSurface.vue:600-604` (status mark before the title, tooltip; an `exited` tab style — none exists today) and `utils/agentStatus.ts` (`tabMark`)
- Modify: `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Modify: `apps/desktop/map/domains.mjs` (worktrees `files`: the two new composables)
- Test: `src/workspace/__tests__/taskSummary.test.ts`, `src/workspace/__tests__/useWaitingFirst.test.ts`, `src/workspace/__tests__/useWaitingClock.test.ts` (jsdom), `src/utils/__tests__/agentStatus.test.ts`

**Interfaces:**
- Consumes: Task 6 tab fields; `TerminalTab`.
- Produces:
  - `SessionSummary` gains `status: "blocked" | "yourTurn" | "working" | "idle" | null; since: number | null; tabId: number | null` (the deciding tab: highest rank `blocked > yourTurn > working > idle`, oldest `statusSince` within it; dead tabs, `exited`, `unknown` ignored). `TaskSidebar.vue:33` `NO_SESSION` gets `status: null, since: null, tabId: null`.
  - `orderWaitingFirst(tasks: Task[], summaries: Record<string, SessionSummary>, on: boolean): Task[]` (stable when off; on: blocked oldest first, then yourTurn oldest first, then the rest in their order — within one repository group)
  - `waitingMinutes(since: number, now: number): number` (floor)
  - `tabMark(status: AgentStatus): "working" | "blocked" | "yourTurn" | "exited" | null`
  - `createWaitingFirst(storage: Pick<Storage, "getItem" | "setItem">): { on: Ref<boolean>; toggle(): void }`, `WAITING_FIRST_KEY = "gitwand-workspace-waiting-first"`; `useWaitingFirst()` singleton on `localStorage`
  - `useWaitingClock(active: () => boolean, intervalMs = 30_000): Ref<number>` — ticks only while `active()` and `!document.hidden`, re-arms on `visibilitychange`
  - Keys (en): `"status.working": "Working"`, `"status.blocked": "Needs an answer"`, `"status.yourTurn": "Your turn"`, `"status.exited": "Exited"`, `"status.since": "since {0}"`, `"status.fromHooks": "from Claude Code hooks"`, `"status.fromTitle": "from the terminal title"`, `"status.fromProcess": "the process ended"`, `"row.needsAnswer": "needs an answer"`, `"row.yourTurn": "your turn"`, `"row.waitedMinutes": "{0} min"`, `waitingFirst: "Waiting first"`

- [ ] **Step 1: Write the failing tests**

```ts
it("a row takes its most urgent tab, oldest first", () => {
  const sum = summarizeSessions([tab({ status: "working", statusSince: 1 }), tab({ status: "yourTurn", statusSince: 2 }),
    tab({ id: 30, status: "blocked", statusSince: 30 }), tab({ id: 10, status: "blocked", statusSince: 10 })]);
  expect(sum).toMatchObject({ status: "blocked", since: 10, tabId: 10 });
  expect(summarizeSessions([tab({ status: "working" }), tab({ status: "idle" })]).status).toBe("working");
  expect(summarizeSessions([tab({ status: "exited", alive: false }), tab({ status: "unknown" })]).status).toBeNull();
});
it("orders waiting first only when on", () => {
  // a idle, b yourTurn@5, c blocked@9, d blocked@3, e yourTurn@1
  expect(orderWaitingFirst(tasks, sums, false).map(p)).toEqual(["a", "b", "c", "d", "e"]);
  expect(orderWaitingFirst(tasks, sums, true).map(p)).toEqual(["d", "c", "e", "b", "a"]);
});
it("persists the toggle and survives a broken storage", () => {
  const st = memoryStorage(); const w = createWaitingFirst(st);
  expect(w.on.value).toBe(false); w.toggle();
  expect(st.getItem(WAITING_FIRST_KEY)).toBe("1"); expect(createWaitingFirst(st).on.value).toBe(true);
  expect(() => createWaitingFirst(throwingStorage()).toggle()).not.toThrow();
});
it("the clock sleeps while nothing waits or the page is hidden", () => { /* fake timers: active false → value unchanged after 60 s; active true → advances; hidden → unchanged */ });
it("tab marks", () => {
  expect(tabMark("idle")).toBeNull(); expect(tabMark("unknown")).toBeNull(); expect(tabMark("blocked")).toBe("blocked");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace/__tests__ src/utils/__tests__/agentStatus.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the functions, the components and the 5 locales**

Marks use the design tokens (`--color-accent` strong for blocked, a softer accent for your turn, a muted pulsing dot for working); no pill-shaped buttons (`src/CLAUDE.md`). The row's blocked / your-turn mark is distinct from `.ws-row__unread`. Spoken text appends `row.needsAnswer` / `row.yourTurn` and the minutes.

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace src/utils/__tests__/agentStatus.test.ts src/__tests__/appMap.test.ts && pnpm exec vue-tsc --noEmit`
Expected: PASS (needs `packages/core/dist`: `pnpm build:core` first).

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src apps/desktop/map/domains.mjs
git commit -m "feat(workspace): agent status on tabs and task rows, waiting first"
```

---

### Task 8: Notifications

**Files:**
- Create: `apps/desktop/src/workspace/agentAttention.ts` (pure), `apps/desktop/src/workspace/useAgentAttention.ts`
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue:384-393` (start next to the PR notifications; stop on unmount)
- Modify: `apps/desktop/src/locales/workspace/*.ts`, `apps/desktop/map/domains.mjs` (worktrees `files`)
- Test: `src/workspace/__tests__/agentAttention.test.ts`, `src/workspace/__tests__/useAgentAttention.test.ts`

**Interfaces:**
- Consumes: `onStatusChange`, `StatusChange` (Task 6); `osNotify(title, body)` (`composables/useOsNotification.ts:61`); `settings.value.notifications` (`useSettings.ts:130`); `taskLabel`.
- Produces:
  - `type NotifyKind = "blocked" | "yourTurn"`
  - `notificationFor(c: { prev: AgentStatus; next: AgentStatus; source: StatusSource | null }, ctx: { enabled: boolean; focused: boolean; shown: boolean; notified: boolean }): NotifyKind | null`
  - `startAgentNotifications(deps: { label(scope: string): string | null; shownScope(): string | null; enabled(): boolean; focused(): boolean; notify(title: string, body: string): void }): () => void` — keeps "notified" per tab (a `WeakMap`), cleared when the tab leaves both waiting states
  - Keys (en): `"notify.blocked": "{0} — Claude Code needs an answer"`, `"notify.yourTurn": "{0} — Claude Code finished"`, `"notify.blockedBody": "It is waiting for you in its terminal."`

- [ ] **Step 1: Write the failing tests**

```ts
const hook = (prev: AgentStatus, next: AgentStatus) => ({ prev, next, source: "hook" as const });
const ctx = { enabled: true, focused: true, shown: false, notified: false };
it("blocked notifies unless the task is on screen in a focused window", () => {
  expect(notificationFor(hook("working", "blocked"), ctx)).toBe("blocked");
  expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true })).toBeNull();
  expect(notificationFor(hook("working", "blocked"), { ...ctx, shown: true, focused: false })).toBe("blocked");
});
it("your turn notifies only when the window is not focused", () => {
  expect(notificationFor(hook("working", "yourTurn"), ctx)).toBeNull();
  expect(notificationFor(hook("working", "yourTurn"), { ...ctx, focused: false })).toBe("yourTurn");
});
it("never from the title, never when off, once per episode", () => {
  expect(notificationFor({ prev: "idle", next: "blocked", source: "title" }, ctx)).toBeNull();
  expect(notificationFor(hook("working", "blocked"), { ...ctx, enabled: false })).toBeNull();
  expect(notificationFor(hook("blocked", "yourTurn"), { ...ctx, focused: false, notified: true })).toBeNull();
});
it("never notifies for an exited tab", () => {  // Review Focus 4
  expect(notificationFor({ prev: "blocked", next: "exited", source: "process" }, { ...ctx, focused: false })).toBeNull();
});
// useAgentAttention.test.ts: a fake change stream →
//   blocked with message "Allow Bash?" → notify("fix-login — Claude Code needs an answer", "Allow Bash?")
//   blocked with no message → body tw("notify.blockedBody"); blocked → yourTurn (same episode) → no second call;
//   → working → yourTurn while unfocused → notify("fix-login — Claude Code finished", …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace/__tests__/agentAttention.test.ts src/workspace/__tests__/useAgentAttention.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**; `WorkspaceBody` passes `focused: () => document.hasFocus()`, `shownScope: () => selectedPath.value`, `label` from `groups` + `taskLabel`.

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace src/__tests__/appMap.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src apps/desktop/map/domains.mjs
git commit -m "feat(workspace): notify when a background Claude session waits"
```

---

### Task 9: Consent banner and the Settings switch

**Files:**
- Create: `apps/desktop/src/workspace/useClaudeHooksConsent.ts`, `apps/desktop/src/workspace/ClaudeHooksBanner.vue`, `apps/desktop/src/composables/useClaudeHooksRow.ts` (imported only by `SettingsPanel.vue`, like `useWorkspacePreviewRow.ts`)
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue:473-486` (banner above the selected surface; `refreshOnStart()` on mount)
- Modify: `apps/desktop/src/components/SettingsPanel.vue:2670` area (Terminal section: the row; no new `AppSettings` field)
- Modify: `apps/desktop/src/locales/workspace/*.ts`; `apps/desktop/map/domains.mjs` (worktrees `files` for the three; `FATES["workspace/ClaudeHooksBanner.vue"] = { fate: "keep", reviewed: false }`)
- Test: `src/workspace/__tests__/useClaudeHooksConsent.test.ts`, `src/composables/__tests__/useClaudeHooksRow.test.ts`

**Interfaces:**
- Consumes: `claudeHooksStatus` / `claudeHooksInstall` / `claudeHooksRemove`, `ClaudeHooksStatus` (Task 5); `TerminalTab.agentSeen`, `type` (Task 6).
- Produces:
  - `NEVER_KEY = "gitwand-claude-hooks-never"`
  - `shouldOffer(i: { tabType: TerminalTabType; agentSeen: AgentType | null; state: ClaudeHooksState | null; never: boolean; dismissed: boolean }): boolean`
  - `createClaudeHooksConsent(deps: { status(): Promise<ClaudeHooksStatus>; install(): Promise<ClaudeHooksStatus>; storage: Pick<Storage, "getItem" | "setItem"> }): { status: Ref<ClaudeHooksStatus | null>; offerFor(tab: TerminalTab): boolean; install(): Promise<void>; notNow(): void; never(): void; refreshOnStart(): Promise<void> }`; `useClaudeHooksConsent()` singleton
  - `ClaudeHooksBanner.vue`: props `{ status: ClaudeHooksStatus }`, emits `install`, `not-now`, `never`; a `<details>` shows `planned` as JSON (the disclosure)
  - `useClaudeHooksRow(): { status: Ref<ClaudeHooksStatus | null>; busy: Ref<boolean>; stateText: ComputedRef<string>; install(): Promise<void>; remove(): Promise<void> }`
  - Keys (en): `"hooks.banner": "Track the Claude Code sessions you start by hand here: GitWand adds its hooks to your Claude Code settings. They do nothing outside GitWand's terminals."`, `"hooks.install": "Install"`, `"hooks.notNow": "Not now"`, `"hooks.never": "Never"`, `"hooks.disclosure": "What will be added"`, `"hooks.setting": "Track Claude Code sessions started by hand"`, `"hooks.installed": "Installed"`, `"hooks.outdated": "Installed, to update"`, `"hooks.absent": "Not installed"`, `"hooks.unreadable": "Your Claude Code settings file could not be read; GitWand left it unchanged."`, `"hooks.remove": "Remove"`

- [ ] **Step 1: Write the failing tests**

```ts
const base = { tabType: "shell" as const, agentSeen: "claude" as const, state: "absent" as const, never: false, dismissed: false };
it("offers only in a shell tab running Claude, hooks absent, not declined", () => {
  expect(shouldOffer(base)).toBe(true);
  expect(shouldOffer({ ...base, tabType: "claude" })).toBe(false);
  expect(shouldOffer({ ...base, agentSeen: null })).toBe(false);
  for (const state of ["installed", "outdated", "unreadable", null] as const) expect(shouldOffer({ ...base, state })).toBe(false);
  expect(shouldOffer({ ...base, never: true })).toBe(false);
  expect(shouldOffer({ ...base, dismissed: true })).toBe(false);
});
it("Not now lasts the run, Never is stored", () => { /* notNow → offerFor false on this instance, true on a fresh one; never → storage "1" and false on a fresh one */ });
it("reinstalls silently only outdated hooks", async () => { /* outdated → install called once; absent / unreadable / installed → not called */ });
it("the Settings row installs and removes", async () => { /* stateText per state; unreadable → install not called; after remove status absent */ });
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace/__tests__/useClaudeHooksConsent.test.ts src/composables/__tests__/useClaudeHooksRow.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the composables, the banner, the Settings row and the 5 locales**

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop && pnpm exec vitest run src/workspace src/composables src/__tests__/appMap.test.ts && pnpm exec vue-tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src apps/desktop/map/domains.mjs
git commit -m "feat(workspace): ask before installing Claude Code hooks, switch in Settings"
```

---

### Task 10: Tray icon (macOS, Windows)

**Files:**
- Create: `apps/desktop/src-tauri/src/commands/agent_tray.rs`; `apps/desktop/src-tauri/icons/tray/tray-template.png`, `tray-template@2x.png`, `tray-template-dot.png`, `tray-template-dot@2x.png` (monochrome template images)
- Modify: `apps/desktop/src-tauri/Cargo.toml` — `[target.'cfg(any(target_os = "macos", target_os = "windows"))'.dependencies] tauri = { version = "2", features = ["tray-icon", "image-png"] }` (Linux keeps no appindicator dependency; check with `cargo tree --target x86_64-unknown-linux-gnu -i tauri -e features`); measure compile time and binary size (`apps/desktop/CLAUDE.md`, Build & CI)
- Modify: `apps/desktop/src-tauri/src/commands/mod.rs`; `apps/desktop/src-tauri/src/lib.rs:1333-1336` (register `tray_set_tasks`), `:1347-1350` (on `PageLoadEvent::Started`: `commands::agent_tray::remove(webview.app_handle())`)
- Modify: `apps/desktop/src/utils/backend-agent.ts` (wrappers), `apps/desktop/dev-server.mjs` (`POST /api/tray-set-tasks` → `{ ok: true }`, no-op), `apps/desktop/src/utils/commandRegistry.ts`
- Modify: `apps/desktop/src/workspace/agentAttention.ts` (`trayTasks`), `apps/desktop/src/workspace/useAgentAttention.ts` (sync + events), `apps/desktop/src/workspace/WorkspaceBody.vue` (select on `tray-select`, open Settings on the action)
- Modify: `apps/desktop/src/locales/workspace/*.ts`; `apps/desktop/map/domains.mjs` (worktrees `rustModules`: `"commands/agent_tray.rs"`)
- Test: `#[cfg(test)]` in `agent_tray.rs`; `src/workspace/__tests__/agentAttention.test.ts`, `useAgentAttention.test.ts`

**Interfaces:**
- Consumes: `SessionSummary` (Task 7), `startAgentNotifications` (Task 8), `TerminalTab.agentSeen`.
- Produces:
  - Rust: `#[derive(Deserialize, Clone)] #[serde(rename_all = "camelCase")] pub(crate) struct TrayTask { pub task_path: String, pub tab_id: u64, pub label: String, pub section: TraySection }`, `pub(crate) enum TraySection { Blocked, YourTurn, Working }` (camelCase), `pub(crate) struct TrayLabels { waiting, working, mark_all_read, show_window, settings, quit: String }` (camelCase), `pub(crate) enum MenuRow { Header(String), Task { index: usize, label: String }, Separator, Fixed { id: &'static str, label: String } }`, `pub(crate) fn menu_rows(tasks: &[TrayTask], l: &TrayLabels) -> Vec<MenuRow>`, `pub(crate) fn any_blocked(tasks: &[TrayTask]) -> bool`, `#[tauri::command] pub(crate) fn tray_set_tasks(app: tauri::AppHandle, tasks: Vec<TrayTask>, labels: TrayLabels) -> Result<(), String>` (always compiled; body a no-op on Linux), `pub(crate) fn remove(app: &tauri::AppHandle)`. Task item ids `task:<index>` into the last list (kept in a `Mutex`). A task item shows/unminimizes/focuses the window, then emits `tray-select { taskPath, tabId }`; *Mark all as read* emits `tray-action { action: "markAllRead" }`; *Settings…* shows the window and emits `tray-action { action: "settings" }`; *Show window* shows it; *Quit GitWand* quits exactly as `Cmd+Q` (the predefined Quit item) does today — no confirmation, same session cleanup: call `commands::terminal::terminal_close_all()` and `commands::watcher` cleanup as the `WindowEvent::Destroyed` handler does (`lib.rs:1356-1360`), then `app.exit(0)`. During the packaged-app QA, check that both `Cmd+Q` and the tray item end every PTY (no orphaned `claude` left in `ps`); if `Cmd+Q` does not, report it rather than fixing it here (maintainer decision 2026-12-02: tray Quit = Cmd+Q). The icon switches to the dot variant while `any_blocked`. Rebuild only when tasks or labels changed.
  - TS (`backend-agent.ts`): `interface TrayTask { taskPath: string; tabId: number; label: string; section: "blocked" | "yourTurn" | "working" }`, `interface TrayLabels { waiting: string; working: string; markAllRead: string; showWindow: string; settings: string; quit: string }`, `traySetTasks(tasks: TrayTask[], labels: TrayLabels): Promise<void>`, `type TrayEvent = { kind: "select"; taskPath: string; tabId: number } | { kind: "markAllRead" } | { kind: "settings" }`, `onTrayEvent(cb: (e: TrayEvent) => void): Promise<() => void>` (dev: resolves a no-op)
  - `trayTasks(groups: TaskGroup[], summaries: Record<string, SessionSummary>, agentName: (tabId: number, path: string) => string): TrayTask[]` — label `"‹task label› · ‹repository› · ‹agent›"`, blocked then yourTurn then working, oldest first in each, a path once
  - `startAgentNotifications` deps gain `trayTasks(): TrayTask[]`, `trayLabels(): TrayLabels`, `onSelect(taskPath: string, tabId: number): void`, `onSettings(): void`; it sends `traySetTasks` debounced 300 ms, only when the payload changed; *Mark all as read* = every tab `hasUnread = false` and every `yourTurn` → `idle` (blocked untouched)
  - Keys (en): `"tray.waiting": "Waiting"`, `"tray.working": "Working"`, `"tray.markAllRead": "Mark all as read"`, `"tray.show": "Show window"`, `"tray.settings": "Settings…"`, `"tray.quit": "Quit GitWand"`

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn only_fixed_items_when_nothing_waits_or_works() {
    let rows = menu_rows(&[], &labels());
    assert_eq!(fixed_ids(&rows), vec!["markAllRead", "show", "settings", "quit"]);
    assert!(!rows.iter().any(|r| matches!(r, MenuRow::Header(_) | MenuRow::Task { .. })));
}
#[test] fn waiting_then_working_in_the_given_order() {
    // tasks [blocked a, yourTurn b, working c] → Header("Waiting"), Task 0 a, Task 1 b, Header("Working"), Task 2 c, Separator, fixed…
    // only working tasks → no "Waiting" header
}
#[test] fn the_dot_follows_blocked_tasks() { /* any_blocked true with one blocked; false with yourTurn + working */ }
```

```ts
it("lists waiting then working tasks once, oldest first", () => {
  expect(trayTasks(groups, sums, () => "Claude Code")).toEqual([
    { taskPath: "/wt/d", tabId: 4, label: "d · GitWand · Claude Code", section: "blocked" },
    { taskPath: "/wt/b", tabId: 2, label: "b · GitWand · Claude Code", section: "yourTurn" },
    { taskPath: "/wt/c", tabId: 3, label: "c · GitWand · Claude Code", section: "working" },
  ]); // an idle task is left out; a worktree listed in two repositories appears once
});
it("syncs the tray debounced and only on change; handles its events", () => {
  // fake timers: two changes within 300 ms → one traySetTasks call; same payload again → no call
  // select event → onSelect("/wt/d", 4); markAllRead → hasUnread false everywhere, yourTurn tabs idle, blocked stays
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/desktop/src-tauri && cargo test --lib agent_tray` and `cd apps/desktop && pnpm exec vitest run src/workspace/__tests__/agentAttention.test.ts src/workspace/__tests__/useAgentAttention.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** (menu items text only in this slice: the agent icon through `IconMenuItem` is a follow-up if it renders acceptably at QA; Rust tray behind `#[cfg(any(target_os = "macos", target_os = "windows"))]`, `icon_as_template(true)` on macOS; the dev route; wrappers; registry; the workspace wiring: `tray-select` → `tasks.select(taskPath)`, `sessions.setActive(taskPath, tabId)`, `sessions.markRead(taskPath, tabId)`)

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/desktop/src-tauri && cargo test --lib agent_tray && cargo build` then `cd apps/desktop && pnpm exec vitest run src/workspace src/utils/__tests__/commandRegistry.test.ts src/__tests__/appMap.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
cd apps/desktop/src-tauri && cargo fmt && cd -
git add apps/desktop/src-tauri apps/desktop/src apps/desktop/dev-server.mjs apps/desktop/map/domains.mjs
git commit -m "feat(workspace): tray menu of waiting and working tasks (macOS, Windows)"
```

---

### Task 11: Whole-branch checks, roadmap, changelog, QA

**Files:**
- Modify: `ROADMAP.md:129-131` (add a "Second slice — agent status (date, PR, not published)" paragraph; remove "agent status (working / waiting / done), notifications" from "Left for later slices", keep permission requests there), `ROADMAP.md:160` (the baseline is the terminal title and the process, not output activity)
- Modify: `CHANGELOG.md` `[Unreleased] › Added` (one entry with sub-bullets: status, rows and waiting first, notifications, consent and Settings, tray; "Not there yet": Allow / Deny, Codex hooks, Linux tray)
- Verify only: `apps/desktop/map/domains.mjs` (every file and command from Tasks 1–10 filed; `docs/v4/` untouched)

- [ ] **Step 1: Full suites**

Run: `pnpm -r run test`, then `cd apps/desktop/src-tauri && cargo fmt --check && cargo test && cargo clippy --all-targets`, then `cd apps/desktop && pnpm test:parity`
Expected: all PASS.

- [ ] **Step 2: Bundle budget**

Run: `cd apps/desktop && pnpm build:core && pnpm build && node perf/bundle-check.mjs`
Expected: main ≤ 1014 KB; the new code in workspace / terminal-surface chunks. Over budget: stop and report the bytes to the maintainer.

- [ ] **Step 3: `dev:web` QA** (spec › Testing), with the browser Notification fallback

A real `claude` in an agent tab (working → blocked on a question → working → your turn, notifications when the window is in the background); a hand-typed `claude` in a shell tab (banner, disclosure, Install, tracked; `~/.claude/settings.json` diff shows only marked entries and a `.gitwand-bak`); Remove from Settings restores the file; a Codex tab shows title status and never notifies; a renamed tab keeps its status. Write the observed Claude `notification_type` values and title glyphs into the PR description.

- [ ] **Step 4: Update ROADMAP and CHANGELOG, then commit**

```bash
git add ROADMAP.md CHANGELOG.md
git commit -m "docs: agent status slice in the roadmap and changelog"
```

- [ ] **Step 5: Owed on real machines** (PR description, not code): packaged macOS app (notifications, tray menu → task, template icon in light/dark), Windows (tray, Git Bash hook + `curl`, `--settings` through `claude.cmd`), Linux (no tray, status and notifications).
