# v4 — Bots started by a review comment (design)

Date: 2026-12-22. Branch: `v4`. Status: **draft, not reviewed by the maintainer.**

Source: `ROADMAP.md`, v4.0.0, "Actions and Bots": "Bots (slice 6) are built for the
failing-check event and the conflicts button […]; the other events (review comment, task
created, time window) remain". Parent: `2026-12-21-v4-bots-design.md`, "Review comments: a
later slice", and its decisions 7 and 8. Builds on the home's workspace PR store
(`2026-12-21-v4-home-design.md` D3/D11, plan `2026-12-21-v4-home.md`), treated as built.

## Why

A review lands on a task's PR while the maintainer works elsewhere. Today the feed may say
"new comment" and the PR pane has "Address the review comments" (slice 5, by hand, form
shown). A Bot makes the first attempt without the click: when the maintainer comes back,
the changes wait in Files and Integration. Nothing is pushed, replied or resolved.

It is the one Bot event where **the text that starts the agent is written by someone
else**: CI output comes from the repository's own workflows; a review comment comes from
whoever can comment, which on a public repository is everybody. That is why slice 6
refused it (decision 7: no comment source; decision 8: only collaborators count), and why
most of this spec is about who may start a run and what text reaches the agent.

## Goals

1. `on: review-comment` in a Bot file becomes enable-able (it parses today and is listed
   "not supported yet").
2. A comment source for GitHub: review threads and review bodies, each comment with its
   id, author, the author's relation to the repository, and the thread's resolved state.
3. Detection at bounded cost: no call per task per minute while nothing changes.
4. Only eligible authors start a run, and only their text is given to the agent (D4, D5).
5. A review of many comments is one run (P5 of the Bots spec: a quiet minute).
6. No loop, the same gates and limits as `ci-failed`, the same feed lines.
7. The enable dialog says who can start the Bot and that their text is acted on unread.

## Non-goals

- Replying on the PR, resolving threads, or drafting replies: after the run the user
  resolves threads by hand in the PR pane, as today.
- Plain PR conversation comments as a trigger (M3), comments on PRs someone else opened
  (M4), forges other than GitHub (the Bots' CI source and `{prComments}` are GitHub-only
  already: `botCiSource.ts`, `Refuse("needsGithub")` in `actionResolve.ts`).
- Reacting while GitWand is closed; Bots in the classic interface (parent spec).
- Guardrails on what a run may do, stopping agents, PR state in the sidebar: other specs.
- The "task created" and "time window" events: see "The other postponed events".

## Anti-goals

- **A stranger starts an agent.** A comment by an account the eligibility rule (D4) does not
  admit never starts a run, and its text is never placed in the instruction by GitWand. As
  drafted, D4's rule is the forge's author association, which is not proof of write access;
  only M2's permission read makes "cannot write, cannot start" literally true.
- **A repository file widens who may start an agent.** Who counts is fixed by the app and
  by what the user chose when enabling, never by a key in `.gitwand/bots/*.md`.
- **A Bot that answers itself**: its own run, the user's own comments and comments it was
  already given never start another run.
- **A read per task per minute.** The idle cost is zero calls beyond the PR store's.
- **A fake "no comments"**: a failed or partial read starts nothing and marks nothing.

## What exists and is reused (checked in the code, `v4` at fa48edbe)

- **Bot machinery** (all in `apps/desktop/src/workspace/`): `botFile.ts` (`BotTrigger`
  already holds `"review-comment"`; `SUPPORTED_TRIGGERS = ["ci-failed"]`), `botCatalog.ts`
  (`buildBots`, states), `botStore.ts` (enable record, daily counts, handled and waiting
  heads; `parseEnable` rejects any trigger but `ci-failed`), `botDecide.ts` (`decideBot`,
  `taskBusy`, `isOpenRun`, `isPersonSession`), `botLaunch.ts` (`launchBot`, `CiEvent`),
  `useBotEngine.ts` (60 s pass, `hostBotEngine`), `BotList.vue`, `BotEnableDialog.vue`.
