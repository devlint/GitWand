import { describe, it, expect } from "vitest";
import { formDefaults, formRefusal, formRequest, type RunFormState } from "../runLaunch";
import type { RunAgentInfo } from "../../utils/backend-runs";
import type { RunRecord } from "../runRecords";

const settings = { runMaxTurns: 30, runMaxBudgetUsd: 2 };
const ok: RunAgentInfo = { installed: true, supported: true, login: "subscription" };
const form = (o: Partial<RunFormState> = {}): RunFormState => ({ prompt: "do it", level: "write", maxTurns: 30, useBudget: false, maxBudgetUsd: 2, ...o });
const rec = (o: Partial<RunRecord> = {}): RunRecord => ({
  id: "r", taskPath: "/t", agent: "claude", title: "x", level: "read", maxTurns: 7, maxBudgetUsd: null, startedAt: 1,
  claudeSessionId: "abc-12345678", endedAt: 2, outcome: "done", turns: 1, costUsd: null, dismissed: false, ...o,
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
  it("not installed wins over an empty instruction", () => {
    expect(formRefusal(form({ prompt: "" }), { ...ok, installed: false })).toBe("notInstalled");
  });
});

describe("formRequest", () => {
  it("trims, converts and drops a switched-off budget", () => {
    expect(formRequest(form({ prompt: "  go \n", maxTurns: "12" }), null)).toEqual({ prompt: "go", level: "write", maxTurns: 12, maxBudgetUsd: null, resumeOf: null });
    expect(formRequest(form({ useBudget: true, maxBudgetUsd: "1.239" }), null).maxBudgetUsd).toBe(1.24);
    const r = rec();
    expect(formRequest(form(), r).resumeOf).toBe(r);
  });
});
