# Preview merge conflicts before merging

Report the risk of merging a branch, without touching the working tree, index or HEAD.

Run `npx @gitwand/cli preview --branch=<name> --json` (`--onto=<ref>` for a rebase,
`--commit=<sha>` for a cherry-pick). Exit 1 means conflicts are predicted.

Give: files in conflict, what GitWand can resolve, the hunks that need a decision and why,
and your recommendation. Do not start the merge unless asked.
