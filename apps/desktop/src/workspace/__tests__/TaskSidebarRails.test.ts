// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, type App } from "vue";
import TaskSidebar from "../TaskSidebar.vue";
import { repoAvatarHue } from "../repoAvatar";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

const GROUPS = [
  { repoPath: "/a", name: "gitwant-git-tests", tasks: [], archived: [], showsArchive: false },
  { repoPath: "/b", name: "dendreo", tasks: [], archived: [], showsArchive: false },
];

function render(props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const events: unknown[][] = [];
  const on = (name: string) => (...args: unknown[]) => events.push([name, ...args]);
  app = createApp({
    render: () =>
      h(TaskSidebar, {
        groups: GROUPS,
        selected: null,
        selectedRepo: null,
        loading: [],
        summaries: {},
        waitingFirst: false,
        now: 0,
        requestCount: 0,
        activityUnread: 0,
        "onNew-task": on("new-task"),
        "onOpen-repo": on("open-repo"),
        "onToggle-waiting-first": on("toggle-waiting-first"),
        onSettings: on("settings"),
        onClassic: on("classic"),
        ...props,
      } as never),
  });
  app.directive("tooltip", {});
  app.mount(host);
  return { host, events };
}

describe("TaskSidebar rails", () => {
  it("the bell sits in the brand row, after the logo", () => {
    const { host } = render();
    const brand = host.querySelector(".ws-sidebar__brand")!;
    const logo = brand.querySelector(".header-logo")!;
    const bell = brand.querySelector(".ws-sidebar__activity")!;
    expect(logo).not.toBeNull();
    expect(bell).not.toBeNull();
    expect(logo.compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bell.textContent!.trim()).toBe("");
  });

  it("each repository head shows its avatar", () => {
    const { host } = render();
    const avatars = [...host.querySelectorAll<HTMLElement>(".ws-group__avatar")];
    expect(avatars.map((a) => a.textContent!.trim())).toEqual(["GT", "DE"]);
    const probe = (hue: string) => {
      const el = document.createElement("span");
      el.style.background = hue;
      return el.style.background;
    };
    avatars.forEach((a, i) => {
      expect(a.getAttribute("aria-hidden")).toBe("true");
      expect(a.style.background).toBe(probe(repoAvatarHue(GROUPS[i].name)));
    });
  });

  it("New task opens on the selected task's repository, else the first", () => {
    const sel = render({ selectedRepo: "/b" });
    sel.host.querySelector<HTMLButtonElement>(".ws-sidebar__newtask")!.click();
    expect(sel.events).toEqual([["new-task", "/b"]]);
    app!.unmount();
    document.body.innerHTML = "";
    const first = render({ selectedRepo: null });
    first.host.querySelector<HTMLButtonElement>(".ws-sidebar__newtask")!.click();
    expect(first.events).toEqual([["new-task", "/a"]]);
    app!.unmount();
    document.body.innerHTML = "";
    const none = render({ groups: [] });
    expect(none.host.querySelector<HTMLButtonElement>(".ws-sidebar__newtask")!.disabled).toBe(true);
  });

  it("footer tiles are named", () => {
    const { host, events } = render({ waitingFirst: true });
    const cases: [string, string, string][] = [
      ["open", "openRepo", "open-repo"],
      ["waiting", "waitingFirst", "toggle-waiting-first"],
      ["settings", "settings", "settings"],
    ];
    for (const [cls, key, event] of cases) {
      const el = host.querySelector<HTMLButtonElement>(`.ws-sidebar__${cls}`)!;
      expect(el.getAttribute("aria-label")).toBe(tw(key as never));
      el.click();
      expect(events[events.length - 1]).toEqual([event]);
    }
    expect(host.querySelector(".ws-sidebar__waiting")!.getAttribute("aria-pressed")).toBe("true");
    const other = host.querySelector<HTMLButtonElement>('[data-interface="classic"]')!;
    expect(other.getAttribute("aria-pressed")).toBe("false");
    host.querySelector<HTMLButtonElement>('[data-interface="workspace"]')!.click(); // where we are: nothing
    other.click();
    expect(events[events.length - 1]).toEqual(["classic"]);
    expect(events.filter(([e]) => e === "classic")).toHaveLength(1);
  });

  it("the New task tooltip falls back to the bare label with no repository", async () => {
    const tips: unknown[] = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () =>
        h(TaskSidebar, {
          groups: [], selected: null, selectedRepo: null, loading: [], summaries: {},
          waitingFirst: false, now: 0, requestCount: 0, activityUnread: 0,
        } as never),
    });
    app.directive("tooltip", { mounted: (_el: unknown, b: { value: unknown }) => tips.push(b.value) });
    app.mount(host);
    expect(tips).toContain(tw("sidebar.newTask"));
    expect(tips).not.toContain(tw("newTaskIn", ""));
  });

  it("the pressed waiting tile has a non-colour cue", () => {
    const on = render({ waitingFirst: true });
    expect(on.host.querySelector(".ws-sidebar__waiting .ws-sidebar__tile-check")).not.toBeNull();
    app!.unmount();
    document.body.innerHTML = "";
    const off = render({ waitingFirst: false });
    expect(off.host.querySelector(".ws-sidebar__waiting .ws-sidebar__tile-check")).toBeNull();
  });

  it("no pill radius", () => {
    const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../TaskSidebar.vue"), "utf8");
    const style = src.slice(src.indexOf("<style"));
    expect(style).not.toContain("--radius-pill");
    expect(style).not.toContain("9999px");
  });

  it("the plus glyph of New task is hidden from assistive tech", () => {
    const { host } = render();
    const btn = host.querySelector(".ws-sidebar__newtask")!;
    expect(btn.querySelector('span[aria-hidden="true"]')?.textContent).toBe("＋");
    const clone = btn.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    expect(clone.textContent).not.toContain("＋");
    expect(clone.textContent?.trim()).toBe(tw("sidebar.newTask"));
  });
});
