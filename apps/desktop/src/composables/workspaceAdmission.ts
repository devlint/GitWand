import { repoAdmissionCheck, repoAdmitListed } from "../utils/backend";
import { reportSessionOnly } from "../utils/sessionOnly";
import { useI18n } from "./useI18n";

/**
 * Before the repositories of a workspace file are used: when one is not
 * opened, the backend reads the file of `dir` itself and asks the user. It
 * lists 25 at most, so it is asked again while an answer opened some and
 * others remain; a refusal ends it. Throws when `dir` is not an opened
 * workspace folder.
 */
export async function admitWorkspaceRepos(dir: string, paths: string[]): Promise<void> {
  const reports = await repoAdmissionCheck(paths);
  if (!reports.some((r) => r.state === "not-opened")) return;
  let opened = reports.filter((r) => r.state === "admitted").length;
  for (;;) {
    const answer = await repoAdmitListed({ reason: "workspace-file", dir }, useI18n().locale.value);
    reportSessionOnly(answer.sessionOnly);
    if (!answer.remaining || answer.admitted.length <= opened) return;
    opened = answer.admitted.length;
  }
}
