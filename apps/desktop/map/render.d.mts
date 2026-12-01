import type { Scan, SourceFile, Command } from "./scan.mjs";
import type { Declaration, Fate, Resolution } from "./resolve.mjs";

export type Item = SourceFile & { fate?: Fate };
export type DomainMap = {
  title: string;
  tests: {
    unit: string;
    parity: string;
    devWeb: string;
    devWebCannot: string;
    packagedOnly: string;
  };
  components: Item[];
  composables: Item[];
  others: Item[];
  commands: Command[];
  totals: {
    components: number;
    composables: number;
    others: number;
    commands: number;
    commandsWithoutRoute: number;
    filesWithoutTest: number;
    loc: number;
  };
  importsFrom: Record<string, number>;
};
export type AppMap = {
  generatedFrom: string;
  domains: Record<string, DomainMap>;
  unregistered: string[];
  sharedRuleBreaks: string[];
};
export type Weights = {
  measuredAt: string;
  unit: string;
  domains: Record<string, { main: number; lazy: number }>;
  chunks: Array<{ file: string; kb: number; entry: boolean; domains: Record<string, number> }>;
  vendor: Record<string, number>;
};

export function buildMap(
  scan: Scan,
  resolved: Resolution,
  declaration: Declaration,
  meta: { commit: string },
): AppMap;
export function renderMarkdown(map: AppMap, weights: Weights | null): string;
