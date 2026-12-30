import { openInEditor } from "./backend";

/**
 * Opens `path` (relative to `cwd`) in the external editor: what the classic
 * interface and the workspace's Files mode share. Resolves to the message to
 * show when it failed, null on success.
 */
export async function openInExternalEditor(cwd: string, path: string, editor: string): Promise<string | null> {
  try {
    await openInEditor(cwd, path, editor);
    return null;
  } catch (err) {
    // Tauri rejects with the command's plain `String` error, not an Error.
    return `editor: ${err instanceof Error ? err.message : String(err)}`;
  }
}
