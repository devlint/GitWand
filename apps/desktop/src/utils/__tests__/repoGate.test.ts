/**
 * The dev-server's gate and the Rust guard hold the same list, and no route
 * takes a folder the gate does not see.
 *
 * The Rust side is `src-tauri/src/ipc_guard_tests.rs`; what the gate answers is
 * tested in `tests/parity/repo-gate.test.mjs`.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { COMMAND_REGISTRY } from "../commandRegistry";
import { findDevServerRoutes } from "../commandRegistryParse";
// @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
import * as gate from "../../../devRepoGate.mjs";

const PENDING_ROUTES: Set<string> = gate.PENDING_ROUTES;
const EXEMPT_ROUTES: Map<string, string> = gate.EXEMPT_ROUTES;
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

/**
 * The code that answers each route, and the helpers it calls that read the
 * request themselves. Cut by the indentation of `handleRequest`'s body: a
 * brace in a string would mislead a count of them.
 */
function handlersOf(source: string): Map<string, string> {
  const helpers = [...source.matchAll(/^(?:async )?function (\w+)\([^]*?^\}$/gm)]
    .map((m) => ({ name: m[1]!, code: m[0] }))
    .filter(({ name, code }) => !["handleRequest", "readBody"].includes(name) && /searchParams|readBody\(req\)/.test(code));
  const lines = source.split("\n");
  const codeOf = (i: number): string => {
    // A row of a route table answers by itself.
    if (/^\s*"\/api\/[a-z0-9-]+": \(/.test(lines[i]!)) return lines[i]!;
    let from = i;
    while (!/^ {4}\S/.test(lines[from]!)) from--;
    let to = from + 1;
    while (!/^ {4}\S/.test(lines[to]!)) to++;
    // The condition may take lines of its own: `    ) {`.
    while (!/^ {4}\}/.test(lines[to]!)) to++;
    return lines.slice(from, to).join("\n");
  };
  const handlers = new Map<string, string>();
  for (const route of findDevServerRoutes(source)) {
    const name = route.slice("/api/".length);
    const code = lines
      .flatMap((line, i) => {
        if (!/^ {4}/.test(line) || /^\s*(\/\/|\*)/.test(line)) return [];
        const group = /\\\/api\\\/\(([a-z0-9|-]+)\)/.exec(line)?.[1]!.split("|") ?? [];
        return line.includes(`"${route}"`) || group.includes(name) ? [codeOf(i)] : [];
      })
      .join("\n");
    const called = helpers.filter((h) => new RegExp(`\\b${h.name}\\(`).test(code));
    handlers.set(route, [code, ...called.map((h) => h.code)].join("\n"));
  }
  return handlers;
}

/** The names under which a handler reads something from the query or the body. */
function namesRead(code: string): string[] {
  const names = [...code.matchAll(/(?:searchParams\.get|\bq)\("(\w+)"\)/g)].map((m) => m[1]!);
  for (const m of code.matchAll(/const \{([^}]*)\} = await readBody\(req\)/g)) {
    // `path: wtPath`, `dir = ""`: the name in the body comes first.
    names.push(...m[1]!.split(",").map((part) => part.trim().split(/[\s:=]/)[0]!).filter(Boolean));
  }
  names.push(...[...code.matchAll(/(?:\b(?:b|body|payload)|\(await readBody\(req\)\))\??\.(\w+)/g)].map((m) => m[1]!));
  return [...new Set(names)];
}

/** Same rule as `names_a_folder` in the Rust guard, for camelCase names too. */
const namesAFolder = (name: string) =>
  /cwd|dir|folder|repo|root|dest/i.test(name) || name.split(/_|(?=[A-Z])/).some((word) => /^paths?$/i.test(word));

/** The folders a route takes that the gate cannot see. */
function unseenFolders(source: string): string[] {
  return [...handlersOf(source)].flatMap(([route, code]) => {
    const names = namesRead(code);
    // Beside a checked `cwd`, a path is one inside it.
    return names.includes("cwd") ? [] : names.filter(namesAFolder).map((name) => `${route} ${name}`);
  });
}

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
    const unseen = unseenFolders(server);
    const unexplained = unseen.filter((entry) => !EXEMPT_ROUTES.has(entry.split(" ")[0]!));
    expect(
      unexplained,
      "The gate checks `cwd` only. Name the folder `cwd`, or say in EXEMPT_ROUTES what checks it",
    ).toEqual([]);
  });

  it("exempts only routes that need it, with a reason", () => {
    const needed = new Set(unseenFolders(server).map((entry) => entry.split(" ")[0]!));
    // Not a folder: a route the gate never runs for.
    needed.add("/api/image-proxy");
    for (const [route, reason] of EXEMPT_ROUTES) {
      expect(needed.has(route), `${route} needs no exemption`).toBe(true);
      expect(PENDING_ROUTES.has(route), route).toBe(false);
      expect(reason.trim().split(/\s+/).length, route).toBeGreaterThanOrEqual(5);
    }
  });

  it("answers in events exactly where the route does", () => {
    const streams = [...handlersOf(server)]
      .filter(([, code]) => /text\/event-stream|devSseHeaders\(req\)|openedDirOfStream\(/.test(code))
      .map(([route]) => route);
    expect(streams.sort()).toEqual([...STREAM_ROUTES].sort());
  });
});

describe("the scan of the routes", () => {
  it("reads every name the server takes from a request", () => {
    // Any other form would hide a name from the scan above.
    const query = server.match(/searchParams(?!\.get\("\w+"\))[^\n]*/g) ?? [];
    expect(query).toEqual(["searchParams.get(name);"]);
    const bodies = [...server.matchAll(/^.*readBody\(req\).*$/gm)]
      .map((m) => m[0].trim())
      .filter((line) => !/^const (\{[^}]*\}|body|b|payload) = await readBody\(req\);$/.test(line));
    expect(bodies).toEqual([
      'const body = req.method === "POST" ? await readBody(req) : {};',
      "function readBody(req) {",
      "const dir = openedDir(req, res, (await readBody(req)).cwd);",
    ]);
  });

  it("finds the code of every route", () => {
    const handlers = handlersOf(server);
    expect(handlers.size).toBeGreaterThanOrEqual(270);
    expect([...handlers].filter(([, code]) => code.length < 10)).toEqual([]);
    // One of each way a route is declared.
    for (const route of ["/api/git-status", "/api/task-rename", "/api/git-restack", "/api/gh-list-labels"]) {
      expect(namesRead(handlers.get(route)!), route).toContain("cwd");
    }
  });

  it("names a folder taken under another name", () => {
    const route = (name: string, ...body: string[]) => [`    if (url.pathname === "/api/${name}") {`, ...body.map((l) => `      ${l}`), "    }"];
    const source = [
      "function serve(req, url) {",
      '  return url.searchParams.get("repo");',
      "}",
      "async function handleRequest(req, res) {",
      ...route("a", 'const dir = url.searchParams.get("folder");', 'const brace = "{";'),
      ...route("b", "const { url: u, parentDir } = await readBody(req);"),
      ...route("c", "const body = await readBody(req);", "run(body.taskPath);"),
      ...route("d", "return serve(req, url);"),
      ...route("e", "const { cwd, path } = await readBody(req);"),
      "}",
    ].join("\n");
    expect(unseenFolders(source)).toEqual(["/api/a folder", "/api/b parentDir", "/api/c taskPath", "/api/d repo"]);
  });
});
