import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { e2eGroupArgs } from "../scripts/e2e-group.mjs";

/**
 * How CI's runners share the browser tests (tests/e2e/ci-groups.json,
 * scripts/e2e-group.mjs): every file runs on exactly one runner, and the
 * workflow starts a runner for every group.
 */
const root = join(import.meta.dirname, "..");
const groups = JSON.parse(readFileSync(join(root, "tests/e2e/ci-groups.json"), "utf8")) as Record<string, string[]>;
const named = Object.values(groups).flat();
const files = readdirSync(join(root, "tests/e2e")).filter((f) => f.endsWith(".e2e.ts")).map((f) => `tests/e2e/${f}`);

describe("the browser tests' CI groups", () => {
  it("name files that exist, each in one group, and none is called rest", () => {
    expect(named.filter((name) => !existsSync(join(root, `tests/e2e/${name}.e2e.ts`)))).toEqual([]);
    expect(named.filter((name, i) => named.indexOf(name) !== i)).toEqual([]);
    expect(Object.keys(groups)).not.toContain("rest");
  });

  it("every file is in exactly one runner's share: a group's, or rest's when no group names it", () => {
    const shares = [...Object.keys(groups), "rest"].map((group) => {
      const args: string[] = e2eGroupArgs(group);
      if (args[0] !== "--exclude") return args;
      const excluded = new Set(args.filter((arg) => arg !== "--exclude"));
      return files.filter((file) => !excluded.has(file));
    });
    expect(shares.flat().sort()).toEqual([...files].sort());
    expect(shares.at(-1)!.length).toBeGreaterThan(0);
  });

  it("a group the file does not have is an error, not an empty share that passes", () => {
    expect(() => e2eGroupArgs("other-1")).toThrow(/no group "other-1"/);
  });

  it("the workflow runs each group and rest, and nothing else", () => {
    const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const matrix = /\n {2}e2e:\n[\s\S]*?\n {8}group: \[([^\]]*)\]/.exec(workflow)?.[1];
    expect(matrix?.split(",").map((g) => g.trim()).sort()).toEqual([...Object.keys(groups), "rest"].sort());
  });
});
