import { describe, expect, it } from "vitest";
import { BOT_NOTE_MAX, PER_DAY_DEFAULT, SUPPORTED_TRIGGERS, parseBotFile } from "../botFile";

const fm = (lines: string[], body = "") => `---\n${lines.join("\n")}\n---\n${body}`;
const base = ["on: ci-failed", "action: fix-ci"];

function err(text: string, file = "b.md") {
  const r = parseBotFile(file, text);
  if (r.ok) throw new Error("expected an error");
  return r.error;
}

describe("parseBotFile", () => {
  it("parses the spec example", () => {
    const note = "Optional free text: why this Bot exists. Shown, never sent to the agent.";
    const r = parseBotFile("fix-ci.md", fm(["name: Fix the CI", "on: ci-failed", "action: fix-ci", "perDay: 3"], `\n${note}\n`));
    expect(r).toEqual({
      ok: true,
      bot: { name: "Fix the CI", description: null, on: "ci-failed", action: "fix-ci", perDay: 3, note },
    });
  });

  it("defaults the name from the file and perDay to 3", () => {
    const r = parseBotFile("fix_the-ci.md", fm(base));
    expect(r).toMatchObject({ ok: true, bot: { name: "Fix the ci", perDay: PER_DAY_DEFAULT, note: "" } });
  });

  it("rejects perDay out of range or not an integer, with the line", () => {
    for (const v of ["0", "11", "2.5", "x"]) {
      expect(err(fm([...base, `perDay: ${v}`]))).toEqual({ code: "badPerDay", line: 4, key: "perDay" });
    }
    expect(parseBotFile("b.md", fm([...base, "perDay: 10"])).ok).toBe(true);
    expect(parseBotFile("b.md", fm([...base, "perDay: 1"])).ok).toBe(true);
  });

  it("parses review-comment, which is not a supported trigger yet", () => {
    const r = parseBotFile("b.md", fm(["on: review-comment", "action: x"]));
    expect(r).toMatchObject({ ok: true, bot: { on: "review-comment" } });
    expect(SUPPORTED_TRIGGERS).toEqual(["ci-failed"]);
  });

  it("checks on and action", () => {
    expect(err(fm(["on: push", "action: x"])).code).toBe("badOn");
    expect(err(fm(["action: x"])).code).toBe("missingOn");
    expect(err(fm(["on: ci-failed"])).code).toBe("missingAction");
    expect(err(fm(["on: ci-failed", "action: Fix CI"])).code).toBe("badAction");
    expect(err(fm(["on: ci-failed", `action: ${"a".repeat(65)}`])).code).toBe("badAction");
  });

  it("checks name and description, with their line", () => {
    expect(err(fm(["name: ", ...base]))).toEqual({ code: "badDisplayName", line: 2, key: "name" });
    expect(err(fm(["name: " + "n".repeat(61), ...base]))).toEqual({ code: "badDisplayName", line: 2, key: "name" });
    expect(err(fm([...base, "description: " + "d".repeat(201)]))).toEqual({ code: "badDescription", line: 4, key: "description" });
    expect(parseBotFile("b.md", fm(["name: " + "n".repeat(60), ...base, "description: " + "d".repeat(200)])).ok).toBe(true);
  });

  it("refuses the run settings of an Action as unknown keys", () => {
    for (const k of ["level", "agent", "maxTurns", "startWithoutAsking"]) {
      expect(err(fm([...base, `${k}: write`]))).toMatchObject({ code: "unknownKey", key: k });
    }
  });

  it("needs front matter, closed", () => {
    expect(err("just a note").code).toBe("noFrontMatter");
    expect(err("---\non: ci-failed\n").code).toBe("unclosedFrontMatter");
  });

  it("refuses bidi overrides and a lone CR", () => {
    expect(err(fm(base, "a\u202Eb")).code).toBe("invisibleChars");
    expect(err(fm(base, "a\rb")).code).toBe("invisibleChars");
    expect(err(fm(["name: a\u200Bb", ...base])).code).toBe("invisibleChars");
  });

  it("limits the note to 16,000 code points", () => {
    expect(err(fm(base, "😀".repeat(BOT_NOTE_MAX + 1))).code).toBe("noteTooLong");
    expect(parseBotFile("b.md", fm(base, "😀".repeat(BOT_NOTE_MAX))).ok).toBe(true);
  });

  it("accepts CRLF and a BOM", () => {
    const text = "\uFEFF" + fm(base, "note").replace(/\n/g, "\r\n");
    expect(parseBotFile("b.md", text)).toMatchObject({ ok: true, bot: { action: "fix-ci", note: "note" } });
  });

  it("never throws on seeded fuzz input", () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const parts = ["---", "\n", "\r\n", "on: ci-failed", "action: x", "perDay: ", "name: ", "\u202E", "\r", "#", ": ", "😀", "a", " ", "'", '"', "!"];
    for (let i = 0; i < 500; i++) {
      let s = "";
      for (let j = 0, n = Math.floor(rnd() * 30); j < n; j++) s += parts[Math.floor(rnd() * parts.length)];
      expect(() => parseBotFile("f.md", s)).not.toThrow();
    }
  });
});
