/**
 * GitWand Conflict Resolver — orchestration.
 *
 * Moteur de résolution automatique des conflits. Pour chaque hunk :
 * 1. applique la pénalité « zone chaude » (v1.4) si nécessaire,
 * 2. reclassifie les hunks complex en `generated_file` si le chemin matche,
 * 3. tente un résolveur format-aware (JSON/MD/YAML/Vue/CSS/imports…),
 * 4. à défaut, applique la politique de merge et le seuil de confiance,
 * 5. invoque le moteur textuel (`assembleResolution`),
 * 6. valide le contenu fusionné en sortie (marqueurs résiduels, JSON).
 *
 * Issu du split P1.1 de `resolver.ts`. Le fichier `packages/core/src/resolver.ts`
 * reste en place comme shim de re-export pour les consommateurs qui importent
 * `resolve` depuis `../resolver.js`.
 */

import { retractForInvariant, retractForParseTree, withoutFormatResolver } from "./retract.js";
import { countByType } from "../stats/tiers.js";
import type {
  ClassifyInput,
  ConfidenceScore,
  ConflictHunk,
  ConflictType,
  ExternalValidationResult,
  GitWandOptions,
  HunkResolution,
  MergeResult,
  MergeStats,
  ValidationResult,
} from "../types.js";
import {
  tryStructuralMergeResolve,
  wrapStructuralResult,
  isStructuralLanguage,
  type StructuralLoaderOptions,
} from "../structural/index.js";
import { parseConflictMarkers, toConflictHunk } from "../parser.js";

import { EMPTY_VALIDATION, validateMergedContent } from "./validation.js";
import { checkParseTreeValid } from "./validate-parse-tree.js";
import { runStrictValidation } from "./validate-strict.js";
import { isGeneratedFile, reclassifyIfGenerated } from "./generated-detection.js";
import { findEcosystem } from "../regenerate/registry.js";
import { buildRegenerationPlan, type RegenerationPlan } from "../regenerate/plan.js";
import { isChangelogFile } from "./validation.js";
import {
  CONFIDENCE_ORDER,
  checkConfidenceGate,
  DEFAULT_OPTIONS,
  applyFileFrequencyPenalty,
  computeEffectiveMinConfidence,
  computeEffectivePolicy,
} from "./policy.js";
import { dispatchFormatAware } from "./format-dispatch.js";
import { assembleResolution } from "./assemble.js";
import { setLlmFallbackEnabled, isLlmFallbackEnabled } from "../patterns/llm-proposed.js";
import { setRefMergeEnabled } from "../patterns/refactoring-aware-merge.js";
import complexPattern from "../patterns/complex.js";
import { runLlmFallbackPhase } from "./llm-pipeline.js";

/**
 * Résout automatiquement un hunk de conflit.
 *
 * @param hunk - Le hunk à résoudre
 * @param filePath - Chemin du fichier (pour le dispatch format-aware et la politique)
 * @param options - Options de configuration (complètes, déjà fusionnées avec les défauts)
 * @returns Les lignes résolues + la raison, ou `null` + raison de refus
 */
/**
 * accuracy lot 1 — Types de hunk qu'un pattern textuel peut résoudre sans risque même
 * dans un fichier généré : ils ne fabriquent aucun contenu (ils prennent un
 * côté existant ou constatent l'identité des deux).
 */
const SAFE_TEXTUAL_ON_GENERATED: ReadonlySet<ConflictType> = new Set([
  "same_change",
  "one_side_change",
  "delete_no_change",
  "whitespace_only",
]);

/**
 * accuracy lot 1 — Contrat du classifieur : un hunk `complex` résolu par un résolveur
 * format-aware est reclassifié `format_semantic`, avec une confiance et une
 * trace — plus jamais un hunk affiché « complex » mais appliqué en douce.
 */
