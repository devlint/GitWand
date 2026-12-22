// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";

const recheck = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../composables/useRepoAdmission", () => ({ useRepoAdmission: () => ({ recheck }) }));
import RepoNotOpened from "../RepoNotOpened.vue";
import RepoNotOpenedRow from "../../workspace/RepoNotOpenedRow.vue";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
  recheck.mockClear();
});

function mount(component: typeof RepoNotOpened | typeof RepoNotOpenedRow, props: Record<string, unknown>) {
  const onOpen = vi.fn();
  app = createApp({ render: () => h(component as never, { ...props, onOpen }) });
  app.directive("tooltip", {});
  const host = document.body.appendChild(document.createElement("div"));
  app.mount(host);
  return { host, onOpen };
}

describe.each([
  ["classic tab", RepoNotOpened, { path: "/code/app" }],
  ["workspace row", RepoNotOpenedRow, { path: "/code/app", name: "app" }],
] as const)("%s", (_n, component, props) => {
  it("not-opened: the sentence, the path and Open", () => {
    const { host, onOpen } = mount(component, { ...props, state: "not-opened" });
    expect(host.textContent).toContain("GitWand has not been given this folder on this machine.");
    expect(host.textContent).toContain("/code/app");
    const button = host.querySelector("button")!;
    expect(button.textContent!.trim()).toBe("Open…");
    button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", "This folder is not there any more, or its disk is not connected."],
    ["not-a-repository", t("repoAccess.notARepository")],
  ])("%s: its own sentence, no button", (state, line) => {
    const { host } = mount(component, { ...props, state });
    expect(host.textContent).toContain(line);
    expect(host.textContent).toContain("/code/app");
    expect(host.querySelector("button")).toBeNull();
  });
});

it("the row's button names its repository", () => {
  const { host } = mount(RepoNotOpenedRow, { path: "/code/app", name: "app", state: "not-opened" });
  expect(host.querySelector("button")!.getAttribute("aria-label")).toBe(tw("access.openNamed", "app"));
});

it("the classic tab looks again when the window comes back (a disk plugged in)", () => {
  mount(RepoNotOpened, { path: "/code/app", state: "missing" });
  window.dispatchEvent(new Event("focus"));
  expect(recheck).toHaveBeenCalledWith(["/code/app"]);
});

it("over a repository kept on screen, it is the same sentence and button", () => {
  const { host, onOpen } = mount(RepoNotOpened, { path: "/code/app", state: "not-opened", notice: true });
  expect(host.querySelector(".repo-blocked--notice")!.textContent).toContain(t("repoAccess.notOpened"));
  host.querySelector("button")!.click();
  expect(onOpen).toHaveBeenCalledTimes(1);
});
