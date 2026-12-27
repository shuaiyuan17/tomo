/**
 * What a change does to the tests and the baselines that hold them, read from
 * the two trees (the merge base and the head), never from the diff's text.
 * Pure: the caller hands in the changed paths and a reader for each tree.
 *
 * What it cannot see, by design (it stays cheap and has no false certainty):
 * - an assertion made weaker in place (`toEqual` to `toBeDefined`), or one
 *   inside a helper: what is counted is calls written in the test's own body
 *   of anything named for expect or assert, and a call in a loop counts once;
 * - a test that returns early, or a fixture or helper changed so a test
 *   checks less;
 * - lint and test configuration loosened other than by a rule's severity or
 *   numeric limit, an `ignores` entry, a `files` entry of a block that turns
 *   rules off or to warn, a vitest include/exclude entry, or a suppression
 *   count (a rule's other options are not read);
 * - inline snapshots (`toMatchInlineSnapshot`): they are test text.
 */

/** @typedef {"deleted test files" | "removed tests" | "skips" | "assertions" | "fixtures" | "baselines" | "lint" | "guard"} Kind */
/** @typedef {{ path: string, status: "A" | "M" | "D", added: number, deleted: number }} Change  `added`/`deleted` are NaN for a binary file. */
/** @typedef {{ read(path: string): string | undefined, grep(pattern: RegExp, prefix: string): string[] }} Tree */
/** @typedef {{ kind: Kind, path: string, detail: string }} Finding */
/** @typedef {{ paths: string[], reason: string, guard?: boolean }} MarkedArea */

/** In the order the report lists them. */
export const KINDS = /** @type {const} */ (["deleted test files", "removed tests", "skips", "assertions", "fixtures", "baselines", "lint", "guard"]);

const TEST_FILE = /(^|\/)[^/]+\.(test|spec|e2e|perf|gallery)\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
/** The guard's own files hold its patterns as data: the text scans skip them (a change to them is a `guard` finding). */
const GUARD_SELF = /^(scripts\/weakened-tests|tests\/weakened-tests)/;
const TEST_ROOTS = new Set(["it", "test", "xit", "xtest", "fit"]);
const DESCRIBE_ROOTS = new Set(["describe", "xdescribe", "suite"]);
const MODIFIERS = new Set(["skip", "only", "todo", "each", "for", "concurrent", "sequential", "skipIf", "runIf", "fails", "shuffle"]);
/** `fails` too: the test passes only while what it checks is broken. */
const SKIPPING = new Set(["skip", "todo", "skipIf", "runIf", "fails"]);
/** The same, given in a test's options object: `it(title, { skip: true }, fn)`. */
const SKIPPING_OPTIONS = new Set(["skip", "todo", "fails"]);
const VITEST_CONFIGS = /^vitest(\.[\w-]+)?\.config\.[cm]?[jt]s$/;
const QUARANTINE = "tests/e2e/quarantine.json";
const SUPPRESSIONS = "eslint-suppressions.json";
const ESLINT_CONFIG = /^eslint\.config\.[cm]?[jt]s$/;
/** Lists of known holes and pinned findings that a fix shrinks (docs/cli-contract.md, Findings). */
const PINNED_LISTS = new Set(["PINNED", "KNOWN", "MISSES", "KNOWN_OPEN"]);
/** A harness finding pinned as today's behaviour: `pinned("F17/P1")` and the other harnesses' forms. */
const HARNESS_PIN = /\bpinned(?:Rewrite|Store|Ingress)?\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
/** Comments that switch a check off, counted per file. */
const ESCAPES = [
  { name: "eslint-disable comments", pattern: /(?:\/\/|\/\*)\s*eslint-disable\b/g },
  { name: "@ts-ignore / @ts-nocheck / @ts-expect-error comments", pattern: /(?:\/\/|\/\*)\s*@ts-(?:ignore|nocheck|expect-error)\b/g },
  { name: "coverage-ignore comments", pattern: /(?:\/\/|\/\*)\s*(?:istanbul|c8|v8)\s+ignore\b/g },
];

/**
 * Numbers the repo holds in a test or config and documents as moving one way:
 * `worse` says which way is a weakening. Read at both trees; only a changed file is read.
 */
