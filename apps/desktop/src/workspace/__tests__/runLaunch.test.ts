import { describe, it, expect } from "vitest";
import { PROMPT_MAX_BYTES, directForm, formDefaults, formRefusal, formRequest, needsWriteConfirm, runRefusalText, type ActionPreset, type RunFormState } from "../runLaunch";
import en from "../../locales/workspace/en";
import type { RunAgentInfo } from "../../utils/backend-runs";
import type { RunRecord } from "../runRecords";

const settings = { runMaxTurns: 30, runMaxBudgetUsd: 2 };
const ok: RunAgentInfo = { installed: true, supported: true, login: "subscription", platformRefused: false };
const form = (o: Partial<RunFormState> = {}): RunFormState => ({ agent: "claude", prompt: "do it", level: "write", maxTurns: 30, useBudget: false, maxBudgetUsd: 2, ...o });
const rec = (o: Partial<RunRecord> = {}): RunRecord => ({
  id: "r", taskPath: "/t", agent: "claude", title: "x", level: "read", maxTurns: 7, maxBudgetUsd: null, startedAt: 1,
  agentSessionId: "abc-12345678", endedAt: 2, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin: null, ...o,
});

describe("formDefaults", () => {
  it("turns come from the settings; a subscription has no dollar limit, an API key has one", () => {
    expect(formDefaults(settings, { login: "subscription" })).toMatchObject({ maxTurns: 30, level: "write", useBudget: false, maxBudgetUsd: 2 });
    expect(formDefaults(settings, { login: "apiKey" })).toMatchObject({ useBudget: true, maxBudgetUsd: 2 });
    expect(formDefaults(settings, { login: "unknown" }).useBudget).toBe(true);
    expect(formDefaults(settings, null).useBudget).toBe(true);
  });
  it("a continued run brings its level and limits", () => {
    expect(formDefaults(settings, { login: "subscription" }, rec())).toMatchObject({ level: "read", maxTurns: 7, useBudget: false });
    expect(formDefaults(settings, { login: "subscription" }, rec({ maxBudgetUsd: 1.5 }))).toMatchObject({ useBudget: true, maxBudgetUsd: 1.5 });
  });
});

describe("Codex", () => {
  it("defaults: no dollar limit, whatever the login; agent follows the continued run", () => {
    expect(formDefaults(settings, { login: "apiKey" }, null, "codex")).toMatchObject({ agent: "codex", useBudget: false, maxTurns: 30 });
    expect(formDefaults(settings, { login: "subscription" }, rec({ agent: "codex" }))).toMatchObject({ agent: "codex", useBudget: false });
    expect(formDefaults(settings, null).agent).toBe("claude");
  });
  it("refusals: steps, Windows, and no budget check", () => {
    expect(formRefusal(form({ agent: "codex", maxTurns: 0 }), ok)).toBe("badSteps");
    expect(formRefusal(form({ agent: "codex", useBudget: true, maxBudgetUsd: 0 }), ok)).toBeNull();
    expect(formRefusal(form({ agent: "codex" }), { ...ok, platformRefused: true })).toBe("platformRefused");
    expect(formRefusal(form({ agent: "claude" }), { ...ok, platformRefused: true })).toBeNull();
  });
  it("the request carries the agent and never a budget", () => {
    expect(formRequest(form({ agent: "codex", useBudget: true, maxBudgetUsd: 2 }), null)).toMatchObject({ agent: "codex", maxBudgetUsd: null });
    expect(formRequest(form({ useBudget: true }), null)).toMatchObject({ agent: "claude", maxBudgetUsd: 2 });
  });
});

