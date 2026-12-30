/**
 * Every name a dev-server route takes from a request, for `repoGate.test.ts`:
 * what the gate of `devRepoGate.mjs` cannot see must be written down.
 *
 * It reads the syntax tree, not the text, and follows a value where it goes:
 * destructurings, other names, loops, callbacks and calls, in the dev-server
 * and in the modules beside it. A name inside a value is `rows[].repo`.
 *
 * A use of the *whole* body it cannot follow is `opaque`: it could hide any
 * name. What it does not see: a value put in an object of its own
 * (`{ task }`) or given to a package, then read under a name there.
 */
import ts from "typescript";

export interface RequestScan {
  /** Per route, the names it takes. */
  names: Map<string, string[]>;
  /** The code of each route, helpers included. */
  code: Map<string, string>;
  /** Uses of a whole body or query that may hide a name, one line each. */
  opaque: string[];
}

const SERVER = "/dev-server.mjs";
/** Array methods whose callback gets an element, and those that give the same rows. */
const PER_ROW = new Set(["map", "flatMap", "filter", "forEach", "find", "findIndex", "some", "every", "sort"]);
const SAME_ROWS = new Set(["filter", "slice", "concat", "sort", "reverse"]);
/** They read the request for the others. */
const PLUMBING = new Set(["handleRequest", "readBody", "rawBody"]);

type Fn = ts.FunctionLikeDeclaration;

/**
 * `source` is the dev-server's; `readModule` gives the module a relative
 * import names, or undefined.
 */
