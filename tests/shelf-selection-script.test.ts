import { describe, expect, it } from "vitest";
import { withSelectionScript } from "../src/shelf/selection-script.js";

const parts = (page: string | Buffer) => {
  const [before, script, after] = withSelectionScript(Buffer.from(page as string)).map((part) => part.toString("latin1"));
  return { before: before!, script: script!, after: after! };
};

describe("the selection script in a Shelf page", () => {
  it.each([
    ["<!doctype html><html lang='a>b'><head><title>T</title>", "<!doctype html><html lang='a>b'><head>"],
    ["\n<!-- made by hand --><!DOCTYPE html>\n<html>\n<body>x", "\n<!-- made by hand --><!DOCTYPE html>\n<html>\n"],
    ['<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="x"><head>\n<title>T', '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="x"><head>'],
    ["<!-- a --><?xml version='1.0'?><!-- b --><!doctype html><p>x", "<!-- a --><?xml version='1.0'?><!-- b --><!doctype html>"],
    ["<!doctype html>\n<p>no head, no body", "<!doctype html>\n"],
    ["<header>not a head</header>", ""],
    ["plain words", ""],
    ["", ""],
  ])("goes after the opening tags of %j, ahead of everything the page has", (page, before) => {
    expect(parts(page).before).toBe(before);
    expect(parts(page).before + parts(page).after).toBe(page);
  });

  it("leaves every byte of the page as it was, whatever its encoding, and after a byte order mark", () => {
    const page = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<html><head>"), Buffer.from([0xff, 0x00, 0xc3, 0x28])]);
    const [before, , after] = withSelectionScript(page);
    expect(Buffer.concat([before!, after!]).equals(page)).toBe(true);
    expect(before).toHaveLength(3 + "<html><head>".length);
  });

  it("leaves a UTF-16 page alone: bytes ahead of its mark would change how all of it is read", () => {
    for (const mark of [[0xff, 0xfe], [0xfe, 0xff]]) {
      const page = Buffer.concat([Buffer.from(mark), Buffer.from("<html>", "utf16le")]);
      expect(Buffer.concat(withSelectionScript(page)).equals(page)).toBe(true);
    }
  });

  it("gets through a large page, and one made to slow the search down (which would run past the test's own time)", () => {
    for (const page of ["<!--".repeat(20_000), " ".repeat(80_000), `<html ${"a='".repeat(30_000)}`, "<!-- -->".repeat(10_000), "<?".repeat(40_000), "<?x?>".repeat(10_000), Buffer.alloc(40 * 1024 * 1024, "x")]) {
      const [before, script, after] = withSelectionScript(Buffer.from(page as string));
      expect(before!.length + after!.length).toBe(Buffer.byteLength(page));
      expect(script!.length).toBeGreaterThan(0);
    }
  });
});
