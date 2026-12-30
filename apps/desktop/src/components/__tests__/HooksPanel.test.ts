// @vitest-environment jsdom
/**
 * HooksPanel.vue: a pre-commit hook that cannot be read is not "no hook".
 * Installing would replace it, so the panel says so and offers nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import en from "../../locales/en";

const backend = vi.hoisted(() => ({
  gitHookList: vi.fn(),
  gitHookReadPreCommit: vi.fn(),
  gitHookToggle: vi.fn(),
  gitHookCreate: vi.fn(),
  gitHookDelete: vi.fn(),
}));
vi.mock("../../utils/backend", () => backend);

import HooksPanel from "../HooksPanel.vue";

let app: App | null = null;
let host: HTMLElement;

async function mount() {
  host = document.body.appendChild(document.createElement("div"));
  app = createApp(HooksPanel, { cwd: "/repo" });
  app.mount(host);
  for (let i = 0; i < 5; i++) await nextTick();
}

const installs = () =>
  [...host.querySelectorAll<HTMLButtonElement>(".hp-hookrow-actions button")].map((b) => b.disabled);

beforeEach(() => {
  backend.gitHookList.mockResolvedValue([]);
});
afterEach(() => {
  app?.unmount();
  host.remove();
  vi.clearAllMocks();
});

describe("HooksPanel", () => {
  it("shows why the pre-commit hook could not be read, and does not offer to replace it", async () => {
    backend.gitHookReadPreCommit.mockRejectedValue(new Error("not valid UTF-8"));
    await mount();
    expect(host.querySelector(".hp-error")?.textContent).toBe(
      en.hooks.errorReadPreCommit.replace("{0}", "not valid UTF-8"),
    );
    expect(installs()).toEqual([true, true]);
  });

  it("offers both sections when there is no hook", async () => {
    backend.gitHookReadPreCommit.mockResolvedValue(null);
    await mount();
    expect(host.querySelector(".hp-error")).toBeNull();
    expect(installs()).toEqual([false, false]);
  });
});
