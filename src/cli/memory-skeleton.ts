import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Today as a local YYYY-MM-DD: a core line's date is the owner's day, not UTC's. */
function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * MEMORY.md and private/MEMORY.md with their headings in place: a heading
 * change makes a live session reread the cores, so starting with them avoids
 * that. private/MEMORY.md opens with `## Don't keep`, at the top so a core cut
 * from the bottom still shows it. MEMORY.md is replaced only when missing or
 * with `overwrite`; private/MEMORY.md only when missing.
 */
export function writeMemoryCores(memoryDir: string, personality: { userName: string; agentName: string } | null, overwrite: boolean): string[] {
  const written: string[] = [];
  mkdirSync(join(memoryDir, "private"), { recursive: true });
  const shared = join(memoryDir, "MEMORY.md");
  if (!existsSync(shared) || overwrite) {
    // No name, no line: "call them ." is half a sentence.
    const owner = personality?.userName.trim()
      ? [`- ${localDate()} [said] ${personality.userName} set up ${personality.agentName}; call them ${personality.userName}.`]
      : [];
    writeFileSync(shared, ["## Owner", ...owner, "", "## Rules", "", "## Preferences", "", "## Ongoing", ""].join("\n"));
    written.push("MEMORY.md");
  }
  const priv = join(memoryDir, "private", "MEMORY.md");
  if (!existsSync(priv)) {
    writeFileSync(priv, ["## Don't keep", "", "## Private", ""].join("\n"));
    written.push("private/MEMORY.md");
  }
  return written;
}
