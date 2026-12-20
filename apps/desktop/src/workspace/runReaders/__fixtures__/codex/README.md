# Codex run fixtures

Streams of `codex exec --json` (and `codex exec resume --json`), as GitWand launches it (Codex
0.177.4), **as the session buffer holds them**: a `gitwand/user` line before each turn (Codex does
not echo its prompt), the turn's stdout lines, `gitwand/stderr` lines, then `gitwand/turn-exit`; a
step limit adds `gitwand/limit` first. They feed the reader (`../../codex.ts`) and the run store
tests. Raw captures are never committed. Trimming: `apps/desktop/scripts/run-fixture.mjs`
(`trim --agent codex`, `record --agent codex`); test: `__tests__/runFixture.test.ts`.

**No new paid recording was made** (decided 2026-12-19): the only real stream is the 2026-12-18 spike.
Every other file is hand-written from the documented and captured event shapes, and says so below.

| File | Origin | What it shows |
| --- | --- | --- |
| `spike-read-only.jsonl` | trimmed capture (2026-12-18, Codex 0.177.4; flags not kept, a read-only setup) | commentary message, a `command_execution` pair, a **failed** `file_change` (`add`), a **failed** command (`exit_code: null`), the final message, `turn.completed` with `cache_write_input_tokens`. No `gitwand/*` lines: captured outside GitWand. |
| `write-edit.jsonl` | hand-written, not a capture | a command pair, a completed `file_change` of kind `update`. **The kind name `update` is unverified.** |
| `read-only-refused.jsonl` | hand-written, not a capture | a failed `file_change` at the read level. |
| `follow-up.jsonl` | hand-written, not a capture | two turns on one thread. Item ids restart at `item_0` in the second turn. **Whether `exec resume` prints `thread.started` again is unverified**; the reader copes with either. The second turn's file change fails: this is the shape of the check that `-c sandbox_mode` holds on resume, **which is not verified** (QA scenario 4). |
| `steps-limit.jsonl`, `limit-marker.jsonl` | hand-written, not a capture | the `gitwand/limit` marker, then `gitwand/turn-exit` with a null code. Whether a killed turn's thread resumes is unverified (QA scenario 5). |
| `other-items.jsonl` | hand-written, not a capture | `reasoning`, `mcp_tool_call`, `web_search`, `todo_list` (with an `item.updated`), an `error` item. |
| `turn-failed.jsonl` | hand-written, not a capture | `error`, `turn.failed`, stderr, a turn exit with code 1. |
| `crash-before-thread.jsonl` | hand-written, not a capture | the instruction and stderr, nothing else (the session ended with code 1). |
| `unknown-and-missing.jsonl` | hand-written, not a capture | an unknown `type`, an unknown `item.type`, an item with no id, a `turn.completed` with no `usage`, a line that is not JSON. |
| `cut-start.jsonl` | hand-written, not a capture | the first line is the tail of a longer JSON line. |

## Still to record

`write-edit`, `read-only-refused`, `follow-up` and `steps-limit` should be re-recorded by the
maintainer (`record --agent codex`; each run uses Codex plan or API budget). They settle: the
`file_change` kind for an edit, `-c sandbox_mode` on resume, whether `exec resume` repeats
`thread.started`, and that a turn killed at the step limit resumes. The QA scenarios cover them live.
