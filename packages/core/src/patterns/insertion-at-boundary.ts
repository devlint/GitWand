/**
 * Pattern `insertion_at_boundary` — v1.4
 *
 * Détecte les conflits où les deux branches ont uniquement ajouté des lignes
 * par rapport à la base — sans suppression ni modification.
 * Inspiré du comportement ORT merge (Git 2.34+).
 *
 * Cas typiques : liste de dépendances, tableau de routes, définitions d'enum,
 * listes d'exports dans des fichiers partagés.
 *
 * Priority : 57 (après reorder_only, avant value_only_change)
 * Requires : both (diff3 = haute confiance, diff2 = heuristique, confiance réduite)
 *
 * Relation avec non_overlapping (priority 40) :
 *   - non_overlapping traite les cas où le LCS 3-way merge réussit directement
 *   - insertion_at_boundary traite les cas où les insertions tombent au MÊME
 *     point de frontière (le LCS échoue) mais l'analyse sémantique réussit
 */

import type { ClassifyInput, ConfidenceScore, PatternPlugin } from "../types.js";
import type { ExplanationRef } from "../explanation-keys.js";
import { scopeImpact, makeScore, normalizeLine } from "./utils.js";
import { lcs } from "../diff/index.js";

// ─── LCS helpers ─────────────────────────────────────────────
//
// v2.1 : on utilise le backend `lcs` partagé (Histogram par défaut, legacy via
// `GITWAND_DIFF=lcs`) plutôt que le DP plein local. Le code retiré ressemblait
// au DP de `lcs.ts` mais avec une structure de retour différente — on adapte
// donc juste la sortie de `lcs()` (paires `[i, j]`) en un Set d'indices côté
// `modified`.

/**
 * Calcule l'ensemble des indices de `a` qui sont dans le LCS avec `b`.
 * Wrapper sur le backend partagé.
 */
function lcsIndices(a: string[], b: string[]): Set<number> {
  const inLcs = new Set<number>();
  for (const [i] of lcs(a, b)) inLcs.add(i);
  return inLcs;
}

/**
 * Retourne les lignes de `modified` qui ne sont pas dans le LCS avec `base`.
 * Ces lignes sont les "additions" par rapport à la base.
 */
function lcsAdditions(base: string[], modified: string[]): string[] {
  const lcsSet = lcsIndices(modified, base); // indices dans modified qui sont dans le LCS
  return modified.filter((_, i) => !lcsSet.has(i));
}

/**
 * Retourne les lignes de `base` qui ne sont plus dans `modified`.
 * Ces lignes sont les "suppressions" par rapport à la base.
 */
function lcsRemovals(base: string[], modified: string[]): string[] {
  const lcsSet = lcsIndices(base, modified); // indices dans base qui sont dans le LCS
  return base.filter((_, i) => !lcsSet.has(i));
}

/** Vérifie si deux tableaux ont des éléments communs */
function hasOverlap(a: string[], b: string[]): boolean {
  const setA = new Set(a);
  return b.some((l) => setA.has(l));
}

// ─── Heuristique diff2 ────────────────────────────────────────

/**
 * En l'absence de base (diff2), on vérifie que les deux côtés sont
 * des sur-ensembles l'un de l'autre (union sans suppression).
 */
/**
 * Heuristique diff2 stricte : détecte uniquement le cas où un côté est
 * un sous-ensemble de l'autre (tailles différentes).
 * Exemple valide : ours = [A, B, C, NEW] et theirs = [A, B, C]
 * → theirs est un sous-ensemble de ours → ours a inséré NEW.
 *
 * NON applicable quand les deux côtés ont la même taille (cas value_only_change)
 * ou quand les lignes ne sont pas comparables par inclusion.
 */
function detectWithoutBase(h: ClassifyInput): boolean {
  const oursNorm = h.oursLines.map(normalizeLine).filter((l) => l.length > 0);
  const theirsNorm = h.theirsLines.map(normalizeLine).filter((l) => l.length > 0);
  if (oursNorm.length === 0 || theirsNorm.length === 0) return false;
  if (oursNorm.join("\n") === theirsNorm.join("\n")) return false;

  const oursSet = new Set(oursNorm);
  const theirsSet = new Set(theirsNorm);

  // Les tailles doivent différer : un côté a plus de lignes que l'autre
  if (oursSet.size === theirsSet.size) return false;

  // Le plus petit doit être un sous-ensemble du plus grand
  if (oursSet.size < theirsSet.size) {
    return [...oursSet].every((l) => theirsSet.has(l));
  } else {
    return [...theirsSet].every((l) => oursSet.has(l));
  }
}

// ─── Union sans base (diff2) ─────────────────────────────────

