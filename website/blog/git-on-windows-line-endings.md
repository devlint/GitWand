---
title: "Git on Windows: choosing a client, and the conflicts Windows itself causes"
description: "Line endings, case-insensitive file names, the 260-character path limit and the executable bit: the four Windows-specific sources of spurious diffs and conflicts, the Git settings that control each one, what to ask of a client because of them, and what GitWand does on Windows, including a CRLF bug I found, and fixed, while writing this."
date: 2026-12-10
head:
  - - meta
    - property: og:title
      content: "Git on Windows: choosing a client, and the conflicts Windows itself causes"
  - - meta
    - property: og:description
      content: "CRLF vs LF, case, long paths and file modes: why Windows produces diffs and conflicts nobody wrote, the Git settings that fix each, and an honest account of how GitWand handles them. Written by GitWand's maintainer."
---

# Git on Windows: choosing a client, and the conflicts Windows itself causes

**Disclosure:** I maintain [GitWand](/). This article ends with what GitWand does on Windows, including a bug in it that I found while writing this, and fixed in 3.15.2. Git facts below come from the official documentation (git-scm.com, Git for Windows, GitHub Docs), linked where they are used.

Windows is the largest platform among GitWand's desktop installs: 391 of 737 between July 6 and October 7, 2026. It is also the platform that produces the most diffs and conflicts that nobody actually wrote. This is not another ranking of clients; [the general field guide](/blog/best-git-gui-clients-2026) and [the Linux guide](/blog/best-git-client-linux-2026) already cover that ground. The question here is narrower: **what does Windows do to a Git repository, which setting controls it, and what should you check in a client because of it?**

There are four sources. Line endings cause most of the pain, so they get most of the space.

## 1. Line endings: CRLF in the working tree, LF in the repository

Windows tools traditionally end lines with CRLF (`\r\n`); Linux and macOS use LF (`\n`). Git can convert between the two at checkout and at commit, and three settings decide whether it does.

