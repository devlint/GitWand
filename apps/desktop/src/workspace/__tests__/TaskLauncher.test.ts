// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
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
async function mountLauncher(over: Partial<Task> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  launches.length = 0;
  runs.length = 0;
  actions.length = 0;
  helps.length = 0;
  const task = { path: "/repo/wt", repoPath: "/repo", branch: "feat", isMain: false, ...over } as unknown as Task;
  app = createApp({
    render: () => h(TaskLauncher, { task, onLaunch: (...a: unknown[]) => launches.push(a), onRun: () => runs.push(1), onAction: () => actions.push(1), onHelp: (...a: unknown[]) => helps.push(a) }),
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
  it("an empty state with the session icon, the sentence and the path", async () => {
    await mountLauncher();
    const root = host.querySelector(".ws-empty.ws-launcher")!;
    expect(root).not.toBeNull();
    expect(root.querySelector(".ws-empty__icon svg")).not.toBeNull();
    expect(root.querySelector(".ws-empty__line")!.textContent).toBe(tw("launcherTitle"));
    const hint = root.querySelector<HTMLElement>(".ws-launcher__hint")!;
    expect(hint.textContent).toBe(tw("launcherHint", "/repo/wt"));
    expect(hint.getAttribute("title")).toBe("/repo/wt");
  });

  it("exactly one primary, Start a shell; the agents are secondary with their icons", async () => {
    await mountLauncher();
    const shell = host.querySelector('[data-launch="shell"]')!;
    expect(shell.classList.contains("ws-btn--primary")).toBe(true);
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    for (const a of ["claude", "codex", "opencode", "antigravity", "vibe"]) {
      const b = host.querySelector(`[data-launch="${a}"]`)!;
      expect(b.classList.contains("ws-btn--secondary")).toBe(true);
      expect(b.querySelector("svg, img")).not.toBeNull(); // antigravity is an <img>
    }
    expect(host.querySelectorAll(".btn--primary, .btn--secondary")).toHaveLength(0);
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
  it("a secondary button, after the agents, emits run", async () => {
    await mountLauncher();
    const b = host.querySelector<HTMLElement>('[data-launch="run"]')!;
    expect(b.textContent!.trim()).toBe(tw("run.menuItem"));
    expect(b.classList.contains("ws-btn--secondary")).toBe(true);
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
});

describe("TaskLauncher Run an Action", () => {
  it("a secondary button after the run button emits action", async () => {
    await mountLauncher();
    const b = host.querySelector<HTMLElement>('[data-launch="action"]')!;
    expect(b.textContent!.trim()).toBe(tw("action.menuItem"));
    expect(b.classList.contains("ws-btn--secondary")).toBe(true);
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
  it("uses no --color- token and keeps only the height on .ws-launcher", () => {
    expect(css).not.toContain("--color-");
    const body = ruleBodies(css, ".ws-launcher");
    expect(body).toContain("height: 100%");
    for (const d of ["gap", "padding", "align-items", "display"]) expect(body).not.toContain(d + ":");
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
