import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";

/**
 * Copies of the bundle's hashed files that outlive an upgrade.
 *
 * A page left open still asks for the chunks of the build it was loaded from
 * (the Study, Home and the rest are fetched when opened), but a rebuild
 * empties `dist/web-assets` and `npm install -g` replaces the whole package.
 * So the web process keeps its own copy of every `/assets/*` file it serves,
 * in Tomo's data folder, and falls back to it when the package no longer has
 * the name. Names carry a content hash: an old name can only mean the old file.
 *
 * A file is dropped KEPT_MS after the first copy that found it superseded.
 */
export const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** What `/assets/` serves: one flat folder of hashed names. */
export const ASSET_NAME = /^[A-Za-z0-9_-]+\.(js|css|woff2)$/;
/** The names of the bundle last copied: at the next copy those count as just superseded, however long ago this one was. */
const CURRENT = "current.json";

export const keptAssetsDir = (tomoHome: string): string => join(tomoHome, "data", "web", "assets");

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile() && ASSET_NAME.test(entry.name)).map((entry) => entry.name);
}

/** The previous bundle's names; null when there is a list that cannot be read (then nothing is pruned). */
async function previous(dir: string): Promise<string[] | null> {
  try {
    const value = JSON.parse(await readFile(join(dir, CURRENT), "utf8")) as unknown;
    return Array.isArray(value) && value.every((name) => typeof name === "string" && ASSET_NAME.test(name)) ? value as string[] : null;
  } catch (error) { return isEnoent(error) ? [] : null; }
}

/** Written beside and renamed into place, so a request never reads half a file. */
async function place(dir: string, name: string, write: (temp: string) => Promise<void>): Promise<void> {
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
  try { await write(temp); await rename(temp, join(dir, name)); }
  catch (error) { await rm(temp, { force: true }); throw error; }
}

/** Copies the packaged bundle (`assetsDir`) into `keptDir` and drops what has been superseded for longer than KEPT_MS. */
export async function keepAssets(assetsDir: string, keptDir: string, now = Date.now()): Promise<void> {
  const source = join(assetsDir, "assets");
  const current = await names(source);
  // A package without a bundle (a build under way) says nothing about what was superseded.
  if (!current.length) return;
  await mkdir(keptDir, { recursive: true, mode: 0o700 });
  if (!(await lstat(keptDir)).isDirectory()) throw new Error("the kept assets folder is not a folder");
  const before = await previous(keptDir);
  const seen = new Date(now);
  for (const name of current) {
    const kept = await lstat(join(keptDir, name)).catch(() => undefined);
    if (kept?.isFile() && kept.size === (await stat(join(source, name))).size) continue;
    await place(keptDir, name, async (temp) => { await copyFile(join(source, name), temp, constants.COPYFILE_FICLONE); await chmod(temp, 0o600); });
  }
  // In use until now: their time starts here, not when they were copied. One
  // whose time could not be moved would be pruned below while pages still use it.
  for (const name of new Set([...before ?? [], ...current])) {
    await utimes(join(keptDir, name), seen, seen).catch((error: unknown) => { if (!isEnoent(error)) throw error; });
  }
  if (before) {
    const live = new Set(current);
    for (const name of await names(keptDir)) {
      if (!live.has(name) && (await lstat(join(keptDir, name))).mtimeMs < now - KEPT_MS) await rm(join(keptDir, name), { force: true });
    }
  }
  await place(keptDir, CURRENT, (temp) => writeFile(temp, JSON.stringify(current), { mode: 0o600 }));
}
