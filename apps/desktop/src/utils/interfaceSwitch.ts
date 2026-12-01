import { loadSettings } from "../composables/useSettings";

/**
 * Which interface `main.ts` mounts: the workspace only when the preview
 * setting is exactly `true`; anything else is the classic one. No try here:
 * `loadSettings` never throws (unreadable or invalid storage gives the
 * defaults), and this function is in the main chunk, where every byte counts.
 * The switch itself is `switchInterface` (interfaceSwitchAction), kept out of
 * this module so it stays out of the main chunk.
 */
export function storedInterface(): "classic" | "workspace" {
  return loadSettings().workspacePreview === true ? "workspace" : "classic";
}
