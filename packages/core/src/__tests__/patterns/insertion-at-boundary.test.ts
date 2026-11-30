/**
 * Tests du pattern insertion_at_boundary (v1.4)
 *
 * Fixtures :
 *   F23 — liste de dépendances npm (diff3, insertions distinctes)
 *   F24 — tableau de routes (diff3)
 * + cas diff2, chevauchement, faux positifs
 */

import { describe, it, expect } from "vitest";
import { resolve } from "../../resolver.js";

// ─── F23 — liste de dépendances (diff3) ──────────────────────

describe("F23 — insertion_at_boundary : liste de dépendances npm (diff3)", () => {
  const input = [
    `<<<<<<< ours`,
    `  "lodash": "^4.17.21",`,
    `  "axios": "^1.6.0",`,
    `  "dayjs": "^1.11.10",`,
    `||||||| base`,
    `  "lodash": "^4.17.21",`,
    `  "axios": "^1.6.0",`,
    `=======`,
    `  "lodash": "^4.17.21",`,
    `  "axios": "^1.6.0",`,
    `  "zod": "^3.22.4",`,
    `>>>>>>> theirs`,
  ].join("\n");

  it("classifie en insertion_at_boundary", () => {
    const result = resolve(input, "package.json");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
  });

  it("auto-résout avec haute confiance (diff3)", () => {
    const result = resolve(input, "package.json");
    expect(result.stats.autoResolved).toBe(1);
    expect(["high", "certain"]).toContain(result.hunks[0].confidence.label);
  });

  it("le résultat contient les insertions des deux côtés", () => {
    const result = resolve(input, "package.json");
    const merged = result.mergedContent!;
    expect(merged).toContain("dayjs");
    expect(merged).toContain("zod");
    expect(merged).toContain("lodash");
    expect(merged).toContain("axios");
  });

  it("le booster 'Insertions pures' est présent", () => {
    const result = resolve(input, "package.json");
    expect(result.hunks[0].confidence.boosters.join(" ")).toMatch(/Pure insertions/);
  });
});

// ─── F24 — tableau de routes (diff3) ─────────────────────────

describe("F24 — insertion_at_boundary : tableau de routes (diff3)", () => {
  const input = [
    `<<<<<<< ours`,
    `  { path: "/", component: Home },`,
    `  { path: "/about", component: About },`,
    `  { path: "/dashboard", component: Dashboard },`,
    `||||||| base`,
    `  { path: "/", component: Home },`,
    `  { path: "/about", component: About },`,
    `=======`,
    `  { path: "/", component: Home },`,
    `  { path: "/about", component: About },`,
    `  { path: "/settings", component: Settings },`,
    `>>>>>>> theirs`,
  ].join("\n");

  it("classifie en insertion_at_boundary", () => {
    const result = resolve(input, "src/router.ts");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
  });

  it("auto-résout", () => {
    const result = resolve(input, "src/router.ts");
    expect(result.stats.autoResolved).toBe(1);
  });

  it("les deux nouvelles routes sont présentes dans le résultat", () => {
    const result = resolve(input, "src/router.ts");
    const merged = result.mergedContent!;
    expect(merged).toContain("dashboard");
    expect(merged).toContain("settings");
  });
});

// ─── diff2 (sans base) — confiance réduite ───────────────────

// ─── diff2 (sans base) — heuristique stricte (sous-ensemble) ────────────────
// En diff2, insertion_at_boundary ne s'applique que si un côté est un strict
// sous-ensemble de l'autre (tailles différentes). Cas typique : ours a inséré
// une ligne de plus que theirs, ou vice versa.

describe("insertion_at_boundary sans base (diff2) — sous-ensemble strict", () => {
  // ours a ajouté PURPLE par rapport à theirs
  const input = [
    `<<<<<<< ours`,
    `  RED = "red",`,
    `  GREEN = "green",`,
    `  BLUE = "blue",`,
    `  PURPLE = "purple",`,
    `=======`,
    `  RED = "red",`,
    `  GREEN = "green",`,
    `  BLUE = "blue",`,
    `>>>>>>> theirs`,
  ].join("\n");
  // En diff2, la confiance est ~58 (medium) — nécessite minConfidence: "medium"
  const opts = { minConfidence: "medium" as const };

  it("classifie en insertion_at_boundary (heuristique diff2 — theirs ⊂ ours)", () => {
    const result = resolve(input, "src/colors.ts", opts);
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
  });

  it("typeClassification inférieur au cas diff3 (confiance réduite)", () => {
    const result = resolve(input, "src/colors.ts", opts);
    expect(result.hunks[0].confidence.dimensions.typeClassification).toBeLessThan(90);
  });

  it("la pénalité 'Sans base (diff2)' est présente", () => {
    const result = resolve(input, "src/colors.ts", opts);
    expect(result.hunks[0].confidence.penalties.join(" ")).toMatch(/diff2/);
  });

  it("le résultat contient la ligne insérée par ours (avec minConfidence medium)", () => {
    const result = resolve(input, "src/colors.ts", opts);
    expect(result.stats.autoResolved).toBe(1);
    const merged = result.mergedContent!;
    expect(merged).toContain("RED");
    expect(merged).toContain("GREEN");
    expect(merged).toContain("BLUE");
    expect(merged).toContain("PURPLE");
  });
});

