# v4 — Per-project identity everywhere (design)

Date: 2026-12-22. Branch: `v4`. Status: kept for 4.0 by the maintainer on 2026-12-28; slices 1 and 2 built on 2026-12-29, slice 3 on 2026-12-30.

Source: `ROADMAP.md`, "v4.0.0 — The workspace", **Regroup**: "Per-project identity
everywhere (from the #246 review) — the project's identity (`commitIdentityFor`) reaches
plain commits and custom automations only; amend, split, `--no-ff` merge, revert and
cherry-pick still use git's config […]. Route every commit-creating command through it.
Also key `identityOverrideByRepo` on a canonical path (case-folded on case-insensitive
filesystems, worktrees resolved to their main repo)". Also closes the item the files-commit
spec left open (`2026-12-05-v4-files-commit-design.md`, "Per-project identity resolved
through the main repository for a linked worktree").

Read on `v4` at fa48edbe. Git facts below were measured with git 2.54.0 in a scratch
repository (global and system config off).

## Why

A project's identity is a name, an email and a signing key that must travel together
(`useIdentity.ts`, `commitIdentityFor`). Today exactly three call sites pass it:
`useGitRepo.ts` (classic commit), `useCustomAutomations.ts`, `workspace/useTaskCommit.ts`.
Every other command that writes a commit uses whatever `git config` resolves, so one
branch can hold commits by two people that are the same person, and a forge shows
"Unverified" on half of them. v4 makes this worse in two ways: a task lives in a linked
worktree, whose path is not the key the override was stored under, so **every task commit
of a project with an override silently uses the global default profile (or git's config
when there is none)**; and most commits are
now made by agents, which GitWand's `-c` injection never reaches.

## What exists (checked in the code)

- `composables/useIdentity.ts`: `resolveIdentity(cwd)` = `identityOverrideByRepo[normaliseCwd(cwd)]`
  > `activeIdentityId` > null. `commitIdentityFor(cwd)` returns `{name, email, signingKey}`
  trimmed, or null. `normaliseCwd` (`useSettings.ts`) is textual only: backslashes to `/`,
  no trailing slash. No case folding, no symlink, no worktree resolution.
- `git_commit` (`commands/ops.rs`) takes `identity_name`, `identity_email`,
  `identity_signing_key` and puts `-c user.name= -c user.email= [-c user.signingkey=]`
  before `commit`. Dev twin: `/api/git-commit` in `dev-server.mjs`, same arguments.
- The classic UI chooses the override in `RepoSidebar.vue` (identity menu) and
  `SettingsPanel.vue`. **The workspace has no identity surface at all** (no string in
  `locales/workspace/en.ts`, nothing in `src/workspace/*.vue`).
- Main-repository resolution already exists in Rust: `main_worktree_root(cwd)`
  (`commands/worktree_trust.rs`, first entry of `git worktree list --porcelain`,
  canonicalized), `common_dir` and `record_key(raw, windows)` (`worktree/record.rs`:
  verbatim prefix stripped, `/` to `\`, lowercased on Windows only).

### Every command that creates a commit, and the identity it uses today

"config" = whatever git resolves in that directory (repo, global, env). A = author,
C = committer; "kept" = the original commit's author, which is git's behaviour.

| Command (Rust, `commands/ops.rs` unless noted) | Dev route | Git operation | Today | With the project identity (measured) |
|---|---|---|---|---|
| `git_commit` | `/api/git-commit` | `commit -m` | **project** | A, C project |
| `git_amend_commit` | `/api/git-amend-commit` | `commit --amend -m` | config | A kept, C project |
| `git_split_commit` | `/api/git-split-commit` | `reset --mixed HEAD^`, two `commit -m` | config, and **A is no longer the original author** | A, C project (see M2) |
| `git_merge` (ff or not, `--no-ff`) | `/api/git-merge` | `merge` | config | A, C project |
| `git_pull` (merge / rebase, autostash) | `/api/git-pull` | `pull --no-rebase` / `--rebase` | config | merge: A, C project; rebase: A kept, C project |
| `git_revert_commit` | `/api/git-revert-commit` | `revert --no-edit` | config | A, C project |
| `git_cherry_pick` (not `--no-commit`) | `/api/git-cherry-pick` | `cherry-pick` | config | A kept, C project |
| `git_rebase_onto` | `/api/git-rebase-onto` | `rebase <onto>` | config | A kept, C project |
| `git_interactive_rebase` | `/api/git-interactive-rebase` | `rebase -i` (squash, fixup, reword) | config | A kept (first of a squash), C project |
| `git_restack` (`stack/restack.rs`) | `/api/git-restack` | `rebase --update-refs --onto` | config | A kept, C project |
| `git_operation_action` continue / skip | `/api/git-operation-action` | `merge|cherry-pick|revert|rebase --continue` | config | as the operation; **git does not remember the `-c` of the command that halted** |
| `git_exec` from `useAbsorb.ts` | `/api/git-exec` | `commit --fixup=`, `rebase --autosquash` | config | A, C project; then A kept, C project |
| `git_exec` from `useInteractiveRebase.ts` | `/api/git-exec` | `rebase --continue` / `--skip` | config | as rebase |
| `git_stash` (and pull's autostash) | `/api/git-stash` | `stash push` | config | A, C project (stash commits) |
| `git_create_tag` with a message | `/api/git-create-tag` | `tag -a` | config | tagger project |
| `worktree_merge_back_prepare` (`worktree/merge_back.rs`) | `/api/worktree-merge-back-prepare` | `commit --no-verify` "wip(‹task›): uncommitted work at merge-back", signing and hooks off | config | A, C project |
| merge-back merge / rebase (`App.vue` `runMerge`, `runRebase`) | through `git_merge`, `git_rebase_onto` | | config | as above |
| `scratch_worktree_merge_back` (`commands/scratch.rs`) | none (registry GAP) | "gitwand: scratch resolution" commit, then `merge --squash --ff-only` | config | squashed away: never in a branch |
| snapshots (`git/snapshot.rs`) | `/api/snapshot-*` | `commit-tree` under GitWand's refs | config | never in a branch |
| combined diff replay (`combined/replay.rs`) | `/api/git-combined-diff` | `commit-tree`, `SYNTHETIC_ENV` | fixed "GitWand" identity | unchanged |
| Forge merges (`gh_merge_pr`, `gl_merge_mr`, `az_`, `bb_`, `gitea_`) | their routes | on the forge | the forge account | out of reach |
| **Agent in a terminal session** (`commands/terminal.rs`) | `/api/terminal-*` | whatever the agent runs | config (nothing is injected; env allowlist is `GITWAND_*` only) | D7 |
| **Background run, Bots** (`commands/agent_runs.rs`, `run_push_block.rs`) | `/api/run-*` | whatever the agent runs | config | D7 |

Measured, the two that surprise: after `git -c user.name=Proj rebase` halts on a conflict,
`git rebase --continue` without `-c` commits as the config identity; and `git -c
user.name=Proj commit` is overridden by `GIT_AUTHOR_NAME` / `GIT_COMMITTER_NAME` in the
environment (author and committer "Env") and by a repository `author.name` (author
"CfgAuthor", committer "Proj").

## Goals

1. Every commit, tag and stash GitWand itself writes in a project carries the project's
   identity as committer (and as author where git makes the runner the author), with its
   signing key.
2. The same project resolves to the same identity through any spelling of its path and
   from any of its linked worktrees, task worktrees included.
3. A caller cannot forget: the identity is attached in one place, and a test fails when a
   commit-creating command is added without it.
4. Existing overrides keep working after the upgrade, with no step for the user.
5. An agent's commits in a project with an identity are either made with it or reported
   as a fact before they are pushed.

## Non-goals

- SSH key routing per identity and the wrong-account guard (roadmap v4.4.0, "Identity").
- Forge-side merges, the `gh` account, and what `@gitwand/mcp` or `@gitwand/cli` do: they
  have no access to the desktop settings.
- Re-keying the other `normaliseCwd` maps (`pinnedBranchesByRepo`, `remoteImagesByRepo`,
  `branchUpdatePromptSkips`, AI templates…). The new key helper is written so they can
  move later; whether a linked worktree should share them is a question per map.
- Restructuring the commands by domain (`2026-12-22-v4-internals-rebuild-design.md`, S1). This spec adds
  a parameter to existing commands where they are: slice 2 here and that pure move of
  `ops.rs` are done one after the other, the move first.
- Snapshot, scratch-resolution and combined-diff commits: GitWand's bookkeeping, never
  in a branch.

## Anti-goals

- Never write `user.name` / `user.email` into a repository's config on the app's own
  initiative (`backend.ts` `gitCommit` promises "the repo's git config is left untouched").
- Never change an author git would keep: no `--reset-author` on amend, cherry-pick or
  rebase unless the user asked for it.
- Never guess an identity: an override whose profile is gone resolves to "none", as
  `repoIdentityId` does today, not to the global default silently presented as the
  project's.

## Approaches considered

**A. One helper on each side, attached in `backend.ts` (recommended).** Rust gets
`identity: Option<CommitIdentity>` on each command of the table and one function that
turns it into the `-c` arguments; the dev-server gets the twin. `backend.ts` resolves the
identity inside each wrapper, so callers pass nothing. Trade-off: about fifteen commands
gain a parameter; the mechanism stays the one #246 shipped and nothing is written
anywhere.

**B. Write the identity into the repository's local config when the override is chosen.**
Every tool then agrees, agents and the user's own terminal included, with no parameter at
all. Trade-off: the app edits `.git/config` on a menu choice, two sources for one fact
(settings and config) that drift when either is edited, and the global default identity
(`activeIdentityId`) would need writing into every repository or `--global`. Rejected as
the default; kept as an explicit, clicked remedy for agents (D7, M3).

**C. Environment variables (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) on GitWand's git
processes.** Beats every config, `author.name` included. Trade-off: no variable carries a
signing key, and it changes precedence relative to what shipped in v3.12.1. Rejected.

## Design

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

### D1 — One type, one helper per side
`CommitIdentity { name, email, signingKey? }` (serde camelCase) replaces `git_commit`'s
three loose parameters. Rust: `identity_args(&Option<CommitIdentity>) -> Result<Vec<String>, String>`
in `git/cmd.rs`, returning `["-c","user.name=…","-c","user.email=…",("-c","user.signingkey=…")]`
or nothing; it trims, returns nothing unless both name and email are non-empty (today's
rule), and refuses a value holding a newline or NUL. Each value is one argv element, never
a shell string. Dev-server: `identityArgs(identity)`, same rule. The arguments go before
the subcommand, as today.

### D2 — Which commands take it
Every row of the table marked config down to `worktree_merge_back_prepare`, i.e.:
`git_amend_commit`, `git_split_commit` (both commits), `git_merge`, `git_pull`,
`git_revert_commit`, `git_cherry_pick`, `git_rebase_onto`, `git_interactive_rebase`,
`git_restack`, `git_operation_action`, `git_stash`, `git_create_tag`,
`worktree_merge_back_prepare`. Not `scratch_worktree_merge_back`, snapshots or the
combined replay (non-goals). `prepare`'s WIP commit keeps "no hooks, no signing" (the
reason is written in `merge_back.rs`: they could rewrite, block or prompt) and only gains
the name and email.

### D3 — `git_exec` stops creating commits
`git_exec` is a raw passthrough and stays without identity. Its three commit-creating uses
move to typed commands: `useInteractiveRebase.ts` continue / skip go through
`git_operation_action("rebase", …)` (it already sets `GIT_EDITOR=true`, which is what the
`-c sequence.editor=true` there was for; the builder checks a `reword` step still
continues without an editor). `useAbsorb.ts` gets `git_commit_fixup(cwd, target, identity)`
and `git_rebase_autosquash(cwd, base, identity)` (new commands, each with a dev route, a
registry entry, a `domains.mjs` entry and parity coverage on a temp repository). Dev-server routes named in this spec are needed until `2026-12-22-v4-internals-rebuild-design.md` (S7) switches the command's domain to the Rust bridge; a command added after that switch declares `bridge: true` in the registry instead of a Node route.

### D4 — Attached in `backend.ts`, enforced by the registry
The wrappers of D2 and D3 call one private `identityFor(cwd)` in `backend.ts` and send
`identity`; `gitCommit` loses its third parameter and the three call sites stop passing
it. `commandRegistry.ts` entries gain `identity: true` for these commands;
`commandRegistry.test.ts` then checks, by reading `backend.ts` as it already does, that
each such wrapper's payload has `identity`, and by reading the Rust registration, that the
command has the parameter. A new commit-creating command without the flag is the review's
job; one with the flag and no parameter fails the test.

### D5 — Author and committer, per operation
Follow git, as measured in the table: the runner becomes committer everywhere; author only
where git makes it so (commit, merge, revert, fixup, stash, tag, the merge-back WIP
commit). Amend, cherry-pick and every rebase keep the author. Split: see M2.
Continue and skip always carry the identity, because git forgets it at the halt.

### D6 — The key: the main repository, canonical
New read command `repo_identity_key(cwd) -> { key, mainRoot }` (route
`/api/repo-identity-key`, parity on a temp repository with a linked worktree and a
symlinked spelling): `main_worktree_root(cwd)`, then `record_key(…, cfg!(windows))`, then
`/` separators. This is **the one key for "which repository is this folder"** among the
specs of this day (editor's call): it lives beside `record_key` as a plain function, and
the opened-repository registry (`2026-12-22-v4-ipc-scoping-removals-design.md` D1, whose `repo` entry
is the same canonical main root), the guardrails store and the worktrees view compare paths
through it. Once that registry exists, the main root comes from its `admit` (file reads
only, no git process) instead of `main_worktree_root`. `canonicalize` gives the on-disk case on macOS (`realpath` printed
`CaseProbeGW` for `caseprobegw` here; the builder pins this with a Rust test), Windows is
lowercased by `record_key`, Linux is left as is. Not a repository, a bare repository or a
git failure: the command errors and the frontend falls back to `normaliseCwd(cwd)`, so
identity never blocks a commit.
Frontend: `utils/repoKey.ts` (main chunk, small) caches `cwd → key` per app run.
`resolveIdentity`, `repoIdentityId`, `commitIdentityFor` and `setRepoIdentity` become
async; `useIdentity(cwd)` fills a ref when the key arrives and shows the global default
until then (it is what a missing override shows today).

### D7 — Agents
GitWand cannot put `-c` on a git the agent starts. What the code already records
(`run_push_block.rs` module doc): Claude Code rebuilds `GIT_CONFIG_PARAMETERS` in its tool
shells, Codex's default shell policy drops variables whose name contains `KEY`, and a
directory prepended to `PATH` survives. So:
- **Background runs and Bots** (they have the push block's `git` shim): the identity's
  entries join the shim's `params`, so every git the run starts gets them. Unix only where
  git starts git (no exec-path mirror on Windows: the env layer alone, which Claude Code
  rebuilds). Codex runs are refused on Windows (`codex_platform_refusal`,
  `commands/agent_runs.rs`), so that gap concerns Claude Code, Vibe and OpenCode runs.
  `run_push_block.rs` is generalised by `2026-12-22-v4-task-guardrails-design.md` (slice 1: `BlockSet`,
  the wrapper on agent tabs): this slice comes after it and adds only the `params` entries.
- **Terminal sessions** have no shim today and get nothing injected. (After task-guardrails
  slice 1 an agent tab of a task with push or commit blocked has the wrapper; the identity
  entries can then ride it there, on Unix, if that slice's spike shows the layer survives in
  each agent's tool shells. Unguarded tabs, shell tabs and Windows stay as described here.)
  Instead the fact is shown:
  Integration mode's pre-push facts gain "‹n› commits are not by ‹project identity›"
  (committer email differs, read with one `git log --format=%ce base..HEAD`), with two
  clicked remedies: **Rewrite as ‹identity›** (`git -c … rebase --no-ff base`: committer only, authors kept, refused once the
  branch is pushed; that `--no-ff` re-commits every commit with the new committer and
  re-signs is to verify in a spike), and
  **Use this identity in this repository** (M3).
Per agent, nothing else differs: Claude Code, Codex, OpenCode and Vibe all commit through
the `git` on their `PATH`.

### D8 — The workspace shows who commits
The task commit panel (`workspace/useTaskCommit.ts` and its view) shows "‹name› ‹email›"
under the message field, with the same menu as `RepoSidebar.vue` (project override,
"follow the default", "Manage identities"). Strings in the five workspace dictionaries.
Without it Goal 2 is invisible and unfixable from the workspace.

### D9 — Migration of existing overrides
No bulk pass (old keys may point at folders that are gone or unmounted). On the first
resolution of a canonical key with no entry: take `identityOverrideByRepo[normaliseCwd(mainRoot)]`,
else the entry of the opened path's old key; if found, write it under the canonical key
and delete the old keys read. Lookups never read an old key once the canonical one
exists. `setRepoIdentity` writes the canonical key only. `removeIdentity` already sweeps
every key. Precedent for read-through with cleanup on write: `useAiTemplates.ts`
(`map?.[normaliseCwd(cwd)] ?? map?.[cwd]`). Settings are re-read fresh before the write
(the v3.12.2 stale write-back). No new settings field, so `AppSettings` and
`SettingsPanel.vue`'s `Settings` stay in step untouched.

## Failure and edge cases

- Linked worktree and main repository both had an override, different: the main
  repository's wins at promotion; the worktree's old entry is left orphaned and ignored.
  One identity per repository is what the roadmap line decides.
- `GIT_AUTHOR_*` / `GIT_COMMITTER_*` in GitWand's environment, or `author.name` /
  `committer.name` in the repository, outrank `-c user.*` (measured). Left as git's
  precedence; the commit panel line (D8) reads the effective pair with
  `git -c … var GIT_COMMITTER_IDENT` so it shows what will really be written, not the
  profile.
- Signing: `user.signingkey` only selects the key; whether a commit, merge or tag is
  signed stays `commit.gpgsign` / `tag.gpgSign` / `gpg.format` of the user's config. A
  profile key of the wrong format for `gpg.format` makes git fail; the error is git's,
  shown as today. A signing failure in the middle of a rebase stops it: reported as a
  failure with the operation left in progress, not as a conflict.
- Profile with a name and no email (or the reverse): no injection, as today.
- Rebase started outside GitWand and continued inside: continues with the project
  identity. Started inside and continued in a terminal: config identity; the pre-push
  fact (D7) catches it.
- Windows: a task worktree on another drive than the repository, UNC paths and `\\?\`
  spellings all reduce through `record_key`. Case-sensitive directories (WSL-enabled
  folders) are folded like the rest: accepted.
- Dev-server: every route of D2 takes `identity`; `scratch_worktree_merge_back` stays a
  registry GAP, untouched.

## Constraints

No shell interpolation; `safe_repo_path` for any path from the frontend; names, emails
and key ids stay out of `record_cmd` (as today: it logs `git commit -m …` only); new
commands in `backend.ts`, `commandRegistry.ts`, `domains.mjs`; workspace strings in the
five dictionaries; `utils/repoKey.ts` and the `backend.ts` change are main-chunk code and
must stay small (measure the budget, raise to the measured value and report it).

## Slices

1. **Key and migration** (D6, D9) with D8's read-only line. Fixes task worktrees at once.
2. **GitWand's own commands** (D1–D5), Rust and dev-server together, with the registry test.
3. **Agents** (D7): shim params for runs, the Integration fact and its two remedies.

## Left to the builder

The exact Rust signature threading in `stack/restack.rs` and `worktree/merge_back.rs`;
whether `git_pull` passes the identity to its autostash (one git process, so yes by
construction: confirm); the `reword` check of D3; the wording of the D7 fact.

## Tests

Rust, on real temp repositories with a config identity "Glob" and an injected "Proj": one
test per row of D2 asserting `%an` / `%cn` (and `%(taggername)`) as the table says; a
halted rebase continued through `git_operation_action` commits as Proj; `identity_args`
refuses a newline; `repo_identity_key` equal from the main root, a linked worktree, a
symlink, and a different case on macOS and Windows. Vitest: promotion order of D9, the
orphan case, a dangling profile id, the registry guard. Parity: the new routes and
`identity` on `git-amend-commit`, `git-merge`, `git-cherry-pick`.

## QA owed

dev:web: set an override on a repository, open a task of it, commit from Files, amend,
revert, cherry-pick, a conflicting rebase continued, a `--no-ff` merge, an annotated tag;
read `git log --format='%an %cn %G?'`. Then Tauri on macOS (case and `/tmp` versus
`/private/tmp` spellings) and Windows (drive-letter case, a task worktree, a signed
commit with the profile's key).

## Decisions for the maintainer

- **M1 — Stash and annotated tags take the identity too.** Recommended: yes (the tagger
  is pushed; the stash is cheap and consistent). Otherwise: two rows leave D2, nothing
  else moves.
- **M2 — Split commit: who is the author of the two halves?** Today both halves are
  authored by whoever splits, even a colleague's commit. Recommended: keep the original
  author and author date on both (`--author`, `--date`), committer = project, which is
  what amend and rebase do. Otherwise (author = project): simpler, and it is what a manual
  `reset` + two commits gives in git.
- **M3 — "Use this identity in this repository": may GitWand write `user.name`,
  `user.email` (and `user.signingkey`) into the repository's local config on a click?**
  Recommended: yes, as an explicit remedy only, never on choosing an override; it is the
  one way terminal agents and the user's own shell agree. Otherwise: terminal agents'
  commits can only be reported and rewritten after the fact.
- **M4 — Rewriting an agent's commits before push (D7).** Recommended: offer it, committer
  only, authors kept, refused once pushed. Otherwise: the fact is shown and the user fixes
  it by hand.
- **M5 — Environment or `author.name` outranking the project identity.** Recommended:
  leave git's precedence and show the effective identity. Otherwise: force with
  `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, which loses nothing but overrides a choice the user
  made in git itself.

Decided already, not reopened: worktrees resolve to their main repository and the key is
canonical (the roadmap line); the signing key travels with name and email (#246,
`commitIdentityFor`'s comment); bookkeeping commits run with no hooks and no signing
(`scratch.rs`, `merge_back.rs`).

## Slice 1 as built (2026-12-29)

- No cache of `cwd → key` and no `utils/repoKey.ts`: a commit asks git each time, so a
  folder reused by another repository cannot commit under the previous one's identity.
- A second read command, `git_committer_ident`, gives the line under the message: `gitExec`
  does not allow `-c`, on purpose. It shows the committer; an `author.name` or
  `GIT_AUTHOR_*` that differs is not shown.
- The line is read-only: the choice is made in Settings → Git, which opens on the task's
  repository.
- An old key is deleted when it is read, even if the canonical one exists: a worktree's
  former choice cannot come back once the project's is cleared.
- Not covered: an override kept under a link to the repository, when only one of its
  worktrees has been opened since the upgrade. It is taken over when the repository is.

## Slice 2 as built (2026-12-29)

- M1 and M2 as recommended: stash and annotated tags take the identity; both halves of a
  split keep the author and date of the original.
- `identity_args` lives in `commands/identity.rs`, next to the committer it announces.
- One more writer than the table lists: moving an annotated tag (`gitRetagTo`) ran
  `tag -f -a` and its push through `git_exec`. `git_create_tag` takes `force` instead.
- With no commit, rebase or tag left to run through `git_exec`, the three left its table
  (`exec_allowed.json`): it refuses them.
- `git_rebase_autosquash` runs with `-i`: before 2.44, git ignores `--autosquash` without it.
- The identity goes with `git pull` as a whole, so its autostash has it too.
- A `reword` goes on without an editor (parity test, both backends).
- The registry test reads the Rust signatures both ways: a command that takes an identity
  must be marked, and a marked one must take it and be sent it.

## Slice 3 as built (2026-12-30)

- The identity's entries ride the push block: `push_block_layer` puts them in the
  environment and in the shim's `params`, for every turn of a run. On Windows they stay in
  the environment: cmd would read a name through its code page and its quoting.
- An agent tab has them when its pushes are held. When only its commits are, it writes none.
- **Not `rebase --no-ff`** (spike, git 2.54). It does re-commit with the new committer and
  keeps the authors, but it drops the merges, and "Update from target" makes one;
  `--rebase-merges` keeps them by merging again, so a conflict settled by hand would come
  back. `identity_rewrite` makes each commit again with `git commit-tree` instead: same
  tree, message, author and parents, signed when `commit.gpgsign` says so. Nothing is
  merged, the files and the index are not touched, uncommitted changes can stay. The branch
  moves at the end, in one `update-ref` from the head the question was about.
- Only commits no remote has are counted or rewritten. The rewrite is refused on a branch
  with a remote branch of its name (or that had one), during an operation, and while an
  agent works.
- The expected committer is the one git would write with the profile (`git var`), so a
  repository's own `committer.email` is respected, not reported for ever.
- **Use this identity in this repository** writes the common config: every worktree gets it.
  A profile without a signing key leaves the repository's `user.signingkey` as it is.
- Commands: `identity_commits`, `identity_rewrite`, `identity_use_in_repo`
  (`commands/identity_commits.rs`, `dev-identity.mjs`).
- Owed: the installed app, Windows, a signed rewrite with a real key.
