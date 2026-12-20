import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { groupPathPolicy, hiddenMemoryDeny } = await import("../src/agent/group-fs-policy.js");
const { policyPlaces, signInPaths } = await import("../src/permissions/policy-places.js");

// What a group's sandbox denies is partly found by listing folders (links in
// Tomo's home, in the workspace's .claude/, in memory/). A folder that exists
// and cannot be listed or examined may hide such a link: the policy is then
// `unresolvable` (no shell, no file tools), never a deny list that left it out.
let root: string;
let tomoHome: string;
let ws: string;
const locked: string[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-fs-policy-unexaminable-")));
  tomoHome = join(root, "home");
  ws = join(tomoHome, "workspace");
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
});
afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755);
  rmSync(root, { recursive: true, force: true });
});
const lock = (dir: string, mode: number) => { chmodSync(dir, mode); locked.push(dir); };
const policy = () => groupPathPolicy({
  workspaceDir: ws,
  privateDir: join(ws, "memory", "private"),
  homeSceneDir: join(ws, "home"),
  tomoHome,
  dataDirs: [],
  userHome: join(root, "user"),
});

describe.runIf(process.getuid?.() !== 0)("a folder the group policy cannot examine", () => {
  it("is fully resolved when everything can be listed", () => {
    mkdirSync(join(ws, ".claude", "skills"), { recursive: true });
    expect(policy().unresolvable).toBeUndefined();
  });

  it("a workspace .claude/ that cannot be listed may link a skill elsewhere", () => {
    const shared = join(root, "shared-skill");
    mkdirSync(shared, { recursive: true });
    mkdirSync(join(ws, ".claude"), { recursive: true });
    symlinkSync(shared, join(ws, ".claude", "skills"));
    lock(join(ws, ".claude"), 0o311);
    expect(policy().unresolvable).toMatch(/\.claude cannot be listed/);
  });

  it("an entry of Tomo's home that cannot be lstat'd may be a link to a protected file", () => {
    writeFileSync(join(root, "real-token"), "secret");
    symlinkSync(join(root, "real-token"), join(tomoHome, "web-token"));
    lock(tomoHome, 0o444);
    expect(policy().unresolvable).toMatch(/web-token cannot be examined/);
  });

  it("a sign-in folder that can be searched but not listed may link its contents elsewhere", () => {
    const userHome = join(root, "user");
    const synced = join(root, "synced-projects");
    mkdirSync(synced, { recursive: true });
    mkdirSync(join(userHome, ".claude"), { recursive: true });
    symlinkSync(synced, join(userHome, ".claude", "projects"));
    const checked = policyPlaces({ home: userHome, tomoHome, workspaceDir: ws, dataDirs: [] });
    const withChecked = () => groupPathPolicy({ workspaceDir: ws, privateDir: join(ws, "memory", "private"), homeSceneDir: join(ws, "home"),
      tomoHome, dataDirs: [], userHome, checked });
    expect(withChecked().denyDirs).toContain(join(userHome, ".claude", "projects"));
    expect(withChecked().unresolvable).toBeUndefined();
    lock(join(userHome, ".claude"), 0o311);
    expect(signInPaths(userHome, {}).unresolvable).toMatch(/\.claude cannot be listed/);
    expect(withChecked().unresolvable).toMatch(/\.claude cannot be listed/);
  });

  it("an entry of memory/ that cannot be lstat'd may be a link to a hidden folder", () => {
    const memoryDir = join(ws, "memory");
    mkdirSync(join(memoryDir, "work"));
    lock(memoryDir, 0o444);
    expect(hiddenMemoryDeny({ memoryDir, keepDirs: [], keepCore: false }).unresolvable).toMatch(/cannot be examined/);
  });
});
