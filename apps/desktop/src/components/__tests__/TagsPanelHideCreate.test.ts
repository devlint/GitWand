// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TagsPanel from "../TagsPanel.vue";

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<object>()),
  gitListTags: vi.fn(async () => []),
  gitRemoteInfo: vi.fn(async () => null),
  gitUnpushedTags: vi.fn(async () => []),
}));

vi.mock("../../composables/useI18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function mount(hideCreate?: boolean) {
  const created: number[] = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(TagsPanel, { cwd: "/repo", hideCreate, onCreateTag: () => created.push(1) }),
  });
  app.mount(host);
  // The first render, before the load, already shows the empty state: wait for
  // the load (mounted, then the mocked calls) to settle, then for its render.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
  expect(document.body.querySelector(".tp-spinner")).toBeNull();
  expect(document.body.querySelector(".tp-empty-text")).not.toBeNull();
  return created;
}

function newTagButtons(): HTMLButtonElement[] {
  return Array.from(document.body.querySelectorAll("button")).filter((b) => b.textContent?.includes("tags.newTag"));
}

describe("TagsPanel hideCreate", () => {
  it("shows the two create-tag buttons without it", async () => {
    const created = await mount();
    const buttons = newTagButtons();
    expect(buttons).toHaveLength(2);
    for (const b of buttons) b.click();
    expect(created).toHaveLength(2);
  });

  it("offers no button that emits create-tag with it", async () => {
    const created = await mount(true);
    expect(newTagButtons()).toHaveLength(0);
    for (const b of Array.from(document.body.querySelectorAll("button"))) b.click();
    expect(created).toHaveLength(0);
  });
});
