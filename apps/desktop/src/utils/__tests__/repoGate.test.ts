/**
 * The dev-server's gate and the Rust guard hold the same list, and no route
 * takes a folder the gate does not see.
 *
 * The Rust side is `src-tauri/src/ipc_guard_tests.rs`; what the gate answers is
 * tested in `tests/parity/repo-gate.test.mjs`.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { COMMAND_REGISTRY } from "../commandRegistry";
import { findDevServerRoutes } from "../commandRegistryParse";
import { scanRequests, type RequestScan } from "./repoGateScan";
// @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
import * as gate from "../../../devRepoGate.mjs";

const PENDING_ROUTES: Set<string> = gate.PENDING_ROUTES;
const EXEMPT_FOLDERS: Map<string, string> = gate.EXEMPT_FOLDERS;
const STREAM_ROUTES: Set<string> = gate.STREAM_ROUTES;

const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf-8");
const server = read("dev-server.mjs");
const routes = findDevServerRoutes(server);

/** The names in the `PENDING` list of the Rust guard. */
function pendingCommands(): string[] {
  const list = /const PENDING: &\[&str\] = &\[([^\]]*)\]/.exec(read("src-tauri/src/ipc_guard_tests.rs"));
  expect(list, "no PENDING list in ipc_guard_tests.rs").not.toBeNull();
  return [...list![1]!.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
}

const readModule = (path: string) => (existsSync(resolve(root, path)) ? read(path) : undefined);

/** Same rule as `names_a_folder` in the Rust guard, for camelCase names too. */
const namesAFolder = (name: string) =>
  /cwd|dir|folder|repo|root|dest|worktree|checkout|workspace|project/i.test(name) ||
  name.split(/_|(?=[A-Z])/).some((word) => /^paths?$/i.test(word));

/** The folders a route takes that the gate cannot see, as `route name`. */
function unseenFolders({ names }: RequestScan): string[] {
  return [...names].flatMap(([route, taken]) => {
    const beside = taken.includes("cwd");
    // Like a command in `PENDING`: read once its `cwd` is checked.
    if (beside && PENDING_ROUTES.has(route)) return [];
    const last = (name: string) => name.split(".").pop()!.replaceAll("[]", "");
    const found = taken.filter((name) => name !== "cwd" && namesAFolder(last(name)) && !(beside && last(name) === "path"));
    // The rows of a folder already named say nothing more.
    return found.filter((name) => !found.some((f) => name.startsWith(`${f}.`) || name.startsWith(`${f}[]`))).map((name) => `${route} ${name}`);
  });
}

/** Uses of a whole body or query the scan cannot follow, and why each hides no name. */
const OPAQUE: Record<string, string> = {
  'const missing = ["cwd", ...(wantsDiff ? ["path", "mergeBase"] : [])].filter((name) => q(name) === null);':
    "names listed on that very line, all read again below",
  "const bytes = await rawBody(req).catch(() => Buffer.alloc(0));": "readCappedBody, whose only caller is listed here",
  "const read = await readCappedBody(req, AGENT_PERMISSION_ANSWER_MAX_BODY);": "a request id, a decision and a reason",
  "parsedBodies.set(req, rawBody(req).then((raw) => (raw.length ? JSON.parse(raw.toString(\"utf8\")) : {})));": "readBody itself",
  'req.on("data", (chunk) => chunks.push(chunk));': "rawBody itself",
  'req.on("end", () => resolve(Buffer.concat(chunks)));': "rawBody itself",
  'req.on("error", reject);': "rawBody itself",
  "const url = new URL(req.url, `http://localhost:${PORT}`);": "the `url` every route reads",
  'const given = String(req.path ?? "").trim();': "checkWorktreePlace: the fields of a creation, not the request",
};

const scan = scanRequests(server, routes, readModule);