function reclassifyFormatSemantic(hunk: ConflictHunk, resolverUsed: string): ConflictHunk {
  // On ne remplace pas le score du classifieur, on l'augmente : les dimensions
  // (baseAvailability, dataRisk…) et les boosters existants (zdiff3…) restent —
  // la reclassification ajoute l'information « fusion sémantique validée »,
  // elle n'efface pas ce que la classification savait déjà.
  const confidence: ConfidenceScore = {
    score: Math.max(hunk.confidence.score, 78),
    label: "high",
    dimensions: { ...hunk.confidence.dimensions, typeClassification: 85 },
    boosters: [
      ...hunk.confidence.boosters,
      `Format-aware resolver "${resolverUsed}": semantic merge validated for this format`,
    ],
    penalties: hunk.confidence.penalties,
  };
  return {
    ...hunk,
    type: "format_semantic",
    formatResolver: resolverUsed,
    confidence,
    explanation: `Hunk resolved semantically by the "${resolverUsed}" resolver (merged by the format's structure, not by lines).`,
    explanationRef: { key: "formatSemantic", params: [resolverUsed] },
    trace: {
      ...hunk.trace,
      selected: "format_semantic",
      summary: `Format-aware resolver "${resolverUsed}" — reclassified out of complex.`,
      steps: [
        ...hunk.trace.steps,
        {
          type: "format_semantic" as ConflictType,
          passed: true,
          reason: `The "${resolverUsed}" resolver produced a semantic merge; the hunk is no longer "complex".`,
        },
      ],
    },
  };
}

/** The format-semantic explanation, in both forms, on a hunk that keeps its type. */
function explainedAsFormatMerge(hunk: ConflictHunk, resolverUsed: string): ConflictHunk {
  return {
    ...hunk,
    explanation: `Hunk resolved semantically by the "${resolverUsed}" resolver (merged by the format's structure, not by lines).`,
    explanationRef: { key: "formatSemantic", params: [resolverUsed] },
  };
}

/**
 * A format-aware resolution that was not applied (policy, confidence gate).
 * The hunk stays classified `format_semantic`, naming no resolver and not
 * claiming the merge — except an `llm_proposed` one, returned as it came so
 * that the LLM fallback still gets it.
 */
function heldBack(hunk: ConflictHunk, effective: ConflictHunk): ConflictHunk {
  return hunk.type === "llm_proposed" ? hunk : withoutFormatResolver(effective);
}

/**
 * Un résolveur format-aware a établi un vrai conflit (ex. imports : le même
 * module importé sous deux formes). La classification textuelle — par exemple
 * `insertion_at_boundary`, qui garderait les deux lignes — ne tient plus : le
 * hunk devient `complex`, confiance nulle, comme tout conflit qui demande un humain.
 * Avec le fallback LLM activé, il devient (ou reste) `llm_proposed`, avec
 * l'explication et la confiance d'un vrai conflit, pour que la phase LLM le
 * prenne.
 */
function reclassifyFormatConflict(hunk: ConflictHunk, resolverUsed: string, reason: string): ConflictHunk {
  if (hunk.type === "complex") return hunk;
  // `complex` ignore son entrée (score et texte fixes) ; endLine n'est pas porté par le hunk.
  const input: ClassifyInput = { ...hunk, endLine: hunk.startLine };
  // `llm_proposed` est ce que devient `complex` quand le fallback LLM est
  // activé : un vrai conflit établi par le résolveur devient (ou reste)
  // `llm_proposed`, pour que la phase LLM le prenne (en `complex`, elle ne le
  // verrait jamais) — y compris un hunk que le classifieur avait pris pour un
  // pattern textuel (`reorder_only` pour deux réordonnancements de stages) —,
  // avec l'explication et la confiance d'un vrai conflit.
  if (hunk.type === "llm_proposed" || isLlmFallbackEnabled()) {
    return {
      ...hunk,
      type: "llm_proposed",
      confidence: complexPattern.confidence(input),
      explanation: complexPattern.explanation(input),
      explanationRef: complexPattern.explanationRef?.(input),
      trace: {
        ...hunk.trace,
        selected: "llm_proposed",
        summary: `Format-aware resolver "${resolverUsed}" found a genuine conflict — left to the LLM fallback.`,
        steps: [...hunk.trace.steps, { type: "complex" as ConflictType, passed: true, reason }],
      },
    };
  }
  return {
    ...hunk,
    type: "complex",
    confidence: complexPattern.confidence(input),
    explanation: complexPattern.explanation(input),
    explanationRef: complexPattern.explanationRef?.(input),
    trace: {
      ...hunk.trace,
      selected: "complex",
      summary: `Format-aware resolver "${resolverUsed}" found a genuine conflict — reclassified as complex.`,
      steps: [
        ...hunk.trace.steps,
        { type: "complex" as ConflictType, passed: true, reason },
      ],
    },
  };
}

