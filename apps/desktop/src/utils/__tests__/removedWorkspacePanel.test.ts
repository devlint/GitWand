/**
 * The workspace panel nobody could open, and the commands only it called, are
 * gone from every side: a command left in one place is a way in that nobody
 * looks at. An older `.gitwand-workspace.json` is still read for its scope.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { COMMAND_REGISTRY } from "../commandRegistry";
import { findDevServerRoutes, findRegisteredCommands } from "../commandRegistryParse";
import en from "../../locales/en";
import es from "../../locales/es";
import fr from "../../locales/fr";
import ptBR from "../../locales/pt-BR";
import zhCN from "../../locales/zh-CN";

const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf-8");
const workspaceOnly = (names: string[]) => names.filter((n) => /^(\/api\/)?workspace[_-]/.test(n)).sort();

describe("the removed workspace panel", () => {
  it("leaves only the commands that have another caller", () => {
    const kept = ["workspace_prs_all", "workspace_read", "workspace_wip_all"];
    expect(workspaceOnly(findRegisteredCommands(read("src-tauri/src/lib.rs")))).toEqual(kept);
    expect(workspaceOnly(Object.keys(COMMAND_REGISTRY))).toEqual(kept);
    expect(workspaceOnly(findDevServerRoutes(read("dev-server.mjs")))).toEqual(
      kept.map((c) => `/api/${c.replaceAll("_", "-")}`),
    );
  });

  it("leaves no way to open a folder for a workspace file, nor what one lists", () => {
    const backend = read("src/utils/backend.ts");
    expect(backend.match(/type RepoOpenPurpose = (.*);/)?.[1]).toBe('"repo" | "scope"');
    expect(backend).not.toMatch(/reason: "workspace-file"/);
  });

  it("leaves no text of its own", () => {
    for (const locale of [en, es, fr, ptBR, zhCN]) expect(locale).not.toHaveProperty("workspace");
    // `t("workspace.…")` would show the key itself.
    const src = resolve(root, "src");
    const users = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => /\.(ts|vue)$/.test(f) && !f.includes("__tests__"))
      .filter((f) => /\bt\(\s*["'`]workspace\./.test(readFileSync(resolve(src, f), "utf-8")));
    expect(users).toEqual([]);
  });
});
