export type Tree = { files: string[]; read(path: string): string };
export function fsTree(desktopRoot: string): Tree;
