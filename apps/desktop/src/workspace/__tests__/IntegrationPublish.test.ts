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
import type { IdentityFact } from "../useIdentityFact";
import type { StepState } from "../integrationChrome";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
  mismatch: { prBase: string; target: string } | null;
  agent?: { reason: string | null } | null;
  agentError?: string;
  identity?: IdentityFact | null;
  identityError?: string;
  step?: StepState;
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
    mismatch: null,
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
          "onAsk-pr": on("ask-pr"),
          "onRewrite-committer": on("rewrite-committer"),
          "onUse-identity": on("use-identity"),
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
  it("a branch pushed to an address: could not be checked, no Push", async () => {
    await mount({ push: { kind: "unchecked" } });
    expect(host.textContent).toContain(tw("freshness.state.failed"));
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain(tw("integration.push"));
  });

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
    expect(text()).toContain(tw("integration.agentUnknown"));
    expect(text()).not.toContain(tw("integration.pushAgentWorking"));
    button(tw("integration.pushAnyway"))!.click();
    expect(emitted).toEqual([["push", true]]);
  });

  it("uncommitted changes are noted, pointing to Files", async () => {
    await mount({ push: { kind: "ahead", ahead: 1 }, dirty: true });
    expect(text()).toContain(tw("integration.dirtyNotPushed"));
    button(tw("integration.openFiles"))!.click();
    expect(emitted).toEqual([["show-files"]]);
  });

  it("form hidden while commits are unpushed: on a published branch, the commits need pushing (C2)", async () => {
    for (const push of [
      { kind: "ahead", ahead: 2 },
      { kind: "untracked", ahead: 1, behind: 0 },
    ] as PushStanding[]) {
      await mount({ push });
      expect(host.querySelector("form"), push.kind).toBeNull();
      expect(text(), push.kind).toContain(tw("integration.pushCommitsFirst"));
      expect(text(), push.kind).not.toContain(tw("integration.pushFirst"));
      app!.unmount();
      app = null;
      host.remove();
    }
  });

  it("the base mismatch is under the PR line (C5), for an open PR and a draft", async () => {
    const open = { kind: "pr", number: 412, url: PR_URL, base: "qa", headOid: "h", state: "open", ci: null, merge: null } as PrStanding;
    for (const pr of [open, { ...open, state: "draft" } as PrStanding]) {
      await mount({ pr, mismatch: { prBase: "qa", target: "main" } });
      const lines = [...host.querySelectorAll(".im__line")].map((l) => l.textContent ?? "");
      const prAt = lines.findIndex((l) => l.includes(`#412`));
      expect(lines[prAt + 1]).toContain(tw("integration.baseMismatch", "qa", "main"));
      app!.unmount();
      app = null;
      host.remove();
    }
  });

  it("no mismatch, or a merged PR: no warning", async () => {
    await mount({ pr: { kind: "pr", number: 412, url: PR_URL, base: "qa", headOid: "h", state: "merged", ci: null, merge: null }, mismatch: { prBase: "qa", target: "main" } });
    expect(text()).not.toContain(tw("integration.baseMismatch", "qa", "main"));
  });

  it("form hidden on an unpublished branch: push the branch", async () => {
    await mount({ push: { kind: "unpublished" } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).toContain(tw("integration.pushFirst"));
  });

  it("on the remote, untracked, nothing to push: push to track it (m4)", async () => {
    await mount({ push: { kind: "untracked", ahead: 0, behind: 0 } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).toContain(tw("integration.pushTrackFirst"));
    expect(text()).not.toContain(tw("integration.pushCommitsFirst"));
  });

  it("diverged: the push line says it, no push sentence below (m4: nothing can be pushed)", async () => {
    await mount({ push: { kind: "diverged", ahead: 1, behind: 1 } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).not.toContain(tw("integration.pushCommitsFirst"));
    expect(text()).not.toContain(tw("integration.pushFirst"));
  });

  it("behind: the push line says it, no push sentence below", async () => {
    await mount({ push: { kind: "behind", behind: 2 } });
    expect(host.querySelector("form")).toBeNull();
    expect(text()).not.toContain(tw("integration.pushFirst"));
    expect(text()).not.toContain(tw("integration.pushCommitsFirst"));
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

describe("IntegrationPublish — ask the agent to open the PR", () => {
  const ask = () => button(tw("integration.askAgentPr"));
  const AGENT = { reason: null };
  const remount = async (over: Partial<Props>) => {
    app?.unmount();
    app = null;
    host?.remove();
    return mount(over);
  };

  it("with the form: the button, its tooltip, emits ask-pr", async () => {
    await mount({ agent: AGENT });
    expect(host.querySelector("form")).not.toBeNull();
    const b = ask()!;
    expect(b.className).toBe("btn ws-btn--secondary ws-btn--sm");
    expect(b.type).toBe("button");
    expect(b.title).toBe(tw("integration.askAgentPrTitle"));
    b.click();
    expect(emitted).toEqual([["ask-pr"]]);
  });

  it("push first on a plain push (unpublished, untracked, ahead): the button", async () => {
    for (const push of [{ kind: "unpublished" }, { kind: "untracked", ahead: 1, behind: 0 }, { kind: "untracked", ahead: 0, behind: 0 }, { kind: "ahead", ahead: 2 }] as PushStanding[]) {
      await remount({ push, agent: AGENT });
      expect(ask(), JSON.stringify(push)).toBeDefined();
    }
  });

  it("behind, diverged, an open PR, a draft, no service: no button", async () => {
    const cases: Array<Partial<Props>> = [
      { push: { kind: "behind", behind: 2 }, agent: AGENT },
      { push: { kind: "diverged", ahead: 1, behind: 2 }, agent: AGENT },
      { pr: { kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state: "open", ci: null } as PrStanding, agent: AGENT },
      { pr: { kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state: "draft", ci: null } as PrStanding, agent: AGENT },
      { agent: null },
      {},
    ];
    for (const c of cases) {
      await remount(c);
      expect(ask(), JSON.stringify(c)).toBeUndefined();
    }
  });

  it("no agent in the task: disabled, the reason as its tooltip", async () => {
    await mount({ push: { kind: "unpublished" }, agent: { reason: "Start an agent in this task" } });
    expect(ask()!.disabled).toBe(true);
    expect(ask()!.title).toBe("Start an agent in this task");
  });

  it("the send's failure line shows under the button", async () => {
    await mount({ push: { kind: "ahead", ahead: 1 }, agent: AGENT, agentError: tw("pr.send.failed") });
    const alert = [...host.querySelectorAll("[role='alert']")].find((e) => e.textContent?.includes(tw("pr.send.failed")))!;
    expect(alert).toBeDefined();
    expect(ask()!.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("held while the step is busy or Generate runs, in both places", async () => {
    for (const c of [{ busy: "create" }, { busy: "push" }, { generating: true }] as Array<Partial<Props>>) {
      await remount({ ...c, agent: AGENT });
      expect(ask()!.disabled, JSON.stringify(c)).toBe(true);
      expect(ask()!.title).toBe(tw("integration.askAgentPrTitle"));
      await remount({ ...c, push: { kind: "unpublished" }, agent: AGENT });
      expect(ask()!.disabled, JSON.stringify(c)).toBe(true);
    }
  });
});

describe("IntegrationPublish — styles", () => {
  it("no scoped .im__warn or .im__status rule is left", () => {
    const src = readFileSync(resolve(__dirname, "../IntegrationPublish.vue"), "utf8");
    const scoped = /<style scoped>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "";
    expect(scoped).not.toMatch(/\.im__warn\b/);
    expect(scoped).not.toMatch(/\.im__status\b/);
    expect(scoped).not.toMatch(/transition\s*:|animation\s*:/);
  });

  it("a step prop draws the step's state; standalone it is open", async () => {
    await mount();
    expect(host.querySelector(".im__step")!.getAttribute("data-state")).toBe("open");
    expect(host.querySelector(".im__step > .im__rail .im__dot")!.textContent).toBe("2");
    expect(host.querySelector(".im__step > .im__card")).not.toBeNull();
  });
});

describe("IntegrationPublish — buttons, chip and fields", () => {
  const PR = (state: "open" | "draft" | "closed" | "merged"): PrStanding =>
    ({ kind: "pr", number: 412, url: PR_URL, base: "main", headOid: "h", state, ci: null, merge: null }) as PrStanding;
  const classes = (b: Element | null | undefined) => [...(b?.classList ?? [])];
  const remount = async (over: Partial<Props>) => {
    app?.unmount();
    app = null;
    host?.remove();
    return mount(over);
  };

  it("the PR is a chip with its link inside", async () => {
    await mount({ pr: PR("open") });
    const chip = host.querySelector<HTMLElement>('.im__chip[data-tone="open"]')!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain(tw("integration.prOpen", 412));
    const link = chip.querySelector<HTMLButtonElement>(`button[aria-label="${tw("integration.openOnForge")}"]`)!;
    expect(link.textContent).toBe("↗");
    expect(link.classList.contains("im__link")).toBe(true);
    link.click();
    expect(emitted).toEqual([["open", PR_URL]]);
    for (const s of ["draft", "closed", "merged"] as const) {
      await remount({ pr: PR(s) });
      expect(host.querySelector(`.im__chip[data-tone="${s}"]`), s).not.toBeNull();
    }
    // A former PR stays a sentence: it is not the branch's state.
    await remount({ pr: { kind: "none", previous: { number: 410, url: PR_URL, state: "merged" } } });
    expect(host.querySelector(".im__chip")).toBeNull();
  });

  it("Push is primary only as the lead", async () => {
    await mount({ push: { kind: "ahead", ahead: 1 }, step: "current" });
    expect(classes(button(tw("integration.push")))).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    await remount({ push: { kind: "ahead", ahead: 1 }, step: "open" });
    expect(classes(button(tw("integration.push")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
  });

  it("Ready for review and Open the pull request follow the lead; the others are secondary or link", async () => {
    await mount({ pr: PR("draft"), step: "current" });
    expect(classes(button(tw("integration.ready")))).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    await remount({ pr: PR("draft") });
    expect(classes(button(tw("integration.ready")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    await remount({ step: "current", agent: { reason: null } });
    expect(classes(button(tw("integration.openPr")))).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    expect(classes(button(tw("integration.generate")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    expect(classes(button(tw("integration.askAgentPr")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    await remount({});
    expect(classes(button(tw("integration.openPr")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    await remount({ refusal: { kind: "agent-unknown" }, dirty: true });
    expect(classes(button(tw("integration.pushAnyway")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    expect(classes(button(tw("integration.openFiles")))).toEqual(["btn", "ws-btn--link", "ws-btn--sm"]);
    expect(host.querySelectorAll(".btn--primary, .btn--ghost, .btn--sm")).toHaveLength(0);
  });

  it("a draft with commits to push: Push leads, Ready for review stays secondary (one primary)", async () => {
    await mount({ pr: PR("draft"), push: { kind: "ahead", ahead: 2 }, step: "current" });
    expect(classes(button(tw("integration.push")))).toEqual(["btn", "ws-btn--primary", "ws-btn--sm"]);
    expect(classes(button(tw("integration.ready")))).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
  });

  it("the mismatch warning keeps its colour class", async () => {
    await mount({ pr: PR("open"), mismatch: { prBase: "dev", target: "main" } });
    const w = host.querySelector(".im__warn")!;
    expect(w).not.toBeNull();
    expect(w.classList.contains("im__line")).toBe(true);
  });

  it("the fields take the field style, at the step lines' size", () => {
    const src = readFileSync(resolve(__dirname, "../IntegrationPublish.vue"), "utf8");
    const scoped = (/<style scoped>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (sel: string) => new RegExp(`(?:^|\\})\\s*${sel.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(scoped)?.[1] ?? "";
    for (const d of ["padding: 6px 10px", "color: var(--ws-text)", "background: var(--ws-field-bg)", "border: 1px solid var(--ws-field-border)", "border-radius: var(--ws-radius-sm)", "font-size: var(--font-size-sm)"]) {
      expect(rule(".im__input"), d).toContain(d);
    }
    expect(rule(".im__input:focus-visible")).toContain("outline: 2px solid var(--ws-accent)");
    expect(rule(".im__input:focus-visible")).toContain("outline-offset: 0");
    expect(rule(".im__field")).toContain("font-size: var(--font-size-sm)");
    expect(rule(".im__label")).toContain("color: var(--ws-text-muted)");
    expect(rule(".im__base")).toContain("color: var(--ws-text-muted)");
    expect(rule(".im__check input")).toContain("accent-color: var(--ws-accent)");
    expect(scoped).not.toMatch(/--color-/);
    expect(scoped).not.toMatch(/transition\s*:|animation\s*:/);
  });

  it("names the commits that are not by the project's identity, with what can still be done", async () => {
    const identity = { line: "2 commits are not by Jo <jo@x>.", name: "Jo", rewrite: true, use: true };
    const props = await mount({ push: { kind: "ahead", ahead: 2 }, identity });
    expect(text()).toContain(identity.line);
    button("Rewrite as Jo")!.click();
    button("Use this identity in this repository")!.click();
    expect(emitted.map(([name]) => name)).toEqual(["rewrite-committer", "use-identity"]);
    // The push stays offered: a fact, not a refusal.
    expect(button("Push")!.disabled).toBe(false);
    props.identity = { ...identity, rewrite: false };
    props.busy = "identity";
    await nextTick();
    expect(button("Rewrite as Jo")).toBeUndefined();
    expect(button("Use this identity in this repository")!.disabled).toBe(true);
    props.identity = null;
    await nextTick();
    expect(text()).not.toContain("commits are not by");
  });
});
