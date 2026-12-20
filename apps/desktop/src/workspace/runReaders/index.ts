import { readClaudeLine } from "./claude";
import { readCodexLine } from "./codex";
import { readOpencodeLine } from "./opencode";
import { readVibeLine } from "./vibe";
import type { RunAgentId } from "../../utils/backend-runs";
import type { RunReader, Tokens } from "./types";

export type { RunItem, RunOutcome, RunReader, Tokens } from "./types";

/** The reader for an agent's stream. */
export function readerFor(agent: RunAgentId): RunReader {
  switch (agent) {
    case "vibe":
      return readVibeLine;
    case "opencode":
      return readOpencodeLine;
    case "claude":
      return readClaudeLine;
    case "codex":
      return readCodexLine;
  }
}
