import { parse } from "acorn";

/**
 * Whether a `next.config.*` sets `output: "export"` (a static export, built into `out/`): Next.js as a static build, not a
 * server. Read from the config's syntax tree, not by scanning its text: TypeScript is stripped with Bun's own transpiler
 * (the control plane runs on Bun) and the JavaScript is parsed with acorn (small, maintained, no dependencies, and the
 * parser webpack, Rollup and ESLint's espree are built on), so strings, template literals (nested ones too), comments
 * and regular expressions can never be mistaken for the setting.
 *
 * What counts (the config that is exported, found from `export default`, `module.exports = …`, `exports.default = …` or
 * `export { x as default }`):
 *  - an object literal with a property `output` (or `"output"`) whose value is the string `"export"` (a quoted or
 *    template literal without substitutions too), the last one winning (`{ output: "x", ...rest }` follows `rest`);
 *  - a `const`/`let`/`var` the export refers to (`const nextConfig = {…}; export default nextConfig`), also behind a
 *    wrapper call (`withBundleAnalyzer(nextConfig)`, `defineConfig(…)`: its arguments are read), a function returning
 *    one (an arrow with an object body, or a function whose last top-level `return` returns it), and `...spread` objects;
 *  - a top-level assignment `nextConfig.output = "export"` (or `module.exports.output = "export"`).
 * Anything else is dynamic and counts as a server (what the build does when the condition turns out false): a
 * conditional or computed value (`process.env.X ? "export" : undefined`, `output: mode`), an assignment inside `if`, a
 * config built by a function call, a getter/setter/method named `output`, and a config object that something else can
 * change behind the analysis' back: aliased inside a function or block (`const c = config; c.output = …`), passed to a
 * call made only for its effect (`Object.assign(config, …);`, `mutate(config);`; console logging excepted), to
 * Object.assign/defineProperty or Reflect anywhere, or with a method called on it. A wrapper whose value is used
 * (`withBundleAnalyzer(config)`) is trusted. A config that can't be parsed counts as a server too, and is logged.
 */
