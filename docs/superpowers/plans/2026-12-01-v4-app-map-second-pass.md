# v4 App Map, Second Pass — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the app map a maintained artefact: a generator in the repo, every frontend file and Tauri command filed under a domain, a v4 fate per view, bundle weight per domain, and a CI test that refuses a tree the declaration does not cover.

**Architecture:** A hand-written declaration (`apps/desktop/map/domains.mjs`) names domains, membership, test notes and fates. Pure `.mjs` modules scan the tree (string and import matching, no build), resolve the declaration against it, and render JSON and Markdown; a thin CLI writes the files. Weights come from a Vite plugin that is off unless `GITWAND_BUNDLE_STATS=1`.

**Tech Stack:** Node ≥ 22.13 ESM (`.mjs`, JSDoc types, no new dependency), Vitest (environment `node`), Vite/Rollup plugin API.

**Spec:** `docs/superpowers/specs/2026-12-01-v4-app-map-second-pass-design.md` — read it first; this plan argues from it.

## Global Constraints

- No change to app behaviour, no file moved, no command renamed.
- No new dependency. Everything except weights runs from a clean checkout without `pnpm build`.
- `src/utils/commandRegistry.ts` stays the single source for command → dev-server route; the map reads it (and `commandRegistryParse.ts`) and restates nothing.
- All paths in data and output are POSIX, relative to `apps/desktop/src` for frontend files and to `apps/desktop/src-tauri/src` for Rust modules.
- Domain ids, exactly: `repository`, `history`, `diff`, `merge`, `forges`, `ai`, `worktrees`, `terminal`, `settings`, `shell`, `shared`.
- Fates, exactly: `keep`, `rehome` (requires `to`), `replace` (requires `by`), `remove` (requires `note`). `to` ∈ `sidebar`, `session`, `files`, `integration`, `integrate`, `instrument`, `palette`, `settings`.
- Generated `docs/v4/app-map.{json,md}` are a snapshot: not compared byte for byte in CI.
- Repo rules: AGENTS.md and `apps/desktop/CLAUDE.md` apply; commits follow the existing `type(scope): subject` style; work happens in `.worktrees/v4-app-map` on branch `v4/app-map`.
- The CLI is run as `node --experimental-strip-types scripts/app-map.mjs` (the flag lets it import the two registry `.ts` files on Node 22.13–22.17; checked on this tree: both files import cleanly).

## Review Focus

1. **A command name contained in another** (`git_log` / `git_log_file`): a caller is counted only when the whole string literal equals the command name. → Task 1.
2. **`#[tauri::command]` functions that are not registered** (`gl_merge_mr_inner` and friends appeared as commands in the first pass): the command list is what `generate_handler!` registers in `lib.rs`; an attribute with no registration is reported apart, not filed. → Task 1.
3. **A file matched twice**: by an exact entry and a glob of the *same* domain it is fine; by two domains it is an error naming both. → Task 2.
4. **Windows checkouts**: `readdir` yields backslashes; every scanned path is normalised to `/` before matching, so the test passes on a Windows contributor's machine. → Task 1.
5. **Rollup module ids that are not files** (`\0`-prefixed virtual modules, `Foo.vue?vue&type=style…` queries, ids outside the repo): queries are stripped and folded into their file; virtual and unresolvable ids land in an `other` line, never dropped, so per-chunk sums still equal the chunk size. → Task 5.

---

## File structure

| File | Responsibility |
|---|---|
| `apps/desktop/map/scan.mjs` | Read the tree: source files, commands, importers, callers, lines, tests. Pure given a reader. |
| `apps/desktop/map/resolve.mjs` | Match a declaration against a scan; return assignments and errors. |
| `apps/desktop/map/domains.mjs` | The declaration: `DOMAINS`, `FATES`. Hand-written data only. |
| `apps/desktop/map/render.mjs` | Build the map object and render Markdown. |
| `apps/desktop/map/weights.mjs` | Fold per-module bundle stats by domain. |
| `apps/desktop/map/bundleStatsPlugin.mjs` | Vite plugin writing `dist/.vite/modules.json` when enabled. |
| `apps/desktop/map/fsTree.mjs` | The one module that touches `fs`: builds the reader the others take. |
| `apps/desktop/scripts/app-map.mjs` | CLI: default run writes the map; `--weights` writes weights. |
| `apps/desktop/src/__tests__/appMap.test.ts` | The CI check on the real tree. |
| `apps/desktop/map/__tests__/*.test.ts` | Unit tests on synthetic trees. |

