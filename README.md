<p align="center">
  <img src="assets/logo.svg" alt="GitWand" width="300" height="120">
</p>

<h1 align="center">GitWand</h1>

<p align="center">
  <strong>One repository. Several agents. A branch each.</strong><br>
  A native, open-source Git client that shows conflicts before the merge, and resolves the ones that don't need you
</p>

<p align="center">
  <a href="#the-workspace">Workspace</a> &bull;
  <a href="#desktop-app">Desktop</a> &bull;
  <a href="#conflict-resolution-engine">Conflict engine</a> &bull;
  <a href="#cli">CLI</a> &bull;
  <a href="#mcp-server">MCP Server</a> &bull;
  <a href="#vs-code-extension">VS Code</a> &bull;
  <a href="#architecture">Architecture</a> &bull;
  <a href="./ROADMAP.md">Roadmap</a> &bull;
  <a href="#code-signing-policy">Code signing</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-8B5CF6">
  <img alt="Tauri 2 + Rust" src="https://img.shields.io/badge/Tauri%202-Rust%20%2B%20Vue%203-3178C6">
  <img alt="Version" src="https://img.shields.io/badge/version-4.0.0-22c55e">
</p>
<p align="center">
  <a href="https://github.com/sponsors/devlint">
    <img alt="Github Sponsor" src="https://img.shields.io/static/v1?label=Sponsor&message=%E2%9D%A4&logo=GitHub&color=%23fe8e86">
  </a>
</p>
<p align="center" dir="auto">
  <a href="https://www.buymeacoffee.com/devlint" rel="nofollow">
    <img src="https://img.shields.io/badge/Improve%20GitWand-with%20a%20coffee-8250df?style=flat-square&logo=buymeacoffee&logoColor=8250df&labelColor=fff" alt="Buy Me a Coffee"></a>
</p>

---

## GitWand 4 is here

GitWand 4 adds the **Workspace**, an interface organised by task. Each task has its own folder and its own branch, and whoever works in it: you, or a coding agent. Several tasks move forward side by side, and GitWand tells you which ones will collide while there is still time to act.

<p align="center">
  <a href="https://gitwand.app/guide/workspace"><img src="https://gitwand.app/screenshots/workspace-files.webp" alt="The GitWand 4 Workspace: the tasks of a repository on the left, two of them marked with a coming conflict; the files changed by the selected task and their diff in the middle; the tools on the right" width="900"></a>
</p>

The interface you know is still there, under the name **Classic**, one click away. After an update, a launch screen lets you pick the one that opens; a new installation opens the Workspace.

