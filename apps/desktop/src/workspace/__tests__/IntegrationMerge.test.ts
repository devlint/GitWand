// @vitest-environment jsdom
/**
 * IntegrationMerge — step 3 of the Integration mode: the PR's CI, Merge with its
 * method, or the sentence that blocks it; once merged, Archive the task.
 * Props in, events out: no backend is reached.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import IntegrationMerge from "../IntegrationMerge.vue";
import type { PrStanding } from "../usePrStanding";
import type { MergeBlock } from "../mergeBlock";
import type { MergeMethod } from "../useIntegrationActions";
import type { Refusal } from "../integrationRefusal";
import type { StepState } from "../integrationChrome";
import { tw } from "../../utils/workspaceStrings";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PR_URL = "https://github.com/o/r/pull/412";
const OPEN: PrStanding = {
  kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state: "open",
  ci: { kind: "passing", passing: 3 },
  merge: { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never,
};

type Props = {
  pr: PrStanding;
  block: MergeBlock | null;
  method: MergeMethod;
  busy: string | null;
  error: string;
  refusal: Refusal | null;
  retrying: boolean;
  agent?: { reason: string | null } | null;
  actionRun?: { reason: string | null; pending?: boolean } | null;
  agentError?: string;
  step?: StepState;
};

let app: App | null = null;
let host: HTMLElement;
let emitted: Array<[string, ...unknown[]]> = [];

async function mount(over: Partial<Props> = {}) {
  emitted = [];
  const props: Props = reactive({ pr: OPEN, block: null, method: "merge", busy: null, error: "", refusal: null, retrying: false, ...over }) as Props;
  host = document.createElement("div");
  document.body.appendChild(host);
  const on = (name: string) => (...args: unknown[]) => emitted.push([name, ...args]);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(IntegrationMerge, {
          ...props,
          onMerge: on("merge"),
          "onMerge-anyway": on("merge-anyway"),
          "onUpdate:method": on("update:method"),
          onArchive: on("archive"),
          onOpen: on("open"),
          onRetry: on("retry"),
          "onSend-ci": on("send-ci"),
          "onFix-ci-run": on("fix-ci-run"),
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
const mergeButton = () => button(tw("integration.merge"));

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("IntegrationMerge", () => {
  it("an open PR, nothing blocking: the method and Merge", async () => {
    await mount();
    const select = host.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("merge");
    select.value = "squash";
    select.dispatchEvent(new Event("change"));
    mergeButton()!.click();
    expect(emitted).toEqual([["update:method", "squash"], ["merge"]]);
  });

  it("each block shows its sentence and no Merge", async () => {
    const cases: Array<[MergeBlock, string]> = [
      [{ kind: "unpushed" }, tw("integration.block.unpushed")],
      [{ kind: "pr-ahead" }, tw("integration.block.prAhead")],
      [{ kind: "ci-failing" }, tw("integration.block.ciFailing")],
      [{ kind: "ci-running" }, tw("integration.block.ciRunning")],
      [{ kind: "conflicts" }, tw("integration.block.conflicts", "main")],
      [{ kind: "github-blocked" }, tw("integration.block.githubBlocked")],
      [{ kind: "behind-base" }, tw("integration.block.behindBase", "main")],
      [{ kind: "no-permission" }, tw("integration.block.noPermission")],
      [{ kind: "unknown" }, tw("integration.block.unknown")],
      [{ kind: "ci-unreadable" }, tw("integration.block.ciUnreadable")],
      [{ kind: "checks-starting" }, tw("integration.block.checksStarting")],
      [{ kind: "github-unstable" }, tw("integration.block.githubUnstable")],
    ];
    for (const [block, sentence] of cases) {
      await mount({ block });
      expect(text(), block.kind).toContain(sentence);
      expect(mergeButton(), block.kind).toBeUndefined();
      app!.unmount();
      app = null;
      host.remove();
    }
  });

  it("no PR, or no PR information: the header says nothing about checks (C6)", async () => {
    for (const pr of [{ kind: "none", previous: null }, { kind: "unavailable" }] as PrStanding[]) {
      await mount({ pr });
      expect(host.querySelector(".im__value")!.textContent!.trim(), pr.kind).toBe("");
      app!.unmount();
      app = null;
      host.remove();
    }
  });

  it("an agent unknown: the refusal with Merge anyway", async () => {
    await mount({ refusal: { kind: "agent-unknown" } });
    expect(text()).toContain(tw("integration.agentUnknown"));
    expect(text()).not.toContain(tw("integration.mergeAgentWorking"));
    button(tw("integration.mergeAnyway"))!.click();
    expect(emitted).toEqual([["merge-anyway"]]);
  });

  it("busy disables Merge; an error is an alert", async () => {
    await mount({ busy: "merge", error: "GitHub said no" });
    expect(button(tw("integration.merging"))!.disabled).toBe(true);
    expect(host.querySelector("[role='alert']")?.textContent).toContain("GitHub said no");
  });

  it("a draft cannot be merged: says so, no Merge", async () => {
    await mount({ pr: { ...OPEN, state: "draft" } as PrStanding });
    expect(text()).toContain(tw("integration.draftNoMerge"));
    expect(mergeButton()).toBeUndefined();
  });

  it("merged offers Archive", async () => {
    await mount({ pr: { ...OPEN, state: "merged" } as PrStanding });
    expect(text()).toContain(tw("integration.mergedInto", "main"));
    expect(mergeButton()).toBeUndefined();
    button(tw("integration.archive"))!.click();
    expect(emitted).toEqual([["archive"]]);
  });

  it("checks unreadable (D2): the header says so, not Loading, with the checks link; the body offers Retry", async () => {
    await mount({ pr: { ...OPEN, ci: null, ciUnreadable: true } as PrStanding, block: { kind: "ci-unreadable" } });
    const head = host.querySelector(".im__value")!;
    expect(head.textContent).toContain(tw("integration.ciUnreadable"));
    expect(text()).not.toContain(tw("integration.loading"));
    expect(text()).not.toContain(tw("integration.block.unknown"));
    expect(text()).toContain(tw("integration.block.ciUnreadable"));
    expect(mergeButton()).toBeUndefined();
    (head.querySelector(`button[aria-label="${tw("integration.openChecks")}"]`) as HTMLButtonElement).click();
    button(tw("integration.retry"))!.click();
    expect(emitted).toEqual([["open", `${PR_URL}/checks`], ["retry"]]);
  });

  it("github-unstable links to the checks from its sentence (I1)", async () => {
    await mount({ pr: { ...OPEN, ci: { kind: "none" } } as PrStanding, block: { kind: "github-unstable" } });
    const line = [...host.querySelectorAll(".im__line")].find((l) => l.textContent?.includes(tw("integration.block.githubUnstable")))!;
    (line.querySelector(`button[aria-label="${tw("integration.openChecks")}"]`) as HTMLButtonElement).click();
    expect(emitted).toEqual([["open", `${PR_URL}/checks`]]);
  });

  it("Retry shows it is reading: aria-disabled (it keeps the focus), its own label, a click does nothing (m3, n1)", async () => {
    await mount({ pr: { ...OPEN, ci: null, ciUnreadable: true } as PrStanding, block: { kind: "ci-unreadable" }, retrying: true });
    const b = button(tw("integration.retrying"))!;
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.disabled).toBe(false);
    expect(button(tw("integration.retry"))).toBeUndefined();
    b.click();
    expect(emitted).toEqual([]);
  });

  it("Retry failing again: the focus stays on Retry (n1)", async () => {
    const props = await mount({ pr: { ...OPEN, ci: null, ciUnreadable: true } as PrStanding, block: { kind: "ci-unreadable" } });
    const b = button(tw("integration.retry"))!;
    b.focus();
    b.click();
    props.retrying = true;
    await nextTick();
    props.pr = { ...OPEN, ci: null, ciUnreadable: true } as PrStanding;
    props.retrying = false;
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(button(tw("integration.retry")));
  });

  it("Retry leaving with the focus: the focus goes to the step's status line, not the page (m3)", async () => {
    const props = await mount({ pr: { ...OPEN, ci: null, ciUnreadable: true } as PrStanding, block: { kind: "ci-unreadable" } });
    const b = button(tw("integration.retry"))!;
    b.focus();
    b.click();
    props.retrying = true;
    await nextTick();
    props.pr = OPEN;
    props.block = null;
    props.retrying = false;
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(host.querySelector(".im__status"));
  });

  it("checks not read yet (no failure): Loading in the header", async () => {
    await mount({ pr: { ...OPEN, ci: null } as PrStanding, block: { kind: "unknown" } });
    expect(host.querySelector(".im__value")!.textContent).toContain(tw("integration.loading"));
  });

  it("the CI line links to the checks", async () => {
    await mount();
    (host.querySelector(`button[aria-label="${tw("integration.openChecks")}"]`) as HTMLButtonElement).click();
    expect(emitted).toEqual([["open", `${PR_URL}/checks`]]);
  });
});

describe("IntegrationMerge — send a failing CI to the agent", () => {
  const FAILING: PrStanding = {
    ...OPEN,
    ci: { kind: "failing", failing: 1, passing: 2, failed: [{ name: "lint", conclusion: "FAILURE", url: "https://ci/1" }] },
  } as PrStanding;
  const sendButton = () => button(tw("integration.ciSend"));

  it("failing CI with an agent: Send to agent emits send-ci, with its tooltip", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, agent: { reason: null } });
    const b = sendButton()!;
    expect(b.className).toBe("btn ws-btn--secondary ws-btn--sm");
    expect(b.disabled).toBe(false);
    expect(b.title).toBe(tw("integration.ciSendTitle"));
    b.click();
    expect(emitted).toEqual([["send-ci"]]);
  });

  it("no agent in the task: disabled, the reason as its tooltip", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, agent: { reason: "Start an agent in this task" } });
    const b = sendButton()!;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Start an agent in this task");
  });

  it("no send service (agent null), or not provided: no button", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, agent: null });
    expect(sendButton()).toBeUndefined();
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: FAILING, block: { kind: "ci-failing" } });
    expect(sendButton()).toBeUndefined();
  });

  it("passing or running CI: no button", async () => {
    await mount({ agent: { reason: null } });
    expect(sendButton()).toBeUndefined();
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: { ...OPEN, ci: { kind: "running", running: 1, passing: 0 } } as PrStanding, block: { kind: "ci-running" }, agent: { reason: null } });
    expect(sendButton()).toBeUndefined();
  });

  it("the send's failure line shows under the CI line", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, agent: { reason: null }, agentError: tw("pr.send.failed") });
    const alert = [...host.querySelectorAll("[role='alert']")].find((e) => e.textContent?.includes(tw("pr.send.failed")));
    expect(alert).toBeDefined();
    expect(host.querySelector(".im__step-head")!.contains(alert!)).toBe(false);
  });
});

describe("IntegrationMerge — the step's state", () => {
  it("standalone: open, a dot 3 with no rail line, a card", async () => {
    await mount();
    expect(host.querySelector(".im__step")!.getAttribute("data-state")).toBe("open");
    expect(host.querySelector(".im__step > .im__rail .im__dot")!.textContent).toBe("3");
    expect(host.querySelector(".im__rail-line")).toBeNull();
    expect(host.querySelector(".im__step > .im__card")).not.toBeNull();
  });

  it("later with no PR or a closed one: the later line first; unavailable (an open step): none", async () => {
    await mount({ pr: { kind: "none", previous: null }, step: "later" });
    const body = host.querySelector(".im__step-body")!;
    expect(body.firstElementChild!.classList.contains("im__later")).toBe(true);
    expect(body.firstElementChild!.textContent).toBe(tw("integration.step3Later"));
    app!.unmount();
    host.remove();
    await mount({ pr: { ...OPEN, state: "closed" } as PrStanding, step: "later" });
    expect(host.querySelector(".im__later")?.textContent).toBe(tw("integration.step3Later"));
    app!.unmount();
    host.remove();
    await mount({ pr: { kind: "unavailable" }, step: "open" });
    expect(host.querySelector(".im__later")).toBeNull();
  });

  it("not later: no later line, even with no PR", async () => {
    await mount({ pr: { kind: "none", previous: null } });
    expect(host.querySelector(".im__later")).toBeNull();
  });

  it("done: the check in the dot and a hidden (done) in the heading", async () => {
    await mount({ step: "done" });
    expect(host.querySelector(".im__dot svg")).not.toBeNull();
    expect(host.querySelector("h2 .im__sr")!.textContent).toBe(tw("integration.stepDone"));
  });
});

describe("IntegrationMerge — buttons and fields", () => {
  const classes = (b: Element | null | undefined) => [...(b?.classList ?? [])];
  const MERGED = { ...OPEN, state: "merged" } as PrStanding;
  const remount = async (over: Partial<Props>) => {
    app?.unmount();
    app = null;
    host?.remove();
    return mount(over);
  };

  it("Merge and Archive follow the lead", async () => {
    await mount({ step: "current" });
    expect(classes(mergeButton())).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    await remount({ step: "open" });
    expect(classes(mergeButton())).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    await remount({ pr: MERGED, step: "current" });
    expect(classes(button(tw("integration.archive")))).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    await remount({ pr: MERGED });
    expect(classes(button(tw("integration.archive")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
  });

  it("Merge anyway and Send to agent are secondary", async () => {
    await mount({ refusal: { kind: "agent-unknown" }, step: "current" });
    expect(classes(button(tw("integration.mergeAnyway")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    await remount({
      pr: { ...OPEN, ci: { kind: "failing", failing: 1, passing: 0, failed: [] } } as PrStanding,
      block: { kind: "ci-failing" },
      agent: { reason: null },
    });
    expect(classes(button(tw("integration.ciSend")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    expect(host.querySelectorAll(".btn--primary, .btn--ghost, .btn--sm")).toHaveLength(0);
  });

  it("Retry keeps btn--disabled while reading", async () => {
    await mount({ block: { kind: "ci-unreadable" } });
    expect(classes(button(tw("integration.retry")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    await remount({ block: { kind: "ci-unreadable" }, retrying: true });
    const r = button(tw("integration.retrying"))!;
    expect(classes(r)).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm", "btn--disabled"]));
    expect(r.getAttribute("aria-disabled")).toBe("true");
  });

  it("failing CI keeps its colour class; passing has none", async () => {
    await mount({ pr: { ...OPEN, ci: { kind: "failing", failing: 1, passing: 0, failed: [] } } as PrStanding, block: { kind: "ci-failing" } });
    expect(host.querySelector(".im__value .im__fail")).not.toBeNull();
    await remount({});
    expect(host.querySelector(".im__value .im__fail")).toBeNull();
    expect(host.querySelector(".im__value [class*='pass']")).toBeNull();
  });

  it("the method select takes the field style, at the step lines' size", () => {
    const src = readFileSync(resolve(__dirname, "../IntegrationMerge.vue"), "utf8");
    const scoped = (/<style scoped>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (sel: string) => new RegExp(`(?:^|\\})\\s*${sel.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(scoped)?.[1] ?? "";
    for (const d of ["padding: 6px 10px", "color: var(--ws-text)", "background: var(--ws-field-bg)", "border: 1px solid var(--ws-field-border)", "border-radius: var(--ws-radius-sm)", "font-size: var(--font-size-sm)"]) {
      expect(rule(".im__select"), d).toContain(d);
    }
    expect(rule(".im__select:focus-visible")).toContain("outline: 2px solid var(--ws-accent)");
    expect(scoped).not.toMatch(/--color-/);
    expect(scoped).not.toMatch(/transition\s*:|animation\s*:/);
  });
});

describe("IntegrationMerge — Fix the CI in the background", () => {
  const FAILING: PrStanding = {
    ...OPEN,
    ci: { kind: "failing", failing: 1, passing: 2, failed: [{ name: "lint", conclusion: "FAILURE", url: "https://ci/1" }] },
  } as PrStanding;
  const fixButton = () => button(tw("action.fixCiButton"));

  it("failing CI with the service: the button emits fix-ci-run", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: { reason: null } });
    const b = fixButton()!;
    expect(b.className).toBe("btn ws-btn--secondary ws-btn--sm");
    expect(b.disabled).toBe(false);
    b.click();
    expect(emitted).toEqual([["fix-ci-run"]]);
  });

  it("passing CI, or no service: no button", async () => {
    await mount({ actionRun: { reason: null } });
    expect(fixButton()).toBeUndefined();
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: null });
    expect(fixButton()).toBeUndefined();
  });

  it("a reason disables it and titles it; a pending call disables it too", async () => {
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: { reason: "Main task" } });
    expect(fixButton()!.disabled).toBe(true);
    expect(fixButton()!.title).toBe("Main task");
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: { reason: null } });
    expect(fixButton()!.title).toBe(tw("action.builtin.fixCiDescription"));
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: { reason: "Main task" } });
    app!.unmount();
    app = null;
    host.remove();
    await mount({ pr: FAILING, block: { kind: "ci-failing" }, actionRun: { reason: null, pending: true } });
    expect(fixButton()!.disabled).toBe(true);
  });
});
