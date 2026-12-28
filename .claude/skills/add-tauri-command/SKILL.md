---
name: add-tauri-command
description: "Use this skill when the user wants to expose a Rust feature to the Vue frontend, add a Tauri IPC command, invoke something from a Vue component, or wire up any backend/frontend communication via Tauri's invoke bridge."
---

# Skill : add-tauri-command

**Objectif :** une commande Rust utilisable depuis Vue, sûre, avec le même comportement
dans l'app et dans `dev:web`, en un seul commit.

**Points de passage** (`apps/desktop/`) : `src-tauri/src/commands/<domaine>.rs`,
`generate_handler!` dans `src-tauri/src/lib.rs`, le wrapper de `src/utils/backend.ts`,
`src/utils/commandRegistry.ts`, la route de `dev-server.mjs`, `map/domains.mjs`.

**Limites :** les règles de sécurité et d'IPC d'`AGENTS.md` ; permission Tauri minimale
pour un programme externe ; gros résultats tronqués ou paginés.

**Accepté quand :** un test sur un vrai dépôt couvre le succès et le refus d'un chemin ou
d'un nom hostile ; `commandRegistry.test.ts`, `appMap.test.ts`, `cargo test` du module et
`vue-tsc` passent ; la parité passe si la sortie est déterministe.