/**
 * accuracy lot 1 — Un hunk non-complex résolu par un résolveur format-aware garde son
 * type (la classification textuelle reste vraie) mais sa confiance intègre la
 * validation sémantique du résolveur : c'est elle qui justifie l'application,
 * et elle doit être visible dans la trace au lieu d'un bypass silencieux.
 */
function boostFormatValidated(hunk: ConflictHunk, resolverUsed: string): ConflictHunk {
  if (CONFIDENCE_ORDER[hunk.confidence.label] >= CONFIDENCE_ORDER.high) return { ...hunk, formatResolver: resolverUsed };
  const confidence: ConfidenceScore = {
    score: Math.max(hunk.confidence.score, 75),
    label: "high",
    dimensions: hunk.confidence.dimensions,
    boosters: [
      ...hunk.confidence.boosters,
      `Format-aware resolver "${resolverUsed}": semantically validated merge for this format`,
    ],
    penalties: hunk.confidence.penalties,
  };
  return { ...hunk, confidence, formatResolver: resolverUsed };
}

/**
 * accuracy lot D — Si `filePath` matche un écosystème connu du registre
 * (lockfiles npm/pnpm/yarn-berry/composer/cargo), calcule le plan de
 * régénération et ajoute l'indice « --regenerate » à la raison de déclin.
 * Sinon, retourne la raison telle quelle sans plan. Centralisé ici : les
 * deux sites de déclin d'un fichier généré (`generatedGate`,
 * `assembleResolution` case "generated_file") appellent ce même helper —
 * `assembleResolution` reste un simple switch lignes-ou-null, il n'a pas
 * connaissance du registre de régénération.
 *
 * (Un troisième site — le seuil `minConfidence` — a été envisagé puis
 * retiré : `computeEffectiveMinConfidence` retourne toujours le PLUS
 * PERMISSIF de la politique et de l'option, et aucun `MergePolicy` ne
 * dépasse "high" ; comme `reclassifyIfGenerated` fixe la confiance d'un
 * hunk `generated_file` à exactement "high", ce seuil ne peut jamais
 * rejeter un tel hunk, quelle que soit l'API publique utilisée. Ce n'était
 * pas un cas rare à couvrir par prudence : c'était du code mort.)
 */
function attachRegenerationPlan(
  filePath: string,
  options: Required<GitWandOptions>,
  reason: string,
): { reason: string; regenerationPlan?: RegenerationPlan } {
  const ecosystem = findEcosystem(filePath);
  if (!ecosystem) return { reason };
  const regenerationPlan = buildRegenerationPlan(filePath, ecosystem, options.regenerationContext);
  return { reason: `${reason} Or re-run with --regenerate.`, regenerationPlan };
}

/**
 * The first non-blank line after a conflict: null at the end of the file,
 * undefined when another conflict comes first.
 */
function lineAfter(
  segments: ReturnType<typeof parseConflictMarkers>["segments"],
  index: number,
): string | null | undefined {
  for (const segment of segments.slice(index + 1)) {
    if (segment.type === "conflict") return undefined;
    const line = segment.lines.find((l) => l.trim() !== "");
    if (line !== undefined) return line;
  }
  return null;
}