const NUMERIC_BASELINES = [
  { path: "vitest.config.ts", worse: "lower", values: (text) => coverageThresholds(text), what: "coverage threshold" },
  { path: "tests/audience-matrix-meta.test.ts", worse: "higher", values: (text) => constNumber(text, "DECLARED_ONLY_COUNT"), what: "audience matrix declared-only cells" },
  { path: "tests/e2e-quarantine.test.ts", worse: "higher", values: (text) => ({ ...constNumber(text, "MAX_ENTRIES"), ...constNumber(text, "MAX_AGE_DAYS") }), what: "quarantine limit" },
  { path: "tests/agents-md.test.ts", worse: "higher", values: (text) => kilobyteLimit(text), what: "root AGENTS.md size limit" },
];

/**
 * @param {{ changes: Change[], base: Tree, head: Tree, areas: MarkedArea[], ts: typeof import("typescript") }} input
 * @returns {{ findings: Finding[], review: { reason: string, paths: string[] }[] }}
 */
export function analyse({ changes, base, head, areas, ts }) {
  const findings = [
    ...testFindings(changes, base, head, ts),
    ...quarantineFindings(changes, base, head),
    ...vitestConfigFindings(changes, base, head, ts),
    ...fixtureFindings(changes),
    ...baselineFindings(changes, base, head, ts),
    ...escapeFindings(changes, base, head),
    ...guardFindings(changes, areas),
    ...checkScriptFindings(changes, base, head),
  ];
  findings.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.path.localeCompare(b.path));
  return { findings, review: needsReview(changes.map((c) => c.path), areas) };
}

// ---------------------------------------------------------------- tests

/**
 * The tests, skips and assertion counts in one test file.
 * @param {string} text @param {string} path @param {typeof import("typescript")} ts
 * @returns {{ tests: { title: string, assertions: number, skipped: boolean }[], skips: string[], pins: Map<string, number> }}
 */
function parseTestFile(text, path, ts) {
  const kind = /\.[cm]?[jt]sx$/.test(path) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  /** @type {{ title: string, assertions: number, skipped: boolean }[]} */
  const tests = [];
  /** @type {string[]} */
  const skips = [];
  /** @type {Map<string, number>} */
  const pins = new Map();
  const flat = (node) => node.getText(source).replace(/\s+/g, "");

  const visit = (node, inTest) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && PINNED_LISTS.has(node.name.text) && node.initializer) {
      pins.set(node.name.text, pinnedEntries(unwrap(node.initializer, ts), ts));
    }
    if (ts.isCallExpression(node)) {
      const call = testCall(node, ts);
      if (call) {
        const title = titleOf(node.arguments[0], source, ts);
        const options = skippingOptions(node, ts).map((p) => flat(p));
        const skipped = call.root.startsWith("x") || call.members.some((m) => SKIPPING.has(m)) || options.length > 0 || (call.test && !node.arguments.some((a) => isFunction(a, ts)));
        if (skipped) skips.push(`${[call.root, ...call.members].join(".")}${call.condition ? `(${flat(call.condition)})` : ""}${options.length > 0 ? ` {${options.join(",")}}` : ""}: ${title}`);
        if (call.test) {
          const body = node.arguments.find((a) => isFunction(a, ts));
          tests.push({ title, assertions: body ? countAssertions(body, ts) : 0, skipped });
          if (body) ts.forEachChild(body, (child) => visit(child, { title, context: testContext(body, ts) }));
          return;
        }
      } else if (inTest && isRuntimeSkip(node, inTest.context, ts)) {
        skips.push(`skip() at run time in: ${inTest.title}`);
      }
    }
    ts.forEachChild(node, (child) => visit(child, inTest));
  };
  visit(source, undefined);
  return { tests, skips, pins };
}

/** The `skip`/`todo`/`fails` properties of a test's options object, unless written as `false`. */
function skippingOptions(node, ts) {
  return node.arguments.slice(1).map((a) => unwrap(a, ts)).filter((a) => ts.isObjectLiteralExpression(a)).flatMap((o) => o.properties.filter((p) => {
    const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : "";
    if (!SKIPPING_OPTIONS.has(name)) return false;
    return !(ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword);
  }));
}

/** How a test function names its context: `(ctx) =>` (ctx.skip()) or `({ skip }) =>` (skip()). */
function testContext(fn, ts) {
  const param = fn.parameters[0]?.name;
  if (!param) return {};
  if (ts.isIdentifier(param)) return { object: param.text };
  if (ts.isObjectBindingPattern(param)) {
    const bound = param.elements.find((e) => (e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : ts.isIdentifier(e.name) ? e.name.text : "") === "skip");
    if (bound && ts.isIdentifier(bound.name)) return { fn: bound.name.text };
  }
  return {};
}

