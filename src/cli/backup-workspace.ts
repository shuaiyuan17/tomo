import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { restoreLegsStaged, type StagedRestoreIo } from "./backup-restore.js";

/** A symlink's target, so staging is on the same volume and the link stays; a missing target still resolves, for the sweep. */
export function workspaceRestoreDest(workspaceDir: string): string {
  try {
    return realpathSync(workspaceDir);
  } catch {
    try {
      return resolve(dirname(workspaceDir), readlinkSync(workspaceDir));
    } catch {
      return workspaceDir;
    }
  }
}

/** Built whole beside the live one, live `.claude` included, and swapped by rename. */
export function restoreWorkspaceFromBackup(workspaceSrc: string, workspaceDir: string, io: StagedRestoreIo = {}): void {
  const dest = workspaceRestoreDest(workspaceDir);
  restoreLegsStaged([{
    label: "workspace/",
    src: workspaceSrc,
    dest,
    prepare: (staging) => {
      const liveClaude = join(dest, ".claude");
      if (!existsSync(liveClaude)) return;
      const stagedClaude = join(staging, ".claude");
      rmSync(stagedClaude, { recursive: true, force: true });
      copyTree(liveClaude, stagedClaude);
      mergeMissingBackupSkills(join(workspaceSrc, ".claude"), stagedClaude);
    },
  }], { copy: copyTree, ...io });
}

/** Relative links stay relative: the staged tree is a sibling, so they resolve the same. */
function copyTree(src: string, dest: string): void {
  cpSync(src, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
}

function mergeMissingBackupSkills(backupClaudeDir: string, liveClaudeDir: string): void {
  const backupSkills = join(backupClaudeDir, "skills");
  if (!existsSync(backupSkills)) return;

  const liveSkills = join(liveClaudeDir, "skills");
  // Kept as a link, what it points at is not this restore's to change.
  if ([liveClaudeDir, liveSkills].some((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())) return;
  mkdirSync(liveSkills, { recursive: true });
  for (const entry of readdirSync(backupSkills, { withFileTypes: true })) {
    const dest = join(liveSkills, entry.name);
    if (existsSync(dest)) continue;
    copyTree(join(backupSkills, entry.name), dest);
  }
}
