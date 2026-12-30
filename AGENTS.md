# AGENTS.md — GitWand AI Agent Rules

This file is read by all AI agents (Claude, Codex, Cursor, etc.) working on this repository.
These rules bind every change. Instructions given in the current conversation come
first; the security rules below hold unless the maintainer names the exception. Settle
reversible doubts yourself and report them. Ask before anything irreversible or
published, and when a doubt changes the scope.

---

## Monorepo Structure

```
apps/desktop/        — Tauri 2 + Vue 3 desktop git client
packages/core/       — TypeScript conflict-resolution engine
packages/cli/        — @gitwand/cli (Node.js CLI)
packages/mcp/        — @gitwand/mcp (MCP server)
packages/vscode/     — VS Code extension
scripts/             — Maintenance scripts (bump-version.sh, etc.)
```

Package manager: **pnpm only** (never npm, never yarn).

---

## Security — Critical Rules

### No shell string interpolation in git commands

Never build git commands via string interpolation. Always pass arguments as a
discrete array or use `.arg()` chaining.

```rust
// WRONG
Command::new("git").arg(format!("checkout {}", branch_name))

// CORRECT
Command::new("git").args(["checkout", &branch_name])
```

### Never bypass `safe_repo_path()`

`safe_repo_path()` (`apps/desktop/src-tauri/src/git/cmd.rs`) guards against
path-traversal attacks: it keeps a relative path inside a folder. Every
file-system operation on user-supplied paths must go through this function. Do
not inline your own path validation.

### A command that takes a folder takes a `RepoDir`

`safe_repo_path()` says nothing about the folder itself. The backend works only
in repositories the user opened through a native window, listed in the registry
(`src-tauri/src/repo_registry.rs`). Every command declares `cwd: RepoDir`, never
`cwd: String`: its body cannot run on a folder that was not opened.

- Working directory: `cwd.as_str()`. A file: `cwd.file(rel)`, or
  `cwd.file_to_write(rel)` before a write. They call `safe_repo_path()`, refuse
  git's own folder, and in a home-level repository accept only files git tracks.
  `cwd.given()` only when the frontend has to match the path it sent.
- A list of folders is checked folder by folder: a refused one keeps its row,
  with the refusal in `error`.
- The dev-server checks `cwd`, in the query and the JSON body, before any route
  runs (`devRepoGate.mjs`), with the same `repo-not-opened: <canonical path>`. A
  route needs no check of its own unless it reads a file (`openedFileOf`).
- A place `git worktree list` gives may hold another repository now. Before running
  git, a hook or a signal there: `guard::listed`, `linked_worktree`, or
  `is_worktree_of` (`checkStillLinked` / `isWorktreeOf` in the dev-server).
- Two guards list what is left: `ipc_guard_tests.rs` (`EXEMPT`) and
  `repoGate.test.ts` (`EXEMPT_FOLDERS` of the gate). A folder under another name
  or inside a struct goes there, with a reason that names what checks it, or why
  it is not a folder used on disk. "Trusted" or "internal" is not a reason.
- A command that starts something the page owns (a session, a watcher, a run)
  takes a `Page` as its first argument and compares it under the lock where it
  adds it: a reload may have replaced the page meanwhile.
- A remote taken from the page is a name `git remote` lists, never an address.
- Nothing registers a folder without a native answer: no command that takes a
  path to open, no seeding from `localStorage`. No git process runs in a folder
  before it is admitted.
- `gitExec` runs only what `src-tauri/src/git/exec_allowed.json` lists, for both
  backends. A new call is added there and to the parity test.
- Tests and the parity probe never read or write the user's
  `opened-repos.json`. A Rust test uses `Registry::new` or
  `RepoDir::opened_for_test`; the harness opens its folders with
  `GITWAND_DEV_OPEN_REPOS`.

### Never log secrets

- API keys, tokens, and passwords must never appear in log output or in spawned
  process arguments.
