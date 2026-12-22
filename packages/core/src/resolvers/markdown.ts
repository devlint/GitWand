/**
 * GitWand — Résolveur Markdown section-aware
 *
 * Résout les conflits dans les fichiers Markdown en identifiant
 * la structure de sections (headings H1..H6) et en fusionnant
 * section par section lorsque les modifications sont non-overlapping.
 *
 * Stratégie :
 *  1. Détecter les headings dans les trois versions
 *  2. Découper chaque version en sections (heading + contenu jusqu'au prochain heading de niveau ≤)
 *  3. Pour chaque section :
 *      a. Si identique dans ours et theirs → garder
 *      b. Si modifiée d'un seul côté → accepter la modification
 *      c. Si section ajoutée d'un côté → ajouter
 *      d. Si modifiée des deux côtés différemment → conflit
 *     Une section est identifiée par son heading ET ses headings parents.
 *  4. Gestion du frontmatter YAML (entre --- au début du fichier) : traité séparément
 *
 * Limites :
 *  - Ne pas résoudre les conflits intra-section (renvoyés au moteur textuel)
 *  - Pas de merge sémantique du contenu riche (listes, tableaux, code)
 */

import { findMiscountedLine } from "../resolver/lost-lines.js";

// ─── Types internes ───────────────────────────────────────

export interface MarkdownSection {
  /** Heading complet (ex: "## Mon titre") ou null pour le bloc avant le 1er heading */
  heading: string | null;
  /** Niveau du heading (1..6) ou 0 pour le prologue */
  level: number;
  /** Lignes du contenu (sans le heading) */
  lines: string[];
  /** Index de début dans le tableau de lignes source */
  startIdx: number;
}

// ─── Frontmatter ─────────────────────────────────────────

/**
 * Détecte et extrait le frontmatter YAML si présent (--- au début).
 * Retourne { frontmatter: string[], rest: string[] }.
 */
export function extractFrontmatter(lines: string[]): {
  frontmatter: string[];
  rest: string[];
} {
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { frontmatter: [], rest: lines };
  }

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      end = i;
      break;
    }
  }

  if (end === -1) {
    // Pas de frontmatter fermant → traiter comme texte normal
    return { frontmatter: [], rest: lines };
  }

  return {
    frontmatter: lines.slice(0, end + 1),
    rest: lines.slice(end + 1),
  };
}

// ─── Section parsing ──────────────────────────────────────

/**
 * Détecte le niveau d'un heading ATX (`# ... `).
 * Retourne 0 si la ligne n'est pas un heading.
 */
function headingLevel(line: string): number {
  const match = line.match(/^(#{1,6})\s/);
  return match ? match[1].length : 0;
}

/**
 * Découpe un tableau de lignes en sections Markdown.
 * Chaque section commence par un heading ATX.
 * Le contenu avant le premier heading forme une section "prologue" (level 0).
 */
export function parseSections(lines: string[]): MarkdownSection[] {
  const sections: MarkdownSection[] = [];
  let currentSection: MarkdownSection = {
    heading: null,
    level: 0,
    lines: [],
    startIdx: 0,
  };

  // A `# comment` in a code block is not a heading.
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const mark: string | undefined = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1];
    const level = fence === null && mark === undefined ? headingLevel(lines[i]) : 0;
    if (mark !== undefined) {
      if (fence === null) fence = mark;
      else if (mark.startsWith(fence) && lines[i].trim() === mark) fence = null;
    }

    if (level > 0) {
      // Nouveau heading → sauvegarder la section courante, en commencer une nouvelle
      sections.push(currentSection);
      currentSection = {
        heading: lines[i],
        level,
        lines: [],
        startIdx: i,
      };
    } else {
      currentSection.lines.push(lines[i]);
    }
  }

  // Sauvegarder la dernière section
  sections.push(currentSection);

  return sections;
}

// ─── Section key ─────────────────────────────────────────

const PROLOGUE = "__prologue__";

/**
 * One key per section: its heading under its parent headings. The heading
 * alone is not enough: a changelog has one "### Fixed" per version.
 */
function sectionKeys(sections: MarkdownSection[]): string[] {
  const parents: MarkdownSection[] = [];
  return sections.map((section) => {
    if (section.heading === null) return PROLOGUE;
    while (parents.length > 0 && parents[parents.length - 1].level >= section.level) parents.pop();
    parents.push(section);
    return parents.map((p) => p.heading).join("\n");
  });
}

