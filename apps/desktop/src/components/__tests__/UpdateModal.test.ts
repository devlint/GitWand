// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

vi.mock("../../composables/useI18n", () => ({
  useI18n: () => ({ t: (key: string, ...args: unknown[]) => (args.length ? `${key}:${args.join(",")}` : key) }),
}));

import UpdateModal from "../UpdateModal.vue";

let app: App | null = null;
const onInstall = vi.fn();
const modal = ref<InstanceType<typeof UpdateModal> | null>(null);

const install = () => document.querySelector<HTMLButtonElement>(".bm-btn--primary")!;
const error = () => document.querySelector(".um-relaunch-error")?.textContent?.trim();

describe("UpdateModal", () => {
  beforeEach(async () => {
    onInstall.mockReset();
    const host = document.body.appendChild(document.createElement("div"));
    const update = { version: "9.9.9", body: "", installMethod: "auto" as const };
    app = createApp({ render: () => h(UpdateModal, { ref: modal, update, onInstall }) });
    app.mount(host);
    await nextTick();
  });
  afterEach(() => {
    app?.unmount();
    document.body.innerHTML = "";
  });

  it("one install at a time, offered again after “Later”", async () => {
    install().click();
    await nextTick();
    expect(install().disabled).toBe(true);
    install().click();
    expect(onInstall).toHaveBeenCalledTimes(1);
    modal.value!.setIdle();
    await nextTick();
    expect(install().disabled).toBe(false);
    expect(error()).toBeUndefined();
    install().click();
    expect(onInstall).toHaveBeenCalledTimes(2);
  });

  it("says which step failed, until the next try", async () => {
    for (const [step, key] of [
      ["download", "update.downloadFailed"],
      ["ask", "update.askFailed"],
      ["install", "update.installFailed"],
      ["relaunch", "update.relaunchErrorHint"],
    ] as const) {
      install().click();
      await nextTick();
      expect(error()).toBeUndefined();
      modal.value!.setError(step);
      await nextTick();
      expect(error()).toBe(key);
      expect(install().disabled).toBe(false);
    }
  });
});
