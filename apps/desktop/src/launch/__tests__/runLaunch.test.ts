// @vitest-environment jsdom
/** The launch screen, really mounted: who it speaks to, what an answer leaves behind. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

const track = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => {}));
vi.mock("../../utils/backend-ai", async (real) => ({ ...(await real<object>()), telemetryTrackUi: track }));

import { loadSettings, saveSettings } from "../../composables/useSettings";
import { interfaceChoice, launchProfile } from "../../utils/launchChoice";
import { tw } from "../../utils/workspaceStrings";
import { runLaunch } from "../runLaunch";

let host: HTMLElement;
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === text)!;
const shown = () => vi.waitFor(() => expect(host.querySelector("h1")).not.toBeNull());

describe("runLaunch", () => {
  beforeEach(() => {
    localStorage.clear();
    track.mockClear();
    host = document.body.appendChild(document.createElement("div"));
  });
  afterEach(() => host.remove());

  it("a new installation that presses the button gets the Workspace, by default", async () => {
    const done = runLaunch(host);
    await shown();
    expect(host.textContent).toContain(tw("launch.introNew"));
    expect(button(tw("launch.later"))).toBeUndefined();
    button(tw("launch.openWorkspace")).click();
    await done;
    expect(loadSettings().workspacePreview).toBe(true);
    expect(interfaceChoice()).toBe("default");
    expect(track).toHaveBeenCalledWith("launch_choice", "workspace", "new");
    expect(host.innerHTML).toBe("");
  });

  it("an update asks: the toggle changes what the button opens, the rest of the settings stays", async () => {
    localStorage.setItem("gitwand-theme", "dark");
    saveSettings({ ...loadSettings(), gitPath: "/opt/git" });
    const done = runLaunch(host);
    await shown();
    host.querySelector<HTMLButtonElement>('[data-interface="classic"]')!.click();
    await nextTick();
    button(tw("launch.openClassic")).click();
    await done;
    expect(loadSettings()).toMatchObject({ workspacePreview: false, gitPath: "/opt/git" });
    expect(interfaceChoice()).toBe("chosen");
    expect(track).toHaveBeenCalledWith("launch_choice", "classic", "update");
  });

  it("put off, with the button or Escape, stays classic", async () => {
    for (const act of [() => button(tw("launch.later")).click(), () => host.querySelector("h1")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))]) {
      localStorage.clear();
      localStorage.setItem("gitwand-theme", "dark");
      const done = runLaunch(host);
      await shown();
      act();
      await done;
      expect(loadSettings().workspacePreview).toBe(false);
      expect(interfaceChoice()).toBe("default");
      expect(track).toHaveBeenLastCalledWith("launch_choice", "classic", "later");
    }
  });

  it("someone already in the Workspace is told, not asked again; Escape does nothing", async () => {
    saveSettings({ ...loadSettings(), workspacePreview: true });
    const done = runLaunch(host);
    await shown();
    expect(host.textContent).toContain(tw("launch.introAlready"));
    host.querySelector("h1")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    button(tw("launch.openWorkspace")).click();
    await done;
    expect(loadSettings().workspacePreview).toBe(true);
    expect(interfaceChoice()).toBe("chosen");
  });

  it("quitting on the screen does not turn a new installation into an update", () => {
    expect(launchProfile(false)).toBe("new");
    localStorage.setItem("gitwand-theme", "dark"); // written by the screen
    expect(launchProfile(false)).toBe("new");
  });
});
