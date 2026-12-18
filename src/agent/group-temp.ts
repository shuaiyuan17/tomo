/**
 * A group's own temp directory (#1028).
 *
 * The shared ones, `/tmp` and the per-user temp directory, hold what every
 * other conversation leaves there: the output of background commands (the CLI
 * keeps it under `/private/tmp/claude-<uid>/<directory>/<session>/tasks/`),
 * and whatever a command or a program of the owner wrote to a file in them. So a
 * group's own session, and its tasks, get one directory of their own and
 * neither of the shared ones; nothing has to be listed as closed.
 *
 * What goes there:
 * - the CLI's own files for the session (`CLAUDE_CODE_TMPDIR`), so the output
 *   of the group's background commands lies where the group may read it,
 *   whatever the session's id becomes;
 * - the shell's temp files, for which three variables are needed
 *   ({@link groupTempEnv}).
 *
 * A group summoned into the owner's DM runs in the owner's process, whose
 * files lie in the shared directories: its turns keep those.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { log } from "../logger.js";

/**
 * Short: a unix socket's path is capped at 104 bytes, and the CLI makes one
 * (`cc-socks/<pid>.sock`) in here, below the 57 the user's temp directory takes.
 */
const PREFIX = "tomo-g-";

/** Where the group `groupKey` keeps its temp files, made if need be; null when it cannot be (then it has none). */
export function groupTempDir(groupKey: string): string | null {
  try {
    const dir = join(realpathSync.native(tmpdir()), PREFIX + createHash("sha256").update(groupKey).digest("hex").slice(0, 10));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Without TMPDIR this is in /tmp, where anybody may have made it, or a link, first.
    const found = lstatSync(dir);
    if (!found.isDirectory() || (process.getuid && found.uid !== process.getuid())) throw new Error(`${dir} is not this user's directory`);
    return dir;
  } catch (err) {
    log.warn({ err, group: groupKey }, "No temp directory for this group");
    return null;
  }
}

/** Every group's directory, the one with `own` in it or not yet made: they all begin like this. */
export function groupTempPrefix(own: string | null): string | null {
  if (own !== null) return join(dirname(own), PREFIX);
  try {
    return join(realpathSync.native(tmpdir()), PREFIX);
  } catch {
    return null;
  }
}

/**
 * Where the CLI keeps the files of every session that was given no directory
 * of its own: those of other Claude sessions of this user, and Tomo's own when
 * it was started with a `CLAUDE_CODE_TMPDIR`.
 */
export function sharedCliTempDirs(): string[] {
  const name = `claude-${process.getuid?.() ?? 0}`;
  return [...new Set(["/private/tmp", process.env.CLAUDE_CODE_TMPDIR || "/private/tmp"])].map((dir) => join(dir, name));
}

/**
 * The temp files some of macOS's own tools make in `/tmp` whatever the
 * environment says: `diff <(a) <(b)` and `ed`. The profile lets a file of such
 * a name be MADE and nothing else: a tool goes on with the one it just made,
 * and another conversation's `diff.original` cannot be read, changed or moved
 * to where it could. (Not even deleted, since that is half of a move, so these
 * tools leave theirs behind for macOS to clear.)
 */
const TOOL_TEMP_NAMES: ReadonlyArray<readonly [before: string, random: number]> = [["diff\\.", 8], ["ed\\.", 6]];

/** {@link TOOL_TEMP_NAMES} as a sandbox profile's regex (it has no `{n}`). */
export const TOOL_TEMP_FILES = `^/private/tmp/(${TOOL_TEMP_NAMES.map(([before, random]) => before + "[A-Za-z0-9]".repeat(random)).join("|")})$`;

/**
 * The variables that bring a shell's temp files into `dir`:
 * - `TMPDIR`: node, python, git, npm, compilers, bash;
 * - `TMPPREFIX`: zsh's here-documents (`/tmp/zsh` otherwise);
 * - `DIRHELPER_USER_DIR_SUFFIX`: what asks macOS for the directory and not the
 *   environment (`mktemp`, Apple's tools) gets `<user temp>/<suffix>`, which is
 *   `dir` as long as Tomo's own TMPDIR is the user's temp directory.
 */
export function groupTempEnv(dir: string): Record<string, string> {
  return { TMPDIR: `${dir}/`, TMPPREFIX: `${dir}/zsh`, DIRHELPER_USER_DIR_SUFFIX: basename(dir) };
}
