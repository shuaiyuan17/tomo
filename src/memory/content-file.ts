// memory_write's `content_file`: the new content read from a file the agent
// wrote first, so a long file isn't passed through a tool argument.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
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
  /** Tomo's home: nothing in it but the workspace (its config, backups, data, logs, state). */
  tomoHome?: string;
  workspaceDir?: string;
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
    ...(opts.tomoHome ? { tomoHome: opts.tomoHome, workspaceDir: opts.workspaceDir } : {}),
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
const SECRET_FILE_RE = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\..*)?|tokens?(?:\..*)?|.*\.(?:pem|key|p12|pfx|keychain|keychain-db|kdbx))$/i;
/** Words in a file name that say it holds a secret: `api-key.txt`, `key.txt`, `private_key.json`, `secrets.yaml`, `passwords.md`. */
const SECRET_WORD_RE = /(?:^|[._-])(?:api[._-]?keys?|private[._-]?keys?|secret[._-]?keys?|access[._-]?keys?|keys?|secrets?|passwords?|passwd)(?:[._-]|$)/i;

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
 * the open descriptor; after reading, the real path is resolved again and the
 * file at the checked place must be the one opened (same device and inode),
 * so a folder swapped for a link while this runs is caught. A group's turn
 * never gets here.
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
  const homeReal = rules.tomoHome ? real(rules.tomoHome) ?? rules.tomoHome : undefined;
  const wsReal = rules.workspaceDir ? real(rules.workspaceDir) ?? rules.workspaceDir : undefined;
  // The workspace is let through only when it is inside Tomo's home, not around it.
  const inWorkspace = wsReal !== undefined && isInside(where, wsReal) && !(homeReal && isInside(homeReal, wsReal));
  if (deniedReal.some((d) => isInside(where, d)) || (homeReal && isInside(where, homeReal) && !inWorkspace)) {
    throw new ContentFileError(`content_file ${given} is in a place memory can't be copied from.`);
  }
  const parts = where.split(sep);
  if (parts.slice(0, -1).some((p) => SECRET_DIR_NAMES.has(p.toLowerCase())) || SECRET_FILE_RE.test(basename(where)) || SECRET_WORD_RE.test(basename(where))) {
    throw new ContentFileError(`content_file ${given} looks like credentials or key material; it can't be copied into memory.`);
  }
  let fd: number;
  try { fd = openSync(where, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) {
    throw new ContentFileError(`content_file ${given} can't be opened (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  let bytes: Buffer;
  let opened: { dev: number; ino: number };
  try {
    const st = fstatSync(fd);
    opened = { dev: st.dev, ino: st.ino };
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
    // What was opened must be what is at the checked place now: a folder along
    // the way swapped for a link (and back) while opening would have opened
    // another file, which is not the one there afterwards. Its names are
    // counted again with the descriptor still open, so a hard link made to it
    // meanwhile (to put it at the checked place) is caught too.
    let at: { dev: number; ino: number } | null = null;
    try { at = lstatSync(where); } catch { /* removed meanwhile */ }
    if (real(given) !== where || !at || at.dev !== opened.dev || at.ino !== opened.ino || fstatSync(fd).nlink > 1) {
      throw new ContentFileError(`content_file ${given} changed while it was being read. Try again.`);
    }
  } finally {
    closeSync(fd);
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\0")) throw new ContentFileError(`content_file ${given} is not UTF-8 text.`);
  return text;
}
