#!/usr/bin/env node
/**
 * A stand-in for `opencode`, for the run tests. Copied as `opencode` into a
 * temp `bin/` put first on the dev-server's PATH. No model, no network.
 *
 *  - `--version`: `opencode v2.4.4` (`FAKE_OC_VERSION` overrides it);
 *  - `serve --help`: the loopback flags;
 *  - `serve …`: an HTTP server on 127.0.0.1, port 0, that prints OpenCode's
 *    listening line and requires Basic `opencode:$OPENCODE_PASSWORD` (401
 *    otherwise). Six routes, as the run driver uses them:
 *      GET   /api/event                              the event stream
 *      POST  /api/session                            creates `script.session`
 *      GET   /api/session/<id>                       200 if known, else 404
 *      PATCH /api/session/<id>                       `script.patch` (204), 404 if unknown
 *      POST  /api/session/<id>/prompt                204, then plays a turn
 *      POST  /api/session/<id>/interrupt             204, ends a waiting turn
 *      POST  /api/session/<id>/permission/<pid>/reply 204, wakes a waiting turn
 *      GET   /api/session/active                     the session while a turn plays
 *    A turn is `script.turns[n]` (the last one is reused): events, each sent
 *    as one `data:` frame with `$SID` replaced by the prompted session's id,
 *    ended by an interrupt (`session.execution.interrupted`), and
 *    `{"waitReply": true}`, which waits for a permission reply (or an
 *    interrupt), `{"delayMs": n}`, and `{"otherReplies": "<per id>"}`, a
 *    `permission.replied` as another client of the server would cause, and
 *    `{"closeStreams": true}`, which ends every event stream (as a restart
 *    of OpenCode's bus would).
 *    `{"batch": [events]}` sends several events at once.
 *    `--version` and `serve --help` read the script too: `versionExit` (the
 *    version is printed, then that exit code), `helpEmpty`, `helpExit`.
 *    Other script keys: `ignoreHup` (survive SIGHUP until the SIGKILL),
 *    `getStatus` (GET of a session answers it, `{}`), `listen: false` (never print the listening line),
 *    `exitEarly: true` (exit 4 before listening), `refuseEvents: true`
 *    (`/api/event` answers 500), `dropEventsOnCreate: true` (the create call
 *    ends the event streams and refuses new ones, then answers),
 *    `createDelayMs` and `createStatus` (with `{"message": "boom"}`), `onCreate`
 *    (events sent before the create call answers), `promptStatus` (with
 *    `{"message": "refused"}`), `activeStatus` (the status route answers it, `{}`),
 *    `staleIdleAfterPrompts` (the status route waits for that many prompts, then answers idle),
 *    `holdPromptForStatus: n` (prompt n ends the event streams and is answered only 300 ms after
 *    a status request was answered: a status read that overtakes the prompt),
 *    `ignoreInterrupt` (an interrupt is answered and changes nothing),
 *    `interruptStatus` (an interrupt answers it and changes nothing),
 *    `interruptDelayMs` (an interrupt is answered that much later),
 *    `promptUntilInterrupt` (a prompt is answered only once an interrupt came).
 *    Every request is logged to `$FAKE_OC_LOG` (one JSON line:
 *    method, path, body, whether the auth was right); the first line names
 *    the process (pid, argv, `OPENCODE_DISABLE_PROJECT_CONFIG`, whether a
 *    password and `OPENCODE_SERVER_PASSWORD` were set). The password itself is
 *    never written. Anything that arrives on stdin is logged as `{stdin}`.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
const script = (() => {
  try {
    return JSON.parse(readFileSync(process.env.FAKE_OC_SCRIPT, "utf8"));
  } catch {
    return {};
  }
})();

if (args[0] === "--version") {
  console.log(process.env.FAKE_OC_VERSION || "opencode v2.4.4");
  process.exit(script.versionExit ?? 0);
}
if (args[0] === "serve" && args.includes("--help")) {
  if (!script.helpEmpty) console.log("opencode serve\n\nOptions:\n  --hostname  hostname to listen on\n  --port      port to listen on");
  process.exit(script.helpExit ?? 0);
}
if (args[0] !== "serve") {
  console.error("fake-opencode: unknown command");
  process.exit(2);
}

const log = (entry) => {
  if (process.env.FAKE_OC_LOG) appendFileSync(process.env.FAKE_OC_LOG, JSON.stringify(entry) + "\n");
};

const SID = script.session || "ses_Fake0001";
const known = new Set([...(script.known || [])]);
const turns = script.turns || [[{ type: "session.execution.started", data: { sessionID: "$SID" } }, { type: "session.text.ended", data: { sessionID: "$SID", text: "done" } }, { type: "session.execution.succeeded", data: { sessionID: "$SID" } }]];
const password = process.env.OPENCODE_PASSWORD || "";
const expected = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");

log({
  start: true,
  pid: process.pid,
  argv: args,
  disableProjectConfig: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  hasPassword: password !== "",
  serverPassword: process.env.OPENCODE_SERVER_PASSWORD !== undefined,
  anthropicKey: process.env.ANTHROPIC_API_KEY !== undefined,
});
process.stdin.on("data", (b) => log({ stdin: b.toString("utf8") }));

if (script.exitEarly) process.exit(4);
// Outlives the hang-up until the SIGKILL that follows it (500 ms later).
if (script.ignoreHup) process.on("SIGHUP", () => {});

const streams = new Set();
let refuseEvents = !!script.refuseEvents;
const closeStreams = () => {
  for (const s of streams) s.end();
  streams.clear();
};
let prompts = 0;
let wake = null; // the waiting turn's resume function
let interrupted = false; // the playing turn was interrupted
let earlyReplies = 0; // replies that came before the turn waited for one
let current = SID; // the session of the last prompt
let playing = false; // a turn is being played
let interruptSeen = false; // an interrupt request came in
let statusAnswered = false; // a status request was answered

const send = (event) => {
  const frame = `data: ${JSON.stringify(event).replaceAll('"$SID"', JSON.stringify(current))}\n\n`;
  for (const s of streams) s.write(frame);
};

async function play(turn) {
  playing = true;
  try {
    await playSteps(turn);
  } finally {
    playing = false;
  }
}

async function playSteps(turn) {
  interrupted = false;
  earlyReplies = 0;
  for (const step of turn) {
    await new Promise((r) => setTimeout(r, 15));
    if (interrupted) {
      send({ type: "session.execution.interrupted", data: { sessionID: "$SID" } });
      return;
    }
    if (step.delayMs) {
      await new Promise((r) => setTimeout(r, step.delayMs));
      continue;
    }
    if (step.batch) {
      for (const e of step.batch) send(e);
      continue;
    }
    if (step.closeStreams) {
      closeStreams();
      continue;
    }
    if (step.otherReplies) {
      // Another client of the server answered the request.
      send({ type: "permission.replied", data: { sessionID: "$SID", requestID: step.otherReplies } });
      continue;
    }
    if (step.waitReply) {
      if (earlyReplies > 0) {
        earlyReplies--;
        continue;
      }
      const how = await new Promise((r) => (wake = r));
      wake = null;
      if (how === "interrupt") {
        send({ type: "session.execution.interrupted", data: { sessionID: "$SID" } });
        return;
      }
      continue;
    }
    send(step);
  }
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = { unparsed: raw };
    }
    const auth = req.headers.authorization === expected;
    const path = req.url;
    log({ method: req.method, path, body, auth });
    if (!auth) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end('{"message":"unauthorized"}');
    }
    const json = (status, v) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(v === undefined ? "" : JSON.stringify(v));
    };
    if (req.method === "GET" && path === "/api/event") {
      if (refuseEvents) return json(500, { message: "no events" });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": connected\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST" && path === "/api/session") {
      known.add(SID);
      if (script.dropEventsOnCreate) {
        refuseEvents = true;
        closeStreams();
      }
      for (const e of script.onCreate || []) send(e);
      // The answer after the early events are out, or `createDelayMs` later.
      const answer = () => (script.createStatus ? json(script.createStatus, { message: "boom" }) : json(200, { data: { id: SID, title: body?.title } }));
      setTimeout(answer, script.createDelayMs ?? (script.onCreate ? 50 : 0));
      return;
    }
    if (req.method === "GET" && path === "/api/session/active") {
      statusAnswered = true;
      if (script.activeStatus) return json(script.activeStatus, {});
      if (script.staleIdleAfterPrompts) {
        // answers "idle" only once that many prompts came: a stale answer for the turn they started
        const answer = () => (prompts >= script.staleIdleAfterPrompts ? json(200, { data: {} }) : setTimeout(answer, 5));
        return answer();
      }
      return json(200, { data: playing ? { [current]: { status: "busy" } } : {} });
    }
    let m = /^\/api\/session\/([A-Za-z0-9_]+)$/.exec(path);
    if (m && req.method === "GET" && script.getStatus) return json(script.getStatus, {});
    if (m && req.method === "GET") return known.has(m[1]) ? json(200, { data: { id: m[1] } }) : json(404, { message: "not found" });
    if (m && req.method === "PATCH") return known.has(m[1]) ? json(script.patch || 204) : json(404, { message: "not found" });
    m = /^\/api\/session\/([A-Za-z0-9_]+)\/(prompt|interrupt)$/.exec(path);
    if (m && req.method === "POST") {
      if (m[2] === "interrupt") interruptSeen = true;
      if (m[2] === "prompt" && script.promptUntilInterrupt) {
        const answer = () => (interruptSeen ? json(script.promptStatus || 500, { message: "late" }) : setTimeout(answer, 5));
        return answer();
      }
      if (m[2] === "prompt" && script.promptStatus) return json(script.promptStatus, { message: "refused" });
      if (m[2] === "prompt" && script.holdPromptForStatus === prompts + 1) {
        prompts++;
        closeStreams();
        const answer = () => (statusAnswered ? setTimeout(() => json(204), 300) : setTimeout(answer, 5));
        return answer();
      }
      if (m[2] === "interrupt" && script.interruptStatus) return json(script.interruptStatus, { message: "no" });
      if (m[2] === "interrupt" && script.interruptDelayMs) return void setTimeout(() => json(204), script.interruptDelayMs);
      json(204);
      if (m[2] === "interrupt" && script.ignoreInterrupt) return;
      if (m[2] === "prompt") {
        current = m[1];
        const turn = turns[Math.min(prompts, turns.length - 1)];
        prompts++;
        void play(turn);
      } else {
        interrupted = true;
        if (wake) wake("interrupt");
      }
      return;
    }
    m = /^\/api\/session\/([A-Za-z0-9_]+)\/permission\/([A-Za-z0-9_]+)\/reply$/.exec(path);
    if (m && req.method === "POST") {
      json(204);
      send({ type: "permission.replied", data: { sessionID: "$SID", requestID: m[2] } });
      if (wake) wake("reply");
      else earlyReplies++;
      return;
    }
    json(404, { message: "no route" });
  });
});

server.listen(0, "127.0.0.1", () => {
  if (script.listen === false) return;
  console.log(`server listening on http://127.0.0.1:${server.address().port}`);
});