export function nextConfigExportsStatically(fileName: string, source: string): boolean {
  // The analysis runs on the request thread: a bound on the size of what is parsed, and (below) on the work done on it.
  if (source.length > MAX_SOURCE_LENGTH) {
    console.warn(`[server-release] ${fileName} is larger than ${MAX_SOURCE_LENGTH} characters, treating Next.js as a server app`);
    return false;
  }
  let program: Ast;
  try {
    program = parseProgram(fileName, source);
  } catch (err) {
    console.warn(`[server-release] could not parse ${fileName}, treating Next.js as a server app: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  try {
    // The evaluation of the exported config, then one pass over the whole tree (linear, so its own, larger budget) for
    // anything that could change what the evaluation followed.
    const evaluation: Context = { budget: MAX_VISITS, memo: new Map(), reached: new Set() };
    if (configOutput(program, evaluation) !== "export") return false;
    return !hasConditionalOutputAssignment(program, { budget: MAX_WALK, memo: new Map(), reached: evaluation.reached });
  } catch (err) {
    console.warn(`[server-release] could not analyse ${fileName}, treating Next.js as a server app: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** The largest next.config that is read: anything larger is treated as a server app without being parsed. */
const MAX_SOURCE_LENGTH = 256 * 1024;
/** The most syntax nodes one analysis visits; past it the config counts as a server app (logged). */
const MAX_VISITS = 10_000;
/** The most syntax nodes the one linear pass over the whole file visits (a 256 KB file has fewer). */
const MAX_WALK = 300_000;

/** What one analysis shares: the work left, and each declaration's result (a declaration is evaluated once, however often it is referenced). */
interface Context {
  budget: number;
  readonly memo: Map<Ast, Output | "pending">;
  /** The names the evaluation of the exported config followed (its declaration chain, wrappers' arguments, returns). */
  readonly reached: Set<string>;
}

function spend(ctx: Context): void {
  if (--ctx.budget < 0) throw new Error("the analysis went over its budget of syntax nodes");
}

/** Loosely typed syntax tree node (ESTree); only the shapes this file looks at are read. */
interface Ast {
  readonly type: string;
  // biome-ignore lint/suspicious/noExplicitAny: ESTree nodes have many shapes; each is checked by `type` where it is read.
  readonly [key: string]: any;
}

const isTypeScript = (fileName: string): boolean => /\.(?:ts|mts|cts)$/.test(fileName);

function parseProgram(fileName: string, source: string): Ast {
  const code = isTypeScript(fileName) ? new Bun.Transpiler({ loader: "ts" }).transformSync(source) : source;
  const options = { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowHashBang: true } as const;
  try {
    return parse(code, { ...options, sourceType: "module" }) as unknown as Ast;
  } catch (moduleError) {
    // CommonJS written in sloppy mode (`with`, legacy octal) isn't valid as a module: try it as a script.
    try {
      return parse(code, { ...options, sourceType: "script" }) as unknown as Ast;
    } catch {
      throw moduleError;
    }
  }
}

/** "export" when the config's `output` is the string "export", "other" when it is set to anything else, "unset" when it isn't set. */
type Output = "export" | "other" | "unset";

interface Scope {
  readonly parent: Scope | null;
  /** `const x = …` at this level. */
  readonly declared: Map<string, Ast>;
  /** `x.output = …` statements at this level, in order, keyed by the object they set it on (`x`, `module.exports`). */
  readonly assigned: Array<{ readonly target: string; readonly value: Ast }>;
}

const lookup = (scope: Scope | null, name: string): { scope: Scope; init: Ast } | null => {
  for (let s = scope; s !== null; s = s.parent) {
    const init = s.declared.get(name);
    if (init) return { scope: s, init };
  }
  return null;
};

function scopeOf(statements: readonly Ast[], parent: Scope | null): Scope {
  const scope: Scope = { parent, declared: new Map(), assigned: [] };
  for (const statement of statements) {
    const node = statement.type === "ExportNamedDeclaration" && statement.declaration ? (statement.declaration as Ast) : statement;
    if (node.type === "VariableDeclaration") {
      for (const d of node.declarations as Ast[]) {
        if (d.id.type === "Identifier" && d.init) scope.declared.set(d.id.name as string, d.init as Ast);
      }
    } else if (node.type === "ExpressionStatement" && node.expression.type === "AssignmentExpression") {
      const e = node.expression as Ast;
      const target = e.operator === "=" ? outputTarget(e.left as Ast) : null;
      if (target !== null) scope.assigned.push({ target, value: e.right as Ast });
    }
  }
  return scope;
}

const isStringLiteral = (node: Ast, text: string): boolean =>
  (node.type === "Literal" && node.value === text) ||
  (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1 && node.quasis[0].value.cooked === text);

/** `name` for `name.output` (`name["output"]`), `module.exports` for `module.exports.output`; null for anything else. */
function outputTarget(left: Ast): string | null {
  if (left.type !== "MemberExpression") return null;
  const key = left.computed ? (isStringLiteral(left.property as Ast, "output") ? "output" : null) : left.property.name;
  if (key !== "output") return null;
  const object = left.object as Ast;
  if (object.type === "Identifier") return object.name as string;
  return isModuleExports(object) ? "module.exports" : null;
}

const isModuleExports = (node: Ast): boolean =>
  node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" && node.object.name === "module" && node.property.name === "exports";

/** The statement-level assignments of a scope that set `output` on `target`, applied after `base` in order. */
function withAssignments(base: Output, scope: Scope, target: string): Output {
  let output = base;
  for (const a of scope.assigned) if (a.target === target) output = isStringLiteral(a.value, "export") ? "export" : "other";
  return output;
}

const MAX_DEPTH = 100;

function outputOf(node: Ast, scope: Scope, depth: number, ctx: Context): Output {
  if (depth > MAX_DEPTH) return "other";
  spend(ctx);
  switch (node.type) {
    case "ObjectExpression": {
      let output: Output = "unset";
      for (const prop of node.properties as Ast[]) {
        spend(ctx);
        if (prop.type === "SpreadElement") {
          const spread = outputOf(prop.argument as Ast, scope, depth + 1, ctx);
          if (spread !== "unset") output = spread;
        } else if (prop.type === "Property") {
          if (prop.computed && !(prop.key as Ast).type.startsWith("Literal") && !(prop.key.type === "TemplateLiteral" && prop.key.expressions.length === 0)) {
            // `[k]: …` with a key only known when it runs could be `output`.
            output = "other";
            continue;
          }
          const key = prop.computed ? (isStringLiteral(prop.key as Ast, "output") ? "output" : null) : (prop.key.name ?? prop.key.value);
          // A getter, setter or method named output computes its value: dynamic.
          if (key === "output") output = prop.kind === "init" && !prop.method && isStringLiteral(prop.value as Ast, "export") ? "export" : "other";
        }
      }
      return output;
    }
    case "Identifier": {
      ctx.reached.add(node.name as string);
      const found = lookup(scope, node.name as string);
      if (!found) return "unset";
      // A declaration is evaluated once: a config whose declarations refer to each other many times over would otherwise
      // take exponential time. A reference met while its declaration is being evaluated is a cycle: dynamic.
      const seen = ctx.memo.get(found.init);
      if (seen === "pending") return "other";
      if (seen !== undefined) return withAssignments(seen, found.scope, node.name as string);
      ctx.memo.set(found.init, "pending");
      const declared = outputOf(found.init, found.scope, depth + 1, ctx);
      ctx.memo.set(found.init, declared);
      return withAssignments(declared, found.scope, node.name as string);
    }
    case "CallExpression": {
      // A wrapper (`withBundleAnalyzer(config)`, `withSentryConfig(config, { silent: true })`): the config is among its arguments.
      let output: Output = "unset";
      for (const arg of node.arguments as Ast[]) {
        const argument = outputOf(arg, scope, depth + 1, ctx);
        if (argument !== "unset") output = argument;
      }
      return output;
    }
    case "AwaitExpression":
      return outputOf(node.argument as Ast, scope, depth + 1, ctx);
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration": {
      const body = node.body as Ast;
      if (body.type !== "BlockStatement") return outputOf(body, scope, depth + 1, ctx);
      const inner = scopeOf(body.body as Ast[], scope);
      // Every `return` of the function (not those of functions inside it) must give the same answer; if they disagree
      // the result depends on a condition, which is dynamic.
      const returns = returnArguments(body, ctx);
      if (returns === null || returns.length === 0) return "other";
      // A body that can end without a `return` (`if (x) return { output: "export" }`) returns undefined on some path: dynamic.
      const statements = body.body as Ast[];
      if (statements.length === 0 || statements[statements.length - 1]?.type !== "ReturnStatement") return "other";
      let result: Output | null = null;
      for (const argument of returns) {
        const output = outputOf(argument, inner, depth + 1, ctx);
        if (result !== null && result !== output) return "other";
        result = output;
      }
      return result ?? "other";
    }
    default:
      // A conditional, a computed value, a member access, …: dynamic.
      return "other";
  }
}

const isFunction = (node: Ast): boolean => node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration";

/** The child nodes of a syntax node. */
function* children(node: Ast): Generator<Ast> {
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (item !== null && typeof item === "object" && typeof item.type === "string") yield item as Ast;
    } else if (value !== null && typeof value === "object" && typeof value.type === "string") yield value as Ast;
  }
}