// ─── Chevauchement — doit tomber en complex ───────────────────

describe("insertion_at_boundary : chevauchement d'insertions → pas de match", () => {
  it("ne matche pas si les deux côtés ont inséré la même ligne", () => {
    const input = [
      `<<<<<<< ours`,
      `  foo,`,
      `  bar,`,
      `  shared,`,
      `||||||| base`,
      `  foo,`,
      `  bar,`,
      `=======`,
      `  foo,`,
      `  bar,`,
      `  shared,`,
      `>>>>>>> theirs`,
    ].join("\n");
    const result = resolve(input, "src/test.ts");
    // same_change captera cela (ours === theirs)
    expect(result.hunks[0].type).toBe("same_change");
  });

  it("ne matche pas si un côté supprime par rapport à la base", () => {
    const input = [
      `<<<<<<< ours`,
      `  foo,`,
      `  newThing,`,
      `||||||| base`,
      `  foo,`,
      `  bar,`,
      `=======`,
      `  foo,`,
      `  bar,`,
      `  anotherThing,`,
      `>>>>>>> theirs`,
    ].join("\n");
    const result = resolve(input, "src/test.ts");
    // ours supprime "bar" → pas une insertion pure
    expect(result.hunks[0].type).not.toBe("insertion_at_boundary");
  });
});

// ─── Relation avec non_overlapping ───────────────────────────

describe("insertion_at_boundary vs non_overlapping", () => {
  it("non_overlapping (prio 40) prend la main avant insertion_at_boundary (prio 57) quand le LCS réussit", () => {
    // Insertions à positions clairement différentes → LCS 3-way réussit → non_overlapping
    const input = [
      `<<<<<<< ours`,
      `  alpha,`,
      `  INSERTED_OURS,`,
      `  beta,`,
      `||||||| base`,
      `  alpha,`,
      `  beta,`,
      `=======`,
      `  alpha,`,
      `  beta,`,
      `  INSERTED_THEIRS,`,
      `>>>>>>> theirs`,
    ].join("\n");
    const result = resolve(input, "src/list.ts");
    expect(result.hunks[0].type).toBe("non_overlapping");
  });
});

// ─── Régression : insertions dupliquant une ligne de la base ────────────────

describe("insertion_at_boundary : insertion identique à une ligne de la base", () => {
  // Régression : l'assemblage filtrait les insertions via Set(baseLines) — une
  // insertion textuellement égale à une ligne de base (un `}` dupliqué, une
  // ligne répétée) était silencieusement PERDUE du résultat, auto-appliqué à 90.
  it("ne perd pas une insertion qui duplique une ligne de base", () => {
    const input = [
      `<<<<<<< ours`,
      `A`,
      `B`,
      `A`,
      `||||||| base`,
      `A`,
      `B`,
      `=======`,
      `A`,
      `B`,
      `NEW`,
      `>>>>>>> theirs`,
    ].join("\n");
    const result = resolve(input, "probe.txt");
    const resolution = result.resolutions[0];
    if (resolution.autoResolved) {
      // Si une résolution auto est proposée, elle DOIT contenir les deux
      // insertions : le doublon "A" de ours ET le "NEW" de theirs.
      const lines = resolution.resolvedLines!;
      expect(lines.filter((l) => l === "A")).toHaveLength(2);
      expect(lines).toContain("NEW");
    } else {
      // Refuser de résoudre est aussi acceptable — mais jamais perdre de ligne.
      expect(resolution.resolvedLines).toBeNull();
    }
  });
});

// ─── Position des insertions (lot E) ─────────────────────────────────────────
//
// Régression : l'assemblage rendait `base + insertions ours + insertions theirs`,
// donc toute insertion faite AVANT une ligne de base atterrissait APRÈS la
// dernière ligne de base — deux instructions insérées avant `USER node` se
// retrouvaient après. Chaque insertion doit garder sa position ; au même point,
// ours d'abord puis theirs.

function conflict(ours: string[], base: string[] | null, theirs: string[]): string {
  return [
    `<<<<<<< ours`,
    ...ours,
    ...(base ? [`||||||| base`, ...base] : []),
    `=======`,
    ...theirs,
    `>>>>>>> theirs`,
  ].join("\n");
}

