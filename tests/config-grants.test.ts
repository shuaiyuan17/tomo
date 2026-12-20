import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { persistGroupGrant, revokeGroupGrant } = await import("../src/permissions/config-grants.js");
type GrantTarget = Parameters<typeof persistGroupGrant>[3];

const GROUP = "telegram:-100123";
let dir: string;
let configPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-config-grants-"));
  configPath = join(dir, "config.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function target(): GrantTarget {
  return { configPath, backupPath: join(dir, "config.json.bak"), live: { groupSandbox: { groups: {} } } as unknown as GrantTarget["live"] };
}

describe("an Always allow written into config.json", () => {
  it("refuses over a config symlink whose target is gone, leaving the link and the live config alone", () => {
    symlinkSync(join(dir, "unmounted", "config.json"), configPath);
    const t = target();
    expect(persistGroupGrant(GROUP, "read", "/tmp/x", t)).toBe(false);
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(t.live.groupSandbox.groups).toEqual({});
  });

  it("writes through a working config symlink to the file it names, keeping the link", () => {
    const real = join(dir, "real-config.json");
    writeFileSync(real, JSON.stringify({ model: "sonnet" }));
    symlinkSync(real, configPath);
    expect(persistGroupGrant(GROUP, "read", "/tmp/x", target())).toBe(true);
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    const saved = JSON.parse(readFileSync(real, "utf-8")) as { model: string; groupSandbox: { groups: Record<string, { extraRead: string[] }> } };
    expect(saved.model).toBe("sonnet");
    expect(saved.groupSandbox.groups[GROUP].extraRead).toEqual(["/tmp/x"]);

    expect(revokeGroupGrant(GROUP, "/tmp/x", target())).toBe(true);
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
  });

  it("refuses over a config.json that is not a JSON object, and leaves it as it is", () => {
    writeFileSync(configPath, "[]");
    expect(persistGroupGrant(GROUP, "write", "/tmp/x", target())).toBe(false);
    expect(readFileSync(configPath, "utf-8")).toBe("[]");
  });

  it("starts from nothing only when nothing is there", () => {
    expect(persistGroupGrant(GROUP, "read", "/tmp/x", target())).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).groupSandbox.groups[GROUP].extraRead).toEqual(["/tmp/x"]);
  });
});
