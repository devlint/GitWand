/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from "vitest";
import { defaultAppSettings, loadSettings, saveSettings, type PersonalRunAction } from "../../composables/useSettings";
import {
  PERSONAL_ACTIONS_MAX, deletePersonalAction, personalKey, personalRefusal, readPersonalActions,
  savePersonalAction, type PersonalDraft,
} from "../personalActions";

const draft = (over: Partial<PersonalDraft> = {}): PersonalDraft => ({
  name: "Fix CI", instruction: "Fix the build", agent: "claude", level: "write",
  maxTurns: "", maxBudgetUsd: "", startWithoutAsking: false, ...over,
});
const act = (over: Partial<PersonalRunAction> = {}): PersonalRunAction => ({
  id: "a1", name: "Fix CI", instruction: "x", agent: "claude", level: "write",
  maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false, ...over,
});

describe("personalRefusal: the personal- prefix", () => {
  it("refuses a name whose key would start with personal-", () => {
    expect(personalRefusal(draft({ name: "Personal fix" }), [], null)).toBe("reservedName");
    expect(personalRefusal(draft({ name: "personal-x" }), [], null)).toBe("reservedName");
    expect(personalRefusal(draft({ name: "  PERSONAL_x" }), [], null)).toBe("reservedName");
  });
  it("accepts a name that only contains it, or starts with a longer word", () => {
    expect(personalRefusal(draft({ name: "Personal" }), [], null)).toBeNull();
    expect(personalRefusal(draft({ name: "Personalise fix" }), [], null)).toBeNull();
    expect(personalRefusal(draft({ name: "My personal fix" }), [], null)).toBeNull();
    expect(personalRefusal(draft({ name: "个人" }), [], null)).toBeNull();
  });
  it("savePersonalAction throws it", () => {
    expect(() => savePersonalAction(draft({ name: "Personal fix" }), null)).toThrow("reservedName");
  });
});

describe("readPersonalActions", () => {
  it("drops invalid entries and keeps an unknown agent as it was stored", () => {
    const runActions = [
      act({ id: "ok" }),
      act({ id: "noname", name: "" }),
      act({ id: "noinstr", instruction: "" }),
      act({ id: "badlevel", level: "admin" as never }),
      act({ id: "odd", name: "Odd", agent: "gemini" }),
      null as never,
    ];
    const r = readPersonalActions({ runActions });
    expect(r.map((a) => a.id)).toEqual(["ok", "odd"]);
    expect(r[1].agent).toBe("gemini");
  });
  it("a stored entry with no agent at all reads as claude", () => {
    expect(readPersonalActions({ runActions: [act({ agent: undefined as never })] })[0].agent).toBe("claude");
  });
  it("an entry of a later version (unknown agent) survives a save of another Action", () => {
    saveSettings({ ...loadSettings(), runActions: [act({ id: "later", name: "Later", agent: "gemini" })] });
    savePersonalAction(draft({ name: "Other" }), null);
    const saved = loadSettings().runActions;
    expect(saved.find((x) => x.id === "later")?.agent).toBe("gemini");
    expect(saved.map((x) => x.name)).toEqual(["Later", "Other"]);
  });
  it("an emoji instruction survives a read and a save", () => {
    const instruction = "Ship it \u2764\uFE0F 👨\u200D👩\u200D👧";
    expect(readPersonalActions({ runActions: [act({ instruction })] })[0].instruction).toBe(instruction);
    localStorage.clear();
    const a = savePersonalAction(draft({ instruction }), null);
    savePersonalAction(draft({ name: "Other" }), null);
    expect(loadSettings().runActions.find((x) => x.id === a.id)?.instruction).toBe(instruction);
  });
  it("a missing field reads as an empty list", () => {
    expect(readPersonalActions({ runActions: undefined as never })).toEqual([]);
  });
});

