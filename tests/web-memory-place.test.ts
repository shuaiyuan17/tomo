import { describe, expect, it } from "vitest";
import { bodyOf, otherFields, placeHash, placeOf } from "../web/src/study-memory.js";

const focusOf = (hash: string) => hash.replace(/^#study\/memory\/?/, "") || null;

describe("memory page places", () => {
  it("round-trips every place through its hash", () => {
    for (const place of [
      { kind: "home" },
      { kind: "file", path: "projects/notes.md" },
      { kind: "section", section: "people" },
      { kind: "tree" },
      { kind: "folder", path: "projects/archive", section: "folders" },
      { kind: "folder", path: "groups/team", section: "groups" },
      { kind: "folder", path: "travel/journal", section: "journals" },
    ] as const) expect(placeOf(focusOf(placeHash(place)))).toEqual(place);
  });

  it("keeps a folder named like a file a folder", () => {
    const hash = placeHash({ kind: "folder", path: "projects/notes.md", section: "folders" });
    expect(placeOf(focusOf(hash))).toEqual({ kind: "folder", path: "projects/notes.md", section: "folders" });
  });

  it("gives each file too long for a link its own place", () => {
    const a = `projects/${"a".repeat(700)}.md`;
    const b = `projects/${"b".repeat(700)}.md`;
    const ha = placeHash({ kind: "file", path: a });
    const hb = placeHash({ kind: "file", path: b });
    expect(ha).not.toBe(hb);
    expect(placeOf(focusOf(ha))).toEqual({ kind: "file", path: a });
    expect(placeOf(focusOf(hb))).toEqual({ kind: "file", path: b });
    expect(placeHash({ kind: "file", path: a })).toBe(ha);
    expect(placeOf("~long999")).toEqual({ kind: "home" });
  });

  it("gives a folder too long for a link its own place", () => {
    const path = `projects/${"深".repeat(300)}`;
    const hash = placeHash({ kind: "folder", path, section: "folders" });
    expect(hash).toMatch(/~long\d+$/);
    expect(placeOf(focusOf(hash))).toEqual({ kind: "folder", path, section: "folders" });
  });

  it("never links a private path", () => {
    expect(placeHash({ kind: "file", path: "private/x.md" })).toBe("#study/memory");
  });

  it("splits frontmatter from the body", () => {
    expect(bodyOf("---\ndescription: d\n---\nbody")).toEqual({ body: "body", offset: 3, fields: ["description: d"] });
    expect(bodyOf("no front")).toEqual({ body: "no front", offset: 0, fields: [] });
  });

  it("never shows a person's handles among the other fields, indented or not", () => {
    const fields = ["name: Sam", "  telegram: @sam", "imessage: sam@example.com", "role: friend", "description: d"];
    expect(otherFields(fields, true)).toEqual(["role: friend"]);
    // Not read as a person (no name the server accepts): its handles are still never shown.
    expect(otherFields(fields, false)).toEqual(["name: Sam", "role: friend"]);
    // An indented description is not the one shown above, so it stays among the fields.
    expect(otherFields(["  description: d", "Description: D", "description: e"], false)).toEqual(["  description: d", "Description: D"]);
  });
});
