import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import {
  autoBindHandle,
  createPeopleSnapshot,
  findPersonByHandle,
  resolveSenderTimeZone,
  senderCanonicalName,
  type PeopleSnapshot,
} from "../people.js";
import { groupSpending, resolveGroupPolicy } from "../permissions/group-policy.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import type { SummonedGroupOrigin } from "../sessions/types.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { voiceReplyNote, type VoiceReplier } from "../voice/reply.js";
import { groupMemoryDir } from "../workspace/memory-index.js";
import type { InboxTurnHooks, UserTurnRequest } from "./agent-turn-types.js";
import { audienceOf, type OwnerTurnMessage, type TurnSender } from "./audience.js";
import { redactChatIdForLog } from "./blocked-inbound-log.js";
import type { DeferredGroupTurns } from "./deferred-group-turns.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { GroupBudget } from "./group-budget.js";
import type { InboundItem } from "./inbound-batcher.js";
import { formatGroupLineHead, formatGroupTag, stampSource } from "./inbound-markers.js";
import { SteerDeclinedError } from "./sdk-result.js";
import { isSilentReply } from "./text-utils.js";
import type { OwnerNoticeTarget, ShutdownTurnEnd, TurnRunner } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";

/** Per-turn reminder on summoned-group prompts: the inverted reply routing must not go wrong, and notes fire only once. */
export function buildSummonReminder(targets: string[], opts: { withOwnerDm?: boolean } = {}): string {
  const list = targets.map((t) => `"${t}"`).join(", ");
  // Where this turn may save (the memory tools hold it to the same folder):
  // a single group's own, or nowhere for a turn spanning several chats.
  const [only, ...others] = targets;
  const save = only !== undefined && others.length === 0 && !opts.withOwnerDm
    ? ` You can save to memory only under ${groupMemoryDir(only)}/.`
    : " This turn spans more than one chat, so nothing can be saved to memory from it.";
  const dmReply = opts.withOwnerDm
    ? "the untagged messages here are your owner's own private DM: answer them in plain text, and don't end that answer with NO_REPLY (a message ending in NO_REPLY is not sent)."
    : "reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too: answer that in plain text, and don't end it with NO_REPLY.";
  return formatTomoEvent(
    "summon-reminder",
    `Summoned-group message. To reply in the group, call send_message with mode "direct" and target ${list}. Plain text in this turn goes to your owner's private DM, not the group — ${dmReply} In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn.${save}`,
  );
}

function ownerTurnMessage(channel: Pick<Channel, "name">, message: Pick<IncomingMessage, "text" | "timestamp">): OwnerTurnMessage {
  return { text: message.text, at: message.timestamp, channel: channel.name };
}

export interface InboundTurnsDeps {
  scope: TurnScope;
  routing: DeliveryRouting;
  turnRunner: Pick<TurnRunner, "runTurn">;
  router: Pick<OwnerRouter, "isAllowed" | "resolve" | "isOwnerSender">;
  sessions: Pick<SessionStore, "getEntry" | "addParticipant" | "setChatTitle">;
  deferredTurns: Pick<DeferredGroupTurns, "mustWait" | "ran">;
  groupBudget: GroupBudget;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  isRestoring: () => boolean;
  activateGroup: (channel: Channel, chatId: string) => Promise<void>;
  recordLatestInboundMessage: (key: string, channel: Channel, message: IncomingMessage, text: string) => void;
  appendInboundUser: (
    key: string,
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    content: string,
    opts: { webRequestId: boolean; inboxId?: string; groupOrigin?: SummonedGroupOrigin },
  ) => number | undefined;
  deferInbound: (key: string, items: readonly InboundItem[], refused: boolean) => void;
  voiceReplier: () => VoiceReplier | undefined;
  ownerNoticeTarget: (sessionKey: string, turnKind: OwnerText, groupKey?: string) => OwnerNoticeTarget | undefined;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  groupLabels: (groups: readonly string[]) => string;
}

