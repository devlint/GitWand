// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import type { PersonalRunAction } from "../../composables/useSettings";
import type { PersonalDraft } from "../personalActions";
import { tw } from "../../utils/workspaceStrings";
import ActionEditDialog from "../ActionEditDialog.vue";
import source from "../ActionEditDialog.vue?raw";

let app: App | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};
const mine = (over: Partial<PersonalRunAction> = {}): PersonalRunAction => ({
  id: "a1",
  name: "Tidy",
  instruction: "Tidy {branch}",
  agent: "codex",
  level: "read",
  maxTurns: 12,
  maxBudgetUsd: null,
  startWithoutAsking: true,
  ...over,
});

async function mount(action: PersonalRunAction | null, others: PersonalRunAction[] = []) {
  const saved: PersonalDraft[] = [];
  let cancelled = 0;
  app = createApp(
    defineComponent({
      render: () => h(ActionEditDialog, { action, others, onSave: (d: PersonalDraft) => saved.push(d), onCancel: () => cancelled++ }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await flush();
  return { saved, cancelled: () => cancelled };
}
const dlg = () => document.querySelector<HTMLElement>(".base-modal")!;
const nameInput = () => dlg().querySelector<HTMLInputElement>("input[type=text]")!;
const prompt = () => dlg().querySelector<HTMLTextAreaElement>("textarea")!;
const radio = (name: string) => dlg().querySelector<HTMLInputElement>(`input[type=radio][value=${name}]`)!;
const noAsk = () => dlg().querySelector<HTMLInputElement>("input[type=checkbox]")!;
const save = () => dlg().querySelector<HTMLButtonElement>(".bm-btn--primary")!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, v: string) {
  el.value = v;
  el.dispatchEvent(new Event("input"));
  await flush();
}
async function check(el: HTMLInputElement) {
  el.checked = true;
  el.dispatchEvent(new Event("change"));
  await flush();
}

describe("ActionEditDialog", () => {
  it("a new Action starts empty: claude, may write, not without asking", async () => {
    await mount(null);
    expect(nameInput().value).toBe("");
    expect(prompt().value).toBe("");
    expect(radio("claude").checked).toBe(true);
    expect(radio("write").checked).toBe(true);
    expect(noAsk().checked).toBe(false);
  });

  it("an edit shows the Action's values", async () => {
    await mount(mine());
    expect(nameInput().value).toBe("Tidy");
    expect(prompt().value).toBe("Tidy {branch}");
    expect(radio("codex").checked).toBe(true);
    expect(radio("read").checked).toBe(true);
    expect(noAsk().checked).toBe(true);
  });

  it("an empty name is refused with the sentence, and nothing is emitted", async () => {
    const { saved } = await mount(null);
    expect(dlg().textContent).not.toContain(tw("action.badName"));
    await type(prompt(), "Do it");
    save().click();
    await flush();
    expect(dlg().textContent).toContain(tw("action.badName"));
    expect(saved).toEqual([]);
  });

  it("a taken name is refused", async () => {
    const { saved } = await mount(null, [mine({ name: "Fix CI" })]);
    await type(nameInput(), "fix-ci");
    await type(prompt(), "Do it");
    save().click();
    await flush();
    expect(dlg().textContent).toContain(tw("action.nameTaken"));
    expect(saved).toEqual([]);
  });

  it("the Action's own name is not a clash when editing", async () => {
    const a = mine();
    const { saved } = await mount(a, [a]);
    save().click();
    await flush();
    expect(saved).toHaveLength(1);
  });

  it("Codex hides the dollar field and labels the limit steps", async () => {
    await mount(null);
    expect(dlg().textContent).toContain(tw("run.budget"));
    expect(dlg().textContent).toContain(tw("run.turns"));
    await check(radio("codex"));
    expect(dlg().textContent).not.toContain(tw("run.budget"));
    expect(dlg().textContent).toContain(tw("run.steps"));
  });

  it("a valid save emits the draft, with an empty limit as an empty string", async () => {
    const { saved } = await mount(null);
    await type(nameInput(), "  Tidy up ");
    await type(prompt(), "Tidy {branch}");
    save().click();
    await flush();
    expect(saved).toEqual([
      { name: "Tidy up", instruction: "Tidy {branch}", agent: "claude", level: "write", maxTurns: "", maxBudgetUsd: "", startWithoutAsking: false },
    ]);
  });

  it("shows the variables hint", async () => {
    await mount(null);
    expect(dlg().textContent).toContain(tw("action.variablesHint"));
  });

  it("Cancel emits cancel", async () => {
    const { cancelled } = await mount(null);
    dlg().querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
    expect(cancelled()).toBe(1);
  });

  it("has no pill-shaped button", () => {
    const src = source;
    expect(src).not.toContain("--radius-pill");
    expect(src).not.toMatch(/border-radius:\s*9999/);
  });
});
