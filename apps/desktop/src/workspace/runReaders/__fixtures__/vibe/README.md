# Vibe run fixtures

**No paid recording was made** (decided 2026-12-19). One file is a trimmed real capture (the 2026-12-18
spike, Vibe 3.2.4, default policy `accept-edits`, run outside GitWand); every other file is hand-written
from the protocol models and the gate's code. They are streams **as the session buffer holds them**: the
JSONL entries of `vibe -p --output streaming`, plus the lines GitWand writes (`gitwand/agent` once, one
`gitwand/vibe-end` built from the turn's `export.json`, `gitwand/turn-exit`, and `gitwand/stderr`). Their
shapes are the backend's (`agent_login_line`, `vibe_end_line`, the turn exit in `commands/agent_runs.rs`);
a test checks them. They feed the reader (`../../vibe.ts`) and the run store tests. Raw captures are never
committed. Trimming: `apps/desktop/scripts/run-fixture.mjs trim --agent vibe` (no `record` for Vibe); test:
`__tests__/runFixture.test.ts`.

| File | Origin | What it shows |
| --- | --- | --- |
| `spike-accept-edits.jsonl` | trimmed capture (2026-12-18, Vibe 3.2.4; session id fixed, paths `/repo`, reasoning text cut) | user entry, reasoning, assistant text, a `file_read` and a `file_write` effect, a final message. No `gitwand/*` lines: captured outside GitWand. |
| `write-run.jsonl` | hand-written, not a capture | `gitwand/agent` (`subscription`), the spike's lines, a `gitwand/vibe-end` (`finished`, usage, no cost), `gitwand/turn-exit` 0. |
| `ask-denied.jsonl` | hand-written, not a capture | a `shell` effect `failed` with `error.code: "tool_denied"`, `decision: "skip"`; a `skipped` effect with a `reason`; the answer; end `finished`. |
| `follow-up.jsonl` | hand-written, not a capture | two turns on one session, two ends, two turn exits; the second turn's `file_edit` has no `output.fileExisted`. |
| `turn-limit.jsonl` | hand-written, not a capture | end `turn_limit`, turn exit 3. |
| `price-limit.jsonl` | hand-written, not a capture | end `price_limit` with a cost, `gitwand/agent` `apiKey`, turn exit 3. |
| `infra-failure.jsonl` | hand-written, not a capture | end `infrastructure_failure` with an error message, turn exit 2. |
| `no-export.jsonl` | hand-written, not a capture | an entry, stderr, turn exit 1 and no end (a crash). |
| `other-effects.jsonl` | hand-written, not a capture | `running`, `pending`, `blocked`, `cancelled` states; `todo`, `web_search`, `file_search`, `subagent` kinds; one effect id written three times. |
| `unknown-and-missing.jsonl` | hand-written, not a capture | an unknown entry type, a line with no `type`, entries with no id, an effect with no `detail`, an end of all nulls, a line that is not JSON. |
| `cut-start.jsonl` | hand-written, not a capture | the first line is the tail of a longer JSON line. |

## Still to check

What the QA settles (a model call is needed): the `state` shapes of `failed`, `skipped`, `running`,
`pending`, `blocked` and `cancelled` effects, and the `kind` names of `todo`, `web_search`, `file_search`
and `subagent` (all hand-written from the protocol models); the exact refusal text and `decision` of a
denied tool under `--output streaming`; whether a follow-up turn repeats the user entry's `source`; the
`export.json` fields of a subscription login (`usage`, `cost_usd`) and of a `price_limit` end.
