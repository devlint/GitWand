import { telemetryTrackUi } from "./backend-ai";

/**
 * The GitWand 4 rollout events: which interface a window opens in, and every
 * switch between the two with the control it came from. Same anonymous
 * channel and opt-out as the launch event (`commands/telemetry.rs`, which
 * accepts only these values); nothing is sent outside the packaged app.
 *
 * Imported lazily (by `main.ts` through `import()`, and by the switch, itself
 * lazy): it stays out of the main chunk.
 */
export type UiMode = "classic" | "workspace";
/** The header's "V4 beta" button, Settings › Preview, the workspace's way back, or its start-failure screen. */
export type UiSwitchFrom = "header" | "settings" | "workspace" | "crash";

/** Remembers, for the life of the window, the interface already reported: a plain reload (Cmd+R) is not a new opening. */
const REPORTED_KEY = "gitwand-ui-opened";

export async function trackUiOpened(mode: UiMode, storage: Pick<Storage, "getItem" | "setItem"> | null = sessionStore()): Promise<void> {
  try {
    if (storage?.getItem(REPORTED_KEY) === mode) return;
    storage?.setItem(REPORTED_KEY, mode);
  } catch {
    // No storage: report every load.
  }
  await telemetryTrackUi("ui_opened", mode).catch(() => {});
}

export async function trackUiSwitched(to: UiMode, from: UiSwitchFrom): Promise<void> {
  await telemetryTrackUi("ui_switched", to, from).catch(() => {});
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
