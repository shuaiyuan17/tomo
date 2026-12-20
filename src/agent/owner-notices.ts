import { ownerT, type OwnerText } from "../i18n/index.js";
import { isNothingSent, type Channel } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { OWNER_CHANNELS, isOwnerHandle, ownerBindings } from "../owner.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import {
  dmIdentityFromSessionKey,
  dmSessionKeyForIdentity,
  isDmSessionKey,
  isGroupSessionKey,
  sessionKind,
  privateReplyTargetFromSessionKey,
} from "../sessions/keys.js";
import type { ReplyTarget } from "../sessions/types.js";
import type { OwnerErrorNotifier } from "./owner-error-notice.js";
import type { OwnerNoticeTarget } from "./turn-runner.js";

export interface OwnerNoticesDeps {
  sessions: SessionStore;
  router: OwnerRouter;
  getChannel(name: string): Channel | undefined;
  isStopping(): boolean;
  /** End time of each session's last successful turn (owned by the Agent). */
  lastGoodTurnAt: Map<string, number>;
  ownerErrorNotifier: OwnerErrorNotifier;
  /** The doorbell's route for the owner's private chat (agent/doorbell.ts): the chat itself, or the app conversation. */
  routeNotice?(target: { channel: Channel; chatId: string }): { channel: Channel; chatId: string };
  /** Record a routed notice in the owner's conversation (the transcript the app reads). Throws when it could not be written. */
  recordNotice?(text: string, channelName: string): void;
}

/**
 * Notices to the owner that need no model call: suppressed-error reports,
 * `notifyOwner` and `sendNotification`.
 */
export class OwnerNotices {
  private readonly sessions: SessionStore;
  private readonly router: OwnerRouter;
  private readonly lastGoodTurnAt: Map<string, number>;
  private readonly ownerErrorNotifier: OwnerErrorNotifier;

  constructor(private readonly deps: OwnerNoticesDeps) {
    this.sessions = deps.sessions;
    this.router = deps.router;
    this.lastGoodTurnAt = deps.lastGoodTurnAt;
    this.ownerErrorNotifier = deps.ownerErrorNotifier;
  }

  private get stopping(): boolean {
    return this.deps.isStopping();
  }

  private getChannel(name: string): Channel | undefined {
    return this.deps.getChannel(name);
  }

  /**
   * Owner-notice target for a failure kept out of a chat (see
   * agent/owner-error-notice.ts). `groupKey` names the group a summoned turn
   * belongs to when it runs on the owner's dm: session.
   *
   * - a group: reported to the owner's DM (ownerNoticeTargets), never
   *   the group; for a summoned group, to the dm: session it ran on;
   * - an identity's dm: session: reported in that DM: the error was held
   *   back there, so this is the only visible trace of it;
   * - a raw private chat (not an identity): reported to the owner, not to
   *   whoever that chat belongs to.
   *
   * Callers attach a target only where the turn's policy suppresses errors;
   * an error delivered visibly is never reported again.
   */
  ownerNoticeTarget(sessionKey: string, turnKind: OwnerText, groupKey?: string): OwnerNoticeTarget {
    const t = ownerT("notices");
    const noticeKey = groupKey !== undefined && isGroupSessionKey(groupKey) ? groupKey : sessionKey;
    // The turn ran on an identity's dm: session (its own turn, or a summoned
    // group's): the notice goes to that identity's DM, where /rewind works.
    const ranOnDm = isDmSessionKey(sessionKey);
    const deliver = ranOnDm ? { rewindable: true, deliverTo: sessionKey } : {};
    if (isGroupSessionKey(noticeKey)) {
      const title = this.sessions.getEntry(noticeKey)?.chatTitle;
      return {
        noticeKey,
        label: title ? t("suppressed.label.group", { title, key: noticeKey }) : t("suppressed.label.groupUntitled", { key: noticeKey }),
        turnKind,
        ...deliver,
      };
    }
    switch (sessionKind(noticeKey)) {
      case "owner-dm":
        return { noticeKey, label: t("suppressed.label.dm", { key: noticeKey }), turnKind, ...deliver };
      case "task":
        // A sub-session has no chat: its errors are reported to the owner.
        return { noticeKey, label: t("suppressed.label.subsession", { key: noticeKey }), turnKind };
      case "group": // handled above; kept so every kind takes a stance
      case "raw":
        return { noticeKey, label: t("suppressed.label.privateChat", { key: noticeKey }), turnKind };
    }
  }

