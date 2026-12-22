import { setGitConfig } from "./backend";
import { keptNotice } from "./keptNotice";

const { pending, onNotice } = keptNotice<{ path: string; why: string }>();

/** Has the backend use the Git path of Settings. Refused, it uses the default git: the interface on screen says so. */
export async function applyGitPath(path: string): Promise<void> {
  try {
    await setGitConfig(path);
  } catch (err) {
    pending.value = { path, why: (err as Error)?.message ?? String(err) };
  }
}

export const onGitPathRefused = (show: (path: string, why: string) => void): void =>
  onNotice(({ path, why }) => show(path, why));
