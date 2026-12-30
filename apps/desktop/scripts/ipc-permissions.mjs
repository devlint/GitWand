/**
 * Writes `src-tauri/permissions/domains/*.toml`, the commands the page may
 * call, from `map/domains.mjs`. Run it after adding, removing or re-filing a
 * Tauri command:
 *
 *   cd apps/desktop && node --experimental-strip-types scripts/ipc-permissions.mjs
 *
 * Exits 1, writing nothing, when the declaration does not cover the tree.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { fsTree } from "../map/fsTree.mjs";
import { scan } from "../map/scan.mjs";
import { resolve } from "../map/resolve.mjs";
import { DOMAINS, FATES } from "../map/domains.mjs";
import { renderPermissions } from "../map/permissions.mjs";
import { COMMAND_REGISTRY } from "../src/utils/commandRegistry.ts";
import { findRegisteredCommands, stripRustCommentsAndStrings } from "../src/utils/commandRegistryParse.ts";

const root = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const s = scan(fsTree(root), COMMAND_REGISTRY, { findRegisteredCommands, stripRustCommentsAndStrings });
const { commandDomain, errors } = resolve({ DOMAINS, FATES }, s);
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}

const dir = resolvePath(root, "src-tauri/permissions/domains");
mkdirSync(dir, { recursive: true });
const files = renderPermissions(commandDomain, DOMAINS);
// A domain that has no command left keeps no file.
for (const name of readdirSync(dir)) {
  if (name.endsWith(".toml") && !files.has(`permissions/domains/${name}`)) rmSync(resolvePath(dir, name));
}
for (const [path, text] of files) writeFileSync(resolvePath(root, "src-tauri", path), text);
console.log(`${commandDomain.size} commands in ${files.size} permission files`);
