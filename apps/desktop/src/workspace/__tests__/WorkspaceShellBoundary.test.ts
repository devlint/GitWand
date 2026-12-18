// @vitest-environment jsdom
/**
 * `WorkspaceShell.vue` is the error boundary around the real shell
 * (`WorkspaceBody.vue`): a body that cannot start must not leave a blank
 * window with the preview setting stuck on. The body is replaced here by a
 * stand-in whose behaviour each test picks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, nextTick, type App, type Component } from "vue";

/** The body is loaded lazily: let its import settle and render. */
async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

const mode = vi.hoisted(() => ({ value: "ok" as "ok" | "fail-load" | "throw-setup" | "throw-click" }));

vi.mock("../WorkspaceBody.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  const body = defineComponent({
      emits: ["ready"],
      setup(_props, { emit }) {
        if (mode.value === "throw-setup") throw new Error("body exploded");
        onMounted(() => emit("ready"));
        return () =>
          h("button", {
            class: "stand-in",
            onClick: () => {
              if (mode.value === "throw-click") throw new Error("later failure");
            },
          });
      },
  });
  return {
    // Read when the shell's loader resolves: "fail-load" stands for a body chunk that does not load.
    get default() {
      if (mode.value === "fail-load") throw new Error("chunk failed to load");
      return body;
    },
  };
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import WorkspaceShell from "../WorkspaceShell.vue";
import { vTooltip } from "../../directives/tooltip";
import { switchInterface } from "../../utils/interfaceSwitchAction";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
let container: HTMLElement;
let caught: unknown[] = [];

function mount(root: Component = WorkspaceShell) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(root);
  app.directive("tooltip", vTooltip);
  // Stands for the app's own error reporting: what reaches it was not swallowed.
  app.config.errorHandler = (err) => {
    caught.push(err);
  };
  app.mount(container);
}

beforeEach(() => {
  caught = [];
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
  vi.restoreAllMocks();
});

describe("WorkspaceShell — error boundary", () => {
  it("a body chunk that fails to load shows the fallback", async () => {
    mode.value = "fail-load";
    // A fresh shell: its async body caches the first body it loaded.
    vi.resetModules();
    const { default: FreshShell } = await import("../WorkspaceShell.vue");
    const { switchInterface: freshSwitch } = await import("../../utils/interfaceSwitchAction");
    mount(FreshShell);
    await settle();
    const fallback = container.querySelector<HTMLElement>(".ws-crash");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain("chunk failed to load");
    fallback!.querySelector<HTMLElement>("button.btn")!.click();
    expect(freshSwitch).toHaveBeenCalledWith(false, "crash");
    expect(caught).toEqual([]);
  });

  it("a body that throws in setup shows the fallback, and its button goes back to classic", async () => {
    mode.value = "throw-setup";
    mount();
    await settle();
    const fallback = container.querySelector<HTMLElement>(".ws-crash");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain(tw("crashed"));
    expect(fallback!.textContent).toContain("body exploded");
    expect(container.querySelector(".stand-in")).toBeNull();
    const button = fallback!.querySelector<HTMLElement>("button.btn")!;
    expect(button.textContent!.trim()).toBe(tw("backToClassic"));
    button.click();
    expect(switchInterface).toHaveBeenCalledWith(false, "crash");
    expect(caught).toEqual([]);
  });

  it("an error after the body has started is not swallowed into the fallback", async () => {
    mode.value = "throw-click";
    mount();
    await settle();
    container.querySelector<HTMLElement>(".stand-in")!.click();
    await settle();
    expect(container.querySelector(".ws-crash")).toBeNull();
    expect(container.querySelector(".stand-in")).not.toBeNull();
    expect(caught).toHaveLength(1);
    expect((caught[0] as Error).message).toBe("later failure");
  });
});
