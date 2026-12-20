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
| `in-progress.jsonl` | hand-written, not a capture | a user and an assistant message each written first `in_progress`, then `completed` under the same id; an assistant message of two text blocks; a `harness` user message (context Vibe adds, not typed by the user). |

## Checked against Vibe's source (3.2.4)

Read from the installed package (`mistral-vibe` 3.2.4, `site-packages/vibe/`), no model call. A test
(`__tests__/vibe.test.ts`, "every effect line of the fixtures has the shape of Vibe's models") holds
every effect line to these tables, so a fixture cannot drift into a guess again.

| What | Source file | Settled |
| --- | --- | --- |
| Entry fields (`id`, `sessionId`, `turnId`, `inputEntryId`, `createdAt`, `updatedAt`, `generationStatus`, `relatedEntryId`), camelCase on the wire (`ProtocolModel`, `alias_generator=to_camel`) | `app_server/models.py` (`_PublicHistoryEntryBase`), `app_server/_model.py` | yes |
| `message`: `role` `system \| user \| assistant`, `content` text blocks, `source` `turn_start \| turn_steer \| harness` | `app_server/models.py` (`PublicMessageEntry`, `PublicMessageSource`) | yes |
| `reasoning`: `text`, `summary` | `app_server/models.py` (`PublicReasoningEntry`) | yes |
| `effect`: `title`, `detail {toolName, display, kind, input}`, `state`, `toolCallId` | `app_server/models.py` (`PublicEffectEntry`), `app_server/_effect_models.py` | yes |
| Effect `kind` values: `tool shell file_edit file_search file_read todo file_write user_question web_search web_fetch skill subagent worktree process scratchpad` | `utils/tool_presentation.py` (`ToolEffectKind`) | yes |
| Per-kind input and output fields (file edit output names its file `file`, not `filePath`; shell output `stdout`, `stderr`, `output`, `truncated`; file search `matches`, `matchCount`; web search `answer`; subagent `response`; todo `todos`) | `app_server/_effect_models.py` | yes |
| Effect `state`: `pending`, `running` (`outputText`), `blocked` (`callbackId`), `completed`, `failed` (`error {message, code, details}`), `cancelled` (`reason`), `skipped` (`reason`, `display`); `decision` is `execute \| skip` only, `approvalType` `always \| never \| ask`, `approvalSource` `config \| smart \| user \| bypass \| never` | `app_server/models.py` (`*EffectState`) | yes |
| A refused tool is `failed`, `error.code` `tool_denied`, `decision` `skip`, `approvalType` `ask` and `approvalSource` `user` for the user's refusal (`error.message` "Tool execution denied by approval callback"), `never`/`never` for the settings' | `app_server/_session_api_projection.py` (`_unannotated_state`), `app_server/approvals/gate.py` (`USER_DENIAL_REASON`) | yes |
| `export.json`: snake_case (`outcome`, `stop_reason`, `error {message, code}`, `session_id`, `usage {input_tokens, output_tokens, cached_input_tokens, total_tokens}`, `cost_usd`, `steps`); outcomes `finished usage_error config_error infrastructure_failure turn_limit token_limit price_limit deadline terminated length refusal aborted` with exit codes 0 to 4 | `app_server/run_export.py` | yes |
| The Rust `vibe_end_line` and the dev `vibeEndLine` read exactly those export fields; `VibeWatch` and `vibeWatch` read `sessionId` on an entry | same, `agent_runs.rs`, `dev-runs.mjs` | yes, no mismatch |

## Still to check

What the source cannot settle (the headless writer is the compiled `vibe/_bin/vibe-rs`, whose source is
not installed; the entry models above are what it serialises, and the six spike lines agree with them):
whether `--output streaming` also writes entries other than `message`, `reasoning` and `effect` (the
models also have `callback`, `checkpoint`, `notice` and `agent_result`; the reader shows them as
`unknown`); the exact `approvalType` / `approvalSource` a refusal gets under `--output streaming`
(the fixtures use the user's refusal); whether a follow-up turn repeats the user entry's `source`; the
`export.json` of a subscription login (`usage`, `cost_usd`) and of a `price_limit` end (a model call is
needed). The outcomes `token_limit`, `deadline`, `terminated`, `length`, `refusal` and `aborted` end
the run as `error` in the reader (only `turn_limit` and `price_limit` are limits there).
