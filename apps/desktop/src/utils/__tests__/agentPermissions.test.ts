import { describe, it, expect } from "vitest";
import { normalizePermission, notificationLine, type PermissionRequestInfo } from "../agentPermissions";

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
