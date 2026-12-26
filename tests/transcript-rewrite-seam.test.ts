import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, accessSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));

import { Killed, fsSeam } from "./helpers/rewrite-fs-seam.js";

/** The seam sees every synchronous fs call, also one it has no wrapper of its own for: a call the code starts making is a point, not a blind spot. */
describe("fs seam", () => {
  const seam = fsSeam();
  const dir = mkdtempSync(join(tmpdir(), "tomo-seam-"));
  afterEach(() => seam.reset());
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

  it("names a call it has no wrapper for as a point, a write when it changes the disk", () => {
    const file = join(dir, "a.jsonl");
    writeFileSync(file, "0123456789\n");
    seam.as("cli", () => {
      truncateSync(file, 4);
      accessSync(file);
      symlinkSync(file, join(dir, "b.jsonl"));
    });
    expect(seam.points.map((p) => [p.op, p.write])).toEqual([["truncate", true], ["access", false], ["symlink", true]]);
    expect(readFileSync(file, "utf8")).toBe("0123");
  });

  it("kills and fails at such a point like at any other", () => {
    const file = join(dir, "c.jsonl");
    writeFileSync(file, "0123456789\n");
    seam.plan({ kind: "kill", actor: "cli", index: 0, when: "before" });
    expect(() => seam.as("cli", () => truncateSync(file, 4))).toThrow(Killed);
    expect(readFileSync(file, "utf8")).toBe("0123456789\n");
    seam.reset();
    seam.plan({ kind: "fault", actor: "cli", index: 0, code: "ENOSPC" });
    expect(() => seam.as("cli", () => truncateSync(file, 4))).toThrow(/ENOSPC/);
    expect(readFileSync(file, "utf8")).toBe("0123456789\n");
  });
});
