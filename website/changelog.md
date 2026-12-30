---
title: Changelog — GitWand
description: Release history for GitWand — the native Git client with AI conflict resolution. Follow new features, fixes, and improvements across every version.
---

# Changelog

## v4.0.0 — December 2026

### One repository, several agents, a branch each

GitWand now has two interfaces. The new one, the **Workspace**, is organised by task: a folder, a branch, and whoever works in it, you or an agent. The one you know is still there, under the name **Classic**, and nothing was taken out of its daily use.

At the first start after the update, a launch screen shows both and lets you pick the one that opens. If you would rather decide later, the classic interface stays. A **Classic | Workspace** switch in each of them takes you to the other one whenever you like, with the same repositories and the same settings. A new installation opens the Workspace.

### A task, from the first prompt to the merge

The sidebar lists the tasks of all your open repositories. Each has three views.

- **Session** is the agent's terminal, for Claude Code, Codex, OpenCode, Vibe and others, or a plain shell. The status bar says whether the agent works, waits for an answer or has gone silent. You can interrupt it, stop it, and pick up a conversation that was cut short.
- **Files** shows what the task changed since it left its target, with the editor, the diffs and the commit.
- **Integration** takes the work home: push, open the pull request, follow its checks, merge.

The Git Tree, the pull request and its comments, and the restore points open beside the task. You can send a review comment or a failing check to the agent in one click.

### You see conflicts before they happen

GitWand simulates, in memory, the merge of each task with its target, and of the tasks of a repository with one another. The task's row shows how many files will conflict, while there is still time to change the order of things. Only committed work is counted.

### You keep your hand on what agents do

- **Answer from GitWand.** When Claude Code asks permission to run a command, GitWand shows the exact command: allow it once, or deny it with a reason.
- **Guardrails, task by task.** Refuse a task's agents `git push`, `git commit`, or both. It is a protection, not a guarantee: some paths get past it, Vibe's commits among them. GitWand lists the commits that did while an agent is open.
- **Go back.** With the Time Machine on, GitWand keeps a restore point before a session and before each turn it can see.
- **Let it work.** Start an agent in the background, save an instruction you repeat as an Action, or let a Bot start one when the CI fails on a GitHub pull request, within a daily limit. None of these runs can push through git.

### Nothing gets lost on the way out

Quitting, updating, or switching interface asks first when an agent is running or something is not saved. The window opens large the first time, then the way you left it.

### GitWand works where you said it could

