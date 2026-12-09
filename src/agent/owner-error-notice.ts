import { joinText, ownerT, type OwnerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { classifyTurnError, isNotLoggedIn, withoutLoginInstruction, type TurnErrorClass } from "./api-errors.js";

/**
 * OWNER NOTICES FOR ERRORS KEPT OUT OF A CHAT.
 *
 * Some turns fail where the failure is not shown: a passive group (the group
 * never asked for Tomo, and an `[error] …` line there is noise or a leak),
 * scheduled/background turns on a group, silent housekeeping turns and
 * heartbeats on the owner's own DM. Those policies keep the error out of the
 * chat (at most a pending note for the session's next turn), so a group
 * refused by the safety classifier on every turn, or every heartbeat and
 * housekeeping turn failing on an expired login, went unnoticed until the
 * owner happened to look at the logs.
 *
 * This sends the owner a short DM instead: which session, what kind of
 * failure, a one-line excerpt, and how to recover. Rate-limited per
 * (session, error class) so a session that fails on every turn produces one
 * notice per window, and the next notice says how many were folded into it.
 *
 * Callers decide eligibility (see Agent.ownerNoticeTarget): only errors the
 * turn's policy held back are reported — an error delivered visibly to a chat
 * is never reported a second time. A group's notice goes to the owner, never
 * to the group.
 */

export const OWNER_NOTICE_WINDOW_MS = 30 * 60 * 1000;
const EXCERPT_MAX_CHARS = 200;

export interface SuppressedErrorReport {
  /** Rate-limit and display key: the GROUP session key the failure belongs
   *  to (for a summoned group, the group's key, not the dm: key it ran on). */
  noticeKey: string;
  /** Human label for the session, e.g. `group "Family" (imessage:…)`. */
  label: OwnerText;
  /** What failed, sentence-initial: "A message turn", "Cron job \"x\"". */
  turnKind: OwnerText;
  /** The error text (thrown message or agent-error response). */
  detail: string;
  /** SDK session id of the session the turn ran on, for the compact hint. */
  sdkSessionId?: string;
  /** End time (epoch ms) of the session's last successful turn, when this
   *  process has seen one — the start of the range to compact. */
  lastGoodTurnAt?: number;
  /** The turn ran on the owner's dm: session, where /rewind is available. */
  rewindable?: boolean;
  /** dm: session whose own chat receives the notice (the failure happened
   *  there); absent → the owner's default notification target. */
  deliverTo?: string;
}

export interface OwnerErrorNotifierDeps {
  /** Deliver a DM to the owner (Agent.sendNotification). Resolving false
   *  means there was no owner target; it counts as a failed send. */
  send(text: OwnerText, report: SuppressedErrorReport): Promise<boolean | void>;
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
    case "other": return t("suppressed.class.other");
  }
}

/** Local wall-clock ISO 8601 with offset, to the millisecond — what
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
  return line.length > EXCERPT_MAX_CHARS ? `${line.slice(0, EXCERPT_MAX_CHARS - 1)}…` : line;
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
    default:
      return t("suppressed.recoveryOther");
  }
}

export function formatOwnerNotice(report: SuppressedErrorReport, cls: TurnErrorClass, dropped: number, failedAt: number = Date.now()): OwnerText {
  const t = ownerT("notices");
  const lines = [
    t("suppressed.header", { turn: report.turnKind, label: report.label }),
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
    const cls = classifyTurnError(report.detail);
    const windowKey = `${report.noticeKey}\u0000${cls}`;
    const now = this.now();
    const prev = this.windows.get(windowKey);
    if (prev && now - prev.lastSentAt < this.windowMs) {
      prev.dropped += 1;
      log.info({ noticeKey: report.noticeKey, errorClass: cls, dropped: prev.dropped }, "Owner error notice rate-limited");
      return false;
    }
    const dropped = prev?.dropped ?? 0;
    // Claimed BEFORE the send, so two failures racing in the same tick
    // cannot both notify.
    this.windows.set(windowKey, { lastSentAt: now, dropped: 0 });
    try {
      const delivered = await this.deps.send(formatOwnerNotice(report, cls, dropped, now), report);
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
