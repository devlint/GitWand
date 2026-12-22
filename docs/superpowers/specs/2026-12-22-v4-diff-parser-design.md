# v4 — One diff parser, one place that derives file status (design)

Date: 2026-12-22. Branch: `v4`. Status: draft, not reviewed by the maintainer.

Source: `ROADMAP.md`, "v4.0.0 — The workspace", **Regroup**: "One diff parser, one place
that derives file status — closes the four #269–#270 follow-ups below instead of patching
each copy": CRLF, file status, combined `@@@` header numbers (and `isPureMove`), strict
hunk counts. It is also a prerequisite of "hunk and line staging" in the workspace (left
for later by the seventh slice, commit from Files).

Read on `v4` at fa48edbe. Every git output below was produced with git 2.54.0 in a
scratch repository, global and system config off.

## Why

The rule of AGENTS.md "Diff Parsing — Critical Gotcha" (a hunk body bounded by its header's
counts, lines classified by first character) is implemented once per language and is
right. What is not shared is everything around it: splitting the output into lines,
splitting it into files, reading the extended headers into a status, and turning the
parsed model back into a patch. Those exist in seven places with different coverage, and
the model they produce is lossy in two ways that make `git apply` refuse or, worse,
accept the wrong thing. The four follow-ups are symptoms; this spec fixes the cause.

## What is true in the code today

The rule itself: `packages/core/src/hunk-body.ts` (`classifyHunkLine`) and `HunkBody::classify`
in `src-tauri/src/git/parse.rs` are the same rule, line for line, as AGENTS.md states it.

The parsers and status readers around it:

| Where | Lines split by | Status it can report | Notes |
|---|---|---|---|
| Rust `parse_diff_hunks` (`git/parse.rs`), used by `git_diff`, `git_file_diff` | `str::lines()` (strips `\r`) | `added` only | deleted, renamed: absent |
| Rust `parse_multi_file_diff_capped` (`commands/read.rs`), used by `git_show`, combined diff | `str::lines()` | added, deleted, renamed (+`old_path`), `binary` | a copy gets a path and no status |
| Rust `scan_header` (`worktree/changes/diff.rs`), used by `task_file_diff` | `str::lines()` | added, deleted, renamed, binary (also `GIT binary patch`), typechange (deleted + added) | scans hunk bodies too |
| dev-server `devParseDiffHunks` | `rustLines` (strips `\r`) | `added` only | twin of the first |
| dev-server `devParseMultiFileDiff` | `rustLines` | as the second | twin of the second; has its own `readCQuoted`, `fileLineName`, `symmetricGitHeaderName` |
| `dev-task-changes.mjs` `scanHeader` | | as the third | twin of the third |
| frontend `parseFileDiff` (`utils/unifiedDiff.ts`), PR and commit review | `split("\n")` (**keeps `\r`**) | **none** | path by `/diff --git a\/(.+) b\/(.+)/`; a `@@@` header opens no hunk |
| core `isPureMove`, CLI `scan.ts`, `useAbsorb.ts`, `usePrSummary.ts` | `split("\n")` (keep `\r`) | n/a | each walks lines with `classifyHunkLine` |

The one place that turns the model back into a patch is `utils/patchBuilder.ts`
(`buildPatch`), used by `DiffViewer.vue` (stage / unstage a hunk or lines through
`git_stage_patch` = `git apply --cached --unidiff-zero -`) and `useSplitCommit.ts`.

### The roadmap's four follow-ups, checked

**1. CRLF — the roadmap line is out of date.** "Rust strips `\r`, the dev-server keeps
it" is no longer true: `devParseDiffHunks` and `devParseMultiFileDiff` iterate
`rustLines`, and `tests/parity/git-show.test.mjs` has "a CRLF file parses like Rust's
lines()". The divergence that remains is the frontend parser and the four line walkers,
which keep `\r`. Which side is right: **neither, because both are lossy for the use that
matters.** A file stored with CRLF, one line edited, one added:

```
@@ -1,4 +1,5 @@
 one^M
-two^M
+TWO^M
 three^M
 four^M
+five^M
```

- the patch as git printed it: `git apply --cached --unidiff-zero --check` → OK;
- the same with `\r` removed, which is what `buildPatch` produces from Rust's or the
  dev-server's lines: `error: patch failed: crlf.txt:1` / `patch does not apply`, exit 1.
  **Staging a hunk of a CRLF-stored file fails today;**
