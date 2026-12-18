import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Which subscription profile each conversation runs on, kept across restarts so a
 *  resumed conversation stays on its account when failover is off. */
export class ProfileBindings {
  private readonly map = new Map<string, string>();

  constructor(private readonly file?: string) {
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) if (typeof v === "string") this.map.set(k, v);
    } catch { /* unreadable: start empty, conversations are adopted again */ }
  }

  get(key: string): string | undefined { return this.map.get(key); }

  set(key: string, name: string): void {
    if (this.map.get(key) === name) return;
    this.map.set(key, name);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)));
      renameSync(tmp, this.file);
    } catch { /* best effort: the in-memory binding still holds */ }
  }
}
