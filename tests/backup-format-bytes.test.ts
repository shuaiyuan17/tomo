import { describe, expect, it } from "vitest";
import { formatBytes } from "../src/cli/backup-restore.js";

// The one byte formatter `tomo backup` (sizes in the list and the "Backup
// complete" line) and `tomo backup restore` (the free-space refusal) share.
describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [1024, "1.0 KB"],
    [1536, "1.5 KB"],
    [1024 * 1024 - 1, "1024.0 KB"],
    [1024 * 1024, "1.0 MB"],
    [3.25 * 1024 * 1024, "3.3 MB"],
    [1024 ** 3 - 1, "1024.0 MB"],
    [1024 ** 3, "1.00 GB"],
    [1.255 * 1024 ** 3, "1.25 GB"],
    [2048 * 1024 ** 3, "2048.00 GB"],
  ])("%d bytes reads %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});
