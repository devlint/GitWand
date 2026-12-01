import type { Weights } from "./render.mjs";

export type ChunkStats = {
  file: string;
  isEntry: boolean;
  modules: Record<string, number>;
};

export function foldWeights(
  chunks: ChunkStats[],
  emittedBytes: Record<string, number>,
  fileDomain: Map<string, string>,
  roots: { desktopSrc: string; core: string; advent: string },
  meta: { commit: string },
): Weights;

export function orphanChunks(chunks: Array<{ file: string }>, emittedFiles: string[]): string[];
