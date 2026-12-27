/**
 * Mutants: one small break each, at a site on a changed line, found through
 * the TypeScript AST. Pure: the caller hands in the source text and `ts`.
 *
 * Operators, by tier (a lower tier is chosen first: conditions and boundaries
 * say more than a changed literal):
 *   0  negate a condition (if, while, for, ?:), swap === / !==, move a
 *      boundary (< to <=, >= to >, ...), remove a guard's return, throw,
 *      continue or break
 *   1  swap && / ||, remove a throw in a catch, drop the await of a statement,
 *      remove a call statement whose result is unused
 *   2  flip true / false, change a small integer literal (0 to 1, 1 to 0, n to n+1)
 *
 * Left alone, as equivalent or noise by construction: anything inside a call
 * to `log.*`, `console.*` or `logger.*`, and an `if` that only logs; type positions; string literals (the
 * user-facing text is not a condition); enum members and property names; a
 * negation that only restates an === swap; a return with no value that ends
 * its function, and a continue that ends its loop.
 *
 * A mutant is not type-checked: vitest strips types, so it runs as written.
 * The operators keep types where that is cheap (an await is dropped only from
 * a statement, whose value nothing reads); the rest can break types (&& to ||
 * on a value) and still run. A chosen mutant that does not parse is dropped
 * (`parses`).
 */

/** @typedef {"negate" | "equality" | "boundary" | "guard" | "logical" | "rethrow" | "await" | "call" | "literal"} Operator */
/**
 * @typedef {object} Mutant
 * @property {string} path
 * @property {number} line          1-based line of the break
 * @property {Operator} operator
 * @property {number} tier
 * @property {number} start         the span replaced
 * @property {number} end
 * @property {string} replacement
 * @property {{ start: number, end: number, kind: "expr" | "stmt" }} site  what the probe wraps
 * @property {string} original      the source line(s) of the site
 * @property {string} mutated       the same line(s) with the break
 */

const OPERATOR_TIER = /** @type {const} */ ({ negate: 0, equality: 0, boundary: 0, guard: 0, logical: 1, rethrow: 1, await: 1, call: 1, literal: 2 });
export const OPERATOR_LABEL = /** @type {const} */ ({
  negate: "condition negated",
  equality: "equality swapped",
  boundary: "boundary moved",
  guard: "guard removed",
  logical: "&& / || swapped",
  rethrow: "rethrow removed",
  await: "await dropped",
  call: "call removed",
  literal: "literal changed",
});

const LOGGERS = new Set(["log", "console", "logger"]);
const SMALL_INT = 10;
const SNIPPET_MAX = 160;

/**
 * The mutants on the given lines of one file.
 * @param {typeof import("typescript")} ts @param {string} path @param {string} text @param {Set<number>} lines
 * @returns {Mutant[]}
 */
