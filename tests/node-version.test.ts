import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeSupported, nodeVersionProblem } from "../src/node-version.js";

// On an older Node, `tomo` used to crash loading `node:sqlite`; npm's
// `engines` check only warns. The entry point now says what to install.
describe("the Node.js version check", () => {
  it("accepts what package.json engines accepts", () => {
    for (const v of ["22.16.0", "v22.22.0", "24.0.0", "26.1.0"]) expect(nodeSupported(v)).toBe(true);
    for (const v of ["18.19.0", "20.11.1", "22.15.1", "23.11.0"]) expect(nodeSupported(v)).toBe(false);
    const engines = (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { engines: { node: string } }).engines.node;
    expect(engines).toBe("^22.16.0 || >=24.0.0");
  });

  it("says which version is needed and how to get it", () => {
    expect(nodeVersionProblem("22.22.0")).toBeNull();
    const text = nodeVersionProblem("20.11.1")!;
    expect(text).toContain("this is Node 20.11.1");
    expect(text).toContain("brew install node@24");
    expect(text).toContain("npm install -g tomo-ai");
  });

  it("checks before loading anything else: the entry point imports only the check", () => {
    const entry = readFileSync(join(__dirname, "..", "src", "cli.ts"), "utf8");
    const staticImports = [...entry.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
    expect(staticImports).toEqual(["./node-version.js"]);
    expect(entry).toContain('await import("./cli-main.js")');
    expect(readFileSync(join(__dirname, "..", "src", "node-version.ts"), "utf8")).not.toMatch(/^import /m);
  });
});