/** The headings of `key` that would hold a new heading of this level. */
function parentsAt(key: string, level: number): string {
  if (key === PROLOGUE) return "";
  return key.split("\n").filter((h) => headingLevel(h) < level).join("\n");
}

/** The section a side ends on. */
function lastKey(keys: string[]): string {
  return keys[keys.length - 1] ?? PROLOGUE;
}

/**
 * Whether what comes after the hunk ends up in the right section. It belongs to
 * the last section of each version (the rest of its text), or to its parents (a
 * subsection): a three-way merge of that owner. When ours cuts a release above
 * `### Fixed` while theirs adds an entry before it, `### Fixed` goes to ours'
 * release.
 *
 * `next` is the first line after the hunk: null at the end of the file.
 */
function keepsWhatFollows(base: string[], ours: string[], theirs: string[], merged: string[], next: string | null): boolean {
  if (next === null) return true;
  const level = headingLevel(next);
  const [b, o, t, m] = [base, ours, theirs, merged].map((keys) =>
    level > 0 ? parentsAt(lastKey(keys), level) : lastKey(keys),
  );
  if (o === t || t === b) return m === o;
  return o === b && m === t;
}

/**
 * The same when the next line is not known (another conflict follows): each
 * side's last section must be the last of the merge, or a sibling of it when it
 * has some text already (`### Added` before `### Fixed`).
 */
function keepsUnknownEnd(sections: MarkdownSection[], keys: string[], merged: string[]): boolean {
  const last = lastKey(keys);
  const end = lastKey(merged);
  if (last === end || !merged.includes(last)) return true;
  const { lines, level } = sections[sections.length - 1];
  return (
    lines.some((line) => line.trim() !== "") &&
    level === (end === PROLOGUE ? 0 : headingLevel(headingOf(end))) &&
    parentsAt(last, level) === parentsAt(end, level)
  );
}

/** The heading a key names, for messages. */
function headingOf(key: string): string {
  return key.slice(key.lastIndexOf("\n") + 1);
}

function trailingBlanks(lines: string[]): number {
  let n = 0;
  while (n < lines.length && lines[lines.length - 1 - n].trim() === "") n++;
  return n;
}

function withoutTrailingBlanks(lines: string[]): string[] {
  return lines.slice(0, lines.length - trailingBlanks(lines));
}

/**
 * Compare deux sections (heading + contenu) pour égalité textuelle, aux lignes
 * vides finales près : une section ajoutée après celle-ci en ajoute une.
 */
function sectionsEqual(a: MarkdownSection, b: MarkdownSection): boolean {
  if (a.heading !== b.heading) return false;
  const [x, y] = [a, b].map((section) => withoutTrailingBlanks(section.lines));
  return x.length === y.length && x.every((line, i) => line === y[i]);
}

// ─── Merge sections ───────────────────────────────────────

export interface MarkdownMergeResult {
  /** Lignes fusionnées (null si conflit non résolvable) */
  mergedLines: string[] | null;
  /** Sections avec conflit non résolu */
  conflictedSections: string[];
  /** Nombre de sections fusionnées automatiquement */
  resolvedSections: number;
  /** Description de la fusion */
  reason: string;
  /**
   * The sections cannot be merged safely, and a text merge that ignores them
   * would do no better: leave the hunk to the user.
   */
  conflict?: boolean;
}

/**
 * Fusionne deux versions Markdown section par section avec une base commune.
 *
 * @param baseLines  - Lignes de la version base
 * @param oursLines  - Lignes de la version ours
 * @param theirsLines - Lignes de la version theirs
 * @param nextLine   - Première ligne non vide après le hunk (null : fin du
 *                     fichier, absent : inconnue)
 */
