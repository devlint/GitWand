---
name: add-resolver
description: >
  Add a format-specific resolver to GitWand core. Use this skill whenever
  someone wants to add support for a new file format, file extension, lockfile,
  config file type, or format-specific conflict resolution strategy. Triggers:
  "add resolver for .prisma", "handle composer.lock conflicts", "resolve .tf
  files", "new format support", "add lockfile resolver", "teach GitWand about
  X files".
---

# Skill: add-resolver

**Goal:** conflicts in a new file format resolved by its structure, never by losing
content. Model it on the closest file in `packages/core/src/resolvers/`.

**Touch points:** the resolver, and in `resolvers/dispatcher.ts` its detection, import,
route (most specific first) and `resolverUsed`; the list in `packages/core/CLAUDE.md`.

**Limits:** no Node.js import; a parse failure returns `lines: null` with a reason, never
throws. Confidence: lockfile 0.95, structured config 0.85–0.90, source code 0.70–0.80.

**Accepted when:** at least 5 cases pass (resolved, unresolvable, minimal file, two real
conflicts), no neighbouring format changes resolver, and the core suite passes.
