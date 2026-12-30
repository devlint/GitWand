# v4, sixteenth slice — give the task's agent work from other places

Date: 2026-12-09. Status: design, for the maintainer's approval.
Builds on the fifteenth slice (`2026-12-09-v4-pr-send-to-agent-design.md`, with its
amendments).

## Intent

The fifteenth slice turned a PR review thread into text pasted in the task's agent
terminal. The same gesture is wanted where the workspace already shows something
the agent should act on:

1. **A failing CI** (Integration mode, step 3): "the CI is red, go fix it".
2. **Commit gates** (Files mode, Commit section): the Commit Review's findings and
   the secrets scan's findings, "Fix with agent".
3. **Opening the PR** (Integration mode, step 2): "open the PR yourself", rather
   than filling the form.

Why: the agent is the one who wrote the code and who can fix it; today the user
retypes or copies what GitWand already shows. One click turns it into an
instruction, and the user still presses Enter.

## Goals

- Three new senders, each pasting one block of text into the task's agent tab,
  through the fifteenth slice's path, unchanged in its guarantees.
- That path becomes one service, used by the PR pane (behaviour unchanged) and the
  three new senders.

## Non-goals

- Fetching CI logs. Decided by the maintainer (option A): the text names the
  failing checks and their links, and tells the agent to read the logs itself
  (`gh run view --log-failed`, or the links).
- Launching an agent when the task has none (the buttons are disabled, as in the
  fifteenth slice). The classic interface's "Fix with agent" picker, which opens a
  new agent tab, stays as it is and stays out of the workspace.
- Submitting anything, or acting on the forge.
- Any change to the classic (v3) interface's look or behaviour.

## Anti-goals (a failure even if it works)

- **Anything that presses Enter.** Same rule as the fifteenth slice: the terminal's
  own paste, bracketed paste required, refused otherwise.
- **A secret's value, or any part of it, reaching the agent's terminal.** The
  secrets text carries the file, the line and the pattern id only; never
  `redactedExcerpt`, never the matched text.
- A second copy of the send path (target lookup, sanitising, refusal, mode switch,
  failure line): every sender goes through the one service.

## Constraints

- Everything is in the fifteenth slice's spec and its amendments, still binding:
  target = the task's live agent tab used last (`agentTabIn` +
  `createActiveTracker`, lazy, `workspace/agentTab.ts`); text through
  `sanitizeForPaste`, ending without a newline; `TerminalSurface.pasteText`
  (bracketed paste or refusal, never `sendInput`); the task switches to Session on
  that tab only once a paste is about to happen; with no agent or no surface,
  nothing is switched and a failure line shows; a second click during a send is
  ignored; a throw is a failed send.
- The text is in English (an instruction to an agent), not translated; button
  labels, tooltips and failure lines are `tw()` keys in the five workspace
  dictionaries.
- `useTerminalSessions.ts` and the main chunk unchanged where possible; new code in
  lazy chunks. Budgets: raise to the measured figure (the maintainer's standing
  authorisation, 2026-12-09), noted in `perf/bundle-check.mjs` and ROADMAP.
- The v3 modals (`CommitReviewModal.vue`, `SecretsFindingsModal.vue`) show the new
  buttons only when the workspace provides the service (inject with a `null`
  default, `Symbol.for` key, labels passed already translated), as `PrDetailView`
  does; in v3 they render exactly as today.
- New files declared in `apps/desktop/map/domains.mjs`.

## Approaches considered

1. **One send service, senders keep only their text** (chosen). The fifteenth
   slice's `usePrSendToAgent.ts` is split: a generic `createAgentSend` (tracker,
   target, refusal, mode switch, in-flight guard, failure) and thin senders that
   format text. One reviewed path, three formatters as pure functions.
2. One copy of the PR sender per place. Rejected: each copy can lose one of the
   guarantees (the bracketed-paste refusal was only found at the final review).
3. A global "send to agent" command taking any text from anywhere (palette,
   selection). Larger, and not asked for.

## Design

### The service

`createAgentSend(options)` (lazy, `workspace/`), created once by `WorkspaceBody`
and provided under `Symbol.for("gitwand.agentSend")`:

- `disabledReason(path): string | null` — reactive; `null` when the task at `path`
  has a live agent tab, else the fifteenth slice's "Start an agent in this task".
- `send(path, text): Promise<"pasted" | "failed" | "ignored">` — the fifteenth
  slice's algorithm, with the text given. `"ignored"`: a send is already running
  (one guard for every sender, as the PR pane's today; a double click shows
  nothing). `"failed"`: no agent, no surface, refused, or a throw. It does not show
  anything itself; the caller shows its failure line on `"failed"` only.
