// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import en from "../../locales/workspace/en";
import BotCreateDialog from "../BotCreateDialog.vue";
import type { BotActionChoice } from "../botNew";

const choices: BotActionChoice[] = [
  { key: "fix-ci", name: "Fix the CI", description: "Reads the logs.", source: "builtin" },
  { key: "lint", name: "Lint", description: null, source: "repository" },
];
let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});
async function mount(over: Record<string, unknown> = {}) {
  const created: unknown[] = [];
  app = createApp(defineComponent({ render: () => h(BotCreateDialog, { choices, taken: [], busy: false, error: null, ...over, onCreate: (d: unknown) => void created.push(d) }) }));
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  await nextTick();
  return created;
}
const q = <T extends HTMLElement>(s: string) => document.body.querySelector<T>(s)!;
async function set(el: HTMLInputElement | HTMLSelectElement, v: string) {
  el.value = v;
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input"));
  await nextTick();
  await nextTick();
}
const submit = async () => {
  q<HTMLFormElement>("form").dispatchEvent(new Event("submit", { cancelable: true }));
  await nextTick();
};

describe("BotCreateDialog", () => {
  it("opens ready to create, on the name, and shows the path", async () => {
    const created = await mount({ taken: ["fix-the-ci.md"] });
    expect(document.activeElement).toBe(q("input[type=text]"));
    expect(q(".ws-botnew__path").textContent).toBe(".gitwand/bots/fix-the-ci-2.md");
    await submit();
    expect(created).toEqual([{ name: "Fix the CI", action: "fix-ci", perDay: 3 }]);
  });
  it("the name follows the Action until one is typed", async () => {
    await mount();
    const name = q<HTMLInputElement>("input[type=text]");
    await set(q<HTMLSelectElement>("select"), "lint");
    expect(name.value).toBe("Lint");
    await set(name, "Mine");
    await set(q<HTMLSelectElement>("select"), "fix-ci");
    expect(name.value).toBe("Mine");
  });
  it("says what is wrong after a first try, and creates nothing", async () => {
    const created = await mount();
    await set(q<HTMLInputElement>("input[type=number]"), "11");
    expect(q("[role=alert]")).toBeNull();
    await submit();
    expect(q("[role=alert]").textContent).toBe(en["bot.createBadPerDay"]);
    expect(created).toEqual([]);
  });
  it("creates nothing while busy, and shows the parent's error", async () => {
    const created = await mount({ busy: true, error: "disk full" });
    await submit();
    expect(created).toEqual([]);
    expect(q("[role=alert]").textContent).toBe("disk full");
  });
});
