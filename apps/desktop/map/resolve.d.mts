import type { Scan } from "./scan.mjs";

export type Fate = {
  fate: "keep" | "rehome" | "replace" | "remove";
  to?: string;
  by?: string;
  note?: string;
  reviewed: boolean;
};
export type Domain = {
  title: string;
  files: string[];
  rustModules?: string[];
  commands?: string[];
  tests: {
    unit: string;
    parity: string;
    devWeb: string;
    devWebCannot: string;
    packagedOnly: string;
  };
};
export type Declaration = { DOMAINS: Record<string, Domain>; FATES: Record<string, Fate> };
export type Resolution = {
  fileDomain: Map<string, string>;
  commandDomain: Map<string, string>;
  errors: string[];
};
export const DOMAIN_IDS: readonly string[];
export const REHOME_TARGETS: readonly string[];
export function resolve(declaration: Declaration, scan: Scan): Resolution;