- **A failure after the switch to Session switches back** to the mode the task was
  in before the send (`modeOf(path)` read at the start), so the caller's failure
  line is on screen: the bracketed-paste refusal happens after the switch, and the
  Integration step or the Files modal would otherwise fail out of sight. (Maker's
  call, from the builder check.)

The PR sender (`createPrSendToAgent`) is rebuilt on it, with the same
`PrSendToAgent` interface, its generation guard and its `error`. Its tests keep
their assertions, moved where they test the service, except where the switch-back
above adds a mode change after a failure.

### 1. Failing CI — Integration mode, step 3

- The PR standing keeps, next to its rollup, the failing checks (name, conclusion,
  details URL) of the head it read; nothing else is read.
- When the rollup is `failing`, the CI line gets a **Send to agent** button
  (disabled with the reason when there is no agent).
- Text (pure function, `ciFailureText`):

  ```
  CI is failing on PR #<n> (<branch>):
  - <check name> (<conclusion>) <details url>
  ...
  Read the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.
  ```

  Checks sorted by name; a check with no URL has none written.

### 2. Commit gates — Files mode, Commit section

- **Commit Review** (`CommitReviewModal`, opened from the review badge): with the
  service provided, a **Send to agent** button per finding and a **Send all to
  agent** button in the footer (in place of the v3 picker, which the workspace
  already hides). Text: `buildReviewFixPrompt` (the v3 prompt, already sorted,
  capped and sanitised), for one finding or all, trailing newline removed. After a
  send that pasted, the modal closes and the review is armed for a re-review
  (`armReReview`), as v3 does.
- **Secrets scan** (`SecretsFindingsModal`, opened from the secrets badge):
  with the service provided, **Send to agent** per finding and **Send all to
  agent**. Text (pure function, `secretsFixText`):

  ```
  The secrets scan found secrets in the staged changes:
  - <file>:<line> (<patternId>)
  ...
  Remove each secret from the code (read it from the environment or a secrets store instead), unstage nothing else, and do not commit.
  ```

  No `redactedExcerpt`. After a send that pasted, the modal closes; nothing is
  committed. The commit gate itself (the "Commit anyway" / Cancel confirm that
  `useCommitPipeline` shows on Commit, shared with v3) is unchanged: the send is
  offered from the badge's modal only. (Maker's call, from the builder check.)
- A failed send shows the failure line in the modal (the modal stays open).

### 3. Ask the agent to open the PR — Integration mode, step 2

- Where the step offers the PR form (`formAvailability` is `form`), and where it
  says to push first because the branch is unpublished, untracked or ahead (a plain
  push), an **Ask the agent to open it** button. Not when the branch is behind or
  diverged: there the step already says to update, and "push first" could invite a
  pull or a force push. (Maker's call, from the builder check.)
- Text (pure function, `openPrText`):

  ```
  Open a pull request for branch <branch> into <base>[ as a draft]: push the branch first if needed, use the repository's pull request template if it has one, and write the title and body from the branch's commits. Use `gh pr create`.
  ```

  "as a draft" when the form's Draft box is ticked and shown (`form`); never in the
  push-first case, where the box is not shown. The form's title and body are
  not sent (the agent writes them).
- Nothing else changes: the step already reads a PR the agent opened and replaces
  the form with it.
- A failed send shows the failure line under the button (on screen again thanks to
  the switch-back).

### Strings (`tw`, five dictionaries)

Button labels and tooltips for the three places; one shared failure line, the
fifteenth slice's "Could not paste into the agent's terminal" generalised (key
renamed or reused, the builder's call).

## Testing

- Pure functions: exact texts, ordering, no trailing newline, the secrets text with
  a finding whose `redactedExcerpt` is set (absent from the output), the draft
  variant, a check without URL.
- Service: the fifteenth slice's send tests on the service (target, refusal, no
  surface, in flight, throw); the PR sender's tests unchanged.
- Components: buttons present only when the service is injected (v3 unchanged),
  disabled with the reason, failure line, modal closing after a paste,
  nothing committed after a send from the secrets modal, the switch-back to the
  previous mode after a refused paste, no failure line on an ignored click.
- dev:web QA on the QA repository: a failing check on a PR (or the closest
  available), a staged fake secret, the review modal when an AI provider is
  available, ask-to-open-PR on a pushed branch with no PR; each pastes into a
  running Claude Code without submitting.

## Left to the builder

File split inside `workspace/`; exact key names; button placement details within
each place; whether the failing checks are kept on the standing or recomputed from
the last checks read, as long as they match the rollup shown.
