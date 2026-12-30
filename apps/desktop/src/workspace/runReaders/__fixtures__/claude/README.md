# Claude run fixtures

Streams of `claude -p --output-format stream-json --verbose --input-format stream-json
--replay-user-messages`, as GitWand launches it (Claude Code 2.1.352). They feed the
reader (`../claude.ts`) and the run store tests.

Recorded or spike-derived fixtures were trimmed by `apps/desktop/scripts/run-fixture.mjs`:
name lists of `system/init` and `system/commands_changed` are cut, hook outputs are cut,
paths become `/repo` and `/home`, ids and timestamps are fixed. The script refuses to write
output that still holds the home path, the user name, the working directory or a name from
the original lists. Raw captures are never committed. `fixtures` test:
`__tests__/runFixture.test.ts`.

| File | Origin | What it shows |
| --- | --- | --- |
| `allow-deny.jsonl` | trimmed spike capture | two Writes: one allowed and one denied by the permission hook (`decision_reason_type: "hook"`), a final `result` with one `permission_denials` entry. No user line: the spike did not pass `--replay-user-messages`. |
| `read-write-denied.jsonl` | trimmed spike capture | a Read, then a Write denied with no approval surface (`decision_reason_type: "asyncAgent"`). |
| `bash-edit.jsonl` | recorded, `--allow-edits` | Read, Bash `ls`, Edit with a `structuredPatch` (its `tool_use_result` has **no `type`**, only `filePath`/`structuredPatch`). Recorded with `--allowedTools Edit Write`, because a forced permission mode refused every edit; the permission decision's source differs from a real `acceptEdits` run, the shape does not. The `init` says `permissionMode: "default"` for that reason. |
| `follow-up.jsonl` | recorded, `--follow-up` | Two `result`s. **`--replay-user-messages` does echo** the instruction and the follow-up as `user` lines with a string `content`, and **a `system/init` is emitted again at the start of each turn**. The store therefore adds no user message itself. |
| `max-turns.jsonl` | recorded, `--max-turns 1` | `result.subtype: "error_max_turns"` with `result: null`; two parallel tool calls whose results arrive on separate `user` lines. |
| `unknown-and-missing.jsonl` | hand-written | an unknown `type`, an `assistant` with no `message`, a `result` with no `usage`, a line that is not JSON. |
| `cut-start.jsonl` | hand-written | the first line is the tail of a longer JSON line (a replay that started mid-line). |
| `crash.jsonl` | hand-written | init, a tool call, a forwarded stderr line, no `result`. |
| `truncated.jsonl` | hand-written | a `gitwand/truncated` marker where a line over 256 KiB was. |

Other things the real streams show: `system/commands_changed` lines (noise), `system/hook_*`
lines, a `thinking` block in its own `assistant` line, `rate_limit_event` with
`unifiedWindows.five_hour.utilization` as a fraction (0.05 = 5 %), and one `message.id`
shared by the thinking and the text lines of a turn.
