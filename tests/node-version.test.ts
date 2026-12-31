import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeSupported, nodeVersionProblem } from "../src/node-version.js";

// On an older Node, loading `node:sqlite` crashes, and npm's `engines` check
// only warns: the entry point checks first and says what to install.
describe("the Node.js version check", () => {
  it("accepts what package.json engines accepts", () => {
    for (const v of ["24.0.0", "v24.11.1", "25.2.0", "26.1.0", "v100.0.0"]) expect(nodeSupported(v)).toBe(true);
    for (const v of ["18.19.0", "20.11.1", "22.15.1", "22.16.0", "v22.22.0", "23.11.0", "not-a-version", ""]) expect(nodeSupported(v)).toBe(false);
    const engines = (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { engines: { node: string } }).engines.node;
    expect(engines).toBe(">=24.0.0");
  });

  it("says which version is needed and how to get it", () => {
    expect(nodeVersionProblem("24.0.0", "Tomo: npm install -g tomo-ai")).toBeNull();
    const text = nodeVersionProblem("v22.22.0", "Tomo: npm install -g tomo-ai")!;
    expect(text).toContain("Tomo needs Node.js 24 or newer; this is Node 22.22.0.");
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
