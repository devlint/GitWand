// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, type App } from "vue";
import {
  FILES_LEFT_DEFAULT,
  FILES_LEFT_MAX,
  FILES_LEFT_MIN,
  FILES_LEFT_WIDTH_KEY,
  clampLeftWidth,
  resetFilesModeWidthForTests,
  useFilesModeWidth,
} from "../useFilesModeWidth";

const apps: App[] = [];
function use() {
  let api!: ReturnType<typeof useFilesModeWidth>;
  const app = createApp(defineComponent({ setup: () => { api = useFilesModeWidth(); return () => null; } }));
  app.mount(document.createElement("div"));
  apps.push(app);
  return api;
}

beforeEach(() => {
  localStorage.clear();
  resetFilesModeWidthForTests();
});
afterEach(() => {
  for (const a of apps.splice(0)) a.unmount();
});

describe("useFilesModeWidth", () => {
  it("clamps_anything_into_the_range", () => {
    expect(clampLeftWidth("abc")).toBe(FILES_LEFT_DEFAULT);
    expect(clampLeftWidth(null)).toBe(FILES_LEFT_DEFAULT);
    expect(clampLeftWidth("")).toBe(FILES_LEFT_DEFAULT);
    expect(clampLeftWidth(Infinity)).toBe(FILES_LEFT_DEFAULT);
    expect(clampLeftWidth(10)).toBe(FILES_LEFT_MIN);
    expect(clampLeftWidth("9999")).toBe(FILES_LEFT_MAX);
    expect(clampLeftWidth(300.4)).toBe(300);
  });

  it("reads_the_stored_width_and_shares_it_between_tasks", () => {
    localStorage.setItem(FILES_LEFT_WIDTH_KEY, "320");
    const a = use();
    const b = use();
    expect(a.width.value).toBe(320);
    a.onKeydown(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(a.width.value).toBe(330);
    expect(b.width.value).toBe(330);
    expect(localStorage.getItem(FILES_LEFT_WIDTH_KEY)).toBe("330");
    b.onKeydown(new KeyboardEvent("keydown", { key: "Home" }));
    expect(a.width.value).toBe(FILES_LEFT_MIN);
  });
});