export function findMutants(ts, path, text, lines) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const K = ts.SyntaxKind;
  const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  /** @type {Mutant[]} */
  const out = [];
  const seen = new Set();

  /** @param {Operator} operator @param {number} at @param {number} start @param {number} end @param {string} replacement @param {import("typescript").Node} siteNode @param {"expr" | "stmt"} kind */
  const add = (operator, at, start, end, replacement, siteNode, kind) => {
    const line = lineOf(at);
    if (!lines.has(line)) return;
    const key = `${start}:${end}:${replacement}`;
    if (seen.has(key)) return;
    seen.add(key);
    const site = { start: siteNode.getStart(source), end: siteNode.getEnd(), kind };
    out.push({ path, line, operator, tier: OPERATOR_TIER[operator], start, end, replacement, site, ...snippets(text, site.start, start, end, replacement) });
  };
  const nodeText = (node) => text.slice(node.getStart(source), node.getEnd());
  const stripParens = (node) => (ts.isParenthesizedExpression(node) ? stripParens(node.expression) : node);

  const condition = (cond) => {
    if (!cond) return;
    const bare = stripParens(cond);
    // `!(a === b)` reads as the swap to `!==`, which the equality operator makes.
    if (ts.isBinaryExpression(bare) && [K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(bare.operatorToken.kind)) return;
    const replacement = ts.isPrefixUnaryExpression(bare) && bare.operator === K.ExclamationToken ? nodeText(bare.operand) : `!(${nodeText(cond)})`;
    add("negate", cond.getStart(source), cond.getStart(source), cond.getEnd(), replacement, cond, "expr");
  };

  const visit = (node) => {
    if (skipped(ts, node)) return;
    if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) condition(node.expression);
    else if (ts.isForStatement(node)) condition(node.condition);
    else if (ts.isConditionalExpression(node)) condition(node.condition);

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken;
      const swap = BINARY_SWAPS.get(op.kind);
      if (swap) add(swap.operator, op.getStart(source), op.getStart(source), op.getEnd(), swap.to, node, "expr");
    }

    if ((ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isContinueStatement(node) || ts.isBreakStatement(node)) && isGuard(ts, node) && !endsItsBody(ts, node)) {
      add("guard", node.getStart(source), node.getStart(source), node.getEnd(), "{}", node, "stmt");
    }
    if (ts.isThrowStatement(node) && inCatch(ts, node)) add("rethrow", node.getStart(source), node.getStart(source), node.getEnd(), "{}", node, "stmt");

    if (ts.isExpressionStatement(node)) {
      const expr = node.expression;
      if (ts.isAwaitExpression(expr)) add("await", expr.getStart(source), expr.getStart(source), expr.expression.getStart(source), "", node, "stmt");
      const call = ts.isAwaitExpression(expr) ? expr.expression : expr;
      if (ts.isCallExpression(call) && call.expression.kind !== K.SuperKeyword && !isLoggerCall(ts, call)) {
        add("call", node.getStart(source), node.getStart(source), node.getEnd(), "{}", node, "stmt");
      }
    }

    if ((node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) && !ts.isTypeNode(node.parent)) {
      add("literal", node.getStart(source), node.getStart(source), node.getEnd(), node.kind === K.TrueKeyword ? "false" : "true", node, "expr");
    }
    if (ts.isNumericLiteral(node) && literalPosition(ts, node)) {
      const value = Number(node.text);
      if (Number.isInteger(value) && value >= 0 && value <= SMALL_INT) {
        add("literal", node.getStart(source), node.getStart(source), node.getEnd(), String(value === 1 ? 0 : value + 1), node, "expr");
      }
    }
    ts.forEachChild(node, visit);
  };

  const BINARY_SWAPS = new Map([
    [K.EqualsEqualsEqualsToken, { operator: "equality", to: "!==" }],
    [K.ExclamationEqualsEqualsToken, { operator: "equality", to: "===" }],
    [K.EqualsEqualsToken, { operator: "equality", to: "!=" }],
    [K.ExclamationEqualsToken, { operator: "equality", to: "==" }],
    [K.LessThanToken, { operator: "boundary", to: "<=" }],
    [K.LessThanEqualsToken, { operator: "boundary", to: "<" }],
    [K.GreaterThanToken, { operator: "boundary", to: ">=" }],
    [K.GreaterThanEqualsToken, { operator: "boundary", to: ">" }],
    [K.AmpersandAmpersandToken, { operator: "logical", to: "||" }],
    [K.BarBarToken, { operator: "logical", to: "&&" }],
  ]);

  visit(source);
  return out.sort((a, b) => a.start - b.start || a.end - b.end || a.replacement.localeCompare(b.replacement));
}

/** Type positions, logger calls, declarations with no runtime body: nothing under them is mutated. */
function skipped(ts, node) {
  if (ts.isTypeNode(node)) return true;
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return true;
  if (ts.isModuleDeclaration(node) || node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return true;
  if (ts.isCallExpression(node) && isLoggerCall(ts, node)) return true;
  // `if (x) log.warn(...)`: the condition only decides whether a line is logged.
  return ts.isIfStatement(node) && node.elseStatement === undefined && onlyLogs(ts, node.thenStatement);
}

function onlyLogs(ts, stmt) {
  if (ts.isBlock(stmt)) return stmt.statements.length > 0 && stmt.statements.every((s) => onlyLogs(ts, s));
  return ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && isLoggerCall(ts, stmt.expression);
}

/** `log.info(...)`, `console.warn(...)`, `p.log.warn(...)`, `logger.child(...).debug(...)`: a method of something named for logging. */
function isLoggerCall(ts, call) {
  if (!ts.isPropertyAccessExpression(call.expression)) return false;
  for (let at = call.expression.expression; ; at = at.expression) {
    if (ts.isIdentifier(at)) return LOGGERS.has(at.text);
    if (ts.isPropertyAccessExpression(at) && LOGGERS.has(at.name.text)) return true;
    if (!ts.isPropertyAccessExpression(at) && !ts.isCallExpression(at)) return false;
  }
}

/** A return/throw/continue/break that is an `if`'s whole then-branch, or ends it, with no else. */
function isGuard(ts, node) {
  let branch = node.parent;
  if (ts.isBlock(branch)) {
    if (branch.statements.at(-1) !== node) return false;
    branch = branch.parent;
  }
  return ts.isIfStatement(branch) && branch.elseStatement === undefined && (branch.thenStatement === node || branch.thenStatement === node.parent);
}

/** Removing it changes nothing: a bare `return` in an if that ends a function, or a `continue` in one that ends a loop. */
function endsItsBody(ts, node) {
  if (!(ts.isReturnStatement(node) && node.expression === undefined) && !ts.isContinueStatement(node)) return false;
  let stmt = node.parent;
  if (ts.isBlock(stmt)) stmt = stmt.parent;
  const body = stmt.parent;
  if (!ts.isBlock(body) || body.statements.at(-1) !== stmt) return false;
  const owner = body.parent;
  if (ts.isReturnStatement(node)) return ts.isFunctionLike(owner);
  return ts.isIterationStatement(owner, false);
}

/** Directly in a catch block (or an if inside it), not in a function nested there. */
function inCatch(ts, node) {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isCatchClause(at)) return true;
    if (ts.isFunctionLike(at) || ts.isClassLike(at)) return false;
  }
  return false;
}

