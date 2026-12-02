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
});
