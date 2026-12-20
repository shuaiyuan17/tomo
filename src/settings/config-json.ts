import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";

/**
 * config.json as it is on disk; {} only when there is none. A symlink whose
 * target is gone (a volume not mounted) throws rather than reading as empty,
 * so a save never replaces the file with a near-empty one. Not an object (an
 * array, a number) throws too: no key could be kept in it.
 */
export function readConfigJson(path: string): Record<string, unknown> {
  try { lstatSync(path); } catch (err) {
    if (isEnoent(err)) return {};
    throw err;
  }
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config.json is not a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * Write config.json atomically, through a symlink to the file it names: the
 * rename would otherwise put a plain file where the link was. The caller holds
 * the config lock.
 */
export function writeConfigJson(path: string, value: Record<string, unknown>): void {
  writeJsonAtomicSync(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(path) : path, value, { mode: 0o600 });
}
