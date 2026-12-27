/**
 * The path resolution of src/agent/permission-paths.ts as it was before it
 * resolved a path with no link on the way in one realpath(3) call: the oracle
 * of tests/permission-paths-differential.test.ts (docs/regression-confidence.md,
 * "Differential testing"). Copied, not imported: the test swaps these in for the
 * module's own. Deleted with that test once the change has landed.
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve as pathResolve } from "node:path";

function abs(p: string, cwd: string): string {
  return isAbsolute(p) ? pathResolve(p) : pathResolve(cwd, p);
}

/** The data volume under its own mount point: macOS firmlinks it into `/`, so
 *  `/Users` and `/System/Volumes/Data/Users` are one directory. */
const DATA_VOLUME = /^\/System\/Volumes\/Data(?=\/.)/i;

function kernelName(real: string): string {
  const short = real.replace(DATA_VOLUME, "");
  if (short === real) return real;
  try {
    const a = statSync(short, { bigint: true });
    const b = statSync(real, { bigint: true });
    return a.ino === b.ino && a.dev === b.dev ? short : real;
  } catch {
    return real;
  }
}

const LOOKUP_PREFIX = /^\/+(?:\.\/+)*\.(?:nofollow|resolve|vol)(?:\/|$)/i;

function hasLookupPrefix(p: string): boolean {
  return LOOKUP_PREFIX.test(p);
}

function withoutLookupPrefix(segs: string[]): string[] {
  let at = 0;
  for (;;) {
    const seg = segs[at]?.toLowerCase();
    if (seg === ".nofollow") at += 1;
    else if (seg === ".resolve") at += 2;
    else return segs.slice(at);
  }
}

export function isAmbiguousPath(p: string, cwd: string): boolean {
  if (p.trim() !== p) return true;
  const tidy = abs(p, cwd);
  if (hasLookupPrefix(p) || hasLookupPrefix(tidy)) return true;
  return hasTraversalSegment(p) && realResolve(p, cwd, true) !== realResolve(tidy, cwd, true);
}

export function placesOnTheWay(path: string): string[] {
  const out: string[] = [];
  let rest = path.split("/").filter((s) => s !== "" && s !== ".");
  let at = "";
  for (let hops = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === "..") { at = dirname(at || "/").replace(/^\/$/, ""); continue; }
    const next = `${at}/${name}`;
    let link: string | undefined;
    try { link = readlinkSync(next); } catch { /* no link, or not there */ }
    if (link === undefined) { at = next; continue; }
    out.push(next);
    if (++hops > MAX_SYMLINK_HOPS) return out; // a loop opens nothing
    if (isAbsolute(link)) at = "";
    rest = [...link.split("/").filter((s) => s !== "" && s !== "."), ...rest];
  }
  return [...out, at || "/"].map((p) => kernelName(p));
}

const MAX_SYMLINK_HOPS = 32;

function hasTraversalSegment(p: string): boolean {
  return p.split("/").includes("..");
}

export function realResolve(p: string, cwd: string, canonical = false): string | null {
  // `canonical` (every deny caller) uses realpath(3), which returns names as
  // stored; the JS one keeps the caller's spelling (`/Uſers/…`). Allow callers
  // keep the JS form: there a failed comparison only denies.
  const rp = canonical ? (path: string) => kernelName(realpathSync.native(path)) : realpathSync;
  // Not `abs()`: `path.resolve` folds `..` before following links, the kernel
  // after (`link/../x` with `link -> memory/private/sub`).
  const raw = isAbsolute(p) ? p : `${cwd}/${p}`;
  const real = walkReal(canonical ? `/${withoutLookupPrefix(raw.split(/\/+/).filter((s) => s !== "" && s !== ".")).join("/")}` : raw, rp, { hops: 0 });
  // Again for a part that does not exist yet: whatever it becomes is not system content under that name.
  return canonical && real !== null ? real.replace(DATA_VOLUME, "") : real;
}

function walkReal(
  raw: string,
  rp: (p: string) => string,
  state: { hops: number },
): string | null {
  // `/` only: on POSIX `\` is part of a name, never a separator.
  const segs = raw.split(/\/+/).filter((s) => s !== "" && s !== ".");
  let current = "/";
  let exists = true;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (seg === "..") {
      // `current` is real, so this is the kernel's `..`.
      current = dirname(current);
      continue;
    }
    const next = current === "/" ? `/${seg}` : `${current}/${seg}`;
    if (!exists) {
      current = next;
      continue;
    }
    try {
      current = rp(next);
      continue;
    } catch {
      // Absent, not a directory, or a dangling link: see below.
    }
    let link: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {
      // Genuinely absent.
    }
    if (link !== null) {
      if (++state.hops > MAX_SYMLINK_HOPS) return null;
      const target = isAbsolute(link) ? link : `${current}/${link}`;
      const rest = segs.slice(i + 1).join("/");
      return walkReal(rest ? `${target}/${rest}` : target, rp, state);
    }
    exists = false;
    current = next;
  }
  return current;
}
