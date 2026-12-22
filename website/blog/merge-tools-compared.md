---
title: "Merge tools compared: Meld, KDiff3, Beyond Compare, P4Merge, VS Code, JetBrains and GitWand"
description: "Seven tools for the moment Git stops and says CONFLICT, compared on four things: whether you see the base, what each resolves on its own beyond what Git already merged, platforms and price, and the exact git mergetool setup. Facts checked on official pages on December 15, 2026; what I could not confirm is marked. Written by GitWand's maintainer."
date: 2026-12-15
head:
  - - meta
    - property: og:title
      content: "Merge tools compared: Meld, KDiff3, Beyond Compare, P4Merge, VS Code, JetBrains and GitWand"
  - - meta
    - property: og:description
      content: "Base pane or not, what gets resolved automatically, price, licence, platforms and the exact git mergetool config for seven merge tools, including what each does better than GitWand, and where GitWand cannot be your mergetool."
---

# Merge tools compared: Meld, KDiff3, Beyond Compare, P4Merge, VS Code, JetBrains and GitWand

**Disclosure:** I maintain [GitWand](/), the last tool in this comparison. Every other tool gets a plain statement of what it does better than GitWand. Prices, licences and features come from each vendor's own pages, checked on December 15, 2026; the `git mergetool` details come from the [git-mergetool documentation](https://git-scm.com/docs/git-mergetool) and from the backend scripts in Git's own `mergetools/` directory. Anything I could not confirm on a primary source is marked **not verified**.

This is not a comparison of Git clients; [the field guide](/blog/best-git-gui-clients-2026) covers that. It is about the narrower tool you open when a merge, rebase or cherry-pick stops: the one that shows you the conflicting versions and writes the result. It also does not survey resolution research ([that is here](/blog/state-of-merge-conflict-resolution-2026)) or explain how GitWand's engine scores a hunk ([that is here](/blog/automatic-merge-conflict-resolution)).

## Four questions to ask of a merge tool

**1. Do you see the base?** A conflict has three versions: yours, theirs, and the common ancestor they both started from. Without the base, "they changed `timeout` to 30" and "I changed `timeout` to 30 and they didn't touch it" look identical. Every tool below can show a base; they differ in how prominently.

**2. What does it resolve on its own, beyond what Git already did?** This is the question most comparisons get wrong. By the time a merge tool opens, Git has already merged every non-overlapping change in the file. The documentation for `mergetool.hideResolved` says it directly: Git writes `$MERGED` "containing conflict markers around any conflicts that it cannot resolve", while "`$LOCAL` and `$REMOTE` normally are the versions of the file from before Git's conflict resolution." So when a tool that reads `$LOCAL`, `$BASE` and `$REMOTE` "automatically merges non-conflicting changes", it is mostly redoing Git's work so it can show you the whole file. That is useful, but it is not the same as resolving a hunk Git gave up on. The interesting part is what a tool does with *those*.

**3. How does it plug into `git mergetool`?** Either Git knows the tool already (`git mergetool --tool-help` lists it), or you write `mergetool.<tool>.cmd` yourself. For a custom command, one setting decides whether you can trust the result: `mergetool.<tool>.trustExitCode`. If it is not `true`, the documentation says, "the merge target file timestamp is checked, and the merge is assumed to have been successful if the file has been updated." Remember that sentence; it matters for GitWand below.

**4. Platforms and price.** Including what is free, what is paid, and which edition actually has three-way merge.

## The short version