describe("the dev-server's gate", () => {
  it("leaves out exactly the routes of the commands that still take any folder", () => {
    const wanted = pendingCommands().flatMap((command) => COMMAND_REGISTRY[command]?.route ?? []);
    expect([...PENDING_ROUTES].sort()).toEqual([...new Set(wanted)].sort());
    const served = new Set(routes);
    expect([...PENDING_ROUTES].filter((route) => !served.has(route))).toEqual([]);
  });

  it("leaves out no route that a checked command answers too", () => {
    const pending = new Set(pendingCommands());
    const shared = Object.entries(COMMAND_REGISTRY)
      .filter(([command, { route }]) => route && PENDING_ROUTES.has(route) && !pending.has(command))
      .map(([command]) => command);
    expect(shared).toEqual([]);
  });

  it("sees every folder, or says what checks it", () => {
    expect(
      unseenFolders(scan).filter((entry) => !EXEMPT_FOLDERS.has(entry)),
      "The gate checks `cwd` only. Name the folder `cwd`, or say in EXEMPT_FOLDERS what checks it",
    ).toEqual([]);
  });

  it("exempts only folders that need it, with a reason", () => {
    const needed = new Set(unseenFolders(scan));
    for (const [entry, reason] of EXEMPT_FOLDERS) {
      expect(needed.has(entry), `${entry} needs no exemption`).toBe(true);
      expect(reason.trim().split(/\s+/).length, entry).toBeGreaterThanOrEqual(5);
    }
  });

  it("does not run for one route only, which takes no folder", () => {
    expect(scan.names.get("/api/image-proxy")).toEqual(["u"]);
  });

  it("answers in events exactly where the route does", () => {
    const streams = [...scan.code]
      .filter(([, code]) => /"Content-Type": "text\/event-stream"|devSseHeaders\(req\)|openedDirOfStream\(/.test(code))
      .map(([route]) => route);
    expect(streams.sort()).toEqual([...STREAM_ROUTES].sort());
  });
});

describe("the scan of the routes", () => {
  it("follows every whole body and query to the names read in it", () => {
    expect(scan.opaque, "This may hide a folder: read each name on its own, or say in OPAQUE why it hides none").toEqual(
      Object.keys(OPAQUE).sort(),
    );
  });

  it("finds the code of every route", () => {
    expect(scan.code.size).toBeGreaterThanOrEqual(270);
    expect([...scan.code].filter(([, code]) => code.length < 10)).toEqual([]);
    // One of each way a route is declared.
    for (const route of ["/api/git-status", "/api/task-rename", "/api/git-restack", "/api/gh-list-labels", "/api/gitea-list-prs"]) {
      expect(scan.names.get(route), route).toContain("cwd");
    }
  });

  /** One route per entry, `/api/r0`, `/api/r1`…, whose code is these lines. */
  const sample = (handlers: string[], top = "", modules: Record<string, string> = {}) => {
    const source = [
      top,
      "async function readBody(req) { return {}; }",
      "async function handleRequest(req, res, url) {",
      ...handlers.map((code, i) => `  if (url.pathname === "/api/r${i}") {\n${code}\n  }`),
      "}",
    ].join("\n");
    return scanRequests(source, handlers.map((_, i) => `/api/r${i}`), (path) => modules[path]);
  };

  it.each<[string, string, string, string?]>([
    ["the query", 'const dir = url.searchParams.get("folder"); const brace = "{";', "folder"],
    ["a query helper", 'const q = (name) => url.searchParams.get(name); run(q("repo"));', "repo"],
    ["a destructuring", "const { url: u, parentDir } = await readBody(req);", "parentDir"],
    ["a renamed one", "const { checkout: here = null } = await readBody(req);", "checkout"],
    ["a body in a variable", "const body = await readBody(req); run(body.taskPath);", "taskPath"],
    ["a destructuring of that variable", "const body = await readBody(req); const { repo } = body;", "repo"],
    ["any name for it", "const given = await readBody(req); run(given?.worktree);", "worktree"],
    ["a later assignment", "let body; body = (await readBody(req)) ?? {}; run(body.project);", "project"],
    ["the rest of a destructuring", "const { id, ...all } = await readBody(req); run(all.repo);", "repo"],
    ["a name in brackets", 'const body = await readBody(req); run(body["repo"]);', "repo"],
    ["a copy", "const body = { ...(await readBody(req)) }; run(body.repo);", "repo"],
    ["a name inside a value", "const { task } = await readBody(req); run(task.taskPath);", "task.taskPath"],
    ["a cwd inside a value", "const { task: { cwd } } = await readBody(req);", "task.cwd"],
    ["the rows of a loop", "const { items = [] } = await readBody(req); for (const i of items) run(i.cwd);", "items[].cwd"],
    ["the rows of a callback", "const b = await readBody(req); b.items.filter(Boolean).map(({ repo }) => run(repo));", "items[].repo"],
    ["a function given the body", "devFoo(await readBody(req));", "repo", "function devFoo({ repo }) {}"],
    ["a function given a value", "const { task } = await readBody(req); devFoo(1, task);", "task.cwd", "function devFoo(n, t) { run(t.cwd); }"],
    ["a helper", "return serve(req, url);", "repo", 'function serve(req, url) { return url.searchParams.get("repo"); }'],
    ["a helper of a helper", "return one(req);", "folder", "function one(req) { return two(req); } async function two(req) { const { folder } = await readBody(req); }"],
    ["an arrow function", "return serve(req);", "folder", "const serve = async (req) => { const { folder } = await readBody(req); };"],
    ["a callback given the body", "return serve(req, (b) => b.dir);", "dir", "async function serve(req, handler) { const body = await readBody(req); return handler(body); }"],
    ["a promise of the body", "readBody(req).then(({ repo }) => run(repo));", "repo"],
    ["a promise in a variable", "const given = readBody(req); given.then((b) => run(b.repo));", "repo"],
    ["a promise that may fail", "const { repo } = await readBody(req).catch(() => ({}));", "repo"],
    ["a function given to the promise", "readBody(req).then(devFoo);", "repo", "function devFoo({ repo }) {}"],
    ["another module", "const body = await readBody(req); devFoo(body);", "repo", 'import { devFoo } from "./dev-foo.mjs";'],
  ])("names a folder taken through %s", (_, code, name, top) => {
    const found = sample([code], top, { "dev-foo.mjs": "export function devFoo(o) { return o.repo; }" });
    expect(unseenFolders(found)).toEqual([`/api/r0 ${name}`]);
    expect(found.opaque).toEqual([]);
  });

  it("names a second folder beside a checked one, but no file of it", () => {
    const found = sample([
      "const { cwd, path } = await readBody(req);",
      "const { cwd, comments } = await readBody(req); for (const c of comments) run(c.path);",
      "const { cwd, repo } = await readBody(req);",
      "const { cwd, paths } = await readBody(req);",
    ]);
    expect(unseenFolders(found)).toEqual(["/api/r2 repo", "/api/r3 paths"]);
  });

  it.each([
    "run(body);",
    "JSON.stringify(body);",
    "run(body[name]);",
    "for (const key of Object.keys(body)) run(key);",
    "return body;",
    "run([body]);",
    "run({ body });",
    "run(url.searchParams);",
    "run(Object.fromEntries(url.searchParams));",
    "run(url.searchParams.get(name));",
    'const { searchParams } = url; run(searchParams.get("repo"));',
    'const { searchParams: q } = url; run(q.get("repo"));',
    'const q = url.searchParams; run(q.get("repo"));',
    'run(url["searchParams"].get("repo"));',
    "readBody(req).then(run);",
    "run(await readBody(req).then((b) => b));",
    "run(url.search);",
    "run(rawBody(req));",
    'req.on("data", run);',
    "for await (const chunk of req) run(chunk);",
  ])("does not let a use it cannot follow pass: %s", (code) => {
    expect(sample([`const body = await readBody(req);\n${code}`]).opaque).toEqual([code]);
  });

  it("sees a query taken apart before any route", () => {
    const top = 'function start(url) {\nconst { searchParams } = url;\nconst q = url.searchParams;\n}';
    expect(sample(["run();"], top).opaque).toEqual(["const q = url.searchParams;", "const { searchParams } = url;"]);
  });
});
