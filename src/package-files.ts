/**
 * What the installed package holds outside its code: the workspace defaults
 * and the built web UI. A package missing them starts anyway; the start logs
 * it, the web process refuses to report itself up, and `tomo doctor` says so.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** This file is `<package>/src/` under tsx and `<package>/dist/` installed: one level up either way. */
export const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const BUNDLED_DEFAULTS_DIR = join(PACKAGE_ROOT, "defaults");
export const WEB_ASSETS_DIR = join(PACKAGE_ROOT, "dist", "web-assets");

/** As `packageFileProblems` names it. */
export const WEB_INDEX_HTML = "dist/web-assets/index.html";

type Stat = (path: string) => { isFile(): boolean; isDirectory(): boolean };
export type PackageFileProblem = { path: string; problem: "missing" | "unreadable" };

/** Only a path that is not there (or not the kind asked for) is missing; one that cannot be looked at is unreadable, not missing. */
export function pathState(path: string, kind: "file" | "dir", stat: Stat = statSync): "present" | "missing" | "unreadable" {
  try {
    const found = stat(path);
    return (kind === "file" ? found.isFile() : found.isDirectory()) ? "present" : "missing";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

/** For the web process before it binds: true when the UI has no index.html. One that cannot be read throws, a failed start like any other. */
export function missingWebIndex(assetsDir: string, stat: Stat = statSync): boolean {
  const state = pathState(join(assetsDir, "index.html"), "file", stat);
  if (state === "unreadable") throw new Error("The web UI's index.html cannot be read");
  return state === "missing";
}

/** Package-relative paths this install lacks or cannot read. */
export function packageFileProblems(stat: Stat = statSync): PackageFileProblem[] {
  const problems: PackageFileProblem[] = [];
  const defaults = pathState(BUNDLED_DEFAULTS_DIR, "dir", stat);
  if (defaults !== "present") problems.push({ path: "defaults/", problem: defaults });
  const index = pathState(join(WEB_ASSETS_DIR, "index.html"), "file", stat);
  if (index !== "present") problems.push({ path: WEB_INDEX_HTML, problem: index });
  return problems;
}
