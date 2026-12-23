---
name: release
description: "Guide a clean GitWand release end-to-end: bump version, update CHANGELOG, commit, tag, and push. Trigger on: make a release, bump version, publish to npm, ship a new version, create a git tag, update CHANGELOG, release desktop, release CLI, release packages."
---

# Skill : release

**Objectif :** une version cohérente partout, publiée seulement après l'accord de Laurent.

**Avant de demander l'accord, en autonomie :** sur une branche, `CHANGELOG.md`,
`ROADMAP.md`, `website/changelog.md` (récit, sans contradiction), annonce de la home dans
les 5 langues (`badge` de `website/.vitepress/theme/HomeLanding.vue`) si c'est une version
mineure, article de blog s'il y en a un, carte de l'app dans son propre commit, puis
`./scripts/bump-version.sh X.Y.Z`.

**Accepté quand :** suites complètes, build et site passent une fois sur le commit final ;
la date et les versions concordent.

**Accord obligatoire** pour le push, la fusion et le tag, en les nommant. Ensuite, pousser
seulement `vX.Y.Z`, jamais `--tags`.

**Publié quand :** les workflows sont verts, `latest.json` et gitwand.app/update donnent la
version, npm et le registre MCP aussi ; Homebrew, AUR et winget sont suivis.

L'extension VS Code a sa propre version : `packages/vscode/CLAUDE.md`.