export function tryResolveMarkdownConflict(
  baseLines: string[],
  oursLines: string[],
  theirsLines: string[],
  nextLine?: string | null,
): MarkdownMergeResult {
  // Extraire frontmatter de chaque version
  const baseFm = extractFrontmatter(baseLines);
  const oursFm = extractFrontmatter(oursLines);
  const theirsFm = extractFrontmatter(theirsLines);

  // Résoudre le frontmatter séparément
  const mergedFrontmatter = resolveFrontmatter(
    baseFm.frontmatter,
    oursFm.frontmatter,
    theirsFm.frontmatter,
  );

  if (mergedFrontmatter === null) {
    return {
      mergedLines: null,
      conflictedSections: ["frontmatter"],
      resolvedSections: 0,
      reason: "Conflict in the YAML frontmatter: manual merging required.",
    };
  }

  // Découper en sections
  const baseSections = parseSections(baseFm.rest);
  const oursSections = parseSections(oursFm.rest);
  const theirsSections = parseSections(theirsFm.rest);

  const baseKeys = sectionKeys(baseSections);
  const oursKeys = sectionKeys(oursSections);
  const theirsKeys = sectionKeys(theirsSections);

  // The same heading twice under one parent: no way to tell which section is
  // which, and matching them anyway would drop one.
  const repeated = [baseKeys, oursKeys, theirsKeys]
    .map((keys) => keys.find((key, i) => keys.indexOf(key) !== i))
    .find((key) => key !== undefined);
  if (repeated !== undefined) {
    return {
      mergedLines: null,
      conflictedSections: [headingOf(repeated)],
      resolvedSections: 0,
      reason: `The heading "${headingOf(repeated)}" appears more than once at the same place: manual merging required.`,
      conflict: true,
    };
  }

  const toMap = (keys: string[], sections: MarkdownSection[]) =>
    new Map<string, MarkdownSection>(keys.map((key, i) => [key, sections[i]]));
  const baseMap = toMap(baseKeys, baseSections);
  const oursMap = toMap(oursKeys, oursSections);
  const theirsMap = toMap(theirsKeys, theirsSections);

  // Only one side changed: its version is the result, wherever it ends.
  const oneSideOnly = [oursLines, theirsLines].some((side) => side.join("\n") === baseLines.join("\n"));

  // Sections moved on one side while the other changed something: left alone.
  const common = (keys: string[], other: string[]) => keys.filter((key) => other.includes(key)).join("\n\n");
  if (!oneSideOnly && common(oursKeys, theirsKeys) !== common(theirsKeys, oursKeys)) {
    return {
      mergedLines: null,
      conflictedSections: [],
      resolvedSections: 0,
      reason: "Markdown sections are in a different order on each side: manual merging required.",
      conflict: true,
    };
  }

  // Resolve each section, then place them: an order that would file a section
  // under another parent (an entry under the wrong version) is not used.
  const merge = (orderedKeys: string[]) => {
    const mergedLines: string[] = [];
    const keptKeys: string[] = [];
    const conflictedSections: string[] = [];
    let resolvedSections = 0;

    for (const key of orderedKeys) {
      const baseSection = baseMap.get(key);
      const oursSection = oursMap.get(key);
      const theirsSection = theirsMap.get(key);

      const resolution = resolveSectionConflict(baseSection, oursSection, theirsSection, key);

      if (resolution.resolved) {
        const lines = resolution.lines;
        if (lines.length > 0 || key === PROLOGUE) keptKeys.push(key);
        mergedLines.push(...lines);
        resolvedSections++;
      } else {
        conflictedSections.push(headingOf(key));
      }
    }

    const placed = sectionKeys(parseSections(mergedLines));
    const wellPlaced =
      placed.length === keptKeys.length &&
      placed.every((key, i) => key === keptKeys[i]) &&
      (oneSideOnly ||
        (nextLine === undefined
          ? keepsUnknownEnd(oursSections, oursKeys, keptKeys) && keepsUnknownEnd(theirsSections, theirsKeys, keptKeys)
          : keepsWhatFollows(baseKeys, oursKeys, theirsKeys, keptKeys, nextLine)));
    return { mergedLines: [...mergedFrontmatter, ...mergedLines], conflictedSections, resolvedSections, wellPlaced };
  };

  const orders = buildSectionOrders(oursKeys, theirsKeys);
  const attempts = orders.map(merge);
  const { mergedLines, conflictedSections, resolvedSections, wellPlaced } =
    attempts.find((attempt) => attempt.wellPlaced) ?? attempts[0];

  // Si des conflits partiels → le contenu est produit mais marqué
  if (conflictedSections.length > 0) {
    return {
      mergedLines: null, // Force resolution manuelle si des sections ont conflicté
      conflictedSections,
      resolvedSections,
      reason: `Partial Markdown merge: ${resolvedSections} section(s) resolved, ${conflictedSections.length} still in conflict (${conflictedSections.join(", ")}).`,
      // The text engine is only safe inside one set of sections: with others
      // added or removed around, it files a line under the wrong one. The same
      // goes for a nested list, where it can move a child to another item.
      conflict:
        new Set([baseKeys, oursKeys, theirsKeys].map((keys) => keys.join("\n\n"))).size > 1 ||
        [...baseLines, ...oursLines, ...theirsLines].some((line) => /^\s+(?:[-*+]|\d+[.)])\s/.test(line)),
    };
  }

  if (!wellPlaced) {
    return {
      mergedLines: null,
      conflictedSections: [],
      resolvedSections: 0,
      reason: "Markdown sections added on both sides cannot be ordered safely: manual merging required.",
      conflict: true,
    };
  }

  const wrong = findMiscountedLine(baseLines, oursLines, theirsLines, mergedLines);
  if (wrong !== null) {
    return {
      mergedLines: null,
      conflictedSections: [],
      resolvedSections: 0,
      reason: `The Markdown merge would lose or bring back a line ("${wrong.trim()}"): manual merging required.`,
      conflict: true,
    };
  }

  return {
    mergedLines,
    conflictedSections: [],
    resolvedSections,
    reason: `Markdown merge succeeded: ${resolvedSections} section(s) merged automatically.`,
  };
}

