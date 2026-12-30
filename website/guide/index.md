---
title: 'GitWand guide — desktop app, CLI, VS Code, MCP and AI'
description: 'How to install and use GitWand: the desktop Git client, the CLI for CI, the VS Code extension, the MCP server for AI agents, and how the conflict engine decides.'
---

# Guide

GitWand is one conflict engine behind four entry points. Start with [Getting Started](/guide/getting-started), then pick the one that fits how you work.

## Install and use

| Guide | What it covers |
|---|---|
| [Getting Started](/guide/getting-started) | Install the desktop app, the CLI or the VS Code extension on macOS, Linux or Windows |
| [The Workspace](/guide/workspace) | GitWand 4's task interface: agents side by side, conflicts seen before the merge, permissions, guardrails, background runs |
| [Classic interface](/guide/desktop) | The desktop app by repository: diffs, hunk staging, Git Tree, branches, worktrees, PR review |
| [CLI](/guide/cli) | `gitwand resolve` and `status` in a terminal, a Git hook or CI, with exit codes (`preview`, `scan` and the other commands in the [CLI reference](/reference/cli-commands)) |
| [VS Code extension](/guide/vscode) | Conflicted hunks as CodeLens and diagnostics, resolved in one click |
| [MCP server](/guide/mcp) | Conflict resolution for Claude Code, Cursor, Windsurf and any MCP client |
| [AI integrations](/guide/ai) | Claude Code, the Anthropic API, OpenAI-compatible endpoints or Ollama for commit messages, PR descriptions and explanations |

## How conflicts are resolved

- [How GitWand resolves merge conflicts](/guide/conflict-resolution) — parsing, base recovery, the pattern registry, confidence scoring and the decision trace
- [LLM fallback](/guide/llm-fallback) — the opt-in model for the hunks no deterministic pattern settles

## See also

- [Reference](/reference/) — the core API, the `.gitwandrc` options and every CLI command
- [Fix a conflict](/fix/) — practical guides indexed by the message git printed