function resolveHunk(
  hunk: ConflictHunk,
  filePath: string,
  options: Required<GitWandOptions>,
  genInfo: { generated: boolean; label: string },
  nextLine: string | null | undefined,
): { hunk: ConflictHunk; lines: string[] | null; reason: string; regenerationPlan?: RegenerationPlan } {
  // explainOnly : ne pas appliquer de résolution, juste tracer
  if (options.explainOnly) {
    return {
      hunk,
      lines: null,
      reason: `Explain-only mode: no resolution applied (type: ${hunk.type}, confidence: ${hunk.confidence.label} [score: ${hunk.confidence.score}]).`,
    };
  }

  // accuracy lot 1 — Fichier généré : par défaut on ne fusionne pas, on régénère.
  // Les résolveurs format-aware (lockfiles compris) ne sont même pas tentés ;
  // seuls les patterns textuels qui ne fabriquent rien restent autorisés.
  // accuracy lot F — convention mesurée : dans ce dépôt, le changelog est
  // RECONSTRUIT par l'outillage de release, pas fusionné. Aucune fusion
  // textuelle ne le reproduit (mesuré sur l'historique), donc on décline avec
  // la provenance au lieu de produire une union plausible mais jamais livrée.
  const changelogConv = options.conventions?.changelog;
  if (
    changelogConv?.verdict === "tool-rebuilt" &&
    isChangelogFile(filePath) &&
    !SAFE_TEXTUAL_ON_GENERATED.has(hunk.type)
  ) {
    return {
      hunk,
      lines: null,
      reason: `Changelog rebuilt by this repo's release tooling [convention measured on ${changelogConv.samples} merges, ${Math.round(changelogConv.agreement * 100)}%] — merge declined: resolve the source and re-run the release tool.`,
    };
  }

  const generatedGate = genInfo.generated && !options.resolveGeneratedFiles;
  if (generatedGate && hunk.type !== "generated_file" && !SAFE_TEXTUAL_ON_GENERATED.has(hunk.type)) {
    // accuracy lot D — Si le chemin matche un écosystème connu (lockfiles
    // npm/pnpm/yarn-berry/composer/cargo), on émet un plan de régénération en
    // plus du déclin : le moteur ne l'exécute jamais, il indique juste ce qui
    // le rendrait sûr (sources de vérité propres). L'appelant (CLI) décide.
    const { reason, regenerationPlan } = attachRegenerationPlan(
      filePath,
      options,
      `Generated file (${genInfo.label}) — not merged, regenerated. Resolve the source file then re-run the tool that produces this one (install/build). Auto-resolution available via resolveGeneratedFiles: true.`,
    );
    return { hunk, lines: null, reason, regenerationPlan };
  }

  // Phase 7.3 — Dispatch format-aware. accuracy lot 1 : plus de bypass silencieux —
  // un hunk complex résolu ici est reclassifié `format_semantic` (confiance +
  // trace) puis soumis au même seuil de confiance que les patterns.
  let dispatchNote = "";
  if (!generatedGate) {
    const dispatch = dispatchFormatAware(hunk, filePath, options, nextLine);
    if (dispatch.status === "resolved") {
      // `llm_proposed` is what `complex` becomes while the LLM fallback is on.
      // It keeps that type, so a merge refused here (policy, confidence) or
      // retracted inside `resolve()` still reaches the LLM phase; it says what
      // resolved it: the format resolver. (A parse-tree retraction in
      // resolveAsync returns before that phase, as for every hunk.)
      const effective = hunk.type === "complex"
        ? reclassifyFormatSemantic(hunk, dispatch.resolverUsed)
        : hunk.type === "llm_proposed"
          ? explainedAsFormatMerge(boostFormatValidated(hunk, dispatch.resolverUsed), dispatch.resolverUsed)
          : boostFormatValidated(hunk, dispatch.resolverUsed);
      const { policy: fmtPolicy, cfg: fmtCfg } = computeEffectivePolicy(filePath, options);
      const fmtMinConfidence = computeEffectiveMinConfidence(fmtCfg, options);
      // Une fusion sémantique combine du contenu des deux côtés — même famille
      // de risque que non_overlapping. Les politiques qui l'excluent (strict,
      // prefer-safety) l'excluent donc aussi, comme pour le résolveur imports.
      // An llm_proposed hunk merged here is the same semantic merge (it only
      // keeps its type for the LLM phase): the policy applies to it too.
      if ((effective.type === "format_semantic" || hunk.type === "llm_proposed") && !fmtCfg.allowNonOverlapping) {
        return {
          // Not applied: no resolver produced this hunk's resolution.
          hunk: heldBack(hunk, effective),
          lines: null,
          reason: `Semantic merge (${dispatch.resolverUsed}) disabled by the "${fmtPolicy}" policy — it combines content from both sides.`,
        };
      }
      // v3.11 — barrière unique : label, puis barre numérique optionnelle.
      // La barre est purement soustractive (cf. `checkConfidenceGate`).
      const fmtGate = checkConfidenceGate(
        effective.confidence,
        fmtMinConfidence,
        options.minConfidenceScore,
      );
      if (!fmtGate.passed) {
        const because =
          fmtGate.failedOn === "score"
            ? `below the minConfidenceScore of ${fmtGate.required}`
            : `insufficient (minimum required: ${fmtGate.required}, policy: ${fmtPolicy})`;
        return {
          hunk: heldBack(hunk, effective),
          lines: null,
          reason: `Confidence ${effective.confidence.label} (score: ${effective.confidence.score}) is ${because} to apply the format-aware resolution.`,
        };
      }
      return { hunk: effective, lines: dispatch.lines, reason: dispatch.reason };
    }
    if (dispatch.status === "rejected-policy") {
      return { hunk, lines: null, reason: dispatch.reason };
    }
    if (dispatch.status === "conflict") {
      return { hunk: reclassifyFormatConflict(hunk, dispatch.resolverUsed, dispatch.reason), lines: null, reason: dispatch.reason };
    }
    // dispatch.status === "not-applicable" → on continue vers le moteur textuel.
    // `dispatch.note` porte la raison d'échec du résolveur spécialisé (pour
    // annotation du refus final si le seuil de confiance bloque aussi).
    dispatchNote = dispatch.note;
  }

  // Phase 7.4 — Politique de merge effective pour ce fichier
  const { policy: effectivePolicy, cfg: policyCfg } = computeEffectivePolicy(filePath, options);
  const effectiveMinConfidence = computeEffectiveMinConfidence(policyCfg, options);

  // Vérifier le niveau de confiance minimum
  // v3.11 — même barrière que le chemin format-aware ci-dessus.
  const gate = checkConfidenceGate(
    hunk.confidence,
    effectiveMinConfidence,
    options.minConfidenceScore,
  );
  if (!gate.passed) {
    const because =
      gate.failedOn === "score"
        ? `below the minConfidenceScore of ${gate.required}`
        : `below the ${gate.required} required by the ${effectivePolicy} policy`;
    return {
      hunk,
      lines: null,
      reason: `Confidence ${hunk.confidence.label} (score: ${hunk.confidence.score}) is ${because}.${dispatchNote ? ` [${dispatchNote}]` : ""}`,
    };
  }

  const assembled = assembleResolution(hunk, options, effectivePolicy, policyCfg);

  // accuracy lot D — la majorité des lockfiles réellement en conflit (chevauchement
  // sémantique, pas un pattern "safe") sont reclassifiés `generated_file` par
  // `reclassifyIfGenerated` AVANT `resolveHunk` : le generatedGate ci-dessus ne les
  // voit donc jamais (il exclut explicitement `hunk.type === "generated_file"`). Le
  // déclin arrive ici, dans `assembleResolution`'s case "generated_file" —
  // `assembled.lines === null` sauf opt-in `resolveGeneratedFiles: true` (auquel cas
  // ce chemin prend "accepter theirs" et ne décline jamais). C'est le cas majoritaire
  // visé par le spec finding #1 (0 % d'accord sur generated_file).
  if (genInfo.generated && hunk.type === "generated_file" && assembled.lines === null) {
    const { reason, regenerationPlan } = attachRegenerationPlan(filePath, options, assembled.reason);
    return { hunk, lines: null, reason, regenerationPlan };
  }

  return { hunk, ...assembled };
}

