# Send review comments to the task's agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the workspace's PR pane, "Send to agent" (one unresolved review thread) and "Send all to agent" (every unresolved thread of the PR) paste a formatted text into the task's agent terminal, never pressing Enter.

**Architecture:** A pure formatter turns the PR's review comments into the text. `WorkspaceBody` provides a `PrSendToAgent` object under `PR_SEND_KEY`; v3's `PrCommentThread` / `PrDetailView` show the buttons only when it is injected. Sending picks the task's last-active live agent tab, switches the task to Session mode, and pastes through that tab's xterm (`term.paste`, bracketed paste honoured) via a new exposed `TerminalSurface.pasteText`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (jsdom opt-in per file, no @vue/test-utils), xterm.js.

**Spec:** `docs/superpowers/specs/2026-12-09-v4-pr-send-to-agent-design.md`

## Global Constraints

- Paste, never submit: no `\r`/Enter is ever written; the pasted text ends without a newline.
- Never a raw PTY write for this feature: only `term.paste(text)` on the tab's xterm entry; `pasteInto`'s `sendInput` fallback is never used here.
- Target: live (`alive === true`) tab with `agentSeen !== null` in the task's scope, greatest `lastActiveAt`; none → buttons disabled with the reason.
- Pasted text is English, exact format in Task 1; labels and reasons are translated through `tw()` (keys in Task 5), 5 dictionaries (`en`, `fr`, `es`, `pt-BR`, `zh-CN`), English/French values exactly as given.
- Strip from every body, author and path: C0 controls except `\n` and `\t`, DEL, C1 (U+0080–U+009F); drop `\r`.
- Sending changes nothing on the forge: no resolve, no post, no "sent" mark.
- v3 unchanged: without `PR_SEND_KEY` injected, `PrCommentThread` / `PrDetailView` render exactly as today. `usePrPanel.ts` untouched.
- `PrCommentThread` / `PrDetailView` import no workspace strings and nothing from `workspace/` (labels arrive translated in the injected object).
- New source files declared in `apps/desktop/map/domains.mjs` (shell domain, like slice 14's workspace files).
- Budgets: main chunk 1,021 KB (no margin), total 5,266 KB. Any raise needs the maintainer — stop and ask.
- Commits with the sandbox disabled; full desktop suite with dev:web stopped (it flakes under load).

## Review Focus

1. A comment body containing `\x1b[201~` (end of bracketed paste) or other ESC sequences → stripped; the agent receives plain text (Task 1 test).
2. The task's active tab is a plain shell while an agent tab exists → the agent tab is targeted, not the shell (Task 2 test).
3. The agent tab exited between render and click → nothing written, the failure line shows (Task 5 test).
4. Session mode was off-screen, so the tab's xterm does not exist yet at click time → the send waits for it, and never falls back to a raw write (Task 3 test).
5. v3's PR view (no injection) → no send button anywhere (Task 4 test).

---

### Task 1: The formatter

**Files:**
- Create: `apps/desktop/src/workspace/agentReviewText.ts`
- Test: `apps/desktop/src/workspace/__tests__/agentReviewText.test.ts`
- Modify: `apps/desktop/map/domains.mjs`

**Interfaces:**
- Consumes: `PrReviewComment` from `utils/backend-pr.ts` (`id, body, author, created_at, path, line, original_line, side, start_line, in_reply_to_id, resolved?`).
- Produces:
  - `sendableThreads(comments: readonly PrReviewComment[]): PrReviewComment[][]` — one array per thread (root first, then its replies `in_reply_to_id === root.id` by `created_at`), roots with `resolved !== true`, ordered by `path` (plain string compare), then line (`line ?? original_line ?? 0`), then root `id`.
  - `formatReviewForAgent(o: { number: number; branch: string; threads: PrReviewComment[][] }): string`.
  - `sanitizeForPaste(s: string): string`.

Format (exact; `\n` between lines, no trailing newline):

```
Address these review comments on PR #14 (task/qa9-quick):

1. qa14.txt:1 — devlint:
   QA thread on line 1
   ↳ devlint:
     Reply from the workspace PR pane
2. qa14.txt:3 — devlint:
   QA thread on line 3
```

One thread: first line `Address this review comment on PR #14 (task/qa9-quick):`, same item shape. Root body lines indented 3 spaces, reply header `   ↳ author:`, reply body lines indented 5 spaces; empty body lines stay empty (no trailing spaces). Location: `path:line`; `start_line` set and different → `path:start-end`; `line === null` → `original_line` then ` (outdated)`; `side === "LEFT"` → ` (old side)` appended; no line at all → `path` alone.

- [ ] **Step 1: Write the failing tests** — `formats two threads with a reply exactly as the spec`, `single thread uses "this review comment"`, `skips resolved threads and keeps resolved-undefined ones`, `orders by path then line`, `range, outdated and old side locations`, `strips ESC[201~, other C0/C1 and CR but keeps \n and \t` (body `"a\x1b[201~b\r\n\x9bc\td"` → body lines `ab`, `c\td`), `multi-line body indents every line`.
- [ ] **Step 2: Run** `cd apps/desktop && pnpm vitest run src/workspace/__tests__/agentReviewText.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** the three functions; declare the file in `map/domains.mjs`.
- [ ] **Step 4: Run** the test and `pnpm vitest run src/__tests__/appMap.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): format review threads for the task's agent`.