- Strip environment variables that carry secrets before spawning any external
  process. Pass only the specific env vars the child process needs.

---

## Version Management

### Never edit version files by hand

The following files are managed automatically — do not touch them directly:

- `package.json` (any workspace)
- `Cargo.toml`
- `apps/desktop/src-tauri/tauri.conf.json`

### Always use the bump script

```bash
./scripts/bump-version.sh X.Y.Z
```

This script aligns **all** version fields in one shot — desktop, core, cli, mcp,
website, README, and `HomeLanding.vue`. It derives the current version from
`packages/core/package.json` and replaces it everywhere.

Files bumped by the script:
- `apps/desktop/package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`
- `packages/core/package.json`, `packages/cli/package.json`, `packages/mcp/package.json`
- `packages/mcp/server.json`, `packages/mcp/src/server.ts`
- `website/package.json`, `website/.vitepress/theme/HomeLanding.vue`
- `README.md`

### Independent versioning — VS Code only

`packages/vscode` is the **only** package with independent versioning.
Its `package.json` is not touched by `bump-version.sh` — version it manually
and publish via `vsce`.

---

## Rust / Tauri — Binary Declaration

Secondary binaries in `apps/desktop/src-tauri/` **must** be declared under
`[[example]]` in `Cargo.toml`, never under `[[bin]]`.

**Reason:** `tauri-bundler` automatically bundles every `[[bin]]` entry, which
breaks the release build. The `[[example]]` section is ignored by the bundler.

```toml
# WRONG
[[bin]]
name = "parity-probe"
path = "src/bin/parity-probe.rs"

# CORRECT
[[example]]
name = "parity-probe"
path = "examples/parity-probe.rs"
```

---

## Frontend Vue 3 — Conventions

### Composition API only

All new components must use `<script setup>` (Composition API). Options API is
not acceptable for new code.

### Business logic belongs in composables

Extract reusable or non-trivial logic into `apps/desktop/src/composables/`.
Components should stay thin — they orchestrate composables and handle template
rendering only.

### Settings must be kept in sync

App settings exist in two places that must always stay aligned:

1. `apps/desktop/src/composables/useSettings.ts` — `AppSettings` interface
2. `apps/desktop/src/components/SettingsPanel.vue` — local `Settings` interface

When adding a new settings field, add it to **both** files in the same commit.

### Typed text and failed saves

- A text field whose content is lost on quit registers with `useTypedDraft`
  (`utils/unsavedWork.ts`; `countDrafts` for a store). It counts when it holds
  words that differ from what the field started with (`isTyped`).
- Not counted: text the AI wrote and nobody edited, text kept on disk, searches,
  names, paths, account forms.
- A file whose write failed is never staged: `git add` would clear its conflict
  with the markers still in it. Save and stage through `utils/stageSaved.ts`.

### Sanitize user-generated HTML

Any content derived from user input (PR descriptions, markdown rendered to HTML,
commit messages displayed as HTML, etc.) must be sanitized with `useSafeHtml.ts`
(DOMPurify wrapper) before being injected into the DOM.

---

## Diff Parsing — Critical Gotcha

Classify hunk lines only inside a hunk body **bounded by the counts of its
`@@ -a,b +c,d @@` header**, and classify them by their first character only.

```typescript
// WRONG — unbounded: the empty strings that split("\n") leaves between
// sections and after the last line pass this test and become phantom
// context lines (then `git apply` rejects the rebuilt patch)
if (!line.startsWith('\\')) { /* context line */ }

// WRONG — header filter applied inside a hunk: a removed `-- comment`
// is the diff line `--- comment`, an added `++x` is `+++x`; both get dropped
if (line.startsWith('---') || line.startsWith('+++')) continue;

// CORRECT — use the shared hunk-body helpers
const kind = classifyHunkLine(body, line); // "add" | "delete" | "context" | null
```

The rule, with strict per-side counts from the header:

