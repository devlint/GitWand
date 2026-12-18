// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { loadSettings, saveSettings } from "../useSettings";

describe("background run limits", () => {
  beforeEach(() => localStorage.clear());

  it("default to 30 turns and $2", () => {
    const s = loadSettings();
    expect(s.runMaxTurns).toBe(30);
    expect(s.runMaxBudgetUsd).toBe(2);
  });

  it("stored settings written before the fields existed give the defaults", () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ gravatarEnabled: true }));
    const s = loadSettings();
    expect(s.gravatarEnabled).toBe(true);
    expect(s.runMaxTurns).toBe(30);
    expect(s.runMaxBudgetUsd).toBe(2);
  });

  it("a saved value comes back", () => {
    saveSettings({ ...loadSettings(), runMaxTurns: 12, runMaxBudgetUsd: 0.5 });
    const s = loadSettings();
    expect(s.runMaxTurns).toBe(12);
    expect(s.runMaxBudgetUsd).toBe(0.5);
  });
});
