import { createApp } from "vue";
import { useI18n } from "../composables/useI18n";
import { loadSettings, saveSettings } from "../composables/useSettings";
import { launchProfile, noteLaunch } from "../utils/launchChoice";
import { trackLaunchChoice } from "../utils/uiTelemetry";
import { loadWorkspaceStrings } from "../utils/workspaceStrings";
import LaunchScreen, { type LaunchAnswer } from "./LaunchScreen.vue";

/**
 * Shows the launch screen of GitWand 4 in `host`, once, before any interface
 * is mounted: the choice needs no reload and there is no session to close.
 * Resolves when it is answered. A screen that fails resolves too and leaves
 * the settings as they were: it must never stand between a person and their app.
 */
export async function runLaunch(host: string | Element = "#app"): Promise<void> {
  const workspace = loadSettings().workspacePreview === true;
  const profile = launchProfile(workspace);
  await loadWorkspaceStrings(useI18n().locale.value);
  const answer = await new Promise<LaunchAnswer | null>((resolve) => {
    const app = createApp(LaunchScreen, {
      profile,
      onDone: (a: LaunchAnswer) => {
        app.unmount();
        resolve(a);
      },
    });
    app.config.errorHandler = (err) => {
      console.error("[launch]", err);
      app.unmount();
      resolve(null);
    };
    app.mount(host);
  });
  if (!answer) return noteLaunch("default");
  const { mode, later, picked } = answer;
  // "Later" leaves the interface as it was: the classic one.
  if (!later) saveSettings({ ...loadSettings(), workspacePreview: mode === "workspace" });
  // A new installation that only pressed the button took what GitWand proposed.
  noteLaunch(!later && (picked || profile !== "new") ? "chosen" : "default");
  void trackLaunchChoice(later ? "classic" : mode, later ? "later" : profile);
}
