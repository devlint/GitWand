// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import BotList from "../BotList.vue";
import { botFilePath, type BotEntry } from "../botCatalog";
import en from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import es from "../../locales/workspace/es";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";

function bot(file: string, over: Partial<BotEntry> = {}): BotEntry {
  return {
    file, hash: "h", text: "t", name: file.replace(/\.md$/, ""), description: null, on: "ci-failed", actionKey: "fix-ci",
    perDay: 3, action: null, actionId: "builtin:fix-ci", state: "off", level: null, error: null, runsToday: 0, blockedVariable: null, ...over,
  };
}

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function mount(over: Record<string, unknown> = {}) {
  const ev: Record<string, unknown[][]> = {};
  const rec = (n: string) => (...a: unknown[]) => void (ev[n] ??= []).push(a);
  app = createApp(
    defineComponent({
      render: () =>
        h(BotList, {
          entries: [], error: null, truncated: false, busy: false, enabled: [], created: null, ...over,
          onEnable: rec("enable"), onDisable: rec("disable"), onCreate: rec("create"),
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return ev;
}
const root = () => document.body;
const rowOf = (file: string) => root().querySelector<HTMLElement>(`[data-bot="${file}"]`)!;
const buttons = (r: HTMLElement) => [...r.querySelectorAll<HTMLButtonElement>("button")];
const btn = (r: HTMLElement, label: string) => buttons(r).find((b) => b.textContent!.trim() === label);

describe("BotList", () => {
  it("shows the section, its hint and the empty line", async () => {
    await mount();
    expect(root().querySelector("h3")!.textContent).toBe(en["bot.section"]);
    expect(root().textContent).toContain(en["bot.sectionHint"]);
    expect(root().textContent).toContain(en["bot.none"]);
  });

  it("offers Create a Bot once the list is read, whole, and says what comes next after one is made", async () => {
    const create = () => root().querySelector<HTMLButtonElement>("[data-bot-create]");
    const ev = await mount();
    create()!.click();
    expect(ev.create).toHaveLength(1);
    for (const over of [{ entries: null }, { error: "boom" }, { truncated: true }]) {
      app!.unmount();
      await mount(over);
      expect(create()).toBeNull();
    }
    app!.unmount();
    await mount({ busy: true });
    expect(create()!.disabled).toBe(true);
    app!.unmount();
    await mount({ entries: [bot("new.md")], created: "new.md" });
    expect(root().querySelector("[role=status]")!.textContent).toContain(".gitwand/bots/new.md");
  });

  it("shows a loading line, the list error and the truncation", async () => {
    await mount({ entries: null });
    expect(root().querySelector("[role=status]")!.textContent).toContain(en["bot.loading"]);
    app!.unmount();
    document.body.innerHTML = "";
    await mount({ entries: null, error: "<b>boom</b>" });
    expect(root().textContent).toContain("GitWand could not read this repository's Bots: <b>boom</b>");
    expect(root().querySelector("b")).toBeNull();
    app!.unmount();
    document.body.innerHTML = "";
    await mount({ entries: [bot("a.md")], truncated: true });
    expect(root().textContent).toContain(en["bot.listTruncated"]);
  });

  it("each state reads with its chip", async () => {
    await mount({
      entries: [
        bot("off.md"),
        bot("read.md", { state: "on", level: "read" }),
        bot("write.md", { state: "on", level: "write" }),
        bot("changed.md", { state: "changed" }),
        bot("unknown.md", { state: "unknownAction", actionKey: "nope", actionId: null }),
        bot("err.md", { state: "error", on: null, actionKey: null, error: { code: "missingOn" } }),
      ],
      enabled: ["read.md", "write.md", "changed.md"],
    });
    const chip = (f: string) => rowOf(f).querySelector(".ws-bots__chip")?.textContent;
    expect(chip("off.md")).toBe(en["bot.state.off"]);
    expect(chip("read.md")).toBe(en["bot.state.onRead"]);
    expect(chip("write.md")).toBe(en["bot.state.onWrite"]);
    expect(chip("changed.md")).toBe(en["bot.state.changed"]);
    expect(chip("unknown.md")).toBe("Names an Action that does not exist here: nope");
    expect(rowOf("err.md").textContent).toContain(en["bot.fileError.missingOn"]);
    expect(rowOf("off.md").textContent).toContain(en["bot.trigger.ciFailed"]);
    expect(rowOf("off.md").textContent).toContain(".gitwand/bots/off.md");
    // Turn on… only for off and changed.
    expect(btn(rowOf("off.md"), en["bot.enable"])).toBeDefined();
    expect(btn(rowOf("changed.md"), en["bot.enable"])).toBeDefined();
    for (const f of ["unknown.md", "err.md", "read.md"]) expect(btn(rowOf(f), en["bot.enable"])).toBeUndefined();
    // A changed Bot keeps its record: it can be turned off.
    expect(btn(rowOf("changed.md"), en["bot.disable"])).toBeDefined();
    expect(btn(rowOf("off.md"), en["bot.disable"])).toBeUndefined();
  });

  it("review-comment shows Not supported yet and no Turn on", async () => {
    await mount({ entries: [bot("rc.md", { on: "review-comment", state: "unsupported" })] });
    expect(rowOf("rc.md").textContent).toContain(en["bot.state.unsupported"]);
    expect(rowOf("rc.md").textContent).toContain(en["bot.trigger.reviewComment"]);
    expect(buttons(rowOf("rc.md"))).toHaveLength(0);
  });

  it("a Bot whose Action passes PR comments says why it is not supported, and has no Turn on", async () => {
    await mount({ entries: [bot("rev.md", { state: "unsupported", blockedVariable: "prComments" })] });
    const r = rowOf("rev.md");
    expect(r.textContent).toContain(en["bot.state.unsupported"]);
    expect(r.textContent).toContain(en["bot.unsupportedVariable"].replace("{0}", "{prComments}"));
    expect(buttons(r)).toHaveLength(0);
  });

  it("an on Bot shows its runs today, Change… and Turn off", async () => {
    await mount({ entries: [bot("on.md", { state: "on", level: "write", runsToday: 2 })], enabled: ["on.md"] });
    expect(rowOf("on.md").textContent).toContain("2 of 3 runs today");
    expect(btn(rowOf("on.md"), en["bot.change"])).toBeDefined();
    expect(btn(rowOf("on.md"), en["bot.disable"])).toBeDefined();
  });

  it("a perDay of 1 reads in the singular", async () => {
    await mount({ entries: [bot("one.md", { state: "on", level: "write", perDay: 1, runsToday: 0 })], enabled: ["one.md"] });
    expect(rowOf("one.md").textContent).toContain("0 of 1 run today");
  });

  it("clicks emit with the file; accessible names carry the Bot's name", async () => {
    const ev = await mount({
      entries: [bot("off.md", { name: "Fixer" }), bot("on.md", { state: "on", level: "read" })],
      enabled: ["on.md"],
    });
    const on = btn(rowOf("off.md"), en["bot.enable"])!;
    expect(on.getAttribute("aria-label")).toBe("Turn on Fixer");
    on.click();
    btn(rowOf("on.md"), en["bot.change"])!.click();
    btn(rowOf("on.md"), en["bot.disable"])!.click();
    expect(ev.enable).toEqual([["off.md"], ["on.md"]]);
    expect(ev.disable).toEqual([["on.md"]]);
  });

  it("busy disables every button", async () => {
    await mount({ entries: [bot("off.md"), bot("on.md", { state: "on", level: "read" })], enabled: ["on.md"], busy: true });
    for (const b of root().querySelectorAll("button")) expect(b.disabled).toBe(true);
  });

  it("names and descriptions are text", async () => {
    await mount({ entries: [bot("x.md", { name: "<img src=x onerror=alert(1)>", description: "<i>d</i>" })] });
    expect(root().querySelector("img")).toBeNull();
    expect(root().querySelector("i")).toBeNull();
    expect(rowOf("x.md").textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("the row's file path is the one the enable dialog names, in every language", async () => {
    await mount({ entries: [bot("x.md")] });
    expect(rowOf("x.md").querySelector(".ws-bots__file")!.textContent).toBe(botFilePath("x.md"));
    for (const d of [en, fr, es, ptBR, zhCN]) expect(d["bot.enableBotFile"].endsWith(botFilePath("{0}"))).toBe(true);
  });

  it("no pill-shaped button", async () => {
    await mount({ entries: [bot("off.md"), bot("on.md", { state: "on", level: "read" })], enabled: ["on.md"] });
    for (const b of root().querySelectorAll("button")) {
      expect(b.className).not.toMatch(/pill/);
      expect(b.getAttribute("style") ?? "").not.toMatch(/9999px|radius-pill/);
    }
  });
});
