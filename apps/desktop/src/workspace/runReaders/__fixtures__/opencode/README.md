# OpenCode run fixtures

**No paid recording was made** (decided 2026-12-19). These are SSE `data:` payloads of
`opencode serve` 2.4.4, one per line, as they arrive **before** GitWand's event filter.

| File | Origin | What it shows |
| --- | --- | --- |
| `observed-session-created.jsonl` | trimmed real capture (2026-12-20, a `serve` probe, no model call) | a `session.created` event. |
| `observed-permission-asked.jsonl` | trimmed real capture (2026-12-20, same probe) | a `permission.asked` for `edit` on `foo.txt`. |

Trimming: ids replaced by fixed ones (`ses_Fixture…`, `per_Fixture…`, `evt_Fixture…`), the project id by
`project-1`, directories by `/repo`. Nothing else was kept: no user plugin, MCP or provider name, no secret.
The Rust tests of `commands/opencode_run.rs` feed them to `classify_event`.

## Still to check

What the QA settles (a model call is needed): that OpenCode asks rather than denies a tool's permission
while GitWand is subscribed (O2), the permission action name of its shell tool (O2), that session rules beat
a user's `permission` config (O3), the paths in `session.step.ended.files` (O1).
