// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, ref, type App, type Ref } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import HelpPane from "../HelpPane.vue";
import type { HelpTopicId } from "../helpTopics";
import { tw } from "../../utils/workspaceStrings";
import { styleOf } from "./cssRules";

let app: App | null = null;
let host: HTMLElement;
const opened: (HelpTopicId | null)[] = [];
let closed = 0;
let focused = 0;
let topic: Ref<HelpTopicId | null>;
let ask: Ref<boolean>;

async function mountPane(initial: HelpTopicId | null, focusHeading = false) {
  host = document.createElement("div");
  document.body.appendChild(host);
  opened.length = 0;
  closed = 0;
  focused = 0;
  topic = ref(initial);
  ask = ref(focusHeading);
  app = createApp({
    render: () =>
      h(HelpPane, {
        topic: topic.value,
        onOpen: (id: HelpTopicId | null) => opened.push(id),
        focusHeading: ask.value,
        onClose: () => closed++,
        onFocused: () => {
          focused++;
          ask.value = false;
        },
      }),
  });
  app.mount(host);
  await nextTick();
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const texts = (sel: string) => [...host.querySelectorAll(sel)].map((e) => e.textContent!.trim());

describe("HelpPane", () => {
  it("the list: one button per topic, in registry order, with title and blurb", async () => {
    await mountPane(null);
    const root = host.querySelector(".ws-help")!;
    expect(root.getAttribute("aria-label")).toBe(tw("rail.view.help"));
    expect(host.querySelector("h2.ws-pane-head__title")!.textContent!.trim()).toBe(tw("rail.view.help"));
    expect(host.querySelector("nav.ws-help__list")!.getAttribute("aria-label")).toBe(tw("help.topics"));
    const rows = [...host.querySelectorAll<HTMLElement>(".ws-help__topic")];
    expect(rows.map((b) => b.dataset.topic)).toEqual(["welcome", "background-runs", "actions", "bots", "guardrails"]);
    expect(rows[0].querySelector("strong")!.textContent).toBe(tw("help.welcome.title"));
    expect(rows[0].querySelector("span")!.textContent).toBe(tw("help.welcome.blurb"));
    // The name is the title alone and the blurb its description, so they are not read run together.
    for (const b of rows) {
      const name = host.querySelector(`#${b.getAttribute("aria-labelledby")}`)!;
      const desc = host.querySelector(`#${b.getAttribute("aria-describedby")}`)!;
      expect(name.tagName).toBe("STRONG");
      expect(desc.tagName).toBe("SPAN");
      expect(b.contains(name) && b.contains(desc)).toBe(true);
    }
    expect(new Set(rows.map((b) => b.getAttribute("aria-labelledby"))).size).toBe(5);
    expect(host.querySelector(".ws-help__page")).toBeNull();
  });

  it("a topic row emits open with its id", async () => {
    await mountPane(null);
    host.querySelector<HTMLElement>('.ws-help__topic[data-topic="actions"]')!.click();
    expect(opened).toEqual(["actions"]);
  });

  it("✕ emits close", async () => {
    await mountPane(null);
    const x = host.querySelector<HTMLElement>(".ws-help__close")!;
    expect(x.getAttribute("aria-label")).toBe("Close the help");
    expect(x.getAttribute("title")).toBe("Close the help");
    x.click();
    expect(closed).toBe(1);
  });

  it("a page renders every section of its topic", async () => {
    await mountPane("actions");
    expect(host.querySelector(".ws-help__list")).toBeNull();
    const page = host.querySelector<HTMLElement>("article.ws-help__page")!;
    expect(page.dataset.topic).toBe("actions");
    expect(page.querySelector("h3.ws-help__heading")!.textContent!.trim()).toBe("Actions");
    expect(page.querySelector("h3")!.getAttribute("tabindex")).toBe("-1");
    expect(texts('[data-section="example"] h4')).toEqual([tw("help.example")]);
    expect(texts('[data-section="howto"] h4')).toEqual([tw("help.howTo")]);
    expect(texts('[data-section="notes"] h4')).toEqual([tw("help.goodToKnow")]);
    expect(texts('[data-section="seealso"] h4')).toEqual([tw("help.seeAlso")]);
    expect(page.querySelectorAll('[data-section="howto"] ol li')).toHaveLength(5);
    expect(page.querySelectorAll('[data-section="notes"] ul li')).toHaveLength(5);
    expect(page.querySelector("pre.ws-help__code code")!.textContent).toBe(tw("help.actions.exampleFile"));
    const see = [...page.querySelectorAll<HTMLElement>("[data-see]")];
    expect(see.map((b) => b.dataset.see)).toEqual(["background-runs", "welcome", "bots"]);
    expect(see[0].textContent!.trim()).toBe(tw("help.runs.title"));
    // Intro paragraphs come first, before any section.
    expect(texts("article.ws-help__page > p")).toEqual([tw("help.actions.intro1"), tw("help.actions.intro2")]);
  });

  it("the Bots page lists its sections and shows the example file in a <pre>", async () => {
    await mountPane("bots");
    const page = host.querySelector<HTMLElement>("article.ws-help__page")!;
    expect(page.dataset.topic).toBe("bots");
    expect(page.querySelector("h3.ws-help__heading")!.textContent!.trim()).toBe("Bots");
    expect(page.querySelectorAll('[data-section="howto"] ol li')).toHaveLength(5);
    expect(page.querySelectorAll('[data-section="notes"] ul li')).toHaveLength(7);
    expect(page.querySelector("pre.ws-help__code code")!.textContent).toBe(tw("help.bots.exampleFile"));
    expect([...page.querySelectorAll<HTMLElement>("[data-see]")].map((b) => b.dataset.see)).toEqual(["actions", "background-runs"]);
  });

  it("a section with no keys is not rendered", async () => {
    await mountPane("welcome");
    expect(host.querySelector("pre")).toBeNull();
    expect(host.querySelector('[data-section="example"]')).not.toBeNull();
  });

  it("All topics emits open(null); a see-also emits open(id)", async () => {
    await mountPane("actions");
    const back = host.querySelector<HTMLElement>("button.ws-help__back")!;
    expect(back.textContent!.trim()).toBe(tw("help.allTopics"));
    expect(back.classList.contains("ws-btn--link")).toBe(true);
    back.click();
    host.querySelector<HTMLElement>('[data-see="welcome"]')!.click();
    expect(opened).toEqual([null, "welcome"]);
  });

  it("in-pane navigation focuses the new heading, mounting focuses nothing", async () => {
    await mountPane("welcome");
    const root = host.querySelector(".ws-help")!;
    expect(root.contains(document.activeElement)).toBe(false);
    const body = host.querySelector<HTMLElement>(".ws-help__body")!;
    body.scrollTop = 120;
    topic.value = "actions";
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector("h3.ws-help__heading"));
    expect(body.scrollTop).toBe(0);
    topic.value = null;
    await nextTick();
    await nextTick();
    // Back on the list: focus lands on the topic the reader came from.
    expect(document.activeElement).toBe(host.querySelector('.ws-help__topic[data-topic="actions"]'));
  });

  it("back on the list with no previous topic (opened on the list) focuses the first topic", async () => {
    await mountPane(null, true);
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector(".ws-help__topic"));
  });

  it("a topic set from outside (the palette, pane open) also focuses the heading", async () => {
    await mountPane("actions");
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    topic.value = "welcome";
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector("h3.ws-help__heading"));
    expect(document.activeElement!.textContent!.trim()).toBe(tw("help.welcome.title"));
    outside.remove();
  });

  it("the workspace's focus ask: honoured on mount and later, then answered by focused", async () => {
    await mountPane("actions", true);
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector("h3.ws-help__heading"));
    expect(focused).toBe(1);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    // No ask, no topic change: focus stays where it is.
    await nextTick();
    expect(document.activeElement).toBe(outside);
    ask.value = true;
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector("h3.ws-help__heading"));
    await nextTick();
    expect(focused).toBe(2);
    outside.remove();
  });

  it("the head icon is the rail view's", () => {
    const source = readFileSync(resolve(__dirname, "../HelpPane.vue"), "utf8");
    expect(source).toContain('RAIL_VIEW_ICON.help');
  });

  it("no v-html, no pill", () => {
    const source = readFileSync(resolve(__dirname, "../HelpPane.vue"), "utf8");
    expect(source).not.toContain("v-html");
    const css = styleOf(source);
    expect(css).not.toContain("9999px");
    expect(css).not.toContain("--radius-pill");
    expect(css).not.toContain("50%");
    // Sizes come from the shared scale; only 1-2 px hairlines (borders, outlines) are literal.
    const px = [...css.matchAll(/(\d+)px/g)].map((m) => Number(m[1]));
    expect(px.every((n) => n <= 2)).toBe(true);
  });
});
