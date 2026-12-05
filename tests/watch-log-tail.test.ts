import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTail } from "../src/watch/tui/log-tail.js";

const rec = (i: number) => `${JSON.stringify({ time: i, level: 30, msg: `m${i}` })}\n`;

describe("watch log tail", () => {
  it("reads only the end of a big log", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-test-logtail-"));
    const path = join(dir, "tomo.log");
    writeFileSync(path, Array.from({ length: 20_000 }, (_, i) => rec(i)).join(""));
    const lines = readTail(path, 5);
    expect(lines.map((l) => l.msg)).toEqual(["m19995", "m19996", "m19997", "m19998", "m19999"]);
  });

  it("tops a freshly rotated log up from the plain previous file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-test-logtail-"));
    const path = join(dir, "tomo.log");
    writeFileSync(`${path}.1`, [1, 2, 3, 4].map(rec).join(""));
    writeFileSync(path, [5, 6].map(rec).join(""));
    expect(readTail(path, 4).map((l) => l.msg)).toEqual(["m3", "m4", "m5", "m6"]);
  });
});
