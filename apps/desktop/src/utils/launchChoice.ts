/**
 * What the launch screen of GitWand 4 left behind. `main.ts` shows the screen
 * while `LAUNCH_KEY` is absent, and reads that key by its literal name: it is
 * in the main chunk, this module is not.
 */
export const LAUNCH_KEY = "gitwand-v4-launch";
const PROFILE_KEY = "gitwand-v4-profile";

/** Who the screen speaks to: a first installation, an update from 3.x, someone who already used the preview. */
export type LaunchProfile = "new" | "update" | "already";

/** Written as soon as an interface has mounted once, by `useTheme`. */
const SEEN_BEFORE = "gitwand-theme";

/**
 * Kept from the first time it is worked out: the screen itself writes the
 * theme, and quitting on it must not turn a new installation into an update.
 */
export function launchProfile(workspace: boolean, storage: Storage = localStorage): LaunchProfile {
  const kept = storage.getItem(PROFILE_KEY);
  if (kept === "new" || kept === "update" || kept === "already") return kept;
  const profile = workspace ? "already" : storage.getItem(SEEN_BEFORE) !== null ? "update" : "new";
  storage.setItem(PROFILE_KEY, profile);
  return profile;
}

/** `chosen`: the person picked the interface, on the screen or with a switch; `default`: GitWand did. */
export function noteLaunch(how: "chosen" | "default"): void {
  try {
    localStorage.setItem(LAUNCH_KEY, how);
    localStorage.removeItem(PROFILE_KEY);
  } catch {
    // No storage: nothing is remembered.
  }
}

export function interfaceChoice(): "chosen" | "default" {
  try {
    return localStorage.getItem(LAUNCH_KEY) === "chosen" ? "chosen" : "default";
  } catch {
    return "default";
  }
}
