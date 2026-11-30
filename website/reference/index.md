---
title: 'GitWand reference — core API, configuration and CLI commands'
description: 'Reference for GitWand: the @gitwand/core API for programmatic conflict resolution, the main .gitwandrc options, and every CLI command with its options and exit codes.'
---

# Reference

| Reference | What it covers |
|---|---|
| [Core API](/reference/core-api) | `@gitwand/core`: resolving and classifying conflicts from code, types, confidence scores and policies. Runs in the browser, Node and Tauri |
| [Configuration](/reference/config) | `.gitwandrc`: policies, per-glob overrides, generated files, merge context, confidence thresholds, worktrees, the secrets scanner |
| [CLI commands](/reference/cli-commands) | Every `gitwand` command — `resolve`, `status`, `preview` (predict a rebase or merge), `scan` (secrets), `conventions`, `advent`: options, output formats and exit codes for scripts and CI |

The opt-in model for unresolved hunks is set up in the [LLM fallback guide](/guide/llm-fallback). New to GitWand? Start with the [guide](/guide/).
