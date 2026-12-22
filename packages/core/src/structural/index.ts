/**
 * @gitwand/core v2.3 — Structural (AST-based) merge dispatcher
 *
 * Provides `tryStructuralMergeResolve()`, an async entry point that:
 *
 * 1. Reconstructs the three file versions (base/ours/theirs) from the
 *    Git conflict markers in the conflicted content.
 * 2. Parses each version with tree-sitter (via `web-tree-sitter`, optional peer).
 * 3. Extracts top-level entities and matches them across the three versions.
 * 4. Merges entities individually — only auto-resolvable conflicts are handled.
 * 5. Reconstructs the merged file following theirs entity order.
 *
 * Returns `null` (never throws) when:
 * - `web-tree-sitter` is not installed (graceful degradation)
 * - The grammar WASM file is unavailable
 * - Any version has parse errors
 * - A conflict has no base section (diff2), or two entities share a signature
 * - The merged file would lose a line, or bring a removed one back
 * - Any entity has a real (both-changed-diff) conflict
 *
 * In all these cases the caller falls back to the standard hunk-based resolver.
 */

import { parseConflictMarkers } from "../parser.js";
import { findMiscountedLine } from "../resolver/lost-lines.js";
import { validateMergedContent } from "../resolver/validation.js";
import type { MergeResult, ValidationResult, ConflictHunk, HunkResolution, MergeStats } from "../types.js";
import { loadGrammarForFile } from "./parsers/grammars/ts.js";
import { createParser, type LoaderOptions } from "./parsers/loader.js";
import { extractEntities, hasParseErrors } from "./entities.js";
import { matchEntities } from "./matching.js";
import { mergeEntity, hasEntityConflict } from "./merge.js";
import { reconstructFile } from "./reconstruct.js";
import { isStructuralLanguage } from "./parsers/grammars/languages.js";

// ─── Re-exports ───────────────────────────────────────────────────────────────

export type { LoaderOptions as StructuralLoaderOptions };
export { isStructuralLanguage };
export type { SupportedLanguage } from "./parsers/grammars/languages.js";

// ─── Backward-compat alias ────────────────────────────────────────────────────

/**
 * Returns `true` for `.ts` and `.tsx` files.
 * @deprecated Use `isStructuralLanguage` — now covers JS/JSX/Python/Go/Rust too.
 */
export function isTypeScriptFile(filePath: string): boolean {
  return /\.(ts|tsx)$/i.test(filePath) && !/\.d\.ts$/i.test(filePath);
}

// ─── Version reconstruction ───────────────────────────────────────────────────

interface VersionTriple {
  base: string;
  ours: string;
  theirs: string;
}

/**
 * Reconstruct the three clean file versions from a conflicted file.
 *
 * - `ours`   = text segments + ours lines from each conflict hunk
 * - `theirs` = text segments + theirs lines from each conflict hunk
 * - `base`   = text segments + base lines
 *
 * `null` when a conflict has no base section (diff2): with a guessed base, one
 * side's changes look like the original text and the merge drops them.
 */
function reconstructVersions(conflictedContent: string): VersionTriple | null {
  const { segments } = parseConflictMarkers(conflictedContent);

  const oursLines: string[] = [];
  const theirsLines: string[] = [];
  const baseLines: string[] = [];

  for (const seg of segments) {
    if (seg.type === "text") {
      oursLines.push(...seg.lines);
      theirsLines.push(...seg.lines);
      baseLines.push(...seg.lines);
    } else {
      const { conflict } = seg;
      oursLines.push(...conflict.oursLines);
      theirsLines.push(...conflict.theirsLines);
      if (conflict.baseLines.length === 0 && !conflict.emptyBase) return null;
      baseLines.push(...conflict.baseLines);
    }
  }

  return {
    base: baseLines.join("\n"),
    ours: oursLines.join("\n"),
    theirs: theirsLines.join("\n"),
  };
}

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * Attempt structural (AST-based) merge resolution for a TypeScript/TSX file.
 *
 * @param conflictedContent - File content with Git conflict markers
 * @param filePath          - File path (grammar selection + type detection)
 * @param opts              - Optional loader overrides (WASM paths, custom loaders)
 * @returns Merged content string on success, `null` on any failure
 */
