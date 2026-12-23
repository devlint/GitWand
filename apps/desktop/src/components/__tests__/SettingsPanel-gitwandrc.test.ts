// @vitest-environment jsdom
/**
 * The AI tab rewrites the whole `.gitwandrc` around the settings it edits: it
 * must save nothing over one it could not read, whose other settings it
 * would drop.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<object>()),
  readGitwandrc: vi.fn(),
  writeGitwandrc: vi.fn(async () => {}),
  detectClaudeCli: vi.fn(async () => ({ found: false })),
  detectCodexCli: vi.fn(async () => ({ found: false })),
  detectOpencodeCli: vi.fn(async () => ({ found: false })),
  detectCopilotCli: vi.fn(async () => ({ found: false })),
  detectAntigravityCli: vi.fn(async () => ({ found: false })),
}));

import { readGitwandrc, writeGitwandrc } from "../../utils/backend";
import { useI18n } from "../../composables/useI18n";
import SettingsPanel from "../SettingsPanel.vue";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.mocked(writeGitwandrc).mockClear();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  await nextTick();
};

/** The AI tab for a repository, and what its save button does. */
async function openAiTab() {
  app = createApp(SettingsPanel, { cwd: "/r", initialTab: "ai" });
  app.mount(document.body.appendChild(document.createElement("div")));
  await settle();
  const save = document.querySelector<HTMLButtonElement>(".sp-llm-save-btn")!;
  return {
    save: async () => {
      save.click();
      await settle();
    },
    disabled: save.disabled,
    error: () => save.parentElement!.querySelector(".sp-connect-error")?.textContent ?? null,
  };
}

const { t } = useI18n();

describe("SettingsPanel: the .gitwandrc of the repository", () => {
  it("saves nothing over one that could not be read, and says why", async () => {
    vi.mocked(readGitwandrc).mockRejectedValue(new Error("Failed to read .gitwandrc: denied"));
    const tab = await openAiTab();
    expect(tab.error()).toBe(t("settings.ai.fallback.unread", "Failed to read .gitwandrc: denied"));
    expect(tab.disabled).toBe(true);
    await tab.save();
    expect(writeGitwandrc).not.toHaveBeenCalled();
  });

  it.each(["{ not json", "[]", "null"])("nor over one that holds no settings object: %s", async (text) => {
    vi.mocked(readGitwandrc).mockResolvedValue(text);
    const tab = await openAiTab();
    expect(tab.error()).toContain(".gitwandrc");
    expect(tab.disabled).toBe(true);
    await tab.save();
    expect(writeGitwandrc).not.toHaveBeenCalled();
  });

  it("keeps the other settings of one it read, and writes the first one", async () => {
    vi.mocked(readGitwandrc).mockResolvedValue('{ "policy": "strict" } // kept');
    let tab = await openAiTab();
    expect(tab.error()).toBeNull();
    await tab.save();
    expect(writeGitwandrc).toHaveBeenLastCalledWith("/r", expect.objectContaining({ policy: "strict", llmFallback: expect.anything() }));
    app?.unmount();
    document.body.innerHTML = "";
    vi.mocked(readGitwandrc).mockResolvedValue("");
    tab = await openAiTab();
    await tab.save();
    expect(writeGitwandrc).toHaveBeenLastCalledWith("/r", { llmFallback: expect.anything() });
  });
});
