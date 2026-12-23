// @vitest-environment jsdom
/** Where Settings shows the opened folders, and what it shows while their list loads or cannot. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App, type Component } from "vue";
import { t } from "../../composables/useI18n";

const chunk = { load: vi.fn() };
const mockChunk = () => vi.doMock("../OpenedReposList.vue", async () => ({ default: await chunk.load() }));
vi.mock("../../utils/backend", async (original) => {
  const real = await original<Record<string, unknown>>();
  // No server here: nothing answers.
  return Object.fromEntries(Object.entries(real).map(([k, v]) => [k, typeof v === "function" && k !== "isTauri" ? vi.fn(() => new Promise(() => {})) : v]));
});
import OpenedReposSection from "../OpenedReposSection.vue";

let app: App | null = null;
const LIST = { setup: () => () => "THE LIST" };
const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};
function mount(component: Component, props: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  app = createApp(component, props);
  app.directive("tooltip", {});
  app.mount(host);
}
const text = () => document.body.textContent!;

beforeEach(() => {
  vi.resetModules();
  mockChunk();
  chunk.load.mockReset().mockResolvedValue(LIST);
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

describe("the section", () => {
  it("says that it loads, then shows the list", async () => {
    let ready!: (v: unknown) => void;
    chunk.load.mockImplementation(() => new Promise((r) => (ready = r)));
    mount(OpenedReposSection);
    await nextTick();
    expect(document.querySelector("[role=status]")!.textContent).toContain(t("common.loading"));
    await vi.waitFor(() => expect(ready).toBeTypeOf("function"));
    ready(LIST);
    await vi.waitFor(() => expect(text()).toContain("THE LIST"));
    expect(text()).not.toContain(t("common.loading"));
  });

  it("a list that could not be loaded: says so, and trying again loads it", async () => {
    chunk.load.mockRejectedValueOnce(new Error("no chunk"));
    mount(OpenedReposSection);
    await vi.waitFor(() => expect(document.querySelector("[role=alert]")).not.toBeNull());
    expect(text()).not.toContain(t("common.loading"));
    const retry = [...document.querySelectorAll("button")].find((b) => b.textContent!.includes(t("repoAccess.tryAgain")))!;
    mockChunk();
    retry.focus();
    retry.click();
    await vi.waitFor(() => expect(text()).toContain("THE LIST"));
    expect(document.querySelector("[role=alert]")).toBeNull();
    // The button that had the focus is gone.
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("Settings", () => {
  it("shows it in the Git tab, and in no other", async () => {
    const { default: SettingsPanel } = await import("../SettingsPanel.vue");
    mount(SettingsPanel, { initialTab: "git" });
    await vi.waitFor(() => expect(text()).toContain("THE LIST"));
    const tabs = [...document.querySelectorAll<HTMLElement>(".sp-nav-item")];
    expect(tabs.length).toBeGreaterThan(8);
    const shown: string[] = [];
    for (const tab of tabs) {
      tab.click();
      await flush();
      if (text().includes("THE LIST")) shown.push(tab.textContent!.trim());
    }
    expect(shown).toEqual([t("settings.tabGit")]);
  });
});