### Task 2: The target tab

**Files:**
- Modify: `apps/desktop/src/composables/useTerminalSessions.ts`
- Test: `apps/desktop/src/composables/__tests__/useTerminalSessions.agentTab.test.ts`

**Interfaces:**
- Produces: `TerminalTab.lastActiveAt: number` (ms; 0 for a tab never active) and `agentTabFor(scope: string): TerminalTab | null` on the composable's return — live tab with `agentSeen !== null`, greatest `lastActiveAt`, ties to the higher `id`.

Set `lastActiveAt = Date.now()` every time a tab becomes its scope's active tab (every `activeByScope.set(scope, id)` with a non-null id goes through one helper). Not persisted in the reattach record (in-memory only).

- [ ] **Step 1: Write the failing tests** — `active shell, older agent tab → the agent tab`, `two agent tabs → the one active last`, `exited agent tab → null`, `no agent tab → null`, `another scope's agent is ignored`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test and the existing `useTerminalSessions` tests — PASS.
- [ ] **Step 5: Commit** `feat(terminal): remember which tab was active last`.

### Task 3: Paste a text through a tab's terminal

**Files:**
- Modify: `apps/desktop/src/components/terminal/TerminalSurface.vue`
- Create: `apps/desktop/src/utils/waitFor.ts` (+ `map/domains.mjs` if `utils/` files are declared there)
- Test: `apps/desktop/src/utils/__tests__/waitFor.test.ts`

**Interfaces:**
- Produces: `waitFor<T>(get: () => T | undefined | null, timeoutMs: number): Promise<T | null>` (polls each animation frame or 16 ms, resolves null on timeout); `TerminalSurface` exposes `pasteText(tabId: number, text: string): Promise<boolean>` via `defineExpose` — tab must exist, be alive with `sessionId >= 0`; waits up to `2000` ms for `terms.get(tabId)`; then `entry.term.paste(text)`, `entry.term.focus()`, returns true; otherwise false. Never calls `sendInput`.

