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
 * config built by a function call. A config that can't be parsed counts as a server too, and is logged.
 */
export function nextConfigExportsStatically(fileName: string, source: string): boolean {
  let program: Ast;
  try {
    program = parseProgram(fileName, source);
  } catch (err) {
    console.warn(`[server-release] could not parse ${fileName}, treating Next.js as a server app: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  return configOutput(program) === "export";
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

const MAX_DEPTH = 12;

function outputOf(node: Ast, scope: Scope, depth: number): Output {
  if (depth > MAX_DEPTH) return "other";
  switch (node.type) {
    case "ObjectExpression": {
      let output: Output = "unset";
      for (const prop of node.properties as Ast[]) {
        if (prop.type === "SpreadElement") {
          const spread = outputOf(prop.argument as Ast, scope, depth + 1);
          if (spread !== "unset") output = spread;
        } else if (prop.type === "Property" && prop.kind === "init") {
          const key = prop.computed ? (isStringLiteral(prop.key as Ast, "output") ? "output" : null) : (prop.key.name ?? prop.key.value);
          if (key === "output") output = isStringLiteral(prop.value as Ast, "export") ? "export" : "other";
        }
      }
      return output;
    }
    case "Identifier": {
      const found = lookup(scope, node.name as string);
      if (!found) return "unset";
      return withAssignments(outputOf(found.init, found.scope, depth + 1), found.scope, node.name as string);
    }
    case "CallExpression": {
      // A wrapper (`withBundleAnalyzer(config)`, `withSentryConfig(config, { silent: true })`): the config is among its arguments.
      let output: Output = "unset";
      for (const arg of node.arguments as Ast[]) {
        const argument = outputOf(arg, scope, depth + 1);
        if (argument !== "unset") output = argument;
      }
      return output;
    }
    case "AwaitExpression":
      return outputOf(node.argument as Ast, scope, depth + 1);
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration": {
      const body = node.body as Ast;
      if (body.type !== "BlockStatement") return outputOf(body, scope, depth + 1);
      const statements = body.body as Ast[];
      const inner = scopeOf(statements, scope);
      const returned = [...statements].reverse().find((s) => s.type === "ReturnStatement" && s.argument);
      return returned ? outputOf(returned.argument as Ast, inner, depth + 1) : "other";
    }
    default:
      // A conditional, a computed value, a member access, …: dynamic.
      return "other";
  }
}

/** The `output` of the exported config, "unset" when the file exports none this can follow. */
function configOutput(program: Ast): Output {
  const body = program.body as Ast[];
  const scope = scopeOf(body, null);
  let result: Output = "unset";
  for (const statement of body) {
    if (statement.type === "ExportDefaultDeclaration") {
      result = outputOf(statement.declaration as Ast, scope, 0);
    } else if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers as Ast[]) {
        if ((specifier.exported.name ?? specifier.exported.value) === "default") {
          result = outputOf({ type: "Identifier", name: specifier.local.name } as Ast, scope, 0);
        }
      }
    } else if (statement.type === "ExpressionStatement" && statement.expression.type === "AssignmentExpression") {
      const e = statement.expression as Ast;
      const left = e.left as Ast;
      const exportsDefault = left.type === "MemberExpression" && !left.computed && left.property.name === "default" && left.object.type === "Identifier" && left.object.name === "exports";
      if (e.operator === "=" && (isModuleExports(left) || exportsDefault)) {
        const output = outputOf(e.right as Ast, scope, 0);
        result = isModuleExports(left) ? withAssignments(output, scope, "module.exports") : output;
      }
    }
  }
  return result;
}
