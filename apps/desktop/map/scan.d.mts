import type { Tree } from "./fsTree.mjs";

export type { Tree };
export type RegistryEntry = { route?: string; desktopOnly?: string };
export type Parse = {
  findRegisteredCommands(libRs: string): string[];
  stripRustCommentsAndStrings(src: string): string;
};
export type SourceFile = {
  path: string;
  kind: "component" | "composable" | "other";
  loc: number;
  test: boolean;
  eager: string[];
  lazy: string[];
};
export type Command = {
  name: string;
  module: string;
  registry: "route" | "gap" | "desktopOnly" | null;
  callers: string[];
};
export type Scan = { sources: SourceFile[]; commands: Command[]; unregistered: string[] };
export function scan(tree: Tree, registry: Record<string, RegistryEntry>, parse: Parse): Scan;
