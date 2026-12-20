import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotDb } from "../src/db/backup.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-db-snapshot-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("snapshotDb", () => {
  it("has nothing to copy only when nothing is at the path", () => {
    expect(snapshotDb(join(dir, "tomo.db"), join(dir, "copy.db"))).toBe(false);
  });

  it("fails, rather than leaving the database out, when tomo.db is a link whose target is gone", () => {
    symlinkSync(join(dir, "unmounted", "tomo.db"), join(dir, "tomo.db"));
    expect(() => snapshotDb(join(dir, "tomo.db"), join(dir, "copy.db"))).toThrow();
    expect(existsSync(join(dir, "copy.db"))).toBe(false);
  });
});
