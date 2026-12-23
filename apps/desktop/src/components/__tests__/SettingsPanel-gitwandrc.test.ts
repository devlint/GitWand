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
});

/** The panel while its repository changes: each read and write answers when told. */
describe("SettingsPanel: the repository changes during a read or a save", () => {
  const cwd = ref("/a");
  let reads: Record<string, (text: string) => void>;
  let failRead: Record<string, (e: Error) => void>;
  const rc = (name: string) => JSON.stringify({ policy: name, llmFallback: { enabled: true, contextLines: name === "a" ? 11 : 22 } });
  const button = () => document.querySelector<HTMLButtonElement>(".sp-llm-save-btn")!;
  const save = async () => {
    button().click();
    await settle();
  };
  const show = async (folder: string) => {
    cwd.value = folder;
    await settle();
  };
  const answer = async (folder: string) => {
    reads[folder](rc(folder.slice(1)));
    await settle();
  };

  async function open() {
    reads = {};
    failRead = {};
    cwd.value = "/a";
    vi.mocked(readGitwandrc).mockImplementation((folder) => new Promise((resolve, reject) => {
      reads[folder] = resolve;
      failRead[folder] = reject;
    }));
    app = createApp({ render: () => h(SettingsPanel, { cwd: cwd.value, initialTab: "ai" }) });
    app.mount(document.body.appendChild(document.createElement("div")));
    await settle();
  }

  it("the first one answers while the second is read: nothing to save yet", async () => {
    await open();
    await show("/b");
    await answer("/a");
    expect(button().disabled).toBe(true);
    await save();
    expect(writeGitwandrc).not.toHaveBeenCalled();
    await answer("/b");
    await save();
    expect(vi.mocked(writeGitwandrc).mock.calls).toEqual([["/b", expect.objectContaining({ policy: "b" })]]);
  });

  it("the first one answers last: the second one's settings stay", async () => {
    await open();
    await show("/b");
    await answer("/b");
    await answer("/a");
    await save();
    expect(writeGitwandrc).toHaveBeenCalledTimes(1);
    expect(writeGitwandrc).toHaveBeenCalledWith("/b", expect.objectContaining({ policy: "b", llmFallback: expect.objectContaining({ contextLines: 22 }) }));
  });

  it("the first one fails last: the second one can still be saved", async () => {
    await open();
    await show("/b");
    await answer("/b");
    failRead["/a"](new Error("denied"));
    await settle();
    expect(document.querySelector(".sp-llm-save-btn ~ .sp-connect-error")).toBeNull();
    expect(button().disabled).toBe(false);
  });

  it("a save ends after the change: the second one keeps its own settings", async () => {
    await open();
    await answer("/a");
    let written!: () => void;
    vi.mocked(writeGitwandrc).mockImplementationOnce(() => new Promise((r) => (written = r)));
    await save();
    await show("/b");
    await answer("/b");
    expect(button().disabled).toBe(false);
    written();
    await settle();
    expect(document.querySelector(".sp-llm-save-btn ~ .sp-hint--ok")).toBeNull();
    await save();
    expect(vi.mocked(writeGitwandrc).mock.calls.map(([folder, config]) => [folder, (config as { policy: string }).policy])).toEqual([["/a", "a"], ["/b", "b"]]);
  });

  it("no repository any more: a late answer changes nothing", async () => {
    await open();
    await show("");
    await answer("/a");
    await show("/b");
    await answer("/b");
    await save();
    expect(writeGitwandrc).toHaveBeenLastCalledWith("/b", expect.objectContaining({ policy: "b" }));
  });
});