describe("Vibe and OpenCode", () => {
  it("defaults: Vibe follows the login like Claude, OpenCode never has a dollar limit", () => {
    expect(formDefaults(settings, { login: "apiKey" }, null, "vibe").useBudget).toBe(true);
    expect(formDefaults(settings, { login: "subscription" }, null, "vibe").useBudget).toBe(false);
    expect(formDefaults(settings, { login: "unknown" }, null, "vibe").useBudget).toBe(true);
    expect(formDefaults(settings, { login: "apiKey" }, null, "opencode")).toMatchObject({ agent: "opencode", useBudget: false });
    expect(formDefaults(settings, { login: "apiKey" }, rec({ agent: "vibe", maxBudgetUsd: 1 }))).toMatchObject({ agent: "vibe", useBudget: true });
  });
  it("refusals: OpenCode never has a bad budget, Vibe does, both count turns", () => {
    expect(formRefusal(form({ agent: "opencode", useBudget: true, maxBudgetUsd: 0 }), ok)).toBeNull();
    expect(formRefusal(form({ agent: "vibe", useBudget: true, maxBudgetUsd: 0 }), ok)).toBe("badBudget");
    expect(formRefusal(form({ agent: "vibe", maxTurns: 0 }), ok)).toBe("badTurns");
    expect(formRefusal(form({ agent: "opencode", maxTurns: 0 }), ok)).toBe("badTurns");
    expect(formRefusal(form({ agent: "vibe" }), { ...ok, platformRefused: true })).toBeNull();
  });
  it("requests: OpenCode carries no budget, Vibe carries it when ticked", () => {
    expect(formRequest(form({ agent: "opencode", useBudget: true }), null).maxBudgetUsd).toBeNull();
    expect(formRequest(form({ agent: "vibe", useBudget: true }), null).maxBudgetUsd).toBe(2);
  });
});

describe("formRefusal", () => {
  it("each case", () => {
    expect(formRefusal(form(), null)).toBe("checking");
    expect(formRefusal(form(), { ...ok, installed: false })).toBe("notInstalled");
    expect(formRefusal(form(), { ...ok, supported: false })).toBe("notSupported");
    expect(formRefusal(form({ prompt: "  \n " }), ok)).toBe("emptyPrompt");
    expect(formRefusal(form({ maxTurns: 0 }), ok)).toBe("badTurns");
    expect(formRefusal(form({ maxTurns: 201 }), ok)).toBe("badTurns");
    expect(formRefusal(form({ maxTurns: 2.5 }), ok)).toBe("badTurns");
    expect(formRefusal(form({ maxTurns: "" }), ok)).toBe("badTurns");
    expect(formRefusal(form({ useBudget: true, maxBudgetUsd: 0 }), ok)).toBe("badBudget");
    expect(formRefusal(form({ useBudget: true, maxBudgetUsd: 100.01 }), ok)).toBe("badBudget");
    expect(formRefusal(form({ useBudget: true, maxBudgetUsd: "" }), ok)).toBe("badBudget");
    // a dollar limit that is switched off is not checked
    expect(formRefusal(form({ useBudget: false, maxBudgetUsd: -5 }), ok)).toBeNull();
    expect(formRefusal(form({ useBudget: true, maxBudgetUsd: 0.01 }), ok)).toBeNull();
    expect(formRefusal(form(), ok)).toBeNull();
  });
  it("a prompt over Rust's byte limit is refused, counted in UTF-8 bytes", () => {
    expect(formRefusal(form({ prompt: "a".repeat(PROMPT_MAX_BYTES) }), ok)).toBeNull();
    expect(formRefusal(form({ prompt: "a".repeat(PROMPT_MAX_BYTES + 1) }), ok)).toBe("tooLong");
    // 3 bytes each: under the limit in characters, over it in bytes
    expect(formRefusal(form({ prompt: "汉".repeat(PROMPT_MAX_BYTES / 3 + 1) }), ok)).toBe("tooLong");
  });
  it("not installed wins over an empty instruction", () => {
    expect(formRefusal(form({ prompt: "" }), { ...ok, installed: false })).toBe("notInstalled");
  });
});

describe("formRequest", () => {
  it("trims, converts and drops a switched-off budget", () => {
    expect(formRequest(form({ prompt: "  go \n", maxTurns: "12" }), null)).toEqual({ agent: "claude", prompt: "go", level: "write", maxTurns: 12, maxBudgetUsd: null, resumeOf: null });
    expect(formRequest(form({ useBudget: true, maxBudgetUsd: "1.239" }), null).maxBudgetUsd).toBe(1.24);
    const r = rec();
    expect(formRequest(form(), r).resumeOf).toBe(r);
  });
});

