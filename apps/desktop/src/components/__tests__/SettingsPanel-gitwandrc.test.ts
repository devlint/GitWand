// @vitest-environment jsdom
/**
 * The AI tab rewrites the whole `.gitwandrc` around the settings it edits: it
 * must save nothing over one it could not read, whose other settings it
 * would drop.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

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

  describe("when the repository changes", () => {
    /** Reads that answer when told to, in any order. */
    async function openSwitchable() {
      const reads: Record<string, { ok: (text: string) => void; ko: (e: Error) => void }> = {};
      vi.mocked(readGitwandrc).mockImplementation((cwd) => new Promise((ok, ko) => { reads[cwd] = { ok, ko }; }));
      const cwd = ref("/a");
      app = createApp({ render: () => h(SettingsPanel, { cwd: cwd.value, initialTab: "ai" }) });
      app.mount(document.body.appendChild(document.createElement("div")));
      await settle();
      const save = document.querySelector<HTMLButtonElement>(".sp-llm-save-btn")!;
      return { reads, cwd, save, error: () => save.parentElement!.querySelector(".sp-connect-error")?.textContent ?? null };
    }
    const A = '{ "policy": "from-a" }';
    const B = '{ "policy": "from-b" }';

    it("saves nothing while the new one is read, even once the old one answers", async () => {
      const { reads, cwd, save } = await openSwitchable();
      cwd.value = "/b";
      await settle();
      reads["/a"].ok(A);
      await settle();
      expect(save.disabled).toBe(true);
      reads["/b"].ok(B);
      await settle();
      save.click();
      await settle();
      expect(vi.mocked(writeGitwandrc).mock.calls).toEqual([["/b", expect.objectContaining({ policy: "from-b" })]]);
    });

    it.each(["answers", "fails"])("ignores the old one when it %s last", async (how) => {
      const { reads, cwd, save, error } = await openSwitchable();
      cwd.value = "/b";
      await settle();
      reads["/b"].ok(B);
      await settle();
      if (how === "answers") reads["/a"].ok(A);
      else reads["/a"].ko(new Error("late"));
      await settle();
      expect(error()).toBeNull();
      save.click();
      await settle();
      expect(vi.mocked(writeGitwandrc).mock.calls).toEqual([["/b", expect.objectContaining({ policy: "from-b" })]]);
    });

    it("does not carry a save still in flight over to the new one", async () => {
      const { reads, cwd, save } = await openSwitchable();
      reads["/a"].ok(A);
      await settle();
      let written = () => {};
      vi.mocked(writeGitwandrc).mockImplementationOnce(() => new Promise<void>((ok) => { written = ok; }));
      save.click();
      await settle();
      cwd.value = "/b";
      await settle();
      reads["/b"].ok(B);
      await settle();
      written();
      await settle();
      save.click();
      await settle();
      expect(writeGitwandrc).toHaveBeenLastCalledWith("/b", expect.objectContaining({ policy: "from-b" }));
    });
  });
});