**[Download](https://github.com/devlint/GitWand/releases/latest)** &bull; [Workspace guide](https://gitwand.app/guide/workspace) &bull; [What's new in v4](https://gitwand.app/changelog) &bull; [Technical changelog](./CHANGELOG.md)

---

GitWand is a desktop Git client for macOS, Linux and Windows, built with Tauri 2, Rust and Vue 3. It covers the daily workflow (changes, history, branches, sync, pull requests) and is built around a deterministic conflict resolution engine: when a merge, rebase or cherry-pick stops, GitWand resolves the hunks where there is nothing to decide, and hands back the others with an explanation of why.

It is local-first: no account is required, your code stays on your machine unless you connect a forge, an AI provider or an agent, and every AI feature is optional. GitWand sends anonymous launch statistics (version, system, language, interface), never repository data; one switch in Settings turns them off.

The same engine ships as a library (`@gitwand/core`), a command-line tool (`@gitwand/cli`), an MCP server for AI agents (`@gitwand/mcp`) and a VS Code extension.

**At a glance**

- **Workspace** — a folder and a branch per task, agents side by side (Claude Code, Codex, OpenCode, Antigravity, Vibe), conflicts between tasks announced before the merge, guardrails and restore points.
- **Conflicts** — automatic resolution of trivial hunks, format-aware merges (JSON, YAML, lockfiles, imports, Vue, CSS, Cargo, Dockerfile…), a Conflict Predictor that runs the merge before you do, a confidence score and a decision trace for every hunk.
- **History** — a Git Tree as the main view, combined diffs across several commits, guided bisect, blame, file history, and a Time Machine with global undo.
- **Branches** — stacked branches with one-click restack, interactive rebase, commit splitting, absorb, safe force push.
- **Pull requests** — GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and Forgejo: review with inline comments and suggestions, CI annotations on the diff, merge, auto-merge, and GitHub issue creation.
- **Worktrees** — worktrees as environments (setup, teardown, merge-back), an integrated terminal with agent tabs, and MCP sessions.
- **Several repositories** — the Workspace's home and **Today**, an inbox of what needs your attention across repositories.

## The Workspace

The sidebar lists the tasks of every open repository, with what each agent is doing: working, waiting for your answer, or your turn. A task goes through three views.

- **Session**: the agent's terminal, or a plain shell. Interrupt an agent, stop it, or continue a conversation that was cut short. GitWand uses the agents installed and signed in on your machine.
- **Files**: everything the task changed since it left its target branch, with the diff, an editor and the commit.
- **Integration**: update from the target, push, open the pull request, follow its checks and merge. Opening and merging from here works on GitHub; for the other forges, use the classic interface.

The Git Tree, the pull request and its review, and the restore points open beside the task. A review comment or a failing check goes to the agent in one click, and you read it before it is sent.

**Conflicts, before they happen.** GitWand simulates in memory the merge of each task with its target, and of the tasks of a repository with one another. The number beside a task counts the files that will need your decision. Only committed work is compared, and it needs Git 2.38 or later.

**You keep control of the agents.**

- **Permission requests**: when Claude Code asks to run a tool, GitWand shows the exact command. Allow it once, or deny it with a reason.
- **Guardrails**: refuse a task's agents `git push`, `git commit`, or both. It is a protection, not a guarantee: an agent that calls `gh` or a forge's API gets past it, and Vibe's commits are not held.
- **Restore points**: with the Time Machine on, GitWand saves the task's files before each agent turn it can see, and takes you back to any of them.

**Or let them work.**

- **Background runs**: one instruction, no terminal, read only or allowed to change the task's files, with limits. Claude Code, Codex (not on Windows yet), Vibe and OpenCode.
- **Actions**: a background run saved under a name. "Fix the CI" and "Address the review comments" are included, and a repository can share its own in `.gitwand/actions/`.
- **Bots**: start an Action when the CI fails on a task's GitHub pull request, within a daily limit, while GitWand is open. Off until you turn them on.

None of these runs can push through git. The [Workspace guide](https://gitwand.app/guide/workspace) covers all of this in detail.

## Desktop app

The features below are described as they appear in the **classic** interface. Both interfaces share the same repositories, settings and conflict engine, and you can switch in the middle of a piece of work. A few features, such as interactive rebase and file history, are only in the classic one today.

### Changes and commits

- Staged, unstaged, untracked and conflicted files, as a list or a file tree, with the diff alongside. Stage, unstage or discard by file, folder, hunk or line.
- **Live Repo**: the working tree refreshes itself when files change on disk.
- Commit with summary and description, signing, git commit templates (imported from `commit.template`), and one commit identity per project. Unpushed commits can be amended from the Git Tree.
- Typing `#` in a commit message lists the repository's open issues and inserts `#N` or `Fixes #N`.
- A local **secrets scanner** checks the staged diff before you commit (cloud and forge tokens, private keys, JWTs, high-entropy strings). Nothing is sent over the network.
- **Commit Review** (optional, AI): a review pass over the staged diff with inline findings, and "Fix with agent" to hand them to a terminal agent.
- Warnings for tracked files that match `.gitignore`; hooks manager; submodule and nested-repository panels.

### History: Git Tree

The **Git Tree** is the main history view: the branch graph with a pinned trunk, stashes, tags, submodule pointers and a WIP row. Click a commit to see its diff; right-click to check out, reset (including `--keep`), branch, tag, cherry-pick (optionally as work in progress), revert, or open an issue from it.

- **Search and filter**: the graph is recomputed to show only matching commits, with branch and author toggles, date separators, `#<PR>` lookup, and natural-language commit search (AI).
- **Combined diffs**: select several commits, consecutive or not, and review what they change together. The diff is computed by replaying them on their common base, and each line shows which commit wrote it.
- **Guided bisect**: start from two commits (or one and `HEAD`), mark Good / Bad / Skip from a banner, and land on the first bad commit. A bisect started in a terminal is picked up too.
- **File history and blame**: `git log --follow`, blame grouped by commit, diff between any two versions of a file.
- **Monorepo Scope**: restrict the graph, search and stats to one package (pnpm, npm/yarn workspaces, Cargo, Nx, Turborepo, Go).

### Diff viewer

Side-by-side or inline, syntax highlighting for 30+ languages, word-level changes, collapsible unchanged regions, minimap, hunk navigation and image diffs. A hunk can be edited directly in the diff. Diffs are computed independently of your personal git config (`diff.external`, `noprefix`, textconv…), so what you see is always the real change.

### Branches and rewriting

- Switch, create (optionally with an AI-suggested name), rename, delete, pin and archive branches from the branch selector.
- **Stacked branches**: record which branch a branch sits on. GitWand detects when a parent moves or is merged (squash merges included) and restacks the whole stack in one `git rebase --onto … --update-refs`, after a preview of every branch that will move. Child PRs are retargeted on GitHub when their parent is merged.
- Interactive rebase, rebase onto any ref, split a commit by hunks, **Absorb** changes into the commit they belong to, merge with or without fast-forward.
- **Time Machine**: automatic snapshots of the repository and a global `⌘Z` / `⇧⌘Z` across commits, merges, rebases, resets, stashes and discards.

### Sync

Push, pull and fetch with ahead/behind counters, background fetch every 30 seconds, optional auto fast-forward after fetch, auto-stash on pull. Force pushes lease the exact remote commit you were shown, so work pushed by someone else after you decided is never overwritten.

### Merges and conflicts

- **Conflict Predictor**: before a merge, rebase or cherry-pick, GitWand simulates it with `git merge-tree` and shows, per file, what it can resolve on its own and what will need you. It can then run the operation and stop only on the hunks that need a human.
- **Merge editor**: three-way view with line numbers and minimap, the engine's proposal with its confidence score and explanation (in your language), per-hunk opt-out, and a full code editor for custom resolutions.
- Tree conflicts (modify/delete, add/delete, both deleted), file-level bulk resolution, and resolution in a scratch worktree that leaves your checkout untouched.
- Optional AI resolution for the remaining hunks: suggestions are validated after merging and staged for your review, never applied on their own.
- **Report** a bad resolution in one click: the form describes the file by its type only, and a secrets scan runs before anything is sent.

### Pull requests and forges

Browse, create, review, check out and merge pull/merge requests on **GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and Forgejo**. The forge is detected from the remote; accounts are set up once in Settings.

- Sign in with the OAuth device flow on GitHub and Azure DevOps. Tokens are kept in the system keychain, and the GitHub workflow works without the `gh` CLI.
- Cross-fork pull requests: open a PR against the fork's parent, and see the ones you opened upstream.
- Review with a GitHub-style keyboard map, viewed-file tracking, inline and multi-line comments, ` ```suggestion ``` ` blocks applied in one click, and a draft queue before submitting Approve / Request changes / Comment.
- CI checks followed live, with failed-check annotations shown in the diff gutter (GitHub, GitLab, Bitbucket).
- Draft → ready, forge-side auto-merge, editing of title and description, AI-written PR descriptions and release notes.
- **GitHub issues**: create an issue from the toolbar, from a commit or from selected diff lines (with a permalink), using the repository's issue templates.

### Today: several repositories at once

**Today** (`⌘L`) is a cross-repository inbox: work in progress, PRs, issues and team activity, sorted by urgency, each with the next action (merge, review, resolve, reply, see the failure). Items can be pinned or snoozed, and native notifications report PR activity.

### Worktrees, terminal and AI agents

- **Worktrees as environments**: a `worktree` section in `.gitwandrc` defines where worktrees go, which ignored files to copy (`.worktreeinclude`), and the `setup`, `teardown` and `url` of each environment. GitWand shows the commands and asks before running them the first time.
- **AI tasks**: one click creates a worktree on a fresh branch from the remote default branch, runs its setup, then starts an agent in it. When the agent is done, **merge back** its work as a merge, a rebase or a squash, through the usual merge preview.
- Removing a worktree stops what runs in it, snapshots its files and runs its teardown. Removed worktrees can be restored from the Time Machine.
- **Integrated terminal** with shell and agent tabs (Claude Code, Codex and the other supported agent CLIs), search, clickable links and unread markers.
- **Agent Sessions** shows active MCP sessions; the MCP catalog installs servers in one click.

### AI, optional and explicit

AI features use the provider you choose: Claude API, any OpenAI-compatible endpoint, Ollama, or a local CLI agent (Claude Code, Codex, opencode, GitHub Copilot CLI, Antigravity), each with its own model. They cover commit, branch, stash and PR messages, release notes, hunk-level review, conflict explanation and resolution, semantic squash, absorb targets, blame context and commit search.

Requests to an endpoint other than your machine, Anthropic or OpenAI need your approval first, and allowed endpoints can be revoked in Settings. CLI agents called by GitWand run with restricted permissions (no shell, no file writes, no MCP servers), so a diff cannot make them act.

### Also included

- **Files** panel: a gitignore-aware file browser with a CodeMirror editor and blame gutter.
- Command palette (`⌘K`), customizable dock and startup view, full-screen views.
- Five languages (English, French, Spanish, Brazilian Portuguese, Simplified Chinese), dark and light themes, stable and beta update channels.
- GitWand works only in the repositories you opened through a window of your system. Settings lists them, and can forget them.
- Quitting or updating asks first when an agent is running or something is not saved.

### Installing

Download the latest build for your platform from [GitHub Releases](https://github.com/devlint/GitWand/releases):

- **macOS** — `.dmg` (Universal: Apple Silicon + Intel, Developer ID signed + Apple-notarized)
- **Linux** — `.AppImage` or `.deb`
- **Windows** — `.msi` or `.exe` (code-signed, see [below](#code-signing-policy))

Or with a package manager:

```bash
# macOS — Homebrew
brew install --cask devlint/tap/gitwand

# Windows — winget
winget install Devlint.GitWand
```

GitWand checks for updates on launch and installs them in one click.

### Running from source

```bash
git clone https://github.com/devlint/GitWand.git
cd GitWand
pnpm install

# Browser dev mode — no Rust needed
cd apps/desktop && pnpm dev:web

# Tauri desktop mode — requires Rust toolchain
# Install Rust: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# Desktop Dev Build (In the apps/desktop/ folder)
pnpm --filter desktop tauri dev

# On linux you may have to run
WEBKIT_DISABLE_COMPOSITING_MODE=1 pnpm --filter desktop tauri dev
```

---

## Conflict resolution engine

GitWand's core engine (`@gitwand/core`) automatically resolves trivial Git merge conflicts. It never touches complex or ambiguous hunks.

### Resolution patterns

GitWand uses a **pattern registry** — the classifier evaluates patterns in priority order, each declaring whether it requires diff3 (base available), diff2, or works on both.

The registry holds **12 patterns**, of which **8 auto-apply**. The other four either propose a resolution you confirm, are opt-in, or hand the hunk back untouched.

| Pattern | Priority | Auto-applies | Description | Typical confidence |
|---|---|---|---|---|
| **same_change** | 10 | Yes | Both branches made the exact same edit | Certain |
| **delete_no_change** | 20 | Yes | One side deleted the block, the other left it untouched | Certain |
| **one_side_change** | 30 | Yes | Only one branch modified the block | Certain |
| **non_overlapping** | 40 | Yes | Additions at different locations in the block | High |
| **whitespace_only** | 50 | Yes | Same logic, different indentation/spacing | High |
| **reorder_only** | 55 | Yes | Same lines, different order, a pure permutation | High |
| **insertion_at_boundary** | 57 | Yes | Pure insertions on both sides, base intact | High |
| **value_only_change** | 60 | Yes | Both sides changed the same scalar (version, hash, timestamp) | High to medium |
| **token_level_merge** | 65 | No, proposes | Disjoint token edits on the same line, merged into a proposal you confirm | Medium |
| **refactoring_aware_merge** | 970 | No, opt-in | Rename or move detected and replayed across the conflict | High |
| **llm_proposed** | 998 | No, opt-in | Model-proposed resolution, validated post-merge | Medium |
| **complex** | 999 | No | Overlapping edits, always surfaced with a full trace | Low |

The confidence column is indicative: every hunk carries a computed `ConfidenceScore` (see below), not a fixed label. `value_only_change`, for instance, scores on the ratio of volatile tokens to total tokens and rejects the hunk outright below its threshold.

**Not a registry pattern:** `generated_file` is a separate reclassification pass that runs after classification. When a hunk's path matches a generated-file glob (lockfiles, bundles, `dist/`, plus anything in `generatedFiles`), the resolver rewrites it to `generated_file` and, by default, declines with an actionable reason rather than guessing — [measured on 1,662 real merges](https://github.com/devlint/GitWand/tree/main/benchmark), auto-merging generated files diverged from what teams actually shipped in almost every case. GitWand tells you to resolve the source file and re-run the installer/build instead. Opt back into the old accept-theirs/semantic-merge behavior with `.gitwandrc`'s `resolveGeneratedFiles: true` or `gitwand resolve --resolve-generated`. `generated_file` appears in `ConflictType` but never in the classifier registry.

### Composite confidence score

Every resolution carries a `ConfidenceScore` object rather than a simple label:

```ts
{
  score: 84,           // 0–100 composite score
  label: "high",       // "certain" | "high" | "medium" | "low"
  dimensions: {
    typeClassification: 90,  // certainty of the detected pattern
    dataRisk: 20,            // risk of data loss if auto-resolved
    scopeImpact: 10,         // impact of change size
  },
  boosters: ["Path matches generated-file pattern: lockfile"],
  penalties: ["Content will be regenerated — theirs assumed more recent"],
}
```

(Shape shown for a `generated_file` hunk with `resolveGeneratedFiles: true` — the default is to decline generated files rather than score and apply them; see the pattern table above.)

Score formula: `score = typeClassification − dataRisk×0.4 − scopeImpact×0.15`

### Format-aware resolvers

For structured files, GitWand uses semantic resolvers before falling back to text matching:

- **JSON / JSONC** — key-by-key merge of nested objects; `package.json` and `composer.json` hunks are merged as fragments.
- **YAML**, **TOML (`Cargo.toml`)**, **`.env`** — key-aware merges.
- **Lockfiles** — `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`. By default GitWand declines generated files and tells you to re-run the installer (see above).
- **Imports (TS/JS)** — merges import blocks by module and binding, and reports clashes (the same name imported twice, `import` vs `import type`, `import` vs `require`).
- **Vue SFC** and **CSS / SCSS / Less** — block-aware merges.
- **Dockerfile** — stage- and instruction-aware merge that respects deletions, reorders and `COPY --from` ordering.
- **Markdown** — section-aware merge by heading.

When no format resolver applies, a tree-sitter structural dispatcher and the text patterns take over. Every merged result goes through a post-merge validation (syntax, residual markers) before it is applied.

### Configurable merge policies

Create a `.gitwandrc` file at the project root to define resolution strategies:

```json
{
  "policy": "prefer-merge",
  "patternOverrides": {
    "*.lock": "prefer-theirs",
    "src/generated/**": "prefer-theirs",
    "CHANGELOG.md": "prefer-ours"
  }
}
```

Available policies: `prefer-ours`, `prefer-theirs`, `prefer-safety`, `prefer-merge`, `strict`.

### Decision trace

Every classification step is logged in a `DecisionTrace` for auditing and debugging:

```
✓ src/config.ts — 3/3 resolved
  L12 [one_side_change] certain — Only the incoming branch modified this block.
  L25 [same_change] certain — Both branches made the exact same edit.
  L41 [value_only_change:json] high — Scalar value updated on one side (version field).
```

---

## CLI

[![npm](https://img.shields.io/npm/v/@gitwand/cli?color=22c55e&label=%40gitwand%2Fcli)](https://www.npmjs.com/package/@gitwand/cli)

```bash
# Use directly with npx
npx @gitwand/cli resolve

# Or install globally
npm install -g @gitwand/cli
```

```bash
gitwand resolve              # Resolve all conflicted files in the repo
gitwand resolve --dry-run    # Preview without writing
gitwand resolve --verbose    # Detailed decision trace
gitwand resolve --ci         # CI mode: JSON output + semantic exit codes
gitwand status               # Show conflict status per file
gitwand preview --onto=main  # Predict conflicts before a merge, rebase or cherry-pick
gitwand scan                 # Scan staged changes for secrets
gitwand conventions          # Learn this repo's merge conventions from its own history
```

### Enriched JSON output

The `--ci` / `--json` flag returns a full structured report with composite confidence scores, decision traces, and pending hunks for LLM-assisted resolution:

```json
{
  "version": "0.1.0",
  "timestamp": "2026-04-14T12:00:00.000Z",
  "summary": {
    "files": 2,
    "totalConflicts": 5,
    "autoResolved": 4,
    "remaining": 1,
    "allResolved": false
  },
  "files": [
    {
      "path": "src/config.ts",
      "totalConflicts": 3,
      "autoResolved": 3,
      "remaining": 0,
      "validation": {
        "isValid": true,
        "hasResidualMarkers": false,
        "syntaxError": null
      },
      "resolutions": [
        {
          "line": 15,
          "type": "one_side_change",
          "resolved": true,
          "explanation": "Only one side modified this block",
          "confidence": {
            "score": 95,
            "label": "certain",
            "typeClassification": 100,
            "dataRisk": 5,
            "scopeImpact": 10
          },
          "trace": {
            "selected": "theirs",
            "hasBase": true,
            "summary": "One-side change detected — incoming accepted.",
            "steps": ["..."]
          }
        }
      ],
      "pendingHunks": []
    }
  ]
}
```

The `pendingHunks` array gives AI agents and CI scripts everything they need to handle the conflicts that GitWand can't auto-resolve — the ours/theirs/base content, the classification trace, and the confidence breakdown.

---

## MCP Server

[![npm](https://img.shields.io/npm/v/@gitwand/mcp?color=22c55e&label=%40gitwand%2Fmcp)](https://www.npmjs.com/package/@gitwand/mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-listed-22c55e)](https://registry.modelcontextprotocol.io/?search=gitwand)

GitWand ships an MCP (Model Context Protocol) server that exposes its conflict resolution engine to AI agents — Claude Code, Claude Desktop, Cursor, Windsurf, and any MCP-compatible client.

### Setup

Add this to your MCP client configuration (e.g. `claude_desktop_config.json` or `.claude/settings.json`):

```json
{
  "mcpServers": {
    "gitwand": {
      "command": "npx",
      "args": ["-y", "@gitwand/mcp"]
    }
  }
}
```

The server defaults to the working directory of the client. To pin it to a specific repo, add `"--cwd", "/absolute/path/to/repo"` to the `args` array. With Claude Code, install in one line:

```bash
claude mcp add gitwand -- npx -y @gitwand/mcp
```

### Tools

| Tool | Description |
|------|-------------|
| `gitwand_status` | List conflicted files with their complexity and auto-resolvability |
| `gitwand_resolve_conflicts` | Auto-resolve trivial conflicts, return DecisionTrace + pendingHunks |
| `gitwand_preview_merge` | Dry-run resolution — stats and risk assessment without writing files |
| `gitwand_explain_hunk` | Explain why a specific hunk was classified its type (full trace + context) |
| `gitwand_apply_resolution` | Apply a custom (LLM-provided) resolution to a specific complex hunk |
| `gitwand_resolve_hunk` | Ask the connected agent to propose a resolution for one pending hunk (ours/theirs/base + trace returned) |
| `gitwand_resolve_hunk_llm` | Validate an LLM-proposed resolution through the post-merge gate, then apply it to disk |
| `gitwand_create_issue` | Preview (default) or file a GitHub issue on `origin` or its fork parent through `gh`, after a secrets scan |

### Resources

| URI | Description |
|-----|-------------|
| `gitwand://repo/conflicts` | Current conflict state — files, counts, types |
| `gitwand://repo/policy` | Active `.gitwandrc` configuration |
| `gitwand://hunk/{file}/{line}` | Raw hunk content for a specific conflict |

### The human ↔ LLM collaboration loop

The MCP server enables a powerful workflow where GitWand handles the trivial conflicts automatically and the LLM tackles the complex ones:

1. **LLM calls `gitwand_preview_merge`** — sees how many conflicts exist and how many GitWand can handle
2. **LLM calls `gitwand_resolve_conflicts`** — GitWand auto-resolves the easy ones, returns `pendingHunks` for the rest
3. **LLM reads the `pendingHunks`** — each one contains ours/theirs/base content and a full decision trace
4. **LLM calls `gitwand_apply_resolution`** for each pending hunk — writes its resolution directly

### Claude Code slash commands

GitWand also ships `.claude/commands/` for Claude Code:

```bash
/resolve   # Full conflict resolution workflow
/preview   # Merge preview and risk assessment
```

---

## VS Code extension

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-Marketplace-22c55e)](https://marketplace.visualstudio.com/items?itemName=Gitwand.gitwand-vscode)

The extension brings the engine into the editor: a CodeLens above each conflict (`Resolve` or `Complex conflict`), diagnostics in the Problems panel, a status bar counter (`3/5 resolvable`) and commands to resolve the current file or every open file. Install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=Gitwand.gitwand-vscode).

---

## Architecture

```
gitwand/
├── packages/
│   ├── core/       @gitwand/core — Resolution engine (TypeScript, browser-safe)
│   │               parser, resolver, classifier, format resolvers,
│   │               confidence scoring, tree-sitter structural dispatch
│   ├── cli/        @gitwand/cli — Command-line interface
│   ├── mcp/        @gitwand/mcp — MCP server (stdio transport)
│   │               tools (8), resources (3), Claude Code commands
│   └── vscode/     VS Code extension — CodeLens, diagnostics, status bar
├── apps/
│   └── desktop/    Tauri 2 + Vue 3 desktop app
│                   src-tauri/  Rust backend (git commands, IPC, libgit2)
│                   src/        Vue frontend (stores, composables, panels)
└── .claude/
    └── commands/   Claude Code slash commands (/resolve, /preview)
```

The core engine is framework-agnostic and usable as a library:

```ts
import { resolve } from "@gitwand/core";

const result = resolve(conflictedContent, "src/app.ts");
console.log(`${result.stats.autoResolved}/${result.stats.totalConflicts} resolved`);

// With options
const result = resolve(content, "package.json", {
  policy: "prefer-merge",
  minConfidence: "medium",
  patternOverrides: { "*.lock": "prefer-theirs" },
});
```

---

## Development

```bash
git clone https://github.com/devlint/GitWand.git
cd GitWand
pnpm install
pnpm build          # Build all packages
pnpm test           # Tests across all workspaces
```

### Running benchmarks

```bash
cd packages/core
pnpm test:bench     # vitest bench — ops/s per fixture size
```

Baseline results on Apple M-series:

| Input | Throughput |
|---|---|
| 1 conflict / ~30 lines | ~249 000 ops/s |
| 5 conflicts / ~140 lines | ~40 000 ops/s |
| 50 conflicts / ~1350 lines | ~4 500 ops/s |
| JSON/Markdown format-aware | ~137 000 ops/s |

### Internationalization

GitWand uses a zero-dependency type-safe i18n system across five languages — English (`en`, default), French (`fr`), Spanish (`es`), Brazilian Portuguese (`pt-BR`), and Simplified Chinese (`zh-CN`). `en.ts` is the canonical reference, defined with `as const`; the `Locale` and `LocaleKey` types are derived from it, so every other locale must match its structure — TypeScript enforces it. The `useI18n()` composable provides `t(key, ...args)` with dotted key resolution and positional interpolation. OS language is auto-detected; users can override in Settings.

---

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for the full phased plan — upcoming features, competitive analysis, and shipped version history.

---

## Code signing policy

Windows builds of GitWand are code-signed. Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

| Role | Member |
|------|--------|
| Committers / Reviewers | [Laurent Guitton](https://github.com/devlint) |
| Approvers | [Laurent Guitton](https://github.com/devlint) |

This program will not transfer any information to other networked systems unless specifically requested by the user.

---

## License

MIT — [Laurent Guitton](https://github.com/devlint)

---

[![Gitwand — listed on Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/io-github-devlint-gitwand?utm_source=badge)