`vite.config.ts` `test.include` is `["src/**/*.test.ts"]`: add `"map/**/*.test.ts"` in Task 1.

---

### Task 1: Scan the tree

**Files:**
- Create: `apps/desktop/map/scan.mjs`, `apps/desktop/map/fsTree.mjs`
- Modify: `apps/desktop/vite.config.ts` (`test.include`)
- Test: `apps/desktop/map/__tests__/scan.test.ts`

**Interfaces:**
- Produces:
  - `type Tree = { files: string[]; read(path: string): string }` — `files` are POSIX paths relative to `apps/desktop`, covering `src/**` and `src-tauri/src/**`.
  - `fsTree(desktopRoot: string): Tree` (in `fsTree.mjs`).
  - `scan(tree: Tree, registry: Record<string, {route?: string; desktopOnly?: string}>, parse: { findRegisteredCommands(libRs: string): string[] }): Scan`
  - `type Scan = { sources: SourceFile[]; commands: Command[]; unregistered: string[] }`
  - `type SourceFile = { path: string; kind: "component"|"composable"|"other"; loc: number; test: boolean; eager: string[]; lazy: string[] }` — `path` relative to `src`; `eager`/`lazy` are importer paths; test files, `*.d.ts`, `test-setup.ts`, `test-utils/**`, `assets/**` and `locales/**` JSON are not sources (locale `.ts` files are).
  - `type Command = { name: string; module: string; registry: "route"|"gap"|"desktopOnly"|null; callers: string[] }` — `module` relative to `src-tauri/src`; `gap` when `desktopOnly` starts with `GAP:`.

- [ ] **Step 1: Write the failing tests** on in-memory trees (`{ files, read }` built from an object literal):

```ts
it("counts a caller only when the literal equals the command name", () => {
  // lib.rs registers git_log and git_log_file; a.ts has invoke("git_log_file")
  expect(cmd("git_log").callers).toEqual([]);
  expect(cmd("git_log_file").callers).toEqual(["utils/a.ts"]);
});
it("lists registered commands only and reports unregistered attributes apart", () => {
  // gitlab.rs has #[tauri::command] on gl_merge_mr and gl_merge_mr_inner; lib.rs registers gl_merge_mr
  expect(names).toEqual(["gl_merge_mr"]);
  expect(scan.unregistered).toEqual(["gl_merge_mr_inner"]);
});
it("finds the module of a command declared over several lines and with pub(crate) async fn", …);
it("separates static importers from import() importers, resolving relative paths with and without extension", …);
it("marks test: true for Foo.vue when __tests__/Foo.test.ts or __tests__/Foo.bar.test.ts exists", …);
it("normalises backslash paths", () => {
  // files: ["src\\components\\A.vue"]
  expect(scan.sources[0].path).toBe("components/A.vue");
});
it("ignores a command name that appears only in a comment or in a test file", …);
```

- [ ] **Step 2: Run** `cd apps/desktop && pnpm vitest run map/__tests__/scan.test.ts` — expected: FAIL, module not found.
- [ ] **Step 3: Implement `scan` and `fsTree`.** Command module = the Rust file whose comment-stripped text has `#[tauri::command]` followed by `fn <name>` (reuse `stripRustCommentsAndStrings` semantics by passing it through `parse` if needed: extend the `parse` parameter rather than re-implementing). Callers = non-test frontend files containing `"<name>"`, `'<name>'` or `` `<name>` `` as a whole literal.
- [ ] **Step 4: Run the tests** — expected: PASS.
- [ ] **Step 5: Sanity run on the real tree** (throwaway `node --experimental-strip-types -e`): print `commands.length`, `sources` per kind, `unregistered`. Expected near 353 commands (minus unregistered), 106 components (+ `App.vue`), 157 composables. Note the numbers in the commit body.
- [ ] **Step 6: Commit** — `feat(map): scan frontend sources and Tauri commands`.

### Task 2: Resolve a declaration

**Files:**
- Create: `apps/desktop/map/resolve.mjs`
- Test: `apps/desktop/map/__tests__/resolve.test.ts`

