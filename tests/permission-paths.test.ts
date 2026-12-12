import { describe, expect, it } from "vitest";
import { FILE_WRITE_TOOLS, filePathOf } from "../src/agent/permission-paths.js";

describe("FILE_WRITE_TOOLS", () => {
  // Every write guard asks this one set: adding a tool here bars it in all of
  // them at once, so a change to the list must be a deliberate edit of this test.
  it("is exactly the SDK's file-writing tools", () => {
    expect([...FILE_WRITE_TOOLS].sort()).toEqual(["Edit", "MultiEdit", "NotebookEdit", "Write"]);
  });
});

describe("filePathOf", () => {
  it("reads notebook_path for NotebookEdit and file_path for every other tool", () => {
    const input = { file_path: "/a.md", notebook_path: "/b.ipynb" };
    expect(filePathOf("NotebookEdit", input)).toBe("/b.ipynb");
    expect(filePathOf("Write", input)).toBe("/a.md");
    expect(filePathOf("Read", input)).toBe("/a.md");
  });

  it("hands back a non-string value as given, for the caller to refuse", () => {
    expect(filePathOf("Edit", { file_path: 42 })).toBe(42);
    expect(filePathOf("NotebookEdit", { file_path: "/a.md" })).toBeUndefined();
  });
});
