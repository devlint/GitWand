// @vitest-environment jsdom
/**
 * The PR pane's `usePrPanel` instance (v4, slice 14): one instance per task
 * path in its own effect scope, the previous one stopped first, a late answer
 * for a replaced instance dropped. The forge (`backend-pr`) and the IPC module
 * are mocked at the boundary; no git layer is involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

// usePrPanel's import chain evaluates these first: hoisted factories (see
// composables/__tests__/usePrPanel-cli-missing.test.ts).
const hoisted = vi.hoisted(() => ({
  gitRemoteInfo: vi.fn(),
  forgeGetPR: vi.fn(),
}));
vi.mock("../../utils/backend", () => ({
  gitRemoteInfo: (...a: unknown[]) => hoisted.gitRemoteInfo(...a),
  gitFileCount: vi.fn(async () => 0),
  ghForkInfo: vi.fn(async () => ({ isFork: false, origin: "", parent: "" })),
  ghPrFreshnessSignal: vi.fn(),
  detectClaudeCli: vi.fn(async () => ({ found: false, path: "", version: "", logged_in: false, status: "not_found" })),
}));
vi.mock("../../utils/backend-pr");
vi.mock("../../composables/forge/useForge", () => {
  const forge = {
    name: "github",
    listPRs: vi.fn(async () => []),
    getPR: (...a: unknown[]) => hoisted.forgeGetPR(...a),
    listComments: vi.fn(async () => []),
    listReviews: vi.fn(async () => []),
  };
  return { forgeFromRemoteInfo: vi.fn(() => forge), githubProvider: forge };
});
vi.mock("../../utils/networkGuard", () => ({ requireOnline: vi.fn(async () => true) }));

import type { BlockedState } from "../../composables/useRepoAdmission";
import { prFromDetail, usePrPaneRepo } from "../usePrPaneRepo";
import { ghPrDetail, type PullRequestDetail } from "../../utils/backend-pr";
const gitRemoteInfo = hoisted.gitRemoteInfo;

const A = "/repos/alpha";
const B = "/repos/beta";

function detailOf(n: number, extra: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    number: n,
    title: `PR ${n}`,
    body: "body",
    state: "OPEN",
    author: "ada",
    branch: `feat/${n}`,
    base: "main",
    draft: true,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
    mergedAt: "",
    url: `https://example.test/pull/${n}`,
    additions: 3,
    deletions: 1,
    changedFiles: 2,
    comments: 0,
    reviewComments: 0,
    labels: ["x"],
    reviewers: [],
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    checksStatus: "",
    canMerge: true,
    headSha: "abc",
    autoMerge: { enabled: false } as any,
    autoMergeSupport: {} as any,
    ...extra,
  } as PullRequestDetail;
}

async function settle() {
  for (let i = 0; i < 10; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.mocked(ghPrDetail).mockReset();
  hoisted.forgeGetPR.mockReset();
  hoisted.forgeGetPR.mockImplementation(async (_c: string, n: number) => detailOf(n));
  gitRemoteInfo.mockReset();
  gitRemoteInfo.mockResolvedValue({ url: "git@github.com:o/r.git" } as any);
});

afterEach(() => vi.restoreAllMocks());

describe("prFromDetail", () => {
  it("maps the shared fields and defaults the list-only ones", () => {
    const pr = prFromDetail(detailOf(7));
    expect(pr).toMatchObject({
      number: 7,
      title: "PR 7",
      state: "OPEN",
      branch: "feat/7",
      base: "main",
      draft: true,
      url: "https://example.test/pull/7",
      author: "ada",
      commentCount: 0,
      assignees: [],
      reviewRequested: [],
      reviewDecision: "",
      checksRollup: "",
    });
  });
});

describe("usePrPaneRepo", () => {
  it("show alone creates no instance; open creates it; another path stops it", async () => {
    vi.mocked(ghPrDetail).mockResolvedValue(detailOf(7));
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const r = usePrPaneRepo();
    r.show(A);
    expect(r.panel.value).toBeNull();
    expect(added).not.toHaveBeenCalledWith("visibilitychange", expect.anything());
    await r.open(7);
    const a = r.panel.value;
    expect(a).not.toBeNull();
    expect(added).toHaveBeenCalledWith("visibilitychange", expect.anything());
    r.show(A);
    expect(r.panel.value).toBe(a);
    expect(removed).not.toHaveBeenCalledWith("visibilitychange", expect.anything());
    r.show(B);
    expect(r.panel.value).toBeNull();
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.anything());
    await r.open(8);
    expect(r.panel.value).not.toBe(a);
    r.show(null);
  });

  it("show(null) disposes and panel is null", async () => {
    vi.mocked(ghPrDetail).mockResolvedValue(detailOf(7));
    const removed = vi.spyOn(document, "removeEventListener");
    const r = usePrPaneRepo();
    r.show(A);
    await r.open(7);
    r.show(null);
    expect(r.panel.value).toBeNull();
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.anything());
  });

  it("open selects the PR on the instance without listing PRs", async () => {
    vi.mocked(ghPrDetail).mockResolvedValue(detailOf(7));
    const r = usePrPaneRepo();
    r.show(A);
    await r.open(7);
    expect(r.panel.value!.selectedPr.value?.number).toBe(7);
    expect(r.panel.value!.prDetail.value?.number).toBe(7);
    expect(r.error.value).toBeNull();
    r.show(null);
  });

  it("a late detail for the previous task selects nothing and creates no instance", async () => {
    let release!: (d: PullRequestDetail) => void;
    vi.mocked(ghPrDetail).mockImplementationOnce(() => new Promise((res) => (release = res)));
    const r = usePrPaneRepo();
    r.show(A);
    const opening = r.open(7);
    await settle();
    const old = r.panel.value!;
    const spy = vi.spyOn(old, "selectPr");
    r.show(B);
    expect(r.panel.value).toBeNull();
    release(detailOf(7));
    await opening;
    await settle();
    expect(spy).not.toHaveBeenCalled();
    expect(r.panel.value).toBeNull();
    r.show(null);
  });

  it("open(7) then open(8) on one path selects only 8; a stale failure never sets error", async () => {
    let failSeven!: (e: Error) => void;
    vi.mocked(ghPrDetail).mockImplementationOnce(() => new Promise((_, rej) => (failSeven = rej)));
    vi.mocked(ghPrDetail).mockResolvedValueOnce(detailOf(8));
    const r = usePrPaneRepo();
    r.show(A);
    const first = r.open(7);
    await settle();
    await r.open(8);
    expect(r.panel.value!.selectedPr.value?.number).toBe(8);
    failSeven(new Error("late 7"));
    await first;
    await settle();
    expect(r.error.value).toBeNull();
    expect(r.panel.value!.selectedPr.value?.number).toBe(8);
    r.show(null);
  });

  it("a stale success of an older open never selects over the newer one", async () => {
    let releaseSeven!: (d: PullRequestDetail) => void;
    vi.mocked(ghPrDetail).mockImplementationOnce(() => new Promise((res) => (releaseSeven = res)));
    vi.mocked(ghPrDetail).mockResolvedValueOnce(detailOf(8));
    const r = usePrPaneRepo();
    r.show(A);
    const first = r.open(7);
    await settle();
    await r.open(8);
    releaseSeven(detailOf(7));
    await first;
    await settle();
    expect(r.panel.value!.selectedPr.value?.number).toBe(8);
    r.show(null);
  });

  it("a failed first open reports the error and disposes the empty instance; the next open clears it", async () => {
    const removed = vi.spyOn(document, "removeEventListener");
    vi.mocked(ghPrDetail).mockRejectedValueOnce(new Error("gh: boom"));
    const r = usePrPaneRepo();
    r.show(A);
    await r.open(7);
    expect(r.error.value).toBe("gh: boom");
    expect(r.panel.value).toBeNull();
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.anything());
    vi.mocked(ghPrDetail).mockResolvedValue(detailOf(8));
    await r.open(8);
    expect(r.error.value).toBeNull();
    expect(r.panel.value!.selectedPr.value?.number).toBe(8);
    r.show(null);
  });

  it("a failed open(8) while 7 is shown disposes 7's instance (no longer the task's PR) and keeps the error", async () => {
    vi.mocked(ghPrDetail).mockResolvedValueOnce(detailOf(7));
    const r = usePrPaneRepo();
    r.show(A);
    await r.open(7);
    expect(r.panel.value).not.toBeNull();
    vi.mocked(ghPrDetail).mockRejectedValueOnce(new Error("gh: boom"));
    await r.open(8);
    expect(r.error.value).toBe("gh: boom");
    expect(r.panel.value).toBeNull();
    r.show(null);
  });

  it("a failed reopen of 7 while 7 is shown keeps 7 and its instance, with the error", async () => {
    vi.mocked(ghPrDetail).mockResolvedValueOnce(detailOf(7));
    const r = usePrPaneRepo();
    r.show(A);
    await r.open(7);
    const inst = r.panel.value;
    vi.mocked(ghPrDetail).mockRejectedValueOnce(new Error("gh: boom"));
    await r.open(7);
    expect(r.error.value).toBe("gh: boom");
    expect(r.panel.value).toBe(inst);
    expect(r.panel.value!.selectedPr.value?.number).toBe(7);
    r.show(null);
  });

  it("refresh in a repository that may not be used for now makes no call, and keeps the pull request", async () => {
    vi.mocked(ghPrDetail).mockResolvedValue(detailOf(7));
    hoisted.forgeGetPR.mockResolvedValue(detailOf(7));
    const blocked = ref<BlockedState | null>(null);
    const r = usePrPaneRepo((path) => (path === A ? blocked.value : null));
    r.show(A);
    await r.open(7);
    hoisted.forgeGetPR.mockClear();
    blocked.value = "missing";
    await r.refresh();
    expect(hoisted.forgeGetPR).not.toHaveBeenCalled();
    expect(r.panel.value!.selectedPr.value?.number).toBe(7);
    blocked.value = null;
    await r.refresh();
    expect(hoisted.forgeGetPR).toHaveBeenCalled();
    r.show(null);
  });

  it("refresh without a panel or an open PR makes no call", async () => {
    const r = usePrPaneRepo();
    await r.refresh();
    r.show(A);
    await r.refresh();
    expect(ghPrDetail).not.toHaveBeenCalled();
    r.show(null);
  });
});
