# v4 workspace: start a task from another branch or from a PR

Date: 2026-12-18. Status: design. The two product choices were made by the maintainer the same day (see "Decisions").

## Intent

The New task dialog always starts from the repository's default base, for example "Based on origin/master, fetched 1 s ago". The maintainer works on branches shared with colleagues and reviews PRs, so a task must also be able to start:

- **from another branch**, either as the starting point of a new `task/<name>` branch or by working **on that branch itself**;
- **from a PR**, working on the PR's branch, to continue it, address its review or try it. This covers PRs from the same repository **and from forks**.

## What exists

- **`worktree_create`** (`src-tauri/src/worktree/create.rs`) already takes:
  - `base`: any revision, resolved by `resolve_explicit_base`, and a new branch is cut from it with no upstream (§5.2 of the worktree spec);
  - `branch`: a **local** branch that exists is checked out as is; a new name creates it.

  It does not handle:
  - a branch that exists **only on the remote**: it would be cut as a new branch with no upstream, so pull and push from Session would not work on it;
  - a PR.
- **PR checkout in the classic interface** (`gh_checkout_pr` → `github_api::rest_checkout_pr` → `checkout_pr_head`, with `gh pr checkout` as the fallback):
  - it already knows where a PR's head lives (the base repository, even when the local repository is a fork);
  - it fetches `pull/<n>/head` into a local `pr-<n>` branch, moves that branch only forward, and refuses with an explanation when it holds commits the PR lacks;
  - but it checks out **in the current checkout**, which a task must never touch.
- **Branches**: `git_branches` lists local and remote branches (`is_remote`, `upstream`, last commit date).
- **PRs**: `gh_list_prs` lists open PRs. It does not say which ones come from a fork.
- **The dialog**: `NewTaskDialog.vue` (a name and the base line) and `useNewTask.ts` (`creation.create(repo, { name, kind: "task" })`).

## Decisions (2026-12-18, the maintainer)

1. **From a branch: both modes.** "New branch `task/<name>` from X", or "Work on X": a worktree on the existing branch, local or only on the remote. The remote case creates the local branch tracking the remote one, so pull and push work.
2. **From a PR: the PR's branch, same repository and forks.**
   - A same-repository PR is the "work on the branch" mode applied to its head branch: tracked, push possible, so a fix goes into the PR.
   - A fork's PR is fetched from `pull/<n>/head` into a local branch `pr-<n>`, with no upstream. The dialog and the task say plainly that a push to the fork is not supported.

## Design

### The dialog

The dialog keeps its size class `sm`, or moves to `md` if the lists need it. Above the name, a **"Start from"** segmented control offers three choices:

1. **Default base**: today's behaviour and line ("Based on origin/master, fetched 1 s ago"). It is the default.
2. **Branch**:
   - a filterable list of branches:
     - local branches first, then remote-only ones (`origin/x` when no local `x` exists);
     - most recent commit first;
     - each shown with its last commit date;
     - the task branches already open in a task marked, and unavailable for "Work on";
   - under the list, two choices for the selected branch:
     - "New branch `task/<name>` from `<branch>`";
     - "Work on `<branch>`" (the default when the branch is not the default base).
   - The name is pre-filled with the branch name (without `origin/`) in "Work on", and stays editable. It names the task and the folder, not the branch.
3. **Pull request** (GitHub repositories only, as the rest of the workspace's PR features):
   - a filterable list of open PRs: number, title, author, head branch, draft, and a **fork** badge;
   - the name is pre-filled with the PR title, editable;
   - under a fork PR, one sentence: "From a fork: you can work and commit here; pushing to the fork is not supported."

Loading and failures:

- Lists load when their choice is opened, never at dialog open.
- A list that fails shows its error and Retry. The other choices still work.
- `Enter` in the filter selects the first match.
- Create stays disabled until a branch or PR is selected.

### Backend

`worktree_create` gains one optional field: `source`. Absent, today's behaviour is unchanged. When given, it is one of:

- `{ kind: "branch", ref, mode: "new" }`: `base = ref` (today's explicit base). A remote ref like `origin/x` is allowed.
- `{ kind: "branch", ref, mode: "work" }`:
  - a local `ref`: checked out as is (today's existing-branch path);
  - a remote-only `<remote>/<branch>`: `git fetch <remote> <branch>`, then `git worktree add --track -b <branch> <path> <remote>/<branch>`. When a local branch with that name already exists, the local one is used.
  - Before anything is written, a branch already checked out in another worktree is refused with the task's name: "<branch> is already open in the task <name>".
- `{ kind: "pr", number }`:
  - The PR's head repository, branch and number are resolved first, with the same rules as `rest_checkout_pr`, and `gh pr view --json headRefName,headRepositoryOwner,isCrossRepository` when REST is not available.
  - **Same repository**: same as `branch/work` on `origin/<headRefName>`.
  - **Fork**: `checkout_pr_head` is split in two:
    - `prepare_pr_branch` fetches, pins `FETCH_HEAD`, then creates or fast-forwards `pr-<n>`, and refuses when it diverged. It is shared with the classic checkout, whose behaviour is unchanged.
    - The checkout is left to the caller: the classic path runs `git checkout pr-<n>`, the task path runs `git worktree add <path> pr-<n>`.

Common to every source:

- **The task record** stores the source: `{ kind, ref | number, fork }`. The task row and the centre header can then say "PR #123" or "on feature/x", and the merged-PR hint keeps working.
- **dev:web**: the dev-server's `/api/worktree-create` takes the same `source`, with a devserver test per source.
- **PR list with a fork flag**: `gh_list_prs` adds `isCrossRepository` (gh) and `head.repo.full_name != base.repo.full_name` (REST) to each entry, as `crossRepo: boolean`. The extra field is ignored by today's callers.

### What does not change

- Default-base creation, and its trust prompt for worktree hooks.
- A task never touches the main checkout.
- A new `task/<name>` branch still tracks nothing (§5.2). Only "Work on" a remote branch, or a same-repository PR, tracks, because that is the point of those modes.

## Non-goals

- GitLab MRs, Azure, Bitbucket and Gitea PRs (later, as for the merged-PR hint).
- Pushing to a fork's branch (needs `maintainer_can_modify` and a remote for the fork).
- Creating a task from a closed or merged PR.
- Choosing a different base for an existing task.

## Anti-goals (a failure even if it works)

- A "Work on" task that silently cuts a new branch: the line under the name always says which branch the task will be on, and whether it tracks a remote one.
- Two tasks on one branch: refused, naming the task that has it (git would refuse anyway, with a less helpful message).
- A fork PR task that seems pushable: the badge, the sentence and the push step say so.

## Tests

- **Rust, real temporary repositories:**
  - each `source` kind, against a bare "origin" with a remote-only branch;
  - `refs/pull/7/head` for a same-repository PR and for a fork PR, using the `update-ref` pattern of the existing PR tests;
  - the refusal when the branch is already open in another worktree;
  - the record's source field;
  - `prepare_pr_branch` shared with the classic checkout, whose tests still pass.
- **Dev-server:** the same cases on `/api/worktree-create`.
- **Frontend:**
  - the dialog's three choices;
  - the name pre-fill;
  - the "Work on" default;
  - a fork's sentence;
  - a list failure with Retry;
  - Create disabled until something is selected;
  - `useNewTask` passing `source`.
- **QA `dev:web`** on `devlint/gitwant-git-tests`:
  - a local branch and a remote-only branch, in both modes;
  - a same-repository PR, then a push from Session landing in the PR;
  - a fork PR, if the QA repository has one; otherwise in Rust tests only.