/**
 * Prepares and executes user-initiated inbound turns (single messages and
 * coalesced batches): prompt framing, group metadata, budget checks, voice
 * replies, audience switching, and `TurnRunner.runTurn` execution.
 */
export class InboundTurns {
  constructor(private readonly deps: InboundTurnsDeps) {}

  async handleMessage(
    channel: Channel,
    message: IncomingMessage,
    steer = false,
    receiptResolution?: SessionResolution,
    userRecorded = false,
    inboxHooks?: InboxTurnHooks,
    /** The queued item, when there is one: the seq of its transcript entry is kept on it. */
    item?: Pick<InboundItem, "recordedSeq" | "inboxId" | "deferredSince">,
  ): Promise<void> {
    if (this.deps.isRestoring()) {
      channel.settleMessage?.(message.id, "refused");
      // /restore drops input until the restart it leads to. A durably held
      // message is not dropped: it stays `received` and that restart answers it.
      inboxHooks?.notConsumed();
      return;
    }

    const hasImages = message.images && message.images.length > 0;
    const hasDocuments = message.documents && message.documents.length > 0;
    const isGroup = message.isGroup ?? false;
    const isMentioned = message.isMentioned ?? false;

    // Group secret activation, before anything logs or records the text: the
    // secret is the only way into a closed group, so it must never reach the
    // log file (or the transcript) verbatim.
    if (isGroup && config.groupSecret && message.text.trim() === config.groupSecret) {
      log.info({ channel: channel.name, chat: redactChatIdForLog(message.chatId) }, "Group secret received");
      await this.deps.activateGroup(channel, message.chatId);
      return;
    }

    log.info(
      {
        channel: channel.name,
        sender: message.senderName,
        chatTitle: isGroup ? message.chatTitle : undefined,
        group: isGroup || undefined,
        mentioned: isMentioned || undefined,
        images: hasImages ? message.images!.length : undefined,
        documents: hasDocuments ? message.documents!.length : undefined,
      },
      message.text,
    );

    // Allowlist check: reject messages from unknown senders
    if (!this.deps.router.isAllowed(channel.name, message.chatId)) {
      log.debug({ channel: channel.name, chat: redactChatIdForLog(message.chatId) }, "Message blocked (not in allowlist)");
      return;
    }

    // Prefer the receipt-time resolution (see InboundDispatcher.enqueueMessage) so summon state
    // changes can't re-route a message that was already queued.
    const resolution = receiptResolution ?? this.deps.router.resolve(channel.name, message.chatId, isGroup);
    const key = resolution.sessionKey;
    const destination = this.deps.routing.resolveReplyDestination(resolution, channel, message.chatId, isGroup);

    // One registry read for this message, shared by every consumer below
    // (sender annotation, handle auto-binding, the stamp's sender clock).
    const people = createPeopleSnapshot();
    const textForAgent = this.formatGroupText(channel, message, key, people);

    if (isGroup) {
      // Track group metadata under the raw group key even while summoned, so
      // the group's own session entry stays fresh for when it takes back over.
      this.updateGroupContext(`${channel.name}:${message.chatId}`, message.senderName, message.chatTitle, message.senderId, people);
    }
    this.deps.recordLatestInboundMessage(key, channel, message, textForAgent);

    if (!userRecorded) {
      const groupOrigin = this.summonedGroupOrigin(channel, message, key, people);
      const seq = this.deps.appendInboundUser(key, channel, message, textForAgent, { webRequestId: true, ...(item?.inboxId ? { inboxId: item.inboxId } : {}), ...(groupOrigin ? { groupOrigin } : {}) });
      if (item) item.recordedSeq = seq;
    }

    const isPassiveGroup = isGroup && this.deps.routing.isPassiveListenGroup(channel.name, message.chatId);

    if (isGroup && !isMentioned && !isPassiveGroup) {
      log.debug("Group message ignored (not mentioned)");
      return;
    }

    // Recorded above so the transcript keeps the message; the turn itself is
    // refused rather than answered somewhere it must not be.
    if (!destination) return;
    await this.runInboundTurn({
      key,
      items: [{
        channel,
        message,
        resolution,
        ...(item?.recordedSeq !== undefined ? { recordedSeq: item.recordedSeq } : {}),
        ...(item?.inboxId ? { inboxId: item.inboxId } : {}),
        ...(item?.deferredSince !== undefined ? { deferredSince: item.deferredSince } : {}),
      }],
      body: textForAgent,
      destination,
      people,
      steer,
      inboxHooks,
      errorLogMessage: "Error handling message",
      ...(channel.name === "web" ? { webRequestId: message.id } : {}),
    });
  }

