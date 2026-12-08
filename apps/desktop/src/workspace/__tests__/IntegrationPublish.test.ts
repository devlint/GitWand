// @vitest-environment jsdom
/**
 * IntegrationPublish — step 2 of the Integration mode: where the branch stands
 * against its remote (Push), the PR line, and the form when no PR is open.
 * Props in, events out: no backend is reached.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import IntegrationPublish from "../IntegrationPublish.vue";
import type { PushStanding } from "../pushStanding";
import type { PrStanding } from "../usePrStanding";
import type { PrFormState } from "../prDraft";
import type { Refusal } from "../integrationRefusal";
import { tw } from "../../utils/workspaceStrings";

const PR_URL = "https://github.com/o/r/pull/412";

type Props = {
  push: PushStanding | null;
  dirty: boolean;
  pr: PrStanding;
  target: { ref: string; source: "default-branch" } | null;
  base: string | null;
  form: PrFormState;
  busy: string | null;
  error: string;
  notice: string;
  refusal: Refusal | null;
  aiAvailable: boolean;
  generating: boolean;
};

let app: App | null = null;
let host: HTMLElement;
let emitted: Array<[string, ...unknown[]]> = [];

async function mount(over: Partial<Props> = {}) {
  emitted = [];
  const props: Props = reactive({
    push: { kind: "up-to-date" },
    dirty: false,
    pr: { kind: "none", previous: null },
    target: { ref: "origin/main", source: "default-branch" },
    base: "main",
    form: reactive({ title: "Add x", body: "- Add x", draft: false, edited: false }),
    busy: null,
    error: "",
    notice: "",
    refusal: null,
    aiAvailable: true,
    generating: false,
    ...over,
  }) as Props;
  host = document.createElement("div");
  document.body.appendChild(host);
  const on = (name: string) => (...args: unknown[]) => emitted.push([name, ...args]);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(IntegrationPublish, {
          ...props,
          onPush: on("push"),
          onCreate: on("create"),
          onReady: on("ready"),
          onGenerate: on("generate"),
          "onShow-files": on("show-files"),
          onOpen: on("open"),
          "onUpdate:form": on("update:form"),
        }),
    }),
  );
  app.mount(host);
  await nextTick();
  return props;
}

const text = () => host.textContent ?? "";
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("IntegrationPublish", () => {
  it("unpublished shows Push", async () => {
    await mount({ push: { kind: "unpublished" } });
    expect(text()).toContain(tw("integration.pushUnpublished"));
    button(tw("integration.push"))!.click();
    expect(emitted).toEqual([["push", false]]);
  });

  it("diverged shows the sentence and no Push", async () => {
    await mount({ push: { kind: "diverged", ahead: 2, behind: 3 } });
    expect(text()).toContain(tw("integration.pushDiverged", 2, 3));
    expect(button(tw("integration.push"))).toBeUndefined();
  });

  it("an agent unknown: the refusal with Push anyway", async () => {
    await mount({ push: { kind: "ahead", ahead: 1 }, refusal: { kind: "agent-unknown" } });
    expect(text()).toContain(tw("integration.pushAgentWorking"));
    button(tw("integration.pushAnyway"))!.click();
    expect(emitted).toEqual([["push", true]]);
  });

  it("uncommitted changes are noted, pointing to Files", async () => {
    await mount({ push: { kind: "ahead", ahead: 1 }, dirty: true });
    expect(text()).toContain(tw("integration.dirtyNotPushed"));
    button(tw("integration.openFiles"))!.click();
    expect(emitted).toEqual([["show-files"]]);
  });

  it("form hidden while commits are unpushed", async () => {
    await mount({ push: { kind: "ahead", ahead: 2 } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).toContain(tw("integration.pushFirst"));
  });

  it("a target that is not a branch offers no form", async () => {
    await mount({ base: null, target: { ref: "v1.0", source: "default-branch" } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).toContain(tw("integration.targetNotBranch"));
  });

  it("the form: its fields, base shown, edits go out as patches (the prop is never written), Open the PR and Generate", async () => {
    const props = await mount();
    const form = host.querySelector("form")!;
    expect(form).not.toBeNull();
    const title = form.querySelector("input[type='text']") as HTMLInputElement;
    const body = form.querySelector("textarea") as HTMLTextAreaElement;
    expect(title.value).toBe("Add x");
    expect(body.value).toBe("- Add x");
    expect(text()).toContain(tw("integration.formBase", "main"));
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    body.value = "mine";
    body.dispatchEvent(new Event("input"));
    (form.querySelector("input[type='checkbox']") as HTMLInputElement).click();
    button(tw("integration.generate"))!.click();
    button(tw("integration.openPr"))!.click();
    expect(emitted).toEqual([["update:form", { title: "T" }], ["update:form", { body: "mine" }], ["update:form", { draft: true }], ["generate"], ["create"]]);
    expect(props.form).toEqual(expect.objectContaining({ title: "Add x", body: "- Add x", draft: false, edited: false }));
  });

  it("while Generate runs, title and body cannot be typed in", async () => {
    await mount({ generating: true });
    expect((host.querySelector("form input[type='text']") as HTMLInputElement).disabled).toBe(true);
    expect((host.querySelector("form textarea") as HTMLTextAreaElement).disabled).toBe(true);
    expect(button(tw("integration.generating"))!.disabled).toBe(true);
  });

  it("behind: the count reads singular or plural, and no Push", async () => {
    await mount({ push: { kind: "behind", behind: 1 } });
    expect(text()).toContain(tw("integration.pushBehindOne", 1));
    expect(button(tw("integration.push"))).toBeUndefined();
  });

  it("no AI provider: no Generate; busy disables Open the PR", async () => {
    await mount({ aiAvailable: false, busy: "create" });
    expect(button(tw("integration.generate"))).toBeUndefined();
    expect(button(tw("integration.creating"))!.disabled).toBe(true);
  });

  it("an open PR: its line and link, no form", async () => {
    await mount({ pr: { kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state: "open", ci: null, merge: null } });
    expect(text()).toContain(tw("integration.prOpen", 412));
    expect(host.querySelector("form")).toBeNull();
    (host.querySelector(`button[aria-label="${tw("integration.openOnForge")}"]`) as HTMLButtonElement).click();
    expect(emitted).toEqual([["open", PR_URL]]);
  });

  it("draft shows Ready for review", async () => {
    await mount({ pr: { kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state: "draft", ci: null, merge: null } });
    expect(text()).toContain(tw("integration.prDraft", 412));
    button(tw("integration.ready"))!.click();
    expect(emitted).toEqual([["ready"]]);
  });

  it("a closed PR is named and the form offers a new one", async () => {
    await mount({ pr: { kind: "pr", number: 9, url: PR_URL, base: "main", headOid: "h", state: "closed", ci: null, merge: null } });
    expect(text()).toContain(tw("integration.prClosed", 9));
    expect(host.querySelector("form")).not.toBeNull();
  });

  it("previous merged PR is named above the form", async () => {
    await mount({ pr: { kind: "none", previous: { number: 410, url: PR_URL, state: "merged" } } });
    const prev = text().indexOf(tw("integration.prevMerged", 410));
    expect(prev).toBeGreaterThanOrEqual(0);
    expect(host.querySelector("form")).not.toBeNull();
    expect(prev).toBeLessThan(text().indexOf(tw("integration.openPr")));
  });

  it("errors are alerts under the step, notices are statuses", async () => {
    await mount({ error: "rejected by hook", notice: tw("integration.stopped.upToDate") });
    expect(host.querySelector("[role='alert']")?.textContent).toContain("rejected by hook");
    expect([...host.querySelectorAll("[role='status']")].some((e) => e.textContent?.includes(tw("integration.stopped.upToDate")))).toBe(true);
  });
});