describe("personalRefusal", () => {
  it("refuses names", () => {
    expect(personalRefusal(draft({ name: "x".repeat(61) }), [], null)).toBe("badName");
    expect(personalRefusal(draft({ name: "x".repeat(60) }), [], null)).toBeNull();
    expect(personalRefusal(draft({ name: "  " }), [], null)).toBe("badName");
    expect(personalRefusal(draft({ name: "a\u200Bb" }), [], null)).toBe("badName");
    expect(personalRefusal(draft({ name: "Fix\nCI" }), [], null)).toBe("badName");
    expect(personalRefusal(draft({ name: "Fix\r\nCI" }), [], null)).toBe("badName");
  });
  it("a name taken in another case, but not by itself", () => {
    const others = [act({ id: "a1", name: "Fix CI" })];
    expect(personalRefusal(draft({ name: "fix ci" }), others, null)).toBe("nameTaken");
    expect(personalRefusal(draft({ name: "fix ci" }), others, "a1")).toBeNull();
  });
  it("a name clashes by its key", () => {
    const others = [act({ id: "a1", name: "Fix CI" })];
    expect(personalRefusal(draft({ name: "Fix-CI" }), others, null)).toBe("nameTaken");
    expect(personalRefusal(draft({ name: "fix_ci!" }), others, null)).toBe("nameTaken");
    expect(personalRefusal(draft({ name: "Fix CI 2" }), others, null)).toBeNull();
  });
  it("accepts emoji in an instruction, refuses the refused set", () => {
    expect(personalRefusal(draft({ instruction: "Ship it \u2764\uFE0F 👨\u200D👩\u200D👧" }), [], null)).toBeNull();
    expect(personalRefusal(draft({ instruction: "a\u202Eb" }), [], null)).toBe("badInstruction");
    expect(personalRefusal(draft({ instruction: "a\u0007b" }), [], null)).toBe("badInstruction");
  });
  it("refuses instructions", () => {
    expect(personalRefusal(draft({ instruction: "x".repeat(16_001) }), [], null)).toBe("badInstruction");
    expect(personalRefusal(draft({ instruction: "x".repeat(16_000) }), [], null)).toBeNull();
    expect(personalRefusal(draft({ instruction: " " }), [], null)).toBe("badInstruction");
    expect(personalRefusal(draft({ instruction: "a\u202Eb" }), [], null)).toBe("badInstruction");
  });
  it("refuses limits, an empty field being fine", () => {
    expect(personalRefusal(draft({ maxTurns: 0 }), [], null)).toBe("badTurns");
    expect(personalRefusal(draft({ maxTurns: "201" }), [], null)).toBe("badTurns");
    expect(personalRefusal(draft({ maxTurns: "1.5" }), [], null)).toBe("badTurns");
    expect(personalRefusal(draft({ maxTurns: 30 }), [], null)).toBeNull();
    expect(personalRefusal(draft({ maxBudgetUsd: 200 }), [], null)).toBe("badBudget");
    expect(personalRefusal(draft({ maxBudgetUsd: "0" }), [], null)).toBe("badBudget");
    expect(personalRefusal(draft({ maxBudgetUsd: "2.5" }), [], null)).toBeNull();
  });
  it("an edit of an Action deleted meanwhile counts as a new one", () => {
    const fifty = Array.from({ length: PERSONAL_ACTIONS_MAX }, (_, i) => act({ id: `i${i}`, name: `n${i}` }));
    expect(personalRefusal(draft({ name: "new" }), fifty, "gone")).toBe("tooMany");
  });
  it("refuses the 51st but allows editing at the cap", () => {
    const fifty = Array.from({ length: PERSONAL_ACTIONS_MAX }, (_, i) => act({ id: `i${i}`, name: `n${i}` }));
    expect(personalRefusal(draft({ name: "new" }), fifty, null)).toBe("tooMany");
    expect(personalRefusal(draft({ name: "n0b" }), fifty.slice(1), "i0")).toBeNull();
  });
});

describe("save and delete", () => {
  beforeEach(() => localStorage.clear());

  it("round-trips through the settings", () => {
    const a = savePersonalAction(draft({ maxTurns: "12", maxBudgetUsd: "1.5", startWithoutAsking: true }), null);
    expect(a.id).toBeTruthy();
    expect(loadSettings().runActions).toEqual([a]);
    expect(a.maxTurns).toBe(12);
    expect(a.maxBudgetUsd).toBe(1.5);
    expect(savePersonalAction(draft({ name: "Fix CI 2" }), null).id).not.toBe(a.id);
    const edited = savePersonalAction(draft({ name: "Renamed" }), a.id);
    expect(edited.id).toBe(a.id);
    expect(loadSettings().runActions.map((x) => x.name)).toEqual(["Renamed", "Fix CI 2"]);
    deletePersonalAction(a.id);
    expect(loadSettings().runActions.map((x) => x.name)).toEqual(["Fix CI 2"]);
  });

  it("empty limits save null", () => {
    const a = savePersonalAction(draft(), null);
    expect(a.maxTurns).toBeNull();
    expect(a.maxBudgetUsd).toBeNull();
  });

  it("never mutates the default list", () => {
    savePersonalAction(draft(), null);
    expect(defaultAppSettings.runActions).toEqual([]);
    deletePersonalAction("nope");
    expect(defaultAppSettings.runActions).toEqual([]);
  });

  it("does not overwrite an identity written meanwhile", () => {
    const stale = loadSettings();
    const fresh = loadSettings();
    saveSettings({ ...fresh, identities: [{ id: "i1", name: "Me", email: "m@x.y" } as never] });
    expect(stale.identities).toEqual([]);
    savePersonalAction(draft(), null);
    expect(loadSettings().identities).toHaveLength(1);
    deletePersonalAction(loadSettings().runActions[0].id);
    expect(loadSettings().identities).toHaveLength(1);
  });
});

describe("personalKey", () => {
  it("slugs the name, or falls back to the id", () => {
    expect(personalKey({ id: "u1", name: "Fix CI" })).toBe("fix-ci");
    expect(personalKey({ id: "u1", name: "  Écrire des tests!! " })).toBe("ecrire-des-tests");
    expect(personalKey({ id: "u1", name: "修复" })).toBe("personal-u1");
  });
});
