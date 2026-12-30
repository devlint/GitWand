/**
 * The invariant: every frontend source file and every Tauri command belongs to
 * exactly one domain of the app map, and every component has a proposed v4 fate.
 *
 * This is not a unit test of anything — it is what keeps
 * `apps/desktop/map/domains.mjs` true as files and commands are added. A new
 * file or command fails here until it is filed under its domain. See
 * docs/superpowers/specs/2026-12-01-v4-app-map-second-pass-design.md, "The check".
 *
 * Environment: `node`. It reads the real tree with `fs`, through the same
 * `fsTree` / `scan` / `resolve` the generator uses.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { fsTree } from "../../map/fsTree.mjs";
import { scan } from "../../map/scan.mjs";
import { resolve } from "../../map/resolve.mjs";
import { DOMAINS, FATES } from "../../map/domains.mjs";
import { permissionPath, renderPermissions } from "../../map/permissions.mjs";
import { buildMap, renderMarkdown } from "../../map/render.mjs";
import { COMMAND_REGISTRY } from "../utils/commandRegistry";
import {
  findRegisteredCommands,
  stripRustCommentsAndStrings,
} from "../utils/commandRegistryParse";

const root = resolvePath(__dirname, "../..");
const s = scan(fsTree(root), COMMAND_REGISTRY, {
  findRegisteredCommands,
  stripRustCommentsAndStrings,
});
const r = resolve({ DOMAINS, FATES }, s);

describe("app map", () => {
  it("scans a real tree", () => {
    // Guards the scan itself: a scan that silently found nothing would leave
    // nothing to file, and the check below would pass on an empty tree.
    expect(s.commands.length).toBeGreaterThan(300);
    expect(s.sources.filter((f) => f.kind === "component").length).toBeGreaterThan(90);
  });

  it("files every source file, command and component", () => {
    expect(r.errors).toEqual([]);
  });

  it("generates without error", () => {
    expect(() =>
      renderMarkdown(buildMap(s, r, { DOMAINS, FATES }, { commit: "test" }), null),
    ).not.toThrow();
  });
});

/** What the page may call: Tauri refuses a command no permission file lists. */
describe("IPC permissions", () => {
  const tauriDir = resolvePath(root, "src-tauri");
  const read = (p: string) => readFileSync(resolvePath(tauriDir, p), "utf-8").replace(/\r\n/g, "\n");
  const files = renderPermissions(r.commandDomain, DOMAINS);
  const capabilities = readdirSync(resolvePath(tauriDir, "capabilities")).map(
    (f) => JSON.parse(read(`capabilities/${f}`)) as { windows: string[]; permissions: string[]; remote?: unknown },
  );

  it("lists exactly the registered commands, in files up to date", () => {
    const onDisk = readdirSync(resolvePath(tauriDir, "permissions/domains")).map((f) => `permissions/domains/${f}`);
    expect(onDisk.sort()).toEqual([...files.keys()].sort());
    for (const [path, text] of files) {
      expect(read(path), "run: node --experimental-strip-types scripts/ipc-permissions.mjs").toBe(text);
    }
  });

  it("gives the main window every domain, and no remote page anything", () => {
    expect(capabilities).toHaveLength(1);
    const [main] = capabilities;
    expect(main.windows).toEqual(["main"]);
    const own = main.permissions.filter((p) => !p.includes(":"));
    expect(own.map(permissionPath).sort()).toEqual([...files.keys()].sort());
    for (const c of capabilities) expect(c).not.toHaveProperty("remote");
  });
});
