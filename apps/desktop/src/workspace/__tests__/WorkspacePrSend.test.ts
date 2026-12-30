// @vitest-environment jsdom
/**
 * "Send to agent" in the shell (v4, slice 15): `WorkspaceBody` provides
 * `PR_SEND_KEY` to the PR view of the shown task, switches the task to Session
 * on its agent tab and pastes through that task's `TerminalSurface`. The
 * harness is `workspaceShellHarness.ts`, the module mocks `workspaceShellMocks.ts`.
 *
 * Stand-ins: `TerminalSurface.vue` (exposes `pasteText`, records the calls),
 * `usePrPaneStanding` (PR #7), `usePrPaneRepo` (a panel per open) and
 * `PrPane.vue` (injects `PR_SEND_KEY`, buttons that call `send`, shows the
 * reason and `sendError` as data attributes).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrReviewComment } from "../../utils/backend-pr";

const fakeSurface = vi.hoisted(() => ({
  calls: [] as { scope: string; tabId: number; text: string }[],
  result: true,
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../components/terminal/TerminalSurface.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { scope: { type: String, required: true } },
      setup(props, { expose }) {
        expose({
          async pasteText(tabId: number, text: string) {
            fakeSurface.calls.push({ scope: props.scope, tabId, text });
            return fakeSurface.result;
          },
        });
        return () => h("div", { class: "ts-stub" });
      },
    }),
  };
});
vi.mock("../usePrPaneStanding", async () => {
  const { shallowRef } = await import("vue");
  return {
    usePrPaneStanding() {
      const standing = shallowRef<unknown>({
        kind: "pr", number: 7, url: "u", base: "main", headOid: "h", state: "open", ci: null, merge: null,
      });
      return { standing, refresh: async () => true, stop() {} };
    },
  };
});
vi.mock("../usePrPaneRepo", async () => {
  const { ref, shallowRef } = await import("vue");
  return {
    usePrPaneRepo() {
      const panel = shallowRef<{ number: number } | null>(null);
      return {
        panel,
        error: ref<string | null>(null),
        show(path: string | null) {
          if (path === null) panel.value = null;
        },
        async open(number: number) {
          panel.value = { number };
        },
        async refresh() {},
      };
    },
  };
});
vi.mock("../PrPane.vue", async () => {
  const { defineComponent, h, inject } = await import("vue");
  const { PR_SEND_KEY } = await import("../../composables/usePrPane");
  return {
    __esModule: true,
    default: defineComponent({
      props: {
        standing: { type: Object, required: true },
        panel: { type: Object, default: null },
        error: { type: String, default: null },
        sendError: { type: String, default: null },
      },
      setup(props) {
        const send = inject(PR_SEND_KEY, null);
        return () =>
          h("section", {
            class: "prp-stub",
            "data-provided": String(!!send),
            "data-reason": send?.disabledReason.value ?? "",
            "data-error": props.sendError ?? "",
          }, [
            h("button", { class: "prp-stub__all", onClick: () => send?.send(COMMENTS(), null) }),
            h("button", { class: "prp-stub__one", onClick: () => send?.send(COMMENTS(), 2) }),
          ]);
      },
    }),
  };
});

function c(o: Partial<PrReviewComment>): PrReviewComment {
  return {
    id: 1, body: "b", author: "devlint", created_at: "2026-12-09T10:00:00Z", updated_at: "",
    path: "a.txt", line: 1, original_line: 1, side: "RIGHT", start_line: null, start_side: null,
    in_reply_to_id: null, ...o,
  } as PrReviewComment;
}
function COMMENTS(): PrReviewComment[] {
  return [
    c({ id: 1, path: "a.txt", line: 1, body: "first thread" }),
    c({ id: 2, path: "b.txt", line: 4, body: "second thread" }),
  ];
}

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { useTasks } from "../useTasks";
import { __resetPaneViewsForTests, setPaneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { modeOf, setMode } from "../useTaskMode";
import { formatReviewForAgent, sendableThreads } from "../agentReviewText";

useShellHarness();
beforeEach(() => {
  fakeSurface.calls = [];
  fakeSurface.result = true;
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const prPane = () => container.querySelector<HTMLElement>(".prp-stub");
const FAILED = "Could not paste into the agent's terminal";

/** X selected with an agent tab and a shell tab (the shell active), its PR view open, in Files mode. */
async function setup(opts: { agent?: boolean } = {}) {
  await mountShell();
  const sessions = useTerminalSessions();
  const agent = opts.agent === false ? null : await sessions.openTab(X, X, () => {}, { type: "claude" });
  const shell = await sessions.openTab(X, X, () => {}, { type: "shell" });
  sessions.setActive(X, shell.id);
  useTasks().select(X);
  setMode(X, "files");
  setPaneView(X, "pr");
  await settle();
  await vi.waitFor(() => expect(prPane()).not.toBeNull(), { timeout: 3000 });
  return { sessions, agent, shell };
}

describe("WorkspaceShell — send the PR's review comments to the task's agent", () => {
  it("send all switches to Session on the agent tab and pastes the formatted text", async () => {
    const { sessions, agent } = await setup();
    expect(prPane()!.dataset.provided).toBe("true");
    expect(prPane()!.dataset.reason).toBe("");
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__all")!.click();
    await settle();
    await vi.waitFor(() => expect(fakeSurface.calls.length).toBe(1));
    expect(modeOf(X)).toBe("session");
    expect(sessions.activeTabId(X)).toBe(agent!.id);
    expect(fakeSurface.calls[0]).toEqual({
      scope: X,
      tabId: agent!.id,
      text: formatReviewForAgent({ number: 7, branch: "task/fix", threads: sendableThreads(COMMENTS()) }),
    });
    expect(prPane()!.dataset.error).toBe("");
  });

  it("one thread pastes only that thread", async () => {
    await setup();
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__one")!.click();
    await settle();
    await vi.waitFor(() => expect(fakeSurface.calls.length).toBe(1));
    expect(fakeSurface.calls[0].text).toContain("second thread");
    expect(fakeSurface.calls[0].text).not.toContain("first thread");
    expect(fakeSurface.calls[0].text).toMatch(/^Address this review comment on PR #7 \(task\/fix\):/);
  });

  it("no live agent → reason provided, nothing pasted", async () => {
    await setup({ agent: false });
    expect(prPane()!.dataset.reason).toBe("Start an agent in this task");
    // The real button is disabled; the injected send is called anyway (the stub's button is not).
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__all")!.click();
    await settle();
    expect(fakeSurface.calls).toEqual([]);
    expect(modeOf(X)).toBe("files");
    expect(prPane()!.dataset.error).toBe(FAILED);
  });

  it("agent exited after render → nothing pasted, failure line shown", async () => {
    const { sessions, agent } = await setup();
    expect(prPane()!.dataset.reason).toBe("");
    sessions.tabsFor(X).find((t) => t.id === agent!.id)!.alive = false;
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__all")!.click();
    await settle();
    expect(fakeSurface.calls).toEqual([]);
    expect(prPane()!.dataset.error).toBe(FAILED);
    expect(prPane()!.dataset.reason).toBe("Start an agent in this task");
  });

  it("pasteText false → failure line, cleared by the next successful send", async () => {
    await setup();
    fakeSurface.result = false;
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__all")!.click();
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.error).toBe(FAILED));
    fakeSurface.result = true;
    prPane()!.querySelector<HTMLButtonElement>(".prp-stub__one")!.click();
    await settle();
    await vi.waitFor(() => expect(fakeSurface.calls.length).toBe(2));
    expect(prPane()!.dataset.error).toBe("");
  });
});
