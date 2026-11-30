/**
 * "Recoverable-before-model" metric (v3.4).
 *
 * Design: docs/superpowers/specs/2026-07-07-recoverable-before-model-metric-design.md §4.B
 *
 * Pure, derived summary over `MergeStats.byType` — NOT a change to resolution
 * logic. Answers: of the residual left after the cheap deterministic passes,
 * how much is still recoverable deterministically before the model is ever
 * invoked?
 *
 * Design note: these fields are deliberately NOT added to `MergeStats` —
 * that struct is a serialized public contract (CLI --json reports, MCP
 * output), and derived metrics stay derived. `summarizeTiers` is a TS-side
 * helper consumed separately by CLI/desktop/MCP. (An earlier revision cited
 * the Rust↔TS parity probe as the reason; that probe covers git commands,
 * not resolution structs — the contract argument is the real one.)
 */

import type { ConflictHunk, ConflictType } from "../types.js";

/**
 * Le type sous lequel un hunk compte dans `MergeStats.byType`. C'est son type,
 * sauf pour un `llm_proposed` (ce que devient `complex` quand le fallback LLM
 * est activé) qu'un résolveur de format a fusionné : il garde ce type pour
 * qu'une fusion retirée reparte au LLM (#324), mais aucun modèle n'a servi —
 * il compte comme `format_semantic` tant que la fusion tient (le résolveur est
 * nommé, le LLM ne l'a pas vu). Retirée ou refusée, le résolveur n'est plus
 * nommé et le hunk recompte comme `llm_proposed`.
 */
export function statsTypeOf(hunk: Pick<ConflictHunk, "type" | "formatResolver" | "trace">): ConflictType {
  if (hunk.type === "llm_proposed" && hunk.formatResolver !== undefined && hunk.trace?.llmTrace === undefined) {
    return "format_semantic";
  }
  return hunk.type;
}

/** `MergeStats.byType` : nombre de hunks par type compté (cf. `statsTypeOf`). */
export function countByType(
  hunks: readonly Pick<ConflictHunk, "type" | "formatResolver" | "trace">[],
): Record<ConflictType, number> {
  const byType = {} as Record<ConflictType, number>;
  for (const hunk of hunks) {
    const type = statsTypeOf(hunk);
    byType[type] = (byType[type] || 0) + 1;
  }
  return byType;
}

export type ResolutionTier = "trivial" | "advancedDeterministic" | "model" | "unresolved";

export interface TierSummary {
  byTier: Record<ResolutionTier, number>;
  /** advancedDeterministic + model + unresolved — everything past the cheap trivial passes. */
  residual: number;
  /** model + unresolved — the bucket a new deterministic pattern must shrink. */
  aiReachable: number;
  /** advancedDeterministic / residual, 0 when residual === 0 (never NaN/Infinity). */
  recoverableBeforeModel: number;
}

/**
 * ConflictType → tier. Exhaustive over the `ConflictType` union — a future
 * addition to that union fails to compile here until classified.
 *
 * `token_level_merge` sits in `advancedDeterministic` even though it never
 * auto-applies without user confirmation (see packages/core/CLAUDE.md) —
 * "recoverable deterministically" means "doesn't need the model", not
 * "applied without a human in the loop".
 */
const TIER_BY_TYPE: Record<ConflictType, ResolutionTier> = {
  same_change: "trivial",
  delete_no_change: "trivial",
  one_side_change: "trivial",
  non_overlapping: "trivial",
  whitespace_only: "trivial",
  reorder_only: "trivial",
  insertion_at_boundary: "trivial",
  value_only_change: "trivial",
  // accuracy lot 1 — generated_file décline par défaut (le fichier se régénère, il ne se
  // fusionne pas) : le compter « trivial » gonflerait la couverture mesurée.
  generated_file: "unresolved",
  refactoring_aware_merge: "advancedDeterministic",
  token_level_merge: "advancedDeterministic",
  format_semantic: "advancedDeterministic",
  llm_proposed: "model",
  complex: "unresolved",
};

export function summarizeTiers(byType: Record<ConflictType, number>): TierSummary {
  const byTier: Record<ResolutionTier, number> = {
    trivial: 0,
    advancedDeterministic: 0,
    model: 0,
    unresolved: 0,
  };

  for (const [type, tier] of Object.entries(TIER_BY_TYPE) as [ConflictType, ResolutionTier][]) {
    byTier[tier] += byType[type] ?? 0;
  }

  const residual = byTier.advancedDeterministic + byTier.model + byTier.unresolved;
  const aiReachable = byTier.model + byTier.unresolved;
  const recoverableBeforeModel = residual === 0 ? 0 : byTier.advancedDeterministic / residual;

  return { byTier, residual, aiReachable, recoverableBeforeModel };
}