/** `it(...)`, `it.skip.each(t)(...)`, `describe.skipIf(c)(...)`: the outermost call only. */
function testCall(node, ts) {
  const parent = node.parent;
  if (parent && ts.isCallExpression(parent) && parent.expression === node) return undefined;
  const members = [];
  let condition;
  let at = node.expression;
  for (;;) {
    if (ts.isPropertyAccessExpression(at)) { members.unshift(at.name.text); at = at.expression; }
    else if (ts.isCallExpression(at)) {
      const inner = at.expression;
      if (ts.isPropertyAccessExpression(inner) && (inner.name.text === "skipIf" || inner.name.text === "runIf")) condition = at.arguments[0];
      at = inner;
    } else break;
  }
  if (!ts.isIdentifier(at)) return undefined;
  const root = at.text;
  const test = TEST_ROOTS.has(root);
  if (!test && !DESCRIBE_ROOTS.has(root)) return undefined;
  if (!members.every((m) => MODIFIERS.has(m)) || node.arguments.length === 0) return undefined;
  return { root, members, test, condition };
}

function isFunction(node, ts) {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function titleOf(node, source, ts) {
  if (!node) return "(no title)";
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return node.getText(source).replace(/\s+/g, " ");
}

/**
 * Calls of anything named for expecting or asserting (`expect`, `expect.poll`, an
 * imported `browserExpect`, `assertRefused`), not the matchers chained on them.
 */
function countAssertions(body, ts) {
  let count = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      while (ts.isPropertyAccessExpression(callee)) callee = callee.expression;
      if (ts.isIdentifier(callee) && /expect|assert/i.test(callee.text)) count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return count;
}

/** The test's own context skipping it at run time: `ctx.skip()`, or `skip()` taken from the context. */
function isRuntimeSkip(node, context, ts) {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === context.fn;
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "skip" && ts.isIdentifier(callee.expression) && callee.expression.text === context.object;
}

function unwrap(node, ts) {
  let at = node;
  while (ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isParenthesizedExpression(at)) at = at.expression;
  return at;
}

/**
 * Entries of a PINNED/KNOWN/MISSES/KNOWN_OPEN list: the strings listed in its
 * arrays, and each key of an object whose value is not a list (a pinned
 * finding). A key holding a list is a category: a new, empty one adds nothing.
 */
function pinnedEntries(node, ts) {
  const strings = (n) => {
    if (ts.isArrayLiteralExpression(n)) return n.elements.reduce((sum, e) => sum + (ts.isStringLiteralLike(e) ? 1 : strings(e)), 0);
    if (ts.isObjectLiteralExpression(n)) return n.properties.reduce((sum, p) => sum + (ts.isPropertyAssignment(p) ? strings(unwrap(p.initializer, ts)) : 0), 0);
    return 0;
  };
  const keys = ts.isObjectLiteralExpression(node) ? node.properties.filter((p) => !(ts.isPropertyAssignment(p) && ts.isArrayLiteralExpression(unwrap(p.initializer, ts)))).length : 0;
  return keys + strings(node);
}

/** @param {Map<string, number>} counts @param {string} key */
function bump(counts, key, by = 1) {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

/** @param {string[]} list */
function tally(list) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const item of list) bump(counts, item);
  return counts;
}

const short = (text) => (text.length > 120 ? `${text.slice(0, 117)}...` : text);

const words = (title) => new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/**
 * Pairs each removed title with the most alike title added in the same file, so
 * a reworded test is a rename and not a removal: at least two words shared, and
 * a quarter of all their words. What finds no pair was removed.
 * @param {string[]} gone @param {string[]} fresh
 */
export function pairRenames(gone, fresh) {
  const scored = [];
  gone.forEach((from, i) => fresh.forEach((to, j) => {
    const a = words(from);
    const b = words(to);
    const shared = [...a].filter((w) => b.has(w)).length;
    const score = shared / (a.size + b.size - shared || 1);
    if (shared >= 2 && score >= 0.25) scored.push({ i, j, score });
  }));
  scored.sort((x, y) => y.score - x.score || x.i - y.i || x.j - y.j);
  const usedFrom = new Set();
  const usedTo = new Set();
  /** @type {[string, string][]} */
  const pairs = [];
  for (const { i, j } of scored) {
    if (usedFrom.has(i) || usedTo.has(j)) continue;
    usedFrom.add(i);
    usedTo.add(j);
    pairs.push([gone[i], fresh[j]]);
  }
  return { pairs, unpaired: gone.filter((_, i) => !usedFrom.has(i)) };
}

