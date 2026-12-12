/**
 * What identifies a directory Tomo made, so a directory put in its place
 * later is not taken for it: device, inode, and when it was created (an
 * inode can be reused once the first directory is deleted; its birth time
 * then differs).
 */
export function scratchIdentity(stat: { dev: number; ino: number; birthtimeMs: number }): string {
  return `${stat.dev}:${stat.ino}:${Math.round(stat.birthtimeMs * 1000)}`;
}
