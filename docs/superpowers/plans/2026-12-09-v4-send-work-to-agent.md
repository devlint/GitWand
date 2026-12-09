# v4 sixteenth slice — send work to the agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the workspace's Integration mode (failing CI, open the PR) and Files mode (Commit Review and secrets findings), paste an instruction into the task's agent terminal through one shared send service, never submitting it.

**Architecture:** The fifteenth slice's send path (`workspace/usePrSendToAgent.ts`) is split into a generic lazy service `createAgentSend` (target, sanitising, refusal, mode switch and switch-back, one in-flight guard) and thin senders. The PR sender is rebuilt on it; three new senders format their text with pure functions and call `send(path, text)`. The service is provided by `WorkspaceBody` under `Symbol.for("gitwand.agentSend")`; the Integration and Files components inject it; the two v3 modals get it through props from `TaskCommitPanel`.

**Tech Stack:** Vue 3 `<script setup>`, TypeScript, Vitest (jsdom opt-in per file), workspace strings `tw()`.

**Spec:** `docs/superpowers/specs/2026-12-09-v4-send-work-to-agent-design.md` (and the fifteenth slice's spec, `docs/superpowers/specs/2026-12-09-v4-pr-send-to-agent-design.md`, with its amendments).

## Global Constraints

- Paste only, through `TerminalSurface.pasteText` (bracketed paste or refusal); never `sendInput`, never Enter.
- Target: the task's live agent tab used last (`agentTabIn` + `createActiveTracker` from `workspace/agentTab.ts`).
- Every text goes through `sanitizeForPaste` (from `workspace/agentReviewText.ts`) and ends without a newline — done once, in the service.
- Switch to Session on the target tab only when a paste is about to happen; no agent or no surface → nothing switched, `"failed"`.
- A failure after the switch switches back to the mode read at the start, only if the task is still in `"session"`.
- One in-flight guard for every sender; an ignored click shows nothing.
- Secrets text: file, line, pattern id only — never `redactedExcerpt`.
- Agent texts are English and fixed (copy below); labels, tooltips, failure lines are `tw()` keys in all five `locales/workspace/*.ts` dictionaries.
- v3 renders exactly as today: `CommitReviewModal` and `SecretsFindingsModal` show nothing new without the new props; `useCommitPipeline`, `useTerminalSessions.ts`, `App.vue` unchanged.
- New files declared in `apps/desktop/map/domains.mjs` next to `workspace/usePrSendToAgent.ts`.
- Budgets: raise to the measured figure without asking (maintainer, 2026-12-09), with a history entry in `perf/bundle-check.mjs`; keep new code out of the main chunk.
- Commits: conventional messages, no attribution lines, sandbox disabled for `git commit`.

## Review Focus

1. A check name, finding title or detail carrying ESC / control characters (forge or model output): nothing raw reaches the terminal — Task 1 (service sanitises).
2. The user changes mode while the paste waits for the terminal (up to 2 s) and the paste then fails: the service does not drag them back — Task 1.
3. A secret finding with `redactedExcerpt` set: absent from the text — Task 2.
4. Branch behind or diverged with no PR: no "Ask the agent to open it" button; push-first never says "as a draft" — Task 3.
5. The v3 modals with no new props: no new button, no new markup — Task 4.

---

### Task 1: The send service, and the PR sender on it

**Files:**
- Create: `apps/desktop/src/workspace/agentSend.ts`
- Modify: `apps/desktop/src/workspace/usePrSendToAgent.ts`, `apps/desktop/src/workspace/WorkspaceBody.vue` (~740-760), `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/agentSend.test.ts` (new), `apps/desktop/src/workspace/__tests__/usePrSendToAgent.test.ts`

**Interfaces:**
- Produces (in `agentSend.ts`):
  ```ts
  export type SendOutcome = "pasted" | "failed" | "ignored";
  export interface AgentSend {
    /** Reactive when read in a computed: null when the task has a live agent tab, else tw("pr.send.noAgent"). */
    disabledReason(path: string): string | null;
    /** A send is running. */
    busy(): boolean;
    send(path: string, text: string): Promise<SendOutcome>;
  }
  export const AGENT_SEND_KEY = Symbol.for("gitwand.agentSend") as InjectionKey<AgentSend>;
  export interface AgentSendOptions {
    sessions: { tabsFor(scope: string): readonly TerminalTab[]; activeTabId(scope: string): number | null; setActive(scope: string, tabId: number): void };
    taskPaths: () => readonly string[];
    modeOf: (path: string) => TaskMode;
    setMode: (path: string, mode: TaskMode) => void;
    surface: (path: string) => { pasteText(tabId: number, text: string): Promise<boolean> } | undefined;
  }
  export function createAgentSend(o: AgentSendOptions): { api: AgentSend; stop(): void };
  ```
- `createPrSendToAgent(o)` keeps its return type and `PrSendToAgent` API; its options become `{ send: AgentSend; path; prNumber; branch }` (no sessions/surface/setMode of its own).

- [ ] **Step 1: Write the failing service tests** in `agentSend.test.ts` (fake sessions/surface, as `usePrSendToAgent.test.ts` does today; move its target/refusal/in-flight/throw cases here):
  - `pastes into the last-used live agent tab, switching to session` → outcome `"pasted"`, `setMode(path,"session")` then `setActive(path, id)`, `pasteText(id, text)`.
  - `sanitises and trims the text` → `send(p, "a\x1b[31mb\r\n\n")` pastes `"ab"`.
  - `no agent tab → "failed", mode untouched`; `no surface → "failed", mode untouched`.
  - `refused paste switches back to the mode before` → `modeOf` was `"integration"`, `pasteText` resolves false → outcome `"failed"`, last `setMode` call is `(p, "integration")`.
  - `refused paste after the user moved away does not switch back` → `modeOf` returns `"files"` when read after the paste → no `setMode` after the session one.
  - `a throw is "failed"` (with switch-back); `a second send while one runs → "ignored"` and `busy()` true meanwhile.
  - `disabledReason` → `null` with a live agent tab, `"Start an agent in this task"` without.
- [ ] **Step 2: Run** `cd apps/desktop && pnpm vitest run src/workspace/__tests__/agentSend.test.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement `createAgentSend`** in `agentSend.ts`: the algorithm of today's `send()` in `usePrSendToAgent.ts`, generalised to a text; `sanitizeForPaste(text).replace(/\s+$/, "")`, an empty result is `"failed"` before any switch; read `prev = o.modeOf(path)` before switching; on failure, `if (o.modeOf(path) === "session" && prev !== "session") o.setMode(path, prev)`.
- [ ] **Step 4: Rebuild `createPrSendToAgent` on it**: `send` returns early when `o.send.busy()` (no generation bump, no error clearing — today's double-click behaviour); otherwise generation/error as today, text from `formatReviewForAgent`, `const r = await o.send.send(path, text)`; `error = tw("pr.send.failed")` only when `r === "failed"` and the generation still matches. `disabledReason` reads `o.send.disabledReason(path)`. Keep `PR_SEND_PROVIDE_KEY`. Update `usePrSendToAgent.test.ts` to build it on a real `createAgentSend`; keep its assertions (adapt only the moved ones and the switch-back).
- [ ] **Step 5: Wire `WorkspaceBody.vue`**: create `agentSend = createAgentSend({ sessions, taskPaths, modeOf, setMode, surface })`, `provide(AGENT_SEND_KEY, agentSend.api)`, build `prSend` on `agentSend.api`, stop both on unmount. Declare `workspace/agentSend.ts` in `domains.mjs`.
- [ ] **Step 6: Run** `pnpm vitest run src/workspace src/__tests__/appMap.test.ts` — expect PASS (incl. `WorkspacePrSend.test.ts`).
- [ ] **Step 7: Commit** `refactor(workspace): one agent send service under the PR sender`.

### Task 2: The texts and the failing checks

**Files:**
- Create: `apps/desktop/src/workspace/agentWorkText.ts`
- Modify: `apps/desktop/src/workspace/usePrStanding.ts` (`CiRollup`, `ciRollup`), `apps/desktop/map/domains.mjs`
- Test: `apps/desktop/src/workspace/__tests__/agentWorkText.test.ts` (new), `apps/desktop/src/workspace/__tests__/usePrStanding.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // usePrStanding.ts
  export interface FailedCheck { name: string; conclusion: string; url: string }
  // the failing variant gains the list, sorted by name:
  | { kind: "failing"; failing: number; passing: number; failed: readonly FailedCheck[] }
  // agentWorkText.ts
  export function ciFailureText(i: { number: number; branch: string; failed: readonly FailedCheck[] }): string;
  export function secretsFixText(findings: readonly Pick<SecretFinding, "file" | "line" | "patternId">[]): string;
  export function openPrText(i: { branch: string; base: string; draft: boolean }): string;
  ```
- The Commit Review text is `buildReviewFixPrompt` from `utils/reviewFixPrompt.ts`, unchanged (the service trims its trailing newline).

- [ ] **Step 1: Write failing tests**:
  - `ciRollup` with `lint` (FAILURE, url `https://x/1`) and `build` (FAILURE, conclusion `TIMED_OUT`, url `""`) and one SUCCESS → `{ kind: "failing", failing: 2, passing: 1, failed: [{ name: "build", conclusion: "TIMED_OUT", url: "" }, { name: "lint", conclusion: "FAILURE", url: "https://x/1" }] }` (conclusion as given, falling back to `state` when empty; `url` from `detailsUrl`).
  - `ciFailureText({ number: 14, branch: "task/x", failed })` equals exactly:
    ```
    CI is failing on PR #14 (task/x):
    - build (TIMED_OUT)
    - lint (FAILURE) https://x/1
    Read the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.
    ```
  - `secretsFixText` on `[{ file: "a.ts", line: 3, patternId: "aws_access_key_id", severity: "high", redactedExcerpt: "AKI…NOP" }]` equals exactly the lines below, and does not contain `AKI`:
    ```
    The secrets scan found secrets in the staged changes:
    - a.ts:3 (aws_access_key_id)
    Remove each secret from the code (read it from the environment or a secrets store instead), unstage nothing else, and do not commit.
    ```
  - `openPrText({ branch: "task/x", base: "main", draft: false })` equals `` Open a pull request for branch task/x into main: push the branch first if needed, use the repository's pull request template if it has one, and write the title and body from the branch's commits. Use `gh pr create`. ``; with `draft: true`, `into main as a draft:`.
  - No text ends with `\n`.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/agentWorkText.test.ts src/workspace/__tests__/usePrStanding.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** both files (findings in the order given for secrets; checks sorted by `name` with a plain `<` comparison). Fix the existing consumers of the failing variant if TypeScript asks (`IntegrationMerge.vue` `ciLine` reads only the counts). Declare `agentWorkText.ts` in `domains.mjs`.
- [ ] **Step 4: Run** the two test files, then `npx vue-tsc --noEmit` — expect PASS.
- [ ] **Step 5: Commit** `feat(workspace): texts for the agent (CI, secrets, open the PR)`.

### Task 3: Integration mode — failing CI and "Ask the agent to open it"

**Files:**
- Modify: `apps/desktop/src/workspace/IntegrationMode.vue`, `IntegrationMerge.vue`, `IntegrationPublish.vue`, `locales/workspace/{en,fr,es,pt-BR,zh-CN}.ts`
- Test: `apps/desktop/src/workspace/__tests__/IntegrationMerge.test.ts`, `IntegrationPublish.test.ts`, `IntegrationMode.test.ts`

**Interfaces:**
- Consumes: `AGENT_SEND_KEY`, `AgentSend` (Task 1); `ciFailureText`, `openPrText`, `FailedCheck` (Task 2).
- `IntegrationMode` injects `AGENT_SEND_KEY` (default `null`: no button anywhere) and passes to both steps: `agent: { reason: string | null } | null` and `agentError: string` (per step), and handles `send-ci` / `ask-pr` events; the steps stay props-in, events-out.
- New strings (English; translate in the four others): `integration.ciSend` "Send to agent", `integration.ciSendTitle` "Paste the failing checks into the agent's terminal", `integration.askAgentPr` "Ask the agent to open it", `integration.askAgentPrTitle` "Paste an instruction to open the pull request into the agent's terminal". Failure line: `pr.send.failed`; disabled tooltip: the `reason`.

- [ ] **Step 1: Write failing tests**:
  - `IntegrationMerge`: with `pr.ci.kind === "failing"` and `agent: { reason: null }` → a "Send to agent" button emits `send-ci`; with `reason` set → disabled, `title` = reason; `agent: null` → no button; rollup `passing` → no button; `agentError` text shown under the CI line.
  - `IntegrationPublish`: button "Ask the agent to open it" shown for offer `form`, and for `push-first` with push `unpublished`, `untracked`, `ahead`; absent for `behind`, `diverged`, and when a PR is open; emits `ask-pr`.
  - `IntegrationMode` (with a provided fake `AgentSend`): `send-ci` calls `send(taskPath, ciFailureText({ number, branch, failed }))`; `ask-pr` calls `send(taskPath, openPrText({ branch, base, draft }))` with `draft` = the form's box only when the offer is `form`, else `false`; outcome `"failed"` shows `"Could not paste into the agent's terminal"` in that step; `"ignored"` and `"pasted"` show nothing; the step's line clears on the next send.
- [ ] **Step 2: Run** `pnpm vitest run src/workspace/__tests__/Integration*.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** the props, buttons (`.btn btn--ghost btn--sm`, as the fifteenth slice) and handlers; the strings in all five dictionaries.
- [ ] **Step 4: Run** the Integration tests and `npx vue-tsc --noEmit` — expect PASS.
- [ ] **Step 5: Commit** `feat(workspace): send a failing CI or the PR to open to the agent`.

### Task 4: Files mode — Commit Review and secrets findings

**Files:**
- Modify: `apps/desktop/src/components/CommitReviewModal.vue`, `components/SecretsFindingsModal.vue`, `workspace/TaskCommitPanel.vue`, `locales/workspace/*.ts`
- Test: `apps/desktop/src/components/__tests__/CommitReviewModal.test.ts`, `SecretsFindingsModal.test.ts`, `apps/desktop/src/workspace/__tests__/TaskCommitPanel.test.ts`

**Interfaces:**
- Consumes: `AGENT_SEND_KEY` (Task 1), `secretsFixText` (Task 2), `buildReviewFixPrompt`.
- Both modals gain an optional prop (spec's "inject with a null default", done as a prop because `TaskCommitPanel` renders them directly; v3 passes none):
  ```ts
  agentSend?: { one: string; all: string; reason: string | null; error: string } | null
  ```
  and an event `send-to-agent: [key: string | null]` (null = all; `CommitReviewModal`: the finding `id`; `SecretsFindingsModal`: its `findingKey`).
- New strings: `commit.send.one` "Send to agent", `commit.send.all` "Send all to agent". Failure line `pr.send.failed`.

- [ ] **Step 1: Write failing tests**:
  - Each modal without `agentSend` → no element with the send labels and markup identical to before (snapshot of the footer and of one finding row taken before the change, or a check that no `[data-agent-send]` exists).
  - With `agentSend` → one button per finding and one in the footer; click emits `send-to-agent` with the key / `null`; `reason` set → all disabled with `title` = reason; `error` shown.
  - `TaskCommitPanel` (fake `AgentSend` provided): Send all from the review modal → `send(taskPath, buildReviewFixPrompt(findings))`, then on `"pasted"` the modal closes and `armReReview` is called; one finding → `buildReviewFixPrompt([finding])`. Secrets modal → `send(taskPath, secretsFixText(activeFindings))` / one finding; on `"pasted"` it closes and no commit is made; `"failed"` keeps the modal open with the failure line; without a provided service, the modals get `agentSend` null.
- [ ] **Step 2: Run** `pnpm vitest run src/components/__tests__/CommitReviewModal.test.ts src/components/__tests__/SecretsFindingsModal.test.ts src/workspace/__tests__/TaskCommitPanel.test.ts` — expect FAIL.
- [ ] **Step 3: Implement**; in `CommitReviewModal` the workspace still passes `allow-fix-with-agent="false"` (the v3 picker stays hidden).
- [ ] **Step 4: Run** those tests and `npx vue-tsc --noEmit` — expect PASS.
- [ ] **Step 5: Commit** `feat(workspace): send commit review and secrets findings to the agent`.

### Task 5: Budget, docs, QA

**Files:**
- Modify: `apps/desktop/perf/bundle-check.mjs`, `ROADMAP.md` (a "Sixteenth slice" block after the fifteenth, same shape), `CHANGELOG.md` (`[Unreleased]`)

- [ ] **Step 1: Run** `cd apps/desktop && pnpm vitest run` (dev:web stopped), `npx vue-tsc --noEmit`, `pnpm build >/dev/null 2>&1; node perf/bundle-check.mjs` — expect all green except possibly a budget.
- [ ] **Step 2: Raise** any exceeded budget to the measured figure, with a history entry dated 2026-12-09 ("sixteenth slice, raised without asking by the maintainer's standing authorisation"); re-run the check — "All budgets OK".
- [ ] **Step 3: Write** the ROADMAP block (scope, my calls incl. the builder-check ones, bundle figures, left for later: CI logs not fetched, the commit gate's confirm offers no send, "Ask the agent" not offered when behind/diverged; manual QA owed) and the CHANGELOG entry; leave a "dev:web QA: see below" placeholder for the controller.
- [ ] **Step 4: Commit** `docs: sixteenth slice — send work to the agent`.
- [ ] **Step 5 (controller): dev:web QA** on `devlint/gitwant-git-tests`, task with a running Claude Code: a failing check on a PR (push a commit that fails a check, or use an existing failing one), a staged fake AWS key (secrets badge → Send all), the review modal if an AI provider is available, "Ask the agent to open it" on a pushed branch with no PR; each pastes without submitting; the classic interface's modals unchanged. Fill the ROADMAP line and commit.