  /** Run 2+ messages that piled up behind a turn as one follow-up (DMs and passive groups only). */
  async handleBatchedMessages(
    items: InboundItem[],
    steer = false,
    inboxHooks?: InboxTurnHooks,
  ): Promise<void> {
    const last = items.at(-1);
    if (last === undefined) return;
    const lastChannel = last.channel;
    const lastMessage = last.message;
    const isGroup = lastMessage.isGroup ?? false;

    log.info(
      { channel: lastChannel.name, sender: lastMessage.senderName, count: items.length, group: isGroup || undefined },
      `batched: ${items.map((it) => JSON.stringify(it.message.text.slice(0, 40))).join(" | ")}`,
    );

    const resolution = last.resolution;
    const key = resolution.sessionKey;
    const destination = this.deps.routing.resolveReplyDestination(resolution, lastChannel, lastMessage.chatId, isGroup);

    // One registry read for the whole batch.
    const people = createPeopleSnapshot();

    for (const item of items) {
      const { channel, message, userRecorded } = item;
      if (message.isGroup) this.updateGroupContext(`${channel.name}:${message.chatId}`, message.senderName, message.chatTitle, message.senderId, people);
      const transcriptText = this.formatGroupText(channel, message, key, people);
      this.deps.recordLatestInboundMessage(key, channel, message, transcriptText);
      if (channel.name === "web") {
        try {
          log.error({ sessionKey: key, messageId: message.id }, "Web message reached the batch path; its transcript record has no requestId (canCoalesce should exclude web)");
        } catch { /* ignore */ }
      }
      const groupOrigin = userRecorded ? undefined : this.summonedGroupOrigin(channel, message, key, people);
      if (!userRecorded) item.recordedSeq = this.deps.appendInboundUser(key, channel, message, transcriptText, { webRequestId: false, ...(item.inboxId ? { inboxId: item.inboxId } : {}), ...(groupOrigin ? { groupOrigin } : {}) });
    }

    if (!destination) return;

    const numbered = items.map((it, i) => {
      const text = this.formatGroupText(it.channel, it.message, key, people);
      return `${i + 1}. ${text.replace(/\r\n|[\n\r\u2028\u2029]/g, "\n   ")}`;
    }).join("\n");
    const mixed = items.some((it) => it.message.isGroup ?? false) && items.some((it) => !(it.message.isGroup ?? false));
    const subject = mixed
      ? `${items.length} messages arrived in quick succession, from your owner's private DM (untagged) and summoned groups ([group ...] tagged)`
      : isGroup
        ? `${items.length} messages arrived from this group in quick succession`
        : `User sent ${items.length} messages in quick succession`;
    await this.runInboundTurn({
      key,
      items,
      body: `[${subject} — read them all together before responding; later messages may revise or cancel earlier ones]\n${numbered}`,
      destination,
      people,
      steer,
      inboxHooks,
      errorLogMessage: "Error handling batched messages",
    });
  }

  /**
   * Prompt/transcript text for an inbound message. Group messages carry the
   * sender's name; summoned group messages additionally carry a [group ...] tag.
   */
  formatGroupText(
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    sessionKey: string,
    people: PeopleSnapshot,
  ): string {
    if (!message.isGroup) return message.text;
    const canonical = this.canonicalSender(channel, message, people);
    // The name the group sees first: that is who Tomo addresses.
    const prefixed = `${formatGroupLineHead(message.senderName, canonical)}${message.text}`;
    if (!isDmSessionKey(sessionKey)) return prefixed;
    return `${formatGroupTag(this.groupLabel(channel, message))} ${prefixed}`;
  }

