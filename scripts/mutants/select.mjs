/**
 * Which mutants run, and which test files may reach them. Deterministic: the
 * same change gives the same choice, whatever machine runs it.
 */
import { createHash } from "node:crypto";

/** @typedef {import("./mutate.mjs").Mutant} Mutant */

const sha = (text) => createHash("sha256").update(text).digest("hex");

/**
 * The seed: a digest of the changed lines' paths, numbers and text, so a
 * rebase that leaves the change's own lines alone keeps the choice.
 * @param {Map<string, number[]>} changed @param {(path: string) => string} read
 */
export function seedOf(changed, read) {
  const parts = [];
  for (const path of [...changed.keys()].sort()) {
    const lines = read(path).split("\n");
    for (const n of changed.get(path) ?? []) parts.push(`${path}:${n}:${lines[n - 1] ?? ""}`);
  }
  return sha(parts.join("\n")).slice(0, 12);
}

/**
 * Up to `budget` mutants, spread over the files: one file at a time in turn,
 * each giving its next best. Within a file, a lower tier first, then one per
 * line before a second on any line, ties broken by the seeded hash of the
 * mutant itself, never by the order the AST walk found them.
 * @param {Mutant[]} mutants @param {string} seed @param {number} budget
 * @param {(m: Mutant) => boolean} [valid]  a mutant this rejects is passed over
 * @returns {Mutant[]}
 */
export function chooseMutants(mutants, seed, budget, valid = () => true) {
  const rank = (m) => sha(`${seed}\0${m.path}\0${m.start}\0${m.end}\0${m.replacement}`);
  /** @type {Map<string, Mutant[]>} */
  const byFile = new Map();
  for (const m of mutants) {
    if (!byFile.has(m.path)) byFile.set(m.path, []);
    byFile.get(m.path)?.push(m);
  }
  /** @type {Mutant[][]} */
  const queues = [...byFile.keys()].sort().map((path) => {
    const list = (byFile.get(path) ?? []).map((m) => ({ m, r: rank(m) })).sort((a, b) => a.m.tier - b.m.tier || (a.r < b.r ? -1 : a.r > b.r ? 1 : 0)).map((x) => x.m);
    const firsts = [];
    const rest = [];
    const lines = new Set();
    for (const m of list) {
      if (lines.has(m.line)) rest.push(m);
      else {
        lines.add(m.line);
        firsts.push(m);
      }
    }
    return [...firsts, ...rest];
  });
  /** @type {Mutant[]} */
  const chosen = [];
  while (chosen.length < budget && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (chosen.length >= budget) break;
      while (q.length > 0) {
        const m = /** @type {Mutant} */ (q.shift());
        if (valid(m)) {
          chosen.push(m);
          break;
        }
      }
    }
  }
  return chosen;
}

/**
 * The test files that may reach each source file, nearest first: a test named
 * for it (`tests/<name>*.test.ts`), then what imports it directly, then at two
 * steps, and so on, by value imports only (an `import type` runs nothing).
 * The graph is static: a test that loads the file some other way (a spawned
 * process, a computed import) is not found.
 * @param {Map<string, string[]>} imports  file → the repo files it imports (by value)
 * @param {string[]} tests  the test files the run may use
 * @param {string} target
 * @returns {string[]}
 */
export function testsFor(imports, tests, target) {
  /** @type {Map<string, Set<string>>} */
  const importers = new Map();
  for (const [from, list] of imports) {
    for (const to of list) {
      if (!importers.has(to)) importers.set(to, new Set());
      importers.get(to)?.add(from);
    }
  }
  const isTest = new Set(tests);
  const stem = target.replace(/^.*\//, "").replace(/\.ts$/, "");
  const named = tests.filter((t) => t.replace(/^.*\//, "").startsWith(`${stem}.`) || t.replace(/^.*\//, "").startsWith(`${stem}-`)).sort();
  /** @type {Map<string, number>} */
  const distance = new Map([[target, 0]]);
  const queue = [target];
  while (queue.length > 0) {
    const at = /** @type {string} */ (queue.shift());
    for (const from of [...(importers.get(at) ?? [])].sort()) {
      if (distance.has(from)) continue;
      distance.set(from, (distance.get(at) ?? 0) + 1);
      queue.push(from);
    }
  }
  const reached = [...distance].filter(([p]) => isTest.has(p)).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([p]) => p);
  return [...new Set([...named, ...reached])];
}

/**
 * At most `cap` test files over all targets, taken from each target's list in
 * turn so a file with many importers does not crowd out the others.
 * @param {string[][]} lists @param {number} cap
 */
export function takeInTurn(lists, cap) {
  const out = new Set();
  const queues = lists.map((l) => [...l]);
  while (out.size < cap && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      while (q.length > 0 && out.has(q[0])) q.shift();
      const next = q.shift();
      if (next !== undefined) out.add(next);
      if (out.size >= cap) break;
    }
  }
  return [...out];
}

/**
 * The repo files a TypeScript file imports by value: static imports and
 * re-exports not marked `type`, and `import()` with a literal (a `vi.mock` path is not an import).
 * @param {typeof import("typescript")} ts @param {string} text
 * @returns {string[]} the specifiers, relative ones only
 */
export function valueImports(ts, path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  /** @type {string[]} */
  const out = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const typeOnly = clause && (clause.isTypeOnly || (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((e) => e.isTypeOnly)));
      if (!typeOnly) out.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) out.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) out.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out.filter((s) => s.startsWith("."));
}