// ─── Helpers ──────────────────────────────────────────────

function emptySectionFor(key: string): MarkdownSection {
  return { heading: key === PROLOGUE ? null : headingOf(key), level: 0, lines: [], startIdx: 0 };
}

/**
 * Résout le frontmatter : simple comparaison textuelle.
 * Si ours = base → prendre theirs. Si theirs = base → prendre ours.
 * Si same → prendre ours. Sinon null (conflit).
 */
function resolveFrontmatter(
  base: string[],
  ours: string[],
  theirs: string[],
): string[] | null {
  if (base.length === 0 && ours.length === 0 && theirs.length === 0) return [];

  const arrEq = (a: string[], b: string[]) =>
    a.length === b.length && a.every((l, i) => l === b[i]);

  if (arrEq(ours, theirs)) return ours;
  if (arrEq(ours, base)) return theirs; // ours n'a pas changé → prendre theirs
  if (arrEq(theirs, base)) return ours; // theirs n'a pas changé → prendre ours
  return null; // conflit
}

/**
 * Orders to try for the merged sections, best first: ours' order, each section
 * only theirs has going after the one before it in theirs. When ours added
 * sections at that same place, theirs' go after them, or, when that would file
 * them under another parent, before them.
 */
function buildSectionOrders(oursKeys: string[], theirsKeys: string[]): string[][] {
  const inTheirs = new Set(theirsKeys);
  const build = (afterOurs: boolean): string[] => {
    const result = [...oursKeys];
    const placed = new Set(result);
    theirsKeys.forEach((key, i) => {
      if (placed.has(key)) return;
      let at = i > 0 ? result.indexOf(theirsKeys[i - 1]) + 1 : 0;
      while (afterOurs && at < result.length && !inTheirs.has(result[at])) at++;
      result.splice(at, 0, key);
      placed.add(key);
    });
    return result;
  };
  return [build(true), build(false)];
}

interface SectionResolution {
  resolved: boolean;
  lines: string[];
}

// ─── Bullet list merge (v1.4) ─────────────────────────────

const RE_BULLET = /^(\s*)[*-]\s/;

/**
 * Vérifie si un ensemble de lignes est une liste à puces cohérente.
 * Toutes les lignes non-vides doivent commencer par `- ` ou `* ` à l'indentation de base.
 */
function isBulletList(lines: string[]): boolean {
  const contentLines = lines.filter((l) => l.trim() !== "");
  if (contentLines.length === 0) return false;
  return contentLines.every((l) => RE_BULLET.test(l));
}

/**
 * Fusionne deux listes à puces Markdown en union d'items (ours order preserved,
 * items de theirs absents de ours ajoutés à la fin).
 * Retourne null si les items sont en conflit irréductible (même item différent).
 */