  /**
   * What the owner's transcript records beside a summoned group's message, so
   * the owner's own apps show it as the group's and not as the owner's: the
   * same title and name formatGroupText put in its text, and whether the
   * owner said it (by the provider-verified sender id only). Undefined
   * for anything else.
   */
  summonedGroupOrigin(
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    sessionKey: string,
    people: PeopleSnapshot,
  ): SummonedGroupOrigin | undefined {
    if (!message.isGroup || !isDmSessionKey(sessionKey)) return undefined;
    const title = this.groupLabel(channel, message);
    const canonical = this.canonicalSender(channel, message, people);
    const owner = this.deps.router.isOwnerSender(channel.name, message.senderId);
    return {
      ...(title ? { title } : {}),
      ...(canonical ? { canonical } : {}),
      ...(owner ? { owner: true } : {}),
      chat: `${channel.name}:${message.chatId}`,
    };
  }

  private canonicalSender(channel: Pick<Channel, "name">, message: IncomingMessage, people: PeopleSnapshot): string | undefined {
    return senderCanonicalName(people.scoped(false), channel.name, message.senderName, message.senderId);
  }

  private groupLabel(channel: Pick<Channel, "name">, message: IncomingMessage): string | undefined {
    return message.chatTitle ?? this.deps.sessions.getEntry(`${channel.name}:${message.chatId}`)?.chatTitle;
  }

