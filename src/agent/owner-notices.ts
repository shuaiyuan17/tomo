import { ownerT, type OwnerText } from "../i18n/index.js";
import { isNothingSent, type Channel } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { OWNER_CHANNELS, isOwnerHandle, ownerBindings } from "../owner.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import type { SpaceStore } from "../spaces/store.js";
import {
  dmIdentityFromSessionKey,
  dmSessionKeyForIdentity,
  isDmSessionKey,
  isGroupSessionKey,
  isSpaceSessionKey,
  sessionKind,
  spaceIdFromSessionKey,
  privateReplyTargetFromSessionKey,
} from "../sessions/keys.js";
import type { ReplyTarget } from "../sessions/types.js";
import { OwnerErrorNotifier, type SuppressedErrorFacts } from "./owner-error-notice.js";
import type { OwnerNoticeTarget } from "./turn-runner.js";
import { defuseAttachmentTags } from "./text-utils.js";

export interface OwnerNoticesDeps {
  sessions: SessionStore;
  /** The owner's spaces: a space's title, to name it outside its own feed. */
  spaces: Pick<SpaceStore, "get">;
  router: OwnerRouter;
  getChannel(name: string): Channel | undefined;
  isStopping(): boolean;
  /** End time of each session's last successful turn (owned by the Agent). */
  lastGoodTurnAt: Map<string, number>;
  /** The doorbell's route for the owner's private chat (agent/doorbell.ts): the chat itself, or the app conversation. */
  routeNotice?(target: { channel: Channel; chatId: string }): { channel: Channel; chatId: string };
  /** Record a routed notice in the owner's conversation (the transcript the app reads). Throws when it could not be written. */
  recordNotice?(text: string, channelName: string): void;
  /** A recorded notice was handed to the app (Doorbell.recorded). */
  noticeHandedOver?(outlet: Channel): void;
  /** Record a notice in a space's own conversation, the feed its page shows. Throws when it could not be written. */
  recordSpaceNotice(spaceKey: string, text: string): void;
  /** A notice recorded in a space: rung on a registered phone, never in a chat (Doorbell.pushAlone). */
  spaceNoticeRecorded(spaceKey: string, text: string): void;
}

