@../CLAUDE.md

# Frontend Vue 3 — apps/desktop/src/

## Structure

```
src/
├── components/         # 30+ composants Vue (MergeEditor, DiffViewer, PrDetailView, etc.)
├── composables/        # 157 composables, compte à jour dans docs/v4/app-map.md (useGitWand, useMergePreview, useAIProvider, etc.)
├── utils/              # Utilitaires (backend.ts, diffMode, highlight, patchBuilder, dagLayout…)
├── locales/            # i18n (en.ts, fr.ts, es.ts, pt-BR.ts, zh-CN.ts, explain/, workspace/)
├── assets/             # Images, styles globaux
├── App.vue             # Composant racine
└── main.ts             # Entry point
```

## UI — Un seul système de boutons

Un bouton prend `.btn` et un niveau (`assets/main.css` ; `ws-btn--*` dans `workspace/`), ou `.bm-btn` dans le pied d'un `BaseModal`. Pas de nouvelle classe locale (`.xxx-btn`), pas de règle sur `.btn` ou `.bm-btn` ailleurs que là où ils sont définis : `buttonSystem.test.ts` les refuse. L'existant est dans `buttonSystem.allow.json`, qui ne fait que raccourcir.

## UI — Forme des boutons

Ne **jamais** créer de bouton totalement arrondi (pilule / `border-radius: var(--radius-pill)` / `border-radius: 9999px`). Tous les boutons doivent être des carrés arrondis : utiliser `--radius-sm`, `--radius-md` ou `--radius-lg`.

## Architecture — Composables vs Composants

Séparation stricte :

- **Composables** (`composables/`) — logique métier : appels IPC, état git, IA, persistence
- **Composants** (`components/`) — rendu et interactions UI uniquement, pas de logique métier

Pas de Pinia/Vuex. Les stores sont des composables avec `ref`/`reactive` au niveau module.

## Règles communes

`<script setup>`, synchronisation des settings, i18n et lecture des diffs : voir `AGENTS.md`.

## IPC Bridge — utils/backend.ts

`utils/backend.ts` est le **point d'entrée unique** pour toutes les communications avec le backend Rust.

```typescript
// ✅ Toujours importer depuis backend.ts
import { gitStatus, readFile, writeFile } from '@/utils/backend'

// ❌ Jamais invoker Tauri directement dans les composants/composables
import { invoke } from '@tauri-apps/api/core' // INTERDIT dans src/
```

Quand une nouvelle commande Rust est ajoutée, sa déclaration typée doit être ajoutée dans `backend.ts` dans la même PR.

## Sécurité — DOMPurify

Tout contenu HTML user-generated DOIT passer par `useSafeHtml.ts` (wrapper DOMPurify) avant d'être injecté via `v-html`.

Cas concernés : descriptions de PR, corps de commits avec markdown, contenu venant de l'API GitHub.

```typescript
// ✅ Correct
const { safeHtml } = useSafeHtml(rawMarkdown)
// <div v-html="safeHtml" />

// ❌ JAMAIS
// <div v-html="rawMarkdown" />
```

## Highlight.js et Tree-sitter

- Syntax highlighting via `highlight.js` (30+ langages) — `utils/highlight.ts` + `utils/diffHighlight.ts`
- Parsing structurel via `web-tree-sitter` (grammaires WASM dans `public/`)
- Les grammaires WASM sont lazy-loadées — ne pas les importer directement, utiliser les helpers existants

## Composables principaux

| Composable | Rôle |
|---|---|
| `useGitWand.ts` | Orchestration résolution conflits |
| `useMergePreview.ts` | Simulation merge avant commit |
| `useMergeRisk.ts` | Prédiction risque de conflit |
| `useAIProvider.ts` | Config provider IA (Claude/OpenAI/Ollama) |
| `useSettings.ts` | Persistence paramètres utilisateur |
| `useRepoTabs.ts` | Multi-repo tabs |
| `useInteractiveRebase.ts` | Rebase interactif |
| `useSplitCommit.ts` | Split commit par hunks |

## Tests Vitest

- Environnement : `node` par défaut (voir `vite.config.ts`) ; les fichiers qui touchent réellement le DOM (`document.`/`window.`/`HTMLElement`/`createElement`/`matchMedia`/`getComputedStyle`, ou un import transitif qui le fait) ajoutent `// @vitest-environment jsdom` en tête de fichier
- Les composables ont leurs tests dans `composables/__tests__/`
- Préférer les tests de composables aux tests de composants avec mocks lourds
