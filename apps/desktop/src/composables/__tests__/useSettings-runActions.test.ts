/**
 * @vitest-environment jsdom
 * Slice 5 (Actions): personal Actions are a settings field, in both the shared
 * settings and the panel's own copy.
 */
import { describe, it, expect, beforeEach } from "vitest";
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
});
