---
name: add-pattern
description: >
  Add a new conflict-resolution pattern to GitWand core. Use this skill
  whenever someone wants to add a pattern, resolution rule, new conflict case,
  new heuristic, teach the resolver to handle a new kind of conflict
  automatically, or extend the pattern registry with a new ConflictType.
---

# Skill: add-pattern

**Goal:** a new conflict pattern that resolves only what it can prove safe. A false
positive is worse than a missed resolution.

Deduce name, trigger, strategy, priority and scores from the request and the neighbouring
patterns. Ask only if the merged output itself is ambiguous.

**Touch points** (`packages/core/src`): `types.ts` (`ConflictType`), `patterns/<name>.ts`,
`classifier.ts` (`PATTERNS` and `buildSummary`; `complex` stays last),
`resolver/assemble.ts`, `explanation-keys.ts`, then each
`apps/desktop/src/locales/explain/<code>.ts`.

**Accepted when:**
- at least 5 cases resolve and 5 must not, with diff3, diff2 and empty lines;
- the core suite and the desktop type-check pass;
- the golden funnel and the corpus show no new wrong resolution (give before/after);
- `pnpm bench` before/after shows no regression;
- priority and scores are justified in a comment.

The engine is TypeScript only: no Rust counterpart, no parity run.
