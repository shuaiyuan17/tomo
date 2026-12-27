/**
 * What the installed package holds outside its code: the workspace defaults
 * and the built web UI. A package missing them starts anyway; the start logs
 * it, the web process refuses to report itself up, and `tomo doctor` says so.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** This file is `<package>/src/` under tsx and `<package>/dist/` installed: one level up either way. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const BUNDLED_DEFAULTS_DIR = join(PACKAGE_ROOT, "defaults");
export const WEB_ASSETS_DIR = join(PACKAGE_ROOT, "dist", "web-assets");

/** As `missingPackageFiles` names it. */
export const WEB_INDEX_HTML = "dist/web-assets/index.html";

/** Package-relative paths this install lacks. */
export function missingPackageFiles(): string[] {
  return [
    ...(existsSync(BUNDLED_DEFAULTS_DIR) ? [] : ["defaults/"]),
    ...(existsSync(join(WEB_ASSETS_DIR, "index.html")) ? [] : [WEB_INDEX_HTML]),
  ];
}
