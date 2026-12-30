export function permissionPath(id: string): string;
export function renderPermissions(
  commandDomain: ReadonlyMap<string, string>,
  domains: Record<string, { title: string }>,
): Map<string, string>;
