// @vitest-environment jsdom
/**
 * MergeEditor.vue — the "Remember this resolution?" offer after a manual choice
 * is on by default and off with `memoryOffer: false` (the Integration residual).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import MergeEditor from "../MergeEditor.vue";
import type { ConflictFile } from "../../composables/useGitWand";

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const PATH = "src/foo.ts";
const CONTENT = ["head", "<<<<<<< ours", "o", "=======", "t", ">>>>>>> theirs", "tail"].join("\n");

function file(): ConflictFile {
  const h0 = {
    baseLines: [],
    oursLines: ["o"],
    theirsLines: ["t"],
    startLine: 0,
    type: "complex",
    confidence: {
      score: 10,
      label: "low",
      dimensions: { typeClassification: 10, dataRisk: 90, scopeImpact: 0, fileFrequency: 0, baseAvailability: 0 },
      boosters: [],
      penalties: [],
    },
    explanation: "",
    trace: { selected: "complex", steps: [] },
  };
  return {
    path: PATH,
    content: CONTENT,
    result: {
      filePath: PATH,
      mergedContent: null,
      hunks: [h0],
      resolutions: [{ hunk: h0, resolvedLines: [], autoResolved: false, resolutionReason: "manual" }],
      stats: { totalConflicts: 1, autoResolved: 0, remaining: 1, byType: { complex: 1 } },
      validation: { valid: true, errors: [] },
    } as unknown as ConflictFile["result"],
  } as ConflictFile;
}

let app: App | null = null;
let container: HTMLElement;
let originalRO: typeof ResizeObserver | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  originalRO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
  vi.useRealTimers();
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = originalRO;
});

async function chooseCurrent(extra: Record<string, unknown>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(defineComponent({ setup: () => () => h(MergeEditor, { file: file(), ...extra }) }));
  app.mount(container);
  await nextTick();
  const link = container.querySelector<HTMLAnchorElement>(".inline-action--current");
  expect(link, "the manual choice is offered").not.toBeNull();
  link!.click();
  await vi.advanceTimersByTimeAsync(300);
  await nextTick();
}

describe("MergeEditor memory offer", () => {
  it("shows the offer after a manual choice by default", async () => {
    await chooseCurrent({});
    expect(container.querySelector(".me-memory-offer")).not.toBeNull();
  });

  it("shows none with memoryOffer: false", async () => {
    await chooseCurrent({ memoryOffer: false });
    expect(container.querySelector(".me-memory-offer")).toBeNull();
  });
});