- **Why Bots refuse `{prComments}` today**: `botCatalog.ts` keeps
  `BOT_THIRD_PARTY = ["failingChecks"]`; `botBlockedVariable()` returns the first
  third-party variable outside it, `buildBots` then lists the Bot `unsupported` with
  `blockedVariable`, and `launchBot` refuses again (`bot.unsupportedVariable`: "a Bot can
  only pass the CI output for now"). Reason, in the file's header: enabling consented to
  CI output only, and "anyone can comment on a public PR".
- **`{prComments}`**: `actionResolve.ts` reads `known.comments ?? deps.comments(...)`
  (`deps.comments` is `ghPrComments`), then `sendableThreads` (`agentReviewText.ts`:
  roots with `resolved !== true`, replies under them) and `prCommentsSection`
  (`actionVariables.ts`: `markInvisible` + `sanitizeForPaste`, cut at whole threads,
  `PR_COMMENTS_MAX = 24_000`). `known.comments` is the hook a Bot uses to pass its own
  filtered list.
- **Comment reads**: `gh_pr_comments` (inline, REST, first page of 100, `map_comment` in
  `github_api.rs`: no author association, no resolved state), `gh_pr_issue_comments`,
  `gh_pr_reviews` (`map_reviews`), `gh_pr_review_threads` (`gql_pr_review_threads`:
  `id`, `isResolved`, first comment's `databaseId`, over HTTP with a token through
  `with_review_token`). `GitHubProvider.listComments` overlays the thread state
  (`withThreadState`, `utils/prCommentThreads.ts`), best effort.
- **The signed-in login**: `ghCurrentUser()` (`utils/backend-pr.ts`, caches success only).
- **The PR store** (home, treated as built): `workspace/useWorkspacePrs.ts`, one 60 s
  clock, the poll merged with `gh_my_prs`; for each repository with a task besides the
  main one, `gh pr list --author @me` with the heavy fields (limit 50), rows keyed by
  `repoPath + url`, joined to tasks by branch (plan P6, P7); not gated by
  `notificationLevel`, snoozed PRs kept (D3); errors per repository (P4).
- **Runs**: `RunOrigin` in `runRecords.ts` (`kind: "bot"`, `trigger: "ci-failed"`), kept
  in the webview; the push block on every run turn (ROADMAP, slice 6, D1).
- **Feed**: `FeedKind` has `bot-started`, `bot-skipped`, and `pr-comment` (from the poll's
  `commentCount`); `FeedLaunch` carries the by-hand button.

**Can the home's store carry the signal?** Partly. It cannot say what a comment is or who
wrote it: `gh pr list` has no review-thread field, and the store's `commentCount` is 0 on
the `gh` path (`gh.rs`, `comment_count: 0`), conversation-only on REST
(`ji(pr, "comments")`), and `gh search prs` only has `commentsCount`. But each row has
`updatedAt`, and that is enough to know **when to look**. Measured on
`devlint/gitwant-git-tests` (2026-12-22, read-only GraphQL): PR #14 `updatedAt` equals its
review's `submittedAt`; PR #16 `updatedAt` is one second *before* its review comment's
`createdAt`. So `updatedAt` moves with a review, but must be compared with its previous
value, never with a comment's time. A lone reply to an existing thread, by another
account: **to verify in a spike** (D2 has a safety net for it).

## Approaches considered

1. **A targeted read behind the store's `updatedAt`** (recommended). The engine reads a
   PR's comments in one GraphQL call only when the store shows the PR changed, plus a slow
   safety re-read. Zero calls while idle, one source for "which PR belongs to this task",
   authorship and resolved state from the forge. Depends on the home slice being merged.
2. **Poll every task PR every minute**, as `botCiSource.ts` does for CI (2 calls per task
   per tick). Independent of the store, simplest to reason about, but it is exactly the
   cost the parent spec asked to measure: N more calls a minute for a signal that changes
   a few times a day, and a second place that maps tasks to PRs.
3. **GitHub notifications (`GET /notifications`) or webhooks.** One call for everything,
   but notifications are per user thread, need the `notifications` scope, miss what the
   user muted or already read elsewhere, and carry no comment ids; webhooks need a server.
   Rejected.

## Design

### Decisions (the builder's proposals; the product choices are listed at the end)

- **D1 — Scope.** GitHub only. Tasks with their own worktree and a branch (never the main
  checkout, as `runPass` skips today). The task's PR is the store's row joined by branch
  (home plan P7). Only PRs **authored by the signed-in user** (M4): they are exactly the
  rows of the authored list, the ones with fresh `updatedAt`. The row is read through the
  same join as the sidebar row and the worktrees view (`prOfTask`, wrapped by `rowPr` in
  `2026-12-22-v4-sidebar-pr-ci-design.md` D1): three readers, one join. If that spec's slice 2
  replaces the authored list with its read by branch, the test here becomes
  `author.login == me` on the joined row, whose `updatedAt` and author that read keeps. A task whose PR has no such
  row (someone else's PR, a 51st open PR, `me` unknown, a repository whose targeted read
  failed this tick) is not read; nothing is said (as `TaskCiSource.read` returns null).
- **D2 — Detection in two steps.** *Signal*: the store row's `updatedAt`. *Read*: one
  `gh_pr_review_inbox` call (below) when (a) the engine has no reading of this PR yet in
  this session, (b) `updatedAt` differs from the value at the last reading, (c) a batch is
  waiting for its quiet minute (D6), or (d) the last reading is older than
  `REVIEW_SAFETY_MS` (10 min), in case `updatedAt` misses a kind of comment. Only for
  tasks whose worktree has the file of an enabled `review-comment` Bot (the `present`
  filter of `onTask`, unchanged). Cost: with 5 such tasks, at most 30 calls an hour idle,
  about 1 GraphQL point each (a 30-PR query cost 2 points, measured), against 5,000 an
  hour.
- **D3 — The inbox: one GraphQL query per PR.** `pullRequest(number)`: `url`, `number`,
  `headRefOid`, `author.login`; `reviewThreads(last: 100)` with `isResolved`,
  `isOutdated`, `path`, `line`, `originalLine`, `startLine`, `diffSide`, and
  `comments(first: 50)` with `databaseId`, `body`, `createdAt`, `isMinimized`,
  `viewerDidAuthor`, `authorAssociation`, `author { __typename login }`;
  `reviews(last: 50)` with `databaseId`, `state`, `body`, `submittedAt`,
  `viewerDidAuthor`, `authorAssociation`, `author { __typename login }`; and the counts
  (`totalCount`) so a cut list is known. Field and enum names checked by introspection
  with `gh` 2.103.3 (2026-12-22): `CommentAuthorAssociation` is `OWNER`, `MEMBER`,
  `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `MANNEQUIN`,
  `NONE`. A thread list or a thread cut by the limits sets `truncated`; the run's text
  then says so (D5). Run through **`gh api graphql`** (`gh_cmd(Some(&repo))`, as
  `gh_my_prs`), not the token-over-HTTP path of `gql_pr_review_threads`: it follows
  `GH_HOST` (Enterprise), needs no token handling, and a fake `gh` gives parity.
- **D4 — Which comments count.** A *pending item* is:
  - an **unresolved review thread whose last comment is by an eligible author**, not
    minimized, and not the user's own (`viewerDidAuthor`); an outdated thread counts and
    is marked "(outdated)", as `formatReviewForAgent` already does;
  - a **review body**, non-empty, state `CHANGES_REQUESTED` or `COMMENTED`, by an eligible
    author. An `APPROVED` review's body does not start a run; a `PENDING` review is not
    visible to others anyway.

  Never: a resolved thread; a thread the user answered last (they dealt with it); plain
  conversation comments (M3); anything the Bot already handled (D8).
  **Eligible author** = `author.__typename == "User"` and `authorAssociation` in
  `OWNER`, `MEMBER`, `COLLABORATOR` (decision 8 of the Bots spec: "only comments from
  collaborators count"; M2 for `MEMBER`). **Exact meaning (corrected by the editor):** the
  recorded decision's word is "collaborators"; the forge has no such fact on a comment.
  `authorAssociation` says how the account relates to the repository, not what it may do
  there: `MEMBER` is a member of the organisation that owns it, whatever their access to this
  repository; `COLLABORATOR` is an account invited to it, at any role, read and triage
  included. This rule therefore admits people who may be unable to push. M2 is the choice
  between saying exactly that and checking the permission. An app (`__typename == "Bot"`: Copilot,
  CodeRabbit…) is not eligible unless the user named it when enabling (M1, slice B).
  The test is a pure function over the inbox, with the association as the forge states
  it: a missing or unknown value is not eligible (fail closed).
- **D5 — What text reaches the agent.** Only pending items, never the PR's other
  comments. A thread is given with its eligible comments and the user's own replies; a
  reply by anyone else is replaced by one line, "(a reply by ‹login›, who is not among the
  people who can start this Bot, is left out)". The engine passes the list through `known.comments`
  and the existing `prCommentsSection` (marking, sanitising, 24,000 cap, "N more threads
  not included"); review bodies get a section of their own in the same text. A
  `review-comment` Bot's Action **must use `{prComments}`** (else the Bot is listed
  `unsupported` with its sentence): a run that does not know what was said would fetch
  the comments itself, unfiltered.
  Limit to state in the help text: the filter governs what starts a run and what GitWand
  writes into the instruction. An agent can still run `gh pr view --comments` by itself
  and read everything; the built-in instruction tells it to act only on the comments
  given, which is advice, not a guarantee (the same class of limit as `gh` and the push
  block).
- **D6 — One review, one run.** GitHub publishes a submitted review's comments together,
  but lone comments trickle. After a read that finds pending items, the engine reads the
  PR again on the next tick (D2c); it fires when the pending set is the same on two
  consecutive reads, or after 5 ticks whatever happens. One event carries every pending
  item of the PR; its id is `review-comment:<prUrl>#<newest item key>`.
- **D7 — Enabling does not fire on what is already there** (M5). The first complete pass
  after a Bot is turned on records every pending item it reads as *seen*, silently. The
  user is in front of the screen then, and the by-hand button exists. Items that arrive
  afterwards fire, including those that arrived while GitWand was closed, at the next
  launch (as a failing head does today; M6).
- **D8 — Handled memory.** Per Bot and PR, in `botStore`, a capped set of item keys
  (`t:<root databaseId>:<last eligible comment databaseId>`, `r:<review databaseId>`),
  each `seen`, `started` or `skipped`. A new eligible reply on a handled thread is a new
  key, so the thread is pending again. An edited comment keeps its key and does not fire
  again. As for heads: turning the Bot on again forgets `skipped`, never `started`.
- **D9 — Gates, in `decideBot`'s order, unchanged**: not `on` (changed), daily limit,
  an open run in the task (`isOpenRun`), a person's session (`isPersonSession`), and the
  last check in `launchBot` (`busy`). A skipped batch is dropped, not queued (P6), with a
  feed line; for both `activeRun` and `liveSession` the line carries the by-hand button
  (`FeedLaunch`), which opens the form as today. Consequence to know (M7): a finished
  Bot run's tab stays an open run until the user closes it, so a second review on the
  same task is skipped with that line.
- **D10 — Where the worktree must be.** For CI the worktree must be exactly at the PR
  head. Here the PR head must be **an ancestor of, or equal to, the worktree's HEAD**:
  local commits (a previous run's, not pushed) are fine, the comment may even be
  addressed there already; a worktree behind or diverged waits, one feed line per head
  (`markWaiting`), decided again later. Uncommitted changes do not block (nor do they
  for CI).
- **D11 — No loop.** A run cannot push (hard block) and is told not to comment; if an
  agent comments through `gh` anyway, the comment is the user's own and never counts
  (D4). Handled keys stop a re-read from firing twice. A review app that reviews again
  after each push needs the user's push each round, and each round counts against
  `perDay`: limited, not suppressed, as CI failing again is.
- **D12 — Consent.** `BotEnableDialog` for a `review-comment` Bot shows, besides both
  files and the level choice: "Owners, organisation members and collaborators of
  ‹owner/repo› start this Bot by commenting on your pull requests. The agent acts on their
  text before you read it." and the daily limit. The sentence names exactly whom D4 admits;
  it reads "People who can push to ‹owner/repo›" only if M2 adds the permission read. The enable record stores the trigger (and, slice B, the named apps).
  The level default keeps slice 6's rule (read only when the Action states none).
- **D13 — Third-party variables per trigger.** `ci-failed` → `{failingChecks}` only;
  `review-comment` → `{prComments}` only (filtered, D5). The other one keeps the Bot
  `unsupported`; the sentence names the trigger that allows it.
- **D14 — What the user gets.** Feed: "Bot ‹name› started a run on ‹task›: 3 review
  comments on PR #N (alice, bob)" (`bot-started`, linking the run); the run header
  "Started by Bot …" with that reason; the changes in Files, the commits in Integration;
  on the home, the run waiting for a follow-up is already a For you item. Nothing is
  replied or resolved: the threads stay open on the forge until the user pushes and
  resolves them in the PR pane (`gh_set_review_thread_resolved`, a click).
- **D15 — A fix that comes with the source** (see "Found wrong"): the by-hand
  `{prComments}` reads resolved state too, so "unresolved" is true from every launch
  point.

### Shape of the code (builder may adjust)

- Rust: `gh_pr_review_inbox(cwd: String, number: i64) -> ReviewInbox` in `commands/gh.rs`
  (`gh_base_repo`, `gh_cmd`, `output_with_timeout`, `GH_TIMEOUT`). Arguments discrete:
  `["api", "graphql", "-f", "query=…", "-f", "owner=…", "-f", "name=…", "-F", "n=12"]`.
  **Strings go with `-f`, never `-F`**: `-F` reads a value starting with `@` as a file.
  Registered in `lib.rs`; `gh.rs` is already a `rustModules` entry of the forge domain.
- Dev-server: pure parser `dev-gh-review-inbox.mjs` (pattern: `dev-gh-branch-pr.mjs`),
  route `/api/gh-pr-review-inbox`; `commandRegistry.ts` entry; typed wrapper in
  `utils/backend-pr.ts`; parity against a fake `gh` with a shared fixture. Forges are the
  first domain `2026-12-22-v4-internals-rebuild-design.md` puts on the Rust bridge (S4): if that has
  landed, the command declares `bridge: true` and needs no Node parser.
- `workspace/botReviewSource.ts` (reads, the `updatedAt` memory, the quiet minute),
  `workspace/reviewEligibility.ts` (pure: inbox → pending items, D4/D5),
  `botStore.ts` (item keys, `parseEnable` accepts `review-comment`), `botDecide.ts`
  (an event key instead of a head), `botLaunch.ts` (`BotEvent = CiEvent | ReviewEvent`,
  `known.comments`), `useBotEngine.ts` (a second branch in `onTask`, after CI),
  `botCatalog.ts` (D13), `botFile.ts` (`SUPPORTED_TRIGGERS`), `runRecords.ts`
  (`trigger: "review-comment"`), `actionVariables.ts` (review bodies, left-out replies),
  `BotEnableDialog.vue`, `BotList.vue`, `helpTopics.ts`, the 5 workspace dictionaries,
  `map/domains.mjs` for the new files. An ancestor check for D10: no frontend command
  runs `merge-base --is-ancestor` today (only helpers inside `bisect.rs`, `scratch.rs`);
  the builder reuses an ahead/behind read if one fits, else adds a small command with its
  route and parity.

## Failure and edge cases

- Inbox read fails, times out or is rate-limited: nothing fires, nothing is marked, the
  next tick retries; one `console.warn` with query strings removed (as `safeMessage`).
- `me` unknown or the store's read failed: no signal, no read; no feed line (transient).
- A comment deleted or a thread resolved during the quiet minute: it leaves the pending
  set; an empty set fires nothing.
- A review of 150 threads: `truncated`; the run gets the newest 100 within the cap and
  the text says how many were not read.
- A collaborator's comment quotes a stranger's text: it is the collaborator's text.
- A collaborator loses access later: the association is read at each read.
- A fork PR opened by the user against upstream: the association is relative to the
  **base** repository, so upstream's maintainers are eligible.
- Two Bots on `review-comment` in one repository: decided in file order; the second
  meets the first's open run and is skipped with its line.
- A CI Bot and a review Bot on the same tick: CI is decided first (D9 then skips the
  review batch, with the button).
- GitHub Enterprise: the query's fields were checked on github.com only; an older
  Enterprise schema is to verify on a real instance (QA owed).

## By agent and by OS

Nothing is agent-specific in the trigger. The start goes through `launchBot` and
`directForm`, so the refusals are those of runs: an agent not installed, Codex refused on
Windows (ROADMAP, slice 3), limits. Claude at write level raises permission cards that
wait for a person (B5); the "allowed without asking" rules of
`2026-12-22-v4-task-guardrails-design.md` (D8) do not answer in a Bot's run unless its M1
says so. The push block's gaps on Windows (no exec-path mirror) are those
of slice 6 and matter the same. `gh` must be on `PATH` and signed in on every OS; without
it the store has no authored list and the Bot never reads.

## Constraints

Workspace code stays lazy (main chunk unchanged; the total may be raised to the measured
value and reported); strings in the 5 workspace dictionaries; no pill-shaped buttons;
`gh` arguments discrete, no token in arguments or logs; comment text shown in the app
goes through `{{ }}` only; the classic interface is unchanged.

## Slices

- **A**: the inbox command, eligibility (people only), the engine branch, the store, the
  enable dialog, the feed lines, help text, D15.
- **B** (if M1 is yes): named review apps in the enable dialog; a "given to ‹Bot›" mark
  on threads in the PR pane.

## Left to the builder

The exact limits (threads, comments per thread, `REVIEW_SAFETY_MS`); the store's export
the engine reads; feed texts; how review bodies are laid out in the text; whether
`decideBot` is generalised or gets a sibling; the cap of the handled set.

## Tests

`reviewEligibility` exhaustively (each association, `Bot` authors, own last reply,
resolved, minimized, outdated, review states, left-out replies, unknown association);
the source (no read while `updatedAt` is still, the safety re-read, the quiet minute, a
failed read marks nothing); the store (keys, `seen` at enable, re-enable, reload, a
corrupt value); the engine (each gate, the ancestor rule, CI then review on one tick);
the Rust and dev parsers on one fixture, parity with a fake `gh`; `prCommentsSection`
with review bodies and hidden characters.

## QA owed (dev:web, then Tauri)

On `devlint/gitwant-git-tests`, a task PR and a second account with write access:
a review of 3 comments → one run, one feed line; a lone reply (**does `updatedAt`
move?**); a comment by an account without write access → nothing, and absent from the
text; a comment by an organisation member who has read access only (the M2 case: it starts
a run under the association rule, not under the permission read); the user's own comment → nothing; a resolved thread; enabling with old threads →
nothing; a comment made while the app was closed; a run tab still open; the limit; the
worktree behind the PR; an Action without `{prComments}`. Tauri packaged: `gh api
graphql` on macOS and Windows, an Enterprise host if one is at hand.

## The other postponed events

- **Task created**: removed from Bots by the maintainer (Bots spec, decision 2): the
  worktree setup hooks do the deterministic part and the user is there
  (`2026-12-22-v4-task-environment-design.md` adds a `taskCreated` hook event, D6, and an issue's
  text as the starting prompt, D8). What remains is
  the "launch this Action" option in the new-task dialog, listed as a follow-up of slice
  6 and not built; it is a launch point of Actions, not a Bot.
- **Time window**: postponed (Bots spec, non-goals; parent spec: "a new scheduler"). It
  needs a scheduler that only runs while the app is open, a task created for each run,
  and it has no event to bound it. This draft placed its limits "with the guardrails work";
  `2026-12-22-v4-task-guardrails-design.md` does not specify them (its rules are per task and per
  call, not a schedule's budget, and it lists them as a non-goal). The trigger needs a spec
  of its own and stays out until then.

## Found wrong in the roadmap or an earlier spec

- The parent spec and the ROADMAP describe `{prComments}` as the *unresolved* review
  comments. That holds only from the PR pane (`PrPane.vue` passes `known.comments`, which
  `GitHubProvider.listComments` stamped). From the launcher or the task menu,
  `actionResolve.ts` calls `ghPrComments`, whose rows have no `resolved` field
  (`map_comment`), so `sendableThreads` keeps resolved threads too. Both paths read the
  first 100 comments only, and the PR pane path treats every thread as unresolved when
  the thread read fails (`.catch(() => [])`).
- The dev-server comment above `/api/gh-pr-comments` says "paginated — up to 200"; the
  code asks for one page of 100.

## Decisions for the maintainer

Recorded as decided: only collaborators' comments count (the word is the decision's; what
it maps to on the forge is M2), and enabling a Bot at "may change files" is the consent
(Bots spec, decision 8); a quiet minute (P5); an event
during a live session is dropped (P6). Open:

- **M1 — Review apps (Copilot, CodeRabbit).** Recommended: not eligible by default; in
  slice B the user may name apps when enabling, stored in the enable record, never in the
  repository file. If "never": the Bot only serves human reviews. If "all apps": any app
  that can comment on the PR starts an agent, and an app's text is generated from
  whatever it read.
- **M2 — Who exactly may start the Bot (security; rewritten by the editor).** The text
  used to say "people with write access" while the rule tested the author association.
  They are not the same: an organisation `MEMBER` may have no access to this repository
  beyond reading it, and a `COLLABORATOR` may hold a read or triage role. Three answers:
  (a) the association as it is (`OWNER`, `MEMBER`, `COLLABORATOR`): no extra call, and the
  dialog says "owners, organisation members and collaborators", which in a large
  organisation can be many people who cannot push; (b) the association, then one
  permission read per new `MEMBER` or `COLLABORATOR` author
  (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`, kept for the session,
  only `write`, `maintain` or `admin` pass, a failed read is not eligible): "people who
  can push" becomes true, at one call per new author; which rights the reading account
  needs for that endpoint is to verify in a spike; (c) `OWNER` only, plus logins the user
  names when enabling. The author of this draft recommended (a). The editor recommends (b)
  if the spike shows the read works with the rights of a PR's author, else (a) with the
  exact sentence; the decision is the maintainer's, and it is the one place in this spec
  where the wording of the consent depends on it. For comparison, a task started from an
  issue (`2026-12-22-v4-task-environment-design.md` D8) uses the same association only to word a
  warning, because there the user reads the text before any agent does.
- **M3 — Plain PR conversation comments.** Recommended: out. They have no resolved state
  and are mostly talk ("thanks", "LGTM"), so each would fire. If in: same author filter,
  and every such comment by a collaborator starts a run once.
- **M4 — Only PRs you opened.** Recommended: yes; it is also what the store reads
  cheaply. If any task PR: a task made from a colleague's PR reacts to reviews addressed
  to them, and those PRs need the per-minute read of approach 2.
- **M5 — Turning a Bot on with unresolved comments already there.** Recommended: nothing
  starts. If it fires: a run starts within a minute of enabling, on old threads.
- **M6 — Comments that arrived while GitWand was closed.** Recommended: they fire at the
  next launch, after the quiet minute, as a failing head does. If not: each launch only
  records them, and the morning's review waits for the by-hand button.
- **M7 — A new review while the Bot's previous run tab is still open.** Recommended for
  this slice: skipped with the feed line and the button (the built rule). The other
  answers (queue it, or send it as a follow-up to that run) change the "any open run
  blocks" rule of slice 6 and need their own design.
