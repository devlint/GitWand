/**
 * Merged file reconstruction from entity merge results.
 *
 * Follows theirs entity order (to preserve incoming structure), interpolating
 * the inter-entity whitespace/comments from the theirs source verbatim.
 * Entities that only exist in ours (ours-added) keep their place in ours.
 */

import type { TopLevelEntity } from "./entities.js";
import type { EntityMergeResult } from "./merge.js";

/**
 * Reconstruct the merged source file from entity merge results.
 *
 * Strategy:
 *   1. Walk theirs entities in order, emitting the source gap (whitespace)
 *      between them verbatim from `theirsSource`, and the merged text of each
 *      (or nothing if deleted).
 *   2. An entity only ours has goes right after the one before it in ours,
 *      with the gap ours has there: code that uses it further down, or a
 *      final `if __name__ == "__main__":`, must stay after it.
 *      When theirs removed or rewrote that neighbour, its place is not known:
 *      null.
 *   3. Emit the trailing content from `theirsSource`.
 *
 * @param merges         - Merge decision per entity signature
 * @param theirsEntities - Top-level entities from the theirs version (ordered)
 * @param oursEntities   - Top-level entities from the ours version (ordered)
 * @param theirsSource   - Full source text of the theirs version (for gaps)
 * @param oursSource     - Full source text of the ours version (for gaps)
 */
export function reconstructFile(
  merges: EntityMergeResult[],
  theirsEntities: TopLevelEntity[],
  oursEntities: TopLevelEntity[],
  theirsSource: string,
  oursSource: string,
): string | null {
  const mergeMap = new Map(merges.map((m) => [m.signature, m]));
  const theirsSigSet = new Set(theirsEntities.map((e) => e.signature));
  const textOf = (e: TopLevelEntity): string | null => {
    const merge = mergeMap.get(e.signature);
    return merge?.include ? merge.mergedText : null;
  };

  if (!keepsNeighbours()) return null;

  // Ours-only text to emit after each theirs entity, or before the first one.
  let leading = "";
  const after = new Map<string, string>();
  let anchor: string | null = null;
  let neighbourGone = false;
  for (const [i, entity] of oursEntities.entries()) {
    if (theirsSigSet.has(entity.signature)) {
      anchor = entity.signature;
      neighbourGone = false;
      continue;
    }
    const text = textOf(entity);
    if (text === null) {
      neighbourGone = true;
      continue;
    }
    if (neighbourGone) return null;
    if (anchor === null) {
      const next = oursEntities[i + 1];
      leading += text + (next ? oursSource.slice(entity.endByte, next.startByte) : "\n");
    } else {
      const gap = oursSource.slice(oursEntities[i - 1].endByte, entity.startByte);
      after.set(anchor, (after.get(anchor) ?? "") + (gap || "\n") + text);
    }
  }

  const parts: string[] = [];
  let lastEnd = 0;
  theirsEntities.forEach((entity, i) => {
    parts.push(theirsSource.slice(lastEnd, entity.startByte));
    if (i === 0) parts.push(leading);
    parts.push(textOf(entity) ?? "", after.get(entity.signature) ?? "");
    lastEnd = entity.endByte;
  });
  if (theirsEntities.length === 0) parts.push(leading);
  parts.push(theirsSource.slice(lastEnd));

  return parts.join("");

  /**
   * A comment or an attribute describes what follows it: in the merge it must
   * still precede what it precedes in a side that has it, or `#[test]` lands
   * on another function.
   */
  function keepsNeighbours(): boolean {
    const kept = (e: TopLevelEntity) => textOf(e) !== null;
    const order: TopLevelEntity[] = [];
    const [ours, theirs] = [oursEntities, theirsEntities].map((entities) => entities.filter(kept));
    const oursAfter = (from: number) => {
      for (let i = from; i < ours.length && !theirsSigSet.has(ours[i].signature); i++) order.push(ours[i]);
    };
    oursAfter(0);
    for (const entity of theirs) {
      order.push(entity);
      const at = ours.findIndex((e) => e.signature === entity.signature);
      if (at >= 0) oursAfter(at + 1);
    }
    const next = (entities: TopLevelEntity[], signature: string) => {
      const at = entities.findIndex((e) => e.signature === signature);
      return at < 0 ? undefined : (entities[at + 1]?.signature ?? null);
    };
    const describesNext = (e: TopLevelEntity) => e.kind === "other" && /^(?:\/[/*]|#)/.test(e.text);
    return order.every(
      (e) => !describesNext(e) || [ours, theirs].some((side) => next(side, e.signature) === next(order, e.signature)),
    );
  }
}