GitWand now works only in the repositories you opened, through a window of your system that its own page cannot draw or answer. **The first launch asks one question**: which of your tabs and recent folders to keep. The commands its page may call are a written list, and adding an MCP server asks you in a system window. The [technical changelog](https://github.com/devlint/GitWand/blob/main/CHANGELOG.md) says what this does not stop.

### Also fixed

- The secrets scanner now sees PGP, encrypted and DSA private keys, in the app and in `gitwand scan`.
- The secrets pre-commit hook no longer announces secrets when no scan could run. If it is already installed, remove it and install it again from Settings → Hooks.
- The commit identity you chose for a project is used in all its worktrees.
- A worktree whose `teardown` never ends can be removed: GitWand stops the script after 60 seconds and asks you.

### Anonymous statistics

GitWand already sent one anonymous event per launch: a random install ID, the version, the system and the language. It now also says which interface opens, what you chose on the launch screen, and each switch between the two. No repository data, and the same switch in Settings turns all of it off.

## v3.15.6 — December 2026

### Your other worktrees stay yours

Git remembers each worktree, even while its folder is out of sight on a disk that is not connected. When GitWand removed a worktree, finished a task, or undid a failed creation, it also cleaned up every worktree whose folder was missing at that moment. Your files stayed on the disk, but Git lost track of the worktree, with its staged changes and any commit made outside a branch. The `gitwand` command could do the same after regenerating a lockfile.

GitWand now forgets only the worktree it is dealing with. "Prune stale" remains for the others, but it first names them, asks you, and reminds you to connect the disk if one of them is there.

### Automations stay in their lane

A custom automation can rebuild a file in conflict, a lockfile for instance, then commit the result. It committed everything: if other files were still in conflict, they went in too, with Git's conflict markers inside. An automation now runs only when every file in conflict is one that its rule names, and commits only when no conflict marker is left in them. Otherwise it stops and names the files to settle.

If you have used an automation since v3.11.1 while several files were in conflict, search your project for lines starting with `<<<<<<<`.

## v3.15.5 — December 2026

This is a second security release, the result of a wider check that followed v3.15.4. Please update.

### Names that Git took for options

A repository, or the server it comes from, chooses the names of its branches and tags. GitWand passed some of them to Git without checking that they were not options in disguise. This concerned the branch followed by a submodule, the default branch used as the base of a new worktree or task, release notes, AI suggestions and pull request texts, single tag pushes, remote branch deletion, and Azure DevOps and Bitbucket pull requests.

Depending on the case, a crafted name could overwrite a file or a submodule's local branch, or drop uncommitted changes. It could also name a program to run, but on your machine only when the remote is a local folder or a mounted share. Over ssh the command goes to the server, and over https Git ignores it. All these names are now checked first.

### Submodules are checked before they open

Opening a submodule in a tab runs Git in its folder. A repository could hold an ordinary folder built to pass for a submodule, and opening it ran a program chosen by its author. Cloning or opening the repository was not enough: it took a click on that entry in the submodule list, or on the submodule badge of an older commit. GitWand now checks the folder first, and tells you when it does not open it. Submodules with a space in their path, which used to be cut short, are now shown and opened correctly.

### Worktrees go where you expect them

A project can choose the folder of its worktrees in `.gitwandrc`. A repository could use it to have its files written anywhere you can write. Folders inside the repository or directly beside it work as before. For any other folder, GitWand now shows it and asks, once per repository and folder. Files copied into a new worktree can no longer follow a link out of it either.

### Cleaning up after a merge

After a merge, GitWand offers to delete the branch, and its copy on the remote too. That second part never worked: it looked for a tag of the same name instead. The branch is now really deleted from the remote, and GitWand tells you when the remote refuses.

### Nothing is settled behind your back

Some conflicts leave no marker in the file: an image changed on both sides, a file deleted on one of them, a text in an old encoding. GitWand took the absence of markers for a resolution. When it applied a merge or a rebase from its preview, or resolved a paused rebase by itself, it could empty such a file, keep one version without mentioning the other, or bring back a deleted file, then commit and announce a success. A hunk you had left out of the preview could even be committed with its markers.

GitWand now leaves these files alone. It stops, names them, and lets you choose what to keep. ⌘S in the merge editor no longer touches them either. And when a resolution cannot be saved, because the file is read-only for instance, GitWand says so instead of staging the unresolved file.

If you merged or rebased binary or non-UTF-8 files with GitWand, check that none of them is empty. If one is, a merge keeps both versions in Git's history; after a rebase, yours may only be recoverable for about 30 days. The 3.15.5 entry of [CHANGELOG.md](https://github.com/devlint/GitWand/blob/main/CHANGELOG.md) gives the commands that find the commit and bring the file back.

Two more kinds of conflict are now handled for what they are. A symbolic link changed on both sides is a choice between two links, never a text to write into the file it points to. And a file with accents in its name, such as `café.ts`, can be opened and settled like any other.

### One file means one file

Git reads some characters in a file name as a pattern: `*` stands for every file, and `[id].tsx` also means `i.tsx`. GitWand passed the names as they were, so discarding such a file could also throw away the changes of its neighbours, and staging it could stage them too. The diff mixed them up as well: it could show the lines of a neighbour as if they were in the file you had opened. A name now always means that one file, or that one folder, and an empty selection means nothing at all.

### A branch is not a file

If a branch had just been deleted elsewhere and a file had the same name, say `docs`, switching to it restored the file instead: your unsaved changes in it were lost, and GitWand announced a successful switch. It now refuses the switch, and leaves the file alone.

### Stacks remember absent worktrees

A worktree can go out of sight: its folder was moved, or it sits on a disk that is not plugged in. GitWand used to forget the branch checked out there. Restacking could then leave it behind, rebase the next branch without it and still announce a success. It could also move a branch that had no commit yet, or delete a merged one. That stack now waits until the worktree is found again, and the message gives the command to run, whether you moved the folder or deleted it. Your other stacks are not affected.

### Your project settings stay yours

Saving the AI settings of a project rewrites its `.gitwandrc`. If GitWand could not understand that file, or if you switched projects while it was loading, your other settings could be lost. GitWand now tells you when it cannot read the file, and leaves it alone.

### Are you affected?

Versions 3.13.0 to 3.15.4 are affected by all of the security problems above, and some of them go back much further. The [technical changelog](https://github.com/devlint/GitWand/blob/main/CHANGELOG.md) gives the first version for each.

## v3.15.4 — December 2026

This is a security release. Please update.

### A clone can no longer land in a `.git` folder

GitWand names the folder of a new clone after the last part of its address. An address ending in `/.git.git` therefore gave a folder named `.git`, and nothing stopped it. A repository built for the purpose could then pass for the Git folder of the parent directory: running Git in any plain folder beside it, from GitWand or from your own terminal, would execute commands chosen by its author.

It took pasting such an address and starting the clone, in a directory that was not itself a repository. The dialog did show the destination, but without a word of warning. This name and every variant Git could take for it are now refused. Forks, submodules and worktrees follow the same rule, as a precaution.

### On Windows, a clone stays in the folder you chose

An address containing backslashes could name a destination outside the chosen directory. GitWand now keeps only the last part of the name.

### Are you affected?

Both problems exist in versions 2.0.0 to 3.15.3. To check for the first one, look in the directories where you keep your clones: a `.git` folder (in any case) that itself contains another `.git` folder most likely came from such a clone. Rename it without running Git there, and rename it back if it turns out to be yours. A `.git` folder with no `.git` inside is an ordinary repository: do not delete it.

### Up-to-date development tools

Three development dependencies (`vite`, `parse5` and `semver`) received their security updates. None of them ships in the app or in the npm packages.

## v3.15.3 — December 2026

This release only contains fixes, and the first ones matter: GitWand could lose lines in a file it reported as resolved. If you merge changelogs or other Markdown files with GitWand, please update.

### Merges that keep everything

In a Markdown file, GitWand matched sections by their heading alone. A changelog has one "Fixed" heading per version, so one section could replace another, and its entries disappeared from a file marked as resolved. Sections are now told apart by the headings above them too.

The structural merge, which works on TypeScript, JavaScript, Python, Go and Rust declarations, had a similar problem: when both sides had added code at the same place, yours could be dropped. It is used by `gitwand resolve --llm-fallback` and by programs that call `resolveAsync()`.

Both now check their result. If a line went missing, if a removed one came back, or if two sections or declarations cannot be told apart, the conflict is left to you. You will see a few more open conflicts than before, for example when two versions were added at the same place in a changelog.

### Staging part of a Windows file

Staging a single hunk or a few lines failed with "patch does not apply" in files with CRLF line endings, and on a last line without a final newline. Both now work, and so does splitting a commit that contains them.

### Accents in older files

Files saved in Latin-1 or Windows-1252 are still common. When GitWand read one as UTF-8 and wrote it back, each accented letter could turn into a `�`. It no longer writes such a file back from its decoded text. Staging part of a line it cannot read is refused, with the advice to stage the whole file; the CLI and the MCP server leave the conflicted file untouched and name it; and "Add to .gitignore" no longer empties a `.gitignore` in one of these encodings.

### Removing a worktree, with the list of what goes

Removing a worktree also deletes the files Git ignores, such as a `.env` or a local database, and the snapshot GitWand takes first does not contain them. The dialog now shows how many there are and names the first ones. After a merge-back, GitWand asks before removing a worktree that holds some.

### More accurate answers for agents

Two answers of the MCP server understated what GitWand can do: `gitwand://repo/conflicts` always counted zero conflicts it could resolve, and `gitwand_explain_hunk` always said "not resolved". They now agree with `gitwand_status`.

## v3.15.2 — December 2026

### Conflicts in CRLF files, resolved again

On Windows, with `core.autocrlf=true`, Git writes every conflict marker with a carriage return, the `=======` separator included. GitWand's parser expected that line to end right after the seven `=`, so it never found the separator: the incoming side was read as part of yours, and no conflict in such a file was resolved automatically. A two-way hunk could even be proposed as a deletion. The parser now accepts the carriage return, and the resolved file keeps its CRLF endings. We found it while writing [Git on Windows](/blog/git-on-windows-line-endings).

### A first look at GitWand 4

Settings › General › Preview › *Start in the workspace* opens GitWand in the new workspace, still a preview and off by default. Each worktree of every open repository is a task in the sidebar, with its branch, the agents running in it and a dot when a terminal has news. Select a task and its terminals fill the window; they keep running while you look at another one, and come back as you left them, scrollback included. You can open and close repositories, create a task (a new worktree, with its setup hook shown in a tab), move between tasks from the keyboard, and go back to the classic interface at any time. The workspace has its own small macOS menu, and `Cmd+W` closes a terminal tab, never the window.

### A word from the person behind GitWand

GitWand is made by one person, for free, with no ads and no tracking. Once you have used it for a couple of weeks and its engine has resolved a few conflicts for you, a small window may appear after a merge, once, with how many conflicts it resolved since when, a link to buy me a coffee and another to star the project. "Maybe later" brings it back three months later, one time only, and a setting turns it off for good. The count comes from statistics GitWand keeps on your machine; nothing is sent.

### Safer dependencies

The desktop app's Rust dependencies are now checked with `cargo deny` on every change and every day, for known vulnerabilities, withdrawn crates, licenses and sources. This release also patches `libz-sys`, `rustls-webpki`, `serde_json` and `pin-project-lite` on the Rust side, and `dompurify`, which cleans the Markdown and pull request descriptions GitWand displays. The MCP server picks up fixed versions of `cross-spawn`, `hono` and `@hono/node-server`.

### Terminal fixes

Output that reaches a terminal tab while you are in another repository is kept and shown when you come back. Keys typed while a tab is still opening arrive in order. A shell that fails to start from the "+" menu says so. The git binary chosen in Settings is used from the very first git call.

## v3.15.1 — December 2026

### Merges that keep what each side meant

When both branches only added lines, the merge used to put every insertion after the last line they shared, so a `RUN` inserted before `USER node` on each side ended up after it. Each insertion now lands where it was made, ours first when both sides inserted at the same place.

The Dockerfile resolver no longer brings back an instruction or a whole stage one side deleted, keeps the comments each side changed above the instruction they belong to, and keeps a reorder made on theirs, of instructions or of whole stages. Two different reorders, or a `WORKDIR` changed differently on each side, are left to you instead of one side winning silently. The imports resolver now compares every import of a module, reads the names a `require` binds, and keeps your file's quotes, semicolons and indentation.

### AI tools with less reach

GitWand's calls to coding assistants now give them only what they need. Antigravity runs in plan mode, where it cannot run commands or edit files. Copilot sees a single tool, the viewer that reads the prompt. opencode runs without your MCP servers, and Codex without your `config.toml`. Prompts no longer go on a command line, where other local users could read them. curl ignores your `.curlrc`, remote images are fetched by GitWand rather than the window, and Settings › AI lists the AI endpoints you allowed, each with a Revoke button. An OpenAI-compatible server on your machine or local network no longer needs a key.

### Your language, your template

The line that explains each conflict in the merge editor ("Only the incoming branch modified this block…") is now in French, Spanish, Portuguese and Chinese too, loaded only for the language you use.

Importing your git commit template now reads it the way `git commit` does: the file git points at (a relative path, `~user/`), the repository's comment character (`core.commentChar`, `core.commentString`, `auto`), and its cleanup mode, so the imported subject and body hold exactly what a commit would.

### Fixes

Force Push is no longer offered for a collaborator's commit you pulled and then reset away (#239). A pull request's title or description no longer flips back after you edit it (#234). With the LLM fallback on, the `strict` and `prefer-safety` policies refuse a format-aware merge again, and a hunk a format resolver merged no longer counts as resolved by the model in the resolution stats. `gitwand preview --onto main` now says to write `--onto=main` instead of looking for a ref called `true`.

## v3.15.0 — November 2026

### Several commits, reviewed as one change

Select commits in the Git Tree, even ones that are not next to each other: ⌘-click (Ctrl-click on Windows and Linux) toggles one, ⇧-click selects a range, and a chip shows how many are picked. *Combined diff* then shows what they change together. GitWand replays them onto their common base with `git merge-tree`, so the result is the net change, not a pile of patches: a line one commit adds and another removes does not show up at all. A file that cannot be replayed cleanly is shown commit by commit, with the unselected commits that stand in the way named.

Every line carries the commit that wrote it, with a marker in the gutter that jumps to that commit. An optional AI summary says what the commits do together; it is sent commit subjects and per-file line counts, never your code. The same view opens from a file's history, to combine several versions of one file, renames included.

### Find the commit that broke it

Right-click a commit in the Git Tree and pick *Bisect from here*: that commit is known good, HEAD is bad, and git starts checking out commits between them. Select two commits instead and pick *Bisect between these commits*. A banner then shows the commit under test with its subject, how many are left and roughly how many steps, and asks Good, Bad or Skip. When git has narrowed it down, the banner names the first bad commit, with its author and date, and opens it in the Git Tree; if skipped commits leave several candidates, it lists them.

The banner also follows a bisect you started in a terminal, as it moves, including one limited to some paths, run with `--first-parent` or `--no-checkout`, or using its own terms. *End bisect* takes you back to where it started, and *End here* finishes it on the current commit when the branch it started from is gone. If uncommitted changes stop git from checking out the next commit, your answer is still recorded and *Continue* picks up once they are out of the way.

### AI requests go only where you said

Ollama, an OpenAI-compatible server or any other address you configured received repository content without being asked first. The default local Ollama address, Anthropic and OpenAI work as before; any other address gets nothing until you allow it in a system dialog, once per address, and what you allowed is kept in the system keychain next to your API key.

### Force pushes that only overwrite what you saw

A force push used to compare with the remote-tracking branch, which the background fetch keeps current, so a collaborator's commit pushed after you decided could be overwritten without a warning. GitWand now fetches when you click, shows how many remote commits the push replaces, and leases exactly the commit it showed you: anything pushed after that is refused. Force pushes also reach a branch pushed under another name, instead of failing every time.

### Fixes

On a fork, pull request reads, comments and reviews act on the pull request the list shows, the parent's, never on a fork's own pull request with the same number. Checking out a pull request no longer rewrites a local `pr-<number>` branch that holds your own work. The PR list loads past its first 100 pull requests. Diffs are no longer broken by git settings such as `diff.noprefix`, `color.ui=always` or an external diff tool, and the secrets scan reports files with spaces in their names under their real name. Long pull request descriptions and comments go to `gh` and `glab` on standard input, out of reach of the Windows command-line limit and of `ps`. Listing a CLI provider's models gives up after 25 seconds and stops what it started. The Git Tree no longer reloads its whole history when a ref event changes nothing it shows.

## v3.14.0 — November 2026

### Stacked branches, restacked for you

Stacking means opening step 2 on top of step 1 while step 1 is still in review, then rebasing step 2 by hand twice: when step 1 gets a fix, and when it is squash-merged. GitWand now does both.

*Stack on…*, from the right-click on a branch in the Git Tree or the branch selector, records which branch a branch sits on, in the repository's local git config. If a branch already has an open GitHub pull request based on another local branch, the branch selector suggests the stack for you. Stacks are linear: one child per branch.

When a parent gets new commits, or its pull request is merged, a banner at the top of every view says so and offers a restack, and the branch selector marks each layer. GitHub tells GitWand about merges, squash merges included. Elsewhere, git's own signals are used: merge commits, rebase merges and single-commit squashes. The restack shows its conflict preview first, with every branch that will move, then replays the whole stack in one `git rebase --update-refs`, from whichever layer you are on, and puts you back on it. After a merge, it fetches and lands on `origin/main` without the parent's commits, and only once the merged work is actually there.

What follows a merge is done too. The next pull request is retargeted on GitHub, so it shows only its own commits. GitWand offers to push the moved branches, with a lease on where they were, never on its own. And it offers to delete the merged branch locally, only if nothing was added to it since.

When a restack cannot run, it says why: a layer open in another worktree, uncommitted changes, git older than 2.38, a parent behind its remote, or merged work that has not reached `main` yet. A conflict hands over to the usual rebase banner, and aborting leaves everything as it was.

## v3.13.3 — November 2026

### File GitHub issues without leaving GitWand

A "New issue" window now opens over whatever you are looking at, from the toolbar, the ⌘K palette or ⌘⇧I (Ctrl+Alt+I on Windows and Linux). It takes a title, a Markdown description with a preview, and the labels, assignees and milestone the repository offers. A blank form also offers the repository's issue templates, Markdown ones as they are and issue forms flattened into the Markdown GitHub would file. The issue goes to `origin`. On a fork, you choose between the fork and its parent, and a repository with issues turned off is shown but cannot be picked. If the request fails after it was sent, the form says the issue may already exist and lets you check on GitHub before sending it again. Requested by Pannboo (#301).

The form also opens with context already in it. Right-click a commit in the Git Tree to file an issue about it. In a commit's diff, click a line number and Shift+click another to select lines, and the issue gets a GitHub permalink and the lines themselves. In a pull request, the same Shift+click turns a comment into a multi-line comment. In the merge editor, a *Report* button on each proposal sends a bad resolution with the conflict, GitWand's result and its reasoning. It can also go to GitWand's own repository as a bug report, describing the file only by its kind, after a secrets scan and a box you tick to say the code can be public.

Once the issue exists, it is one keystroke from your next commit. Typing `#` in the commit message lists the repository's open issues, on GitHub and on GitLab, Gitea or Bitbucket with an account connected, and the notice shown after creating an issue adds its reference to the commit description.

### A Git advent calendar

From 1 to 24 December, one little-known git command a day, with the problem it solves, a snippet you can run and, for most days, a tip on doing it in GitWand. Open today's door with `gitwand advent` in the terminal, or on [gitwand.app/advent](/advent/). Doors stay locked until their day, Paris time, and from 25 December they are all open. The Dashboard shows the day's command during the same weeks.

### Fixes

Screenshots attached on GitHub now show in pull request descriptions and comments without clicking "Show images", private repositories included, where GitWand fetches the signed URLs GitHub hands to a signed-in browser. Reported by Pannboo (#302). Large AI prompts are no longer sent empty with an older curl, such as Ubuntu 22.04's 7.81: a body above 48 KiB now goes through a temporary file only you can read.

### For agents using the MCP server

`gitwand_create_issue` lets an agent file a GitHub issue on the repository it works in, through the GitHub CLI. It previews by default, showing the target, the title, the labels and what the secrets scan found. It creates the issue only when called again with `dry_run: false` and that preview's id, so only what was previewed is sent, once. A client that supports elicitation also asks you to confirm. A known secret pattern anywhere in the issue refuses it.

## v3.13.2 — November 2026

### Pull requests stay on your repository

Without a GitHub token in Settings, GitWand goes through the GitHub CLI, which picks the repository by remote name and prefers `upstream` over `origin`. A clone with an unrelated `upstream` remote then listed that repository's pull requests, and creating one failed. Every `gh` call now names its repository, as the token path already did: the parent when `origin` is a fork, otherwise `origin` itself. A new pull request goes to `origin` unless you pick the parent, and merging still deletes the local branch. SSH aliases from `~/.ssh/config` and GitHub Enterprise remotes are read the way `gh` reads them. Reported by Pannboo (#298).

## v3.13.1 — November 2026

### The CI tab follows a running CI

A pull request's CI tab used to show the checks as they were when you opened it. While a check is queued or running, it now refreshes them every 15 seconds, then once a minute after ten minutes, and stops when everything has finished, when you look elsewhere or when the window is hidden. When the last check finishes, the pull request reloads once, so the Merge button and its mergeability catch up on their own. A check that waits on a person, such as an approval or a required status that never reported, shows ⏳ and blocks the merge without being polled. When the checks cannot be loaded at all, the tab now says so instead of "No CI checks found".

The tab also knows which commit its checks ran on. Right after a push, GitLab and Azure can still show the previous commit's pipeline for a while. GitWand names it in the tab and keeps following until the new commit's checks arrive, for up to ten minutes. The merge banner itself still reads every check, whichever commit it ran on. On Bitbucket and Gitea, each check now links to its build.

### Fixes

On Linux, the Git Tree no longer reloads in a loop: the file watcher took GitWand's own reads of the repository for changes, so the list kept emptying and refilling (#287). Publishing the same new branch twice at once no longer fails with "reference already exists", because pushes to one repository now run one after the other (reported and fixed by Guillaume Huard Hughes). A GitHub organization that has not approved GitWand's OAuth app no longer answers with a 403: GitWand goes through the GitHub CLI for that repository when it is signed in, and otherwise explains how to fix it.

### For agents using the MCP server

The rebase and cherry-pick previews now count what GitWand would resolve, as merge mode does, instead of reporting every conflict as remaining. `gitwand_resolve_hunk_llm` checks YAML and TOML files as well as JSON, and an empty resolution removes the conflict block. These were three of the four gaps listed in [our rulebook for AI agents](/blog/ai-agent-conflict-rules).

## v3.13.0 — November 2026

### Worktrees become environments

A worktree is often more than a second checkout. It needs its own `.env`, its containers, a database, a URL. A repository can now say how to bring all that up and down, in a `worktree` section of `.gitwandrc`: which ignored files to copy (`include`), a `setup` command run after creation, a `teardown` command run before removal, and a `url` command whose output appears on the worktree's card. GitWand shows these commands as written and runs nothing until you trust them; it asks again if they change.

New worktrees and AI tasks now start from the remote default branch, fetched first, instead of whatever was checked out locally. Offline, GitWand falls back to the local copy and the creation dialog says so. `setup` runs in a terminal tab, so you watch the environment come up.

### Removing a worktree no longer leaves things behind

Every removal, from the worktree manager, an AI task or the Git Tree, follows the same steps. GitWand never touches a worktree that is locked or that belongs to another tool. It closes its terminals, stops the processes it started there and lists the ones it did not, takes a snapshot of the files, then runs `teardown`. If `teardown` fails, the worktree stays, with its log, a retry and an explicit "remove anyway". Containers and databases no longer outlive their worktree.

### Bringing an agent's work back for real

Merge-back used to refuse as soon as `main` had moved, which is what happens during any long agent task. It now goes through the same preview and apply as any other merge: pick the target and the mode, **Merge** to keep the agent's commits under a merge commit, **Rebase** to replay them and fast-forward, or **Squash** to stage the changes. Conflicts show up in the preview and the engine resolves what it can; what is left opens in the conflict editor, inside the task's worktree, and merge-back resumes once it is done. Uncommitted work in the task is committed first, and both sides are snapshotted.

### A removed worktree can come back

The Time Machine lists the worktrees GitWand removed, and tasks as they were before their merge-back, under "Removed worktrees". **Restore as worktree** brings one back next to the main checkout, with its commits, its uncommitted files and its original base, and runs `setup` again.

## v3.12.5 — November 2026

### The Git Tree keeps up when branches move

Some branch moves leave the newest commit where it was: resetting `main` back onto `origin/main` after pushing your work to a new branch, creating a branch on an older commit, checking out a branch you were on before, or moving `main` onto another branch's commit. The Git Tree used to miss them. Labels stayed on the wrong commits, a branch could seem to disappear and lanes kept their old colours until you restarted GitWand. The graph now checks where every branch and tag points, not just the newest commit, so all of these show up as soon as they happen, including when you run them from a terminal.

### Fewer wrong merges in imports and Dockerfiles

When one side imported `{ useAuth }` from a module and the other imported `useAuth` as its default, GitWand used to keep both lines, and the file declared `useAuth` twice. That case is now left to you. Two imports of the same module that declare different names, such as `import React` and `import { useState }`, are still merged automatically.

In a Dockerfile, a base image changed on both sides (`node:20` against `node:22`) produced a second stage, and a change made on both sides to an `ENV` line came out twice. GitWand now matches stages by their name, or by their position when they have none, and checks each instruction against the common ancestor. A change made on one side only is kept. When stages or repeated instructions cannot be matched safely, GitWand leaves the conflict to the line-by-line engine rather than guess.

### Up-to-date dependencies

rustls, which carries the app's HTTPS traffic, DOMPurify, which cleans rendered Markdown, and Vite, which builds the app, are on their latest patch releases.

## v3.12.4 — October 2026

### GitWand starts on every Windows again

Since v3.11.2, the Windows app quietly relied on Microsoft's Visual C++ runtime. Most developer machines have it installed, so it went unnoticed, but on a clean Windows GitWand closed the moment it opened, and winget refused to publish v3.11.2 to v3.12.3. The runtime is now built into the app, so nothing extra has to be installed, and every release now checks the Windows build for this dependency before it goes out.

### A security policy

GitWand now has a `SECURITY.md`: report a vulnerability privately by email rather than in a public issue. Security fixes go to the latest release.

## v3.12.3 — October 2026

### Three safer ways to move a branch

Resetting to a commit gets a fourth mode, **Keep**, beside soft, mixed and hard. It drops the commits like hard but keeps your uncommitted edits, and if one of them sits in a file the reset would have to rewrite, git refuses and nothing changes. The message names the files.

With the new *Auto fast-forward* setting (off by default), the background fetch moves your current branch forward when it is simply behind its upstream: no local commits, no tracked edits, no conflict, no operation in progress. It never merges or rebases, and when something holds it back the sync button's tooltip says what.

And when a file you track now matches a `.gitignore` rule, so the rule silently has no effect on it, the sidebar tells you and offers to untrack it. The file stays on disk; the removal is staged for you to commit.

### Diffs that keep every line

A removed line starting with `--`, a SQL or Lua comment for instance, or an added line starting with `++`, used to vanish from diffs, and every line number after it shifted by one. That touched the working-tree diff, the commit view, file history, pull requests and absorb, and the secrets scan could even file the lines that followed under the wrong name. All of them now share one parser per language that reads each hunk exactly as long as its header says.

The Compare tab of file history, which had never worked in the desktop app, now does, and it follows the file across renames.

### Pull requests and Markdown

On GitHub you can reply to a review thread, edit or delete your own comments, resolve a conversation and copy a comment's link without leaving the PR. Markdown in READMEs, descriptions and comments is now rendered by GitWand itself and scrolls noticeably faster. Mark ready, merge, auto-merge and review requests act on the right PR when you work from a fork. Bitbucket PR lists show the right page.

### Linux uses the GPU again

GitWand used to force software rendering on every Linux launch to dodge a WebKitGTK crash. It now renders with the GPU, switches to software rendering only after a launch that died before showing its window, and lets you turn it on yourself in Settings → General.

### The engine, and other fixes

When both branches added the same lines, the `non_overlapping` resolver could write them twice from `diff3` markers; it now removes the shared lines first, as `zdiff3` does. The MCP server's `gitwand_resolve_hunk_llm` stops rejecting good answers in files with several conflicts, GitWand starts even when another app owns its global shortcut, and the AI review summary is generated once per PR update, even when several views ask for it at the same time.

## v3.12.2 — October 2026

### AI listens to your language and model again

In v3.12.1, the language and template you picked for a repository from an AI menu could quietly vanish: saving settings from somewhere else in the app wrote an older copy of them back. That is fixed, and every AI feature, from commit messages to conflict explanations, now turns your chosen language into the prompt the same way.

The commit AI menu's language chips now translate the message you already have. Shorten, Add detail and Regenerate are gone from that menu; a custom prompt template does the same job.

### Tell the AI what the diff can't

PR creation, PR updates and release notes get a "ctx" button next to their AI action. Whatever you type there, the ticket it closes, the tone you want, what to leave out, is added to the prompt and remembered for that repository. The branch selector can also create a branch with an AI-suggested name.

### Fixes and polish

Your remotes' `HEAD` no longer shows up as a branch called "origin" in the PR base picker, and branches from remotes other than `origin` are treated as remote, not offered for deletion as local ones. The identity menu is no longer cut off by the commit rail. Modals and Help share one close button and larger titles, settings checkboxes render correctly on Linux, dock badges are centred, and split-button dividers and the diff minimap stay visible in light mode. The test suite also passes on machines set to a language other than English.

## v3.12.1 — October 2026

### Merging an AI task back never loses work

Merging an AI task back used to lay the task's files over your checkout. If `main` had moved since the task started, that quietly undid what `main` had gained, deleted files it had added and overwrote your uncommitted edits, with no snapshot to go back to. Merge-back now squash-merges the task branch, and only when it is safe: your checkout is not mid-merge or mid-rebase, the task has no unresolved conflict, your current commit is in the task's history, and you are still on the branch the task started from (or one that contains its starting point). Otherwise it refuses and says what to do, usually merging your branch into the task first. The merge applies as a whole or not at all, so it never overwrites an uncommitted edit, an untracked or ignored file, or a file swapped for a folder, and a Time Machine snapshot is taken first, once a dry run has shown git will accept it.

Closing the task's terminal now really stops the agent: the whole process group gets a hangup, a moment to save, then is killed, so no leftover subprocess keeps writing to the task while it is being merged. And if the task's folder can't be removed afterwards, a locked worktree or a file held open on Windows, the merge still counts: the task closes and a notice tells you to delete the leftover folder by hand. Keeping the agent's individual commits comes with Agent Workspaces.

### AI agents are kept at arm's length

AI agents read diffs and PR descriptions written by other people, so GitWand now treats what they might be told to do as hostile. Claude Code, Codex, opencode, Copilot and Antigravity start from an empty environment: your forge tokens never reach them, only what their own provider and setup need. Each run happens in a fresh private folder that is deleted afterwards, never inside your repository, so a cloned repository can't slip them hooks, plugins or MCP servers, and nothing one run leaves behind reaches the next. Claude Code runs with no tools at all, Codex read-only, opencode without shell, edits or web access, and the prompt goes in through stdin rather than the process list.

The Anthropic or OpenAI-compatible API key moves from the webview's storage to your system keychain. The webview never sees it again: requests go through the app's backend, which only attaches the key to the endpoint it was entered for. Your existing key moves over on first launch.

Privacy gets its own settings. Images in PR descriptions, comments and READMEs no longer load from whatever host their author picked, which could tell that host when you read them: a "Show images" button reveals them for that PR, or for that project on a README. Gravatar lookups are off unless you turn them on, and the anonymous launch event can be switched off, or disabled machine-wide with `DO_NOT_TRACK=1`. File reads and writes now stay inside git repositories.

### Settings take the whole window

Settings is no longer a modal. It fills the window like Help, with the same left menu and a readable content column, and every tab opens with a title and a one-line description. The AI template kinds (commit message, pull request, release notes) get their own entries in the menu. Help now shares the same layout.

### Each project remembers who you are

If you keep several commit identities, Perso and Pro say, each repository now remembers its own choice instead of following one global setting you had to flip by hand. It applies to the commit only, without touching the repository's git config, and a profile's GPG key now travels with its name and email, so commits no longer show as Unverified on GitHub or GitLab.

### Work in progress is a row of the Git Tree

The WIP tab that v3.12.0 glued to the Git Tree is gone, and so is the "Hide WIP when clean" setting. Your uncommitted changes are a row at the top of the graph, shown only when there are any. Selecting it turns the right rail into the files and commit pane, and a diff opens only once you pick a file, as when browsing a commit. The row previews the commit summary you are writing, or shows that the AI is drafting one, and AI-written commit messages and PR descriptions now survive navigating away while they generate.

### AI that edits your PRs, and listens to your settings

A PR's description can now be redrafted by the AI from its commits and diff, with the repository's template and language, in an editor where nothing reaches the forge until you apply it. Titles and descriptions can also be edited by hand, on GitHub, GitLab, Bitbucket, Gitea and Azure DevOps. Images and videos in the old description are kept out of the model's reach and put back untouched.

The reasoning effort set in Settings was never actually passed to the AI CLIs; now it is. The model pickers list Codex, Copilot and Antigravity models instead of a free-text field. Commit messages, PR descriptions and release notes share one template system and one picker, with an output language you choose per kind and per repository, and release notes keep their draft when you close the window.

### Smaller things, and fixes

After rebasing a branch you had already pushed, the main action becomes Force Push instead of Sync, and the push refuses if someone else pushed in the meantime. The header fits narrow windows in every language, collapsing its secondary actions to icons one at a time. Tooltips across the sidebar, the graph and the dock are the app's own, wrapping long text. Discarding the Changes section no longer throws away the staged half of a partially staged file. The terminal shows the agents' logos, and Ctrl+F no longer reaches the program running in it.

In the Git Tree, merge edges curve into the merged branch, one highlight spans the graph and the commit row, light mode keeps its colours, the lane column stops twitching, and tags, branches, stashes and rebases refresh it at once. A stash's untracked files show in its diff. Continue no longer looks dead on an unresolved rebase conflict, a branch whose upstream was force-pushed updates cleanly, and long diff lines wrap. The dock's icon-only buttons are square again.

Two dependency alerts are closed: `shell-quote`, used only by a development tool, and the MCP SDK, whose affected OAuth client GitWand's server does not use.

## v3.12.0 — October 2026

### A terminal of our own

The integrated terminal used xterm.js. Its WebGL renderer is fast on a real GPU, but wherever the webview falls back to software GL, which is common on Linux, it repainted the whole canvas on every keystroke, and typing crawled. GitWand now draws the terminal itself. A small VT emulator keeps the screen, and each row is a plain line of the page that is rebuilt only when its content changes, at most once per frame. An echoed keystroke touches one row.

The emulator covers what a shell and the AI CLIs actually use: 16, 256 and truecolor, scroll regions, the alternate screen, bracketed paste, mouse and focus reporting, synchronized output, and the startup queries Claude Code, Codex, Gemini, Copilot and Antigravity wait for before they draw. Selection, copy, paste, search, clickable links and scrollback work as before, and Shift+Enter inserts a newline in an AI CLI tab. Nerd Font icons from prompt themes, `eza` or `lsd` now show up without installing anything: GitWand ships Symbols Nerd Font Mono and fetches it only once an icon is drawn. The terminal also sits on the same surface as its tab and follows the light and dark themes. xterm.js and its four add-ons are gone from the dependencies.

### Your work in progress lives in the Git Tree

The dock's Changes entry is now a WIP tab attached to the Git Tree. Clicking it, or the WIP row at the top of the graph, selects your uncommitted changes: the right rail becomes the files and commit pane, and the selected file's diff covers the graph until you close it, which brings the graph back with the WIP still selected. Going back and forth no longer wipes the commit summary and description you were writing, including one the AI drafted.

### Cherry-pick, but don't commit yet

The commit menu gains "Cherry-pick as WIP". The commit's changes land in your index and working tree without being committed, so you can trim them, split them or fold them into your own work first. If the pick conflicts, the conflicted files open for resolution like any other change: in this mode git leaves no cherry-pick in progress, so there is nothing to continue or abort.

### The graph follows a reset right away

After a hard reset to an older commit, the Git Tree could keep showing the old branch and HEAD labels for half a minute. The log reload skipped itself whenever the newest commit had not changed, and with the remote branch still pointing at it, it never had. Reset and checkout now force the reload, and a forced reload fetches what you are looking at plus one page instead of the whole prefetched history, so it is quick too. Switching the branch or author filter, or the monorepo scope, no longer lets a page from the previous view land in the new one.

### Discard works on staged files

Discard used to be hidden on staged files. It now unstages them and restores the working tree. Testing it turned up two cases that also broke "Discard section": a staged rename, which left the old path deleted and the new one untracked, and a file added then edited, which made git refuse the whole batch so none of its files were discarded. Both now come back cleanly, and the discard snapshot is still there to undo it.

### Smaller things

On main or master with uncommitted changes, the WIP node now sits at the top of the trunk's lane instead of beside it. In Changes, a conflicted file no longer flashes its raw diff before the merge editor opens. And the monorepo scope is remembered in the app, per repository, instead of being written into the repository's `.gitwand-workspace.json`.

### A dependency security pass

The desktop app moves to rustls 0.23.45, which fixes how TLS 1.3 handshake messages were accepted across encryption levels; rustls carries the app's update checks. `@gitwand/mcp` picks up patched versions of `proxy-addr` (rated critical), `hono`, `ip-address` and `fast-uri`. They come with the MCP SDK's HTTP transport, which GitWand's stdio server does not use, but they are installed with the package. DOMPurify, which sanitizes rendered PR descriptions and markdown, moves to 3.4.16 for its upstream hardening.

## v3.11.2 — October 2026

### The File Explorer becomes a file browser

The panel behind the dock's Files tile already let you open, edit and blame a file. It now lets you find one. The tree lists your working tree the way Finder or Explorer would, and every changed file carries a badge. So does every folder above it, even one you never opened, so a change three levels down is visible from the top. The badges are landmarks: the tree is for getting around the whole repository, not just its diff.

It also opens from the command palette ("Toggle File Explorer") and, on macOS, from the View menu. The separate Browse view that briefly existed during development is gone. There is one file browser, and it can edit.

### One folder at a time, and fast

Before, the panel loaded the whole repository once, up to 20,000 entries, and never refreshed. Now each folder is listed the first time you open it, capped at 5,000 entries, and the tree says so when it hits the cap. Ignored files are classified in process with libgit2 instead of asking git about each one. On a `microsoft/vscode` checkout, a 6,000-file folder lists in 66 ms, where `git check-ignore` takes 1.6 s. A file you force-added is not shown as ignored. Ignored files stay hidden until you tick "Show ignored", and then they appear greyed out.

The Live Repo watcher keeps the tree current. When a file appears or disappears, only the folders that changed are listed again.

### Built for the keyboard

The tree has a single tab stop and behaves like a tree. The arrow keys expand, collapse, descend and climb, Home and End jump to the ends, and typing a name jumps to it. Enter opens a file in the preview tab, a double click pins it, and ⇧F10 opens the context menu. That menu has Open in editor, Copy path and Reveal in Finder (or Explorer, or your file manager) on a file, and Scope here on a folder. The tree is virtualized, so a huge folder scrolls as smoothly as a small one.

### Diff or file, per tab

A changed file opens on its inline diff, and a Diff | File toggle switches to the editor and back. When a file is both staged and modified, a Working tree | Index switch picks which change you see. The diff always shows what is on disk, so while a tab has unsaved edits, Diff waits and says "Save to see the diff". A conflicted file offers to open the merge editor, and a file deleted on disk says so instead of pretending.

"Scope here" narrows the whole app to a folder, and the tree re-roots on it with a "Whole repo" button to go back. If the folder is deleted, the panel falls back to the whole repository and tells you why. Expanded folders, the selection and "Show ignored" are remembered per repository.

### Fixes that rode along

Three diff panels never appeared in the packaged app: the "diff truncated at 5 MB" banner, the untracked-directory panel and the nested-repository panel. The desktop bridge dropped every field except the path and the hunks, while `pnpm dev:web` kept them all. It now passes them through. An untracked file over 5 MB is now cut like any other diff instead of streaming its whole content to the UI. And virtualized lists, such as the inline PR diff, no longer stop growing after their first render.

On Linux, the AppImage now starts for any user. Its launcher used to ship as `0770`, so `firejail --appimage`, which mounts the image as root, got "Permission denied", and so did the AppImage catalog's test. The launcher is now `0755`, and the CI build fails if that ever regresses.

### Paths stay inside the repository

`git_diff` and `write_file` now refuse a path outside the repository, including one that gets out through a symlink. Before, a `../` or an absolute path could make the untracked-file diff render a file from elsewhere on disk, and a write could follow a dangling symlink and create its target. Both now go through the same check, which resolves paths on the filesystem rather than as text and refuses anything below a dangling, looping or unreadable symlink.

## v3.11.1 — September 2026

### The model now knows why each side changed the code

When GitWand can't resolve a conflict on its own and hands it to a model, whether automatically or when you click "Resolve with AI", the model used to get the hunk and a few lines of surrounding context. It saw what each side had written, never why. The prompt now answers that question. For each side, it lists the commits since the merge base that touched the conflicting lines: the messages always, and the diffs narrowed to those lines while the budget allows. A conflict between a rename and a bug fix reads very differently once the model knows which is which.

All of it is computed locally, and only for the hunks that actually go to a model, so a conflict resolved deterministically costs nothing. Each hunk has a two-second budget. History can make a prompt poorer, but it can never make a resolution fail.

### A budget, and honesty when there is nothing to say

History is capped at 1,500 tokens by default, adjustable between 200 and 8,000. When a prompt is over the budget, the diffs go first, then the message bodies, then the oldest commits. The newest commit's subject on each side always stays.

When there is no history worth sending, the prompt says so instead of leaving a silent gap. That covers two branches with no common ancestor, a side that simply deleted the lines, and git taking too long. The model learns that the absence is information. Cherry-picks and reverts use only the commit being applied. A side that only reformatted the lines shows its reformat commit, rather than claiming that nobody touched them.

### Your repository decides what leaves the machine

Commit messages and diffs are sent to whichever AI provider you have configured, so the feature can be turned off in Settings → AI. A repository can also turn it off for everyone, with `"history": { "enabled": false }` under `llmFallback` in its `.gitwandrc`. That setting wins over any individual preference. The LLM trace panel shows what was sent with each prompt, or that nothing was.

### Two quiet bugs, found on the way

Manual testing turned up the kind of bug that no error message ever reveals. The merge editor was never told which repository it was in. So everything that needed that information turned itself off without complaint: custom automations, applying a remembered resolution, and the new history of "Resolve with AI". All three work again, and a test now guards that one line.

Saving the LLM-fallback settings was also rewriting that section of `.gitwandrc` from scratch, dropping whatever it didn't edit. Your model choice, and now a repository's history opt-out, survive a save.

## v3.11.0 — September 2026

### The Conflict Predictor now does the merge

Until now the predictor told you what a merge *would* do and then left you to it: merge blind, or detour through a scratch worktree. "Merge and auto-resolve" runs the real operation, re-runs the engine against what git actually produced, applies every resolution that clears the gates, stages them, and stops with the operation still in progress on whatever needs a human.

It never aborts on your behalf — an abort discards hand resolution that no snapshot can give back — and it never continues past a residual. The button says "Estimated N" because the preview is a simulation over three blobs, with no index and no merge drivers; when the estimate and the outcome disagree, the report says so rather than quietly rounding.

### A confidence bar you can actually set

The engine has always scored each resolution. That score is now a number you can act on: `minConfidenceScore`, from 0 to 100, settable in the desktop app, in `.gitwandrc`, on the CLI and through the MCP tools. It is combined with the existing label gate rather than replacing it, which is the design rather than an implementation detail — `complex` scores 60, so a numeric gate on its own would have silently started applying complex hunks. Being purely subtractive, no setting of the bar can make GitWand apply more than it would with the bar off.

Alongside it, the merge editor's summary lists every offered resolution with its score and a checkbox, so a single hunk can be declined without declining the rest.

### The diff is a place you can fix things

The merge editor's bare textarea is gone, replaced by CodeMirror 6: syntax highlighting, line numbers, real undo. And an inline diff hunk can now be edited where you are reading it — deliberately bounded to unstaged, non-conflicted files, one hunk at a time, writing back through a layer that reconstructs from the original bytes so trailing newlines and CRLF endings survive.

### Gitea and Forgejo

Sign in with a personal access token and the PR tab works on any self-hosted Gitea or Forgejo server: list, detail, diff, CI status, comments, create, merge, checkout, draft to ready. Verified against a live Gitea 1.27.3, which corrected two things the documentation had led us to believe and exposed a comment list that served the same comment three hundred times.

### Merges that arm themselves

A pull request whose checks have not finished can be told to merge itself once they pass, on GitHub, GitLab and Azure DevOps. Bitbucket has no such capability, and says so plainly instead of pretending. The action only ever appears on a PR that is not already mergeable — when a PR is clean, the plain merge sitting next to it is what you want.

### Abort and continue stopped lying

"Abort merge" used to report success even when git had refused, leaving the conflict on disk and the app claiming otherwise. The cause outlived the symptom: GitWand modelled merge, cherry-pick, revert and rebase four different ways, with three different conventions for reporting failure.

They now share one command and one convention, built on a distinction that was missing everywhere — an operation ends in three ways, not two. It completes, it halts on a further conflict, or it fails. Collapsing the last two is what produced both a success message on a refusal and an error message on a cherry-pick that was simply advancing to the next commit.

Alongside it: a revert you start can now be finished or abandoned, which was impossible before; abandoning work asks first; and nothing commits by itself when the last conflict is resolved — the banner's Continue button is the one way forward, for every operation.

### Making `dev:web` tell the truth

GitWand's own development server stands in for the Rust backend when the app runs in a browser, which is where most manual testing happens. If a command has no route there, or behaves differently, that testing quietly checks something other than what ships.

Every command the interface calls now declares either its route or the reason it has none, with a test that fails when that stops being true. The audit found eleven gaps, two of them live defects, and a further round comparing how both sides *fail* — not just how they succeed — caught a submodule update that reported success whatever git did.

## v3.10.1 — September 2026

### One unreadable file no longer blocks every conflict

A conflict that GitWand could not open, reported the day v3.10.0 shipped. The sidebar listed four conflicted files, the banner asked for them to be resolved, and selecting any of them showed a read-only diff with no way to reach the resolver at all.

The cause was not the resolver. GitWand loads every conflicted file in one batch, and it reads them as text. A file that is not valid UTF-8, typically a minified bundle or some other build artifact, could not be read, and that single failure aborted the whole batch. What made it invisible rather than merely broken is what happened next: the app fell back to its built-in demonstration files, so the merge editor was left holding examples instead of the repository's real conflicts, quietly, with no error. Files that were perfectly readable, including one-line conflicts the engine settles on its own, became unreachable along with the file that actually failed.

Each file is now loaded on its own, and a failure affects only that file. The demonstration set is no longer used when something goes wrong in a real repository: substituting invented files for someone's actual conflicts hid the problem instead of reporting it.

A file GitWand genuinely cannot decode now gets a panel of its own rather than disappearing. It stays in the list, because git still counts it and a rebase will not continue until it is settled, and it offers the two choices that make sense without reading the contents: keep your side, keep theirs, or open it in your own editor. Both choices are carried out by git directly on the raw bytes, so they work on a file no text editor could show you.

## v3.10.0 — September 2026

### The repo stops being asked, and starts telling

Until now GitWand kept a repository up to date the crude way: it asked, every two seconds, forever. Edit a file in your editor, run a command in another terminal, and the change surfaced whenever the next poll happened to land. That poll is gone as the primary mechanism. A filesystem watcher sits on `.git/` and the working tree, and changes appear as they happen, typically inside a second, whoever made them and wherever they came from.

What the watcher emits is not a firehose of raw OS events. They are coalesced into a handful of meaningful kinds, status, index, refs, head, so the app can refresh precisely the thing that moved instead of redrawing everything on every keystroke in a saved file. A `git checkout` touching thousands of files cannot stall the stream: both how long events are batched and how many are batched at once are bounded. One watcher runs per repository no matter how many parts of the UI are listening, which matters because the next consumer is already designed for: the incremental code index behind the v4.0 work.

The old two second poll survives as a fifteen second safety net, and drops back to its former self only when the watcher genuinely cannot run: a network mount, a platform failure, or the setting switched off. It lives in Settings under Git as "Live repo updates", on by default. Turn it off and you get the previous behaviour back immediately, exactly as it was.

### Less waiting, in three other places

Opening a diff no longer spawns a git subprocess. `git_diff` now goes through libgit2 directly, which matters because it sits on the busiest read path in the app. The command line remains the reference implementation and the fallback, and a parity test suite compares the two on every run so the fast path cannot quietly drift away from what git itself would say.

Analysing a large conflicted file used to freeze the interface while it worked. That analysis now happens on a separate thread, so the window stays responsive no matter how big the file is. Nothing about the conflict engine itself changed, only where it runs.

Clone and fetch progress used to be broadcast globally, with every listener hearing about every operation. Each now streams on its own private channel, and fetch gained a progress indicator it simply never had before.

### Today can finally act

The Today inbox listed work without being able to do any of it. Now it can. Merge really merges, and refuses honestly when a pull request is not actually mergeable rather than failing silently. Nudge posts a reminder you get to edit before it goes out, on GitHub for the moment. Resolve drops you directly into the conflict resolver instead of the pull request review page.

One thing deliberately absent: queueing a merge to happen once checks pass. That needs a different call to every forge, and Bitbucket has no equivalent at all, so rather than ship a button labelled "Auto-merge" that could only ever say "waiting", the action performs an honest immediate merge and tells you when checks are still running.

### Told plainly: what did not ship

Blame was meant to move to libgit2 alongside diff. It did not. The accuracy test caught libgit2 and the command line attributing a moved block of code to different commits, and worse, the result depended on which version of git was installed: correct against 2.50.1, wrong against 2.55.0. Blame is something you read and trust, so it stays on the command line until that is resolved. The unused implementation and its failing scenario stay in the codebase as a guard against anyone switching it on without fixing the underlying disagreement first.

## v3.9.1 — September 2026

A community request, filed as a one-line issue: "the branch merge UI doesn't include the ability to merge with no fast forward option. This is the base working process in our company." Some teams want every merge to leave a visible seam, a real merge commit, even for a branch that could otherwise fast-forward silently into the trunk. GitWand's merge popover had no way to ask for that. It does now: an "Always create a merge commit" checkbox sits next to the branch picker, off by default, and checking it before merging runs `git merge --no-ff` instead of letting a fast-forward slide through unannounced. Leave it unchecked and nothing changes.

A CLI installed the traditional way, `npm install -g @gitwand/cli`, never told you a newer version existed, unlike `npx @gitwand/cli`, which always resolves latest, or the desktop app, which updates itself. Only global installs had this blind spot, so `gitwand` now checks npm at most once a day and prints a one-line notice when it's behind, quietly, and only in a real terminal.

## v3.9.0 — August 2026

### The engine finally measures itself

Every accuracy claim GitWand has ever made about its conflict engine was, until now, an assertion. This release replaces that with a number. `benchmark/` pins eight public repositories to exact commits, replays roughly 1,700 real historical merges through the engine, and compares the result byte-for-byte with what the team actually committed. Two numbers come out the other end: coverage, how much of a repo's conflicts the engine even attempts, and agreement, how often what it produces matches the human. Coverage is a property of the codebase. Agreement is a property of the engine, and it is the one this release was built to move.

The first fix the benchmark found was structural: a hunk the engine calls "too complex to touch" could still, quietly, be resolved by a format-aware resolver underneath it, reported as unresolved while being applied anyway. That is now impossible. A format resolver's output gets its own classification, its own confidence score, and its own trace entry, so nothing ships without an honest label. A related fix catches resolutions that look fine hunk by hunk but break the file as a whole, two "Unreleased" headings in a changelog, or a duplicate key in a JSON object, and retracts them rather than writing something no parser would accept.

The biggest single change was admitting the engine was wrong about generated files. Lockfiles, minified bundles, anything a build tool produces: GitWand used to auto-merge them, on the theory that the alternative side wins or a semantic merge would be close enough. Measured against 1,662 real merges, that guess diverged from what teams actually shipped almost every time. Generated files now decline by default, with an explanation of what to regenerate and how, and the accept-and-hope behavior is one `.gitwandrc` key away for anyone who still wants it.

### Teaching the engine what merge it's in

A surprising number of wrong resolutions turned out to share one root cause: the engine had no idea whether it was in a merge, a rebase, or a cherry-pick, or which side was which. A version string set differently on both sides of a back-merge, `'13.x-dev'` against `'12.54.1'`, has an obvious right answer to a human: keep the target branch's value. Without context, the engine was guessing, and measured wrong about three times out of four. `MergeContext` now flows in from the CLI, the MCP server, and the desktop's own knowledge of what operation is running, and that one case alone took laravel/framework's agreement from 36.6% to 81.9%.

The correction is as much the story as the fix. An early version of the rule sent every version-like scalar to the target branch, including ordinary dependency bumps that should keep "newest wins." Agreement dropped on three other repositories the moment that shipped in the benchmark, not in production, which is the entire reason the benchmark exists. The rule now only touches version pairs that can't be ordered, and orderable ones still go with the newer.

A smaller but equally overdue fix: `package.json` and `composer.json` conflicts are almost always a handful of `"key": value` lines, and merging them line by line was exactly the wrong granularity. They now merge by key, three-way, with one narrow arbitration: two version ranges on the same operator resolve to the newer. Anything that looks like a real decision, a changed operator, a `workspace:*` migration, still comes back to a human. It's the first change in this release that raised both coverage and agreement at once, on every repository measured.

### A repo's own habits, and an honest no

Every rule above was calibrated on the benchmark's eight public repositories, but no two teams merge the same way. `gitwand conventions` now replays a repository's own merge history and measures its actual habits, whether it regenerates lockfiles or merges them, whether a changelog gets hand-merged or rebuilt by tooling, entirely locally and only above real evidence floors. It always loses to an explicit `.gitwandrc`, and every resolution it influences says so in its reason. Checked against the benchmark corpus itself, the result came back flat: the derived rules just confirmed the defaults, because the defaults were calibrated on the same repos. That's not a wasted feature, it's circularity being reported honestly instead of dressed up, and the payoff shows up on the repositories that actually diverge from the defaults.

The same honesty applies to the feature this release did not fully ship. For a declined lockfile, GitWand can now run the ecosystem's own installer, `npm install --package-lock-only` and friends, inside a disposable, sandboxed worktree, with an explicit allowlist that keeps secrets out of the spawned process. Measured against real historical merges rather than assumed correct, it matched the human outcome 5 times out of 13 on `prettier/prettier`, well short of the 80% bar this release set for shipping a feature to the desktop UI. So it stays exactly what the numbers support: a CLI opt-in (`--regenerate`), not a button. And because every future PR to the engine now runs through the same benchmark, a new `benchmark-gate.yml` CI check fails the build if agreement on the pinned corpus drops without the PR explaining why.

### The Merge Room, a shared workspace for agents

`gitwand.app/agent` used to expose two read-only tools over the WebMCP standard: explain a git error, resolve a conflicted file. Both ran entirely in the visitor's browser tab, no upload, no backend. This release turns that page into a shared workspace instead. Every tool call now files a case into live page state, so the person sitting at the page watches it fill up in real time: hunks the engine can settle get settled, hunks where the two branches genuinely disagree queue up for a human to pick a side, and the assembled result comes back ready to paste. No tool on the page can make that call itself, which is the whole point of the boundary. A third tool, `list_cases`, lets an agent read the room back: what's filed, what's settled, what's still waiting. It's what turns a stateless calculator into something an agent can leave and come back to.

### Smaller fixes

Signed commits could fail from the desktop app with a cryptic gpg-agent or ssh-agent socket error, while the identical `git commit` worked fine from a terminal. The cause was environmental: GitWand backfills the minimal environment a Finder-launched app gets from macOS by reading a login shell's variables at startup, but a login shell alone doesn't source `~/.zshrc`, and that's exactly where GPG and SSH agent setup conventionally lives. The startup probe now asks for an interactive shell too, so those variables come through like any other.

`pnpm test` had been non-deterministic for a while, roughly one failure in three, because git-backed test suites are bound by subprocess spawning rather than CPU and were timing out under full monorepo load. Every such suite now shares a consistent timeout, and running workspaces one at a time turned out to be faster overall as well as reliable. Eleven consecutive clean runs later, the flake is gone. `parse_git_error` also picked up recognition for a rebase that stopped on a conflict, a phrase distinct enough from a cherry-pick's that the two no longer got confused, and the site's WebMCP registration now prefers the current `document.modelContext` entry point over the deprecated `navigator` alias, with a fix for a tool's stop signal that was silently being dropped.

## v3.8.0 — August 2026

Undo, for the parts of git that never had one.

GitWand has had an undo stack since v1.2, but it was built on `git reflog`, and the reflog only knows about things that move a ref. Commit, merge, rebase, pull: recoverable. Everything else, which is most of what actually loses work, was not. Discard a file and it was gone. Reset with uncommitted changes and they were gone. Let the engine auto-apply resolutions across seven files and there was no way back to the conflict markers you started from.

Time Machine closes that gap. Before every destructive operation, GitWand now captures a snapshot of the working tree, the index, and the conflict state, and hands you a way back.

The capture is real git, not a copy of your folder somewhere. It writes the same kind of object graph `git stash create` does, anchored under a ref namespace of its own, which means it costs nothing beyond the objects themselves, it never touches your stash list, and git's own garbage collection reclaims it once the retention window closes. Two things it does that stash cannot: it captures untracked files, and it survives a conflicted index. Both matter, because discarding untracked work and rewinding a half-applied merge resolution are exactly the cases this exists for.

Restoring goes back through plumbing rather than `checkout`, deliberately. A checkout refuses to run on a dirty working tree, which is precisely the state you are in when you need an undo.

The part that took the longest to get right was not the mechanism but where to put it. GitWand already had a rewind popover, so adding a second Time Machine surface beside it would have split one mental action across two places. The popover keeps its trigger and its position; only its contents changed, from git's reflog alone to that reflog merged with the new snapshots, with the operations that produce both collapsed into one row. A link at the bottom opens the full history when you want it.

More importantly, a safety net nobody knows about is not a safety net. Discarding a file gave no feedback whatsoever before this release. Now it says so, with an Undo button and a `⌘Z` hint sitting right where the action happened. `⌘Z` and `⇧⌘Z` work at the repo level too, and they answer back through the same toast, so the shortcut tells you what it did rather than appearing to do nothing.

Restoring is itself undoable. A snapshot of the current state is taken before every restore, and the confirmation dialog says as much, which is the difference between this and `git reset --hard`.

Snapshots are pruned on an age and a count cap, checked when you open a repo rather than on a timer. Everything is optional: turn snapshots off and the timeline falls back to exactly the reflog view of previous versions. There is also an opt-in AI labelling pass if you want one-line summaries in the timeline instead of the mechanical ones.

None of this leaks into your history. GitWand excludes its own snapshot refs from every history traversal it runs, so the Git Tree, commit counts and contributor stats are untouched, and nothing is pushed.

## v3.7.3 — August 2026

A community report from someone running a self-hosted GitLab instance: GitWand's PR panel kept showing GitHub, even though their `glab` CLI was correctly logged in and everything else about their setup was fine.

The forge detection GitWand uses to decide which provider to talk to worked by scanning the remote URL's text for a recognizable name — `github.com`, `gitlab.com`, or just the word "gitlab" anywhere in the URL for a self-hosted instance. That covers the common case (`git.company.com/gitlab/...`), but breaks the moment a self-hosted instance sits on a hostname that doesn't happen to contain that word, an internal alias like `forge`, for instance. With nothing left to match, detection gave up and the interface quietly fell back to GitHub instead of admitting it didn't know.

The fix asks the CLI itself instead of trying to guess from the hostname. When the URL doesn't give away the forge, GitWand now checks whether `glab` or `gh` is authenticated for that exact host, the same information those tools already track internally. Whichever one says yes wins, so a self-hosted GitLab instance is now recognized correctly regardless of what its hostname happens to look like, as long as it's a host you've already logged into via CLI.

## v3.7.2 — August 2026

One fix, and an embarrassing one: the conflict predictor was wrong every single time, always in the same direction.

`gitwand preview --onto=main` exists to answer one question before you start a rebase or a merge: how much of this can GitWand handle on its own? It was answering "none of it". Every file came back as 0 auto-resolvable and every operation came back rated HIGH risk, regardless of what the engine would happily resolve a second later if you ran `gitwand resolve` on the very same conflicts.

The cause was one option passed at the wrong layer. The predictor asked the engine to classify the conflicts without applying anything, which is the right instinct, since a prediction has no business touching your files. But that mode returns early, before the format-aware resolvers and the confidence gate ever run, so the number of resolvable conflicts it reported was structurally zero rather than measured. Prediction and resolution were reading the same engine and disagreeing completely.

On the four-file PHP rebase used to verify the fix, the predictor now reports 6 of 7 conflicts auto-resolvable, with the one file that genuinely needs a human sitting at 0 of 1. The same repo reported 0 of 7 before.

Two MCP tools had the same flaw, `gitwand_status` and `gitwand_preview_merge`, so a coding agent asking GitWand what it could resolve was told "nothing" and presumably went off to do the work itself. The desktop merge preview takes a different path and was never affected.

## v3.7.1 — August 2026

[Cursor Origin](https://cursor.com/docs/origin) is Cursor's git forge, still in early beta, and GitWand had never heard of it: a repo with an `origin.cursor.com` remote showed up as an unrecognized forge, and opening the PR panel fired off GitHub CLI calls that failed with a baffling GitHub auth error, on a repo that has nothing to do with GitHub. GitWand now recognizes Origin remotes for what they are. This is deliberately detection only, not a full integration: Origin's API currently only documents an app-auth model built for server-to-server access rather than a desktop client, and it's still moving underneath its beta tag, so a real `OriginProvider` is on hold until that settles. In the meantime, the PR panel is honest about it instead of pretending: it offers to open the repo on the web, hides both "New PR" buttons instead of leaving them to fail, and Today no longer suggests connecting an account type that doesn't exist for this forge. Everything else, clone, push, pull, merges, and the whole conflict-resolution engine, already worked fine on an Origin repo and needed no changes; none of it goes through a forge integration in the first place.

A pre-existing bug got fixed along the way: "View on forge" for a commit on an Azure DevOps repo was building a `github.com` link instead of an Azure one, because the shared URL parser assumed every remote had the same shape GitHub's does. Azure's shapes are different enough (five different ones, depending on how you're connected) that a proper parser was worth writing rather than special-casing around the edges.

And `dompurify`, the library behind every bit of user-generated HTML GitWand sanitizes before showing it to you, moved up two patch versions upstream to close a few narrow XSS-adjacent edge cases in how hooks interact with in-place sanitization.

## v3.7.0 — August 2026

Commit Review — the biggest addition to the Changes panel since it shipped. A button now sits right in the commit area: click it, and GitWand runs the same AI review pipeline that already checks your pull requests against whatever's staged, right there, before you commit. Findings show up inline in the diff with severity badges, and you cycle through them with `n` and `p`, dismissing what doesn't matter with `x` — no separate view, no context switch.

Found something worth fixing? "Fix with agent" hands the findings straight to Claude Code, opencode, or Codex in a terminal tab, against your current repo. An earlier plan had this optionally spin up an isolated scratch worktree instead, but testing against the real CLIs turned up a real problem: a brand-new worktree is, by definition, a directory none of them has ever seen, and each one's first-run "do you trust this folder?" prompt happily (and dangerously) interprets a piped-in prompt as menu navigation instead of text — in one test, it actually triggered a real `brew upgrade`. That variant is shelved until there's a proper fix; for now, "Fix with agent" always targets the repo you're already in, which never hits that screen.

GitWand keeps track of how many review-and-fix cycles a change has been through, and how much of what's staged has actually been looked at, tied to the commit you're building on so an amend or an outside commit correctly starts a fresh count instead of carrying over a stale one. And at the moment you commit, there's an honest three-way choice — reviewed by AI, vouched for personally, or explicitly skipped — recorded right in the commit trailer, so your team can see review status in `git log` itself, not in some separate dashboard. None of this ever blocks a commit; it's there to inform, not gatekeep.

The whole feature is opt-in, and a repo can override your personal setting either way through a `.gitwandrc` file — handy for a team that wants it mandatory-by-convention on a shared project regardless of what any one person has toggled locally. And if you want a gentle nudge for anyone committing from the terminal instead of the app, Settings → Hooks can install a pre-commit reminder that lives alongside the existing secrets scanner in the same managed script, so installing one never disturbs the other.

Two changes ride along that go beyond Commit Review itself. Every dialog in the app now properly traps keyboard focus while it's open and hands it back to whatever you were doing when you close it — a foundational accessibility fix that a thorough product review this cycle surfaced as missing everywhere, not just somewhere new. And that same review round caught something sneaky already living in the app: a routine background check of your repo's status was, as an unintended side effect, silently clearing Commit Review's findings behind your back within seconds of them appearing. Fixed at the root, along with a dozen smaller things the review turned up along the way.

## v3.6.6 — August 2026

A different kind of release this time: no user-facing feature, just the build pipeline and the app's own performance getting some overdue attention.

CI was building three fully signed release bundles on every single push to the main branch, across all three platforms, and nothing ever downloaded them — that one job alone accounted for the vast majority of GitWand's CI minutes. It's now a fast compile-and-test check instead, which also runs on pull requests for the first time, so a broken Rust build shows up before a merge instead of after. A much lighter real bundle build still happens, just only when a push actually touches something that would change it.

On the local development side, editing a file and rebuilding the backend dropped from about 21 seconds to under 7, and the desktop test suite's per-file setup overhead fell by roughly 80%, with no change to what's actually tested. A long-considered idea — splitting the Rust backend into two separate crates for faster incremental builds — turned out, once actually measured, not to be worth doing: the sheer number of dependencies dominates build time regardless of how the code itself is organized.

Two runtime improvements ride along with the tooling work: the pre-commit secrets scanner is measurably faster on large diffs, and the app's own conflict-resolution engine no longer loads on every single startup — only the first time a conflict is actually opened, trimming weight off the initial load.

One dependency cleanup: the anonymous, privacy-respecting launch analytics now compile only when the release build explicitly asks for them (with a safeguard against forgetting to), and no longer pull in a second, redundant TLS library alongside the one already used elsewhere in the app.

## v3.6.5 — August 2026

A single detailed community report on GitLab merge request support turned into nine fixes, all traced back to a couple of root causes once we started pulling on the thread.

The biggest one: several of GitLab's response handlers were passing the API's raw field names straight through instead of translating them into what the interface expects, the way every other integration already does. That one gap alone was responsible for merge request ages showing as "NaNj" instead of an actual date, the CI tab's pipeline link going missing, and reviewer avatars not loading. Also fixed alongside it: a merge-conflict warning that showed up on almost every merge request regardless of whether it actually had one (GitLab's own status field sits in a "not checked yet" state far more often than not), a diff view that always claimed there was nothing to show, a dock badge that quietly capped out at 100 merge requests, and a "load more" button that stopped working the moment a repo had more than ten open merge requests, caused by an invisible background refresh failing in a way that disabled it as a side effect. Line-count stats (+12 -3, and so on) now show up correctly too, computed from the actual diff since GitLab doesn't report them the way GitHub does.

Resolved comment threads also get a small "Resolved" badge now, GitLab's own concept of a settled discussion that GitWand had no way to represent before.

## v3.6.4 — August 2026

Two more fixes closing out the GitLab timeout saga from the last couple of releases, both traced back to community reports that kept pointing at the same issue from different angles.

The v3.6.2 fix turned a silent freeze into a clean 20-second timeout, but on macOS, one specific `glab` auth setup — logging in with `--use-keyring` — was still genuinely slow underneath: retrieving the token from the system keychain hangs when `glab` is spawned from a signed app instead of a terminal, the exact same per-app permission mismatch already fixed for GitHub's CLI a few releases back. GitWand now preloads that token the same way it already does for `gh`, so a `glab` subprocess never has to touch the keychain at all.

Separately, and more commonly, opening a repo GitWand had never seen before could very briefly ask GitHub about it instead of GitLab, and show a confusing sign-in error before quietly fixing itself a moment later. The dock's PR-count badge was checking in before GitWand had finished figuring out which forge a fresh repo actually used, defaulting to GitHub in the meantime. It now waits for that answer first, same as the rest of the PR panel already did.

## v3.6.3 — August 2026

Two follow-ups from the previous release, both closing loops that community reports opened.

On Linux, the software-rendering fallback shipped in v3.6.2 didn't cover every case: some Wayland desktop setups still hit the same startup crash, because the failure was happening one step earlier than that fallback could reach, at EGL's own platform negotiation rather than compositing. A report with detailed diagnostic output pinned down exactly where, and confirmed it wasn't a packaging problem, just a genuine native-Wayland limitation. GitWand now also forces GTK onto XWayland on Linux, sidestepping that negotiation entirely.

Amending the last commit, and splitting a commit into smaller ones, quietly stopped being reachable a few releases back when the Git Tree replaced the old flat commit log. Both actions kept working under the hood the whole time. They just lost their menu entries in the move. Right-click a commit in the Git Tree again, and Amend and Split are back where Revert used to end the list.

## v3.6.2 — August 2026

Four issues fixed and one long-requested workflow improvement, shipped together.

Pulling with local uncommitted changes used to either work by luck or dead-end with a raw `cannot pull with rebase: you have unstaged changes` error. There's now a real answer: a new Settings → Git → "Pull with uncommitted changes" option lets GitWand park your changes for the duration of the pull and restore them automatically afterward — asking first by default, or auto-stashing silently if you'd rather it just handled it. If restoring them ever runs into a conflict, GitWand says so plainly instead of reporting a successful sync over a tree full of conflict markers.

GitLab's merge request list — and the sidebar badge count — could hang the whole PR panel indefinitely: every `glab`-backed command was running its network call directly on the app's async runtime instead of a background thread, so a slow or stuck `glab` process parked a worker and blocked everything behind it. Every GitLab command now runs off the main runtime with its own timeout, so a hang now shows up as a clear "took too long to respond" message instead of freezing the app.

The Stash Manager showed "Invalid Date" for every single stash — the date format GitWand asked git for is one the shipped macOS/Linux app's webview refuses to parse (it happened to work fine in a browser, which is presumably how this slipped through). Stash — and tag — dates now use a format every engine agrees on.

And on Linux, a rendering failure could still abort the app on startup even after last release's software-rendering fallback, on setups where the failure originates earlier, at EGL display creation rather than compositing. A broader fallback now covers that path too. A second, unrelated bug hiding behind the same crash report — a telemetry panic that could in principle hit any platform on a very fast app exit — is fixed alongside it.

## v3.6.1 — August 2026

A bugfix-only release — six issues reported by the community, fixed and shipped together.

Settings → Git → Default Branch now actually does something: repos whose mainline isn't `main` or `master` used to trip a recurring "failed to find 'main'" error every time GitWand needed a base for ahead/behind counts, merged-branch detection, or top-contributor stats. The configured branch is now tried first everywhere that matters, and if nothing resolves, GitWand falls back to your current branch instead of a hardcoded literal.

Local branches with a slash in their name — `feature/onboarding`, `fix/123-thing` — could get checked out and created just fine, but switching away and back, or deleting them, would silently truncate the name to whatever came after the first `/`. The commit graph was guessing a ref's type from the presence of a slash alone; it no longer guesses.

On GitLab repos, the PR overview panel was showing a GitHub-specific "install the GitHub CLI" error regardless of which forge you were actually using, and once `glab` was installed, listing merge requests failed outright on a flag `glab` doesn't support. Both are fixed — the error now names the right CLI, and merge request state filtering uses `glab`'s actual flags.

Auto-resolving a conflict during a paused rebase looked like it did nothing — the conflict was genuinely resolved and staged, but the banner's Continue button and conflict hint didn't know that yet. They're back in sync now. While in there, the AI-assisted resolve button gained the same animated icon used everywhere else in the app instead of a barely-visible fade, and its explanation text got a nudge to stay in your chosen language more reliably.

Settings → Git → Committer Identities used to require closing and reopening the panel before an add, edit, or delete actually showed up in the list. It now updates immediately.

And on Linux, a WebKitGTK rendering failure on systems without a working hardware EGL context — VMs, older Mesa, missing GPU passthrough — could abort the app before a window ever appeared. GitWand now forces software rendering as a fallback on Linux, so it degrades gracefully instead of refusing to launch.

## v3.6.0 — July 2026

### Rebase conflicts no longer trap you behind a modal

Hit a conflict during an interactive rebase, and GitWand used to leave you staring at a dialog with nothing to do but close it — the actual resolution tools were on the other side of an overlay you had to dismiss first. That handoff is gone: a conflict now closes the dialog automatically and drops you straight into the familiar resolution view, banner and all, with everything editable right away. While in there, a pathologically long conflicting line — a minified bundle, a giant JSON blob — could make the whole app freeze while it tried to word-diff every character; it now recognizes when a line is too long for that kind of detail and falls back to highlighting it as a whole, staying responsive no matter what's in the file.

### A gentle nudge to catch your branch up

Checking out a local branch that's simply fallen behind its upstream — no local commits of your own diverging from it — now offers a one-click way to catch it up: a fast-forward pull, with your uncommitted changes automatically stashed and restored around it if needed. Prefer to stay put? "Continue on local branch" silences the prompt for that branch until the next successful pull. Branches that have actually diverged in both directions still get the existing, more general pull prompt.

### A steadier commit graph

Paginating through a long commit history no longer jitters the graph — the loading spinner now sits quietly in the corner instead of nudging the whole view around, and resizing the graph no longer stretches its contents out of shape while it animates.

## v3.5.0 — July 2026

### PR review, rebuilt around keyboard and speed

The in-app pull request review gets a ground-up rebuild. A GitHub-standard keymap now drives the whole flow — `J`/`K` to move hunk by hunk, `⇧J`/`⇧K` to jump file to file, `V` to mark something viewed, `C` to comment where your cursor sits, `⌘Enter` to submit — so a review that used to mean constant mouse trips can now happen almost entirely from the keyboard. Files you've already looked at stay marked as viewed (and can be hidden to focus on what's left), a draft review's comments survive you navigating away and back, and dismissing a review or requesting reviewers is now one click from the Info tab instead of a trip to GitHub.

Big pull requests were the pain point this rebuild targeted directly: diffs now load per file instead of all at once, and even a single huge file renders through a virtualized view instead of dumping every line into the DOM. Reopening a PR you already had cached now costs three calls to the forge instead of six.

### An AI reviewer that reads the whole picture, not just the diff

GitWand can now run a local, opt-in AI pass over a pull request the moment you open it — not just on a diff line by line, but by first tracing which files import the changed code and pulling the history of the touched lines, the same multi-hop trick tools like Greptile charge for. Findings come back with a confidence score and a threshold you control, and a generated summary of what the PR does and why sits at the top before you read a single line of diff. Everything — check-run annotations, the AI's findings, existing static flags — now renders through one shared gutter instead of three different code paths bolted together.

### A secrets scanner that never leaves your machine

Before you commit, GitWand can now scan every added line for the shape of a secret — AWS, GCP, Azure and GitHub tokens, Slack and Stripe keys, OpenAI and Anthropic keys, private key headers, JWTs, and anything that just looks too random to be real code. It's entirely local — no network call, ever — and it's deliberately non-blocking by default: find something, and you get an orange badge and a confirmation, not a wall. Turn it into a hard stop with an opt-in pre-commit hook if your team wants one, and extend or quiet specific patterns per-repo through `.gitwandrc`. The same scanner also ships as `gitwand scan` in the CLI.

### Branch badges that see the whole picture

The little `#1234` badge that shows up on a branch with an open PR used to only ever look at the first page of results — a repo with more than ten open PRs could have one and never show a badge for it. GitWand now keeps draining pages quietly in the background after the first paint, and remembers what it found so reopening a repo restores the list instantly instead of starting cold again. The dock's PR counter, previously stuck at whatever happened to already be loaded, now shows a real count.

### Smaller fixes

Dragging a repo tab to reorder it only worked with a mouse; it now works with touch and pen input too, and can be done from the keyboard. The File Explorer's Save button moved next to the lock toggle, closer to the other primary editing actions.

## v3.4.0 — July 2026

### The conflict engine learns a new trick — and stops guessing

The headline is a new resolution pattern, `token_level_merge`. When two branches touch the *same line* but change *different pieces of it* — think two people editing different utility classes on one HTML tag, or different attributes of the same element — GitWand now decomposes that line token by token and works out the merge. Crucially it never applies this on its own, no matter how confident it is: it shows you the proposed result in a dedicated panel and waits for your nod. The engine proposes; you decide.

### Conflicts without a base, recovered

Most repositories are set up so Git shows you only "their version" and "your version" of a conflict, with no common ancestor in between. That missing ancestor is exactly what half of GitWand's smartest patterns need to work — without it, they simply couldn't fire. GitWand now reconstructs that common base from Git's own index and re-runs the analysis, quietly upgrading everyday conflicts into ones the engine can actually reason about. It's careful about it: if you've hand-edited anything around the conflict, it backs off rather than risk overwriting your work, and a small banner tells you when recovery kicked in.

### See the resolution before you commit to it

Auto-resolvable hunks now show their proposed result up front, and the "Resolve auto" button opens a per-hunk summary so you see exactly what's about to happen before it happens — no more resolving blind.

### A number that keeps the engine honest

GitWand now reports how much of what's left after the easy wins is *still* recoverable automatically before any AI is involved — a "recoverable-before-model" breakdown, visible in the CLI, the merge editor, and a running local tally in Settings (stored only on your machine). It's not just a vanity stat: it's wired into the test suite as a regression guard and a committed snapshot, so a change that quietly makes the engine dumber fails the build. On a 2,000-merge real-world corpus, this release roughly halved the share of conflicts that still need a human.

### Version bumps now pick the newer value

When both sides bump the same version number or timestamp, GitWand now keeps the higher one instead of blindly following a side — 1.4.0 wins over 1.3.0 regardless of which branch it came from. And quoted values with spaces inside them (like a `'2026-07-06 11:42:00'` timestamp) are no longer mis-read.

### Fixes that were quietly losing lines

Three auto-resolution paths could, in narrow cases, drop content on the floor: an import block that didn't parse cleanly could be emptied out and reported as a success; an inserted line that happened to be identical to an existing one could vanish; and whitespace differences *inside* a string ("hello  world" vs "hello world") were treated as cosmetic when they're actually data. All three are fixed. Rename detection also no longer mistakes a changed value or a reworded comment for a renamed variable. Plus a round of git-log pagination and caching fixes in the desktop app.

## v3.3.0 — July 2026

### Blame, right in the editor

The File Explorer's built-in editor gets a "Blame" toggle. Turn it on and a gutter appears alongside your code showing who last touched each line and when, with consecutive lines from the same commit grouped together instead of repeating themselves. Hover any line for the full commit details. It clears the moment you start editing — blame on unsaved changes isn't blame on anything real.

### The launch ping actually works now

The anonymous launch ping introduced in v3.1.0 had a quiet bug: the analytics provider it used was filtering out the app's requests as non-browser traffic and silently discarding every single one — the ping was firing, but nothing was ever being counted. GitWand now sends that same anonymous ping through a different, app-friendly analytics service instead. Nothing about what's collected changed: still one fire-and-forget event per launch, still no personal data or user identifiers, still off in every debug build. (For the record, this ping isn't currently toggleable in Settings — a correction to what an earlier version of this changelog said.)

### A smaller fix

Opening a pull request from an Azure DevOps repo, the "into" branch dropdown used to only ever show `main` — it was built from local git refs, which an Azure clone often doesn't have many of. It now asks the forge directly for the real branch list, the same way GitHub, GitLab, and Bitbucket already did.

---

## v3.2.0 — July 2026

### An integrated terminal you can actually work in

The terminal panel got a serious upgrade. Rendering moved to WebGL, so scrollback and fast output feel noticeably smoother. You can now search inline with `Ctrl+F`, and links printed to the terminal are clickable. Tabs carry a type — shell, Claude, or Codex — each with its own icon, and a small dot appears on any tab that received output while you weren't looking at it.

The bigger fix: launching an AI agent from the terminal used to open a tab that did nothing — the process needs an interactive terminal to run in, and it wasn't getting one. "Launch Claude Code" and "Launch Codex" now open a real, working shell tab running the agent. And a new "New AI task" button takes this one step further: it creates a fresh, isolated git worktree and opens a Claude Code session in it in a single click, so you can hand an agent a task without touching your main checkout.

### A File Explorer and editor, right inside GitWand

A new panel — reachable from the dock, next to the Terminal — shows your full repo file tree (respecting `.gitignore`) and opens any file in a real code editor (CodeMirror 6, with syntax highlighting and per-tab undo history). It docks, resizes, and goes fullscreen the same way the Terminal panel does, and a small toolbar lets you lock editing, undo, and save without leaving the panel. Small edits and quick lookups no longer require switching to another app.

### Git Tree gets sharper navigation

The Git Tree toolbar now has a filter mode: narrow the whole graph down to just the commits matching your search instead of scrolling past everything else. Quick-toggle buttons let you filter by branch or author in one click, and the timeline now shows date separators so you can tell where "today" ends and "last week" begins. The branch search box got smarter too — it now offers an autocomplete dropdown as you type, and it can jump straight to a branch by its pull request number (`#1234`), with a small badge showing which branches already have an open PR.

### Managing worktrees and submodules got easier

Every project tab now has a small caret that opens a submenu listing that project's worktrees — switch between them without opening a new tab. Worktrees created for AI tasks show up there too, with a one-click option to merge the work back in or discard it cleanly. Deleting a branch that's checked out in a worktree now offers the right action ("Delete worktree") instead of an error git would have rejected anyway.

Submodules also caught up: GitWand now tells you when a submodule has upstream updates, and lets you pull them in or discard your local pointer changes without dropping to the terminal.

### Everything else

The contributor dashboard now shows per-author line churn (insertions and deletions), not just commit counts. Rebasing no longer requires a local branch as the base — remote branches, tags, and raw SHAs all work now, and if there's nothing to replay, GitWand offers a clean branch reset instead of a dead end. Checking out a pull request from a fork now correctly refreshes your branch and status. The Antigravity CLI (`agy`) joins Claude Code, Codex, and opencode as a selectable local AI provider. And the sidebar's "Unstaged" and "Untracked" sections are now a single, simpler "Changes" section.

---

## v3.1.0 — June 2026

### Dock, startup, and a few quality-of-life wins

The floating AppDock is now yours to configure: choose which tabs appear, where the dock sits, and which view opens when you launch the app. Small change, big difference if you spend your day in the same two or three views.

When creating a pull request, GitWand now catches the case where your branch hasn't been pushed yet and offers to publish it for you — no more switching to the terminal to figure out why GitHub is confused.

Release notes for your PRs can now be customized per-repo, and the default template got smarter: it derives a first draft from the merged commit messages so you're editing, not writing from scratch.

### GDPR-compliant anonymous telemetry

GitWand now sends a single anonymous ping when it launches. That's it — one request, no user identifiers, no device fingerprinting, no analytics events. The only thing it counts is "someone launched GitWand today." This is used purely to understand how many people are actively using the app, and it's skipped entirely in debug builds.

### AI CLI fix: NUL bytes stripped before spawn

Diff content that contained NUL bytes (`\0`) — which can appear in binary-adjacent files — was silently corrupting the prompts GitWand passes to AI CLI tools like Claude Code. Those bytes are now stripped before the process is launched.

### Website and small fixes

The landing page has a new screenshot gallery with a lightbox. The hero no longer jumps in height when you switch between the Desktop and CLI tabs. The VS Code extension's esbuild dependency was bumped to address CVE GHSA-67mh-4wv8-2f99, and the CI tag filter was tightened to prevent `vscode-v*` tags from accidentally triggering the desktop release pipeline.

---

## v3.0.0 — June 2026

### Today — your daily-driver action inbox

The Launchpad is now **Today**. The name change is deliberate: "Launchpad" was borrowed vocabulary; "Today" is a frame — _what do I actually do next?_ The surface has been rebuilt around that question.

Every item is now sorted into three collapsible urgency tiers: **À traiter** (needs you now — review requested, CI failed, merge conflicts, ready to merge), **En attente** (waiting on others, CI running, approved-but-blocked), and **Plus tard** (dependency bumps, auto-mergeable, low-priority). Each row surfaces a single, context-aware primary action — not a generic "Open in GitHub" — that routes directly to the right GitWand surface: merge, review, resolve conflicts, reply, or see CI failures. The card UI is completely reworked: a left-side accent band, state pills, CI/review chips, diff stats, contributor avatars, and a clear action hierarchy.

### The VS Code extension is on the Marketplace

The GitWand VS Code extension is now published and installable directly from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Gitwand.gitwand-vscode) — no build-from-source required. Under the hood, the extension was rewritten to bundle `@gitwand/core` inline (using esbuild), so the published VSIX is fully self-contained.

Four correctness bugs were also fixed: **Resolve All** now covers every file in the workspace instead of only the ones currently open in the editor. **Resolve File** no longer re-resolves each conflict hunk in isolation, which was silently breaking the engine's per-file confidence context — it now calls the resolver once on the full file content. The **CodeLens "Resolve" button** now correctly respects your configured minimum-confidence threshold. And **validation failures** — residual conflict markers or post-merge syntax errors — now surface as warning notifications.

The same validation visibility lands in the CLI: `gitwand resolve` blocks a write and prints a red warning if the merged output still contains conflict markers, and emits a yellow warning for syntax errors detected post-merge.

### Dashboard & branch management

The dashboard now shows a contributor modal with per-contributor stats, activity-bar tooltips with exact commit counts, and fortnight (14-day) commit windows instead of the previous 7-day view. Clicking a commit in the dashboard graph takes you straight to that commit in the Git Tree.

In the branch panel, each row now shows top-contributor avatars and inline actions, and you can pin branches to keep the ones you use most at the top. When you switch or create a branch, GitWand now automatically carries your uncommitted working-tree changes with you — no more stash-switch-unstash. And if you try to force-delete a branch that hasn't been fully merged, GitWand asks before it acts.

### Small things that add up

Images in markdown files now open in a full-screen overlay viewer. The website hero now has a GUI/CLI toggle with the Desktop app focused by default, and every platform card is a working link that goes where it should — release downloads, npm, or the VS Code Marketplace.

---

## v2.24.0 — June 2026

### Full-screen views and a floating dock

GitWand's permanent left sidebar and right Git-Tree strip are gone. Navigation now lives in a small floating dock at the bottom of the window — Dashboard, Changes, PRs and Git Tree — and every view uses the full width of the window instead of being boxed in by rails. The Git Tree graduates to a first-class full-screen view: pick a commit and you drop straight into its history. And in the Changes view, the commit composer rail can be folded away when you just want to read your diff — GitWand remembers whether you left it open.

### The Launchpad becomes a place you work, not just a list

The Launchpad no longer just lists things and sends you to the browser. Issues now open in a detail view right inside GitWand, a new action inbox surfaces what each of your repos needs from you, and you can move between Launchpad surfaces — and the branch selector — without ever leaving the app.

### The folder tree follows you into history

The same list/tree toggle now works when you're looking at an earlier, already-pushed commit. Open any commit and its changed files can be shown as a nested folder tree instead of a flat list — collapse the folders you don't care about, click a file to jump straight to its diff, just like in the Changes view. The choice is shared: flip to tree once and it stays tree everywhere, whether you're staging new work or reviewing past commits.

### External links in the AppImage, fixed for good this time

We thought we'd fixed external links in the Linux AppImage — and we had, mostly. But one silent case remained. Inside the packaged AppImage, the system's search paths are rewired to point at GitWand's own bundled files first, so the little tool that hands a link to your browser could pick up a bundled helper, or miss your system's browser association entirely, and then quietly exit as if it had succeeded. GitWand now strips those AppImage-injected entries before opening a link, so your real system browser is the one that's found — and it captures what each opener reports, so if anything ever does fail again it shows up in the command log instead of vanishing without a trace. Thanks again to @t1gu1.

## v2.23.0 — June 2026

### See your changes as a folder tree

The Changes sidebar can now show your working-tree changes as a **nested folder tree**, not just a flat list. A small toggle (next to the monorepo scope picker) switches between list and tree; in tree mode each section — Staged, Modified, Untracked — nests its files under their folders, and you can collapse or expand folders just like the sections themselves. Open the folders you're working in, fold away the rest; GitWand remembers your choice and the collapsed folders, and automatically reveals a file's folder when you select it.

### Discard, stage and unstage right where you are

Every file row now has a **discard** button sitting next to stage/unstage, and folder rows in the tree get folder-level stage, unstage and discard that act on everything inside. The buttons are grouped into a tidy segmented control — and they're always visible now, so you no longer have to hover to find them.

### Every external link works in the Linux AppImage

External links did nothing in the released Linux AppImage — clicking "Open GitHub" or "Open Azure" during sign-in, a pull-request or issue link in the Launchpad, the "open this repo on the web" button, or the changelog link simply went nowhere, even though all of them worked when running GitWand from source. There were two reasons. The first: the helper GitWand used to hand a URL to your browser ran without checking whether it actually succeeded, so when the AppImage runtime's polluted library path made that helper (or the desktop tool it calls) crash on the wrong libraries, the failure vanished silently. The second: a handful of links were plain web anchors, which the desktop webview quietly ignores, so they never reached the opener at all. GitWand now tries several system openers in turn, cleans up the environment before each one, and reports a real error if they all fail — and a single catch-all sends every external link in the app through your system browser, so none of them can silently do nothing again. Thanks to @t1gu1 for the report.

### Interactive rebase now works in the desktop app

Reordering, squashing, editing or dropping commits from the rebase editor quietly did nothing in the packaged desktop app — it only ever worked while running GitWand from source in web-dev mode. The reason: the rebase was sent to a small web-only endpoint that simply isn't there in the real app, so the request never reached git. GitWand now drives the rebase through a proper native command, writing your edited todo list and handing it to `git rebase -i` directly, and it pauses on conflicts just like before so you can continue, skip or abort. Base-branch pickers throughout the app — the branch menu, the merge picker and the rebase target — now also list branches with the most recently active ones first (after the current branch and `main`), so the branch you're reaching for is usually right at the top.

---

## v2.22.0 — June 2026

### Resolve a whole file in one click

The merge editor gains a file-level shortcut: **"Accept all — Current · Incoming · Both"** resolves *every* hunk of a file at once, including the complex, low-confidence hunks that the safe "Resolve auto" deliberately leaves for you. Picking "Both" on a build-generated file shows a discreet "⚠ may break a generated file" hint, but never blocks you. Once you've resolved a file by hand, GitWand offers to remember the rule — and that offer now rides along as a persistent toast, surviving the jump to the next conflicted file, so you can save it when you're ready. The saved-rule banner becomes actionable: one click applies it to all matching hunks, with a live count and graceful skipping of anything it can't touch.

### Conflicts that have no markers, finally resolvable

Some conflicts never write `<<<<<<<` markers into your files. A file modified on one side and deleted on the other, deleted on both, or added on both — git records these as conflicts, but the working tree looks clean, and GitWand used to show "0 conflicts" with no way to act. v2.22.0 reads the unmerged index stages directly: tree conflicts now appear in the file list with a distinct badge and open a dedicated panel that explains the case ("modified on the current side, deleted on the incoming side", …) and offers the right choices — keep current, keep incoming, or accept the deletion — with a read-only preview of the surviving content.

The same is true for content conflicts that lost their markers — after a one-sided `checkout`, a `-X ours/theirs` merge, or `rerere`. GitWand is now stage-authoritative: it rebuilds the full three-way conflict from the index stages. When your working tree matches one side, it's reconstructed silently with a small "reconstructed from the index" banner; when it matches neither (a manual resolution you may have started), GitWand asks rather than assumes — reconstruct the conflict, or keep your version as-is — so nothing you typed is ever discarded.

### Remote-state signals that tell the truth

Three "false alarm" fixes that were quietly getting in the way. GitWand no longer offers to "Publish" a branch that's already on the remote but missing its local tracking link — it shows the real ahead/behind state instead. The offline indicator no longer trusts the macOS WebView's unreliable offline events: it confirms with a real connectivity probe before blocking anything, so a stable connection is never mistaken for an outage — while a genuine outage still stops an action before it hangs. And the "unpushed tags" prompt no longer lists tags that are already on GitHub: GitWand now targets `origin` rather than whichever remote happened to sort first, which also makes pull-request lookups and other remote operations more reliable on repos with multiple remotes.

---

## v2.21.0 — June 2026

### Scope a monorepo to one sub-workspace

Large monorepos make the commit graph noisy — hundreds of commits across dozens of packages you don't care about right now. v2.21.0 adds a **scope picker** to the repo sidebar: pick a sub-workspace and the commit graph, commit search and repository stats all narrow to that part of the tree. GitWand auto-detects your packages from six workspace formats — pnpm (`pnpm-workspace.yaml`), npm/yarn (`package.json` workspaces), Cargo (`[workspace]`), Nx (`nx.json`), Turborepo (`turbo.json`) and Go (`go.work`) — all read natively in Rust, with a clear precedence when several coexist. Not inside a package? A "Custom folder…" option scopes to any directory you pick.

### History that stays focused

With a scope active, the graph filters to the commits that actually touched that sub-tree, and the header shows a chip for the current scope plus an "N commits hidden" badge — a stable count of everything outside it that stays put as you scroll. Clicking either clears the scope and brings the whole repo back. Your choice is remembered per repository (stored in `.gitwand-workspace.json`) and quietly falls back to the whole repo if the folder it pointed at has since been deleted. The picker only appears when GitWand actually detects a monorepo, so single-package repos stay uncluttered.

---

## v2.20.1 — June 2026

### Sign-in fixed in the Linux AppImage

Signing in to GitHub or Azure DevOps from the released Linux AppImage failed with a cryptic `Failed to parse device-code response` error — even though it worked perfectly when running GitWand from source. The culprit was the AppImage runtime rewriting the library path for everything GitWand launches, which left the bundled `curl` loading the wrong system libraries and dying mid-request. GitWand now cleans up that environment before launching any helper process, so sign-in (and every other GitHub/Azure operation) works the same from the AppImage as it does everywhere else. The transport also reports the real underlying error now instead of a misleading parsing message. Thanks to @t1gu1 for the detailed report.

---

## v2.20.0 — June 2026

### Resolve conflicts in a scratch worktree

Some conflicts are easier to untangle away from your live checkout. From the merge preview, "Resolve in scratch worktree" now spins up a temporary, isolated worktree (`gitwand-scratch-<timestamp>`) right next to your repo and opens it as its own tab — your working tree stays untouched. Resolve there, then bring the result back into your main checkout in one click, or discard it. Either way the scratch is cleaned up automatically, with no dangling worktree left behind. Bring-back is anchored to your original repo (and refuses if your main checkout still has its own conflicting changes), so the result always lands where you expect.

### The Conflict Predictor now sees rebases and cherry-picks

GitWand could already predict the conflicts of a merge before you ran it. That now extends to **rebase** and **cherry-pick** — without touching your working tree, index or HEAD. A rebase preview replays each commit on top of the target branch the way Git actually would (not a single squashed guess), and a cherry-pick preview simulates applying the commit onto HEAD. The merge-preview panel gains an operation selector (merge / rebase / cherry-pick), a colour-coded risk badge (low / medium / high), and an expandable hunk-by-hunk view of exactly what would conflict.

### Predict from the command line and from AI agents

The same side-effect-free prediction is available everywhere the engine runs. The `@gitwand/mcp` server's `gitwand_preview_merge` tool takes an `operation` parameter so connected AI agents can ask "would this rebase conflict?" before acting. And the `@gitwand/cli` gains a new `gitwand preview` command — `--onto <ref>`, `--commit <sha>` or `--branch <name>` — that exits 0 for a clean operation, 1 when conflicts are predicted, and 2 on error, with `--json` for CI pipelines.

---

## v2.19.0 — June 2026

### Sign in with GitHub — no `gh` CLI required

Connecting GitWand to GitHub no longer means installing and configuring the `gh` CLI. Settings → Accounts now has a "Sign in with GitHub" button that runs the OAuth device flow: approve the code in your browser once, and the token is stored in your OS keychain — never exposed to the app's frontend. From then on the whole PR workflow (list, detail, diff, checks, create, merge, checkout, mark-ready) goes straight through the GitHub REST API. The `gh` CLI still works exactly as before when you'd rather use it.

### Azure DevOps, as a first-class forge

Azure DevOps joins GitHub, GitLab and Bitbucket. Sign in with the same Entra ID device flow (with automatic token refresh, so your session doesn't expire mid-task), and GitWand auto-detects `dev.azure.com` and `*.visualstudio.com` remotes. You get the full pull-request lifecycle — list, detail, diff, create, merge, checkout, draft→ready — plus threaded comments, branch-policy CI checks and reviewer votes, so the merge-readiness chip reflects real build and approval state.

### Cross-fork pull requests

If your `origin` is a fork, the PR create view now lets you target the upstream parent instead of your own fork — it defaults to upstream, the way most contributions flow. The PR list for a fork also surfaces the PRs you opened on the upstream repo, merged in with your origin's own, and detail/diff/checks/merge resolve transparently to the right repository.

### Faster context switches

A round of backend work makes the app feel quicker when you jump between repos and PRs: Tauri commands are now async with blocking git and network calls offloaded to background threads, a stale-while-revalidate cache paints PR lists and details instantly from disk while refreshing behind the scenes, and `git_status` gained an in-process libgit2 fast-path that skips spawning a CLI process.

---

## v2.18.0 — June 2026

### Your CI, inside the diff

When a linter or typecheck fails, you no longer have to dig through CI logs to find the offending line. Check-run annotations now appear directly in the PR diff: a ❌, ⚠ or ℹ icon in the gutter marks each affected line, and hovering shows the full message and which check produced it. Files flagged by the CI carry a ⚠ count in the diff sidebar, and in the CI tab, any check that produced annotations gets an "N annotations" badge — click it to jump straight to the diff.

### All three forges

GitHub check-run annotations, GitLab code-quality reports (`artifacts:reports:codequality`), and Bitbucket report annotations all feed the same overlay. No configuration: if your pipeline already publishes annotations, GitWand shows them. Annotations load once per pull request, the first time you open the Diff or CI tab — browsing your PR list costs nothing extra.

### Copilot CLI as an AI provider

GitHub Copilot's CLI joins Claude Code, Codex and opencode as an AI provider. If you have the `copilot` binary and a Copilot subscription, pick it in Settings → AI — no API key needed. GitWand runs it in a text-only sandbox: it can write your commit messages, but it can't touch your files or run shell commands.

---

## v2.17.0 — June 2026

### opencode joins the lineup

opencode is now a first-class AI provider in GitWand, alongside Claude Code and Codex. Pick it in Settings → AI and GitWand finds your local `opencode` binary, shows its status, and runs your prompts through `opencode run` — using whatever provider you've authenticated with `opencode auth login`. Detection mirrors the other CLI agents, so there's nothing new to learn.

### A model picker for every CLI agent

Each of the three CLI agents now gets its own model selector, a second dropdown right under the provider picker. opencode enumerates its catalogue live (`opencode models`), with a Refresh button when you add a new one; Claude Code offers its stable aliases (Sonnet, Opus, Haiku); Codex takes a free-text model name. Your choice is remembered per provider, so switching back and forth always restores what you had — and leaving it on "default" lets each CLI use its own configured model.

---

## v2.16.0 — May 2026

### PR activity notifications

GitWand now tells you when something happens on your pull requests — a review request lands, someone comments, CI flips from green to red, or a PR gets merged or closed — with a native OS notification, even when the app is in the background. A dedicated background poller watches your whole workspace and a snapshot-diff layer figures out exactly what changed between two ticks, with no extra network calls beyond the Launchpad refresh you already had.

### You decide how much

Settings → Notifications lets you dial the granularity: all activity, reviews & comments only, CI failures only, or off. A "by people" toggle hides the noise from bots like GitHub Actions, Dependabot and Renovate. Notifications fire only while GitWand is in the background — when you're looking at the app, the Launchpad just updates in place. Everything is also logged in the Logs tab.

---

## v2.15.1 — May 2026

### Force push, with guardrails

Force push is now available directly from the branch context menu in the Git Tree, alongside the header sync button. It uses `--force-with-lease` so you never silently clobber commits you haven't seen. When the target is a protected trunk (`main`/`master`) or the remote has diverged, a confirmation modal spells out exactly what's at stake; a clean push of local-only commits goes through without ceremony.

### Quick Stash — `⌘⇧,`

Stash your work in progress instantly from anywhere, no dialog. The label is written for you from the current diff, so your `git stash list` stays readable. A subtle badge on the WIP node shows when stashes are pending.

### Submodules in the Git Tree

The branch picker now has a Submodules section listing each submodule and its branches. In the graph, any commit that moves a submodule pointer carries a `path@sha` badge — click it to navigate straight into that submodule's own Git Tree.

---

## v2.15.0 — May 2026

### Git Tree as the primary view

The flat commit log is gone. In its place, the Git Tree is now the main way to navigate your repository's history — a full multi-branch DAG that shows every branch, merge, and tag in their actual topology rather than a linearised list. Trunk-pinning keeps your default branch in the leftmost lane; a lane-cooldown algorithm prevents the graph from growing unboundedly wide on long-running projects; and an automatic WIP node shows your uncommitted changes as a live node at HEAD so you always know where you stand relative to the rest of the graph.

### Everything from the graph

The Git Tree is not just for browsing. Right-click any commit node to checkout, reset (soft, mixed, or hard), revert, branch off, tag, or cherry-pick — without visiting a separate panel. Right-click any branch or tag label to merge, rebase, rename, delete, push, or pull it. Stash nodes appear inline in the DAG; apply, pop, or drop them from the same context menu.

### Commit and branch search

A search bar at the top of the Git Tree panel filters commits live by message, SHA prefix, or author name. Matching nodes are highlighted in place; the graph doesn't jump or collapse, so you keep the spatial context while narrowing down.

### Log panel removed

The flat history sidebar that previously lived alongside the graph has been removed — it was redundant once the Git Tree became the primary view. If you want the history of a specific file, a **File history** button in the diff header opens a compact inline list without displacing the graph.

---

## v2.14.0 — May 2026

### GitLab diff-line discussions

Inline comments on GitLab MRs are now anchored to the exact diff line. Previously, `createComment` posted a general MR note (visible but not attached to a line). In v2.14, when a path and line number are supplied, GitWand routes the call to the GitLab Discussions API instead — passing the three SHAs (`base_sha`, `start_sha`, `head_sha`) fetched from the MR's `diffRefs`, plus `old_line` / `new_line` to pin the thread. The result looks and behaves identically to a GitHub review comment: the thread is anchored in the diff, collapsed when resolved, and visible in the MR timeline.

### Bitbucket CI checks

The CI checks panel now works on Bitbucket repositories. Build status is fetched from the Bitbucket Pipelines commit statuses endpoint (`/commit/{sha}/statuses`) and mapped to the same `CICheck` shape used for GitHub and GitLab — name, state, conclusion, and a deep link to the pipeline run. `SUCCESSFUL` → success, `FAILED` → failure, `STOPPED` → cancelled, `INPROGRESS` → in_progress.

### Bitbucket draft → ready

`convertDraftToReady` is now implemented for Bitbucket. Since Bitbucket has no native draft concept, the de-facto convention is a `"Draft: "` title prefix — GitWand strips it and PATCHes the PR title. The **Mark as ready** button only renders when the prefix is detected, so there are no false positives.

### `updateComment` / `deleteComment` on all three forges

Comment editing and deletion now work on GitLab and Bitbucket in addition to GitHub. Both methods gained an optional `prNumber` parameter — required at runtime for GitLab and Bitbucket (their REST paths include the MR/PR ID), silently ignored on GitHub (comment IDs are globally unique there).

### Forge-agnostic conflict preview and hotspot analysis

The conflict preview widget and hotspot analysis panel are no longer GitHub-only. Both features run entirely on local git data — `git merge-tree` for conflicts, a commit-graph walk for hotspots — with no forge API call. The `forge.name === "github"` guard that blocked them on GitLab and Bitbucket repos has been removed.

### Multi-account credential context

Each `ForgeProvider` method that makes an API call now accepts an optional `Account` parameter. Switching the active account in **Settings → Accounts** and refreshing the PR panel picks up the new credentials immediately, without closing or re-opening the repo tab.

---

## v2.13.0 — May 2026

### AI Prompt Presets

Named system-prompt presets let you craft the exact instructions sent to your AI provider when generating commit messages. Four built-in presets are always available — Default (Conventional Commits), Concise (subject line only), Detailed (with mandatory WHY/WHAT body), and Emoji (Gitmoji-style prefix) — and you can add as many custom presets as you like from **Settings → AI → Presets**. A preset picker in the commit-zone AI dropdown makes switching instant; your active preset is remembered per repository.

### Code Suggestions in PR Diffs

Every non-delete line in a PR diff now has a pencil **Suggest** button (visible on hover). Clicking it opens an inline editor pre-filled with the current line; edit the code, hit **Add to review**, and the change is serialized as a GitHub suggestion block (` ```suggestion ``` `). The suggestion lands in your review and the PR author can apply it to their branch in a single click — all without leaving GitWand. (GitHub only in 2.13; GitLab support planned.)

---

## v2.12.0 — May 2026

### Archived Branches

Branches accumulate. After a sprint, you can have a dozen old `feat/` and `fix/` branches cluttering the sidebar without adding any signal. Right-click any branch and choose **Archive branch** — it moves to a collapsible "Archived" section at the bottom of the dashboard, out of the way but never deleted from git. A "Merged" badge appears automatically on branches already integrated into your default branch; an "Inactive" badge appears on branches quiet for longer than a configurable threshold (Settings → Git → Inactive branch threshold, off by default). One click to unarchive if you need it back.

### Pinned Branches

The dashboard sidebar used to show the top-5 branches by activity, computed automatically. That heuristic is replaced by explicit user pins. Right-click any branch → **Pin branch** to keep it permanently in the "Pinned branches" section, in the order you choose. Unpin the same way. If you haven't pinned anything yet, the sidebar falls back to the old top-5 behaviour so nothing changes for new users.

### Multiple Committer Identities

If you contribute to open-source projects, work across clients, or maintain a separate personal account, you've had to remember to set `user.name` and `user.email` for each repo. GitWand now lets you save named identity profiles — label, git name, email, and optional GPG key — in **Settings → Git → Identities**. Set one as global default, then override per repo from the same panel. A compact selector at the bottom of the commit panel shows which identity is active and lets you switch without leaving the commit flow.

### Commit Templates

Typing the same conventional commit prefix forty times a week gets old. Add named templates — a subject line and optional body — in **Settings → Git → Templates**. Apply a template from the picker button next to the subject field, or type `/` in an otherwise empty subject field to trigger autocomplete filtered by template name. You can also import your existing `.gitmessage` file with one click — GitWand reads the path from `git config commit.template`, fetches the file, and creates a template from it.

## v2.11.0 — May 2026

### Transparent command log

Every git command GitWand runs is now visible. Press `⌘⇧L` (macOS) or `Ctrl+Shift+L` to open a slide-in panel showing the last 200 write operations — commit, push, pull, fetch, merge, rebase, stash, cherry-pick, branch ops, clone — with the working directory, wall-clock timestamp, execution time in milliseconds, and exit code (green for success, red for failure). The log lives in a Rust ring buffer (`VecDeque`, cap 200) that accumulates passively while the app runs; opening the panel costs nothing when you don't need it, and gives you instant insight when you're debugging why something misbehaved. No external log file, no extra process.

### Real-time clone progress bar

Cloning a large repo used to mean staring at a spinner for however long it took. The Clone modal now shows a live progress bar backed by git's own `--progress` output. Git writes carriage-return-delimited stage lines to stderr as it works; GitWand reads them as raw bytes, parses the stage and percentage from each line, and emits Tauri events to Vue in real time. The bar advances through four weighted stages: Counting objects (0–15 %), Compressing (15–25 %), Receiving objects (25–90 %), Resolving deltas (90–100 %). The current stage label and raw git message are shown below the bar.

### CommitLog pagination — infinite scroll for large repos

The commit log now loads in pages of 100 rather than a fixed 50-entry snapshot. Scroll within 200 px of the bottom of the log and the next page loads automatically, appended below the existing entries. A small spinner appears in the sentinel row while the next page is fetching; it disappears once you've reached the last commit. On a repo with thousands of commits, the initial load is faster and you only pay for the pages you actually scroll to. Powered by `--skip=N` on the Rust side.

### Fork Point visualization in CommitGraph

The divergence point between the current branch and its upstream is now marked with a distinct node in the commit graph — the merge-base commit where your branch parted ways with the remote. Useful at a glance when you want to know how far you've diverged before a rebase or merge.

### `backend.ts` domain split

The internal TypeScript layer that bridges Vue and Rust has been refactored from a single 900-line file into per-domain modules (`branch`, `commit`, `diff`, `forge`, `graph`, `log`, `repo`, `stash`, `tag`, `workspace`). No behaviour change — `backend.ts` remains a re-export barrel for existing imports — but future additions go into focused, reviewable files instead of a sprawling utility module.

---

## v2.10.0 — May 2026

### Forge integrations — GitLab, Bitbucket, multi-account

GitWand no longer assumes GitHub. v2.10 adds native support for GitLab Merge Requests (via the `glab` CLI, auto-detected) and Bitbucket Cloud Pull Requests (via the REST v2 API, no CLI needed). The full PR panel experience — diffs, CI status, inline comments, draft-to-ready conversion — works across all three forges. A new **Accounts** tab in Settings lets you connect multiple accounts per forge (personal + work). GitWand resolves the right account for each repo automatically from the remote URL; credentials are stored in the OS keychain and never written to disk in plaintext.

### MCP catalog in Settings

The **MCP** tab in Settings is a lightweight browser for the MCP ecosystem, built directly into GitWand. It pulls from the npm registry (250+ packages tagged `mcp-server`) and lets you install any server to your Claude Desktop, Claude Code, Cursor, or Windsurf config file in one click — no terminal, no JSON editing.

The search input is context-aware: paste a `registry.modelcontextprotocol.io` URL and GitWand deep-links to that server, type `@scope/package` to install a specific npm package directly, or search by keyword across names and descriptions. Every config file is scanned to show which servers are already installed where, so you never duplicate an entry. `@gitwand/mcp` sits at the top of the list with a "Reconfigure" shortcut and automatic `--cwd` injection so it always points at the right repo.

### Settings panel redesign

The Settings modal grows from medium to extra-large (960 px, fixed at 72 vh) and switches from a horizontal scrolling tab bar to a left-side navigation sidebar. Items are grouped the way you actually think about them — **Application** (General, Editor), **Dépôt** (Git, Hooks, Accounts), **IA & Agents** (AI, MCP, Automations), **Système** (Logs) — with the app version in the footer. Switching tabs no longer resizes the modal. A dedicated "Check for updates" action sits in the Système group: it spins while checking, shows a green "Up to date" confirmation for a few seconds, or opens the update modal directly if a new version is found.

---

## v2.9.0 — May 2026

### Launchpad — your workspace at a glance

GitWand gets its cross-repo dashboard. The Launchpad is a single full-screen view that aggregates everything you care about across every repo in your active workspace — uncommitted work, open pull requests, GitHub issues, and what your teammates are doing. Inspired by GitKraken's Launchpad but local-first: no cloud account, no syncing, no monthly fee. Open it from anywhere with `⌘L` (macOS) or `Ctrl+L` (Linux/Windows), or from the Workspace panel.

Four tabs, each pulling from a different angle of the workspace. **WIP** lists every repo that has uncommitted changes (staged, unstaged, or untracked) or a branch that's drifted from its upstream — useful first thing in the morning when you want to know which repos still have leftover work. **PRs** shows every open pull request across the workspace via `gh pr list`, with full status (Draft, Approved, Changes Requested, Review Required, CI rollup), labels, and a secondary chip row for assignees and review-requested users so you can spot the ones waiting on you. **Issues** does the same for GitHub Issues with three filter modes (assigned to me / mentioned / created by me) and milestone badges. **Team** is the most ambitious one — it groups colleagues' open PRs by author and detects overlap between your local work (WIP files plus un-merged commits on your branch) and the files each colleague's PR touches. Overlap members are auto-expanded so you can see the conflict before it becomes one.

### Pin and Snooze

Both PRs and Issues support pinning to the top of the list and snoozing for 1, 3, 7, or 14 days. The per-item `⋮` menu in every row exposes both actions. Pinned items sort first; snoozed items disappear from view until their preset elapses, and a small "N item(s) snoozed" banner above the list lets you peek and unsnooze any of them. The list of pins and snoozes persists to localStorage so it survives app restarts. Snooze takes priority over pin — a snoozed-and-pinned item stays hidden until the snooze expires, which is what you want when you're trying to focus.

### Lazy Team tab + perf settings

The Team tab does the most work — one `gh pr view --json files` per colleague PR — so on a busy workspace it can take ten seconds. To keep the Launchpad snappy at first open, the Team tab no longer fetches automatically. A placeholder with a "Load team activity" button shows on first click, and the data caches for subsequent opens. The other three tabs (WIP / PRs / Issues) stay eager because they're cheap and parallelised. A new Settings toggle "Disable Launchpad Team tab" lets you hide it entirely if you don't use it.

The Launchpad also gets a new "Refresh all" button that fans out the four refresh calls in parallel via `Promise.all`, plus persistence of the active tab between opens so reopening the Launchpad doesn't reset you back to WIP. All four tabs now share a homogeneous loading spinner — a small SVG that animates centrally on first load and tucks into the top-right corner on subsequent refreshes.

Under the hood: 36 unit tests cover the five composables (`useLaunchpadWip`, `useLaunchpadPrs`, `useLaunchpadIssues`, `useLaunchpadPins`, `useLaunchpadTeam`), plus 11 new UI smoke tests for `LaunchpadView.vue` itself. Total desktop test suite is now 95/95 green.

### Homepage redesign — from 21 flat cards to 3 Pillars + 4 tabs

The landing page had been collecting feature cards since v1.0 and ended up with 21 of them in a flat list, all with identical visual weight. With v2.5 LLM fallback, v2.7 Workspaces, v2.8 offline mode, and v2.9 Launchpad shipping in quick succession, the gap between "what GitWand is" and "what the homepage tells you GitWand is" had become awkward. v2.9 ships a complete rework of `HomeLanding.vue`.

Three pillars now sit directly under the hero: auto-resolve 95% of trivial conflicts (the resolution engine), Tauri 2 + Rust native performance (no Electron, sub-second cold start), and AI assists where humans get stuck (LLM fallback + MCP server, always opt-in). Each pillar has a stat, a one-line subtitle, and a "learn more" link into the relevant guide section. The conflict before/after demo moved up to sit right under the pillars instead of being buried below the feature list — it's the most concrete thing on the page and should be visible without scrolling past 20 cards.

The features section is now four tabs: Core Git (Resolve, PR, Diff, Folder tree, Split commit, Tags), Power user (Worktrees, Submodules, File history, History, Commit context, Fork workflow), AI (AI merge, AI PR, AI flow, Commit trailers, MCP, Commit context), and New in v2.9 (Launchpad, LLM fallback, Workspaces, Offline mode, In-app logs, Image diff, Performance, UI polish). The default tab is Core Git, but a prominent "New in v2.9 — Launchpad" banner sits above the tabs and jumps you to the New tab on click.

---

## v2.8.5 — May 2026

### Critical CSP fix — Tauri IPC was secretly running on the slow path

The Content Security Policy in `tauri.conf.json` had `connect-src 'self' http://localhost:3001` — and that was the entire story for a long time. Tauri 2's IPC protocol uses the `ipc://localhost/<command>` URL scheme on macOS and Linux, and `http://ipc.localhost/<command>` on Windows. **Neither was whitelisted in the CSP.** Every single IPC call — `git_status`, `git_repo_state`, `git_exec`, `git_remote_info`, every `gh_*`, every `workspace_*_all` — was being rejected by the browser engine. Tauri detected the rejection and silently fell back to its `postMessage` legacy path, which is dramatically slower and prone to callback-id race conditions. That cascade of mysterious `[TAURI] Couldn't find callback id …` warnings users had been seeing in the developer console for months? Each one was a real IPC promise that had timed out and a real subprocess response that came back too late to be claimed. The CSP repair restores Tauri's custom protocol path — IPC calls now go through their intended fast lane, the console quiets down, and the entire app feels measurably snappier across every interaction.

The same fix also unblocked AI provider connectivity. The Ollama detection probe, the Claude API endpoint, and any user-configured OpenAI-compatible URL were all hitting the same CSP wall — `Refused to connect to http://localhost:11434/api/tags because it does not appear in the connect-src directive`. README badges (`shields.io`, `github-user-content`) were rejected by `img-src` for the same reason. All of these now work. The script source policy stays locked at `'self' 'wasm-unsafe-eval'`, so the security posture is unchanged: no surface for remote code injection was opened — only outbound data fetches and IPC.

### macOS launchd env gap — login shell preload at startup

GUI apps launched from Finder, Dock, or Spotlight on macOS inherit a minimal environment from `launchd`: a bare `PATH` of `/usr/bin:/bin:/usr/sbin:/sbin`, plus `HOME`, `USER`, and `TMPDIR`. Nothing from `~/.zshrc`, `~/.zprofile`, `~/.bashrc` is sourced. So no `SSH_AUTH_SOCK` for SSH-based git operations, no `XDG_CONFIG_HOME` for tool configs, no `LANG`/`LC_ALL` for proper locale, no custom `PATH` prefixes from version managers (asdf, mise, nvm), no nix-darwin exports. Subprocess like `gh`, `claude`, `codex`, `pnpm` that work flawlessly from your terminal would simply hang from the app, waiting on auth lookups or config files they couldn't find. GitWand now spawns `$SHELL -l -c env` once at startup (bounded by a three-second timeout, so a misbehaving rc file can't freeze launch), parses the result, and propagates every variable not already set into the process environment. Subsequent subprocess inherit the enriched env via the standard `Command::new` mechanism. PATH is deliberately left to GitWand's own homebrew-prefix enrichment for predictability, and shell-local noise (`PWD`, `OLDPWD`, `SHLVL`) is filtered out. This is the same approach VS Code, Sublime Text, and the JetBrains IDEs have used for years. No-op on Linux (display managers already pass a full session env) and Windows (registry-backed user env).

### `gh` keychain ACL — explicit token bypass

A subtler companion to the env gap: even with a complete shell environment, `gh pr list` from the signed GitWand.app subprocess would still hang. macOS keychain ACLs are per-binary-trust, and the keychain treats the signed Developer ID GitWand.app as a different application than iTerm or Terminal — even though the binary it spawns (`/opt/homebrew/bin/gh`) is the same. So the `security` helper that `gh` invokes to read the OAuth token from the `keyring` auth method silently waits for a foreground authorization prompt that never gets focus inside the webview context. GitWand now also runs `$SHELL -l -c "gh auth token"` from the login shell at startup, where the keychain ACL is already authorized, captures the token, and stores it as `GH_TOKEN` in the process env. `hidden_cmd` in `git/cmd.rs` explicitly propagates `GH_TOKEN` and `GITHUB_TOKEN` to every subprocess so the env survives any future runtime quirk. `gh` then bypasses the keychain helper entirely on every call — list, count, view, create, checkout, merge.

### Boot perf — `gh pr list` payload + lazy PR loading

`gh pr list` was being asked for too much, too soon. The list query at boot requested eighteen JSON fields including `statusCheckRollup` and `mergeStateStatus` — each one expanding internally into a per-PR roundtrip to the GitHub API for CI checks and merge state. On a busy repo with 100+ open PRs (think dendreo-class enterprise codebases), the full query returned `HTTP 502 Bad Gateway` from GitHub's GraphQL endpoint after thirty seconds, tripping GitWand's IPC timeout. The list now requests twelve cheap fields with a `--limit 10` first page, paginated lazily via an `IntersectionObserver` sentinel that fires the next ten-PR batch when you scroll near the bottom of the sidebar. Deduplication by PR number handles list shifts between fetches.

The Dashboard's "Open PRs" stat card used to fire a full `gh pr list` just to count the result array. It now uses a new lightweight `gh_pr_count` command that hits GitHub's GraphQL `totalCount` edge directly — a single sub-200ms call with no per-PR expansion. The PullRequest panel no longer auto-loads the list on mount; it only fires `gh pr list` when you actually click the PR tab. For multi-repo workspaces, `workspace_prs_all` got the same treatment — limit reduced from 100 to 10, heavy fields dropped — which matters disproportionately there because the per-PR roundtrip cost multiplies across every repo in the workspace.

Heavy field data (CI rollup, merge state, additions/deletions, review requests) is fetched lazily when you click into a PR's detail view, where it was always going to be displayed anyway. The sidebar's CI/merge badges are temporarily blank until you select a PR — a Phase 2 follow-up will introduce a batched `gh_pr_status_rollup` call to repopulate them without requiring a click.

---

## v2.8.4 — May 2026

### Quick Fixes batch — closing the ROADMAP backlog before v2.9

Eight chantiers identified post-v2.5 and prioritised before any new feature work, all shipped together in a single release.

**Two real bugs.** The global search palette was holding onto the branch list from the previous repo when you switched between tabs — the `useGitRepo` composable now watches the active folder path and invalidates `branches` and `log` whenever it changes. The PR sidebar was sometimes returning an empty list on repos that clearly had open PRs — root cause was a brittle atomic deserialization of `gh pr list --json` output that failed entirely if any single PR had a `null` author (deleted user, GitHub App bot). The parser was rewritten as a two-pass tolerant walk: structurally broken entries are skipped and logged to stderr, the rest of the list comes through. Three new Rust tests cover the regression.

**Six polish items.** The `+` dropdown in the tab strip now shows your pinned and recently-opened repos beneath the Open / Clone / Fork actions, with a clean separator and a vertical scroll if you've accumulated more than would fit — no more bouncing back to the home screen just to reopen something. Pushing while you have unpushed tags now opens a confirmation modal with three explicit choices (push with tags, push without, cancel) instead of silently committing to either behaviour — backed by a new `git_unpushed_tags` command that deterministically diffs your local tags against the remote. The Tags modal's action buttons were too small relative to the rest of the design system, now properly sized at 32 px height with consistent padding. The Rewind button in operation history had a transparent background that disappeared in light mode, now anchored to `--color-bg-secondary` which resolves cleanly across themes. The "Assigned to me" filter in the PR sidebar — visible since a prior release but with a few rough edges — was verified end-to-end and documented. And the red error banner that used to hijack the header on any unhandled error has been retired entirely, replaced by a Logs tab inside Settings that keeps a 500-entry FIFO buffer with timestamped, level-tagged entries — plus a discrete pill counter in the status bar that lights up when you have unread errors.

### Offline mode

A genuine feature, not a polish item. GitWand now detects when the network is unreachable and degrades gracefully instead of letting spinners hang forever. A new `useConnectivity` composable probes the active repo's remote with a two-second `reqwest` HEAD for HTTPS or a TCP `connect_timeout` for SSH/git/IPv6 URLs. The check runs every ~30 seconds via the existing repo-poller heartbeat (no new timer introduced — strict respect of the polling discipline established in v2.8.2). Both `navigator.online`/`offline` browser events and the probe result feed into a single `isOffline` ref. When you're offline, the "Offline" pill appears in the header, the sync button and all network actions disable themselves, and any guarded operation (push, pull, fetch, clone, fork, every `gh` call) short-circuits with a toast before reaching the IPC layer — so no spinner is ever started on a network call you couldn't complete. Eight tests cover probe flip, log transitions, no-repo and no-remote paths, and guard behaviour. Eleven Rust unit tests cover URL parsing across HTTPS, SSH, SCP-form (`git@host:owner/repo`), `git://`, and IPv6 brackets.

---

## v2.8.3 — May 2026

### LLM fallback tie-in — closing the v2.5 chantier across consumers

`@gitwand/core@2.5.0` shipped the `llm_proposed` pattern and `LlmEndpoint` injection back in April, but until this release the feature was effectively dead code: no consumer (desktop, CLI, MCP) was wired to inject an endpoint, so the pattern never matched. v2.8.3 wires it through every surface and validates the end-to-end pipeline.

**Desktop.** A new "AI fallback" section in the Settings panel — toggle, provider picker covering Claude, Claude Code CLI, Codex CLI, OpenAI-compatible endpoints, Ollama, and a self-hosted MCP target — with sliders for the post-merge validation threshold (50-100), the context lines window (10-200), and the validation mode. Choices persist to `.gitwandrc.llmFallback` via a new three-layer `write_gitwandrc` command. When the toggle is on, `useGitWand` reads the config on file open and injects an `LlmEndpoint` into `resolveAsync` that bridges to the existing AI provider stack via `useAIProvider.toLlmEndpoint()`. A new `LlmTracePanel` Vue component renders the audit trail (model, validation score with red/amber/green bucket, latency, prompt hash with click-to-copy, raw response truncated to 2 KB) above any conflict hunk where the resolution came from the LLM, with per-hunk Accept / Reject buttons that downgrade to manual resolution on reject.

**CLI.** Three new flags on `gitwand resolve`: `--llm-fallback`, `--llm-provider {claude,openai,ollama}`, and `--llm-model`. The CLI switches from `resolve()` to `resolveAsync()` and builds a Node-side endpoint using the native `fetch` available in Node 20+ — zero new dependencies, no SDK, no `node-fetch` shim. Claude reads `ANTHROPIC_API_KEY`, OpenAI reads `OPENAI_API_KEY`, Ollama hits `${OLLAMA_URL || http://localhost:11434}/api/chat`. A stderr warning fires at startup ("LLM fallback enabled — your code will be sent to …") so nothing is silent. The `--json` machine-readable output includes a per-resolution `llmTrace` block when the LLM was invoked. Backwards-compatible: without the flag, the CLI behaves exactly as before.

**MCP.** A new `gitwand_resolve_hunk` tool exposed by `@gitwand/mcp`. This is the inversion of the CLI flow — instead of GitWand calling a remote LLM, the connected agent (Claude Code, Cursor, Windsurf) *is* the LLM and resolves the hunk inside its own tool-call loop. Pure prompt builder, zero `fetch`, zero API key.

**Validation.** A new fifteen-fixture ConGra-mini benchmark covers conflicts across TypeScript, Python, Go, Rust, JSON, and Markdown at three difficulty tiers. With a deterministic mock endpoint, all fifteen fixtures resolve through `llm_proposed` with a validation score of 100 — the v2.5 critical "≥80% resolution" threshold is met decisively. Four desktop integration scenarios cover the happy path, validation-failure rejection, disabled fallback, and missing-provider behaviour. 901 core tests, 76 desktop tests, and 13 new CLI tests — all green.

**Docs.** Two new pages in the documentation: a how-to guide covering why opt-in matters, how to enable across the three surfaces, supported providers, validation policy, audit trail, revocation flow, and an FAQ on confidentiality and cost (roughly 0.015 USD per hunk on Claude Sonnet). And a release-day blog post on the state of LLM-assisted merge resolution (ConGra, Project Harmony) and where GitWand fits — the LLM is positioned as a last-resort safety net, gated by validation, never as the primary resolver.

---

## v2.8.2 — May 2026

### Performance hardening

A fluidity regression had crept in between v2.6 and v2.8 — the app felt sluggish even when nothing was happening. v2.8.2 is a single-purpose release that fixes it. Around thirty individual tasks were delivered across six layers of the app: the Vue frontend, the polling layer, the Rust backend, the bundle, the measurement tooling, and the code structure itself. No new features, no API surface change — just a faster, lighter, more predictable GitWand.

**A lighter cold start.** Twenty panels and modals that you only see once in a while — Settings, Stash, the merge editor, the rebase editor, the split-commit modal, Branch rename / delete, PR Review, PR Create, the Tags panel, Hooks, Worktrees, Submodules, Agent Sessions, Launchpad, Workspaces — are no longer parsed at launch. They load in the background the first time you open them, then stay cached. Same for seventeen of the rarer programming languages the syntax highlighter supports: Rust, Go, Python, Java, SQL, PHP, C, C++ and friends are now fetched only when you open a file in that language. The combined effect is a noticeably faster open, especially on cold disk cache or slower machines. The README badges on the Dashboard (CI status, npm version, license) also stopped blocking the rest of the page — they decode in the background while you can already read the README text underneath.

**Less work per render.** The diff viewer was doing a fair amount of redundant work. Word-level highlighting (the green/red boxes inside an added/deleted line) was being computed twice — once for side-by-side mode and once for inline mode, even though you only ever see one mode at a time. Now both views share a single computation. Syntax highlighting was being re-run from scratch on every reactivity tick; a two-layer cache (one per language token, one per fully-sanitised line) keeps the result around so re-renders are essentially free. The commit graph compares its props deeply and only re-renders the visible portion of the canvas. The search palette debounces the input by 150 ms so typing quickly no longer triggers a storm of recalculations.

**Polling discipline.** The previous code ran three independent timers — one for status, one for fetch, one to detect an in-progress rebase. They were unconditional and ran whether you were looking at the window or not. All three are now consolidated into a single timer with named callbacks, paused automatically when the window is in the background, and resumed when you bring GitWand back to focus. The rebase-detection timer is the most important fix: it was checking every three seconds whether a rebase was in progress, even when none was. It now only runs while a rebase is actually happening, which removes the constant background work that was the root cause of the v2.6 → v2.8 fluidity drop.

**A faster `git status`.** The hottest IPC call in the app — `git_status`, fired every two seconds while you have a repo open — now runs in-process via libgit2 instead of forking a `git` subprocess. The Rust backend opens the repo, computes ahead/behind, and walks the index and worktree directly in memory. The previous CLI implementation is kept as a fallback for edge cases (partial clones, exotic configs) so robustness is unchanged. On a deterministic test fixture, the probe goes from 41 ms to 32 ms; inside the running app, where the fork-exec overhead disappears entirely, the real-world gain is closer to 2-3×.

**Multi-repo workspaces run in parallel.** The six `workspace_*_all` aggregates — Status all, Fetch all, Pull all, WIP all, PRs all, Issues all — used to walk repositories one at a time. They now use Rust's `rayon` work-stealing pool, so N repositories run as N tasks in parallel, bounded by your CPU's core count. The bigger your workspace, the more visible the win: a workspace of ten repos benefits at least an order of magnitude more than a workspace of two.

**A 5 MB defensive cap on per-file diffs.** A pathological case (a 50 MB minified JSON, a generated SQL dump) used to send tens of megabytes of diff text over IPC and freeze the renderer parsing them. The backend now slices output at 5 MB per file, always at the last newline so a hunk header is never split mid-line, and exposes a `truncated_from_bytes` field the frontend can use to display a notice.

**A safety net on IPC calls.** Every `tauriInvoke()` call now carries a 30-second timeout by default, with two presets for the genuine exceptions: 5 minutes for network operations (`git push / pull / fetch / clone`) and unlimited for AI prompts (which can legitimately take minutes). If a backend command hangs, the frontend gets a clean error instead of a spinner spinning forever.

**A rewritten backend layout.** The Rust file `lib.rs` used to be a 3 254-line monolith holding 60+ Tauri commands. It has been split into one module per domain — `commands/ai.rs`, `commands/files.rs`, `commands/gh.rs`, `commands/ops.rs`, `commands/read.rs`, `commands/workspace.rs`, plus shared helpers in `git/cmd.rs`, `git/libgit2.rs`, `git/parse.rs`, and structs in `types.rs`. `lib.rs` is now 670 lines: the Tauri bootstrap, the `invoke_handler!` map, and the parity wrappers consumed by the Rust ↔ Node test harness. The IPC surface is unchanged — every Tauri command name is identical, every API call from the Vue side still works without modification. This makes future contributions, debugging, and onboarding dramatically easier without a single user-visible behaviour change.

**Bench suite and bundle budget in CI.** A new benchmark script (`apps/desktop/perf/bench.mjs`) measures CLI versus libgit2 on a deterministic fixture and reports the delta in a "vs CLI" column. A bundle-size budget runs on every PR and breaks the build if the initial JavaScript exceeds the configured ceiling. Two regression nets so the gains shipped today don't quietly erode tomorrow.

**Two fixes along the way.** The Windows terminal-flash issue that v2.8.1 had fixed reappeared briefly during the backend refactor — the `CommandExt` trait import got lost in a module split, silently turning `CREATE_NO_WINDOW` into a no-op. Re-imported and verified. And the Settings panel was running a small AI prompt at every open to verify Claude / Codex authentication, which was wasteful and surprising (each open could cost you API tokens). Authentication is now detected once at process level and only re-validated when you actively use the provider.

Performance is a feature you only notice when it's broken. v2.8.2 makes sure you stop noticing.

## v2.8.1 — May 2026

Patch release addressing regressions reported after v2.8.0.

**Windows — CMD console flash.** Every Git command, `gh` CLI call, and external tool spawn was opening a visible black CMD window on Windows. All child processes now carry the `CREATE_NO_WINDOW` flag so they run fully silent. The only intentional exception is the `claude login` interactive flow, which needs a visible terminal to complete OAuth.

**Auto-updater stuck on "Installation…".** On macOS, Gatekeeper holds the newly-written binary for signature verification before allowing execution. If `relaunch()` was called too soon it threw "operation not permitted", leaving the update modal frozen on the spinner forever. A 3-second post-download delay is now applied on macOS only — on Windows the NSIS installer handles process restart itself, so no delay is needed. Any remaining `relaunch()` failure is caught and surfaced as a readable error with a manual-reopen instruction instead of silently hanging.

**Pull requests not loading when GitWand is opened from the Dock or Finder (macOS).** Apps launched outside a terminal inherit a minimal `PATH` that does not include Homebrew (`/opt/homebrew/bin`, `/usr/local/bin`). The `gh` CLI — required for the PR panel — lives there and was therefore invisible to GitWand. All child-process spawns now extend `PATH` with the four common Homebrew and MacPorts prefixes on macOS automatically.

**CI release — intermittent asset upload failure.** GitHub's Releases API occasionally returns a 500 error when several platform builds upload assets in parallel. A verification step now runs after each build, detects any missing asset, and re-uploads it with up to three retries.

## v2.8.0 — May 2026

### Agent Sessions View + Scheduled AI tasks

GitWand now sees the AI agents working on your repos — and can act on your behalf while you sleep.

**Agent Sessions View** answers the question "what is my AI agent actually doing right now?" A new panel in the sidebar detects running Claude Code, Cursor, and Windsurf processes by examining their working directories, cross-referenced against your repo's worktrees. Each card shows the tool, branch, ahead/behind/modified status, and whether the session is currently live (animated pulse indicator). One click opens the worktree in a GitWand tab so you can watch the diff evolve in real time, or launch a fresh Claude Code session on any worktree directly from GitWand.

**Scheduled AI tasks** is a lightweight automation layer with no daemon, no cloud, and no configuration files — four opt-in tasks that integrate cleanly with the Git events you already work with:

- **Auto-resolve on conflict** fires the moment a `MERGE_HEAD` appears, runs the conflict resolver automatically, and logs the result.
- **Nightly pull + rebase** runs `git pull --rebase` at the hour and minute you choose — once per day, skipped if you're offline.
- **Release notes on tag** triggers when you push a `v*` tag and generates a CHANGELOG entry via the AI provider already configured in Settings.
- **AI commit batch** watches for staged files as you switch away from the app or close it, and surfaces an AI commit message suggestion so it's ready when you return.

All tasks have a toggle, show their last-run timestamp, and log every action to the Logs tab. AI-dependent tasks disable themselves gracefully when AI is turned off.

### Website refresh

The homepage has been redesigned from the ground up. The flat 20-card feature wall is gone; in its place:

A **live terminal demo** in the hero replaces the static screenshot — watch `gitwand resolve` classify and auto-resolve 12 conflicted files in real time, with a ↻ Replay button to run it again. Right after the hero, a **conflict before/after block** shows the exact transformation — one side tries `'dark'`, the other reads from localStorage, GitWand picks the right answer in a single line.

A **10-pattern grid** dedicates a card to each resolution pattern, with its name in monospace, a colour-coded confidence badge (certain / high / medium / low), a plain-English description, and an ⚡ Auto-resolved or ○ Review needed indicator. Below that, **tabbed features** organise 20 cards into four navigable tabs: Core Git, AI, Integrations, and New in v2.8 — so you can find what matters without scrolling past a wall of equal-weight items.

The page closes with a **benchmarks section** that leads with numbers, not adjectives: 249k ops/sec on a single conflict, 40k on five, 4.5k on fifty, ~8 MB binary (vs ~150 MB Electron), 322 tests all passing, and 0 hallucinations — fully deterministic resolution.

## v2.7.0 — May 2026

### Workspaces, Hooks manager, and Worktree first-class

Three pillars that together make GitWand the command center for multi-repo engineering workflows.

**Workspaces** bring the multi-repo dashboard you've always wanted — without any cloud, account, or proprietary sync. Drop a `.gitwand-workspace.json` in a directory (commitable if you like), group your repos by project or squad, and get a single view of every repo's branch, ahead/behind count, and modified file count. Fetch all, pull all, or open all in tabs in one click. The foundation v2.9's Launchpad will build on.

**Hooks manager** makes `.git/hooks` visible and controllable. The new Hooks tab in Settings lists every hook in the repo, lets you toggle it on/off with a switch (using the `.disabled` suffix convention understood by tools like Husky), create new hooks from a dropdown of all 18 standard Git hook names, and delete them with confirmation. The same 3-layer pattern (Rust command → dev-server endpoint → typed TS wrapper) used for all GitWand backend features.

**Worktree first-class** finishes what v1.6 started. Hit ⌘⇧N from anywhere, type a task name, and GitWand creates the worktree (path auto-derived as a sibling of the main worktree), creates the branch (`task/<name>` by default), and opens the worktree in a new tab — one gesture, no terminal. Each worktree row in the manager now shows live status pills (↑ ahead, ↓ behind, ~ modified, ✓ clean). And a new Cleanup panel surfaces non-main worktrees with nothing left to push, so you can select and delete merged branches in bulk.

---

## v2.6.0 — May 2026

### Refactoring-aware merge

The conflict resolver has a new trick: it now understands that two branches can make incompatible changes to a file not because they edited the same lines with conflicting intent, but simply because one branch renamed a variable while the other added new uses of the old name. These are the conflicts that look scary but aren't — and they've been invisible to every merge algorithm until now.

`@gitwand/core@2.6.0` introduces a four-phase pipeline for this. When a hunk resists all the standard patterns, the refactoring detector kicks in. It tokenises the base, ours, and theirs versions, identifies tokens that disappeared from one side and appeared on the other, and confirms via a full bijective substitution check that the token sequence maps cleanly. It handles three refactoring kinds: local variable / parameter renames (scoped to the enclosing function), top-level function and class renames (applied globally), and method moves between classes. Once the refactoring is confirmed, both branches are inverted back to the base nomenclature, merged with the standard 3-way engine (which now operates on code that agrees on all names), and the refactoring is replayed forward on the result. The whole pipeline runs inside a try/catch — if anything is uncertain, it degrades to `complex` without touching the conflict.

The feature is opt-in. Set `refactoringAware: { enabled: true }` in your `GitWandOptions` or `.gitwandrc`. With it disabled (the default), the code path is completely silent and adds zero overhead.

A technical note on a non-obvious edge case this release also fixes: when two parameters are renamed simultaneously in the same commit (`a` → `left`, `b` → `right`), both appear with the same occurrence count, which the original bijective algorithm misclassified as ambiguous. The fix uses permutation search over same-count candidate groups and validates each assignment against the full token sequence — correct result, negligible cost at the scales these hunks actually appear.

---

## v2.5.1 — May 2026

### PR filter — finally working end-to-end

The "Assignées" and "Reviews" filter buttons in the PR sidebar were silently showing all PRs regardless of the selection. Three separate bugs compounded to produce this failure. First, `ghCurrentUser()` was fetching from `/api/gh-current-user` (pointing at Vite's dev server on port 5173, which served back `index.html`), so JSON parsing threw `Unexpected token '<'` and the identity resolved to `null`. Second, the old error handler was `.catch(() => {})` — which swallowed the failure completely and showed all PRs as if the filter were off. Third, busy repos like Dendreo have more than 50 open PRs, and the `--limit 50` cap in the Rust backend silently dropped older ones; PR #9023 (assigned to Laurent) never appeared in any list. All three are fixed: the URL now carries the `${DEV_SERVER}` prefix used by every other endpoint; the error lands in a visible `currentUserError` ref with a Retry button in the UI; and the limit is raised to 300 in Rust and paginated 3 × 100 in the dev-server.

### Offline mode

A new `useNetworkStatus()` composable wires the browser's `online` / `offline` events to an `isOffline` ref that propagates through the app. When offline, `SyncSplitButton` disables all remote actions (push, pull, fetch, merge remote) and shows a tooltip explaining why. The app header shows an "Offline" pill. No more mystery failures when the laptop is on a train.

### Error log replaces the blocking banner

The red error banner that blocked the header whenever the app encountered an unhandled error is gone. In its place: a slim, non-blocking toast with a "View logs" link, a discrete red dot on the settings button to signal unread entries, and a dedicated Logs tab in Settings that shows a timestamped, reverse-chronological list (max 200 entries) with a Clear button. Errors are persisted to `localStorage` so they survive a reload.

---

## v2.5.0 — April 2026

### LLM fallback for complex conflicts

The core engine gets its biggest new capability since tree-sitter structural merge: a generative model fallback for the hunks that the deterministic patterns can't touch. When `llmFallback.enabled: true` is set in `GitWandOptions`, every hunk classified as `complex` by the pattern engine is routed to a model endpoint you supply — any API that accepts a prompt string and returns a string. The resolver constructs a context-aware prompt (configurable window of surrounding lines), calls the model, validates the output through the parse-tree and post-merge scoring pipeline, and accepts the resolution if its score clears the `minPostMergeScore` threshold. Below threshold, it falls back cleanly to `complex` and surfaces the hunk for manual review.

The new `llm_proposed` ConflictType appears in decision traces whenever a model resolution was accepted. The full audit trail — model name, latency, prompt hash, truncated raw response, validation score, accepted/rejected — is recorded in `LlmTrace` and attached to the hunk's `DecisionTrace`, so you can see exactly what happened and reproduce it.

The synchronous `resolve()` continues to work exactly as before — it never calls the model. The LLM path is only active in `resolveAsync()`, so the performance characteristics of the standard pipeline are unchanged.

`@gitwand/mcp` gains a `resolve_hunk` tool that exposes this full pipeline to any MCP client. Pass `ours`, `theirs`, and optionally `base`, and get back `type`, `confidence`, `resolution`, `explanation`, and `llmTrace` when a model was involved. Ten new corpus fixtures (F36–F45) cover the v2.5 surface.

### Desktop polish

Recent and pinned repositories now appear on the empty state and in the repo-switcher dropdown — no more hunting for a path you just had open. Push confirmation detects unpushed local tags and offers to include them. Two visual fixes: the Tags modal buttons were too small (now `size="md"` to match the rest of the app), and the Rewind button had a transparent background in Light mode (now uses `opacity: 0.12` on the danger color). The Worktree and Submodule panels have been migrated to `BaseModal` for visual consistency with every other overlay in the app.

---

## v2.4.1 — April 2026

### Semantic validation lands in core

The headline change is invisible from the merge editor: GitWand's resolver now refuses to ship a resolution that breaks the file's parse tree. Every candidate fix is fed through tree-sitter for the file's language, and resolutions that produce parse errors are either retried with another pattern or surfaced as manual conflicts. A new `postMergeRisk` dimension on `ConfidenceScore` (weight −0.20) retroactively demotes any resolution whose output doesn't parse cleanly — so the score you see in the trace is the score *after* validation.

Validation now ships in three tiers. `off` skips the parse-tree pass entirely — useful for raw-throughput batch resolves. `balanced` is the new default (renamed from `standard`) and runs the parse-tree check. `strict`, opt-in via `.gitwandrc`, layers `tsc --noEmit` and `eslint` on top through the new `adapters/strict-node.ts`. External-tool errors come back as a typed `ExternalValidationResult { tool, errors, passed }` instead of the previous loose `strictErrors` shape, so consumers can render per-tool diagnostics rather than concatenating strings.

The async resolver got the same treatment: `resolveAsync()` now populates `externalValidation` on every return path, regardless of which tier ran. Five new corpus fixtures (F31–F35) cover the v2.4 surface, and two new test suites (`v2-core-scenarios.test.ts` and `validation-parse-tree.test.ts`, 1,100 lines together) hold the line at **841/841 passing**.

This closes the v2.4 entry on the CORE-V2-ROADMAP (since folded into `ROADMAP.md`). The expected impact, per the roadmap target, is a roughly 50 % drop in parse-tree-broken false positives.

### In-app Help Panel

A new Help button in the header — mirrored in the macOS menu bar — opens a multilingual overlay covering Getting Started, Conflicts, Shortcuts, Workflow, AI features, and an FAQ. Press `Esc` to dismiss. Translated across all five locales.

### Agent discovery surfaces on the website

`gitwand.app` now publishes the surfaces AI tooling looks for: an MCP server card, Agent Skills entries, an RFC 8288 `api-catalog` link, WebMCP browser-tool declarations, and explicit AI usage signals in `robots.txt`. The result is that an agent visiting the site can find `@gitwand/mcp` and its install path on its own — no human in the loop. The `server-card.json` is wired into `bump-version.sh`, so the version stays aligned with every release.

### Fixes

The post-merge "Delete «branch»" button was offering to delete `master`, `main`, or `develop` if you'd just merged them — now those mainline names are filtered out, and only feature/PR branches are eligible for cleanup.

The Histogram-diff opt-out flag was reading `import.meta.env.GITWAND_DIFF`, which isn't typed on `ImportMeta` without Vite types — `tsc --build` was breaking in CI. Replaced with a `typeof process`-guarded `process.env` lookup that works under Node.js without breaking browser/Tauri.

`@gitwand/cli` and `@gitwand/mcp` were stuck at 2.3.0 because `bump-version.sh` deliberately skips packages whose version drifts from `@gitwand/core`. The resync brings them to 2.4.1 alongside core, and the publish workflow's `[ version == tag ]` precondition now passes. `server.json`, `server.ts`, and `server-card.json` are aligned in the same commit.

---

## v2.3.0 — April 2026

The umbrella tag for three back-to-back `@gitwand/core` releases — v2.1, v2.2, v2.3 — that take the resolver from "good with text diff" to "good with the structure of the file." Plus cherry-pick from the log with full conflict-resolution flow, and a hardened auto-update manifest publish in CI.

### `@gitwand/core@2.1.0` — Histogram diff

The underlying diff routine now uses **Histogram diff** (rare-anchor splitting with forward/backward extension, JGit-style), replacing the pure DP / Hirschberg backend that shipped through 2.0.x. The new alignment is more stable on real source code, which directly lifts the success rate of `non_overlapping` and `insertion_at_boundary` patterns — corpus fixtures that previously fell into `complex` are now auto-resolved end-to-end.

The change is opaque to consumers: `lcs(a, b)`, `computeDiff(base, branch)`, and `mergeNonOverlapping(base, ours, theirs)` keep their public signatures. Set `GITWAND_DIFF=lcs` at call time to roll back to the legacy backend (debug, reproducibility, perf comparison). On runtimes without `process.env`, Histogram is always used.

A primitive `detectBlockMove(base, ours, theirs)` (Rabin-Karp rolling hash with token-diversity and literal anti-collision filters) ships alongside it — no scoring impact in 2.1, but it's the foundation for the v2.6 refactoring-aware merge. `ConfidenceScore.dimensions` gains an optional `algorithmStability` field reserved for the same purpose; default 0 keeps numeric output identical to v1.4 for all existing patterns.

### `@gitwand/core@2.2.0` — Format profile registry & JSON Patch

The JSON and YAML resolvers gain a registry of **format profiles** that annotate JSON Pointer paths with a merge strategy. The result is that two long-standing functional gaps disappear:

- **JSON arrays** at `/dependencies`, `/scripts`, `/keywords`, `/files`, etc. now merge semantically (set-by-identity or merge-keys) instead of bailing out on `Array.isArray`.
- **YAML sequences** in `helm/values.yaml` and Kubernetes manifests (containers, volumes, env vars, ports) merge by `name` (or `port` / `host` per resource) instead of failing on a single divergent line.

Five built-in profiles ship in 2.2: `package.json`, `tsconfig.json` (and `tsconfig.<variant>.json`), `composer.json`, `helm/values.yaml`, and a generic `kubernetes` profile that matches manifests under `k8s/`, `kubernetes/`, `manifests/`, or with conventional basenames. `registerFormatProfile(profile)` registers a custom profile and returns an unregister function for clean teardown in tests.

Under the hood, this version also ships a minimal in-house **RFC 6902 (JSON Patch)** implementation: `diffJson(base, target)` produces an op sequence (`add` / `remove` / `replace`), `applyJsonPatch(doc, ops)` applies it immutably, and `mergeJsonPatches(ours, theirs)` returns the concat when paths are disjoint or `null` plus a list of conflicting paths otherwise. The round-trip property `applyJsonPatch(base, diffJson(base, x)) ≡ x` is verified on 100 random JSON inputs. `move` and `copy` are deliberately not supported — express them via `add` + `remove`.

A new `GitWandOptions.disableFormatProfiles?: boolean` (default `false`) reverts the JSON and YAML resolvers to their v2.1 behaviour, useful when a third-party profile causes unexpected silent deletions, or for A/B comparison on a specific repo.

### `@gitwand/core@2.3.0` — Tree-sitter structural merge

The big one. GitWand now does an **AST-based first pass** for TypeScript, TSX, JavaScript, JSX, Python, Go, and Rust files: parse `base` / `ours` / `theirs` with `web-tree-sitter`, pair top-level entities (functions, classes, methods, top-level statements) by canonical signature, and merge entity-by-entity — the same approach as Mergiraf and Weave. When the structural pass yields `null`, the existing hunk-based engine takes over, so there's no loss of coverage on cases the structural merge can't handle.

Three things make this stay browser-compatible. `web-tree-sitter` is an *optional* peer dependency (`>=0.20.0`) — consumers who don't need structural merge don't pay for the WASM. Grammars come from `tree-sitter-wasms` and load lazily, behind a loader that supports both v0.20 and v0.26 API shapes. And the loader uses three environment adapters (`structural/parsers/adapters/{node,browser,tauri}.ts`) so the package keeps zero static Node.js imports; the Node-specific path is dynamic and guarded.

The async entry point `resolveAsync()` runs the structural pass and falls back to `resolve()` when needed. The synchronous `resolve()` keeps its v2.2 contract for callers that don't want to wait on WASM init.

### Cherry-pick from the log, with conflict resolution

The right-click *Cherry-pick* entry in the commit log used to call `git cherry-pick` and assume it succeeded. It now treats conflicts as a first-class state: `isCherryPicking` stays `true` while there are unresolved conflicts, the desktop switches to the changes view and selects the first conflicted file (mirroring `mergeBranch()`), and auto-fetch/poll pause for the duration. `cherryPickContinue()` handles multi-pass conflicts — it keeps the cherry-pick mode active until everything is resolved. The conflict banner button reads *Annuler le cherry-pick* or *Annuler le merge* depending on which operation is in flight. New i18n key `header.abortCherryPick` across all five locales.

### Polish

- Test regression: the CSS resolver's reason string explicitly skips the structural merge path. Stylesheets aren't AST-parseable in the way the structural dispatcher expects, so the test pins this contract.
- The release workflow's auto-update manifest publish gains a fallback endpoint and tighter retry semantics — a transient hiccup on the primary endpoint no longer fails the whole release.
- The README and website drop the macOS Gatekeeper workaround. The app has been Developer-ID-signed and notarized since v1.9.0, so the manual `xattr -d com.apple.quarantine` step is no longer needed.

### Fixes

A Rust panic in the diff line-counter — caused by removed-line counts going negative on an unsigned int — is fixed; the counter now uses signed integers.

The PR create form's base-branch detection used to fail because the branch list was still empty when the form opened. The form now waits for the list and uses the raw branch name instead of the display string, so candidate-base resolution works.

Untracked file diffs now render in the UI — the desktop falls back to parsing the diff output for files Git doesn't yet track.

The Vite alias points at `packages/core` source instead of the prebuilt dist, so a fresh clone runs the desktop dev server without an extra build step.

---

## v2.0.1 — April 2026

### A friendlier update prompt

The in-app update modal used to render the GitHub release notes as-is — a download table with platform/file rows and a raw "see the changelog" link. Useful for CI debugging, less so when you're being told a new GitWand is available. The modal now shows a sparkle, the version, a one-line teaser, and a link straight to this page anchored at the right heading. The release manifest still carries the technical body for future iterations, but the modal stops surfacing it.

---

## v2.0.0 — April 2026

### Native macOS menu bar

GitWand has a proper File / Edit / Repository / View / Window / Help menu bar on macOS. Open repositories, clone or fork, find in log, merge, open the integrated Git terminal, toggle the sidebar — all from the system menu, with labels translated across the five supported locales. The menu rebuilds on locale change and on repo open/close, so repository-only items grey out when nothing is loaded.

### Clone & Fork from the UI

Three entry points for getting a repo without leaving the app: secondary buttons under the empty state, a `+` dropdown on the tab strip, and File menu items (`⌘⇧O` for Clone). Pick a parent folder, paste a Git URL, GitWand creates the subfolder named after the repo. Fork uses `gh repo fork --remote-name=upstream` so you get the right two-remote setup for upstream PRs out of the box — no terminal trip.

### Beta update channel

A new toggle in Settings → General opts you into the beta channel. Stable users keep the in-app one-click auto-install. Beta users get notified of pre-release builds and download from the GitHub release page manually — a deliberate split because the Tauri updater can't be retargeted at runtime, and we'd rather be honest about that than fake an auto-install path that doesn't exist.

### OpenAI Codex CLI provider

Pair GitWand with Codex the same way it pairs with Claude Code CLI. The app detects the `codex` binary, pings to check auth, then routes commit messages, branch-name suggestions, conflict resolution, PR descriptions, and the rest through `codex exec`. Works with your ChatGPT subscription via `codex login`, or with `OPENAI_API_KEY` — no extra setup, no API key entry in Settings.

### Dashboard contributors — full history, scrollable

Contributors on the Dashboard now reflect the entire HEAD history via `git shortlog -sne` instead of a windowed `git log -n 250` aggregation. The list scrolls horizontally with scroll-snap and a fourth card peeking in to cue the swipe — so you see every author who ever touched the repo, not just whoever committed last.

### Five menu accelerators long overdue

Small items that disproportionately reduce friction once they're wired:

- **`⌘F`** — focus the search input in the commit log (and switch to the log view first if you weren't already there).
- **`⌘⇧T`** — open the integrated Git terminal in an overlay.
- **`⌘⇧S`** — toggle the sidebar to reclaim horizontal space for the diff.
- **`⌘⇧U`** — open the undo / rewind popover (separate from `⌘Z`, which stays on text-undo so editing a commit message doesn't accidentally rewind a merge).
- **Repository → Merge…** — opens the merge picker directly from the menu.

Toggle Light/Dark Mode loses its `⌘⇧T` accelerator (now claimed by Open in Terminal per the v2 spec). Still in View, still on the header chip.

### Fixes

- `RepoTabStrip` `+` dropdown was clipped by the strip's `overflow-y: hidden` and silently invisible. The menu now teleports to `<body>` and positions itself via `getBoundingClientRect`.
- `BaseModal` primary / danger buttons used `opacity: 0.5` for the disabled state, which read as "still active" against saturated backgrounds in light mode. Disabled now flips to neutral background + muted text.
- Browser-mode `FolderPicker` opened *underneath* `CloneModal` and `ForkModal` because both layers used `z-index: 100`. The folder picker is bumped to `z-index: 200` — it always dominates the modal that triggered it.
- `codex exec` doesn't accept `--quiet` (we'd added it on a hopeful guess); removed from detection ping and prompt calls.

---

## v1.8.0 — April 2026

### Shared design chrome — BaseModal everywhere

Ten modals — `EditCommitOverlay`, `MergeSuccessModal`, `PrReviewModal`, `RebaseEditor`, `SettingsPanel`, `SplitCommitModal`, `StashManager`, `BranchRenameModal`, `BranchDeleteModal`, `SearchPalette` — all now share a single `BaseModal` wrapper that handles the backdrop, focus-trap, Esc-to-close, and footer layout in one place. Accessibility fixes apply everywhere at once; duplicated chrome is gone.

### AppHeader rebuilt as composable blocks

The 1654-line `AppHeader.vue` monolith is split into focused components: `SyncSplitButton`, `BranchSelector`, `BranchMenu`, `SearchTrigger + SearchPalette`, `RepoTabStrip`, and `HeaderLogo`. Each is typed, i18n'd across all 5 locales, and independently testable. The `⌘K` command palette surfaces branches, commits, and quick actions from anywhere in the app.

### Merge editor — line numbers and minimap

The merge editor gains per-line numbering on code and conflict panels, plus a right-side canvas minimap that highlights auto-resolvable vs manual conflicts. Click any region in the minimap to jump to that conflict — particularly useful across large merges with dozens of hunks.

### PR intelligence panel redesign

The intelligence panel replaces emoji section icons with accent-soft tiles, upgrades the scope grid to stat cards with a radial hover gradient, and unifies file/hotspot/AI flag rows with a `border-left` severity strip. The conflict summary became a success/danger banner. Loading states use a dot spinner; reduced-motion preferences disable all transforms and animations.

### Branch rename and delete modals

`BranchRenameModal` and `BranchDeleteModal` replace the inline `rename()` / `confirm()` flows. The delete modal includes a type-the-name guard for unmerged branches. Backed by a new `git_rename_branch` primitive with the full three-layer implementation (Rust + dev-server + TypeScript wrapper).

---

## v1.7.0 — April 2026

### Split commit by hunks

A new "Split this commit…" entry in the commit log's context menu opens a modal that lets you break a single commit into two by picking individual lines across files. Each file shows as a collapsible row with diff stats and a hunk count; expand it to pick which lines go into the first commit, with the rest flowing into the second automatically. Large commits (> 3 files) get an "Expand all / Collapse all" toolbar.

Split is also wired into interactive rebase: pick a commit, switch its action to `split`, and the rebase halts at that commit, opens the split modal with the commit preloaded, then resumes after you confirm. Splitting a merge commit is blocked at every entry point — doing so would silently drop the second parent and flatten history.

### Correct patch headers for file lifecycle events

Added and deleted files were causing `git apply --cached` to fail with "does not exist in index" when a split touched a file creation or deletion. The diff now carries `status` and `oldPath` from `git_show`, and `patchBuilder` emits the correct extended headers (`new file mode`, `deleted file mode`, `rename from/to`) to match.

### Fix: context-line detection in git_show parser

The final site that still used `!starts_with('\\')` to detect context lines — at line 1811 of the `git_show` parser — is now corrected to `starts_with(' ')`. Empty strings were misclassified as context lines, producing phantom context in splits touching empty-line boundaries.

---

## v1.6.3 — April 2026

### Worktree manager

Create, list, and remove Git worktrees from a dedicated overlay panel. Each worktree shows its branch, HEAD SHA, path, and status badges (main / locked / bare). "Open in tab" opens any worktree as a first-class repo tab, enabling parallel work on two branches without stashing or switching. Every non-current branch in the branch popover gains a one-click worktree shortcut (⧉ icon) for a two-click "open this branch without touching my working tree" flow.

### Submodule panel

A new "Submodules" header button lists all submodules declared in `.gitmodules` with live status badges (clean / modified / not initialized). "Init & Update all" runs `git submodule update --init --recursive`. "Open in tab" opens any initialized submodule as a standalone repo tab. An inline warning banner counts uninitialized submodules and doubles as a one-click init trigger.

### Auto-update infrastructure fixes

Several gaps in the auto-update setup that had been preventing `.sig` file generation and installer delivery on all platforms are resolved: `createUpdaterArtifacts: true` added to `tauri.conf.json`, permissions (`updater:default`, `process:default`, `process:allow-restart`) added to `capabilities/default.json`, the updater endpoint simplified to a static `latest.json`, and the release workflow corrected to use the cryptographically-signed manifest produced by `tauri-action` rather than a hand-crafted one with empty signature fields.

---

## v1.6.2 — April 2026

### Image diff viewer

Binary image files (PNG, JPG, WebP, GIF, SVG) now render in the commit diff with four comparison modes: side-by-side with dimension and size metadata, overlay with opacity control, blink alternating the two images to reveal pixel-level deltas, and a draggable reveal slider. A 20 MB per-side guardrail skips oversized images with an explicit notice. SVG files render as text, not raster. A new `read_file_at_revision(path, rev)` backend command fetches file bytes at any git revision, enabling comparisons across `HEAD^`, branches, stashes, and anything in between.

### Folder tree in commit diff

The file list in `CommitDiffViewer` gains a flat ↔ tree toggle. Tree mode shows an expandable folder tree with per-folder aggregates and a click-to-filter that narrows the list to a folder's descendants with a breadcrumb and clear button. The sidebar column is now resizable by dragging its left edge (180–600 px, double-click to reset, persisted in `localStorage`). Full keyboard navigation on the tree.

---

## v1.6.1 — April 2026

### MCP Registry — ownership verification fix

`@gitwand/mcp@1.6.0` was published without the `mcpName` field required by the MCP Registry for ownership verification, causing the initial submission to fail with HTTP 400. This patch adds `"mcpName": "io.github.devlint/gitwand"` to `packages/mcp/package.json` and re-publishes as `1.6.1`. The registry listing is now live at `registry.modelcontextprotocol.io`.

---

## v1.5.1 — April 2026

### Release build fix — tauri-bundler binary crash

The `parity_probe` test binary was declared as `[[bin]]` with `required-features`. The Tauri bundler auto-discovers every `[[bin]]` entry and tries to embed it as a sidecar regardless of whether the feature flag is enabled, which caused release builds to fail on every platform with "does not exist". The probe is moved to `[[example]]`, which the bundler ignores. Source moves from `src-tauri/src/bin/` to `src-tauri/examples/`.

### macOS permission dialogs — repeated prompts fixed

Opening the home directory was triggering a `.join(".git").exists()` probe on every child entry, hitting macOS TCC for `Documents`, `Desktop`, `Downloads`, `Pictures`, `Movies`, `Music`, and `Library` on each listing. A `MACOS_TCC_PROTECTED` guard now skips the `.git` probe for these well-known system folders — they're never git repos anyway.

### i18n sweep — composable error strings

The remaining hardcoded French error strings in the AI-powered composables (`useCommitMessage`, `useBranchName`, `useReleaseNotes`, and nine others) now route through the `errors.*` i18n namespace across all 5 locales.

---

## v1.5.0 — April 2026

### XSS hardening

All `v-html` usage now routes through a shared `useSafeHtml` / `useMarkdown` composable that sanitizes output with DOMPurify. README rendering, PR bodies, commit-message previews, and every other bit of user- or Git-authored markup is filtered through a conservative DOMPurify profile with a URI allow-list, `target="_blank" rel="noopener noreferrer"` hardening, and `javascript:` protocol blocking.

### English-first UI

The desktop app now defaults to English, with French as a secondary locale kept in sync. The locale registry's source of truth moves from `fr.ts` to `en.ts`. The Settings panel still lets you force either language; the OS locale is respected automatically.

### `.gitwandrc` — `generatedFiles` option

Users can now declare extra glob patterns in `.gitwandrc` (e.g., `"dist/**"`, `"**/*.generated.ts"`) that GitWand treats as generated when applying the `generated_file` resolver. Patterns are additive on top of the built-in list.

### Post-merge validation — YAML + TOML

The `validateMergedContent` contract is extended with format-specific parsers. Invalid YAML or TOML after a merge is surfaced as a `syntaxError` with a `YAML: …` / `TOML: …` prefix, matching the existing JSON behaviour.

### LCS memory — 35× reduction

The diff engine's LCS now runs a hybrid `Int32Array` DP under 4 million cells and switches to Hirschberg's divide-and-conquer above that threshold. Measured on 3000×3000 inputs: ~36 MB → ~1 MB. Tie-break behaviour is preserved so existing diffs are byte-identical.

### Parallel conflict loading

Conflicted files are now read in parallel (bounded concurrency) instead of serially in both the desktop app and the CLI. Throughput scales with file count on large merges.

---

## v1.4.0 — April 2026

### AI everywhere

Fourteen AI-powered features shipped across the v1.4 cycle: branch-name suggestion from staged diff or a description; PR title and description from the `currentBranch..base` diff; hunk-level critique in the PR review panel; natural-language conflict explanations in the merge editor; pre-merge risk summary; stash message from unstaged diff; semantic squash grouping in interactive rebase; AI-ranked Absorb target selection; natural-language commit search; blame context ("why did this line change?"); AI release notes generator; and rotating localised feature tips on the empty state.

### Conflict engine — pattern registry

The classification pipeline is rewritten around a prioritised pattern registry. Each pattern declares its `priority`, `requires` (diff3 / diff2 / both), `detect`, `confidence`, `explanation`, `passReason`, and `failReason`. Two new patterns are added: `reorder_only` (pure permutations, auto-resolved) and `insertion_at_boundary` (pure insertions on both sides with an intact base, auto-resolved). Confidence scoring is tuned with boosters, penalties, and stricter guarding on `complex`.

### Auto-update check

The app checks for new versions against the GitHub Releases feed on launch and shows a toast with a changelog link when a new version is available. The current version is visible in the footer / About section.

---

## v1.2.0 — April 2026

### Interactive rebase

Drag-and-drop reorder in the log, per-commit actions (squash, edit message, drop, fixup), multi-select squash with combined message, rebase onto branch from the UI, and in-flight conflict handling (continue / abort / skip).

### Absorb

Right-click any modified file to absorb it into an existing commit. GitWand finds the best candidate via `git blame`, or you can do a partial absorb by selecting specific hunks. Inspired by GitButler's absorb workflow.

### AI commit messages

A dropdown in the commit area analyses the staged diff and produces a summary and description. Provider-agnostic: Claude Code CLI, Claude API, OpenAI-compatible, and Ollama are all supported. Regenerate, shorten, expand, switch language — without leaving the commit panel.

### Universal Undo

An operation stack covering commit, merge, rebase, cherry-pick, stash, and discard. One-click undo via `git reset` / `git reflog`. The history panel lets you jump back to any prior state.

---

## v1.1.0 — April 2026

### MCP server

`@gitwand/mcp` ships with 5 tools (`gitwand_status`, `gitwand_resolve_conflicts`, `gitwand_preview_merge`, `gitwand_explain_hunk`, `gitwand_apply_resolution`) and 3 resources over stdio transport. Compatible with Claude Code, Claude Desktop, Cursor, and Windsurf. Includes `/resolve` and `/preview` slash commands for Claude Code.

### CLI — enriched JSON output

The CLI now emits confidence scores, decision traces, `pendingHunks` with ours/theirs/base, and post-merge validation results in `--json` mode.

### Partial resolution

The desktop app can now apply all automatically-resolvable hunks even when some hunks remain manual — you don't have to wait until everything is resolved before committing the safe ones.

---

## v1.0.0 — 2026

### Full desktop Git client + conflict engine

The first production release. The core engine covers 8 conflict patterns (same_change, one_side_change, delete_no_change, whitespace_only, non_overlapping, value_only_change, generated_file, complex), LCS 3-way merge, diff2 + diff3 format support, composite confidence scoring, configurable merge policies via `.gitwandrc`, and a full format-aware resolver suite (JSON/JSONC, Markdown, YAML, Vue SFC, CSS/SCSS, TS/JS imports, npm/yarn/pnpm lockfiles).

The desktop app ships a complete Git workflow: staging, commit, push/pull, branches, merge editor, advanced diff, history, DAG graph, file history, blame, time-travel diff, merge preview, cherry-pick, stash, amend, repo switcher, multi-tabs, terminal, PR workflow via `gh` CLI, inline code review, intelligence panel, AI suggestions (Claude / OpenAI / Ollama), i18n in FR and EN, and dark/light/system theme.

332 tests, a 20-fixture real-world corpus, and benchmarks at 249k ops/s on a single conflict. CI/CD runs on macOS universal, Linux, and Windows.

---

## v0.0.1 — April 2026

### First public build

The initial release proved out the core idea: a TypeScript conflict-resolution engine with 5 automatic patterns (same_change, one_side_change, delete_no_change, whitespace_only, non_overlapping), a CLI with `--ci / --json` structured output, a VS Code extension with inline diagnostics and CodeLens annotations, and a CI pipeline across Node 18, 20, and 22. 28 tests covering all patterns against real-world fixtures (package.json, Laravel routes, Vue SFC, CSS, .env files).
