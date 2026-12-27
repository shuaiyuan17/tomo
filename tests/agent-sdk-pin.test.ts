import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const SDK = "@anthropic-ai/claude-agent-sdk";
const read = <T>(file: string): T => JSON.parse(readFileSync(join(root, file), "utf8")) as T;

interface Manifest { dependencies: Record<string, string> }
interface Lock { packages: Record<string, { version?: string; dependencies?: Record<string, string> }> }

// Tomo reads the SDK's stream shapes, its bundled CLI's output and files the
// CLI writes, none of which the SDK's version range promises. A range would
// let an install pick a build nobody ran the contract tests against, and
// `npm install <pkg>` writes a caret range unless told otherwise.
describe("the Agent SDK version", () => {
  const spec = read<Manifest>("package.json").dependencies[SDK];
  const lock = read<Lock>("package-lock.json").packages;

  it("is one exact version in package.json, not a range", () => {
    expect(spec, `${SDK} must be pinned as x.y.z: no ^, ~, tag or range`).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is the same version in the lockfile", () => {
    expect(lock[""]?.dependencies?.[SDK]).toBe(spec);
    expect(lock[`node_modules/${SDK}`]?.version).toBe(spec);
  });
});
