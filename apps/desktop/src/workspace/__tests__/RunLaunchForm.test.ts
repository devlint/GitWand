// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import type { RunAgentInfo } from "../../utils/backend-runs";
import type { ActionPreset, RunStartRequest } from "../runLaunch";
import type { Task } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

let info: RunAgentInfo | Error = { installed: true, supported: true, login: "subscription", platformRefused: false };
vi.mock("../../utils/backend-runs", () => ({
  runAgentInfo: vi.fn(async () => {
    if (info instanceof Error) throw info;
    return info;
  }),
}));

let commit: "agent" | "blocked" = "agent";
let lists: { deny?: { match: "prefix" | "exact"; text: string }[] } = {};
vi.mock("../../utils/backend-guardrails", () => ({
  guardrailsGet: vi.fn(async () => ({ rules: { push: "agent", commit, ...lists }, own: false, defaults: null })),
}));

import { runAgentInfo } from "../../utils/backend-runs";
import RunLaunchForm from "../RunLaunchForm.vue";
import formSource from "../RunLaunchForm.vue?raw";
import { ruleBodies, strip, styleOf } from "./cssRules";

const task: Task = { repoPath: "/r", path: "/r/wt", branch: "task/x", head: "abc", isMain: false, isLocked: false, error: null, id: "1", name: null, owned: true, dismissedPr: null };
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

