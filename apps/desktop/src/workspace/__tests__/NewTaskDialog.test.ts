// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import NewTaskDialog from "../NewTaskDialog.vue";
import { useNewTaskSource, type PrRow } from "../useNewTaskSource";
import { tw } from "../../utils/workspaceStrings";
import type { GitBranch } from "../../utils/backend";
import type { PullRequest } from "../../utils/backend-pr";

const br = (name: string, isRemote = false): GitBranch => ({
  name, isCurrent: false, isRemote, upstream: null, ahead: 0, behind: 0, mainCommitCount: 0, lastCommit: "", lastCommitDate: "2026-12-01T10:00:00+00:00",
});
const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest =>
  ({ number, title: `PR ${number} title`, state: "open", author: "ann", branch: `feat/${number}`, base: "main", draft: false, crossRepo: false, ...over }) as PullRequest;

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};

function mount(o: { branches?: () => Promise<GitBranch[]>; prs?: () => Promise<PullRequest[]>; provider?: string; preset?: PrRow } = {}) {
  const picker = useNewTaskSource({
    repoPath: ref("/r"),
    openIn: (_r, b) => (b === "busy" ? "Login rework" : null),
    defaultBranch: () => "main",
    loadBranches: o.branches ?? (async () => [br("main"), br("busy"), br("feature/x"), br("origin/remote-only", true)]),
    loadPrs: o.prs ?? (async () => [pr(1), pr(2, { crossRepo: true })]),
    remoteProvider: async () => ({ provider: o.provider ?? "github", url: "https://github.com/o/r" }),
  });
  // As `useNewTask.open` does: before the dialog is drawn.
  if (o.preset) picker.presetPr(o.preset);
  const created: string[] = [];
  app = createApp(
    defineComponent({
      render: () =>
        h(NewTaskDialog, {
          repoName: "r",
          baseLine: "Based on origin/main",
          busy: false,
          error: null,
          picker,
          onCreate: (n: string) => created.push(n),
          onCancel: () => {},
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  return { picker, created };
}

const dlg = () => document.querySelector<HTMLElement>(".base-modal")!;
const seg = (label: string) => [...dlg().querySelectorAll<HTMLElement>('[role="radio"].ws-newtask__seg')].find((b) => b.textContent!.trim() === label)!;
const nameInput = () => dlg().querySelector<HTMLInputElement>(".ws-newtask__input:not([placeholder])")!;
const create = () => dlg().querySelector<HTMLButtonElement>(".bm-btn--primary")!;
const rows = () => [...dlg().querySelectorAll<HTMLElement>('[role="option"]')];
const text = () => dlg().textContent!;
const rowOf = (ref: string) => rows().find((r) => r.querySelector(".ws-newtask__row-main")!.textContent === ref)!;

describe("NewTaskDialog — Start from", () => {
  it("opens on the default base with its line, nothing loaded", async () => {
    const branches = vi.fn(async () => []);
    mount({ branches });
    await flush();
    expect(seg(tw("newTaskFromDefault")).getAttribute("aria-checked")).toBe("true");
    expect(text()).toContain("Based on origin/main");
    expect(dlg().querySelector('[role="listbox"]')).toBeNull();
    expect(branches).not.toHaveBeenCalled();
  });

  it("Branch: lists branches, pre-fills the name on a remote-only branch, says where the task will be, and creates with the name", async () => {
    const { created } = mount();
    seg(tw("newTaskFromBranch")).click();
    await flush();
    expect(create().disabled).toBe(true);
    expect(rows().map((r) => r.querySelector(".ws-newtask__row-main")!.textContent)).toEqual(["busy", "feature/x", "main", "origin/remote-only"]);
    rowOf("origin/remote-only").click();
    await flush();
    expect(nameInput().value).toBe("remote-only");
    expect(text()).toContain(tw("newTaskTargetWorkRemote", "remote-only", "origin/remote-only"));
    expect(create().disabled).toBe(false);
    create().click();
    expect(created).toEqual(["remote-only"]);
  });

  it("a branch open in a task can only be a start point, naming the task", async () => {
    mount();
    seg(tw("newTaskFromBranch")).click();
    await flush();
    rowOf("busy").click();
    await flush();
    expect(text()).toContain(tw("newTaskOpenIn", "Login rework"));
    const work = dlg().querySelector<HTMLInputElement>('input[type="radio"][value="work"]')!;
    expect(work.disabled).toBe(true);
    expect(text()).toContain(tw("newTaskTargetNew", "busy"));
  });

  it("a typed name is not overwritten by a later selection", async () => {
    mount();
    seg(tw("newTaskFromBranch")).click();
    await flush();
    nameInput().value = "mine";
    nameInput().dispatchEvent(new Event("input"));
    rowOf("feature/x").click();
    await flush();
    expect(nameInput().value).toBe("mine");
  });

  it("Pull request: a fork's PR shows the badge and the sentence about pushing; the name is the title", async () => {
    mount();
    seg(tw("newTaskFromPr")).click();
    await flush();
    expect(rows()).toHaveLength(2);
    expect(rows()[1].textContent).toContain(tw("newTaskBadgeFork"));
    expect(rows()[0].textContent).not.toContain(tw("newTaskBadgeFork"));
    rows()[1].click();
    await flush();
    expect(text()).toContain(tw("newTaskForkNote"));
    expect(nameInput().value).toBe("PR 2 title");
    rows()[0].click();
    await flush();
    expect(text()).not.toContain(tw("newTaskForkNote"));
    expect(text()).toContain(tw("newTaskTargetPrSame", "feat/1"));
  });

  it("filters, and Enter in the filter selects the first match", async () => {
    mount();
    seg(tw("newTaskFromPr")).click();
    await flush();
    const filter = dlg().querySelector<HTMLInputElement>("input[placeholder]")!;
    filter.value = "#2";
    filter.dispatchEvent(new Event("input"));
    await flush();
    expect(rows()).toHaveLength(1);
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(rows()[0].getAttribute("aria-selected")).toBe("true");
  });

  it("a list failure shows the error and Retry; Default base still works", async () => {
    let fail = true;
    const { created } = mount({
      branches: async () => {
        if (fail) throw new Error("offline");
        return [br("feature/x")];
      },
    });
    seg(tw("newTaskFromBranch")).click();
    await flush();
    expect(dlg().querySelector('[role="alert"]')!.textContent).toContain("offline");
    fail = false;
    [...dlg().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === tw("newTaskRetry"))!.click();
    await flush();
    expect(rows()).toHaveLength(1);
    seg(tw("newTaskFromDefault")).click();
    await flush();
    nameInput().value = "x";
    nameInput().dispatchEvent(new Event("input"));
    await flush();
    create().click();
    expect(created).toEqual(["x"]);
  });

  it("another forge: says why there is no PR list", async () => {
    mount({ provider: "gitlab" });
    seg(tw("newTaskFromPr")).click();
    await flush();
    expect(text()).toContain(tw("newTaskPrOther"));
    expect(rows()).toHaveLength(0);
  });
});

describe("NewTaskDialog — opened on a PR", () => {
  const preset: PrRow = { number: 812, title: "Colleague fix", author: "bo", head: "", draft: false, fork: false };

  it("names the task, shows the PR selected while loading, after it and on a list error", async () => {
    let fail: (e: Error) => void = () => {};
    const { created } = mount({ preset, prs: () => new Promise((_r, reject) => (fail = reject)) });
    await flush();
    expect(nameInput().value).toBe("Colleague fix");
    const selected = () => rows().filter((r) => r.getAttribute("aria-selected") === "true").map((r) => r.querySelector(".ws-newtask__row-num")!.textContent);
    expect(selected()).toEqual(["#812"]);
    expect(text()).toContain(tw("newTaskLoadingPrs"));
    expect(text()).toContain(tw("newTaskTargetPrUnknown", 812));
    expect(rows()[0].querySelector(".ws-newtask__row-meta")!.textContent).toBe("bo");
    fail(new Error("offline"));
    await flush();
    expect(text()).toContain(tw("newTaskListFailed", "offline"));
    expect(selected()).toEqual(["#812"]);
    create().click();
    expect(created).toEqual(["Colleague fix"]);
  });

  it("a late list answer never replaces a typed name", async () => {
    let release: (v: PullRequest[]) => void = () => {};
    const { created } = mount({ preset, prs: () => new Promise((r) => (release = r)) });
    await flush();
    nameInput().value = "My own name";
    nameInput().dispatchEvent(new Event("input"));
    release([pr(812), pr(1)]);
    await flush();
    expect(nameInput().value).toBe("My own name");
    create().click();
    expect(created).toEqual(["My own name"]);
  });

  it("says a PR of unknown origin may come from a fork, with no badge, until the list tells", async () => {
    let release: (v: PullRequest[]) => void = () => {};
    mount({ preset, prs: () => new Promise((r) => (release = r)) });
    await flush();
    expect(text()).toContain(tw("newTaskForkMaybeNote"));
    expect(dlg().querySelector(".ws-newtask__tag--fork")).toBeNull();
    release([pr(812, { crossRepo: true })]);
    await flush();
    expect(text()).not.toContain(tw("newTaskForkMaybeNote"));
    expect(text()).toContain(tw("newTaskForkNote"));
  });

  it("cannot create from it where pull requests are unavailable", async () => {
    mount({ preset, provider: "gitlab" });
    await flush();
    expect(text()).toContain(tw("newTaskPrOther"));
    expect(create().disabled).toBe(true);
  });
});
