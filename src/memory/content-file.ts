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
 * The workspace's `tmp/` plus `memory.contentFileRoots`. Always denied:
 * memory itself, `secrets/`, Tomo's data, logs and config, `~/.ssh`, the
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
 * Absolute, resolved through links, inside a root, not denied or
 * credential-named, a single-name plain UTF-8 file under the size cap. Checked
 * by descriptor and re-resolved after reading (same device and inode), so a
 * folder swapped for a link mid-read is caught. A group's turn never gets here.
 */
export function readContentFile(path: unknown, rules: ContentFileRules): string {
  if (typeof path !== "string" || !path.trim()) throw new ContentFileError("content_file needs an absolute path.");
  const given = path.trim();
  if (!isAbsolute(given) || given.includes("\0")) throw new ContentFileError(`content_file must be an absolute path, e.g. ${join(rules.roots[0] ?? "/tmp", "draft.md")}.`);
  const where = real(given);
  if (where === null) throw new ContentFileError(`content_file ${given} doesn't exist or can't be read.`);
  refusePlace(given, where, rules);
  let fd: number;
  try { fd = openSync(where, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) {
    throw new ContentFileError(`content_file ${given} can't be opened (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  let bytes: Buffer;
  try {
    bytes = readOpened(fd, given, where);
  } finally {
    closeSync(fd);
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\0")) throw new ContentFileError(`content_file ${given} is not UTF-8 text.`);
  return text;
}

/** Throws unless the real path is strictly inside a root, outside every denied place, and not named like a credential. */
function refusePlace(given: string, where: string, rules: ContentFileRules): void {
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
}

/** The opened file's bytes: a plain file with one name, under the cap, still the file at `where` once read. */
function readOpened(fd: number, given: string, where: string): Buffer {
  const st = fstatSync(fd);
  const opened = { dev: st.dev, ino: st.ino };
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
  // A swap along the way would have opened another file; names counted with
  // the fd still open also catch a hard link made meanwhile.
  let at: { dev: number; ino: number } | null = null;
  try { at = lstatSync(where); } catch { /* removed meanwhile */ }
  if (real(given) !== where || !at || at.dev !== opened.dev || at.ino !== opened.ino || fstatSync(fd).nlink > 1) {
    throw new ContentFileError(`content_file ${given} changed while it was being read. Try again.`);
  }
  return buf.subarray(0, n);
}
