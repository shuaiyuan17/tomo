import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

/**
 * A browser-side test (it imports web/src, and from src/ only the shared
 * protocol's types) builds fixtures the browser's types describe. tsconfig.tests.json
 * type-checks those against the web build's settings (`npm run typecheck:tests`),
 * so a fixture that misses a new protocol field fails there. Tests that also
 * reach server code are left out: the server and the browser each declare
 * their own i18next resources, which cannot share one program.
 */
function browserSideTests(): string[] {
  return readdirSync(join(root, "tests")).filter((name) => /\.test\.tsx?$/.test(name)).filter((name) => {
    const source = readFileSync(join(root, "tests", name), "utf8");
    if (!/(?:from\s*|import\s*\(\s*)["'`]\.\.\/web\/src\//.test(source)) return false;
    const reaches = source.split("\n").filter((line) => /["'`](?:\.\.\/src\/|\.\/helpers)/.test(line) && !line.includes("src/web/protocol.js"));
    return reaches.length === 0;
  }).map((name) => `tests/${name}`).sort();
}

describe("tsconfig.tests.json", () => {
  it("type-checks every browser-side test", () => {
    const config = JSON.parse(readFileSync(join(root, "tsconfig.tests.json"), "utf8")) as { include: string[] };
    expect(config.include.filter((path) => path.startsWith("tests/")).sort()).toEqual(browserSideTests());
  });
});
