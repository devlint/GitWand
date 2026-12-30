/**
 * The commands the page may call, as Tauri permissions: one file per domain of
 * `domains.mjs`, named by `src-tauri/capabilities/default.json`. Pure text, no
 * filesystem access. Because these files exist, Tauri refuses any command of
 * the app that none of them lists.
 */

/** The file of `id`, relative to `src-tauri/`. @param {string} id */
export const permissionPath = (id) => `permissions/domains/${id}.toml`;

/**
 * @param {ReadonlyMap<string, string>} commandDomain command name → domain id
 * @param {Record<string, { title: string }>} domains
 * @returns {Map<string, string>} path relative to `src-tauri/` → content
 */
export function renderPermissions(commandDomain, domains) {
  /** @type {Map<string, string[]>} */
  const byDomain = new Map();
  for (const [name, id] of commandDomain) byDomain.set(id, [...(byDomain.get(id) ?? []), name]);
  const files = new Map();
  for (const id of [...byDomain.keys()].sort()) {
    const names = (byDomain.get(id) ?? []).sort();
    files.set(
      permissionPath(id),
      [
        "# Generated from map/domains.mjs: do not edit. From apps/desktop:",
        "#   node --experimental-strip-types scripts/ipc-permissions.mjs",
        "",
        "[[permission]]",
        `identifier = "${id}"`,
        `description = ${JSON.stringify(domains[id].title)}`,
        "commands.allow = [",
        ...names.map((n) => `  "${n}",`),
        "]",
        "",
      ].join("\n"),
    );
  }
  return files;
}
