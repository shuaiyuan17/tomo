import { afterAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// What the outside-edit scan records for a file whose read does not give its
// bytes: gone since the listing, grown past the cap since its size was taken,
// or not a plain file. Those reads race the disk, so a stand-in answers them.

const reads = vi.hoisted(() => ({ answer: new Map<string, "gone" | "grown">() }));
vi.mock("../src/workspace/memory-index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/workspace/memory-index.js")>();
  return {
    ...real,
    readMemoryFile: (abs: string, memoryDir: string, excludePrivate: boolean, ownGroupDir?: string, headBytes?: number, exact?: boolean) => {
      const name = abs.split("/").at(-1) ?? "";
      const answer = reads.answer.get(name);
      if (answer === "gone") return null;
      if (answer === "grown") return { bytes: Buffer.alloc(9), partial: true as const };
      return real.readMemoryFile(abs, memoryDir, excludePrivate, ownGroupDir, headBytes, exact);
    },
  };
});

const { scanMemoryFiles } = await import("../src/memory/outside.js");
const { memoryVersion } = await import("../src/workspace/memory-index.js");

const root = mkdtempSync(join(tmpdir(), "tomo-outside-reads-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the outside-edit scan, for a read that does not give the file", () => {
  it("leaves out a file gone since the listing, marks one grown past the cap, and keeps no version for a pipe", () => {
    const dir = join(root, "memory");
    mkdirSync(dir, { recursive: true });
    for (const name of ["gone.md", "grown.md", "plain.md"]) writeFileSync(join(dir, name), "abc");
    execFileSync("mkfifo", [join(dir, "pipe.md")]);
    reads.answer.set("gone.md", "gone").set("grown.md", "grown");
    const scan = scanMemoryFiles(dir, 0);
    expect(scan.files).toEqual([
      { path: "grown.md", bytes: 9, tooLarge: true },
      { path: "pipe.md", bytes: 0 },
      { path: "plain.md", bytes: 3, version: memoryVersion("abc") },
    ]);
    expect(scan.complete).toBe(true);
  });
});