| Tool | Base visible | Resolves beyond Git on its own | Platforms | Price · licence | `git mergetool` |
|---|---|---|---|---|---|
| [Meld](#meld) | Middle pane, as Git launches it | Non-conflicting parts, with `--auto-merge` (off by default in Git) | Linux · Windows · macOS (unofficial builds) | Free · GPL-2.0+ | Built in: `meld` |
| [KDiff3](#kdiff3) | Pane A | One-side and identical changes; optional whitespace default and regex rules; closes itself if nothing is left | Linux · macOS · Windows | Free · GPL-2.0+ | Built in: `kdiff3` |
| [Beyond Compare](#beyond-compare) | Yes (Pro) | **Not verified** | Windows · macOS · Linux | $35 Standard, $70 Pro per user; 3-way merge is Pro only | Built in: `bc`, `bc3`, `bc4` |
| [P4Merge](#p4merge) | Middle pane | Not documented on the pages I checked | Windows · macOS; Linux **not verified** | Free · proprietary | Built in: `p4merge` |
| [VS Code](#vs-code-merge-editor) | On demand ("display the base view") | None documented; an experimental AI button with Copilot | Windows · macOS · Linux | Free | Built in since Git 2.47: `vscode` |
| [JetBrains IDEs](#jetbrains-ides) | Centre pane starts as the base | Non-conflicting changes (optionally automatic); "Resolve simple conflicts" for edits at both ends of a line | Windows · macOS · Linux | IntelliJ IDEA core free; paid tiers **not verified** | Custom `cmd` with `idea merge` |
| [GitWand](#gitwand) | Per hunk, when available; recovered from the index in the desktop app | Eight pattern types plus format-aware resolvers, each with a recorded reason; a token-level merge offered for approval; LLM and refactoring-aware passes are opt-in | macOS · Windows · Linux x86_64 | Free · MIT | Desktop: no. CLI: only with caveats |

## Meld

**What it is.** A GNOME diff and merge tool. The [README](https://github.com/GNOME/meld) describes "two- and three-way comparison of both files and directories" and gives the licence as "GPL v2 or later". Linux installs come from distribution packages or Flathub, Windows from official MSI installers, and macOS through Homebrew, MacPorts or Fink, with native builds from a separate, unofficial project.

**Base and layout.** Git's Meld backend runs `meld --output="$MERGED" "$LOCAL" "$BASE" "$REMOTE"`: three panes, the base in the middle, and the middle pane is what gets saved ([man page](https://manpages.debian.org/trixie/meld/meld.1.en.html): `--output` "sets the save path for the middle buffer in a three-pane merge view").

**Automatic part.** Meld has `--auto-merge`. Git only passes it if you ask: per the git-mergetool docs, with `--auto-merge` "meld will merge all non-conflicting parts automatically, highlight the conflicting parts, and wait for user decision", and `mergetool.meld.useAutoMerge` defaults to `false`. Set it to `auto` to have Git use it when your Meld supports it. Given point 2 above, this is what makes Meld's middle pane start from a merged file instead of the bare base.

**Config.** `git config --global merge.tool meld`, optionally `git config --global mergetool.meld.useAutoMerge auto`.

**Better than GitWand at:** showing the three whole files side by side with linked scrolling, and comparing directories. GitWand's merge editor works hunk by hunk; Meld lets you read the file around a conflict the way you read code. It is also packaged by Linux distributions on every architecture they build, where GitWand's Linux desktop build is x86_64 only.

## KDiff3

**What it is.** A KDE application, GPL-2.0-or-later, for Linux, macOS and Windows; [apps.kde.org](https://apps.kde.org/kdiff3/) lists version 1.12.5. It "compares and merges two or three text input files or folders" and "provides an automatic merge-facility".

**Base and layout.** Three input panes (A is the base, B and C the two sides) above an output editor.

**Automatic part.** The [handbook's merging chapter](https://docs.kde.org/stable_kf6/en/kdiff3/kdiff3/merging.html) is precise: when only one side changed a line, "the changed source will automatically be selected"; when both sides made the same change, C is selected; a conflict is left for you "only when B and C have changed on the same lines". On top of that, the [merge settings](https://docs.kde.org/stable_kf6/en/kdiff3/kdiff3/options.html) offer a whitespace default ("automatically solve all white-space conflict by choosing the specified file") and an auto-merge regular expression for lines such as version-control keywords. Those are rules you configure, so they apply everywhere they match.

**Config.** `git config --global merge.tool kdiff3`. Git's KDiff3 backend passes `--auto`, which the [man page](https://manpages.debian.org/trixie/kdiff3/kdiff3.1.en.html) describes as "No GUI if all conflicts are auto-solvable. (Needs -o file)". In practice: if KDiff3 can solve everything, it writes the result and the window never appears.

**Better than GitWand at:** being a real mergetool. Git launches it, it reads base and sides from the index, and it closes itself when there is nothing for you to do. Within a conflict you can take individual lines from A, B and C in any order, which GitWand's editor does not offer (it accepts a side, both sides, or your own edit). It also merges folders.

## Beyond Compare

**What it is.** A commercial comparison tool from Scooter Software for Windows, macOS and "several popular Linux distributions". The [pricing page](https://www.scootersoftware.com/shop/pricing) lists $35 per user for Standard and $70 for Pro (1 to 4 users; volume discounts above that).

**Base and layout.** Three-way merge exists, but the [editions page](https://scootersoftware.com/kb/editions) puts it in Pro: "Two- and three-way text merging compares independent changes against a common ancestor to create new merged content." If you buy Standard to use as a Git mergetool, you get two-way merging.

**Automatic part.** **Not verified.** The pages I checked do not describe what Beyond Compare resolves on its own in a three-way merge, so I am not going to describe it either.

**Config.** `git config --global merge.tool bc` (Git also accepts `bc3` and `bc4`). The backend passes `"$LOCAL" "$REMOTE" "$BASE" -mergeoutput="$MERGED"`, and drops the base when there is none.

**Better than GitWand at:** everything around the merge. It compares folders, and the Pro edition merges them; it has viewers for far more than source text. If your conflicts are in files GitWand treats as opaque, a general comparison tool is the right one.

## P4Merge

**What it is.** Perforce's visual merge tool, now named P4 Merge. The [product page](https://www.perforce.com/products/p4/p4-merge) calls it a "free side-by-side file comparison tool" and says it is "compatible with other popular version control systems like Git". The [release notes](https://help.perforce.com/helix-core/release-notes/current/p4vmergenotes.txt) list version 2026.3, Update 2 dated November 17, 2026, and mention Windows and macOS (Universal) builds. The download page did not load for me, so **Linux availability is not verified**.

**Base and layout.** From the [manual](https://help.perforce.com/helix-core/server-apps/p4merge/current/Content/P4Merge/diff-merge.p4merge.html): "the base file surrounded by the two changed versions" at the top and "the merge results file" at the bottom. Each chunk has toggle buttons for base, yours, theirs or both.

**Automatic part.** Not described on the pages I checked.

**Config.** `git config --global merge.tool p4merge`. One detail from Git's backend worth knowing: when there is no base (a file added on both sides), Git builds a "virtual base" so P4Merge still gets three inputs.

**Better than GitWand at:** images. The product page lists an image diff that overlays or shows images side by side; GitWand's diff viewer shows images, but it cannot merge them or any other binary file beyond picking a side. It is also free and familiar to anyone who has used Perforce.

## VS Code merge editor

**What it is.** The three-way merge editor built into Visual Studio Code, free, on Windows, macOS and Linux.

**Base and layout.** The [documentation](https://code.visualstudio.com/docs/sourcecontrol/merge-conflicts) describes Incoming on the left, Current on the right and Result at the bottom. The base is not a permanent pane; the More Actions menu lets you "switch layouts or display the base view".

**Automatic part.** None documented for the merge editor itself. The same page documents an experimental "Resolve Merge Conflict with AI" button that requires GitHub Copilot.

**Config.** Git 2.47 added a built-in `vscode` backend (the file is absent from the v2.46.0 tag and present in v2.47.0), so `git config --global merge.tool vscode` is enough when `code` is on your `PATH`. It runs `code --wait --merge "$REMOTE" "$LOCAL" "$BASE" "$MERGED"`. On older Git, the VS Code documentation gives the same command as a custom `mergetool.vscode.cmd`.

**Better than GitWand at:** context. You resolve the conflict in the editor where you write the code, with the language server, type errors, go-to-definition and your extensions all live on the result. GitWand checks that the result parses and that no markers remain; VS Code shows you whether the code still makes sense.

## JetBrains IDEs

**What it is.** The conflict resolution tool shared by IntelliJ IDEA and the other JetBrains IDEs. IntelliJ IDEA is now a single distribution whose "core functionality remains free", with paid tiers on top ([help page](https://www.jetbrains.com/help/idea/2026.3/intellij-idea-single-distribution.html)); the buy page showed no prices when I fetched it, so **prices are not verified**.

**Base and layout.** From the [documentation](https://www.jetbrains.com/help/idea/2026.3/resolve-conflicts.html): your version on the left, the other on the right, and a central, editable result whose contents "initially … are the same as the base revision of the file".

**Automatic part.** "Apply All Non-Conflicting Changes" (and a setting, *Automatically apply non-conflicting changes*, to do it on opening), which, per point 2, mostly rebuilds what Git already merged. Then something Git does not do: "Resolve simple conflicts" for cases where, in JetBrains' example, "the beginning and the end of the same line have been modified in different file revisions". The documentation warns that these "are not resolved with the Apply All Non-Conflicting Changes action".

**Config.** JetBrains IDEs are not in Git's built-in list. The [command-line merge page](https://www.jetbrains.com/help/idea/2026.3/command-line-merge-tool.html) gives `idea merge <path1> <path2> [<base>] <output>`, which with Git's variables becomes:

```bash
git config --global merge.tool idea
git config --global mergetool.idea.cmd 'idea merge "$LOCAL" "$REMOTE" "$BASE" "$MERGED"'
```

I have not run this one; the JetBrains page does not say what the command returns, so I would leave `trustExitCode` unset.

**Better than GitWand at:** intra-line conflicts inside a full IDE. GitWand has a `token_level_merge` pattern for the same family of conflict, but it shows its result as a proposal to accept; JetBrains resolves it in place, with inspections running on the merged code.

## GitWand

Only what exists in the code as of 3.15.2.

**What it is.** A desktop Git client (Tauri, macOS universal, Windows, Linux x86_64) with a merge editor, plus a command-line tool (`@gitwand/cli`), an MCP server and a [VS Code extension](https://marketplace.visualstudio.com/items?itemName=Gitwand.gitwand-vscode), all built on the same resolution engine. MIT licence, free.

**Base and layout.** The desktop merge editor works per hunk: a *Current* panel, a *Base* panel when the hunk has one, and an *Incoming* panel, with buttons to take one side or both, or to edit the result. When your conflict markers have no base section (Git's default `merge.conflictStyle`), the desktop app rebuilds the base from the index stages before classifying, and checks that you have not edited the file outside the markers before using that version. The CLI does not do this: it reads the markers as they are on disk.

**Automatic part.** This is the part GitWand is built around. Each hunk Git left is tried against a registry of patterns (same change, one side changed, deletion against an untouched block, non-overlapping edits, whitespace only, reordering, pure insertions, volatile values), plus format-aware resolvers for JSON and `package.json` fragments, YAML, `Cargo.toml`, `.env`, Vue, CSS, Dockerfile, Markdown, imports and lockfiles. A ninth pattern, token-level merge, is never applied on its own: it is offered as a proposal you accept. Each attempt is recorded with a reason, a resolution is applied only above a confidence threshold, lockfiles are declined by default, and a result that still contains markers is not written. [The taxonomy article](/blog/trivial-conflicts-taxonomy) has one example per type; I won't repeat it here.

**Can it be your `git mergetool`?** I checked both halves.

- **The desktop app: no.** It does not read file paths from its command line, so there is nothing for `mergetool.<tool>.cmd` to launch with `$MERGED`. You open the repository in it instead.
- **The CLI: only for files it can resolve completely.** I tested this configuration in a scratch repository (Git 2.34, `merge.conflictStyle=diff3`):

```bash
git config --global mergetool.gitwand.cmd 'gitwand resolve --ci "$MERGED"'
git config --global mergetool.gitwand.trustExitCode true
```

With `--ci`, `gitwand resolve` exits 1 when anything remains. On a file whose only conflict was whitespace, Git accepted the result and staged it. On a file with one whitespace conflict and one real one, GitWand resolved the first, exited 1, and Git reported "merge of f.txt failed" and put the original file back: the partial resolution was discarded. That is the safe outcome, but it means GitWand as a mergetool only ever helps on files that were entirely trivial.

Do not drop `--ci` or `trustExitCode`. Without `--ci`, the human-readable `gitwand resolve` exits 0 even when conflicts remain; without `trustExitCode`, Git falls back to the timestamp rule quoted at the top. I tried that combination too: Git staged a file that still contained a conflict.

**The setup I would actually use** is GitWand before the mergetool, not as one. Note which conflicted files contain markers, run `gitwand resolve`, mark as resolved those that no longer contain any, then let your visual tool handle the rest:

```bash
had_markers=$(git diff --name-only --diff-filter=U | while IFS= read -r f; do
  [ -f "$f" ] && grep -q '^<<<<<<< ' "$f" && printf '%s\n' "$f"
done)
gitwand resolve
printf '%s\n' "$had_markers" | while IFS= read -r f; do
  [ -n "$f" ] && ! grep -q '^<<<<<<< ' "$f" && git add -- "$f"
done
git mergetool
```

`gitwand resolve` does not stage anything itself, which is why the loops are there. The list is taken *before* GitWand runs on purpose: not every conflict has markers. A binary file changed on both sides, or a file one side modified and the other deleted, sits in the working tree without a single `<<<<<<<`, and a simpler "no markers, so `git add`" loop would mark it resolved with whatever version happens to be there. One limit to know: a file GitWand only *partly* resolved still goes to your mergetool, and Meld, KDiff3, Beyond Compare and P4Merge rebuild their view from `$LOCAL`, `$BASE` and `$REMOTE`, so they will not see GitWand's partial work. For those files, open the working-tree file itself in an editor that reads conflict markers. And set `git config --global merge.conflictStyle zdiff3` (Git 2.35+), or `diff3` on older Git: the CLI needs a base section to apply the base-dependent patterns.

**Where it falls short of the others:** no whole-file three-way view, no line-by-line picking inside a conflict, no folder merge, no way to merge images or other binaries, and no way to be launched by Git with the four files. If you want a tool Git opens for you, use one of the six above.

## Which one

- **You want a free, Git-native mergetool that gets out of your way:** KDiff3, because `--auto` means it only appears when there is something to decide.
- **You read code better as whole files side by side:** Meld, with `mergetool.meld.useAutoMerge` set to `auto`.
- **Your conflicts include folders or non-text files:** Beyond Compare Pro, or P4Merge for images.
- **You live in an editor:** its own merge editor, VS Code or JetBrains, so the language tooling checks your result.
- **Most of your conflicts turn out to be mechanical:** run GitWand first, then whichever of the above you prefer for what is left. The [rebase vs merge article](/blog/rebase-vs-merge-conflicts) explains why a rebase can multiply those mechanical stops.

If anything here is wrong or out of date, [open an issue](https://github.com/devlint/GitWand/issues) and I will correct it.
