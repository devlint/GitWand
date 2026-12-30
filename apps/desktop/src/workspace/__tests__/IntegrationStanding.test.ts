// @vitest-environment jsdom
/**
 * IntegrationStanding — "Where the branch stands": the task and target lanes,
 * drawn from the counts Integration reads. Props in, nothing out.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import IntegrationStanding from "../IntegrationStanding.vue";
import { tw, twCount } from "../../utils/workspaceStrings";

let app: App | null = null;
let host: HTMLElement;

async function mount(p: { branch: string; target: string; ahead: number; behind: number }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp(defineComponent({ setup: () => () => h(IntegrationStanding, p) }));
  app.mount(host);
  await nextTick();
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const rowTexts = () => [...host.querySelectorAll(".ist__rows li")].map((li) => li.textContent?.replace(/\s+/g, " ").trim());

describe("IntegrationStanding", () => {
  it("two lanes with the counts", async () => {
    await mount({ branch: "feat/login", target: "origin/main", ahead: 3, behind: 43 });
    const aside = host.querySelector("aside.ist")!;
    const heading = aside.querySelector(".ist__title")!;
    expect(heading.textContent).toBe(tw("integration.where.title"));
    expect(aside.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(heading.id).not.toBe("");
    expect(rowTexts()).toEqual([
      `feat/login ${twCount(3, "integration.where.aheadOne", "integration.where.aheadOther")}`,
      `origin/main ${twCount(43, "integration.where.behindOne", "integration.where.behindOther")}`,
      tw("integration.where.base"),
    ]);
    const svg = host.querySelector("svg.ist__lanes")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.querySelectorAll(".ist__lane")).toHaveLength(3);
    expect(svg.querySelectorAll(".ist__node")).toHaveLength(3);
    expect(host.querySelector(".ist__same")).toBeNull();
  });

  it("singular counts take the one form", async () => {
    await mount({ branch: "feat", target: "origin/main", ahead: 1, behind: 1 });
    expect(rowTexts()[0]).toBe(`feat ${tw("integration.where.aheadOne", 1)}`);
    expect(rowTexts()[1]).toBe(`origin/main ${tw("integration.where.behindOne", 1)}`);
  });

  it("0 ahead: no task tip, no task lane; the target and the base drawn", async () => {
    await mount({ branch: "feat", target: "origin/main", ahead: 0, behind: 7 });
    const svg = host.querySelector("svg.ist__lanes")!;
    expect(svg.querySelector(".ist__node--task")).toBeNull();
    expect(svg.querySelector(".ist__lane--task")).toBeNull();
    expect(svg.querySelector(".ist__node--target")).not.toBeNull();
    expect(svg.querySelector(".ist__lane--target:not(.ist__lane--history)")).not.toBeNull();
    expect(svg.querySelector(".ist__node--base")).not.toBeNull();
    expect(rowTexts()).toHaveLength(3);
  });

  it("0 behind: no target tip, no target segment above the base; the task and the base drawn", async () => {
    await mount({ branch: "feat", target: "origin/main", ahead: 5, behind: 0 });
    const svg = host.querySelector("svg.ist__lanes")!;
    expect(svg.querySelector(".ist__node--target")).toBeNull();
    expect(svg.querySelector(".ist__lane--target:not(.ist__lane--history)")).toBeNull();
    expect(svg.querySelector(".ist__node--task")).not.toBeNull();
    expect(svg.querySelector(".ist__lane--task")).not.toBeNull();
    expect(svg.querySelector(".ist__node--base")).not.toBeNull();
    expect(rowTexts()).toEqual([
      `feat ${twCount(5, "integration.where.aheadOne", "integration.where.aheadOther")}`,
      `origin/main ${twCount(0, "integration.where.behindOne", "integration.where.behindOther")}`,
      tw("integration.where.base"),
    ]);
  });

    it("same commit", async () => {
    await mount({ branch: "feat", target: "origin/main", ahead: 0, behind: 0 });
    expect(host.querySelector(".ist__same")!.textContent).toBe(tw("integration.where.same", "origin/main"));
    expect(host.querySelector("svg")).toBeNull();
    expect(host.querySelector(".ist__rows")).toBeNull();
  });

  it("a long branch name keeps its title", async () => {
    const long = "feature/a-very-long-branch-name-that-does-not-fit-in-the-right-column";
    await mount({ branch: long, target: "origin/release/2026-12-very-long-target", ahead: 2, behind: 5 });
    const names = [...host.querySelectorAll(".ist__name")];
    expect(names.map((n) => n.getAttribute("title"))).toEqual([long, "origin/release/2026-12-very-long-target"]);
    expect(names.map((n) => n.textContent)).toEqual([long, "origin/release/2026-12-very-long-target"]);
  });
});

describe("IntegrationStanding styles", () => {
  const sfc = readFileSync(resolve(__dirname, "../IntegrationStanding.vue"), "utf8");
  const css = sfc.slice(sfc.indexOf("<style")).replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (sel: string) => css.match(new RegExp(`${sel.replace(/[.\-]/g, (c) => `\\${c}`)} \\{[^}]*\\}`))?.[0] ?? "";

  it("the lanes: task in accent, target in muted, base hollow and idle", () => {
    expect(rule(".ist__lane--task")).toContain("stroke: var(--ws-accent)");
    expect(rule(".ist__lane--target")).toContain("stroke: var(--ws-text-muted)");
    expect(rule(".ist__node--task")).toContain("fill: var(--ws-accent)");
    expect(rule(".ist__node--target")).toContain("fill: var(--ws-text-muted)");
    const base = rule(".ist__node--base");
    expect(base).toContain("fill: var(--ws-inset)");
    expect(base).toContain("stroke: var(--ws-idle)");
    expect(base).toContain("stroke-width: 2");
  });

  it("the box sits on the inset, with the panel radius", () => {
    const box = rule(".ist");
    expect(box).toContain("background: var(--ws-inset)");
    expect(box).toContain("border-radius: var(--ws-radius-panel)");
  });

  it("the box grows to fit short names when there is room, never below 220 px", () => {
    const box = rule(".ist");
    expect(box).toContain("flex: 1 1 260px");
    expect(box).toContain("max-width: 360px");
    expect(box).toContain("min-width: 220px");
  });

  it("uses no classic --color- token, no pill, no transition or animation", () => {
    expect(css).not.toContain("--color-");
    for (const [, v] of css.matchAll(/border-radius:\s*([^;}]+)/g)) {
      expect(v).not.toMatch(/%/);
      for (const [, px] of v.matchAll(/(\d+(?:\.\d+)?)px/g)) expect(Number(px)).toBeLessThan(20);
    }
    expect(css).not.toMatch(/transition|animation/);
  });
});
