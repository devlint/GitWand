---
title: "After a conflict goes wrong: undoing a merge or a rebase, at each stage"
description: "Which command undoes a conflicted merge or rebase depends on where you are: still in it, just after the merge commit, after the push, or after a finished rebase. What each one gives back, what it destroys, why an abort throws away hand-resolved conflicts, and what GitWand does and does not do at each stage. Every command checked against the Git documentation and run on a test repository."
date: 2026-12-22
head:
  - - meta
    - property: og:title
      content: "After a conflict goes wrong: undoing a merge or a rebase, at each stage"
  - - meta
    - property: og:description
      content: "--abort, --quit, reset --merge ORIG_HEAD, revert -m 1 and the branch reflog: what each gives back after a conflicted merge or rebase, what it destroys, and where GitWand's own undo falls short."
---

# After a conflict goes wrong: undoing a merge or a rebase, at each stage

A merge or a rebase stopped on conflicts, and something went wrong: you resolved half the files and want out, you committed a merge you regret, you pushed it, or you finished a rebase and the branch no longer builds. The right command is different in each case, and the wrong one either does nothing useful or destroys the work you wanted to keep.

This article is organised by **where you are**, not by command. It is not a general "undo anything in Git" guide: it only covers the moments after a conflicted merge or rebase. How the two operations produce conflicts in the first place is covered in [rebase or merge: which one gives you fewer conflicts?](/blog/rebase-vs-merge-conflicts).

