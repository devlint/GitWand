/**
 * How the engine sees the files of a merge that has not happened: the options it gets and
 * what becomes of each file. Shared by the Conflict Predictor (`useMergePreview`) and the
 * workspace's predictions, so the two cannot drift apart.
 *
 * On an eager path (AppHeader → BranchSelector → useMergePreview): types only from
 * `@gitwand/core`, whose values are imported dynamically.
 */
import type { GitWandOptions, MergeContext } from "@gitwand/core";
import type { CoreEngineFacade } from "./coreEngine.js";
import type { PreviewFileResult, PreviewFileStatus, PreviewHunk, PreviewOperation } from "../composables/useMergePreview";

/**
 * Options handed to the engine for a preview.
 *
 * Mirrors what `useGitWand.loadRealFiles` builds for a real resolution, so
 * the prediction is made under the same rules the apply will use, with two
 * deliberate differences:
 *
 *  - **no `llmFallback`.** A preview is a read-only glance at a merge that
 *    has not happened; it must never cost money or seconds. This is the one
 *    remaining, documented source of under-estimation.
 *  - **`mergeContext` comes from the operation being previewed**, not from
 *    `.git` state, because nothing is in progress yet. That is exactly the
 *    context the engine wants (accuracy lot C): the marker convention makes
 *    "ours" the target side for merge, rebase and cherry-pick alike.
 */
export async function previewOptions(rcRaw: string, operation: PreviewOperation): Promise<GitWandOptions> {
  let options: GitWandOptions = {};
  try {
    if (rcRaw.trim()) {
      const { parseGitwandrc } = await import("@gitwand/core");
      const cfg = parseGitwandrc(rcRaw);
      if (cfg) {
        options = {
          policy: cfg.policy,
          patternOverrides: cfg.patterns,
          generatedFiles: cfg.generatedFiles,
          resolveGeneratedFiles: cfg.resolveGeneratedFiles,
        };
      }
    }
  } catch {
    // Invalid .gitwandrc → engine defaults, same as the real path.
  }
  const mergeContext: MergeContext = { operation, targetSide: "ours" };
  return { ...options, mergeContext };
}

/** One file of a simulated operation, as `preview_merge` and its siblings return it. */
export interface RawPreviewFile {
  file_path: string;
  conflict_content: string;
  has_conflicts: boolean;
  is_add_delete: boolean;
}

/** What the engine would make of `raw`. */
export async function classifyPreviewFile(
  core: Pick<CoreEngineFacade, "resolveAsync">,
  raw: RawPreviewFile,
  options: GitWandOptions,
): Promise<PreviewFileResult> {
  if (!raw.has_conflicts && !raw.is_add_delete) {
    // Fichier modifié d'un seul côté → pas de conflit
    return {
      filePath: raw.file_path,
      status: "clean",
      totalConflicts: 0,
      autoResolved: 0,
      conflictTypes: [],
      hunks: [],
    };
  }

  if (raw.is_add_delete) {
    return {
      filePath: raw.file_path,
      status: "add-delete",
      totalConflicts: 1,
      autoResolved: 0,
      conflictTypes: ["add_delete"],
      hunks: [],
    };
  }

  // Conflit textuel → lancer le résolveur
  if (raw.conflict_content) {
    // `resolveAsync`, not `resolve`: the real apply runs the structural
    // (tree-sitter) pass, and predicting with a weaker engine than the
    // one that will execute is what made the preview a lower bound.
    const result = await core.resolveAsync(raw.conflict_content, raw.file_path, options);
    const types = [...new Set(result.hunks.map(h => h.type))];

    let status: PreviewFileStatus;
    if (result.stats.remaining === 0) {
      status = "auto-resolved";
    } else if (result.stats.autoResolved > 0) {
      status = "partial";
    } else {
      status = "manual";
    }

    // Aperçu hunk-par-hunk : on réutilise la sortie resolve() déjà
    // calculée (pas de second passage) pour alimenter le panel.
    // `resolutions` porte le flag `autoResolved` par hunk ; on retombe
    // sur `hunks` si la liste est vide.
    const hunks: PreviewHunk[] = result.resolutions.length > 0
      ? result.resolutions.map(r => ({
          startLine: r.hunk.startLine,
          type: r.hunk.type,
          autoResolved: r.autoResolved,
          confidenceScore: r.hunk.confidence.score,
          confidenceLabel: r.hunk.confidence.label,
          reason: r.resolutionReason,
          explanation: r.hunk.explanation,
          explanationRef: r.hunk.explanationRef,
        }))
      : result.hunks.map(h => ({
          startLine: h.startLine,
          type: h.type,
          autoResolved: false,
          confidenceScore: h.confidence.score,
          confidenceLabel: h.confidence.label,
          reason: h.explanation,
          explanation: h.explanation,
          explanationRef: h.explanationRef,
        }));

    return {
      filePath: raw.file_path,
      status,
      totalConflicts: result.stats.totalConflicts,
      autoResolved: result.stats.autoResolved,
      conflictTypes: types,
      hunks,
    };
  } else {
    // Pas de contenu → conflit indéterminé
    return {
      filePath: raw.file_path,
      status: "manual",
      totalConflicts: 1,
      autoResolved: 0,
      conflictTypes: ["complex"],
      hunks: [{
      startLine: 0,
      type: "complex",
      autoResolved: false,
      confidenceScore: 0,
      confidenceLabel: "low",
      reason: "No content to analyse: the conflict could not be simulated.",
      explanation: "",
      messageKey: "mergePreview.notSimulated",
    }],
    };
  }
}