export function scanRequests(
  source: string,
  routes: string[],
  readModule: (path: string) => string | undefined = () => undefined,
): RequestScan {
  const read = (path: string) => (path === SERVER ? source : path.endsWith(".mjs") ? readModule(path.slice(1)) : undefined);
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext };
  const program = ts.createProgram([SERVER], options, {
    getSourceFile: (path) => {
      const text = read(path);
      return text === undefined ? undefined : ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
    },
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (path) => read(path) !== undefined,
    readFile: read,
    resolveModuleNameLiterals: (literals) =>
      literals.map(({ text }) => ({
        resolvedModule:
          text.startsWith("./") && text.endsWith(".mjs") ? { resolvedFileName: text.slice(1), extension: ts.Extension.Mjs } : undefined,
      })),
  });
  const checker = program.getTypeChecker();
  const server = program.getSourceFile(SERVER)!;

  // ── What each name stands for ──
  const symbolOf = (id: ts.Identifier): ts.Symbol | undefined => {
    const symbol = ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const isMemberName = (id: ts.Identifier) =>
    (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) ||
    (ts.isPropertyAssignment(id.parent) && id.parent.name === id) ||
    (ts.isBindingElement(id.parent) && id.parent.propertyName === id);
  const uses = new Map<ts.Symbol, ts.Identifier[]>();
  const each = (node: ts.Node, see: (n: ts.Node) => void) => {
    see(node);
    ts.forEachChild(node, (child) => each(child, see));
  };
  for (const file of program.getSourceFiles()) {
    each(file, (n) => {
      if (!ts.isIdentifier(n) || isMemberName(n)) return;
      const symbol = symbolOf(n);
      if (symbol) uses.set(symbol, [...(uses.get(symbol) ?? []), n]);
    });
  }
  const unwrapped = (node: ts.Node): ts.Node => (ts.isParenthesizedExpression(node) ? unwrapped(node.expression) : node);
  /** The function an expression names or is. */
  const functionOf = (given: ts.Node): Fn | undefined => {
    const node = unwrapped(given);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
    const declared = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined;
    if (!declared) return undefined;
    if (ts.isFunctionDeclaration(declared)) return declared;
    return ts.isVariableDeclaration(declared) && declared.initializer ? functionOf(declared.initializer) : undefined;
  };
  /** The place of the parameter an expression names, in its function. */
  const parameterOf = (node: ts.Node): { fn: Fn; at: number } | undefined => {
    const declared = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined;
    if (!declared || !ts.isParameter(declared)) return undefined;
    const fn = declared.parent as Fn;
    return { fn, at: fn.parameters.indexOf(declared) };
  };
  const inside = (node: ts.Node, parent: ts.Node) =>
    node.getSourceFile() === parent.getSourceFile() && node.pos >= parent.pos && node.end <= parent.end;

  // ── The code of each route ──
  const regions = new Map<string, ts.Node[]>(routes.map((route) => [route, []]));
  const tables = new Map<ts.Symbol, string[]>();
  /** The outermost `if` around a node, or the node. */
  const handlerAround = (node: ts.Node): ts.Node => {
    let found: ts.Node = node;
    for (let n: ts.Node = node; n.parent; n = n.parent) if (ts.isIfStatement(n)) found = n;
    return found;
  };
  each(server, (n) => {
    if (ts.isRegularExpressionLiteral(n)) {
      const group = /\\\/api\\\/\(([a-z0-9|-]+)\)/.exec(n.text)?.[1]!.split("|") ?? [];
      for (const name of group) regions.get(`/api/${name}`)?.push(handlerAround(n));
    }
    if (!ts.isStringLiteral(n) || !regions.has(n.text)) return;
    const code = regions.get(n.text)!;
    code.push(handlerAround(n));
    if (!ts.isPropertyAssignment(n.parent) || n.parent.name !== n) return;
    code.push(n.parent);
    const table = n.parent.parent.parent;
    if (ts.isVariableDeclaration(table) && ts.isIdentifier(table.name)) {
      const symbol = symbolOf(table.name)!;
      tables.set(symbol, [...(tables.get(symbol) ?? []), n.text]);
    }
  });
  for (const [table, served] of tables) {
    for (const use of uses.get(table) ?? []) {
      const around = handlerAround(use);
      if (ts.isIfStatement(around)) for (const route of served) regions.get(route)!.push(around);
    }
  }

  const opaque = new Set<string>();
  const hides = (node: ts.Node) => {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    opaque.add(file.text.split("\n")[line]!.trim());
  };
  /** A call that reads one name of a query, given its `searchParams`. */
  const queryRead = (n: ts.Node): ts.CallExpression | undefined => {
    const method = n.parent.parent;
    if (!ts.isPropertyAccessExpression(n.parent) || n.parent.name !== n || !ts.isPropertyAccessExpression(method)) return undefined;
    const call = method.parent;
    return ts.isCallExpression(call) && call.expression === method && ["get", "getAll", "has"].includes(method.name.text) ? call : undefined;
  };
  /** `searchParams`, by whatever way it is named. */
  const namesQuery = (n: ts.Node) => (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === "searchParams";
  // The other ways to a body or a query, wherever they are.
  each(server, (n) => {
    if (namesQuery(n) && !queryRead(n)) hides(n);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["rawBody", "readCappedBody"].includes(n.expression.text)) hides(n);
    if (ts.isForOfStatement(n) && ts.isIdentifier(n.expression) && n.expression.text === "req") hides(n);
    if (!ts.isPropertyAccessExpression(n) || !ts.isIdentifier(n.expression)) return;
    const from = n.expression.text;
    const name = n.name.text;
    if (from === "url" && ["search", "href"].includes(name)) hides(n);
    if (from !== "req" || ["method", "headers", "socket", "givenCwd", "resume"].includes(name)) return;
    const event = name === "on" && ts.isCallExpression(n.parent) ? n.parent.arguments[0] : undefined;
    if (!(event && ts.isStringLiteral(event) && event.text === "close")) hides(n);
  });

  // ── What is read ──
  const names = new Map<string, string[]>();
  const code = new Map<string, string>();
  for (const [route, region] of regions) {
    // The functions it calls, and those they call.
    const parts = new Set<ts.Node>(region);
    for (const part of parts) {
      each(part, (n) => {
        const fn = ts.isIdentifier(n) && !isMemberName(n) ? functionOf(n) : undefined;
        if (fn && !(ts.isFunctionDeclaration(fn) && PLUMBING.has(fn.name?.text ?? ""))) parts.add(fn);
      });
    }
    const taken = new Set<string>();
    const followed = new Set<string>();

    const bind = (name: ts.BindingName, path: string) => {
      if (ts.isIdentifier(name)) {
        const symbol = symbolOf(name);
        for (const use of (symbol && uses.get(symbol)) ?? []) if (use !== name) follow(use, path);
        return;
      }
      for (const element of name.elements) {
        if (ts.isOmittedExpression(element)) continue;
        const key = element.propertyName ?? element.name;
        if (element.dotDotDotToken) bind(element.name, path);
        else if (ts.isArrayBindingPattern(name)) bind(element.name, `${path}[]`);
        else if (ts.isIdentifier(key) || ts.isStringLiteral(key)) bind(element.name, take(path, key.text));
        else hides(element);
      }
    };
    const take = (path: string, name: string) => {
      const full = path ? `${path}.${name}` : name;
      taken.add(full);
      return full;
    };
    /** The value goes to the `at`-th argument of `call`. */
    const give = (call: ts.CallExpression, at: number, path: string) => {
      const fn = functionOf(call.expression);
      if (fn) {
        const parameter = fn.parameters[at];
        if (parameter) bind(parameter.name, path);
        return;
      }
      // A callback of the function this is in: the ones its callers pass.
      const callback = parameterOf(call.expression);
      if (callback) {
        for (const [caller, passed] of callsOf(callback.fn, callback.at)) {
          const given = passed && functionOf(passed);
          const parameter = given?.parameters[at];
          if (parameter) bind(parameter.name, path);
          else if (!given && path === "") hides(caller);
        }
        return;
      }
      // A row of a route table: a part of its own route.
      const table = ts.isElementAccessExpression(call.expression) ? call.expression.expression : undefined;
      if (table && ts.isIdentifier(table) && tables.has(symbolOf(table)!)) {
        for (const part of region) {
          if (!ts.isPropertyAssignment(part)) continue;
          const parameter = functionOf(part.initializer)?.parameters[at];
          if (parameter) bind(parameter.name, path);
        }
        return;
      }
      if (path === "") hides(call);
    };
    /** The calls of `fn` in this route, with their `at`-th argument. */
    const callsOf = (fn: Fn, at: number): [ts.CallExpression, ts.Expression | undefined][] => {
      const calls: [ts.CallExpression, ts.Expression | undefined][] = [];
      for (const part of parts) {
        each(part, (n) => {
          if (ts.isCallExpression(n) && functionOf(n.expression) === fn) calls.push([n, n.arguments[at]]);
        });
      }
      return calls;
    };
    /** Where the value `node`, read at `path` ("" is the body itself), goes. */
    const follow = (node: ts.Node, path: string): void => {
      const key = `${node.getSourceFile().fileName}:${node.pos}:${node.end}:${node.kind}:${path}`;
      if (followed.has(key)) return;
      followed.add(key);
      const up = node.parent;
      if (ts.isParenthesizedExpression(up) || ts.isAwaitExpression(up)) return follow(up, path);
      if (ts.isPropertyAccessExpression(up)) {
        const name = up.name.text;
        const call = ts.isCallExpression(up.parent) && up.parent.expression === up ? up.parent : undefined;
        if (path && call && (PER_ROW.has(name) || SAME_ROWS.has(name))) {
          const parameter = PER_ROW.has(name) && call.arguments[0] ? functionOf(call.arguments[0])?.parameters[0] : undefined;
          if (parameter) bind(parameter.name, `${path}[]`);
          if (SAME_ROWS.has(name)) follow(call, path);
          return;
        }
        // The promise of a body: `then` gives it to its callback, the others
        // give it back.
        if (path === "" && call && (name === "catch" || name === "finally")) return follow(call, path);
        if (path === "" && call && name === "then") {
          const callback = call.arguments[0] && functionOf(call.arguments[0]);
          if (!callback) return hides(call);
          const parameter = callback.parameters[0];
          // A callback that returns the body is a use it cannot follow: refused.
          if (parameter) bind(parameter.name, path);
          return;
        }
        return follow(up, take(path, name));
      }
      if (ts.isElementAccessExpression(up)) {
        if (up.expression !== node) return;
        if (ts.isStringLiteralLike(up.argumentExpression)) return follow(up, take(path, up.argumentExpression.text));
        return path ? follow(up, `${path}[]`) : hides(up);
      }
      if (ts.isVariableDeclaration(up)) return bind(up.name, path);
      if (ts.isForOfStatement(up) && ts.isVariableDeclarationList(up.initializer)) {
        return bind(up.initializer.declarations[0]!.name, `${path}[]`);
      }
      if (ts.isBinaryExpression(up)) {
        const operator = up.operatorToken.kind;
        if (operator === ts.SyntaxKind.EqualsToken) {
          if (up.left === node) return;
          if (ts.isIdentifier(up.left)) return bind(up.left, path);
        }
        if (operator === ts.SyntaxKind.AmpersandAmpersandToken && up.left === node) return;
        if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(operator)) {
          return follow(up, path);
        }
        if (path === "" && operator === ts.SyntaxKind.EqualsToken) hides(up);
        return;
      }
      if (ts.isConditionalExpression(up)) return up.condition === node ? undefined : follow(up, path);
      if (ts.isSpreadAssignment(up)) return follow(up.parent, path);
      if (ts.isCallExpression(up) && up.expression !== node) return give(up, up.arguments.indexOf(node as ts.Expression), path);
      // A test of whether there is one shows no name.
      if (ts.isTypeOfExpression(up) || ts.isPrefixUnaryExpression(up) || ts.isIfStatement(up)) return;
      if (path === "") hides(up);
    };

    for (const part of parts) {
      each(part, (n) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "readBody") follow(n, "");
        if (!namesQuery(n)) return;
        const call = queryRead(n);
        if (!call) return hides(n);
        const asked = call.arguments[0]!;
        if (ts.isStringLiteralLike(asked)) return void take("", asked.text);
        // `const q = (name) => url.searchParams.get(name)`: what `q` is called with.
        const parameter = parameterOf(asked);
        if (!parameter) return hides(n);
        for (const [caller, name] of callsOf(parameter.fn, parameter.at)) {
          if (name && ts.isStringLiteralLike(name)) take("", name.text);
          else hides(caller);
        }
      });
    }
    names.set(route, [...taken]);
    code.set(route, [...parts].map((part) => part.getText()).join("\n"));
  }
  return { names, code, opaque: [...opaque].sort() };
}
