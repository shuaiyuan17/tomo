import { readFileSync } from "node:fs";
import type { Channel, IncomingMessage } from "../channels/types.js";
import { config, CONFIG_PATH } from "../config.js";
import { withConfigLockSync } from "../config-file.js";
import { rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { ownerT } from "../i18n/index.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import {
  autoBindHandle,
  createPeopleSnapshot,
  findPersonByHandle,
  resolveSenderTimeZone,
  type PeopleSnapshot,
} from "../people.js";
import { groupSpending, groupStrictDelivery } from "../permissions/group-policy.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, parseRawSessionKey, rawSessionKey } from "../sessions/keys.js";
import { isProjectSessionKey } from "../spaces/project.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { voiceReplyNote, type VoiceReplier } from "../voice/reply.js";
import { groupMemoryDir } from "../workspace/memory-index.js";
import type { InboxTurnHooks, UserTurnRequest } from "./agent-turn-types.js";
import { audienceOf, type TurnSender } from "./audience.js";
import { redactChatIdForLog } from "./blocked-inbound-log.js";
import type { ContextBlock } from "./context-block.js";
import type { DeferredGroupTurns } from "./deferred-group-turns.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { GroupBudget } from "./group-budget.js";
import { addressesTomo, type InboundItem } from "./inbound-batcher.js";
import { stampSource } from "./inbound-markers.js";
import type { InboundTranscript } from "./inbound-transcript.js";
import type { OwnerNotices } from "./owner-notices.js";
import { backupConfigFile } from "./model-switch.js";
import { SteerDeclinedError } from "./sdk-result.js";
import { strictDeliveryReminder, watchStrictTurn, type StrictDeliveryNudge } from "./strict-delivery.js";
import { isSilentReply } from "./text-utils.js";
import type { ShutdownTurnEnd, TurnRunner } from "./turn-runner.js";
import type { TurnOutcome } from "./turn-outcome.js";
import type { TurnScope } from "./turn-scope.js";
import type { UsageLimitHit } from "./usage-limit-reset.js";
import type { UsageLimitWakes } from "./usage-limit-wakes.js";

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

