// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

const recheck = vi.hoisted(() => vi.fn(async () => {}));
const looking = ref(false);
vi.mock("../../composables/useRepoAdmission", () => ({ useRepoAdmission: () => ({ recheck, isLooking: () => looking.value }) }));
import RepoNotOpened from "../RepoNotOpened.vue";
import RepoNotOpenedRow from "../../workspace/RepoNotOpenedRow.vue";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
  recheck.mockClear();
  looking.value = false;
});

function mount(component: typeof RepoNotOpened | typeof RepoNotOpenedRow, props: Record<string, unknown>) {
  const onOpen = vi.fn();
  const onRetry = vi.fn();
  app = createApp({ render: () => h(component as never, { ...props, onOpen, onRetry }) });
  app.directive("tooltip", {});
  const host = document.body.appendChild(document.createElement("div"));
  app.mount(host);
  return { host, onOpen, onRetry };
}

describe.each([
  ["classic tab", RepoNotOpened, { path: "/code/app" }],
  ["workspace row", RepoNotOpenedRow, { path: "/code/app", name: "app" }],
] as const)("%s", (_n, component, props) => {
  it("not-opened: the sentence, the path and Open", () => {
    const { host, onOpen } = mount(component, { ...props, state: "not-opened" });
    expect(host.textContent).toContain("GitWand does not have access to this folder on this machine.");
    expect(host.textContent).toContain("/code/app");
    const button = host.querySelector("button")!;
    expect(button.textContent!.trim()).toBe("Open…");
    button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("refused: why, and Open for a folder the user trusts", () => {
    const { host, onOpen } = mount(component, { ...props, state: "refused" });
    expect(host.textContent).toContain(t("repoAccess.refused"));
    host.querySelector("button")!.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("unchecked: the repository around it is closed, and Open", () => {
    const { host, onOpen } = mount(component, { ...props, state: "unchecked" });
    expect(host.textContent).toContain(t("repoAccess.unchecked"));
    host.querySelector("button")!.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("busy: what it waits for, and Try again", () => {
    const { host, onRetry } = mount(component, { ...props, state: "busy" });
    expect(host.textContent).toContain(t("repoAccess.busy"));
    expect(host.querySelector("button")!.textContent!.trim()).toBe(t("repoAccess.tryAgain"));
    host.querySelector("button")!.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("not-initialized: where to initialize it, no button", () => {
    const { host } = mount(component, { ...props, state: "not-initialized" });
    expect(host.textContent).toContain("Init & Update");
    expect(host.querySelector("button")).toBeNull();
  });

  it("missing: it may have moved, so Open is there too", () => {
    const { host, onOpen } = mount(component, { ...props, state: "missing" });
    expect(host.textContent).toContain("This folder is not there any more, or its disk is not connected.");
    expect(host.textContent).toContain("/code/app");
    const button = host.querySelector("button")!;
    expect(button.textContent!.trim()).toBe("Open…");
    button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("not-a-repository: its own sentence, no button", () => {
    const { host } = mount(component, { ...props, state: "not-a-repository" });
    expect(host.textContent).toContain(t("repoAccess.notARepository"));
    expect(host.textContent).toContain("/code/app");
    expect(host.querySelector("button")).toBeNull();
  });
});

describe.each([
  ["classic tab", RepoNotOpened, { path: "/code/app" }],
  ["classic notice", RepoNotOpened, { path: "/code/app", notice: true }],
  ["workspace row", RepoNotOpenedRow, { path: "/code/app", name: "app" }],
] as const)("no-answer, %s", (_n, component, props) => {
  it("the sentence and Try again, off while the folder is being looked at", async () => {
    const { host, onOpen, onRetry } = mount(component, { ...props, state: "no-answer" });
    expect(host.textContent).toContain(t("repoAccess.noAnswer"));
    const button = host.querySelector("button")!;
    expect(button.textContent!.trim()).toBe(t("repoAccess.tryAgain"));
    button.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    looking.value = true;
    await nextTick();
    expect(button.textContent!.trim()).toBe(t("repoAccess.trying"));
    // Not `disabled`: it would lose the focus.
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"]);
    button.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

it.each(["no-answer", "busy"] as const)("the row's Try again names its repository, %s", (state) => {
  const { host } = mount(RepoNotOpenedRow, { path: "/code/app", name: "app", state });
  expect(host.querySelector("button")!.getAttribute("aria-label")).toBe(tw("access.tryAgainNamed", "app"));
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

describe("terminals still in a tab whose folder may not be used", () => {
  const props = { path: "/code/app", state: "not-opened" };

  it("one checkout: says what runs and what stops it, and shows them", async () => {
    const onTerminals = vi.fn();
    const { host } = mount(RepoNotOpened, { ...props, sessions: [{ path: "/code/app", live: true }], terminals: null, onTerminals });
    expect(host.textContent).toContain(t("repoAccess.stillRunning"));
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === t("repoAccess.showTerminals"))!;
    button.click();
    expect(onTerminals).toHaveBeenCalledWith("/code/app");
  });

  it("several: one button each, by its folder; the one on screen hides them", () => {
    const sessions = [{ path: "/code/app", live: true }, { path: "/code/app-wt", live: true }];
    const { host } = mount(RepoNotOpened, { ...props, sessions, terminals: "/code/app-wt" });
    const labels = [...host.querySelectorAll("button")].map((b) => b.textContent!.trim());
    expect(labels).toContain(t("repoAccess.showTerminalsOf", "app"));
    expect(labels).toContain(t("terminal.hide"));
  });

  it("all ended: their output can be read, and nothing is said to run; none: nothing", () => {
    const { host } = mount(RepoNotOpened, { ...props, sessions: [{ path: "/code/app", live: false }], terminals: null });
    expect(host.textContent).toContain(t("repoAccess.showTerminals"));
    expect(host.textContent).not.toContain(t("repoAccess.stillRunning"));
    app!.unmount();
    expect(mount(RepoNotOpened, props).host.textContent).not.toContain(t("repoAccess.showTerminals"));
  });
});