export async function tryStructuralMergeResolve(
  conflictedContent: string,
  filePath: string,
  opts: LoaderOptions = {},
): Promise<string | null> {
  // Only handle supported languages
  if (!isStructuralLanguage(filePath)) return null;

  // Load tree-sitter grammar (returns null if optional peer not installed)
  const language = await loadGrammarForFile(filePath, opts);
  if (!language) return null;

  // Create parser
  const parser = await createParser(language, opts);
  if (!parser) return null;

  // Reconstruct the three file versions
  const versions = reconstructVersions(conflictedContent);
  if (!versions) return null;
  const { base, ours, theirs } = versions;

  // Parse all three versions
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = parser as any;
  const [baseTree, oursTree, theirsTree] = [base, ours, theirs].map((src) => p.parse(src));

  // Abort on parse errors in any version
  if (hasParseErrors(baseTree) || hasParseErrors(oursTree) || hasParseErrors(theirsTree)) {
    return null;
  }

  // Extract top-level entities
  const baseEntities = extractEntities(baseTree, base);
  const oursEntities = extractEntities(oursTree, ours);
  const theirsEntities = extractEntities(theirsTree, theirs);

  // Entities are matched by signature: two with the same one in a file (two
  // imports of one module) cannot be told apart, and one would replace the other.
  const allEntities = [baseEntities, oursEntities, theirsEntities];
  if (allEntities.some(hasDuplicateSignature) || repeatedTextChanged(allEntities)) return null;

  if (bothReplaced(baseEntities, oursEntities, theirsEntities)) return null;
  if (bothDeclare(baseEntities, oursEntities, theirsEntities)) return null;

  // 3-way entity matching
  const matches = matchEntities(baseEntities, oursEntities, theirsEntities);

  // Entity-level merge decisions
  const merges = matches.map(mergeEntity);

  // Abort if any entity has a real conflict
  if (hasEntityConflict(merges)) return null;

  // Reconstruct the merged file
  const mergedContent = reconstructFile(merges, theirsEntities, oursEntities, theirs, ours);
  if (mergedContent === null) return null;

  // Comments between entities come from theirs only, and an entity matcher can
  // be wrong: never return a file that lost or brought back a line. A line both
  // sides added (`#[test]` above two functions) must be there twice.
  const [b, o, t, m] = [base, ours, theirs, mergedContent].map((text) => text.split("\n"));
  if (findMiscountedLine(b, o, t, m, "count-twice") !== null) return null;

  return mergedContent;
}

/**
 * Whether a base entity is gone from both sides while one of them added
 * something: `TIMEOUT = 10` changed to 20 and to 30. A statement is matched by
 * its text, so an edit looks like a removal plus an addition, and the merge
 * would keep both versions of it (or the edited one of a deleted statement).
 */
function bothReplaced(...[base, ours, theirs]: { signature: string }[][]): boolean {
  const [b, o, t] = [base, ours, theirs].map((entities) => new Set(entities.map((e) => e.signature)));
  const added = [...o, ...t].some((signature) => !b.has(signature));
  return added && [...b].some((signature) => !o.has(signature) && !t.has(signature));
}

const DECLARED_NAME =
  /^(?:(?:export|default|declare|abstract|async|unsafe|pub(?:\([^)]*\))?)\s+)*(?:function\s*\*?|const|let|var|class|interface|type|enum|namespace|def|fn|struct|trait|mod|static|func)\s+(?:mut\s+)?([\w$]+)/;
const ASSIGNED_NAME = /^([\w$.]+)\s*(?::[^=\n]+)?=(?!=)/;

