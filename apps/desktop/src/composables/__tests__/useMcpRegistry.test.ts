import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildInstallFragment, type McpServer } from "../useMcpRegistry";

interface Row { name: string; server: Partial<McpServer>; cwd?: string; entry: unknown }
/** The backend's tests read the same file: `parse_entry` accepts each entry. */
const rows = JSON.parse(readFileSync(new URL("./fixtures/mcpEntries.json", import.meta.url), "utf-8")) as Row[];

describe("buildInstallFragment", () => {
  it.each(rows)("$name", ({ server, cwd, entry }) => {
    const full: McpServer = { id: "io.github.x/y", name: "y", description: "", ...server };
    expect(JSON.parse(buildInstallFragment(full, cwd))).toEqual(entry);
  });
});