const preset = (o: Partial<ActionPreset> = {}): ActionPreset => ({
  key: "fix-ci", prompt: "Fix it", agent: null, level: null, maxTurns: null, maxBudgetUsd: null, source: "repository", name: "Fix", fileName: "fix.md", ...o,
});

describe("formDefaults with a preset", () => {
  it("takes agent, level, turns and the dollar limit from the preset", () => {
    const f = formDefaults(settings, { login: "subscription" }, null, undefined, preset({ agent: "vibe", level: "read", maxTurns: 12, maxBudgetUsd: 3 }));
    expect(f).toMatchObject({ agent: "vibe", prompt: "Fix it", level: "read", maxTurns: 12, useBudget: true, maxBudgetUsd: 3 });
  });
  it("a null level is write, a null agent is claude, null limits are the settings'", () => {
    expect(formDefaults(settings, null, null, undefined, preset())).toMatchObject({ agent: "claude", level: "write", maxTurns: 30, maxBudgetUsd: 2 });
  });
  it("a subscription without a preset budget has no dollar limit", () => {
    expect(formDefaults(settings, { login: "subscription" }, null, undefined, preset()).useBudget).toBe(false);
  });
  it("resumeOf wins over the preset's agent, an explicit agent over both", () => {
    expect(formDefaults(settings, null, rec({ agent: "codex" }), undefined, preset({ agent: "vibe" })).agent).toBe("codex");
    expect(formDefaults(settings, null, null, "opencode", preset({ agent: "vibe" })).agent).toBe("opencode");
  });
  it("a budget on an agent without a dollar limit is ignored", () => {
    expect(formDefaults(settings, null, null, undefined, preset({ agent: "codex", maxBudgetUsd: 3 })).useBudget).toBe(false);
  });
});

describe("needsWriteConfirm", () => {
  it("only a repository Action at write level", () => {
    expect(needsWriteConfirm(form({ level: "write" }), preset())).toBe(true);
    expect(needsWriteConfirm(form({ level: "read" }), preset())).toBe(false);
    expect(needsWriteConfirm(form({ level: "write" }), preset({ source: "personal" }))).toBe(false);
    expect(needsWriteConfirm(form({ level: "write" }), preset({ source: "builtin" }))).toBe(false);
    expect(needsWriteConfirm(form({ level: "write" }), null)).toBe(false);
    expect(needsWriteConfirm(form({ level: "write" }), undefined)).toBe(false);
  });
});

describe("runRefusalText", () => {
  const t = (k: keyof typeof en, ...a: Array<string | number>) => a.reduce<string>((s, v, i) => s.replace(`{${i}}`, String(v)), en[k]);
  it("names the agent where the sentence has a place for it; each agent has its own not-supported sentence", () => {
    expect(runRefusalText("notInstalled", "claude", "Claude Code", t)).toBe("Claude Code is not installed. Install it, then try again.");
    expect(runRefusalText("checking", "vibe", "Vibe", t)).toBe("Checking Vibe…");
    expect(runRefusalText("notSupported", "codex", "Codex", t)).toBe(en["run.notSupportedCodex"]);
    expect(runRefusalText("tooLong", "claude", "Claude Code", t)).toBe(en["action.promptTooLong"]);
    expect(runRefusalText("platformRefused", "codex", "Codex", t)).toBe(en["run.platformRefusedCodex"]);
  });
});

describe("directForm", () => {
  const preset: ActionPreset = {
    key: "k", prompt: "do it", agent: null, level: "read", maxTurns: null, maxBudgetUsd: null,
    source: "builtin", name: "K", fileName: null,
  };
  it("the preset's defaults for the login, with Claude Code when the preset names no agent", () => {
    expect(directForm(settings, ok, preset)).toEqual({
      form: { agent: "claude", prompt: "do it", level: "read", maxTurns: 30, useBudget: false, maxBudgetUsd: 2 }, refusal: null,
    });
    expect(directForm(settings, { ...ok, installed: false }, { ...preset, agent: "vibe" }).refusal).toBe("notInstalled");
  });
});