  /**
   * Where an owner notice goes: resolved strictly through the configured
   * owner, never through a raw session key. A notice carries a group's
   * title, key, error text and session id; `sendNotification`'s fallback to
   * "the first private chat with a session" could hand that to whoever else
   * has messaged Tomo privately.
   *
   * `deliverTo` (a dm: session the turn ran on) must be the owner's session;
   * any other dm: key (a former identity's) gets no notice.
   *
   * Every such chat, best first; empty when there is no owner or no owner DM
   * on a loaded channel.
   */
  private ownerNoticeTargets(deliverTo: string | undefined): Array<{ channel: Channel; chatId: string }> {
    const owner = config.owner;
    const ownerKey = this.router.ownerSessionKey();
    if (!owner || !ownerKey) return [];
    if (deliverTo !== undefined && dmSessionKeyForIdentity(dmIdentityFromSessionKey(deliverTo) ?? "") !== ownerKey) return [];
    // The persisted last-active target is used only while it is still one of
    // the owner's current private handles: a rebinding, or a group id, must
    // not carry a notice somewhere else.
    const isPrivateBinding = (t: ReplyTarget | undefined): t is ReplyTarget => t !== undefined
      && isOwnerHandle(owner, t.channelName, t.chatId);
    const persisted = this.router.getReplyTarget(ownerKey);
    const configured = this.router.deriveReplyTargetFromConfig(owner.name);
    // In that order, then any other handle of the owner: the first on a
    // channel that is running (one that could not start is not loaded, and
    // one still retrying its start cannot send).
    const candidates: Array<ReplyTarget | undefined> = [persisted, configured,
      ...OWNER_CHANNELS.map((channelName): ReplyTarget | undefined => {
        const first = ownerBindings(owner, channelName)[0];
        return first ? { channelName, chatId: first } : undefined;
      })];
    const targets: Array<{ channel: Channel; chatId: string }> = [];
    for (const target of candidates) {
      if (!isPrivateBinding(target)) continue;
      const channel = this.getChannel(target.channelName);
      if (!channel || channel.reachable?.() === false || targets.some((t) => t.channel === channel)) continue;
      targets.push({ channel, chatId: target.chatId });
    }
    return targets;
  }

  /** The owner's private chat on a running channel, resolved as strictly as for a notice; undefined when there is none. */
  ownerPrivateChat(): { channel: Channel; chatId: string } | undefined {
    return this.ownerNoticeTargets(undefined)[0];
  }

  /**
   * Deliver an owner notice; false (nothing sent) when no owner target. A
   * chat that refused it with nothing sent (a revoked token) hands it to the
   * owner's next one; any other failure may have delivered it, and throws.
   */
  async sendOwnerNotice(text: OwnerText, deliverTo: string | undefined): Promise<boolean> {
    const targets = this.ownerNoticeTargets(deliverTo);
    if (targets.length === 0) {
      log.warn({ deliverTo }, "Owner error notice dropped: no configured owner identity with a reachable DM");
      return false;
    }
    for (const [i, target] of targets.entries()) {
      try {
        await this.deliver(target, text);
        return true;
      } catch (err) {
        if (!isNothingSent(err) || i === targets.length - 1) throw err;
        log.warn({ err, channel: target.channel.name }, "Owner notice refused; trying the owner's next chat");
      }
    }
    return false;
  }

  /**
   * Send a notice to the owner's private chat, or, with the doorbell on, to
   * the app conversation: recorded in the transcript first, then the ping. A
   * notice that could not be recorded goes to the chat in full.
   */
  private async deliver(target: { channel: Channel; chatId: string }, text: OwnerText): Promise<void> {
    const routed = this.deps.routeNotice?.(target) ?? target;
    if (routed.channel !== target.channel && this.deps.recordNotice) {
      try {
        this.deps.recordNotice(text, routed.channel.name);
      } catch (err) {
        log.warn({ err }, "Owner notice could not be recorded in the conversation; sending it to the chat in full");
        await target.channel.send({ chatId: target.chatId, text });
        return;
      }
      await routed.channel.send({ chatId: routed.chatId, text });
      return;
    }
    await target.channel.send({ chatId: target.chatId, text });
  }

  /** Fire-and-forget owner DM for a suppressed error; never throws. */
  reportSuppressedError(sessionKey: string, target: OwnerNoticeTarget, detail: string): void {
    // A turn torn down by shutdown is not a failure worth a DM.
    if (this.stopping) return;
    const sdkSessionId = this.sessions.getSdkSessionId(sessionKey);
    const lastGoodTurnAt = this.lastGoodTurnAt.get(sessionKey);
    void this.ownerErrorNotifier.report({
      ...target,
      detail,
      ...(sdkSessionId ? { sdkSessionId } : {}),
      ...(lastGoodTurnAt !== undefined ? { lastGoodTurnAt } : {}),
    });
  }

  /**
   * DM the configured owner (no agent query). Unlike sendNotification it never
   * falls back to some other private chat, so it is safe for content that is
   * the owner's business only. Resolves false when nothing was sent (no
   * owner, or no reachable owner DM).
   */
  async notifyOwner(text: OwnerText): Promise<boolean> {
    return this.sendOwnerNotice(text, undefined);
  }

  /** Send a direct notification to the user's DM channel (no agent query) */
  async sendNotification(text: OwnerText): Promise<void> {
    const dmKey = this.router.ownerSessionKey();
    let target: ReplyTarget | undefined;

    // ownerSessionKey() is always a dm: key, so this never resolves a group.
    if (dmKey) target = this.router.dmReplyTarget(dmKey);

    if (!target && !config.owner) {
      // No owner at all: find the first DM (non-group) session across all
      // channels. With an owner, a notification never goes to anyone else.
      for (const [key] of this.sessions.listSdkSessionIds()) {
        const parsed = privateReplyTargetFromSessionKey(key);
        if (parsed) { target = parsed; break; }
      }
    }

    if (!target) { log.debug("Notification: no active DM session"); return; }

    const channel = this.getChannel(target.channelName);
    if (!channel) {
      // Its channel is not running: reach the owner on one that is.
      const other = config.owner ? this.ownerPrivateChat() : undefined;
      if (other) await this.deliver(other, text);
      return;
    }

    // Only the configured owner's own chat takes the doorbell's route.
    if (config.owner && isOwnerHandle(config.owner, target.channelName, target.chatId)) {
      await this.deliver({ channel, chatId: target.chatId }, text);
      return;
    }
    await channel.send({ chatId: target.chatId, text });
  }
}