**Interfaces:**
- Consumes: `Scan` (Task 1).
- Produces:
  - `type Declaration = { DOMAINS: Record<string, Domain>; FATES: Record<string, Fate> }`
  - `type Domain = { title: string; files: string[]; rustModules?: string[]; commands?: string[]; tests: { unit: string; parity: string; devWeb: string; devWebCannot: string; packagedOnly: string } }`
  - `type Fate = { fate: "keep"|"rehome"|"replace"|"remove"; to?: string; by?: string; note?: string; reviewed: boolean }`
  - `resolve(declaration: Declaration, scan: Scan): { fileDomain: Map<string,string>; commandDomain: Map<string,string>; errors: string[] }`
  - Glob: `*` matches any run of characters except `/`; nothing else is special.

- [ ] **Step 1: Write the failing tests**, one per error, each asserting the exact message:

| Case | Message |
|---|---|
| file in no domain | ``components/X.vue has no domain — add it to apps/desktop/map/domains.mjs, then run `pnpm app-map` `` |
| file matched by two domains | `components/X.vue is in two domains: diff, merge` |
| command in no domain | ``git_x (commands/ops.rs) has no domain — add it to apps/desktop/map/domains.mjs, then run `pnpm app-map` `` |
| command listed in two domains, or listed while its module is in `rustModules` of another | `git_x is in two domains: diff, merge` |
| `files` entry or glob matching nothing | `merge.files: "components/Gone.vue" matches no file` |
| `rustModules` / `commands` entry that does not exist | `merge.commands: "git_gone" is not a registered command` |
| unknown domain id, or one of the eleven missing | `unknown domain "foo"` / `domain "terminal" is missing` |
| `.vue` file with no fate | `components/X.vue has no fate` |
| fate for a file that does not exist | `FATES: "components/Gone.vue" matches no component` |
| `rehome` without valid `to`, `replace` without `by`, `remove` without `note`, unknown fate | `components/X.vue: rehome needs "to" (sidebar, session, files, integration, integrate, instrument, palette, settings)` etc. |

Plus: an exact entry and a glob of the same domain matching one file is not an error; a command listed under `commands` of the domain that also owns its module is not an error; test files are never required.

