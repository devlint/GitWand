import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const check = vi.hoisted(() => vi.fn());
vi.mock("../../utils/backend", () => ({ gitCheckEmbeddedRepo: check }));
import { forgetOrigin, lookInside, useSubmoduleTabs } from "../useSubmoduleTabs";

let stored: Record<string, string>;
let opened: string[];
let told: string[];
let recent: string[];
const tabs = () =>
  useSubmoduleTabs({
    openTab: (p) => opened.push(p),
    knownPaths: () => [...opened, ...recent],
    report: (m) => told.push(m),
  });

beforeEach(() => {
  stored = {};
  opened = [];
  recent = [];
  told = [];
  check.mockReset().mockResolvedValue("ok");
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored[k] ?? null,
    setItem: (k: string, v: string) => void (stored[k] = v),
  });
});

describe("useSubmoduleTabs", () => {
  it("opens what the backend accepts, by its exact path", async () => {
    await tabs().openInside("/r/", "a b/é");
    await tabs().openInside("/r", "nested/");
    expect(check.mock.calls).toEqual([["/r/", "a b/é"], ["/r", "nested"]]);
    expect(opened).toEqual(["/r/a b/é", "/r/nested"]);
    expect(told).toEqual([]);
  });

  it("opens nothing else, and says why", async () => {
    check.mockResolvedValueOnce("refused").mockResolvedValueOnce("not-initialized").mockRejectedValueOnce(new Error("no answer"));
    for (let i = 0; i < 3; i++) await tabs().openInside("/r", "x y");
    expect(opened).toEqual([]);
    expect(told).toHaveLength(3);
    expect(new Set(told).size).toBe(3);
    for (const message of told) expect(message).toContain("x y");
    expect(told[2]).toContain("no answer");
  });

  it("looks again at a restored tab, but never at a folder the user picked", async () => {
    await tabs().openInside("/r", "x");
    // After a restart.
    check.mockClear().mockResolvedValue("refused");
    expect(await lookInside("/elsewhere")).toBe(null);
    expect(check).not.toHaveBeenCalled();
    expect(await lookInside("/r/x/")).toBe("refused");
    expect(check).toHaveBeenCalledWith("/r", "x", true);
    // As the picker does, from either interface.
    forgetOrigin("/r/x");
    expect(await lookInside("/r/x")).toBe(null);
  });

  it("forgets where a tab came from only when it is neither open nor recent", async () => {
    const first = tabs();
    await first.openInside("/r", "open");
    await first.openInside("/r", "recent");
    await first.openInside("/r", "gone");
    recent = ["/r/recent/"];
    opened = ["/r/open"];
    for (let i = 0; i < 60; i++) {
      await first.openInside("/r", `other ${i}`);
      opened = ["/r/open"];
    }
    expect(JSON.parse(stored["gitwand-submodule-tabs"]).map(([tab]: [string]) => tab)).toEqual([
      "/r/open", "/r/recent", "/r/other 59",
    ]);
    // After a restart, too.
    check.mockClear().mockResolvedValue("refused");
    for (const path of ["/r/open", "/r/recent"]) expect(await lookInside(path)).toBe("refused");
    expect(check.mock.calls).toEqual([["/r", "open", true], ["/r", "recent", true]]);
  });

  it("on Windows, keeps one origin for a folder, whichever way it is written", async () => {
    await tabs().openInside("C:\\r\\", "a/b");
    expect(opened).toEqual(["C:\\r/a/b"]);
    opened = ["C:\\r\\a\\b"];
    await tabs().openInside("c:\\R", "a/b");
    expect(JSON.parse(stored["gitwand-submodule-tabs"])).toEqual([["c:\\R/a/b", { repo: "c:\\R", path: "a/b" }]]);
    await tabs().openInside("C:\\r", "other");
    expect(await lookInside("C:\\r\\a\\b")).toBe("ok");
    forgetOrigin("C:\\r\\a\\b");
    expect(await lookInside("C:\\r/a/b")).toBe(null);
  });

  it("elsewhere, a backslash is part of a name: opening `a\\b` leaves the origin of `a/b`", async () => {
    await tabs().openInside("/r", "a/b");
    opened = ["/r/a/b"];
    await tabs().openInside("/r", "a\\b");
    forgetOrigin("/r/a\\b");
    expect(await lookInside("/r/a\\b")).toBe(null);
    expect(await lookInside("/r/a/b")).toBe("ok");
  });

  it("reads nothing from a damaged store", async () => {
    for (const text of ["{", "{}", '[["/r/x"],["/r/x",{"repo":1}],null]']) {
      stored["gitwand-submodule-tabs"] = text;
      expect(await lookInside("/r/x")).toBe(null);
    }
  });
});

describe("wiring", () => {
  const read = (p: string) => readFileSync(resolve(__dirname, "../..", p), "utf-8");
  const app = read("App.vue");

  it("no interface opens a folder of the repository without the check", () => {
    expect(app).toMatch(/submoduleTabs\.openInside\(repoFolderPath\.value, path\)/);
    for (const event of ["open-submodule", "view-submodule", "open-repo-tab"]) {
      expect(app).toContain(`@${event}="handleOpenSubmodule`);
    }
    expect(read("components/SubmodulePanel.vue")).not.toContain("open-tab");
    const workspace = read("workspace/WorkspaceBody.vue");
    expect(workspace).toContain("openSubmodule: (cwd, path) => void submoduleTabs.openInside(cwd, path)");
    expect(read("workspace/ToolWindows.vue")).toContain('@open-submodule="on.submoduleOpen"');
    for (const source of [app, workspace]) {
      expect(source).toMatch(/knownPaths: \(\) => \[\.\.\.repoTabs(\.tabs)?\.value, \.\.\.folderHistory\.value\]\.map\(\(\{ path \}\) => path\)/);
    }
  });

  it("a refusal names the button that opens a folder, as the user reads it", () => {
    for (const code of ["en", "fr", "es", "pt-BR", "zh-CN"]) {
      const locale = read(`locales/${code}.ts`);
      const label = locale.match(/\n {4}openFolder: "(.+)"/)?.[1];
      expect(label, code).toBeTruthy();
      expect(locale.match(/\n {4}openRefused: "(.+)"/)?.[1], code).toContain(label);
      const access = locale.slice(locale.indexOf("\n  repoAccess: {"));
      expect(access.match(/\n {4}refused: "(.+)"/)?.[1], code).toContain(access.match(/\n {4}open: "(.+)"/)![1]);
    }
  });

});
