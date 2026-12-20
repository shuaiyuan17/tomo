import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { callReachesOtherGroupMemory, otherGroupMemoryDirs } = await import("../src/agent/private-memory-access.js");

let root: string;
let memoryDir: string;
let groupsDir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-other-group-memory-")));
  memoryDir = join(root, "memory");
  groupsDir = join(memoryDir, "groups");
  mkdirSync(join(groupsDir, "telegram_-200"), { recursive: true });
  writeFileSync(join(groupsDir, "telegram_-200", "notes.md"), "the other group's notes");
});
afterEach(() => {
  chmodSync(groupsDir, 0o755);
  rmSync(root, { recursive: true, force: true });
});

describe("another group's memory folder, when groups/ cannot be listed", () => {
  it("lists nothing only when there is no groups/ at all", () => {
    expect(otherGroupMemoryDirs(join(root, "nowhere"), "groups/telegram_-100")).toEqual([]);
    expect(otherGroupMemoryDirs(memoryDir, "groups/telegram_-100")).toEqual([join(groupsDir, "telegram_-200")]);
  });

  it.skipIf(process.getuid?.() === 0)("treats all of groups/ as another group's, so a link into one is still refused", () => {
    // Search (x) without read (r): the folder can be entered but not listed.
    chmodSync(groupsDir, 0o311);
    const otherGroupDirs = otherGroupMemoryDirs(memoryDir, "groups/telegram_-100");
    expect(otherGroupDirs).toEqual([groupsDir]);
    const link = join(root, "innocent.md");
    symlinkSync(join(groupsDir, "telegram_-200", "notes.md"), link);
    const call = { name: "Read", input: { file_path: link }, background: false, kind: "read" as const, path: link };
    expect(callReachesOtherGroupMemory(call, { cwd: root, memoryDir, ownGroupDir: "groups/telegram_-100", otherGroupDirs })).toBe(true);
  });
});