- adding `--ignore-whitespace` makes it apply and writes `TWO` and `five` without `\r`
  into the index beside `one^M`: mixed endings. No `git apply` flag rescues a stripped
  patch;
- a change of line ending only (`b` → `b^M`) prints `-b` / `+b^M`; stripped it is `-b` /
  `+b`, which applies with exit 0 and stages nothing, and shows two identical lines;
- with `core.autocrlf=true` and LF in the index, git prints LF lines: nothing to strip,
  the stripped patch applies. The defect is for files whose blob holds CRLF, on any OS.

So content without `\r` is right for display, and the `\r` must still reach the patch.

**2. File status — still true, and the list in the roadmap is out of date.** "The
dev-server `git-show` loop" no longer exists (`/api/git-show` calls
`devParseMultiFileDiff`); `scan_header`, its dev twin and the frontend parser are missing
from it. What git prints (index of an added binary, a copy, an empty file, a mode change,
a symlink, a rename, a deletion, then a file replaced by a symlink):

```
diff --git a/bin.dat b/bin.dat      new file mode 100644 / Binary files /dev/null and b/bin.dat differ
diff --git a/c.txt b/copy.txt       similarity index 100% / copy from c.txt / copy to copy.txt
diff --git a/empty.txt b/empty.txt  new file mode 100644            (no ---/+++, no hunk)
diff --git a/lf.txt b/lf.txt        old mode 100644 / new mode 100755
diff --git a/link b/link            new file mode 120000
diff --git a/m.txt b/moved.txt      similarity index 100% / rename from m.txt / rename to moved.txt
diff --git a/u.txt b/u.txt          deleted file mode 100644
diff --git a/link b/link            deleted file mode 120000   then a second section, new file mode 100644
```

The cost of uneven coverage, measured: `git_diff` cannot say `deleted`, so `buildPatch`
writes the "modified" header for a deleted file. That patch (`--- a/del.txt`, `+++
b/del.txt`, `@@ -1,2 +0,0 @@`) applies with exit 0 and leaves **an empty file in the
index** (`MD del.txt`, blob `e69de29`), not a deletion. Whether `DiffViewer.vue` offers
hunk staging on a deleted file's diff is to confirm in the app; the parser cannot prevent
it. `buildPatch` also writes `100644` for every added or deleted file (a symlink is
`120000`, an executable `100755`) and never quotes a path.

**3. Combined `@@@` header numbers — still true, and both sides are wrong.** A real one:

```
@@@ -1,3 -1,4 +1,5 @@@
  l1
- M2
 -S2
++BOTH
  l3
+ s4
++extra
```

Rust `parse_hunk_header` reads the second parent's range as the new one, finds no `+`,
and falls back: old 1,3, **new 0,1**. Core `parseHunkHeader` returns null on `@@@`, so the
dev-server falls back to **0,1,0,1**. The right numbers are in the line: old = first
parent `1,3`, new = the result `1,5`. The body is wrong on both sides too: classified by
first character, ` -S2` (removed from the second parent) is a context line whose content
is `-S2`, and `++BOTH` is an add whose content is `+BOTH`. And "its counts cannot bound
it" (AGENTS.md, both `HunkBody` docs) is not so: with one prefix column per parent, a
line with a `-` in any column counts for the parents whose column is `-`; any other line
counts for the result and for each parent whose column is a space. On the hunk above:
first parent 3, second 4, result 5, exactly the header.
Where a combined hunk reaches the app: not `git_show` (it passes `-m --first-parent`);
`git diff` on a conflicted path prints `diff --cc` (the Rust test
`combined_diff_hunk_is_not_cut_short_by_its_counts` is that case). Whether the libgit2
fast path of `git_diff` prints one is to verify.
`isPureMove` on a combined hunk: not reachable today. Its input is `git log -L`
(`history/collect.ts`), which printed no `@@@` over a merge commit here (the merge is
listed with no hunk).

