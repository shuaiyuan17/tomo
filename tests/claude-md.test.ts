import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const text = readFileSync(join(root, "CLAUDE.md"), "utf8");

describe("the root CLAUDE.md", () => {
  it("stays under 10 KB: every session in the repo loads it whole", () => {
    expect(
      Buffer.byteLength(text),
      "Put a rule about one area in that area's CLAUDE.md or the module's header, not in the root file.",
    ).toBeLessThanOrEqual(10 * 1024);
  });

  it("points only to files that exist", () => {
    const files = [...text.matchAll(/`((?:src|web|docs|tests)\/[\w./-]+\.(?:md|ts))`/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(8);
    expect(files.filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });

  it("is what AGENTS.md links to", () => {
    expect(readlinkSync(join(root, "AGENTS.md"))).toBe("CLAUDE.md");
  });
});
