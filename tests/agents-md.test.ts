import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const text = readFileSync(join(root, "AGENTS.md"), "utf8");
const files = [...text.matchAll(/`((?:src|web|docs|tests)\/[\w./-]+\.(?:md|ts))`/g)].map((m) => m[1]!);

describe("the root AGENTS.md", () => {
  it("stays under 10 KB: every session in the repo loads it whole", () => {
    expect(
      Buffer.byteLength(text),
      "Put a rule about one area in that area's AGENTS.md or the module's header, not in the root file.",
    ).toBeLessThanOrEqual(10 * 1024);
  });

  it("points only to files that exist", () => {
    expect(files.length).toBeGreaterThan(8);
    expect(files.filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });

  it("keeps the root and area instructions in regular files", () => {
    const areas = files.filter((file) => file.endsWith("/AGENTS.md"));
    for (const file of ["AGENTS.md", ...areas]) {
      expect(lstatSync(join(root, file)).isFile(), file).toBe(true);
    }
  });
});