**4. Strict hunk counts — the code is right.** git reads a hunk the same way: with the
header of a two-change hunk lowered to `@@ -1,2 +1,2 @@`, `git apply --cached
--unidiff-zero` exits 0 and applies only the first change (index `a B c d`): it read the
counted lines and ignored the rest. Raised to `-1,9 +1,9`: `error: corrupt patch at line
12`, exit 128. git never prints a header that disagrees with its body, so a disagreement
means a damaged or foreign diff. What is missing is not leniency but **saying so**: today
the hunk is cut silently and the view shows fewer changes than the diff holds.

### Found beside the four

- **`\ No newline at end of file` is dropped by every parser**, so a rebuilt patch that
  touches the last line of such a file is refused (`patch does not apply`; the real
  patch applies). Same family as CRLF: the line model loses how the line ends.
- AGENTS.md's caller lists miss `worktree/changes/diff.rs` (`task_file_diff`),
  `dev-task-changes.mjs` and the combined diff's use of the multi-file parser.
- `String::from_utf8_lossy` on both sides: a hunk of a non-UTF-8 file cannot round-trip.
  Not addressed here.

## Goals

1. One function per runtime reads a patch into files, each with its status, names, modes
   and hunks: Rust `parse_patch`, TypeScript `parsePatch` in `@gitwand/core`. Every row
   of the table above calls one of them.
2. The model is lossless for what `git apply` needs: line ending, missing final newline,
   file modes, old and new names.
3. One shared corpus of real git outputs with expected results, run by `cargo test` and
   by vitest: "must stay in sync" becomes a failing test.
4. A diff that cannot be read completely says so; it never shows as a smaller diff.
5. A hunk staged from GitWand applies, or is refused before `git apply`, for CRLF files,
   files without a final newline, added, deleted, renamed, executable and symlink files.

## Non-goals

- Changing the bounded-body rule or the treatment of `""` as context: both are right.
- Non-UTF-8 content, word diff, syntax highlighting, the libgit2 fast path's choice.
- Moving Tauri commands between files (the regrouping by domain is
  `2026-12-22-v4-internals-rebuild-design.md`, which leaves `read.rs` alone until this spec has landed). The
  parser helpers move; the commands that call them stay where they are. The dev-server
  copies deleted here go well before that spec deletes the Node server: nothing to wait for.
- Hunk staging in the workspace Files mode itself: this makes it possible, a later slice
  builds it.

## Anti-goals

- No lenient mode for miscounted headers, and no acceptance of `""` outside a bounded body.
- No third parser: nothing may split a diff into lines or sections outside the two modules.
- Never repair a patch with `git apply` whitespace flags (measured above: they corrupt).

## Approaches considered

**A. One parser per runtime, core's for all TypeScript, a shared corpus (recommended).**
The dev-server already loads core (`loadDevCore`); the frontend already imports
`hunk-body`. Rust keeps its own because `secrets.rs`, `gitlab.rs` and the task diff need
it without a webview. Trade-off: two implementations remain; the corpus is what binds them.

**B. A single implementation: Rust returns raw patch text and the frontend parses it with
core.** One parser for display. Rejected: Rust still needs hunks for secrets, GitLab
stats and task status, so there would still be two, and the per-file byte cap
(`DIFF_TRUNCATE_BYTES`) would have to be applied to text the backend no longer
understands.

**C. Stop rebuilding patches in the frontend: the backend re-runs the diff and filters
git's own bytes for the selected lines.** Exact for every encoding. Rejected for this
slice: it needs a fingerprint to detect a diff that changed between display and click,
and a new command per staging path. It becomes cheap after A (the Rust model has
everything), so it is noted as the follow-up for non-UTF-8 files.

## Design

_These are the author's design choices. None is the maintainer's unless the text cites where it was recorded._

### D1 — The model (additive, same shape on both sides)
`DiffLine` gains two optional flags, omitted when false so existing payloads and parity
snapshots do not change for LF files: `cr: true` (the line ended with `\r\n` in git's
output) and `noNewline: true` (the next diff line was `\ No newline at end of file`).
`content` stays without `\r`, as Rust and the dev-server already return it.
`DiffHunk` gains `combined?: true` and `parentRanges?: [start, count][]` for an `@@@`
hunk; its `oldStart/oldCount` are the first parent's and `newStart/newCount` the
result's. `GitDiff` gains `oldMode?`, `newMode?`, status `copied` (with `oldPath`) and
`typechange`, and `malformed?: true`.