**`core.autocrlf`**, per machine. The [Git documentation](https://code.googlesource.com/git/+/HEAD/Documentation/config/core.adoc) says that `true` "is the same as setting the `text` attribute to 'auto' on all files and core.eol to 'crlf'": LF in the repository, CRLF in your working directory. `input` converts on commit only. [GitHub's documentation](https://docs.github.com/en/get-started/git-basics/configuring-git-to-handle-line-endings?platform=windows) recommends `git config --global core.autocrlf true` on Windows.

**The `text` attribute**, per repository, in `.gitattributes`. With `text=auto`, [the gitattributes manual](https://git-scm.com/docs/gitattributes) says, "If Git decides that the content is text, its line endings are converted to LF on checkin." `core.autocrlf` is only the fallback: "If the `text` attribute is unspecified, Git uses the `core.autocrlf` configuration variable." That is the important property. A `.gitattributes` file travels with the repository, so it settles the question for every contributor, whatever their personal config.

**The `eol` attribute** pins the working-tree format for specific paths: `eol=crlf` for files that must be CRLF on disk (Windows batch files, some Visual Studio files), `eol=lf` for files that must stay LF (shell scripts that run in containers).

### What goes wrong

- **The whole-file diff.** One contributor has no conversion and an editor that saves CRLF. Every line of the file changes. The commit is unreadable in review, and `git blame` now points at that person for the whole file.
- **The conflict nobody wrote.** One branch normalizes a file's line endings; another edits one line in it. Every line differs between the two sides, so Git reports one huge conflict for a one-line change. The gitattributes manual has a section for exactly this case: setting `merge.renormalize` makes Git "run a virtual check-out and check-in of all three stages of a file when resolving a three-way merge," which "prevents changes caused by check-in conversion from causing spurious merge conflicts." For a single merge, `git merge -X renormalize` does the same.
- **Mixed endings in one file.** A tool that keeps each line as it found it can merge a CRLF side with an LF side and produce a file that has both. It compiles, and the next person to touch it produces another whole-file diff.

### The fix, in order

1. Commit a `.gitattributes` at the root. `* text=auto` is the usual start; add `eol=` lines for files whose format on disk matters, and mark binaries explicitly (`*.png binary`; the built-in `binary` macro is `-diff -merge -text`).
2. Normalize what is already committed: `git add --renormalize .`, then commit that change alone, so it can be skipped in review and added to `.git-blame-ignore-revs`.
3. Check the result with `git ls-files --eol`. Each file shows the format in the index (`i/`), in the working tree (`w/`) and the attribute that applied (`attr/`). `i/crlf` on a text file means the repository itself still stores CRLF.
4. For branches that were created before the normalization commit, merge with `-X renormalize`.

## 2. File names that differ only in case

The [Git for Windows documentation](https://gitforwindows.org/file-names-branch-names-path-quotation-executable-bit-and-file-modes-core-filemode.html) puts it plainly: Windows "is case insensitive, but case preserving for filenames," and it "will not be able to check out both an upper case and lower case version of a file." A repository created on Linux that contains both `Readme.md` and `README.md` gives you only one of them on Windows, and the other appears modified the moment you clone.

`git clone` and `git init` detect this and set `core.ignoreCase` themselves ([config documentation](https://code.googlesource.com/git/+/HEAD/Documentation/config/core.adoc)); you should not set it by hand. Two practical rules:

- **Rename case with Git, not with Explorer.** `git mv Button.vue button.vue` records the rename. Renaming in Explorer may leave Git still tracking the old name.
- **Fix collisions where they were created.** The only real fix for two paths that differ only in case is to remove one of them on a case-sensitive system and commit that.

The same confusion applies to branch names: Git for Windows notes that `Main` and `main` can be mixed up on Windows, because branches can be stored as files.

## 3. Paths longer than 260 characters

From [Git for Windows](https://gitforwindows.org/git-cannot-create-a-file-or-directory-with-a-long-path.html): "Windows does not properly support files and directories longer than 260 characters." The limit comes from the Win32 API, not from Git. The symptom is a checkout that fails with "Filename too long" in a deep `node_modules`-style tree or a Java package hierarchy.

`git config core.longpaths true` enables long path support for Git's own C commands. The same page is explicit about the limits: scripted Git commands may still fail, and many tools (Explorer, `cmd.exe`, many IDEs, and the bash, perl and tcl bundled with Git for Windows) don't handle long paths. That is why this setting matters for clients too: a client that does its own file operations, rather than calling `git`, has to support long paths separately.

## 4. The executable bit

Linux file modes "do not map well to Windows semantics, especially for the executable bit," says Git for Windows. `git init` and `git clone` probe the filesystem and set `core.fileMode` accordingly, and the documentation's advice is not to change it unless it is actually set wrong.

Two situations cause trouble:

- **A script committed from Windows is not executable on Linux.** Set the bit explicitly: `git add --chmod=+x deploy.sh`, or `git update-index --chmod=+x deploy.sh` for a file that is already tracked.
- **A mode-only diff.** A repository whose `core.fileMode` does not match the filesystem it is opened from (one cloned in WSL and then opened from the Windows side, for example) shows files as changed with `old mode 100755` / `new mode 100644` and no line of content changed.

## What this means when you choose a client

These four problems give you more useful criteria for a Windows client than a feature list. Concretely, check:

- **Which Git it runs.** A client that calls the Git for Windows on your `PATH` honours your `core.autocrlf`, `core.longpaths` and `.gitattributes` exactly as the command line does. A client with an embedded Git, or its own engine, may not have the same version or the same settings, and a client that mixes the two needs both to agree. TortoiseGit is open about this: its manual documents a `UseLibgit2` setting that uses libgit2 "as much as possible (e.g. for adding files to the index)", with `git.exe` for the rest ([TortoiseGit settings](https://tortoisegit.org/docs/tortoisegit/tgit-dug-settings.html)).
- **Whether it exposes the settings.** TortoiseGit puts `AutoCrLf` and `SafeCrLf` in its settings dialog; Git Extensions has checkout/commit line-ending choices under Git → Config ([Git Extensions settings](https://git-extensions-documentation.readthedocs.io/en/main/settings.html)). This is convenient, but it changes your Git config, not the repository: a `.gitattributes` file still wins.
- **Whether it tells you a change is only line endings or only a mode.** A diff view that silently hides whitespace or mode changes looks cleaner but lets whole-file churn into a commit. One that shows them without saying why is just as confusing.
- **The test that settles it.** Open the same repository in the client and run `git status` and `git ls-files --eol` in a terminal. If the client and the command line disagree on which files are modified, the client is applying different rules from Git.

## GitWand on Windows

What follows was checked against the repository at v3.15.1.

**Packaging.** The release workflow builds Windows on `windows-latest`, **x64 only** (no ARM64 build), and publishes an `.msi` and an `.exe` installer, also available as `winget install Devlint.GitWand`. The updater uses the `.exe` (NSIS) installer. The UI runs in WebView2; GitWand does not override Tauri's install mode, so it uses Tauri's default, which [downloads the WebView2 bootstrapper](https://v2.tauri.app/distribute/windows-installer/) if the runtime is missing (it ships with Windows 11 and with Windows 10 since the April 2018 release). The C++ runtime is linked statically, and every release checks the executable for that, after versions 3.11.2 to 3.12.3 failed to start on a Windows without the Visual C++ Redistributable. The installers are **not Authenticode-signed**: the release workflow signs macOS builds and update packages, not the Windows executables, so Windows may warn about an unknown publisher.

**Which Git.** GitWand does not bundle Git. It runs the `git` on your `PATH` (so Git for Windows must be installed), with subprocess console windows suppressed, plus a vendored libgit2 for some read paths, including the per-file diff and the repository status counts. Because operations go through your Git, your `core.autocrlf`, `core.longpaths` and `.gitattributes` apply. GitWand does not expose those settings in its own UI, and I have not audited its libgit2 read paths against each Windows-specific setting. One gap against the criteria above: the diff parser skips the `old mode` / `new mode` header lines, so a mode-only change is not labelled as such.

**What handles line endings correctly.** The inline diff editor rebuilds edited lines from the original bytes, so CRLF endings and the final newline survive an edit. When GitWand looks up where each side of a conflict comes from, it ignores a trailing `\r`, so a CRLF working tree is matched correctly against the LF content Git stores for each side. In the conflict engine, the `whitespace_only` pattern trims each line, so a `\r` difference alone does not turn a hunk into a "real" conflict. An end-of-line change is treated as a change, though: if one side converted a block to CRLF and the other did not touch it, the hunk is a one-side change and that side wins, as Git's own rules would have it. The cure for that is `.gitattributes`, not the resolver.

**The bug, fixed in 3.15.2.** Git writes conflict markers with CRLF in a CRLF working tree, as you would expect with `core.autocrlf=true`. Up to 3.15.1, GitWand's conflict parser recognized `<<<<<<<` and `>>>>>>>` in that case but not the `=======` separator, because it required the line to end right after the seven `=` signs, and that line ends in `\r`. The consequence was safe but real: **in a CRLF working tree, no conflict was auto-resolved.** I reproduced it with a whitespace-only conflict: `gitwand preview` (which works on the blobs Git stores, in LF) reported it as 1/1 auto-resolvable, and `gitwand resolve` on the checked-out file then resolved 0/1, while the same file with LF endings resolved 1/1. Nothing incorrect was written, but the hunk was misclassified, and in the diff2 conflict style it could be described as a deletion with medium confidence. The fix is one character class (the separator now accepts a trailing `\r`) plus regression tests. In 3.15.2 the same conflict, in a real repository with `core.autocrlf=true`, resolves 1/1 and the file keeps its CRLF endings. If you are on 3.15.1 or earlier, update, or don't accept a proposed deletion on a CRLF file; a repository with `* text=auto eol=lf` in its `.gitattributes` checks out LF on Windows and was never affected.

If you want to know which conflicts GitWand resolves when this works, and why it refuses the rest, the [taxonomy of trivial conflicts](/blog/trivial-conflicts-taxonomy) lists them.

## Summary

| Source | Symptom | Setting that controls it | Durable fix |
|---|---|---|---|
| Line endings | Whole-file diffs, huge conflicts for small changes | `core.autocrlf`, `text`, `eol` | `.gitattributes` + `git add --renormalize .`, `-X renormalize` for old branches |
| Case | One of two files missing, file modified right after clone | `core.ignoreCase` (set by Git, not you) | Remove the duplicate on a case-sensitive system; rename with `git mv` |
| Long paths | "Filename too long" on checkout | `core.longpaths` | Enable it, and check that your other tools support long paths |
| Executable bit | Scripts not executable on Linux, mode-only diffs | `core.fileMode` (probed by Git) | `git add --chmod=+x`; don't override the probe |

Git facts checked on December 8, 2026 against the documentation linked above; GitWand's behaviour against its source and release workflow at v3.15.1, the CRLF bug reproduced with Git 2.34 and `@gitwand/core` 3.15.1, and its fix checked with Git 2.54. Corrections are welcome as [an issue](https://github.com/devlint/GitWand/issues).
