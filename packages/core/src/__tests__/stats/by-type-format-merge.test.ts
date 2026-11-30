/**
 * Lot E — stats d'un hunk fusionné par un résolveur de format alors que le
 * fallback LLM est activé.
 *
 * Avec le fallback LLM, `complex` devient `llm_proposed`, et un hunk de ce
 * type que fusionne un résolveur de format GARDE ce type (pour qu'une fusion
 * retirée reparte au LLM, cf. #324). Il était donc compté dans `byType`
 * comme `llm_proposed`, au tier « model », alors qu'aucun modèle n'a servi.
 * Les stats le comptent désormais comme `format_semantic` tant que la fusion
 * du résolveur tient ; retirée ou refusée, il redevient `llm_proposed`.
 */
import { describe, expect, it } from "vitest";
import { resolve, resolveAsync } from "../../index.js";
import { countByType, summarizeTiers } from "../../stats/tiers.js";
import type { ConflictHunk, ConflictType } from "../../types.js";

const conflict = (ours: string[], base: string[], theirs: string[]): string =>
  ["<<<<<<< ours", ...ours, "||||||| base", ...base, "=======", ...theirs, ">>>>>>> theirs"].join("\n");

const jsonConflict = conflict(
  ["{", '  "name": "app",', '  "alpha": 1', "}"],
  ["{", '  "name": "app"', "}"],
  ["{", '  "name": "app",', '  "beta": 2', "}"],
);

const silentEndpoint = () => {
  const calls = { n: 0 };
  return { calls, endpoint: { async call() { calls.n++; return "CANNOT_RESOLVE"; } } };
};

describe("stats : fusion d'un résolveur de format avec le fallback LLM activé", () => {
  it("compte la fusion comme format_semantic, pas comme le tier model", async () => {
    const { calls, endpoint } = silentEndpoint();
    const result = await resolveAsync(jsonConflict, "config.json", { llmFallback: { enabled: true, endpoint }, validationLevel: "off" });
    expect(result.resolutions[0].autoResolved).toBe(true);
    expect(result.hunks[0].type).toBe("llm_proposed"); // type gardé (#324)
    expect(calls.n).toBe(0);
    expect(result.stats.byType.format_semantic).toBe(1);
    expect(result.stats.byType.llm_proposed ?? 0).toBe(0);
    const tiers = summarizeTiers(result.stats.byType as Record<ConflictType, number>);
    expect(tiers.byTier.model).toBe(0);
    expect(tiers.byTier.advancedDeterministic).toBe(1);
  });

  it("une fusion refusée par la politique part au LLM et reste comptée llm_proposed", async () => {
    const { calls, endpoint } = silentEndpoint();
    const result = await resolveAsync(jsonConflict, "config.json", { policy: "strict", llmFallback: { enabled: true, endpoint }, validationLevel: "off" });
    expect(calls.n).toBe(1);
    expect(result.stats.byType.llm_proposed).toBe(1);
    expect(result.stats.byType.format_semantic ?? 0).toBe(0);
  });

  it("sans fallback LLM, rien ne change (format_semantic)", () => {
    const result = resolve(jsonConflict, "config.json");
    expect(result.stats.byType.format_semantic).toBe(1);
  });
});

describe("countByType", () => {
  const hunk = (type: ConflictType, formatResolver?: string, llm = false): ConflictHunk =>
    ({
      type,
      ...(formatResolver ? { formatResolver } : {}),
      trace: { selected: type, steps: [], summary: "", ...(llm ? { llmTrace: {} } : {}) },
    }) as unknown as ConflictHunk;

  it("un llm_proposed qui nomme son résolveur de format compte comme format_semantic", () => {
    expect(countByType([hunk("llm_proposed", "json"), hunk("llm_proposed"), hunk("complex")])).toEqual({
      format_semantic: 1,
      llm_proposed: 1,
      complex: 1,
    });
  });

  it("un llm_proposed passé par le LLM reste au tier model, même s'il nomme un résolveur", () => {
    expect(countByType([hunk("llm_proposed", "json", true)])).toEqual({ llm_proposed: 1 });
  });
});

describe("drapeau du fallback LLM", () => {
  it("est rabaissé même si resolve() lève une exception dans resolveAsync", async () => {
    const { isLlmFallbackEnabled } = await import("../../patterns/llm-proposed.js");
    const endpoint = { async call() { return "CANNOT_RESOLVE"; } };
    // Un contenu non-string fait lever resolve().
    await expect(resolveAsync(null as unknown as string, "a.txt", { llmFallback: { enabled: true, endpoint } })).rejects.toThrow();
    expect(isLlmFallbackEnabled()).toBe(false);
  });
});
