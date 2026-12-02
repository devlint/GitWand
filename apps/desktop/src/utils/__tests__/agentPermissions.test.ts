import { describe, it, expect } from "vitest";
import { firstLine, normalizePermission, notificationLine, showControls, type PermissionRequestInfo } from "../agentPermissions";

const info = (over: Partial<PermissionRequestInfo> = {}, text = "ls -la"): PermissionRequestInfo => ({
  requestId: "a".repeat(32),
  sessionId: 3,
  toolName: "Bash",
  summary: { text, detail: null, lineCount: null, truncated: false },
  receivedAt: 1000,
  ...over,
});

describe("normalizePermission", () => {
  it("turns a missing or null optional summary field into null", () => {
    const dev = { ...info(), summary: { text: "x", truncated: false } } as unknown as PermissionRequestInfo;
    expect(normalizePermission(dev).summary).toEqual({ text: "x", detail: null, lineCount: null, truncated: false });
    expect(normalizePermission(info()).summary.detail).toBeNull();
  });
  it("keeps detail, lineCount and truncated", () => {
    const raw = info({ summary: { text: "t", detail: "d", lineCount: 4, truncated: true } });
    expect(normalizePermission(raw).summary).toEqual({ text: "t", detail: "d", lineCount: 4, truncated: true });
  });
  it("handles null and undefined detail and lineCount alike", () => {
    const base = { text: "x", truncated: false };
    for (const extra of [{}, { detail: null, lineCount: null }, { detail: undefined, lineCount: undefined }]) {
      const raw = { ...info(), summary: { ...base, ...extra } } as unknown as PermissionRequestInfo;
      expect(normalizePermission(raw).summary).toEqual({ text: "x", detail: null, lineCount: null, truncated: false });
    }
  });
  it("keeps a lineCount of 0 and an empty detail", () => {
    const raw = info({ summary: { text: "x", detail: "", lineCount: 0, truncated: false } });
    expect(normalizePermission(raw).summary).toMatchObject({ detail: "", lineCount: 0 });
  });
  it("keeps the identity fields", () => {
    expect(normalizePermission(info())).toMatchObject({ requestId: "a".repeat(32), sessionId: 3, toolName: "Bash", receivedAt: 1000 });
  });
});

describe("notificationLine", () => {
  it("is the tool and the first line of the text", () => {
    expect(notificationLine(info({}, "npm test\nand more"))).toBe("Bash: npm test");
  });
  it("is cut to 200 characters", () => {
    expect(notificationLine(info({}, "x".repeat(500)))).toHaveLength(200);
  });
  it("keeps exactly 200 characters and cuts 201", () => {
    const pad = "Bash: ".length;
    expect(notificationLine(info({}, "x".repeat(200 - pad)))).toHaveLength(200);
    expect(notificationLine(info({}, "x".repeat(201 - pad)))).toHaveLength(200);
    expect(notificationLine(info({}, "x".repeat(199 - pad)))).toHaveLength(199);
  });
  it("takes the first line of CRLF text and survives empty text", () => {
    expect(notificationLine(info({}, "a\r\nb"))).toBe("Bash: a");
    expect(notificationLine(info({}, ""))).toBe("Bash: ");
  });
});

describe("firstLine", () => {
  it("is the first line, cut to 200 characters", () => {
    expect(firstLine("Bash: npm test\nrm -rf /")).toBe("Bash: npm test");
    expect(firstLine("a\r\nb")).toBe("a");
    expect(firstLine("x".repeat(500))).toHaveLength(200);
    expect(firstLine("")).toBe("");
  });
});

describe("showControls", () => {
  it("shows bidi and control characters as visible escapes, keeps newlines and tabs", () => {
    expect(showControls("rm \u202Egnp.exe")).toBe("rm ⟨U+202E⟩gnp.exe");
    expect(showControls("a\u2066b\u2069c\u200Ed\u200Fe\u202Af")).toBe(
      "a⟨U+2066⟩b⟨U+2069⟩c⟨U+200E⟩d⟨U+200F⟩e⟨U+202A⟩f",
    );
    expect(showControls("x\u0000y\u001Bz\u0007")).toBe("x⟨U+0000⟩y⟨U+001B⟩z⟨U+0007⟩");
    expect(showControls("line 1\n\tline 2")).toBe("line 1\n\tline 2");
  });
  it("keeps a CRLF line end and shows a lone carriage return", () => {
    expect(showControls("a\r\nb")).toBe("a\nb");
    expect(showControls("safe\revil")).toBe("safe⟨U+000D⟩evil");
  });
  it("leaves ordinary text alone", () => {
    expect(showControls("npm i é 😀 中文")).toBe("npm i é 😀 中文");
  });
});
