# Journal of resolutions — Design

Date: 2026-12-31. Status: **proposed**, to be approved by the maintainer. For
v4.1.0. Follows [Report a bad resolution](2026-11-18-report-bad-resolution-design.md)
(#301), which left it out.

## Why

Once a resolved file is saved, GitWand keeps nothing: not the hunk, not its
versions, not why the engine chose. A resolution found wrong later (the tests
fail after the merge) can be neither looked up nor reported. "Resolve
everything" is worse: nobody looked at those hunks one by one.

## Goals

- After a merge, answer "what did GitWand decide here, and why?".
- Report a bad resolution days later, with the existing form and its guardrails.
- Give the numbers of a local accuracy screen, without sending anything.

## Non-goals

- No sending. Opt-in shared counters stay a later item, after a legal review.
- No undo from the journal: Time Machine does that.
- Not what `@gitwand/cli`, `@gitwand/mcp` or an agent resolves outside the app.
- No learning: `useResolutionMemory` stays as it is.

## What exists

- Both interfaces resolve through `useGitWand`, and write through two functions:
  `saveFile` and `saveAllFiles`. Those are the only places to record from.
- Undo restores copies of the `ConflictFile` entries. Decisions kept **on the
  entry** therefore follow undo and redo with no further code.
- `ResolutionReport` (hunk, result, kind of proposal) is all the report form needs.

## Design

### What is recorded

One entry per hunk, once its file is **really written**. A failed save, an
abandoned screen or an undone decision records nothing.

- When, the file's path, the operation (merge, rebase, cherry-pick, stash) and
  the commit ids of the two sides when git has them.
- The three versions and the result.
- The conflict type, the confidence, the format resolver, the explanation and
  the summary of the trace. For the AI: the model's name, never the prompt.
- **Who decided**: `engine-bulk` (nobody looked), `engine`, `token`, `ai`,
  `memory`, `side` (ours, theirs, both) or `written` (edited by hand).
- What the engine proposed when the person chose something else: that is a
  rejection, and the most useful line of the journal.

A decision by file (tree conflict, one side of a binary) is an entry without text.

### Where

One file per repository, in GitWand's data folder beside `guardrails.json`:
`resolutions/<hash of the common git folder>.jsonl`, readable by the user only.
All worktrees of a repository share it.

Rejected:

- `localStorage`: 5 MB for everything, and a script in the page reads all of it.
- Inside `.git`: the backend refuses that folder on purpose, and a copied or
  zipped repository would carry the journal.

The backend owns the file: append, list (paged), read one, clear. `cwd: RepoDir`
like every other command, with the same routes in the dev-server.

### What it keeps of the code

The journal holds pieces of source code, on the user's disk, outside the
repository. So:

- **On by default**, with a setting to turn it off and a button to erase it.
- 30 days, 1,000 entries and 10 MB per repository; the oldest go first.
- A hunk over 64 KB keeps its facts and drops its text.
- A hunk where the secret scanner finds something (high or medium) keeps its
  facts and drops its text. So does any `.env` file.
- Its text is never logged, and never leaves except through the report form.

Writing the journal must never fail or delay a save: on an error the save
stands, and the screen says the journal could not be written.

### The screen

A **Resolutions** pane in the workspace's right column, opened from Integration
and from the search palette, not one more permanent icon.

- The latest first, grouped by operation: file, who decided, confidence.
- Filters: "nobody looked", the file.
- One entry: the three versions, the result, the explanation, **Report**.

The classic interface records too, but does not get the screen.

### What became of it (slice 2)

Computed when the screen opens, never by a watcher: are the result's lines still
in the file at `HEAD`?

- **kept**, **changed since**, or **unknown** (file gone or renamed, result empty
  or too short to be recognised).
- "Changed since" does not mean "wrong": code moves on. The screen says so, and
  only counts changes made before the operation's commit, or within 7 days.

**Accuracy on this machine**, per conflict type and per language: proposed,
accepted, rejected, changed since. No percentage under 20 entries.

## Slices

1. **Record, list, report after the fact.** Store, commands, dev-server and
   parity, decisions on the entry, pane, setting, five languages.
2. **What became of it, and accuracy on this machine.**

Slice 1 is useful alone. If 4.1.0 must be cut, slice 2 waits.

## Tests

- On real repositories: a file saved, a failed save, undo then save, "resolve
  everything", the engine's proposal replaced by a side, a rebase of two commits.
- A secret in a hunk, a `.env`, a hunk over the limit: no text on disk.
- A damaged line in the file is skipped; the others are read.
- Two worktrees saving at once lose no entry.
- Parity Rust / dev-server on the file written, byte for byte.

## Decisions for the maintainer

1. **On by default?** Recommended: yes, with the limits above. Off by default,
   the journal is empty on the day someone needs it.
2. **30 days?** Recommended. Longer helps the accuracy numbers, and keeps code
   longer; slice 2 could keep the facts for a year and drop the text at 30 days.
3. **Screen in the workspace only?** Recommended: yes.