- `+` → add, while new-side lines remain; `-` → delete, while old-side lines
  remain (whatever follows: `--- x` is content, not a header).
- `' '` → context, while lines remain on **both** sides.
- `""` → context under the same condition (both sides): that is how git
  prints a blank context line with `diff.suppressBlankEmpty=true` (and how
  some forges serve it).
- anything else (`\ No newline at end of file`) is not a hunk line.

A diff line's `content` never holds the line ending. `cr` (the line ended with
`\r\n`) and `noNewline` (`\ No newline at end of file` follows it) carry it, on
both backends, and `utils/patchBuilder.ts` writes them back: `git apply` compares
lines exactly, so a patch rebuilt without them is refused.

A line whose side is used up is not a hunk line: a header that undercounts
its body ends the hunk there, so a following `--- a/x` is read as a header
(fail closed). Outside a body — before the first `@@`, after `diff --git`,
or once the counts are exhausted — `---`/`+++` are file headers and `""` is
ignored. The bound is what makes treating `""` as context safe; never accept
`""` in an unbounded parser. A combined `@@@` hunk (`diff --cc`) has
per-parent counts, is classified by first character only and stays open
until the next `diff ` line.

Shared implementations, which must stay in sync — do not write another parser:

- **TypeScript**, `packages/core/src/hunk-body.ts` (`classifyHunkLine`,
  `hunkBodyFromHeader`, `parseHunkHeader`, `noHunkBody`, and
  `diffFileLineName` for the name on a `--- a/` / `+++ b/` line). Callers:
  - core: `history/parse.ts` (`isPureMove`);
  - CLI: `packages/cli/src/commands/scan.ts` (`extractStagedAddedLines`,
    names through `diffFileLineName`);
  - desktop frontend: `utils/unifiedDiff.ts` (`parseFileDiff` /
    `parseUnifiedDiff`, used by PR and commit review and `PullRequestPanel.vue`),
    `composables/useAbsorb.ts`, `composables/usePrSummary.ts`;
  - `apps/desktop/dev-server.mjs`: `devParseDiffHunks` for `/api/git-diff`,
    `/api/git-file-diff`, `/api/git-show`, and `/api/scan-secrets` directly
    (core loaded once by `loadDevCore`, from `packages/core/dist`).
- **Rust**, `HunkBody` / `parse_hunk_header` / `parse_diff_hunks` in
  `apps/desktop/src-tauri/src/git/parse.rs`. Callers: `git_diff`, `git_show`
  (`parse_multi_file_diff`) and `git_file_diff` in `commands/read.rs`;
  `extract_staged_added_lines` in `commands/secrets.rs`;
  `gl_diff_stats_from_files` in `commands/gitlab.rs`.

---

## Modal CSS — Specificity Rule

In `apps/desktop/src/components/BaseModal.vue`, the `.bm-btn` base class must
remain at specificity `(0,1,0)` — a single class selector with no parent
prefixes.

```css
/* WRONG — raises specificity to (0,2,0), silently overrides modifiers */
.base-modal__footer .bm-btn { ... }

/* CORRECT */
.bm-btn { ... }
.bm-btn--primary { ... }
.bm-btn--danger { ... }
```

Never prefix `.bm-btn` with `.base-modal__footer` or any other ancestor selector.
Doing so causes `.bm-btn--primary` and `.bm-btn--danger` to lose silently.

---

## IPC — Tauri Commands

All Tauri commands (Rust → TypeScript bridge) are centralized in:

```
apps/desktop/src/utils/backend.ts
```

When adding a new `#[tauri::command]` in Rust, add its typed wrapper in
`backend.ts` in the same PR. Never call `invoke()` directly from a component or
composable — always go through `backend.ts`.

A command the frontend invokes must also have an entry in
`apps/desktop/src/utils/commandRegistry.ts`, naming either its dev-server route
or the reason it cannot have one. `commandRegistry.test.ts` fails otherwise.

