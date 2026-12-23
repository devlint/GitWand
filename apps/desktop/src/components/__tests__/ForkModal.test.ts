// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import ForkModal from "../ForkModal.vue";
import { ghFork } from "../../utils/backend";

vi.mock("../../utils/backend", () => ({
  ghFork: vi.fn(async () => "/tmp/parent/repo"),
  pickFolder: vi.fn(async () => "/tmp/parent"),
}));
vi.mock("../../utils/networkGuard", () => ({ requireOnline: vi.fn(async () => true) }));
vi.mock("../../composables/useI18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let app: App | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  app?.unmount();
  container?.remove();
  vi.mocked(ghFork).mockClear();
});

async function submit(url: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(ForkModal);
  app.mount(container);
  const input = document.body.querySelector<HTMLInputElement>("#fm-url")!;
  input.value = url;
  input.dispatchEvent(new Event("input"));
  // The parent folder comes from the picker only.
  document.body.querySelector<HTMLButtonElement>(".fm-browse")!.click();
  await vi.waitFor(() => expect(document.body.querySelector<HTMLInputElement>("#fm-parent")!.value).toBe("/tmp/parent"));
  document.body.querySelector("form.fm-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await nextTick();
  await nextTick();
}

it("forks an ordinary address", async () => {
  await submit("https://github.com/org/repo");
  expect(ghFork).toHaveBeenCalledTimes(1);
});

it("refuses an address whose folder would be .git", async () => {
  await submit("https://github.com/org/.git.git");
  expect(ghFork).not.toHaveBeenCalled();
  expect(document.body.querySelector(".fm-error")?.textContent).toContain("clone.reservedName");
});
