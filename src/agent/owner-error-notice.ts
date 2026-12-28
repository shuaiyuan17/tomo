import { joinText, ownerT, type OwnerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { classifyTurnError, isNotLoggedIn, withoutLoginInstruction, type TurnErrorClass, type TypedApiError } from "./api-errors.js";
import { isSpaceSessionKey } from "../sessions/keys.js";
import { truncate } from "../truncate.js";
import { TRANSIENT_WAKE_DELAY_MS, type ArmedWake } from "./usage-limit-reset.js";

/**
 * Owner notices for errors a turn's policy kept out of the chat (a passive
 * group, background turns, heartbeats and housekeeping), which would otherwise
 * go unnoticed outside the logs. A short DM: which session, what kind, an
 * excerpt, how to recover; rate-limited per (session, error class), the next
 * notice counting those folded in. Eligibility is the caller's
 * (OwnerNotices.ownerNoticeTarget); a group's notice goes to the owner only.
 */

export const OWNER_NOTICE_WINDOW_MS = 30 * 60 * 1000;
const EXCERPT_MAX_CHARS = 200;

export interface SuppressedErrorReport {
  /** Rate-limit and display key: the group session key the failure belongs
   *  to (for a summoned group, the group's key, not the dm: key it ran on). */
  noticeKey: string;
  /** Human label for the session, e.g. `group "Family" (imessage:…)`. */
  label: OwnerText;
  /** A space's label outside its own feed (its name), for the notice the owner's chat gets when the feed cannot take it. */
  labelElsewhere?: OwnerText;
  /** What failed, sentence-initial: "A message turn", "Cron job \"x\"". */
  turnKind: OwnerText;
  /** The error text (thrown message or agent-error response). */
  detail: string;
  /** The typed API error the turn ended on, when it ended on one: classifies the failure ahead of its text. */
  apiError?: TypedApiError;
  /** What is armed to try the turn's work again: a group's one wake (its messages get one more try), or a task wake's retries. */
  wakeArmed?: ArmedWake;
  /** SDK session id of the session the turn ran on, for the compact hint. */
  sdkSessionId?: string;
  /** End time (epoch ms) of the session's last successful turn, when this
   *  process has seen one: the start of the range to compact. */
  lastGoodTurnAt?: number;
  /** The turn ran on the owner's dm: session, where /rewind is available. */
  rewindable?: boolean;
  /** The session whose own conversation receives the notice (the failure
   *  happened there): a dm: session's chat, or a space's feed; absent → the
   *  owner's default notification target. */
  deliverTo?: string;
}

/** What the turn knows about a failure besides its text. */
export type SuppressedErrorFacts = Pick<SuppressedErrorReport, "apiError" | "wakeArmed">;

export interface OwnerErrorNotifierDeps {
  /** Deliver a DM to the owner (OwnerNotices.sendOwnerNotice). Resolving false
   *  means there was no owner target; it counts as a failed send. `elsewhere`:
   *  a space's notice as the owner's chat gets it, when its feed cannot. */
  send(text: OwnerText, report: SuppressedErrorReport, elsewhere?: OwnerText): Promise<boolean | void>;
  /** Config gate, read per report so a config reload applies. */
  enabled(): boolean;
  now?: () => number;
  windowMs?: number;
}

interface WindowState {
  lastSentAt: number;
  /** Failures folded into the window since the last notice. */
  dropped: number;
}

function classLabel(t: OwnerT<"notices">, cls: TurnErrorClass): OwnerText {
  switch (cls) {
    case "safeguard": return t("suppressed.class.safeguard");
    case "auth": return t("suppressed.class.auth");
    case "usage-limit": return t("suppressed.class.usageLimit");
    case "transient": return t("suppressed.class.transient");
    case "other": return t("suppressed.class.other");
  }
}

/** Local wall-clock ISO 8601 with offset, to the millisecond: what
 *  `tomo lcm compact --from-time/--to-time` parses, as an exact instant (so
 *  no precision is dropped: a truncated --to-time would cut off events from
 *  the failure's own second). */
export function localIsoTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`
    + `${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

export function errorExcerpt(detail: string): string {
  const line = detail.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "(no error text)";
  return truncate(line, EXCERPT_MAX_CHARS);
}

function recoveryHint(t: OwnerT<"notices">, cls: TurnErrorClass, report: SuppressedErrorReport, failedAt: number): OwnerText {
  switch (cls) {
    case "safeguard": {
      const sid = report.sdkSessionId ?? "<session-id>";
      // The failing turn's own prompt is in the range; the last good turn is
      // not (its events all precede the moment it ended).
      const from = report.lastGoodTurnAt !== undefined
        ? localIsoTime(report.lastGoodTurnAt)
        : "<time of the last turn that worked>";
      const command = `tomo lcm compact --session-id ${sid} --from-time ${from} --to-time ${localIsoTime(failedAt)} --summary "<summary>"`;
      return report.rewindable ? t("suppressed.recoverySafeguardRewind", { command }) : t("suppressed.recoverySafeguard", { command });
    }
    case "auth":
      // /login is a harness command (ChatCommandHandler), not a model turn,
      // so it works while every model turn is failing on auth.
      return t("suppressed.recoveryAuth");
    case "usage-limit":
      return t("suppressed.recoveryUsageLimit");
    case "transient":
      if (report.wakeArmed === "task") return t("suppressed.recoveryTransientTaskWake");
      return report.wakeArmed === "group"
        ? t("suppressed.recoveryTransientWake", { minutes: Math.round(TRANSIENT_WAKE_DELAY_MS / 60_000) })
        : t("suppressed.recoveryTransient");
    default:
      return t("suppressed.recoveryOther");
  }
}

function formatOwnerNotice(report: SuppressedErrorReport, cls: TurnErrorClass, dropped: number, failedAt: number = Date.now()): OwnerText {
  const t = ownerT("notices");
  // Shown in the space's own feed, where no chat was kept out of anything.
  const inFeed = report.deliverTo !== undefined && isSpaceSessionKey(report.deliverTo);
  const lines = [
    inFeed ? t("suppressed.headerFeed", { turn: report.turnKind, label: report.label }) : t("suppressed.header", { turn: report.turnKind, label: report.label }),
    t("suppressed.kind", { kind: classLabel(t, cls) }),
    // The CLI's "Not logged in · Please run /login" names a fix that is only a
    // message in the web chat; the recovery line below says what works.
    t("suppressed.error", { error: isNotLoggedIn(report.detail) ? t("suppressed.notLoggedIn") : errorExcerpt(withoutLoginInstruction(report.detail)) }),
  ];
  if (dropped > 0) lines.push(t("suppressed.dropped", { count: dropped }));
  lines.push(recoveryHint(t, cls, report, failedAt));
  return joinText(lines);
}

export class OwnerErrorNotifier {
  private readonly windows = new Map<string, WindowState>();
  private readonly now: () => number;
  private readonly windowMs: number;

  constructor(private readonly deps: OwnerErrorNotifierDeps) {
    this.now = deps.now ?? Date.now;
    this.windowMs = deps.windowMs ?? OWNER_NOTICE_WINDOW_MS;
  }

  /**
   * Report one suppressed failure. Resolves true when a notice was sent,
   * false when disabled, rate-limited, or the send failed. Never rejects.
   */
  async report(report: SuppressedErrorReport): Promise<boolean> {
    if (!this.deps.enabled()) return false;
    const cls = classifyTurnError(report.detail, report.apiError);
    const windowKey = `${report.noticeKey}\u0000${cls}`;
    const now = this.now();
    const prev = this.windows.get(windowKey);
    if (prev && now - prev.lastSentAt < this.windowMs) {
      prev.dropped += 1;
      log.info({ noticeKey: report.noticeKey, errorClass: cls, dropped: prev.dropped }, "Owner error notice rate-limited");
      return false;
    }
    const dropped = prev?.dropped ?? 0;
    // Claimed before the send, so two failures racing in the same tick
    // cannot both notify.
    this.windows.set(windowKey, { lastSentAt: now, dropped: 0 });
    try {
      const inFeed = report.deliverTo !== undefined && isSpaceSessionKey(report.deliverTo);
      const elsewhere = inFeed ? formatOwnerNotice({ ...report, label: report.labelElsewhere ?? report.label, deliverTo: undefined }, cls, dropped, now) : undefined;
      const delivered = await this.deps.send(formatOwnerNotice(report, cls, dropped, now), report, elsewhere);
      if (delivered === false) throw new Error("no owner DM target");
      log.info({ noticeKey: report.noticeKey, errorClass: cls }, "Owner notified of a suppressed error");
      return true;
    } catch (err) {
      // Not delivered: give the window back (with this failure counted) so
      // the next failure tries again instead of staying silent for a window.
      const current = this.windows.get(windowKey);
      if (current?.lastSentAt === now) {
        this.windows.set(windowKey, { lastSentAt: Number.NEGATIVE_INFINITY, dropped: dropped + 1 + current.dropped });
      }
      log.warn({ err, noticeKey: report.noticeKey, errorClass: cls }, "Owner error notice could not be delivered");
      return false;
    }
  }
}
