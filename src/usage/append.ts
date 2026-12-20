import { appendFile, chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { isEnoent } from "../fs-utils.js";

const chains = new Map<string, Promise<unknown>>();

/**
 * The existing file's state: does it end without a final newline (torn), and
 * its permission bits. undefined: no file yet.
 */
async function inspect(path: string): Promise<{ torn: boolean; mode: number } | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
  try {
    const { size, mode } = await handle.stat();
    if (size === 0) return { torn: false, mode: mode & 0o777 };
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return { torn: last[0] !== 0x0a, mode: mode & 0o777 };
  } finally {
    await handle.close();
  }
}

export interface AppendModes {
  /** Mode for a file this append creates (an existing file keeps its own). */
  fileMode?: number;
  /** Mode for directories this append creates. */
  dirMode?: number;
}

/**
 * Appends to one path run in call order even unawaited. `line` is evaluated
 * at the write's turn (undefined skips); `onWritten` runs before the next
 * `line`, so its state matches the file. Rejects on a failed write, the chain
 * carries on. A torn tail gets a newline first, so it stays its own
 * (skipped) line; a too-wide file mode is tightened first.
 */
export function appendLineSerial(
  path: string,
  line: () => string | undefined,
  onWritten?: () => void,
  modes: AppendModes = {},
): Promise<boolean> {
  const run = (chains.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const text = line();
    if (text === undefined) return false;
    await mkdir(dirname(path), { recursive: true, ...(modes.dirMode !== undefined ? { mode: modes.dirMode } : {}) });
    const existing = await inspect(path);
    // An existing file wider than `fileMode` is tightened before anything more
    // is written into it.
    if (existing && modes.fileMode !== undefined && (existing.mode & ~modes.fileMode) !== 0) await chmod(path, modes.fileMode);
    const lead = existing?.torn ? "\n" : "";
    await appendFile(path, `${lead}${text}\n`, { encoding: "utf8", ...(modes.fileMode !== undefined ? { mode: modes.fileMode } : {}) });
    onWritten?.();
    return true;
  });
  chains.set(path, run);
  // Drop the entry once idle, so the map does not hold every path forever.
  void run.catch(() => undefined).finally(() => { if (chains.get(path) === run) chains.delete(path); });
  return run;
}
