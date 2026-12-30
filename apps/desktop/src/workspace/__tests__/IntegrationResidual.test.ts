// @vitest-environment jsdom
/**
 * IntegrationResidual — the conflicts an update left: the list, the merge editor
 * (lazy: an async stub stands in for it), Finish and Abort. Props in, events out:
 * no backend is reached.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import type { ConflictFile } from "../../composables/useGitWand";

/** What the stub was last rendered with, and a way to fire its events. */
const editor = vi.hoisted(() => ({
  file: null as { path: string } | null,
  cwd: null as string | null,
  memoryOffer: undefined as boolean | undefined,
  editing: null as { value: boolean } | null,
  emit: null as ((event: string, ...args: unknown[]) => void) | null,
}));

vi.mock("../../components/MergeEditor.vue", async () => {
  const { defineComponent, h, ref } = await import("vue");
  return {
    // A module namespace for defineAsyncComponent, which reads `__esModule` off it.
    __esModule: true,
    default: defineComponent({
      props: { file: Object, cwd: String, memoryOffer: { type: Boolean, default: true } },
      emits: [
        "resolve", "resolveHunk", "resolveHunkCustom", "resolveFileBulk", "applyFileMemory", "automationDone",
        "resolveTreeConflict", "reconstructConflict", "keepWorkingTree", "openExternally",
      ],
      setup(p, { emit, expose }) {
        const editing = ref(false);
        editor.editing = editing;
        expose({ editing });
        return () => {
          editor.file = p.file as { path: string };
          editor.cwd = p.cwd ?? null;
          editor.memoryOffer = p.memoryOffer;
          editor.emit = emit as (event: string, ...args: unknown[]) => void;
          return h("div", { class: "stub-merge-editor", "data-path": (p.file as { path: string }).path });
        };
      },
    }),
  };
});

import IntegrationResidual from "../IntegrationResidual.vue";
import { tw, twCount } from "../../utils/workspaceStrings";

function file(path: string, conflicts: number): ConflictFile {
  return {
    path,
    content: "",
    result: { stats: { totalConflicts: conflicts } } as unknown as ConflictFile["result"],
  };
}

let app: App | null = null;
let host: HTMLElement;
let events: Array<[string, ...unknown[]]> = [];
let props: {
  files: ConflictFile[];
  selected: string | null;
  cwd: string;
  canFinish: boolean;
  busy: boolean;
  error: string | null;
  unreadable: string | null;
  locked: boolean;
  agentRun: { reason: string | null; pending: boolean } | null;
};