/**
 * Which CI run picks a test file up: the unit run (vitest.config.ts: vitest's
 * default include and exclude) or the browser run (vitest.e2e.config.ts).
 * Perf and gallery files run in no CI job. A test counts as moved only within
 * one run; moved anywhere else, it is removed.
 * @param {string} path @returns {"unit" | "e2e" | undefined}
 */
export function ciRun(path) {
  if (/^tests\/e2e\/[^/]+\.e2e\.ts$/.test(path)) return "e2e";
  const excluded = /(^|\/)(node_modules|dist|cypress|\.idea|\.git|\.cache|\.output|\.temp)\//.test(path) || path.startsWith(".claude/worktrees/");
  return !excluded && /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ? "unit" : undefined;
}

/** @param {Change[]} changes @param {Tree} base @param {Tree} head @param {typeof import("typescript")} ts @returns {Finding[]} */
function testFindings(changes, base, head, ts) {
  const files = changes.filter((c) => TEST_FILE.test(c.path)).map((c) => c.path).sort();
  const parse = (tree, path) => {
    const text = tree.read(path);
    return text === undefined ? undefined : parseTestFile(text, path, ts);
  };
  const parsed = files.map((path) => ({ path, before: parse(base, path), after: parse(head, path) }));
  /** @type {Finding[]} */
  const findings = [];

  /** The occurrences of each title one side has beyond the other: the last ones, in file order. */
  const beyond = (mine = [], theirs = []) => {
    const left = tally(theirs.map((t) => t.title));
    const out = [];
    for (const t of mine) {
      if ((left.get(t.title) ?? 0) > 0) bump(left, t.title, -1);
      else out.push(t);
    }
    return out;
  };
  // What each file's head has beyond its base: first taken as tests moved from another file, then as renames here.
  /** @type {Map<string, { title: string, assertions: number, skipped: boolean }[]>} */
  const added = new Map(parsed.map(({ path, before, after }) => [path, beyond(after?.tests, before?.tests)]));
  /** @type {Map<string, { title: string, assertions: number, skipped: boolean }[]>} */
  const goneByFile = new Map();
  for (const { path, before, after } of parsed) {
    if (!before) continue;
    const gone = [];
    for (const lost of beyond(before.tests, after?.tests)) {
      const to = [...added].find(([dest, extra]) => dest !== path && ciRun(dest) !== undefined && ciRun(dest) === ciRun(path) && extra.some((t) => t.title === lost.title));
      if (!to) { gone.push(lost); continue; }
      const [dest, extra] = to;
      const moved = extra.splice(extra.findIndex((t) => t.title === lost.title), 1)[0];
      // A skip in a file that existed is caught by that file's own skip count.
      if (moved.skipped && !lost.skipped && parsed.find((f) => f.path === dest)?.before === undefined) findings.push({ kind: "skips", path: dest, detail: `moved from ${path} and skipped: "${short(lost.title)}"` });
      else if (!moved.skipped && moved.assertions < lost.assertions) findings.push({ kind: "assertions", path: dest, detail: `assertions fell from ${lost.assertions} to ${moved.assertions}: "${short(lost.title)}", moved from ${path}` });
    }
    goneByFile.set(path, gone);
  }

  for (const { path, before, after } of parsed) {
    if (!before) continue;
    const gone = goneByFile.get(path) ?? [];
    if (!after) {
      if (gone.length > 0 || before.tests.length === 0) {
        findings.push({ kind: "deleted test files", path, detail: before.tests.length === 0 ? "deleted (no tests found in it)" : `deleted; ${gone.length} of its ${before.tests.length} tests are found in no other test file that the same CI run reads: ${gone.slice(0, 5).map((t) => `"${short(t.title)}"`).join(", ")}${gone.length > 5 ? ", ..." : ""}` });
      }
      continue;
    }
    const fresh = added.get(path) ?? [];
    const { pairs, unpaired } = pairRenames(gone.map((t) => t.title), fresh.map((t) => t.title));
    for (const title of unpaired) findings.push({ kind: "removed tests", path, detail: `removed: "${short(title)}"` });
    for (const [from, to] of pairs) {
      const was = gone.find((t) => t.title === from);
      const now = fresh.find((t) => t.title === to);
      // A rename into a skip is reported once, by the file's skip count.
      if (!was || !now || now.skipped) continue;
      if (now.assertions < was.assertions) findings.push({ kind: "assertions", path, detail: `assertions fell from ${was.assertions} to ${now.assertions}: "${short(from)}", renamed "${short(to)}"` });
    }

    const skipsBefore = tally(before.skips);
    for (const [skip, n] of tally(after.skips)) if (n > (skipsBefore.get(skip) ?? 0)) findings.push({ kind: "skips", path, detail: `new skip: ${short(skip)}` });

    const once = (tests) => {
      const byTitle = new Map();
      const counts = tally(tests.map((t) => t.title));
      // A test that became a skip is reported as one; its assertions are not counted again.
      for (const t of tests) if (counts.get(t.title) === 1 && !t.skipped) byTitle.set(t.title, t.assertions);
      return byTitle;
    };
    const assertionsAfter = once(after.tests);
    for (const [title, n] of once(before.tests)) {
      const m = assertionsAfter.get(title);
      if (m !== undefined && m < n) findings.push({ kind: "assertions", path, detail: `assertions fell from ${n} to ${m} in "${short(title)}"` });
    }

    for (const [list, n] of after.pins) {
      const was = before.pins.get(list) ?? 0;
      if (n > was) findings.push({ kind: "baselines", path, detail: `${list} (known holes and pinned findings) grew from ${was} to ${n} entries` });
    }
  }
  findings.push(...harnessPinFindings(files, base, head));
  return findings;
}

