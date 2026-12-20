import { accessSync, constants, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readCostEntries } from "../costs.js";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { LEDGER_FILE_RE, ledgerFileName } from "../usage/ledger.js";
import { localParts } from "../usage/local-time.js";

/**
 * A group's daily cap (`budget.dailyUsd` in its policy): what it has spent
 * today, and whether a message from it may start a turn.
 *
 * Spend is the usage ledger's cost (an estimate at list price, what the Cost
 * page shows), of the group's own session and of the sub-sessions it owns,
 * over the owner's day (their time zone's midnight to midnight). A day whose
 * spend can't be read counts as over: the cap fails closed.
 *
 * Once over, the group is told so once a day, in one short fixed line, and the
 * owner once, in a private notice; every other message that day is recorded
 * and left unanswered. What was said is kept on disk, so a restart does not
 * say it again.
 */

export interface GroupBudgetDeps {
  usageDir: () => string;
  /** The owner's time zone, whose day the cap is for. */
  timeZone: () => string;
  /** The group a sub-session key belongs to; undefined for anything else. */
  groupOfTask: (sessionKey: string) => string | undefined;
  now?: () => number;
}

export type BudgetCheck =
  | { over: false; spentUsd: number }
  | {
    over: true;
    /** Null: the ledger could not be read, so the day counts as spent. */
    spentUsd: number | null;
    /** The group is to get the one fixed reply (first refusal of its day). */
    reply: boolean;
    /** The owner is to get the one notice (first refusal of its day). */
    notify: boolean;
  };

/** What has been said about one group, and on which of the owner's days. */
interface Said { date: string; reply: boolean; notify: boolean }

/** A day of the ledger to look back over, plus slack for any zone's offset. */
const LOOK_BACK_MS = 26 * 60 * 60 * 1000;
const STATE_FILE = "budget-notices.json";

/**
 * Throws when a ledger file that can hold rows since `since` can't be read:
 * the reader takes such a file as empty, which here would read as nothing
 * spent. No ledger directory yet is nothing spent.
 */
function assertReadable(dir: string, since: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  // A month file is named by the writer's local month; a day of slack covers any zone.
  const first = ledgerFileName(since - 24 * 60 * 60 * 1000);
  for (const name of names) {
    if (!LEDGER_FILE_RE.test(name) || name < first) continue;
    const file = join(dir, name);
    // A directory by that name reads as no rows, as an unreadable file would.
    if (!statSync(file).isFile()) throw new Error(`${file} is not a file`);
    accessSync(file, constants.R_OK);
  }
}

export class GroupBudget {
  private said: Map<string, Said> | undefined;
  /** The notices file exists and would not read: kept as it is, memory only until restart. */
  private saidUnreadable = false;

  constructor(private readonly deps: GroupBudgetDeps) {}

  /** What `groupKey` has spent on the owner's day so far; null when the ledger can't be read. */
  spentToday(groupKey: string): number | null {
    const now = this.now();
    let today: string;
    try {
      const zone = this.deps.timeZone();
      today = localParts(now, zone).date;
      assertReadable(this.deps.usageDir(), now - LOOK_BACK_MS);
      let total = 0;
      for (const entry of readCostEntries({ usageDir: this.deps.usageDir(), since: now - LOOK_BACK_MS })) {
        if (entry.cloud) continue;
        if (entry.session !== groupKey && this.deps.groupOfTask(entry.session) !== groupKey) continue;
        if (localParts(entry.time, zone).date !== today) continue;
        total += entry.cost;
      }
      return Number.isFinite(total) ? total : null;
    } catch (err) {
      log.warn({ err, groupKey }, "Could not read a group's spend today; counting its budget as used up");
      return null;
    }
  }

  /**
   * May a message from `groupKey`, whose cap is `dailyUsd`, start a turn? When
   * not, whether this is the day's first refusal, which answers the group and
   * tells the owner (and is then remembered as said).
   */
  check(groupKey: string, dailyUsd: number): BudgetCheck {
    const spentUsd = this.spentToday(groupKey);
    if (spentUsd !== null && spentUsd < dailyUsd) return { over: false, spentUsd };
    const date = this.today();
    const said = this.saidFor(groupKey, date);
    const out: BudgetCheck = { over: true, spentUsd, reply: !said.reply, notify: !said.notify };
    if (out.reply || out.notify) this.remember(groupKey, { date, reply: true, notify: true });
    return out;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The owner's date now; the machine's UTC date when their zone can't be used. */
  private today(): string {
    try {
      return localParts(this.now(), this.deps.timeZone()).date;
    } catch {
      return new Date(this.now()).toISOString().slice(0, 10);
    }
  }

  private saidFor(groupKey: string, date: string): Said {
    const said = this.load().get(groupKey);
    return said?.date === date ? said : { date, reply: false, notify: false };
  }

  private load(): Map<string, Said> {
    if (this.said) return this.said;
    this.said = new Map();
    try {
      const raw: unknown = JSON.parse(readFileSync(this.statePath(), "utf8"));
      if (isRecord(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (isRecord(value) && typeof value.date === "string") this.said.set(key, { date: value.date, reply: value.reply === true, notify: value.notify === true });
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.saidUnreadable = true;
        log.warn({ err }, "Could not read which groups were told about their budget today; starting afresh, and the file is not written over");
      }
    }
    return this.said;
  }

  /** In memory first, so this process says it once whatever the disk does; on disk for the next start. */
  private remember(groupKey: string, said: Said): void {
    const all = this.load();
    all.set(groupKey, said);
    const today = said.date;
    // Days gone by say nothing any more.
    for (const [key, value] of all) if (value.date < today && key !== groupKey) all.delete(key);
    if (this.saidUnreadable) return;
    try {
      mkdirSync(this.deps.usageDir(), { recursive: true });
      writeJsonAtomicSync(this.statePath(), Object.fromEntries(all));
    } catch (err) {
      log.warn({ err, groupKey }, "Could not save that a group was told about its budget; a restart today may tell it again");
    }
  }

  private statePath(): string {
    return join(this.deps.usageDir(), STATE_FILE);
  }
}
