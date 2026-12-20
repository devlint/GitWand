# OpenCode run fixtures

**No paid recording was made** (decided 2026-12-19). Two files are trimmed real captures of
`opencode serve` 2.4.4 (SSE `data:` payloads, one per line, **before** GitWand's event filter); every
other file is hand-written, as GitWand's buffer holds a run **after** the filter, from the OpenAPI document
and from what `commands/opencode_run.rs` writes. The lines GitWand itself writes (`gitwand/*`) are the
backend's: `gitwand/agent`, `gitwand/session`, `gitwand/user`, `gitwand/denied` (`toolId`, `tool`, `reason`),
`gitwand/limit` (`turns`), `gitwand/idle` (after a reconnect, the session was listed idle: the turn's end went with the old stream), `gitwand/error` (`code` `serverStart`, `sessionGone`, `prompt`, `limit`, `events` or `permission`, and a `text`);
delivered events are `{type, data}` with no `location`. A test checks those shapes.

| File | Origin | What it shows |
| --- | --- | --- |
| `observed-session-created.jsonl` | trimmed real capture (2026-12-20, a `serve` probe, no model call) | a `session.created` event. |
| `observed-permission-asked.jsonl` | trimmed real capture (2026-12-20, same probe) | a `permission.asked` for `edit` on `foo.txt`. |
| `write-run.jsonl` | hand-written, not a capture | `gitwand/agent`, `gitwand/session`, `gitwand/user`, then execution started, text, an `edit` tool (input, called with `filePath`, success), a step ended with `files`, usage, execution succeeded. |
| `permission-denied.jsonl` | hand-written, not a capture | a `shell` tool called, `gitwand/denied` with its `toolId`, the tool's `session.tool.failed`, the answer, the end. |
| `follow-up.jsonl` | hand-written, not a capture | two turns on one session: a second `gitwand/user` and a second execution. |
| `limit.jsonl` | hand-written, not a capture | `gitwand/limit` (`turns`) as the last line: no interrupted line follows it. |
| `execution-failed.jsonl` | hand-written, not a capture | `session.retry.scheduled`, then `session.execution.failed` with `error.message`. |
| `server-error.jsonl` | hand-written, not a capture | `gitwand/agent` and a `gitwand/error` (`serverStart`, the text of `EVENTS_LOST`) only, as a server that never listened. |
| `unknown-and-missing.jsonl` | hand-written, not a capture | an unknown `session.*` type, events with fields missing, `data: null`, a line that is not JSON, a `gitwand/error` `sessionGone`. |
| `cut-start.jsonl` | hand-written, not a capture | the first line is the tail of a longer JSON line. |

Trimming of the two captures (`apps/desktop/scripts/run-fixture.mjs trim --agent opencode`, test `__tests__/runFixture.test.ts`): ids replaced by fixed ones (`ses_Fixture…`, `per_Fixture…`, `evt_Fixture…`), the project id by
`project-1`, directories by `/repo`. Nothing else was kept: no user plugin, MCP or provider name, no secret.
The Rust tests of `commands/opencode_run.rs` feed them to `classify_event`. There is no `record` for OpenCode.

## Still to check

What the QA settles (a model call is needed): that OpenCode asks rather than denies a tool's permission
while GitWand is subscribed (O2), the permission action name of its shell tool (O2), that session rules beat
a user's `permission` config (O3), the paths in `session.step.ended.files` (O1).
The hand-written `session.*` lines were aligned with the `data` schemas of OpenCode 2.4.4's OpenAPI document
(not with a run). Checked against the schema: `text.ended` (`assistantMessageID`, `ordinal`, `text`),
`tool.input.started` (`id`, `name`), `tool.called` (`id`, `input`, `executed`; no name), `tool.success`
(`id`, `content[]` of `{type:"text",text}`, `executed`), `tool.failed` (`id`, `error{type,message}`),
`step.ended` (`assistantMessageID`, `finish`, `cost`, `tokens`, `files`), `usage.updated` (`cost`, `tokens`),
`retry.scheduled` (`assistantMessageID`, `attempt`, `at`, `error`), `execution.*` (`error`, `reason`). Not checked
against a run: the QA compares them with a live write run, and settles what a `files` entry holds.
That usage is per session (cumulative): a follow-up turn reports the whole session so far, not the turn alone.
