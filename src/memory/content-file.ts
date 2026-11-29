// memory_write's `content_file`: the new content read from a file the agent
// wrote first, so a long file isn't passed through a tool argument.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, sep } from "node:path";
import { homedir } from "node:os";
import { isInside, isInsideExact } from "../agent/permission-paths.js";

/** The largest file `content_file` reads. The write's own size rules still apply after it. */
export const CONTENT_FILE_MAX_BYTES = 256 * 1024;

export class ContentFileError extends Error {}

export interface ContentFileRules {
  /** Folders a content file may be in, by real path. Missing ones are skipped. */
  roots: string[];
  /** Never read from these (by real path, case-folded), even inside a root. */
  denied: string[];
}

/**
 * Where content files may come from: the workspace's `tmp/` (where the agent
 * is told to put temporary files), plus the folders the owner configured
 * (`memory.contentFileRoots`, e.g. where worktrees live). Denied whatever the
 * roots say: memory itself (a private file copied into a shared one), the
 * workspace's `secrets/`, Tomo's own data, logs and config, `~/.ssh` and the
 * keychains.
 */
export function contentFileRules(opts: { workspaceDir: string; tomoHome?: string; extraRoots: string[]; userHome?: string }): ContentFileRules {
  const home = opts.userHome ?? homedir();
  return {
    roots: [join(opts.workspaceDir, "tmp"), ...opts.extraRoots],
    denied: [
      join(opts.workspaceDir, "memory"),
      join(opts.workspaceDir, "secrets"),
      ...(opts.tomoHome ? [join(opts.tomoHome, "data"), join(opts.tomoHome, "logs"), join(opts.tomoHome, "config.json"), join(opts.tomoHome, ".env")] : []),
      join(home, ".ssh"),
      join(home, ".gnupg"),
      join(home, ".aws"),
      join(home, "Library", "Keychains"),
    ],
  };
}

/** Folder names that hold credentials wherever they are. */
const SECRET_DIR_NAMES = new Set(["secrets", ".ssh", ".gnupg", ".aws", "keychains", ".git"]);
/** File names that are credentials or key material wherever they are. */
const SECRET_FILE_RE = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\..*)?|.*\.(?:pem|key|p12|pfx|keychain|keychain-db|kdbx))$/i;

function real(p: string): string | null {
  try { return realpathSync.native(p); } catch { return null; }
}

/**
 * Read a content file: an absolute path, resolved through links, inside one
 * of the roots, not denied, not named like a credential, a plain file with a
 * single name, at most {@link CONTENT_FILE_MAX_BYTES}, and UTF-8 text.
 * Throws {@link ContentFileError} with the reason.
 *
 * Opened by its real path without following a final link, then checked by
 * the open descriptor, and the real path is checked again after reading: a
 * folder swapped for a link while this runs is caught. (Not airtight without
 * `openat`; the roots are the agent's own scratch folders, and a group's turn
 * never gets here.)
 */
export function readContentFile(path: unknown, rules: ContentFileRules): string {
  if (typeof path !== "string" || !path.trim()) throw new ContentFileError("content_file needs an absolute path.");
  const given = path.trim();
  if (!isAbsolute(given) || given.includes("\0")) throw new ContentFileError(`content_file must be an absolute path, e.g. ${join(rules.roots[0] ?? "/tmp", "draft.md")}.`);
  const where = real(given);
  if (where === null) throw new ContentFileError(`content_file ${given} doesn't exist or can't be read.`);
  const allowedIn = rules.roots.map(real).filter((r): r is string => r !== null);
  const roots = rules.roots.join(", ");
  if (!allowedIn.some((root) => isInsideExact(where, root) && where !== root)) {
    throw new ContentFileError(`content_file can only be read from ${roots}${where !== given ? ` (${given} leads to ${where})` : ""}. Write the content there first.`);
  }
  const deniedReal = rules.denied.map((d) => real(d) ?? d);
  if (deniedReal.some((d) => isInside(where, d))) throw new ContentFileError(`content_file ${given} is in a place memory can't be copied from.`);
  const parts = where.split(sep);
  if (parts.slice(0, -1).some((p) => SECRET_DIR_NAMES.has(p.toLowerCase())) || SECRET_FILE_RE.test(basename(where))) {
    throw new ContentFileError(`content_file ${given} looks like credentials or key material; it can't be copied into memory.`);
  }
  let fd: number;
  try { fd = openSync(where, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) {
    throw new ContentFileError(`content_file ${given} can't be opened (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ContentFileError(`content_file ${given} is not a plain file.`);
    // A second name could be anywhere (a hard link to a key file); the real path says nothing about it.
    if (st.nlink > 1) throw new ContentFileError(`content_file ${given} has more than one name (a hard link); copy it to a new file first.`);
    if (st.size > CONTENT_FILE_MAX_BYTES) throw new ContentFileError(`content_file ${given} is ${Math.ceil(st.size / 1024)} KB, over the ${CONTENT_FILE_MAX_BYTES / 1024} KB limit.`);
    // Read at most one byte past the limit, so a file that grew after fstat is caught too.
    const buf = Buffer.alloc(CONTENT_FILE_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > CONTENT_FILE_MAX_BYTES) throw new ContentFileError(`content_file ${given} is over the ${CONTENT_FILE_MAX_BYTES / 1024} KB limit.`);
    }
    bytes = buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
  if (real(given) !== where) throw new ContentFileError(`content_file ${given} changed while it was being read. Try again.`);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\0")) throw new ContentFileError(`content_file ${given} is not UTF-8 text.`);
  return text;
}