- [ ] **Step 2: Run** — FAIL. **Step 3: Implement `resolve`.** A per-command entry overrides nothing: a module is either whole in `rustModules` or absent from every `rustModules` and filed command by command. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(map): resolve a domain declaration against the tree`.

### Task 3: The declaration and the CI check

**Files:**
- Create: `apps/desktop/map/domains.mjs`, `apps/desktop/src/__tests__/appMap.test.ts`

**Interfaces:**
- Consumes: `fsTree`, `scan`, `resolve`.
- Produces: `DOMAINS`, `FATES` (shapes of Task 2), complete for the real tree.

- [ ] **Step 1: Write the check** (`appMap.test.ts`, header comment in the style of `commandRegistry.test.ts`):

```ts
const s = scan(fsTree(root), COMMAND_REGISTRY, parse);
const r = resolve({ DOMAINS, FATES }, s);
it("files every source file, command and component", () => expect(r.errors).toEqual([]));
it("scans a real tree", () => {           // guards a scan that silently found nothing
  expect(s.commands.length).toBeGreaterThan(300);
  expect(s.sources.filter((f) => f.kind === "component").length).toBeGreaterThan(90);
});
```

- [ ] **Step 2: Run** `pnpm vitest run src/__tests__/appMap.test.ts` — FAIL with the full list of unfiled items. That list is the work queue.
- [ ] **Step 3: Classify.** Fill `DOMAINS` until the list is empty. Rules:
  - Follow the roadmap's domain titles (ROADMAP.md, "The map") and the spec's definitions of `shell` and `shared`.
  - `shared` only for files imported by at least two domains other than `shell`; otherwise the file belongs to its one user.
  - Rust: assign whole modules through `rustModules` wherever every command agrees (the five forge modules → `forges`; `ai.rs`, `ai_http.rs` → `ai`; `terminal.rs` → `terminal`; `worktree*.rs`, `scratch.rs` → `worktrees`…). File `ops.rs` and any other mixed module command by command.
  - `tests`: five lines per domain. Sources: the parity suite (`vitest.config.parity.ts` targets), the `*.devserver.test.ts` files, ROADMAP.md "Real-machine checklist" and the `dev:web` limits it records (`spawnSync` AI calls, CRLF in diffs, GitLab/Azure untested for real). Write "none" rather than leaving a level vague.
  - Comment any non-obvious filing in one line above the entry.
- [ ] **Step 4: Propose fates** for every `.vue` file, all `reviewed: false`, from the roadmap's model and the mockups' frame (task sidebar; Session / Files / Integration; Integrate across tasks; instruments: graph, restore points, guardrails, PR & CI; palette: stash, tags, submodules, bisect, release notes, new issue). Fixed by the spec and roadmap: `App.vue` → `replace`, by "the workspace shell"; `RepoTabStrip`, `RepoTabBar`, `AppDock`, `AppHeader` → `replace`, by "the task sidebar"; the seven merge-flow components (`MergePreviewPanel`, `ResolutionPreviewPanel`, `MergeEditor`, `MergeApplyReport`, `ResolveAutoSummaryModal`, `MergeBackDialog`, `MergeSuccessModal`) → `replace`, by "the merge surface (v4.1)"; `FileExplorerPanel` → `rehome` to `files`; `TerminalPanel` → `rehome` to `session`; `WorktreeManager` → `replace`, by "the worktrees view". Give a `note` wherever the choice is a guess.
- [ ] **Step 5: Run the check** — PASS. Run `pnpm test` in `apps/desktop` — PASS, no other suite affected.
- [ ] **Step 6: Commit** — `feat(map): file every source file and command under a domain, propose v4 fates`.

### Task 4: Generate the map

**Files:**
- Create: `apps/desktop/map/render.mjs`, `apps/desktop/scripts/app-map.mjs`
- Modify: `apps/desktop/package.json` (script `"app-map": "node --experimental-strip-types scripts/app-map.mjs"`), `docs/v4/app-map.json`, `docs/v4/app-map.md` (regenerated)
- Test: `apps/desktop/map/__tests__/render.test.ts`; extend `appMap.test.ts`

**Interfaces:**
- Consumes: `Scan`, `resolve` result, `Declaration`; optionally `Weights` (Task 5, may be `null`).
- Produces:
  - `buildMap(scan, resolved, declaration, meta: { commit: string }): AppMap`
  - `type AppMap = { generatedFrom: string; domains: Record<string, DomainMap>; unregistered: string[]; sharedRuleBreaks: string[] }`
  - `type DomainMap = { title; tests; components: Item[]; composables: Item[]; others: Item[]; commands: Command[]; totals: { components, composables, others, commands, commandsWithoutRoute, filesWithoutTest, loc }; importsFrom: Record<string, number> }` where `Item = SourceFile & { fate?: Fate }`. Keys and arrays sorted (domains in the Global Constraints order, items by path).
  - `renderMarkdown(map: AppMap, weights: Weights | null): string`

- [ ] **Step 1: Write the failing tests** on a synthetic three-domain scan: totals per domain; `commandsWithoutRoute` counts `gap` and `null`, not `desktopOnly`; `importsFrom` counts files of domain A importing files of domain B, excluding A itself; `sharedRuleBreaks` lists a `shared` file imported by fewer than two non-`shell` domains; `buildMap` output is identical for two scans whose `files` arrive in different orders; `renderMarkdown` contains the summary row `| merge | 2 | 1 | 3 | 1 | 1 | — |` and marks an unreviewed fate with `(proposed)`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** Markdown layout: header (source commit, the first pass's "known limits" paragraph, how to regenerate); summary table (domain, views, composables, commands, commands without route, files without test, weight); one section per domain (test notes, views with fate, composables, other modules, commands with registry state); "Cross-domain imports"; "Unregistered `#[tauri::command]` functions"; "`shared` files that break the rule". **Step 4: Run** — PASS.
- [ ] **Step 5: CLI.** `scripts/app-map.mjs` with no flag writes both files to `docs/v4/`; `meta.commit` from `git rev-parse --short HEAD`. Exits 1 and prints `errors` when `resolve` returns any, writing nothing.
- [ ] **Step 6: Add to `appMap.test.ts`:** `it("generates without error", () => expect(() => renderMarkdown(buildMap(s, r, decl, { commit: "test" }), null)).not.toThrow())`.
- [ ] **Step 7: Run `pnpm app-map`**, read `docs/v4/app-map.md` top to bottom once, fix what reads wrong. Compare totals with the first pass and list the differences for the PR description.
- [ ] **Step 8: Commit** — `feat(map): generate the app map by domain`.

### Task 5: Weights