/** The name a top-level node declares or assigns, if it is a simple one. */
function declaredName(text: string): string | null {
  const code = text.replace(/^(?:@.*\r?\n\s*)+/, "");
  return DECLARED_NAME.exec(code)?.[1] ?? ASSIGNED_NAME.exec(code)?.[1] ?? null;
}

/**
 * Whether both sides added the same name in two forms (`function foo` and
 * `export const foo`): their signatures differ, and both would be kept.
 */
function bothDeclare(...[base, ours, theirs]: { signature: string; text: string }[][]): boolean {
  const known = new Set(base.map((e) => e.signature));
  const added = [ours, theirs].map((side) => side.filter((e) => !known.has(e.signature)));
  const names = new Map(added[0].map((e) => [declaredName(e.text), e.signature]));
  return added[1].some((e) => {
    const name = declaredName(e.text);
    return name !== null && names.has(name) && names.get(name) !== e.signature;
  });
}

/**
 * A comment repeated in a file (`// ----`) is matched by its rank, which only
 * means the same one in the three versions when none was added or removed.
 */
function repeatedTextChanged(versions: { text: string; kind: string }[][]): boolean {
  const counts = versions.map((entities) => {
    const count = new Map<string, number>();
    for (const e of entities) if (e.kind === "other") count.set(e.text, (count.get(e.text) ?? 0) + 1);
    return count;
  });
  const texts = new Set(counts.flatMap((count) => [...count.keys()]));
  return [...texts].some((text) => {
    const n = counts.map((count) => count.get(text) ?? 0);
    return Math.max(...n) > 1 && new Set(n).size > 1;
  });
}

function hasDuplicateSignature(entities: { signature: string }[]): boolean {
  return new Set(entities.map((e) => e.signature)).size !== entities.length;
}

// ─── MergeResult wrapper ──────────────────────────────────────────────────────

/**
 * Wrap a structurally merged content string in a `MergeResult` object.
 *
 * All hunks are marked as auto-resolved via the "structural-merge" resolver.
 * This keeps the return type compatible with the synchronous `resolve()`.
 */
export function wrapStructuralResult(
  conflictedContent: string,
  mergedContent: string,
  filePath: string,
): MergeResult {
  const { segments } = parseConflictMarkers(conflictedContent);

  const hunks: ConflictHunk[] = segments
    .filter((s): s is Extract<typeof s, { type: "conflict" }> => s.type === "conflict")
    .map((s) => ({
      baseLines: s.conflict.baseLines,
      oursLines: s.conflict.oursLines,
      theirsLines: s.conflict.theirsLines,
      startLine: s.conflict.startLine,
      type: "complex" as const,
      confidence: {
        score: 100,
        label: "certain" as const,
        dimensions: {
          typeClassification: 100,
          dataRisk: 0,
          scopeImpact: 0,
          fileFrequency: 0,
          baseAvailability: s.conflict.baseLines.length > 0 ? 100 : 0,
        },
        boosters: ["structural-merge"],
        penalties: [],
      },
      explanation: "Resolved by a structural merge (tree-sitter AST)",
      explanationRef: { key: "structuralMerge" as const },
      trace: {
        steps: [],
        selected: "complex" as const,
        summary: "Resolved by structural AST analysis: merged per TypeScript entity",
        hasBase: s.conflict.baseLines.length > 0,
      },
    }));

  const resolutions: HunkResolution[] = hunks.map((hunk) => ({
    hunk,
    resolvedLines: null,
    autoResolved: true,
    resolutionReason: "structural-merge: resolved by tree-sitter AST analysis",
  }));

  const byType = hunks.length > 0 ? ({ complex: hunks.length } as MergeStats["byType"]) : ({} as MergeStats["byType"]);

  const validation: ValidationResult = validateMergedContent(mergedContent, filePath);

  return {
    filePath,
    mergedContent,
    hunks,
    resolutions,
    stats: {
      totalConflicts: hunks.length,
      autoResolved: hunks.length,
      remaining: 0,
      byType,
    },
    validation,
  };
}
