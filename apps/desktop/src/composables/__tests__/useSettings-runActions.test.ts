/**
 * @vitest-environment jsdom
 * Slice 5 (Actions): personal Actions are a settings field, in both the shared
 * settings and the panel's own copy.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createApp, nextTick } from "vue";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultAppSettings, loadSettings, saveSettings, type PersonalRunAction } from "../useSettings";

const SRC = resolve(__dirname, "../..");
const SETTINGS_KEY = "gitwand-settings";

const one: PersonalRunAction = {
  id: "u1", name: "Fix CI", instruction: "Fix it", agent: "claude", level: "write",
  maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false,
};

describe("runActions setting", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to an empty list", () => {
    expect(defaultAppSettings.runActions).toEqual([]);
    expect(loadSettings().runActions).toEqual([]);
  });

  it("settings stored before the field give []", () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ runMaxTurns: 12 }));
    const s = loadSettings();
    expect(s.runMaxTurns).toBe(12);
    expect(s.runActions).toEqual([]);
  });

  it("a saved list comes back", () => {
    const s = loadSettings();
    saveSettings({ ...s, runActions: [one] });
    expect(loadSettings().runActions).toEqual([one]);
  });

  it("SettingsPanel keeps its copy in step", () => {
    const panel = readFileSync(join(SRC, "components/SettingsPanel.vue"), "utf-8");
    expect(panel).toContain("runActions: PersonalRunAction[]");
    expect(panel).toContain("runActions: []");
    expect(panel).toContain("settings.value.runActions = fresh.runActions");
  });

  it("the default dollar limit accepts whole numbers and any cent (step 0.01)", async () => {
    const SettingsPanel = (await import("../../components/SettingsPanel.vue")).default;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(SettingsPanel);
    app.mount(host);
    await nextTick();
    const input = document.querySelector("#setting-run-max-budget") as HTMLInputElement;
    expect(input.getAttribute("step")).toBe("0.01");
    for (const v of ["2", "3", "2.37"]) {
      input.value = v;
      expect(input.validity.stepMismatch, v).toBe(false);
    }
    app.unmount();
    host.remove();
  });

  it("the panel keeps a list written from outside when another setting is saved", async () => {
    const SettingsPanel = (await import("../../components/SettingsPanel.vue")).default;
    saveSettings({ ...loadSettings(), runActions: [] });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(SettingsPanel);
    app.mount(host);
    await nextTick();
    saveSettings({ ...loadSettings(), runActions: [one] }); // the workspace saves an Action meanwhile
    const input = document.querySelector("#setting-run-max-turns") as HTMLInputElement | null;
    expect(input).not.toBeNull();
    input!.value = "44";
    input!.dispatchEvent(new Event("change"));
    const stored = loadSettings();
    expect(stored.runMaxTurns).toBe(44);
    expect(stored.runActions).toEqual([one]);
    app.unmount();
    host.remove();
  });
});
