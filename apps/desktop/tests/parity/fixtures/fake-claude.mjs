#!/usr/bin/env node
/**
 * A stand-in for `claude`, for the run tests. Copied as `claude` into a temp
 * `bin/` put first on the dev-server's PATH.
 *
 *  - `--help`: names the flags a run needs;
 *  - `auth status --json`: a subscription login;
 *  - otherwise: for each stream-json user message on stdin, echoes it
 *    (`--replay-user-messages`), then prints init, an assistant text and a
 *    result. It stays alive until stdin closes.
 *  - with `FAKE_CLAUDE_PUSH` set, each turn first tries `git push origin HEAD`
 *    in its cwd and prints `{"type":"gitwand-test/push","code":<exit>}`.
 */
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    ["--input-format <format>", "--permission-mode <mode>", "--max-budget-usd <amount>", "--replay-user-messages", "--disallowedTools <tools...>"].join("\n"),
  );
  process.exit(0);
}
if (args[0] === "auth") {
  console.log(JSON.stringify({ authMethod: "claude.ai", apiProvider: "firstParty" }));
  process.exit(0);
}

let turn = 0;
const out = (o) => console.log(JSON.stringify(o));
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  turn++;
  out(JSON.parse(line));
  if (process.env.FAKE_CLAUDE_PUSH) {
    const r = spawnSync("git", ["push", "origin", "HEAD"], { stdio: "ignore" });
    out({ type: "gitwand-test/push", code: r.status });
  }
  out({ type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000001", cwd: process.cwd(), permissionMode: "acceptEdits", apiKeySource: "none" });
  out({ type: "assistant", message: { id: `msg_${turn}`, content: [{ type: "text", text: `answer ${turn}` }] } });
  out({ type: "result", subtype: "success", is_error: false, num_turns: turn, result: `answer ${turn}` });
});
