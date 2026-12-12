/** What identifies a directory Tomo made (device and inode), so a directory put in its place later is not taken for it. */
export function scratchIdentity(stat: { dev: number; ino: number }): string {
  return `${stat.dev}:${stat.ino}`;
}
