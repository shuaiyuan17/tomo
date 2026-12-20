/**
 * Type-check the tests (`npm run typecheck:tests`); vitest only strips types.
 * Every file under tests/ is picked up by itself, by what it imports:
 *
 * - browser: imports web/src, and from src/ only the shared protocol.
 *   Checked with the web build's settings (tsconfig.tests.json).
 * - backend: no web/src. Checked with the daemon's settings
 *   (tsconfig.tests.node.json, whose `exclude` lists the files that still had
 *   errors when this began: fix one, take it off the list, add none).
 * - mixed: web/src and server code. Not checked: the server and the browser
 *   each declare their own i18next resources, which cannot share one program.
 *
 * Both test configs switch `noUncheckedIndexedAccess` off: shipped code is held
 * to it, and a test that indexes a fixture it has just built gains nothing from it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");

/** @param {string} source @returns {"browser" | "backend" | "mixed"} */
export function testKind(source) {
  if (!/["'`](?:\.\.\/)+web\/src\//.test(source)) return "backend";
  const server = source.split("\n").some((line) => /["'`](?:(?:\.\.\/)+src\/|(?:\.\.?\/)+helpers)/.test(line) && !line.includes("src/web/protocol.js"));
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
  return { files: fileNames.filter((file) => !isTest(file) || testKind(readFileSync(file, "utf8")) === kind), options, errors, isTest };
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
