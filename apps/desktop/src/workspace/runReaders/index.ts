import { readClaudeLine } from "./claude";
import { readCodexLine } from "./codex";
import type { RunAgentId } from "../../utils/backend-runs";
import type { RunReader } from "./types";

export type { RunItem, RunOutcome, RunReader } from "./types";

/** The reader for an agent's stream. */
export function readerFor(agent: RunAgentId): RunReader {
  switch (agent) {
    case "claude":
      return readClaudeLine;
    case "codex":
      return readCodexLine;
  }
}