  private async runInboundTurn(turn: {
    key: string;
    items: readonly InboundItem[];
    body: string;
    destination: { channel: Channel; chatId: string };
    people: PeopleSnapshot;
    steer: boolean;
    inboxHooks?: InboxTurnHooks;
    errorLogMessage: string;
    webRequestId?: string;
  }): Promise<void> {
    const { key, items, people, inboxHooks } = turn;
    const { channel: replyChannel, chatId: replyChatId } = turn.destination;
    const transcriptSeqs = items.flatMap((it) => (it.recordedSeq !== undefined ? [it.recordedSeq] : []));
    const last = items.at(-1);
    if (last === undefined) return;
    const isGroup = last.message.isGroup ?? false;
    const isPassiveGroup = isGroup && this.deps.routing.isPassiveListenGroup(last.channel.name, last.message.chatId);
    const isDm = isDmSessionKey(key);
    const isGroupItem = (it: InboundItem) => it.message.isGroup ?? false;
    const summonTargets = isDm
      ? [...new Set(items.filter(isGroupItem).map((it) => `${it.channel.name}:${it.message.chatId}`))]
      : [];
    // Other group turns wait on this session: this one goes behind them.
    if (summonTargets.length > 0 && this.deps.deferredTurns.mustWait(key, items.find(isGroupItem)?.deferredSince)) {
      this.deps.deferInbound(key, items, false);
      inboxHooks?.requeued();
      return;
    }
    // A group over its daily cap starts no turn; its messages stay in the transcript.
    if (!isDm && isGroupSessionKey(key)) {
      this.deps.sandboxReload.refresh();
      if (await this.refusedOverBudget(key, replyChannel, replyChatId)) return;
    }
    const reminder = summonTargets.length > 0
      ? `\n${buildSummonReminder(summonTargets, { withOwnerDm: items.some((it) => !it.message.isGroup) })}`
      : "";
    const ownItem = isDm ? [...items].reverse().find((it) => !isGroupItem(it)) : last;
    const spokenTurn = ownItem?.message.voice === true;
    const voiceReplier = this.deps.voiceReplier();
    const voiceNote = spokenTurn && typeof replyChannel.sendVoice === "function"
      && voiceReplier?.speaksIn?.(isGroup && !isDm) === true
      ? `\n${voiceReplyNote()}`
      : "";
    const audiences = items.map((it) => audienceOf(it.channel.name, it.message));
    const audienceBefore = this.deps.scope.lastAudience(key);
    const switchNote = this.deps.scope.noteAudienceSwitch(key, audiences);
    const allImages = items.flatMap((it) => it.message.images ?? []);
    const allDocuments = items.flatMap((it) => it.message.documents ?? []);

    const senderZones = new Set(items.map((it) => this.senderTimeZone(it.channel, it.message, people)));
    const senderTimeZone = senderZones.size === 1 ? [...senderZones][0] : undefined;
    if (!isDm && isGroupSessionKey(key)) this.deps.sandboxReload.refresh();

    try {
      await this.runUserTurn({
        key,
        // The body is what people wrote, framed; only the notes around it are the harness's.
        promptText: `${switchNote}${neutralizeTomoEventTags(turn.body)}${reminder}${voiceNote}`,
        ...(transcriptSeqs.length > 0 ? { transcriptSeqs } : {}),
        sourceChannelName: last.channel.name,
        stampSource: stampSource(last.channel.name, last.message.client),
        senderTimeZone,
        replyChannel,
        replyChatId,
        replyToMessageId: isGroup && replyChatId === last.message.chatId ? last.message.id : undefined,
        images: allImages.length > 0 ? allImages : undefined,
        documents: allDocuments.length > 0 ? allDocuments : undefined,
        audiences,
        origins: items.map((it) => ({ channelName: it.channel.name, chatId: it.message.chatId })),
        ...this.turnSenders(items, people),
        ...(isDm ? { ownerMessages: items.filter((it) => !isGroupItem(it)).map((it) => ownerTurnMessage(it.channel, it.message)) } : {}),
        ...(!isDm && resolveGroupPolicy(key, config).tasks
          ? { ownerMessages: items.filter((it) => this.deps.router.isOwnerSender(it.channel.name, it.message.senderId)).map((it) => ownerTurnMessage(it.channel, it.message)) }
          : {}),
        onSharedPromptUnavailable: () => {
          // It runs later, and is told of the audience switch then.
          this.deps.scope.forgetAudienceSwitch(key, audiences, audienceBefore);
          this.deps.deferInbound(key, items, true);
          inboxHooks?.requeued();
        },
        suppressErrors: isPassiveGroup,
        ...(isPassiveGroup ? { ownerNotice: this.deps.ownerNoticeTarget(key, ownerT("notices")("suppressed.turn.message"), `${last.channel.name}:${last.message.chatId}`) } : {}),
        errorLogMessage: turn.errorLogMessage,
        steer: turn.steer,
        steerAudience: items.map((it) => (isDm && isGroupItem(it) ? `${it.channel.name}:${it.message.chatId}` : key)),
        passiveListen: isPassiveGroup,
        ...(ownItem ? { voiceReply: { group: isGroup && !isDm, spoken: spokenTurn } } : {}),
        ...(inboxHooks ? { inboxHooks } : {}),
        ...(turn.webRequestId ? { webRequestId: turn.webRequestId } : {}),
      });
    } catch (err) {
      // Declined before injection: processInboundItems queues it as its own
      // turn, which must be told of the audience switch this one would have.
      if (err instanceof SteerDeclinedError) this.deps.scope.forgetAudienceSwitch(key, audiences, audienceBefore);
      throw err;
    }
  }

  private async runUserTurn(req: UserTurnRequest): Promise<void> {
    await this.deps.scope.withUserTurn(req, async () => {
      // Until the SDK takes the prompt, this turn has not consumed its messages.
      req.inboxHooks?.notConsumed();
      await this.runUserTurnInner(req);
    });
  }

