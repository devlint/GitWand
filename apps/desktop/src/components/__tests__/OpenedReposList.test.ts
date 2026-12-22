// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import type { RegistryRow } from "../../utils/backend";

const backend = vi.hoisted(() => ({
  repoAdmitListed: vi.fn(),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(),
  repoRegistryList: vi.fn(),
}));
vi.mock("../../utils/backend", () => backend);
import OpenedReposList from "../OpenedReposList.vue";
import { t } from "../../composables/useI18n";
import { offerUnsavedWork } from "../../utils/unsavedWork";

const row = (path: string, more: Partial<RegistryRow> = {}): RegistryRow => ({
  path, kind: "repo", broad: false, via: "dialog", addedAt: 1, ...more,
});
let stored: RegistryRow[];
let gone: string[];
let app: App | null = null;
let host: HTMLElement;

beforeEach(() => {
  stored = [];
  gone = [];
  backend.repoRegistryList.mockReset().mockImplementation(async () => [...stored]);
  backend.repoRegistryForget.mockReset().mockImplementation(async (path: string) => {
    stored = stored.filter((r) => r.path !== path);
    return true;
  });
  backend.repoAdmissionCheck.mockReset().mockImplementation(async ([path]: string[], without?: string) => [
    { path, state: gone.includes(path) ? "missing" : path === without ? "not-opened" : "admitted" },
  ]);
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};
async function mount(setup?: () => void) {
  host = document.body.appendChild(document.createElement("div"));
  app = createApp(OpenedReposList);
  app.directive("tooltip", {});
  if (setup) app.runWithContext(setup);
  app.mount(host);
  await flush();
}
const rows = () => [...host.querySelectorAll<HTMLElement>("li")];
const button = (i: number) => rows()[i].querySelector("button")!;

describe("the list", () => {
  it("a row: its name, its whole path, how it was added, home-level and missing in words", async () => {
    stored = [
      row("/work/one/app"),
      row("/work/two/app", { via: "clone" }),
      row("/Users/me", { broad: true, via: "migration" }),
      row("/vol/gone", { via: "workspace-file" }),
      row("/work/ws", { kind: "workspace-dir" }),
    ];
    gone = ["/vol/gone"];
    await mount();
    const text = rows().map((r) => r.textContent!);
    expect(text).toHaveLength(5);
    expect(text[0]).toContain("/work/one/app");
    expect(text[1]).toContain("/work/two/app");
    for (const [i, via] of ["Dialog", "Clone", "Migration", "WorkspaceFile", "Dialog"].entries()) {
      expect(text[i]).toContain(t(`openedRepos.via${via}` as never));
    }
    expect(text.map((x) => x.includes(t("openedRepos.homeHint")))).toEqual([false, false, true, false, false]);
    expect(text.map((x) => x.includes(t("repoAccess.missing")))).toEqual([false, false, false, true, false]);
    expect(text.map((x) => x.includes(t("openedRepos.workspaceDir")))).toEqual([false, false, false, false, true]);
    // Two folders of one name: a button says which.
    expect(button(0).getAttribute("aria-label")).toBe(t("openedRepos.forgetNamed", "/work/one/app"));
    expect(button(1).getAttribute("aria-label")).toBe(t("openedRepos.forgetNamed", "/work/two/app"));
  });

  it("says that nothing is deleted, and that what runs goes on, beside each Forget", async () => {
    stored = [row("/a")];
    await mount();
    const says = document.getElementById(button(0).getAttribute("aria-describedby")!)!;
    expect(says.textContent).toContain(t("openedRepos.forgetHint"));
  });

  it("empty: its own sentence", async () => {
    await mount();
    expect(host.textContent).toContain(t("openedRepos.empty"));
  });

  it("a failed read: another sentence, never the empty one, and Try again", async () => {
    backend.repoRegistryList.mockRejectedValueOnce("cannot read x.json");
    await mount();
    expect(host.textContent).toContain(t("openedRepos.failed", "cannot read x.json"));
    expect(host.textContent).not.toContain(t("openedRepos.empty"));
    stored = [row("/a")];
    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent!.includes(t("repoAccess.tryAgain")))!;
    retry.focus();
    retry.click();
    await flush();
    expect(rows()).toHaveLength(1);
    expect(host.textContent).not.toContain("x.json");
    // The button that had the focus is gone.
    expect(host.contains(document.activeElement)).toBe(true);
  });
});

describe("Forget", () => {
  it.each([
    ["the first: the one that takes its place", 0, "/b"],
    ["the last: the one before", 2, "/b"],
  ])("%s takes the focus", async (_n, i, next) => {
    stored = [row("/a"), row("/b"), row("/c")];
    await mount();
    button(i).focus();
    button(i).click();
    await flush();
    expect(rows()).toHaveLength(2);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(t("openedRepos.forgetNamed", next));
    expect(host.querySelector("[role=status]")!.textContent).toContain(["/a", "/b", "/c"][i]);
  });

  it("the only one: the empty sentence takes it", async () => {
    stored = [row("/a")];
    await mount();
    button(0).click();
    await flush();
    expect(document.activeElement?.textContent).toContain(t("openedRepos.empty"));
  });

  it("declined: the row and the focus stay", async () => {
    stored = [row("/a"), row("/b")];
    await mount(() => offerUnsavedWork({ folders: () => ["/b"], mayForget: async () => null }));
    button(1).focus();
    button(1).click();
    await flush();
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(button(1));
    expect(host.querySelector("[role=status]")!.textContent).toBe("");
    offerUnsavedWork({ folders: () => [], mayForget: async () => null });
  });

  it("failed: says which and why; the button keeps the focus while it works", async () => {
    stored = [row("/a")];
    let fail!: (why: string) => void;
    backend.repoRegistryForget.mockImplementationOnce(() => new Promise((_, r) => (fail = r)));
    await mount();
    button(0).focus();
    button(0).click();
    await flush();
    expect([button(0).disabled, button(0).getAttribute("aria-disabled")]).toEqual([false, "true"]);
    fail("disk full");
    await flush();
    expect(host.querySelector("[role=alert]")!.textContent).toContain(t("openedRepos.forgetFailed", "/a", "disk full"));
    expect(document.activeElement).toBe(button(0));
  });
});

it("Settings loads it lazily, beside the allowed AI endpoints and outside of what AI being off hides", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const panel = readFileSync(resolve(__dirname, "../SettingsPanel.vue"), "utf-8");
  expect(panel).toMatch(/const OpenedReposList = defineAsyncComponent\(\(\) => import\("\.\/OpenedReposList\.vue"\)\)/);
  const at = panel.indexOf("<OpenedReposList");
  expect(at).toBeGreaterThan(panel.indexOf("settings.aiPrivacyNote"));
  expect(at).toBeLessThan(panel.indexOf("settings.ai.fallback.title"));
  expect(panel.slice(panel.indexOf("settings.aiPrivacyNote"), at)).toContain("</template>");
});