/**
 * Analyse et résout automatiquement les conflits d'un fichier.
 *
 * @param conflictedContent - Le contenu du fichier avec marqueurs de conflit Git
 * @param filePath - Le chemin du fichier (pour le reporting)
 * @param userOptions - Options de configuration
 * @returns Le résultat de la résolution avec traces et validation
 */
export function resolve(
  conflictedContent: string,
  filePath: string,
  userOptions: GitWandOptions = {},
): MergeResult {
  let options = { ...DEFAULT_OPTIONS, ...userOptions };

  // accuracy lot F — précédence : option explicite > convention dérivée > défaut.
  // Seule la convention generatedFiles pilote un interrupteur du moteur en v1 ;
  // elle ne s'applique que si l'appelant n'a PAS exprimé de choix.
  const generatedConv = options.conventions?.generatedFiles;
  const generatedByConvention =
    userOptions.resolveGeneratedFiles === undefined && generatedConv?.verdict === "merge";
  if (generatedByConvention) {
    options = { ...options, resolveGeneratedFiles: true };
  }

  // v2.6 — RefMerge opt-in : activer le pattern avant classification, désactiver après
  const refEnabled = !!(options.refactoringAware?.enabled);
  if (refEnabled) {
    setRefMergeEnabled(true, options.refactoringAware?.maxRefactoringsPerSide ?? 10);
  }

  const { segments } = parseConflictMarkers(conflictedContent);

  const hunks: ConflictHunk[] = [];
  const resolutions: HunkResolution[] = [];
  const outputLines: string[] = [];
  let allResolved = true;

  // Détecter si le fichier est auto-généré (built-ins + user patterns P2.4)
  const genInfo = isGeneratedFile(filePath, options.generatedFiles);

  // v1.4 — fileFrequency : compteur de hunks "complex" déjà vus dans ce fichier.
  // Appliqué comme pénalité sur la dimension fileFrequency du score de confiance.
  let priorComplexHunks = 0;

  for (const [index, segment] of segments.entries()) {
    if (segment.type === "text") {
      outputLines.push(...segment.lines);
      continue;
    }

    let hunk = toConflictHunk(segment.conflict);

    // v1.4 — Appliquer la pénalité fileFrequency si des hunks complexes ont déjà été vus
    hunk = applyFileFrequencyPenalty(hunk, priorComplexHunks);

    // Si fichier auto-généré et hunk classifié "complex", reclassifier en "generated_file"
    hunk = reclassifyIfGenerated(hunk, genInfo);

    const {
      hunk: effectiveHunk,
      lines: resolvedLines,
      reason: resolutionReason,
      regenerationPlan,
    } = resolveHunk(hunk, filePath, options, genInfo, lineAfter(segments, index));
    hunk = effectiveHunk;
    hunks.push(hunk);

    const autoResolved = resolvedLines !== null;

    // v1.4 — Incrémenter le compteur de hunks complexes non résolus pour fileFrequency.
    // `llm_proposed` est ce que devient `complex` quand le fallback LLM est
    // activé (y compris un vrai conflit établi par un résolveur de format) : il
    // compte de même, sinon le fallback relâcherait la pénalité des hunks suivants.
    if (!autoResolved && (hunk.type === "complex" || hunk.type === "llm_proposed")) {
      priorComplexHunks++;
    }

    // accuracy lot F — provenance : toute résolution (ou déclin) d'un fichier
    // généré influencée par une convention mesurée le dit dans sa raison.
    let finalReason = resolutionReason;
    if (genInfo.generated && generatedConv) {
      const prov = `[convention measured on ${generatedConv.samples} merges, ${Math.round(generatedConv.agreement * 100)}%: this repo ${generatedConv.verdict === "merge" ? "merges" : "regenerates"} its generated files]`;
      if ((generatedByConvention && autoResolved) || (generatedConv.verdict === "regenerate" && !autoResolved)) {
        finalReason = `${resolutionReason} ${prov}`;
      }
    }

    resolutions.push({ hunk, resolvedLines, autoResolved, resolutionReason: finalReason, regenerationPlan });

    if (autoResolved) {
      outputLines.push(...resolvedLines);
      if (options.verbose) {
        console.log(
          `  [GitWand] Auto-resolved (${hunk.type}): L${hunk.startLine} — ${hunk.explanation}`,
        );
        console.log(`    Trace: ${hunk.trace.summary}`);
      }
    } else {
      // Remettre les marqueurs de conflit pour les conflits non résolus
      outputLines.push(`<<<<<<< ours`);
      outputLines.push(...hunk.oursLines);
      if (hunk.baseLines.length > 0) {
        outputLines.push(`||||||| base`);
        outputLines.push(...hunk.baseLines);
      }
      outputLines.push(`=======`);
      outputLines.push(...hunk.theirsLines);
      outputLines.push(`>>>>>>> theirs`);
      allResolved = false;
    }
  }

  // Calculer les stats
  // Un llm_proposed fusionné par un résolveur de format compte comme
  // format_semantic (cf. `statsTypeOf`).
  const byType = countByType(hunks);

  const autoResolvedCount = resolutions.filter((r) => r.autoResolved).length;

  const stats: MergeStats = {
    totalConflicts: hunks.length,
    autoResolved: autoResolvedCount,
    remaining: hunks.length - autoResolvedCount,
    byType,
  };

  // v2.6 — Désactiver le flag RefMerge après traitement
  if (refEnabled) setRefMergeEnabled(false);

  const mergedContent = allResolved ? outputLines.join("\n") : null;

  // Phase 7.2 — Validation post-merge
  const validation: ValidationResult = mergedContent !== null
    ? validateMergedContent(mergedContent, filePath)
    : EMPTY_VALIDATION;

  // accuracy lot 1 — Une violation d'invariant de format (deux « Unreleased » dans un
  // changelog, clé JSON dupliquée…) rétracte les résolutions automatiques du
  // fichier, comme la validation parse-tree le fait déjà pour la syntaxe.
  // Une résolution qui casse un invariant n'est pas appliquée, quel que soit
  // le pattern qui l'a produite.
  if (mergedContent !== null && validation.invariantErrors && validation.invariantErrors.length > 0) {
    const retracted = retractForInvariant(hunks, resolutions, validation.invariantErrors.join(" "));
    return {
      filePath,
      mergedContent: null,
      hunks: retracted.hunks,
      resolutions: retracted.resolutions,
      // Retirées, les fusions des résolveurs de format ne comptent plus comme telles.
      stats: { ...stats, autoResolved: 0, remaining: stats.totalConflicts, byType: countByType(retracted.hunks) },
      validation: { ...validation, isValid: false },
    };
  }

  return {
    filePath,
    mergedContent,
    hunks,
    resolutions,
    stats,
    validation,
  };
}

