# Resolve Git conflicts with GitWand

Finish the current merge or rebase with both sides' intent kept.

Use `npx @gitwand/cli resolve --json`, then settle the hunks left from `pendingHunks` and
the code around them. Check GitWand's own resolutions too.

Done when: no marker is left, the tests of the touched files pass once, and only the
resolved files are staged. Ask if two intents really exclude each other. Commit only if
asked.
