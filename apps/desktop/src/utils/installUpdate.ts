import type { Update } from "@tauri-apps/plugin-updater";
import { quitConfirmUpdate } from "./backend";

/** What an update failed at. */
export type UpdateStep = "download" | "install" | "relaunch";

async function step<T>(name: UpdateStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw Object.assign(new Error(`update: ${name} failed: ${err}`), { step: name });
  }
}

/** The update whose download is kept, after a "Later" or a failed relaunch. */
let ready: { update: Update; installed: boolean } | null = null;

/**
 * Downloads `update` unless it already was, asks before what runs is stopped,
 * installs and relaunches. False: "Later" — nothing was installed. An error
 * has the `step` that failed. Loaded by `installUpdate` in `backend.ts`, which
 * runs one at a time.
 */
export async function installUpdate(update: Update, onProgress?: (fraction: number) => void): Promise<boolean> {
  if (ready?.update === update) onProgress?.(1);
  else {
    let downloaded = 0;
    let contentLength = 0;
    await step("download", () =>
      update.download((event) => {
        if (event.event === "Started") contentLength = event.data.contentLength ?? 0;
        else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (contentLength > 0) onProgress?.(downloaded / contentLength);
        }
        // The bar reaches 100% even when the server omits Content-Length.
        else onProgress?.(1);
      }),
    );
    ready = { update, installed: false };
  }

  // The one question: the relaunch below asks nothing.
  if (!(await quitConfirmUpdate())) return false;

  if (!ready.installed) {
    const { update } = ready;
    // Should it fail, the next try downloads again.
    ready = null;
    // On Windows this starts the installer, which ends GitWand and starts the
    // new version: nothing after it runs.
    await step("install", () => update.install());
    ready = { update, installed: true };
    // On macOS, give Gatekeeper up to 3 s to finish its signature/quarantine
    // check on the newly-written binary before we relaunch. Without this delay,
    // relaunch() can throw "operation not permitted".
    const isMac =
      navigator.userAgent.toLowerCase().includes("macos") ||
      (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform?.toLowerCase() === "macos";
    if (isMac) await new Promise<void>((resolve) => setTimeout(resolve, 3000));
  }

  await step("relaunch", async () => (await import("@tauri-apps/plugin-process")).relaunch());
  return true;
}
