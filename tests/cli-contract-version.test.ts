import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// The probes (tests/cli-probe-*.test.ts) and the fixtures they compare with
// were recorded on one SDK and the CLI it ships. A bump must be looked at with
// them, not only pass them: a probe asserts what Tomo relies on, and cannot
// see a new behaviour nobody asked it about.

// The package's exports do not include its package.json: read it beside its entry point.
const sdkDir = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
const sdk = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf-8")) as { version: string; claudeCodeVersion?: string };

const WHAT_TO_DO = [
  "The installed Agent SDK or its bundled CLI is not the one the CLI probes were recorded on. Before changing tests/fixtures/cli-contract.json:",
  "1. run `npx vitest run tests/cli-probe-*.test.ts tests/cli-fake-parity.test.ts tests/cli-prose-corpus.test.ts` and read every failure as a change in what Tomo relies on;",
  "2. go through the inventory in docs/cli-contract.md: a row marked 'not probed' is checked by hand, and the manual probes listed there are run;",
  "3. for a failure, fix Tomo (or the fake, saying so in the parity table), never only the expectation;",
  "4. then set sdk and cli in tests/fixtures/cli-contract.json to the versions below, and the 'Recorded on' line in docs/cli-contract.md.",
].join("\n");

describe("the CLI the probes were recorded on", () => {
  it("is the one installed", () => {
    expect({ sdk: sdk.version, cli: sdk.claudeCodeVersion }, WHAT_TO_DO).toEqual({ sdk: CLI_CONTRACT.sdk, cli: CLI_CONTRACT.cli });
  });

  it("docs/cli-contract.md names the same versions", () => {
    const doc = readFileSync(new URL("../docs/cli-contract.md", import.meta.url), "utf-8");
    expect(doc).toContain(`Recorded on: Agent SDK ${CLI_CONTRACT.sdk}, Claude CLI ${CLI_CONTRACT.cli}.`);
  });
});

/** The names a module declares: top-level functions, classes, interfaces, types, enums and constants, a class's or an interface's members as `Class.member`, and a top-level object's keys as `object.key`. */
function declaredNames(file: string): Set<string> {
  const source = ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (node: ts.Node, owner: string | undefined, inFunction: boolean): void => {
    let name: string | undefined;
    let next = owner;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
      name = node.name.text;
      next = name;
    } else if ((ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessor(node) || ((ts.isPropertySignature(node) || ts.isMethodSignature(node)) && ts.isInterfaceDeclaration(node.parent))) && ts.isIdentifier(node.name)) {
      name = owner ? `${owner}.${node.name.text}` : node.name.text;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !inFunction) {
      name = node.name.text;
      next = name;
    } else if (ts.isPropertyAssignment(node) && !inFunction && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      name = owner ? `${owner}.${node.name.text}` : node.name.text;
    }
    if (name) names.add(name);
    ts.forEachChild(node, (child) => visit(child, next, inFunction || ts.isFunctionLike(node)));
  };
  visit(source, undefined, false);
  return names;
}

describe("the inventory in docs/cli-contract.md", () => {
  const doc = readFileSync(new URL("../docs/cli-contract.md", import.meta.url), "utf-8");
  const inventory = doc.slice(doc.indexOf("\n## Inventory\n"), doc.indexOf("\n## ", doc.indexOf("\n## Inventory\n") + 1));
  const root = new URL("..", import.meta.url).pathname;
  const sources = (readdirSync(join(root, "src"), { recursive: true }) as string[]).map((f) => `src/${f}`).filter((f) => /\.(?:ts|mjs|js)$/.test(f));
  /** Each `file` `declaration` pair in a row's Where column. */
  const places = inventory.split("\n").filter((line) => /^\| \d+ \|/.test(line))
    .flatMap((line) => [...(line.split("|")[3] ?? "").matchAll(/`([\w./-]+\.(?:ts|mjs|js))` `([\w.$]+)`/g)].map(([, file, name]) => ({ row: line.split("|")[1]!.trim(), file: file!, name: name! })));

  it("names places by file and declaration, never by line number (lines move with every change)", () => {
    expect(inventory).toContain("| 1 |");
    expect(places.length).toBeGreaterThan(100);
    expect(inventory.match(/`[\w./-]+\.(?:ts|mjs|js):\d+/g) ?? []).toEqual([]);
  });

  // Parses each file the inventory names, about forty of src/: 0.7 s on a CI runner, and under
  // coverage, which counts the compiler's blocks too, 1.2 s at the median and 2.1 s at worst of
  // eight runs, with one seen past the default 5 s.
  it("each named file exists, once, and declares what the row names", { timeout: 30_000 }, () => {
    const wrong: string[] = [];
    const parsed = new Map<string, Set<string>>();
    const namesIn = (path: string): Set<string> => parsed.get(path) ?? parsed.set(path, declaredNames(path)).get(path)!;
    for (const { row, file, name } of places) {
      const matches = sources.filter((f) => f === `src/${file}` || f.endsWith(`/${file}`));
      if (matches.length !== 1) { wrong.push(`#${row} ${file}: ${matches.length} files match`); continue; }
      if (!namesIn(join(root, matches[0]!)).has(name)) wrong.push(`#${row} ${file}: no declaration ${name}`);
    }
    expect(wrong).toEqual([]);
  });
});