The page may call only what `src-tauri/permissions/domains/*.toml` lists: Tauri refuses
any other command. Those files are generated from `map/domains.mjs`; after adding,
removing or re-filing a command, run, from `apps/desktop`:
`node --experimental-strip-types scripts/ipc-permissions.mjs`. A plugin command the page
calls is named one by one in `capabilities/default.json`.

This is not bookkeeping: `pnpm dev:web` runs `dev-server.mjs`, not the Rust
backend, so a command with no route means manual QA silently tests something
other than what ships. A broken `glab` flag survived in `gl_merge_mr` for
exactly that reason.

A command that writes a commit or a tag takes `identity: Option<CommitIdentity>`
and passes it to git through `identity_args`; its wrapper sends
`commitIdentityFor(cwd)`, and its registry entry says `identity: true`. Git
forgets it when an operation stops, so continuing one sends it again. Never
write a commit through `git_exec`. That argument is also how GitWand tells its own
commits from an agent's (`own_writes.rs`): a commit written without it is reported
as one that got past the guardrails.

Invoke with a string literal — `tauriInvoke("git_status", …)`. A name built at
runtime is invisible to the registry, and the guard refuses it.

A new source file under `apps/desktop/src` or a new Tauri command is added to
its domain in `apps/desktop/map/domains.mjs` (a new `.vue` file also gets its
`FATES` entry there); `appMap.test.ts` fails when the declaration no longer
covers the tree. A feature PR does not regenerate `docs/v4/app-map.md`: the
maintainer does, at release or in a dedicated commit (declaration committed
first, then `pnpm app-map` from `apps/desktop`, then `docs/v4/` committed), so
the snapshot header carries a clean commit id. A feature that fits no domain is
raised as a decision with the maintainer, not added to `shared`.

`limits.test.ts` keeps files from growing back: a new one stays under 1,500 lines, a
longer one under its ceiling in `apps/desktop/map/limits.json`, and no file starts
importing from another domain (importing `shared` is free). New code goes in a file of
its own: a command's wrapper in the `utils/backend-*.ts` of its domain, re-exported by
`backend.ts`; a route's work in a `dev-*.mjs` module. The list only shrinks; raising a
ceiling is a decision to state in the commit.

---

## Testing

### Use real git repos in tests

Do not mock the git layer. Spin up a real temporary git repository in each test
that needs one, and clean it up on teardown.

### Parity tests — Rust backend vs Node dev-server

The parity probe (`apps/desktop/src-tauri/examples/parity_probe.rs` + the
harness in `apps/desktop/tests/parity/`) verifies that **git commands** exposed
by the Rust Tauri backend and their `dev-server.mjs` Node equivalents produce
identical output (git-status, git-log, git-branches, …). Rule: every
`#[tauri::command]` consumed by the frontend needs an equivalent dev-server
route, and deterministic commands should get parity coverage.

The conflict-resolution engine itself is **TypeScript-only** (`@gitwand/core`)
— there is no Rust resolution implementation to mirror. (Older revisions of
this file claimed a Rust↔TS resolution parity probe; that was never what the
probe covered — do not derive a "mirror resolution changes in Rust" obligation
from it.)

### Performance benchmarks

Located at `packages/core/src/__tests__/bench.bench.ts`. Run them when touching
hot paths in the core engine and include results in the PR description if there
is a regression risk.

---

## i18n

GitWand supports 5 languages. Every user-visible string must have a key in all
locale files.

One exception: a native question or message the backend shows so that the webview
cannot draw or answer it keeps its 5 translations in Rust: the AI endpoint
(`commands/ai_http.rs`), the folders and the titles of their pickers
(`commands/repo_registry.rs`), adding an MCP server (`commands/mcp_catalog.rs`),
quitting, an update and an update that failed (`commands/quit_guard.rs`).
A new question goes through `ask_native` in `commands/native_prompt.rs` (`reply`
when a refusal must be told from a failure to ask), never through the dialog
plugin: Enter and Escape must decline. The frontend passes the locale code,
counts and flags, never a sentence. Keep the translations in step
with the locale files when a language is added. Other backend error strings
(the `Err` of a Rust command, shown as the error detail) stay in English, as
they always have; this exception is only for text the backend shows itself.

