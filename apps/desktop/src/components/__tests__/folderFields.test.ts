// @vitest-environment jsdom
/** The folder fields hold only what the picker gave: read-only, labelled, each with its purpose. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, nextTick, type App, type Component } from "vue";

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<object>()),
  pickFolder: vi.fn(),
  gitClone: vi.fn(async (_u: string, dest: string) => dest),
  ghFork: vi.fn(async (_u: string, parent: string) => `${parent}/r`),
  detectMonorepo: vi.fn(async () => ({ isMonorepo: true, packages: [] })),
  workspaceRead: vi.fn(),
  workspaceWrite: vi.fn(async () => {}),
  workspaceStatusAll: vi.fn(async () => []),
  workspaceFetchAll: vi.fn(async () => []),
  repoAdmissionCheck: vi.fn(),
  repoAdmitListed: vi.fn(),
}));
vi.mock("../../utils/networkGuard", () => ({ requireOnline: vi.fn(async () => true) }));

import * as backend from "../../utils/backend";
import { sessionOnlyReason } from "../../utils/sessionOnly";
import { useLogs } from "../../composables/useLogs";
import { useWorkspaceScope } from "../../composables/useWorkspaceScope";
import { t } from "../../composables/useI18n";
import CloneModal from "../CloneModal.vue";
import ForkModal from "../ForkModal.vue";
import ScopePicker from "../ScopePicker.vue";
import WorkspacePanel from "../WorkspacePanel.vue";
import { RepoNotOpenedError } from "../../utils/repoRefusal";

const pickFolder = vi.mocked(backend.pickFolder);
let app: App | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionOnlyReason.value = null;
  pickFolder.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}
async function mount(comp: Component, props: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  app = createApp(comp, props);
  app.mount(host);
  await settle();
}
const $ = <T extends HTMLElement>(sel: string) => document.body.querySelector<T>(sel)!;
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].filter((b) => b.textContent!.trim() === label).pop()!;
async function click(el: HTMLElement) {
  el.click();
  await settle();
}
async function type(sel: string, value: string) {
  $<HTMLInputElement>(sel).value = value;
  $(sel).dispatchEvent(new Event("input"));
  await settle();
}
function expectPickerOnly(sel: string) {
  const field = $<HTMLInputElement>(sel);
  expect(field.readOnly).toBe(true);
  expect(field.labels![0].textContent!.trim()).not.toBe("");
}

describe.each([
  ["CloneModal", CloneModal, "cm", "clone.cloneButton", backend.gitClone, "/code/r"],
  ["ForkModal", ForkModal, "fm", "fork.forkButton", backend.ghFork, "/code"],
] as const)("%s", (_name, comp, p, submit, run, sent) => {
  it("takes its parent folder from the picker, purpose parent, and nothing else", async () => {
    pickFolder.mockResolvedValue("/code");
    await mount(comp);
    expectPickerOnly(`#${p}-parent`);
    expect($<HTMLInputElement>(`#${p}-parent`).value).toBe("");
    await type(`#${p}-url`, "https://x.test/o/r.git");
    expect(button(t(submit)).disabled).toBe(true);
    await click($(`.${p}-browse`));
    expect(pickFolder.mock.calls).toEqual([["parent"]]);
    expect($<HTMLInputElement>(`#${p}-parent`).value).toBe("/code");
    await click(button(t(submit)));
    expect(vi.mocked(run).mock.calls[0][1]).toBe(sent);
  });

  it("shows why the picker failed, until the next pick", async () => {
    pickFolder.mockRejectedValueOnce("no window");
    await mount(comp);
    await click($(`.${p}-browse`));
    expect($(`.${p}-error`).textContent).toBe("no window");
    await click($(`.${p}-browse`)); // cancelled
    expect($(`.${p}-error`)).toBeNull();
  });
});

describe("ScopePicker", () => {
  async function custom() {
    await mount(ScopePicker, { cwd: "/r" });
    await click($(".scope-picker-trigger"));
    await click([...document.body.querySelectorAll<HTMLElement>(".scope-picker-item")].pop()!);
  }

  it("picks a sub-folder with the purpose scope, started at the repository", async () => {
    pickFolder.mockResolvedValue("/r/packages/a");
    await custom();
    expect(pickFolder.mock.calls).toEqual([["scope", "/r"]]);
    expect(useWorkspaceScope().activeScope.value).toBe("packages/a");
  });

  it("logs why the picker failed", async () => {
    pickFolder.mockRejectedValue("no window");
    await custom();
    expect(useLogs().entries.value.map((e) => e.message).join()).toContain("no window");
  });
});

describe("WorkspacePanel", () => {
  const cfg = (...paths: string[]) => ({ name: "Team", repos: paths.map((path) => ({ path, name: path.slice(1) })) });
  const report = (state: "admitted" | "not-opened" | "missing", ...paths: string[]) => paths.map((path) => ({ path, state }));
  const listed = (over: object) => ({ admitted: [], leftOut: [], noAnswer: [], remaining: 0, sessionOnly: null, ...over });

  async function openPicked() {
    pickFolder.mockResolvedValueOnce("/ws");
    await mount(WorkspacePanel);
    await click(button(t("workspace.openWorkspace")));
  }

  beforeEach(() => {
    vi.mocked(backend.workspaceRead).mockReset().mockResolvedValue(cfg("/a", "/b"));
    vi.mocked(backend.repoAdmissionCheck).mockReset().mockResolvedValue(report("admitted", "/a", "/b"));
    vi.mocked(backend.repoAdmitListed).mockReset().mockResolvedValue(listed({}));
  });

  it("opens a workspace folder with the purpose workspace-dir, and asks nothing when its repositories are opened", async () => {
    await openPicked();
    expect(pickFolder.mock.calls).toEqual([["workspace-dir"]]);
    expect(document.body.querySelectorAll(".wp-repo-item")).toHaveLength(2);
    expect(backend.repoAdmitListed).not.toHaveBeenCalled();
  });

  it("asks the backend about the repositories of the file when one is not opened, before reading their status", async () => {
    vi.mocked(backend.repoAdmissionCheck).mockResolvedValue([...report("admitted", "/a"), ...report("not-opened", "/b")]);
    vi.mocked(backend.repoAdmitListed).mockResolvedValue(listed({ admitted: ["/a", "/b"], sessionOnly: "disk full" }));
    await openPicked();
    expect(vi.mocked(backend.repoAdmitListed).mock.calls).toEqual([[{ reason: "workspace-file", dir: "/ws" }, "en"]]);
    expect(vi.mocked(backend.repoAdmitListed).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(backend.workspaceStatusAll).mock.invocationCallOrder[0],
    );
    expect(sessionOnlyReason.value).toBe("disk full");
  });

  it("asks again for those the question had no room for, and stops at a refusal", async () => {
    vi.mocked(backend.repoAdmissionCheck).mockResolvedValue(report("not-opened", "/a", "/b"));
    vi.mocked(backend.repoAdmitListed)
      .mockResolvedValueOnce(listed({ admitted: ["/a"], remaining: 1 }))
      .mockResolvedValueOnce(listed({ admitted: ["/a"], remaining: 1 }));
    await openPicked();
    expect(backend.repoAdmitListed).toHaveBeenCalledTimes(2);
    expect(document.body.querySelectorAll(".wp-repo-item")).toHaveLength(2);
  });

  it("a repository that is gone is no reason to ask", async () => {
    vi.mocked(backend.repoAdmissionCheck).mockResolvedValue([...report("admitted", "/a"), ...report("missing", "/b")]);
    await openPicked();
    expect(backend.repoAdmitListed).not.toHaveBeenCalled();
  });

  it("remembers no folder between sessions: a stored one is not read, an opened one is not stored", async () => {
    localStorage.setItem("gitwand-workspace-dir", "/old");
    await mount(WorkspacePanel);
    expect(backend.workspaceRead).not.toHaveBeenCalled();
    app!.unmount();
    localStorage.clear();
    await openPicked();
    expect(localStorage.getItem("gitwand-workspace-dir")).toBeNull();
  });

  it("a refused workspace folder shows the error, with the button to pick again", async () => {
    vi.mocked(backend.repoAdmissionCheck).mockResolvedValue(report("not-opened", "/a", "/b"));
    vi.mocked(backend.repoAdmitListed).mockRejectedValue(new RepoNotOpenedError("/old"));
    await openPicked();
    expect($(".wp-error").textContent).toContain(`${t("repoAccess.notOpened")} /old`);
    expect($(".wp-error").textContent).not.toContain("repo-not-opened");
    expect(button(t("workspace.openWorkspace"))).toBeTruthy();
  });

  it("a repository refused in the list of states says why, and not that it is clean", async () => {
    // Worded by utils/backend.ts (refusalTransport.test.ts).
    const row = { path: "/a", branch: "", ahead: 0, behind: 0, modified: 0, error: `${t("repoAccess.notOpened")} /a` };
    vi.mocked(backend.workspaceStatusAll).mockResolvedValueOnce([row as never]);
    await openPicked();
    expect($(".wp-badge--error").title).toBe(row.error);
    expect(document.body.querySelector(".wp-badge--clean")).toBeNull();
  });

  it("one repository that cannot be fetched says so on its row only", async () => {
    const row = { path: "/a", branch: "main", ahead: 0, behind: 0, modified: 0, error: null };
    await openPicked();
    vi.mocked(backend.workspaceFetchAll).mockResolvedValueOnce([
      { ...row, error: "fatal: no route to host" },
      { ...row, path: "/b" },
    ] as never);
    await click(button(t("workspace.fetchAll")));
    const errors = [...document.body.querySelectorAll(".wp-repo-error")];
    expect(errors.map((e) => e.textContent?.trim())).toEqual(["fatal: no route to host"]);
    expect(document.body.querySelectorAll(".wp-badge--error")).toHaveLength(1);
    expect(document.body.querySelectorAll(".wp-badge--clean")).toHaveLength(1);
    expect(document.body.querySelector(".wp-error")).toBeNull();
  });

  it("creates a workspace only in a picked folder", async () => {
    await mount(WorkspacePanel);
    await click(button(t("workspace.newWorkspace")));
    expectPickerOnly("#wp-create-dir");
    await type("#wp-create-name", "Team");
    expect(button(t("workspace.create")).disabled).toBe(true);
    pickFolder.mockResolvedValueOnce("/ws");
    await click(button(t("clone.browse")));
    expect(pickFolder.mock.calls).toEqual([["workspace-dir"]]);
    await click(button(t("workspace.create")));
    expect(backend.workspaceWrite).toHaveBeenCalledWith("/ws", { name: "Team", repos: [] });
  });

  it("adds a repository only from the picker, with the purpose repo", async () => {
    await openPicked();
    pickFolder.mockClear();
    await click($(".wp-add-repo-btn"));
    expectPickerOnly("#wp-add-path");
    pickFolder.mockResolvedValueOnce("/c");
    await click(button(t("clone.browse")));
    expect(pickFolder.mock.calls).toEqual([["repo"]]);
    await click(button(t("workspace.addRepo")));
    expect(vi.mocked(backend.workspaceWrite).mock.calls[0][1].repos.map((r) => r.path)).toEqual(["/a", "/b", "/c"]);
  });
});
