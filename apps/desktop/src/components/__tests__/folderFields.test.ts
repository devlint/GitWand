// @vitest-environment jsdom
/** The folder fields hold only what the picker gave: read-only, labelled, each with its purpose. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, nextTick, type App, type Component } from "vue";

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<object>()),
  pickFolder: vi.fn(),
  gitClone: vi.fn(async (_u: string, dest: string) => dest),
  ghFork: vi.fn(async (_u: string, parent: string) => `${parent}/r`),
  detectMonorepo: vi.fn(async () => ({ isMonorepo: true, packages: [] })),
}));
vi.mock("../../utils/networkGuard", () => ({ requireOnline: vi.fn(async () => true) }));

import * as backend from "../../utils/backend";
import { useLogs } from "../../composables/useLogs";
import { useWorkspaceScope } from "../../composables/useWorkspaceScope";
import { t } from "../../composables/useI18n";
import CloneModal from "../CloneModal.vue";
import ForkModal from "../ForkModal.vue";
import ScopePicker from "../ScopePicker.vue";

const pickFolder = vi.mocked(backend.pickFolder);
let app: App | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  pickFolder.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}
async function mount(comp: Component, props: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  app = createApp(comp, props);
  app.mount(host);
  await settle();
}
const $ = <T extends HTMLElement>(sel: string) => document.body.querySelector<T>(sel)!;
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].filter((b) => b.textContent!.trim() === label).pop()!;
async function click(el: HTMLElement) {
  el.click();
  await settle();
}
async function type(sel: string, value: string) {
  $<HTMLInputElement>(sel).value = value;
  $(sel).dispatchEvent(new Event("input"));
  await settle();
}
function expectPickerOnly(sel: string) {
  const field = $<HTMLInputElement>(sel);
  expect(field.readOnly).toBe(true);
  expect(field.labels![0].textContent!.trim()).not.toBe("");
}

describe.each([
  ["CloneModal", CloneModal, "cm", "clone.cloneButton", backend.gitClone, "/code/r"],
  ["ForkModal", ForkModal, "fm", "fork.forkButton", backend.ghFork, "/code"],
] as const)("%s", (_name, comp, p, submit, run, sent) => {
  it("takes its parent folder from the picker, purpose parent, and nothing else", async () => {
    pickFolder.mockResolvedValue("/code");
    await mount(comp);
    expectPickerOnly(`#${p}-parent`);
    expect($<HTMLInputElement>(`#${p}-parent`).value).toBe("");
    await type(`#${p}-url`, "https://x.test/o/r.git");
    expect(button(t(submit)).disabled).toBe(true);
    await click($(`.${p}-browse`));
    expect(pickFolder.mock.calls).toEqual([["parent"]]);
    expect($<HTMLInputElement>(`#${p}-parent`).value).toBe("/code");
    await click(button(t(submit)));
    expect(vi.mocked(run).mock.calls[0][1]).toBe(sent);
  });

  it("shows why the picker failed, until the next pick", async () => {
    pickFolder.mockRejectedValueOnce("no window");
    await mount(comp);
    await click($(`.${p}-browse`));
    expect($(`.${p}-error`).textContent).toBe("no window");
    await click($(`.${p}-browse`)); // cancelled
    expect($(`.${p}-error`)).toBeNull();
  });
});

describe("ScopePicker", () => {
  async function custom() {
    await mount(ScopePicker, { cwd: "/r" });
    await click($(".scope-picker-trigger"));
    await click([...document.body.querySelectorAll<HTMLElement>(".scope-picker-item")].pop()!);
  }

  it("picks a sub-folder with the purpose scope, started at the repository", async () => {
    pickFolder.mockResolvedValue("/r/packages/a");
    await custom();
    expect(pickFolder.mock.calls).toEqual([["scope", "/r"]]);
    expect(useWorkspaceScope().activeScope.value).toBe("packages/a");
  });

  it("logs why the picker failed", async () => {
    pickFolder.mockRejectedValue("no window");
    await custom();
    expect(useLogs().entries.value.map((e) => e.message).join()).toContain("no window");
  });
});
