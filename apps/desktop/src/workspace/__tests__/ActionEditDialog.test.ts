// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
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

async function mount(action: PersonalRunAction | null, others: PersonalRunAction[] = [], error: string | null = null) {
  const saved: PersonalDraft[] = [];
  let cancelled = 0;
  app = createApp(
    defineComponent({
      render: () => h(ActionEditDialog, { action, others, error, onSave: (d: PersonalDraft) => saved.push(d), onCancel: () => cancelled++ }),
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

describe("ActionEditDialog: an agent this version does not know", () => {
  it("is kept, with the not-installed sentence, and a save that changes nothing else keeps it", async () => {
    const m = await mount(mine({ agent: "gemini" }));
    expect(dlg().textContent).toContain(tw("run.notInstalled", "gemini"));
    expect(dlg().querySelector<HTMLInputElement>("input[type=radio][name$='-agent']:checked")).toBeNull();
    await type(prompt(), "Tidy more");
    save().click();
    expect(m.saved[0].agent).toBe("gemini");
  });
  it("choosing a known agent replaces it and removes the sentence", async () => {
    const m = await mount(mine({ agent: "gemini" }));
    radio("vibe").dispatchEvent(new Event("change"));
    await flush();
    expect(dlg().textContent).not.toContain(tw("run.notInstalled", "gemini"));
    save().click();
    expect(m.saved[0].agent).toBe("vibe");
  });
});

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
      { name: "  Tidy up ", instruction: "Tidy {branch}", agent: "claude", level: "write", maxTurns: "", maxBudgetUsd: "", startWithoutAsking: false },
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

  it("shows the default limit and the no-budget note", async () => {
    await mount(null);
    expect(dlg().textContent).toContain(tw("action.defaultLimit", 30));
    expect(dlg().textContent).toContain(tw("action.noBudget"));
    await check(radio("codex"));
    expect(dlg().textContent).toContain(tw("run.stepsHint"));
  });

  it("refuses a marked name (zero-width joiner) and a trailing BOM, emitting nothing", async () => {
    const { saved } = await mount(null);
    await type(prompt(), "Do it");
    for (const bad of ["Ti\u200Ddy", "Tidy\uFEFF"]) {
      await type(nameInput(), bad);
      save().click();
      await flush();
      expect(dlg().textContent).toContain(tw("action.badName"));
    }
    expect(saved).toEqual([]);
  });

  it("accepts a ZWJ emoji in the instruction", async () => {
    const { saved } = await mount(null);
    await type(nameInput(), "Fam");
    await type(prompt(), "Say hi \u{1F468}\u200D\u{1F469}\u200D\u{1F467}");
    save().click();
    await flush();
    expect(saved).toHaveLength(1);
  });

  it("Codex sends an empty budget even when one was stored", async () => {
    const { saved } = await mount(mine({ agent: "claude", maxBudgetUsd: 5 }));
    await check(radio("codex"));
    save().click();
    await flush();
    expect(saved[0].maxBudgetUsd).toBe("");
  });

  it("an edit sends its stored values unchanged", async () => {
    const { saved } = await mount(mine({ maxBudgetUsd: 2.5, agent: "claude" }));
    save().click();
    await flush();
    expect(saved).toEqual([
      { name: "Tidy", instruction: "Tidy {branch}", agent: "claude", level: "read", maxTurns: 12, maxBudgetUsd: 2.5, startWithoutAsking: true },
    ]);
  });

  it("a double click saves once", async () => {
    const { saved } = await mount(null);
    await type(nameInput(), "Once");
    await type(prompt(), "Do it");
    const b = save();
    b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    b.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await flush();
    expect(saved).toHaveLength(1);
  });

  it("a partial number shows a refusal and disables Save", async () => {
    const { saved } = await mount(null);
    await type(nameInput(), "Num");
    await type(prompt(), "Do it");
    const turns = dlg().querySelector<HTMLInputElement>("input[type=number]")!;
    Object.defineProperty(turns, "validity", { value: { badInput: true }, configurable: true });
    await type(turns, "");
    expect(dlg().textContent).toContain(tw("action.badTurns"));
    expect(save().disabled).toBe(true);
    save().click();
    await flush();
    expect(saved).toEqual([]);
    Object.defineProperty(turns, "validity", { value: { badInput: false }, configurable: true });
    await type(turns, "");
    expect(save().disabled).toBe(false);
  });

  it("a half-typed dollar limit is forgotten when the field goes away and comes back", async () => {
    await mount(null);
    const budget = dlg().querySelectorAll<HTMLInputElement>("input[type=number]")[1];
    Object.defineProperty(budget, "validity", { value: { badInput: true }, configurable: true });
    await type(budget, "");
    expect(dlg().textContent).toContain(tw("action.badBudget"));
    expect(save().disabled).toBe(true);
    await check(radio("codex"));
    expect(dlg().textContent).not.toContain(tw("action.badBudget"));
    await check(radio("claude"));
    expect(dlg().textContent).not.toContain(tw("action.badBudget"));
    expect(save().disabled).toBe(false);
  });

  it("a whole dollar limit is a valid step (any cent is)", async () => {
    await mount(null);
    const budget = dlg().querySelectorAll<HTMLInputElement>("input[type=number]")[1];
    expect(budget.getAttribute("step")).toBe("0.01");
    budget.value = "3";
    expect(budget.validity.stepMismatch).toBe(false);
    budget.value = "2.37";
    expect(budget.validity.stepMismatch).toBe(false);
  });

  it("has no pill-shaped button", () => {
    const src = source;
    expect(src).not.toContain("--radius-pill");
    expect(src).not.toMatch(/border-radius:\s*9999/);
  });

  it("shows the sentence of a refused save as an alert", async () => {
    await mount(null, [], "Could not save this Action.");
    const alerts = [...dlg().querySelectorAll('[role="alert"]')].map((a) => a.textContent);
    expect(alerts).toEqual(["Could not save this Action."]);
    app?.unmount();
    document.body.innerHTML = "";
    await mount(null);
    expect(dlg().querySelector('[role="alert"]')).toBeNull();
  });

  it("when the caller refuses the same save twice, Save stays usable", async () => {
    const saved: PersonalDraft[] = [];
    const state = reactive({ refusals: 0 });
    const others: PersonalRunAction[] = [];
    app = createApp(
      defineComponent({
        render: () =>
          h(ActionEditDialog, { action: null, others, error: "Could not save this Action.", refusals: state.refusals, onSave: (d: PersonalDraft) => saved.push(d), onCancel: () => {} }),
      }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    await flush();
    await type(nameInput(), "Tidy up");
    await type(prompt(), "Do it");
    save().click();
    await flush();
    expect(saved).toHaveLength(1);
    // Same sentence, same list: only the counter says it was refused again.
    save().click();
    await flush();
    expect(saved).toHaveLength(1);
    state.refusals++;
    await flush();
    save().click();
    await flush();
    expect(saved).toHaveLength(2);
  });
});