**Files:**
- Create: `apps/desktop/map/bundleStatsPlugin.mjs`, `apps/desktop/map/weights.mjs`, `docs/v4/app-map.weights.json`
- Modify: `apps/desktop/vite.config.ts` (`plugins` and `worker.plugins`), `apps/desktop/scripts/app-map.mjs` (`--weights`), `docs/v4/app-map.md` (regenerated)
- Test: `apps/desktop/map/__tests__/weights.test.ts`

**Interfaces:**
- Produces:
  - `bundleStats(): import("vite").Plugin | false` — returns `false` unless `process.env.GITWAND_BUNDLE_STATS === "1"`; in `generateBundle`, records for every chunk `{ file, isEntry, modules: Record<id, renderedLength> }`; in `closeBundle`/`writeBundle`, merges into `dist/.vite/modules.json` (the worker pass runs separately: append, do not overwrite).
  - `foldWeights(chunks: ChunkStats[], emittedBytes: Record<string, number>, fileDomain: Map<string,string>, roots: { desktopSrc: string; core: string; advent: string }): Weights`
  - `type Weights = { measuredAt: string; unit: "KB (raw, minified JS)"; domains: Record<string, { main: number; lazy: number }>; chunks: Array<{ file: string; kb: number; entry: boolean; domains: Record<string, number> }>; vendor: Record<string, number> }` — line keys beyond the eleven domains: `core`, `advent`, `vendor`, `other`.

- [ ] **Step 1: Write the failing tests** for `foldWeights` on synthetic stats: each module's share = `renderedLength / sum(renderedLength of its chunk) × emittedBytes[chunk]`; per chunk, the domain figures sum to the chunk's size (±1 KB rounding); `Foo.vue?vue&type=script…` and `Foo.vue?vue&type=style…` fold into `components/Foo.vue`; an id under `packages/core/src` → `core`; under `node_modules/<pkg>` or `node_modules/.pnpm/<x>/node_modules/<pkg>` (scoped names kept whole) → `vendor[pkg]`; a `\0`-prefixed id → `other`; a frontend file missing from `fileDomain` → `other`, never dropped; entry chunk → `main`, the rest → `lazy`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** both modules, register the plugin. **Step 4: Run** — PASS.
- [ ] **Step 5: Prove the flag is inert.** `pnpm build` without the variable: `dist/.vite/modules.json` is absent and `node perf/bundle-check.mjs` reports the same main-chunk size as on `main` (1,012 KB against 1,013).
- [ ] **Step 6: Measure.** `GITWAND_BUNDLE_STATS=1 pnpm build && pnpm app-map --weights && pnpm app-map`. Check: the `main` figures across all lines sum to the main chunk size `bundle-check` prints; `other` is small (investigate anything above ~10 KB).
- [ ] **Step 7: Commit** — `feat(map): bundle weight per domain`.

### Task 6: Documentation and final verification

**Files:**
- Modify: `AGENTS.md`, `ROADMAP.md`, `apps/desktop/CLAUDE.md` (scripts table: `pnpm app-map`)

- [ ] **Step 1: `AGENTS.md`** — one rule, next to the command-registry rule: a new source file or Tauri command is added to its domain in `apps/desktop/map/domains.mjs` and `pnpm app-map` is run; a feature that fits no domain is raised as a decision, not added to `shared`.
- [ ] **Step 2: `ROADMAP.md`, v4.0 section** — the map entry points to `apps/desktop/map/domains.mjs` and `docs/v4/app-map.md`; replace every first-pass number with the regenerated one: "106 Vue components, 354 Tauri commands in 33 Rust modules"; "86 of the 347 commands"; "152 commands" (forges); "105 commands with no `dev:web` route"; `App.vue` and `SettingsPanel.vue` line counts; `dev-server.mjs` "11,497 lines". Update the "last verified" line.
- [ ] **Step 3: Full verification**, from the repo root: `pnpm build` (includes `vue-tsc`), `pnpm test`, `cd apps/desktop && node perf/bundle-check.mjs`. All green; paste the three tails into the PR description.
- [ ] **Step 4: Commit** — `docs(map): rule for new files and commands, roadmap counts from the generated map`.
- [ ] **Step 5: PR description** — what the map now says in five lines (sizes per domain, commands without route per domain, the largest main-chunk domains), differences from the first pass, and the list of fates most in need of the maintainer's review.
