import { describe, expect, it } from "vitest";
import { missingWebIndex, pathState } from "../src/package-files.js";

const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const file = () => ({ isFile: () => true, isDirectory: () => false });
const dir = () => ({ isFile: () => false, isDirectory: () => true });

describe("what the install holds", () => {
  it("calls only a path that is not there missing; one that cannot be looked at is unreadable", () => {
    expect(pathState("/x", "file", file)).toBe("present");
    expect(pathState("/x", "dir", dir)).toBe("present");
    expect(pathState("/x", "file", dir)).toBe("missing");
    expect(pathState("/x", "file", fail("ENOENT"))).toBe("missing");
    expect(pathState("/x", "dir", fail("ENOTDIR"))).toBe("missing");
    expect(pathState("/x", "dir", fail("EACCES"))).toBe("unreadable");
    expect(pathState("/x", "file", fail("EIO"))).toBe("unreadable");
  });

  it("the web process: a missing index.html is assets_missing, one it cannot read is a failed start like any other", () => {
    expect(missingWebIndex("/assets", fail("ENOENT"))).toBe(true);
    expect(missingWebIndex("/assets", file)).toBe(false);
    expect(() => missingWebIndex("/assets", fail("EACCES"))).toThrow("cannot be read");
  });
});
