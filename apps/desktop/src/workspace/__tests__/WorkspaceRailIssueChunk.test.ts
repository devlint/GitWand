// @vitest-environment jsdom
/**
 * The issue form in the rail's pane before its lazy chunk has loaded: ✕ (or
 * the tile) closes the form, which cannot hold a draft yet, instead of popping
 * it as a blank modal. A file of its own: a loaded chunk stays cached for the
 * rest of a file, so only a file's first load can be held.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => {
  let release!: () => void;
  const chunk = new Promise<void>((r) => (release = r));
  return {
    form: null as null | import("../../composables/useCreateIssue").CreateIssueApi,
    chunk,
    release: () => release(),
  };
});

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    ghIssueAvailable: vi.fn(async () => true),
    ghIssueTargets: vi.fn(async () => ({ targets: [], defaultRepo: null })),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
// The real composable, its instance recorded.
vi.mock("../../composables/useCreateIssue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../composables/useCreateIssue")>();
  return { ...real, useCreateIssue: (deps: Parameters<typeof real.useCreateIssue>[0]) => (fake.form = real.useCreateIssue(deps)) };
});
// The form's chunk, held until the test releases it.
vi.mock("../../components/CreateIssueModal.vue", async () => {
  const { defineAsyncComponent, defineComponent, h } = await import("vue");
  const BaseModal = (await import("../../components/BaseModal.vue")).default;
  const Form = defineComponent({
    setup(_, { expose }) {
      expose({ cancel: vi.fn() });
      return () => h(BaseModal, { title: "New issue" }, { default: () => h("input", { class: "issue-title" }) });
    },
  });
  return { __esModule: true, default: defineAsyncComponent(() => fake.chunk.then(() => Form)) };
});

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { __resetPaneViewsForTests, paneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { ghIssueAvailable, ghIssueTargets } from "../../utils/backend";

useShellHarness();
beforeEach(() => {
  fake.form = null;
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.mocked(ghIssueAvailable).mockImplementation(async () => true);
  vi.mocked(ghIssueTargets).mockImplementation(async () => ({ targets: [], defaultRepo: null }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const tile = (k: string) => container.querySelector<HTMLButtonElement>(`.ws-body__rail [data-rail="${k}"]`)!;

describe("WorkspaceShell — the issue form's chunk still loading", () => {
  it("✕ closes the form: no blank modal", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(tile("issue")).not.toBeNull(), { timeout: 3000 });
    tile("issue").click();
    await settle();
    const pane = container.querySelector<HTMLElement>('.ws-rail-window[data-window="issue"]');
    expect(pane).not.toBeNull();
    expect(pane!.querySelector(".issue-title")).toBeNull(); // the chunk is held
    expect(fake.form!.isOpen.value).toBe(true);
    pane!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!.click();
    await settle();
    expect(fake.form!.isOpen.value).toBe(false);
    expect(paneView(X)).toBeNull();
    expect(container.querySelector(".ws-rail-window")).toBeNull();
    expect(document.querySelector(".base-modal-overlay")).toBeNull();
    fake.release();
    await settle();
    expect(document.querySelector(".base-modal-overlay")).toBeNull();
  });
});