describe("insertion_at_boundary : chaque insertion garde sa position", () => {
  it("deux insertions avant une même ligne de base restent avant elle", () => {
    const input = conflict(
      ["FROM node", "WORKDIR /app", "RUN a", "USER node", "CMD x"],
      ["FROM node", "WORKDIR /app", "USER node", "CMD x"],
      ["FROM node", "WORKDIR /app", "RUN b", "USER node", "CMD x"],
    );
    const result = resolve(input, "steps.txt");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual([
      "FROM node", "WORKDIR /app", "RUN a", "RUN b", "USER node", "CMD x",
    ]);
  });

  it("des insertions en tête restent en tête", () => {
    const input = conflict(["o", "A", "B"], ["A", "B"], ["t", "A", "B"]);
    const result = resolve(input, "list.txt");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["o", "t", "A", "B"]);
  });

  it("plusieurs points d'insertion par côté gardent chacun leur place", () => {
    const input = conflict(
      ["A", "o1", "B", "C", "o2"],
      ["A", "B", "C"],
      ["A", "t1", "B", "C"],
    );
    const result = resolve(input, "list.txt");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["A", "o1", "t1", "B", "C", "o2"]);
  });

  it("une insertion qui duplique une ligne de base garde sa position", () => {
    const input = conflict(["}", "A", "}"], ["A", "}"], ["X", "A", "}"]);
    const result = resolve(input, "list.txt");
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].autoResolved).toBe(true);
    expect(result.resolutions[0].resolvedLines).toEqual(["}", "X", "A", "}"]);
  });

  it("diff2 : une ligne vide ajoutée par theirs n'est pas ambiguë (séparateur gardé)", () => {
    const input = conflict(["a", "", "b"], null, ["a", "", "b", "", "c"]);
    const result = resolve(input, "notes.txt", { minConfidence: "medium" });
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["a", "", "b", "", "c"]);
  });

  it("diff2 : une ligne ré-indentée d'un côté n'est ni recopiée ni ré-indentée en silence", () => {
    const input = conflict(["a()", "b()"], null, ["if x:", "    a()", "    b()"]);
    const result = resolve(input, "x.py", { minConfidence: "medium" });
    expect(result.hunks[0].type).not.toBe("insertion_at_boundary");
    expect(result.resolutions[0].autoResolved).toBe(false);
  });

  it("diff2 : un espace de fin ajouté d'un côté (saut de ligne Markdown) n'est pas perdu en silence", () => {
    const input = conflict(["line one", "line two"], null, ["line one  ", "line two", "line three"]);
    const result = resolve(input, "README.md", { minConfidence: "medium" });
    expect(result.resolutions[0].autoResolved).toBe(false);
  });

  it("diff2 : une ligne blanche faite d'espaces d'un côté, vide de l'autre, ne bloque pas l'union", () => {
    const input = conflict(["a", "  ", "b"], null, ["a", "", "b", "c"]);
    const result = resolve(input, "x.txt", { minConfidence: "medium" });
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["a", "  ", "b", "c"]);
  });

  it("diff2 : une copie exacte est préférée à une variante d'espaces comme ancre", () => {
    const input = conflict(["  x", "x", "w"], null, ["x"]);
    const result = resolve(input, "x.txt", { minConfidence: "medium" });
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["  x", "x", "w"]);
  });

  it("diff2 : une ligne hors alignement des deux côtés, à des endroits différents, n'est pas une insertion pure", () => {
    const input = conflict(["a", "}", "b"], null, ["a", "b", "}", "c"]);
    const result = resolve(input, "x.txt", { minConfidence: "medium" });
    expect(result.hunks[0].type).not.toBe("insertion_at_boundary");
    expect(result.resolutions[0].autoResolved).toBe(false);
  });

  it("un bloc ajouté après la fin d'un bloc de base n'avale pas une insertion de l'autre côté dans ce bloc", () => {
    const f = ["f {", "a", "}"];
    const appended = [...f, "g {", "b", "}"];
    const inside = ["f {", "a", "c", "}"];
    const expected = ["f {", "a", "c", "}", "g {", "b", "}"];
    for (const [ours, theirs] of [[appended, inside], [inside, appended]]) {
      const result = resolve(conflict(ours, f, theirs), "x.txt");
      expect(result.hunks[0].type).toBe("insertion_at_boundary");
      expect(result.resolutions[0].resolvedLines).toEqual(expected);
    }
  });

  it("diff2 : un second `}` est gardé, quel que soit le côté qui l'a (union symétrique)", () => {
    const small = ["f {", "a", "}"];
    const big = ["f {", "a", "}", "g {", "b", "}"];
    for (const [ours, theirs] of [[small, big], [big, small]]) {
      const result = resolve(conflict(ours, null, theirs), "x.txt", { minConfidence: "medium" });
      expect(result.hunks[0].type).toBe("insertion_at_boundary");
      expect(result.resolutions[0].resolvedLines).toEqual(big);
    }
  });

  it("diff2 : la ligne que seul theirs a ajoutée garde sa position", () => {
    const input = conflict(["A", "C", "D"], null, ["A", "B", "C", "D"]);
    const result = resolve(input, "list.txt", { minConfidence: "medium" });
    expect(result.hunks[0].type).toBe("insertion_at_boundary");
    expect(result.resolutions[0].resolvedLines).toEqual(["A", "B", "C", "D"]);
  });
});
