import { describe, it, expect, vi, beforeEach } from "vitest";

const readCommitTemplate = vi.fn();
vi.mock("../../utils/backend", () => ({
  readCommitTemplate: (cwd: string) => readCommitTemplate(cwd),
}));

import { importFromGitMessage, findTemplate } from "../useCommitTemplates";

describe("importFromGitMessage", () => {
  beforeEach(() => {
    localStorage.clear();
    readCommitTemplate.mockReset();
  });

  it("reads a template saved with Windows line endings", async () => {
    readCommitTemplate.mockResolvedValue("# comment\r\nSubject line\r\n\r\nBody one\r\nBody two\r\n");
    const id = await importFromGitMessage("/repo");
    const tmpl = findTemplate(id!);
    expect(tmpl?.subject).toBe("Subject line");
    expect(tmpl?.body).toBe("Body one\nBody two");
    expect(tmpl?.body).not.toContain("\r");
  });

  it("imports nothing when there is no template", async () => {
    readCommitTemplate.mockResolvedValue(null);
    expect(await importFromGitMessage("/repo")).toBeNull();
  });
});