async function mount(extra: { preset?: ActionPreset | null; thirdParty?: boolean } = {}) {
  const started: RunStartRequest[] = [];
  let cancelled = 0;
  app = createApp(
    defineComponent({
      render: () => h(RunLaunchForm, { task, ...extra, onStart: (r: RunStartRequest) => started.push(r), onCancel: () => cancelled++ }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await flush();
  return { started, cancelled: () => cancelled };
}
const dlg = () => document.querySelector<HTMLElement>(".base-modal")!;
const prompt = () => dlg().querySelector<HTMLTextAreaElement>("textarea")!;
const start = () => dlg().querySelector<HTMLButtonElement>(".bm-btn--primary")!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, v: string) {
  el.value = v;
  el.dispatchEvent(new Event("input"));
  await nextTick();
}
const radio = (v: string) => dlg().querySelector<HTMLInputElement>(`input[type="radio"][value="${v}"]`)!;

describe("RunLaunchForm", () => {
  it("says the run cannot commit when the task holds commits", async () => {
    await mount();
    expect(dlg().querySelector(".ws-run__guard")).toBeNull();
    app!.unmount();
    document.body.innerHTML = "";
    commit = "blocked";
    await mount();
    commit = "agent";
    expect(dlg().querySelector(".ws-run__guard")!.textContent).toBe(tw("guard.runNoCommit"));
  });

  it("says whether the task's rules on files and commands apply to the run", async () => {
    await mount();
    expect(dlg().querySelector(".ws-run__guard-lists")).toBeNull();
    app!.unmount();
    document.body.innerHTML = "";
    lists = { deny: [{ match: "prefix", text: "gh pr" }] };
    await mount();
    lists = {};
    const line = () => dlg().querySelector(".ws-run__guard-lists")!.textContent;
    expect(line()).toBe(tw("guard.runLists"));
    radio("codex").click();
    await flush();
    expect(line()).toContain("Codex");
  });

  it("checking the agent is a muted status line, not a red alert", async () => {
    let release: (v: RunAgentInfo) => void = () => {};
    vi.mocked(runAgentInfo).mockImplementationOnce(() => new Promise<RunAgentInfo>((r) => (release = r)));
    await mount();
    await type(prompt(), "Do it");
    const line = dlg().querySelector<HTMLElement>(".ws-run__refusal")!;
    expect(line.classList.contains("ws-run__refusal--checking")).toBe(true);
    expect(line.getAttribute("role")).toBe("status");
    expect(dlg().querySelector('[role="alert"]')).toBeNull();
    release({ installed: true, supported: true, login: "subscription", platformRefused: false });
    await flush();
    expect(dlg().querySelector(".ws-run__refusal--checking")).toBeNull();
  });

  it("a subscription: Start emits write, 30 turns and no dollar limit", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const { started } = await mount();
    expect(start().disabled).toBe(true);
    expect(dlg().textContent).toContain(tw("run.noDollarLimit"));
    expect(dlg().querySelector("label[for$='-budget']")).toBeNull();
    await type(prompt(), "Fix the tests");
    expect(start().disabled).toBe(false);
    start().click();
    expect(started).toEqual([{ agent: "claude", prompt: "Fix the tests", level: "write", maxTurns: 30, maxBudgetUsd: null, resumeOf: null }]);
  });

  it("a preset with a hidden character is sent marked, the bytes a direct start sends", async () => {
    const preset: ActionPreset = {
      key: "k", prompt: "a\u200Db", agent: null, level: "read", maxTurns: null, maxBudgetUsd: null, source: "personal", name: "P", fileName: null,
    };
    const { started } = await mount({ preset });
    start().click();
    expect(started[0].prompt).toBe("a⟨U+200D⟩b");
  });

  it("a prompt over Rust's byte limit shows the prompt-too-long sentence, not the 64,000 one, and Start is off", async () => {
    const preset: ActionPreset = {
      key: "k", prompt: "汉".repeat(90_000), agent: null, level: "read", maxTurns: null, maxBudgetUsd: null, source: "personal", name: "P", fileName: null,
    };
    await mount({ preset });
    expect(dlg().textContent).toContain(tw("action.promptTooLong"));
    expect(dlg().textContent).not.toContain("64,000");
    expect(start().disabled).toBe(true);
  });

  it("Read only emits level read", async () => {
    const { started } = await mount();
    radio("read").click();
    radio("read").dispatchEvent(new Event("change"));
    await type(prompt(), "Look around");
    start().click();
    expect(started[0].level).toBe("read");
  });

  it("an API key shows the $2 field and sends it", async () => {
    info = { installed: true, supported: true, login: "apiKey", platformRefused: false };
    const { started } = await mount();
    const budget = dlg().querySelector<HTMLInputElement>('input[type="number"][step="0.01"]')!;
    expect(budget.value).toBe("2");
    await type(prompt(), "go");
    start().click();
    expect(started[0].maxBudgetUsd).toBe(2);
  });

  it("the default whole dollar limit is a valid step (any cent is)", async () => {
    info = { installed: true, supported: true, login: "apiKey", platformRefused: false };
    await mount();
    const budget = dlg().querySelector<HTMLInputElement>('input[type="number"][step="0.01"]')!;
    budget.value = "3";
    expect(budget.validity.stepMismatch).toBe(false);
    budget.value = "2.37";
    expect(budget.validity.stepMismatch).toBe(false);
  });

  it("a subscription can still set a dollar limit", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const { started } = await mount();
    const box = dlg().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    box.click();
    await nextTick();
    expect(dlg().querySelector('input[step="0.01"]')).not.toBeNull();
    await type(prompt(), "go");
    start().click();
    expect(started[0].maxBudgetUsd).toBe(2);
  });

  it("refusals: not installed, not supported, out-of-range turns", async () => {
    info = { installed: false, supported: false, login: "unknown", platformRefused: false };
    await mount();
    await type(prompt(), "go");
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.notInstalled", "Claude Code"));
    expect(start().disabled).toBe(true);
    app?.unmount();
    document.body.innerHTML = "";
    info = { installed: true, supported: false, login: "unknown", platformRefused: false };
    await mount();
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.notSupported"));
    app?.unmount();
    document.body.innerHTML = "";
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    await mount();
    await type(prompt(), "go");
    await type(dlg().querySelector<HTMLInputElement>('input[type="number"]')!, "500");
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.badTurns"));
    expect(start().disabled).toBe(true);
  });

  it("an info error falls back to the API-key shape and still allows a start", async () => {
    info = new Error("boom");
    const { started } = await mount();
    await type(prompt(), "go");
    expect(start().disabled).toBe(false);
    start().click();
    expect(started[0].maxBudgetUsd).toBe(2);
  });

  it("choosing Codex re-reads its state, hides the dollar limit and starts a Codex run", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const { started } = await mount();
    radio("codex").click();
    radio("codex").dispatchEvent(new Event("change"));
    await flush();
    expect(runAgentInfo).toHaveBeenLastCalledWith("codex");
    expect(dlg().textContent).toContain(tw("run.codexNoDollar"));
    expect(dlg().textContent).toContain(tw("run.steps"));
    expect(dlg().querySelector('input[type="checkbox"]')).toBeNull();
    expect(dlg().querySelector('input[step="0.01"]')).toBeNull();
    await type(prompt(), "go");
    start().click();
    expect(started[0]).toMatchObject({ agent: "codex", maxBudgetUsd: null });
  });

  it("Codex on Windows is shown unavailable with the reason", async () => {
    info = { installed: true, supported: true, login: "unknown", platformRefused: true };
    await mount();
    radio("codex").click();
    radio("codex").dispatchEvent(new Event("change"));
    await flush();
    await type(prompt(), "go");
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.platformRefusedCodex"));
    expect(start().disabled).toBe(true);
  });

  it("lists the four agents with their icons", async () => {
    await mount();
    for (const a of ["claude", "codex", "vibe", "opencode"]) expect(radio(a)).not.toBeNull();
    expect(dlg().querySelectorAll(".ws-run__agent svg, .ws-run__agent img").length).toBeGreaterThanOrEqual(4);
  });

  it("no workspace dictionary defines run.agentsLater any more", async () => {
    const dicts = await Promise.all(
      ["en", "fr", "es", "pt-BR", "zh-CN"].map((c) => import(`../../locales/workspace/${c}.ts`).then((m) => m.default as Record<string, string>)),
    );
    for (const d of dicts) expect(Object.keys(d)).not.toContain("run.agentsLater");
  });

  async function pick(a: string) {
    radio(a).click();
    radio(a).dispatchEvent(new Event("change"));
    await flush();
  }

  it("choosing Vibe re-reads its state and shows the account line and the Vibe hints", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const { started } = await mount();
    await pick("vibe");
    expect(runAgentInfo).toHaveBeenLastCalledWith("vibe");
    expect(dlg().textContent).toContain(tw("run.loginVibeAccount"));
    expect(dlg().textContent).toContain(tw("run.levelWriteHintVibe"));
    expect(dlg().textContent).not.toContain(tw("run.levelWriteHint"));
    expect(dlg().querySelector('input[step="0.01"]')).toBeNull();
    expect(dlg().querySelector('input[type="checkbox"]')).not.toBeNull();
    await type(prompt(), "go");
    start().click();
    expect(started[0]).toMatchObject({ agent: "vibe", maxBudgetUsd: null });
  });

  it("Vibe on its account says the Mistral account, not the Claude subscription", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    await mount();
    await pick("vibe");
    expect(dlg().textContent).toContain(tw("run.noDollarLimitVibe"));
    expect(dlg().textContent).toContain("Mistral account");
    expect(dlg().textContent).not.toContain(tw("run.noDollarLimit"));
  });

  it("Vibe with an API key shows the key line and the dollar field", async () => {
    info = { installed: true, supported: true, login: "apiKey", platformRefused: false };
    await mount();
    await pick("vibe");
    expect(dlg().textContent).toContain(tw("run.loginVibeApiKey"));
    expect(dlg().querySelector('input[step="0.01"]')).not.toBeNull();
  });

  it("Vibe with an unknown login says so", async () => {
    info = { installed: true, supported: true, login: "unknown", platformRefused: false };
    await mount();
    await pick("vibe");
    expect(dlg().textContent).toContain(tw("run.loginVibeUnknown"));
  });

  it("an old Vibe or OpenCode gets its own update sentence", async () => {
    info = { installed: true, supported: false, login: "unknown", platformRefused: false };
    await mount();
    await pick("vibe");
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.notSupportedVibe"));
    await pick("opencode");
    expect(dlg().querySelector('[role="alert"]')!.textContent).toBe(tw("run.notSupportedOpencode"));
  });

  it("choosing OpenCode hides the dollar field and sends no limit", async () => {
    info = { installed: true, supported: true, login: "unknown", platformRefused: false };
    const { started } = await mount();
    await pick("opencode");
    expect(runAgentInfo).toHaveBeenLastCalledWith("opencode");
    expect(dlg().textContent).toContain(tw("run.opencodeNoDollar"));
    expect(dlg().textContent).toContain(tw("run.loginOpencode"));
    expect(dlg().textContent).toContain(tw("run.levelWriteHintOpencode"));
    expect(dlg().querySelector('input[step="0.01"]')).toBeNull();
    expect(dlg().querySelector('input[type="checkbox"]')).toBeNull();
    await type(prompt(), "go");
    start().click();
    expect(started).toEqual([{ agent: "opencode", prompt: "go", level: "write", maxTurns: 30, maxBudgetUsd: null, resumeOf: null }]);
  });

  it("continuing a Vibe run fixes the agent", async () => {
    info = { installed: true, supported: true, login: "apiKey", platformRefused: false };
    const started: RunStartRequest[] = [];
    app = createApp(
      defineComponent({
        render: () =>
          h(RunLaunchForm, {
            task,
            resumeOf: { id: "r", taskPath: "/r/wt", agent: "vibe", title: "x", level: "write", maxTurns: 9, maxBudgetUsd: 1, startedAt: 1, agentSessionId: "s", endedAt: 2, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin: null },
            onStart: (r: RunStartRequest) => started.push(r),
          }),
      }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    await flush();
    expect(runAgentInfo).toHaveBeenLastCalledWith("vibe");
    expect(radio("vibe").checked).toBe(true);
    expect(radio("claude").disabled).toBe(true);
    await type(prompt(), "more");
    start().click();
    expect(started[0]).toMatchObject({ agent: "vibe", maxTurns: 9, maxBudgetUsd: 1 });
  });

  it("Cancel and Escape emit cancel", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const m = await mount();
    dlg().querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
    expect(m.cancelled()).toBe(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    dlg().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(m.cancelled()).toBeGreaterThanOrEqual(2);
  });

  it("Cmd+Enter in the instruction starts", async () => {
    const { started } = await mount();
    await type(prompt(), "go");
    prompt().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    expect(started).toHaveLength(1);
  });

  it("no pill-shaped button", async () => {
    await mount();
    for (const b of dlg().querySelectorAll("button")) {
      expect(b.className).not.toMatch(/pill/);
      expect(b.getAttribute("style") ?? "").not.toMatch(/9999px|radius-pill/);
    }
  });

  describe("with an Action's preset", () => {
    const P = (o: Partial<ActionPreset> = {}): ActionPreset => ({
      key: "fix-ci", prompt: "Fix the CI", agent: null, level: null, maxTurns: null, maxBudgetUsd: null, source: "repository", name: "Fix CI", fileName: "fix-ci.md", ...o,
    });
    beforeEach(() => {
      info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    });
    const footerButtons = () => [...dlg().querySelectorAll<HTMLButtonElement>(".bm-btn")];
    const byText = (s: string) => footerButtons().find((b) => b.textContent?.trim() === s);

    // The confirm button ignores clicks for a moment after it appears: move the clock past it.
    const afterGuard = () => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 1000);
    };
    afterEach(() => vi.restoreAllMocks());
    const mod = (o: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, ...o });

    it("the confirmation sentence keeps a readable width: it wraps above the buttons rather than squeeze beside them", () => {
      const css = strip(styleOf(formSource));
      // The footer is BaseModal's: it wraps only while it holds the sentence.
      expect(ruleBodies(css, ":global(.base-modal__footer:has(> .ws-run__confirm))")).toContain("flex-wrap: wrap");
      const body = ruleBodies(css, ".ws-run__confirm");
      expect(body).toContain("flex: 1 1 16rem");
      expect(body).toContain("min-width: 0");
      // .bm-btn stays untouched (AGENTS.md): no rule of this form names it.
      expect(css).not.toContain(".bm-btn");
    });

    it("the confirmation keeps its alert role", async () => {
      await mount({ preset: P() });
      start().click();
      await nextTick();
      expect(dlg().querySelector(".ws-run__confirm")!.getAttribute("role")).toBe("alert");
    });

    it("a double click on Start does not start at write; Back has the focus", async () => {
      const { started } = await mount({ preset: P() });
      start().click();
      await nextTick();
      expect(document.activeElement).toBe(byText(tw("action.back")));
      start().click();
      await nextTick();
      expect(started).toHaveLength(0);
      expect(dlg().textContent).toContain(tw("action.confirmWrite"));
      afterGuard();
      byText(tw("action.confirmWriteStart"))!.click();
      expect(started).toHaveLength(1);
    });

    it("Cmd+Enter twice, or repeated, never passes the confirmation", async () => {
      const { started } = await mount({ preset: P() });
      prompt().dispatchEvent(mod());
      await nextTick();
      prompt().dispatchEvent(mod());
      prompt().dispatchEvent(mod({ repeat: true }));
      await nextTick();
      expect(started).toHaveLength(0);
      expect(dlg().textContent).toContain(tw("action.confirmWrite"));
    });

    it("a repeated Cmd+Enter does not even open the confirmation", async () => {
      await mount({ preset: P() });
      prompt().dispatchEvent(mod({ repeat: true }));
      await nextTick();
      expect(dlg().textContent).not.toContain(tw("action.confirmWrite"));
    });

    it("after the guard, the second click of a double click does not confirm; a single click does", async () => {
      const { started } = await mount({ preset: P() });
      start().click();
      await nextTick();
      afterGuard();
      byText(tw("action.confirmWriteStart"))!.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
      await nextTick();
      expect(started).toHaveLength(0);
      byText(tw("action.confirmWriteStart"))!.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
      expect(started).toHaveLength(1);
    });

    it("swapping the preset prop on a mounted form does not drop the write confirmation", async () => {
      const live = ref<ActionPreset | null>(P());
      const started: RunStartRequest[] = [];
      app = createApp(defineComponent({ render: () => h(RunLaunchForm, { task, preset: live.value, onStart: (r: RunStartRequest) => started.push(r), onCancel: () => {} }) }));
      const host = document.createElement("div");
      document.body.appendChild(host);
      app.mount(host);
      await flush();
      for (const swapped of [null, P({ source: "personal", fileName: null })]) {
        live.value = swapped;
        await flush();
        start().click();
        await nextTick();
        expect(started).toHaveLength(0);
        expect(dlg().textContent).toContain(tw("action.confirmWrite"));
        byText(tw("action.back"))!.click();
        await nextTick();
      }
    });

    it("changing the agent while confirming asks again", async () => {
      await mount({ preset: P() });
      start().click();
      await nextTick();
      radio("vibe").click();
      radio("vibe").dispatchEvent(new Event("change"));
      await flush();
      expect(dlg().textContent).not.toContain(tw("action.confirmWrite"));
    });

    it("fills the instruction, names the Action and its file, and stays editable", async () => {
      await mount({ preset: P() });
      expect(prompt().value).toBe("Fix the CI");
      await type(prompt(), "Fix the CI, carefully");
      expect(prompt().value).toBe("Fix the CI, carefully");
      expect(dlg().textContent).toContain(tw("action.formTitle", "Fix CI"));
      expect(dlg().textContent).toContain(tw("action.fromRepo", "fix-ci.md"));
      expect(dlg().textContent).toContain(tw("action.suggestedLevel"));
    });

    it("a personal or built-in Action has its source line and no suggestion", async () => {
      await mount({ preset: P({ source: "personal", fileName: null }) });
      expect(dlg().textContent).toContain(tw("action.fromMine"));
      expect(dlg().textContent).not.toContain(tw("action.suggestedLevel"));
    });

    it("a repository write asks before starting; Back returns; confirming emits write", async () => {
      const { started } = await mount({ preset: P() });
      start().click();
      await nextTick();
      expect(started).toHaveLength(0);
      expect(dlg().textContent).toContain(tw("action.confirmWrite"));
      byText(tw("action.back"))!.click();
      await nextTick();
      expect(dlg().textContent).not.toContain(tw("action.confirmWrite"));
      start().click();
      await nextTick();
      afterGuard();
      byText(tw("action.confirmWriteStart"))!.click();
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ level: "write", prompt: "Fix the CI" });
    });

    it("switching to read removes the confirmation and Start emits at once", async () => {
      const { started } = await mount({ preset: P() });
      start().click();
      await nextTick();
      radio("read").click();
      radio("read").dispatchEvent(new Event("change"));
      await nextTick();
      expect(dlg().textContent).not.toContain(tw("action.confirmWrite"));
      start().click();
      expect(started).toHaveLength(1);
      expect(started[0].level).toBe("read");
    });

    it("Cmd+Enter at write level shows the confirmation", async () => {
      const { started } = await mount({ preset: P() });
      prompt().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
      await nextTick();
      expect(started).toHaveLength(0);
      expect(dlg().textContent).toContain(tw("action.confirmWrite"));
    });

    it("a personal preset at write level starts at once", async () => {
      const { started } = await mount({ preset: P({ source: "personal", fileName: null }) });
      start().click();
      expect(started).toHaveLength(1);
    });

    it("a preset naming Codex on a refused platform shows the refusal; Claude clears it", async () => {
      info = { installed: true, supported: true, login: "subscription", platformRefused: true };
      await mount({ preset: P({ agent: "codex" }) });
      expect(dlg().textContent).toContain(tw("run.platformRefusedCodex"));
      info = { installed: true, supported: true, login: "subscription", platformRefused: false };
      radio("claude").click();
      radio("claude").dispatchEvent(new Event("change"));
      await flush();
      expect(dlg().textContent).not.toContain(tw("run.platformRefusedCodex"));
    });

    it("a subscription login keeps the preset's dollar limit", async () => {
      const { started } = await mount({ preset: P({ source: "personal", fileName: null, maxBudgetUsd: 3 }) });
      expect(dlg().querySelector<HTMLInputElement>('input[type="number"][step="0.01"]')!.value).toBe("3");
      start().click();
      expect(started[0].maxBudgetUsd).toBe(3);
    });

    it("picking another agent keeps the preset's prompt, level and turns", async () => {
      await mount({ preset: P({ level: "read", maxTurns: 9 }) });
      radio("vibe").click();
      radio("vibe").dispatchEvent(new Event("change"));
      await flush();
      expect(prompt().value).toBe("Fix the CI");
      expect(radio("read").checked).toBe(true);
      expect(dlg().querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("9");
    });

    it("shows invisible characters in the instruction as markers", async () => {
      await mount({ preset: P({ prompt: "a\u200Bb" }) });
      expect(prompt().value).toBe("a\u27E8U+200B\u27E9b");
    });

    it("shows the third-party sentence when asked", async () => {
      await mount({ preset: P(), thirdParty: true });
      expect(dlg().textContent).toContain(tw("action.thirdParty"));
    });

    it("no pill-shaped button while confirming", async () => {
      await mount({ preset: P() });
      start().click();
      await nextTick();
      for (const b of dlg().querySelectorAll("button")) expect(b.className).not.toMatch(/pill/);
    });
  });
});