- [ ] **Step 1: Write the failing tests** — `waitFor resolves as soon as the value appears`, `waitFor resolves null after the timeout` (fake timers).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `waitFor` and `pasteText` (reuse `pasteInto`'s tab checks; do not change `pasteInto`).
- [ ] **Step 4: Run** the tests and `vue-tsc` — PASS.
- [ ] **Step 5: Commit** `feat(terminal): paste a given text into a tab`.

### Task 4: The buttons in the PR components

**Files:**
- Modify: `apps/desktop/src/composables/usePrPane.ts`, `apps/desktop/src/components/PrCommentThread.vue`, `apps/desktop/src/components/PrDetailView.vue`
- Test: `apps/desktop/src/components/__tests__/PrSendToAgent.test.ts`

**Interfaces:**
- Produces, in `composables/usePrPane.ts`:

```ts
export interface PrSendToAgent {
  /** null when sending is possible, else why the buttons are disabled. */
  disabledReason: Readonly<Ref<string | null>>;
  labels: Readonly<Ref<{ one: string; all: string; none: string }>>;
  /** rootId null = every sendable thread. */
  send(comments: readonly PrReviewComment[], rootId: number | null): void;
  sendableCount(comments: readonly PrReviewComment[]): number;
}
export const PR_SEND_KEY: InjectionKey<PrSendToAgent>;
```

- `PrCommentThread`: when injected and the root's `resolved !== true`, a `btn btn--ghost btn--sm` "Send to agent" (`labels.one`) in the thread's action row, disabled with `title` = `disabledReason` when non-null; click → `send(props.comments, root.id)`.
- `PrDetailView`, Diff tab sidebar under the viewed bar: "Send all to agent" (`labels.all`), disabled with `title` = `disabledReason ?? (sendableCount(prComments) === 0 ? labels.none : null)`; click → `send(p.prComments.value, null)`. Info tab: the same per-thread button in each review thread's `.pdv-thread-actions` row (next to Resolve), only for unresolved threads.
- Not injected → nothing rendered (v3).

- [ ] **Step 1: Write the failing tests** (strict fake panel, exact button text as in `PrDetailView.pane.test.ts`) — `without injection no send button anywhere`, `thread button sends that thread's root id`, `resolved thread has no button`, `send all passes every comment with rootId null`, `send all disabled with "none" label when nothing is sendable`, `disabledReason disables both and is the title`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new test, `PrDetailView.pane.test.ts`, the existing PR component tests — PASS.
- [ ] **Step 5: Commit** `feat(pr): send review threads to an injected agent target`.

### Task 5: Wiring in the workspace

**Files:**
- Modify: `apps/desktop/src/workspace/WorkspaceBody.vue`, `apps/desktop/src/workspace/PrPane.vue`, `apps/desktop/src/locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Test: `apps/desktop/src/workspace/__tests__/WorkspacePrSend.test.ts`

**Interfaces:**
- Consumes: Task 1's `sendableThreads` / `formatReviewForAgent`; Task 2's `agentTabFor`; Task 3's `pasteText`; Task 4's `PR_SEND_KEY`.
- Strings (`tw` keys; en / fr exact, es / pt-BR / zh-CN in register):
  - `pr.send.one` — "Send to agent" / « Envoyer à l'agent »
  - `pr.send.all` — "Send all to agent" / « Tout envoyer à l'agent »
  - `pr.send.noAgent` — "Start an agent in this task" / « Lancez un agent dans cette tâche »
  - `pr.send.none` — "No unresolved review comments" / « Aucun commentaire de review non résolu »
  - `pr.send.failed` — "Could not paste into the agent's terminal" / « Impossible de coller dans le terminal de l'agent »
- `PrPane` gains prop `sendError: string | null`, shown as a line above the PR body (role `alert`).

`WorkspaceBody` provides `PR_SEND_KEY` (for the PR view's task path): `disabledReason` = `pr.send.noAgent` while `agentTabFor(path)` is null; `send` → threads from `sendableThreads` (filtered to `rootId` when given; none → no-op), text from `formatReviewForAgent({ number: standing.number, branch: task branch, threads })`, then `setMode(path, "session")`, set the tab active (`setActive`), `nextTick`, `pasteText` on that path's `TerminalSurface` (template function ref into a `Map<path, exposed>`); false or no surface → `sendError = tw("pr.send.failed")`; the next send clears it. Re-check `agentTabFor` at click time.

- [ ] **Step 1: Write the failing tests** (shell-level, like `WorkspacePrPane.test.ts`, with a fake surface exposing `pasteText`) — `send all switches to Session on the agent tab and pastes the formatted text`, `one thread pastes only that thread`, `no live agent → reason provided, nothing pasted`, `agent exited after render → nothing pasted, failure line shown`, `pasteText false → failure line, cleared by the next successful send`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**, strings in the 5 dictionaries.
- [ ] **Step 4: Run** `src/workspace` + `appMap` tests, `vue-tsc` — PASS.
- [ ] **Step 5: Commit** `feat(workspace): send the PR's review comments to the task's agent`.

### Task 6: Budget, docs, QA

**Files:**
- Modify: `ROADMAP.md`, `CHANGELOG.md`

- [ ] **Step 1:** `cd apps/desktop && pnpm build && node perf/bundle-check.mjs` → "All budgets OK". Over → trim inside the slice; still over → stop, report figures to the controller (the maintainer decides).
- [ ] **Step 2:** full desktop suite (dev:web stopped) and `vue-tsc` → green.
- [ ] **Step 3:** ROADMAP: a "Fifteenth slice — send review comments to the agent" block in the style of the fourteenth (scope, my calls from the spec's "Calls made after the builder check", bundle figures, left for later, a placeholder line "dev:web QA: see below", manual QA owed: Tauri, Windows, Linux); mark option C done in the fourteenth block. CHANGELOG: one `[Unreleased]` entry in the existing style.
- [ ] **Step 4:** commit `docs(roadmap): fifteenth slice — send review comments to the agent`.
- [ ] **Step 5 (controller):** dev:web QA on `devlint/gitwant-git-tests` PR #14 (task `qa9-quick`), with a Claude Code tab in the task: one thread, all threads, a multi-line body arrives as one paste, nothing submitted, disabled without an agent, v3 PR view unchanged.