/** Ahead of each message a project's coordinator reads, its own id; in the message itself, the look of one is taken away, so no text names another message. The transcript keeps the message as it came. */
function withMessageId(key: string, seq: number | undefined, text: string): string {
  if (!isProjectSessionKey(key)) return text;
  const own = text.replace(/\[(?=\s*message_id\b)/giu, "［");
  return seq === undefined ? own : `[message_id=${seq}]\n${own}`;
}

/**
 * The harness's line for messages the inbox replay dispatched again at start,
 * on the prompt of the turn that answers them (numbered as a batch numbers
 * them); empty when none was.
 */
function answeredLateNote(items: readonly Pick<InboundItem, "replayed">[]): string {
  const late = items.flatMap((it, i) => (it.replayed ? [i + 1] : []));
  if (late.length === 0) return "";
  const which = items.length === 1
    ? "The next message arrived"
    : late.length === items.length
      ? `These ${items.length} messages arrived`
      : `${late.length === 1 ? "Message" : "Messages"} ${late.join(", ")} below arrived`;
  return `${formatTomoEvent("inbox", `${which} before Tomo restarted and ${late.length === 1 ? "is" : "are"} being answered late.`, { name: "replay" })}\n`;
}

/** Activate a group chat by adding it to the channel's allowlist. */
export async function activateGroupChat(router: Pick<OwnerRouter, "addToAllowlist">, channel: Channel, chatId: string): Promise<void> {
  try {
    withConfigLockSync(CONFIG_PATH, () => {
      const cfg: unknown = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
      if (!isRecord(cfg)) throw new Error("config root is not a JSON object");
      const channels = (cfg.channels ?? {}) as Record<string, Record<string, unknown>>;
      const entry = channels[channel.name] || {};
      channels[channel.name] = entry;
      const allowlist = ((entry.allowlist ?? []) as string[]);
      if (!allowlist.includes(chatId)) {
        allowlist.push(chatId);
        entry.allowlist = allowlist;
        cfg.channels = channels;
        backupConfigFile();
        writeJsonAtomicSync(rewriteTargetSync(CONFIG_PATH), cfg, { mode: 0o600 });
      }
    });
    router.addToAllowlist(channel.name, chatId);
    log.info({ channel: channel.name, chatId }, "Group chat activated via secret");
    await channel.send({ chatId, text: ownerT("notices")("group.activated") });
  } catch (err) {
    log.error({ err }, "Failed to activate group");
  }
}

export interface InboundTurnsDeps {
  scope: TurnScope;
  routing: DeliveryRouting;
  turnRunner: Pick<TurnRunner, "runTurn">;
  router: Pick<OwnerRouter, "isAllowed" | "isOwnerSender" | "resolve" | "addToAllowlist">;
  sessions: Pick<SessionStore, "addParticipant" | "setChatTitle">;
  deferredTurns: Pick<DeferredGroupTurns, "mustWait" | "ran">;
  groupBudget: GroupBudget;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  isRestoring: () => boolean;
  recordLatestInboundMessage: (key: string, channel: Channel, message: IncomingMessage, text: string) => void;
  /** The inbound queue (InboundQueue), read when called: it is built after this. */
  queue: () => {
    deferInbound(key: string, items: readonly InboundItem[], refused: boolean): void;
    holdBackInbound(key: string, items: readonly InboundItem[]): void;
    holdsBack(key: string): boolean;
    releaseHeldBack(key: string): void;
  };
  /** An owner's message goes into the key's running turn (AutoBackground.messageWaits). */
  messageWaits: (key: string, stillWaiting: () => boolean) => void;
  voiceReplier: () => VoiceReplier | undefined;
  ownerNotices: Pick<OwnerNotices, "ownerNoticeTarget" | "notifyOwner">;
  transcript: Pick<InboundTranscript, "appendInboundUser" | "formatGroupText" | "summonedGroupOrigin" | "groupLabels">;
  strictNudge: Pick<StrictDeliveryNudge, "unsent">;
  usageLimitWakes: Pick<UsageLimitWakes, "missed">;
  /** `wouldHold`: an automated turn on the key would be held now. */
  contextBlock: Pick<ContextBlock, "wouldHold" | "groupTurnMayStart">;
}

/**
 * Prepares and executes user-initiated inbound turns (single messages and
 * coalesced batches): prompt framing, group metadata, budget checks, voice
 * replies, audience switching, and `TurnRunner.runTurn` execution.
 */
export class InboundTurns {
  /** The strict-delivery turn in flight on each group's session, and whether anyone addressed Tomo in it. */
  private readonly strictTurns = new Map<string, { addressed: boolean }>();

  constructor(private readonly deps: InboundTurnsDeps) {}

  async handleMessage(
    channel: Channel,
    message: IncomingMessage,
    steer = false,
    receiptResolution?: SessionResolution,
    userRecorded = false,
    inboxHooks?: InboxTurnHooks,
    /** The queued item, when there is one: the seq of its transcript entry is kept on it. */
    item?: Pick<InboundItem, "recordedSeq" | "inboxId" | "deferredSince" | "replayed">,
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
      await activateGroupChat(this.deps.router, channel, message.chatId);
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
    const textForAgent = this.deps.transcript.formatGroupText(channel, message, key, people);

    if (isGroup) {
      // Track group metadata under the raw group key even while summoned, so
      // the group's own session entry stays fresh for when it takes back over.
      this.updateGroupContext(rawSessionKey(channel.name, message.chatId), message.senderName, message.chatTitle, message.senderId, people);
    }
    this.deps.recordLatestInboundMessage(key, channel, message, textForAgent);

    if (!userRecorded) {
      const groupOrigin = this.deps.transcript.summonedGroupOrigin(channel, message, key, people);
      const seq = this.deps.transcript.appendInboundUser(key, channel, message, textForAgent, { webRequestId: true, ...(item?.inboxId ? { inboxId: item.inboxId } : {}), ...(item?.replayed ? { replayed: true } : {}), ...(groupOrigin ? { groupOrigin } : {}) });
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
        ...(item?.replayed ? { replayed: true as const } : {}),
      }],
      body: withMessageId(key, item?.recordedSeq, textForAgent),
      destination,
      people,
      steer,
      inboxHooks,
      errorLogMessage: "Error handling message",
      ...(channel.name === "web" ? { webRequestId: message.id } : {}),
    });
  }

  /** Run 2+ messages as one follow-up: piled up behind a turn (DMs and passive groups), or held back for a group's window and released together. */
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
      if (message.isGroup) this.updateGroupContext(rawSessionKey(channel.name, message.chatId), message.senderName, message.chatTitle, message.senderId, people);
      const transcriptText = this.deps.transcript.formatGroupText(channel, message, key, people);
      this.deps.recordLatestInboundMessage(key, channel, message, transcriptText);
      if (channel.name === "web") {
        try {
          log.error({ sessionKey: key, messageId: message.id }, "Web message reached the batch path; its transcript record has no requestId (canCoalesce should exclude web)");
        } catch { /* ignore */ }
      }
      const groupOrigin = userRecorded ? undefined : this.deps.transcript.summonedGroupOrigin(channel, message, key, people);
      if (!userRecorded) item.recordedSeq = this.deps.transcript.appendInboundUser(key, channel, message, transcriptText, { webRequestId: false, ...(item.inboxId ? { inboxId: item.inboxId } : {}), ...(item.replayed ? { replayed: true } : {}), ...(groupOrigin ? { groupOrigin } : {}) });
    }

    if (!destination) return;

    const numbered = items.map((it, i) => {
      const text = withMessageId(key, it.recordedSeq, this.deps.transcript.formatGroupText(it.channel, it.message, key, people));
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
      ? [...new Set(items.filter(isGroupItem).map((it) => rawSessionKey(it.channel.name, it.message.chatId)))]
      : [];
    // Other group turns wait on this session: this one goes behind them.
    if (summonTargets.length > 0 && this.deps.deferredTurns.mustWait(key, items.find(isGroupItem)?.deferredSince)) {
      this.deps.queue().deferInbound(key, items, false);
      inboxHooks?.requeued();
      return;
    }
    const addressed = addressesTomo(items);
    // A group whose context is too full for an automated turn spends no model
    // call on chatter nobody addressed: recorded above, and done, as a silent
    // turn would leave it. Addressed, it runs, and is the try the gate waits for.
    if (!isDm && isGroupSessionKey(key) && !addressed && this.deps.contextBlock.wouldHold(key)) {
      log.info({ sessionKey: key, count: items.length }, "Group chatter not run: the session's context is too full for automated turns");
      return;
    }
    // A tapback is not something the owner said.
    // `inboundIsOwners`: the web channel (the browser, the iOS app). Each request passes the owner's login, as does the web's answer to a permission request (src/web/api/routes.ts).
    const ownerItems = items.filter((it) => it.message.isReaction !== true && (it.channel.inboundIsOwners === true || this.deps.router.isOwnerSender(it.channel.name, it.message.senderId)));
    const fromOwner = ownerItems.length > 0;
    if (!isDm && isGroupSessionKey(key) && this.heldBackForWindow(key, items, last.channel, fromOwner)) {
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
    // The group's own session only: summoned into the owner's, its text already
    // goes to the owner and the group hears send_message alone.
    const strict = !isDm && groupStrictDelivery(key, config);
    const strictNote = strict ? `\n${strictDeliveryReminder(key)}` : "";
    const lateNote = answeredLateNote(items);

    try {
      await this.runUserTurn({
        key,
        // The body is what people wrote, framed; only the notes around it are the harness's.
        promptText: `${switchNote}${lateNote}${neutralizeTomoEventTags(turn.body)}${reminder}${voiceNote}${strictNote}`,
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
        fromOwner,
        ownerSeqs: ownerItems.flatMap((it) => it.recordedSeq ?? []),
        ownerOutsideGroups: ownerItems.some((it) => !isGroupItem(it)),
        onSharedPromptUnavailable: () => {
          // It runs later, and is told of the audience switch then.
          this.deps.scope.forgetAudienceSwitch(key, audiences, audienceBefore);
          this.deps.queue().deferInbound(key, items, true);
          inboxHooks?.requeued();
        },
        suppressErrors: isPassiveGroup,
        ...(isPassiveGroup ? { ownerNotice: this.deps.ownerNotices.ownerNoticeTarget(key, ownerT("notices")("suppressed.turn.message"), rawSessionKey(last.channel.name, last.message.chatId)) } : {}),
        // The group's own session only: the owner's has a heartbeat that reads what a limit kept it from.
        ...(!isDm && isGroupSessionKey(key) ? {
          onUsageLimit: (hit: UsageLimitHit) => (this.deps.usageLimitWakes.missed(key, hit, {
            target: { channelName: replyChannel.name, chatId: replyChatId },
            addressed,
          }) ? "group" : undefined),
        } : {}),
        errorLogMessage: turn.errorLogMessage,
        steer: turn.steer,
        steerAudience: items.map((it) => (isDm && isGroupItem(it) ? rawSessionKey(it.channel.name, it.message.chatId) : key)),
        passiveListen: isPassiveGroup,
        ...(strict ? { strictDelivery: { addressed } } : {}),
        ...(ownItem ? { voiceReply: { group: isGroup && !isDm, spoken: spokenTurn } } : {}),
        ...((isDm || isSpaceSessionKey(key)) && last.message.client === "ios" ? { fromApp: true } : {}),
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

  /**
   * Where every group text counts as addressed, the chatter rule spares only
   * tapbacks: there a group whose context is too full gets one turn per
   * window (ContextBlock.groupTurnMayStart). A batch inside it is held back,
   * owed in the inbox, for the group's next turn. A batch that comes while
   * older ones are held back goes behind them, never ahead: when it would run
   * on its own (the owner's message, a session no longer held) it starts
   * their turn now, else it waits with them. True: held back.
   */
  private heldBackForWindow(key: string, items: readonly InboundItem[], channel: Channel, fromOwner: boolean): boolean {
    const queue = this.deps.queue();
    const limited = channel.everyGroupTextAddressed === true && !fromOwner && this.deps.contextBlock.wouldHold(key);
    if (queue.holdsBack(key)) {
      queue.holdBackInbound(key, items);
      if (!limited) queue.releaseHeldBack(key);
    } else if (!limited || this.deps.contextBlock.groupTurnMayStart(key, () => this.deps.queue().releaseHeldBack(key))) {
      return false;
    } else {
      queue.holdBackInbound(key, items);
    }
    log.info({ sessionKey: key, count: items.length }, "Group turn not started: the session's context is too full, and the group had one within the window or has messages waiting for it");
    return true;
  }

  private async runUserTurn(req: UserTurnRequest): Promise<void> {
    await this.deps.scope.withUserTurn(req, async (turnId) => {
      // Until the SDK takes the prompt, this turn has not consumed its messages.
      req.inboxHooks?.notConsumed();
      await this.runUserTurnInner(req, turnId);
    });
  }

  private async runUserTurnInner(req: UserTurnRequest, turnId: number): Promise<void> {
    const strict = req.strictDelivery;
    if (!strict) {
      await this.runReplyTurn(req, turnId);
      return;
    }
    // A mention steered into a turn that began as overheard chatter makes that
    // turn addressed; taken back if the steer is declined and runs as its own.
    const running = req.steer ? this.strictTurns.get(req.key) : undefined;
    const raised = running !== undefined && !running.addressed && strict.addressed;
    if (raised) running.addressed = true;
    const own = { addressed: strict.addressed };
    if (!this.strictTurns.has(req.key)) this.strictTurns.set(req.key, own);
    const watch = watchStrictTurn(req.key);
    let unsent: string | undefined;
    let stopped = false;
    try {
      stopped = (await this.runReplyTurn(req, turnId, (text) => { unsent = text; })).stopped;
    } catch (err) {
      if (raised && err instanceof SteerDeclinedError) running.addressed = false;
      throw err;
    } finally {
      if (this.strictTurns.get(req.key) === own) this.strictTurns.delete(req.key);
      const { leftUnsaid, sentEarlier } = watch.stop();
      // The owner stopped it: what it left unsaid is not owed a reminder turn.
      if (leftUnsaid && unsent !== undefined && !stopped) this.deps.strictNudge.unsent(req.key, unsent, own.addressed, sentEarlier);
    }
  }

  /** `onUnsent`: strict delivery. The turn's text is not delivered, and what it ended on is handed over. */
  private async runReplyTurn(req: UserTurnRequest, turnId: number, onUnsent?: (text: string) => void): Promise<TurnOutcome> {
    // The owner's own words, in their own conversation: never a group's, whoever wrote there.
    // Unread until the CLI echoes it, or its turn is over (a declined steer's too).
    let unread = true;
    if (req.steer && req.ownerOutsideGroups) this.deps.messageWaits(req.key, () => unread);
    return this.deps.turnRunner.runTurn({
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
        ...(req.fromApp ? { fromApp: true } : {}),
        ...(onUnsent ? { suppressDelivery: true, suppressedLog: "Reply text kept out of the chat (strict delivery: the group hears send_message only)", onSuppressedResponse: onUnsent } : {}),
      },
      silentMatcher: isSilentReply,
      transcript: "always",
      onSharedPromptUnavailable: req.onSharedPromptUnavailable,
      onPromptHandedOff: () => {
        req.inboxHooks?.onPromptHandedOff();
        if (req.audiences?.some((a) => isGroupSessionKey(a))) this.deps.deferredTurns.ran(req.key);
      },
      // Not while the turn is registered: it is so before the model has its messages, and until its reply is delivered, when the next run may be a group's.
      ...(req.fromOwner ? { onModelHolds: (holds: boolean, startedRun: boolean) => {
        if (holds) unread = false;
        this.deps.scope.turnAudiences.noteOwnerMessage(turnId, holds, startedRun ? req.transcriptSeqs?.[0] : undefined, req.ownerSeqs);
      } } : {}),
      ...(req.inboxHooks ? {
        onRewound: req.inboxHooks.rewound,
        onStopped: req.inboxHooks.stopped,
        onShutdown: (kind: ShutdownTurnEnd, selfRestart?: { reason?: string }) => { if (kind === "interrupted") req.inboxHooks?.cutShort(selfRestart); },
      } : {}),
      errors: {
        visibleError: "reply",
        response: "deliver",
        thrown: req.suppressErrors ? "ignore" : "deliver",
        thrownLogMessage: req.errorLogMessage,
        ...(req.suppressErrors && req.ownerNotice ? { ownerNotice: req.ownerNotice } : {}),
        ...(req.onUsageLimit ? { onUsageLimit: req.onUsageLimit } : {}),
      },
    }).finally(() => { unread = false; });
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
      const group = this.deps.transcript.groupLabels([key]);
      const text = verdict.spentUsd === null
        ? t("group.budgetOwnerUnknown", { group, limit: dailyUsd.toFixed(2) })
        : t("group.budgetOwner", { group, limit: dailyUsd.toFixed(2), spent: verdict.spentUsd.toFixed(2) });
      void this.deps.ownerNotices.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner a group's daily budget is used up"));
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