const EVENTS = [
  "select", "resolveHunk", "resolveHunkCustom", "resolve", "resolveFileBulk", "applyFileMemory",
  "resolveTreeConflict", "keepWorkingTree", "reconstructConflict", "openExternally", "finish", "abort", "giveToAgent",
];

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function mount(over: Partial<typeof props> = {}) {
  events = [];
  editor.file = null;
  props = reactive({
    files: [file("a.ts", 2), file("b.ts", 1)],
    selected: null,
    cwd: "/task",
    canFinish: false,
    busy: false,
    error: null,
    unreadable: null,
    locked: false,
    agentRun: null,
    ...over,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  const listeners = Object.fromEntries(
    EVENTS.map((e) => [`on${e[0].toUpperCase()}${e.slice(1)}`, (...args: unknown[]) => void events.push([e, ...args])]),
  );
  app = createApp(defineComponent({ setup: () => () => h(IntegrationResidual, { ...props, ...listeners }) }));
  app.mount(host);
  await settle();
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

describe("IntegrationResidual", () => {
  it("lists the conflicted files with the conflicts left in each", async () => {
    await mount();
    const rows = [...host.querySelectorAll(".ir__file")];
    expect(rows.map((r) => r.querySelector(".ir__path")?.textContent)).toEqual(["a.ts", "b.ts"]);
    expect(rows[0].textContent).toContain(twCount(2, "integration.hunksLeftOne", "integration.hunksLeftOther"));
    expect(rows[1].textContent).toContain(twCount(1, "integration.hunksLeftOne", "integration.hunksLeftOther"));
  });

  it("tells the file whose conflict has an editor open, before the editor is there and after it has gone too", async () => {
    let inst: { editing: string | null } | null = null;
    await mount({ files: [] });
    app!.unmount();
    host.remove();
    const files = reactive([] as ConflictFile[]);
    host = document.body.appendChild(document.createElement("div"));
    app = createApp(defineComponent({
      setup: () => () => h(IntegrationResidual, { ...props, files: [...files], selected: "a.ts", ref: (r: unknown) => void (inst = r as typeof inst) }),
    }));
    app.mount(host);
    await settle();
    expect(inst!.editing).toBeNull();
    files.push(file("a.ts", 1));
    await settle();
    expect(inst!.editing).toBeNull();
    editor.editing!.value = true;
    expect(inst!.editing).toBe("a.ts");
    files.length = 0;
    await settle();
    expect(inst!.editing).toBeNull();
  });

  it("selects the first file when none is selected, and renders the lazy merge editor on it", async () => {
    await mount();
    expect(events).toContainEqual(["select", "a.ts"]);
    expect(q(".ir__file[aria-current='true'] .ir__path")?.textContent).toBe("a.ts");
    expect(q(".stub-merge-editor")?.dataset.path).toBe("a.ts");
    expect(editor.cwd).toBe("/task");
    // The resolution memory is out of this view: no "remember this?" after a manual choice.
    expect(editor.memoryOffer).toBe(false);
  });

  it("shows the selected file, and a click selects another", async () => {
    await mount({ selected: "b.ts" });
    expect(events.filter((e) => e[0] === "select")).toEqual([]);
    expect(q(".stub-merge-editor")?.dataset.path).toBe("b.ts");
    (host.querySelectorAll(".ir__file")[0] as HTMLButtonElement).click();
    expect(events).toContainEqual(["select", "a.ts"]);
  });

  it("Finish is enabled only when it can finish, and emits finish", async () => {
    await mount();
    const finish = button(tw("integration.finish"))!;
    expect(finish.disabled).toBe(true);
    props.canFinish = true;
    await settle();
    expect(finish.disabled).toBe(false);
    finish.click();
    expect(events).toContainEqual(["finish"]);
  });

  it("Finish disabled says why, through aria-describedby; the editor's fieldset has a legend", async () => {
    await mount();
    const finish = button(tw("integration.finish"))!;
    const hint = document.getElementById(finish.getAttribute("aria-describedby") ?? "none");
    expect(hint?.textContent).toBe(tw("integration.finishBlocked"));
    expect(q(".ir__editor legend")?.textContent).toBe(tw("integration.conflictedFiles"));
    props.canFinish = true;
    await settle();
    expect(finish.hasAttribute("aria-describedby")).toBe(false);
    expect(host.textContent).not.toContain(tw("integration.finishBlocked"));
  });

  it("Abort emits abort", async () => {
    await mount();
    button(tw("integration.abort"))!.click();
    expect(events).toContainEqual(["abort"]);
  });

  it("busy disables Finish, Abort and the file list", async () => {
    await mount({ canFinish: true, busy: true });
    expect(button(tw("integration.finish"))!.disabled).toBe(true);
    expect(button(tw("integration.abort"))!.disabled).toBe(true);
    expect((host.querySelector(".ir__file") as HTMLButtonElement).disabled).toBe(true);
    expect((q(".ir__editor") as HTMLFieldSetElement).disabled).toBe(true);
  });

  it("busy drops the editor's events", async () => {
    await mount({ busy: true });
    events = [];
    editor.emit!("resolveHunk", "a.ts", 0, "ours");
    expect(events).toEqual([]);
  });

  it("shows the error and the unreadable files in alert lines", async () => {
    await mount({ error: "Could not save a.ts: boom", unreadable: "Some conflicted files could not be read: c.bin" });
    const alerts = [...host.querySelectorAll("[role='alert']")].map((a) => a.textContent?.trim());
    expect(alerts).toEqual(["Could not save a.ts: boom", "Some conflicted files could not be read: c.bin"]);
  });

  it("with no file left: all decided when it can finish, loading otherwise", async () => {
    await mount({ files: [], canFinish: true });
    expect(host.textContent).toContain(tw("integration.allDecided"));
    expect(q(".stub-merge-editor")).toBeNull();
    props.canFinish = false;
    await settle();
    expect(host.textContent).toContain(tw("integration.loadingConflicts"));
  });

  it("re-emits the merge editor's events with their arguments", async () => {
    await mount();
    events = [];
    const entry = { id: "m" };
    const fire: Array<[string, ...unknown[]]> = [
      ["resolve", "a.ts"],
      ["resolveHunk", "a.ts", 1, "theirs"],
      ["resolveHunkCustom", "a.ts", 0, "x\n"],
      ["resolveFileBulk", "a.ts", "both"],
      ["applyFileMemory", "a.ts", entry],
      ["resolveTreeConflict", "a.ts", "delete"],
      ["keepWorkingTree", "a.ts"],
      ["reconstructConflict", "a.ts"],
      ["openExternally", "a.ts"],
    ];
    for (const [name, ...args] of fire) editor.emit!(name, ...args);
    expect(events).toEqual(fire);
  });

  it("Finish is the primary, Abort a small danger, each keeping its disabled rules", async () => {
    await mount({ canFinish: false });
    const finish = button(tw("integration.finish"))!;
    const abort = button(tw("integration.abort"))!;
    expect(finish.className).toContain("ws-btn--primary");
    expect(finish.className).toContain("ws-btn--sm");
    for (const old of ["btn--primary", "btn--ghost", "btn--sm"]) expect(`${finish.className} ${abort.className}`.split(" ")).not.toContain(old);
    expect(abort.className).toContain("ws-btn--danger");
    expect(abort.className).toContain("ws-btn--sm");
    expect(finish.disabled).toBe(true);
    expect(abort.disabled).toBe(false);
    props.canFinish = true;
    await settle();
    expect(finish.disabled).toBe(false);
    props.busy = true;
    await settle();
    expect(finish.disabled).toBe(true);
    expect(abort.disabled).toBe(true);
  });
});

describe("IntegrationResidual — the agent and the lock", () => {
  const give = () => button(tw("integration.giveToAgent"));

  it("locked: Finish and Abort disabled, the status line shown, the editor's events dropped", async () => {
    await mount({ canFinish: true, locked: true });
    expect(button(tw("integration.finish"))!.disabled).toBe(true);
    expect(button(tw("integration.abort"))!.disabled).toBe(true);
    const status = [...host.querySelectorAll("[role='status']")].map((s) => s.textContent?.trim());
    expect(status).toContain(tw("integration.residualLocked"));
    events = [];
    editor.emit!("resolve", "a.ts");
    editor.emit!("resolveHunk", "a.ts", 0, "ours");
    expect(events).toEqual([]);
    props.locked = false;
    await settle();
    expect(button(tw("integration.finish"))!.disabled).toBe(false);
    expect(host.textContent).not.toContain(tw("integration.residualLocked"));
    editor.emit!("resolve", "a.ts");
    expect(events).toEqual([["resolve", "a.ts"]]);
  });

  it("every conflict decided: no button, nothing is left to give", async () => {
    await mount({ files: [], canFinish: true, agentRun: { reason: null, pending: false } });
    expect(host.textContent).toContain(tw("integration.allDecided"));
    expect(give()).toBeUndefined();
  });

  it("conflicts still loading: no button yet", async () => {
    await mount({ files: [], canFinish: false, unreadable: null, agentRun: { reason: null, pending: false } });
    expect(host.textContent).toContain(tw("integration.loadingConflicts"));
    expect(give()).toBeUndefined();
  });

  it("conflicted files unreadable: the button stays, git still lists them for the agent", async () => {
    await mount({ files: [], canFinish: false, unreadable: "cannot read a.ts", agentRun: { reason: null, pending: false } });
    expect(give()!.disabled).toBe(false);
  });

  it("no agentRun: no button", async () => {
    await mount();
    expect(give()).toBeUndefined();
  });

  it("the button sits beside Finish, a small secondary, and emits give-to-agent", async () => {
    await mount({ agentRun: { reason: null, pending: false } });
    const b = give()!;
    expect(b.className).toContain("ws-btn--secondary");
    expect(b.className).toContain("ws-btn--sm");
    expect(b.closest(".ir__actions")).not.toBeNull();
    expect(b.disabled).toBe(false);
    b.click();
    expect(events).toContainEqual(["giveToAgent"]);
  });

  it("the button is disabled while pending, busy, locked, or with a reason (shown as its title)", async () => {
    await mount({ agentRun: { reason: null, pending: true } });
    expect(give()!.disabled).toBe(true);
    props.agentRun = { reason: null, pending: false };
    props.busy = true;
    await settle();
    expect(give()!.disabled).toBe(true);
    props.busy = false;
    await settle();
    expect(give()!.disabled).toBe(false);
    props.locked = true;
    await settle();
    expect(give()!.disabled).toBe(true);
    props.locked = false;
    props.agentRun = { reason: "Main task", pending: false };
    await settle();
    expect(give()!.disabled).toBe(true);
    expect(give()!.title).toBe("Main task");
    events = [];
    give()!.click();
    expect(events).toEqual([]);
  });
});

describe("IntegrationResidual styles", () => {
  const sfc = readFileSync(resolve(__dirname, "../IntegrationResidual.vue"), "utf8");
  const css = sfc.slice(sfc.indexOf("<style")).replace(/\/\*[\s\S]*?\*\//g, "");

  it("the current file rule is listed with its hover, after the plain hover", () => {
    const plain = css.indexOf(".ir__file:hover:not(:disabled) {");
    const state = css.indexOf('.ir__file[aria-current="true"]:hover:not(:disabled)');
    expect(plain).toBeGreaterThan(-1);
    expect(state).toBeGreaterThan(plain);
    expect(css).toMatch(/\.ir__file\[aria-current="true"\],\s*\.ir__file\[aria-current="true"\]:hover:not\(:disabled\)/);
  });

  it("has no left accent bar", () => {
    expect(css).not.toContain("inset 2px 0 0");
  });

  it("the frame uses the panel ground and the frame radius", () => {
    const body = css.match(/\.ir__body \{[^}]*\}/)![0];
    expect(body).toContain("var(--ws-panel)");
    expect(body).toContain("var(--ws-radius-frame)");
    expect(body).toContain("overflow: hidden");
    expect(body).toContain("clamp(320px, 60vh, 720px)");
  });

  it("uses no classic --color- token, no pill, no transition or animation", () => {
    expect(css).not.toContain("--color-");
    expect(css).not.toMatch(/border-radius:\s*(999|9999|50%)/);
    expect(css).not.toMatch(/transition|animation/);
  });
});