/**
 * Async variant of `resolve()` — attempts structural (AST-based) merge for
 * TypeScript/TSX files before falling back to the standard hunk-by-hunk engine.
 * Additionally runs parse-tree validation (v2.4) and optionally strict validation
 * (tsc/eslint) when `validationLevel: "strict"` is configured.
 *
 * Structural merge requires `web-tree-sitter` as an **optional** peer dependency.
 * If it is not installed, `resolveAsync()` behaves identically to `resolve()` with
 * the addition of the parse-tree validation pass.
 *
 * ### v2.4 — Parse-tree validation & retraction
 *
 * After hunk-based resolution produces a `mergedContent`, `resolveAsync()` re-parses
 * it with tree-sitter. If the tree contains ERROR nodes (indicating the merged code is
 * syntactically broken), every auto-resolved hunk is **retracted**:
 *
 * - `resolution.autoResolved` → `false`
 * - `resolution.resolvedLines` → `null`
 * - `hunk.confidence.dimensions.postMergeRisk` → `100`
 * - `validation.parseTreeValid` → `false`
 * - `mergedContent` → `null` (conflicts restored as markers)
 *
 * This eliminates the class of false-positives where the resolver auto-merged code
 * that compiles/runs fine locally but is syntactically invalid (e.g. from two hunks
 * interacting unexpectedly).
 *
 * @param conflictedContent - File content with Git conflict markers
 * @param filePath          - File path (format detection + grammar selection)
 * @param userOptions       - GitWand options (same as `resolve()`)
 * @param structuralOpts    - Optional tree-sitter loader overrides
 */