/** The values of the `return` statements of a function body (none of the functions nested in it), or null when one returns nothing. */
function returnArguments(body: Ast, ctx: Context): Ast[] | null {
  const found: Ast[] = [];
  let bare = false;
  const visit = (node: Ast): void => {
    spend(ctx);
    if (node.type === "ReturnStatement") {
      if (node.argument) found.push(node.argument as Ast);
      else bare = true;
    }
    for (const child of children(node)) if (!isFunction(child)) visit(child);
  };
  visit(body);
  return bare ? null : found;
}

/**
 * Whether the file sets `output` on the config (a top-level binding, or `module.exports`) anywhere but directly in the
 * body of the program: inside an `if`, a loop, `try`, or a function (`function server() { config.output = … }`, which
 * runs only if and when it is called). Whether it runs depends on a condition, so the config is dynamic. A name a
 * function declares itself, or takes as a parameter (`webpack(config) { config.output = … }`, which is webpack's), is
 * that function's own and isn't the config.
 */
function hasConditionalOutputAssignment(program: Ast, ctx: Context): boolean {
  const body = program.body as Ast[];
  const direct = new Set<Ast>();
  for (const s of body) if (s.type === "ExpressionStatement" && s.expression.type === "AssignmentExpression") direct.add(s.expression as Ast);
  const topLevel = new Set<string>();
  /** Top-level bindings that can hold an object (not a string, number or other primitive literal): the ones an alias or a call could change. */
  const objects = new Set<string>();
  const PRIMITIVE = new Set(["Literal", "TemplateLiteral", "BinaryExpression", "UnaryExpression", "UpdateExpression"]);
  /** Declarations directly in the program body: an alias there (`const config = base`) is followed by the evaluation. */
  const topDeclarators = new Set<Ast>();
  for (const s of body) {
    const declaration = s.type === "ExportNamedDeclaration" && s.declaration ? (s.declaration as Ast) : s;
    if (declaration.type === "VariableDeclaration") {
      for (const d of declaration.declarations as Ast[]) {
        topDeclarators.add(d);
        if (d.id.type !== "Identifier") continue;
        topLevel.add(d.id.name as string);
        if (!d.init || !PRIMITIVE.has((d.init as Ast).type)) objects.add(d.id.name as string);
      }
    }
  }
  // A top-level alias of something the config is built from (`const alias = config`) can change it too: it counts as
  // reached, transitively.
  /** Names that became reached only as aliases (`const alias = config`): the evaluation doesn't apply their writes. */
  const aliases = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of topDeclarators) {
      spend(ctx);
      const init = d.init as Ast | null;
      if (d.id.type === "Identifier" && init?.type === "Identifier" && ctx.reached.has(init.name as string) && !ctx.reached.has(d.id.name as string)) {
        ctx.reached.add(d.id.name as string);
        aliases.add(d.id.name as string);
        grew = true;
      }
    }
  }
  /** The names a pattern binds (plain, defaulted, rest, destructured). */
  const bindNames = (pattern: Ast | null | undefined, names: Set<string>): void => {
    if (!pattern) return;
    spend(ctx);
    if (pattern.type === "Identifier") names.add(pattern.name as string);
    else if (pattern.type === "AssignmentPattern") bindNames(pattern.left as Ast, names);
    else if (pattern.type === "RestElement") bindNames(pattern.argument as Ast, names);
    else if (pattern.type === "ObjectPattern") for (const p of pattern.properties as Ast[]) bindNames((p.type === "RestElement" ? p.argument : p.value) as Ast, names);
    else if (pattern.type === "ArrayPattern") for (const e of pattern.elements as Array<Ast | null>) bindNames(e, names);
  };
  /**
   * A function's own names: its parameters (webpack's `config`: not a config this analysis follows) and the variables its
   * body declares, with the assignments made directly in that body. A function config (`(phase) => { const c = {…};
   * if (x) c.output = …; return c; }`) builds its config in such a variable, and the same rule as at the top applies to it.
   */
  const ownNames = (fn: Ast): { params: Set<string>; locals: Set<string>; direct: Set<Ast> } => {
    const params = new Set<string>();
    const locals = new Set<string>();
    const directHere = new Set<Ast>();
    for (const param of (fn.params as Ast[]) ?? []) bindNames(param, params);
    const fnBody = fn.body as Ast;
    if (fnBody.type === "BlockStatement") {
      for (const s of fnBody.body as Ast[]) {
        if (s.type === "VariableDeclaration") for (const d of s.declarations as Ast[]) bindNames(d.id as Ast, locals);
        if (s.type === "ExpressionStatement" && s.expression.type === "AssignmentExpression") directHere.add(s.expression as Ast);
      }
    }
    return { params, locals, direct: directHere };
  };
  let found = false;
  /** Whether `id`, a reference to a top-level binding, lets something else change the config behind this analysis' back. */
  const escapes = (id: Ast, parent: Ast | null, grandparent: Ast | null): boolean => {
    if (!parent) return false;
    // Held by another object or array (`const holder = { config }`, `[config]`): changed through it, unseen here.
    // A spread (`{ ...config }`) copies and is fine.
    if (parent.type === "Property" && parent.value === id && !parent.method) return true;
    if (parent.type === "ArrayExpression") return true;
    // Picked by a condition (`x ? config : {}`, `config || {}`, `(0, config)`): whatever gets it may change it.
    if (parent.type === "ConditionalExpression" && (parent.consequent === id || parent.alternate === id)) return true;
    if (parent.type === "LogicalExpression" || parent.type === "SequenceExpression") return true;
    // An alias inside a function or block (`const c = config`) or made by assignment (`x = config`): a change made through
    // it isn't seen here. One directly in the program body is followed, with its own top-level assignments.
    if (parent.type === "VariableDeclarator" && parent.init === id) return !topDeclarators.has(parent);
    if (parent.type === "AssignmentExpression" && parent.right === id) {
      // `module.exports = config` / `exports.default = config` is the export itself, not an alias.
      const left = parent.left as Ast;
      const exportsDefault = left.type === "MemberExpression" && !left.computed && left.property.name === "default" && left.object.type === "Identifier" && left.object.name === "exports";
      return !(isModuleExports(left) || exportsDefault);
    }
    // A method called on it (`config.set(…)`).
    if (parent.type === "MemberExpression" && parent.object === id && grandparent?.type === "CallExpression" && grandparent.callee === parent) return true;
    if (parent.type === "CallExpression" && (parent.arguments as Ast[]).includes(id)) {
      // A call made only for its effect (`Object.assign(config, …);`, `mutate(config);`), or one of the built-ins that
      // change an object wherever it is; a call whose value is used (`withBundleAnalyzer(config)`) is a wrapper.
      const callee = parent.callee as Ast;
      const logging = callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "console";
      if (grandparent?.type === "ExpressionStatement" && !logging) return true;
      const named = (object: string, ...props: string[]): boolean =>
        callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier" && callee.object.name === object && props.includes(callee.property.name as string);
      if (named("Object", "assign", "defineProperty", "defineProperties", "setPrototypeOf") || named("Reflect", "set", "defineProperty", "setPrototypeOf")) return true;
    }
    return false;
  };
  /** Names a function declares in its body, with the assignments made directly there (the nearest declaration wins). */
  type Owners = ReadonlyMap<string, ReadonlySet<Ast>>;
  const visit = (node: Ast, shadowed: ReadonlySet<string>, parent: Ast | null = null, grandparent: Ast | null = null, owners: Owners = new Map()): void => {
    if (found) return;
    spend(ctx);
    // `module.exports` may only be set directly at the top level (`module.exports = …`, `module.exports.x = …`). Any other
    // use (an alias `const c = module.exports`, `module["exports"]`, a wrapper given `module.exports`, `const m = module`)
    // can change the config unseen: dynamic.
    if (node.type === "Identifier" && node.name === "module" && !shadowed.has("module") && parent) {
      const isExports = parent.type === "MemberExpression" && parent.object === node && !parent.computed && parent.property.name === "exports";
      const setDirectly = (assignment: Ast | null, left: Ast): boolean => assignment?.type === "AssignmentExpression" && assignment.left === left && direct.has(assignment) && assignment.operator === "=";
      const ok = isExports && (setDirectly(grandparent, parent) || (grandparent?.type === "MemberExpression" && grandparent.object === parent && !grandparent.computed));
      if (!ok) {
        found = true;
        return;
      }
    }
    const name = node.type === "Identifier" ? (node.name as string) : "";
    // Only the bindings the exported config is built from: a helper (`path.join(…)`, `dotenv.config()`) can't change it.
    const relevant = ctx.reached.has(name) && ((objects.has(name) && !shadowed.has(name)) || owners.has(name));
    if (relevant && escapes(node, parent, grandparent)) {
      found = true;
      return;
    }
    let inner = shadowed;
    let innerOwners = owners;
    if (isFunction(node)) {
      const own = ownNames(node);
      inner = new Set([...shadowed, ...own.params, ...own.locals]);
      const next = new Map(owners);
      for (const name of own.params) next.delete(name);
      for (const name of own.locals) next.set(name, own.direct);
      innerOwners = next;
    }
    // `delete config.output` or a write through a computed key (`config[k] = …`) on a binding the config is built from.
    const onReached = (member: Ast): boolean => {
      const object = member.type === "MemberExpression" ? (member.object as Ast) : null;
      if (object && isModuleExports(object)) return true;
      if (!object || object.type !== "Identifier") return false;
      const n = object.name as string;
      return ctx.reached.has(n) && ((topLevel.has(n) && !shadowed.has(n)) || owners.has(n));
    };
    if (node.type === "CallExpression" && (node.arguments as Ast[]).length > 0 && isModuleExports((node.arguments as Ast[])[0] as Ast)) {
      // `Object.defineProperty(module.exports, "output", …)`, `Object.assign(module.exports, …)`, `mutate(module.exports)`.
      found = true;
      return;
    }
    if (node.type === "UnaryExpression" && node.operator === "delete" && onReached(node.argument as Ast)) {
      found = true;
      return;
    }
    if (node.type === "AssignmentExpression" && (node.left as Ast).type === "MemberExpression" && (node.left as Ast).computed && outputTarget(node.left as Ast) === null && onReached(node.left as Ast)) {
      found = true;
      return;
    }
    if (node.type === "AssignmentExpression") {
      // The config itself replaced: `config = {…}` anywhere (the evaluation reads only its declaration), and
      // `module.exports = …` other than directly at the top level.
      const left = node.left as Ast;
      const n = left.type === "Identifier" ? (left.name as string) : "";
      const rebound = ctx.reached.has(n) && ((topLevel.has(n) && !shadowed.has(n)) || owners.has(n));
      const exportsReplaced = isModuleExports(left) && (!direct.has(node) || node.operator !== "=");
      // `alias.output = …` through an alias the evaluation didn't follow.
      const target = outputTarget(left);
      const throughAlias = target !== null && aliases.has(target) && !shadowed.has(target);
      if (rebound || exportsReplaced || throughAlias) {
        found = true;
        return;
      }
    }
    if (node.type === "AssignmentExpression") {
      const target = outputTarget(node.left as Ast);
      const config = target === "module.exports" || (target !== null && topLevel.has(target) && !shadowed.has(target));
      const localDirect = target !== null ? owners.get(target) : undefined;
      const local = localDirect !== undefined && (!localDirect.has(node) || node.operator !== "=");
      if ((config && (!direct.has(node) || node.operator !== "=")) || local) {
        found = true;
        return;
      }
    }
    for (const child of children(node)) visit(child, inner, node, parent, innerOwners);
  };
  visit(program, new Set());
  return found;
}

/** The `output` of the exported config, "unset" when the file exports none this can follow. */
function configOutput(program: Ast, ctx: Context): Output {
  const body = program.body as Ast[];
  const scope = scopeOf(body, null);
  let result: Output = "unset";
  for (const statement of body) {
    if (statement.type === "ExportDefaultDeclaration") {
      result = outputOf(statement.declaration as Ast, scope, 0, ctx);
    } else if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers as Ast[]) {
        if ((specifier.exported.name ?? specifier.exported.value) === "default") {
          result = outputOf({ type: "Identifier", name: specifier.local.name } as Ast, scope, 0, ctx);
        }
      }
    } else if (statement.type === "ExpressionStatement" && statement.expression.type === "AssignmentExpression") {
      const e = statement.expression as Ast;
      const left = e.left as Ast;
      const exportsDefault = left.type === "MemberExpression" && !left.computed && left.property.name === "default" && left.object.type === "Identifier" && left.object.name === "exports";
      if (e.operator === "=" && (isModuleExports(left) || exportsDefault)) {
        const output = outputOf(e.right as Ast, scope, 0, ctx);
        result = isModuleExports(left) ? withAssignments(output, scope, "module.exports") : output;
      }
    }
  }
  return result;
}
