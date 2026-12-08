import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepRestoreLeftovers } from "../src/cli/backup-restore.js";
import { restoreWorkspaceFromBackup, workspaceRestoreDest } from "../src/cli/backup-workspace.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "tomo-backup-workspace-test-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("restoreWorkspaceFromBackup", () => {
  it("restores workspace files while keeping live Claude state and skills", () => {
    const root = tempRoot();
    const workspaceSrc = join(root, "backup", "workspace");
    const workspaceDest = join(root, "custom-volume", "workspace");
    mkdirSync(join(workspaceSrc, ".claude", "skills", "backup-only"), { recursive: true });
    mkdirSync(join(workspaceSrc, ".claude", "skills", "shared"), { recursive: true });
    mkdirSync(join(workspaceDest, ".claude", "skills", "live-only"), { recursive: true });
    mkdirSync(join(workspaceDest, ".claude", "skills", "shared"), { recursive: true });

    writeFileSync(join(workspaceSrc, "SOUL.md"), "restored soul");
    writeFileSync(join(workspaceSrc, ".claude", "skills", "backup-only", "SKILL.md"), "backup");
    writeFileSync(join(workspaceSrc, ".claude", "skills", "shared", "SKILL.md"), "old backup");
    writeFileSync(join(workspaceDest, ".claude", "settings.json"), '{"live":true}');
    writeFileSync(join(workspaceDest, ".claude", "skills", "live-only", "SKILL.md"), "live");
    writeFileSync(join(workspaceDest, ".claude", "skills", "shared", "SKILL.md"), "current live");

    restoreWorkspaceFromBackup(workspaceSrc, workspaceDest);

    expect(readFileSync(join(workspaceDest, "SOUL.md"), "utf-8")).toBe("restored soul");
    expect(readFileSync(join(workspaceDest, ".claude", "settings.json"), "utf-8")).toBe('{"live":true}');
    expect(readFileSync(join(workspaceDest, ".claude", "skills", "live-only", "SKILL.md"), "utf-8")).toBe("live");
    expect(readFileSync(join(workspaceDest, ".claude", "skills", "shared", "SKILL.md"), "utf-8")).toBe("current live");
    expect(readFileSync(join(workspaceDest, ".claude", "skills", "backup-only", "SKILL.md"), "utf-8")).toBe("backup");
    expect(readdirSync(join(root, "custom-volume"))).toEqual(["workspace"]);
  });

  it("restores a workspace that has no live Claude directory", () => {
    const root = tempRoot();
    const workspaceSrc = join(root, "backup", "workspace");
    const workspaceDest = join(root, "custom-workspace");
    mkdirSync(workspaceSrc, { recursive: true });
    mkdirSync(workspaceDest, { recursive: true });
    writeFileSync(join(workspaceSrc, "AGENT.md"), "restored");
    writeFileSync(join(workspaceDest, "old.txt"), "remove me");

    restoreWorkspaceFromBackup(workspaceSrc, workspaceDest);

    expect(readFileSync(join(workspaceDest, "AGENT.md"), "utf-8")).toBe("restored");
    expect(existsSync(join(workspaceDest, "old.txt"))).toBe(false);
  });

  function liveAndBackup() {
    const root = tempRoot();
    const src = join(root, "backup", "workspace");
    const home = join(root, "home");
    const dest = join(home, "workspace");
    mkdirSync(src, { recursive: true });
    mkdirSync(join(dest, ".claude"), { recursive: true });
    writeFileSync(join(src, "SOUL.md"), "from the backup");
    writeFileSync(join(dest, "SOUL.md"), "live");
    writeFileSync(join(dest, "only-live.md"), "written since the backup");
    writeFileSync(join(dest, ".claude", "settings.json"), "{}");
    return { root, src, home, dest };
  }

  it.each([
    ["the copy fails", { copy: () => { throw new Error("ENOSPC"); } }],
    ["the swap fails", {
      rename: (from: string, to: string) => {
        if (from.includes(".restoring-")) throw new Error("EXDEV");
        renameSync(from, to);
      },
    }],
  ])("leaves the live workspace as it was when %s", (_what, io) => {
    const { src, home, dest } = liveAndBackup();

    expect(() => restoreWorkspaceFromBackup(src, dest, io)).toThrow();

    expect(readFileSync(join(dest, "SOUL.md"), "utf-8")).toBe("live");
    expect(readFileSync(join(dest, "only-live.md"), "utf-8")).toBe("written since the backup");
    expect(existsSync(join(dest, ".claude", "settings.json"))).toBe(true);
    expect(readdirSync(home)).toEqual(["workspace"]);
  });

  it("copies links as links and never touches what they point at", () => {
    const { root, src, dest } = liveAndBackup();
    const elsewhere = join(root, "other-disk");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "big.bin"), "kept");
    for (const dir of [src, dest]) {
      mkdirSync(join(dir, "tmp"));
      symlinkSync(elsewhere, join(dir, "tmp", "archive"));
      symlinkSync("SOUL.md", join(dir, "relative"));
    }

    // Linked skills: the backup's extra ones are not written through the link.
    mkdirSync(join(src, ".claude", "skills", "backup-only"), { recursive: true });
    symlinkSync(elsewhere, join(dest, ".claude", "skills"));

    restoreWorkspaceFromBackup(src, dest);

    expect(readdirSync(elsewhere)).toEqual(["big.bin"]);
    expect(readlinkSync(join(dest, "tmp", "archive"))).toBe(elsewhere);
    expect(readlinkSync(join(dest, "relative"))).toBe("SOUL.md");
    expect(readFileSync(join(elsewhere, "big.bin"), "utf-8")).toBe("kept");
  });

  it("replaces the directory behind a symlinked workspace, and finds its leftovers after a cut-off swap", () => {
    const { root, src, dest } = liveAndBackup();
    const link = join(root, "link");
    symlinkSync(dest, link);

    restoreWorkspaceFromBackup(src, link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dest, "SOUL.md"), "utf-8")).toBe("from the backup");

    renameSync(dest, `${dest}.pre-restore-20260101-000000-1`);
    expect(sweepRestoreLeftovers([{ label: "workspace/", dest: workspaceRestoreDest(link) }])).toMatchObject([{ recovered: true }]);
    expect(readFileSync(join(link, "SOUL.md"), "utf-8")).toBe("from the backup");
  });
});
