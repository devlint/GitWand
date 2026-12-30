/** v4: what merging one commit into another would leave in conflict (`predict_merge`). */
import { devFetch, DEV_SERVER, isTauri, tauriInvoke } from "./backend-core";

export interface PredictedConflict {
  path: string;
  /**
   * `text`: `content` holds the diff3 markers. `whole`: a choice between versions (binary,
   * link, submodule, deleted or moved on one side). `too-large`: text that was not read.
   */
  kind: "text" | "whole" | "too-large";
  content: string;
}

export interface MergePrediction {
  /** Anything but `ok`: nothing was simulated, `files` is empty. */
  state: "ok" | "git-too-old" | "merge-driver";
  files: PredictedConflict[];
}

/** Simulates merging `theirs` into `ours`: two full commit ids. Writes nothing in the repository. */
export async function predictMerge(cwd: string, ours: string, theirs: string): Promise<MergePrediction> {
  if (isTauri()) return tauriInvoke<MergePrediction>("predict_merge", { cwd, ours, theirs });
  const res = await devFetch(`${DEV_SERVER}/api/predict-merge?${new URLSearchParams({ cwd, ours, theirs })}`, { method: "GET" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `Failed to predict the merge: ${res.status}`);
  return data as MergePrediction;
}