A second exception: the explanation of a conflict hunk (`explanationRef` from
`@gitwand/core`) is translated in `locales/explain/<code>.ts`, one dictionary per
non-English language typed `Record<ExplanationKey, string>` — English is core's own
`explanation`. `utils/hunkExplanation.ts` loads them with a dynamic `import()`,
one per language, so they stay out of the main bundle; never import them
statically from code in the main chunk. A key core adds does not compile until
each dictionary has it.

A third exception: the strings of the workspace preview (GitWand 4) live in
`locales/workspace/<code>.ts`, flat keys read through `tw(key, …args)` from
`utils/workspaceStrings.ts`, which loads the UI language's dictionary on demand
(English is `locales/workspace/en.ts`). They are not in the main locale files
because `locales/en.ts` is in the main chunk. Never import
`utils/workspaceStrings.ts` or those dictionaries statically from code in the
main chunk. Each non-English dictionary is typed `Record<WorkspaceKey, string>`:
a key missing from a language does not compile.

| Code  | Language        |
|-------|-----------------|
| `en`  | English (default) |
| `fr`  | French          |
| `es`  | Spanish         |
| `pt-BR` | Portuguese (Brazil) |
| `zh-CN` | Chinese (Simplified) |

Locale files live under `apps/desktop/src/locales/`. Do not hardcode any
user-facing text directly in components.

---

## Roadmap

`ROADMAP.md` at the repo root is the canonical product roadmap.

### Before starting any non-trivial feature

Read `ROADMAP.md` first. Locate the relevant section (Shipped, In Progress, or
Planned) to understand the intended scope, the already-decided design choices,
and what has already been done. Do not re-design something that is already
specified there.

### When a feature ships (at tag time)

Move the item from its current section into the nearest **Shipped** block with
the correct version, exactly as the release tag names it. Keep the entry concise
— one line or a short bullet group.

If the shipped work introduces a new future dependency (a follow-up, a
limitation to document, a next phase), add it to the appropriate planned section
at the same time.

---

## Changelog

### Root CHANGELOG.md — source of truth

`CHANGELOG.md` at the repo root is the authoritative release history. It follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format:

```
## [Unreleased]

## [X.Y.Z] - YYYY-MM-DD
### Added / Changed / Fixed / …
- entries…
```

**Every release tag must have a corresponding entry here**, written before
`git tag vX.Y.Z` is run. Never tag without updating the CHANGELOG first.

### website/changelog.md — narrative mirror

`website/changelog.md` is the public-facing changelog on the marketing site. It
uses an editorial/narrative format (prose sections, not raw bullet lists) rather
than the technical Keep-a-Changelog format. It must cover **every version** from
v0.0.1 forward — full history, no truncation.

Rules:
- Update `website/changelog.md` in the same commit as `CHANGELOG.md`, at every
  tag. The two files must stay in sync.
- Remove phantom versions (versions absent from the root `CHANGELOG.md`).
- The editorial content can be richer than the root CHANGELOG, but must never
  contradict it.
- The frontmatter block (`title`, `description`) must be preserved.

---

## Monorepo Commands

```bash
# Build all workspaces
pnpm -r run build

# Test all workspaces
pnpm -r run test

# Add a dependency to a specific workspace
pnpm --filter @gitwand/core add some-package
```

### Browser-compatibility constraint for `packages/core`

`packages/core` must remain compatible with browser environments. Do not
introduce Node.js-only modules (e.g., `fs`, `path`, `child_process`) as
dependencies of this package.