export async function resolveAsync(
  conflictedContent: string,
  filePath: string,
  userOptions: GitWandOptions = {},
  structuralOpts: StructuralLoaderOptions = {},
): Promise<MergeResult> {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };

  // ─── 1. Tentative de merge structurel (v2.3) ──────────────────────────────
  if (isStructuralLanguage(filePath)) {
    try {
      const merged = await tryStructuralMergeResolve(
        conflictedContent,
        filePath,
        structuralOpts,
      );
      if (merged !== null) {
        const result = wrapStructuralResult(conflictedContent, merged, filePath);
        // Validation parse-tree sur le résultat structurel (devrait toujours passer,
        // mais on vérifie quand même par cohérence).
        const parseTreeValid = await checkParseTreeValid(result.mergedContent ?? "", filePath, structuralOpts);
        return {
          ...result,
          validation: { ...result.validation, parseTreeValid, externalValidation: null },
        };
      }
    } catch {
      // Structural merge failed unexpectedly — fall through to hunk-based resolver
    }
  }

  // ─── 2. Résolution hunk-par-hunk (synchrone) ─────────────────────────────
  //   Si le LLM fallback est activé, on positionne le flag avant la classification
  //   pour que `llmProposed.detect()` retourne true sur les hunks complex.
  //   Le flag est réinitialisé immédiatement après `resolve()` — il ne doit pas
  //   persister entre appels (module-level state, potentiellement partagé).
  const llmEnabled = !!(options.llmFallback?.enabled && options.llmFallback?.endpoint);
  // Coupling fix (v3.4) — the LLM path must only be reachable for hunks no
  // enabled deterministic pattern can resolve. Force refactoringAware on
  // whenever llmFallback is on, so a rename-on-both-sides hunk never skips
  // the deterministic recoverer just because the user only opted into the LLM.
  const effectiveOptions = llmEnabled
    ? { ...userOptions, refactoringAware: { ...options.refactoringAware, enabled: true } }
    : userOptions;
  // try/finally : le drapeau est global au module ; resté levé après une
  // exception, il ferait classer `llm_proposed` les hunks des resolve() suivants.
  if (llmEnabled) setLlmFallbackEnabled(true);
  let result: MergeResult;
  try {
    result = resolve(conflictedContent, filePath, effectiveOptions);
  } finally {
    if (llmEnabled) setLlmFallbackEnabled(false);
  }

  if (options.verbose && llmEnabled && result.resolutions.some((r) => !r.autoResolved && r.hunk.type === "llm_proposed")) {
    console.error("[GitWand] LLM fallback triggered — phase 5 waiting for unresolved llm_proposed hunks.");
  }

  // Rien à valider si la résolution n'est pas complète et pas de LLM fallback
  if (result.mergedContent === null) {
    if (!llmEnabled) return result;
    // Phase 5 — LLM fallback pour les hunks llm_proposed non résolus
    return runLlmFallbackPhase(conflictedContent, result, filePath, options, structuralOpts);
  }

  // ─── 3. v2.4 — Validation parse-tree ─────────────────────────────────────
  //   Skipped when validationLevel === "off" (performance mode).
  if (options.validationLevel === "off") {
    return { ...result, validation: { ...result.validation, parseTreeValid: null, externalValidation: null } };
  }

  const parseTreeValid = await checkParseTreeValid(result.mergedContent, filePath, structuralOpts);

  if (parseTreeValid === false) {
    // Parse-tree invalide → rétraction de toutes les résolutions automatiques.
    // On ne peut pas savoir quel hunk a cassé la syntaxe sans une analyse fine,
    // donc on est conservatif : tout remettre en conflits manuels.
    const retracted = retractForParseTree(result.hunks, result.resolutions);
    const retractedResolutions = retracted.resolutions;

    return {
      ...result,
      hunks: retracted.hunks,
      // mergedContent = null indique aux consommateurs que des conflits subsistent.
      // Le contenu original (avec marqueurs) est conservé dans conflictedContent
      // par l'appelant — ici on expose uniquement la MergeResult enrichie.
      mergedContent: null,
      resolutions: retractedResolutions,
      stats: {
        ...result.stats,
        autoResolved: 0,
        remaining: result.stats.totalConflicts,
        byType: countByType(retracted.hunks),
      },
      validation: {
        ...result.validation,
        isValid: false,
        parseTreeValid: false,
      },
    };
  }

  // ─── 4. v2.4 — Validation stricte opt-in (tsc / eslint) ─────────────────
  let externalValidation: ExternalValidationResult | null = null;
  if (options.validationLevel === "strict") {
    const tools: Array<"tsc" | "eslint"> = options.validationTools ?? ["tsc"];
    const strictResult = await runStrictValidation(result.mergedContent, filePath, tools);
    const failedTool = (strictResult.toolsFailed[0] ?? strictResult.toolsRun[0] ?? "tsc") as "tsc" | "eslint";
    externalValidation = {
      tool: failedTool,
      errors: strictResult.errors,
      passed: strictResult.errors.length === 0,
    };
  }

  return {
    ...result,
    validation: {
      ...result.validation,
      parseTreeValid,
      externalValidation,
      ...(externalValidation && !externalValidation.passed ? { isValid: false } : {}),
    },
  };
}