Every behaviour below is quoted from the official Git documentation ([git-merge](https://git-scm.com/docs/git-merge), [git-rebase](https://git-scm.com/docs/git-rebase), [git-reset](https://git-scm.com/docs/git-reset), [git-revert](https://git-scm.com/docs/git-revert)) and was run on small test repositories with Git 2.34 and 2.54; the documentation quoted is the current one.

## The map

| Where you are | What still exists | Command | What it costs |
|---|---|---|---|
| Merge in progress | Pre-merge tip, your resolutions on disk | `git merge --abort` | Every resolution, staged or not |
| | | `git merge --quit` | Nothing on disk; the merge is forgotten |
| Rebase in progress | Original branch tip | `git rebase --abort` | Every resolution, in every commit already replayed |
| | | `git rebase --quit` | Nothing on disk; you are left on a detached `HEAD` |
| Merge committed, not pushed | `ORIG_HEAD`, first parent | `git reset --merge ORIG_HEAD` | The merge commit and anything staged; unstaged local edits survive |
| Merge pushed | The merge in shared history | `git revert -m 1 <merge>` | The next merge of that branch, unless you revert the revert |
| Rebase finished | Old tip in the branch reflog | `git reset --hard <branch>@{1}` | Uncommitted work, so check first |

## 1. During the merge or rebase

### `--abort`: back to the start, resolutions included

`git merge --abort` will "abort the current conflict resolution process, and try to reconstruct the pre-merge state". `git rebase --abort` will "reset HEAD to the original branch". `git cherry-pick --abort` and `git revert --abort` do the same for their operations.

What these commands do not say in so many words: everything you resolved is gone. On the test repository, I resolved the conflict by hand to `timeout = 25`, staged it, and ran `git merge --abort`. The file went back to `timeout = 20`, the pre-merge version. The same thing happens with an unstaged resolution.

For a rebase, the loss is larger. `git rebase --abort` returns to the original tip, so the resolutions from commits that were already replayed and committed during this rebase are thrown away too, not only the ones for the current stop.

### Why an abort destroys hand resolution

A resolution in progress lives in exactly two places: the working tree and the index. Neither is history. No commit records it, and the reflog records where refs pointed, not what your files contained. An abort is a reset of the index and working tree to the pre-operation commit (the git-merge page says `git merge --abort` "is equivalent to `git reset --merge` when `MERGE_HEAD` is present"), so it overwrites both places at once.

There is one narrow exception. `git add` writes the file's content into the object database, so a resolution you had **staged** survives as an unreachable object until garbage collection. After the abort above, `git fsck --lost-found` listed a dangling blob, and `.git/lost-found/other/` contained `timeout = 25 # hand resolved`. You get the content without its file name, one blob per staged file. An unstaged resolution leaves nothing behind.

The git-merge page adds a second warning about work that was there before the merge started: "if there were uncommitted changes when the merge started (and especially if those changes were further modified after the merge was started), `git merge --abort` will in some cases be unable to reconstruct the original (pre-merge) changes." Commit or stash before merging, and the abort only has to deal with the merge.

### Saving resolutions before you abort

If you want out but expect to redo the same merge later, you can keep the decisions. With `rerere.enabled` set to `true`, running `git rerere` by hand records the current resolution of each conflicted file, even though nothing was committed:

```bash
git config rerere.enabled true   # ideally before the merge, see below
# ... resolve some files ...
git rerere                       # "Recorded resolution for 'conf'."
git merge --abort
```

On the test repository, the next `git merge feat` printed "Resolved 'conf' using previous resolution." and wrote `timeout = 25`. The file is still reported as conflicted until you `git add` it (or set `rerere.autoUpdate`), which is a good thing: you get to look before accepting. rerere needs to see the conflict before you resolve it, because it records the conflicted version (the preimage) first and your resolution second. With the setting on, the merge does that for you. If you turn it on in the middle of a merge, run `git rerere` once while the markers are still in the file; on a file you have already resolved, it is too late and nothing is recorded.

Without rerere, the plain fallback is to copy the resolved files somewhere outside the repository before aborting.

### `--quit`: forget the operation, keep everything on disk

`--quit` is the opposite trade. For a merge, it will "forget about the current merge in progress. Leave the index and the working tree as-is." For a rebase, it will "abort the rebase operation but `HEAD` is not reset back to the original branch. The index and working tree are also left unchanged as a result."

What that leaves you with, tested:

- **After `git merge --quit`**, `MERGE_HEAD` is gone, so your next commit will be an ordinary commit with one parent, not a merge. But the index still holds the conflict: `git status` showed `UU conf` and `git ls-files -u` still listed stages 1, 2 and 3. You are out of the merge, not out of the conflict.
- **After `git rebase --quit`**, `HEAD` stays detached wherever the rebase had stopped, and the branch itself still points to its original tip (the rebase only moves the branch at the very end).

`--quit` is the right tool when you want to keep the files as they are and leave the operation's bookkeeping behind, for example to turn a half-finished merge into a normal commit that you will describe yourself. It is the wrong tool if you expect it to clean anything up.

## 2. Just after the merge commit, before pushing

The merge is committed and you regret the resolution. As long as nobody else has it, you can make it never have happened.

Git leaves the previous tip in `ORIG_HEAD`. The git-reset page says it in its own examples: "'pull' or 'merge' always leaves the original tip of the current branch in `ORIG_HEAD`." Two ways to go back to it:

```bash
git reset --hard ORIG_HEAD    # also discards every uncommitted change
git reset --merge ORIG_HEAD   # keeps unstaged changes in files the merge did not touch
```

The reset page's example for `--merge` is exactly this case: "Running `git reset --hard ORIG_HEAD` will let you go back to where you were, but it will discard your local changes, which you do not want. `git reset --merge` keeps your local changes." On the test repository, with an unstaged edit to an unrelated file, `git reset --merge ORIG_HEAD` removed the merge commit, restored the pre-merge `conf`, and left the edit in place. If a file the merge changed also has unstaged edits, `--merge` refuses rather than overwriting them.

Three cautions:

- **`--merge` only spares unstaged changes.** Whatever you have staged since the merge is discarded without a word: on the test repository, a new file that had only been `git add`ed was gone. Unstage or commit it first.
- **`ORIG_HEAD` is overwritten by later commands** that move `HEAD` a long way, `git reset` among them (the git-rebase page names it). If you did anything after the merge, check `git log -1 ORIG_HEAD` before trusting it.
- **If the merge commit is still the tip**, its first parent is the pre-merge tip by construction, so `git reset --merge HEAD^1` does the same job without depending on `ORIG_HEAD`.

Undoing a merge commit you never pushed costs nothing else: the branch you merged is untouched and can be merged again later, conflicts and all.

## 3. After the merge was pushed

Once others may have the merge, rewriting history is no longer an option you get to take alone. The answer is a new commit that undoes it:

```bash
git revert -m 1 <merge-commit>
```

`-m` picks the parent that counts as the mainline: "This option specifies the parent number (starting from 1) of the mainline and allows revert to reverse the change relative to the specified parent." Parent 1 is the branch you were on when you merged, which is almost always what you want to return to.

The consequence comes later, and it surprises people. The git-revert page is explicit: "Reverting a merge commit declares that you will never want the tree changes brought in by the merge. As a result, later merges will only bring in tree changes introduced by commits that are not ancestors of the previously reverted merge."

On the test repository: I merged `feat` (which changes `timeout` to 30, resolved to 25), reverted the merge with `-m 1`, added a fix commit on `feat`, and merged `feat` again. The second merge brought in the fix commit's new file and nothing else. `timeout` stayed at 20: Git considers the first commit of `feat` already merged, because it is an ancestor of a merge in history. No conflict, no warning.

The way back is to revert the revert before merging the branch again:

```bash
git revert <the-revert-commit>
```

On the test repository, that put `timeout = 25` back. The Git project documents the whole situation, including when to revert the revert and when to rebuild the branch instead, in [revert-a-faulty-merge](https://git-scm.com/docs/howto/revert-a-faulty-merge).

## 4. After the rebase finished

A finished rebase leaves no `MERGE_HEAD`, no in-progress state, nothing to abort. The old commits still exist; you need their address.

The git-rebase page gives two: "When starting the rebase, `ORIG_HEAD` is set to point to the commit at the tip of the to-be-rebased branch. However, `ORIG_HEAD` is not guaranteed to still point to that commit at the end of the rebase if other commands that change `ORIG_HEAD` (like `git reset`) are used during the rebase. The previous branch tip, however, is accessible using the reflog of the current branch (i.e. `@{1}`)."

Use the **branch's** reflog, not `HEAD`'s. After rebasing two commits with one conflict, the test repository showed:

```text
$ git reflog -n4
976298a HEAD@{0}: rebase (continue) (finish): returning to refs/heads/feat
976298a HEAD@{1}: rebase (continue) (pick): feat 2
570438a HEAD@{2}: rebase (continue): feat 1
5b11df9 HEAD@{3}: rebase (start): checkout main

$ git reflog feat -n2
976298a feat@{0}: rebase (continue) (finish): refs/heads/feat onto 5b11df9…
48d9eda feat@{1}: commit: feat 2
```

`HEAD`'s reflog has one line per replayed commit; `HEAD@{1}` is just the last pick, the same commit as the result. The branch reflog has one line for the whole rebase, so `feat@{1}` is the pre-rebase tip (here it also matched `ORIG_HEAD`). Look before you jump:

```bash
git log --oneline feat@{1} -5
git reset --hard feat@{1}     # commit or stash first: --hard discards uncommitted work
```

In PowerShell, quote the name (`"feat@{1}"`): braces have a meaning of their own there.

If the rebased branch was already force-pushed, resetting locally is only half of it: the old tip has to be pushed back the same way, and anyone who fetched the rebased version has the same problem in reverse.

## What GitWand does at each stage

GitWand is a desktop Git client with a conflict engine, so it sits exactly in these moments. Here is what the current version (3.15) does, checked in the source, including where it falls short.

**During the operation: an abort that asks first.** Merge, rebase, cherry-pick and revert share one Continue / Skip / Abort banner. When you click Abort after resolving hunks in GitWand's merge editor, it asks before doing anything: "Your resolutions will be discarded. The files go back to how they were before the operation started." The signal is GitWand's own editor history, so two limits apply. A conflict you resolved in another editor does not trigger the question. And no snapshot is taken before the abort: the confirmation is the only safeguard, for the reasons explained above. There is no Quit button; `--quit` is a terminal command in GitWand's world.

**An operation ends three ways, not two.** The same command reports whether git completed, halted on a further conflict, or refused. That distinction is what keeps a refused abort from being reported as "Merge aborted" over a merge that is still on disk, the bug behind [what went into v3.11](/blog/v3-11-three-outcomes-not-two). GitWand also never aborts on your behalf: "Merge and auto-resolve" stops with the operation still in progress on whatever needs a person.

**After the merge commit: the Time Machine.** The Time Machine lists GitWand's snapshots and your recent reflog. Undoing a merge entry runs `git reset --hard` to the previous reflog position, after a confirmation. Since it is `--hard`, uncommitted changes go with it; there is no `--merge` variant.

**After the push: revert, with `-m 1` chosen for you.** Reverting a merge commit from the commit context menu passes `-m 1` automatically. It does not warn you that the next merge of that branch will skip the reverted changes; section 3 is the part to remember.

**After a finished rebase: use the reflog, not the Time Machine.** While writing this, I checked what the Time Machine's undo does on a finished rebase. It reads `HEAD`'s reflog and resets to the line before the selected one. For the `rebase (finish)` line, that previous line is the last pick, the same commit, as the reflog above shows. So undo on that entry resets to where you already are, and changes nothing. Until that is fixed, `git reset --hard <branch>@{1}` from section 4 is the way back.

## The short version

Still in the operation: `--abort` throws away your resolutions, `--quit` keeps everything and only forgets the operation. Run `git rerere` first if you want to keep the decisions. Merge committed but not pushed: `git reset --merge ORIG_HEAD`, after checking that `ORIG_HEAD` is what you think and that nothing you need is staged. Merge pushed: `git revert -m 1`, and revert the revert before merging that branch again. Rebase finished: `git reset --hard <branch>@{1}`, from the branch's reflog, not `HEAD`'s.
