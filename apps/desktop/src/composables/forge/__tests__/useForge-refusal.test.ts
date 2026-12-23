/**
 * A folder the user never opened has no known forge: it is not a GitHub one.
 * Any other failure (no remote) still gives GitHub.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../utils/backend", () => ({ gitRemoteInfo: vi.fn() }));

import { gitRemoteInfo } from "../../../utils/backend";
import { RepoNotOpenedError } from "../../../utils/repoRefusal";
import { forgeForRepo, useForge } from "../useForge";

const read = vi.mocked(gitRemoteInfo);
beforeEach(() => read.mockReset());

describe.each([["useForge", useForge], ["forgeForRepo", forgeForRepo]])("%s", (_name, forgeOf) => {
  it("rejects with the refusal, worded or not", async () => {
    const refusal = new RepoNotOpenedError("/r");
    read.mockRejectedValueOnce(refusal).mockRejectedValueOnce("repo-not-opened: /r");
    await expect(forgeOf("/r")).rejects.toBe(refusal);
    await expect(forgeOf("/r")).rejects.toBe("repo-not-opened: /r");
  });

  it.each(["No remote found", "cwd does not resolve: /r", new Error("IPC timeout")])("gives GitHub for %s", async (err) => {
    read.mockRejectedValueOnce(err);
    expect((await forgeOf("/r")).name).toBe("github");
  });
});
