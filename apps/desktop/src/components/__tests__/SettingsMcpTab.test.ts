// @vitest-environment jsdom
/** Settings follows the answer to the native question an install asks. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

const FILE = "/h/.cursor/mcp.json";
const backend = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  mcpDetectConfigs: vi.fn(),
  mcpInstallServer: vi.fn(),
  mcpUninstallServer: vi.fn(),
}));
vi.mock("../../utils/backend", () => backend);
import SettingsMcpTab from "../SettingsMcpTab.vue";
import { t, useI18n } from "../../composables/useI18n";

let app: App | null = null;
let installed: string[];
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent!.trim() === label);
const text = () => document.body.textContent!;

/** Opens the install window of GitWand's own server and confirms. */
async function confirm() {
  const host = document.body.appendChild(document.createElement("div"));
  app = createApp(SettingsMcpTab, { cwd: "/repo" });
  app.directive("tooltip", {});
  app.mount(host);
  await flush();
  button(t("settings.mcp.featureInstall"))!.click();
  await flush();
  button(t("settings.mcp.modalConfirm"))!.click();
  await flush();
}

beforeEach(() => {
  installed = [];
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  backend.mcpDetectConfigs.mockReset().mockImplementation(async () => [
    { label: "Cursor (global)", path: FILE, exists: true, serverKeys: [...installed] },
  ]);
  backend.mcpInstallServer.mockReset();
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("installing a server", () => {
  it("passes the language, and shows the server once it is added", async () => {
    backend.mcpInstallServer.mockImplementation(async (key: string) => {
      installed.push(key);
      return true;
    });
    await confirm();
    expect(backend.mcpInstallServer).toHaveBeenCalledExactlyOnceWith(
      "gitwand",
      JSON.stringify({ command: "npx", args: ["-y", "@gitwand/mcp", "--cwd", "/repo"] }),
      [FILE],
      useI18n().locale.value,
    );
    expect(text()).toContain(t("settings.mcp.modalSuccess"));
    expect(button(t("settings.mcp.featureRemove"))).toBeDefined();
  });

  it("typed in the field: cleared once installed, kept when declined; a search is kept", async () => {
    const field = () => document.querySelector<HTMLInputElement>(".sm-search")!;
    const type = async (text: string) => {
      field().value = text;
      field().dispatchEvent(new Event("input"));
      await flush();
    };
    backend.mcpInstallServer.mockResolvedValue(false);
    await confirm();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await type("@scope/name");
    const install = async () => {
      document.querySelector<HTMLElement>(".sm-input-action-btn")!.click();
      await flush();
      button(t("settings.mcp.modalConfirm"))!.click();
      await flush();
    };
    await install();
    expect(field().value).toBe("@scope/name");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    backend.mcpInstallServer.mockResolvedValue(true);
    await install();
    expect(field().value).toBe("");
    await type("two words");
    button(t("settings.mcp.featureInstall"))!.click();
    await flush();
    button(t("settings.mcp.modalConfirm"))!.click();
    await flush();
    expect(field().value).toBe("two words");
  });

  it("Cancel: not installed, and neither a success nor an error", async () => {
    backend.mcpInstallServer.mockResolvedValue(false);
    await confirm();
    expect(text()).not.toContain(t("settings.mcp.modalSuccess"));
    expect(document.querySelector(".sm-msg")).toBeNull();
    expect(button(t("settings.mcp.featureRemove"))).toBeUndefined();
    // Another choice can be made at once.
    expect(button(t("settings.mcp.modalConfirm"))!.disabled).toBe(false);
  });

  it("a refusal: shows its reason", async () => {
    backend.mcpInstallServer.mockRejectedValue("\"env\" is not added");
    await confirm();
    expect(document.querySelector(".sm-msg--error")!.textContent).toBe("\"env\" is not added");
    expect(text()).not.toContain(t("settings.mcp.modalSuccess"));
  });

  it("while the question is open: the button is disabled, and the window stays", async () => {
    let answer!: (added: boolean) => void;
    backend.mcpInstallServer.mockImplementation(() => new Promise((r) => (answer = r)));
    await confirm();
    expect(button(t("settings.mcp.modalInstalling"))!.disabled).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(button(t("settings.mcp.modalInstalling"))).toBeDefined();
    answer(false);
    await flush();
    expect(button(t("settings.mcp.modalConfirm"))!.disabled).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(button(t("settings.mcp.modalConfirm"))).toBeUndefined();
  });
});
