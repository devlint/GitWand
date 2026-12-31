#!/usr/bin/env node
/**
 * Bundle size budget check (P6.1 / P4.1).
 *
 * Runs after `pnpm build` to validate that the Vite output respects the
 * size budgets we set. Fails (exit 1) if any chunk blows past its limit.
 *
 * Why: §1.2 (lazy panels) and §4.3 (lazy highlight.js languages) are
 * easy to undo by accident in a hurry — someone re-imports a panel
 * eagerly to fix a bug, or registers a new highlight.js language at
 * the top of the file. This check catches the regression before merge.
 *
 * Usage:
 *   pnpm build
 *   node perf/bundle-check.mjs
 */

import { readdirSync, statSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = join(__dirname, "..", "dist");
const DIST = join(DIST_ROOT, "assets");
const MANIFEST = join(DIST_ROOT, ".vite", "manifest.json");

// Budgets are in raw KB (un-gzipped). Vite emits raw + brotli/gzip in
// modern setups; we measure raw because it's what the parser+JIT have
// to chew through at boot. Targets sized to leave some headroom.
const BUDGETS = {
  // Main bundle budget history:
  //   v2.8.2  §1.2 lazy panels  → ~600 KB  (budget set to 700)
  //   v2.9.0  Launchpad         → ~900 KB  (+300 KB composables + workspace commands)
  //   v2.10.0 Forge integrations → ~1140 KB  (+240 KB GitLab/Bitbucket providers)
  //   v2.10.0 fix (this PR)     → ~1140 KB  providers now lazy chunks (1.89 KB + 2.05 KB)
  //
  // v3.6.6 note (docs/superpowers/specs/2026-08-18-dev-loop-ci-build-times-
  // plan.md §0.3 item 11): the comment that used to live here claimed
  // `backend.ts` "cannot be moved out of the main chunk" and planned a split
  // into per-domain modules (backend-git, backend-pr, backend-ai…) as a
  // "v2.11 perf task". That diagnosis was wrong and the split was never
  // scheduled. Measured on this tree: `backend.ts` + all `backend-*.ts`
  // together are 82.44 KB raw / 17.92 KB gzip of the main chunk, and
  // `backend.ts` has no module-level side effects beyond three plain
  // top-level declarations (`let _browserFolderPicker`, `const
  // BETA_MANIFEST_URL`, `let _pendingUpdate`) — Rollup already tree-shakes
  // unused wrappers out. Splitting it would not shrink the main chunk.
  // See §5.4 of the plan: explicitly decided NOT to do this refactor.
  //
  // v3.6.6 (plan §5.3 / PR8, perf/lazy-core-engine): `@gitwand/core`'s heavy
  // exports (`resolve`, `resolveAsync`, `parseConflictMarkers` — everything
  // that touches `classifier.ts` + the full `patterns/` registry) are now
  // loaded via a memoized `import("@gitwand/core")` in
  // `useGitWand.ts` + `useMergePreview.ts` (see `src/utils/coreEngine.ts`),
  // instead of a static top-level import. `parseGitwandrc` (config.ts, zero
  // deps) and `summarizeTiers` (stats/tiers.ts, zero deps) stay static —
  // they're genuinely light and don't pull the classifier in.
  //
  // Measured on this tree, real build (not the plan's manualChunks probe,
  // whose ~244 KB figure over-counted what Rollup's own tree-shaking can
  // already exclude): main chunk 1033.89 KB → 848.64 KB raw (−185 KB,
  // −52.5 KB gzip: 324.77 → 272.30 KB), and a new dynamic chunk
  // (`../../packages/core/src/index.ts` in the Vite manifest, ~193 KB raw
  // — comfortably under `any_chunk_max_kb`) appears in `dist/assets/`,
  // loaded only on the first real conflict resolution or merge-preview call.
  //
  // Budget was lowered to 900 at v3.6.6 (measured 829 KB then) to lock that
  // gain in. Re-baselined at v3.11.0: measured 893 KB, i.e. 7 KB of headroom,
  // which is not a working margin — the next ordinary feature trips it.
  //
  // The growth is legitimate app code, checked rather than assumed. `en` is
  // deliberately in the main chunk as the synchronous i18n fallback (see
  // `useI18n.ts`), and the other four locales already stream in as their own
  // ~100 KB chunks, so there is nothing to prune here. No vendor leaked in,
  // and the resolution engine is still its own ~200 KB dynamic chunk.
  //
  // Raised to 950, calibrated against the failure it exists to catch rather
  // than picked round. Measured on this tree by deliberately reintroducing the
  // historical regression — a used, static `import { resolve } from
  // "@gitwand/core"` in `useMergePreview.ts` — the main chunk goes
  // 893 KB → 1085 KB. So 950 still catches that leak with ~135 KB to spare,
  // while giving ordinary feature work somewhere to live.
  //
  // Two things worth knowing before tightening or "improving" this check:
  //
  //  - A *light* static import from "@gitwand/core" costs nothing. Rollup
  //    tree-shakes `parseGitwandrc` / `summarizeTiers` (both zero-dep) out
  //    without dragging the classifier: measured, main stayed at 893 KB. It is
  //    pulling `resolve` / `resolveAsync` / `parseConflictMarkers` that hurts.
  //  - A manifest-based "is core a static import of the entry" assertion does
  //    NOT work, and was tried and removed here. Vite keeps core as its own
  //    chunk in the manifest because it is also imported dynamically, while
  //    duplicating its *contents* into main — so the manifest still reports
  //    `dynamic` during exactly the regression we care about. A content
  //    fingerprint does not work either: `ConflictType` names such as
  //    `token_level_merge` legitimately appear once in main via UI code, so
  //    the check would need a count threshold and would rot. The byte count is
  //    blunt, and it is the thing that actually fires.
  //
  // The historical regression vector is an eager import of the engine, first
  // via `useGitWand.ts`, then via `useMergePreview.ts`, which is reachable
  // eagerly through `AppHeader.vue` → `BranchSelector.vue` (always-mounted
  // header). A v3.11 change added exactly that again and was made dynamic
  // before merge.
  //
  // Raised to 960 for #301 part 4 (issue references in the commit message):
  // the `#` suggestion logic runs on keystrokes in the always-mounted commit
  // panel (RepoSidebar), so it is eager by nature; its list component and the
  // created-issue notice were made lazy, which left main at 951 KB. 960 still
  // catches the engine leak above (1085 KB) with ~125 KB to spare.
  //
  // Raised to 980 for v3.14 stacked branches: the branch badge, the banner,
  // the restack dialog and the restack flow (fetch / plan / apply / retarget /
  // push, `useStacksFlow.ts`) are lazy chunks; lazy badge + lazy restack flow
  // left main at 976 KB (999,590 bytes). The remaining overrun predates this
  // feature (post-#307 merges): the Task 13 review measured ~963 KB with all
  // stack code removed.
  // 980 still catches the engine leak above (1085 KB) with ~105 KB to spare.
  //
  // v3.15 combined diffs: main measured at 982 KB (1,005,828 bytes; en strings
  // + wiring). Combined view, selection, summary and attribution code are all
  // lazy chunks; main only carries the `getCombinedDiff` / `mapRawGitDiff`
  // wrappers in backend.ts, the en `combined` strings and the App.vue wiring.
  // Review pass 3 (word-order-safe file counts, the kept result dropped when
  // the view closes, prune limited to the unfiltered log): measured at 984 KB
  // (1,007,247 bytes). The selection code stays lazy (CombinedDiffView sets
  // the range anchor, not App).
  //
  // Push/show reliability fix: main measured at 991 KB (1,014,780 bytes):
  // the force-push decision (`useForcePush`, `forcePushTarget`, eager like
  // the rest of the push path: fetch before judging, decided lease,
  // double-click and tab/branch guards), the `patchDiffArgs` pins and the
  // localized refusal messages (remote moved, destination unreadable).
  //
  // Guided bisect: main measured at 1,001 KB (1,024,757 bytes) once merged
  // with #314 and #315 (999 KB on its own): the four bisect
  // wrappers in backend.ts, `operationKinds` (with `movesBisect`),
  // `bisectEndpoints`, the en `bisect` strings (with the translated refusals,
  // `bisectError`), the Git Tree menu entries, `useBisectStart`
  // (ancestry-ordered confirmation) and the App.vue wiring (the bisect poll
  // while the watcher is down). The banner and `useBisectStatus` are a lazy
  // chunk.
  //
  // 3.15.x lot A (Dockerfile and imports resolvers): main measured at
  // 1,004 KB. `@gitwand/core` is bundled into main, and the two resolvers
  // now merge deletions, comments, reorders and every import of a module
  // three-way instead of falling back to the text engine.
  //
  // 3.15.x lot C (security & data safety): main measured at 1,006 KB: the
  // image proxy rewrite (`imageProxy`, used by the eager Avatar and
  // useSafeHtml), the PR edit overlay of #234 (usePrPanel), the en strings
  // of the allowed AI endpoints and of the optional OpenAI-compatible key.
  // After the lot C review: 1,008 KB (the PR edit overlay's read tracking,
  // the image URL resolution in useSafeHtml, the local-network rule of the
  // OpenAI-compatible provider).
  // QA follow-ups (#323): 1,010 KB — the imports resolver's indentation,
  // quote and comment handling (`@gitwand/core` is in the main chunk).
  // Lot E (#326): 1,012 KB — insertions placed by gap, the diff2 positional
  // union, the Dockerfile stage order, the tier-stats counting.
  // v4 workspace preview: 1,014 KB — the workspace is a lazy chunk, but a
  // lazy chunk that reuses main-chunk modules adds about 9 bytes per binding
  // to main's export list (useRepoTabs, useRepoWatcher, setGitConfig, …),
  // plus its chunk names in main's preload map. Raised by 1 KB on the
  // maintainer's decision of 2026-12-01; measured at 1,038,318 bytes.
  // dompurify 3.5.x (security, #333): 1,016 KB — its SAFE_FOR_TEMPLATES fix
  // adds 2,007 bytes to main, where useSafeHtml loads it; measured at
  // 1,040,325 bytes.
  // Support invitation (#335): 1,017 KB — its logic and modal are lazy;
  // main keeps its en strings (en.ts is the main-chunk locale), the
  // `supportPrompt` setting default and App.vue's flag and dynamic import;
  // measured at 1,041,527 bytes (+1,202).
  // 3.15.3: 1,018 KB — line endings written back in patches (patchBuilder)
  // and the ignored-files warning's en string; measured at 1,041,978 bytes
  // (+451).
  // Agent status slice: 1,015 KB (maintainer, 2026-12-02), measured at
  // 1,039,032 bytes.
  // Files-mode commit slice: 1,017 KB (maintainer, 2026-12-05). The commit
  // gate flow moved out of App.vue into useCommitPipeline, shared with the
  // workspace: the property names of its options and returned object cannot
  // be minified (about 1.3 KB), plus its busy flag.
  // Session reattach slice: 1,021 KB (maintainer, 2026-12-07), measured at
  // 1,045,195 bytes: the tab record and restore start before mount (main.ts,
  // useTerminalSessions, terminalOutput), the replay flag through the
  // emulator and the output path; the restore itself is a lazy chunk.
  // Restore points slice: 1,023 KB (2026-12-10, raised without asking by the
  // maintainer's standing authorisation of 2026-12-09): the typed snapshot
  // wrappers in backend.ts (1,022) and the pre-spawn hook in
  // useTerminalSessions (1,023); the turn detector itself is lazy.
  // Tauri QA fixes: 1,024 KB (2026-12-13, raised without asking by the same
  // authorisation): a clean exit closes its tab, once seen when it was out
  // of sight (useTerminalSessions, which starts before mount).
  // v4 visual language slice 7b: 1,025 KB (2026-12-15, raised without asking
  // by the same authorisation), measured at 1,049,165 bytes (+344 B over
  // 7a's 1,048,821, which rounded to 1,024): BaseModal's modal-scope inject
  // and its embedded mode (no Teleport, no trap, the header as a strip),
  // FolderPicker's frame class. BaseModal is always mounted, so it cannot be
  // lazy; the rail windows' pane host itself is in the workspace chunk.
  // Its review fixes add 201 B (1,049,366: the embedded header strip only
  // when the header actions render something), still within 1,025.
  // Vibe agent + GitWand 4 rollout: 1,027 KB (2026-12-18, raised without
  // asking by the same authorisation), measured at 1,051,477 bytes (+1,830 B
  // over 1,049,647): the Vibe mark in AgentIcon and its menu entry (both
  // always mounted with the terminal), the classic header's "V4 beta" button,
  // its confirm modal and lazy handler in App.vue, the strings in the main
  // locale, and main.ts's lazy ui_opened call. The switch logic and the
  // telemetry helper (headerInterfaceSwitch.ts, uiTelemetry.ts) are lazy.
  // 3.15.3 brought into v4: 1,030 KB (2026-12-22, raised without asking by the
  // same authorisation), measured at 1,055,032 bytes: what main added in 3.15.2 and
  // 3.15.3 (dompurify 3.5.x, support invitation, line endings in patches).
  // v4 opened repositories: 1,031 KB (2026-12-22, raised without asking by the
  // same authorisation), measured at 1,055,532 bytes. The registry's wrappers
  // in backend.ts had reached 1,032 (1,056,303 bytes); the interface side adds
  // useRepoAdmission, the start question (main.ts, before mount) and pickFolder
  // by purpose, and removes useGitWand's sample files, which nothing used.
  // The not-opened state: 1,034 KB (2026-12-22, raised without asking by the
  // same authorisation), measured at 1,058,788 bytes (+3,256 B): the states of
  // each folder (useRepoAdmission), the gate before a repository loads
  // (useRepoGate), the refusal worded at the transport, 3 more strings. The
  // panel itself (RepoNotOpened) is lazy.
  // Its review: 1,036 KB (2026-12-22, same authorisation), measured at 1,060,955
  // bytes (+2,167 B): a repository kept on screen while its folder is missing,
  // the question before unsaved edits are dropped, checks asked in one batch.
  // 3.15.5 brought into v4: 1,037 KB (2026-12-22, same authorisation), measured
  // at 1,061,907 bytes (+952 B): the confirmed folder of a creation, its 3
  // strings, the names checked before git reads them, and the refused rows of
  // the views over several repositories. The question itself is lazy.
  // Folders that do not answer: 1,039 KB (2026-12-22, same authorisation),
  // measured at 1,063,780 bytes (+1,873 B): one check per folder and its retry,
  // useRepoScreen (App.vue's wiring of the gate, moved there to be tested), the
  // confirmation dialog shared with the workspace and its queue, 4 strings.
  // The list of opened repositories: 1,041 KB (2026-12-22, same authorisation),
  // measured at 1,065,851 bytes (+2,071 B): its English strings, the question
  // before a repository with unsaved edits is forgotten, Escape for the topmost
  // window only. The list itself and its logic are lazy.
  // Forgetting loses nothing: 1,044 KB (2026-12-22, same authorisation),
  // measured at 1,068,883 bytes (+3,032 B): what a project's tab still holds
  // (useProjectSessions), the shared Escape stack and their strings.
  // 2026-12-22: 1045, which tab makes room for one more, the repository of each
  // saved terminal, 1 string; measured, same authorisation.
  // 2026-12-22: 1046, what keeps a repository open (Bots) and the name of the one
  // closed to make room; measured, same authorisation.
  // 2026-12-22: 1048, the classic interface asks before typed text is lost, a
  // refused Git path is said, a clone left without a tab; measured, same authorisation.
  // 2026-12-23: 1049, one refused folder no longer stops or repeats the others
  // (useForge, usePrPanel, useRepoAdmission, all in main already); measured at
  // 1,073,918 bytes, same authorisation.
  // 2026-12-23: 1050, a refused repository is not taken for GitHub, a late list
  // read is dropped (usePrPanel, in main already); measured at 1,075,151 bytes,
  // same authorisation.
  // 2026-12-23: 1051, a remote is fetched by its name only (utils/listedRemote and
  // the force push that could not be checked, in main already); measured at
  // 1,075,920 bytes, same authorisation.
  // 2026-12-23: 1052, the branch cleanup after a merge brought from 3.15.5
  // (deleteMergedBranch); measured, same authorisation.
  // 2026-12-23: down to 1049, the workspace panel's commands and strings are gone;
  // measured.
  // 2026-12-23: 1050, a .gitwandrc that is not used is said (4 strings of en.ts);
  // measured, same authorisation.
  // 2026-12-23: 1051, the typed texts quitting would lose, counted where the stores
  // in main hold them (utils/unsavedWork; the report itself is lazy); measured at
  // 1,076,691 bytes, same authorisation.
  // 2026-12-23: 1052, what quitting really loses of a merge (useGitWand,
  // useRepoScreen) and what the AI wrote told from what was typed; measured at
  // 1,077,649 bytes, same authorisation.
  // 2026-12-23: 1053, a failed update is told to Rust and forgotten (backend.ts, in
  // main already); measured at 1,078,038 bytes, same authorisation.
  // 2026-12-23: 1054, a resolution whose save failed is not staged, and said (App,
  // useGitWand, 1 string of en.ts); measured at 1,079,036 bytes, same authorisation.
  // 2026-12-23: 1057, 3.15.5 carried over: the check before a submodule is opened
  // (useSubmoduleTabs, 3 strings) and what to run for a worktree that is out of
  // sight (2 strings); measured at 1,082,402 bytes, same authorisation.
  // 2026-12-23: 1058, a submodule's tab is looked at with each admission check, in
  // both interfaces (2 strings of en.ts); measured at 1,082,929 bytes, same
  // authorisation.
  // 2026-12-23: 1059, a submodule's tab while the repository around it is busy or
  // closed (2 strings of en.ts), and its Windows spellings; measured at 1,084,244
  // bytes, same authorisation.
  // 2026-12-23: 1061, the conflicts nobody settled (3.15.5): conflictSettled,
  // stageSaved, useConflictSave and their strings of en.ts; measured at 1,086,395
  // bytes, same authorisation.
  // 2026-12-23: 1062, what stops a custom automation (1 string of en.ts, 1 command);
  // measured at 1,087,118 bytes, same authorisation.
  // 2026-12-29: 1063, one commit identity per repository, its worktrees included
  // (useIdentity and two backend wrappers, all used by the classic commit);
  // measured, same authorisation.
  // 2026-12-30: 1064, the limit a teardown was stopped for passing
  // 2026-12-30: 1065, the "Classic | Workspace" toggle of the classic header (the launch
  // screen itself is lazy); measured, same authorisation.
  main_max_kb: 1065,

  // Largest chunk other than main — usually a panel or vendor chunk.
  // If > 500 KB, time to investigate (typically means a vendor lib leaked
  // into a feature chunk).
  any_chunk_max_kb: 500,

  // Total assets — a sanity bound. If > 5 MB raw something is very wrong
  // (e.g. monaco/wasm bundled by accident).
  //
  // Measured with this script's own byte-accurate sum, NOT `du -ch` which
  // over-counts via block-size rounding:
  //   2026-08-18 (v3.6.6)  4287 KB
  //   2026-09-13 (v3.11.0) 4767 KB  — 233 KB of headroom left
  //
  //   2026-12-03 (v4 tasks slice) 5011 KB — the task rows, the worktree lock
  //   and the merged-PR hint pushed the lazy workspace chunks and their
  //   strings past 5000; raised to the measured figure. No headroom is left at 5011:
  //   the next addition raises it again or trims a lazy chunk.
  //   2026-12-03 (v4 tasks slice, review fixes) 5012 KB — the registry lock,
  //   restore checks and lock release on interface switch added 1 KB; raised
  //   to the measured figure with the maintainer's approval. No headroom left.
  //   2026-12-03 (v4 Files mode, FileEditorArea extracted) 5014 KB — the
  //   editor area split out of the lazy FileExplorerPanel chunk added 2 KB
  //   after trimming; raised to the measured figure with the maintainer's
  //   approval, to be decided again at each overshoot. No headroom left.
  //   2026-12-03 (v4 Files mode, Files mode and its changes list) 5034 KB —
  //   the 30 workspace strings in the 5 lazy dictionaries (+6 KB) and the lazy
  //   FilesMode chunk once mounted (measured 5034 with it); raised once for
  //   Tasks 6 and 7 with the maintainer's approval. Ask again beyond it.
  //   2026-12-04 (v4 Files mode, mode bar) 5046 KB — Task 7 imports FilesMode
  //   for the first time, so its lazy chunks and FileEditorArea's enter the
  //   build: measured 5040. Raised with the maintainer's approval for Tasks 7
  //   and 8 (about 6 KB for Task 8's dialogs). Ask again beyond it.
  //   2026-12-04 (v4 Files mode, unsaved tabs) 5048 KB — Task 8's warnings
  //   (seven strings in the 5 lazy dictionaries) and their workspace code,
  //   none in main: measured 5048, raised to it with the maintainer's
  //   approval. No headroom left; ask again beyond it.
  //   2026-12-04 (v4 Files mode, QA fixes) 5051 KB — the changed-on-disk
  //   notice in the lazy FileEditorArea and its 7 strings in the 5 lazy
  //   dictionaries, none in main: measured 5051, raised to it with the
  //   maintainer's approval. No headroom left; ask again beyond it.
  //   2026-12-04 (v4 Files mode, QA fixes) 5052 KB — Save re-reads the disk
  //   and asks before overwriting an agent's write, in the lazy
  //   FileEditorArea chunk (25 bytes over a rounding point), none in main:
  //   measured 5052, raised to it with the maintainer's approval. No
  //   headroom left; ask again beyond it.
  //   2026-12-05 (v4 OSC 7501 status source) 5058 KB — parser and status
  //   rules in the terminal chunk, status.fromOsc in five workspace
  //   dictionaries; measured 5058, raised to it with the maintainer's
  //   approval.
  //   2026-12-05 (v4 commit from Files mode) 5081 KB — the commit panel in
  //   the lazy FilesMode chunk (about 13 KB of JS, 8 KB of CSS) and its
  //   strings in the five workspace dictionaries; measured 5081, raised to
  //   it with the maintainer's approval.
  //   2026-12-07 (v4 sessions survive a reload) 5097 KB — the lazy restore
  //   chunk, the unclaimed-sessions notice and its strings in the five
  //   workspace dictionaries; measured 5097, raised with the maintainer's
  //   approval.
  //   2026-12-07 (v4 activity feed) 5116 KB — the lazy Activity panel, the
  //   feed store and PR sink, and their strings in the five workspace
  //   dictionaries; measured 5116, raised with the maintainer's approval.
  //   2026-12-07 (v4 Integration mode) 5164 KB — the lazy IntegrationMode
  //   chunk and MergeEditor, now reachable from the workspace, and their
  //   strings in the five workspace dictionaries; measured 5164, raised with
  //   the maintainer's approval.
  //   2026-12-08 (v4 Integration push / PR / merge) 5217 KB — the lazy
  //   Publish and Merge steps, the integration actions and PR standing, and
  //   their strings in the five workspace dictionaries; measured 5217, raised
  //   with the maintainer's approval.
  //   2026-12-08 (v4 workspace identity, tool rail, palette) 5238 KB — the
  //   tool rail, the v3 windows and the palette in the lazy WorkspaceBody
  //   chunk, the lazy tool icons and their strings in the five workspace
  //   dictionaries; measured 5238, raised with the maintainer's approval for
  //   this slice.
  //   2026-12-08 (same slice, final review fixes) 5239 KB — the shared
  //   post-creation sequence, the notices' hold, the archive refusals and
  //   their strings, all lazy; measured 5239, approved by the maintainer.
  //   2026-12-09 (v4 slice 13, Git Tree pane) 5253 KB — the pane, its wiring in
  //   WorkspaceBody and its strings, all lazy; measured 5252, approved by the
  //   maintainer.
  //   2026-12-09 (v4 slice 14, the task's pull request in the pane) 5266 KB —
  //   the PR view, its standing and panel instance, and their wiring in
  //   WorkspaceBody, all lazy; measured 5263, approved by the maintainer
  //   (2026-12-09).
  //   2026-12-09 (v4 slice 15, review comments sent to the task's agent) 5267
  //   KB — the send composable, the text formatter, the last-active tracker
  //   and their strings, all lazy; measured 5267, approved by the maintainer
  //   (2026-12-09).
  //   2026-12-09 (v4 slice 16, work sent to the task's agent) 5277 KB — the
  //   send button, the prompt builders, the senders in Integration and the
  //   commit gate and their strings, all lazy; measured 5277, raised without
  //   asking by the maintainer's standing authorisation (2026-12-09).
  //   2026-12-09 (v4 slice 16, final review) 5278 KB — the send buttons'
  //   tooltips and the same-base reason (new strings, lazy); measured 5278,
  //   raised without asking by the same authorisation.
  //   2026-12-10 (v4 slice 17, restore points: engine wrappers and the turn
  //   detector) 5282 KB — measured 5282, raised without asking by the same
  //   authorisation.
  //   2026-12-10 (v4 slice 17, the restore pane beside the task) 5303 KB —
  //   the pane (about 10 KB), its composable and its strings in the five
  //   workspace dictionaries, all lazy (main unchanged at 1023); measured
  //   5303, raised without asking by the same authorisation.
  //   2026-12-10 (v4 slice 17, restore pane review fixes) 5304 KB — fresh
  //   compare on confirm, Retry, dismiss and their strings, all lazy;
  //   measured 5304, raised without asking by the same authorisation.
  //   2026-12-10 (v4 slice 17, restore pane review round 2) 5305 KB — the
  //   error line's dismiss; measured 5305, raised without asking by the same
  //   authorisation.
  //   2026-12-10 (v4 slice 17, final review fixes) 5306 KB — one batch
  //   compare per listing, the undo kept by worktree, the undo after a
  //   half-failed restore (lazy), and the `snapshotCompareMany` wrapper in
  //   backend.ts (main stays at 1023); measured 5306, raised without asking
  //   by the same authorisation.
  //   2026-12-13 (packaged QA fixes) 5307 KB — the clean-exit close of a
  //   terminal tab, once seen, in the main chunk; measured 5307, raised
  //   without asking by the same authorisation.
  //   2026-12-14 (v4 visual language, slices 1–3) 5313 KB — the workspace
  //   theme, Git rails sidebar and per-task git reads, all in the lazy
  //   workspace chunk (main unchanged at 1024, main CSS unchanged); measured
  //   5313, raised without asking by the same authorisation.
  //   2026-12-14 (v4 visual language, final review fixes) 5315 KB — throttled
  //   ahead re-read, per-repository sweeps, plural spoken counts; lazy
  //   workspace chunk only; measured 5315, raised by the same authorisation.
  //   2026-12-14 (v4 visual language slice 4, terminal palette) 5316 KB —
  //   DomTerminal reads the host's --gw-vt-ansi; it lives in the lazy
  //   TerminalSurface chunk (+292 B, 65 021 → 65 313, rounds 63 → 64 KB),
  //   main unchanged at 1 048 830 B; measured 5316, raised by the same
  //   authorisation.
  //   2026-12-14 (v4 visual language, slice 4) 5325 KB — centre header, mode path, workspaceTerminal.css, status bar and restore count chip, permission card in the terminal frame; all in the lazy workspace chunk.
  //   2026-12-14 (v4 visual language slice 5, the Files list) 5326 KB — counted Changes segment, the compared ref in mono, 30 px rows with status badges, filesChrome.ts; all in the lazy FilesMode chunk, main JS 1 048 830 B and main CSS 138 017 B unchanged.
  //   2026-12-14 (v4 visual language slice 6, Integration step cards and rail) 5330 KB — integrationSteps.css rewritten under .ws-root .ws-integration (rail, 28 px dots, warm current card, dashed later card), the three steps' rail and card markup, step states and the step 3 "later" line; all in the lazy IntegrationMode chunk, main JS 1 048 830 B and main CSS 138 017 B unchanged.
  //   2026-12-14 (v4 visual language slice 6, "Where the branch stands") 5333 KB — IntegrationStanding.vue, the task and target lanes beside the steps with their counts, and its strings; all in the lazy IntegrationMode chunk, main JS 1 048 830 B and main CSS 138 017 B unchanged.
  //   2026-12-15 (v4 visual language, slice 7a) 5339 KB — the tool rail, pane heads and popover frames, activity trunk and markers, WorkspaceEmpty and the launcher / no-repository empty states; all in the lazy workspace chunk, main JS 1 048 821 B (9 B smaller than the baseline) and main CSS 138 017 B unchanged.
  //   2026-12-15 (v4 visual language, slice 7b) 5343 KB — the dialogs' workspace frame (workspaceTheme.css) and the rail windows in the split pane (RailWindowPane.vue, the shell wiring, the issue form in the pane); in the lazy workspace chunk, except BaseModal's scope and embedded mode (main JS 1 049 165 B, +344 B), main CSS 138 017 B unchanged.
  //   2026-12-15 (v4 visual language, slice 7b, review fixes) 5345 KB — the pane's rail windows kept alive while hidden (KeepAlive, one named component per open, toolWindows per-window state and handlers), the fallback modal from a hidden window's tile; main JS 1 049 366 B (+201 B: BaseModal draws its embedded header strip only when the header actions render something), still 1 025 KB; main CSS 138 017 B unchanged.
  //   2026-12-16 (v4 Session pull / push, tasks 1–4) 5371 KB — branch freshness (branchFreshness.ts, useRepoFetchPoller.ts, useBranchFreshness.ts), Session's status bar chips, Pull / Push and their line, the freshness strings in the 5 workspace dictionaries; all lazy (WorkspaceBody chunk and the locale chunks), nothing of it in main; main JS 1 049 647 B (+18 B against the v4 base 184a4397, from re-mangled export names, not from these files; the +281 B over the slice 7b note above predates this branch), still 1 025 KB; main CSS 138 017 B unchanged.
  //   2026-12-16 (v4 Session pull / push, final-review fixes) 5372 KB — the fetch names the task's upstream and target remotes, ticks held during a pull or push, no branch while detached or mid-operation, the reworded rebase sentence and the no-branch reason in the 5 workspace dictionaries; all lazy, main JS 1 049 647 B unchanged, main CSS 138 017 B unchanged.
  //   2026-12-18 (Vibe agent, GitWand 4 rollout telemetry and header "V4 beta") 5381 KB — the Vibe mark and entries, the header button and its strings in the 5 main locales and the workspace dictionaries, headerInterfaceSwitch.ts and uiTelemetry.ts (lazy); main JS 1 051 477 B (+1 830 B), main CSS 138 659 B (+642 B, the button's style).
  //   2026-12-18 (workspace polish: foldable repositories, Files sidebar, toolbar) 5386 KB — useCollapsedRepos.ts, the folding head and its strings in the 5 workspace dictionaries, the commit panel's icon actions; main chunk unchanged.
  //   2026-12-18 (v4 new task from a branch or a PR) 5404 KB — the "Start from" picker (useNewTaskSource.ts, the dialog's lists and styles) and its 28 strings in the 5 workspace dictionaries; all lazy (workspace chunk and locale chunks), main JS within its budget. Measured 5404 KB, raised from 5386 as the maintainer authorised.
  //   2026-12-18 (v4 background runs, slice 2: Claude Code) 5465 KB — useRuns, the Claude stream reader, RunView, RunLaunchForm, RunResumeStrip, their styles, the run wiring in WorkspaceBody and SettingsPanel, and their strings in the 5 workspace dictionaries; all lazy, main JS within its budget (1027 KB). Measured 5465 KB, raised from 5404 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 3: Codex) 5483 KB — the Codex stream reader (codex.ts, shared.ts), the agent choice in RunLaunchForm, Codex wording in RunView / RunResumeStrip / runChrome, and the new strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5483 KB, raised from 5465 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 4: Vibe and OpenCode) 5504 KB — the Vibe and OpenCode stream readers (vibe.ts, opencode.ts), runAgents, the form and view changes, and the new strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5504 KB, raised from 5483 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 4 final fix wave) 5506 KB — the agent tables in runChrome / RunView / RunLaunchForm, the Vibe error words (run.vibeError.*) in the 5 workspace dictionaries, the reader id scoping; all lazy, main JS unchanged at its budget (1027 KB). Measured 5506 KB, raised from 5504 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 4 fix wave, round 2) 5507 KB — the idle end in the OpenCode reader, the late-usage fill of an end in runState / useRuns; all lazy, main JS unchanged at its budget (1027 KB). Measured 5507 KB, raised from 5506 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 5: Actions) 5590 KB — the Action file format, variables, catalog, trust and personal Actions (workspace/action*.ts, personalActions.ts), useActionLaunch, the picker, trust and edit dialogs, the contextual Fix CI / Address buttons, and the new strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5590 KB, raised from 5507 as the maintainer authorised (+83 KB, more than the +30 to 40 KB planned).
  //   2026-12-20 (v4 background runs, slice 5 final fix wave) 5593 KB — the reserved-name and prompt-length refusals, the unknown-agent handling in the catalog, editor and launch, the shared level hints; all lazy, main JS unchanged at its budget (1027 KB). Measured 5593 KB, raised from 5590 as the maintainer authorised.
  //   2026-12-20 (v4 background runs, slice 5 browser-QA fixes) 5594 KB — the Vibe no-dollar-limit sentence (run.noDollarLimitVibe) in the 5 workspace dictionaries, the PR pane's Fix CI from the panel's checks (ciRollup); all lazy, main JS unchanged at its budget (1027 KB). Measured 5594 KB, raised from 5593 as the maintainer authorised.
  //   2026-12-21 (v4 help pane) 5653 KB — helpTopics, HelpPane, the help icon and the help text in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5653 KB, raised from 5594 as the maintainer authorised.
  //   2026-12-21 (v4 Bots, slice 6) 5725 KB — botFile, botStore, botCatalog, botCiSource, botDecide, botLaunch, useBotEngine, BotList, BotEnableDialog, WorkspaceBots, the Bots help topic and the bot.* / feed.* strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5725 KB, raised from 5653 as the maintainer authorised.
  //   2026-12-21 (v4 Bots, final review fixes) 5732 KB — the Bot consent limit to CI output (blockedVariable), the skipped-head outcome in botStore, the worktree-HEAD wait and the gate re-check, the residual's unsaved-decision question, and their strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5732 KB, raised from 5725 as the maintainer authorised.
  //   2026-12-22 (v4 home) 5777 KB — the gh_my_prs wrapper, the workspace PR store (prDiff, prReads, useWorkspacePrs), homeItems, homeOpen, HomeView, the home icon, the preset PR of the new-task dialog and the home strings in the 5 workspace dictionaries; all lazy, main JS unchanged at its budget (1027 KB). Measured 5777 KB, raised from 5732 as the maintainer authorised.
  //
  // The four non-default locale chunks (387 KB combined) are
  // the obvious lever if it ever gets tight, since they are already lazy and
  // only count against this total.
  // 3.15.3 brought into v4: 5,801 KB (2026-12-22), same causes, plus the lazy
  // support modal and the engine's stricter merges.
  // 3.15.4 brought into v4: 5,803 KB (2026-12-22), cloneName.ts and one string
  // in the five main locale files.
  // v4 opened repositories: 5,804 KB (2026-12-22), same causes, plus the
  // picker-only folder fields (lazy) and their strings; 5,803 before them.
  // 3.15.4 merged with them: 5,806 KB (2026-12-22), measured; no other cause.
  //   2026-12-22 (v4 not-opened state) 5814 KB — the classic panel, the
  //   sidebar row and the centre's panels, their strings in the 5 languages,
  //   and the 3 KB of main above; raised to the measured figure by the same
  //   authorisation.
  //   2026-12-22 (its review) 5819 KB — the same 2 KB of main, the notice, the
  //   recheck of missing folders, 1 string in the 5 languages; measured, same
  //   authorisation.
  // 3.15.5 brought into v4: 5,822 KB (2026-12-22), same causes, plus the lazy
  // worktreeDirConsent, 3 strings in the 5 languages and Today's unread rows;
  // measured, same authorisation.
  // Folders that do not answer: 5,826 KB (2026-12-22), the 2 KB of main above,
  // the lazy Open / Try again button, 5 strings in the 5 languages; measured,
  // same authorisation.
  // Last points of the repository states: 5,827 KB (2026-12-22), under 1 KB of
  // code in the chunks that were there; measured, same authorisation.
  // The list of opened repositories: 5,840 KB (2026-12-22), the 2 KB of main
  // above, the lazy list (5 KB of code and its style), 17 strings in the 5
  // languages and 1 of the workspace; measured, same authorisation.
  // 2026-12-22: 5852, the same change, its strings in 5 languages included;
  // measured, same authorisation.
  // 2026-12-22: 5854, the same change and 1 string of the home, in 5 languages;
  // measured, same authorisation.
  // 2026-12-22: 5856, the same, Files and Integration of a repository that is not
  // available, 2 strings in 5 languages; measured, same authorisation.
  // 2026-12-22: 5860, the 2 KB of main above, the unsaved-work sentences and 7
  // strings in 5 languages; measured, same authorisation.
  // 2026-12-23: 5862, the same in main and the workspace's pollers; no string;
  // measured, same authorisation.
  // 2026-12-23: 5863, the 1 KB of main above; measured, same authorisation.
  // 2026-12-23: 5864, the 1 KB of main above; measured, same authorisation.
  // 2026-12-23: 5865, an unreadable .gitwandrc in the settings, 1 string in 5
  // languages; measured, same authorisation.
  // 2026-12-23: 5866, a branch linked to an address, 1 string in 5 languages;
  // measured, same authorisation.
  // 2026-12-23: down to 5860, the same, its strings in 5 languages included;
  // measured.
  // 2026-12-23: 5864, the same 4 strings in 5 languages; measured, same
  // authorisation.
  // 2026-12-23: 5869, the 1 KB of main above, the report (useQuitReport) and the
  // forms that count their text; no string; measured, same authorisation.
  // 2026-12-23: 5871, the update that asks first (installUpdate, lazy) and 2
  // strings in 5 languages; main stays at 1051; measured, same authorisation.
  // 2026-12-23: 5874, the 1 KB of main above and the forms the AI fills; no
  // string; measured, same authorisation.
  // 2026-12-23: 5876, the 1 KB of main above and its string in 5 languages;
  // measured, same authorisation.
  // 2026-12-23: 5878, one more sentence of the help in 5 languages; measured, same
  // authorisation.
  // 2026-12-23: 5885, the 3 KB of main above and their strings in 5 languages;
  // measured, same authorisation.
  // 2026-12-23: 5886, the 1 KB of main above and its 2 strings in 5 languages;
  // measured, same authorisation.
  // 2026-12-23: 5889, the 1 KB of main above and its 2 strings in 5 languages;
  // measured, same authorisation.
  // 2026-12-23: 5896, the 2 KB of main above, its strings in 5 languages and
  // rebaseAutoResolve; measured, same authorisation.
  // 2026-12-23: 5898, the 1 KB of main above and its string in 5 languages;
  // measured, same authorisation.
  // 2026-12-24: 5900, 3.15.6 carried over: "Prune stale" names what it forgets and
  // asks, in 5 languages (main at 1,087,660 bytes, still 1062); measured, same
  // authorisation.
  // 2026-12-28: 5910, what each task will run into against its target, and its
  // strings in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-28: 5918, the same between two tasks, its list in Integration and its
  // strings in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-29: 5920, the 1 KB of main above, who commits in Files and its strings
  // in 5 languages; measured, same authorisation.
  // 2026-12-29: 5924, the pull request and its checks on the sidebar rows, and its
  // strings in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-29: 5926, the read of the tasks' pull requests by branch (lazy; main
  // unchanged); measured, same authorisation.
  // 2026-12-29: 5940, the form that creates a Bot, and its strings in 5 languages (lazy;
  // main unchanged); measured, same authorisation.
  // 2026-12-29: 5949, the empty session as a page, the names on the tool rail and the status
  // bar in words, in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 5960, Interrupt and Stop on an agent, its model in the status bar, and their
  // strings in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 5970, Continue on an agent session that ended, and its strings in 5 languages
  // (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 6001, guardrails per task: the pane, its help topic and their strings in 5
  // languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 6003, the same, its two sentences in 5 languages
  // 2026-12-30: 6011, the commits that are not by the project's identity and their strings in
  // 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 6017, the silence of a working agent, what got past the guardrails and their
  // strings in 5 languages (lazy; main unchanged); measured, same authorisation.
  // 2026-12-30: 6032, the launch screen of GitWand 4 and its strings in 5 languages (lazy);
  // measured, same authorisation.
  // 2026-12-31: 6052, a task's terminals side by side and their strings in 5 languages (lazy;
  // main unchanged); measured, same authorisation.
  // 2026-12-31: 6057, dragging a terminal tab (lazy; main unchanged); measured, same authorisation.
  // 2026-12-31: 6060, the activity panel's filters and their strings in 5 languages (lazy; main
  // unchanged); measured, same authorisation.
  // 2026-12-31: 6079, the guardrails on files and commands and their strings in 5 languages
  // (lazy; main unchanged); measured, same authorisation.
  total_max_kb: 6079,
};

if (!safeStatDir(DIST)) {
  console.error(`No dist/assets/ at ${DIST}. Run \`pnpm build\` first.`);
  process.exit(2);
}

const files = readdirSync(DIST)
  .filter((f) => f.endsWith(".js"))
  .map((f) => {
    const full = join(DIST, f);
    const sz = statSync(full).size;
    return { name: f, size: sz, kb: Math.round(sz / 1024) };
  })
  .sort((a, b) => b.size - a.size);

console.log("\nVite chunks (largest first):\n");
console.log("  Size      File");
for (const f of files) {
  console.log(`  ${String(f.kb).padStart(6)} KB  ${f.name}`);
}

const total = files.reduce((acc, f) => acc + f.kb, 0);
const mainFileName = findMainChunkFileName();
const main = files.find((f) => f.name === mainFileName) || files[0];
const otherMax = files.filter((f) => f !== main).reduce((max, f) => Math.max(max, f.kb), 0);

console.log(`\nTotal:    ${total} KB`);
console.log(`Main:     ${main?.name || "?"} = ${main?.kb || 0} KB (budget ${BUDGETS.main_max_kb} KB)`);
console.log(`Largest other chunk: ${otherMax} KB (budget ${BUDGETS.any_chunk_max_kb} KB)`);

let failed = false;
if (main && main.kb > BUDGETS.main_max_kb) {
  console.error(`\nFAIL: main bundle ${main.kb} KB exceeds budget ${BUDGETS.main_max_kb} KB.`);
  console.error(`Likely cause: a panel/modal that should be lazy-loaded was imported eagerly.`);
  console.error(`Check apps/desktop/src/App.vue — look for new \`import X from "./components/...vue"\` lines.`);
  failed = true;
}
if (otherMax > BUDGETS.any_chunk_max_kb) {
  console.error(`\nFAIL: a non-main chunk reached ${otherMax} KB, exceeds ${BUDGETS.any_chunk_max_kb} KB.`);
  console.error(`Likely cause: a vendor lib (lucide, monaco, shiki…) leaked into a feature chunk.`);
  failed = true;
}
if (total > BUDGETS.total_max_kb) {
  console.error(`\nFAIL: total assets ${total} KB exceeds ${BUDGETS.total_max_kb} KB.`);
  failed = true;
}

if (failed) process.exit(1);

console.log("\nAll budgets OK ✓");

function safeStatDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Identify the real entry chunk via Vite's build manifest instead of
// guessing from the file name + a size sort. The build emits ~12 chunks
// named `index-<hash>.js` (CodeMirror language packs also get that name
// pattern), and today's main chunk happens to also be the largest file —
// but that's an accident of what currently lives in it, not a guarantee.
// If a vendor chunk ever outgrew the main chunk, the old
// `/^index-[a-z0-9_-]+\.js$/i` + size-sort heuristic would silently measure
// the wrong file (see docs/superpowers/specs/
// 2026-08-18-dev-loop-ci-build-times-plan.md §0.3 item 13). The manifest's
// `index.html` entry always points at the true entry chunk, regardless of
// its name or size.
function findMainChunkFileName() {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(MANIFEST, "utf-8"));
  } catch (err) {
    console.error(`\nCannot read Vite manifest at ${MANIFEST}: ${err.message}`);
    console.error(`Ensure \`build.manifest: true\` is set in vite.config.ts and re-run \`pnpm build\`.`);
    process.exit(2);
  }

  const entry = Object.values(manifest).find((chunk) => chunk.isEntry);
  if (!entry || !entry.file) {
    console.error(`\nNo entry chunk (isEntry: true) found in ${MANIFEST}.`);
    process.exit(2);
  }

  return basename(entry.file);
}
