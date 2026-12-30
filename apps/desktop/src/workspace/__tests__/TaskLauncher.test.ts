// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import TaskLauncher from "../TaskLauncher.vue";
import { tw } from "../../utils/workspaceStrings";
import { ruleBodies, styleOf } from "./cssRules";
import type { Task } from "../useTasks";

let app: App | null = null;
let host: HTMLElement;
const launches: unknown[][] = [];

const runs: number[] = [];
const actions: number[] = [];
const helps: unknown[][] = [];
const newTasks: number[] = [];
async function mountLauncher(over: Partial<Task> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  launches.length = 0;
  runs.length = 0;
  actions.length = 0;
  helps.length = 0;
  newTasks.length = 0;
  const task = { path: "/repo/wt", repoPath: "/repo", branch: "feat", isMain: false, ...over } as unknown as Task;
  app = createApp({
    render: () => h(TaskLauncher, { task, onLaunch: (...a: unknown[]) => launches.push(a), onRun: () => runs.push(1), onAction: () => actions.push(1), onHelp: (...a: unknown[]) => helps.push(a), onNewTask: () => newTasks.push(1) }),
  });
  app.mount(host);
  await nextTick();
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("TaskLauncher", () => {
  it("a title, then the folder sessions start in, shortened, whole in its title", async () => {
    const path = "/private/tmp/claude-501/s/841604617050/scratchpad/qa/meet";
    await mountLauncher({ path });
    expect(host.querySelector("h2")!.textContent).toBe(tw("launcherTitle"));
    expect(host.querySelector(".ws-launcher__hint")!.textContent).toBe(tw("launcherHint", "/private/tmp/…/scratchpad/qa/meet"));
    expect(host.querySelector(".ws-launcher__path")!.getAttribute("title")).toBe(path);
  });

  it("Copy copies the whole path and says so", async () => {
    const writeText = vi.fn(async (_: string) => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      const path = "/private/tmp/claude-501/s/841604617050/scratchpad/qa/meet";
      await mountLauncher({ path });
      const status = host.querySelector('[role="status"]')!;
      expect(status.textContent).toBe("");
      host.querySelector<HTMLElement>(".ws-launcher__copy")!.click();
      await vi.waitFor(() => expect(status.textContent).toBe(tw("launcher.copied")));
      expect(writeText).toHaveBeenCalledWith(path);
      writeText.mockRejectedValueOnce(new Error("no"));
      host.querySelector<HTMLElement>(".ws-launcher__copy")!.click();
      await vi.waitFor(() => expect(status.textContent).toBe(tw("launcher.copyFailed")));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exactly one primary, Start a shell; the agents are cards with icon, name and maker", async () => {
    await mountLauncher();
    const shell = host.querySelector('[data-launch="shell"]')!;
    expect(shell.classList.contains("ws-btn--primary")).toBe(true);
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    for (const [a, maker] of [["claude", "Anthropic"], ["codex", "OpenAI"], ["opencode", "Open source"], ["antigravity", "Google"], ["vibe", "Mistral"]]) {
      const b = host.querySelector(`.ws-launcher__card[data-launch="${a}"]`)!;
      expect(b.querySelector("svg, img")).not.toBeNull(); // antigravity is an <img>
      expect(b.querySelector(".ws-launcher__sub")!.textContent).toBe(maker);
    }
  });

  it("a held Enter does not start the shell; a new press does", async () => {
    await mountLauncher();
    const shell = host.querySelector('[data-launch="shell"]')!;
    const press = (repeat: boolean) => {
      const e = new KeyboardEvent("keydown", { key: "Enter", repeat, cancelable: true });
      shell.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(press(true)).toBe(true);
    expect(press(false)).toBe(false);
  });

  it("no illustration", async () => {
    await mountLauncher();
    expect(host.querySelector(".ws-launcher__art")).toBeNull();
    expect(host.querySelector(".gw-illustration")).toBeNull();
  });

  it("launch emits", async () => {
    await mountLauncher();
    host.querySelector<HTMLElement>('[data-launch="shell"]')!.click();
    host.querySelector<HTMLElement>('[data-launch="claude"]')!.click();
    expect(launches).toEqual([[], ["claude"]]);
  });
});

describe("TaskLauncher background run", () => {
  it("a card, after the agents, emits run", async () => {
    await mountLauncher();
    const b = host.querySelector<HTMLElement>('[data-launch="run"]')!;
    expect(b.querySelector(".ws-launcher__name")!.textContent).toBe(tw("run.menuItem"));
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    const all = [...host.querySelectorAll("[data-launch]")];
    expect(all[all.length - 2]).toBe(b);
    b.click();
    expect(runs).toEqual([1]);
    expect(launches).toEqual([]);
  });

  it("not offered on the main task: the hint takes its place", async () => {
    await mountLauncher({ isMain: true });
    expect(host.querySelector('[data-launch="run"]')).toBeNull();
    expect(host.querySelector('[data-launch-hint="run"]')!.textContent).toBe(tw("run.mainTaskHint"));
  });

  it("the main task offers to create a task instead; another one does not", async () => {
    await mountLauncher({ isMain: true });
    host.querySelector<HTMLElement>(".ws-launcher__newtask")!.click();
    expect(newTasks).toEqual([1]);
    app!.unmount();
    host.remove();
    await mountLauncher();
    expect(host.querySelector(".ws-launcher__newtask")).toBeNull();
  });
});

describe("TaskLauncher Run an Action", () => {
  it("a card after the run button emits action", async () => {
    await mountLauncher();
    const b = host.querySelector<HTMLElement>('[data-launch="action"]')!;
    expect(b.querySelector(".ws-launcher__name")!.textContent).toBe(tw("action.menuItem"));
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    const all = [...host.querySelectorAll("[data-launch]")];
    expect(all[all.length - 1]).toBe(b);
    expect(all[all.length - 2]).toBe(host.querySelector('[data-launch="run"]'));
    b.click();
    expect(actions).toEqual([1]);
    expect(runs).toEqual([]);
  });

  it("not offered on the main task", async () => {
    await mountLauncher({ isMain: true });
    expect(host.querySelector('[data-launch="action"]')).toBeNull();
  });
});

describe("TaskLauncher help buttons", () => {
  it("? beside Run in background and Run an Action, named after their topic", async () => {
    await mountLauncher();
    const cases: Array<[string, string, string]> = [
      ["background-runs", "run", "Help: Run in the background"],
      ["actions", "action", "Help: Actions"],
    ];
    for (const [id, launch, label] of cases) {
      const h = host.querySelector<HTMLElement>(`[data-help="${id}"]`)!;
      expect(h.getAttribute("aria-label")).toBe(label);
      const b = host.querySelector(`[data-launch="${launch}"]`)!;
      expect(b.nextElementSibling).toBe(h);
      expect(h.parentElement!.classList.contains("ws-launcher__pair")).toBe(true);
      expect(b.parentElement).toBe(h.parentElement);
    }
  });

  it("a ? click emits help with its topic and nothing else", async () => {
    await mountLauncher();
    host.querySelector<HTMLElement>('[data-help="background-runs"]')!.click();
    expect(helps).toEqual([["background-runs"]]);
    expect(runs).toEqual([]);
    expect(actions).toEqual([]);
    expect(launches).toEqual([]);
  });

  it("no ? on the main task", async () => {
    await mountLauncher({ isMain: true });
    expect(host.querySelector("[data-help]")).toBeNull();
  });

  it("the ? is not pill-shaped", () => {
    const css = styleOf(readFileSync(resolve(__dirname, "../TaskLauncher.vue"), "utf8"));
    const body = ruleBodies(css, ".ws-launcher__help");
    expect(body).toContain("var(--ws-radius-btn)");
    expect(body).not.toContain("9999px");
    expect(body).not.toContain("50%");
  });
});

describe("TaskLauncher source rules", () => {
  const css = styleOf(readFileSync(resolve(__dirname, "../TaskLauncher.vue"), "utf8"));
  it("uses no --color- token; Enter's mark shows with the focus only", () => {
    expect(css).not.toContain("--color-");
    expect(ruleBodies(css, ".ws-launcher__enter")).toContain("display: none");
    expect(ruleBodies(css, ".ws-launcher__start:focus .ws-launcher__enter")).toContain("display: block");
  });
});

describe("WorkspaceBody empty-state rules", () => {
  const css = styleOf(readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf8"));
  it("the no-repo and loading rules use no --color- token and no gap", () => {
    expect(ruleBodies(css, ".ws-centre__loading")).not.toContain("--color-");
    expect(ruleBodies(css, ".ws-centre__loading")).toContain("var(--ws-text-muted)");
    expect(ruleBodies(css, ".ws-centre__empty")).not.toContain("--color-");
    const empty = ruleBodies(css, ".ws-centre__empty");
    for (const d of ["gap", "padding", "flex-direction"]) expect(empty).not.toContain(d + ":");
    expect(css).not.toMatch(/\.ws-centre__norepo\s*\{/);
  });
});
