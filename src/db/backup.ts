import { lstatSync, rmSync } from "node:fs";
import { dbFamily, openTomoDb } from "./index.js";

/** A file copy can catch `tomo.db` and its WAL at different moments, so backups use {@link snapshotDb}. */
export function isLiveDbFile(path: string, dbPath: string): boolean {
  return dbFamily(dbPath).includes(path);
}

/** `VACUUM INTO`, then `integrity_check`; a failed copy is removed. False only when nothing is at the path (a dangling link throws). */
export function snapshotDb(dbPath: string, dest: string): boolean {
  if (!lstatSync(dbPath, { throwIfNoEntry: false })) return false;
  const db = openTomoDb(dbPath, { readOnly: true, allowNewerSchema: true });
  try {
    db.vacuumInto(dest);
  } finally {
    db.close();
  }
  try {
    verifyDbFile(dest, { allowNewerSchema: true });
  } catch (err) {
    for (const p of dbFamily(dest)) rmSync(p, { force: true });
    throw err;
  }
  return true;
}

/** Also DbSchemaTooNewError unless `allowNewerSchema`: a restore must not leave what this Tomo refuses. */
export function verifyDbFile(path: string, opts: { allowNewerSchema?: boolean } = {}): void {
  const db = openTomoDb(path, { readOnly: true, allowNewerSchema: opts.allowNewerSchema === true });
  try {
    const result = db.check(true);
    if (result.length !== 1 || result[0] !== "ok") {
      throw new Error(`${path} failed integrity_check: ${result.slice(0, 5).join("; ")}`);
    }
  } finally {
    db.close();
  }
}
