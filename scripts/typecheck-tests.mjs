/**
 * Type-check the tests (`npm run typecheck:tests`); vitest only strips types.
 * Every file under tests/ is picked up by itself, by what it imports:
 *
 * - browser: imports web/src, and nothing on the server side that reaches the
 *   server's i18next declaration (`src/i18n/index.ts`). Checked with the web
 *   build's settings (tsconfig.tests.json).
 * - backend: no web/src. Checked with the daemon's settings
 *   (tsconfig.tests.node.json).
 * - mixed: web/src and server code that reaches that declaration. Not checked:
 *   the server and the browser each declare their own i18next resources, which
 *   cannot share one program.
 *
 * Imports are what TypeScript reads as imports (static, dynamic, `import()`
 * types), followed through src/ and tests/helpers; web/src is not followed (it
 * never holds the server's declaration). An import that does not resolve
 * counts as reaching it.
 *
 * Both test configs switch `noUncheckedIndexedAccess` off: shipped code is held
 * to it, and a test that indexes a fixture it has just built gains nothing from it.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const SERVER_I18N = join(root, "src", "i18n", "index.ts");
const WEB_SRC = /^(?:\.\.\/)+web\/src\//;

/** The relative specifiers `source` imports. */
function importsOf(source) {
  return ts.preProcessFile(source, true, true).importedFiles.map((file) => file.fileName).filter((name) => name.startsWith("."));
}

/** The file `spec` names from `from` (`.js` written for `.ts`/`.tsx`), or undefined. */
function resolveImport(from, spec) {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.js$/, "");
  return [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), base].find((file) => existsSync(file) && statSync(file).isFile());
}

const targets = new Map();

/** The files `file` imports that resolve. */
function targetsOf(file) {
  let found = targets.get(file);
  if (!found) {
    found = importsOf(readFileSync(file, "utf8")).map((spec) => resolveImport(file, spec)).filter((target) => target !== undefined);
    targets.set(file, found);
  }
  return found;
}

const reaching = new Map();

/** Does `file` import the server's i18next declaration, itself or through what it imports? */
function reachesServerI18n(file) {
  const known = reaching.get(file);
  if (known !== undefined) return known;
  const seen = new Set();
  const visit = (at) => {
    if (at === SERVER_I18N || reaching.get(at) === true) return true;
    if (seen.has(at) || !/\.tsx?$/.test(at) || relative(root, at).startsWith("web/")) return false;
    seen.add(at);
    const found = targetsOf(at).some(visit);
    // A file that reaches it always does; a "no" is final only for the file asked about.
    if (found) reaching.set(at, true);
    return found;
  };
  const found = visit(file);
  reaching.set(file, found);
  return found;
}

/** @param {string} source @param {string} [file] where the test sits (resolves its imports) @returns {"browser" | "backend" | "mixed"} */
export function testKind(source, file = join(root, "tests", "x.test.ts")) {
  const imports = importsOf(source);
  if (!imports.some((spec) => WEB_SRC.test(spec))) return "backend";
  const server = imports.some((spec) => {
    if (WEB_SRC.test(spec)) return false;
    const target = resolveImport(file, spec);
    return target === undefined || reachesServerI18n(target);
  });
  return server ? "mixed" : "browser";
}

/** The config's options, its source files, and the tests of one kind. */
function load(name, kind) {
  const path = join(root, name);
  const { config, error } = ts.readConfigFile(path, ts.sys.readFile);
  if (error) return { files: [], options: {}, errors: [error] };
  const missing = (config.exclude ?? []).filter((file) => !existsSync(join(root, file)));
  if (missing.length) throw new Error(`${name} excludes files that are gone; take them off its list: ${missing.join(", ")}`);
  const { fileNames, options, errors } = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, path);
  const isTest = (file) => relative(root, file).startsWith("tests");
  return { files: fileNames.filter((file) => !isTest(file) || testKind(readFileSync(file, "utf8"), file) === kind), options, errors, isTest };
}

function main() {
  const host = { getCanonicalFileName: (file) => file, getCurrentDirectory: () => root, getNewLine: () => "\n" };
  for (const [name, kind] of [["tsconfig.tests.json", "browser"], ["tsconfig.tests.node.json", "backend"]]) {
    const { files, options, errors, isTest } = load(name, kind);
    const found = errors.length ? errors : ts.getPreEmitDiagnostics(ts.createProgram(files, options));
    if (found.length) { console.error(ts.formatDiagnostics(found, host)); process.exitCode = 1; }
    else console.log(`${files.filter(isTest).length} ${kind} test files: no type errors`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
