// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import type { RunAgentInfo } from "../../utils/backend-runs";
import type { RunStartRequest } from "../runLaunch";
import type { Task } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

let info: RunAgentInfo | Error = { installed: true, supported: true, login: "subscription", platformRefused: false };
vi.mock("../../utils/backend-runs", () => ({
  runAgentInfo: vi.fn(async () => {
    if (info instanceof Error) throw info;
    return info;
  }),
}));

import { runAgentInfo } from "../../utils/backend-runs";
import RunLaunchForm from "../RunLaunchForm.vue";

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

async function mount() {
  const started: RunStartRequest[] = [];
  let cancelled = 0;
  app = createApp(
    defineComponent({
      render: () => h(RunLaunchForm, { task, onStart: (r: RunStartRequest) => started.push(r), onCancel: () => cancelled++ }),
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
    const budget = dlg().querySelector<HTMLInputElement>('input[type="number"][step="0.5"]')!;
    expect(budget.value).toBe("2");
    await type(prompt(), "go");
    start().click();
    expect(started[0].maxBudgetUsd).toBe(2);
  });

  it("a subscription can still set a dollar limit", async () => {
    info = { installed: true, supported: true, login: "subscription", platformRefused: false };
    const { started } = await mount();
    const box = dlg().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    box.click();
    await nextTick();
    expect(dlg().querySelector('input[step="0.5"]')).not.toBeNull();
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
    expect(dlg().querySelector('input[step="0.5"]')).toBeNull();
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
    expect(dlg().querySelector('input[step="0.5"]')).toBeNull();
    expect(dlg().querySelector('input[type="checkbox"]')).not.toBeNull();
    await type(prompt(), "go");
    start().click();
    expect(started[0]).toMatchObject({ agent: "vibe", maxBudgetUsd: null });
  });

  it("Vibe with an API key shows the key line and the dollar field", async () => {
    info = { installed: true, supported: true, login: "apiKey", platformRefused: false };
    await mount();
    await pick("vibe");
    expect(dlg().textContent).toContain(tw("run.loginVibeApiKey"));
    expect(dlg().querySelector('input[step="0.5"]')).not.toBeNull();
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
    expect(dlg().querySelector('input[step="0.5"]')).toBeNull();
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
            resumeOf: { id: "r", taskPath: "/r/wt", agent: "vibe", title: "x", level: "write", maxTurns: 9, maxBudgetUsd: 1, startedAt: 1, agentSessionId: "s", endedAt: 2, outcome: "done", turns: 1, costUsd: null, dismissed: false },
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
});
