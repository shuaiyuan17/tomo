import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sameFileOnDisk } from "../src/sessions/store-support.js";

// A transcript move asks whether two names are one file. Only a name that is
// not there is "missing"; one that cannot be examined is no answer at all.
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-same-file-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("sameFileOnDisk", () => {
  it("tells one inode, two inodes and a missing source apart", () => {
    writeFileSync(join(dir, "a"), "x");
    linkSync(join(dir, "a"), join(dir, "b"));
    writeFileSync(join(dir, "c"), "x");
    expect(sameFileOnDisk(join(dir, "a"), join(dir, "b"))).toBe("same");
    expect(sameFileOnDisk(join(dir, "a"), join(dir, "c"))).toBe("different");
    expect(sameFileOnDisk(join(dir, "a"), join(dir, "absent"))).toBe("different");
    expect(sameFileOnDisk(join(dir, "absent"), join(dir, "a"))).toBe("missing-source");
  });

  it("throws for a name that is there and cannot be examined, rather than calling the source gone", () => {
    writeFileSync(join(dir, "a"), "x");
    symlinkSync(join(dir, "loop"), join(dir, "loop"));
    expect(() => sameFileOnDisk(join(dir, "loop"), join(dir, "a"))).toThrow(/ELOOP/);
    expect(() => sameFileOnDisk(join(dir, "a"), join(dir, "loop"))).toThrow(/ELOOP/);
  });
});
