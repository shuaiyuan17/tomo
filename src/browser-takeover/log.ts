/**
 * The takeover record: who asked, when, which site (host only), how long it was
 * held, how it ended. Never a picture, a key, a typed character or a full
 * address. One JSON object per line under data/; only the daemon writes it.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";

/** Older lines are dropped when the daemon starts. */
const KEEP_LINES = 1_000;

export type TakeoverLogEntry =
  | { event: "requested"; id: string; session: string; site: string; at: number }
  | { event: "accepted"; id: string; at: number }
  | { event: "ended"; id: string; result: string; at: number; site?: string; waitedMs?: number; heldMs?: number; note?: string };

export function takeoverLogPath(tomoHome: string): string {
  return join(tomoHome, "data", "browser-takeovers.jsonl");
}

export class TakeoverLog {
  constructor(private readonly path: string) {}

  write(entry: TakeoverLogEntry): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) { log.warn({ err }, "Could not write the browser takeover log"); }
  }

  /** Requests the log has no end for (a stop or crash cut them). Unreadable: none, and the file is left alone. */
  unfinished(): Array<{ id: string; session: string }> {
    const lines = this.read();
    if (!lines) return [];
    const open = new Map<string, string>();
    for (const line of lines) {
      let entry: Partial<TakeoverLogEntry>;
      try { entry = JSON.parse(line) as Partial<TakeoverLogEntry>; } catch { continue; }
      if (entry.event === "requested" && typeof entry.id === "string" && typeof entry.session === "string") open.set(entry.id, entry.session);
      else if (entry.event === "ended" && typeof entry.id === "string") open.delete(entry.id);
    }
    return [...open].map(([id, session]) => ({ id, session }));
  }

  /** Keeps the last KEEP_LINES lines (daemon start only: it is the one writer). Unreadable lines are kept like any other. */
  trim(): void {
    const lines = this.read();
    if (!lines || lines.length <= KEEP_LINES) return;
    try { writeFileAtomicSync(this.path, `${lines.slice(-KEEP_LINES).join("\n")}\n`, { mode: 0o600, fsync: true }); }
    catch (err) { log.warn({ err }, "Could not trim the browser takeover log"); }
  }

  private read(): string[] | undefined {
    try { return readFileSync(this.path, "utf8").split("\n").filter((l) => l.length > 0); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn({ err }, "Could not read the browser takeover log");
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
  }
}
