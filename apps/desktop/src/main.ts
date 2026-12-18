import App from "./App.vue";
import { createGitWandApp } from "./bootstrap";
import { storedInterface } from "./utils/interfaceSwitch";
import { restoreTerminalSessions } from "./composables/terminalOutput";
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
Promise.resolve(root).then((r) => {
  createGitWandApp(r).mount("#app");
  // GitWand 4 rollout: which interface this window opened in (lazy, opt-out honoured in Rust).
  void import("./utils/uiTelemetry").then((m) => m.trackUiOpened(r === App ? "classic" : "workspace"));
});
