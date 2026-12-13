import { createHash } from "node:crypto";
import { mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLockSync } from "../file-lock.js";
import { fsyncDirQuietly, isEnoent, readFileBoundedSync, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { isDmSessionKey } from "../sessions/keys.js";
import type { SubscriptionProvider } from "./provider-quotas.js";

export interface OwnerProviderExchange {
  provider: SubscriptionProvider;
  input: string;
  answer: string;
}

const MAX_EXCHANGES = 8;
const MAX_TEXT = 4_096;

function excerpt(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  // Leave room for the omission marker; never split a UTF-16 surrogate pair.
  return text.slice(0, MAX_TEXT - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function validExchange(value: unknown): value is OwnerProviderExchange {
  return isRecord(value) && (value.provider === "claude" || value.provider === "codex")
    && typeof value.input === "string" && value.input.length <= MAX_TEXT
    && typeof value.answer === "string" && value.answer.length <= MAX_TEXT;
}

/**
 * Only record private exchanges explicitly supplied by the owner-turn delivery path.
 * Ordinary transcripts also hold summons, cron and partial replies; none of them are a handoff source.
 */
export class OwnerProviderHistory {
  constructor(private readonly sessionsDir: string) {}

  private file(key: string): string {
    if (!isDmSessionKey(key) || key.length <= 3) throw new Error("Subscription handoffs need an owner DM session.");
    return join(this.sessionsDir, "provider-handoffs", createHash("sha256").update(key).digest("hex") + ".json");
  }

  /** A reset on an installation that never used handoffs does not create a state directory. */
  private directoryExists(file: string): boolean {
    try {
      if (!statSync(dirname(file)).isDirectory()) throw new Error("The private handoff directory is unreadable.");
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  read(key: string): OwnerProviderExchange[] {
    const file = this.file(key);
    let raw: string;
    try {
      const content = readFileBoundedSync(file, 512 * 1024); // All 8 × 2 excerpts fit even with JSON escaping.
      if (content.truncated) throw new Error("The private handoff history exceeds its size limit.");
      raw = content.text;
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    // Do not print an excerpt of a private conversation in a JSON parsing error.
    let data: unknown;
    try { data = JSON.parse(raw); } catch { /* invalid history below */ }
    if (!isRecord(data) || data.version !== 1 || data.sessionKey !== key || !Array.isArray(data.exchanges)
      || data.exchanges.length > MAX_EXCHANGES || !data.exchanges.every(validExchange)) {
      throw new Error("Could not read the private subscription handoff history.");
    }
    return data.exchanges.map(({ provider, input, answer }) => ({ provider, input, answer }));
  }

  record(key: string, provider: SubscriptionProvider, input: string, answer: string): void {
    const file = this.file(key);
    const exchange = { provider, input: excerpt(input), answer: excerpt(answer) };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    withFileLockSync(file + ".lock", () => {
      const exchanges = [...this.read(key).slice(-(MAX_EXCHANGES - 1)), exchange];
      writeJsonAtomicSync(file, { version: 1, sessionKey: key, exchanges }, { mode: 0o600, fsync: true });
    });
  }

  /** /new forgets even a damaged handoff. A failure to erase it is visible to the caller. */
  clear(key: string): void {
    const file = this.file(key);
    if (!this.directoryExists(file)) return;
    withFileLockSync(file + ".lock", () => {
      try { unlinkSync(file); fsyncDirQuietly(dirname(file)); } catch (err) { if (!isEnoent(err)) throw err; }
    });
  }

  rewind(key: string, count: number): void {
    const file = this.file(key);
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid number of exchanges to rewind.");
    if (!count || !this.directoryExists(file)) return;
    withFileLockSync(file + ".lock", () => {
      const history = this.read(key);
      if (history.length === 0) return;
      const exchanges = history.slice(0, Math.max(0, history.length - count));
      if (!exchanges.length) {
        unlinkSync(file);
        fsyncDirQuietly(dirname(file));
      } else writeJsonAtomicSync(file, { version: 1, sessionKey: key, exchanges }, { mode: 0o600, fsync: true });
    });
  }
}