/** A numeric literal used as a value: not a property name, an enum member, a type, or the operand of an import. */
function literalPosition(ts, node) {
  const parent = node.parent;
  if (ts.isTypeNode(parent) || ts.isEnumMember(parent)) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node) return false;
  return true;
}

/**
 * Whether the file with a mutant applied still parses. Checked for the mutants
 * chosen, not every candidate: the operators rarely break syntax.
 * @param {typeof import("typescript")} ts
 */
export function parses(ts, path, text) {
  const result = ts.transpileModule(text, { fileName: path, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, isolatedModules: true } });
  return (result.diagnostics ?? []).length === 0;
}

/**
 * The lines from the site's start to the break's end, before and after,
 * whitespace collapsed, for the report. A long one is cut to a window around
 * the break, the same in both.
 */
function snippets(text, from, start, end, replacement) {
  const bol = text.lastIndexOf("\n", Math.min(from, start) - 1) + 1;
  const eol = text.indexOf("\n", end);
  const flat = (s) => s.replace(/\s+/g, " ");
  const before = flat(text.slice(bol, start)).trimStart();
  const after = flat(text.slice(end, eol < 0 ? text.length : eol)).trimEnd();
  const was = flat(text.slice(start, end));
  const now = flat(replacement);
  const room = Math.max(0, SNIPPET_MAX - Math.max(was.length, now.length));
  const tailRoom = Math.min(after.length, Math.max(Math.ceil(room / 2), room - before.length));
  const fit = (s, n, cutStart) => (s.length <= n ? s : n <= 1 ? "…" : cutStart ? `…${s.slice(s.length - n + 1)}` : `${s.slice(0, n - 1)}…`);
  const lead = fit(before, room - tailRoom, true);
  const tail = fit(after, tailRoom, false);
  return { original: lead + was + tail, mutated: lead + now + tail };
}

/** The file with one mutant applied. @param {string} text @param {Mutant} mutant */
export function applyMutant(text, mutant) {
  return text.slice(0, mutant.start) + mutant.replacement + text.slice(mutant.end);
}

/** The probe a site calls: set by the setup file in each test worker. */
export const PROBE = "__tomoMutantHit";

/**
 * The file with a probe at each site, so a run can say which test files reach
 * which site. An expression becomes `(probe(id), expr)`, a statement
 * `{ probe(id); stmt }`: the value and the control flow stay the same.
 * @param {string} text @param {{ id: number, start: number, end: number, kind: "expr" | "stmt" }[]} sites
 */
export function instrument(text, sites) {
  const call = (id) => `globalThis.${PROBE}?.(${id})`;
  /** @type {{ at: number, open: boolean, width: number, text: string }[]} */
  const marks = [];
  for (const s of sites) {
    const width = s.end - s.start;
    marks.push({ at: s.start, open: true, width, text: s.kind === "expr" ? `(${call(s.id)}, ` : `{ ${call(s.id)}; ` });
    marks.push({ at: s.end, open: false, width, text: s.kind === "expr" ? ")" : " }" });
  }
  // At one offset: closes before opens; the outer span opens first and closes last.
  marks.sort((a, b) => a.at - b.at || Number(a.open) - Number(b.open) || (a.open ? b.width - a.width : a.width - b.width));
  let out = "";
  let at = 0;
  for (const m of marks) {
    out += text.slice(at, m.at) + m.text;
    at = m.at;
  }
  return out + text.slice(at);
}
