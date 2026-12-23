// @vitest-environment jsdom
/** What the dialog says when bringing the work back stopped on conflicts. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, ref, type App } from "vue";

const { state } = vi.hoisted(() => ({ state: { value: {} as Record<string, unknown> } }));
vi.mock("../../composables/useWorktreeMergeBack", () => ({
  useWorktreeMergeBack: () => ({
    state: ref(state.value),
    previewSpec: ref(null),
    canSwitch: ref(false),
    cleanup: ref(null),
    open: vi.fn(),
  }),
}));
import MergeBackDialog from "../MergeBackDialog.vue";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});
async function errors(error: string | null) {
  const outcome = { residualFiles: ["a.png"], operationError: "a.png needs you" };
  state.value = { phase: "residual", mode: "squash", check: null, survivors: [], outcome, committedWip: false, error };
  app = createApp(MergeBackDialog, { cwd: "/r", path: "/r-task", branches: [] });
  app.mount(document.body.appendChild(document.createElement("div")));
  await nextTick();
  return [...document.querySelectorAll(".mbd-error")].map((e) => e.textContent);
}

describe("MergeBackDialog, stopped on conflicts", () => {
  it("shows why it stopped", async () => expect(await errors(null)).toEqual(["a.png needs you"]));
  it("what a later Resume answered replaces it", async () => expect(await errors("not yet")).toEqual(["not yet"]));
});
