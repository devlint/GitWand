import { describe, it, expect } from "vitest";
import { clampSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN } from "../useSidebarWidth";

describe("clampSidebarWidth", () => {
  it("keeps a stored width within 200–480 px", () => {
    expect(clampSidebarWidth("300")).toBe(300);
    expect(clampSidebarWidth("12")).toBe(SIDEBAR_MIN);
    expect(clampSidebarWidth("9000")).toBe(SIDEBAR_MAX);
    expect(clampSidebarWidth(321.6)).toBe(322);
  });

  it("gives the default width for a missing or corrupt value", () => {
    for (const v of [null, "", "  ", "wide", "NaN", "Infinity", undefined, {}]) {
      expect(clampSidebarWidth(v)).toBe(SIDEBAR_DEFAULT);
    }
  });
});
