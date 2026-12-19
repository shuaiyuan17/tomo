import { describe, expect, it } from "vitest";
import { shelfHash, shelfPath, shelfRouteOf } from "../web/src/shelf/route.js";

describe("the Shelf's address", () => {
  it("names the top list, a top item, a folder and an item in a folder", () => {
    expect(shelfRouteOf("#shelf")).toEqual({ folder: null, name: null });
    expect(shelfRouteOf("#shelf/")).toEqual({ folder: null, name: null });
    expect(shelfRouteOf("#shelf/notes.md")).toEqual({ folder: null, name: "notes.md" });
    expect(shelfRouteOf("#shelf/Reports/")).toEqual({ folder: "Reports", name: null });
    expect(shelfRouteOf("#shelf/Reports/q3.html")).toEqual({ folder: "Reports", name: "q3.html" });
    expect(shelfRouteOf("#study")).toBeNull();
  });

  it("round-trips names with spaces, other scripts and characters that need encoding", () => {
    for (const [name, folder] of [["a b.md", null], ["周报 (v2).md", "旅行 2026"], ["50%#?.txt", "a&b"], ["x.md", "f%2Fg"]] as const) {
      expect(shelfRouteOf(shelfHash(name, folder))).toEqual({ folder, name });
      expect(shelfRouteOf(shelfHash(null, folder))).toEqual({ folder, name: null });
    }
    expect(shelfHash(null, null)).toBe("#shelf");
    expect(shelfHash("a.md", "F")).toBe("#shelf/F/a.md");
    expect(shelfHash(null, "F")).toBe("#shelf/F/");
  });

  it("takes anything deeper or undecodable as the top list", () => {
    expect(shelfRouteOf("#shelf/a/b/c.md")).toEqual({ folder: null, name: null });
    expect(shelfRouteOf("#shelf//c.md")).toEqual({ folder: null, name: null });
    expect(shelfRouteOf("#shelf/%E0%A4%A/x")).toEqual({ folder: null, name: null });
  });

  it("gives a file's path as the routes take it", () => {
    expect(shelfPath({ name: "a.md" })).toBe("a.md");
    expect(shelfPath({ name: "a.md", folder: "F" })).toBe("F/a.md");
  });
});