  private async runUserTurnInner(req: UserTurnRequest): Promise<void> {
    await this.deps.turnRunner.runTurn({
      requestId: req.webRequestId,
      key: req.key,
      source: "user",
      ...(req.audiences?.some((a) => isGroupSessionKey(a)) ? { usage: { source: "group" as const } } : {}),
      prompt: req.promptText,
      ...(req.transcriptSeqs ? { transcriptSeqs: req.transcriptSeqs } : {}),
      stampChannelName: req.stampSource ?? req.sourceChannelName,
      stampSenderTimeZone: req.senderTimeZone,
      typing: { channel: req.replyChannel, chatId: req.replyChatId, passiveListen: req.passiveListen },
      delivery: {
        kind: "reply",
        channel: req.replyChannel,
        chatId: req.replyChatId,
        replyToMessageId: req.replyToMessageId,
        images: req.images,
        documents: req.documents,
        steer: req.steer,
        steerAudience: req.steerAudience,
        ...(req.voiceReply ? { voiceReply: req.voiceReply } : {}),
      },
      silentMatcher: isSilentReply,
      transcript: "always",
      onSharedPromptUnavailable: req.onSharedPromptUnavailable,
      onPromptHandedOff: () => {
        req.inboxHooks?.onPromptHandedOff();
        if (req.audiences?.some((a) => isGroupSessionKey(a))) this.deps.deferredTurns.ran(req.key);
      },
      ...(req.inboxHooks ? {
        onRewound: req.inboxHooks.rewound,
        onShutdown: (kind: ShutdownTurnEnd, selfRestart?: { reason?: string }) => { if (kind === "interrupted") req.inboxHooks?.cutShort(selfRestart); },
      } : {}),
      errors: {
        visibleError: "reply",
        response: "deliver",
        thrown: req.suppressErrors ? "ignore" : "deliver",
        thrownLogMessage: req.errorLogMessage,
        ...(req.suppressErrors && req.ownerNotice ? { ownerNotice: req.ownerNotice } : {}),
      },
    });
  }

  private turnSenders(items: readonly InboundItem[], people: PeopleSnapshot): { senders?: TurnSender[] } {
    const senders: TurnSender[] = [];
    for (const { channel, message } of items) {
      const id = typeof message.senderId === "string" ? message.senderId.trim() : "";
      if (!id) return {};
      const person = findPersonByHandle(people.scoped(false), channel.name, id)?.name;
      senders.push({ channel: channel.name, id, ...(person ? { person } : {}) });
    }
    return { senders };
  }

  private async refusedOverBudget(key: string, channel: Channel, chatId: string): Promise<boolean> {
    const { dailyUsd } = groupSpending(key, config);
    if (dailyUsd === undefined) return false;
    const verdict = this.deps.groupBudget.check(key, dailyUsd);
    if (!verdict.over) return false;
    log.info({ sessionKey: key, dailyUsd, spentUsd: verdict.spentUsd, told: verdict.reply || undefined }, "Group message not answered: the group's daily budget is used up");
    const t = ownerT("notices");
    if (verdict.reply) {
      try {
        await channel.send({ chatId, text: t("group.budgetReply") });
      } catch (err) {
        log.warn({ err, sessionKey: key }, "Could not tell a group its daily budget is used up");
      }
    }
    if (verdict.notify) {
      const group = this.deps.groupLabels([key]);
      const text = verdict.spentUsd === null
        ? t("group.budgetOwnerUnknown", { group, limit: dailyUsd.toFixed(2) })
        : t("group.budgetOwner", { group, limit: dailyUsd.toFixed(2), spent: verdict.spentUsd.toFixed(2) });
      void this.deps.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner a group's daily budget is used up"));
    }
    return true;
  }

  private senderTimeZone(channel: Channel, message: IncomingMessage, people: PeopleSnapshot): string | undefined {
    try {
      const isGroup = message.isGroup ?? false;
      return resolveSenderTimeZone(people.scoped(!isGroup), channel.name, message.senderName, message.senderId);
    } catch (err) {
      log.warn({ err, channel: channel.name }, "Could not resolve the sender's time zone");
      return undefined;
    }
  }

  private updateGroupContext(
    key: string,
    senderName: string,
    chatTitle?: string,
    senderId?: string,
    people?: PeopleSnapshot,
  ): void {
    this.deps.sessions.addParticipant(key, senderName, senderId);
    if (chatTitle) this.deps.sessions.setChatTitle(key, chatTitle);
    if (senderId) {
      const parsed = parseRawSessionKey(key);
      if (!parsed) return;
      if (people && findPersonByHandle(people.scoped(true), parsed.channelName, senderId)) return;
      autoBindHandle(parsed.channelName, senderId, senderName);
    }
  }
}
