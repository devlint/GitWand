import App from "./App.vue";
import { createGitWandApp } from "./bootstrap";
import { storedInterface } from "./utils/interfaceSwitch";
import { restoreTerminalSessions } from "./composables/terminalOutput";
import { useFolderHistory } from "./composables/useFolderHistory";
import { useRepoAdmission } from "./composables/useRepoAdmission";
import { useRepoTabs } from "./composables/useRepoTabs";
import type { Component } from "vue";

// The GitWand 4 workspace preview is a lazy chunk; a failed load starts classic.
// Written for size: this file is in the main chunk.
const root: Component | Promise<Component> =
  storedInterface() === "workspace"
    ? import("./workspace/WorkspaceShell.vue").then(
        (m) => m.default,
        (e) => (console.error("[workspace] load failed:", e), App),
      )
    : App;
// Before any tab opens: a window reload puts back the terminals Rust still holds.
void restoreTerminalSessions();
// Asks once to keep access to the folders already known. The interface does not
// wait for the answer; the repositories it restores do (`enter`).
const known = [...useRepoTabs().tabs.value, ...useFolderHistory().history.value].map((e) => e?.path);
void useRepoAdmission().migrateOnce(known);
Promise.resolve(root).then((r) => {
  createGitWandApp(r).mount("#app");
  // What typed text quitting would lose, told to Rust as it changes (lazy).
  // Without it Rust would think there is none: loaded once more, then said.
  const report = () => import("./composables/useQuitReport");
  void report()
    .catch(() => new Promise((r) => setTimeout(r, 1000)).then(report))
    .then((m) => m.useQuitReport())
    .catch((e) => console.error("[quit] typed text is not reported:", e));
  // GitWand 4 rollout: which interface this window opened in (lazy, opt-out honoured in Rust).
  void import("./utils/uiTelemetry").then((m) => m.trackUiOpened(r === App ? "classic" : "workspace"));
});