/**
 * Union de deux versions sans base, utilisée par la détection diff2 et par
 * l'assemblage : les lignes alignées par la LCS (comparées normalisées, comme
 * la détection) servent d'ancres, et entre deux ancres on garde ce que seul
 * ours a puis ce que seul theirs a. Quand un côté contient l'autre, c'est ce
 * côté-là, quel qu'il soit (l'union est symétrique).
 *
 * `null` — pas une union d'insertions — quand :
 * - une ancre n'a pas le même texte des deux côtés, aux espaces près (une
 *   ligne ré-indentée d'un côté, un espace de fin ajouté) : garder l'un
 *   perdrait le changement de l'autre ; les lignes blanches font exception ;
 * - une même ligne est hors LCS des deux côtés (`}` après `a` d'un côté,
 *   après `b` de l'autre) : déplacée, ou ajoutée de chaque côté à un endroit
 *   différent ? La garder une fois en perdrait une, deux fois en dupliquerait
 *   une.
 */
export function positionalUnion(ours: string[], theirs: string[]): string[] | null {
  const oursKey = ours.map(normalizeLine);
  const theirsKey = theirs.map(normalizeLine);
  const blank = (l: string) => l.trim() === "";
  const exact = (p: Array<[number, number]>) =>
    p.every(([oi, tj]) => ours[oi] === theirs[tj] || (blank(ours[oi]) && blank(theirs[tj])));
  // Alignement normalisé d'abord (comme la détection) ; s'il apparie une
  // variante d'espaces alors qu'une copie exacte existe, l'alignement brut
  // les départage (les lignes non appariées restent comparées normalisées).
  let pairs = lcs(oursKey, theirsKey);
  if (!exact(pairs)) pairs = lcs(ours, theirs);
  // Une ancre doit être identique au caractère près : un espace de fin (saut
  // de ligne Markdown), un double espace dans une chaîne, une indentation
  // changés d'un côté seraient perdus en gardant le texte de l'autre, sans
  // base pour dire qui a changé. Seule exception : une ligne blanche (espaces
  // seuls ou vide), gardée telle que ours l'a.
  if (!exact(pairs)) return null;
  const matchedOurs = new Set(pairs.map(([oi]) => oi));
  const matchedTheirs = new Set(pairs.map(([, tj]) => tj));
  const oursUnmatched = new Set(oursKey.filter((_, k) => !matchedOurs.has(k)));
  if (theirsKey.some((key, k) => !matchedTheirs.has(k) && oursUnmatched.has(key))) return null;
  const out: string[] = [];
  let i = 0;
  let j = 0;
  const flush = (oi: number, tj: number): void => {
    while (i < oi) out.push(ours[i++]);
    while (j < tj) out.push(theirs[j++]);
  };
  for (const [oi, tj] of pairs) {
    flush(oi, tj);
    out.push(ours[i++]);
    j++;
  }
  flush(ours.length, theirs.length);
  return out;
}

// ─── Plugin ──────────────────────────────────────────────────

const insertionAtBoundary: PatternPlugin = {
  type: "insertion_at_boundary",
  priority: 57,
  requires: "both",

  detect(h: ClassifyInput): boolean {
    const hasBase = h.baseLines.length > 0;

    if (!hasBase) {
      // L'union doit aussi pouvoir se faire sans perdre une ré-indentation.
      return detectWithoutBase(h) && positionalUnion(h.oursLines, h.theirsLines) !== null;
    }

    // diff3 : vérifier qu'il n'y a que des ajouts (pas de suppressions)
    const oursRemovals = lcsRemovals(h.baseLines, h.oursLines);
    const theirsRemovals = lcsRemovals(h.baseLines, h.theirsLines);
    const oursAdded = lcsAdditions(h.baseLines, h.oursLines);
    const theirsAdded = lcsAdditions(h.baseLines, h.theirsLines);

    return (
      oursRemovals.length === 0 &&
      theirsRemovals.length === 0 &&
      oursAdded.length > 0 &&
      theirsAdded.length > 0 &&
      !hasOverlap(oursAdded, theirsAdded)
    );
  },

  confidence(h: ClassifyInput): ConfidenceScore {
    const hasBase = h.baseLines.length > 0;
    const totalLines = Math.max(h.oursLines.length, h.theirsLines.length);

    if (hasBase) {
      return makeScore(90, 8, scopeImpact(totalLines), [
        "Pure insertions, base intact on both sides",
      ], []);
    }
    return makeScore(68, 20, scopeImpact(totalLines), [], [
      "Sans base (diff2) — heuristique d'union (−22)",
    ]);
  },

  explanation(h: ClassifyInput): string {
    const hasBase = h.baseLines.length > 0;
    return hasBase
      ? "Both branches only added lines without modifying the base. Resolution: union of the insertions, ours first."
      : "Both branches appear to have only added lines (diff2 heuristic). Resolution: union, ours first.";
  },
  explanationRef(h: ClassifyInput): ExplanationRef {
    return { key: h.baseLines.length > 0 ? "insertion" : "insertionNoBase" };
  },

  passReason(h: ClassifyInput): string {
    const hasBase = h.baseLines.length > 0;
    return hasBase
      ? "No deletions on either side and the insertions are distinct: pure insertions confirmed against the base."
      : "diff2 heuristic: each side is a superset of the other.";
  },

  failReason(h: ClassifyInput): string {
    const hasBase = h.baseLines.length > 0;
    return hasBase
      ? "At least one side has deletions, or insertions that overlap."
      : "The diff2 union heuristic fails: some lines are present on one side and absent from the other, asymmetrically.";
  },
};

export default insertionAtBoundary;
