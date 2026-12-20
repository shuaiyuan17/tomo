import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/logger.js";
import { ProfileBindings } from "../src/agent/profile-bindings.js";

let dir: string;
afterEach(() => { vi.restoreAllMocks(); if (dir) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => (dir = mkdtempSync(join(tmpdir(), "tomo-bindings-")));

describe("ProfileBindings", () => {
  it("keeps a binding across a restart and stays quiet when the file simply does not exist", () => {
    const warn = vi.spyOn(log, "warn");
    const file = join(tmp(), "b.json");
    const first = new ProfileBindings(file);
    first.set("dm:owner", "backup");
    expect(new ProfileBindings(file).get("dm:owner")).toBe("backup");
    expect(new ProfileBindings(join(dir, "none.json")).get("dm:owner")).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("a first set on a fresh instance keeps the bindings already on disk", () => {
    const file = join(tmp(), "b.json");
    new ProfileBindings(file).set("dm:owner", "backup");
    new ProfileBindings(file).set("task:s1", "primary");
    const after = new ProfileBindings(file);
    expect([after.get("dm:owner"), after.get("task:s1")]).toEqual(["backup", "primary"]);
  });

  it("warns when the file is corrupt, and never writes over it", () => {
    const warn = vi.spyOn(log, "warn");
    const file = join(tmp(), "b.json");
    writeFileSync(file, "{not json");
    const bindings = new ProfileBindings(file);
    expect(bindings.get("dm:owner")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    bindings.set("dm:owner", "backup");
    expect(bindings.get("dm:owner")).toBe("backup");
    expect(readFileSync(file, "utf8")).toBe("{not json");
  });

  it("warns when the binding cannot be saved, and still holds it in memory", () => {
    const warn = vi.spyOn(log, "warn");
    const file = join(tmp(), "b.json");
    const bindings = new ProfileBindings(file);
    expect(bindings.get("dm:owner")).toBeUndefined(); // the file is read on first use: before the directory appears
    mkdirSync(file); // a directory where the file should be: the rename fails
    bindings.set("dm:owner", "backup");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(bindings.get("dm:owner")).toBe("backup");
  });
});