function mergeBulletLists(
  baseLines: string[],
  oursLines: string[],
  theirsLines: string[],
): string[] | null {
  // Normaliser : retirer trailing whitespace des items
  const normalize = (l: string) => l.trimEnd();
  const oursNorm   = oursLines.map(normalize);
  const theirsNorm = theirsLines.map(normalize);

  if (oursNorm.join("\n") === theirsNorm.join("\n")) return oursLines;

  const baseNorm = baseLines.map(normalize);
  if (oursNorm.join("\n") === baseNorm.join("\n")) return theirsLines;
  if (theirsNorm.join("\n") === baseNorm.join("\n")) return oursLines;

  // An item is its line and the more indented ones below it: taken alone, a
  // child would be dropped (`  - see docs` under two items) or moved.
  const indentOf = (l: string) => /^\s*/.exec(l)![0].length;
  const top = Math.min(...[...baseNorm, ...oursNorm, ...theirsNorm].filter((l) => l !== "").map(indentOf));
  const itemsOf = (lines: string[]): string[][] => {
    const items: string[][] = [];
    for (const line of lines) {
      if (line.trim() === "") continue;
      if (indentOf(line) === top || items.length === 0) items.push([line]);
      else items[items.length - 1].push(line);
    }
    return items;
  };
  // Text after the bullet marker
  const stripBullet = (l: string) => l.replace(/^\s*[*-]\s+/, "").trimEnd();
  const textOf = (item: string[]) => item.map(stripBullet).join("\n");
  const [baseItems, oursItems, theirsItems] = [baseLines, oursLines, theirsLines].map(itemsOf);
  const [inBase, inOurs, inTheirs] = [baseItems, oursItems, theirsItems].map((items) => new Set(items.map(textOf)));

  // An item gone from both sides while each has a new one: most likely the
  // same item reworded twice, not two items.
  const adds = (side: Set<string>) => [...side].some((text) => !inBase.has(text));
  const goneFromBoth = [...inBase].some((text) => !inOurs.has(text) && !inTheirs.has(text));
  if (goneFromBoth && adds(inOurs) && adds(inTheirs)) return null;

  // Union by item; the same item with other children on each side is a conflict.
  const extra = theirsItems.filter((item) => !inOurs.has(textOf(item)));
  const oursHeads = new Set(oursItems.map((item) => stripBullet(item[0])));
  if (extra.some((item) => oursHeads.has(stripBullet(item[0])))) return null;

  return [...withoutTrailingBlanks(oursLines), ...extra.flat()];
}

/**
 * Résout un conflit pour une section donnée.
 */
function resolveSectionConflict(
  base: MarkdownSection | undefined,
  ours: MarkdownSection | undefined,
  theirs: MarkdownSection | undefined,
  key: string,
): SectionResolution {
  const empty = emptySectionFor(key);

  const b = base ?? empty;
  const o = ours ?? empty;
  const t = theirs ?? empty;

  const toLines = (s: MarkdownSection): string[] => {
    const lines: string[] = [];
    if (s.heading) lines.push(s.heading);
    lines.push(...withFinalBlanks(s.lines));
    return lines;
  };

  // The blank lines before the next section, merged on their own.
  const withFinalBlanks = (lines: string[]): string[] => {
    if (!ours || !theirs) return lines;
    const [nb, no, nt] = [b, o, t].map((s) => trailingBlanks(s.lines));
    const side = !base ? (no >= nt ? o : t) : no === nb ? t : o;
    return [...withoutTrailingBlanks(lines), ...side.lines.slice(side.lines.length - trailingBlanks(side.lines))];
  };

  // Section absente de ours et de base, présente dans theirs → ajout theirs
  if (!ours && !base && theirs) {
    return { resolved: true, lines: toLines(t) };
  }

  // Section absente de theirs et de base, présente dans ours → ajout ours
  if (!theirs && !base && ours) {
    return { resolved: true, lines: toLines(o) };
  }

  // Section supprimée des deux côtés (présente dans base)
  if (base && !ours && !theirs) {
    return { resolved: true, lines: [] };
  }

  // Ours a supprimé, theirs n'a pas changé
  if (base && !ours && theirs && sectionsEqual(b, t)) {
    return { resolved: true, lines: [] };
  }

  // Theirs a supprimé, ours n'a pas changé
  if (base && ours && !theirs && sectionsEqual(b, o)) {
    return { resolved: true, lines: [] };
  }

  // Les deux ont fait la même modification
  if (sectionsEqual(o, t)) {
    return { resolved: true, lines: toLines(o) };
  }

  // Seul ours a changé (theirs = base ou theirs absent)
  if (base && theirs && sectionsEqual(b, t)) {
    return { resolved: true, lines: toLines(o) };
  }

  // Seul theirs a changé (ours = base ou ours absent)
  if (base && ours && sectionsEqual(b, o)) {
    return { resolved: true, lines: toLines(t) };
  }

  // Les deux ont changé différemment
  // v1.4 — Tenter un merge bullet-list si les deux sections sont des listes à puces
  if (isBulletList(o.lines) && isBulletList(t.lines)) {
    const merged = mergeBulletLists(b.lines, o.lines, t.lines);
    if (merged !== null) {
      const resultLines: string[] = [];
      if (o.heading) resultLines.push(o.heading);
      resultLines.push(...withFinalBlanks(merged));
      return { resolved: true, lines: resultLines };
    }
  }

  // Conflit non résolvable
  return { resolved: false, lines: [] };
}