### D2 — One status reader
`section_status(header_lines)` / `sectionStatus(headerLines)`: reads only the lines
before the first `@@` of a section (as `parse_multi_file_diff_capped` does; never the
body, unlike `scan_header`). added (`new file mode`), deleted (`deleted file mode`),
renamed (`rename from` / `rename to`), copied (`copy from` / `copy to`), modes (`old
mode`, `new mode`, and the mode of the two above), binary (`Binary files ` or `GIT binary
patch`). Two consecutive sections of one path, a deletion then an addition, are a
typechange: decided by the caller that asked for one path (`git_diff`, `task_file_diff`),
kept as two files in a multi-file result. A status `modified` stays omitted, as today.
`task_file_diff` keeps its own facts that do not come from the patch (a restored path).

### D3 — Lines and the combined hunk
Lines are split once, by one function per side (Rust `str::lines()` semantics, which is
what `rustLines` reproduces), which also reports `cr`. A `\` line sets `noNewline` on
the line before it. A combined header is parsed for real (n parents = number of `@`
minus one); each body line has an n-character prefix; kind = delete if the prefix holds a
`-`, add if it holds a `+`, else context; `content` starts after the prefix; the body is
bounded by the per-parent and result counts as computed above, so `unbounded` goes away
on both sides. `isPureMove` returns false as soon as it meets a combined hunk.

### D4 — A diff that does not add up
`malformed` is set on the file when a body ends with counts left (next `@@`, next `diff `
or end of input), or when a line that classifies as a hunk line follows an exhausted body
before the next header. The hunks read so far are returned, as today. `DiffViewer.vue`
and the PR pane show one line, "This diff could not be read completely", and offer no
staging for that file. Classic strings in the five locale files; the workspace ones in
`locales/workspace/`.

### D5 — `buildPatch` writes what git reads
It re-emits `\r` for `cr` lines (an unselected deletion turned into context keeps its
`cr`), writes `\ No newline at end of file` after a `noNewline` line it keeps, uses
`oldMode` / `newMode` instead of `100644`, C-quotes a name that needs it (the inverse of
`diffFileLineName`, added to core beside it), and returns null (nothing offered) for a
binary file, a `combined` hunk or a `malformed` file. With D2, a deleted file gets
`deleted file mode` and `+++ /dev/null`.

### D6 — Shape of the code
- Rust: new `src-tauri/src/git/patch.rs` holding `HunkBody`, `parse_hunk_header`,
  `push_hunk_line`, `parse_diff_hunks` (moved from `git/parse.rs`), and `parse_patch`,
  `section_status`, `file_line_name`, `read_c_quoted`, `symmetric_git_header_name`,
  `unquote_header_name` (moved from `commands/read.rs`). `scan_header` is deleted.
  Callers unchanged in number: `git_diff`, `git_show`, `git_file_diff`, combined diff,
  `task_file_diff`, `extract_staged_added_lines`, `gl_diff_stats_from_files`.
- Core: new `packages/core/src/patch.ts` with `parsePatch(text, { cap? })`, `sectionStatus`,
  `patchLines`, `quoteDiffName`, and `walkPatch(text)`, an iterator of `{ file, hunk,
  kind, content }` for the callers that only walk lines (`isPureMove`, `scan.ts`,
  `useAbsorb.ts`, `usePrSummary.ts`). No Node module: `TextEncoder` for names and byte
  sizes, as `hunk-body.ts` already does.
- dev-server: `devParseDiffHunks`, `devParseMultiFileDiff`, `rustLines`, `readCQuoted`,
  `fileLineName`, `symmetricGitHeaderName`, and `scanHeader` in `dev-task-changes.mjs`
  are deleted in favour of core's.
- Frontend: `parseFileDiff` becomes a call to `parsePatch` on the file's slice (it gains
  status, names, binary, and a path that survives ` b/` in a name).
- No new Tauri command, so no registry, route or `domains.mjs` change beyond the new
  frontend-visible fields; `patch.rs` is not a command file.
- AGENTS.md "Diff Parsing" is updated in the same change: the combined paragraph, the
  caller lists, and the corpus as the sync mechanism.

### D7 — The corpus
`packages/core/src/__tests__/patch-corpus/<case>.patch` and `<case>.json`. The patches
are git's own bytes, produced by a script that builds temp repositories (kept in the
repo, re-runnable; the files are committed with `-text` so no checkout rewrites their
`\r`). Cases: the eight sections of follow-up 2, CRLF and mixed endings, no final
newline on either side, `diff.suppressBlankEmpty`, `--` and `++` content, C-quoted and
spaced names, a combined hunk with two and three parents, an under- and an over-counted
header (edited by the script), a truncated section. Vitest runs `parsePatch` on each;
a Rust test reads the same files from `../../../packages/core/…` and compares the
serialized result.

## Failure and edge cases

- A lone `\r` inside a line stays in `content` (it is not a line ending); only `\r\n` sets `cr`.
- An unterminated last line of git's output keeps its `\r` today (`rustLines`' rule);
  with `cr` it is reported the same way on both sides.
- A truncated section (byte cap) has no hunks and is not `malformed`: `truncatedFromBytes` says why.
- A forge that trims trailing whitespace turns ` ` into `""` (handled, bounded) and may
  drop `\r`: nothing can restore it; PR diffs are never applied, so only display is affected.
- Octopus merges: n > 2 prefix columns; the rule of D3 is per column.
- By OS: Git for Windows' system `core.autocrlf=true` makes most Windows diffs LF; the
  CRLF case is a blob that holds CRLF, on any OS. By agent: nothing differs, no agent is
  involved in reading a diff.

## Constraints

Core stays browser-safe. `parsePatch` enters the main chunk through `unifiedDiff.ts`
while the dev-server copies leave: measure the budget, raise to the measured value and
report it. Parity: the `cr` / `noNewline` fields are omitted when false, so only CRLF
and no-newline fixtures change. Real git repositories in tests, no mocked output.

## Slices

1. Corpus, `patch.rs` and `patch.ts` with today's behaviour, all callers moved, copies
   deleted (no visible change; the corpus pins what exists).
2. Lossless lines and status (D1, D2, D5): staging works on CRLF, no-newline, deleted,
   executable and symlink files.
3. Combined hunks and `malformed` (D3, D4), AGENTS.md.

## Left to the builder

Whether `walkPatch` or plain `parsePatch` serves `useAbsorb.ts` best; the exact JSON
normalization shared by the two corpus runners (snake_case against camelCase); whether
`typechange` on `git_diff` needs a second read of the index or falls out of the two
sections; the string for D4.

## Tests

The corpus on both sides. Rust, real repositories: stage a hunk of a CRLF-stored file
through `git_stage_patch` with a patch built from the model and assert the index blob
byte for byte; the same for a file without a final newline and for a deleted file (the
index has no entry, not an empty blob). Vitest: `buildPatch` on each corpus case
reproduces a patch `git apply --check` accepts (run in the parity harness, which has
git). Parity: `git-diff`, `git-show`, `git-file-diff`, `task-file-diff` on the CRLF,
deleted, renamed and conflicted fixtures.

## QA owed

dev:web: in the classic Changes view, stage then unstage one hunk and one line of a
CRLF-stored file, of a file without a final newline, of a deleted file and of an
executable; split a commit that adds a symlink; open the diff of a conflicted file and
read its line numbers. Then Tauri, where `git_diff` goes through libgit2 first: the same
list, on macOS and on Windows with Git for Windows' default `core.autocrlf`.

## Decisions for the maintainer

- **M1 — A change of line ending only.** Recommended: mark the line ("line ending
  changed") using `cr`, since otherwise the diff shows two identical lines. Otherwise:
  keep it invisible; staging still works.
- **M2 — A diff whose counts do not add up.** Recommended: say so and offer no staging
  for that file (D4). Otherwise: keep cutting silently, which shows fewer changes than
  there are.
- **M3 — Combined hunks are read-only.** Recommended: numbered against the first parent
  and the result, never staged from. Otherwise: leave them as today (wrong numbers, a
  prefix character in the content) since only a conflicted file's diff shows one.
- **M4 — Where a staged patch is built.** Recommended: the frontend, from the lossless
  model, now; the backend from git's own bytes (approach C) only if non-UTF-8 files
  matter. Otherwise: do C first and skip D5.

Decided already, not reopened: the bounded body, first-character classification, `""`
as context inside a bound, strict counts (AGENTS.md, #270); the conflict engine has no
Rust twin (AGENTS.md "Testing").