/** How a channel is named to the owner: product names, never translated. */
const CHANNEL_LABELS: Readonly<Record<string, string>> = { telegram: "Telegram", imessage: "iMessage" };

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
    // Rate-limited DMs for errors kept out of a chat, sent through this object.
    this.ownerErrorNotifier = new OwnerErrorNotifier({
      send: (text, report, elsewhere) => this.sendOwnerNotice(text, report.deliverTo, elsewhere),
      enabled: () => config.notifyOwnerOnSuppressedErrors !== false,
    });
  }

  private get stopping(): boolean {
    return this.deps.isStopping();
  }

  private getChannel(name: string): Channel | undefined {
    return this.deps.getChannel(name);
  }

  /**
   * Owner-notice target for a failure kept out of a chat (owner-error-notice.ts):
   * a group's (or, via `groupKey`, a summoned group's) goes to the owner, never
   * the group; an identity's dm: session's goes to that DM; a space's to its
   * own feed; a raw private chat's to the owner.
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
      case "space":
        // A space has no chat: its errors go to its own feed, where the owner reads it.
        return { noticeKey, label: t("suppressed.label.space"), labelElsewhere: this.spaceName(noticeKey), turnKind, deliverTo: noticeKey };
      case "group": // handled above; kept so every kind takes a stance
      case "raw":
        return { noticeKey, label: t("suppressed.label.privateChat", { key: noticeKey }), turnKind };
    }
  }

  /**
   * Where an owner notice goes, strictly through the configured owner (its
   * content is the owner's business, unlike `sendNotification`'s fallback),
   * best first. `deliverTo` must be the owner's own dm: session. Empty with no
   * owner or no owner DM on a loaded channel.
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
   * Deliver an owner notice; false when there is no owner target. A chat whose
   * send failed hands it to the next, also when the notice may have arrived
   * (a timeout, a Telegram 5xx): a notice twice costs little, a missing one
   * leaves the owner unaware. The last chat's failure throws. A space's
   * (`deliverTo` a space key) goes to its feed, or `elsewhere` to the owner
   * when the feed cannot take it (tellSpace).
   */
  async sendOwnerNotice(text: OwnerText, deliverTo: string | undefined, elsewhere?: OwnerText): Promise<boolean> {
    if (deliverTo !== undefined && isSpaceSessionKey(deliverTo)) return this.tellSpace(deliverTo, text, elsewhere);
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
        if (i === targets.length - 1) throw err;
        log.warn({ err, channel: target.channel.name, nothingSent: isNothingSent(err) }, "Owner notice failed; trying the owner's next chat");
      }
    }
    return false;
  }

  /**
   * Send a notice to the owner's chat (or the app conversation, with the
   * doorbell): transcript first, then the ping; unrecordable, sent in full. A
   * parameter's line that opens on an attachment tag (an error quoting a path)
   * is defused: the record's reader would show it as a missing file.
   */
  private async deliver(target: { channel: Channel; chatId: string }, notice: OwnerText): Promise<void> {
    const text = defuseAttachmentTags(notice);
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
      this.deps.noticeHandedOver?.(routed.channel);
      return;
    }
    await target.channel.send({ chatId: target.chatId, text });
  }

  /** Fire-and-forget owner DM for a suppressed error; never throws. */
  reportSuppressedError(sessionKey: string, target: OwnerNoticeTarget, detail: string, facts?: SuppressedErrorFacts): void {
    // A turn torn down by shutdown is not a failure worth a DM.
    if (this.stopping) return;
    const sdkSessionId = this.sessions.getSdkSessionId(sessionKey);
    const lastGoodTurnAt = this.lastGoodTurnAt.get(sessionKey);
    void this.ownerErrorNotifier.report({
      ...target,
      detail,
      ...facts,
      ...(sdkSessionId ? { sdkSessionId } : {}),
      ...(lastGoodTurnAt !== undefined ? { lastGoodTurnAt } : {}),
    });
  }

  /**
   * A reply on `sessionKey` that `channelName` refused twice: the owner is told
   * in private, never with the reply's text (the other chat may be less
   * private than the first). The owner's own reply is told on another of their
   * chats only, the one that refused it being no way to say so; a group's, in
   * any of the owner's chats, naming the group. Nothing for any other session,
   * or when no such chat is up. Never throws, and a notice that fails is only
   * logged: it never starts another.
   */
  async tellReplyUndelivered(sessionKey: string, channelName: string): Promise<void> {
    if (this.stopping) return;
    const t = ownerT("notices");
    const channel = CHANNEL_LABELS[channelName] ?? channelName;
    let text: OwnerText;
    let targets: Array<{ channel: Channel; chatId: string }>;
    if (sessionKey === this.router.ownerSessionKey()) {
      text = config.web?.enabled ? t("reply.undelivered", { channel }) : t("reply.undeliveredNoWeb", { channel });
      targets = this.ownerNoticeTargets(undefined).filter((target) => target.channel.name !== channelName);
    } else if (isGroupSessionKey(sessionKey)) {
      const title = this.sessions.getEntry(sessionKey)?.chatTitle;
      text = title ? t("reply.undeliveredGroup", { title, channel }) : t("reply.undeliveredGroupUntitled", { key: sessionKey, channel });
      targets = this.ownerNoticeTargets(undefined);
    } else {
      return;
    }
    for (const target of targets) {
      try {
        await this.deliver(target, text);
        return;
      } catch (err) {
        log.warn({ err, sessionKey, channel: target.channel.name }, "Could not tell the owner a reply was not delivered; trying their next chat");
      }
    }
    log.info({ sessionKey, refusedBy: channelName, tried: targets.length }, "A reply was refused twice and the owner could not be told on another chat");
  }

  /** DM the configured owner, no model call; never falls back to another chat. False when nothing was sent. */
  async notifyOwner(text: OwnerText): Promise<boolean> {
    return this.sendOwnerNotice(text, undefined);
  }

  /**
   * A notice about `sessionKey`'s own conversation: a space's goes to its
   * feed, any other's to the owner (`notifyOwner`). `elsewhere`: a space's
   * notice worded for the owner's chat, naming the space (`spaceName`), for
   * when its feed cannot take it.
   */
  async noticeAbout(sessionKey: string, text: OwnerText, elsewhere?: OwnerText): Promise<boolean> {
    return this.sendOwnerNotice(text, isSpaceSessionKey(sessionKey) ? sessionKey : undefined, elsewhere);
  }

  /** A space as the owner's chat names it: its title, as the web UI shows it, else its id. */
  spaceName(spaceKey: string): OwnerText {
    const t = ownerT("notices");
    const id = spaceIdFromSessionKey(spaceKey) ?? spaceKey;
    let title: string | undefined;
    try {
      title = this.deps.spaces.get(id)?.title;
    } catch (err) {
      log.warn({ err, sessionKey: spaceKey }, "Could not read the space's title for a notice; naming it by its id");
    }
    return title !== undefined ? t("spaceName.titled", { title }) : t("spaceName.untitled", { id });
  }

  /**
   * A space has no chat: its notice is recorded in its own conversation, as a
   * notice routed to the app is in the owner's, so its page shows it, after a
   * reload too, and waits there while the page is closed. A notice exists
   * because something went wrong, so one the feed cannot take is not lost: it
   * goes once to the owner's private chat, as `elsewhere` (or as it is,
   * without one). Recording is not tried again.
   */
  private async tellSpace(spaceKey: string, notice: OwnerText, elsewhere: OwnerText | undefined): Promise<boolean> {
    const text = defuseAttachmentTags(notice);
    try {
      this.deps.recordSpaceNotice(spaceKey, text);
    } catch (err) {
      log.warn({ err, sessionKey: spaceKey }, "A notice about a space could not be recorded in its conversation; sending it to the owner's chat");
      return this.notifyOwner(elsewhere ?? notice);
    }
    this.deps.spaceNoticeRecorded(spaceKey, text);
    return true;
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
