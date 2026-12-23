/** The Git path of Settings: the backend may refuse it, and it must be said, whenever an interface is there to say it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick } from "vue";

const setGitConfig = vi.hoisted(() => vi.fn(async (_path: string) => {}));
vi.mock("../backend", () => ({ setGitConfig }));
import { applyGitPath, onGitPathRefused } from "../gitPath";

beforeEach(() => void setGitConfig.mockReset());

describe("the Git path", () => {
  it("refused before the interface is there: said once it is, once, with the path and the reason", async () => {
    setGitConfig.mockRejectedValue("the program is not named git");
    await applyGitPath("/bin/sh");
    const shown = vi.fn();
    const scope = effectScope();
    scope.run(() => onGitPathRefused(shown));
    expect(shown.mock.calls).toEqual([["/bin/sh", "the program is not named git"]]);
    // Settings closed again with it still there.
    await applyGitPath("/bin/sh");
    await nextTick();
    expect(shown).toHaveBeenCalledTimes(2);
    scope.stop();
  });

  it("accepted: nothing is said", async () => {
    setGitConfig.mockResolvedValue();
    const shown = vi.fn();
    const scope = effectScope();
    scope.run(() => onGitPathRefused(shown));
    await applyGitPath("/usr/bin/git");
    await nextTick();
    expect(setGitConfig).toHaveBeenCalledWith("/usr/bin/git");
    expect(shown).not.toHaveBeenCalled();
    scope.stop();
  });
});
