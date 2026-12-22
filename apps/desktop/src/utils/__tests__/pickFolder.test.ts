// @vitest-environment jsdom
/** `pickFolder` goes through the backend's native dialogs, by purpose; nothing else opens one. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pickFolder, registerBrowserFolderPicker } from "../backend";
import { sessionOnlyReason } from "../sessionOnly";

const win = window as unknown as { __TAURI_INTERNALS__?: { invoke: unknown } };

beforeEach(() => {
  sessionOnlyReason.value = null;
});
afterEach(() => {
  delete win.__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

describe("pickFolder in the app", () => {
  const invoke = vi.fn();
  beforeEach(() => {
    invoke.mockReset();
    win.__TAURI_INTERNALS__ = { invoke };
  });

  it.each(["repo", "workspace-dir", "scope"] as const)("%s: the open dialog, with the language and the start folder", async (purpose) => {
    invoke.mockResolvedValue({ path: "/a/b", registered: true, sessionOnly: null });
    expect(await pickFolder(purpose, "/a")).toBe("/a/b");
    expect(invoke.mock.calls).toEqual([["repo_open_dialog", { purpose, locale: "en", startDir: "/a" }]]);
    expect(sessionOnlyReason.value).toBeNull();
  });

  it("parent: the parent dialog, whose folder the backend remembers for the session", async () => {
    invoke.mockResolvedValue("/code");
    expect(await pickFolder("parent")).toBe("/code");
    expect(invoke.mock.calls).toEqual([["repo_pick_parent_dialog", { locale: "en", startDir: undefined }]]);
  });

  it("a folder outside any repository is still returned", async () => {
    invoke.mockResolvedValue({ path: "/plain", registered: false, sessionOnly: null });
    expect(await pickFolder("repo")).toBe("/plain");
  });

  it("cancelled: null", async () => {
    invoke.mockResolvedValue(null);
    expect(await pickFolder("repo")).toBeNull();
    expect(await pickFolder("parent")).toBeNull();
  });

  it("a refused registration is thrown, not taken for a cancel", async () => {
    invoke.mockRejectedValue("cannot open /x");
    await expect(pickFolder("repo")).rejects.toBe("cannot open /x");
  });

  it("an access that could not be saved is reported", async () => {
    invoke.mockResolvedValue({ path: "/a", registered: true, sessionOnly: "disk full" });
    expect(await pickFolder("repo")).toBe("/a");
    expect(sessionOnlyReason.value).toBe("disk full");
  });
});

describe("pickFolder in dev:web", () => {
  it("sends what the page's picker returned to the dev route of the purpose", async () => {
    registerBrowserFolderPicker(async () => "/picked");
    const fetch = vi.fn(async (url: string) =>
      Response.json(url.endsWith("/api/repo-open") ? { path: "/picked", registered: true, sessionOnly: null } : "/picked"),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await pickFolder("workspace-dir")).toBe("/picked");
    expect(await pickFolder("parent")).toBe("/picked");
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url, init]) => [new URL(url).pathname, JSON.parse(String(init.body))])).toEqual([
      ["/api/repo-open", { purpose: "workspace-dir", path: "/picked" }],
      ["/api/repo-pick-parent", { path: "/picked" }],
    ]);
  });
});

describe("the sources", () => {
  const SRC = resolve(__dirname, "../..");
  const files = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => /\.(ts|vue)$/.test(f) && !f.includes("__tests__"))
    .map((f) => ({ name: f.replaceAll("\\", "/"), text: readFileSync(join(SRC, f), "utf-8") }));

  it("never call the dialog plugin's open from the page", () => {
    expect(files.length).toBeGreaterThan(100);
    const bad = files.filter((f) => /plugin:dialog\|open|@tauri-apps\/plugin-dialog/.test(f.text));
    expect(bad.map((f) => f.name)).toEqual([]);
  });

  it("each caller of pickFolder names the purpose it has", () => {
    const calls: Record<string, string[]> = {};
    for (const { name, text } of files) {
      if (name === "utils/backend.ts") continue;
      const found = [...text.matchAll(/pickFolder\(([^,)]*)/g)].map((m) => m[1]);
      if (found.length) calls[name] = found;
    }
    expect(calls).toEqual({
      "App.vue": ['"repo"'],
      "components/CloneModal.vue": ['"parent"'],
      "components/ForkModal.vue": ['"parent"'],
      "components/ScopePicker.vue": ['"scope"'],
      // Its own helper, typed by purpose: each field is checked in folderFields.test.ts.
      "components/WorkspacePanel.vue": ["purpose"],
      "composables/useRepoAdmission.ts": ['"repo"'],
      "workspace/WorkspaceBody.vue": ['"repo"'],
    });
  });

  it("only the two admission modules open folders without pickFolder", () => {
    const opens = /\b(repoOpenDialog|repoPickParentDialog|repoAdmitListed|repo_open_dialog|repo_pick_parent_dialog|repo_admit_listed)\b/g;
    const users: Record<string, string[]> = {};
    for (const { name, text } of files) {
      // Where they are defined, and the list of every command.
      if (name === "utils/backend.ts" || name === "utils/commandRegistry.ts") continue;
      const found = [...new Set(text.match(opens) ?? [])];
      if (found.length) users[name] = found;
    }
    expect(users).toEqual({
      "composables/useRepoAdmission.ts": ["repoAdmitListed"],
      "composables/workspaceAdmission.ts": ["repoAdmitListed"],
    });
  });

  it("the classic interface opens one picker at a time, then reads the folder's state", () => {
    const app = files.find((f) => f.name === "App.vue")!.text;
    const open = app.match(/async function handleOpenFolder\(\) \{[\s\S]*?\n\}/)![0];
    expect(open).toMatch(/if \(picking\) return;[\s\S]*picking = true;[\s\S]*finally \{\s*picking = false;/);
    expect(open).toMatch(/refresh\(\[path\]\)/);
  });

  it("the classic interface confirms a clone and a fork", () => {
    const app = files.find((f) => f.name === "App.vue")!.text;
    expect(app).toMatch(/if \(!\(await confirmClone\(path\)\)\) repoError\.value = t\("repoAccess\.cloneNotOpened", path\)/);
    expect(app).toMatch(/<CloneModal [^>]*@cloned="onCloned"/);
    expect(app).toMatch(/<ForkModal [^>]*@forked="onCloned"/);
  });

  it("the classic interface keeps on screen an access that could not be saved", () => {
    const app = files.find((f) => f.name === "App.vue")!.text;
    expect(app).toMatch(/onSessionOnly\(\(reason\) => showDetailToast\(t\("repoAccess\.sessionOnly", reason\), null, 0, \{ key: "session-only" \}\)/);
  });
});