/** A harness finding newly pinned as today's (wrong) behaviour. */
function harnessPinFindings(files, base, head) {
  const ids = (tree, paths) => new Set(paths.flatMap((path) => [...(tree.read(path) ?? "").matchAll(HARNESS_PIN)].map((m) => m[1]).filter((id) => /\w/.test(id))));
  const after = ids(head, files.filter((p) => !GUARD_SELF.test(p)));
  if (after.size === 0) return [];
  const before = ids(base, base.grep(/pinned(Rewrite|Store|Ingress)?\(/, "tests/"));
  return [...after].filter((id) => !before.has(id)).sort().map((id) => ({ kind: /** @type {const} */ ("baselines"), path: files.find((p) => (head.read(p) ?? "").includes(id)) ?? "tests/", detail: `new harness finding pinned as today's behaviour: ${id}` }));
}

/** @param {Change[]} changes @param {Tree} base @param {Tree} head @returns {Finding[]} */
function quarantineFindings(changes, base, head) {
  if (!changes.some((c) => c.path === QUARANTINE)) return [];
  const keys = (tree) => {
    try {
      const list = JSON.parse(tree.read(QUARANTINE) ?? "[]");
      return new Set(Array.isArray(list) ? list.map((e) => `${e?.file}: "${short(String(e?.test))}"`) : []);
    } catch {
      return new Set();
    }
  };
  const before = keys(base);
  return [...keys(head)].filter((k) => !before.has(k)).map((k) => ({ kind: /** @type {const} */ ("skips"), path: QUARANTINE, detail: `quarantined: ${k}` }));
}

/** A test file pattern added to a vitest config's `exclude`, or taken from its `include`. */
function vitestConfigFindings(changes, base, head, ts) {
  /** @type {Finding[]} */
  const findings = [];
  for (const { path } of changes.filter((c) => VITEST_CONFIGS.test(c.path))) {
    const lists = (tree) => {
      const text = tree.read(path);
      /** @type {{ include: string[], exclude: string[] }} */
      const out = { include: [], exclude: [] };
      if (text === undefined) return out;
      const visit = (node) => {
        if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && (node.name.text === "include" || node.name.text === "exclude")) {
          const value = unwrap(node.initializer, ts);
          if (ts.isArrayLiteralExpression(value)) for (const e of value.elements) if (ts.isStringLiteralLike(e)) out[node.name.text].push(e.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
      return out;
    };
    const before = lists(base);
    const after = lists(head);
    for (const entry of after.exclude.filter((e) => !before.exclude.includes(e))) findings.push({ kind: "skips", path, detail: `excluded from the run: ${entry}` });
    for (const entry of before.include.filter((e) => !after.include.includes(e))) findings.push({ kind: "skips", path, detail: `no longer included in the run: ${entry}` });
  }
  return findings;
}

// ---------------------------------------------------------------- fixtures

const isFixture = (path) => path.startsWith("tests/fixtures/") || path.includes("/__snapshots__/") || path.endsWith(".snap") || (path.startsWith("tests/") && /golden/i.test(path) && !TEST_FILE.test(path));

/** A fixture or snapshot that lost lines. One that only gained lines (a new snapshot entry) checks no less. */
function fixtureFindings(changes) {
  return changes.filter((c) => isFixture(c.path) && c.status !== "A" && !(c.deleted === 0)).map((c) => ({
    kind: /** @type {const} */ ("fixtures"),
    path: c.path,
    detail: c.status === "D" ? `deleted (${c.deleted} lines)` : Number.isNaN(c.deleted) ? "binary file changed" : `rewritten: +${c.added} -${c.deleted} lines`,
  }));
}

// ---------------------------------------------------------------- baselines

/** @returns {Record<string, number>} */
function coverageThresholds(text) {
  const block = /thresholds\s*:\s*\{([^}]*)\}/.exec(text)?.[1];
  if (!block) return {};
  return Object.fromEntries([...block.matchAll(/(\w+)\s*:\s*(\d+(?:\.\d+)?)/g)].map((m) => [m[1], Number(m[2])]));
}

function constNumber(text, name) {
  const m = new RegExp(`\\bconst\\s+${name}\\s*(?::[^=]+)?=\\s*([\\d_]+(?:\\.\\d+)?)\\s*;`).exec(text);
  return m ? { [name]: Number(m[1].replace(/_/g, "")) } : {};
}

function kilobyteLimit(text) {
  const m = /toBeLessThanOrEqual\(\s*(\d+)\s*\*\s*1024\s*\)/.exec(text);
  return m ? { "size in KB": Number(m[1]) } : {};
}

/** @param {Change[]} changes @param {Tree} base @param {Tree} head @param {typeof import("typescript")} ts @returns {Finding[]} */
function baselineFindings(changes, base, head, ts) {
  const changed = new Set(changes.map((c) => c.path));
  /** @type {Finding[]} */
  const findings = [];
  for (const baseline of NUMERIC_BASELINES) {
    if (!changed.has(baseline.path)) continue;
    const before = baseline.values(base.read(baseline.path) ?? "");
    const after = baseline.values(head.read(baseline.path) ?? "");
    for (const [name, was] of Object.entries(before)) {
      const now = after[name];
      if (now === undefined) findings.push({ kind: "baselines", path: baseline.path, detail: `${baseline.what} ${name} (${was}) is gone` });
      else if (baseline.worse === "lower" ? now < was : now > was) findings.push({ kind: "baselines", path: baseline.path, detail: `${baseline.what} ${name} went from ${was} to ${now}` });
    }
  }
  if (changed.has(SUPPRESSIONS)) {
    // A rule this change adds starts with its existing violations suppressed: that is its baseline, not a weakening.
    const config = "eslint.config.js";
    const before = eslintRules(base.read(config), ts);
    const newRules = new Set([...eslintRules(head.read(config), ts).keys()].filter((rule) => !before.has(rule)));
    findings.push(...suppressionFindings(base.read(SUPPRESSIONS), head.read(SUPPRESSIONS), newRules));
  }
  for (const path of [...changed].filter((p) => ESLINT_CONFIG.test(p))) findings.push(...eslintConfigFindings(path, base.read(path), head.read(path), ts));
  return findings;
}

/** @param {string | undefined} before @param {string | undefined} after @param {Set<string>} [newRules] rules the change adds @returns {Finding[]} */
function suppressionFindings(before, after, newRules = new Set()) {
  const counts = (text) => {
    /** @type {Map<string, number>} */
    const out = new Map();
    if (text === undefined) return out;
    let data;
    try { data = JSON.parse(text); } catch { return out; }
    for (const [file, rules] of Object.entries(data ?? {})) {
      for (const [rule, v] of Object.entries(rules ?? {})) if (!newRules.has(rule)) out.set(`${file}: ${rule}`, Number(v?.count ?? 0));
    }
    return out;
  };
  const was = counts(before);
  return [...counts(after)].filter(([key, n]) => n > (was.get(key) ?? 0)).map(([key, n]) => ({
    kind: /** @type {const} */ ("baselines"),
    path: SUPPRESSIONS,
    detail: was.has(key) ? `suppressions grew: ${key} ${was.get(key)} to ${n}` : `new suppression: ${key} (${n})`,
  }));
}

/** Written as words in this repo; a bare 0/1/2 is not read (an option such as `max: 2` would pass for one). */
const SEVERITY = { off: 0, warn: 1, error: 2 };

/**
 * Every `"rule": severity` and `"rule": [severity, limit or { max }]` written in an
 * eslint config, by rule.
 * @returns {Map<string, { severity: number, limit?: number }[]>}
 */
function eslintRules(text, ts) {
  /** @type {Map<string, { severity: number, limit?: number }[]>} */
  const rules = new Map();
  if (text === undefined) return rules;
  const severityOf = (node) => {
    if (node && ts.isStringLiteral(node) && Object.hasOwn(SEVERITY, node.text)) return SEVERITY[/** @type {keyof typeof SEVERITY} */ (node.text)];
    return undefined;
  };
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      const value = unwrap(node.initializer, ts);
      let severity = severityOf(value);
      let limit;
      if (severity === undefined && ts.isArrayLiteralExpression(value)) {
        severity = severityOf(value.elements[0]);
        const option = value.elements[1] && unwrap(value.elements[1], ts);
        if (option && ts.isNumericLiteral(option)) limit = Number(option.text);
        else if (option && ts.isObjectLiteralExpression(option)) {
          const max = option.properties.find((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "max");
          if (max && ts.isPropertyAssignment(max) && ts.isNumericLiteral(max.initializer)) limit = Number(max.initializer.text);
        }
      }
      if (severity !== undefined) {
        const list = rules.get(node.name.text) ?? [];
        list.push(limit === undefined ? { severity } : { severity, limit });
        rules.set(node.name.text, list);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("eslint.config.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  return rules;
}

function eslintConfigFindings(path, before, after, ts) {
  const was = eslintRules(before, ts);
  const now = eslintRules(after, ts);
  const names = ["off", "warn", "error"];
  const describe = (list) => (list.length === 0 ? "absent" : list.map((r) => names[r.severity] + (r.limit === undefined ? "" : ` ${r.limit}`)).join(", "));
  /** @type {Finding[]} */
  const findings = [];
  for (const rule of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(rule) ?? [];
    const b = now.get(rule) ?? [];
    const count = (list, s) => list.filter((r) => r.severity === s).length;
    // Fewer places at error, more turned off, or more at warn for a rule that was already set (a new rule at warn is not a weakening).
    const weaker = count(b, 2) < count(a, 2) || count(b, 0) > count(a, 0) || (a.length > 0 && count(b, 1) > count(a, 1));
    if (weaker) findings.push({ kind: "lint", path, detail: `rule ${rule}: ${describe(a)} became ${describe(b)}` });
    const limits = (list) => list.map((r) => r.limit).filter((l) => l !== undefined).sort((x, y) => x - y);
    const la = limits(a);
    const lb = limits(b);
    const raised = la.length > 0 && lb.length > 0 && (Math.max(...lb) > Math.max(...la) || (lb.length === la.length && lb.some((l, i) => l > la[i])));
    if (raised) {
      findings.push({ kind: "baselines", path, detail: `rule ${rule}: limit raised from ${la.join(", ")} to ${lb.join(", ")}` });
    }
  }
  const scopeBefore = eslintScopes(before, ts);
  const scopeAfter = eslintScopes(after, ts);
  const fresh = (a, b) => {
    const left = tally(a);
    return b.filter((x) => {
      if ((left.get(x) ?? 0) > 0) { bump(left, x, -1); return false; }
      return true;
    });
  };
  // An ignores entry of a block whose every rule is new is that rule's scope, not a weakening.
  const ofOldRules = (list) => list.filter((e) => e.rules.length === 0 || e.rules.some((rule) => was.has(rule))).map((e) => e.entry);
  for (const entry of new Set(fresh(ofOldRules(scopeBefore.ignores), ofOldRules(scopeAfter.ignores)))) findings.push({ kind: "lint", path, detail: `new ignores entry: ${entry}` });
  for (const entry of new Set(fresh(scopeBefore.loosened, scopeAfter.loosened))) findings.push({ kind: "lint", path, detail: `rules off or at warn for a new files entry: ${entry}` });
  return findings;
}

/**
 * The strings an eslint config lists in its `ignores` arrays, and in the `files`
 * of blocks that set a rule to off or warn, with consts written in the file
 * (`ignores: [...ALLOWLIST]`) resolved. A change elsewhere in the file is not
 * read: the file changes often, for reasons that weaken nothing.
 * @returns {{ ignores: { entry: string, rules: string[] }[], loosened: string[] }}
 */
function eslintScopes(text, ts) {
  /** @type {{ ignores: { entry: string, rules: string[] }[], loosened: string[] }} */
  const out = { ignores: [], loosened: [] };
  if (text === undefined) return out;
  const source = ts.createSourceFile("eslint.config.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** @type {Map<string, import("typescript").Expression>} */
  const consts = new Map();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) consts.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const strings = (node, depth = 0) => {
    const at = unwrap(node, ts);
    if (depth > 5) return [];
    if (ts.isStringLiteralLike(at)) return [at.text];
    if (ts.isIdentifier(at)) return consts.has(at.text) ? strings(consts.get(at.text), depth + 1) : [];
    if (ts.isSpreadElement(at)) return strings(at.expression, depth + 1);
    if (ts.isArrayLiteralExpression(at)) return at.elements.flatMap((e) => strings(e, depth + 1));
    return [];
  };
  const prop = (object, name) => object.properties.find((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const files = prop(node, "files");
      const rules = prop(node, "rules");
      let rulesObject = rules && ts.isPropertyAssignment(rules) ? unwrap(rules.initializer, ts) : undefined;
      if (rulesObject && ts.isIdentifier(rulesObject) && consts.has(rulesObject.text)) rulesObject = unwrap(consts.get(rulesObject.text), ts);
      const ruleNames = rulesObject && ts.isObjectLiteralExpression(rulesObject) ? rulesObject.properties.flatMap((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : [])) : [];
      const ignores = prop(node, "ignores");
      if (ignores && ts.isPropertyAssignment(ignores)) out.ignores.push(...strings(ignores.initializer).map((entry) => ({ entry, rules: ruleNames })));
      const loosens = rulesObject && ts.isObjectLiteralExpression(rulesObject) && rulesObject.properties.some((p) => {
        if (!ts.isPropertyAssignment(p)) return false;
        const value = unwrap(p.initializer, ts);
        const severity = ts.isArrayLiteralExpression(value) ? value.elements[0] : value;
        return severity !== undefined && ts.isStringLiteral(severity) && (severity.text === "off" || severity.text === "warn");
      });
      if (loosens && files && ts.isPropertyAssignment(files)) out.loosened.push(...strings(files.initializer));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Scripts that run the checks CI relies on: a change to one changes what checks a pull request. */
const CHECK_SCRIPTS = ["test", "test:coverage", "lint", "typecheck:tests", "deadcode", "deps:check"];

/** @param {Change[]} changes @param {Tree} base @param {Tree} head @returns {Finding[]} */
function checkScriptFindings(changes, base, head) {
  if (!changes.some((c) => c.path === "package.json")) return [];
  const scripts = (tree) => {
    try { return JSON.parse(tree.read("package.json") ?? "{}").scripts ?? {}; } catch { return {}; }
  };
  const before = scripts(base);
  const after = scripts(head);
  return CHECK_SCRIPTS.filter((name) => before[name] !== after[name]).map((name) => ({
    kind: /** @type {const} */ ("guard"),
    path: "package.json",
    detail: `the \`${name}\` script changed: ${JSON.stringify(before[name] ?? null)} became ${JSON.stringify(after[name] ?? null)}`,
  }));
}

// ---------------------------------------------------------------- lint escapes

/** @param {Change[]} changes @param {Tree} base @param {Tree} head @returns {Finding[]} */
function escapeFindings(changes, base, head) {
  /** @type {Finding[]} */
  const findings = [];
  for (const { path } of changes.filter((c) => c.status !== "D" && SOURCE_FILE.test(c.path) && !GUARD_SELF.test(c.path))) {
    const before = base.read(path) ?? "";
    const after = head.read(path) ?? "";
    for (const { name, pattern } of ESCAPES) {
      const n = (after.match(pattern) ?? []).length;
      const was = (before.match(pattern) ?? []).length;
      if (n > was) findings.push({ kind: "lint", path, detail: `${name}: ${was} to ${n}` });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- the marker

/** A glob of `*` (within a folder) and `**` (any depth) as a regular expression. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** @param {string[]} paths @param {MarkedArea[]} areas */
export function needsReview(paths, areas) {
  return areas.map((area) => {
    const globs = area.paths.map(globToRegExp);
    return { reason: area.reason, paths: paths.filter((p) => globs.some((g) => g.test(p))).sort() };
  }).filter((hit) => hit.paths.length > 0);
}

/** A change to the guard's own files: on a pull request the guard that runs is the target branch's copy, so the change takes effect once merged. */
function guardFindings(changes, areas) {
  const guard = areas.filter((a) => a.guard);
  return needsReview(changes.map((c) => c.path), guard).flatMap((hit) => hit.paths.map((path) => ({ kind: /** @type {const} */ ("guard"), path, detail: "changes what checks a pull request" })));
}
