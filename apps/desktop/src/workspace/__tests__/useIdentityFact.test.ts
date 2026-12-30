import { beforeAll, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowRef } from "vue";
import { loadWorkspaceStrings, tw } from "../../utils/workspaceStrings";
import type { IdentityCommits } from "../../utils/backend-integration";
import type { AgentState } from "../integrationRefusal";
import { useIdentityFact } from "../useIdentityFact";
import type { ActionOutcome } from "../useIntegrationActions";
import type { IntegrationSnapshot } from "../useIntegrationState";

const snap = (head = "h1", ahead = 2): IntegrationSnapshot =>
  ({
    plan: { ref: "origin/main" },
    standing: { headOid: head, ahead, behind: 0 },
    ownTarget: false,
    repoState: { state: "clean" },
    status: { branch: "task" },
  }) as unknown as IntegrationSnapshot;

function setup(found: Partial<IdentityCommits> = {}) {
  const commits = { count: 2, name: "Jo", email: "jo@x", published: false, inRepo: false, ...found };
  const snapshot = shallowRef<IntegrationSnapshot | null>(snap());
  const agent = ref<AgentState>(null);
  const deps = {
    ask: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
    read: vi.fn(async () => commits),
    rewrite: vi.fn(async () => ({ rewritten: 2 })),
    useInRepo: vi.fn(async () => {}),
  };
  const actions = {
    busy: ref(null),
    identity: async (body: () => Promise<unknown>): Promise<ActionOutcome> => {
      try {
        await body();
        return { kind: "done" };
      } catch (e) {
        return { kind: "failed", message: (e as Error).message };
      }
    },
  };
  const api = effectScope().run(() =>
    useIdentityFact({ taskPath: () => "/t", shown: ref(true), snapshot, agentState: () => agent.value, actions, ...deps }),
  )!;
  return { ...api, ...deps, snapshot, agent, commits };
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await nextTick();
};

describe("useIdentityFact", () => {
  beforeAll(async () => void (await loadWorkspaceStrings("en")));

  it("says how many commits are not by the project's identity", async () => {
    const f = setup();
    await settle();
    expect(f.read).toHaveBeenCalledWith("/t", "origin/main");
    expect(f.fact.value).toEqual({ line: "2 commits are not by Jo <jo@x>.", name: "Jo", rewrite: true, use: true });
  });

  it("says nothing when they all are, or when the task has none", async () => {
    const f = setup({ count: 0 });
    await settle();
    expect(f.fact.value).toBeNull();
    const none = setup();
    none.snapshot.value = snap("h1", 0);
    await settle();
    expect(none.fact.value).toBeNull();
  });

  it("offers no rewrite once pushed, nor a config that is already there", async () => {
    const f = setup({ published: true, inRepo: true });
    await settle();
    expect(f.fact.value).toMatchObject({ rewrite: false, use: false });
    await f.onRewrite();
    expect(f.rewrite).not.toHaveBeenCalled();
  });

  it("changes nothing without a yes", async () => {
    const f = setup();
    await settle();
    f.ask.mockResolvedValue(false);
    await f.onRewrite();
    await f.onUse();
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.rewrite).not.toHaveBeenCalled();
    expect(f.useInRepo).not.toHaveBeenCalled();
  });

  it("rewrites from the head the question was about", async () => {
    const f = setup();
    await settle();
    f.ask.mockImplementation(async () => {
      f.snapshot.value = snap("h2");
      return true;
    });
    f.rewrite.mockRejectedValue(new Error("the branch has moved"));
    await f.onRewrite();
    expect(f.rewrite).toHaveBeenCalledWith("/t", "origin/main", "h1");
    expect(f.error.value).toBe(tw("integration.identityFailed", "the branch has moved"));
  });

  it("does not rewrite under an agent, before or after the question", async () => {
    const f = setup();
    await settle();
    f.ask.mockImplementation(async () => {
      f.agent.value = "working";
      return true;
    });
    await f.onRewrite();
    await f.onRewrite();
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(f.rewrite).not.toHaveBeenCalled();
    expect(f.error.value).toBe(tw("integration.identityAgentWorking"));
  });

  it("writes the repository's config on a click, then reads again", async () => {
    const f = setup();
    await settle();
    const before = f.read.mock.calls.length;
    f.commits.inRepo = true;
    await f.onUse();
    expect(f.useInRepo).toHaveBeenCalledWith("/t");
    expect(f.read.mock.calls.length).toBeGreaterThan(before);
  });
});
