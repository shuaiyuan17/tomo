import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";

/** Which subscription profile each conversation runs on, kept across restarts so a
 *  resumed conversation stays on its account when failover is off. The file is read
 *  on first use, not at construction: with subscription profiles off it is never used.
 *  A file that exists and will not read is never written over: bindings made
 *  meanwhile hold until restart only. */
export class ProfileBindings {
  private loaded?: Map<string, string>;
  private unreadable = false;

  constructor(private readonly file?: string) {}

  private get map(): Map<string, string> {
    if (this.loaded) return this.loaded;
    this.loaded = new Map();
    const file = this.file;
    if (!file) return this.loaded;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
      for (const [k, v] of Object.entries(raw)) if (typeof v === "string") this.loaded.set(k, v);
    } catch (error) {
      if (isEnoent(error)) return this.loaded;
      this.unreadable = true;
      log.warn({ file, error: String(error) }, "Claude profile bindings are unreadable: conversations will be adopted by whichever account is chosen, even with failover off");
    }
    return this.loaded;
  }

  get(key: string): string | undefined { return this.map.get(key); }

  set(key: string, name: string): void {
    if (this.map.get(key) === name) return;
    this.map.set(key, name);
    if (!this.file || this.unreadable) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)));
      renameSync(tmp, this.file);
    } catch (error) {
      log.warn({ file: this.file, error: String(error) }, "Could not save the Claude profile binding: it holds until restart only");
    }
  }
}
